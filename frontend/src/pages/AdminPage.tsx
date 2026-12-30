import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Ban,
  Check,
  CheckCircle2,
  Copy,
  KeyRound,
  Plus,
  ShieldCheck,
  Ticket,
  Trash2,
  UserCheck,
  UserX,
  Users,
} from 'lucide-react';
import { ApiError, api } from '../api/client';
import type {
  AdminUserItem,
  CreateInvitePayload,
  InviteCodeItem,
  UserStatus,
} from '../api/types';
import { copyToClipboard, formatTimestamp } from '../lib/domain';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { EmptyState } from '../components/ui/EmptyState';
import { ErrorBanner } from '../components/ui/ErrorBanner';
import { Modal } from '../components/ui/Modal';
import { TableSkeleton } from '../components/ui/Skeleton';
import { useToast } from '../components/ui/Toast';

export interface AdminPageProps {
  currentUserId: string;
}

type ExpiryPreset = '7' | '30' | '90' | 'never' | 'custom';
type UserFilter = 'all' | UserStatus;

const EXPIRY_OPTIONS: ReadonlyArray<{ value: ExpiryPreset; label: string }> = [
  { value: '7', label: '7 天' },
  { value: '30', label: '30 天' },
  { value: '90', label: '90 天' },
  { value: 'never', label: '永不过期' },
  { value: 'custom', label: '自定义天数' },
];

type PendingUserAction =
  | { kind: 'reject'; user: AdminUserItem }
  | { kind: 'disable'; user: AdminUserItem }
  | { kind: 'delete'; user: AdminUserItem }
  | { kind: 'reset-password'; user: AdminUserItem };

function getInviteStatus(invite: InviteCodeItem): {
  label: string;
  tone: 'success' | 'warning' | 'danger' | 'neutral';
} {
  if (invite.revoked_at !== null) {
    return { label: '已作废', tone: 'neutral' };
  }
  if (invite.is_expired) {
    return { label: '已过期', tone: 'danger' };
  }
  if (invite.is_exhausted) {
    return { label: '已用完', tone: 'warning' };
  }
  return { label: '有效', tone: 'success' };
}

function getUserStatusBadge(status: UserStatus): {
  label: string;
  tone: 'warning' | 'success' | 'danger';
} {
  if (status === 'pending') {
    return { label: '待审批', tone: 'warning' };
  }
  if (status === 'disabled') {
    return { label: '已禁用', tone: 'danger' };
  }
  return { label: '活跃', tone: 'success' };
}

export function AdminPage({ currentUserId }: AdminPageProps) {
  const queryClient = useQueryClient();
  const { pushToast } = useToast();

  const [note, setNote] = useState('');
  const [maxUses, setMaxUses] = useState('1');
  const [expiryPreset, setExpiryPreset] = useState<ExpiryPreset>('7');
  const [customDays, setCustomDays] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  // Plaintext invite codes stay strictly in local component state (never in React Query caches).
  const [recentInvite, setRecentInvite] = useState<{
    id: string;
    note: string | null;
    plaintext: string;
  } | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [revealingId, setRevealingId] = useState<string | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<InviteCodeItem | null>(null);
  const [userFilter, setUserFilter] = useState<UserFilter>('all');
  const [userActionTarget, setUserActionTarget] = useState<PendingUserAction | null>(null);
  // One-time temporary password stays strictly in local state (never cached in React Query).
  const [resetPasswordResult, setResetPasswordResult] = useState<{
    username: string;
    temporaryPassword: string;
  } | null>(null);

  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const invitesQuery = useQuery({
    queryKey: ['admin', 'invites'],
    queryFn: ({ signal }) => api.listAdminInvites(signal),
  });

  const usersQuery = useQuery({
    queryKey: ['admin', 'users'],
    queryFn: ({ signal }) => api.listAdminUsers(signal),
  });

  const invites = invitesQuery.data?.items ?? [];
  const users = usersQuery.data?.items ?? [];
  const pendingCount = usersQuery.data?.pending_count ?? 0;

  const activeInviteCount = useMemo(
    () =>
      invites.filter(
        (inv) => inv.revoked_at === null && !inv.is_expired && !inv.is_exhausted,
      ).length,
    [invites],
  );

  const filteredUsers = useMemo(() => {
    if (userFilter === 'all') {
      return users;
    }
    return users.filter((u) => u.status === userFilter);
  }, [userFilter, users]);

  const markCopied = (key: string) => {
    setCopiedId(key);
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = setTimeout(() => {
      setCopiedId((prev) => (prev === key ? null : prev));
    }, 1800);
  };

  const createInviteMutation = useMutation({
    mutationFn: (payload: CreateInvitePayload) => api.createAdminInvite(payload),
    onSuccess: (res) => {
      setNote('');
      setMaxUses('1');
      setExpiryPreset('7');
      setCustomDays('');
      setFormError(null);
      setRecentInvite({
        id: res.invite.id,
        note: res.invite.note,
        plaintext: res.plaintext_code,
      });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'invites'] });
      pushToast('推荐码已生成', 'success');
    },
    onError: (err) => {
      const message = err instanceof ApiError ? err.message : '生成推荐码失败';
      setFormError(message);
    },
  });

  const revokeInviteMutation = useMutation({
    mutationFn: (inviteId: string) => api.revokeAdminInvite(inviteId),
    onSuccess: (_res, inviteId) => {
      setRecentInvite((prev) => (prev?.id === inviteId ? null : prev));
      setRevokeTarget(null);
      void queryClient.invalidateQueries({ queryKey: ['admin', 'invites'] });
      pushToast('推荐码已作废', 'info');
    },
    onError: (err) => {
      pushToast(err instanceof ApiError ? err.message : '作废推荐码失败', 'error');
    },
  });

  const approveUserMutation = useMutation({
    mutationFn: (userId: string) => api.approveAdminUser(userId),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
      pushToast(`已批准用户 ${res.user.username}`, 'success');
    },
    onError: (err) => {
      pushToast(err instanceof ApiError ? err.message : '批准用户失败', 'error');
    },
  });

  const rejectUserMutation = useMutation({
    mutationFn: (userId: string) => api.rejectAdminUser(userId),
    onSuccess: () => {
      const username = userActionTarget?.user.username ?? '';
      setUserActionTarget(null);
      void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
      pushToast(username ? `已拒绝并移除申请 ${username}` : '已拒绝申请', 'info');
    },
    onError: (err) => {
      pushToast(err instanceof ApiError ? err.message : '拒绝申请失败', 'error');
    },
  });

  const disableUserMutation = useMutation({
    mutationFn: (userId: string) => api.disableAdminUser(userId),
    onSuccess: (res) => {
      setUserActionTarget(null);
      void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
      pushToast(`已禁用用户 ${res.user.username}`, 'warning');
    },
    onError: (err) => {
      pushToast(err instanceof ApiError ? err.message : '禁用用户失败', 'error');
    },
  });

  const enableUserMutation = useMutation({
    mutationFn: (userId: string) => api.enableAdminUser(userId),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
      pushToast(`已重新启用用户 ${res.user.username}`, 'success');
    },
    onError: (err) => {
      pushToast(err instanceof ApiError ? err.message : '启用用户失败', 'error');
    },
  });

  const deleteUserMutation = useMutation({
    mutationFn: (userId: string) => api.deleteAdminUser(userId),
    onSuccess: () => {
      const username = userActionTarget?.user.username ?? '';
      setUserActionTarget(null);
      void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
      pushToast(username ? `已永久删除用户 ${username}` : '用户已删除', 'info');
    },
    onError: (err) => {
      pushToast(err instanceof ApiError ? err.message : '删除用户失败', 'error');
    },
  });

  const resetUserPasswordMutation = useMutation({
    mutationFn: (userId: string) => api.resetAdminUserPassword(userId),
    onSuccess: (res) => {
      setUserActionTarget(null);
      setResetPasswordResult({
        username: res.user.username,
        temporaryPassword: res.temporary_password,
      });
      pushToast(`已重置 ${res.user.username} 的登录密码并使旧会话失效`, 'success');
    },
    onError: (err) => {
      pushToast(err instanceof ApiError ? err.message : '重置密码失败', 'error');
    },
  });

  const handleCreateInvite = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setFormError(null);

    const parsedUses = Number(maxUses.trim());
    if (!Number.isInteger(parsedUses) || parsedUses < 1 || parsedUses > 100) {
      setFormError('可用次数须为 1–100 之间的整数。');
      return;
    }

    let expiresInDays: number | null = null;
    if (expiryPreset === 'custom') {
      const parsedDays = Number(customDays.trim());
      if (!Number.isInteger(parsedDays) || parsedDays < 1 || parsedDays > 3650) {
        setFormError('自定义有效天数须为 1–3650 之间的整数。');
        return;
      }
      expiresInDays = parsedDays;
    } else if (expiryPreset !== 'never') {
      expiresInDays = Number(expiryPreset);
    }

    const trimmedNote = note.trim();
    if (trimmedNote.length > 120) {
      setFormError('备注长度不能超过 120 个字符。');
      return;
    }

    createInviteMutation.mutate({
      note: trimmedNote || null,
      max_uses: parsedUses,
      expires_in_days: expiresInDays,
    });
  };

  const handleCopyInvite = async (invite: InviteCodeItem) => {
    setRevealingId(invite.id);
    try {
      const res = await api.revealAdminInvite(invite.id);
      const ok = await copyToClipboard(res.plaintext_code);
      if (ok) {
        markCopied(invite.id);
        pushToast('推荐码已复制到剪贴板', 'success');
      } else {
        setRecentInvite({ id: invite.id, note: invite.note, plaintext: res.plaintext_code });
        pushToast('浏览器拒绝剪贴板访问，已在上方展示明文供手动复制', 'warning');
      }
    } catch (err) {
      pushToast(err instanceof ApiError ? err.message : '读取推荐码失败', 'error');
      void queryClient.invalidateQueries({ queryKey: ['admin', 'invites'] });
    } finally {
      setRevealingId((prev) => (prev === invite.id ? null : prev));
    }
  };

  const handleCopyRecent = async () => {
    if (!recentInvite) {
      return;
    }
    const ok = await copyToClipboard(recentInvite.plaintext);
    if (ok) {
      markCopied('recent');
      pushToast('推荐码已复制到剪贴板', 'success');
    } else {
      pushToast('自动复制失败，请手动选中复制', 'warning');
    }
  };

  const handleConfirmUserAction = () => {
    if (!userActionTarget) {
      return;
    }
    if (userActionTarget.kind === 'reject') {
      rejectUserMutation.mutate(userActionTarget.user.id);
    } else if (userActionTarget.kind === 'disable') {
      disableUserMutation.mutate(userActionTarget.user.id);
    } else if (userActionTarget.kind === 'reset-password') {
      resetUserPasswordMutation.mutate(userActionTarget.user.id);
    } else {
      deleteUserMutation.mutate(userActionTarget.user.id);
    }
  };

  const handleCopyTempPassword = async () => {
    if (!resetPasswordResult) {
      return;
    }
    const ok = await copyToClipboard(resetPasswordResult.temporaryPassword);
    if (ok) {
      markCopied('temp-pw');
      pushToast('临时密码已复制到剪贴板', 'success');
    } else {
      pushToast('自动复制失败，请手动选中复制', 'warning');
    }
  };

  const isConfirmingUserAction =
    rejectUserMutation.isPending ||
    disableUserMutation.isPending ||
    deleteUserMutation.isPending ||
    resetUserPasswordMutation.isPending;

  return (
    <div className="h-full overflow-y-auto bg-bg">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 p-4 md:p-6">
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-4">
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-2">
              <ShieldCheck className="h-5 w-5 text-accent" aria-hidden="true" />
              <h1 className="text-base font-semibold text-fg">用户与邀请管理</h1>
            </div>
            <p className="text-xs text-fg-muted">
              新用户必须凭管理员生成的推荐码提交注册，并经管理员审批通过后方可登录使用。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {pendingCount > 0 ? (
              <Badge tone="warning" mono>
                待审批 {pendingCount}
              </Badge>
            ) : null}
            <Badge tone="neutral" mono>
              用户 {users.length}
            </Badge>
            <Badge tone="accent" mono>
              有效推荐码 {activeInviteCount}
            </Badge>
          </div>
        </header>

        {/* Section 1: Invite codes */}
        <section
          aria-labelledby="admin-invites-heading"
          className="rounded-xl border border-border-strong bg-surface p-4 md:p-5"
        >
          <div className="mb-4 flex items-center gap-2">
            <Ticket className="h-4 w-4 text-accent" aria-hidden="true" />
            <h2 id="admin-invites-heading" className="text-sm font-semibold text-fg">
              推荐码管理
            </h2>
          </div>

          <form
            onSubmit={handleCreateInvite}
            className="mb-4 grid grid-cols-1 gap-3 rounded-lg border border-border bg-muted/50 p-3 md:grid-cols-12 md:items-end"
            noValidate
          >
            <div className="flex flex-col gap-1 md:col-span-4">
              <label htmlFor="invite-note" className="text-xs font-medium text-fg-secondary">
                备注（可选）
              </label>
              <input
                id="invite-note"
                type="text"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                maxLength={120}
                placeholder="例如：给某位协作者"
                disabled={createInviteMutation.isPending}
                className="mv-touch-target h-8 w-full rounded-md border border-border-control bg-bg px-2.5 text-xs text-fg placeholder:text-fg-muted focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-accent disabled:opacity-50"
              />
            </div>

            <div className="flex flex-col gap-1 md:col-span-2">
              <label htmlFor="invite-max-uses" className="text-xs font-medium text-fg-secondary">
                可用次数
              </label>
              <input
                id="invite-max-uses"
                type="number"
                min={1}
                max={100}
                value={maxUses}
                onChange={(e) => setMaxUses(e.target.value)}
                disabled={createInviteMutation.isPending}
                className="mv-touch-target h-8 w-full rounded-md border border-border-control bg-bg px-2.5 font-mono text-xs text-fg focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-accent disabled:opacity-50"
              />
            </div>

            <div
              className={`flex flex-col gap-1 ${expiryPreset === 'custom' ? 'md:col-span-2' : 'md:col-span-3'}`}
            >
              <label htmlFor="invite-expiry" className="text-xs font-medium text-fg-secondary">
                有效期
              </label>
              <select
                id="invite-expiry"
                value={expiryPreset}
                onChange={(e) => setExpiryPreset(e.target.value as ExpiryPreset)}
                disabled={createInviteMutation.isPending}
                className="mv-touch-target h-8 w-full rounded-md border border-border-control bg-bg px-2 text-xs text-fg focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-accent disabled:opacity-50"
              >
                {EXPIRY_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            {expiryPreset === 'custom' ? (
              <div className="flex flex-col gap-1 md:col-span-1">
                <label
                  htmlFor="invite-custom-days"
                  className="text-xs font-medium text-fg-secondary"
                >
                  天数
                </label>
                <input
                  id="invite-custom-days"
                  type="number"
                  min={1}
                  max={3650}
                  value={customDays}
                  onChange={(e) => setCustomDays(e.target.value)}
                  placeholder="天"
                  disabled={createInviteMutation.isPending}
                  className="mv-touch-target h-8 w-full rounded-md border border-border-control bg-bg px-2 font-mono text-xs text-fg focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-accent disabled:opacity-50"
                />
              </div>
            ) : null}

            <div className="md:col-span-3">
              <Button
                type="submit"
                variant="primary"
                className="w-full"
                loading={createInviteMutation.isPending}
                leftIcon={<Plus className="h-3.5 w-3.5" aria-hidden="true" />}
              >
                生成推荐码
              </Button>
            </div>
          </form>

          {formError ? <ErrorBanner className="mb-4" message={formError} /> : null}

          {recentInvite ? (
            <div
              role="status"
              className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-accent-border bg-accent-subtle px-3 py-2.5"
            >
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="text-xs font-medium text-accent">
                  新推荐码已就绪{recentInvite.note ? `（${recentInvite.note}）` : ''}
                </span>
                <code className="truncate font-mono text-sm font-semibold text-fg select-all">
                  {recentInvite.plaintext}
                </code>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  variant="primary"
                  onClick={() => void handleCopyRecent()}
                  leftIcon={
                    copiedId === 'recent' ? (
                      <Check className="h-3.5 w-3.5" aria-hidden="true" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    )
                  }
                >
                  {copiedId === 'recent' ? '已复制' : '复制推荐码'}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setRecentInvite(null)}>
                  收起
                </Button>
              </div>
            </div>
          ) : null}

          {invitesQuery.isLoading ? (
            <TableSkeleton rows={3} />
          ) : invitesQuery.isError ? (
            <ErrorBanner
              message={invitesQuery.error?.message ?? '无法加载推荐码列表'}
              onRetry={() => void invitesQuery.refetch()}
            />
          ) : invites.length === 0 ? (
            <EmptyState
              icon={<Ticket className="h-5 w-5" aria-hidden="true" />}
              title="暂无推荐码"
              description="生成推荐码并发送给受邀人后，对方即可提交注册申请。"
            />
          ) : (
            <div className="overflow-x-auto rounded-lg border border-border">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-border bg-muted text-fg-muted">
                    <th className="px-3 py-2 font-medium">推荐码前缀</th>
                    <th className="px-3 py-2 font-medium">备注</th>
                    <th className="px-3 py-2 font-medium">使用次数</th>
                    <th className="px-3 py-2 font-medium">状态</th>
                    <th className="px-3 py-2 font-medium">过期时间</th>
                    <th className="px-3 py-2 font-medium">创建时间</th>
                    <th className="px-3 py-2 text-right font-medium">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {invites.map((invite) => {
                    const st = getInviteStatus(invite);
                    return (
                      <tr key={invite.id} className="hover:bg-surface-hover/50">
                        <td className="px-3 py-2.5 font-mono text-fg">
                          {invite.code_prefix}-••••
                        </td>
                        <td className="max-w-[180px] truncate px-3 py-2.5 text-fg-secondary">
                          {invite.note ?? '—'}
                        </td>
                        <td className="px-3 py-2.5 font-mono tabular-nums text-fg-secondary">
                          {invite.used_count} / {invite.max_uses}
                        </td>
                        <td className="px-3 py-2.5">
                          <Badge tone={st.tone}>{st.label}</Badge>
                        </td>
                        <td className="px-3 py-2.5 font-mono text-fg-muted">
                          {invite.expires_at ? formatTimestamp(invite.expires_at) : '永不过期'}
                        </td>
                        <td className="px-3 py-2.5 font-mono text-fg-muted">
                          {formatTimestamp(invite.created_at)}
                        </td>
                        <td className="px-3 py-2.5 text-right">
                          <div className="inline-flex items-center justify-end gap-1.5">
                            {invite.can_copy ? (
                              <Button
                                size="sm"
                                variant="secondary"
                                loading={revealingId === invite.id}
                                onClick={() => void handleCopyInvite(invite)}
                                leftIcon={
                                  copiedId === invite.id ? (
                                    <Check className="h-3.5 w-3.5" aria-hidden="true" />
                                  ) : (
                                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                                  )
                                }
                              >
                                {copiedId === invite.id ? '已复制' : '复制'}
                              </Button>
                            ) : null}
                            {invite.revoked_at === null ? (
                              <Button
                                size="sm"
                                variant="danger-subtle"
                                onClick={() => setRevokeTarget(invite)}
                                leftIcon={<Ban className="h-3.5 w-3.5" aria-hidden="true" />}
                              >
                                作废
                              </Button>
                            ) : null}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {/* Section 2: Users and approval queue */}
        <section
          aria-labelledby="admin-users-heading"
          className="rounded-xl border border-border-strong bg-surface p-4 md:p-5"
        >
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Users className="h-4 w-4 text-accent" aria-hidden="true" />
              <h2 id="admin-users-heading" className="text-sm font-semibold text-fg">
                用户与注册审批
              </h2>
            </div>
            <div
              className="inline-flex rounded-md border border-border bg-muted p-0.5"
              role="tablist"
              aria-label="用户状态筛选"
            >
              {(
                [
                  { key: 'all', label: `全部 (${users.length})` },
                  { key: 'pending', label: `待审批 (${pendingCount})` },
                  {
                    key: 'active',
                    label: `活跃 (${users.filter((u) => u.status === 'active').length})`,
                  },
                  {
                    key: 'disabled',
                    label: `已禁用 (${users.filter((u) => u.status === 'disabled').length})`,
                  },
                ] as ReadonlyArray<{ key: UserFilter; label: string }>
              ).map((tab) => {
                const active = userFilter === tab.key;
                return (
                  <button
                    key={tab.key}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setUserFilter(tab.key)}
                    className={`mv-interactive mv-touch-target rounded-sm px-2 py-1 text-xs font-medium ${
                      active
                        ? 'bg-surface text-fg shadow-xs'
                        : 'text-fg-muted hover:text-fg'
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>
          </div>

          {usersQuery.isLoading ? (
            <TableSkeleton rows={4} />
          ) : usersQuery.isError ? (
            <ErrorBanner
              message={usersQuery.error?.message ?? '无法加载用户列表'}
              onRetry={() => void usersQuery.refetch()}
            />
          ) : filteredUsers.length === 0 ? (
            <EmptyState
              icon={<Users className="h-5 w-5" aria-hidden="true" />}
              title={userFilter === 'pending' ? '当前没有待审批的注册申请' : '暂无符合条件的用户'}
              description={
                userFilter === 'pending'
                  ? '受邀用户提交注册后会出现在此处等待你批准。'
                  : '切换筛选条件以查看其他用户。'
              }
            />
          ) : (
            <div className="overflow-x-auto rounded-lg border border-border">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-border bg-muted text-fg-muted">
                    <th className="px-3 py-2 font-medium">用户名</th>
                    <th className="px-3 py-2 font-medium">状态</th>
                    <th className="px-3 py-2 font-medium">来源推荐码</th>
                    <th className="px-3 py-2 font-medium">记忆 / Token</th>
                    <th className="px-3 py-2 font-medium">注册时间</th>
                    <th className="px-3 py-2 text-right font-medium">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {filteredUsers.map((item) => {
                    const statusBadge = getUserStatusBadge(item.status);
                    const isSelfOrAdmin = item.id === currentUserId || item.is_admin;
                    return (
                      <tr key={item.id} className="hover:bg-surface-hover/50">
                        <td className="px-3 py-2.5">
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono font-medium text-fg">{item.username}</span>
                            {item.is_admin ? <Badge tone="accent">管理员</Badge> : null}
                          </div>
                        </td>
                        <td className="px-3 py-2.5">
                          <Badge tone={statusBadge.tone}>{statusBadge.label}</Badge>
                        </td>
                        <td className="max-w-[200px] truncate px-3 py-2.5 text-fg-secondary">
                          {item.invited_by_code_prefix ? (
                            <span className="font-mono">
                              {item.invited_by_code_prefix}
                              {item.invited_by_note ? ` · ${item.invited_by_note}` : ''}
                            </span>
                          ) : (
                            '初始化创建'
                          )}
                        </td>
                        <td className="px-3 py-2.5 font-mono tabular-nums text-fg-secondary">
                          {item.memory_count} / {item.active_token_count}
                        </td>
                        <td className="px-3 py-2.5 font-mono text-fg-muted">
                          {formatTimestamp(item.created_at)}
                        </td>
                        <td className="px-3 py-2.5 text-right">
                          {isSelfOrAdmin ? (
                            <span className="text-fg-muted">—</span>
                          ) : (
                            <div className="inline-flex items-center justify-end gap-1.5">
                              {item.status === 'pending' ? (
                                <>
                                  <Button
                                    size="sm"
                                    variant="primary"
                                    loading={
                                      approveUserMutation.isPending &&
                                      approveUserMutation.variables === item.id
                                    }
                                    onClick={() => approveUserMutation.mutate(item.id)}
                                    leftIcon={
                                      <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                                    }
                                  >
                                    批准
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="danger-subtle"
                                    onClick={() =>
                                      setUserActionTarget({ kind: 'reject', user: item })
                                    }
                                    leftIcon={<UserX className="h-3.5 w-3.5" aria-hidden="true" />}
                                  >
                                    拒绝
                                  </Button>
                                </>
                              ) : item.status === 'active' ? (
                                <>
                                  <Button
                                    size="sm"
                                    variant="secondary"
                                    onClick={() =>
                                      setUserActionTarget({ kind: 'reset-password', user: item })
                                    }
                                    leftIcon={<KeyRound className="h-3.5 w-3.5" aria-hidden="true" />}
                                  >
                                    重置密码
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="secondary"
                                    onClick={() =>
                                      setUserActionTarget({ kind: 'disable', user: item })
                                    }
                                    leftIcon={<Ban className="h-3.5 w-3.5" aria-hidden="true" />}
                                  >
                                    禁用
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="danger-subtle"
                                    onClick={() =>
                                      setUserActionTarget({ kind: 'delete', user: item })
                                    }
                                    leftIcon={<Trash2 className="h-3.5 w-3.5" aria-hidden="true" />}
                                  >
                                    删除
                                  </Button>
                                </>
                              ) : (
                                <>
                                  <Button
                                    size="sm"
                                    variant="secondary"
                                    loading={
                                      enableUserMutation.isPending &&
                                      enableUserMutation.variables === item.id
                                    }
                                    onClick={() => enableUserMutation.mutate(item.id)}
                                    leftIcon={
                                      <UserCheck className="h-3.5 w-3.5" aria-hidden="true" />
                                    }
                                  >
                                    启用
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="secondary"
                                    onClick={() =>
                                      setUserActionTarget({ kind: 'reset-password', user: item })
                                    }
                                    leftIcon={<KeyRound className="h-3.5 w-3.5" aria-hidden="true" />}
                                  >
                                    重置密码
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="danger-subtle"
                                    onClick={() =>
                                      setUserActionTarget({ kind: 'delete', user: item })
                                    }
                                    leftIcon={<Trash2 className="h-3.5 w-3.5" aria-hidden="true" />}
                                  >
                                    删除
                                  </Button>
                                </>
                              )}
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>

      {/* Confirm revoke invite modal */}
      <Modal
        open={revokeTarget !== null}
        onClose={() => setRevokeTarget(null)}
        title="确认作废推荐码"
        footer={
          <>
            <Button variant="secondary" onClick={() => setRevokeTarget(null)}>
              取消
            </Button>
            <Button
              variant="danger"
              loading={revokeInviteMutation.isPending}
              onClick={() => {
                if (revokeTarget) {
                  revokeInviteMutation.mutate(revokeTarget.id);
                }
              }}
            >
              确认作废
            </Button>
          </>
        }
      >
        <p className="text-xs leading-5 text-fg-secondary">
          作废后推荐码{' '}
          <code className="font-mono text-fg">{revokeTarget?.code_prefix}-••••</code>{' '}
          将立即失效且无法再复制或用于新注册（不影响已注册用户）。
        </p>
      </Modal>

      {/* Confirm user reject / disable / reset-password / delete modal */}
      <Modal
        open={userActionTarget !== null}
        onClose={() => setUserActionTarget(null)}
        title={
          userActionTarget?.kind === 'reject'
            ? '确认拒绝注册申请'
            : userActionTarget?.kind === 'disable'
              ? '确认禁用用户'
              : userActionTarget?.kind === 'reset-password'
                ? '确认重置用户密码'
                : '确认永久删除用户'
        }
        footer={
          <>
            <Button variant="secondary" onClick={() => setUserActionTarget(null)}>
              取消
            </Button>
            <Button
              variant={userActionTarget?.kind === 'reset-password' ? 'primary' : 'danger'}
              loading={isConfirmingUserAction}
              onClick={handleConfirmUserAction}
            >
              {userActionTarget?.kind === 'reject'
                ? '确认拒绝'
                : userActionTarget?.kind === 'disable'
                  ? '确认禁用'
                  : userActionTarget?.kind === 'reset-password'
                    ? '生成临时密码'
                    : '永久删除'}
            </Button>
          </>
        }
      >
        {userActionTarget?.kind === 'reject' ? (
          <p className="text-xs leading-5 text-fg-secondary">
            将拒绝并移除待审批账号{' '}
            <code className="font-mono text-fg">{userActionTarget.user.username}</code>
            ，对方无法登录此账号。
          </p>
        ) : userActionTarget?.kind === 'disable' ? (
          <p className="text-xs leading-5 text-fg-secondary">
            禁用用户 <code className="font-mono text-fg">{userActionTarget.user.username}</code>{' '}
            后，其现有登录会话与所有 MCP Bearer Token 将立即失效，历史记忆数据会保留，后续可随时重新启用。
          </p>
        ) : userActionTarget?.kind === 'reset-password' ? (
          <p className="text-xs leading-5 text-fg-secondary">
            将为用户 <code className="font-mono text-fg">{userActionTarget.user.username}</code>{' '}
            生成一次性随机临时密码，并立即踢出该用户当前所有浏览器会话（不影响已签发的 MCP Token）。
          </p>
        ) : userActionTarget ? (
          <p className="text-xs leading-5 text-fg-secondary">
            将永久删除用户 <code className="font-mono text-fg">{userActionTarget.user.username}</code>{' '}
            及其全部记忆（{userActionTarget.user.memory_count} 条）、Token 与调用日志，此操作不可撤销。
          </p>
        ) : null}
      </Modal>

      {/* One-time temporary password modal */}
      <Modal
        open={resetPasswordResult !== null}
        onClose={() => setResetPasswordResult(null)}
        title="临时密码已生成"
        footer={
          <>
            <Button
              variant="primary"
              onClick={() => void handleCopyTempPassword()}
              leftIcon={
                copiedId === 'temp-pw' ? (
                  <Check className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                )
              }
            >
              {copiedId === 'temp-pw' ? '已复制' : '复制临时密码'}
            </Button>
            <Button variant="secondary" onClick={() => setResetPasswordResult(null)}>
              我已保存
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          <p className="text-xs leading-5 text-fg-secondary">
            用户 <code className="font-mono text-fg">{resetPasswordResult?.username}</code>{' '}
            的密码已重置，所有旧浏览器会话已立即失效。该临时密码仅展示这一次，请发送给对方并提醒其登录后尽快在侧边栏「修改密码」。
          </p>
          <div className="rounded-md border border-accent-border bg-accent-subtle px-3 py-2.5 text-center">
            <code className="font-mono text-sm font-semibold tracking-wider text-fg select-all">
              {resetPasswordResult?.temporaryPassword}
            </code>
          </div>
        </div>
      </Modal>
    </div>
  );
}
