import { api } from '@/lib/net/client';

export type AbuseStatus = 'new' | 'triaged' | 'investigating' | 'confirmed' | 'rejected' | 'appealed' | 'closed';

export interface AbuseEvent {
  id: string;
  at: string;
  actorKind: string;
  actorLabel: string;
  action: string;
  fromStatus: string | null;
  toStatus: string | null;
  note: string | null;
  metadata: unknown;
}

export interface AbuseReport {
  id: string;
  ref: string;
  category: string;
  severity: string;
  status: AbuseStatus;
  targetType: string;
  targetDisplay: string | null;
  targetUserId: string | null;
  targetUser: { id: string; shortId: string; username: string; status: string; expireAt: string | null; subRevokedAt: string | null } | null;
  reporterContact: string | null;
  summary: string;
  evidenceText: string | null;
  evidenceJson: unknown;
  evidenceFrozenAt: string | null;
  restriction: string;
  restrictionMeta: unknown;
  restrictedAt: string | null;
  liftedAt: string | null;
  appealText: string | null;
  appealedAt: string | null;
  resolution: string | null;
  closedAt: string | null;
  createdAt: string;
  updatedAt: string;
  events?: AbuseEvent[];
}

export interface AbuseListResponse {
  reports: AbuseReport[];
  total: number;
  page: number;
  limit: number;
}

export async function listAbuse(status?: string): Promise<AbuseListResponse> {
  const res = await api.get<AbuseListResponse>('/api/abuse/reports', {
    params: { status: status || undefined, limit: 100 },
  });
  return res.data;
}

export async function getAbuse(id: string): Promise<AbuseReport> {
  const res = await api.get<AbuseReport>(`/api/abuse/reports/${id}`);
  return res.data;
}

export async function actOnAbuse(
  id: string,
  payload: { action: string; note?: string; restriction?: 'disable_user' | 'revoke_subscription'; appealOutcome?: 'upheld' | 'overturned' },
): Promise<AbuseReport> {
  const res = await api.post<AbuseReport>(`/api/abuse/reports/${id}/actions`, payload);
  return res.data;
}
