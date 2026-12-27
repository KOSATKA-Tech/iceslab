import type { NodeCore } from '@/lib/domain/nodes';

/** The minimum of a logical node needed to put it on its physical VPS. */
export interface PhysicalServerNode {
  id: string;
  name: string;
  address: string;
  publicIp?: string | null;
}

export interface PhysicalServerGroup<T extends PhysicalServerNode> {
  key: string;
  label: string;
  nodes: T[];
}

/**
 * One physical VPS can carry several logical nodes (xray, XHTTP, AWG, ...).
 * They share the static public ingress IP; legacy nodes without publicIp fall
 * back to the host part of their mTLS address.
 */
export function physicalServerKey(node: Pick<PhysicalServerNode, 'publicIp' | 'address'>): string {
  const ip = node.publicIp?.trim();
  if (ip) return `ip:${ip}`;
  const host = node.address.trim().toLowerCase();
  const bare = host.startsWith('[') ? host.slice(1, host.indexOf(']')) : host.split(':')[0];
  return `host:${bare}`;
}

/**
 * Human label of a physical box: the shortest logical node name in the group
 * (`Frankfurt-AWG-R` / `Frankfurt` -> `Frankfurt`, `Riga-2` stays `Riga-2`).
 */
export function physicalServerLabel(nodes: readonly Pick<PhysicalServerNode, 'name'>[]): string {
  const names = nodes.map((n) => n.name.trim()).filter(Boolean);
  if (names.length === 0) return '';
  return [...names].sort((a, b) => a.length - b.length || a.localeCompare(b))[0];
}

/** Group logical nodes by physical VPS, preserving the order of first seen. */
export function groupByPhysicalServer<T extends PhysicalServerNode>(
  nodes: readonly T[],
): PhysicalServerGroup<T>[] {
  const groups = new Map<string, T[]>();
  for (const node of nodes) {
    const key = physicalServerKey(node);
    const list = groups.get(key);
    if (list) list.push(node);
    else groups.set(key, [node]);
  }
  return [...groups.entries()].map(([key, list]) => ({
    key,
    label: physicalServerLabel(list),
    nodes: list,
  }));
}

export interface LogicalServiceState {
  name: string;
  installed: boolean;
  provisioned: boolean;
  reason?: string;
}

/** Provisioned client services of a logical node from the agent's core report. */
export function logicalNodeServices(cores: readonly NodeCore[] | null | undefined): LogicalServiceState[] {
  const list = cores ?? [];
  return list
    .filter((c) => c.provisioned !== false)
    .map((c) => ({
      name: c.engine && c.engine !== c.name ? `${c.name} (${c.engine})` : c.name,
      installed: c.installed !== false,
      provisioned: true,
      ...(c.reason ? { reason: c.reason } : {}),
    }));
}

export type ClientAvailability = 'ok' | 'degraded' | 'unknown' | 'none' | 'disabled';

/**
 * Client availability is separate from the control agent's status. A node
 * whose panel agent is unreachable can still serve clients (exit3 incident),
 * so `unreachable` is "unknown", not "down"; `online` claims client services
 * work only when a provisioned core is installed, and `degraded` means the
 * agent answered while a configured core is down.
 */
export function clientAvailability(
  status: string,
  cores: readonly NodeCore[] | null | undefined,
): ClientAvailability {
  if (status === 'disabled') return 'disabled';
  const services = logicalNodeServices(cores);
  if (status === 'degraded') return 'degraded';
  if (status === 'unreachable' || status === 'unknown') return 'unknown';
  if (services.length === 0) return 'none';
  return services.every((s) => s.installed) ? 'ok' : 'degraded';
}
