package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"github.com/gorilla/websocket"
	"golang.org/x/sys/windows"
)

type runtimeInfo struct {
	URL     string `json:"url"`
	Token   []byte `json:"token"`
	Profile string `json:"profile"`
	PID     uint32 `json:"pid"`
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		if exit, ok := err.(*exec.ExitError); ok {
			os.Exit(exit.ExitCode())
		}
		fmt.Fprintln(os.Stderr, "Copilot Bridge:", err)
		os.Exit(1)
	}
}

func run(args []string) error {
	if len(args) == 1 {
		switch args[0] {
		case "--bridge-runtime":
			return reportRuntime()
		case "--bridge-notify":
			environment, _ := windows.UTF16PtrFromString("Environment")
			notify := windows.NewLazySystemDLL("user32.dll").NewProc("SendMessageTimeoutW")
			// The timeout applies to each window receiving the broadcast.
			notify.Call(0xffff, 0x001a, 0, uintptr(unsafe.Pointer(environment)), 2, 150, 0)
			return nil
		}
	}
	path, err := findCodex()
	if err != nil {
		return err
	}
	if len(args) == 1 && args[0] == "--bridge-probe" {
		cmd := process(path, "app-server", "--help")
		output, err := cmd.Output()
		if err != nil || !bytes.Contains(output, []byte("--ws-token-sha256")) {
			return errors.New("the installed Codex app-server does not support authenticated loopback WebSocket")
		}
		return nil
	}
	if isPersistentAppServer(args) {
		attached, err := serve(path, args)
		if attached {
			return err
		}
		// No desktop input has been consumed. Retry the official CLI with its
		// original transport and arguments. Never replay an established session.
		fmt.Fprintln(os.Stderr, "Copilot Bridge: using native Codex transport")
	}
	cmd := process(path, args...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	return cmd.Run()
}

func process(path string, args ...string) *exec.Cmd {
	cmd := exec.Command(path, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000}
	return cmd
}

func findCodex() (string, error) {
	self, err := os.Executable()
	if err != nil {
		return "", err
	}
	local := filepath.Join(os.Getenv("LOCALAPPDATA"), "OpenAI", "Codex", "bin")
	matches, _ := filepath.Glob(filepath.Join(local, "*", "codex.exe"))
	store, _ := filepath.Glob(filepath.Join(os.Getenv("ProgramFiles"), "WindowsApps", "OpenAI.Codex_*", "app", "resources", "codex.exe"))
	// A Store package may be visible to os.Stat but denied by CreateProcess.
	// Prefer the per-user Codex installation, then the Store and bundled CLI.
	// Only probe version before forwarding; never replay desktop input.
	matches = append(matches, filepath.Join(local, "codex.exe"))
	bundled := []string{}
	for _, name := range []string{"ChatGPT", "ChatGPT-Bailian", "ChatGPT-Independent"} {
		files, _ := filepath.Glob(filepath.Join(os.Getenv("LOCALAPPDATA"), "OpenAI", name, "app-*", "resources", "codex.exe"))
		bundled = append(bundled, files...)
	}
	for _, group := range [][]string{matches, store, bundled} {
		type candidate struct {
			path     string
			modified time.Time
		}
		var candidates []candidate
		for _, path := range group {
			if !filepath.IsAbs(path) || strings.EqualFold(path, self) {
				continue
			}
			if info, err := os.Stat(path); err == nil && info.Mode().IsRegular() {
				candidates = append(candidates, candidate{path, info.ModTime()})
			}
		}
		sort.SliceStable(candidates, func(i, j int) bool { return candidates[i].modified.After(candidates[j].modified) })
		for _, c := range candidates {
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			cmd := exec.CommandContext(ctx, c.path, "--version")
			cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000}
			output, err := cmd.Output()
			cancel()
			if err == nil && bytes.Contains(output, []byte("codex-cli")) {
				return c.path, nil
			}
		}
	}
	return "", errors.New("no runnable Codex desktop binary was found")
}

func isPersistentAppServer(args []string) bool {
	server := false
	for i, arg := range args {
		switch arg {
		case "--print-startup-config", "--startup-oauth", "--startup-sign-out", "--help", "-h", "--version", "-V":
			return false
		case "app-server":
			server = true
			if i+1 < len(args) && !strings.HasPrefix(args[i+1], "-") {
				return false
			}
		}
	}
	return server
}

func serverArgs(args []string, url string, hash [32]byte) []string {
	var out []string
	for i := 0; i < len(args); i++ {
		name, _, inline := strings.Cut(args[i], "=")
		switch name {
		case "--stdio":
		case "--listen", "--ws-auth", "--ws-token-file", "--ws-token-sha256", "--ws-shared-secret-file",
			"--ws-issuer", "--ws-audience", "--ws-max-clock-skew-seconds":
			if !inline {
				i++
			}
		default:
			out = append(out, args[i])
		}
	}
	return append(out, "--listen", url, "--ws-auth", "capability-token", "--ws-token-sha256", hex.EncodeToString(hash[:]))
}

// Codex runs as an MSIX package, and its children write AppData through the
// package redirection layer, where renaming a freshly created temporary file
// can fail with EXDEV. Keep the record in the user profile instead: the
// packaged shim and the unpackaged Bridge see the same directory there.
func runtimeDirectory() string {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return legacyRuntimeDirectory()
	}
	return filepath.Join(home, ".copilot-bridge", "remote-runtime")
}

// Older shims published to LOCALAPPDATA. Keep reading that directory so a
// runtime started by a previous version stays reachable until Codex restarts.
func legacyRuntimeDirectory() string {
	return filepath.Join(os.Getenv("LOCALAPPDATA"), "CopilotBridgeRemote")
}

func protect(data []byte, encrypt bool) ([]byte, error) {
	if len(data) == 0 {
		return nil, errors.New("empty runtime record")
	}
	input := windows.DataBlob{Size: uint32(len(data)), Data: &data[0]}
	var output windows.DataBlob
	var err error
	if encrypt {
		err = windows.CryptProtectData(&input, nil, nil, 0, nil, 1, &output)
	} else {
		err = windows.CryptUnprotectData(&input, nil, nil, 0, nil, 1, &output)
	}
	if err != nil {
		return nil, err
	}
	defer windows.LocalFree(windows.Handle(uintptr(unsafe.Pointer(output.Data))))
	return bytes.Clone(unsafe.Slice(output.Data, output.Size)), nil
}

type runtimeCandidate struct {
	path string
	time time.Time
}

func runtimeCandidates() []runtimeCandidate {
	var candidates []runtimeCandidate
	for _, dir := range []string{runtimeDirectory(), legacyRuntimeDirectory()} {
		paths, _ := filepath.Glob(filepath.Join(dir, "*.runtime"))
		for _, path := range paths {
			if info, err := os.Stat(path); err == nil && info.Size() < 16_384 {
				candidates = append(candidates, runtimeCandidate{path, info.ModTime()})
			}
		}
	}
	sort.Slice(candidates, func(i, j int) bool { return candidates[i].time.After(candidates[j].time) })
	return candidates
}

func reportRuntime() error {
	for _, candidate := range runtimeCandidates() {
		content, err := os.ReadFile(candidate.path)
		if err != nil {
			continue
		}
		decoded, err := protect(content, false)
		var info runtimeInfo
		if err != nil || json.Unmarshal(decoded, &info) != nil {
			continue
		}
		handle, err := windows.OpenProcess(windows.SYNCHRONIZE, false, info.PID)
		if err != nil {
			continue
		}
		status, err := windows.WaitForSingleObject(handle, 0)
		windows.CloseHandle(handle)
		if err == nil && status == uint32(windows.WAIT_TIMEOUT) {
			return json.NewEncoder(os.Stdout).Encode(info)
		}
	}
	return errors.New("no running Copilot Bridge Codex runtime")
}

func publish(url string, token []byte, pid int) (string, error) {
	profile := os.Getenv("CODEX_HOME")
	if profile == "" {
		home, _ := os.UserHomeDir()
		profile = filepath.Join(home, ".codex")
	}
	record, err := json.Marshal(runtimeInfo{URL: url, Token: token, Profile: profile, PID: uint32(pid)})
	if err != nil {
		return "", err
	}
	sealed, err := protect(record, true)
	if err != nil {
		return "", err
	}
	dir := runtimeDirectory()
	if err := os.MkdirAll(dir, 0700); err != nil {
		return "", err
	}
	path := filepath.Join(dir, fmt.Sprintf("%d.runtime", os.Getpid()))
	// Write the final name in place: creating a temporary file and renaming it
	// fails inside the redirected AppData directory. The reader decrypts and
	// parses the record before it trusts the process id, so a record that was
	// only partially written is ignored.
	if err := os.WriteFile(path, sealed, 0600); err != nil {
		_ = os.Remove(path)
		return "", err
	}
	return path, nil
}

func serve(binary string, args []string) (bool, error) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return false, err
	}
	url := "ws://" + listener.Addr().String()
	listener.Close()
	token := []byte(hex.EncodeToString(randBytes()))
	cmd := process(binary, serverArgs(args, url, sha256.Sum256(token))...)
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		return false, err
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait(); close(done) }()
	defer func() {
		_ = cmd.Process.Kill()
		<-done
	}()

	header := http.Header{"Authorization": {"Bearer " + string(token)}}
	dialer := websocket.Dialer{HandshakeTimeout: 900 * time.Millisecond}
	var conn *websocket.Conn
	for deadline := time.Now().Add(12 * time.Second); time.Now().Before(deadline); time.Sleep(120 * time.Millisecond) {
		select {
		case <-done:
			return false, errors.New("Codex exited before opening the local connection")
		default:
		}
		conn, _, err = dialer.Dial(url, header)
		if err == nil {
			break
		}
	}
	if conn == nil {
		return false, errors.New("Codex local connection did not open")
	}
	defer conn.Close()
	if path, err := publish(url, token, cmd.Process.Pid); err == nil {
		defer os.Remove(path)
	} else {
		fmt.Fprintln(os.Stderr, "Copilot Bridge could not publish the Codex runtime:", err)
	}
	copyDone := make(chan struct{}, 2)
	go func() {
		defer func() { copyDone <- struct{}{} }()
		scanner := bufio.NewScanner(os.Stdin)
		scanner.Buffer(make([]byte, 64*1024), 32*1024*1024)
		for scanner.Scan() {
			if len(scanner.Bytes()) > 0 && conn.WriteMessage(websocket.TextMessage, scanner.Bytes()) != nil {
				return
			}
		}
	}()
	go func() {
		defer func() { copyDone <- struct{}{} }()
		for {
			_, message, err := conn.ReadMessage()
			if err != nil {
				return
			}
			if _, err := os.Stdout.Write(append(message, '\n')); err != nil {
				return
			}
		}
	}()
	select {
	case <-copyDone:
		return true, nil
	case err := <-done:
		return true, err
	}
}

func randBytes() []byte {
	data := make([]byte, 32)
	rand.Read(data)
	return data
}
