import { ONLINE_WINDOW_MS, type HostMetricsResponse } from '@iceslab/shared';
import { prisma } from '../../prisma.js';
import { redis } from '../../lib/infra/redis.js';
import { collectSystemMetrics, type SystemMetrics } from './system-metrics.js';
import { readCachedNodeMetrics } from '../nodes/nodes.cron.js';
import { config } from '../../config.js';
import { physicalHostLabel, physicalServerKey } from './physical-server.js';

// Dashboard overview is hit by every admin's browser every 10s. The aggregates
// (groupBy on NodeUsageHistory + UserTraffic counts) cost a few hundred ms
// each tick; cache the assembled DTO for 8s so 5 admins refreshing in unison
// pay only one round of SQL.
//
// TTL is deliberately >= the frontend poll cadence (DashboardPage 10s,
// AppLayout 30s). At 8s the cache expired before almost every poll, so the
// expensive ~20-query recompute (userMetrics + 7×traffic + nodes + protocols
// + topUsers + events + host sample) ran every ~10s and pegged 1-vCPU hosts
// to a visible burst. At 30s the recompute runs at most twice a minute no
// matter how many tabs poll; clients in between get warm cache. Staleness
// bound (30s) is fine for an operator dashboard, node status has its own
// 30s cron and traffic counters are cumulative.
const OVERVIEW_CACHE_KEY = 'dashboard:overview:v1';
const OVERVIEW_CACHE_TTL_SECONDS = 30;

const TOP_USERS_LIMIT = 5;
const RECENT_EVENTS_LIMIT = 10;

export interface DashboardOverview {
  users: {
    total: number;
    byStatus: Record<string, number>;
    onlineNow: number;
    onlineToday: number;
    onlineThisWeek: number;
    neverOnline: number;
  };
  traffic: {
    todayBytes: number;
    yesterdayBytes: number;
    calendarMonthBytes: number;
    currentYearBytes: number;
    // K1: prior calendar periods so the UI can render "vs previous" deltas.
    lastCalendarMonthBytes: number;
    lastYearBytes: number;
    // Cumulative per-user counters (never reset by quota resets). Daily history
    // starts at historyFrom; earlier calendar periods are honestly partial.
    allTimeBytes: number;
    historyFrom: string | null;
    todayHourly: { hour: string; bytes: number }[];
  };
  system: {
    onlineNodeCount: number;
    totalNodeCount: number;
    /** Physical VPS count: several logical nodes (xray/xhttp/awg) share one box. */
    totalPhysicalServerCount: number;
    onlinePhysicalServerCount: number;
  };
  // Wave-14 #18: sidebar inventory counts so AppLayout doesn't fire 4 separate
  // count queries (listUsers/listProfiles/listSquads/listNodes, each pulling
  // full row payloads only to read .length on the client) on every page load.
  // Computed cheap (4 × `prisma.X.count`) and ride the same Redis cache the
  // rest of the overview does.
  inventory: {
    profileCount: number;
    squadCount: number;
    hostCount: number;
  };
  host: SystemMetrics;
  nodes: {
    id: string;
    name: string;
    address: string;
    protocol: string;
    status: string;
    countryCode: string | null;
    lastStatusChange: string | null;
    inboundCount: number;
    todayBytes: number;
    /** Latest /metrics snapshot pulled from this node, or null if cache cold
     *  / TTL'd / node unreachable. Cache TTL is 60s, poll cadence is 15s. */
    metrics: HostMetricsResponse | null;
  }[];
  byProtocol: {
    protocol: string;
    inboundCount: number;
    enabledUserCount: number;
  }[];
  topUsersToday: {
    id: string;
    username: string;
    bytes: number;
  }[];
  recentEvents: {
    id: string;
    eventType: string;
    userId: string;
    username: string | null;
    createdAt: string;
  }[];
}

function startOfToday(): Date {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

function startOfYesterday(): Date {
  const d = startOfToday();
  d.setUTCDate(d.getUTCDate() - 1);
  return d;
}

function startOfWeek(): Date {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - 7);
  return d;
}

function startOfCalendarMonth(): Date {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}

function startOfLastCalendarMonth(): Date {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1));
}

function startOfLastYear(): Date {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear() - 1, 0, 1));
}

function startOfYear(): Date {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
}

async function sumNodeUsageSince(since: Date, until?: Date): Promise<number> {
  const where: { hour: { gte: Date; lt?: Date } } = { hour: { gte: since } };
  if (until) where.hour.lt = until;
  const agg = await prisma.nodeUsageHistory.aggregate({
    where,
    _sum: { downloadBytes: true, uploadBytes: true },
  });
  const dl = agg._sum.downloadBytes ? Number(agg._sum.downloadBytes) : 0;
  const ul = agg._sum.uploadBytes ? Number(agg._sum.uploadBytes) : 0;
  return dl + ul;
}

async function todayHourly(): Promise<{ hour: string; bytes: number }[]> {
  const since = startOfToday();
  const rows = await prisma.nodeUsageHistory.groupBy({
    by: ['hour'],
    where: { hour: { gte: since } },
    _sum: { downloadBytes: true, uploadBytes: true },
    orderBy: { hour: 'asc' },
  });
  return rows.map((r) => ({
    hour: r.hour.toISOString(),
    bytes:
      (r._sum.downloadBytes ? Number(r._sum.downloadBytes) : 0) +
      (r._sum.uploadBytes ? Number(r._sum.uploadBytes) : 0),
  }));
}

async function userMetrics(): Promise<DashboardOverview['users']> {
  const now = new Date();
  // Shared with the user list: the roster used to glow for five minutes while
  // this counted three, so the same user was online in one place and not in
  // the other on the same screen.
  const onlineCutoff = new Date(now.getTime() - ONLINE_WINDOW_MS);
  const todayCutoff = startOfToday();
  const weekCutoff = startOfWeek();

  const [statusGroups, onlineNow, onlineToday, onlineThisWeek, neverOnline, total] =
    await Promise.all([
      prisma.user.groupBy({
        by: ['status'],
        where: { deletedAt: null },
        _count: { _all: true },
      }),
      prisma.userTraffic.count({
        where: { user: { deletedAt: null }, onlineAt: { gte: onlineCutoff } },
      }),
      prisma.userTraffic.count({
        where: { user: { deletedAt: null }, onlineAt: { gte: todayCutoff } },
      }),
      prisma.userTraffic.count({
        where: { user: { deletedAt: null }, onlineAt: { gte: weekCutoff } },
      }),
      prisma.userTraffic.count({
        where: { user: { deletedAt: null }, onlineAt: null },
      }),
      prisma.user.count({ where: { deletedAt: null } }),
    ]);

  const byStatus: Record<string, number> = {};
  for (const g of statusGroups) {
    byStatus[g.status] = g._count._all;
  }

  return {
    total,
    byStatus,
    onlineNow,
    onlineToday,
    onlineThisWeek,
    neverOnline,
  };
}

async function trafficMetrics(): Promise<DashboardOverview['traffic']> {
  const today = startOfToday();
  const yesterday = startOfYesterday();
  const calMonth = startOfCalendarMonth();
  const year = startOfYear();
  const [
    todayBytes,
    yesterdayBytes,
    calendarMonthBytes,
    currentYearBytes,
    lastCalendarMonthBytes,
    lastYearBytes,
    allTimeAgg,
    firstUsage,
    hourly,
  ] = await Promise.all([
    sumNodeUsageSince(today),
    sumNodeUsageSince(yesterday, today),
    sumNodeUsageSince(calMonth),
    sumNodeUsageSince(year),
    sumNodeUsageSince(startOfLastCalendarMonth(), calMonth),
    sumNodeUsageSince(startOfLastYear(), year),
    prisma.userTraffic.aggregate({
      where: { user: { deletedAt: null } },
      _sum: { lifetimeTrafficBytes: true },
    }),
    prisma.nodeUsageHistory.findFirst({ orderBy: { hour: 'asc' }, select: { hour: true } }),
    todayHourly(),
  ]);

  return {
    todayBytes,
    yesterdayBytes,
    calendarMonthBytes,
    currentYearBytes,
    lastCalendarMonthBytes,
    lastYearBytes,
    allTimeBytes: allTimeAgg._sum.lifetimeTrafficBytes ? Number(allTimeAgg._sum.lifetimeTrafficBytes) : 0,
    historyFrom: firstUsage ? firstUsage.hour.toISOString() : null,
    todayHourly: hourly,
  };
}

async function fetchCpuStealByHost(): Promise<Map<string, number>> {
  const base = config.AUTO_PROMETHEUS_URL;
  if (!base) return new Map();
  const query = '100 * avg by(host)(rate(node_cpu_seconds_total{mode="steal"}[5m]))';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2500);
  try {
    const res = await fetch(`${base}/api/v1/query?query=${encodeURIComponent(query)}`, { signal: ctrl.signal });
    if (!res.ok) return new Map();
    const body = (await res.json()) as { status?: string; data?: { result?: { metric?: { host?: string }; value?: [number, string] }[] } };
    if (body.status !== 'success') return new Map();
    const out = new Map<string, number>();
    for (const r of body.data?.result ?? []) {
      const host = r.metric?.host?.toLowerCase();
      const val = Number(r.value?.[1]);
      if (host && Number.isFinite(val)) out.set(host, Math.round(val * 10) / 10);
    }
    return out;
  } catch {
    return new Map();
  } finally {
    clearTimeout(timer);
  }
}

async function nodeMetrics(): Promise<{
  nodes: DashboardOverview['nodes'];
  system: DashboardOverview['system'];
}> {
  const today = startOfToday();
  const nodes = await prisma.node.findMany({
    where: { deletedAt: null },
    select: {
      id: true,
      name: true,
      address: true,
      protocol: true,
      publicIp: true,
      status: true,
      countryCode: true,
      lastStatusChange: true,
      _count: { select: { profileBindings: true } },
    },
    orderBy: { name: 'asc' },
  });

  const todayUsage = await prisma.nodeUsageHistory.groupBy({
    by: ['nodeId'],
    where: { hour: { gte: today } },
    _sum: { downloadBytes: true, uploadBytes: true },
  });
  const todayByNode = new Map<string, number>();
  for (const r of todayUsage) {
    todayByNode.set(
      r.nodeId,
      (r._sum.downloadBytes ? Number(r._sum.downloadBytes) : 0) +
        (r._sum.uploadBytes ? Number(r._sum.uploadBytes) : 0),
    );
  }

  const [metricsByNode, stealByHost] = await Promise.all([
    Promise.all(nodes.map((n) => readCachedNodeMetrics(n.id))),
    fetchCpuStealByHost(),
  ]);

  let onlineNodeCount = 0;
  const physicalOnline = new Map<string, boolean>();
  const nodeRows: DashboardOverview['nodes'] = nodes.map((n, i) => {
    if (n.status === 'online') onlineNodeCount += 1;
    const key = physicalServerKey(n);
    physicalOnline.set(key, (physicalOnline.get(key) ?? false) || n.status === 'online');
    return {
      id: n.id,
      name: n.name,
      address: n.address,
      protocol: n.protocol,
      status: n.status,
      countryCode: n.countryCode,
      lastStatusChange: n.lastStatusChange ? n.lastStatusChange.toISOString() : null,
      inboundCount: n._count.profileBindings,
      todayBytes: todayByNode.get(n.id) ?? 0,
      cpuStealPercent: stealByHost.get(physicalHostLabel(n.name)) ?? null,
      metrics: metricsByNode[i],
    };
  });

  return {
    nodes: nodeRows,
    system: {
      onlineNodeCount,
      totalNodeCount: nodes.length,
      totalPhysicalServerCount: physicalOnline.size,
      onlinePhysicalServerCount: Array.from(physicalOnline.values()).filter(Boolean).length,
    },
  };
}

async function protocolMetrics(): Promise<DashboardOverview['byProtocol']> {
  // Slice 27: protocols come from the profile table now. Profile×bindings
  // is m:n; we count distinct profiles per protocol so the "1 protocol = N
  // inbound rows on N nodes" duplication doesn't inflate the dashboard.
  const inboundCounts = await prisma.profile.groupBy({
    by: ['protocol'],
    _count: { _all: true },
  });

  // Slice 27: per-protocol user count walks squad ACL → groupProfiles →
  // profile.protocol. The legacy users.enabled_protocols JSON column still
  // exists (kept for migration window) but is no longer authoritative,
  // squad membership is. A user is counted under a protocol if at least
  // one of their squads has a profile of that protocol.
  const userByProto = await prisma.$queryRaw<{ protocol: string; count: bigint }[]>`
    SELECT
      p.protocol,
      COUNT(DISTINCT u.id)::bigint AS count
    FROM users u
    INNER JOIN group_members gm ON gm.user_id = u.id
    INNER JOIN group_profiles gp ON gp.group_id = gm.group_id
    INNER JOIN profiles p ON p.id = gp.profile_id
    WHERE u.deleted_at IS NULL
      AND p.enabled = true
    GROUP BY p.protocol
  `;
  const userMap = new Map<string, number>();
  for (const r of userByProto) userMap.set(r.protocol, Number(r.count));

  const protocols = new Set<string>();
  for (const r of inboundCounts) protocols.add(r.protocol);
  for (const r of userByProto) protocols.add(r.protocol);

  return Array.from(protocols)
    .sort()
    .map((protocol) => ({
      protocol,
      inboundCount: inboundCounts.find((r) => r.protocol === protocol)?._count._all ?? 0,
      enabledUserCount: userMap.get(protocol) ?? 0,
    }));
}

async function topUsersToday(): Promise<DashboardOverview['topUsersToday']> {
  const today = startOfToday();
  const todayDate = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));

  const usage = await prisma.nodeUserUsageHistory.groupBy({
    by: ['userId'],
    where: { date: todayDate },
    _sum: { bytesIn: true, bytesOut: true },
    orderBy: { _sum: { bytesIn: 'desc' } },
    take: TOP_USERS_LIMIT,
  });

  if (usage.length === 0) return [];

  const users = await prisma.user.findMany({
    where: { id: { in: usage.map((u) => u.userId) } },
    select: { id: true, username: true },
  });
  const nameById = new Map(users.map((u) => [u.id, u.username]));

  return usage.map((u) => ({
    id: u.userId,
    username: nameById.get(u.userId) ?? '(deleted)',
    bytes:
      (u._sum.bytesIn ? Number(u._sum.bytesIn) : 0) +
      (u._sum.bytesOut ? Number(u._sum.bytesOut) : 0),
  }));
}

async function recentEvents(): Promise<DashboardOverview['recentEvents']> {
  const events = await prisma.subscriptionEvent.findMany({
    take: RECENT_EVENTS_LIMIT,
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      eventType: true,
      userId: true,
      createdAt: true,
      user: { select: { username: true } },
    },
  });
  return events.map((e) => ({
    id: e.id.toString(),
    eventType: e.eventType,
    userId: e.userId,
    username: e.user?.username ?? null,
    createdAt: e.createdAt.toISOString(),
  }));
}

async function computeOverview(): Promise<DashboardOverview> {
  const [
    users,
    traffic,
    nodesAndSystem,
    byProtocol,
    topUsers,
    events,
    host,
    profileCount,
    squadCount,
    hostCount,
  ] = await Promise.all([
    userMetrics(),
    trafficMetrics(),
    nodeMetrics(),
    protocolMetrics(),
    topUsersToday(),
    recentEvents(),
    collectSystemMetrics(),
    prisma.profile.count(),
    prisma.group.count(),
    prisma.host.count(),
  ]);

  const overview: DashboardOverview = {
    users,
    traffic,
    system: nodesAndSystem.system,
    inventory: { profileCount, squadCount, hostCount },
    host,
    nodes: nodesAndSystem.nodes,
    byProtocol,
    topUsersToday: topUsers,
    recentEvents: events,
  };

  // Best-effort: never let a Redis hiccup break the dashboard response.
  await redis
    .set(OVERVIEW_CACHE_KEY, JSON.stringify(overview), 'EX', OVERVIEW_CACHE_TTL_SECONDS)
    .catch(() => undefined);

  return overview;
}

// B10 single-flight: when the cache expires and several admin tabs hit the
// endpoint in the same instant, only ONE ~20-query recompute runs; the rest
// await the same in-flight promise instead of each firing their own stampede
// of aggregates at a 1-vCPU host. In-process (the prod deploy is single
// instance); cleared in finally so the next post-cache miss recomputes fresh.
let inflightOverview: Promise<DashboardOverview> | null = null;

export async function getOverview(): Promise<DashboardOverview> {
  const cached = await redis.get(OVERVIEW_CACHE_KEY).catch(() => null);
  if (cached) {
    try {
      return JSON.parse(cached) as DashboardOverview;
    } catch {
      // Corrupted cache, fall through and recompute.
    }
  }

  if (inflightOverview) return inflightOverview;
  inflightOverview = computeOverview().finally(() => {
    inflightOverview = null;
  });
  return inflightOverview;
}
