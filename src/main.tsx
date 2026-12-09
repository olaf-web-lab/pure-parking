import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import { ensureAdMobInitialized } from './lib/admob';
import { isCapacitorNative } from './lib/api';
import App from './App.tsx';
import './index.css';

if (isCapacitorNative()) {
  void ensureAdMobInitialized().catch(() => {
    // Initialization will be retried when user triggers rewarded ad
  });
} else if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
  registerSW({ immediate: true });
}

createRoot(document.getElementById('root')!).render(<App />);
