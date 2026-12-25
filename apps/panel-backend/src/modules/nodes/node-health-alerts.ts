/**
 * Hysteresis + incident state for panel node health alerts.
 *
 * A single failed /healthz poll is a network blip, not an incident. A node
 * changes state only after FAIL_THRESHOLD consecutive failed polls and returns
 * to online only after RECOVER_THRESHOLD consecutive healthy polls. An incident
 * is announced once, when the failure is confirmed, and resolved only if that
 * incident was actually stored (i.e. announced earlier). This is the panel-side
 * half of the same rule Alertmanager applies with `for:` / `keep_firing_for:`.
 */
export type NodeHealthStatus = 'online' | 'unreachable' | 'degraded' | 'unknown' | string;

export interface NodeAlarmPending {
  /** 'online' means recovery; 'down' covers unreachable and degraded together. */
  target: 'online' | 'down';
  count: number;
  since: string;
  lastStatus: string;
  message: string | null;
}

export interface NodeAlarmIncident {
  startedAt: string;
  severity: 'critical' | 'warning';
  problem: string;
  component: string;
  status: string;
  reason: string;
}

export interface NodeAlarmState {
  pending?: NodeAlarmPending;
  incident?: NodeAlarmIncident;
}

export interface NodeAlarmSample {
  status: NodeHealthStatus;
  message: string | null;
  now: Date;
}

export interface NodeAlarmEvent {
  kind: 'firing' | 'resolved';
  severity: 'critical' | 'warning';
  problem: string;
  component: string;
  current: string;
  threshold: string;
  impact: string;
  startedAt: string;
  endedAt?: string;
}

export interface NodeAlarmDecision {
  state: NodeAlarmState;
  nextStatus: NodeHealthStatus;
  nextMessage: string | null;
  statusChanged: boolean;
  event?: NodeAlarmEvent;
}

export const NODE_FAIL_THRESHOLD = 3;
export const NODE_RECOVER_THRESHOLD = 3;

/** Human wording for the raw node-agent health string; never echo raw
 * name/address/last lines into the alert card. */
export function describeNodeReason(status: NodeHealthStatus, message: string | null): string {
  const raw = (message || '').trim();
  const low = raw.toLowerCase();
  if (!raw) return status === 'unreachable' ? 'нет ответа от агента' : 'часть сервисов узла не работает';
  if (low.includes('no internet egress')) return 'узел не может выйти в интернет';
  if (low.includes('system resolver not answering')) return 'не отвечает системный DNS';
  if (low.startsWith('not running:')) return `не запущены сервисы:${raw.slice('not running:'.length)}`;
  if (low.includes('timeout') || low.includes('aborted') || low.includes('fetch failed')) return 'нет ответа от агента';
  return status === 'unreachable' ? 'нет ответа от агента' : 'часть сервисов узла не работает';
}

export function nodeAlarmProblem(nodeName: string, status: NodeHealthStatus): string {
  if (status === 'degraded') return `Узел ${nodeName} работает с деградацией`;
  return `Узел ${nodeName} недоступен`;
}

export function nodeAlarmImpact(status: NodeHealthStatus, hasProfiles: boolean): string {
  if (!hasProfiles) return 'на узел не назначены активные профили; влияние на пользователей ограничено';
  if (status === 'degraded') return 'часть VPN-подключений через этот узел может работать нестабильно';
  return 'VPN-подключения через этот узел могут не работать';
}

export function applyNodeHealthSample(
  currentStatus: NodeHealthStatus,
  currentMessage: string | null,
  previous: NodeAlarmState,
  sample: NodeAlarmSample,
  opts: { nodeName: string; hasProfiles: boolean; failThreshold?: number; recoverThreshold?: number } = { nodeName: 'node', hasProfiles: true },
): NodeAlarmDecision {
  const failThreshold = opts.failThreshold ?? NODE_FAIL_THRESHOLD;
  const recoverThreshold = opts.recoverThreshold ?? NODE_RECOVER_THRESHOLD;
  const nowIso = sample.now.toISOString();
  const state: NodeAlarmState = {
    ...(previous.incident ? { incident: previous.incident } : {}),
  };

  // A brand-new node starts online without an incident and never alerts.
  if (currentStatus === 'unknown') {
    return {
      state,
      nextStatus: sample.status,
      nextMessage: sample.message,
      statusChanged: sample.status !== currentStatus,
    };
  }

  if (sample.status === currentStatus) {
    // Back to the stored state cancels any pending transition (flap absorbed).
    return {
      state,
      nextStatus: currentStatus,
      nextMessage: sample.message,
      statusChanged: false,
    };
  }

  const target = sample.status === 'online' ? 'online' : 'down';
  let pending: NodeAlarmPending;
  if (previous.pending && previous.pending.target === target) {
    pending = {
      ...previous.pending,
      count: previous.pending.count + 1,
      lastStatus: sample.status,
      message: sample.message,
    };
  } else {
    pending = { target, count: 1, since: nowIso, lastStatus: sample.status, message: sample.message };
  }
  const threshold = target === 'online' ? recoverThreshold : failThreshold;
  if (pending.count < threshold) {
    return {
      state: { ...state, pending },
      nextStatus: currentStatus,
      nextMessage: currentMessage,
      statusChanged: false,
    };
  }

  // Transition confirmed.
  if (target === 'online') {
    const incident = state.incident;
    if (incident) {
      const event: NodeAlarmEvent = {
        kind: 'resolved',
        severity: incident.severity,
        problem: incident.problem,
        component: incident.component,
        current: 'норма',
        threshold: `${recoverThreshold} успешные проверки подряд`,
        impact: 'узел снова отвечает, сервисы работают в штатном режиме',
        startedAt: incident.startedAt,
        endedAt: nowIso,
      };
      return {
        state: {},
        nextStatus: 'online',
        nextMessage: sample.message,
        statusChanged: true,
        event,
      };
    }
    // Never announced an incident -> no "node online" message.
    return {
      state: {},
      nextStatus: 'online',
      nextMessage: sample.message,
      statusChanged: true,
    };
  }

  // Failure confirmed. If an incident already exists, keep it without re-alerting.
  if (state.incident) {
    return {
      state,
      nextStatus: sample.status,
      nextMessage: sample.message,
      statusChanged: true,
    };
  }
  const severity: 'critical' | 'warning' =
    sample.status === 'unreachable' && opts.hasProfiles ? 'critical' : 'warning';
  const problem = nodeAlarmProblem(opts.nodeName, sample.status);
  const reason = describeNodeReason(sample.status, sample.message);
  const incident: NodeAlarmIncident = {
    startedAt: pending.since,
    severity,
    problem,
    component: opts.nodeName,
    status: sample.status,
    reason,
  };
  const event: NodeAlarmEvent = {
    kind: 'firing',
    severity,
    problem,
    component: opts.nodeName,
    current: reason,
    threshold: `${failThreshold} последовательные неуспешные проверки`,
    impact: nodeAlarmImpact(sample.status, opts.hasProfiles),
    startedAt: pending.since,
  };
  return {
    state: { incident },
    nextStatus: sample.status,
    nextMessage: sample.message,
    statusChanged: true,
    event,
  };
}
