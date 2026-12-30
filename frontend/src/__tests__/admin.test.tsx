import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import type { AdminUserItem, InviteCodeItem } from '../api/types';
import { createTestQueryClient, jsonResponse, renderWithProviders } from './helpers';

describe('Invite-only registration and AdminPage', () => {
  it('requires invite code after bootstrap and shows pending-approval state without logging in', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/v1/auth/me') {
        return jsonResponse({ error: { code: 'unauthorized', message: 'Not logged in' } }, 401);
      }
      if (url === '/api/v1/auth/config') {
        return jsonResponse({
          registration_enabled: true,
          has_users: true,
          invite_required: true,
          approval_required: true,
          public_url: 'http://127.0.0.1:8200',
        });
      }
      if (url === '/api/v1/auth/register' && init?.method === 'POST') {
        return jsonResponse(
          {
            user: {
              id: 'usr_invited01',
              username: 'bob_new',
              is_admin: false,
              status: 'pending',
              created_at: '2026-12-30T01:00:00Z',
            },
            pending_approval: true,
          },
          201,
        );
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderWithProviders(<App queryClient={createTestQueryClient()} />);

    const registerTab = await screen.findByRole('tab', { name: '注册' });
    await user.click(registerTab);

    expect(screen.getByText('受邀注册')).toBeInTheDocument();
    await user.type(screen.getByLabelText('用户名'), 'bob_new');
    await user.type(screen.getByLabelText('密码'), 'StrongPass123!');
    await user.type(screen.getByLabelText('确认密码'), 'StrongPass123!');

    // Submitting without invite code is blocked client-side.
    await user.click(screen.getByRole('button', { name: '提交注册申请' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('请输入管理员提供的推荐码');

    await user.type(screen.getByLabelText('推荐码'), 'MV-ABCD-EFGH-JKMN-PQRS');
    await user.click(screen.getByRole('button', { name: '提交注册申请' }));

    expect(await screen.findByRole('status')).toHaveTextContent('注册申请已提交');
    expect(screen.getByText('登录 MemVault')).toBeInTheDocument();

    const registerCall = fetchMock.mock.calls.find(([url]) => url === '/api/v1/auth/register');
    expect(JSON.parse(String(registerCall?.[1]?.body))).toEqual({
      username: 'bob_new',
      password: 'StrongPass123!',
      invite_code: 'MV-ABCD-EFGH-JKMN-PQRS',
    });
  });

  it('hides admin navigation for regular members and supports invite/approval workflows for admins', async () => {
    const user = userEvent.setup();
    let isAdmin = false;
    let invites: InviteCodeItem[] = [
      {
        id: 'inv_existing1',
        note: '给同事',
        code_prefix: 'MV-ABCD',
        max_uses: 1,
        used_count: 0,
        remaining_uses: 1,
        expires_at: null,
        is_expired: false,
        is_exhausted: false,
        can_copy: true,
        revoked_at: null,
        created_at: '2026-12-30T01:00:00Z',
      },
    ];
    let users: AdminUserItem[] = [
      {
        id: 'usr_admin1',
        username: 'owner',
        is_admin: true,
        status: 'active',
        invited_by_code_prefix: null,
        invited_by_note: null,
        memory_count: 3,
        active_token_count: 1,
        approved_at: null,
        created_at: '2026-12-29T00:00:00Z',
      },
      {
        id: 'usr_pending1',
        username: 'alice_wait',
        is_admin: false,
        status: 'pending',
        invited_by_code_prefix: 'MV-ABCD',
        invited_by_note: '给同事',
        memory_count: 0,
        active_token_count: 0,
        approved_at: null,
        created_at: '2026-12-30T02:00:00Z',
      },
    ];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url === '/api/v1/auth/me') {
        return jsonResponse({
          user: {
            id: isAdmin ? 'usr_admin1' : 'usr_member1',
            username: isAdmin ? 'owner' : 'member',
            is_admin: isAdmin,
            status: 'active',
            created_at: '2026-12-29T00:00:00Z',
          },
        });
      }
      if (url === '/api/v1/auth/config') {
        return jsonResponse({
          registration_enabled: true,
          has_users: true,
          invite_required: true,
          approval_required: true,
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
      if (url === '/api/v1/admin/invites' && method === 'GET') {
        return jsonResponse({ items: invites });
      }
      if (url === '/api/v1/admin/invites' && method === 'POST') {
        const created = {
          id: 'inv_new001',
          note: '新邀请',
          code_prefix: 'MV-WXYZ',
          max_uses: 2,
          used_count: 0,
          remaining_uses: 2,
          expires_at: null,
          is_expired: false,
          is_exhausted: false,
          can_copy: true,
          revoked_at: null,
          created_at: '2026-12-30T03:00:00Z',
        };
        invites = [created, ...invites];
        return jsonResponse(
          { invite: created, plaintext_code: 'MV-WXYZ-2345-6789-ABCD' },
          201,
        );
      }
      if (url === '/api/v1/admin/users' && method === 'GET') {
        return jsonResponse({
          items: users,
          pending_count: users.filter((u) => u.status === 'pending').length,
        });
      }
      if (url === '/api/v1/admin/users/usr_pending1/approve' && method === 'POST') {
        users = users.map((u) =>
          u.id === 'usr_pending1'
            ? { ...u, status: 'active', approved_at: '2026-12-30T03:10:00Z' }
            : u,
        );
        return jsonResponse({ user: users.find((u) => u.id === 'usr_pending1') });
      }
      if (url === '/api/v1/admin/users/usr_pending1/disable' && method === 'POST') {
        users = users.map((u) => (u.id === 'usr_pending1' ? { ...u, status: 'disabled' } : u));
        return jsonResponse({ user: users.find((u) => u.id === 'usr_pending1') });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    // Non-admin member does not see "用户与邀请".
    const { unmount } = renderWithProviders(<App queryClient={createTestQueryClient()} />);
    await screen.findByText('记忆清单');
    expect(screen.queryByRole('button', { name: '用户与邀请' })).not.toBeInTheDocument();
    unmount();

    // Admin sees "用户与邀请", can create an invite, approve a pending user, and disable them.
    isAdmin = true;
    renderWithProviders(<App queryClient={createTestQueryClient()} />);
    const adminNav = await screen.findByRole('button', { name: '用户与邀请' });
    await user.click(adminNav);

    expect(await screen.findByText('用户与邀请管理')).toBeInTheDocument();
    expect(await screen.findByText('alice_wait')).toBeInTheDocument();

    // Generate a new invite code.
    await user.type(screen.getByLabelText('备注（可选）'), '新邀请');
    await user.clear(screen.getByLabelText('可用次数'));
    await user.type(screen.getByLabelText('可用次数'), '2');
    await user.click(screen.getByRole('button', { name: '生成推荐码' }));
    expect(await screen.findByText('MV-WXYZ-2345-6789-ABCD')).toBeInTheDocument();

    // Approve pending user.
    await user.click(screen.getByRole('button', { name: '批准' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '禁用' })).toBeInTheDocument();
    });

    // Disable approved user via confirm modal.
    await user.click(screen.getByRole('button', { name: '禁用' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: '确认禁用' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '启用' })).toBeInTheDocument();
    });
  });
});
