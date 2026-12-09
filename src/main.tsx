import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import { isCapacitorNative } from './lib/api';
import App from './App.tsx';
import './index.css';

if (!isCapacitorNative() && typeof window !== 'undefined' && 'serviceWorker' in navigator) {
  registerSW({ immediate: true });
}

createRoot(document.getElementById('root')!).render(<App />);
