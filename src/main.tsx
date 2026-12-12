import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import { ensureAdMobInitialized } from './lib/admob';
import { checkForGooglePlayUpdate } from './lib/appUpdate';
import { isCapacitorNative } from './lib/api';
import App from './App.tsx';
import './index.css';

if (isCapacitorNative()) {
  void ensureAdMobInitialized().catch(() => {
    // Initialization will be retried when user triggers rewarded ad
  });
  void checkForGooglePlayUpdate();
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        void checkForGooglePlayUpdate();
      }
    });
  }
} else if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
  registerSW({ immediate: true });
}

createRoot(document.getElementById('root')!).render(<App />);
