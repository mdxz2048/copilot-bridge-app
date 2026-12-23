package main

import (
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"tailscale.com/tailcfg"
	"tailscale.com/tsnet"
)

func node(name string) *tsnet.Server {
	control := os.Getenv("BRIDGE_CONTROL")
	u, err := url.Parse(control)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.Path != "" && u.Path != "/" {
		log.Fatal("BRIDGE_CONTROL must be the product Headscale HTTPS origin")
	}
	root, err := os.UserConfigDir()
	if err != nil {
		log.Fatal(err)
	}
	dir := filepath.Join(root, "CopilotBridge", name, fmt.Sprintf("%x", sha256.Sum256([]byte(control))))
	if err := os.MkdirAll(dir, 0700); err != nil {
		log.Fatal(err)
	}
	key := os.Getenv("BRIDGE_AUTH_KEY")
	os.Unsetenv("BRIDGE_AUTH_KEY")
	logf := func(string, ...any) {}
	if os.Getenv("BRIDGE_LOG") == "1" {
		logf = log.Printf
	}
	return &tsnet.Server{Hostname: name, Dir: dir, ControlURL: control, AuthKey: key, UserLogf: logf, Logf: logf}
}
func main() {
	if len(os.Args) == 2 && os.Args[1] == "serve" {
		if err := serve(); err != nil {
			log.Fatal("bridge helper unavailable")
		}
		return
	}
	if err := run(); err != nil {
		log.Fatal(err)
	}
}
func validateTrialMap(dm *tailcfg.DERPMap) error {
	if dm == nil || dm.Regions[999] == nil {
		return fmt.Errorf("trial relay 999 unavailable")
	}
	for id, region := range dm.Regions {
		if region == nil || len(region.Nodes) == 0 {
			return fmt.Errorf("empty region %d", id)
		}
		for _, n := range region.Nodes {
			if n == nil || (!n.STUNOnly && (id != 999 || n.HostName != "derp.mddxz.top")) {
				return fmt.Errorf("unexpected relay in region %d", id)
			}
		}
	}
	if !dm.Regions[999].CanServeDERP() {
		return fmt.Errorf("trial relay 999 unavailable")
	}
	return nil
}

func run() error {
	gw, err := netip.ParseAddr(os.Getenv("BRIDGE_GATEWAY"))
	if err != nil || !netip.MustParsePrefix("100.64.0.0/10").Contains(gw) {
		return fmt.Errorf("BRIDGE_GATEWAY must be a product tailnet IPv4 address")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	s := node("bridge-probe")
	defer s.Close()
	boot := time.Now()
	up, stop := context.WithTimeout(ctx, 30*time.Second)
	st, err := s.Up(up)
	stop()
	if err != nil {
		return fmt.Errorf("network startup after %s: %w", time.Since(boot), err)
	}
	log.Printf("client stable id %s startup=%s", st.Self.ID, time.Since(boot))
	lc, err := s.LocalClient()
	if err != nil {
		return err
	}
	if os.Getenv("BRIDGE_TRIAL") == "1" {
		dm, err := lc.CurrentDERPMap(ctx)
		if err != nil {
			return err
		}
		if err := validateTrialMap(dm); err != nil {
			return err
		}
		log.Printf("trial map regions=%d relay=999", len(dm.Regions))
	}
	report := func() {
		status, err := lc.Status(ctx)
		if err != nil {
			log.Printf("path unavailable: %v", err)
			return
		}
		for _, peer := range status.Peer {
			for _, ip := range peer.TailscaleIPs {
				if ip == gw {
					log.Printf("gateway direct=%t peerRelay=%t DERP=%q rx=%d tx=%d", peer.CurAddr != "", peer.PeerRelay != "", peer.Relay, peer.RxBytes, peer.TxBytes)
					return
				}
			}
		}
		log.Print("gateway absent from network map")
	}
	report()
	tr := &http.Transport{DialContext: s.Dial}
	defer tr.CloseIdleConnections()
	client := &http.Client{Transport: tr, Timeout: 7 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	samples := []int{0}
	if os.Getenv("BRIDGE_OBSERVE") == "1" {
		samples = append(samples, 5, 15, 30, 60)
	} else if os.Getenv("BRIDGE_OBSERVE") == "short" {
		samples = append(samples, 5)
	}
	start := time.Now()
	for _, sec := range samples {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Until(start.Add(time.Duration(sec) * time.Second))):
		}
		err := probe(client, "http://"+gw.String()+":8443")
		report()
		if err != nil {
			return err
		}
	}
	return nil
}
func probe(c *http.Client, origin string) error {
	for _, tc := range []struct{ method, path, body, want string }{
		{"GET", "/health", "", `{"status":"ok"}`},
		{"POST", "/probe/echo", "bridge", "bridge"},
		{"GET", "/probe/sse", "", "data: one\n\ndata: two\n\ndata: [DONE]\n\n"},
	} {
		start := time.Now()
		req, err := http.NewRequest(tc.method, origin+tc.path, strings.NewReader(tc.body))
		if err != nil {
			return err
		}
		r, err := c.Do(req)
		if err != nil {
			return err
		}
		b, err := io.ReadAll(io.LimitReader(r.Body, 4097))
		r.Body.Close()
		if err != nil || r.StatusCode != 200 || string(b) != tc.want {
			return fmt.Errorf("%s failed, status %d", tc.path, r.StatusCode)
		}
		log.Printf("%s OK %s", tc.path, time.Since(start))
	}
	return nil
}
