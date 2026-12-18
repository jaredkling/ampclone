import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, Search } from 'lucide-react';
import type { ModelInfo } from '@klamp/shared';
import { cn } from '../lib';

function pricePerM(model: ModelInfo): string {
  const prompt = model.promptPrice * 1_000_000;
  const completion = model.completionPrice * 1_000_000;
  const fmt = (n: number) => (n >= 10 ? n.toFixed(0) : n.toFixed(2).replace(/0+$/, '').replace(/\.$/, ''));
  return `$${fmt(prompt)} / $${fmt(completion)} per M`;
}

function contextLabel(n: number): string {
  if (!n) return '';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M ctx`;
  if (n >= 1000) return `${Math.round(n / 1000)}k ctx`;
  return `${n} ctx`;
}

export function ModelPicker({
  value,
  models,
  onChange,
  placeholder = 'Select a model',
  compact,
}: {
  value: string;
  models: ModelInfo[];
  onChange: (id: string) => void;
  placeholder?: string;
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const ref = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (!ref.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    const t = setTimeout(() => inputRef.current?.focus(), 20);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      clearTimeout(t);
    };
  }, [open]);

  const selected = models.find((m) => m.id === value);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return models.slice(0, 80);
    return models
      .filter((m) => m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q))
      .slice(0, 80);
  }, [models, query]);

  return (
    <div className={cn('model-picker', compact && 'compact')} ref={ref}>
      <button
        type="button"
        className="model-trigger"
        onClick={() => setOpen((v) => !v)}
        title={value}
      >
        <span className="model-trigger-name">{selected?.name ?? value ?? placeholder}</span>
        <ChevronDown size={14} className={open ? 'rotate' : ''} />
      </button>
      {open ? (
        <div className="model-popover">
          <div className="model-search">
            <Search size={14} />
            <input
              ref={inputRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search models…"
            />
          </div>
          {selected && !query ? (
            <button
              type="button"
              className="model-option selected"
              onClick={() => {
                onChange(selected.id);
                setOpen(false);
              }}
            >
              <Check size={14} />
              <span className="model-option-main">
                <span className="model-option-name">{selected.name}</span>
                <span className="model-option-meta">
                  {selected.id} · {selected.provider === 'chatgpt' ? 'Plan usage' : [contextLabel(selected.contextLength), pricePerM(selected)].filter(Boolean).join(' · ')}
                </span>
              </span>
            </button>
          ) : null}
          <div className="model-options">
            {filtered.map((model) => (
              <button
                type="button"
                key={model.id}
                className={cn('model-option', model.id === value && 'selected')}
                onClick={() => {
                  onChange(model.id);
                  setOpen(false);
                }}
              >
                <span className="model-option-main">
                  <span className="model-option-name">{model.name}</span>
                  <span className="model-option-meta">
                    {model.id} · {model.provider === 'chatgpt' ? 'Plan usage' : [contextLabel(model.contextLength), pricePerM(model)].filter(Boolean).join(' · ')}
                  </span>
                </span>
                {model.id === value ? <Check size={14} /> : null}
              </button>
            ))}
            {filtered.length === 0 ? <div className="model-empty">No models match.</div> : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
