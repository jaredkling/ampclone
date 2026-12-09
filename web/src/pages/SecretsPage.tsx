import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Check,
  Copy,
  History,
  KeyRound,
  Loader2,
  Pencil,
  Plus,
  Save,
  ShieldCheck,
  Terminal,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import type { Secret, SecretAuditEvent } from '@klamp/shared';
import { api } from '../api';
import { Modal } from '../components/Modal';
import { cn, timeAgo } from '../lib';

type EditorState = { mode: 'new' } | { mode: 'edit'; secret: Secret } | null;

function usageText(secret: Secret): string {
  if (!secret.lastUsedAt) return 'Never used';
  const count = `${secret.useCount} ${secret.useCount === 1 ? 'use' : 'uses'}`;
  const thread = secret.lastThreadTitle ? ` · ${secret.lastThreadTitle}` : '';
  return `${count} · ${timeAgo(secret.lastUsedAt)}${thread}`;
}

function auditActor(event: SecretAuditEvent): string {
  if (event.threadTitle) return event.threadTitle;
  if (event.threadId) return `thread ${event.threadId.slice(0, 8)}`;
  return event.actor;
}

async function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  document.execCommand('copy');
  textarea.remove();
}

function SecretEditor({
  secret,
  onClose,
  onSaved,
}: {
  secret?: Secret;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState(secret?.name ?? '');
  const [value, setValue] = useState('');
  const [description, setDescription] = useState(secret?.description ?? '');
  const [error, setError] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: async () => {
      const trimmedName = name.trim();
      if (secret) {
        return api.updateSecret(secret.id, {
          name: trimmedName,
          description: description.trim(),
          ...(value.length > 0 ? { value } : {}),
        });
      }
      return api.createSecret({
        name: trimmedName,
        value,
        description: description.trim(),
      });
    },
    onSuccess: () => onSaved(),
    onError: (err) => setError(err instanceof Error ? err.message : String(err)),
  });

  const canSave = name.trim().length > 0 && (Boolean(secret) || value.length > 0);

  return (
    <Modal
      title={secret ? `Edit ${secret.name}` : 'Add secret'}
      subtitle="Values are encrypted on the host and fetched by VMs at runtime."
      onClose={onClose}
      footer={
        <>
          <button className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn primary"
            onClick={() => save.mutate()}
            disabled={!canSave || save.isPending}
          >
            {save.isPending ? <Loader2 size={14} className="spin" /> : <Save size={14} />}
            Save secret
          </button>
        </>
      }
    >
      <div className="secret-form">
        {error ? <div className="inline-error">{error}</div> : null}
        <label className="field">
          <span>Name</span>
          <input
            className="text-input mono-input"
            value={name}
            autoFocus
            spellCheck={false}
            autoComplete="off"
            placeholder="github_token"
            onChange={(event) => setName(event.target.value)}
          />
          <em className="field-hint">
            Letters, digits, and underscores. Also used as the environment variable name.
          </em>
        </label>
        <label className="field">
          <span>Value</span>
          <input
            className="text-input mono-input"
            type="password"
            value={value}
            spellCheck={false}
            autoComplete="new-password"
            placeholder={secret ? 'Leave blank to keep the current value' : 'ghp_…'}
            onChange={(event) => setValue(event.target.value)}
          />
        </label>
        <label className="field">
          <span>Description</span>
          <input
            className="text-input"
            value={description}
            placeholder="What this credential is for"
            onChange={(event) => setDescription(event.target.value)}
          />
        </label>
        <p className="secret-hint">
          Inside a VM: <code>klamp-secret get {name.trim() || 'NAME'} --raw</code>
        </p>
      </div>
    </Modal>
  );
}

export function SecretsPage() {
  const qc = useQueryClient();
  const secrets = useQuery({
    queryKey: ['secrets'],
    queryFn: api.secrets,
    refetchInterval: 15_000,
  });
  const settings = useQuery({
    queryKey: ['settings'],
    queryFn: api.settings,
    refetchInterval: 30_000,
  });
  const audit = useQuery({
    queryKey: ['secret-audit'],
    queryFn: () => api.secretAudit(50),
    refetchInterval: 15_000,
  });
  const [editor, setEditor] = useState<EditorState>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reveal = useMutation({
    mutationFn: (id: string) => api.revealSecret(id),
    onSuccess: async (data, id) => {
      try {
        await copyText(data.value);
        setCopiedId(id);
        setError(null);
        window.setTimeout(() => setCopiedId((current) => (current === id ? null : current)), 1800);
      } catch (err) {
        setError(`Could not copy to clipboard: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    onError: (err) => setError(err instanceof Error ? err.message : String(err)),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api.deleteSecret(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['secrets'] });
      void qc.invalidateQueries({ queryKey: ['settings'] });
      setError(null);
    },
    onError: (err) => setError(err instanceof Error ? err.message : String(err)),
  });

  const onSaved = () => {
    setEditor(null);
    void qc.invalidateQueries({ queryKey: ['secrets'] });
    void qc.invalidateQueries({ queryKey: ['settings'] });
  };

  const list = secrets.data ?? [];

  return (
    <div className="page secrets-page">
      <header className="page-head">
        <div>
          <h1>Secrets</h1>
          <p>
            API keys, tokens, and passwords stored on the host. Every VM can fetch them at runtime;
            values are never baked into a sandbox image.
          </p>
        </div>
        <button className="btn primary" onClick={() => setEditor({ mode: 'new' })}>
          <Plus size={15} /> Add secret
        </button>
      </header>

      {settings.data && (!settings.data.secretsEnabled || !settings.data.secretsReady) ? (
        <div className="info-box warn-box">
          <TriangleAlert size={14} />
          {!settings.data.secretsEnabled
            ? 'The secrets broker is disabled (SECRETS_ENABLED=0). You can manage secrets here, but VMs cannot fetch them.'
            : `The ${settings.data.secretsBackend === 'openbao' ? 'OpenBao' : 'local'} secret backend is unavailable. Check that it is unlocked/reachable and the app token is valid.`}
        </div>
      ) : null}

      {error ? <div className="inline-error">{error}</div> : null}
      {secrets.isError ? (
        <div className="inline-error">
          {secrets.error instanceof Error ? secrets.error.message : String(secrets.error)}
        </div>
      ) : null}

      <section className="settings-card">
        <div className="settings-card-head">
          <span className="settings-icon">
            <KeyRound size={16} />
          </span>
          <div>
            <h2>Stored secrets</h2>
            <p>
              {list.length === 0
                ? 'No secrets yet.'
                : `${list.length} secret${list.length === 1 ? '' : 's'} available to all VMs.`}
            </p>
          </div>
          {settings.data ? (
            <span
              className={cn('key-state', settings.data.secretsReady ? 'ok' : 'missing')}
            >
              <ShieldCheck size={12} />{' '}
              {settings.data.secretsBackend === 'openbao' ? 'OpenBao' : 'Local'}
              {settings.data.secretsReady ? '' : ' · unavailable'}
            </span>
          ) : null}
        </div>

        {secrets.isLoading ? (
          <div className="pane-loading">
            <Loader2 className="spin" size={18} /> Loading secrets…
          </div>
        ) : list.length === 0 ? (
          <div className="pane-empty tall">
            <KeyRound size={28} />
            <h3>No secrets yet</h3>
            <p>
              Add a GitHub token, an API key, or any other credential. VMs can read it with{' '}
              <code>klamp-secret get NAME</code>.
            </p>
          </div>
        ) : (
          <div className="secrets-table">
            <div className="secret-row head">
              <span>Name</span>
              <span>Description</span>
              <span>Last used</span>
              <span />
            </div>
            {list.map((secret) => (
              <div className="secret-row" key={secret.id}>
                <span className="secret-name">{secret.name}</span>
                <span className="secret-desc">
                  {secret.description || <em>No description</em>}
                </span>
                <span className="secret-meta">{usageText(secret)}</span>
                <span className="secret-actions">
                  <button
                    className="icon-btn"
                    title="Copy value"
                    aria-label={`Copy ${secret.name}`}
                    onClick={() => reveal.mutate(secret.id)}
                    disabled={reveal.isPending && reveal.variables === secret.id}
                  >
                    {copiedId === secret.id ? (
                      <Check size={15} className="ok-text" />
                    ) : reveal.isPending && reveal.variables === secret.id ? (
                      <Loader2 size={15} className="spin" />
                    ) : (
                      <Copy size={15} />
                    )}
                  </button>
                  <button
                    className="icon-btn"
                    title="Edit secret"
                    aria-label={`Edit ${secret.name}`}
                    onClick={() => setEditor({ mode: 'edit', secret })}
                  >
                    <Pencil size={15} />
                  </button>
                  <button
                    className="icon-btn danger"
                    title="Delete secret"
                    aria-label={`Delete ${secret.name}`}
                    onClick={() => {
                      if (window.confirm(`Delete secret "${secret.name}"?`)) {
                        remove.mutate(secret.id);
                      }
                    }}
                  >
                    <Trash2 size={15} />
                  </button>
                </span>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="settings-card">
        <div className="settings-card-head">
          <span className="settings-icon">
            <Terminal size={16} />
          </span>
          <div>
            <h2>Using secrets in a VM</h2>
            <p>
              The helper talks to a host broker over the sandbox's guestfwd channel. Changes made
              here are visible on the next lookup.
            </p>
          </div>
        </div>
        <pre className="secret-snippet">
          <code>{`# list available names
klamp-secret list

# use a value without printing it
GITHUB_TOKEN="$(klamp-secret get github_token --raw)" git push

# load everything as environment variables for one command
eval "$(klamp-secret env)" && npm publish

# git HTTPS credentials are wired automatically for common hosts
git clone https://github.com/your-org/your-repo`}</code>
        </pre>
        <div className="info-box">
          Each VM gets <code>/usr/local/bin/klamp-secret</code> on boot. A secret named{' '}
          <code>github_token</code> is offered to git for <code>github.com</code>;{' '}
          <code>gitlab_token</code> and <code>bitbucket_token</code> work the same way. Tool output
          containing a known value is redacted before it reaches the model.
        </div>
      </section>

      <section className="settings-card">
        <div className="settings-card-head">
          <span className="settings-icon">
            <History size={16} />
          </span>
          <div>
            <h2>Recent secret access</h2>
            <p>
              Structured audit trail for UI actions, guest reads, and token lifecycle events.
              Values and tokens are never recorded.
            </p>
          </div>
          <span className="key-state">
            {audit.data ? `${audit.data.length} recent` : 'Loading'}
          </span>
        </div>

        {audit.isLoading ? (
          <div className="pane-loading">
            <Loader2 className="spin" size={18} /> Loading audit events…
          </div>
        ) : audit.isError ? (
          <div className="inline-error">
            {audit.error instanceof Error ? audit.error.message : String(audit.error)}
          </div>
        ) : (audit.data?.length ?? 0) === 0 ? (
          <div className="pane-empty">
            <History size={22} />
            <h3>No access events yet</h3>
            <p>Secret reads, UI changes, and guest token issuance will appear here.</p>
          </div>
        ) : (
          <div className="audit-table">
            <div className="audit-row head">
              <span>Time</span>
              <span>Action</span>
              <span>Secret</span>
              <span>Actor</span>
              <span>Result</span>
            </div>
            {audit.data?.map((event) => (
              <div
                className="audit-row"
                key={event.id}
                title={[event.error, event.detail, `trace ${event.traceId}`]
                  .filter(Boolean)
                  .join('\n')}
              >
                <span className="audit-time">
                  {timeAgo(event.createdAt)}
                  <small>{event.traceId.slice(0, 8)}</small>
                </span>
                <span className="audit-action">{event.action}</span>
                <span className="audit-secret">{event.secretName ?? '—'}</span>
                <span className="audit-actor">{auditActor(event)}</span>
                <span className={cn('audit-outcome', event.outcome)}>
                  {event.outcome}
                  {event.statusCode ? ` ${event.statusCode}` : ''}
                  {event.durationMs !== null ? ` · ${event.durationMs}ms` : ''}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>

      {editor ? (
        <SecretEditor
          secret={editor.mode === 'edit' ? editor.secret : undefined}
          onClose={() => setEditor(null)}
          onSaved={onSaved}
        />
      ) : null}
    </div>
  );
}
