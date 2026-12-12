import { tr } from '@/i18n/current';
import { RecordingProvider } from '@/components/recording/RecordingProvider';
import { RecordingBanner } from '@/components/recording/RecordingBanner';
import { RecordLauncherProvider } from '@/components/recording/RecordLauncher';
import { lazy, Suspense, useEffect, useState } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { AppProvider, useAppDispatch } from './store';
import { ConfirmProvider } from './components/common/ConfirmDialog';
import AppLayout from './components/layout/AppLayout';
import LoadingSpinner from './components/common/LoadingSpinner';
import PageErrorBoundary from './components/common/PageErrorBoundary';
import { useLoadSidebar } from './hooks/useSidebar';
import { useLiveEvents } from './hooks/useLiveEvents';
import { apiGet } from './utils/api';
import { WorkspaceConfig, GitStatus } from './types';
import type { SetupStatus } from './utils/setup';

const SituationView = lazy(() => import('./views/SituationView'));
const BoardView = lazy(() => import('./views/BoardView'));
const SharePackView = lazy(() => import('./views/SharePackView'));
const TaskDetailView = lazy(() => import('./views/TaskDetailView'));
const MeetingDetailView = lazy(() => import('./views/MeetingDetailView'));
const StakeholdersView = lazy(() => import('./views/StakeholdersView'));
const StakeholderDetailView = lazy(() => import('./views/StakeholderDetailView'));
const OutputsView = lazy(() => import('./views/OutputsView'));
const ContextView = lazy(() => import('./views/ContextView'));
const AgentsView = lazy(() => import('./views/AgentsView'));
const InsightsView = lazy(() => import('./views/InsightsView'));
const ProfileView = lazy(() => import('./views/ProfileView'));
const SettingsView = lazy(() => import('./views/SettingsView'));
const RoutinesView = lazy(() => import('./views/RoutinesView'));
const MeetingsView = lazy(() => import('./views/MeetingsView'));
const AgentFloorView = lazy(() => import('./views/AgentFloorView'));
const SetupView = lazy(() => import('./views/SetupView'));
const GetStartedView = lazy(() => import('./views/GetStartedView'));
const DesignSystemView = lazy(() => import('./views/DesignSystemView'));

function AppInitializer() {
  const dispatch = useAppDispatch();

  // Live workspace updates (file watcher -> SSE -> refetch)
  useLiveEvents();
  // The sidebar order is saved per workspace.
  useLoadSidebar();

  useEffect(() => {
    // Fetch workspace config
    apiGet<WorkspaceConfig>('/api/workspace')
      .then((ws) => dispatch({ type: 'SET_WORKSPACE', payload: ws }))
      .catch(() => {});

    // Fetch git status
    apiGet<GitStatus>('/api/workspace/git/status')
      .then((git) => dispatch({ type: 'SET_GIT_STATUS', payload: git }))
      .catch(() => {});

    // Fetch validation count
    apiGet<{ errors: number; warnings: number }>('/api/workspace/validation/count')
      .then((count) => dispatch({ type: 'SET_VALIDATION_COUNT', payload: count }))
      .catch(() => {});
  }, [dispatch]);

  return null;
}

const loading = () => (<LoadingSpinner text={tr('loading')} />);

function AppRoutes() {
  // Without an open workspace the dashboard has nothing to show: first-run setup takes its place at any address.
  // If the check fails (an older server, a network error), the dashboard loads as before.
  const [setup, setSetup] = useState<SetupStatus | 'ready' | null>(null);
  useEffect(() => {
    apiGet<SetupStatus>('/api/setup')
      .then((status) => setSetup(status.configured ? 'ready' : status))
      .catch(() => setSetup('ready'));
  }, []);

  if (setup === null) return loading();
  if (setup !== 'ready') {
    return (
      <Suspense fallback={loading()}>
        <SetupView status={setup} />
      </Suspense>
    );
  }

  return (
    <RecordLauncherProvider>
      <AppInitializer />
      <Suspense fallback={loading()}>
      <Routes>
        {/* The get-started interview after the first-run setup: one step at a time, outside the app shell. */}
        <Route path="get-started" element={<GetStartedView />} />
        <Route path="/" element={<AppLayout />}>
          <Route index element={<Navigate to="/situation" replace />} />
          <Route path="situation" element={<SituationView />} />
          <Route path="board" element={<BoardView />}>
            <Route path="task/:id" element={<TaskDetailView />} />
          </Route>
          <Route path="stakeholders" element={<StakeholdersView />} />
          <Route path="stakeholders/:id" element={<StakeholderDetailView />} />
          <Route path="outputs" element={<OutputsView />} />
          <Route path="share-pack" element={<SharePackView />} />
          <Route path="context" element={<ContextView />} />
          <Route path="context/updates" element={<ContextView />} />
          <Route path="context/updates/:id" element={<ContextView />} />
          <Route path="agents" element={<AgentsView />} />
          <Route path="insights" element={<InsightsView />} />
          {/* Kaizen lives in Context updates now; an old link or bookmark lands there. */}
          <Route path="kaizen" element={<Navigate to="/context/updates" replace />} />
          <Route path="meetings" element={<MeetingsView />}>
            <Route path=":id" element={<MeetingDetailView />} />
          </Route>
          <Route path="routines" element={<RoutinesView />} />
          <Route path="agent-floor" element={<AgentFloorView />} />
          <Route path="profile" element={<ProfileView />} />
          <Route path="settings" element={<SettingsView />} />
          {/* A part of Settings, such as /settings/voices from the Meetings page: the same page, scrolled there. */}
          <Route path="settings/:section" element={<SettingsView />} />
          {/* The component showcase (docs/design-system.md). Not in the sidebar. */}
          <Route path="design-system" element={<DesignSystemView />} />
          <Route path="*" element={<Navigate to="/situation" replace />} />
        </Route>
      </Routes>
      </Suspense>
    </RecordLauncherProvider>
  );
}

export default function App() {
  return (
    <AppProvider>
      <BrowserRouter>
        <ConfirmProvider>
          {/* The last resort, for a failure outside a page (the sidebar, the header): a message instead of a blank window. */}
          <PageErrorBoundary resetKey="app">
            <RecordingProvider>
              <AppRoutes />
              <RecordingBanner />
            </RecordingProvider>
          </PageErrorBoundary>
        </ConfirmProvider>
      </BrowserRouter>
    </AppProvider>
  );
}
