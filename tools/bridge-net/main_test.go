package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"tailscale.com/tailcfg"
)

func TestTrialMap(t *testing.T) {
	relay := &tailcfg.DERPNode{HostName: "derp.mddxz.top"}
	probe := &tailcfg.DERPNode{HostName: "stun.example.org", STUNOnly: true}
	dm := &tailcfg.DERPMap{Regions: map[tailcfg.DERPRegionID]*tailcfg.DERPRegion{
		999: {Nodes: []*tailcfg.DERPNode{relay}},
		951: {Nodes: []*tailcfg.DERPNode{probe}},
	}}
	if err := validateTrialMap(dm); err != nil {
		t.Fatal(err)
	}
	probe.STUNOnly = false
	if validateTrialMap(dm) == nil {
		t.Fatal("accepted extra relay")
	}
	probe.STUNOnly = true
	relay.HostName = "other.example.org"
	if validateTrialMap(dm) == nil {
		t.Fatal("accepted different relay host")
	}
	relay.STUNOnly = true
	if validateTrialMap(dm) == nil {
		t.Fatal("accepted STUN-only map")
	}
	dm.Regions[999].Nodes[0] = nil
	if validateTrialMap(dm) == nil {
		t.Fatal("accepted invalid node")
	}
	delete(dm.Regions, 999)
	if validateTrialMap(dm) == nil || validateTrialMap(nil) == nil {
		t.Fatal("accepted missing relay")
	}
}

func TestProbe(t *testing.T) {
	for _, complete := range []bool{true, false} {
		s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.Method + " " + r.URL.Path {
			case "GET /health":
				io.WriteString(w, `{"status":"ok"}`)
			case "POST /probe/echo":
				io.Copy(w, r.Body)
			case "GET /probe/sse":
				io.WriteString(w, "data: one\n\ndata: two\n\n")
				w.(http.Flusher).Flush()
				if complete {
					io.WriteString(w, "data: [DONE]\n\n")
				}
			default:
				t.Error("unexpected request")
				w.WriteHeader(404)
			}
		}))
		err := probe(s.Client(), s.URL)
		s.Close()
		if (err == nil) != complete {
			t.Fatalf("complete=%t err=%v", complete, err)
		}
	}
}
