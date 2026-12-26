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

export interface ObfuscatedRelayHost {
  addressOverride?: string | null;
  portOverride?: number | null;
  obfuscationTemplate?: { enabled?: boolean | null; method?: string | null } | null;
}

const relayPinKey = (host: string, port: number): string => `${host.trim().toLowerCase()}|${port}`;

/**
 * Relay entry endpoints explicitly claimed by a host carrying an enabled
 * obfuscation template (HY2 R hosts pin inside the template at exit3 noise
 * ports). The returned `entryHost|port -> template method` map keeps those
 * ports away from plain hosts: an Auto sal-only HY2 outbound pointed at a
 * FinalMask-noise-only relay is dead on arrival and only adds a failed probe
 * every observatory tick.
 */
export function collectObfuscatedRelayPins(
  hosts: readonly ObfuscatedRelayHost[],
  resolveHost: (host: string) => string = (host) => host,
): Map<string, string> {
  const pins = new Map<string, string>();
  for (const host of hosts) {
    const template = host.obfuscationTemplate;
    if (!template?.enabled || !template.method) continue;
    if (!host.addressOverride || host.portOverride == null) continue;
    for (const name of new Set([host.addressOverride, resolveHost(host.addressOverride)])) {
      if (name) pins.set(relayPinKey(name, host.portOverride), template.method);
    }
  }
  return pins;
}

/** A relay route claimed by an obfuscated host stays with that template only. */
export function relayCompatibleWithHost(
  pins: ReadonlyMap<string, string>,
  entryHosts: readonly (string | null | undefined)[],
  listenPort: number,
  hostMethod: string | null,
): boolean {
  for (const entryHost of entryHosts) {
    if (!entryHost) continue;
    const pinnedMethod = pins.get(relayPinKey(entryHost, listenPort));
    if (pinnedMethod) return pinnedMethod === hostMethod;
  }
  return true;
}
