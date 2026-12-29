import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Ban, Check, Copy, KeyRound, Plus, RotateCcw, SlidersHorizontal, WifiOff } from 'lucide-react';
import { ApiError, api, getSessionEpoch } from '../api/client';
import type { CreateTokenPayload, TokenItem, TokensListResponse, User } from '../api/types';
import { AUTH_ME_QUERY_KEY } from '../hooks/useAuth';
import {
  MAX_TOKEN_NAME_LENGTH,
  buildMcpConfigs,
  copyToClipboard,
  formatTimestamp,
  resolveMcpEndpoint,
  type McpClientTab,
} from '../lib/domain';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { EmptyState } from '../components/ui/EmptyState';
import { ErrorBanner } from '../components/ui/ErrorBanner';
import { Modal } from '../components/ui/Modal';
import { TableSkeleton } from '../components/ui/Skeleton';
import { useToast } from '../components/ui/Toast';

export interface TokensPageProps {
  publicUrl?: string;
}

type ExpiryPreset = 'never' | '7' | '30' | '90' | '365' | 'custom';

const MIN_EXPIRY_DAYS = 1;
const MAX_EXPIRY_DAYS = 3650;
const LEGACY_TOKEN_HINT = '升级前签发的 Token 未加密保存明文，无法复制，请重新生成';
const UNCOPYABLE_TOKEN_HINT = '该 Token 当前无法复制（可能密文损坏、密钥变更或已失效），请重新生成';

const EXPIRY_OPTIONS: ReadonlyArray<{ value: ExpiryPreset; label: string }> = [
  { value: 'never', label: '永不过期' },
  { value: '7', label: '7 天' },
  { value: '30', label: '30 天' },
  { value: '90', label: '90 天' },
  { value: '365', label: '1 年 (365 天)' },
  { value: 'custom', label: '自定义天数' },
];

interface SessionSnapshot {
  epoch: number | null;
  userId: string | null;
}

interface ActiveConfigToken {
  id: string;
  name: string;
  plaintext: string;
  sessionSnapshot: SessionSnapshot;
}

export function TokensPage({ publicUrl }: TokensPageProps) {
  const queryClient = useQueryClient();
  const { pushToast } = useToast();

  const [tokenName, setTokenName] = useState('');
  const [expiryPreset, setExpiryPreset] = useState<ExpiryPreset>('never');
  const [customDays, setCustomDays] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  // Plaintext tokens stay strictly inside local component state (never in React Query caches).
  const [activeConfigToken, setActiveConfigToken] = useState<ActiveConfigToken | null>(null);
  const [revealingAction, setRevealingAction] = useState<{
    id: string;
    mode: 'copy' | 'fill';
  } | null>(null);
  const [uncopyableTokenIds, setUncopyableTokenIds] = useState<Set<string>>(() => new Set());
  const [revokeTarget, setRevokeTarget] = useState<TokenItem | null>(null);
  const [activeClientTab, setActiveClientTab] = useState<McpClientTab>('antigravity');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const isMountedRef = useRef(true);
  const configTokenSeqRef = useRef(0);
  const revealSeqRef = useRef(0);
  const revokedTokenIdsRef = useRef<Set<string>>(new Set());
  const uncopyableTokenIdsRef = useRef<Set<string>>(new Set());
  const tokenRevealEpochRef = useRef<Map<string, number>>(new Map());
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const bumpTokenRevealEpoch = (tokenId: string) => {
    tokenRevealEpochRef.current.set(
      tokenId,
      (tokenRevealEpochRef.current.get(tokenId) ?? 0) + 1,
    );
  };

  const isTokenNonCopyableInCache = (tokenId: string) => {
    const cachedTokens = queryClient.getQueryData<TokensListResponse>(['tokens']);
    const cachedToken = cachedTokens?.items.find((item) => item.id === tokenId);
    return cachedToken !== undefined && (!cachedToken.can_copy || cachedToken.revoked_at !== null);
  };

  const captureSessionSnapshot = (): SessionSnapshot => ({
    epoch: getSessionEpoch(),
    userId: queryClient.getQueryData<User | null>(AUTH_ME_QUERY_KEY)?.id ?? null,
  });

  const isSessionSnapshotStale = (snapshot: SessionSnapshot): boolean => {
    if (getSessionEpoch() !== snapshot.epoch) {
      return true;
    }
    const currentUser = queryClient.getQueryData<User | null>(AUTH_ME_QUERY_KEY);
    if (currentUser === null) {
      return true;
    }
    return (currentUser?.id ?? null) !== snapshot.userId;
  };

  const isTokenRevealStale = (
    tokenId: string,
    epoch: number,
    sessionSnapshot: SessionSnapshot,
  ) =>
    !isMountedRef.current ||
    isSessionSnapshotStale(sessionSnapshot) ||
    revokedTokenIdsRef.current.has(tokenId) ||
    uncopyableTokenIdsRef.current.has(tokenId) ||
    isTokenNonCopyableInCache(tokenId) ||
    (tokenRevealEpochRef.current.get(tokenId) ?? 0) !== epoch;

  const invalidateTokenReveal = (tokenId: string) => {
    bumpTokenRevealEpoch(tokenId);
    setActiveConfigToken((prev) => (prev?.id === tokenId ? null : prev));
    setRevealingAction((prev) => (prev?.id === tokenId ? null : prev));
  };

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      configTokenSeqRef.current += 1;
      revealSeqRef.current += 1;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const tokensQuery = useQuery({
    queryKey: ['tokens'],
    queryFn: ({ signal }) => api.listTokens(signal),
  });

  const tokens = tokensQuery.data?.items ?? [];

  useEffect(() => {
    if (!tokensQuery.data) {
      return;
    }
    for (const item of tokensQuery.data.items) {
      if (item.revoked_at !== null && !revokedTokenIdsRef.current.has(item.id)) {
        revokedTokenIdsRef.current.add(item.id);
        invalidateTokenReveal(item.id);
      } else if (
        activeConfigToken?.id === item.id &&
        (item.revoked_at !== null ||
          !item.can_copy ||
          uncopyableTokenIdsRef.current.has(item.id))
      ) {
        invalidateTokenReveal(item.id);
      }
    }
  }, [activeConfigToken, tokensQuery.data]);

  const createMutation = useMutation({
    networkMode: 'always',
    mutationFn: async (payload: CreateTokenPayload): Promise<TokenItem> => {
      const seq = ++configTokenSeqRef.current;
      const sessionSnapshot = captureSessionSnapshot();
      const res = await api.createToken(payload);
      if (
        isMountedRef.current &&
        configTokenSeqRef.current === seq &&
        !isSessionSnapshotStale(sessionSnapshot) &&
        !revokedTokenIdsRef.current.has(res.token.id)
      ) {
        // Keep plaintext solely in local state so MutationCache retains only token metadata.
        setActiveConfigToken({
          id: res.token.id,
          name: res.token.name,
          plaintext: res.plaintext_token,
          sessionSnapshot,
        });
      }
      return res.token;
    },
    onSuccess: async () => {
      setTokenName('');
      setExpiryPreset('never');
      setCustomDays('');
      setFormError(null);
      await queryClient.invalidateQueries({ queryKey: ['tokens'] });
      pushToast('Token 已创建，可随时在列表中复制', 'success');
    },
    onError: (err) => {
      if (err instanceof ApiError && err.code === 'session_changed') {
        return;
      }
      setFormError(err instanceof ApiError ? err.message : '创建 Token 失败');
    },
  });

  const revokeMutation = useMutation({
    networkMode: 'always',
    mutationFn: (id: string) => api.revokeToken(id),
    onSuccess: (res, revokedId) => {
      setRevokeTarget(null);
      revokedTokenIdsRef.current.add(revokedId);
      uncopyableTokenIdsRef.current.delete(revokedId);
      setUncopyableTokenIds((prev) => {
        if (!prev.has(revokedId)) {
          return prev;
        }
        const next = new Set(prev);
        next.delete(revokedId);
        return next;
      });
      invalidateTokenReveal(revokedId);
      queryClient.setQueryData<TokensListResponse>(['tokens'], (old) => {
        if (!old) {
          return old;
        }
        return {
          ...old,
          items: old.items.map((item) => (item.id === res.token.id ? res.token : item)),
        };
      });
      void queryClient.invalidateQueries({ queryKey: ['tokens'] });
      pushToast('Token 已吊销', 'info');
    },
    onError: (err) => {
      if (err instanceof ApiError && err.code === 'session_changed') {
        return;
      }
      pushToast(err instanceof ApiError ? err.message : '吊销失败', 'error');
    },
  });

  const handleCreate = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = tokenName.trim();
    if (!trimmed || trimmed.length > MAX_TOKEN_NAME_LENGTH) {
      setFormError(`请填写 1–${MAX_TOKEN_NAME_LENGTH} 字符的设备备注名。`);
      return;
    }

    let expiresInDays: number | null = null;
    if (expiryPreset === 'custom') {
      const rawDays = customDays.trim();
      if (!/^\d+$/.test(rawDays)) {
        setFormError(`自定义有效天数须为 ${MIN_EXPIRY_DAYS}–${MAX_EXPIRY_DAYS} 之间的整数。`);
        return;
      }
      const parsedDays = Number(rawDays);
      if (parsedDays < MIN_EXPIRY_DAYS || parsedDays > MAX_EXPIRY_DAYS) {
        setFormError(`自定义有效天数须为 ${MIN_EXPIRY_DAYS}–${MAX_EXPIRY_DAYS} 之间的整数。`);
        return;
      }
      expiresInDays = parsedDays;
    } else if (expiryPreset !== 'never') {
      expiresInDays = Number(expiryPreset);
    }

    setFormError(null);
    createMutation.mutate({ name: trimmed, expires_in_days: expiresInDays });
  };

  const markCopied = (key: string) => {
    setCopiedId(key);
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      if (isMountedRef.current) {
        setCopiedId((prev) => (prev === key ? null : prev));
      }
    }, 1800);
  };

  const handleCopy = async (
    key: string,
    text: string,
    label: string,
    shouldCommit?: () => boolean,
  ) => {
    const ok = await copyToClipboard(text, shouldCommit);
    if (!isMountedRef.current || (shouldCommit && !shouldCommit())) {
      return;
    }
    if (ok) {
      markCopied(key);
      pushToast(`已复制${label}`, 'success');
    } else {
      pushToast('复制失败，请手动选中复制', 'error');
    }
  };

  const handleCopyConfigSnippet = (key: string, text: string, label: string) => {
    const boundToken = activeConfigToken;
    const boundTokenId = boundToken?.id ?? null;
    const boundTokenEpoch =
      boundTokenId !== null ? (tokenRevealEpochRef.current.get(boundTokenId) ?? 0) : 0;
    const boundSessionSnapshot = boundToken?.sessionSnapshot ?? null;
    const shouldCommit = () => {
      if (!isMountedRef.current) {
        return false;
      }
      if (boundTokenId === null || boundSessionSnapshot === null) {
        return true;
      }
      return !isTokenRevealStale(boundTokenId, boundTokenEpoch, boundSessionSnapshot);
    };
    return handleCopy(key, text, label, shouldCommit);
  };

  const handleRevealError = async (tokenId: string, err: unknown) => {
    if (err instanceof ApiError && err.code === 'session_changed') {
      return;
    }
    if (err instanceof ApiError && err.code === 'token_not_copyable') {
      uncopyableTokenIdsRef.current.add(tokenId);
      setUncopyableTokenIds((prev) => {
        if (prev.has(tokenId)) {
          return prev;
        }
        const next = new Set(prev);
        next.add(tokenId);
        return next;
      });
      invalidateTokenReveal(tokenId);
      pushToast('该 Token 不可复制，请重新生成', 'error');
      await queryClient.invalidateQueries({ queryKey: ['tokens'] });
      return;
    }
    pushToast(err instanceof ApiError ? err.message : '获取 Token 失败', 'error');
  };

  const handleRevealCopy = async (tok: TokenItem) => {
    if (
      revealingAction ||
      revokedTokenIdsRef.current.has(tok.id) ||
      uncopyableTokenIdsRef.current.has(tok.id)
    ) {
      return;
    }
    const sessionSnapshot = captureSessionSnapshot();
    if (isSessionSnapshotStale(sessionSnapshot)) {
      return;
    }
    const reqSeq = ++revealSeqRef.current;
    const tokenEpoch = tokenRevealEpochRef.current.get(tok.id) ?? 0;
    setRevealingAction({ id: tok.id, mode: 'copy' });
    try {
      const revealed = await api.revealToken(tok.id);
      if (
        isTokenRevealStale(tok.id, tokenEpoch, sessionSnapshot) ||
        revokedTokenIdsRef.current.has(revealed.id) ||
        uncopyableTokenIdsRef.current.has(revealed.id)
      ) {
        return;
      }
      await handleCopy(
        `row-token-${tok.id}`,
        revealed.plaintext_token,
        ` ${tok.name} Token`,
        () =>
          !isTokenRevealStale(tok.id, tokenEpoch, sessionSnapshot) &&
          !revokedTokenIdsRef.current.has(revealed.id) &&
          !uncopyableTokenIdsRef.current.has(revealed.id),
      );
    } catch (err) {
      if (!isTokenRevealStale(tok.id, tokenEpoch, sessionSnapshot)) {
        await handleRevealError(tok.id, err);
      }
    } finally {
      if (isMountedRef.current && revealSeqRef.current === reqSeq) {
        setRevealingAction(null);
      }
    }
  };

  const handleRevealFill = async (tok: TokenItem) => {
    if (
      revealingAction ||
      revokedTokenIdsRef.current.has(tok.id) ||
      uncopyableTokenIdsRef.current.has(tok.id)
    ) {
      return;
    }
    const sessionSnapshot = captureSessionSnapshot();
    if (isSessionSnapshotStale(sessionSnapshot)) {
      return;
    }
    const reqSeq = ++revealSeqRef.current;
    const seq = ++configTokenSeqRef.current;
    const tokenEpoch = tokenRevealEpochRef.current.get(tok.id) ?? 0;
    setRevealingAction({ id: tok.id, mode: 'fill' });
    try {
      const revealed = await api.revealToken(tok.id);
      if (
        configTokenSeqRef.current !== seq ||
        isTokenRevealStale(tok.id, tokenEpoch, sessionSnapshot) ||
        revokedTokenIdsRef.current.has(revealed.id) ||
        uncopyableTokenIdsRef.current.has(revealed.id)
      ) {
        return;
      }
      setActiveConfigToken({
        id: revealed.id,
        name: tok.name,
        plaintext: revealed.plaintext_token,
        sessionSnapshot,
      });
      pushToast(`已将「${tok.name}」填入下方 MCP 配置`, 'success');
    } catch (err) {
      if (!isTokenRevealStale(tok.id, tokenEpoch, sessionSnapshot)) {
        await handleRevealError(tok.id, err);
      }
    } finally {
      if (isMountedRef.current && revealSeqRef.current === reqSeq) {
        setRevealingAction(null);
      }
    }
  };

  const handleResetConfigToken = () => {
    configTokenSeqRef.current += 1;
    setActiveConfigToken(null);
  };

  const activeTokenRow = activeConfigToken
    ? tokens.find((t) => t.id === activeConfigToken.id)
    : undefined;
  const activeTokenExpired = activeTokenRow?.is_expired ?? false;
  const activeConfigLabel = activeConfigToken
    ? `已填入：${activeConfigToken.name}${activeTokenExpired ? '（已过期）' : ''}`
    : '';
  const mcpConfigs = buildMcpConfigs(publicUrl, activeConfigToken?.plaintext);
  const currentSnippet = mcpConfigs.find((c) => c.id === activeClientTab) ?? mcpConfigs[0]!;

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-bg">
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-border bg-surface px-4 py-3 sm:px-6">
        <div className="flex items-center gap-2">
          <KeyRound className="h-4 w-4 text-accent" aria-hidden="true" />
          <h1 className="text-sm font-semibold text-fg">Token 与接入</h1>
        </div>
        <span className="hidden font-mono text-xs text-fg-muted sm:inline">
          {resolveMcpEndpoint(publicUrl)}
        </span>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-5xl flex-col gap-6 p-4 sm:p-6">
          {/* Create token */}
          <section className="flex flex-col gap-3 rounded-xl border border-border bg-surface p-4">
            <h2 className="text-sm font-semibold text-fg">新建个人 Bearer Token</h2>
            {formError ? <ErrorBanner message={formError} /> : null}
            <form onSubmit={handleCreate} noValidate className="flex flex-col gap-2 sm:flex-row">
              <input
                type="text"
                value={tokenName}
                onChange={(e) => setTokenName(e.target.value)}
                maxLength={MAX_TOKEN_NAME_LENGTH}
                placeholder="设备备注名，例如 mac-antigravity"
                aria-label="Token 设备备注名"
                className="mv-touch-target h-9 min-w-0 flex-1 rounded-md border border-border-control bg-bg px-3 text-sm text-fg placeholder:text-fg-muted focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-accent"
              />
              <select
                value={expiryPreset}
                onChange={(e) => {
                  const next = e.target.value as ExpiryPreset;
                  setExpiryPreset(next);
                  setFormError(null);
                  if (next !== 'custom') {
                    setCustomDays('');
                  }
                }}
                aria-label="Token 有效期"
                className="mv-touch-target h-9 shrink-0 rounded-md border border-border-control bg-bg px-2.5 text-sm text-fg focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-accent"
              >
                {EXPIRY_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
              {expiryPreset === 'custom' ? (
                <input
                  type="number"
                  inputMode="numeric"
                  min={MIN_EXPIRY_DAYS}
                  max={MAX_EXPIRY_DAYS}
                  step={1}
                  value={customDays}
                  onChange={(e) => setCustomDays(e.target.value)}
                  placeholder="1–3650 天"
                  aria-label="自定义有效天数"
                  className="mv-touch-target tabular-nums h-9 w-full shrink-0 rounded-md border border-border-control bg-bg px-3 text-sm text-fg placeholder:text-fg-muted focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-accent sm:w-28"
                />
              ) : null}
              <Button
                type="submit"
                variant="primary"
                loading={createMutation.isPending}
                leftIcon={<Plus className="h-3.5 w-3.5" aria-hidden="true" />}
                className="h-9 px-4"
              >
                生成 Token
              </Button>
            </form>
            <p className="text-xs text-fg-muted">
              新签发 Token 会加密保存，可随时在下方列表中复制或填入 MCP 接入配置；吊销后立即清除并失效。
            </p>
          </section>

          {/* Token list */}
          <section className="overflow-hidden rounded-xl border border-border bg-surface">
            <div className="flex items-center justify-between border-b border-border px-4 py-3">
              <h2 className="text-sm font-semibold text-fg">已签发 Token</h2>
              <span className="tabular-nums text-xs text-fg-muted">{tokens.length}</span>
            </div>

            {tokensQuery.isError ? (
              <div className="p-4">
                <ErrorBanner
                  message={tokensQuery.error?.message ?? '加载 Token 列表失败'}
                  onRetry={() => void tokensQuery.refetch()}
                />
              </div>
            ) : tokensQuery.isLoading ? (
              <TableSkeleton rows={3} cols={7} />
            ) : tokensQuery.isPaused && !tokensQuery.data ? (
              <EmptyState
                icon={<WifiOff className="h-5 w-5" aria-hidden="true" />}
                title="当前处于离线状态"
                description="暂无法加载 Token 列表，恢复联网后将自动加载。"
                action={
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => void tokensQuery.refetch()}
                  >
                    重试
                  </Button>
                }
              />
            ) : tokens.length === 0 ? (
              <EmptyState
                icon={<KeyRound className="h-5 w-5" aria-hidden="true" />}
                title="暂无 API Token"
                description="生成 Token 后即可随时复制并在各 MCP 客户端中接入 MemVault。"
              />
            ) : (
              <div className="overflow-x-auto">
                {tokensQuery.isPaused ? (
                  <div
                    role="status"
                    className="flex items-center gap-2 border-b border-border bg-bg px-4 py-2 text-xs text-fg-muted"
                  >
                    <WifiOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>当前处于离线状态，展示的是已缓存数据，恢复联网后将自动刷新。</span>
                  </div>
                ) : null}
                <table className="w-full min-w-[820px] border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-border bg-muted text-[11px] font-medium text-fg-muted">
                      <th className="px-4 py-2">名称</th>
                      <th className="px-4 py-2">前缀</th>
                      <th className="px-4 py-2">有效期</th>
                      <th className="px-4 py-2 text-right">调用次数</th>
                      <th className="px-4 py-2">最后使用</th>
                      <th className="px-4 py-2">状态</th>
                      <th className="px-4 py-2 text-right">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {tokens.map((tok) => {
                      const revoked = Boolean(tok.revoked_at);
                      const isMarkedUncopyable = uncopyableTokenIds.has(tok.id);
                      const canCopyRow = tok.can_copy && !isMarkedUncopyable;
                      const uncopyableLabel = tok.can_copy ? '不可复制' : '旧版不可复制';
                      const uncopyableHint = tok.can_copy ? UNCOPYABLE_TOKEN_HINT : LEGACY_TOKEN_HINT;
                      const isRowRevealing = revealingAction?.id === tok.id;
                      const isCopying = isRowRevealing && revealingAction?.mode === 'copy';
                      const isFilling = isRowRevealing && revealingAction?.mode === 'fill';
                      const isApplied = activeConfigToken?.id === tok.id;
                      const isRowCopied = copiedId === `row-token-${tok.id}`;
                      const statusTone = revoked
                        ? 'danger'
                        : tok.is_expired
                          ? 'warning'
                          : 'success';
                      const statusLabel = revoked
                        ? '已吊销'
                        : tok.is_expired
                          ? '已过期'
                          : '可用';

                      return (
                        <tr
                          key={tok.id}
                          className="mv-row-hover border-b border-border last:border-b-0"
                        >
                          <td className="max-w-[200px] truncate px-4 py-3 font-medium text-fg" title={tok.name}>
                            {tok.name}
                          </td>
                          <td className="whitespace-nowrap px-4 py-3 font-mono text-fg-secondary">
                            {tok.token_prefix}…
                          </td>
                          <td className="tabular-nums whitespace-nowrap px-4 py-3 text-fg-secondary">
                            {tok.expires_at ? formatTimestamp(tok.expires_at) : '永不过期'}
                          </td>
                          <td className="tabular-nums whitespace-nowrap px-4 py-3 text-right font-mono text-fg">
                            {tok.call_count}
                          </td>
                          <td className="tabular-nums whitespace-nowrap px-4 py-3 text-fg-muted">
                            {formatTimestamp(tok.last_used_at)}
                          </td>
                          <td className="whitespace-nowrap px-4 py-3">
                            <Badge tone={statusTone}>{statusLabel}</Badge>
                          </td>
                          <td className="whitespace-nowrap px-4 py-3 text-right">
                            {revoked ? (
                              <span className="tabular-nums text-[11px] text-fg-muted">
                                {formatTimestamp(tok.revoked_at)}
                              </span>
                            ) : (
                              <div className="inline-flex items-center justify-end gap-1.5">
                                {!canCopyRow ? (
                                  <span
                                    className="mr-1 text-[11px] text-fg-muted"
                                    title={uncopyableHint}
                                  >
                                    {uncopyableLabel}
                                  </span>
                                ) : null}
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  disabled={!canCopyRow || Boolean(revealingAction)}
                                  loading={isCopying}
                                  title={canCopyRow ? '复制完整 Token' : uncopyableHint}
                                  onClick={() => void handleRevealCopy(tok)}
                                  leftIcon={
                                    isRowCopied ? (
                                      <Check className="h-3 w-3 text-success" aria-hidden="true" />
                                    ) : (
                                      <Copy className="h-3 w-3" aria-hidden="true" />
                                    )
                                  }
                                >
                                  {isRowCopied ? '已复制' : '复制'}
                                </Button>
                                <Button
                                  variant={isApplied ? 'primary' : 'secondary'}
                                  size="sm"
                                  disabled={!canCopyRow || Boolean(revealingAction)}
                                  loading={isFilling}
                                  title={
                                    canCopyRow
                                      ? '填入下方所有 MCP 客户端配置片段'
                                      : uncopyableHint
                                  }
                                  onClick={() => void handleRevealFill(tok)}
                                  leftIcon={
                                    isApplied ? (
                                      <Check className="h-3 w-3" aria-hidden="true" />
                                    ) : (
                                      <SlidersHorizontal className="h-3 w-3" aria-hidden="true" />
                                    )
                                  }
                                >
                                  {isApplied ? '已填入' : '填入配置'}
                                </Button>
                                <Button
                                  variant="danger-subtle"
                                  size="sm"
                                  onClick={() => setRevokeTarget(tok)}
                                  leftIcon={<Ban className="h-3 w-3" aria-hidden="true" />}
                                >
                                  吊销
                                </Button>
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

          {/* MCP configuration snippets */}
          <section className="overflow-hidden rounded-xl border border-border bg-surface">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-semibold text-fg">MCP 接入配置</h2>
                <div
                  className="inline-flex flex-wrap rounded-md border border-border bg-muted p-0.5"
                  role="tablist"
                  aria-label="MCP 客户端配置"
                >
                  {mcpConfigs.map((cfg) => (
                    <button
                      key={cfg.id}
                      type="button"
                      role="tab"
                      aria-selected={activeClientTab === cfg.id}
                      onClick={() => setActiveClientTab(cfg.id)}
                      className={`mv-interactive mv-touch-target inline-flex items-center justify-center rounded-sm px-2 py-1 text-xs font-medium ${
                        activeClientTab === cfg.id
                          ? 'bg-surface text-fg shadow-xs'
                          : 'text-fg-muted hover:text-fg'
                      }`}
                    >
                      {cfg.label}
                    </button>
                  ))}
                </div>
              </div>

              {!currentSnippet.secondary ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() =>
                    void handleCopyConfigSnippet(
                      `snippet-${currentSnippet.id}`,
                      currentSnippet.content,
                      ` ${currentSnippet.label} 配置`,
                    )
                  }
                  leftIcon={
                    copiedId === `snippet-${currentSnippet.id}` ? (
                      <Check className="h-3 w-3 text-success" aria-hidden="true" />
                    ) : (
                      <Copy className="h-3 w-3" aria-hidden="true" />
                    )
                  }
                >
                  {copiedId === `snippet-${currentSnippet.id}` ? '已复制' : '复制配置'}
                </Button>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted px-4 py-2 text-[11px] text-fg-muted">
              <span className="min-w-0 max-w-full break-all font-mono">
                {currentSnippet.fileHint}
              </span>
              <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
                {activeConfigToken ? (
                  <>
                    <Badge
                      tone={activeTokenExpired ? 'warning' : 'success'}
                      shrink
                      className="max-w-full"
                      title={activeConfigLabel}
                    >
                      <span className="min-w-0 truncate">{activeConfigLabel}</span>
                    </Badge>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={handleResetConfigToken}
                      leftIcon={<RotateCcw className="h-3 w-3" aria-hidden="true" />}
                    >
                      恢复占位符
                    </Button>
                  </>
                ) : (
                  <span>点击上方 Token 的「填入配置」或自行替换占位符</span>
                )}
                {currentSnippet.secondary ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() =>
                      void handleCopyConfigSnippet(
                        `snippet-${currentSnippet.id}-cli`,
                        currentSnippet.content,
                        ` ${currentSnippet.label} CLI 命令`,
                      )
                    }
                    leftIcon={
                      copiedId === `snippet-${currentSnippet.id}-cli` ? (
                        <Check className="h-3 w-3 text-success" aria-hidden="true" />
                      ) : (
                        <Copy className="h-3 w-3" aria-hidden="true" />
                      )
                    }
                  >
                    {copiedId === `snippet-${currentSnippet.id}-cli` ? '已复制' : '复制 CLI 命令'}
                  </Button>
                ) : null}
              </div>
            </div>

            <pre className="overflow-x-auto bg-bg p-4 font-mono text-xs leading-relaxed text-fg">
              {currentSnippet.content}
            </pre>

            {currentSnippet.secondary ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 border-y border-border bg-muted px-4 py-2 text-[11px] text-fg-muted">
                  <span className="font-mono">{currentSnippet.secondary.fileHint}</span>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() =>
                      void handleCopyConfigSnippet(
                        `snippet-${currentSnippet.secondary!.id}`,
                        currentSnippet.secondary!.content,
                        ` ${currentSnippet.secondary!.label} 配置`,
                      )
                    }
                    leftIcon={
                      copiedId === `snippet-${currentSnippet.secondary.id}` ? (
                        <Check className="h-3 w-3 text-success" aria-hidden="true" />
                      ) : (
                        <Copy className="h-3 w-3" aria-hidden="true" />
                      )
                    }
                  >
                    {copiedId === `snippet-${currentSnippet.secondary.id}`
                      ? '已复制'
                      : `复制 ${currentSnippet.secondary.label}`}
                  </Button>
                </div>
                <pre className="overflow-x-auto bg-bg p-4 font-mono text-xs leading-relaxed text-fg">
                  {currentSnippet.secondary.content}
                </pre>
              </>
            ) : null}
          </section>
        </div>
      </div>

      {/* Revoke confirmation modal */}
      <Modal
        open={revokeTarget !== null}
        onClose={() => setRevokeTarget(null)}
        title="吊销 Token"
        description="吊销后该 Token 将彻底清除密文且无法复制，使用它的 MCP 客户端将立即收到 401。"
        maxWidth="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setRevokeTarget(null)}>
              取消
            </Button>
            <Button
              variant="danger"
              loading={revokeMutation.isPending}
              onClick={() => {
                if (revokeTarget) {
                  revokeMutation.mutate(revokeTarget.id);
                }
              }}
            >
              确认吊销
            </Button>
          </>
        }
      >
        {revokeTarget ? (
          <p className="text-xs text-fg-secondary">
            确定吊销 <strong className="text-fg">{revokeTarget.name}</strong>（
            <span className="font-mono">{revokeTarget.token_prefix}…</span>）吗？
          </p>
        ) : null}
      </Modal>
    </div>
  );
}
