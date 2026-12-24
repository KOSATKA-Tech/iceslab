import { config } from '../../config.js';
import { getLogger } from '../../lib/infra/logger.js';
import type { AutoQualitySample } from './auto-optimal.js';

const CACHE_TTL_MS = 30_000;
let cache: { at: number; value: AutoQualityResult } | null = null;

export interface AutoQualityResult {
  available: boolean;
  samples: Record<string, AutoQualitySample>;
  error?: string;
}

function num(v: unknown): number | null {
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  return null;
}

async function promQuery(base: string, query: string, timeoutMs = 800): Promise<Array<{ metric: Record<string, string>; value: [number, string] }>> {
  const url = `${base}/api/v1/query?query=${encodeURIComponent(query)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`prometheus HTTP ${res.status}`);
  const body = (await res.json()) as { status?: string; data?: { result?: Array<{ metric: Record<string, string>; value: [number, string] }> } };
  if (body.status !== 'success') throw new Error(`prometheus status ${String(body.status)}`);
  return body.data?.result ?? [];
}

/**
 * Read current server-probe quality from Prometheus for Auto filtering.
 * Best-effort: no URL, timeout or malformed data means "no server quality"
 * (empty map), never an outage of /sub and never a fabricated metric.
 */
export async function fetchAutoQuality(force = false): Promise<AutoQualityResult> {
  const base = config.AUTO_PROMETHEUS_URL;
  if (!base) return { available: false, samples: {}, error: 'AUTO_PROMETHEUS_URL is not configured' };
  if (!force && cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.value;
  try {
    const [successRows, rateRows, recentRateRows, ttfbRows, avgTtfbRows, speedRows, avgSpeedRows, tsRows, globalTsRows] = await Promise.all([
      promQuery(base, 'kosatka_vpn_probe_success'),
      promQuery(base, 'avg_over_time(kosatka_vpn_probe_success[24h])'),
      promQuery(base, 'avg_over_time(kosatka_vpn_probe_success[1h])'),
      promQuery(base, 'kosatka_vpn_probe_ttfb_seconds'),
      promQuery(base, 'avg_over_time(kosatka_vpn_probe_ttfb_seconds[1h])'),
      promQuery(base, 'kosatka_vpn_probe_speed_mbps'),
      promQuery(base, 'avg_over_time(kosatka_vpn_probe_speed_mbps[1h])'),
      promQuery(base, 'time() - kosatka_vpn_probe_timestamp_seconds'),
      promQuery(base, 'time() - max(kosatka_vpn_probe_timestamp_seconds)'),
    ]);
    const ageByLabel = new Map<string, number>();
    for (const row of tsRows) {
      const label = row.metric.label;
      const v = num(row.value?.[1]);
      if (label && v !== null) ageByLabel.set(label, Math.max(0, v));
    }
    let globalAgeSec: number | null = null;
    if (globalTsRows.length > 0) {
      const v = num(globalTsRows[0]?.value?.[1]);
      if (v !== null) globalAgeSec = Math.max(0, v);
    }
    const samples: Record<string, AutoQualitySample> = {};
    const ensure = (label: string): AutoQualitySample => {
      if (!samples[label]) {
        samples[label] = {
          label,
          success: null,
          successRate: null,
          recentSuccessRate: null,
          ttfbMs: null,
          avgTtfbMs: null,
          speedMbps: null,
          avgSpeedMbps: null,
          ageSec: globalAgeSec,
          fresh: false,
        };
      }
      return samples[label];
    };
    for (const row of successRows) {
      const label = row.metric.label;
      if (!label) continue;
      const s = ensure(label);
      s.success = num(row.value?.[1]);
    }
    for (const row of rateRows) {
      const label = row.metric.label;
      if (!label) continue;
      ensure(label).successRate = num(row.value?.[1]);
    }
    for (const row of recentRateRows) {
      const label = row.metric.label;
      if (!label) continue;
      ensure(label).recentSuccessRate = num(row.value?.[1]);
    }
    for (const row of ttfbRows) {
      const label = row.metric.label;
      if (!label) continue;
      const v = num(row.value?.[1]);
      ensure(label).ttfbMs = v === null ? null : v * 1000;
    }
    for (const row of avgTtfbRows) {
      const label = row.metric.label;
      if (!label) continue;
      const v = num(row.value?.[1]);
      ensure(label).avgTtfbMs = v === null ? null : v * 1000;
    }
    for (const row of speedRows) {
      const label = row.metric.label;
      if (!label) continue;
      ensure(label).speedMbps = num(row.value?.[1]);
    }
    for (const row of avgSpeedRows) {
      const label = row.metric.label;
      if (!label) continue;
      ensure(label).avgSpeedMbps = num(row.value?.[1]);
    }
    // Freshness is evaluated against the operator threshold in
    // buildAutoCandidates. Here 900s is only a generic default; ageSec carries
    // the real value per label (falling back to the newest probe timestamp).
    for (const s of Object.values(samples)) {
      const a = ageByLabel.get(s.label);
      if (a !== undefined) s.ageSec = a;
      s.fresh = s.ageSec === null || s.ageSec <= 900;
    }
    const value: AutoQualityResult = { available: true, samples };
    cache = { at: Date.now(), value };
    return value;
  } catch (err) {
    getLogger().warn({ err: String(err) }, '[auto-optimal] quality fetch failed; continuing with client-only selection');
    const value: AutoQualityResult = { available: false, samples: {}, error: String(err) };
    // Cache failures briefly too: an unreachable Prometheus must not add its
    // timeout to every subscription fetch.
    cache = { at: Date.now(), value };
    return value;
  }
}

export function invalidateAutoQualityCache(): void {
  cache = null;
}
