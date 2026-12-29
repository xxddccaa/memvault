import { StrictMode } from 'react';
import { onlineManager } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { api } from '../api/client';
import { AUTH_ME_QUERY_KEY, AUTH_SESSION_EVENT_KEY } from '../hooks/useAuth';
import { createTestQueryClient, jsonResponse, renderWithProviders } from './helpers';

describe('Authentication gating', () => {
  it('allows first-user bootstrap registration when registration_enabled=false and has_users=false', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/auth/me') {
        return jsonResponse({ error: { code: 'unauthorized', message: 'Not logged in' } }, 401);
      }
      if (url === '/api/v1/auth/config') {
        return jsonResponse({
          registration_enabled: false,
          has_users: false,
          public_url: 'https://mem.example.com',
        });
      }
      if (url === '/api/v1/auth/register' && init?.method === 'POST') {
        return jsonResponse(
          {
            user: {
              id: 'usr_abc1234567',
              username: 'admin',
              created_at: '2026-12-29T01:00:00Z',
            },
          },
          201,
        );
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
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderWithProviders(<App queryClient={createTestQueryClient()} />);

    expect(await screen.findByText('初始化管理员')).toBeInTheDocument();
    expect(screen.getByText(/当前实例尚无用户/)).toBeInTheDocument();

    await user.type(screen.getByLabelText('用户名'), 'admin');
    await user.type(screen.getByLabelText('密码'), 'strongpass123');
    await user.type(screen.getByLabelText('确认密码'), 'strongpass123');
    await user.click(screen.getByRole('button', { name: '创建并进入' }));

    await waitFor(() => {
      expect(screen.getByText('记忆清单')).toBeInTheDocument();
    });

    const registerCall = fetchMock.mock.calls.find(([url]) => url === '/api/v1/auth/register');
    expect(registerCall).toBeTruthy();
    expect(JSON.parse(String(registerCall?.[1]?.body))).toEqual({
      username: 'admin',
      password: 'strongpass123',
    });
  });

  it('disables registration when registration_enabled=false and has_users=true', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/auth/me') {
        return jsonResponse({ error: { code: 'unauthorized', message: 'Not logged in' } }, 401);
      }
      if (url === '/api/v1/auth/config') {
        return jsonResponse({
          registration_enabled: false,
          has_users: true,
          public_url: 'http://127.0.0.1:8200',
        });
      }
      if (url === '/api/v1/auth/login') {
        return jsonResponse(
          { error: { code: 'invalid_credentials', message: '用户名或密码错误' } },
          401,
        );
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderWithProviders(<App queryClient={createTestQueryClient()} />);

    expect(await screen.findByText('登录 MemVault')).toBeInTheDocument();
    expect(screen.getByText('当前实例已关闭公开注册。')).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: '注册' })).not.toBeInTheDocument();

    await user.type(screen.getByLabelText('用户名'), 'owner');
    await user.type(screen.getByLabelText('密码'), 'wrongpass123');
    await user.click(screen.getByRole('button', { name: '登录' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('用户名或密码错误');
  });

  it('validates username pattern and password length when registration is enabled', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/auth/me') {
        return jsonResponse({ error: { code: 'unauthorized', message: 'Unauthorized' } }, 401);
      }
      if (url === '/api/v1/auth/config') {
        return jsonResponse({
          registration_enabled: true,
          has_users: true,
          public_url: 'http://127.0.0.1:8200',
        });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderWithProviders(<App queryClient={createTestQueryClient()} />);

    const registerTab = await screen.findByRole('tab', { name: '注册' });
    await user.click(registerTab);

    await user.type(screen.getByLabelText('用户名'), 'bad user!');
    await user.type(screen.getByLabelText('密码'), 'short');
    await user.type(screen.getByLabelText('确认密码'), 'short');
    await user.click(screen.getByRole('button', { name: '创建并进入' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('用户名需为 3–40 位');
  });

  it('revalidates session on protected 401 and clears private cache when expired', async () => {
    let meValid = true;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/auth/me') {
        return meValid
          ? jsonResponse({
              user: { id: 'usr_1', username: 'owner', created_at: '2026-12-29T00:00:00Z' },
            })
          : jsonResponse({ error: { code: 'unauthorized', message: 'Expired' } }, 401);
      }
      if (url === '/api/v1/auth/config') {
        return jsonResponse({
          registration_enabled: false,
          has_users: true,
          public_url: 'http://127.0.0.1:8200',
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
        meValid = false;
        return jsonResponse({ error: { code: 'unauthorized', message: 'Expired' } }, 401);
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = createTestQueryClient();
    client.setQueryData(['tokens'], { items: [{ id: 'tok_private' }] });
    renderWithProviders(<App queryClient={client} />, client);

    expect(await screen.findByText('登录 MemVault')).toBeInTheDocument();
    expect(await screen.findByText('登录已过期，请重新登录')).toBeInTheDocument();
    expect(client.getQueryData(['tokens'])).toBeUndefined();
    expect(client.getQueryData(['memories'])).toBeUndefined();
  });

  it('keeps session and shows retryable error banner when logout returns 503', async () => {
    const user = userEvent.setup();
    let logoutStatus = 503;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/auth/me') {
        return jsonResponse({
          user: { id: 'usr_1', username: 'owner', created_at: '2026-12-29T00:00:00Z' },
        });
      }
      if (url === '/api/v1/auth/config') {
        return jsonResponse({
          registration_enabled: false,
          has_users: true,
          public_url: 'http://127.0.0.1:8200',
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
      if (url === '/api/v1/auth/logout' && init?.method === 'POST') {
        if (logoutStatus === 503) {
          return jsonResponse(
            { error: { code: 'service_unavailable', message: '服务暂不可用' } },
            503,
          );
        }
        return jsonResponse(null, 204);
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderWithProviders(<App queryClient={createTestQueryClient()} />);
    expect(await screen.findByText('记忆清单')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '退出登录' }));
    expect(await screen.findByText('退出登录失败：服务暂不可用')).toBeInTheDocument();
    expect(screen.getByText('记忆清单')).toBeInTheDocument();

    logoutStatus = 204;
    await user.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText('登录 MemVault')).toBeInTheDocument();
  });

  it('keeps session and private cache when /auth/me revalidation succeeds after a protected 401', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/auth/me') {
        return jsonResponse({
          user: { id: 'usr_1', username: 'owner', created_at: '2026-12-29T00:00:00Z' },
        });
      }
      if (url === '/api/v1/auth/config') {
        return jsonResponse({
          registration_enabled: false,
          has_users: true,
          public_url: 'http://127.0.0.1:8200',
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
        return jsonResponse({ error: { code: 'unauthorized', message: 'Endpoint rejected' } }, 401);
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = createTestQueryClient();
    client.setQueryData(['tokens'], { items: [{ id: 'tok_keep' }] });
    renderWithProviders(<App queryClient={client} />, client);

    expect(await screen.findByText('记忆清单')).toBeInTheDocument();
    await waitFor(() => {
      const meCalls = fetchMock.mock.calls.filter(([u]) => u === '/api/v1/auth/me');
      expect(meCalls.length).toBeGreaterThanOrEqual(2);
    });
    expect(screen.queryByText('登录 MemVault')).not.toBeInTheDocument();
    expect(client.getQueryData(['tokens'])).toEqual({ items: [{ id: 'tok_keep' }] });
  });

  it('ignores stale /auth/me 200 from account A after logout and login as B', async () => {
    const user = userEvent.setup();
    const userA = { id: 'usr_a', username: 'alice', created_at: '2026-12-29T00:00:00Z' };
    const userB = { id: 'usr_b', username: 'bob', created_at: '2026-12-29T00:05:00Z' };
    let meCallCount = 0;
    let resolveStaleMeA!: (res: Response) => void;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/auth/me') {
        meCallCount += 1;
        if (meCallCount === 1) {
          return jsonResponse({ user: userA });
        }
        return new Promise<Response>((resolve) => {
          resolveStaleMeA = resolve;
        });
      }
      if (url === '/api/v1/auth/config') {
        return jsonResponse({
          registration_enabled: false,
          has_users: true,
          public_url: 'http://127.0.0.1:8200',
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
        if (meCallCount === 1) {
          return jsonResponse({ error: { code: 'unauthorized', message: 'Check session' } }, 401);
        }
        return jsonResponse({ items: [], total: 0 });
      }
      if (url === '/api/v1/auth/logout' && init?.method === 'POST') {
        return jsonResponse(null, 204);
      }
      if (url === '/api/v1/auth/login' && init?.method === 'POST') {
        return jsonResponse({ user: userB });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = createTestQueryClient();
    renderWithProviders(<App queryClient={client} />, client);

    expect(await screen.findByText('alice')).toBeInTheDocument();
    await waitFor(() => expect(meCallCount).toBe(2));

    await user.click(screen.getByRole('button', { name: '退出登录' }));
    expect(await screen.findByText('登录 MemVault')).toBeInTheDocument();

    await user.type(screen.getByLabelText('用户名'), 'bob');
    await user.type(screen.getByLabelText('密码'), 'strongpass123');
    await user.click(screen.getByRole('button', { name: '登录' }));
    expect(await screen.findByText('bob')).toBeInTheDocument();

    // Late 200 response for A must not overwrite B's active identity.
    resolveStaleMeA(jsonResponse({ user: userA }));
    await waitFor(() => {
      expect(client.getQueryData(['auth', 'me'])).toEqual(userB);
    });
    expect(screen.getByText('bob')).toBeInTheDocument();
    expect(screen.queryByText('alice')).not.toBeInTheDocument();
  });

  it('ignores stale /auth/me 401 from account A after logout and login as B', async () => {
    const user = userEvent.setup();
    const userA = { id: 'usr_a', username: 'alice', created_at: '2026-12-29T00:00:00Z' };
    const userB = { id: 'usr_b', username: 'bob', created_at: '2026-12-29T00:05:00Z' };
    let meCallCount = 0;
    let resolveStaleMeA!: (res: Response) => void;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/auth/me') {
        meCallCount += 1;
        if (meCallCount === 1) {
          return jsonResponse({ user: userA });
        }
        return new Promise<Response>((resolve) => {
          resolveStaleMeA = resolve;
        });
      }
      if (url === '/api/v1/auth/config') {
        return jsonResponse({
          registration_enabled: false,
          has_users: true,
          public_url: 'http://127.0.0.1:8200',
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
        if (meCallCount === 1) {
          return jsonResponse({ error: { code: 'unauthorized', message: 'Check session' } }, 401);
        }
        return jsonResponse({ items: [], total: 0 });
      }
      if (url === '/api/v1/auth/logout' && init?.method === 'POST') {
        return jsonResponse(null, 204);
      }
      if (url === '/api/v1/auth/login' && init?.method === 'POST') {
        return jsonResponse({ user: userB });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = createTestQueryClient();
    renderWithProviders(<App queryClient={client} />, client);

    expect(await screen.findByText('alice')).toBeInTheDocument();
    await waitFor(() => expect(meCallCount).toBe(2));

    await user.click(screen.getByRole('button', { name: '退出登录' }));
    expect(await screen.findByText('登录 MemVault')).toBeInTheDocument();

    await user.type(screen.getByLabelText('用户名'), 'bob');
    await user.type(screen.getByLabelText('密码'), 'strongpass123');
    await user.click(screen.getByRole('button', { name: '登录' }));
    expect(await screen.findByText('bob')).toBeInTheDocument();
    client.setQueryData(['tokens'], { items: [{ id: 'tok_bob' }] });

    // Late 401 response for A must not kick B out or wipe B's private cache.
    resolveStaleMeA(jsonResponse({ error: { code: 'unauthorized', message: 'Expired A' } }, 401));
    await Promise.resolve();
    await Promise.resolve();

    expect(screen.getByText('bob')).toBeInTheDocument();
    expect(screen.queryByText('登录 MemVault')).not.toBeInTheDocument();
    expect(screen.queryByText('登录已过期，请重新登录')).not.toBeInTheDocument();
    expect(client.getQueryData(['tokens'])).toEqual({ items: [{ id: 'tok_bob' }] });
  });

  it('clears private cache and remounts private views when /auth/me revalidation switches user ID', async () => {
    const user = userEvent.setup();
    const userA = { id: 'usr_a', username: 'alice', created_at: '2026-12-29T00:00:00Z' };
    const userB = { id: 'usr_b', username: 'bob', created_at: '2026-12-29T00:05:00Z' };
    const aliceMemory = {
      id: 'mem_alice_01',
      ref: 'M-1',
      scope: 'global',
      category: 'decision',
      title: 'Alice 私有决策',
      content: '仅 Alice 可见内容',
      tags: [],
      pinned: false,
      status: 'active',
      superseded_by: null,
      archive_reason: null,
      has_embedding: true,
      embedding_model: 'Qwen3-Embedding-0.6B',
      created_at: '2026-12-28T10:00:00Z',
      updated_at: '2026-12-29T01:00:00Z',
    };
    const bobMemory = {
      ...aliceMemory,
      id: 'mem_bob_01',
      title: 'Bob 专属记忆',
      content: '仅 Bob 可见内容',
    };
    let activeUser = userA;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/auth/me') {
        return jsonResponse({ user: activeUser });
      }
      if (url === '/api/v1/auth/config') {
        return jsonResponse({
          registration_enabled: false,
          has_users: true,
          public_url: 'http://127.0.0.1:8200',
        });
      }
      if (url === '/api/v1/taxonomy') {
        return jsonResponse({
          scopes: [{ scope: 'global', active_count: 1, total_count: 1 }],
          categories: [{ category: 'decision', count: 1 }],
          tags: [],
          status_counts: { active: 1, superseded: 0, archived: 0 },
          pinned: [],
        });
      }
      if (url.startsWith('/api/v1/memories?')) {
        const parsed = new URL(url, 'http://localhost');
        if (parsed.searchParams.get('status') === 'archived' && activeUser.id === 'usr_a') {
          activeUser = userB;
          return jsonResponse({ error: { code: 'unauthorized', message: 'Switched' } }, 401);
        }
        return jsonResponse({
          items: [activeUser.id === 'usr_a' ? aliceMemory : bobMemory],
          total: 1,
        });
      }
      if (url === `/api/v1/memories/${aliceMemory.id}`) {
        return jsonResponse({
          memory: aliceMemory,
          revisions: [],
          supersedes: [],
          superseded_by_memory: null,
        });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = createTestQueryClient();
    client.setQueryData(['tokens'], { items: [{ id: 'tok_alice' }] });
    renderWithProviders(<App queryClient={client} />, client);

    expect(await screen.findByText('alice')).toBeInTheDocument();
    await user.click(await screen.findByRole('option', { name: /Alice 私有决策/ }));
    expect(await screen.findByText('仅 Alice 可见内容')).toBeInTheDocument();

    // Switch filter to trigger a protected 401 while /auth/me now reports user B.
    await user.click(screen.getByRole('button', { name: /已归档/ }));

    expect(await screen.findByText('bob')).toBeInTheDocument();
    expect(await screen.findByRole('option', { name: /Bob 专属记忆/ })).toBeInTheDocument();
    expect(screen.queryByText('仅 Alice 可见内容')).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Alice 私有决策' })).not.toBeInTheDocument();
    expect(client.getQueryData(['memory', aliceMemory.id])).toBeUndefined();
    expect(client.getQueryData(['tokens'])).toBeUndefined();
  });

  it('clears previous private cache before showing user B when reconnect /auth/me switches accounts', async () => {
    const userA = { id: 'usr_a', username: 'alice', created_at: '2026-12-29T00:00:00Z' };
    const userB = { id: 'usr_b', username: 'bob', created_at: '2026-12-29T00:05:00Z' };
    const aliceMemories = Array.from({ length: 100 }, (_, idx) => ({
      id: `mem_alice_${String(idx + 1).padStart(3, '0')}`,
      ref: `M-${idx + 1}`,
      scope: 'global',
      category: 'decision',
      title: `Alice 私有记忆 #${idx + 1}`,
      content: '仅 Alice 可见内容',
      tags: [],
      pinned: false,
      status: 'active',
      superseded_by: null,
      archive_reason: null,
      has_embedding: true,
      embedding_model: 'Qwen3-Embedding-0.6B',
      created_at: '2026-12-28T10:00:00Z',
      updated_at: '2026-12-29T01:00:00Z',
    }));
    const bobMemory = {
      ...aliceMemories[0]!,
      id: 'mem_bob_001',
      title: 'Bob 专属记忆 #1',
      content: '仅 Bob 可见内容',
    };
    let activeUser = userA;
    let deferBobList = false;
    const pendingBobListResolvers: Array<(res: Response) => void> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/auth/me') {
        return jsonResponse({ user: activeUser });
      }
      if (url === '/api/v1/auth/config') {
        return jsonResponse({
          registration_enabled: false,
          has_users: true,
          public_url: 'http://127.0.0.1:8200',
        });
      }
      if (url === '/api/v1/taxonomy') {
        return jsonResponse({
          scopes: [{ scope: 'global', active_count: activeUser.id === 'usr_a' ? 100 : 1, total_count: activeUser.id === 'usr_a' ? 100 : 1 }],
          categories: [{ category: 'decision', count: activeUser.id === 'usr_a' ? 100 : 1 }],
          tags: [],
          status_counts: { active: activeUser.id === 'usr_a' ? 100 : 1, superseded: 0, archived: 0 },
          pinned: [],
        });
      }
      if (url.startsWith('/api/v1/memories?')) {
        if (activeUser.id === 'usr_b' && deferBobList) {
          return new Promise<Response>((resolve) => {
            pendingBobListResolvers.push(resolve);
          });
        }
        return jsonResponse({
          items: activeUser.id === 'usr_a' ? aliceMemories : [bobMemory],
          total: activeUser.id === 'usr_a' ? aliceMemories.length : 1,
        });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = createTestQueryClient();
    client.setQueryData(['tokens'], { items: [{ id: 'tok_alice' }] });
    renderWithProviders(<App queryClient={client} />, client);

    expect(await screen.findByText('alice')).toBeInTheDocument();
    expect(await screen.findByText('Alice 私有记忆 #1')).toBeInTheDocument();
    expect(screen.getAllByRole('option')).toHaveLength(100);

    // Switch session to B, mark /auth/me stale without refetching yet, and simulate network reconnect with B's list deferred.
    activeUser = userB;
    deferBobList = true;
    await client.invalidateQueries({ queryKey: AUTH_ME_QUERY_KEY, refetchType: 'none' });
    await act(async () => {
      window.dispatchEvent(new Event('offline'));
      window.dispatchEvent(new Event('online'));
    });

    expect(await screen.findByText('bob')).toBeInTheDocument();
    expect(await screen.findByText('会话账号已变更，已重新加载')).toBeInTheDocument();
    expect(screen.queryByText('Alice 私有记忆 #1')).not.toBeInTheDocument();
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    expect(client.getQueryData(['tokens'])).toBeUndefined();

    // Once B's deferred list resolves, B's own memories render.
    await act(async () => {
      for (const resolve of pendingBobListResolvers) {
        resolve(jsonResponse({ items: [bobMemory], total: 1 }));
      }
    });
    expect(await screen.findByRole('option', { name: /Bob 专属记忆 #1/ })).toBeInTheDocument();
    expect(screen.queryByText('Alice 私有记忆 #1')).not.toBeInTheDocument();
  });

  it('clears private cache and logs out when reconnect /auth/me returns 401', async () => {
    const userA = { id: 'usr_a', username: 'alice', created_at: '2026-12-29T00:00:00Z' };
    let sessionValid = true;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/auth/me') {
        return sessionValid
          ? jsonResponse({ user: userA })
          : jsonResponse({ error: { code: 'unauthorized', message: 'Expired' } }, 401);
      }
      if (url === '/api/v1/auth/config') {
        return jsonResponse({
          registration_enabled: false,
          has_users: true,
          public_url: 'http://127.0.0.1:8200',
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
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = createTestQueryClient();
    client.setQueryData(['tokens'], { items: [{ id: 'tok_alice_private' }] });
    renderWithProviders(<App queryClient={client} />, client);

    expect(await screen.findByText('alice')).toBeInTheDocument();
    sessionValid = false;
    await client.invalidateQueries({ queryKey: AUTH_ME_QUERY_KEY, refetchType: 'none' });
    await act(async () => {
      window.dispatchEvent(new Event('offline'));
      window.dispatchEvent(new Event('online'));
    });

    expect(await screen.findByText('登录 MemVault')).toBeInTheDocument();
    expect(await screen.findByText('登录已过期，请重新登录')).toBeInTheDocument();
    expect(client.getQueryData(['tokens'])).toBeUndefined();
  });

  it('fails offline writes without queuing them and never replays account A draft under account B on reconnect', async () => {
    const user = userEvent.setup();
    const userA = { id: 'usr_a', username: 'alice', created_at: '2026-12-29T00:00:00Z' };
    const userB = { id: 'usr_b', username: 'bob', created_at: '2026-12-29T00:05:00Z' };
    const aliceMemory = {
      id: 'mem_alice_01',
      ref: 'M-1',
      scope: 'global',
      category: 'decision',
      title: 'Alice 现有记忆',
      content: '仅 Alice 可见',
      tags: [],
      pinned: false,
      status: 'active',
      superseded_by: null,
      archive_reason: null,
      has_embedding: true,
      embedding_model: 'Qwen3-Embedding-0.6B',
      created_at: '2026-12-28T10:00:00Z',
      updated_at: '2026-12-29T01:00:00Z',
    };
    const bobMemory = {
      ...aliceMemory,
      id: 'mem_bob_01',
      title: 'Bob 专属记忆',
      content: '仅 Bob 可见',
    };
    let activeUser = userA;
    let createPostCount = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/auth/me') {
        return jsonResponse({ user: activeUser });
      }
      if (url === '/api/v1/auth/config') {
        return jsonResponse({
          registration_enabled: false,
          has_users: true,
          public_url: 'http://127.0.0.1:8200',
        });
      }
      if (url === '/api/v1/taxonomy') {
        return jsonResponse({
          scopes: [{ scope: 'global', active_count: 1, total_count: 1 }],
          categories: [{ category: 'decision', count: 1 }],
          tags: [],
          status_counts: { active: 1, superseded: 0, archived: 0 },
          pinned: [],
        });
      }
      if (url.startsWith('/api/v1/memories') && init?.method === 'POST') {
        createPostCount += 1;
        return jsonResponse(
          { memory: { ...bobMemory, id: 'mem_leaked' }, embedding_status: 'ok' },
          201,
        );
      }
      if (url.startsWith('/api/v1/memories?')) {
        return jsonResponse({
          items: [activeUser.id === 'usr_a' ? aliceMemory : bobMemory],
          total: 1,
        });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    // Deliberately pass a QueryClient without mutations.networkMode='always' to verify per-mutation protection.
    const client = createTestQueryClient();
    renderWithProviders(<App queryClient={client} />, client);

    expect(await screen.findByText('alice')).toBeInTheDocument();
    expect(await screen.findByRole('option', { name: /Alice 现有记忆/ })).toBeInTheDocument();

    await user.click(screen.getAllByRole('button', { name: /新建记忆/ })[0]!);
    const titleInput = screen.getByLabelText('标题');
    const contentInput = screen.getByLabelText('正文 (Markdown)');
    await user.type(titleInput, 'Alice 离线草稿');
    await user.type(contentInput, '绝不能写入 Bob 账号');

    try {
      await act(async () => {
        window.dispatchEvent(new Event('offline'));
      });

      await user.click(screen.getByRole('button', { name: '保存记忆' }));

      expect(await screen.findByRole('alert')).toHaveTextContent(
        '当前处于离线状态，请求未发送，请恢复网络后重试',
      );
      expect(createPostCount).toBe(0);
      expect(titleInput).not.toBeDisabled();
      expect(titleInput).toHaveValue('Alice 离线草稿');
      expect(contentInput).toHaveValue('绝不能写入 Bob 账号');
      expect(screen.getByRole('button', { name: '保存记忆' })).not.toBeDisabled();
      expect(client.getMutationCache().getAll().some((m) => m.state.isPaused)).toBe(false);

      activeUser = userB;
    } finally {
      await act(async () => {
        window.dispatchEvent(new Event('online'));
      });
    }

    expect(await screen.findByText('bob')).toBeInTheDocument();
    expect(await screen.findByText('会话账号已变更，已重新加载')).toBeInTheDocument();
    expect(await screen.findByRole('option', { name: /Bob 专属记忆/ })).toBeInTheDocument();
    expect(screen.queryByDisplayValue('Alice 离线草稿')).not.toBeInTheDocument();
    expect(createPostCount).toBe(0);
  });

  it('blocks reconnect private reads and writes until slow /auth/me resolves (never shows B list under A)', async () => {
    const userA = { id: 'usr_a', username: 'alice', created_at: '2026-12-29T00:00:00Z' };
    const userB = { id: 'usr_b', username: 'bob', created_at: '2026-12-29T00:05:00Z' };
    const aliceMemory = {
      id: 'mem_alice_01',
      ref: 'M-1',
      scope: 'global',
      category: 'decision',
      title: 'Alice 私有记忆 #1',
      content: '仅 Alice 可见内容',
      tags: [],
      pinned: false,
      status: 'active',
      superseded_by: null,
      archive_reason: null,
      has_embedding: true,
      embedding_model: 'Qwen3-Embedding-0.6B',
      created_at: '2026-12-28T10:00:00Z',
      updated_at: '2026-12-29T01:00:00Z',
    };
    const bobMemory = {
      ...aliceMemory,
      id: 'mem_bob_01',
      title: 'Bob 专属记忆 #1',
      content: '仅 Bob 可见内容',
    };

    let activeUser = userA;
    let meCalls = 0;
    let postCalls = 0;
    let deferMe = false;
    let resolveDeferredMe!: (res: Response) => void;
    const callLog: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/auth/me') {
        meCalls += 1;
        callLog.push(`me:${meCalls}`);
        if (deferMe) {
          return new Promise<Response>((resolve) => {
            resolveDeferredMe = resolve;
          });
        }
        return jsonResponse({ user: activeUser });
      }
      if (url === '/api/v1/auth/config') {
        return jsonResponse({
          registration_enabled: false,
          has_users: true,
          public_url: 'http://127.0.0.1:8200',
        });
      }
      if (url === '/api/v1/taxonomy') {
        callLog.push(`taxonomy:${activeUser.id}`);
        return jsonResponse({
          scopes: [{ scope: 'global', active_count: 1, total_count: 1 }],
          categories: [{ category: 'decision', count: 1 }],
          tags: [],
          status_counts: { active: 1, superseded: 0, archived: 0 },
          pinned: [],
        });
      }
      if (url.startsWith('/api/v1/memories') && init?.method === 'POST') {
        postCalls += 1;
        callLog.push(`post:${activeUser.id}`);
        return jsonResponse({ memory: bobMemory, embedding_status: 'ok' }, 201);
      }
      if (url.startsWith('/api/v1/memories?')) {
        callLog.push(`memories:${activeUser.id}`);
        return jsonResponse({
          items: [activeUser.id === 'usr_a' ? aliceMemory : bobMemory],
          total: 1,
        });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = createTestQueryClient();
    renderWithProviders(<App queryClient={client} />, client);

    expect(await screen.findByText('alice')).toBeInTheDocument();
    expect(await screen.findByRole('option', { name: /Alice 私有记忆 #1/ })).toBeInTheDocument();

    // Switch session cookie to B while /auth/me is still fresh (not invalidated) and slow on reconnect.
    activeUser = userB;
    deferMe = true;
    await act(async () => {
      window.dispatchEvent(new Event('offline'));
      window.dispatchEvent(new Event('online'));
    });

    await waitFor(() => expect(meCalls).toBe(2));

    // Any protected write invoked during the slow /auth/me window must wait and abort on account switch.
    const pendingWrite = api
      .createMemory({
        scope: 'global',
        category: 'decision',
        title: 'Should never post',
        content: 'Blocked until identity verified',
        tags: [],
        pinned: false,
      })
      .then(
        () => 'resolved',
        (err: unknown) => (err instanceof Error ? err.message : String(err)),
      );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(callLog).not.toContain('memories:usr_b');
    expect(postCalls).toBe(0);
    expect(screen.queryByText('Bob 专属记忆 #1')).not.toBeInTheDocument();
    expect(screen.getByText('alice')).toBeInTheDocument();

    deferMe = false;
    await act(async () => {
      resolveDeferredMe(jsonResponse({ user: userB }));
    });

    expect(await pendingWrite).toBe('会话已变更，请求已取消');
    expect(postCalls).toBe(0);
    expect(await screen.findByText('bob')).toBeInTheDocument();
    expect(await screen.findByRole('option', { name: /Bob 专属记忆 #1/ })).toBeInTheDocument();
    expect(screen.queryByText('Alice 私有记忆 #1')).not.toBeInTheDocument();
    expect(callLog.indexOf('me:2')).toBeGreaterThan(-1);
    expect(callLog.indexOf('memories:usr_b')).toBeGreaterThan(callLog.indexOf('me:2'));
  });

  it('gates concurrent private list refetch while an online /auth/me revalidation is slow', async () => {
    const userA = { id: 'usr_a', username: 'alice', created_at: '2026-12-29T00:00:00Z' };
    const userB = { id: 'usr_b', username: 'bob', created_at: '2026-12-29T00:05:00Z' };
    const aliceMemory = {
      id: 'mem_alice_01',
      ref: 'M-1',
      scope: 'global',
      category: 'decision',
      title: 'Alice 私有记忆 #1',
      content: '仅 Alice 可见内容',
      tags: [],
      pinned: false,
      status: 'active',
      superseded_by: null,
      archive_reason: null,
      has_embedding: true,
      embedding_model: 'Qwen3-Embedding-0.6B',
      created_at: '2026-12-28T10:00:00Z',
      updated_at: '2026-12-29T01:00:00Z',
    };
    const bobMemory = {
      ...aliceMemory,
      id: 'mem_bob_01',
      title: 'Bob 专属记忆 #1',
      content: '仅 Bob 可见内容',
    };

    let activeUser = userA;
    let meCalls = 0;
    let deferMe = false;
    let resolveDeferredMe!: (res: Response) => void;
    const callLog: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/auth/me') {
        meCalls += 1;
        callLog.push(`me:${meCalls}`);
        if (deferMe) {
          return new Promise<Response>((resolve) => {
            resolveDeferredMe = resolve;
          });
        }
        return jsonResponse({ user: activeUser });
      }
      if (url === '/api/v1/auth/config') {
        return jsonResponse({
          registration_enabled: false,
          has_users: true,
          public_url: 'http://127.0.0.1:8200',
        });
      }
      if (url === '/api/v1/taxonomy') {
        return jsonResponse({
          scopes: [{ scope: 'global', active_count: 1, total_count: 1 }],
          categories: [{ category: 'decision', count: 1 }],
          tags: [],
          status_counts: { active: 1, superseded: 0, archived: 0 },
          pinned: [],
        });
      }
      if (url.startsWith('/api/v1/memories?')) {
        callLog.push(`memories:${activeUser.id}`);
        return jsonResponse({
          items: [activeUser.id === 'usr_a' ? aliceMemory : bobMemory],
          total: 1,
        });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = createTestQueryClient();
    renderWithProviders(<App queryClient={client} />, client);

    expect(await screen.findByText('alice')).toBeInTheDocument();
    expect(await screen.findByRole('option', { name: /Alice 私有记忆 #1/ })).toBeInTheDocument();

    activeUser = userB;
    deferMe = true;
    await act(async () => {
      void client.invalidateQueries({ queryKey: AUTH_ME_QUERY_KEY });
      void client.invalidateQueries({ queryKey: ['memories'] });
    });

    await waitFor(() => expect(meCalls).toBe(2));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(callLog).not.toContain('memories:usr_b');
    expect(screen.queryByText('Bob 专属记忆 #1')).not.toBeInTheDocument();
    expect(screen.getByText('alice')).toBeInTheDocument();

    deferMe = false;
    await act(async () => {
      resolveDeferredMe(jsonResponse({ user: userB }));
    });

    expect(await screen.findByText('bob')).toBeInTheDocument();
    expect(await screen.findByRole('option', { name: /Bob 专属记忆 #1/ })).toBeInTheDocument();
    expect(screen.queryByText('Alice 私有记忆 #1')).not.toBeInTheDocument();
    expect(callLog.indexOf('memories:usr_b')).toBeGreaterThan(callLog.indexOf('me:2'));
  });

  it('keeps reconnect gate closed when /auth/me returns 503 and unblocks after retry succeeds', async () => {
    const user = userEvent.setup();
    const userA = { id: 'usr_a', username: 'alice', created_at: '2026-12-29T00:00:00Z' };
    const aliceMemory = {
      id: 'mem_alice_01',
      ref: 'M-1',
      scope: 'global',
      category: 'decision',
      title: 'Alice 私有记忆 #1',
      content: '仅 Alice 可见内容',
      tags: [],
      pinned: false,
      status: 'active',
      superseded_by: null,
      archive_reason: null,
      has_embedding: true,
      embedding_model: 'Qwen3-Embedding-0.6B',
      created_at: '2026-12-28T10:00:00Z',
      updated_at: '2026-12-29T01:00:00Z',
    };
    let meStatus = 200;
    let reconnectMemoriesCalls = 0;
    let inReconnect = false;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/auth/me') {
        if (meStatus === 503) {
          return jsonResponse(
            { error: { code: 'service_unavailable', message: '服务暂不可用' } },
            503,
          );
        }
        return jsonResponse({ user: userA });
      }
      if (url === '/api/v1/auth/config') {
        return jsonResponse({
          registration_enabled: false,
          has_users: true,
          public_url: 'http://127.0.0.1:8200',
        });
      }
      if (url === '/api/v1/taxonomy') {
        return jsonResponse({
          scopes: [{ scope: 'global', active_count: 1, total_count: 1 }],
          categories: [{ category: 'decision', count: 1 }],
          tags: [],
          status_counts: { active: 1, superseded: 0, archived: 0 },
          pinned: [],
        });
      }
      if (url.startsWith('/api/v1/memories?')) {
        if (inReconnect) {
          reconnectMemoriesCalls += 1;
        }
        return jsonResponse({ items: [aliceMemory], total: 1 });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = createTestQueryClient();
    renderWithProviders(<App queryClient={client} />, client);

    expect(await screen.findByText('alice')).toBeInTheDocument();
    expect(await screen.findByRole('option', { name: /Alice 私有记忆 #1/ })).toBeInTheDocument();

    meStatus = 503;
    inReconnect = true;
    await client.invalidateQueries({ queryKey: AUTH_ME_QUERY_KEY, refetchType: 'none' });
    await act(async () => {
      window.dispatchEvent(new Event('offline'));
      window.dispatchEvent(new Event('online'));
    });

    expect(await screen.findByText('服务暂不可用')).toBeInTheDocument();
    expect(reconnectMemoriesCalls).toBe(0);

    meStatus = 200;
    await user.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText('alice')).toBeInTheDocument();
    expect(await screen.findByRole('option', { name: /Alice 私有记忆 #1/ })).toBeInTheDocument();
  });

  it('rejects waiting protected reads and writes on 401 -> /auth/me 503 and unblocks only after verification succeeds', async () => {
    const user = userEvent.setup();
    const userA = { id: 'usr_a', username: 'alice', created_at: '2026-12-29T00:00:00Z' };
    const aliceMemory = {
      id: 'mem_alice_01',
      ref: 'M-1',
      scope: 'global',
      category: 'decision',
      title: 'Alice 私有记忆 #1',
      content: '仅 Alice 可见内容',
      tags: [],
      pinned: false,
      status: 'active',
      superseded_by: null,
      archive_reason: null,
      has_embedding: true,
      embedding_model: 'Qwen3-Embedding-0.6B',
      created_at: '2026-12-28T10:00:00Z',
      updated_at: '2026-12-29T01:00:00Z',
    };

    let meMode: 'ok' | 'defer-503' | '503' = 'ok';
    let meCalls = 0;
    let resolveDeferredMe!: (res: Response) => void;
    let taxonomyCalls = 0;
    let memoriesReadCalls = 0;
    let memoriesPostCalls = 0;
    let return401OnMemories = false;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/auth/me') {
        meCalls += 1;
        if (meMode === 'defer-503') {
          return new Promise<Response>((resolve) => {
            resolveDeferredMe = resolve;
          });
        }
        if (meMode === '503') {
          return jsonResponse(
            { error: { code: 'service_unavailable', message: '服务暂不可用' } },
            503,
          );
        }
        return jsonResponse({ user: userA });
      }
      if (url === '/api/v1/auth/config') {
        return jsonResponse({
          registration_enabled: false,
          has_users: true,
          public_url: 'http://127.0.0.1:8200',
        });
      }
      if (url === '/api/v1/taxonomy') {
        taxonomyCalls += 1;
        return jsonResponse({
          scopes: [{ scope: 'global', active_count: 1, total_count: 1 }],
          categories: [{ category: 'decision', count: 1 }],
          tags: [],
          status_counts: { active: 1, superseded: 0, archived: 0 },
          pinned: [],
        });
      }
      if (url.startsWith('/api/v1/memories') && init?.method === 'POST') {
        memoriesPostCalls += 1;
        return jsonResponse({ memory: { ...aliceMemory, id: 'mem_alice_02' }, embedding_status: 'ok' }, 201);
      }
      if (url === '/api/v1/memories' || url.startsWith('/api/v1/memories?')) {
        memoriesReadCalls += 1;
        if (return401OnMemories) {
          return401OnMemories = false;
          return jsonResponse({ error: { code: 'unauthorized', message: 'Recheck session' } }, 401);
        }
        return jsonResponse({ items: [aliceMemory], total: 1 });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = createTestQueryClient();
    renderWithProviders(<App queryClient={client} />, client);

    expect(await screen.findByText('alice')).toBeInTheDocument();
    expect(await screen.findByRole('option', { name: /Alice 私有记忆 #1/ })).toBeInTheDocument();

    await user.click(screen.getAllByRole('button', { name: /新建记忆/ })[0]!);
    const titleInput = screen.getByLabelText('标题');
    const contentInput = screen.getByLabelText('正文 (Markdown)');
    await user.type(titleInput, 'Alice 未提交草稿');
    await user.type(contentInput, '401 后 503 不得丢失');

    const taxonomyBefore = taxonomyCalls;
    const memoriesReadBefore = memoriesReadCalls;
    const memoriesPostBefore = memoriesPostCalls;

    meMode = 'defer-503';
    return401OnMemories = true;
    await expect(api.listMemories()).rejects.toThrow('Recheck session');
    await waitFor(() => expect(meCalls).toBe(2));

    // Concurrent protected read and write must wait on the in-flight /auth/me revalidation.
    const waitingRead = api.getTaxonomy().then(
      () => 'resolved',
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );
    const waitingWrite = api
      .createMemory({
        scope: 'global',
        category: 'decision',
        title: 'Blocked write',
        content: 'Must not fire on 503',
        tags: [],
        pinned: false,
      })
      .then(
        () => 'resolved',
        (err: unknown) => (err instanceof Error ? err.message : String(err)),
      );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(taxonomyCalls).toBe(taxonomyBefore);
    expect(memoriesPostCalls).toBe(memoriesPostBefore);

    // Resolve the revalidation with 503: both waiting requests must fail without hitting protected endpoints.
    meMode = '503';
    await act(async () => {
      resolveDeferredMe(
        jsonResponse(
          { error: { code: 'service_unavailable', message: '服务暂不可用' } },
          503,
        ),
      );
    });

    expect(await waitingRead).toBe('服务暂不可用');
    expect(await waitingWrite).toBe('服务暂不可用');
    expect(taxonomyCalls).toBe(taxonomyBefore);
    expect(memoriesPostCalls).toBe(memoriesPostBefore);
    expect(screen.getByText('alice')).toBeInTheDocument();
    expect(titleInput).toHaveValue('Alice 未提交草稿');
    expect(contentInput).toHaveValue('401 后 503 不得丢失');

    const banner = await screen.findByRole('region', { name: '会话校验状态' });
    expect(within(banner).getByText('服务暂不可用')).toBeInTheDocument();

    // Subsequent protected reads must stay blocked while /auth/me still returns 503.
    let readWhileUnverified = '';
    await act(async () => {
      readWhileUnverified = await api.listMemories().then(
        () => 'resolved',
        (err: unknown) => (err instanceof Error ? err.message : String(err)),
      );
    });
    expect(readWhileUnverified).toBe('服务暂不可用');
    expect(meCalls).toBe(3);
    expect(memoriesReadCalls).toBe(memoriesReadBefore + 1);

    // Once /auth/me recovers to 200 for the same user, retry clears the banner and unblocks requests.
    meMode = 'ok';
    await user.click(within(banner).getByRole('button', { name: '重试' }));
    await waitFor(() => expect(meCalls).toBe(4));
    await waitFor(() => {
      expect(screen.queryByRole('region', { name: '会话校验状态' })).not.toBeInTheDocument();
    });
    expect(titleInput).toHaveValue('Alice 未提交草稿');
    expect(contentInput).toHaveValue('401 后 503 不得丢失');

    await expect(api.getTaxonomy()).resolves.toMatchObject({
      scopes: [{ scope: 'global', active_count: 1, total_count: 1 }],
    });
    expect(taxonomyCalls).toBe(taxonomyBefore + 1);
    await expect(
      api.createMemory({
        scope: 'global',
        category: 'decision',
        title: 'Allowed after verify',
        content: 'Identity confirmed',
        tags: [],
        pinned: false,
      }),
    ).resolves.toMatchObject({ embedding_status: 'ok' });
    expect(memoriesPostCalls).toBe(memoriesPostBefore + 1);
  });

  it('preserves unsaved draft across reconnect 503 and retry success for same account, while still clearing on 401 or account switch', async () => {
    const user = userEvent.setup();
    const userA = { id: 'usr_a', username: 'alice', created_at: '2026-12-29T00:00:00Z' };
    const userB = { id: 'usr_b', username: 'bob', created_at: '2026-12-29T00:05:00Z' };
    const aliceMemory = {
      id: 'mem_alice_01',
      ref: 'M-1',
      scope: 'global',
      category: 'decision',
      title: 'Alice 私有记忆 #1',
      content: '仅 Alice 可见内容',
      tags: [],
      pinned: false,
      status: 'active',
      superseded_by: null,
      archive_reason: null,
      has_embedding: true,
      embedding_model: 'Qwen3-Embedding-0.6B',
      created_at: '2026-12-28T10:00:00Z',
      updated_at: '2026-12-29T01:00:00Z',
    };
    const bobMemory = {
      ...aliceMemory,
      id: 'mem_bob_01',
      title: 'Bob 专属记忆 #1',
      content: '仅 Bob 可见内容',
    };

    let meBehavior: 'userA' | 'userB' | '401' | '503' = 'userA';
    let protectedReadCountDuringOutage = 0;
    let protectedPostCount = 0;
    let trackingOutage = false;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/auth/me') {
        if (meBehavior === '503') {
          return jsonResponse(
            { error: { code: 'service_unavailable', message: '服务暂不可用' } },
            503,
          );
        }
        if (meBehavior === '401') {
          return jsonResponse({ error: { code: 'unauthorized', message: 'Expired' } }, 401);
        }
        return jsonResponse({ user: meBehavior === 'userA' ? userA : userB });
      }
      if (url === '/api/v1/auth/config') {
        return jsonResponse({
          registration_enabled: false,
          has_users: true,
          public_url: 'http://127.0.0.1:8200',
        });
      }
      if (url === '/api/v1/taxonomy') {
        if (trackingOutage) {
          protectedReadCountDuringOutage += 1;
        }
        return jsonResponse({
          scopes: [{ scope: 'global', active_count: 1, total_count: 1 }],
          categories: [{ category: 'decision', count: 1 }],
          tags: [],
          status_counts: { active: 1, superseded: 0, archived: 0 },
          pinned: [],
        });
      }
      if (url.startsWith('/api/v1/memories') && init?.method === 'POST') {
        protectedPostCount += 1;
        return jsonResponse({ memory: aliceMemory, embedding_status: 'ok' }, 201);
      }
      if (url.startsWith('/api/v1/memories?')) {
        if (trackingOutage) {
          protectedReadCountDuringOutage += 1;
        }
        return jsonResponse({
          items: [meBehavior === 'userB' ? bobMemory : aliceMemory],
          total: 1,
        });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = createTestQueryClient();
    client.setQueryData(['tokens'], { items: [{ id: 'tok_alice' }] });
    renderWithProviders(<App queryClient={client} />, client);

    expect(await screen.findByText('alice')).toBeInTheDocument();
    expect(await screen.findByRole('option', { name: /Alice 私有记忆 #1/ })).toBeInTheDocument();

    await user.click(screen.getAllByRole('button', { name: /新建记忆/ })[0]!);
    const titleInput = screen.getByLabelText('标题');
    const contentInput = screen.getByLabelText('正文 (Markdown)');
    await user.type(titleInput, '重连期间草稿标题');
    await user.type(contentInput, '重连 503 后必须保留');

    // Stale /auth/me fails with 503 on reconnect: keep editor mounted and gate private requests.
    meBehavior = '503';
    trackingOutage = true;
    await client.invalidateQueries({ queryKey: AUTH_ME_QUERY_KEY, refetchType: 'none' });
    await act(async () => {
      window.dispatchEvent(new Event('offline'));
      window.dispatchEvent(new Event('online'));
    });

    const banner = await screen.findByRole('region', { name: '会话校验状态' });
    expect(within(banner).getByText('服务暂不可用')).toBeInTheDocument();
    expect(protectedReadCountDuringOutage).toBe(0);
    expect(screen.getByLabelText('标题')).toBe(titleInput);
    expect(titleInput).toHaveValue('重连期间草稿标题');
    expect(contentInput).toHaveValue('重连 503 后必须保留');

    // Saving while /auth/me is still failing must be blocked without sending POST or losing the draft.
    await user.click(screen.getByRole('button', { name: '保存记忆' }));
    await waitFor(() => expect(protectedPostCount).toBe(0));
    expect(titleInput).toHaveValue('重连期间草稿标题');
    expect(contentInput).toHaveValue('重连 503 后必须保留');

    // Retrying with the same user clears the error and preserves the exact editor instance and draft.
    meBehavior = 'userA';
    trackingOutage = false;
    await user.click(within(banner).getByRole('button', { name: '重试' }));
    await waitFor(() => {
      expect(screen.queryByRole('region', { name: '会话校验状态' })).not.toBeInTheDocument();
    });
    expect(screen.getByLabelText('标题')).toBe(titleInput);
    expect(titleInput).toHaveValue('重连期间草稿标题');
    expect(contentInput).toHaveValue('重连 503 后必须保留');

    // If a reconnect 503 retry later confirms account switch to B, cache and draft are wiped and remounted.
    meBehavior = '503';
    await client.invalidateQueries({ queryKey: AUTH_ME_QUERY_KEY, refetchType: 'none' });
    await act(async () => {
      window.dispatchEvent(new Event('offline'));
      window.dispatchEvent(new Event('online'));
    });
    const switchBanner = await screen.findByRole('region', { name: '会话校验状态' });
    meBehavior = 'userB';
    await user.click(within(switchBanner).getByRole('button', { name: '重试' }));

    expect(await screen.findByText('bob')).toBeInTheDocument();
    expect(await screen.findByRole('option', { name: /Bob 专属记忆 #1/ })).toBeInTheDocument();
    expect(screen.queryByDisplayValue('重连期间草稿标题')).not.toBeInTheDocument();
    expect(client.getQueryData(['tokens'])).toBeUndefined();

    // If a reconnect 503 retry later confirms 401 expiry, private cache and draft are wiped and AuthPage shows.
    await user.click(screen.getAllByRole('button', { name: /新建记忆/ })[0]!);
    await user.type(screen.getByLabelText('标题'), 'Bob 草稿');
    client.setQueryData(['tokens'], { items: [{ id: 'tok_bob' }] });

    meBehavior = '503';
    await client.invalidateQueries({ queryKey: AUTH_ME_QUERY_KEY, refetchType: 'none' });
    await act(async () => {
      window.dispatchEvent(new Event('offline'));
      window.dispatchEvent(new Event('online'));
    });
    const expireBanner = await screen.findByRole('region', { name: '会话校验状态' });
    meBehavior = '401';
    await user.click(within(expireBanner).getByRole('button', { name: '重试' }));

    expect(await screen.findByText('登录 MemVault')).toBeInTheDocument();
    expect(await screen.findByText('登录已过期，请重新登录')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('Bob 草稿')).not.toBeInTheDocument();
    expect(client.getQueryData(['tokens'])).toBeUndefined();
  });

  it('loads workspace automatically on initial StrictMode mount with healthy delayed /auth/me', async () => {
    const userA = { id: 'usr_a', username: 'alice', created_at: '2026-12-29T00:00:00Z' };
    const aliceMemory = {
      id: 'mem_alice_01',
      ref: 'M-1',
      scope: 'global',
      category: 'decision',
      title: 'StrictMode 首屏记忆',
      content: '健康 API 无需手动重试即可进入工作台',
      tags: [],
      pinned: false,
      status: 'active',
      superseded_by: null,
      archive_reason: null,
      has_embedding: true,
      embedding_model: 'Qwen3-Embedding-0.6B',
      created_at: '2026-12-28T10:00:00Z',
      updated_at: '2026-12-29T01:00:00Z',
    };

    let meCalls = 0;
    const meSignals: Array<AbortSignal | null | undefined> = [];
    let resolveMe!: (res: Response) => void;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/auth/me') {
        meCalls += 1;
        meSignals.push(init?.signal);
        return new Promise<Response>((resolve) => {
          resolveMe = resolve;
        });
      }
      if (url === '/api/v1/auth/config') {
        return jsonResponse({
          registration_enabled: false,
          has_users: true,
          public_url: 'http://127.0.0.1:8200',
        });
      }
      if (url === '/api/v1/taxonomy') {
        return jsonResponse({
          scopes: [{ scope: 'global', active_count: 1, total_count: 1 }],
          categories: [{ category: 'decision', count: 1 }],
          tags: [],
          status_counts: { active: 1, superseded: 0, archived: 0 },
          pinned: [],
        });
      }
      if (url.startsWith('/api/v1/memories?')) {
        return jsonResponse({ items: [aliceMemory], total: 1 });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = createTestQueryClient();
    render(
      <StrictMode>
        <App queryClient={client} />
      </StrictMode>,
    );

    await waitFor(() => expect(meCalls).toBe(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(meSignals[0]?.aborted).toBe(false);
    expect(screen.queryByText('请求已取消')).not.toBeInTheDocument();

    await act(async () => {
      resolveMe(jsonResponse({ user: userA }));
    });

    expect(await screen.findByText('记忆清单')).toBeInTheDocument();
    expect(await screen.findByRole('option', { name: /StrictMode 首屏记忆/ })).toBeInTheDocument();
    expect(screen.queryByText('请求已取消')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '重试' })).not.toBeInTheDocument();
    expect(meCalls).toBe(1);
  });

  it('aborts in-flight /auth/me on genuine unmount under StrictMode without mutating query cache', async () => {
    let meCalls = 0;
    const meSignals: Array<AbortSignal | null | undefined> = [];
    let resolveMe!: (res: Response) => void;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/auth/me') {
        meCalls += 1;
        meSignals.push(init?.signal);
        return new Promise<Response>((resolve) => {
          resolveMe = resolve;
        });
      }
      if (url === '/api/v1/auth/config') {
        return jsonResponse({
          registration_enabled: false,
          has_users: true,
          public_url: 'http://127.0.0.1:8200',
        });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = createTestQueryClient();
    const { unmount } = render(
      <StrictMode>
        <App queryClient={client} />
      </StrictMode>,
    );

    await waitFor(() => expect(meCalls).toBe(1));
    expect(meSignals[0]?.aborted).toBe(false);

    unmount();
    await act(async () => {
      await Promise.resolve();
    });
    expect(meSignals[0]?.aborted).toBe(true);

    await act(async () => {
      resolveMe(
        jsonResponse({
          user: { id: 'usr_a', username: 'alice', created_at: '2026-12-29T00:00:00Z' },
        }),
      );
    });
    expect(client.getQueryData(AUTH_ME_QUERY_KEY)).toBeUndefined();
  });

  it('shows AuthPage without spurious cancellation error when initial StrictMode /auth/me returns 401', async () => {
    let meCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/auth/me') {
        meCalls += 1;
        return jsonResponse({ error: { code: 'unauthorized', message: 'Not logged in' } }, 401);
      }
      if (url === '/api/v1/auth/config') {
        return jsonResponse({
          registration_enabled: false,
          has_users: true,
          public_url: 'http://127.0.0.1:8200',
        });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <StrictMode>
        <App queryClient={createTestQueryClient()} />
      </StrictMode>,
    );

    expect(await screen.findByText('登录 MemVault')).toBeInTheDocument();
    expect(screen.queryByText('请求已取消')).not.toBeInTheDocument();
    expect(meCalls).toBe(1);
  });

  it('recovers initial /auth/me on reconnect without caching null when interrupted by offline', async () => {
    const userA = { id: 'usr_a', username: 'alice', created_at: '2026-12-29T00:00:00Z' };
    const aliceMemory = {
      id: 'mem_alice_01',
      ref: 'M-1',
      scope: 'global',
      category: 'decision',
      title: '断网重连后恢复的记忆',
      content: '首次校验被中断后应在联网时重新校验',
      tags: [],
      pinned: false,
      status: 'active',
      superseded_by: null,
      archive_reason: null,
      has_embedding: true,
      embedding_model: 'Qwen3-Embedding-0.6B',
      created_at: '2026-12-28T10:00:00Z',
      updated_at: '2026-12-29T01:00:00Z',
    };

    let meCalls = 0;
    const meSignals: Array<AbortSignal | null | undefined> = [];
    let resolveFirstMe!: (res: Response) => void;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/auth/me') {
        meCalls += 1;
        meSignals.push(init?.signal);
        if (meCalls === 1) {
          return new Promise<Response>((resolve) => {
            resolveFirstMe = resolve;
          });
        }
        return jsonResponse({ user: userA });
      }
      if (url === '/api/v1/auth/config') {
        return jsonResponse({
          registration_enabled: false,
          has_users: true,
          public_url: 'http://127.0.0.1:8200',
        });
      }
      if (url === '/api/v1/taxonomy') {
        return jsonResponse({
          scopes: [{ scope: 'global', active_count: 1, total_count: 1 }],
          categories: [{ category: 'decision', count: 1 }],
          tags: [],
          status_counts: { active: 1, superseded: 0, archived: 0 },
          pinned: [],
        });
      }
      if (url.startsWith('/api/v1/memories?')) {
        return jsonResponse({ items: [aliceMemory], total: 1 });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = createTestQueryClient();
    renderWithProviders(<App queryClient={client} />, client);

    await waitFor(() => expect(meCalls).toBe(1));

    try {
      await act(async () => {
        window.dispatchEvent(new Event('offline'));
      });

      await waitFor(() => {
        expect(client.getQueryState(AUTH_ME_QUERY_KEY)?.status).toBe('error');
      });
      expect(meSignals[0]?.aborted).toBe(true);
      expect(client.getQueryData(AUTH_ME_QUERY_KEY)).toBeUndefined();
      expect(screen.queryByText('登录 MemVault')).not.toBeInTheDocument();
      expect(screen.getByText('当前处于离线状态，请恢复网络后重试')).toBeInTheDocument();

      // Even if the aborted first fetch ignores AbortSignal and responds 401 late, it must not poison cache.
      await act(async () => {
        resolveFirstMe(jsonResponse({ error: { code: 'unauthorized', message: 'Late 401' } }, 401));
      });
      expect(client.getQueryState(AUTH_ME_QUERY_KEY)?.status).toBe('error');
      expect(client.getQueryData(AUTH_ME_QUERY_KEY)).toBeUndefined();
    } finally {
      await act(async () => {
        window.dispatchEvent(new Event('online'));
      });
    }

    expect(await screen.findByText('记忆清单')).toBeInTheDocument();
    expect(await screen.findByRole('option', { name: /断网重连后恢复的记忆/ })).toBeInTheDocument();
    expect(meCalls).toBe(2);
    expect(client.getQueryData(AUTH_ME_QUERY_KEY)).toEqual(userA);
  });

  it('recovers initial /auth/me under StrictMode after synchronous offline/online flap', async () => {
    const userA = { id: 'usr_a', username: 'alice', created_at: '2026-12-29T00:00:00Z' };
    const aliceMemory = {
      id: 'mem_alice_01',
      ref: 'M-1',
      scope: 'global',
      category: 'decision',
      title: '瞬断恢复记忆',
      content: '同步断网重连不应卡在错误页或登录页',
      tags: [],
      pinned: false,
      status: 'active',
      superseded_by: null,
      archive_reason: null,
      has_embedding: true,
      embedding_model: 'Qwen3-Embedding-0.6B',
      created_at: '2026-12-28T10:00:00Z',
      updated_at: '2026-12-29T01:00:00Z',
    };

    let meCalls = 0;
    const meSignals: Array<AbortSignal | null | undefined> = [];
    let resolveSecondMe!: (res: Response) => void;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/auth/me') {
        meCalls += 1;
        meSignals.push(init?.signal);
        if (meCalls === 1) {
          return new Promise<Response>(() => {});
        }
        return new Promise<Response>((resolve) => {
          resolveSecondMe = resolve;
        });
      }
      if (url === '/api/v1/auth/config') {
        return jsonResponse({
          registration_enabled: false,
          has_users: true,
          public_url: 'http://127.0.0.1:8200',
        });
      }
      if (url === '/api/v1/taxonomy') {
        return jsonResponse({
          scopes: [{ scope: 'global', active_count: 1, total_count: 1 }],
          categories: [{ category: 'decision', count: 1 }],
          tags: [],
          status_counts: { active: 1, superseded: 0, archived: 0 },
          pinned: [],
        });
      }
      if (url.startsWith('/api/v1/memories?')) {
        return jsonResponse({ items: [aliceMemory], total: 1 });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = createTestQueryClient();
    render(
      <StrictMode>
        <App queryClient={client} />
      </StrictMode>,
    );

    await waitFor(() => expect(meCalls).toBe(1));

    await act(async () => {
      window.dispatchEvent(new Event('offline'));
      window.dispatchEvent(new Event('online'));
    });

    await waitFor(() => expect(meCalls).toBe(2));
    expect(meSignals[0]?.aborted).toBe(true);
    expect(meSignals[1]?.aborted).toBe(false);
    expect(client.getQueryData(AUTH_ME_QUERY_KEY)).toBeUndefined();
    expect(screen.queryByText('登录 MemVault')).not.toBeInTheDocument();

    await act(async () => {
      resolveSecondMe(jsonResponse({ user: userA }));
    });

    expect(await screen.findByText('记忆清单')).toBeInTheDocument();
    expect(await screen.findByRole('option', { name: /瞬断恢复记忆/ })).toBeInTheDocument();
    expect(meCalls).toBe(2);
  });

  it('shows AuthPage on reconnect 401 after offline interruption and does not re-poll /auth/me on later reconnects', async () => {
    let meCalls = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/auth/me') {
        meCalls += 1;
        if (meCalls === 1) {
          return new Promise<Response>(() => {});
        }
        return jsonResponse({ error: { code: 'unauthorized', message: 'Not logged in' } }, 401);
      }
      if (url === '/api/v1/auth/config') {
        return jsonResponse({
          registration_enabled: false,
          has_users: true,
          public_url: 'http://127.0.0.1:8200',
        });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = createTestQueryClient();
    renderWithProviders(<App queryClient={client} />, client);

    await waitFor(() => expect(meCalls).toBe(1));

    try {
      await act(async () => {
        window.dispatchEvent(new Event('offline'));
      });
      await waitFor(() => {
        expect(client.getQueryState(AUTH_ME_QUERY_KEY)?.status).toBe('error');
      });
      expect(client.getQueryData(AUTH_ME_QUERY_KEY)).toBeUndefined();
    } finally {
      await act(async () => {
        window.dispatchEvent(new Event('online'));
      });
    }

    expect(await screen.findByText('登录 MemVault')).toBeInTheDocument();
    expect(client.getQueryState(AUTH_ME_QUERY_KEY)?.status).toBe('success');
    expect(client.getQueryData(AUTH_ME_QUERY_KEY)).toBeNull();
    expect(meCalls).toBe(2);

    // Once server confirms unauthenticated (401), subsequent offline/online cycles stay quiet on AuthPage.
    try {
      await act(async () => {
        window.dispatchEvent(new Event('offline'));
      });
    } finally {
      await act(async () => {
        window.dispatchEvent(new Event('online'));
      });
    }
    await act(async () => {
      await Promise.resolve();
    });
    expect(meCalls).toBe(2);
    expect(screen.getByText('登录 MemVault')).toBeInTheDocument();
  });

  it('survives repeated offline/online interruptions during initial /auth/me before entering workspace', async () => {
    const userA = { id: 'usr_a', username: 'alice', created_at: '2026-12-29T00:00:00Z' };
    let meCalls = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/auth/me') {
        meCalls += 1;
        if (meCalls < 3) {
          return new Promise<Response>(() => {});
        }
        return jsonResponse({ user: userA });
      }
      if (url === '/api/v1/auth/config') {
        return jsonResponse({
          registration_enabled: false,
          has_users: true,
          public_url: 'http://127.0.0.1:8200',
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
      if (url.startsWith('/api/v1/memories?')) {
        return jsonResponse({ items: [], total: 0 });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = createTestQueryClient();
    renderWithProviders(<App queryClient={client} />, client);

    await waitFor(() => expect(meCalls).toBe(1));

    try {
      await act(async () => {
        window.dispatchEvent(new Event('offline'));
      });
      await waitFor(() => expect(client.getQueryState(AUTH_ME_QUERY_KEY)?.status).toBe('error'));
      await act(async () => {
        window.dispatchEvent(new Event('online'));
      });
      await waitFor(() => expect(meCalls).toBe(2));

      await act(async () => {
        window.dispatchEvent(new Event('offline'));
      });
      await waitFor(() => expect(client.getQueryState(AUTH_ME_QUERY_KEY)?.status).toBe('error'));
      expect(client.getQueryData(AUTH_ME_QUERY_KEY)).toBeUndefined();
    } finally {
      await act(async () => {
        window.dispatchEvent(new Event('online'));
      });
    }

    expect(await screen.findByText('记忆清单')).toBeInTheDocument();
    expect(meCalls).toBe(3);
    expect(client.getQueryData(AUTH_ME_QUERY_KEY)).toEqual(userA);
  });

  it('recovers initial /auth/me on first online event after cold start with navigator.onLine=false', async () => {
    const userA = { id: 'usr_a', username: 'alice', created_at: '2026-12-29T00:00:00Z' };
    const aliceMemory = {
      id: 'mem_alice_01',
      ref: 'M-1',
      scope: 'global',
      category: 'decision',
      title: '离线冷启动恢复记忆',
      content: '挂载前已离线时，恢复联网应自动发出 /auth/me 并进入工作台',
      tags: [],
      pinned: false,
      status: 'active',
      superseded_by: null,
      archive_reason: null,
      has_embedding: true,
      embedding_model: 'Qwen3-Embedding-0.6B',
      created_at: '2026-12-28T10:00:00Z',
      updated_at: '2026-12-29T01:00:00Z',
    };

    const originalOnLine = Object.getOwnPropertyDescriptor(navigator, 'onLine');
    let isOnline = false;
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      get: () => isOnline,
    });
    onlineManager.setOnline(true);

    let meCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/auth/me') {
        meCalls += 1;
        return jsonResponse({ user: userA });
      }
      if (url === '/api/v1/auth/config') {
        return jsonResponse({
          registration_enabled: false,
          has_users: true,
          public_url: 'http://127.0.0.1:8200',
        });
      }
      if (url === '/api/v1/taxonomy') {
        return jsonResponse({
          scopes: [{ scope: 'global', active_count: 1, total_count: 1 }],
          categories: [{ category: 'decision', count: 1 }],
          tags: [],
          status_counts: { active: 1, superseded: 0, archived: 0 },
          pinned: [],
        });
      }
      if (url.startsWith('/api/v1/memories?')) {
        return jsonResponse({ items: [aliceMemory], total: 1 });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = createTestQueryClient();
    try {
      expect(onlineManager.isOnline()).toBe(true);
      renderWithProviders(<App queryClient={client} />, client);

      expect(await screen.findByText('当前处于离线状态，请恢复网络后重试')).toBeInTheDocument();
      expect(screen.queryByText('登录 MemVault')).not.toBeInTheDocument();
      expect(meCalls).toBe(0);
      expect(onlineManager.isOnline()).toBe(false);
      expect(client.getQueryState(AUTH_ME_QUERY_KEY)?.status).toBe('error');
      expect(client.getQueryData(AUTH_ME_QUERY_KEY)).toBeUndefined();

      await act(async () => {
        isOnline = true;
        window.dispatchEvent(new Event('online'));
      });

      expect(await screen.findByText('记忆清单')).toBeInTheDocument();
      expect(await screen.findByRole('option', { name: /离线冷启动恢复记忆/ })).toBeInTheDocument();
      expect(meCalls).toBe(1);
      expect(client.getQueryData(AUTH_ME_QUERY_KEY)).toEqual(userA);
    } finally {
      if (originalOnLine) {
        Object.defineProperty(navigator, 'onLine', originalOnLine);
      } else {
        delete (navigator as { onLine?: boolean }).onLine;
      }
      onlineManager.setOnline(true);
    }
  });

  it('shows offline error instead of AuthPage when onlineManager is already offline before mount', async () => {
    const userA = { id: 'usr_a', username: 'alice', created_at: '2026-12-29T00:00:00Z' };
    onlineManager.setOnline(false);

    let meCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/auth/me') {
        meCalls += 1;
        return jsonResponse({ user: userA });
      }
      if (url === '/api/v1/auth/config') {
        return jsonResponse({
          registration_enabled: false,
          has_users: true,
          public_url: 'http://127.0.0.1:8200',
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
      if (url.startsWith('/api/v1/memories?')) {
        return jsonResponse({ items: [], total: 0 });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = createTestQueryClient();
    try {
      render(
        <StrictMode>
          <App queryClient={client} />
        </StrictMode>,
      );

      expect(await screen.findByText('当前处于离线状态，请恢复网络后重试')).toBeInTheDocument();
      expect(screen.queryByText('登录 MemVault')).not.toBeInTheDocument();
      expect(meCalls).toBe(0);
      expect(client.getQueryState(AUTH_ME_QUERY_KEY)?.status).toBe('error');
      expect(client.getQueryData(AUTH_ME_QUERY_KEY)).toBeUndefined();

      await act(async () => {
        window.dispatchEvent(new Event('online'));
      });

      expect(await screen.findByText('记忆清单')).toBeInTheDocument();
      expect(meCalls).toBe(1);
      expect(client.getQueryData(AUTH_ME_QUERY_KEY)).toEqual(userA);
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it('revalidates on cross-tab session broadcast and never sends stale Alice draft POST under Bob', async () => {
    const user = userEvent.setup();
    const userA = { id: 'usr_a', username: 'alice', created_at: '2026-12-29T00:00:00Z' };
    const userB = { id: 'usr_b', username: 'bob', created_at: '2026-12-29T00:05:00Z' };
    let activeUser = userA;
    let deferMe = false;
    let resolveDeferredMe!: (res: Response) => void;
    let meCalls = 0;
    let postCalls = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/auth/me') {
        meCalls += 1;
        if (deferMe) {
          return new Promise<Response>((resolve) => {
            resolveDeferredMe = resolve;
          });
        }
        return jsonResponse({ user: activeUser });
      }
      if (url === '/api/v1/auth/config') {
        return jsonResponse({
          registration_enabled: false,
          has_users: true,
          public_url: 'http://127.0.0.1:8200',
        });
      }
      if (url === '/api/v1/taxonomy') {
        return jsonResponse({
          scopes: [{ scope: 'global', active_count: 1, total_count: 1 }],
          categories: [{ category: 'decision', count: 1 }],
          tags: [],
          status_counts: { active: 1, superseded: 0, archived: 0 },
          pinned: [],
        });
      }
      if (url.startsWith('/api/v1/memories') && init?.method === 'POST') {
        postCalls += 1;
        return jsonResponse({ error: { code: 'bad', message: 'should never be sent' } }, 500);
      }
      if (url.startsWith('/api/v1/memories?')) {
        return jsonResponse({ items: [], total: 0 });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = createTestQueryClient();
    renderWithProviders(<App queryClient={client} />, client);

    expect(await screen.findByText('alice')).toBeInTheDocument();
    await user.click(screen.getAllByRole('button', { name: /新建记忆/ })[0]!);
    await user.type(screen.getByLabelText('标题'), 'Alice 跨标签草稿');
    await user.type(screen.getByLabelText('正文 (Markdown)'), '绝不能提交给 Bob');

    // Simulate Tab B logging in as Bob via localStorage storage broadcast while /auth/me is slow.
    activeUser = userB;
    deferMe = true;
    await act(async () => {
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: AUTH_SESSION_EVENT_KEY,
          newValue: JSON.stringify({ reason: 'login', userId: userB.id, nonce: 'tab-b-1' }),
        }),
      );
    });

    await waitFor(() => expect(meCalls).toBe(2));
    await user.click(screen.getByRole('button', { name: '保存记忆' }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(postCalls).toBe(0);

    deferMe = false;
    await act(async () => {
      resolveDeferredMe(jsonResponse({ user: userB }));
    });

    expect(await screen.findByText('bob')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('Alice 跨标签草稿')).not.toBeInTheDocument();
    expect(postCalls).toBe(0);
  });

  it('revalidates before protected writes even without focus or storage events and aborts Alice POST on switch', async () => {
    const user = userEvent.setup();
    const userA = { id: 'usr_a', username: 'alice', created_at: '2026-12-29T00:00:00Z' };
    const userB = { id: 'usr_b', username: 'bob', created_at: '2026-12-29T00:05:00Z' };
    let activeUser = userA;
    let meCalls = 0;
    let postCalls = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/auth/me') {
        meCalls += 1;
        return jsonResponse({ user: activeUser });
      }
      if (url === '/api/v1/auth/config') {
        return jsonResponse({
          registration_enabled: false,
          has_users: true,
          public_url: 'http://127.0.0.1:8200',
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
      if (url.startsWith('/api/v1/memories') && init?.method === 'POST') {
        postCalls += 1;
        return jsonResponse({ error: { code: 'bad', message: 'should never be sent' } }, 500);
      }
      if (url.startsWith('/api/v1/memories?')) {
        return jsonResponse({ items: [], total: 0 });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = createTestQueryClient();
    renderWithProviders(<App queryClient={client} />, client);

    expect(await screen.findByText('alice')).toBeInTheDocument();
    await user.click(screen.getAllByRole('button', { name: /新建记忆/ })[0]!);
    await user.type(screen.getByLabelText('标题'), 'Alice 静默切号草稿');
    await user.type(screen.getByLabelText('正文 (Markdown)'), '后台 Cookie 已切给 Bob');

    // Cookie rotated to Bob without any storage or focus event firing in Tab A.
    activeUser = userB;
    await user.click(screen.getByRole('button', { name: '保存记忆' }));

    expect(await screen.findByText('bob')).toBeInTheDocument();
    expect(meCalls).toBeGreaterThanOrEqual(2);
    expect(postCalls).toBe(0);
    expect(screen.queryByDisplayValue('Alice 静默切号草稿')).not.toBeInTheDocument();
  });

  it('isolates focus inside mobile navigation drawer, closes on Escape, and restores focus to trigger', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/auth/me') {
        return jsonResponse({
          user: { id: 'usr_a', username: 'alice', created_at: '2026-12-29T00:00:00Z' },
        });
      }
      if (url === '/api/v1/auth/config') {
        return jsonResponse({
          registration_enabled: false,
          has_users: true,
          public_url: 'http://127.0.0.1:8200',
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
      if (url.startsWith('/api/v1/memories?')) {
        return jsonResponse({ items: [], total: 0 });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const { container } = renderWithProviders(<App queryClient={createTestQueryClient()} />);
    expect(await screen.findByText('记忆清单')).toBeInTheDocument();

    const trigger = screen.getByRole('button', { name: '打开导航菜单' });
    trigger.focus();
    await user.keyboard('{Enter}');

    const drawer = await screen.findByRole('dialog', { name: '主导航菜单' });
    expect(container).toHaveAttribute('inert');
    expect(container).toHaveAttribute('aria-hidden', 'true');

    // Cycle Tab through every item and confirm focus never escapes to the background theme button.
    for (let i = 0; i < 10; i += 1) {
      await user.tab();
      expect(drawer.contains(document.activeElement)).toBe(true);
    }

    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '主导航菜单' })).not.toBeInTheDocument();
    });
    expect(container).not.toHaveAttribute('inert');
    expect(trigger).toHaveFocus();
  });

  it('applies coarse-pointer touch target classes to auth inputs', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/auth/me') {
        return jsonResponse({ error: { code: 'unauthorized', message: 'Not logged in' } }, 401);
      }
      if (url === '/api/v1/auth/config') {
        return jsonResponse({
          registration_enabled: true,
          has_users: true,
          public_url: 'http://127.0.0.1:8200',
        });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const user = userEvent.setup();
    renderWithProviders(<App queryClient={createTestQueryClient()} />);
    const usernameInput = await screen.findByLabelText('用户名');
    const passwordInput = screen.getByLabelText('密码');
    expect(usernameInput.className).toContain('mv-touch-target');
    expect(passwordInput.className).toContain('mv-touch-target');

    await user.click(screen.getByRole('tab', { name: '注册' }));
    expect(screen.getByLabelText('确认密码').className).toContain('mv-touch-target');
  });
});
