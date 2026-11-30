import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import { ErrorBoundary, GlobalErrorStrip } from './components/ErrorBoundary.tsx';
import { installGlobalErrorHandlers } from './lib/errorReporting.ts';
import './index.css';

installGlobalErrorHandlers();

function shouldSkipServiceWorker(): boolean {
  try {
    if (typeof window === 'undefined') return true;
    const inIframe = window.self !== window.top;
    const host = (window.location?.hostname || '').toLowerCase();
    return (
      inIframe ||
      host.includes('aistudio') ||
      host.includes('googleusercontent')
    );
  } catch {
    // Accessing window.top cross-origin throws in sandboxed iframes -> treat as iframe
    return true;
  }
}

if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    try {
      if (shouldSkipServiceWorker()) {
        navigator.serviceWorker
          .getRegistrations()
          .then((regs) => Promise.all(regs.map((r) => r.unregister())))
          .catch(() => undefined);
        if (typeof caches !== 'undefined') {
          caches
            .keys()
            .then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
            .catch(() => undefined);
        }
        return;
      }

      navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch((err) => {
        console.warn('Porter service worker could not register in this environment:', err);
      });
    } catch (err) {
      console.warn('Porter service worker setup failed:', err);
    }
  });
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
      <GlobalErrorStrip />
    </ErrorBoundary>
  </StrictMode>
);
