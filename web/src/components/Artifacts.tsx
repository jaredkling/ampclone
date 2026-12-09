import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Check,
  Code2,
  Download,
  FileText,
  Film,
  Image as ImageIcon,
  Link2,
  Loader2,
  Package,
  Trash2,
  Upload,
} from 'lucide-react';
import type { Artifact, Thread } from '@klamp/shared';
import { api } from '../api';
import { cn, formatBytes, timeAgo } from '../lib';
import { Modal } from './Modal';

export function ArtifactCard({
  artifact,
  onOpen,
  showThread,
}: {
  artifact: Artifact;
  onOpen: () => void;
  showThread?: boolean;
}) {
  const isImage = artifact.mime.startsWith('image/');
  const isVideo = artifact.mime.startsWith('video/');
  const isHtml = artifact.mime === 'text/html';
  return (
    <button type="button" className="artifact-card" onClick={onOpen}>
      <div className="artifact-thumb">
        {isImage ? (
          <img
            src={api.artifactUrl(artifact.id, false, artifact.version)}
            alt={artifact.name}
            loading="lazy"
          />
        ) : isVideo ? (
          <video
            src={api.artifactUrl(artifact.id, false, artifact.version)}
            muted
            preload="metadata"
          />
        ) : isHtml ? (
          <div className="artifact-file-icon html">
            <Code2 size={22} />
          </div>
        ) : (
          <div className="artifact-file-icon">
            <FileText size={22} />
          </div>
        )}
      </div>
      <div className="artifact-meta">
        <div className="artifact-name">{artifact.name}</div>
        <div className="artifact-sub">
          {showThread ? `${artifact.threadTitle} · ` : ''}
          {artifact.versionCount > 1 ? `v${artifact.version} · ` : ''}
          {formatBytes(artifact.size)} · {timeAgo(artifact.updatedAt)}
        </div>
        {artifact.description ? (
          <div className="artifact-desc">{artifact.description}</div>
        ) : null}
      </div>
    </button>
  );
}

export function ArtifactPreview({
  artifact,
  onClose,
}: {
  artifact: Artifact;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [copied, setCopied] = useState(false);
  const [selectedVersion, setSelectedVersion] = useState(artifact.version);

  useEffect(() => {
    setSelectedVersion(artifact.version);
  }, [artifact.id, artifact.version]);

  const versions = useQuery({
    queryKey: ['artifact-versions', artifact.id],
    queryFn: () => api.artifactVersions(artifact.id),
  });

  const selected = versions.data?.find((version) => version.version === selectedVersion);
  const versionCount = versions.data?.length ?? artifact.versionCount;
  const currentUrl = selected?.url ?? api.artifactUrl(artifact.id, false, selectedVersion);
  const currentMime = selected?.mime ?? artifact.mime;
  const currentSize = selected?.size ?? artifact.size;

  const isImage = currentMime.startsWith('image/');
  const isVideo = currentMime.startsWith('video/');
  const isAudio = currentMime.startsWith('audio/');
  const isPdf = currentMime === 'application/pdf';
  const isHtml = currentMime === 'text/html';
  const isText =
    currentMime.startsWith('text/') ||
    currentMime === 'application/json' ||
    currentMime === 'image/svg+xml';

  const text = useQuery({
    queryKey: ['artifact-text', artifact.id, selectedVersion],
    queryFn: async () => {
      const res = await fetch(currentUrl);
      if (!res.ok) throw new Error(`Could not load artifact (${res.status})`);
      return res.text();
    },
    enabled: isText && !isImage && !isHtml,
  });

  const remove = useMutation({
    mutationFn: () => api.deleteArtifact(artifact.id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['artifacts'] });
      onClose();
    },
  });

  const copyLink = async () => {
    const url = new URL(currentUrl, window.location.origin).toString();
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      window.prompt('Copy artifact URL', url);
    }
  };

  return (
    <Modal
      title={artifact.name}
      subtitle={`${artifact.threadTitle} · v${selectedVersion} of ${versionCount} · ${formatBytes(currentSize)} · ${new Date(artifact.updatedAt).toLocaleString()}`}
      onClose={onClose}
      wide
      footer={
        <>
          {artifact.description ? <span className="modal-desc">{artifact.description}</span> : <span />}
          <div className="modal-actions">
            <button
              className="btn ghost danger-text"
              onClick={() => {
                if (
                  window.confirm(
                    `Delete artifact "${artifact.name}" and all ${versionCount} version(s)?`,
                  )
                ) {
                  remove.mutate();
                }
              }}
            >
              {remove.isPending ? <Loader2 size={14} className="spin" /> : <Trash2 size={14} />}
              Delete
            </button>
            <button className="btn ghost" onClick={() => void copyLink()}>
              {copied ? <Check size={14} /> : <Link2 size={14} />}
              {copied ? 'Copied' : 'Copy link'}
            </button>
            <a
              className="btn primary"
              href={api.artifactUrl(artifact.id, true, selectedVersion)}
              download={artifact.name}
            >
              <Download size={14} /> Download
            </a>
          </div>
        </>
      }
    >
      <div className="artifact-preview">
        {versionCount > 1 ? (
          <div className="artifact-version-bar">
            <span>Version</span>
            <select
              className="select"
              value={selectedVersion}
              onChange={(event) => setSelectedVersion(Number(event.target.value))}
            >
              {versions.data ? (
                versions.data.map((version) => (
                  <option key={version.id} value={version.version}>
                    v{version.version} · {new Date(version.createdAt).toLocaleString()}
                  </option>
                ))
              ) : (
                <option value={artifact.version}>v{artifact.version}</option>
              )}
            </select>
          </div>
        ) : null}
        {isImage ? (
          <img src={currentUrl} alt={artifact.name} />
        ) : isVideo ? (
          <video src={currentUrl} controls autoPlay />
        ) : isAudio ? (
          <div className="audio-preview">
            <Film size={26} />
            <audio src={currentUrl} controls />
          </div>
        ) : isHtml || isPdf ? (
          <iframe
            src={currentUrl}
            title={artifact.name}
            sandbox={
              isHtml
                ? 'allow-scripts allow-forms allow-modals allow-popups allow-downloads'
                : undefined
            }
          />
        ) : isText ? (
          text.isLoading ? (
            <div className="pane-loading">
              <Loader2 size={18} className="spin" /> Loading…
            </div>
          ) : (
            <pre className="artifact-text">{text.data}</pre>
          )
        ) : (
          <div className="pane-empty">
            <Package size={26} />
            <p>No inline preview for {artifact.mime || 'this file type'}.</p>
            <a
              className="btn"
              href={api.artifactUrl(artifact.id, true, selectedVersion)}
              download={artifact.name}
            >
              <Download size={14} /> Download file
            </a>
          </div>
        )}
      </div>
    </Modal>
  );
}

export function ArtifactsView({ thread }: { thread: Thread }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState<Artifact | null>(null);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const artifacts = useQuery({
    queryKey: ['artifacts', thread.id],
    queryFn: () => api.artifacts(thread.id),
  });

  const upload = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setUploading(true);
    setError(null);
    try {
      for (const file of Array.from(files)) {
        await api.uploadArtifact(thread.id, file);
      }
      void qc.invalidateQueries({ queryKey: ['artifacts'] });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
      if (inputRef.current) inputRef.current.value = '';
    }
  };

  const list = artifacts.data ?? [];

  return (
    <div className="artifacts-view">
      <div className="pane-topbar">
        <div>
          <h2>Artifacts</h2>
          <p>
            Durable deliverables: interactive HTML docs and plans, screenshots, reports,
            recordings, and datasets. Not a log of intermediate checks.
          </p>
        </div>
        <button className="btn" onClick={() => inputRef.current?.click()} disabled={uploading}>
          {uploading ? <Loader2 size={14} className="spin" /> : <Upload size={14} />}
          Upload from device
        </button>
        <input
          ref={inputRef}
          type="file"
          hidden
          multiple
          onChange={(event) => void upload(event.target.files)}
        />
      </div>
      {error ? <div className="inline-error">{error}</div> : null}
      {artifacts.isLoading ? (
        <div className="pane-loading">
          <Loader2 className="spin" size={18} /> Loading artifacts…
        </div>
      ) : list.length === 0 ? (
        <div className="pane-empty tall">
          <ImageIcon size={26} />
          <h3>No artifacts yet</h3>
          <p>
            Ask the agent for a final HTML plan/report or visual deliverable, or select a file in
            the Files tab and choose “Save as artifact”.
          </p>
        </div>
      ) : (
        <div className="artifact-grid">
          {list.map((artifact) => (
            <ArtifactCard key={artifact.id} artifact={artifact} onOpen={() => setOpen(artifact)} />
          ))}
        </div>
      )}
      {open ? <ArtifactPreview artifact={open} onClose={() => setOpen(null)} /> : null}
    </div>
  );
}

export function ArtifactGrid({
  artifacts,
  showThread,
}: {
  artifacts: Artifact[];
  showThread?: boolean;
}) {
  const [open, setOpen] = useState<Artifact | null>(null);
  return (
    <div className={cn('artifact-grid')}>
      {artifacts.map((artifact) => (
        <ArtifactCard
          key={artifact.id}
          artifact={artifact}
          showThread={showThread}
          onOpen={() => setOpen(artifact)}
        />
      ))}
      {open ? <ArtifactPreview artifact={open} onClose={() => setOpen(null)} /> : null}
    </div>
  );
}
