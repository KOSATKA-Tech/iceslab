package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/icecompany-tech/iceslab/apps/node/internal/dto"
	"github.com/icecompany-tech/iceslab/apps/node/internal/payload"
)

func TestApplyRelaysReplacesCommentedRulesAndPersists(t *testing.T) {
	oldExec, oldResolve, oldAllow := relayExec, relayResolveIPv4, fwAllow
	defer func() { relayExec, relayResolveIPv4, fwAllow = oldExec, oldResolve, oldAllow }()
	relayResolveIPv4 = func(context.Context, string) (string, error) { return "203.0.113.10", nil }
	fwAllow = func(context.Context, *slog.Logger, int, string) {}

	snapshot := "*nat\n-A PREROUTING -p tcp --dport 9999 -m comment --comment iceslab-relay-old -j DNAT --to-destination 203.0.113.9:443\nCOMMIT\n"
	var cmds []string
	relayExec = func(_ context.Context, name, stdin string, args ...string) (string, error) {
		cmds = append(cmds, name+" "+strings.Join(args, " "))
		switch name {
		case "iptables-save":
			return snapshot, nil
		case "iptables":
			joined := strings.Join(args, " ")
			if strings.Contains(joined, "-S PREROUTING") {
				return "-A PREROUTING -p tcp --dport 9999 -m comment --comment iceslab-relay-old -j DNAT --to-destination 203.0.113.9:443\n", nil
			}
			if strings.HasSuffix(joined, "-S POSTROUTING") || strings.HasSuffix(joined, "-S FORWARD") {
				return "-P " + map[bool]string{true: "POSTROUTING", false: "FORWARD"}[strings.Contains(joined, "POSTROUTING")] + " ACCEPT\n", nil
			}
			return "", nil
		}
		return "", nil
	}
	store := filepath.Join(t.TempDir(), "relays.json")
	s, err := New(Config{Logger: slog.New(slog.NewTextHandler(io.Discard, nil)), Payload: &payload.Payload{}, RelayStorePath: store})
	if err != nil {
		t.Fatal(err)
	}
	req := dto.ApplyRelaysRequest{Routes: []dto.RelayRouteSpec{
		{ID: "r1", Name: "DE via LV", Protocol: "tcp", ListenPort: 32063, TargetHost: "exit7.example", TargetPort: 443},
		{ID: "r2", Name: "DE hy2 via LV", Protocol: "udp", ListenPort: 13043, TargetHost: "exit7.example", TargetPort: 443},
	}}
	resp, err := s.applyRelays(context.Background(), req, true)
	if err != nil {
		t.Fatal(err)
	}
	if !resp.OK || resp.Applied != 2 || resp.Skipped != 0 {
		t.Fatalf("bad response: %+v", resp)
	}
	joined := strings.Join(cmds, "\n")
	if !strings.Contains(joined, "-t nat -D PREROUTING -p tcp --dport 9999 -m comment --comment iceslab-relay-old") {
		t.Fatalf("stale rule was not removed:\n%s", joined)
	}
	for _, want := range []string{
		"-t nat -I PREROUTING 1 -p tcp --dport 32063 -m comment --comment iceslab-relay-r1 -j DNAT --to-destination 203.0.113.10:443",
		"-t nat -I POSTROUTING 1 -p udp -d 203.0.113.10/32 --dport 443 -m conntrack --ctstate DNAT -m comment --comment iceslab-relay-r2 -j MASQUERADE",
		"-I FORWARD 1 -p tcp -d 203.0.113.10/32 --dport 443 -m conntrack --ctstate DNAT -m comment --comment iceslab-relay-r1 -j ACCEPT",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("missing command %q\n%s", want, joined)
		}
	}
	body, err := os.ReadFile(store)
	if err != nil {
		t.Fatal(err)
	}
	var got dto.ApplyRelaysRequest
	if err := json.Unmarshal(body, &got); err != nil || len(got.Routes) != 2 {
		t.Fatalf("bad store %s err=%v", body, err)
	}
}

func TestApplyRelaysRollsBackWhenAddFails(t *testing.T) {
	oldExec, oldResolve, oldAllow := relayExec, relayResolveIPv4, fwAllow
	defer func() { relayExec, relayResolveIPv4, fwAllow = oldExec, oldResolve, oldAllow }()
	relayResolveIPv4 = func(context.Context, string) (string, error) { return "203.0.113.10", nil }
	fwAllow = func(context.Context, *slog.Logger, int, string) {}

	snapshot := "SNAP-V4"
	restored := false
	relayExec = func(_ context.Context, name, stdin string, args ...string) (string, error) {
		if name == "iptables-save" {
			return snapshot, nil
		}
		if name == "iptables-restore" {
			if stdin != snapshot {
				t.Fatalf("restore got %q", stdin)
			}
			restored = true
			return "", nil
		}
		if name == "iptables" {
			joined := strings.Join(args, " ")
			if strings.Contains(joined, "-S ") {
				return "", nil
			}
			if strings.Contains(joined, "-I POSTROUTING") {
				return "boom", errors.New("boom")
			}
		}
		return "", nil
	}
	s, _ := New(Config{Logger: slog.New(slog.NewTextHandler(io.Discard, nil)), Payload: &payload.Payload{}})
	_, err := s.applyRelays(context.Background(), dto.ApplyRelaysRequest{Routes: []dto.RelayRouteSpec{{ID: "r1", Name: "x", Protocol: "tcp", ListenPort: 32063, TargetHost: "203.0.113.10", TargetPort: 443}}}, true)
	if err == nil {
		t.Fatal("expected error")
	}
	if !restored {
		t.Fatal("expected iptables-restore rollback")
	}
}

func TestValidateRelayRoutesRejectsDuplicatesAndBadInput(t *testing.T) {
	oldResolve := relayResolveIPv4
	defer func() { relayResolveIPv4 = oldResolve }()
	relayResolveIPv4 = func(context.Context, string) (string, error) { return "203.0.113.10", nil }
	bad := [][]dto.RelayRouteSpec{
		{{ID: "a", Protocol: "icmp", ListenPort: 1, TargetHost: "x", TargetPort: 1}},
		{{ID: "a", Protocol: "tcp", ListenPort: 1, TargetHost: "x", TargetPort: 1}, {ID: "b", Protocol: "tcp", ListenPort: 1, TargetHost: "x", TargetPort: 2}},
		{{ID: "a", Protocol: "udp", ListenPort: 70000, TargetHost: "x", TargetPort: 1}},
		{{ID: "a", Protocol: "udp", ListenPort: 1, TargetHost: "bad host", TargetPort: 1}},
	}
	for _, routes := range bad {
		if _, err := validateRelayRoutes(context.Background(), routes); err == nil {
			t.Fatalf("expected rejection for %+v", routes)
		}
	}
}
