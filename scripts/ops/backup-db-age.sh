#!/usr/bin/env bash
# backup-db-age.sh
#
# Encrypted Postgres backup of the Iceslab panel database.
#
# pg_dump runs inside the panel's postgres container, the dump is gzipped and
# encrypted with age for the recipient in AGE_RECIPIENT_FILE. The result is a
# single 0600 file `iceslab-<UTC timestamp>.sql.gz.age` in BACKUP_DIR, and
# dumps older than RETENTION_DAYS are removed.
#
# Nothing secret is in this file: the database credentials are read from the
# panel's own env file at run time, the age recipient is a public key, and the
# private key never touches this host.
#
# Every host-specific value is an environment variable with a production
# default, so the systemd unit can override it through
# /etc/kosatka-backup/backup.env (see iceslab-backup-age.service).
#
# Restore (see docs/DISASTER_RECOVERY.md):
#   age -d -i "$AGE_KEY" -o panel.sql.gz iceslab-<ts>.sql.gz.age
#   gunzip -c panel.sql.gz | docker exec -i "$PG_CONTAINER" \
#     psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"

set -euo pipefail

ENV_FILE="${ENV_FILE:-/opt/iceslab/.env.production}"
BACKUP_DIR="${BACKUP_DIR:-/opt/iceslab/backups}"
PG_CONTAINER="${PG_CONTAINER:-iceslab-prod-postgres}"
BACKUP_PREFIX="${BACKUP_PREFIX:-iceslab}"
AGE_BIN="${AGE_BIN:-/usr/local/bin/age}"
AGE_RECIPIENT_FILE="${AGE_RECIPIENT_FILE:-/etc/kosatka-backup/recipient.txt}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"

log()  { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
fail() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; exit 1; }

# ───── Pre-flight ─────
[[ -r "$ENV_FILE" ]] || fail "missing or unreadable env file: $ENV_FILE"
[[ -r "$AGE_RECIPIENT_FILE" ]] || fail "missing age recipient file: $AGE_RECIPIENT_FILE"
[[ -x "$AGE_BIN" ]] || fail "age binary not found or not executable: $AGE_BIN"
command -v docker >/dev/null 2>&1 || fail "docker is not installed"

RECIPIENT="$(tr -d '[:space:]' < "$AGE_RECIPIENT_FILE")"
[[ -n "$RECIPIENT" ]] || fail "empty age recipient in $AGE_RECIPIENT_FILE"

# Read the three Postgres values out of the env file without sourcing it: the
# file also holds JWT_SECRET, webhook secrets and the node CA material, and a
# sourced file can execute anything it likes in this shell.
env_value() {
    local key="$1" line value
    line="$(grep -E "^${key}=" "$ENV_FILE" | tail -n 1 || true)"
    [[ -n "$line" ]] || fail "missing ${key} in ${ENV_FILE}"
    value="${line#*=}"
    # Strip one layer of matching quotes, if the operator added them.
    if [[ "$value" == \"*\" && "$value" == *\" ]]; then value="${value:1:${#value}-2}"; fi
    if [[ "$value" == \'*\' && "$value" == *\' ]]; then value="${value:1:${#value}-2}"; fi
    printf '%s' "$value"
}

POSTGRES_USER="$(env_value POSTGRES_USER)"
POSTGRES_DB="$(env_value POSTGRES_DB)"
POSTGRES_PASSWORD="$(env_value POSTGRES_PASSWORD)"
[[ -n "$POSTGRES_USER" && -n "$POSTGRES_DB" && -n "$POSTGRES_PASSWORD" ]] \
    || fail "POSTGRES_USER / POSTGRES_DB / POSTGRES_PASSWORD must not be empty"

# The container list goes into a variable first, never `| grep -q`: under
# pipefail grep leaving at the first match can kill `docker ps` with SIGPIPE,
# and a running container then reads as stopped.
if ! running="$(docker ps --format '{{.Names}}')"; then
    fail "docker ps failed, cannot tell which containers are running"
fi
if ! grep -qxF "$PG_CONTAINER" <<<"$running"; then
    fail "container ${PG_CONTAINER} is not running"
fi

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

# ───── Dump ─────
TS="$(date -u +%Y%m%dT%H%M%SZ)"
OUT="${BACKUP_DIR}/${BACKUP_PREFIX}-${TS}.sql.gz.age"
TMP="${OUT}.tmp"
trap 'rm -f "$TMP"' EXIT

# --clean --if-exists --no-owner --no-privileges: the same flags the repo's
# tar-backup uses, so a restore into a fresh database does not need the roles
# of the source cluster.
docker exec -e PGPASSWORD="$POSTGRES_PASSWORD" -i "$PG_CONTAINER" \
    pg_dump --clean --if-exists --no-owner --no-privileges \
            -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
    | gzip -9 \
    | "$AGE_BIN" -r "$RECIPIENT" -o "$TMP"

# pipefail already fails the script on a broken pg_dump; this catches the case
# where every stage exited 0 and still produced nothing.
[[ -s "$TMP" ]] || fail "backup file is empty, nothing was written"

chmod 600 "$TMP"
mv "$TMP" "$OUT"
trap - EXIT

# ───── Rotation ─────
# Age-based, not count-based: RETENTION_DAYS is a wall-clock promise, so a
# timer that was disabled for a month does not keep an unbounded pile.
find "$BACKUP_DIR" -maxdepth 1 -type f \
     -name "${BACKUP_PREFIX}-*.sql.gz.age" \
     -mtime "+${RETENTION_DAYS}" -print -delete

log "encrypted backup ok: ${OUT} ($(du -h "$OUT" | cut -f1))"
