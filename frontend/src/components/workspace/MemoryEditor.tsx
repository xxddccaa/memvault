import { useState, type FormEvent, type KeyboardEvent } from 'react';
import { Eye, PenLine, Pin, X } from 'lucide-react';
import type {
  MemoryCategory,
  MemoryDraftPreset,
  MemoryItem,
  SimilarMemory,
  TaxonomyTag,
} from '../../api/types';
import {
  CATEGORIES,
  MAX_CONTENT_LENGTH,
  MAX_TAGS,
  MAX_TAG_LENGTH,
  MAX_TITLE_LENGTH,
  formatScopeLabel,
  normalizeTag,
  validateScope,
} from '../../lib/domain';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { ErrorBanner } from '../ui/ErrorBanner';
import { MarkdownView } from '../ui/MarkdownView';
import { Modal } from '../ui/Modal';

export interface MemoryFormValues {
  scope: string;
  category: MemoryCategory;
  title: string;
  content: string;
  tags: string[];
  pinned: boolean;
  change_note?: string;
}

export interface MemoryEditorProps {
  mode: 'create' | 'edit';
  initialMemory?: MemoryItem;
  initialDraft?: MemoryDraftPreset;
  defaultScope?: string;
  availableScopes: string[];
  suggestedTags: TaxonomyTag[];
  isSubmitting: boolean;
  submitError: string | null;
  duplicateSimilar: SimilarMemory[] | null;
  onClearDuplicate: () => void;
  onOpenExisting: (id: string) => void;
  onSubmit: (values: MemoryFormValues, options?: { force?: boolean }) => Promise<void>;
  onCancel: () => void;
}

const CUSTOM_SCOPE_OPTION = '__custom__';

export function MemoryEditor({
  mode,
  initialMemory,
  initialDraft,
  defaultScope,
  availableScopes,
  suggestedTags,
  isSubmitting,
  submitError,
  duplicateSimilar,
  onClearDuplicate,
  onOpenExisting,
  onSubmit,
  onCancel,
}: MemoryEditorProps) {
  const baseScopes = Array.from(
    new Set(['global', ...availableScopes, ...(initialMemory ? [initialMemory.scope] : [])]),
  );

  const initialScope = initialMemory?.scope ?? initialDraft?.scope ?? defaultScope ?? 'global';
  const [scopeSelect, setScopeSelect] = useState<string>(
    baseScopes.includes(initialScope) ? initialScope : CUSTOM_SCOPE_OPTION,
  );
  const [customScope, setCustomScope] = useState<string>(
    baseScopes.includes(initialScope) ? '' : initialScope,
  );
  const [category, setCategory] = useState<MemoryCategory>(
    initialMemory?.category ?? 'decision',
  );
  const [title, setTitle] = useState(initialMemory?.title ?? initialDraft?.title ?? '');
  const [content, setContent] = useState(initialMemory?.content ?? initialDraft?.content ?? '');
  const [tags, setTags] = useState<string[]>(initialMemory?.tags ?? []);
  const [tagDraft, setTagDraft] = useState('');
  const [pinned, setPinned] = useState<boolean>(initialMemory?.pinned ?? false);
  const [changeNote, setChangeNote] = useState('');
  const [editorTab, setEditorTab] = useState<'write' | 'preview'>('write');
  const [localError, setLocalError] = useState<string | null>(null);

  const resolvedScope =
    scopeSelect === CUSTOM_SCOPE_OPTION ? customScope.trim().toLowerCase() : scopeSelect;

  const addTag = (raw: string) => {
    const parts = raw.split(/[,，]/);
    let next = [...tags];
    for (const part of parts) {
      const normalized = normalizeTag(part);
      if (!normalized) {
        continue;
      }
      if (normalized.length > MAX_TAG_LENGTH) {
        setLocalError(`单个标签长度不能超过 ${MAX_TAG_LENGTH} 字符。`);
        return;
      }
      if (next.includes(normalized)) {
        continue;
      }
      if (next.length >= MAX_TAGS) {
        setLocalError(`最多添加 ${MAX_TAGS} 个标签。`);
        return;
      }
      next = [...next, normalized];
    }
    setLocalError(null);
    setTags(next);
    setTagDraft('');
  };

  const handleTagKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isSubmitting) {
      return;
    }
    if (event.key === 'Enter' || event.key === ',') {
      event.preventDefault();
      if (tagDraft.trim()) {
        addTag(tagDraft);
      }
    } else if (event.key === 'Backspace' && !tagDraft && tags.length > 0) {
      setTags((prev) => prev.slice(0, -1));
    }
  };

  const buildValidatedValues = (): MemoryFormValues | null => {
    if (!validateScope(resolvedScope)) {
      setLocalError('空间格式需为 global 或 project:<slug>（小写字母、数字、_ 或 -）。');
      return null;
    }
    const nextTitle = initialMemory && title === initialMemory.title ? title : title.trim();
    if (!nextTitle.trim() || nextTitle.length > MAX_TITLE_LENGTH) {
      setLocalError(`标题长度需为 1–${MAX_TITLE_LENGTH} 字符。`);
      return null;
    }
    // Check emptiness via trim while preserving exact raw Markdown whitespace/indentation.
    if (!content.trim() || content.length > MAX_CONTENT_LENGTH) {
      setLocalError(`正文长度需为 1–${MAX_CONTENT_LENGTH} 字符。`);
      return null;
    }

    let finalTags = tags;
    if (tagDraft.trim()) {
      const normalized = normalizeTag(tagDraft);
      if (normalized && !finalTags.includes(normalized)) {
        if (normalized.length > MAX_TAG_LENGTH) {
          setLocalError(`单个标签长度不能超过 ${MAX_TAG_LENGTH} 字符。`);
          return null;
        }
        if (finalTags.length >= MAX_TAGS) {
          setLocalError(`最多添加 ${MAX_TAGS} 个标签。`);
          return null;
        }
        finalTags = [...finalTags, normalized];
      }
    }

    setLocalError(null);
    return {
      scope: resolvedScope,
      category,
      title: nextTitle,
      content,
      tags: finalTags,
      pinned,
      change_note: mode === 'edit' && changeNote.trim() ? changeNote.trim() : undefined,
    };
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isSubmitting) {
      return;
    }
    const values = buildValidatedValues();
    if (!values) {
      return;
    }
    await onSubmit(values);
  };

  const handleForceCreate = async () => {
    if (isSubmitting) {
      return;
    }
    const values = buildValidatedValues();
    if (!values) {
      return;
    }
    await onSubmit(values, { force: true });
  };

  const quickSuggestions = suggestedTags
    .filter((t) => !tags.includes(t.tag))
    .slice(0, 8);

  return (
    <div className="flex h-full min-w-0 flex-col bg-bg">
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border bg-surface px-4 py-3">
        <h2 className="text-sm font-semibold text-fg">
          {mode === 'create' ? '新建记忆' : '编辑记忆'}
        </h2>
        <div className="flex items-center gap-2">
          <Button variant="ghost" size="sm" onClick={onCancel} disabled={isSubmitting}>
            取消
          </Button>
          <Button
            type="submit"
            form="memory-editor-form"
            variant="primary"
            size="sm"
            loading={isSubmitting}
          >
            {mode === 'create' ? '保存记忆' : '保存修改'}
          </Button>
        </div>
      </div>

      <form
        id="memory-editor-form"
        onSubmit={handleSubmit}
        noValidate
        aria-busy={isSubmitting}
        className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6"
      >
        <div className="mx-auto flex max-w-3xl flex-col gap-4">
          {localError ? <ErrorBanner message={localError} /> : null}
          {submitError ? <ErrorBanner message={submitError} /> : null}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <label htmlFor="mem-scope" className="text-xs font-medium text-fg-secondary">
                空间 (scope)
              </label>
              <select
                id="mem-scope"
                value={scopeSelect}
                onChange={(e) => setScopeSelect(e.target.value)}
                disabled={isSubmitting}
                className="mv-touch-target h-9 rounded-md border border-border-control bg-surface px-2.5 text-xs text-fg focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-60"
              >
                {baseScopes.map((sc) => (
                  <option key={sc} value={sc}>
                    {sc === 'global' ? '全局通用 (global)' : sc}
                  </option>
                ))}
                <option value={CUSTOM_SCOPE_OPTION}>自定义 project:&lt;slug&gt;…</option>
              </select>
              {scopeSelect === CUSTOM_SCOPE_OPTION ? (
                <input
                  type="text"
                  value={customScope}
                  onChange={(e) => setCustomScope(e.target.value)}
                  disabled={isSubmitting}
                  placeholder="例如 project:memvault"
                  aria-label="自定义空间"
                  className="mv-touch-target mt-1 h-8 rounded-md border border-border-control bg-surface px-2.5 font-mono text-xs text-fg placeholder:text-fg-muted focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-60"
                />
              ) : null}
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="mem-category" className="text-xs font-medium text-fg-secondary">
                类别 (category)
              </label>
              <select
                id="mem-category"
                value={category}
                onChange={(e) => setCategory(e.target.value as MemoryCategory)}
                disabled={isSubmitting}
                className="mv-touch-target h-9 rounded-md border border-border-control bg-surface px-2.5 text-xs text-fg focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-60"
              >
                {CATEGORIES.map((cat) => (
                  <option key={cat.value} value={cat.value}>
                    {cat.label} ({cat.value})
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between">
              <label htmlFor="mem-title" className="text-xs font-medium text-fg-secondary">
                标题
              </label>
              <span className="tabular-nums text-[11px] text-fg-muted">
                {title.length}/{MAX_TITLE_LENGTH}
              </span>
            </div>
            <input
              id="mem-title"
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              disabled={isSubmitting}
              maxLength={MAX_TITLE_LENGTH}
              placeholder="用一句话概括这条可复用的结论或规则"
              className="mv-touch-target h-9 rounded-md border border-border-control bg-surface px-3 text-sm text-fg placeholder:text-fg-muted focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-60"
            />
          </div>

          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="mem-content" className="text-xs font-medium text-fg-secondary">
                正文 (Markdown)
              </label>
              <div className="inline-flex rounded-md border border-border bg-muted p-0.5" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={editorTab === 'write'}
                  onClick={() => setEditorTab('write')}
                  className={`mv-interactive mv-touch-target inline-flex items-center justify-center gap-1 rounded-sm px-2 py-0.5 text-[11px] font-medium ${
                    editorTab === 'write'
                      ? 'bg-surface text-fg shadow-xs'
                      : 'text-fg-muted hover:text-fg'
                  }`}
                >
                  <PenLine className="h-3 w-3" aria-hidden="true" />
                  <span>编写</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={editorTab === 'preview'}
                  onClick={() => setEditorTab('preview')}
                  className={`mv-interactive mv-touch-target inline-flex items-center justify-center gap-1 rounded-sm px-2 py-0.5 text-[11px] font-medium ${
                    editorTab === 'preview'
                      ? 'bg-surface text-fg shadow-xs'
                      : 'text-fg-muted hover:text-fg'
                  }`}
                >
                  <Eye className="h-3 w-3" aria-hidden="true" />
                  <span>预览</span>
                </button>
              </div>
            </div>

            {editorTab === 'write' ? (
              <textarea
                id="mem-content"
                value={content}
                onChange={(e) => setContent(e.target.value)}
                disabled={isSubmitting}
                rows={12}
                maxLength={MAX_CONTENT_LENGTH}
                placeholder="支持 GFM Markdown、代码块与表格…"
                className="min-h-[240px] w-full resize-y rounded-md border border-border-control bg-surface p-3 font-mono text-[13px] leading-relaxed text-fg placeholder:text-fg-muted focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-60"
              />
            ) : (
              <div className="min-h-[240px] rounded-md border border-border bg-surface p-4">
                {content.trim() ? (
                  <MarkdownView content={content} />
                ) : (
                  <p className="text-xs text-fg-muted">暂无预览内容</p>
                )}
              </div>
            )}
          </div>

          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <label htmlFor="mem-tags" className="text-xs font-medium text-fg-secondary">
                标签
              </label>
              <span className="tabular-nums text-[11px] text-fg-muted">
                {tags.length}/{MAX_TAGS}
              </span>
            </div>
            <div className="flex min-h-9 flex-wrap items-center gap-1 rounded-md border border-border-control bg-surface px-2 py-1 focus-within:border-accent focus-within:outline-2 focus-within:outline-offset-0 focus-within:outline-accent">
              {tags.map((tag) => (
                <span
                  key={tag}
                  className="inline-flex items-center gap-1 rounded-sm border border-border bg-muted px-1.5 py-0.5 font-mono text-[11px] text-fg"
                >
                  #{tag}
                  <button
                    type="button"
                    disabled={isSubmitting}
                    onClick={() => setTags((prev) => prev.filter((t) => t !== tag))}
                    aria-label={`移除标签 ${tag}`}
                    className="mv-touch-target inline-flex items-center justify-center rounded-sm text-fg-muted hover:text-fg disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <X className="h-3 w-3" aria-hidden="true" />
                  </button>
                </span>
              ))}
              <input
                id="mem-tags"
                type="text"
                value={tagDraft}
                onChange={(e) => setTagDraft(e.target.value)}
                onKeyDown={handleTagKeyDown}
                placeholder={tags.length >= MAX_TAGS ? '已达上限' : '输入后回车或逗号添加'}
                disabled={isSubmitting || tags.length >= MAX_TAGS}
                className="mv-touch-target min-w-[140px] flex-1 bg-transparent py-0.5 font-mono text-xs text-fg placeholder:text-fg-muted focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
              />
            </div>
            {quickSuggestions.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1">
                <span className="mr-1 text-[11px] text-fg-muted">高频建议：</span>
                {quickSuggestions.map((s) => (
                  <button
                    key={s.tag}
                    type="button"
                    disabled={isSubmitting || tags.length >= MAX_TAGS}
                    onClick={() => addTag(s.tag)}
                    className="mv-interactive mv-touch-target inline-flex items-center justify-center rounded-sm border border-border bg-surface px-1.5 py-0.5 font-mono text-[10px] text-fg-secondary hover:bg-surface-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    +{s.tag}
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-4 border-t border-border pt-4">
            <button
              type="button"
              role="switch"
              aria-checked={pinned}
              disabled={isSubmitting}
              onClick={() => setPinned((prev) => !prev)}
              className="mv-interactive mv-touch-target inline-flex items-center gap-2 text-xs font-medium text-fg disabled:cursor-not-allowed disabled:opacity-60"
            >
              <span
                className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border p-0.5 transition-colors duration-150 ${
                  pinned
                    ? 'border-accent bg-accent'
                    : 'border-border-control bg-muted'
                }`}
              >
                <span
                  className={`h-3.5 w-3.5 rounded-full bg-surface shadow-xs transition-transform duration-150 ${
                    pinned ? 'translate-x-4' : 'translate-x-0'
                  }`}
                />
              </span>
              <Pin className="h-3.5 w-3.5 text-fg-muted" aria-hidden="true" />
              <span>置顶记忆（召回微加权）</span>
            </button>
          </div>

          {mode === 'edit' ? (
            <div className="flex flex-col gap-1">
              <label htmlFor="mem-change-note" className="text-xs font-medium text-fg-secondary">
                变更备注（可选）
              </label>
              <input
                id="mem-change-note"
                type="text"
                value={changeNote}
                onChange={(e) => setChangeNote(e.target.value)}
                disabled={isSubmitting}
                placeholder="简述本次更新原因，写入版本历史"
                className="mv-touch-target h-8 rounded-md border border-border-control bg-surface px-3 text-xs text-fg placeholder:text-fg-muted focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-60"
              />
            </div>
          ) : null}
        </div>
      </form>

      <Modal
        open={duplicateSimilar !== null && duplicateSimilar.length > 0}
        onClose={() => {
          if (!isSubmitting) {
            onClearDuplicate();
          }
        }}
        title="检测到相似的活跃记忆"
        description="为避免知识库重复，建议先打开已有条目确认或更新。"
        maxWidth="lg"
        footer={
          <>
            <Button variant="ghost" onClick={onClearDuplicate} disabled={isSubmitting}>
              取消
            </Button>
            <Button
              variant="primary"
              loading={isSubmitting}
              onClick={() => void handleForceCreate()}
            >
              仍强制新建
            </Button>
          </>
        }
      >
        <ul className="flex flex-col gap-2">
          {(duplicateSimilar ?? []).map((sim) => (
            <li
              key={sim.id}
              className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-bg p-3"
            >
              <div className="min-w-0 flex-1">
                <div className="mb-1 flex items-center gap-2">
                  <span className="shrink-0 font-mono text-[11px] font-medium text-fg tabular-nums">
                    {sim.ref}
                  </span>
                  <Badge mono>{formatScopeLabel(sim.scope)}</Badge>
                  <Badge mono tone="warning">
                    相似度 {(sim.similarity * 100).toFixed(0)}%
                  </Badge>
                  <span className="font-mono text-[11px] text-fg-muted">{sim.id}</span>
                </div>
                <p className="truncate text-sm font-medium text-fg">{sim.title}</p>
              </div>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  onClearDuplicate();
                  onOpenExisting(sim.id);
                }}
              >
                打开已有记忆
              </Button>
            </li>
          ))}
        </ul>
      </Modal>
    </div>
  );
}
