package netcheck

import (
	"context"
	"tailscale.com/tailcfg"
	"testing"
)

func TestBridgeRetry(t *testing.T) {
	dm := &tailcfg.DERPMap{Regions: map[tailcfg.DERPRegionID]*tailcfg.DERPRegion{
		951: {Nodes: []*tailcfg.DERPNode{{Name: "a", STUNOnly: true}, {Name: "b", STUNOnly: true}, {Name: "off", STUNOnly: true, STUNPort: -1}, {Name: "v6", IPv4: "none", STUNOnly: true}}},
		952: {Nodes: []*tailcfg.DERPNode{{Name: "c", STUNOnly: true}}},
		999: {Nodes: []*tailcfg.DERPNode{{Name: "backup"}}},
	}}
	plan := bridgeIPv4Plan(dm)
	if len(plan) != 4 {
		t.Fatal(plan)
	}
	for _, name := range []string{"a", "b", "c", "backup"} {
		ps := plan[name]
		if len(ps) != 1 || ps[0].proto != probeIPv4 || !ps[0].bridgeAll || ps[0].bridgeBackup != (name == "backup") || (ps[0].delay > 0) != (name == "backup") {
			t.Fatal(plan)
		}
	}
	ctx := context.Background()
	stop := make(chan struct{})
	if bridgeStop(ctx, stop) != stop || bridgeStop(BridgeRetryContext(ctx), stop) != nil {
		t.Fatal("wrong early cancellation")
	}
}
