import type {
  EvChargingStationItem,
  EvChargingStationsResponse,
  EvConnectorSummary,
  NearestParkingResponse,
  OnStreetSegmentGeometryItem,
  OnStreetStallItem,
  OnStreetViewportResponse,
  ParkingFilterType,
  ParkingSpotFacilities,
  ParkingSpotItem,
} from '../types/parking';
import { inferNearestTaiwanCity } from '../data/taiwanLocations';
import { getTdxStaticBaseUrls, isCapacitorNative } from './api';
import { clientHttpRequest } from './directHttp';

export interface ClientTdxStaticCarPark {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  totalSpaces: number | null;
  fareDescription: string;
  facilities?: ParkingSpotFacilities;
}

export interface ClientTdxStaticSegment {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  paths: Array<Array<{ lat: number; lng: number }>>;
  totalSpaces: number | null;
  fareDescription: string;
}

export interface ClientTdxStaticSpot {
  id: string;
  segmentId: string;
  lat: number;
  lng: number;
  polygon?: Array<{ lat: number; lng: number }>;
}

export type TdxStaticFilename =
  | 'offstreet-carparks.json'
  | 'onstreet-segments.json'
  | 'onstreet-spots.json'
  | 'ev-stations.json'
  | 'ev-operators.json'
  | 'ev-connectors.json';

export interface ClientTdxStaticEvRawConnector {
  typeCode: number;
  powerCode: number;
  quantity: number;
}

export interface ClientTdxStaticEvStation {
  id: string;
  name: string;
  operatorId: string;
  address: string;
  lat: number;
  lng: number;
  connectors: ClientTdxStaticEvRawConnector[];
  chargingRate: string | null;
  parkingRate: string | null;
  serviceTime: string | null;
  floors: string | null;
  totalSpaces: number | null;
}

export interface ClientTdxStaticEvOperator {
  id: string;
  name: string;
}

export interface ClientTdxStaticEvConnectorDetail {
  stationId: string;
  typeCode: number;
  powerCode: number;
  powerKw: number | null;
}

interface MemoryCacheEntry<T> {
  data: T[] | null;
  versionToken: string | null;
  cachedAt: number;
  negativeUntil?: number;
}

interface ManifestCacheEntry {
  manifest: Record<string, unknown> | null;
  etag: string | null;
  fetchedAt: number;
  ok: boolean;
}

interface ResolvedManifestFileInfo {
  exists: boolean;
  versionToken: string | null;
  relativePath?: string;
}

const PERSISTENT_CACHE_NAME = 'parkpulse-tdx-static-v2';
const CACHE_KEY_ORIGIN = 'https://tdx-static.parkpulse.local';
const MANIFEST_CHECK_TTL_MS = 10 * 60 * 1000;
const MANIFEST_FAILURE_TTL_MS = 60 * 1000;
const REVALIDATE_INTERVAL_MS = 10 * 60 * 1000;
const FALLBACK_STALE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const NEGATIVE_CACHE_TTL_MS = 60 * 1000;
const MANIFEST_TIMEOUT_MS = 4500;
const STATIC_JSON_TIMEOUT_MS = 15000;

const offStreetCache = new Map<string, MemoryCacheEntry<ClientTdxStaticCarPark>>();
const offStreetInFlight = new Map<string, Promise<ClientTdxStaticCarPark[] | null>>();
const onStreetSegmentsCache = new Map<string, MemoryCacheEntry<ClientTdxStaticSegment>>();
const onStreetSegmentsInFlight = new Map<string, Promise<ClientTdxStaticSegment[] | null>>();
const onStreetSpotsCache = new Map<string, MemoryCacheEntry<ClientTdxStaticSpot>>();
const onStreetSpotsInFlight = new Map<string, Promise<ClientTdxStaticSpot[] | null>>();
const evStationsCache = new Map<string, MemoryCacheEntry<ClientTdxStaticEvStation>>();
const evStationsInFlight = new Map<string, Promise<ClientTdxStaticEvStation[] | null>>();
const evOperatorsCache = new Map<string, MemoryCacheEntry<ClientTdxStaticEvOperator>>();
const evOperatorsInFlight = new Map<string, Promise<ClientTdxStaticEvOperator[] | null>>();
const evConnectorsCache = new Map<string, MemoryCacheEntry<ClientTdxStaticEvConnectorDetail>>();
const evConnectorsInFlight = new Map<
  string,
  Promise<ClientTdxStaticEvConnectorDetail[] | null>
>();

const manifestCacheByBase = new Map<string, ManifestCacheEntry>();
const manifestInFlightByBase = new Map<string, Promise<ManifestCacheEntry>>();
const lastRevalidatedAt = new Map<string, number>();
const revalidatingKeys = new Set<string>();

function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c);
}

function readLocalizedText(val: unknown): string {
  if (typeof val === 'string') return val.trim();
  if (val && typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    const zh = obj.Zh_tw ?? obj.zh_tw ?? obj.Zh ?? obj.zh;
    if (typeof zh === 'string' && zh.trim()) return zh.trim();
    const en = obj.En ?? obj.en;
    if (typeof en === 'string' && en.trim()) return en.trim();
  }
  return '';
}

function unwrapArray(payload: unknown, keys: string[]): Record<string, unknown>[] {
  if (Array.isArray(payload)) {
    return payload.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
  }
  if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    for (const key of keys) {
      if (Array.isArray(obj[key])) {
        return (obj[key] as unknown[]).filter(
          (x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')
        );
      }
    }
    for (const v of Object.values(obj)) {
      if (Array.isArray(v)) {
        return v.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
      }
    }
  }
  return [];
}

function parseWktPaths(wkt: unknown): {
  paths: Array<Array<{ lat: number; lng: number }>>;
  isPolygon: boolean;
} {
  if (typeof wkt !== 'string') return { paths: [], isPolygon: false };
  const trimmed = wkt.trim();
  const upper = trimmed.toUpperCase();
  const isPolygon = upper.startsWith('POLYGON') || upper.startsWith('MULTIPOLYGON');
  const ringMatches = [...trimmed.matchAll(/\(([^()]+)\)/g)];
  const paths: Array<Array<{ lat: number; lng: number }>> = [];

  for (const rm of ringMatches) {
    const pts: Array<{ lat: number; lng: number }> = [];
    for (const pair of rm[1].split(',')) {
      const nums = pair.trim().split(/\s+/);
      if (nums.length < 2) continue;
      const lng = Number(nums[0]);
      const lat = Number(nums[1]);
      if (
        Number.isFinite(lat) &&
        Number.isFinite(lng) &&
        lat >= 18 &&
        lat <= 28 &&
        lng >= 117 &&
        lng <= 125
      ) {
        pts.push({ lat, lng });
      }
    }
    if (pts.length > 0) {
      paths.push(pts);
    }
  }
  return { paths, isPolygon };
}

function extractCoords(obj: Record<string, unknown>): { lat: number; lng: number } | null {
  const directLat = Number(obj.lat ?? obj.PositionLat ?? obj.Latitude);
  const directLng = Number(obj.lng ?? obj.lon ?? obj.PositionLon ?? obj.Longitude);
  if (
    Number.isFinite(directLat) &&
    Number.isFinite(directLng) &&
    directLat >= 18 &&
    directLat <= 28 &&
    directLng >= 117 &&
    directLng <= 125
  ) {
    return { lat: directLat, lng: directLng };
  }

  const pos =
    (obj.CarParkPosition as Record<string, unknown> | undefined) ??
    (obj.ParkingSegmentPosition as Record<string, unknown> | undefined) ??
    (obj.ParkingSpotPosition as Record<string, unknown> | undefined) ??
    (obj.Position as Record<string, unknown> | undefined) ??
    (obj.Location as Record<string, unknown> | undefined);

  if (pos && typeof pos === 'object') {
    const lat = Number(pos.PositionLat ?? pos.Lat ?? pos.lat ?? pos.Latitude);
    const lng = Number(pos.PositionLon ?? pos.Lon ?? pos.lng ?? pos.lon ?? pos.Longitude);
    if (
      Number.isFinite(lat) &&
      Number.isFinite(lng) &&
      lat >= 18 &&
      lat <= 28 &&
      lng >= 117 &&
      lng <= 125
    ) {
      return { lat, lng };
    }
  }

  const wktInfo = parseWktPaths(obj.Geometry ?? obj.WKT ?? obj.SegmentGeometry ?? obj.SpotGeometry);
  const allPts = wktInfo.paths.flat();
  if (allPts.length > 0) {
    const sum = allPts.reduce(
      (acc, pt) => ({ lat: acc.lat + pt.lat, lng: acc.lng + pt.lng }),
      { lat: 0, lng: 0 }
    );
    return { lat: sum.lat / allPts.length, lng: sum.lng / allPts.length };
  }

  return null;
}

function normalizeFacilities(
  fac?: ParkingSpotFacilities | null
): ParkingSpotFacilities | undefined {
  if (!fac) return undefined;
  const out: ParkingSpotFacilities = {};
  if (fac.charging) out.charging = true;
  if (fac.women) out.women = true;
  if (fac.disabled) out.disabled = true;
  if (fac.truck) out.truck = true;
  return out.charging || out.women || out.disabled || out.truck ? out : undefined;
}

function detectFacilitiesFromTexts(
  ...texts: Array<string | null | undefined>
): ParkingSpotFacilities | undefined {
  const joined = texts
    .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
    .join(' ');
  if (!joined) return undefined;

  const charging =
    /(?:充電樁|充電車位|充電車格|充電格|充電站|充電座|電動車充電|電動汽車充電|電動車專用|充電每度|充電費|快充|慢充)/.test(
      joined
    ) && !/(?:無充電|不提供充電|未設充電)/.test(joined);

  const women =
    /(?:婦幼|婦女|孕婦|孕兒|親子(?:車位|車格|專用|優先)|育有六歲以下)/.test(joined) &&
    !/(?:無婦幼|未設婦幼)/.test(joined);

  const disabled =
    /(?:(?:身障|殘障|身心障礙|行動不便)(?:專用|優先)?(?:停車位|車位|車格|格位)|無障礙(?:停車位|車位|車格))/.test(
      joined
    );

  const truck =
    /(?:大貨車|小貨車|貨車|裝卸貨|卸貨(?:車位|車格|專用|區)|大型車(?:車位|車格|停車位))/.test(
      joined
    ) && !/(?:禁停貨車|貨車禁停|禁止大?貨車|限小型車)/.test(joined);

  return normalizeFacilities({ charging, women, disabled, truck });
}

function getPersistentCacheKey(city: string, filename: TdxStaticFilename): string {
  return `${CACHE_KEY_ORIGIN}/${encodeURIComponent(city)}/${filename}`;
}

async function openPersistentCache(): Promise<Cache | null> {
  if (typeof window === 'undefined' || !('caches' in window)) return null;
  try {
    return await window.caches.open(PERSISTENT_CACHE_NAME);
  } catch {
    return null;
  }
}

async function readFromPersistentCache(
  city: string,
  filename: TdxStaticFilename
): Promise<{
  payload: unknown;
  versionToken: string | null;
  cachedAt: number;
} | null> {
  const cache = await openPersistentCache();
  if (!cache) return null;
  try {
    const resp = await cache.match(getPersistentCacheKey(city, filename));
    if (!resp) return null;
    const rawText = await resp.text();
    const trimmed = rawText.trimStart();
    if (!trimmed || trimmed.startsWith('<')) return null;
    const payload = JSON.parse(rawText) as unknown;
    const versionToken = resp.headers.get('X-Tdx-Version')?.trim() || null;
    const cachedAtNum = Number(resp.headers.get('X-Tdx-Cached-At'));
    const cachedAt = Number.isFinite(cachedAtNum) && cachedAtNum > 0 ? cachedAtNum : 0;
    return { payload, versionToken, cachedAt };
  } catch {
    return null;
  }
}

async function writeToPersistentCache(
  city: string,
  filename: TdxStaticFilename,
  rawText: string,
  versionToken: string | null,
  sourceBase: string
): Promise<void> {
  const cache = await openPersistentCache();
  if (!cache) return;
  try {
    const headers = new Headers({
      'Content-Type': 'application/json; charset=utf-8',
      'X-Tdx-Cached-At': String(Date.now()),
      'X-Tdx-Source-Base': sourceBase,
    });
    if (versionToken) {
      headers.set('X-Tdx-Version', versionToken);
    }
    const resp = new Response(rawText, { status: 200, headers });
    await cache.put(getPersistentCacheKey(city, filename), resp);
  } catch {
    // Ignore Cache Storage quota / private mode errors
  }
}

function extractVersionTokenFromObject(obj: Record<string, unknown>): string | null {
  const primaryKeys = [
    'sha256',
    'sha1',
    'md5',
    'hash',
    'checksum',
    'etag',
    'version',
    'buildId',
    'build_id',
    'revision',
  ];
  for (const key of primaryKeys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
    if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  }

  const timeKeys = [
    'downloadedAt',
    'downloaded_at',
    'updatedAt',
    'updated_at',
    'generatedAt',
    'generated_at',
    'lastModified',
    'last_modified',
    'mtime',
    'mtimeMs',
    'timestamp',
    'date',
  ];
  const parts: string[] = [];
  for (const key of timeKeys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) {
      parts.push(val.trim());
      break;
    }
    if (typeof val === 'number' && Number.isFinite(val)) {
      parts.push(String(val));
      break;
    }
  }
  const sizeVal =
    obj.recordCount ?? obj.record_count ?? obj.size ?? obj.bytes ?? obj.fileSize ?? obj.count ?? obj.records;
  if (typeof sizeVal === 'number' && Number.isFinite(sizeVal)) {
    parts.push(String(sizeVal));
  }
  return parts.length > 0 ? parts.join(':') : null;
}

function extractVersionTokenFromEntry(entry: unknown): {
  exists: boolean;
  versionToken: string | null;
  relativePath?: string;
} {
  if (entry === false || entry === null) {
    return { exists: false, versionToken: null };
  }
  if (typeof entry === 'string' && entry.trim()) {
    return { exists: true, versionToken: entry.trim() };
  }
  if (typeof entry === 'number' && Number.isFinite(entry)) {
    return { exists: true, versionToken: String(entry) };
  }
  if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    const obj = entry as Record<string, unknown>;
    const recordCount = obj.recordCount ?? obj.record_count;
    if (
      obj.exists === false ||
      obj.available === false ||
      obj.ok === false ||
      recordCount === 0
    ) {
      return { exists: false, versionToken: null };
    }
    const rawPath = obj.path ?? obj.file ?? obj.url;
    const relativePath =
      typeof rawPath === 'string' && rawPath.trim() && !/^https?:\/\//i.test(rawPath.trim())
        ? rawPath.trim().replace(/^\/+/, '').replace(/^data\/tdx\//i, '')
        : undefined;
    return {
      exists: true,
      versionToken: extractVersionTokenFromObject(obj),
      relativePath,
    };
  }
  return { exists: true, versionToken: null };
}

function getFilenameAliases(filename: TdxStaticFilename): string[] {
  const stem = filename.replace(/\.json$/i, '');
  if (filename === 'offstreet-carparks.json') {
    return [
      filename,
      stem,
      'offstreetCarParks',
      'offStreetCarParks',
      'offstreetCarparks',
      'offstreet',
      'offStreet',
      'carparks',
      'carParks',
      'CarParks',
    ];
  }
  if (filename === 'onstreet-segments.json') {
    return [
      filename,
      stem,
      'onstreetSegments',
      'onStreetSegments',
      'segments',
      'ParkingSegments',
      'onstreet_segments',
    ];
  }
  if (filename === 'onstreet-spots.json') {
    return [
      filename,
      stem,
      'onstreetSpots',
      'onStreetSpots',
      'spots',
      'ParkingSpots',
      'CurbParkingSpots',
      'onstreet_spots',
    ];
  }
  if (filename === 'ev-stations.json') {
    return [filename, stem, 'evStations', 'stations', 'Stations'];
  }
  if (filename === 'ev-operators.json') {
    return [
      filename,
      'ev-Operator.json',
      stem,
      'ev-Operator',
      'evOperators',
      'operators',
      'Operators',
    ];
  }
  return [
    filename,
    'ev-Connector.json',
    stem,
    'ev-Connector',
    'evConnectors',
    'connectors',
    'Connectors',
  ];
}

function resolveManifestFileInfo(
  manifest: Record<string, unknown> | null,
  manifestEtag: string | null,
  city: string,
  filename: TdxStaticFilename
): ResolvedManifestFileInfo {
  if (!manifest) {
    return { exists: true, versionToken: manifestEtag };
  }

  const globalVersion = extractVersionTokenFromObject(manifest) ?? manifestEtag;
  const aliases = getFilenameAliases(filename);
  const pathCandidates = [
    `${city}/${filename}`,
    `data/tdx/${city}/${filename}`,
    `/${city}/${filename}`,
    `/data/tdx/${city}/${filename}`,
  ];

  // 1. Flat map under manifest.files / manifest.datasets / root
  const mapContainers: unknown[] = [manifest.files, manifest.datasets, manifest];
  for (const container of mapContainers) {
    if (container && typeof container === 'object' && !Array.isArray(container)) {
      const rec = container as Record<string, unknown>;
      for (const pathKey of pathCandidates) {
        if (pathKey in rec) {
          const parsed = extractVersionTokenFromEntry(rec[pathKey]);
          return {
            exists: parsed.exists,
            versionToken: parsed.versionToken ?? globalVersion,
            relativePath: parsed.relativePath,
          };
        }
      }
    }
  }

  // 2. Array under manifest.files / manifest.datasets / manifest.items
  const arrayContainers: unknown[] = [manifest.files, manifest.datasets, manifest.items];
  for (const container of arrayContainers) {
    if (!Array.isArray(container)) continue;
    for (const item of container) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const itemPath = String(obj.path ?? obj.file ?? obj.url ?? '').replace(/\\/g, '/');
      const itemCity = String(obj.city ?? obj.City ?? '').trim();
      const itemFile = String(obj.filename ?? obj.file ?? obj.name ?? obj.type ?? '').trim();
      const matched =
        itemPath.endsWith(`/${city}/${filename}`) ||
        itemPath === `${city}/${filename}` ||
        (itemCity === city && aliases.includes(itemFile));
      if (matched) {
        const parsed = extractVersionTokenFromEntry(obj);
        return {
          exists: parsed.exists,
          versionToken: parsed.versionToken ?? globalVersion,
          relativePath: parsed.relativePath,
        };
      }
    }
  }

  // 3. City-nested or top-level scope map (supports manifest.common and manifest.cities[city])
  const cityContainers: unknown[] =
    city === 'common'
      ? [manifest, manifest.cities, manifest.data, manifest.byCity]
      : [manifest.cities, manifest.data, manifest.byCity, manifest];
  for (const container of cityContainers) {
    if (!container || typeof container !== 'object' || Array.isArray(container)) continue;
    const cityRec = (container as Record<string, unknown>)[city];
    if (!cityRec) continue;

    if (typeof cityRec === 'string' || typeof cityRec === 'number') {
      return { exists: true, versionToken: String(cityRec) };
    }
    if (cityRec && typeof cityRec === 'object' && !Array.isArray(cityRec)) {
      const cityObj = cityRec as Record<string, unknown>;
      const cityVersion = extractVersionTokenFromObject(cityObj) ?? globalVersion;

      const nestedFiles =
        cityObj.files && typeof cityObj.files === 'object' && !Array.isArray(cityObj.files)
          ? (cityObj.files as Record<string, unknown>)
          : null;

      const lowerLookup = (rec: Record<string, unknown> | null, keyList: string[]): unknown => {
        if (!rec) return undefined;
        for (const key of keyList) {
          if (key in rec) return rec[key];
        }
        const lowerSet = new Set(keyList.map((k) => k.toLowerCase()));
        for (const [k, v] of Object.entries(rec)) {
          if (lowerSet.has(k.toLowerCase())) return v;
        }
        return undefined;
      };

      const matchedNested = lowerLookup(nestedFiles, aliases);
      if (matchedNested !== undefined) {
        const parsed = extractVersionTokenFromEntry(matchedNested);
        return {
          exists: parsed.exists,
          versionToken: parsed.versionToken ?? cityVersion,
          relativePath: parsed.relativePath,
        };
      }

      const matchedDirect = lowerLookup(cityObj, aliases);
      if (matchedDirect !== undefined) {
        const parsed = extractVersionTokenFromEntry(matchedDirect);
        return {
          exists: parsed.exists,
          versionToken: parsed.versionToken ?? cityVersion,
          relativePath: parsed.relativePath,
        };
      }

      // If this scope entry enumerates other known dataset keys while omitting the requested dataset,
      // avoid an unnecessary 404 fetch.
      const allKnownAliases = new Set(
        [
          ...getFilenameAliases('offstreet-carparks.json'),
          ...getFilenameAliases('onstreet-segments.json'),
          ...getFilenameAliases('onstreet-spots.json'),
          ...getFilenameAliases('ev-stations.json'),
          ...getFilenameAliases('ev-operators.json'),
          ...getFilenameAliases('ev-connectors.json'),
        ].map((k) => k.toLowerCase())
      );
      const sourceObj = nestedFiles ?? cityObj;
      const hasAnyDatasetKey = Object.keys(sourceObj).some((k) =>
        allKnownAliases.has(k.toLowerCase())
      );
      if (hasAnyDatasetKey) {
        return { exists: false, versionToken: null };
      }

      return { exists: true, versionToken: cityVersion };
    }
  }

  return { exists: true, versionToken: globalVersion };
}

async function fetchRemoteText(
  url: string,
  options: { timeoutMs: number; signal?: AbortSignal; bypassCache?: boolean }
): Promise<{ ok: boolean; status: number; text: string; etag: string | null; lastModified: string | null }> {
  if (isCapacitorNative()) {
    const res = await clientHttpRequest({
      url,
      method: 'GET',
      headers: {
        Accept: 'application/json',
        ...(options.bypassCache ? { 'Cache-Control': 'no-cache' } : {}),
      },
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    });
    return {
      ok: res.ok,
      status: res.status,
      text: res.text,
      etag: res.headers.etag ?? null,
      lastModified: res.headers['last-modified'] ?? null,
    };
  }

  const controller = new AbortController();
  const timeoutId =
    typeof window !== 'undefined'
      ? window.setTimeout(() => controller.abort(), options.timeoutMs)
      : null;
  const onParentAbort = () => controller.abort();
  options.signal?.addEventListener('abort', onParentAbort, { once: true });

  try {
    const resp = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: options.bypassCache ? 'no-cache' : 'default',
      signal: controller.signal,
    });
    const text = await resp.text();
    return {
      ok: resp.ok,
      status: resp.status,
      text,
      etag: resp.headers.get('etag'),
      lastModified: resp.headers.get('last-modified'),
    };
  } finally {
    if (timeoutId !== null && typeof window !== 'undefined') {
      window.clearTimeout(timeoutId);
    }
    options.signal?.removeEventListener('abort', onParentAbort);
  }
}

async function fetchManifestForBase(
  baseUrl: string,
  forceRefresh = false,
  signal?: AbortSignal
): Promise<ManifestCacheEntry> {
  const existing = manifestCacheByBase.get(baseUrl);
  if (!forceRefresh && existing) {
    const ttl = existing.ok ? MANIFEST_CHECK_TTL_MS : MANIFEST_FAILURE_TTL_MS;
    if (Date.now() - existing.fetchedAt < ttl) {
      return existing;
    }
  }

  const inflight = manifestInFlightByBase.get(baseUrl);
  if (inflight) return inflight;

  const promise = (async (): Promise<ManifestCacheEntry> => {
    const manifestUrl = `${baseUrl}/manifest.json`;
    try {
      const res = await fetchRemoteText(manifestUrl, {
        timeoutMs: MANIFEST_TIMEOUT_MS,
        signal,
        bypassCache: true,
      });
      if (!res.ok) {
        const entry: ManifestCacheEntry = {
          manifest: null,
          etag: null,
          fetchedAt: Date.now(),
          ok: false,
        };
        manifestCacheByBase.set(baseUrl, entry);
        return entry;
      }
      const trimmed = res.text.trimStart();
      if (!trimmed || trimmed.startsWith('<')) {
        const entry: ManifestCacheEntry = {
          manifest: null,
          etag: null,
          fetchedAt: Date.now(),
          ok: false,
        };
        manifestCacheByBase.set(baseUrl, entry);
        return entry;
      }
      const parsed = JSON.parse(res.text) as unknown;
      const manifestObj =
        parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null;
      const etag = res.etag || res.lastModified || null;
      const entry: ManifestCacheEntry = {
        manifest: manifestObj,
        etag,
        fetchedAt: Date.now(),
        ok: Boolean(manifestObj),
      };
      manifestCacheByBase.set(baseUrl, entry);
      return entry;
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError' && signal?.aborted) {
        throw err;
      }
      const fallback: ManifestCacheEntry = existing
        ? { ...existing, fetchedAt: Date.now(), ok: false }
        : {
            manifest: null,
            etag: null,
            fetchedAt: Date.now(),
            ok: false,
          };
      manifestCacheByBase.set(baseUrl, fallback);
      return fallback;
    }
  })();

  manifestInFlightByBase.set(baseUrl, promise);
  try {
    return await promise;
  } finally {
    manifestInFlightByBase.delete(baseUrl);
  }
}

export function prefetchTdxStaticManifest(): void {
  const bases = getTdxStaticBaseUrls();
  if (bases.length === 0) return;
  void fetchManifestForBase(bases[0], false).catch(() => {
    // Non-blocking startup warm-up
  });
}

async function fetchRemoteTdxStaticJson(
  city: string,
  filename: TdxStaticFilename,
  options?: { signal?: AbortSignal; forceManifestRefresh?: boolean }
): Promise<{
  payload: unknown;
  rawText: string;
  versionToken: string | null;
  sourceBase: string;
} | null> {
  if (!/^[A-Za-z]+$/.test(city)) return null;
  const bases = getTdxStaticBaseUrls();
  if (bases.length === 0) return null;

  for (const baseUrl of bases) {
    const manifestEntry = await fetchManifestForBase(
      baseUrl,
      Boolean(options?.forceManifestRefresh),
      options?.signal
    );
    const fileInfo = resolveManifestFileInfo(
      manifestEntry.manifest,
      manifestEntry.etag,
      city,
      filename
    );
    if (!fileInfo.exists) {
      continue;
    }

    const candidateRelPaths: string[] = [];
    if (fileInfo.relativePath) {
      candidateRelPaths.push(fileInfo.relativePath);
    } else {
      if (city === 'common' && filename === 'ev-operators.json') {
        candidateRelPaths.push('common/ev-Operator.json', 'common/ev-operators.json');
      } else if (city === 'common' && filename === 'ev-connectors.json') {
        candidateRelPaths.push('common/ev-Connector.json', 'common/ev-connectors.json');
      } else {
        candidateRelPaths.push(`${encodeURIComponent(city)}/${filename}`);
      }
    }
    const versionQuery = fileInfo.versionToken
      ? `?v=${encodeURIComponent(fileInfo.versionToken)}`
      : '';

    for (const relPath of candidateRelPaths) {
      const url = `${baseUrl}/${relPath}${versionQuery}`;

      try {
        const res = await fetchRemoteText(url, {
          timeoutMs: STATIC_JSON_TIMEOUT_MS,
          signal: options?.signal,
          bypassCache: Boolean(options?.forceManifestRefresh),
        });
        if (!res.ok) continue;
        const trimmed = res.text.trimStart();
        if (!trimmed || trimmed.startsWith('<')) continue;
        const payload = JSON.parse(res.text) as unknown;
        const effectiveVersion = fileInfo.versionToken ?? res.etag ?? res.lastModified ?? null;
        return {
          payload,
          rawText: res.text,
          versionToken: effectiveVersion,
          sourceBase: baseUrl,
        };
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError' && options?.signal?.aborted) {
          throw err;
        }
        // Try next path or base URL
      }
    }
  }

  return null;
}

function parseOffStreetPayload(city: string, payload: unknown): ClientTdxStaticCarPark[] {
  const rows = unwrapArray(payload, ['CarParks', 'carParks', 'carparks', 'items', 'data']);
  const parsed: ClientTdxStaticCarPark[] = [];
  const seenIds = new Set<string>();

  for (const row of rows) {
    const id = String(row.CarParkID ?? row.id ?? '').trim();
    const name = readLocalizedText(row.CarParkName ?? row.name);
    const coords = extractCoords(row);
    if (!id || !name || !coords || seenIds.has(id)) continue;
    seenIds.add(id);

    const totalRaw = Number(row.NumberOfSpaces ?? row.TotalSpaces ?? row.totalSpaces);
    const totalSpaces = Number.isFinite(totalRaw) && totalRaw > 0 ? totalRaw : null;
    const address = readLocalizedText(row.Address ?? row.address) || `${city} 路外停車場`;
    const fareDescription =
      readLocalizedText(row.FareDescription ?? row.fareDescription) || '依現場公告費率計費';
    const description = readLocalizedText(row.Description ?? row.description);
    const explicitFac =
      row.facilities && typeof row.facilities === 'object'
        ? normalizeFacilities(row.facilities as ParkingSpotFacilities)
        : undefined;

    parsed.push({
      id,
      name,
      address,
      lat: coords.lat,
      lng: coords.lng,
      totalSpaces,
      fareDescription,
      facilities: explicitFac ?? detectFacilitiesFromTexts(name, description, fareDescription),
    });
  }

  return parsed;
}

function parseOnStreetSegmentsPayload(payload: unknown): ClientTdxStaticSegment[] {
  const rows = unwrapArray(payload, [
    'ParkingSegments',
    'CurbParkingSegments',
    'segments',
    'items',
    'data',
  ]);
  const parsed: ClientTdxStaticSegment[] = [];
  const seenIds = new Set<string>();

  for (const row of rows) {
    const id = String(row.ParkingSegmentID ?? row.RoadID ?? row.id ?? '').trim();
    const name =
      readLocalizedText(row.ParkingSegmentName ?? row.RoadName ?? row.name) || '路邊停車路段';
    const coords = extractCoords(row);
    if (!id || !coords || seenIds.has(id)) continue;
    seenIds.add(id);

    const rawPaths = Array.isArray(row.paths)
      ? (row.paths as Array<Array<{ lat: number; lng: number }>>)
      : parseWktPaths(row.Geometry ?? row.WKT ?? row.SegmentGeometry).paths;
    const totalRaw = Number(row.TotalSpaces ?? row.NumberOfSpaces ?? row.totalSpaces);
    const totalSpaces = Number.isFinite(totalRaw) && totalRaw > 0 ? totalRaw : null;
    const address = readLocalizedText(row.RoadName ?? row.Address ?? row.address) || name;
    const fareDescription =
      readLocalizedText(row.FareDescription ?? row.fareDescription) || '依路段公告費率收費';

    parsed.push({
      id,
      name,
      address,
      lat: coords.lat,
      lng: coords.lng,
      paths: rawPaths,
      totalSpaces,
      fareDescription,
    });
  }

  return parsed;
}

function parseOnStreetSpotsPayload(payload: unknown): ClientTdxStaticSpot[] {
  const rows = unwrapArray(payload, [
    'CurbParkingSpots',
    'ParkingSpots',
    'Spots',
    'spots',
    'items',
    'data',
  ]);
  const byId = new Map<string, ClientTdxStaticSpot>();

  for (const row of rows) {
    const id = String(row.ParkingSpotID ?? row.SpotID ?? row.id ?? '').trim();
    const segmentId = String(row.ParkingSegmentID ?? row.segmentId ?? '').trim();
    const coords = extractCoords(row);
    if (!id || !coords) continue;

    let polygon: Array<{ lat: number; lng: number }> | undefined;
    if (Array.isArray(row.polygon) && row.polygon.length >= 3) {
      polygon = row.polygon as Array<{ lat: number; lng: number }>;
    } else {
      const wktInfo = parseWktPaths(row.Geometry ?? row.WKT ?? row.SpotGeometry);
      if (wktInfo.isPolygon && wktInfo.paths[0] && wktInfo.paths[0].length >= 3) {
        polygon = wktInfo.paths[0];
      }
    }

    const existingSpot = byId.get(id);
    if (!existingSpot || (!existingSpot.polygon && polygon)) {
      byId.set(id, {
        id,
        segmentId,
        lat: coords.lat,
        lng: coords.lng,
        polygon,
      });
    }
  }

  return Array.from(byId.values());
}

function scheduleBackgroundRevalidate<T>(params: {
  city: string;
  filename: TdxStaticFilename;
  currentVersionToken: string | null;
  currentCachedAt: number;
  cacheMap: Map<string, MemoryCacheEntry<T>>;
  parser: (payload: unknown) => T[];
}): void {
  const { city, filename, currentVersionToken, currentCachedAt, cacheMap, parser } = params;
  const key = `${city}:${filename}`;
  const now = Date.now();
  const lastCheck = lastRevalidatedAt.get(key) ?? 0;
  if (revalidatingKeys.has(key) || now - lastCheck < REVALIDATE_INTERVAL_MS) {
    return;
  }

  const bases = getTdxStaticBaseUrls();
  if (bases.length === 0) return;

  revalidatingKeys.add(key);
  lastRevalidatedAt.set(key, now);

  void (async () => {
    try {
      const primaryBase = bases[0];
      const manifestEntry = await fetchManifestForBase(primaryBase, false);
      const fileInfo = resolveManifestFileInfo(
        manifestEntry.manifest,
        manifestEntry.etag,
        city,
        filename
      );

      if (!fileInfo.exists) {
        return;
      }

      const remoteVersion = fileInfo.versionToken;
      const versionChanged = Boolean(remoteVersion && remoteVersion !== currentVersionToken);
      const staleWithoutManifest =
        !remoteVersion && currentCachedAt > 0 && now - currentCachedAt > FALLBACK_STALE_MAX_AGE_MS;

      if (!versionChanged && !staleWithoutManifest) {
        return;
      }

      const fetched = await fetchRemoteTdxStaticJson(city, filename);
      if (!fetched) return;

      const parsed = parser(fetched.payload);
      if (parsed.length === 0) return;

      await writeToPersistentCache(
        city,
        filename,
        fetched.rawText,
        fetched.versionToken,
        fetched.sourceBase
      );
      cacheMap.set(city, {
        data: parsed,
        versionToken: fetched.versionToken,
        cachedAt: Date.now(),
      });
    } catch {
      // Background update errors are silent; cached data remains active
    } finally {
      revalidatingKeys.delete(key);
    }
  })();
}

async function loadStaticDataset<T>(params: {
  city: string;
  filename: TdxStaticFilename;
  cacheMap: Map<string, MemoryCacheEntry<T>>;
  inFlightMap: Map<string, Promise<T[] | null>>;
  parser: (payload: unknown) => T[];
  signal?: AbortSignal;
}): Promise<T[] | null> {
  const { city, filename, cacheMap, inFlightMap, parser, signal } = params;
  if (!/^[A-Za-z]+$/.test(city)) return null;

  const mem = cacheMap.get(city);
  if (mem) {
    if (mem.data !== null) {
      scheduleBackgroundRevalidate({
        city,
        filename,
        currentVersionToken: mem.versionToken,
        currentCachedAt: mem.cachedAt,
        cacheMap,
        parser,
      });
      return mem.data;
    }
    if (mem.negativeUntil && mem.negativeUntil > Date.now()) {
      return null;
    }
  }

  const existing = inFlightMap.get(city);
  if (existing) return existing;

  const promise = (async (): Promise<T[] | null> => {
    // 1. Local persistent Cache Storage (instant, offline-ready)
    const cached = await readFromPersistentCache(city, filename);
    if (cached) {
      const parsedCached = parser(cached.payload);
      if (parsedCached.length > 0) {
        cacheMap.set(city, {
          data: parsedCached,
          versionToken: cached.versionToken,
          cachedAt: cached.cachedAt,
        });
        scheduleBackgroundRevalidate({
          city,
          filename,
          currentVersionToken: cached.versionToken,
          currentCachedAt: cached.cachedAt,
          cacheMap,
          parser,
        });
        return parsedCached;
      }
    }

    // 2. Remote GitHub Pages / static host primary (with manifest.json version check)
    const fetched = await fetchRemoteTdxStaticJson(city, filename, { signal });
    if (fetched) {
      const parsed = parser(fetched.payload);
      if (parsed.length > 0) {
        void writeToPersistentCache(
          city,
          filename,
          fetched.rawText,
          fetched.versionToken,
          fetched.sourceBase
        );
        cacheMap.set(city, {
          data: parsed,
          versionToken: fetched.versionToken,
          cachedAt: Date.now(),
        });
        lastRevalidatedAt.set(`${city}:${filename}`, Date.now());
        return parsed;
      }
    }

    // 3. Miss -> short negative cache so callers immediately fall back to backend TDX API
    cacheMap.set(city, {
      data: null,
      versionToken: null,
      cachedAt: Date.now(),
      negativeUntil: Date.now() + NEGATIVE_CACHE_TTL_MS,
    });
    return null;
  })();

  inFlightMap.set(city, promise);
  try {
    return await promise;
  } finally {
    inFlightMap.delete(city);
  }
}

export async function loadClientTdxOffStreetCarParks(
  city: string,
  signal?: AbortSignal
): Promise<ClientTdxStaticCarPark[] | null> {
  return loadStaticDataset({
    city,
    filename: 'offstreet-carparks.json',
    cacheMap: offStreetCache,
    inFlightMap: offStreetInFlight,
    parser: (payload) => parseOffStreetPayload(city, payload),
    signal,
  });
}

export async function loadClientTdxOnStreetSegments(
  city: string,
  signal?: AbortSignal
): Promise<ClientTdxStaticSegment[] | null> {
  return loadStaticDataset({
    city,
    filename: 'onstreet-segments.json',
    cacheMap: onStreetSegmentsCache,
    inFlightMap: onStreetSegmentsInFlight,
    parser: parseOnStreetSegmentsPayload,
    signal,
  });
}

export async function loadClientTdxOnStreetSpots(
  city: string,
  signal?: AbortSignal
): Promise<ClientTdxStaticSpot[] | null> {
  return loadStaticDataset({
    city,
    filename: 'onstreet-spots.json',
    cacheMap: onStreetSpotsCache,
    inFlightMap: onStreetSpotsInFlight,
    parser: parseOnStreetSpotsPayload,
    signal,
  });
}

export async function tryBuildClientStaticTdxNearestResponse(params: {
  lat: number;
  lng: number;
  city: string;
  filter: ParkingFilterType;
}): Promise<NearestParkingResponse | null> {
  const { lat, lng, city, filter } = params;
  const wantOffStreet = filter === 'all' || filter === 'offstreet';
  const wantOnStreet = filter === 'all' || filter === 'onstreet';

  const [offParks, onSegments] = await Promise.all([
    wantOffStreet ? loadClientTdxOffStreetCarParks(city) : Promise.resolve(null),
    wantOnStreet ? loadClientTdxOnStreetSegments(city) : Promise.resolve(null),
  ]);

  const offList = offParks ?? [];
  const onList = onSegments ?? [];
  if (offList.length === 0 && onList.length === 0) {
    return null;
  }

  const items: ParkingSpotItem[] = [];
  for (const cp of offList) {
    items.push({
      id: `tdx-static-off-${cp.id}`,
      name: cp.name,
      type: 'offstreet',
      address: cp.address,
      lat: cp.lat,
      lng: cp.lng,
      distanceMeters: haversineMeters(lat, lng, cp.lat, cp.lng),
      availableSpaces: 0,
      totalSpaces: cp.totalSpaces,
      fareDescription: cp.fareDescription,
      serviceStatus: '靜態資料(依現場為主)',
      updatedAt: null,
      isStatic: true,
      facilities: cp.facilities,
    });
  }

  for (const seg of onList) {
    items.push({
      id: `tdx-static-on-${seg.id}`,
      name: seg.name,
      type: 'onstreet',
      address: seg.address,
      lat: seg.lat,
      lng: seg.lng,
      distanceMeters: haversineMeters(lat, lng, seg.lat, seg.lng),
      availableSpaces: 0,
      totalSpaces: seg.totalSpaces,
      fareDescription: seg.fareDescription,
      serviceStatus: '靜態資料(依現場為主)',
      updatedAt: null,
      isStatic: true,
    });
  }

  items.sort((a, b) => a.distanceMeters - b.distanceMeters);

  return {
    spots: items.slice(0, 5),
    meta: {
      city,
      filter,
      totalOffStreetWithData: offList.length,
      totalOnStreetWithData: onList.length,
      onStreetAvailableInCity: onList.length > 0,
      dataSource: 'tdx',
      dataMode: 'static',
      fetchedAt: new Date().toISOString(),
    },
  };
}

export async function tryBuildClientStaticTdxOnStreetViewport(params: {
  city: string;
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
  signal?: AbortSignal;
}): Promise<OnStreetViewportResponse | null> {
  const { city, minLat, maxLat, minLng, maxLng, signal } = params;
  const [segmentsRaw, spotsRaw] = await Promise.all([
    loadClientTdxOnStreetSegments(city, signal),
    loadClientTdxOnStreetSpots(city, signal),
  ]);

  const segmentsList = segmentsRaw ?? [];
  const spotsList = spotsRaw ?? [];
  if (segmentsList.length === 0 && spotsList.length === 0) {
    return null;
  }

  const segById = new Map<string, ClientTdxStaticSegment>();
  for (const seg of segmentsList) {
    segById.set(seg.id, seg);
  }

  const visibleSegments: OnStreetSegmentGeometryItem[] = [];
  for (const seg of segmentsList) {
    const inBox =
      (seg.lat >= minLat && seg.lat <= maxLat && seg.lng >= minLng && seg.lng <= maxLng) ||
      seg.paths.some((ring) =>
        ring.some(
          (pt) => pt.lat >= minLat && pt.lat <= maxLat && pt.lng >= minLng && pt.lng <= maxLng
        )
      );
    if (!inBox) continue;
    visibleSegments.push({
      id: seg.id,
      name: seg.name,
      paths: seg.paths.length > 0 ? seg.paths : [[{ lat: seg.lat, lng: seg.lng }]],
      availableSpaces: null,
      totalSpaces: seg.totalSpaces,
      fareDescription: seg.fareDescription,
    });
    if (visibleSegments.length >= 80) break;
  }

  const centerLat = (minLat + maxLat) / 2;
  const centerLng = (minLng + maxLng) / 2;
  const candidates = spotsList
    .filter(
      (spot) =>
        spot.lat >= minLat && spot.lat <= maxLat && spot.lng >= minLng && spot.lng <= maxLng
    )
    .map((spot) => ({
      spot,
      dist: haversineMeters(centerLat, centerLng, spot.lat, spot.lng),
    }))
    .sort((a, b) => a.dist - b.dist);

  const visibleStalls: OnStreetStallItem[] = candidates.slice(0, 250).map(({ spot }) => {
    const seg = segById.get(spot.segmentId);
    return {
      id: `tdx-static-${spot.id}`,
      stallCode: spot.id,
      segmentId: spot.segmentId || seg?.name || `${city}-onstreet`,
      segmentName: seg?.name ?? `路邊停車格 ${spot.id}`,
      lat: spot.lat,
      lng: spot.lng,
      polygon: spot.polygon,
      status: 'unknown',
      statusLabel: '靜態車格（TDX 靜態資料）',
      rawSpotStatus: null,
      fareDescription: seg?.fareDescription ?? '依路段公告費率計費',
      updatedAt: null,
    };
  });

  return {
    segments: visibleSegments,
    stalls: visibleStalls,
    meta: {
      city,
      hasSpotCoordinates: spotsList.length > 0,
      dataSource: 'tdx',
      isStatic: true,
      fetchedAt: new Date().toISOString(),
    },
  };
}

function stripHtmlAndWhitespace(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/?(?:div|p|li|tr|td|span|b|strong|em|u)[^>]*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > 0 ? cleaned : null;
}

function formatTdxEvAddress(location: unknown, fallbackName: string): string {
  if (!location || typeof location !== 'object') return fallbackName;
  const loc = location as Record<string, unknown>;

  const addr = loc.Address;
  if (addr && typeof addr === 'object') {
    const a = addr as Record<string, unknown>;
    const city = typeof a.City === 'string' ? a.City.trim() : '';
    const town = typeof a.Town === 'string' ? a.Town.trim() : '';
    const road = typeof a.Road === 'string' ? a.Road.trim() : '';
    const laneRaw = typeof a.Lane === 'string' ? a.Lane.trim() : '';
    const alleyRaw = typeof a.Alley === 'string' ? a.Alley.trim() : '';
    const noRaw = typeof a.No === 'string' ? a.No.trim() : '';
    const lane = laneRaw ? (laneRaw.endsWith('巷') || road.includes(laneRaw) ? laneRaw : `${laneRaw}巷`) : '';
    const alley = alleyRaw ? (alleyRaw.endsWith('弄') ? alleyRaw : `${alleyRaw}弄`) : '';
    const no = noRaw ? (/[號樓F]/i.test(noRaw) ? noRaw : `${noRaw}號`) : '';
    const joined = `${city}${town}${road}${lane}${alley}${no}`.trim();
    if (joined) return joined;
  } else if (typeof addr === 'string' && addr.trim()) {
    return addr.trim();
  }

  for (const field of ['Place', 'CityRoad', 'Freeway']) {
    const sub = loc[field];
    if (typeof sub === 'string' && sub.trim()) return sub.trim();
    if (sub && typeof sub === 'object') {
      const s = sub as Record<string, unknown>;
      const parts = [
        readLocalizedText(s.FreewayName ?? s.RoadName ?? s.PlaceName ?? s.Name),
        readLocalizedText(s.ServiceAreaName ?? s.Section ?? s.Direction),
        typeof s.Address === 'string' ? s.Address.trim() : '',
      ].filter(Boolean);
      if (parts.length > 0) return parts.join(' ');
    }
  }

  return fallbackName;
}

function cleanEvOperatorDisplayName(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed) return '';
  const shortened = trimmed.replace(/(?:股份)?有限公司$/, '').trim();
  return shortened.length >= 2 ? shortened : trimmed;
}

function parsePowerRatingKw(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 1000 ? Math.round((raw / 1000) * 10) / 10 : Math.round(raw * 10) / 10;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/([\d.]+)\s*(kw|w)?/i);
  if (!match) return null;
  const num = Number(match[1]);
  if (!Number.isFinite(num) || num <= 0) return null;
  const unit = (match[2] ?? '').toLowerCase();
  if (unit === 'w' && num >= 500) {
    return Math.round((num / 1000) * 10) / 10;
  }
  return Math.round(num * 10) / 10;
}

function mapTdxEvConnectorMeta(typeCode: number, powerCode: number): {
  connectorType: string;
  label: string;
  currentType: string | null;
} {
  const currentType = powerCode === 2 ? 'DC' : powerCode === 1 ? 'AC' : null;
  switch (typeCode) {
    case 1:
      return { connectorType: 'CCS1', label: 'CCS1', currentType: currentType ?? 'DC' };
    case 2:
      return { connectorType: 'CCS2', label: 'CCS2', currentType: currentType ?? 'DC' };
    case 3:
      return { connectorType: 'CHAdeMO', label: 'CHAdeMO', currentType: currentType ?? 'DC' };
    case 4:
      return { connectorType: 'Tesla_TPC', label: 'TPC', currentType };
    case 5:
      return { connectorType: 'J1772_Type1', label: 'J1772', currentType: currentType ?? 'AC' };
    case 6:
      return { connectorType: 'Mennekes_Type2', label: 'Type 2', currentType: currentType ?? 'AC' };
    default:
      return {
        connectorType: `EV_${typeCode}`,
        label: currentType === 'DC' ? 'DC 快充' : currentType === 'AC' ? 'AC 慢充' : 'EV',
        currentType,
      };
  }
}

function parseEvStationsPayload(payload: unknown): ClientTdxStaticEvStation[] {
  const rows = unwrapArray(payload, ['Stations', 'stations', 'items', 'data']);
  const parsed: ClientTdxStaticEvStation[] = [];
  const seenIds = new Set<string>();

  for (const row of rows) {
    const id = String(row.StationID ?? row.id ?? '').trim();
    const name = readLocalizedText(row.StationName ?? row.name);
    const coords = extractCoords(row);
    if (!id || !name || !coords || seenIds.has(id)) continue;
    seenIds.add(id);

    const operatorId = String(row.OperatorID ?? row.operatorId ?? '').trim();
    const rawConnectors = Array.isArray(row.Connectors) ? row.Connectors : [];
    const connectors: ClientTdxStaticEvRawConnector[] = [];
    for (const item of rawConnectors) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const typeCode = Number(obj.Type ?? obj.typeCode);
      const powerCode = Number(obj.Power ?? obj.powerCode);
      const quantity = Number(obj.Quantity ?? obj.quantity ?? 1);
      if (Number.isFinite(typeCode)) {
        connectors.push({
          typeCode,
          powerCode: Number.isFinite(powerCode) ? powerCode : 0,
          quantity: Number.isFinite(quantity) && quantity > 0 ? Math.round(quantity) : 1,
        });
      }
    }

    const spacesRaw = Number(row.Spaces ?? row.ChargingPoints);
    const totalSpaces = Number.isFinite(spacesRaw) && spacesRaw > 0 ? Math.round(spacesRaw) : null;

    parsed.push({
      id,
      name,
      operatorId,
      address: formatTdxEvAddress(row.Location ?? row.Address, name),
      lat: coords.lat,
      lng: coords.lng,
      connectors,
      chargingRate: stripHtmlAndWhitespace(row.ChargingRate),
      parkingRate: stripHtmlAndWhitespace(row.ParkingRate),
      serviceTime: stripHtmlAndWhitespace(row.ServiceTime),
      floors: stripHtmlAndWhitespace(row.Floors),
      totalSpaces,
    });
  }

  return parsed;
}

function parseEvOperatorsPayload(payload: unknown): ClientTdxStaticEvOperator[] {
  const rows = unwrapArray(payload, ['Operators', 'operators', 'items', 'data']);
  const byId = new Map<string, ClientTdxStaticEvOperator>();

  for (const row of rows) {
    const id = String(row.OperatorID ?? row.id ?? '').trim();
    const rawName = readLocalizedText(row.OperatorName ?? row.name);
    const name = cleanEvOperatorDisplayName(rawName);
    if (!id || !name) continue;
    if (!byId.has(id)) {
      byId.set(id, { id, name });
    }
  }

  return Array.from(byId.values());
}

function parseEvConnectorsPayload(payload: unknown): ClientTdxStaticEvConnectorDetail[] {
  const rows = unwrapArray(payload, ['Connectors', 'connectors', 'items', 'data']);
  const parsed: ClientTdxStaticEvConnectorDetail[] = [];

  for (const row of rows) {
    const stationId = String(row.StationID ?? row.stationId ?? '').trim();
    const typeCode = Number(row.Type ?? row.typeCode);
    const powerCode = Number(row.Power ?? row.powerCode);
    if (!stationId || !Number.isFinite(typeCode)) continue;

    parsed.push({
      stationId,
      typeCode,
      powerCode: Number.isFinite(powerCode) ? powerCode : 0,
      powerKw: parsePowerRatingKw(row.PowerRating ?? row.powerKw),
    });
  }

  return parsed;
}

export async function loadClientTdxEvStations(
  scope: string,
  signal?: AbortSignal
): Promise<ClientTdxStaticEvStation[] | null> {
  return loadStaticDataset({
    city: scope,
    filename: 'ev-stations.json',
    cacheMap: evStationsCache,
    inFlightMap: evStationsInFlight,
    parser: parseEvStationsPayload,
    signal,
  });
}

export async function loadClientTdxEvOperators(
  scope: string,
  signal?: AbortSignal
): Promise<ClientTdxStaticEvOperator[] | null> {
  return loadStaticDataset({
    city: scope,
    filename: 'ev-operators.json',
    cacheMap: evOperatorsCache,
    inFlightMap: evOperatorsInFlight,
    parser: parseEvOperatorsPayload,
    signal,
  });
}

export async function loadClientTdxEvConnectors(
  scope: string,
  signal?: AbortSignal
): Promise<ClientTdxStaticEvConnectorDetail[] | null> {
  return loadStaticDataset({
    city: scope,
    filename: 'ev-connectors.json',
    cacheMap: evConnectorsCache,
    inFlightMap: evConnectorsInFlight,
    parser: parseEvConnectorsPayload,
    signal,
  });
}

function resolveCandidateEvCityScopes(
  lat: number,
  lng: number,
  radiusMeters: number,
  cityCode?: string
): string[] {
  const scopes = new Set<string>();
  const addCity = (code?: string | null) => {
    if (code && /^[A-Za-z]+$/.test(code) && code !== 'common') {
      scopes.add(code);
    }
  };

  addCity(cityCode);

  const dLat = radiusMeters / 111_000;
  const cosLat = Math.max(0.2, Math.cos((lat * Math.PI) / 180));
  const dLng = radiusMeters / (111_000 * cosLat);
  const samplePoints: Array<[number, number]> = [
    [lat, lng],
    [lat + dLat, lng],
    [lat - dLat, lng],
    [lat, lng + dLng],
    [lat, lng - dLng],
  ];

  for (const [sLat, sLng] of samplePoints) {
    const inferred = inferNearestTaiwanCity(sLat, sLng);
    addCity(inferred?.code);
  }

  scopes.add('common');
  return Array.from(scopes);
}

function buildStationConnectorSummaries(
  station: ClientTdxStaticEvStation,
  detailedConnectors?: ClientTdxStaticEvConnectorDetail[]
): EvConnectorSummary[] {
  const grouped = new Map<string, EvConnectorSummary>();

  if (detailedConnectors && detailedConnectors.length > 0) {
    for (const det of detailedConnectors) {
      const meta = mapTdxEvConnectorMeta(det.typeCode, det.powerCode);
      const key = `${meta.connectorType}:${meta.currentType ?? ''}:${det.powerKw ?? 'na'}`;
      const existing = grouped.get(key);
      if (existing) {
        existing.quantity = (existing.quantity ?? 1) + 1;
      } else {
        grouped.set(key, {
          connectorType: meta.connectorType,
          label: meta.label,
          ratedPowerKW: det.powerKw,
          currentType: meta.currentType,
          quantity: 1,
        });
      }
    }
  } else {
    for (const raw of station.connectors) {
      const meta = mapTdxEvConnectorMeta(raw.typeCode, raw.powerCode);
      const key = `${meta.connectorType}:${meta.currentType ?? ''}`;
      const existing = grouped.get(key);
      if (existing) {
        existing.quantity = (existing.quantity ?? 0) + raw.quantity;
      } else {
        grouped.set(key, {
          connectorType: meta.connectorType,
          label: meta.label,
          ratedPowerKW: null,
          currentType: meta.currentType,
          quantity: raw.quantity,
        });
      }
    }
  }

  return Array.from(grouped.values()).sort((a, b) => {
    const dcScoreA = a.currentType === 'DC' ? 1 : 0;
    const dcScoreB = b.currentType === 'DC' ? 1 : 0;
    if (dcScoreA !== dcScoreB) return dcScoreB - dcScoreA;
    const kwDiff = (b.ratedPowerKW ?? 0) - (a.ratedPowerKW ?? 0);
    if (kwDiff !== 0) return kwDiff;
    return (b.quantity ?? 0) - (a.quantity ?? 0);
  });
}

export async function tryBuildClientStaticTdxEvStationsResponse(params: {
  lat: number;
  lng: number;
  cityCode?: string;
  radiusMeters?: number;
  limit?: number;
  signal?: AbortSignal;
}): Promise<EvChargingStationsResponse | null> {
  const { lat, lng, cityCode, radiusMeters = 5000, limit = 12, signal } = params;
  const scopes = resolveCandidateEvCityScopes(lat, lng, radiusMeters, cityCode);
  if (scopes.length === 0) return null;

  const scopeBundles = await Promise.all(
    scopes.map(async (scope) => {
      const [stations, operators, connectors] = await Promise.all([
        loadClientTdxEvStations(scope, signal),
        loadClientTdxEvOperators(scope, signal),
        loadClientTdxEvConnectors(scope, signal),
      ]);
      return { scope, stations, operators, connectors };
    })
  );

  const loadedAnyStations = scopeBundles.some((b) => Array.isArray(b.stations) && b.stations.length > 0);
  if (!loadedAnyStations) {
    return null;
  }

  const globalOperatorMap = new Map<string, string>();
  const scopeOperatorMaps = new Map<string, Map<string, string>>();
  const connectorsByStationId = new Map<string, ClientTdxStaticEvConnectorDetail[]>();

  for (const bundle of scopeBundles) {
    const scopeMap = new Map<string, string>();
    for (const op of bundle.operators ?? []) {
      scopeMap.set(op.id, op.name);
      if (!globalOperatorMap.has(op.id)) {
        globalOperatorMap.set(op.id, op.name);
      }
    }
    scopeOperatorMaps.set(bundle.scope, scopeMap);

    for (const conn of bundle.connectors ?? []) {
      const list = connectorsByStationId.get(conn.stationId);
      if (list) {
        list.push(conn);
      } else {
        connectorsByStationId.set(conn.stationId, [conn]);
      }
    }
  }

  const seenStationIds = new Set<string>();
  const seenNameCoordKeys = new Set<string>();
  const matches: EvChargingStationItem[] = [];

  for (const bundle of scopeBundles) {
    const scopeOps = scopeOperatorMaps.get(bundle.scope);
    for (const st of bundle.stations ?? []) {
      const distanceMeters = haversineMeters(lat, lng, st.lat, st.lng);
      if (distanceMeters > radiusMeters) continue;

      if (seenStationIds.has(st.id)) continue;
      const nameCoordKey = `${st.name.replace(/\s+/g, '')}:${st.lat.toFixed(4)},${st.lng.toFixed(4)}`;
      if (seenNameCoordKeys.has(nameCoordKey)) continue;
      seenStationIds.add(st.id);
      seenNameCoordKeys.add(nameCoordKey);

      const brandName =
        scopeOps?.get(st.operatorId) ?? globalOperatorMap.get(st.operatorId) ?? null;
      const connectors = buildStationConnectorSummaries(st, connectorsByStationId.get(st.id));

      matches.push({
        id: `tdx-ev-${st.id}`,
        name: st.name,
        brandName,
        address: st.address,
        lat: st.lat,
        lng: st.lng,
        distanceMeters,
        chargingAvailabilityId: st.id,
        connectors,
        chargingRate: st.chargingRate,
        parkingRate: st.parkingRate,
        serviceTime: st.serviceTime,
        floors: st.floors,
        totalSpaces: st.totalSpaces,
      });
    }
  }

  matches.sort((a, b) => a.distanceMeters - b.distanceMeters);

  return {
    stations: matches.slice(0, limit),
    meta: {
      source: 'tdx-static',
      attribution: '交通部 TDX 充電樁靜態資料',
      cached: true,
      fetchedAt: new Date().toISOString(),
      radiusMeters,
    },
  };
}

