import { describe, expect, it } from 'vitest';
import { clientAvailability, groupByPhysicalServer, logicalNodeServices, physicalServerKey, physicalServerLabel } from '@/contours/nodes/lib/physicalServers';
import type { NodeCore } from '@/lib/domain/nodes';

const nodes = [
  { id: '1', name: 'Frankfurt', address: 'exit7.kosatka.tech:1337', publicIp: '132.243.160.174' },
  { id: '2', name: 'Frankfurt-AWG-R', address: 'exit7.kosatka.tech:1338', publicIp: '132.243.160.174' },
  { id: '3', name: 'Riga', address: 'exit3.kosatka.tech:1337', publicIp: '31.57.28.250' },
  { id: '4', name: 'Riga-AWG-R', address: 'exit3.kosatka.tech:1339', publicIp: '31.57.28.250' },
  { id: '5', name: 'Riga-2', address: 'exit13.kosatka.tech:1337', publicIp: '95.182.80.221' },
];

describe('physical server grouping', () => {
  it('groups logical nodes by public ingress IP, falling back to address host', () => {
    const groups = groupByPhysicalServer(nodes);
    expect(groups.map((g) => [g.label, g.nodes.map((n) => n.name)])).toEqual([
      ['Frankfurt', ['Frankfurt', 'Frankfurt-AWG-R']],
      ['Riga', ['Riga', 'Riga-AWG-R']],
      ['Riga-2', ['Riga-2']],
    ]);
    expect(physicalServerKey({ publicIp: null, address: 'exit13.kosatka.tech:1337' })).toBe('host:exit13.kosatka.tech');
    expect(physicalServerLabel([{ name: 'Riga-XHTTP' }, { name: 'Riga' }])).toBe('Riga');
  });

  it('does not call the client side down just because the control agent is unreachable', () => {
    const core = { name: 'xray', engine: 'xray', provisioned: true, installed: true } as NodeCore;
    expect(clientAvailability('unreachable', [core])).toBe('unknown');
    expect(clientAvailability('online', [core])).toBe('ok');
    expect(clientAvailability('degraded', [core])).toBe('degraded');
    expect(clientAvailability('online', [])).toBe('none');
    expect(clientAvailability('online', [{ ...core, installed: false }])).toBe('degraded');
    expect(logicalNodeServices([core, { name: 'hysteria', engine: 'hysteria', provisioned: false } as NodeCore])).toHaveLength(1);
  });
});
