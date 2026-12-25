import { describe, expect, it } from 'vitest';
import {
  applyNodeHealthSample,
  describeNodeReason,
  type NodeAlarmState,
} from './node-health-alerts.js';

const base = new Date('2026-12-25T05:00:00.000Z');
const at = (seconds: number) => new Date(base.getTime() + seconds * 1000);

function run(
  currentStatus: string,
  samples: { status: string; message?: string | null; t: number }[],
  opts = { nodeName: 'Prague', hasProfiles: true },
) {
  let state: NodeAlarmState = {};
  let status = currentStatus;
  let message: string | null = null;
  const events: string[] = [];
  const fired: unknown[] = [];
  for (const s of samples) {
    const d = applyNodeHealthSample(
      status,
      message,
      state,
      { status: s.status, message: s.message ?? null, now: at(s.t) },
      opts,
    );
    state = d.state;
    status = d.nextStatus;
    message = d.nextMessage;
    if (d.event) {
      events.push(`${d.event.kind}:${d.event.problem}`);
      fired.push(d.event);
    }
  }
  return { state, status, message, events, fired };
}

describe('panel node health hysteresis', () => {
  it('absorbs a short 2-poll outage without changing state or alerting', () => {
    const r = run('online', [
      { status: 'unreachable', t: 0 },
      { status: 'unreachable', t: 30 },
      { status: 'online', t: 60 },
    ]);
    expect(r.status).toBe('online');
    expect(r.events).toEqual([]);
    expect(r.state).toEqual({});
  });

  it('confirms a long outage, keeps one alert and resolves only after stable recovery', () => {
    const r = run('online', [
      { status: 'unreachable', message: 'fetch failed', t: 0 },
      { status: 'unreachable', message: 'fetch failed', t: 30 },
      { status: 'unreachable', message: 'fetch failed', t: 60 },
      // repeated failure must not re-alert
      { status: 'unreachable', message: 'fetch failed', t: 120 },
      // a single and two-poll blip back online must not declare recovery
      { status: 'online', t: 150 },
      { status: 'online', t: 180 },
      { status: 'unreachable', message: 'fetch failed', t: 210 },
      // stable recovery: three online polls
      { status: 'online', t: 240 },
      { status: 'online', t: 270 },
      { status: 'online', t: 300 },
    ]);
    expect(r.status).toBe('online');
    expect(r.events).toEqual(['firing:Узел Prague недоступен', 'resolved:Узел Prague недоступен']);
    const firing = r.fired[0] as { kind: string; severity: string; startedAt: string; threshold: string; current: string; impact: string };
    expect(firing.kind).toBe('firing');
    expect(firing.severity).toBe('critical');
    expect(firing.startedAt).toBe(at(0).toISOString());
    expect(firing.current).toBe('нет ответа от агента');
    expect(firing.threshold).toBe('3 последовательные неуспешные проверки');
    expect(firing.impact).toContain('VPN-подключения');
    const resolved = r.fired[1] as { kind: string; startedAt: string; endedAt: string; impact: string; current: string };
    expect(resolved.kind).toBe('resolved');
    expect(resolved.startedAt).toBe(at(0).toISOString());
    expect(resolved.endedAt).toBe(at(300).toISOString());
    expect(resolved.current).toBe('норма');
    expect(resolved.impact).toContain('штатном режиме');
  });

  it('never sends Node online when there was no confirmed incident', () => {
    const r = run('unreachable', [
      { status: 'online', t: 0 },
      { status: 'online', t: 30 },
      { status: 'online', t: 60 },
    ]);
    expect(r.status).toBe('online');
    expect(r.events).toEqual([]);
    expect(r.state).toEqual({});
  });

  it('does not emit a critical alert for a degraded node without profiles', () => {
    const r = run(
      'online',
      [
        { status: 'degraded', message: 'system resolver not answering', t: 0 },
        { status: 'degraded', message: 'system resolver not answering', t: 30 },
        { status: 'degraded', message: 'system resolver not answering', t: 60 },
      ],
      { nodeName: 'Riga-2', hasProfiles: false },
    );
    expect(r.events).toEqual(['firing:Узел Riga-2 работает с деградацией']);
    const firing = r.fired[0] as { severity: string; current: string };
    expect(firing.severity).toBe('warning');
    expect(firing.current).toBe('не отвечает системный DNS');
  });

  it('translates known technical messages without raw name/address/last text', () => {
    expect(describeNodeReason('unreachable', 'no internet egress (node cannot reach the internet)')).toBe(
      'узел не может выйти в интернет',
    );
    expect(describeNodeReason('degraded', 'not running: hysteria, xray')).toBe('не запущены сервисы: hysteria, xray');
    expect(describeNodeReason('unreachable', 'This operation was aborted')).toBe('нет ответа от агента');
  });
});
