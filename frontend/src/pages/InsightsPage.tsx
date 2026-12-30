import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Archive,
  Flame,
  HelpCircle,
  MoonStar,
  PenLine,
  RefreshCw,
} from 'lucide-react';
import { ApiError, api } from '../api/client';
import type { MemoryDraftPreset, MemoryInsightItem, ZeroHitGapItem } from '../api/types';
import {
  CATEGORY_LABEL_MAP,
  formatRelativeTime,
  formatScopeLabel,
  formatTimestamp,
} from '../lib/domain';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { EmptyState } from '../components/ui/EmptyState';
import { ErrorBanner } from '../components/ui/ErrorBanner';
import { TableSkeleton } from '../components/ui/Skeleton';
import { useToast } from '../components/ui/Toast';

export interface InsightsPageProps {
  onOpenMemory: (id: string) => void;
  onCreateMemoryFromGap: (draft: MemoryDraftPreset) => void;
}

const DORMANT_OPTIONS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 0, label: '从未命中（不限天数）' },
  { value: 14, label: '14 天未命中' },
  { value: 30, label: '30 天未命中' },
  { value: 90, label: '90 天未命中' },
];

export function InsightsPage({
  onOpenMemory,
  onCreateMemoryFromGap,
}: InsightsPageProps) {
  const queryClient = useQueryClient();
  const { pushToast } = useToast();
  const [dormantDays, setDormantDays] = useState<number>(30);

  const insightsQuery = useQuery({
    queryKey: ['memories', 'insights', dormantDays],
    queryFn: ({ signal }) => api.getMemoryInsights({ dormant_days: dormantDays, limit: 15 }, signal),
  });

  const archiveMutation = useMutation({
    mutationFn: (memory: MemoryInsightItem) =>
      api.archiveMemory(memory.id, '长期未命中归档'),
    onSuccess: (_res, memory) => {
      void queryClient.invalidateQueries({ queryKey: ['memories'] });
      void queryClient.invalidateQueries({ queryKey: ['taxonomy'] });
      pushToast(`已归档 ${memory.ref}「${memory.title}」`, 'info');
    },
    onError: (err) => {
      pushToast(err instanceof ApiError ? err.message : '归档失败，请重试', 'error');
    },
  });

  const data = insightsQuery.data;
  const summary = data?.summary;
  const coveragePct =
    summary && summary.active_count > 0
      ? Math.round((summary.recalled_active_count / summary.active_count) * 100)
      : 0;

  const handleFillGap = (gap: ZeroHitGapItem) => {
    onCreateMemoryFromGap({
      scope: gap.scope ?? 'global',
      title: gap.query_text.slice(0, 240),
      content: `<!-- 来自 MCP 零命中查询（累计未命中 ${gap.miss_count} 次）：${gap.query_text} -->\n\n`,
    });
  };

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-bg">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border bg-surface px-4 py-3 sm:px-6">
        <div className="flex items-center gap-2">
          <Flame className="h-4 w-4 text-accent" aria-hidden="true" />
          <h1 className="text-sm font-semibold text-fg">热度与缺口</h1>
        </div>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => void insightsQuery.refetch()}
          loading={insightsQuery.isFetching}
          leftIcon={<RefreshCw className="h-3 w-3" aria-hidden="true" />}
        >
          刷新
        </Button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
        <div className="mx-auto flex max-w-6xl flex-col gap-5">
          {insightsQuery.isError ? (
            <ErrorBanner
              message={insightsQuery.error?.message ?? '加载记忆洞察数据失败'}
              onRetry={() => void insightsQuery.refetch()}
            />
          ) : null}

          {/* Summary KPI strip */}
          <section
            aria-label="记忆使用概览"
            className="grid grid-cols-2 gap-3 lg:grid-cols-4"
          >
            <div className="rounded-xl border border-border bg-surface p-3.5">
              <div className="text-[11px] font-medium text-fg-muted">活跃记忆 / 命中覆盖</div>
              <div className="mt-1.5 flex items-baseline gap-2">
                <span className="font-mono text-xl font-semibold tabular-nums text-fg">
                  {summary?.active_count ?? '—'}
                </span>
                {summary ? (
                  <span className="font-mono text-xs text-accent">
                    {summary.recalled_active_count} 条命中 ({coveragePct}%)
                  </span>
                ) : null}
              </div>
            </div>

            <div className="rounded-xl border border-border bg-surface p-3.5">
              <div className="text-[11px] font-medium text-fg-muted">累计 MCP 召回命中</div>
              <div className="mt-1.5 font-mono text-xl font-semibold tabular-nums text-fg">
                {summary?.total_recall_hits ?? '—'}
              </div>
            </div>

            <div className="rounded-xl border border-border bg-surface p-3.5">
              <div className="text-[11px] font-medium text-fg-muted">零命中查询缺口</div>
              <div className="mt-1.5 font-mono text-xl font-semibold tabular-nums text-warning">
                {summary?.zero_hit_query_count ?? '—'}
              </div>
            </div>

            <div className="rounded-xl border border-border bg-surface p-3.5">
              <div className="text-[11px] font-medium text-fg-muted">从未命中活跃记忆</div>
              <div className="mt-1.5 font-mono text-xl font-semibold tabular-nums text-fg-secondary">
                {summary?.never_recalled_active_count ?? '—'}
              </div>
            </div>
          </section>

          <div className="grid grid-cols-1 gap-5 xl:grid-cols-2">
            {/* Top recalled memories */}
            <section
              aria-labelledby="insights-top-heading"
              className="rounded-xl border border-border-strong bg-surface p-4"
            >
              <div className="mb-3 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Flame className="h-4 w-4 text-accent" aria-hidden="true" />
                  <h2 id="insights-top-heading" className="text-sm font-semibold text-fg">
                    Agent 高频依赖 Top 记忆
                  </h2>
                </div>
                <span className="text-[11px] text-fg-muted">按 MCP 召回与读取累计</span>
              </div>

              {insightsQuery.isLoading ? (
                <TableSkeleton rows={4} cols={3} />
              ) : !data || data.top_recalled.length === 0 ? (
                <EmptyState
                  icon={<Flame className="h-5 w-5" aria-hidden="true" />}
                  title="尚无 MCP 召回命中记录"
                  description="当你的 AI Agent 通过 recall_memories 或 get_memories 命中记忆时，这里会自动统计高频依赖项。"
                />
              ) : (
                <ul className="divide-y divide-border">
                  {data.top_recalled.map((item, idx) => (
                    <li
                      key={item.id}
                      className="flex items-start justify-between gap-3 py-2.5 first:pt-1 last:pb-1"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono text-[11px] text-fg-muted">#{idx + 1}</span>
                          <Badge tone="accent" mono>
                            {item.ref}
                          </Badge>
                          <Badge tone="neutral">{formatScopeLabel(item.scope)}</Badge>
                          <Badge tone="neutral">{CATEGORY_LABEL_MAP[item.category]}</Badge>
                        </div>
                        <button
                          type="button"
                          onClick={() => onOpenMemory(item.id)}
                          className="mt-1 block max-w-full truncate text-left text-xs font-medium text-fg hover:text-accent hover:underline"
                        >
                          {item.title}
                        </button>
                      </div>
                      <div className="flex shrink-0 flex-col items-end gap-0.5 text-right">
                        <Badge tone="success" mono>
                          {item.recall_count} 次
                        </Badge>
                        <span className="font-mono text-[11px] text-fg-muted">
                          {item.last_recalled_at
                            ? formatRelativeTime(item.last_recalled_at)
                            : '—'}
                        </span>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {/* Zero-hit knowledge gaps */}
            <section
              aria-labelledby="insights-gaps-heading"
              className="rounded-xl border border-border-strong bg-surface p-4"
            >
              <div className="mb-3 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <HelpCircle className="h-4 w-4 text-warning" aria-hidden="true" />
                  <h2 id="insights-gaps-heading" className="text-sm font-semibold text-fg">
                    反复查但 0 命中的知识缺口
                  </h2>
                </div>
                <span className="text-[11px] text-fg-muted">点右侧按钮直接补写</span>
              </div>

              {insightsQuery.isLoading ? (
                <TableSkeleton rows={4} cols={3} />
              ) : !data || data.zero_hit_gaps.length === 0 ? (
                <EmptyState
                  icon={<HelpCircle className="h-5 w-5" aria-hidden="true" />}
                  title="当前没有零命中查询缺口"
                  description="Agent 检索不到记忆的查询词会按频次聚合在这里，方便一键补齐盲区。"
                />
              ) : (
                <ul className="divide-y divide-border">
                  {data.zero_hit_gaps.map((gap) => (
                    <li
                      key={`${gap.scope ?? 'all'}::${gap.query_text}`}
                      className="flex items-center justify-between gap-3 py-2.5 first:pt-1 last:pb-1"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-mono text-xs font-medium text-fg">
                          {gap.query_text}
                        </p>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-fg-muted">
                          <Badge tone="warning" mono>
                            {gap.miss_count} 次未命中
                          </Badge>
                          <Badge tone="neutral">
                            {gap.scope ? formatScopeLabel(gap.scope) : '全局'}
                          </Badge>
                          <span className="font-mono">{formatTimestamp(gap.last_seen_at)}</span>
                        </div>
                      </div>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => handleFillGap(gap)}
                        leftIcon={<PenLine className="h-3.5 w-3.5" aria-hidden="true" />}
                      >
                        补写为记忆
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>

          {/* Dormant / unused memories */}
          <section
            aria-labelledby="insights-dormant-heading"
            className="rounded-xl border border-border-strong bg-surface p-4"
          >
            <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <MoonStar className="h-4 w-4 text-fg-muted" aria-hidden="true" />
                <h2 id="insights-dormant-heading" className="text-sm font-semibold text-fg">
                  长期未命中 / 沉睡记忆
                </h2>
              </div>
              <select
                aria-label="沉睡时间阈值"
                value={dormantDays}
                onChange={(e) => setDormantDays(Number(e.target.value))}
                className="mv-touch-target h-8 rounded-md border border-border-control bg-bg px-2.5 text-xs text-fg focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-accent"
              >
                {DORMANT_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            {insightsQuery.isLoading ? (
              <TableSkeleton rows={4} cols={5} />
            ) : !data || data.dormant_memories.length === 0 ? (
              <EmptyState
                icon={<MoonStar className="h-5 w-5" aria-hidden="true" />}
                title="当前阈值下没有沉睡记忆"
                description="可切换为「从未命中（不限天数）」查看所有尚未被 Agent 召回过的活跃记忆。"
              />
            ) : (
              <div className="overflow-x-auto rounded-lg border border-border">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-border bg-muted text-fg-muted">
                      <th className="px-3 py-2 font-medium">编号与标题</th>
                      <th className="px-3 py-2 font-medium">空间 / 分类</th>
                      <th className="px-3 py-2 font-medium">历史命中</th>
                      <th className="px-3 py-2 font-medium">最近命中 / 创建时间</th>
                      <th className="px-3 py-2 text-right font-medium">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {data.dormant_memories.map((mem) => (
                      <tr key={mem.id} className="hover:bg-surface-hover/50">
                        <td className="max-w-[320px] px-3 py-2.5">
                          <div className="flex items-center gap-1.5">
                            <Badge tone="neutral" mono>
                              {mem.ref}
                            </Badge>
                            {mem.pinned ? <Badge tone="accent">置顶</Badge> : null}
                            <button
                              type="button"
                              onClick={() => onOpenMemory(mem.id)}
                              className="truncate text-left font-medium text-fg hover:text-accent hover:underline"
                            >
                              {mem.title}
                            </button>
                          </div>
                        </td>
                        <td className="px-3 py-2.5">
                          <div className="flex items-center gap-1.5">
                            <Badge tone="neutral">{formatScopeLabel(mem.scope)}</Badge>
                            <Badge tone="neutral">{CATEGORY_LABEL_MAP[mem.category]}</Badge>
                          </div>
                        </td>
                        <td className="px-3 py-2.5 font-mono tabular-nums text-fg-secondary">
                          {mem.recall_count} 次
                        </td>
                        <td className="px-3 py-2.5 font-mono text-fg-muted">
                          {mem.last_recalled_at
                            ? `命中于 ${formatTimestamp(mem.last_recalled_at)}`
                            : `创建于 ${formatTimestamp(mem.created_at)}`}
                        </td>
                        <td className="px-3 py-2.5 text-right">
                          <Button
                            size="sm"
                            variant="secondary"
                            loading={
                              archiveMutation.isPending &&
                              archiveMutation.variables?.id === mem.id
                            }
                            onClick={() => archiveMutation.mutate(mem)}
                            leftIcon={<Archive className="h-3.5 w-3.5" aria-hidden="true" />}
                          >
                            一键归档
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
