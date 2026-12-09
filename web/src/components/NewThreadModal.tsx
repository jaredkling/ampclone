import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { Cpu, Loader2, MemoryStick, Sparkles } from 'lucide-react';
import { api } from '../api';
import { cn } from '../lib';
import { Modal } from './Modal';
import { ModelPicker } from './ModelPicker';

export function NewThreadModal({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const settings = useQuery({ queryKey: ['settings'], queryFn: api.settings });
  const models = useQuery({ queryKey: ['models'], queryFn: api.models, staleTime: 30 * 60_000 });
  const [title, setTitle] = useState('');
  const [repository, setRepository] = useState('');
  const [model, setModel] = useState('');
  const [advanced, setAdvanced] = useState(false);
  const [vcpu, setVcpu] = useState('');
  const [ram, setRam] = useState('');

  const effectiveModel = model || settings.data?.defaultModel || '';
  const effectiveVcpu = Number(vcpu || settings.data?.vmVcpu || 4);
  const effectiveRam = Number(ram || settings.data?.vmRamMb || 4096);

  const create = useMutation({
    mutationFn: () =>
      api.createThread({
        title: title.trim() || undefined,
        repository: repository.trim() || undefined,
        model: effectiveModel || undefined,
        vcpu: effectiveVcpu,
        ramMb: effectiveRam,
      }),
    onSuccess: (thread) => {
      void qc.invalidateQueries({ queryKey: ['threads'] });
      void qc.invalidateQueries({ queryKey: ['stats'] });
      onClose();
      navigate(`/thread/${thread.id}?tab=chat`);
    },
  });

  return (
    <Modal
      title="New thread"
      subtitle="Each thread gets its own isolated KVM sandbox and a copy-on-write disk."
      onClose={onClose}
      footer={
        <>
          <button className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn primary"
            disabled={create.isPending || !effectiveModel}
            onClick={() => create.mutate()}
          >
            {create.isPending ? <Loader2 size={14} className="spin" /> : <Sparkles size={14} />}
            Create thread
          </button>
        </>
      }
    >
      <div className="new-thread-form">
        <label className="field">
          <span>Title</span>
          <input
            className="text-input"
            autoFocus
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="Optional — derived from your first message"
          />
        </label>
        <label className="field">
          <span>Clone a repository</span>
          <input
            className="text-input"
            value={repository}
            onChange={(event) => setRepository(event.target.value)}
            placeholder="https://github.com/you/project (optional)"
          />
        </label>
        <div className="field">
          <span>Model</span>
          <ModelPicker
            value={effectiveModel}
            models={models.data ?? []}
            onChange={setModel}
            placeholder={models.isLoading ? 'Loading models…' : 'Choose a model'}
          />
        </div>
        <button
          type="button"
          className="advanced-toggle"
          onClick={() => setAdvanced((v) => !v)}
        >
          {advanced ? 'Hide' : 'Show'} VM resources
        </button>
        {advanced ? (
          <div className={cn('advanced-grid')}>
            <label className="field inline">
              <span>
                <Cpu size={13} /> vCPU
              </span>
              <input
                className="text-input"
                type="number"
                min={1}
                max={16}
                value={vcpu || String(settings.data?.vmVcpu ?? 4)}
                onChange={(event) => setVcpu(event.target.value)}
              />
            </label>
            <label className="field inline">
              <span>
                <MemoryStick size={13} /> RAM (MB)
              </span>
              <input
                className="text-input"
                type="number"
                min={1024}
                max={32768}
                step={512}
                value={ram || String(settings.data?.vmRamMb ?? 4096)}
                onChange={(event) => setRam(event.target.value)}
              />
            </label>
          </div>
        ) : null}
        <div className="info-box">
          {settings.data?.baseImageReady ? (
            <>
              <strong>Copy-on-write sandbox:</strong> this thread starts from the prepared Debian
              base image in seconds and only consumes disk for blocks it changes.
            </>
          ) : (
            <>
              <strong>First-run note:</strong> the Debian base image (~350MB) is downloaded and
              provisioned once. That can take a few minutes. Every later thread starts from a
              copy-on-write overlay, so new sandboxes are fast and share disk blocks.
            </>
          )}
        </div>
        {create.error ? (
          <div className="inline-error">
            {create.error instanceof Error ? create.error.message : String(create.error)}
          </div>
        ) : null}
      </div>
    </Modal>
  );
}
