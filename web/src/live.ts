import { useSyncExternalStore } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import type { ServerEvent } from '@klamp/shared';

type Listener = (event: ServerEvent) => void;

const listeners = new Set<Listener>();

export function onServerEvent(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export type SseStatus = 'connecting' | 'open' | 'offline';

let status: SseStatus = 'connecting';
const statusListeners = new Set<() => void>();

function setStatus(next: SseStatus): void {
  if (status === next) return;
  status = next;
  for (const listener of statusListeners) listener();
}

function subscribeStatus(listener: () => void): () => void {
  statusListeners.add(listener);
  return () => statusListeners.delete(listener);
}

export function useSseStatus(): SseStatus {
  return useSyncExternalStore(subscribeStatus, () => status, () => status);
}

let started = false;
let source: EventSource | null = null;

const EVENT_TYPES: ServerEvent['type'][] = [
  'thread.updated',
  'vm.state',
  'message.created',
  'run.started',
  'run.delta',
  'run.reasoning',
  'run.tool_start',
  'run.tool_end',
  'run.done',
  'portal.updated',
  'secret.updated',
];

function handle(qc: QueryClient, event: ServerEvent): void {
  switch (event.type) {
    case 'message.created':
      void qc.invalidateQueries({ queryKey: ['thread', event.threadId] });
      void qc.invalidateQueries({ queryKey: ['threads'] });
      break;
    case 'run.started':
      void qc.invalidateQueries({ queryKey: ['thread', event.threadId] });
      break;
    case 'run.done':
      void qc.invalidateQueries({ queryKey: ['thread', event.threadId] });
      void qc.invalidateQueries({ queryKey: ['threads'] });
      void qc.invalidateQueries({ queryKey: ['stats'] });
      void qc.invalidateQueries({ queryKey: ['artifacts'] });
      break;
    case 'thread.updated':
      void qc.invalidateQueries({ queryKey: ['threads'] });
      void qc.invalidateQueries({ queryKey: ['thread', event.threadId] });
      void qc.invalidateQueries({ queryKey: ['artifacts'] });
      void qc.invalidateQueries({ queryKey: ['portals', event.threadId] });
      break;
    case 'vm.state':
      void qc.invalidateQueries({ queryKey: ['threads'] });
      void qc.invalidateQueries({ queryKey: ['thread', event.threadId] });
      break;
    case 'portal.updated':
      void qc.invalidateQueries({ queryKey: ['portals', event.threadId] });
      void qc.invalidateQueries({ queryKey: ['thread', event.threadId] });
      break;
    case 'secret.updated':
      void qc.invalidateQueries({ queryKey: ['secrets'] });
      void qc.invalidateQueries({ queryKey: ['settings'] });
      void qc.invalidateQueries({ queryKey: ['secret-audit'] });
      break;
    default:
      break;
  }
  for (const listener of listeners) listener(event);
}

export function startEventStream(qc: QueryClient): void {
  if (started) return;
  started = true;
  source = new EventSource('/api/events');
  source.onopen = () => {
    setStatus('open');
    // Re-sync everything after a reconnect (e.g. server restart).
    void qc.invalidateQueries();
  };
  source.onerror = () => {
    // EventSource reconnects automatically; surface the state in the UI.
    setStatus(navigator.onLine ? 'connecting' : 'offline');
  };
  for (const type of EVENT_TYPES) {
    source.addEventListener(type, (raw) => {
      const message = raw as MessageEvent<string>;
      try {
        const event = JSON.parse(message.data) as ServerEvent;
        handle(qc, event);
      } catch {
        /* ignore malformed event */
      }
    });
  }

  window.addEventListener('online', () => {
    if (source?.readyState === EventSource.CLOSED) {
      source.close();
      started = false;
      startEventStream(qc);
    }
  });
}
