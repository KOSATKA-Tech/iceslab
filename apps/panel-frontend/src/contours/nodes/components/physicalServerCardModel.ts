import type { Node } from '@/lib/domain/nodes';
import { policyBadgeFacts, type PolicyReachFacts } from '@/contours/nodes/lib/policyReach';
import {
  clientAvailability,
  logicalNodeServices,
  type ClientAvailability,
  type LogicalServiceState,
} from '@/contours/nodes/lib/physicalServers';

export interface PhysicalNodeOverview {
  inboundCount: number;
  todayBytes: number;
  metrics?: unknown;
  cpuStealPercent?: number | null;
}

export interface PhysicalNodeCardData {
  node: Node;
  overview: PhysicalNodeOverview | null;
  services: LogicalServiceState[];
  clientState: ClientAvailability;
  relayCount: number;
  relayEntryCount: number;
  relayTargetCount: number;
  cascadeLabel: string | null;
  policyReach: PolicyReachFacts | null;
}

export interface NodeRelayCounts {
  total: number;
  entry: number;
  target: number;
}

export function relayCountsForNode(
  relays: readonly { entryNodeId: string; targetNodeId: string; enabled: boolean }[],
  nodeId: string,
): NodeRelayCounts {
  let entry = 0;
  let target = 0;
  for (const r of relays) {
    if (!r.enabled) continue;
    if (r.entryNodeId === nodeId) entry += 1;
    if (r.targetNodeId === nodeId) target += 1;
  }
  return { total: entry + target, entry, target };
}

export function buildPhysicalNodeCardData(
  node: Node,
  overview: PhysicalNodeOverview | null,
  relayCounts: NodeRelayCounts,
  cascadeLabel: string | null,
): PhysicalNodeCardData {
  const cores = node.cores?.cores;
  return {
    node,
    overview,
    services: logicalNodeServices(cores),
    clientState: clientAvailability(node.status, cores),
    relayCount: relayCounts.total,
    relayEntryCount: relayCounts.entry,
    relayTargetCount: relayCounts.target,
    cascadeLabel,
    policyReach: policyBadgeFacts(node),
  };
}
