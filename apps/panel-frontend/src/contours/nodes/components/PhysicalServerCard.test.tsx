// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ReactNode } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import i18next from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { MemoryRouter } from 'react-router-dom';
import ru from '@/i18n/locales/ru';
import { PhysicalServerCard } from '@/contours/nodes/components/PhysicalServerCard';
import type { PhysicalNodeCardData } from '@/contours/nodes/components/physicalServerCardModel';
import type { Node } from '@/lib/domain/nodes';

const i18n = i18next.createInstance();
beforeAll(async () => {
  await i18n.use(initReactI18next).init({ lng: 'ru', resources: { ru: { translation: ru } }, interpolation: { escapeValue: false } });
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, onchange: null, addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
});
afterEach(cleanup);
const wrap = (node: ReactNode) => render(<I18nextProvider i18n={i18n}><MantineProvider><MemoryRouter>{node}</MemoryRouter></MantineProvider></I18nextProvider>);

const node = {
  id: 'n1', name: 'Frankfurt', address: 'exit7.kosatka.tech:1337', publicIp: '132.243.160.174',
  protocol: 'xray', countryCode: 'DE', status: 'online', lastStatusChange: null, lastStatusMessage: null,
  coreRestarts: null, coreVersion: '26.3.27', consumptionMultiplier: 1, regionId: null, maxUsers: null,
  domain: null, warpEnabled: false, singboxEngine: false, intendedEngines: ['xray'], policyId: null,
  cores: { observedAt: '2026-12-27T10:00:00Z', cores: [{ name: 'xray', engine: 'xray', installed: true, provisioned: true, rendersPolicy: true }] },
  createdAt: '2026-12-24T00:00:00Z', updatedAt: '2026-12-24T00:00:00Z',
} as unknown as Node;
const item: PhysicalNodeCardData = {
  node,
  overview: { inboundCount: 2, todayBytes: 1024 },
  services: [{ name: 'xray', installed: true, provisioned: true }],
  clientState: 'ok',
  relayCount: 3, relayEntryCount: 2, relayTargetCount: 1,
  cascadeLabel: null, policyReach: null,
};

describe('PhysicalServerCard', () => {
  it('shows server metrics once and both statuses per logical node', () => {
    wrap(<PhysicalServerCard label="Frankfurt" countryCode="DE" address="exit7.kosatka.tech:1337" publicIp="132.243.160.174" items={[item]} metrics={{ cpu: { usagePercent: 12, loadAvg1: 0.2, loadAvg5: 0.2, loadAvg15: 0.1, cores: 2 }, memory: { totalBytes: 1e9, availableBytes: 5e8, usedBytes: 5e8, usedPercent: 50 }, disk: { path: '/', totalBytes: 1e10, usedBytes: 3e9, usedPercent: 30 }, uptimeSeconds: 10, collectedAt: '2026-12-27T10:00:00Z' }} cpuStealPercent={37.5} totalBindings={2} totalRelays={3} totalTodayBytes={1024} formatBytes={(n) => `${n} B`} onEdit={() => {}} onDelete={() => {}} onRefreshBootstrap={() => {}} />);
    expect(screen.getAllByText(/Frankfurt/).length).toBeGreaterThan(0);
    expect(screen.getByText(/37\.5%/)).toBeTruthy();
    expect(screen.getByText(/Агент: онлайн/)).toBeTruthy();
    expect(screen.getByText(/Клиенты: сервисы работают/)).toBeTruthy();
  });
});
