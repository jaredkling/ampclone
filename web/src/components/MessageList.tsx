import { useEffect, useMemo, useRef } from 'react';
import { AlertTriangle, Bot, Sparkles, User } from 'lucide-react';
import type { ActiveRun, ChatMessage, Thread, ToolStep } from '@amp/shared';
import { cn, timeAgo } from '../lib';
import { Markdown } from './Markdown';
import { ToolCallCard } from './ToolCallCard';

interface ToolInfo {
  output?: string;
  ok?: boolean;
  running?: boolean;
  step?: ToolStep;
}

const SUGGESTIONS = [
  'Set up a new Vite + React project and make a landing page',
  'Clone a repo, run the tests, and fix any failures',
  'Build a small web app, then expose it as a portal',
  'Generate a screenshot of a website and save it as an artifact',
];

export function MessageList({
  thread,
  messages,
  live,
  onSuggestion,
}: {
  thread: Thread;
  messages: ChatMessage[];
  live: ActiveRun | null;
  onSuggestion?: (text: string) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  const toolInfo = useMemo(() => {
    const map = new Map<string, ToolInfo>();
    for (const message of messages) {
      if (message.role === 'tool' && message.payload.tool_call_id) {
        map.set(message.payload.tool_call_id, {
          output: message.payload.content ?? '',
          ok: message.meta?.ok ?? true,
        });
      }
    }
    for (const step of live?.steps ?? []) {
      const existing = map.get(step.toolCallId);
      if (existing?.output) continue;
      map.set(step.toolCallId, {
        output: step.output,
        ok: step.ok,
        running: step.endedAt === undefined,
        step,
      });
    }
    return map;
  }, [messages, live]);

  const persistedToolIds = useMemo(() => {
    const ids = new Set<string>();
    for (const message of messages) {
      for (const call of message.payload.tool_calls ?? []) ids.add(call.id);
    }
    return ids;
  }, [messages]);

  useEffect(() => {
    if (!stick.current) return;
    const node = scrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [messages.length, live?.content, live?.reasoning, live?.steps.length]);

  const isEmpty = messages.length === 0 && !live;

  return (
    <div
      className="message-scroll"
      ref={scrollRef}
      onScroll={(event) => {
        const node = event.currentTarget;
        stick.current = node.scrollHeight - node.scrollTop - node.clientHeight < 140;
      }}
    >
      <div className="message-column">
        {isEmpty ? (
          <div className="empty-chat">
            <div className="empty-chat-icon">
              <Sparkles size={20} />
            </div>
            <h2>What should we build?</h2>
            <p>
              This thread runs in its own KVM sandbox. The agent can install packages, run servers,
              use git, and keep everything contained to <code>{thread.workdir}</code>.
            </p>
            <div className="suggestions">
              {SUGGESTIONS.map((suggestion) => (
                <button
                  key={suggestion}
                  type="button"
                  className="suggestion"
                  onClick={() => onSuggestion?.(suggestion)}
                >
                  {suggestion}
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {messages.map((message) => {
          const payload = message.payload;
          if (message.role === 'user') {
            return (
              <article key={message.id} className="message user-message">
                <div className="message-avatar">
                  <User size={13} />
                </div>
                <div className="message-body">
                  <div className="message-meta">
                    <span>You</span>
                    <time>{timeAgo(message.createdAt)}</time>
                  </div>
                  <div className="user-bubble">{payload.content}</div>
                </div>
              </article>
            );
          }
          if (message.role === 'system') {
            return (
              <div key={message.id} className="system-message">
                <AlertTriangle size={14} />
                <div>{payload.content}</div>
              </div>
            );
          }
          if (message.role === 'tool') return null;
          if (message.role !== 'assistant') return null;
          const calls = payload.tool_calls ?? [];
          if (!payload.content && calls.length === 0) return null;
          return (
            <article key={message.id} className="message assistant-message">
              <div className="message-avatar assistant">
                <Bot size={13} />
              </div>
              <div className="message-body">
                <div className="message-meta">
                  <span>Ampclone</span>
                  <time>{timeAgo(message.createdAt)}</time>
                  {message.meta?.cost ? (
                    <span className="message-cost">${message.meta.cost.toFixed(4)}</span>
                  ) : null}
                </div>
                {message.meta?.reasoning ? (
                  <details className="reasoning-block">
                    <summary>Reasoning</summary>
                    <div>{message.meta.reasoning}</div>
                  </details>
                ) : null}
                {payload.content ? <Markdown>{payload.content}</Markdown> : null}
                {calls.length > 0 ? (
                  <div className="tool-stack">
                    {calls.map((call) => {
                      const info = toolInfo.get(call.id);
                      return (
                        <ToolCallCard
                          key={call.id}
                          name={call.function.name}
                          args={call.function.arguments}
                          output={info?.output}
                          ok={info?.running ? undefined : info?.ok}
                          running={info?.running}
                          durationMs={
                            info?.step?.endedAt && info.step.startedAt
                              ? info.step.endedAt - info.step.startedAt
                              : undefined
                          }
                        />
                      );
                    })}
                  </div>
                ) : null}
              </div>
            </article>
          );
        })}

        {live ? (
          <article className="message assistant-message live-message">
            <div className="message-avatar assistant">
              <Bot size={13} />
            </div>
            <div className="message-body">
              <div className="message-meta">
                <span>Ampclone</span>
                <span className="live-indicator">
                  <span className="pulse-dot" /> working
                </span>
              </div>
              {live.reasoning ? (
                <details className="reasoning-block" open>
                  <summary>Thinking</summary>
                  <div>{live.reasoning}</div>
                </details>
              ) : null}
              {live.content ? (
                <Markdown className="streaming">{live.content}</Markdown>
              ) : null}
              {live.steps
                .filter((step) => !persistedToolIds.has(step.toolCallId))
                .map((step) => (
                  <div className="tool-stack" key={step.toolCallId}>
                    <ToolCallCard
                      name={step.name}
                      args={step.args}
                      output={step.output}
                      ok={step.endedAt ? step.ok : undefined}
                      running={!step.endedAt}
                      durationMs={step.endedAt ? step.endedAt - step.startedAt : undefined}
                    />
                  </div>
                ))}
              {!live.content && live.steps.length === 0 ? (
                <div className="thinking">
                  <span className="pulse-dot" /> Thinking…
                </div>
              ) : (
                <span className="stream-caret" />
              )}
            </div>
          </article>
        ) : null}
      </div>
    </div>
  );
}

export function ChatSkeleton() {
  return (
    <div className="message-column">
      {[0, 1, 2].map((i) => (
        <div key={i} className={cn('skeleton-row', i === 1 && 'short')}>
          <div className="skeleton-avatar" />
          <div className="skeleton-lines">
            <div />
            <div />
          </div>
        </div>
      ))}
    </div>
  );
}
