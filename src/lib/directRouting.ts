import type { ActiveRouteSummary } from '../types/parking';
import { apiUrl, isCapacitorNative } from './api';
import { clientHttpRequest } from './directHttp';

function formatOsrmDistance(meters: number): string {
  if (!Number.isFinite(meters) || meters <= 0) return '0 公尺';
  if (meters < 1000) return `${Math.round(meters)} 公尺`;
  return `${(meters / 1000).toFixed(1)} 公里`;
}

function formatOsrmDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '1 分鐘';
  const mins = Math.max(1, Math.round(seconds / 60));
  if (mins < 60) return `${mins} 分鐘`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? `${hrs} 小時 ${rem} 分` : `${hrs} 小時`;
}

function mapOsrmManeuver(type?: string, modifier?: string): string {
  if (type === 'arrive') return 'DESTINATION';
  if (modifier === 'uturn') return 'UTURN';
  if (modifier?.includes('left')) return 'LEFT';
  if (modifier?.includes('right')) return 'RIGHT';
  return 'STRAIGHT';
}

function formatOsrmInstruction(step: {
  name?: string;
  maneuver?: { type?: string; modifier?: string; exit?: number };
}): string {
  const type = step.maneuver?.type ?? '';
  const mod = step.maneuver?.modifier ?? '';
  const road = step.name?.trim();

  if (type === 'arrive') {
    return '抵達目的地停車位置';
  }
  if (type === 'depart') {
    return road ? `從 ${road} 出發` : '沿起點道路出發';
  }
  if (type === 'roundabout' || type === 'rotary') {
    const exitNum = step.maneuver?.exit;
    const exitText = exitNum ? `於第 ${exitNum} 出口駛出圓環` : '通過圓環';
    return road ? `${exitText}，進入 ${road}` : exitText;
  }

  const dirLabel =
    mod === 'uturn'
      ? '迴轉'
      : mod === 'sharp left'
        ? '向左急轉'
        : mod === 'left'
          ? '左轉'
          : mod === 'slight left'
            ? '靠左行駛'
            : mod === 'sharp right'
              ? '向右急轉'
              : mod === 'right'
                ? '右轉'
                : mod === 'slight right'
                  ? '靠右行駛'
                  : '直行';

  if (type === 'merge') {
    return road ? `匯入 ${road}` : '匯入主線車道';
  }
  if (type === 'on ramp' || type === 'off ramp') {
    return road ? `${dirLabel}進入匝道（${road}）` : `${dirLabel}進入匝道`;
  }
  if (type === 'new name' || type === 'continue') {
    return road ? `沿 ${road} ${dirLabel}` : `繼續${dirLabel}`;
  }

  return road ? `${dirLabel}進入 ${road}` : dirLabel;
}

interface OsrmRawPayload {
  code?: string;
  routes?: Array<{
    distance: number;
    duration: number;
    geometry?: { coordinates?: Array<[number, number]> };
    legs?: Array<{
      steps?: Array<{
        distance: number;
        duration: number;
        name?: string;
        maneuver?: {
          type?: string;
          modifier?: string;
          exit?: number;
          location?: [number, number];
        };
      }>;
    }>;
  }>;
}

export async function fetchDrivingRoute(params: {
  originLat: number;
  originLng: number;
  destLat: number;
  destLng: number;
  signal?: AbortSignal;
}): Promise<ActiveRouteSummary> {
  const { originLat, originLng, destLat, destLng, signal } = params;

  if (
    !Number.isFinite(originLat) ||
    !Number.isFinite(originLng) ||
    !Number.isFinite(destLat) ||
    !Number.isFinite(destLng) ||
    originLat < -90 ||
    originLat > 90 ||
    destLat < -90 ||
    destLat > 90 ||
    originLng < -180 ||
    originLng > 180 ||
    destLng < -180 ||
    destLng > 180
  ) {
    throw new Error('起點或終點經緯度參數無效。');
  }

  if (isCapacitorNative()) {
    const osrmUrl = `https://router.project-osrm.org/route/v1/driving/${originLng},${originLat};${destLng},${destLat}?overview=full&geometries=geojson&steps=true`;
    const resp = await clientHttpRequest({
      url: osrmUrl,
      timeoutMs: 10000,
      signal,
      headers: {
        Accept: 'application/json',
      },
    });

    if (resp.text.trimStart().startsWith('<')) {
      throw new Error('路徑規劃服務暫時回應異常，請稍後再試。');
    }
    if (!resp.ok) {
      throw new Error(`路徑規劃服務回應錯誤 (${resp.status})`);
    }

    const payload = (resp.jsonData !== undefined
      ? resp.jsonData
      : JSON.parse(resp.text)) as OsrmRawPayload;

    if (payload.code !== 'Ok' || !payload.routes || payload.routes.length === 0) {
      throw new Error('找不到可行的行車路徑，請嘗試其他車位。');
    }

    const primary = payload.routes[0];
    const geometry: Array<[number, number]> = (primary.geometry?.coordinates ?? []).map(
      ([lng, lat]) => [lat, lng]
    );
    const rawSteps = primary.legs?.[0]?.steps ?? [];
    const steps = rawSteps.map((step, idx) => {
      const loc = step.maneuver?.location;
      return {
        index: idx,
        instruction: formatOsrmInstruction(step),
        maneuver: mapOsrmManeuver(step.maneuver?.type, step.maneuver?.modifier),
        distanceMeters: Math.round(step.distance ?? 0),
        distanceText: formatOsrmDistance(step.distance ?? 0),
        durationText: formatOsrmDuration(step.duration ?? 0),
        startLocation:
          Array.isArray(loc) && loc.length >= 2 ? { lat: loc[1], lng: loc[0] } : undefined,
      };
    });

    const totalDist = Math.round(primary.distance ?? 0);
    const totalDurMs = Math.round((primary.duration ?? 0) * 1000);

    return {
      distanceMeters: totalDist,
      distanceText: formatOsrmDistance(totalDist),
      durationMillis: totalDurMs,
      durationText: formatOsrmDuration(primary.duration ?? 0),
      geometry,
      steps:
        steps.length > 0
          ? steps
          : [
              {
                index: 0,
                instruction: '前往目的地停車位置',
                maneuver: 'STRAIGHT',
                distanceMeters: totalDist,
                distanceText: formatOsrmDistance(totalDist),
                durationText: formatOsrmDuration(primary.duration ?? 0),
                startLocation: { lat: originLat, lng: originLng },
              },
            ],
    };
  }

  const query = new URLSearchParams({
    originLat: String(originLat),
    originLng: String(originLng),
    destLat: String(destLat),
    destLng: String(destLng),
  });

  const resp = await fetch(apiUrl(`/api/routing/route?${query.toString()}`), {
    signal,
    headers: { Accept: 'application/json' },
  });
  const rawText = await resp.text();
  if (rawText.trimStart().startsWith('<')) {
    throw new Error('路徑服務暫時回應異常，請稍後再試。');
  }
  const parsed = JSON.parse(rawText) as ActiveRouteSummary & { error?: string };
  if (!resp.ok) {
    throw new Error(parsed.error || '路徑規劃暫時無法取得。');
  }
  return parsed;
}
