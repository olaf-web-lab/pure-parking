import { clientHttpRequest } from '../lib/directHttp';
import type { CityOption, LandmarkPreset } from '../types/parking';
import countyPolygonsRaw from './taiwanCountyPolygons.json';

export const TAIWAN_CITIES: CityOption[] = [
  { code: 'Taipei', nameZh: '台北市', center: { lat: 25.0478, lng: 121.517 } },
  { code: 'NewTaipei', nameZh: '新北市', center: { lat: 25.0143, lng: 121.4637 } },
  { code: 'Keelung', nameZh: '基隆市', center: { lat: 25.1322, lng: 121.7392 } },
  { code: 'Taoyuan', nameZh: '桃園市', center: { lat: 24.9892, lng: 121.3135 } },
  { code: 'Hsinchu', nameZh: '新竹市', center: { lat: 24.8016, lng: 120.9716 } },
  { code: 'HsinchuCounty', nameZh: '新竹縣', center: { lat: 24.8268, lng: 121.0129 } },
  { code: 'MiaoliCounty', nameZh: '苗栗縣', center: { lat: 24.5649, lng: 120.8207 } },
  { code: 'Taichung', nameZh: '台中市', center: { lat: 24.1374, lng: 120.6869 } },
  { code: 'ChanghuaCounty', nameZh: '彰化縣', center: { lat: 24.0755, lng: 120.5445 } },
  { code: 'NantouCounty', nameZh: '南投縣', center: { lat: 23.9094, lng: 120.6844 } },
  { code: 'YunlinCounty', nameZh: '雲林縣', center: { lat: 23.7092, lng: 120.5431 } },
  { code: 'Chiayi', nameZh: '嘉義市', center: { lat: 23.4791, lng: 120.4411 } },
  { code: 'ChiayiCounty', nameZh: '嘉義縣', center: { lat: 23.4588, lng: 120.2929 } },
  { code: 'Tainan', nameZh: '台南市', center: { lat: 22.9971, lng: 120.2126 } },
  { code: 'Kaohsiung', nameZh: '高雄市', center: { lat: 22.6396, lng: 120.3021 } },
  { code: 'PingtungCounty', nameZh: '屏東縣', center: { lat: 22.6693, lng: 120.4862 } },
  { code: 'YilanCounty', nameZh: '宜蘭縣', center: { lat: 24.7509, lng: 121.7582 } },
  { code: 'HualienCounty', nameZh: '花蓮縣', center: { lat: 23.9933, lng: 121.6015 } },
  { code: 'TaitungCounty', nameZh: '台東縣', center: { lat: 22.7583, lng: 121.1444 } },
  { code: 'PenghuCounty', nameZh: '澎湖縣', center: { lat: 23.5711, lng: 119.5793 } },
  { code: 'KinmenCounty', nameZh: '金門縣', center: { lat: 24.4493, lng: 118.3767 } },
  { code: 'LienchiangCounty', nameZh: '連江縣', center: { lat: 26.1505, lng: 119.9499 } },
];

export const LANDMARK_PRESETS: LandmarkPreset[] = [
  {
    id: 'taipei-main',
    label: '台北車站',
    cityCode: 'Taipei',
    lat: 25.0478,
    lng: 121.517,
  },
  {
    id: 'banqiao',
    label: '板橋車站',
    cityCode: 'NewTaipei',
    lat: 25.0143,
    lng: 121.4637,
  },
  {
    id: 'taoyuan-hsr',
    label: '桃園青埔',
    cityCode: 'Taoyuan',
    lat: 25.013,
    lng: 121.2146,
  },
  {
    id: 'taichung-main',
    label: '台中車站',
    cityCode: 'Taichung',
    lat: 24.1374,
    lng: 120.6869,
  },
  {
    id: 'tainan-main',
    label: '台南車站',
    cityCode: 'Tainan',
    lat: 22.9971,
    lng: 120.2126,
  },
  {
    id: 'kaohsiung-arena',
    label: '高雄巨蛋',
    cityCode: 'Kaohsiung',
    lat: 22.667,
    lng: 120.3025,
  },
];

export function formatDistance(meters: number): string {
  if (meters < 1000) {
    return `${meters} m`;
  }
  return `${(meters / 1000).toFixed(1)} km`;
}

const CITY_BOUNDARY_ANCHORS: Array<{ code: string; lat: number; lng: number }> = [
  // Taipei
  { code: 'Taipei', lat: 25.0478, lng: 121.517 },
  { code: 'Taipei', lat: 25.105, lng: 121.525 }, // 士林北投
  { code: 'Taipei', lat: 25.065, lng: 121.595 }, // 內湖南港
  { code: 'Taipei', lat: 24.993, lng: 121.565 }, // 文山木柵
  // NewTaipei
  { code: 'NewTaipei', lat: 25.0143, lng: 121.4637 },
  { code: 'NewTaipei', lat: 25.172, lng: 121.445 }, // 淡水三芝
  { code: 'NewTaipei', lat: 25.068, lng: 121.662 }, // 汐止
  { code: 'NewTaipei', lat: 25.109, lng: 121.844 }, // 瑞芳貢寮
  { code: 'NewTaipei', lat: 24.934, lng: 121.368 }, // 三峽鶯歌
  { code: 'NewTaipei', lat: 24.967, lng: 121.542 }, // 新店
  { code: 'NewTaipei', lat: 25.075, lng: 121.375 }, // 林口泰山
  // Keelung
  { code: 'Keelung', lat: 25.1322, lng: 121.7392 },
  // Taoyuan
  { code: 'Taoyuan', lat: 24.9892, lng: 121.3135 },
  { code: 'Taoyuan', lat: 24.953, lng: 121.225 }, // 中壢平鎮
  { code: 'Taoyuan', lat: 24.906, lng: 121.148 }, // 楊梅新屋
  { code: 'Taoyuan', lat: 24.881, lng: 121.287 }, // 大溪龍潭
  { code: 'Taoyuan', lat: 25.077, lng: 121.235 }, // 蘆竹大園
  // Hsinchu / HsinchuCounty
  { code: 'Hsinchu', lat: 24.8016, lng: 120.9716 },
  { code: 'Hsinchu', lat: 24.782, lng: 120.922 }, // 香山
  { code: 'HsinchuCounty', lat: 24.8268, lng: 121.0129 }, // 竹北
  { code: 'HsinchuCounty', lat: 24.736, lng: 121.09 }, // 竹東橫山
  { code: 'HsinchuCounty', lat: 24.896, lng: 121.045 }, // 新豐湖口
  // MiaoliCounty
  { code: 'MiaoliCounty', lat: 24.5649, lng: 120.8207 },
  { code: 'MiaoliCounty', lat: 24.688, lng: 120.896 }, // 竹南頭份
  { code: 'MiaoliCounty', lat: 24.442, lng: 120.654 }, // 苑裡通霄
  // Taichung
  { code: 'Taichung', lat: 24.1374, lng: 120.6869 },
  { code: 'Taichung', lat: 24.252, lng: 120.716 }, // 豐原后里
  { code: 'Taichung', lat: 24.265, lng: 120.574 }, // 清水梧棲沙鹿
  { code: 'Taichung', lat: 24.348, lng: 120.623 }, // 大甲
  { code: 'Taichung', lat: 24.106, lng: 120.692 }, // 大里霧峰
  { code: 'Taichung', lat: 24.254, lng: 120.828 }, // 東勢新社
  // ChanghuaCounty
  { code: 'ChanghuaCounty', lat: 24.0755, lng: 120.5445 },
  { code: 'ChanghuaCounty', lat: 23.959, lng: 120.573 }, // 員林
  { code: 'ChanghuaCounty', lat: 24.057, lng: 120.435 }, // 鹿港
  { code: 'ChanghuaCounty', lat: 23.854, lng: 120.491 }, // 北斗二林
  // NantouCounty
  { code: 'NantouCounty', lat: 23.9094, lng: 120.6844 },
  { code: 'NantouCounty', lat: 23.966, lng: 120.967 }, // 埔里日月潭
  { code: 'NantouCounty', lat: 23.758, lng: 120.684 }, // 竹山
  // YunlinCounty
  { code: 'YunlinCounty', lat: 23.7092, lng: 120.5431 },
  { code: 'YunlinCounty', lat: 23.708, lng: 120.431 }, // 虎尾
  { code: 'YunlinCounty', lat: 23.568, lng: 120.302 }, // 北港
  { code: 'YunlinCounty', lat: 23.799, lng: 120.258 }, // 麥寮
  // Chiayi / ChiayiCounty
  { code: 'Chiayi', lat: 23.4791, lng: 120.4411 },
  { code: 'ChiayiCounty', lat: 23.4588, lng: 120.2929 },
  { code: 'ChiayiCounty', lat: 23.556, lng: 120.429 }, // 民雄大林
  { code: 'ChiayiCounty', lat: 23.454, lng: 120.242 }, // 朴子布袋
  { code: 'ChiayiCounty', lat: 23.452, lng: 120.556 }, // 中埔竹崎
  // Tainan
  { code: 'Tainan', lat: 22.9971, lng: 120.2126 },
  { code: 'Tainan', lat: 23.132, lng: 120.296 }, // 善化新市
  { code: 'Tainan', lat: 23.31, lng: 120.316 }, // 新營
  { code: 'Tainan', lat: 22.948, lng: 120.273 }, // 仁德歸仁
  // Kaohsiung
  { code: 'Kaohsiung', lat: 22.6396, lng: 120.3021 }, // 高雄車站/市區
  { code: 'Kaohsiung', lat: 22.687, lng: 120.308 }, // 左營楠梓
  { code: 'Kaohsiung', lat: 22.796, lng: 120.295 }, // 岡山橋頭
  { code: 'Kaohsiung', lat: 22.856, lng: 120.261 }, // 路竹湖內
  { code: 'Kaohsiung', lat: 22.626, lng: 120.357 }, // 鳳山
  { code: 'Kaohsiung', lat: 22.605, lng: 120.395 }, // 大寮
  { code: 'Kaohsiung', lat: 22.566, lng: 120.356 }, // 小港
  { code: 'Kaohsiung', lat: 22.501, lng: 120.395 }, // 林園
  { code: 'Kaohsiung', lat: 22.704, lng: 120.377 }, // 仁武鳥松大社
  { code: 'Kaohsiung', lat: 22.888, lng: 120.482 }, // 旗山美濃
  // PingtungCounty
  { code: 'PingtungCounty', lat: 22.6693, lng: 120.4862 },
  { code: 'PingtungCounty', lat: 22.551, lng: 120.543 }, // 潮州
  { code: 'PingtungCounty', lat: 22.465, lng: 120.449 }, // 東港
  { code: 'PingtungCounty', lat: 22.004, lng: 120.744 }, // 恆春
  // YilanCounty
  { code: 'YilanCounty', lat: 24.7509, lng: 121.7582 },
  { code: 'YilanCounty', lat: 24.677, lng: 121.767 }, // 羅東
  { code: 'YilanCounty', lat: 24.828, lng: 121.771 }, // 礁溪頭城
  { code: 'YilanCounty', lat: 24.596, lng: 121.849 }, // 蘇澳
  // HualienCounty
  { code: 'HualienCounty', lat: 23.9933, lng: 121.6015 },
  { code: 'HualienCounty', lat: 23.332, lng: 121.316 }, // 玉里
  // TaitungCounty
  { code: 'TaitungCounty', lat: 22.7583, lng: 121.1444 },
  { code: 'TaitungCounty', lat: 23.123, lng: 121.219 }, // 池上關山
  // Offshore islands
  { code: 'PenghuCounty', lat: 23.5711, lng: 119.5793 },
  { code: 'KinmenCounty', lat: 24.4493, lng: 118.3767 },
  { code: 'LienchiangCounty', lat: 26.1505, lng: 119.9499 },
];

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

interface CountyPolygonEntry {
  code: string;
  bbox: [number, number, number, number];
  polys: number[][][];
}

const COUNTY_POLYGONS = countyPolygonsRaw as CountyPolygonEntry[];

const NLSC_CTY_CODE_TO_CITY_CODE: Record<string, string> = {
  A: 'Taipei',
  B: 'Taichung',
  C: 'Keelung',
  D: 'Tainan',
  E: 'Kaohsiung',
  F: 'NewTaipei',
  G: 'YilanCounty',
  H: 'Taoyuan',
  I: 'Chiayi',
  J: 'HsinchuCounty',
  K: 'MiaoliCounty',
  M: 'NantouCounty',
  N: 'ChanghuaCounty',
  O: 'Hsinchu',
  P: 'YunlinCounty',
  Q: 'ChiayiCounty',
  T: 'PingtungCounty',
  U: 'HualienCounty',
  V: 'TaitungCounty',
  W: 'KinmenCounty',
  X: 'PenghuCounty',
  Z: 'LienchiangCounty',
};

const CITY_BY_CODE = new Map<string, CityOption>(TAIWAN_CITIES.map((c) => [c.code, c]));
const CITY_BY_NORMALIZED_ZH = new Map<string, CityOption>(
  TAIWAN_CITIES.map((c) => [c.nameZh.replace(/台/g, '臺'), c])
);

function pointInFlatRing(lng: number, lat: number, flat: number[]): boolean {
  let inside = false;
  for (let i = 0, j = flat.length - 2; i < flat.length; j = i, i += 2) {
    const xi = flat[i];
    const yi = flat[i + 1];
    const xj = flat[j];
    const yj = flat[j + 1];
    const intersect =
      yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function inferTaiwanCityFromPolygons(lat: number, lng: number): CityOption | null {
  for (const county of COUNTY_POLYGONS) {
    const [minLng, minLat, maxLng, maxLat] = county.bbox;
    if (lng < minLng || lng > maxLng || lat < minLat || lat > maxLat) {
      continue;
    }
    for (const rings of county.polys) {
      if (rings.length === 0 || !pointInFlatRing(lng, lat, rings[0])) {
        continue;
      }
      let inHole = false;
      for (let h = 1; h < rings.length; h += 1) {
        if (pointInFlatRing(lng, lat, rings[h])) {
          inHole = true;
          break;
        }
      }
      if (!inHole) {
        return CITY_BY_CODE.get(county.code) ?? null;
      }
    }
  }
  return null;
}

function isWithinTaiwanBounds(lat: number, lng: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= 21.8 &&
    lat <= 26.45 &&
    lng >= 118.1 &&
    lng <= 122.15
  );
}

export function inferNearestTaiwanCity(lat: number, lng: number): CityOption | null {
  if (!isWithinTaiwanBounds(lat, lng)) {
    return null;
  }

  // Primary local check: 22-county simplified administrative polygons
  const polygonMatch = inferTaiwanCityFromPolygons(lat, lng);
  if (polygonMatch) {
    return polygonMatch;
  }

  // Fallback for river bridges, coastal harbors, or piers just outside polygon edges
  let bestAnchor = CITY_BOUNDARY_ANCHORS[0];
  let bestDistKm = Infinity;
  for (const anchor of CITY_BOUNDARY_ANCHORS) {
    const distKm = haversineKm(lat, lng, anchor.lat, anchor.lng);
    if (distKm < bestDistKm) {
      bestDistKm = distKm;
      bestAnchor = anchor;
    }
  }
  const maxAllowedKm =
    bestAnchor.code === 'KinmenCounty'
      ? 22
      : bestAnchor.code === 'PenghuCounty'
        ? 48
        : bestAnchor.code === 'LienchiangCounty'
          ? 65
          : 25;
  if (bestDistKm > maxAllowedKm) {
    return null;
  }
  return CITY_BY_CODE.get(bestAnchor.code) ?? null;
}

const NLSC_POINT_QUERY_BASE = 'https://api.nlsc.gov.tw/other/TownVillagePointQuery';
const NLSC_CITY_CACHE_TTL_MS = 30 * 60 * 1000;
const NLSC_CITY_MISS_TTL_MS = 5 * 60 * 1000;

interface NlscCityCacheEntry {
  city: CityOption | null;
  expiresAt: number;
}

const nlscCityCache = new Map<string, NlscCityCacheEntry>();
const nlscCityInFlight = new Map<string, Promise<CityOption | null>>();

function parseNlscPointQueryCity(xmlText: string): CityOption | null {
  if (!xmlText || xmlText.includes('<error>')) {
    return null;
  }
  const codeMatch = xmlText.match(/<ctyCode>\s*([A-Z])\s*<\/ctyCode>/i);
  if (codeMatch) {
    const cityCode = NLSC_CTY_CODE_TO_CITY_CODE[codeMatch[1].toUpperCase()];
    if (cityCode) {
      const found = CITY_BY_CODE.get(cityCode);
      if (found) return found;
    }
  }
  const nameMatch = xmlText.match(/<ctyName>\s*([^<]+?)\s*<\/ctyName>/i);
  if (nameMatch) {
    const normalized = nameMatch[1].trim().replace(/台/g, '臺');
    const found = CITY_BY_NORMALIZED_ZH.get(normalized);
    if (found) return found;
  }
  return null;
}

/**
 * Resolves the Taiwan city/county for a coordinate using NLSC's official
 * TownVillagePointQuery service as primary source, with local 22-county
 * polygon boundary matching as fast/offline fallback.
 */
export async function resolveTaiwanCity(
  lat: number,
  lng: number,
  options?: { timeoutMs?: number }
): Promise<CityOption | null> {
  if (!isWithinTaiwanBounds(lat, lng)) {
    return null;
  }

  const localFallback = inferNearestTaiwanCity(lat, lng);
  const cacheKey = `${lat.toFixed(4)},${lng.toFixed(4)}`;
  const now = Date.now();
  const cached = nlscCityCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.city ?? localFallback;
  }

  const inFlight = nlscCityInFlight.get(cacheKey);
  if (inFlight) {
    return inFlight;
  }

  const timeoutMs = options?.timeoutMs ?? 900;
  const promise = (async (): Promise<CityOption | null> => {
    try {
      const url = `${NLSC_POINT_QUERY_BASE}/${lng.toFixed(6)}/${lat.toFixed(6)}/4326`;
      const resp = await clientHttpRequest({
        url,
        method: 'GET',
        headers: {
          Accept: 'application/xml, text/xml, */*; q=0.8',
        },
        timeoutMs,
      });

      if (resp.ok) {
        const nlscCity = parseNlscPointQueryCity(resp.text);
        if (nlscCity) {
          if (nlscCityCache.size > 400) {
            nlscCityCache.clear();
          }
          nlscCityCache.set(cacheKey, {
            city: nlscCity,
            expiresAt: Date.now() + NLSC_CITY_CACHE_TTL_MS,
          });
          return nlscCity;
        }
        if (resp.text.includes('NO_LAND')) {
          nlscCityCache.set(cacheKey, {
            city: null,
            expiresAt: Date.now() + NLSC_CITY_MISS_TTL_MS,
          });
        }
      }
    } catch {
      // Network timeout/offline: fall back seamlessly to local 22-county polygon boundaries
    }
    return localFallback;
  })();

  nlscCityInFlight.set(cacheKey, promise);
  try {
    return await promise;
  } finally {
    nlscCityInFlight.delete(cacheKey);
  }
}

export function formatUpdatedAt(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Taipei itaipeiparking returns local Taiwan time without offset, e.g. "2026-12-06 12:07" or "2026-12-06 12:02:04"
  const localMatch = trimmed.match(
    /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/
  );
  let dateObj: Date;
  let hasSeconds = false;

  if (localMatch) {
    const [, y, m, d, hh, mm, ss] = localMatch;
    hasSeconds = Boolean(ss);
    const isoTaipei = `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}T${hh.padStart(
      2,
      '0'
    )}:${mm}:${ss ?? '00'}+08:00`;
    dateObj = new Date(isoTaipei);
  } else {
    hasSeconds = /:\d{2}:\d{2}/.test(trimmed);
    dateObj = new Date(trimmed);
  }

  if (Number.isNaN(dateObj.getTime())) {
    return trimmed;
  }

  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Taipei',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: hasSeconds ? '2-digit' : undefined,
    hour12: false,
  }).formatToParts(dateObj);

  const getPart = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? '';
  const month = getPart('month');
  const day = getPart('day');
  const hour = getPart('hour') === '24' ? '00' : getPart('hour');
  const minute = getPart('minute');
  const second = getPart('second');

  return hasSeconds
    ? `${month}/${day} ${hour}:${minute}:${second}`
    : `${month}/${day} ${hour}:${minute}`;
}

function normalizeDayAndTimeLabels(text: string): string {
  return text
    .replace(/週一[-~至]週五[，、, ]*(?:例假日及國定假日|國定例假日|假日)/g, '每日')
    .replace(/週一[-~至]週日/g, '每日')
    .replace(/週1[-~至]日/g, '每日')
    .replace(/週一[-~至]週五/g, '週1-5')
    .replace(/週一[-~至]週六/g, '週1-6')
    .replace(/其餘時段\((?:含)?(?:國定)?例假日\)/g, '假日')
    .replace(/(?:例假日及國定假日|國定例假日)/g, '假日')
    .replace(/(週1-[56]|每日|平日|假日)(\d)/g, '$1 $2')
    .replace(/(\d{1,2}:\d{2})\s*[~～-]\s*(\d{1,2}:\d{2})/g, '$1-$2')
    .replace(/\s+/g, ' ')
    .trim();
}

export function simplifyFareDescription(raw: string | null | undefined): string {
  if (!raw) return '收費依現場公告';
  const normalized = raw
    .replace(/\r?\n+/g, ' ')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/：/g, ':')
    .replace(/\s+/g, ' ')
    .trim();

  if (!normalized) return '收費依現場公告';

  // Case 1: Taipei on-street multi-vehicle comma-separated format
  // e.g. "小車一般路邊計時40元，收費星期：週1-6,小車貨車計次30元，收費星期：週1-5,... (09:00-17:00)"
  if (
    /小車(?:一般|貨車|身障)|機車(?:一般|身障)|收費星期:/.test(normalized)
  ) {
    let working = normalized;
    let trailingTime = '';
    const timeMatch = working.match(/\(([^()]*\d{1,2}:\d{2}[^()]*)\)\s*$/);
    if (timeMatch) {
      trailingTime = `(${normalizeDayAndTimeLabels(timeMatch[1])})`;
      working = working.slice(0, timeMatch.index).trim();
    }

    const segments = working
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const pickPrimarySegment = () => {
      const carGeneral = segments.find((s) => /小車一般|汽車一般|小型車/.test(s));
      if (carGeneral) return carGeneral;
      const nonAnnouncementCar = segments.find(
        (s) => !/機車/.test(s) && !/^依現場公告$/.test(s)
      );
      if (nonAnnouncementCar) return nonAnnouncementCar;
      const nonAnnouncement = segments.find((s) => !/^依現場公告$/.test(s));
      return nonAnnouncement ?? segments[0] ?? working;
    };

    let primary = pickPrimarySegment();
    primary = primary
      .replace(/^小車一般(?:路邊)?/, '')
      .replace(/^小車貨車(?:路邊)?/, '貨車 ')
      .replace(/^小車身障(?:路邊)?/, '身障 ')
      .replace(/^小車(?:路邊)?/, '')
      .replace(/^機車一般(?:路邊)?/, '機車 ')
      .replace(/^機車身障(?:路邊)?/, '機車身障 ')
      .replace(/路邊/g, '')
      .replace(/計時(\d+(?:\.\d+)?元)/g, '$1/時')
      .replace(/計次(\d+(?:\.\d+)?元)/g, '$1/次')
      .replace(/[，,]?\s*收費星期:\s*/g, ' · ')
      .trim();

    primary = normalizeDayAndTimeLabels(primary)
      .replace(/^·\s*/, '')
      .replace(/\s*·\s*$/, '');

    const combined = [primary, trailingTime].filter(Boolean).join(' ').trim();
    if (combined) return combined;
  }

  let text = normalized;

  // Case 2: Tiered 30-min progressive rates (New Taipei progressive segments)
  // e.g. "30分鐘計費1次. 第1次該次20元/30分鐘,第2次該次30元/30分鐘, 第3次起每次60元/30分鐘 (...)"
  text = text.replace(
    /30分鐘計費1次[.,。]?\s*第1次該次(\d+)元\/30分鐘[,，\s]*第2次該次(\d+)元\/30分鐘[,，\s]*第3次起每次(\d+)元\/30分鐘/g,
    '$1→$2→$3元/30分'
  );

  // Condense "二小時以內30元/時，超過二小時後40元/時" / "第1小時...第2小時起..."
  text = text
    .replace(/二小時以內(\d+元\/時)[，,、\s]*超過二小時後(\d+元\/時)/g, '2h內$1·超時$2')
    .replace(/一小時以內(\d+元\/時)[，,、\s]*超過一小時後(\d+元\/時)/g, '1h內$1·超時$2');

  // Remove trailing/embedded monthly pass & scooter clauses when primary hourly/per-use car rates exist
  const hasCarHourlyOrPerUse =
    /計時|計次|(?:\d+|元)\/(?:一?小時|半小時|30分鐘?|時|次)/.test(text);
  if (hasCarHourlyOrPerUse) {
    // Strip monthly pass block ("；月租..." / "，小型車-月租..." / ", 月租...")
    const monthlySplit = text.split(
      /[；;。.,，]\s*(?:(?:小型車|汽車|機車)[-\s]*)?(?:月租|季租|全日月票)/
    );
    if (monthlySplit[0] && /\d+(?:元|\/)/.test(monthlySplit[0])) {
      text = monthlySplit[0];
    }

    // Strip scooter rates block ("；機車..." / "，機車-臨停..." / ", 機車...")
    const scooterSplit = text.split(/[；;，,。]\s*(?:機車|大型重機|重型機車)(?![^(]*\))/);
    if (scooterSplit[0] && /\d+(?:元|\/)/.test(scooterSplit[0])) {
      text = scooterSplit[0];
    }
  }

  // Strip verbose boilerplate phrases and vehicle prefixes
  text = text
    .replace(/一般小型車格\s*/g, '')
    .replace(/(?:小型車|汽車)(?:\([^)]*大型重型機車[^)]*\))?[-:\s]*/g, '')
    .replace(/\(含大型重型機車\)/g, '')
    .replace(/^計時[:\s]*/g, '')
    .replace(/臨停[:\s]*/g, '')
    .replace(/[:\s]*計時(?=\s|$|\d|平|假|週)/g, ' ')
    .replace(/(\d{1,2}:\d{2}\s*[~～-]\s*\d{1,2}:\d{2})收費\s*/g, '$1 ')
    .replace(/[，,、]?(?:停車)?全程以半小時計(?:費)?/g, '')
    .replace(/[，,、]?(?:停車)?未滿1小時以1小時計算/g, '')
    .replace(/[，,、]?離場再停或隔日另計/g, '')
    .replace(/\(隔日另計\)/g, '')
    .replace(/每日(?:最高|收費)?上限(\d+元)/g, '上限$1/日')
    .replace(/每小時(\d+元)/g, '$1/時')
    .replace(/每半小時(\d+元)/g, '$1/30分')
    .replace(/半小時(\d+元)/g, '$1/30分')
    .replace(/每次(\d+元)/g, '$1/次')
    .replace(/元\/一小時/g, '元/時')
    .replace(/元\/小時/g, '元/時')
    .replace(/元\/30分鐘/g, '元/30分')
    .replace(/(\d+)\/(時|次)(?=[，,、\s]|$)/g, '$1元/$2')
    .replace(/(\d+元\/(?:時|分|30分|次))\s*\((\d{2}-\d{2})\)/g, '$1($2)');

  text = normalizeDayAndTimeLabels(text)
    .replace(/^[，,、.;；:\s-]+|[，,、.;；:\s]+$/g, '')
    .replace(/[，,]\s*(?=(?:平日|假日|週\d|每日|上限))/g, '、')
    .replace(/、{2,}/g, '、')
    .replace(/(\d+元\/(?:時|分|30分|次))\s+\((\d{2}-\d{2})\)/g, '$1($2)')
    .trim();

  return text || normalized;
}

export function extractHourlyFeeLabel(
  raw: string | null | undefined,
  spotName?: string
): string | null {
  if (!raw) return null;
  let text = raw
    .replace(/\r?\n+/g, ' ')
    .replace(/[（]/g, '(')
    .replace(/[）]/g, ')')
    .replace(/：/g, ':')
    .replace(/／/g, '/')
    .replace(/,/g, '，')
    .replace(/(\d)，(\d{3})/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();

  if (!text) return null;
  if (/^(?:暫)?免費(?:停車)?$/.test(text)) {
    return '$0';
  }

  // Strip EV charging rates, monthly/seasonal passes, and daily caps
  text = text
    .replace(/[^；;。，元\n]*充電[^；;。，]*/g, ' ')
    .replace(/[^；;。，元\n]*每度\s*\$?\d+[^；;。，]*/g, ' ')
    .replace(/[^；;。，元\n]*[\d.]+\s*元\s*\/\s*分鐘[^；;。，]*/g, ' ')
    .replace(/[^；;。，元\n]*(?:月租|月票|季租)[^；;。，]*/g, ' ')
    .replace(/(?:當日|每日|12小時)?(?:連續停放)?(?:最高|收費)?上限\s*\$*\d+\s*元?(?:\/[天日])?/g, ' ');

  // Strip motorcycle/scooter sections unless this lot itself is specifically for motorcycles
  const isScooterLot = Boolean(spotName && /機車/.test(spotName) && !/汽車|小型車/.test(spotName));
  if (!isScooterLot) {
    text = text.replace(/(?:另?有)?(?:大型重機|重型機車|機車)(?!停車場)[^；;。]*/g, ' ');
  }

  text = text.replace(/\s+/g, ' ').trim();
  if (!text) return null;

  const isPlausibleFee = (n: number) => Number.isFinite(n) && n >= 5 && n <= 500;

  // Scan candidate fee expressions in left-to-right order so the first car rate wins
  const candidates: Array<{ index: number; hourlyAmount: number }> = [];

  const collect = (regex: RegExp, multiplier: number) => {
    for (const m of text.matchAll(regex)) {
      const amount = Number(m[1]);
      if (isPlausibleFee(amount)) {
        candidates.push({
          index: m.index ?? 0,
          hourlyAmount: Math.round(amount * multiplier),
        });
      }
    }
  };

  // Explicit half-hour rates (x2 -> hourly)
  collect(/(?:NT)?\$?\s*(\d+)\s*元?\s*\/\s*(?:半小?時|30\s*分鐘?)/gi, 2);
  collect(/(?:每半小?時|半小?時|每?30\s*分鐘?)\s*(?:收費)?[:：]?\s*(?:NT)?\$?\s*(\d+)\s*元?/gi, 2);

  // Explicit 1-hour rates (x1)
  collect(/(?:第[一1]小時|[一二12]小時以內)\s*(?:收費)?[:：]?\s*(?:NT)?\$?\s*(\d+)\s*元?/gi, 1);
  collect(/(?:NT)?\$?\s*(\d+)\s*元?\s*\/\s*(?:[一1]?小?時|Hr?\b)/gi, 1);
  collect(/(?:每小時|一小時)\s*(?:收費)?[:：]?\s*(?:NT)?\$?\s*(\d+)\s*元?/gi, 1);

  if (candidates.length > 0) {
    candidates.sort((a, b) => a.index - b.index);
    return `$${candidates[0].hourlyAmount}`;
  }

  // Fallback for formats like "小型車計時80元", "計時30元(以半小時計)", "計次30元(6小時乙次)", or "30元/次"
  const fallbackCandidates: Array<{ index: number; label: string }> = [];
  const collectFallback = (regex: RegExp, formatLabel: (val: number) => string) => {
    for (const m of text.matchAll(regex)) {
      const val = Number(m[1]);
      if (isPlausibleFee(val)) {
        fallbackCandidates.push({
          index: m.index ?? 0,
          label: formatLabel(val),
        });
      }
    }
  };

  collectFallback(/(?:計時)\s*[:：]?\s*(?:NT)?\$?\s*(\d+)\s*元?/gi, (val) => `$${val}`);
  collectFallback(
    /(?:計次|每次(?:收費)*)\s*[:：]?\s*(?:NT)?\$?\s*(\d+)\s*元?/gi,
    (val) => `$${val}/次`
  );
  collectFallback(/(?:NT)?\$?\s*(\d+)\s*元?\s*\/\s*次/gi, (val) => `$${val}/次`);

  if (fallbackCandidates.length > 0) {
    fallbackCandidates.sort((a, b) => a.index - b.index);
    return fallbackCandidates[0].label;
  }

  return null;
}
