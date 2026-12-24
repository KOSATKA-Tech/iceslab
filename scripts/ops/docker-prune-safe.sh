#!/usr/bin/env bash
# Weekly safe reclaim: build cache + dangling images/stopped containers only.
# NEVER touches volumes (postgres data lives there) — no --volumes, no -a.
set -e
docker builder prune -f --filter 'until=168h' >/dev/null 2>&1 || true
docker image prune -f >/dev/null 2>&1 || true
docker container prune -f >/dev/null 2>&1 || true
echo "$(date -Is) prune done; disk: $(df -h / | awk 'NR==2{print $5" used, "$4" free"}')"
