import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Boxes, Loader2 } from 'lucide-react';
import { api } from '../api';
import { ArtifactGrid } from '../components/Artifacts';

export function ArtifactsPage() {
  const [threadFilter, setThreadFilter] = useState('');
  const artifacts = useQuery({ queryKey: ['artifacts'], queryFn: () => api.artifacts() });
  const threads = useQuery({ queryKey: ['threads'], queryFn: api.threads });

  const list = (artifacts.data ?? []).filter(
    (artifact) => !threadFilter || artifact.threadId === threadFilter,
  );

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Artifacts</h1>
          <p>
            Durable deliverables from your threads: interactive HTML plans and documentation,
            reports, screenshots, and recordings. Source code stays in the VM; artifacts live here.
          </p>
        </div>
        <select
          className="select"
          value={threadFilter}
          onChange={(event) => setThreadFilter(event.target.value)}
        >
          <option value="">All threads</option>
          {threads.data?.map((thread) => (
            <option key={thread.id} value={thread.id}>
              {thread.title}
            </option>
          ))}
        </select>
      </header>

      {artifacts.isLoading ? (
        <div className="pane-loading">
          <Loader2 className="spin" size={18} /> Loading artifacts…
        </div>
      ) : list.length === 0 ? (
        <div className="pane-empty tall">
          <Boxes size={28} />
          <h3>No artifacts yet</h3>
          <p>
            Agents can publish artifacts with the <code>publish_artifact</code> tool. From the Files
            tab, select any file and choose the package icon to save it here.
          </p>
        </div>
      ) : (
        <ArtifactGrid artifacts={list} showThread />
      )}
    </div>
  );
}
