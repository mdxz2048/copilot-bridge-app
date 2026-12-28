package main

import (
	"fmt"
	"regexp"
	"strings"
	"sync/atomic"
	"time"
)

// Only export typed fields. The original log contains endpoint addresses.
type netSnapshot struct {
	CheckedAt int64            `json:"checkedAt"`
	UDP       bool             `json:"udp"`
	IPv6      bool             `json:"ipv6"`
	Mapping   string           `json:"mapping"`
	RegionMs  map[string]int64 `json:"regionMs"`
}

type probeDetails struct {
	StartedAt int64        `json:"startedAt"`
	Ready     bool         `json:"ready"`
	Restun    string       `json:"restun"`
	PingMs    int64        `json:"pingMs"`
	RetryAt   int64        `json:"retryAt"`
	Network   *netSnapshot `json:"network,omitempty"`
}

var regionKey = regexp.MustCompile("^9[0-9]{2}v[46]$")

type networkLog struct{ latest atomic.Pointer[netSnapshot] }

func (l *networkLog) capture(format string, args ...any) {
	if !strings.Contains(format, "report:") {
		return
	}
	_, report, ok := strings.Cut(fmt.Sprintf(format, args...), "report: udp=")
	if !ok {
		return
	}
	snapshot := netSnapshot{CheckedAt: time.Now().UnixMilli(), UDP: strings.HasPrefix(report, "true "), Mapping: "unknown", RegionMs: map[string]int64{}}
	for _, field := range strings.Fields(report) {
		switch field {
		case "v6=true":
			snapshot.IPv6 = true
		case "mapvarydest=true":
			snapshot.Mapping = "varies"
		case "mapvarydest=false":
			snapshot.Mapping = "stable"
		}
		if distances, ok := strings.CutPrefix(field, "derpdist="); ok {
			for _, item := range strings.Split(distances, ",") {
				key, raw, ok := strings.Cut(item, ":")
				if !ok || !regionKey.MatchString(key) {
					continue
				}
				if d, err := time.ParseDuration(raw); err == nil && d >= 0 && d <= time.Minute {
					snapshot.RegionMs[key] = d.Milliseconds()
				}
			}
		}
	}
	l.latest.Store(&snapshot)
}
