import { Navigate, Route, Routes } from 'react-router-dom';
import { Sprite } from './components/Sprite';
import { StudioShell } from './components/StudioShell';
import { AssetsPage } from './pages/AssetsPage';
import { MissionPage } from './pages/MissionPage';
import { InsightsPage } from './pages/InsightsPage';
import { LibraryPage } from './pages/LibraryPage';
import { ProjectsPage } from './pages/ProjectsPage';
import { ScenesPage } from './pages/ScenesPage';
import { SettingsPage } from './pages/SettingsPage';

export function App() {
  return (
    <>
      <Sprite />
      <StudioShell>
        <Routes>
          <Route path="/" element={<MissionPage />} />
          <Route path="/projects" element={<ProjectsPage />} />
          <Route path="/assets" element={<AssetsPage />} />
          <Route path="/scenes" element={<ScenesPage />} />
          <Route path="/scenes/insights" element={<InsightsPage />} />
          <Route path="/library" element={<LibraryPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </StudioShell>
    </>
  );
}
