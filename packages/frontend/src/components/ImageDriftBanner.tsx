import { Alert, Button, Code, Group, List, Stack, Text } from '@mantine/core';
import { IconAlertTriangle, IconCheck, IconCopy } from '@tabler/icons-react';
import { useTranslation } from 'react-i18next';
import { useUpdateStatus } from '../api/updates.js';
import { CopyButton } from './CopyButton.js';

const COMPOSE_COMMAND = 'docker compose pull && docker compose up -d';
const INSTALLER_COMMAND =
	'bash -c "$(curl -fsSL https://raw.githubusercontent.com/Elias02345/CloudGate/main/install/lxc-install.sh)"';

function CommandLine({ command }: { command: string }) {
	const { t } = useTranslation();
	return (
		<Group gap="xs" wrap="nowrap" align="center" style={{ minWidth: 0 }}>
			{/* minWidth 0: without it the long installer line sets the width of
			    the whole alert and pushes the text and buttons off-screen. */}
			<Code block style={{ flex: 1, minWidth: 0, overflowX: 'auto', whiteSpace: 'pre' }}>
				{command}
			</Code>
			<CopyButton value={command} timeout={1500}>
				{({ copied, copy }) => (
					<Button
						variant="light"
						size="xs"
						onClick={copy}
						leftSection={copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
					>
						{copied ? t('donate.copied') : t('donate.copy')}
					</Button>
				)}
			</CopyButton>
		</Group>
	);
}

/**
 * Shown on every page while the running container image predates a fix that
 * only a new image can deliver (backend: services/image-drift.ts). A self-update
 * replaces the application but not the nginx configs and service scripts baked
 * into the image — this is the one place an operator who only ever updates in
 * the app learns that, and what to run. It disappears by itself once the new
 * image runs, because the check then finds nothing.
 */
export function ImageDriftBanner() {
	const { t } = useTranslation();
	const { data } = useUpdateStatus();
	const drift = data?.image_drift;
	if (!drift?.stale || drift.codes.length === 0) return null;

	return (
		<Alert
			styles={{ body: { minWidth: 0 }, wrapper: { minWidth: 0 } }}
			color="orange"
			variant="light"
			icon={<IconAlertTriangle size={20} />}
			title={t('image_drift.title')}
			mb="md"
			data-testid="image-drift-banner"
		>
			<Stack gap="xs" style={{ minWidth: 0 }}>
				<Text size="sm">{t('image_drift.intro')}</Text>
				<List size="sm" spacing={2}>
					{drift.codes.map((code) => (
						<List.Item key={code}>{t(`image_drift.problem.${code}`)}</List.Item>
					))}
				</List>
				{data?.updates_disabled ? (
					<Text size="sm">{t('image_drift.platform')}</Text>
				) : (
					<>
						<Text size="sm" fw={500}>
							{t('image_drift.compose')}
						</Text>
						<CommandLine command={COMPOSE_COMMAND} />
						<Text size="sm" fw={500}>
							{t('image_drift.installer')}
						</Text>
						<CommandLine command={INSTALLER_COMMAND} />
					</>
				)}
				<Text size="xs" c="dimmed">
					{t('image_drift.data_safe')}
				</Text>
			</Stack>
		</Alert>
	);
}
