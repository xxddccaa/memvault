import { useEffect, useId, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  ArrowRight,
  BookOpen,
  ChevronDown,
  ChevronRight,
  History,
  Pencil,
  Pin,
  PinOff,
  RotateCcw,
  Trash2,
  WifiOff,
  X,
} from 'lucide-react';
import type { MemoryDetailResponse } from '../../api/types';
import {
  CATEGORY_LABEL_MAP,
  STATUS_LABEL_MAP,
  formatScopeLabel,
  formatTimestamp,
} from '../../lib/domain';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { EmptyState } from '../ui/EmptyState';
import { ErrorBanner } from '../ui/ErrorBanner';
import { MarkdownView } from '../ui/MarkdownView';
import { Modal, useFocusIsolation } from '../ui/Modal';
import { MemoryDetailSkeleton } from '../ui/Skeleton';

export interface MemoryDetailPaneProps {
  detail: MemoryDetailResponse | undefined;
  isLoading: boolean;
  isPaused?: boolean;
  isError: boolean;
  errorMessage?: string;
  onRetry: () => void;
  onBackMobile?: () => void;
  onEdit: () => void;
  onTogglePin: (id: string, pinned: boolean) => void;
  isTogglingPin: boolean;
  onRollback: (id: string, version: number) => Promise<void>;
  isRollingBack: boolean;
  onArchive: (id: string, reason?: string) => Promise<void>;
  isArchiving: boolean;
  onRestore: (id: string) => Promise<void>;
  isRestoring: boolean;
  onDelete: (id: string) => Promise<void>;
  isDeleting: boolean;
  onSelectTag: (tag: string) => void;
  onNavigateMemory: (id: string) => void;
}

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return false;
    }
    return window.matchMedia(query).matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mql = window.matchMedia(query);
    const onChange = () => setMatches(mql.matches);
    onChange();
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange);
      return () => mql.removeEventListener('change', onChange);
    }
    mql.addListener?.(onChange);
    return () => mql.removeListener?.(onChange);
  }, [query]);

  return matches;
}

export function MemoryDetailPane({
  detail,
  isLoading,
  isPaused = false,
  isError,
  errorMessage,
  onRetry,
  onBackMobile,
  onEdit,
  onTogglePin,
  isTogglingPin,
  onRollback,
  isRollingBack,
  onArchive,
  isArchiving,
  onRestore,
  isRestoring,
  onDelete,
  isDeleting,
  onSelectTag,
  onNavigateMemory,
}: MemoryDetailPaneProps) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const [expandedVersion, setExpandedVersion] = useState<number | null>(null);
  const [archiveTarget, setArchiveTarget] = useState<{ id: string; title: string } | null>(
    null,
  );
  const [archiveReason, setArchiveReason] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; title: string } | null>(
    null,
  );
  const historyTitleId = useId();
  const isWideHistory = useMediaQuery('(min-width: 1440px)');
  const currentMemoryId = detail?.memory.id ?? null;
  const isModalHistory =
    Boolean(detail) && !isLoading && !isPaused && !isError && historyOpen && !isWideHistory;
  const { rootRef: historyRootRef, panelRef: historyPanelRef } = useFocusIsolation<
    HTMLDivElement,
    HTMLElement
  >(isModalHistory, () => setHistoryOpen(false));

  useEffect(() => {
    // Cancel pending confirmations and reset expanded revision when the viewed memory changes.
    setArchiveTarget(null);
    setArchiveReason('');
    setDeleteTarget(null);
    setExpandedVersion(null);
  }, [currentMemoryId]);

  if (isLoading) {
    return (
      <div className="h-full overflow-y-auto bg-bg">
        <MemoryDetailSkeleton />
      </div>
    );
  }

  if (isError) {
    return (
      <div className="flex h-full flex-col gap-3 bg-bg p-6">
        {onBackMobile ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={onBackMobile}
            leftIcon={<ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />}
            className="self-start md:hidden"
          >
            返回列表
          </Button>
        ) : null}
        <ErrorBanner message={errorMessage ?? '加载记忆详情失败'} onRetry={onRetry} />
      </div>
    );
  }

  if (isPaused && !detail) {
    return (
      <div className="flex h-full flex-col gap-3 bg-bg p-6">
        {onBackMobile ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={onBackMobile}
            leftIcon={<ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />}
            className="self-start md:hidden"
          >
            返回列表
          </Button>
        ) : null}
        <EmptyState
          icon={<WifiOff className="h-5 w-5" aria-hidden="true" />}
          title="当前处于离线状态"
          description="暂无法加载该记忆详情，恢复联网后将自动加载。"
          action={
            <Button variant="secondary" size="sm" onClick={onRetry}>
              重试
            </Button>
          }
        />
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="flex h-full flex-col gap-3 bg-bg p-6">
        {onBackMobile ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={onBackMobile}
            leftIcon={<ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />}
            className="self-start md:hidden"
          >
            返回列表
          </Button>
        ) : null}
        <EmptyState
          icon={<BookOpen className="h-5 w-5" aria-hidden="true" />}
          title="暂未获取到记忆详情"
          action={
            <Button variant="secondary" size="sm" onClick={onRetry}>
              重试
            </Button>
          }
        />
      </div>
    );
  }

  const { memory, revisions, supersedes, superseded_by_memory: supersededBy } = detail;

  const confirmArchive = async () => {
    if (!archiveTarget) {
      return;
    }
    try {
      await onArchive(archiveTarget.id, archiveReason.trim() || undefined);
      setArchiveReason('');
      setArchiveTarget(null);
    } catch {
      // Keep dialog open for retry; mutation onError shows feedback toast.
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget) {
      return;
    }
    try {
      await onDelete(deleteTarget.id);
      setDeleteTarget(null);
    } catch {
      // Keep dialog open for retry; mutation onError shows feedback toast.
    }
  };

  const historyContent = (
    <>
      <div className="flex items-center justify-between border-b border-border px-3 py-2">
        <div className="flex items-center gap-1">
          <h2 id={historyTitleId} className="text-xs font-semibold text-fg">
            版本历史
          </h2>
          <span className="tabular-nums text-[11px] text-fg-muted">
            ({revisions.length})
          </span>
        </div>
        <button
          type="button"
          onClick={() => setHistoryOpen(false)}
          aria-label="关闭版本历史"
          className="mv-interactive mv-touch-target inline-flex items-center justify-center rounded-sm p-1 text-fg-muted hover:bg-surface-hover hover:text-fg"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {revisions.length === 0 ? (
          <p className="p-4 text-xs text-fg-muted">暂无历史版本记录</p>
        ) : (
          <ul className="flex flex-col">
            {revisions.map((rev, idx) => {
              const expanded = expandedVersion === rev.version;
              return (
                <li key={rev.id} className="border-b border-border p-3 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Badge mono tone={idx === 0 ? 'accent' : 'neutral'}>
                        v{rev.version}
                      </Badge>
                      <span className="tabular-nums text-[11px] text-fg-muted">
                        {formatTimestamp(rev.created_at)}
                      </span>
                    </div>
                    {idx > 0 ? (
                      <Button
                        variant="secondary"
                        size="sm"
                        loading={isRollingBack}
                        onClick={() =>
                          void onRollback(memory.id, rev.version).catch(() => undefined)
                        }
                        leftIcon={<RotateCcw className="h-3 w-3" aria-hidden="true" />}
                      >
                        回滚
                      </Button>
                    ) : (
                      <span className="text-[11px] text-fg-muted">最新</span>
                    )}
                  </div>
                  <p className="mt-2 break-words font-medium text-fg">{rev.title}</p>
                  {rev.change_note ? (
                    <p className="mt-1 text-[11px] text-fg-secondary">{rev.change_note}</p>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => setExpandedVersion(expanded ? null : rev.version)}
                    className="mv-touch-target mt-2 inline-flex items-center gap-1 text-[11px] text-accent hover:underline"
                  >
                    {expanded ? (
                      <ChevronDown className="h-3 w-3" aria-hidden="true" />
                    ) : (
                      <ChevronRight className="h-3 w-3" aria-hidden="true" />
                    )}
                    <span>{expanded ? '收起内容' : '查看内容'}</span>
                  </button>
                  {expanded ? (
                    <div className="mt-2 rounded-md border border-border bg-bg p-3">
                      <MarkdownView content={rev.content} />
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </>
  );

  return (
    <div className="relative flex h-full min-w-0 flex-col bg-bg">
      {/* Toolbar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-surface px-4 py-2">
        <div className="flex max-w-full min-w-0 flex-wrap items-center gap-2">
          {onBackMobile ? (
            <Button
              variant="ghost"
              size="icon"
              onClick={onBackMobile}
              aria-label="返回列表"
              className="md:hidden"
            >
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            </Button>
          ) : null}
          <Badge mono shrink title={memory.scope} className="max-w-full overflow-hidden">
            <span className="sr-only">空间：{memory.scope}</span>
            <span aria-hidden="true" className="min-w-0 truncate">
              {formatScopeLabel(memory.scope)}
            </span>
          </Badge>
          <Badge>{CATEGORY_LABEL_MAP[memory.category]}</Badge>
          {memory.status !== 'active' ? (
            <Badge tone={memory.status === 'archived' ? 'danger' : 'warning'}>
              {STATUS_LABEL_MAP[memory.status]}
            </Badge>
          ) : null}
          {!memory.has_embedding ? (
            <Badge tone="warning">待向量化</Badge>
          ) : null}
          <Badge mono title={memory.id} className="shrink-0 tabular-nums">
            {memory.ref}
          </Badge>
          <span className="hidden min-w-0 break-all font-mono text-[11px] text-fg-muted sm:inline">
            {memory.id}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onTogglePin(memory.id, !memory.pinned)}
            loading={isTogglingPin}
            leftIcon={
              memory.pinned ? (
                <PinOff className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <Pin className="h-3.5 w-3.5" aria-hidden="true" />
              )
            }
          >
            {memory.pinned ? '取消置顶' : '置顶'}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setHistoryOpen((prev) => !prev)}
            aria-expanded={historyOpen}
            aria-haspopup={isWideHistory ? undefined : 'dialog'}
            leftIcon={<History className="h-3.5 w-3.5" aria-hidden="true" />}
          >
            版本历史
            <span className="tabular-nums text-[11px] text-fg-muted">
              ({revisions.length})
            </span>
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={onEdit}
            leftIcon={<Pencil className="h-3.5 w-3.5" aria-hidden="true" />}
          >
            编辑
          </Button>
          {memory.status === 'archived' ? (
            <Button
              variant="secondary"
              size="sm"
              loading={isRestoring}
              onClick={() => void onRestore(memory.id).catch(() => undefined)}
              leftIcon={<ArchiveRestore className="h-3.5 w-3.5" aria-hidden="true" />}
            >
              恢复
            </Button>
          ) : (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setArchiveTarget({ id: memory.id, title: memory.title })}
              leftIcon={<Archive className="h-3.5 w-3.5" aria-hidden="true" />}
            >
              归档
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setDeleteTarget({ id: memory.id, title: memory.title })}
            className="text-danger hover:bg-danger-subtle hover:text-danger"
            leftIcon={<Trash2 className="h-3.5 w-3.5" aria-hidden="true" />}
          >
            删除
          </Button>
        </div>
      </div>

      {/* Content & responsive history panel (drawer < 1440px, inline >= 1440px) */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <article className="min-w-0 flex-1 overflow-y-auto px-4 py-6 sm:px-6">
          <div className="mx-auto flex max-w-3xl flex-col gap-4">
            <header className="flex flex-col gap-2 border-b border-border pb-4">
              <h1 className="break-words text-xl font-semibold text-fg">{memory.title}</h1>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-fg-muted">
                <span className="tabular-nums">更新：{formatTimestamp(memory.updated_at)}</span>
                <span className="tabular-nums">创建：{formatTimestamp(memory.created_at)}</span>
                {memory.embedding_model ? (
                  <span className="font-mono text-[11px]">向量：{memory.embedding_model}</span>
                ) : null}
              </div>
              {memory.tags.length > 0 ? (
                <div className="mt-1 flex flex-wrap gap-1">
                  {memory.tags.map((tag) => (
                    <button
                      key={tag}
                      type="button"
                      onClick={() => onSelectTag(tag)}
                      className="mv-interactive mv-touch-target inline-flex items-center justify-center rounded-sm border border-border bg-surface px-2 py-0.5 font-mono text-[11px] text-fg-secondary hover:bg-surface-hover hover:text-fg"
                    >
                      #{tag}
                    </button>
                  ))}
                </div>
              ) : null}
            </header>

            {memory.archive_reason ? (
              <div className="rounded-md border border-danger-border bg-danger-subtle px-3 py-2 text-xs text-danger">
                归档原因：{memory.archive_reason}
              </div>
            ) : null}

            {/* Supersession lineage */}
            {supersededBy || supersedes.length > 0 ? (
              <div className="flex flex-col gap-2 rounded-lg border border-border bg-surface p-3 text-xs">
                {supersededBy ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-fg-muted">已被新记忆替代：</span>
                    <button
                      type="button"
                      onClick={() => onNavigateMemory(supersededBy.id)}
                      className="mv-touch-target inline-flex min-w-0 items-center gap-1 font-medium text-accent hover:underline"
                    >
                      <span className="shrink-0 font-mono text-[11px] tabular-nums">
                        {supersededBy.ref}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="truncate">{supersededBy.title}</span>
                      <ArrowRight className="h-3 w-3 shrink-0" aria-hidden="true" />
                    </button>
                  </div>
                ) : null}
                {supersedes.length > 0 ? (
                  <div className="flex flex-col gap-1">
                    <span className="text-fg-muted">本条记忆替代了：</span>
                    <div className="flex flex-wrap gap-2">
                      {supersedes.map((old) => (
                        <button
                          key={old.id}
                          type="button"
                          onClick={() => onNavigateMemory(old.id)}
                          className="mv-touch-target inline-flex max-w-full items-center gap-1 rounded-sm border border-border bg-bg px-2 py-0.5 text-fg-secondary hover:bg-surface-hover hover:text-fg"
                        >
                          <span className="shrink-0 font-mono text-[11px] tabular-nums text-fg-muted">
                            {old.ref}
                          </span>
                          <span aria-hidden="true" className="text-fg-muted">
                            ·
                          </span>
                          <span className="truncate">{old.title}</span>
                          <span className="font-mono text-[10px] text-fg-muted">{old.id}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="pt-2">
              <MarkdownView content={memory.content} />
            </div>
          </div>
        </article>

        {historyOpen && isWideHistory ? (
          <aside
            aria-labelledby={historyTitleId}
            className="mv-history-aside flex h-full w-72 shrink-0 flex-col border-l border-border bg-surface"
          >
            {historyContent}
          </aside>
        ) : null}
      </div>

      {/* Modal history drawer below 1440px sharing the app focus-isolation stack */}
      {isModalHistory && typeof document !== 'undefined'
        ? createPortal(
            <div ref={historyRootRef} className="fixed inset-0 z-40" role="presentation">
              <div
                className="mv-scrim fixed inset-0"
                aria-hidden="true"
                onClick={() => setHistoryOpen(false)}
              />
              <aside
                ref={historyPanelRef}
                role="dialog"
                aria-modal="true"
                aria-labelledby={historyTitleId}
                tabIndex={-1}
                className="mv-drawer mv-history-aside fixed inset-y-0 right-0 z-50 flex h-full w-full max-w-sm flex-col border-l border-border-strong bg-surface outline-none"
              >
                {historyContent}
              </aside>
            </div>,
            document.body,
          )
        : null}

      {/* Archive confirmation modal */}
      <Modal
        open={archiveTarget !== null}
        onClose={() => setArchiveTarget(null)}
        title="归档记忆"
        description="归档后将从默认召回中排除，随时可在「已归档」中恢复。"
        maxWidth="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setArchiveTarget(null)}>
              取消
            </Button>
            <Button
              variant="primary"
              loading={isArchiving}
              onClick={() => void confirmArchive()}
            >
              确认归档
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-2">
          {archiveTarget ? (
            <p className="text-xs text-fg-secondary">
              归档目标：<strong className="text-fg">{archiveTarget.title}</strong>（
              <span className="font-mono">{archiveTarget.id}</span>）
            </p>
          ) : null}
          <div className="flex flex-col gap-1">
            <label htmlFor="archive-reason" className="text-xs font-medium text-fg-secondary">
              归档原因（可选）
            </label>
            <input
              id="archive-reason"
              type="text"
              value={archiveReason}
              onChange={(e) => setArchiveReason(e.target.value)}
              placeholder="例如：架构已迁移至新方案"
              className="mv-touch-target h-9 rounded-md border border-border-control bg-bg px-3 text-xs text-fg placeholder:text-fg-muted focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-accent"
            />
          </div>
        </div>
      </Modal>

      {/* Permanent delete confirmation modal */}
      <Modal
        open={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        title="永久删除记忆"
        description="此操作将彻底移除记忆正文与全部版本历史，不可恢复。"
        maxWidth="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleteTarget(null)}>
              取消
            </Button>
            <Button
              variant="danger"
              loading={isDeleting}
              onClick={() => void confirmDelete()}
            >
              永久删除
            </Button>
          </>
        }
      >
        {deleteTarget ? (
          <p className="text-xs text-fg-secondary">
            确定永久删除 <strong className="text-fg">{deleteTarget.title}</strong>（
            <span className="font-mono">{deleteTarget.id}</span>）吗？
          </p>
        ) : null}
      </Modal>
    </div>
  );
}
