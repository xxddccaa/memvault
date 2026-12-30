import { Download, Folder, Globe, Layers, Tag as TagIcon, Upload, WifiOff, X } from 'lucide-react';
import type { MemoryCategory, MemoryStatus, TaxonomyResponse } from '../../api/types';
import { CATEGORIES, STATUSES, formatScopeLabel } from '../../lib/domain';
import { Button } from '../ui/Button';
import { ErrorBanner } from '../ui/ErrorBanner';
import { Skeleton } from '../ui/Skeleton';

export interface WorkspaceFilters {
  scope?: string;
  category?: MemoryCategory;
  tag?: string;
  status: MemoryStatus;
}

export interface TaxonomySidebarProps {
  taxonomy: TaxonomyResponse | undefined;
  isLoading: boolean;
  isPaused?: boolean;
  isError: boolean;
  errorMessage?: string;
  onRetry: () => void;
  filters: WorkspaceFilters;
  onChangeFilters: (patch: Partial<WorkspaceFilters>) => void;
  onCloseMobile?: () => void;
  onExportBackup?: () => void;
  isExportingBackup?: boolean;
  onOpenImportBackup?: () => void;
}

export function TaxonomySidebar({
  taxonomy,
  isLoading,
  isPaused = false,
  isError,
  errorMessage,
  onRetry,
  filters,
  onChangeFilters,
  onCloseMobile,
  onExportBackup,
  isExportingBackup = false,
  onOpenImportBackup,
}: TaxonomySidebarProps) {
  const globalEntry = taxonomy?.scopes.find((s) => s.scope === 'global');
  const projectScopes = (taxonomy?.scopes ?? [])
    .filter((s) => s.scope !== 'global')
    .sort((a, b) => a.scope.localeCompare(b.scope));

  const categoryCounts = new Map<MemoryCategory, number>();
  for (const item of taxonomy?.categories ?? []) {
    categoryCounts.set(item.category, item.count);
  }

  const totalForScopes = filters.category
    ? (taxonomy?.scopes ?? []).reduce(
        (sum, item) => sum + (item.filtered_count ?? item.active_count),
        0,
      )
    : (taxonomy?.status_counts[filters.status] ?? 0);
  const topTags = (taxonomy?.tags ?? []).slice(0, 24);
  const visibleTags = (() => {
    if (!filters.tag) {
      return topTags;
    }
    if (topTags.some((item) => item.tag === filters.tag)) {
      return topTags;
    }
    const matched = (taxonomy?.tags ?? []).find((item) => item.tag === filters.tag);
    return [{ tag: filters.tag, count: matched?.count ?? 0 }, ...topTags];
  })();

  return (
    <aside
      aria-label="记忆分类与筛选"
      className="flex h-full w-full flex-col overflow-y-auto bg-bg text-xs"
    >
      {onCloseMobile ? (
        <div className="flex h-12 shrink-0 items-center justify-between border-b border-border px-4 xl:hidden">
          <span className="font-semibold text-fg">筛选</span>
          <button
            type="button"
            onClick={onCloseMobile}
            aria-label="关闭筛选抽屉"
            className="mv-interactive mv-touch-target flex h-8 w-8 items-center justify-center rounded-md text-fg-muted hover:bg-surface-hover hover:text-fg"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      ) : null}

      <div className="flex flex-col gap-6 p-3">
        {isError ? (
          <ErrorBanner message={errorMessage ?? '分类加载失败'} onRetry={onRetry} />
        ) : isPaused ? (
          <div
            role="status"
            className="flex items-start gap-2 rounded-lg border border-border bg-surface px-3 py-2 text-[11px] text-fg-muted"
          >
            <WifiOff className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>当前处于离线状态，恢复联网后将自动加载分类。</span>
          </div>
        ) : null}

        {/* Status switcher */}
        <section className="flex flex-col gap-2">
          <h2 className="px-2 text-[11px] font-medium text-fg-muted">状态</h2>
          <div className="grid grid-cols-3 gap-1 rounded-md border border-border bg-muted p-0.5">
            {STATUSES.map((st) => {
              const active = filters.status === st.value;
              const count = taxonomy?.status_counts[st.value] ?? 0;
              return (
                <button
                  key={st.value}
                  type="button"
                  onClick={() => onChangeFilters({ status: st.value })}
                  aria-pressed={active}
                  className={`mv-interactive mv-touch-target flex flex-col items-center justify-center rounded-sm px-1 py-1 leading-tight ${
                    active
                      ? 'bg-surface text-fg font-medium shadow-xs'
                      : 'text-fg-muted hover:text-fg'
                  }`}
                >
                  <span>{st.label}</span>
                  <span className="tabular-nums text-[10px] text-fg-muted">{count}</span>
                </button>
              );
            })}
          </div>
        </section>

        {/* Scopes */}
        <section className="flex flex-col gap-1">
          <h2 className="mb-1 px-2 text-[11px] font-medium text-fg-muted">空间</h2>
          {isLoading ? (
            <div className="flex flex-col gap-1 px-2">
              <Skeleton className="h-6 w-full" />
              <Skeleton className="h-6 w-full" />
              <Skeleton className="h-6 w-4/5" />
            </div>
          ) : (
            <>
              <button
                type="button"
                onClick={() => onChangeFilters({ scope: undefined })}
                className={`mv-interactive mv-touch-target flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left ${
                  !filters.scope
                    ? 'bg-accent-subtle text-accent font-medium'
                    : 'text-fg-secondary hover:bg-surface-hover hover:text-fg'
                }`}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <Layers className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span className="truncate">全部空间</span>
                </span>
                <span className="tabular-nums shrink-0 text-[11px] opacity-80">{totalForScopes}</span>
              </button>

              <button
                type="button"
                onClick={() =>
                  onChangeFilters({ scope: filters.scope === 'global' ? undefined : 'global' })
                }
                aria-pressed={filters.scope === 'global'}
                className={`mv-interactive mv-touch-target flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left ${
                  filters.scope === 'global'
                    ? 'bg-accent-subtle text-accent font-medium'
                    : 'text-fg-secondary hover:bg-surface-hover hover:text-fg'
                }`}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <Globe className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span className="truncate">全局通用 (global)</span>
                </span>
                <span className="tabular-nums shrink-0 text-[11px] opacity-80">
                  {globalEntry?.filtered_count ?? globalEntry?.active_count ?? 0}
                </span>
              </button>

              {projectScopes.map((item) => {
                const selected = filters.scope === item.scope;
                return (
                  <button
                    key={item.scope}
                    type="button"
                    title={item.scope}
                    onClick={() =>
                      onChangeFilters({ scope: selected ? undefined : item.scope })
                    }
                    aria-pressed={selected}
                    className={`mv-interactive mv-touch-target flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left ${
                      selected
                        ? 'bg-accent-subtle text-accent font-medium'
                        : 'text-fg-secondary hover:bg-surface-hover hover:text-fg'
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <Folder className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span className="truncate font-mono text-[11px]">
                        {formatScopeLabel(item.scope)}
                      </span>
                    </span>
                    <span className="tabular-nums shrink-0 text-[11px] opacity-80">
                      {item.filtered_count ?? item.active_count}
                    </span>
                  </button>
                );
              })}
            </>
          )}
        </section>

        {/* Categories */}
        <section className="flex flex-col gap-1">
          <h2 className="mb-1 px-2 text-[11px] font-medium text-fg-muted">类别</h2>
          {CATEGORIES.map((cat) => {
            const selected = filters.category === cat.value;
            const count = categoryCounts.get(cat.value) ?? 0;
            return (
              <button
                key={cat.value}
                type="button"
                onClick={() =>
                  onChangeFilters({ category: selected ? undefined : cat.value })
                }
                aria-pressed={selected}
                className={`mv-interactive mv-touch-target flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left ${
                  selected
                    ? 'bg-accent-subtle text-accent font-medium'
                    : 'text-fg-secondary hover:bg-surface-hover hover:text-fg'
                }`}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span className="truncate">{cat.label}</span>
                  <span className="truncate font-mono text-[10px] text-fg-muted">{cat.value}</span>
                </span>
                <span className="tabular-nums shrink-0 text-[11px] opacity-80">{count}</span>
              </button>
            );
          })}
        </section>

        {/* Frequent tags */}
        <section className="flex flex-col gap-2">
          <div className="flex items-center justify-between px-2">
            <h2 className="flex items-center gap-1 text-[11px] font-medium text-fg-muted">
              <TagIcon className="h-3 w-3" aria-hidden="true" />
              <span>高频标签</span>
            </h2>
            {filters.tag ? (
              <button
                type="button"
                onClick={() => onChangeFilters({ tag: undefined })}
                className="mv-touch-target inline-flex items-center justify-center text-[11px] text-accent hover:underline"
              >
                清除
              </button>
            ) : null}
          </div>
          {isLoading ? (
            <div className="flex flex-wrap gap-1 px-2">
              <Skeleton className="h-5 w-12" />
              <Skeleton className="h-5 w-16" />
              <Skeleton className="h-5 w-10" />
            </div>
          ) : isPaused ? (
            <p className="px-2 text-[11px] text-fg-muted">离线暂停加载</p>
          ) : visibleTags.length === 0 ? (
            <p className="px-2 text-[11px] text-fg-muted">暂无标签</p>
          ) : (
            <div className="flex flex-wrap gap-1 px-1">
              {visibleTags.map((t) => {
                const selected = filters.tag === t.tag;
                return (
                  <button
                    key={t.tag}
                    type="button"
                    onClick={() => onChangeFilters({ tag: selected ? undefined : t.tag })}
                    aria-pressed={selected}
                    className={`mv-interactive mv-touch-target inline-flex max-w-full items-center gap-1 rounded-sm border px-2 py-0.5 font-mono text-[11px] ${
                      selected
                        ? 'border-accent-border bg-accent-subtle text-accent font-medium'
                        : 'border-border bg-surface text-fg-secondary hover:bg-surface-hover hover:text-fg'
                    }`}
                  >
                    <span className="truncate">#{t.tag}</span>
                    <span className="tabular-nums text-[10px] opacity-70">{t.count}</span>
                  </button>
                );
              })}
            </div>
          )}
        </section>
      </div>

      {onExportBackup || onOpenImportBackup ? (
        <div className="mt-auto shrink-0 border-t border-border p-3">
          <h2 className="mb-2 px-1 text-[11px] font-medium text-fg-muted">备份</h2>
          <div className="flex items-center gap-2">
            {onExportBackup ? (
              <Button
                variant="secondary"
                size="sm"
                loading={isExportingBackup}
                onClick={onExportBackup}
                leftIcon={<Download className="h-3.5 w-3.5" aria-hidden="true" />}
                className="min-w-0 flex-1"
              >
                导出备份
              </Button>
            ) : null}
            {onOpenImportBackup ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={onOpenImportBackup}
                leftIcon={<Upload className="h-3.5 w-3.5" aria-hidden="true" />}
                className="min-w-0 flex-1"
              >
                导入备份
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </aside>
  );
}
