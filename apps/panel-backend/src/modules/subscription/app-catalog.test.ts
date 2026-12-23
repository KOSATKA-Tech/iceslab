import { describe, expect, it } from 'vitest';
import { APP_CATALOG, publicAppCatalog } from './app-catalog.js';

describe('public app catalog', () => {
  it('keeps mobile priority INCY, Happ, V2Box and never claims unverified AWG for those apps', () => {
    const mobile = APP_CATALOG.filter((a) => a.mobileRecommended).sort((a, b) => a.priority - b.priority);
    expect(mobile.map((a) => a.id)).toEqual(['incy', 'happ', 'v2box']);
    expect(APP_CATALOG.find((a) => a.id === 'incy')?.protocols.awg3).toBe(true);
    expect(APP_CATALOG.find((a) => a.id === 'happ')?.protocols.awg3).toBe(false);
    expect(APP_CATALOG.find((a) => a.id === 'v2box')?.protocols.awg3).toBe(false);
  });
  it('is localized for every shipped bot language and exposes only http(s) URLs', () => {
    for (const app of APP_CATALOG) {
      for (const lang of ['ru', 'en', 'de', 'es', 'fr', 'zh']) expect(app.steps[lang as keyof typeof app.steps].length).toBeGreaterThanOrEqual(4);
      for (const url of Object.values(app.links)) expect(url).toMatch(/^https:\/\//);
    }
    expect(publicAppCatalog().apps).toHaveLength(3);
  });
});
