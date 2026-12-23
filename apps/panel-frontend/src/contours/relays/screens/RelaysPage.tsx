import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import {
  ActionIcon, Badge, Box, Button, Group, NumberInput, Paper, Select, SegmentedControl,
  Stack, Switch, Table, Text, TextInput, Title,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { apiErrorMessage } from '@/lib/net/client';
import { listAllNodes } from '@/lib/domain/nodes';
import {
  createRelay, deleteRelay, listRelays, updateRelay,
  type RelayRoute, type RelayRouteInput, type RelayTransport,
} from '@/lib/domain/relays';

const emptyForm = (): RelayRouteInput => ({
  name: '', entryNodeId: '', targetNodeId: '', transport: 'tcp',
  listenPort: 32000, targetHost: null, targetPort: 443,
  priority: 100, enabled: true, advertiseDirect: false,
});

export function RelaysPage() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const relaysQuery = useQuery({ queryKey: ['relays'], queryFn: listRelays });
  const nodesQuery = useQuery({ queryKey: ['nodes', 'relays'], queryFn: () => listAllNodes() });
  const [form, setForm] = useState<RelayRouteInput>(emptyForm);
  const [editing, setEditing] = useState<string | null>(null);
  const invalidate = () => { void qc.invalidateQueries({ queryKey: ['relays'] }); };

  const save = useMutation({
    mutationFn: () => editing ? updateRelay(editing, form) : createRelay(form),
    onSuccess: () => {
      setForm(emptyForm()); setEditing(null); invalidate();
      notifications.show({ color: 'green', message: t('relays.saved') });
    },
    onError: (err) => notifications.show({ color: 'red', title: t('relays.saveFailed'), message: apiErrorMessage(err) }),
  });
  const remove = useMutation({
    mutationFn: (id: string) => deleteRelay(id),
    onSuccess: () => { if (editing) { setEditing(null); setForm(emptyForm()); } invalidate(); },
    onError: (err) => notifications.show({ color: 'red', title: t('relays.removeFailed'), message: apiErrorMessage(err) }),
  });

  const nodes = nodesQuery.data?.nodes ?? [];
  const options = nodes.map((n) => ({ value: n.id, label: `${n.name} · ${n.address}` }));
  const edit = (r: RelayRoute) => {
    setEditing(r.id);
    setForm({
      name: r.name, entryNodeId: r.entryNodeId, targetNodeId: r.targetNodeId,
      transport: r.transport, listenPort: r.listenPort, targetHost: r.targetHost,
      targetPort: r.targetPort, priority: r.priority, enabled: r.enabled,
      advertiseDirect: r.advertiseDirect,
    });
  };
  const set = <K extends keyof RelayRouteInput>(k: K, v: RelayRouteInput[K]) => setForm((f) => ({ ...f, [k]: v }));
  const ready = form.name.trim() !== '' && form.entryNodeId !== '' && form.targetNodeId !== '';

  return (
    <Stack gap="md">
      <Box>
        <Title order={3}>{t('relays.title')}</Title>
        <Text size="sm" c="dimmed">{t('relays.subtitle')}</Text>
      </Box>
      <Paper withBorder p="md" radius="md">
        <Stack gap="sm">
          <Title order={5}>{editing ? t('relays.edit') : t('relays.add')}</Title>
          <Group grow align="flex-end">
            <TextInput label={t('relays.name')} value={form.name} onChange={(e) => set('name', e.currentTarget.value)} />
            <Select label={t('relays.entry')} data={options} value={form.entryNodeId || null} onChange={(v) => set('entryNodeId', v ?? '')} searchable />
            <Select label={t('relays.target')} data={options} value={form.targetNodeId || null} onChange={(v) => set('targetNodeId', v ?? '')} searchable />
          </Group>
          <Group align="flex-end">
            <Box>
              <Text size="xs" mb={4}>{t('relays.protocol')}</Text>
              <SegmentedControl value={form.transport} onChange={(v) => set('transport', v as RelayTransport)}
                data={[{ label: 'TCP', value: 'tcp' }, { label: 'UDP', value: 'udp' }]} />
            </Box>
            <NumberInput label={t('relays.listenPort')} value={form.listenPort} min={1} max={65535} onChange={(v) => set('listenPort', Number(v) || 1)} w={130} />
            <NumberInput label={t('relays.targetPort')} value={form.targetPort} min={1} max={65535} onChange={(v) => set('targetPort', Number(v) || 1)} w={130} />
            <TextInput label={t('relays.targetHost')} placeholder={t('relays.optional')} value={form.targetHost ?? ''}
              onChange={(e) => set('targetHost', e.currentTarget.value.trim() === '' ? null : e.currentTarget.value.trim())} w={210} />
            <NumberInput label={t('relays.priority')} value={form.priority} min={0} max={10000} onChange={(v) => set('priority', Number(v) || 0)} w={110} />
          </Group>
          <Group>
            <Switch label={t('relays.enabled')} checked={form.enabled} onChange={(e) => set('enabled', e.currentTarget.checked)} />
            <Switch label={t('relays.advertiseDirect')} checked={form.advertiseDirect} onChange={(e) => set('advertiseDirect', e.currentTarget.checked)} />
            <Box style={{ flex: 1 }} />
            {editing && <Button variant="subtle" onClick={() => { setEditing(null); setForm(emptyForm()); }}>{t('relays.cancel')}</Button>}
            <Button loading={save.isPending} disabled={!ready} onClick={() => save.mutate()}>{t('relays.save')}</Button>
          </Group>
        </Stack>
      </Paper>
      <Paper withBorder radius="md">
        <Table striped highlightOnHover verticalSpacing="xs">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>{t('relays.name')}</Table.Th>
              <Table.Th>{t('relays.entry')}</Table.Th>
              <Table.Th>{t('relays.target')}</Table.Th>
              <Table.Th>{t('relays.protocol')}</Table.Th>
              <Table.Th>{t('relays.ports')}</Table.Th>
              <Table.Th>{t('relays.status')}</Table.Th>
              <Table.Th />
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {(relaysQuery.data ?? []).map((r) => (
              <Table.Tr key={r.id}>
                <Table.Td>{r.name}</Table.Td>
                <Table.Td>{r.entryNodeName} <Text span size="xs" c="dimmed">({r.entryHost})</Text></Table.Td>
                <Table.Td>{r.targetNodeName} <Text span size="xs" c="dimmed">({r.targetHostEffective}:{r.targetPort})</Text></Table.Td>
                <Table.Td><Badge variant="light">{r.transport.toUpperCase()}</Badge></Table.Td>
                <Table.Td>{r.listenPort} → {r.targetPort}</Table.Td>
                <Table.Td>
                  <Badge color={r.enabled ? (r.entryStatus === 'online' && r.targetStatus === 'online' ? 'green' : 'yellow') : 'gray'}>
                    {r.enabled ? `${r.entryStatus}/${r.targetStatus}` : t('relays.off')}
                  </Badge>
                </Table.Td>
                <Table.Td>
                  <Group gap={4} justify="flex-end">
                    <Button size="xs" variant="subtle" onClick={() => edit(r)}>{t('relays.edit')}</Button>
                    <ActionIcon color="red" variant="subtle" loading={remove.isPending} onClick={() => remove.mutate(r.id)} aria-label={t('relays.remove')}>×</ActionIcon>
                  </Group>
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
        {(relaysQuery.data ?? []).length === 0 && <Text p="md" size="sm" c="dimmed">{t('relays.empty')}</Text>}
      </Paper>
    </Stack>
  );
}
