package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/icecompany-tech/iceslab/apps/node/internal/atomicfile"
	"github.com/icecompany-tech/iceslab/apps/node/internal/dto"
)

const relayCommentPrefix = "iceslab-relay-"

type relayResolved struct {
	spec dto.RelayRouteSpec
	ip   string
}

// swappable in tests; production shells out to iptables/iptables-save/restore.
var relayExec = func(ctx context.Context, name, stdin string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	if stdin != "" {
		cmd.Stdin = strings.NewReader(stdin)
	}
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	err := cmd.Run()
	return out.String(), err
}

var relayResolveIPv4 = func(ctx context.Context, host string) (string, error) {
	if ip := net.ParseIP(host); ip != nil {
		v4 := ip.To4()
		if v4 == nil {
			return "", errors.New("IPv6 relay targets are not supported")
		}
		return v4.String(), nil
	}
	ips, err := net.DefaultResolver.LookupIP(ctx, "ip4", host)
	if err != nil {
		return "", err
	}
	if len(ips) == 0 {
		return "", errors.New("no IPv4 address")
	}
	return ips[0].String(), nil
}

func validateRelayRoutes(ctx context.Context, routes []dto.RelayRouteSpec) ([]relayResolved, error) {
	seenID := map[string]bool{}
	seenPort := map[string]bool{}
	out := make([]relayResolved, 0, len(routes))
	if len(routes) > 256 {
		return nil, errors.New("too many relay routes")
	}
	for _, r := range routes {
		if r.ID == "" || len(r.ID) > 64 || strings.ContainsAny(r.ID, " \t\r\n\"'") {
			return nil, fmt.Errorf("invalid relay route id %q", r.ID)
		}
		if seenID[r.ID] {
			return nil, fmt.Errorf("duplicate relay route id %q", r.ID)
		}
		seenID[r.ID] = true
		if r.Protocol != "tcp" && r.Protocol != "udp" {
			return nil, fmt.Errorf("relay route %s: protocol must be tcp or udp", r.ID)
		}
		if r.ListenPort < 1 || r.ListenPort > 65535 || r.TargetPort < 1 || r.TargetPort > 65535 {
			return nil, fmt.Errorf("relay route %s: port out of range", r.ID)
		}
		key := fmt.Sprintf("%s/%d", r.Protocol, r.ListenPort)
		if seenPort[key] {
			return nil, fmt.Errorf("duplicate relay listener %s", key)
		}
		seenPort[key] = true
		host := strings.TrimSpace(r.TargetHost)
		if host == "" || len(host) > 253 || strings.ContainsAny(host, " \t\r\n/:") {
			return nil, fmt.Errorf("relay route %s: invalid target host", r.ID)
		}
		ip, err := relayResolveIPv4(ctx, host)
		if err != nil {
			return nil, fmt.Errorf("relay route %s: resolve %q: %w", r.ID, host, err)
		}
		out = append(out, relayResolved{spec: r, ip: ip})
	}
	return out, nil
}

func relayComment(id string) string { return relayCommentPrefix + id }

func listCommentedRules(ctx context.Context, table, chain string) ([]string, error) {
	args := []string{"-w", "5"}
	if table != "" {
		args = append(args, "-t", table)
	}
	args = append(args, "-S", chain)
	out, err := relayExec(ctx, "iptables", "", args...)
	if err != nil {
		return nil, fmt.Errorf("iptables %s: %w: %s", strings.Join(args, " "), err, strings.TrimSpace(out))
	}
	var rules []string
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "-A ") && strings.Contains(line, relayCommentPrefix) {
			rules = append(rules, line)
		}
	}
	return rules, nil
}

func deleteRelayRules(ctx context.Context) error {
	for _, loc := range []struct{ table, chain string }{
		{"nat", "PREROUTING"},
		{"nat", "POSTROUTING"},
		{"", "FORWARD"},
	} {
		rules, err := listCommentedRules(ctx, loc.table, loc.chain)
		if err != nil {
			return err
		}
		for _, line := range rules {
			fields := strings.Fields(line)
			if len(fields) < 2 || fields[0] != "-A" {
				continue
			}
			args := []string{"-w", "5"}
			if loc.table != "" {
				args = append(args, "-t", loc.table)
			}
			args = append(args, "-D")
			args = append(args, fields[1:]...)
			if out, err := relayExec(ctx, "iptables", "", args...); err != nil {
				return fmt.Errorf("delete relay rule: %w: %s", err, strings.TrimSpace(out))
			}
		}
	}
	return nil
}

func addRelayRules(ctx context.Context, routes []relayResolved) error {
	for _, r := range routes {
		p := r.spec.Protocol
		comment := relayComment(r.spec.ID)
		cmds := [][]string{
			{"-w", "5", "-t", "nat", "-I", "PREROUTING", "1", "-p", p, "--dport", fmt.Sprint(r.spec.ListenPort), "-m", "comment", "--comment", comment, "-j", "DNAT", "--to-destination", fmt.Sprintf("%s:%d", r.ip, r.spec.TargetPort)},
			{"-w", "5", "-t", "nat", "-I", "POSTROUTING", "1", "-p", p, "-d", r.ip + "/32", "--dport", fmt.Sprint(r.spec.TargetPort), "-m", "conntrack", "--ctstate", "DNAT", "-m", "comment", "--comment", comment, "-j", "MASQUERADE"},
			{"-w", "5", "-I", "FORWARD", "1", "-p", p, "-d", r.ip + "/32", "--dport", fmt.Sprint(r.spec.TargetPort), "-m", "conntrack", "--ctstate", "DNAT", "-m", "comment", "--comment", comment, "-j", "ACCEPT"},
		}
		for _, args := range cmds {
			if out, err := relayExec(ctx, "iptables", "", args...); err != nil {
				return fmt.Errorf("add relay rule: %w: %s", err, strings.TrimSpace(out))
			}
		}
	}
	return nil
}

func restoreIptables(ctx context.Context, snapshot string) {
	if snapshot == "" {
		return
	}
	_, _ = relayExec(ctx, "iptables-restore", snapshot)
}

func (s *Server) applyRelays(ctx context.Context, req dto.ApplyRelaysRequest, persist bool) (dto.ApplyRelaysResponse, error) {
	resolved, err := validateRelayRoutes(ctx, req.Routes)
	if err != nil {
		return dto.ApplyRelaysResponse{}, err
	}
	snapshot, err := relayExec(ctx, "iptables-save", "")
	if err != nil {
		return dto.ApplyRelaysResponse{}, fmt.Errorf("iptables-save: %w: %s", err, strings.TrimSpace(snapshot))
	}
	if err := deleteRelayRules(ctx); err != nil {
		restoreIptables(ctx, snapshot)
		return dto.ApplyRelaysResponse{}, err
	}
	if err := addRelayRules(ctx, resolved); err != nil {
		restoreIptables(ctx, snapshot)
		return dto.ApplyRelaysResponse{}, err
	}
	for _, r := range resolved {
		fwAllow(ctx, s.logger, r.spec.ListenPort, r.spec.Protocol)
	}
	if persist && s.cfg.RelayStorePath != "" {
		if err := writeRelayStore(s.cfg.RelayStorePath, req); err != nil {
			restoreIptables(ctx, snapshot)
			return dto.ApplyRelaysResponse{}, err
		}
	}
	return dto.ApplyRelaysResponse{OK: true, Applied: len(resolved), Skipped: 0}, nil
}

func writeRelayStore(path string, req dto.ApplyRelaysRequest) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	body, err := json.MarshalIndent(req, "", "  ")
	if err != nil {
		return err
	}
	return atomicfile.Write(path, body, 0o600)
}

func (s *Server) restoreRelays(ctx context.Context) {
	if s.cfg.RelayStorePath == "" {
		return
	}
	body, err := os.ReadFile(s.cfg.RelayStorePath)
	if err != nil {
		if !os.IsNotExist(err) {
			s.logger.Warn("restore relays: read store failed", "err", err)
		}
		return
	}
	var req dto.ApplyRelaysRequest
	if err := json.Unmarshal(body, &req); err != nil {
		s.logger.Error("restore relays: invalid store", "err", err)
		return
	}
	if _, err := s.applyRelays(ctx, req, false); err != nil {
		s.logger.Error("restore relays failed", "err", err)
		return
	}
	if len(req.Routes) > 0 {
		s.logger.Info("restored relay routes", "count", len(req.Routes))
	}
}

func (s *Server) handleApplyRelays(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "POST only")
		return
	}
	var req dto.ApplyRelaysRequest
	if err := decodeJSONBody(w, r, &req); err != nil {
		return
	}
	s.relayMu.Lock()
	defer s.relayMu.Unlock()
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 30*time.Second)
	defer cancel()
	resp, err := s.applyRelays(ctx, req, true)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "RELAY_APPLY_FAILED", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, resp)
}
