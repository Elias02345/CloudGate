import { Alert, Button, Card, Center, PasswordInput, Stack, TextInput, Title } from '@mantine/core';
import { useForm } from '@mantine/form';
import { IconAlertCircle } from '@tabler/icons-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';
import { useLogin, useMe } from '../api/auth.js';
import { ApiError } from '../api/client.js';
import { useSetupStatus } from '../api/setup.js';

/** The password was right, the second factor is missing or was not accepted. */
const TOTP_ERRORS: Record<string, string | null> = {
	TOTP_REQUIRED: null,
	TOTP_INVALID: 'login.totp_invalid',
	TOTP_REPLAY: 'login.totp_replay',
};

export function LoginPage() {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const location = useLocation();
	const { data: me } = useMe();
	const login = useLogin();
	const setupStatus = useSetupStatus();
	const [needTotp, setNeedTotp] = useState(false);

	// If already logged in, hop straight to the destination.
	useEffect(() => {
		if (me?.user) {
			const dest = me.user.must_change_password
				? '/password'
				: ((location.state as { from?: string })?.from ?? '/');
			navigate(dest, { replace: true });
		}
	}, [me, navigate, location.state]);

	// No admin exists yet — this install hasn't been set up, so there's
	// nothing to log in with. Send the visitor to /setup instead.
	useEffect(() => {
		if (setupStatus.data?.needs_setup) {
			navigate('/setup', { replace: true });
		}
	}, [setupStatus.data, navigate]);

	const form = useForm({
		initialValues: { email: '', password: '', totp_code: '' },
		validate: {
			email: (v) => (/^\S+@\S+\.\S+$/.test(v) ? null : t('login.invalid_email')),
			password: (v) => (v.length >= 1 ? null : t('login.password_required')),
			totp_code: (v) => (!needTotp || /^\d{6}$/.test(v) ? null : t('login.totp_format')),
		},
	});

	const onSubmit = form.onSubmit(async ({ email, password, totp_code }) => {
		try {
			const result = await login.mutateAsync({ email, password, ...(needTotp ? { totp_code } : {}) });
			const dest = result.must_change_password
				? '/password'
				: ((location.state as { from?: string })?.from ?? '/');
			navigate(dest, { replace: true });
		} catch (err) {
			// Other errors are surfaced via login.error below.
			if (err instanceof ApiError && err.code in TOTP_ERRORS) {
				setNeedTotp(true);
				form.setFieldValue('totp_code', '');
			}
		}
	});

	const errorText = (err: unknown): string | null => {
		if (!err) return null;
		if (!(err instanceof ApiError)) return t('login.unknown_error');
		if (err.code === 'AUTH_FAILED') return t('login.bad_credentials');
		if (err.code in TOTP_ERRORS) {
			const key = TOTP_ERRORS[err.code];
			return key ? t(key) : null;
		}
		return err.message;
	};
	const errMessage = errorText(login.error);

	return (
		<Center mih="calc(100dvh - 2 * var(--app-shell-header-offset, 56px) - 2 * var(--mantine-spacing-md))">
			<Card shadow="sm" radius="md" withBorder w="100%" maw={400}>
				<Stack>
					<Title order={3} ta="center">
						{t('login.title')}
					</Title>
					{errMessage && (
						<Alert color="red" icon={<IconAlertCircle size={18} />} title={t('login.failed')}>
							{errMessage}
						</Alert>
					)}
					<form onSubmit={onSubmit}>
						<Stack>
							<TextInput
								label={t('login.email')}
								placeholder="admin@cloudgate.local"
								{...form.getInputProps('email')}
								autoComplete="username"
								required
							/>
							<PasswordInput
								label={t('login.password')}
								{...form.getInputProps('password')}
								autoComplete="current-password"
								required
							/>
							{needTotp && (
								<TextInput
									label={t('login.totp_code')}
									description={t('login.totp_hint')}
									{...form.getInputProps('totp_code')}
									autoComplete="one-time-code"
									inputMode="numeric"
									maxLength={6}
									autoFocus
									required
								/>
							)}
							<Button type="submit" fullWidth loading={login.isPending}>
								{t('login.submit')}
							</Button>
						</Stack>
					</form>
				</Stack>
			</Card>
		</Center>
	);
}
