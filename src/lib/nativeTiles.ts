import { CapacitorHttp } from '@capacitor/core';
import { apiUrl } from './api';

export type NlscLayerName = 'EMAP' | 'PHOTO2' | 'EMAP2';

export const TRANSPARENT_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

const MAX_TILE_CACHE_ENTRIES = 320;
const TILE_CACHE_TTL_MS = 30 * 60 * 1000;

interface CachedTileEntry {
  dataUrl: string;
  expiresAt: number;
}

const nativeTileCache = new Map<string, CachedTileEntry>();
const nativeTileInFlight = new Map<string, Promise<string>>();

function getCachedTile(key: string): string | null {
  const entry = nativeTileCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    nativeTileCache.delete(key);
    return null;
  }
  // Refresh LRU recency
  nativeTileCache.delete(key);
  nativeTileCache.set(key, entry);
  return entry.dataUrl;
}

function setCachedTile(key: string, dataUrl: string, ttlMs = TILE_CACHE_TTL_MS) {
  if (nativeTileCache.has(key)) {
    nativeTileCache.delete(key);
  } else if (nativeTileCache.size >= MAX_TILE_CACHE_ENTRIES) {
    const oldestKey = nativeTileCache.keys().next().value;
    if (oldestKey) nativeTileCache.delete(oldestKey);
  }
  nativeTileCache.set(key, {
    dataUrl,
    expiresAt: Date.now() + ttlMs,
  });
}

function readHeaderIgnoreCase(
  headers: Record<string, string> | undefined,
  name: string
): string {
  if (!headers) return '';
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && typeof v === 'string') {
      return v;
    }
  }
  return '';
}

async function fetchImageDataUrl(
  url: string,
  headers: Record<string, string>,
  timeoutMs = 8000
): Promise<string | null> {
  try {
    const resp = await CapacitorHttp.request({
      url,
      method: 'GET',
      headers,
      connectTimeout: timeoutMs,
      readTimeout: timeoutMs,
      responseType: 'blob',
    });

    if (resp.status < 200 || resp.status >= 300) {
      return null;
    }

    if (readHeaderIgnoreCase(resp.headers, 'x-blocked')) {
      return null;
    }

    const rawCt = readHeaderIgnoreCase(resp.headers, 'content-type');
    const mimeType = rawCt.split(';')[0].trim().toLowerCase();
    if (mimeType && !mimeType.startsWith('image/')) {
      return null;
    }

    if (typeof resp.data !== 'string' || resp.data.length === 0) {
      return null;
    }

    if (resp.data.startsWith('data:image/')) {
      return resp.data;
    }

    const cleanBase64 = resp.data.replace(/\s+/g, '');
    if (!cleanBase64) return null;

    const resolvedMime = mimeType.startsWith('image/') ? mimeType : 'image/png';
    return `data:${resolvedMime};base64,${cleanBase64}`;
  } catch {
    return null;
  }
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

export async function fetchNativeTileDataUrl(
  layerName: NlscLayerName,
  z: number,
  y: number,
  x: number
): Promise<string> {
  if (!Number.isInteger(z) || !Number.isInteger(y) || !Number.isInteger(x) || z < 0 || z > 20) {
    return TRANSPARENT_PNG_DATA_URL;
  }

  const maxTile = 2 ** z;
  if (x < 0 || x >= maxTile || y < 0 || y >= maxTile) {
    return TRANSPARENT_PNG_DATA_URL;
  }

  const cacheKey = `${layerName}/${z}/${y}/${x}`;
  const cached = getCachedTile(cacheKey);
  if (cached) {
    return cached;
  }

  const existing = nativeTileInFlight.get(cacheKey);
  if (existing) {
    return existing;
  }

  const promise = (async (): Promise<string> => {
    const nlscUrl = `https://wmts.nlsc.gov.tw/wmts/${layerName}/default/GoogleMapsCompatible/${z}/${y}/${x}`;
    const nlscHeaders = {
      'User-Agent': 'ParkPulseTW/1.0',
      Accept: 'image/jpeg,image/png,image/*;q=0.8',
    };

    let dataUrl = await fetchImageDataUrl(nlscUrl, nlscHeaders, 7500);
    if (!dataUrl) {
      await delayMs(350);
      dataUrl = await fetchImageDataUrl(nlscUrl, nlscHeaders, 7500);
    }

    if (dataUrl) {
      setCachedTile(cacheKey, dataUrl);
      return dataUrl;
    }

    if (layerName === 'EMAP2') {
      setCachedTile(cacheKey, TRANSPARENT_PNG_DATA_URL, 60 * 1000);
      return TRANSPARENT_PNG_DATA_URL;
    }

    if (layerName === 'EMAP') {
      const cartoUrl = `https://basemaps.cartocdn.com/rastertiles/voyager/${z}/${x}/${y}.png`;
      const cartoDataUrl = await fetchImageDataUrl(
        cartoUrl,
        {
          'User-Agent': 'ParkPulseTW/1.0',
          Accept: 'image/png,image/*;q=0.8',
        },
        7500
      );
      if (cartoDataUrl) {
        setCachedTile(cacheKey, cartoDataUrl, 10 * 60 * 1000);
        return cartoDataUrl;
      }

      const osmUrl = `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;
      const osmDataUrl = await fetchImageDataUrl(
        osmUrl,
        {
          'User-Agent': 'ParkPulseTW/1.0 (+https://parkpulse.tw)',
          Accept: 'image/png,image/*;q=0.8',
        },
        7500
      );
      if (osmDataUrl) {
        setCachedTile(cacheKey, osmDataUrl, 10 * 60 * 1000);
        return osmDataUrl;
      }
    }

    // Last-resort fallback only if all direct device connections failed
    const backendTileUrl = apiUrl(`/api/tiles/nlsc/${layerName}/${z}/${y}/${x}`);
    if (/^https:\/\//i.test(backendTileUrl)) {
      const proxyDataUrl = await fetchImageDataUrl(
        backendTileUrl,
        {
          'User-Agent': 'ParkPulseTW/1.0',
          Accept: 'image/jpeg,image/png,image/*;q=0.8',
        },
        8000
      );
      if (proxyDataUrl) {
        setCachedTile(cacheKey, proxyDataUrl, 10 * 60 * 1000);
        return proxyDataUrl;
      }
    }

    throw new Error(`Tile unavailable: ${cacheKey}`);
  })();

  nativeTileInFlight.set(cacheKey, promise);
  try {
    return await promise;
  } finally {
    nativeTileInFlight.delete(cacheKey);
  }
}
