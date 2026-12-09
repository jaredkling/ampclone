import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Portal, Thread } from '@klamp/shared';
import { config, paths } from './config.js';
import {
  addArtifact,
  addPortal,
  getPortal,
} from './db.js';
import { broadcast } from './events.js';
import {
  errorMessage,
  mimeFor,
  newId,
  safeFilename,
  truncate,
} from './util.js';
import { vm } from './vm/manager.js';
import {
  downloadFile,
  execRemote,
  listDirectory,
  readFile,
  statPath,
  writeFile,
} from './vm/ssh.js';

export interface ToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export const TOOLS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'exec',
      description:
        'Run a shell command inside the Linux VM. This is the primary tool for exploring files, running builds/tests, installing packages, starting servers, and using git. Commands run with `bash -lc` as user `agent` (passwordless sudo is available).',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to run.' },
          cwd: {
            type: 'string',
            description: 'Working directory. Defaults to the thread workspace.',
          },
          timeout_seconds: {
            type: 'integer',
            description: 'Kill the command after this many seconds (default 120, max 1800).',
          },
        },
        required: ['command'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a UTF-8 text file from the VM, with line numbers.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path (absolute or relative to the workspace).' },
          offset: { type: 'integer', description: '1-based first line to read.' },
          limit: { type: 'integer', description: 'Maximum lines to read (default 2000).' },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or overwrite a file in the VM. Parent directories are created.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['path', 'content'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description:
        'Replace an exact string in a file. Use this for targeted edits instead of rewriting whole files. Set replace_all to replace every occurrence.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          old_string: { type: 'string' },
          new_string: { type: 'string' },
          replace_all: { type: 'boolean' },
        },
        required: ['path', 'old_string', 'new_string'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_dir',
      description: 'List files and directories in the VM.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'publish_artifact',
      description:
        'Publish one final, user-facing deliverable to the thread\'s Artifacts gallery. Use this selectively: artifacts are durable deliverables, not a record of intermediate checks, screenshots, or every iteration.\n\nFor plans, documentation, explainers, reports, dashboards, calculators, and other interactive outputs, prefer a single self-contained HTML file with inline CSS/JS and data: URIs, then publish it. HTML artifacts open in a sandboxed interactive viewer. Use the shared template at ~/.klamp/artifact/template.html for consistent styling.\n\nPublishing again with the same name creates a new version of that artifact and keeps previous versions downloadable, so use stable names for iterative deliverables.\n\nUse screenshots/images only when the result is inherently visual (UI screenshot, visual bug, generated image); publish the final version once. For running apps or anything needing a live server, use expose_port (portals) instead. Do not publish source code or scratch files.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Path of the finished file inside the VM.',
          },
          name: {
            type: 'string',
            description: 'Clear display name, including .html for HTML artifacts.',
          },
          description: {
            type: 'string',
            description: 'Short description of what the deliverable is and how to use it.',
          },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'expose_port',
      description:
        'Expose a port from the VM as a public URL (a "portal"). Use after starting a dev server or web app so the user can open it. Returns the URL.',
      parameters: {
        type: 'object',
        properties: {
          port: { type: 'integer', description: 'TCP port listening inside the VM, e.g. 3000.' },
          name: { type: 'string', description: 'Friendly name for the portal.' },
        },
        required: ['port'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_ports',
      description: 'List TCP ports currently listening inside the VM, to find servers to expose.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
];

export interface ToolResult {
  ok: boolean;
  output: string;
}

export interface DetectedPort {
  port: number;
  address: string;
  process?: string;
}

export async function detectListeningPorts(
  sshPort: number,
  cwd: string,
): Promise<DetectedPort[]> {
  const result = await execRemote(sshPort, `ss -ltnH 2>/dev/null || netstat -ltn 2>/dev/null`, {
    cwd,
    timeoutSeconds: 20,
  });
  const ports = new Map<number, DetectedPort>();
  const systemPorts = new Set([22, 53, 111, 631, 5353, 5355]);
  for (const line of result.stdout.split('\n')) {
    const columns = line.trim().split(/\s+/);
    const local = columns.find((c) => /:\d+$/.test(c));
    if (!local) continue;
    const match = local.match(/:(\d+)$/);
    if (!match) continue;
    const port = Number(match[1]);
    if (!port || systemPorts.has(port)) continue;
    const processes = line.match(/users:\(\("([^"]+)"/);
    const prev = ports.get(port);
    if (!prev || local.startsWith('0.0.0.0') || local.startsWith('*')) {
      ports.set(port, {
        port,
        address: local.replace(/:\d+$/, ''),
        process: processes?.[1] ?? prev?.process,
      });
    }
  }
  return [...ports.values()].sort((a, b) => a.port - b.port);
}

function resolvePath(thread: Thread, input: string): string {
  if (path.posix.isAbsolute(input)) return path.posix.normalize(input);
  return path.posix.normalize(path.posix.join(thread.workdir, input));
}

function parseArgs(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Tool arguments must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`Missing required string argument "${key}"`);
  }
  return value;
}

export async function executeTool(
  thread: Thread,
  name: string,
  rawArgs: string,
  signal?: AbortSignal,
): Promise<ToolResult> {
  try {
    if (signal?.aborted) return { ok: false, output: 'Cancelled by user.' };
    const args = parseArgs(rawArgs);
    const running = await vm.ensureRunning(thread.id);
    const fresh = { ...thread, ...running, workdir: running.workdir || thread.workdir };
    const sshPort = running.sshPort;
    if (!sshPort) throw new Error('VM has no SSH port');

    switch (name) {
      case 'exec': {
        const command = requireString(args, 'command');
        const cwd = args.cwd ? resolvePath(fresh, String(args.cwd)) : fresh.workdir;
        const timeoutSeconds = Math.max(
          1,
          Math.min(1800, Number(args.timeout_seconds ?? 120) || 120),
        );
        const result = await execRemote(sshPort, command, {
          cwd,
          timeoutSeconds,
          maxOutput: config.maxToolOutputChars,
          signal,
        });
        if (result.aborted) return { ok: false, output: 'Cancelled by user.' };
        const parts = [`exit code: ${result.code ?? 'null'}`];
        if (result.timedOut) parts.push('(timed out)');
        if (result.stdout) parts.push(`stdout:\n${result.stdout}`);
        if (result.stderr) parts.push(`stderr:\n${result.stderr}`);
        if (!result.stdout && !result.stderr) parts.push('(no output)');
        return {
          ok: result.code === 0,
          output: truncate(parts.join('\n'), config.maxToolOutputChars * 1.2),
        };
      }

      case 'read_file': {
        const filePath = resolvePath(fresh, requireString(args, 'path'));
        const stat = await statPath(sshPort, filePath);
        if (stat.type === 'directory') return { ok: false, output: `${filePath} is a directory` };
        if (stat.size > 4_000_000) {
          return { ok: false, output: `File is too large to read (${stat.size} bytes)` };
        }
        const buffer = await readFile(sshPort, filePath, 4_000_000);
        const text = buffer.toString('utf8');
        const offset = Math.max(1, Number(args.offset ?? 1) || 1);
        const limit = Math.max(1, Math.min(5000, Number(args.limit ?? 2000) || 2000));
        const lines = text.split('\n');
        const selected = lines.slice(offset - 1, offset - 1 + limit);
        const numbered = selected
          .map((line, i) => `${String(offset + i).padStart(5)}| ${line}`)
          .join('\n');
        const note = lines.length > offset - 1 + limit ? `\n… (${lines.length} lines total)` : '';
        return {
          ok: true,
          output: truncate(numbered + note, config.maxToolOutputChars),
        };
      }

      case 'write_file': {
        const filePath = resolvePath(fresh, requireString(args, 'path'));
        const content = requireString(args, 'content');
        if (Buffer.byteLength(content) > 2_000_000) {
          return { ok: false, output: 'Content is too large (max 2MB per write)' };
        }
        await writeFile(sshPort, filePath, content);
        return { ok: true, output: `Wrote ${content.length} characters to ${filePath}` };
      }

      case 'edit_file': {
        const filePath = resolvePath(fresh, requireString(args, 'path'));
        const oldString = requireString(args, 'old_string');
        const newString = String(args.new_string ?? '');
        const replaceAll = Boolean(args.replace_all);
        const buffer = await readFile(sshPort, filePath, 3_000_000);
        const original = buffer.toString('utf8');
        if (!original.includes(oldString)) {
          return { ok: false, output: 'old_string was not found in the file' };
        }
        const occurrences = original.split(oldString).length - 1;
        if (!replaceAll && occurrences > 1) {
          return {
            ok: false,
            output: `old_string occurs ${occurrences} times. Add more context or set replace_all.`,
          };
        }
        const updated = replaceAll
          ? original.split(oldString).join(newString)
          : original.replace(oldString, newString);
        await writeFile(sshPort, filePath, updated);
        return {
          ok: true,
          output: `Replaced ${replaceAll ? occurrences : 1} occurrence(s) in ${filePath}`,
        };
      }

      case 'list_dir': {
        const dir = resolvePath(fresh, requireString(args, 'path'));
        const entries = await listDirectory(sshPort, dir);
        if (entries.length === 0) return { ok: true, output: `${dir} is empty` };
        const lines = entries.map((entry) => {
          const size = entry.type === 'file' ? ` ${entry.size}b` : '';
          return `${entry.type === 'directory' ? 'dir ' : entry.type === 'symlink' ? 'link' : 'file'}  ${entry.name}${size}`;
        });
        return { ok: true, output: truncate(lines.join('\n'), config.maxToolOutputChars) };
      }

      case 'publish_artifact': {
        const remotePath = resolvePath(fresh, requireString(args, 'path'));
        const stat = await statPath(sshPort, remotePath);
        if (stat.type !== 'file') return { ok: false, output: `${remotePath} is not a regular file` };
        const displayName = safeFilename(
          typeof args.name === 'string' && args.name ? args.name : path.posix.basename(remotePath),
        );
        const description = typeof args.description === 'string' ? args.description : '';
        const artifactDir = paths.artifactDir(thread.id);
        await fsp.mkdir(artifactDir, { recursive: true });
        const diskPath = path.join(artifactDir, `${newId()}-${displayName}`);
        const size = await downloadFile(sshPort, remotePath, diskPath);
        const artifact = addArtifact({
          threadId: thread.id,
          name: displayName,
          description,
          mime: mimeFor(displayName),
          size: size || stat.size,
          diskPath,
        });
        broadcast({ type: 'thread.updated', threadId: thread.id });
        const message =
          artifact.version > 1
            ? `Updated artifact "${artifact.name}" to version ${artifact.version} (${artifact.size} bytes). URL: ${artifact.url}`
            : `Published artifact "${artifact.name}" (${artifact.size} bytes). URL: ${artifact.url}`;
        return { ok: true, output: message };
      }

      case 'expose_port': {
        const port = Number(args.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          return { ok: false, output: 'port must be an integer from 1 to 65535' };
        }
        const existing = getPortal(thread.id, port);
        if (existing) {
          await vm.addForward(fresh, existing);
          return { ok: true, output: `Portal already exists: ${existing.url}` };
        }
        const hostPort = await vm.allocateHostPort();
        let portal: Portal;
        try {
          portal = addPortal({
            threadId: thread.id,
            port,
            hostPort,
            name: typeof args.name === 'string' && args.name ? args.name : `Port ${port}`,
            host: `${thread.slug}-${port}.${config.portalDomain}`,
          });
        } finally {
          vm.releaseHostPort(hostPort);
        }
        await vm.addForward(fresh, portal);
        broadcast({ type: 'portal.updated', threadId: thread.id });
        return {
          ok: true,
          output: `Portal created: ${portal.url} → VM port ${port}. It may take a moment for the server to accept connections.`,
        };
      }

      case 'list_ports': {
        const ports = await detectListeningPorts(sshPort, fresh.workdir);
        if (ports.length === 0) return { ok: true, output: 'No listening TCP ports.' };
        const lines = ports.map(
          (info) => `${info.port}  ${info.address}${info.process ? `  (${info.process})` : ''}`,
        );
        return {
          ok: true,
          output: `${lines.join('\n')}\nUse expose_port to make one publicly reachable.`,
        };
      }

      default:
        return { ok: false, output: `Unknown tool: ${name}` };
    }
  } catch (err) {
    return { ok: false, output: `Error: ${errorMessage(err)}` };
  }
}
