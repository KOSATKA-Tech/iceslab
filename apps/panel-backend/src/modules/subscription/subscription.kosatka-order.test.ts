import { describe, expect, it } from 'vitest';
import { sortKosatkaEndpoints } from './subscription.service.js';
import type { SubscriptionEndpoint } from './subscription.formats.js';

function e(protocol: string, nodeName: string, nodeId: string, extra: Record<string, unknown> = {}) {
  return { protocol, nodeName, nodeId, host: 'h', port: 443, ...extra } as unknown as SubscriptionEndpoint;
}

describe('KOSATKA subscription order', () => {
  it('puts Auto first, groups foreign endpoints by country then direction, and Russian exits last', () => {
    const endpoints = [
      e('xray', '🇷🇺 Novosibirsk · Reality', 'ru', { network: 'raw', securityLayer: 'reality' }),
      e('xray', '🇨🇿 Prague · Reality', 'cz', { network: 'raw', securityLayer: 'reality' }),
      e('hysteria', '🇩🇪 Frankfurt · HY2', 'de'),
      e('xray', '🇩🇪 Frankfurt · TLS', 'de', { network: 'raw', securityLayer: 'tls' }),
      e('xray', '🌐 Auto · Optimal ⚡', 'auto', { protocol: 'vless' }),
      e('xray', '🇩🇪 Frankfurt · Reality', 'de', { network: 'raw', securityLayer: 'reality' }),
      e('hysteria', '🇳🇱 Netherlands · HY2', 'nl'),
      e('xray', '🇳🇱 Netherlands · Reality', 'nl', { network: 'raw', securityLayer: 'reality' }),
      e('xray', '🇩🇪 Frankfurt · XHTTP', 'de', { network: 'xhttp', securityLayer: 'reality' }),
    ];
    const countries = new Map([
      ['de', 'DE'], ['nl', 'NL'], ['cz', 'CZ'], ['ru', 'RU'], ['auto', null],
    ]);
    sortKosatkaEndpoints(endpoints, countries);
    expect(endpoints.map((x) => x.nodeName)).toEqual([
      '🌐 Auto · Optimal ⚡',
      '🇩🇪 Frankfurt · Reality',
      '🇩🇪 Frankfurt · TLS',
      '🇩🇪 Frankfurt · XHTTP',
      '🇩🇪 Frankfurt · HY2',
      '🇳🇱 Netherlands · Reality',
      '🇳🇱 Netherlands · HY2',
      '🇨🇿 Prague · Reality',
      '🇷🇺 Novosibirsk · Reality',
    ]);
  });
});
