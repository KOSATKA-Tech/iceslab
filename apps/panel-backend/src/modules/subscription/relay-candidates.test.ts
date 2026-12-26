import { describe, expect, it } from 'vitest';
import type { SubscriptionEndpoint } from './subscription.formats.js';
import { autoRelayCandidates } from './relay-candidates.js';
import { hostFromNodeAddress, relayGraphHasPath } from '../relays/relays.service.js';

const base = {
  protocol: 'xray', nodeName: 'Frankfurt · Reality', host: 'exit7.kosatka.tech', port: 443,
  uri: 'vless://x', uuid: 'u', nodeId: 'de', key: 'host-de', autoOptimal: true,
} as unknown as SubscriptionEndpoint;

describe('Auto relay candidates', () => {
  it('expands one outbound per relay and drops direct unless advertised', () => {
    const ep = {
      ...base,
      relayCandidates: [
        { id: 'r-lv', name: 'LV relay', host: 'exit3.kosatka.tech', port: 32063, priority: 10, advertiseDirect: false },
        { id: 'r-nsk', name: 'NSK relay', host: 'exit5.kosatka.tech', port: 32063, priority: 20, advertiseDirect: false },
      ],
    } as SubscriptionEndpoint;
    const out = autoRelayCandidates([ep]);
    expect(out.map((e) => [e.host, e.port, e.key])).toEqual([
      ['exit3.kosatka.tech', 32063, 'host-de:relay:r-lv'],
      ['exit5.kosatka.tech', 32063, 'host-de:relay:r-nsk'],
    ]);
  });

  it('keeps the direct candidate with preserved host/port when a route advertises it', () => {
    const ep = {
      ...base,
      host: 'exit3.kosatka.tech',
      port: 32063,
      directHost: '62.133.63.41',
      directPort: 2443,
      relayCandidates: [
        { id: 'r-lv', name: 'LV relay', host: 'exit3.kosatka.tech', port: 32063, priority: 10, advertiseDirect: true },
      ],
    } as SubscriptionEndpoint;
    const out = autoRelayCandidates([ep]);
    expect(out.map((e) => [e.host, e.port])).toEqual([
      ['exit3.kosatka.tech', 32063],
      ['62.133.63.41', 2443],
    ]);
    expect(out.every((e) => e.directHost === undefined && e.directPort === undefined)).toBe(true);
  });

  it('leaves endpoints without relay routes untouched', () => {
    expect(autoRelayCandidates([base])).toEqual([base]);
  });

  it('detects relay graph cycles and extracts host from node address', () => {
    const edges = [
      { entryNodeId: 'a', targetNodeId: 'b' },
      { entryNodeId: 'b', targetNodeId: 'c' },
    ];
    expect(relayGraphHasPath(edges, 'c', 'a')).toBe(false);
    expect(relayGraphHasPath(edges, 'a', 'c')).toBe(true);
    expect(relayGraphHasPath([...edges, { entryNodeId: 'c', targetNodeId: 'a' }], 'b', 'b')).toBe(true);
    expect(hostFromNodeAddress('exit7.kosatka.tech:1337')).toBe('exit7.kosatka.tech');
    expect(hostFromNodeAddress('203.0.113.7')).toBe('203.0.113.7');
    expect(hostFromNodeAddress('[2001:db8::1]:443')).toBe('2001:db8::1');
  });
});
