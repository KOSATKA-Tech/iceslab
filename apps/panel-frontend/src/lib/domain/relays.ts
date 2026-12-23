import { api } from '@/lib/net/client';

export type RelayTransport = 'tcp' | 'udp';

export interface RelayRoute {
  id: string;
  name: string;
  entryNodeId: string;
  entryNodeName: string;
  entryHost: string;
  targetNodeId: string;
  targetNodeName: string;
  targetNodeHost: string;
  transport: RelayTransport;
  listenPort: number;
  targetHost: string | null;
  targetHostEffective: string;
  targetPort: number;
  priority: number;
  enabled: boolean;
  advertiseDirect: boolean;
  entryStatus: string;
  targetStatus: string;
  targetCountryCode: string | null;
}

export interface RelayRouteInput {
  name: string;
  entryNodeId: string;
  targetNodeId: string;
  transport: RelayTransport;
  listenPort: number;
  targetHost?: string | null;
  targetPort: number;
  priority: number;
  enabled: boolean;
  advertiseDirect: boolean;
}

export async function listRelays(): Promise<RelayRoute[]> {
  const { data } = await api.get<{ relays: RelayRoute[] }>('/api/relays');
  return data.relays;
}

export async function createRelay(input: RelayRouteInput): Promise<RelayRoute> {
  const { data } = await api.post<RelayRoute>('/api/relays', input);
  return data;
}

export async function updateRelay(id: string, input: Partial<RelayRouteInput>): Promise<RelayRoute> {
  const { data } = await api.patch<RelayRoute>(`/api/relays/${id}`, input);
  return data;
}

export async function deleteRelay(id: string): Promise<void> {
  await api.delete(`/api/relays/${id}`);
}
