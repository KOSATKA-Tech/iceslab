/**
 * INCY's bundled geodata manifest, measured from the files the macOS app
 * actually loads (`.../group.llc.itdev.incy/geo_bcf6c8/`):
 *
 *   geosite.dat 68139 bytes  sha256 9be94d259073bbe08a4605cc5dffc95aac2cb3ab3e893eeedeb4ba6d4b7836a4
 *   (upstream RoscomVPN compact pack stripped of IP-check domains in
 *   CATEGORY-RU and WHITELIST by scripts/kosatka-geo-sanitize.py)
 *   geoip.dat   436390 bytes sha256 20d436f31cd67179053a97e8680336e661da2589c52e346e88026bcd36926286
 *
 * It is a sanitized compact pack derived from the RoscomVPN upstream pack,
 * not the full v2fly database: Xray refuses the whole config when a
 * routing/DNS rule names a category absent from these files. IP-detection
 * domains (ipify.org, ifconfig.me, ip.sb, ...) are removed from the direct
 * categories so IP-check services never bypass the tunnel.
 * Keep this manifest and the generator's allowlist in one place so CI can
 * reject any INCY config referencing a category outside it.
 */
export const INCY_GEODATA = {
  geosite: [
    'APPLE', 'CATEGORY-ADS', 'CATEGORY-GEOBLOCK-RU', 'CATEGORY-RU', 'EPICGAMES',
    'ESCAPEFROMTARKOV', 'FACEIT', 'GITHUB', 'GOOGLE-DEEPMIND', 'GOOGLE-PLAY',
    'MICROSOFT', 'ORIGIN', 'PINTEREST', 'PRIVATE', 'PUSH', 'RIOT', 'STEAM',
    'TELEGRAM', 'TORRENT', 'TWITCH', 'TWITCH-ADS', 'WHITELIST', 'WIN-SPY', 'YOUTUBE',
  ],
  geoip: ['DIRECT', 'PRIVATE', 'WHITELIST'],
  files: {
    'geosite.dat': { bytes: 68139, sha256: '9be94d259073bbe08a4605cc5dffc95aac2cb3ab3e893eeedeb4ba6d4b7836a4' },
    'geoip.dat': { bytes: 436390, sha256: '20d436f31cd67179053a97e8680336e661da2589c52e346e88026bcd36926286' },
  },
} as const;
