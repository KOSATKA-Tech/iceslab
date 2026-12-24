import { Anchor, Box, Paper, Stack, Text, Title } from '@mantine/core';
import { useTranslation } from 'react-i18next';

/** KOSATKA monitoring: Grafana is proxied behind the authenticated panel. */
export function MonitoringPage() {
  const { t } = useTranslation();
  const src = '/api/monitoring/grafana/d/kosatka-overview?orgId=1&kiosk&refresh=30s';
  return (
    <Stack gap="md" style={{ height: '100%' }}>
      <Box>
        <Title order={3}>{t('monitoring.title')}</Title>
        <Text size="sm" c="dimmed">{t('monitoring.subtitle')}</Text>
      </Box>
      <Paper withBorder radius="md" style={{ overflow: 'hidden', flex: 1, minHeight: 620 }}>
        <iframe
          title="KOSATKA Grafana"
          src={src}
          style={{ width: '100%', height: '100%', minHeight: 620, border: 0, display: 'block' }}
          referrerPolicy="same-origin"
        />
      </Paper>
      <Text size="xs" c="dimmed">
        {t('monitoring.directHint')}{' '}
        <Anchor href="/api/monitoring/grafana/" target="_blank" rel="noopener noreferrer">
          /api/monitoring/grafana/
        </Anchor>
      </Text>
    </Stack>
  );
}
