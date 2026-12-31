import { z } from 'zod';
import type { SubscriptionEndpoint } from './subscription.formats.js';
import { isPlainXray } from './subscription.formats.js';

export const AUTO_PROTOCOLS = [
  'vless-reality',
  'vless-tls',
  'vless-xhttp',
  'hy2',
  'hy2-r',
] as const;
export type AutoProtocol = (typeof AUTO_PROTOCOLS)[number];

export const AUTO_STRATEGIES = ['leastPing', 'leastLoad'] as const;
export type AutoStrategy = (typeof AUTO_STRATEGIES)[number];

const ThresholdsSchema = z.object({
  minSuccessRate: z.number().min(0).max(1).default(0.5),
  maxTtfbMs: z.number().min(0).max(60000).default(5000),
  minSpeedMbps: z.number().min(0).max(100000).default(0),
  freshnessSec: z.number().int().min(60).max(3600).default(900),
});
export type AutoThresholds = z.infer<typeof ThresholdsSchema>;

export const AutoOptimalPolicySchema = z.object({
  enabled: z.boolean().default(true),
  allowedCountries: z
    .array(z.string().regex(/^[A-Za-z]{2}$/, 'country code must be 2 letters'))
    .max(64)
    .default([])
    .transform((v) => v.map((c) => c.toUpperCase())),
  allowedProtocols: z.array(z.enum(AUTO_PROTOCOLS)).default([...AUTO_PROTOCOLS]),
  allowedRelays: z.array(z.string().min(1).max(128)).max(128).default([]),
  excludedRelays: z.array(z.string().min(1).max(128)).max(128).default([]),
  excludedCandidates: z.array(z.string().min(1).max(256)).max(512).default([]),
  // Default: concurrent leastPing observatory at 2s. Xray clamps
  // burstObservatory's health-check interval to a 10s minimum (verified on
  // 26.11.9), so leastLoad cannot meet the Auto <=5s failover target.
  // 1s double-sampled routes unnecessarily (median lifetime ~7s, 96 switches/hr,
  // 39% of slow requests were first connections after a switch); 2s keeps
  // home-path failover under 5s while halving probe cycles, and 3s+ measured
  // over the 5s emergency target. See MASTER_TASKS 2026-12-26 experiments.
  strategy: z.enum(AUTO_STRATEGIES).default('leastPing'),
  probeIntervalSec: z.number().int().min(1).max(120).default(2),
  probeUrl: z.string().url().default('https://www.gstatic.com/generate_204'),
  enableConcurrency: z.boolean().default(true),
  thresholds: ThresholdsSchema.default({
    minSuccessRate: 0.5,
    maxTtfbMs: 5000,
    minSpeedMbps: 0,
    freshnessSec: 900,
  }),
});
export type AutoOptimalPolicy = z.infer<typeof AutoOptimalPolicySchema>;

export const DEFAULT_AUTO_OPTIMAL_POLICY: AutoOptimalPolicy = AutoOptimalPolicySchema.parse({});

/** Defensive read from app_settings: malformed rows must never break /sub. */
export function parseAutoOptimalPolicy(raw: unknown): AutoOptimalPolicy {
  const parsed = AutoOptimalPolicySchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : DEFAULT_AUTO_OPTIMAL_POLICY;
}

/**
 * Classify an Auto endpoint into one of the Xray-compatible protocol families.
 * AmneziaWG is handled by INCY's separate engine and cannot enter a single
 * Xray balancer; it is intentionally never classified here.
 */
export function autoProtocolOf(e: SubscriptionEndpoint): AutoProtocol | null {
  if (e.protocol === 'hysteria') {
    const method = e.obfuscation?.method ?? '';
    const name = e.obfuscation?.name ?? '';
    return method === 'finalmask-noise-r' || name.includes('r-hy2') ? 'hy2-r' : 'hy2';
  }
  if (e.protocol !== 'xray' || isPlainXray(e)) return null;
  if ((e.subprotocol ?? 'vless') !== 'vless') return null;
  const network = e.network ?? 'raw';
  if (network === 'xhttp') return 'vless-xhttp';
  if (network !== 'raw') return null;
  const security = e.securityLayer ?? 'default';
  if (security === 'tls') return 'vless-tls';
  if (security === 'default') return 'vless-reality';
  return null;
}

export interface AutoQualitySample {
  label: string;
  success: number | null;
  /** 24h average success ratio (availability history). */
  successRate: number | null;
  /** 1h average success ratio (recent stability, tie-breaker). */
  recentSuccessRate?: number | null;
  ttfbMs: number | null;
  speedMbps: number | null;
  /** 1h averages smooth out single jittery probes (anti-flapping). */
  avgTtfbMs?: number | null;
  avgSpeedMbps?: number | null;
  ageSec: number | null;
  fresh: boolean;
}

export interface AutoCandidate {
  /** Stable id: endpoint key or endpoint key + relay id. */
  id: string;
  endpoint: SubscriptionEndpoint;
  protocol: AutoProtocol;
  country: string;
  relayId: string | null;
  relayName: string | null;
  /** Operator route priority (lower = preferred primary relay), null for direct. */
  relayPriority: number | null;
  label: string;
  quality: AutoQualitySample | null;
}

export interface AutoExcludedCandidate {
  id: string;
  label: string;
  reason: string;
}

export interface AutoBuildResult {
  candidates: AutoCandidate[];
  excluded: AutoExcludedCandidate[];
  qualityAvailable: boolean;
}

function isFresh(q: AutoQualitySample, thresholds: AutoThresholds): boolean {
  // A known age is compared with the operator threshold; without one we trust
  // the provider's generic freshness flag. Missing/stale is unknown, never a
  // failure, so it never excludes a candidate.
  return q.ageSec !== null ? q.ageSec <= thresholds.freshnessSec : q.fresh;
}

function qualityExcludeReason(q: AutoQualitySample, thresholds: AutoThresholds): string | null {
  if (!isFresh(q, thresholds)) return null;
  // Hysteresis: never exclude on a single failed/missing current probe. An
  // outbound drops out only when its historical availability is below the
  // operator threshold; otherwise a transient blip would reshuffle the
  // subscription and make clients flap between routes. The client observatory
  // still stops using a dead outbound immediately.
  const rate = q.successRate ?? q.recentSuccessRate ?? null;
  if (thresholds.minSuccessRate > 0 && rate !== null && rate < thresholds.minSuccessRate) {
    return `success rate ${(rate * 100).toFixed(0)}% < ${(thresholds.minSuccessRate * 100).toFixed(0)}%`;
  }
  const ttfb = q.avgTtfbMs ?? q.ttfbMs;
  if (thresholds.maxTtfbMs > 0 && ttfb !== null && ttfb > thresholds.maxTtfbMs) {
    return `TTFB ${ttfb.toFixed(0)}ms > ${thresholds.maxTtfbMs}ms`;
  }
  const speed = q.avgSpeedMbps ?? q.speedMbps;
  if (thresholds.minSpeedMbps > 0 && speed !== null && speed < thresholds.minSpeedMbps) {
    return `speed ${speed.toFixed(1)} < ${thresholds.minSpeedMbps} Mbps`;
  }
  return null;
}

/**
 * Build the client-side Auto candidate list from declarative panel endpoints.
 *
 * Hard rule: RU exit nodes are never candidates, regardless of operator policy
 * (Moscow/Novosibirsk may only act as relays to a confirmed foreign exit; they
 * never appear as endpoint exits here). Client-side observatory/balancer makes
 * the final choice from the returned foreign candidates; server-side quality
 * only excludes clearly degraded routes and orders the list.
 */
export function buildAutoCandidates(
  endpoints: SubscriptionEndpoint[],
  policy: AutoOptimalPolicy,
  quality: Record<string, AutoQualitySample> = {},
): AutoBuildResult {
  const candidates: AutoCandidate[] = [];
  const excluded: AutoExcludedCandidate[] = [];
  const allowedProtocols = new Set(policy.allowedProtocols);
  const excludedCandidates = new Set(policy.excludedCandidates);
  const excludedRelays = new Set(policy.excludedRelays);
  const allowedRelays = new Set(policy.allowedRelays);

  const add = (
    e: SubscriptionEndpoint,
    protocol: AutoProtocol,
    id: string,
    relayId: string | null,
    relayName: string | null,
    relayPriority: number | null = null,
  ) => {
    const country = (e.countryCode ?? '').toUpperCase();
    const label = e.nodeName || id;
    if (!policy.enabled) {
      excluded.push({ id, label, reason: 'auto policy disabled' });
      return;
    }
    if (!allowedProtocols.has(protocol)) {
      excluded.push({ id, label, reason: `protocol ${protocol} disabled` });
      return;
    }
    if (!country) {
      // Fail closed: an exit whose country is unknown cannot be proven
      // foreign, so it must never enter Auto.
      excluded.push({ id, label, reason: 'exit country unknown' });
      return;
    }
    if (country === 'RU') {
      excluded.push({ id, label, reason: 'Russian exit forbidden' });
      return;
    }
    if (policy.allowedCountries.length > 0 && !policy.allowedCountries.includes(country)) {
      excluded.push({ id, label, reason: `country ${country || '?'} not allowed` });
      return;
    }
    if (excludedCandidates.has(id)) {
      excluded.push({ id, label, reason: 'candidate excluded by operator' });
      return;
    }
    if (relayId && excludedRelays.has(relayId)) {
      excluded.push({ id, label, reason: 'relay excluded by operator' });
      return;
    }
    if (relayName && excludedRelays.has(relayName)) {
      excluded.push({ id, label, reason: 'relay excluded by operator' });
      return;
    }
    if (allowedRelays.size > 0 && relayId !== null) {
      if (!allowedRelays.has(relayId) && !(relayName && allowedRelays.has(relayName))) {
        excluded.push({ id, label, reason: 'relay not in allowed list' });
        return;
      }
    }
    if (allowedRelays.size > 0 && relayId === null && !allowedRelays.has('direct')) {
      excluded.push({ id, label, reason: 'direct candidate not in allowed list' });
      return;
    }
    const q = quality[label] ?? null;
    const qReason = q ? qualityExcludeReason(q, policy.thresholds) : null;
    if (qReason) {
      excluded.push({ id, label, reason: qReason });
      return;
    }
    candidates.push({
      id,
      endpoint: { ...e },
      protocol,
      country,
      relayId,
      relayName,
      relayPriority,
      label,
      quality: q,
    });
  };

  const stripDirect = (e: SubscriptionEndpoint): SubscriptionEndpoint => {
    const { directHost: _dh, directPort: _dp, relayCandidates: _rc, ...rest } = e;
    return rest;
  };

  for (const e of endpoints) {
    if (e.autoOptimal !== true) continue;
    const protocol = autoProtocolOf(e);
    if (!protocol) continue;
    const relays = e.relayCandidates ?? [];
    if (relays.length > 0) {
      for (const c of relays) {
        const id = `${e.key ?? e.nodeId}:relay:${c.id}`;
        add(
          { ...stripDirect(e), host: c.host, port: c.port, key: id },
          protocol,
          id,
          c.id,
          c.name,
          c.priority,
        );
      }
      if (relays.some((c) => c.advertiseDirect)) {
        add(
          {
            ...stripDirect(e),
            host: e.directHost ?? e.host,
            port: e.directPort ?? e.port,
          },
          protocol,
          e.key ?? `${e.nodeId}:direct`,
          null,
          null,
        );
      }
    } else {
      add(stripDirect(e), protocol, e.key ?? `${e.nodeId}:direct`, null, null);
    }
  }

  // Best server-side quality first so fallbackTag prefers a healthy route.
  // Client observatory still decides the actual active route from the user's
  // own network; server numbers are only a tie-breaker/filter.
  const freshOf = (q: AutoQualitySample | null) =>
    q && isFresh(q, policy.thresholds) ? q : null;
  const hasQuality = candidates.some((c) => freshOf(c.quality) !== null);
  if (hasQuality) {
    candidates.sort((a, b) => {
      const qa = freshOf(a.quality);
      const qb = freshOf(b.quality);
      if (qa && !qb) return -1;
      if (!qa && qb) return 1;
      if (qa && qb) {
        const sr = (qb.recentSuccessRate ?? qb.successRate ?? 1) - (qa.recentSuccessRate ?? qa.successRate ?? 1);
        if (Math.abs(sr) > 0.01) return sr;
        const tt = (qa.avgTtfbMs ?? qa.ttfbMs ?? 1e9) - (qb.avgTtfbMs ?? qb.ttfbMs ?? 1e9);
        if (Math.abs(tt) > 1) return tt;
        const sp = (qb.avgSpeedMbps ?? qb.speedMbps ?? 0) - (qa.avgSpeedMbps ?? qa.speedMbps ?? 0);
        if (Math.abs(sp) > 0.05) return sp;
      }
      return a.id.localeCompare(b.id);
    });
  }

  return { candidates, excluded, qualityAvailable: hasQuality };
}

/**
 * Pick the warm-up / all-dead fallback outbound for the Auto balancer.
 *
 * The client observatory needs up to one probe cycle before leastPing has a
 * healthy member. Until then Xray dials the balancer's `fallbackTag`; if that
 * points at the same ingress that just went down (the old lowest-priority
 * behaviour when exit3 was blackholed), the first connection hangs on a dead
 * route instead of failing over.
 *
 * Choose a relayed candidate on a DIFFERENT ingress host than the primary
 * lowest-priority relay group, preferring the lowest priority on that
 * alternate ingress. When only one ingress exists, keep the old choice
 * (lowest-priority relay, then any relay, then the first candidate). Direct
 * candidates and RU exits never enter Auto, so the fallback always stays
 * foreign.
 */
export function pickAutoFallbackCandidate(candidates: AutoCandidate[]): AutoCandidate | undefined {
  if (candidates.length === 0) return undefined;
  const relayed = candidates
    .filter((c) => c.relayId !== null && c.relayPriority !== null)
    .sort((a, b) => (a.relayPriority! - b.relayPriority!));
  if (relayed.length === 0) return candidates.find((c) => c.relayId !== null) ?? candidates[0];
  const primary = relayed[0]!;
  const primaryHost = (primary.endpoint.host ?? '').trim().toLowerCase();
  const alternate = relayed.find((c) => (c.endpoint.host ?? '').trim().toLowerCase() !== primaryHost);
  return alternate ?? primary;
}
