#!/bin/bash
# KOSATKA geodata mirror: pinned RoscomVPN compact pack, coordinated with
# panel-backend incy-geodata.ts manifest. A new upstream release must be
# verified against the manifest before updating these hashes.
set -euo pipefail
DIR=/var/www/geo
CADDYFILE=/etc/caddy/Caddyfile
GEOIP_URL="https://cdn.jsdelivr.net/gh/hydraponique/roscomvpn-geoip@202612221004/release/geoip.dat"
GEOSITE_URL="https://cdn.jsdelivr.net/gh/hydraponique/roscomvpn-geosite@202612050717/release/geosite.dat"
EXPECT_GEOIP="20d436f31cd67179053a97e8680336e661da2589c52e346e88026bcd36926286"
EXPECT_GEOSITE="e0677a9d8e8cda8190490edcb5045f23734cc27cba7de229d83bea7aa0fe429f"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
curl -sfL --max-time 60 "$GEOIP_URL" -o "$TMP/geoip.dat"
curl -sfL --max-time 60 "$GEOSITE_URL" -o "$TMP/geosite.dat"
check_file() {
  local f="$1" want="$2" got
  got=$(sha256sum "$TMP/$f" | awk '{print $1}')
  [ "$got" = "$want" ] || { echo "$(date -Is) $f sha256 mismatch: got $got want $want" >&2; exit 1; }
}
check_file geoip.dat "$EXPECT_GEOIP"
check_file geosite.dat "$EXPECT_GEOSITE"
changed=0
for f in geoip.dat geosite.dat; do
  if ! cmp -s "$TMP/$f" "$DIR/$f" 2>/dev/null; then
    cp -p "$DIR/$f" "$DIR/$f.bak" 2>/dev/null || true
    install -m 0644 "$TMP/$f" "$DIR/$f"
    changed=1
    echo "$(date -Is) updated $f -> $(stat -c%s "$DIR/$f")b"
  fi
done
printf '%s\n' "$EXPECT_GEOIP" > "$DIR/geoip.dat.sha256"
printf '%s\n' "$EXPECT_GEOSITE" > "$DIR/geosite.dat.sha256"
sha256sum "$DIR/geoip.dat" "$DIR/geosite.dat" > "$DIR/.hashes"
if [ "$changed" -eq 1 ]; then
  python3 - "$CADDYFILE" <<'PY'
import base64, json, re, shutil, sys, time
p = sys.argv[1]
cf = open(p).read()
def bump(m):
    prefix, old = m.group(1), m.group(2)
    try:
        d = json.loads(base64.b64decode(old))
    except Exception:
        return m.group(0)
    d["LastUpdated"] = str(int(time.time()))
    new = base64.b64encode(json.dumps(d, ensure_ascii=False, separators=(",", ":")).encode()).decode()
    return prefix + new
new_cf = re.sub(r"((?:happ|incy)://routing/onadd/)([A-Za-z0-9+/=]+)", bump, cf)
if new_cf == cf:
    print("no routing header changed")
    sys.exit(0)
shutil.copy(p, p + ".bak.geo")
open(p, "w").write(new_cf)
PY
  if caddy validate --config "$CADDYFILE" --adapter caddyfile >/dev/null 2>&1; then
    systemctl reload caddy
    echo "$(date -Is) bumped LastUpdated + reloaded caddy"
  else
    echo "$(date -Is) WARN caddy validate failed, restoring backup" >&2
    cp "$CADDYFILE.bak.geo" "$CADDYFILE"
    exit 1
  fi
fi
