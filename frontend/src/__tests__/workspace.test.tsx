import { onlineManager } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { MemoryItem } from '../api/types';
import { MemoryDetailPane } from '../components/workspace/MemoryDetailPane';
import { WorkspacePage } from '../pages/WorkspacePage';
import { normalizeTag } from '../lib/domain';
import { jsonResponse, renderWithProviders } from './helpers';

const BASE_MEMORY: MemoryItem = {
  id: 'mem_abc1234567',
  ref: 'M-1',
  scope: 'project:acme-web',
  category: 'decision',
  title: '预览沙箱 CSP 策略',
  content: '禁止 `unsafe-eval`。\n\n<script>window.__xss=1</script>\n\n- 仅允许内联样式',
  tags: ['csp', 'security'],
  pinned: false,
  status: 'active',
  superseded_by: null,
  archive_reason: null,
  has_embedding: false,
  embedding_model: null,
  created_at: '2026-12-28T10:00:00Z',
  updated_at: '2026-12-29T01:00:00Z',
};

const SECOND_MEMORY: MemoryItem = {
  ...BASE_MEMORY,
  id: 'mem_existing01',
  ref: 'M-2',
  title: '已有相似 CSP 规范',
  has_embedding: true,
  embedding_model: 'Qwen3-Embedding-0.6B',
};

function createWorkspaceFetch() {
  let memories: MemoryItem[] = [BASE_MEMORY, SECOND_MEMORY];
  let revisions = [
    {
      id: 'rev_0000000002',
      version: 2,
      scope: BASE_MEMORY.scope,
      category: BASE_MEMORY.category,
      title: BASE_MEMORY.title,
      content: BASE_MEMORY.content,
      tags: BASE_MEMORY.tags,
      change_note: '补充内联样式限制',
      created_at: '2026-12-29T01:00:00Z',
    },
    {
      id: 'rev_0000000001',
      version: 1,
      scope: BASE_MEMORY.scope,
      category: BASE_MEMORY.category,
      title: '预览沙箱 CSP 初版',
      content: '初版正文',
      tags: ['csp'],
      change_note: '初始创建',
      created_at: '2026-12-28T10:00:00Z',
    },
  ];
  let forceAllowed = false;

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = init?.method ?? 'GET';

    if (url === '/api/v1/taxonomy') {
      return jsonResponse({
        scopes: [
          { scope: 'global', active_count: 1, total_count: 1 },
          { scope: 'project:acme-web', active_count: 2, total_count: 2 },
        ],
        categories: [{ category: 'decision', count: 2 }],
        tags: [
          { tag: 'csp', count: 2 },
          { tag: 'security', count: 1 },
        ],
        status_counts: { active: memories.filter((m) => m.status === 'active').length, superseded: 0, archived: memories.filter((m) => m.status === 'archived').length },
        pinned: [],
      });
    }

    if (url.startsWith('/api/v1/memories') && method === 'GET' && !url.match(/\/api\/v1\/memories\/mem_/)) {
      const parsed = new URL(url, 'http://localhost');
      const status = parsed.searchParams.get('status') ?? 'active';
      const filtered = memories.filter((m) => m.status === status);
      return jsonResponse({ items: filtered, total: filtered.length });
    }

    if (url === '/api/v1/memories' && method === 'POST') {
      const body = JSON.parse(String(init?.body));
      if (!body.force && !forceAllowed) {
        return jsonResponse(
          {
            error: { code: 'duplicate_suspected', message: 'Similar active memory already exists' },
            similar: [
              {
                id: 'mem_existing01',
                ref: 'M-2',
                title: '已有相似 CSP 规范',
                scope: 'project:acme-web',
                similarity: 0.93,
              },
            ],
          },
          409,
        );
      }
      const created: MemoryItem = {
        ...BASE_MEMORY,
        id: 'mem_created001',
        ref: 'M-3',
        scope: body.scope,
        category: body.category,
        title: body.title,
        content: body.content,
        tags: body.tags,
        pinned: body.pinned,
        has_embedding: false,
      };
      memories = [created, ...memories];
      return jsonResponse(
        { memory: created, superseded_id: null, embedding_status: 'deferred' },
        201,
      );
    }

    const detailMatch = url.match(/^\/api\/v1\/memories\/([^/]+)$/);
    if (detailMatch && method === 'GET') {
      const id = decodeURIComponent(detailMatch[1]!);
      const found = memories.find((m) => m.id === id);
      if (!found) {
        return jsonResponse({ error: { code: 'not_found', message: 'Not found' } }, 404);
      }
      return jsonResponse({
        memory: found,
        revisions,
        supersedes: [],
        superseded_by_memory: null,
      });
    }

    if (detailMatch && method === 'PATCH') {
      const id = decodeURIComponent(detailMatch[1]!);
      const body = JSON.parse(String(init?.body));
      memories = memories.map((m) => (m.id === id ? { ...m, ...body } : m));
      const updated = memories.find((m) => m.id === id)!;
      return jsonResponse({ memory: updated, embedding_status: 'ok' });
    }

    const rollbackMatch = url.match(/^\/api\/v1\/memories\/([^/]+)\/rollback$/);
    if (rollbackMatch && method === 'POST') {
      const id = decodeURIComponent(rollbackMatch[1]!);
      const body = JSON.parse(String(init?.body));
      expect(body.version).toBe(1);
      memories = memories.map((m) =>
        m.id === id ? { ...m, title: '预览沙箱 CSP 初版', content: '初版正文' } : m,
      );
      revisions = [
        {
          id: 'rev_0000000003',
          version: 3,
          scope: BASE_MEMORY.scope,
          category: BASE_MEMORY.category,
          title: '预览沙箱 CSP 初版',
          content: '初版正文',
          tags: ['csp'],
          change_note: 'Rollback to v1',
          created_at: '2026-12-29T02:00:00Z',
        },
        ...revisions,
      ];
      return jsonResponse({ memory: memories.find((m) => m.id === id)! });
    }

    const archiveMatch = url.match(/^\/api\/v1\/memories\/([^/]+)\/archive$/);
    if (archiveMatch && method === 'POST') {
      const id = decodeURIComponent(archiveMatch[1]!);
      const body = JSON.parse(String(init?.body));
      memories = memories.map((m) =>
        m.id === id ? { ...m, status: 'archived', archive_reason: body.reason ?? null } : m,
      );
      return jsonResponse({ memory: memories.find((m) => m.id === id)! });
    }

    const restoreMatch = url.match(/^\/api\/v1\/memories\/([^/]+)\/restore$/);
    if (restoreMatch && method === 'POST') {
      const id = decodeURIComponent(restoreMatch[1]!);
      memories = memories.map((m) =>
        m.id === id ? { ...m, status: 'active', archive_reason: null } : m,
      );
      return jsonResponse({ memory: memories.find((m) => m.id === id)! });
    }

    if (detailMatch && method === 'DELETE') {
      const id = decodeURIComponent(detailMatch[1]!);
      memories = memories.filter((m) => m.id !== id);
      return jsonResponse(null, 204);
    }

    return jsonResponse({}, 404);
  });

  return {
    fetchMock,
    allowNextCreateWithoutForce: () => {
      forceAllowed = true;
    },
  };
}

describe('WorkspacePage flows', () => {
  it('renders pending embedding badge from has_embedding=false and strips raw script tags', async () => {
    const user = userEvent.setup();
    const { fetchMock } = createWorkspaceFetch();
    vi.stubGlobal('fetch', fetchMock);

    renderWithProviders(<WorkspacePage />);

    const option = await screen.findByRole('option', { name: /预览沙箱 CSP 策略/ });
    expect(within(option).getByText('M-1')).toBeInTheDocument();
    expect(within(option).getByText('待向量化')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('按编号 (M-1)、标题或正文筛选…')).toBeInTheDocument();

    await user.click(option);
    await screen.findByRole('heading', { name: '预览沙箱 CSP 策略' });
    expect(screen.getAllByText('M-1').length).toBeGreaterThanOrEqual(2);
    expect(
      screen.getAllByText('M-1').some((el) => el.getAttribute('title') === BASE_MEMORY.id),
    ).toBe(true);

    // Confirm raw <script> never enters DOM as an executable element.
    expect(document.querySelector('article script')).toBeNull();
    expect((window as unknown as Record<string, unknown>).__xss).toBeUndefined();
    expect(screen.getByText('仅允许内联样式')).toBeInTheDocument();
  });

  it('handles 409 duplicate_suspected with force create and deferred embedding toast', async () => {
    const user = userEvent.setup();
    const { fetchMock } = createWorkspaceFetch();
    vi.stubGlobal('fetch', fetchMock);

    renderWithProviders(<WorkspacePage />);
    await screen.findByRole('option', { name: /预览沙箱 CSP 策略/ });

    const listSection = screen.getByLabelText('记忆列表');
    await user.click(within(listSection).getByRole('button', { name: '新建记忆' }));
    await user.type(screen.getByLabelText('标题'), '新的 CSP 决策');
    await user.type(screen.getByLabelText('正文 (Markdown)'), '强制使用 nonce');
    await user.type(screen.getByLabelText('标签'), '  #CSP Rules ,');
    await user.click(screen.getByRole('button', { name: '保存记忆' }));

    const dialog = await screen.findByRole('dialog', { name: '检测到相似的活跃记忆' });
    expect(within(dialog).getByText('M-2')).toBeInTheDocument();
    expect(within(dialog).getByText('已有相似 CSP 规范')).toBeInTheDocument();
    expect(within(dialog).getByText('相似度 93%')).toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: '仍强制新建' }));

    expect(await screen.findByText('已保存，向量待后台补算')).toBeInTheDocument();

    const postCalls = fetchMock.mock.calls.filter(
      ([url, init]) => url === '/api/v1/memories' && init?.method === 'POST',
    );
    expect(postCalls).toHaveLength(2);
    const forcedBody = JSON.parse(String(postCalls[1]?.[1]?.body));
    expect(forcedBody.force).toBe(true);
    expect(forcedBody.tags).toEqual(['csp-rules']);
  });

  it('supports editing, version rollback, archive, restore, and permanent delete', async () => {
    const user = userEvent.setup();
    const { fetchMock } = createWorkspaceFetch();
    vi.stubGlobal('fetch', fetchMock);

    renderWithProviders(<WorkspacePage />);
    await user.click(await screen.findByRole('option', { name: /预览沙箱 CSP 策略/ }));
    await screen.findByRole('heading', { name: '预览沙箱 CSP 策略' });

    // Edit memory with change_note
    await user.click(screen.getByRole('button', { name: '编辑' }));
    const noteInput = await screen.findByLabelText('变更备注（可选）');
    await user.type(noteInput, '明确 CSP 白名单');
    await user.click(screen.getByRole('button', { name: '保存修改' }));
    expect(await screen.findByText('已更新记忆')).toBeInTheDocument();

    // Open revision history and rollback to v1, then close modal drawer before background actions
    await user.click(screen.getByRole('button', { name: /版本历史/ }));
    const historyPanel = screen.getByRole('dialog', { name: '版本历史' });
    await user.click(within(historyPanel).getByRole('button', { name: '回滚' }));
    expect(await screen.findByText('已回滚至 v1')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '版本历史' })).not.toBeInTheDocument();
    });

    // Archive with reason
    await user.click(screen.getByRole('button', { name: '归档' }));
    const archiveDialog = await screen.findByRole('dialog', { name: '归档记忆' });
    await user.type(within(archiveDialog).getByLabelText('归档原因（可选）'), '方案过期');
    await user.click(within(archiveDialog).getByRole('button', { name: '确认归档' }));
    expect(await screen.findByText('归档原因：方案过期')).toBeInTheDocument();

    // Restore from archived view
    await user.click(await screen.findByRole('button', { name: '恢复' }));
    expect(await screen.findByText('已恢复为活跃')).toBeInTheDocument();

    // Permanent delete with confirmation
    await user.click(screen.getByRole('button', { name: '删除' }));
    const deleteDialog = await screen.findByRole('dialog', { name: '永久删除记忆' });
    await user.click(within(deleteDialog).getByRole('button', { name: '永久删除' }));
    expect(await screen.findByText('已永久删除')).toBeInTheDocument();
  });

  it('isolates focus inside delete modal and binds target ID on open', async () => {
    const user = userEvent.setup();
    const { fetchMock } = createWorkspaceFetch();
    vi.stubGlobal('fetch', fetchMock);

    const { container } = renderWithProviders(<WorkspacePage />);
    await user.click(await screen.findByRole('option', { name: /预览沙箱 CSP 策略/ }));
    await screen.findByRole('heading', { name: '预览沙箱 CSP 策略' });

    const memoryBOption = screen.getByRole('option', { name: /已有相似 CSP 规范/ });
    await user.click(screen.getByRole('button', { name: '删除' }));
    const deleteDialog = await screen.findByRole('dialog', { name: '永久删除记忆' });
    expect(within(deleteDialog).getByText('mem_abc1234567')).toBeInTheDocument();
    expect(container).toHaveAttribute('inert');
    expect(container).toHaveAttribute('aria-hidden', 'true');
    // Background options are hidden from the accessibility tree while modal is open.
    expect(screen.queryByRole('option', { name: /已有相似 CSP 规范/ })).not.toBeInTheDocument();

    // Repeated Tab and Shift+Tab must stay strictly inside the dialog and never reach memory B.
    for (let i = 0; i < 6; i += 1) {
      await user.tab();
      expect(deleteDialog.contains(document.activeElement)).toBe(true);
      expect(document.activeElement).not.toBe(memoryBOption);
    }
    await user.tab({ shift: true });
    expect(deleteDialog.contains(document.activeElement)).toBe(true);

    // Even programmatic focus attempts to background controls bounce back inside the dialog.
    memoryBOption.focus();
    expect(deleteDialog.contains(document.activeElement)).toBe(true);

    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '永久删除记忆' })).not.toBeInTheDocument();
    });
    expect(container).not.toHaveAttribute('inert');
    expect(container).not.toHaveAttribute('aria-hidden');

    const deleteCalls = fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE');
    expect(deleteCalls).toHaveLength(0);
  });

  it('cancels open delete confirmation when the viewed memory switches to another ID', async () => {
    const user = userEvent.setup();
    const onDelete = vi.fn().mockResolvedValue(undefined);
    const baseProps = {
      isLoading: false,
      isError: false,
      onRetry: vi.fn(),
      onEdit: vi.fn(),
      onTogglePin: vi.fn(),
      isTogglingPin: false,
      onRollback: vi.fn().mockResolvedValue(undefined),
      isRollingBack: false,
      onArchive: vi.fn().mockResolvedValue(undefined),
      isArchiving: false,
      onRestore: vi.fn().mockResolvedValue(undefined),
      isRestoring: false,
      onDelete,
      isDeleting: false,
      onSelectTag: vi.fn(),
      onNavigateMemory: vi.fn(),
    };

    const { rerender } = renderWithProviders(
      <MemoryDetailPane
        {...baseProps}
        detail={{
          memory: BASE_MEMORY,
          revisions: [],
          supersedes: [],
          superseded_by_memory: null,
        }}
      />,
    );

    await user.click(screen.getByRole('button', { name: '删除' }));
    const deleteDialog = await screen.findByRole('dialog', { name: '永久删除记忆' });
    expect(within(deleteDialog).getByText(BASE_MEMORY.id)).toBeInTheDocument();

    rerender(
      <MemoryDetailPane
        {...baseProps}
        detail={{
          memory: SECOND_MEMORY,
          revisions: [],
          supersedes: [],
          superseded_by_memory: null,
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '永久删除记忆' })).not.toBeInTheDocument();
    });
    expect(onDelete).not.toHaveBeenCalled();
  });

  it('preserves raw indented Markdown and PATCHes only modified fields', async () => {
    const user = userEvent.setup();
    const indentedContent = '    const x = 1;\n    const y = 2;\n';
    let memories: MemoryItem[] = [
      {
        ...BASE_MEMORY,
        content: indentedContent,
      },
    ];
    const patchBodies: Array<Record<string, unknown>> = [];
    const postBodies: Array<Record<string, unknown>> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url === '/api/v1/taxonomy') {
        return jsonResponse({
          scopes: [{ scope: 'project:acme-web', active_count: 1, total_count: 1 }],
          categories: [{ category: 'decision', count: 1 }],
          tags: [{ tag: 'csp', count: 1 }],
          status_counts: { active: 1, superseded: 0, archived: 0 },
          pinned: [],
        });
      }
      if (url.startsWith('/api/v1/memories?') && method === 'GET') {
        return jsonResponse({ items: memories, total: memories.length });
      }
      if (url === '/api/v1/memories' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        postBodies.push(body);
        const created: MemoryItem = {
          ...BASE_MEMORY,
          id: 'mem_indented1',
          ref: 'M-2',
          title: String(body.title),
          content: String(body.content),
        };
        memories = [created, ...memories];
        return jsonResponse({ memory: created, superseded_id: null, embedding_status: 'ok' }, 201);
      }
      const match = url.match(/^\/api\/v1\/memories\/([^/]+)$/);
      if (match && method === 'GET') {
        const found = memories.find((m) => m.id === match[1])!;
        return jsonResponse({ memory: found, revisions: [], supersedes: [], superseded_by_memory: null });
      }
      if (match && method === 'PATCH') {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        patchBodies.push(body);
        memories = memories.map((m) => (m.id === match[1] ? { ...m, ...body } : m));
        return jsonResponse({
          memory: memories.find((m) => m.id === match[1])!,
          embedding_status: 'ok',
        });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderWithProviders(<WorkspacePage />);
    await user.click(await screen.findByRole('option', { name: /预览沙箱 CSP 策略/ }));
    await screen.findByRole('heading', { name: '预览沙箱 CSP 策略' });

    // Edit ONLY title; raw 4-space indented Markdown content must not be touched or sent.
    await user.click(screen.getByRole('button', { name: '编辑' }));
    const titleInput = await screen.findByLabelText('标题');
    await user.clear(titleInput);
    await user.type(titleInput, '仅改标题');
    await user.click(screen.getByRole('button', { name: '保存修改' }));
    expect(await screen.findByText('已更新记忆')).toBeInTheDocument();

    expect(patchBodies).toHaveLength(1);
    expect(patchBodies[0]).toEqual({ title: '仅改标题' });
    expect(memories[0]?.content).toBe(indentedContent);

    // Create a new memory starting with 4 spaces and verify exact indentation is sent.
    const listSection = screen.getByLabelText('记忆列表');
    await user.click(within(listSection).getByRole('button', { name: '新建记忆' }));
    await user.type(screen.getByLabelText('标题'), '缩进代码片段');
    await user.type(screen.getByLabelText('正文 (Markdown)'), '    indented = true\n');
    await user.click(screen.getByRole('button', { name: '保存记忆' }));
    expect(await screen.findByText('已创建记忆')).toBeInTheDocument();
    expect(postBodies[0]?.content).toBe('    indented = true\n');
  });

  it('keeps edit draft intact when a delayed pin response refreshes updated_at', async () => {
    const user = userEvent.setup();
    let current: MemoryItem = { ...BASE_MEMORY, pinned: false, updated_at: '2026-12-29T01:00:00Z' };
    let resolvePin!: () => void;
    const patchBodies: Array<Record<string, unknown>> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url === '/api/v1/taxonomy') {
        return jsonResponse({
          scopes: [{ scope: 'project:acme-web', active_count: 1, total_count: 1 }],
          categories: [{ category: 'decision', count: 1 }],
          tags: [{ tag: 'csp', count: 1 }],
          status_counts: { active: 1, superseded: 0, archived: 0 },
          pinned: current.pinned ? [current] : [],
        });
      }
      if (url.startsWith('/api/v1/memories?') && method === 'GET') {
        return jsonResponse({ items: [current], total: 1 });
      }
      if (url === `/api/v1/memories/${current.id}` && method === 'GET') {
        return jsonResponse({
          memory: current,
          revisions: [],
          supersedes: [],
          superseded_by_memory: null,
        });
      }
      if (url === `/api/v1/memories/${current.id}` && method === 'PATCH') {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        patchBodies.push(body);
        if ('pinned' in body) {
          await new Promise<void>((resolve) => {
            resolvePin = resolve;
          });
          current = {
            ...current,
            pinned: Boolean(body.pinned),
            updated_at: '2026-12-29T01:05:00Z',
          };
          return jsonResponse({ memory: current, embedding_status: 'ok' });
        }
        current = { ...current, ...body, updated_at: '2026-12-29T01:06:00Z' };
        return jsonResponse({ memory: current, embedding_status: 'ok' });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderWithProviders(<WorkspacePage />);
    await user.click(await screen.findByRole('option', { name: /预览沙箱 CSP 策略/ }));
    await screen.findByRole('heading', { name: '预览沙箱 CSP 策略' });

    // Start pin request (delayed), immediately enter edit and type a draft title.
    await user.click(screen.getByRole('button', { name: '置顶' }));
    await user.click(screen.getByRole('button', { name: '编辑' }));
    const titleInput = await screen.findByLabelText('标题');
    await user.clear(titleInput);
    await user.type(titleInput, '草稿新标题');

    // Now let the delayed pin finish and trigger detail refetch with a new updated_at.
    resolvePin();
    expect(await screen.findByText('已置顶')).toBeInTheDocument();
    await waitFor(() => {
      expect(fetchMock.mock.calls.filter(([u, init]) => u === `/api/v1/memories/${current.id}` && (init?.method ?? 'GET') === 'GET').length).toBeGreaterThanOrEqual(2);
    });

    // Draft title must remain untouched, and saving must NOT revert pinned: true.
    expect(screen.getByLabelText('标题')).toHaveValue('草稿新标题');
    await user.click(screen.getByRole('button', { name: '保存修改' }));
    expect(await screen.findByText('已更新记忆')).toBeInTheDocument();
    expect(patchBodies[1]).toEqual({ title: '草稿新标题' });
    expect(current.pinned).toBe(true);
  });

  it('paginates past 100 items with limit/offset and resets when search changes', async () => {
    const user = userEvent.setup();
    const allItems: MemoryItem[] = Array.from({ length: 101 }, (_, idx) => ({
      ...BASE_MEMORY,
      id: `mem_page_${String(idx + 1).padStart(3, '0')}`,
      ref: `M-${idx + 1}`,
      title: `记忆条目 #${idx + 1}`,
    }));
    const listRequests: Array<{ limit: string | null; offset: string | null; q: string | null }> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/taxonomy') {
        return jsonResponse({
          scopes: [{ scope: 'project:acme-web', active_count: 101, total_count: 101 }],
          categories: [{ category: 'decision', count: 101 }],
          tags: [],
          status_counts: { active: 101, superseded: 0, archived: 0 },
          pinned: [],
        });
      }
      if (url.startsWith('/api/v1/memories?')) {
        const parsed = new URL(url, 'http://localhost');
        const limit = Number(parsed.searchParams.get('limit') ?? '50');
        const offset = Number(parsed.searchParams.get('offset') ?? '0');
        const q = parsed.searchParams.get('q');
        listRequests.push({
          limit: parsed.searchParams.get('limit'),
          offset: parsed.searchParams.get('offset'),
          q,
        });
        const matched = q ? allItems.filter((item) => item.title.includes(q)) : allItems;
        return jsonResponse({
          items: matched.slice(offset, offset + limit),
          total: matched.length,
        });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderWithProviders(<WorkspacePage />);
    expect(await screen.findByText('记忆条目 #1')).toBeInTheDocument();
    expect(screen.getByText('已加载 100 / 101')).toBeInTheDocument();
    expect(screen.queryByText('记忆条目 #101')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '加载更多' }));
    expect(await screen.findByText('记忆条目 #101')).toBeInTheDocument();
    expect(screen.getAllByRole('option')).toHaveLength(101);
    expect(screen.queryByRole('button', { name: '加载更多' })).not.toBeInTheDocument();
    expect(listRequests[1]).toEqual({ limit: '100', offset: '100', q: null });

    await user.type(screen.getByLabelText('关键词筛选记忆'), '#101');
    await waitFor(() => {
      const last = listRequests[listRequests.length - 1];
      expect(last).toEqual({ limit: '100', offset: '0', q: '#101' });
    });
    expect(await screen.findAllByRole('option')).toHaveLength(1);
  });

  it('uses drawer for version history below 1440px and inline panel at 1440px+', async () => {
    const user = userEvent.setup();
    const { fetchMock } = createWorkspaceFetch();
    vi.stubGlobal('fetch', fetchMock);

    const origMatchMedia = window.matchMedia;
    let isWide = false;
    window.matchMedia = (query: string) => ({
      matches: query.includes('1440px') ? isWide : false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    });

    try {
      const { container, unmount } = renderWithProviders(<WorkspacePage />);
      await user.click(await screen.findByRole('option', { name: /预览沙箱 CSP 策略/ }));
      await screen.findByRole('heading', { name: '预览沙箱 CSP 策略' });

      const historyBtn = screen.getByRole('button', { name: /版本历史/ });
      const deleteBtn = screen.getByRole('button', { name: '删除' });
      await user.click(historyBtn);

      const drawerPanel = screen.getByRole('dialog', { name: '版本历史' });
      expect(drawerPanel).toHaveAttribute('aria-modal', 'true');
      expect(drawerPanel.className).toContain('fixed');
      expect(container).toHaveAttribute('inert');
      expect(container).toHaveAttribute('aria-hidden', 'true');
      expect(drawerPanel.contains(document.activeElement)).toBe(true);
      expect(screen.queryByRole('button', { name: '删除' })).not.toBeInTheDocument();

      const closeBtn = within(drawerPanel).getByRole('button', { name: '关闭版本历史' });
      closeBtn.focus();
      await user.tab({ shift: true });
      expect(drawerPanel.contains(document.activeElement)).toBe(true);
      expect(document.activeElement).not.toBe(deleteBtn);

      for (let i = 0; i < 6; i += 1) {
        await user.tab();
        expect(drawerPanel.contains(document.activeElement)).toBe(true);
      }

      deleteBtn.focus();
      expect(drawerPanel.contains(document.activeElement)).toBe(true);

      await user.keyboard('{Escape}');
      await waitFor(() => {
        expect(screen.queryByRole('dialog', { name: '版本历史' })).not.toBeInTheDocument();
      });
      expect(container).not.toHaveAttribute('inert');
      expect(container).not.toHaveAttribute('aria-hidden');
      expect(document.activeElement).toBe(historyBtn);
      unmount();

      isWide = true;
      const wideRender = renderWithProviders(<WorkspacePage />);
      await user.click(await screen.findByRole('option', { name: /预览沙箱 CSP 策略/ }));
      await screen.findByRole('heading', { name: '预览沙箱 CSP 策略' });
      await user.click(screen.getByRole('button', { name: /版本历史/ }));
      expect(screen.queryByRole('dialog', { name: '版本历史' })).not.toBeInTheDocument();
      const inlinePanel = screen.getByLabelText('版本历史');
      expect(inlinePanel.className).not.toContain('fixed');
      expect(inlinePanel.className).toContain('w-72');
      expect(wideRender.container).not.toHaveAttribute('inert');
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });

  it('keeps page 1 items and scroll position when page 2 fails with 503 and retries offset=100', async () => {
    const user = userEvent.setup();
    const allItems: MemoryItem[] = Array.from({ length: 101 }, (_, idx) => ({
      ...BASE_MEMORY,
      id: `mem_p2err_${String(idx + 1).padStart(3, '0')}`,
      ref: `M-${idx + 1}`,
      title: `分页条目 #${idx + 1}`,
    }));
    let failOffset100 = true;
    const requestedOffsets: Array<string | null> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/taxonomy') {
        return jsonResponse({
          scopes: [{ scope: 'project:acme-web', active_count: 101, total_count: 101 }],
          categories: [{ category: 'decision', count: 101 }],
          tags: [],
          status_counts: { active: 101, superseded: 0, archived: 0 },
          pinned: [],
        });
      }
      if (url.startsWith('/api/v1/memories?')) {
        const parsed = new URL(url, 'http://localhost');
        const limit = Number(parsed.searchParams.get('limit') ?? '100');
        const offsetParam = parsed.searchParams.get('offset');
        const offset = Number(offsetParam ?? '0');
        requestedOffsets.push(offsetParam);
        if (offset === 100 && failOffset100) {
          return jsonResponse(
            { error: { code: 'service_unavailable', message: '续页暂时不可用' } },
            503,
          );
        }
        return jsonResponse({
          items: allItems.slice(offset, offset + limit),
          total: allItems.length,
        });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderWithProviders(<WorkspacePage />);
    expect(await screen.findByText('分页条目 #1')).toBeInTheDocument();
    expect(screen.getAllByRole('option')).toHaveLength(100);

    const scrollContainer = screen.getByRole('listbox', { name: '记忆条目' }).parentElement!;
    scrollContainer.scrollTop = 420;

    await user.click(screen.getByRole('button', { name: '加载更多' }));
    expect(await screen.findByText('续页暂时不可用')).toBeInTheDocument();
    // Page 1 remains rendered and scroll position stays intact.
    expect(screen.getAllByRole('option')).toHaveLength(100);
    expect(screen.getByText('分页条目 #1')).toBeInTheDocument();
    expect(screen.getByText('分页条目 #100')).toBeInTheDocument();
    expect(scrollContainer.scrollTop).toBe(420);

    failOffset100 = false;
    await user.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText('分页条目 #101')).toBeInTheDocument();
    expect(screen.getAllByRole('option')).toHaveLength(101);
    expect(scrollContainer.scrollTop).toBe(420);
    expect(requestedOffsets).toEqual(['0', '100', '100']);
  });

  it('shows full-pane error when initial page 1 fails and retries offset=0', async () => {
    const user = userEvent.setup();
    let failFirstPage = true;
    const requestedOffsets: Array<string | null> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/taxonomy') {
        return jsonResponse({
          scopes: [],
          categories: [],
          tags: [],
          status_counts: { active: 1, superseded: 0, archived: 0 },
          pinned: [],
        });
      }
      if (url.startsWith('/api/v1/memories?')) {
        const parsed = new URL(url, 'http://localhost');
        requestedOffsets.push(parsed.searchParams.get('offset'));
        if (failFirstPage) {
          return jsonResponse(
            { error: { code: 'service_unavailable', message: '首屏加载失败' } },
            503,
          );
        }
        return jsonResponse({ items: [BASE_MEMORY], total: 1 });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderWithProviders(<WorkspacePage />);
    expect(await screen.findByText('首屏加载失败')).toBeInTheDocument();
    expect(screen.queryAllByRole('option')).toHaveLength(0);

    failFirstPage = false;
    await user.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByRole('option', { name: /预览沙箱 CSP 策略/ })).toBeInTheDocument();
    expect(requestedOffsets).toEqual(['0', '0']);
  });

  it('preserves memory B draft and selection when delayed save of memory A settles', async () => {
    const user = userEvent.setup();
    let memories: MemoryItem[] = [BASE_MEMORY, SECOND_MEMORY];
    let resolvePatchA!: (res: Response) => void;
    let resolvePatchB!: (res: Response) => void;
    let detailRefetchCountA = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url === '/api/v1/taxonomy') {
        return jsonResponse({
          scopes: [{ scope: 'project:acme-web', active_count: 2, total_count: 2 }],
          categories: [{ category: 'decision', count: 2 }],
          tags: [{ tag: 'csp', count: 2 }],
          status_counts: { active: 2, superseded: 0, archived: 0 },
          pinned: [],
        });
      }
      if (url.startsWith('/api/v1/memories?') && method === 'GET') {
        return jsonResponse({ items: memories, total: memories.length });
      }
      const match = url.match(/^\/api\/v1\/memories\/([^/]+)$/);
      if (match && method === 'GET') {
        const id = decodeURIComponent(match[1]!);
        if (id === BASE_MEMORY.id) {
          detailRefetchCountA += 1;
        }
        return jsonResponse({
          memory: memories.find((m) => m.id === id)!,
          revisions: [],
          supersedes: [],
          superseded_by_memory: null,
        });
      }
      if (match && method === 'PATCH') {
        const id = decodeURIComponent(match[1]!);
        const body = JSON.parse(String(init?.body)) as Partial<MemoryItem>;
        if (id === BASE_MEMORY.id) {
          return new Promise<Response>((resolve) => {
            resolvePatchA = (res) => {
              memories = memories.map((m) => (m.id === id ? { ...m, ...body } : m));
              resolve(res);
            };
          });
        }
        return new Promise<Response>((resolve) => {
          resolvePatchB = resolve;
        });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const { client } = renderWithProviders(<WorkspacePage />);
    // Edit memory A and submit with a delayed response.
    await user.click(await screen.findByRole('option', { name: /预览沙箱 CSP 策略/ }));
    await screen.findByRole('heading', { name: '预览沙箱 CSP 策略' });
    await user.click(screen.getByRole('button', { name: '编辑' }));
    const titleInputA = await screen.findByLabelText('标题');
    await user.clear(titleInputA);
    await user.type(titleInputA, 'A 已保存标题');
    await user.click(screen.getByRole('button', { name: '保存修改' }));
    const getCountBeforeSettle = detailRefetchCountA;

    // Immediately switch to memory B, open edit mode, and enter a new draft.
    await user.click(screen.getByRole('option', { name: /已有相似 CSP 规范/ }));
    await screen.findByRole('heading', { name: '已有相似 CSP 规范' });
    await user.click(screen.getByRole('button', { name: '编辑' }));
    const titleInputB = await screen.findByLabelText('标题');
    expect(titleInputB).toBeEnabled();
    expect(screen.getByRole('button', { name: '保存修改' })).toBeEnabled();
    await user.clear(titleInputB);
    await user.type(titleInputB, 'B 正在编辑的草稿');

    // Late success for A must refresh list cache and invalidate A's detail without closing B's editor or jumping back to A.
    resolvePatchA(
      jsonResponse({
        memory: { ...BASE_MEMORY, title: 'A 已保存标题' },
        embedding_status: 'ok',
      }),
    );
    expect(await screen.findByText('已更新记忆')).toBeInTheDocument();
    expect(await screen.findByRole('option', { name: /A 已保存标题/ })).toBeInTheDocument();
    expect(client.getQueryState(['memory', BASE_MEMORY.id])?.isInvalidated).toBe(true);
    expect(detailRefetchCountA).toBe(getCountBeforeSettle);
    expect(screen.getByLabelText('标题')).toHaveValue('B 正在编辑的草稿');
    expect(screen.getByRole('option', { name: /已有相似 CSP 规范/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );

    // Late error for B must not display inside A's newly opened editor.
    await user.click(screen.getByRole('button', { name: '保存修改' }));
    await user.click(screen.getByRole('option', { name: /A 已保存标题/ }));
    await screen.findByRole('heading', { name: 'A 已保存标题' });
    await user.click(screen.getByRole('button', { name: '编辑' }));
    const titleInputA2 = await screen.findByLabelText('标题');
    await user.clear(titleInputA2);
    await user.type(titleInputA2, 'A 第二轮草稿');

    resolvePatchB(
      jsonResponse({ error: { code: 'internal_error', message: 'B 保存冲突' } }, 500),
    );
    expect(await screen.findByText('B 保存冲突')).toBeInTheDocument();
    expect(screen.getByLabelText('标题')).toHaveValue('A 第二轮草稿');
    expect(document.querySelector('#memory-editor-form [role="alert"]')).toBeNull();
  });

  it('applies coarse-pointer 44px touch target classes and clear spacing to search controls', async () => {
    const user = userEvent.setup();
    const { fetchMock } = createWorkspaceFetch();
    vi.stubGlobal('fetch', fetchMock);

    renderWithProviders(<WorkspacePage />);
    const input = await screen.findByLabelText('关键词筛选记忆');
    expect(input.className).toContain('mv-touch-target');
    expect(input.className).toContain('mv-search-input-with-clear');

    await user.type(input, 'CSP');
    const clearBtn = screen.getByRole('button', { name: '清空搜索' });
    expect(clearBtn.className).toContain('mv-touch-target');
    expect(clearBtn.className).toContain('mv-search-clear-btn');

    await user.click(clearBtn);
    expect(input).toHaveValue('');
    expect(screen.queryByRole('button', { name: '清空搜索' })).not.toBeInTheDocument();
  });

  it('locks writable fields while a delayed PATCH is in flight and unlocks on failure', async () => {
    const user = userEvent.setup();
    let memories: MemoryItem[] = [BASE_MEMORY];
    let resolvePatch!: (res: Response) => void;
    let shouldFail = false;
    const patchBodies: Array<Record<string, unknown>> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url === '/api/v1/taxonomy') {
        return jsonResponse({
          scopes: [{ scope: 'project:acme-web', active_count: 1, total_count: 1 }],
          categories: [{ category: 'decision', count: 1 }],
          tags: [
            { tag: 'csp', count: 1 },
            { tag: 'security', count: 1 },
            { tag: 'nonce', count: 3 },
          ],
          status_counts: { active: 1, superseded: 0, archived: 0 },
          pinned: [],
        });
      }
      if (url.startsWith('/api/v1/memories?') && method === 'GET') {
        return jsonResponse({ items: memories, total: memories.length });
      }
      const match = url.match(/^\/api\/v1\/memories\/([^/]+)$/);
      if (match && method === 'GET') {
        return jsonResponse({
          memory: memories[0]!,
          revisions: [],
          supersedes: [],
          superseded_by_memory: null,
        });
      }
      if (match && method === 'PATCH') {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        patchBodies.push(body);
        return new Promise<Response>((resolve) => {
          resolvePatch = (res) => {
            if (!shouldFail) {
              memories = [{ ...memories[0]!, ...body }];
            }
            resolve(res);
          };
        });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderWithProviders(<WorkspacePage />);
    await user.click(await screen.findByRole('option', { name: /预览沙箱 CSP 策略/ }));
    await screen.findByRole('heading', { name: '预览沙箱 CSP 策略' });
    await user.click(screen.getByRole('button', { name: '编辑' }));

    const titleInput = await screen.findByLabelText('标题');
    const contentInput = screen.getByLabelText('正文 (Markdown)');
    const scopeSelect = screen.getByLabelText('空间 (scope)');
    const categorySelect = screen.getByLabelText('类别 (category)');
    const tagsInput = screen.getByLabelText('标签');
    const removeTagBtn = screen.getByRole('button', { name: '移除标签 csp' });
    const suggestTagBtn = screen.getByRole('button', { name: '+nonce' });
    const pinSwitch = screen.getByRole('switch');
    const changeNoteInput = screen.getByLabelText('变更备注（可选）');
    const cancelBtn = screen.getByRole('button', { name: '取消' });

    await user.clear(titleInput);
    await user.type(titleInput, '提交快照标题');
    shouldFail = true;
    await user.click(screen.getByRole('button', { name: '保存修改' }));

    // Every writable field in this submitting editor instance is locked.
    expect(titleInput).toBeDisabled();
    expect(contentInput).toBeDisabled();
    expect(scopeSelect).toBeDisabled();
    expect(categorySelect).toBeDisabled();
    expect(tagsInput).toBeDisabled();
    expect(removeTagBtn).toBeDisabled();
    expect(removeTagBtn.className).toContain('mv-touch-target');
    expect(suggestTagBtn).toBeDisabled();
    expect(suggestTagBtn.className).toContain('mv-touch-target');
    expect(titleInput.className).toContain('mv-touch-target');
    expect(tagsInput.className).toContain('mv-touch-target');
    expect(changeNoteInput.className).toContain('mv-touch-target');
    expect(pinSwitch).toBeDisabled();
    expect(changeNoteInput).toBeDisabled();
    expect(cancelBtn).toBeDisabled();

    // Typing while the delayed PATCH is pending cannot alter or silently lose input.
    await user.type(titleInput, '等待期间补写');
    expect(titleInput).toHaveValue('提交快照标题');

    // On failure, fields unlock with the draft intact so the user can edit and retry.
    resolvePatch(jsonResponse({ error: { code: 'internal_error', message: '暂存失败' } }, 500));
    expect(await screen.findByText('暂存失败')).toBeInTheDocument();
    expect(titleInput).toBeEnabled();
    expect(contentInput).toBeEnabled();
    expect(titleInput).toHaveValue('提交快照标题');

    // On success, the saved payload matches the locked snapshot with no dropped input.
    shouldFail = false;
    await user.type(titleInput, '终版');
    await user.click(screen.getByRole('button', { name: '保存修改' }));
    expect(titleInput).toBeDisabled();
    await user.type(titleInput, '不会丢失');
    expect(titleInput).toHaveValue('提交快照标题终版');

    resolvePatch(
      jsonResponse({
        memory: { ...BASE_MEMORY, title: '提交快照标题终版' },
        embedding_status: 'ok',
      }),
    );
    expect(await screen.findByText('已更新记忆')).toBeInTheDocument();
    expect(patchBodies).toEqual([
      { title: '提交快照标题' },
      { title: '提交快照标题终版' },
    ]);
  });

  it('isolates focus inside mobile filter drawer, closes on Escape, and restores focus to trigger', async () => {
    const user = userEvent.setup();
    const { fetchMock } = createWorkspaceFetch();
    vi.stubGlobal('fetch', fetchMock);

    const { container } = renderWithProviders(<WorkspacePage />);
    expect(await screen.findByText('记忆清单')).toBeInTheDocument();

    const trigger = screen.getByRole('button', { name: '打开筛选' });
    trigger.focus();
    await user.keyboard('{Enter}');

    const drawer = await screen.findByRole('dialog', { name: '筛选' });
    expect(container).toHaveAttribute('inert');
    expect(container).toHaveAttribute('aria-hidden', 'true');

    for (let i = 0; i < 12; i += 1) {
      await user.tab();
      expect(drawer.contains(document.activeElement)).toBe(true);
    }

    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '筛选' })).not.toBeInTheDocument();
    });
    expect(container).not.toHaveAttribute('inert');
    expect(trigger).toHaveFocus();
  });

  it('renders offline paused detail state with mobile back button and resumes online', async () => {
    const user = userEvent.setup();
    const { fetchMock } = createWorkspaceFetch();
    vi.stubGlobal('fetch', fetchMock);

    try {
      renderWithProviders(<WorkspacePage />);
      const option = await screen.findByRole('option', { name: /预览沙箱 CSP 策略/ });

      await act(async () => {
        onlineManager.setOnline(false);
      });

      await user.click(option);
      expect(await screen.findByText('当前处于离线状态')).toBeInTheDocument();
      const backBtn = screen.getByRole('button', { name: '返回列表' });
      expect(backBtn).toBeInTheDocument();

      await user.click(backBtn);
      await user.click(option);
      expect(await screen.findByText('当前处于离线状态')).toBeInTheDocument();

      await act(async () => {
        onlineManager.setOnline(true);
      });
      expect(await screen.findByRole('heading', { name: '预览沙箱 CSP 策略' })).toBeInTheDocument();
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it('wraps toolbar metadata and shrinks a 63-char space slug while keeping accessible full name', () => {
    const longSlug = 'a'.repeat(63);
    const longScope = `project:${longSlug}`;
    renderWithProviders(
      <MemoryDetailPane
        detail={{
          memory: { ...BASE_MEMORY, scope: longScope },
          revisions: [],
          supersedes: [],
          superseded_by_memory: null,
        }}
        isLoading={false}
        isError={false}
        onRetry={vi.fn()}
        onBackMobile={vi.fn()}
        onEdit={vi.fn()}
        onTogglePin={vi.fn()}
        isTogglingPin={false}
        onRollback={vi.fn()}
        isRollingBack={false}
        onArchive={vi.fn()}
        isArchiving={false}
        onRestore={vi.fn()}
        isRestoring={false}
        onDelete={vi.fn()}
        isDeleting={false}
        onSelectTag={vi.fn()}
        onNavigateMemory={vi.fn()}
      />,
    );

    const accessibleScope = screen.getByText(`空间：${longScope}`);
    const badge = accessibleScope.parentElement!;
    expect(badge).toHaveAttribute('title', longScope);
    expect(badge.className).toContain('shrink');
    expect(badge.className).not.toContain('shrink-0');
    expect(badge.className).toContain('max-w-full');
    expect(badge.className).toContain('overflow-hidden');
    expect(badge.parentElement!.className).toContain('flex-wrap');
    expect(badge.parentElement!.className).toContain('max-w-full');
    expect(within(badge).getByText(longSlug)).toBeInTheDocument();
  });

  it('renders short ref badges on supersession lineage links', () => {
    renderWithProviders(
      <MemoryDetailPane
        detail={{
          memory: SECOND_MEMORY,
          revisions: [],
          supersedes: [
            {
              id: BASE_MEMORY.id,
              ref: 'M-1',
              title: '旧版 CSP 规则',
              status: 'superseded',
              updated_at: BASE_MEMORY.updated_at,
            },
          ],
          superseded_by_memory: {
            id: 'mem_newer003',
            ref: 'M-3',
            title: '新版 CSP 规则',
            status: 'active',
            updated_at: BASE_MEMORY.updated_at,
          },
        }}
        isLoading={false}
        isError={false}
        onRetry={vi.fn()}
        onEdit={vi.fn()}
        onTogglePin={vi.fn()}
        isTogglingPin={false}
        onRollback={vi.fn()}
        isRollingBack={false}
        onArchive={vi.fn()}
        isArchiving={false}
        onRestore={vi.fn()}
        isRestoring={false}
        onDelete={vi.fn()}
        isDeleting={false}
        onSelectTag={vi.fn()}
        onNavigateMemory={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: /M-1.*旧版 CSP 规则/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /M-3.*新版 CSP 规则/ })).toBeInTheDocument();
  });

  it('exports backup JSON from sidebar and triggers browser download', async () => {
    const user = userEvent.setup();
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const createObjectURLMock = vi.fn(() => 'blob:memvault-test');
    const revokeObjectURLMock = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { value: createObjectURLMock, configurable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: revokeObjectURLMock, configurable: true });
    let clickedDownload = '';
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function (this: HTMLAnchorElement) {
        clickedDownload = this.download;
      });
    const { fetchMock } = createWorkspaceFetch();
    const wrappedFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/memories/export') {
        return jsonResponse({
          schema_version: 1,
          exported_at: '2026-12-29T00:00:00Z',
          items: [
            {
              ref: 'M-1',
              scope: BASE_MEMORY.scope,
              category: BASE_MEMORY.category,
              title: BASE_MEMORY.title,
              content: BASE_MEMORY.content,
              tags: BASE_MEMORY.tags,
              pinned: false,
              status: 'active',
              revisions: [],
            },
          ],
        });
      }
      return fetchMock(input, init);
    });
    vi.stubGlobal('fetch', wrappedFetch);

    try {
      renderWithProviders(<WorkspacePage />);
      await screen.findByRole('option', { name: /预览沙箱 CSP 策略/ });
      await user.click(screen.getByRole('button', { name: '导出备份' }));

      expect(await screen.findByText('已导出 1 条记忆备份')).toBeInTheDocument();
      expect(createObjectURLMock).toHaveBeenCalledTimes(1);
      expect(revokeObjectURLMock).toHaveBeenCalledWith('blob:memvault-test');
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(clickedDownload).toMatch(/^memvault-backup-\d{8}\.json$/);
    } finally {
      clickSpy.mockRestore();
      Object.defineProperty(URL, 'createObjectURL', { value: origCreateObjectURL, configurable: true });
      Object.defineProperty(URL, 'revokeObjectURL', { value: origRevokeObjectURL, configurable: true });
    }
  });

  it('imports backup JSON via modal with conflict mode selection and validation', async () => {
    const user = userEvent.setup();
    const importBodies: Array<Record<string, unknown>> = [];
    const { fetchMock } = createWorkspaceFetch();
    const wrappedFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/memories/import' && init?.method === 'POST') {
        importBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return jsonResponse({
          imported: 1,
          updated: 1,
          skipped: 0,
          deferred_embeddings: 0,
        });
      }
      return fetchMock(input, init);
    });
    vi.stubGlobal('fetch', wrappedFetch);

    renderWithProviders(<WorkspacePage />);
    await screen.findByRole('option', { name: /预览沙箱 CSP 策略/ });

    await user.click(screen.getByRole('button', { name: '导入备份' }));
    const dialog = await screen.findByRole('dialog', { name: '导入记忆备份' });
    const fileInput = within(dialog).getByLabelText('备份文件 (.json)');
    const submitBtn = within(dialog).getByRole('button', { name: '开始导入' });
    expect(submitBtn).toBeDisabled();

    // Invalid JSON shows inline error and keeps submit disabled.
    const badFile = new File(['{not json'], 'bad.json', { type: 'application/json' });
    await user.upload(fileInput, badFile);
    expect(await within(dialog).findByText('文件不是合法的 JSON 格式')).toBeInTheDocument();
    expect(submitBtn).toBeDisabled();

    // Valid backup file enables submit and allows switching conflict strategy.
    const validPayload = {
      schema_version: 1,
      exported_at: '2026-12-29T00:00:00Z',
      items: [
        {
          scope: 'global',
          category: 'fact',
          title: '导入测试条目',
          content: '测试正文',
          tags: ['backup'],
          pinned: false,
          status: 'active',
        },
      ],
    };
    const goodFile = new File([JSON.stringify(validPayload)], 'backup.json', {
      type: 'application/json',
    });
    await user.upload(fileInput, goodFile);
    expect(await within(dialog).findByText('已解析 backup.json，共 1 条记忆。')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('radio', { name: '覆盖更新同名条目' }));
    await user.click(submitBtn);

    expect(
      await screen.findByText('导入完成：新增 1 条，覆盖 1 条，跳过 0 条'),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '导入记忆备份' })).not.toBeInTheDocument();
    });
    expect(importBodies).toEqual([{ backup: validPayload, conflict_mode: 'overwrite' }]);
  });

  it('ignores stale async file reads when switching files or closing the import modal', async () => {
    const user = userEvent.setup();
    const importBodies: Array<Record<string, unknown>> = [];
    const { fetchMock } = createWorkspaceFetch();
    const wrappedFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/memories/import' && init?.method === 'POST') {
        importBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return jsonResponse({
          imported: 1,
          updated: 0,
          skipped: 0,
          deferred_embeddings: 0,
        });
      }
      return fetchMock(input, init);
    });
    vi.stubGlobal('fetch', wrappedFetch);

    const makeDeferredFile = (name: string) => {
      let resolve!: (value: string) => void;
      const promise = new Promise<string>((res) => {
        resolve = res;
      });
      const file = new File(['{}'], name, { type: 'application/json' });
      Object.defineProperty(file, 'text', { value: () => promise });
      return { file, resolve };
    };

    const payloadA = {
      schema_version: 1,
      exported_at: '2026-12-29T00:00:00Z',
      items: [
        {
          scope: 'global',
          category: 'fact',
          title: '来自 A',
          content: 'old selection',
          tags: [],
          pinned: false,
          status: 'active',
        },
      ],
    };
    const payloadB = {
      schema_version: 1,
      exported_at: '2026-12-29T00:00:00Z',
      items: [
        {
          scope: 'global',
          category: 'fact',
          title: '来自 B',
          content: 'latest selection',
          tags: [],
          pinned: false,
          status: 'active',
        },
      ],
    };

    renderWithProviders(<WorkspacePage />);
    await screen.findByRole('option', { name: /预览沙箱 CSP 策略/ });

    // Switching files while the first read is still pending keeps only the latest selection.
    await user.click(screen.getByRole('button', { name: '导入备份' }));
    const dialog = await screen.findByRole('dialog', { name: '导入记忆备份' });
    const fileInput = within(dialog).getByLabelText('备份文件 (.json)');
    const submitBtn = within(dialog).getByRole('button', { name: '开始导入' });

    const deferredA = makeDeferredFile('old-a.json');
    const deferredB = makeDeferredFile('new-b.json');
    await user.upload(fileInput, deferredA.file);
    await user.upload(fileInput, deferredB.file);
    await act(async () => {
      deferredB.resolve(JSON.stringify(payloadB));
    });
    expect(await within(dialog).findByText('已解析 new-b.json，共 1 条记忆。')).toBeInTheDocument();

    await act(async () => {
      deferredA.resolve(JSON.stringify(payloadA));
    });
    expect(within(dialog).getByText('已解析 new-b.json，共 1 条记忆。')).toBeInTheDocument();
    await user.click(submitBtn);
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '导入记忆备份' })).not.toBeInTheDocument();
    });
    expect(importBodies).toEqual([{ backup: payloadB, conflict_mode: 'skip' }]);

    // Closing and reopening the modal invalidates any still-pending read.
    await user.click(screen.getByRole('button', { name: '导入备份' }));
    const dialog2 = await screen.findByRole('dialog', { name: '导入记忆备份' });
    const fileInput2 = within(dialog2).getByLabelText('备份文件 (.json)');
    const deferredStale = makeDeferredFile('stale.json');
    await user.upload(fileInput2, deferredStale.file);
    await user.click(within(dialog2).getByRole('button', { name: '取消' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '导入记忆备份' })).not.toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: '导入备份' }));
    const dialog3 = await screen.findByRole('dialog', { name: '导入记忆备份' });
    const submitBtn3 = within(dialog3).getByRole('button', { name: '开始导入' });
    await act(async () => {
      deferredStale.resolve(JSON.stringify(payloadA));
    });
    expect(submitBtn3).toBeDisabled();
    expect(within(dialog3).queryByText(/stale\.json/)).not.toBeInTheDocument();
  });

  it('shows deferred embedding banner only when count > 0 and triggers one-click reembed', async () => {
    const user = userEvent.setup();
    let deferredCount = 2;
    let reembedConfigured = false;
    let reembedCalls = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/taxonomy') {
        return jsonResponse({
          scopes: [{ scope: 'project:acme-web', active_count: 2, total_count: 2 }],
          categories: [{ category: 'decision', count: 2 }],
          tags: [{ tag: 'csp', count: 2 }],
          status_counts: { active: 2, superseded: 0, archived: 0 },
          pinned: [],
          deferred_embedding_count: deferredCount,
        });
      }
      if (url.startsWith('/api/v1/memories?')) {
        return jsonResponse({ items: [BASE_MEMORY, SECOND_MEMORY], total: 2 });
      }
      if (url === '/api/v1/memories/reembed' && init?.method === 'POST') {
        reembedCalls += 1;
        if (!reembedConfigured) {
          return jsonResponse({
            configured: false,
            processed: 0,
            succeeded: 0,
            failed: 0,
            remaining: deferredCount,
          });
        }
        deferredCount = 0;
        return jsonResponse({
          configured: true,
          processed: 2,
          succeeded: 2,
          failed: 0,
          remaining: 0,
        });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderWithProviders(<WorkspacePage />);
    expect(await screen.findByText('2 条活跃记忆待向量化')).toBeInTheDocument();

    // Unconfigured embedding warns the user and keeps the banner visible.
    await user.click(screen.getByRole('button', { name: '补算向量' }));
    expect(await screen.findByText('未配置 Embedding 服务，无法补算向量')).toBeInTheDocument();
    expect(screen.getByText('2 条活跃记忆待向量化')).toBeInTheDocument();

    // Configured embedding backfills and hides the banner after taxonomy refresh.
    reembedConfigured = true;
    await user.click(screen.getByRole('button', { name: '补算向量' }));
    expect(await screen.findByText('补算完成：已更新 2 条记忆向量')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByText(/条活跃记忆待向量化/)).not.toBeInTheDocument();
    });
    expect(reembedCalls).toBe(2);
  });

  it('narrows sidebar tags by active scope, shows removable filter chips, and clears conflicting filters on detail tag click', async () => {
    expect(normalizeTag('  #  Foo   Bar  ')).toBe('foo-bar');

    const user = userEvent.setup();
    const allMemories = [
      {
        id: 'mem_global1',
        ref: 'M-1',
        scope: 'global',
        category: 'decision',
        title: 'Global decision note',
        content: 'Global body',
        tags: ['global-only'],
        pinned: false,
        status: 'active',
        superseded_by: null,
        archive_reason: null,
        has_embedding: true,
        embedding_model: 'Qwen3-Embedding-0.6B',
        created_at: '2026-12-30T00:00:00Z',
        updated_at: '2026-12-30T00:00:00Z',
      },
      {
        id: 'mem_proj1',
        ref: 'M-2',
        scope: 'project:acme-web',
        category: 'pitfall',
        title: 'Project pitfall note',
        content: 'Project body',
        tags: ['proj-only'],
        pinned: false,
        status: 'active',
        superseded_by: null,
        archive_reason: null,
        has_embedding: true,
        embedding_model: 'Qwen3-Embedding-0.6B',
        created_at: '2026-12-30T00:05:00Z',
        updated_at: '2026-12-30T00:05:00Z',
      },
    ];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      const parsed = new URL(url, 'http://127.0.0.1:8200');
      if (parsed.pathname === '/api/v1/taxonomy') {
        const scope = parsed.searchParams.get('scope');
        const category = parsed.searchParams.get('category');
        const matched = allMemories.filter(
          (m) => (!scope || m.scope === scope) && (!category || m.category === category),
        );
        const tagMap = new Map<string, number>();
        const catMap = new Map<string, number>();
        for (const m of matched) {
          catMap.set(m.category, (catMap.get(m.category) ?? 0) + 1);
          for (const t of m.tags) {
            tagMap.set(t, (tagMap.get(t) ?? 0) + 1);
          }
        }
        const scopeFilteredCount = (scopeName: string) =>
          allMemories.filter(
            (m) => m.scope === scopeName && (!category || m.category === category),
          ).length;
        return jsonResponse({
          scopes: [
            {
              scope: 'global',
              active_count: 1,
              total_count: 1,
              filtered_count: scopeFilteredCount('global'),
            },
            {
              scope: 'project:acme-web',
              active_count: 1,
              total_count: 1,
              filtered_count: scopeFilteredCount('project:acme-web'),
            },
          ],
          categories: Array.from(catMap.entries()).map(([c, count]) => ({ category: c, count })),
          tags: Array.from(tagMap.entries()).map(([tag, count]) => ({ tag, count })),
          status_counts: { active: 2, superseded: 0, archived: 0 },
          pinned: [],
          deferred_embedding_count: 0,
        });
      }
      if (parsed.pathname === '/api/v1/memories') {
        const scope = parsed.searchParams.get('scope');
        const category = parsed.searchParams.get('category');
        const tag = parsed.searchParams.get('tag');
        const q = parsed.searchParams.get('q');
        const items = allMemories.filter(
          (m) =>
            (!scope || m.scope === scope) &&
            (!category || m.category === category) &&
            (!tag || m.tags.includes(tag)) &&
            (!q || m.title.toLowerCase().includes(q.toLowerCase())),
        );
        return jsonResponse({ items, total: items.length });
      }
      if (parsed.pathname.startsWith('/api/v1/memories/')) {
        const id = parsed.pathname.split('/').pop();
        const mem = allMemories.find((m) => m.id === id);
        if (mem) {
          return jsonResponse({
            memory: mem,
            revisions: [],
            supersedes: [],
            superseded_by_memory: null,
          });
        }
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderWithProviders(<WorkspacePage />);
    expect(await screen.findByText('Global decision note')).toBeInTheDocument();
    expect(screen.getByText('Project pitfall note')).toBeInTheDocument();

    // Clicking category "decision" updates scope counts (including "全部空间") via filtered_count.
    const sidebar = screen.getByLabelText('记忆分类与筛选');
    await user.click(within(sidebar).getByRole('button', { name: /decision/ }));
    await waitFor(() => {
      expect(within(sidebar).getByRole('button', { name: /全部空间/ })).toHaveTextContent('1');
      expect(within(sidebar).getByRole('button', { name: /acme-web/ })).toHaveTextContent('0');
    });
    await user.click(within(sidebar).getByRole('button', { name: /decision/ }));

    // Selecting a project scope narrows sidebar tags so unrelated global tags disappear,
    // and displays a removable filter chip in the list header.
    await user.click(screen.getByRole('button', { name: /acme-web/ }));
    await waitFor(() => {
      expect(screen.queryByText('#global-only')).not.toBeInTheDocument();
    });
    expect(within(sidebar).getByRole('button', { name: /#proj-only/ })).toBeInTheDocument();
    expect(screen.getByLabelText('当前筛选条件')).toHaveTextContent('空间: acme-web');

    // Clicking the scoped tag keeps the matching memory visible and adds a tag chip.
    await user.click(within(sidebar).getByRole('button', { name: /#proj-only/ }));
    expect(await screen.findByText('Project pitfall note')).toBeInTheDocument();
    expect(screen.getByLabelText('当前筛选条件')).toHaveTextContent('#proj-only');

    // Switching back to global clears the stale project tag so global memories show up.
    await user.click(within(sidebar).getByRole('button', { name: /全局通用/ }));
    expect(await screen.findByText('Global decision note')).toBeInTheDocument();
    expect(screen.queryByText('没有匹配的记忆')).not.toBeInTheDocument();

    // Open global memory detail, type an unrelated search, then click its #global-only tag:
    // detail tag click resets stale scope/search and keeps the memory visible.
    await user.click(screen.getByText('Global decision note'));
    const detailArticle = await screen.findByRole('article');
    await user.type(screen.getByLabelText('关键词筛选记忆'), 'unmatched-search');
    await user.click(within(detailArticle).getByRole('button', { name: '#global-only' }));

    await waitFor(() => {
      expect(screen.getByLabelText('关键词筛选记忆')).toHaveValue('');
      expect(
        within(screen.getByRole('listbox', { name: '记忆条目' })).getByText('Global decision note'),
      ).toBeInTheDocument();
    });

    // Removing the tag chip restores all memories.
    await user.click(screen.getByRole('button', { name: '移除筛选 #global-only' }));
    expect(await screen.findByText('Project pitfall note')).toBeInTheDocument();
  });
});
