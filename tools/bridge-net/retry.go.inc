
type bridgeRetryKey struct{}

func BridgeRetryContext(ctx context.Context) context.Context {
    return context.WithValue(ctx, bridgeRetryKey{}, true)
}

// Keep the normal STUN deadline, but don't cancel slow nodes after three replies.
func bridgeStop(ctx context.Context, stop <-chan struct{}) <-chan struct{} {
    if ctx.Value(bridgeRetryKey{}) != nil { return nil }
    return stop
}

func bridgeIPv4Plan(dm *tailcfg.DERPMap) probePlan {
    plan := make(probePlan)
    for id, region := range dm.Regions {
        if region.NoMeasureNoHome { continue }
        for _, node := range region.Nodes {
            if node.STUNPort < 0 || !nodeMight4(node) { continue }
            p := probe{node:node.Name, proto:probeIPv4, bridgeAll:true}
            if id == 999 {
                p.bridgeBackup = true
                p.delay = 650*time.Millisecond
            } else if !node.STUNOnly { continue }
            // Separate cancellation groups even when several servers share one region.
            plan[node.Name] = []probe{p}
        }
    }
    return plan
}
