import { useEffect, useState } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  BarChart3,
  Boxes,
  KeyRound,
  Menu,
  Plus,
  Settings as SettingsIcon,
  Smartphone,
  Sparkles,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import { api } from '../api';
import { useSseStatus } from '../live';
import { cn, formatMoney, timeAgo } from '../lib';
import { NewThreadModal } from './NewThreadModal';
import { StatusDot } from './StatusPill';

interface InstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

function useInstallPrompt() {
  const [event, setEvent] = useState<InstallPromptEvent | null>(null);
  useEffect(() => {
    const handler = (raw: Event) => {
      raw.preventDefault();
      setEvent(raw as InstallPromptEvent);
    };
    window.addEventListener('beforeinstallprompt', handler);
    return () => window.removeEventListener('beforeinstallprompt', handler);
  }, []);
  return {
    canInstall: Boolean(event),
    install: async () => {
      if (!event) return;
      await event.prompt();
      await event.userChoice;
      setEvent(null);
    },
  };
}

export function Layout() {
  const [newThread, setNewThread] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const location = useLocation();
  const threads = useQuery({ queryKey: ['threads'], queryFn: api.threads, refetchInterval: 30_000 });
  const stats = useQuery({ queryKey: ['stats'], queryFn: api.stats, refetchInterval: 60_000 });
  const sse = useSseStatus();
  const install = useInstallPrompt();

  useEffect(() => {
    setMobileOpen(false);
  }, [location.pathname]);

  const running = threads.data?.filter((thread) => thread.vmState === 'running').length ?? 0;

  return (
    <div className="app-shell">
      <div className="mobile-bar">
        <button className="icon-btn" onClick={() => setMobileOpen(true)} aria-label="Menu">
          <Menu size={19} />
        </button>
        <NavLink to="/" className="mobile-logo">
          <img className="logo-mark small" src="/logo.svg" alt="" /> klamp
        </NavLink>
        <button className="icon-btn" onClick={() => setNewThread(true)} aria-label="New thread">
          <Plus size={19} />
        </button>
      </div>

      {mobileOpen ? <div className="sidebar-backdrop" onClick={() => setMobileOpen(false)} /> : null}

      <aside className={cn('sidebar', mobileOpen && 'open')}>
        <div className="sidebar-head">
          <NavLink to="/" className="logo">
            <img className="logo-mark" src="/logo.svg" alt="" />
            <span className="logo-text">
              klamp
              <small>agent sandboxes</small>
            </span>
          </NavLink>
          <button
            className="icon-btn mobile-only"
            onClick={() => setMobileOpen(false)}
            aria-label="Close menu"
          >
            <X size={18} />
          </button>
        </div>

        <button className="new-thread-btn" onClick={() => setNewThread(true)}>
          <Plus size={16} />
          New thread
        </button>

        <nav className="side-nav">
          <NavLink to="/" end className={({ isActive }) => cn('side-link', isActive && 'active')}>
            <Sparkles size={16} /> Threads
          </NavLink>
          <NavLink to="/artifacts" className={({ isActive }) => cn('side-link', isActive && 'active')}>
            <Boxes size={16} /> Artifacts
          </NavLink>
          <NavLink to="/secrets" className={({ isActive }) => cn('side-link', isActive && 'active')}>
            <KeyRound size={16} /> Secrets
          </NavLink>
          <NavLink to="/usage" className={({ isActive }) => cn('side-link', isActive && 'active')}>
            <BarChart3 size={16} /> Usage
          </NavLink>
          <NavLink to="/settings" className={({ isActive }) => cn('side-link', isActive && 'active')}>
            <SettingsIcon size={16} /> Settings
          </NavLink>
        </nav>

        <div className="side-section-label">
          <span>Recent threads</span>
          <span>{threads.data?.length ?? 0}</span>
        </div>
        <div className="thread-list">
          {threads.data?.slice(0, 30).map((thread) => (
            <NavLink
              key={thread.id}
              to={`/thread/${thread.id}?tab=chat`}
              className={({ isActive }) => cn('thread-item', isActive && 'active')}
            >
              <StatusDot state={thread.vmState} />
              <span className="thread-item-main">
                <span className="thread-item-title">{thread.title}</span>
                <span className="thread-item-sub">
                  {thread.model.split('/').pop()} · {timeAgo(thread.updatedAt)}
                </span>
              </span>
              {thread.cost > 0 ? (
                <span className="thread-item-cost">{formatMoney(thread.cost)}</span>
              ) : null}
            </NavLink>
          ))}
          {threads.data && threads.data.length === 0 ? (
            <div className="side-empty">No threads yet. Create one to get started.</div>
          ) : null}
        </div>

        <div className="sidebar-footer">
          <div className="side-stats">
            <span>
              <span className={cn('live-dot', sse === 'open' && 'ok')} />
              {sse === 'open' ? 'Live' : sse === 'offline' ? 'Offline' : 'Connecting'}
            </span>
            <span>{running} running</span>
            <span>{formatMoney(stats.data?.today.cost ?? 0)} today</span>
          </div>
          {install.canInstall ? (
            <button className="side-install" onClick={() => void install.install()}>
              <Smartphone size={14} /> Install app
            </button>
          ) : null}
          <div className="side-conn">
            {sse === 'open' ? <Wifi size={12} /> : <WifiOff size={12} />}
            Self-hosted · KVM sandboxes
          </div>
        </div>
      </aside>

      <main className="main">
        <Outlet />
      </main>

      {newThread ? <NewThreadModal onClose={() => setNewThread(false)} /> : null}
    </div>
  );
}
