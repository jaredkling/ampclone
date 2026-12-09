import { useEffect } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { Layout } from './components/Layout';
import { startEventStream } from './live';
import { ArtifactsPage } from './pages/ArtifactsPage';
import { Home } from './pages/Home';
import { SecretsPage } from './pages/SecretsPage';
import { SettingsPage } from './pages/SettingsPage';
import { ThreadPage } from './pages/ThreadPage';
import { UsagePage } from './pages/UsagePage';

export default function App() {
  const queryClient = useQueryClient();

  useEffect(() => {
    startEventStream(queryClient);
  }, [queryClient]);

  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<Home />} />
        <Route path="thread/:id" element={<ThreadPage />} />
        <Route path="artifacts" element={<ArtifactsPage />} />
        <Route path="secrets" element={<SecretsPage />} />
        <Route path="usage" element={<UsagePage />} />
        <Route path="settings" element={<SettingsPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}
