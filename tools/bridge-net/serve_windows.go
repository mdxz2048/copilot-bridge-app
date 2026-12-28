package main

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"os"
	"regexp"
	"strings"
	"sync/atomic"
	"time"

	"github.com/tailscale/go-winio"
	"golang.org/x/sys/windows"
	"tailscale.com/ipn/store/mem"
	"tailscale.com/tailcfg"
)

type settings struct{ Nonce, Secret, Account, Device, Key string }

var configureAcceptance = func(context.Context) {}

func serve() error {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	configureAcceptance(ctx)
	in := bufio.NewReaderSize(os.Stdin, 8192)
	line, err := in.ReadSlice('\n')
	if err != nil {
		return errors.New("missing configuration")
	}
	var cfg settings
	if json.Unmarshal(line, &cfg) != nil || !regexp.MustCompile("^[a-f0-9]{64}$").MatchString(cfg.Nonce) || !regexp.MustCompile("^[a-f0-9]{64}$").MatchString(cfg.Secret) || cfg.Account == "" || cfg.Device == "" {
		return errors.New("invalid configuration")
	}
	go func() { io.Copy(io.Discard, in); cancel() }()
	ip, err := netip.ParseAddr(os.Getenv("BRIDGE_GATEWAY"))
	expectedID := os.Getenv("BRIDGE_GATEWAY_ID")
	if err != nil || expectedID == "" || !netip.MustParsePrefix("100.64.0.0/10").Contains(ip) || os.Getenv("BRIDGE_CONTROL") != "https://net.mddxz.top" {
		return errors.New("invalid product network")
	}
	ln, err := listenUserPipe(cfg.Nonce)
	if err != nil {
		return err
	}
	defer ln.Close()
	name := fmt.Sprintf("bridge-%x", sha256.Sum256([]byte(cfg.Account+"\x00"+cfg.Device)))
	s := node(name[:32])
	defer s.Close()
	var diagnostics networkLog
	finished := make(chan struct{}, 1)
	s.Logf = func(format string, args ...any) {
		if strings.Contains(format, "bridge-retry-finished") {
			select {
			case finished <- struct{}{}:
			default:
			}
			return
		}
		diagnostics.capture(format, args...)
	}
	s.Store = &mem.Store{}
	s.Ephemeral = true
	s.AuthKey = cfg.Key
	cfg.Key = ""
	up, stop := context.WithTimeout(ctx, 30*time.Second)
	defer stop()
	st, err := s.Up(up)
	if err != nil {
		return err
	}
	lc, err := s.LocalClient()
	if err != nil {
		return err
	}
	dm, err := lc.CurrentDERPMap(up)
	if err != nil {
		return err
	}
	if err = validateTrialMap(dm); err != nil {
		return err
	}
	fmt.Println("node", st.Self.ID)
	target := &url.URL{Scheme: "http", Host: ip.String() + ":8443"}
	dial := func(ctx context.Context, network, address string) (net.Conn, error) {
		if address != target.Host {
			return nil, errors.New("wrong gateway")
		}
		peer, err := lc.WhoIs(ctx, address)
		if err != nil || peer.Node == nil || string(peer.Node.StableID) != expectedID {
			return nil, errors.New("unverified gateway")
		}
		return s.Dial(ctx, network, address)
	}
	tr := &http.Transport{DialContext: dial, DisableCompression: true, IdleConnTimeout: 30 * time.Second}
	defer tr.CloseIdleConnections()
	var until atomic.Int64
	handler := pipeHandler(cfg, target, tr, &until)
	srv := http.Server{Handler: handler, ReadHeaderTimeout: 4 * time.Second, ReadTimeout: 20 * time.Minute, WriteTimeout: 70 * time.Minute, MaxHeaderBytes: 8192, BaseContext: func(net.Listener) context.Context { return ctx }}
	go func() { <-ctx.Done(); srv.Close() }()
	go func() {
		failures := 0
		var retry time.Time
		wasDirect := false
		c := &http.Client{Transport: tr, Timeout: 4 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
		for ctx.Err() == nil {
			start := time.Now()
			req, _ := http.NewRequestWithContext(ctx, "GET", target.String()+"/probe/ready", nil)
			resp, err := c.Do(req)
			ok := err == nil && resp.StatusCode == 204
			if resp != nil {
				resp.Body.Close()
			}
			direct := false
			rtt := time.Since(start)
			if ok {
				if status, err := lc.Status(ctx); err == nil {
					for _, peer := range status.Peer {
						for _, addr := range peer.TailscaleIPs {
							if addr == ip && string(peer.ID) == expectedID && peer.CurAddr != "" && peer.PeerRelay == "" {
								direct = true
							}
						}
					}
				}
			}
			mode := "fallback"
			discovery := ""
			details := probeDetails{StartedAt: start.UnixMilli(), Ready: ok, Restun: "skipped"}
			delay := 8 * time.Second
			if direct {
				failures = 0
				retry = time.Time{}
				mode = "direct"
				if !wasDirect {
					discovery = "direct"
				}
			} else {
				if ok && rtt < 1200*time.Millisecond {
					mode = "relay"
				}
				if time.Now().After(retry) {
					select {
					case <-finished:
					default:
					}
					refresh, cancelRefresh := context.WithTimeout(ctx, 3500*time.Millisecond)
					details.Restun = "requested"
					if lc.DebugAction(refresh, "restun") != nil {
						details.Restun = "error"
					}
					if details.Restun == "requested" {
						select {
						case <-finished:
						case <-refresh.Done():
						}
					}
					cancelRefresh()
					op, done := context.WithTimeout(ctx, 1500*time.Millisecond)
					pingStart := time.Now()
					result, err := lc.Ping(op, ip, tailcfg.PingDisco)
					details.PingMs = time.Since(pingStart).Milliseconds()
					switch {
					case errors.Is(op.Err(), context.DeadlineExceeded):
						discovery = "timeout"
					case err != nil || result == nil || result.Err != "":
						discovery = "no_response"
					case result.Endpoint != "":
						discovery = "direct"
					case result.PeerRelay != "":
						discovery = "peer_relay"
					case result.DERPRegionID != 0:
						discovery = "derp"
					default:
						discovery = "no_response"
					}
					done()
					retry = time.Now().Add(retryDelay(failures))
					failures++
				}
				if left := time.Until(retry); left < delay {
					delay = left
				}
			}
			wasDirect = direct
			if discovery != "" && ctx.Err() == nil {
				details.Network = diagnostics.latest.Load()
				if !retry.IsZero() {
					details.RetryAt = retry.UnixMilli()
				}
				diagnosticJSON, _ := json.Marshal(details)
				fmt.Printf("attempt %s %d %d %s %s\n", mode, rtt.Milliseconds(), time.Now().UnixMilli(), discovery, diagnosticJSON)
			}
			if mode != "fallback" {
				until.Store(time.Now().Add(16 * time.Second).UnixMilli())
			} else {
				until.Store(0)
			}
			next := int64(0)
			if !retry.IsZero() {
				next = retry.UnixMilli()
			}
			fmt.Printf("route %s %d %d\n", mode, rtt.Milliseconds(), next)
			select {
			case <-ctx.Done():
				return
			case <-time.After(delay):
			}
		}
	}()
	err = srv.Serve(ln)
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

func listenUserPipe(nonce string) (net.Listener, error) {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return nil, err
	}
	return winio.ListenPipe(`\\.\pipe\bridge-`+nonce, &winio.PipeConfig{SecurityDescriptor: "D:P(D;;GA;;;NU)(A;;GA;;;" + user.User.Sid.String() + ")"})
}

func pipeHandler(cfg settings, target *url.URL, tr http.RoundTripper, until *atomic.Int64) http.Handler {
	proxy := httputil.ReverseProxy{Transport: tr, FlushInterval: -1, Rewrite: func(p *httputil.ProxyRequest) {
		p.SetURL(target)
		p.Out.Header.Del("X-Bridge-Pipe")
	}, ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
		until.Store(0)
		http.Error(w, "transport failed", 502)
	}}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Bridge-Pipe") != cfg.Secret || r.Header.Get("X-Device-ID") != cfg.Device || r.Header.Get("Upgrade") != "" {
			w.WriteHeader(403)
			return
		}
		switch r.Method + " " + r.URL.RequestURI() {
		case "POST /api/v1/network/confirm":
			if r.ContentLength < 1 || r.ContentLength > 4096 {
				w.WriteHeader(400)
				return
			}
			proxy.ServeHTTP(w, r)
			return
		case "GET /v1/models", "POST /v1/responses":
		default:
			w.WriteHeader(404)
			return
		}
		if until.Load() <= time.Now().UnixMilli() {
			w.WriteHeader(503)
			return
		}
		proxy.ServeHTTP(w, r)
	})
}
func retryDelay(n int) time.Duration {
	steps := [...]time.Duration{2, 5, 10, 30}
	return steps[min(n, len(steps)-1)] * time.Second
}
