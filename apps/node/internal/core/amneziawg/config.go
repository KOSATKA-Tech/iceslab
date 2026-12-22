// Package amneziawg implements CoreAdapter for AmneziaWG (DPI-resistant
// WireGuard fork). Slice 19 ships config generation and `awg syncconf`-based
// hot-reload — no kernel-module install or peer management yet (those land in
// the adapter and bootstrap commits).
//
// Obfuscation parameters split into two groups:
//   - Interface-immutable: S1-S4, H1-H4. Changing them requires bouncing every
//     client. Treated as set-once per inbound lifetime.
//   - Currently interface-fixed but client-tunable in upstream: Jc/Jmin/Jmax.
//     Phase 2 keeps them interface-wide for simplicity (matches bivlked's
//     installer); Phase 3 may diverge per-client if there's demand.
//
// Recommended defaults aim at Russian TSPU; admins override per-inbound in
// slice 23's editor (TSPU / Mobile / Custom presets).
package amneziawg

import (
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/icecompany-tech/iceslab/apps/node/internal/atomicfile"
)

// allowedHookPrefixes is the strict whitelist of commands acceptable in
// PostUp/PostDown. awg-quick treats those fields as a shell command, so
// anything outside this list — pipes, redirects, &&, $(...), backticks,
// arbitrary binaries — is rejected with an error before render.
var allowedHookPrefixes = []string{
	"iptables ",
	"ip6tables ",
	"ip ", // `ip route add ...` etc.
	"sysctl ",
	"echo ", // common in install-time NAT setup snippets
}

// validatePostHook returns an error unless `cmd` either is empty or starts
// with one of `allowedHookPrefixes` AND contains no shell metacharacters.
// Empty string is fine — render emits an unused PostUp/PostDown line in
// that case, awg-quick treats it as a no-op.
func validatePostHook(cmd string) error {
	if cmd == "" {
		return nil
	}
	for _, ch := range []string{";", "&", "|", "$", "`", "\n", ">", "<"} {
		if strings.Contains(cmd, ch) {
			return fmt.Errorf("disallowed shell metacharacter %q in hook", ch)
		}
	}
	for _, p := range allowedHookPrefixes {
		if strings.HasPrefix(cmd, p) {
			return nil
		}
	}
	return fmt.Errorf("hook command must start with one of: %s", strings.Join(allowedHookPrefixes, ", "))
}

// InboundConfig is the static part of the AmneziaWG interface — generated once
// from admin settings (slice 23 will move these into the inbounds table) and
// kept constant across user mutations. Peer set is passed separately to
// renderConfig because it changes per AddUser/RemoveUser.
type InboundConfig struct {
	// Interface is the name of the awg device, e.g. "awg0". Must match what
	// `awg syncconf <iface>` will receive.
	Interface string

	// ListenPort is the public UDP port advertised to clients. Default 51820.
	ListenPort int

	// PrivateKey is the server's WireGuard private key (base64, 32 bytes raw).
	PrivateKey string

	// Address is the server's IP inside the tunnel, in CIDR form
	// (e.g. "10.0.0.1/24"). Must match the subnet the IP allocator
	// (panel-backend amneziawg.service) is handing out from.
	Address string

	// Junk parameters — currently interface-fixed in MVP.
	Jc   int // junk packet count
	Jmin int // junk packet size min
	Jmax int // junk packet size max

	// Magic header sizes — interface-immutable. Bouncing rotates all clients.
	S1, S2, S3, S4 int

	// Magic header values — interface-immutable, must be 32-bit and pairwise
	// distinct from one another and from WireGuard's defaults (1..4).
	H1, H2, H3, H4 uint32

	// I1-I5: optional v2.0 mimicry signature packets (hex strings).
	// When set, the kernel module emits these before the real handshake
	// to disguise the flow as QUIC / DNS / etc. Empty disables that
	// slot. Set via panel UI; flow through wire JSON to here, then
	// rendered into the awg-quick `[Interface]` block.
	I1, I2, I3, I4, I5 string

	// AmneziaWG 3.1 optional parameters. Empty strings / false keep the
	// WireGuard-compatible defaults. H1Range..H4Range hold upstream range
	// syntax ("a-b"); the legacy uint32 H1..H4 remain the fixed-value form.
	HeaderProtectionKey                string
	ContentPaddingAddition             string
	RekeyAfterTime                     string
	RekeyTimeout                       string
	RejectAfterTime                    string
	KeepaliveTimeout                   string
	MaxHandshakeAttempts               string
	RandomTrailers                     bool
	DisableCookies                     bool
	H1Range, H2Range, H3Range, H4Range string

	// Optional NAT/forwarding setup. Each element is rendered as its own
	// `PostUp =` / `PostDown =` line (awg-quick runs them in order), and each
	// is validated by validatePostHook — so a multi-rule setup stays within
	// the strict no-shell-metacharacter whitelist instead of being chained
	// with `;`. If empty, defaults to FORWARD ACCEPT + MASQUERADE (see
	// withDefaults). Operators on tightly-firewalled hosts may override.
	PostUp   []string
	PostDown []string
}

// Peer is a single [Peer] block. Generated from a panel `amneziawg_peers` row.
type Peer struct {
	PublicKey string
	// AllowedIP is the peer's IP in CIDR /32 form, e.g. "10.0.0.2/32".
	AllowedIP string
}

func (c *InboundConfig) withDefaults() InboundConfig {
	out := *c
	if out.Interface == "" {
		out.Interface = "awg0"
	}
	if out.ListenPort == 0 {
		out.ListenPort = 51820
	}
	// Address / Jc / Jmin / Jmax / S1-S4 used to have hardcoded defaults
	// here (10.0.0.1/24, 4, 40, 70, 72, 56, 32, 16) — the TSPU-preset
	// values. That was wrong: zero is a legitimate value (operator wants
	// junk-obfuscation disabled), and the old subnet default collided
	// with some hosts' internal gateway. The panel UI now always sends explicit
	// values (per AmneziawgConfigSchema), so zero on the wire means
	// zero — not "use the default". Caught live cycle #6 2026-05-12:
	// admin set Jc=0 in UI to debug, server kept rendering Jc=4 because
	// of these defaults, handshake silently failed.
	if len(out.PostUp) == 0 {
		// Two things are needed for a client to actually reach the internet:
		//
		//  1. FORWARD ACCEPT for the wg interface. Hosts running Docker or ufw
		//     ship a `FORWARD` policy of DROP (ufw's DEFAULT_FORWARD_POLICY,
		//     Docker's own chain), so forwarded packets from a wg peer are
		//     dropped even though the handshake (INPUT to the wg process)
		//     succeeds — the client shows "Connected" but has no internet.
		//     We INSERT at the top (`-I FORWARD 1`) rather than append,
		//     because on a ufw host `-A FORWARD` lands AFTER ufw's
		//     reject-forward chain and never matches. Caught live 2026-07-12
		//     on a DROP-policy node: AmneziaWG handshaked but no traffic flowed.
		//
		//  2. MASQUERADE on WAN egress. `! -o %i` matches packets exiting on ANY
		//     interface OTHER than the wg interface itself — i.e. real WAN
		//     egress. The earlier default used `-o %i` which MASQUERADE'd
		//     traffic going TO peers and never NAT'd the actual internet-bound
		//     traffic, so RX/TX was massively asymmetric (server forwarded
		//     decrypted requests with private src 10.x, responses never routed
		//     back). `! -o %i` works regardless of WAN iface name.
		out.PostUp = []string{
			"iptables -I FORWARD 1 -i %i -j ACCEPT",
			"iptables -I FORWARD 1 -o %i -j ACCEPT",
			"iptables -t nat -A POSTROUTING ! -o %i -j MASQUERADE",
		}
	}
	if len(out.PostDown) == 0 {
		out.PostDown = []string{
			"iptables -D FORWARD -i %i -j ACCEPT",
			"iptables -D FORWARD -o %i -j ACCEPT",
			"iptables -t nat -D POSTROUTING ! -o %i -j MASQUERADE",
		}
	}
	return out
}

// validateWGKey enforces "looks like a WireGuard key": exactly 44 chars
// from the standard base64 alphabet, decodes to 32 bytes. Anything else
// (notably newlines, '[', '=' in wrong place, shell metacharacters) is
// rejected. Wave-14 #1: pre-wave panel-pushed PublicKey was written into
// awg-quick INI via fmt.Fprintf with no validation, so a '\n' in the value
// could close [Peer] and inject [Interface]/PostUp=sh -c ... → root RCE on
// every interface bring-up. Whitelist input format here defeats it.
func validateWGKey(s string) error {
	if len(s) != 44 {
		return fmt.Errorf("wg key must be 44 base64 chars (got %d)", len(s))
	}
	raw, err := base64.StdEncoding.DecodeString(s)
	if err != nil {
		return fmt.Errorf("wg key not valid base64: %w", err)
	}
	if len(raw) != 32 {
		return fmt.Errorf("wg key must decode to 32 bytes (got %d)", len(raw))
	}
	return nil
}

// validateAllowedIP enforces CIDR notation (e.g. "10.66.66.5/32"). Rejects
// anything net/netip can't parse — same wave-14 #1 RCE class as validateWGKey.
func validateAllowedIP(s string) error {
	if _, err := netip.ParsePrefix(s); err != nil {
		return fmt.Errorf("AllowedIP not a valid CIDR: %w", err)
	}
	return nil
}

func validUintRange(s string, bits int) bool {
	if s == "" {
		return false
	}
	parts := strings.Split(s, "-")
	if len(parts) > 2 {
		return false
	}
	maxv := uint64(^uint32(0))
	if bits == 16 {
		maxv = 65535
	}
	var lo, hi uint64
	for i, p := range parts {
		if p == "" {
			return false
		}
		for _, r := range p {
			if r < '0' || r > '9' {
				return false
			}
		}
		v, err := strconv.ParseUint(p, 10, 64)
		if err != nil || v > maxv {
			return false
		}
		if i == 0 {
			lo = v
			hi = v
		} else {
			hi = v
		}
	}
	return lo <= hi
}

func rangeBounds(s string) (uint64, uint64, bool) {
	parts := strings.Split(s, "-")
	if len(parts) < 1 || len(parts) > 2 {
		return 0, 0, false
	}
	lo, err := strconv.ParseUint(parts[0], 10, 64)
	if err != nil {
		return 0, 0, false
	}
	hi := lo
	if len(parts) == 2 {
		hi, err = strconv.ParseUint(parts[1], 10, 64)
		if err != nil {
			return 0, 0, false
		}
	}
	return lo, hi, lo <= hi
}

func validateHeaderProtectionKey(s string) error {
	if len(s) == 44 {
		if raw, err := base64.StdEncoding.DecodeString(s); err == nil && len(raw) == 32 {
			return nil
		}
	}
	if len(s) == 64 {
		if raw, err := hex.DecodeString(s); err == nil && len(raw) == 32 {
			return nil
		}
	}
	return errors.New("HeaderProtectionKey must be 32 bytes base64 or hex")
}

func validateCPS(s string) error {
	if len(s) > 512 {
		return errors.New("CPS signature too long")
	}
	for _, r := range s {
		if r < 0x20 || r > 0x7e {
			return errors.New("CPS signature contains control or non-ASCII bytes")
		}
	}
	return nil
}

func (c *InboundConfig) validate() error {
	if c.PrivateKey == "" {
		return errors.New("PrivateKey is required")
	}
	if err := validateWGKey(c.PrivateKey); err != nil {
		return fmt.Errorf("PrivateKey: %w", err)
	}
	// AWG 3.1: H values may be fixed uint32 (including 1..4 when Header
	// Protection is used) or ranges. Ranges must be valid and non-overlapping.
	type hr struct {
		name   string
		fixed  uint32
		rng    string
		lo, hi uint64
	}
	hs := []hr{{"H1", c.H1, c.H1Range, 0, 0}, {"H2", c.H2, c.H2Range, 0, 0}, {"H3", c.H3, c.H3Range, 0, 0}, {"H4", c.H4, c.H4Range, 0, 0}}
	for i := range hs {
		h := &hs[i]
		if h.rng != "" {
			lo, hi, ok := rangeBounds(h.rng)
			if !ok || lo == 0 || hi > uint64(^uint32(0)) {
				return fmt.Errorf("%s range %q is invalid", h.name, h.rng)
			}
			h.lo, h.hi = lo, hi
		} else {
			if h.fixed == 0 {
				return fmt.Errorf("%s is required (non-zero uint32 or range)", h.name)
			}
			h.lo, h.hi = uint64(h.fixed), uint64(h.fixed)
		}
	}
	for i := 0; i < len(hs); i++ {
		for j := i + 1; j < len(hs); j++ {
			if hs[i].lo <= hs[j].hi && hs[j].lo <= hs[i].hi {
				return fmt.Errorf("%s and %s must be distinct and non-overlapping", hs[i].name, hs[j].name)
			}
		}
	}
	if c.Jmin > c.Jmax {
		return fmt.Errorf("Jmin (%d) must be <= Jmax (%d)", c.Jmin, c.Jmax)
	}
	for _, v := range []struct{ name, val string }{{"ContentPaddingAddition", c.ContentPaddingAddition}, {"RekeyAfterTime", c.RekeyAfterTime}, {"RekeyTimeout", c.RekeyTimeout}, {"RejectAfterTime", c.RejectAfterTime}, {"KeepaliveTimeout", c.KeepaliveTimeout}, {"MaxHandshakeAttempts", c.MaxHandshakeAttempts}} {
		if v.val != "" && !validUintRange(v.val, 32) {
			return fmt.Errorf("%s %q is invalid", v.name, v.val)
		}
	}
	if c.HeaderProtectionKey != "" {
		if err := validateHeaderProtectionKey(c.HeaderProtectionKey); err != nil {
			return err
		}
		if c.S1 < 12 || c.S2 < 12 || c.S3 < 12 || c.S4 < 12 {
			return errors.New("HeaderProtectionKey requires S1-S4 >= 12")
		}
	}
	for i, s := range []string{c.I1, c.I2, c.I3, c.I4, c.I5} {
		if s != "" {
			if err := validateCPS(s); err != nil {
				return fmt.Errorf("I%d: %w", i+1, err)
			}
		}
	}
	return nil
}

// renderConfig produces a complete awg-quick config string for the given peers.
// Output is plain text (not JSON) because that's what `awg syncconf` and
// `awg-quick` consume. Peers are written in the order received — caller is
// expected to sort by IP if it wants stable diffs.
func renderConfig(inbound InboundConfig, peers []Peer) (string, error) {
	if err := inbound.validate(); err != nil {
		return "", err
	}
	cfg := inbound.withDefaults()

	var b strings.Builder
	fmt.Fprintln(&b, "[Interface]")
	fmt.Fprintf(&b, "PrivateKey = %s\n", cfg.PrivateKey)
	fmt.Fprintf(&b, "ListenPort = %d\n", cfg.ListenPort)
	fmt.Fprintf(&b, "Address = %s\n", cfg.Address)
	fmt.Fprintf(&b, "Jc = %d\n", cfg.Jc)
	fmt.Fprintf(&b, "Jmin = %d\n", cfg.Jmin)
	fmt.Fprintf(&b, "Jmax = %d\n", cfg.Jmax)
	fmt.Fprintf(&b, "S1 = %d\n", cfg.S1)
	fmt.Fprintf(&b, "S2 = %d\n", cfg.S2)
	fmt.Fprintf(&b, "S3 = %d\n", cfg.S3)
	fmt.Fprintf(&b, "S4 = %d\n", cfg.S4)
	renderHeader := func(name string, fixed uint32, rng string) string {
		if rng != "" {
			return rng
		}
		return fmt.Sprintf("%d", fixed)
	}
	fmt.Fprintf(&b, "H1 = %s\n", renderHeader("H1", cfg.H1, cfg.H1Range))
	fmt.Fprintf(&b, "H2 = %s\n", renderHeader("H2", cfg.H2, cfg.H2Range))
	fmt.Fprintf(&b, "H3 = %s\n", renderHeader("H3", cfg.H3, cfg.H3Range))
	fmt.Fprintf(&b, "H4 = %s\n", renderHeader("H4", cfg.H4, cfg.H4Range))
	if cfg.HeaderProtectionKey != "" {
		fmt.Fprintf(&b, "HeaderProtectionKey = %s\n", cfg.HeaderProtectionKey)
	}
	if cfg.ContentPaddingAddition != "" {
		fmt.Fprintf(&b, "ContentPaddingAddition = %s\n", cfg.ContentPaddingAddition)
	}
	if cfg.RekeyAfterTime != "" {
		fmt.Fprintf(&b, "RekeyAfterTime = %s\n", cfg.RekeyAfterTime)
	}
	if cfg.RekeyTimeout != "" {
		fmt.Fprintf(&b, "RekeyTimeout = %s\n", cfg.RekeyTimeout)
	}
	if cfg.RejectAfterTime != "" {
		fmt.Fprintf(&b, "RejectAfterTime = %s\n", cfg.RejectAfterTime)
	}
	if cfg.KeepaliveTimeout != "" {
		fmt.Fprintf(&b, "KeepaliveTimeout = %s\n", cfg.KeepaliveTimeout)
	}
	if cfg.MaxHandshakeAttempts != "" {
		fmt.Fprintf(&b, "MaxHandshakeAttempts = %s\n", cfg.MaxHandshakeAttempts)
	}
	if cfg.RandomTrailers {
		fmt.Fprintln(&b, "RandomTrailers = on")
	}
	if cfg.DisableCookies {
		fmt.Fprintln(&b, "DisableCookies = on")
	}
	// I1-I5 are emitted only when non-empty — empty strings mean "no
	// mimicry packet for this slot", and awg-quick rejects empty hex.
	for i, val := range []string{cfg.I1, cfg.I2, cfg.I3, cfg.I4, cfg.I5} {
		if val != "" {
			fmt.Fprintf(&b, "I%d = %s\n", i+1, val)
		}
	}
	// awg-quick evaluates PostUp/PostDown as a shell command, so anything
	// we render here runs as root on every interface bounce. PostUp/Down
	// are NOT accepted on the panel→node wire (see adapter.go ApplyInbound)
	// — they only reach this point from install-time env on the VPS, which
	// is admin-controlled. We still hard-whitelist allowed command prefixes
	// here as defence-in-depth so a future maintainer who plumbs them
	// through the wire by accident can't accidentally introduce RCE.
	// Each command is validated and emitted as its own PostUp/PostDown line;
	// awg-quick runs them in order. This keeps every rule inside the strict
	// single-command whitelist (validatePostHook rejects ';' and friends).
	for _, cmd := range cfg.PostUp {
		if err := validatePostHook(cmd); err != nil {
			return "", fmt.Errorf("PostUp: %w", err)
		}
		fmt.Fprintf(&b, "PostUp = %s\n", cmd)
	}
	for _, cmd := range cfg.PostDown {
		if err := validatePostHook(cmd); err != nil {
			return "", fmt.Errorf("PostDown: %w", err)
		}
		fmt.Fprintf(&b, "PostDown = %s\n", cmd)
	}

	for _, p := range peers {
		if p.PublicKey == "" || p.AllowedIP == "" {
			return "", fmt.Errorf("peer with empty PublicKey or AllowedIP: %+v", p)
		}
		if err := validateWGKey(p.PublicKey); err != nil {
			return "", fmt.Errorf("peer PublicKey: %w", err)
		}
		if err := validateAllowedIP(p.AllowedIP); err != nil {
			return "", fmt.Errorf("peer AllowedIP: %w", err)
		}
		fmt.Fprintln(&b)
		fmt.Fprintln(&b, "[Peer]")
		fmt.Fprintf(&b, "PublicKey = %s\n", p.PublicKey)
		fmt.Fprintf(&b, "AllowedIPs = %s\n", p.AllowedIP)
	}

	return b.String(), nil
}

// writeConfig atomically writes the awg config to disk via the shared
// atomicfile helper (fsync(file) + fsync(dir) for power-loss durability).
// Mode 0o600 — file contains the server's private key.
func writeConfig(path string, blob string) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("mkdir %s: %w", dir, err)
	}
	return atomicfile.Write(path, []byte(blob), 0o600)
}
