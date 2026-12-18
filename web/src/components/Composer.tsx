import { useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowUp, KeyRound, Square } from 'lucide-react';
import type { ChatMessage, ModelInfo, Thread } from '@klamp/shared';
import { cn, estimateTokens, formatMoney } from '../lib';
import { ModelPicker } from './ModelPicker';

export function Composer({
  thread,
  messages,
  models,
  running,
  hasKey,
  onSend,
  onStop,
  onModelChange,
}: {
  thread: Thread;
  messages: ChatMessage[];
  models: ModelInfo[];
  running: boolean;
  hasKey: boolean;
  onSend: (content: string) => Promise<void>;
  onStop: () => Promise<void>;
  onModelChange: (model: string) => void;
}) {
  const [value, setValue] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);

  const usingChatGPT = thread.model.startsWith('chatgpt:');
  const model = models.find((m) => m.id === thread.model);
  const estimate = useMemo(() => {
    if (!model || model.provider === 'chatgpt') return null;
    const historyChars = messages.reduce(
      (sum, message) => sum + (message.payload.content?.length ?? 0) + 60,
      0,
    );
    const promptTokens = estimateTokens(String(historyChars)) + 2800;
    const outputTokens = 1000;
    const cost =
      promptTokens * model.promptPrice + outputTokens * model.completionPrice;
    return { promptTokens, outputTokens, cost };
  }, [messages, model]);

  const resize = (el: HTMLTextAreaElement) => {
    el.style.height = 'auto';
    el.style.height = `${Math.min(240, el.scrollHeight)}px`;
  };

  const submit = async () => {
    const content = value.trim();
    if (!content || sending || running || !hasKey) return;
    setSending(true);
    setError(null);
    try {
      await onSend(content);
      setValue('');
      if (ref.current) {
        ref.current.style.height = 'auto';
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="composer-wrap">
      {error ? <div className="composer-error">{error}</div> : null}
      {!hasKey ? (
        <div className="composer-notice">
          <KeyRound size={14} />
          <span>
            {usingChatGPT ? <>Connect your ChatGPT plan from <Link to="/settings">Settings</Link>.</>
              : <>Add an OpenRouter key in <Link to="/settings">Settings</Link> to start chatting.</>}
          </span>
        </div>
      ) : null}
      {running ? (
        <div className="composer-working">
          <span className="pulse-dot" /> Agent is working…
          <button type="button" className="stop-btn" onClick={() => void onStop()}>
            <Square size={11} /> Stop
          </button>
        </div>
      ) : null}
      <div className={cn('composer', running && 'is-running')}>
        <textarea
          ref={ref}
          rows={1}
          value={value}
          placeholder={
            running
              ? 'The agent is working — wait for this run to finish.'
              : 'Ask the agent to build something…'
          }
          onChange={(event) => {
            setValue(event.target.value);
            resize(event.target);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              void submit();
            }
          }}
        />
        <div className="composer-bar">
          <div className="composer-left">
            <ModelPicker
              compact
              value={thread.model}
              models={models}
              onChange={onModelChange}
            />
            {usingChatGPT ? <a className="cost-estimate" href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer">Manage ChatGPT usage</a> : null}
            {estimate ? (
              <span
                className="cost-estimate"
                title={`Rough estimate: ${estimate.promptTokens} prompt + ~${estimate.outputTokens} completion tokens`}
              >
                ≈ {formatMoney(estimate.cost, true)} this turn
              </span>
            ) : null}
          </div>
          <div className="composer-right">
            <span className="composer-hint">Enter to send · Shift+Enter for newline</span>
            <button
              type="button"
              className="send-btn"
              disabled={!value.trim() || sending || running || !hasKey}
              onClick={() => void submit()}
              aria-label="Send message"
            >
              <ArrowUp size={17} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
