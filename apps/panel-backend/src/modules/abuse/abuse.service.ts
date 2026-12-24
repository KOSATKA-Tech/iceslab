import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../prisma.js';
import { eventBus } from '../../lib/infra/event-bus.js';
import * as usersService from '../users/users.service.js';
import type {
  AbuseActionInput,
  AbuseRestriction,
  CreateAdminAbuseReportInput,
  CreatePublicAbuseReportInput,
  ListAbuseReportsQuery,
  PublicAbuseAppealInput,
} from './abuse.schemas.js';

export class AbuseError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AbuseError';
  }
}

export interface AbuseActor {
  kind: 'reporter' | 'admin' | 'api_token' | 'system';
  label: string;
}

const DAY_MS = 86_400_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const REF_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateRef(now = new Date()): string {
  const bytes = randomBytes(8);
  let suffix = '';
  for (const b of bytes) suffix += REF_ALPHABET[b % REF_ALPHABET.length];
  return `K-${now.getUTCFullYear()}-${suffix}`;
}

function hashAccessToken(token: string): string {
  return sha256(`abuse-appeal:${token}`);
}

function safeString(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

/** Normalises the target and resolves it to a panel user where possible.
 *  Full subscription tokens are never kept in the report row — only their
 *  SHA-256 hash and, once matched, the internal user id. */
async function resolveTarget(
  targetType: CreatePublicAbuseReportInput['targetType'],
  rawValue: string,
): Promise<{
  targetDisplay: string | null;
  targetHash: string;
  targetUserId: string | null;
  targetTelegramId: bigint | null;
}> {
  const value = rawValue.trim();
  const targetHash = sha256(value);
  if (targetType === 'subscription_token') {
    const user = await prisma.user.findUnique({
      where: { subscriptionToken: value },
      select: { id: true, username: true, shortId: true, telegramId: true },
    });
    return {
      targetDisplay: user ? `sub:${user.username} (${user.shortId})` : `subscription_token sha256:${targetHash.slice(0, 12)}`,
      targetHash,
      targetUserId: user?.id ?? null,
      targetTelegramId: user?.telegramId ?? null,
    };
  }
  if (targetType === 'telegram_id') {
    const tg = /^\d{3,20}$/.test(value) ? BigInt(value) : null;
    const user = tg ? await prisma.user.findFirst({ where: { telegramId: tg }, select: { id: true, username: true, shortId: true, telegramId: true } }) : null;
    return {
      targetDisplay: user ? `telegram:${value} (${user.username}/${user.shortId})` : `telegram_id:${value}`.slice(0, 255),
      targetHash,
      targetUserId: user?.id ?? null,
      targetTelegramId: tg,
    };
  }
  if (targetType === 'panel_user_id') {
    const user = UUID_RE.test(value)
      ? await prisma.user.findUnique({ where: { id: value }, select: { id: true, username: true, shortId: true, telegramId: true } })
      : null;
    return {
      targetDisplay: user ? `panel_user:${user.username} (${user.shortId})` : `panel_user_id sha256:${targetHash.slice(0, 12)}`,
      targetHash,
      targetUserId: user?.id ?? null,
      targetTelegramId: user?.telegramId ?? null,
    };
  }
  return { targetDisplay: value.slice(0, 255), targetHash, targetUserId: null, targetTelegramId: null };
}

async function uniqueRef(): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const ref = generateRef();
    if (!(await prisma.abuseReport.findUnique({ where: { ref }, select: { id: true } }))) return ref;
  }
  throw new AbuseError(503, 'REF_GENERATION_FAILED', 'Could not allocate a report reference');
}

export async function createReport(
  input: CreatePublicAbuseReportInput,
  opts: { actor?: AbuseActor; severity?: CreateAdminAbuseReportInput['severity']; contact?: string } = {},
): Promise<{ ref: string; accessToken: string }> {
  const target = await resolveTarget(input.targetType, input.targetValue);
  const accessToken = randomBytes(24).toString('base64url');
  const ref = await uniqueRef();
  const actor = opts.actor ?? { kind: 'reporter', label: 'public intake' };
  const report = await prisma.$transaction(async (tx) => {
    const created = await tx.abuseReport.create({
      data: {
        ref,
        category: input.category,
        severity: opts.severity ?? 'normal',
        status: 'new',
        targetType: input.targetType,
        targetDisplay: target.targetDisplay,
        targetHash: target.targetHash,
        targetUserId: target.targetUserId,
        targetTelegramId: target.targetTelegramId,
        reporterContact: opts.contact ?? input.reporterContact ?? null,
        summary: input.summary,
        evidenceText: input.evidenceText ?? null,
        accessTokenHash: hashAccessToken(accessToken),
      },
      select: { id: true, status: true },
    });
    await tx.abuseEvent.create({
      data: {
        reportId: created.id,
        actorKind: actor.kind,
        actorLabel: actor.label,
        action: 'created',
        toStatus: 'new',
      },
    });
    return created;
  });
  void report;
  return { ref, accessToken };
}

export async function submitAppeal(input: PublicAbuseAppealInput): Promise<void> {
  const report = await prisma.abuseReport.findUnique({ where: { ref: input.ref } });
  if (!report) throw new AbuseError(404, 'NOT_FOUND', 'Report not found');
  const expected = Buffer.from(report.accessTokenHash, 'hex');
  const actual = Buffer.from(hashAccessToken(input.accessToken), 'hex');
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    throw new AbuseError(404, 'NOT_FOUND', 'Report not found');
  }
  if (report.status === 'appealed') throw new AbuseError(409, 'APPEAL_PENDING', 'Appeal is already pending review');
  if (report.appealedAt) throw new AbuseError(409, 'APPEAL_ALREADY_USED', 'An appeal was already submitted for this report');
  if (!['confirmed', 'rejected', 'closed'].includes(report.status)) {
    throw new AbuseError(409, 'NOT_READY', 'A decision has not been made yet');
  }
  await prisma.$transaction(async (tx) => {
    await tx.abuseReport.update({
      where: { id: report.id },
      data: { status: 'appealed', appealText: input.statement, appealedAt: new Date() },
    });
    await tx.abuseEvent.create({
      data: {
        reportId: report.id,
        actorKind: 'reporter',
        actorLabel: 'reporter via appeal form',
        action: 'appeal_received',
        fromStatus: report.status,
        toStatus: 'appealed',
      },
    });
  });
}

type ReportRow = Prisma.AbuseReportGetPayload<{ include: { targetUser: { select: { id: true; shortId: true; username: true; status: true; expireAt: true; subRevokedAt: true } } } }>;
type EventRow = Prisma.AbuseEventGetPayload<object>;

function mapTargetUser(u: ReportRow['targetUser']) {
  if (!u) return null;
  return {
    id: u.id,
    shortId: u.shortId,
    username: u.username,
    status: u.status,
    expireAt: u.expireAt?.toISOString() ?? null,
    subRevokedAt: u.subRevokedAt?.toISOString() ?? null,
  };
}

function mapEvent(e: EventRow) {
  return {
    id: e.id.toString(),
    at: e.at.toISOString(),
    actorKind: e.actorKind,
    actorLabel: e.actorLabel,
    action: e.action,
    fromStatus: e.fromStatus,
    toStatus: e.toStatus,
    note: e.note,
    metadata: e.metadata,
  };
}

export function mapReport(r: ReportRow, events?: EventRow[]) {
  return {
    id: r.id,
    ref: r.ref,
    category: r.category,
    severity: r.severity,
    status: r.status,
    targetType: r.targetType,
    targetDisplay: r.targetDisplay,
    targetHash: r.targetHash,
    targetUserId: r.targetUserId,
    targetTelegramId: r.targetTelegramId?.toString() ?? null,
    targetUser: mapTargetUser(r.targetUser),
    reporterContact: r.reporterContact,
    summary: r.summary,
    evidenceText: r.evidenceText,
    evidenceJson: r.evidenceJson,
    evidenceFrozenAt: r.evidenceFrozenAt?.toISOString() ?? null,
    restriction: r.restriction,
    restrictionMeta: r.restrictionMeta,
    restrictedAt: r.restrictedAt?.toISOString() ?? null,
    liftedAt: r.liftedAt?.toISOString() ?? null,
    appealText: r.appealText,
    appealedAt: r.appealedAt?.toISOString() ?? null,
    resolution: r.resolution,
    closedAt: r.closedAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
    ...(events ? { events: events.map(mapEvent) } : {}),
  };
}

export async function listReports(query: ListAbuseReportsQuery) {
  const where: Prisma.AbuseReportWhereInput = {
    ...(query.status ? { status: query.status } : {}),
    ...(query.category ? { category: query.category } : {}),
    ...(query.search
      ? {
          OR: [
            { ref: { contains: query.search, mode: 'insensitive' } },
            { targetDisplay: { contains: query.search, mode: 'insensitive' } },
            { summary: { contains: query.search, mode: 'insensitive' } },
          ],
        }
      : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.abuseReport.count({ where }),
    prisma.abuseReport.findMany({
      where,
      include: { targetUser: { select: { id: true, shortId: true, username: true, status: true, expireAt: true, subRevokedAt: true } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (query.page - 1) * query.limit,
      take: query.limit,
    }),
  ]);
  return { reports: rows.map((r) => mapReport(r)), total, page: query.page, limit: query.limit };
}

export async function getReport(id: string) {
  const report = await prisma.abuseReport.findUnique({
    where: { id },
    include: {
      targetUser: { select: { id: true, shortId: true, username: true, status: true, expireAt: true, subRevokedAt: true } },
      events: { orderBy: { at: 'asc' } },
    },
  });
  if (!report) throw new AbuseError(404, 'NOT_FOUND', 'Report not found');
  return mapReport(report, report.events);
}

async function addEvent(
  tx: Prisma.TransactionClient,
  reportId: string,
  actor: AbuseActor,
  action: string,
  fromStatus: string | null,
  toStatus: string | null,
  note?: string | null,
  metadata?: Prisma.InputJsonValue,
): Promise<void> {
  await tx.abuseEvent.create({
    data: {
      reportId,
      actorKind: actor.kind,
      actorLabel: actor.label.slice(0, 128),
      action,
      fromStatus,
      toStatus,
      note: note ?? null,
      ...(metadata !== undefined ? { metadata } : {}),
    },
  });
}

async function applyRestriction(
  reportId: string,
  targetUserId: string,
  restriction: 'disable_user' | 'revoke_subscription',
  actor: AbuseActor,
  note?: string,
): Promise<void> {
  const user = await prisma.user.findFirst({ where: { id: targetUserId, deletedAt: null }, select: { id: true, status: true, subRevokedAt: true } });
  if (!user) throw new AbuseError(409, 'TARGET_USER_NOT_FOUND', 'Target panel user not found');
  const meta: Prisma.InputJsonObject = { mode: restriction, previousStatus: user.status, previousSubRevokedAt: user.subRevokedAt?.toISOString() ?? null };
  if (restriction === 'disable_user') {
    if (user.status !== 'disabled') await usersService.updateUser(targetUserId, { status: 'disabled' });
  } else {
    await usersService.revokeSubscription(targetUserId);
  }
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    await tx.abuseReport.update({
      where: { id: reportId },
      data: { restriction, restrictionMeta: meta, restrictedAt: now, liftedAt: null },
    });
    await addEvent(tx, reportId, actor, 'restriction_applied', null, null, note ?? null, meta);
  });
}

async function liftRestriction(report: Awaited<ReturnType<typeof prisma.abuseReport.findUnique>>, actor: AbuseActor, note?: string): Promise<void> {
  if (!report) throw new AbuseError(404, 'NOT_FOUND', 'Report not found');
  if (report.restriction === 'none') throw new AbuseError(409, 'NO_RESTRICTION', 'No active restriction to lift');
  const mode = report.restriction as AbuseRestriction;
  const meta = (report.restrictionMeta ?? {}) as { previousStatus?: string; previousSubRevokedAt?: string | null };
  if (report.targetUserId) {
    if (mode === 'disable_user') {
      // Only restore a user that was active before the abuse hold. An expired
      // or quota-limited account stays where the facts put it.
      if (meta.previousStatus === 'active') {
        await usersService.updateUser(report.targetUserId, { status: 'active' }).catch(() => undefined);
      }
    } else if (mode === 'revoke_subscription') {
      const prev = meta.previousSubRevokedAt ? new Date(meta.previousSubRevokedAt) : null;
      await prisma.user.update({ where: { id: report.targetUserId }, data: { subRevokedAt: prev } }).then(
        () => eventBus.emit('user.updated', { userId: report.targetUserId!, changes: ['subRevokedAt'] }),
        () => undefined,
      );
    }
  }
  const now = new Date();
  const actorMeta: Prisma.InputJsonObject = { mode };
  await prisma.$transaction(async (tx) => {
    await tx.abuseReport.update({ where: { id: report.id }, data: { restriction: 'none', liftedAt: now } });
    await addEvent(tx, report.id, actor, 'restriction_lifted', null, null, note ?? null, actorMeta);
  });
}

function requireStatus(status: string, allowed: readonly string[], action: string): void {
  if (!allowed.includes(status)) {
    throw new AbuseError(409, 'INVALID_TRANSITION', `Cannot ${action} a report in status ${status}`);
  }
}

async function freezeEvidence(reportId: string, targetUserId: string | null, actor: AbuseActor): Promise<void> {
  if (!targetUserId) throw new AbuseError(409, 'NO_TARGET_USER', 'Report is not linked to a panel user');
  const since90 = new Date(Date.now() - 90 * DAY_MS);
  const user = await prisma.user.findUnique({
    where: { id: targetUserId },
    select: {
      id: true,
      shortId: true,
      username: true,
      status: true,
      expireAt: true,
      subRevokedAt: true,
      createdAt: true,
      updatedAt: true,
      traffic: { select: { usedTrafficBytes: true, lifetimeTrafficBytes: true, onlineAt: true, firstConnectedAt: true } },
      subscriptionRequests: {
        where: { requestedAt: { gte: since90 } },
        orderBy: { requestedAt: 'desc' },
        take: 50,
        select: { requestedAt: true, requestIp: true, userAgent: true },
      },
      hwidDevices: {
        where: { lastSeenAt: { gte: since90 } },
        orderBy: { lastSeenAt: 'desc' },
        take: 20,
        select: { hwid: true, firstSeenAt: true, lastSeenAt: true },
      },
      events: { orderBy: { createdAt: 'desc' }, take: 20, select: { eventType: true, createdAt: true, reason: true } },
      nodeUsageHistory: {
        where: { date: { gte: new Date(Date.now() - 7 * DAY_MS) } },
        orderBy: { date: 'desc' },
        select: { date: true, bytesIn: true, bytesOut: true },
      },
    },
  });
  if (!user) throw new AbuseError(409, 'NO_TARGET_USER', 'Target panel user no longer exists');
  const snapshot = {
    frozenAt: new Date().toISOString(),
    note: 'Operational metadata only; no traffic content. Device identifiers are hashed.',
    user: {
      id: user.id,
      shortId: user.shortId,
      username: user.username,
      status: user.status,
      expireAt: user.expireAt?.toISOString() ?? null,
      subRevokedAt: user.subRevokedAt?.toISOString() ?? null,
      createdAt: user.createdAt.toISOString(),
      updatedAt: user.updatedAt.toISOString(),
    },
    traffic: user.traffic
      ? {
          usedTrafficBytes: user.traffic.usedTrafficBytes.toString(),
          lifetimeTrafficBytes: user.traffic.lifetimeTrafficBytes.toString(),
          onlineAt: user.traffic.onlineAt?.toISOString() ?? null,
          firstConnectedAt: user.traffic.firstConnectedAt?.toISOString() ?? null,
        }
      : null,
    subscriptionRequests: user.subscriptionRequests.map((r) => ({
      requestedAt: r.requestedAt.toISOString(),
      requestIp: r.requestIp,
      userAgent: safeString(r.userAgent, 300),
    })),
    devices: user.hwidDevices.map((d) => ({
      hwidHash: sha256(d.hwid).slice(0, 24),
      firstSeenAt: d.firstSeenAt.toISOString(),
      lastSeenAt: d.lastSeenAt.toISOString(),
    })),
    subscriptionEvents: user.events.map((e) => ({ eventType: e.eventType, createdAt: e.createdAt.toISOString(), reason: safeString(e.reason, 200) })),
    usage: user.nodeUsageHistory.map((u) => ({ date: u.date.toISOString().slice(0, 10), bytesIn: u.bytesIn.toString(), bytesOut: u.bytesOut.toString() })),
  };
  const frozenAt = new Date();
  await prisma.$transaction(async (tx) => {
    await tx.abuseReport.update({
      where: { id: reportId },
      data: { evidenceJson: snapshot, evidenceFrozenAt: frozenAt },
    });
    await addEvent(tx, reportId, actor, 'evidence_frozen', null, null, null, {
      requests: snapshot.subscriptionRequests.length,
      devices: snapshot.devices.length,
      usageDays: snapshot.usage.length,
    });
  });
}

export async function actOnReport(id: string, input: AbuseActionInput, actor: AbuseActor) {
  const report = await prisma.abuseReport.findUnique({ where: { id } });
  if (!report) throw new AbuseError(404, 'NOT_FOUND', 'Report not found');
  const from = report.status;
  const note = input.note ?? null;


  switch (input.action) {
    case 'triage': {
      requireStatus(from, ['new', 'triaged'], 'triage');
      await prisma.$transaction(async (tx) => {
        await tx.abuseReport.update({ where: { id }, data: { status: 'triaged' } });
        await addEvent(tx, id, actor, 'triaged', from, 'triaged', note);
      });
      break;
    }
    case 'investigate': {
      requireStatus(from, ['new', 'triaged', 'investigating', 'appealed'], 'investigate');
      await prisma.$transaction(async (tx) => {
        await tx.abuseReport.update({ where: { id }, data: { status: 'investigating' } });
        await addEvent(tx, id, actor, 'investigating', from, 'investigating', note);
      });
      break;
    }
    case 'confirm': {
      requireStatus(from, ['new', 'triaged', 'investigating', 'appealed'], 'confirm');
      await prisma.$transaction(async (tx) => {
        await tx.abuseReport.update({ where: { id }, data: { status: 'confirmed', closedAt: null } });
        await addEvent(tx, id, actor, 'confirmed', from, 'confirmed', note);
      });
      break;
    }
    case 'reject': {
      requireStatus(from, ['new', 'triaged', 'investigating', 'appealed'], 'reject');
      if (report.restriction !== 'none') throw new AbuseError(409, 'LIFT_RESTRICTION_FIRST', 'Lift the active restriction before rejecting');
      const now = new Date();
      await prisma.$transaction(async (tx) => {
        await tx.abuseReport.update({ where: { id }, data: { status: 'rejected', closedAt: now, resolution: note ?? 'rejected' } });
        await addEvent(tx, id, actor, 'rejected', from, 'rejected', note);
      });
      break;
    }
    case 'close': {
      requireStatus(from, ['confirmed', 'rejected', 'investigating', 'triaged'], 'close');
      if (report.restriction !== 'none') throw new AbuseError(409, 'LIFT_RESTRICTION_FIRST', 'Lift the active restriction before closing');
      const now = new Date();
      await prisma.$transaction(async (tx) => {
        await tx.abuseReport.update({ where: { id }, data: { status: 'closed', closedAt: now, resolution: note ?? report.resolution } });
        await addEvent(tx, id, actor, 'closed', from, 'closed', note);
      });
      break;
    }
    case 'add_note': {
      await prisma.$transaction(async (tx) => {
        await addEvent(tx, id, actor, 'note', from, from, note);
      });
      break;
    }
    case 'freeze_evidence': {
      await freezeEvidence(id, report.targetUserId, actor);
      break;
    }
    case 'apply_restriction': {
      if (report.restriction !== 'none') throw new AbuseError(409, 'RESTRICTION_ALREADY_ACTIVE', 'A restriction is already active');
      if (from !== 'confirmed') throw new AbuseError(409, 'NOT_CONFIRMED', 'Confirm the report before restricting access');
      if (!report.targetUserId) throw new AbuseError(409, 'NO_TARGET_USER', 'Report is not linked to a panel user');
      if (!input.restriction) throw new AbuseError(400, 'BAD_REQUEST', 'restriction is required');
      await applyRestriction(id, report.targetUserId, input.restriction, actor, note ?? undefined);
      break;
    }
    case 'lift_restriction': {
      await liftRestriction(report, actor, note ?? undefined);
      break;
    }
    case 'resolve_appeal': {
      if (from !== 'appealed') throw new AbuseError(409, 'NO_APPEAL', 'Report has no pending appeal');
      if (!input.appealOutcome) throw new AbuseError(400, 'BAD_REQUEST', 'appealOutcome is required');
      if (input.appealOutcome === 'overturned') {
        if (report.restriction !== 'none') await liftRestriction(report, actor, note ?? undefined);
        const now = new Date();
        await prisma.$transaction(async (tx) => {
          await tx.abuseReport.update({ where: { id }, data: { status: 'closed', closedAt: now, resolution: `appeal_overturned${note ? `: ${note}` : ''}` } });
          await addEvent(tx, id, actor, 'appeal_resolved', from, 'closed', note, { outcome: 'overturned' });
        });
      } else {
        await prisma.$transaction(async (tx) => {
          await tx.abuseReport.update({ where: { id }, data: { status: 'confirmed', resolution: `appeal_upheld${note ? `: ${note}` : ''}` } });
          await addEvent(tx, id, actor, 'appeal_resolved', from, 'confirmed', note, { outcome: 'upheld' });
        });
      }
      break;
    }
    default:
      throw new AbuseError(400, 'BAD_ACTION', 'Unknown action');
  }
  return getReport(id);
}
