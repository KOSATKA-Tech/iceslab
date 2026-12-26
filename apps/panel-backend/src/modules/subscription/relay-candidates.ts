import type { SubscriptionEndpoint } from './subscription.formats.js';

/**
 * Auto · Optimal client-side candidates from the declarative relay topology.
 * Each autoOptimal endpoint expands into one independent outbound per enabled
 * relay route; the direct endpoint is kept only when at least one route says
 * `advertiseDirect`. Manual lists keep one entry (the primary relay) so no
 * duplicate profile rows appear.
 */
export function autoRelayCandidates(endpoints: SubscriptionEndpoint[]): SubscriptionEndpoint[] {
  const out: SubscriptionEndpoint[] = [];
  for (const e of endpoints) {
    const cands = e.relayCandidates ?? [];
    if (cands.length === 0) {
      out.push(e);
      continue;
    }
    const { directHost, directPort, ...base } = e;
    for (const c of cands) {
      out.push({
        ...base,
        host: c.host,
        port: c.port,
        key: `${e.key ?? e.nodeId}:relay:${c.id}`,
        relayCandidates: undefined,
      });
    }
    if (cands.some((c) => c.advertiseDirect)) {
      out.push({
        ...base,
        host: directHost ?? e.host,
        port: directPort ?? e.port,
        relayCandidates: undefined,
      });
    }
  }
  return out;
}

