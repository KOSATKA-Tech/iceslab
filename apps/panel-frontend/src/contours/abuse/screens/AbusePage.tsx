import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Badge, Box, Button, Group, Loader, Select, Stack, Text, Textarea, Title } from '@mantine/core';
import { useTranslation } from 'react-i18next';
import { actOnAbuse, getAbuse, listAbuse, type AbuseReport } from '@/lib/domain/abuse';
import { apiErrorMessage } from '@/lib/net/client';
import { CARD, CYAN, FAINT, HAIRLINE, MIST, MOSS, RED, SNOW, WELL } from '@/lib/ui/tokens';

const STATUS_COLORS: Record<string, string> = {
  new: CYAN,
  triaged: CYAN,
  investigating: '#d9a441',
  confirmed: RED,
  rejected: MIST,
  appealed: '#b17ad6',
  closed: MOSS,
};

export function AbusePage() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [status, setStatus] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);

  const listQuery = useQuery({
    queryKey: ['abuse', status],
    queryFn: () => listAbuse(status ?? undefined),
  });
  const detailQuery = useQuery({
    queryKey: ['abuse-detail', selected],
    queryFn: () => getAbuse(selected!),
    enabled: Boolean(selected),
  });
  const mutation = useMutation({
    mutationFn: (payload: Parameters<typeof actOnAbuse>[1]) => actOnAbuse(selected!, payload),
    onSuccess: () => {
      setError(null);
      setNote('');
      void qc.invalidateQueries({ queryKey: ['abuse'] });
      void qc.invalidateQueries({ queryKey: ['abuse-detail', selected] });
    },
    onError: (err) => setError(apiErrorMessage(err)),
  });

  const detail = detailQuery.data ?? null;
  const run = (payload: Parameters<typeof actOnAbuse>[1]) => mutation.mutate({ ...payload, ...(note.trim() ? { note: note.trim() } : {}) });

  return (
    <Stack gap={16}>
      <Group justify="space-between" align="flex-end">
        <Box>
          <Title order={3} style={{ color: SNOW }}>{t('abuse.title')}</Title>
          <Text size="xs" style={{ color: MIST }}>{t('abuse.subtitle')}</Text>
        </Box>
        <Group gap={8}>
          <Select
            size="xs"
            w={170}
            value={status ?? ''}
            onChange={(v) => setStatus(v || null)}
            data={[
              { value: '', label: t('abuse.filterAll') },
              ...(['new', 'triaged', 'investigating', 'confirmed', 'rejected', 'appealed', 'closed'] as const).map((s) => ({
                value: s,
                label: t(`abuse.statuses.${s}`),
              })),
            ]}
          />
          <Button size="xs" variant="default" onClick={() => void listQuery.refetch()}>{t('abuse.refresh')}</Button>
        </Group>
      </Group>

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(280px, 0.9fr) minmax(0, 1.3fr)', gap: 16, alignItems: 'start' }}>
        <Box style={{ background: CARD, border: `1px solid ${HAIRLINE}`, borderRadius: 10, overflow: 'hidden' }}>
          {listQuery.isLoading ? (
            <Box p="xl" style={{ display: 'flex', justifyContent: 'center' }}><Loader color={CYAN} size="sm" /></Box>
          ) : listQuery.isError ? (
            <Text p="md" c="red.4" size="sm">{apiErrorMessage(listQuery.error)}</Text>
          ) : (listQuery.data?.reports.length ?? 0) === 0 ? (
            <Text p="md" size="sm" style={{ color: MIST }}>{t('abuse.empty')}</Text>
          ) : (
            listQuery.data!.reports.map((r) => (
              <Box
                key={r.id}
                component="button"
                type="button"
                onClick={() => setSelected(r.id)}
                style={{
                  display: 'block',
                  width: '100%',
                  textAlign: 'left',
                  padding: '10px 12px',
                  border: 0,
                  borderBottom: `1px solid ${HAIRLINE}`,
                  background: selected === r.id ? WELL : 'transparent',
                  cursor: 'pointer',
                }}
              >
                <Group justify="space-between" gap={8}>
                  <Text size="xs" fw={600} style={{ color: SNOW, fontFamily: 'monospace' }}>{r.ref}</Text>
                  <Badge size="xs" variant="light" color={STATUS_COLORS[r.status] ?? MIST}>{t(`abuse.statuses.${r.status}`)}</Badge>
                </Group>
                <Text size="xs" mt={4} style={{ color: MIST }}>
                  {t(`abuse.categories.${r.category}`)} · {r.targetDisplay ?? '—'}
                </Text>
                <Text size="xs" style={{ color: FAINT }}>{new Date(r.createdAt).toLocaleString()}</Text>
              </Box>
            ))
          )}
        </Box>

        <Box style={{ background: CARD, border: `1px solid ${HAIRLINE}`, borderRadius: 10, padding: 16 }}>
          {!selected ? (
            <Text size="sm" style={{ color: MIST }}>{t('abuse.selectPrompt')}</Text>
          ) : detailQuery.isLoading ? (
            <Box style={{ display: 'flex', justifyContent: 'center', padding: 40 }}><Loader color={CYAN} size="sm" /></Box>
          ) : detailQuery.isError || !detail ? (
            <Text size="sm" c="red.4">{apiErrorMessage(detailQuery.error)}</Text>
          ) : (
            <Detail
              report={detail}
              note={note}
              onNote={setNote}
              error={error}
              busy={mutation.isPending}
              onRun={run}
              t={t}
            />
          )}
        </Box>
      </div>
    </Stack>
  );
}

function Detail({
  report: r,
  note,
  onNote,
  error,
  busy,
  onRun,
  t,
}: {
  report: AbuseReport;
  note: string;
  onNote: (v: string) => void;
  error: string | null;
  busy: boolean;
  onRun: (p: Parameters<typeof actOnAbuse>[1]) => void;
  t: (key: string) => string;
}) {
  const row = (label: string, value: React.ReactNode) => (
    <Box style={{ display: 'grid', gridTemplateColumns: '170px minmax(0, 1fr)', gap: 10, padding: '6px 0', borderBottom: `1px solid ${HAIRLINE}` }}>
      <Text size="xs" style={{ color: FAINT }}>{label}</Text>
      <Text size="xs" style={{ color: SNOW, overflowWrap: 'anywhere' }}>{value}</Text>
    </Box>
  );
  const can = (action: string) => {
    if (action === 'apply') return r.status === 'confirmed' && r.restriction === 'none' && Boolean(r.targetUserId);
    if (action === 'lift') return r.restriction !== 'none';
    if (action === 'appeal') return r.status === 'appealed';
    if (action === 'reject' || action === 'close') return r.restriction === 'none' && !['closed', 'rejected', 'appealed'].includes(r.status);
    return !['closed', 'rejected'].includes(r.status) && r.status !== 'appealed';
  };
  return (
    <Stack gap={12}>
      <Group justify="space-between">
        <Text fw={600} style={{ color: SNOW, fontFamily: 'monospace' }}>{r.ref}</Text>
        <Badge variant="light" color={STATUS_COLORS[r.status] ?? MIST}>{t(`abuse.statuses.${r.status}`)}</Badge>
      </Group>

      {row(t('abuse.colCategory'), t(`abuse.categories.${r.category}`))}
      {row(t('abuse.colTarget'), r.targetDisplay ?? '—')}
      {row(t('abuse.targetUser'), r.targetUser ? `${r.targetUser.username} (${r.targetUser.shortId}) · ${r.targetUser.status}` : t('abuse.noTargetUser'))}
      {row(t('abuse.reporter'), r.reporterContact ?? '—')}
      {row(t('abuse.summary'), <span style={{ whiteSpace: 'pre-wrap' }}>{r.summary}</span>)}
      {r.evidenceText ? row(t('abuse.evidence'), <span style={{ whiteSpace: 'pre-wrap' }}>{r.evidenceText}</span>) : null}
      {r.evidenceFrozenAt ? row(t('abuse.frozenAt'), new Date(r.evidenceFrozenAt).toLocaleString()) : null}
      {row(t('abuse.restriction'), r.restriction === 'none' ? t('abuse.restrictionNone') : r.restriction)}
      {r.appealText ? row(t('abuse.appeal'), <span style={{ whiteSpace: 'pre-wrap' }}>{r.appealText}</span>) : row(t('abuse.appeal'), t('abuse.noAppeal'))}
      {r.resolution ? row(t('abuse.resolution'), r.resolution) : null}

      <Textarea
        size="xs"
        minRows={2}
        value={note}
        onChange={(e) => onNote(e.currentTarget.value)}
        placeholder={t('abuse.notePlaceholder')}
        style={{ '--input-bg': WELL } as React.CSSProperties}
      />
      {error ? <Text size="xs" c="red.4">{error}</Text> : null}

      <Group gap={6}>
        {can('triage') ? <Button size="xs" variant="default" disabled={busy} onClick={() => onRun({ action: 'triage' })}>{t('abuse.actions.triage')}</Button> : null}
        {can('investigate') ? <Button size="xs" variant="default" disabled={busy} onClick={() => onRun({ action: 'investigate' })}>{t('abuse.actions.investigate')}</Button> : null}
        {can('confirm') ? <Button size="xs" color="red" variant="light" disabled={busy} onClick={() => onRun({ action: 'confirm' })}>{t('abuse.actions.confirm')}</Button> : null}
        {can('reject') ? <Button size="xs" variant="default" disabled={busy} onClick={() => onRun({ action: 'reject' })}>{t('abuse.actions.reject')}</Button> : null}
        {can('close') ? <Button size="xs" variant="default" disabled={busy} onClick={() => onRun({ action: 'close' })}>{t('abuse.actions.close')}</Button> : null}
        <Button size="xs" variant="default" disabled={busy || !r.targetUserId} onClick={() => onRun({ action: 'freeze_evidence' })}>{t('abuse.actions.freeze_evidence')}</Button>
        {can('apply') ? (
          <>
            <Button size="xs" color="red" variant="light" disabled={busy} onClick={() => onRun({ action: 'apply_restriction', restriction: 'disable_user' })}>{t('abuse.actions.apply_disable')}</Button>
            <Button size="xs" color="red" variant="light" disabled={busy} onClick={() => onRun({ action: 'apply_restriction', restriction: 'revoke_subscription' })}>{t('abuse.actions.apply_revoke')}</Button>
          </>
        ) : null}
        {can('lift') ? <Button size="xs" color="green" variant="light" disabled={busy} onClick={() => onRun({ action: 'lift_restriction' })}>{t('abuse.actions.lift_restriction')}</Button> : null}
        {can('appeal') ? (
          <>
            <Button size="xs" variant="default" disabled={busy} onClick={() => onRun({ action: 'resolve_appeal', appealOutcome: 'upheld' })}>{t('abuse.actions.resolve_upheld')}</Button>
            <Button size="xs" color="green" variant="light" disabled={busy} onClick={() => onRun({ action: 'resolve_appeal', appealOutcome: 'overturned' })}>{t('abuse.actions.resolve_overturned')}</Button>
          </>
        ) : null}
        <Button size="xs" variant="subtle" disabled={busy || !note.trim()} onClick={() => onRun({ action: 'add_note' })}>{t('abuse.addNote')}</Button>
      </Group>

      <Box>
        <Text size="xs" fw={600} mb={6} style={{ color: MIST }}>{t('abuse.events')}</Text>
        {(r.events ?? []).map((e) => (
          <Box key={e.id} style={{ padding: '6px 0', borderTop: `1px solid ${HAIRLINE}` }}>
            <Text size="xs" style={{ color: SNOW }}>
              {new Date(e.at).toLocaleString()} · {e.action} · {e.actorKind} ({e.actorLabel})
            </Text>
            {e.note ? <Text size="xs" style={{ color: MIST, whiteSpace: 'pre-wrap' }}>{e.note}</Text> : null}
          </Box>
        ))}
      </Box>
    </Stack>
  );
}
