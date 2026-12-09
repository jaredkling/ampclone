import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Check,
  Copy,
  ExternalLink,
  Globe2,
  Loader2,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import type { Portal, PortInfo, Thread } from '@klamp/shared';
import { api } from '../api';

export function PortalsView({ thread }: { thread: Thread }) {
  const qc = useQueryClient();
  const [port, setPort] = useState('');
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const copyTimer = useRef<number | null>(null);

  const portals = useQuery({
    queryKey: ['portals', thread.id],
    queryFn: () => api.portals(thread.id),
  });
  const ports = useQuery({
    queryKey: ['ports', thread.id],
    queryFn: () => api.ports(thread.id),
    retry: false,
    staleTime: 5000,
  });

  useEffect(() => {
    if (port || !ports.data) return;
    const exposed = new Set((portals.data ?? []).map((p) => p.port));
    const candidate = ports.data.ports.find((p) => !exposed.has(p.port));
    if (candidate) setPort(String(candidate.port));
  }, [ports.data, portals.data, port]);

  const create = useMutation({
    mutationFn: (input: { port: number; name?: string }) => api.createPortal(thread.id, input),
    onSuccess: () => {
      setName('');
      setPort('');
      setError(null);
      void qc.invalidateQueries({ queryKey: ['portals', thread.id] });
    },
    onError: (err) => setError(err instanceof Error ? err.message : String(err)),
  });

  const remove = useMutation({
    mutationFn: (portal: Portal) => api.deletePortal(thread.id, portal.id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['portals', thread.id] });
    },
    onError: (err) => setError(err instanceof Error ? err.message : String(err)),
  });

  const copy = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(url);
      if (copyTimer.current) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(null), 1600);
    } catch {
      /* clipboard may require https */
    }
  };

  const exposedPorts = new Set((portals.data ?? []).map((p) => p.port));
  const detected: PortInfo[] = ports.data?.ports ?? [];

  return (
    <div className="portals-view">
      <div className="pane-topbar">
        <div>
          <h2>Portals</h2>
          <p>
            Expose a port from the VM to the browser. Each portal is served at its own hostname;
            this also proxies WebSocket traffic.
          </p>
        </div>
        <button
          className="btn small"
          onClick={() => void ports.refetch()}
          disabled={ports.isFetching}
        >
          <RefreshCw size={13} className={ports.isFetching ? 'spin' : ''} /> Scan ports
        </button>
      </div>

      {error ? <div className="inline-error">{error}</div> : null}

      <form
        className="portal-form"
        onSubmit={(event) => {
          event.preventDefault();
          const n = Number(port);
          if (!Number.isInteger(n) || n < 1 || n > 65535) {
            setError('Enter a valid port (1–65535)');
            return;
          }
          create.mutate({ port: n, name: name.trim() || undefined });
        }}
      >
        <label className="field inline">
          <span>Port</span>
          <input
            className="text-input"
            inputMode="numeric"
            value={port}
            onChange={(event) => setPort(event.target.value)}
            placeholder="3000"
          />
        </label>
        <label className="field inline grow">
          <span>Label</span>
          <input
            className="text-input"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Dev server"
          />
        </label>
        <button className="btn primary" disabled={create.isPending || !port}>
          {create.isPending ? <Loader2 size={14} className="spin" /> : <Plus size={14} />}
          Expose port
        </button>
      </form>

      {detected.length > 0 ? (
        <div className="detected-ports">
          <span className="detected-label">Listening now:</span>
          {detected.map((info) => (
            <button
              key={info.port}
              type="button"
              className={exposedPorts.has(info.port) ? 'port-chip exposed' : 'port-chip'}
              onClick={() => {
                if (!exposedPorts.has(info.port)) {
                  create.mutate({ port: info.port, name: info.process ?? `Port ${info.port}` });
                }
              }}
              title={info.process ? `Process: ${info.process}` : undefined}
            >
              <span>{info.port}</span>
              {info.process ? <em>{info.process}</em> : null}
              {exposedPorts.has(info.port) ? <Check size={11} /> : <Plus size={11} />}
            </button>
          ))}
        </div>
      ) : (
        <p className="muted small">
          {ports.error
            ? 'Start the VM to scan for listening ports.'
            : 'No listening ports detected yet. Start a server on 0.0.0.0 inside the VM and rescan.'}
        </p>
      )}

      {portals.isLoading ? (
        <div className="pane-loading">
          <Loader2 className="spin" size={18} /> Loading portals…
        </div>
      ) : portals.data && portals.data.length > 0 ? (
        <div className="portal-list">
          {portals.data.map((portal) => (
            <div className="portal-card" key={portal.id}>
              <div className="portal-icon">
                <Globe2 size={17} />
              </div>
              <div className="portal-main">
                <div className="portal-name">
                  {portal.name}
                  <span className="portal-port">VM :{portal.port}</span>
                </div>
                <a href={portal.url} target="_blank" rel="noreferrer" className="portal-url">
                  {portal.url}
                </a>
              </div>
              <div className="portal-actions">
                <button className="icon-btn" title="Copy URL" onClick={() => void copy(portal.url)}>
                  {copied === portal.url ? <Check size={15} /> : <Copy size={15} />}
                </button>
                <a className="icon-btn" href={portal.url} target="_blank" rel="noreferrer" title="Open">
                  <ExternalLink size={15} />
                </a>
                <button
                  className="icon-btn danger-text"
                  title="Remove portal"
                  onClick={() => {
                    if (window.confirm(`Remove portal ${portal.name}?`)) remove.mutate(portal);
                  }}
                >
                  <Trash2 size={15} />
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="pane-empty tall">
          <Globe2 size={26} />
          <h3>No portals yet</h3>
          <p>
            Start a web server in the VM (bind <code>0.0.0.0</code>), then expose its port here.
            Portal accesses wake a suspended VM automatically.
          </p>
        </div>
      )}
    </div>
  );
}
