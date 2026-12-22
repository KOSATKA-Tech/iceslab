package amneziawg

import (
	"encoding/json"
	"fmt"
	"net"
	"strconv"
	"strings"
)

// inboundCfgWire mirrors AmneziawgConfigSchema in
// apps/panel-backend/src/modules/inbounds/inbounds.schemas.ts.
//
// On the agent side we don't need ServerPublicKey — it's emitted by the
// panel into the wg-quick client conf, the server only ever uses the private
// half. We accept the field on the wire so the JSON shape stays identical
// and ignore it during mapping.
type inboundCfgWire struct {
	Subnet           string         `json:"subnet"`
	ServerPrivateKey string         `json:"serverPrivateKey"`
	ServerPublicKey  string         `json:"serverPublicKey"` // unused on agent
	Obfuscation      obfuscationCfg `json:"obfuscation"`
	// ListenPort is the UDP port the awg-quick interface should bind to.
	// Injected by panel-backend from inbound.port (binding-level field
	// above the protocol config) — see apps/panel-backend/src/modules/
	// inbounds/inbounds.queue.ts. When zero on the wire, we fall back to
	// the caller-supplied listenPort (install-time default). Caught live
	// cycle #6 2026-05-12: client wgconf advertised Endpoint=:443 but
	// the server bound 51820, all UDP packets fell on the floor.
	ListenPort int `json:"listenPort,omitempty"`
}

type obfuscationCfg struct {
	Jc   int             `json:"jc"`
	Jmin int             `json:"jmin"`
	Jmax int             `json:"jmax"`
	S1   int             `json:"s1"`
	S2   int             `json:"s2"`
	S3   int             `json:"s3"`
	S4   int             `json:"s4"`
	H1   json.RawMessage `json:"h1"`
	H2   json.RawMessage `json:"h2"`
	H3   json.RawMessage `json:"h3"`
	H4   json.RawMessage `json:"h4"`
	// I1-I5: optional v2.0 mimicry signature packets (hex string).
	// Empty disables that slot. Pass through to awg-quick which writes
	// them into the [Interface] block as `I1 = <hex>` etc.
	I1 string `json:"i1,omitempty"`
	I2 string `json:"i2,omitempty"`
	I3 string `json:"i3,omitempty"`
	I4 string `json:"i4,omitempty"`
	I5 string `json:"i5,omitempty"`
	// AmneziaWG 3.1
	HeaderProtectionKey    string `json:"headerProtectionKey,omitempty"`
	ContentPaddingAddition string `json:"contentPaddingAddition,omitempty"`
	RekeyAfterTime         string `json:"rekeyAfterTime,omitempty"`
	RekeyTimeout           string `json:"rekeyTimeout,omitempty"`
	RejectAfterTime        string `json:"rejectAfterTime,omitempty"`
	KeepaliveTimeout       string `json:"keepaliveTimeout,omitempty"`
	MaxHandshakeAttempts   string `json:"maxHandshakeAttempts,omitempty"`
	RandomTrailers         bool   `json:"randomTrailers,omitempty"`
	DisableCookies         bool   `json:"disableCookies,omitempty"`
}

func parseHeaderWire(raw json.RawMessage) (uint32, string, error) {
	if len(raw) == 0 {
		return 0, "", nil
	}
	var n uint32
	if err := json.Unmarshal(raw, &n); err == nil {
		return n, "", nil
	}
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		return 0, "", err
	}
	s = strings.TrimSpace(s)
	if strings.Contains(s, "-") {
		return 0, s, nil
	}
	v, err := strconv.ParseUint(s, 10, 32)
	if err != nil {
		return 0, "", err
	}
	return uint32(v), "", nil
}

// toInboundConfig maps wire onto the existing config.go InboundConfig.
// `Interface` and `ListenPort` are install-time identity (not in the wire),
// so the caller passes them in from the live adapter Config.
func (w inboundCfgWire) toInboundConfig(iface string, listenPort int) (InboundConfig, error) {
	addr, err := serverAddressFromSubnet(w.Subnet)
	if err != nil {
		return InboundConfig{}, err
	}
	// Prefer the port declared on the wire (per-inbound, set in panel UI);
	// fall back to the install-time default the caller passes in.
	port := listenPort
	if w.ListenPort > 0 {
		port = w.ListenPort
	}
	h1, h1r, err := parseHeaderWire(w.Obfuscation.H1)
	if err != nil {
		return InboundConfig{}, fmt.Errorf("h1: %w", err)
	}
	h2, h2r, err := parseHeaderWire(w.Obfuscation.H2)
	if err != nil {
		return InboundConfig{}, fmt.Errorf("h2: %w", err)
	}
	h3, h3r, err := parseHeaderWire(w.Obfuscation.H3)
	if err != nil {
		return InboundConfig{}, fmt.Errorf("h3: %w", err)
	}
	h4, h4r, err := parseHeaderWire(w.Obfuscation.H4)
	if err != nil {
		return InboundConfig{}, fmt.Errorf("h4: %w", err)
	}
	return InboundConfig{
		Interface:  iface,
		ListenPort: port,
		PrivateKey: w.ServerPrivateKey,
		Address:    addr,
		Jc:         w.Obfuscation.Jc,
		Jmin:       w.Obfuscation.Jmin,
		Jmax:       w.Obfuscation.Jmax,
		S1:         w.Obfuscation.S1,
		S2:         w.Obfuscation.S2,
		S3:         w.Obfuscation.S3,
		S4:         w.Obfuscation.S4,
		H1:         h1, H2: h2, H3: h3, H4: h4,
		H1Range: h1r, H2Range: h2r, H3Range: h3r, H4Range: h4r,
		I1: w.Obfuscation.I1, I2: w.Obfuscation.I2, I3: w.Obfuscation.I3, I4: w.Obfuscation.I4, I5: w.Obfuscation.I5,
		HeaderProtectionKey:    w.Obfuscation.HeaderProtectionKey,
		ContentPaddingAddition: w.Obfuscation.ContentPaddingAddition,
		RekeyAfterTime:         w.Obfuscation.RekeyAfterTime,
		RekeyTimeout:           w.Obfuscation.RekeyTimeout,
		RejectAfterTime:        w.Obfuscation.RejectAfterTime,
		KeepaliveTimeout:       w.Obfuscation.KeepaliveTimeout,
		MaxHandshakeAttempts:   w.Obfuscation.MaxHandshakeAttempts,
		RandomTrailers:         w.Obfuscation.RandomTrailers,
		DisableCookies:         w.Obfuscation.DisableCookies,
	}, nil
}

// serverAddressFromSubnet picks the first usable host of the subnet for the
// server's tunnel IP — by convention `.1`. Input "10.0.0.0/24" → "10.0.0.1/24".
func serverAddressFromSubnet(subnet string) (string, error) {
	ip, ipnet, err := net.ParseCIDR(subnet)
	if err != nil {
		return "", fmt.Errorf("parse subnet %q: %w", subnet, err)
	}
	v4 := ip.To4()
	if v4 == nil {
		return "", fmt.Errorf("subnet %q is not IPv4", subnet)
	}
	host := make(net.IP, 4)
	copy(host, v4)
	host[3]++
	ones, _ := ipnet.Mask.Size()
	return fmt.Sprintf("%s/%d", host.String(), ones), nil
}

// diffKind classifies a transition between two InboundConfig values:
//   - diffNone: byte-equivalent, no work
//   - diffSubnet: subnet/address changed — reject when peers exist (cannot
//     re-allocate without rotating every client)
//   - diffSyncconf: only S1-S4 / Jc/Jmin/Jmax changed — `awg syncconf` reloads
//     these without bouncing the interface
//   - diffRestart: H1-H4 / PrivateKey / ListenPort / Interface changed —
//     these are interface-immutable, syncconf can't apply them, full restart
//     required (admins are warned in panel UI)
type diffKind int

const (
	diffNone diffKind = iota
	diffSyncconf
	diffRestart
	diffSubnet
)

// classifyDiff compares old vs new and returns the strictest action required.
// "Strictest" means: subnet > restart > syncconf > none — if multiple changes
// happen at once we pick the one demanding the heaviest reload.
func classifyDiff(old, new InboundConfig) diffKind {
	if old.Address != new.Address {
		return diffSubnet
	}
	// AmneziaWG fork v1.0.20251009 does NOT apply Jc/Jmin/Jmax/S1-S4
	// changes via `awg syncconf` to a running interface — they're frozen
	// at interface init. Verified live cycle #6 2026-05-12: changed Jc 4→0
	// via panel UI, syncconf returned success, but `awg show awg0` still
	// reported jc=4 until awg-quick down/up bounced the interface. So
	// treat junk/magic-size changes as diffRestart, same as H1-H4 / key /
	// port — all interface-init-time-only fields.
	if old.PrivateKey != new.PrivateKey ||
		old.ListenPort != new.ListenPort ||
		old.Interface != new.Interface ||
		old.H1 != new.H1 || old.H2 != new.H2 || old.H3 != new.H3 || old.H4 != new.H4 ||
		old.S1 != new.S1 || old.S2 != new.S2 || old.S3 != new.S3 || old.S4 != new.S4 ||
		old.Jc != new.Jc || old.Jmin != new.Jmin || old.Jmax != new.Jmax ||
		old.H1Range != new.H1Range || old.H2Range != new.H2Range || old.H3Range != new.H3Range || old.H4Range != new.H4Range ||
		old.HeaderProtectionKey != new.HeaderProtectionKey || old.ContentPaddingAddition != new.ContentPaddingAddition ||
		old.RekeyAfterTime != new.RekeyAfterTime || old.RekeyTimeout != new.RekeyTimeout || old.RejectAfterTime != new.RejectAfterTime ||
		old.KeepaliveTimeout != new.KeepaliveTimeout || old.MaxHandshakeAttempts != new.MaxHandshakeAttempts ||
		old.RandomTrailers != new.RandomTrailers || old.DisableCookies != new.DisableCookies ||
		old.I1 != new.I1 || old.I2 != new.I2 || old.I3 != new.I3 || old.I4 != new.I4 || old.I5 != new.I5 {
		return diffRestart
	}
	return diffNone
}
