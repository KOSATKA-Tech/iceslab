import { expect, it } from 'vitest';
import { buildHysteriaUri } from './uri.js';

it('keeps the relay address separate from the Hysteria TLS server name', () => {
  const options = { host: 'relay.example', port: 443, name: 'Riga', password: 'test-password' };
  const direct = new URL(buildHysteriaUri(options));
  const relayed = new URL(buildHysteriaUri({ ...options, sni: 'riga.example' }));

  expect(direct.searchParams.get('sni')).toBe('relay.example');
  expect(relayed.hostname).toBe('relay.example');
  expect(relayed.searchParams.get('sni')).toBe('riga.example');
});
