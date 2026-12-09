import { useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  FileText,
  FolderOpen,
  Globe2,
  Image as ImageIcon,
  List,
  Loader2,
  Pencil,
  Terminal,
  X,
} from 'lucide-react';
import { basename, cn, formatDuration } from '../lib';

const TOOL_ICONS: Record<string, typeof Terminal> = {
  exec: Terminal,
  read_file: FileText,
  write_file: Pencil,
  edit_file: Pencil,
  list_dir: FolderOpen,
  publish_artifact: ImageIcon,
  expose_port: Globe2,
  list_ports: List,
};

function summarize(name: string, args: string): string {
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(args || '{}') as Record<string, unknown>;
  } catch {
    return args.slice(0, 120);
  }
  switch (name) {
    case 'exec': {
      const command = String(parsed.command ?? '');
      return command.split('\n')[0]?.slice(0, 160) || 'shell command';
    }
    case 'read_file':
    case 'write_file':
    case 'edit_file':
    case 'list_dir':
      return String(parsed.path ?? '');
    case 'publish_artifact':
      return basename(String(parsed.path ?? ''));
    case 'expose_port':
      return `port ${String(parsed.port ?? '')}`;
    case 'list_ports':
      return 'listening ports';
    default:
      return args.slice(0, 120);
  }
}

export function ToolCallCard({
  name,
  args,
  output,
  ok,
  running,
  durationMs,
}: {
  name: string;
  args: string;
  output?: string;
  ok?: boolean;
  running?: boolean;
  durationMs?: number;
}) {
  const [open, setOpen] = useState(false);
  const Icon = TOOL_ICONS[name] ?? Terminal;
  const hasOutput = typeof output === 'string' && output.length > 0;
  const expanded = open || running || ok === false;

  return (
    <div className={cn('tool-card', running && 'running', ok === false && 'failed')}>
      <button type="button" className="tool-head" onClick={() => setOpen((v) => !v)}>
        <span className="tool-icon">
          <Icon size={13} />
        </span>
        <span className="tool-name">{name}</span>
        <span className="tool-summary">{summarize(name, args)}</span>
        <span className="tool-state">
          {running ? (
            <Loader2 size={13} className="spin" />
          ) : ok === false ? (
            <X size={13} className="danger-text" />
          ) : hasOutput ? (
            <Check size={13} className="ok-text" />
          ) : null}
          {durationMs !== undefined ? (
            <span className="tool-duration">{formatDuration(durationMs)}</span>
          ) : null}
          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </span>
      </button>
      {expanded ? (
        <div className="tool-body">
          {name === 'exec' ? (
            <pre className="tool-command">
              <span className="prompt-char">$ </span>
              {(() => {
                try {
                  return String((JSON.parse(args || '{}') as { command?: string }).command ?? args);
                } catch {
                  return args;
                }
              })()}
            </pre>
          ) : null}
          {hasOutput ? <pre className="tool-output">{output}</pre> : null}
          {running && !hasOutput ? <div className="tool-pending">Running…</div> : null}
        </div>
      ) : null}
    </div>
  );
}
