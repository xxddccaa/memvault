import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Activity, ChevronLeft, ChevronRight, RefreshCw, WifiOff } from 'lucide-react';
import { api } from '../api/client';
import type { McpToolName } from '../api/types';
import { MCP_TOOLS, formatScopeLabel, formatTimestamp } from '../lib/domain';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { EmptyState } from '../components/ui/EmptyState';
import { ErrorBanner } from '../components/ui/ErrorBanner';
import { TableSkeleton } from '../components/ui/Skeleton';

const PAGE_SIZE = 50;

export function ActivityPage() {
  const [toolFilter, setToolFilter] = useState<string>('');
  const [onlyZeroHits, setOnlyZeroHits] = useState(false);
  const [offset, setOffset] = useState(0);

  const auditQuery = useQuery({
    queryKey: ['audit', toolFilter, onlyZeroHits, offset],
    queryFn: ({ signal }) =>
      api.listAudit(
        {
          tool_name: toolFilter ? (toolFilter as McpToolName) : undefined,
          only_zero_hits: onlyZeroHits || undefined,
          limit: PAGE_SIZE,
          offset,
        },
        signal,
      ),
  });

  const items = auditQuery.data?.items ?? [];
  const total = auditQuery.data?.total ?? 0;
  const hasPrev = offset > 0;
  const hasNext = offset + PAGE_SIZE < total;

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-bg">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border bg-surface px-4 py-3 sm:px-6">
        <div className="flex items-center gap-2">
          <Activity className="h-4 w-4 text-accent" aria-hidden="true" />
          <h1 className="text-sm font-semibold text-fg">调用日志</h1>
          <span className="tabular-nums text-xs text-fg-muted">{total}</span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={toolFilter}
            onChange={(e) => {
              setToolFilter(e.target.value);
              setOffset(0);
            }}
            aria-label="按工具筛选"
            className="mv-touch-target h-8 rounded-md border border-border-control bg-bg px-2 font-mono text-xs text-fg focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-accent"
          >
            <option value="">全部工具</option>
            {MCP_TOOLS.map((tool) => (
              <option key={tool.value} value={tool.value}>
                {tool.label}
              </option>
            ))}
          </select>

          <button
            type="button"
            role="switch"
            aria-checked={onlyZeroHits}
            onClick={() => {
              setOnlyZeroHits((prev) => !prev);
              setOffset(0);
            }}
            className={`mv-btn mv-touch-target inline-flex h-8 items-center gap-2 rounded-md border px-2.5 text-xs font-medium ${
              onlyZeroHits
                ? 'border-warning-border bg-warning-subtle text-warning'
                : 'border-border-control bg-bg text-fg-secondary hover:bg-surface-hover hover:text-fg'
            }`}
          >
            <span>仅看 0 命中查询</span>
          </button>

          <Button
            variant="secondary"
            size="sm"
            onClick={() => void auditQuery.refetch()}
            loading={auditQuery.isFetching}
            leftIcon={<RefreshCw className="h-3 w-3" aria-hidden="true" />}
          >
            刷新
          </Button>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
        <div className="mx-auto flex max-w-6xl flex-col gap-4">
          {auditQuery.isError ? (
            <ErrorBanner
              message={auditQuery.error?.message ?? '加载调用日志失败'}
              onRetry={() => void auditQuery.refetch()}
            />
          ) : null}

          <div className="overflow-hidden rounded-xl border border-border bg-surface">
            {auditQuery.isLoading ? (
              <TableSkeleton rows={6} cols={8} />
            ) : auditQuery.isPaused && !auditQuery.data ? (
              <EmptyState
                icon={<WifiOff className="h-5 w-5" aria-hidden="true" />}
                title="当前处于离线状态"
                description="暂无法加载调用日志，恢复联网后将自动加载。"
                action={
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => void auditQuery.refetch()}
                  >
                    重试
                  </Button>
                }
              />
            ) : items.length === 0 ? (
              <EmptyState
                icon={<Activity className="h-5 w-5" aria-hidden="true" />}
                title={
                  toolFilter || onlyZeroHits ? '当前筛选下无调用记录' : '暂无 MCP 调用日志'
                }
                action={
                  toolFilter || onlyZeroHits ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        setToolFilter('');
                        setOnlyZeroHits(false);
                        setOffset(0);
                      }}
                    >
                      重置筛选
                    </Button>
                  ) : undefined
                }
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[820px] border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-border bg-muted text-[11px] font-medium text-fg-muted">
                      <th className="px-3 py-2">时间</th>
                      <th className="px-3 py-2">来源 / Token</th>
                      <th className="px-3 py-2">工具</th>
                      <th className="px-3 py-2">空间</th>
                      <th className="px-3 py-2">查询词</th>
                      <th className="px-3 py-2 text-right">命中</th>
                      <th className="px-3 py-2 text-right">耗时</th>
                      <th className="px-3 py-2">状态</th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((row) => {
                      const isZeroHit = row.hit_count === 0;
                      return (
                        <tr
                          key={row.id}
                          className="mv-row-hover border-b border-border align-top last:border-b-0"
                        >
                          <td className="tabular-nums whitespace-nowrap px-3 py-2.5 text-fg-muted">
                            {formatTimestamp(row.created_at)}
                          </td>
                          <td className="px-3 py-2.5">
                            <div className="flex flex-col gap-0.5">
                              <span className="font-mono text-[11px] text-fg-secondary">
                                {row.source}
                              </span>
                              {row.token_name ? (
                                <span className="text-[11px] text-fg-muted">
                                  {row.token_name}
                                </span>
                              ) : null}
                            </div>
                          </td>
                          <td className="px-3 py-2.5 font-mono text-fg">{row.tool_name}</td>
                          <td className="px-3 py-2.5 font-mono text-fg-secondary">
                            {row.scope ? formatScopeLabel(row.scope) : '—'}
                          </td>
                          <td className="max-w-[260px] px-3 py-2.5 text-fg">
                            {row.query_text ? (
                              <span className="block truncate" title={row.query_text}>
                                {row.query_text}
                              </span>
                            ) : (
                              <span className="text-fg-muted">—</span>
                            )}
                          </td>
                          <td className="tabular-nums px-3 py-2.5 text-right">
                            {row.hit_count === null ? (
                              <span className="text-fg-muted">—</span>
                            ) : isZeroHit ? (
                              <Badge mono tone="warning">
                                0
                              </Badge>
                            ) : (
                              <span className="font-mono text-fg">{row.hit_count}</span>
                            )}
                          </td>
                          <td className="tabular-nums whitespace-nowrap px-3 py-2.5 text-right font-mono text-fg-secondary">
                            {row.latency_ms} ms
                          </td>
                          <td className="max-w-[220px] px-3 py-2.5">
                            <div className="flex flex-col items-start gap-1">
                              <Badge tone={row.status === 'ok' ? 'success' : 'danger'}>
                                {row.status}
                              </Badge>
                              {row.error_message ? (
                                <span
                                  className="block max-w-[200px] truncate text-[11px] text-danger"
                                  title={row.error_message}
                                >
                                  {row.error_message}
                                </span>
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
          </div>

          {total > PAGE_SIZE ? (
            <div className="flex items-center justify-between text-xs text-fg-muted">
              <span className="tabular-nums">
                {offset + 1}–{Math.min(offset + PAGE_SIZE, total)} / {total}
              </span>
              <div className="flex items-center gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!hasPrev}
                  onClick={() => setOffset((prev) => Math.max(0, prev - PAGE_SIZE))}
                  leftIcon={<ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />}
                >
                  上一页
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!hasNext}
                  onClick={() => setOffset((prev) => prev + PAGE_SIZE)}
                >
                  下一页
                  <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
