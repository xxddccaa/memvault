import { onlineManager } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import type { TokenItem, TokensListResponse } from '../api/types';
import { AUTH_ME_QUERY_KEY, AUTH_SESSION_EVENT_KEY } from '../hooks/useAuth';
import { RecallPlaygroundPage } from '../pages/RecallPlaygroundPage';
import { TokensPage } from '../pages/TokensPage';
import { ActivityPage } from '../pages/ActivityPage';
import {
  createTestQueryClient,
  installClipboardMock,
  jsonResponse,
  renderWithProviders,
} from './helpers';

describe('RecallPlaygroundPage', () => {
  it('renders 3-way RRF scores, MCP inclusion badge, and collapsible payload preview', async () => {
    const user = userEvent.setup();
    const onOpenMemory = vi.fn();
    const writeText = installClipboardMock();

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/taxonomy') {
        return jsonResponse({
          scopes: [
            { scope: 'global', active_count: 1, total_count: 1 },
            { scope: 'project:acme-web', active_count: 2, total_count: 2 },
          ],
          categories: [{ category: 'decision', count: 2 }],
          tags: [{ tag: 'csp', count: 2 }],
          status_counts: { active: 3, superseded: 0, archived: 0 },
          pinned: [],
        });
      }
      if (url === '/api/v1/recall/debug' && init?.method === 'POST') {
        return jsonResponse({
          embedding_used: true,
          latency_ms: 24,
          results: [
            {
              rank: 1,
              memory: {
                id: 'mem_recall0001',
                ref: 'M-7',
                scope: 'project:acme-web',
                category: 'decision',
                title: 'Acme Web CSP 沙箱边界',
                content: '完整内容',
                tags: ['csp'],
                pinned: true,
                status: 'active',
                superseded_by: null,
                archive_reason: null,
                has_embedding: true,
                embedding_model: 'Qwen3-Embedding-0.6B',
                created_at: '2026-12-28T00:00:00Z',
                updated_at: '2026-12-29T00:00:00Z',
              },
              content_included_in_mcp: true,
              scores: {
                final_score: 0.0412,
                semantic_score: 0.87,
                semantic_rank: 1,
                keyword_score: 0.64,
                keyword_rank: 1,
                tag_overlap: 1.0,
                scope_bonus: 0.15,
                recency_score: 0.99,
                pinned_bonus: 0.05,
              },
            },
          ],
          mcp_preview_payload: {
            total_returned: 1,
            embedding_used: true,
            items: [{ id: 'mem_recall0001', ref: 'M-7' }],
          },
        });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderWithProviders(<RecallPlaygroundPage onOpenMemory={onOpenMemory} />);

    await user.type(screen.getByLabelText('召回查询词'), 'Acme Web CSP');
    await user.click(screen.getByRole('button', { name: '执行召回' }));

    expect(await screen.findByText('0.0412')).toBeInTheDocument();
    expect(screen.getByText('M-7')).toHaveAttribute('title', 'mem_recall0001');
    expect(screen.getByText('0.870')).toBeInTheDocument();
    expect(screen.getByText('0.640')).toBeInTheDocument();
    expect(screen.getByText('1.000')).toBeInTheDocument();
    expect(screen.getByText('scope_bonus: +0.15')).toBeInTheDocument();
    expect(screen.getByText('pinned_bonus: +0.05')).toBeInTheDocument();
    expect(screen.getByText('recency_score: 0.99')).toBeInTheDocument();
    expect(screen.getByText('首屏吐出正文')).toBeInTheDocument();

    // Open collapsible payload and copy
    await user.click(screen.getByRole('button', { name: 'MCP 实际返回 Payload 预览' }));
    expect(screen.getByText(/"total_returned": 1/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '复制 JSON' }));
    expect(writeText).toHaveBeenCalledTimes(1);

    // Clicking title jumps back to Workspace
    await user.click(screen.getByRole('button', { name: 'Acme Web CSP 沙箱边界' }));
    expect(onOpenMemory).toHaveBeenCalledWith('mem_recall0001');
  });

  it('clamps full_content_limit when limit drops below default and renders payload preview on 0 hits', async () => {
    const user = userEvent.setup();
    const writeText = installClipboardMock();
    const recallBodies: Array<Record<string, unknown>> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/taxonomy') {
        return jsonResponse({
          scopes: [],
          categories: [],
          tags: [],
          status_counts: { active: 0, superseded: 0, archived: 0 },
          pinned: [],
        });
      }
      if (url === '/api/v1/recall/debug' && init?.method === 'POST') {
        recallBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return jsonResponse({
          embedding_used: false,
          latency_ms: 9,
          results: [],
          mcp_preview_payload: {
            total_returned: 0,
            embedding_used: false,
            items: [],
          },
        });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderWithProviders(<RecallPlaygroundPage onOpenMemory={vi.fn()} />);

    const limitInput = screen.getByLabelText('返回上限 (limit)') as HTMLInputElement;
    const fullLimitInput = screen.getByLabelText('首屏吐出正文数') as HTMLInputElement;
    expect(fullLimitInput).toHaveValue(3);

    fireEvent.change(limitInput, { target: { value: '2' } });
    expect(fullLimitInput).toHaveValue(2);
    expect(fullLimitInput.validity.valid).toBe(true);

    await user.click(screen.getByRole('button', { name: '执行召回' }));

    expect(await screen.findByText('未命中任何记忆')).toBeInTheDocument();
    expect(recallBodies).toHaveLength(1);
    expect(recallBodies[0]).toMatchObject({ limit: 2, full_content_limit: 2 });

    await user.click(screen.getByRole('button', { name: 'MCP 实际返回 Payload 预览' }));
    expect(screen.getByText(/"total_returned": 0/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '复制 JSON' }));
    expect(writeText).toHaveBeenCalledWith(
      JSON.stringify({ total_returned: 0, embedding_used: false, items: [] }, null, 2),
    );
  });
});

describe('TokensPage', () => {
  it('supports expiry presets/custom days, auto-fills configs without a one-time modal, reveals on demand, handles legacy/expired rows, and clears on revoke', async () => {
    const user = userEvent.setup();
    const writeText = installClipboardMock();
    const createdPayloads: Array<{ name: string; expires_in_days?: number | null }> = [];
    const secretMap: Record<string, string> = {
      tok_existing01: 'mv_12345678_EXISTING_REVEALED_VALUE',
      tok_expired01: 'mv_exp00001_EXPIRED_REVEALED_VALUE',
    };
    let tokens: TokenItem[] = [
      {
        id: 'tok_existing01',
        name: 'desktop-cursor',
        token_prefix: 'mv_12345678',
        call_count: 42,
        last_used_at: '2026-12-29T01:00:00Z',
        expires_at: null,
        is_expired: false,
        can_copy: true,
        revoked_at: null,
        created_at: '2026-12-20T01:00:00Z',
      },
      {
        id: 'tok_expired01',
        name: 'old-laptop',
        token_prefix: 'mv_exp00001',
        call_count: 5,
        last_used_at: '2026-12-01T01:00:00Z',
        expires_at: '2026-12-20T01:00:00Z',
        is_expired: true,
        can_copy: true,
        revoked_at: null,
        created_at: '2026-11-20T01:00:00Z',
      },
      {
        id: 'tok_legacy01',
        name: 'legacy-cli',
        token_prefix: 'mv_leg00001',
        call_count: 9,
        last_used_at: '2026-12-10T01:00:00Z',
        expires_at: null,
        is_expired: false,
        can_copy: false,
        revoked_at: null,
        created_at: '2026-11-01T01:00:00Z',
      },
    ];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url === '/api/v1/tokens' && method === 'GET') {
        return jsonResponse({ items: tokens });
      }
      if (url === '/api/v1/tokens' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as {
          name: string;
          expires_in_days?: number | null;
        };
        createdPayloads.push(body);
        const created: TokenItem = {
          id: 'tok_new0000001',
          name: body.name,
          token_prefix: 'mv_a1b2c3d4',
          call_count: 0,
          last_used_at: null,
          expires_at:
            body.expires_in_days === null || body.expires_in_days === undefined
              ? null
              : '2027-06-27T01:30:00Z',
          is_expired: false,
          can_copy: true,
          revoked_at: null,
          created_at: '2026-12-29T01:30:00Z',
        };
        secretMap[created.id] = 'mv_a1b2c3d4_CREATED_PERSISTENT_VALUE';
        tokens = [created, ...tokens];
        return jsonResponse(
          {
            token: created,
            plaintext_token: secretMap[created.id],
          },
          201,
        );
      }
      const revealMatch = /^\/api\/v1\/tokens\/([^/]+)\/reveal$/.exec(url);
      if (revealMatch && method === 'GET') {
        const id = decodeURIComponent(revealMatch[1]!);
        const plaintext = secretMap[id];
        if (!plaintext) {
          return jsonResponse(
            { error: { code: 'token_not_copyable', message: 'Token cannot be copied' } },
            409,
          );
        }
        return jsonResponse({ id, plaintext_token: plaintext });
      }
      const deleteMatch = /^\/api\/v1\/tokens\/([^/]+)$/.exec(url);
      if (deleteMatch && method === 'DELETE') {
        const id = decodeURIComponent(deleteMatch[1]!);
        tokens = tokens.map((t) =>
          t.id === id
            ? { ...t, can_copy: false, revoked_at: '2026-12-29T02:00:00Z' }
            : t,
        );
        delete secretMap[id];
        return jsonResponse({ token: tokens.find((t) => t.id === id)! });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = createTestQueryClient();
    const serializeCaches = () =>
      JSON.stringify({
        mutations: client.getMutationCache().getAll().map((m) => m.state),
        queries: client.getQueryCache().getAll().map((q) => q.state),
      });

    renderWithProviders(<TokensPage publicUrl="https://vault.example.com/" />, client);

    expect(await screen.findByText('desktop-cursor')).toBeInTheDocument();

    // Expiry column and status badges render accurately.
    const existingRow = screen.getByText('desktop-cursor').closest('tr')!;
    expect(within(existingRow).getByText('永不过期')).toBeInTheDocument();
    expect(within(existingRow).getByText('可用')).toBeInTheDocument();

    const expiredRow = screen.getByText('old-laptop').closest('tr')!;
    expect(within(expiredRow).getByText('已过期')).toBeInTheDocument();

    // Legacy token without ciphertext disables copy/fill with clear hint, while revoke stays enabled.
    const legacyRow = screen.getByText('legacy-cli').closest('tr')!;
    expect(within(legacyRow).getByText('旧版不可复制')).toBeInTheDocument();
    expect(within(legacyRow).getByRole('button', { name: '复制' })).toBeDisabled();
    expect(within(legacyRow).getByRole('button', { name: '填入配置' })).toBeDisabled();
    expect(within(legacyRow).getByRole('button', { name: '吊销' })).toBeEnabled();

    // Custom expiry validation blocks out-of-range days without calling POST.
    await user.type(screen.getByLabelText('Token 设备备注名'), 'laptop-cli');
    await user.selectOptions(screen.getByLabelText('Token 有效期'), 'custom');
    const customDaysInput = screen.getByLabelText('自定义有效天数');
    await user.type(customDaysInput, '4000');
    await user.click(screen.getByRole('button', { name: '生成 Token' }));
    expect(await screen.findByText('自定义有效天数须为 1–3650 之间的整数。')).toBeInTheDocument();
    expect(createdPayloads).toHaveLength(0);

    // Valid custom days creates token without a one-time modal and auto-fills configs below.
    await user.clear(customDaysInput);
    await user.type(customDaysInput, '180');
    await user.click(screen.getByRole('button', { name: '生成 Token' }));

    expect(await screen.findByText('Token 已创建，可随时在列表中复制')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByText(/仅展示这一次/)).not.toBeInTheDocument();
    expect(createdPayloads).toEqual([{ name: 'laptop-cli', expires_in_days: 180 }]);
    expect(screen.getByText('已填入：laptop-cli')).toBeInTheDocument();
    expect(screen.getByText(/mv_a1b2c3d4_CREATED_PERSISTENT_VALUE/)).toBeInTheDocument();
    expect(serializeCaches()).not.toContain('mv_a1b2c3d4_CREATED_PERSISTENT_VALUE');

    // Claude Code tab reflects the auto-filled token in both CLI command and .mcp.json.
    await user.click(screen.getByRole('tab', { name: 'Claude Code' }));
    await user.click(screen.getByRole('button', { name: '复制 CLI 命令' }));
    const filledCli = writeText.mock.calls[writeText.mock.calls.length - 1]?.[0] ?? '';
    expect(filledCli).toContain("claude mcp add --transport http agent_memory 'https://vault.example.com/mcp'");
    expect(filledCli).toContain('mv_a1b2c3d4_CREATED_PERSISTENT_VALUE');
    expect(filledCli).not.toContain('{');

    await user.click(screen.getByRole('button', { name: '复制 .mcp.json' }));
    const filledJson = writeText.mock.calls[writeText.mock.calls.length - 1]?.[0] ?? '';
    expect(JSON.parse(filledJson)).toEqual({
      mcpServers: {
        agent_memory: {
          type: 'http',
          url: 'https://vault.example.com/mcp',
          headers: {
            Authorization: 'Bearer mv_a1b2c3d4_CREATED_PERSISTENT_VALUE',
          },
        },
      },
    });

    // Resetting restores placeholder across client config tabs.
    await user.click(screen.getByRole('button', { name: '恢复占位符' }));
    expect(screen.queryByText('已填入：laptop-cli')).not.toBeInTheDocument();
    expect(screen.getAllByText(/<YOUR_MEMVAULT_TOKEN>/).length).toBeGreaterThanOrEqual(1);

    // Row copy calls /reveal on demand without writing plaintext to React Query cache.
    const refreshedExistingRow = screen.getByText('desktop-cursor').closest('tr')!;
    await user.click(within(refreshedExistingRow).getByRole('button', { name: '复制' }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('mv_12345678_EXISTING_REVEALED_VALUE');
    });
    expect(serializeCaches()).not.toContain('mv_12345678_EXISTING_REVEALED_VALUE');

    // Row fill calls /reveal on demand and populates Codex config tab.
    await user.click(within(refreshedExistingRow).getByRole('button', { name: '填入配置' }));
    expect(await screen.findByText('已填入：desktop-cursor')).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'Codex' }));
    expect(screen.getByText(/mv_12345678_EXISTING_REVEALED_VALUE/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '复制配置' }));
    expect(writeText).toHaveBeenLastCalledWith(expect.stringContaining('[mcp_servers.agent_memory]'));

    // Filling an expired token displays the expired warning hint.
    await user.click(within(screen.getByText('old-laptop').closest('tr')!).getByRole('button', { name: '填入配置' }));
    expect(await screen.findByText('已填入：old-laptop（已过期）')).toBeInTheDocument();

    // Refill desktop-cursor and revoke it -> clears active snippet back to placeholder.
    await user.click(within(screen.getByText('desktop-cursor').closest('tr')!).getByRole('button', { name: '填入配置' }));
    expect(await screen.findByText('已填入：desktop-cursor')).toBeInTheDocument();
    await user.click(within(screen.getByText('desktop-cursor').closest('tr')!).getByRole('button', { name: '吊销' }));
    const confirmDialog = await screen.findByRole('dialog', { name: '吊销 Token' });
    await user.click(within(confirmDialog).getByRole('button', { name: '确认吊销' }));
    expect(await screen.findByText('已吊销')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByText('已填入：desktop-cursor')).not.toBeInTheDocument();
    });
    expect(screen.getByText(/<YOUR_MEMVAULT_TOKEN>/)).toBeInTheDocument();
    expect(serializeCaches()).not.toContain('mv_12345678_EXISTING_REVEALED_VALUE');
  });

  it('scrubs and removes fallback clipboard textarea when row copy execCommand throws', async () => {
    const user = userEvent.setup();
    const secret = 'mv_fallback_SECRET_SHOULD_BE_WIPED';
    const prevClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const prevExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: undefined,
    });

    let capturedArea: HTMLTextAreaElement | null = null;
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      writable: true,
      value: vi.fn(() => {
        if (document.activeElement instanceof HTMLTextAreaElement) {
          capturedArea = document.activeElement;
        }
        throw new Error('execCommand blocked');
      }),
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url === '/api/v1/tokens' && method === 'GET') {
        return jsonResponse({
          items: [
            {
              id: 'tok_fb0001',
              name: 'http-device',
              token_prefix: 'mv_fallbac',
              call_count: 0,
              last_used_at: null,
              expires_at: null,
              is_expired: false,
              can_copy: true,
              revoked_at: null,
              created_at: '2026-12-29T01:30:00Z',
            },
          ],
        });
      }
      if (url === '/api/v1/tokens/tok_fb0001/reveal' && method === 'GET') {
        return jsonResponse({ id: 'tok_fb0001', plaintext_token: secret });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      renderWithProviders(<TokensPage publicUrl="http://127.0.0.1:8200" />);
      const nameInput = await screen.findByLabelText('Token 设备备注名');
      expect(nameInput.className).toContain('mv-touch-target');
      const expirySelect = screen.getByLabelText('Token 有效期');
      expect(expirySelect.className).toContain('mv-touch-target');

      const row = (await screen.findByText('http-device')).closest('tr')!;
      await user.click(within(row).getByRole('button', { name: '复制' }));

      expect(await screen.findByText('复制失败，请手动选中复制')).toBeInTheDocument();
      expect(capturedArea).not.toBeNull();
      expect((capturedArea as unknown as HTMLTextAreaElement).value).toBe('');
      expect((capturedArea as unknown as HTMLTextAreaElement).isConnected).toBe(false);
      expect(document.querySelectorAll('textarea')).toHaveLength(0);
      expect(document.body.innerHTML).not.toContain(secret);
    } finally {
      if (prevClipboard) {
        Object.defineProperty(navigator, 'clipboard', prevClipboard);
      } else {
        delete (navigator as { clipboard?: Clipboard }).clipboard;
      }
      if (prevExecCommand) {
        Object.defineProperty(document, 'execCommand', prevExecCommand);
      } else {
        delete (document as { execCommand?: unknown }).execCommand;
      }
    }
  });

  it('disables copy and fill actions when reveal returns 409 token_not_copyable even while list still reports can_copy=true', async () => {
    const user = userEvent.setup();
    let listCalls = 0;
    const tokens: TokenItem[] = [
      {
        id: 'tok_race01',
        name: 'race-device',
        token_prefix: 'mv_race000',
        call_count: 1,
        last_used_at: null,
        expires_at: null,
        is_expired: false,
        can_copy: true,
        revoked_at: null,
        created_at: '2026-12-29T01:00:00Z',
      },
    ];
    let allowReveal = true;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/tokens') {
        listCalls += 1;
        return jsonResponse({ items: tokens });
      }
      if (url === '/api/v1/tokens/tok_race01/reveal') {
        if (allowReveal) {
          return jsonResponse({ id: 'tok_race01', plaintext_token: 'mv_race000_PLAINTEXT' });
        }
        return jsonResponse(
          { error: { code: 'token_not_copyable', message: 'Token cannot be copied' } },
          409,
        );
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderWithProviders(<TokensPage publicUrl="https://vault.example.com" />);
    const row = (await screen.findByText('race-device')).closest('tr')!;
    await user.click(within(row).getByRole('button', { name: '填入配置' }));
    expect(await screen.findByText('已填入：race-device')).toBeInTheDocument();

    allowReveal = false;
    const callsBefore = listCalls;
    await user.click(within(row).getByRole('button', { name: '复制' }));
    expect(await screen.findByText('该 Token 不可复制，请重新生成')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByText('已填入：race-device')).not.toBeInTheDocument();
      expect(listCalls).toBeGreaterThan(callsBefore);
    });
    const refreshedRow = screen.getByText('race-device').closest('tr')!;
    expect(within(refreshedRow).getByText('不可复制')).toHaveAttribute(
      'title',
      '该 Token 当前无法复制（可能密文损坏、密钥变更或已失效），请重新生成',
    );
    expect(within(refreshedRow).queryByText('旧版不可复制')).not.toBeInTheDocument();
    expect(within(refreshedRow).getByRole('button', { name: '复制' })).toBeDisabled();
    expect(within(refreshedRow).getByRole('button', { name: '填入配置' })).toBeDisabled();
    expect(within(refreshedRow).getByRole('button', { name: '吊销' })).toBeEnabled();
  });

  it('ignores delayed reveal fill and copy responses after revoking the same token before list refresh finishes', async () => {
    const user = userEvent.setup();
    const writeText = installClipboardMock();
    const secret = 'mv_delay01_REVOKED_SECRET_VALUE';
    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };

    const fillReveal = deferred<Response>();
    const fillListRefresh = deferred<Response>();
    let fillRevealCount = 0;
    let fillListCount = 0;

    const copyReveal = deferred<Response>();
    const copyListRefresh = deferred<Response>();
    let copyRevealCount = 0;
    let copyListCount = 0;

    let scenario: 'fill' | 'copy' = 'fill';
    let tokens: TokenItem[] = [
      {
        id: 'tok_delay_fill',
        name: 'delay-fill-device',
        token_prefix: 'mv_dlyfill',
        call_count: 1,
        last_used_at: null,
        expires_at: null,
        is_expired: false,
        can_copy: true,
        revoked_at: null,
        created_at: '2026-12-29T01:00:00Z',
      },
      {
        id: 'tok_delay_copy',
        name: 'delay-copy-device',
        token_prefix: 'mv_dlycopy',
        call_count: 1,
        last_used_at: null,
        expires_at: null,
        is_expired: false,
        can_copy: true,
        revoked_at: null,
        created_at: '2026-12-29T01:01:00Z',
      },
    ];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url === '/api/v1/tokens' && method === 'GET') {
        if (scenario === 'fill') {
          fillListCount += 1;
          if (fillListCount === 1) {
            return jsonResponse({ items: tokens });
          }
          return fillListRefresh.promise;
        }
        copyListCount += 1;
        if (copyListCount === 1) {
          return jsonResponse({ items: tokens });
        }
        return copyListRefresh.promise;
      }
      if (url === '/api/v1/tokens/tok_delay_fill/reveal' && method === 'GET') {
        fillRevealCount += 1;
        return fillReveal.promise;
      }
      if (url === '/api/v1/tokens/tok_delay_copy/reveal' && method === 'GET') {
        copyRevealCount += 1;
        return copyReveal.promise;
      }
      const deleteMatch = /^\/api\/v1\/tokens\/([^/]+)$/.exec(url);
      if (deleteMatch && method === 'DELETE') {
        const id = decodeURIComponent(deleteMatch[1]!);
        tokens = tokens.map((t) =>
          t.id === id ? { ...t, can_copy: false, revoked_at: '2026-12-29T02:00:00Z' } : t,
        );
        return jsonResponse({ token: tokens.find((t) => t.id === id)! });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    // Scenario 1: delayed fill reveal resolves after DELETE succeeds and before list refresh finishes.
    const first = renderWithProviders(<TokensPage publicUrl="https://vault.example.com" />);
    const fillRow = (await screen.findByText('delay-fill-device')).closest('tr')!;
    await user.click(within(fillRow).getByRole('button', { name: '填入配置' }));
    await waitFor(() => expect(fillRevealCount).toBe(1));

    await user.click(within(fillRow).getByRole('button', { name: '吊销' }));
    const fillDialog = await screen.findByRole('dialog', { name: '吊销 Token' });
    await user.click(within(fillDialog).getByRole('button', { name: '确认吊销' }));
    await waitFor(() => expect(fillListCount).toBeGreaterThanOrEqual(2));

    // Immediately reflects revoked metadata from DELETE response while GET refresh is still suspended.
    expect(await screen.findByText('Token 已吊销')).toBeInTheDocument();
    expect(within(fillRow).getByText('已吊销')).toBeInTheDocument();
    expect(within(fillRow).queryByText('可用')).not.toBeInTheDocument();
    expect(within(fillRow).queryByRole('button', { name: '复制' })).not.toBeInTheDocument();
    expect(within(fillRow).queryByRole('button', { name: '填入配置' })).not.toBeInTheDocument();
    expect(within(fillRow).queryByRole('button', { name: '吊销' })).not.toBeInTheDocument();

    await act(async () => {
      fillReveal.resolve(jsonResponse({ id: 'tok_delay_fill', plaintext_token: secret }));
      await Promise.resolve();
    });

    expect(screen.queryByText('已填入：delay-fill-device')).not.toBeInTheDocument();
    expect(screen.getByText(/<YOUR_MEMVAULT_TOKEN>/)).toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain(secret);

    await act(async () => {
      fillListRefresh.resolve(jsonResponse({ items: tokens }));
    });
    expect(await screen.findByText('已吊销')).toBeInTheDocument();
    first.unmount();

    // Scenario 2: delayed copy reveal resolves after DELETE succeeds and before list refresh finishes.
    scenario = 'copy';
    renderWithProviders(<TokensPage publicUrl="https://vault.example.com" />);
    const copyRow = (await screen.findByText('delay-copy-device')).closest('tr')!;
    await user.click(within(copyRow).getByRole('button', { name: '复制' }));
    await waitFor(() => expect(copyRevealCount).toBe(1));

    await user.click(within(copyRow).getByRole('button', { name: '吊销' }));
    const copyDialog = await screen.findByRole('dialog', { name: '吊销 Token' });
    await user.click(within(copyDialog).getByRole('button', { name: '确认吊销' }));
    await waitFor(() => expect(copyListCount).toBeGreaterThanOrEqual(2));

    expect(within(copyRow).getByText('已吊销')).toBeInTheDocument();
    expect(within(copyRow).queryByRole('button', { name: '复制' })).not.toBeInTheDocument();
    expect(within(copyRow).queryByRole('button', { name: '填入配置' })).not.toBeInTheDocument();
    expect(within(copyRow).queryByRole('button', { name: '吊销' })).not.toBeInTheDocument();

    await act(async () => {
      copyReveal.resolve(jsonResponse({ id: 'tok_delay_copy', plaintext_token: secret }));
      await Promise.resolve();
    });

    expect(writeText).not.toHaveBeenCalled();
    expect(screen.queryByText(/已复制 delay-copy-device Token/)).not.toBeInTheDocument();

    await act(async () => {
      copyListRefresh.resolve(jsonResponse({ items: tokens }));
    });
    expect(await screen.findAllByText('已吊销')).toHaveLength(2);
  });

  it('skips execCommand fallback when native clipboard write rejects after token revocation', async () => {
    const user = userEvent.setup();
    const secret = 'mv_cliprej_REVOKED_AFTER_WRITE_START';
    let rejectWrite!: (reason?: unknown) => void;
    const writeText = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectWrite = reject;
        }),
    );
    const execCommand = vi.fn(() => true);
    const prevClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const prevExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      writable: true,
      value: execCommand,
    });

    let tokens: TokenItem[] = [
      {
        id: 'tok_clip_rej',
        name: 'clip-reject-device',
        token_prefix: 'mv_cliprej',
        call_count: 0,
        last_used_at: null,
        expires_at: null,
        is_expired: false,
        can_copy: true,
        revoked_at: null,
        created_at: '2026-12-29T01:00:00Z',
      },
    ];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url === '/api/v1/tokens' && method === 'GET') {
        return jsonResponse({ items: tokens });
      }
      if (url === '/api/v1/tokens/tok_clip_rej/reveal' && method === 'GET') {
        return jsonResponse({ id: 'tok_clip_rej', plaintext_token: secret });
      }
      if (url === '/api/v1/tokens/tok_clip_rej' && method === 'DELETE') {
        tokens = tokens.map((t) =>
          t.id === 'tok_clip_rej'
            ? { ...t, can_copy: false, revoked_at: '2026-12-29T02:00:00Z' }
            : t,
        );
        return jsonResponse({ token: tokens[0]! });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      renderWithProviders(<TokensPage publicUrl="https://vault.example.com" />);
      const row = (await screen.findByText('clip-reject-device')).closest('tr')!;
      await user.click(within(row).getByRole('button', { name: '复制' }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith(secret));

      await user.click(within(row).getByRole('button', { name: '吊销' }));
      const dialog = await screen.findByRole('dialog', { name: '吊销 Token' });
      await user.click(within(dialog).getByRole('button', { name: '确认吊销' }));
      expect(await screen.findByText('已吊销')).toBeInTheDocument();

      await act(async () => {
        rejectWrite(new Error('Clipboard permission denied'));
        await Promise.resolve();
      });

      expect(execCommand).not.toHaveBeenCalled();
      expect(document.querySelectorAll('textarea')).toHaveLength(0);
      expect(screen.queryByText(/已复制 clip-reject-device Token/)).not.toBeInTheDocument();
      expect(screen.queryByText('复制失败，请手动选中复制')).not.toBeInTheDocument();
    } finally {
      if (prevClipboard) {
        Object.defineProperty(navigator, 'clipboard', prevClipboard);
      } else {
        delete (navigator as { clipboard?: Clipboard }).clipboard;
      }
      if (prevExecCommand) {
        Object.defineProperty(document, 'execCommand', prevExecCommand);
      } else {
        delete (document as { execCommand?: unknown }).execCommand;
      }
    }
  });

  it('skips execCommand fallback for all config copy buttons when native write rejects after revocation or list invalidation', async () => {
    const user = userEvent.setup();
    const prevClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const prevExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');
    const cases: ReadonlyArray<{
      name: string;
      tab?: string;
      buttonName: string;
    }> = [
      { name: 'standard', buttonName: '复制配置' },
      { name: 'cli', tab: 'Claude Code', buttonName: '复制 CLI 命令' },
      { name: 'secondary', tab: 'Claude Code', buttonName: '复制 .mcp.json' },
    ];

    try {
      for (const testCase of cases) {
        const tokenId = `tok_cfg_${testCase.name}`;
        const secret = `mv_cfg_${testCase.name}_SECRET_VALUE`;
        let rejectWrite!: (reason?: unknown) => void;
        const writeText = vi.fn(
          (_text: string) =>
            new Promise<void>((_resolve, reject) => {
              rejectWrite = reject;
            }),
        );
        const execCommand = vi.fn(() => true);
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { writeText },
        });
        Object.defineProperty(document, 'execCommand', {
          configurable: true,
          writable: true,
          value: execCommand,
        });

        let tokens: TokenItem[] = [
          {
            id: tokenId,
            name: `cfg-${testCase.name}`,
            token_prefix: 'mv_cfg0000',
            call_count: 0,
            last_used_at: null,
            expires_at: null,
            is_expired: false,
            can_copy: true,
            revoked_at: null,
            created_at: '2026-12-29T01:00:00Z',
          },
        ];
        const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input.toString();
          const method = init?.method ?? 'GET';
          if (url === '/api/v1/tokens' && method === 'GET') {
            return jsonResponse({ items: tokens });
          }
          if (url === `/api/v1/tokens/${tokenId}/reveal` && method === 'GET') {
            return jsonResponse({ id: tokenId, plaintext_token: secret });
          }
          if (url === `/api/v1/tokens/${tokenId}` && method === 'DELETE') {
            tokens = tokens.map((t) =>
              t.id === tokenId
                ? { ...t, can_copy: false, revoked_at: '2026-12-29T02:00:00Z' }
                : t,
            );
            return jsonResponse({ token: tokens[0]! });
          }
          return jsonResponse({}, 404);
        });
        vi.stubGlobal('fetch', fetchMock);

        const view = renderWithProviders(<TokensPage publicUrl="https://vault.example.com" />);
        const row = (await screen.findByText(`cfg-${testCase.name}`)).closest('tr')!;
        await user.click(within(row).getByRole('button', { name: '填入配置' }));
        expect(await screen.findByText(`已填入：cfg-${testCase.name}`)).toBeInTheDocument();

        if (testCase.tab) {
          await user.click(screen.getByRole('tab', { name: testCase.tab }));
        }
        await user.click(screen.getByRole('button', { name: testCase.buttonName }));
        await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
        expect(writeText.mock.calls[0]?.[0]).toContain(secret);

        await user.click(within(row).getByRole('button', { name: '吊销' }));
        const dialog = await screen.findByRole('dialog', { name: '吊销 Token' });
        await user.click(within(dialog).getByRole('button', { name: '确认吊销' }));
        expect(await screen.findByText('已吊销')).toBeInTheDocument();

        await act(async () => {
          rejectWrite(new Error('Clipboard permission denied'));
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        });

        expect(execCommand).not.toHaveBeenCalled();
        expect(document.querySelectorAll('textarea')).toHaveLength(0);
        expect(screen.queryByText(/已复制/)).not.toBeInTheDocument();
        expect(screen.queryByText('复制失败，请手动选中复制')).not.toBeInTheDocument();
        view.unmount();
      }

      // Also guard click-time token ID when config switches to token B and list refresh sets can_copy=false on token A.
      let rejectWriteA!: (reason?: unknown) => void;
      const writeTextA = vi.fn(
        (_text: string) =>
          new Promise<void>((_resolve, reject) => {
            rejectWriteA = reject;
          }),
      );
      const execCommandA = vi.fn(() => true);
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: writeTextA },
      });
      Object.defineProperty(document, 'execCommand', {
        configurable: true,
        writable: true,
        value: execCommandA,
      });

      let tokens: TokenItem[] = [
        {
          id: 'tok_cfg_a',
          name: 'cfg-token-a',
          token_prefix: 'mv_cfga000',
          call_count: 0,
          last_used_at: null,
          expires_at: null,
          is_expired: false,
          can_copy: true,
          revoked_at: null,
          created_at: '2026-12-29T01:00:00Z',
        },
        {
          id: 'tok_cfg_b',
          name: 'cfg-token-b',
          token_prefix: 'mv_cfgb000',
          call_count: 0,
          last_used_at: null,
          expires_at: null,
          is_expired: false,
          can_copy: true,
          revoked_at: null,
          created_at: '2026-12-29T01:01:00Z',
        },
      ];
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        const method = init?.method ?? 'GET';
        if (url === '/api/v1/tokens' && method === 'GET') {
          return jsonResponse({ items: tokens });
        }
        if (url === '/api/v1/tokens/tok_cfg_a/reveal' && method === 'GET') {
          return jsonResponse({ id: 'tok_cfg_a', plaintext_token: 'mv_cfga000_SECRET_A' });
        }
        if (url === '/api/v1/tokens/tok_cfg_b/reveal' && method === 'GET') {
          return jsonResponse({ id: 'tok_cfg_b', plaintext_token: 'mv_cfgb000_SECRET_B' });
        }
        return jsonResponse({}, 404);
      });
      vi.stubGlobal('fetch', fetchMock);

      const client = createTestQueryClient();
      renderWithProviders(<TokensPage publicUrl="https://vault.example.com" />, client);
      const rowA = (await screen.findByText('cfg-token-a')).closest('tr')!;
      const rowB = screen.getByText('cfg-token-b').closest('tr')!;
      await user.click(within(rowA).getByRole('button', { name: '填入配置' }));
      expect(await screen.findByText('已填入：cfg-token-a')).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: '复制配置' }));
      await waitFor(() => expect(writeTextA).toHaveBeenCalledTimes(1));
      expect(writeTextA.mock.calls[0]?.[0]).toContain('mv_cfga000_SECRET_A');

      await user.click(within(rowB).getByRole('button', { name: '填入配置' }));
      expect(await screen.findByText('已填入：cfg-token-b')).toBeInTheDocument();

      tokens = tokens.map((t) => (t.id === 'tok_cfg_a' ? { ...t, can_copy: false } : t));
      await act(async () => {
        await client.invalidateQueries({ queryKey: ['tokens'] });
      });
      await waitFor(() => expect(within(rowA).getByText('旧版不可复制')).toBeInTheDocument());

      await act(async () => {
        rejectWriteA(new Error('Clipboard permission denied'));
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      });

      expect(execCommandA).not.toHaveBeenCalled();
      expect(document.querySelectorAll('textarea')).toHaveLength(0);
      expect(screen.getByText('已填入：cfg-token-b')).toBeInTheDocument();
      expect(screen.queryByText(/已复制/)).not.toBeInTheDocument();
      expect(screen.queryByText('复制失败，请手动选中复制')).not.toBeInTheDocument();
    } finally {
      if (prevClipboard) {
        Object.defineProperty(navigator, 'clipboard', prevClipboard);
      } else {
        delete (navigator as { clipboard?: Clipboard }).clipboard;
      }
      if (prevExecCommand) {
        Object.defineProperty(document, 'execCommand', prevExecCommand);
      } else {
        delete (document as { execCommand?: unknown }).execCommand;
      }
    }
  });

  it('skips execCommand fallback when query cache marks token non-copyable or revoked before React effect runs', async () => {
    const user = userEvent.setup();
    const prevClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const prevExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');
    const cases: ReadonlyArray<{
      label: string;
      patch: Partial<TokenItem>;
      expectedRowBadge: string;
    }> = [
      { label: 'can_copy-false', patch: { can_copy: false }, expectedRowBadge: '旧版不可复制' },
      {
        label: 'revoked',
        patch: { revoked_at: '2026-12-29T02:00:00Z' },
        expectedRowBadge: '已吊销',
      },
    ];

    try {
      for (const testCase of cases) {
        const tokenAId = `tok_cache_a_${testCase.label}`;
        const tokenBId = `tok_cache_b_${testCase.label}`;
        let rejectWriteA!: (reason?: unknown) => void;
        const writeText = vi.fn(
          (_text: string) =>
            new Promise<void>((_resolve, reject) => {
              rejectWriteA = reject;
            }),
        );
        const execCommand = vi.fn(() => true);
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { writeText },
        });
        Object.defineProperty(document, 'execCommand', {
          configurable: true,
          writable: true,
          value: execCommand,
        });

        const initialTokens: TokenItem[] = [
          {
            id: tokenAId,
            name: `cache-a-${testCase.label}`,
            token_prefix: 'mv_ccha000',
            call_count: 0,
            last_used_at: null,
            expires_at: null,
            is_expired: false,
            can_copy: true,
            revoked_at: null,
            created_at: '2026-12-29T01:00:00Z',
          },
          {
            id: tokenBId,
            name: `cache-b-${testCase.label}`,
            token_prefix: 'mv_cchb000',
            call_count: 0,
            last_used_at: null,
            expires_at: null,
            is_expired: false,
            can_copy: true,
            revoked_at: null,
            created_at: '2026-12-29T01:01:00Z',
          },
        ];

        const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input.toString();
          const method = init?.method ?? 'GET';
          if (url === '/api/v1/tokens' && method === 'GET') {
            return jsonResponse({ items: initialTokens });
          }
          if (url === `/api/v1/tokens/${tokenAId}/reveal` && method === 'GET') {
            return jsonResponse({ id: tokenAId, plaintext_token: 'mv_ccha000_SECRET_A' });
          }
          if (url === `/api/v1/tokens/${tokenBId}/reveal` && method === 'GET') {
            return jsonResponse({ id: tokenBId, plaintext_token: 'mv_cchb000_SECRET_B' });
          }
          return jsonResponse({}, 404);
        });
        vi.stubGlobal('fetch', fetchMock);

        const client = createTestQueryClient();
        const view = renderWithProviders(
          <TokensPage publicUrl="https://vault.example.com" />,
          client,
        );
        const rowA = (await screen.findByText(`cache-a-${testCase.label}`)).closest('tr')!;
        const rowB = screen.getByText(`cache-b-${testCase.label}`).closest('tr')!;

        await user.click(within(rowA).getByRole('button', { name: '填入配置' }));
        expect(await screen.findByText(`已填入：cache-a-${testCase.label}`)).toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: '复制配置' }));
        await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
        expect(writeText.mock.calls[0]?.[0]).toContain('mv_ccha000_SECRET_A');

        await user.click(within(rowB).getByRole('button', { name: '填入配置' }));
        expect(await screen.findByText(`已填入：cache-b-${testCase.label}`)).toBeInTheDocument();

        // Update the query cache and reject writeText in the same act before React commits the effect.
        await act(async () => {
          client.setQueryData<TokensListResponse>(['tokens'], (old) =>
            old
              ? {
                  ...old,
                  items: old.items.map((t) =>
                    t.id === tokenAId ? { ...t, ...testCase.patch } : t,
                  ),
                }
              : old,
          );
          expect(within(rowA).queryByText(testCase.expectedRowBadge)).not.toBeInTheDocument();
          rejectWriteA(new Error('Clipboard permission denied'));
          await Promise.resolve();
          await Promise.resolve();
          expect(within(rowA).queryByText(testCase.expectedRowBadge)).not.toBeInTheDocument();
          expect(execCommand).not.toHaveBeenCalled();
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        });

        expect(execCommand).not.toHaveBeenCalled();
        expect(document.querySelectorAll('textarea')).toHaveLength(0);
        expect(within(rowA).getByText(testCase.expectedRowBadge)).toBeInTheDocument();
        expect(screen.getByText(`已填入：cache-b-${testCase.label}`)).toBeInTheDocument();
        expect(screen.queryByText(/已复制/)).not.toBeInTheDocument();
        expect(screen.queryByText('复制失败，请手动选中复制')).not.toBeInTheDocument();
        view.unmount();
      }
    } finally {
      if (prevClipboard) {
        Object.defineProperty(navigator, 'clipboard', prevClipboard);
      } else {
        delete (navigator as { clipboard?: Clipboard }).clipboard;
      }
      if (prevExecCommand) {
        Object.defineProperty(document, 'execCommand', prevExecCommand);
      } else {
        delete (document as { execCommand?: unknown }).execCommand;
      }
    }
  });

  it('skips execCommand fallback after unmount for config copy while preserving placeholder fallback when mounted', async () => {
    const user = userEvent.setup();
    const prevClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const prevExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');

    const tokenItem: TokenItem = {
      id: 'tok_unmount_1',
      name: 'unmount-device',
      token_prefix: 'mv_unmt000',
      call_count: 0,
      last_used_at: null,
      expires_at: null,
      is_expired: false,
      can_copy: true,
      revoked_at: null,
      created_at: '2026-12-29T01:00:00Z',
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/tokens') {
        return jsonResponse({ items: [tokenItem] });
      }
      if (url === '/api/v1/tokens/tok_unmount_1/reveal') {
        return jsonResponse({ id: 'tok_unmount_1', plaintext_token: 'mv_unmt000_SECRET_VALUE' });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      // 1. Filled config copy rejects after unmount -> skip fallback.
      let rejectFilled!: (reason?: unknown) => void;
      const writeFilled = vi.fn(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectFilled = reject;
          }),
      );
      const execFilled = vi.fn(() => true);
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: writeFilled },
      });
      Object.defineProperty(document, 'execCommand', {
        configurable: true,
        writable: true,
        value: execFilled,
      });

      const first = renderWithProviders(<TokensPage publicUrl="https://vault.example.com" />);
      const row = (await screen.findByText('unmount-device')).closest('tr')!;
      await user.click(within(row).getByRole('button', { name: '填入配置' }));
      expect(await screen.findByText('已填入：unmount-device')).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: '复制配置' }));
      await waitFor(() => expect(writeFilled).toHaveBeenCalledTimes(1));

      first.unmount();
      await act(async () => {
        rejectFilled(new Error('Clipboard permission denied'));
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      });
      expect(execFilled).not.toHaveBeenCalled();
      expect(document.querySelectorAll('textarea')).toHaveLength(0);

      // 2. Placeholder config copy rejects after unmount -> skip fallback.
      let rejectPlaceholderUnmount!: (reason?: unknown) => void;
      const writePlaceholderUnmount = vi.fn(
        (_text: string) =>
          new Promise<void>((_resolve, reject) => {
            rejectPlaceholderUnmount = reject;
          }),
      );
      const execPlaceholderUnmount = vi.fn(() => true);
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: writePlaceholderUnmount },
      });
      Object.defineProperty(document, 'execCommand', {
        configurable: true,
        writable: true,
        value: execPlaceholderUnmount,
      });

      const second = renderWithProviders(<TokensPage publicUrl="https://vault.example.com" />);
      await screen.findByText('unmount-device');
      await user.click(screen.getByRole('button', { name: '复制配置' }));
      await waitFor(() => expect(writePlaceholderUnmount).toHaveBeenCalledTimes(1));
      expect(writePlaceholderUnmount.mock.calls[0]?.[0]).toContain('<YOUR_MEMVAULT_TOKEN>');

      second.unmount();
      await act(async () => {
        rejectPlaceholderUnmount(new Error('Clipboard permission denied'));
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      });
      expect(execPlaceholderUnmount).not.toHaveBeenCalled();
      expect(document.querySelectorAll('textarea')).toHaveLength(0);

      // 3. Placeholder config copy rejects while mounted -> fallback still succeeds.
      let copiedFallbackText = '';
      const writePlaceholderMounted = vi.fn(() => Promise.reject(new Error('No clipboard API')));
      const execPlaceholderMounted = vi.fn(() => {
        if (document.activeElement instanceof HTMLTextAreaElement) {
          copiedFallbackText = document.activeElement.value;
        }
        return true;
      });
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: writePlaceholderMounted },
      });
      Object.defineProperty(document, 'execCommand', {
        configurable: true,
        writable: true,
        value: execPlaceholderMounted,
      });

      renderWithProviders(<TokensPage publicUrl="https://vault.example.com" />);
      await screen.findByText('unmount-device');
      await user.click(screen.getByRole('button', { name: '复制配置' }));

      expect(await screen.findByText(/已复制 .* 配置/)).toBeInTheDocument();
      expect(execPlaceholderMounted).toHaveBeenCalledTimes(1);
      expect(copiedFallbackText).toContain('<YOUR_MEMVAULT_TOKEN>');
      expect(document.querySelectorAll('textarea')).toHaveLength(0);
    } finally {
      if (prevClipboard) {
        Object.defineProperty(navigator, 'clipboard', prevClipboard);
      } else {
        delete (navigator as { clipboard?: Clipboard }).clipboard;
      }
      if (prevExecCommand) {
        Object.defineProperty(document, 'execCommand', prevExecCommand);
      } else {
        delete (document as { execCommand?: unknown }).execCommand;
      }
    }
  });

  it('preserves an in-flight fill for token B when active token A is revoked directly or via list refresh', async () => {
    const user = userEvent.setup();
    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };

    // Scenario 1: revoke A via DELETE while B's fill reveal is in flight and list refresh hangs.
    const revealB1 = deferred<Response>();
    const listRefresh1 = deferred<Response>();
    let listCalls1 = 0;
    let tokens1: TokenItem[] = [
      {
        id: 'tok_a1',
        name: 'token-a1',
        token_prefix: 'mv_toka001',
        call_count: 1,
        last_used_at: null,
        expires_at: null,
        is_expired: false,
        can_copy: true,
        revoked_at: null,
        created_at: '2026-12-29T01:00:00Z',
      },
      {
        id: 'tok_b1',
        name: 'token-b1',
        token_prefix: 'mv_tokb001',
        call_count: 1,
        last_used_at: null,
        expires_at: null,
        is_expired: false,
        can_copy: true,
        revoked_at: null,
        created_at: '2026-12-29T01:01:00Z',
      },
    ];

    let mode: 'delete' | 'list' = 'delete';
    const revealB2 = deferred<Response>();
    let listCalls2 = 0;
    let tokens2: TokenItem[] = [
      {
        id: 'tok_a2',
        name: 'token-a2',
        token_prefix: 'mv_toka002',
        call_count: 1,
        last_used_at: null,
        expires_at: null,
        is_expired: false,
        can_copy: true,
        revoked_at: null,
        created_at: '2026-12-29T01:00:00Z',
      },
      {
        id: 'tok_b2',
        name: 'token-b2',
        token_prefix: 'mv_tokb002',
        call_count: 1,
        last_used_at: null,
        expires_at: null,
        is_expired: false,
        can_copy: true,
        revoked_at: null,
        created_at: '2026-12-29T01:01:00Z',
      },
    ];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url === '/api/v1/tokens' && method === 'GET') {
        if (mode === 'delete') {
          listCalls1 += 1;
          return listCalls1 === 1 ? jsonResponse({ items: tokens1 }) : listRefresh1.promise;
        }
        listCalls2 += 1;
        return jsonResponse({ items: tokens2 });
      }
      if (url === '/api/v1/tokens/tok_a1/reveal' && method === 'GET') {
        return jsonResponse({ id: 'tok_a1', plaintext_token: 'mv_toka001_SECRET_A1' });
      }
      if (url === '/api/v1/tokens/tok_b1/reveal' && method === 'GET') {
        return revealB1.promise;
      }
      if (url === '/api/v1/tokens/tok_a1' && method === 'DELETE') {
        tokens1 = tokens1.map((t) =>
          t.id === 'tok_a1' ? { ...t, can_copy: false, revoked_at: '2026-12-29T02:00:00Z' } : t,
        );
        return jsonResponse({ token: tokens1[0]! });
      }
      if (url === '/api/v1/tokens/tok_a2/reveal' && method === 'GET') {
        return jsonResponse({ id: 'tok_a2', plaintext_token: 'mv_toka002_SECRET_A2' });
      }
      if (url === '/api/v1/tokens/tok_b2/reveal' && method === 'GET') {
        return revealB2.promise;
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const first = renderWithProviders(<TokensPage publicUrl="https://vault.example.com" />);
    const rowA1 = (await screen.findByText('token-a1')).closest('tr')!;
    const rowB1 = screen.getByText('token-b1').closest('tr')!;
    await user.click(within(rowA1).getByRole('button', { name: '填入配置' }));
    expect(await screen.findByText('已填入：token-a1')).toBeInTheDocument();

    await user.click(within(rowB1).getByRole('button', { name: '填入配置' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/v1/tokens/tok_b1/reveal', expect.anything()));

    await user.click(within(rowA1).getByRole('button', { name: '吊销' }));
    const dialog1 = await screen.findByRole('dialog', { name: '吊销 Token' });
    await user.click(within(dialog1).getByRole('button', { name: '确认吊销' }));

    await waitFor(() => expect(listCalls1).toBeGreaterThanOrEqual(2));
    expect(within(rowA1).getByText('已吊销')).toBeInTheDocument();
    expect(within(rowA1).queryByRole('button', { name: '复制' })).not.toBeInTheDocument();
    expect(within(rowA1).queryByRole('button', { name: '填入配置' })).not.toBeInTheDocument();
    expect(screen.queryByText('已填入：token-a1')).not.toBeInTheDocument();
    expect(screen.getByText(/<YOUR_MEMVAULT_TOKEN>/)).toBeInTheDocument();

    await act(async () => {
      revealB1.resolve(jsonResponse({ id: 'tok_b1', plaintext_token: 'mv_tokb001_SECRET_B1' }));
      await Promise.resolve();
    });
    expect(await screen.findByText('已填入：token-b1')).toBeInTheDocument();
    expect(screen.getByText(/mv_tokb001_SECRET_B1/)).toBeInTheDocument();

    await act(async () => {
      listRefresh1.resolve(jsonResponse({ items: tokens1 }));
    });
    expect(screen.getByText('已填入：token-b1')).toBeInTheDocument();
    first.unmount();

    // Scenario 2: list refresh discovers A is revoked while B's fill reveal is in flight.
    mode = 'list';
    const client2 = createTestQueryClient();
    renderWithProviders(<TokensPage publicUrl="https://vault.example.com" />, client2);
    const rowA2 = (await screen.findByText('token-a2')).closest('tr')!;
    const rowB2 = screen.getByText('token-b2').closest('tr')!;
    await user.click(within(rowA2).getByRole('button', { name: '填入配置' }));
    expect(await screen.findByText('已填入：token-a2')).toBeInTheDocument();

    await user.click(within(rowB2).getByRole('button', { name: '填入配置' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/v1/tokens/tok_b2/reveal', expect.anything()));

    tokens2 = tokens2.map((t) =>
      t.id === 'tok_a2' ? { ...t, can_copy: false, revoked_at: '2026-12-29T02:00:00Z' } : t,
    );
    await act(async () => {
      await client2.invalidateQueries({ queryKey: ['tokens'] });
    });
    await waitFor(() => expect(listCalls2).toBeGreaterThanOrEqual(2));
    expect(await screen.findByText('已吊销')).toBeInTheDocument();
    expect(screen.queryByText('已填入：token-a2')).not.toBeInTheDocument();
    expect(screen.getByText(/<YOUR_MEMVAULT_TOKEN>/)).toBeInTheDocument();

    await act(async () => {
      revealB2.resolve(jsonResponse({ id: 'tok_b2', plaintext_token: 'mv_tokb002_SECRET_B2' }));
      await Promise.resolve();
    });
    expect(await screen.findByText('已填入：token-b2')).toBeInTheDocument();
    expect(screen.getByText(/mv_tokb002_SECRET_B2/)).toBeInTheDocument();
  });

  it('constrains an 80-char filled token badge width while keeping reset action operable', async () => {
    const user = userEvent.setup();
    const longName = '长备注名称'.repeat(16);
    expect(longName).toHaveLength(80);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/tokens') {
        return jsonResponse({
          items: [
            {
              id: 'tok_long80',
              name: longName,
              token_prefix: 'mv_long000',
              call_count: 0,
              last_used_at: null,
              expires_at: null,
              is_expired: false,
              can_copy: true,
              revoked_at: null,
              created_at: '2026-12-29T01:00:00Z',
            },
          ],
        });
      }
      if (url === '/api/v1/tokens/tok_long80/reveal') {
        return jsonResponse({ id: 'tok_long80', plaintext_token: 'mv_long000_LONG_SECRET' });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderWithProviders(<TokensPage publicUrl="https://vault.example.com" />);
    const row = (await screen.findByText(longName)).closest('tr')!;
    await user.click(within(row).getByRole('button', { name: '填入配置' }));

    const fullLabel = `已填入：${longName}`;
    const labelSpan = await screen.findByText(fullLabel);
    expect(labelSpan.className).toContain('min-w-0');
    expect(labelSpan.className).toContain('truncate');

    const badge = labelSpan.parentElement!;
    expect(badge).toHaveAttribute('title', fullLabel);
    expect(badge.className).toContain('min-w-0');
    expect(badge.className).toContain('shrink');
    expect(badge.className).toContain('max-w-full');
    expect(badge.className).not.toContain('shrink-0');

    const badgeGroup = badge.parentElement!;
    expect(badgeGroup.className).toContain('min-w-0');
    expect(badgeGroup.className).toContain('max-w-full');
    expect(badgeGroup.className).toContain('flex-wrap');

    const resetButton = within(badgeGroup).getByRole('button', { name: '恢复占位符' });
    expect(resetButton).toBeEnabled();
    await user.click(resetButton);
    expect(screen.queryByText(fullLabel)).not.toBeInTheDocument();
    expect(screen.getByText(/<YOUR_MEMVAULT_TOKEN>/)).toBeInTheDocument();
  });

  it('skips execCommand fallback after App logout returns 204 before TokensPage unmounts while still allowing copy for a newly created token not yet in list', async () => {
    const user = userEvent.setup();
    const prevClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const prevExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');
    const secret = 'mv_logout_NEW_TOKEN_SECRET_VALUE';
    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };

    const sessionUser = {
      id: 'usr_logout_guard',
      username: 'owner',
      created_at: '2026-12-29T00:00:00Z',
    };
    const createdToken: TokenItem = {
      id: 'tok_logout_new',
      name: 'logout-guard-device',
      token_prefix: 'mv_logout_',
      call_count: 0,
      last_used_at: null,
      expires_at: null,
      is_expired: false,
      can_copy: true,
      revoked_at: null,
      created_at: '2026-12-29T01:00:00Z',
    };

    let listCalls = 0;
    const postCreateListRefresh = deferred<Response>();
    const logoutDeferred = deferred<Response>();
    let logoutCalled = false;
    let writeCalls = 0;
    let rejectPendingWrite!: (reason?: unknown) => void;
    let fallbackCopiedText = '';

    const writeText = vi.fn((_text: string) => {
      writeCalls += 1;
      if (writeCalls === 1) {
        return Promise.reject(new Error('Clipboard API unavailable'));
      }
      return new Promise<void>((_resolve, reject) => {
        rejectPendingWrite = reject;
      });
    });
    const execCommand = vi.fn(() => {
      if (document.activeElement instanceof HTMLTextAreaElement) {
        fallbackCopiedText = document.activeElement.value;
      }
      return true;
    });

    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      writable: true,
      value: execCommand,
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url === '/api/v1/auth/me') {
        return jsonResponse({ user: sessionUser });
      }
      if (url === '/api/v1/auth/config') {
        return jsonResponse({
          registration_enabled: false,
          has_users: true,
          public_url: 'https://vault.example.com',
        });
      }
      if (url === '/api/v1/auth/logout' && method === 'POST') {
        logoutCalled = true;
        return logoutDeferred.promise;
      }
      if (url === '/api/v1/taxonomy') {
        return jsonResponse({
          scopes: [],
          categories: [],
          tags: [],
          status_counts: { active: 0, superseded: 0, archived: 0 },
          pinned: [],
        });
      }
      if (url.startsWith('/api/v1/memories')) {
        return jsonResponse({ items: [], total: 0 });
      }
      if (url === '/api/v1/tokens' && method === 'GET') {
        listCalls += 1;
        if (listCalls === 1) {
          return jsonResponse({ items: [] });
        }
        return postCreateListRefresh.promise;
      }
      if (url === '/api/v1/tokens' && method === 'POST') {
        return jsonResponse({ token: createdToken, plaintext_token: secret }, 201);
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      const client = createTestQueryClient();
      render(<App queryClient={client} />);

      await user.click(await screen.findByRole('button', { name: 'Token 与接入' }));
      expect(await screen.findByText('暂无 API Token')).toBeInTheDocument();

      // Create a new token whose list refresh stays suspended so it is not yet in ['tokens'].
      await user.type(screen.getByLabelText('Token 设备备注名'), 'logout-guard-device');
      await user.click(screen.getByRole('button', { name: '生成 Token' }));
      expect(await screen.findByText('已填入：logout-guard-device')).toBeInTheDocument();
      await waitFor(() => expect(listCalls).toBeGreaterThanOrEqual(2));
      expect(
        client
          .getQueryData<TokensListResponse>(['tokens'])
          ?.items.some((item) => item.id === createdToken.id),
      ).toBe(false);

      // While the session is unchanged, copying the newly created token config still succeeds via fallback.
      await user.click(screen.getByRole('tab', { name: 'Claude Code' }));
      await user.click(screen.getByRole('button', { name: '复制 CLI 命令' }));
      expect(await screen.findByText('已复制 Claude Code CLI 命令')).toBeInTheDocument();
      expect(execCommand).toHaveBeenCalledTimes(1);
      expect(fallbackCopiedText).toContain(secret);
      execCommand.mockClear();

      // Start a second copy whose native writeText stays suspended, then trigger logout.
      await user.click(screen.getByRole('button', { name: '复制 .mcp.json' }));
      await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
      expect(writeText.mock.calls[1]?.[0]).toContain(secret);

      await user.click(screen.getByRole('button', { name: '退出登录' }));
      await waitFor(() => expect(logoutCalled).toBe(true));

      // Resolve logout 204 and reject writeText after cache clear / ['auth', 'me'] = null but before unmount.
      await act(async () => {
        logoutDeferred.resolve(jsonResponse(null, 204));
        for (let i = 0; i < 20; i += 1) {
          if (
            client.getQueryData(AUTH_ME_QUERY_KEY) === null &&
            client.getQueryData(['tokens']) === undefined
          ) {
            break;
          }
          await Promise.resolve();
        }
        expect(client.getQueryData(['tokens'])).toBeUndefined();
        expect(client.getQueryData(AUTH_ME_QUERY_KEY)).toBeNull();
        expect(screen.getByText('已填入：logout-guard-device')).toBeInTheDocument();

        rejectPendingWrite(new Error('Clipboard permission denied'));
        await Promise.resolve();
        await Promise.resolve();
        expect(execCommand).not.toHaveBeenCalled();
        expect(document.querySelectorAll('textarea')).toHaveLength(0);
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      });

      expect(await screen.findByText('登录 MemVault')).toBeInTheDocument();
      expect(execCommand).not.toHaveBeenCalled();
      expect(document.querySelectorAll('textarea')).toHaveLength(0);
      expect(screen.queryByText('已复制 .mcp.json 配置')).not.toBeInTheDocument();
      expect(screen.queryByText('复制失败，请手动选中复制')).not.toBeInTheDocument();
      expect(document.body.innerHTML).not.toContain(secret);
    } finally {
      if (prevClipboard) {
        Object.defineProperty(navigator, 'clipboard', prevClipboard);
      } else {
        delete (navigator as { clipboard?: Clipboard }).clipboard;
      }
      if (prevExecCommand) {
        Object.defineProperty(document, 'execCommand', prevExecCommand);
      } else {
        delete (document as { execCommand?: unknown }).execCommand;
      }
    }
  });

  it.each(['create', 'reveal'] as const)(
    'blocks stale config copy initiated after cross-tab account switch before old TokensPage unmounts (%s source)',
    async (source) => {
      const user = userEvent.setup();
      const prevClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
      const prevExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');
      const secretA = `mv_switch_a_${source.toUpperCase()}_SECRET_VALUE`;
      const deferred = <T,>() => {
        let resolve!: (value: T) => void;
        const promise = new Promise<T>((res) => {
          resolve = res;
        });
        return { promise, resolve };
      };

      const userA = {
        id: 'usr_switch_a',
        username: 'account-a',
        created_at: '2026-12-29T00:00:00Z',
      };
      const userB = {
        id: 'usr_switch_b',
        username: 'account-b',
        created_at: '2026-12-29T00:05:00Z',
      };
      const tokenA: TokenItem = {
        id: `tok_switch_a_${source}`,
        name: `account-a-${source}-device`,
        token_prefix: 'mv_switc',
        call_count: 0,
        last_used_at: null,
        expires_at: null,
        is_expired: false,
        can_copy: true,
        revoked_at: null,
        created_at: '2026-12-29T01:00:00Z',
      };

      let switchStarted = false;
      let revalidationCalls = 0;
      const revalidationMe = deferred<Response>();
      const writeText = vi.fn(async (_text: string) => undefined);
      const execCommand = vi.fn(() => true);

      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText },
      });
      Object.defineProperty(document, 'execCommand', {
        configurable: true,
        writable: true,
        value: execCommand,
      });

      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        const method = init?.method ?? 'GET';
        if (url === '/api/v1/auth/me') {
          if (!switchStarted) {
            return jsonResponse({ user: userA });
          }
          revalidationCalls += 1;
          return revalidationMe.promise;
        }
        if (url === '/api/v1/auth/config') {
          return jsonResponse({
            registration_enabled: false,
            has_users: true,
            public_url: 'https://vault.example.com',
          });
        }
        if (url === '/api/v1/taxonomy') {
          return jsonResponse({
            scopes: [],
            categories: [],
            tags: [],
            status_counts: { active: 0, superseded: 0, archived: 0 },
            pinned: [],
          });
        }
        if (url.startsWith('/api/v1/memories')) {
          return jsonResponse({ items: [], total: 0 });
        }
        if (url === '/api/v1/tokens' && method === 'GET') {
          return jsonResponse({ items: source === 'reveal' ? [tokenA] : [] });
        }
        if (url === '/api/v1/tokens' && method === 'POST' && source === 'create') {
          return jsonResponse({ token: tokenA, plaintext_token: secretA }, 201);
        }
        if (url === `/api/v1/tokens/${tokenA.id}/reveal` && method === 'GET' && source === 'reveal') {
          return jsonResponse({ id: tokenA.id, plaintext_token: secretA });
        }
        return jsonResponse({}, 404);
      });
      vi.stubGlobal('fetch', fetchMock);

      try {
        const client = createTestQueryClient();
        render(<App queryClient={client} />);

        await user.click(await screen.findByRole('button', { name: 'Token 与接入' }));
        if (source === 'create') {
          expect(await screen.findByText('暂无 API Token')).toBeInTheDocument();
          await user.type(screen.getByLabelText('Token 设备备注名'), tokenA.name);
          await user.click(screen.getByRole('button', { name: '生成 Token' }));
        } else {
          const rowA = (await screen.findByText(tokenA.name)).closest('tr')!;
          await user.click(within(rowA).getByRole('button', { name: '填入配置' }));
        }

        expect(await screen.findByText(`已填入：${tokenA.name}`)).toBeInTheDocument();
        expect(screen.getByText(new RegExp(secretA))).toBeInTheDocument();

        // Confirm copying still works while inside account A's session.
        await user.click(screen.getByRole('tab', { name: 'Claude Code' }));
        await user.click(screen.getByRole('button', { name: '复制 CLI 命令' }));
        expect(await screen.findByText('已复制 Claude Code CLI 命令')).toBeInTheDocument();
        expect(writeText).toHaveBeenCalledTimes(1);
        expect(writeText.mock.calls[0]?.[0]).toContain(secretA);
        writeText.mockClear();
        execCommand.mockClear();

        const staleCopyButton = screen.getByRole('button', { name: '复制 .mcp.json' });

        // Trigger a cross-tab session broadcast so /auth/me revalidates and switches cache to B.
        switchStarted = true;
        window.dispatchEvent(
          new StorageEvent('storage', {
            key: AUTH_SESSION_EVENT_KEY,
            newValue: JSON.stringify({
              reason: 'login',
              userId: userB.id,
              nonce: `switch-${source}`,
            }),
          }),
        );
        await waitFor(() => expect(revalidationCalls).toBe(1));

        // Confirm B in /auth/me, then click A's still-mounted old copy button in a follow-up microtask before unmount.
        await act(async () => {
          revalidationMe.resolve(jsonResponse({ user: userB }));
          for (let i = 0; i < 20; i += 1) {
            const currentUser = client.getQueryData<{ id: string } | null>(AUTH_ME_QUERY_KEY);
            if (currentUser?.id === userB.id && client.getQueryData(['tokens']) === undefined) {
              break;
            }
            await Promise.resolve();
          }
          expect(client.getQueryData<{ id: string } | null>(AUTH_ME_QUERY_KEY)?.id).toBe(userB.id);
          expect(client.getQueryData(['tokens'])).toBeUndefined();
          expect(staleCopyButton.isConnected).toBe(true);
          expect(screen.getByText(`已填入：${tokenA.name}`)).toBeInTheDocument();

          await new Promise<void>((resolve, reject) => {
            queueMicrotask(() => {
              try {
                expect(staleCopyButton.isConnected).toBe(true);
                expect(client.getQueryData<{ id: string } | null>(AUTH_ME_QUERY_KEY)?.id).toBe(
                  userB.id,
                );
                staleCopyButton.click();
                resolve();
              } catch (err) {
                reject(err);
              }
            });
          });
          await Promise.resolve();
          expect(writeText).not.toHaveBeenCalled();
          expect(execCommand).not.toHaveBeenCalled();
          expect(document.querySelectorAll('textarea')).toHaveLength(0);
        });

        expect(await screen.findByText(userB.username)).toBeInTheDocument();
        expect(writeText).not.toHaveBeenCalled();
        expect(execCommand).not.toHaveBeenCalled();
        expect(document.querySelectorAll('textarea')).toHaveLength(0);
        expect(screen.queryByText('已复制 .mcp.json 配置')).not.toBeInTheDocument();
        expect(screen.queryByText('复制失败，请手动选中复制')).not.toBeInTheDocument();
        expect(document.body.innerHTML).not.toContain(secretA);
      } finally {
        if (prevClipboard) {
          Object.defineProperty(navigator, 'clipboard', prevClipboard);
        } else {
          delete (navigator as { clipboard?: Clipboard }).clipboard;
        }
        if (prevExecCommand) {
          Object.defineProperty(document, 'execCommand', prevExecCommand);
        } else {
          delete (document as { execCommand?: unknown }).execCommand;
        }
      }
    },
  );

  it('shows offline paused state instead of empty state when TokensPage starts offline and loads on reconnect', async () => {
    onlineManager.setOnline(false);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/tokens') {
        return jsonResponse({
          items: [
            {
              id: 'tok_online_1',
              name: 'laptop-codex',
              token_prefix: 'mv_abcdef12',
              call_count: 3,
              last_used_at: null,
              expires_at: null,
              is_expired: false,
              can_copy: true,
              revoked_at: null,
              created_at: '2026-12-29T01:00:00Z',
            },
          ],
        });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      renderWithProviders(<TokensPage publicUrl="https://vault.example.com" />);
      expect(await screen.findByText('当前处于离线状态')).toBeInTheDocument();
      expect(screen.queryByText('暂无 API Token')).not.toBeInTheDocument();

      await act(async () => {
        onlineManager.setOnline(true);
      });
      expect(await screen.findByText('laptop-codex')).toBeInTheDocument();
    } finally {
      onlineManager.setOnline(true);
    }
  });
});

describe('ActivityPage', () => {
  it('shows offline paused state instead of empty state when ActivityPage starts offline', async () => {
    onlineManager.setOnline(false);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith('/api/v1/audit')) {
        return jsonResponse({ items: [], total: 0 });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      renderWithProviders(<ActivityPage />);
      expect(await screen.findByText('当前处于离线状态')).toBeInTheDocument();
      expect(screen.queryByText('暂无 MCP 调用日志')).not.toBeInTheDocument();

      await act(async () => {
        onlineManager.setOnline(true);
      });
      expect(await screen.findByText('暂无 MCP 调用日志')).toBeInTheDocument();
    } finally {
      onlineManager.setOnline(true);
    }
  });
  it('filters by tool_name and only_zero_hits and highlights zero-hit rows', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith('/api/v1/audit')) {
        return jsonResponse({
          items: [
            {
              id: 'aud_0000000001',
              user_id: 'usr_1',
              token_id: 'tok_1',
              token_name: 'laptop-cli',
              source: 'mcp',
              tool_name: 'recall_memories',
              scope: 'project:memvault',
              query_text: 'unmatched query term',
              hit_count: 0,
              latency_ms: 19,
              status: 'ok',
              error_message: null,
              created_at: '2026-12-29T01:20:00Z',
            },
          ],
          total: 1,
        });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderWithProviders(<ActivityPage />);

    expect(await screen.findByText('unmatched query term')).toBeInTheDocument();
    expect(screen.getByText('19 ms')).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText('按工具筛选'), 'recall_memories');
    await user.click(screen.getByRole('switch', { name: '仅看 0 命中查询' }));

    await waitFor(() => {
      const lastCall = fetchMock.mock.calls[fetchMock.mock.calls.length - 1]?.[0];
      expect(String(lastCall)).toContain('tool_name=recall_memories');
      expect(String(lastCall)).toContain('only_zero_hits=true');
    });
  });
});
