import { Capacitor } from '@capacitor/core';

const DEFAULT_NATIVE_API_BASE_URL =
  'https://pure-parking-j7jtvuosjq-el.a.run.app';

export function isCapacitorNative(): boolean {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

export function isStandalonePwa(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    (window.navigator as unknown as { standalone?: boolean }).standalone === true
  );
}

export function isGitHubPagesHost(): boolean {
  if (typeof window === 'undefined') return false;
  return window.location.hostname.toLowerCase().endsWith('.github.io');
}

export function getApiBaseUrl(): string {
  const configured = import.meta.env.VITE_API_BASE_URL?.trim();
  if (configured && /^https?:\/\//i.test(configured)) {
    return configured.replace(/\/+$/, '');
  }
  if (isCapacitorNative() || isGitHubPagesHost()) {
    return DEFAULT_NATIVE_API_BASE_URL;
  }
  return '';
}

export function apiUrl(path: string): string {
  const normalized = path.startsWith('/') ? path : `/${path}`;
  const base = getApiBaseUrl();
  return base ? `${base}${normalized}` : normalized;
}

function normalizeTdxStaticBaseUrl(raw: string): string {
  let cleaned = raw.trim().replace(/\/+$/, '');
  cleaned = cleaned.replace(/\/manifest\.json$/i, '');
  return cleaned;
}

/**
 * Returns ordered candidate base URLs for remote TDX static JSON files (and manifest.json).
 * - Android APK (Capacitor): never bundles data/tdx locally; uses VITE_TDX_STATIC_BASE_URL
 *   (GitHub Pages) first, then falls back to backend /data/tdx.
 * - GitHub Pages / Web: uses explicit VITE_TDX_STATIC_BASE_URL (if set) or same-origin /data/tdx.
 */
export function getTdxStaticBaseUrls(): string[] {
  const candidates: string[] = [];
  const add = (url: string | null | undefined) => {
    if (!url) return;
    const normalized = normalizeTdxStaticBaseUrl(url);
    if (normalized && !candidates.includes(normalized)) {
      candidates.push(normalized);
    }
  };

  const configured = import.meta.env.VITE_TDX_STATIC_BASE_URL?.trim();
  if (configured && /^https?:\/\//i.test(configured)) {
    add(configured);
  }

  const rawBase = import.meta.env.BASE_URL || '/';
  const normalizedBase = rawBase.endsWith('/') ? rawBase : `${rawBase}/`;

  if (isCapacitorNative()) {
    const apiBase = getApiBaseUrl();
    if (apiBase) {
      add(`${apiBase}/data/tdx`);
    }
    return candidates;
  }

  if (typeof window !== 'undefined' && window.location?.origin) {
    add(`${window.location.origin}${normalizedBase}data/tdx`);
  } else {
    add(`${normalizedBase}data/tdx`);
  }

  return candidates;
}

