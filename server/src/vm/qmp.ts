import net from 'node:net';

type Pending = {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
};

/**
 * Minimal QMP (QEMU Machine Protocol) client over a unix socket.
 * We use it for lifecycle control: status, ACPI shutdown, snapshots, quit,
 * and adding port forwards at runtime.
 */
export class QmpClient {
  private socket: net.Socket | null = null;
  private buffer = '';
  private pending = new Map<string, Pending>();
  private nextId = 1;
  private greetingResolve: (() => void) | null = null;
  private greetingReject: ((err: Error) => void) | null = null;

  static async connect(socketPath: string, timeoutMs = 8000): Promise<QmpClient> {
    const client = new QmpClient();
    await client.open(socketPath, timeoutMs);
    return client;
  }

  private open(socketPath: string, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(socketPath);
      this.socket = socket;
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error('Timed out connecting to QMP socket'));
      }, timeoutMs);

      const onError = (err: Error) => {
        clearTimeout(timer);
        reject(err);
      };
      socket.once('error', onError);
      this.greetingResolve = () => {
        clearTimeout(timer);
        socket.off('error', onError);
        resolve();
      };
      this.greetingReject = (err) => {
        clearTimeout(timer);
        socket.off('error', onError);
        reject(err);
      };
      socket.on('data', (chunk) => this.onData(chunk.toString('utf8')));
      socket.on('close', () => this.onClose());
      socket.on('error', () => {
        /* handled via close */
      });
    });
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let index: number;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (msg.QMP) {
        this.greetingResolve?.();
        this.greetingResolve = null;
        this.greetingReject = null;
        continue;
      }
      const id = msg.id === undefined ? undefined : String(msg.id);
      if (id && this.pending.has(id)) {
        const pending = this.pending.get(id)!;
        this.pending.delete(id);
        clearTimeout(pending.timer);
        if (msg.error) {
          const err = msg.error as { desc?: string; class?: string };
          pending.reject(new Error(err.desc ?? err.class ?? 'QMP error'));
        } else {
          pending.resolve(msg.return);
        }
      }
      // events (msg.event) are ignored
    }
  }

  private onClose(): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('QMP connection closed'));
    }
    this.pending.clear();
    this.greetingReject?.(new Error('QMP connection closed before greeting'));
    this.greetingReject = null;
    this.greetingResolve = null;
  }

  async execute<T = unknown>(
    command: string,
    args: Record<string, unknown> = {},
    timeoutMs = 30_000,
  ): Promise<T> {
    if (!this.socket || this.socket.destroyed) throw new Error('QMP not connected');
    const id = String(this.nextId++);
    const payload = JSON.stringify({ execute: command, arguments: args, id });
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`QMP command ${command} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      this.socket!.write(`${payload}\n`);
    });
  }

  async negotiate(): Promise<void> {
    await this.execute('qmp_capabilities', {}, 5000);
  }

  async hmp(command: string, timeoutMs = 60_000): Promise<string> {
    return this.execute<string>('human-monitor-command', { 'command-line': command }, timeoutMs);
  }

  close(): void {
    this.socket?.destroy();
    this.socket = null;
  }
}
