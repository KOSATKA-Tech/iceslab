import { config } from '../../config.js';

/**
 * Tier-1 operational alerts from the panel.
 *
 * All notifications go through the single KOSATKA alert bridge (Rich renderer)
 * so panel events look identical to Alertmanager and bot health alerts: title,
 * severity, duration/start table, affected component/current/threshold, impact,
 * NSK timezone and the "Открыть график" button. The legacy direct Telegram
 * sender is kept only as an emergency fallback when the bridge is unset or
 * temporarily unreachable.
 */

type PanelAlertSeverity = 'critical' | 'warning' | 'info';

interface PanelAlertPayload {
  source: 'panel';
  alertname: 'KosatkaPanelAlert';
  key: string;
  status: 'firing';
  severity: PanelAlertSeverity;
  title: string;
  problem: string;
  component: string;
  current: string;
  threshold: string;
  impact: string;
  started_at: string;
}

function stripMarkdown(input: string): string {
  return input
    .replace(/\\_/g, '_')
    .replace(/\\([*`[\]])/g, '$1')
    .replace(/`/g, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/(^|\s)\*(.+?)\*(?=\s|$)/g, '$1$2')
    .trim();
}

function classifySeverity(rawTitle: string): PanelAlertSeverity {
  if (rawTitle.startsWith('🔴') || /critical|outage|down for all/i.test(rawTitle)) return 'critical';
  if (rawTitle.startsWith('⚠️') || rawTitle.startsWith('🪤')) return 'warning';
  return 'info';
}

function impactFor(title: string): string {
  const t = title.toLowerCase();
  if (t.includes('node')) return 'доступность VPN-узла требует проверки; возможен кратковременный обрыв подключений';
  if (t.includes('core restarted')) return 'возможен кратковременный обрыв подключений на узле';
  if (t.includes('honeypot')) return 'попытка сканирования или эксплуатации панели';
  if (t.includes('login')) return 'вход или блокировка входа администратора в панель';
  if (t.includes('keygen') || t.includes('bootstrap') || t.includes('import')) return 'изменение доступа или сертификатов панели';
  if (t.includes('connection log')) return 'изменение журнала подключений узла';
  if (t.includes('cascade')) return 'изменение маршрутизации каскадов';
  return 'требуется проверка администратора';
}

export function buildPanelAlertPayload(text: string, now = new Date()): PanelAlertPayload {
  const lines = text
    .split('\n')
    .map((line) => stripMarkdown(line))
    .filter(Boolean);
  const rawTitle = lines[0] || 'Событие панели';
  const title = rawTitle.replace(/^[^\p{L}\p{N}]+/u, '').trim() || rawTitle;
  const detailLines = lines.slice(1);
  const fields = new Map<string, string>();
  for (const line of detailLines) {
    const idx = line.indexOf(':');
    if (idx > 0) fields.set(line.slice(0, idx).trim().toLowerCase(), line.slice(idx + 1).trim());
  }
  const component =
    fields.get('node') ||
    fields.get('name') ||
    fields.get('host') ||
    fields.get('user') ||
    fields.get('service') ||
    'Panel';
  const current = detailLines.length ? detailLines.join('; ') : title;
  const stamp = now.toISOString();
  return {
    source: 'panel',
    alertname: 'KosatkaPanelAlert',
    key: `panel-${now.getTime()}-${Math.random().toString(36).slice(2, 8)}`,
    status: 'firing',
    severity: classifySeverity(rawTitle),
    title,
    problem: title,
    component,
    current,
    threshold: 'событие панели',
    impact: impactFor(title),
    started_at: stamp,
  };
}

async function sendLegacyDirect(text: string): Promise<void> {
  const token = config.TELEGRAM_BOT_TOKEN;
  const chatId = config.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return;
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: 'Markdown',
      disable_web_page_preview: true,
    }),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '<no body>');
    console.log(`[telegram-notify] HTTP ${res.status}: ${detail.slice(0, 200)}`);
  }
}


export interface PanelNodeAlertEvent {
  kind: 'firing' | 'resolved';
  severity: 'critical' | 'warning' | 'info';
  problem: string;
  component: string;
  current: string;
  threshold: string;
  impact: string;
  startedAt: string;
  endedAt?: string;
  nodeId: string;
}

interface PanelNodeAlertPayload extends Omit<PanelAlertPayload, 'alertname' | 'status'> {
  alertname: 'KosatkaNodeAlert';
  status: 'firing' | 'resolved';
  ended_at?: string;
}

export function buildPanelNodeAlertPayload(event: PanelNodeAlertEvent): PanelNodeAlertPayload {
  const resolved = event.kind === 'resolved';
  return {
    source: 'panel',
    alertname: 'KosatkaNodeAlert',
    key: `panel-node-${event.nodeId}`,
    status: event.kind,
    severity: event.severity,
    title: event.problem,
    problem: event.problem,
    component: event.component,
    current: event.current,
    threshold: event.threshold,
    impact: event.impact,
    started_at: event.startedAt,
    ...(resolved && event.endedAt ? { ended_at: event.endedAt } : {}),
  };
}

async function postBridge(payload: unknown): Promise<boolean> {
  const bridgeUrl = config.ALERT_BRIDGE_URL;
  if (!bridgeUrl) return false;
  try {
    const res = await fetch(bridgeUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) return true;
    const detail = await res.text().catch(() => '<no body>');
    console.log(`[alert-bridge] HTTP ${res.status}: ${detail.slice(0, 200)}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.log(`[alert-bridge] send failed: ${msg}`);
  }
  return false;
}

export async function notifyNodeHealthEvent(event: PanelNodeAlertEvent): Promise<void> {
  const resolved = event.kind === 'resolved';
  const fallback = resolved
    ? `✅ Проблема устранена: ${event.problem}\nСервис работает в штатном режиме.`
    : `${event.severity === 'critical' ? '🔴' : '⚠️'} ${event.problem}\n${event.current}\nПорог: ${event.threshold}\nВлияние: ${event.impact}`;
  if (await postBridge(buildPanelNodeAlertPayload(event))) return;
  try {
    await sendLegacyDirect(fallback);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.log(`[telegram-notify] send failed: ${msg}`);
  }
}

export function notifyNodeHealthEventAsync(event: PanelNodeAlertEvent): void {
  void notifyNodeHealthEvent(event);
}

export async function notifyTelegram(text: string): Promise<void> {
  if (await postBridge(buildPanelAlertPayload(text))) return;
  try {
    await sendLegacyDirect(text);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.log(`[telegram-notify] send failed: ${msg}`);
  }
}

/**
 * Fire-and-forget wrapper for call sites that shouldn't `await`. The promise
 * is discarded but errors are still caught inside notifyTelegram itself.
 */
export function notifyTelegramAsync(text: string): void {
  void notifyTelegram(text);
}

/**
 * Escape a user-supplied string for safe interpolation inside legacy
 * `Markdown` parse_mode bodies. We don't try to block-quote, we just
 * neutralize the metacharacters that would either crash Telegram's parser
 * ("Bad Request: can't parse entities") or let an attacker forge bold /
 * link / code-block sections inside an alert. Used for usernames, IPs,
 * error messages and anything else that ultimately comes from a user.
 *
 * Why not switch to `MarkdownV2`? V2 needs every reserved char escaped
 * everywhere, including in literal alert text we own, which makes the
 * call sites unreadable. Legacy `Markdown` only treats `_`, `*`, `[`, `` ` ``
 * as metacharacters, so escaping those is enough.
 */
export function escapeMarkdown(s: string): string {
  return s.replace(/([_*`[\]])/g, '\\$1');
}

/**
 * Coarsen an IP for operational alerts. Full IPs in a third-party chat
 * (Telegram) are operational PII, anyone with the bot token can see
 * every admin login source. Redacting to /24 (v4) or /48 (v6) keeps
 * useful "different geography" signal while dropping the last-mile bits
 * that identify a specific household / mobile carrier session.
 */
export function redactIp(input: string): string {
  if (!input) return '[redacted]';
  let ip = input.trim();
  if (ip.startsWith('[')) {
    const close = ip.indexOf(']');
    if (close > 0) ip = ip.slice(1, close);
  }
  const pct = ip.indexOf('%');
  if (pct >= 0) ip = ip.slice(0, pct);
  return _redactNormalizedIp(ip);
}

function _redactNormalizedIp(ip: string): string {
  const reMapped = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i;
  const reV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?::\d+)?$/;
  const mapped = reMapped.test(ip) ? ip.replace(/^::ffff:/i, '') : null;
  if (mapped) return redactIp(mapped);
  const m = ip.match(reV4);
  if (m) {
    const octets = [m[1], m[2], m[3], m[4]].map((p) => parseInt(p!, 10));
    if (octets.every((o) => o >= 0 && o <= 255)) {
      return `${octets[0]}.${octets[1]}.${octets[2]}.0/24`;
    }
  }
  if (ip.includes(':')) {
    const parts = ip.toLowerCase().split('::');
    if (parts.length > 2) return '[redacted]';
    const left = parts[0] ? parts[0]!.split(':') : [];
    const right = parts.length === 2 && parts[1] ? parts[1]!.split(':') : [];
    const fill = 8 - left.length - right.length;
    if (fill < 0) return '[redacted]';
    const full = [...left, ...Array(fill).fill('0'), ...right];
    const head = full.slice(0, 3).map((h) => h || '0').join(':');
    return `${head}::/48`;
  }
  return '[redacted]';
}

export function redactUsername(input: string): string {
  if (!input) return '[redacted]';
  const u = input.trim();
  if (u.length <= 2) return '***';
  return u.slice(0, 2) + '***';
}
