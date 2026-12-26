import { describe, expect, it } from 'vitest';
import { buildXrayJson, buildXrayJsonArray, makeXrayJsonIncyCompatible, withVlessRouteTag } from './xrayjson.js';
import { INCY_GEODATA } from '../incy-geodata.js';
import type { SubscriptionEndpoint } from '../subscription.formats.js';
// An outbound tag is the endpoint's identity, not its name, so the expected
// value is asked of the same function the formatter asks. Spelling the tag out
// as a literal is what these assertions used to do, and it is exactly how a tag
// silently became a display string.
import { endpointTag } from '../endpoint-identity.js';
import { expandCascadeEntry } from '../cascade-entries.js';

const xrayEp: SubscriptionEndpoint = {
  protocol: 'xray',
  nodeName: 'eu-1',
  host: 'n1.example.com',
  port: 443,
  uuid: '11111111-2222-3333-4444-555555555555',
  publicKey: 'pubkey-base64url',
  shortId: 'abc123',
  sni: 'www.cloudflare.com',
  flow: 'xtls-rprx-vision',
  fingerprint: 'chrome',
  uri: 'vless://...',
};

const xrayEp2: SubscriptionEndpoint = {
  ...xrayEp,
  nodeName: 'us-2',
  host: 'n2.example.com',
  uri: 'vless://...2',
};

const hy2Ep: SubscriptionEndpoint = {
  protocol: 'hysteria',
  nodeName: 'hy-de',
  host: 'hy.example.com',
  port: 443,
  password: 'hy-secret',
  obfsPassword: 'salt',
  upMbps: 100,
  downMbps: 300,
  uri: 'hysteria2://...',
};

// A protocol the array does NOT emit (not xray, not hysteria), to prove the
// filter still skips everything else.
const naiveEp: SubscriptionEndpoint = {
  protocol: 'naive',
  nodeName: 'nv-1',
  host: 'nv.example.com',
  port: 443,
  username: 'u',
  password: 'p',
  uri: 'naive+https://...',
};

const hysteriaEp: SubscriptionEndpoint = {
  protocol: 'hysteria',
  nodeName: 'eu-1',
  host: 'n1.example.com',
  port: 443,
  password: 'hy',
  uri: 'hysteria2://...',
};

/**
 * The xray config as these tests READ it.
 *
 * Only what the assertions touch, named once instead of `any` forty-four times.
 * The repetition was the problem: each `as any` is an admission that nothing is
 * checked, and forty-four of them meant a renamed key (`vnexr`, `realitySetings`)
 * read as undefined and failed somewhere unrelated, or quietly passed a
 * `toBeUndefined`.
 *
 * NOT a description of xray's schema, which is enormous: a description of what
 * OUR builder emits. Every `?` below says "this outbound does not carry that".
 */
interface XrayUser {
  id?: string;
  encryption?: string;
  flow?: string;
  security?: string;
  alterId?: number;
}

interface XrayOutbound {
  tag?: string;
  protocol?: string;
  settings?: {
    vnext?: { address: string; port: number; users: XrayUser[] }[];
    servers?: Record<string, unknown>[];
    fragment?: Record<string, unknown>;
  };
  streamSettings?: {
    network?: string;
    security?: string;
    realitySettings?: Record<string, unknown>;
    tlsSettings?: Record<string, unknown>;
    xhttpSettings?: Record<string, unknown>;
    hysteriaSettings?: Record<string, unknown>;
    sockopt?: Record<string, unknown>;
  };
  proxySettings?: Record<string, unknown>;
  mux?: Record<string, unknown>;
}

interface XrayConfig {
  log?: Record<string, unknown>;
  inbounds: {
    protocol: string;
    port: number;
    listen: string;
    settings: { udp?: boolean };
  }[];
  outbounds: XrayOutbound[];
  routing: {
    domainStrategy?: string;
    rules: Record<string, unknown>[];
    balancers?: Record<string, unknown>[];
  };
  observatory?: Record<string, unknown>;
}

function parse(out: string): XrayConfig {
  return JSON.parse(out) as XrayConfig;
}

/** The array format: the same config per server, each carrying the label the
 *  client shows in its list. Its own helper because the single format has no
 *  `remarks` and reading one off it should not compile. */
interface XrayConfigEntry extends XrayConfig {
  remarks?: string;
}

function parseArray(out: string): XrayConfigEntry[] {
  return JSON.parse(out) as XrayConfigEntry[];
}

describe('buildXrayJson', () => {
  it('produces valid JSON with trailing newline', () => {
    const out = buildXrayJson([xrayEp]);
    expect(out.endsWith('\n')).toBe(true);
    expect(() => JSON.parse(out)).not.toThrow();
  });

  it('emits a SOCKS5 inbound on 127.0.0.1:10808 with udp enabled', () => {
    const cfg = parse(buildXrayJson([xrayEp]));
    expect(cfg.inbounds).toHaveLength(1);
    expect(cfg.inbounds[0].protocol).toBe('socks');
    expect(cfg.inbounds[0].port).toBe(10808);
    expect(cfg.inbounds[0].listen).toBe('127.0.0.1');
    expect(cfg.inbounds[0].settings.udp).toBe(true);
  });

  it('emits a vless+REALITY outbound with v24.9.30 raw network', () => {
    const cfg = parse(buildXrayJson([xrayEp]));
    const v = cfg.outbounds.find((o) => o.protocol === 'vless');
    expect(v.tag).toBe(endpointTag(xrayEp));
    const user = v.settings.vnext[0].users[0];
    expect(user.id).toBe('11111111-2222-3333-4444-555555555555');
    expect(user.flow).toBe('xtls-rprx-vision');
    expect(user.encryption).toBe('none');
    expect(v.streamSettings.network).toBe('raw');
    expect(v.streamSettings.security).toBe('reality');
    expect(v.streamSettings.realitySettings.publicKey).toBe('pubkey-base64url');
    expect(v.streamSettings.realitySettings.shortId).toBe('abc123');
    expect(v.streamSettings.realitySettings.serverName).toBe('www.cloudflare.com');
    expect(v.streamSettings.realitySettings.fingerprint).toBe('chrome');
  });

  it('emits a vmess outbound (security auto, alterId 0) with no reality', () => {
    const cfg = parse(
      buildXrayJson([
        { ...xrayEp, subprotocol: 'vmess', securityLayer: 'none', network: 'ws', flow: undefined },
      ]),
    );
    const v = cfg.outbounds.find((o) => o.protocol === 'vmess');
    expect(v).toBeDefined();
    const user = v.settings.vnext[0].users[0];
    expect(user.id).toBe('11111111-2222-3333-4444-555555555555');
    expect(user.security).toBe('auto');
    expect(user.alterId).toBe(0);
    expect(v.streamSettings.security).toBe('none');
    expect(v.streamSettings.realitySettings).toBeUndefined();
  });

  it('emits a trojan outbound (servers/password), not a vless one', () => {
    const cfg = parse(buildXrayJson([{ ...xrayEp, subprotocol: 'trojan' }]));
    const t = cfg.outbounds.find((o) => o.protocol === 'trojan');
    expect(t).toBeDefined();
    expect(t.settings.servers[0].password).toBe('11111111-2222-3333-4444-555555555555');
    expect(cfg.outbounds.find((o) => o.protocol === 'vless')).toBeUndefined();
  });

  it('security tls emits tlsSettings, not realitySettings', () => {
    const cfg = parse(buildXrayJson([{ ...xrayEp, securityLayer: 'tls' }]));
    const v = cfg.outbounds.find((o) => o.protocol === 'vless');
    expect(v.streamSettings.security).toBe('tls');
    expect(v.streamSettings.tlsSettings.serverName).toBe('www.cloudflare.com');
    expect(v.streamSettings.realitySettings).toBeUndefined();
  });

  it('always includes freedom (direct) and blackhole (block) outbounds', () => {
    const cfg = parse(buildXrayJson([xrayEp]));
    expect(cfg.outbounds.find((o) => o.protocol === 'freedom')).toBeDefined();
    expect(cfg.outbounds.find((o) => o.protocol === 'blackhole')).toBeDefined();
  });

  it('sets a catch-all route to the first proxy when xray endpoints exist', () => {
    const second: SubscriptionEndpoint = { ...xrayEp, nodeName: 'us-1' };
    const cfg = parse(buildXrayJson([xrayEp, second]));
    expect(cfg.routing.rules[0].outboundTag).toBe(endpointTag(xrayEp));
    expect(cfg.routing.rules[0].network).toBe('tcp,udp');
  });

  it('falls back to routing through direct when no xray endpoint is present', () => {
    const cfg = parse(buildXrayJson([hysteriaEp]));
    expect(cfg.routing.rules[0].outboundTag).toBe('direct');
    // No vless outbound emitted.
    expect(cfg.outbounds.find((o) => o.protocol === 'vless')).toBeUndefined();
  });

  it('skips non-xray endpoints silently', () => {
    const out = buildXrayJson([hysteriaEp, xrayEp]);
    expect(out).not.toContain('hy-secret');
    expect(out).not.toContain('hysteria2');
    expect(out).toContain(endpointTag(xrayEp));
  });

  it('output is byte-deterministic for the same input', () => {
    expect(buildXrayJson([xrayEp])).toBe(buildXrayJson([xrayEp]));
  });

  // Routing Templates (R1a).
  describe('routingPreset', () => {
    it('default proxy-all output is byte-identical to pre-R1 (no preset rules, AsIs)', () => {
      expect(buildXrayJson([xrayEp], { routingPreset: 'proxy-all' })).toBe(
        buildXrayJson([xrayEp]),
      );
      const cfg = parse(buildXrayJson([xrayEp]));
      expect(cfg.routing.domainStrategy).toBe('AsIs');
      expect(cfg.routing.rules).toHaveLength(1);
      expect(JSON.stringify(cfg.routing.rules)).not.toContain('geosite');
    });

    it('ru-split prepends block/direct rules ahead of the catch-all', () => {
      const cfg = parse(buildXrayJson([xrayEp], { routingPreset: 'ru-split' }));
      const rules = cfg.routing.rules;
      expect(rules).toHaveLength(4);
      expect(rules[0].domain).toEqual(['geosite:category-ads-all']);
      expect(rules[0].outboundTag).toBe('block');
      expect(rules[1].domain).toEqual([
        'geosite:category-ru',
        'geosite:category-gov-ru',
      ]);
      expect(rules[1].outboundTag).toBe('direct');
      expect(rules[2].ip).toEqual(['geoip:private', 'geoip:ru']);
      expect(rules[2].outboundTag).toBe('direct');
      // Catch-all stays last so unmatched traffic still tunnels.
      expect(rules[3].network).toBe('tcp,udp');
      expect(rules[3].outboundTag).toBe(endpointTag(xrayEp));
    });

    it('ru-split switches domainStrategy to IPIfNonMatch', () => {
      const cfg = parse(buildXrayJson([xrayEp], { routingPreset: 'ru-split' }));
      expect(cfg.routing.domainStrategy).toBe('IPIfNonMatch');
    });

    it('proxy-all emits no dns block; ru-split adds split DNS (R2)', () => {
      const plain = parse(buildXrayJson([xrayEp]));
      expect(plain.dns).toBeUndefined();

      const cfg = parse(buildXrayJson([xrayEp], { routingPreset: 'ru-split' }));
      expect(cfg.dns.servers).toHaveLength(2);
      // RU resolver first: object form, scoped to RU geosites, no fallback.
      expect(cfg.dns.servers[0]).toEqual({
        address: '77.88.8.8',
        domains: ['geosite:category-ru', 'geosite:category-gov-ru'],
        skipFallback: true,
      });
      // General resolver second: Cloudflare DoH by IP (no bootstrap lookup;
      // plain UDP 8.8.8.8 is blocked on RU ISPs and timed out in INCY).
      expect(cfg.dns.servers[1]).toBe('https://1.1.1.1/dns-query');
    });

    it('ru-split composes with bundle=balancer (preset rules first, balancer catch-all last)', () => {
      const second: SubscriptionEndpoint = { ...xrayEp, nodeName: 'us-1' };
      const cfg = parse(
        buildXrayJson([xrayEp, second], {
          bundle: 'balancer',
          routingPreset: 'ru-split',
        }),
      );
      const rules = cfg.routing.rules;
      expect(rules).toHaveLength(4);
      expect(rules[3].balancerTag).toBe('balancer-auto');
      expect(cfg.observatory).toBeDefined();
    });
  });

  // Routing Templates (H2) - cn-split, the China-direct mirror of ru-split.
  describe('routingPreset cn-split', () => {
    it('prepends block/direct rules (one CN domain category) ahead of the catch-all', () => {
      const cfg = parse(buildXrayJson([xrayEp], { routingPreset: 'cn-split' }));
      const rules = cfg.routing.rules;
      expect(rules).toHaveLength(4);
      expect(rules[0].domain).toEqual(['geosite:category-ads-all']);
      expect(rules[0].outboundTag).toBe('block');
      // China is one comprehensive category, so a single domain rule (not two).
      expect(rules[1].domain).toEqual(['geosite:cn']);
      expect(rules[1].outboundTag).toBe('direct');
      expect(rules[2].ip).toEqual(['geoip:private', 'geoip:cn']);
      expect(rules[2].outboundTag).toBe('direct');
      // Catch-all stays last so unmatched traffic still tunnels.
      expect(rules[3].network).toBe('tcp,udp');
      expect(rules[3].outboundTag).toBe(endpointTag(xrayEp));
    });

    it('switches domainStrategy to IPIfNonMatch', () => {
      const cfg = parse(buildXrayJson([xrayEp], { routingPreset: 'cn-split' }));
      expect(cfg.routing.domainStrategy).toBe('IPIfNonMatch');
    });

    it('adds AliDNS split DNS (223.5.5.5 scoped to geosite:cn, no fallback)', () => {
      const cfg = parse(buildXrayJson([xrayEp], { routingPreset: 'cn-split' }));
      expect(cfg.dns.servers).toHaveLength(2);
      expect(cfg.dns.servers[0]).toEqual({
        address: '223.5.5.5',
        domains: ['geosite:cn'],
        skipFallback: true,
      });
      expect(cfg.dns.servers[1]).toBe('8.8.8.8');
    });

    it('does not leak RU categories or the Yandex resolver', () => {
      const out = buildXrayJson([xrayEp], { routingPreset: 'cn-split' });
      expect(out).not.toContain('category-ru');
      expect(out).not.toContain('geoip:ru');
      expect(out).not.toContain('77.88.8.8');
    });
  });

  // Byte-identity regression guards: adding cn-split must not perturb the
  // existing presets.
  describe('routingPreset byte-identity (H2 guard)', () => {
    it('proxy-all stays byte-identical to the default build', () => {
      expect(buildXrayJson([xrayEp], { routingPreset: 'proxy-all' })).toBe(
        buildXrayJson([xrayEp]),
      );
    });

    it('ru-split output is independent of cn-split (different bytes)', () => {
      expect(buildXrayJson([xrayEp], { routingPreset: 'ru-split' })).not.toBe(
        buildXrayJson([xrayEp], { routingPreset: 'cn-split' }),
      );
    });
  });

  // TLS-fragment.
  describe('tlsFragment', () => {
    it('OFF (default / explicit false) is byte-identical to current output', () => {
      expect(buildXrayJson([xrayEp], { tlsFragment: false })).toBe(
        buildXrayJson([xrayEp]),
      );
      const cfg = parse(buildXrayJson([xrayEp]));
      // No fragment outbound, no dialerProxy on the proxy outbound.
      expect(cfg.outbounds.find((o) => o.tag === 'fragment')).toBeUndefined();
      const v = cfg.outbounds.find((o) => o.protocol === 'vless');
      expect(v.streamSettings.sockopt).toBeUndefined();
    });

    it('ON emits a freedom outbound tagged "fragment" with the fragment object', () => {
      const cfg = parse(buildXrayJson([xrayEp], { tlsFragment: true }));
      const frag = cfg.outbounds.find((o) => o.tag === 'fragment');
      expect(frag).toBeDefined();
      expect(frag.protocol).toBe('freedom');
      expect(frag.settings.fragment).toEqual({
        packets: 'tlshello',
        length: '100-200',
        interval: '10-20',
      });
    });

    it('ON sets sockopt.dialerProxy="fragment" on the proxy outbound (existing stream fields preserved)', () => {
      const cfg = parse(buildXrayJson([xrayEp], { tlsFragment: true }));
      const v = cfg.outbounds.find((o) => o.protocol === 'vless');
      expect(v.streamSettings.sockopt.dialerProxy).toBe('fragment');
      // The REALITY stream settings are untouched.
      expect(v.streamSettings.security).toBe('reality');
      expect(v.streamSettings.realitySettings.serverName).toBe('www.cloudflare.com');
      // The fragment outbound itself carries no dialerProxy (it IS the dialer).
      const frag = cfg.outbounds.find((o) => o.tag === 'fragment');
      expect(frag.streamSettings).toBeUndefined();
    });

    it('ON does NOT touch the direct/block outbounds', () => {
      const cfg = parse(buildXrayJson([xrayEp], { tlsFragment: true }));
      const direct = cfg.outbounds.find((o) => o.tag === 'direct');
      const block = cfg.outbounds.find((o) => o.tag === 'block');
      expect(direct.streamSettings).toBeUndefined();
      expect(block.streamSettings).toBeUndefined();
    });

    it('a node named "fragment" does not collide: the proxy tag is not a name at all', () => {
      const named: SubscriptionEndpoint = { ...xrayEp, nodeName: 'fragment' };
      const cfg = parse(buildXrayJson([named], { tlsFragment: true }));
      const v = cfg.outbounds.find((o) => o.protocol === 'vless');
      expect(v.tag).toBe(endpointTag(named));
      // No proxy tag equals "fragment", so the dialer keeps the canonical tag.
      expect(v.streamSettings.sockopt.dialerProxy).toBe('fragment');
      const frag = cfg.outbounds.find((o) => o.tag === 'fragment');
      expect(frag).toBeDefined();
      expect(frag.protocol).toBe('freedom');
      // Every outbound tag stays unique.
      const tags = cfg.outbounds.map((o) => o.tag);
      expect(new Set(tags).size).toBe(tags.length);
    });

    it('no xray endpoints: nothing fragment-related is emitted', () => {
      const cfg = parse(buildXrayJson([hysteriaEp], { tlsFragment: true }));
      expect(cfg.outbounds.find((o) => o.tag === 'fragment')).toBeUndefined();
    });

    it('composes with the ru-split routing preset (fragment outbound + split rules, unique tags)', () => {
      const cfg = parse(
        buildXrayJson([xrayEp], { tlsFragment: true, routingPreset: 'ru-split' }),
      );
      // Fragment outbound present + proxy dials through it.
      const frag = cfg.outbounds.find((o) => o.tag === 'fragment');
      expect(frag).toBeDefined();
      const v = cfg.outbounds.find((o) => o.protocol === 'vless');
      expect(v.streamSettings.sockopt.dialerProxy).toBe('fragment');
      // ru-split rules + split DNS still present.
      expect(cfg.routing.domainStrategy).toBe('IPIfNonMatch');
      expect(cfg.routing.rules[0].outboundTag).toBe('block');
      expect(cfg.dns.servers).toHaveLength(2);
      // Every outbound tag is unique.
      const tags = cfg.outbounds.map((o) => o.tag);
      expect(new Set(tags).size).toBe(tags.length);
    });
  });

  // XKeen / router target (?format=xkeen).
  describe('forRouter (xkeen)', () => {
    it('omits log and the client inbound, keeps outbounds + routing', () => {
      const cfg = parse(buildXrayJson([xrayEp], { forRouter: true }));
      expect(cfg.log).toBeUndefined();
      expect(cfg.inbounds).toBeUndefined();
      // proxy + freedom + blackhole still present for routing rules to reference.
      expect(cfg.outbounds.find((o) => o.protocol === 'vless')).toBeDefined();
      expect(cfg.outbounds.find((o) => o.protocol === 'freedom')).toBeDefined();
      expect(cfg.outbounds.find((o) => o.protocol === 'blackhole')).toBeDefined();
      expect(cfg.routing.rules[0].outboundTag).toBe(endpointTag(xrayEp));
    });

    it('still emits split-DNS + ru-split rules when the preset is ru-split', () => {
      const cfg = parse(buildXrayJson([xrayEp], { forRouter: true, routingPreset: 'ru-split' }));
      expect(cfg.inbounds).toBeUndefined();
      expect(cfg.dns.servers).toHaveLength(2);
      expect(cfg.routing.rules[0].outboundTag).toBe('block');
    });

    it('desktop (client) form is unchanged: keeps log + inbound', () => {
      const cfg = parse(buildXrayJson([xrayEp]));
      expect(cfg.log).toBeDefined();
      expect(cfg.inbounds).toHaveLength(1);
    });
  });

  // R3-b - raw custom routing rules.
  describe('customRules (R3-b)', () => {
    it('prepends custom rules ahead of preset rules and the catch-all', () => {
      const custom = [{ type: 'field', domain: ['my.corp'], outboundTag: 'direct' }];
      const cfg = parse(buildXrayJson([xrayEp], { customRules: custom, routingPreset: 'ru-split' }));
      const rules = cfg.routing.rules;
      expect(rules[0]).toEqual(custom[0]); // custom rule wins (first)
      expect(rules[rules.length - 1].outboundTag).toBe(endpointTag(xrayEp)); // catch-all stays last
      // the ru-split block still sits between custom and catch-all
      expect(JSON.stringify(rules)).toContain('geosite:category-ru');
    });

    it('empty / absent custom rules keep output byte-identical', () => {
      expect(buildXrayJson([xrayEp], { customRules: [] })).toBe(buildXrayJson([xrayEp]));
    });
  });

  // R3 - operator custom domain lists.
  describe('customDomainLists (R3)', () => {
    it('empty lists keep output byte-identical to no lists', () => {
      expect(
        buildXrayJson([xrayEp], { customDomainLists: { direct: [], proxy: [], block: [] } }),
      ).toBe(buildXrayJson([xrayEp]));
    });

    it('undefined lists keep output byte-identical', () => {
      expect(buildXrayJson([xrayEp], { customDomainLists: undefined })).toBe(
        buildXrayJson([xrayEp]),
      );
    });

    it('emits one field rule per non-empty bucket, ordered block -> direct -> proxy', () => {
      const cfg = parse(
        buildXrayJson([xrayEp], {
          customDomainLists: {
            block: ['ads.example.com'],
            direct: ['example.ru', 'domain:gosuslugi.ru'],
            proxy: ['youtube.com'],
          },
        }),
      );
      const rules = cfg.routing.rules;
      // block first, then direct, then proxy, then the catch-all.
      expect(rules[0]).toEqual({ type: 'field', domain: ['ads.example.com'], outboundTag: 'block' });
      expect(rules[1]).toEqual({
        type: 'field',
        domain: ['example.ru', 'domain:gosuslugi.ru'],
        outboundTag: 'direct',
      });
      expect(rules[2]).toEqual({ type: 'field', domain: ['youtube.com'], outboundTag: endpointTag(xrayEp) });
      // Catch-all stays last.
      expect(rules[rules.length - 1].outboundTag).toBe(endpointTag(xrayEp));
      expect(rules[rules.length - 1].network).toBe('tcp,udp');
    });

    it('maps legacy geodata aliases to full-pack compatible categories', () => {
    const cfg = parse(
      buildXrayJson([xrayEp], {
        customDomainLists: {
          block: ['geosite:torrent', 'geosite:win-spy', 'geosite:category-ads'],
          direct: ['geoip:direct'],
          proxy: ['geosite:twitch-ads', 'geosite:youtube'],
        },
      }),
    );
    const rules = cfg.routing.rules;
    expect(rules[0].domain).toEqual([
      'geosite:category-public-tracker',
      'geosite:trackernetwork',
      'geosite:win-spy',
      'geosite:category-ads',
    ]);
    expect(rules.find((r: { ip?: string[] }) => r.ip)).toEqual({
      type: 'field', ip: ['geoip:ru'], outboundTag: 'direct',
    });
    expect(rules.find((r: { domain?: string[] }) => r.domain?.includes('geosite:youtube')).domain).toEqual([
      'geosite:twitch', 'geosite:youtube',
    ]);
  });

  it('turns the bittorrent block token into an Xray protocol rule', () => {
    const cfg = parse(
      buildXrayJson([xrayEp], {
        customDomainLists: { block: ['bittorrent', 'ads.example'], direct: [], proxy: [] },
      }),
    );
    const rules = cfg.routing.rules;
    expect(rules[0]).toEqual({ type: 'field', domain: ['ads.example'], outboundTag: 'block' });
    expect(rules[1]).toEqual({ type: 'field', protocol: ['bittorrent'], outboundTag: 'block' });
  });

  it('emits a separate ip rule for geoip items in customDomainLists buckets', () => {
    const cfg = parse(
      buildXrayJson([xrayEp], {
        customDomainLists: {
          block: ['geosite:category-ads', 'ads.example.com'],
          direct: ['domain:ru', 'geoip:private', 'geoip:direct'],
          proxy: ['geosite:youtube'],
        },
      }),
    );
    const rules = cfg.routing.rules;
    expect(rules[0]).toEqual({
      type: 'field',
      domain: ['geosite:category-ads', 'ads.example.com'],
      outboundTag: 'block',
    });
    expect(rules[1]).toEqual({ type: 'field', domain: ['domain:ru'], outboundTag: 'direct' });
    expect(rules[2]).toEqual({ type: 'field', ip: ['geoip:private', 'geoip:ru'], outboundTag: 'direct' });
    expect(rules[3]).toEqual({ type: 'field', domain: ['geosite:youtube'], outboundTag: endpointTag(xrayEp) });
  });

  it('only emits buckets that have entries (proxy-only)', () => {
      const cfg = parse(
        buildXrayJson([xrayEp], {
          customDomainLists: { direct: [], proxy: ['youtube.com'], block: [] },
        }),
      );
      const rules = cfg.routing.rules;
      // proxy rule then catch-all (no block/direct rules).
      expect(rules).toHaveLength(2);
      expect(rules[0]).toEqual({ type: 'field', domain: ['youtube.com'], outboundTag: endpointTag(xrayEp) });
    });

    it('drops the proxy bucket when no xray endpoint exists (no valid proxy tag)', () => {
      const cfg = parse(
        buildXrayJson([hysteriaEp], {
          customDomainLists: { direct: ['example.ru'], proxy: ['youtube.com'], block: [] },
        }),
      );
      const rules = cfg.routing.rules;
      // direct rule survives; proxy rule is dropped (no proxy tag to target).
      expect(rules[0]).toEqual({ type: 'field', domain: ['example.ru'], outboundTag: 'direct' });
      expect(JSON.stringify(rules)).not.toContain('youtube.com');
    });

    it('slots between raw custom rules and the preset rules (raw > lists > preset)', () => {
      const custom = [{ type: 'field', domain: ['my.corp'], outboundTag: 'direct' }];
      const cfg = parse(
        buildXrayJson([xrayEp], {
          customRules: custom,
          customDomainLists: { direct: ['example.ru'], proxy: [], block: [] },
          routingPreset: 'ru-split',
        }),
      );
      const rules = cfg.routing.rules;
      // Order: raw custom rule, then domain-list rule, then ru-split block, then catch-all.
      expect(rules[0]).toEqual(custom[0]);
      expect(rules[1]).toEqual({ type: 'field', domain: ['example.ru'], outboundTag: 'direct' });
      expect(rules[2].domain).toEqual(['geosite:category-ads-all']);
      expect(rules[rules.length - 1].outboundTag).toBe(endpointTag(xrayEp));
    });

    it('does not change domainStrategy for proxy-all (domain rules work under AsIs)', () => {
      const cfg = parse(
        buildXrayJson([xrayEp], {
          customDomainLists: { direct: ['example.ru'], proxy: [], block: [] },
        }),
      );
      expect(cfg.routing.domainStrategy).toBe('AsIs');
    });
  });
});

// T1 - A1 array format. The migration blocker: Happ reads the single-config
// buildXrayJson as ONE server; this array is N standalone configs it reads as N
// servers. buildXrayJson must stay untouched (still needed for the balancer).
describe('buildXrayJsonArray (T1)', () => {
  it('produces a top-level JSON array with a trailing newline', () => {
    const out = buildXrayJsonArray([xrayEp, xrayEp2]);
    expect(out.endsWith('\n')).toBe(true);
    const arr = parse(out);
    expect(Array.isArray(arr)).toBe(true);
  });

  it('emits one standalone config per xray endpoint', () => {
    const arr = parseArray(buildXrayJsonArray([xrayEp, xrayEp2]));
    expect(arr).toHaveLength(2);
    expect(arr[0].remarks).toBe('eu-1');
    expect(arr[1].remarks).toBe('us-2');
  });

  it('each element is a full config: own socks inbound + proxy/direct/block outbounds', () => {
    const arr = parseArray(buildXrayJsonArray([xrayEp]));
    const cfg = arr[0];
    expect(cfg.inbounds).toHaveLength(1);
    expect(cfg.inbounds[0].protocol).toBe('socks');
    expect(cfg.inbounds[0].port).toBe(10808);
    const tags = cfg.outbounds.map((o) => o.tag);
    expect(tags).toEqual([endpointTag(xrayEp), 'direct', 'block']);
  });

  it('per-config routing: bittorrent -> block, catch-all -> that proxy', () => {
    const arr = parseArray(buildXrayJsonArray([xrayEp, xrayEp2]));
    // config[1] routes to ITS OWN proxy, not the first one.
    const rules = arr[1].routing.rules;
    expect(rules[0]).toEqual({ type: 'field', protocol: ['bittorrent'], outboundTag: 'block' });
    expect(rules[1]).toEqual({ type: 'field', network: 'tcp,udp', outboundTag: endpointTag(xrayEp2) });
  });

  it('reuses buildProxyOutbound: the proxy carries REALITY + the endpoint uuid', () => {
    const arr = parseArray(buildXrayJsonArray([xrayEp]));
    const v = arr[0].outbounds.find((o) => o.protocol === 'vless');
    expect(v.streamSettings.security).toBe('reality');
    expect(v.streamSettings.realitySettings.serverName).toBe('www.cloudflare.com');
    expect(v.settings.vnext[0].users[0].id).toBe('11111111-2222-3333-4444-555555555555');
  });

  it('skips protocols the array does not emit (not xray, not hysteria)', () => {
    expect(parseArray(buildXrayJsonArray([naiveEp]))).toEqual([]);
    expect(parseArray(buildXrayJsonArray([naiveEp, xrayEp]))).toHaveLength(1);
  });
});

// A4: route-profiles (explicit cascade exit selection).
describe('withVlessRouteTag', () => {
  it('rewrites only the 3rd group with a big-endian uint16, zero-padded', () => {
    expect(withVlessRouteTag('11111111-2222-3333-4444-555555555555', 1)).toBe(
      '11111111-2222-0001-4444-555555555555',
    );
    expect(withVlessRouteTag('11111111-2222-3333-4444-555555555555', 14)).toBe(
      '11111111-2222-000e-4444-555555555555',
    );
    expect(withVlessRouteTag('11111111-2222-3333-4444-555555555555', 14514)).toBe(
      '11111111-2222-38b2-4444-555555555555',
    );
  });
  it('leaves a malformed uuid untouched', () => {
    expect(withVlessRouteTag('not-a-uuid', 1)).toBe('not-a-uuid');
  });
});

describe('buildXrayJsonArray A4 profile expansion', () => {
  const entryEp: SubscriptionEndpoint = {
    ...xrayEp,
    nodeName: 'ru-entry',
    // Plain profiles for two exits: tag = routeTag(0, index) = index+1.
    cascadeExits: [
      { label: 'de-exit', tag: 1 },
      { label: 'nl-exit', tag: 2 },
    ],
  };
  // A-262: the routes are expanded once before any format (generateSubscription);
  // handed in as there, through the one rule.
  const expandedArray = (eps: SubscriptionEndpoint[]) => buildXrayJsonArray(eps.flatMap(expandCascadeEntry));

  it('expands one entry endpoint into one config per profile, labelled by profile', () => {
    const arr = parseArray(expandedArray([entryEp]));
    expect(arr).toHaveLength(2);
    expect(arr.map((c) => c.remarks)).toEqual(['de-exit', 'nl-exit']);
  });

  it('encodes the profile tag into UUID bytes 7-8 so the node vlessRoute rule pins it', () => {
    const arr = parseArray(expandedArray([entryEp]));
    const uuidOf = (c) =>
      c.outbounds.find((o) => o.protocol === 'vless').settings.vnext[0].users[0].id;
    expect(uuidOf(arr[0])).toBe('11111111-2222-0001-4444-555555555555');
    expect(uuidOf(arr[1])).toBe('11111111-2222-0002-4444-555555555555');
  });

  it('ad-split profile: a policy-band tag (257) encodes as bytes 0101', () => {
    // routeTag(1, 0) = 1*256 + 0 + 1 = 257 = 0x0101. The "CH В· Р‘РµР· СЂРµРєР»Р°РјС‹" profile.
    const arr = parse(
      expandedArray([{ ...entryEp, cascadeExits: [{ label: 'de-exit В· Р‘РµР· СЂРµРєР»Р°РјС‹', tag: 257 }] }]),
    );
    expect(arr).toHaveLength(1);
    expect(arr[0].remarks).toBe('de-exit В· Р‘РµР· СЂРµРєР»Р°РјС‹');
    expect(arr[0].outbounds.find((o) => o.protocol === 'vless').settings.vnext[0].users[0].id)
      .toBe('11111111-2222-0101-4444-555555555555');
  });

  it('all profile configs still dial the same entry host', () => {
    const arr = parseArray(expandedArray([entryEp]));
    const hostOf = (c) =>
      c.outbounds.find((o) => o.protocol === 'vless').settings.vnext[0].address;
    expect(hostOf(arr[0])).toBe('n1.example.com');
    expect(hostOf(arr[1])).toBe('n1.example.com');
  });

  it('takes the profile label as given, whatever the host is called', () => {
    // This format used to append the host remark itself, and so did the plain
    // one, each blind to the other and to whether anything actually collided.
    // Labels are made unique once for the whole subscription now
    // (disambiguateCascadeLabels in subscription.service), so a format that
    // still decorated them would double the suffix.
    for (const hostRemark of ['Default', 'test 2']) {
      expect(
        parseArray(expandedArray([{ ...entryEp, hostRemark }])).map((c) => c.remarks),
      ).toEqual(['de-exit', 'nl-exit']);
    }
  });

  it('an xray endpoint with no profiles stays a single unmodified config', () => {
    const arr = parseArray(expandedArray([xrayEp]));
    expect(arr).toHaveLength(1);
    expect(arr[0].remarks).toBe('eu-1');
    const uuid = arr[0].outbounds.find((o) => o.protocol === 'vless').settings.vnext[0]
      .users[0].id;
    expect(uuid).toBe('11111111-2222-3333-4444-555555555555');
  });

  it('an empty exit list falls back to a single config', () => {
    const arr = parseArray(expandedArray([{ ...xrayEp, cascadeExits: [] }]));
    expect(arr).toHaveLength(1);
    expect(arr[0].remarks).toBe('eu-1');
  });
});

// hy2 in the array (FIELD-PENDING, see buildHysteriaOutbound). Structure is
// tested here; the exact hysteriaSettings shape is verified against the СЌС‚Р°Р»РѕРЅ
// and a live hy2 node before sign-off.
describe('buildXrayJsonArray hysteria (hy2)', () => {
  it('emits a hysteria config in xray-core outbound shape', () => {
    const cfg = parseArray(buildXrayJsonArray([hy2Ep]))[0];
    expect(cfg.remarks).toBe('hy-de');
    const out = cfg.outbounds.find((o) => o.protocol === 'hysteria');
    expect(out.tag).toBe(endpointTag(hy2Ep));
    expect(out.settings).toEqual({ version: 2, address: 'hy.example.com', port: 443 });
    expect(out.streamSettings.network).toBe('hysteria');
    expect(out.streamSettings.hysteriaSettings.version).toBe(2);
    expect(out.streamSettings.hysteriaSettings.auth).toBe('hy-secret');
  });

  it('maps Brutal bandwidth to unit-suffixed up/down', () => {
    const out = parseArray(buildXrayJsonArray([hy2Ep]))[0].outbounds.find(
      (o) => o.protocol === 'hysteria',
    );
    expect(out.streamSettings.hysteriaSettings.up).toBe('100mbps');
    expect(out.streamSettings.hysteriaSettings.down).toBe('300mbps');
  });

  it('emits Salamander obfs as the UDP finalmask', () => {
    const out = parseArray(buildXrayJsonArray([hy2Ep]))[0].outbounds.find(
      (o) => o.protocol === 'hysteria',
    );
    expect(out.streamSettings.finalmask).toEqual({
      udp: [{ type: 'salamander', settings: { password: 'salt' } }],
    });
  });

  it('uses the host sni override for TLS when relayed, keeping the transport host', () => {
    const relayed: SubscriptionEndpoint = {
      ...hy2Ep,
      host: 'relay.example.com',
      sni: 'exit.example.com',
    };
    const out = parseArray(buildXrayJsonArray([relayed]))[0].outbounds.find(
      (o) => o.protocol === 'hysteria',
    );
    expect(out.settings).toEqual({ version: 2, address: 'relay.example.com', port: 443 });
    expect(out.streamSettings.tlsSettings.serverName).toBe('exit.example.com');
  });

  it('applies the R template as Salamander then FinalMask UDP noise (HY2 R)', () => {
    const rEp: SubscriptionEndpoint = {
      ...hy2Ep,
      obfuscation: {
        name: 'r-hy2-finalmask',
        method: 'finalmask-noise-r',
        transport: 'udp',
        config: {
          xrayJson: {
            layers: [
              { type: 'salamander' },
              { type: 'noise', settings: { reset: '30-60', noise: [{ type: 'exp', packet: '<b 0x01><r 4>', delay: '5-15' }] } },
            ],
          },
        },
      },
    };
    const out = parseArray(buildXrayJsonArray([rEp]))[0].outbounds.find(
      (o) => o.protocol === 'hysteria',
    );
    expect(out.streamSettings.finalmask).toEqual({
      udp: [
        { type: 'salamander', settings: { password: 'salt' } },
        { type: 'noise', settings: { reset: '30-60', noise: [{ type: 'exp', packet: '<b 0x01><r 4>', delay: '5-15' }] } },
      ],
    });
  });

  it('omits finalmask for a node without Salamander obfs', () => {
    const plainHy2: SubscriptionEndpoint = { ...hy2Ep };
    delete (plainHy2 as { obfsPassword?: string }).obfsPassword;
    const out = parseArray(buildXrayJsonArray([plainHy2]))[0].outbounds.find(
      (o) => o.protocol === 'hysteria',
    );
    expect(out.streamSettings.finalmask).toBeUndefined();
  });

  it('catch-all routes to the hy2 tag', () => {
    const rules = parseArray(buildXrayJsonArray([hy2Ep]))[0].routing.rules;
    expect(rules[rules.length - 1]).toEqual({
      type: 'field',
      network: 'tcp,udp',
      outboundTag: endpointTag(hy2Ep),
    });
  });

  it('mixed xray + hy2 keeps endpoint order, one config each', () => {
    const arr = parseArray(buildXrayJsonArray([xrayEp, hy2Ep]));
    expect(arr.map((c) => c.remarks)).toEqual(['eu-1', 'hy-de']);
    expect(arr[0].outbounds.find((o) => o.protocol === 'vless')).toBeDefined();
    expect(arr[1].outbounds.find((o) => o.protocol === 'hysteria')).toBeDefined();
  });
});

describe('buildXrayJsonArray AmneziaWG container', () => {
  const awgEp: SubscriptionEndpoint = {
    protocol: 'amneziawg',
    nodeName: '🇩🇪 Frankfurt · AWG 3.1',
    nodeId: 'awg-node',
    host: 'exit7.kosatka.tech',
    port: 51820,
    privateKey: 'cliPriv64',
    allowedIp: '10.66.66.42/32',
    serverPublicKey: 'srvPub64',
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
    i1: '',
    i2: '',
    i3: '',
    i4: '',
    i5: '',
    uri: '',
  };

  it('emits one amneziawg container with each server as a separate entry', () => {
    const arr = JSON.parse(buildXrayJsonArray([xrayEp, awgEp])) as Record<string, unknown>[];
    expect(arr).toHaveLength(2);
    expect(arr[0].remarks).toBe('eu-1');
    expect(arr[1]).toMatchObject({ type: 'amneziawg', version: 1 });
    const servers = arr[1]!.servers as { name: string; config: string }[];
    expect(servers).toHaveLength(1);
    expect(servers[0]!.name).toBe('🇩🇪 Frankfurt · AWG 3.1');
    const conf = Buffer.from(servers[0]!.config, 'base64url').toString('utf8');
    expect(conf).toContain('[Interface]');
    expect(conf).toContain('Endpoint = exit7.kosatka.tech:51820');
  });
});

// T2 - the array carries the same routing surface as the single-config builder,
// but every proxy target is THIS config's own proxy.
describe('buildXrayJsonArray routing (T2)', () => {
  it('applies the ru-split preset per config: split rules, split DNS, IPIfNonMatch', () => {
    const arr = parseArray(buildXrayJsonArray([xrayEp, xrayEp2], { routingPreset: 'ru-split' }));
    for (const [i, cfg] of arr.entries()) {
      const ownTag = i === 0 ? endpointTag(xrayEp) : endpointTag(xrayEp2);
      expect(cfg.routing.domainStrategy).toBe('IPIfNonMatch');
      expect(cfg.dns.servers[0].address).toBe('77.88.8.8');
      const rules = cfg.routing.rules;
      // block/direct split rules present, then bittorrent, then catch-all to OWN proxy.
      expect(rules[0].domain).toEqual(['geosite:category-ads-all']);
      expect(rules[rules.length - 1]).toEqual({
        type: 'field',
        network: 'tcp,udp',
        outboundTag: ownTag,
      });
    }
  });

  it('proxy-all: no split DNS, AsIs, just bittorrent + catch-all', () => {
    const cfg = parseArray(buildXrayJsonArray([xrayEp]))[0];
    expect(cfg.dns).toBeUndefined();
    expect(cfg.routing.domainStrategy).toBe('AsIs');
    expect(cfg.routing.rules).toHaveLength(2);
  });

  it('custom domain lists target THIS config proxy, not a shared first', () => {
    const arr = parse(
      buildXrayJsonArray([xrayEp, xrayEp2], {
        customDomainLists: { block: [], direct: [], proxy: ['youtube.com'] },
      }),
    );
    // config[1]'s proxy rule points at us-2-xray, not eu-1-xray.
    const proxyRule = arr[1].routing.rules.find((r) => r.domain?.includes('youtube.com'));
    expect(proxyRule.outboundTag).toBe(endpointTag(xrayEp2));
  });

  it('prepends raw customRules ahead of everything per config', () => {
    const custom = [{ type: 'field', domain: ['my.corp'], outboundTag: 'direct' }];
    const cfg = parseArray(buildXrayJsonArray([xrayEp], { customRules: custom }))[0];
    expect(cfg.routing.rules[0]).toEqual(custom[0]);
  });

  it('tlsFragment: each config gets its own fragment outbound + proxy dials through it', () => {
    const arr = parseArray(buildXrayJsonArray([xrayEp, xrayEp2], { tlsFragment: true }));
    for (const cfg of arr) {
      const frag = cfg.outbounds.find((o) => o.tag === 'fragment');
      expect(frag).toBeDefined();
      expect(frag.settings.fragment).toEqual({
        packets: 'tlshello',
        length: '100-200',
        interval: '10-20',
      });
      const v = cfg.outbounds.find((o) => o.protocol === 'vless');
      expect(v.streamSettings.sockopt.dialerProxy).toBe('fragment');
    }
  });

  it('carries the endpoint transport into the array proxy (xhttp)', () => {
    const xhttpEp: SubscriptionEndpoint = {
      ...xrayEp,
      network: 'xhttp',
      path: '/dl',
      hostHeader: 'cdn.example.com',
    };
    const v = parseArray(buildXrayJsonArray([xhttpEp]))[0].outbounds.find(
      (o) => o.protocol === 'vless',
    );
    expect(v.streamSettings.network).toBe('xhttp');
    expect(v.streamSettings.xhttpSettings.path).toBe('/dl');
    expect(v.streamSettings.xhttpSettings.mode).toBe('packet-up');
    expect(v.streamSettings.xhttpSettings.extra).toEqual({ path: '/dl', uplinkHTTPMethod: 'GET' });
  });
});


describe('INCY geosite compatibility', () => {
  it('drops only the geodata codes INCY lacks, keeping valid siblings and other rules', () => {
    const cfg: Record<string, unknown> = {
      dns: {
        servers: [
          {
            address: '77.88.8.8',
            domains: ['geosite:category-ru', 'geosite:category-gov-ru'],
            skipFallback: true,
          },
          '8.8.8.8',
        ],
      },
      routing: {
        rules: [
          { type: 'field', domain: ['geosite:category-ads-all'], outboundTag: 'block' },
          {
            type: 'field',
            domain: ['geosite:category-ads', 'geosite:category-ads-all', 'geosite:torrent'],
            outboundTag: 'block',
          },
          {
            type: 'field',
            domain: ['geosite:category-ru', 'geosite:category-gov-ru'],
            outboundTag: 'direct',
          },
          { type: 'field', ip: ['geoip:private', 'geoip:ru'], outboundTag: 'direct' },
          { type: 'field', protocol: ['bittorrent'], outboundTag: 'direct' },
        ],
      },
    };
    makeXrayJsonIncyCompatible(cfg);
    const dns = cfg.dns as { servers: Array<Record<string, unknown>> };
    expect(dns.servers[0]!.domains).toEqual(['geosite:category-ru']);
    const rules = (cfg.routing as { rules: Array<Record<string, unknown>> }).rules;
    expect(rules).toHaveLength(4);
    expect(rules[0]!.domain).toEqual(['geosite:category-ads', 'geosite:torrent']);
    expect(rules[1]!.domain).toEqual(['geosite:category-ru']);
    // geoip:ru is translated to INCY's compact geoip:direct, not dropped.
    expect(rules[2]!.ip).toEqual(['geoip:private', 'geoip:direct']);
    expect(rules[3]!.protocol).toEqual(['bittorrent']);
  });

  it('drops country geoip codes absent from INCY, keeps DIRECT/PRIVATE/WHITELIST', () => {
    const cfg: Record<string, unknown> = {
      routing: {
        rules: [
          { type: 'field', ip: ['geoip:ru', 'geoip:cn'], outboundTag: 'direct' },
          { type: 'field', ip: ['geoip:private', 'geoip:direct', 'geoip:ru'], outboundTag: 'direct' },
          { type: 'field', domain: ['geosite:cn', 'geosite:category-ru'], outboundTag: 'direct' },
          { type: 'field', ip: ['geoip:whitelist', 'geoip:us'], outboundTag: 'direct' },
        ],
      },
    };
    makeXrayJsonIncyCompatible(cfg);
    const rules = (cfg.routing as { rules: Array<Record<string, unknown>> }).rules;
    expect(rules).toEqual([
      { type: 'field', ip: ['geoip:direct'], outboundTag: 'direct' },
      { type: 'field', ip: ['geoip:private', 'geoip:direct'], outboundTag: 'direct' },
      { type: 'field', domain: ['geosite:category-ru'], outboundTag: 'direct' },
      { type: 'field', ip: ['geoip:whitelist'], outboundTag: 'direct' },
    ]);
  });

  it('keeps a rule with another matcher when its domain list becomes empty', () => {
    const cfg: Record<string, unknown> = {
      routing: {
        rules: [
          { type: 'field', domain: ['geosite:category-ads-all'], ip: ['1.2.3.4/32'], outboundTag: 'block' },
        ],
      },
    };
    makeXrayJsonIncyCompatible(cfg);
    const rules = (cfg.routing as { rules: Array<Record<string, unknown>> }).rules;
    expect(rules).toEqual([{ type: 'field', ip: ['1.2.3.4/32'], outboundTag: 'block' }]);
  });
});

describe('INCY geodata compatibility guard', () => {
  const geoRefs = (value: unknown): string[] => {
    const out: string[] = [];
    const walk = (v: unknown): void => {
      if (typeof v === 'string') {
        for (const m of v.matchAll(/\b(?:geosite|geoip):[a-z0-9-]+/gi)) out.push(m[0].toLowerCase());
      } else if (Array.isArray(v)) {
        v.forEach(walk);
      } else if (v && typeof v === 'object') {
        Object.values(v as Record<string, unknown>).forEach(walk);
      }
    };
    walk(value);
    return out;
  };
  const allowed = new Set([
    ...INCY_GEODATA.geosite.map((c) => `geosite:${c.toLowerCase()}`),
    ...INCY_GEODATA.geoip.map((c) => `geoip:${c.toLowerCase()}`),
  ]);

  it('emits no geodata reference outside the INCY manifest for any built-in preset', () => {
    const productionLikeRules = [
      {
        type: 'field',
        domain: [
          'geosite:category-ads-all',
          'geosite:win-spy',
          'geosite:torrent',
          'geosite:category-ads',
          'geosite:category-gov-ru',
          'bittorrent',
        ],
        outboundTag: 'block',
      },
      {
        type: 'field',
        domain: ['geosite:category-ru', 'geosite:category-gov-ru', 'geoip:private', 'geoip:direct'],
        outboundTag: 'direct',
      },
      { type: 'field', ip: ['geoip:private', 'geoip:ru'], outboundTag: 'direct' },
    ];
    for (const preset of ['proxy-all', 'ru-split', 'cn-split'] as const) {
      const raw = JSON.parse(
        buildXrayJson([xrayEp], {
          routingPreset: preset,
          customRules: productionLikeRules,
        }),
      ) as Record<string, unknown>;
      // The unfiltered production template does name codes INCY lacks; guard
      // must not be vacuous.
      expect(geoRefs(raw).some((r) => !allowed.has(r))).toBe(true);
      makeXrayJsonIncyCompatible(raw);
      const bad = geoRefs(raw).filter((r) => !allowed.has(r));
      expect(bad, preset).toEqual([]);
    }
  });
});

describe('geo mirror and INCY manifest stay pinned together', () => {
  it('mirror script pins the exact geodata hashes the INCY manifest declares', async () => {
    const { readFileSync } = await import('node:fs');
    const script = readFileSync(
      new URL('../../../../../../scripts/kosatka-geo-mirror.sh', import.meta.url),
      'utf8',
    );
    expect(script).toContain(`EXPECT_GEOIP="${INCY_GEODATA.files['geoip.dat'].sha256}"`);
    expect(script).toContain(`EXPECT_GEOSITE="${INCY_GEODATA.files['geosite.dat'].sha256}"`);
  });
});
