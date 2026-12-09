import { Loader2 } from 'lucide-react';
import { cn, statusLabel, statusTone } from '../lib';

export function StatusPill({
  state,
  compact,
  className,
}: {
  state: string;
  compact?: boolean;
  className?: string;
}) {
  const busy = state === 'starting' || state === 'provisioning' || state === 'suspending';
  return (
    <span className={cn('status-pill', `tone-${statusTone(state)}`, compact && 'compact', className)}>
      {busy ? <Loader2 size={11} className="spin" /> : <span className="status-dot" />}
      {compact ? null : statusLabel(state)}
    </span>
  );
}

export function StatusDot({ state }: { state: string }) {
  return <span className={cn('thread-dot', `tone-${statusTone(state)}`)} title={statusLabel(state)} />;
}
