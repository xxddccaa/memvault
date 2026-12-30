import { useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  Activity,
  BookOpen,
  FlaskConical,
  KeyRound,
  LogOut,
  Menu,
  Moon,
  ShieldCheck,
  Sun,
  X,
} from 'lucide-react';
import { ApiError } from './api/client';
import type { User } from './api/types';
import { useAuth, useAuthConfig } from './hooks/useAuth';
import { useTheme, type Theme } from './hooks/useTheme';
import { Badge } from './components/ui/Badge';
import { BrandMark } from './components/ui/BrandMark';
import { Button } from './components/ui/Button';
import { ErrorBanner } from './components/ui/ErrorBanner';
import { useFocusIsolation } from './components/ui/Modal';
import { Skeleton } from './components/ui/Skeleton';
import { ToastProvider, useToast } from './components/ui/Toast';
import { AuthPage } from './pages/AuthPage';
import { WorkspacePage } from './pages/WorkspacePage';
import { RecallPlaygroundPage } from './pages/RecallPlaygroundPage';
import { TokensPage } from './pages/TokensPage';
import { ActivityPage } from './pages/ActivityPage';
import { AdminPage } from './pages/AdminPage';

type NavKey = 'workspace' | 'recall' | 'tokens' | 'activity' | 'admin';

const NAV_ITEMS: ReadonlyArray<{
  key: NavKey;
  label: string;
  adminOnly?: boolean;
  icon: (props: { className?: string }) => ReactNode;
}> = [
  { key: 'workspace', label: '工作台', icon: ({ className }) => <BookOpen className={className} aria-hidden="true" /> },
  { key: 'recall', label: '召回测试', icon: ({ className }) => <FlaskConical className={className} aria-hidden="true" /> },
  { key: 'tokens', label: 'Token 与接入', icon: ({ className }) => <KeyRound className={className} aria-hidden="true" /> },
  { key: 'activity', label: '调用日志', icon: ({ className }) => <Activity className={className} aria-hidden="true" /> },
  { key: 'admin', label: '用户与邀请', adminOnly: true, icon: ({ className }) => <ShieldCheck className={className} aria-hidden="true" /> },
];

function createAppQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: 1,
        // Keep private queries off blind focus refetches; useAuth explicitly revalidates /auth/me on focus/visibility/storage first.
        refetchOnWindowFocus: false,
      },
      // Never queue offline writes for silent replay on reconnect under a potentially switched account.
      mutations: {
        networkMode: 'always',
      },
    },
  });
}

interface AuthenticatedShellProps {
  user: User;
  publicUrl?: string;
  theme: Theme;
  onToggleTheme: () => void;
  onLogout: () => Promise<void>;
  isLoggingOut: boolean;
  sessionError?: Error | null;
  onRetrySession?: () => void;
}

function AuthenticatedShell({
  user,
  publicUrl,
  theme,
  onToggleTheme,
  onLogout,
  isLoggingOut,
  sessionError,
  onRetrySession,
}: AuthenticatedShellProps) {
  const { pushToast } = useToast();
  const [activeNav, setActiveNav] = useState<NavKey>('workspace');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [targetMemoryId, setTargetMemoryId] = useState<string | null>(null);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const { rootRef: mobileNavRootRef, panelRef: mobileNavPanelRef } = useFocusIsolation<
    HTMLDivElement,
    HTMLElement
  >(mobileNavOpen, () => setMobileNavOpen(false));

  useEffect(() => {
    if (!mobileNavOpen || typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mql = window.matchMedia('(min-width: 768px)');
    const onChange = () => {
      if (mql.matches) {
        setMobileNavOpen(false);
      }
    };
    onChange();
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange);
      return () => mql.removeEventListener('change', onChange);
    }
    mql.addListener?.(onChange);
    return () => mql.removeListener?.(onChange);
  }, [mobileNavOpen]);

  const handleLogout = async () => {
    setLogoutError(null);
    try {
      await onLogout();
    } catch (err) {
      const message = err instanceof ApiError ? err.message : '退出登录失败，请重试';
      setLogoutError(message);
      pushToast(message, 'error');
    }
  };

  const handleOpenMemoryFromRecall = (id: string) => {
    setTargetMemoryId(id);
    setActiveNav('workspace');
  };

  const renderSidebarContent = (onNavigate?: () => void) => (
    <div className="flex h-full flex-col justify-between bg-muted">
      <div className="flex flex-col gap-4 p-3">
        <div className="flex h-8 items-center justify-between px-2">
          <div className="flex items-center gap-2 text-sm font-semibold tracking-tight text-fg">
            <BrandMark className="h-5 w-5" />
            <span>MemVault</span>
          </div>
          {onNavigate ? (
            <button
              type="button"
              onClick={onNavigate}
              aria-label="关闭导航菜单"
              className="mv-interactive mv-touch-target flex h-8 w-8 items-center justify-center rounded-md text-fg-muted hover:bg-surface-hover hover:text-fg md:hidden"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          ) : null}
        </div>

        <nav aria-label="主导航" className="flex flex-col gap-1">
          {NAV_ITEMS.filter((item) => !item.adminOnly || Boolean(user.is_admin)).map((item) => {
            const active = activeNav === item.key;
            return (
              <button
                key={item.key}
                type="button"
                aria-current={active ? 'page' : undefined}
                onClick={() => {
                  setActiveNav(item.key);
                  onNavigate?.();
                }}
                className={`mv-interactive mv-touch-target flex items-center gap-2 rounded-md px-2.5 py-2 text-left text-xs font-medium ${
                  active
                    ? 'bg-surface text-fg shadow-xs'
                    : 'text-fg-secondary hover:bg-surface-hover hover:text-fg'
                }`}
              >
                {item.icon({
                  className: `h-4 w-4 shrink-0 ${active ? 'text-accent' : 'text-fg-muted'}`,
                })}
                <span className="truncate">{item.label}</span>
              </button>
            );
          })}
        </nav>
      </div>

      <div className="flex flex-col gap-1 border-t border-border p-3">
        <div className="mb-1 flex items-center gap-1.5 px-2 text-xs text-fg-muted">
          <span className="truncate font-mono">{user.username}</span>
          {user.is_admin ? <Badge tone="accent">管理员</Badge> : null}
        </div>
        <button
          type="button"
          onClick={onToggleTheme}
          className="mv-interactive mv-touch-target flex items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-fg-secondary hover:bg-surface-hover hover:text-fg"
        >
          {theme === 'dark' ? (
            <Sun className="h-3.5 w-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
          ) : (
            <Moon className="h-3.5 w-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
          )}
          <span>{theme === 'dark' ? '浅色主题' : '深色主题'}</span>
        </button>
        <button
          type="button"
          disabled={isLoggingOut}
          onClick={() => void handleLogout()}
          className="mv-interactive mv-touch-target flex items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-fg-secondary hover:bg-surface-hover hover:text-fg disabled:opacity-50"
        >
          <LogOut className="h-3.5 w-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
          <span>退出登录</span>
        </button>
      </div>
    </div>
  );

  return (
    <div className="flex h-full min-h-0 w-full flex-col bg-bg md:flex-row">
      {/* Desktop navigation rail */}
      <aside className="hidden h-full w-48 shrink-0 border-r border-border md:block">
        {renderSidebarContent()}
      </aside>

      {/* Mobile top bar */}
      <header className="flex h-12 shrink-0 items-center justify-between border-b border-border bg-muted px-3 md:hidden">
        <div className="flex items-center gap-2">
          <Button
            variant="ghost"
            size="icon"
            onClick={() => setMobileNavOpen(true)}
            aria-label="打开导航菜单"
          >
            <Menu className="h-4 w-4" aria-hidden="true" />
          </Button>
          <BrandMark className="h-5 w-5" />
          <span className="text-sm font-semibold tracking-tight text-fg">MemVault</span>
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

      {/* Mobile navigation drawer portaled to body so inert isolates #root without trapping the drawer */}
      {mobileNavOpen && typeof document !== 'undefined'
        ? createPortal(
            <div ref={mobileNavRootRef} className="fixed inset-0 z-50 flex md:hidden" role="presentation">
              <div
                className="mv-scrim fixed inset-0"
                aria-hidden="true"
                onClick={() => setMobileNavOpen(false)}
              />
              <aside
                ref={mobileNavPanelRef}
                role="dialog"
                aria-modal="true"
                aria-label="主导航菜单"
                tabIndex={-1}
                className="mv-drawer relative z-10 h-full w-60 max-w-[80vw] border-r border-border-strong bg-muted outline-none"
              >
                {renderSidebarContent(() => setMobileNavOpen(false))}
              </aside>
            </div>,
            document.body,
          )
        : null}

      {/* Main view */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {sessionError ? (
          <section
            aria-label="会话校验状态"
            className="shrink-0 border-b border-border bg-bg px-4 py-2"
          >
            <ErrorBanner
              message={sessionError.message || '会话校验失败，请重试'}
              onRetry={onRetrySession}
            />
          </section>
        ) : null}
        {logoutError ? (
          <div className="shrink-0 border-b border-border bg-bg px-4 py-2">
            <ErrorBanner
              message={`退出登录失败：${logoutError}`}
              onRetry={() => void handleLogout()}
            />
          </div>
        ) : null}
        <main className="min-h-0 min-w-0 flex-1 overflow-hidden">
          {activeNav === 'workspace' ? (
            <WorkspacePage
              initialMemoryId={targetMemoryId}
              onConsumeInitialMemory={() => setTargetMemoryId(null)}
              hasSessionError={Boolean(sessionError)}
            />
          ) : activeNav === 'recall' ? (
            <RecallPlaygroundPage onOpenMemory={handleOpenMemoryFromRecall} />
          ) : activeNav === 'tokens' ? (
            <TokensPage publicUrl={publicUrl} />
          ) : activeNav === 'admin' && user.is_admin ? (
            <AdminPage currentUserId={user.id} />
          ) : (
            <ActivityPage />
          )}
        </main>
      </div>
    </div>
  );
}

function MemVaultShell() {
  const { theme, toggleTheme } = useTheme();
  const { pushToast } = useToast();
  const auth = useAuth({
    onSessionExpired: () => {
      pushToast('登录已过期，请重新登录', 'warning');
    },
    onSessionChanged: () => {
      pushToast('会话账号已变更，已重新加载', 'info');
    },
  });
  const authConfigQuery = useAuthConfig();

  if (auth.isLoading && !auth.user) {
    return (
      <div className="flex h-full items-center justify-center bg-bg p-6">
        <div className="flex w-64 flex-col gap-3" role="status" aria-label="正在检查登录状态">
          <Skeleton className="h-5 w-28" />
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-5/6" />
        </div>
      </div>
    );
  }

  if (auth.isError && !auth.user) {
    return (
      <div className="flex h-full items-center justify-center bg-bg p-6">
        <div className="w-full max-w-md">
          <ErrorBanner
            message={auth.error?.message ?? '无法连接 MemVault 服务'}
            onRetry={() => void auth.refetchSession()}
          />
        </div>
      </div>
    );
  }

  if (!auth.user) {
    return (
      <AuthPage
        authConfig={authConfigQuery.data}
        isConfigLoading={authConfigQuery.isLoading}
        isConfigError={authConfigQuery.isError}
        configErrorMessage={authConfigQuery.error?.message}
        onRetryConfig={() => void authConfigQuery.refetch()}
        onLogin={(username, password) => auth.login({ username, password })}
        onRegister={(username, password, inviteCode) =>
          auth.register({ username, password, inviteCode })
        }
        isSubmitting={auth.isLoggingIn || auth.isRegistering}
        theme={theme}
        onToggleTheme={toggleTheme}
      />
    );
  }

  const sessionKey = `${auth.user.id}:${auth.sessionVersion}`;
  // Preserve the mounted shell and open drafts during transient verification failures.
  const sessionError = auth.verificationError ?? (auth.isError ? auth.error : null);

  return (
    <AuthenticatedShell
      key={sessionKey}
      user={auth.user}
      publicUrl={authConfigQuery.data?.public_url}
      theme={theme}
      onToggleTheme={toggleTheme}
      onLogout={auth.logout}
      isLoggingOut={auth.isLoggingOut}
      sessionError={sessionError}
      onRetrySession={() => void auth.refetchSession()}
    />
  );
}

export function App({ queryClient }: { queryClient?: QueryClient }) {
  const [client] = useState(() => queryClient ?? createAppQueryClient());

  return (
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemVaultShell />
      </ToastProvider>
    </QueryClientProvider>
  );
}

export default App;
