export type MemoryCategory =
  | 'preference'
  | 'decision'
  | 'pitfall'
  | 'architecture'
  | 'workflow'
  | 'fact';

export type MemoryStatus = 'active' | 'superseded' | 'archived';

export type EmbeddingStatus = 'ok' | 'deferred';

export type McpToolName =
  | 'list_memory_scopes_and_tags'
  | 'recall_memories'
  | 'get_memories'
  | 'save_memory'
  | 'update_memory'
  | 'forget_memory';

export type AuditSource = 'mcp' | 'web';
export type AuditStatus = 'ok' | 'error';
export type UserStatus = 'pending' | 'active' | 'disabled';

export interface HealthResponse {
  status: string;
  db: string;
  embed_configured: boolean;
  embed_model: string | null;
  embed_dim: number;
}

export interface User {
  id: string;
  username: string;
  is_admin?: boolean;
  status?: UserStatus;
  created_at: string;
}

export interface AuthConfig {
  registration_enabled: boolean;
  has_users: boolean;
  invite_required?: boolean;
  approval_required?: boolean;
  public_url: string;
}

export interface AuthResponse {
  user: User;
}

export interface AuthRegisterResponse {
  user: User;
  pending_approval?: boolean;
}

export interface TaxonomyScope {
  scope: string;
  active_count: number;
  total_count: number;
  filtered_count?: number | null;
}

export interface TaxonomyParams {
  scope?: string;
  category?: MemoryCategory;
  status?: MemoryStatus | 'all';
}

export interface TaxonomyCategory {
  category: MemoryCategory;
  count: number;
}

export interface TaxonomyTag {
  tag: string;
  count: number;
}

export interface TaxonomyPinnedItem {
  id: string;
  ref: string;
  scope: string;
  category: MemoryCategory;
  title: string;
  tags: string[];
  updated_at: string;
}

export interface TaxonomyResponse {
  scopes: TaxonomyScope[];
  categories: TaxonomyCategory[];
  tags: TaxonomyTag[];
  status_counts: {
    active: number;
    superseded: number;
    archived: number;
  };
  pinned: TaxonomyPinnedItem[];
  deferred_embedding_count?: number;
}

export interface MemoryExportRevision {
  version: number;
  scope: string;
  category: MemoryCategory;
  title: string;
  content: string;
  tags: string[];
  change_note?: string | null;
  created_at?: string | null;
}

export interface MemoryExportItem {
  ref?: string | null;
  scope: string;
  category: MemoryCategory;
  title: string;
  content: string;
  tags: string[];
  pinned: boolean;
  status: MemoryStatus;
  archive_reason?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  revisions?: MemoryExportRevision[];
}

export interface MemoryBackupPayload {
  schema_version: 1;
  exported_at: string;
  items: MemoryExportItem[];
}

export type MemoryImportConflictMode = 'skip' | 'overwrite';

export interface MemoryImportPayload {
  backup: MemoryBackupPayload;
  conflict_mode: MemoryImportConflictMode;
}

export interface MemoryImportResponse {
  imported: number;
  updated: number;
  skipped: number;
  deferred_embeddings: number;
}

export interface MemoryReembedResponse {
  configured: boolean;
  processed: number;
  succeeded: number;
  failed: number;
  remaining: number;
}

export interface MemoryItem {
  id: string;
  ref: string;
  scope: string;
  category: MemoryCategory;
  title: string;
  content: string;
  tags: string[];
  pinned: boolean;
  status: MemoryStatus;
  superseded_by: string | null;
  archive_reason: string | null;
  has_embedding: boolean;
  embedding_model: string | null;
  recall_count?: number;
  last_recalled_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface MemoryRevision {
  id: string;
  version: number;
  scope: string;
  category: MemoryCategory;
  title: string;
  content: string;
  tags: string[];
  change_note: string | null;
  created_at: string;
}

export interface MemoryRef {
  id: string;
  ref: string;
  title: string;
  status: MemoryStatus;
  updated_at: string;
}

export interface MemoriesListParams {
  scope?: string;
  category?: MemoryCategory;
  tag?: string;
  status?: MemoryStatus | 'all';
  q?: string;
  pinned?: boolean;
  limit?: number;
  offset?: number;
}

export interface MemoriesListResponse {
  items: MemoryItem[];
  total: number;
}

export interface MemoryDetailResponse {
  memory: MemoryItem;
  revisions: MemoryRevision[];
  supersedes: MemoryRef[];
  superseded_by_memory: MemoryRef | null;
}

export interface CreateMemoryPayload {
  scope: string;
  category: MemoryCategory;
  title: string;
  content: string;
  tags: string[];
  pinned: boolean;
  supersedes_id?: string | null;
  force?: boolean;
}

export interface CreateMemoryResponse {
  memory: MemoryItem;
  superseded_id: string | null;
  superseded_ref?: string | null;
  embedding_status: EmbeddingStatus;
}

export interface UpdateMemoryPayload {
  scope?: string;
  category?: MemoryCategory;
  title?: string;
  content?: string;
  tags?: string[];
  pinned?: boolean;
  change_note?: string;
}

export interface UpdateMemoryResponse {
  memory: MemoryItem;
  embedding_status: EmbeddingStatus;
}

export interface MemoryActionResponse {
  memory: MemoryItem;
}

export interface SimilarMemory {
  id: string;
  ref: string;
  title: string;
  scope: string;
  similarity: number;
}

export interface ApiErrorEnvelope {
  error: {
    code: string;
    message: string;
  };
  similar?: SimilarMemory[];
}

export interface RecallDebugRequest {
  query: string;
  scope: string | null;
  include_global: boolean;
  category: MemoryCategory | null;
  tags: string[];
  strict_tags: boolean;
  limit: number;
  full_content_limit: number;
}

export interface RecallDebugScores {
  final_score: number;
  semantic_score: number | null;
  semantic_rank: number | null;
  keyword_score: number | null;
  keyword_rank: number | null;
  tag_overlap: number;
  scope_bonus: number;
  recency_score: number;
  pinned_bonus: number;
}

export interface RecallDebugResultItem {
  rank: number;
  memory: MemoryItem;
  content_included_in_mcp: boolean;
  scores: RecallDebugScores;
}

export interface RecallDebugResponse {
  embedding_used: boolean;
  latency_ms: number;
  results: RecallDebugResultItem[];
  mcp_preview_payload: Record<string, unknown>;
}

export interface TokenItem {
  id: string;
  name: string;
  token_prefix: string;
  call_count: number;
  last_used_at: string | null;
  expires_at: string | null;
  is_expired: boolean;
  can_copy: boolean;
  revoked_at: string | null;
  created_at: string;
}

export interface TokensListResponse {
  items: TokenItem[];
}

export interface CreateTokenPayload {
  name: string;
  expires_in_days?: number | null;
}

export interface CreateTokenResponse {
  token: TokenItem;
  plaintext_token: string;
}

export interface TokenRevealResponse {
  id: string;
  plaintext_token: string;
}

export interface RevokeTokenResponse {
  token: TokenItem;
}

export interface AuditLogItem {
  id: string;
  user_id: string;
  token_id: string | null;
  token_name: string | null;
  source: AuditSource;
  tool_name: McpToolName;
  scope: string | null;
  query_text: string | null;
  hit_count: number | null;
  latency_ms: number;
  status: AuditStatus;
  error_message: string | null;
  created_at: string;
}

export interface AuditListParams {
  tool_name?: McpToolName;
  only_zero_hits?: boolean;
  limit?: number;
  offset?: number;
}

export interface AuditListResponse {
  items: AuditLogItem[];
  total: number;
}

export interface InviteCodeItem {
  id: string;
  note: string | null;
  code_prefix: string;
  max_uses: number;
  used_count: number;
  remaining_uses: number;
  expires_at: string | null;
  is_expired: boolean;
  is_exhausted: boolean;
  can_copy: boolean;
  revoked_at: string | null;
  created_at: string;
}

export interface InviteCodeListResponse {
  items: InviteCodeItem[];
}

export interface CreateInvitePayload {
  note?: string | null;
  max_uses?: number;
  expires_in_days?: number | null;
}

export interface CreateInviteResponse {
  invite: InviteCodeItem;
  plaintext_code: string;
}

export interface InviteRevealResponse {
  id: string;
  plaintext_code: string;
}

export interface RevokeInviteResponse {
  invite: InviteCodeItem;
}

export interface AdminUserItem {
  id: string;
  username: string;
  is_admin: boolean;
  status: UserStatus;
  invited_by_code_prefix: string | null;
  invited_by_note: string | null;
  memory_count: number;
  active_token_count: number;
  approved_at: string | null;
  created_at: string;
}

export interface AdminUserListResponse {
  items: AdminUserItem[];
  pending_count: number;
}

export interface AdminUserSingleResponse {
  user: AdminUserItem;
}

export interface AdminUserResetPasswordResponse {
  user: AdminUserItem;
  temporary_password: string;
}

export interface MemoryInsightsSummary {
  active_count: number;
  recalled_active_count: number;
  never_recalled_active_count: number;
  total_recall_hits: number;
  zero_hit_query_count: number;
}

export interface MemoryInsightItem {
  id: string;
  ref: string;
  scope: string;
  category: MemoryCategory;
  title: string;
  tags: string[];
  pinned: boolean;
  recall_count: number;
  last_recalled_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ZeroHitGapItem {
  query_text: string;
  scope: string | null;
  miss_count: number;
  last_seen_at: string;
}

export interface MemoryInsightsResponse {
  dormant_days: number;
  summary: MemoryInsightsSummary;
  top_recalled: MemoryInsightItem[];
  zero_hit_gaps: ZeroHitGapItem[];
  dormant_memories: MemoryInsightItem[];
}

export interface MemoryDraftPreset {
  scope?: string;
  title?: string;
  content?: string;
}
