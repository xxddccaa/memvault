import type { McpToolName, MemoryCategory, MemoryStatus } from '../api/types';

export const SCOPE_REGEX = /^(global|project:[a-z0-9][a-z0-9_-]{0,62})$/;
export const USERNAME_REGEX = /^[a-zA-Z0-9_.-]+$/;
export const MAX_TAGS = 8;
export const MAX_TAG_LENGTH = 48;
export const MAX_TITLE_LENGTH = 240;
export const MAX_CONTENT_LENGTH = 32000;
export const MAX_TOKEN_NAME_LENGTH = 80;

export const CATEGORIES: ReadonlyArray<{
  value: MemoryCategory;
  label: string;
  hint: string;
}> = [
  { value: 'preference', label: '偏好', hint: '个人习惯与协作规范' },
  { value: 'decision', label: '决策', hint: '架构结论与取舍依据' },
  { value: 'pitfall', label: '避坑', hint: '根因定位与踩坑记录' },
  { value: 'architecture', label: '架构', hint: '系统拓扑与接口契约' },
  { value: 'workflow', label: '流程', hint: '发布步骤与环境操作' },
  { value: 'fact', label: '事实', hint: '端口、路径与稳定映射' },
];

export const CATEGORY_LABEL_MAP: Record<MemoryCategory, string> = {
  preference: '偏好',
  decision: '决策',
  pitfall: '避坑',
  architecture: '架构',
  workflow: '流程',
  fact: '事实',
};

export const STATUSES: ReadonlyArray<{ value: MemoryStatus; label: string }> = [
  { value: 'active', label: '活跃' },
  { value: 'superseded', label: '已替代' },
  { value: 'archived', label: '已归档' },
];

export const STATUS_LABEL_MAP: Record<MemoryStatus, string> = {
  active: '活跃',
  superseded: '已替代',
  archived: '已归档',
};

export const MCP_TOOLS: ReadonlyArray<{ value: McpToolName; label: string }> = [
  { value: 'list_memory_scopes_and_tags', label: 'list_memory_scopes_and_tags' },
  { value: 'recall_memories', label: 'recall_memories' },
  { value: 'get_memories', label: 'get_memories' },
  { value: 'save_memory', label: 'save_memory' },
  { value: 'update_memory', label: 'update_memory' },
  { value: 'forget_memory', label: 'forget_memory' },
];

export function formatScopeLabel(scope: string): string {
  if (scope === 'global') {
    return '全局通用';
  }
  return scope.startsWith('project:') ? scope.slice('project:'.length) : scope;
}

export function normalizeTag(raw: string): string {
  return raw
    .trim()
    .replace(/^#+/, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-');
}

export function validateScope(scope: string): boolean {
  return SCOPE_REGEX.test(scope.trim());
}

export function formatRelativeTime(iso: string, nowMs = Date.now()): string {
  const timestamp = Date.parse(iso);
  if (Number.isNaN(timestamp)) {
    return iso;
  }
  const diffSec = Math.floor((nowMs - timestamp) / 1000);
  if (diffSec < 60) {
    return '刚刚';
  }
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return `${diffMin}m 前`;
  }
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) {
    return `${diffHour}h 前`;
  }
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) {
    return `${diffDay}d 前`;
  }
  const date = new Date(timestamp);
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function formatTimestamp(iso: string | null): string {
  if (!iso) {
    return '—';
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  const y = date.getFullYear();
  const mo = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const h = String(date.getHours()).padStart(2, '0');
  const mi = String(date.getMinutes()).padStart(2, '0');
  const s = String(date.getSeconds()).padStart(2, '0');
  return `${y}-${mo}-${d} ${h}:${mi}:${s}`;
}

export function formatScore(value: number | null | undefined, digits = 3): string {
  if (value === null || value === undefined || Number.isNaN(value)) {
    return '—';
  }
  return value.toFixed(digits);
}

export type McpClientTab = 'antigravity' | 'claude-code' | 'codex' | 'cursor';

export interface McpConfigSnippet {
  id: McpClientTab;
  label: string;
  fileHint: string;
  language: string;
  content: string;
  secondary?: {
    id: string;
    label: string;
    fileHint: string;
    language: string;
    content: string;
  };
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function resolveMcpEndpoint(publicUrl: string | undefined): string {
  const base = (publicUrl ?? '').trim().replace(/\/+$/, '');
  if (base) {
    return `${base}/mcp`;
  }
  if (typeof window !== 'undefined' && window.location.origin) {
    return `${window.location.origin.replace(/\/+$/, '')}/mcp`;
  }
  return 'http://127.0.0.1:8200/mcp';
}

export function buildMcpConfigs(publicUrl: string | undefined, tokenValue?: string): McpConfigSnippet[] {
  const mcpUrl = resolveMcpEndpoint(publicUrl);
  const token = tokenValue && tokenValue.trim() ? tokenValue.trim() : '<YOUR_MEMVAULT_TOKEN>';
  const authHeader = `Bearer ${token}`;

  return [
    {
      id: 'antigravity',
      label: 'Antigravity',
      fileHint: '~/.gemini/config/mcp_config.json',
      language: 'json',
      content: JSON.stringify(
        {
          mcpServers: {
            agent_memory: {
              serverUrl: mcpUrl,
              headers: {
                Authorization: authHeader,
              },
            },
          },
        },
        null,
        2,
      ),
    },
    {
      id: 'claude-code',
      label: 'Claude Code',
      fileHint: '终端命令（CLI）',
      language: 'bash',
      content: [
        `claude mcp add --transport http agent_memory ${shellSingleQuote(mcpUrl)} \\`,
        `  --header ${shellSingleQuote(`Authorization: ${authHeader}`)}`,
      ].join('\n'),
      secondary: {
        id: 'claude-code-json',
        label: '.mcp.json',
        fileHint: '.mcp.json',
        language: 'json',
        content: JSON.stringify(
          {
            mcpServers: {
              agent_memory: {
                type: 'http',
                url: mcpUrl,
                headers: {
                  Authorization: authHeader,
                },
              },
            },
          },
          null,
          2,
        ),
      },
    },
    {
      id: 'codex',
      label: 'Codex',
      fileHint: '~/.codex/config.toml',
      language: 'toml',
      content: [
        '[mcp_servers.agent_memory]',
        `url = "${mcpUrl}"`,
        '',
        '[mcp_servers.agent_memory.http_headers]',
        `Authorization = "${authHeader}"`,
      ].join('\n'),
    },
    {
      id: 'cursor',
      label: 'Cursor',
      fileHint: '.cursor/mcp.json',
      language: 'json',
      content: JSON.stringify(
        {
          mcpServers: {
            agent_memory: {
              url: mcpUrl,
              headers: {
                Authorization: authHeader,
              },
            },
          },
        },
        null,
        2,
      ),
    },
  ];
}

function resolveClipboardHost(previousActive: HTMLElement | null): HTMLElement {
  // Mount inside the active modal dialog so Modal's focusin trap never steals focus back during copy.
  const activeDialog = previousActive?.closest<HTMLElement>('[role="dialog"], [aria-modal="true"]');
  if (activeDialog && activeDialog.isConnected) {
    return activeDialog;
  }
  const dialogs = document.querySelectorAll<HTMLElement>('[aria-modal="true"]');
  const topDialog = dialogs[dialogs.length - 1];
  if (topDialog && topDialog.isConnected) {
    return topDialog;
  }
  return document.body;
}

export async function copyToClipboard(
  text: string,
  shouldWrite?: () => boolean,
): Promise<boolean> {
  if (shouldWrite && !shouldWrite()) {
    return false;
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback for non-HTTPS origins.
    }
  }
  if (shouldWrite && !shouldWrite()) {
    return false;
  }
  if (typeof document === 'undefined') {
    return false;
  }
  let area: HTMLTextAreaElement | null = null;
  const previousActive =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  try {
    area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.setAttribute('aria-hidden', 'true');
    area.tabIndex = -1;
    area.style.position = 'fixed';
    area.style.top = '0';
    area.style.left = '0';
    area.style.opacity = '0';
    area.style.pointerEvents = 'none';
    resolveClipboardHost(previousActive).appendChild(area);
    area.focus({ preventScroll: true });
    area.select();
    area.setSelectionRange(0, text.length);
    if (shouldWrite && !shouldWrite()) {
      return false;
    }
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    if (area) {
      // Always scrub secret text before removing the fallback node, even when execCommand throws.
      area.value = '';
      area.remove();
    }
    if (previousActive && previousActive.isConnected) {
      previousActive.focus?.({ preventScroll: true });
    }
  }
}
