#!/bin/bash
# KOSATKA VPN node/host metrics for node_exporter textfile collector.
set -u
DIR="${KOSATKA_METRICS_DIR:-/var/lib/node_exporter/textfile_collector}"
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
      if pgrep -f 'amneziawg-go' >/dev/null 2>&1 || (command -v awg >/dev/null 2>&1 && awg show awg3 >/dev/null 2>&1); then a=1; else a=0; fi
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
      subs=$(q "select count(*) from users where deleted_at is null and status='active' and expire_at > now()")
      echo "# HELP kosatka_subscriptions_active Active users with unexpired subscription"
      echo "# TYPE kosatka_subscriptions_active gauge"
      echo "kosatka_subscriptions_active $subs"
      echo "# HELP kosatka_users_online Users active in the time window"
      echo "# TYPE kosatka_users_online gauge"
      q "select 'now', count(distinct ut.user_id) from user_traffic ut join users u on u.id=ut.user_id where u.deleted_at is null and ut.online_at > now() - interval '5 minutes' union all select 'today', count(distinct ut.user_id) from user_traffic ut join users u on u.id=ut.user_id where u.deleted_at is null and ut.online_at > date_trunc('day', now() at time zone 'utc') union all select 'week', count(distinct ut.user_id) from user_traffic ut join users u on u.id=ut.user_id where u.deleted_at is null and ut.online_at > now() - interval '7 days' union all select 'month', count(distinct ut.user_id) from user_traffic ut join users u on u.id=ut.user_id where u.deleted_at is null and ut.online_at > now() - interval '30 days'" | while IFS='|' read -r w v; do [ -n "$w" ] && echo "kosatka_users_online{window=\"$w\"} $v"; done
      echo "# HELP kosatka_traffic_bytes VPN traffic from node usage history"
      echo "# TYPE kosatka_traffic_bytes gauge"
      q "select 'today', coalesce(sum(download_bytes+upload_bytes),0) from node_usage_history where hour >= date_trunc('day', now() at time zone 'utc') union all select 'month', coalesce(sum(download_bytes+upload_bytes),0) from node_usage_history where hour >= date_trunc('month', now() at time zone 'utc') union all select 'year', coalesce(sum(download_bytes+upload_bytes),0) from node_usage_history where hour >= date_trunc('year', now() at time zone 'utc') union all select 'all', coalesce((select sum(lifetime_traffic_bytes) from user_traffic),0)" | while IFS='|' read -r w v; do [ -n "$w" ] && echo "kosatka_traffic_bytes{window=\"$w\"} $v"; done
      echo "# HELP kosatka_top_user_bytes Top users by traffic today"
      echo "# TYPE kosatka_top_user_bytes gauge"
      q "select regexp_replace(u.username, '[^A-Za-z0-9_.@-]', '_', 'g'), sum(nu.bytes_in+nu.bytes_out) from node_user_usage_history nu join users u on u.id=nu.user_id where nu.date=(now() at time zone 'utc')::date group by u.username order by 2 desc limit 10" | while IFS='|' read -r name v; do [ -n "$name" ] && echo "kosatka_top_user_bytes{user=\"$name\"} $v"; done
      echo "# HELP kosatka_node_traffic_bytes Traffic by node today"
      echo "# TYPE kosatka_node_traffic_bytes gauge"
      q "select regexp_replace(lower(n.name), '[^a-z0-9_-]', '_', 'g'), sum(nu.bytes_in+nu.bytes_out) from node_user_usage_history nu join nodes n on n.id=nu.node_id where nu.date=(now() at time zone 'utc')::date group by n.name order by 2 desc limit 25" | while IFS='|' read -r name v; do [ -n "$name" ] && echo "kosatka_node_traffic_bytes{node=\"$name\"} $v"; done
      echo "# HELP kosatka_protocol_users Users granted profiles by protocol"
      echo "# TYPE kosatka_protocol_users gauge"
      q "SELECT p.protocol, COUNT(DISTINCT u.id) FROM users u INNER JOIN group_members gm ON gm.user_id=u.id INNER JOIN group_profiles gp ON gp.group_id=gm.group_id INNER JOIN profiles p ON p.id=gp.profile_id WHERE u.deleted_at IS NULL AND p.enabled=true GROUP BY p.protocol" | while IFS='|' read -r proto v; do [ -n "$proto" ] && echo "kosatka_protocol_users{protocol=\"$proto\"} $v"; done
      echo "# HELP kosatka_protocol_profiles Enabled profiles by protocol"
      echo "# TYPE kosatka_protocol_profiles gauge"
      q "SELECT protocol, COUNT(*) FROM profiles WHERE enabled=true GROUP BY protocol" | while IFS='|' read -r proto v; do [ -n "$proto" ] && echo "kosatka_protocol_profiles{protocol=\"$proto\"} $v"; done
      echo "# HELP kosatka_devices_total Registered HWID devices"
      echo "# TYPE kosatka_devices_total gauge"
      dev=$(q "select count(*) from hwid_user_devices")
      echo "kosatka_devices_total $dev"
      echo "# HELP kosatka_abuse_events Anti-abuse policy triggers"
      echo "# TYPE kosatka_abuse_events gauge"
      abuse=$(q "select count(*) from (select u.id from users u join hwid_user_devices d on d.user_id=u.id where u.deleted_at is null and u.hwid_device_limit is not null and u.hwid_device_limit > 0 group by u.id, u.hwid_device_limit having count(d.id) >= u.hwid_device_limit) x")
      echo "kosatka_abuse_events{type=\"hwid_at_limit\"} ${abuse:-0}"
      echo "# HELP kosatka_subscription_requests Subscription fetch requests in last 24h"
      echo "# TYPE kosatka_subscription_requests gauge"
      sreq=$(q "select count(*) from subscription_request_history where requested_at > now() - interval '24 hours'")
      echo "kosatka_subscription_requests{window=\"24h\"} ${sreq:-0}"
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
  # Bot database commercial metrics (on the bot host only).
  if command -v docker >/dev/null 2>&1 && docker ps -a --format '{{.Names}}' 2>/dev/null | grep -q '^under-behind-db-1$'; then
    bq() { docker exec under-behind-db-1 sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "$1"' sh "$1" 2>/dev/null; }
    paying=$(bq "select count(distinct user_id) from payments where status='succeeded' and amount>0")
    active_subs=$(bq "select count(*) from subscriptions where status='active' and expires_at > now()")
    auto_ren=$(bq "select count(*) from renewal_agreements where status='active'")
    echo "# HELP kosatka_bot_paying_users Paying clients in the bot database"
    echo "# TYPE kosatka_bot_paying_users gauge"
    [ -n "$paying" ] && echo "kosatka_bot_paying_users $paying"
    echo "# HELP kosatka_bot_active_subscriptions Active bot subscriptions"
    echo "# TYPE kosatka_bot_active_subscriptions gauge"
    [ -n "$active_subs" ] && echo "kosatka_bot_active_subscriptions $active_subs"
    echo "# HELP kosatka_bot_auto_renewals Active auto-renewal agreements"
    echo "# TYPE kosatka_bot_auto_renewals gauge"
    [ -n "$auto_ren" ] && echo "kosatka_bot_auto_renewals $auto_ren"
    echo "# HELP kosatka_bot_revenue_rub Payment revenue in rubles by window (succeeded payments)"
    echo "# TYPE kosatka_bot_revenue_rub gauge"
    bq "select '24h', coalesce(sum(amount),0) from payments where status='succeeded' and created_at > now() - interval '24 hours' union all select '7d', coalesce(sum(amount),0) from payments where status='succeeded' and created_at > now() - interval '7 days' union all select '30d', coalesce(sum(amount),0) from payments where status='succeeded' and created_at > now() - interval '30 days'" | while IFS='|' read -r w v; do [ -n "$w" ] && echo "kosatka_bot_revenue_rub{window=\"$w\"} $v"; done
    echo "# HELP kosatka_bot_payments Payment attempts by status in last 24h"
    echo "# TYPE kosatka_bot_payments gauge"
    bq "select status, count(*) from payments where created_at > now() - interval '24 hours' group by status" | while IFS='|' read -r st v; do [ -n "$st" ] && echo "kosatka_bot_payments{status=\"$st\"} $v"; done
  fi
  # Certificate expiry (Unix seconds) for active TLS/ACME certs.
  emit_cert() {
    _name="$1"; _file="$2"
    [ -r "$_file" ] || return 0
    _end=$(openssl x509 -in "$_file" -enddate -noout 2>/dev/null | sed 's/^notAfter=//')
    [ -n "$_end" ] || return 0
    _epoch=$(date -d "$_end" +%s 2>/dev/null) || return 0
    echo "kosatka_cert_expiry_timestamp_seconds{cert=\"$_name\"} $_epoch"
  }
  echo "# HELP kosatka_cert_expiry_timestamp_seconds Certificate notAfter as Unix time"
  echo "# TYPE kosatka_cert_expiry_timestamp_seconds gauge"
  for _d in /etc/letsencrypt/live/*; do
    [ -d "$_d" ] || continue
    emit_cert "le:$(basename "$_d")" "$_d/fullchain.pem"
  done
  if [ -r /etc/hysteria/config.yaml ]; then
    _hcert=$(awk -F': *' '/^[[:space:]]*cert:/{print $2; exit}' /etc/hysteria/config.yaml | tr -d '"')
    case "$_hcert" in
      /etc/letsencrypt/live/*) ;;  # already covered by the le: series
      "") ;;
      *) emit_cert "hysteria:$(basename "$(dirname "$_hcert")")" "$_hcert" ;;
    esac
    if grep -qE '^[[:space:]]*acme:' /etc/hysteria/config.yaml 2>/dev/null; then
      for _f in /acme/certificates/*/*/*.crt; do
        [ -f "$_f" ] && emit_cert "hysteria-acme:$(basename "$_f" .crt)" "$_f"
      done
    fi
  fi
  emit_cert "singbox:self-signed" /etc/sing-box/cert.pem
  for _f in /var/lib/caddy/.local/share/caddy/certificates/*/*/*.crt; do
    [ -f "$_f" ] && emit_cert "caddy:$(basename "$_f" .crt)" "$_f"
  done
} > "$OUT"
chmod 644 "$OUT"
mv -f "$OUT" "$DIR/vpn.prom"
