import { StrictMode, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { applyStoredPrefs } from './prefs';
import './styles.css';

// Before the first render, so no screen paints at the wrong density or text size.
applyStoredPrefs();

function mount(node: ReactNode) {
  createRoot(document.getElementById('root')!).render(<StrictMode>{node}</StrictMode>);
}

// The design guide exists only in builds made with VITE_ENABLE_DESIGN_ROUTE=true (PR previews,
// Playwright). Vite inlines the flag, so other builds drop this branch and the guide's chunk.
if (import.meta.env.VITE_ENABLE_DESIGN_ROUTE === 'true' && window.location.pathname === '/design') {
  void import('./design/DesignPage').then(({ DesignPage }) => mount(<DesignPage />));
} else {
  mount(<App />);
}
