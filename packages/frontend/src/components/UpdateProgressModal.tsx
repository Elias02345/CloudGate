/**
 * Interactive in-app update flow.
 *
 * One modal that follows an update from download to the restarted backend:
 * download → verify → hand-off to /app/bin/apply-update.sh → restart → result.
 *
 * It only polls: /api/health for the running version, /api/updates for the
 * progress, /api/updates/last for the result apply-update.sh recorded. The
 * backend goes away in the middle of this, so nothing here depends on a
 * connection staying open. How the update ended is decided in
 * api/update-outcome.ts.
 */

import {
	ActionIcon,
	Alert,
	Anchor,
	Badge,
	Box,
	Button,
	Card,
	Code,
	Collapse,
	Divider,
	Group,
	Modal,
	Progress,
	ScrollArea,
	Stack,
	Text,
	Title,
} from '@mantine/core';
import {
	IconAlertTriangle,
	IconArrowUp,
	IconCheck,
	IconChevronDown,
	IconChevronUp,
	IconCircleCheck,
	IconCircleX,
	IconLoader2,
	IconReload,
	IconTerminal2,
} from '@tabler/icons-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { decideOutcome, isUpdateRunning } from '../api/update-outcome.js';
import {
	fetchLastUpdate,
	fetchUpdateLog,
	fetchUpdateStatus,
	pingHealth,
	type UpdateStep,
} from '../api/updates.js';
import { Tooltip } from './Tooltip.js';
import './onboarding/animations/animations.css';

interface UpdateProgressModalProps {
	opened: boolean;
	onClose: () => void;
	/** Version we're trying to install. Used for success/failure version comparison. */
	targetVersion: string;
	/** Version we started from. */
	startingVersion: string;
	/** Set when the backend refused or aborted the install request. */
	installError?: string | null;
}

const POLL_MS = 1500;
/**
 * Without any result after this long, say so instead of spinning forever. The
 * slowest legitimate path (big download on a slow line, 3 min migration limit,
 * 1 min health check) stays well below it.
 */
const GIVE_UP_MS = 30 * 60 * 1000;
/**
 * The old version is back, no install is running and nothing was recorded: the
 * container was restarted mid-update. A rollback writes its marker within
 * seconds of restarting the backend, so waiting longer than this is pointless.
 */
const INTERRUPTED_MS = 60 * 1000;

/** Ordered list of stages shown in the UI. */
const STAGES: { id: UpdateStep; i18nKey: string }[] = [
	{ id: 'acquire_lock', i18nKey: 'update_modal.stage_lock' },
	{ id: 'download_archive', i18nKey: 'update_modal.stage_download' },
	{ id: 'download_sha', i18nKey: 'update_modal.stage_sha' },
	{ id: 'download_sig', i18nKey: 'update_modal.stage_sig' },
	{ id: 'verify_sha', i18nKey: 'update_modal.stage_verify_sha' },
	{ id: 'verify_gpg', i18nKey: 'update_modal.stage_verify_gpg' },
	{ id: 'spawn_apply', i18nKey: 'update_modal.stage_spawn' },
	{ id: 'apply_running', i18nKey: 'update_modal.stage_apply' },
	{ id: 'done', i18nKey: 'update_modal.stage_done' },
];

const STAGE_ORDER: UpdateStep[] = STAGES.map((s) => s.id);

type Phase =
	| 'connecting' // nothing heard from the backend yet
	| 'streaming' // backend reachable, install in progress
	| 'reconnecting' // backend down, waiting for the restart
	| 'success'
	| 'rolled_back'
	| 'failed'
	| 'unknown'; // no result (GIVE_UP_MS, INTERRUPTED_MS)

interface InternalProgress {
	step: UpdateStep | null;
	step_label: string | null;
	overall_progress: number;
	download_bytes: number | null;
	download_total: number | null;
}

const INITIAL_PROGRESS: InternalProgress = {
	step: 'acquire_lock',
	step_label: 'Starting…',
	overall_progress: 0,
	download_bytes: null,
	download_total: null,
};

export function UpdateProgressModal({
	opened,
	onClose,
	targetVersion,
	startingVersion,
	installError = null,
}: UpdateProgressModalProps) {
	const { t } = useTranslation();
	const [progress, setProgress] = useState<InternalProgress>(INITIAL_PROGRESS);
	const [phase, setPhase] = useState<Phase>('connecting');
	const [logLines, setLogLines] = useState<string[]>([]);
	const [reason, setReason] = useState<string | null>(null);
	const [terminalOpen, setTerminalOpen] = useState(false);
	const [autoReloadIn, setAutoReloadIn] = useState<number | null>(null);
	const [spawnedAt, setSpawnedAt] = useState<number | null>(null);
	const logScrollRef = useRef<HTMLDivElement>(null);

	// Reset when the modal closes
	useEffect(() => {
		if (!opened) {
			setProgress(INITIAL_PROGRESS);
			setPhase('connecting');
			setLogLines([]);
			setReason(null);
			setAutoReloadIn(null);
			setSpawnedAt(null);
		}
	}, [opened]);

	// The install request itself was refused or aborted.
	useEffect(() => {
		if (!opened || !installError) return;
		setReason(installError);
		setPhase('failed');
	}, [opened, installError]);

	// Follow the update until there is a result.
	useEffect(() => {
		if (!opened || installError) return;
		let cancelled = false;

		const follow = async () => {
			const startedAt = Date.now();
			let previousMarker: string | null | undefined;
			let runSeen = false;
			let idleSince: number | null = null;

			while (!cancelled) {
				if (previousMarker === undefined) {
					previousMarker = await fetchLastUpdate()
						.then((m) => m?.started_at ?? null)
						.catch(() => undefined);
				}

				const health = await pingHealth(1500);
				if (cancelled) return;

				if (!health) {
					if (runSeen) setPhase('reconnecting');
				} else {
					const [status, marker] = await Promise.all([
						fetchUpdateStatus().catch(() => null),
						fetchLastUpdate().catch(() => null),
					]);
					if (cancelled) return;

					if (status && isUpdateRunning(status)) {
						runSeen = true;
						idleSince = null;
						setPhase('streaming');
						setProgress((prev) => ({
							step: status.step ?? prev.step,
							step_label: status.step_label ?? prev.step_label,
							overall_progress: Math.max(prev.overall_progress, status.overall_progress ?? 0),
							download_bytes: status.download_bytes ?? null,
							download_total: status.download_total ?? null,
						}));
						if (status.step === 'apply_running') setSpawnedAt((at) => at ?? Date.now());
					} else if (status && runSeen) {
						idleSince ??= Date.now();
					}

					const outcome = decideOutcome({
						runningVersion: health.version,
						startingVersion,
						marker,
						previousMarker,
						status,
						runSeen,
					});
					if (outcome) {
						await finish(outcome.phase, 'reason' in outcome ? outcome.reason : null);
						return;
					}
				}

				const interrupted = idleSince !== null && Date.now() - idleSince > INTERRUPTED_MS;
				if (interrupted || Date.now() - startedAt > GIVE_UP_MS) {
					await finish('unknown', null);
					return;
				}
				await sleep(POLL_MS);
			}
		};

		const finish = async (result: Phase, why: string | null) => {
			setReason(why);
			setPhase(result);
			if (result === 'success') {
				setProgress((p) => ({ ...p, overall_progress: 100, step: 'done', step_label: null }));
			}
			// What apply-update.sh did while the backend was down.
			const log = await fetchUpdateLog(300).catch(() => ({ lines: [], byte_offset: 0 }));
			if (cancelled) return;
			setLogLines(log.lines);
			if (result !== 'success' && log.lines.length > 0) setTerminalOpen(true);
		};

		void follow();
		return () => {
			cancelled = true;
		};
	}, [opened, installError, startingVersion]);

	// Wall-clock interpolation between spawn_apply (~65%) and apply_running (~95%)
	useEffect(() => {
		if (phase !== 'reconnecting' && phase !== 'streaming') return;
		if (progress.step !== 'apply_running' && progress.step !== 'spawn_apply') return;
		const interval = setInterval(() => {
			const start = spawnedAt ?? Date.now();
			const elapsed = (Date.now() - start) / 1000; // seconds
			// Estimate apply takes ~75s; cap at 95%.
			const interpolated = Math.min(95, 65 + (elapsed / 75) * 30);
			setProgress((prev) => ({
				...prev,
				overall_progress: Math.max(prev.overall_progress, Math.round(interpolated)),
			}));
		}, 500);
		return () => clearInterval(interval);
	}, [phase, progress.step, spawnedAt]);

	// Auto-reload countdown after success
	useEffect(() => {
		if (phase !== 'success') return;
		setAutoReloadIn(5);
		const tick = setInterval(() => {
			setAutoReloadIn((n) => {
				if (n === null) return null;
				if (n <= 1) {
					window.location.reload();
					return 0;
				}
				return n - 1;
			});
		}, 1000);
		return () => clearInterval(tick);
	}, [phase]);

	// Auto-scroll terminal to bottom
	// biome-ignore lint/correctness/useExhaustiveDependencies: only the length change matters here
	useEffect(() => {
		if (logScrollRef.current) {
			logScrollRef.current.scrollTop = logScrollRef.current.scrollHeight;
		}
	}, [logLines.length]);

	// ---------------------------------------------------------------------
	// Derived view-model
	// ---------------------------------------------------------------------

	const currentStageIdx = progress.step ? STAGE_ORDER.indexOf(progress.step) : 0;
	const downloadHuman = useMemo(() => {
		if (progress.download_bytes === null) return null;
		const fmt = (n: number): string =>
			n < 1024
				? `${n} B`
				: n < 1024 * 1024
					? `${(n / 1024).toFixed(1)} KB`
					: `${(n / 1024 / 1024).toFixed(2)} MB`;
		if (progress.download_total) {
			return `${fmt(progress.download_bytes)} / ${fmt(progress.download_total)}`;
		}
		return fmt(progress.download_bytes);
	}, [progress.download_bytes, progress.download_total]);

	const isTerminal =
		phase === 'success' || phase === 'failed' || phase === 'rolled_back' || phase === 'unknown';
	const headerIcon =
		phase === 'success' ? (
			<IconCircleCheck size={28} color="#22c55e" />
		) : phase === 'failed' ? (
			<IconCircleX size={28} color="#ef4444" />
		) : phase === 'rolled_back' || phase === 'unknown' ? (
			<IconAlertTriangle size={28} color="#f59e0b" />
		) : (
			<IconArrowUp size={28} color="#ff6620" className="cg-anim-pulse" />
		);

	const headerColor =
		phase === 'success'
			? 'green'
			: phase === 'failed'
				? 'red'
				: phase === 'rolled_back' || phase === 'unknown'
					? 'orange'
					: 'cg-orange';

	const phaseLabel =
		phase === 'connecting'
			? t('update_modal.phase_connecting')
			: phase === 'streaming'
				? t('update_modal.phase_streaming')
				: phase === 'reconnecting'
					? t('update_modal.phase_reconnecting')
					: phase === 'success'
						? t('update_modal.phase_success')
						: phase === 'rolled_back'
							? t('update_modal.phase_rolled_back')
							: phase === 'unknown'
								? t('update_modal.phase_unknown')
								: t('update_modal.phase_failed');

	// ---------------------------------------------------------------------

	return (
		<Modal
			opened={opened}
			onClose={isTerminal ? onClose : () => {}}
			withCloseButton={isTerminal}
			closeOnClickOutside={false}
			closeOnEscape={isTerminal}
			size="xl"
			centered
			padding="lg"
			title={
				<Group gap="sm">
					{headerIcon}
					<div>
						<Title order={3}>
							{phase === 'success'
								? t('update_modal.title_success', { version: targetVersion })
								: phase === 'failed'
									? t('update_modal.title_failed')
									: phase === 'rolled_back'
										? t('update_modal.title_rolled_back')
										: phase === 'unknown'
											? t('update_modal.title_unknown')
											: t('update_modal.title_installing', { version: targetVersion })}
						</Title>
						<Text size="xs" c="dimmed">
							{t('update_modal.from_to', { from: startingVersion, to: targetVersion })}
						</Text>
					</div>
				</Group>
			}
		>
			<Stack gap="md">
				{/* Phase badge + progress bar */}
				<Stack gap={4}>
					<Group justify="space-between">
						<Badge color={headerColor} variant="light" size="lg">
							{phaseLabel}
						</Badge>
						<Text size="sm" c="dimmed">
							{progress.overall_progress}%
						</Text>
					</Group>
					<Progress
						value={progress.overall_progress}
						color={
							phase === 'success'
								? 'green'
								: phase === 'failed' || phase === 'rolled_back'
									? 'red'
									: phase === 'unknown'
										? 'orange'
										: 'cg-orange'
						}
						animated={!isTerminal}
						size="lg"
						radius="md"
					/>
					{progress.step_label && (
						<Text size="sm" mt={4}>
							{progress.step_label}
							{downloadHuman && (
								<Text component="span" c="dimmed" ml="xs">
									({downloadHuman})
								</Text>
							)}
						</Text>
					)}
				</Stack>

				{/* Phase-specific cards */}
				{phase === 'success' && (
					<Alert color="green" icon={<IconCircleCheck size={20} />} title={t('update_modal.success_title')}>
						<Stack gap="xs">
							<Text size="sm">{t('update_modal.success_body', { version: targetVersion })}</Text>
							<Group>
								<Button
									leftSection={<IconReload size={16} />}
									onClick={() => window.location.reload()}
									color="green"
								>
									{autoReloadIn !== null
										? t('update_modal.reload_in', { seconds: autoReloadIn })
										: t('update_modal.reload_now')}
								</Button>
							</Group>
						</Stack>
					</Alert>
				)}

				{phase === 'rolled_back' && (
					<Alert
						color="orange"
						icon={<IconAlertTriangle size={20} />}
						title={t('update_modal.rolled_back_title')}
					>
						<Stack gap="xs">
							<Text size="sm">{t('update_modal.rolled_back_body')}</Text>
							{reason && <Code block>{reason}</Code>}
						</Stack>
					</Alert>
				)}

				{phase === 'failed' && (
					<Alert color="red" icon={<IconCircleX size={20} />} title={t('update_modal.failed_title')}>
						<Stack gap="xs">
							<Text size="sm">{t('update_modal.failed_body')}</Text>
							{reason && <Code block>{reason}</Code>}
						</Stack>
					</Alert>
				)}

				{phase === 'unknown' && (
					<Alert
						color="orange"
						icon={<IconAlertTriangle size={20} />}
						title={t('update_modal.unknown_title')}
					>
						<Text size="sm">{t('update_modal.unknown_body')}</Text>
					</Alert>
				)}

				{/* Stage list */}
				<Card withBorder padding="sm">
					<Stack gap={6}>
						{STAGES.map((stage, idx) => {
							const isDone = idx < currentStageIdx || phase === 'success';
							const isCurrent = idx === currentStageIdx && !isTerminal;
							const isUpcoming = idx > currentStageIdx && !isTerminal;
							return (
								<Group key={stage.id} gap="xs" wrap="nowrap">
									{isDone ? (
										<IconCheck size={16} color="#22c55e" />
									) : isCurrent ? (
										<IconLoader2 size={16} color="#ff6620" className="cg-anim-spin" />
									) : (
										<Box
											w={16}
											h={16}
											style={{ borderRadius: 8, border: '1.5px solid var(--mantine-color-gray-5)' }}
										/>
									)}
									<Text
										size="sm"
										c={isDone ? undefined : isCurrent ? undefined : 'dimmed'}
										fw={isCurrent ? 600 : 400}
									>
										{t(stage.i18nKey)}
									</Text>
								</Group>
							);
						})}
					</Stack>
				</Card>

				{/* Collapsible terminal */}
				<Card withBorder padding={0}>
					<Group
						justify="space-between"
						px="md"
						py="xs"
						style={{
							cursor: 'pointer',
							borderBottom: terminalOpen ? '1px solid var(--mantine-color-gray-3)' : 'none',
						}}
						// biome-ignore lint/a11y/useSemanticElements: needs Mantine's Group flex layout, not a <button>'s box model — role/tabIndex/onKeyDown make it keyboard-operable without changing the visual design
						role="button"
						tabIndex={0}
						aria-expanded={terminalOpen}
						onClick={() => setTerminalOpen((v) => !v)}
						onKeyDown={(e) => {
							if (e.key === 'Enter' || e.key === ' ') {
								e.preventDefault();
								setTerminalOpen((v) => !v);
							}
						}}
					>
						<Group gap="xs">
							<IconTerminal2 size={16} />
							<Text size="sm" fw={500}>
								{t('update_modal.terminal_toggle')}
							</Text>
							<Badge size="xs" variant="light" color="gray">
								{logLines.length}
							</Badge>
						</Group>
						<ActionIcon variant="subtle" size="sm" aria-hidden="true" tabIndex={-1}>
							{terminalOpen ? <IconChevronUp size={14} /> : <IconChevronDown size={14} />}
						</ActionIcon>
					</Group>
					<Collapse expanded={terminalOpen}>
						<ScrollArea h={260} viewportRef={logScrollRef}>
							<Box
								p="sm"
								style={{
									fontFamily: 'monospace',
									fontSize: 12,
									background: 'var(--mantine-color-dark-8, #1a1b1e)',
									color: 'var(--mantine-color-gray-2, #e0e0e0)',
									minHeight: 260,
								}}
							>
								{logLines.length === 0 ? (
									<Text size="xs" c="dimmed">
										{t('update_modal.terminal_empty')}
									</Text>
								) : (
									logLines.map((line, i) => (
										// biome-ignore lint/suspicious/noArrayIndexKey: append-only log; index is a stable identity
										<div key={`${i}-${line.slice(0, 24)}`} style={{ whiteSpace: 'pre-wrap' }}>
											{line}
										</div>
									))
								)}
							</Box>
						</ScrollArea>
					</Collapse>
				</Card>

				{/* Footer hint */}
				{!isTerminal && (
					<Group justify="space-between" align="center">
						<Text size="xs" c="dimmed">
							{t('update_modal.no_close_hint')}
						</Text>
						{phase === 'reconnecting' && (
							<Tooltip label={t('update_modal.health_polling_hint')}>
								<Badge variant="dot" color="yellow">
									{t('update_modal.polling_health')}
								</Badge>
							</Tooltip>
						)}
					</Group>
				)}

				{isTerminal && phase !== 'success' && (
					<Group justify="flex-end">
						<Anchor href="/__recovery/" target="_blank" rel="noreferrer" size="sm">
							{t('update_modal.open_recovery')}
						</Anchor>
						<Button variant="default" onClick={onClose}>
							{t('common.close')}
						</Button>
					</Group>
				)}
			</Stack>
		</Modal>
	);
}

function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}
