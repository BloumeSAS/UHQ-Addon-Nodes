import { Route, Routes } from 'react-router-dom';
import { AddonProvider } from './context';
import Nodes from './pages/Nodes';
import Widget from './pages/Widget';

/**
 *   /        → gestion des nodes (ADMIN) — les RÉGLAGES globaux sont dans le panel (Paramètres → Extensions → Nodes)
 *   /widget  → résumé compact pour le tableau de bord
 */
export default function App() {
  return (
    <AddonProvider>
      <Routes>
        <Route path="/widget" element={<Widget />} />
        <Route path="*" element={<Nodes />} />
      </Routes>
    </AddonProvider>
  );
}
