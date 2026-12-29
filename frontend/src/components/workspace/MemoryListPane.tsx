import { useEffect, useRef } from 'react';
import { BookOpen, Filter, Pin, Plus, Search, WifiOff, X } from 'lucide-react';
import type { MemoryItem } from '../../api/types';
import {
  CATEGORY_LABEL_MAP,
  formatRelativeTime,
  formatScopeLabel,
} from '../../lib/domain';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { EmptyState } from '../ui/EmptyState';
import { ErrorBanner } from '../ui/ErrorBanner';
import { MemoryListSkeleton } from '../ui/Skeleton';

export interface MemoryListPaneProps {
  items: MemoryItem[];
  total: number;
  isLoading: boolean;
  isPaused?: boolean;
  isError: boolean;
  errorMessage?: string;
  refreshError?: string | null;
  onRetry: () => void;
  searchText: string;
  onSearchChange: (value: string) => void;
  selectedId: string | null;
  onSelectMemory: (id: string) => void;
  onCreateNew: () => void;
  hasActiveFilters: boolean;
  onClearFilters: () => void;
  onOpenMobileFilters?: () => void;
  hasMore: boolean;
  isLoadingMore: boolean;
  loadMoreError?: string | null;
  onLoadMore: () => void;
  resetScrollKey: string;
  deferredEmbeddingCount?: number;
  onReembed?: () => void;
  isReembedding?: boolean;
}

export function MemoryListPane({
  items,
  total,
  isLoading,
  isPaused = false,
  isError,
  errorMessage,
  refreshError,
  onRetry,
  searchText,
  onSearchChange,
  selectedId,
  onSelectMemory,
  onCreateNew,
  hasActiveFilters,
  onClearFilters,
  onOpenMobileFilters,
  hasMore,
  isLoadingMore,
  loadMoreError,
  onLoadMore,
  resetScrollKey,
  deferredEmbeddingCount = 0,
  onReembed,
  isReembedding = false,
}: MemoryListPaneProps) {
  const scrollContainerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }
  }, [resetScrollKey]);
  return (
    <section
      aria-label="记忆列表"
      className="flex h-full w-full min-w-0 flex-col bg-surface"
    >
      <div className="flex shrink-0 flex-col gap-2 border-b border-border p-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            {onOpenMobileFilters ? (
              <Button
                variant="secondary"
                size="icon"
                onClick={onOpenMobileFilters}
                aria-label="打开筛选"
                className="xl:hidden"
              >
                <Filter className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            ) : null}
            <h1 className="truncate text-sm font-semibold text-fg">记忆清单</h1>
            <span className="tabular-nums text-xs text-fg-muted">{total}</span>
          </div>
          <Button
            variant="primary"
            size="sm"
            onClick={onCreateNew}
            leftIcon={<Plus className="h-3.5 w-3.5" aria-hidden="true" />}
          >
            新建记忆
          </Button>
        </div>

        <div className="relative">
          <Search
            className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-fg-muted"
            aria-hidden="true"
          />
          <input
            type="search"
            value={searchText}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="按编号 (M-1)、标题或正文筛选…"
            aria-label="关键词筛选记忆"
            className="mv-touch-target mv-search-input-with-clear h-8 w-full rounded-md border border-border-control bg-bg pr-8 pl-8 text-xs text-fg placeholder:text-fg-muted focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-accent"
          />
          {searchText ? (
            <button
              type="button"
              onClick={() => onSearchChange('')}
              aria-label="清空搜索"
              className="mv-interactive mv-touch-target mv-search-clear-btn absolute top-1/2 right-1 inline-flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-sm text-fg-muted hover:bg-surface-hover hover:text-fg"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          ) : null}
        </div>

        {deferredEmbeddingCount > 0 && onReembed ? (
          <div
            role="status"
            className="flex items-center justify-between gap-2 rounded-md border border-warning-border bg-warning-subtle px-2 py-1 text-[11px] text-warning"
          >
            <span className="min-w-0 truncate tabular-nums">
              {deferredEmbeddingCount} 条活跃记忆待向量化
            </span>
            <Button
              variant="secondary"
              size="sm"
              loading={isReembedding}
              onClick={onReembed}
            >
              补算向量
            </Button>
          </div>
        ) : null}
      </div>

      <div ref={scrollContainerRef} className="min-h-0 flex-1 overflow-y-auto">
        {isError && items.length === 0 ? (
          <div className="p-3">
            <ErrorBanner message={errorMessage ?? '加载记忆列表失败'} onRetry={onRetry} />
          </div>
        ) : isLoading ? (
          <MemoryListSkeleton rows={6} />
        ) : isPaused && items.length === 0 ? (
          <EmptyState
            icon={<WifiOff className="h-5 w-5" aria-hidden="true" />}
            title="当前处于离线状态"
            description="暂无法加载记忆列表，恢复联网后将自动加载。"
            action={
              <Button variant="secondary" size="sm" onClick={onRetry}>
                重试
              </Button>
            }
          />
        ) : items.length === 0 ? (
          <EmptyState
            icon={<BookOpen className="h-5 w-5" aria-hidden="true" />}
            title={hasActiveFilters || searchText ? '没有匹配的记忆' : '还没有任何记忆'}
            action={
              hasActiveFilters || searchText ? (
                <Button variant="secondary" size="sm" onClick={onClearFilters}>
                  清空筛选
                </Button>
              ) : (
                <Button
                  variant="primary"
                  size="sm"
                  onClick={onCreateNew}
                  leftIcon={<Plus className="h-3.5 w-3.5" aria-hidden="true" />}
                >
                  新建记忆
                </Button>
              )
            }
          />
        ) : (
          <>
            {refreshError ? (
              <div className="border-b border-border p-3">
                <ErrorBanner message={refreshError} onRetry={onRetry} />
              </div>
            ) : null}
            <ul role="listbox" aria-label="记忆条目" className="flex flex-col">
              {items.map((item) => {
                const selected = item.id === selectedId;
                return (
                  <li key={item.id} className="border-b border-border">
                    <button
                      type="button"
                      role="option"
                      aria-selected={selected}
                      onClick={() => onSelectMemory(item.id)}
                      className={`mv-interactive mv-touch-target flex w-full min-w-0 flex-col gap-1.5 px-3 py-3 text-left ${
                        selected
                          ? 'bg-accent-subtle text-fg'
                          : 'mv-row-hover bg-surface text-fg'
                      }`}
                    >
                      <div className="flex w-full min-w-0 items-center gap-1.5">
                        <span className="shrink-0 font-mono text-[11px] font-medium text-fg-muted tabular-nums">
                          {item.ref}
                        </span>
                        <Badge mono tone={selected ? 'accent' : 'neutral'} className="max-w-[140px] truncate">
                          {formatScopeLabel(item.scope)}
                        </Badge>
                        <span className="shrink-0 text-[11px] text-fg-muted">
                          {CATEGORY_LABEL_MAP[item.category]}
                        </span>
                        {item.pinned ? (
                          <Pin
                            className="h-3 w-3 shrink-0 text-accent"
                            aria-label="已置顶"
                          />
                        ) : null}
                        {!item.has_embedding ? (
                          <Badge tone="warning" className="px-1.5 py-0 text-[10px]">
                            待向量化
                          </Badge>
                        ) : null}
                        <span className="tabular-nums ml-auto shrink-0 text-[11px] text-fg-muted">
                          {formatRelativeTime(item.updated_at)}
                        </span>
                      </div>

                      <p className="line-clamp-2 w-full min-w-0 break-words text-[13px] leading-snug font-medium text-fg">
                        {item.title}
                      </p>

                      {item.tags.length > 0 ? (
                        <div className="flex flex-wrap items-center gap-1">
                          {item.tags.slice(0, 3).map((tag) => (
                            <span
                              key={tag}
                              className="max-w-[120px] truncate rounded-sm bg-muted px-1.5 py-0.5 font-mono text-[10px] text-fg-secondary"
                            >
                              #{tag}
                            </span>
                          ))}
                          {item.tags.length > 3 ? (
                            <span className="tabular-nums text-[10px] text-fg-muted">
                              +{item.tags.length - 3}
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                    </button>
                  </li>
                );
              })}
            </ul>

            {loadMoreError ? (
              <div className="p-3">
                <ErrorBanner message={loadMoreError} onRetry={onLoadMore} />
              </div>
            ) : hasMore ? (
              <div className="flex items-center justify-between gap-2 border-b border-border bg-bg px-3 py-2 text-xs text-fg-muted">
                <span className="tabular-nums">
                  已加载 {items.length} / {total}
                </span>
                <Button
                  variant="secondary"
                  size="sm"
                  loading={isLoadingMore}
                  onClick={onLoadMore}
                >
                  加载更多
                </Button>
              </div>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}
