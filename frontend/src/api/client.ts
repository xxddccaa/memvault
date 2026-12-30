import { onlineManager } from '@tanstack/react-query';
import type {
  AdminUserListResponse,
  AdminUserResetPasswordResponse,
  AdminUserSingleResponse,
  ApiErrorEnvelope,
  AuditListParams,
  AuditListResponse,
  AuthConfig,
  AuthRegisterResponse,
  AuthResponse,
  CreateInvitePayload,
  CreateInviteResponse,
  CreateMemoryPayload,
  CreateMemoryResponse,
  CreateTokenPayload,
  CreateTokenResponse,
  HealthResponse,
  InviteCodeListResponse,
  InviteRevealResponse,
  MemoriesListParams,
  MemoriesListResponse,
  MemoryActionResponse,
  MemoryBackupPayload,
  MemoryDetailResponse,
  MemoryImportPayload,
  MemoryImportResponse,
  MemoryInsightsResponse,
  MemoryReembedResponse,
  RecallDebugRequest,
  RecallDebugResponse,
  RevokeInviteResponse,
  RevokeTokenResponse,
  SimilarMemory,
  TaxonomyParams,
  TaxonomyResponse,
  TokenRevealResponse,
  TokensListResponse,
  UpdateMemoryPayload,
  UpdateMemoryResponse,
} from './types';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly similar?: SimilarMemory[];

  constructor(status: number, code: string, message: string, similar?: SimilarMemory[]) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.similar = similar;
  }
}

export function isDuplicateSuspectedError(error: unknown): error is ApiError & { similar: SimilarMemory[] } {
  return (
    error instanceof ApiError &&
    error.status === 409 &&
    error.code === 'duplicate_suspected' &&
    Array.isArray(error.similar)
  );
}

type UnauthorizedHandler = (path: string) => void;
const unauthorizedHandlers = new Set<UnauthorizedHandler>();

export function onUnauthorized(handler: UnauthorizedHandler): () => void {
  unauthorizedHandlers.add(handler);
  return () => {
    unauthorizedHandlers.delete(handler);
  };
}

function isProtectedPath(path: string): boolean {
  return !path.startsWith('/api/v1/auth/') && path !== '/healthz';
}

export interface SessionGate {
  getEpoch: () => number;
  waitForSession: (signal?: AbortSignal, options?: { method?: string }) => Promise<void>;
}

let activeSessionGate: SessionGate | null = null;

export function registerSessionGate(gate: SessionGate | null): () => void {
  activeSessionGate = gate;
  return () => {
    if (activeSessionGate === gate) {
      activeSessionGate = null;
    }
  };
}

export function getSessionEpoch(): number | null {
  return activeSessionGate ? activeSessionGate.getEpoch() : null;
}

export function isClientOffline(): boolean {
  return (
    !onlineManager.isOnline() ||
    (typeof navigator !== 'undefined' && navigator.onLine === false)
  );
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: unknown;
  signal?: AbortSignal;
}

function isErrorEnvelope(payload: unknown): payload is ApiErrorEnvelope {
  if (!payload || typeof payload !== 'object') {
    return false;
  }
  const maybeError = (payload as Record<string, unknown>).error;
  if (!maybeError || typeof maybeError !== 'object') {
    return false;
  }
  const errObj = maybeError as Record<string, unknown>;
  return typeof errObj.code === 'string' && typeof errObj.message === 'string';
}

async function apiFetch<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const method = options.method ?? 'GET';
  const protectedReq = isProtectedPath(path);
  const gate = protectedReq ? activeSessionGate : null;
  const requestEpoch = gate ? gate.getEpoch() : null;

  const isStaleEpoch = () =>
    gate !== null && requestEpoch !== null && gate.getEpoch() !== requestEpoch;

  const createOfflineError = () =>
    new ApiError(
      0,
      'offline',
      method === 'GET'
        ? '当前处于离线状态，请恢复网络后重试'
        : '当前处于离线状态，请求未发送，请恢复网络后重试',
    );

  if (options.signal?.aborted) {
    throw new ApiError(0, 'aborted', '请求已取消');
  }

  if (isClientOffline()) {
    throw createOfflineError();
  }

  // Block protected requests until reconnect or active /auth/me verification confirms the session.
  if (gate && requestEpoch !== null) {
    await gate.waitForSession(options.signal, { method });
    if (options.signal?.aborted) {
      throw new ApiError(0, 'aborted', '请求已取消');
    }
    if (isStaleEpoch()) {
      throw new ApiError(0, 'session_changed', '会话已变更，请求已取消');
    }
    if (isClientOffline()) {
      throw createOfflineError();
    }
  }

  const headers: Record<string, string> = {};
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  let response: Response;
  try {
    response = await fetch(path, {
      method,
      credentials: 'include',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: options.signal,
    });
  } catch (err) {
    if (isStaleEpoch()) {
      throw new ApiError(0, 'session_changed', '会话已变更，请求已取消');
    }
    if (options.signal?.aborted) {
      throw new ApiError(0, 'aborted', '请求已取消');
    }
    const message = err instanceof Error ? err.message : '网络请求失败';
    throw new ApiError(0, 'network_error', message);
  }

  if (isStaleEpoch()) {
    throw new ApiError(0, 'session_changed', '会话已变更，请求已取消');
  }

  if (response.status === 204) {
    return undefined as T;
  }

  const contentType = response.headers.get('content-type') ?? '';
  let parsed: unknown = null;
  if (contentType.includes('application/json')) {
    try {
      parsed = await response.json();
    } catch {
      parsed = null;
    }
  } else {
    const text = await response.text();
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
  }

  if (isStaleEpoch()) {
    throw new ApiError(0, 'session_changed', '会话已变更，请求已取消');
  }

  if (!response.ok) {
    if (response.status === 401 && protectedReq) {
      for (const handler of unauthorizedHandlers) {
        handler(path);
      }
    }
    if (isErrorEnvelope(parsed)) {
      throw new ApiError(
        response.status,
        parsed.error.code,
        parsed.error.message,
        Array.isArray(parsed.similar) ? parsed.similar : undefined,
      );
    }
    throw new ApiError(
      response.status,
      `http_${response.status}`,
      `请求失败 (${response.status})`,
    );
  }

  return parsed as T;
}

function buildQuery(params: Record<string, string | number | boolean | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') {
      search.set(key, String(value));
    }
  }
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}

export const api = {
  getHealth(signal?: AbortSignal): Promise<HealthResponse> {
    return apiFetch<HealthResponse>('/healthz', { signal });
  },

  getAuthConfig(signal?: AbortSignal): Promise<AuthConfig> {
    return apiFetch<AuthConfig>('/api/v1/auth/config', { signal });
  },

  getMe(signal?: AbortSignal): Promise<AuthResponse> {
    return apiFetch<AuthResponse>('/api/v1/auth/me', { signal });
  },

  login(username: string, password: string): Promise<AuthResponse> {
    return apiFetch<AuthResponse>('/api/v1/auth/login', {
      method: 'POST',
      body: { username, password },
    });
  },

  register(username: string, password: string, inviteCode?: string): Promise<AuthRegisterResponse> {
    const trimmedCode = inviteCode?.trim();
    return apiFetch<AuthRegisterResponse>('/api/v1/auth/register', {
      method: 'POST',
      body: trimmedCode
        ? { username, password, invite_code: trimmedCode }
        : { username, password },
    });
  },

  logout(): Promise<void> {
    return apiFetch<void>('/api/v1/auth/logout', { method: 'POST' });
  },

  changePassword(currentPassword: string, newPassword: string): Promise<AuthResponse> {
    return apiFetch<AuthResponse>('/api/v1/auth/change-password', {
      method: 'POST',
      body: {
        current_password: currentPassword,
        new_password: newPassword,
      },
    });
  },

  getTaxonomy(signal?: AbortSignal, params?: TaxonomyParams): Promise<TaxonomyResponse> {
    const qs = buildQuery({
      scope: params?.scope,
      category: params?.category,
      status: params?.status && params.status !== 'active' ? params.status : undefined,
    });
    return apiFetch<TaxonomyResponse>(`/api/v1/taxonomy${qs}`, { signal });
  },

  listMemories(params: MemoriesListParams = {}, signal?: AbortSignal): Promise<MemoriesListResponse> {
    const qs = buildQuery({
      scope: params.scope,
      category: params.category,
      tag: params.tag,
      status: params.status,
      q: params.q,
      pinned: params.pinned,
      limit: params.limit,
      offset: params.offset,
    });
    return apiFetch<MemoriesListResponse>(`/api/v1/memories${qs}`, { signal });
  },

  getMemory(id: string, signal?: AbortSignal): Promise<MemoryDetailResponse> {
    return apiFetch<MemoryDetailResponse>(`/api/v1/memories/${encodeURIComponent(id)}`, { signal });
  },

  createMemory(payload: CreateMemoryPayload): Promise<CreateMemoryResponse> {
    return apiFetch<CreateMemoryResponse>('/api/v1/memories', {
      method: 'POST',
      body: payload,
    });
  },

  updateMemory(id: string, payload: UpdateMemoryPayload): Promise<UpdateMemoryResponse> {
    return apiFetch<UpdateMemoryResponse>(`/api/v1/memories/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: payload,
    });
  },

  rollbackMemory(id: string, version: number): Promise<MemoryActionResponse> {
    return apiFetch<MemoryActionResponse>(`/api/v1/memories/${encodeURIComponent(id)}/rollback`, {
      method: 'POST',
      body: { version },
    });
  },

  archiveMemory(id: string, reason?: string): Promise<MemoryActionResponse> {
    return apiFetch<MemoryActionResponse>(`/api/v1/memories/${encodeURIComponent(id)}/archive`, {
      method: 'POST',
      body: reason ? { reason } : {},
    });
  },

  restoreMemory(id: string): Promise<MemoryActionResponse> {
    return apiFetch<MemoryActionResponse>(`/api/v1/memories/${encodeURIComponent(id)}/restore`, {
      method: 'POST',
    });
  },

  deleteMemory(id: string): Promise<void> {
    return apiFetch<void>(`/api/v1/memories/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  exportMemories(signal?: AbortSignal): Promise<MemoryBackupPayload> {
    return apiFetch<MemoryBackupPayload>('/api/v1/memories/export', { signal });
  },

  importMemories(payload: MemoryImportPayload): Promise<MemoryImportResponse> {
    return apiFetch<MemoryImportResponse>('/api/v1/memories/import', {
      method: 'POST',
      body: payload,
    });
  },

  reembedMemories(): Promise<MemoryReembedResponse> {
    return apiFetch<MemoryReembedResponse>('/api/v1/memories/reembed', {
      method: 'POST',
    });
  },

  getMemoryInsights(
    params: { dormant_days?: number; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<MemoryInsightsResponse> {
    const qs = buildQuery({
      dormant_days: params.dormant_days,
      limit: params.limit,
    });
    return apiFetch<MemoryInsightsResponse>(`/api/v1/memories/insights${qs}`, { signal });
  },

  recallDebug(payload: RecallDebugRequest): Promise<RecallDebugResponse> {
    return apiFetch<RecallDebugResponse>('/api/v1/recall/debug', {
      method: 'POST',
      body: payload,
    });
  },

  listTokens(signal?: AbortSignal): Promise<TokensListResponse> {
    return apiFetch<TokensListResponse>('/api/v1/tokens', { signal });
  },

  createToken(payload: CreateTokenPayload): Promise<CreateTokenResponse> {
    return apiFetch<CreateTokenResponse>('/api/v1/tokens', {
      method: 'POST',
      body: payload,
    });
  },

  revealToken(id: string): Promise<TokenRevealResponse> {
    return apiFetch<TokenRevealResponse>(`/api/v1/tokens/${encodeURIComponent(id)}/reveal`);
  },

  revokeToken(id: string): Promise<RevokeTokenResponse> {
    return apiFetch<RevokeTokenResponse>(`/api/v1/tokens/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  listAudit(params: AuditListParams = {}, signal?: AbortSignal): Promise<AuditListResponse> {
    const qs = buildQuery({
      tool_name: params.tool_name,
      only_zero_hits: params.only_zero_hits,
      limit: params.limit,
      offset: params.offset,
    });
    return apiFetch<AuditListResponse>(`/api/v1/audit${qs}`, { signal });
  },

  listAdminInvites(signal?: AbortSignal): Promise<InviteCodeListResponse> {
    return apiFetch<InviteCodeListResponse>('/api/v1/admin/invites', { signal });
  },

  createAdminInvite(payload: CreateInvitePayload): Promise<CreateInviteResponse> {
    return apiFetch<CreateInviteResponse>('/api/v1/admin/invites', {
      method: 'POST',
      body: payload,
    });
  },

  revealAdminInvite(id: string): Promise<InviteRevealResponse> {
    return apiFetch<InviteRevealResponse>(`/api/v1/admin/invites/${encodeURIComponent(id)}/reveal`);
  },

  revokeAdminInvite(id: string): Promise<RevokeInviteResponse> {
    return apiFetch<RevokeInviteResponse>(`/api/v1/admin/invites/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  listAdminUsers(signal?: AbortSignal): Promise<AdminUserListResponse> {
    return apiFetch<AdminUserListResponse>('/api/v1/admin/users', { signal });
  },

  approveAdminUser(id: string): Promise<AdminUserSingleResponse> {
    return apiFetch<AdminUserSingleResponse>(
      `/api/v1/admin/users/${encodeURIComponent(id)}/approve`,
      { method: 'POST' },
    );
  },

  rejectAdminUser(id: string): Promise<void> {
    return apiFetch<void>(`/api/v1/admin/users/${encodeURIComponent(id)}/reject`, {
      method: 'POST',
    });
  },

  disableAdminUser(id: string): Promise<AdminUserSingleResponse> {
    return apiFetch<AdminUserSingleResponse>(
      `/api/v1/admin/users/${encodeURIComponent(id)}/disable`,
      { method: 'POST' },
    );
  },

  enableAdminUser(id: string): Promise<AdminUserSingleResponse> {
    return apiFetch<AdminUserSingleResponse>(
      `/api/v1/admin/users/${encodeURIComponent(id)}/enable`,
      { method: 'POST' },
    );
  },

  deleteAdminUser(id: string): Promise<void> {
    return apiFetch<void>(`/api/v1/admin/users/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  resetAdminUserPassword(id: string): Promise<AdminUserResetPasswordResponse> {
    return apiFetch<AdminUserResetPasswordResponse>(
      `/api/v1/admin/users/${encodeURIComponent(id)}/reset-password`,
      { method: 'POST' },
    );
  },
};
