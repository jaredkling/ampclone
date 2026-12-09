import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { Loader2, RefreshCw } from 'lucide-react';
import '@xterm/xterm/css/xterm.css';
import type { Thread } from '@klamp/shared';

type TermStatus = 'connecting' | 'connected' | 'closed' | 'error';

export function TerminalView({ thread }: { thread: Thread }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<TermStatus>('connecting');
  const [message, setMessage] = useState('Waking VM…');
  const [generation, setGeneration] = useState(0);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    setStatus('connecting');
    setMessage('Waking VM…');

    const term = new Terminal({
      cursorBlink: true,
      convertEol: true,
      fontFamily:
        'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace',
      fontSize: 13,
      lineHeight: 1.25,
      scrollback: 5000,
      theme: {
        background: '#0b0c0e',
        foreground: '#e7e9ea',
        cursor: '#ff8a4c',
        cursorAccent: '#0b0c0e',
        selectionBackground: '#ff8a4c44',
        black: '#1c1f23',
        red: '#ff6b6b',
        green: '#8bd17c',
        yellow: '#e6c07b',
        blue: '#7aa2f7',
        magenta: '#c099ff',
        cyan: '#7dd3fc',
        white: '#d6d9dc',
        brightBlack: '#5c6370',
        brightRed: '#ff8787',
        brightGreen: '#a3e08f',
        brightYellow: '#f0d391',
        brightBlue: '#9ab8ff',
        brightMagenta: '#d6b5ff',
        brightCyan: '#9ae6ff',
        brightWhite: '#ffffff',
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(container);
    const safeFit = () => {
      try {
        fit.fit();
      } catch {
        /* container not visible yet */
      }
    };
    safeFit();

    const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(
      `${protocol}://${window.location.host}/api/threads/${thread.id}/terminal`,
    );

    const send = (payload: Record<string, unknown>) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
    };

    ws.onopen = () => {
      setStatus('connecting');
      setMessage('Opening shell…');
      safeFit();
      send({ type: 'resize', cols: term.cols, rows: term.rows });
    };
    ws.onmessage = (event) => {
      let payload: { type?: string; data?: string; state?: string; message?: string };
      try {
        payload = JSON.parse(String(event.data)) as typeof payload;
      } catch {
        term.write(String(event.data));
        return;
      }
      if (payload.type === 'data' && payload.data) {
        term.write(payload.data);
      } else if (payload.type === 'status') {
        if (payload.state === 'connected') {
          setStatus('connected');
          setMessage('Connected');
          term.focus();
        } else if (payload.state === 'error') {
          setStatus('error');
          setMessage(payload.message ?? 'Terminal error');
        } else if (payload.state === 'closed') {
          setStatus('closed');
          setMessage(payload.message ?? 'Shell closed');
        } else {
          setStatus('connecting');
          setMessage(payload.message ?? 'Connecting…');
        }
      }
    };
    ws.onclose = () => {
      setStatus((previous) => (previous === 'error' ? 'error' : 'closed'));
      setMessage('Connection closed — the VM may have been suspended.');
    };
    ws.onerror = () => {
      setStatus('error');
      setMessage('Could not connect to the terminal');
    };

    const dataDisposable = term.onData((data) => send({ type: 'input', data }));
    const resizeDisposable = term.onResize(({ cols, rows }) =>
      send({ type: 'resize', cols, rows }),
    );
    const observer = new ResizeObserver(() => {
      safeFit();
      send({ type: 'resize', cols: term.cols, rows: term.rows });
    });
    observer.observe(container);

    return () => {
      observer.disconnect();
      dataDisposable.dispose();
      resizeDisposable.dispose();
      ws.close();
      term.dispose();
    };
  }, [thread.id, generation]);

  return (
    <div className="terminal-view">
      <div className="terminal-topbar">
        <span className="terminal-title">
          agent@{thread.slug}
        </span>
        <span className="terminal-hint">VM shell · transcripts are not saved</span>
        <button
          className="btn ghost small"
          onClick={() => setGeneration((n) => n + 1)}
          disabled={status === 'connecting'}
        >
          <RefreshCw size={13} /> Reconnect
        </button>
      </div>
      <div className="terminal-body">
        <div className="terminal-mount" ref={containerRef} />
        {status !== 'connected' ? (
          <div className={`terminal-overlay ${status}`}>
            {status === 'connecting' ? <Loader2 size={18} className="spin" /> : null}
            <p>{message}</p>
            {status === 'closed' || status === 'error' ? (
              <button className="btn small" onClick={() => setGeneration((n) => n + 1)}>
                <RefreshCw size={13} /> Reconnect
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
