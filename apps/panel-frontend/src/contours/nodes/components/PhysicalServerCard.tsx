import { useState } from 'react';
import { ActionIcon, Badge, Box, Group, Progress, Stack, Text, Tooltip, UnstyledButton } from '@mantine/core';
import { IconChevronDown, IconChevronRight, IconEdit, IconKey, IconRoute, IconTrash } from '@tabler/icons-react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import type { Node } from '@/lib/domain/nodes';
import type { NodeHostMetrics } from '@/lib/domain/dashboard';
import type { PhysicalNodeCardData } from './physicalServerCardModel';
import { AMBER, CARD, CYAN, DIM, GROUND, HAIRLINE, MIST, MOSS, RED, SNOW } from '@/contours/nodes/lib/colors';

const MONO = { fontFamily: "'Geist Mono Variable', 'Geist Mono', ui-monospace, monospace" };

function toneForAgent(status: string): string {
  if (status === 'online') return MOSS;
  if (status === 'degraded') return AMBER;
  if (status === 'disabled' || status === 'unknown') return MIST;
  return RED;
}

function toneForClient(state: string): string {
  if (state === 'ok') return MOSS;
  if (state === 'degraded') return AMBER;
  if (state === 'disabled' || state === 'none') return MIST;
  return DIM;
}

function MetricBar({
  label,
  percent,
  detail,
  tone = CYAN,
}: {
  label: string;
  percent: number | null;
  detail: string;
  tone?: string;
}) {
  return (
    <Box>
      <Group justify="space-between" gap={6} mb={3} wrap="nowrap">
        <Text style={{ ...MONO, fontSize: 9, letterSpacing: '0.1em', color: MIST }}>{label}</Text>
        <Text style={{ ...MONO, fontSize: 10, color: SNOW }}>
          {percent === null ? '—' : `${percent.toFixed(0)}%`}
        </Text>
      </Group>
      <Progress value={percent ?? 0} size={4} radius="xl" color={tone} styles={{ root: { backgroundColor: GROUND } }} />
      <Text style={{ ...MONO, fontSize: 9, color: DIM, marginTop: 3 }} lineClamp={1}>
        {detail}
      </Text>
    </Box>
  );
}

export interface PhysicalServerCardProps {
  label: string;
  countryCode: string | null;
  address: string;
  publicIp: string | null;
  items: PhysicalNodeCardData[];
  metrics: NodeHostMetrics | null;
  cpuStealPercent: number | null;
  totalBindings: number;
  totalRelays: number;
  totalTodayBytes: number;
  formatBytes: (n: number) => string;
  onEdit: (node: Node) => void;
  onDelete: (node: Node) => void;
  onRefreshBootstrap: (node: Node) => void;
  refreshLoadingId?: string | null;
}

export function PhysicalServerCard({
  label,
  countryCode,
  address,
  publicIp,
  items,
  metrics,
  cpuStealPercent,
  totalBindings,
  totalRelays,
  totalTodayBytes,
  formatBytes,
  onEdit,
  onDelete,
  onRefreshBootstrap,
  refreshLoadingId,
}: PhysicalServerCardProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [expandedNodes, setExpandedNodes] = useState<Record<string, boolean>>({});
  const onlineAgents = items.filter((i) => i.node.status === 'online').length;
  const agentTone = onlineAgents === items.length ? MOSS : onlineAgents > 0 ? AMBER : RED;
  const anyUnknownClient = items.some((i) => i.clientState === 'unknown');
  const nodeCountLabel = t('nodes.physical.nodesCount', { count: items.length });
  const agentLabel = (status: string) => {
    const labels: Record<string, string> = {
      online: t('nodes.physical.agentStatus.online'),
      degraded: t('nodes.physical.agentStatus.degraded'),
      unreachable: t('nodes.physical.agentStatus.unreachable'),
      disabled: t('nodes.physical.agentStatus.disabled'),
    };
    return labels[status] ?? status;
  };
  const clientLabel = (state: string) => {
    const labels: Record<string, string> = {
      ok: t('nodes.physical.clientStatus.ok'),
      degraded: t('nodes.physical.clientStatus.degraded'),
      unknown: t('nodes.physical.clientStatus.unknown'),
      none: t('nodes.physical.clientStatus.none'),
      disabled: t('nodes.physical.clientStatus.disabled'),
    };
    return labels[state] ?? state;
  };

  return (
    <Box
      style={{
        backgroundColor: CARD,
        border: `1px solid ${HAIRLINE}`,
        borderRadius: 12,
        padding: 16,
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
      }}
    >
      <Group justify="space-between" align="flex-start" gap={10} wrap="nowrap">
        <Box style={{ minWidth: 0 }}>
          <Group gap={7} wrap="nowrap">
            <span style={{ width: 8, height: 8, borderRadius: 9, backgroundColor: agentTone, boxShadow: `0 0 8px ${agentTone}88`, flexShrink: 0 }} />
            <Text style={{ fontSize: 15, fontWeight: 650, color: SNOW }} truncate>
              {countryCode ? `${countryCode} · ` : ''}
              {label}
            </Text>
          </Group>
          <Text style={{ ...MONO, fontSize: 10, color: MIST, marginTop: 3 }} truncate>
            {publicIp ?? address}
          </Text>
        </Box>
        <Badge
          variant="light"
          style={{
            backgroundColor: `${CYAN}14`,
            color: CYAN,
            border: `1px solid ${CYAN}33`,
            ...MONO,
            fontSize: 9,
            letterSpacing: '0.06em',
            whiteSpace: 'nowrap',
          }}
        >
          {nodeCountLabel}
        </Badge>
      </Group>

      {metrics ? (
        <>
          <Box style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '10px 14px' }}>
            <MetricBar
              label={t('nodes.physical.cpu')}
              percent={metrics.cpu.usagePercent}
              detail={`${metrics.cpu.cores} cores · LA ${metrics.cpu.loadAvg1.toFixed(2)}`}
            />
            <MetricBar
              label={t('nodes.physical.ram')}
              percent={metrics.memory.usedPercent}
              detail={`${formatBytes(metrics.memory.usedBytes)} / ${formatBytes(metrics.memory.totalBytes)}`}
            />
            <MetricBar
              label={t('nodes.physical.disk')}
              percent={metrics.disk.usedPercent}
              detail={`${formatBytes(metrics.disk.usedBytes)} / ${formatBytes(metrics.disk.totalBytes)}`}
            />
            <MetricBar
              label={t('nodes.physical.steal')}
              percent={cpuStealPercent}
              detail={cpuStealPercent === null ? t('nodes.physical.stealUnavailable') : `${cpuStealPercent.toFixed(1)}%`}
              tone={cpuStealPercent !== null && cpuStealPercent >= 15 ? RED : AMBER}
            />
          </Box>
        </>
      ) : (
        <Text style={{ fontSize: 11, color: MIST }}>{t('nodes.physical.noMetrics')}</Text>
      )}

      <Group gap={8} wrap="wrap">
        <Badge variant="light" style={{ backgroundColor: `${MOSS}12`, color: MOSS, border: `1px solid ${MOSS}30`, ...MONO, fontSize: 9 }}>
          {t('nodes.physical.bindingsValue', { count: totalBindings })}
        </Badge>
        <Badge variant="light" style={{ backgroundColor: `${CYAN}12`, color: CYAN, border: `1px solid ${CYAN}30`, ...MONO, fontSize: 9 }}>
          {t('nodes.physical.relaysValue', { count: totalRelays })}
        </Badge>
        <Badge variant="light" style={{ backgroundColor: `${MIST}12`, color: SNOW, border: `1px solid ${HAIRLINE}`, ...MONO, fontSize: 9 }}>
          {t('nodes.physical.todayValue', { value: formatBytes(totalTodayBytes) })}
        </Badge>
        {anyUnknownClient && (
          <Badge variant="light" style={{ backgroundColor: `${AMBER}12`, color: AMBER, border: `1px solid ${AMBER}30`, ...MONO, fontSize: 9 }}>
            {t('nodes.physical.clientUnknown')}
          </Badge>
        )}
      </Group>

      <Stack gap={6}>
        {items.map((item) => {
          const { node, overview, services, clientState, relayCount, relayEntryCount, relayTargetCount, policyReach } = item;
          const open = Boolean(expandedNodes[node.id]);
          const agentTone = toneForAgent(node.status);
          const clientTone = toneForClient(clientState);
          const servicesText = services.length
            ? services.map((s) => `${s.name}${s.installed ? '' : ' ✕'}`).join(' · ')
            : t('nodes.physical.servicesNoReport');
          return (
            <Box
              key={node.id}
              style={{
                border: `1px solid ${HAIRLINE}`,
                borderRadius: 9,
                backgroundColor: GROUND,
                padding: '9px 10px',
              }}
            >
              <Group justify="space-between" gap={8} wrap="nowrap" align="flex-start">
                <Box style={{ minWidth: 0, flex: 1 }}>
                  <Group gap={6} wrap="nowrap">
                    <UnstyledButton onClick={() => onEdit(node)} style={{ textAlign: 'left', minWidth: 0 }}>
                      <Text style={{ fontSize: 12.5, fontWeight: 600, color: SNOW }} truncate>
                        {node.name}
                      </Text>
                    </UnstyledButton>
                    {item.cascadeLabel && (
                      <Tooltip label={item.cascadeLabel} withArrow>
                        <span style={{ display: 'inline-flex', color: '#A78BFA', flexShrink: 0 }}>
                          <IconRoute size={12} />
                        </span>
                      </Tooltip>
                    )}
                    {policyReach && (
                      <Badge size="xs" variant="light" style={{ backgroundColor: `${AMBER}15`, color: AMBER, border: `1px solid ${AMBER}35`, ...MONO, fontSize: 8 }}>
                        {t('nodes.physical.policyNotApplied')}
                      </Badge>
                    )}
                  </Group>
                  <Text style={{ ...MONO, fontSize: 9.5, color: MIST, marginTop: 3 }} truncate>
                    {servicesText}
                  </Text>
                  <Group gap={5} mt={5} wrap="wrap">
                    <Badge size="xs" variant="light" style={{ backgroundColor: `${agentTone}12`, color: agentTone, border: `1px solid ${agentTone}33`, ...MONO, fontSize: 8.5 }}>
                      {t('nodes.physical.agent')}: {agentLabel(node.status)}
                    </Badge>
                    <Badge size="xs" variant="light" style={{ backgroundColor: `${clientTone}12`, color: clientTone, border: `1px solid ${clientTone}33`, ...MONO, fontSize: 8.5 }}>
                      {t('nodes.physical.clients')}: {clientLabel(clientState)}
                    </Badge>
                    <Text style={{ ...MONO, fontSize: 9, color: DIM }}>
                      {t('nodes.physical.bindingsShort', { count: overview?.inboundCount ?? 0 })} · {t('nodes.physical.relaysShort', { count: relayCount })}
                    </Text>
                  </Group>
                </Box>
                <Tooltip label={open ? t('nodes.physical.hide') : t('nodes.physical.details')} withArrow>
                  <ActionIcon
                    variant="subtle"
                    size="sm"
                    onClick={() => setExpandedNodes((m) => ({ ...m, [node.id]: !m[node.id] }))}
                    style={{ color: MIST, flexShrink: 0 }}
                  >
                    {open ? <IconChevronDown size={15} /> : <IconChevronRight size={15} />}
                  </ActionIcon>
                </Tooltip>
              </Group>
              {open && (
                <Box style={{ marginTop: 8, paddingTop: 8, borderTop: `1px solid ${HAIRLINE}` }}>
                  <Box style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '4px 10px' }}>
                    <Text style={{ ...MONO, fontSize: 9.5, color: MIST }}>{t('nodes.physical.address')}: {node.address}</Text>
                    <Text style={{ ...MONO, fontSize: 9.5, color: MIST }}>{t('nodes.physical.coreVersion')}: {node.coreVersion ?? '—'}</Text>
                    <Text style={{ ...MONO, fontSize: 9.5, color: MIST }}>
                      relay: {relayEntryCount} → / ← {relayTargetCount}
                    </Text>
                    <Text style={{ ...MONO, fontSize: 9.5, color: MIST }}>
                      {t('nodes.physical.todayValue', { value: formatBytes(overview?.todayBytes ?? 0) })}
                    </Text>
                  </Box>
                  {node.lastStatusMessage && (
                    <Text style={{ fontSize: 10.5, color: AMBER, marginTop: 5 }} lineClamp={2}>
                      {node.lastStatusMessage}
                    </Text>
                  )}
                  <Group gap={4} mt={6} wrap="nowrap">
                    <Tooltip label={t('nodes.refreshBootstrap')}>
                      <ActionIcon
                        variant="outline"
                        size="sm"
                        loading={refreshLoadingId === node.id}
                        onClick={() => onRefreshBootstrap(node)}
                        style={{ borderColor: `${CYAN}55`, color: CYAN }}
                      >
                        <IconKey size={13} />
                      </ActionIcon>
                    </Tooltip>
                    <Tooltip label={t('common.edit')}>
                      <ActionIcon variant="subtle" size="sm" onClick={() => navigate(`/nodes/${node.id}`)} style={{ color: MIST }}>
                        <IconEdit size={14} />
                      </ActionIcon>
                    </Tooltip>
                    <Tooltip label={t('common.delete')}>
                      <ActionIcon variant="subtle" size="sm" color="red" onClick={() => onDelete(node)}>
                        <IconTrash size={14} />
                      </ActionIcon>
                    </Tooltip>
                  </Group>
                </Box>
              )}
            </Box>
          );
        })}
      </Stack>
    </Box>
  );
}
