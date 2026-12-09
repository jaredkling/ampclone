import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowUp,
  ChevronRight,
  Download,
  Eye,
  File,
  FileArchive,
  FilePlus,
  FileText,
  Film,
  Folder,
  FolderPlus,
  Home,
  Image as ImageIcon,
  Loader2,
  Music,
  Package,
  Pencil,
  RefreshCw,
  Save,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { FileEntry, Thread } from '@klamp/shared';
import { api } from '../api';
import {
  cn,
  extIcon,
  formatBytes,
  isTextFile,
  joinPath,
  parentPath,
  pathSegments,
  timeAgo,
} from '../lib';
import { Modal } from './Modal';

function EntryIcon({ entry }: { entry: FileEntry }) {
  if (entry.type === 'directory') return <Folder size={15} className="file-icon dir" />;
  const kind = extIcon(entry.name);
  if (kind === 'image') return <ImageIcon size={15} className="file-icon" />;
  if (kind === 'video') return <Film size={15} className="file-icon" />;
  if (kind === 'audio') return <Music size={15} className="file-icon" />;
  if (kind === 'pdf') return <FileArchive size={15} className="file-icon" />;
  if (kind === 'text') return <FileText size={15} className="file-icon" />;
  return <File size={15} className="file-icon" />;
}

function EmptyState({ message }: { message: string }) {
  return (
    <div className="pane-empty">
      <FileText size={20} />
      <p>{message}</p>
    </div>
  );
}

export function FileBrowser({ thread }: { thread: Thread }) {
  const qc = useQueryClient();
  const [path, setPath] = useState(thread.workdir);
  const [pathInput, setPathInput] = useState(thread.workdir);
  const [selected, setSelected] = useState<FileEntry | null>(null);
  const [content, setContent] = useState('');
  const [dirty, setDirty] = useState(false);
  const [previewMode, setPreviewMode] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [folderOpen, setFolderOpen] = useState(false);
  const [folderName, setFolderName] = useState('');
  const [newFileOpen, setNewFileOpen] = useState(false);
  const [newFileName, setNewFileName] = useState('');
  const [artifactOpen, setArtifactOpen] = useState(false);
  const [artifactName, setArtifactName] = useState('');
  const [artifactDescription, setArtifactDescription] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setPath(thread.workdir);
    setPathInput(thread.workdir);
    setSelected(null);
    setDirty(false);
  }, [thread.id, thread.workdir]);

  const files = useQuery({
    queryKey: ['files', thread.id, path],
    queryFn: () => api.listFiles(thread.id, path),
    retry: false,
  });

  const textFile = selected && isTextFile(selected.name);
  const text = useQuery({
    queryKey: ['file-text', thread.id, selected?.path],
    queryFn: () => api.fileText(thread.id, selected!.path),
    enabled: Boolean(selected && textFile),
    retry: false,
  });

  useEffect(() => {
    if (text.data && !dirty) setContent(text.data.content);
  }, [text.data, dirty]);

  const navigate = (next: string) => {
    if (dirty && !window.confirm('Discard unsaved changes?')) return;
    setPath(next);
    setPathInput(next);
    setSelected(null);
    setDirty(false);
  };

  const select = (entry: FileEntry) => {
    if (dirty && !window.confirm('Discard unsaved changes?')) return;
    setSelected(entry);
    setDirty(false);
    setPreviewMode(extIcon(entry.name) !== 'text');
  };

  const save = useMutation({
    mutationFn: () => api.writeFile(thread.id, selected!.path, content),
    onSuccess: () => {
      setDirty(false);
      void qc.invalidateQueries({ queryKey: ['files', thread.id, path] });
      void qc.invalidateQueries({ queryKey: ['file-text', thread.id, selected?.path] });
    },
    onError: (err) => setError(String(err)),
  });

  const remove = useMutation({
    mutationFn: async () => {
      if (!selected) return;
      await api.deleteFile(thread.id, selected.path, selected.type === 'directory');
    },
    onSuccess: () => {
      setSelected(null);
      setDirty(false);
      void qc.invalidateQueries({ queryKey: ['files', thread.id, path] });
    },
    onError: (err) => setError(String(err)),
  });

  const createFolder = useMutation({
    mutationFn: () => api.mkdir(thread.id, joinPath(path, folderName.trim())),
    onSuccess: () => {
      setFolderOpen(false);
      setFolderName('');
      void qc.invalidateQueries({ queryKey: ['files', thread.id, path] });
    },
    onError: (err) => setError(String(err)),
  });

  const createFile = useMutation({
    mutationFn: () => api.writeFile(thread.id, joinPath(path, newFileName.trim()), ''),
    onSuccess: () => {
      setNewFileOpen(false);
      setNewFileName('');
      void qc.invalidateQueries({ queryKey: ['files', thread.id, path] });
    },
    onError: (err) => setError(String(err)),
  });

  const saveArtifact = useMutation({
    mutationFn: () =>
      api.artifactFromVm(thread.id, {
        path: selected!.path,
        name: artifactName.trim() || selected!.name,
        description: artifactDescription.trim(),
      }),
    onSuccess: () => {
      setArtifactOpen(false);
      setArtifactDescription('');
      void qc.invalidateQueries({ queryKey: ['artifacts'] });
      void qc.invalidateQueries({ queryKey: ['thread', thread.id] });
    },
    onError: (err) => setError(String(err)),
  });

  const uploadFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setUploading(true);
    setError(null);
    try {
      for (const file of Array.from(fileList)) {
        const buffer = await file.arrayBuffer();
        await api.uploadFile(thread.id, joinPath(path, file.name), buffer);
      }
      void qc.invalidateQueries({ queryKey: ['files', thread.id, path] });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
      if (fileInput.current) fileInput.current.value = '';
    }
  };

  const segments = pathSegments(path);

  return (
    <div className="files-view">
      <div className="files-toolbar">
        <button
          className="icon-btn"
          onClick={() => navigate(parentPath(path))}
          disabled={path === '/'}
          title="Go up"
        >
          <ArrowUp size={15} />
        </button>
        <button className="icon-btn" onClick={() => navigate(thread.workdir)} title="Workspace root">
          <Home size={15} />
        </button>
        <div className="breadcrumbs">
          {segments.map((segment, index) => (
            <span key={segment.path} className="breadcrumb">
              {index > 0 ? <ChevronRight size={12} /> : null}
              <button type="button" onClick={() => navigate(segment.path)}>
                {segment.name}
              </button>
            </span>
          ))}
        </div>
        <div className="files-toolbar-actions">
          <button
            className="icon-btn"
            title="Refresh"
            onClick={() => void files.refetch()}
          >
            <RefreshCw size={15} className={files.isFetching ? 'spin' : ''} />
          </button>
          <button className="icon-btn" title="New folder" onClick={() => setFolderOpen(true)}>
            <FolderPlus size={15} />
          </button>
          <button className="icon-btn" title="New file" onClick={() => setNewFileOpen(true)}>
            <FilePlus size={15} />
          </button>
          <button
            className="icon-btn"
            title="Upload files"
            onClick={() => fileInput.current?.click()}
          >
            {uploading ? <Loader2 size={15} className="spin" /> : <Upload size={15} />}
          </button>
          <input
            ref={fileInput}
            type="file"
            multiple
            hidden
            onChange={(event) => void uploadFiles(event.target.files)}
          />
        </div>
      </div>
      <form
        className="path-bar"
        onSubmit={(event) => {
          event.preventDefault();
          navigate(pathInput.trim() || thread.workdir);
        }}
      >
        <input
          value={pathInput}
          onChange={(event) => setPathInput(event.target.value)}
          spellCheck={false}
          aria-label="Path"
        />
      </form>

      {error ? (
        <div className="inline-error">
          {error}
          <button className="icon-btn" onClick={() => setError(null)}>
            <X size={14} />
          </button>
        </div>
      ) : null}

      <div className={cn('files-panes', selected && 'has-selection')}>
        <div className="file-list-pane">
          {files.isLoading ? (
            <div className="pane-loading">
              <Loader2 className="spin" size={18} /> Loading files…
            </div>
          ) : files.error ? (
            <div className="pane-empty">
              <FileText size={20} />
              <p>{files.error instanceof Error ? files.error.message : 'Could not list files'}</p>
              <button className="btn small" onClick={() => void files.refetch()}>
                Try again
              </button>
            </div>
          ) : files.data && files.data.entries.length === 0 ? (
            <EmptyState message="This directory is empty. Upload a file or ask the agent to create something." />
          ) : (
            <div className="file-table">
              <div className="file-table-head">
                <span>Name</span>
                <span>Size</span>
                <span>Modified</span>
              </div>
              {files.data?.entries.map((entry) => (
                <button
                  type="button"
                  key={entry.path}
                  className={cn(
                    'file-row',
                    selected?.path === entry.path && 'selected',
                    entry.type === 'directory' && 'is-dir',
                  )}
                  onClick={() =>
                    entry.type === 'directory' ? navigate(entry.path) : select(entry)
                  }
                >
                  <span className="file-name">
                    <EntryIcon entry={entry} />
                    <span>{entry.name}</span>
                  </span>
                  <span className="file-size">
                    {entry.type === 'file' ? formatBytes(entry.size) : '—'}
                  </span>
                  <span className="file-modified">{entry.mtime ? timeAgo(entry.mtime) : '—'}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        {selected ? (
          <div className="file-preview-pane">
            <div className="file-preview-head">
              <div className="file-preview-title">
                <EntryIcon entry={selected} />
                <strong>{selected.name}</strong>
                {dirty ? <span className="dirty-dot" title="Unsaved changes" /> : null}
              </div>
              <div className="file-preview-actions">
                {textFile ? (
                  <button
                    className={cn('icon-btn', !previewMode && 'active')}
                    title="Edit"
                    onClick={() => setPreviewMode(false)}
                  >
                    <Pencil size={15} />
                  </button>
                ) : null}
                <button
                  className={cn('icon-btn', previewMode && 'active')}
                  title="Preview"
                  onClick={() => setPreviewMode(true)}
                >
                  <Eye size={15} />
                </button>
                <button
                  className="icon-btn"
                  title="Download"
                  onClick={() => {
                    const link = document.createElement('a');
                    link.href = api.fileUrl(thread.id, selected.path, true);
                    link.download = selected.name;
                    link.click();
                  }}
                >
                  <Download size={15} />
                </button>
                <button
                  className="icon-btn"
                  title="Save as artifact"
                  onClick={() => {
                    setArtifactName(selected.name);
                    setArtifactDescription('');
                    setArtifactOpen(true);
                  }}
                >
                  <Package size={15} />
                </button>
                <button
                  className="icon-btn danger-text"
                  title="Delete"
                  onClick={() => {
                    if (window.confirm(`Delete ${selected.name}?`)) remove.mutate();
                  }}
                >
                  <Trash2 size={15} />
                </button>
                <button className="icon-btn" title="Close" onClick={() => setSelected(null)}>
                  <X size={15} />
                </button>
              </div>
            </div>

            {previewMode && textFile ? (
              <div className="text-preview">
                <pre>{text.data?.content ?? content}</pre>
              </div>
            ) : previewMode || !textFile ? (
              <FilePreview thread={thread} entry={selected} />
            ) : text.isLoading ? (
              <div className="pane-loading">
                <Loader2 className="spin" size={18} /> Loading…
              </div>
            ) : text.error ? (
              <div className="pane-empty">
                <p>{text.error instanceof Error ? text.error.message : 'Could not read file'}</p>
              </div>
            ) : (
              <div className="editor-wrap">
                <textarea
                  className="code-editor"
                  value={content}
                  spellCheck={false}
                  onChange={(event) => {
                    setContent(event.target.value);
                    setDirty(true);
                  }}
                />
                <div className="editor-bar">
                  <span>
                    {content.split('\n').length} lines · {formatBytes(new Blob([content]).size)}
                    {text.data ? ` · saved ${timeAgo(text.data.mtime)}` : ''}
                  </span>
                  <div>
                    <button
                      className="btn ghost small"
                      disabled={!dirty}
                      onClick={() => {
                        setContent(text.data?.content ?? '');
                        setDirty(false);
                      }}
                    >
                      Revert
                    </button>
                    <button
                      className="btn primary small"
                      disabled={!dirty || save.isPending}
                      onClick={() => save.mutate()}
                    >
                      {save.isPending ? <Loader2 size={13} className="spin" /> : <Save size={13} />}
                      Save
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        ) : (
          <div className="file-preview-pane hint">
            <FileText size={20} />
            <p>Select a file to preview or edit it.</p>
            <p className="muted">
              Workspace: <code>{thread.workdir}</code>
            </p>
          </div>
        )}
      </div>

      {folderOpen ? (
        <Modal
          title="New folder"
          subtitle={`Create in ${path}`}
          onClose={() => setFolderOpen(false)}
          footer={
            <>
              <button className="btn ghost" onClick={() => setFolderOpen(false)}>
                Cancel
              </button>
              <button
                className="btn primary"
                disabled={!folderName.trim() || createFolder.isPending}
                onClick={() => createFolder.mutate()}
              >
                Create folder
              </button>
            </>
          }
        >
          <input
            className="text-input"
            autoFocus
            value={folderName}
            onChange={(event) => setFolderName(event.target.value)}
            placeholder="folder-name"
            onKeyDown={(event) => {
              if (event.key === 'Enter' && folderName.trim()) createFolder.mutate();
            }}
          />
        </Modal>
      ) : null}

      {newFileOpen ? (
        <Modal
          title="New file"
          subtitle={`Create in ${path}`}
          onClose={() => setNewFileOpen(false)}
          footer={
            <>
              <button className="btn ghost" onClick={() => setNewFileOpen(false)}>
                Cancel
              </button>
              <button
                className="btn primary"
                disabled={!newFileName.trim() || createFile.isPending}
                onClick={() => createFile.mutate()}
              >
                Create file
              </button>
            </>
          }
        >
          <input
            className="text-input"
            autoFocus
            value={newFileName}
            onChange={(event) => setNewFileName(event.target.value)}
            placeholder="main.ts"
            onKeyDown={(event) => {
              if (event.key === 'Enter' && newFileName.trim()) createFile.mutate();
            }}
          />
        </Modal>
      ) : null}

      {artifactOpen && selected ? (
        <Modal
          title="Save as artifact"
          subtitle="Artifacts are context, screenshots, media, and reports — kept separately from source files."
          onClose={() => setArtifactOpen(false)}
          footer={
            <>
              <button className="btn ghost" onClick={() => setArtifactOpen(false)}>
                Cancel
              </button>
              <button
                className="btn primary"
                disabled={saveArtifact.isPending}
                onClick={() => saveArtifact.mutate()}
              >
                {saveArtifact.isPending ? <Loader2 size={14} className="spin" /> : <Package size={14} />}
                Publish artifact
              </button>
            </>
          }
        >
          <label className="field">
            <span>Name</span>
            <input
              className="text-input"
              value={artifactName}
              onChange={(event) => setArtifactName(event.target.value)}
            />
          </label>
          <label className="field">
            <span>Description</span>
            <textarea
              className="text-input"
              rows={3}
              value={artifactDescription}
              onChange={(event) => setArtifactDescription(event.target.value)}
              placeholder="What is this and why does it matter?"
            />
          </label>
        </Modal>
      ) : null}

    </div>
  );
}

function FilePreview({ thread, entry }: { thread: Thread; entry: FileEntry }) {
  const url = api.fileUrl(thread.id, entry.path);
  const kind = extIcon(entry.name);
  if (kind === 'image') {
    return (
      <div className="preview-media">
        <img src={url} alt={entry.name} />
      </div>
    );
  }
  if (kind === 'video') {
    return (
      <div className="preview-media">
        <video src={url} controls />
      </div>
    );
  }
  if (kind === 'audio') {
    return (
      <div className="preview-media audio">
        <Music size={28} />
        <audio src={url} controls />
      </div>
    );
  }
  if (kind === 'pdf') {
    return (
      <div className="preview-media">
        <iframe src={url} title={entry.name} />
      </div>
    );
  }
  return (
    <div className="pane-empty">
      <FileArchive size={22} />
      <p>No preview for this file type.</p>
      <a className="btn small" href={url} download={entry.name}>
        <Download size={13} /> Download {formatBytes(entry.size)}
      </a>
    </div>
  );
}
