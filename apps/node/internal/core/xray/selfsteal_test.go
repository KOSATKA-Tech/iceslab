package xray

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"io"
	"log/slog"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestSelfSteal_ServesTLS13WithDomainCert starts the fallback on an ephemeral
// port, dials it as a TLS client, and checks: the handshake is TLS 1.3, the
// presented cert is for the configured domain, and the body is the benign page.
func TestSelfSteal_ServesTLS13WithDomainCert(t *testing.T) {
	// Bind an ephemeral port instead of the fixed :8443 so the test is isolated.
	var boundAddr string
	orig := selfStealListen
	selfStealListen = func(_ string) (net.Listener, error) {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			return nil, err
		}
		boundAddr = ln.Addr().String()
		return ln, nil
	}
	defer func() { selfStealListen = orig }()

	srv, err := startSelfSteal(selfStealAddr, []selfStealSite{{names: []string{"node.example.com"}}}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("startSelfSteal: %v", err)
	}
	defer func() { _ = srv.stop(context.Background()) }()

	// Give the goroutine a moment to begin serving.
	deadline := time.Now().Add(2 * time.Second)
	var conn *tls.Conn
	for time.Now().Before(deadline) {
		conn, err = tls.DialWithDialer(
			&net.Dialer{Timeout: 500 * time.Millisecond},
			"tcp", boundAddr,
			// We present a self-signed cert; the client must skip verification.
			&tls.Config{InsecureSkipVerify: true, ServerName: "node.example.com"},
		)
		if err == nil {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err != nil {
		t.Fatalf("tls dial: %v", err)
	}
	defer conn.Close()

	state := conn.ConnectionState()
	if state.Version != tls.VersionTLS13 {
		t.Errorf("expected TLS 1.3, got version 0x%x", state.Version)
	}
	if len(state.PeerCertificates) == 0 {
		t.Fatalf("no peer certificate presented")
	}
	leaf := state.PeerCertificates[0]
	if leaf.Subject.CommonName != "node.example.com" {
		t.Errorf("cert CN = %q, want node.example.com", leaf.Subject.CommonName)
	}
	foundSAN := false
	for _, dns := range leaf.DNSNames {
		if dns == "node.example.com" {
			foundSAN = true
		}
	}
	if !foundSAN {
		t.Errorf("cert SAN missing node.example.com: %v", leaf.DNSNames)
	}

	// Issue a plain HTTP GET over the TLS conn and confirm the benign body.
	req, _ := http.NewRequest(http.MethodGet, "https://node.example.com/", nil)
	if err := req.Write(conn); err != nil {
		t.Fatalf("write request: %v", err)
	}
	buf := make([]byte, 1024)
	n, _ := conn.Read(buf)
	resp := string(buf[:n])
	if !strings.Contains(resp, "It works!") {
		t.Errorf("unexpected fallback body: %q", resp)
	}
}

// TestGenerateSelfSignedCert covers the cert builder in isolation.
func TestGenerateSelfSignedCert(t *testing.T) {
	cert, err := generateSelfSignedCert("foo.bar")
	if err != nil {
		t.Fatalf("generateSelfSignedCert: %v", err)
	}
	if len(cert.Certificate) == 0 || cert.PrivateKey == nil {
		t.Fatalf("cert/key not populated")
	}
}

// TestSelfSteal_ReverseProxiesToUpstream (G1): with an upstream configured, a
// prober hitting the fallback over TLS gets the UPSTREAM's real content, not
// the stub landing page.
func TestSelfSteal_ReverseProxiesToUpstream(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, "REAL UPSTREAM CONTENT")
	}))
	defer upstream.Close()

	var boundAddr string
	orig := selfStealListen
	selfStealListen = func(_ string) (net.Listener, error) {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			return nil, err
		}
		boundAddr = ln.Addr().String()
		return ln, nil
	}
	defer func() { selfStealListen = orig }()

	sites := []selfStealSite{{names: []string{"node.example.com"}, upstream: upstream.URL}}
	srv, err := startSelfSteal(selfStealAddr, sites, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("startSelfSteal: %v", err)
	}
	defer func() { _ = srv.stop(context.Background()) }()
	if srv.key != selfStealKey(sites) {
		t.Errorf("server key = %q, want %q", srv.key, selfStealKey(sites))
	}

	client := &http.Client{
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{InsecureSkipVerify: true, ServerName: "node.example.com"},
		},
		Timeout: 2 * time.Second,
	}
	var body string
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		resp, derr := client.Get("https://" + boundAddr + "/")
		if derr != nil {
			time.Sleep(20 * time.Millisecond)
			continue
		}
		b, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		body = string(b)
		break
	}
	if !strings.Contains(body, "REAL UPSTREAM CONTENT") {
		t.Errorf("expected proxied upstream body, got %q", body)
	}
}

// TestBuildSelfStealHandler_Static: no upstream -> the benign static page.
func TestBuildSelfStealHandler_Static(t *testing.T) {
	h, err := buildSelfStealHandler("", slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("buildSelfStealHandler: %v", err)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
	if !strings.Contains(rec.Body.String(), "It works!") {
		t.Errorf("static handler body = %q", rec.Body.String())
	}
}

// TestBuildSelfStealHandler_RejectsInvalidUpstream: a non-http(s) or hostless
// upstream is refused at build time (the operator gets a clear failure).
func TestBuildSelfStealHandler_RejectsInvalidUpstream(t *testing.T) {
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	if _, err := buildSelfStealHandler("ftp://example.com", logger); err == nil {
		t.Errorf("expected error for non-http upstream scheme")
	}
	if _, err := buildSelfStealHandler("http://", logger); err == nil {
		t.Errorf("expected error for upstream with no host")
	}
}

// TestBuildSelfStealHandler_UpstreamErrorFallsBackToStatic (G1): an unreachable
// upstream must yield the static page, never a leaked Go proxy error that would
// flag the node to a prober.
func TestBuildSelfStealHandler_UpstreamErrorFallsBackToStatic(t *testing.T) {
	// 127.0.0.1:1 refuses connections.
	h, err := buildSelfStealHandler("http://127.0.0.1:1", slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("buildSelfStealHandler: %v", err)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
	if !strings.Contains(rec.Body.String(), "It works!") {
		t.Errorf("expected static fallback on upstream error, got %q", rec.Body.String())
	}
}

// writeTestLineage writes a PEM cert/key pair under root/<domain>, mimicking
// certbot's /etc/letsencrypt/live layout, with the given issuer organization.
func writeTestLineage(t *testing.T, root, domain, org string) {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 96))
	if err != nil {
		t.Fatalf("serial: %v", err)
	}
	tmpl := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: domain, Organization: []string{org}},
		DNSNames:              []string{domain},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(90 * 24 * time.Hour),
		KeyUsage:              x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	if err != nil {
		t.Fatalf("create cert: %v", err)
	}
	keyDER, err := x509.MarshalPKCS8PrivateKey(priv)
	if err != nil {
		t.Fatalf("marshal key: %v", err)
	}
	dir := filepath.Join(root, domain)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER})
	if err := os.WriteFile(filepath.Join(dir, "fullchain.pem"), certPEM, 0o600); err != nil {
		t.Fatalf("write cert: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "privkey.pem"), keyPEM, 0o600); err != nil {
		t.Fatalf("write key: %v", err)
	}
}

// TestSelfSteal_UsesLetsEncryptCertAndReloads verifies that a certbot lineage
// is preferred over the generated self-signed cert and that a renewal on disk
// is served without restarting the fallback (the certbot deploy hook only
// renews files; the running agent must not keep the old cert).
func TestSelfSteal_UsesLetsEncryptCertAndReloads(t *testing.T) {
	root := t.TempDir()
	origRoot := selfStealCertRoot
	selfStealCertRoot = root
	defer func() { selfStealCertRoot = origRoot }()
	writeTestLineage(t, root, "node.example.com", "Let's Encrypt Test")

	var boundAddr string
	orig := selfStealListen
	selfStealListen = func(_ string) (net.Listener, error) {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			return nil, err
		}
		boundAddr = ln.Addr().String()
		return ln, nil
	}
	defer func() { selfStealListen = orig }()

	srv, err := startSelfSteal(selfStealAddr, []selfStealSite{{names: []string{"node.example.com"}}}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("startSelfSteal: %v", err)
	}
	defer func() { _ = srv.stop(context.Background()) }()

	orgOf := func() string {
		t.Helper()
		deadline := time.Now().Add(2 * time.Second)
		for {
			conn, err := tls.DialWithDialer(&net.Dialer{Timeout: 500 * time.Millisecond}, "tcp", boundAddr,
				&tls.Config{InsecureSkipVerify: true, ServerName: "node.example.com"})
			if err == nil {
				defer conn.Close()
				st := conn.ConnectionState()
				if len(st.PeerCertificates) == 0 || len(st.PeerCertificates[0].Subject.Organization) == 0 {
					t.Fatalf("no organization in peer cert")
				}
				return st.PeerCertificates[0].Subject.Organization[0]
			}
			if time.Now().After(deadline) {
				t.Fatalf("tls dial: %v", err)
			}
			time.Sleep(20 * time.Millisecond)
		}
	}

	if got := orgOf(); got != "Let's Encrypt Test" {
		t.Fatalf("served cert org = %q, want Let's Encrypt Test (LE lineage must win over self-signed)", got)
	}
	// Simulate a deploy-hook renewal changing the lineage files in place.
	time.Sleep(10 * time.Millisecond)
	writeTestLineage(t, root, "node.example.com", "Let's Encrypt Renewed 2027")
	if got := orgOf(); got != "Let's Encrypt Renewed 2027" {
		t.Fatalf("served cert org after renewal = %q, want reloaded lineage", got)
	}
}

// TestSelfSteal_KeepsLastGoodWhenRenewalFilesBreak covers the failure half of a
// hot reload: certbot has already written new files but one is missing,
// partial, or belongs to another name. The fallback must keep serving the last
// valid certificate rather than silently downgrading to the generated
// self-signed cert, and must pick up the next complete valid lineage.
func TestSelfSteal_KeepsLastGoodWhenRenewalFilesBreak(t *testing.T) {
	root := t.TempDir()
	origRoot := selfStealCertRoot
	selfStealCertRoot = root
	defer func() { selfStealCertRoot = origRoot }()
	writeTestLineage(t, root, "node.example.com", "Let's Encrypt Good")

	var boundAddr string
	orig := selfStealListen
	selfStealListen = func(_ string) (net.Listener, error) {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			return nil, err
		}
		boundAddr = ln.Addr().String()
		return ln, nil
	}
	defer func() { selfStealListen = orig }()

	srv, err := startSelfSteal(selfStealAddr, []selfStealSite{{names: []string{"node.example.com"}}}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("startSelfSteal: %v", err)
	}
	defer func() { _ = srv.stop(context.Background()) }()

	orgOf := func() string {
		t.Helper()
		conn, err := tls.DialWithDialer(&net.Dialer{Timeout: 500 * time.Millisecond}, "tcp", boundAddr,
			&tls.Config{InsecureSkipVerify: true, ServerName: "node.example.com"})
		if err != nil {
			t.Fatalf("tls dial: %v", err)
		}
		defer conn.Close()
		leaf := conn.ConnectionState().PeerCertificates[0]
		if len(leaf.Subject.Organization) == 0 {
			return ""
		}
		return leaf.Subject.Organization[0]
	}
	if got := orgOf(); got != "Let's Encrypt Good" {
		t.Fatalf("initial cert org = %q, want Let's Encrypt Good", got)
	}

	dir := filepath.Join(root, "node.example.com")
	certPath := filepath.Join(dir, "fullchain.pem")
	keyPath := filepath.Join(dir, "privkey.pem")

	// A new mtime with a broken file: keep the last valid cert.
	time.Sleep(15 * time.Millisecond)
	if err := os.WriteFile(certPath, []byte("-----BEGIN CERTIFICATE-----\nbroken\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := orgOf(); got != "Let's Encrypt Good" {
		t.Fatalf("broken renewal cert org = %q, want last good Let's Encrypt Good (self-signed is %q)", got, "")
	}

	// A valid key/cert pair for another domain under this lineage: keep last good.
	writeTestLineage(t, root, "other.example.com", "Wrong Domain")
	for _, name := range []string{"fullchain.pem", "privkey.pem"} {
		body, err := os.ReadFile(filepath.Join(root, "other.example.com", name))
		if err != nil {
			t.Fatal(err)
		}
		time.Sleep(15 * time.Millisecond)
		if err := os.WriteFile(filepath.Join(dir, name), body, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if got := orgOf(); got != "Let's Encrypt Good" {
		t.Fatalf("wrong-name renewal cert org = %q, want last good Let's Encrypt Good", got)
	}

	// Missing file mid-renewal: keep last good.
	if err := os.Remove(certPath); err != nil {
		t.Fatal(err)
	}
	if got := orgOf(); got != "Let's Encrypt Good" {
		t.Fatalf("missing renewal cert org = %q, want last good Let's Encrypt Good", got)
	}

	// The next complete valid lineage must be picked up immediately.
	time.Sleep(15 * time.Millisecond)
	writeTestLineage(t, root, "node.example.com", "Let's Encrypt Renewed")
	if got := orgOf(); got != "Let's Encrypt Renewed" {
		t.Fatalf("renewed cert org = %q, want Let's Encrypt Renewed", got)
	}
	_ = keyPath
}
