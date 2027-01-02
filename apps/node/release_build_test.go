package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Provisioning a node builds the agent from the pinned release tag. It must
// use the same deterministic flags as the release workflow, otherwise the
// binary sha256 pinned in Ansible differs from both the release asset and a
// fresh provision (the v0.3.1 pin problem).
func TestNodeInstallerBuildMatchesReleaseFlags(t *testing.T) {
	blob, err := os.ReadFile(filepath.Join("..", "..", "scripts", "install-iceslab-node.sh"))
	if err != nil {
		t.Fatal(err)
	}
	installer := string(blob)
	for _, want := range []string{
		`go build -trimpath`,
		`-ldflags="-s -w -buildid= -X main.version=${AGENT_VERSION}"`,
	} {
		if !strings.Contains(installer, want) {
			t.Errorf("install-iceslab-node.sh build lacks %q", want)
		}
	}
	rel, err := os.ReadFile(filepath.Join("..", "..", ".github", "workflows", "release.yml"))
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`-ldflags="-s -w -buildid= -X main.version=${TAG}"`} {
		if !strings.Contains(string(rel), want) {
			t.Errorf("release.yml build lacks %q", want)
		}
	}
}
