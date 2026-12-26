import { transportServed, type RoutingPresetId } from '@iceslab/shared';
import { buildAmneziawgClientConfig } from '../../../core-adapters/amneziawg/index.js';
import {
  isPlainXray,
  type AmneziawgSubscriptionEndpoint,
  type SubscriptionEndpoint,
} from '../subscription.formats.js';
import { endpointTag, makeTagger } from '../endpoint-identity.js';
import { BUILTIN_PRESET_RULES, type DeviceRouteRule } from '../../routing-presets/routing-presets.builtins.js';
import { xrayDeviceRules, type XrayProxyTarget } from '../subscription.device-rules.js';
import { asArray, asObject, defaultFrame, insertAfter, openFrame, type Frame } from '../subscription.frames.js';
import { INCY_GEODATA } from '../incy-geodata.js';

/** An xray endpoint this format writes. The socks/http doors always; the rest
 *  as the shared table says (A-224), the same question the other formats ask,
 *  so a cell narrowed there is obeyed here too. */
function carriedXray(e: SubscriptionEndpoint): boolean {
  return e.protocol === 'xray' && (isPlainXray(e) || transportServed('xrayjson', e));
}

/**
 * Xray-core client JSON subscription formatter.
 *
 * Targets v2rayN, NekoRay/NekoBox in Xray mode, and any client that imports
 * "Xray JSON" subscription URLs (i.e. apps that run xray-core under the hood).
 *
 * Scope: VLESS+REALITY+Vision endpoints only. Hysteria2 is reachable from
 * Xray (via the `hysteria2` outbound) but most Xray-native clients still
 * default to vmess/vless, users who want Hysteria pick the Sing-box format
 * or the plain hysteria2:// URI directly. Keeping this format VLESS-only
 * dodges the cross-protocol matrix and avoids subtle xray-version-coupled
 * outbound shape drift.
 *
 * Output shape:
 *   - `log`: warning-level
 *   - `inbounds`: a single SOCKS5 inbound on 127.0.0.1:10808 (UDP enabled)
 *     so local apps can dial through the tunnel
 *   - `outbounds`: one vless+REALITY entry per endpoint, plus `freedom`
 *     (`direct`) and `blackhole` (`block`) for routing rules
 *   - `routing`: catch-all → first proxy. The client UI lets the user pick
 *     a different outbound by tag.
 */
/**
 * Slice 29 follow-up: Xray `observatory + balancer` for auto-failover.
 * When `bundle === 'balancer'`, we emit an `observatory` block that periodically
 * probes every proxy outbound, and route through a balancer-tagged tag that
 * picks the lowest-latency one. Default ('flat') keeps the legacy "first
 * outbound wins" routing rule for back-compat.
 */
/**
 * TLS-fragment - when `tlsFragment` is on we emit a `freedom` outbound carrying
 * a `fragment` object and dial every proxy outbound THROUGH it via
 * `streamSettings.sockopt.dialerProxy`. This splits the client's outgoing
 * ClientHello so SNI-based DPI (RU TSPU / RKN) cannot cleanly match the
 * handshake. Defaults mirror the upstream-verified shape:
 * packets="tlshello" (fragments the TLS handshake), length="100-200",
 * interval="10-20". The fragment outbound's tag MUST exactly equal the
 * dialerProxy value; we pick a tag that cannot collide with any proxy/direct/
 * block tag. When off, the output stays byte-identical to pre-fragment builds.
 */
/**
 * Routing Templates (R1a + H2) - a split `routingPreset` prepends split-routing
 * rules ahead of the catch-all: ads/malware -> block, region domains + region/
 * private IPs -> direct, everything else falls through to the tunnel.
 *   - `ru-split`: RU domains (geosite:category-ru + category-gov-ru) + geoip:ru.
 *   - `cn-split`: China domains (geosite:cn) + geoip:cn (single comprehensive
 *     category, so one domain rule not two), clean DNS via AliDNS 223.5.5.5.
 * Uses the geosite:/geoip: databases that ship inside every xray client
 * install, so no extra files are needed. `domainStrategy` switches to
 * IPIfNonMatch so domains that miss every domain rule get a second, IP-based
 * pass (otherwise geoip:ru / geoip:cn never matches a domain-typed
 * destination). Default 'proxy-all' keeps the output byte-identical to pre-R1
 * builds.
 */
export interface XrayJsonBuildOpts {
  bundle?: 'flat' | 'balancer';
  probeUrl?: string;
  probeIntervalSec?: number;
  /** Auto · Optimal: include Hysteria/Hysteria2 R endpoints (Xray
   *  protocol "hysteria") in the same balancer. Default false keeps
   *  manual xrayjson output byte-identical. */
  includeHysteria?: boolean;
  /** Balancer strategy: leastPing (observatory) or leastLoad
   *  (burstObservatory). Default leastPing. */
  balancerStrategy?: 'leastPing' | 'leastLoad';
  routingPreset?: RoutingPresetId;
  /**
   * A-229: an own preset's rules. When set they replace the built-in
   * preset's, and no split DNS is written (see splitDnsFor).
   */
  ownPresetRules?: readonly DeviceRouteRule[];
  /** A-236: the operator template to fill (an xray-json frame for the single
   *  config, an xray-json-array one for the array); absent = the Default. */
  frame?: Frame;
  /**
   * XKeen / router target (`?format=xkeen`). XKeen runs xray-core on a Keenetic
   * router via a confdir split (01_log / 02_dns / 03_inbounds / 04_outbounds /
   * 05_routing ...). The router supplies its own log + transparent inbound, so
   * we omit `log` and `inbounds` and emit only outbounds + routing (+ split-DNS
   * when ru-split). The result is a drop-in for the router's 04_outbounds +
   * 05_routing (+ 02_dns) files. All the REALITY/transport/balancer logic is
   * shared with the desktop xrayjson format.
   */
  forRouter?: boolean;
  /**
   * R3-b - raw custom xray routing rules (operator-authored), prepended ahead
   * of the preset rules + catch-all so they take precedence. Each entry is a
   * literal xray routing-rule object referencing the tags this builder emits
   * (`direct`, `block`, or a proxy tag). Empty/undefined = none.
   */
  customRules?: Record<string, unknown>[];
  /**
   * R3 - operator-defined custom domain lists (direct/proxy/block). Each
   * non-empty bucket becomes one field rule (domain array -> outboundTag),
   * slotted between the raw `customRules` and the preset rules. block wins over
   * direct/proxy on an overlapping domain (block rule is emitted first).
   * Empty/undefined = none = byte-identical output.
   */
  customDomainLists?: { direct: string[]; proxy: string[]; block: string[] };
  /** KOSATKA Auto · Optimal: use the first proxy outbound as the balancer's
   *  fallback when the observatory marks every member not alive, and probe
   *  members concurrently. */
  fallbackToFirst?: boolean;
  /** Explicit endpoint key whose outbound should be the balancer fallback.
   *  Auto · Optimal passes the direct candidate so failover does not depend on
   *  the primary relay/entry; absent falls back to the first proxy tag. */
  fallbackEndpointKey?: string;
  /** Auto · Optimal fast failover: probe at most every 3s with a 2s timeout.
   *  Off by default so manual balancer output stays byte-identical. */
  fastFailover?: boolean;
  enableConcurrency?: boolean;
  /** Optional top-level `remarks` (Xray JSON clients show it as the config
   *  name; INCY stores it). */
  remarks?: string;
  /**
   * TLS-fragment - when true, append a `freedom` outbound carrying a `fragment`
   * object and set `sockopt.dialerProxy` on every proxy outbound so the
   * ClientHello is split before it leaves the client. Default false keeps the
   * output byte-identical. Xray JSON only (the technique is Xray-native).
   */
  tlsFragment?: boolean;
}

// TLS-fragment defaults (upstream-verified). `tlshello` fragments the TLS
// handshake itself, which is what beats SNI-DPI.
const TLS_FRAGMENT_SETTINGS: Record<string, string> = {
  packets: 'tlshello',
  length: '100-200',
  interval: '10-20',
};

/**
 * Split DNS (R2). RU domains resolve via Yandex DNS (77.88.8.8) so RU CDNs
 * return geo-correct answers; `skipFallback` keeps those queries off the
 * general resolver. Everything else asks Cloudflare DoH at 1.1.1.1. Plain
 * UDP to 8.8.8.8 times out on Russian ISPs and in INCY (its core resolves
 * before routing), while DoH over 443 works there without a hostname lookup;
 * INCY's own working provider config uses the same `https://1.1.1.1/dns-query`.
 */
const RU_SPLIT_DNS: Record<string, unknown> = {
  servers: [
    {
      address: '77.88.8.8',
      domains: ['geosite:category-ru', 'geosite:category-gov-ru'],
      skipFallback: true,
    },
    'https://1.1.1.1/dns-query',
  ],
};

/**
 * Split DNS (H2). China domains resolve via AliDNS (223.5.5.5) so CN CDNs
 * return geo-correct answers; `skipFallback` keeps those queries off the
 * general resolver. Everything else asks 8.8.8.8. Xray's built-in DNS obeys
 * the routing table above, so the 223.5.5.5 query itself rides direct
 * (matches geoip:cn) while 8.8.8.8 rides the tunnel - no plaintext foreign
 * DNS on the CN wire. Plain-IP server dodges the DoH bootstrap problem (the
 * same rationale as the Yandex IP in RU_SPLIT_DNS).
 */
const CN_SPLIT_DNS: Record<string, unknown> = {
  servers: [
    {
      address: '223.5.5.5',
      domains: ['geosite:cn'],
      skipFallback: true,
    },
    '8.8.8.8',
  ],
};

// Preset selectors, shared by the single-config builder and the array (T2) so
// both pick the same rules / DNS from one place.
//
// A-229: the rules are the preset's DeviceRouteRule list, the built-ins'
// (BUILTIN_PRESET_RULES) or an own preset's, rendered by subscription.device-rules.ts; the
// built-in rule arrays that lived here rendered byte for byte the same and are
// gone. The split DNS stays per built-in: it names the resolver of the country
// whose domains go direct, and an own preset says nothing about a country, so
// it gets none (the client's resolver, as under proxy-all).
function presetRules(opts: XrayJsonBuildOpts): readonly DeviceRouteRule[] {
  return opts.ownPresetRules ?? BUILTIN_PRESET_RULES[opts.routingPreset ?? 'proxy-all'];
}
function splitDnsFor(opts: XrayJsonBuildOpts): Record<string, unknown> | null {
  if (opts.ownPresetRules) return null;
  const preset = opts.routingPreset ?? 'proxy-all';
  return preset === 'ru-split' ? RU_SPLIT_DNS : preset === 'cn-split' ? CN_SPLIT_DNS : null;
}

/**
 * Build one xray proxy outbound from an endpoint. Extracted from buildXrayJson
 * (T1) so the single-config builder and buildXrayJsonArray emit byte-identical
 * outbounds from one place. The caller owns the proxyTags bookkeeping; the tag
 * is also on the returned object as `.tag`.
 */
function buildProxyOutbound(
  e: SubscriptionEndpoint,
  tlsFragment: boolean,
  fragmentTag: string,
  tag: string,
): Record<string, unknown> {
  if (e.protocol !== 'xray') throw new Error('unreachable'); // narrowing
  // The Telegram doors: xray `socks` / `http` outbound, the `servers` form with
  // one user (Xray-core infra/conf/socks.go:66-70, one member only). No TLS,
  // no transport, and no TLS fragment: there is no ClientHello to split.
  if (isPlainXray(e)) {
    return {
      tag,
      protocol: e.subprotocol,
      settings: {
        servers: [{ address: e.host, port: e.port, users: [{ user: e.username, pass: e.password }] }],
      },
    };
  }
  const sub = e.subprotocol ?? 'vless';
  const network = e.network ?? 'raw';
  // securityLayer: 'default' = REALITY, else 'tls' (own cert) / 'none' (plain).
  const sec = e.securityLayer ?? 'default';
  const security = sec === 'default' ? 'reality' : sec;
  const useTls = sec !== 'none';

  // settings block by subprotocol.
  let settings: Record<string, unknown>;
  if (sub === 'trojan') {
    settings = { servers: [{ address: e.host, port: e.port, password: e.uuid }] };
  } else if (sub === 'vmess') {
    settings = {
      vnext: [
        { address: e.host, port: e.port, users: [{ id: e.uuid, security: 'auto', alterId: 0 }] },
      ],
    };
  } else {
    settings = {
      vnext: [
        {
          address: e.host,
          port: e.port,
          // Vision flow needs a TLS-like layer (reality or tls), not none.
          users: [{ id: e.uuid, encryption: 'none', ...(useTls && e.flow ? { flow: e.flow } : {}) }],
        },
      ],
    };
  }

  const streamSettings: Record<string, unknown> = { network, security };
  if (security === 'reality') {
    streamSettings.realitySettings = {
      publicKey: e.publicKey,
      shortId: e.shortId,
      serverName: e.sni,
      fingerprint: e.fingerprint,
      show: false,
      spiderX: '',
    };
  } else if (security === 'tls') {
    streamSettings.tlsSettings = {
      serverName: e.sni,
      fingerprint: e.fingerprint,
      ...(e.alpn && e.alpn.length > 0 ? { alpn: e.alpn } : {}),
      ...(e.allowInsecure ? { allowInsecure: true } : {}),
    };
  }
  // transport-specific settings.
  if (network === 'ws') {
    streamSettings.wsSettings = {
      ...(e.path ? { path: e.path } : {}),
      ...(e.hostHeader ? { headers: { Host: e.hostHeader } } : {}),
    };
  } else if (network === 'httpupgrade') {
    streamSettings.httpupgradeSettings = {
      ...(e.path ? { path: e.path } : {}),
      ...(e.hostHeader ? { host: e.hostHeader } : {}),
    };
  } else if (network === 'xhttp') {
    // KOSATKA: packet-up + GET uplink so a fronting CDN streams the tunnel
    // instead of buffering the auto/POST uplink to empty. An explicit mode from
    // the profile wins; `auto` is promoted to packet-up.
    const mode = e.xhttpMode && e.xhttpMode !== 'auto' ? e.xhttpMode : 'packet-up';
    streamSettings.xhttpSettings = {
      ...(e.path ? { path: e.path } : {}),
      ...(e.hostHeader ? { host: e.hostHeader } : {}),
      mode,
      // GET uplink is what keeps a CDN from buffering packet-up streams; a
      // profile explicitly running another mode keeps its byte-identical shape.
      ...(mode === 'packet-up'
        ? { extra: { path: e.path ?? '/', uplinkHTTPMethod: 'GET' } }
        : {}),
    };
  } else if (network === 'grpc') {
    streamSettings.grpcSettings = { serviceName: e.serviceName ?? '' };
  } else if (network === 'kcp') {
    streamSettings.kcpSettings = { header: { type: 'none' } };
  }

  // TLS-fragment - dial this proxy THROUGH the fragment freedom outbound.
  // Merge into any existing sockopt so we never clobber other fields.
  if (tlsFragment) {
    const existingSockopt =
      (streamSettings.sockopt as Record<string, unknown> | undefined) ?? {};
    streamSettings.sockopt = { ...existingSockopt, dialerProxy: fragmentTag };
  }

  return {
    tag,
    protocol: sub === 'trojan' ? 'trojan' : sub === 'vmess' ? 'vmess' : 'vless',
    settings,
    streamSettings,
  };
}

/**
 * Hysteria2 outbound for the array format, in xray-core's client shape
 * (protocol "hysteria", settings.version 2 + address/port,
 * streamSettings.network "hysteria" + hysteriaSettings).
 *
 * Our nodes run Hysteria with Salamander obfs, which Hysteria (and INCY's
 * xray-core >= 26.10) carries as the UDP finalmask. Without it the QUIC
 * handshake is dropped and INCY reports "io error: early eof". The SNI is
 * the exit node's name when the public host is a relay.
 */
function buildHysteriaOutbound(e: SubscriptionEndpoint, tag: string): Record<string, unknown> {
  if (e.protocol !== 'hysteria') throw new Error('unreachable'); // narrowing
  const hysteriaSettings: Record<string, unknown> = { version: 2, auth: e.password };
  // Brutal CC bandwidth. Xray wants a unit-suffixed string ("100mbps").
  if (typeof e.upMbps === 'number') hysteriaSettings.up = `${e.upMbps}mbps`;
  if (typeof e.downMbps === 'number') hysteriaSettings.down = `${e.downMbps}mbps`;
  // E30a: the panel's self-signed certificate on a node addressed by IP,
  // pinned by xray's `pinnedPeerCertSha256` (sha256 of the DER, hex). xray
  // treats the pinned certificate as the anchor AND checks serverName against
  // it ("against pinned CA and serverName", XTLS/Xray-core#5655), so the name
  // is the one in its SAN. Verified live against xray 26.3.27 in
  // hysteria-pin.live.test.ts.
  const tlsSettings = e.tlsPin
    ? { serverName: e.tlsPin.serverName, pinnedPeerCertSha256: e.tlsPin.certSha256 }
    : { serverName: e.sni ?? e.host };
  const streamSettings: Record<string, unknown> = {
    network: 'hysteria',
    security: 'tls',
    tlsSettings,
    hysteriaSettings,
  };
  const layers: Record<string, unknown>[] = [];
  const templateLayers = (e.obfuscation?.config as { xrayJson?: { layers?: unknown } } | undefined)?.xrayJson?.layers;
  if (Array.isArray(templateLayers) && templateLayers.length > 0) {
    for (const raw of templateLayers) {
      if (!raw || typeof raw !== 'object') continue;
      const layer = raw as { type?: unknown; settings?: unknown };
      if (layer.type === 'salamander') {
        if (e.obfsPassword) layers.push({ type: 'salamander', settings: { password: e.obfsPassword } });
      } else if (layer.type === 'noise' && layer.settings && typeof layer.settings === 'object') {
        // Client-only FinalMask noise; native Hysteria servers drop the
        // pre-handshake packets and accept the following Salamander QUIC.
        layers.push({ type: 'noise', settings: layer.settings });
      }
    }
  } else if (e.obfsPassword) {
    layers.push({ type: 'salamander', settings: { password: e.obfsPassword } });
  }
  if (layers.length > 0) {
    streamSettings.finalmask = { udp: layers };
  }
  return {
    tag,
    protocol: 'hysteria',
    settings: { version: 2, address: e.host, port: e.port },
    streamSettings,
  };
}

/**
 * R3 custom domain lists -> Xray field rules. `customDomainLists` stores what
 * the operator typed, and `geoip:` items there are IP conditions, not domain
 * names. Xray ANDs fields of one rule, so mixing both into one `domain` array
 * leaves the IP entry a dead literal (a hostname literally called
 * "geoip:direct") and never applies the bypass. Emit one rule per matcher
 * kind with the same target, keeping block -> direct -> proxy order.
 */
/**
 * Operator custom lists predate the current full MetaCubeX / Loyalsoldier
 * geodata packs. Keep the legacy alias in the stored settings, but emit names
 * that exist in current full packs (their intersection):
 *   - torrent list -> public trackers + tracker networks;
 *   - twitch-ads -> twitch (the ads subcategory is absent from full packs);
 *   - direct IP list (`geoip:direct` in INCY's compact pack) -> geoip:ru.
 * INCY's post-processor translates these back to its compact-pack names.
 */
function canonicalXrayGeoItems(item: string): string[] {
  if (item === 'geosite:torrent') return ['geosite:category-public-tracker', 'geosite:trackernetwork'];
  if (item === 'geosite:twitch-ads') return ['geosite:twitch'];
  if (item === 'geoip:direct') return ['geoip:ru'];
  return [item];
}

function customDomainListRules(
  cdl: { direct: string[]; proxy: string[]; block: string[] } | undefined,
  proxyTarget: Record<string, unknown> | null,
): Record<string, unknown>[] {
  if (!cdl) return [];
  const bucket = (list: readonly string[], target: Record<string, unknown>) => {
    const domains: string[] = [];
    const ips: string[] = [];
    const protocols: string[] = [];
    const seen = new Set<string>();
    const push = (arr: string[], v: string) => {
      if (!seen.has(v)) { seen.add(v); arr.push(v); }
    };
    for (const raw of list) {
      for (const item of canonicalXrayGeoItems(raw)) {
        if (item === 'bittorrent') push(protocols, 'bittorrent');
        else if (item.startsWith('geoip:')) push(ips, item);
        else push(domains, item);
      }
    }
    return [
      ...(domains.length ? [{ type: 'field', domain: domains, ...target }] : []),
      ...(ips.length ? [{ type: 'field', ip: ips, ...target }] : []),
      ...(protocols.length ? [{ type: 'field', protocol: protocols, ...target }] : []),
    ];
  };
  return [
    ...bucket(cdl.block, { outboundTag: 'block' }),
    ...bucket(cdl.direct, { outboundTag: 'direct' }),
    ...(proxyTarget !== null ? bucket(cdl.proxy, proxyTarget) : []),
  ];
}

export function buildXrayJson(
  endpoints: SubscriptionEndpoint[],
  opts: XrayJsonBuildOpts = {},
): string {
  const proxyEps = endpoints.filter(
    (e) => carriedXray(e) || (opts.includeHysteria === true && e.protocol === 'hysteria'),
  );
  const proxyTags: string[] = [];
  const bundle = opts.bundle ?? 'flat';
  // Routing preset (R1a + H2 + A-229). The preset's rules and split DNS;
  // proxy-all has neither, so the output stays byte-identical to pre-R1 builds.
  const deviceRules = presetRules(opts);
  const splitDns = splitDnsFor(opts);

  // TLS-fragment - the fragment outbound's tag must not collide with any proxy,
  // `direct`, or `block` tag, and must exactly equal the dialerProxy value we
  // stamp onto each proxy outbound. Prefer "fragment"; fall back to
  // "tls-fragment" if some emitted outbound already owns the "fragment" tag.
  // Unreachable now that proxy tags are `proxy-<id>` rather than a node name an
  // operator picks, and kept exactly for that reason: the guarantee should not
  // rest on the current tag scheme.
  const hasXray = proxyEps.some((e) => e.protocol === 'xray');
  const tlsFragment = opts.tlsFragment === true && hasXray;
  // This is the one config where N proxies share a namespace, so it is the one
  // place a duplicate tag can break the whole file. The tagger settles that
  // before anything is built; identical ids mean two endpoints that are the same
  // endpoint, which is a caller's mistake and not something to silently merge.
  const tagOf = makeTagger();
  const xrayTags = proxyEps.map((e) => tagOf(e, endpointTag(e)));
  const reservedTags = new Set<string>(['direct', 'block', ...xrayTags]);
  const fragmentTag = reservedTags.has('fragment') ? 'tls-fragment' : 'fragment';

  // T1: per-endpoint outbound now built by the shared buildProxyOutbound. The
  // caller owns the tag, so the rules below and the outbound they point at can
  // only ever be given the same string.
  const proxyOutbounds = proxyEps.map((e, i) => {
    proxyTags.push(xrayTags[i]!);
    return e.protocol === 'hysteria'
      ? buildHysteriaOutbound(e, xrayTags[i]!)
      : buildProxyOutbound(e, tlsFragment, fragmentTag, xrayTags[i]!);
  });

  // Slice 29 follow-up: when balancer is on AND we have ≥2 proxies, wrap
  // the proxy tags in an `observatory` probe + `balancer` selector. With
  // <2 proxies it's pointless (and the balancer block would still work but
  // probe one outbound, wasting bandwidth) so we fall through to flat mode.
  const balancerActive = bundle === 'balancer' && proxyTags.length >= 2;
  const strategy = opts.balancerStrategy ?? 'leastPing';
  const probeUrl = opts.probeUrl ?? 'https://www.gstatic.com/generate_204';
  // Manual balancer callers keep the legacy 300s default / policy interval
  // byte-identically. Auto · Optimal (fastFailover) uses the concurrent
  // observatory/leastPing path; 2s is the measured balance between route
  // stability and <=5s emergency failover (1s flapped too often, 3s+ exceeded
  // the target). leastLoad (burstObservatory) is still selectable but Xray
  // clamps its health-check interval to >=10s.
  const fastProbeSec = Math.max(1, Math.min(opts.probeIntervalSec ?? 2, 3));
  const probeInterval = opts.fastFailover
    ? `${opts.fastFailover && strategy === 'leastLoad' ? Math.max(10, fastProbeSec) : fastProbeSec}s`
    : `${opts.probeIntervalSec ?? 300}s`;
  const observatory = balancerActive && strategy === 'leastPing'
    ? {
        subjectSelector: proxyTags,
        probeURL: probeUrl,
        probeInterval,
        ...(opts.enableConcurrency ? { enableConcurrency: true } : {}),
      }
    : undefined;
  const burstObservatory = balancerActive && strategy === 'leastLoad'
    ? {
        subjectSelector: proxyTags,
        pingConfig: {
          destination: probeUrl,
          interval: probeInterval,
          // Auto · Optimal: one quick sample per outbound per interval;
          // manual callers keep the previous sampling/timeout defaults.
          sampling: opts.fastFailover ? 1 : 3,
          timeout: opts.fastFailover ? '2s' : '5s',
        },
      }
    : undefined;
  const explicitFallbackTag = opts.fallbackEndpointKey
    ? (() => {
        const idx = proxyEps.findIndex((e) => (e.key ?? '') === opts.fallbackEndpointKey);
        return idx >= 0 ? xrayTags[idx] : undefined;
      })()
    : undefined;
  const fallbackTag =
    opts.fallbackToFirst || opts.fallbackEndpointKey ? (explicitFallbackTag ?? proxyTags[0]) : undefined;
  const balancers = balancerActive
    ? [{
        tag: 'balancer-auto',
        selector: proxyTags,
        strategy:
          strategy === 'leastLoad'
            ? {
                type: strategy,
                // Anti-flapping: burst observatory samples each outbound and
                // leastLoad picks the one with the smallest RTT deviation
                // (expected=1 avoids random per-connection switching between
                // roughly equal routes); maxRTT/tolerance drop slow/unstable
                // ones. Client-side only — server quality is a pre-filter.
                settings: { expected: 1, maxRTT: '5s', tolerance: 0.2 },
              }
            : { type: strategy },
        // Requirement (Auto · Optimal): if every member is dead, keep a
        // known-foreign outbound as fallback instead of leaving the balancer
        // with no target. Prefer the explicit direct candidate (independent of
        // the primary entry/relay), then the first proxy; never `direct`.
        ...(fallbackTag ? { fallbackTag } : {}),
      }]
    : undefined;

  // R3 - operator custom domain lists -> one field rule per non-empty bucket.
  // Order block -> direct -> proxy so a block listing wins over a direct/proxy
  // listing of an overlapping domain. The proxy bucket needs an actual proxy
  // outbound to target; with no xray endpoints it is dropped (no valid tag).
  const proxyTarget: XrayProxyTarget = balancerActive
    ? { balancerTag: 'balancer-auto' }
    : proxyTags.length > 0
      ? { outboundTag: proxyTags[0]! }
      : null;
  const customDomainRules = customDomainListRules(opts.customDomainLists, proxyTarget);

  // A `proxy` rule goes where the catch-all goes: the balancer, else the first
  // proxy; with no proxy at all it is left out (the catch-all is direct).
  const splitRules = xrayDeviceRules(deviceRules, proxyTarget);

  // A-236 step 3: all of it goes into the frame, the operator's xray-json
  // template or the Default (templates.defaults.ts: log, the client SOCKS
  // inbound, direct and block). forRouter (XKeen) drops log and the inbound;
  // the router owns those.
  const { cfg, routing } = openFrame(opts.frame ?? defaultFrame('xray-json'));
  if (opts.forRouter) {
    delete cfg.log;
    delete cfg.inbounds;
  }
  const config = fillXrayFrame(cfg, {
    // The panel's routing (split DNS, custom rules and lists, the preset)
    // only where the frame asks for it.
    dns: routing ? splitDns : null,
    head: proxyOutbounds,
    // TLS-fragment - the freedom dialer the proxy outbounds tunnel through.
    // Only appended when on, so the off path stays byte-identical.
    tail: tlsFragment
      ? [{ tag: fragmentTag, protocol: 'freedom', settings: { fragment: { ...TLS_FRAGMENT_SETTINGS } } }]
      : [],
    // R3-b custom rules first, then R3 custom domain lists, then the preset.
    rules: routing ? [...(opts.customRules ?? []), ...customDomainRules, ...splitRules] : [],
    split: routing && splitRules.length > 0,
    balancers,
    catchAll: balancerActive
      ? { type: 'field', network: 'tcp,udp', balancerTag: 'balancer-auto' }
      : proxyTags.length > 0
        ? { type: 'field', network: 'tcp,udp', outboundTag: proxyTags[0] }
        : bundle === 'balancer'
          // Fail closed: a balancer with no foreign candidate must not leak
          // traffic through direct (Auto policy invariant).
          ? { type: 'field', network: 'tcp,udp', outboundTag: 'block' }
          : { type: 'field', network: 'tcp,udp', outboundTag: 'direct' },
  });
  if (observatory) config.observatory = observatory;
  if (burstObservatory) config.burstObservatory = burstObservatory;
  if (opts.remarks) (config as Record<string, unknown>).remarks = opts.remarks;
  return JSON.stringify(config, null, 2) + '\n';
}

/**
 * The panel's pieces into an xray frame (A-236), the same for the single
 * config and for each element of the array:
 *   - split DNS right after `log` (first when there is no log), unless the
 *     frame has its own `dns`;
 *   - the proxy outbounds before the frame's, the fragment dialer after;
 *   - routing: `domainStrategy` (the frame's, else IPIfNonMatch under a split
 *     preset, else AsIs), the balancers, the frame's other keys, then the rules:
 *     the panel's, the frame's own, the catch-all last.
 */
function fillXrayFrame(
  frame: Frame,
  p: {
    dns: Record<string, unknown> | null;
    head: Record<string, unknown>[];
    tail: Record<string, unknown>[];
    rules: Record<string, unknown>[];
    split: boolean;
    balancers: Record<string, unknown>[] | undefined;
    catchAll: Record<string, unknown>;
  },
): Frame {
  const cfg = p.dns && frame.dns === undefined ? insertAfter(frame, 'log', 'dns', p.dns) : frame;
  cfg.outbounds = [...p.head, ...asArray(cfg.outbounds), ...p.tail];
  const r = asObject(cfg.routing);
  const rest = Object.fromEntries(
    Object.entries(r).filter(([k]) => k !== 'domainStrategy' && k !== 'balancers' && k !== 'rules'),
  );
  const balancers = [...(p.balancers ?? []), ...asArray(r.balancers)];
  cfg.routing = {
    domainStrategy: r.domainStrategy ?? (p.split ? 'IPIfNonMatch' : 'AsIs'),
    ...(balancers.length > 0 ? { balancers } : {}),
    ...rest,
    rules: [...p.rules, ...asArray(r.rules), p.catchAll],
  };
  return cfg;
}

/** A4: the route tag in UUID bytes 7-8; lives with the one expansion rule
 *  (cascade-entries.ts), kept importable from here. */
export { withVlessRouteTag } from '../cascade-entries.js';

// `cascadeExitLabel` lived here until 2026-08-15. It suffixed a label with the
// host remark whenever the host was named, which it did per endpoint, blind to
// whether anything actually collided: labels that needed no differentiator got
// one, and two entries of a pool (a real collision) got the same suffix rule
// applied from two places that could not see each other. Making labels unique
// needs the whole list at once, so it now happens once in
// subscription.service (disambiguateCascadeLabels) and every format inherits it.

/**
 * A1 array format (T1 skeleton + T2 routing + hy2). A top-level JSON array of
 * standalone configs, one per xray OR hysteria endpoint, each with its own
 * `remarks` (server name), SOCKS inbound, outbounds (its proxy + direct + block)
 * and per-config routing. This is what Happ / V2RayTun parse as N separate
 * servers;
 * the single-config buildXrayJson (one config, N outbounds) they read as one
 * server, which is the migration blocker this closes.
 *
 * A4 (route-profiles, exit selection): an xray endpoint whose node is a balancer-
 * cascade entry carries `cascadeExits`. Such an endpoint expands into one config
 * PER exit instead of one: same entry host/transport, UUID bytes 7-8 set to the
 * exit index+1 (the node's `vlessRoute:<i+1> -> cascade-link-out-<i>` rule pins
 * it), remark = exit name. The client picks the exit by picking the server.
 *
 * T2: each config carries the SAME routing surface the single-config builder
 * does (custom rules, custom domain lists, split preset + split DNS, TLS-
 * fragment), but every "proxy" target is THIS config's own proxy rather than a
 * shared first-outbound. buildXrayJson stays untouched, the balancer bundle
 * still needs it.
 */
export function buildXrayJsonArray(
  endpoints: SubscriptionEndpoint[],
  opts: XrayJsonBuildOpts = {},
): string {
  // xray endpoints AND hysteria endpoints, in endpoint order so the array order
  // matches the эталон. hy2 is FIELD-PENDING (see buildHysteriaOutbound). Other
  // protocols are skipped, this is an xray/hy2 surface.
  const supported = endpoints.filter(
    (e) => carriedXray(e) || e.protocol === 'hysteria',
  );
  const deviceRules = presetRules(opts);
  const splitDns = splitDnsFor(opts);
  const tlsFragment = opts.tlsFragment === true;
  const cdl = opts.customDomainLists;
  const frame = opts.frame ?? defaultFrame('xray-json-array');

  // Builds one standalone config. `remark` is the client-facing server label:
  // the node name normally, the exit name for an A4 route-profile expansion.
  const makeConfig = (e: SubscriptionEndpoint, remark: string) => {
    // Per-protocol primary outbound + tag. TLS-fragment is xray-only (it splits
    // the TCP ClientHello; hy2 rides QUIC, nothing to fragment). The tag is the
    // endpoint's own id, so it can collide with neither `fragment` nor a sibling
    // config's tag.
    const isXray = e.protocol === 'xray';
    const tag = endpointTag(e);
    const fragmentTag = 'fragment';
    const applyFragment = tlsFragment && isXray;
    const primary = isXray
      ? buildProxyOutbound(e, applyFragment, fragmentTag, tag)
      : buildHysteriaOutbound(e, tag);

    const fragment: Record<string, unknown>[] = applyFragment
      ? [{ tag: fragmentTag, protocol: 'freedom', settings: { fragment: { ...TLS_FRAGMENT_SETTINGS } } }]
      : [];

    // R3 custom domain lists, this config's own outbound is the only proxy target.
    const customDomainRules = customDomainListRules(cdl, { outboundTag: tag });

    // A `proxy` rule goes to this config's own proxy.
    const splitRules = xrayDeviceRules(deviceRules, { outboundTag: tag });

    // A-236 step 3: each element is the frame (the operator's xray-json-array
    // template or the Default: log, SOCKS inbound, direct and block, the
    // torrent-off rule), with the remark on top, this endpoint's outbound
    // first, and the catch-all through it last. Precedence of the rules
    // mirrors buildXrayJson: custom rules, domain lists, the preset, then the
    // frame's own (the Default's torrent rule).
    const { cfg, routing } = openFrame(frame);
    delete cfg.remarks;
    // A-236 step 6: the host's line under the server name, `meta` beside
    // `remarks` as Happ reads it (happ.su dev-docs/app-management, read 24.10),
    // as text; only on the endpoints the route left it on (the apps that show
    // one). A frame's own `meta` keeps its other keys.
    let meta: Record<string, unknown> | undefined;
    if (e.serverDescription) {
      const own = cfg.meta && typeof cfg.meta === 'object' && !Array.isArray(cfg.meta) ? (cfg.meta as Record<string, unknown>) : {};
      meta = { ...own, serverDescription: e.serverDescription };
      delete cfg.meta;
    }
    return fillXrayFrame(
      { remarks: remark, ...(meta ? { meta } : {}), ...cfg },
      {
        dns: routing ? splitDns : null,
        head: [primary],
        tail: fragment,
        rules: routing ? [...(opts.customRules ?? []), ...customDomainRules, ...splitRules] : [],
        split: routing && splitRules.length > 0,
        balancers: undefined,
        catchAll: { type: 'field', network: 'tcp,udp', outboundTag: tag },
      },
    );
  };

  // A4: an xray endpoint fronting a balancer cascade expands into one config per
  // exit (tag in UUID bytes 7-8), each labelled by its exit. Everything else
  // (hy2, or an xray endpoint with no exits) stays a single config as before.
  // A-262: the routes of a cascade entry come in expanded, one endpoint each,
  // before any format (expandCascadeEntry in generateSubscription).
  const out: Record<string, unknown>[] = supported.map((e) =>
    makeConfig(e, e.routeLabel ?? e.nodeName) as Record<string, unknown>,
  );

  // INCY's JSON array can also carry an AmneziaWG container element next to
  // the Xray configs: each servers[] entry imports as its own AWG profile.
  // Without this, switching INCY from plain to the array format would drop
  // every AmneziaWG location. The .conf is base64url as the client docs say.
  const awg = endpoints.filter(
    (e): e is AmneziawgSubscriptionEndpoint => e.protocol === 'amneziawg',
  );
  if (awg.length > 0) {
    out.push({
      type: 'amneziawg',
      version: 1,
      servers: awg.map((e) => ({
        name: e.nodeName,
        config: Buffer.from(
          buildAmneziawgClientConfig({
            privateKey: e.privateKey,
            allowedIp: e.allowedIp,
            serverPublicKey: e.serverPublicKey,
            host: e.host,
            port: e.port,
            jc: e.jc,
            jmin: e.jmin,
            jmax: e.jmax,
            s1: e.s1,
            s2: e.s2,
            s3: e.s3,
            s4: e.s4,
            h1: e.h1,
            h2: e.h2,
            h3: e.h3,
            h4: e.h4,
            i1: e.i1,
            i2: e.i2,
            i3: e.i3,
            i4: e.i4,
            i5: e.i5,
            ...(e.geometry3 ? { geometry3: e.geometry3 } : {}),
            dns: ['1.1.1.1', '8.8.8.8'],
          }),
        ).toString('base64url'),
      })),
    });
  }
  return JSON.stringify(out, null, 2) + '\n';
}

/**
 * INCY compatibility: its app loads a compact geodata pack (24 geosite
 * categories, 3 geoip codes) and Xray refuses the whole config when a rule
 * names a missing category. Filter every geo matcher in the generated config
 * against that pack, keep valid siblings, and drop rules that lose all their
 * matchers rather than leaving a match-all rule behind.
 */
const INCY_GEOSITE = new Set<string>(INCY_GEODATA.geosite.map((c) => c.toLowerCase()));
const INCY_GEOIP = new Set<string>(INCY_GEODATA.geoip.map((c) => c.toLowerCase()));

export function isIncyMissingGeo(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const v = value.toLowerCase();
  if (v.startsWith('geosite:')) return !INCY_GEOSITE.has(v.slice(8));
  if (v.startsWith('geoip:')) return !INCY_GEOIP.has(v.slice(6));
  return false;
}

// Canonical full-pack names -> INCY compact-pack names (and legacy aliases
// some existing configs still carry directly). Empty = drop the code.
const INCY_GEO_ALIASES: Record<string, readonly string[]> = {
  'geosite:category-public-tracker': ['geosite:torrent'],
  'geosite:trackernetwork': ['geosite:torrent'],
  'geoip:ru': ['geoip:direct'],
};

function incyGeoValues(value: string): string[] {
  const alias = INCY_GEO_ALIASES[value.toLowerCase()];
  const out = (alias ?? [value]).filter((v) => !isIncyMissingGeo(v));
  return out;
}

function cleanGeoInValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    const seen = new Set<string>();
    for (const item of value) {
      if (typeof item === 'string') {
        for (const mapped of incyGeoValues(item)) {
          if (!seen.has(mapped)) { seen.add(mapped); out.push(mapped); }
        }
      } else {
        out.push(cleanGeoInValue(item));
      }
    }
    return out;
  }
  if (typeof value === 'string') {
    const vals = incyGeoValues(value);
    return vals.length === 1 ? vals[0] : value;
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    for (const key of Object.keys(obj)) obj[key] = cleanGeoInValue(obj[key]);
  }
  return value;
}

const MATCHER_KEYS = ['domain', 'ip', 'port', 'source', 'user', 'protocol', 'network', 'attrs', 'inboundTag'] as const;

export function makeXrayJsonIncyCompatible(config: Record<string, unknown>): void {
  cleanGeoInValue(config);
  const routing = config.routing;
  if (routing && typeof routing === 'object' && !Array.isArray(routing)) {
    const routingObj = routing as Record<string, unknown>;
    if (Array.isArray(routingObj.rules)) {
      routingObj.rules = routingObj.rules.filter((raw) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return true;
        const rule = raw as Record<string, unknown>;
        let emptied = false;
        for (const key of MATCHER_KEYS) {
          if (Array.isArray(rule[key]) && rule[key].length === 0) {
            delete rule[key];
            emptied = true;
          }
        }
        if (!emptied) return true;
        return !['field', undefined].includes(rule.type as string | undefined) || MATCHER_KEYS.some((k) => k in rule);
      });
    }
  }
  const dns = config.dns;
  if (dns && typeof dns === 'object' && !Array.isArray(dns)) {
    const servers = (dns as Record<string, unknown>).servers;
    if (Array.isArray(servers)) {
      for (const raw of servers) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const srv = raw as Record<string, unknown>;
        if (Array.isArray(srv.domains) && srv.domains.length === 0) delete srv.domains;
        if (Array.isArray(srv.expectIPs) && srv.expectIPs.length === 0) delete srv.expectIPs;
      }
    }
  }
}
