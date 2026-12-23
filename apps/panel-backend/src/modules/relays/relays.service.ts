import { prisma } from '../../prisma.js';
import { NodeTransport } from '../nodes/nodes.transport.js';
import type { ApplyRelaysRequest } from '@iceslab/shared';

export class RelayError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 400,
  ) {
    super(message);
    this.name = 'RelayError';
  }
}

export interface RelayRouteDto {
  id: string;
  name: string;
  entryNodeId: string;
  entryNodeName: string;
  entryHost: string;
  targetNodeId: string;
  targetNodeName: string;
  targetNodeHost: string;
  transport: 'tcp' | 'udp';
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
  transport: 'tcp' | 'udp';
  listenPort: number;
  targetHost?: string | null;
  targetPort: number;
  priority: number;
  enabled: boolean;
  advertiseDirect: boolean;
}

/** Host part of `nodes.address` (`host:port`, bare IPv4 or bare hostname). */
export function hostFromNodeAddress(address: string): string {
  const s = address.trim();
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    return end > 0 ? s.slice(1, end) : s;
  }
  const colon = s.indexOf(':');
  return colon > 0 ? s.slice(0, colon) : s;
}

/** DFS: is there a directed path from `from` to `to` in the relay graph? */
export function relayGraphHasPath(
  edges: readonly { entryNodeId: string; targetNodeId: string }[],
  from: string,
  to: string,
): boolean {
  const adj = new Map<string, string[]>();
  for (const e of edges) {
    const list = adj.get(e.entryNodeId) ?? [];
    list.push(e.targetNodeId);
    adj.set(e.entryNodeId, list);
  }
  const seen = new Set<string>();
  const stack = [from];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === to) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const next of adj.get(cur) ?? []) stack.push(next);
  }
  return false;
}

function toDto(r: {
  id: string;
  name: string;
  entryNodeId: string;
  targetNodeId: string;
  transport: string;
  listenPort: number;
  targetHost: string | null;
  targetPort: number;
  priority: number;
  enabled: boolean;
  advertiseDirect: boolean;
  entryNode: { name: string; address: string; status: string };
  targetNode: { name: string; address: string; status: string; countryCode: string | null };
}): RelayRouteDto {
  const targetNodeHost = hostFromNodeAddress(r.targetNode.address);
  return {
    id: r.id,
    name: r.name,
    entryNodeId: r.entryNodeId,
    entryNodeName: r.entryNode.name,
    entryHost: hostFromNodeAddress(r.entryNode.address),
    targetNodeId: r.targetNodeId,
    targetNodeName: r.targetNode.name,
    targetNodeHost,
    transport: r.transport as 'tcp' | 'udp',
    listenPort: r.listenPort,
    targetHost: r.targetHost,
    targetHostEffective: r.targetHost ?? targetNodeHost,
    targetPort: r.targetPort,
    priority: r.priority,
    enabled: r.enabled,
    advertiseDirect: r.advertiseDirect,
    entryStatus: r.entryNode.status,
    targetStatus: r.targetNode.status,
    targetCountryCode: r.targetNode.countryCode,
  };
}

const includeNodes = {
  entryNode: { select: { name: true, address: true, status: true } },
  targetNode: { select: { name: true, address: true, status: true, countryCode: true } },
} as const;

export async function listRelayRoutes(): Promise<RelayRouteDto[]> {
  const rows = await prisma.relayRoute.findMany({
    orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
    include: includeNodes,
  });
  return rows.map(toDto);
}

async function validateInput(input: RelayRouteInput, ignoreId?: string): Promise<void> {
  if (input.entryNodeId === input.targetNodeId) {
    throw new RelayError('RELAY_SELF_TARGET', 'entry and target nodes must differ');
  }
  const nodes = await prisma.node.findMany({
    where: { id: { in: [input.entryNodeId, input.targetNodeId] }, deletedAt: null },
    select: { id: true, name: true },
  });
  if (nodes.length !== 2) {
    throw new RelayError('RELAY_NODE_NOT_FOUND', 'entry node and target node must both be active nodes');
  }
  if (input.targetHost != null && !/^[A-Za-z0-9._-]+$/.test(input.targetHost)) {
    throw new RelayError('RELAY_TARGET_HOST_INVALID', 'target host override must be a hostname or IPv4 address');
  }
  const clash = await prisma.relayRoute.findFirst({
    where: {
      entryNodeId: input.entryNodeId,
      transport: input.transport,
      listenPort: input.listenPort,
      ...(ignoreId ? { id: { not: ignoreId } } : {}),
    },
    select: { id: true, name: true },
  });
  if (clash) {
    throw new RelayError(
      'RELAY_PORT_TAKEN',
      `entry listener ${input.transport}/${input.listenPort} is already used by route "${clash.name}"`,
      409,
    );
  }
  const edges = await prisma.relayRoute.findMany({
    where: ignoreId ? { id: { not: ignoreId } } : undefined,
    select: { entryNodeId: true, targetNodeId: true },
  });
  // Adding entry→target creates a cycle iff target already reaches entry.
  if (relayGraphHasPath(edges, input.targetNodeId, input.entryNodeId)) {
    throw new RelayError('RELAY_CYCLE', 'this route would create a relay cycle');
  }
}

async function desiredRoutesForNode(nodeId: string): Promise<ApplyRelaysRequest> {
  const rows = await prisma.relayRoute.findMany({
    where: { entryNodeId: nodeId, enabled: true, targetNode: { deletedAt: null } },
    orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
    include: { targetNode: { select: { address: true } } },
  });
  return {
    routes: rows.map((r) => ({
      id: r.id,
      name: r.name,
      protocol: r.transport as 'tcp' | 'udp',
      listenPort: r.listenPort,
      targetHost: r.targetHost ?? hostFromNodeAddress(r.targetNode.address),
      targetPort: r.targetPort,
    })),
  };
}

/** Push one entry node's complete desired relay set. */
export async function syncRelayNode(nodeId: string): Promise<void> {
  const node = await prisma.node.findFirst({
    where: { id: nodeId, deletedAt: null },
    select: { address: true },
  });
  if (!node) throw new RelayError('RELAY_NODE_NOT_FOUND', 'entry node no longer exists');
  const req = await desiredRoutesForNode(nodeId);
  try {
    await new NodeTransport({ address: node.address }).applyRelays(req);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new RelayError('RELAY_SYNC_FAILED', `entry node refused relay sync: ${msg}`, 502);
  }
}

export async function createRelayRoute(input: RelayRouteInput): Promise<RelayRouteDto> {
  await validateInput(input);
  let row;
  try {
    row = await prisma.relayRoute.create({
      data: {
        name: input.name,
        entryNodeId: input.entryNodeId,
        targetNodeId: input.targetNodeId,
        transport: input.transport,
        listenPort: input.listenPort,
        targetHost: input.targetHost ?? null,
        targetPort: input.targetPort,
        priority: input.priority,
        enabled: input.enabled,
        advertiseDirect: input.advertiseDirect,
      },
      include: includeNodes,
    });
  } catch (err) {
    if (isUniquePortError(err)) throw new RelayError('RELAY_PORT_TAKEN', 'entry listener already exists', 409);
    throw err;
  }
  try {
    await syncRelayNode(input.entryNodeId);
  } catch (err) {
    await prisma.relayRoute.delete({ where: { id: row.id } }).catch(() => undefined);
    await syncRelayNode(input.entryNodeId).catch(() => undefined);
    throw err;
  }
  return toDto(row);
}

function isUniquePortError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: string }).code === 'P2002';
}

export async function updateRelayRoute(id: string, patch: Partial<RelayRouteInput>): Promise<RelayRouteDto> {
  const old = await prisma.relayRoute.findUnique({ where: { id } });
  if (!old) throw new RelayError('RELAY_NOT_FOUND', `relay route ${id} not found`, 404);
  const next: RelayRouteInput = {
    name: patch.name ?? old.name,
    entryNodeId: patch.entryNodeId ?? old.entryNodeId,
    targetNodeId: patch.targetNodeId ?? old.targetNodeId,
    transport: patch.transport ?? (old.transport as 'tcp' | 'udp'),
    listenPort: patch.listenPort ?? old.listenPort,
    targetHost: patch.targetHost !== undefined ? patch.targetHost : old.targetHost,
    targetPort: patch.targetPort ?? old.targetPort,
    priority: patch.priority ?? old.priority,
    enabled: patch.enabled ?? old.enabled,
    advertiseDirect: patch.advertiseDirect ?? old.advertiseDirect,
  };
  await validateInput(next, id);
  let row;
  try {
    row = await prisma.relayRoute.update({
      where: { id },
      data: { ...next, targetHost: next.targetHost ?? null },
      include: includeNodes,
    });
  } catch (err) {
    if (isUniquePortError(err)) throw new RelayError('RELAY_PORT_TAKEN', 'entry listener already exists', 409);
    throw err;
  }
  try {
    await syncRelayNode(next.entryNodeId);
    if (old.entryNodeId !== next.entryNodeId) await syncRelayNode(old.entryNodeId);
  } catch (err) {
    await prisma.relayRoute
      .update({
        where: { id },
        data: {
          name: old.name,
          entryNodeId: old.entryNodeId,
          targetNodeId: old.targetNodeId,
          transport: old.transport,
          listenPort: old.listenPort,
          targetHost: old.targetHost,
          targetPort: old.targetPort,
          priority: old.priority,
          enabled: old.enabled,
          advertiseDirect: old.advertiseDirect,
        },
      })
      .catch(() => undefined);
    await syncRelayNode(old.entryNodeId).catch(() => undefined);
    if (old.entryNodeId !== next.entryNodeId) await syncRelayNode(next.entryNodeId).catch(() => undefined);
    throw err;
  }
  return toDto(row);
}

export async function deleteRelayRoute(id: string): Promise<void> {
  const old = await prisma.relayRoute.findUnique({ where: { id } });
  if (!old) throw new RelayError('RELAY_NOT_FOUND', `relay route ${id} not found`, 404);
  await prisma.relayRoute.delete({ where: { id } });
  try {
    await syncRelayNode(old.entryNodeId);
  } catch (err) {
    await prisma.relayRoute
      .create({
        data: {
          id: old.id,
          name: old.name,
          entryNodeId: old.entryNodeId,
          targetNodeId: old.targetNodeId,
          transport: old.transport,
          listenPort: old.listenPort,
          targetHost: old.targetHost,
          targetPort: old.targetPort,
          priority: old.priority,
          enabled: old.enabled,
          advertiseDirect: old.advertiseDirect,
        },
      })
      .catch(() => undefined);
    throw err;
  }
}
