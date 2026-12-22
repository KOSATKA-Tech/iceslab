import { describe, expect, it } from 'vitest';
import { buildAmneziawgClientConfig, buildAmneziawgLink, type AmneziawgClientConfigOpts } from './wgconf.js';

const baseOpts: AmneziawgClientConfigOpts = {
  privateKey: 'cliPriv64',
  allowedIp: '10.0.0.42/32',
  serverPublicKey: 'srvPub64',
  host: 'n1.example.com',
  port: 51820,
  jc: 4,
  jmin: 40,
  jmax: 70,
  s1: 72,
  s2: 56,
  s3: 32,
  s4: 16,
  h1: 100,
  h2: 200,
  h3: 300,
  h4: 400,
};

describe('buildAmneziawgClientConfig', () => {
  it('emits an [Interface] block with all obfuscation fields', () => {
    const out = buildAmneziawgClientConfig(baseOpts);
    expect(out).toContain('[Interface]');
    expect(out).toContain('PrivateKey = cliPriv64');
    expect(out).toContain('Address = 10.0.0.42/32');
    for (const want of [
      'Jc = 4',
      'Jmin = 40',
      'Jmax = 70',
      'S1 = 72',
      'S4 = 16',
      'H1 = 100',
      'H4 = 400',
    ]) {
      expect(out).toContain(want);
    }
  });

  it('emits a [Peer] block with server endpoint', () => {
    const out = buildAmneziawgClientConfig(baseOpts);
    expect(out).toContain('[Peer]');
    expect(out).toContain('PublicKey = srvPub64');
    expect(out).toContain('Endpoint = n1.example.com:51820');
  });

  it('defaults to full-tunnel AllowedIPs (0.0.0.0/0, ::/0)', () => {
    const out = buildAmneziawgClientConfig(baseOpts);
    expect(out).toContain('AllowedIPs = 0.0.0.0/0, ::/0');
  });

  it('honours custom clientAllowedIps for split tunnels', () => {
    const out = buildAmneziawgClientConfig({
      ...baseOpts,
      clientAllowedIps: ['10.20.0.0/16', '192.168.1.0/24'],
    });
    expect(out).toContain('AllowedIPs = 10.20.0.0/16, 192.168.1.0/24');
    expect(out).not.toContain('0.0.0.0/0');
  });

  it('omits DNS line when none provided', () => {
    expect(buildAmneziawgClientConfig(baseOpts)).not.toContain('DNS = ');
  });

  it('emits DNS line when provided', () => {
    const out = buildAmneziawgClientConfig({ ...baseOpts, dns: ['1.1.1.1', '8.8.8.8'] });
    expect(out).toContain('DNS = 1.1.1.1, 8.8.8.8');
  });

  it('defaults PersistentKeepalive to 25', () => {
    expect(buildAmneziawgClientConfig(baseOpts)).toContain('PersistentKeepalive = 25');
  });

  it('honours explicit persistentKeepalive override', () => {
    const out = buildAmneziawgClientConfig({ ...baseOpts, persistentKeepalive: 60 });
    expect(out).toContain('PersistentKeepalive = 60');
  });

  it('produces output that ends with a newline (wg-quick is picky)', () => {
    const out = buildAmneziawgClientConfig(baseOpts);
    expect(out.endsWith('\n')).toBe(true);
  });
});

describe('AmneziaWG 3.1 client config', () => {
  const opts: AmneziawgClientConfigOpts = {
    privateKey: 'cHJpdmF0ZS1rZXktMzItYnl0ZXMtZm9yLXRlc3RzIQ==',
    allowedIp: '10.66.66.2/32',
    serverPublicKey: 'c2VydmVyLXB1YmxpYy1rZXktMzItYnl0ZXMtZm9yIQ==',
    host: 'awg-de.kosatka.tech',
    port: 443,
    jc: 4, jmin: 64, jmax: 128,
    s1: 12, s2: 24, s3: 36, s4: 48,
    h1: 1, h2: 2, h3: 3, h4: 4,
    i1: '<b 0x0100000011223344><r 16><t>',
    headerProtectionKey: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=',
    contentPaddingAddition: '0-128',
    rekeyAfterTime: '100-130', rekeyTimeout: '3-7',
    rejectAfterTime: '150-200', keepaliveTimeout: '8-12',
    maxHandshakeAttempts: '5-10', randomTrailers: true, disableCookies: true,
  };
  it('emits Header Protection, padding, timings, trailers and cookies', () => {
    const out = buildAmneziawgClientConfig(opts);
    expect(out).toContain('HeaderProtectionKey = AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=');
    expect(out).toContain('ContentPaddingAddition = 0-128');
    expect(out).toContain('RekeyAfterTime = 100-130');
    expect(out).toContain('RekeyTimeout = 3-7');
    expect(out).toContain('RejectAfterTime = 150-200');
    expect(out).toContain('KeepaliveTimeout = 8-12');
    expect(out).toContain('MaxHandshakeAttempts = 5-10');
    expect(out).toContain('RandomTrailers = on');
    expect(out).toContain('DisableCookies = on');
    expect(out).toContain('I1 = <b 0x0100000011223344><r 16><t>');
  });
  it('emits documented amneziawg:// base64url line with server name', () => {
    const uri = buildAmneziawgLink(opts, 'AWG 3.1 · DE');
    expect(uri.startsWith('amneziawg://')).toBe(true);
    const [body, name] = uri.slice('amneziawg://'.length).split('#');
    expect(name).toBe(encodeURIComponent('AWG 3.1 · DE'));
    const conf = Buffer.from(body!, 'base64url').toString('utf8');
    expect(conf).toContain('HeaderProtectionKey = ');
    expect(conf).toContain('[Peer]');
  });
});
