import { apiUrl } from './api';
import { tryBuildClientStaticTdxEvStationsResponse } from './tdxStaticJson';
import type { EvChargingStationsResponse } from '../types/parking';

const inFlightRequests = new Map<string, Promise<EvChargingStationsResponse>>();
const EV_LIMIT_DAY_STORAGE_KEY = 'parkpulse_ev_limit_day_v1';
const EV_LIMIT_REPORTED_DAY_STORAGE_KEY = 'parkpulse_ev_limit_reported_day_v1';

function currentUtcDayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

export function isEvLimitReachedLocallyToday(): boolean {
  try {
    return window.localStorage.getItem(EV_LIMIT_DAY_STORAGE_KEY) === currentUtcDayKey();
  } catch {
    return false;
  }
}

export function markEvLimitReachedLocallyToday(): void {
  try {
    window.localStorage.setItem(EV_LIMIT_DAY_STORAGE_KEY, currentUtcDayKey());
  } catch {
    // Ignore storage quota errors
  }
}

export function clearEvLimitReachedLocally(): void {
  try {
    window.localStorage.removeItem(EV_LIMIT_DAY_STORAGE_KEY);
  } catch {
    // Ignore storage quota errors
  }
}

export interface EvStationStatusResponse {
  configured: boolean;
  limitReached: boolean;
  dailyLimit: number;
  issueReported: boolean;
}

export class EvStationsApiError extends Error {
  code?: string;
  status: number;
  limitReached?: boolean;
  issueReported?: boolean;

  constructor(
    message: string,
    status: number,
    code?: string,
    limitReached?: boolean,
    issueReported?: boolean
  ) {
    super(message);
    this.name = 'EvStationsApiError';
    this.status = status;
    this.code = code;
    this.limitReached = limitReached;
    this.issueReported = issueReported;
  }
}

export async function fetchEvStationStatus(): Promise<EvStationStatusResponse> {
  const resp = await fetch(apiUrl('/api/ev/status'), {
    cache: 'no-store',
  });
  if (!resp.ok) {
    throw new Error('Failed to fetch EV station status');
  }
  const payload = (await resp.json()) as Partial<EvStationStatusResponse>;
  return {
    configured: Boolean(payload.configured),
    limitReached: Boolean(payload.limitReached),
    dailyLimit: typeof payload.dailyLimit === 'number' ? payload.dailyLimit : 2200,
    issueReported: Boolean(payload.issueReported),
  };
}

export async function reportEvLimitIssueOnce(params: {
  cityName: string;
  cityCode: string;
  originLabel: string;
  lat: number;
  lng: number;
  reason?: string;
}): Promise<void> {
  const todayUtc = currentUtcDayKey();
  try {
    if (window.localStorage.getItem(EV_LIMIT_REPORTED_DAY_STORAGE_KEY) === todayUtc) {
      return;
    }
    window.localStorage.setItem(EV_LIMIT_REPORTED_DAY_STORAGE_KEY, todayUtc);
  } catch {
    // Continue even if localStorage is unavailable
  }

  try {
    await fetch(apiUrl('/api/report'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        category: '充電站額度上限',
        description: `充電站站點查詢額度於 UTC 日期 ${todayUtc} 已達上限，已隱藏充電站按鈕。${
          params.reason ? `原因：${params.reason}` : ''
        }`,
        cityName: params.cityName,
        cityCode: params.cityCode,
        originLabel: params.originLabel,
        lat: params.lat,
        lng: params.lng,
      }),
    });
  } catch {
    // Non-fatal: server-side auto-reporting also logs on limit detection
  }
}

export async function fetchNearbyEvStations(params: {
  lat: number;
  lng: number;
  cityCode?: string;
  radiusMeters?: number;
  limit?: number;
  signal?: AbortSignal;
}): Promise<EvChargingStationsResponse> {
  const { lat, lng, cityCode, radiusMeters = 5000, limit = 12, signal } = params;
  const gridKey = `${lat.toFixed(3)},${lng.toFixed(3)}:${cityCode ?? ''}:${radiusMeters}:${limit}`;

  const existing = inFlightRequests.get(gridKey);
  if (existing && !signal) {
    return existing;
  }

  const run = (async (): Promise<EvChargingStationsResponse> => {
    // 1. Primary: Local Cache Storage + GitHub Pages TDX static EV JSON (city + common)
    try {
      const staticTdxEv = await tryBuildClientStaticTdxEvStationsResponse({
        lat,
        lng,
        cityCode,
        radiusMeters,
        limit,
        signal,
      });
      if (staticTdxEv) {
        return staticTdxEv;
      }
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError' && signal?.aborted) {
        throw err;
      }
      // Fall through to backend API fallback
    }

    // 2. Fallback: Backend /api/ev/stations (backend TDX static -> TomTom fallback)
    const query = new URLSearchParams({
      lat: lat.toFixed(5),
      lng: lng.toFixed(5),
      radius: String(radiusMeters),
      limit: String(limit),
    });
    if (cityCode) {
      query.set('city', cityCode);
    }

    const resp = await fetch(apiUrl(`/api/ev/stations?${query.toString()}`), {
      cache: 'no-store',
      signal,
    });

    const payload = (await resp.json().catch(() => ({}))) as Partial<EvChargingStationsResponse> & {
      code?: string;
      error?: string;
      limitReached?: boolean;
      issueReported?: boolean;
    };

    if (!resp.ok) {
      const isLimit =
        Boolean(payload.limitReached) ||
        payload.code === 'TOMTOM_DAILY_BUDGET_REACHED' ||
        payload.code === 'TOMTOM_UPSTREAM_QUOTA_REACHED';
      throw new EvStationsApiError(
        payload.error || '無法取得充電站站點資訊，請稍後再試。',
        resp.status,
        payload.code,
        isLimit,
        Boolean(payload.issueReported)
      );
    }

    const source = payload.meta?.source === 'tdx-static' ? 'tdx-static' : 'tomtom';
    return {
      stations: Array.isArray(payload.stations) ? payload.stations : [],
      meta: {
        source,
        attribution:
          payload.meta?.attribution ||
          (source === 'tdx-static'
            ? '交通部 TDX 充電樁靜態資料'
            : `© 1992–${new Date().getUTCFullYear()} TomTom. All rights reserved.`),
        cached: Boolean(payload.meta?.cached),
        fetchedAt: payload.meta?.fetchedAt || new Date().toISOString(),
        radiusMeters: payload.meta?.radiusMeters ?? radiusMeters,
      },
    };
  })();

  if (!signal) {
    inFlightRequests.set(gridKey, run);
  }

  try {
    return await run;
  } finally {
    if (!signal) {
      inFlightRequests.delete(gridKey);
    }
  }
}

