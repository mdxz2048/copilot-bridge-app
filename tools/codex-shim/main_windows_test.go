package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRuntimeDirectoryOutsideAppData(t *testing.T) {
	home, local := t.TempDir(), t.TempDir()
	t.Setenv("USERPROFILE", home)
	t.Setenv("LOCALAPPDATA", local)
	if got, want := runtimeDirectory(), filepath.Join(home, ".copilot-bridge", "remote-runtime"); got != want {
		t.Fatalf("runtimeDirectory() = %q, want %q", got, want)
	}
	if got, want := legacyRuntimeDirectory(), filepath.Join(local, "CopilotBridgeRemote"); got != want {
		t.Fatalf("legacyRuntimeDirectory() = %q, want %q", got, want)
	}
}

func TestPublishWritesFinalNameWithoutTemporaryFile(t *testing.T) {
	t.Setenv("USERPROFILE", t.TempDir())
	t.Setenv("LOCALAPPDATA", t.TempDir())
	t.Setenv("CODEX_HOME", "")
	token := []byte(strings.Repeat("a", 64))
	path, err := publish("ws://127.0.0.1:7000", token, os.Getpid())
	if err != nil {
		t.Skipf("publish needs DPAPI: %v", err)
	}
	record := fmt.Sprintf("%d.runtime", os.Getpid())
	if want := filepath.Join(runtimeDirectory(), record); path != want {
		t.Fatalf("publish() = %q, want %q", path, want)
	}
	entries, err := os.ReadDir(runtimeDirectory())
	if err != nil {
		t.Fatalf("read runtime directory: %v", err)
	}
	if len(entries) != 1 || entries[0].Name() != record {
		t.Fatalf("runtime directory = %v, want only %q", entries, record)
	}
	content, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read record: %v", err)
	}
	decoded, err := protect(content, false)
	if err != nil {
		t.Fatalf("decrypt record: %v", err)
	}
	var info runtimeInfo
	if err := json.Unmarshal(decoded, &info); err != nil {
		t.Fatalf("decode record: %v", err)
	}
	if info.URL != "ws://127.0.0.1:7000" || string(info.Token) != string(token) || info.PID != uint32(os.Getpid()) {
		t.Fatalf("record = %+v", info)
	}
	if want := filepath.Join(os.Getenv("USERPROFILE"), ".codex"); info.Profile != want {
		t.Fatalf("profile = %q, want %q", info.Profile, want)
	}
}

func TestReportRuntimeReadsLegacyDirectory(t *testing.T) {
	t.Setenv("USERPROFILE", t.TempDir())
	t.Setenv("LOCALAPPDATA", t.TempDir())
	t.Setenv("CODEX_HOME", "")
	record, err := json.Marshal(runtimeInfo{URL: "ws://127.0.0.1:7001", Token: []byte(strings.Repeat("b", 64)),
		Profile: filepath.Join(os.Getenv("USERPROFILE"), ".codex"), PID: uint32(os.Getpid())})
	if err != nil {
		t.Fatalf("encode record: %v", err)
	}
	sealed, err := protect(record, true)
	if err != nil {
		t.Skipf("protect needs DPAPI: %v", err)
	}
	if err := os.MkdirAll(legacyRuntimeDirectory(), 0700); err != nil {
		t.Fatalf("create legacy directory: %v", err)
	}
	if err := os.WriteFile(filepath.Join(legacyRuntimeDirectory(), fmt.Sprintf("%d.runtime", os.Getpid())), sealed, 0600); err != nil {
		t.Fatalf("write legacy record: %v", err)
	}
	reader, writer, err := os.Pipe()
	if err != nil {
		t.Fatalf("pipe: %v", err)
	}
	stdout := os.Stdout
	os.Stdout = writer
	reportErr := reportRuntime()
	os.Stdout = stdout
	writer.Close()
	if reportErr != nil {
		t.Fatalf("reportRuntime: %v", reportErr)
	}
	var info runtimeInfo
	if err := json.NewDecoder(reader).Decode(&info); err != nil {
		t.Fatalf("decode report: %v", err)
	}
	reader.Close()
	if info.URL != "ws://127.0.0.1:7001" || info.PID != uint32(os.Getpid()) {
		t.Fatalf("report = %+v", info)
	}
}
