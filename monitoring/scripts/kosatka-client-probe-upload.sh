#!/bin/sh
# Run the client-path probe from the operator's Mac and upload its prom file to
# the monitoring host's node_exporter textfile collector.
#
# Host-specific paths/SSH are passed through environment variables; no secrets
# live in this file. Example LaunchAgent should call this script with the env
# values configured in the plist (see tech.kosatka.clientprobe.plist).
set -eu

export PATH=${PATH:-/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin}

: "${KOSATKA_RUN_DIR:?set KOSATKA_RUN_DIR (checkout with probe_sub_url.txt and core binaries)}"
PROBE_SCRIPT="${KOSATKA_PROBE_SCRIPT:-$KOSATKA_RUN_DIR/../iceslab-integrate/monitoring/scripts/kosatka-client-probe.py}"
SUB_URL_FILE="${KOSATKA_SUB_URL_FILE:-$KOSATKA_RUN_DIR/probe_sub_url.txt}"
OUT="${KOSATKA_PROBE_OUT:-/private/tmp/kosatka-client-probe.prom}"
UPLOAD_SSH="${KOSATKA_UPLOAD_SSH:?set KOSATKA_UPLOAD_SSH to the ssh target for the monitoring host}"
REMOTE_FILE="${KOSATKA_REMOTE_PROM_FILE:-/var/lib/node_exporter/textfile_collector/client_probe.prom}"

echo "start $(date -u +%Y-%m-%dT%H:%M:%SZ)"
python3 "$PROBE_SCRIPT" \
  --run-dir "$KOSATKA_RUN_DIR" \
  --sub-url-file "$SUB_URL_FILE" \
  --out "$OUT" \
  --timeout "${KOSATKA_PROBE_TIMEOUT:-5}"

# base64 keeps the textfile intact over ssh; pipe avoids a plaintext copy on the
# remote host and never puts the subscription URL on a command line.
base64 < "$OUT" | tr -d '\n' | ssh -o BatchMode=yes "$UPLOAD_SSH" \
  "base64 -d > '$REMOTE_FILE' && chmod 644 '$REMOTE_FILE'"
echo "uploaded $(date -u +%Y-%m-%dT%H:%M:%SZ)"
