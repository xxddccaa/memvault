import { useState, type FormEvent, type KeyboardEvent } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FlaskConical,
  Play,
  X,
} from 'lucide-react';
import { ApiError, api } from '../api/client';
import type { MemoryCategory, RecallDebugResponse } from '../api/types';
import {
  CATEGORIES,
  CATEGORY_LABEL_MAP,
  MAX_TAGS,
  copyToClipboard,
  formatScopeLabel,
  formatScore,
  normalizeTag,
} from '../lib/domain';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { EmptyState } from '../components/ui/EmptyState';
import { ErrorBanner } from '../components/ui/ErrorBanner';
import { Skeleton } from '../components/ui/Skeleton';
import { useToast } from '../components/ui/Toast';

export interface RecallPlaygroundPageProps {
  onOpenMemory: (id: string) => void;
}

const ALL_SCOPES = '__all__';

function ScoreBar({
  label,
  value,
  max = 1,
  meta,
  tone = 'accent',
}: {
  label: string;
  value: number | null;
  max?: number;
  meta?: string;
  tone?: 'accent' | 'secondary' | 'warning';
}) {
  const ratio = value === null ? 0 : Math.max(0, Math.min(1, value / max));
  const fillClass =
    tone === 'accent'
      ? 'bg-accent'
      : tone === 'warning'
        ? 'bg-warning'
        : 'bg-fg-secondary';

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-2 text-[11px]">
        <span className="text-fg-secondary">{label}</span>
        <span className="tabular-nums font-mono text-fg">
          {formatScore(value, 3)}
          {meta ? <span className="ml-1 text-fg-muted">{meta}</span> : null}
        </span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
        <div
          className={`h-full w-full origin-left rounded-full ${fillClass}`}
          style={{ transform: `scaleX(${ratio.toFixed(4)})` }}
        />
      </div>
    </div>
  );
}

export function RecallPlaygroundPage({ onOpenMemory }: RecallPlaygroundPageProps) {
  const { pushToast } = useToast();

  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<string>(ALL_SCOPES);
  const [includeGlobal, setIncludeGlobal] = useState(true);
  const [category, setCategory] = useState<string>('');
  const [tags, setTags] = useState<string[]>([]);
  const [tagDraft, setTagDraft] = useState('');
  const [strictTags, setStrictTags] = useState(false);
  const [limit, setLimit] = useState(8);
  const [fullContentLimit, setFullContentLimit] = useState(3);
  const [payloadOpen, setPayloadOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [result, setResult] = useState<RecallDebugResponse | null>(null);

  const taxonomyQuery = useQuery({
    queryKey: ['taxonomy'],
    queryFn: ({ signal }) => api.getTaxonomy(signal),
  });

  const recallMutation = useMutation({
    networkMode: 'always',
    mutationFn: () =>
      api.recallDebug({
        query: query.trim(),
        scope: scope === ALL_SCOPES ? null : scope,
        include_global: includeGlobal,
        category: category ? (category as MemoryCategory) : null,
        tags,
        strict_tags: strictTags,
        limit,
        full_content_limit: Math.min(fullContentLimit, limit),
      }),
    onSuccess: (data) => {
      setResult(data);
    },
  });

  const addTag = (raw: string) => {
    const normalized = normalizeTag(raw);
    if (!normalized || tags.includes(normalized) || tags.length >= MAX_TAGS) {
      setTagDraft('');
      return;
    }
    setTags((prev) => [...prev, normalized]);
    setTagDraft('');
  };

  const handleTagKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' || event.key === ',') {
      event.preventDefault();
      addTag(tagDraft);
    } else if (event.key === 'Backspace' && !tagDraft && tags.length > 0) {
      setTags((prev) => prev.slice(0, -1));
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    recallMutation.mutate();
  };

  const handleCopyPayload = async () => {
    if (!result) {
      return;
    }
    const text = JSON.stringify(result.mcp_preview_payload, null, 2);
    const ok = await copyToClipboard(text);
    if (ok) {
      setCopied(true);
      pushToast('已复制 MCP Payload JSON', 'success');
      setTimeout(() => setCopied(false), 1800);
    } else {
      pushToast('复制失败，请手动选中复制', 'error');
    }
  };

  const projectScopes = (taxonomyQuery.data?.scopes ?? [])
    .map((s) => s.scope)
    .filter((s) => s !== 'global')
    .sort((a, b) => a.localeCompare(b));

  const payloadJson = result ? JSON.stringify(result.mcp_preview_payload, null, 2) : '';

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-bg">
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-border bg-surface px-4 py-3 sm:px-6">
        <div className="flex items-center gap-2">
          <FlaskConical className="h-4 w-4 text-accent" aria-hidden="true" />
          <h1 className="text-sm font-semibold text-fg">召回测试台</h1>
        </div>
        {result ? (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <Badge tone={result.embedding_used ? 'success' : 'warning'}>
              {result.embedding_used ? '语义 + 关键词' : '仅关键词降级'}
            </Badge>
            <span className="tabular-nums font-mono text-fg-muted">
              {result.latency_ms} ms
            </span>
            <span className="tabular-nums text-fg-muted">
              命中 {result.results.length} 条
            </span>
          </div>
        ) : null}
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-5xl flex-col gap-6 p-4 sm:p-6">
          {/* Query form */}
          <form
            onSubmit={handleSubmit}
            className="flex flex-col gap-4 rounded-xl border border-border bg-surface p-4"
          >
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="输入召回查询词，例如：API 限流策略 或 pgvector 索引"
                aria-label="召回查询词"
                className="mv-touch-target h-9 min-w-0 flex-1 rounded-md border border-border-control bg-bg px-3 text-sm text-fg placeholder:text-fg-muted focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-accent"
              />
              <Button
                type="submit"
                variant="primary"
                loading={recallMutation.isPending}
                leftIcon={<Play className="h-3.5 w-3.5" aria-hidden="true" />}
                className="h-9 px-4"
              >
                执行召回
              </Button>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="flex flex-col gap-1">
                <label htmlFor="recall-scope" className="text-[11px] font-medium text-fg-secondary">
                  空间 (scope)
                </label>
                <select
                  id="recall-scope"
                  value={scope}
                  onChange={(e) => setScope(e.target.value)}
                  className="mv-touch-target h-8 rounded-md border border-border-control bg-bg px-2 text-xs text-fg focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-accent"
                >
                  <option value={ALL_SCOPES}>全部空间</option>
                  <option value="global">全局通用 (global)</option>
                  {projectScopes.map((sc) => (
                    <option key={sc} value={sc}>
                      {sc}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex flex-col gap-1">
                <label
                  htmlFor="recall-category"
                  className="text-[11px] font-medium text-fg-secondary"
                >
                  类别 (可选)
                </label>
                <select
                  id="recall-category"
                  value={category}
                  onChange={(e) => setCategory(e.target.value)}
                  className="mv-touch-target h-8 rounded-md border border-border-control bg-bg px-2 text-xs text-fg focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-accent"
                >
                  <option value="">不限类别</option>
                  {CATEGORIES.map((cat) => (
                    <option key={cat.value} value={cat.value}>
                      {cat.label} ({cat.value})
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex flex-col gap-1">
                <label htmlFor="recall-limit" className="text-[11px] font-medium text-fg-secondary">
                  返回上限 (limit)
                </label>
                <input
                  id="recall-limit"
                  type="number"
                  min={1}
                  max={30}
                  value={limit}
                  onChange={(e) => {
                    const raw = Number(e.target.value);
                    const next = Number.isNaN(raw)
                      ? 1
                      : Math.max(1, Math.min(30, Math.trunc(raw)));
                    setLimit(next);
                    setFullContentLimit((prev) => Math.min(prev, next));
                  }}
                  className="mv-touch-target tabular-nums h-8 rounded-md border border-border-control bg-bg px-2 font-mono text-xs text-fg focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-accent"
                />
              </div>

              <div className="flex flex-col gap-1">
                <label
                  htmlFor="recall-full-limit"
                  className="text-[11px] font-medium text-fg-secondary"
                >
                  首屏吐出正文数
                </label>
                <input
                  id="recall-full-limit"
                  type="number"
                  min={0}
                  max={limit}
                  value={fullContentLimit}
                  onChange={(e) => {
                    const raw = Number(e.target.value);
                    const next = Number.isNaN(raw) ? 0 : Math.max(0, Math.min(limit, raw));
                    setFullContentLimit(next);
                  }}
                  className="mv-touch-target tabular-nums h-8 rounded-md border border-border-control bg-bg px-2 font-mono text-xs text-fg focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-accent"
                />
              </div>
            </div>

            <div className="flex flex-col gap-2 lg:flex-row lg:items-center lg:justify-between">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1 rounded-md border border-border-control bg-bg px-2 py-1">
                {tags.map((tag) => (
                  <span
                    key={tag}
                    className="inline-flex items-center gap-1 rounded-sm border border-border bg-muted px-1.5 py-0.5 font-mono text-[11px] text-fg"
                  >
                    #{tag}
                    <button
                      type="button"
                      onClick={() => setTags((prev) => prev.filter((t) => t !== tag))}
                      aria-label={`移除标签 ${tag}`}
                      className="mv-touch-target inline-flex items-center justify-center rounded-sm text-fg-muted hover:text-fg"
                    >
                      <X className="h-3 w-3" aria-hidden="true" />
                    </button>
                  </span>
                ))}
                <input
                  type="text"
                  value={tagDraft}
                  onChange={(e) => setTagDraft(e.target.value)}
                  onKeyDown={handleTagKeyDown}
                  placeholder="标签过滤（回车添加）"
                  aria-label="标签过滤"
                  className="mv-touch-target min-w-[140px] flex-1 bg-transparent py-0.5 font-mono text-xs text-fg placeholder:text-fg-muted focus:outline-none"
                />
              </div>

              <div className="flex flex-wrap items-center gap-4">
                <label className="mv-touch-target inline-flex cursor-pointer items-center gap-2 text-xs text-fg-secondary">
                  <input
                    type="checkbox"
                    checked={includeGlobal}
                    onChange={(e) => setIncludeGlobal(e.target.checked)}
                    className="h-3.5 w-3.5 accent-accent"
                  />
                  <span>包含全局 (include_global)</span>
                </label>

                <label className="mv-touch-target inline-flex cursor-pointer items-center gap-2 text-xs text-fg-secondary">
                  <input
                    type="checkbox"
                    checked={strictTags}
                    onChange={(e) => setStrictTags(e.target.checked)}
                    className="h-3.5 w-3.5 accent-accent"
                  />
                  <span>严格匹配标签 (strict_tags)</span>
                </label>
              </div>
            </div>
          </form>

          {recallMutation.isError ? (
            <ErrorBanner
              message={
                recallMutation.error instanceof ApiError
                  ? recallMutation.error.message
                  : '召回调试失败'
              }
              onRetry={() => recallMutation.mutate()}
            />
          ) : null}

          {recallMutation.isPending ? (
            <div className="flex flex-col gap-3">
              {Array.from({ length: 3 }).map((_, idx) => (
                <div
                  key={idx}
                  className="rounded-xl border border-border bg-surface p-4"
                >
                  <Skeleton className="mb-3 h-5 w-1/2" />
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <Skeleton className="h-6 w-full" />
                    <Skeleton className="h-6 w-full" />
                    <Skeleton className="h-6 w-full" />
                  </div>
                </div>
              ))}
            </div>
          ) : result === null ? (
            <EmptyState
              icon={<FlaskConical className="h-5 w-5" aria-hidden="true" />}
              title="输入查询词验证三路 RRF 召回排序"
              action={
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => recallMutation.mutate()}
                >
                  运行空查询浏览
                </Button>
              }
            />
          ) : (
            <>
              {result.results.length === 0 ? (
                <EmptyState
                  icon={<FlaskConical className="h-5 w-5" aria-hidden="true" />}
                  title="未命中任何记忆"
                  description="可尝试清空类别或关闭 strict_tags 后重新执行。"
                />
              ) : (
                <ol className="flex flex-col gap-3">
                  {result.results.map((hit) => {
                    const s = hit.scores;
                    const bonusSum = s.scope_bonus + s.pinned_bonus + s.recency_score * 0.08;
                    return (
                      <li
                        key={hit.memory.id}
                        className="flex flex-col gap-3 rounded-xl border border-border bg-surface p-4"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="flex min-w-0 flex-1 flex-col gap-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="tabular-nums font-mono text-xs font-semibold text-accent">
                                #{hit.rank}
                              </span>
                              <Badge mono title={hit.memory.id} className="shrink-0 tabular-nums">
                                {hit.memory.ref}
                              </Badge>
                              <Badge mono>{formatScopeLabel(hit.memory.scope)}</Badge>
                              <Badge>{CATEGORY_LABEL_MAP[hit.memory.category]}</Badge>
                              <Badge
                                tone={hit.content_included_in_mcp ? 'accent' : 'neutral'}
                              >
                                {hit.content_included_in_mcp ? '首屏吐出正文' : '仅标题按需拉取'}
                              </Badge>
                              {!hit.memory.has_embedding ? (
                                <Badge tone="warning">待向量化</Badge>
                              ) : null}
                            </div>

                            <button
                              type="button"
                              onClick={() => onOpenMemory(hit.memory.id)}
                              className="mv-touch-target group mt-1 inline-flex min-w-0 items-center gap-1 text-left text-sm font-semibold text-fg hover:text-accent"
                            >
                              <span className="truncate">{hit.memory.title}</span>
                              <ArrowUpRight
                                className="h-3.5 w-3.5 shrink-0 text-fg-muted group-hover:text-accent"
                                aria-hidden="true"
                              />
                            </button>
                          </div>

                          <div className="shrink-0 text-right">
                            <div className="text-[10px] text-fg-muted">final_score</div>
                            <div className="tabular-nums font-mono text-sm font-semibold text-fg">
                              {formatScore(s.final_score, 4)}
                            </div>
                          </div>
                        </div>

                        {/* Three-way RRF score breakdown */}
                        <div className="grid grid-cols-1 gap-3 border-t border-border pt-3 sm:grid-cols-3">
                          <ScoreBar
                            label="语义 (semantic_score)"
                            value={s.semantic_score}
                            meta={s.semantic_rank ? `· #${s.semantic_rank}` : undefined}
                            tone="accent"
                          />
                          <ScoreBar
                            label="关键词 (keyword_score)"
                            value={s.keyword_score}
                            meta={s.keyword_rank ? `· #${s.keyword_rank}` : undefined}
                            tone="secondary"
                          />
                          <ScoreBar
                            label="标签重合 (tag_overlap)"
                            value={s.tag_overlap}
                            tone="warning"
                          />
                        </div>

                        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-fg-muted">
                          <span className="tabular-nums font-mono">
                            scope_bonus: +{formatScore(s.scope_bonus, 2)}
                          </span>
                          <span className="tabular-nums font-mono">
                            pinned_bonus: +{formatScore(s.pinned_bonus, 2)}
                          </span>
                          <span className="tabular-nums font-mono">
                            recency_score: {formatScore(s.recency_score, 2)}
                          </span>
                          <span className="tabular-nums font-mono">
                            bonus_total: +{formatScore(bonusSum, 3)}
                          </span>
                          <span className="font-mono">{hit.memory.id}</span>
                        </div>
                      </li>
                    );
                  })}
                </ol>
              )}

              {/* Collapsible MCP preview payload (shown for every successful response, including 0 hits) */}
              <section className="overflow-hidden rounded-xl border border-border bg-surface">
                <div className="flex items-center justify-between gap-2 px-4 py-2">
                  <button
                    type="button"
                    onClick={() => setPayloadOpen((prev) => !prev)}
                    aria-expanded={payloadOpen}
                    className="mv-touch-target inline-flex items-center gap-2 text-xs font-semibold text-fg hover:text-accent"
                  >
                    {payloadOpen ? (
                      <ChevronDown className="h-4 w-4" aria-hidden="true" />
                    ) : (
                      <ChevronRight className="h-4 w-4" aria-hidden="true" />
                    )}
                    <span>MCP 实际返回 Payload 预览</span>
                  </button>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => void handleCopyPayload()}
                    leftIcon={
                      copied ? (
                        <Check className="h-3 w-3 text-success" aria-hidden="true" />
                      ) : (
                        <Copy className="h-3 w-3" aria-hidden="true" />
                      )
                    }
                  >
                    {copied ? '已复制' : '复制 JSON'}
                  </Button>
                </div>
                {payloadOpen ? (
                  <pre className="max-h-96 overflow-auto border-t border-border bg-bg p-4 font-mono text-xs leading-relaxed text-fg-secondary">
                    {payloadJson}
                  </pre>
                ) : null}
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
