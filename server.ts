import 'dotenv/config';
import express from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ALLOWED_CITIES = new Set([
  'Taipei',
  'NewTaipei',
  'Taoyuan',
  'Taichung',
  'Tainan',
  'Kaohsiung',
  'Keelung',
  'Hsinchu',
  'HsinchuCounty',
  'MiaoliCounty',
  'ChanghuaCounty',
  'NantouCounty',
  'YunlinCounty',
  'ChiayiCounty',
  'Chiayi',
  'PingtungCounty',
  'YilanCounty',
  'HualienCounty',
  'TaitungCounty',
  'KinmenCounty',
  'PenghuCounty',
  'LienchiangCounty',
]);

const ALLOWED_FILTERS = new Set(['all', 'offstreet', 'onstreet']);

const TDX_TOKEN_URL =
  'https://tdx.transportdata.tw/auth/realms/TDXConnect/protocol/openid-connect/token';
const TDX_API_BASE = 'https://tdx.transportdata.tw/api/basic/v1/Parking';

interface TokenCache {
  accessToken: string;
  expiresAt: number;
  credentialKey: string;
}

let tokenCache: TokenCache | null = null;

interface CacheEntry<T> {
  data: T;
  expiresAt: number;
}

interface StaticFileCacheEntry<T> {
  data: T;
  expiresAt: number;
  sourcePath?: string;
  sourceMtimeMs?: number;
  remoteBaseUrl?: string;
  remoteVersionToken?: string | null;
  remoteCheckedAt?: number;
}

const staticOffStreetCache = new Map<string, StaticFileCacheEntry<ParsedStaticCarPark[]>>();
const availOffStreetCache = new Map<string, CacheEntry<ParsedOffStreetAvail[]>>();
const staticOnStreetCache = new Map<string, StaticFileCacheEntry<ParsedStaticSegment[]>>();
const availOnStreetCache = new Map<string, CacheEntry<ParsedOnStreetAvail[]>>();
const staticOnStreetSpotsCache = new Map<string, StaticFileCacheEntry<ParsedStaticSpot[]>>();
const availOnStreetSpotsCache = new Map<
  string,
  CacheEntry<Map<string, { status: number; updatedAt: string | null }>>
>();

type LocalTdxStaticFilename =
  | 'offstreet-carparks.json'
  | 'onstreet-segments.json'
  | 'onstreet-spots.json'
  | 'ev-stations.json'
  | 'ev-operators.json'
  | 'ev-connectors.json'
  | 'ev-Operator.json'
  | 'ev-Connector.json';

const ALLOWED_TDX_STATIC_FILENAMES = new Set<string>([
  'offstreet-carparks.json',
  'onstreet-segments.json',
  'onstreet-spots.json',
  'ev-stations.json',
  'ev-operators.json',
  'ev-connectors.json',
  'ev-Operator.json',
  'ev-Connector.json',
]);

function isAllowedTdxStaticScope(scope: string): boolean {
  return scope === 'common' || ALLOWED_CITIES.has(scope);
}

const REMOTE_TDX_MANIFEST_TTL_MS = 10 * 60 * 1000;
const REMOTE_TDX_MANIFEST_FAILURE_TTL_MS = 60 * 1000;
const REMOTE_TDX_MANIFEST_TIMEOUT_MS = 4500;
const REMOTE_TDX_JSON_TIMEOUT_MS = 12000;

interface ServerRemoteManifestCache {
  baseUrl: string;
  manifest: Record<string, unknown> | null;
  etag: string | null;
  fetchedAt: number;
  ok: boolean;
}

let serverRemoteManifestCache: ServerRemoteManifestCache | null = null;
let serverRemoteManifestInFlight: Promise<ServerRemoteManifestCache> | null = null;

function getRemoteTdxStaticBaseUrl(): string | null {
  const raw =
    process.env.TDX_STATIC_BASE_URL?.trim() ||
    process.env.VITE_TDX_STATIC_BASE_URL?.trim() ||
    '';
  if (!raw || !/^https?:\/\//i.test(raw)) return null;
  return raw.replace(/\/+$/, '').replace(/\/manifest\.json$/i, '');
}

function extractServerManifestVersionFromObj(obj: Record<string, unknown>): string | null {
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

function extractServerManifestEntry(entry: unknown): {
  exists: boolean;
  versionToken: string | null;
  relativePath?: string;
} {
  if (entry === false || entry === null) return { exists: false, versionToken: null };
  if (typeof entry === 'string' && entry.trim()) return { exists: true, versionToken: entry.trim() };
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
      versionToken: extractServerManifestVersionFromObj(obj),
      relativePath,
    };
  }
  return { exists: true, versionToken: null };
}

function getServerFilenameAliases(filename: LocalTdxStaticFilename): string[] {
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
  if (filename === 'ev-operators.json' || filename === 'ev-Operator.json') {
    return [
      'ev-operators.json',
      'ev-Operator.json',
      'ev-operators',
      'ev-Operator',
      'evOperators',
      'operators',
      'Operators',
    ];
  }
  return [
    'ev-connectors.json',
    'ev-Connector.json',
    'ev-connectors',
    'ev-Connector',
    'evConnectors',
    'connectors',
    'Connectors',
  ];
}

function resolveServerManifestFileInfo(
  manifest: Record<string, unknown> | null,
  manifestEtag: string | null,
  city: string,
  filename: LocalTdxStaticFilename
): { exists: boolean; versionToken: string | null; relativePath?: string } {
  if (!manifest) return { exists: true, versionToken: manifestEtag };
  const globalVersion = extractServerManifestVersionFromObj(manifest) ?? manifestEtag;
  const aliases = getServerFilenameAliases(filename);
  const pathCandidates = [
    `${city}/${filename}`,
    `data/tdx/${city}/${filename}`,
    `/${city}/${filename}`,
    `/data/tdx/${city}/${filename}`,
  ];

  for (const container of [manifest.files, manifest.datasets, manifest]) {
    if (container && typeof container === 'object' && !Array.isArray(container)) {
      const rec = container as Record<string, unknown>;
      for (const pathKey of pathCandidates) {
        if (pathKey in rec) {
          const parsed = extractServerManifestEntry(rec[pathKey]);
          return {
            exists: parsed.exists,
            versionToken: parsed.versionToken ?? globalVersion,
            relativePath: parsed.relativePath,
          };
        }
      }
    }
  }

  for (const container of [manifest.files, manifest.datasets, manifest.items]) {
    if (!Array.isArray(container)) continue;
    for (const item of container) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const itemPath = String(obj.path ?? obj.file ?? obj.url ?? '').replace(/\\/g, '/');
      const itemCity = String(obj.city ?? obj.City ?? '').trim();
      const itemFile = String(obj.filename ?? obj.file ?? obj.name ?? obj.type ?? '').trim();
      if (
        itemPath.endsWith(`/${city}/${filename}`) ||
        itemPath === `${city}/${filename}` ||
        (itemCity === city && aliases.includes(itemFile))
      ) {
        const parsed = extractServerManifestEntry(obj);
        return {
          exists: parsed.exists,
          versionToken: parsed.versionToken ?? globalVersion,
          relativePath: parsed.relativePath,
        };
      }
    }
  }

  const scopeContainers =
    city === 'common'
      ? [manifest, manifest.cities, manifest.data, manifest.byCity]
      : [manifest.cities, manifest.data, manifest.byCity, manifest];

  for (const container of scopeContainers) {
    if (!container || typeof container !== 'object' || Array.isArray(container)) continue;
    const cityRec = (container as Record<string, unknown>)[city];
    if (!cityRec) continue;
    if (typeof cityRec === 'string' || typeof cityRec === 'number') {
      return { exists: true, versionToken: String(cityRec) };
    }
    if (cityRec && typeof cityRec === 'object' && !Array.isArray(cityRec)) {
      const cityObj = cityRec as Record<string, unknown>;
      const cityVersion = extractServerManifestVersionFromObj(cityObj) ?? globalVersion;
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
        const parsed = extractServerManifestEntry(matchedNested);
        return {
          exists: parsed.exists,
          versionToken: parsed.versionToken ?? cityVersion,
          relativePath: parsed.relativePath,
        };
      }

      const matchedDirect = lowerLookup(cityObj, aliases);
      if (matchedDirect !== undefined) {
        const parsed = extractServerManifestEntry(matchedDirect);
        return {
          exists: parsed.exists,
          versionToken: parsed.versionToken ?? cityVersion,
          relativePath: parsed.relativePath,
        };
      }

      const allKnownAliases = new Set(
        [
          ...getServerFilenameAliases('offstreet-carparks.json'),
          ...getServerFilenameAliases('onstreet-segments.json'),
          ...getServerFilenameAliases('onstreet-spots.json'),
          ...getServerFilenameAliases('ev-stations.json'),
          ...getServerFilenameAliases('ev-operators.json'),
          ...getServerFilenameAliases('ev-connectors.json'),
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

async function fetchServerRemoteManifest(baseUrl: string): Promise<ServerRemoteManifestCache> {
  if (serverRemoteManifestCache && serverRemoteManifestCache.baseUrl === baseUrl) {
    const ttl = serverRemoteManifestCache.ok
      ? REMOTE_TDX_MANIFEST_TTL_MS
      : REMOTE_TDX_MANIFEST_FAILURE_TTL_MS;
    if (Date.now() - serverRemoteManifestCache.fetchedAt < ttl) {
      return serverRemoteManifestCache;
    }
  }
  if (serverRemoteManifestInFlight) return serverRemoteManifestInFlight;

  const promise = (async (): Promise<ServerRemoteManifestCache> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REMOTE_TDX_MANIFEST_TIMEOUT_MS);
    try {
      const resp = await fetch(`${baseUrl}/manifest.json`, {
        headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
        signal: controller.signal,
      });
      if (!resp.ok) {
        const entry: ServerRemoteManifestCache = {
          baseUrl,
          manifest: null,
          etag: null,
          fetchedAt: Date.now(),
          ok: false,
        };
        serverRemoteManifestCache = entry;
        return entry;
      }
      const raw = await resp.text();
      const trimmed = raw.trimStart();
      if (!trimmed || trimmed.startsWith('<')) {
        const entry: ServerRemoteManifestCache = {
          baseUrl,
          manifest: null,
          etag: null,
          fetchedAt: Date.now(),
          ok: false,
        };
        serverRemoteManifestCache = entry;
        return entry;
      }
      const parsed = JSON.parse(raw) as unknown;
      const manifestObj =
        parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null;
      const entry: ServerRemoteManifestCache = {
        baseUrl,
        manifest: manifestObj,
        etag: resp.headers.get('etag') || resp.headers.get('last-modified') || null,
        fetchedAt: Date.now(),
        ok: Boolean(manifestObj),
      };
      serverRemoteManifestCache = entry;
      return entry;
    } catch {
      const fallback: ServerRemoteManifestCache =
        serverRemoteManifestCache && serverRemoteManifestCache.baseUrl === baseUrl
          ? { ...serverRemoteManifestCache, fetchedAt: Date.now(), ok: false }
          : { baseUrl, manifest: null, etag: null, fetchedAt: Date.now(), ok: false };
      serverRemoteManifestCache = fallback;
      return fallback;
    } finally {
      clearTimeout(timer);
    }
  })();

  serverRemoteManifestInFlight = promise;
  try {
    return await promise;
  } finally {
    serverRemoteManifestInFlight = null;
  }
}

async function readRemoteTdxStaticJson(
  city: string,
  filename: LocalTdxStaticFilename,
  currentVersionToken?: string | null
): Promise<
  | { status: 'unchanged'; baseUrl: string; versionToken: string | null }
  | { status: 'updated'; baseUrl: string; versionToken: string | null; payload: unknown }
  | { status: 'unavailable' }
> {
  if (!isAllowedTdxStaticScope(city)) return { status: 'unavailable' };
  const baseUrl = getRemoteTdxStaticBaseUrl();
  if (!baseUrl) return { status: 'unavailable' };

  const manifestCache = await fetchServerRemoteManifest(baseUrl);
  const fileInfo = resolveServerManifestFileInfo(
    manifestCache.manifest,
    manifestCache.etag,
    city,
    filename
  );
  if (!fileInfo.exists) {
    return { status: 'unavailable' };
  }

  if (
    currentVersionToken &&
    fileInfo.versionToken &&
    fileInfo.versionToken === currentVersionToken
  ) {
    return {
      status: 'unchanged',
      baseUrl,
      versionToken: fileInfo.versionToken,
    };
  }

  const candidateRelPaths: string[] = [];
  if (fileInfo.relativePath) {
    candidateRelPaths.push(fileInfo.relativePath);
  } else if (city === 'common' && filename === 'ev-operators.json') {
    candidateRelPaths.push('common/ev-Operator.json', 'common/ev-operators.json');
  } else if (city === 'common' && filename === 'ev-connectors.json') {
    candidateRelPaths.push('common/ev-Connector.json', 'common/ev-connectors.json');
  } else {
    candidateRelPaths.push(`${encodeURIComponent(city)}/${filename}`);
  }
  const versionQuery = fileInfo.versionToken
    ? `?v=${encodeURIComponent(fileInfo.versionToken)}`
    : '';

  for (const relPath of candidateRelPaths) {
    const url = `${baseUrl}/${relPath}${versionQuery}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REMOTE_TDX_JSON_TIMEOUT_MS);
    try {
      const resp = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!resp.ok) continue;
      const raw = await resp.text();
      const trimmed = raw.trimStart();
      if (!trimmed || trimmed.startsWith('<')) continue;
      const payload = JSON.parse(raw) as unknown;
      const effectiveVersion =
        fileInfo.versionToken ?? resp.headers.get('etag') ?? resp.headers.get('last-modified') ?? null;
      return {
        status: 'updated',
        baseUrl,
        versionToken: effectiveVersion,
        payload,
      };
    } catch {
      // Try next candidate path
    } finally {
      clearTimeout(timer);
    }
  }
  return { status: 'unavailable' };
}

async function resolveLocalTdxStaticFile(
  city: string,
  filename: LocalTdxStaticFilename
): Promise<{ filePath: string; mtimeMs: number } | null> {
  if (!isAllowedTdxStaticScope(city)) return null;
  const candidateRoots = [
    path.join(__dirname, 'public', 'data', 'tdx'),
    path.join(process.cwd(), 'public', 'data', 'tdx'),
    path.join(__dirname, 'dist', 'data', 'tdx'),
    path.join(process.cwd(), 'dist', 'data', 'tdx'),
  ];
  const candidateFilenames: string[] = [filename];
  if (city === 'common' && filename === 'ev-operators.json') {
    candidateFilenames.unshift('ev-Operator.json');
  } else if (city === 'common' && filename === 'ev-connectors.json') {
    candidateFilenames.unshift('ev-Connector.json');
  }
  const seen = new Set<string>();
  for (const root of candidateRoots) {
    for (const candidateName of candidateFilenames) {
      const filePath = path.join(root, city, candidateName);
      if (seen.has(filePath)) continue;
      seen.add(filePath);
      try {
        const stat = await fs.stat(filePath);
        if (stat.isFile() && stat.size > 0) {
          return { filePath, mtimeMs: stat.mtimeMs };
        }
      } catch {
        // File not present in this directory; check next candidate
      }
    }
  }
  return null;
}

async function readLocalTdxStaticJson(
  city: string,
  filename: LocalTdxStaticFilename
): Promise<{ payload: unknown; filePath: string; mtimeMs: number } | null> {
  const located = await resolveLocalTdxStaticFile(city, filename);
  if (!located) return null;
  try {
    const raw = await fs.readFile(located.filePath, 'utf-8');
    if (!raw.trim()) return null;
    const payload = JSON.parse(raw) as unknown;
    return { payload, filePath: located.filePath, mtimeMs: located.mtimeMs };
  } catch {
    return null;
  }
}

const ITAIPEI_BASE = 'https://itaipeiparking.pma.gov.taipei';

interface ParkingFacilities {
  charging?: boolean;
  women?: boolean;
  disabled?: boolean;
  truck?: boolean;
  motorcycle?: boolean;
  heavyMotorcycle?: boolean;
  bus?: boolean;
}

function normalizeFacilities(fac?: ParkingFacilities | null): ParkingFacilities | undefined {
  if (!fac) return undefined;
  const out: ParkingFacilities = {};
  if (fac.charging) out.charging = true;
  if (fac.women) out.women = true;
  if (fac.disabled) out.disabled = true;
  if (fac.truck) out.truck = true;
  if (fac.motorcycle) out.motorcycle = true;
  if (fac.heavyMotorcycle) out.heavyMotorcycle = true;
  if (fac.bus) out.bus = true;
  return out.charging ||
    out.women ||
    out.disabled ||
    out.truck ||
    out.motorcycle ||
    out.heavyMotorcycle ||
    out.bus
    ? out
    : undefined;
}

function mergeFacilities(...items: Array<ParkingFacilities | undefined | null>): ParkingFacilities | undefined {
  const merged: ParkingFacilities = {};
  for (const item of items) {
    if (!item) continue;
    if (item.charging) merged.charging = true;
    if (item.women) merged.women = true;
    if (item.disabled) merged.disabled = true;
    if (item.truck) merged.truck = true;
    if (item.motorcycle) merged.motorcycle = true;
    if (item.heavyMotorcycle) merged.heavyMotorcycle = true;
    if (item.bus) merged.bus = true;
  }
  return normalizeFacilities(merged);
}

function detectFacilitiesFromTexts(...texts: Array<string | null | undefined>): ParkingFacilities | undefined {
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

  const heavyMotorcycle =
    /(?:大型重型機車|大型重機|重型機車|重機(?:停車位|車位|車格|格位|專用|計次|計時|每次|每小時))/.test(
      joined
    ) && !/(?:禁止大型?重機|禁停重機|無重機)/.test(joined);

  const motorcycle =
    /(?:機車(?:停車位|車位|車格|格位|停車|每次|每小時|計次|計時|月票|月租|免費)|普通重型機車)/.test(
      joined
    ) && !/(?:無機車|禁止機車|禁停機車|僅供汽車)/.test(joined);

  const bus =
    /(?:大客車(?:停車位|車位|車格|格位|每小時|計時|計次)|遊覽車(?:停車位|車位|車格))/.test(
      joined
    ) && !/(?:禁止大客車|無大客車)/.test(joined);

  return normalizeFacilities({
    charging,
    women,
    disabled,
    truck,
    motorcycle,
    heavyMotorcycle,
    bus,
  });
}

interface TaipeiSession {
  cookie: string;
  csrfToken: string;
  expiresAt: number;
}

interface TaipeiRawPark {
  parkId?: string | null;
  parkName?: string | null;
  servicetime?: string | null;
  address?: string | null;
  payex?: string | null;
  lon?: number | null;
  lat?: number | null;
  carTotalNum?: number | null;
  carRemainderNum?: number | null;
  motorTotalNum?: number | null;
  motorRemainderNum?: number | null;
  largeMotorTotalNum?: number | null;
  largeMotorRemainderNum?: number | null;
  busTotalNum?: number | null;
  busRemainderNum?: number | null;
  pregnancy_First?: number | null;
  pregnancy_FirstRemainderNum?: number | null;
  handicap_First?: number | null;
  handicap_FirstRemainderNum?: number | null;
  chargeStationTotalNum?: number | null;
  chargeStation?: number | null;
  chargingCarInfo?: unknown;
  wkt?: string | null;
  infoType?: number | null;
  remark?: string | null;
  remarkBm?: string | null;
  operationType?: string | null;
  udt?: string | null;
  deviceUpdateTime?: string | null;
  updateTime?: string | null;
}

let taipeiSessionCache: TaipeiSession | null = null;
const taipeiParksCache = new Map<string, CacheEntry<TaipeiRawPark[]>>();

async function getTaipeiSession(forceRefresh = false): Promise<TaipeiSession> {
  if (!forceRefresh && taipeiSessionCache && taipeiSessionCache.expiresAt > Date.now()) {
    return taipeiSessionCache;
  }

  const resp = await fetch(`${ITAIPEI_BASE}/`, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36',
      Accept: 'text/html,application/xhtml+xml',
    },
  });

  if (!resp.ok) {
    throw new Error(`北市好停車首頁連線失敗 (${resp.status})`);
  }

  const headersWithGetSetCookie = resp.headers as Headers & {
    getSetCookie?: () => string[];
  };
  const rawCookies = headersWithGetSetCookie.getSetCookie
    ? headersWithGetSetCookie.getSetCookie()
    : [resp.headers.get('set-cookie')].filter((x): x is string => Boolean(x));

  const cookie = rawCookies
    .map((c) => c.split(';')[0]?.trim())
    .filter(Boolean)
    .join('; ');

  const html = await resp.text();
  const tokenMatch = html.match(/name="__RequestVerificationToken"[^>]*value="([^"]+)"/);
  const csrfToken = tokenMatch?.[1] ?? '';

  if (!cookie || !csrfToken) {
    throw new Error('無法取得北市好停車驗證憑證');
  }

  taipeiSessionCache = {
    cookie,
    csrfToken,
    expiresAt: Date.now() + 15 * 60 * 1000,
  };
  return taipeiSessionCache;
}

async function fetchTaipeiParks(
  lon: number,
  lat: number,
  selectType: 1 | 5
): Promise<TaipeiRawPark[]> {
  const cacheKey = `${selectType}:${lon.toFixed(3)}:${lat.toFixed(3)}`;
  const cached = taipeiParksCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  const performFetch = async (session: TaipeiSession) => {
    return fetch(`${ITAIPEI_BASE}/w1/GetParks/${lon}/${lat}/car/${selectType}`, {
      method: 'GET',
      signal: AbortSignal.timeout(12000),
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-CSRF-TOKEN': session.csrfToken,
        Cookie: session.cookie,
        Referer: `${ITAIPEI_BASE}/`,
        'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36',
      },
    });
  };

  let session = await getTaipeiSession(false);
  let resp = await performFetch(session);
  let rawText = await resp.text();

  if (
    resp.status === 400 ||
    resp.status === 401 ||
    resp.status === 403 ||
    rawText.trimStart().startsWith('<')
  ) {
    session = await getTaipeiSession(true);
    resp = await performFetch(session);
    rawText = await resp.text();
  }

  if (!resp.ok) {
    throw new Error(`北市好停車 API 回應錯誤 (${resp.status})`);
  }
  if (rawText.trimStart().startsWith('<')) {
    throw new Error('北市好停車暫時回傳非 JSON 資料，請稍後重試');
  }

  const data = JSON.parse(rawText) as unknown;
  const rows = Array.isArray(data)
    ? data.filter((x): x is TaipeiRawPark => Boolean(x && typeof x === 'object'))
    : [];

  if (rows.length > 0) {
    taipeiParksCache.set(cacheKey, {
      data: rows,
      expiresAt: Date.now() + 30 * 1000,
    });
  }
  return rows;
}

const NTPC_ONSTREET_DATASET_URL =
  'https://data.ntpc.gov.tw/api/datasets/54a507c4-c038-41b5-bf60-bbecb9d052c6/json';

interface NtpcRawStall {
  id?: string | null;
  cellid?: string | null;
  name?: string | null;
  day?: string | null;
  hour?: string | null;
  pay?: string | null;
  paycash?: string | null;
  memo?: string | null;
  roadid?: string | null;
  roadname?: string | null;
  cellstatus?: string | null;
  parkingstatus?: string | null;
  latitude?: string | number | null;
  longitude?: string | number | null;
}

interface ParsedNtpcStall {
  id: string;
  cellid: string;
  name: string;
  roadKey: string;
  roadname: string;
  parkingstatus: string;
  fareDescription: string;
  lat: number;
  lng: number;
}

interface NtpcStallsSnapshot {
  stalls: ParsedNtpcStall[];
  fetchedAt: string;
}

let ntpcStallsCache: CacheEntry<NtpcStallsSnapshot> | null = null;
let ntpcStallsLastGood: { data: NtpcStallsSnapshot; cachedAt: number } | null = null;
let ntpcInFlight: Promise<NtpcStallsSnapshot> | null = null;

const NTPC_STALE_MAX_AGE_MS = 4 * 60 * 1000;

async function loadNtpcOnStreetStallsFresh(): Promise<NtpcStallsSnapshot> {
  if (ntpcInFlight) {
    return ntpcInFlight;
  }

  ntpcInFlight = (async (): Promise<NtpcStallsSnapshot> => {
    const pageSize = 10000;
    const fetchPage = async (page: number): Promise<NtpcRawStall[]> => {
      const resp = await fetch(`${NTPC_ONSTREET_DATASET_URL}?page=${page}&size=${pageSize}`, {
        signal: AbortSignal.timeout(20000),
        headers: {
          Accept: 'application/json',
          'User-Agent': 'ParkPulseTW/1.0',
        },
      });
      if (!resp.ok) {
        throw new Error(`新北市路邊停車 API 回應錯誤 (${resp.status})`);
      }
      const rawText = await resp.text();
      if (rawText.trimStart().startsWith('<')) {
        throw new Error('新北市路邊停車開放資料暫時無法讀取，請稍後重試');
      }
      const data = JSON.parse(rawText) as unknown;
      return Array.isArray(data)
        ? data.filter((x): x is NtpcRawStall => Boolean(x && typeof x === 'object'))
        : [];
    };

    const rawRows: NtpcRawStall[] = [];
    let lastPageCount = 0;
    for (const batch of [
      [0, 1],
      [2, 3],
    ]) {
      const batchPages = await Promise.all(batch.map((p) => fetchPage(p)));
      for (const pageRows of batchPages) {
        rawRows.push(...pageRows);
        lastPageCount = pageRows.length;
      }
      if (batchPages.some((p) => p.length < pageSize)) {
        break;
      }
    }

    if (lastPageCount === pageSize) {
      for (let page = 4; page < 12; page += 1) {
        const extra = await fetchPage(page);
        if (extra.length === 0) break;
        rawRows.push(...extra);
        if (extra.length < pageSize) break;
      }
    }

    const byId = new Map<string, ParsedNtpcStall>();
    for (const row of rawRows) {
      const id = String(row.id ?? '').trim();
      const lat = Number(row.latitude);
      const lng = Number(row.longitude);
      if (
        !id ||
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        lat < 24.5 ||
        lat > 25.4 ||
        lng < 121.2 ||
        lng > 122.1
      ) {
        continue;
      }

      const cellid = String(row.cellid ?? '').trim() || id;
      const name = String(row.name ?? '').trim() || '汽車停車位';
      const roadname = String(row.roadname ?? '').trim() || '新北市路邊停車格';
      const roadid = String(row.roadid ?? '').trim();
      const roadKey = roadid || roadname;
      const parkingstatus = String(row.parkingstatus ?? '').trim();

      const paycash = String(row.paycash ?? '').trim();
      const pay = String(row.pay ?? '').trim();
      const day = String(row.day ?? '').trim();
      const hour = String(row.hour ?? '').trim();
      const ratePart = paycash || pay || '依路段公告費率計費';
      const timePart = [day, hour].filter(Boolean).join(' ');
      const fareDescription = timePart ? `${ratePart} (${timePart})` : ratePart;

      if (!byId.has(id)) {
        byId.set(id, {
          id,
          cellid,
          name,
          roadKey,
          roadname,
          parkingstatus,
          fareDescription,
          lat,
          lng,
        });
      }
    }

    const parsed = Array.from(byId.values());
    const snapshot: NtpcStallsSnapshot = {
      stalls: parsed,
      fetchedAt: new Date().toISOString(),
    };
    if (parsed.length > 0) {
      const now = Date.now();
      ntpcStallsCache = {
        data: snapshot,
        expiresAt: now + 90 * 1000,
      };
      ntpcStallsLastGood = {
        data: snapshot,
        cachedAt: now,
      };
    }
    return snapshot;
  })();

  try {
    return await ntpcInFlight;
  } finally {
    ntpcInFlight = null;
  }
}

async function fetchNtpcOnStreetStalls(): Promise<NtpcStallsSnapshot> {
  const now = Date.now();
  if (ntpcStallsCache && ntpcStallsCache.expiresAt > now) {
    return ntpcStallsCache.data;
  }
  if (ntpcStallsLastGood && now - ntpcStallsLastGood.cachedAt < NTPC_STALE_MAX_AGE_MS) {
    void loadNtpcOnStreetStallsFresh().catch(() => {});
    return ntpcStallsLastGood.data;
  }
  try {
    return await loadNtpcOnStreetStallsFresh();
  } catch (err) {
    if (ntpcStallsLastGood) {
      return ntpcStallsLastGood.data;
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// NewTaipei ATIS (https://www.ntpcparking.ntpc.gov.tw/smartParking_Task/ATIS)
// ---------------------------------------------------------------------------
const NTPC_ATIS_BASE = 'https://www.ntpcparking.ntpc.gov.tw/SmartParking_Task/api';

interface NtpcAtisRawSpace {
  Type?: number | null;
  NumberOfSpaces?: number | null;
}

interface NtpcAtisRawLot {
  ID?: string | null;
  Position?: string | null;
  Name?: string | null;
  Address?: string | null;
  Tel?: string | null;
  X?: number | string | null; // NOTE: latitude in NTPC ATIS!
  Y?: number | string | null; // NOTE: longitude in NTPC ATIS!
  TotalSpaces?: number | null;
  AvailableSpaces?: number | null;
  TotalDisabled?: number | null;
  AvailableDisabled?: number | null;
  TotalWomen?: number | null;
  AvailableWomen?: number | null;
  TotalElectric?: number | null;
  AvailableElectric?: number | null;
  TotalMotor?: number | null;
  AvailableMotor?: number | null;
  TotalMotorDisabled?: number | null;
  AvailableMotorDisabled?: number | null;
  TotalMotorElectric?: number | null;
  AvailableMotorElectric?: number | null;
  TotalHeavyMotor?: number | null;
  AvailableHeavyMotor?: number | null;
  FareDescription?: string | null;
  Description?: string | null;
  UpdateTime?: string | null;
  Spaces?: NtpcAtisRawSpace[] | null;
}

interface ParsedNtpcAtisLot {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  availableSpaces: number | null;
  totalSpaces: number | null;
  chargingAvailableSpaces: number | null;
  chargingTotalSpaces: number | null;
  fareDescription: string;
  updatedAt: string | null;
  facilities?: ParkingFacilities;
  availableFacilities?: ParkingFacilities;
  unavailableFacilities?: ParkingFacilities;
}

interface NtpcAtisRawSectionStall {
  Section_ID?: string | null;
  PS_ID?: string | null;
  Section?: string | null;
  Status?: string | number | null;
  X?: number | string | null; // NOTE: latitude in NTPC ATIS!
  Y?: number | string | null; // NOTE: longitude in NTPC ATIS!
  Note?: string | null;
  GeometryJson?: string | null;
  Updatetime?: string | null;
}

interface ParsedNtpcAtisStall {
  id: string;
  sectionId: string;
  psId: string;
  section: string;
  status: 'available' | 'occupied' | 'unknown';
  lat: number;
  lng: number;
  note: string;
  polygon?: Array<{ lat: number; lng: number }>;
  updatedAt: string | null;
}

let ntpcAtisLotsCache: CacheEntry<ParsedNtpcAtisLot[]> | null = null;
let ntpcAtisLotsInFlight: Promise<ParsedNtpcAtisLot[]> | null = null;
const ntpcAtisSectionCache = new Map<string, CacheEntry<ParsedNtpcAtisStall[]>>();

function parseNtpcAtisGeometryPolygon(
  geometryJson: string | null | undefined
): Array<{ lat: number; lng: number }> | undefined {
  if (!geometryJson || typeof geometryJson !== 'string') return undefined;
  try {
    const parsed = JSON.parse(geometryJson) as {
      type?: string;
      coordinates?: unknown;
    };
    if (!parsed || parsed.type !== 'Polygon' || !Array.isArray(parsed.coordinates)) {
      return undefined;
    }
    const ring = parsed.coordinates[0];
    if (!Array.isArray(ring) || ring.length < 3) return undefined;
    const pts: Array<{ lat: number; lng: number }> = [];
    for (const pair of ring) {
      if (!Array.isArray(pair) || pair.length < 2) continue;
      const x = Number(pair[0]);
      const y = Number(pair[1]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      // Convert TWD97 TM2 121E -> WGS84 (or accept WGS84 directly if already degrees)
      if (x > 1000 && y > 1000) {
        const wgs = twd97ToWgs84(x, y);
        if (wgs) pts.push(wgs);
      } else if (x >= 119 && x <= 123 && y >= 21 && y <= 26) {
        pts.push({ lat: y, lng: x });
      }
    }
    return pts.length >= 3 ? pts : undefined;
  } catch {
    return undefined;
  }
}

async function fetchNtpcAtisOffStreetLots(): Promise<ParsedNtpcAtisLot[]> {
  if (ntpcAtisLotsCache && ntpcAtisLotsCache.expiresAt > Date.now()) {
    return ntpcAtisLotsCache.data;
  }
  if (ntpcAtisLotsInFlight) {
    return ntpcAtisLotsInFlight;
  }

  ntpcAtisLotsInFlight = (async (): Promise<ParsedNtpcAtisLot[]> => {
    const resp = await fetch(`${NTPC_ATIS_BASE}/ParkingAPI`, {
      signal: AbortSignal.timeout(12000),
      headers: {
        Accept: 'application/json',
        'User-Agent': 'ParkPulseTW/1.0',
      },
    });
    if (!resp.ok) {
      throw new Error(`新北市 ATIS 停車場 API 回應錯誤 (${resp.status})`);
    }
    const rawText = await resp.text();
    if (rawText.trimStart().startsWith('<')) {
      throw new Error('新北市 ATIS 停車場暫時回傳非 JSON 資料');
    }
    const data = JSON.parse(rawText) as unknown;
    const rows = Array.isArray(data)
      ? data.filter((x): x is NtpcAtisRawLot => Boolean(x && typeof x === 'object'))
      : [];

    const byId = new Map<string, ParsedNtpcAtisLot>();
    for (const row of rows) {
      const id = String(row.ID ?? '').trim();
      const name = String(row.Name ?? row.Position ?? '').trim();
      // NTPC ATIS returns X = latitude, Y = longitude
      const lat = Number(row.X);
      const lng = Number(row.Y);
      if (
        !id ||
        !name ||
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        lat < 24.6 ||
        lat > 25.4 ||
        lng < 121.2 ||
        lng > 122.1
      ) {
        continue;
      }

      const rawAvail = Number(row.AvailableSpaces);
      const availableSpaces = Number.isFinite(rawAvail) && rawAvail >= 0 ? Math.floor(rawAvail) : null;
      const rawTotal = Number(row.TotalSpaces);
      const totalSpaces = Number.isFinite(rawTotal) && rawTotal > 0 ? Math.floor(rawTotal) : null;

      const spaceTypeCounts = new Map<number, number>();
      if (Array.isArray(row.Spaces)) {
        for (const sp of row.Spaces) {
          const t = Number(sp?.Type);
          const n = Number(sp?.NumberOfSpaces);
          if (Number.isFinite(t) && Number.isFinite(n) && n > 0) {
            spaceTypeCounts.set(t, (spaceTypeCounts.get(t) ?? 0) + Math.floor(n));
          }
        }
      }

      const rawEvTotal = Number(row.TotalElectric);
      const evTotalFromSpaces = spaceTypeCounts.get(11) ?? 0;
      const chargingTotalSpaces =
        Number.isFinite(rawEvTotal) && rawEvTotal > 0
          ? Math.floor(rawEvTotal)
          : evTotalFromSpaces > 0
            ? evTotalFromSpaces
            : null;
      const rawEvAvail = Number(row.AvailableElectric);
      const chargingAvailableSpaces =
        Number.isFinite(rawEvAvail) && rawEvAvail >= 0 ? Math.floor(rawEvAvail) : null;

      const disabledTotal =
        (Number(row.TotalDisabled) > 0 ? Number(row.TotalDisabled) : 0) ||
        (spaceTypeCounts.get(7) ?? 0);
      const disabledAvail = Number(row.AvailableDisabled);

      const womenTotal =
        (Number(row.TotalWomen) > 0 ? Number(row.TotalWomen) : 0) ||
        (spaceTypeCounts.get(9) ?? 0);
      const womenAvail = Number(row.AvailableWomen);

      const motorTotal =
        (Number(row.TotalMotor) > 0 ? Number(row.TotalMotor) : 0) ||
        (spaceTypeCounts.get(2) ?? 0);
      const motorAvail = Number(row.AvailableMotor);

      const heavyMotorTotal =
        (Number(row.TotalHeavyMotor) > 0 ? Number(row.TotalHeavyMotor) : 0) ||
        (spaceTypeCounts.get(3) ?? 0);
      const heavyMotorAvail = Number(row.AvailableHeavyMotor);

      const fareDescription =
        String(row.FareDescription ?? '').replace(/\r?\n+/g, ' ').trim() ||
        '依新北市停車場公告費率計費';
      const address = String(row.Address ?? '').trim() || '新北市路外停車場';
      const updatedAt =
        typeof row.UpdateTime === 'string' && row.UpdateTime.trim() ? row.UpdateTime.trim() : null;

      const facilities = mergeFacilities(
        {
          charging: (chargingTotalSpaces ?? 0) > 0 || (chargingAvailableSpaces ?? -1) >= 0,
          disabled: disabledTotal > 0 || disabledAvail >= 0,
          women: womenTotal > 0 || womenAvail >= 0,
          motorcycle: motorTotal > 0 || motorAvail >= 0,
          heavyMotorcycle: heavyMotorTotal > 0 || heavyMotorAvail >= 0,
        },
        detectFacilitiesFromTexts(name, row.Description, fareDescription)
      );

      const availableFacilities = normalizeFacilities({
        charging: (chargingAvailableSpaces ?? -1) > 0,
        disabled: Number.isFinite(disabledAvail) && disabledAvail > 0,
        women: Number.isFinite(womenAvail) && womenAvail > 0,
        motorcycle: Number.isFinite(motorAvail) && motorAvail > 0,
        heavyMotorcycle: Number.isFinite(heavyMotorAvail) && heavyMotorAvail > 0,
      });

      const unavailableFacilities = normalizeFacilities({
        charging: chargingAvailableSpaces === 0 && (chargingTotalSpaces ?? 0) > 0,
        disabled: disabledTotal > 0 && Number.isFinite(disabledAvail) && disabledAvail === 0,
        women: womenTotal > 0 && Number.isFinite(womenAvail) && womenAvail === 0,
        motorcycle: motorTotal > 0 && Number.isFinite(motorAvail) && motorAvail === 0,
        heavyMotorcycle:
          heavyMotorTotal > 0 && Number.isFinite(heavyMotorAvail) && heavyMotorAvail === 0,
      });

      if (!byId.has(id)) {
        byId.set(id, {
          id,
          name,
          address,
          lat,
          lng,
          availableSpaces,
          totalSpaces,
          chargingAvailableSpaces,
          chargingTotalSpaces,
          fareDescription,
          updatedAt,
          facilities,
          availableFacilities,
          unavailableFacilities,
        });
      }
    }

    const parsed = Array.from(byId.values());
    if (parsed.length > 0) {
      ntpcAtisLotsCache = {
        data: parsed,
        expiresAt: Date.now() + 30 * 1000,
      };
    }
    return parsed;
  })();

  try {
    return await ntpcAtisLotsInFlight;
  } finally {
    ntpcAtisLotsInFlight = null;
  }
}

async function fetchNtpcAtisSectionStalls(
  lat: number,
  lng: number,
  radiusMeters: number
): Promise<ParsedNtpcAtisStall[]> {
  const clampedRadius = Math.min(2500, Math.max(300, Math.round(radiusMeters)));
  const cacheKey = `${lat.toFixed(3)}:${lng.toFixed(3)}:${Math.ceil(clampedRadius / 200) * 200}`;
  const cached = ntpcAtisSectionCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  const resp = await fetch(
    `${NTPC_ATIS_BASE}/ParkingSectionAPI/${lng.toFixed(6)}/${lat.toFixed(6)}/${clampedRadius}`,
    {
      signal: AbortSignal.timeout(10000),
      headers: {
        Accept: 'application/json',
        'User-Agent': 'ParkPulseTW/1.0',
      },
    }
  );
  if (!resp.ok) {
    throw new Error(`新北市 ATIS 路邊停車格 API 回應錯誤 (${resp.status})`);
  }
  const rawText = await resp.text();
  if (rawText.trimStart().startsWith('<')) {
    throw new Error('新北市 ATIS 路邊停車格暫時回傳非 JSON 資料');
  }
  const data = JSON.parse(rawText) as unknown;
  const rows = Array.isArray(data)
    ? data.filter((x): x is NtpcAtisRawSectionStall => Boolean(x && typeof x === 'object'))
    : [];

  // Deduplicate identical stalls repeated across intersecting section names
  const deduped = new Map<string, ParsedNtpcAtisStall>();
  for (const row of rows) {
    const sLat = Number(row.X); // X = latitude
    const sLng = Number(row.Y); // Y = longitude
    const section = String(row.Section ?? '').trim();
    const psId = String(row.PS_ID ?? '').trim();
    const sectionId = String(row.Section_ID ?? '').trim();
    if (
      !section ||
      !psId ||
      !Number.isFinite(sLat) ||
      !Number.isFinite(sLng) ||
      sLat < 24.6 ||
      sLat > 25.4 ||
      sLng < 121.2 ||
      sLng > 122.1
    ) {
      continue;
    }

    const statusStr = String(row.Status ?? '').trim();
    const status: 'available' | 'occupied' | 'unknown' =
      statusStr === '0' ? 'available' : statusStr === '1' ? 'occupied' : 'unknown';
    const note = String(row.Note ?? '')
      .replace(/;+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    const updatedAt =
      typeof row.Updatetime === 'string' && row.Updatetime.trim() ? row.Updatetime.trim() : null;

    const dedupKey = `${Math.round(sLat * 1e6)},${Math.round(sLng * 1e6)}:${psId}`;
    const existing = deduped.get(dedupKey);
    const score = (sectionId ? 2 : 0) + (note ? 1 : 0);
    const existingScore = existing ? (existing.sectionId ? 2 : 0) + (existing.note ? 1 : 0) : -1;

    if (!existing || score > existingScore) {
      deduped.set(dedupKey, {
        id: `${sectionId || section}-${psId}`,
        sectionId: sectionId || section,
        psId,
        section,
        status,
        lat: sLat,
        lng: sLng,
        note,
        polygon: parseNtpcAtisGeometryPolygon(row.GeometryJson),
        updatedAt,
      });
    }
  }

  const parsed = Array.from(deduped.values());
  if (ntpcAtisSectionCache.size > 80) {
    const oldest = ntpcAtisSectionCache.keys().next().value;
    if (oldest) ntpcAtisSectionCache.delete(oldest);
  }
  ntpcAtisSectionCache.set(cacheKey, {
    data: parsed,
    expiresAt: Date.now() + 25 * 1000,
  });
  return parsed;
}

const TAINAN_BASE = 'https://parkmap.tainan.gov.tw';
const TAINAN_PARKWEB_URL = 'https://parkweb.tainan.gov.tw/api/parking.php?mode=0';

interface TainanParkwebRawEntry {
  typeId?: string | number | null;
  typeName?: string | null;
  id?: string | number | null;
  code?: string | null;
  zone?: string | null;
  name?: string | null;
  address?: string | null;
  largeCar_total?: number | string | null;
  largeCar?: number | string | null;
  car_total?: number | string | null;
  car?: number | string | null;
  carDis_total?: number | string | null;
  carDis?: number | string | null;
  carWoman_total?: number | string | null;
  carWoman?: number | string | null;
  carGreen_total?: number | string | null;
  carGreen?: number | string | null;
  moto_total?: number | string | null;
  moto?: number | string | null;
  motoDis_total?: number | string | null;
  motoDis?: number | string | null;
  chargeTime?: string | null;
  chargeFee?: string | null;
  update_time?: string | null;
  lnglat?: string | null;
}

interface ParsedTainanParkwebEntry {
  id: string;
  code: string;
  typeId: string;
  type: 'offstreet' | 'onstreet';
  typeName: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  availableSpaces: number;
  totalSpaces: number | null;
  chargingAvailableSpaces: number | null;
  chargingTotalSpaces: number | null;
  fareDescription: string;
  hasExplicitFee: boolean;
  updatedAt: string | null;
  facilities?: ParkingFacilities;
  availableFacilities?: ParkingFacilities;
  unavailableFacilities?: ParkingFacilities;
}

let tainanParkwebCache: CacheEntry<ParsedTainanParkwebEntry[]> | null = null;
let tainanParkwebInFlight: Promise<ParsedTainanParkwebEntry[]> | null = null;

async function fetchTainanParkwebEntries(): Promise<ParsedTainanParkwebEntry[]> {
  if (tainanParkwebCache && tainanParkwebCache.expiresAt > Date.now()) {
    return tainanParkwebCache.data;
  }
  if (tainanParkwebInFlight) {
    return tainanParkwebInFlight;
  }

  tainanParkwebInFlight = (async (): Promise<ParsedTainanParkwebEntry[]> => {
    const resp = await fetch(TAINAN_PARKWEB_URL, {
      signal: AbortSignal.timeout(12000),
      headers: {
        Accept: 'application/json',
        'User-Agent': 'ParkPulseTW/1.0',
      },
    });
    if (!resp.ok) {
      throw new Error(`台南好停 API 回應錯誤 (${resp.status})`);
    }
    const rawText = await resp.text();
    if (rawText.trimStart().startsWith('<')) {
      throw new Error('台南好停暫時回傳非 JSON 資料，請稍後重試');
    }
    const data = JSON.parse(rawText) as unknown;
    const rows = Array.isArray(data)
      ? data.filter((x): x is TainanParkwebRawEntry => Boolean(x && typeof x === 'object'))
      : [];

    const byKey = new Map<string, ParsedTainanParkwebEntry>();
    for (const row of rows) {
      const typeId = String(row.typeId ?? '').trim();
      const id = String(row.id ?? row.code ?? '').trim();
      const code = String(row.code ?? '').trim();
      const name = String(row.name ?? '').trim();
      const coordParts = String(row.lnglat ?? '')
        .split(/[,，]/)
        .map((s) => Number(s.trim()));
      const lat = coordParts[0];
      const lng = coordParts[1];
      if (
        !id ||
        !name ||
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        lat < 22.7 ||
        lat > 23.5 ||
        lng < 119.9 ||
        lng > 120.7
      ) {
        continue;
      }

      const isOnStreet = typeId === '5' || String(row.typeName ?? '').includes('智慧停車');
      const avail = Number(row.car);
      const totalRaw = Number(row.car_total);
      const availableSpaces = Number.isFinite(avail) && avail >= 0 ? Math.floor(avail) : 0;
      const totalSpaces = Number.isFinite(totalRaw) && totalRaw > 0 ? Math.floor(totalRaw) : null;

      const greenTotal = Number(row.carGreen_total);
      const greenAvail = Number(row.carGreen);
      const chargingTotalSpaces =
        Number.isFinite(greenTotal) && greenTotal > 0 ? Math.floor(greenTotal) : null;
      const chargingAvailableSpaces =
        chargingTotalSpaces && Number.isFinite(greenAvail) && greenAvail >= 0
          ? Math.floor(greenAvail)
          : null;

      const disTotal = Number(row.carDis_total);
      const disAvail = Number(row.carDis);
      const womanTotal = Number(row.carWoman_total);
      const womanAvail = Number(row.carWoman);
      const motoTotal = Number(row.moto_total);
      const motoAvail = Number(row.moto);
      const largeTotal = Number(row.largeCar_total);
      const largeAvail = Number(row.largeCar);

      const feeStr = String(row.chargeFee ?? '').trim();
      const timeStr = String(row.chargeTime ?? '').trim();
      const hasExplicitFee = Boolean(feeStr || timeStr);
      const fareDescription = feeStr
        ? timeStr && !feeStr.includes(timeStr)
          ? `${feeStr} (${timeStr})`
          : feeStr
        : timeStr || (isOnStreet ? '依台南市路邊停車公告費率計費' : '依現場公告費率計費');

      const zone = String(row.zone ?? '').trim();
      const addrRaw = String(row.address ?? '').trim();
      const address =
        addrRaw ||
        (zone ? `台南市${zone} ${name}` : isOnStreet ? `台南市 ${name}` : '台南市路外停車場');

      const facilities = mergeFacilities(
        {
          charging: (chargingTotalSpaces ?? 0) > 0,
          disabled: Number.isFinite(disTotal) && disTotal > 0,
          women: Number.isFinite(womanTotal) && womanTotal > 0,
          motorcycle: Number.isFinite(motoTotal) && motoTotal > 0,
          bus: Number.isFinite(largeTotal) && largeTotal > 0,
        },
        detectFacilitiesFromTexts(name, feeStr)
      );

      const availableFacilities = normalizeFacilities({
        charging: (chargingAvailableSpaces ?? 0) > 0,
        disabled: Number.isFinite(disTotal) && disTotal > 0 && Number.isFinite(disAvail) && disAvail > 0,
        women: Number.isFinite(womanTotal) && womanTotal > 0 && Number.isFinite(womanAvail) && womanAvail > 0,
        motorcycle: Number.isFinite(motoTotal) && motoTotal > 0 && Number.isFinite(motoAvail) && motoAvail > 0,
        bus: Number.isFinite(largeTotal) && largeTotal > 0 && Number.isFinite(largeAvail) && largeAvail > 0,
      });

      const unavailableFacilities = normalizeFacilities({
        charging: chargingTotalSpaces !== null && chargingAvailableSpaces === 0,
        disabled: Number.isFinite(disTotal) && disTotal > 0 && Number.isFinite(disAvail) && disAvail === 0,
        women: Number.isFinite(womanTotal) && womanTotal > 0 && Number.isFinite(womanAvail) && womanAvail === 0,
        motorcycle: Number.isFinite(motoTotal) && motoTotal > 0 && Number.isFinite(motoAvail) && motoAvail === 0,
        bus: Number.isFinite(largeTotal) && largeTotal > 0 && Number.isFinite(largeAvail) && largeAvail === 0,
      });

      const key = `${typeId}:${id}`;
      if (!byKey.has(key)) {
        byKey.set(key, {
          id,
          code,
          typeId,
          type: isOnStreet ? 'onstreet' : 'offstreet',
          typeName: String(row.typeName ?? '').trim() || (isOnStreet ? '智慧停車' : '營業中'),
          name,
          address,
          lat,
          lng,
          availableSpaces,
          totalSpaces,
          chargingAvailableSpaces,
          chargingTotalSpaces,
          fareDescription,
          hasExplicitFee,
          updatedAt:
            typeof row.update_time === 'string' && row.update_time.trim()
              ? row.update_time.trim()
              : null,
          facilities,
          availableFacilities,
          unavailableFacilities,
        });
      }
    }

    const parsed = Array.from(byKey.values());
    if (parsed.length > 0) {
      tainanParkwebCache = {
        data: parsed,
        expiresAt: Date.now() + 30 * 1000,
      };
    }
    return parsed;
  })();

  try {
    return await tainanParkwebInFlight;
  } finally {
    tainanParkwebInFlight = null;
  }
}

interface TainanRawParking {
  parking_id?: string | null;
  parking_name?: string | null;
  parking_type?: string | null;
  parking_address?: string | null;
  parking_coordinate?: string | null;
  parking_space_car?: number | string | null;
  parking_space_big?: number | string | null;
  parking_space_instant?: number | string | null;
  parking_space_car_women?: number | string | null;
  parking_space_car_disabled?: number | string | null;
  parking_space_car_charge?: number | string | null;
  charge_rate?: string | null;
  charge_time?: string | null;
  uptime?: string | null;
}

interface ParsedTainanParking {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  availableSpaces: number;
  totalSpaces: number | null;
  fareDescription: string;
  serviceStatus: string;
  updatedAt: string | null;
  facilities?: ParkingFacilities;
}

interface TainanRawRoad {
  road_id?: string | null;
  road_name?: string | null;
  road_coordinate?: string | null;
  parking_space_sum?: number | string | null;
  parked_count?: number | string | null;
  parking_rate?: number | string | null;
  uptime?: string | null;
  deleted_at?: string | null;
}

interface ParsedTainanRoad {
  roadId: string;
  roadName: string;
  lat: number;
  lng: number;
  paths: Array<Array<{ lat: number; lng: number }>>;
  availableSpaces: number;
  totalSpaces: number;
  updatedAt: string;
}

interface TainanRawSpace {
  road_id?: string | null;
  space_id?: string | null;
  road_name?: string | null;
  section_name?: string | null;
  space_lat?: number | string | null;
  space_lng?: number | string | null;
  parked?: number | string | null;
  uptime?: string | null;
  system_uptime?: string | null;
}

interface ParsedTainanSpace {
  id: string;
  roadId: string;
  roadName: string;
  sectionName: string;
  lat: number;
  lng: number;
  parked: number;
  updatedAt: string | null;
}

let tainanParkingsCache: CacheEntry<ParsedTainanParking[]> | null = null;
let tainanParkingsInFlight: Promise<ParsedTainanParking[]> | null = null;
let tainanRoadsCache: CacheEntry<ParsedTainanRoad[]> | null = null;
let tainanRoadsInFlight: Promise<ParsedTainanRoad[]> | null = null;
let tainanSpacesCache: CacheEntry<ParsedTainanSpace[]> | null = null;
let tainanSpacesInFlight: Promise<ParsedTainanSpace[]> | null = null;

async function fetchTainanJson<T>(endpoint: string, timeoutMs = 15000): Promise<T[]> {
  const resp = await fetch(`${TAINAN_BASE}${endpoint}`, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      Accept: 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
      'User-Agent': 'ParkPulseTW/1.0',
    },
  });
  if (!resp.ok) {
    throw new Error(`台南停車地圖 API 回應錯誤 (${resp.status})`);
  }
  const rawText = await resp.text();
  if (rawText.trimStart().startsWith('<')) {
    throw new Error('台南停車地圖暫時回傳非 JSON 資料，請稍後重試');
  }
  const payload = JSON.parse(rawText) as { data?: unknown };
  return Array.isArray(payload?.data)
    ? payload.data.filter((x): x is T => Boolean(x && typeof x === 'object'))
    : [];
}

async function fetchTainanParkings(): Promise<ParsedTainanParking[]> {
  if (tainanParkingsCache && tainanParkingsCache.expiresAt > Date.now()) {
    return tainanParkingsCache.data;
  }
  if (tainanParkingsInFlight) {
    return tainanParkingsInFlight;
  }

  tainanParkingsInFlight = (async (): Promise<ParsedTainanParking[]> => {
    const rawRows = await fetchTainanJson<TainanRawParking>('/api/parkings', 12000);
    const byId = new Map<string, ParsedTainanParking>();

    for (const row of rawRows) {
      const id = String(row.parking_id ?? '').trim();
      const name = String(row.parking_name ?? '').trim();
      const coordParts = String(row.parking_coordinate ?? '')
        .split(/[,，]/)
        .map((s) => Number(s.trim()));
      const lat = coordParts[0];
      const lng = coordParts[1];
      if (
        !id ||
        !name ||
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        lat < 22.7 ||
        lat > 23.5 ||
        lng < 119.9 ||
        lng > 120.7
      ) {
        continue;
      }

      const avail = Number(row.parking_space_instant);
      if (!Number.isFinite(avail) || avail <= 0) {
        continue;
      }
      const totalRaw = Number(row.parking_space_car);
      const totalSpaces = Number.isFinite(totalRaw) && totalRaw > 0 ? totalRaw : null;
      const chargeRate = String(row.charge_rate ?? '')
        .replace(/，(?=\d)/g, ',')
        .trim();
      const chargeTime = String(row.charge_time ?? '').trim();
      const fareDescription = chargeRate
        ? chargeTime && !chargeRate.includes(chargeTime)
          ? `${chargeRate} (${chargeTime})`
          : chargeRate
        : chargeTime || '依現場公告費率計費';
      const updatedAt =
        typeof row.uptime === 'string' && row.uptime.trim() ? row.uptime.trim() : null;

      const facilities = mergeFacilities(
        {
          charging: Number(row.parking_space_car_charge) > 0,
          women: Number(row.parking_space_car_women) > 0,
          disabled: Number(row.parking_space_car_disabled) > 0,
          truck: Number(row.parking_space_big) > 0,
        },
        detectFacilitiesFromTexts(name, chargeRate)
      );

      if (!byId.has(id)) {
        byId.set(id, {
          id,
          name,
          address: String(row.parking_address ?? '').trim() || '台南市路外停車場',
          lat,
          lng,
          availableSpaces: avail,
          totalSpaces,
          fareDescription,
          serviceStatus: String(row.parking_type ?? '').trim() || '營業中',
          updatedAt,
          facilities,
        });
      }
    }

    const parsed = Array.from(byId.values());
    if (parsed.length > 0) {
      tainanParkingsCache = {
        data: parsed,
        expiresAt: Date.now() + 30 * 1000,
      };
    }
    return parsed;
  })();

  try {
    return await tainanParkingsInFlight;
  } finally {
    tainanParkingsInFlight = null;
  }
}

async function fetchTainanRoads(): Promise<ParsedTainanRoad[]> {
  if (tainanRoadsCache && tainanRoadsCache.expiresAt > Date.now()) {
    return tainanRoadsCache.data;
  }
  if (tainanRoadsInFlight) {
    return tainanRoadsInFlight;
  }

  tainanRoadsInFlight = (async (): Promise<ParsedTainanRoad[]> => {
    const rawRows = await fetchTainanJson<TainanRawRoad>('/api/roads', 12000);
    const byId = new Map<string, ParsedTainanRoad>();

    for (const row of rawRows) {
      if (row.deleted_at) continue;
      const roadId = String(row.road_id ?? '').trim();
      const roadName = String(row.road_name ?? '').trim();
      const uptime = typeof row.uptime === 'string' ? row.uptime.trim() : '';
      const rate = Number(row.parking_rate);
      const total = Number(row.parking_space_sum);
      const parked = Number(row.parked_count);
      if (
        !roadId ||
        !roadName ||
        !uptime ||
        !Number.isFinite(rate) ||
        rate < 0 ||
        rate > 100 ||
        !Number.isFinite(total) ||
        total <= 0 ||
        !Number.isFinite(parked)
      ) {
        continue;
      }

      let paths: Array<Array<{ lat: number; lng: number }>> = [];
      let sumLat = 0;
      let sumLng = 0;
      let count = 0;
      try {
        const parsedCoords = JSON.parse(String(row.road_coordinate ?? '[]')) as unknown;
        if (Array.isArray(parsedCoords)) {
          for (const poly of parsedCoords) {
            if (!Array.isArray(poly)) continue;
            const ring: Array<{ lat: number; lng: number }> = [];
            for (const pt of poly) {
              if (!pt || typeof pt !== 'object') continue;
              const pObj = pt as { lat?: unknown; lng?: unknown };
              const pLat = Number(pObj.lat);
              const pLng = Number(pObj.lng);
              if (
                Number.isFinite(pLat) &&
                Number.isFinite(pLng) &&
                pLat >= 22.7 &&
                pLat <= 23.5 &&
                pLng >= 119.9 &&
                pLng <= 120.7
              ) {
                ring.push({ lat: pLat, lng: pLng });
                sumLat += pLat;
                sumLng += pLng;
                count += 1;
              }
            }
            if (ring.length > 0) {
              paths.push(ring);
            }
          }
        }
      } catch {
        continue;
      }

      if (count === 0) continue;
      const availableSpaces = Math.max(0, total - parked);

      if (!byId.has(roadId)) {
        byId.set(roadId, {
          roadId,
          roadName,
          lat: sumLat / count,
          lng: sumLng / count,
          paths,
          availableSpaces,
          totalSpaces: total,
          updatedAt: uptime,
        });
      }
    }

    const parsed = Array.from(byId.values());
    if (parsed.length > 0) {
      tainanRoadsCache = {
        data: parsed,
        expiresAt: Date.now() + 30 * 1000,
      };
    }
    return parsed;
  })();

  try {
    return await tainanRoadsInFlight;
  } finally {
    tainanRoadsInFlight = null;
  }
}

async function fetchTainanSpaces(): Promise<ParsedTainanSpace[]> {
  if (tainanSpacesCache && tainanSpacesCache.expiresAt > Date.now()) {
    return tainanSpacesCache.data;
  }
  if (tainanSpacesInFlight) {
    return tainanSpacesInFlight;
  }

  tainanSpacesInFlight = (async (): Promise<ParsedTainanSpace[]> => {
    const rawRows = await fetchTainanJson<TainanRawSpace>('/api/spaces', 18000);
    const byId = new Map<string, ParsedTainanSpace>();

    for (const row of rawRows) {
      const parked = Number(row.parked);
      // Skip -1 (設備調整中 / 無即時狀態) so it does not appear on map
      if (parked !== 0 && parked !== 1) {
        continue;
      }
      const id = String(row.space_id ?? '').trim();
      const roadId = String(row.road_id ?? '').trim();
      const roadName = String(row.road_name ?? '').trim() || '台南市路邊停車格';
      const sectionName = String(row.section_name ?? '').trim();
      const lat = Number(row.space_lat);
      const lng = Number(row.space_lng);
      if (
        !id ||
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        lat < 22.7 ||
        lat > 23.5 ||
        lng < 119.9 ||
        lng > 120.7
      ) {
        continue;
      }

      const updatedAt =
        typeof row.uptime === 'string' && row.uptime.trim()
          ? row.uptime.trim()
          : typeof row.system_uptime === 'string' && row.system_uptime.trim()
            ? row.system_uptime.trim()
            : null;

      if (!byId.has(id)) {
        byId.set(id, {
          id,
          roadId: roadId || roadName,
          roadName,
          sectionName,
          lat,
          lng,
          parked,
          updatedAt,
        });
      }
    }

    const parsed = Array.from(byId.values());
    if (parsed.length > 0) {
      tainanSpacesCache = {
        data: parsed,
        expiresAt: Date.now() + 45 * 1000,
      };
    }
    return parsed;
  })();

  try {
    return await tainanSpacesInFlight;
  } finally {
    tainanSpacesInFlight = null;
  }
}

const KAOHSIUNG_BASE = 'https://kpp.tbkc.gov.tw';

interface KhRawParkingLot {
  id?: string | null;
  name?: string | null;
  volumn?: string | number | null;
  volumnAuto?: string | number | null;
  leftspace?: string | number | null;
  smallcarVacancy?: string | number | null;
  lat?: string | number | null;
  lng?: string | number | null;
  location?: string | null;
  businesshours?: string | null;
  chargeway?: string | null;
  memo?: string | null;
  chargingPileCount?: string | number | null;
  cate?: string | null;
}

interface ParsedKhParkingLot {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  availableSpaces: number;
  totalSpaces: number | null;
  fareDescription: string;
  serviceStatus: string;
  facilities?: ParkingFacilities;
}

interface KhLotsSnapshot {
  lots: ParsedKhParkingLot[];
  fetchedAt: string;
}

interface KhRawSmartFacility {
  addr_c?: string | null;
  addr_d?: string | null;
  sitNum?: string | null;
  addsit?: string | null;
  upflag?: number | string | null;
  pay_tp?: string | null;
  machidType?: number | string | null;
  usenowdt?: string | null;
  usenowtm?: string | null;
  spaceType?: string | null;
  gpsXra?: number | string | null;
  gpsYra?: number | string | null;
  position?: {
    latitude?: number | string | null;
    longitude?: number | string | null;
  } | null;
}

interface ParsedKhSmartStall {
  id: string;
  stallCode: string;
  roadKey: string;
  roadName: string;
  upflag: number;
  spaceType: string;
  payTp: string;
  lat: number;
  lng: number;
  updatedAt: string | null;
}

interface KhRawRoad {
  addressC?: string | null;
  addrD?: string | null;
  memo?: string | null;
}

let khLotsCache: CacheEntry<KhLotsSnapshot> | null = null;
let khLotsLastGood: KhLotsSnapshot | null = null;
let khLotsInFlight: Promise<KhLotsSnapshot> | null = null;
let khSmartCache: CacheEntry<ParsedKhSmartStall[]> | null = null;
let khSmartLastGood: ParsedKhSmartStall[] | null = null;
let khSmartInFlight: Promise<ParsedKhSmartStall[]> | null = null;
let khRoadMemoCache: CacheEntry<Map<string, string>> | null = null;
let khRoadMemoInFlight: Promise<Map<string, string>> | null = null;

async function postKaohsiungJson(endpoint: string, timeoutMs = 15000): Promise<unknown> {
  const resp = await fetch(`${KAOHSIUNG_BASE}${endpoint}`, {
    method: 'POST',
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      Accept: 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
      'Content-Length': '0',
      'User-Agent': 'ParkPulseTW/1.0',
    },
  });
  if (!resp.ok) {
    throw new Error(`高雄停車服務 API 回應錯誤 (${resp.status})`);
  }
  const rawText = await resp.text();
  if (rawText.trimStart().startsWith('<')) {
    throw new Error('高雄停車服務暫時回傳非 JSON 資料，請稍後重試');
  }
  return JSON.parse(rawText) as unknown;
}

async function fetchKaohsiungLots(forceRefresh = false): Promise<KhLotsSnapshot> {
  if (!forceRefresh && khLotsCache && khLotsCache.expiresAt > Date.now()) {
    return khLotsCache.data;
  }
  if (khLotsInFlight) {
    return khLotsInFlight;
  }

  khLotsInFlight = (async (): Promise<KhLotsSnapshot> => {
    const payload = (await postKaohsiungJson('/ParkingLocation/ParkingLotPost', 15000)) as {
      parkingLots?: unknown;
    };
    const groups = Array.isArray(payload?.parkingLots) ? payload.parkingLots : [];
    const rawRows: KhRawParkingLot[] = [];
    for (const grp of groups) {
      if (Array.isArray(grp)) {
        for (const item of grp) {
          if (item && typeof item === 'object') {
            rawRows.push(item as KhRawParkingLot);
          }
        }
      } else if (grp && typeof grp === 'object') {
        rawRows.push(grp as KhRawParkingLot);
      }
    }

    const byId = new Map<string, ParsedKhParkingLot>();
    for (const row of rawRows) {
      const id = String(row.id ?? '').trim();
      const name = String(row.name ?? '').trim();
      const lat = Number(row.lat);
      const lng = Number(row.lng);
      if (
        !id ||
        !name ||
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        lat < 22.3 ||
        lat > 23.5 ||
        lng < 120.0 ||
        lng > 121.1
      ) {
        continue;
      }

      const smallCar = Number(row.smallcarVacancy);
      const leftSpace = Number(row.leftspace);
      const avail =
        Number.isFinite(smallCar) && smallCar >= 0
          ? smallCar
          : Number.isFinite(leftSpace) && leftSpace >= 0
            ? leftSpace
            : -1;
      if (avail <= 0) {
        continue;
      }

      const volumnAuto = Number(row.volumnAuto);
      const volumnAll = Number(row.volumn);
      const totalSpaces =
        Number.isFinite(volumnAuto) && volumnAuto > 0
          ? volumnAuto
          : Number.isFinite(volumnAll) && volumnAll > 0
            ? volumnAll
            : null;

      const chargeway = String(row.chargeway ?? '').trim();
      const hours = String(row.businesshours ?? '').trim();
      const fareDescription = chargeway
        ? hours && !chargeway.includes(hours)
          ? `${chargeway} (${hours})`
          : chargeway
        : hours || '依現場公告費率計費';

      const facilities = mergeFacilities(
        { charging: Number(row.chargingPileCount) > 0 },
        detectFacilitiesFromTexts(row.memo, chargeway)
      );

      if (!byId.has(id)) {
        byId.set(id, {
          id,
          name,
          address: String(row.location ?? '').trim() || '高雄市公有或特約停車場',
          lat,
          lng,
          availableSpaces: avail,
          totalSpaces,
          fareDescription,
          serviceStatus: String(row.cate ?? '').trim() || '營業中',
          facilities,
        });
      }
    }

    const snapshot: KhLotsSnapshot = {
      lots: Array.from(byId.values()),
      fetchedAt: new Date().toISOString(),
    };
    if (snapshot.lots.length > 0) {
      khLotsLastGood = snapshot;
      khLotsCache = {
        data: snapshot,
        expiresAt: Date.now() + 30 * 1000,
      };
    }
    return snapshot;
  })();

  try {
    return await khLotsInFlight;
  } catch (err) {
    if (khLotsLastGood) {
      return khLotsLastGood;
    }
    throw err;
  } finally {
    khLotsInFlight = null;
  }
}

async function fetchKaohsiungRoadMemoMap(): Promise<Map<string, string>> {
  if (khRoadMemoCache && khRoadMemoCache.expiresAt > Date.now()) {
    return khRoadMemoCache.data;
  }
  if (khRoadMemoInFlight) {
    return khRoadMemoInFlight;
  }

  khRoadMemoInFlight = (async (): Promise<Map<string, string>> => {
    const payload = await postKaohsiungJson('/ParkingLocation/RoadSideParkingPost', 12000);
    const rows = Array.isArray(payload)
      ? payload.filter((x): x is KhRawRoad => Boolean(x && typeof x === 'object'))
      : [];
    const memoMap = new Map<string, string>();
    for (const row of rows) {
      const code = String(row.addressC ?? '').trim();
      const name = String(row.addrD ?? '').trim();
      const memo = String(row.memo ?? '').replace(/\r?\n+/g, ' ').trim();
      if (memo) {
        if (code) memoMap.set(code, memo);
        if (name) memoMap.set(name, memo);
      }
    }
    if (memoMap.size > 0) {
      khRoadMemoCache = {
        data: memoMap,
        expiresAt: Date.now() + 5 * 60 * 1000,
      };
    }
    return memoMap;
  })();

  try {
    return await khRoadMemoInFlight;
  } finally {
    khRoadMemoInFlight = null;
  }
}

function formatKaohsiungTimestamp(dtRaw: unknown, tmRaw: unknown): string | null {
  const dt = String(dtRaw ?? '').trim();
  const tm = String(tmRaw ?? '').trim();
  if (/^\d{8}$/.test(dt) && /^\d{4}$/.test(tm)) {
    return `${dt.slice(0, 4)}-${dt.slice(4, 6)}-${dt.slice(6, 8)} ${tm.slice(0, 2)}:${tm.slice(2, 4)}`;
  }
  return null;
}

async function fetchKaohsiungSmartFacilities(
  forceRefresh = false
): Promise<ParsedKhSmartStall[]> {
  if (!forceRefresh && khSmartCache && khSmartCache.expiresAt > Date.now()) {
    return khSmartCache.data;
  }
  if (khSmartInFlight) {
    return khSmartInFlight;
  }

  khSmartInFlight = (async (): Promise<ParsedKhSmartStall[]> => {
    const [payload, memoMap] = await Promise.all([
      postKaohsiungJson('/ParkingLocation/SmartParkingFacilitiesPost', 25000),
      fetchKaohsiungRoadMemoMap().catch(() => new Map<string, string>()),
    ]);
    const rawRows = Array.isArray(payload)
      ? payload.filter((x): x is KhRawSmartFacility => Boolean(x && typeof x === 'object'))
      : [];

    const byId = new Map<string, ParsedKhSmartStall>();
    for (const row of rawRows) {
      const machidType = Number(row.machidType);
      const upflag = Number(row.upflag);
      // Exclude payment kiosks (machidType === 2) and faulty devices (upflag === 4)
      if (machidType === 2 || upflag === 4) {
        continue;
      }

      const id = String(row.sitNum ?? '').trim();
      const lat = Number(row.position?.latitude ?? row.gpsYra);
      const lng = Number(row.position?.longitude ?? row.gpsXra);
      if (
        !id ||
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        lat < 22.3 ||
        lat > 23.5 ||
        lng < 120.0 ||
        lng > 121.1
      ) {
        continue;
      }

      const roadCode = String(row.addr_c ?? '').trim();
      const roadName = String(row.addr_d ?? '').trim() || '高雄市路邊智慧停車格';
      const roadKey = roadCode || roadName;
      const stallCode = id.replace(/^SPF_/, '') || String(row.addsit ?? '').trim() || id;
      const spaceType = String(row.spaceType ?? '').trim() || '一般汽車格';
      const rawPay = String(row.pay_tp ?? '').trim();
      const roadMemo = memoMap.get(roadCode) ?? memoMap.get(roadName) ?? '';
      const payTp =
        rawPay && rawPay !== '以現場為準'
          ? rawPay
          : roadMemo || rawPay || '依現場公告費率計費';

      if (!byId.has(id)) {
        byId.set(id, {
          id,
          stallCode,
          roadKey,
          roadName,
          upflag,
          spaceType,
          payTp,
          lat,
          lng,
          updatedAt: formatKaohsiungTimestamp(row.usenowdt, row.usenowtm),
        });
      }
    }

    const parsed = Array.from(byId.values());
    if (parsed.length > 0) {
      khSmartLastGood = parsed;
      khSmartCache = {
        data: parsed,
        expiresAt: Date.now() + 45 * 1000,
      };
    }
    return parsed;
  })();

  try {
    return await khSmartInFlight;
  } catch (err) {
    if (khSmartLastGood) {
      return khSmartLastGood;
    }
    throw err;
  } finally {
    khSmartInFlight = null;
  }
}

const CHANGHUA_BASE = 'https://chpark.chcg.gov.tw';
const CHANGHUA_CAR_SPACE_TYPES = new Set([
  1, 3, 15, 17, 19, 21, 23, 25, 26, 27, 28, 29,
]);

interface ChRawParkingLot {
  carParkID?: string | null;
  carParkName?: string | null;
  description?: string | null;
  openingHours?: string | null;
  positionLat?: number | string | null;
  positionLon?: number | string | null;
  address?: string | null;
  fareDescription?: string | null;
  specialOfferDescription?: string | null;
  totalNum?: string | number | null;
  remaining?: string | number | null;
  updateDate?: string | null;
  serviceStatus?: string | number | null;
  parkingAvailabilities?: Array<{
    spaceType?: number | string | null;
    numberOfSpaces?: number | string | null;
    availableSpaces?: number | string | null;
  }> | null;
}

interface ParsedChParkingLot {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  availableSpaces: number;
  totalSpaces: number | null;
  fareDescription: string;
  updatedAt: string | null;
  facilities?: ParkingFacilities;
  availableFacilities?: ParkingFacilities;
  unavailableFacilities?: ParkingFacilities;
}

interface ChRawSmartFacility {
  realTimeParkingSpaceInfoId?: string | null;
  billSegment?: string | null;
  parkingSpaceCode?: string | null;
  longitude?: string | number | null;
  latitude?: string | number | null;
  parkingSpaceType?: string | number | null;
  status?: string | number | null;
  hour?: string | null;
  rate?: string | null;
  description?: string | null;
  created?: string | null;
}

interface ParsedChSmartStall {
  id: string;
  stallCode: string;
  roadName: string;
  spaceTypeCode: string;
  spaceTypeLabel: string;
  status: 'available' | 'occupied' | 'unknown';
  statusLabel: string;
  fareDescription: string;
  lat: number;
  lng: number;
  updatedAt: string | null;
}

interface ChRawRoad {
  billSegmentId?: string | null;
  billingArea?: string | null;
  billSegmentName?: string | null;
  billTime?: string | null;
  billRate?: string | null;
  totalCount?: string | number | null;
  useRate?: string | number | null;
  wkt?: Array<{ sort?: number; lat?: number | string; lng?: number | string }> | null;
}

interface ParsedChRoadSegment {
  id: string;
  name: string;
  paths: Array<Array<{ lat: number; lng: number }>>;
  availableSpaces: number | null;
  totalSpaces: number | null;
  fareDescription: string;
}

let chLotsCache: CacheEntry<ParsedChParkingLot[]> | null = null;
let chLotsInFlight: Promise<ParsedChParkingLot[]> | null = null;
let chSmartCache: CacheEntry<ParsedChSmartStall[]> | null = null;
let chSmartInFlight: Promise<ParsedChSmartStall[]> | null = null;
let chRoadsCache: CacheEntry<ParsedChRoadSegment[]> | null = null;
let chRoadsInFlight: Promise<ParsedChRoadSegment[]> | null = null;

async function postChanghuaJson(endpoint: string, timeoutMs = 15000): Promise<unknown> {
  const resp = await fetch(`${CHANGHUA_BASE}${endpoint}`, {
    method: 'POST',
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      Accept: 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
      'Content-Length': '0',
      'User-Agent': 'ParkPulseTW/1.0',
    },
  });
  if (!resp.ok) {
    throw new Error(`彰化縣路邊停車網 API 回應錯誤 (${resp.status})`);
  }
  const rawText = await resp.text();
  if (rawText.trimStart().startsWith('<')) {
    throw new Error('彰化縣路邊停車網暫時回傳非 JSON 資料，請稍後重試');
  }
  return JSON.parse(rawText) as unknown;
}

async function fetchChanghuaLots(): Promise<ParsedChParkingLot[]> {
  if (chLotsCache && chLotsCache.expiresAt > Date.now()) {
    return chLotsCache.data;
  }
  if (chLotsInFlight) {
    return chLotsInFlight;
  }

  chLotsInFlight = (async (): Promise<ParsedChParkingLot[]> => {
    const payload = await postChanghuaJson('/ParkingLocation/ParkingLotPost', 12000);
    const rawRows = Array.isArray(payload)
      ? payload.filter((x): x is ChRawParkingLot => Boolean(x && typeof x === 'object'))
      : [];

    const byId = new Map<string, ParsedChParkingLot>();
    for (const row of rawRows) {
      const status = String(row.serviceStatus ?? '1').trim();
      if (status === '0' || status === '2') continue;

      const id = String(row.carParkID ?? '').trim();
      const name = String(row.carParkName ?? '').trim();
      const lat = Number(row.positionLat);
      const lng = Number(row.positionLon);
      if (
        !id ||
        !name ||
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        lat < 23.7 ||
        lat > 24.3 ||
        lng < 120.2 ||
        lng > 120.8
      ) {
        continue;
      }

      let carTotal = 0;
      let carAvail = 0;
      let hasCarAvail = false;
      let chHasWomen = false;
      let chHasDisabled = false;
      let chHasCharging = false;
      let chHasTruck = false;
      let chAvailWomen = false;
      let chAvailDisabled = false;
      let chAvailCharging = false;
      let chAvailTruck = false;
      let chZeroWomen = false;
      let chZeroDisabled = false;
      let chZeroCharging = false;
      let chZeroTruck = false;
      if (Array.isArray(row.parkingAvailabilities)) {
        for (const av of row.parkingAvailabilities) {
          const st = Number(av.spaceType);
          const nTotal = Number(av.numberOfSpaces);
          const nAvail = Number(av.availableSpaces);
          const hasAny =
            (Number.isFinite(nTotal) && nTotal > 0) ||
            (Number.isFinite(nAvail) && nAvail > 0);
          const hasAvail = Number.isFinite(nAvail) && nAvail > 0;
          const isConfirmedZero =
            Number.isFinite(nTotal) && nTotal > 0 && Number.isFinite(nAvail) && nAvail === 0;
          if (hasAny) {
            if (st === 7 || st === 8) chHasWomen = true;
            if (st === 9) chHasDisabled = true;
            if (st === 11) chHasCharging = true;
            if (st === 6 || st === 14) chHasTruck = true;
          }
          if (hasAvail) {
            if (st === 7 || st === 8) chAvailWomen = true;
            if (st === 9) chAvailDisabled = true;
            if (st === 11) chAvailCharging = true;
            if (st === 6 || st === 14) chAvailTruck = true;
          }
          if (isConfirmedZero) {
            if (st === 7 || st === 8) chZeroWomen = true;
            if (st === 9) chZeroDisabled = true;
            if (st === 11) chZeroCharging = true;
            if (st === 6 || st === 14) chZeroTruck = true;
          }
          if (!CHANGHUA_CAR_SPACE_TYPES.has(st)) continue;
          if (Number.isFinite(nTotal) && nTotal > 0) {
            carTotal += nTotal;
          }
          if (Number.isFinite(nAvail) && nAvail >= 0) {
            carAvail += nAvail;
            hasCarAvail = true;
          }
        }
      }

      const remainingRaw = Number(row.remaining);
      const avail = hasCarAvail
        ? carAvail
        : Number.isFinite(remainingRaw) && remainingRaw >= 0
          ? remainingRaw
          : -1;
      if (avail <= 0) continue;

      const totalNumRaw = Number(row.totalNum);
      const totalSpaces =
        carTotal > 0
          ? carTotal
          : Number.isFinite(totalNumRaw) && totalNumRaw > 0
            ? totalNumRaw
            : null;

      const fareDesc = String(row.fareDescription ?? '').trim();
      const hours = String(row.openingHours ?? '').trim();
      const fareDescription = fareDesc
        ? hours && hours !== '-' && !fareDesc.includes(hours)
          ? `${fareDesc} (${hours})`
          : fareDesc
        : hours && hours !== '-'
          ? hours
          : '依現場公告費率計費';

      const updatedAt =
        typeof row.updateDate === 'string' && row.updateDate.trim()
          ? row.updateDate.trim()
          : null;

      const facilities = mergeFacilities(
        {
          charging: chHasCharging,
          women: chHasWomen,
          disabled: chHasDisabled,
          truck: chHasTruck,
        },
        detectFacilitiesFromTexts(
          name,
          row.description,
          fareDesc,
          row.specialOfferDescription
        )
      );

      const availableFacilities = normalizeFacilities({
        charging: chAvailCharging,
        women: chAvailWomen,
        disabled: chAvailDisabled,
        truck: chAvailTruck,
      });

      const unavailableFacilities = normalizeFacilities({
        charging: chHasCharging && !chAvailCharging && chZeroCharging,
        women: chHasWomen && !chAvailWomen && chZeroWomen,
        disabled: chHasDisabled && !chAvailDisabled && chZeroDisabled,
        truck: chHasTruck && !chAvailTruck && chZeroTruck,
      });

      if (!byId.has(id)) {
        byId.set(id, {
          id,
          name,
          address: String(row.address ?? '').trim() || '彰化縣路外停車場',
          lat,
          lng,
          availableSpaces: avail,
          totalSpaces,
          fareDescription,
          updatedAt,
          facilities,
          availableFacilities,
          unavailableFacilities,
        });
      }
    }

    const parsed = Array.from(byId.values());
    if (parsed.length > 0) {
      chLotsCache = {
        data: parsed,
        expiresAt: Date.now() + 30 * 1000,
      };
    }
    return parsed;
  })();

  try {
    return await chLotsInFlight;
  } finally {
    chLotsInFlight = null;
  }
}

async function fetchChanghuaSmartFacilities(): Promise<ParsedChSmartStall[]> {
  if (chSmartCache && chSmartCache.expiresAt > Date.now()) {
    return chSmartCache.data;
  }
  if (chSmartInFlight) {
    return chSmartInFlight;
  }

  chSmartInFlight = (async (): Promise<ParsedChSmartStall[]> => {
    const payload = await postChanghuaJson('/ParkingLocation/SmartParkingFacilitiesPost', 15000);
    const rawRows = Array.isArray(payload)
      ? payload.filter((x): x is ChRawSmartFacility => Boolean(x && typeof x === 'object'))
      : [];

    const typeLabelMap: Record<string, string> = {
      '1': '一般車格',
      '2': '卸貨車格',
      '3': '身障車格',
      '4': '婦幼車格',
      '5': '電動充電專用格',
    };

    const byId = new Map<string, ParsedChSmartStall>();
    for (const row of rawRows) {
      const spaceTypeCode = String(row.parkingSpaceType ?? '1').trim() || '1';
      // Exclude payment kiosks (6), charging piles (7), time-restricted no-parking zones (8)
      if (spaceTypeCode === '6' || spaceTypeCode === '7' || spaceTypeCode === '8') {
        continue;
      }

      const rawStatus = String(row.status ?? '').trim();
      // Exclude disabled/maintenance stalls (status === '2') from map
      if (rawStatus === '2') {
        continue;
      }

      const id = String(row.realTimeParkingSpaceInfoId ?? '').trim();
      const lat = Number(String(row.latitude ?? '').trim());
      const lng = Number(String(row.longitude ?? '').trim());
      if (
        !id ||
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        lat < 23.7 ||
        lat > 24.3 ||
        lng < 120.2 ||
        lng > 120.8
      ) {
        continue;
      }

      const roadName = String(row.billSegment ?? '').trim() || '彰化縣路邊停車格';
      const stallCode =
        String(row.parkingSpaceCode ?? '').trim() || id.replace(/^SP_/, '') || id;
      const spaceTypeLabel = typeLabelMap[spaceTypeCode] ?? '一般車格';

      let status: 'available' | 'occupied' | 'unknown' = 'unknown';
      let statusLabel = '依現場為準/靜態（彰化縣路邊停車網）';
      if (rawStatus === '0') {
        status = 'available';
        statusLabel = '動態空位（彰化縣路邊停車網）';
      } else if (rawStatus === '1') {
        status = 'occupied';
        statusLabel = '動態已佔用（彰化縣路邊停車網）';
      }

      const rate = String(row.rate ?? '').trim();
      const hour = String(row.hour ?? '').trim();
      const fareDescription = rate
        ? hour
          ? `${rate} (${hour})`
          : rate
        : hour || '依路段公告費率計費';
      const updatedAt =
        typeof row.created === 'string' && row.created.trim() ? row.created.trim() : null;

      if (!byId.has(id)) {
        byId.set(id, {
          id,
          stallCode,
          roadName,
          spaceTypeCode,
          spaceTypeLabel,
          status,
          statusLabel,
          fareDescription,
          lat,
          lng,
          updatedAt,
        });
      }
    }

    const parsed = Array.from(byId.values());
    if (parsed.length > 0) {
      chSmartCache = {
        data: parsed,
        expiresAt: Date.now() + 45 * 1000,
      };
    }
    return parsed;
  })();

  try {
    return await chSmartInFlight;
  } finally {
    chSmartInFlight = null;
  }
}

async function fetchChanghuaRoads(): Promise<ParsedChRoadSegment[]> {
  if (chRoadsCache && chRoadsCache.expiresAt > Date.now()) {
    return chRoadsCache.data;
  }
  if (chRoadsInFlight) {
    return chRoadsInFlight;
  }

  chRoadsInFlight = (async (): Promise<ParsedChRoadSegment[]> => {
    const payload = await postChanghuaJson('/ParkingLocation/RoadSideParkingPost', 12000);
    const rawRows = Array.isArray(payload)
      ? payload.filter((x): x is ChRawRoad => Boolean(x && typeof x === 'object'))
      : [];

    const parsed: ParsedChRoadSegment[] = [];
    const seenIds = new Set<string>();
    for (const row of rawRows) {
      const id = String(row.billSegmentId ?? '').trim();
      const area = String(row.billingArea ?? '').trim();
      const segName = String(row.billSegmentName ?? '').trim();
      if (!id || !segName || seenIds.has(id)) continue;

      const wktPts = Array.isArray(row.wkt)
        ? [...row.wkt].sort((a, b) => Number(a.sort ?? 0) - Number(b.sort ?? 0))
        : [];
      const line: Array<{ lat: number; lng: number }> = [];
      for (const pt of wktPts) {
        const pLat = Number(pt.lat);
        const pLng = Number(pt.lng);
        if (
          Number.isFinite(pLat) &&
          Number.isFinite(pLng) &&
          pLat >= 23.7 &&
          pLat <= 24.3 &&
          pLng >= 120.2 &&
          pLng <= 120.8
        ) {
          line.push({ lat: pLat, lng: pLng });
        }
      }
      if (line.length === 0) continue;

      seenIds.add(id);
      const totalRaw = Number(row.totalCount);
      const totalSpaces = Number.isFinite(totalRaw) && totalRaw > 0 ? totalRaw : null;
      const useRate = Number(row.useRate);
      const availableSpaces =
        totalSpaces !== null && Number.isFinite(useRate) && useRate >= 0 && useRate <= 100
          ? Math.max(0, Math.round(totalSpaces * (1 - useRate / 100)))
          : null;

      const rate = String(row.billRate ?? '').trim();
      const time = String(row.billTime ?? '').trim();
      const fareDescription = rate
        ? time
          ? `${rate} (${time})`
          : rate
        : time || '依路段公告費率計費';

      parsed.push({
        id,
        name: area ? `${area}-${segName}` : segName,
        paths: [line],
        availableSpaces,
        totalSpaces,
        fareDescription,
      });
    }

    if (parsed.length > 0) {
      chRoadsCache = {
        data: parsed,
        expiresAt: Date.now() + 5 * 60 * 1000,
      };
    }
    return parsed;
  })();

  try {
    return await chRoadsInFlight;
  } finally {
    chRoadsInFlight = null;
  }
}

const TAICHUNG_BASE = 'https://motoretag.taichung.gov.tw/DataAPI';
const TAICHUNG_ATIS_BASE = 'https://e-traffic.taichung.gov.tw/ATIS_TCC/api';

interface TaichungRawStaticLot {
  ID?: string | number | null;
  Position?: string | null;
  X?: number | string | null;
  Y?: number | string | null;
  AvailableCarRGB?: string | null;
  TotalCar?: number | string | null;
  EvTotal?: number | string | null;
  TotalMotor?: number | string | null;
}

interface ParsedTaichungStaticLot {
  id: string;
  name: string;
  lat: number;
  lng: number;
  availableCarRgb: string;
  totalCar: number | null;
  evTotal: number;
  totalMotor: number;
}

interface TaichungRawLotDetail {
  ID?: string | number | null;
  CName?: string | null;
  CAddress?: string | null;
  ServiceTime?: string | null;
  PayEX?: string | null;
  Description?: string | null;
  AlertMessage?: string | null;
  TotalCar?: number | string | null;
  AvailableCar?: number | string | null;
  TotalMotor?: number | string | null;
  AvailableMotor?: number | string | null;
  EvTotal?: number | string | null;
  AvailableEv?: number | string | null;
  EVChargingRate?: string | null;
  ChargingSpec?: string | null;
  Updatetime?: string | null;
  X?: number | string | null;
  Y?: number | string | null;
}

interface ParsedTaichungLotDetail {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  availableSpaces: number;
  totalSpaces: number | null;
  chargingAvailableSpaces: number | null;
  chargingTotalSpaces: number | null;
  chargingRate: string | null;
  chargingSpec: string | null;
  fareDescription: string;
  updatedAt: string | null;
  facilities?: ParkingFacilities;
  availableFacilities?: ParkingFacilities;
  unavailableFacilities?: ParkingFacilities;
}

interface TaichungRawStreetStall {
  Section_ID?: string | null;
  PS_ID?: string | null;
  PS_type?: string | number | null;
  PS_Lat?: string | number | null;
  PS_Lng?: string | number | null;
  status?: number | string | null;
}

interface ParsedTaichungStreetStall {
  sectionId: string;
  psId: string;
  psType: string;
  lat: number;
  lng: number;
  status: 0 | 1;
}

interface TaichungAtisRawSectionStall {
  Section_ID?: string | null;
  PS_ID?: string | null;
  Section?: string | null;
  Status?: string | number | null;
  X?: number | string | null; // longitude in Taichung ATIS_TCC
  Y?: number | string | null; // latitude in Taichung ATIS_TCC
  Note?: string | null;
  Updatetime?: string | null;
}

interface ParsedTaichungAtisStall {
  sectionId: string;
  psId: string;
  section: string;
  status: 'available' | 'occupied' | 'unknown';
  lat: number;
  lng: number;
  note: string;
  updatedAt: string | null;
}

interface TaichungRawSectionDetail {
  section?: string | null;
  Section_ID?: string | null;
  PS_ID?: string | null;
  PKFee_note?: string | null;
  Rate_info?: string | null;
  updatetime?: string | null;
}

interface TaichungSectionDetail {
  sectionId: string;
  roadName: string;
  fareDescription: string;
  updatedAt: string | null;
}

let taichungOffStaticCache: CacheEntry<ParsedTaichungStaticLot[]> | null = null;
let taichungOffStaticInFlight: Promise<ParsedTaichungStaticLot[]> | null = null;
const taichungLotDetailCache = new Map<string, CacheEntry<ParsedTaichungLotDetail | null>>();
let taichungStallsCache: CacheEntry<ParsedTaichungStreetStall[]> | null = null;
let taichungStallsInFlight: Promise<ParsedTaichungStreetStall[]> | null = null;
const taichungAtisSectionCache = new Map<string, CacheEntry<ParsedTaichungAtisStall[]>>();
const taichungSectionDetailCache = new Map<string, CacheEntry<TaichungSectionDetail>>();
const taichungSectionStaticFallback = new Map<
  string,
  { roadName: string; fareDescription: string }
>();

async function fetchTaichungJson(endpoint: string, timeoutMs = 12000): Promise<unknown> {
  const resp = await fetch(`${TAICHUNG_BASE}${endpoint}`, {
    method: 'GET',
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      Accept: 'application/json',
      'User-Agent': 'ParkPulseTW/1.0',
    },
  });
  if (!resp.ok) {
    throw new Error(`臺中交通網 API 回應錯誤 (${resp.status})`);
  }
  const rawText = await resp.text();
  if (rawText.trimStart().startsWith('<')) {
    throw new Error('臺中交通網暫時回傳非 JSON 資料，請稍後重試');
  }
  return JSON.parse(rawText) as unknown;
}

async function fetchTaichungOffStreetStatic(): Promise<ParsedTaichungStaticLot[]> {
  if (taichungOffStaticCache && taichungOffStaticCache.expiresAt > Date.now()) {
    return taichungOffStaticCache.data;
  }
  if (taichungOffStaticInFlight) {
    return taichungOffStaticInFlight;
  }

  taichungOffStaticInFlight = (async (): Promise<ParsedTaichungStaticLot[]> => {
    const payload = await fetchTaichungJson('/api/ParkingAPIV2', 12000);
    const rawRows = Array.isArray(payload)
      ? payload.filter((x): x is TaichungRawStaticLot => Boolean(x && typeof x === 'object'))
      : [];

    const byId = new Map<string, ParsedTaichungStaticLot>();
    for (const row of rawRows) {
      const id = String(row.ID ?? '').trim();
      const name = String(row.Position ?? '').trim();
      const lat = Number(row.Y);
      const lng = Number(row.X);
      if (
        !id ||
        !name ||
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        lat < 23.9 ||
        lat > 24.5 ||
        lng < 120.4 ||
        lng > 121.5
      ) {
        continue;
      }
      const totalRaw = Number(row.TotalCar);
      const evRaw = Number(row.EvTotal);
      const motorRaw = Number(row.TotalMotor);
      if (!byId.has(id)) {
        byId.set(id, {
          id,
          name,
          lat,
          lng,
          availableCarRgb: String(row.AvailableCarRGB ?? '').trim().toUpperCase(),
          totalCar: Number.isFinite(totalRaw) && totalRaw > 0 ? totalRaw : null,
          evTotal: Number.isFinite(evRaw) && evRaw > 0 ? Math.floor(evRaw) : 0,
          totalMotor: Number.isFinite(motorRaw) && motorRaw > 0 ? Math.floor(motorRaw) : 0,
        });
      }
    }

    const parsed = Array.from(byId.values());
    if (parsed.length > 0) {
      taichungOffStaticCache = {
        data: parsed,
        expiresAt: Date.now() + 5 * 60 * 1000,
      };
    }
    return parsed;
  })();

  try {
    return await taichungOffStaticInFlight;
  } finally {
    taichungOffStaticInFlight = null;
  }
}

async function fetchTaichungLotDetails(
  ids: string[],
  options?: { includeFullCarLots?: boolean }
): Promise<ParsedTaichungLotDetail[]> {
  const includeFullCarLots = Boolean(options?.includeFullCarLots);
  const uniqueIds = Array.from(new Set(ids.map((id) => id.trim()).filter(Boolean)));
  if (uniqueIds.length === 0) return [];

  const now = Date.now();
  const results: ParsedTaichungLotDetail[] = [];
  const missingIds: string[] = [];

  for (const id of uniqueIds) {
    const cached = taichungLotDetailCache.get(id);
    if (cached && cached.expiresAt > now) {
      if (cached.data && (includeFullCarLots || cached.data.availableSpaces > 0)) {
        results.push(cached.data);
      }
    } else {
      missingIds.push(id);
    }
  }

  for (let i = 0; i < missingIds.length; i += 50) {
    const batch = missingIds.slice(i, i + 50);
    const payload = await fetchTaichungJson(
      `/api/ParkingListAPIV2?id=${encodeURIComponent(batch.join(','))}`,
      12000
    );
    const rows = Array.isArray(payload)
      ? payload.filter((x): x is TaichungRawLotDetail => Boolean(x && typeof x === 'object'))
      : [];

    const batchExpiry = Date.now() + 30 * 1000;
    const seenBatchIds = new Set<string>();

    for (const row of rows) {
      const id = String(row.ID ?? '').trim();
      const name = String(row.CName ?? '').trim();
      const lat = Number(row.Y);
      const lng = Number(row.X);
      const avail = Number(row.AvailableCar);
      if (!id) continue;
      seenBatchIds.add(id);

      if (
        !name ||
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        lat < 23.9 ||
        lat > 24.5 ||
        lng < 120.4 ||
        lng > 121.5
      ) {
        taichungLotDetailCache.set(id, { data: null, expiresAt: batchExpiry });
        continue;
      }

      const evTotalNum = Number(row.EvTotal);
      const evAvailRaw =
        row.AvailableEv !== null &&
        row.AvailableEv !== undefined &&
        String(row.AvailableEv).trim() !== ''
          ? Number(row.AvailableEv)
          : NaN;
      const chargingTotalSpaces =
        Number.isFinite(evTotalNum) && evTotalNum > 0 ? Math.floor(evTotalNum) : null;
      const chargingAvailableSpaces =
        Number.isFinite(evAvailRaw) && evAvailRaw >= 0 ? Math.floor(evAvailRaw) : null;

      const availableSpaces = Number.isFinite(avail) && avail > 0 ? Math.floor(avail) : 0;
      if (availableSpaces <= 0 && chargingAvailableSpaces === null) {
        taichungLotDetailCache.set(id, { data: null, expiresAt: batchExpiry });
        continue;
      }

      const totalRaw = Number(row.TotalCar);
      const totalSpaces = Number.isFinite(totalRaw) && totalRaw > 0 ? totalRaw : null;
      const payEx = String(row.PayEX ?? '').replace(/\r?\n+/g, ' ').trim();
      const serviceTime = String(row.ServiceTime ?? '').trim();
      const fareDescription = payEx
        ? serviceTime && !payEx.includes(serviceTime)
          ? `${payEx} (${serviceTime})`
          : payEx
        : serviceTime || '依現場公告費率計費';
      const updatedAt =
        typeof row.Updatetime === 'string' && row.Updatetime.trim()
          ? row.Updatetime.trim()
          : null;

      const motorTotalNum = Number(row.TotalMotor);
      const motorAvailRaw =
        row.AvailableMotor !== null &&
        row.AvailableMotor !== undefined &&
        String(row.AvailableMotor).trim() !== ''
          ? Number(row.AvailableMotor)
          : NaN;

      const facilities = mergeFacilities(
        {
          charging:
            (chargingTotalSpaces ?? 0) > 0 ||
            (chargingAvailableSpaces ?? -1) >= 0 ||
            Boolean((row.ChargingSpec ?? '').trim()) ||
            Boolean((row.EVChargingRate ?? '').trim()),
          motorcycle:
            (Number.isFinite(motorTotalNum) && motorTotalNum > 0) ||
            (Number.isFinite(motorAvailRaw) && motorAvailRaw >= 0),
        },
        detectFacilitiesFromTexts(name, row.Description, payEx, row.AlertMessage)
      );

      const availableFacilities = normalizeFacilities({
        charging: (chargingAvailableSpaces ?? -1) > 0,
        motorcycle: Number.isFinite(motorAvailRaw) && motorAvailRaw > 0,
      });
      const unavailableFacilities = normalizeFacilities({
        charging: (chargingTotalSpaces ?? 0) > 0 && chargingAvailableSpaces === 0,
        motorcycle:
          Number.isFinite(motorTotalNum) &&
          motorTotalNum > 0 &&
          Number.isFinite(motorAvailRaw) &&
          motorAvailRaw === 0,
      });

      const parsedLot: ParsedTaichungLotDetail = {
        id,
        name,
        address: String(row.CAddress ?? '').trim() || '台中市路外停車場',
        lat,
        lng,
        availableSpaces,
        totalSpaces,
        chargingAvailableSpaces,
        chargingTotalSpaces,
        chargingRate: String(row.EVChargingRate ?? '').trim() || null,
        chargingSpec: String(row.ChargingSpec ?? '').trim() || null,
        fareDescription,
        updatedAt,
        facilities,
        availableFacilities,
        unavailableFacilities,
      };
      taichungLotDetailCache.set(id, { data: parsedLot, expiresAt: batchExpiry });
      if (includeFullCarLots || parsedLot.availableSpaces > 0) {
        results.push(parsedLot);
      }
    }

    for (const reqId of batch) {
      if (!seenBatchIds.has(reqId)) {
        taichungLotDetailCache.set(reqId, { data: null, expiresAt: batchExpiry });
      }
    }
  }

  return results;
}

async function fetchTaichungAtisSectionStalls(
  lat: number,
  lng: number,
  radiusMeters: number
): Promise<ParsedTaichungAtisStall[]> {
  const clampedRadius = Math.min(2500, Math.max(300, Math.round(radiusMeters)));
  const cacheKey = `${lat.toFixed(3)}:${lng.toFixed(3)}:${Math.ceil(clampedRadius / 200) * 200}`;
  const cached = taichungAtisSectionCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  const resp = await fetch(
    `${TAICHUNG_ATIS_BASE}/ParkingSectionAPI/${lng.toFixed(6)}/${lat.toFixed(6)}/${clampedRadius}`,
    {
      signal: AbortSignal.timeout(10000),
      headers: {
        Accept: 'application/json',
        'User-Agent': 'ParkPulseTW/1.0',
      },
    }
  );
  if (!resp.ok) {
    throw new Error(`台中交通網 ATIS 路邊車格 API 回應錯誤 (${resp.status})`);
  }
  const rawText = await resp.text();
  if (rawText.trimStart().startsWith('<')) {
    throw new Error('台中交通網 ATIS 路邊車格暫時回傳非 JSON 資料');
  }
  const data = JSON.parse(rawText) as unknown;
  const rows = Array.isArray(data)
    ? data.filter((x): x is TaichungAtisRawSectionStall => Boolean(x && typeof x === 'object'))
    : [];

  const byKey = new Map<string, ParsedTaichungAtisStall>();
  for (const row of rows) {
    const sectionId = String(row.Section_ID ?? '').trim();
    const psId = String(row.PS_ID ?? '').trim();
    const section = String(row.Section ?? '').trim();
    // Taichung ATIS_TCC returns X = longitude, Y = latitude
    const sLng = Number(row.X);
    const sLat = Number(row.Y);
    if (
      !sectionId ||
      !psId ||
      !Number.isFinite(sLat) ||
      !Number.isFinite(sLng) ||
      sLat < 23.9 ||
      sLat > 24.5 ||
      sLng < 120.4 ||
      sLng > 121.5
    ) {
      continue;
    }
    const statusStr = String(row.Status ?? '').trim();
    if (statusStr !== '0' && statusStr !== '1') continue;
    const key = `${sectionId}:${psId}`;
    if (!byKey.has(key)) {
      byKey.set(key, {
        sectionId,
        psId,
        section: section || `路段 ${sectionId}`,
        status: statusStr === '0' ? 'available' : 'occupied',
        lat: sLat,
        lng: sLng,
        note: String(row.Note ?? '').replace(/_/g, '，').trim(),
        updatedAt:
          typeof row.Updatetime === 'string' && row.Updatetime.trim()
            ? row.Updatetime.trim()
            : null,
      });
    }
  }

  const parsed = Array.from(byKey.values());
  if (taichungAtisSectionCache.size > 80) {
    const oldest = taichungAtisSectionCache.keys().next().value;
    if (oldest) taichungAtisSectionCache.delete(oldest);
  }
  taichungAtisSectionCache.set(cacheKey, {
    data: parsed,
    expiresAt: Date.now() + 25 * 1000,
  });
  return parsed;
}

async function fetchTaichungOnStreetStalls(): Promise<ParsedTaichungStreetStall[]> {
  if (taichungStallsCache && taichungStallsCache.expiresAt > Date.now()) {
    return taichungStallsCache.data;
  }
  if (taichungStallsInFlight) {
    return taichungStallsInFlight;
  }

  taichungStallsInFlight = (async (): Promise<ParsedTaichungStreetStall[]> => {
    const payload = await fetchTaichungJson('/api/ParkingStreetAPI', 15000);
    const rawRows = Array.isArray(payload)
      ? payload.filter((x): x is TaichungRawStreetStall => Boolean(x && typeof x === 'object'))
      : [];

    const byKey = new Map<string, ParsedTaichungStreetStall>();
    for (const row of rawRows) {
      const statusNum = Number(row.status);
      // Skip faulty sensors (status === 2) or non-binary statuses
      if (statusNum !== 0 && statusNum !== 1) {
        continue;
      }

      const sectionId = String(row.Section_ID ?? '').trim();
      const psId = String(row.PS_ID ?? '').trim();
      const lat = Number(row.PS_Lat);
      const lng = Number(row.PS_Lng);
      if (
        !sectionId ||
        !psId ||
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        lat < 23.9 ||
        lat > 24.5 ||
        lng < 120.4 ||
        lng > 121.5
      ) {
        continue;
      }

      const key = `${sectionId}:${psId}`;
      if (!byKey.has(key)) {
        byKey.set(key, {
          sectionId,
          psId,
          psType: String(row.PS_type ?? '0').trim() || '0',
          lat,
          lng,
          status: statusNum,
        });
      }
    }

    const parsed = Array.from(byKey.values());
    if (parsed.length > 0) {
      taichungStallsCache = {
        data: parsed,
        expiresAt: Date.now() + 45 * 1000,
      };
    }
    return parsed;
  })();

  try {
    return await taichungStallsInFlight;
  } finally {
    taichungStallsInFlight = null;
  }
}

async function fetchTaichungSectionDetails(
  pairs: Array<{ sectionId: string; psId: string }>
): Promise<Map<string, TaichungSectionDetail>> {
  const result = new Map<string, TaichungSectionDetail>();
  const now = Date.now();
  const uncached: Array<{ sectionId: string; psId: string }> = [];
  const seenSec = new Set<string>();

  for (const pair of pairs) {
    if (!pair.sectionId || seenSec.has(pair.sectionId)) continue;
    seenSec.add(pair.sectionId);
    const cached = taichungSectionDetailCache.get(pair.sectionId);
    if (cached && cached.expiresAt > now) {
      result.set(pair.sectionId, cached.data);
    } else {
      uncached.push(pair);
    }
  }

  const batch = uncached.slice(0, 18);
  await Promise.allSettled(
    batch.map(async ({ sectionId, psId }) => {
      try {
        const payload = await fetchTaichungJson(
          `/api/ParkingStreetAPI/${encodeURIComponent(sectionId)}/${encodeURIComponent(psId)}`,
          8000
        );
        const rows = Array.isArray(payload)
          ? payload.filter((x): x is TaichungRawSectionDetail => Boolean(x && typeof x === 'object'))
          : [];
        const first = rows[0];
        if (!first) return;

        const roadName =
          String(first.section ?? '').trim() ||
          taichungSectionStaticFallback.get(sectionId)?.roadName ||
          `路段 ${sectionId}`;
        const rawFee = String(first.PKFee_note ?? first.Rate_info ?? '')
          .replace(/_/g, '，')
          .trim();
        const fareDescription =
          rawFee ||
          taichungSectionStaticFallback.get(sectionId)?.fareDescription ||
          '依台中市路邊停車公告費率計費';
        const updatedAt =
          typeof first.updatetime === 'string' && first.updatetime.trim()
            ? first.updatetime.trim()
            : null;

        taichungSectionStaticFallback.set(sectionId, { roadName, fareDescription });
        const detail: TaichungSectionDetail = {
          sectionId,
          roadName,
          fareDescription,
          updatedAt,
        };
        taichungSectionDetailCache.set(sectionId, {
          data: detail,
          expiresAt: Date.now() + 45 * 1000,
        });
        result.set(sectionId, detail);
      } catch {
        const fallback = taichungSectionStaticFallback.get(sectionId);
        if (fallback) {
          result.set(sectionId, {
            sectionId,
            roadName: fallback.roadName,
            fareDescription: fallback.fareDescription,
            updatedAt: null,
          });
        }
      }
    })
  );

  return result;
}

const TAOYUAN_API_BASE = 'https://tcintgr.tycg.gov.tw/cptapi/Other/api';
// Public anonymous read token embedded in 桃園市交通資訊網 (https://tcc.tycg.gov.tw/ATISNew/)
const TAOYUAN_PUBLIC_TOKEN_QUERY = '$token=FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF';
const TAOYUAN_WHOLE_BOUNDS = {
  rightTopPoint: '121.7 25.3',
  leftBottomPoint: '120.8 24.5',
};

interface TaoyuanRawOffStreetLot {
  Id?: string | null;
  ParkId?: string | null;
  ParkName?: string | null;
  Address?: string | null;
  Introduction?: string | null;
  TotalSpace?: string | number | null;
  SurplusSpace?: string | number | null;
  ChargingSpace?: string | number | null;
  ChargingSpaces?: string | number | null;
  PayGuide?: string | null;
  Longitude?: string | number | null;
  Latitude?: string | number | null;
  UpdateTime?: string | null;
}

interface ParsedTaoyuanOffStreetLot {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  availableSpaces: number;
  totalSpaces: number | null;
  chargingAvailableSpaces: number | null;
  chargingTotalSpaces: number | null;
  fareDescription: string;
  updatedAt: string | null;
  facilities?: ParkingFacilities;
  availableFacilities?: ParkingFacilities;
}

interface TaoyuanRawRoadSideArea {
  RoadId?: string | null;
  RoadName?: string | null;
  AreaName?: string | null;
  TotalCnt?: string | number | null;
  LaveCnt?: string | number | null;
  Lon?: string | number | null;
  Lat?: string | number | null;
  PayRule?: string | null;
  UpdateTime?: string | null;
}

interface ParsedTaoyuanRoadSideArea {
  roadId: string;
  roadName: string;
  areaName: string;
  lat: number;
  lng: number;
  totalCount: number | null;
  availableCount: number;
  fareDescription: string;
  updatedAt: string | null;
}

interface TaoyuanRawSpotData {
  GdId?: string | null;
  Longitude?: string | number | null;
  Latitude?: string | number | null;
  UseType?: string | number | null;
  GdType?: string | null;
  FeeSchedule?: string | null;
}

interface TaoyuanRawRoadInfo {
  RdId?: string | null;
  RoadName?: string | null;
  RoadBegin?: string | null;
  RoadEnd?: string | null;
  TotalCount?: string | number | null;
  SurplusCount?: string | number | null;
  FeeSchedule?: string | null;
  Coordinate?: {
    Longitude?: string | number | null;
    Latitude?: string | number | null;
  } | null;
  UpdateTime?: string | null;
  spotDatas?: TaoyuanRawSpotData[] | null;
}

interface ParsedTaoyuanStall {
  id: string;
  gdId: string;
  rdId: string;
  roadDisplayName: string;
  lat: number;
  lng: number;
  status: 'available' | 'occupied' | 'unknown';
  gdType: string;
  fareDescription: string;
  updatedAt: string | null;
}

interface ParsedTaoyuanRoad {
  rdId: string;
  roadName: string;
  displayName: string;
  lat: number;
  lng: number;
  totalCount: number;
  surplusCount: number;
  fareDescription: string;
  updatedAt: string | null;
  stalls: ParsedTaoyuanStall[];
}

let taoyuanOffStreetCache: CacheEntry<ParsedTaoyuanOffStreetLot[]> | null = null;
let taoyuanOffStreetInFlight: Promise<ParsedTaoyuanOffStreetLot[]> | null = null;
let taoyuanOnStreetCache: CacheEntry<ParsedTaoyuanRoad[]> | null = null;
let taoyuanOnStreetInFlight: Promise<ParsedTaoyuanRoad[]> | null = null;
let taoyuanRoadSideAreaCache: CacheEntry<ParsedTaoyuanRoadSideArea[]> | null = null;
let taoyuanRoadSideAreaInFlight: Promise<ParsedTaoyuanRoadSideArea[]> | null = null;

function cleanTaoyuanFeeText(raw: string | null | undefined, fallback: string): string {
  const cleaned = String(raw ?? '')
    .replace(/\r?\n+/g, ' ')
    .replace(/,+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || fallback;
}

async function postTaoyuanJson(
  endpoint: string,
  body: Record<string, unknown>,
  timeoutMs = 12000
): Promise<unknown> {
  const resp = await fetch(`${TAOYUAN_API_BASE}${endpoint}?${TAOYUAN_PUBLIC_TOKEN_QUERY}`, {
    method: 'POST',
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': 'ParkPulseTW/1.0',
    },
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    throw new Error(`桃園輕鬆GO API 回應錯誤 (${resp.status})`);
  }
  const rawText = await resp.text();
  if (rawText.trimStart().startsWith('<')) {
    throw new Error('桃園輕鬆GO 暫時回傳非 JSON 資料，請稍後重試');
  }
  return JSON.parse(rawText) as unknown;
}

async function fetchTaoyuanOffStreetLots(): Promise<ParsedTaoyuanOffStreetLot[]> {
  if (taoyuanOffStreetCache && taoyuanOffStreetCache.expiresAt > Date.now()) {
    return taoyuanOffStreetCache.data;
  }
  if (taoyuanOffStreetInFlight) {
    return taoyuanOffStreetInFlight;
  }

  taoyuanOffStreetInFlight = (async (): Promise<ParsedTaoyuanOffStreetLot[]> => {
    let payload: unknown;
    try {
      payload = await postTaoyuanJson('/getRectangleParkingOutInfo', TAOYUAN_WHOLE_BOUNDS, 12000);
    } catch {
      const resp = await fetch('https://tcc.tycg.gov.tw/atisapi/DataJson/GetParkingOutList', {
        signal: AbortSignal.timeout(12000),
        headers: { Accept: 'application/json', 'User-Agent': 'ParkPulseTW/1.0' },
      });
      if (!resp.ok) {
        throw new Error(`桃園輕鬆GO 停車場清單 API 回應錯誤 (${resp.status})`);
      }
      payload = (await resp.json()) as unknown;
    }
    const rawRows = Array.isArray(payload)
      ? payload.filter((x): x is TaoyuanRawOffStreetLot => Boolean(x && typeof x === 'object'))
      : [];

    const byId = new Map<string, ParsedTaoyuanOffStreetLot>();
    for (const row of rawRows) {
      const id = String(row.ParkId ?? row.Id ?? '').trim();
      const name = String(row.ParkName ?? '').trim();
      const lat = Number(row.Latitude);
      const lng = Number(row.Longitude);
      const avail = Number(row.SurplusSpace);
      if (
        !id ||
        !name ||
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        lat < 24.5 ||
        lat > 25.3 ||
        lng < 120.8 ||
        lng > 121.7 ||
        !Number.isFinite(avail) ||
        avail < 0
      ) {
        continue;
      }

      const totalRaw = Number(row.TotalSpace);
      const totalSpaces = Number.isFinite(totalRaw) && totalRaw > 0 ? totalRaw : null;
      const rawCharge = Number(row.ChargingSpace ?? row.ChargingSpaces);
      const chargingAvailableSpaces =
        Number.isFinite(rawCharge) && rawCharge > 0 ? Math.floor(rawCharge) : null;
      const address = String(row.Address ?? '').trim() || '桃園市路外停車場';
      const fareDescription = cleanTaoyuanFeeText(
        row.PayGuide,
        '依桃園市停車場公告費率計費'
      );
      const updatedAt =
        typeof row.UpdateTime === 'string' && row.UpdateTime.trim()
          ? row.UpdateTime.trim()
          : null;

      const facilities = mergeFacilities(
        { charging: (chargingAvailableSpaces ?? 0) > 0 },
        detectFacilitiesFromTexts(name, row.Introduction, row.PayGuide)
      );
      const availableFacilities = normalizeFacilities({
        charging: (chargingAvailableSpaces ?? 0) > 0,
      });

      if (!byId.has(id)) {
        byId.set(id, {
          id,
          name,
          address,
          lat,
          lng,
          availableSpaces: Math.floor(avail),
          totalSpaces,
          chargingAvailableSpaces,
          chargingTotalSpaces: null,
          fareDescription,
          updatedAt,
          facilities,
          availableFacilities,
        });
      }
    }

    const parsed = Array.from(byId.values());
    if (parsed.length > 0) {
      taoyuanOffStreetCache = {
        data: parsed,
        expiresAt: Date.now() + 30 * 1000,
      };
    }
    return parsed;
  })();

  try {
    return await taoyuanOffStreetInFlight;
  } finally {
    taoyuanOffStreetInFlight = null;
  }
}

async function fetchTaoyuanRoadSideArea(): Promise<ParsedTaoyuanRoadSideArea[]> {
  if (taoyuanRoadSideAreaCache && taoyuanRoadSideAreaCache.expiresAt > Date.now()) {
    return taoyuanRoadSideAreaCache.data;
  }
  if (taoyuanRoadSideAreaInFlight) {
    return taoyuanRoadSideAreaInFlight;
  }

  taoyuanRoadSideAreaInFlight = (async (): Promise<ParsedTaoyuanRoadSideArea[]> => {
    const resp = await fetch(
      `https://tcintgr.tycg.gov.tw/cptapi/Parking/api/ParkingRoadSideInfoArea?$format=json&${TAOYUAN_PUBLIC_TOKEN_QUERY}`,
      {
        signal: AbortSignal.timeout(12000),
        headers: {
          Accept: 'application/json',
          'User-Agent': 'ParkPulseTW/1.0',
        },
      }
    );
    if (!resp.ok) {
      throw new Error(`桃園輕鬆GO 路邊停車區域 API 回應錯誤 (${resp.status})`);
    }
    const rawText = await resp.text();
    if (rawText.trimStart().startsWith('<')) {
      throw new Error('桃園輕鬆GO 路邊停車區域暫時回傳非 JSON 資料');
    }
    const data = JSON.parse(rawText) as unknown;
    const rows = Array.isArray(data)
      ? data.filter((x): x is TaoyuanRawRoadSideArea => Boolean(x && typeof x === 'object'))
      : [];

    const byKey = new Map<string, ParsedTaoyuanRoadSideArea>();
    for (const row of rows) {
      const roadId = String(row.RoadId ?? '').trim();
      const roadName = String(row.RoadName ?? '').trim();
      const areaName = String(row.AreaName ?? '').trim();
      const avail = Number(row.LaveCnt);
      // Guard against swapped Lon/Lat in tycg Parking APIs
      const rawA = Number(row.Lat);
      const rawB = Number(row.Lon);
      let lat = rawA;
      let lng = rawB;
      if (rawA > 100 && rawB < 30) {
        lat = rawB;
        lng = rawA;
      }
      if (
        !roadName ||
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        lat < 24.5 ||
        lat > 25.3 ||
        lng < 120.8 ||
        lng > 121.7 ||
        !Number.isFinite(avail) ||
        avail <= 0
      ) {
        continue;
      }
      const totalRaw = Number(row.TotalCnt);
      const key = roadId || `${areaName}:${roadName}`;
      if (!byKey.has(key)) {
        byKey.set(key, {
          roadId: key,
          roadName,
          areaName,
          lat,
          lng,
          totalCount: Number.isFinite(totalRaw) && totalRaw > 0 ? Math.floor(totalRaw) : null,
          availableCount: Math.floor(avail),
          fareDescription: cleanTaoyuanFeeText(row.PayRule, '依桃園市路邊停車公告費率計費'),
          updatedAt:
            typeof row.UpdateTime === 'string' && row.UpdateTime.trim()
              ? row.UpdateTime.trim()
              : null,
        });
      }
    }

    const parsed = Array.from(byKey.values());
    if (parsed.length > 0) {
      taoyuanRoadSideAreaCache = {
        data: parsed,
        expiresAt: Date.now() + 30 * 1000,
      };
    }
    return parsed;
  })();

  try {
    return await taoyuanRoadSideAreaInFlight;
  } finally {
    taoyuanRoadSideAreaInFlight = null;
  }
}

interface TdxEvStationLiveSummary {
  stationId: string;
  availableSpaces: number;
  totalSpaces: number;
  updatedAt: string | null;
}

const tdxEvLiveCache = new Map<string, CacheEntry<Map<string, TdxEvStationLiveSummary>>>();

async function fetchTdxEvConnectorLiveStatus(
  city: string
): Promise<Map<string, TdxEvStationLiveSummary>> {
  const cached = tdxEvLiveCache.get(city);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  const creds = getActiveCredentials();
  if (!creds) {
    return new Map();
  }

  try {
    const token = await fetchTdxAccessToken(creds.clientId, creds.clientSecret);
    const resp = await fetch(
      `https://tdx.transportdata.tw/api/basic/v1/EV/ConnectorLiveStatus/City/${encodeURIComponent(city)}?$format=JSON`,
      {
        signal: AbortSignal.timeout(10000),
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        },
      }
    );
    if (!resp.ok) {
      return new Map();
    }
    const payload = (await resp.json()) as
      | { ConnectorLiveStatusList?: unknown[] }
      | unknown[];
    const rows = Array.isArray(payload)
      ? payload
      : Array.isArray((payload as { ConnectorLiveStatusList?: unknown[] })?.ConnectorLiveStatusList)
        ? (payload as { ConnectorLiveStatusList: unknown[] }).ConnectorLiveStatusList
        : [];

    const byStation = new Map<string, TdxEvStationLiveSummary>();
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object') continue;
      const rec = raw as Record<string, unknown>;
      const stationId = String(rec.StationID ?? '').trim();
      if (!stationId) continue;
      const statusRaw = rec.ConnectorStatus ?? rec.Status;
      const statusNum = Number(statusRaw);
      const isAvail = statusNum === 0;
      const updatedAt =
        typeof rec.DataCollectTime === 'string' && rec.DataCollectTime.trim()
          ? rec.DataCollectTime.trim()
          : typeof rec.UpdateTime === 'string' && rec.UpdateTime.trim()
            ? rec.UpdateTime.trim()
            : null;
      const existing = byStation.get(stationId);
      if (!existing) {
        byStation.set(stationId, {
          stationId,
          availableSpaces: isAvail ? 1 : 0,
          totalSpaces: 1,
          updatedAt,
        });
      } else {
        existing.totalSpaces += 1;
        if (isAvail) existing.availableSpaces += 1;
        if (updatedAt && (!existing.updatedAt || updatedAt > existing.updatedAt)) {
          existing.updatedAt = updatedAt;
        }
      }
    }

    tdxEvLiveCache.set(city, {
      data: byStation,
      expiresAt: Date.now() + 60 * 1000,
    });
    return byStation;
  } catch {
    return new Map();
  }
}

async function fetchTaoyuanOnStreetRoads(): Promise<ParsedTaoyuanRoad[]> {
  if (taoyuanOnStreetCache && taoyuanOnStreetCache.expiresAt > Date.now()) {
    return taoyuanOnStreetCache.data;
  }
  if (taoyuanOnStreetInFlight) {
    return taoyuanOnStreetInFlight;
  }

  taoyuanOnStreetInFlight = (async (): Promise<ParsedTaoyuanRoad[]> => {
    const payload = await postTaoyuanJson(
      '/getRectangleParkingSpotInfo',
      {
        ...TAOYUAN_WHOLE_BOUNDS,
        gdTypes: ['01', '02', '03', '04', '05', '06', '07'],
      },
      15000
    );
    const rawRows = Array.isArray(payload)
      ? payload.filter((x): x is TaoyuanRawRoadInfo => Boolean(x && typeof x === 'object'))
      : [];

    const byRoadId = new Map<string, ParsedTaoyuanRoad>();
    for (const row of rawRows) {
      const rdId = String(row.RdId ?? '').trim();
      const roadName = String(row.RoadName ?? '').trim();
      if (!rdId || !roadName) continue;

      const roadBegin = String(row.RoadBegin ?? '').trim();
      const roadEnd = String(row.RoadEnd ?? '').trim();
      const displayName =
        roadBegin && roadEnd ? `${roadName}(${roadBegin}-${roadEnd})` : roadName;
      const roadFare = cleanTaoyuanFeeText(
        row.FeeSchedule,
        '依桃園市路邊停車公告費率計費'
      );
      const updatedAt =
        typeof row.UpdateTime === 'string' && row.UpdateTime.trim()
          ? row.UpdateTime.trim()
          : null;

      const rawStalls = Array.isArray(row.spotDatas)
        ? row.spotDatas.filter((x): x is TaoyuanRawSpotData => Boolean(x && typeof x === 'object'))
        : [];
      const stalls: ParsedTaoyuanStall[] = [];
      const seenStallIds = new Set<string>();

      for (const s of rawStalls) {
        const gdId = String(s.GdId ?? '').trim();
        const sLat = Number(s.Longitude !== undefined ? s.Latitude : NaN);
        const sLng = Number(s.Longitude);
        if (
          !gdId ||
          !Number.isFinite(sLat) ||
          !Number.isFinite(sLng) ||
          sLat < 24.5 ||
          sLat > 25.3 ||
          sLng < 120.8 ||
          sLng > 121.7
        ) {
          continue;
        }
        const stallId = `${rdId}-${gdId}`;
        if (seenStallIds.has(stallId)) continue;
        seenStallIds.add(stallId);

        const useType = String(s.UseType ?? '').trim();
        const status: 'available' | 'occupied' | 'unknown' =
          useType === '0' ? 'available' : useType === '1' ? 'occupied' : 'unknown';
        const gdType = String(s.GdType ?? '01').trim() || '01';
        const stallFare = cleanTaoyuanFeeText(s.FeeSchedule, roadFare);

        stalls.push({
          id: stallId,
          gdId,
          rdId,
          roadDisplayName: displayName,
          lat: sLat,
          lng: sLng,
          status,
          gdType,
          fareDescription: stallFare,
          updatedAt,
        });
      }

      const coordLat = Number(row.Coordinate?.Latitude);
      const coordLng = Number(row.Coordinate?.Longitude);
      const hasValidRoadCoord =
        Number.isFinite(coordLat) &&
        Number.isFinite(coordLng) &&
        coordLat >= 24.5 &&
        coordLat <= 25.3 &&
        coordLng >= 120.8 &&
        coordLng <= 121.7;

      const centerLat = hasValidRoadCoord ? coordLat : stalls[0]?.lat;
      const centerLng = hasValidRoadCoord ? coordLng : stalls[0]?.lng;
      if (centerLat === undefined || centerLng === undefined) {
        continue;
      }

      const totalRaw = Number(row.TotalCount);
      const surplusRaw = Number(row.SurplusCount);
      const availableFromStalls = stalls.filter((st) => st.status === 'available').length;

      if (!byRoadId.has(rdId)) {
        byRoadId.set(rdId, {
          rdId,
          roadName,
          displayName,
          lat: centerLat,
          lng: centerLng,
          totalCount: Number.isFinite(totalRaw) && totalRaw > 0 ? Math.floor(totalRaw) : stalls.length,
          surplusCount:
            Number.isFinite(surplusRaw) && surplusRaw >= 0
              ? Math.floor(surplusRaw)
              : availableFromStalls,
          fareDescription: roadFare,
          updatedAt,
          stalls,
        });
      }
    }

    const parsed = Array.from(byRoadId.values());
    if (parsed.length > 0) {
      taoyuanOnStreetCache = {
        data: parsed,
        expiresAt: Date.now() + 45 * 1000,
      };
    }
    return parsed;
  })();

  try {
    return await taoyuanOnStreetInFlight;
  } finally {
    taoyuanOnStreetInFlight = null;
  }
}

function stripHtmlTagsAndDecode(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_m, code) => {
      const n = Number(code);
      return Number.isFinite(n) && n > 0 && n < 0x10ffff ? String.fromCharCode(n) : ' ';
    })
    .replace(/\s+/g, ' ')
    .trim();
}

function isAllowedGoogleMapsShortUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return null;
    if (parsed.hostname === 'maps.app.goo.gl') {
      return parsed.toString();
    }
    if (parsed.hostname === 'goo.gl' && parsed.pathname.startsWith('/maps/')) {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

function extractCoordsFromMapsRedirect(locationUrl: string): { lat: number; lng: number } | null {
  const candidates = [
    /!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/,
    /\/search\/(-?\d+(?:\.\d+)?),\+?(-?\d+(?:\.\d+)?)/,
    /@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/,
    /[?&]q=(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/,
  ];
  for (const regex of candidates) {
    const match = locationUrl.match(regex);
    if (!match) continue;
    const lat = Number(match[1]);
    const lng = Number(match[2]);
    if (
      Number.isFinite(lat) &&
      Number.isFinite(lng) &&
      lat >= 21.5 &&
      lat <= 26.6 &&
      lng >= 118.0 &&
      lng <= 122.2
    ) {
      return { lat, lng };
    }
  }
  return null;
}

const resolvedMapCoordsCache = new Map<string, { lat: number; lng: number } | null>();

async function resolveGoogleMapsCoords(
  rawUrl: string
): Promise<{ lat: number; lng: number } | null> {
  const safeUrl = isAllowedGoogleMapsShortUrl(rawUrl);
  if (!safeUrl) return null;

  if (resolvedMapCoordsCache.has(safeUrl)) {
    return resolvedMapCoordsCache.get(safeUrl) ?? null;
  }

  try {
    const resp = await fetch(safeUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'User-Agent': 'ParkPulseTW/1.0',
      },
      signal: AbortSignal.timeout(8000),
    });
    const locationHeader = resp.headers.get('location');
    if (!locationHeader) {
      resolvedMapCoordsCache.set(safeUrl, null);
      return null;
    }
    const coords = extractCoordsFromMapsRedirect(locationHeader);
    resolvedMapCoordsCache.set(safeUrl, coords);
    return coords;
  } catch {
    return null;
  }
}

async function resolveGoogleMapsCoordsBatch(urls: string[], concurrency = 20): Promise<void> {
  const missing = Array.from(
    new Set(
      urls
        .map((u) => isAllowedGoogleMapsShortUrl(u))
        .filter((u): u is string => u !== null)
        .filter((u) => !resolvedMapCoordsCache.has(u))
    )
  );
  if (missing.length === 0) return;

  for (let i = 0; i < missing.length; i += concurrency) {
    const chunk = missing.slice(i, i + concurrency);
    await Promise.all(chunk.map((url) => resolveGoogleMapsCoords(url)));
  }
}

function twd97ToWgs84(x: number, y: number): { lat: number; lng: number } | null {
  if (!Number.isFinite(x) || !Number.isFinite(y) || x <= 0 || y <= 0) return null;

  const a = 6378137.0;
  const b = 6356752.314245179;
  const lon0 = (121 * Math.PI) / 180;
  const k0 = 0.9999;
  const dx = 250000;
  const dy = 0;
  const e = Math.sqrt(1 - (b * b) / (a * a));
  const e2 = (e * e) / (1 - e * e);

  const adjX = x - dx;
  const adjY = y - dy;
  const M = adjY / k0;

  const mu =
    M /
    (a *
      (1 -
        Math.pow(e, 2) / 4 -
        (3 * Math.pow(e, 4)) / 64 -
        (5 * Math.pow(e, 6)) / 256));
  const e1 = (1 - Math.sqrt(1 - e * e)) / (1 + Math.sqrt(1 - e * e));

  const j1 = (3 * e1) / 2 - (27 * Math.pow(e1, 3)) / 32;
  const j2 = (21 * Math.pow(e1, 2)) / 16 - (55 * Math.pow(e1, 4)) / 32;
  const j3 = (151 * Math.pow(e1, 3)) / 96;
  const j4 = (1097 * Math.pow(e1, 4)) / 512;

  const fp =
    mu +
    j1 * Math.sin(2 * mu) +
    j2 * Math.sin(4 * mu) +
    j3 * Math.sin(6 * mu) +
    j4 * Math.sin(8 * mu);

  const sinFp = Math.sin(fp);
  const cosFp = Math.cos(fp);
  const tanFp = Math.tan(fp);

  const C1 = e2 * cosFp * cosFp;
  const T1 = tanFp * tanFp;
  const R1 = (a * (1 - e * e)) / Math.pow(1 - e * e * sinFp * sinFp, 1.5);
  const N1 = a / Math.sqrt(1 - e * e * sinFp * sinFp);
  const D = adjX / (N1 * k0);

  const Q1 = (N1 * tanFp) / R1;
  const Q2 = (D * D) / 2;
  const Q3 = ((5 + 3 * T1 + 10 * C1 - 4 * C1 * C1 - 9 * e2) * Math.pow(D, 4)) / 24;
  const Q4 =
    ((61 + 90 * T1 + 298 * C1 + 45 * T1 * T1 - 3 * C1 * C1 - 252 * e2) * Math.pow(D, 6)) /
    720;

  const latRad = fp - Q1 * (Q2 - Q3 + Q4);
  const Q5 = D;
  const Q6 = ((1 + 2 * T1 + C1) * Math.pow(D, 3)) / 6;
  const Q7 =
    ((5 - 2 * C1 + 28 * T1 - 3 * C1 * C1 + 8 * e2 + 24 * T1 * T1) * Math.pow(D, 5)) / 120;

  const lngRad = lon0 + (Q5 - Q6 + Q7) / cosFp;

  const lat = (latRad * 180) / Math.PI;
  const lng = (lngRad * 180) / Math.PI;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return { lat, lng };
}

// ==========================================
// 1. New Taipei Static Off-Street Fallback (data.ntpc.gov.tw, Load-Once)
// ==========================================
let ntpcStaticOffStreetCache: ParsedStaticCarPark[] | null = null;
let ntpcStaticOffStreetInFlight: Promise<ParsedStaticCarPark[]> | null = null;

async function fetchNtpcStaticOffStreetLots(): Promise<ParsedStaticCarPark[]> {
  if (ntpcStaticOffStreetCache) {
    return ntpcStaticOffStreetCache;
  }
  if (ntpcStaticOffStreetInFlight) {
    return ntpcStaticOffStreetInFlight;
  }

  ntpcStaticOffStreetInFlight = (async (): Promise<ParsedStaticCarPark[]> => {
    const byId = new Map<string, ParsedStaticCarPark>();
    const pageSize = 1000;

    const fetchStaticPage = async (page: number) => {
      const url = `https://data.ntpc.gov.tw/api/datasets/b1464ef0-9c7c-4a6f-abf7-6bdf32847e68/json?page=${page}&size=${pageSize}`;
      const resp = await fetch(url, {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'ParkPulseTW/1.0',
        },
        signal: AbortSignal.timeout(8000),
      });
      const rawText = await resp.text();
      if (rawText.trimStart().startsWith('<')) {
        throw new Error('新北市靜態停車場資料格式異常');
      }
      if (!resp.ok) {
        throw new Error(`新北市靜態停車場服務回應錯誤 (${resp.status})`);
      }
      const rows = JSON.parse(rawText) as Array<{
        ID?: string;
        AREA?: string;
        NAME?: string;
        SUMMARY?: string;
        ADDRESS?: string;
        PAYEX?: string;
        SERVICETIME?: string;
        TW97X?: string | number;
        TW97Y?: string | number;
        TOTALCAR?: string | number;
      }>;
      return Array.isArray(rows) ? rows : [];
    };

    const initialPages = await Promise.all([0, 1].map((p) => fetchStaticPage(p)));
    const allRows = [...initialPages[0], ...initialPages[1]];
    if (initialPages[1].length === pageSize) {
      for (let page = 2; page < 5; page += 1) {
        const extra = await fetchStaticPage(page);
        if (extra.length === 0) break;
        allRows.push(...extra);
        if (extra.length < pageSize) break;
      }
    }

    for (const row of allRows) {
      if (!row || typeof row !== 'object') continue;
      const coords = twd97ToWgs84(Number(row.TW97X), Number(row.TW97Y));
      if (
        !coords ||
        coords.lat < 24.65 ||
        coords.lat > 25.35 ||
        coords.lng < 121.25 ||
        coords.lng > 122.05
      ) {
        continue;
      }
      const id = (row.ID ?? '').toString().trim() || `${coords.lat.toFixed(5)}-${coords.lng.toFixed(5)}`;
      const name = (row.NAME ?? '').trim();
      if (!name) continue;
      const area = (row.AREA ?? '').trim();
      const address = (row.ADDRESS ?? '').trim() || (area ? `新北市${area}` : '新北市');
      const totalRaw = Number(row.TOTALCAR);
      const totalSpaces =
        Number.isFinite(totalRaw) && totalRaw > 0 ? Math.floor(totalRaw) : null;
      const pay = (row.PAYEX ?? '').trim();
      const hours = (row.SERVICETIME ?? '').trim();
      const fareDescription =
        pay || (hours ? `營業時間 ${hours}，依現場公告費率計費` : '依新北市公有停車場公告費率計費');

      if (!byId.has(id)) {
        byId.set(id, {
          id,
          name,
          address,
          lat: coords.lat,
          lng: coords.lng,
          totalSpaces,
          fareDescription,
          facilities: detectFacilitiesFromTexts(row.PAYEX, row.SUMMARY),
        });
      }
    }

    const parsed = Array.from(byId.values());
    if (parsed.length > 0) {
      ntpcStaticOffStreetCache = parsed;
    }
    return parsed;
  })();

  try {
    return await ntpcStaticOffStreetInFlight;
  } finally {
    ntpcStaticOffStreetInFlight = null;
  }
}

// ==========================================
// 1b. Hsinchu City Official Real-Time Parking (新竹通 id.hccg.gov.tw)
// ==========================================
interface ParsedHsinchuOffStreetLot {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  availableSpaces: number;
  totalSpaces: number | null;
  fareDescription: string;
  serviceStatus: string;
  updatedAt: string | null;
  facilities?: ParkingFacilities;
  availableFacilities?: ParkingFacilities;
  unavailableFacilities?: ParkingFacilities;
}

interface ParsedHsinchuOnStreetStall {
  id: string;
  stallCode: string;
  segmentName: string;
  displayRoad: string;
  lat: number;
  lng: number;
  status: 'available' | 'occupied' | 'unknown';
  statusLabel: string;
  isRestricted: boolean;
  isLoading: boolean;
  fareDescription: string;
  updatedAt: string | null;
}

interface HsinchuPassParkingSnapshot {
  offStreetLots: ParsedHsinchuOffStreetLot[];
  onStreetStalls: ParsedHsinchuOnStreetStall[];
}

const HSINCHUPASS_MAP_URL = 'https://id.hccg.gov.tw/ParkingInfo/ParkingMap';
const HSINCHUPASS_FIVEKM_URL = 'https://id.hccg.gov.tw/ParkingInfo/GetParkingFiveKM';
let hsinchuPassSessionCache: {
  cookieHeader: string;
  xsrfToken: string;
  expiresAt: number;
} | null = null;
let hsinchuPassSessionInFlight: Promise<{
  cookieHeader: string;
  xsrfToken: string;
}> | null = null;
const hsinchuPassDataCache = new Map<string, CacheEntry<HsinchuPassParkingSnapshot>>();
const hsinchuPassInFlight = new Map<string, Promise<HsinchuPassParkingSnapshot>>();

async function getHsinchuPassSession(forceRefresh = false): Promise<{
  cookieHeader: string;
  xsrfToken: string;
}> {
  const now = Date.now();
  if (!forceRefresh && hsinchuPassSessionCache && hsinchuPassSessionCache.expiresAt > now) {
    return {
      cookieHeader: hsinchuPassSessionCache.cookieHeader,
      xsrfToken: hsinchuPassSessionCache.xsrfToken,
    };
  }
  if (!forceRefresh && hsinchuPassSessionInFlight) {
    return hsinchuPassSessionInFlight;
  }

  const run = (async () => {
    const resp = await fetch(HSINCHUPASS_MAP_URL, {
      headers: {
        Accept: 'text/html,application/xhtml+xml',
        'User-Agent': 'ParkPulseTW/1.0',
      },
      signal: AbortSignal.timeout(12000),
    });
    if (!resp.ok) {
      throw new Error(`新竹通連線失敗 (${resp.status})`);
    }
    const setCookies =
      typeof resp.headers.getSetCookie === 'function' ? resp.headers.getSetCookie() : [];
    const cookieHeader = setCookies
      .map((c) => c.split(';')[0]?.trim())
      .filter(Boolean)
      .join('; ');
    const html = await resp.text();
    const xsrfToken =
      html.match(/name=["']__X-XSRFVerificationToken["'][^>]*value=["']([^"']+)["']/i)?.[1] ??
      html.match(/value=["']([^"']+)["'][^>]*name=["']__X-XSRFVerificationToken["']/i)?.[1] ??
      '';
    if (!xsrfToken || !cookieHeader) {
      throw new Error('無法取得新竹通安全驗證權杖');
    }
    hsinchuPassSessionCache = {
      cookieHeader,
      xsrfToken,
      expiresAt: Date.now() + 10 * 60 * 1000,
    };
    return { cookieHeader, xsrfToken };
  })();

  if (!forceRefresh) {
    hsinchuPassSessionInFlight = run;
  }
  try {
    return await run;
  } finally {
    if (hsinchuPassSessionInFlight === run) {
      hsinchuPassSessionInFlight = null;
    }
  }
}

async function fetchHsinchuPassParking(
  lat: number,
  lng: number
): Promise<HsinchuPassParkingSnapshot> {
  const gridKey = `${lat.toFixed(2)},${lng.toFixed(2)}`;
  const now = Date.now();
  const cached = hsinchuPassDataCache.get(gridKey);
  if (cached && cached.expiresAt > now) {
    return cached.data;
  }
  const existingFlight = hsinchuPassInFlight.get(gridKey);
  if (existingFlight) {
    return existingFlight;
  }

  const promise = (async (): Promise<HsinchuPassParkingSnapshot> => {
    const requestFiveKm = async (forceSession: boolean) => {
      const { cookieHeader, xsrfToken } = await getHsinchuPassSession(forceSession);
      const bodyParams = new URLSearchParams({
        'searchModel.Lat': String(lat),
        'searchModel.Lon': String(lng),
        'searchModel.Keyword': '',
        '__X-XSRFVerificationToken': xsrfToken,
      });
      const resp = await fetch(HSINCHUPASS_FIVEKM_URL, {
        method: 'POST',
        headers: {
          'User-Agent': 'ParkPulseTW/1.0',
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          Accept: 'application/json, text/javascript, */*; q=0.01',
          'X-XSRF-TOKEN': xsrfToken,
          Cookie: cookieHeader,
          Referer: HSINCHUPASS_MAP_URL,
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: bodyParams.toString(),
        signal: AbortSignal.timeout(12000),
      });
      const rawText = await resp.text();
      return { resp, rawText };
    };

    let { resp, rawText } = await requestFiveKm(false);
    if (!resp.ok || rawText.trimStart().startsWith('<')) {
      hsinchuPassSessionCache = null;
      ({ resp, rawText } = await requestFiveKm(true));
    }

    if (!resp.ok) {
      throw new Error(`新竹通停車服務回應錯誤 (${resp.status})`);
    }
    if (rawText.trimStart().startsWith('<')) {
      throw new Error('新竹通停車資料格式異常');
    }

    interface HsinchuPassFiveKmRawItem {
      fiveKMData?: {
        park_no?: string;
        name?: string;
        Coordinates?: { Lat?: number; Lon?: number };
        Type?: string;
        VehicleStatus?: string | null;
        ParkingSpaces?: string | null;
      };
      parkingDetailData?: {
        Type?: string;
        park_no?: string;
        name?: string;
        status?: string;
        rate_car?: string;
        total_free_qty?: number | null;
        total_qty?: number | null;
        free_qty_cw?: number | null;
        free_qty_dis?: number | null;
        free_qty_ecar?: number | null;
        free_qty_friendly?: number | null;
        ev_info?: string | null;
        info?: string | null;
        address?: string;
        business_hours?: string;
        modify_date?: string | null;
      };
      ConditionID?: string[];
    }

    const payload = JSON.parse(rawText) as {
      Result?: boolean;
      Data?: HsinchuPassFiveKmRawItem[];
    };

    const items = Array.isArray(payload?.Data) ? payload.Data : [];
    const offById = new Map<string, ParsedHsinchuOffStreetLot>();
    const onById = new Map<string, ParsedHsinchuOnStreetStall>();

    for (const item of items) {
      const five = item?.fiveKMData;
      const detail = item?.parkingDetailData;
      if (!five || !detail) continue;

      const itemLat = Number(five.Coordinates?.Lat);
      const itemLng = Number(five.Coordinates?.Lon);
      if (
        !Number.isFinite(itemLat) ||
        !Number.isFinite(itemLng) ||
        itemLat < 24.7 ||
        itemLat > 24.9 ||
        itemLng < 120.85 ||
        itemLng > 121.1
      ) {
        continue;
      }

      const itemType = five.Type || detail.Type || '';
      const parkNo = (five.park_no ?? detail.park_no ?? '').trim();
      const rawName = (five.name ?? detail.name ?? '').trim();
      const rateCar = (detail.rate_car ?? '').trim();
      const updatedAt = (detail.modify_date ?? '').trim() || null;

      if (itemType === 'OffStreet') {
        const statusText = (detail.status ?? '').trim();
        if (statusText.includes('結束營業') || statusText.includes('暫停')) {
          continue;
        }
        const availNum = Number(detail.total_free_qty);
        if (!Number.isFinite(availNum) || availNum <= 0) {
          continue;
        }
        const totalNum = Number(detail.total_qty);
        const totalSpaces =
          Number.isFinite(totalNum) && totalNum > 0 ? Math.floor(totalNum) : null;
        const hoursText = (detail.business_hours ?? '').trim();
        const fareParts = [
          rateCar,
          hoursText ? `營運：${hoursText}` : '',
        ].filter(Boolean);
        const lotId = parkNo || `${itemLat.toFixed(5)}-${itemLng.toFixed(5)}`;
        if (!rawName) continue;

        const facilities = mergeFacilities(
          {
            charging:
              Number(detail.free_qty_ecar) > 0 ||
              Boolean((detail.ev_info ?? '').trim()),
            women: Number(detail.free_qty_cw) > 0,
            disabled: Number(detail.free_qty_dis) > 0,
          },
          detectFacilitiesFromTexts(rawName, detail.info, rateCar)
        );

        const availableFacilities = normalizeFacilities({
          charging: Number(detail.free_qty_ecar) > 0,
          women: Number(detail.free_qty_cw) > 0,
          disabled: Number(detail.free_qty_dis) > 0,
        });

        const isHcExplicitZero = (val: number | null | undefined, present?: boolean) =>
          Boolean(present) && val !== null && val !== undefined && Number.isFinite(Number(val)) && Number(val) === 0;

        const unavailableFacilities = normalizeFacilities({
          charging: isHcExplicitZero(detail.free_qty_ecar, facilities?.charging),
          women: isHcExplicitZero(detail.free_qty_cw, facilities?.women),
          disabled: isHcExplicitZero(detail.free_qty_dis, facilities?.disabled),
        });

        offById.set(lotId, {
          id: lotId,
          name: rawName,
          address: (detail.address ?? '').trim() || `新竹市 ${rawName}`,
          lat: itemLat,
          lng: itemLng,
          availableSpaces: Math.floor(availNum),
          totalSpaces,
          fareDescription: fareParts.join(' · ') || '依新竹市停車場公告費率計費',
          serviceStatus: statusText || '營業中',
          updatedAt,
          facilities,
          availableFacilities,
          unavailableFacilities,
        });
      } else if (itemType === 'OnStreet') {
        const cleaned = rawName.replace(/^智-/, '').replace(/\s+/g, ' ').trim();
        const nameMatch = cleaned.match(/^(.*?)\s*\(\s*([^()]+?)\s*\)\s*$/);
        const segmentName = (nameMatch ? nameMatch[1] : cleaned).trim() || '新竹市路邊路段';
        const stallCode = (nameMatch ? nameMatch[2] : parkNo || '車格').trim();
        const conditionIds = Array.isArray(item.ConditionID) ? item.ConditionID : [];
        const vehicleStatus = String(five.VehicleStatus ?? '');
        const isLoading =
          vehicleStatus === '2' ||
          conditionIds.includes('C000000109') ||
          /卸貨/.test(rawName);
        const isTimeRestricted =
          vehicleStatus === '3' ||
          conditionIds.includes('C000000110') ||
          /時段禁/.test(rawName);
        const isRestricted = isLoading || isTimeRestricted;

        const detailStatus = (detail.status ?? '').trim();
        const parkingSpaces = String(five.ParkingSpaces ?? '');
        const status: 'available' | 'occupied' | 'unknown' =
          detailStatus === '無車' || parkingSpaces === '0'
            ? 'available'
            : detailStatus === '有車' || parkingSpaces === '1'
              ? 'occupied'
              : 'unknown';
        const statusLabel =
          status === 'available'
            ? '動態空位（新竹通）'
            : status === 'occupied'
              ? '動態已佔用（新竹通）'
              : '無即時感測/靜態（新竹通）';
        const displayRoad = isLoading && !segmentName.includes('卸貨')
          ? `${segmentName}（卸貨車格）`
          : isTimeRestricted && !segmentName.includes('時段')
            ? `${segmentName}（時段禁停車格）`
            : segmentName;

        const stallId = parkNo || `${segmentName}-${stallCode}-${itemLat.toFixed(5)}`;
        onById.set(stallId, {
          id: stallId,
          stallCode,
          segmentName,
          displayRoad,
          lat: itemLat,
          lng: itemLng,
          status,
          statusLabel,
          isRestricted,
          isLoading,
          fareDescription: rateCar || '依新竹市路邊停車公告費率計費',
          updatedAt,
        });
      }
    }

    const snapshot: HsinchuPassParkingSnapshot = {
      offStreetLots: Array.from(offById.values()),
      onStreetStalls: Array.from(onById.values()),
    };

    if (snapshot.offStreetLots.length > 0 || snapshot.onStreetStalls.length > 0) {
      hsinchuPassDataCache.set(gridKey, {
        data: snapshot,
        expiresAt: Date.now() + 30 * 1000,
      });
    }
    return snapshot;
  })();

  hsinchuPassInFlight.set(gridKey, promise);
  try {
    return await promise;
  } finally {
    hsinchuPassInFlight.delete(gridKey);
  }
}

// ==========================================
// 2. Keelung Official Real-Time Parking (e-traffic.klcg.gov.tw)
// ==========================================
interface ParsedKeelungLot {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  availableSpaces: number;
  totalSpaces: number | null;
  fareDescription: string;
  serviceStatus: string;
  updatedAt: string | null;
  isStatic: boolean;
}

const KEELUNG_PARKING_URL =
  'https://e-traffic.klcg.gov.tw/cptapi/another/api/ParkingRemainingInfo?$format=json&$token=FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF';
let keelungParkingCache: CacheEntry<ParsedKeelungLot[]> | null = null;
let keelungParkingLastGood: { data: ParsedKeelungLot[]; cachedAt: number } | null = null;
let keelungParkingInFlight: Promise<ParsedKeelungLot[]> | null = null;

async function loadKeelungParkingLotsFresh(): Promise<ParsedKeelungLot[]> {
  if (keelungParkingInFlight) {
    return keelungParkingInFlight;
  }

  keelungParkingInFlight = (async (): Promise<ParsedKeelungLot[]> => {
    let rawText = '';
    let lastErr: unknown = null;
    const startedAt = Date.now();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0 && Date.now() - startedAt > 3500) break;
      try {
        const resp = await fetch(KEELUNG_PARKING_URL, {
          headers: {
            Accept: 'application/json',
            Referer: 'https://e-traffic.klcg.gov.tw/KeelungTraffic/',
            'User-Agent': 'ParkPulseTW/1.0',
          },
          signal: AbortSignal.timeout(6500),
        });
        const text = await resp.text();
        if (text.trimStart().startsWith('<')) {
          throw new Error('基隆市即時停車資料格式異常');
        }
        if (!resp.ok) {
          throw new Error(`基隆市即時交通資訊網回應錯誤 (${resp.status})`);
        }
        rawText = text;
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (!rawText) {
      if (keelungParkingLastGood && keelungParkingLastGood.data.length > 0) {
        return keelungParkingLastGood.data;
      }
      throw lastErr instanceof Error ? lastErr : new Error('基隆市即時交通資訊網連線逾時');
    }

    const payload = JSON.parse(rawText) as Array<{
      ParkID?: string;
      ParkName?: string;
      TotalSpace?: string | number;
      PayGuide?: string;
      Address?: string;
      Lat?: string | number;
      Lon?: string | number;
      Status?: string | number;
      AvailableCar?: string | number;
      UpdateTime?: string;
    }>;

    const list = Array.isArray(payload) ? payload : [];
    const byId = new Map<string, ParsedKeelungLot>();

    for (const row of list) {
      if (!row || typeof row !== 'object') continue;
      const lat = Number(row.Lat);
      const lng = Number(row.Lon);
      if (
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        lat < 25.05 ||
        lat > 25.25 ||
        lng < 121.62 ||
        lng > 121.85
      ) {
        continue;
      }

      const statusNum = Number(row.Status);
      if (statusNum === 0) continue;

      const availNum = Number(row.AvailableCar);
      const hasRealtime = Number.isFinite(availNum) && availNum >= 0;
      if (hasRealtime && availNum <= 0) continue;

      const id = (row.ParkID ?? '').trim() || `${lat.toFixed(5)}-${lng.toFixed(5)}`;
      const name = (row.ParkName ?? '').trim();
      if (!name) continue;

      const totalNum = Number(row.TotalSpace);
      const totalSpaces =
        Number.isFinite(totalNum) && totalNum > 0 ? Math.floor(totalNum) : null;
      const availableSpaces = hasRealtime ? Math.floor(availNum) : 0;
      const address = (row.Address ?? '').trim() || '基隆市';
      const fareDescription = (row.PayGuide ?? '').trim() || '依基隆市停車場公告費率計費';
      const updatedAt = hasRealtime ? normalizeTaiwanLocalIso(row.UpdateTime) : null;

      const existing = byId.get(id);
      if (
        !existing ||
        (existing.isStatic && !hasRealtime === false) ||
        availableSpaces > existing.availableSpaces
      ) {
        byId.set(id, {
          id,
          name,
          address,
          lat,
          lng,
          availableSpaces,
          totalSpaces,
          fareDescription,
          serviceStatus: hasRealtime ? '營業中' : '無即時動態(依現場為主)',
          updatedAt,
          isStatic: !hasRealtime,
        });
      }
    }

    const parsed = Array.from(byId.values());
    if (parsed.length > 0) {
      const now = Date.now();
      keelungParkingLastGood = { data: parsed, cachedAt: now };
      keelungParkingCache = {
        data: parsed,
        expiresAt: now + 60 * 1000,
      };
    }
    return parsed;
  })();

  try {
    return await keelungParkingInFlight;
  } finally {
    keelungParkingInFlight = null;
  }
}

async function fetchKeelungParkingLots(): Promise<ParsedKeelungLot[]> {
  const now = Date.now();
  if (keelungParkingCache && keelungParkingCache.expiresAt > now) {
    return keelungParkingCache.data;
  }
  if (keelungParkingLastGood && now - keelungParkingLastGood.cachedAt < 5 * 60 * 1000) {
    void loadKeelungParkingLotsFresh().catch(() => {});
    return keelungParkingLastGood.data;
  }
  return loadKeelungParkingLotsFresh();
}

// ==========================================
// 3. Chiayi City Official Real-Time Parking (iparking.chiayi.gov.tw/car/open)
// ==========================================
interface ParsedChiayiLot {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  availableSpaces: number;
  totalSpaces: number | null;
  fareDescription: string;
  updatedAt: string | null;
}

const CHIAYI_PARKING_URL = 'https://iparking.chiayi.gov.tw/car/open';
let chiayiParkingCache: CacheEntry<ParsedChiayiLot[]> | null = null;
let chiayiParkingLastGood: { data: ParsedChiayiLot[]; cachedAt: number } | null = null;
let chiayiParkingInFlight: Promise<ParsedChiayiLot[]> | null = null;

async function loadChiayiParkingLotsFresh(): Promise<ParsedChiayiLot[]> {
  if (chiayiParkingInFlight) {
    return chiayiParkingInFlight;
  }

  chiayiParkingInFlight = (async (): Promise<ParsedChiayiLot[]> => {
    let html = '';
    let lastErr: unknown = null;
    const startedAt = Date.now();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0 && Date.now() - startedAt > 3500) break;
      try {
        const resp = await fetch(CHIAYI_PARKING_URL, {
          headers: {
            Accept: 'text/html,application/xhtml+xml',
            'User-Agent': 'ParkPulseTW/1.0',
          },
          signal: AbortSignal.timeout(6500),
        });
        if (!resp.ok) {
          throw new Error(`嘉義市智慧停車雲端平台回應錯誤 (${resp.status})`);
        }
        html = await resp.text();
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (!html) {
      if (chiayiParkingLastGood && chiayiParkingLastGood.data.length > 0) {
        return chiayiParkingLastGood.data;
      }
      throw lastErr instanceof Error ? lastErr : new Error('嘉義市智慧停車雲端平台連線逾時');
    }

    interface RawChiayiRow {
      name: string;
      totalSpaces: number | null;
      availableSpaces: number;
      mapUrl: string;
      updatedAt: string | null;
    }

    const rows: RawChiayiRow[] = [];
    const trMatches = html.match(/<tr\b[\s\S]*?<\/tr>/gi) ?? [];
    for (const tr of trMatches) {
      const tds = Array.from(tr.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)).map((m) => m[1]);
      if (tds.length < 6) continue;

      const name = stripHtmlTagsAndDecode(tds[1]);
      if (!name) continue;

      const totalText = stripHtmlTagsAndDecode(tds[2]);
      const totalNum = Number(totalText.replace(/[^\d]/g, ''));
      const totalSpaces =
        Number.isFinite(totalNum) && totalNum > 0 ? Math.floor(totalNum) : null;

      const availText = stripHtmlTagsAndDecode(tds[3]);
      const parenMatch = availText.match(/[（(]\s*(\d+)\s*[）)]/);
      const availStr = parenMatch ? parenMatch[1] : availText.match(/(\d+)/)?.[1] ?? '';
      const availableSpaces = Number(availStr);
      if (!Number.isFinite(availableSpaces) || availableSpaces <= 0) continue;

      const hrefMatch = tds[4].match(/href=["'](https:\/\/[^"']+)["']/i);
      const rawMapUrl = hrefMatch ? hrefMatch[1].replace(/&amp;/gi, '&').trim() : '';
      const safeMapUrl = isAllowedGoogleMapsShortUrl(rawMapUrl);
      if (!safeMapUrl) continue;

      const updatedRaw = stripHtmlTagsAndDecode(tds[5]);
      const updatedAt = /^\d{4}-\d{2}-\d{2}/.test(updatedRaw)
        ? normalizeTaiwanLocalIso(updatedRaw)
        : null;

      rows.push({
        name,
        totalSpaces,
        availableSpaces: Math.floor(availableSpaces),
        mapUrl: safeMapUrl,
        updatedAt,
      });
    }

    await resolveGoogleMapsCoordsBatch(
      rows.map((r) => r.mapUrl),
      20
    );

    const byName = new Map<string, ParsedChiayiLot>();
    for (const row of rows) {
      const coords = resolvedMapCoordsCache.get(row.mapUrl);
      if (
        !coords ||
        coords.lat < 23.42 ||
        coords.lat > 23.54 ||
        coords.lng < 120.38 ||
        coords.lng > 120.52
      ) {
        continue;
      }
      const existing = byName.get(row.name);
      if (!existing || row.availableSpaces > existing.availableSpaces) {
        byName.set(row.name, {
          id: `cy-${row.name}`,
          name: row.name,
          address: `嘉義市 ${row.name}`,
          lat: coords.lat,
          lng: coords.lng,
          availableSpaces: row.availableSpaces,
          totalSpaces: row.totalSpaces,
          fareDescription: '依嘉義市停車場公告費率計費',
          updatedAt: row.updatedAt,
        });
      }
    }

    const parsed = Array.from(byName.values());
    if (parsed.length > 0) {
      const now = Date.now();
      chiayiParkingLastGood = { data: parsed, cachedAt: now };
      chiayiParkingCache = {
        data: parsed,
        expiresAt: now + 60 * 1000,
      };
    }
    return parsed;
  })();

  try {
    return await chiayiParkingInFlight;
  } finally {
    chiayiParkingInFlight = null;
  }
}

async function fetchChiayiParkingLots(): Promise<ParsedChiayiLot[]> {
  const now = Date.now();
  if (chiayiParkingCache && chiayiParkingCache.expiresAt > now) {
    return chiayiParkingCache.data;
  }
  if (chiayiParkingLastGood && now - chiayiParkingLastGood.cachedAt < 5 * 60 * 1000) {
    void loadChiayiParkingLotsFresh().catch(() => {});
    return chiayiParkingLastGood.data;
  }
  return loadChiayiParkingLotsFresh();
}

// ==========================================
// 4. Lienchiang / Matsu Official Real-Time Parking (parking.matsu.gov.tw)
// ==========================================
interface ParsedMatsuStaticLot {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  totalSpaces: number | null;
  fareDescription: string;
}

interface ParsedMatsuLot extends ParsedMatsuStaticLot {
  availableSpaces: number;
  updatedAt: string | null;
}

const MATSU_LOTS_URL = 'https://parking.matsu.gov.tw/apis/parking-lots/lots';
const MATSU_AVAIL_URL = 'https://parking.matsu.gov.tw/apis/parking-lots/availablespaces/0';
let matsuStaticLotsCache: CacheEntry<ParsedMatsuStaticLot[]> | null = null;
let matsuStaticLotsInFlight: Promise<ParsedMatsuStaticLot[]> | null = null;
let matsuAvailCache: CacheEntry<Map<string, number>> | null = null;
let matsuAvailInFlight: Promise<Map<string, number>> | null = null;

async function fetchMatsuStaticLots(): Promise<ParsedMatsuStaticLot[]> {
  const now = Date.now();
  if (matsuStaticLotsCache && matsuStaticLotsCache.expiresAt > now) {
    return matsuStaticLotsCache.data;
  }
  if (matsuStaticLotsInFlight) {
    return matsuStaticLotsInFlight;
  }

  matsuStaticLotsInFlight = (async (): Promise<ParsedMatsuStaticLot[]> => {
    const resp = await fetch(MATSU_LOTS_URL, {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'ParkPulseTW/1.0',
      },
      signal: AbortSignal.timeout(12000),
    });
    const rawText = await resp.text();
    if (rawText.trimStart().startsWith('<')) {
      throw new Error('連江縣停車場資料格式異常');
    }
    if (!resp.ok) {
      throw new Error(`連江縣智慧停車服務回應錯誤 (${resp.status})`);
    }
    const payload = JSON.parse(rawText) as {
      rc?: number;
      parking_lots?: Array<{
        parking_id?: string | number;
        name?: string;
        address?: string;
        description?: string;
        lat?: string | number;
        lng?: string | number;
        spaces?: string | number;
        service_hours?: string;
      }>;
    };

    const list = Array.isArray(payload.parking_lots) ? payload.parking_lots : [];
    const byId = new Map<string, ParsedMatsuStaticLot>();
    for (const row of list) {
      if (!row || typeof row !== 'object') continue;
      const lat = Number(row.lat);
      const lng = Number(row.lng);
      if (
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        lat < 25.9 ||
        lat > 26.4 ||
        lng < 119.8 ||
        lng > 120.6
      ) {
        continue;
      }
      const id = String(row.parking_id ?? '').trim();
      const name = (row.name ?? '').trim();
      if (!id || !name) continue;
      const totalNum = Number(row.spaces);
      const totalSpaces =
        Number.isFinite(totalNum) && totalNum > 0 ? Math.floor(totalNum) : null;
      const desc = (row.description ?? '').trim();
      const hours = (row.service_hours ?? '').trim();
      const fareDescription =
        desc || (hours ? `開放時段 ${hours}，依現場公告費率` : '依連江縣停車場公告費率計費');

      byId.set(id, {
        id,
        name,
        address: (row.address ?? '').trim() || '連江縣',
        lat,
        lng,
        totalSpaces,
        fareDescription,
      });
    }

    const parsed = Array.from(byId.values());
    if (parsed.length > 0) {
      matsuStaticLotsCache = {
        data: parsed,
        expiresAt: Date.now() + 5 * 60 * 1000,
      };
    }
    return parsed;
  })();

  try {
    return await matsuStaticLotsInFlight;
  } finally {
    matsuStaticLotsInFlight = null;
  }
}

async function fetchMatsuAvailableMap(): Promise<Map<string, number>> {
  const now = Date.now();
  if (matsuAvailCache && matsuAvailCache.expiresAt > now) {
    return matsuAvailCache.data;
  }
  if (matsuAvailInFlight) {
    return matsuAvailInFlight;
  }

  matsuAvailInFlight = (async (): Promise<Map<string, number>> => {
    const resp = await fetch(MATSU_AVAIL_URL, {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'ParkPulseTW/1.0',
      },
      signal: AbortSignal.timeout(12000),
    });
    const rawText = await resp.text();
    if (rawText.trimStart().startsWith('<')) {
      throw new Error('連江縣即時剩餘車位格式異常');
    }
    if (!resp.ok) {
      throw new Error(`連江縣即時車位服務回應錯誤 (${resp.status})`);
    }
    const payload = JSON.parse(rawText) as {
      rc?: number;
      available_spaces?: Array<{
        parking_id?: string | number;
        spaces?: string | number;
      }>;
    };

    const map = new Map<string, number>();
    const list = Array.isArray(payload.available_spaces) ? payload.available_spaces : [];
    for (const row of list) {
      if (!row || typeof row !== 'object') continue;
      const id = String(row.parking_id ?? '').trim();
      const avail = Number(row.spaces);
      if (!id || !Number.isFinite(avail)) continue;
      map.set(id, Math.max(0, Math.floor(avail)));
    }

    if (map.size > 0) {
      matsuAvailCache = {
        data: map,
        expiresAt: Date.now() + 30 * 1000,
      };
    }
    return map;
  })();

  try {
    return await matsuAvailInFlight;
  } finally {
    matsuAvailInFlight = null;
  }
}

let matsuUnavailableUntil = 0;

async function fetchMatsuParkingLots(): Promise<ParsedMatsuLot[]> {
  if (Date.now() < matsuUnavailableUntil) {
    return [];
  }
  try {
    const [lots, availMap] = await Promise.all([fetchMatsuStaticLots(), fetchMatsuAvailableMap()]);
    const fetchedAt = new Date().toISOString();
    const merged: ParsedMatsuLot[] = [];
    for (const lot of lots) {
      const avail = availMap.get(lot.id);
      if (avail === undefined || avail <= 0) continue;
      merged.push({
        ...lot,
        availableSpaces: avail,
        updatedAt: fetchedAt,
      });
    }
    return merged;
  } catch {
    matsuUnavailableUntil = Date.now() + 60 * 1000;
    return [];
  }
}

// ==========================================
// 5. Hsinchu County Official Static Parking (hcpark.hchg.gov.tw, Load-Once)
// ==========================================
interface HsinchuCountyStaticLot {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  fareDescription: string;
}

const HSINCHU_COUNTY_STATIC_URL = 'https://hcpark.hchg.gov.tw/web/Parking';
let hsinchuCountyStaticCache: HsinchuCountyStaticLot[] | null = null;
let hsinchuCountyStaticInFlight: Promise<HsinchuCountyStaticLot[]> | null = null;

async function fetchHsinchuCountyStaticLots(): Promise<HsinchuCountyStaticLot[]> {
  if (hsinchuCountyStaticCache) {
    return hsinchuCountyStaticCache;
  }
  if (hsinchuCountyStaticInFlight) {
    return hsinchuCountyStaticInFlight;
  }

  hsinchuCountyStaticInFlight = (async (): Promise<HsinchuCountyStaticLot[]> => {
    const resp = await fetch(HSINCHU_COUNTY_STATIC_URL, {
      headers: {
        Accept: 'text/html,application/xhtml+xml',
        'User-Agent': 'ParkPulseTW/1.0',
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!resp.ok) {
      throw new Error(`新竹縣路邊停車中心回應錯誤 (${resp.status})`);
    }
    const html = await resp.text();

    interface RawHsinchuRow {
      idxLabel: string;
      name: string;
      address: string;
      fareDescription: string;
      mapUrl: string;
    }

    const rows: RawHsinchuRow[] = [];
    const trMatches = html.match(/<tr\b[\s\S]*?<\/tr>/gi) ?? [];
    for (const tr of trMatches) {
      const tds = Array.from(tr.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)).map((m) => m[1]);
      if (tds.length < 5) continue;

      const idxLabel = stripHtmlTagsAndDecode(tds[0]);
      const name = stripHtmlTagsAndDecode(tds[1]);
      const address = stripHtmlTagsAndDecode(tds[2]);
      const hours = stripHtmlTagsAndDecode(tds[3]);
      const fee = stripHtmlTagsAndDecode(tds[4]);

      if (!name) continue;
      const hrefMatch = tr.match(/href=["'](https:\/\/[^"']+)["']/i);
      const rawMapUrl = hrefMatch ? hrefMatch[1].replace(/&amp;/gi, '&').trim() : '';
      const safeMapUrl = isAllowedGoogleMapsShortUrl(rawMapUrl);
      if (!safeMapUrl) continue;

      const fareParts = [fee, hours ? `收費時段 ${hours}` : ''].filter(Boolean);
      rows.push({
        idxLabel,
        name,
        address: address || '新竹縣',
        fareDescription: fareParts.join(' · ') || '依新竹縣路邊停車公告費率計費',
        mapUrl: safeMapUrl,
      });
    }

    await resolveGoogleMapsCoordsBatch(
      rows.map((r) => r.mapUrl),
      20
    );

    const byId = new Map<string, HsinchuCountyStaticLot>();
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      let coords = resolvedMapCoordsCache.get(row.mapUrl) ?? null;
      if (!coords) {
        const cleanName = row.name.replace(/[（(][^）)]*[）)]/g, '').trim();
        const queries = [
          `新竹縣 ${cleanName}`,
          `${row.address.replace(/\([^)]*\)/g, '').trim()} 新竹縣`,
        ].filter(Boolean);
        for (const qText of queries) {
          try {
            const nomResp = await fetch(
              `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(qText)}&limit=1`,
              {
                headers: { 'User-Agent': 'ParkPulseTW/1.0' },
                signal: AbortSignal.timeout(6000),
              }
            );
            if (nomResp.ok) {
              const nomList = (await nomResp.json()) as Array<{ lat?: string; lon?: string }>;
              const nLat = Number(nomList[0]?.lat);
              const nLng = Number(nomList[0]?.lon);
              if (
                Number.isFinite(nLat) &&
                Number.isFinite(nLng) &&
                nLat >= 24.55 &&
                nLat <= 25.0 &&
                nLng >= 120.8 &&
                nLng <= 121.45
              ) {
                coords = { lat: nLat, lng: nLng };
                resolvedMapCoordsCache.set(row.mapUrl, coords);
                break;
              }
            }
          } catch {
            // Ignore fallback geocoding errors
          }
        }
      }
      if (
        !coords ||
        coords.lat < 24.55 ||
        coords.lat > 25.0 ||
        coords.lng < 120.8 ||
        coords.lng > 121.45
      ) {
        continue;
      }
      const id = `hc-static-${row.idxLabel || i + 1}-${row.name}`;
      if (!byId.has(id)) {
        byId.set(id, {
          id,
          name: row.name,
          address: row.address,
          lat: coords.lat,
          lng: coords.lng,
          fareDescription: row.fareDescription,
        });
      }
    }

    const parsed = Array.from(byId.values());
    if (parsed.length > 0) {
      hsinchuCountyStaticCache = parsed;
    }
    return parsed;
  })();

  try {
    return await hsinchuCountyStaticInFlight;
  } finally {
    hsinchuCountyStaticInFlight = null;
  }
}

// ==========================================
// 5b. Yilan County Official Parking (tp.e-land.gov.tw/ATIS)
// ==========================================
interface YilanOffStreetLot {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  availableSpaces: number;
  totalSpaces: number | null;
  fareDescription: string;
  serviceStatus: string;
  updatedAt: string | null;
  isStatic: boolean;
  facilities?: ParkingFacilities;
  availableFacilities?: ParkingFacilities;
  unavailableFacilities?: ParkingFacilities;
}

interface YilanOnStreetStall {
  id: string;
  roadKey: string;
  displayRoad: string;
  stallCode: string;
  lat: number;
  lng: number;
  updatedAt: string | null;
}

const YILAN_OFFSTREET_API_URL =
  'https://tp.e-land.gov.tw/ATIS/api/ParkingAPI/GetNestDetailAll';
const YILAN_ONSTREET_JSON_URL =
  'https://tp.e-land.gov.tw/ATIS/other/map/ParkingStreet_List.json';

let yilanOffStreetCache: CacheEntry<YilanOffStreetLot[]> | null = null;
let yilanOffStreetInFlight: Promise<YilanOffStreetLot[]> | null = null;
let yilanOnStreetCache: CacheEntry<YilanOnStreetStall[]> | null = null;
let yilanOnStreetInFlight: Promise<YilanOnStreetStall[]> | null = null;

function formatYilanFare(sNpay?: string | null, sWpay?: string | null, payEx?: string | null): string {
  const n = (sNpay ?? '').trim();
  const w = (sWpay ?? '').trim();
  if (n && w) {
    return n === w ? n : `平日：${n} ／ 假日：${w}`;
  }
  if (n || w) return n || w;
  const ex = (payEx ?? '').trim();
  return ex || '依宜蘭縣停車場公告費率計費';
}

function normalizeTaiwanLocalIso(raw?: string | null): string | null {
  const s = (raw ?? '').trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/.test(s) && !/[Zz]|[+-]\d{2}:\d{2}$/.test(s)) {
    return `${s.replace(' ', 'T')}+08:00`;
  }
  return s;
}

async function fetchYilanOffStreetLots(lat = 24.7509, lng = 121.7582): Promise<YilanOffStreetLot[]> {
  const now = Date.now();
  if (yilanOffStreetCache && yilanOffStreetCache.expiresAt > now) {
    return yilanOffStreetCache.data;
  }
  if (yilanOffStreetInFlight) {
    return yilanOffStreetInFlight;
  }

  yilanOffStreetInFlight = (async (): Promise<YilanOffStreetLot[]> => {
    const url = `${YILAN_OFFSTREET_API_URL}?lat=${encodeURIComponent(String(lat))}&lng=${encodeURIComponent(String(lng))}`;
    const resp = await fetch(url, {
      headers: {
        Accept: 'application/json',
        Referer: 'https://tp.e-land.gov.tw/ATIS',
        'User-Agent': 'ParkPulseTW/1.0',
      },
      signal: AbortSignal.timeout(15000),
    });
    const rawText = await resp.text();
    if (rawText.trimStart().startsWith('<')) {
      throw new Error('宜蘭交通e點通回傳格式異常');
    }
    if (!resp.ok) {
      throw new Error(`宜蘭交通e點通回應錯誤 (${resp.status})`);
    }

    const rows = JSON.parse(rawText) as Array<{
      ID?: string | number;
      CName?: string;
      Position?: string;
      CAddress?: string;
      sNpay?: string;
      sWpay?: string;
      PayEX?: string;
      TotalCar?: number;
      AvailableCar?: number;
      chargingPoint?: number;
      TotalEVSpaces?: number;
      AvailableEVSpaces?: number;
      status?: boolean;
      Updatetime?: string | null;
      X?: number | string;
      Y?: number | string;
    }>;

    const list = Array.isArray(rows) ? rows : [];
    const byId = new Map<string, YilanOffStreetLot>();

    for (const row of list) {
      if (!row || typeof row !== 'object') continue;
      if (row.status === false) continue;

      const lotLat = Number(row.Y);
      const lotLng = Number(row.X);
      if (
        !Number.isFinite(lotLat) ||
        !Number.isFinite(lotLng) ||
        lotLat < 24.3 ||
        lotLat > 25.0 ||
        lotLng < 121.3 ||
        lotLng > 122.1
      ) {
        continue;
      }

      const id = String(row.ID ?? '').trim();
      const name = (row.CName ?? row.Position ?? '').trim();
      if (!id || !name) continue;

      const rawAvail = Number(row.AvailableCar);
      const hasRealtime = Number.isFinite(rawAvail) && rawAvail >= 0;
      const rawTotal = Number(row.TotalCar);
      const totalSpaces =
        Number.isFinite(rawTotal) && rawTotal > 0 ? Math.floor(rawTotal) : null;
      const fareDescription = formatYilanFare(row.sNpay, row.sWpay, row.PayEX);
      const facilities = mergeFacilities(
        {
          charging:
            Number(row.chargingPoint) > 0 ||
            Number(row.TotalEVSpaces) > 0 ||
            Number(row.AvailableEVSpaces) > 0,
        },
        detectFacilitiesFromTexts(name, row.sNpay, row.sWpay, row.PayEX)
      );

      const totalEvNum = Number(row.TotalEVSpaces);
      const availEvNum = Number(row.AvailableEVSpaces);
      const availableFacilities = normalizeFacilities({
        charging: availEvNum > 0,
      });
      const unavailableFacilities = normalizeFacilities({
        charging:
          Number.isFinite(totalEvNum) &&
          totalEvNum > 0 &&
          row.AvailableEVSpaces !== null &&
          row.AvailableEVSpaces !== undefined &&
          String(row.AvailableEVSpaces).trim() !== '' &&
          Number.isFinite(availEvNum) &&
          availEvNum === 0,
      });

      byId.set(id, {
        id,
        name,
        address: (row.CAddress ?? '').trim() || '宜蘭縣',
        lat: lotLat,
        lng: lotLng,
        availableSpaces: hasRealtime ? Math.floor(rawAvail) : 0,
        totalSpaces,
        fareDescription,
        serviceStatus: hasRealtime ? '營業中' : '無即時動態(依現場為主)',
        updatedAt: hasRealtime ? normalizeTaiwanLocalIso(row.Updatetime) : null,
        isStatic: !hasRealtime,
        facilities,
        availableFacilities,
        unavailableFacilities,
      });
    }

    const parsed = Array.from(byId.values());
    if (parsed.length > 0) {
      yilanOffStreetCache = {
        data: parsed,
        expiresAt: Date.now() + 30 * 1000,
      };
    }
    return parsed;
  })();

  try {
    return await yilanOffStreetInFlight;
  } finally {
    yilanOffStreetInFlight = null;
  }
}

async function fetchYilanOnStreetStalls(): Promise<YilanOnStreetStall[]> {
  const now = Date.now();
  if (yilanOnStreetCache && yilanOnStreetCache.expiresAt > now) {
    return yilanOnStreetCache.data;
  }
  if (yilanOnStreetInFlight) {
    return yilanOnStreetInFlight;
  }

  yilanOnStreetInFlight = (async (): Promise<YilanOnStreetStall[]> => {
    const resp = await fetch(YILAN_ONSTREET_JSON_URL, {
      headers: {
        Accept: 'application/json',
        Referer: 'https://tp.e-land.gov.tw/ATIS',
        'User-Agent': 'ParkPulseTW/1.0',
      },
      signal: AbortSignal.timeout(15000),
    });
    const rawText = await resp.text();
    if (rawText.trimStart().startsWith('<')) {
      throw new Error('宜蘭路邊停車資料格式異常');
    }
    if (!resp.ok) {
      throw new Error(`宜蘭路邊停車服務回應錯誤 (${resp.status})`);
    }

    const rows = JSON.parse(rawText) as Array<{
      town_name?: string;
      road_name?: string;
      road_id?: string;
      space_id?: string;
      X?: number | string;
      Y?: number | string;
      ID?: string | number;
      update_time?: string | null;
    }>;

    const list = Array.isArray(rows) ? rows : [];
    const byId = new Map<string, YilanOnStreetStall>();

    for (let i = 0; i < list.length; i += 1) {
      const row = list[i];
      if (!row || typeof row !== 'object') continue;
      const stallLat = Number(row.Y);
      const stallLng = Number(row.X);
      if (
        !Number.isFinite(stallLat) ||
        !Number.isFinite(stallLng) ||
        stallLat < 24.3 ||
        stallLat > 25.0 ||
        stallLng < 121.3 ||
        stallLng > 122.1
      ) {
        continue;
      }
      const townName = (row.town_name ?? '').trim();
      const roadName = (row.road_name ?? '').trim();
      const displayRoad = [townName, roadName].filter(Boolean).join('-') || '宜蘭路邊停車格';
      const roadKey = (row.road_id ?? '').trim() || displayRoad;
      const stallCode = (row.space_id ?? '').trim();
      const rawId = String(row.ID ?? '').trim() || `${roadKey}-${stallCode || i}`;

      if (!byId.has(rawId)) {
        byId.set(rawId, {
          id: rawId,
          roadKey,
          displayRoad,
          stallCode,
          lat: stallLat,
          lng: stallLng,
          updatedAt: normalizeTaiwanLocalIso(row.update_time),
        });
      }
    }

    const parsed = Array.from(byId.values());
    if (parsed.length > 0) {
      yilanOnStreetCache = {
        data: parsed,
        expiresAt: Date.now() + 15 * 60 * 1000,
      };
    }
    return parsed;
  })();

  try {
    return await yilanOnStreetInFlight;
  } finally {
    yilanOnStreetInFlight = null;
  }
}

// ==========================================
// 5c. Taitung County Official Parking (trafficweb.ttcpb.gov.tw)
// ==========================================
interface TaitungParkingLot {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  availableSpaces: number;
  totalSpaces: number | null;
  fareDescription: string;
  serviceStatus: string;
  updatedAt: string | null;
  isStatic: boolean;
}

const TAITUNG_LOTS_INDEX_URL = 'https://trafficweb.ttcpb.gov.tw/api/parking-lots';
let taitungLotsCache: CacheEntry<TaitungParkingLot[]> | null = null;
let taitungLotsInFlight: Promise<TaitungParkingLot[]> | null = null;

async function fetchTaitungParkingLots(): Promise<TaitungParkingLot[]> {
  const now = Date.now();
  if (taitungLotsCache && taitungLotsCache.expiresAt > now) {
    return taitungLotsCache.data;
  }
  if (taitungLotsInFlight) {
    return taitungLotsInFlight;
  }

  taitungLotsInFlight = (async (): Promise<TaitungParkingLot[]> => {
    const indexResp = await fetch(TAITUNG_LOTS_INDEX_URL, {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'ParkPulseTW/1.0',
      },
      signal: AbortSignal.timeout(12000),
    });
    const indexText = await indexResp.text();
    if (indexText.trimStart().startsWith('<')) {
      throw new Error('台東縣交通網回傳格式異常');
    }
    if (!indexResp.ok) {
      throw new Error(`台東縣交通網回應錯誤 (${indexResp.status})`);
    }

    const indexJson = JSON.parse(indexText) as {
      data?: Array<{ id?: number | string; PositionLat?: number; PositionLon?: number }>;
    };
    const ids = (Array.isArray(indexJson.data) ? indexJson.data : [])
      .map((item) => item?.id)
      .filter((id): id is number | string => id !== undefined && id !== null && String(id).trim() !== '');

    interface RawTaitungDetail {
      id?: number | string;
      lat?: number | string;
      lng?: number | string;
      name?: string;
      address?: string;
      opening_hours?: string | null;
      charge?: string | null;
      total?: number | string | null;
      vacancy?: number | string | null;
      active_status?: number;
      updated_at?: string | null;
    }

    const details: RawTaitungDetail[] = [];
    const batchSize = 12;
    for (let i = 0; i < ids.length; i += batchSize) {
      const chunk = ids.slice(i, i + batchSize);
      const chunkResults = await Promise.all(
        chunk.map(async (id) => {
          try {
            const resp = await fetch(`${TAITUNG_LOTS_INDEX_URL}/${encodeURIComponent(String(id))}`, {
              headers: {
                Accept: 'application/json',
                'User-Agent': 'ParkPulseTW/1.0',
              },
              signal: AbortSignal.timeout(10000),
            });
            if (!resp.ok) return null;
            const json = (await resp.json()) as { data?: RawTaitungDetail };
            return json.data ?? null;
          } catch {
            return null;
          }
        })
      );
      for (const item of chunkResults) {
        if (item) details.push(item);
      }
    }

    const byId = new Map<string, TaitungParkingLot>();
    for (const item of details) {
      if (item.active_status !== undefined && item.active_status !== 1) continue;
      const lotLat = Number(item.lat);
      const lotLng = Number(item.lng);
      if (
        !Number.isFinite(lotLat) ||
        !Number.isFinite(lotLng) ||
        lotLat < 22.0 ||
        lotLat > 23.5 ||
        lotLng < 120.7 ||
        lotLng > 121.7
      ) {
        continue;
      }
      const id = String(item.id ?? '').trim();
      const name = (item.name ?? '').trim();
      if (!id || !name) continue;

      const hasVacancy =
        item.vacancy !== null &&
        item.vacancy !== undefined &&
        String(item.vacancy).trim() !== '' &&
        Number.isFinite(Number(item.vacancy)) &&
        Number(item.vacancy) >= 0;
      const totalNum = Number(item.total);
      const totalSpaces =
        item.total !== null &&
        item.total !== undefined &&
        Number.isFinite(totalNum) &&
        totalNum > 0
          ? Math.floor(totalNum)
          : null;

      const chargeText = (item.charge ?? '').trim();
      const hoursText = (item.opening_hours ?? '').replace(/\r?\n/g, ' · ').trim();
      const fareDescription =
        [chargeText, hoursText].filter(Boolean).join(' · ') || '依台東縣政府公告費率計費';

      byId.set(id, {
        id,
        name,
        address: (item.address ?? '').trim() || '台東縣',
        lat: lotLat,
        lng: lotLng,
        availableSpaces: hasVacancy ? Math.floor(Number(item.vacancy)) : 0,
        totalSpaces,
        fareDescription,
        serviceStatus: hasVacancy ? '營業中' : '靜態資料(依現場為主)',
        updatedAt: hasVacancy ? normalizeTaiwanLocalIso(item.updated_at) : null,
        isStatic: !hasVacancy,
      });
    }

    const parsed = Array.from(byId.values());
    if (parsed.length > 0) {
      taitungLotsCache = {
        data: parsed,
        expiresAt: Date.now() + 30 * 1000,
      };
    }
    return parsed;
  })();

  try {
    return await taitungLotsInFlight;
  } finally {
    taitungLotsInFlight = null;
  }
}

// ==========================================
// 6. Nantou County Official Static Parking (parking.nantou.gov.tw, Load-Once)
// ==========================================
interface NantouStaticData {
  lots: Array<{
    id: string;
    name: string;
    address: string;
    lat: number;
    lng: number;
    fareDescription: string;
  }>;
  segments: Array<{
    id: string;
    name: string;
    address: string;
    lat: number;
    lng: number;
    totalSpaces: number | null;
    fareDescription: string;
    paths: Array<Array<{ lat: number; lng: number }>>;
  }>;
}

const NANTOU_LOT_URL = 'https://parking.nantou.gov.tw/ParkingLocation/ParkingLotPost';
const NANTOU_ROAD_URL = 'https://parking.nantou.gov.tw/ParkingLocation/RoadSideParkingPost';
let nantouStaticCache: NantouStaticData | null = null;
let nantouStaticInFlight: Promise<NantouStaticData> | null = null;

async function fetchNantouStaticData(): Promise<NantouStaticData> {
  if (nantouStaticCache) {
    return nantouStaticCache;
  }
  if (nantouStaticInFlight) {
    return nantouStaticInFlight;
  }

  nantouStaticInFlight = (async (): Promise<NantouStaticData> => {
    const [lotsResp, roadsResp] = await Promise.all([
      fetch(NANTOU_LOT_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': 'ParkPulseTW/1.0',
        },
        body: '{}',
        signal: AbortSignal.timeout(8000),
      }),
      fetch(NANTOU_ROAD_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': 'ParkPulseTW/1.0',
        },
        body: '{}',
        signal: AbortSignal.timeout(8000),
      }),
    ]);

    const [lotsRawText, roadsRawText] = await Promise.all([lotsResp.text(), roadsResp.text()]);
    if (lotsRawText.trimStart().startsWith('<')) {
      throw new Error('南投縣停車場靜態資料格式異常');
    }
    if (!lotsResp.ok) {
      throw new Error(`南投縣停車服務網回應錯誤 (${lotsResp.status})`);
    }

    const rawLots = JSON.parse(lotsRawText) as Array<{
      carParkID?: string;
      carParkName?: string;
      positionLat?: string | number;
      positionLon?: string | number;
      address?: string;
      fareDescription?: string;
      description?: string;
    }>;

    const lotsById = new Map<string, NantouStaticData['lots'][number]>();
    for (const row of Array.isArray(rawLots) ? rawLots : []) {
      if (!row || typeof row !== 'object') continue;
      const lat = Number(row.positionLat);
      const lng = Number(row.positionLon);
      if (
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        lat < 23.45 ||
        lat > 24.25 ||
        lng < 120.55 ||
        lng > 121.35
      ) {
        continue;
      }
      const id = (row.carParkID ?? '').trim() || `${lat.toFixed(5)}-${lng.toFixed(5)}`;
      const name = (row.carParkName ?? '').trim();
      if (!name) continue;
      const fareDescription =
        (row.fareDescription ?? '').trim() ||
        (row.description ?? '').trim() ||
        '依南投縣停車場公告費率計費';

      if (!lotsById.has(id)) {
        lotsById.set(id, {
          id,
          name,
          address: (row.address ?? '').trim() || '南投縣',
          lat,
          lng,
          fareDescription,
        });
      }
    }

    const segmentsById = new Map<string, NantouStaticData['segments'][number]>();
    if (roadsResp.ok && !roadsRawText.trimStart().startsWith('<')) {
      const rawRoads = JSON.parse(roadsRawText) as Array<{
        billSegmentId?: string;
        billSegmentName?: string;
        startPosition?: string;
        endPosition?: string;
        isActivated?: boolean;
        billTime?: string;
        billRate?: string;
        totalCount?: string | number;
        wkt?: Array<{ lat?: string | number; lng?: string | number }>;
      }>;

      for (const road of Array.isArray(rawRoads) ? rawRoads : []) {
        if (!road || typeof road !== 'object') continue;
        if (road.isActivated === false) continue;
        const points = (Array.isArray(road.wkt) ? road.wkt : [])
          .map((pt) => ({ lat: Number(pt.lat), lng: Number(pt.lng) }))
          .filter(
            (pt) =>
              Number.isFinite(pt.lat) &&
              Number.isFinite(pt.lng) &&
              pt.lat >= 23.45 &&
              pt.lat <= 24.25 &&
              pt.lng >= 120.55 &&
              pt.lng <= 121.35
          );
        if (points.length === 0) continue;

        const midPt = points[Math.floor(points.length / 2)];
        const id = (road.billSegmentId ?? '').trim() || `${midPt.lat.toFixed(5)}-${midPt.lng.toFixed(5)}`;
        const name = (road.billSegmentName ?? '').trim();
        if (!name) continue;

        const rangeDesc =
          road.startPosition && road.endPosition
            ? `${road.startPosition} ~ ${road.endPosition}`
            : '南投縣路邊收費路段';
        const totalNum = Number(road.totalCount);
        const totalSpaces =
          Number.isFinite(totalNum) && totalNum > 0 ? Math.floor(totalNum) : null;
        const fareParts = [
          (road.billRate ?? '').trim(),
          road.billTime ? `收費時段 ${road.billTime.trim()}` : '',
        ].filter(Boolean);

        if (!segmentsById.has(id)) {
          segmentsById.set(id, {
            id,
            name,
            address: rangeDesc,
            lat: midPt.lat,
            lng: midPt.lng,
            totalSpaces,
            fareDescription: fareParts.join(' · ') || '依南投縣路邊停車公告費率計費',
            paths: [points],
          });
        }
      }
    }

    const result: NantouStaticData = {
      lots: Array.from(lotsById.values()),
      segments: Array.from(segmentsById.values()),
    };
    if (result.lots.length > 0 || result.segments.length > 0) {
      nantouStaticCache = result;
    }
    return result;
  })();

  try {
    return await nantouStaticInFlight;
  } finally {
    nantouStaticInFlight = null;
  }
}

interface NantouSmartStall {
  id: string;
  segmentName: string;
  stallCode: string;
  lat: number;
  lng: number;
  status: 'available' | 'occupied' | 'unknown';
  statusLabel: string;
  deviceType: string;
  spaceType: string;
  updatedAt: string | null;
}

const NANTOU_SMART_URL =
  'https://parking.nantou.gov.tw/ParkingLocation/SmartParkingFacilitiesPost';
let nantouSmartCache: CacheEntry<NantouSmartStall[]> | null = null;
let nantouSmartLastGood: { data: NantouSmartStall[]; cachedAt: number } | null = null;
let nantouSmartInFlight: Promise<NantouSmartStall[]> | null = null;

async function loadNantouSmartStallsFresh(): Promise<NantouSmartStall[]> {
  if (nantouSmartInFlight) {
    return nantouSmartInFlight;
  }

  nantouSmartInFlight = (async (): Promise<NantouSmartStall[]> => {
    const resp = await fetch(NANTOU_SMART_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'ParkPulseTW/1.0',
      },
      body: '{}',
      signal: AbortSignal.timeout(20000),
    });
    const rawText = await resp.text();
    if (rawText.trimStart().startsWith('<')) {
      throw new Error('南投縣智慧停車格資料格式異常');
    }
    if (!resp.ok) {
      throw new Error(`南投縣智慧停車服務回應錯誤 (${resp.status})`);
    }

    const rows = JSON.parse(rawText) as Array<{
      realTimeParkingSpaceInfoId?: string;
      billSegment?: string;
      parkingSpaceCode?: string;
      longitude?: string | number;
      latitude?: string | number;
      deviceType?: string;
      parkingSpaceType?: string;
      status?: string | number;
      created?: string | null;
    }>;

    const list = Array.isArray(rows) ? rows : [];
    const byId = new Map<string, NantouSmartStall>();

    for (let i = 0; i < list.length; i += 1) {
      const row = list[i];
      if (!row || typeof row !== 'object') continue;
      const statusCode = String(row.status ?? '').trim();
      if (statusCode === '2') continue;

      const lat = Number(row.latitude);
      const lng = Number(row.longitude);
      if (
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        lat < 23.45 ||
        lat > 24.25 ||
        lng < 120.55 ||
        lng > 121.35
      ) {
        continue;
      }

      const id = (row.realTimeParkingSpaceInfoId ?? '').trim() || `nt-sp-${i}`;
      const segmentName = (row.billSegment ?? '').trim() || '南投縣智慧停車格';
      const stallCode = (row.parkingSpaceCode ?? '').trim();
      const deviceType = (row.deviceType ?? '').trim() || '智慧感測';
      const spaceType = (row.parkingSpaceType ?? '').trim() || '一般車格';

      const status: 'available' | 'occupied' | 'unknown' =
        statusCode === '0' ? 'available' : statusCode === '1' ? 'occupied' : 'unknown';
      const statusLabel =
        status === 'available'
          ? `動態空位（${deviceType}）`
          : status === 'occupied'
            ? `動態已佔用（${deviceType}）`
            : '依現場為準';

      const createdRaw = (row.created ?? '').trim();
      const updatedAt = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(createdRaw)
        ? normalizeTaiwanLocalIso(`${createdRaw}:00`)
        : normalizeTaiwanLocalIso(createdRaw);

      if (!byId.has(id)) {
        byId.set(id, {
          id,
          segmentName,
          stallCode,
          lat,
          lng,
          status,
          statusLabel,
          deviceType,
          spaceType,
          updatedAt,
        });
      }
    }

    const parsed = Array.from(byId.values());
    if (parsed.length > 0) {
      const now = Date.now();
      nantouSmartLastGood = { data: parsed, cachedAt: now };
      nantouSmartCache = {
        data: parsed,
        expiresAt: now + 60 * 1000,
      };
    }
    return parsed;
  })();

  try {
    return await nantouSmartInFlight;
  } finally {
    nantouSmartInFlight = null;
  }
}

async function fetchNantouSmartStalls(): Promise<NantouSmartStall[]> {
  const now = Date.now();
  if (nantouSmartCache && nantouSmartCache.expiresAt > now) {
    return nantouSmartCache.data;
  }
  if (nantouSmartLastGood && now - nantouSmartLastGood.cachedAt < 5 * 60 * 1000) {
    void loadNantouSmartStallsFresh().catch(() => {});
    return nantouSmartLastGood.data;
  }
  const freshPromise = loadNantouSmartStallsFresh();
  freshPromise.catch(() => {});
  try {
    return await Promise.race([
      freshPromise,
      new Promise<NantouSmartStall[]>((resolve) => {
        setTimeout(() => resolve(nantouSmartLastGood?.data ?? []), 3500);
      }),
    ]);
  } catch (err) {
    if (nantouSmartLastGood) {
      return nantouSmartLastGood.data;
    }
    throw err;
  }
}

// ==========================================
// 7. Yunlin County Traffic Portal (yltraffic.yunlin.gov.tw) & Fallback
// ==========================================
interface YunlinStaticLot {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  totalSpaces: number | null;
  chargingTotalSpaces?: number | null;
  fareDescription: string;
  facilities?: ParkingFacilities;
}

const YUNLIN_TRAFFIC_PARK_URL = 'https://yltraffic.yunlin.gov.tw/backend/api/park';
const YUNLIN_TRAFFIC_CHARGE_URL = 'https://yltraffic.yunlin.gov.tw/backend/api/charge';
const YUNLIN_LEGACY_LOT_URL = 'https://parking.yunlin.gov.tw/ParkingLocation/ParkingLotPost';
const YUNLIN_CACHE_TTL_MS = 30 * 60 * 1000;
let yunlinStaticCache: { lots: YunlinStaticLot[]; fetchedAt: number } | null = null;
let yunlinStaticInFlight: Promise<YunlinStaticLot[]> | null = null;

function parsePositiveInt(val: unknown): number {
  const n = Number.parseInt(String(val ?? '').trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

async function fetchYunlinStaticLots(): Promise<YunlinStaticLot[]> {
  if (yunlinStaticCache && Date.now() - yunlinStaticCache.fetchedAt < YUNLIN_CACHE_TTL_MS) {
    return yunlinStaticCache.lots;
  }
  if (yunlinStaticInFlight) {
    return yunlinStaticInFlight;
  }

  yunlinStaticInFlight = (async (): Promise<YunlinStaticLot[]> => {
    const byId = new Map<string, YunlinStaticLot>();

    try {
      const [parkResp, chargeResp] = await Promise.all([
        fetch(YUNLIN_TRAFFIC_PARK_URL, {
          headers: {
            Accept: 'application/json',
            'User-Agent': 'ParkPulseTW/1.0',
          },
          signal: AbortSignal.timeout(15000),
        }),
        fetch(YUNLIN_TRAFFIC_CHARGE_URL, {
          headers: {
            Accept: 'application/json',
            'User-Agent': 'ParkPulseTW/1.0',
          },
          signal: AbortSignal.timeout(10000),
        }).catch(() => null),
      ]);

      if (!parkResp.ok) {
        throw new Error(`雲林縣即時交通資訊網回應錯誤 (${parkResp.status})`);
      }
      const rawParkText = await parkResp.text();
      if (rawParkText.trimStart().startsWith('<')) {
        throw new Error('雲林縣即時交通資訊網回傳格式異常');
      }

      const rawParks = JSON.parse(rawParkText) as Array<{
        id?: number | string;
        name?: string;
        fee?: string | null;
        l_car?: string | number | null;
        s_car?: string | number | null;
        address?: string | null;
        lat?: string | number;
        lng?: string | number;
      }>;

      const chargeStations: Array<{
        lat: number;
        lng: number;
        spaces: number;
        rate: string;
      }> = [];
      if (chargeResp && chargeResp.ok) {
        try {
          const rawCharges = (await chargeResp.json()) as Array<{
            lat?: string | number;
            lng?: string | number;
            Spaces?: number | string;
            ChargingPoints?: number | string;
            ChargingRate?: string;
          }>;
          for (const c of Array.isArray(rawCharges) ? rawCharges : []) {
            const clat = Number(c?.lat);
            const clng = Number(c?.lng);
            if (!Number.isFinite(clat) || !Number.isFinite(clng)) continue;
            const spaces =
              parsePositiveInt(c.ChargingPoints) || parsePositiveInt(c.Spaces) || 1;
            chargeStations.push({
              lat: clat,
              lng: clng,
              spaces,
              rate: String(c.ChargingRate ?? '').trim(),
            });
          }
        } catch {
          // Non-fatal EV metadata parse failure
        }
      }

      for (const row of Array.isArray(rawParks) ? rawParks : []) {
        if (!row || typeof row !== 'object') continue;
        const lat = Number(row.lat);
        const lng = Number(row.lng);
        if (
          !Number.isFinite(lat) ||
          !Number.isFinite(lng) ||
          lat < 23.45 ||
          lat > 23.95 ||
          lng < 120.1 ||
          lng > 120.8
        ) {
          continue;
        }
        const id = String(row.id ?? '').trim() || `${lat.toFixed(5)}-${lng.toFixed(5)}`;
        const name = String(row.name ?? '').trim();
        if (!name) continue;
        const smallCar = parsePositiveInt(row.s_car);
        const largeCar = parsePositiveInt(row.l_car);
        const totalSpaces = smallCar + largeCar > 0 ? smallCar + largeCar : null;
        const feeText = String(row.fee ?? '').replace(/\s+/g, ' ').trim();
        const fareDescription = feeText || '依雲林縣即時交通資訊網公告費率計費';
        const detected = detectFacilitiesFromTexts(name, feeText);
        const facilities: ParkingFacilities = { ...(detected ?? {}) };
        if (largeCar > 0) {
          facilities.bus = true;
        }
        let chargingTotalSpaces: number | null = null;
        for (const ch of chargeStations) {
          if (haversineMeters(lat, lng, ch.lat, ch.lng) <= 100) {
            facilities.charging = true;
            chargingTotalSpaces = (chargingTotalSpaces ?? 0) + ch.spaces;
          }
        }

        if (!byId.has(id)) {
          byId.set(id, {
            id,
            name,
            address: String(row.address ?? '').trim() || '雲林縣',
            lat,
            lng,
            totalSpaces,
            chargingTotalSpaces,
            fareDescription,
            facilities: Object.keys(facilities).length > 0 ? facilities : undefined,
          });
        }
      }
    } catch {
      // Fallback to legacy parking.yunlin.gov.tw endpoint if yltraffic is unreachable
    }

    if (byId.size === 0) {
      const resp = await fetch(YUNLIN_LEGACY_LOT_URL, {
        method: 'POST',
        headers: {
          'X-Requested-With': 'XMLHttpRequest',
          Accept: 'application/json',
          'User-Agent': 'ParkPulseTW/1.0',
        },
        signal: AbortSignal.timeout(15000),
      });
      const rawText = await resp.text();
      if (rawText.trimStart().startsWith('<')) {
        throw new Error('雲林縣停車場靜態資料格式異常');
      }
      if (!resp.ok) {
        throw new Error(`雲林縣停車場服務網回應錯誤 (${resp.status})`);
      }

      const rawLots = JSON.parse(rawText) as Array<{
        carParkID?: string;
        carParkName?: string;
        positionLat?: string | number;
        positionLon?: string | number;
        address?: string;
        fareDescription?: string;
        description?: string;
      }>;

      for (const row of Array.isArray(rawLots) ? rawLots : []) {
        if (!row || typeof row !== 'object') continue;
        const lat = Number(row.positionLat);
        const lng = Number(row.positionLon);
        if (
          !Number.isFinite(lat) ||
          !Number.isFinite(lng) ||
          lat < 23.45 ||
          lat > 23.95 ||
          lng < 120.1 ||
          lng > 120.8
        ) {
          continue;
        }
        const id = (row.carParkID ?? '').trim() || `${lat.toFixed(5)}-${lng.toFixed(5)}`;
        const name = (row.carParkName ?? '').trim();
        if (!name) continue;
        const fareDescription =
          (row.fareDescription ?? '').trim() ||
          (row.description ?? '').trim() ||
          '依雲林縣停車場公告費率計費';

        if (!byId.has(id)) {
          byId.set(id, {
            id,
            name,
            address: (row.address ?? '').trim() || '雲林縣',
            lat,
            lng,
            totalSpaces: null,
            fareDescription,
            facilities: detectFacilitiesFromTexts(name, fareDescription),
          });
        }
      }
    }

    const parsed = Array.from(byId.values());
    if (parsed.length > 0) {
      yunlinStaticCache = { lots: parsed, fetchedAt: Date.now() };
    }
    return parsed;
  })();

  try {
    return await yunlinStaticInFlight;
  } finally {
    yunlinStaticInFlight = null;
  }
}

// ==========================================
// 7B. Miaoli County Official Parking (苗栗通 APP / miaoparking.jotangi.net)
// ==========================================
interface MiaoliParkingLot {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  totalSpaces: number | null;
  chargingTotalSpaces: number | null;
  fareDescription: string;
  updatedAt: string | null;
  facilities?: ParkingFacilities;
}

const MIAOLI_PARKING_MAP_URL = 'https://miaoparking.jotangi.net/parking_miaoli/map_parking.php';
const MIAOLI_CACHE_TTL_MS = 30 * 60 * 1000;
let miaoliParkingCache: { lots: MiaoliParkingLot[]; fetchedAt: number } | null = null;
let miaoliParkingInFlight: Promise<MiaoliParkingLot[]> | null = null;

function cleanMiaoliRule(val: unknown): string {
  const s = String(val ?? '').replace(/\s+/g, ' ').trim();
  if (!s || s === '無' || s === '-' || s === 'null' || s === 'undefined') {
    return '';
  }
  return s;
}

async function fetchMiaoliParkingLots(): Promise<MiaoliParkingLot[]> {
  if (miaoliParkingCache && Date.now() - miaoliParkingCache.fetchedAt < MIAOLI_CACHE_TTL_MS) {
    return miaoliParkingCache.lots;
  }
  if (miaoliParkingInFlight) {
    return miaoliParkingInFlight;
  }

  miaoliParkingInFlight = (async (): Promise<MiaoliParkingLot[]> => {
    const resp = await fetch(MIAOLI_PARKING_MAP_URL, {
      headers: {
        Accept: 'text/html,application/xhtml+xml,*/*',
        'User-Agent': 'ParkPulseTW/1.0',
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!resp.ok) {
      throw new Error(`苗栗通停車地圖服務回應錯誤 (${resp.status})`);
    }
    const html = await resp.text();
    const match = html.match(/const\s+parkingLots\s*=\s*(\[[\s\S]*?\]);/);
    if (!match?.[1]) {
      throw new Error('苗栗通停車地圖資料解析失敗');
    }

    const rawLots = JSON.parse(match[1]) as Array<{
      ud?: string | number;
      parkinglot_name?: string;
      total?: string | number | null;
      car?: string | number | null;
      sedan?: string | number | null;
      car_handicap?: string | number | null;
      motorcycle?: string | number | null;
      motorcycle_handicap?: string | number | null;
      women_children?: string | number | null;
      electric_car?: string | number | null;
      open_time?: string | null;
      remark?: string | null;
      latitude?: string | number | null;
      longitude?: string | number | null;
      parkinglot_created_at?: string | null;
      parkinglot_updated_at?: string | null;
      sedan_rule?: string | null;
      car_rule?: string | null;
      motorcycle_rule?: string | null;
      electric_car_rule?: string | null;
      monthly_amount?: string | null;
    }>;

    const byId = new Map<string, MiaoliParkingLot>();
    for (const row of Array.isArray(rawLots) ? rawLots : []) {
      if (!row || typeof row !== 'object') continue;
      const lat = Number(row.latitude);
      const lng = Number(row.longitude);
      if (
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        lat < 24.2 ||
        lat > 24.85 ||
        lng < 120.5 ||
        lng > 121.3
      ) {
        continue;
      }

      const id = String(row.ud ?? '').trim() || `${lat.toFixed(5)}-${lng.toFixed(5)}`;
      const name = String(row.parkinglot_name ?? '').trim();
      if (!name) continue;

      const carSpaces =
        parsePositiveInt(row.car) ||
        parsePositiveInt(row.sedan) ||
        parsePositiveInt(row.total);
      const handicapSpaces = parsePositiveInt(row.car_handicap);
      const womenSpaces = parsePositiveInt(row.women_children);
      const electricSpaces = parsePositiveInt(row.electric_car);
      const motoSpaces =
        parsePositiveInt(row.motorcycle) + parsePositiveInt(row.motorcycle_handicap);

      const fareParts: string[] = [];
      const sedanRule = cleanMiaoliRule(row.sedan_rule);
      const carRule = cleanMiaoliRule(row.car_rule);
      const motoRule = cleanMiaoliRule(row.motorcycle_rule);
      const electricRule = cleanMiaoliRule(row.electric_car_rule);
      const monthly = cleanMiaoliRule(row.monthly_amount);
      const openTime = cleanMiaoliRule(row.open_time);
      const remark = cleanMiaoliRule(row.remark);

      if (sedanRule) fareParts.push(`小客車：${sedanRule}`);
      if (carRule) fareParts.push(`大型車：${carRule}`);
      if (motoRule) fareParts.push(`機車：${motoRule}`);
      if (electricRule) fareParts.push(`充電：${electricRule}`);
      if (monthly) fareParts.push(`月租：${monthly}`);
      if (openTime) fareParts.push(`開放時間：${openTime}`);
      if (remark) fareParts.push(remark);

      const fareDescription =
        fareParts.length > 0 ? fareParts.join('；') : '依苗栗通公告費率計費';

      const detected = detectFacilitiesFromTexts(name, fareDescription);
      const facilities: ParkingFacilities = { ...(detected ?? {}) };
      if (handicapSpaces > 0) facilities.disabled = true;
      if (womenSpaces > 0) facilities.women = true;
      if (electricSpaces > 0) facilities.charging = true;
      if (motoSpaces > 0) facilities.motorcycle = true;

      const updatedAt =
        cleanMiaoliRule(row.parkinglot_updated_at) ||
        cleanMiaoliRule(row.parkinglot_created_at) ||
        null;

      if (!byId.has(id)) {
        byId.set(id, {
          id,
          name,
          address: '苗栗縣',
          lat,
          lng,
          totalSpaces: carSpaces > 0 ? carSpaces : null,
          chargingTotalSpaces: electricSpaces > 0 ? electricSpaces : null,
          fareDescription,
          updatedAt,
          facilities: Object.keys(facilities).length > 0 ? facilities : undefined,
        });
      }
    }

    const parsed = Array.from(byId.values());
    if (parsed.length > 0) {
      miaoliParkingCache = { lots: parsed, fetchedAt: Date.now() };
    }
    return parsed;
  })();

  try {
    return await miaoliParkingInFlight;
  } finally {
    miaoliParkingInFlight = null;
  }
}

// ==========================================
// 8. NLSC National Parking Landmarks (All 22 Taiwan Cities/Counties, Load-Once)
// ==========================================
interface NlscParkingLandmark {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  fareDescription: string;
}

const NLSC_LANDMARK_QUERY_URL = 'https://maps.nlsc.gov.tw/T09/pro/landmarkquery.action';
const CITY_TO_NLSC_COUNTRY: Record<string, { code: string; nameZh: string }> = {
  Taipei: { code: 'A', nameZh: '台北市' },
  NewTaipei: { code: 'F', nameZh: '新北市' },
  Keelung: { code: 'C', nameZh: '基隆市' },
  Taoyuan: { code: 'H', nameZh: '桃園市' },
  Hsinchu: { code: 'O', nameZh: '新竹市' },
  HsinchuCounty: { code: 'J', nameZh: '新竹縣' },
  MiaoliCounty: { code: 'K', nameZh: '苗栗縣' },
  Taichung: { code: 'B', nameZh: '台中市' },
  ChanghuaCounty: { code: 'N', nameZh: '彰化縣' },
  NantouCounty: { code: 'M', nameZh: '南投縣' },
  YunlinCounty: { code: 'P', nameZh: '雲林縣' },
  Chiayi: { code: 'I', nameZh: '嘉義市' },
  ChiayiCounty: { code: 'Q', nameZh: '嘉義縣' },
  Tainan: { code: 'D', nameZh: '台南市' },
  Kaohsiung: { code: 'E', nameZh: '高雄市' },
  PingtungCounty: { code: 'T', nameZh: '屏東縣' },
  YilanCounty: { code: 'G', nameZh: '宜蘭縣' },
  HualienCounty: { code: 'U', nameZh: '花蓮縣' },
  TaitungCounty: { code: 'V', nameZh: '台東縣' },
  PenghuCounty: { code: 'X', nameZh: '澎湖縣' },
  KinmenCounty: { code: 'W', nameZh: '金門縣' },
  LienchiangCounty: { code: 'Z', nameZh: '連江縣' },
};

const nlscLandmarksCache = new Map<string, NlscParkingLandmark[]>();
const nlscLandmarksInFlight = new Map<string, Promise<NlscParkingLandmark[]>>();

async function fetchCityNlscLandmarks(city: string): Promise<NlscParkingLandmark[]> {
  const nlscMeta = CITY_TO_NLSC_COUNTRY[city];
  if (!nlscMeta) {
    return [];
  }

  const cached = nlscLandmarksCache.get(city);
  if (cached) {
    return cached;
  }
  const inFlight = nlscLandmarksInFlight.get(city);
  if (inFlight) {
    return inFlight;
  }

  const promise = (async (): Promise<NlscParkingLandmark[]> => {
    const body = new URLSearchParams({
      type: '9960204', // NLSC 交通運輸設施 -> 停車場
      country: nlscMeta.code,
    }).toString();

    let html = '';
    let lastError: Error | null = null;
    const startedAt = Date.now();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0 && Date.now() - startedAt > 3000) break;
      try {
        const resp = await fetch(NLSC_LANDMARK_QUERY_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            Referer: 'https://maps.nlsc.gov.tw/T09/mapshow.action',
            Accept: 'text/html, */*; q=0.01',
            'User-Agent': 'ParkPulseTW/1.0',
          },
          body,
          signal: AbortSignal.timeout(5000),
        });
        if (!resp.ok) {
          throw new Error(`NLSC 地標查詢回應錯誤 (${resp.status})`);
        }
        const text = await resp.text();
        if (!text.includes('flytopos') && !text.includes('地標檢索共')) {
          throw new Error(`NLSC ${nlscMeta.nameZh}停車場地標資料格式異常`);
        }
        html = text;
        lastError = null;
        break;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error('NLSC 地標查詢失敗');
      }
    }

    if (lastError) {
      throw lastError;
    }

    const pattern =
      /flytopos\(\s*'landmark'\s*,\s*'([^']+)'\s*,\s*'([^']+)'\s*,\s*'[^']*'\s*,\s*'([^']*)'\s*\)/g;
    const dedup = new Map<string, NlscParkingLandmark>();
    const codePrefix = nlscMeta.code.toLowerCase();
    let idx = 0;
    for (const match of html.matchAll(pattern)) {
      const lng = Number(match[1]);
      const lat = Number(match[2]);
      const name = stripHtmlTagsAndDecode(match[3] ?? '');
      if (
        !name ||
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        lat < 21.8 ||
        lat > 26.5 ||
        lng < 118.0 ||
        lng > 122.2
      ) {
        continue;
      }

      const dedupKey = `${name}-${lat.toFixed(6)}-${lng.toFixed(6)}`;
      if (dedup.has(dedupKey)) continue;
      idx += 1;
      dedup.set(dedupKey, {
        id: `nlsc-${codePrefix}-${idx}`,
        name,
        address: `${nlscMeta.nameZh}（NLSC 國土測繪中心地標）`,
        lat,
        lng,
        fareDescription: '收費與車位依現場公告為主',
      });
    }

    const parsed = Array.from(dedup.values());
    if (parsed.length > 0) {
      nlscLandmarksCache.set(city, parsed);
    }
    return parsed;
  })();

  nlscLandmarksInFlight.set(city, promise);
  try {
    return await promise;
  } finally {
    nlscLandmarksInFlight.delete(city);
  }
}

interface UnifiedParkingSpotRecord {
  id: string;
  name: string;
  type: 'offstreet' | 'onstreet';
  address: string;
  lat: number;
  lng: number;
  distanceMeters: number;
  availableSpaces: number;
  totalSpaces: number | null;
  chargingAvailableSpaces?: number | null;
  chargingTotalSpaces?: number | null;
  fareDescription: string;
  serviceStatus: string;
  updatedAt: string | null;
  isStatic?: boolean;
  facilities?: ParkingFacilities;
  availableFacilities?: ParkingFacilities;
  unavailableFacilities?: ParkingFacilities;
}

interface OfficialNearestMeta {
  city: string;
  filter: string;
  totalOffStreetWithData: number;
  totalOnStreetWithData: number;
  onStreetAvailableInCity: boolean;
  dataSource: string;
  dataMode?: 'realtime' | 'static' | 'mixed';
  fetchedAt: string;
}

function normalizeParkingNameForDedup(rawName: string): string {
  return rawName
    .trim()
    .toLowerCase()
    .replace(/台/g, '臺')
    .replace(/(?:（[^）]*）|\([^)]*\))/g, '')
    .replace(/(?:公有|民營|收費|附設|臨時|立體|地下|平面)?停車場|停車場|場|站/g, '')
    .replace(/[\s\-_.,，、·・/\\()（）[\]【】]/g, '');
}

function isDuplicateOfOfficialOffStreet(
  nlsc: NlscParkingLandmark,
  officialOffStreet: Array<{ name: string; normName: string; lat: number; lng: number }>
): boolean {
  const nlscNorm = normalizeParkingNameForDedup(nlsc.name);
  for (const off of officialOffStreet) {
    const dist = haversineMeters(nlsc.lat, nlsc.lng, off.lat, off.lng);
    if (dist <= 35) {
      return true;
    }
    if (
      dist <= 150 &&
      nlscNorm.length >= 2 &&
      off.normName.length >= 2 &&
      (nlscNorm === off.normName ||
        nlscNorm.includes(off.normName) ||
        off.normName.includes(nlscNorm))
    ) {
      return true;
    }
  }
  return false;
}

const OFFICIAL_STATIC_LOCAL_OFFSET_M = 400;
const NLSC_AUXILIARY_OFFSET_M = 1200;

function computeFusedNearestParkingPayload(params: {
  lat: number;
  lng: number;
  wantOffStreet: boolean;
  officialSpots: UnifiedParkingSpotRecord[];
  officialMeta: OfficialNearestMeta;
  nlscLandmarks: NlscParkingLandmark[];
  preferRealtimeOverStatic?: boolean;
}): {
  spots: UnifiedParkingSpotRecord[];
  meta: OfficialNearestMeta & {
    dataMode: 'realtime' | 'static' | 'mixed';
    nlscSupplemented: boolean;
    totalNlscWithData: number;
  };
} {
  const {
    lat,
    lng,
    wantOffStreet,
    officialSpots,
    officialMeta,
    nlscLandmarks,
    preferRealtimeOverStatic = false,
  } = params;

  const dedupedOfficial: UnifiedParkingSpotRecord[] = [];
  const seenIds = new Set<string>();
  for (const s of officialSpots) {
    if (seenIds.has(s.id)) continue;
    seenIds.add(s.id);
    dedupedOfficial.push(s);
  }

  const officialOffStreetForDedup = dedupedOfficial
    .filter((s) => s.type === 'offstreet')
    .map((s) => ({
      name: s.name,
      normName: normalizeParkingNameForDedup(s.name),
      lat: s.lat,
      lng: s.lng,
    }));

  const nlscSpots: UnifiedParkingSpotRecord[] = [];
  if (wantOffStreet) {
    for (const lm of nlscLandmarks) {
      if (isDuplicateOfOfficialOffStreet(lm, officialOffStreetForDedup)) {
        continue;
      }
      nlscSpots.push({
        id: lm.id,
        name: lm.name,
        type: 'offstreet',
        address: lm.address,
        lat: lm.lat,
        lng: lm.lng,
        distanceMeters: haversineMeters(lat, lng, lm.lat, lm.lng),
        availableSpaces: 0,
        totalSpaces: null,
        fareDescription: lm.fareDescription,
        serviceStatus: '依現場為主',
        updatedAt: null,
        isStatic: true,
      });
    }
  }

  const combined = [...dedupedOfficial, ...nlscSpots];
  const scoreOf = (spot: UnifiedParkingSpotRecord): number => {
    if (spot.id.startsWith('nlsc-')) {
      return spot.distanceMeters + NLSC_AUXILIARY_OFFSET_M;
    }
    if (preferRealtimeOverStatic && spot.isStatic) {
      return spot.distanceMeters + OFFICIAL_STATIC_LOCAL_OFFSET_M;
    }
    return spot.distanceMeters;
  };

  combined.sort((a, b) => {
    const diff = scoreOf(a) - scoreOf(b);
    if (diff !== 0) return diff;
    return a.distanceMeters - b.distanceMeters;
  });

  const topFive = combined.slice(0, 5);
  const hasOfficialInTop = topFive.some((s) => !s.id.startsWith('nlsc-'));
  const hasNlscInTop = topFive.some((s) => s.id.startsWith('nlsc-'));
  const hasRealtime = topFive.some((s) => !s.isStatic);
  const hasStatic = topFive.some((s) => Boolean(s.isStatic));

  const dataMode: 'realtime' | 'static' | 'mixed' =
    topFive.length === 0
      ? officialMeta.dataMode ?? 'realtime'
      : hasRealtime && hasStatic
        ? 'mixed'
        : hasRealtime
          ? 'realtime'
          : 'static';

  const dataSource =
    !hasOfficialInTop && hasNlscInTop
      ? 'nlsc'
      : officialMeta.dataSource === 'nlsc' && hasOfficialInTop
        ? officialMeta.dataSource
        : officialMeta.dataSource;

  return {
    spots: topFive,
    meta: {
      ...officialMeta,
      totalOffStreetWithData:
        officialMeta.totalOffStreetWithData > 0
          ? officialMeta.totalOffStreetWithData
          : nlscLandmarks.length,
      dataSource,
      dataMode,
      nlscSupplemented: hasOfficialInTop && hasNlscInTop,
      totalNlscWithData: nlscLandmarks.length,
    },
  };
}

interface ParsedStaticCarPark {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  totalSpaces: number | null;
  fareDescription: string;
  facilities?: ParkingFacilities;
}

interface ParsedOffStreetAvail {
  id: string;
  availableSpaces: number;
  totalSpaces: number | null;
  serviceStatus: number;
  updatedAt: string | null;
  facilities?: ParkingFacilities;
  availableFacilities?: ParkingFacilities;
  unavailableFacilities?: ParkingFacilities;
}

interface ParsedStaticSegment {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  paths: Array<Array<{ lat: number; lng: number }>>;
  totalSpaces: number | null;
  fareDescription: string;
}

interface ParsedOnStreetAvail {
  id: string;
  name?: string;
  lat?: number;
  lng?: number;
  availableSpaces: number;
  totalSpaces: number | null;
  serviceStatus: number;
  updatedAt: string | null;
  spotStatuses: Array<{ id: string; status: number; updatedAt: string | null }>;
}

interface ParsedStaticSpot {
  id: string;
  segmentId: string;
  lat: number;
  lng: number;
  polygon?: Array<{ lat: number; lng: number }>;
}

function getActiveCredentials(): {
  clientId: string;
  clientSecret: string;
  source: 'env';
} | null {
  const envId = process.env.TDX_CLIENT_ID?.trim();
  const envSecret = process.env.TDX_CLIENT_SECRET?.trim();
  if (envId && envSecret) {
    return { clientId: envId, clientSecret: envSecret, source: 'env' };
  }
  return null;
}

async function fetchTdxAccessToken(
  clientId: string,
  clientSecret: string,
  forceRefresh = false
): Promise<string> {
  const credentialKey = `${clientId}:${clientSecret.slice(0, 6)}`;
  const now = Date.now();
  if (
    !forceRefresh &&
    tokenCache &&
    tokenCache.credentialKey === credentialKey &&
    tokenCache.expiresAt > now
  ) {
    return tokenCache.accessToken;
  }

  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: clientId,
    client_secret: clientSecret,
  });

  const resp = await fetch(TDX_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: body.toString(),
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`TDX auth failed (${resp.status}): ${errText.slice(0, 180)}`);
  }

  const json = (await resp.json()) as { access_token?: string; expires_in?: number };
  if (!json.access_token) {
    throw new Error('TDX auth response missing access_token');
  }

  const expiresInSec = typeof json.expires_in === 'number' ? json.expires_in : 3600;
  tokenCache = {
    accessToken: json.access_token,
    expiresAt: now + Math.max(60, expiresInSec - 120) * 1000,
    credentialKey,
  };
  return tokenCache.accessToken;
}

async function fetchTdxJson(url: string, token: string): Promise<unknown | null> {
  const resp = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    },
  });

  if (resp.status === 404 || resp.status === 204) {
    return null;
  }
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    const err = new Error(`TDX API ${resp.status}: ${errText.slice(0, 160)}`) as Error & {
      status?: number;
    };
    err.status = resp.status;
    throw err;
  }
  return resp.json();
}

function readLocalizedText(val: unknown): string {
  if (!val) return '';
  if (typeof val === 'string') return val.trim();
  if (typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    const zh = obj.Zh_tw ?? obj.Zh_TW ?? obj.zh_tw ?? obj.Name;
    const en = obj.En ?? obj.en;
    if (typeof zh === 'string' && zh.trim()) return zh.trim();
    if (typeof en === 'string' && en.trim()) return en.trim();
  }
  return '';
}

function parseWktPointOrCentroid(wkt: unknown): { lat: number; lng: number } | null {
  if (typeof wkt !== 'string') return null;
  const matches = [...wkt.matchAll(/(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/g)];
  if (matches.length === 0) return null;

  let sumLng = 0;
  let sumLat = 0;
  let count = 0;
  for (const m of matches) {
    const lng = Number(m[1]);
    const lat = Number(m[2]);
    if (Number.isFinite(lat) && Number.isFinite(lng) && lat >= 18 && lat <= 28 && lng >= 117 && lng <= 125) {
      sumLng += lng;
      sumLat += lat;
      count += 1;
    }
  }
  if (count === 0) return null;
  return { lat: sumLat / count, lng: sumLng / count };
}

function parseCoordSequence(seq: string): Array<{ lat: number; lng: number }> {
  const pts: Array<{ lat: number; lng: number }> = [];
  for (const pair of seq.split(',')) {
    const m = pair.trim().match(/^(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/);
    if (!m) continue;
    const lng = Number(m[1]);
    const lat = Number(m[2]);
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
  return pts;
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
    const pts = parseCoordSequence(rm[1]);
    if (pts.length > 0) {
      paths.push(pts);
    }
  }
  return { paths, isPolygon };
}

function extractCoords(obj: Record<string, unknown>): { lat: number; lng: number } | null {
  const posObj =
    (obj.CarParkPosition as Record<string, unknown> | undefined) ??
    (obj.CarPosition as Record<string, unknown> | undefined) ??
    (obj.ParkingSegmentPosition as Record<string, unknown> | undefined) ??
    (obj.ParkingSpotPosition as Record<string, unknown> | undefined) ??
    (obj.Position as Record<string, unknown> | undefined) ??
    obj;

  const latRaw =
    posObj.PositionLat ?? posObj.Lat ?? posObj.lat ?? obj.PositionLat ?? obj.Lat ?? obj.lat;
  const lngRaw =
    posObj.PositionLon ??
    posObj.PositionLng ??
    posObj.Lon ??
    posObj.lon ??
    posObj.Lng ??
    posObj.lng ??
    obj.PositionLon ??
    obj.PositionLng ??
    obj.lng ??
    obj.lon;

  const lat = Number(latRaw);
  const lng = Number(lngRaw);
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

  return parseWktPointOrCentroid(obj.Geometry ?? obj.WKT ?? obj.SegmentGeometry ?? obj.SpotGeometry);
}

function unwrapArray(payload: unknown, candidateKeys: string[]): Record<string, unknown>[] {
  if (Array.isArray(payload)) {
    return payload.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
  }
  if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    for (const key of candidateKeys) {
      if (Array.isArray(obj[key])) {
        return (obj[key] as unknown[]).filter(
          (x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')
        );
      }
    }
    for (const val of Object.values(obj)) {
      if (Array.isArray(val)) {
        return val.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
      }
    }
  }
  return [];
}

function extractAvailableSpaces(item: Record<string, unknown>): number {
  const direct = item.AvailableSpaces;
  if (typeof direct === 'number' && Number.isFinite(direct)) {
    return direct;
  }
  if (Array.isArray(item.Availabilities)) {
    const entries = item.Availabilities as Record<string, unknown>[];
    // SpaceType 1 = 小型車 (Car). Prefer car spaces if specified, otherwise sum valid non-negative spaces.
    const carEntry = entries.find((e) => Number(e.SpaceType) === 1);
    if (carEntry && typeof carEntry.AvailableSpaces === 'number') {
      return carEntry.AvailableSpaces;
    }
    let sum = 0;
    let found = false;
    for (const e of entries) {
      if (typeof e.AvailableSpaces === 'number' && e.AvailableSpaces >= 0) {
        sum += e.AvailableSpaces;
        found = true;
      }
    }
    if (found) return sum;
  }
  if (Array.isArray(item.ParkingSpotAvailabilities)) {
    const spots = item.ParkingSpotAvailabilities as Record<string, unknown>[];
    const hasTwo = spots.some((s) => Number(s.SpotStatus) === 2);
    return spots.filter((s) => Number(s.SpotStatus) === (hasTwo ? 2 : 0)).length;
  }
  return -1;
}

function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c);
}

function parseTdxOffStreetCarParksPayload(
  city: string,
  payload: unknown
): ParsedStaticCarPark[] {
  const rows = unwrapArray(payload, ['CarParks', 'carParks', 'carparks', 'items', 'data']);
  const parsed: ParsedStaticCarPark[] = [];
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
        ? normalizeFacilities(row.facilities as ParkingFacilities)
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

async function getOffStreetCarParks(
  city: string,
  token?: string | null
): Promise<ParsedStaticCarPark[]> {
  const cached = staticOffStreetCache.get(city);
  const localLocated = await resolveLocalTdxStaticFile(city, 'offstreet-carparks.json');
  if (localLocated) {
    if (
      cached &&
      cached.sourcePath === localLocated.filePath &&
      cached.sourceMtimeMs === localLocated.mtimeMs
    ) {
      return cached.data;
    }
    const localJson = await readLocalTdxStaticJson(city, 'offstreet-carparks.json');
    if (localJson) {
      const parsedLocal = parseTdxOffStreetCarParksPayload(city, localJson.payload);
      if (parsedLocal.length > 0) {
        staticOffStreetCache.set(city, {
          data: parsedLocal,
          expiresAt: Number.POSITIVE_INFINITY,
          sourcePath: localJson.filePath,
          sourceMtimeMs: localJson.mtimeMs,
        });
        return parsedLocal;
      }
    }
  }

  const remoteBase = getRemoteTdxStaticBaseUrl();
  if (remoteBase) {
    if (
      cached &&
      cached.remoteBaseUrl === remoteBase &&
      cached.remoteCheckedAt &&
      Date.now() - cached.remoteCheckedAt < REMOTE_TDX_MANIFEST_TTL_MS
    ) {
      return cached.data;
    }
    const remoteRes = await readRemoteTdxStaticJson(
      city,
      'offstreet-carparks.json',
      cached?.remoteBaseUrl === remoteBase ? cached.remoteVersionToken : null
    );
    if (remoteRes.status === 'unchanged' && cached?.remoteBaseUrl === remoteBase) {
      cached.remoteCheckedAt = Date.now();
      return cached.data;
    }
    if (remoteRes.status === 'updated') {
      const parsedRemote = parseTdxOffStreetCarParksPayload(city, remoteRes.payload);
      if (parsedRemote.length > 0) {
        staticOffStreetCache.set(city, {
          data: parsedRemote,
          expiresAt: Number.POSITIVE_INFINITY,
          remoteBaseUrl: remoteRes.baseUrl,
          remoteVersionToken: remoteRes.versionToken,
          remoteCheckedAt: Date.now(),
        });
        return parsedRemote;
      }
    } else if (cached?.remoteBaseUrl === remoteBase && cached.data.length > 0) {
      cached.remoteCheckedAt = Date.now();
      return cached.data;
    }
  }

  if (cached && !cached.sourcePath && !cached.remoteBaseUrl && cached.expiresAt > Date.now()) {
    return cached.data;
  }
  if (!token) {
    return [];
  }

  const url = `${TDX_API_BASE}/OffStreet/CarPark/City/${encodeURIComponent(city)}?$format=JSON`;
  const payload = await fetchTdxJson(url, token);
  const parsed = parseTdxOffStreetCarParksPayload(city, payload);

  staticOffStreetCache.set(city, {
    data: parsed,
    expiresAt: Date.now() + 30 * 60 * 1000,
  });
  return parsed;
}

async function getOffStreetAvailability(
  city: string,
  token: string
): Promise<ParsedOffStreetAvail[]> {
  const cached = availOffStreetCache.get(city);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  const url = `${TDX_API_BASE}/OffStreet/ParkingAvailability/City/${encodeURIComponent(
    city
  )}?$format=JSON`;
  const payload = await fetchTdxJson(url, token);
  const rows = unwrapArray(payload, ['ParkingAvailabilities']);
  const parsed: ParsedOffStreetAvail[] = [];

  for (const row of rows) {
    const id = String(row.CarParkID ?? '').trim();
    if (!id) continue;
    const availableSpaces = extractAvailableSpaces(row);
    const totalRaw = Number(row.TotalSpaces ?? row.NumberOfSpaces);
    const totalSpaces = Number.isFinite(totalRaw) && totalRaw > 0 ? totalRaw : null;
    const serviceStatus = Number(row.ServiceStatus ?? 1);
    const updatedAt =
      typeof row.SrcUpdateTime === 'string'
        ? row.SrcUpdateTime
        : typeof row.UpdateTime === 'string'
          ? row.UpdateTime
          : null;

    let tdxWomen = false;
    let tdxDisabled = false;
    let tdxCharging = false;
    let tdxTruck = false;
    let tdxAvailWomen = false;
    let tdxAvailDisabled = false;
    let tdxAvailCharging = false;
    let tdxAvailTruck = false;
    let tdxZeroWomen = false;
    let tdxZeroDisabled = false;
    let tdxZeroCharging = false;
    let tdxZeroTruck = false;
    if (Array.isArray(row.Availabilities)) {
      for (const av of row.Availabilities as Record<string, unknown>[]) {
        const st = Number(av.SpaceType);
        const nTotal = Number(av.NumberOfSpaces);
        const nAvail = Number(av.AvailableSpaces);
        if (
          (Number.isFinite(nTotal) && nTotal > 0) ||
          (Number.isFinite(nAvail) && nAvail > 0)
        ) {
          if (st === 7 || st === 8) tdxWomen = true;
          if (st === 9) tdxDisabled = true;
          if (st === 11) tdxCharging = true;
          if (st === 6 || st === 14) tdxTruck = true;
        }
        if (Number.isFinite(nAvail) && nAvail > 0) {
          if (st === 7 || st === 8) tdxAvailWomen = true;
          if (st === 9) tdxAvailDisabled = true;
          if (st === 11) tdxAvailCharging = true;
          if (st === 6 || st === 14) tdxAvailTruck = true;
        }
        if (Number.isFinite(nTotal) && nTotal > 0 && Number.isFinite(nAvail) && nAvail === 0) {
          if (st === 7 || st === 8) tdxZeroWomen = true;
          if (st === 9) tdxZeroDisabled = true;
          if (st === 11) tdxZeroCharging = true;
          if (st === 6 || st === 14) tdxZeroTruck = true;
        }
      }
    }

    parsed.push({
      id,
      availableSpaces,
      totalSpaces,
      serviceStatus,
      updatedAt,
      facilities: normalizeFacilities({
        charging: tdxCharging,
        women: tdxWomen,
        disabled: tdxDisabled,
        truck: tdxTruck,
      }),
      availableFacilities: normalizeFacilities({
        charging: tdxAvailCharging,
        women: tdxAvailWomen,
        disabled: tdxAvailDisabled,
        truck: tdxAvailTruck,
      }),
      unavailableFacilities: normalizeFacilities({
        charging: tdxCharging && !tdxAvailCharging && tdxZeroCharging,
        women: tdxWomen && !tdxAvailWomen && tdxZeroWomen,
        disabled: tdxDisabled && !tdxAvailDisabled && tdxZeroDisabled,
        truck: tdxTruck && !tdxAvailTruck && tdxZeroTruck,
      }),
    });
  }

  availOffStreetCache.set(city, {
    data: parsed,
    expiresAt: Date.now() + 45 * 1000,
  });
  return parsed;
}

function parseTdxOnStreetSegmentsPayload(payload: unknown): ParsedStaticSegment[] {
  const rows = unwrapArray(payload, [
    'ParkingSegments',
    'CurbParkingSegments',
    'segments',
    'items',
    'data',
  ]);
  const parsed: ParsedStaticSegment[] = [];
  const seenIds = new Set<string>();

  for (const row of rows) {
    const id = String(row.ParkingSegmentID ?? row.RoadID ?? row.id ?? '').trim();
    const name =
      readLocalizedText(row.ParkingSegmentName ?? row.RoadName ?? row.name) || '路邊停車路段';
    const coords = extractCoords(row);
    if (!id || !coords || seenIds.has(id)) continue;
    seenIds.add(id);

    const paths = Array.isArray(row.paths)
      ? (row.paths as Array<Array<{ lat: number; lng: number }>>)
      : parseWktPaths(row.Geometry ?? row.WKT ?? row.SegmentGeometry).paths;
    const totalRaw = Number(row.TotalSpaces ?? row.NumberOfSpaces ?? row.totalSpaces);
    const totalSpaces = Number.isFinite(totalRaw) && totalRaw > 0 ? totalRaw : null;
    const address =
      readLocalizedText(row.RoadName ?? row.Address ?? row.address) || name;
    const fareDescription =
      readLocalizedText(row.FareDescription ?? row.fareDescription) || '依路段公告費率收費';

    parsed.push({
      id,
      name,
      address,
      lat: coords.lat,
      lng: coords.lng,
      paths,
      totalSpaces,
      fareDescription,
    });
  }

  return parsed;
}

async function getOnStreetSegments(
  city: string,
  token?: string | null
): Promise<ParsedStaticSegment[]> {
  const cached = staticOnStreetCache.get(city);
  const localLocated = await resolveLocalTdxStaticFile(city, 'onstreet-segments.json');
  if (localLocated) {
    if (
      cached &&
      cached.sourcePath === localLocated.filePath &&
      cached.sourceMtimeMs === localLocated.mtimeMs
    ) {
      return cached.data;
    }
    const localJson = await readLocalTdxStaticJson(city, 'onstreet-segments.json');
    if (localJson) {
      const parsedLocal = parseTdxOnStreetSegmentsPayload(localJson.payload);
      if (parsedLocal.length > 0) {
        staticOnStreetCache.set(city, {
          data: parsedLocal,
          expiresAt: Number.POSITIVE_INFINITY,
          sourcePath: localJson.filePath,
          sourceMtimeMs: localJson.mtimeMs,
        });
        return parsedLocal;
      }
    }
  }

  const remoteBase = getRemoteTdxStaticBaseUrl();
  if (remoteBase) {
    if (
      cached &&
      cached.remoteBaseUrl === remoteBase &&
      cached.remoteCheckedAt &&
      Date.now() - cached.remoteCheckedAt < REMOTE_TDX_MANIFEST_TTL_MS
    ) {
      return cached.data;
    }
    const remoteRes = await readRemoteTdxStaticJson(
      city,
      'onstreet-segments.json',
      cached?.remoteBaseUrl === remoteBase ? cached.remoteVersionToken : null
    );
    if (remoteRes.status === 'unchanged' && cached?.remoteBaseUrl === remoteBase) {
      cached.remoteCheckedAt = Date.now();
      return cached.data;
    }
    if (remoteRes.status === 'updated') {
      const parsedRemote = parseTdxOnStreetSegmentsPayload(remoteRes.payload);
      if (parsedRemote.length > 0) {
        staticOnStreetCache.set(city, {
          data: parsedRemote,
          expiresAt: Number.POSITIVE_INFINITY,
          remoteBaseUrl: remoteRes.baseUrl,
          remoteVersionToken: remoteRes.versionToken,
          remoteCheckedAt: Date.now(),
        });
        return parsedRemote;
      }
    } else if (cached?.remoteBaseUrl === remoteBase && cached.data.length > 0) {
      cached.remoteCheckedAt = Date.now();
      return cached.data;
    }
  }

  if (cached && !cached.sourcePath && !cached.remoteBaseUrl && cached.expiresAt > Date.now()) {
    return cached.data;
  }
  if (!token) {
    return [];
  }

  const candidateUrls = [
    `${TDX_API_BASE}/OnStreet/ParkingSegment/City/${encodeURIComponent(city)}?$format=JSON`,
    `${TDX_API_BASE}/OnStreet/ParkingSegment/${encodeURIComponent(city)}?$format=JSON`,
  ];

  let parsed: ParsedStaticSegment[] = [];
  for (const url of candidateUrls) {
    try {
      const payload = await fetchTdxJson(url, token);
      if (payload) {
        parsed = parseTdxOnStreetSegmentsPayload(payload);
        if (parsed.length > 0) break;
      }
    } catch {
      // Some cities do not expose OnStreet ParkingSegment; try next candidate
    }
  }

  staticOnStreetCache.set(city, {
    data: parsed,
    expiresAt: Date.now() + 30 * 60 * 1000,
  });
  return parsed;
}

async function getOnStreetAvailability(
  city: string,
  token: string
): Promise<ParsedOnStreetAvail[]> {
  const cached = availOnStreetCache.get(city);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  const candidateUrls = [
    `${TDX_API_BASE}/OnStreet/ParkingSegmentAvailability/City/${encodeURIComponent(
      city
    )}?$format=JSON`,
    `${TDX_API_BASE}/OnStreet/ParkingSegmentAvailability/${encodeURIComponent(
      city
    )}?$format=JSON`,
  ];

  let rows: Record<string, unknown>[] = [];
  for (const url of candidateUrls) {
    try {
      const payload = await fetchTdxJson(url, token);
      if (payload) {
        rows = unwrapArray(payload, [
          'CurbParkingSegmentAvailabilities',
          'ParkingSegmentAvailabilities',
          'ParkingSegments',
        ]);
        if (rows.length > 0) break;
      }
    } catch {
      // Gracefully handle unsupported OnStreet cities
    }
  }

  const parsed: ParsedOnStreetAvail[] = [];
  for (const row of rows) {
    const id = String(row.ParkingSegmentID ?? '').trim();
    if (!id) continue;
    const availableSpaces = extractAvailableSpaces(row);
    const totalRaw = Number(row.TotalSpaces ?? row.NumberOfSpaces);
    const totalSpaces = Number.isFinite(totalRaw) && totalRaw > 0 ? totalRaw : null;
    const serviceStatus = Number(row.ServiceStatus ?? 1);
    const coords = extractCoords(row);
    const name = readLocalizedText(row.ParkingSegmentName) || undefined;
    const updatedAt =
      typeof row.SrcUpdateTime === 'string'
        ? row.SrcUpdateTime
        : typeof row.UpdateTime === 'string'
          ? row.UpdateTime
          : null;

    const spotStatuses: Array<{ id: string; status: number; updatedAt: string | null }> = [];
    const nestedSpots =
      (row.ParkingSpotAvailabilities as Record<string, unknown>[] | undefined) ??
      (row.ParkingSpotStatusList as Record<string, unknown>[] | undefined);
    if (Array.isArray(nestedSpots)) {
      for (const s of nestedSpots) {
        const spotId = String(s.ParkingSpotID ?? '').trim();
        const st = Number(s.SpotStatus);
        const spotUpdatedAt =
          typeof s.DataCollectTime === 'string'
            ? s.DataCollectTime
            : typeof s.SrcUpdateTime === 'string'
              ? s.SrcUpdateTime
              : typeof s.UpdateTime === 'string'
                ? s.UpdateTime
                : updatedAt;
        if (spotId && Number.isFinite(st)) {
          spotStatuses.push({ id: spotId, status: st, updatedAt: spotUpdatedAt });
        }
      }
    }

    parsed.push({
      id,
      name,
      lat: coords?.lat,
      lng: coords?.lng,
      availableSpaces,
      totalSpaces,
      serviceStatus,
      updatedAt,
      spotStatuses,
    });
  }

  availOnStreetCache.set(city, {
    data: parsed,
    expiresAt: Date.now() + 45 * 1000,
  });
  return parsed;
}

function parseTdxOnStreetSpotsPayload(payload: unknown): ParsedStaticSpot[] {
  const rows = unwrapArray(payload, [
    'CurbParkingSpots',
    'ParkingSpots',
    'Spots',
    'spots',
    'items',
    'data',
  ]);
  const byId = new Map<string, ParsedStaticSpot>();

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

    const existing = byId.get(id);
    if (!existing || (!existing.polygon && polygon)) {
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

async function getOnStreetSpots(
  city: string,
  token?: string | null
): Promise<ParsedStaticSpot[]> {
  const cached = staticOnStreetSpotsCache.get(city);
  const localLocated = await resolveLocalTdxStaticFile(city, 'onstreet-spots.json');
  if (localLocated) {
    if (
      cached &&
      cached.sourcePath === localLocated.filePath &&
      cached.sourceMtimeMs === localLocated.mtimeMs
    ) {
      return cached.data;
    }
    const localJson = await readLocalTdxStaticJson(city, 'onstreet-spots.json');
    if (localJson) {
      const parsedLocal = parseTdxOnStreetSpotsPayload(localJson.payload);
      if (parsedLocal.length > 0) {
        staticOnStreetSpotsCache.set(city, {
          data: parsedLocal,
          expiresAt: Number.POSITIVE_INFINITY,
          sourcePath: localJson.filePath,
          sourceMtimeMs: localJson.mtimeMs,
        });
        return parsedLocal;
      }
    }
  }

  const remoteBase = getRemoteTdxStaticBaseUrl();
  if (remoteBase) {
    if (
      cached &&
      cached.remoteBaseUrl === remoteBase &&
      cached.remoteCheckedAt &&
      Date.now() - cached.remoteCheckedAt < REMOTE_TDX_MANIFEST_TTL_MS
    ) {
      return cached.data;
    }
    const remoteRes = await readRemoteTdxStaticJson(
      city,
      'onstreet-spots.json',
      cached?.remoteBaseUrl === remoteBase ? cached.remoteVersionToken : null
    );
    if (remoteRes.status === 'unchanged' && cached?.remoteBaseUrl === remoteBase) {
      cached.remoteCheckedAt = Date.now();
      return cached.data;
    }
    if (remoteRes.status === 'updated') {
      const parsedRemote = parseTdxOnStreetSpotsPayload(remoteRes.payload);
      if (parsedRemote.length > 0) {
        staticOnStreetSpotsCache.set(city, {
          data: parsedRemote,
          expiresAt: Number.POSITIVE_INFINITY,
          remoteBaseUrl: remoteRes.baseUrl,
          remoteVersionToken: remoteRes.versionToken,
          remoteCheckedAt: Date.now(),
        });
        return parsedRemote;
      }
    } else if (cached?.remoteBaseUrl === remoteBase && cached.data.length > 0) {
      cached.remoteCheckedAt = Date.now();
      return cached.data;
    }
  }

  if (cached && !cached.sourcePath && !cached.remoteBaseUrl && cached.expiresAt > Date.now()) {
    return cached.data;
  }
  if (!token) {
    return [];
  }

  const candidateUrls = [
    `${TDX_API_BASE}/OnStreet/ParkingSpot/City/${encodeURIComponent(city)}?$format=JSON`,
    `${TDX_API_BASE}/OnStreet/CurbParkingSpot/City/${encodeURIComponent(city)}?$format=JSON`,
  ];

  let parsed: ParsedStaticSpot[] = [];
  for (const url of candidateUrls) {
    try {
      const payload = await fetchTdxJson(url, token);
      if (payload) {
        parsed = parseTdxOnStreetSpotsPayload(payload);
        if (parsed.length > 0) break;
      }
    } catch {
      // City may not expose individual ParkingSpot static positions
    }
  }

  staticOnStreetSpotsCache.set(city, {
    data: parsed,
    expiresAt: Date.now() + 30 * 60 * 1000,
  });
  return parsed;
}

async function getOnStreetSpotAvailabilityMap(
  city: string,
  token: string,
  segAvailList: ParsedOnStreetAvail[]
): Promise<Map<string, { status: number; updatedAt: string | null }>> {
  const cached = availOnStreetSpotsCache.get(city);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  const statusMap = new Map<string, { status: number; updatedAt: string | null }>();

  for (const seg of segAvailList) {
    for (const s of seg.spotStatuses) {
      statusMap.set(s.id, { status: s.status, updatedAt: s.updatedAt ?? seg.updatedAt });
    }
  }

  const candidateUrls = [
    `${TDX_API_BASE}/OnStreet/ParkingSpotAvailability/City/${encodeURIComponent(
      city
    )}?$format=JSON`,
    `${TDX_API_BASE}/OnStreet/CurbParkingSpotAvailability/City/${encodeURIComponent(
      city
    )}?$format=JSON`,
  ];

  let anySucceeded = segAvailList.some((s) => s.spotStatuses.length > 0);
  for (const url of candidateUrls) {
    try {
      const payload = await fetchTdxJson(url, token);
      if (!payload) continue;
      const rows = unwrapArray(payload, [
        'CurbParkingSpotAvailabilities',
        'ParkingSpotAvailabilities',
        'ParkingSpotStatusList',
      ]);
      anySucceeded = true;
      if (rows.length === 0) continue;
      for (const row of rows) {
        const spotId = String(row.ParkingSpotID ?? row.SpotID ?? '').trim();
        const st = Number(row.SpotStatus);
        const spotUpdatedAt =
          typeof row.DataCollectTime === 'string'
            ? row.DataCollectTime
            : typeof row.SrcUpdateTime === 'string'
              ? row.SrcUpdateTime
              : typeof row.UpdateTime === 'string'
                ? row.UpdateTime
                : null;
        if (spotId && Number.isFinite(st)) {
          statusMap.set(spotId, {
            status: st,
            updatedAt: spotUpdatedAt ?? statusMap.get(spotId)?.updatedAt ?? null,
          });
        }
      }
      break;
    } catch {
      // City may not expose individual ParkingSpotAvailability
    }
  }

  if (anySucceeded) {
    availOnStreetSpotsCache.set(city, {
      data: statusMap,
      expiresAt: Date.now() + 45 * 1000,
    });
  }
  return statusMap;
}

const PORTAL_COOLDOWN_SHORT_MS = 2 * 60 * 1000;
const PORTAL_COOLDOWN_MS = 5 * 60 * 1000;
const PORTAL_FAILURE_WINDOW_MS = 2 * 60 * 1000;
const portalCooldownUntil = new Map<string, number>();
const portalFailureTracker = new Map<string, { count: number; lastAt: number }>();

function isPortalInCooldown(city: string): boolean {
  const until = portalCooldownUntil.get(city);
  if (!until) return false;
  if (Date.now() >= until) {
    portalCooldownUntil.delete(city);
    return false;
  }
  return true;
}

function isHardBlockNetworkError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as {
    code?: string;
    cause?: { code?: string };
  };
  const code = `${e.code ?? ''} ${e.cause?.code ?? ''}`.toUpperCase();
  return (
    code.includes('ECONNREFUSED') ||
    code.includes('ENOTFOUND') ||
    code.includes('EHOSTUNREACH')
  );
}

function isNetworkOrTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as {
    name?: string;
    message?: string;
    code?: string;
    cause?: { code?: string; message?: string };
  };
  const name = e.name ?? '';
  const msg = `${e.message ?? ''} ${e.cause?.message ?? ''}`.toLowerCase();
  const code = `${e.code ?? ''} ${e.cause?.code ?? ''}`.toUpperCase();
  return (
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    msg.includes('fetch failed') ||
    msg.includes('timeout') ||
    msg.includes('aborted') ||
    code.includes('TIMEOUT') ||
    code.includes('ECONNREFUSED') ||
    code.includes('ENOTFOUND') ||
    code.includes('EHOSTUNREACH') ||
    code.includes('ECONNRESET')
  );
}

function markPortalCooldownIfBlocked(city: string, err: unknown): void {
  if (!isNetworkOrTimeoutError(err)) return;
  const now = Date.now();
  if (isHardBlockNetworkError(err)) {
    portalCooldownUntil.set(city, now + PORTAL_COOLDOWN_MS);
    return;
  }
  // Avoid locking a city into TDX fallback on a single cold-start transient timeout
  const prev = portalFailureTracker.get(city);
  const count = prev && now - prev.lastAt <= PORTAL_FAILURE_WINDOW_MS ? prev.count + 1 : 1;
  portalFailureTracker.set(city, { count, lastAt: now });
  if (count >= 3) {
    portalCooldownUntil.set(city, now + PORTAL_COOLDOWN_MS);
  } else if (count === 2) {
    portalCooldownUntil.set(city, now + PORTAL_COOLDOWN_SHORT_MS);
  }
}

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(express.json({ limit: '16kb' }));

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  const isTrustedOrigin = (origin: string, hostHeader?: string): boolean => {
    if (
      origin === 'https://olaf-web-lab.github.io' ||
      origin === 'https://pure-parking-j7jtvuosjq-el.a.run.app' ||
      origin === 'https://localhost' ||
      origin === 'http://localhost' ||
      origin === 'capacitor://localhost'
    ) {
      return true;
    }
    if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/i.test(origin)) {
      return true;
    }
    if (/^https:\/\/[a-z0-9-]+\.asia-east1\.run\.app$/i.test(origin)) {
      return true;
    }
    if (hostHeader) {
      try {
        const parsed = new URL(origin);
        if (parsed.host.toLowerCase() === hostHeader.toLowerCase()) {
          return true;
        }
      } catch {
        return false;
      }
    }
    return false;
  };

  app.use('/api', (req, res, next) => {
    const origin = req.headers.origin;
    const hostHeader = typeof req.headers.host === 'string' ? req.headers.host : undefined;
    if (origin) {
      if (isTrustedOrigin(origin, hostHeader)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
      } else if (req.method === 'POST' || req.method === 'OPTIONS') {
        res.status(403).json({ error: 'Origin not allowed.' });
        return;
      }
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Accept');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.use('/api/parking', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  app.get('/api/parking/nearest', async (req, res) => {
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    const city = typeof req.query.city === 'string' ? req.query.city.trim() : 'Taipei';
    const filter = typeof req.query.filter === 'string' ? req.query.filter.trim() : 'all';
    const forceRefresh = req.query.refresh === '1';

    if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
      res.status(400).json({ error: 'Invalid lat/lng coordinates.' });
      return;
    }
    if (!ALLOWED_CITIES.has(city)) {
      res.status(400).json({ error: 'Unsupported Taiwan city code.' });
      return;
    }
    if (!ALLOWED_FILTERS.has(filter)) {
      res.status(400).json({ error: 'Invalid filter parameter.' });
      return;
    }

    const wantOffStreet = filter === 'all' || filter === 'offstreet';
    const wantOnStreet = filter === 'all' || filter === 'onstreet';

    const nlscLandmarksPromise = wantOffStreet
      ? fetchCityNlscLandmarks(city).catch(() => [] as NlscParkingLandmark[])
      : Promise.resolve([] as NlscParkingLandmark[]);

    const resolveNlscLandmarksFast = async (hasOfficialSpots: boolean): Promise<NlscParkingLandmark[]> => {
      if (!wantOffStreet) return [];
      const cached = nlscLandmarksCache.get(city);
      if (cached) return cached;
      if (!hasOfficialSpots) return nlscLandmarksPromise;
      return Promise.race([
        nlscLandmarksPromise,
        new Promise<NlscParkingLandmark[]>((resolve) => {
          setTimeout(() => resolve([]), 700);
        }),
      ]);
    };

    const sendWithNlscUnion = async (official: {
      spots: UnifiedParkingSpotRecord[];
      meta: OfficialNearestMeta;
      preferRealtimeOverStatic?: boolean;
    }) => {
      const nlscLandmarks = await resolveNlscLandmarksFast(official.spots.length > 0);
      res.json(
        computeFusedNearestParkingPayload({
          lat,
          lng,
          wantOffStreet,
          officialSpots: official.spots,
          officialMeta: official.meta,
          nlscLandmarks,
          preferRealtimeOverStatic: official.preferRealtimeOverStatic,
        })
      );
    };

    const tryTdxNearestFallback = async (): Promise<boolean> => {
      const creds = getActiveCredentials();
      if (!creds) return false;
      try {
        const token = await fetchTdxAccessToken(creds.clientId, creds.clientSecret);
        const [offStatic, offAvail, onStatic, onAvail] = await Promise.all([
          wantOffStreet ? getOffStreetCarParks(city, token).catch(() => [] as ParsedStaticCarPark[]) : Promise.resolve([] as ParsedStaticCarPark[]),
          wantOffStreet ? getOffStreetAvailability(city, token).catch(() => [] as ParsedOffStreetAvail[]) : Promise.resolve([] as ParsedOffStreetAvail[]),
          wantOnStreet ? getOnStreetSegments(city, token) : Promise.resolve([] as ParsedStaticSegment[]),
          wantOnStreet ? getOnStreetAvailability(city, token) : Promise.resolve([] as ParsedOnStreetAvail[]),
        ]);

        type TdxFallbackSpot = {
          id: string;
          name: string;
          type: 'offstreet' | 'onstreet';
          address: string;
          lat: number;
          lng: number;
          distanceMeters: number;
          availableSpaces: number;
          totalSpaces: number | null;
          fareDescription: string;
          serviceStatus: string;
          updatedAt: string | null;
          facilities?: ParkingFacilities;
          availableFacilities?: ParkingFacilities;
          unavailableFacilities?: ParkingFacilities;
        };

        const mergedById = new Map<string, TdxFallbackSpot>();

        if (wantOffStreet) {
          const availById = new Map<string, ParsedOffStreetAvail>();
          for (const a of offAvail) {
            availById.set(a.id, a);
          }
          for (const cp of offStatic) {
            const av = availById.get(cp.id);
            if (!av || av.availableSpaces <= 0 || av.serviceStatus === 0) continue;
            const spotId = `off-${cp.id}`;
            const existing = mergedById.get(spotId);
            if (!existing || av.availableSpaces > existing.availableSpaces) {
              mergedById.set(spotId, {
                id: spotId,
                name: cp.name,
                type: 'offstreet',
                address: cp.address,
                lat: cp.lat,
                lng: cp.lng,
                distanceMeters: haversineMeters(lat, lng, cp.lat, cp.lng),
                availableSpaces: av.availableSpaces,
                totalSpaces: av.totalSpaces ?? cp.totalSpaces,
                fareDescription: cp.fareDescription,
                serviceStatus: '營業中',
                updatedAt: av.updatedAt,
                facilities: mergeFacilities(cp.facilities, av.facilities),
                availableFacilities: av.availableFacilities,
                unavailableFacilities: av.unavailableFacilities,
              });
            }
          }
        }

        if (wantOnStreet) {
          const segById = new Map<string, ParsedStaticSegment>();
          for (const seg of onStatic) {
            segById.set(seg.id, seg);
          }
          for (const av of onAvail) {
            if (av.availableSpaces <= 0 || av.serviceStatus === 0) continue;
            const seg = segById.get(av.id);
            const itemLat = seg?.lat ?? av.lat;
            const itemLng = seg?.lng ?? av.lng;
            if (itemLat === undefined || itemLng === undefined) continue;
            const spotId = `on-${av.id}`;
            const existing = mergedById.get(spotId);
            if (!existing || av.availableSpaces > existing.availableSpaces) {
              mergedById.set(spotId, {
                id: spotId,
                name: seg?.name ?? av.name ?? `路邊停車路段 ${av.id}`,
                type: 'onstreet',
                address: seg?.address ?? `${city} 路邊停車格`,
                lat: itemLat,
                lng: itemLng,
                distanceMeters: haversineMeters(lat, lng, itemLat, itemLng),
                availableSpaces: av.availableSpaces,
                totalSpaces: av.totalSpaces ?? seg?.totalSpaces ?? null,
                fareDescription: seg?.fareDescription ?? '依路段公告費率計費',
                serviceStatus: '即時空位',
                updatedAt: av.updatedAt,
              });
            }
          }
        }

        const merged = Array.from(mergedById.values());
        merged.sort((a, b) => a.distanceMeters - b.distanceMeters);

        if (merged.length === 0 && offAvail.length === 0 && onAvail.length === 0) {
          return false;
        }

        await sendWithNlscUnion({
          spots: merged,
          meta: {
            city,
            filter,
            totalOffStreetWithData: offAvail.length,
            totalOnStreetWithData: onAvail.length,
            onStreetAvailableInCity: onAvail.length > 0,
            dataSource: 'tdx',
            fetchedAt: new Date().toISOString(),
          },
        });
        return true;
      } catch (err) {
        const status = (err as { status?: number })?.status;
        if (status === 401 || status === 403) {
          tokenCache = null;
        }
        return false;
      }
    };

    const sendNlscFallbackOnOfficialError = async (
      _err: unknown,
      errorMessage: string,
      options?: { skipTdxFallback?: boolean }
    ) => {
      if (!options?.skipTdxFallback) {
        markPortalCooldownIfBlocked(city, _err);
        if (await tryTdxNearestFallback()) {
          return;
        }
      }

      if (wantOffStreet) {
        const nlscLandmarks = await nlscLandmarksPromise;
        if (nlscLandmarks.length > 0) {
          res.json(
            computeFusedNearestParkingPayload({
              lat,
              lng,
              wantOffStreet: true,
              officialSpots: [],
              officialMeta: {
                city,
                filter,
                totalOffStreetWithData: nlscLandmarks.length,
                totalOnStreetWithData: 0,
                onStreetAvailableInCity: false,
                dataSource: 'nlsc',
                dataMode: 'static',
                fetchedAt: new Date().toISOString(),
              },
              nlscLandmarks,
            })
          );
          return;
        }
      }
      res.status(502).json({ error: errorMessage });
    };

    if (getActiveCredentials() && isPortalInCooldown(city)) {
      if (await tryTdxNearestFallback()) {
        return;
      }
      await sendNlscFallbackOnOfficialError(
        new Error('市政停車服務目前連線逾時冷卻中'),
        '市政停車服務暫時無法連線',
        { skipTdxFallback: true }
      );
      return;
    }

    if (city === 'Taipei') {
      try {
        const [offRows, onRows] = await Promise.all([
          wantOffStreet ? fetchTaipeiParks(lng, lat, 1) : Promise.resolve([]),
          wantOnStreet
            ? fetchTaipeiParks(lng, lat, 5).catch(() => [] as TaipeiRawPark[])
            : Promise.resolve([]),
        ]);

        type TaipeiMergedSpot = {
          id: string;
          name: string;
          type: 'offstreet' | 'onstreet';
          address: string;
          lat: number;
          lng: number;
          distanceMeters: number;
          availableSpaces: number;
          totalSpaces: number | null;
          chargingAvailableSpaces?: number | null;
          chargingTotalSpaces?: number | null;
          fareDescription: string;
          serviceStatus: string;
          updatedAt: string | null;
          isStatic?: boolean;
          facilities?: ParkingFacilities;
          availableFacilities?: ParkingFacilities;
          unavailableFacilities?: ParkingFacilities;
        };

        const isTaipeiExplicitZero = (val: unknown, hasTotal: boolean) =>
          hasTotal &&
          val !== null &&
          val !== undefined &&
          String(val).trim() !== '' &&
          Number.isFinite(Number(val)) &&
          Number(val) === 0;

        const mergedById = new Map<string, TaipeiMergedSpot>();

        if (wantOffStreet) {
          for (const item of offRows) {
            const parkId = String(item.parkId ?? '').trim();
            const parkName = String(item.parkName ?? '').trim();
            const itemLat = Number(item.lat);
            const itemLng = Number(item.lon);
            const total = Number(item.carTotalNum);
            const avail = Number(item.carRemainderNum);

            if (
              !parkId ||
              !parkName ||
              !Number.isFinite(itemLat) ||
              !Number.isFinite(itemLng) ||
              !Number.isFinite(total) ||
              !Number.isFinite(avail) ||
              avail <= 0 ||
              avail > total
            ) {
              continue;
            }

            const rawChTotal = Number(item.chargeStationTotalNum);
            const rawChAvail = Number(item.chargeStation);
            const chargingTotalSpaces =
              Number.isFinite(rawChTotal) && rawChTotal > 0 ? Math.floor(rawChTotal) : null;
            const chargingAvailableSpaces =
              Number.isFinite(rawChAvail) && rawChAvail >= 0 ? Math.floor(rawChAvail) : null;

            const hasChTotal =
              (chargingTotalSpaces ?? 0) > 0 ||
              (Array.isArray(item.chargingCarInfo) && item.chargingCarInfo.length > 0);
            const hasWoTotal = Number(item.pregnancy_First) > 0;
            const hasDisTotal = Number(item.handicap_First) > 0;
            const hasMotorTotal = Number(item.motorTotalNum) > 0;
            const hasHeavyMotorTotal = Number(item.largeMotorTotalNum) > 0;
            const hasBusTotal = Number(item.busTotalNum) > 0;

            const facilities = mergeFacilities(
              {
                charging: hasChTotal || (chargingAvailableSpaces ?? -1) >= 0,
                women: hasWoTotal || Number(item.pregnancy_FirstRemainderNum) > 0,
                disabled: hasDisTotal || Number(item.handicap_FirstRemainderNum) > 0,
                motorcycle: hasMotorTotal || Number(item.motorRemainderNum) >= 0,
                heavyMotorcycle: hasHeavyMotorTotal || Number(item.largeMotorRemainderNum) >= 0,
                bus: hasBusTotal || Number(item.busRemainderNum) >= 0,
              },
              detectFacilitiesFromTexts(parkName, item.payex, item.remark, item.remarkBm)
            );

            const availableFacilities = normalizeFacilities({
              charging: (chargingAvailableSpaces ?? -1) > 0,
              women: Number(item.pregnancy_FirstRemainderNum) > 0,
              disabled: Number(item.handicap_FirstRemainderNum) > 0,
              motorcycle: Number(item.motorRemainderNum) > 0,
              heavyMotorcycle: Number(item.largeMotorRemainderNum) > 0,
              bus: Number(item.busRemainderNum) > 0,
            });

            const unavailableFacilities = normalizeFacilities({
              charging: isTaipeiExplicitZero(item.chargeStation, hasChTotal),
              women: isTaipeiExplicitZero(item.pregnancy_FirstRemainderNum, hasWoTotal),
              disabled: isTaipeiExplicitZero(item.handicap_FirstRemainderNum, hasDisTotal),
              motorcycle: isTaipeiExplicitZero(item.motorRemainderNum, hasMotorTotal),
              heavyMotorcycle: isTaipeiExplicitZero(item.largeMotorRemainderNum, hasHeavyMotorTotal),
              bus: isTaipeiExplicitZero(item.busRemainderNum, hasBusTotal),
            });

            const spotId = `tpe-off-${parkId}`;
            const existing = mergedById.get(spotId);
            if (!existing || avail > existing.availableSpaces) {
              mergedById.set(spotId, {
                id: spotId,
                name: parkName,
                type: 'offstreet',
                address: String(item.address ?? '').trim() || '台北市路外停車場',
                lat: itemLat,
                lng: itemLng,
                distanceMeters: haversineMeters(lat, lng, itemLat, itemLng),
                availableSpaces: avail,
                totalSpaces: total > 0 ? total : null,
                chargingAvailableSpaces,
                chargingTotalSpaces,
                fareDescription:
                  String(item.payex ?? '').trim() || '依現場公告費率計費',
                serviceStatus:
                  String(item.operationType ?? '').trim() || '營業中',
                updatedAt: item.updateTime ?? item.deviceUpdateTime ?? item.udt ?? null,
                facilities,
                availableFacilities,
                unavailableFacilities,
              });
            }
          }
        }

        if (wantOnStreet) {
          const streetGroups = new Map<
            string,
            {
              totalCount: number;
              availableCount: number;
              chargingTotalCount: number;
              chargingAvailableCount: number;
              nearestOpen: {
                lat: number;
                lng: number;
                dist: number;
                updatedAt: string | null;
              } | null;
              fareDescription: string;
              hasCharging: boolean;
              hasWomen: boolean;
              hasDisabled: boolean;
              hasTruck: boolean;
              availCharging: boolean;
              availWomen: boolean;
              availDisabled: boolean;
              availTruck: boolean;
              occCharging: boolean;
              occWomen: boolean;
              occDisabled: boolean;
              occTruck: boolean;
              unkCharging: boolean;
              unkWomen: boolean;
              unkDisabled: boolean;
              unkTruck: boolean;
            }
          >();

          for (const item of onRows) {
            const remarkStr = String(item.remark ?? '').trim();
            if (remarkStr === '設備調整中') {
              continue;
            }
            const streetName = String(item.parkName ?? '').trim();
            const itemLat = Number(item.lat);
            const itemLng = Number(item.lon);
            if (!streetName || !Number.isFinite(itemLat) || !Number.isFinite(itemLng)) {
              continue;
            }

            const payex = String(item.payex ?? '').trim();
            const servicetime = String(item.servicetime ?? '').trim();
            const fareDesc = payex
              ? servicetime
                ? `${payex} (${servicetime})`
                : payex
              : '依路段公告費率計費';

            let group = streetGroups.get(streetName);
            if (!group) {
              group = {
                totalCount: 0,
                availableCount: 0,
                chargingTotalCount: 0,
                chargingAvailableCount: 0,
                nearestOpen: null,
                fareDescription: fareDesc,
                hasCharging: false,
                hasWomen: false,
                hasDisabled: false,
                hasTruck: false,
                availCharging: false,
                availWomen: false,
                availDisabled: false,
                availTruck: false,
                occCharging: false,
                occWomen: false,
                occDisabled: false,
                occTruck: false,
                unkCharging: false,
                unkWomen: false,
                unkDisabled: false,
                unkTruck: false,
              };
              streetGroups.set(streetName, group);
            }
            group.totalCount += 1;
            const stallCharging = Number(item.chargeStationTotalNum) > 0;
            const stallWomen = Number(item.pregnancy_First) > 0;
            const stallDisabled = Number(item.handicap_First) > 0;
            const stallTextFac = detectFacilitiesFromTexts(streetName, payex, item.remark, item.remarkBm);
            const stallTruck = Boolean(stallTextFac?.truck);

            if (stallCharging) {
              group.hasCharging = true;
              group.chargingTotalCount += 1;
            }
            if (stallWomen) group.hasWomen = true;
            if (stallDisabled) group.hasDisabled = true;
            if (stallTruck) group.hasTruck = true;

            if (remarkStr === '目前空格') {
              group.availableCount += 1;
              if (stallCharging) {
                group.availCharging = true;
                group.chargingAvailableCount += 1;
              }
              if (stallWomen) group.availWomen = true;
              if (stallDisabled) group.availDisabled = true;
              if (stallTruck) group.availTruck = true;
              const dist = haversineMeters(lat, lng, itemLat, itemLng);
              if (!group.nearestOpen || dist < group.nearestOpen.dist) {
                group.nearestOpen = {
                  lat: itemLat,
                  lng: itemLng,
                  dist,
                  updatedAt: item.deviceUpdateTime ?? item.udt ?? null,
                };
              }
            } else if (remarkStr === '目前有車停放') {
              if (stallCharging) group.occCharging = true;
              if (stallWomen) group.occWomen = true;
              if (stallDisabled) group.occDisabled = true;
              if (stallTruck) group.occTruck = true;
            } else {
              if (stallCharging) group.unkCharging = true;
              if (stallWomen) group.unkWomen = true;
              if (stallDisabled) group.unkDisabled = true;
              if (stallTruck) group.unkTruck = true;
            }
          }

          for (const [streetName, group] of streetGroups.entries()) {
            if (group.availableCount <= 0 || !group.nearestOpen) continue;
            const spotId = `tpe-on-${streetName}`;
            mergedById.set(spotId, {
              id: spotId,
              name: streetName,
              type: 'onstreet',
              address: `台北市 ${streetName}`,
              lat: group.nearestOpen.lat,
              lng: group.nearestOpen.lng,
              distanceMeters: group.nearestOpen.dist,
              availableSpaces: group.availableCount,
              totalSpaces: group.totalCount,
              chargingAvailableSpaces:
                group.chargingTotalCount > 0 ? group.chargingAvailableCount : null,
              chargingTotalSpaces:
                group.chargingTotalCount > 0 ? group.chargingTotalCount : null,
              fareDescription: group.fareDescription,
              serviceStatus: '即時空位',
              updatedAt: group.nearestOpen.updatedAt,
              facilities: normalizeFacilities({
                charging: group.hasCharging,
                women: group.hasWomen,
                disabled: group.hasDisabled,
                truck: group.hasTruck,
              }),
              availableFacilities: normalizeFacilities({
                charging: group.availCharging,
                women: group.availWomen,
                disabled: group.availDisabled,
                truck: group.availTruck,
              }),
              unavailableFacilities: normalizeFacilities({
                charging: group.hasCharging && !group.availCharging && group.occCharging && !group.unkCharging,
                women: group.hasWomen && !group.availWomen && group.occWomen && !group.unkWomen,
                disabled: group.hasDisabled && !group.availDisabled && group.occDisabled && !group.unkDisabled,
                truck: group.hasTruck && !group.availTruck && group.occTruck && !group.unkTruck,
              }),
            });
          }
        }

        const merged = Array.from(mergedById.values());
        merged.sort((a, b) => a.distanceMeters - b.distanceMeters);

        await sendWithNlscUnion({
          spots: merged,
          preferRealtimeOverStatic: true,
          meta: {
            city,
            filter,
            totalOffStreetWithData: offRows.length,
            totalOnStreetWithData: onRows.length,
            onStreetAvailableInCity: !wantOnStreet || onRows.length > 0,
            dataSource: 'itaipeiparking',
            fetchedAt: new Date().toISOString(),
          },
        });
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : '北市好停車資料取得失敗';
        await sendNlscFallbackOnOfficialError(err, `無法連線至北市好停車服務：${message}`);
        return;
      }
    }

    if (city === 'NewTaipei') {
      try {
        const [atisLotsRes, atisStallsRes] = await Promise.allSettled([
          wantOffStreet ? fetchNtpcAtisOffStreetLots() : Promise.resolve([] as ParsedNtpcAtisLot[]),
          wantOnStreet
            ? fetchNtpcAtisSectionStalls(lat, lng, 1500)
            : Promise.resolve([] as ParsedNtpcAtisStall[]),
        ]);

        const atisLots = atisLotsRes.status === 'fulfilled' ? atisLotsRes.value : [];
        let atisStalls = atisStallsRes.status === 'fulfilled' ? atisStallsRes.value : [];
        if (
          wantOnStreet &&
          atisStallsRes.status === 'fulfilled' &&
          !atisStalls.some((s) => s.status === 'available')
        ) {
          atisStalls = await fetchNtpcAtisSectionStalls(lat, lng, 2500).catch(() => atisStalls);
        }

        type NtpcMergedSpot = {
          id: string;
          name: string;
          type: 'offstreet' | 'onstreet';
          address: string;
          lat: number;
          lng: number;
          distanceMeters: number;
          availableSpaces: number;
          totalSpaces: number | null;
          chargingAvailableSpaces?: number | null;
          chargingTotalSpaces?: number | null;
          fareDescription: string;
          serviceStatus: string;
          updatedAt: string | null;
          isStatic?: boolean;
          facilities?: ParkingFacilities;
          availableFacilities?: ParkingFacilities;
          unavailableFacilities?: ParkingFacilities;
        };

        const mergedById = new Map<string, NtpcMergedSpot>();
        let liveOffStreetCount = 0;
        let staticOffStreetCount = 0;

        if (wantOffStreet && atisLots.length > 0) {
          for (const lot of atisLots) {
            const dist = haversineMeters(lat, lng, lot.lat, lot.lng);
            if (lot.availableSpaces !== null && lot.availableSpaces > 0) {
              const spotId = `ntpc-atis-off-${lot.id}`;
              if (!mergedById.has(spotId)) {
                liveOffStreetCount += 1;
                mergedById.set(spotId, {
                  id: spotId,
                  name: lot.name,
                  type: 'offstreet',
                  address: lot.address,
                  lat: lot.lat,
                  lng: lot.lng,
                  distanceMeters: dist,
                  availableSpaces: lot.availableSpaces,
                  totalSpaces: lot.totalSpaces,
                  chargingAvailableSpaces: lot.chargingAvailableSpaces,
                  chargingTotalSpaces: lot.chargingTotalSpaces,
                  fareDescription: lot.fareDescription,
                  serviceStatus: '營業中',
                  updatedAt: lot.updatedAt,
                  isStatic: false,
                  facilities: lot.facilities,
                  availableFacilities: lot.availableFacilities,
                  unavailableFacilities: lot.unavailableFacilities,
                });
              }
            } else if (lot.availableSpaces === null && dist <= 3000) {
              const spotId = `ntpc-atis-static-${lot.id}`;
              if (!mergedById.has(spotId)) {
                staticOffStreetCount += 1;
                mergedById.set(spotId, {
                  id: spotId,
                  name: lot.name,
                  type: 'offstreet',
                  address: lot.address,
                  lat: lot.lat,
                  lng: lot.lng,
                  distanceMeters: dist,
                  availableSpaces: 0,
                  totalSpaces: lot.totalSpaces,
                  chargingAvailableSpaces: lot.chargingAvailableSpaces,
                  chargingTotalSpaces: lot.chargingTotalSpaces,
                  fareDescription: lot.fareDescription,
                  serviceStatus: '靜態資料(依現場為主)',
                  updatedAt: lot.updatedAt,
                  isStatic: true,
                  facilities: lot.facilities,
                  availableFacilities: lot.availableFacilities,
                  unavailableFacilities: lot.unavailableFacilities,
                });
              }
            }
          }
        } else if (wantOffStreet) {
          // Fallback to local TDX / static NTPC off-street lots if ATIS ParkingAPI failed
          const localTdxNtpcOff = await getOffStreetCarParks('NewTaipei', null);
          const fallbackOff =
            localTdxNtpcOff.length > 0
              ? localTdxNtpcOff
              : await fetchNtpcStaticOffStreetLots().catch(() => [] as ParsedStaticCarPark[]);
          staticOffStreetCount = fallbackOff.length;
          for (const cp of fallbackOff) {
            const spotId = `ntpc-static-off-${cp.id}`;
            if (!mergedById.has(spotId)) {
              mergedById.set(spotId, {
                id: spotId,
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
          }
        }

        let totalOnStreetWithData = atisStalls.length;
        if (wantOnStreet) {
          if (atisStalls.length > 0) {
            const roadGroups = new Map<
              string,
              {
                roadname: string;
                totalCount: number;
                availableCount: number;
                nearestOpen: {
                  lat: number;
                  lng: number;
                  dist: number;
                  updatedAt: string | null;
                } | null;
                fareDescription: string;
                notes: string[];
              }
            >();

            for (const s of atisStalls) {
              if (s.status === 'unknown') continue;
              const roadKey = s.section;
              let group = roadGroups.get(roadKey);
              if (!group) {
                group = {
                  roadname: s.section,
                  totalCount: 0,
                  availableCount: 0,
                  nearestOpen: null,
                  fareDescription: s.note || '依新北市路邊停車公告費率計費',
                  notes: s.note ? [s.note] : [],
                };
                roadGroups.set(roadKey, group);
              } else if (s.note && group.fareDescription === '依新北市路邊停車公告費率計費') {
                group.fareDescription = s.note;
                group.notes.push(s.note);
              }
              group.totalCount += 1;
              if (s.status === 'available') {
                group.availableCount += 1;
                const dist = haversineMeters(lat, lng, s.lat, s.lng);
                if (!group.nearestOpen || dist < group.nearestOpen.dist) {
                  group.nearestOpen = {
                    lat: s.lat,
                    lng: s.lng,
                    dist,
                    updatedAt: s.updatedAt,
                  };
                }
              }
            }

            for (const [roadKey, group] of roadGroups.entries()) {
              if (group.availableCount <= 0 || !group.nearestOpen) continue;
              const spotId = `ntpc-atis-on-${roadKey}`;
              mergedById.set(spotId, {
                id: spotId,
                name: group.roadname,
                type: 'onstreet',
                address: `新北市 ${group.roadname}`,
                lat: group.nearestOpen.lat,
                lng: group.nearestOpen.lng,
                distanceMeters: group.nearestOpen.dist,
                availableSpaces: group.availableCount,
                totalSpaces: group.totalCount,
                fareDescription: group.fareDescription,
                serviceStatus: '即時空位',
                updatedAt: group.nearestOpen.updatedAt ?? new Date().toISOString(),
                isStatic: false,
                facilities: detectFacilitiesFromTexts(group.roadname, group.fareDescription),
              });
            }
          } else if (atisStallsRes.status === 'rejected') {
            // Fallback to legacy NTPC open data if ATIS ParkingSectionAPI failed
            const ntpcSnapshot = await fetchNtpcOnStreetStalls().catch(() => ({
              stalls: [] as ParsedNtpcStall[],
              fetchedAt: new Date().toISOString(),
            }));
            totalOnStreetWithData = ntpcSnapshot.stalls.length;
            const roadGroups = new Map<
              string,
              {
                roadname: string;
                totalCount: number;
                availableCount: number;
                nearestOpen: { lat: number; lng: number; dist: number } | null;
                fareDescription: string;
              }
            >();
            for (const s of ntpcSnapshot.stalls) {
              if (s.parkingstatus === '5' || s.name !== '汽車停車位') continue;
              let group = roadGroups.get(s.roadKey);
              if (!group) {
                group = {
                  roadname: s.roadname,
                  totalCount: 0,
                  availableCount: 0,
                  nearestOpen: null,
                  fareDescription: s.fareDescription,
                };
                roadGroups.set(s.roadKey, group);
              }
              group.totalCount += 1;
              if (s.parkingstatus === '2') {
                group.availableCount += 1;
                const dist = haversineMeters(lat, lng, s.lat, s.lng);
                if (!group.nearestOpen || dist < group.nearestOpen.dist) {
                  group.nearestOpen = { lat: s.lat, lng: s.lng, dist };
                }
              }
            }
            for (const [roadKey, group] of roadGroups.entries()) {
              if (group.availableCount <= 0 || !group.nearestOpen) continue;
              const spotId = `ntpc-on-${roadKey}`;
              mergedById.set(spotId, {
                id: spotId,
                name: group.roadname,
                type: 'onstreet',
                address: `新北市 ${group.roadname}`,
                lat: group.nearestOpen.lat,
                lng: group.nearestOpen.lng,
                distanceMeters: group.nearestOpen.dist,
                availableSpaces: group.availableCount,
                totalSpaces: group.totalCount,
                fareDescription: group.fareDescription,
                serviceStatus: '即時空位',
                updatedAt: ntpcSnapshot.fetchedAt,
                isStatic: false,
              });
            }
          }
        }

        const merged = Array.from(mergedById.values());
        merged.sort((a, b) => a.distanceMeters - b.distanceMeters);

        const dataMode: 'realtime' | 'static' | 'mixed' =
          liveOffStreetCount > 0 || filter === 'onstreet'
            ? 'realtime'
            : staticOffStreetCount > 0
              ? filter === 'offstreet'
                ? 'static'
                : 'mixed'
              : 'realtime';

        await sendWithNlscUnion({
          spots: merged,
          preferRealtimeOverStatic: true,
          meta: {
            city,
            filter,
            totalOffStreetWithData: liveOffStreetCount + staticOffStreetCount,
            totalOnStreetWithData,
            onStreetAvailableInCity: true,
            dataSource: 'ntpc',
            dataMode,
            fetchedAt: new Date().toISOString(),
          },
        });
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : '新北市停車資料取得失敗';
        await sendNlscFallbackOnOfficialError(err, `無法連線至新北市 ATIS 停車服務：${message}`);
        return;
      }
    }

    if (city === 'ChanghuaCounty') {
      try {
        const [lots, smartStalls] = await Promise.all([
          wantOffStreet ? fetchChanghuaLots() : Promise.resolve([]),
          wantOnStreet ? fetchChanghuaSmartFacilities() : Promise.resolve([]),
        ]);

        type ChMergedSpot = {
          id: string;
          name: string;
          type: 'offstreet' | 'onstreet';
          address: string;
          lat: number;
          lng: number;
          distanceMeters: number;
          availableSpaces: number;
          totalSpaces: number | null;
          fareDescription: string;
          serviceStatus: string;
          updatedAt: string | null;
          facilities?: ParkingFacilities;
          availableFacilities?: ParkingFacilities;
          unavailableFacilities?: ParkingFacilities;
        };

        const mergedById = new Map<string, ChMergedSpot>();

        if (wantOffStreet) {
          for (const lot of lots) {
            const spotId = `ch-off-${lot.id}`;
            if (!mergedById.has(spotId)) {
              mergedById.set(spotId, {
                id: spotId,
                name: lot.name,
                type: 'offstreet',
                address: lot.address,
                lat: lot.lat,
                lng: lot.lng,
                distanceMeters: haversineMeters(lat, lng, lot.lat, lot.lng),
                availableSpaces: lot.availableSpaces,
                totalSpaces: lot.totalSpaces,
                fareDescription: lot.fareDescription,
                serviceStatus: '營業中',
                updatedAt: lot.updatedAt,
                facilities: lot.facilities,
                availableFacilities: lot.availableFacilities,
                unavailableFacilities: lot.unavailableFacilities,
              });
            }
          }
        }

        if (wantOnStreet) {
          const roadGroups = new Map<
            string,
            {
              roadName: string;
              totalCount: number;
              availableCount: number;
              nearestOpen: {
                lat: number;
                lng: number;
                dist: number;
                updatedAt: string | null;
              } | null;
              fareDescription: string;
              hasCharging: boolean;
              hasWomen: boolean;
              hasDisabled: boolean;
              hasTruck: boolean;
              availCharging: boolean;
              availWomen: boolean;
              availDisabled: boolean;
              availTruck: boolean;
              occCharging: boolean;
              occWomen: boolean;
              occDisabled: boolean;
              occTruck: boolean;
              unkCharging: boolean;
              unkWomen: boolean;
              unkDisabled: boolean;
              unkTruck: boolean;
            }
          >();

          for (const stall of smartStalls) {
            let group = roadGroups.get(stall.roadName);
            if (!group) {
              group = {
                roadName: stall.roadName,
                totalCount: 0,
                availableCount: 0,
                nearestOpen: null,
                fareDescription: stall.fareDescription,
                hasCharging: false,
                hasWomen: false,
                hasDisabled: false,
                hasTruck: false,
                availCharging: false,
                availWomen: false,
                availDisabled: false,
                availTruck: false,
                occCharging: false,
                occWomen: false,
                occDisabled: false,
                occTruck: false,
                unkCharging: false,
                unkWomen: false,
                unkDisabled: false,
                unkTruck: false,
              };
              roadGroups.set(stall.roadName, group);
            }
            const isOpen = stall.status === 'available';
            const isOcc = stall.status === 'occupied';
            if (stall.spaceTypeCode === '2') {
              group.hasTruck = true;
              if (isOpen) group.availTruck = true;
              else if (isOcc) group.occTruck = true;
              else group.unkTruck = true;
              continue;
            }
            group.totalCount += 1;
            if (stall.spaceTypeCode === '3') {
              group.hasDisabled = true;
              if (isOpen) group.availDisabled = true;
              else if (isOcc) group.occDisabled = true;
              else group.unkDisabled = true;
            }
            if (stall.spaceTypeCode === '4') {
              group.hasWomen = true;
              if (isOpen) group.availWomen = true;
              else if (isOcc) group.occWomen = true;
              else group.unkWomen = true;
            }
            if (stall.spaceTypeCode === '5') {
              group.hasCharging = true;
              if (isOpen) group.availCharging = true;
              else if (isOcc) group.occCharging = true;
              else group.unkCharging = true;
            }
            if (isOpen) {
              group.availableCount += 1;
              const dist = haversineMeters(lat, lng, stall.lat, stall.lng);
              if (!group.nearestOpen || dist < group.nearestOpen.dist) {
                group.nearestOpen = {
                  lat: stall.lat,
                  lng: stall.lng,
                  dist,
                  updatedAt: stall.updatedAt,
                };
              }
            }
          }

          for (const [roadName, group] of roadGroups.entries()) {
            if (group.availableCount <= 0 || !group.nearestOpen) continue;
            const spotId = `ch-on-${roadName}`;
            mergedById.set(spotId, {
              id: spotId,
              name: group.roadName,
              type: 'onstreet',
              address: `彰化縣 ${group.roadName}`,
              lat: group.nearestOpen.lat,
              lng: group.nearestOpen.lng,
              distanceMeters: group.nearestOpen.dist,
              availableSpaces: group.availableCount,
              totalSpaces: group.totalCount,
              fareDescription: group.fareDescription,
              serviceStatus: '即時空位',
              updatedAt: group.nearestOpen.updatedAt,
              facilities: normalizeFacilities({
                charging: group.hasCharging,
                women: group.hasWomen,
                disabled: group.hasDisabled,
                truck: group.hasTruck,
              }),
              availableFacilities: normalizeFacilities({
                charging: group.availCharging,
                women: group.availWomen,
                disabled: group.availDisabled,
                truck: group.availTruck,
              }),
              unavailableFacilities: normalizeFacilities({
                charging: group.hasCharging && !group.availCharging && group.occCharging && !group.unkCharging,
                women: group.hasWomen && !group.availWomen && group.occWomen && !group.unkWomen,
                disabled: group.hasDisabled && !group.availDisabled && group.occDisabled && !group.unkDisabled,
                truck: group.hasTruck && !group.availTruck && group.occTruck && !group.unkTruck,
              }),
            });
          }
        }

        const merged = Array.from(mergedById.values());
        merged.sort((a, b) => a.distanceMeters - b.distanceMeters);

        await sendWithNlscUnion({
          spots: merged,
          meta: {
            city,
            filter,
            totalOffStreetWithData: lots.length,
            totalOnStreetWithData: smartStalls.length,
            onStreetAvailableInCity: true,
            dataSource: 'changhua',
            fetchedAt: new Date().toISOString(),
          },
        });
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : '彰化縣停車資料取得失敗';
        await sendNlscFallbackOnOfficialError(err, `無法連線至彰化縣路邊停車資訊網：${message}`);
        return;
      }
    }

    if (city === 'Tainan') {
      try {
        const [parkwebRes, parkmapLotsRes, parkmapRoadsRes] = await Promise.allSettled([
          fetchTainanParkwebEntries(),
          wantOffStreet ? fetchTainanParkings() : Promise.resolve([] as ParsedTainanParking[]),
          wantOnStreet ? fetchTainanRoads() : Promise.resolve([] as ParsedTainanRoad[]),
        ]);

        const parkwebEntries = parkwebRes.status === 'fulfilled' ? parkwebRes.value : [];
        const parkings = parkmapLotsRes.status === 'fulfilled' ? parkmapLotsRes.value : [];
        const roads = parkmapRoadsRes.status === 'fulfilled' ? parkmapRoadsRes.value : [];

        if (parkwebEntries.length === 0 && parkings.length === 0 && roads.length === 0) {
          throw parkwebRes.status === 'rejected'
            ? parkwebRes.reason
            : new Error('台南好停目前無可用停車資料');
        }

        type TainanMergedSpot = {
          id: string;
          name: string;
          type: 'offstreet' | 'onstreet';
          address: string;
          lat: number;
          lng: number;
          distanceMeters: number;
          availableSpaces: number;
          totalSpaces: number | null;
          chargingAvailableSpaces?: number | null;
          chargingTotalSpaces?: number | null;
          fareDescription: string;
          serviceStatus: string;
          updatedAt: string | null;
          facilities?: ParkingFacilities;
          availableFacilities?: ParkingFacilities;
          unavailableFacilities?: ParkingFacilities;
        };

        const mergedById = new Map<string, TainanMergedSpot>();

        // Index parkmap off-street lots for fee/facility enrichment and deduplication
        const parkmapByCode = new Map<string, ParsedTainanParking>();
        const parkmapByNormName = new Map<string, ParsedTainanParking>();
        for (const cp of parkings) {
          parkmapByCode.set(cp.id, cp);
          const norm = normalizeParkingNameForDedup(cp.name);
          if (norm && !parkmapByNormName.has(norm)) {
            parkmapByNormName.set(norm, cp);
          }
        }

        const matchedParkmapIds = new Set<string>();
        const parkwebOffCoords: Array<{ lat: number; lng: number; normName: string }> = [];
        const parkwebOnCoords: Array<{ lat: number; lng: number; normName: string }> = [];

        // 1. Primary: 台南好停 (parkweb.tainan.gov.tw)
        for (const entry of parkwebEntries) {
          if (entry.availableSpaces <= 0) continue;
          if (entry.type === 'offstreet' && !wantOffStreet) continue;
          if (entry.type === 'onstreet' && !wantOnStreet) continue;

          const normName = normalizeParkingNameForDedup(entry.name);
          let fareDescription = entry.fareDescription;
          let facilities = entry.facilities;

          if (entry.type === 'offstreet') {
            const matched =
              (entry.code ? parkmapByCode.get(entry.code) : undefined) ??
              (normName ? parkmapByNormName.get(normName) : undefined);
            if (matched) {
              matchedParkmapIds.add(matched.id);
              if (!entry.hasExplicitFee && matched.fareDescription) {
                fareDescription = matched.fareDescription;
              }
              facilities = mergeFacilities(facilities, matched.facilities);
            }
            parkwebOffCoords.push({ lat: entry.lat, lng: entry.lng, normName });
          } else {
            parkwebOnCoords.push({ lat: entry.lat, lng: entry.lng, normName });
          }

          const spotId =
            entry.type === 'offstreet'
              ? `tn-pw-off-${entry.id}`
              : `tn-pw-on-${entry.id}`;
          if (!mergedById.has(spotId)) {
            mergedById.set(spotId, {
              id: spotId,
              name: entry.name,
              type: entry.type,
              address: entry.address,
              lat: entry.lat,
              lng: entry.lng,
              distanceMeters: haversineMeters(lat, lng, entry.lat, entry.lng),
              availableSpaces: entry.availableSpaces,
              totalSpaces: entry.totalSpaces,
              chargingAvailableSpaces: entry.chargingAvailableSpaces,
              chargingTotalSpaces: entry.chargingTotalSpaces,
              fareDescription,
              serviceStatus: entry.type === 'onstreet' ? '即時空位' : entry.typeName || '營業中',
              updatedAt: entry.updatedAt,
              facilities,
              availableFacilities: entry.availableFacilities,
              unavailableFacilities: entry.unavailableFacilities,
            });
          }
        }

        // 2. Supplement with additional live parkmap lots not in parkweb
        if (wantOffStreet) {
          for (const cp of parkings) {
            if (matchedParkmapIds.has(cp.id)) continue;
            const norm = normalizeParkingNameForDedup(cp.name);
            const isDup = parkwebOffCoords.some((p) => {
              const d = haversineMeters(cp.lat, cp.lng, p.lat, p.lng);
              return d <= 40 || (d <= 120 && norm.length >= 2 && (p.normName === norm || p.normName.includes(norm) || norm.includes(p.normName)));
            });
            if (isDup) continue;

            const spotId = `tn-off-${cp.id}`;
            if (!mergedById.has(spotId)) {
              mergedById.set(spotId, {
                id: spotId,
                name: cp.name,
                type: 'offstreet',
                address: cp.address,
                lat: cp.lat,
                lng: cp.lng,
                distanceMeters: haversineMeters(lat, lng, cp.lat, cp.lng),
                availableSpaces: cp.availableSpaces,
                totalSpaces: cp.totalSpaces,
                fareDescription: cp.fareDescription,
                serviceStatus: cp.serviceStatus,
                updatedAt: cp.updatedAt,
                facilities: cp.facilities,
              });
            }
          }
        }

        // 3. Supplement with parkmap smart roads not duplicated by parkweb typeId=5
        if (wantOnStreet) {
          for (const road of roads) {
            if (road.availableSpaces <= 0) continue;
            const norm = normalizeParkingNameForDedup(road.roadName);
            const isDup = parkwebOnCoords.some((p) => {
              const d = haversineMeters(road.lat, road.lng, p.lat, p.lng);
              return d <= 80 && norm.length >= 2 && (p.normName.includes(norm) || norm.includes(p.normName));
            });
            if (isDup) continue;

            const spotId = `tn-on-${road.roadId}`;
            if (!mergedById.has(spotId)) {
              mergedById.set(spotId, {
                id: spotId,
                name: road.roadName,
                type: 'onstreet',
                address: `台南市 ${road.roadName}`,
                lat: road.lat,
                lng: road.lng,
                distanceMeters: haversineMeters(lat, lng, road.lat, road.lng),
                availableSpaces: road.availableSpaces,
                totalSpaces: road.totalSpaces,
                fareDescription: '依台南市路邊停車公告費率計費',
                serviceStatus: '即時空位',
                updatedAt: road.updatedAt,
              });
            }
          }
        }

        const merged = Array.from(mergedById.values());
        merged.sort((a, b) => a.distanceMeters - b.distanceMeters);

        const parkwebOffCount = parkwebEntries.filter((e) => e.type === 'offstreet').length;
        const parkwebOnCount = parkwebEntries.filter((e) => e.type === 'onstreet').length;

        await sendWithNlscUnion({
          spots: merged,
          meta: {
            city,
            filter,
            totalOffStreetWithData: parkwebOffCount + parkings.length,
            totalOnStreetWithData: parkwebOnCount + roads.length,
            onStreetAvailableInCity: true,
            dataSource: 'tainan',
            fetchedAt: new Date().toISOString(),
          },
        });
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : '台南市停車資料取得失敗';
        await sendNlscFallbackOnOfficialError(err, `無法連線至台南好停服務：${message}`);
        return;
      }
    }

    if (city === 'Kaohsiung') {
      try {
        const [lotsResult, smartResult] = await Promise.allSettled([
          wantOffStreet
            ? fetchKaohsiungLots(forceRefresh)
            : Promise.resolve({ lots: [] as ParsedKhParkingLot[], fetchedAt: new Date().toISOString() }),
          wantOnStreet ? fetchKaohsiungSmartFacilities(forceRefresh) : Promise.resolve([]),
        ]);

        const offFailed = wantOffStreet && lotsResult.status === 'rejected';
        const onFailed = wantOnStreet && smartResult.status === 'rejected';
        if ((offFailed && (!wantOnStreet || onFailed)) || (!wantOffStreet && onFailed)) {
          throw offFailed ? lotsResult.reason : (smartResult as PromiseRejectedResult).reason;
        }

        const lotsSnapshot =
          lotsResult.status === 'fulfilled'
            ? lotsResult.value
            : { lots: [] as ParsedKhParkingLot[], fetchedAt: new Date().toISOString() };
        const smartStalls = smartResult.status === 'fulfilled' ? smartResult.value : [];

        type KhMergedSpot = {
          id: string;
          name: string;
          type: 'offstreet' | 'onstreet';
          address: string;
          lat: number;
          lng: number;
          distanceMeters: number;
          availableSpaces: number;
          totalSpaces: number | null;
          fareDescription: string;
          serviceStatus: string;
          updatedAt: string | null;
          facilities?: ParkingFacilities;
          availableFacilities?: ParkingFacilities;
          unavailableFacilities?: ParkingFacilities;
        };

        const mergedById = new Map<string, KhMergedSpot>();

        if (wantOffStreet) {
          for (const lot of lotsSnapshot.lots) {
            const spotId = `kh-off-${lot.id}`;
            if (!mergedById.has(spotId)) {
              mergedById.set(spotId, {
                id: spotId,
                name: lot.name,
                type: 'offstreet',
                address: lot.address,
                lat: lot.lat,
                lng: lot.lng,
                distanceMeters: haversineMeters(lat, lng, lot.lat, lot.lng),
                availableSpaces: lot.availableSpaces,
                totalSpaces: lot.totalSpaces,
                fareDescription: lot.fareDescription,
                serviceStatus: lot.serviceStatus,
                updatedAt: lotsSnapshot.fetchedAt,
                facilities: lot.facilities,
              });
            }
          }
        }

        if (wantOnStreet) {
          const roadGroups = new Map<
            string,
            {
              roadName: string;
              totalCount: number;
              availableCount: number;
              nearestOpen: {
                lat: number;
                lng: number;
                dist: number;
                updatedAt: string | null;
              } | null;
              fareDescription: string;
              hasCharging: boolean;
              hasWomen: boolean;
              hasDisabled: boolean;
              hasTruck: boolean;
              availCharging: boolean;
              availWomen: boolean;
              availDisabled: boolean;
              availTruck: boolean;
              occCharging: boolean;
              occWomen: boolean;
              occDisabled: boolean;
              occTruck: boolean;
              unkCharging: boolean;
              unkWomen: boolean;
              unkDisabled: boolean;
              unkTruck: boolean;
            }
          >();

          for (const stall of smartStalls) {
            if (stall.spaceType === '計程車格') {
              continue;
            }
            let group = roadGroups.get(stall.roadKey);
            if (!group) {
              group = {
                roadName: stall.roadName,
                totalCount: 0,
                availableCount: 0,
                nearestOpen: null,
                fareDescription: stall.payTp,
                hasCharging: false,
                hasWomen: false,
                hasDisabled: false,
                hasTruck: false,
                availCharging: false,
                availWomen: false,
                availDisabled: false,
                availTruck: false,
                occCharging: false,
                occWomen: false,
                occDisabled: false,
                occTruck: false,
                unkCharging: false,
                unkWomen: false,
                unkDisabled: false,
                unkTruck: false,
              };
              roadGroups.set(stall.roadKey, group);
            }
            const isOpen = stall.upflag === 2;
            const isOcc = stall.upflag === 1;
            const isTruckStall =
              stall.spaceType.includes('卸貨') ||
              stall.spaceType.includes('貨車') ||
              stall.spaceType.includes('大型車');
            if (isTruckStall) {
              group.hasTruck = true;
              if (isOpen) group.availTruck = true;
              else if (isOcc) group.occTruck = true;
              else group.unkTruck = true;
              continue;
            }
            group.totalCount += 1;
            if (stall.spaceType.includes('身障')) {
              group.hasDisabled = true;
              if (isOpen) group.availDisabled = true;
              else if (isOcc) group.occDisabled = true;
              else group.unkDisabled = true;
            }
            if (
              stall.spaceType.includes('婦幼') ||
              stall.spaceType.includes('婦女') ||
              stall.spaceType.includes('孕兒')
            ) {
              group.hasWomen = true;
              if (isOpen) group.availWomen = true;
              else if (isOcc) group.occWomen = true;
              else group.unkWomen = true;
            }
            if (stall.spaceType.includes('充電') || stall.spaceType.includes('電動')) {
              group.hasCharging = true;
              if (isOpen) group.availCharging = true;
              else if (isOcc) group.occCharging = true;
              else group.unkCharging = true;
            }
            if (isOpen) {
              group.availableCount += 1;
              const dist = haversineMeters(lat, lng, stall.lat, stall.lng);
              if (!group.nearestOpen || dist < group.nearestOpen.dist) {
                group.nearestOpen = {
                  lat: stall.lat,
                  lng: stall.lng,
                  dist,
                  updatedAt: stall.updatedAt,
                };
              }
            }
          }

          for (const [roadKey, group] of roadGroups.entries()) {
            if (group.availableCount <= 0 || !group.nearestOpen) continue;
            const spotId = `kh-on-${roadKey}`;
            mergedById.set(spotId, {
              id: spotId,
              name: group.roadName,
              type: 'onstreet',
              address: `高雄市 ${group.roadName}`,
              lat: group.nearestOpen.lat,
              lng: group.nearestOpen.lng,
              distanceMeters: group.nearestOpen.dist,
              availableSpaces: group.availableCount,
              totalSpaces: group.totalCount,
              fareDescription: group.fareDescription,
              serviceStatus: '即時空位',
              updatedAt: group.nearestOpen.updatedAt,
              facilities: normalizeFacilities({
                charging: group.hasCharging,
                women: group.hasWomen,
                disabled: group.hasDisabled,
                truck: group.hasTruck,
              }),
              availableFacilities: normalizeFacilities({
                charging: group.availCharging,
                women: group.availWomen,
                disabled: group.availDisabled,
                truck: group.availTruck,
              }),
              unavailableFacilities: normalizeFacilities({
                charging: group.hasCharging && !group.availCharging && group.occCharging && !group.unkCharging,
                women: group.hasWomen && !group.availWomen && group.occWomen && !group.unkWomen,
                disabled: group.hasDisabled && !group.availDisabled && group.occDisabled && !group.unkDisabled,
                truck: group.hasTruck && !group.availTruck && group.occTruck && !group.unkTruck,
              }),
            });
          }
        }

        const merged = Array.from(mergedById.values());
        merged.sort((a, b) => a.distanceMeters - b.distanceMeters);

        await sendWithNlscUnion({
          spots: merged,
          meta: {
            city,
            filter,
            totalOffStreetWithData: lotsSnapshot.lots.length,
            totalOnStreetWithData: smartStalls.length,
            onStreetAvailableInCity: true,
            dataSource: 'kaohsiung',
            fetchedAt: new Date().toISOString(),
          },
        });
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : '高雄市停車資料取得失敗';
        await sendNlscFallbackOnOfficialError(err, `無法連線至高雄市公有停車場服務網：${message}`);
        return;
      }
    }

    if (city === 'Taichung') {
      try {
        const [offStatic, atisStallsRes, legacyStallsRes] = await Promise.allSettled([
          wantOffStreet ? fetchTaichungOffStreetStatic() : Promise.resolve([] as ParsedTaichungStaticLot[]),
          wantOnStreet ? fetchTaichungAtisSectionStalls(lat, lng, 1500) : Promise.resolve([] as ParsedTaichungAtisStall[]),
          wantOnStreet ? fetchTaichungOnStreetStalls() : Promise.resolve([] as ParsedTaichungStreetStall[]),
        ]);

        const offStaticList = offStatic.status === 'fulfilled' ? offStatic.value : [];
        let atisStalls = atisStallsRes.status === 'fulfilled' ? atisStallsRes.value : [];
        const streetStalls = legacyStallsRes.status === 'fulfilled' ? legacyStallsRes.value : [];

        if (
          wantOnStreet &&
          atisStallsRes.status === 'fulfilled' &&
          !atisStalls.some((s) => s.status === 'available')
        ) {
          atisStalls = await fetchTaichungAtisSectionStalls(lat, lng, 2500).catch(() => atisStalls);
        }

        type TcMergedSpot = {
          id: string;
          name: string;
          type: 'offstreet' | 'onstreet';
          address: string;
          lat: number;
          lng: number;
          distanceMeters: number;
          availableSpaces: number;
          totalSpaces: number | null;
          chargingAvailableSpaces?: number | null;
          chargingTotalSpaces?: number | null;
          fareDescription: string;
          serviceStatus: string;
          updatedAt: string | null;
          facilities?: ParkingFacilities;
          availableFacilities?: ParkingFacilities;
          unavailableFacilities?: ParkingFacilities;
        };

        const mergedById = new Map<string, TcMergedSpot>();

        if (wantOffStreet) {
          const candidateLots = offStaticList
            .filter(
              (lot) => lot.availableCarRgb === 'B' || lot.availableCarRgb === 'Y'
            )
            .map((lot) => ({
              lot,
              dist: haversineMeters(lat, lng, lot.lat, lot.lng),
            }))
            .sort((a, b) => a.dist - b.dist)
            .slice(0, 40);

          const lotDetails = await fetchTaichungLotDetails(
            candidateLots.map((c) => c.lot.id)
          );

          for (const lot of lotDetails) {
            const spotId = `tc-off-${lot.id}`;
            if (!mergedById.has(spotId)) {
              mergedById.set(spotId, {
                id: spotId,
                name: lot.name,
                type: 'offstreet',
                address: lot.address,
                lat: lot.lat,
                lng: lot.lng,
                distanceMeters: haversineMeters(lat, lng, lot.lat, lot.lng),
                availableSpaces: lot.availableSpaces,
                totalSpaces: lot.totalSpaces,
                chargingAvailableSpaces: lot.chargingAvailableSpaces,
                chargingTotalSpaces: lot.chargingTotalSpaces,
                fareDescription: lot.fareDescription,
                serviceStatus: '營業中',
                updatedAt: lot.updatedAt,
                facilities: lot.facilities,
                availableFacilities: lot.availableFacilities,
                unavailableFacilities: lot.unavailableFacilities,
              });
            }
          }
        }

        if (wantOnStreet) {
          // Cross-reference PS_type from motoretag ParkingStreetAPI when available
          const psTypeByKey = new Map<string, string>();
          for (const st of streetStalls) {
            psTypeByKey.set(`${st.sectionId}:${st.psId}`, st.psType);
          }

          if (atisStalls.length > 0 && atisStalls.some((s) => s.status === 'available')) {
            const roadGroups = new Map<
              string,
              {
                roadName: string;
                totalCount: number;
                availableCount: number;
                hasDisabled: boolean;
                hasWomen: boolean;
                hasTruck: boolean;
                availDisabled: boolean;
                availWomen: boolean;
                availTruck: boolean;
                nearestOpen: {
                  lat: number;
                  lng: number;
                  dist: number;
                  updatedAt: string | null;
                } | null;
                fareDescription: string;
              }
            >();

            for (const stall of atisStalls) {
              const psType = psTypeByKey.get(`${stall.sectionId}:${stall.psId}`) ?? '0';
              const isOpen = stall.status === 'available';
              let group = roadGroups.get(stall.section);
              if (!group) {
                group = {
                  roadName: stall.section,
                  totalCount: 0,
                  availableCount: 0,
                  hasDisabled: false,
                  hasWomen: false,
                  hasTruck: false,
                  availDisabled: false,
                  availWomen: false,
                  availTruck: false,
                  nearestOpen: null,
                  fareDescription: stall.note || '依台中市路邊停車公告費率計費',
                };
                roadGroups.set(stall.section, group);
              }
              if (psType === '2') {
                group.hasTruck = true;
                if (isOpen) group.availTruck = true;
                continue;
              }
              group.totalCount += 1;
              if (psType === '1') {
                group.hasDisabled = true;
                if (isOpen) group.availDisabled = true;
              }
              if (psType === '4') {
                group.hasWomen = true;
                if (isOpen) group.availWomen = true;
              }
              if (isOpen) {
                group.availableCount += 1;
                const dist = haversineMeters(lat, lng, stall.lat, stall.lng);
                if (!group.nearestOpen || dist < group.nearestOpen.dist) {
                  group.nearestOpen = {
                    lat: stall.lat,
                    lng: stall.lng,
                    dist,
                    updatedAt: stall.updatedAt,
                  };
                }
              }
            }

            for (const [roadName, group] of roadGroups.entries()) {
              if (group.availableCount <= 0 || !group.nearestOpen) continue;
              const spotId = `tc-on-${roadName}`;
              mergedById.set(spotId, {
                id: spotId,
                name: group.roadName,
                type: 'onstreet',
                address: `台中市 ${group.roadName}`,
                lat: group.nearestOpen.lat,
                lng: group.nearestOpen.lng,
                distanceMeters: group.nearestOpen.dist,
                availableSpaces: group.availableCount,
                totalSpaces: group.totalCount,
                fareDescription: group.fareDescription,
                serviceStatus: '即時空位',
                updatedAt: group.nearestOpen.updatedAt,
                facilities: normalizeFacilities({
                  disabled: group.hasDisabled,
                  women: group.hasWomen,
                  truck: group.hasTruck,
                }),
                availableFacilities: normalizeFacilities({
                  disabled: group.availDisabled,
                  women: group.availWomen,
                  truck: group.availTruck,
                }),
                unavailableFacilities: normalizeFacilities({
                  disabled: group.hasDisabled && !group.availDisabled,
                  women: group.hasWomen && !group.availWomen,
                  truck: group.hasTruck && !group.availTruck,
                }),
              });
            }
          } else if (streetStalls.length > 0) {
            const sectionGroups = new Map<
              string,
              {
                sectionId: string;
                samplePsId: string;
                totalCount: number;
                availableCount: number;
                hasDisabled: boolean;
                hasWomen: boolean;
                hasTruck: boolean;
                availDisabled: boolean;
                availWomen: boolean;
                availTruck: boolean;
                nearestOpen: { lat: number; lng: number; dist: number; psId: string } | null;
              }
            >();

            for (const stall of streetStalls) {
              let group = sectionGroups.get(stall.sectionId);
              if (!group) {
                group = {
                  sectionId: stall.sectionId,
                  samplePsId: stall.psId,
                  totalCount: 0,
                  availableCount: 0,
                  hasDisabled: false,
                  hasWomen: false,
                  hasTruck: false,
                  availDisabled: false,
                  availWomen: false,
                  availTruck: false,
                  nearestOpen: null,
                };
                sectionGroups.set(stall.sectionId, group);
              }
              const isOpen = stall.status === 0;
              if (stall.psType === '2') {
                group.hasTruck = true;
                if (isOpen) group.availTruck = true;
                continue;
              }
              group.totalCount += 1;
              if (stall.psType === '1') {
                group.hasDisabled = true;
                if (isOpen) group.availDisabled = true;
              }
              if (stall.psType === '4') {
                group.hasWomen = true;
                if (isOpen) group.availWomen = true;
              }
              if (isOpen) {
                group.availableCount += 1;
                const dist = haversineMeters(lat, lng, stall.lat, stall.lng);
                if (!group.nearestOpen || dist < group.nearestOpen.dist) {
                  group.nearestOpen = {
                    lat: stall.lat,
                    lng: stall.lng,
                    dist,
                    psId: stall.psId,
                  };
                }
              }
            }

            const nearestSections = Array.from(sectionGroups.values())
              .filter(
                (g): g is typeof g & { nearestOpen: NonNullable<typeof g.nearestOpen> } =>
                  g.availableCount > 0 && g.nearestOpen !== null
              )
              .sort((a, b) => a.nearestOpen.dist - b.nearestOpen.dist)
              .slice(0, 16);

            const sectionDetails = await fetchTaichungSectionDetails(
              nearestSections.map((s) => ({
                sectionId: s.sectionId,
                psId: s.nearestOpen.psId,
              }))
            );

            const roadGroups = new Map<
              string,
              {
                roadName: string;
                totalCount: number;
                availableCount: number;
                hasDisabled: boolean;
                hasWomen: boolean;
                hasTruck: boolean;
                availDisabled: boolean;
                availWomen: boolean;
                availTruck: boolean;
                nearestOpen: {
                  lat: number;
                  lng: number;
                  dist: number;
                  updatedAt: string | null;
                };
                fareDescription: string;
              }
            >();

            for (const sec of nearestSections) {
              const detail = sectionDetails.get(sec.sectionId);
              const roadName = detail?.roadName ?? `路段 ${sec.sectionId}`;
              const fareDescription =
                detail?.fareDescription ?? '依台中市路邊停車公告費率計費';
              const updatedAt = detail?.updatedAt ?? null;

              const existing = roadGroups.get(roadName);
              if (!existing) {
                roadGroups.set(roadName, {
                  roadName,
                  totalCount: sec.totalCount,
                  availableCount: sec.availableCount,
                  hasDisabled: sec.hasDisabled,
                  hasWomen: sec.hasWomen,
                  hasTruck: sec.hasTruck,
                  availDisabled: sec.availDisabled,
                  availWomen: sec.availWomen,
                  availTruck: sec.availTruck,
                  nearestOpen: {
                    lat: sec.nearestOpen.lat,
                    lng: sec.nearestOpen.lng,
                    dist: sec.nearestOpen.dist,
                    updatedAt,
                  },
                  fareDescription,
                });
              } else {
                existing.totalCount += sec.totalCount;
                existing.availableCount += sec.availableCount;
                if (sec.hasDisabled) existing.hasDisabled = true;
                if (sec.hasWomen) existing.hasWomen = true;
                if (sec.hasTruck) existing.hasTruck = true;
                if (sec.availDisabled) existing.availDisabled = true;
                if (sec.availWomen) existing.availWomen = true;
                if (sec.availTruck) existing.availTruck = true;
                if (sec.nearestOpen.dist < existing.nearestOpen.dist) {
                  existing.nearestOpen = {
                    lat: sec.nearestOpen.lat,
                    lng: sec.nearestOpen.lng,
                    dist: sec.nearestOpen.dist,
                    updatedAt: updatedAt ?? existing.nearestOpen.updatedAt,
                  };
                }
              }
            }

            for (const [roadName, group] of roadGroups.entries()) {
              const spotId = `tc-on-${roadName}`;
              mergedById.set(spotId, {
                id: spotId,
                name: group.roadName,
                type: 'onstreet',
                address: `台中市 ${group.roadName}`,
                lat: group.nearestOpen.lat,
                lng: group.nearestOpen.lng,
                distanceMeters: group.nearestOpen.dist,
                availableSpaces: group.availableCount,
                totalSpaces: group.totalCount,
                fareDescription: group.fareDescription,
                serviceStatus: '即時空位',
                updatedAt: group.nearestOpen.updatedAt,
                facilities: normalizeFacilities({
                  disabled: group.hasDisabled,
                  women: group.hasWomen,
                  truck: group.hasTruck,
                }),
                availableFacilities: normalizeFacilities({
                  disabled: group.availDisabled,
                  women: group.availWomen,
                  truck: group.availTruck,
                }),
                unavailableFacilities: normalizeFacilities({
                  disabled: group.hasDisabled && !group.availDisabled,
                  women: group.hasWomen && !group.availWomen,
                  truck: group.hasTruck && !group.availTruck,
                }),
              });
            }
          }
        }

        const merged = Array.from(mergedById.values());
        merged.sort((a, b) => a.distanceMeters - b.distanceMeters);

        await sendWithNlscUnion({
          spots: merged,
          meta: {
            city,
            filter,
            totalOffStreetWithData: offStaticList.length,
            totalOnStreetWithData: atisStalls.length || streetStalls.length,
            onStreetAvailableInCity: true,
            dataSource: 'taichung',
            fetchedAt: new Date().toISOString(),
          },
        });
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : '台中市停車資料取得失敗';
        await sendNlscFallbackOnOfficialError(err, `無法連線至臺中交通網服務：${message}`);
        return;
      }
    }

    if (city === 'Taoyuan') {
      try {
        const [offLotsRes, onRoadsRes, roadSideAreaRes, tdxEvLiveRes] = await Promise.allSettled([
          wantOffStreet ? fetchTaoyuanOffStreetLots() : Promise.resolve([] as ParsedTaoyuanOffStreetLot[]),
          wantOnStreet ? fetchTaoyuanOnStreetRoads() : Promise.resolve([] as ParsedTaoyuanRoad[]),
          wantOnStreet ? fetchTaoyuanRoadSideArea() : Promise.resolve([] as ParsedTaoyuanRoadSideArea[]),
          wantOffStreet ? fetchTdxEvConnectorLiveStatus('Taoyuan') : Promise.resolve(new Map<string, TdxEvStationLiveSummary>()),
        ]);

        const offLots = offLotsRes.status === 'fulfilled' ? offLotsRes.value : [];
        const onRoads = onRoadsRes.status === 'fulfilled' ? onRoadsRes.value : [];
        const roadSideAreas = roadSideAreaRes.status === 'fulfilled' ? roadSideAreaRes.value : [];
        const tdxEvLive = tdxEvLiveRes.status === 'fulfilled' ? tdxEvLiveRes.value : new Map<string, TdxEvStationLiveSummary>();

        if (offLots.length === 0 && onRoads.length === 0 && roadSideAreas.length === 0) {
          throw offLotsRes.status === 'rejected'
            ? offLotsRes.reason
            : onRoadsRes.status === 'rejected'
              ? onRoadsRes.reason
              : new Error('桃園輕鬆GO 目前無可用停車資料');
        }

        // Optional TDX EV live enrichment for Taoyuan off-street lots when server has TDX creds
        const tyEvStationsWithLive: Array<{
          lat: number;
          lng: number;
          name: string;
          availableSpaces: number;
          totalSpaces: number;
        }> = [];
        if (wantOffStreet && tdxEvLive.size > 0) {
          const tyEvStatic = await loadServerStaticEvDataset(
            'Taoyuan',
            'ev-stations.json',
            staticEvStationsCache,
            parseServerEvStations
          ).catch(() => []);
          for (const st of tyEvStatic) {
            const live = tdxEvLive.get(st.id);
            if (live) {
              tyEvStationsWithLive.push({
                lat: st.lat,
                lng: st.lng,
                name: st.name,
                availableSpaces: live.availableSpaces,
                totalSpaces: live.totalSpaces,
              });
            }
          }
        }

        type TyMergedSpot = {
          id: string;
          name: string;
          type: 'offstreet' | 'onstreet';
          address: string;
          lat: number;
          lng: number;
          distanceMeters: number;
          availableSpaces: number;
          totalSpaces: number | null;
          chargingAvailableSpaces?: number | null;
          chargingTotalSpaces?: number | null;
          fareDescription: string;
          serviceStatus: string;
          updatedAt: string | null;
          facilities?: ParkingFacilities;
          availableFacilities?: ParkingFacilities;
          unavailableFacilities?: ParkingFacilities;
        };

        const mergedById = new Map<string, TyMergedSpot>();

        if (wantOffStreet) {
          for (const lot of offLots) {
            if (lot.availableSpaces <= 0) continue;
            let chargingAvailableSpaces = lot.chargingAvailableSpaces;
            let chargingTotalSpaces = lot.chargingTotalSpaces;
            let facilities = lot.facilities;
            let availableFacilities = lot.availableFacilities;
            let unavailableFacilities: ParkingFacilities | undefined;

            if (chargingAvailableSpaces === null && tyEvStationsWithLive.length > 0) {
              const matchedEv = tyEvStationsWithLive.find(
                (ev) => haversineMeters(lot.lat, lot.lng, ev.lat, ev.lng) <= 90
              );
              if (matchedEv) {
                chargingAvailableSpaces = matchedEv.availableSpaces;
                chargingTotalSpaces = matchedEv.totalSpaces;
                facilities = mergeFacilities(facilities, { charging: true });
                availableFacilities = mergeFacilities(availableFacilities, {
                  charging: matchedEv.availableSpaces > 0,
                });
                if (matchedEv.availableSpaces === 0 && matchedEv.totalSpaces > 0) {
                  unavailableFacilities = normalizeFacilities({ charging: true });
                }
              }
            }

            const spotId = `ty-off-${lot.id}`;
            if (!mergedById.has(spotId)) {
              mergedById.set(spotId, {
                id: spotId,
                name: lot.name,
                type: 'offstreet',
                address: lot.address,
                lat: lot.lat,
                lng: lot.lng,
                distanceMeters: haversineMeters(lat, lng, lot.lat, lot.lng),
                availableSpaces: lot.availableSpaces,
                totalSpaces: lot.totalSpaces,
                chargingAvailableSpaces,
                chargingTotalSpaces,
                fareDescription: lot.fareDescription,
                serviceStatus: '營業中',
                updatedAt: lot.updatedAt,
                facilities,
                availableFacilities,
                unavailableFacilities,
              });
            }
          }
        }

        if (wantOnStreet) {
          const addedOnStreetNames: Array<{ name: string; lat: number; lng: number }> = [];
          for (const road of onRoads) {
            let availableCount = 0;
            let nearestOpen: { lat: number; lng: number; dist: number } | null = null;
            let nonLoadingStallCount = 0;
            let hasDisabled = false;
            let hasWomen = false;
            let hasTruck = false;
            let availDisabled = false;
            let availWomen = false;
            let availTruck = false;
            let occDisabled = false;
            let occWomen = false;
            let occTruck = false;
            let unkDisabled = false;
            let unkWomen = false;
            let unkTruck = false;

            for (const stall of road.stalls) {
              const isOpen = stall.status === 'available';
              const isOcc = stall.status === 'occupied';
              if (stall.gdType === '03') {
                hasTruck = true;
                if (isOpen) availTruck = true;
                else if (isOcc) occTruck = true;
                else unkTruck = true;
                continue;
              }
              if (stall.gdType === '02') {
                hasDisabled = true;
                if (isOpen) availDisabled = true;
                else if (isOcc) occDisabled = true;
                else unkDisabled = true;
              }
              if (stall.gdType === '05') {
                hasWomen = true;
                if (isOpen) availWomen = true;
                else if (isOcc) occWomen = true;
                else unkWomen = true;
              }
              nonLoadingStallCount += 1;
              if (isOpen) {
                availableCount += 1;
                const dist = haversineMeters(lat, lng, stall.lat, stall.lng);
                if (!nearestOpen || dist < nearestOpen.dist) {
                  nearestOpen = { lat: stall.lat, lng: stall.lng, dist };
                }
              }
            }

            if (availableCount === 0 && road.surplusCount > 0 && (nonLoadingStallCount > 0 || road.stalls.length === 0)) {
              availableCount = road.surplusCount;
              nearestOpen = {
                lat: road.lat,
                lng: road.lng,
                dist: haversineMeters(lat, lng, road.lat, road.lng),
              };
            }

            if (availableCount <= 0 || !nearestOpen) continue;

            const spotId = `ty-on-${road.rdId}`;
            if (!mergedById.has(spotId)) {
              addedOnStreetNames.push({
                name: road.roadName,
                lat: nearestOpen.lat,
                lng: nearestOpen.lng,
              });
              mergedById.set(spotId, {
                id: spotId,
                name: road.displayName,
                type: 'onstreet',
                address: `桃園市 ${road.displayName}`,
                lat: nearestOpen.lat,
                lng: nearestOpen.lng,
                distanceMeters: nearestOpen.dist,
                availableSpaces: availableCount,
                totalSpaces: road.totalCount > 0 ? road.totalCount : null,
                fareDescription: road.fareDescription,
                serviceStatus: '即時空位',
                updatedAt: road.updatedAt,
                facilities: normalizeFacilities({
                  disabled: hasDisabled,
                  women: hasWomen,
                  truck: hasTruck,
                }),
                availableFacilities: normalizeFacilities({
                  disabled: availDisabled,
                  women: availWomen,
                  truck: availTruck,
                }),
                unavailableFacilities: normalizeFacilities({
                  disabled: hasDisabled && !availDisabled && occDisabled && !unkDisabled,
                  women: hasWomen && !availWomen && occWomen && !unkWomen,
                  truck: hasTruck && !availTruck && occTruck && !unkTruck,
                }),
              });
            }
          }

          // Supplement with 桃園輕鬆GO ParkingRoadSideInfoArea segments not already covered
          for (const area of roadSideAreas) {
            const dup = addedOnStreetNames.some(
              (r) =>
                (r.name === area.roadName ||
                  r.name.includes(area.roadName) ||
                  area.roadName.includes(r.name)) &&
                haversineMeters(area.lat, area.lng, r.lat, r.lng) <= 300
            );
            if (dup) continue;

            const spotId = `ty-area-${area.roadId}`;
            if (!mergedById.has(spotId)) {
              mergedById.set(spotId, {
                id: spotId,
                name: area.roadName,
                type: 'onstreet',
                address: area.areaName ? `桃園市${area.areaName} ${area.roadName}` : `桃園市 ${area.roadName}`,
                lat: area.lat,
                lng: area.lng,
                distanceMeters: haversineMeters(lat, lng, area.lat, area.lng),
                availableSpaces: area.availableCount,
                totalSpaces: area.totalCount,
                fareDescription: area.fareDescription,
                serviceStatus: '即時空位',
                updatedAt: area.updatedAt,
              });
            }
          }
        }

        const merged = Array.from(mergedById.values());
        merged.sort((a, b) => a.distanceMeters - b.distanceMeters);

        await sendWithNlscUnion({
          spots: merged,
          meta: {
            city,
            filter,
            totalOffStreetWithData: offLots.length,
            totalOnStreetWithData: onRoads.length + roadSideAreas.length,
            onStreetAvailableInCity: true,
            dataSource: 'taoyuan',
            fetchedAt: new Date().toISOString(),
          },
        });
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : '桃園市停車資料取得失敗';
        await sendNlscFallbackOnOfficialError(err, `無法連線至桃園輕鬆GO 服務：${message}`);
        return;
      }
    }

    if (city === 'Hsinchu') {
      try {
        const snapshot = await fetchHsinchuPassParking(lat, lng);

        type HcMergedSpot = {
          id: string;
          name: string;
          type: 'offstreet' | 'onstreet';
          address: string;
          lat: number;
          lng: number;
          distanceMeters: number;
          availableSpaces: number;
          totalSpaces: number | null;
          fareDescription: string;
          serviceStatus: string;
          updatedAt: string | null;
          facilities?: ParkingFacilities;
          availableFacilities?: ParkingFacilities;
          unavailableFacilities?: ParkingFacilities;
        };

        const mergedById = new Map<string, HcMergedSpot>();

        if (wantOffStreet) {
          for (const lot of snapshot.offStreetLots) {
            if (lot.availableSpaces <= 0) continue;
            const spotId = `hc-off-${lot.id}`;
            if (!mergedById.has(spotId)) {
              mergedById.set(spotId, {
                id: spotId,
                name: lot.name,
                type: 'offstreet',
                address: lot.address,
                lat: lot.lat,
                lng: lot.lng,
                distanceMeters: haversineMeters(lat, lng, lot.lat, lot.lng),
                availableSpaces: lot.availableSpaces,
                totalSpaces: lot.totalSpaces,
                fareDescription: lot.fareDescription,
                serviceStatus: lot.serviceStatus,
                updatedAt: lot.updatedAt,
                facilities: lot.facilities,
                availableFacilities: lot.availableFacilities,
                unavailableFacilities: lot.unavailableFacilities,
              });
            }
          }
        }

        if (wantOnStreet) {
          const roadGroups = new Map<
            string,
            {
              segmentName: string;
              totalCount: number;
              availableCount: number;
              hasTruck: boolean;
              availTruck: boolean;
              occTruck: boolean;
              unkTruck: boolean;
              nearestOpen: {
                lat: number;
                lng: number;
                dist: number;
                updatedAt: string | null;
              } | null;
              fareDescription: string;
            }
          >();

          for (const stall of snapshot.onStreetStalls) {
            let group = roadGroups.get(stall.segmentName);
            if (!group) {
              group = {
                segmentName: stall.segmentName,
                totalCount: 0,
                availableCount: 0,
                hasTruck: false,
                availTruck: false,
                occTruck: false,
                unkTruck: false,
                nearestOpen: null,
                fareDescription: stall.fareDescription,
              };
              roadGroups.set(stall.segmentName, group);
            }
            if (stall.isLoading) {
              group.hasTruck = true;
              if (stall.status === 'available') group.availTruck = true;
              else if (stall.status === 'occupied') group.occTruck = true;
              else group.unkTruck = true;
              continue;
            }
            if (stall.isRestricted) continue;
            group.totalCount += 1;
            if (stall.status === 'available') {
              group.availableCount += 1;
              const dist = haversineMeters(lat, lng, stall.lat, stall.lng);
              if (!group.nearestOpen || dist < group.nearestOpen.dist) {
                group.nearestOpen = {
                  lat: stall.lat,
                  lng: stall.lng,
                  dist,
                  updatedAt: stall.updatedAt,
                };
              }
            }
          }

          for (const group of roadGroups.values()) {
            if (group.availableCount <= 0 || !group.nearestOpen) continue;
            const spotId = `hc-on-${group.segmentName}`;
            if (!mergedById.has(spotId)) {
              mergedById.set(spotId, {
                id: spotId,
                name: group.segmentName,
                type: 'onstreet',
                address: `新竹市 ${group.segmentName}`,
                lat: group.nearestOpen.lat,
                lng: group.nearestOpen.lng,
                distanceMeters: group.nearestOpen.dist,
                availableSpaces: group.availableCount,
                totalSpaces: group.totalCount,
                fareDescription: group.fareDescription,
                serviceStatus: '即時空位',
                updatedAt: group.nearestOpen.updatedAt,
                facilities: normalizeFacilities({ truck: group.hasTruck }),
                availableFacilities: normalizeFacilities({ truck: group.availTruck }),
                unavailableFacilities: normalizeFacilities({
                  truck: group.hasTruck && !group.availTruck && group.occTruck && !group.unkTruck,
                }),
              });
            }
          }
        }

        const merged = Array.from(mergedById.values());
        merged.sort((a, b) => a.distanceMeters - b.distanceMeters);

        await sendWithNlscUnion({
          spots: merged,
          meta: {
            city,
            filter,
            totalOffStreetWithData: snapshot.offStreetLots.length,
            totalOnStreetWithData: snapshot.onStreetStalls.length,
            onStreetAvailableInCity: true,
            dataSource: 'hsinchupass',
            dataMode: 'realtime',
            fetchedAt: new Date().toISOString(),
          },
        });
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : '新竹市停車資料取得失敗';
        await sendNlscFallbackOnOfficialError(err, `無法連線至新竹通即時停車服務：${message}`);
        return;
      }
    }

    if (city === 'Keelung') {
      try {
        if (!wantOffStreet) {
          res.json({
            spots: [],
            meta: {
              city,
              filter,
              totalOffStreetWithData: 0,
              totalOnStreetWithData: 0,
              onStreetAvailableInCity: false,
              dataSource: 'keelung',
              dataMode: 'realtime',
              fetchedAt: new Date().toISOString(),
            },
          });
          return;
        }

        const lots = await fetchKeelungParkingLots();
        const spots = lots
          .map((lot) => ({
            id: `kl-off-${lot.id}`,
            name: lot.name,
            type: 'offstreet' as const,
            address: lot.address,
            lat: lot.lat,
            lng: lot.lng,
            distanceMeters: haversineMeters(lat, lng, lot.lat, lot.lng),
            availableSpaces: lot.availableSpaces,
            totalSpaces: lot.totalSpaces,
            fareDescription: lot.fareDescription,
            serviceStatus: lot.serviceStatus,
            updatedAt: lot.updatedAt,
            isStatic: lot.isStatic,
            facilities: detectFacilitiesFromTexts(lot.fareDescription),
          }))
          .sort((a, b) => a.distanceMeters - b.distanceMeters);

        await sendWithNlscUnion({
          spots,
          preferRealtimeOverStatic: true,
          meta: {
            city,
            filter,
            totalOffStreetWithData: lots.length,
            totalOnStreetWithData: 0,
            onStreetAvailableInCity: false,
            dataSource: 'keelung',
            fetchedAt: new Date().toISOString(),
          },
        });
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : '基隆市停車資料取得失敗';
        await sendNlscFallbackOnOfficialError(err, `無法連線至基隆市即時交通資訊網：${message}`);
        return;
      }
    }

    if (city === 'Chiayi') {
      try {
        if (!wantOffStreet) {
          res.json({
            spots: [],
            meta: {
              city,
              filter,
              totalOffStreetWithData: 0,
              totalOnStreetWithData: 0,
              onStreetAvailableInCity: false,
              dataSource: 'chiayi',
              dataMode: 'realtime',
              fetchedAt: new Date().toISOString(),
            },
          });
          return;
        }

        const lots = await fetchChiayiParkingLots();
        const spots = lots
          .map((lot) => ({
            id: lot.id,
            name: lot.name,
            type: 'offstreet' as const,
            address: lot.address,
            lat: lot.lat,
            lng: lot.lng,
            distanceMeters: haversineMeters(lat, lng, lot.lat, lot.lng),
            availableSpaces: lot.availableSpaces,
            totalSpaces: lot.totalSpaces,
            fareDescription: lot.fareDescription,
            serviceStatus: '營業中',
            updatedAt: lot.updatedAt,
            isStatic: false,
          }))
          .sort((a, b) => a.distanceMeters - b.distanceMeters);

        await sendWithNlscUnion({
          spots,
          meta: {
            city,
            filter,
            totalOffStreetWithData: lots.length,
            totalOnStreetWithData: 0,
            onStreetAvailableInCity: false,
            dataSource: 'chiayi',
            dataMode: 'realtime',
            fetchedAt: new Date().toISOString(),
          },
        });
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : '嘉義市停車資料取得失敗';
        await sendNlscFallbackOnOfficialError(err, `無法連線至嘉義市智慧停車雲端平台：${message}`);
        return;
      }
    }

    if (city === 'LienchiangCounty') {
      try {
        if (!wantOffStreet) {
          res.json({
            spots: [],
            meta: {
              city,
              filter,
              totalOffStreetWithData: 0,
              totalOnStreetWithData: 0,
              onStreetAvailableInCity: false,
              dataSource: 'matsu',
              dataMode: 'realtime',
              fetchedAt: new Date().toISOString(),
            },
          });
          return;
        }

        const lots = await fetchMatsuParkingLots();
        const spots = lots
          .map((lot) => ({
            id: `ms-off-${lot.id}`,
            name: lot.name,
            type: 'offstreet' as const,
            address: lot.address,
            lat: lot.lat,
            lng: lot.lng,
            distanceMeters: haversineMeters(lat, lng, lot.lat, lot.lng),
            availableSpaces: lot.availableSpaces,
            totalSpaces: lot.totalSpaces,
            fareDescription: lot.fareDescription,
            serviceStatus: '營業中',
            updatedAt: lot.updatedAt,
            isStatic: false,
          }))
          .sort((a, b) => a.distanceMeters - b.distanceMeters);

        await sendWithNlscUnion({
          spots,
          meta: {
            city,
            filter,
            totalOffStreetWithData: lots.length,
            totalOnStreetWithData: 0,
            onStreetAvailableInCity: false,
            dataSource: 'matsu',
            dataMode: 'realtime',
            fetchedAt: new Date().toISOString(),
          },
        });
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : '連江縣停車資料取得失敗';
        await sendNlscFallbackOnOfficialError(err, `無法連線至連江縣智慧停車服務平台：${message}`);
        return;
      }
    }

    if (city === 'HsinchuCounty') {
      try {
        if (!wantOffStreet) {
          res.json({
            spots: [],
            meta: {
              city,
              filter,
              totalOffStreetWithData: 0,
              totalOnStreetWithData: 0,
              onStreetAvailableInCity: false,
              dataSource: 'hcpark',
              dataMode: 'static',
              fetchedAt: new Date().toISOString(),
            },
          });
          return;
        }

        const lots = await fetchHsinchuCountyStaticLots();
        const spots = lots
          .map((lot) => ({
            id: lot.id,
            name: lot.name,
            type: 'offstreet' as const,
            address: lot.address,
            lat: lot.lat,
            lng: lot.lng,
            distanceMeters: haversineMeters(lat, lng, lot.lat, lot.lng),
            availableSpaces: 0,
            totalSpaces: null,
            fareDescription: lot.fareDescription,
            serviceStatus: '靜態資料(依現場為主)',
            updatedAt: null,
            isStatic: true,
            facilities: detectFacilitiesFromTexts(lot.fareDescription),
          }))
          .sort((a, b) => a.distanceMeters - b.distanceMeters);

        await sendWithNlscUnion({
          spots,
          meta: {
            city,
            filter,
            totalOffStreetWithData: lots.length,
            totalOnStreetWithData: 0,
            onStreetAvailableInCity: false,
            dataSource: 'hcpark',
            dataMode: 'static',
            fetchedAt: new Date().toISOString(),
          },
        });
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : '新竹縣靜態停車資料取得失敗';
        await sendNlscFallbackOnOfficialError(err, `無法連線至新竹縣路邊停車中心：${message}`);
        return;
      }
    }

    if (city === 'YilanCounty') {
      try {
        const [offLots, onStalls] = await Promise.all([
          wantOffStreet ? fetchYilanOffStreetLots(lat, lng) : Promise.resolve([]),
          wantOnStreet ? fetchYilanOnStreetStalls() : Promise.resolve([]),
        ]);

        type YilanSpot = {
          id: string;
          name: string;
          type: 'offstreet' | 'onstreet';
          address: string;
          lat: number;
          lng: number;
          distanceMeters: number;
          availableSpaces: number;
          totalSpaces: number | null;
          fareDescription: string;
          serviceStatus: string;
          updatedAt: string | null;
          isStatic: boolean;
          facilities?: ParkingFacilities;
          availableFacilities?: ParkingFacilities;
        };

        const mergedById = new Map<string, YilanSpot>();

        if (wantOffStreet) {
          for (const lot of offLots) {
            if (!lot.isStatic && lot.availableSpaces <= 0) continue;
            const spotId = `yilan-off-${lot.id}`;
            if (!mergedById.has(spotId)) {
              mergedById.set(spotId, {
                id: spotId,
                name: lot.name,
                type: 'offstreet',
                address: lot.address,
                lat: lot.lat,
                lng: lot.lng,
                distanceMeters: haversineMeters(lat, lng, lot.lat, lot.lng),
                availableSpaces: lot.availableSpaces,
                totalSpaces: lot.totalSpaces,
                fareDescription: lot.fareDescription,
                serviceStatus: lot.serviceStatus,
                updatedAt: lot.updatedAt,
                isStatic: lot.isStatic,
                facilities: lot.facilities,
                availableFacilities: lot.availableFacilities,
              });
            }
          }
        }

        if (wantOnStreet) {
          const roadGroups = new Map<
            string,
            {
              displayRoad: string;
              totalCount: number;
              nearest: { lat: number; lng: number; dist: number };
            }
          >();
          for (const stall of onStalls) {
            const dist = haversineMeters(lat, lng, stall.lat, stall.lng);
            let group = roadGroups.get(stall.displayRoad);
            if (!group) {
              group = {
                displayRoad: stall.displayRoad,
                totalCount: 0,
                nearest: { lat: stall.lat, lng: stall.lng, dist },
              };
              roadGroups.set(stall.displayRoad, group);
            }
            group.totalCount += 1;
            if (dist < group.nearest.dist) {
              group.nearest = { lat: stall.lat, lng: stall.lng, dist };
            }
          }

          for (const group of roadGroups.values()) {
            const spotId = `yilan-on-${group.displayRoad}`;
            if (!mergedById.has(spotId)) {
              mergedById.set(spotId, {
                id: spotId,
                name: group.displayRoad,
                type: 'onstreet',
                address: `宜蘭縣 ${group.displayRoad}`,
                lat: group.nearest.lat,
                lng: group.nearest.lng,
                distanceMeters: group.nearest.dist,
                availableSpaces: 0,
                totalSpaces: group.totalCount,
                fareDescription: '依宜蘭縣路邊停車現場公告費率計費',
                serviceStatus: '靜態車格位置(依現場為主)',
                updatedAt: null,
                isStatic: true,
              });
            }
          }
        }

        const merged = Array.from(mergedById.values());
        merged.sort((a, b) => a.distanceMeters - b.distanceMeters);

        await sendWithNlscUnion({
          spots: merged,
          preferRealtimeOverStatic: filter === 'all',
          meta: {
            city,
            filter,
            totalOffStreetWithData: offLots.length,
            totalOnStreetWithData: onStalls.length,
            onStreetAvailableInCity: true,
            dataSource: 'yilan',
            fetchedAt: new Date().toISOString(),
          },
        });
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : '宜蘭縣停車資料取得失敗';
        await sendNlscFallbackOnOfficialError(err, `無法連線至宜蘭交通e點通：${message}`);
        return;
      }
    }

    if (city === 'TaitungCounty') {
      try {
        if (!wantOffStreet) {
          res.json({
            spots: [],
            meta: {
              city,
              filter,
              totalOffStreetWithData: 0,
              totalOnStreetWithData: 0,
              onStreetAvailableInCity: false,
              dataSource: 'taitung',
              dataMode: 'realtime',
              fetchedAt: new Date().toISOString(),
            },
          });
          return;
        }

        const lots = await fetchTaitungParkingLots();
        const candidates = lots
          .filter((lot) => lot.isStatic || lot.availableSpaces > 0)
          .map((lot) => ({
            id: `tt-off-${lot.id}`,
            name: lot.name,
            type: 'offstreet' as const,
            address: lot.address,
            lat: lot.lat,
            lng: lot.lng,
            distanceMeters: haversineMeters(lat, lng, lot.lat, lot.lng),
            availableSpaces: lot.availableSpaces,
            totalSpaces: lot.totalSpaces,
            fareDescription: lot.fareDescription,
            serviceStatus: lot.serviceStatus,
            updatedAt: lot.updatedAt,
            isStatic: lot.isStatic,
            facilities: detectFacilitiesFromTexts(lot.fareDescription),
          }))
          .sort((a, b) => a.distanceMeters - b.distanceMeters);

        await sendWithNlscUnion({
          spots: candidates,
          meta: {
            city,
            filter,
            totalOffStreetWithData: lots.length,
            totalOnStreetWithData: 0,
            onStreetAvailableInCity: false,
            dataSource: 'taitung',
            fetchedAt: new Date().toISOString(),
          },
        });
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : '台東縣停車資料取得失敗';
        await sendNlscFallbackOnOfficialError(err, `無法連線至台東縣交通網：${message}`);
        return;
      }
    }

    if (city === 'NantouCounty') {
      try {
        const [staticData, smartStalls] = await Promise.all([
          fetchNantouStaticData(),
          wantOnStreet ? fetchNantouSmartStalls().catch(() => [] as NantouSmartStall[]) : Promise.resolve([]),
        ]);

        type NantouSpot = {
          id: string;
          name: string;
          type: 'offstreet' | 'onstreet';
          address: string;
          lat: number;
          lng: number;
          distanceMeters: number;
          availableSpaces: number;
          totalSpaces: number | null;
          fareDescription: string;
          serviceStatus: string;
          updatedAt: string | null;
          isStatic: boolean;
          facilities?: ParkingFacilities;
          availableFacilities?: ParkingFacilities;
          unavailableFacilities?: ParkingFacilities;
        };

        const mergedById = new Map<string, NantouSpot>();

        if (wantOffStreet) {
          for (const lot of staticData.lots) {
            const spotId = `nt-off-${lot.id}`;
            if (!mergedById.has(spotId)) {
              mergedById.set(spotId, {
                id: spotId,
                name: lot.name,
                type: 'offstreet',
                address: lot.address,
                lat: lot.lat,
                lng: lot.lng,
                distanceMeters: haversineMeters(lat, lng, lot.lat, lot.lng),
                availableSpaces: 0,
                totalSpaces: null,
                fareDescription: lot.fareDescription,
                serviceStatus: '靜態資料(依現場為主)',
                updatedAt: null,
                isStatic: true,
                facilities: detectFacilitiesFromTexts(lot.name, lot.fareDescription),
              });
            }
          }
        }

        if (wantOnStreet) {
          const smartGroups = new Map<
            string,
            {
              segmentName: string;
              totalCount: number;
              availableCount: number;
              hasCharging: boolean;
              hasWomen: boolean;
              hasDisabled: boolean;
              hasTruck: boolean;
              availCharging: boolean;
              availWomen: boolean;
              availDisabled: boolean;
              availTruck: boolean;
              occCharging: boolean;
              occWomen: boolean;
              occDisabled: boolean;
              occTruck: boolean;
              unkCharging: boolean;
              unkWomen: boolean;
              unkDisabled: boolean;
              unkTruck: boolean;
              nearestOpen: {
                lat: number;
                lng: number;
                dist: number;
                updatedAt: string | null;
              } | null;
            }
          >();

          for (const stall of smartStalls) {
            let group = smartGroups.get(stall.segmentName);
            if (!group) {
              group = {
                segmentName: stall.segmentName,
                totalCount: 0,
                availableCount: 0,
                hasCharging: false,
                hasWomen: false,
                hasDisabled: false,
                hasTruck: false,
                availCharging: false,
                availWomen: false,
                availDisabled: false,
                availTruck: false,
                occCharging: false,
                occWomen: false,
                occDisabled: false,
                occTruck: false,
                unkCharging: false,
                unkWomen: false,
                unkDisabled: false,
                unkTruck: false,
                nearestOpen: null,
              };
              smartGroups.set(stall.segmentName, group);
            }
            const isOpen = stall.status === 'available';
            const isOcc = stall.status === 'occupied';
            if (stall.spaceType === '2' || /卸貨|貨車/.test(stall.spaceType)) {
              group.hasTruck = true;
              if (isOpen) group.availTruck = true;
              else if (isOcc) group.occTruck = true;
              else group.unkTruck = true;
              continue;
            }
            group.totalCount += 1;
            if (stall.spaceType === '3' || /身障/.test(stall.spaceType)) {
              group.hasDisabled = true;
              if (isOpen) group.availDisabled = true;
              else if (isOcc) group.occDisabled = true;
              else group.unkDisabled = true;
            }
            if (stall.spaceType === '4' || /婦幼|婦女|親子/.test(stall.spaceType)) {
              group.hasWomen = true;
              if (isOpen) group.availWomen = true;
              else if (isOcc) group.occWomen = true;
              else group.unkWomen = true;
            }
            if (stall.spaceType === '5' || /充電|電動/.test(stall.spaceType)) {
              group.hasCharging = true;
              if (isOpen) group.availCharging = true;
              else if (isOcc) group.occCharging = true;
              else group.unkCharging = true;
            }
            if (isOpen) {
              group.availableCount += 1;
              const dist = haversineMeters(lat, lng, stall.lat, stall.lng);
              if (!group.nearestOpen || dist < group.nearestOpen.dist) {
                group.nearestOpen = {
                  lat: stall.lat,
                  lng: stall.lng,
                  dist,
                  updatedAt: stall.updatedAt,
                };
              }
            }
          }

          const coveredNames = new Set<string>();
          for (const group of smartGroups.values()) {
            if (group.availableCount <= 0 || !group.nearestOpen) continue;
            coveredNames.add(group.segmentName);
            const spotId = `nt-on-${group.segmentName}`;
            if (!mergedById.has(spotId)) {
              mergedById.set(spotId, {
                id: spotId,
                name: group.segmentName,
                type: 'onstreet',
                address: `南投縣 ${group.segmentName}`,
                lat: group.nearestOpen.lat,
                lng: group.nearestOpen.lng,
                distanceMeters: group.nearestOpen.dist,
                availableSpaces: group.availableCount,
                totalSpaces: group.totalCount,
                fareDescription: '依南投縣智慧路邊停車公告費率計費',
                serviceStatus: '即時空位',
                updatedAt: group.nearestOpen.updatedAt,
                isStatic: false,
                facilities: normalizeFacilities({
                  charging: group.hasCharging,
                  women: group.hasWomen,
                  disabled: group.hasDisabled,
                  truck: group.hasTruck,
                }),
                availableFacilities: normalizeFacilities({
                  charging: group.availCharging,
                  women: group.availWomen,
                  disabled: group.availDisabled,
                  truck: group.availTruck,
                }),
                unavailableFacilities: normalizeFacilities({
                  charging: group.hasCharging && !group.availCharging && group.occCharging && !group.unkCharging,
                  women: group.hasWomen && !group.availWomen && group.occWomen && !group.unkWomen,
                  disabled: group.hasDisabled && !group.availDisabled && group.occDisabled && !group.unkDisabled,
                  truck: group.hasTruck && !group.availTruck && group.occTruck && !group.unkTruck,
                }),
              });
            }
          }

          for (const seg of staticData.segments) {
            if (coveredNames.has(seg.name)) continue;
            const spotId = `nt-on-${seg.id}`;
            if (!mergedById.has(spotId)) {
              mergedById.set(spotId, {
                id: spotId,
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
          }
        }

        const combined = Array.from(mergedById.values()).sort(
          (a, b) => a.distanceMeters - b.distanceMeters
        );

        await sendWithNlscUnion({
          spots: combined,
          preferRealtimeOverStatic: true,
          meta: {
            city,
            filter,
            totalOffStreetWithData: staticData.lots.length,
            totalOnStreetWithData: smartStalls.length || staticData.segments.length,
            onStreetAvailableInCity: smartStalls.length > 0 || staticData.segments.length > 0,
            dataSource: 'nantou',
            fetchedAt: new Date().toISOString(),
          },
        });
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : '南投縣停車資料取得失敗';
        await sendNlscFallbackOnOfficialError(err, `無法連線至南投縣停車服務資訊網：${message}`);
        return;
      }
    }

    if (city === 'YunlinCounty') {
      try {
        if (!wantOffStreet) {
          res.json({
            spots: [],
            meta: {
              city,
              filter,
              totalOffStreetWithData: 0,
              totalOnStreetWithData: 0,
              onStreetAvailableInCity: false,
              dataSource: 'yunlin',
              dataMode: 'static',
              fetchedAt: new Date().toISOString(),
            },
          });
          return;
        }

        const lots = await fetchYunlinStaticLots();
        const spots = lots
          .map((lot) => ({
            id: `yl-off-${lot.id}`,
            name: lot.name,
            type: 'offstreet' as const,
            address: lot.address,
            lat: lot.lat,
            lng: lot.lng,
            distanceMeters: haversineMeters(lat, lng, lot.lat, lot.lng),
            availableSpaces: 0,
            totalSpaces: lot.totalSpaces,
            chargingTotalSpaces: lot.chargingTotalSpaces ?? null,
            fareDescription: lot.fareDescription,
            serviceStatus: '靜態資料(依現場為主)',
            updatedAt: null,
            isStatic: true,
            facilities: lot.facilities ?? detectFacilitiesFromTexts(lot.name, lot.fareDescription),
          }))
          .sort((a, b) => a.distanceMeters - b.distanceMeters);

        await sendWithNlscUnion({
          spots,
          meta: {
            city,
            filter,
            totalOffStreetWithData: lots.length,
            totalOnStreetWithData: 0,
            onStreetAvailableInCity: false,
            dataSource: 'yunlin',
            dataMode: 'static',
            fetchedAt: new Date().toISOString(),
          },
        });
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : '雲林縣即時交通資訊網停車資料取得失敗';
        await sendNlscFallbackOnOfficialError(err, `無法連線至雲林縣即時交通資訊網：${message}`);
        return;
      }
    }

    if (city === 'MiaoliCounty') {
      try {
        if (!wantOffStreet) {
          res.json({
            spots: [],
            meta: {
              city,
              filter,
              totalOffStreetWithData: 0,
              totalOnStreetWithData: 0,
              onStreetAvailableInCity: false,
              dataSource: 'miaoli',
              dataMode: 'static',
              fetchedAt: new Date().toISOString(),
            },
          });
          return;
        }

        const lots = await fetchMiaoliParkingLots();
        const spots = lots
          .map((lot) => ({
            id: `ml-off-${lot.id}`,
            name: lot.name,
            type: 'offstreet' as const,
            address: lot.address,
            lat: lot.lat,
            lng: lot.lng,
            distanceMeters: haversineMeters(lat, lng, lot.lat, lot.lng),
            availableSpaces: 0,
            totalSpaces: lot.totalSpaces,
            chargingTotalSpaces: lot.chargingTotalSpaces,
            fareDescription: lot.fareDescription,
            serviceStatus: '靜態資料(依現場為主)',
            updatedAt: lot.updatedAt,
            isStatic: true,
            facilities: lot.facilities,
          }))
          .sort((a, b) => a.distanceMeters - b.distanceMeters);

        await sendWithNlscUnion({
          spots,
          meta: {
            city,
            filter,
            totalOffStreetWithData: lots.length,
            totalOnStreetWithData: 0,
            onStreetAvailableInCity: false,
            dataSource: 'miaoli',
            dataMode: 'static',
            fetchedAt: new Date().toISOString(),
          },
        });
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : '苗栗通停車資料取得失敗';
        await sendNlscFallbackOnOfficialError(err, `無法連線至苗栗通停車服務：${message}`);
        return;
      }
    }

    if (city === 'ChiayiCounty') {
      try {
        if (!wantOffStreet) {
          res.json({
            spots: [],
            meta: {
              city,
              filter,
              totalOffStreetWithData: 0,
              totalOnStreetWithData: 0,
              onStreetAvailableInCity: false,
              dataSource: 'nlsc',
              dataMode: 'static',
              nlscSupplemented: false,
              fetchedAt: new Date().toISOString(),
            },
          });
          return;
        }

        const landmarks = await fetchCityNlscLandmarks(city);
        res.json(
          computeFusedNearestParkingPayload({
            lat,
            lng,
            wantOffStreet: true,
            officialSpots: [],
            officialMeta: {
              city,
              filter,
              totalOffStreetWithData: landmarks.length,
              totalOnStreetWithData: 0,
              onStreetAvailableInCity: false,
              dataSource: 'nlsc',
              dataMode: 'static',
              fetchedAt: new Date().toISOString(),
            },
            nlscLandmarks: landmarks,
          })
        );
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : '嘉義縣 NLSC 停車場地標取得失敗';
        res.status(502).json({
          error: `無法連線至國土測繪中心 NLSC 圖資服務：${message}`,
        });
        return;
      }
    }

    const creds = getActiveCredentials();
    if (!creds) {
      const [localOffParks, localOnSegs] = await Promise.all([
        wantOffStreet ? getOffStreetCarParks(city, null) : Promise.resolve([] as ParsedStaticCarPark[]),
        wantOnStreet ? getOnStreetSegments(city, null) : Promise.resolve([] as ParsedStaticSegment[]),
      ]);

      const localStaticSpots: UnifiedParkingSpotRecord[] = [];
      for (const cp of localOffParks) {
        localStaticSpots.push({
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
      for (const seg of localOnSegs) {
        localStaticSpots.push({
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

      if (localStaticSpots.length > 0) {
        localStaticSpots.sort((a, b) => a.distanceMeters - b.distanceMeters);
        await sendWithNlscUnion({
          spots: localStaticSpots,
          meta: {
            city,
            filter,
            totalOffStreetWithData: localOffParks.length,
            totalOnStreetWithData: localOnSegs.length,
            onStreetAvailableInCity: localOnSegs.length > 0,
            dataSource: 'tdx',
            dataMode: 'static',
            fetchedAt: new Date().toISOString(),
          },
        });
        return;
      }

      if (!wantOffStreet) {
        res.json({
          spots: [],
          meta: {
            city,
            filter,
            totalOffStreetWithData: 0,
            totalOnStreetWithData: 0,
            onStreetAvailableInCity: false,
            dataSource: 'nlsc',
            dataMode: 'static',
            nlscSupplemented: false,
            fetchedAt: new Date().toISOString(),
          },
        });
        return;
      }

      try {
        const landmarks = await fetchCityNlscLandmarks(city);
        res.json(
          computeFusedNearestParkingPayload({
            lat,
            lng,
            wantOffStreet: true,
            officialSpots: [],
            officialMeta: {
              city,
              filter,
              totalOffStreetWithData: landmarks.length,
              totalOnStreetWithData: 0,
              onStreetAvailableInCity: false,
              dataSource: 'nlsc',
              dataMode: 'static',
              fetchedAt: new Date().toISOString(),
            },
            nlscLandmarks: landmarks,
          })
        );
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : 'NLSC 停車場地標取得失敗';
        res.status(502).json({
          error: `無法連線至國土測繪中心 NLSC 圖資服務：${message}`,
        });
        return;
      }
    }

    try {
      const token = await fetchTdxAccessToken(creds.clientId, creds.clientSecret);

      const [offStatic, offAvail, onStatic, onAvail] = await Promise.all([
        wantOffStreet ? getOffStreetCarParks(city, token) : Promise.resolve([]),
        wantOffStreet ? getOffStreetAvailability(city, token) : Promise.resolve([]),
        wantOnStreet ? getOnStreetSegments(city, token) : Promise.resolve([]),
        wantOnStreet ? getOnStreetAvailability(city, token) : Promise.resolve([]),
      ]);

      type MergedSpot = {
        id: string;
        name: string;
        type: 'offstreet' | 'onstreet';
        address: string;
        lat: number;
        lng: number;
        distanceMeters: number;
        availableSpaces: number;
        totalSpaces: number | null;
        fareDescription: string;
        serviceStatus: string;
        updatedAt: string | null;
        isStatic?: boolean;
        facilities?: ParkingFacilities;
        availableFacilities?: ParkingFacilities;
        unavailableFacilities?: ParkingFacilities;
      };

      const mergedById = new Map<string, MergedSpot>();

      if (wantOffStreet) {
        const availById = new Map<string, ParsedOffStreetAvail>();
        for (const a of offAvail) {
          availById.set(a.id, a);
        }
        for (const cp of offStatic) {
          const av = availById.get(cp.id);
          if (!av) continue;
          if (av.availableSpaces <= 0) continue;
          // In TDX, ServiceStatus 0 = 暫停營業/維護, 1 = 正常營業 (some cities omit or use 1)
          if (av.serviceStatus === 0) continue;

          const spotId = `off-${cp.id}`;
          const existing = mergedById.get(spotId);
          if (!existing || av.availableSpaces > existing.availableSpaces) {
            mergedById.set(spotId, {
              id: spotId,
              name: cp.name,
              type: 'offstreet',
              address: cp.address,
              lat: cp.lat,
              lng: cp.lng,
              distanceMeters: haversineMeters(lat, lng, cp.lat, cp.lng),
              availableSpaces: av.availableSpaces,
              totalSpaces: av.totalSpaces ?? cp.totalSpaces,
              fareDescription: cp.fareDescription,
              serviceStatus: '營業中',
              updatedAt: av.updatedAt,
              facilities: mergeFacilities(cp.facilities, av.facilities),
              availableFacilities: av.availableFacilities,
              unavailableFacilities: av.unavailableFacilities,
            });
          }
        }
      }

      if (wantOnStreet) {
        const segById = new Map<string, ParsedStaticSegment>();
        for (const seg of onStatic) {
          segById.set(seg.id, seg);
        }
        for (const av of onAvail) {
          if (av.availableSpaces <= 0) continue;
          if (av.serviceStatus === 0) continue;
          const seg = segById.get(av.id);
          const itemLat = seg?.lat ?? av.lat;
          const itemLng = seg?.lng ?? av.lng;
          if (itemLat === undefined || itemLng === undefined) continue;

          const spotId = `on-${av.id}`;
          const existing = mergedById.get(spotId);
          if (!existing || av.availableSpaces > existing.availableSpaces) {
            mergedById.set(spotId, {
              id: spotId,
              name: seg?.name ?? av.name ?? `路邊停車路段 ${av.id}`,
              type: 'onstreet',
              address: seg?.address ?? `${city} 路邊停車格`,
              lat: itemLat,
              lng: itemLng,
              distanceMeters: haversineMeters(lat, lng, itemLat, itemLng),
              availableSpaces: av.availableSpaces,
              totalSpaces: av.totalSpaces ?? seg?.totalSpaces ?? null,
              fareDescription: seg?.fareDescription ?? '依路段公告費率計費',
              serviceStatus: '即時空位',
              updatedAt: av.updatedAt,
            });
          }
        }
      }

      const usedStaticFallback = mergedById.size === 0 && (offStatic.length > 0 || onStatic.length > 0);
      if (usedStaticFallback) {
        if (wantOffStreet) {
          for (const cp of offStatic) {
            const spotId = `tdx-static-off-${cp.id}`;
            if (!mergedById.has(spotId)) {
              mergedById.set(spotId, {
                id: spotId,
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
          }
        }
        if (wantOnStreet) {
          for (const seg of onStatic) {
            const spotId = `tdx-static-on-${seg.id}`;
            if (!mergedById.has(spotId)) {
              mergedById.set(spotId, {
                id: spotId,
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
          }
        }
      }

      const merged = Array.from(mergedById.values());
      merged.sort((a, b) => a.distanceMeters - b.distanceMeters);

      await sendWithNlscUnion({
        spots: merged,
        preferRealtimeOverStatic: !usedStaticFallback,
        meta: {
          city,
          filter,
          totalOffStreetWithData: usedStaticFallback ? offStatic.length : offAvail.length,
          totalOnStreetWithData: usedStaticFallback ? onStatic.length : onAvail.length,
          onStreetAvailableInCity: usedStaticFallback ? onStatic.length > 0 : onAvail.length > 0,
          dataSource: 'tdx',
          dataMode: usedStaticFallback ? 'static' : 'realtime',
          fetchedAt: new Date().toISOString(),
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'TDX 資料取得失敗';
      const status = (err as { status?: number })?.status;
      if (status === 401 || status === 403) {
        tokenCache = null;
      }

      const [localOffParks, localOnSegs] = await Promise.all([
        wantOffStreet ? getOffStreetCarParks(city, null) : Promise.resolve([] as ParsedStaticCarPark[]),
        wantOnStreet ? getOnStreetSegments(city, null) : Promise.resolve([] as ParsedStaticSegment[]),
      ]);
      if (localOffParks.length > 0 || localOnSegs.length > 0) {
        const localSpots: UnifiedParkingSpotRecord[] = [
          ...localOffParks.map((cp) => ({
            id: `tdx-static-off-${cp.id}`,
            name: cp.name,
            type: 'offstreet' as const,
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
          })),
          ...localOnSegs.map((seg) => ({
            id: `tdx-static-on-${seg.id}`,
            name: seg.name,
            type: 'onstreet' as const,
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
          })),
        ];
        localSpots.sort((a, b) => a.distanceMeters - b.distanceMeters);
        await sendWithNlscUnion({
          spots: localSpots,
          meta: {
            city,
            filter,
            totalOffStreetWithData: localOffParks.length,
            totalOnStreetWithData: localOnSegs.length,
            onStreetAvailableInCity: localOnSegs.length > 0,
            dataSource: 'tdx',
            dataMode: 'static',
            fetchedAt: new Date().toISOString(),
          },
        });
        return;
      }

      await sendNlscFallbackOnOfficialError(err, `無法連線至 TDX 服務：${message}`, {
        skipTdxFallback: true,
      });
    }
  });

  app.get('/api/parking/onstreet-stalls', async (req, res) => {
    const city = typeof req.query.city === 'string' ? req.query.city.trim() : 'Taipei';
    const minLat = Number(req.query.minLat);
    const maxLat = Number(req.query.maxLat);
    const minLng = Number(req.query.minLng);
    const maxLng = Number(req.query.maxLng);
    const forceRefresh = req.query.refresh === '1';

    if (!ALLOWED_CITIES.has(city)) {
      res.status(400).json({ error: 'Unsupported Taiwan city code.' });
      return;
    }
    if (
      !Number.isFinite(minLat) ||
      !Number.isFinite(maxLat) ||
      !Number.isFinite(minLng) ||
      !Number.isFinite(maxLng) ||
      minLat >= maxLat ||
      minLng >= maxLng ||
      maxLat - minLat > 0.1 ||
      maxLng - minLng > 0.1
    ) {
      res.status(400).json({ error: 'Viewport bounds invalid or too wide; zoom in closer.' });
      return;
    }

    const skipMunicipalPortalForTdx = Boolean(getActiveCredentials() && isPortalInCooldown(city));

    if (city === 'Taipei' && !skipMunicipalPortalForTdx) {
      try {
        const centerLat = (minLat + maxLat) / 2;
        const centerLng = (minLng + maxLng) / 2;
        const rows = await fetchTaipeiParks(centerLng, centerLat, 5).catch(
          () => [] as TaipeiRawPark[]
        );

        const candidates: Array<{
          dist: number;
          item: TaipeiRawPark;
          lat: number;
          lng: number;
        }> = [];

        for (const item of rows) {
          if (String(item.remark ?? '').trim() === '設備調整中') {
            continue;
          }
          const itemLat = Number(item.lat);
          const itemLng = Number(item.lon);
          if (
            !Number.isFinite(itemLat) ||
            !Number.isFinite(itemLng) ||
            itemLat < minLat ||
            itemLat > maxLat ||
            itemLng < minLng ||
            itemLng > maxLng
          ) {
            continue;
          }
          candidates.push({
            dist: haversineMeters(centerLat, centerLng, itemLat, itemLng),
            item,
            lat: itemLat,
            lng: itemLng,
          });
        }

        candidates.sort((a, b) => a.dist - b.dist);

        const visibleStalls: Array<{
          id: string;
          stallCode: string;
          segmentId: string;
          segmentName: string;
          lat: number;
          lng: number;
          status: 'available' | 'occupied' | 'unknown';
          statusLabel: string;
          fareDescription: string;
          updatedAt: string | null;
        }> = [];

        const seenIds = new Set<string>();
        for (let idx = 0; idx < candidates.length && visibleStalls.length < 250; idx += 1) {
          const { item, lat: itemLat, lng: itemLng } = candidates[idx];
          const streetName = String(item.parkName ?? '').trim() || '台北市路邊停車格';
          const stallCode = String(item.parkId ?? '').trim() || String(idx + 1);
          let uniqueId = `${streetName}-${stallCode}`;
          if (seenIds.has(uniqueId)) {
            uniqueId = `${streetName}-${stallCode}-${idx}`;
          }
          seenIds.add(uniqueId);

          const remark = String(item.remark ?? '').trim();
          let status: 'available' | 'occupied' | 'unknown' = 'unknown';
          let statusLabel = remark ? `${remark}（北市好停車）` : '靜態車格（北市好停車）';
          if (remark === '目前空格') {
            status = 'available';
            statusLabel = '動態空位（北市好停車）';
          } else if (remark === '目前有車停放') {
            status = 'occupied';
            statusLabel = '動態已佔用（北市好停車）';
          }

          const payex = String(item.payex ?? '').trim();
          const servicetime = String(item.servicetime ?? '').trim();
          const fareDescription = payex
            ? servicetime
              ? `${payex} (${servicetime})`
              : payex
            : '依路段公告費率計費';

          visibleStalls.push({
            id: uniqueId,
            stallCode,
            segmentId: streetName,
            segmentName: streetName,
            lat: itemLat,
            lng: itemLng,
            status,
            statusLabel,
            fareDescription,
            updatedAt: item.deviceUpdateTime ?? item.udt ?? item.updateTime ?? null,
          });
        }

        if (visibleStalls.length === 0) {
          const creds = getActiveCredentials();
          if (creds) {
            try {
              const token = await fetchTdxAccessToken(creds.clientId, creds.clientSecret);
              const [onStatic, onAvail, onStaticSpots] = await Promise.all([
                getOnStreetSegments(city, token),
                getOnStreetAvailability(city, token),
                getOnStreetSpots(city, token),
              ]);
              const spotStatusMap = await getOnStreetSpotAvailabilityMap(city, token, onAvail);
              const segById = new Map<string, ParsedStaticSegment>();
              for (const seg of onStatic) segById.set(seg.id, seg);
              const availBySegId = new Map<string, ParsedOnStreetAvail>();
              for (const av of onAvail) {
                const prev = availBySegId.get(av.id);
                if (!prev || av.availableSpaces > prev.availableSpaces) availBySegId.set(av.id, av);
              }
              const tdxCandidates: Array<{ dist: number; spot: ParsedStaticSpot }> = [];
              for (const spot of onStaticSpots) {
                if (
                  spot.lat < minLat ||
                  spot.lat > maxLat ||
                  spot.lng < minLng ||
                  spot.lng > maxLng
                ) {
                  continue;
                }
                tdxCandidates.push({
                  dist: haversineMeters(centerLat, centerLng, spot.lat, spot.lng),
                  spot,
                });
              }
              tdxCandidates.sort((a, b) => a.dist - b.dist);
              for (const { spot } of tdxCandidates) {
                if (visibleStalls.length >= 250) break;
                const uniqueId = `tdx-${spot.id}`;
                if (seenIds.has(uniqueId)) continue;
                seenIds.add(uniqueId);
                const seg = segById.get(spot.segmentId);
                const avSeg = availBySegId.get(spot.segmentId);
                const spotStatusInfo = spotStatusMap.get(spot.id);
                const rawStatus = spotStatusInfo?.status;
                let status: 'available' | 'occupied' | 'unknown' = 'unknown';
                let statusLabel = '靜態車格（TDX 台北市）';
                if (rawStatus === 2) {
                  status = 'available';
                  statusLabel = '動態空位（TDX 台北市）';
                } else if (rawStatus === 1 || rawStatus === 3) {
                  status = 'occupied';
                  statusLabel = '動態已佔用（TDX 台北市）';
                }
                visibleStalls.push({
                  id: uniqueId,
                  stallCode: spot.id,
                  segmentId: spot.segmentId || seg?.name || '台北市路邊停車格',
                  segmentName: seg?.name ?? `路邊停車格 ${spot.id}`,
                  lat: spot.lat,
                  lng: spot.lng,
                  status,
                  statusLabel,
                  fareDescription: seg?.fareDescription ?? '依路段公告費率計費',
                  updatedAt: spotStatusInfo?.updatedAt ?? avSeg?.updatedAt ?? null,
                });
              }
            } catch {
              // Keep segment data from itaipeiparking if TDX is unavailable
            }
          }
        }

        res.json({
          segments: [],
          stalls: visibleStalls,
          meta: {
            city,
            hasSpotCoordinates: visibleStalls.length > 0,
            dataSource: 'itaipeiparking',
            isStatic: visibleStalls.length === 0,
            fetchedAt: new Date().toISOString(),
          },
        });
        return;
      } catch (err) {
        markPortalCooldownIfBlocked(city, err);
        if (!getActiveCredentials() || !isNetworkOrTimeoutError(err)) {
          const message = err instanceof Error ? err.message : '北市好停車車格資料取得失敗';
          res.status(502).json({ error: message });
          return;
        }
      }
    }

    if (city === 'NewTaipei' && !skipMunicipalPortalForTdx) {
      try {
        const centerLat = (minLat + maxLat) / 2;
        const centerLng = (minLng + maxLng) / 2;
        const viewportRadius = Math.min(
          2500,
          Math.max(400, Math.ceil(haversineMeters(minLat, minLng, maxLat, maxLng) * 0.6))
        );

        let atisStalls: ParsedNtpcAtisStall[] = [];
        try {
          atisStalls = await fetchNtpcAtisSectionStalls(centerLat, centerLng, viewportRadius);
        } catch {
          atisStalls = [];
        }

        const visibleStalls: Array<{
          id: string;
          stallCode: string;
          segmentId: string;
          segmentName: string;
          lat: number;
          lng: number;
          polygon?: Array<{ lat: number; lng: number }>;
          status: 'available' | 'occupied' | 'unknown';
          statusLabel: string;
          fareDescription: string;
          updatedAt: string | null;
        }> = [];

        if (atisStalls.length > 0) {
          const candidates = atisStalls
            .filter(
              (stall) =>
                stall.lat >= minLat &&
                stall.lat <= maxLat &&
                stall.lng >= minLng &&
                stall.lng <= maxLng
            )
            .map((stall) => ({
              dist: haversineMeters(centerLat, centerLng, stall.lat, stall.lng),
              stall,
            }))
            .sort((a, b) => a.dist - b.dist);

          const seenIds = new Set<string>();
          for (let idx = 0; idx < candidates.length && visibleStalls.length < 250; idx += 1) {
            const { stall } = candidates[idx];
            const uniqueId = `ntpc-atis-${stall.id}`;
            if (seenIds.has(uniqueId)) continue;
            seenIds.add(uniqueId);

            const statusLabel =
              stall.status === 'available'
                ? '動態空位（新北市 ATIS）'
                : stall.status === 'occupied'
                  ? '動態已佔用（新北市 ATIS）'
                  : '非收費時段/感測異常（新北市 ATIS）';

            visibleStalls.push({
              id: uniqueId,
              stallCode: stall.psId,
              segmentId: stall.section,
              segmentName: stall.section,
              lat: stall.lat,
              lng: stall.lng,
              polygon: stall.polygon,
              status: stall.status,
              statusLabel,
              fareDescription: stall.note || '依新北市路邊停車公告費率計費',
              updatedAt: stall.updatedAt,
            });
          }
        } else {
          const ntpcSnapshot = await fetchNtpcOnStreetStalls();
          const allStalls = ntpcSnapshot.stalls;
          const candidates: Array<{ dist: number; stall: ParsedNtpcStall }> = [];
          for (const stall of allStalls) {
            if (stall.name === '機車停車位' || stall.parkingstatus === '5') {
              continue;
            }
            if (
              stall.lat < minLat ||
              stall.lat > maxLat ||
              stall.lng < minLng ||
              stall.lng > maxLng
            ) {
              continue;
            }
            candidates.push({
              dist: haversineMeters(centerLat, centerLng, stall.lat, stall.lng),
              stall,
            });
          }
          candidates.sort((a, b) => a.dist - b.dist);
          const seenIds = new Set<string>();
          for (let idx = 0; idx < candidates.length && visibleStalls.length < 250; idx += 1) {
            const { stall } = candidates[idx];
            const uniqueId = `ntpc-${stall.id}`;
            if (seenIds.has(uniqueId)) continue;
            seenIds.add(uniqueId);

            let status: 'available' | 'occupied' | 'unknown' = 'unknown';
            let statusLabel = '非收費時段/靜態（新北市交通局）';
            if (stall.parkingstatus === '2') {
              status = 'available';
              statusLabel = '動態空位（新北市交通局）';
            } else if (stall.parkingstatus === '1') {
              status = 'occupied';
              statusLabel = '動態已佔用（新北市交通局）';
            }

            const displayRoad =
              stall.name && stall.name !== '汽車停車位'
                ? `${stall.roadname}（${stall.name}）`
                : stall.roadname;

            visibleStalls.push({
              id: uniqueId,
              stallCode: stall.cellid,
              segmentId: stall.roadKey,
              segmentName: displayRoad,
              lat: stall.lat,
              lng: stall.lng,
              status,
              statusLabel,
              fareDescription: stall.fareDescription,
              updatedAt: ntpcSnapshot.fetchedAt,
            });
          }
        }

        res.json({
          segments: [],
          stalls: visibleStalls,
          meta: {
            city,
            hasSpotCoordinates: true,
            dataSource: 'ntpc',
            fetchedAt: new Date().toISOString(),
          },
        });
        return;
      } catch (err) {
        markPortalCooldownIfBlocked(city, err);
        if (!getActiveCredentials() || !isNetworkOrTimeoutError(err)) {
          const message = err instanceof Error ? err.message : '新北市路邊停車資料取得失敗';
          res.status(502).json({ error: message });
          return;
        }
      }
    }

    if (city === 'ChanghuaCounty' && !skipMunicipalPortalForTdx) {
      try {
        const centerLat = (minLat + maxLat) / 2;
        const centerLng = (minLng + maxLng) / 2;
        const [smartStalls, allRoads] = await Promise.all([
          fetchChanghuaSmartFacilities(),
          fetchChanghuaRoads().catch(() => [] as ParsedChRoadSegment[]),
        ]);

        const visibleSegments: Array<{
          id: string;
          name: string;
          paths: Array<Array<{ lat: number; lng: number }>>;
          availableSpaces: number | null;
          totalSpaces: number | null;
          fareDescription: string;
        }> = [];

        for (const seg of allRoads) {
          const inBox = seg.paths.some((line) =>
            line.some(
              (pt) => pt.lat >= minLat && pt.lat <= maxLat && pt.lng >= minLng && pt.lng <= maxLng
            )
          );
          if (!inBox) continue;
          visibleSegments.push(seg);
          if (visibleSegments.length >= 80) break;
        }

        const candidates: Array<{ dist: number; stall: ParsedChSmartStall }> = [];
        for (const stall of smartStalls) {
          if (
            stall.lat < minLat ||
            stall.lat > maxLat ||
            stall.lng < minLng ||
            stall.lng > maxLng
          ) {
            continue;
          }
          candidates.push({
            dist: haversineMeters(centerLat, centerLng, stall.lat, stall.lng),
            stall,
          });
        }
        candidates.sort((a, b) => a.dist - b.dist);

        const visibleStalls: Array<{
          id: string;
          stallCode: string;
          segmentId: string;
          segmentName: string;
          lat: number;
          lng: number;
          status: 'available' | 'occupied' | 'unknown';
          statusLabel: string;
          fareDescription: string;
          updatedAt: string | null;
        }> = [];

        const seenIds = new Set<string>();
        for (let idx = 0; idx < candidates.length && visibleStalls.length < 250; idx += 1) {
          const { stall } = candidates[idx];
          const uniqueId = `ch-${stall.id}`;
          if (seenIds.has(uniqueId)) continue;
          seenIds.add(uniqueId);

          const displayRoad =
            stall.spaceTypeCode !== '1'
              ? `${stall.roadName}（${stall.spaceTypeLabel}）`
              : stall.roadName;

          visibleStalls.push({
            id: uniqueId,
            stallCode: stall.stallCode,
            segmentId: stall.roadName,
            segmentName: displayRoad,
            lat: stall.lat,
            lng: stall.lng,
            status: stall.status,
            statusLabel: stall.statusLabel,
            fareDescription: stall.fareDescription,
            updatedAt: stall.updatedAt,
          });
        }

        res.json({
          segments: visibleSegments,
          stalls: visibleStalls,
          meta: {
            city,
            hasSpotCoordinates: true,
            dataSource: 'changhua',
            fetchedAt: new Date().toISOString(),
          },
        });
        return;
      } catch (err) {
        markPortalCooldownIfBlocked(city, err);
        if (!getActiveCredentials() || !isNetworkOrTimeoutError(err)) {
          const message = err instanceof Error ? err.message : '彰化縣路邊車格資料取得失敗';
          res.status(502).json({ error: message });
          return;
        }
      }
    }

    if (city === 'Tainan' && !skipMunicipalPortalForTdx) {
      try {
        const centerLat = (minLat + maxLat) / 2;
        const centerLng = (minLng + maxLng) / 2;
        const [allSpaces, allRoads] = await Promise.all([
          fetchTainanSpaces(),
          fetchTainanRoads().catch(() => [] as ParsedTainanRoad[]),
        ]);

        const visibleSegments: Array<{
          id: string;
          name: string;
          paths: Array<Array<{ lat: number; lng: number }>>;
          availableSpaces: number | null;
          totalSpaces: number | null;
          fareDescription: string;
        }> = [];

        const seenRoadIds = new Set<string>();
        for (const road of allRoads) {
          if (seenRoadIds.has(road.roadId)) continue;
          const inBox =
            (road.lat >= minLat && road.lat <= maxLat && road.lng >= minLng && road.lng <= maxLng) ||
            road.paths.some((ring) =>
              ring.some(
                (pt) => pt.lat >= minLat && pt.lat <= maxLat && pt.lng >= minLng && pt.lng <= maxLng
              )
            );
          if (!inBox) continue;
          seenRoadIds.add(road.roadId);
          visibleSegments.push({
            id: road.roadId,
            name: road.roadName,
            paths: road.paths,
            availableSpaces: road.availableSpaces,
            totalSpaces: road.totalSpaces,
            fareDescription: '依台南市路邊停車公告費率計費',
          });
          if (visibleSegments.length >= 80) break;
        }

        const candidates: Array<{ dist: number; space: ParsedTainanSpace }> = [];
        for (const space of allSpaces) {
          if (
            space.lat < minLat ||
            space.lat > maxLat ||
            space.lng < minLng ||
            space.lng > maxLng
          ) {
            continue;
          }
          candidates.push({
            dist: haversineMeters(centerLat, centerLng, space.lat, space.lng),
            space,
          });
        }
        candidates.sort((a, b) => a.dist - b.dist);

        const visibleStalls: Array<{
          id: string;
          stallCode: string;
          segmentId: string;
          segmentName: string;
          lat: number;
          lng: number;
          status: 'available' | 'occupied' | 'unknown';
          statusLabel: string;
          fareDescription: string;
          updatedAt: string | null;
        }> = [];

        const seenIds = new Set<string>();
        for (let idx = 0; idx < candidates.length && visibleStalls.length < 250; idx += 1) {
          const { space } = candidates[idx];
          const uniqueId = `tn-${space.id}`;
          if (seenIds.has(uniqueId)) continue;
          seenIds.add(uniqueId);

          const status: 'available' | 'occupied' = space.parked === 0 ? 'available' : 'occupied';
          const statusLabel =
            status === 'available' ? '動態空位（台南停車地圖）' : '動態已佔用（台南停車地圖）';

          visibleStalls.push({
            id: uniqueId,
            stallCode: space.id,
            segmentId: space.roadId,
            segmentName: space.roadName,
            lat: space.lat,
            lng: space.lng,
            status,
            statusLabel,
            fareDescription: space.sectionName
              ? `${space.sectionName} · 依台南市路邊公告費率計費`
              : '依台南市路邊停車公告費率計費',
            updatedAt: space.updatedAt,
          });
        }

        res.json({
          segments: visibleSegments,
          stalls: visibleStalls,
          meta: {
            city,
            hasSpotCoordinates: true,
            dataSource: 'tainan',
            fetchedAt: new Date().toISOString(),
          },
        });
        return;
      } catch (err) {
        markPortalCooldownIfBlocked(city, err);
        if (!getActiveCredentials() || !isNetworkOrTimeoutError(err)) {
          const message = err instanceof Error ? err.message : '台南市路邊車格資料取得失敗';
          res.status(502).json({ error: message });
          return;
        }
      }
    }

    if (city === 'Kaohsiung' && !skipMunicipalPortalForTdx) {
      try {
        const centerLat = (minLat + maxLat) / 2;
        const centerLng = (minLng + maxLng) / 2;
        const smartStalls = await fetchKaohsiungSmartFacilities(forceRefresh);

        const candidates: Array<{ dist: number; stall: ParsedKhSmartStall }> = [];
        for (const stall of smartStalls) {
          if (stall.spaceType === '計程車格' || stall.spaceType === '大型車格') {
            continue;
          }
          if (
            stall.lat < minLat ||
            stall.lat > maxLat ||
            stall.lng < minLng ||
            stall.lng > maxLng
          ) {
            continue;
          }
          candidates.push({
            dist: haversineMeters(centerLat, centerLng, stall.lat, stall.lng),
            stall,
          });
        }
        candidates.sort((a, b) => a.dist - b.dist);

        const visibleStalls: Array<{
          id: string;
          stallCode: string;
          segmentId: string;
          segmentName: string;
          lat: number;
          lng: number;
          status: 'available' | 'occupied' | 'unknown';
          statusLabel: string;
          fareDescription: string;
          updatedAt: string | null;
        }> = [];

        const seenIds = new Set<string>();
        for (let idx = 0; idx < candidates.length && visibleStalls.length < 250; idx += 1) {
          const { stall } = candidates[idx];
          const uniqueId = `kh-${stall.id}`;
          if (seenIds.has(uniqueId)) continue;
          seenIds.add(uniqueId);

          let status: 'available' | 'occupied' | 'unknown' = 'unknown';
          let statusLabel = '暫無資料/靜態（高雄市公有停車場網）';
          if (stall.upflag === 2) {
            status = 'available';
            statusLabel = '動態空位（高雄市公有停車場網）';
          } else if (stall.upflag === 1) {
            status = 'occupied';
            statusLabel = '動態已佔用（高雄市公有停車場網）';
          }

          const displayRoad =
            stall.spaceType && stall.spaceType !== '一般汽車格'
              ? `${stall.roadName}（${stall.spaceType}）`
              : stall.roadName;

          visibleStalls.push({
            id: uniqueId,
            stallCode: stall.stallCode,
            segmentId: stall.roadKey,
            segmentName: displayRoad,
            lat: stall.lat,
            lng: stall.lng,
            status,
            statusLabel,
            fareDescription: stall.payTp,
            updatedAt: stall.updatedAt,
          });
        }

        res.json({
          segments: [],
          stalls: visibleStalls,
          meta: {
            city,
            hasSpotCoordinates: true,
            dataSource: 'kaohsiung',
            fetchedAt: new Date().toISOString(),
          },
        });
        return;
      } catch (err) {
        markPortalCooldownIfBlocked(city, err);
        if (!getActiveCredentials() || !isNetworkOrTimeoutError(err)) {
          const message = err instanceof Error ? err.message : '高雄市路邊車格資料取得失敗';
          res.status(502).json({ error: message });
          return;
        }
      }
    }

    if (city === 'Taichung' && !skipMunicipalPortalForTdx) {
      try {
        const centerLat = (minLat + maxLat) / 2;
        const centerLng = (minLng + maxLng) / 2;
        const viewportRadius = Math.min(
          2500,
          Math.max(400, Math.ceil(haversineMeters(minLat, minLng, maxLat, maxLng) * 0.6))
        );

        const [atisRes, legacyRes] = await Promise.allSettled([
          fetchTaichungAtisSectionStalls(centerLat, centerLng, viewportRadius),
          fetchTaichungOnStreetStalls(),
        ]);

        const atisStalls = atisRes.status === 'fulfilled' ? atisRes.value : [];
        const legacyStalls = legacyRes.status === 'fulfilled' ? legacyRes.value : [];

        const typeSuffixMap: Record<string, string> = {
          '1': '身障車格',
          '2': '卸貨車格',
          '4': '親子車格',
        };

        const visibleStalls: Array<{
          id: string;
          stallCode: string;
          segmentId: string;
          segmentName: string;
          lat: number;
          lng: number;
          status: 'available' | 'occupied' | 'unknown';
          statusLabel: string;
          fareDescription: string;
          updatedAt: string | null;
        }> = [];

        if (atisStalls.length > 0) {
          const psTypeByKey = new Map<string, string>();
          for (const st of legacyStalls) {
            psTypeByKey.set(`${st.sectionId}:${st.psId}`, st.psType);
          }

          const candidates = atisStalls
            .filter(
              (stall) =>
                stall.lat >= minLat &&
                stall.lat <= maxLat &&
                stall.lng >= minLng &&
                stall.lng <= maxLng
            )
            .map((stall) => ({
              dist: haversineMeters(centerLat, centerLng, stall.lat, stall.lng),
              stall,
            }))
            .sort((a, b) => a.dist - b.dist);

          const seenIds = new Set<string>();
          for (const { stall } of candidates.slice(0, 250)) {
            const uniqueId = `tc-${stall.sectionId}-${stall.psId}`;
            if (seenIds.has(uniqueId)) continue;
            seenIds.add(uniqueId);

            const psType = psTypeByKey.get(`${stall.sectionId}:${stall.psId}`) ?? '0';
            const typeSuffix = typeSuffixMap[psType];
            const displayRoad = typeSuffix ? `${stall.section}（${typeSuffix}）` : stall.section;
            const status: 'available' | 'occupied' =
              stall.status === 'available' ? 'available' : 'occupied';
            const statusLabel =
              status === 'available' ? '動態空位（臺中交通網）' : '動態已佔用（臺中交通網）';

            visibleStalls.push({
              id: uniqueId,
              stallCode: stall.psId,
              segmentId: stall.section,
              segmentName: displayRoad,
              lat: stall.lat,
              lng: stall.lng,
              status,
              statusLabel,
              fareDescription: stall.note || '依台中市路邊停車公告費率計費',
              updatedAt: stall.updatedAt,
            });
          }
        } else {
          const candidates: Array<{ dist: number; stall: ParsedTaichungStreetStall }> = [];
          for (const stall of legacyStalls) {
            if (
              stall.lat < minLat ||
              stall.lat > maxLat ||
              stall.lng < minLng ||
              stall.lng > maxLng
            ) {
              continue;
            }
            candidates.push({
              dist: haversineMeters(centerLat, centerLng, stall.lat, stall.lng),
              stall,
            });
          }
          candidates.sort((a, b) => a.dist - b.dist);

          const selectedCandidates = candidates.slice(0, 250);
          const sectionPairs: Array<{ sectionId: string; psId: string }> = [];
          const seenSections = new Set<string>();
          for (const { stall } of selectedCandidates) {
            if (seenSections.has(stall.sectionId)) continue;
            seenSections.add(stall.sectionId);
            sectionPairs.push({ sectionId: stall.sectionId, psId: stall.psId });
          }

          const sectionDetails = await fetchTaichungSectionDetails(sectionPairs);

          const seenIds = new Set<string>();
          for (const { stall } of selectedCandidates) {
            const uniqueId = `tc-${stall.sectionId}-${stall.psId}`;
            if (seenIds.has(uniqueId)) continue;
            seenIds.add(uniqueId);

            const detail = sectionDetails.get(stall.sectionId);
            const roadName = detail?.roadName ?? `路段 ${stall.sectionId}`;
            const typeSuffix = typeSuffixMap[stall.psType];
            const displayRoad = typeSuffix ? `${roadName}（${typeSuffix}）` : roadName;
            const status: 'available' | 'occupied' =
              stall.status === 0 ? 'available' : 'occupied';
            const statusLabel =
              status === 'available' ? '動態空位（臺中交通網）' : '動態已佔用（臺中交通網）';

            visibleStalls.push({
              id: uniqueId,
              stallCode: stall.psId,
              segmentId: roadName,
              segmentName: displayRoad,
              lat: stall.lat,
              lng: stall.lng,
              status,
              statusLabel,
              fareDescription: detail?.fareDescription ?? '依台中市路邊停車公告費率計費',
              updatedAt: detail?.updatedAt ?? null,
            });
          }
        }

        res.json({
          segments: [],
          stalls: visibleStalls,
          meta: {
            city,
            hasSpotCoordinates: true,
            dataSource: 'taichung',
            fetchedAt: new Date().toISOString(),
          },
        });
        return;
      } catch (err) {
        markPortalCooldownIfBlocked(city, err);
        if (!getActiveCredentials() || !isNetworkOrTimeoutError(err)) {
          const message = err instanceof Error ? err.message : '台中市路邊車格資料取得失敗';
          res.status(502).json({ error: message });
          return;
        }
      }
    }

    if (city === 'Taoyuan' && !skipMunicipalPortalForTdx) {
      try {
        const centerLat = (minLat + maxLat) / 2;
        const centerLng = (minLng + maxLng) / 2;
        const roads = await fetchTaoyuanOnStreetRoads();

        const candidates: Array<{ dist: number; stall: ParsedTaoyuanStall }> = [];
        for (const road of roads) {
          for (const stall of road.stalls) {
            if (
              stall.lat < minLat ||
              stall.lat > maxLat ||
              stall.lng < minLng ||
              stall.lng > maxLng
            ) {
              continue;
            }
            candidates.push({
              dist: haversineMeters(centerLat, centerLng, stall.lat, stall.lng),
              stall,
            });
          }
        }
        candidates.sort((a, b) => a.dist - b.dist);

        const gdTypeSuffixMap: Record<string, string> = {
          '02': '身障車格',
          '03': '卸貨車格',
          '04': '限時車格',
          '05': '孕婦優先車格',
          '07': '智慧停車柱',
        };

        const visibleStalls: Array<{
          id: string;
          stallCode: string;
          segmentId: string;
          segmentName: string;
          lat: number;
          lng: number;
          status: 'available' | 'occupied' | 'unknown';
          statusLabel: string;
          fareDescription: string;
          updatedAt: string | null;
        }> = [];

        const seenIds = new Set<string>();
        for (const { stall } of candidates.slice(0, 250)) {
          const uniqueId = `ty-${stall.id}`;
          if (seenIds.has(uniqueId)) continue;
          seenIds.add(uniqueId);

          const typeSuffix = gdTypeSuffixMap[stall.gdType];
          const displayRoad = typeSuffix
            ? `${stall.roadDisplayName}（${typeSuffix}）`
            : stall.roadDisplayName;
          const statusLabel =
            stall.status === 'available'
              ? '動態空位（桃園市交通資訊網）'
              : stall.status === 'occupied'
                ? '動態已佔用（桃園市交通資訊網）'
                : '無即時感測/靜態（桃園市交通資訊網）';

          visibleStalls.push({
            id: uniqueId,
            stallCode: stall.gdId,
            segmentId: stall.rdId,
            segmentName: displayRoad,
            lat: stall.lat,
            lng: stall.lng,
            status: stall.status,
            statusLabel,
            fareDescription: stall.fareDescription,
            updatedAt: stall.updatedAt,
          });
        }

        res.json({
          segments: [],
          stalls: visibleStalls,
          meta: {
            city,
            hasSpotCoordinates: true,
            dataSource: 'taoyuan',
            fetchedAt: new Date().toISOString(),
          },
        });
        return;
      } catch (err) {
        markPortalCooldownIfBlocked(city, err);
        if (!getActiveCredentials() || !isNetworkOrTimeoutError(err)) {
          const message = err instanceof Error ? err.message : '桃園市路邊車格資料取得失敗';
          res.status(502).json({ error: message });
          return;
        }
      }
    }

    if (city === 'Hsinchu' && !skipMunicipalPortalForTdx) {
      try {
        const centerLat = (minLat + maxLat) / 2;
        const centerLng = (minLng + maxLng) / 2;
        const snapshot = await fetchHsinchuPassParking(centerLat, centerLng);

        const candidates: Array<{ dist: number; stall: ParsedHsinchuOnStreetStall }> = [];
        for (const stall of snapshot.onStreetStalls) {
          if (
            stall.lat < minLat ||
            stall.lat > maxLat ||
            stall.lng < minLng ||
            stall.lng > maxLng
          ) {
            continue;
          }
          candidates.push({
            dist: haversineMeters(centerLat, centerLng, stall.lat, stall.lng),
            stall,
          });
        }
        candidates.sort((a, b) => a.dist - b.dist);

        const seenIds = new Set<string>();
        const visibleStalls = [];
        for (const { stall } of candidates.slice(0, 250)) {
          const uniqueId = `hc-${stall.id}`;
          if (seenIds.has(uniqueId)) continue;
          seenIds.add(uniqueId);
          visibleStalls.push({
            id: uniqueId,
            stallCode: stall.stallCode,
            segmentId: stall.segmentName,
            segmentName: stall.displayRoad,
            lat: stall.lat,
            lng: stall.lng,
            status: stall.status,
            statusLabel: stall.statusLabel,
            fareDescription: stall.fareDescription,
            updatedAt: stall.updatedAt,
          });
        }

        res.json({
          segments: [],
          stalls: visibleStalls,
          meta: {
            city,
            hasSpotCoordinates: true,
            dataSource: 'hsinchupass',
            fetchedAt: new Date().toISOString(),
          },
        });
        return;
      } catch (err) {
        markPortalCooldownIfBlocked(city, err);
        if (!getActiveCredentials() || !isNetworkOrTimeoutError(err)) {
          const message = err instanceof Error ? err.message : '新竹市路邊車格資料取得失敗';
          res.status(502).json({ error: message });
          return;
        }
      }
    }

    if (city === 'YilanCounty' && !skipMunicipalPortalForTdx) {
      try {
        const stalls = await fetchYilanOnStreetStalls();
        const centerLat = (minLat + maxLat) / 2;
        const centerLng = (minLng + maxLng) / 2;

        const candidates: Array<{ dist: number; stall: YilanOnStreetStall }> = [];
        for (const stall of stalls) {
          if (
            stall.lat < minLat ||
            stall.lat > maxLat ||
            stall.lng < minLng ||
            stall.lng > maxLng
          ) {
            continue;
          }
          candidates.push({
            dist: haversineMeters(centerLat, centerLng, stall.lat, stall.lng),
            stall,
          });
        }
        candidates.sort((a, b) => a.dist - b.dist);

        const seenIds = new Set<string>();
        const visibleStalls = [];
        for (const { stall } of candidates.slice(0, 250)) {
          const uniqueId = `yilan-${stall.id}`;
          if (seenIds.has(uniqueId)) continue;
          seenIds.add(uniqueId);
          visibleStalls.push({
            id: uniqueId,
            stallCode: stall.stallCode || undefined,
            segmentId: stall.displayRoad,
            segmentName: stall.displayRoad,
            lat: stall.lat,
            lng: stall.lng,
            status: 'unknown' as const,
            statusLabel: '路邊停車格(依現場為主)',
            fareDescription: '依宜蘭縣路邊停車現場公告費率計費',
            updatedAt: stall.updatedAt,
          });
        }

        res.json({
          segments: [],
          stalls: visibleStalls,
          meta: {
            city,
            hasSpotCoordinates: true,
            dataSource: 'yilan',
            isStatic: true,
            fetchedAt: new Date().toISOString(),
          },
        });
        return;
      } catch (err) {
        markPortalCooldownIfBlocked(city, err);
        if (!getActiveCredentials() || !isNetworkOrTimeoutError(err)) {
          const message = err instanceof Error ? err.message : '宜蘭縣路邊車格資料取得失敗';
          res.status(502).json({ error: message });
          return;
        }
      }
    }

    if (
      city === 'Keelung' ||
      city === 'Chiayi' ||
      city === 'ChiayiCounty' ||
      city === 'LienchiangCounty' ||
      city === 'HsinchuCounty' ||
      city === 'MiaoliCounty' ||
      city === 'YunlinCounty' ||
      city === 'TaitungCounty'
    ) {
      const dataSource =
        city === 'Keelung'
          ? 'keelung'
          : city === 'Chiayi'
            ? 'chiayi'
            : city === 'ChiayiCounty'
              ? 'nlsc'
              : city === 'LienchiangCounty'
                ? 'matsu'
                : city === 'HsinchuCounty'
                  ? 'hcpark'
                  : city === 'MiaoliCounty'
                    ? 'miaoli'
                    : city === 'YunlinCounty'
                      ? 'yunlin'
                      : city === 'TaitungCounty'
                        ? 'taitung'
                        : 'static';
      res.json({
        segments: [],
        stalls: [],
        meta: {
          city,
          hasSpotCoordinates: false,
          dataSource,
          isStatic:
            city === 'HsinchuCounty' ||
            city === 'MiaoliCounty' ||
            city === 'YunlinCounty' ||
            city === 'ChiayiCounty',
          fetchedAt: new Date().toISOString(),
        },
      });
      return;
    }

    if (city === 'NantouCounty' && !skipMunicipalPortalForTdx) {
      try {
        const centerLat = (minLat + maxLat) / 2;
        const centerLng = (minLng + maxLng) / 2;
        const [staticData, smartStalls] = await Promise.all([
          fetchNantouStaticData(),
          fetchNantouSmartStalls().catch(() => [] as NantouSmartStall[]),
        ]);

        const visibleSegments = staticData.segments
          .filter(
            (seg) =>
              seg.lat >= minLat - 0.02 &&
              seg.lat <= maxLat + 0.02 &&
              seg.lng >= minLng - 0.02 &&
              seg.lng <= maxLng + 0.02
          )
          .map((seg) => ({
            id: seg.id,
            name: seg.name,
            paths: seg.paths,
            availableSpaces: null,
            totalSpaces: seg.totalSpaces,
            fareDescription: seg.fareDescription,
          }));

        const candidates: Array<{ dist: number; stall: NantouSmartStall }> = [];
        for (const stall of smartStalls) {
          if (
            stall.lat < minLat ||
            stall.lat > maxLat ||
            stall.lng < minLng ||
            stall.lng > maxLng
          ) {
            continue;
          }
          candidates.push({
            dist: haversineMeters(centerLat, centerLng, stall.lat, stall.lng),
            stall,
          });
        }
        candidates.sort((a, b) => a.dist - b.dist);

        const seenIds = new Set<string>();
        const visibleStalls = [];
        for (const { stall } of candidates.slice(0, 250)) {
          const uniqueId = `nt-${stall.id}`;
          if (seenIds.has(uniqueId)) continue;
          seenIds.add(uniqueId);
          visibleStalls.push({
            id: uniqueId,
            stallCode: stall.stallCode || undefined,
            segmentId: stall.segmentName,
            segmentName: stall.segmentName,
            lat: stall.lat,
            lng: stall.lng,
            status: stall.status,
            statusLabel: stall.statusLabel,
            fareDescription: `${stall.spaceType} · 依南投縣路邊停車公告費率計費`,
            updatedAt: stall.updatedAt,
          });
        }

        res.json({
          segments: visibleSegments,
          stalls: visibleStalls,
          meta: {
            city,
            hasSpotCoordinates: visibleStalls.length > 0,
            dataSource: 'nantou',
            isStatic: visibleStalls.length === 0,
            fetchedAt: new Date().toISOString(),
          },
        });
        return;
      } catch (err) {
        markPortalCooldownIfBlocked(city, err);
        if (!getActiveCredentials() || !isNetworkOrTimeoutError(err)) {
          const message = err instanceof Error ? err.message : '南投縣路邊路段資料取得失敗';
          res.status(502).json({ error: message });
          return;
        }
      }
    }

    const creds = getActiveCredentials();
    if (!creds) {
      const [localSegments, localSpots] = await Promise.all([
        getOnStreetSegments(city, null),
        getOnStreetSpots(city, null),
      ]);
      if (localSegments.length > 0 || localSpots.length > 0) {
        const segById = new Map<string, ParsedStaticSegment>();
        for (const seg of localSegments) segById.set(seg.id, seg);

        const visibleSegments: Array<{
          id: string;
          name: string;
          paths: Array<Array<{ lat: number; lng: number }>>;
          availableSpaces: number | null;
          totalSpaces: number | null;
          fareDescription: string;
        }> = [];
        for (const seg of localSegments) {
          const inBox =
            (seg.lat >= minLat && seg.lat <= maxLat && seg.lng >= minLng && seg.lng <= maxLng) ||
            seg.paths.some((pathPts) =>
              pathPts.some(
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
        const localStallCandidates = localSpots
          .filter(
            (spot) =>
              spot.lat >= minLat && spot.lat <= maxLat && spot.lng >= minLng && spot.lng <= maxLng
          )
          .map((spot) => ({
            spot,
            dist: haversineMeters(centerLat, centerLng, spot.lat, spot.lng),
          }))
          .sort((a, b) => a.dist - b.dist);

        const visibleStalls = localStallCandidates.slice(0, 250).map(({ spot }) => {
          const seg = segById.get(spot.segmentId);
          return {
            id: `tdx-static-${spot.id}`,
            stallCode: spot.id,
            segmentId: spot.segmentId || seg?.name || `${city}-onstreet`,
            segmentName: seg?.name ?? `路邊停車格 ${spot.id}`,
            lat: spot.lat,
            lng: spot.lng,
            polygon: spot.polygon,
            status: 'unknown' as const,
            statusLabel: '靜態車格（TDX 本機資料）',
            rawSpotStatus: null,
            fareDescription: seg?.fareDescription ?? '依路段公告費率計費',
            updatedAt: null,
          };
        });

        res.json({
          segments: visibleSegments,
          stalls: visibleStalls,
          meta: {
            city,
            hasSpotCoordinates: localSpots.length > 0,
            dataSource: 'tdx',
            isStatic: true,
            fetchedAt: new Date().toISOString(),
          },
        });
        return;
      }

      res.json({
        segments: [],
        stalls: [],
        meta: {
          city,
          hasSpotCoordinates: false,
          dataSource: 'nlsc',
          isStatic: true,
          fetchedAt: new Date().toISOString(),
        },
      });
      return;
    }

    try {
      const token = await fetchTdxAccessToken(creds.clientId, creds.clientSecret);
      const [onStatic, onAvail, onStaticSpots] = await Promise.all([
        getOnStreetSegments(city, token),
        getOnStreetAvailability(city, token),
        getOnStreetSpots(city, token),
      ]);
      const spotStatusMap = await getOnStreetSpotAvailabilityMap(city, token, onAvail);

      const segById = new Map<string, ParsedStaticSegment>();
      for (const seg of onStatic) {
        segById.set(seg.id, seg);
      }
      const availBySegId = new Map<string, ParsedOnStreetAvail>();
      for (const av of onAvail) {
        const prev = availBySegId.get(av.id);
        if (!prev || av.availableSpaces > prev.availableSpaces) {
          availBySegId.set(av.id, av);
        }
      }

      const centerLat = (minLat + maxLat) / 2;
      const centerLng = (minLng + maxLng) / 2;

      const segmentCandidates: Array<{
        dist: number;
        seg: ParsedStaticSegment;
      }> = [];
      const seenSegmentIds = new Set<string>();
      for (const seg of onStatic) {
        if (seenSegmentIds.has(seg.id)) continue;
        const inBox =
          (seg.lat >= minLat && seg.lat <= maxLat && seg.lng >= minLng && seg.lng <= maxLng) ||
          seg.paths.some((pathPts) =>
            pathPts.some(
              (pt) => pt.lat >= minLat && pt.lat <= maxLat && pt.lng >= minLng && pt.lng <= maxLng
            )
          );
        if (!inBox) continue;
        seenSegmentIds.add(seg.id);
        segmentCandidates.push({
          dist: haversineMeters(centerLat, centerLng, seg.lat, seg.lng),
          seg,
        });
      }
      segmentCandidates.sort((a, b) => a.dist - b.dist);

      const visibleSegments = segmentCandidates.slice(0, 80).map(({ seg }) => {
        const av = availBySegId.get(seg.id);
        const paths = seg.paths.length > 0 ? seg.paths : [[{ lat: seg.lat, lng: seg.lng }]];
        return {
          id: seg.id,
          name: seg.name,
          paths,
          availableSpaces: av && av.availableSpaces >= 0 ? av.availableSpaces : null,
          totalSpaces: av?.totalSpaces ?? seg.totalSpaces,
          fareDescription: seg.fareDescription,
        };
      });

      const stallCandidates: Array<{
        dist: number;
        spot: (typeof onStaticSpots)[number];
      }> = [];
      const seenStallIds = new Set<string>();
      for (const spot of onStaticSpots) {
        if (seenStallIds.has(spot.id)) continue;
        if (
          spot.lat < minLat ||
          spot.lat > maxLat ||
          spot.lng < minLng ||
          spot.lng > maxLng
        ) {
          continue;
        }
        seenStallIds.add(spot.id);
        stallCandidates.push({
          dist: haversineMeters(centerLat, centerLng, spot.lat, spot.lng),
          spot,
        });
      }
      stallCandidates.sort((a, b) => a.dist - b.dist);

      const visibleStalls = stallCandidates.slice(0, 250).map(({ spot }) => {
        const seg = segById.get(spot.segmentId);
        const avSeg = availBySegId.get(spot.segmentId);
        const spotStatusInfo = spotStatusMap.get(spot.id);
        const rawStatus = spotStatusInfo?.status;
        let status: 'available' | 'occupied' | 'unknown' = 'unknown';
        if (rawStatus === 2) {
          status = 'available';
        } else if (rawStatus === 1 || rawStatus === 3) {
          status = 'occupied';
        }

        return {
          id: spot.id,
          segmentId: spot.segmentId,
          segmentName: seg?.name ?? `路邊停車格 ${spot.id}`,
          lat: spot.lat,
          lng: spot.lng,
          polygon: spot.polygon,
          status,
          rawSpotStatus: rawStatus ?? null,
          fareDescription: seg?.fareDescription ?? '依路段公告費率計費',
          updatedAt: spotStatusInfo?.updatedAt ?? avSeg?.updatedAt ?? null,
        };
      });

      res.json({
        segments: visibleSegments,
        stalls: visibleStalls,
        meta: {
          city,
          hasSpotCoordinates: onStaticSpots.length > 0,
          dataSource: 'tdx',
          fetchedAt: new Date().toISOString(),
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'TDX 路邊車格資料取得失敗';
      res.status(502).json({ error: message });
    }
  });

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

  app.get('/api/routing/route', async (req, res) => {
    try {
      const originLat = Number(req.query.originLat);
      const originLng = Number(req.query.originLng);
      const destLat = Number(req.query.destLat);
      const destLng = Number(req.query.destLng);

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
        res.status(400).json({ error: '起點或終點經緯度參數無效。' });
        return;
      }

      const osrmUrl = `https://router.project-osrm.org/route/v1/driving/${originLng},${originLat};${destLng},${destLat}?overview=full&geometries=geojson&steps=true`;
      const resp = await fetch(osrmUrl, {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'ParkPulseTW/1.0',
        },
        signal: AbortSignal.timeout(10000),
      });

      const rawText = await resp.text();
      if (rawText.trimStart().startsWith('<')) {
        res.status(502).json({ error: '路徑規劃服務暫時回應異常，請稍後再試。' });
        return;
      }
      if (!resp.ok) {
        res.status(502).json({ error: `路徑規劃服務回應錯誤 (${resp.status})` });
        return;
      }

      const payload = JSON.parse(rawText) as {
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
      };

      if (payload.code !== 'Ok' || !payload.routes || payload.routes.length === 0) {
        res.status(404).json({ error: '找不到可行的行車路徑，請嘗試其他車位。' });
        return;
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

      res.json({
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
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : '路徑規劃服務連線失敗';
      res.status(502).json({ error: message });
    }
  });

  const ALLOWED_NLSC_LAYERS = new Set(['EMAP', 'PHOTO2', 'EMAP2']);
  const MAX_TILE_CACHE_ITEMS = 1200;
  const TILE_CACHE_TTL_MS = 60 * 60 * 1000;
  const TRANSPARENT_PNG_1X1 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64'
  );
  const nlscTileCache = new Map<
    string,
    { buffer: Buffer; contentType: string; expiresAt: number }
  >();
  const nlscTileInFlight = new Map<
    string,
    Promise<{ buffer: Buffer; contentType: string }>
  >();

  function setCachedTile(key: string, buffer: Buffer, contentType: string) {
    if (nlscTileCache.has(key)) {
      nlscTileCache.delete(key);
    } else if (nlscTileCache.size >= MAX_TILE_CACHE_ITEMS) {
      const oldestKey = nlscTileCache.keys().next().value;
      if (oldestKey) nlscTileCache.delete(oldestKey);
    }
    nlscTileCache.set(key, {
      buffer,
      contentType,
      expiresAt: Date.now() + TILE_CACHE_TTL_MS,
    });
  }

  async function fetchTileImage(
    url: string,
    acceptHeader: string,
    timeoutMs: number
  ): Promise<{ buffer: Buffer; contentType: string } | null> {
    try {
      const resp = await fetch(url, {
        headers: {
          'User-Agent': 'ParkPulseTW/1.0 (+https://parkpulse.tw)',
          Accept: acceptHeader,
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (resp.headers.get('x-blocked')) {
        return null;
      }
      const ct = resp.headers.get('content-type') ?? '';
      if (resp.ok && ct.toLowerCase().startsWith('image/')) {
        const buffer = Buffer.from(await resp.arrayBuffer());
        if (buffer.length > 0) {
          return { buffer, contentType: ct.split(';')[0].trim() };
        }
      }
    } catch {
      // Ignore transient upstream errors so caller can retry or fallback
    }
    return null;
  }

  app.get('/api/tiles/nlsc/:layer/:z/:y/:x', async (req, res) => {
    const layer = req.params.layer;
    const z = Number(req.params.z);
    const y = Number(req.params.y);
    const x = Number(req.params.x);

    if (
      !ALLOWED_NLSC_LAYERS.has(layer) ||
      !Number.isInteger(z) ||
      !Number.isInteger(y) ||
      !Number.isInteger(x) ||
      z < 0 ||
      z > 20
    ) {
      res.status(400).json({ error: 'Invalid tile parameters.' });
      return;
    }

    const maxTile = 2 ** z;
    if (x < 0 || x >= maxTile || y < 0 || y >= maxTile) {
      res.status(400).json({ error: 'Tile coordinate out of range.' });
      return;
    }

    const cacheKey = `${layer}/${z}/${y}/${x}`;
    const now = Date.now();
    const cached = nlscTileCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      nlscTileCache.delete(cacheKey);
      nlscTileCache.set(cacheKey, cached);
      res.setHeader('Content-Type', cached.contentType);
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.send(cached.buffer);
      return;
    }

    let pending = nlscTileInFlight.get(cacheKey);
    if (!pending) {
      pending = (async () => {
        const nlscUrl = `https://wmts.nlsc.gov.tw/wmts/${layer}/default/GoogleMapsCompatible/${z}/${y}/${x}`;
        let nlscTile = await fetchTileImage(nlscUrl, 'image/jpeg,image/png,image/*;q=0.8', 7500);
        if (!nlscTile) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          nlscTile = await fetchTileImage(nlscUrl, 'image/jpeg,image/png,image/*;q=0.8', 8000);
        }
        if (nlscTile) {
          setCachedTile(cacheKey, nlscTile.buffer, nlscTile.contentType);
          return nlscTile;
        }

        if (layer === 'EMAP') {
          const cartoUrl = `https://basemaps.cartocdn.com/rastertiles/voyager/${z}/${x}/${y}.png`;
          const cartoTile = await fetchTileImage(cartoUrl, 'image/png,image/*;q=0.8', 7000);
          if (cartoTile) {
            setCachedTile(cacheKey, cartoTile.buffer, cartoTile.contentType);
            return cartoTile;
          }

          const osmUrl = `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;
          const osmTile = await fetchTileImage(osmUrl, 'image/png,image/*;q=0.8', 7000);
          if (osmTile) {
            setCachedTile(cacheKey, osmTile.buffer, osmTile.contentType);
            return osmTile;
          }
        }

        if (cached) {
          return { buffer: cached.buffer, contentType: cached.contentType };
        }

        if (layer === 'EMAP2') {
          return { buffer: TRANSPARENT_PNG_1X1, contentType: 'image/png' };
        }

        throw new Error('NLSC tile unavailable');
      })();

      nlscTileInFlight.set(cacheKey, pending);
    }

    try {
      const tile = await pending;
      res.setHeader('Content-Type', tile.contentType);
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.send(tile.buffer);
    } catch {
      res.status(502).end();
    } finally {
      nlscTileInFlight.delete(cacheKey);
    }
  });

  // ==========================================
  // TomTom EV Charging Stations Proxy (Stations Only — Phase 1)
  // Compliant with TomTom terms: server-side key only, short-lived transient
  // memory cache (no disk persistence), daily free-tier cap, and attribution.
  // ==========================================
  interface EvConnectorPayload {
    connectorType: string;
    label: string;
    ratedPowerKW: number | null;
    currentType: string | null;
  }

  interface CachedEvStationRecord {
    id: string;
    name: string;
    brandName: string | null;
    address: string;
    lat: number;
    lng: number;
    chargingAvailabilityId: string | null;
    connectors: EvConnectorPayload[];
  }

  const EV_CACHE_TTL_MS = 10 * 60 * 1000; // Short-lived transient cache (10 min)
  const MAX_EV_CACHE_ITEMS = 200;
  const EV_DAILY_UPSTREAM_LIMIT = 2200; // Headroom below TomTom 2,500/day free tier
  const evStationsCache = new Map<
    string,
    { stations: CachedEvStationRecord[]; radiusMeters: number; fetchedAt: string; expiresAt: number }
  >();
  const evStationsInFlight = new Map<
    string,
    Promise<{ stations: CachedEvStationRecord[]; radiusMeters: number; fetchedAt: string }>
  >();
  const evRateLimits = new Map<string, number[]>();
  let evUpstreamDayKey = new Date().toISOString().slice(0, 10);
  let evUpstreamDailyCount = 0;
  let evQuotaExhaustedDayKey: string | null = null;
  let evQuotaReportedDayKey: string | null = null;

  function syncEvDailyCounters(): string {
    const todayUtc = new Date().toISOString().slice(0, 10);
    if (evUpstreamDayKey !== todayUtc) {
      evUpstreamDayKey = todayUtc;
      evUpstreamDailyCount = 0;
    }
    if (evQuotaExhaustedDayKey && evQuotaExhaustedDayKey !== todayUtc) {
      evQuotaExhaustedDayKey = null;
    }
    if (evQuotaReportedDayKey && evQuotaReportedDayKey !== todayUtc) {
      evQuotaReportedDayKey = null;
    }
    return todayUtc;
  }

  function resolveGitHubRepoConfig(): {
    ghToken: string;
    ghOwner: string;
    ghRepo: string;
    publicRepoUrl: string;
  } {
    const ghToken = process.env.GITHUB_TOKEN?.trim() || '';
    const rawOwner = (process.env.GITHUB_OWNER?.trim() || '').replace(/^@/, '');
    const rawRepo = (process.env.GITHUB_REPO?.trim() || '').replace(/\.git$/i, '');

    let ghOwner = rawOwner;
    let ghRepo = rawRepo;
    const ownerUrlMatch = rawOwner.match(/github\.com\/([^/\s]+)(?:\/([^/\s]+))?/i);
    if (ownerUrlMatch) {
      ghOwner = ownerUrlMatch[1];
      if (!ghRepo && ownerUrlMatch[2]) ghRepo = ownerUrlMatch[2].replace(/\.git$/i, '');
    }
    const repoUrlMatch = rawRepo.match(/github\.com\/([^/\s]+)\/([^/\s]+)/i);
    if (repoUrlMatch) {
      if (!ghOwner) ghOwner = repoUrlMatch[1];
      ghRepo = repoUrlMatch[2].replace(/\.git$/i, '');
    }

    const publicRepoUrl = (process.env.GITHUB_PUBLIC_REPO_URL || '').trim().replace(/\/+$/, '');
    return { ghToken, ghOwner, ghRepo, publicRepoUrl };
  }

  async function createGitHubIssueIfConfigured(params: {
    title: string;
    body: string;
    labels?: string[];
  }): Promise<
    | { ok: true; createdIssue: true; issueNumber: number | null }
    | { ok: true; createdIssue: false; issueUrl: string; issueBody: string }
    | { ok: false; reason: 'unconfigured' | 'failed'; statusCode: number; message: string }
  > {
    const { ghToken, ghOwner, ghRepo, publicRepoUrl } = resolveGitHubRepoConfig();

    if (ghToken && ghOwner && ghRepo) {
      const apiEndpoint = `https://api.github.com/repos/${encodeURIComponent(
        ghOwner
      )}/${encodeURIComponent(ghRepo)}/issues`;
      const ghHeaders = {
        Authorization: `Bearer ${ghToken}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'ParkPulseTW/1.0',
        'Content-Type': 'application/json',
      };

      try {
        let ghResp = await fetch(apiEndpoint, {
          method: 'POST',
          headers: ghHeaders,
          body: JSON.stringify({
            title: params.title,
            body: params.body,
            labels: params.labels,
          }),
          signal: AbortSignal.timeout(12000),
        });

        // Some fine-grained PATs without label-creation rights return 422 if label doesn't exist yet
        if (ghResp.status === 422) {
          ghResp = await fetch(apiEndpoint, {
            method: 'POST',
            headers: ghHeaders,
            body: JSON.stringify({
              title: params.title,
              body: params.body,
            }),
            signal: AbortSignal.timeout(12000),
          });
        }

        if (!ghResp.ok) {
          const errText = await ghResp.text().catch(() => '');
          console.error(`[ParkPulse] GitHub Issue API error (${ghResp.status}):`, errText.slice(0, 300));
          return {
            ok: false,
            reason: 'failed',
            statusCode: 502,
            message: 'GitHub Issue 建立失敗，請稍後再試。',
          };
        }

        const created = (await ghResp.json()) as { number?: number };
        return {
          ok: true,
          createdIssue: true,
          issueNumber: created.number ?? null,
        };
      } catch (err) {
        console.error('[ParkPulse] GitHub Issue creation failed:', err);
        return {
          ok: false,
          reason: 'failed',
          statusCode: 502,
          message: '連線至 GitHub 服務失敗，請稍後再試。',
        };
      }
    }

    if (/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(publicRepoUrl)) {
      const issueUrl = `${publicRepoUrl}/issues/new?title=${encodeURIComponent(
        params.title
      )}&body=${encodeURIComponent(params.body)}`;
      return {
        ok: true,
        createdIssue: false,
        issueUrl,
        issueBody: params.body,
      };
    }

    return {
      ok: false,
      reason: 'unconfigured',
      statusCode: 503,
      message:
        '尚未完成 GitHub Issue 回報設定（請於伺服器環境變數設定 GITHUB_TOKEN、GITHUB_OWNER 與 GITHUB_REPO）。',
    };
  }

  async function markEvDailyQuotaExhausted(reason: string): Promise<boolean> {
    const todayUtc = syncEvDailyCounters();
    evQuotaExhaustedDayKey = todayUtc;
    if (evQuotaReportedDayKey === todayUtc) {
      return true;
    }
    evQuotaReportedDayKey = todayUtc;

    const result = await createGitHubIssueIfConfigured({
      title: `[自動回報] 充電站額度上限 - ${todayUtc}`,
      body: [
        '### 問題類型',
        '充電站額度上限',
        '',
        '### 系統自動觸發說明',
        `TomTom 充電站站點查詢額度於 UTC 日期 \`${todayUtc}\` 已達上限，前端已自動隱藏「充電站」按鈕。`,
        '',
        '### 伺服端統計資訊',
        `- **觸發原因**：${reason}`,
        `- **今日已發起上游請求次數**：${evUpstreamDailyCount} / ${EV_DAILY_UPSTREAM_LIMIT}`,
        `- **回報時間**：${new Date().toISOString()}`,
      ].join('\n'),
      labels: ['問題回報', '充電站額度上限'],
    });

    if (result.ok && result.createdIssue) {
      return true;
    }
    evQuotaReportedDayKey = null;
    return false;
  }

  function formatTomTomConnectorLabel(rawType: string): string {
    const normalized = rawType.trim();
    const upper = normalized.toUpperCase();
    if (upper.includes('TYPE2CCS') || upper.includes('CCS2')) return 'CCS2';
    if (upper.includes('TYPE1CCS') || upper.includes('CCS1')) return 'CCS1';
    if (upper.includes('TYPE2')) return 'Type 2';
    if (upper.includes('J1772') || upper.includes('TYPE1')) return 'J1772';
    if (upper.includes('CHADEMO')) return 'CHAdeMO';
    if (upper.includes('TESLA')) return 'Tesla / TPC';
    if (upper.includes('GBT')) return 'GB/T';
    return normalized || 'EV 充電接頭';
  }

  function setCachedEvStations(
    key: string,
    value: { stations: CachedEvStationRecord[]; radiusMeters: number; fetchedAt: string }
  ) {
    if (evStationsCache.has(key)) {
      evStationsCache.delete(key);
    } else if (evStationsCache.size >= MAX_EV_CACHE_ITEMS) {
      const oldestKey = evStationsCache.keys().next().value;
      if (oldestKey) evStationsCache.delete(oldestKey);
    }
    evStationsCache.set(key, {
      ...value,
      expiresAt: Date.now() + EV_CACHE_TTL_MS,
    });
  }

  interface ServerTdxEvStation {
    id: string;
    name: string;
    operatorId: string;
    address: string;
    lat: number;
    lng: number;
    connectors: Array<{ typeCode: number; powerCode: number; quantity: number }>;
    chargingRate: string | null;
    parkingRate: string | null;
    serviceTime: string | null;
    floors: string | null;
    totalSpaces: number | null;
  }

  interface ServerTdxEvOperator {
    id: string;
    name: string;
  }

  interface ServerTdxEvConnectorDetail {
    stationId: string;
    typeCode: number;
    powerCode: number;
    powerKw: number | null;
  }

  const staticEvStationsCache = new Map<string, StaticFileCacheEntry<ServerTdxEvStation[]>>();
  const staticEvOperatorsCache = new Map<string, StaticFileCacheEntry<ServerTdxEvOperator[]>>();
  const staticEvConnectorsCache = new Map<
    string,
    StaticFileCacheEntry<ServerTdxEvConnectorDetail[]>
  >();

  const SERVER_EV_CITY_CENTERS: Array<{ code: string; lat: number; lng: number }> = [
    { code: 'Taipei', lat: 25.0478, lng: 121.517 },
    { code: 'NewTaipei', lat: 25.0143, lng: 121.4637 },
    { code: 'Keelung', lat: 25.1322, lng: 121.7392 },
    { code: 'Taoyuan', lat: 24.9892, lng: 121.3135 },
    { code: 'Hsinchu', lat: 24.8016, lng: 120.9716 },
    { code: 'HsinchuCounty', lat: 24.8268, lng: 121.0129 },
    { code: 'MiaoliCounty', lat: 24.5649, lng: 120.8207 },
    { code: 'Taichung', lat: 24.1374, lng: 120.6869 },
    { code: 'ChanghuaCounty', lat: 24.0755, lng: 120.5445 },
    { code: 'NantouCounty', lat: 23.9094, lng: 120.6844 },
    { code: 'YunlinCounty', lat: 23.7092, lng: 120.5431 },
    { code: 'Chiayi', lat: 23.4791, lng: 120.4411 },
    { code: 'ChiayiCounty', lat: 23.4588, lng: 120.2929 },
    { code: 'Tainan', lat: 22.9971, lng: 120.2126 },
    { code: 'Kaohsiung', lat: 22.6396, lng: 120.3021 },
    { code: 'PingtungCounty', lat: 22.6693, lng: 120.4862 },
    { code: 'YilanCounty', lat: 24.7509, lng: 121.7582 },
    { code: 'HualienCounty', lat: 23.9933, lng: 121.6015 },
    { code: 'TaitungCounty', lat: 22.7583, lng: 121.1444 },
    { code: 'PenghuCounty', lat: 23.5711, lng: 119.5793 },
    { code: 'KinmenCounty', lat: 24.4493, lng: 118.3767 },
    { code: 'LienchiangCounty', lat: 26.1505, lng: 119.9499 },
  ];

  const stripEvHtml = (raw: unknown): string | null => {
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
  };

  const readEvLocalizedText = (val: unknown): string => {
    if (typeof val === 'string') return val.trim();
    if (val && typeof val === 'object') {
      const o = val as Record<string, unknown>;
      const zh = o.Zh_tw ?? o.zh_tw ?? o.Zh ?? o.zh;
      if (typeof zh === 'string' && zh.trim()) return zh.trim();
      const en = o.En ?? o.en;
      if (typeof en === 'string' && en.trim()) return en.trim();
    }
    return '';
  };

  const formatServerEvAddress = (location: unknown, fallbackName: string): string => {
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
          readEvLocalizedText(s.FreewayName ?? s.RoadName ?? s.PlaceName ?? s.Name),
          readEvLocalizedText(s.ServiceAreaName ?? s.Section ?? s.Direction),
          typeof s.Address === 'string' ? s.Address.trim() : '',
        ].filter(Boolean);
        if (parts.length > 0) return parts.join(' ');
      }
    }
    return fallbackName;
  };

  const parseServerPowerKw = (raw: unknown): number | null => {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
      return raw > 1000 ? Math.round((raw / 1000) * 10) / 10 : Math.round(raw * 10) / 10;
    }
    if (typeof raw !== 'string') return null;
    const m = raw.trim().match(/([\d.]+)\s*(kw|w)?/i);
    if (!m) return null;
    const num = Number(m[1]);
    if (!Number.isFinite(num) || num <= 0) return null;
    if ((m[2] ?? '').toLowerCase() === 'w' && num >= 500) {
      return Math.round((num / 1000) * 10) / 10;
    }
    return Math.round(num * 10) / 10;
  };

  const mapServerEvConnectorMeta = (typeCode: number, powerCode: number) => {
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
  };

  const unwrapServerEvArray = (payload: unknown, keys: string[]): Record<string, unknown>[] => {
    if (Array.isArray(payload)) {
      return payload.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
    }
    if (payload && typeof payload === 'object') {
      const obj = payload as Record<string, unknown>;
      for (const k of keys) {
        if (Array.isArray(obj[k])) {
          return (obj[k] as unknown[]).filter(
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
  };

  const loadServerStaticEvDataset = async <T,>(
    scope: string,
    filename: LocalTdxStaticFilename,
    cacheMap: Map<string, StaticFileCacheEntry<T[]>>,
    parser: (payload: unknown) => T[]
  ): Promise<T[]> => {
    const cached = cacheMap.get(scope);
    const localLocated = await resolveLocalTdxStaticFile(scope, filename);
    if (localLocated) {
      if (
        cached &&
        cached.sourcePath === localLocated.filePath &&
        cached.sourceMtimeMs === localLocated.mtimeMs
      ) {
        return cached.data;
      }
      const localJson = await readLocalTdxStaticJson(scope, filename);
      if (localJson) {
        const parsed = parser(localJson.payload);
        if (parsed.length > 0) {
          cacheMap.set(scope, {
            data: parsed,
            expiresAt: Number.POSITIVE_INFINITY,
            sourcePath: localJson.filePath,
            sourceMtimeMs: localJson.mtimeMs,
          });
          return parsed;
        }
      }
    }

    const remoteBase = getRemoteTdxStaticBaseUrl();
    if (remoteBase) {
      if (
        cached &&
        cached.remoteBaseUrl === remoteBase &&
        cached.remoteCheckedAt &&
        Date.now() - cached.remoteCheckedAt < REMOTE_TDX_MANIFEST_TTL_MS
      ) {
        return cached.data;
      }
      const remoteRes = await readRemoteTdxStaticJson(
        scope,
        filename,
        cached?.remoteBaseUrl === remoteBase ? cached.remoteVersionToken : null
      );
      if (remoteRes.status === 'unchanged' && cached?.remoteBaseUrl === remoteBase) {
        cached.remoteCheckedAt = Date.now();
        return cached.data;
      }
      if (remoteRes.status === 'updated') {
        const parsed = parser(remoteRes.payload);
        if (parsed.length > 0) {
          cacheMap.set(scope, {
            data: parsed,
            expiresAt: Number.POSITIVE_INFINITY,
            remoteBaseUrl: remoteRes.baseUrl,
            remoteVersionToken: remoteRes.versionToken,
            remoteCheckedAt: Date.now(),
          });
          return parsed;
        }
      } else if (cached?.remoteBaseUrl === remoteBase && cached.data.length > 0) {
        cached.remoteCheckedAt = Date.now();
        return cached.data;
      }
    }

    return [];
  };

  const parseServerEvStations = (payload: unknown): ServerTdxEvStation[] => {
    const rows = unwrapServerEvArray(payload, ['Stations', 'stations', 'items', 'data']);
    const out: ServerTdxEvStation[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      const id = String(row.StationID ?? row.id ?? '').trim();
      const name = readEvLocalizedText(row.StationName ?? row.name);
      const lat = Number(row.PositionLat ?? row.lat);
      const lng = Number(row.PositionLon ?? row.lng ?? row.lon);
      if (
        !id ||
        !name ||
        seen.has(id) ||
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        lat < 18 ||
        lat > 28 ||
        lng < 117 ||
        lng > 125
      ) {
        continue;
      }
      seen.add(id);
      const rawConns = Array.isArray(row.Connectors) ? row.Connectors : [];
      const connectors: Array<{ typeCode: number; powerCode: number; quantity: number }> = [];
      for (const c of rawConns) {
        if (!c || typeof c !== 'object') continue;
        const co = c as Record<string, unknown>;
        const typeCode = Number(co.Type ?? co.typeCode);
        const powerCode = Number(co.Power ?? co.powerCode);
        const quantity = Number(co.Quantity ?? co.quantity ?? 1);
        if (Number.isFinite(typeCode)) {
          connectors.push({
            typeCode,
            powerCode: Number.isFinite(powerCode) ? powerCode : 0,
            quantity: Number.isFinite(quantity) && quantity > 0 ? Math.round(quantity) : 1,
          });
        }
      }
      const spacesNum = Number(row.Spaces ?? row.ChargingPoints);
      out.push({
        id,
        name,
        operatorId: String(row.OperatorID ?? row.operatorId ?? '').trim(),
        address: formatServerEvAddress(row.Location ?? row.Address, name),
        lat,
        lng,
        connectors,
        chargingRate: stripEvHtml(row.ChargingRate),
        parkingRate: stripEvHtml(row.ParkingRate),
        serviceTime: stripEvHtml(row.ServiceTime),
        floors: stripEvHtml(row.Floors),
        totalSpaces: Number.isFinite(spacesNum) && spacesNum > 0 ? Math.round(spacesNum) : null,
      });
    }
    return out;
  };

  const parseServerEvOperators = (payload: unknown): ServerTdxEvOperator[] => {
    const rows = unwrapServerEvArray(payload, ['Operators', 'operators', 'items', 'data']);
    const map = new Map<string, ServerTdxEvOperator>();
    for (const row of rows) {
      const id = String(row.OperatorID ?? row.id ?? '').trim();
      const raw = readEvLocalizedText(row.OperatorName ?? row.name);
      const shortened = raw.replace(/(?:股份)?有限公司$/, '').trim();
      const name = shortened.length >= 2 ? shortened : raw;
      if (id && name && !map.has(id)) {
        map.set(id, { id, name });
      }
    }
    return Array.from(map.values());
  };

  const parseServerEvConnectors = (payload: unknown): ServerTdxEvConnectorDetail[] => {
    const rows = unwrapServerEvArray(payload, ['Connectors', 'connectors', 'items', 'data']);
    const out: ServerTdxEvConnectorDetail[] = [];
    for (const row of rows) {
      const stationId = String(row.StationID ?? row.stationId ?? '').trim();
      const typeCode = Number(row.Type ?? row.typeCode);
      const powerCode = Number(row.Power ?? row.powerCode);
      if (!stationId || !Number.isFinite(typeCode)) continue;
      out.push({
        stationId,
        typeCode,
        powerCode: Number.isFinite(powerCode) ? powerCode : 0,
        powerKw: parseServerPowerKw(row.PowerRating ?? row.powerKw),
      });
    }
    return out;
  };

  const tryBuildServerStaticTdxEvStations = async (params: {
    lat: number;
    lng: number;
    cityCode?: string;
    radius: number;
    limit: number;
  }) => {
    const { lat, lng, cityCode, radius, limit } = params;
    const scopes = new Set<string>();
    if (cityCode && ALLOWED_CITIES.has(cityCode)) {
      scopes.add(cityCode);
    }
    const nearestCities = SERVER_EV_CITY_CENTERS.map((c) => ({
      code: c.code,
      dist: haversineMeters(lat, lng, c.lat, c.lng),
    }))
      .sort((a, b) => a.dist - b.dist)
      .slice(0, 2);
    for (const c of nearestCities) {
      scopes.add(c.code);
    }
    scopes.add('common');

    const bundles = await Promise.all(
      Array.from(scopes).map(async (scope) => {
        const [stations, operators, connectors] = await Promise.all([
          loadServerStaticEvDataset(scope, 'ev-stations.json', staticEvStationsCache, parseServerEvStations),
          loadServerStaticEvDataset(scope, 'ev-operators.json', staticEvOperatorsCache, parseServerEvOperators),
          loadServerStaticEvDataset(scope, 'ev-connectors.json', staticEvConnectorsCache, parseServerEvConnectors),
        ]);
        return { scope, stations, operators, connectors };
      })
    );

    const loadedAny = bundles.some((b) => b.stations.length > 0);
    if (!loadedAny) return null;

    const globalOpMap = new Map<string, string>();
    const scopeOpMaps = new Map<string, Map<string, string>>();
    const connsByStation = new Map<string, ServerTdxEvConnectorDetail[]>();

    for (const b of bundles) {
      const sMap = new Map<string, string>();
      for (const op of b.operators) {
        sMap.set(op.id, op.name);
        if (!globalOpMap.has(op.id)) globalOpMap.set(op.id, op.name);
      }
      scopeOpMaps.set(b.scope, sMap);
      for (const conn of b.connectors) {
        const list = connsByStation.get(conn.stationId);
        if (list) list.push(conn);
        else connsByStation.set(conn.stationId, [conn]);
      }
    }

    const seenIds = new Set<string>();
    const seenNameCoords = new Set<string>();
    const matches: Array<
      CachedEvStationRecord & {
        distanceMeters: number;
        chargingRate: string | null;
        parkingRate: string | null;
        serviceTime: string | null;
        floors: string | null;
        totalSpaces: number | null;
      }
    > = [];

    for (const b of bundles) {
      const sOps = scopeOpMaps.get(b.scope);
      for (const st of b.stations) {
        const distanceMeters = Math.round(haversineMeters(lat, lng, st.lat, st.lng));
        if (distanceMeters > radius) continue;
        if (seenIds.has(st.id)) continue;
        const ncKey = `${st.name.replace(/\s+/g, '')}:${st.lat.toFixed(4)},${st.lng.toFixed(4)}`;
        if (seenNameCoords.has(ncKey)) continue;
        seenIds.add(st.id);
        seenNameCoords.add(ncKey);

        const detailed = connsByStation.get(st.id);
        const grouped = new Map<
          string,
          {
            connectorType: string;
            label: string;
            ratedPowerKW: number | null;
            currentType: string | null;
            quantity: number;
          }
        >();
        if (detailed && detailed.length > 0) {
          for (const d of detailed) {
            const meta = mapServerEvConnectorMeta(d.typeCode, d.powerCode);
            const k = `${meta.connectorType}:${meta.currentType ?? ''}:${d.powerKw ?? 'na'}`;
            const ex = grouped.get(k);
            if (ex) ex.quantity += 1;
            else
              grouped.set(k, {
                connectorType: meta.connectorType,
                label: meta.label,
                ratedPowerKW: d.powerKw,
                currentType: meta.currentType,
                quantity: 1,
              });
          }
        } else {
          for (const r of st.connectors) {
            const meta = mapServerEvConnectorMeta(r.typeCode, r.powerCode);
            const k = `${meta.connectorType}:${meta.currentType ?? ''}`;
            const ex = grouped.get(k);
            if (ex) ex.quantity += r.quantity;
            else
              grouped.set(k, {
                connectorType: meta.connectorType,
                label: meta.label,
                ratedPowerKW: null,
                currentType: meta.currentType,
                quantity: r.quantity,
              });
          }
        }

        const connectors = Array.from(grouped.values()).sort((a, b2) => {
          const dcA = a.currentType === 'DC' ? 1 : 0;
          const dcB = b2.currentType === 'DC' ? 1 : 0;
          if (dcA !== dcB) return dcB - dcA;
          const kwDiff = (b2.ratedPowerKW ?? 0) - (a.ratedPowerKW ?? 0);
          if (kwDiff !== 0) return kwDiff;
          return b2.quantity - a.quantity;
        });

        matches.push({
          id: `tdx-ev-${st.id}`,
          name: st.name,
          brandName: sOps?.get(st.operatorId) ?? globalOpMap.get(st.operatorId) ?? null,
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
        source: 'tdx-static' as const,
        attribution: '交通部 TDX 充電樁靜態資料',
        cached: true,
        fetchedAt: new Date().toISOString(),
        radiusMeters: radius,
      },
    };
  };

  app.get('/api/ev/status', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const apiKey = (process.env.TOMTOM_API_KEY || '').trim();
    const hasStaticEvSource =
      Boolean(getRemoteTdxStaticBaseUrl()) ||
      Boolean(await resolveLocalTdxStaticFile('common', 'ev-stations.json'));
    const todayUtc = syncEvDailyCounters();
    const tomtomLimitReached =
      evQuotaExhaustedDayKey === todayUtc || evUpstreamDailyCount >= EV_DAILY_UPSTREAM_LIMIT;
    res.json({
      configured: hasStaticEvSource || Boolean(apiKey),
      limitReached: hasStaticEvSource ? false : tomtomLimitReached,
      dailyLimit: EV_DAILY_UPSTREAM_LIMIT,
      issueReported: hasStaticEvSource ? false : evQuotaReportedDayKey === todayUtc,
    });
  });

  interface ServerEvRealtimeRecord {
    id: string;
    name: string;
    address: string;
    lat: number;
    lng: number;
    availableSpaces: number;
    totalSpaces: number | null;
    updatedAt: string | null;
    source: string;
    chargingRate?: string | null;
    parkingRate?: string | null;
  }

  const collectServerEvRealtime = async (params: {
    cityCode?: string;
    lat: number;
    lng: number;
    radius: number;
  }): Promise<{
    items: ServerEvRealtimeRecord[];
    tdxLiveByStationId: Record<
      string,
      { availableSpaces: number; totalSpaces: number; updatedAt: string | null }
    >;
    sources: string[];
  }> => {
    const { cityCode, lat, lng, radius } = params;
    const candidateCities = new Set<string>();
    if (cityCode && ALLOWED_CITIES.has(cityCode)) {
      candidateCities.add(cityCode);
    }
    const nearestCities = SERVER_EV_CITY_CENTERS.map((c) => ({
      code: c.code,
      dist: haversineMeters(lat, lng, c.lat, c.lng),
    }))
      .sort((a, b) => a.dist - b.dist)
      .slice(0, 2);
    for (const c of nearestCities) {
      if (c.dist <= 35_000) candidateCities.add(c.code);
    }

    const items: ServerEvRealtimeRecord[] = [];
    const tdxLiveByStationId: Record<
      string,
      { availableSpaces: number; totalSpaces: number; updatedAt: string | null }
    > = {};
    const sources = new Set<string>();

    const tasks: Promise<void>[] = [];

    if (candidateCities.has('NewTaipei')) {
      tasks.push(
        fetchNtpcAtisOffStreetLots()
          .then((lots) => {
            let added = 0;
            for (const lot of lots) {
              if (lot.chargingAvailableSpaces === null) continue;
              if (haversineMeters(lat, lng, lot.lat, lot.lng) > radius) continue;
              items.push({
                id: `ntpc-ev-${lot.id}`,
                name: lot.name,
                address: lot.address,
                lat: lot.lat,
                lng: lot.lng,
                availableSpaces: lot.chargingAvailableSpaces,
                totalSpaces: lot.chargingTotalSpaces,
                updatedAt: lot.updatedAt,
                source: '新北市 ATIS',
                parkingRate: lot.fareDescription,
              });
              added += 1;
            }
            if (added > 0) sources.add('新北市 ATIS');
          })
          .catch(() => {})
      );
    }

    if (candidateCities.has('Taipei')) {
      tasks.push(
        fetchTaipeiParks(lng, lat, 1)
          .then((rows) => {
            let added = 0;
            for (const item of rows) {
              const rawAvail = Number(item.chargeStation);
              const rawTotal = Number(item.chargeStationTotalNum);
              if (!Number.isFinite(rawAvail) || rawAvail < 0) continue;
              const pLat = Number(item.lat);
              const pLng = Number(item.lon);
              const name = String(item.parkName ?? '').trim();
              const parkId = String(item.parkId ?? '').trim();
              if (!name || !parkId || !Number.isFinite(pLat) || !Number.isFinite(pLng)) continue;
              if (haversineMeters(lat, lng, pLat, pLng) > radius) continue;
              items.push({
                id: `tpe-ev-${parkId}`,
                name,
                address: String(item.address ?? '').trim() || '台北市路外停車場',
                lat: pLat,
                lng: pLng,
                availableSpaces: Math.floor(rawAvail),
                totalSpaces: Number.isFinite(rawTotal) && rawTotal > 0 ? Math.floor(rawTotal) : null,
                updatedAt: item.updateTime ?? item.deviceUpdateTime ?? item.udt ?? null,
                source: '北市好停車',
                parkingRate: String(item.payex ?? '').trim() || null,
              });
              added += 1;
            }
            if (added > 0) sources.add('北市好停車');
          })
          .catch(() => {})
      );
    }

    if (candidateCities.has('Taichung')) {
      tasks.push(
        fetchTaichungOffStreetStatic()
          .then(async (lots) => {
            const evCandidates = lots
              .filter((lot) => lot.evTotal > 0 && haversineMeters(lat, lng, lot.lat, lot.lng) <= radius)
              .map((lot) => ({ lot, dist: haversineMeters(lat, lng, lot.lat, lot.lng) }))
              .sort((a, b) => a.dist - b.dist)
              .slice(0, 45);
            if (evCandidates.length === 0) return;
            const details = await fetchTaichungLotDetails(
              evCandidates.map((c) => c.lot.id),
              { includeFullCarLots: true }
            );
            let added = 0;
            for (const lot of details) {
              if (lot.chargingAvailableSpaces === null) continue;
              items.push({
                id: `tc-ev-${lot.id}`,
                name: lot.name,
                address: lot.address,
                lat: lot.lat,
                lng: lot.lng,
                availableSpaces: lot.chargingAvailableSpaces,
                totalSpaces: lot.chargingTotalSpaces,
                updatedAt: lot.updatedAt,
                source: '臺中交通網',
                chargingRate: lot.chargingRate,
                parkingRate: lot.fareDescription,
              });
              added += 1;
            }
            if (added > 0) sources.add('臺中交通網');
          })
          .catch(() => {})
      );
    }

    if (candidateCities.has('Taoyuan')) {
      tasks.push(
        fetchTaoyuanOffStreetLots()
          .then((lots) => {
            let added = 0;
            for (const lot of lots) {
              if (lot.chargingAvailableSpaces === null) continue;
              if (haversineMeters(lat, lng, lot.lat, lot.lng) > radius) continue;
              items.push({
                id: `ty-ev-${lot.id}`,
                name: lot.name,
                address: lot.address,
                lat: lot.lat,
                lng: lot.lng,
                availableSpaces: lot.chargingAvailableSpaces,
                totalSpaces: lot.chargingTotalSpaces,
                updatedAt: lot.updatedAt,
                source: '桃園輕鬆GO',
                parkingRate: lot.fareDescription,
              });
              added += 1;
            }
            if (added > 0) sources.add('桃園輕鬆GO');
          })
          .catch(() => {})
      );
    }

    if (candidateCities.has('Tainan')) {
      tasks.push(
        fetchTainanParkwebEntries()
          .then((entries) => {
            let added = 0;
            for (const e of entries) {
              if (e.chargingAvailableSpaces === null) continue;
              if (haversineMeters(lat, lng, e.lat, e.lng) > radius) continue;
              items.push({
                id: `tn-ev-${e.id}`,
                name: e.name,
                address: e.address,
                lat: e.lat,
                lng: e.lng,
                availableSpaces: e.chargingAvailableSpaces,
                totalSpaces: e.chargingTotalSpaces,
                updatedAt: e.updatedAt,
                source: '台南好停',
                parkingRate: e.fareDescription,
              });
              added += 1;
            }
            if (added > 0) sources.add('台南好停');
          })
          .catch(() => {})
      );
    }

    // Optional TDX EV ConnectorLiveStatus when server TDX credentials exist
    if (getActiveCredentials()) {
      for (const c of candidateCities) {
        tasks.push(
          fetchTdxEvConnectorLiveStatus(c)
            .then((map) => {
              if (map.size > 0) {
                sources.add('TDX 即時充電樁');
                for (const [stId, info] of map.entries()) {
                  tdxLiveByStationId[stId] = {
                    availableSpaces: info.availableSpaces,
                    totalSpaces: info.totalSpaces,
                    updatedAt: info.updatedAt,
                  };
                }
              }
            })
            .catch(() => {})
        );
      }
    }

    await Promise.allSettled(tasks);
    return {
      items,
      tdxLiveByStationId,
      sources: Array.from(sources),
    };
  };

  app.get('/api/ev/realtime', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    const cityParam = typeof req.query.city === 'string' ? req.query.city.trim() : undefined;
    const radiusRaw = req.query.radius !== undefined ? Number(req.query.radius) : 5000;

    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < 21.5 || lat > 26.6 || lng < 118.0 || lng > 122.5) {
      res.status(400).json({ error: '經緯度座標參數無效。' });
      return;
    }

    const radius = Number.isFinite(radiusRaw)
      ? Math.min(10_000, Math.max(500, Math.round(radiusRaw)))
      : 5000;

    const live = await collectServerEvRealtime({
      cityCode: cityParam,
      lat,
      lng,
      radius,
    });

    res.json({
      items: live.items,
      tdxLiveByStationId: live.tdxLiveByStationId,
      sources: live.sources,
      fetchedAt: new Date().toISOString(),
    });
  });

  app.get('/api/ev/stations', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');

    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    const cityParam = typeof req.query.city === 'string' ? req.query.city.trim() : undefined;
    const radiusRaw = req.query.radius !== undefined ? Number(req.query.radius) : 5000;
    const limitRaw = req.query.limit !== undefined ? Number(req.query.limit) : 12;

    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      res.status(400).json({ error: '經緯度座標參數無效。' });
      return;
    }

    // Restrict queries to Taiwan & outer islands service box
    if (lat < 21.5 || lat > 26.6 || lng < 118.0 || lng > 122.5) {
      res.status(400).json({ error: '此地點超出台灣服務範圍。' });
      return;
    }

    const radius = Number.isFinite(radiusRaw)
      ? Math.min(10_000, Math.max(500, Math.round(radiusRaw)))
      : 5000;
    const limit = Number.isFinite(limitRaw)
      ? Math.min(20, Math.max(1, Math.round(limitRaw)))
      : 12;

    // 1. Prefer pre-downloaded TDX static EV JSON (city + common) with zero TomTom quota usage
    const staticEvResult = await tryBuildServerStaticTdxEvStations({
      lat,
      lng,
      cityCode: cityParam,
      radius,
      limit,
    });
    if (staticEvResult) {
      const live = await collectServerEvRealtime({
        cityCode: cityParam,
        lat,
        lng,
        radius,
      }).catch(() => ({
        items: [] as ServerEvRealtimeRecord[],
        tdxLiveByStationId: {} as Record<
          string,
          { availableSpaces: number; totalSpaces: number; updatedAt: string | null }
        >,
        sources: [] as string[],
      }));

      const usedLiveIds = new Set<string>();
      const enrichedStations = staticEvResult.stations.map((st) => {
        const tdxMatch = live.tdxLiveByStationId[st.id];
        if (tdxMatch) {
          return {
            ...st,
            availableSpaces: tdxMatch.availableSpaces,
            totalSpaces: st.totalSpaces ?? tdxMatch.totalSpaces,
            availabilityUpdatedAt: tdxMatch.updatedAt,
            availabilitySource: 'TDX 即時充電樁',
          };
        }
        const stNorm = normalizeParkingNameForDedup(st.name);
        let bestMatch: ServerEvRealtimeRecord | null = null;
        let bestDist = Infinity;
        for (const cand of live.items) {
          const dist = haversineMeters(st.lat, st.lng, cand.lat, cand.lng);
          if (dist > 140) continue;
          const candNorm = normalizeParkingNameForDedup(cand.name);
          const nameOverlap =
            stNorm.length >= 2 &&
            candNorm.length >= 2 &&
            (stNorm === candNorm || stNorm.includes(candNorm) || candNorm.includes(stNorm));
          if ((dist <= 65 || nameOverlap) && dist < bestDist) {
            bestDist = dist;
            bestMatch = cand;
          }
        }
        if (bestMatch) {
          usedLiveIds.add(bestMatch.id);
          return {
            ...st,
            availableSpaces: bestMatch.availableSpaces,
            totalSpaces: bestMatch.totalSpaces ?? st.totalSpaces,
            availabilityUpdatedAt: bestMatch.updatedAt,
            availabilitySource: bestMatch.source,
            chargingRate: st.chargingRate ?? bestMatch.chargingRate ?? null,
            parkingRate: st.parkingRate ?? bestMatch.parkingRate ?? null,
          };
        }
        return st;
      });

      // Add nearby live EV lots that weren't in static TDX EV stations
      for (const cand of live.items) {
        if (usedLiveIds.has(cand.id)) continue;
        const dist = Math.round(haversineMeters(lat, lng, cand.lat, cand.lng));
        if (dist > radius) continue;
        enrichedStations.push({
          id: cand.id,
          name: cand.name,
          brandName: cand.source,
          address: cand.address,
          lat: cand.lat,
          lng: cand.lng,
          distanceMeters: dist,
          chargingAvailabilityId: null,
          connectors: [],
          chargingRate: cand.chargingRate ?? null,
          parkingRate: cand.parkingRate ?? null,
          serviceTime: null,
          floors: null,
          totalSpaces: cand.totalSpaces,
          availableSpaces: cand.availableSpaces,
          availabilityUpdatedAt: cand.updatedAt,
          availabilitySource: cand.source,
        });
      }

      enrichedStations.sort((a, b) => a.distanceMeters - b.distanceMeters);
      res.json({
        stations: enrichedStations.slice(0, limit),
        meta: {
          ...staticEvResult.meta,
          realtimeEnriched: live.sources.length > 0,
          realtimeSource: live.sources.length > 0 ? live.sources.join(' / ') : undefined,
        },
      });
      return;
    }

    // 2. Fallback to TomTom API when TDX static EV JSON is unavailable
    const apiKey = (process.env.TOMTOM_API_KEY || '').trim();
    if (!apiKey) {
      res.status(503).json({
        code: 'TOMTOM_API_KEY_MISSING',
        error: '目前暫時無法取得充電站資料，請稍後再試。',
      });
      return;
    }

    const todayUtc = syncEvDailyCounters();
    if (evQuotaExhaustedDayKey === todayUtc || evUpstreamDailyCount >= EV_DAILY_UPSTREAM_LIMIT) {
      const issueReported = await markEvDailyQuotaExhausted('伺服端每日充電站額度已達保護上限');
      res.status(429).json({
        code: 'TOMTOM_DAILY_BUDGET_REACHED',
        limitReached: true,
        issueReported,
        error: '今日充電站圖資查詢額度已達上限，已隱藏充電站按鈕並記錄回報。',
      });
      return;
    }

    const clientIp = String(req.ip || req.socket.remoteAddress || 'unknown');
    const now = Date.now();
    if (evRateLimits.size > 2000) {
      for (const [ip, timestamps] of evRateLimits.entries()) {
        const active = timestamps.filter((ts) => now - ts < 60_000);
        if (active.length === 0) {
          evRateLimits.delete(ip);
        } else {
          evRateLimits.set(ip, active);
        }
      }
      if (evRateLimits.size > 5000) {
        const oldestIp = evRateLimits.keys().next().value;
        if (oldestIp) evRateLimits.delete(oldestIp);
      }
    }
    const recentClientCalls = (evRateLimits.get(clientIp) ?? []).filter((ts) => now - ts < 60_000);
    if (recentClientCalls.length >= 25) {
      res.status(429).json({ error: '充電站查詢過於頻繁，請稍候再試。' });
      return;
    }
    recentClientCalls.push(now);
    evRateLimits.set(clientIp, recentClientCalls);

    const gridLat = (Math.round(lat * 250) / 250).toFixed(3);
    const gridLng = (Math.round(lng * 250) / 250).toFixed(3);
    const radiusBucket = Math.ceil(radius / 1000) * 1000;
    const cacheKey = `${gridLat},${gridLng}:${radiusBucket}:${limit}`;
    const attribution = `© 1992–${new Date().getUTCFullYear()} TomTom. All rights reserved.`;

    const sendEvPayload = (
      entry: { stations: CachedEvStationRecord[]; radiusMeters: number; fetchedAt: string },
      cached: boolean
    ) => {
      const stations = entry.stations
        .map((st) => ({
          ...st,
          distanceMeters: Math.round(haversineMeters(lat, lng, st.lat, st.lng)),
        }))
        .sort((a, b) => a.distanceMeters - b.distanceMeters);

      res.json({
        stations,
        meta: {
          source: 'tomtom',
          attribution,
          cached,
          fetchedAt: entry.fetchedAt,
          radiusMeters: entry.radiusMeters,
        },
      });
    };

    const cachedEntry = evStationsCache.get(cacheKey);
    if (cachedEntry && cachedEntry.expiresAt > now) {
      evStationsCache.delete(cacheKey);
      evStationsCache.set(cacheKey, cachedEntry);
      sendEvPayload(cachedEntry, true);
      return;
    }

    let pending = evStationsInFlight.get(cacheKey);
    if (!pending) {
      if (evUpstreamDailyCount >= EV_DAILY_UPSTREAM_LIMIT) {
        const issueReported = await markEvDailyQuotaExhausted('伺服端每日充電站額度已達保護上限');
        res.status(429).json({
          code: 'TOMTOM_DAILY_BUDGET_REACHED',
          limitReached: true,
          issueReported,
          error: '今日充電站圖資查詢額度已達上限，已隱藏充電站按鈕並記錄回報。',
        });
        return;
      }

      evUpstreamDailyCount += 1;
      pending = (async () => {
        const searchUrl = new URL('https://api.tomtom.com/search/2/nearbySearch/.json');
        searchUrl.searchParams.set('lat', gridLat);
        searchUrl.searchParams.set('lon', gridLng);
        searchUrl.searchParams.set('radius', String(radiusBucket));
        searchUrl.searchParams.set('categorySet', '7309');
        searchUrl.searchParams.set('limit', String(limit));
        searchUrl.searchParams.set('language', 'zh-TW');
        searchUrl.searchParams.set('key', apiKey);

        const upstreamResp = await fetch(searchUrl.toString(), {
          headers: {
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(8000),
        });

        if (!upstreamResp.ok) {
          if (upstreamResp.status === 401 || upstreamResp.status === 403) {
            throw Object.assign(new Error('TomTom API 金鑰驗證失敗或權限不足'), { statusCode: 502 });
          }
          if (upstreamResp.status === 429) {
            const issueReported = await markEvDailyQuotaExhausted('TomTom 上游 API 回傳 HTTP 429 配額已滿');
            throw Object.assign(new Error('今日充電站查詢配額已達上限，已自動隱藏充電站按鈕並回報'), {
              statusCode: 429,
              code: 'TOMTOM_UPSTREAM_QUOTA_REACHED',
              limitReached: true,
              issueReported,
            });
          }
          throw Object.assign(new Error(`充電站服務暫時異常 (${upstreamResp.status})`), { statusCode: 502 });
        }

        const payload = (await upstreamResp.json()) as {
          results?: Array<{
            id?: string;
            poi?: {
              name?: string;
              brands?: Array<{ name?: string }>;
            };
            address?: {
              freeformAddress?: string;
              municipality?: string;
              countrySubdivision?: string;
            };
            position?: { lat?: number; lon?: number };
            chargingPark?: {
              connectors?: Array<{
                connectorType?: string;
                ratedPowerKW?: number;
                currentType?: string;
              }>;
            };
            dataSources?: {
              chargingAvailability?: { id?: string };
            };
          }>;
        };

        const seenIds = new Set<string>();
        const parsedStations: CachedEvStationRecord[] = [];
        for (const item of payload.results ?? []) {
          const stLat = Number(item.position?.lat);
          const stLng = Number(item.position?.lon);
          const name = String(item.poi?.name ?? '').trim();
          if (!name || !Number.isFinite(stLat) || !Number.isFinite(stLng)) {
            continue;
          }
          const stationId =
            String(item.id ?? '').trim() || `tomtom-${stLat.toFixed(5)}-${stLng.toFixed(5)}`;
          if (seenIds.has(stationId)) continue;
          seenIds.add(stationId);

          const rawBrands = item.poi?.brands ?? [];
          const brandName =
            rawBrands
              .map((b) => String(b.name ?? '').trim())
              .find((b) => b.length > 0) ?? null;

          const address =
            String(item.address?.freeformAddress ?? '').trim() ||
            [item.address?.countrySubdivision, item.address?.municipality]
              .filter(Boolean)
              .join('') ||
            '充電站位置';

          const seenConnectors = new Set<string>();
          const connectors: EvConnectorPayload[] = [];
          for (const conn of item.chargingPark?.connectors ?? []) {
            const rawType = String(conn.connectorType ?? '').trim();
            if (!rawType) continue;
            const ratedPowerKW =
              typeof conn.ratedPowerKW === 'number' && Number.isFinite(conn.ratedPowerKW) && conn.ratedPowerKW > 0
                ? Math.round(conn.ratedPowerKW * 10) / 10
                : null;
            const currentType =
              typeof conn.currentType === 'string' && conn.currentType.trim()
                ? conn.currentType.trim().toUpperCase()
                : null;
            const dedupeKey = `${rawType}:${ratedPowerKW ?? ''}:${currentType ?? ''}`;
            if (seenConnectors.has(dedupeKey)) continue;
            seenConnectors.add(dedupeKey);
            connectors.push({
              connectorType: rawType,
              label: formatTomTomConnectorLabel(rawType),
              ratedPowerKW,
              currentType,
            });
          }

          const availId = String(item.dataSources?.chargingAvailability?.id ?? '').trim() || null;

          parsedStations.push({
            id: `ev-${stationId}`,
            name,
            brandName,
            address,
            lat: stLat,
            lng: stLng,
            chargingAvailabilityId: availId,
            connectors,
          });
        }

        const result = {
          stations: parsedStations,
          radiusMeters: radiusBucket,
          fetchedAt: new Date().toISOString(),
        };
        setCachedEvStations(cacheKey, result);
        return result;
      })();

      evStationsInFlight.set(cacheKey, pending);
    }

    try {
      const freshEntry = await pending;
      sendEvPayload(freshEntry, false);
    } catch (err) {
      const errObj =
        typeof err === 'object' && err !== null
          ? (err as { statusCode?: number; code?: string; limitReached?: boolean; issueReported?: boolean })
          : {};
      if (errObj.limitReached) {
        res.status(429).json({
          code: errObj.code || 'TOMTOM_UPSTREAM_QUOTA_REACHED',
          limitReached: true,
          issueReported: Boolean(errObj.issueReported),
          error: err instanceof Error ? err.message : '今日充電站查詢配額已達上限。',
        });
        return;
      }
      if (cachedEntry) {
        sendEvPayload(cachedEntry, true);
        return;
      }
      const statusCode = Number(errObj.statusCode) || 502;
      const safeMessage = err instanceof Error ? err.message : '無法取得充電站站點資料';
      res.status(statusCode === 429 ? 429 : 502).json({ error: safeMessage });
    } finally {
      evStationsInFlight.delete(cacheKey);
    }
  });

  const reportRateLimits = new Map<string, number[]>();
  const ALLOWED_REPORT_CATEGORIES = new Set([
    '車位數量/更新異常',
    '收費或設備資訊有誤',
    '定位/地圖顯示異常',
    '導航路線問題',
    '其他建議與問題',
    '廣告播放異常',
    '充電站額度上限',
    '其他問題',
  ]);
  const sanitizeIssueField = (raw: unknown, maxLen: number): string => {
    if (typeof raw !== 'string') return '';
    return raw
      .replace(/[\r\n]+/g, ' ')
      .replace(/[<>`@]/g, '')
      .trim()
      .slice(0, maxLen);
  };

  app.post('/api/report', async (req, res) => {
    const clientIp = String(req.ip || req.socket.remoteAddress || 'unknown');
    const now = Date.now();
    if (reportRateLimits.size > 2000) {
      for (const [ip, timestamps] of reportRateLimits.entries()) {
        const active = timestamps.filter((ts) => now - ts < 60_000);
        if (active.length === 0) {
          reportRateLimits.delete(ip);
        } else {
          reportRateLimits.set(ip, active);
        }
      }
      if (reportRateLimits.size > 5000) {
        const oldestIp = reportRateLimits.keys().next().value;
        if (oldestIp) reportRateLimits.delete(oldestIp);
      }
    }
    const recent = (reportRateLimits.get(clientIp) ?? []).filter((ts) => now - ts < 60_000);
    if (recent.length >= 5) {
      res.status(429).json({ error: '回報次數過於頻繁，請稍候再試。' });
      return;
    }
    recent.push(now);
    reportRateLimits.set(clientIp, recent);

    const body = (req.body ?? {}) as {
      category?: unknown;
      description?: unknown;
      contactInfo?: unknown;
      cityName?: unknown;
      cityCode?: unknown;
      lat?: unknown;
      lng?: unknown;
      originLabel?: unknown;
    };

    const rawCategory = sanitizeIssueField(body.category, 40);
    const category = ALLOWED_REPORT_CATEGORIES.has(rawCategory) ? rawCategory : '其他問題';
    const description =
      typeof body.description === 'string'
        ? body.description.replace(/[<>]/g, '').trim().slice(0, 2000)
        : '';
    const contactInfo = sanitizeIssueField(body.contactInfo, 120);

    if (description.length < 4) {
      res.status(400).json({ error: '請輸入至少 4 個字的問題描述。' });
      return;
    }

    const cityName = sanitizeIssueField(body.cityName, 40);
    const cityCode = sanitizeIssueField(body.cityCode, 40);
    const originLabel = sanitizeIssueField(body.originLabel, 80);
    const lat = Number(body.lat);
    const lng = Number(body.lng);
    const coordText =
      Number.isFinite(lat) &&
      lat >= -90 &&
      lat <= 90 &&
      Number.isFinite(lng) &&
      lng >= -180 &&
      lng <= 180
        ? `${lat.toFixed(5)}, ${lng.toFixed(5)}`
        : '未提供';

    const issueTitle = `[問題回報] ${category}${cityName ? ` - ${cityName}` : ''}`;
    const safeDesc = description.replace(/```/g, 'ˋˋˋ').replace(/@/g, '＠');
    const issueBody = [
      `### 問題類型`,
      category,
      '',
      `### 問題描述`,
      safeDesc,
      '',
      `### 環境與位置資訊`,
      `- **縣市**：${cityName || '未知'}${cityCode ? ` (\`${cityCode}\`)` : ''}`,
      `- **起點名稱**：${originLabel || '未指定'}`,
      `- **地圖中心座標**：\`${coordText}\``,
      `- **聯絡方式（選填）**：${contactInfo || '未提供'}`,
      `- **回報時間**：${new Date().toISOString()}`,
    ].join('\n');

    const result = await createGitHubIssueIfConfigured({
      title: issueTitle,
      body: issueBody,
      labels: ['問題回報', category],
    });

    if (result.ok) {
      if (result.createdIssue) {
        res.json({
          ok: true,
          createdIssue: true,
          issueNumber: result.issueNumber,
        });
      } else {
        res.json({
          ok: true,
          createdIssue: false,
          issueUrl: result.issueUrl,
          issueBody: result.issueBody,
        });
      }
      return;
    }

    res.status(result.statusCode).json({ error: result.message });
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  // Serve pre-generated static TDX JSON files directly in both dev & prod (404 JSON if absent, never SPA HTML)
  app.use('/data/tdx', (req, res, next) => {
    const origin = req.headers.origin;
    const hostHeader = typeof req.headers.host === 'string' ? req.headers.host : undefined;
    if (origin && isTrustedOrigin(origin, hostHeader)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    if (req.path === '/manifest.json') {
      res.setHeader('Cache-Control', 'no-cache');
    }
    next();
  });
  app.use(
    '/data/tdx',
    express.static(path.resolve(__dirname, 'public', 'data', 'tdx'), {
      maxAge: '10m',
      setHeaders: (res, filePath) => {
        if (path.basename(filePath) === 'manifest.json') {
          res.setHeader('Cache-Control', 'no-cache');
        }
      },
    })
  );
  app.use(
    '/data/tdx',
    express.static(path.resolve(__dirname, 'dist', 'data', 'tdx'), {
      maxAge: '10m',
      setHeaders: (res, filePath) => {
        if (path.basename(filePath) === 'manifest.json') {
          res.setHeader('Cache-Control', 'no-cache');
        }
      },
    })
  );
  app.get('/data/tdx/manifest.json', async (_req, res) => {
    const remoteBase = getRemoteTdxStaticBaseUrl();
    if (!remoteBase) {
      res.status(404).json({ error: 'Static TDX manifest not found.' });
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REMOTE_TDX_MANIFEST_TIMEOUT_MS);
    try {
      const upstream = await fetch(`${remoteBase}/manifest.json`, {
        headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
        signal: controller.signal,
      });
      if (!upstream.ok) {
        res.status(404).json({ error: 'Static TDX manifest not found.' });
        return;
      }
      const text = await upstream.text();
      if (!text.trimStart() || text.trimStart().startsWith('<')) {
        res.status(404).json({ error: 'Static TDX manifest not found.' });
        return;
      }
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.status(200).send(text);
    } catch {
      res.status(404).json({ error: 'Static TDX manifest not found.' });
    } finally {
      clearTimeout(timer);
    }
  });
  app.get('/data/tdx/:city/:filename', async (req, res) => {
    const city = String(req.params.city ?? '').trim();
    const filename = String(req.params.filename ?? '').trim();
    const remoteBase = getRemoteTdxStaticBaseUrl();
    if (!remoteBase || !isAllowedTdxStaticScope(city) || !ALLOWED_TDX_STATIC_FILENAMES.has(filename)) {
      res.status(404).json({ error: 'Static TDX JSON file not found.' });
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REMOTE_TDX_JSON_TIMEOUT_MS);
    try {
      const upstream = await fetch(`${remoteBase}/${encodeURIComponent(city)}/${filename}`, {
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!upstream.ok) {
        res.status(404).json({ error: 'Static TDX JSON file not found.' });
        return;
      }
      const text = await upstream.text();
      if (!text.trimStart() || text.trimStart().startsWith('<')) {
        res.status(404).json({ error: 'Static TDX JSON file not found.' });
        return;
      }
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=600');
      res.status(200).send(text);
    } catch {
      res.status(404).json({ error: 'Static TDX JSON file not found.' });
    } finally {
      clearTimeout(timer);
    }
  });
  app.use('/data/tdx', (_req, res) => {
    res.status(404).json({ error: 'Static TDX JSON file not found.' });
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
      plugins: [
        {
          name: 'disable-hmr-client-ws',
          transform(code, id) {
            if (id.includes('vite/dist/client/client.mjs')) {
              return code.replace(
                /let wsTransport = createWebSocketModuleRunnerTransport\(\{[\s\S]*?pingInterval:\s*hmrTimeout\s*\}\);/,
                'let wsTransport = { async connect() {}, async disconnect() {}, send() {} };'
              );
            }
          },
        },
      ],
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const port = Number(process.env.PORT) || 3000;
  app.listen(port, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${port}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
