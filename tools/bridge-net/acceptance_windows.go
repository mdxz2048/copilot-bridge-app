//go:build bridge_acceptance

package main

import (
	"context"
	"errors"
	"os"
	"time"

	"tailscale.com/envknob"
)

func init() {
	configureAcceptance = func(ctx context.Context) {
		exe, err := os.Executable()
		if err != nil {
			return
		}
		apply := func() {
			_, err := os.Stat(exe + ".relay")
			if err == nil {
				envknob.Setenv("TS_DEBUG_NEVER_DIRECT_UDP", "true")
			} else if errors.Is(err, os.ErrNotExist) {
				envknob.Setenv("TS_DEBUG_NEVER_DIRECT_UDP", "false")
			}
		}
		apply()
		go func() {
			ticker := time.NewTicker(time.Second)
			defer ticker.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
					apply()
				}
			}
		}()
	}
}
