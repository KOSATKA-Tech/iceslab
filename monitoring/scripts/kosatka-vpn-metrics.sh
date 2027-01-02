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
    SS_LISTEN=$(ss -lntH 2>/dev/null || true)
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
    declare -A _listening=()
    while read -r _state _recvq _sendq _addr _peer; do
      [ -n "${_addr:-}" ] || continue
      _listening["${_addr##*:}"]=1
    done <<< "$SS_LISTEN"
    echo "# HELP kosatka_tcp_port_up listener present on TCP port"
    echo "# TYPE kosatka_tcp_port_up gauge"
    for p in 443 2053 2443 8443 8444 9443 1337 1338; do
      if [ -n "${_listening[$p]:-}" ]; then v=1; else v=0; fi
      echo "kosatka_tcp_port_up{port=\"$p\"} $v"
    done
    AWG_OUT=""
    if [ -f /etc/amnezia/amneziawg/awg3.conf ] || [ -f /etc/amnezia/amneziawg/awg0.conf ]; then
      if command -v awg >/dev/null 2>&1; then AWG_OUT=$(awg show awg3 2>/dev/null || true); fi
      if pgrep -f 'amneziawg-go' >/dev/null 2>&1 || [ -n "$AWG_OUT" ]; then a=1; else a=0; fi
      echo "kosatka_process_up{process=\"amneziawg\"} $a"
    fi
    if [ -n "$AWG_OUT" ]; then
      n=$(printf '%s\n' "$AWG_OUT" | grep -c '^peer:' || true)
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
      echo "# HELP kosatka_node_cert_expiry_timestamp_seconds Panel-issued mTLS server certificate notAfter per node"
      echo "# TYPE kosatka_node_cert_expiry_timestamp_seconds gauge"
      q "select regexp_replace(lower(name), '[^a-z0-9_-]', '_', 'g') || '|' || extract(epoch from cert_not_after)::bigint from nodes where deleted_at is null and cert_not_after is not null" | while IFS='|' read -r name v; do [ -n "$name" ] && [ -n "$v" ] && echo "kosatka_node_cert_expiry_timestamp_seconds{node=\"$name\"} $v"; done
    )
  fi
  # Bot host Docker application container state and database metrics.
  # Probe Docker only on the bot host; on VPN nodes the directory is absent and
  # this skips two Docker CLI calls every minute.
  BOT_CONTAINERS=""
  if [ -d /home/bot/under-behind ] && command -v docker >/dev/null 2>&1; then
    BOT_CONTAINERS=$(docker ps -a --format '{{.Names}}' 2>/dev/null || true)
  fi
  if [ -n "$BOT_CONTAINERS" ] && printf '%s\n' "$BOT_CONTAINERS" | grep -qx 'under-behind-app-1'; then
    st=$(docker inspect -f '{{.State.Running}}' under-behind-app-1 2>/dev/null)
    [ "$st" = "true" ] && b=1 || b=0
    echo "# HELP kosatka_bot_container_up Telegram bot application container running"
    echo "# TYPE kosatka_bot_container_up gauge"
    echo "kosatka_bot_container_up{container=\"under-behind-app-1\"} $b"
  fi
  # Bot database commercial metrics (on the bot host only).
  if [ -n "$BOT_CONTAINERS" ] && printf '%s\n' "$BOT_CONTAINERS" | grep -qx 'under-behind-db-1'; then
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
    echo "# HELP kosatka_npd_receipts NPD receipt outbox rows by status"
    echo "# TYPE kosatka_npd_receipts gauge"
    bq "select status, count(*) from npd_receipts group by status" | while IFS='|' read -r st v; do [ -n "$st" ] && echo "kosatka_npd_receipts{status=\"$st\"} $v"; done
    undelivered=$(bq "select count(*) from npd_receipts where status='registered' and receipt_url is not null and delivered_at is null")
    echo "# HELP kosatka_npd_receipts_undelivered Registered receipts whose link has not been delivered to the client"
    echo "# TYPE kosatka_npd_receipts_undelivered gauge"
    [ -n "$undelivered" ] && echo "kosatka_npd_receipts_undelivered $undelivered"
    exhausted=$(bq "select count(*) from npd_receipts where status='registered' and delivered_at is null and delivery_error is not null and delivery_next_attempt_at is null")
    echo "# HELP kosatka_npd_delivery_exhausted Registered receipts with exhausted delivery retries"
    echo "# TYPE kosatka_npd_delivery_exhausted gauge"
    [ -n "$exhausted" ] && echo "kosatka_npd_delivery_exhausted $exhausted"
    stuck=$(bq "select count(*) from npd_receipts where status in ('pending','retry','processing') and created_at < now() - interval '15 minutes'")
    echo "# HELP kosatka_npd_receipts_stuck Receipts pending/retry/processing longer than 15 minutes"
    echo "# TYPE kosatka_npd_receipts_stuck gauge"
    [ -n "$stuck" ] && echo "kosatka_npd_receipts_stuck $stuck"
    reconcile_exhausted=$(bq "select count(*) from npd_receipts where status='unknown' and next_attempt_at is null")
    echo "# HELP kosatka_npd_receipts_reconcile_exhausted Ambiguous receipts with exhausted automatic FNS reconciliation"
    echo "# TYPE kosatka_npd_receipts_reconcile_exhausted gauge"
    [ -n "$reconcile_exhausted" ] && echo "kosatka_npd_receipts_reconcile_exhausted $reconcile_exhausted"
    auth_required=$(bq "select coalesce((select case when context_json::jsonb->>'key'='npd_auth' and context_json::jsonb->>'status'='firing' then 1 else 0 end from system_alerts where source='NPD' order by id desc limit 1),0)")
    echo "# HELP kosatka_npd_auth_required NPD worker requires owner re-authorization"
    echo "# TYPE kosatka_npd_auth_required gauge"
    [ -n "$auth_required" ] && echo "kosatka_npd_auth_required $auth_required"
    last_reg=$(bq "select coalesce(extract(epoch from max(registered_at))::bigint,0) from npd_receipts where registered_at is not null")
    echo "# HELP kosatka_npd_last_registered_timestamp_seconds Unix time of the latest registered NPD receipt"
    echo "# TYPE kosatka_npd_last_registered_timestamp_seconds gauge"
    [ -n "$last_reg" ] && echo "kosatka_npd_last_registered_timestamp_seconds $last_reg"
  fi
  # Certificate expiry / validation / autorenew inventory for active files.
  # Live chain/name/handshake checks are done separately by blackbox HTTPS
  # probes and the HY2 profile probe; this is the on-host source-of-truth view.
  declare -A _cert_end_cache=() _cert_epoch_cache=() _cert_match_cache=()
  emit_cert() {
    _name="$1"; _file="$2"; _mech="${3:-}"
    [ -r "$_file" ] || return 0
    _host="${_name#*:}"
    _cache_key="$_file|$_host"
    if [ -n "${_cert_end_cache[$_cache_key]:-}" ]; then
      _end="${_cert_end_cache[$_cache_key]}"
      _epoch="${_cert_epoch_cache[$_cache_key]}"
      _match="${_cert_match_cache[$_cache_key]:-}"
    else
      case "$_host" in
        *.*)
          _ossl=$(openssl x509 -in "$_file" -noout -enddate -checkhost "$_host" 2>/dev/null || true)
          _end_line="${_ossl%%$'\n'*}"
          case "$_end_line" in notAfter=*) _end="${_end_line#notAfter=}";; *) _end="";; esac
          case "$_ossl" in *"does match"*) _match=1;; *) _match=0;; esac
          ;;
        *)
          _ossl=$(openssl x509 -in "$_file" -noout -enddate 2>/dev/null || true)
          _end_line="${_ossl%%$'\n'*}"
          case "$_end_line" in notAfter=*) _end="${_end_line#notAfter=}";; *) _end="";; esac
          _match=""
          ;;
      esac
      [ -n "$_end" ] || return 0
      _epoch=$(date -d "$_end" +%s 2>/dev/null) || return 0
      _cert_end_cache[$_cache_key]="$_end"
      _cert_epoch_cache[$_cache_key]="$_epoch"
      _cert_match_cache[$_cache_key]="$_match"
    fi
    echo "kosatka_cert_expiry_timestamp_seconds{cert=\"$_name\"} $_epoch"
    case "$_host" in
      *.*)
        echo "kosatka_cert_file_hostname_match{cert=\"$_name\"} $_match"
        ;;
    esac
    if [ -n "$_mech" ]; then
      echo "kosatka_cert_autorenew_enabled{cert=\"$_name\",mechanism=\"$_mech\"} 1"
    fi
  }
  echo "# HELP kosatka_cert_expiry_timestamp_seconds Certificate notAfter as Unix time"
  echo "# TYPE kosatka_cert_expiry_timestamp_seconds gauge"
  echo "# HELP kosatka_cert_file_hostname_match On-disk certificate matches the name in its cert label"
  echo "# TYPE kosatka_cert_file_hostname_match gauge"
  echo "# HELP kosatka_cert_autorenew_enabled Certificate is covered by an automatic renewal mechanism"
  echo "# TYPE kosatka_cert_autorenew_enabled gauge"
  _certbot_timer=0
  if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet certbot.timer 2>/dev/null; then _certbot_timer=1; fi
  for _d in /etc/letsencrypt/live/*; do
    [ -d "$_d" ] || continue
    _cname=$(basename "$_d")
    emit_cert "le:$_cname" "$_d/fullchain.pem"
    if [ -f "/etc/letsencrypt/renewal/$_cname.conf" ]; then
      echo "kosatka_cert_autorenew_enabled{cert=\"le:$_cname\",mechanism=\"certbot\"} $_certbot_timer"
    fi
  done
  if [ -f /var/log/letsencrypt/letsencrypt.log ]; then
    echo "# HELP kosatka_cert_autorenew_last_run_timestamp_seconds Last certbot activity timestamp"
    echo "# TYPE kosatka_cert_autorenew_last_run_timestamp_seconds gauge"
    echo "kosatka_cert_autorenew_last_run_timestamp_seconds{mechanism=\"certbot\"} $(stat -c %Y /var/log/letsencrypt/letsencrypt.log 2>/dev/null || echo 0)"
  fi
  if [ -r /etc/hysteria/config.yaml ]; then
    _hcert=$(awk -F': *' '/^[[:space:]]*cert:/{print $2; exit}' /etc/hysteria/config.yaml | tr -d '"')
    case "$_hcert" in
      /etc/letsencrypt/live/*)
        # Certbot issues this file; verify renewal actually restarts hysteria
        # so the new certificate is served, not merely written to disk.
        if [ -r "$_hcert" ]; then
          _hdomain=$(basename "$(dirname "$_hcert")")
          _hconf="/etc/letsencrypt/renewal/$_hdomain.conf"
          _hook=0
          if [ -r "$_hconf" ] && grep -qE '^renew_hook *=.*hysteria' "$_hconf"; then _hook=1; fi
          echo "# HELP kosatka_cert_service_reload_hook Renewal hook reloads the consuming service"
          echo "# TYPE kosatka_cert_service_reload_hook gauge"
          echo "kosatka_cert_service_reload_hook{cert=\"le:$_hdomain\",service=\"hysteria\"} $_hook"
        fi
        ;;
      "") ;;
      *) emit_cert "hysteria:$(basename "$(dirname "$_hcert")")" "$_hcert" ;;
    esac
    if grep -qE '^[[:space:]]*acme:' /etc/hysteria/config.yaml 2>/dev/null; then
      for _f in /acme/certificates/*/*/*.crt; do
        [ -f "$_f" ] && emit_cert "hysteria-acme:$(basename "$_f" .crt)" "$_f" hysteria-acme
      done
    fi
  fi
  emit_cert "singbox:self-signed" /etc/sing-box/cert.pem
  _caddy_active=0
  if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet caddy 2>/dev/null; then _caddy_active=1; fi
  for _f in /var/lib/caddy/.local/share/caddy/certificates/*/*/*.crt; do
    if [ -f "$_f" ]; then
      _cn=$(basename "$_f" .crt)
      emit_cert "caddy:$_cn" "$_f"
      echo "kosatka_cert_autorenew_enabled{cert=\"caddy:$_cn\",mechanism=\"caddy\"} $_caddy_active"
    fi
  done
  # Live HTTPS certificate check against the local Caddy listener: verifies
  # chain/name (no -k) and reads the certificate the running service actually
  # presents, for panel/sub and the site origin on exit5.
  if command -v curl >/dev/null 2>&1 && command -v openssl >/dev/null 2>&1 &&      command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet caddy 2>/dev/null &&      [ -r /etc/caddy/Caddyfile ]; then
    echo "# HELP kosatka_cert_live_probe_success Local HTTPS probe validated the live certificate chain and name"
    echo "# TYPE kosatka_cert_live_probe_success gauge"
    echo "# HELP kosatka_cert_live_expiry_timestamp_seconds NotAfter of the certificate served by the live local service"
    echo "# TYPE kosatka_cert_live_expiry_timestamp_seconds gauge"
    for _h in $(grep -oE '^([a-zA-Z0-9.-]+\.)?kosatka\.tech[[:space:]]*\{' /etc/caddy/Caddyfile | awk '{print $1}' | sort -u); do
      _res=$(curl -sS -m 6 --resolve "$_h:443:127.0.0.1" -o /dev/null -w '%{http_code} %{ssl_verify_result}' "https://$_h/" 2>/dev/null || echo '000 1')
      _code=${_res%% *}; _verify=${_res##* }
      _ok=0
      case "$_code" in 2??|3??) [ "$_verify" = 0 ] && _ok=1 ;; esac
      echo "kosatka_cert_live_probe_success{site=\"$_h\",service=\"caddy\"} $_ok"
      _live=$(echo | timeout 5 openssl s_client -connect 127.0.0.1:443 -servername "$_h" 2>/dev/null | openssl x509 -enddate -noout 2>/dev/null | sed 's/^notAfter=//')
      _lepoch=""
      [ -n "$_live" ] && _lepoch=$(date -d "$_live" +%s 2>/dev/null)
      [ -n "$_lepoch" ] && echo "kosatka_cert_live_expiry_timestamp_seconds{site=\"$_h\",service=\"caddy\"} $_lepoch"
    done
  fi
  echo "# HELP kosatka_cert_inventory_timestamp_seconds Last certificate inventory refresh"
  echo "# TYPE kosatka_cert_inventory_timestamp_seconds gauge"
  echo "kosatka_cert_inventory_timestamp_seconds $(date +%s)"
} > "$OUT"
chmod 644 "$OUT"
mv -f "$OUT" "$DIR/vpn.prom"
