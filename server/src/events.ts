import type { ServerResponse } from 'node:http';
import type { ServerEvent } from '@klamp/shared';
import { newId } from './util.js';

type Subscriber = {
  id: string;
  res: ServerResponse;
};

const subscribers = new Map<string, Subscriber>();
const heartbeat = setInterval(() => {
  for (const { res } of subscribers.values()) {
    try {
      res.write(': ping\n\n');
    } catch {
      /* ignore */
    }
  }
}, 25_000);
heartbeat.unref();

export function subscribe(res: ServerResponse): () => void {
  const id = newId();
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');
  subscribers.set(id, { id, res });
  return () => {
    subscribers.delete(id);
  };
}

export function broadcast(event: ServerEvent): void {
  const payload = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
  for (const { res } of subscribers.values()) {
    try {
      res.write(payload);
    } catch {
      /* disconnected */
    }
  }
}

export function subscriberCount(): number {
  return subscribers.size;
}
