import { describe, expect, it } from 'vitest';
import { physicalHostLabel, physicalServerKey } from './physical-server.js';

describe('physical server identity', () => {
  it('maps logical node names to the node_exporter host label', () => {
    expect(physicalHostLabel('Frankfurt-AWG-R')).toBe('frankfurt');
    expect(physicalHostLabel('Istanbul-XHTTP')).toBe('istanbul');
    expect(physicalHostLabel('Netherlands-AWG-R')).toBe('netherlands');
    expect(physicalHostLabel('Riga')).toBe('riga');
    expect(physicalHostLabel('Riga-2')).toBe('riga2');
  });

  it('groups by public ingress IP and falls back to the address host', () => {
    expect(physicalServerKey({ publicIp: '31.57.28.250', address: 'exit3.kosatka.tech:1337' })).toBe('ip:31.57.28.250');
    expect(physicalServerKey({ publicIp: null, address: 'exit13.kosatka.tech:1337' })).toBe('host:exit13.kosatka.tech');
  });
});
