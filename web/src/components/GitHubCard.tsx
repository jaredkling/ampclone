import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Check,
  Copy,
  ExternalLink,
  Github,
  Loader2,
  LogOut,
  Plug,
  RefreshCw,
  TriangleAlert,
} from 'lucide-react';
import type { GitHubDeviceStart, SettingsPatch } from '@amp/shared';
import { api } from '../api';
import { cn } from '../lib';
import { Modal } from './Modal';

function expiryText(ts: number | null): string {
  if (!ts) return 'no expiry';
  const seconds = Math.round((ts - Date.now()) / 1000);
  if (seconds <= 0) return 'expired';
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))}m`;
  if (seconds < 86_400) return `${Math.round(seconds / 3600)}h`;
  return `${Math.round(seconds / 86_400)}d`;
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

function DeviceFlowModal({
  onClose,
  onConnected,
}: {
  onClose: () => void;
  onConnected: () => void;
}) {
  const [flow, setFlow] = useState<GitHubDeviceStart | null>(null);
  const [message, setMessage] = useState('Starting GitHub device flow…');
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const started = useRef(false);
  const finished = useRef(false);
  const onConnectedRef = useRef(onConnected);

  useEffect(() => {
    onConnectedRef.current = onConnected;
  }, [onConnected]);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void api
      .githubDeviceStart()
      .then((result) => {
        setFlow(result);
        setMessage('Waiting for GitHub authorization…');
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : String(err));
      });
  }, []);

  useEffect(() => {
    if (!flow || error || finished.current) return;
    let cancelled = false;
    let timer: number | undefined;

    const poll = async () => {
      if (cancelled || finished.current) return;
      try {
        const result = await api.githubDevicePoll(flow.flowId);
        if (cancelled || finished.current) return;
        if (result.status === 'connected') {
          finished.current = true;
          onConnectedRef.current();
          return;
        }
        if (result.status === 'error') {
          setError(result.error);
          return;
        }
        setMessage(result.message);
        timer = window.setTimeout(poll, Math.max(2, result.interval) * 1000);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      }
    };

    timer = window.setTimeout(poll, Math.max(2, flow.interval) * 1000);
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [flow, error]);

  return (
    <Modal
      title="Connect GitHub"
      subtitle="Authorize Ampclone with a one-time device code. No client secret is used."
      onClose={onClose}
      footer={
        <button className="btn ghost" onClick={onClose}>
          Close
        </button>
      }
    >
      <div className="github-device">
        {error ? (
          <div className="inline-error">
            <TriangleAlert size={14} /> {error}
          </div>
        ) : null}

        {error ? null : flow ? (
          <>
            <p>
              Open{' '}
              <a
                className="link"
                href={flow.verificationUri}
                target="_blank"
                rel="noreferrer"
              >
                {flow.verificationUri} <ExternalLink size={11} />
              </a>{' '}
              and enter this code:
            </p>
            <div className="github-code-row">
              <code className="github-code">{flow.userCode}</code>
              <button
                className="btn small"
                onClick={() => {
                  void copyText(flow.userCode).then(() => {
                    setCopied(true);
                    window.setTimeout(() => setCopied(false), 1500);
                  });
                }}
              >
                {copied ? <Check size={14} /> : <Copy size={14} />}
                {copied ? 'Copied' : 'Copy'}
              </button>
            </div>
            <p className="muted github-wait">
              <Loader2 size={14} className="spin" />
              {message}
            </p>
          </>
        ) : (
          <div className="pane-loading">
            <Loader2 size={18} className="spin" /> {message}
          </div>
        )}
      </div>
    </Modal>
  );
}

export function GitHubCard() {
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: ['settings'], queryFn: api.settings });
  const status = useQuery({
    queryKey: ['github-status'],
    queryFn: api.githubStatus,
    refetchInterval: 30_000,
  });

  const [clientId, setClientId] = useState('');
  const [connectOpen, setConnectOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setClientId(settings.data?.githubClientId ?? '');
  }, [settings.data?.githubClientId]);

  const saveClientId = useMutation({
    mutationFn: (githubClientId: string) =>
      api.updateSettings({ githubClientId } as SettingsPatch),
    onSuccess: (data) => {
      qc.setQueryData(['settings'], data);
      void qc.invalidateQueries({ queryKey: ['github-status'] });
      setError(null);
      setNotice('Client ID saved');
      window.setTimeout(() => setNotice(null), 1800);
    },
    onError: (err) => setError(err instanceof Error ? err.message : String(err)),
  });

  const disconnect = useMutation({
    mutationFn: api.githubDisconnect,
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['github-status'] });
      void qc.invalidateQueries({ queryKey: ['settings'] });
      void qc.invalidateQueries({ queryKey: ['secrets'] });
      void qc.invalidateQueries({ queryKey: ['secret-audit'] });
      setNotice('GitHub disconnected');
      window.setTimeout(() => setNotice(null), 1800);
    },
    onError: (err) => setError(err instanceof Error ? err.message : String(err)),
  });

  const onConnected = () => {
    setConnectOpen(false);
    void qc.invalidateQueries({ queryKey: ['github-status'] });
    void qc.invalidateQueries({ queryKey: ['settings'] });
    void qc.invalidateQueries({ queryKey: ['secrets'] });
    void qc.invalidateQueries({ queryKey: ['secret-audit'] });
    setNotice('GitHub connected');
    window.setTimeout(() => setNotice(null), 1800);
  };

  const s = status.data;
  const configured = s?.configured ?? Boolean(settings.data?.githubClientId);

  return (
    <section className="settings-card">
      <div className="settings-card-head">
        <span className="settings-icon">
          <Github size={16} />
        </span>
        <div>
          <h2>GitHub</h2>
          <p>
            Connect GitHub for HTTPS clone and push. Ampclone stores a refreshable OAuth
            token in the secret backend; the existing git credential helper uses it.
          </p>
        </div>
        <span className={cn('key-state', s?.connected ? 'ok' : configured ? 'missing' : '')}>
          {s?.connected ? `@${s.login ?? 'connected'}` : configured ? 'Not connected' : 'Not configured'}
        </span>
      </div>

      {error ? <div className="inline-error">{error}</div> : null}
      {status.isError ? (
        <div className="inline-error">
          {status.error instanceof Error ? status.error.message : String(status.error)}
        </div>
      ) : null}
      {notice ? (
        <span className="saved-badge">
          <Check size={13} /> {notice}
        </span>
      ) : null}

      <div className="settings-row">
        <div className="settings-label">
          <strong>OAuth App client ID</strong>
          <span>
            Create an OAuth App and enable Device Flow. A callback URL is required by GitHub
            but is not used by device flow. Scopes are set by{' '}
            <code>GITHUB_OAUTH_SCOPES</code> (default <code>repo workflow</code>).
          </span>
        </div>
        <div className="settings-control key-control">
          <input
            className="text-input mono-input"
            value={clientId}
            spellCheck={false}
            autoComplete="off"
            placeholder="Iv1.…"
            onChange={(event) => setClientId(event.target.value)}
          />
          <button
            className="btn"
            disabled={saveClientId.isPending || clientId.trim() === (settings.data?.githubClientId ?? '')}
            onClick={() => saveClientId.mutate(clientId.trim())}
          >
            Save
          </button>
          <a
            className="btn ghost small"
            href="https://github.com/settings/applications/new"
            target="_blank"
            rel="noreferrer"
          >
            Create app <ExternalLink size={12} />
          </a>
        </div>
      </div>

      {!configured ? (
        <div className="info-box">
          Register a GitHub OAuth App, enable <strong>Device Flow</strong> in its settings, then
          paste the client ID above. No client secret is needed.
        </div>
      ) : s?.connected ? (
        <>
          <div className="settings-row">
            <div className="settings-label">
              <strong>Connected account</strong>
              <span>
                @{s.login ?? 'unknown'} · scopes {s.scopes.length > 0 ? s.scopes.join(', ') : 'none'}
              </span>
            </div>
            <div className="settings-control">
              <span className="muted">
                token expires in {expiryText(s.expiresAt)}
                {s.hasRefreshToken ? ' · auto-refresh enabled' : ''}
              </span>
              <button
                className="btn ghost"
                onClick={() => {
                  if (window.confirm('Disconnect GitHub and remove the stored tokens?')) {
                    disconnect.mutate();
                  }
                }}
                disabled={disconnect.isPending}
              >
                {disconnect.isPending ? (
                  <Loader2 size={14} className="spin" />
                ) : (
                  <LogOut size={14} />
                )}
                Disconnect
              </button>
            </div>
          </div>
          <div className="info-box">
            Clone and push with HTTPS, e.g. <code>git clone https://github.com/org/repo.git</code>.
            The token is stored in the secret backend as <code>github_token</code>; the internal
            refresh token is hidden from the UI and guest VMs.
          </div>
        </>
      ) : (
        <div className="settings-row">
          <div className="settings-label">
            <strong>Authorize Ampclone</strong>
            <span>Uses GitHub device flow; no callback URL or client secret.</span>
          </div>
          <div className="settings-control">
            <button
              className="btn primary"
              onClick={() => setConnectOpen(true)}
              disabled={!configured}
            >
              <Plug size={14} /> Connect GitHub
            </button>
            <button
              className="btn ghost small"
              onClick={() => void qc.invalidateQueries({ queryKey: ['github-status'] })}
              disabled={status.isFetching}
            >
              <RefreshCw size={13} className={status.isFetching ? 'spin' : ''} /> Refresh
            </button>
          </div>
        </div>
      )}

      {connectOpen ? (
        <DeviceFlowModal onClose={() => setConnectOpen(false)} onConnected={onConnected} />
      ) : null}
    </section>
  );
}
