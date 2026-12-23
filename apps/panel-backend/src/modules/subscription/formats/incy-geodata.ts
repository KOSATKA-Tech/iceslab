/**
 * INCY's bundled geodata manifest, measured from the files the macOS app
 * actually loads (`.../group.llc.itdev.incy/geo_bcf6c8/`):
 *
 *   geosite.dat 68403 bytes  sha256 e0677a9d8e8cda8190490edcb5045f23734cc27cba7de229d83bea7aa0fe429f
 *   geoip.dat   436390 bytes sha256 20d436f31cd67179053a97e8680336e661da2589c52e346e88026bcd36926286
 *
 * It is a compact pack, not the full v2fly database: Xray refuses the whole
 * config when a routing/DNS rule names a category absent from these files.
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
    'geosite.dat': { bytes: 68403, sha256: 'e0677a9d8e8cda8190490edcb5045f23734cc27cba7de229d83bea7aa0fe429f' },
    'geoip.dat': { bytes: 436390, sha256: '20d436f31cd67179053a97e8680336e661da2589c52e346e88026bcd36926286' },
  },
} as const;
