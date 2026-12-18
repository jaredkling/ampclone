import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Check,
  Cpu,
  ExternalLink,
  HardDrive,
  KeyRound,
  Loader2,
  RefreshCw,
  Save,
  Server,
  ShieldCheck,
  Smartphone,
  Timer,
  TriangleAlert,
} from 'lucide-react';
import type { SettingsPatch } from '@klamp/shared';
import { api } from '../api';
import { GitHubCard } from '../components/GitHubCard';
import { ModelPicker } from '../components/ModelPicker';
import { cn, formatBytes } from '../lib';

export function SettingsPage() {
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: ['settings'], queryFn: api.settings });
  const models = useQuery({ queryKey: ['models'], queryFn: api.models, staleTime: 30 * 60_000 });
  const stats = useQuery({ queryKey: ['stats'], queryFn: api.stats });

  const [keyInput, setKeyInput] = useState('');
  const [keyResult, setKeyResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [idleMinutes, setIdleMinutes] = useState('10');
  const [vcpu, setVcpu] = useState('4');
  const [ram, setRam] = useState('4096');

  useEffect(() => {
    if (!settings.data) return;
    setIdleMinutes(String(Math.round(settings.data.idleSuspendSeconds / 60)));
    setVcpu(String(settings.data.vmVcpu));
    setRam(String(settings.data.vmRamMb));
  }, [settings.data]);

  const save = useMutation({
    mutationFn: (patch: SettingsPatch) => api.updateSettings(patch),
    onSuccess: (data, patch) => {
      qc.setQueryData(['settings'], data);
      setError(null);
      if (patch.openRouterKey !== undefined) setKeyInput('');
      setSaved('Saved');
      window.setTimeout(() => setSaved(null), 1800);
    },
    onError: (err) => setError(err instanceof Error ? err.message : String(err)),
  });

  const testKey = useMutation({
    mutationFn: () => api.testKey(keyInput.trim() || undefined),
    onSuccess: (result) => setKeyResult(result),
    onError: (err) =>
      setKeyResult({ ok: false, message: err instanceof Error ? err.message : String(err) }),
  });

  const refreshModels = useMutation({
    mutationFn: api.refreshModels,
    onSuccess: (list) => {
      qc.setQueryData(['models'], list);
      setSaved('Model catalog refreshed');
      window.setTimeout(() => setSaved(null), 2000);
    },
    onError: (err) => setError(err instanceof Error ? err.message : String(err)),
  });

  const s = settings.data;

  return (
    <div className="page settings-page">
      <header className="page-head">
        <div>
          <h1>Settings</h1>
          <p>Model providers, sandbox defaults, and host status.</p>
        </div>
        {saved ? (
          <span className="saved-badge">
            <Check size={13} /> {saved}
          </span>
        ) : null}
      </header>

      {error ? <div className="inline-error">{error}</div> : null}

      <section className="settings-card">
        <div className="settings-card-head">
          <span className="settings-icon">
            <KeyRound size={16} />
          </span>
          <div>
            <h2>OpenRouter</h2>
            <p>OpenRouter pricing and context come from its catalog.</p>
          </div>
          <span
            className={cn(
              'key-state',
              s?.hasOpenRouterKey ? 'ok' : 'missing',
            )}
          >
            {s?.hasOpenRouterKey ? 'Key configured' : 'No key'}
          </span>
        </div>
        {s?.openRouterKeySource === 'env' ? (
          <div className="info-box">
            Using <code>OPENROUTER_API_KEY</code> from the environment. A key saved here is ignored
            while the environment variable is set.
          </div>
        ) : null}
        <div className="settings-row">
          <div className="settings-label">
            <strong>API key</strong>
            <span>
              {s?.openRouterKeySource === 'settings'
                ? 'Stored locally in the app database.'
                : 'Create one at openrouter.ai/keys.'}
            </span>
          </div>
          <div className="settings-control key-control">
            <input
              className="text-input"
              type="password"
              autoComplete="off"
              placeholder={s?.hasOpenRouterKey ? '••••••••••••••••' : 'sk-or-v1-…'}
              value={keyInput}
              onChange={(event) => setKeyInput(event.target.value)}
            />
            <button
              className="btn"
              disabled={save.isPending}
              onClick={() => save.mutate({ openRouterKey: keyInput.trim() || null })}
            >
              <Save size={14} /> Save
            </button>
            <button
              className="btn ghost"
              onClick={() => testKey.mutate()}
              disabled={testKey.isPending}
            >
              {testKey.isPending ? <Loader2 size={14} className="spin" /> : null} Test
            </button>
          </div>
        </div>
        {keyResult ? (
          <div className={cn('key-result', keyResult.ok ? 'ok' : 'bad')}>
            {keyResult.ok ? <ShieldCheck size={14} /> : <TriangleAlert size={14} />}
            {keyResult.message}
          </div>
        ) : null}
        <div className="settings-row">
          <div className="settings-label">
            <strong>Default model</strong>
            <span>Used for new threads and as a fallback in the composer.</span>
          </div>
          <div className="settings-control">
            <ModelPicker
              value={s?.defaultModel ?? ''}
              models={models.data ?? []}
              onChange={(defaultModel) => save.mutate({ defaultModel })}
            />
            <button
              className="btn ghost small"
              onClick={() => refreshModels.mutate()}
              disabled={refreshModels.isPending}
            >
              <RefreshCw size={13} className={refreshModels.isPending ? 'spin' : ''} /> Refresh catalog
            </button>
          </div>
        </div>
        <div className="settings-row">
          <div className="settings-label">
            <strong>Pricing</strong>
            <span>
              Per-turn estimates use live input/output prices.{' '}
              <a
                href="https://openrouter.ai/models"
                target="_blank"
                rel="noreferrer"
                className="link"
              >
                Browse models <ExternalLink size={11} />
              </a>
            </span>
          </div>
          <div className="settings-control">
            <span className="muted">
              {models.data ? `${models.data.length} models available` : 'Loading…'}
            </span>
          </div>
        </div>
      </section>

      <section className="settings-card">
        <div className="settings-card-head">
          <span className="settings-icon"><KeyRound size={16} /></span>
          <div>
            <h2>ChatGPT plan</h2>
            <p>Use an eligible ChatGPT plan for models. This does not sign you into Klamp itself.</p>
          </div>
          <span className={cn('key-state', s?.hasChatGPTPlan ? 'ok' : 'missing')}>
            {s?.hasChatGPTPlan ? 'Host session configured' : s?.chatGPTPlanEnabled ? 'Setup required' : 'Off'}
          </span>
        </div>
        <div className="settings-row">
          <div className="settings-label">
            <strong>Sign in on your computer</strong>
            <span>Run Klamp’s local sign-in on a trusted computer. Keep the credential file off the PWA and out of chat.</span>
          </div>
          <div className="settings-control">
            <a className="link" href="/chatgpt-plan.txt" target="_blank" rel="noreferrer">Host setup <ExternalLink size={11} /></a>
            <a className="link" href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer">Manage usage <ExternalLink size={11} /></a>
          </div>
        </div>
      </section>

      <GitHubCard />

      <section className="settings-card">
        <div className="settings-card-head">
          <span className="settings-icon">
            <Timer size={16} />
          </span>
          <div>
            <h2>VM lifecycle</h2>
            <p>Idle sandboxes are suspended to release RAM and CPU; state is saved for instant resume.</p>
          </div>
        </div>
        <div className="settings-row">
          <div className="settings-label">
            <strong>Idle suspend</strong>
            <span>No tool calls, terminal input, or portal traffic for this long. 0 disables.</span>
          </div>
          <div className="settings-control inline">
            <input
              className="text-input short"
              type="number"
              min={0}
              max={1440}
              value={idleMinutes}
              onChange={(event) => setIdleMinutes(event.target.value)}
              onBlur={() => {
                const seconds = Math.round(Number(idleMinutes) * 60);
                if (Number.isFinite(seconds) && seconds >= 0) {
                  save.mutate({ idleSuspendSeconds: seconds });
                }
              }}
            />
            <span className="muted">minutes</span>
          </div>
        </div>
        <div className="settings-row">
          <div className="settings-label">
            <strong>Default VM size</strong>
            <span>Applied to newly created threads. Existing threads keep their allocation.</span>
          </div>
          <div className="settings-control inline">
            <Cpu size={14} />
            <input
              className="text-input short"
              type="number"
              min={1}
              max={16}
              value={vcpu}
              onChange={(event) => setVcpu(event.target.value)}
              onBlur={() => {
                const n = Number(vcpu);
                if (Number.isInteger(n) && n > 0) save.mutate({ vmVcpu: n });
              }}
            />
            <span className="muted">vCPU</span>
            <HardDrive size={14} />
            <input
              className="text-input short"
              type="number"
              min={512}
              max={65536}
              step={512}
              value={ram}
              onChange={(event) => setRam(event.target.value)}
              onBlur={() => {
                const n = Number(ram);
                if (Number.isInteger(n) && n >= 512) save.mutate({ vmRamMb: n });
              }}
            />
            <span className="muted">MB RAM</span>
          </div>
        </div>
      </section>

      <section className="settings-card">
        <div className="settings-card-head">
          <span className="settings-icon">
            <Server size={16} />
          </span>
          <div>
            <h2>Host & sandbox</h2>
            <p>Local QEMU/KVM setup and disk footprint.</p>
          </div>
        </div>
        <div className="settings-grid">
          <div className="settings-kv">
            <span>KVM / QEMU</span>
            <strong className={s?.qemuAvailable ? 'ok-text' : 'danger-text'}>
              {s?.qemuAvailable ? 'Available' : 'Not found'}
            </strong>
          </div>
          <div className="settings-kv">
            <span>Base image</span>
            <strong className={s?.baseImageReady ? 'ok-text' : 'warn-text'}>
              {s?.baseImageReady ? 'Prepared' : 'Not prepared yet'}
            </strong>
          </div>
          <div className="settings-kv">
            <span>Secrets</span>
            <strong
              className={s?.secretsEnabled && s?.secretsReady ? 'ok-text' : 'warn-text'}
            >
              {s?.secretsEnabled
                ? `${s.secretCount} in ${s.secretsBackend === 'openbao' ? 'OpenBao' : 'local'}`
                : 'Broker disabled'}
            </strong>
          </div>
          <div className="settings-kv">
            <span>Portal domain</span>
            <strong>
              <code>*.{s?.portalDomain}</code>
            </strong>
          </div>
          <div className="settings-kv">
            <span>App port</span>
            <strong>{s?.appPort}</strong>
          </div>
          <div className="settings-kv">
            <span>Sandbox disk</span>
            <strong>{formatBytes(stats.data?.diskBytes ?? 0)}</strong>
          </div>
          <div className="settings-kv">
            <span>Threads</span>
            <strong>
              {stats.data?.runningVms ?? 0} running / {stats.data?.totalVms ?? 0} total
            </strong>
          </div>
        </div>
        <div className="info-box">
          VMs use qcow2 copy-on-write overlays: the prepared base image is shared read-only, and each
          thread only consumes disk for blocks it changes. Suspending saves VM memory into the
          overlay so resume is instant.
        </div>
      </section>

      <section className="settings-card">
        <div className="settings-card-head">
          <span className="settings-icon">
            <Smartphone size={16} />
          </span>
          <div>
            <h2>Install as an app</h2>
            <p>This is a PWA. It can run standalone on Android, iOS, and desktop.</p>
          </div>
        </div>
        <div className="install-hint">
          <p>
            On Chrome/Edge: use the install icon in the address bar, or “Install app”. On Android,
            open the browser menu and choose “Add to Home screen”. On iOS Safari, use Share → “Add
            to Home Screen”.
          </p>
        </div>
      </section>
    </div>
  );
}
