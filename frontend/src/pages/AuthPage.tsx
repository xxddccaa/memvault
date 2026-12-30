import { useEffect, useState, type FormEvent } from 'react';
import { Moon, Sun } from 'lucide-react';
import { ApiError } from '../api/client';
import type { AuthConfig, AuthRegisterResponse } from '../api/types';
import { USERNAME_REGEX } from '../lib/domain';
import { BrandMark } from '../components/ui/BrandMark';
import { Button } from '../components/ui/Button';
import { ErrorBanner } from '../components/ui/ErrorBanner';
import type { Theme } from '../hooks/useTheme';

export { BrandMark };

export interface AuthPageProps {
  authConfig: AuthConfig | undefined;
  isConfigLoading: boolean;
  isConfigError: boolean;
  configErrorMessage?: string;
  onRetryConfig: () => void;
  onLogin: (username: string, password: string) => Promise<unknown>;
  onRegister: (
    username: string,
    password: string,
    inviteCode?: string,
  ) => Promise<AuthRegisterResponse | unknown>;
  isSubmitting: boolean;
  theme: Theme;
  onToggleTheme: () => void;
}

function formatAuthError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'account_pending') {
      return '该账号正在等待管理员审批，请通过后再登录。';
    }
    if (err.code === 'account_disabled') {
      return '该账号已被管理员禁用，请联系管理员处理。';
    }
    return err.message;
  }
  return '操作失败，请稍后重试。';
}

export function AuthPage({
  authConfig,
  isConfigLoading,
  isConfigError,
  configErrorMessage,
  onRetryConfig,
  onLogin,
  onRegister,
  isSubmitting,
  theme,
  onToggleTheme,
}: AuthPageProps) {
  const isBootstrap = authConfig !== undefined && !authConfig.has_users;
  const canRegister = authConfig !== undefined && (authConfig.registration_enabled || isBootstrap);
  const inviteRequired = !isBootstrap && Boolean(authConfig?.invite_required);
  const approvalRequired = !isBootstrap && Boolean(authConfig?.approval_required);

  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [pendingNotice, setPendingNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!authConfig) {
      return;
    }
    if (!authConfig.has_users) {
      setMode('register');
    } else if (!authConfig.registration_enabled) {
      setMode('login');
    }
  }, [authConfig]);

  const effectiveMode: 'login' | 'register' = canRegister ? mode : 'login';

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setFormError(null);
    setPendingNotice(null);

    const trimmedUser = username.trim();
    if (trimmedUser.length < 3 || trimmedUser.length > 40 || !USERNAME_REGEX.test(trimmedUser)) {
      setFormError('用户名需为 3–40 位字母、数字、下划线、点或连字符。');
      return;
    }
    if (password.length < 8) {
      setFormError('密码长度至少为 8 位。');
      return;
    }
    if (effectiveMode === 'register' && password !== confirmPassword) {
      setFormError('两次输入的密码不一致。');
      return;
    }
    const trimmedInvite = inviteCode.trim();
    if (effectiveMode === 'register' && inviteRequired && !trimmedInvite) {
      setFormError('请输入管理员提供的推荐码。');
      return;
    }

    try {
      if (effectiveMode === 'register') {
        const result = await onRegister(
          trimmedUser,
          password,
          inviteRequired ? trimmedInvite : undefined,
        );
        if (
          result &&
          typeof result === 'object' &&
          'pending_approval' in result &&
          (result as AuthRegisterResponse).pending_approval
        ) {
          setPassword('');
          setConfirmPassword('');
          setInviteCode('');
          setMode('login');
          setPendingNotice('注册申请已提交，请等待管理员在后台审批通过后再登录。');
        }
      } else {
        await onLogin(trimmedUser, password);
      }
    } catch (err) {
      setFormError(formatAuthError(err));
    }
  };

  return (
    <div className="flex min-h-full flex-col bg-bg text-fg">
      <header className="flex h-12 items-center justify-between border-b border-border px-4">
        <div className="flex items-center gap-2 text-sm font-semibold tracking-tight text-fg">
          <BrandMark className="h-5 w-5" />
          <span>MemVault</span>
        </div>
        <Button
          variant="ghost"
          size="icon"
          onClick={onToggleTheme}
          aria-label={theme === 'dark' ? '切换浅色主题' : '切换深色主题'}
        >
          {theme === 'dark' ? (
            <Sun className="h-4 w-4" aria-hidden="true" />
          ) : (
            <Moon className="h-4 w-4" aria-hidden="true" />
          )}
        </Button>
      </header>

      <main className="flex flex-1 items-center justify-center p-4">
        <div className="w-full max-w-sm rounded-xl border border-border-strong bg-surface p-6">
          <div className="mb-6 flex items-center justify-between gap-2">
            <h1 className="text-lg font-semibold text-fg">
              {isBootstrap
                ? '初始化管理员'
                : effectiveMode === 'register'
                  ? inviteRequired
                    ? '受邀注册'
                    : '创建账号'
                  : '登录 MemVault'}
            </h1>
            {canRegister && !isBootstrap ? (
              <div className="inline-flex rounded-md border border-border bg-muted p-0.5" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveMode === 'login'}
                  onClick={() => {
                    setMode('login');
                    setFormError(null);
                  }}
                  className={`mv-interactive mv-touch-target inline-flex items-center justify-center rounded-sm px-2 py-1 text-xs font-medium ${
                    effectiveMode === 'login'
                      ? 'bg-surface text-fg shadow-xs'
                      : 'text-fg-muted hover:text-fg'
                  }`}
                >
                  登录
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveMode === 'register'}
                  onClick={() => {
                    setMode('register');
                    setFormError(null);
                    setPendingNotice(null);
                  }}
                  className={`mv-interactive mv-touch-target inline-flex items-center justify-center rounded-sm px-2 py-1 text-xs font-medium ${
                    effectiveMode === 'register'
                      ? 'bg-surface text-fg shadow-xs'
                      : 'text-fg-muted hover:text-fg'
                  }`}
                >
                  注册
                </button>
              </div>
            ) : null}
          </div>

          {isBootstrap ? (
            <p className="mb-4 rounded-md border border-accent-border bg-accent-subtle px-3 py-2 text-xs text-accent">
              当前实例尚无用户，注册首个账号后将自动成为管理员。
            </p>
          ) : null}

          {effectiveMode === 'register' && inviteRequired ? (
            <p className="mb-4 rounded-md border border-border bg-muted px-3 py-2 text-xs text-fg-secondary">
              {approvalRequired
                ? '仅支持凭管理员推荐码注册，提交后需等待管理员审批通过方可登录。'
                : '当前实例仅支持凭管理员推荐码注册。'}
            </p>
          ) : null}

          {pendingNotice ? (
            <div
              role="status"
              className="mb-4 rounded-md border border-success-border bg-success-subtle px-3 py-2 text-xs text-success"
            >
              {pendingNotice}
            </div>
          ) : null}

          {isConfigError ? (
            <ErrorBanner
              className="mb-4"
              message={configErrorMessage ?? '无法读取实例配置'}
              onRetry={onRetryConfig}
            />
          ) : null}

          {formError ? <ErrorBanner className="mb-4" message={formError} /> : null}

          <form onSubmit={handleSubmit} className="flex flex-col gap-4" noValidate>
            <div className="flex flex-col gap-1">
              <label htmlFor="auth-username" className="text-xs font-medium text-fg-secondary">
                用户名
              </label>
              <input
                id="auth-username"
                name="username"
                type="text"
                autoComplete="username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="3–40 位字母、数字、_ . -"
                disabled={isSubmitting || isConfigLoading}
                className="mv-touch-target h-9 w-full rounded-md border border-border-control bg-bg px-3 text-sm text-fg placeholder:text-fg-muted focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-accent disabled:opacity-50"
              />
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="auth-password" className="text-xs font-medium text-fg-secondary">
                密码
              </label>
              <input
                id="auth-password"
                name="password"
                type="password"
                autoComplete={effectiveMode === 'register' ? 'new-password' : 'current-password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="至少 8 位字符"
                disabled={isSubmitting || isConfigLoading}
                className="mv-touch-target h-9 w-full rounded-md border border-border-control bg-bg px-3 text-sm text-fg placeholder:text-fg-muted focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-accent disabled:opacity-50"
              />
            </div>

            {effectiveMode === 'register' ? (
              <div className="flex flex-col gap-1">
                <label
                  htmlFor="auth-confirm-password"
                  className="text-xs font-medium text-fg-secondary"
                >
                  确认密码
                </label>
                <input
                  id="auth-confirm-password"
                  name="confirmPassword"
                  type="password"
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="再次输入密码"
                  disabled={isSubmitting || isConfigLoading}
                  className="mv-touch-target h-9 w-full rounded-md border border-border-control bg-bg px-3 text-sm text-fg placeholder:text-fg-muted focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-accent disabled:opacity-50"
                />
              </div>
            ) : null}

            {effectiveMode === 'register' && inviteRequired ? (
              <div className="flex flex-col gap-1">
                <label htmlFor="auth-invite-code" className="text-xs font-medium text-fg-secondary">
                  推荐码
                </label>
                <input
                  id="auth-invite-code"
                  name="inviteCode"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  value={inviteCode}
                  onChange={(e) => setInviteCode(e.target.value)}
                  placeholder="例如 MV-XXXX-XXXX-XXXX-XXXX"
                  disabled={isSubmitting || isConfigLoading}
                  className="mv-touch-target h-9 w-full rounded-md border border-border-control bg-bg px-3 font-mono text-sm uppercase text-fg placeholder:font-sans placeholder:normal-case placeholder:text-fg-muted focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-accent disabled:opacity-50"
                />
              </div>
            ) : null}

            <Button
              type="submit"
              variant="primary"
              className="mt-2 h-9 w-full text-sm"
              loading={isSubmitting}
              disabled={isConfigLoading}
            >
              {effectiveMode === 'register'
                ? approvalRequired
                  ? '提交注册申请'
                  : '创建并进入'
                : '登录'}
            </Button>
          </form>

          {authConfig && !canRegister ? (
            <p className="mt-4 text-center text-xs text-fg-muted">
              当前实例已关闭公开注册。
            </p>
          ) : null}
        </div>
      </main>
    </div>
  );
}
