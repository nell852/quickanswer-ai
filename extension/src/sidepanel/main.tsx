import '@fontsource-variable/inter/wght.css';
import '../styles/globals.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { SidePanel } from './SidePanel';

const container = document.getElementById('root');
if (container) {
  createRoot(container).render(
    <StrictMode>
      <SidePanel />
    </StrictMode>,
  );
}
