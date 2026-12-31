import { describe, expect, it } from 'vitest';
import { buildAutoCandidates, autoProtocolOf, parseAutoOptimalPolicy, pickAutoFallbackCandidate } from './auto-optimal.js';
import { buildXrayJson } from './formats/xrayjson.js';
import { endpointTag } from './endpoint-identity.js';
import type { SubscriptionEndpoint } from './subscription.formats.js';

const vlessReality: SubscriptionEndpoint = {
  protocol: 'xray',
  nodeName: '🇩🇪 Frankfurt · Reality',
  nodeId: 'de',
  key: 'host-de-reality',
  countryCode: 'DE',
  host: 'exit4.example',
  port: 32163,
  uuid: '11111111-2222-3333-4444-555555555555',
  publicKey: 'pub',
  shortId: 'abc',
  sni: 'www.cloudflare.com',
  flow: 'xtls-rprx-vision',
  fingerprint: 'chrome',
  network: 'raw',
  securityLayer: 'default',
  autoOptimal: true,
  relayCandidates: [
    { id: 'r-cz', name: 'CZ', host: 'exit4.example', port: 32163, priority: 20, advertiseDirect: false },
    { id: 'r-lv', name: 'Riga', host: 'exit3.example', port: 32063, priority: 100, advertiseDirect: false },
  ],
  uri: 'vless://...',
};

const vlessXhttp: SubscriptionEndpoint = {
  ...vlessReality,
  nodeName: '🇹🇷 Istanbul · XHTTP',
  nodeId: 'tr-xhttp',
  key: 'host-tr-xhttp',
  countryCode: 'TR',
  network: 'xhttp',
  path: '/connect',
  relayCandidates: undefined,
  uri: 'vless://...xhttp',
};

const hy2: SubscriptionEndpoint = {
  protocol: 'hysteria',
  nodeName: '🇳🇱 Netherlands · HY2',
  nodeId: 'nl',
  key: 'host-nl-hy2',
  countryCode: 'NL',
  host: 'exit4.example',
  port: 13144,
  password: 'secret',
  obfsPassword: 'salt',
  autoOptimal: true,
  relayCandidates: [{ id: 'r-cz-hy2', name: 'CZ', host: 'exit4.example', port: 13144, priority: 20, advertiseDirect: false }],
  uri: 'hysteria2://...',
};

const hy2r: SubscriptionEndpoint = {
  ...hy2,
  nodeName: '🇳🇱 Netherlands · HY2 R',
  key: 'host-nl-hy2-r',
  host: 'exit3.example',
  port: 13044,
  obfuscation: {
    name: 'r-hy2-finalmask',
    method: 'finalmask-noise-r',
    transport: 'udp',
    config: { xrayJson: { layers: [{ type: 'salamander' }, { type: 'noise', settings: {} }] } },
  },
  relayCandidates: undefined,
  uri: 'hysteria2://...r',
};

const ruReality: SubscriptionEndpoint = {
  ...vlessReality,
  nodeName: '🇷🇺 Moscow · Reality',
  nodeId: 'ru',
  key: 'host-ru',
  countryCode: 'RU',
  relayCandidates: undefined,
};

describe('Auto Optimal policy', () => {
  it('classifies supported protocols and refuses AWG/plain doors', () => {
    expect(autoProtocolOf(vlessReality)).toBe('vless-reality');
    expect(autoProtocolOf(vlessXhttp)).toBe('vless-xhttp');
    expect(autoProtocolOf(hy2)).toBe('hy2');
    expect(autoProtocolOf(hy2r)).toBe('hy2-r');
    const awg = { ...hy2, protocol: 'amneziawg' } as unknown as SubscriptionEndpoint;
    expect(autoProtocolOf(awg)).toBeNull();
  });

  it('expands relays and always forbids RU exit even if policy lists it', () => {
    const policy = parseAutoOptimalPolicy({ allowedCountries: ['DE', 'TR', 'NL', 'RU'] });
    const res = buildAutoCandidates([vlessReality, vlessXhttp, hy2, hy2r, ruReality], policy);
    expect(res.candidates.map((c) => c.country)).not.toContain('RU');
    expect(res.excluded.some((e) => e.label.includes('Moscow') && e.reason.includes('Russian'))).toBe(true);
    expect(res.candidates.map((c) => c.protocol).sort()).toEqual(['hy2', 'hy2-r', 'vless-reality', 'vless-reality', 'vless-xhttp']);
  });

  it('filters protocols, relays and candidates declaratively', () => {
    const p1 = parseAutoOptimalPolicy({ allowedProtocols: ['vless-reality'], excludedRelays: ['r-lv'] });
    const r1 = buildAutoCandidates([vlessReality, vlessXhttp, hy2], p1);
    expect(r1.candidates).toHaveLength(1);
    expect(r1.candidates[0].relayId).toBe('r-cz');
    const p2 = parseAutoOptimalPolicy({ excludedCandidates: ['host-tr-xhttp'] });
    const r2 = buildAutoCandidates([vlessXhttp, hy2], p2);
    expect(r2.candidates.map((c) => c.id)).toEqual(['host-nl-hy2:relay:r-cz-hy2']);
  });

  it('excludes fresh degraded probes and keeps unknown/stale metrics neutral', () => {
    const policy = parseAutoOptimalPolicy({ thresholds: { minSuccessRate: 0.5, maxTtfbMs: 1000, minSpeedMbps: 2, freshnessSec: 900 } });
    const q = {
      '🇩🇪 Frankfurt · Reality': { label: '🇩🇪 Frankfurt · Reality', success: 1, successRate: 0.95, ttfbMs: 300, speedMbps: 10, ageSec: 60, fresh: true },
      '🇹🇷 Istanbul · XHTTP': { label: '🇹🇷 Istanbul · XHTTP', success: 1, successRate: 0.2, ttfbMs: 300, speedMbps: 10, ageSec: 60, fresh: true },
      '🇳🇱 Netherlands · HY2': { label: '🇳🇱 Netherlands · HY2', success: 1, successRate: 0.1, ttfbMs: 5000, speedMbps: 1, ageSec: 5000, fresh: false },
    };
    const res = buildAutoCandidates([vlessReality, vlessXhttp, hy2], policy, q);
    expect(res.candidates.map((c) => c.label)).toEqual(['🇩🇪 Frankfurt · Reality', '🇩🇪 Frankfurt · Reality', '🇳🇱 Netherlands · HY2']);
    expect(res.excluded.find((e) => e.label.includes('Istanbul'))?.reason).toContain('success rate');
  });

  it('drops exit with unknown country and respects operator freshness threshold', () => {
    const unknown = { ...vlessXhttp, key: 'host-unknown', countryCode: undefined, nodeName: '?? Unknown' };
    const p1 = parseAutoOptimalPolicy({});
    const r1 = buildAutoCandidates([unknown, vlessReality], p1);
    expect(r1.candidates.map((c) => c.label)).not.toContain('?? Unknown');
    expect(r1.excluded.find((e) => e.id === 'host-unknown')?.reason).toContain('unknown');

    const p2 = parseAutoOptimalPolicy({ thresholds: { minSuccessRate: 0.5, maxTtfbMs: 1000, minSpeedMbps: 2, freshnessSec: 300 } });
    const q = {
      '🇩🇪 Frankfurt · Reality': { label: '🇩🇪 Frankfurt · Reality', success: 1, successRate: 0.1, ttfbMs: 9000, speedMbps: 0.1, ageSec: 500, fresh: true },
    };
    const r2 = buildAutoCandidates([vlessReality], p2, q);
    // 500s old > 300s threshold: stale means unknown, so it is not excluded.
    expect(r2.candidates).toHaveLength(2);
  });

  it('builds mixed-protocol Xray JSON with leastPing/leastLoad and fail-closed catch-all', () => {
    const policy = parseAutoOptimalPolicy({ probeIntervalSec: 5, strategy: 'leastLoad' });
    const res = buildAutoCandidates([vlessReality, vlessXhttp, hy2, hy2r], policy);
    const cfg = JSON.parse(
      buildXrayJson(res.candidates.map((c) => c.endpoint), {
        bundle: 'balancer',
        includeHysteria: true,
        balancerStrategy: policy.strategy,
        probeIntervalSec: policy.probeIntervalSec,
        fallbackToFirst: true,
        fastFailover: true,
      }),
    );
    expect(cfg.outbounds.some((o: { protocol: string }) => o.protocol === 'hysteria')).toBe(true);
    expect(cfg.outbounds.some((o: { protocol: string; streamSettings?: { finalmask?: unknown } }) => o.protocol === 'hysteria' && o.streamSettings?.finalmask)).toBe(true);
    // leastLoad's burstObservatory is clamped by Xray to a >=10s interval.
    expect(cfg.burstObservatory.pingConfig.interval).toBe('10s');
    expect(cfg.burstObservatory.pingConfig.sampling).toBe(1);
    expect(cfg.burstObservatory.pingConfig.timeout).toBe('2s');
    expect(cfg.routing.balancers[0].strategy.type).toBe('leastLoad');
    expect(cfg.routing.balancers[0].strategy.settings).toEqual({ expected: 1, maxRTT: '5s', tolerance: 0.2 });
    expect(cfg.routing.balancers[0].fallbackTag).toBeTruthy();
    expect(cfg.routing.rules.at(-1).balancerTag).toBe('balancer-auto');
    expect(cfg.routing.rules.at(-1).outboundTag).toBeUndefined();
    const empty = JSON.parse(buildXrayJson([], { bundle: 'balancer' }));
    expect(empty.routing.rules.at(-1).outboundTag).toBe('block');
  });

  it('defaults to 2s concurrent leastPing for <=5s failover and never excludes on one transient failed probe', () => {
    const defaults = parseAutoOptimalPolicy({});
    expect(defaults.strategy).toBe('leastPing');
    expect(defaults.probeIntervalSec).toBe(2);
    const cfg = JSON.parse(
      buildXrayJson([vlessReality, vlessXhttp].map((e) => ({ ...e, relayCandidates: undefined })), {
        bundle: 'balancer',
        includeHysteria: true,
        balancerStrategy: defaults.strategy,
        probeIntervalSec: defaults.probeIntervalSec,
        enableConcurrency: defaults.enableConcurrency,
        fallbackToFirst: true,
        fastFailover: true,
      }),
    );
    expect(cfg.observatory.probeInterval).toBe('2s');
    expect(cfg.observatory.enableConcurrency).toBe(true);
    expect(cfg.burstObservatory).toBeUndefined();
    expect(cfg.routing.balancers[0].strategy.type).toBe('leastPing');
    const policy = parseAutoOptimalPolicy({ thresholds: { minSuccessRate: 0.5, maxTtfbMs: 5000, minSpeedMbps: 0, freshnessSec: 900 } });
    const q = {
      '🇩🇪 Frankfurt · Reality': {
        label: '🇩🇪 Frankfurt · Reality',
        success: 0,
        successRate: 0.98,
        recentSuccessRate: 0.9,
        ttfbMs: 9000,
        avgTtfbMs: 400,
        speedMbps: 0.1,
        avgSpeedMbps: 8,
        ageSec: 30,
        fresh: true,
      },
    };
    const res = buildAutoCandidates([vlessReality], policy, q);
    expect(res.candidates).toHaveLength(2);
    // 1h averages are used for thresholds: bad instantaneous values do not drop it.
    expect(res.excluded).toHaveLength(0);
  });

  it('picks the fallback from a different ingress than the lowest-priority relay', () => {
    const primary: SubscriptionEndpoint = {
      ...vlessReality,
      relayCandidates: [
        { id: 'r-lv', name: 'Riga', host: 'exit3.example', port: 32063, priority: 100, advertiseDirect: false },
        { id: 'r-lv-xhttp', name: 'Riga XHTTP', host: 'exit3.example', port: 32064, priority: 120, advertiseDirect: false },
      ],
    };
    const moscow: SubscriptionEndpoint = {
      ...vlessReality,
      key: 'host-de-reality-moscow',
      host: 'moscow.example',
      port: 33163,
      relayCandidates: [
        { id: 'r-msk', name: 'Moscow', host: 'moscow.example', port: 33163, priority: 200, advertiseDirect: false },
      ],
    };
    const res = buildAutoCandidates([primary, moscow], parseAutoOptimalPolicy({}));
    const fallback = pickAutoFallbackCandidate(res.candidates);
    expect(fallback?.relayName).toBe('Moscow');
    expect(fallback?.endpoint.host).toBe('moscow.example');

    // A single ingress keeps the legacy lowest-priority relay choice.
    const single = buildAutoCandidates([primary], parseAutoOptimalPolicy({}));
    expect(pickAutoFallbackCandidate(single.candidates)?.relayName).toBe('Riga');
    // Direct-only candidates still resolve to a foreign candidate.
    const direct = buildAutoCandidates(
      [{ ...vlessReality, relayCandidates: undefined }],
      parseAutoOptimalPolicy({}),
    );
    expect(pickAutoFallbackCandidate(direct.candidates)?.endpoint.key).toBe('host-de-reality');
  });

  it('uses preserved direct host/port for advertiseDirect candidates', () => {
    const ep: SubscriptionEndpoint = {
      ...vlessReality,
      host: 'exit3.example',
      port: 32043,
      directHost: '62.133.63.41',
      directPort: 2443,
      relayCandidates: [
        { id: 'r-lv', name: 'Riga', host: 'exit3.example', port: 32043, priority: 10, advertiseDirect: true },
      ],
    };
    const res = buildAutoCandidates([ep], parseAutoOptimalPolicy({}));
    expect(res.candidates).toHaveLength(2);
    const relay = res.candidates.find((c) => c.relayId === 'r-lv')!;
    const direct = res.candidates.find((c) => c.relayId === null)!;
    expect([relay.endpoint.host, relay.endpoint.port]).toEqual(['exit3.example', 32043]);
    expect([direct.endpoint.host, direct.endpoint.port]).toEqual(['62.133.63.41', 2443]);
    expect(direct.id).toBe('host-de-reality');
    expect(direct.endpoint.directHost).toBeUndefined();
    expect(direct.endpoint.directPort).toBeUndefined();
  });

  it('targets the balancer for forced-proxy domains and prefers direct fallback', () => {
    const ep: SubscriptionEndpoint = {
      ...vlessReality,
      host: 'exit3.example',
      port: 32043,
      directHost: '62.133.63.41',
      directPort: 2443,
      relayCandidates: [
        { id: 'r-lv', name: 'Riga', host: 'exit3.example', port: 32043, priority: 10, advertiseDirect: true },
      ],
    };
    const res = buildAutoCandidates([ep, vlessXhttp], parseAutoOptimalPolicy({ strategy: 'leastLoad' }));
    const direct = res.candidates.find((c) => c.relayId === null)!;
    const cfg = JSON.parse(
      buildXrayJson(res.candidates.map((c) => c.endpoint), {
        bundle: 'balancer',
        includeHysteria: true,
        balancerStrategy: 'leastLoad',
        probeIntervalSec: 10,
        fallbackToFirst: true,
        fastFailover: true,
        fallbackEndpointKey: direct.endpoint.key,
        customDomainLists: { direct: [], proxy: ['youtube.com'], block: [] },
      }),
    );
    expect(cfg.burstObservatory.pingConfig.interval).toBe('10s');
    expect(cfg.routing.balancers[0].fallbackTag).toBe(endpointTag(direct.endpoint));
    const proxyRule = cfg.routing.rules.find((r: { domain?: string[] }) => r.domain?.includes('youtube.com'));
    expect(proxyRule.balancerTag).toBe('balancer-auto');
    expect(proxyRule.outboundTag).toBeUndefined();
  });

  it('excludes sustained low availability and uses averaged thresholds', () => {
    const policy = parseAutoOptimalPolicy({ thresholds: { minSuccessRate: 0.5, maxTtfbMs: 1000, minSpeedMbps: 2, freshnessSec: 900 } });
    const q = {
      '🇩🇪 Frankfurt · Reality': { label: '🇩🇪 Frankfurt · Reality', success: 1, successRate: 0.4, recentSuccessRate: 0.3, ttfbMs: 100, avgTtfbMs: 1500, speedMbps: 10, avgSpeedMbps: 10, ageSec: 30, fresh: true },
    };
    const res = buildAutoCandidates([vlessReality], policy, q);
    expect(res.candidates).toHaveLength(0);
    expect(res.excluded.some((e) => e.reason.includes('success rate'))).toBe(true);
  });
});
