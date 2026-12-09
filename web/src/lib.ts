export function formatBytes(bytes: number): string {
  if (!bytes || bytes < 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

export function formatMoney(usd: number, precise = false): string {
  if (!Number.isFinite(usd)) return '$0.00';
  if (usd === 0) return '$0.00';
  if (precise || usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

export function timeAgo(ts: number): string {
  if (!ts) return '—';
  const seconds = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(ts).toLocaleDateString();
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

const TEXT_EXTENSIONS = new Set(
  [
    'txt', 'md', 'markdown', 'json', 'jsonl', 'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'env',
    'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'css', 'scss', 'less', 'html', 'htm', 'xml', 'svg',
    'py', 'rb', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'php', 'swift',
    'sh', 'bash', 'zsh', 'fish', 'ps1', 'sql', 'graphql', 'gql', 'vue', 'svelte', 'astro',
    'dockerfile', 'makefile', 'cmake', 'gradle', 'lock', 'gitignore', 'log', 'csv', 'tsv',
  ].map((e) => `.${e}`),
);

export function isTextFile(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower === 'dockerfile' || lower === 'makefile' || lower === '.gitignore') return true;
  const dot = lower.lastIndexOf('.');
  if (dot === -1) return false;
  return TEXT_EXTENSIONS.has(lower.slice(dot));
}

export function extIcon(name: string): string {
  const lower = name.toLowerCase();
  if (/\.(png|jpe?g|gif|webp|svg|avif)$/.test(lower)) return 'image';
  if (/\.(mp4|webm|mov|mkv)$/.test(lower)) return 'video';
  if (/\.(mp3|wav|ogg|flac|m4a)$/.test(lower)) return 'audio';
  if (/\.pdf$/.test(lower)) return 'pdf';
  if (isTextFile(name)) return 'text';
  return 'file';
}

export function pathSegments(path: string): { name: string; path: string }[] {
  const parts = path.split('/').filter(Boolean);
  const result: { name: string; path: string }[] = [];
  let current = '';
  for (const part of parts) {
    current += `/${part}`;
    result.push({ name: part, path: current });
  }
  return result;
}

export function joinPath(base: string, name: string): string {
  return base.endsWith('/') ? `${base}${name}` : `${base}/${name}`;
}

export function parentPath(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  const index = trimmed.lastIndexOf('/');
  if (index <= 0) return '/';
  return trimmed.slice(0, index);
}

export function basename(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  const index = trimmed.lastIndexOf('/');
  return index === -1 ? trimmed : trimmed.slice(index + 1);
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function cn(...values: (string | false | null | undefined)[]): string {
  return values.filter(Boolean).join(' ');
}

export function statusLabel(state: string): string {
  switch (state) {
    case 'running':
      return 'Running';
    case 'suspended':
      return 'Suspended';
    case 'stopped':
      return 'Stopped';
    case 'starting':
      return 'Starting';
    case 'provisioning':
      return 'Provisioning';
    case 'suspending':
      return 'Suspending';
    case 'error':
      return 'Error';
    default:
      return 'New';
  }
}

export function statusTone(state: string): string {
  switch (state) {
    case 'running':
      return 'ok';
    case 'suspended':
      return 'info';
    case 'stopped':
      return 'muted';
    case 'starting':
    case 'provisioning':
    case 'suspending':
      return 'warn';
    case 'error':
      return 'danger';
    default:
      return 'muted';
  }
}

export function striker(name: string): string {
  return name
    .split(/[/-]/)
    .filter(Boolean)
    .map((p) => p[0]?.toUpperCase() ?? '')
    .join('')
    .slice(0, 2);
}
