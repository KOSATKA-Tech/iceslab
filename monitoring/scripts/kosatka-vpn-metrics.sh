#!/bin/bash
# KOSATKA VPN node/host metrics for node_exporter textfile collector.
set -u
DIR=/var/lib/node_exporter/textfile_collector
mkdir -p "$DIR"
OUT="$DIR/vpn.prom.tmp"
IS_NODE=0
[ -f /etc/systemd/system/iceslab-node.service ] && IS_NODE=1
{
  if [ "$IS_NODE" = 1 ]; then
    echo "# HELP kosatka_service_up systemd unit active (1 yes / 0 no)"
    echo "# TYPE kosatka_service_up gauge"
    for svc in iceslab-node iceslab-xhttp hysteria; do
      unit="/etc/systemd/system/$svc.service"
      [ -f "$unit" ] || unit="/lib/systemd/system/$svc.service"
      [ -f "$unit" ] || unit="/usr/lib/systemd/system/$svc.service"
      [ -f "$unit" ] || continue
      if systemctl is-active --quiet "$svc" 2>/dev/null; then v=1; else v=0; fi
      echo "kosatka_service_up{service=\"$svc\"} $v"
    done
    if [ -x /usr/local/bin/xray ] || [ -x /usr/local/bin/iceslab-node ]; then
      echo "# HELP kosatka_process_up proxy core process running"
      echo "# TYPE kosatka_process_up gauge"
      pgrep -x xray >/dev/null 2>&1 && x=1 || x=0
      echo "kosatka_process_up{process=\"xray\"} $x"
    fi
    if [ -f /etc/amnezia/amneziawg/awg3.conf ] || [ -f /etc/amnezia/amneziawg/awg0.conf ]; then
      pgrep -f 'amneziawg-go' >/dev/null 2>&1 && a=1 || a=0
      echo "kosatka_process_up{process=\"amneziawg\"} $a"
    fi
    echo "# HELP kosatka_tcp_port_up listener present on TCP port"
    echo "# TYPE kosatka_tcp_port_up gauge"
    for p in 443 2053 2443 8443 8444 9443 1337 1338; do
      if ss -lnt 2>/dev/null | grep -q "[:.]$p[[:space:]]"; then v=1; else v=0; fi
      echo "kosatka_tcp_port_up{port=\"$p\"} $v"
    done
    if command -v awg >/dev/null 2>&1 && awg show awg3 >/dev/null 2>&1; then
      n=$(awg show awg3 2>/dev/null | grep -c '^peer:' || true)
      echo "# HELP kosatka_awg_peers configured peers on awg3"
      echo "# TYPE kosatka_awg_peers gauge"
      echo "kosatka_awg_peers{interface=\"awg3\"} ${n:-0}"
    fi
  fi
  # Panel database summary, only on the panel host.
  if [ -f /opt/iceslab/.env.production ] && command -v docker >/dev/null 2>&1; then
    ( cd /opt/iceslab || exit 0
      set -a; . ./.env.production 2>/dev/null; set +a
      q() { docker exec iceslab-prod-postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "$1" 2>/dev/null; }
      u=$(q "select count(*) from users where deleted_at is null and status='active'")
      n=$(q "select count(*) from nodes where deleted_at is null and status='online'")
      nd=$(q "select count(*) from nodes where deleted_at is null")
      echo "# HELP kosatka_panel_users Active users in the panel database"
      echo "# TYPE kosatka_panel_users gauge"
      [ -n "$u" ] && echo "kosatka_panel_users{state=\"active\"} $u"
      echo "# HELP kosatka_panel_nodes Nodes known to the panel"
      echo "# TYPE kosatka_panel_nodes gauge"
      [ -n "$n" ] && echo "kosatka_panel_nodes{state=\"online\"} $n"
      [ -n "$nd" ] && echo "kosatka_panel_nodes{state=\"total\"} $nd"
    )
  fi
  # Bot host Docker application container state.
  if command -v docker >/dev/null 2>&1 && docker ps -a --format '{{.Names}}' 2>/dev/null | grep -q '^under-behind-app-1$'; then
    st=$(docker inspect -f '{{.State.Running}}' under-behind-app-1 2>/dev/null)
    [ "$st" = "true" ] && b=1 || b=0
    echo "# HELP kosatka_bot_container_up Telegram bot application container running"
    echo "# TYPE kosatka_bot_container_up gauge"
    echo "kosatka_bot_container_up{container=\"under-behind-app-1\"} $b"
  fi
} > "$OUT"
chmod 644 "$OUT"
mv -f "$OUT" "$DIR/vpn.prom"
