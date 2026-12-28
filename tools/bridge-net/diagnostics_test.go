package main

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestNetworkLog(t *testing.T) {
	var l networkLog
	l.capture("netcheck: [v1] report: %v", "udp=true v6=false mapvarydest=true v4a=192.0.2.1:80 derp=999 derpdist=956v4:21ms,999v6:1.2s")
	n := l.latest.Load()
	if n == nil || !n.UDP || n.IPv6 || n.Mapping != "varies" || n.RegionMs["956v4"] != 21 || n.RegionMs["999v6"] != 1200 {
		t.Fatal(n)
	}
	data, _ := json.Marshal(n)
	if strings.Contains(string(data), "192.0.2.1") {
		t.Fatal("address leaked")
	}
}
