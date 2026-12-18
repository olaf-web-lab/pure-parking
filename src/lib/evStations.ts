import { apiUrl, isCapacitorNative } from './api';
import {
  tryFetchDirectEvRealtime,
  type DirectEvRealtimePayload,
} from './directParking';
import { tryBuildClientStaticTdxEvStationsResponse } from './tdxStaticJson';
import type { EvChargingStationItem, EvChargingStationsResponse } from '../types/parking';

const inFlightRequests = new Map<string, Promise<EvChargingStationsResponse>>();
const EV_LIMIT_DAY_STORAGE_KEY = 'parkpulse_ev_limit_day_v1';
const EV_LIMIT_REPORTED_DAY_STORAGE_KEY = 'parkpulse_ev_limit_reported_day_v1';

function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

function normalizeEvMatchName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[\s()（）「」『』\-_.,·・]/g, '')
    .replace(/停車場|充電站|充電樁|地下|立體|平面|公有|市立|智慧|電動車/g, '');
}

function mergeEvRealtimeIntoResponse(
  baseResp: EvChargingStationsResponse,
  live: DirectEvRealtimePayload,
  params: { lat: number; lng: number; radiusMeters: number; limit: number }
): EvChargingStationsResponse {
  const { lat, lng, radiusMeters, limit } = params;
  const matchedLiveIds = new Set<string>();
  let enrichedAny = false;

  const updatedStations: EvChargingStationItem[] = baseResp.stations.map((st) => {
    const tdxLive = live.tdxLiveByStationId[st.id];
    if (tdxLive) {
      enrichedAny = true;
      return {
        ...st,
        availableSpaces: tdxLive.availableSpaces,
        totalSpaces: tdxLive.totalSpaces ?? st.totalSpaces ?? null,
        availabilityUpdatedAt: tdxLive.updatedAt,
        availabilitySource: 'TDX 即時充電樁狀態',
      };
    }

    const stNorm = normalizeEvMatchName(st.name);
    let bestRec: DirectEvRealtimePayload['records'][number] | null = null;
    let bestDist = Infinity;

    for (const rec of live.records) {
      const dist = haversineMeters(st.lat, st.lng, rec.lat, rec.lng);
      if (dist > 140) continue;
      const recNorm = normalizeEvMatchName(rec.name);
      const nameOverlap =
        stNorm.length >= 2 &&
        recNorm.length >= 2 &&
        (stNorm.includes(recNorm) || recNorm.includes(stNorm));
      if (dist <= 65 || nameOverlap) {
        if (dist < bestDist) {
          bestDist = dist;
          bestRec = rec;
        }
      }
    }

    if (bestRec) {
      matchedLiveIds.add(bestRec.id);
      enrichedAny = true;
      return {
        ...st,
        availableSpaces: bestRec.availableSpaces,
        totalSpaces: bestRec.totalSpaces ?? st.totalSpaces ?? null,
        chargingRate: st.chargingRate || bestRec.chargingRate || null,
        availabilityUpdatedAt: bestRec.updatedAt,
        availabilitySource: bestRec.source,
      };
    }

    return st;
  });

  for (const rec of live.records) {
    if (matchedLiveIds.has(rec.id)) continue;
    const dist = haversineMeters(lat, lng, rec.lat, rec.lng);
    if (dist > radiusMeters) continue;
    enrichedAny = true;
    updatedStations.push({
      id: rec.id,
      name: rec.name,
      brandName: null,
      address: rec.address,
      lat: rec.lat,
      lng: rec.lng,
      distanceMeters: dist,
      connectors: [],
      chargingAvailabilityId: null,
      totalSpaces: rec.totalSpaces,
      availableSpaces: rec.availableSpaces,
      availabilityUpdatedAt: rec.updatedAt,
      availabilitySource: rec.source,
      chargingRate: rec.chargingRate ?? null,
    });
  }

  updatedStations.sort((a, b) => a.distanceMeters - b.distanceMeters);
  const sliced = updatedStations.slice(0, limit);
  const sourceLabel = live.sources.join('、');

  return {
    stations: sliced,
    meta: {
      ...baseResp.meta,
      attribution:
        enrichedAny && sourceLabel
          ? `${baseResp.meta.attribution} + ${sourceLabel}`
          : baseResp.meta.attribution,
      realtimeEnriched: enrichedAny,
      realtimeSource: sourceLabel || undefined,
    },
  };
}

async function fetchBackendEvRealtime(params: {
  lat: number;
  lng: number;
  cityCode?: string;
  radiusMeters: number;
  signal?: AbortSignal;
}): Promise<DirectEvRealtimePayload | null> {
  const query = new URLSearchParams({
    lat: params.lat.toFixed(5),
    lng: params.lng.toFixed(5),
    radius: String(params.radiusMeters),
  });
  if (params.cityCode) {
    query.set('city', params.cityCode);
  }
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 6500);
  const onParentAbort = () => controller.abort();
  params.signal?.addEventListener('abort', onParentAbort, { once: true });

  try {
    const resp = await fetch(apiUrl(`/api/ev/realtime?${query.toString()}`), {
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as Partial<DirectEvRealtimePayload> & {
      items?: DirectEvRealtimePayload['records'];
    };
    const records = Array.isArray(data.records)
      ? data.records
      : Array.isArray(data.items)
        ? data.items
        : [];
    return {
      records,
      tdxLiveByStationId:
        data.tdxLiveByStationId && typeof data.tdxLiveByStationId === 'object'
          ? data.tdxLiveByStationId
          : {},
      sources: Array.isArray(data.sources) ? data.sources : [],
    };
  } catch {
    return null;
  } finally {
    window.clearTimeout(timeout);
    params.signal?.removeEventListener('abort', onParentAbort);
  }
}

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
    //    enriched with municipal & TDX realtime charging availability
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
        let live: DirectEvRealtimePayload | null = null;
        if (isCapacitorNative()) {
          live = await tryFetchDirectEvRealtime({ lat, lng, cityCode, radiusMeters });
          const hasLiveRecords =
            Boolean(live) &&
            ((live?.records.length ?? 0) > 0 ||
              Object.keys(live?.tdxLiveByStationId ?? {}).length > 0);
          // For Taoyuan (or when direct municipal feed has no EV live counts),
          // also check backend /api/ev/realtime for TDX EV ConnectorLiveStatus
          if (!hasLiveRecords || cityCode === 'Taoyuan') {
            const backendLive = await fetchBackendEvRealtime({
              lat,
              lng,
              cityCode,
              radiusMeters,
              signal,
            });
            if (backendLive) {
              live = live
                ? {
                    records: [...live.records, ...backendLive.records],
                    tdxLiveByStationId: {
                      ...live.tdxLiveByStationId,
                      ...backendLive.tdxLiveByStationId,
                    },
                    sources: Array.from(new Set([...live.sources, ...backendLive.sources])),
                  }
                : backendLive;
            }
          }
        } else {
          live = await fetchBackendEvRealtime({
            lat,
            lng,
            cityCode,
            radiusMeters,
            signal,
          });
        }

        if (
          live &&
          (live.records.length > 0 || Object.keys(live.tdxLiveByStationId).length > 0)
        ) {
          return mergeEvRealtimeIntoResponse(staticTdxEv, live, {
            lat,
            lng,
            radiusMeters,
            limit,
          });
        }
        return staticTdxEv;
      }
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError' && signal?.aborted) {
        throw err;
      }
      // Fall through to backend API fallback
    }

    // 2. Fallback: Backend /api/ev/stations (backend TDX static + realtime -> TomTom fallback)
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
        realtimeEnriched: payload.meta?.realtimeEnriched,
        realtimeSource: payload.meta?.realtimeSource,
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

