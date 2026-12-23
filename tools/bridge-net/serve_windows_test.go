package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"sync/atomic"
	"testing"
	"time"
)

func TestWindowsPipeWithDesktop(t *testing.T) {
	if os.Getenv("BRIDGE_TEST_DESKTOP") != "1" {
		t.Skip("requires compiled Electron main process modules and Node")
	}
	var nonce [32]byte
	rand.Read(nonce[:])
	cfg := settings{Nonce: hex.EncodeToString(nonce[:]), Device: "test-device", Secret: "test-secret"}
	ln, err := listenUserPipe(cfg.Nonce)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	var count atomic.Int32
	remote := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		count.Add(1)
		body, _ := io.ReadAll(r.Body)
		if r.URL.RequestURI() != "/v1/responses" || r.Header.Get("X-Bridge-Pipe") != "" || r.Header.Get("DPoP") != "proof" || string(body) != "{}" {
			t.Error("unexpected forwarding")
		}
		w.Header().Set("Content-Type", "text/event-stream")
		io.WriteString(w, "data: done\n\n")
	}))
	defer remote.Close()
	target, _ := url.Parse(remote.URL)
	var until atomic.Int64
	until.Store(time.Now().Add(time.Minute).UnixMilli())
	srv := http.Server{Handler: pipeHandler(cfg, target, remote.Client().Transport, &until)}
	go srv.Serve(ln)
	defer srv.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", "--input-type=module", "-e", `
 import {pipeRequest} from "../../dist-electron/cloud/direct-transport.js";
 import assert from "node:assert/strict";
 const call=(secret)=>pipeRequest(process.argv[1],secret,"/v1/responses",{method:"POST",headers:{"x-device-id":"test-device",dpop:"proof"},body:"{}"});
 assert.equal((await call("incorrect")).status,403);
 const res=await call("test-secret");
 assert.equal(res.status,200);
 assert.equal(await res.text(),"data: done\n\n");
 `, ln.Addr().String())
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v %s", err, out)
	}
	if count.Load() != 1 {
		t.Fatalf("upstream count %d", count.Load())
	}
}
