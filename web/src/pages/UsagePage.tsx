import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { BarChart3, Coins, Gauge, Loader2, Timer } from 'lucide-react';
import { api } from '../api';
import { formatMoney, formatTokens, timeAgo } from '../lib';

export function UsagePage() {
  const stats = useQuery({ queryKey: ['stats'], queryFn: api.stats });
  const data = stats.data;
  const maxThreadCost = Math.max(1e-9, ...(data?.byThread.map((row) => row.cost) ?? [0]));

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Usage</h1>
          <p>OpenRouter costs, token usage, and sandbox resources. ChatGPT plan limits are tracked in ChatGPT.</p>
        </div>
      </header>

      {stats.isLoading ? (
        <div className="pane-loading">
          <Loader2 className="spin" size={18} /> Loading usage…
        </div>
      ) : data ? (
        <>
          <div className="stat-cards">
            <div className="stat-card">
              <span className="stat-icon">
                <Coins size={16} />
              </span>
              <div>
                <strong>{formatMoney(data.today.cost, true)}</strong>
                <span>today</span>
              </div>
              <small>{formatTokens(data.today.promptTokens + data.today.completionTokens)} tokens</small>
            </div>
            <div className="stat-card">
              <span className="stat-icon">
                <BarChart3 size={16} />
              </span>
              <div>
                <strong>{formatMoney(data.month.cost, true)}</strong>
                <span>this month</span>
              </div>
              <small>{data.month.runs} model calls</small>
            </div>
            <div className="stat-card">
              <span className="stat-icon">
                <Gauge size={16} />
              </span>
              <div>
                <strong>{formatMoney(data.allTime.cost, true)}</strong>
                <span>all time</span>
              </div>
              <small>
                {formatTokens(data.allTime.promptTokens + data.allTime.completionTokens)} tokens
              </small>
            </div>
            <div className="stat-card">
              <span className="stat-icon">
                <Timer size={16} />
              </span>
              <div>
                <strong>
                  {data.runningVms}/{data.totalVms}
                </strong>
                <span>VMs running</span>
              </div>
              <small>{data.threads} threads</small>
            </div>
          </div>

          <div className="usage-grid">
            <section className="panel">
              <h2>Spend by thread</h2>
              {data.byThread.length === 0 ? (
                <p className="muted">No model usage recorded yet.</p>
              ) : (
                <div className="bar-list">
                  {data.byThread.map((row) => (
                    <Link to={`/thread/${row.threadId}?tab=chat`} key={row.threadId} className="bar-row">
                      <span className="bar-label">{row.title}</span>
                      <span className="bar-track">
                        <span
                          className="bar-fill"
                          style={{ width: `${Math.max(2, (row.cost / maxThreadCost) * 100)}%` }}
                        />
                      </span>
                      <span className="bar-value">{formatMoney(row.cost, true)}</span>
                    </Link>
                  ))}
                </div>
              )}
            </section>

            <section className="panel">
              <h2>Spend by model</h2>
              {data.byModel.length === 0 ? (
                <p className="muted">No model usage recorded yet.</p>
              ) : (
                <div className="simple-table">
                  <div className="simple-row head">
                    <span>Model</span>
                    <span>Tokens</span>
                    <span>Cost</span>
                  </div>
                  {data.byModel.map((row) => (
                    <div className="simple-row" key={row.model}>
                      <span className="truncate" title={row.model}>
                        {row.model}
                      </span>
                      <span>{formatTokens(row.promptTokens + row.completionTokens)}</span>
                      <span>{formatMoney(row.cost, true)}</span>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>

          <section className="panel">
            <h2>Recent runs</h2>
            {data.recentRuns.length === 0 ? (
              <p className="muted">No runs yet.</p>
            ) : (
              <div className="simple-table runs-table">
                <div className="simple-row head">
                  <span>Thread</span>
                  <span>Model</span>
                  <span>Status</span>
                  <span>Tokens</span>
                  <span>Cost</span>
                  <span>When</span>
                </div>
                {data.recentRuns.map((run) => (
                  <div className="simple-row" key={run.id}>
                    <span className="truncate">
                      <Link to={`/thread/${run.threadId}?tab=chat`} className="link">
                        {run.threadTitle ?? 'open thread'}
                      </Link>
                    </span>
                    <span className="truncate" title={run.model}>
                      {run.model}
                    </span>
                    <span className={`run-status ${run.status}`}>{run.status}</span>
                    <span>{formatTokens(run.promptTokens + run.completionTokens)}</span>
                    <span>{formatMoney(run.cost, true)}</span>
                    <span>{timeAgo(run.startedAt)}</span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      ) : (
        <p className="muted">Could not load stats.</p>
      )}
    </div>
  );
}
