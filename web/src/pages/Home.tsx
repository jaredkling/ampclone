import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowRight,
  Boxes,
  ChevronRight,
  DollarSign,
  HardDrive,
  MessageSquare,
  Plus,
  Server,
  Sparkles,
} from 'lucide-react';
import { api } from '../api';
import { NewThreadModal } from '../components/NewThreadModal';
import { StatusPill } from '../components/StatusPill';
import { formatBytes, formatMoney, timeAgo } from '../lib';

export function Home() {
  const [newThread, setNewThread] = useState(false);
  const threads = useQuery({ queryKey: ['threads'], queryFn: api.threads });
  const stats = useQuery({ queryKey: ['stats'], queryFn: api.stats });

  return (
    <div className="page home-page">
      <header className="page-head">
        <div>
          <h1>Threads</h1>
          <p>Long-running agents with their own VM, terminal, files, portals, and artifacts.</p>
        </div>
        <button className="btn primary" onClick={() => setNewThread(true)}>
          <Plus size={15} /> New thread
        </button>
      </header>

      <div className="stat-cards">
        <div className="stat-card">
          <span className="stat-icon">
            <Server size={16} />
          </span>
          <div>
            <strong>{stats.data?.runningVms ?? 0}</strong>
            <span>VMs running</span>
          </div>
          <small>{stats.data?.totalVms ?? 0} total</small>
        </div>
        <div className="stat-card">
          <span className="stat-icon">
            <DollarSign size={16} />
          </span>
          <div>
            <strong>{formatMoney(stats.data?.today.cost ?? 0, true)}</strong>
            <span>spent today</span>
          </div>
          <small>{formatMoney(stats.data?.month.cost ?? 0)} this month</small>
        </div>
        <div className="stat-card">
          <span className="stat-icon">
            <HardDrive size={16} />
          </span>
          <div>
            <strong>{formatBytes(stats.data?.diskBytes ?? 0)}</strong>
            <span>disk in use</span>
          </div>
          <small>CoW overlays</small>
        </div>
        <div className="stat-card">
          <span className="stat-icon">
            <Boxes size={16} />
          </span>
          <div>
            <strong>{stats.data?.artifacts ?? 0}</strong>
            <span>artifacts</span>
          </div>
          <small>
            <Link to="/artifacts">Browse</Link>
          </small>
        </div>
      </div>

      {threads.isLoading ? (
        <div className="thread-rows">
          {[0, 1, 2].map((i) => (
            <div key={i} className="thread-row skeleton-row-block" />
          ))}
        </div>
      ) : threads.data && threads.data.length > 0 ? (
        <div className="thread-rows">
          {threads.data.map((thread) => (
            <Link key={thread.id} to={`/thread/${thread.id}?tab=chat`} className="thread-row">
              <div className="thread-row-status">
                <StatusPill state={thread.vmState} />
              </div>
              <div className="thread-row-main">
                <div className="thread-row-title">{thread.title}</div>
                <div className="thread-row-sub">
                  <span>{thread.model}</span>
                  <span>
                    <MessageSquare size={12} /> {thread.messageCount}
                  </span>
                  <span>
                    <HardDrive size={12} /> {formatBytes(thread.diskBytes)}
                  </span>
                </div>
              </div>
              <div className="thread-row-side">
                <span className="thread-row-cost">{formatMoney(thread.cost, true)}</span>
                <span className="thread-row-time">{timeAgo(thread.updatedAt)}</span>
              </div>
              <ChevronRight size={16} className="thread-row-chevron" />
            </Link>
          ))}
          <button className="new-thread-row" onClick={() => setNewThread(true)}>
            <Plus size={15} /> Start another thread
          </button>
        </div>
      ) : (
        <div className="home-empty">
          <div className="home-empty-icon">
            <Sparkles size={24} />
          </div>
          <h2>Your first sandbox is one click away</h2>
          <p>
            Each thread boots a Debian VM under KVM. The agent works inside it with rootless
            toolchains, an SSH terminal, file browser, reverse-proxied portals, and a shared
            artifacts shelf. Idle VMs suspend automatically to save RAM and CPU.
          </p>
          <button className="btn primary" onClick={() => setNewThread(true)}>
            <Plus size={15} /> Create a thread <ArrowRight size={14} />
          </button>
        </div>
      )}

      {newThread ? <NewThreadModal onClose={() => setNewThread(false)} /> : null}
    </div>
  );
}
