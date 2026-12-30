import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { createPortal } from 'react-dom';
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { AlertCircle, BookOpen, Plus } from 'lucide-react';
import { ApiError, api, isDuplicateSuspectedError } from '../api/client';
import type {
  MemoryBackupPayload,
  MemoryDraftPreset,
  MemoryImportConflictMode,
  MemoryItem,
  SimilarMemory,
  TaxonomyResponse,
  UpdateMemoryPayload,
} from '../api/types';
import { Button } from '../components/ui/Button';
import { EmptyState } from '../components/ui/EmptyState';
import { Modal, useFocusIsolation } from '../components/ui/Modal';
import { useToast } from '../components/ui/Toast';
import { MemoryDetailPane } from '../components/workspace/MemoryDetailPane';
import { MemoryEditor, type MemoryFormValues } from '../components/workspace/MemoryEditor';
import { MemoryListPane } from '../components/workspace/MemoryListPane';
import {
  TaxonomySidebar,
  type WorkspaceFilters,
} from '../components/workspace/TaxonomySidebar';

export interface WorkspacePageProps {
  initialMemoryId?: string | null;
  onConsumeInitialMemory?: () => void;
  initialCreateDraft?: MemoryDraftPreset | null;
  onConsumeInitialCreateDraft?: () => void;
  hasSessionError?: boolean;
}

const MEMORY_PAGE_SIZE = 100;
const MAX_IMPORT_ITEMS = 2000;

function formatBackupFilename(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `memvault-backup-${year}${month}${day}.json`;
}

function readFileText(file: File): Promise<string> {
  if (typeof file.text === 'function') {
    return file.text();
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read file'));
    reader.readAsText(file, 'utf-8');
  });
}

function parseBackupJson(rawText: string): { payload?: MemoryBackupPayload; error?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { error: '文件不是合法的 JSON 格式' };
  }
  if (!parsed || typeof parsed !== 'object') {
    return { error: '备份文件格式无效：根节点必须是对象' };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.schema_version !== 1) {
    return { error: '不支持的备份格式版本（仅支持 schema_version: 1）' };
  }
  if (typeof obj.exported_at !== 'string' || !Array.isArray(obj.items)) {
    return { error: '备份文件缺少 exported_at 或 items 数组' };
  }
  if (obj.items.length > MAX_IMPORT_ITEMS) {
    return { error: `单次最多导入 ${MAX_IMPORT_ITEMS} 条记忆，当前文件包含 ${obj.items.length} 条` };
  }
  return { payload: parsed as MemoryBackupPayload };
}

type EditorState =
  | { mode: 'closed' }
  | { mode: 'create'; sessionId: number; initialDraft?: MemoryDraftPreset }
  | { mode: 'edit'; sessionId: number; memoryId: string; snapshot: MemoryItem };

function buildMemoryPatch(snapshot: MemoryItem, values: MemoryFormValues): UpdateMemoryPayload {
  const patch: UpdateMemoryPayload = {};
  if (values.scope !== snapshot.scope) {
    patch.scope = values.scope;
  }
  if (values.category !== snapshot.category) {
    patch.category = values.category;
  }
  if (values.title !== snapshot.title) {
    patch.title = values.title;
  }
  if (values.content !== snapshot.content) {
    patch.content = values.content;
  }
  const tagsChanged =
    values.tags.length !== snapshot.tags.length ||
    values.tags.some((tag, idx) => tag !== snapshot.tags[idx]);
  if (tagsChanged) {
    patch.tags = values.tags;
  }
  if (values.pinned !== snapshot.pinned) {
    patch.pinned = values.pinned;
  }
  if (values.change_note !== undefined && values.change_note !== '') {
    patch.change_note = values.change_note;
  }
  return patch;
}

export function WorkspacePage({
  initialMemoryId,
  onConsumeInitialMemory,
  initialCreateDraft,
  onConsumeInitialCreateDraft,
  hasSessionError = false,
}: WorkspacePageProps) {
  const queryClient = useQueryClient();
  const { pushToast } = useToast();

  const [filters, setFilters] = useState<WorkspaceFilters>({
    status: 'active',
  });
  const [searchText, setSearchText] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(initialMemoryId ?? null);
  const [editorState, setEditorState] = useState<EditorState>({ mode: 'closed' });
  const [mobileFilterOpen, setMobileFilterOpen] = useState(false);
  const [mobileShowingDetail, setMobileShowingDetail] = useState(Boolean(initialMemoryId));
  const { rootRef: mobileFilterRootRef, panelRef: mobileFilterPanelRef } = useFocusIsolation<
    HTMLDivElement,
    HTMLDivElement
  >(mobileFilterOpen, () => setMobileFilterOpen(false));

  useEffect(() => {
    if (!mobileFilterOpen || typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mql = window.matchMedia('(min-width: 1280px)');
    const onChange = () => {
      if (mql.matches) {
        setMobileFilterOpen(false);
      }
    };
    onChange();
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange);
      return () => mql.removeEventListener('change', onChange);
    }
    mql.addListener?.(onChange);
    return () => mql.removeListener?.(onChange);
  }, [mobileFilterOpen]);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [duplicateSimilar, setDuplicateSimilar] = useState<SimilarMemory[] | null>(null);
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [importFileName, setImportFileName] = useState<string | null>(null);
  const [importBackup, setImportBackup] = useState<MemoryBackupPayload | null>(null);
  const [importConflictMode, setImportConflictMode] =
    useState<MemoryImportConflictMode>('skip');
  const [importError, setImportError] = useState<string | null>(null);
  const [pendingEditorSessions, setPendingEditorSessions] = useState<ReadonlySet<number>>(
    () => new Set(),
  );
  // Monotonic token so stale async FileReader/file.text results never overwrite a newer selection.
  const importReadSeqRef = useRef(0);
  // Track editor instances monotonically so stale save responses never clobber a newer draft.
  const nextEditorSessionIdRef = useRef(1);
  const activeEditorSessionIdRef = useRef<number | null>(null);
  const editorStateRef = useRef<EditorState>(editorState);
  editorStateRef.current = editorState;

  const openCreateEditor = useCallback((initialDraft?: MemoryDraftPreset) => {
    const sessionId = nextEditorSessionIdRef.current++;
    activeEditorSessionIdRef.current = sessionId;
    setEditorState({ mode: 'create', sessionId, initialDraft });
  }, []);

  const openEditEditor = useCallback((snapshot: MemoryItem) => {
    const sessionId = nextEditorSessionIdRef.current++;
    activeEditorSessionIdRef.current = sessionId;
    setEditorState({ mode: 'edit', sessionId, memoryId: snapshot.id, snapshot });
  }, []);

  const closeEditor = useCallback(() => {
    activeEditorSessionIdRef.current = null;
    setEditorState({ mode: 'closed' });
  }, []);

  const setSessionPending = useCallback((sessionId: number, pending: boolean) => {
    setPendingEditorSessions((prev) => {
      const has = prev.has(sessionId);
      if (pending === has) {
        return prev;
      }
      const next = new Set(prev);
      if (pending) {
        next.add(sessionId);
      } else {
        next.delete(sessionId);
      }
      return next;
    });
  }, []);

  useEffect(() => {
    if (initialMemoryId) {
      setSelectedId(initialMemoryId);
      closeEditor();
      setMobileShowingDetail(true);
      onConsumeInitialMemory?.();
    }
  }, [initialMemoryId, onConsumeInitialMemory, closeEditor]);

  useEffect(() => {
    if (initialCreateDraft) {
      setSubmitError(null);
      setDuplicateSimilar(null);
      openCreateEditor(initialCreateDraft);
      setMobileShowingDetail(true);
      onConsumeInitialCreateDraft?.();
    }
  }, [initialCreateDraft, onConsumeInitialCreateDraft, openCreateEditor]);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(searchText.trim());
    }, 180);
    return () => clearTimeout(timer);
  }, [searchText]);

  const taxonomyQuery = useQuery({
    queryKey: ['taxonomy', filters.status, filters.scope ?? '', filters.category ?? ''],
    queryFn: ({ signal }) =>
      api.getTaxonomy(signal, {
        status: filters.status,
        scope: filters.scope,
        category: filters.category,
      }),
  });

  const listQuery = useInfiniteQuery({
    queryKey: ['memories', filters, debouncedQuery],
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) =>
      api.listMemories(
        {
          scope: filters.scope,
          category: filters.category,
          tag: filters.tag,
          status: filters.status,
          q: debouncedQuery || undefined,
          limit: MEMORY_PAGE_SIZE,
          offset: pageParam,
        },
        signal,
      ),
    getNextPageParam: (lastPage, allPages) => {
      const loaded = allPages.reduce((sum, page) => sum + page.items.length, 0);
      if (lastPage.items.length === 0 || loaded >= lastPage.total) {
        return undefined;
      }
      return loaded;
    },
  });

  const listItems = useMemo(() => {
    const seen = new Set<string>();
    const merged: MemoryItem[] = [];
    for (const page of listQuery.data?.pages ?? []) {
      for (const item of page.items) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          merged.push(item);
        }
      }
    }
    return merged;
  }, [listQuery.data?.pages]);

  const listTotal =
    listQuery.data?.pages[listQuery.data.pages.length - 1]?.total ?? 0;

  const detailQuery = useQuery({
    queryKey: ['memory', selectedId],
    queryFn: ({ signal }) => api.getMemory(selectedId!, signal),
    enabled: Boolean(selectedId) && editorState.mode !== 'create',
  });

  const invalidateWorkspace = async (memoryId?: string) => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['memories'] }),
      queryClient.invalidateQueries({ queryKey: ['taxonomy'] }),
      memoryId ? queryClient.invalidateQueries({ queryKey: ['memory', memoryId] }) : Promise.resolve(),
    ]);
  };

  const createMutation = useMutation({
    networkMode: 'always',
    mutationFn: ({
      values,
      force,
    }: {
      values: MemoryFormValues;
      force?: boolean;
      editorSessionId: number;
    }) =>
      api.createMemory({
        scope: values.scope,
        category: values.category,
        title: values.title,
        content: values.content,
        tags: values.tags,
        pinned: values.pinned,
        force: force ?? false,
      }),
    onMutate: (vars) => {
      setSessionPending(vars.editorSessionId, true);
    },
    onSuccess: async (res, vars) => {
      if (activeEditorSessionIdRef.current === vars.editorSessionId) {
        setDuplicateSimilar(null);
        setSubmitError(null);
        closeEditor();
        setSelectedId(res.memory.id);
        setMobileShowingDetail(true);
      }
      await invalidateWorkspace(res.memory.id);
      if (res.embedding_status === 'deferred') {
        pushToast('已保存，向量待后台补算', 'warning');
      } else {
        pushToast('已创建记忆', 'success');
      }
    },
    onError: (err, vars) => {
      if (err instanceof ApiError && err.code === 'session_changed') {
        return;
      }
      if (activeEditorSessionIdRef.current !== vars.editorSessionId) {
        if (!isDuplicateSuspectedError(err)) {
          pushToast(err instanceof ApiError ? err.message : '创建失败，请重试', 'error');
        }
        return;
      }
      if (isDuplicateSuspectedError(err)) {
        setDuplicateSimilar(err.similar);
        setSubmitError(null);
        return;
      }
      setSubmitError(err instanceof ApiError ? err.message : '创建失败，请重试');
    },
    onSettled: (_data, _error, vars) => {
      setSessionPending(vars.editorSessionId, false);
    },
  });

  const updateMutation = useMutation({
    networkMode: 'always',
    mutationFn: ({
      id,
      patch,
    }: {
      id: string;
      patch: UpdateMemoryPayload;
      editorSessionId: number;
    }) => api.updateMemory(id, patch),
    onMutate: (vars) => {
      setSessionPending(vars.editorSessionId, true);
    },
    onSuccess: async (res, vars) => {
      if (activeEditorSessionIdRef.current === vars.editorSessionId) {
        setSubmitError(null);
        closeEditor();
        setSelectedId(res.memory.id);
      }
      await invalidateWorkspace(res.memory.id);
      if (res.embedding_status === 'deferred') {
        pushToast('已更新，向量待后台补算', 'warning');
      } else {
        pushToast('已更新记忆', 'success');
      }
    },
    onError: (err, vars) => {
      if (err instanceof ApiError && err.code === 'session_changed') {
        return;
      }
      const message = err instanceof ApiError ? err.message : '更新失败，请重试';
      if (activeEditorSessionIdRef.current !== vars.editorSessionId) {
        pushToast(message, 'error');
        return;
      }
      setSubmitError(message);
    },
    onSettled: (_data, _error, vars) => {
      setSessionPending(vars.editorSessionId, false);
    },
  });

  const togglePinMutation = useMutation({
    networkMode: 'always',
    mutationFn: ({ id, pinned }: { id: string; pinned: boolean }) =>
      api.updateMemory(id, { pinned }),
    onSuccess: async (res) => {
      await invalidateWorkspace(res.memory.id);
      pushToast(res.memory.pinned ? '已置顶' : '已取消置顶', 'info');
    },
    onError: (err) => {
      if (err instanceof ApiError && err.code === 'session_changed') {
        return;
      }
      pushToast(err instanceof ApiError ? err.message : '操作失败', 'error');
    },
  });

  const rollbackMutation = useMutation({
    networkMode: 'always',
    mutationFn: ({ id, version }: { id: string; version: number }) =>
      api.rollbackMemory(id, version),
    onSuccess: async (res, vars) => {
      await invalidateWorkspace(res.memory.id);
      pushToast(`已回滚至 v${vars.version}`, 'success');
    },
    onError: (err) => {
      if (err instanceof ApiError && err.code === 'session_changed') {
        return;
      }
      pushToast(err instanceof ApiError ? err.message : '回滚失败', 'error');
    },
  });

  const archiveMutation = useMutation({
    networkMode: 'always',
    mutationFn: ({ id, reason }: { id: string; reason?: string }) =>
      api.archiveMemory(id, reason),
    onSuccess: async (res) => {
      await invalidateWorkspace(res.memory.id);
      pushToast('已归档', 'info');
    },
    onError: (err) => {
      if (err instanceof ApiError && err.code === 'session_changed') {
        return;
      }
      pushToast(err instanceof ApiError ? err.message : '归档失败', 'error');
    },
  });

  const restoreMutation = useMutation({
    networkMode: 'always',
    mutationFn: (id: string) => api.restoreMemory(id),
    onSuccess: async (res) => {
      await invalidateWorkspace(res.memory.id);
      pushToast('已恢复为活跃', 'success');
    },
    onError: (err) => {
      if (err instanceof ApiError && err.code === 'session_changed') {
        return;
      }
      pushToast(err instanceof ApiError ? err.message : '恢复失败', 'error');
    },
  });

  const deleteMutation = useMutation({
    networkMode: 'always',
    mutationFn: (id: string) => api.deleteMemory(id),
    onSuccess: async (_, deletedId) => {
      queryClient.removeQueries({ queryKey: ['memory', deletedId] });
      const activeEditor = editorStateRef.current;
      if (activeEditor.mode === 'edit' && activeEditor.memoryId === deletedId) {
        closeEditor();
      }
      setSelectedId((prev) => {
        if (prev === deletedId) {
          setMobileShowingDetail(false);
          return null;
        }
        return prev;
      });
      await invalidateWorkspace();
      pushToast('已永久删除', 'info');
    },
    onError: (err) => {
      if (err instanceof ApiError && err.code === 'session_changed') {
        return;
      }
      pushToast(err instanceof ApiError ? err.message : '删除失败', 'error');
    },
  });

  const exportMutation = useMutation({
    networkMode: 'always',
    mutationFn: () => api.exportMemories(),
    onSuccess: (backup) => {
      const filename = formatBackupFilename();
      const blob = new Blob([JSON.stringify(backup, null, 2)], {
        type: 'application/json;charset=utf-8',
      });
      const url = URL.createObjectURL(blob);
      try {
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = filename;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
      } finally {
        URL.revokeObjectURL(url);
      }
      pushToast(`已导出 ${backup.items.length} 条记忆备份`, 'success');
    },
    onError: (err) => {
      if (err instanceof ApiError && err.code === 'session_changed') {
        return;
      }
      pushToast(err instanceof ApiError ? err.message : '导出备份失败', 'error');
    },
  });

  const importMutation = useMutation({
    networkMode: 'always',
    mutationFn: ({
      backup,
      conflictMode,
    }: {
      backup: MemoryBackupPayload;
      conflictMode: MemoryImportConflictMode;
    }) => api.importMemories({ backup, conflict_mode: conflictMode }),
    onSuccess: async (res) => {
      importReadSeqRef.current += 1;
      setImportModalOpen(false);
      setImportFileName(null);
      setImportBackup(null);
      setImportError(null);
      setImportConflictMode('skip');
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['taxonomy'] }),
        queryClient.invalidateQueries({ queryKey: ['memories'] }),
        queryClient.invalidateQueries({ queryKey: ['memory'] }),
      ]);
      const baseMsg = `导入完成：新增 ${res.imported} 条，覆盖 ${res.updated} 条，跳过 ${res.skipped} 条`;
      if (res.deferred_embeddings > 0) {
        pushToast(`${baseMsg}（${res.deferred_embeddings} 条待向量化）`, 'warning');
      } else {
        pushToast(baseMsg, 'success');
      }
    },
    onError: (err) => {
      if (err instanceof ApiError && err.code === 'session_changed') {
        return;
      }
      setImportError(err instanceof ApiError ? err.message : '导入失败，请检查备份文件内容');
    },
  });

  const reembedMutation = useMutation({
    networkMode: 'always',
    mutationFn: () => api.reembedMemories(),
    onSuccess: async (res) => {
      if (!res.configured) {
        pushToast('未配置 Embedding 服务，无法补算向量', 'warning');
        return;
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['taxonomy'] }),
        queryClient.invalidateQueries({ queryKey: ['memories'] }),
        queryClient.invalidateQueries({ queryKey: ['memory'] }),
      ]);
      if (res.failed > 0) {
        pushToast(
          `补算完成：成功 ${res.succeeded} 条，失败 ${res.failed} 条，剩余 ${res.remaining} 条`,
          'warning',
        );
      } else {
        pushToast(`补算完成：已更新 ${res.succeeded} 条记忆向量`, 'success');
      }
    },
    onError: (err) => {
      if (err instanceof ApiError && err.code === 'session_changed') {
        return;
      }
      pushToast(err instanceof ApiError ? err.message : '补算向量失败', 'error');
    },
  });

  const handleOpenImportModal = () => {
    importReadSeqRef.current += 1;
    setMobileFilterOpen(false);
    setImportFileName(null);
    setImportBackup(null);
    setImportError(null);
    setImportConflictMode('skip');
    setImportModalOpen(true);
  };

  const handleCloseImportModal = () => {
    if (importMutation.isPending) {
      return;
    }
    importReadSeqRef.current += 1;
    setImportModalOpen(false);
    setImportFileName(null);
    setImportBackup(null);
    setImportError(null);
  };

  const handleImportFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const readId = ++importReadSeqRef.current;
    const file = event.target.files?.[0];
    setImportBackup(null);
    setImportError(null);
    if (!file) {
      setImportFileName(null);
      return;
    }
    setImportFileName(file.name);
    try {
      const rawText = await readFileText(file);
      if (readId !== importReadSeqRef.current) {
        return;
      }
      const { payload, error } = parseBackupJson(rawText);
      if (error || !payload) {
        setImportError(error ?? '备份文件解析失败');
        return;
      }
      setImportBackup(payload);
    } catch {
      if (readId !== importReadSeqRef.current) {
        return;
      }
      setImportError('无法读取所选文件');
    }
  };

  const handleSubmitImport = () => {
    if (!importBackup || importMutation.isPending) {
      return;
    }
    setImportError(null);
    importMutation.mutate({ backup: importBackup, conflictMode: importConflictMode });
  };

  const handleChangeFilters = (patch: Partial<WorkspaceFilters>) => {
    setFilters((prev) => {
      const next: WorkspaceFilters = { ...prev, ...patch };
      // Clear stale tag selection when switching status/scope/category unless explicitly set in patch.
      const facetChanged =
        ('status' in patch && patch.status !== prev.status) ||
        ('scope' in patch && patch.scope !== prev.scope) ||
        ('category' in patch && patch.category !== prev.category);
      if (facetChanged && !('tag' in patch)) {
        next.tag = undefined;
      }
      return next;
    });
    setMobileFilterOpen(false);
  };

  const handleSelectTagFromDetail = (tag: string) => {
    const detailStatus = detailQuery.data?.memory.status ?? filters.status;
    setSearchText('');
    setDebouncedQuery('');
    setFilters((prev) => {
      const alreadySameOnlyTag =
        prev.tag === tag && !prev.scope && !prev.category && prev.status === detailStatus;
      if (alreadySameOnlyTag) {
        return { status: detailStatus };
      }
      return { status: detailStatus, tag };
    });
    setMobileFilterOpen(false);
    setMobileShowingDetail(false);
  };

  const handleClearFilters = () => {
    setFilters({ status: 'active' });
    setSearchText('');
    setDebouncedQuery('');
  };

  const handleCreateNew = () => {
    setSubmitError(null);
    setDuplicateSimilar(null);
    openCreateEditor();
    setMobileShowingDetail(true);
  };

  const handleSelectMemory = (id: string) => {
    setSubmitError(null);
    setDuplicateSimilar(null);
    closeEditor();
    setSelectedId(id);
    setMobileShowingDetail(true);
  };

  const handleEditorSubmit = async (
    values: MemoryFormValues,
    options?: { force?: boolean },
  ) => {
    try {
      if (editorState.mode === 'create') {
        // Lock this editor instance immediately before mutateAsync yields to React Query.
        setSessionPending(editorState.sessionId, true);
        await createMutation.mutateAsync({
          values,
          force: options?.force,
          editorSessionId: editorState.sessionId,
        });
      } else if (editorState.mode === 'edit') {
        const patch = buildMemoryPatch(editorState.snapshot, values);
        if (Object.keys(patch).length === 0) {
          setSubmitError(null);
          closeEditor();
          pushToast('未检测到改动', 'info');
          return;
        }
        setSessionPending(editorState.sessionId, true);
        await updateMutation.mutateAsync({
          id: editorState.memoryId,
          patch,
          editorSessionId: editorState.sessionId,
        });
      }
    } catch {
      // Error state is already handled via mutation onError.
    }
  };

  const unscopedTaxonomy = queryClient.getQueryData<TaxonomyResponse>([
    'taxonomy',
    'active',
    '',
    '',
  ]);
  const availableScopes = ((unscopedTaxonomy ?? taxonomyQuery.data)?.scopes ?? []).map(
    (s) => s.scope,
  );
  const suggestedTags = (unscopedTaxonomy ?? taxonomyQuery.data)?.tags ?? [];
  const deferredEmbeddingCount = taxonomyQuery.data?.deferred_embedding_count ?? 0;
  const hasActiveFilters = Boolean(
    filters.scope || filters.category || filters.tag || filters.status !== 'active',
  );

  const showDetailOrEditorOnMobile = mobileShowingDetail || editorState.mode !== 'closed';

  return (
    <div className="relative flex h-full min-h-0 w-full min-w-0 overflow-hidden bg-bg">
      {/* Desktop taxonomy column (inline only at xl+ so 1024px detail pane stays spacious) */}
      <div className="hidden h-full w-56 shrink-0 border-r border-border xl:block">
        <TaxonomySidebar
          taxonomy={taxonomyQuery.data}
          isLoading={taxonomyQuery.isLoading}
          isPaused={taxonomyQuery.isPaused && !taxonomyQuery.data}
          isError={taxonomyQuery.isError && !(hasSessionError && Boolean(taxonomyQuery.data))}
          errorMessage={taxonomyQuery.error?.message}
          onRetry={() => void taxonomyQuery.refetch()}
          filters={filters}
          onChangeFilters={handleChangeFilters}
          onExportBackup={() => exportMutation.mutate()}
          isExportingBackup={exportMutation.isPending}
          onOpenImportBackup={handleOpenImportModal}
        />
      </div>

      {/* Tablet/mobile taxonomy drawer portaled to body so inert isolates #root without trapping the drawer */}
      {mobileFilterOpen && typeof document !== 'undefined'
        ? createPortal(
            <div ref={mobileFilterRootRef} className="fixed inset-0 z-40 flex xl:hidden" role="presentation">
              <div
                className="mv-scrim fixed inset-0"
                aria-hidden="true"
                onClick={() => setMobileFilterOpen(false)}
              />
              <div
                ref={mobileFilterPanelRef}
                role="dialog"
                aria-modal="true"
                aria-label="筛选"
                tabIndex={-1}
                className="mv-drawer relative z-10 h-full w-72 max-w-[85vw] border-r border-border-strong bg-bg outline-none"
              >
                <TaxonomySidebar
                  taxonomy={taxonomyQuery.data}
                  isLoading={taxonomyQuery.isLoading}
                  isPaused={taxonomyQuery.isPaused && !taxonomyQuery.data}
                  isError={taxonomyQuery.isError && !(hasSessionError && Boolean(taxonomyQuery.data))}
                  errorMessage={taxonomyQuery.error?.message}
                  onRetry={() => void taxonomyQuery.refetch()}
                  filters={filters}
                  onChangeFilters={handleChangeFilters}
                  onCloseMobile={() => setMobileFilterOpen(false)}
                  onExportBackup={() => exportMutation.mutate()}
                  isExportingBackup={exportMutation.isPending}
                  onOpenImportBackup={handleOpenImportModal}
                />
              </div>
            </div>,
            document.body,
          )
        : null}

      {/* Memory list column */}
      <div
        className={`h-full w-full shrink-0 border-r border-border md:w-80 xl:w-[340px] ${
          showDetailOrEditorOnMobile ? 'hidden md:block' : 'block'
        }`}
      >
        <MemoryListPane
          items={listItems}
          total={listTotal}
          isLoading={listQuery.isLoading}
          isPaused={listQuery.isPaused && listItems.length === 0}
          isError={listQuery.isError && !listQuery.isFetchNextPageError && listItems.length === 0}
          errorMessage={listQuery.error?.message}
          refreshError={
            !hasSessionError &&
            listQuery.isError &&
            !listQuery.isFetchNextPageError &&
            listItems.length > 0
              ? (listQuery.error?.message ?? '刷新记忆列表失败')
              : null
          }
          onRetry={() => void listQuery.refetch()}
          searchText={searchText}
          onSearchChange={setSearchText}
          selectedId={editorState.mode === 'create' ? null : selectedId}
          onSelectMemory={handleSelectMemory}
          onCreateNew={handleCreateNew}
          hasActiveFilters={hasActiveFilters}
          activeFilters={filters}
          onChangeFilters={handleChangeFilters}
          onClearFilters={handleClearFilters}
          onOpenMobileFilters={() => setMobileFilterOpen(true)}
          hasMore={Boolean(listQuery.hasNextPage)}
          isLoadingMore={listQuery.isFetchingNextPage}
          loadMoreError={
            listQuery.isFetchNextPageError
              ? (listQuery.error?.message ?? '加载更多失败')
              : null
          }
          onLoadMore={() => void listQuery.fetchNextPage()}
          resetScrollKey={JSON.stringify([filters, debouncedQuery])}
          deferredEmbeddingCount={deferredEmbeddingCount}
          onReembed={() => reembedMutation.mutate()}
          isReembedding={reembedMutation.isPending}
        />
      </div>

      {/* Detail / Editor pane */}
      <div
        className={`h-full min-w-0 flex-1 ${
          showDetailOrEditorOnMobile ? 'block' : 'hidden md:block'
        }`}
      >
        {editorState.mode === 'create' ? (
          <MemoryEditor
            key={`create-${editorState.sessionId}`}
            mode="create"
            initialDraft={editorState.initialDraft}
            defaultScope={filters.scope ?? 'global'}
            availableScopes={availableScopes}
            suggestedTags={suggestedTags}
            isSubmitting={pendingEditorSessions.has(editorState.sessionId)}
            submitError={submitError}
            duplicateSimilar={duplicateSimilar}
            onClearDuplicate={() => setDuplicateSimilar(null)}
            onOpenExisting={handleSelectMemory}
            onSubmit={handleEditorSubmit}
            onCancel={() => {
              closeEditor();
              setSubmitError(null);
              setDuplicateSimilar(null);
              if (!selectedId) {
                setMobileShowingDetail(false);
              }
            }}
          />
        ) : editorState.mode === 'edit' ? (
          <MemoryEditor
            key={`edit-${editorState.sessionId}`}
            mode="edit"
            initialMemory={editorState.snapshot}
            availableScopes={availableScopes}
            suggestedTags={suggestedTags}
            isSubmitting={pendingEditorSessions.has(editorState.sessionId)}
            submitError={submitError}
            duplicateSimilar={duplicateSimilar}
            onClearDuplicate={() => setDuplicateSimilar(null)}
            onOpenExisting={handleSelectMemory}
            onSubmit={handleEditorSubmit}
            onCancel={() => {
              closeEditor();
              setSubmitError(null);
            }}
          />
        ) : selectedId ? (
          <MemoryDetailPane
            detail={detailQuery.data}
            isLoading={detailQuery.isLoading}
            isPaused={detailQuery.isPaused && !detailQuery.data}
            isError={detailQuery.isError && !(hasSessionError && Boolean(detailQuery.data))}
            errorMessage={detailQuery.error?.message}
            onRetry={() => void detailQuery.refetch()}
            onBackMobile={() => setMobileShowingDetail(false)}
            onEdit={() => {
              if (!detailQuery.data || detailQuery.data.memory.id !== selectedId) {
                return;
              }
              setSubmitError(null);
              // Snapshot the memory when entering edit mode so concurrent refreshes never clobber drafts.
              openEditEditor(detailQuery.data.memory);
            }}
            onTogglePin={(id, pinned) => {
              void togglePinMutation.mutateAsync({ id, pinned }).catch(() => {
                // Toast feedback is handled in togglePinMutation.onError.
              });
            }}
            isTogglingPin={togglePinMutation.isPending}
            onRollback={async (id, version) => {
              await rollbackMutation.mutateAsync({ id, version });
            }}
            isRollingBack={rollbackMutation.isPending}
            onArchive={async (id, reason) => {
              await archiveMutation.mutateAsync({ id, reason });
            }}
            isArchiving={archiveMutation.isPending}
            onRestore={async (id) => {
              await restoreMutation.mutateAsync(id);
            }}
            isRestoring={restoreMutation.isPending}
            onDelete={async (id) => {
              await deleteMutation.mutateAsync(id);
            }}
            isDeleting={deleteMutation.isPending}
            onSelectTag={handleSelectTagFromDetail}
            onNavigateMemory={handleSelectMemory}
          />
        ) : (
          <div className="flex h-full items-center justify-center bg-bg">
            <EmptyState
              icon={<BookOpen className="h-5 w-5" aria-hidden="true" />}
              title="选择一条记忆查看详情"
              action={
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={handleCreateNew}
                  leftIcon={<Plus className="h-3.5 w-3.5" aria-hidden="true" />}
                >
                  新建记忆
                </Button>
              }
            />
          </div>
        )}
      </div>

      <Modal
        open={importModalOpen}
        onClose={handleCloseImportModal}
        title="导入记忆备份"
        description="上传 MemVault 导出的 JSON 备份文件（schema_version: 1），单次最多 2000 条。"
        maxWidth="md"
        closeOnBackdrop={!importMutation.isPending}
        footer={
          <>
            <Button
              variant="secondary"
              size="md"
              disabled={importMutation.isPending}
              onClick={handleCloseImportModal}
            >
              取消
            </Button>
            <Button
              variant="primary"
              size="md"
              disabled={!importBackup}
              loading={importMutation.isPending}
              onClick={handleSubmitImport}
            >
              开始导入
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4 text-xs">
          <div className="flex flex-col gap-2">
            <label htmlFor="mv-import-file" className="font-medium text-fg">
              备份文件 (.json)
            </label>
            <input
              id="mv-import-file"
              type="file"
              accept=".json,application/json"
              disabled={importMutation.isPending}
              onChange={(e) => void handleImportFileChange(e)}
              className="mv-touch-target w-full rounded-md border border-border-control bg-bg px-2 py-2 text-xs text-fg file:mr-3 file:rounded-sm file:border file:border-border-control file:bg-surface file:px-2 file:py-1 file:text-xs file:font-medium file:text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-50"
            />
            {importBackup && importFileName ? (
              <p className="tabular-nums text-[11px] text-fg-secondary">
                已解析 {importFileName}，共 {importBackup.items.length} 条记忆。
              </p>
            ) : null}
          </div>

          <fieldset className="flex flex-col gap-2" disabled={importMutation.isPending}>
            <legend className="mb-1 font-medium text-fg">同名冲突策略</legend>
            <label className="mv-touch-target flex cursor-pointer items-center gap-2 rounded-md border border-border bg-bg px-3 py-2 text-fg hover:bg-surface-hover">
              <input
                type="radio"
                name="import-conflict-mode"
                value="skip"
                checked={importConflictMode === 'skip'}
                onChange={() => setImportConflictMode('skip')}
                className="accent-accent"
              />
              <span>跳过同名条目</span>
            </label>
            <label className="mv-touch-target flex cursor-pointer items-center gap-2 rounded-md border border-border bg-bg px-3 py-2 text-fg hover:bg-surface-hover">
              <input
                type="radio"
                name="import-conflict-mode"
                value="overwrite"
                checked={importConflictMode === 'overwrite'}
                onChange={() => setImportConflictMode('overwrite')}
                className="accent-accent"
              />
              <span>覆盖更新同名条目</span>
            </label>
          </fieldset>

          {importError ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-md border border-danger-border bg-danger-subtle px-3 py-2 text-xs text-danger"
            >
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span className="min-w-0 break-words">{importError}</span>
            </div>
          ) : null}
        </div>
      </Modal>
    </div>
  );
}
