# External probe agents (optional)

External probe agents measure KOSATKA from networks that the managed monitoring
host cannot see (for example, a mobile carrier or a branch office). They are
optional: no production component requires them, and no Telegram alert fires
when an agent is absent or disconnected.

## Contract

- Registry: JSON file with `{"agents": [...]}` (see `agents.example.json`).
  Keep the registry on the external host only; it must not contain passwords or
  subscription URLs (URL is read from `subscription_url_file`, mode 0600).
- Disabled/absent agent → no `kosatka_external_probe_*` series. Prometheus
  treats this as "no data", never as a VPN outage.
- Metric labels: `agent`, `source`, `network`, `profile`, `label`, `protocol`,
  `stage`; metrics: `kosatka_external_probe_success`,
  `kosatka_external_probe_ttfb_seconds`,
  `kosatka_external_probe_timestamp_seconds`,
  `kosatka_external_probe_profiles_{total,ok,failed}`.
- Push modes: `file` (local node_exporter textfile collector), `ssh` (pipe to
  the managed monitoring host's textfile collector; needs a dedicated SSH key
  on the agent host) or `stdout`.
- Alerts only evaluate while the agent is fresh (`timestamp_seconds` newer than
  20 minutes). There is no stale-agent alert; Grafana shows agent freshness
  as a separate panel.

## Install on an external Linux host

1. Copy `monitoring/scripts/kosatka-external-probe-agent.py` to
   `/opt/kosatka-external-probe/kosatka-external-probe-agent.py` and make it
   executable; place reference `xray`/`hysteria` binaries in
   `/opt/kosatka-probe/`.
2. Write the subscription URL to `/etc/kosatka-external-probe/sub_url` mode
   0600 (the agent owner only).
3. Write `/etc/kosatka-external-probe/agents.json` from the example, set
   `enabled: true`, `id`, `source`, optional `interface` (e.g. `eth0`) and
   `push`. No personal path, interface or hostname is built into the script.
4. Install `kosatka-external-probe.service` and `.timer` from
   `monitoring/scripts/` and run `systemctl enable --now kosatka-external-probe.timer`.
5. Check in Grafana → `04. KOSATKA — Incident Triage`: the panel
   "Внешние probe-агенты: давность данных" shows the agent age; if it is not
   deployed, the panel shows "нет данных".

The managed server probe (`kosatka-vpn-probe.py`, timer on the monitoring host)
remains the required end-to-end check; it is never presented as a client-network
("Rostelecom") measurement. External agents are labelled by their configured
`source`/`network` and are separate from server checks.
