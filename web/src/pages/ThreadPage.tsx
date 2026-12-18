import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Boxes,
  FolderOpen,
  Globe2,
  HardDrive,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  Pin,
  Power,
  PowerOff,
  RotateCcw,
  SquareTerminal,
  Trash2,
  TriangleAlert,
  Zap,
} from 'lucide-react';
import type { ActiveRun, ServerEvent, Thread } from '@klamp/shared';
import { api } from '../api';
import { ArtifactsView } from '../components/Artifacts';
import { Composer } from '../components/Composer';
import { FileBrowser } from '../components/FileBrowser';
import { MessageList } from '../components/MessageList';
import { PortalsView } from '../components/Portals';
import { StatusPill } from '../components/StatusPill';
import { TerminalView } from '../components/TerminalView';
import { onServerEvent } from '../live';
import { cn, formatBytes, formatMoney, formatTokens, timeAgo } from '../lib';

type Tab = 'chat' | 'files' | 'terminal' | 'artifacts' | 'portals';

const TABS: { id: Tab; label: string; icon: typeof MessageSquare }[] = [
  { id: 'chat', label: 'Chat', icon: MessageSquare },
  { id: 'files', label: 'Files', icon: FolderOpen },
  { id: 'terminal', label: 'Terminal', icon: SquareTerminal },
  { id: 'artifacts', label: 'Artifacts', icon: Boxes },
  { id: 'portals', label: 'Portals', icon: Globe2 },
];

export function ThreadPage() {
  const { id } = useParams<{ id: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const tab = (searchParams.get('tab') as Tab) || 'chat';
  const [live, setLive] = useState<ActiveRun | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const clearTimer = useRef<number | null>(null);

  const threadQuery = useQuery({
    queryKey: ['thread', id],
    queryFn: () => api.thread(id!),
    enabled: Boolean(id),
    refetchInterval: (query) => (query.state.data?.run ? 6000 : false),
  });
  const models = useQuery({ queryKey: ['models'], queryFn: api.models, staleTime: 30 * 60_000 });
  const settings = useQuery({ queryKey: ['settings'], queryFn: api.settings });
  const artifacts = useQuery({
    queryKey: ['artifacts', id],
    queryFn: () => api.artifacts(id!),
    enabled: Boolean(id),
  });
  const portals = useQuery({
    queryKey: ['portals', id],
    queryFn: () => api.portals(id!),
    enabled: Boolean(id),
  });

  useEffect(() => {
    setLive(null);
    setEditingTitle(false);
    setActionError(null);
    setMenuOpen(false);
  }, [id]);

  const serverRunId = threadQuery.data?.run?.runId;
  useEffect(() => {
    const run = threadQuery.data?.run;
    if (!run) {
      // A run may have finished while the event stream was disconnected (for
      // example during a server restart). Trust the server: no active run means
      // the composer must not stay stuck in "Agent is working…".
      setLive(null);
      return;
    }
    setLive((previous) => (previous && previous.runId === run.runId ? previous : run));
  }, [serverRunId, threadQuery.data?.run]);

  useEffect(() => {
    if (!id) return;
    return onServerEvent((event: ServerEvent) => {
      if (event.type === 'secret.updated' || event.threadId !== id) return;
      switch (event.type) {
        case 'run.started':
          setLive(event.run);
          break;
        case 'run.delta':
          setLive((previous) =>
            previous && previous.runId === event.runId
              ? { ...previous, content: previous.content + event.content }
              : previous,
          );
          break;
        case 'run.reasoning':
          setLive((previous) =>
            previous && previous.runId === event.runId
              ? { ...previous, reasoning: previous.reasoning + event.content }
              : previous,
          );
          break;
        case 'run.tool_start':
          setLive((previous) => {
            if (!previous || previous.runId !== event.runId) return previous;
            return {
              ...previous,
              steps: [
                ...previous.steps.filter((step) => step.toolCallId !== event.toolCallId),
                {
                  toolCallId: event.toolCallId,
                  name: event.name,
                  args: event.args,
                  startedAt: event.startedAt,
                },
              ],
            };
          });
          break;
        case 'run.tool_end':
          setLive((previous) => {
            if (!previous || previous.runId !== event.runId) return previous;
            return {
              ...previous,
              steps: previous.steps.map((step) =>
                step.toolCallId === event.toolCallId
                  ? { ...step, output: event.output, ok: event.ok, endedAt: event.endedAt }
                  : step,
              ),
            };
          });
          break;
        case 'message.created':
          if (event.message.role === 'assistant') {
            if (clearTimer.current) window.clearTimeout(clearTimer.current);
            clearTimer.current = window.setTimeout(() => {
              setLive((previous) =>
                previous && event.message.runId === previous.runId
                  ? { ...previous, content: '', reasoning: '' }
                  : previous,
              );
            }, 150);
          }
          break;
        case 'run.done':
          if (clearTimer.current) window.clearTimeout(clearTimer.current);
          clearTimer.current = window.setTimeout(() => {
            setLive((previous) => (previous?.runId === event.runId ? null : previous));
          }, 450);
          break;
        default:
          break;
      }
    });
  }, [id]);

  useEffect(
    () => () => {
      if (clearTimer.current) window.clearTimeout(clearTimer.current);
    },
    [],
  );

  useEffect(() => {
    const title = threadQuery.data?.thread.title;
    document.title = title ? `${title} · Klamp` : 'Klamp';
    return () => {
      document.title = 'Klamp';
    };
  }, [threadQuery.data?.thread.title]);

  const updateThread = useMutation({
    mutationFn: (patch: { title?: string; model?: string }) => api.updateThread(id!, patch),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['thread', id] });
      void qc.invalidateQueries({ queryKey: ['threads'] });
    },
    onError: (err) => setActionError(err instanceof Error ? err.message : String(err)),
  });

  const vmAction = useMutation({
    mutationFn: async (action: 'start' | 'suspend' | 'shutdown' | 'restart' | 'reset') => {
      if (action === 'start') return api.startThread(id!);
      if (action === 'suspend') return api.suspendThread(id!);
      if (action === 'shutdown') return api.shutdownThread(id!);
      if (action === 'reset') return api.resetThread(id!);
      await api.shutdownThread(id!);
      return api.startThread(id!);
    },
    onSuccess: () => {
      setActionError(null);
      setMenuOpen(false);
      void qc.invalidateQueries({ queryKey: ['thread', id] });
      void qc.invalidateQueries({ queryKey: ['threads'] });
    },
    onError: (err) => setActionError(err instanceof Error ? err.message : String(err)),
  });

  const deleteThread = useMutation({
    mutationFn: () => api.deleteThread(id!),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['threads'] });
      void qc.invalidateQueries({ queryKey: ['stats'] });
      navigate('/');
    },
    onError: (err) => setActionError(err instanceof Error ? err.message : String(err)),
  });

  if (threadQuery.isLoading) {
    return (
      <div className="page thread-page">
        <div className="page-loading">
          <Loader2 className="spin" size={20} /> Loading thread…
        </div>
      </div>
    );
  }
  if (threadQuery.error || !threadQuery.data) {
    return (
      <div className="page thread-page">
        <div className="pane-empty tall">
          <TriangleAlert size={24} />
          <h3>Thread not found</h3>
          <p>{threadQuery.error instanceof Error ? threadQuery.error.message : ''}</p>
          <Link className="btn" to="/">
            Back to threads
          </Link>
        </div>
      </div>
    );
  }

  const { thread, messages } = threadQuery.data;
  const running = Boolean(live);
  const usingChatGPT = thread.model.startsWith('chatgpt:');
  const hasKey = usingChatGPT ? !!settings.data?.hasChatGPTPlan : !!settings.data?.hasOpenRouterKey;

  const saveTitle = () => {
    const title = titleDraft.trim();
    setEditingTitle(false);
    if (title && title !== thread.title) updateThread.mutate({ title });
  };

  const send = async (content: string) => {
    await api.sendMessage(id!, { content });
    setActionError(null);
    void qc.invalidateQueries({ queryKey: ['thread', id] });
    void qc.invalidateQueries({ queryKey: ['threads'] });
  };

  const stop = async () => {
    await api.stopRun(id!);
    // If the run already ended (e.g. we only had stale client state), this
    // refetch returns no active run and clears the composer.
    void qc.invalidateQueries({ queryKey: ['thread', id] });
  };

  return (
    <div className="thread-page">
      <header className="thread-head">
        <div className="thread-head-top">
          <div className="thread-title-block">
            {editingTitle ? (
              <input
                className="title-input"
                autoFocus
                value={titleDraft}
                onChange={(event) => setTitleDraft(event.target.value)}
                onBlur={saveTitle}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') saveTitle();
                  if (event.key === 'Escape') setEditingTitle(false);
                }}
              />
            ) : (
              <button
                type="button"
                className="thread-title"
                onClick={() => {
                  setTitleDraft(thread.title);
                  setEditingTitle(true);
                }}
                title="Rename thread"
              >
                {thread.title}
              </button>
            )}
            <StatusPill state={thread.vmState} />
          </div>
          <div className="thread-actions">
            {thread.vmState === 'running' ? (
              <button
                className="btn small"
                onClick={() => vmAction.mutate('suspend')}
                disabled={vmAction.isPending}
                title="Save VM state and free RAM/CPU"
              >
                <Pin size={13} /> Suspend
              </button>
            ) : thread.vmState === 'suspended' || thread.vmState === 'stopped' ? (
              <button
                className="btn small"
                onClick={() => vmAction.mutate('start')}
                disabled={vmAction.isPending}
                title="Resume or boot the VM"
              >
                <Zap size={13} /> {thread.vmState === 'suspended' ? 'Resume' : 'Start VM'}
              </button>
            ) : null}
            <div className="menu-wrap">
              <button
                className="icon-btn"
                onClick={() => setMenuOpen((v) => !v)}
                aria-label="VM actions"
              >
                <MoreHorizontal size={17} />
              </button>
              {menuOpen ? (
                <>
                  <div className="menu-backdrop" onClick={() => setMenuOpen(false)} />
                  <div className="action-menu">
                    <button
                      onClick={() => vmAction.mutate('restart')}
                      disabled={vmAction.isPending}
                    >
                      <RotateCcw size={14} /> Restart (cold boot)
                    </button>
                    <button
                      onClick={() => vmAction.mutate('shutdown')}
                      disabled={vmAction.isPending || thread.vmState !== 'running'}
                      title="Cleanly shut down and release the saved memory snapshot"
                    >
                      <PowerOff size={14} /> Shut down VM
                    </button>
                    <button
                      onClick={() => {
                        if (
                          window.confirm(
                            'Reset the VM disk? The sandbox returns to a fresh base image. Artifacts are kept; source changes inside the VM are lost.',
                          )
                        ) {
                          vmAction.mutate('reset');
                        }
                      }}
                      disabled={vmAction.isPending}
                    >
                      <Power size={14} /> Reset VM disk
                    </button>
                    <button
                      className="danger-text"
                      onClick={() => {
                        if (
                          window.confirm(
                            `Delete "${thread.title}"? This destroys the VM, messages, and artifacts for this thread.`,
                          )
                        ) {
                          deleteThread.mutate();
                        }
                      }}
                      disabled={deleteThread.isPending}
                    >
                      <Trash2 size={14} /> Delete thread
                    </button>
                  </div>
                </>
              ) : null}
            </div>
          </div>
        </div>

        <div className="thread-meta">
          <span className="meta-model" title={thread.model}>
            {thread.model}
          </span>
          <span>
            <HardDrive size={12} /> {formatBytes(thread.diskBytes)}
          </span>
          <span>{thread.vcpu} vCPU · {thread.ramMb} MB</span>
          <span>
            {formatMoney(thread.cost, true)} · {formatTokens(thread.promptTokens + thread.completionTokens)} tokens
          </span>
          <span>active {timeAgo(thread.lastActivityAt)}</span>
        </div>

        {thread.vmError ? (
          <div className="inline-error">
            <TriangleAlert size={14} /> {thread.vmError}
            <button className="btn small" onClick={() => vmAction.mutate('start')}>
              Retry
            </button>
          </div>
        ) : null}
        {thread.vmState === 'provisioning' && !thread.vmError ? (
          <div className="notice-banner">
            <Loader2 size={14} className="spin" />
            Preparing the base image and starting the sandbox. The first thread downloads the Debian
            image once; this may take a few minutes.
          </div>
        ) : null}
        {thread.vmState === 'suspended' ? (
          <div className="notice-banner subtle">
            <Pin size={13} /> VM suspended to save resources. Sending a message or opening a portal
            wakes it automatically.
          </div>
        ) : null}
        {actionError ? (
          <div className="inline-error">
            <TriangleAlert size={14} /> {actionError}
            <button className="icon-btn" onClick={() => setActionError(null)}>
              ×
            </button>
          </div>
        ) : null}

        <nav className="thread-tabs">
          {TABS.map((item) => {
            const Icon = item.icon;
            const count =
              item.id === 'artifacts'
                ? artifacts.data?.length
                : item.id === 'portals'
                  ? portals.data?.length
                  : undefined;
            return (
              <button
                key={item.id}
                type="button"
                className={cn('thread-tab', tab === item.id && 'active')}
                onClick={() => setSearchParams({ tab: item.id })}
              >
                <Icon size={14} />
                {item.label}
                {count ? <span className="tab-count">{count}</span> : null}
                {item.id === 'chat' && running ? <span className="tab-running" /> : null}
              </button>
            );
          })}
        </nav>
      </header>

      <div className="thread-content">
        {tab === 'chat' ? (
          <div className="chat-view">
            <MessageList
              thread={thread}
              messages={messages}
              live={live}
              onSuggestion={(text) => {
                if (!hasKey) {
                  setActionError(usingChatGPT ? 'Connect your ChatGPT plan from Settings first.' : 'Add an OpenRouter key in Settings before starting a run.');
                  return;
                }
                void send(text).catch((err) =>
                  setActionError(err instanceof Error ? err.message : String(err)),
                );
              }}
            />
            <Composer
              thread={thread}
              messages={messages}
              models={models.data ?? []}
              running={running}
              hasKey={hasKey}
              onSend={send}
              onStop={stop}
              onModelChange={(model) => updateThread.mutate({ model })}
            />
          </div>
        ) : null}
        {tab === 'files' ? <FileBrowser thread={thread} /> : null}
        {tab === 'terminal' ? <TerminalView thread={thread} /> : null}
        {tab === 'artifacts' ? <ArtifactsView thread={thread} /> : null}
        {tab === 'portals' ? <PortalsView thread={thread} /> : null}
      </div>
    </div>
  );
}
