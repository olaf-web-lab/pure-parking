import type {
  NearestParkingResponse,
  OnStreetSegmentGeometryItem,
  OnStreetStallItem,
  OnStreetViewportResponse,
  ParkingDataMode,
  ParkingDataSource,
  ParkingFilterType,
  ParkingSpotFacilities,
  ParkingSpotItem,
} from '../types/parking';
import { isCapacitorNative } from './api';
import {
  canDirectFetchCity,
  clientHttpRequest,
  clientRequestJson,
  extractCookiePairsFromSetCookie,
} from './directHttp';
import { loadClientTdxOffStreetCarParks } from './tdxStaticJson';

interface CacheEntry<T> {
  data: T;
  expiresAt: number;
}

function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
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

function mergeFacilities(
  ...items: Array<ParkingSpotFacilities | undefined | null>
): ParkingSpotFacilities | undefined {
  const merged: ParkingSpotFacilities = {};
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

function normalizeTaiwanLocalIso(raw?: string | null): string | null {
  const s = (raw ?? '').trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/.test(s) && !/[Zz]|[+-]\d{2}:\d{2}$/.test(s)) {
    return `${s.replace(' ', 'T')}+08:00`;
  }
  return s;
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

// ==========================================
// NLSC Landmarks (Native Direct Auxiliary Fusion)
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

async function fetchCityNlscLandmarksDirect(city: string): Promise<NlscParkingLandmark[]> {
  // On browser web, maps.nlsc.gov.tw does not expose CORS headers; only fetch natively.
  if (!isCapacitorNative()) {
    return [];
  }
  const nlscMeta = CITY_TO_NLSC_COUNTRY[city];
  if (!nlscMeta) return [];

  const cached = nlscLandmarksCache.get(city);
  if (cached) return cached;
  const inFlight = nlscLandmarksInFlight.get(city);
  if (inFlight) return inFlight;

  const promise = (async (): Promise<NlscParkingLandmark[]> => {
    const body = new URLSearchParams({
      type: '9960204',
      country: nlscMeta.code,
    }).toString();

    const resp = await clientHttpRequest({
      url: NLSC_LANDMARK_QUERY_URL,
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        Referer: 'https://maps.nlsc.gov.tw/T09/mapshow.action',
        Accept: 'text/html, */*; q=0.01',
      },
      body,
      timeoutMs: 5000,
    });

    if (!resp.ok || (!resp.text.includes('flytopos') && !resp.text.includes('地標檢索共'))) {
      return [];
    }

    const pattern =
      /flytopos\(\s*'landmark'\s*,\s*'([^']+)'\s*,\s*'([^']+)'\s*,\s*'[^']*'\s*,\s*'([^']*)'\s*\)/g;
    const dedup = new Map<string, NlscParkingLandmark>();
    const codePrefix = nlscMeta.code.toLowerCase();
    let idx = 0;
    for (const match of resp.text.matchAll(pattern)) {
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
  } catch {
    return [];
  } finally {
    nlscLandmarksInFlight.delete(city);
  }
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
    if (dist <= 35) return true;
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

function computeFusedNearestPayload(params: {
  lat: number;
  lng: number;
  wantOffStreet: boolean;
  officialSpots: ParkingSpotItem[];
  officialMeta: {
    city: string;
    filter: ParkingFilterType;
    totalOffStreetWithData: number;
    totalOnStreetWithData: number;
    onStreetAvailableInCity: boolean;
    dataSource: ParkingDataSource;
    dataMode?: ParkingDataMode;
    fetchedAt: string;
  };
  nlscLandmarks: NlscParkingLandmark[];
  preferRealtimeOverStatic?: boolean;
}): NearestParkingResponse {
  const {
    lat,
    lng,
    wantOffStreet,
    officialSpots,
    officialMeta,
    nlscLandmarks,
    preferRealtimeOverStatic = false,
  } = params;

  const dedupedOfficial: ParkingSpotItem[] = [];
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

  const nlscSpots: ParkingSpotItem[] = [];
  if (wantOffStreet) {
    for (const lm of nlscLandmarks) {
      if (isDuplicateOfOfficialOffStreet(lm, officialOffStreetForDedup)) continue;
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
  const scoreOf = (spot: ParkingSpotItem): number => {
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

  const dataMode: ParkingDataMode =
    topFive.length === 0
      ? officialMeta.dataMode ?? 'realtime'
      : hasRealtime && hasStatic
        ? 'mixed'
        : hasRealtime
          ? 'realtime'
          : 'static';

  const dataSource: ParkingDataSource =
    !hasOfficialInTop && hasNlscInTop ? 'nlsc' : officialMeta.dataSource;

  return {
    spots: topFive,
    meta: {
      city: officialMeta.city,
      filter: officialMeta.filter,
      totalOffStreetWithData:
        officialMeta.totalOffStreetWithData > 0
          ? officialMeta.totalOffStreetWithData
          : nlscLandmarks.length,
      totalOnStreetWithData: officialMeta.totalOnStreetWithData,
      onStreetAvailableInCity: officialMeta.onStreetAvailableInCity,
      dataSource,
      dataMode,
      nlscSupplemented: hasOfficialInTop && hasNlscInTop,
      fetchedAt: officialMeta.fetchedAt,
    },
  };
}

// ==========================================
// 1. Kaohsiung Direct (kpp.tbkc.gov.tw)
// ==========================================
const KAOHSIUNG_BASE = 'https://kpp.tbkc.gov.tw';

interface ParsedKhLot {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  availableSpaces: number;
  totalSpaces: number | null;
  fareDescription: string;
  serviceStatus: string;
  facilities?: ParkingSpotFacilities;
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

let khLotsCache: CacheEntry<{ lots: ParsedKhLot[]; fetchedAt: string }> | null = null;
let khLotsInFlight: Promise<{ lots: ParsedKhLot[]; fetchedAt: string }> | null = null;
let khSmartCache: CacheEntry<ParsedKhSmartStall[]> | null = null;
let khSmartLastGood: ParsedKhSmartStall[] | null = null;
let khSmartInFlight: Promise<ParsedKhSmartStall[]> | null = null;
let khRoadMemoCache: CacheEntry<Map<string, string>> | null = null;
let khRoadMemoInFlight: Promise<Map<string, string>> | null = null;

async function postKaohsiungJson(endpoint: string, timeoutMs = 15000): Promise<unknown> {
  return clientRequestJson(
    {
      url: `${KAOHSIUNG_BASE}${endpoint}`,
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: '{}',
      timeoutMs,
    },
    '高雄停車服務 API 回應錯誤'
  );
}

async function fetchKaohsiungLotsDirect(forceRefresh = false) {
  if (!forceRefresh && khLotsCache && khLotsCache.expiresAt > Date.now()) {
    return khLotsCache.data;
  }
  if (khLotsInFlight) return khLotsInFlight;

  khLotsInFlight = (async () => {
    const payload = (await postKaohsiungJson('/ParkingLocation/ParkingLotPost', 15000)) as {
      parkingLots?: unknown;
    };
    const groups = Array.isArray(payload?.parkingLots) ? payload.parkingLots : [];
    const rawRows: Array<Record<string, unknown>> = [];
    for (const grp of groups) {
      if (Array.isArray(grp)) {
        for (const item of grp) {
          if (item && typeof item === 'object') rawRows.push(item as Record<string, unknown>);
        }
      } else if (grp && typeof grp === 'object') {
        rawRows.push(grp as Record<string, unknown>);
      }
    }

    const byId = new Map<string, ParsedKhLot>();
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
      if (avail <= 0) continue;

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
        detectFacilitiesFromTexts(row.memo as string | undefined, chargeway)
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

    const snapshot = {
      lots: Array.from(byId.values()),
      fetchedAt: new Date().toISOString(),
    };
    if (snapshot.lots.length > 0) {
      khLotsCache = { data: snapshot, expiresAt: Date.now() + 30 * 1000 };
    }
    return snapshot;
  })();

  try {
    return await khLotsInFlight;
  } finally {
    khLotsInFlight = null;
  }
}

async function fetchKaohsiungRoadMemoDirect(): Promise<Map<string, string>> {
  if (khRoadMemoCache && khRoadMemoCache.expiresAt > Date.now()) {
    return khRoadMemoCache.data;
  }
  if (khRoadMemoInFlight) return khRoadMemoInFlight;

  khRoadMemoInFlight = (async () => {
    const payload = await postKaohsiungJson('/ParkingLocation/RoadSideParkingPost', 12000);
    const rows = Array.isArray(payload)
      ? payload.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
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
      khRoadMemoCache = { data: memoMap, expiresAt: Date.now() + 5 * 60 * 1000 };
    }
    return memoMap;
  })();

  try {
    return await khRoadMemoInFlight;
  } finally {
    khRoadMemoInFlight = null;
  }
}

async function fetchKaohsiungSmartDirect(forceRefresh = false): Promise<ParsedKhSmartStall[]> {
  if (!forceRefresh && khSmartCache && khSmartCache.expiresAt > Date.now()) {
    return khSmartCache.data;
  }
  if (khSmartInFlight) return khSmartInFlight;

  khSmartInFlight = (async () => {
    const [payload, memoMap] = await Promise.all([
      postKaohsiungJson('/ParkingLocation/SmartParkingFacilitiesPost', 30000),
      fetchKaohsiungRoadMemoDirect().catch(() => new Map<string, string>()),
    ]);
    const rawRows = Array.isArray(payload)
      ? payload.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
      : [];

    const byId = new Map<string, ParsedKhSmartStall>();
    for (const row of rawRows) {
      const machidType = Number(row.machidType);
      const upflag = Number(row.upflag);
      if (machidType === 2 || upflag === 4) continue;

      const id = String(row.sitNum ?? '').trim();
      const pos = row.position as { latitude?: unknown; longitude?: unknown } | undefined;
      const lat = Number(pos?.latitude ?? row.gpsYra);
      const lng = Number(pos?.longitude ?? row.gpsXra);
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

      const dt = String(row.usenowdt ?? '').trim();
      const tm = String(row.usenowtm ?? '').trim();
      const updatedAt =
        /^\d{8}$/.test(dt) && /^\d{4}$/.test(tm)
          ? `${dt.slice(0, 4)}-${dt.slice(4, 6)}-${dt.slice(6, 8)} ${tm.slice(0, 2)}:${tm.slice(2, 4)}`
          : null;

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
          updatedAt,
        });
      }
    }

    const parsed = Array.from(byId.values());
    if (parsed.length > 0) {
      khSmartLastGood = parsed;
      khSmartCache = { data: parsed, expiresAt: Date.now() + 45 * 1000 };
    }
    return parsed;
  })();

  try {
    return await khSmartInFlight;
  } catch (err) {
    if (khSmartLastGood && khSmartLastGood.length > 0) {
      return khSmartLastGood;
    }
    throw err;
  } finally {
    khSmartInFlight = null;
  }
}

// ==========================================
// 2. Taoyuan Direct (tcintgr.tycg.gov.tw, CORS-enabled)
// ==========================================
const TAOYUAN_API_BASE = 'https://tcintgr.tycg.gov.tw/cptapi/Other/api';
const TAOYUAN_PUBLIC_TOKEN_QUERY = '$token=FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF';
const TAOYUAN_WHOLE_BOUNDS = {
  rightTopPoint: '121.7 25.3',
  leftBottomPoint: '120.8 24.5',
};

interface ParsedTaoyuanLot {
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
  facilities?: ParkingSpotFacilities;
  availableFacilities?: ParkingSpotFacilities;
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
  displayName: string;
  lat: number;
  lng: number;
  totalCount: number;
  surplusCount: number;
  fareDescription: string;
  updatedAt: string | null;
  stalls: ParsedTaoyuanStall[];
}

let tyOffCache: CacheEntry<ParsedTaoyuanLot[]> | null = null;
let tyOffInFlight: Promise<ParsedTaoyuanLot[]> | null = null;
let tyOnCache: CacheEntry<ParsedTaoyuanRoad[]> | null = null;
let tyOnInFlight: Promise<ParsedTaoyuanRoad[]> | null = null;
let tyRoadSideAreaCache: CacheEntry<ParsedTaoyuanRoadSideArea[]> | null = null;
let tyRoadSideAreaInFlight: Promise<ParsedTaoyuanRoadSideArea[]> | null = null;

function cleanTaoyuanFeeText(raw: unknown, fallback: string): string {
  const cleaned = String(raw ?? '')
    .replace(/\r?\n+/g, ' ')
    .replace(/,+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || fallback;
}

async function postTaoyuanJsonDirect(
  endpoint: string,
  body: Record<string, unknown>,
  timeoutMs = 12000
): Promise<unknown> {
  return clientRequestJson(
    {
      url: `${TAOYUAN_API_BASE}${endpoint}?${TAOYUAN_PUBLIC_TOKEN_QUERY}`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
      timeoutMs,
    },
    '桃園輕鬆GO API 回應錯誤'
  );
}

async function fetchTaoyuanOffStreetDirect(forceRefresh = false): Promise<ParsedTaoyuanLot[]> {
  if (!forceRefresh && tyOffCache && tyOffCache.expiresAt > Date.now()) {
    return tyOffCache.data;
  }
  if (tyOffInFlight) return tyOffInFlight;

  tyOffInFlight = (async () => {
    let payload: unknown;
    try {
      payload = await postTaoyuanJsonDirect(
        '/getRectangleParkingOutInfo',
        TAOYUAN_WHOLE_BOUNDS,
        12000
      );
    } catch {
      payload = await clientRequestJson(
        {
          url: 'https://tcc.tycg.gov.tw/atisapi/DataJson/GetParkingOutList',
          method: 'GET',
          headers: { Accept: 'application/json' },
          timeoutMs: 12000,
        },
        '桃園輕鬆GO 停車場清單 API 回應錯誤'
      );
    }
    const rawRows = Array.isArray(payload)
      ? payload.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
      : [];

    const byId = new Map<string, ParsedTaoyuanLot>();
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
      const fareDescription = cleanTaoyuanFeeText(row.PayGuide, '依桃園市停車場公告費率計費');
      const updatedAt =
        typeof row.UpdateTime === 'string' && row.UpdateTime.trim() ? row.UpdateTime.trim() : null;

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
          facilities: mergeFacilities(
            { charging: (chargingAvailableSpaces ?? 0) > 0 },
            detectFacilitiesFromTexts(
              name,
              row.Introduction as string | undefined,
              row.PayGuide as string | undefined
            )
          ),
          availableFacilities: normalizeFacilities({
            charging: (chargingAvailableSpaces ?? 0) > 0,
          }),
        });
      }
    }

    const parsed = Array.from(byId.values());
    if (parsed.length > 0) {
      tyOffCache = { data: parsed, expiresAt: Date.now() + 30 * 1000 };
    }
    return parsed;
  })();

  try {
    return await tyOffInFlight;
  } finally {
    tyOffInFlight = null;
  }
}

async function fetchTaoyuanRoadSideAreaDirect(
  forceRefresh = false
): Promise<ParsedTaoyuanRoadSideArea[]> {
  if (!forceRefresh && tyRoadSideAreaCache && tyRoadSideAreaCache.expiresAt > Date.now()) {
    return tyRoadSideAreaCache.data;
  }
  if (tyRoadSideAreaInFlight) return tyRoadSideAreaInFlight;

  tyRoadSideAreaInFlight = (async () => {
    const payload = await clientRequestJson(
      {
        url: `https://tcintgr.tycg.gov.tw/cptapi/Parking/api/ParkingRoadSideInfoArea?$format=json&${TAOYUAN_PUBLIC_TOKEN_QUERY}`,
        method: 'GET',
        headers: { Accept: 'application/json' },
        timeoutMs: 12000,
      },
      '桃園輕鬆GO 路邊停車區域 API 回應錯誤'
    );
    const rows = Array.isArray(payload)
      ? payload.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
      : [];

    const byKey = new Map<string, ParsedTaoyuanRoadSideArea>();
    for (const row of rows) {
      const roadId = String(row.RoadId ?? '').trim();
      const roadName = String(row.RoadName ?? '').trim();
      const areaName = String(row.AreaName ?? '').trim();
      const avail = Number(row.LaveCnt);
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
      tyRoadSideAreaCache = { data: parsed, expiresAt: Date.now() + 30 * 1000 };
    }
    return parsed;
  })();

  try {
    return await tyRoadSideAreaInFlight;
  } finally {
    tyRoadSideAreaInFlight = null;
  }
}

async function fetchTaoyuanOnStreetDirect(forceRefresh = false): Promise<ParsedTaoyuanRoad[]> {
  if (!forceRefresh && tyOnCache && tyOnCache.expiresAt > Date.now()) {
    return tyOnCache.data;
  }
  if (tyOnInFlight) return tyOnInFlight;

  tyOnInFlight = (async () => {
    const payload = await postTaoyuanJsonDirect(
      '/getRectangleParkingSpotInfo',
      {
        ...TAOYUAN_WHOLE_BOUNDS,
        gdTypes: ['01', '02', '03', '04', '05', '06', '07'],
      },
      15000
    );
    const rawRows = Array.isArray(payload)
      ? payload.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
      : [];

    const byRoadId = new Map<string, ParsedTaoyuanRoad>();
    for (const row of rawRows) {
      const rdId = String(row.RdId ?? '').trim();
      const roadName = String(row.RoadName ?? '').trim();
      if (!rdId || !roadName) continue;

      const roadBegin = String(row.RoadBegin ?? '').trim();
      const roadEnd = String(row.RoadEnd ?? '').trim();
      const displayName = roadBegin && roadEnd ? `${roadName}(${roadBegin}-${roadEnd})` : roadName;
      const roadFare = cleanTaoyuanFeeText(row.FeeSchedule, '依桃園市路邊停車公告費率計費');
      const updatedAt =
        typeof row.UpdateTime === 'string' && row.UpdateTime.trim() ? row.UpdateTime.trim() : null;

      const rawStalls = Array.isArray(row.spotDatas)
        ? row.spotDatas.filter((x): x is Record<string, unknown> =>
            Boolean(x && typeof x === 'object')
          )
        : [];
      const stalls: ParsedTaoyuanStall[] = [];
      const seenStallIds = new Set<string>();

      for (const s of rawStalls) {
        const gdId = String(s.GdId ?? '').trim();
        const sLat = Number(s.Latitude);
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

      const coord = row.Coordinate as { Latitude?: unknown; Longitude?: unknown } | undefined;
      const coordLat = Number(coord?.Latitude);
      const coordLng = Number(coord?.Longitude);
      const hasValidRoadCoord =
        Number.isFinite(coordLat) &&
        Number.isFinite(coordLng) &&
        coordLat >= 24.5 &&
        coordLat <= 25.3 &&
        coordLng >= 120.8 &&
        coordLng <= 121.7;

      const centerLat = hasValidRoadCoord ? coordLat : stalls[0]?.lat;
      const centerLng = hasValidRoadCoord ? coordLng : stalls[0]?.lng;
      if (centerLat === undefined || centerLng === undefined) continue;

      const totalRaw = Number(row.TotalCount);
      const surplusRaw = Number(row.SurplusCount);
      const availableFromStalls = stalls.filter((st) => st.status === 'available').length;

      if (!byRoadId.has(rdId)) {
        byRoadId.set(rdId, {
          rdId,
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
      tyOnCache = { data: parsed, expiresAt: Date.now() + 45 * 1000 };
    }
    return parsed;
  })();

  try {
    return await tyOnInFlight;
  } finally {
    tyOnInFlight = null;
  }
}

// ==========================================
// 3. Changhua Direct (chpark.chcg.gov.tw)
// ==========================================
const CHANGHUA_BASE = 'https://chpark.chcg.gov.tw';
const CHANGHUA_CAR_SPACE_TYPES = new Set([1, 3, 15, 17, 19, 21, 23, 25, 26, 27, 28, 29]);

interface ParsedChLot {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  availableSpaces: number;
  totalSpaces: number | null;
  fareDescription: string;
  updatedAt: string | null;
  facilities?: ParkingSpotFacilities;
  availableFacilities?: ParkingSpotFacilities;
  unavailableFacilities?: ParkingSpotFacilities;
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

let chLotsCache: CacheEntry<ParsedChLot[]> | null = null;
let chLotsInFlight: Promise<ParsedChLot[]> | null = null;
let chSmartCache: CacheEntry<ParsedChSmartStall[]> | null = null;
let chSmartInFlight: Promise<ParsedChSmartStall[]> | null = null;
let chRoadsCache: CacheEntry<OnStreetSegmentGeometryItem[]> | null = null;
let chRoadsInFlight: Promise<OnStreetSegmentGeometryItem[]> | null = null;

async function postChanghuaJsonDirect(endpoint: string, timeoutMs = 15000): Promise<unknown> {
  return clientRequestJson(
    {
      url: `${CHANGHUA_BASE}${endpoint}`,
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: '{}',
      timeoutMs,
    },
    '彰化縣路邊停車網 API 回應錯誤'
  );
}

async function fetchChanghuaLotsDirect(forceRefresh = false): Promise<ParsedChLot[]> {
  if (!forceRefresh && chLotsCache && chLotsCache.expiresAt > Date.now()) {
    return chLotsCache.data;
  }
  if (chLotsInFlight) return chLotsInFlight;

  chLotsInFlight = (async () => {
    const payload = await postChanghuaJsonDirect('/ParkingLocation/ParkingLotPost', 12000);
    const rawRows = Array.isArray(payload)
      ? payload.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
      : [];

    const byId = new Map<string, ParsedChLot>();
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
        for (const av of row.parkingAvailabilities as Array<Record<string, unknown>>) {
          const st = Number(av.spaceType);
          const nTotal = Number(av.numberOfSpaces);
          const nAvail = Number(av.availableSpaces);
          const hasAny =
            (Number.isFinite(nTotal) && nTotal > 0) || (Number.isFinite(nAvail) && nAvail > 0);
          const hasAvail = Number.isFinite(nAvail) && nAvail > 0;
          const isExplicitZero =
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
          if (isExplicitZero) {
            if (st === 7 || st === 8) chZeroWomen = true;
            if (st === 9) chZeroDisabled = true;
            if (st === 11) chZeroCharging = true;
            if (st === 6 || st === 14) chZeroTruck = true;
          }
          if (!CHANGHUA_CAR_SPACE_TYPES.has(st)) continue;
          if (Number.isFinite(nTotal) && nTotal > 0) carTotal += nTotal;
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
        typeof row.updateDate === 'string' && row.updateDate.trim() ? row.updateDate.trim() : null;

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
          facilities: mergeFacilities(
            { charging: chHasCharging, women: chHasWomen, disabled: chHasDisabled, truck: chHasTruck },
            detectFacilitiesFromTexts(
              name,
              row.description as string | undefined,
              fareDesc,
              row.specialOfferDescription as string | undefined
            )
          ),
          availableFacilities: normalizeFacilities({
            charging: chAvailCharging,
            women: chAvailWomen,
            disabled: chAvailDisabled,
            truck: chAvailTruck,
          }),
          unavailableFacilities: normalizeFacilities({
            charging: chHasCharging && !chAvailCharging && chZeroCharging,
            women: chHasWomen && !chAvailWomen && chZeroWomen,
            disabled: chHasDisabled && !chAvailDisabled && chZeroDisabled,
            truck: chHasTruck && !chAvailTruck && chZeroTruck,
          }),
        });
      }
    }

    const parsed = Array.from(byId.values());
    if (parsed.length > 0) {
      chLotsCache = { data: parsed, expiresAt: Date.now() + 30 * 1000 };
    }
    return parsed;
  })();

  try {
    return await chLotsInFlight;
  } finally {
    chLotsInFlight = null;
  }
}

async function fetchChanghuaSmartDirect(forceRefresh = false): Promise<ParsedChSmartStall[]> {
  if (!forceRefresh && chSmartCache && chSmartCache.expiresAt > Date.now()) {
    return chSmartCache.data;
  }
  if (chSmartInFlight) return chSmartInFlight;

  chSmartInFlight = (async () => {
    const payload = await postChanghuaJsonDirect(
      '/ParkingLocation/SmartParkingFacilitiesPost',
      15000
    );
    const rawRows = Array.isArray(payload)
      ? payload.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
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
      if (spaceTypeCode === '6' || spaceTypeCode === '7' || spaceTypeCode === '8') continue;
      if (String(row.status ?? '').trim() === '2') continue;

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
      const rawStatus = String(row.status ?? '').trim();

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
      chSmartCache = { data: parsed, expiresAt: Date.now() + 45 * 1000 };
    }
    return parsed;
  })();

  try {
    return await chSmartInFlight;
  } finally {
    chSmartInFlight = null;
  }
}

async function fetchChanghuaRoadsDirect(): Promise<OnStreetSegmentGeometryItem[]> {
  if (chRoadsCache && chRoadsCache.expiresAt > Date.now()) {
    return chRoadsCache.data;
  }
  if (chRoadsInFlight) return chRoadsInFlight;

  chRoadsInFlight = (async () => {
    const payload = await postChanghuaJsonDirect('/ParkingLocation/RoadSideParkingPost', 12000);
    const rawRows = Array.isArray(payload)
      ? payload.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
      : [];

    const parsed: OnStreetSegmentGeometryItem[] = [];
    const seenIds = new Set<string>();
    for (const row of rawRows) {
      const id = String(row.billSegmentId ?? '').trim();
      const area = String(row.billingArea ?? '').trim();
      const segName = String(row.billSegmentName ?? '').trim();
      if (!id || !segName || seenIds.has(id)) continue;

      const wktPts = Array.isArray(row.wkt)
        ? [...(row.wkt as Array<Record<string, unknown>>)].sort(
            (a, b) => Number(a.sort ?? 0) - Number(b.sort ?? 0)
          )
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
      chRoadsCache = { data: parsed, expiresAt: Date.now() + 5 * 60 * 1000 };
    }
    return parsed;
  })();

  try {
    return await chRoadsInFlight;
  } finally {
    chRoadsInFlight = null;
  }
}

// ==========================================
// 4. Hsinchu Direct (id.hccg.gov.tw)
// ==========================================
const HSINCHUPASS_MAP_URL = 'https://id.hccg.gov.tw/ParkingInfo/ParkingMap';
const HSINCHUPASS_FIVEKM_URL = 'https://id.hccg.gov.tw/ParkingInfo/GetParkingFiveKM';

interface ParsedHsinchuLot {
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
  facilities?: ParkingSpotFacilities;
  availableFacilities?: ParkingSpotFacilities;
  unavailableFacilities?: ParkingSpotFacilities;
}

interface ParsedHsinchuStall {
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

interface HsinchuPassSnapshot {
  offStreetLots: ParsedHsinchuLot[];
  onStreetStalls: ParsedHsinchuStall[];
}

let hsinchuSessionCache: { cookieHeader: string; xsrfToken: string; expiresAt: number } | null = null;
let hsinchuSessionInFlight: Promise<{ cookieHeader: string; xsrfToken: string }> | null = null;
const hsinchuDataCache = new Map<string, CacheEntry<HsinchuPassSnapshot>>();
const hsinchuInFlight = new Map<string, Promise<HsinchuPassSnapshot>>();

async function getHsinchuSessionDirect(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && hsinchuSessionCache && hsinchuSessionCache.expiresAt > now) {
    return {
      cookieHeader: hsinchuSessionCache.cookieHeader,
      xsrfToken: hsinchuSessionCache.xsrfToken,
    };
  }
  if (!forceRefresh && hsinchuSessionInFlight) return hsinchuSessionInFlight;

  const run = (async () => {
    const resp = await clientHttpRequest({
      url: HSINCHUPASS_MAP_URL,
      method: 'GET',
      headers: { Accept: 'text/html,application/xhtml+xml' },
      timeoutMs: 12000,
    });
    if (!resp.ok) {
      throw new Error(`新竹通連線失敗 (${resp.status})`);
    }
    const html = resp.text;
    const xsrfToken =
      html.match(/name=["']__X-XSRFVerificationToken["'][^>]*value=["']([^"']+)["']/i)?.[1] ??
      html.match(/value=["']([^"']+)["'][^>]*name=["']__X-XSRFVerificationToken["']/i)?.[1] ??
      '';
    if (!xsrfToken) {
      throw new Error('無法取得新竹通安全驗證權杖');
    }
    const rawSetCookie = resp.headers['set-cookie'] ?? '';
    const cookieHeader = extractCookiePairsFromSetCookie(rawSetCookie);

    hsinchuSessionCache = {
      cookieHeader,
      xsrfToken,
      expiresAt: Date.now() + 10 * 60 * 1000,
    };
    return { cookieHeader, xsrfToken };
  })();

  if (!forceRefresh) hsinchuSessionInFlight = run;
  try {
    return await run;
  } finally {
    if (hsinchuSessionInFlight === run) hsinchuSessionInFlight = null;
  }
}

async function fetchHsinchuPassDirect(
  lat: number,
  lng: number,
  forceRefresh = false
): Promise<HsinchuPassSnapshot> {
  const gridKey = `${lat.toFixed(2)},${lng.toFixed(2)}`;
  const cached = hsinchuDataCache.get(gridKey);
  if (!forceRefresh && cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }
  const existing = hsinchuInFlight.get(gridKey);
  if (existing) return existing;

  const promise = (async () => {
    const requestFiveKm = async (forceSession: boolean) => {
      const { cookieHeader, xsrfToken } = await getHsinchuSessionDirect(forceSession);
      const bodyParams = new URLSearchParams({
        'searchModel.Lat': String(lat),
        'searchModel.Lon': String(lng),
        'searchModel.Keyword': '',
        '__X-XSRFVerificationToken': xsrfToken,
      });
      const headers: Record<string, string> = {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        Accept: 'application/json, text/javascript, */*; q=0.01',
        'X-XSRF-TOKEN': xsrfToken,
        Referer: HSINCHUPASS_MAP_URL,
        'X-Requested-With': 'XMLHttpRequest',
      };
      if (cookieHeader) {
        headers.Cookie = cookieHeader;
      }
      return clientHttpRequest({
        url: HSINCHUPASS_FIVEKM_URL,
        method: 'POST',
        headers,
        body: bodyParams.toString(),
        timeoutMs: 12000,
        skipStringifyJsonData: true,
      });
    };

    let res = await requestFiveKm(false);
    if (!res.ok || (res.jsonData === undefined && res.text.trimStart().startsWith('<'))) {
      hsinchuSessionCache = null;
      res = await requestFiveKm(true);
    }

    if (!res.ok) throw new Error(`新竹通停車服務回應錯誤 (${res.status})`);
    const payload = (
      res.jsonData !== undefined ? res.jsonData : JSON.parse(res.text)
    ) as { Data?: Array<Record<string, unknown>> };

    const items = Array.isArray(payload?.Data) ? payload.Data : [];
    const offById = new Map<string, ParsedHsinchuLot>();
    const onById = new Map<string, ParsedHsinchuStall>();

    for (const item of items) {
      const five = item.fiveKMData as Record<string, unknown> | undefined;
      const detail = item.parkingDetailData as Record<string, unknown> | undefined;
      if (!five || !detail) continue;

      const coords = five.Coordinates as { Lat?: unknown; Lon?: unknown } | undefined;
      const itemLat = Number(coords?.Lat);
      const itemLng = Number(coords?.Lon);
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

      const itemType = String(five.Type ?? detail.Type ?? '');
      const parkNo = String(five.park_no ?? detail.park_no ?? '').trim();
      const rawName = String(five.name ?? detail.name ?? '').trim();
      const rateCar = String(detail.rate_car ?? '').trim();
      const updatedAt = String(detail.modify_date ?? '').trim() || null;

      if (itemType === 'OffStreet') {
        const statusText = String(detail.status ?? '').trim();
        if (statusText.includes('結束營業') || statusText.includes('暫停')) continue;
        const availNum = Number(detail.total_free_qty);
        if (!Number.isFinite(availNum) || availNum <= 0) continue;
        const totalNum = Number(detail.total_qty);
        const totalSpaces = Number.isFinite(totalNum) && totalNum > 0 ? Math.floor(totalNum) : null;
        const hoursText = String(detail.business_hours ?? '').trim();
        const fareParts = [rateCar, hoursText ? `營運：${hoursText}` : ''].filter(Boolean);
        const lotId = parkNo || `${itemLat.toFixed(5)}-${itemLng.toFixed(5)}`;
        if (!rawName) continue;

        const hcFacilities = mergeFacilities(
          {
            charging:
              Number(detail.free_qty_ecar) > 0 || Boolean(String(detail.ev_info ?? '').trim()),
            women: Number(detail.free_qty_cw) > 0,
            disabled: Number(detail.free_qty_dis) > 0,
          },
          detectFacilitiesFromTexts(rawName, detail.info as string | undefined, rateCar)
        );
        const isHcExplicitZero = (val: unknown, present?: boolean) =>
          Boolean(present) &&
          val !== null &&
          val !== undefined &&
          String(val).trim() !== '' &&
          Number.isFinite(Number(val)) &&
          Number(val) === 0;

        offById.set(lotId, {
          id: lotId,
          name: rawName,
          address: String(detail.address ?? '').trim() || `新竹市 ${rawName}`,
          lat: itemLat,
          lng: itemLng,
          availableSpaces: Math.floor(availNum),
          totalSpaces,
          fareDescription: fareParts.join(' · ') || '依新竹市停車場公告費率計費',
          serviceStatus: statusText || '營業中',
          updatedAt,
          facilities: hcFacilities,
          availableFacilities: normalizeFacilities({
            charging: Number(detail.free_qty_ecar) > 0,
            women: Number(detail.free_qty_cw) > 0,
            disabled: Number(detail.free_qty_dis) > 0,
          }),
          unavailableFacilities: normalizeFacilities({
            charging: isHcExplicitZero(detail.free_qty_ecar, hcFacilities?.charging),
            women: isHcExplicitZero(detail.free_qty_cw, hcFacilities?.women),
            disabled: isHcExplicitZero(detail.free_qty_dis, hcFacilities?.disabled),
          }),
        });
      } else if (itemType === 'OnStreet') {
        const cleaned = rawName.replace(/^智-/, '').replace(/\s+/g, ' ').trim();
        const nameMatch = cleaned.match(/^(.*?)\s*\(\s*([^()]+?)\s*\)\s*$/);
        const segmentName = (nameMatch ? nameMatch[1] : cleaned).trim() || '新竹市路邊路段';
        const stallCode = (nameMatch ? nameMatch[2] : parkNo || '車格').trim();
        const conditionIds = Array.isArray(item.ConditionID) ? (item.ConditionID as string[]) : [];
        const vehicleStatus = String(five.VehicleStatus ?? '');
        const isLoading =
          vehicleStatus === '2' || conditionIds.includes('C000000109') || /卸貨/.test(rawName);
        const isTimeRestricted =
          vehicleStatus === '3' || conditionIds.includes('C000000110') || /時段禁/.test(rawName);
        const isRestricted = isLoading || isTimeRestricted;

        const detailStatus = String(detail.status ?? '').trim();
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
        const displayRoad =
          isLoading && !segmentName.includes('卸貨')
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

    const snapshot: HsinchuPassSnapshot = {
      offStreetLots: Array.from(offById.values()),
      onStreetStalls: Array.from(onById.values()),
    };
    if (snapshot.offStreetLots.length > 0 || snapshot.onStreetStalls.length > 0) {
      hsinchuDataCache.set(gridKey, { data: snapshot, expiresAt: Date.now() + 30 * 1000 });
    }
    return snapshot;
  })();

  hsinchuInFlight.set(gridKey, promise);
  try {
    return await promise;
  } finally {
    hsinchuInFlight.delete(gridKey);
  }
}

// ==========================================
// 5. Taichung Direct (motoretag.taichung.gov.tw, CORS-enabled)
// ==========================================
const TAICHUNG_BASE = 'https://motoretag.taichung.gov.tw/DataAPI';
const TAICHUNG_ATIS_DIRECT_BASE = 'https://e-traffic.taichung.gov.tw/ATIS_TCC/api';

interface ParsedTcStaticLot {
  id: string;
  name: string;
  lat: number;
  lng: number;
  availableCarRgb: string;
  evTotal: number;
  totalMotor: number;
}

interface ParsedTcLotDetail {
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
  fareDescription: string;
  updatedAt: string | null;
  facilities?: ParkingSpotFacilities;
  availableFacilities?: ParkingSpotFacilities;
  unavailableFacilities?: ParkingSpotFacilities;
}

interface ParsedTcStreetStall {
  sectionId: string;
  psId: string;
  psType: string;
  lat: number;
  lng: number;
  status: 0 | 1;
}

interface ParsedTcAtisStall {
  sectionId: string;
  psId: string;
  section: string;
  status: 'available' | 'occupied' | 'unknown';
  lat: number;
  lng: number;
  note: string;
  updatedAt: string | null;
}

interface TcSectionDetail {
  sectionId: string;
  roadName: string;
  fareDescription: string;
  updatedAt: string | null;
}

let tcOffStaticCache: CacheEntry<ParsedTcStaticLot[]> | null = null;
let tcOffStaticInFlight: Promise<ParsedTcStaticLot[]> | null = null;
const tcLotDetailCache = new Map<string, CacheEntry<ParsedTcLotDetail | null>>();
let tcStallsCache: CacheEntry<ParsedTcStreetStall[]> | null = null;
let tcStallsInFlight: Promise<ParsedTcStreetStall[]> | null = null;
const tcAtisSectionCache = new Map<string, CacheEntry<ParsedTcAtisStall[]>>();
const tcSectionDetailCache = new Map<string, CacheEntry<TcSectionDetail>>();

async function getTaichungJsonDirect(endpoint: string, timeoutMs = 12000): Promise<unknown> {
  return clientRequestJson(
    {
      url: `${TAICHUNG_BASE}${endpoint}`,
      method: 'GET',
      headers: { Accept: 'application/json' },
      timeoutMs,
    },
    '臺中交通網 API 回應錯誤'
  );
}

async function fetchTaichungStaticDirect(): Promise<ParsedTcStaticLot[]> {
  if (tcOffStaticCache && tcOffStaticCache.expiresAt > Date.now()) {
    return tcOffStaticCache.data;
  }
  if (tcOffStaticInFlight) return tcOffStaticInFlight;

  tcOffStaticInFlight = (async () => {
    const payload = await getTaichungJsonDirect('/api/ParkingAPIV2', 12000);
    const rawRows = Array.isArray(payload)
      ? payload.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
      : [];

    const byId = new Map<string, ParsedTcStaticLot>();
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
      const evRaw = Number(row.EvTotal);
      const motorRaw = Number(row.TotalMotor);
      if (!byId.has(id)) {
        byId.set(id, {
          id,
          name,
          lat,
          lng,
          availableCarRgb: String(row.AvailableCarRGB ?? '').trim().toUpperCase(),
          evTotal: Number.isFinite(evRaw) && evRaw > 0 ? Math.floor(evRaw) : 0,
          totalMotor: Number.isFinite(motorRaw) && motorRaw > 0 ? Math.floor(motorRaw) : 0,
        });
      }
    }

    const parsed = Array.from(byId.values());
    if (parsed.length > 0) {
      tcOffStaticCache = { data: parsed, expiresAt: Date.now() + 5 * 60 * 1000 };
    }
    return parsed;
  })();

  try {
    return await tcOffStaticInFlight;
  } finally {
    tcOffStaticInFlight = null;
  }
}

async function fetchTaichungLotDetailsDirect(
  ids: string[],
  options?: { includeFullCarLots?: boolean }
): Promise<ParsedTcLotDetail[]> {
  const includeFullCarLots = Boolean(options?.includeFullCarLots);
  const uniqueIds = Array.from(new Set(ids.map((id) => id.trim()).filter(Boolean)));
  if (uniqueIds.length === 0) return [];

  const now = Date.now();
  const results: ParsedTcLotDetail[] = [];
  const missingIds: string[] = [];

  for (const id of uniqueIds) {
    const cached = tcLotDetailCache.get(id);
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
    const payload = await getTaichungJsonDirect(
      `/api/ParkingListAPIV2?id=${encodeURIComponent(batch.join(','))}`,
      12000
    );
    const rows = Array.isArray(payload)
      ? payload.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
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
        tcLotDetailCache.set(id, { data: null, expiresAt: batchExpiry });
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
        tcLotDetailCache.set(id, { data: null, expiresAt: batchExpiry });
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
        typeof row.Updatetime === 'string' && row.Updatetime.trim() ? row.Updatetime.trim() : null;

      const motorTotalNum = Number(row.TotalMotor);
      const motorAvailRaw =
        row.AvailableMotor !== null &&
        row.AvailableMotor !== undefined &&
        String(row.AvailableMotor).trim() !== ''
          ? Number(row.AvailableMotor)
          : NaN;

      const parsedLot: ParsedTcLotDetail = {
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
        fareDescription,
        updatedAt,
        facilities: mergeFacilities(
          {
            charging:
              (chargingTotalSpaces ?? 0) > 0 ||
              (chargingAvailableSpaces ?? -1) >= 0 ||
              Boolean(String(row.ChargingSpec ?? '').trim()) ||
              Boolean(String(row.EVChargingRate ?? '').trim()),
            motorcycle:
              (Number.isFinite(motorTotalNum) && motorTotalNum > 0) ||
              (Number.isFinite(motorAvailRaw) && motorAvailRaw >= 0),
          },
          detectFacilitiesFromTexts(
            name,
            row.Description as string | undefined,
            payEx,
            row.AlertMessage as string | undefined
          )
        ),
        availableFacilities: normalizeFacilities({
          charging: (chargingAvailableSpaces ?? -1) > 0,
          motorcycle: Number.isFinite(motorAvailRaw) && motorAvailRaw > 0,
        }),
        unavailableFacilities: normalizeFacilities({
          charging: (chargingTotalSpaces ?? 0) > 0 && chargingAvailableSpaces === 0,
          motorcycle:
            Number.isFinite(motorTotalNum) &&
            motorTotalNum > 0 &&
            Number.isFinite(motorAvailRaw) &&
            motorAvailRaw === 0,
        }),
      };
      tcLotDetailCache.set(id, { data: parsedLot, expiresAt: batchExpiry });
      if (includeFullCarLots || parsedLot.availableSpaces > 0) {
        results.push(parsedLot);
      }
    }

    for (const reqId of batch) {
      if (!seenBatchIds.has(reqId)) {
        tcLotDetailCache.set(reqId, { data: null, expiresAt: batchExpiry });
      }
    }
  }

  return results;
}

async function fetchTaichungAtisSectionStallsDirect(
  lat: number,
  lng: number,
  radiusMeters: number,
  forceRefresh = false
): Promise<ParsedTcAtisStall[]> {
  const clampedRadius = Math.min(2500, Math.max(300, Math.round(radiusMeters)));
  const cacheKey = `${lat.toFixed(3)}:${lng.toFixed(3)}:${Math.ceil(clampedRadius / 200) * 200}`;
  if (!forceRefresh) {
    const cached = tcAtisSectionCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data;
    }
  }

  const payload = await clientRequestJson(
    {
      url: `${TAICHUNG_ATIS_DIRECT_BASE}/ParkingSectionAPI/${lng.toFixed(6)}/${lat.toFixed(6)}/${clampedRadius}`,
      method: 'GET',
      headers: { Accept: 'application/json' },
      timeoutMs: 10000,
    },
    '台中交通網 ATIS 路邊車格 API 回應錯誤'
  );
  const rows = Array.isArray(payload)
    ? payload.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
    : [];

  const byKey = new Map<string, ParsedTcAtisStall>();
  for (const row of rows) {
    const sectionId = String(row.Section_ID ?? '').trim();
    const psId = String(row.PS_ID ?? '').trim();
    const section = String(row.Section ?? '').trim();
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
  if (tcAtisSectionCache.size > 60) {
    const oldest = tcAtisSectionCache.keys().next().value;
    if (oldest) tcAtisSectionCache.delete(oldest);
  }
  tcAtisSectionCache.set(cacheKey, { data: parsed, expiresAt: Date.now() + 25 * 1000 });
  return parsed;
}

async function fetchTaichungStallsDirect(forceRefresh = false): Promise<ParsedTcStreetStall[]> {
  if (!forceRefresh && tcStallsCache && tcStallsCache.expiresAt > Date.now()) {
    return tcStallsCache.data;
  }
  if (tcStallsInFlight) return tcStallsInFlight;

  tcStallsInFlight = (async () => {
    const payload = await getTaichungJsonDirect('/api/ParkingStreetAPI', 15000);
    const rawRows = Array.isArray(payload)
      ? payload.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
      : [];

    const byKey = new Map<string, ParsedTcStreetStall>();
    for (const row of rawRows) {
      const statusNum = Number(row.status);
      if (statusNum !== 0 && statusNum !== 1) continue;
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
      tcStallsCache = { data: parsed, expiresAt: Date.now() + 45 * 1000 };
    }
    return parsed;
  })();

  try {
    return await tcStallsInFlight;
  } finally {
    tcStallsInFlight = null;
  }
}

async function fetchTaichungSectionDetailsDirect(
  pairs: Array<{ sectionId: string; psId: string }>
): Promise<Map<string, TcSectionDetail>> {
  const result = new Map<string, TcSectionDetail>();
  const now = Date.now();
  const uncached: Array<{ sectionId: string; psId: string }> = [];
  const seenSec = new Set<string>();

  for (const pair of pairs) {
    if (!pair.sectionId || seenSec.has(pair.sectionId)) continue;
    seenSec.add(pair.sectionId);
    const cached = tcSectionDetailCache.get(pair.sectionId);
    if (cached && cached.expiresAt > now) {
      result.set(pair.sectionId, cached.data);
    } else {
      uncached.push(pair);
    }
  }

  await Promise.allSettled(
    uncached.slice(0, 18).map(async ({ sectionId, psId }) => {
      try {
        const payload = await getTaichungJsonDirect(
          `/api/ParkingStreetAPI/${encodeURIComponent(sectionId)}/${encodeURIComponent(psId)}`,
          8000
        );
        const rows = Array.isArray(payload)
          ? payload.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
          : [];
        const first = rows[0];
        if (!first) return;
        const roadName = String(first.section ?? '').trim() || `路段 ${sectionId}`;
        const rawFee = String(first.PKFee_note ?? first.Rate_info ?? '')
          .replace(/_/g, '，')
          .trim();
        const fareDescription = rawFee || '依台中市路邊停車公告費率計費';
        const updatedAt =
          typeof first.updatetime === 'string' && first.updatetime.trim()
            ? first.updatetime.trim()
            : null;
        const detail: TcSectionDetail = { sectionId, roadName, fareDescription, updatedAt };
        tcSectionDetailCache.set(sectionId, { data: detail, expiresAt: Date.now() + 45 * 1000 });
        result.set(sectionId, detail);
      } catch {
        // Ignore single section detail failure
      }
    })
  );

  return result;
}

// ==========================================
// 6. Nantou Direct (parking.nantou.gov.tw)
// ==========================================
const NANTOU_LOT_URL = 'https://parking.nantou.gov.tw/ParkingLocation/ParkingLotPost';
const NANTOU_ROAD_URL = 'https://parking.nantou.gov.tw/ParkingLocation/RoadSideParkingPost';
const NANTOU_SMART_URL =
  'https://parking.nantou.gov.tw/ParkingLocation/SmartParkingFacilitiesPost';

interface NantouStaticSnapshot {
  lots: Array<{ id: string; name: string; address: string; lat: number; lng: number; fareDescription: string }>;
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

let nantouStaticCache: NantouStaticSnapshot | null = null;
let nantouStaticInFlight: Promise<NantouStaticSnapshot> | null = null;
let nantouSmartCache: CacheEntry<NantouSmartStall[]> | null = null;
let nantouSmartLastGood: NantouSmartStall[] | null = null;
let nantouSmartInFlight: Promise<NantouSmartStall[]> | null = null;

async function fetchNantouStaticDirect(): Promise<NantouStaticSnapshot> {
  if (nantouStaticCache) return nantouStaticCache;
  if (nantouStaticInFlight) return nantouStaticInFlight;

  nantouStaticInFlight = (async () => {
    const [rawLots, rawRoads] = await Promise.all([
      clientRequestJson<Array<Record<string, unknown>>>(
        {
          url: NANTOU_LOT_URL,
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: '{}',
          timeoutMs: 15000,
        },
        '南投縣停車服務網回應錯誤'
      ),
      clientRequestJson<Array<Record<string, unknown>>>(
        {
          url: NANTOU_ROAD_URL,
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: '{}',
          timeoutMs: 15000,
        },
        '南投縣停車路段回應錯誤'
      ).catch(() => []),
    ]);

    const lotsById = new Map<string, NantouStaticSnapshot['lots'][number]>();
    for (const row of Array.isArray(rawLots) ? rawLots : []) {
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
      const id = String(row.carParkID ?? '').trim() || `${lat.toFixed(5)}-${lng.toFixed(5)}`;
      const name = String(row.carParkName ?? '').trim();
      if (!name) continue;
      if (!lotsById.has(id)) {
        lotsById.set(id, {
          id,
          name,
          address: String(row.address ?? '').trim() || '南投縣',
          lat,
          lng,
          fareDescription:
            String(row.fareDescription ?? '').trim() ||
            String(row.description ?? '').trim() ||
            '依南投縣停車場公告費率計費',
        });
      }
    }

    const segmentsById = new Map<string, NantouStaticSnapshot['segments'][number]>();
    for (const road of Array.isArray(rawRoads) ? rawRoads : []) {
      if (road.isActivated === false) continue;
      const points = (Array.isArray(road.wkt) ? (road.wkt as Array<Record<string, unknown>>) : [])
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
      const id =
        String(road.billSegmentId ?? '').trim() || `${midPt.lat.toFixed(5)}-${midPt.lng.toFixed(5)}`;
      const name = String(road.billSegmentName ?? '').trim();
      if (!name) continue;
      const startPos = String(road.startPosition ?? '').trim();
      const endPos = String(road.endPosition ?? '').trim();
      const rangeDesc = startPos && endPos ? `${startPos} ~ ${endPos}` : '南投縣路邊收費路段';
      const totalNum = Number(road.totalCount);
      const totalSpaces = Number.isFinite(totalNum) && totalNum > 0 ? Math.floor(totalNum) : null;
      const fareParts = [
        String(road.billRate ?? '').trim(),
        road.billTime ? `收費時段 ${String(road.billTime).trim()}` : '',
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

    const result: NantouStaticSnapshot = {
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

async function fetchNantouSmartDirect(forceRefresh = false): Promise<NantouSmartStall[]> {
  if (!forceRefresh && nantouSmartCache && nantouSmartCache.expiresAt > Date.now()) {
    return nantouSmartCache.data;
  }
  if (nantouSmartInFlight) return nantouSmartInFlight;

  nantouSmartInFlight = (async () => {
    const rows = await clientRequestJson<Array<Record<string, unknown>>>(
      {
        url: NANTOU_SMART_URL,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: '{}',
        timeoutMs: 20000,
      },
      '南投縣智慧停車服務回應錯誤'
    );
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
      const id = String(row.realTimeParkingSpaceInfoId ?? '').trim() || `nt-sp-${i}`;
      const segmentName = String(row.billSegment ?? '').trim() || '南投縣智慧停車格';
      const stallCode = String(row.parkingSpaceCode ?? '').trim();
      const deviceType = String(row.deviceType ?? '').trim() || '智慧感測';
      const spaceType = String(row.parkingSpaceType ?? '').trim() || '一般車格';
      const status: 'available' | 'occupied' | 'unknown' =
        statusCode === '0' ? 'available' : statusCode === '1' ? 'occupied' : 'unknown';
      const statusLabel =
        status === 'available'
          ? `動態空位（${deviceType}）`
          : status === 'occupied'
            ? `動態已佔用（${deviceType}）`
            : '依現場為準';
      const createdRaw = String(row.created ?? '').trim();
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
      nantouSmartLastGood = parsed;
      nantouSmartCache = { data: parsed, expiresAt: Date.now() + 30 * 1000 };
    }
    return parsed;
  })();

  try {
    return await nantouSmartInFlight;
  } catch (err) {
    if (nantouSmartLastGood && nantouSmartLastGood.length > 0) {
      return nantouSmartLastGood;
    }
    throw err;
  } finally {
    nantouSmartInFlight = null;
  }
}

// ==========================================
// 7. Keelung, Yilan, Taitung, Lienchiang Direct
// ==========================================
const KEELUNG_PARKING_URL =
  'https://e-traffic.klcg.gov.tw/cptapi/another/api/ParkingRemainingInfo?$format=json&$token=FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF';
const YILAN_OFFSTREET_API_URL =
  'https://tp.e-land.gov.tw/ATIS/api/ParkingAPI/GetNestDetailAll';
const YILAN_ONSTREET_JSON_URL =
  'https://tp.e-land.gov.tw/ATIS/other/map/ParkingStreet_List.json';
const TAITUNG_LOTS_INDEX_URL = 'https://trafficweb.ttcpb.gov.tw/api/parking-lots';
const MATSU_LOTS_URL = 'https://parking.matsu.gov.tw/apis/parking-lots/lots';
const MATSU_AVAIL_URL = 'https://parking.matsu.gov.tw/apis/parking-lots/availablespaces/0';

async function fetchKeelungDirect(): Promise<ParkingSpotItem[]> {
  const rows = await clientRequestJson<Array<Record<string, unknown>>>(
    {
      url: KEELUNG_PARKING_URL,
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Referer: 'https://e-traffic.klcg.gov.tw/KeelungTraffic/',
      },
      timeoutMs: 15000,
    },
    '基隆市即時交通資訊網回應錯誤'
  );
  const byId = new Map<string, ParkingSpotItem>();
  for (const row of Array.isArray(rows) ? rows : []) {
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
    if (Number(row.Status) === 0) continue;
    const availNum = Number(row.AvailableCar);
    const hasRealtime = Number.isFinite(availNum) && availNum >= 0;
    if (hasRealtime && availNum <= 0) continue;
    const id = String(row.ParkID ?? '').trim() || `${lat.toFixed(5)}-${lng.toFixed(5)}`;
    const name = String(row.ParkName ?? '').trim();
    if (!name) continue;
    const totalNum = Number(row.TotalSpace);
    const totalSpaces = Number.isFinite(totalNum) && totalNum > 0 ? Math.floor(totalNum) : null;
    const availableSpaces = hasRealtime ? Math.floor(availNum) : 0;
    const fareDescription = String(row.PayGuide ?? '').trim() || '依基隆市停車場公告費率計費';
    byId.set(`kl-off-${id}`, {
      id: `kl-off-${id}`,
      name,
      type: 'offstreet',
      address: String(row.Address ?? '').trim() || '基隆市',
      lat,
      lng,
      distanceMeters: 0,
      availableSpaces,
      totalSpaces,
      fareDescription,
      serviceStatus: hasRealtime ? '營業中' : '無即時動態(依現場為主)',
      updatedAt: hasRealtime ? normalizeTaiwanLocalIso(row.UpdateTime as string | undefined) : null,
      isStatic: !hasRealtime,
      facilities: detectFacilitiesFromTexts(fareDescription),
    });
  }
  return Array.from(byId.values());
}

interface ParsedYilanOnStall {
  id: string;
  displayRoad: string;
  stallCode: string;
  lat: number;
  lng: number;
  updatedAt: string | null;
}

let yilanOnCache: CacheEntry<ParsedYilanOnStall[]> | null = null;
let yilanOnInFlight: Promise<ParsedYilanOnStall[]> | null = null;

async function fetchYilanOnStreetDirect(): Promise<ParsedYilanOnStall[]> {
  if (yilanOnCache && yilanOnCache.expiresAt > Date.now()) return yilanOnCache.data;
  if (yilanOnInFlight) return yilanOnInFlight;

  yilanOnInFlight = (async () => {
    const rows = await clientRequestJson<Array<Record<string, unknown>>>(
      {
        url: YILAN_ONSTREET_JSON_URL,
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Referer: 'https://tp.e-land.gov.tw/ATIS',
        },
        timeoutMs: 15000,
      },
      '宜蘭路邊停車服務回應錯誤'
    );
    const byId = new Map<string, ParsedYilanOnStall>();
    const list = Array.isArray(rows) ? rows : [];
    for (let i = 0; i < list.length; i += 1) {
      const row = list[i];
      const lat = Number(row.Y);
      const lng = Number(row.X);
      if (
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        lat < 24.3 ||
        lat > 25.0 ||
        lng < 121.3 ||
        lng > 122.1
      ) {
        continue;
      }
      const townName = String(row.town_name ?? '').trim();
      const roadName = String(row.road_name ?? '').trim();
      const displayRoad = [townName, roadName].filter(Boolean).join('-') || '宜蘭路邊停車格';
      const roadKey = String(row.road_id ?? '').trim() || displayRoad;
      const stallCode = String(row.space_id ?? '').trim();
      const rawId = String(row.ID ?? '').trim() || `${roadKey}-${stallCode || i}`;
      if (!byId.has(rawId)) {
        byId.set(rawId, {
          id: rawId,
          displayRoad,
          stallCode,
          lat,
          lng,
          updatedAt: normalizeTaiwanLocalIso(row.update_time as string | undefined),
        });
      }
    }
    const parsed = Array.from(byId.values());
    if (parsed.length > 0) {
      yilanOnCache = { data: parsed, expiresAt: Date.now() + 15 * 60 * 1000 };
    }
    return parsed;
  })();

  try {
    return await yilanOnInFlight;
  } finally {
    yilanOnInFlight = null;
  }
}

async function fetchYilanOffStreetDirect(lat: number, lng: number): Promise<ParkingSpotItem[]> {
  const rows = await clientRequestJson<Array<Record<string, unknown>>>(
    {
      url: `${YILAN_OFFSTREET_API_URL}?lat=${encodeURIComponent(String(lat))}&lng=${encodeURIComponent(String(lng))}`,
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Referer: 'https://tp.e-land.gov.tw/ATIS',
      },
      timeoutMs: 15000,
    },
    '宜蘭交通e點通回應錯誤'
  );
  const byId = new Map<string, ParkingSpotItem>();
  for (const row of Array.isArray(rows) ? rows : []) {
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
    const name = String(row.CName ?? row.Position ?? '').trim();
    if (!id || !name) continue;
    const rawAvail = Number(row.AvailableCar);
    const hasRealtime = Number.isFinite(rawAvail) && rawAvail >= 0;
    if (hasRealtime && rawAvail <= 0) continue;
    const rawTotal = Number(row.TotalCar);
    const totalSpaces = Number.isFinite(rawTotal) && rawTotal > 0 ? Math.floor(rawTotal) : null;
    const n = String(row.sNpay ?? '').trim();
    const w = String(row.sWpay ?? '').trim();
    const ex = String(row.PayEX ?? '').trim();
    const fareDescription =
      n && w ? (n === w ? n : `平日：${n} ／ 假日：${w}`) : n || w || ex || '依宜蘭縣停車場公告費率計費';

    byId.set(`yilan-off-${id}`, {
      id: `yilan-off-${id}`,
      name,
      type: 'offstreet',
      address: String(row.CAddress ?? '').trim() || '宜蘭縣',
      lat: lotLat,
      lng: lotLng,
      distanceMeters: haversineMeters(lat, lng, lotLat, lotLng),
      availableSpaces: hasRealtime ? Math.floor(rawAvail) : 0,
      totalSpaces,
      fareDescription,
      serviceStatus: hasRealtime ? '營業中' : '無即時動態(依現場為主)',
      updatedAt: hasRealtime ? normalizeTaiwanLocalIso(row.Updatetime as string | undefined) : null,
      isStatic: !hasRealtime,
      facilities: mergeFacilities(
        {
          charging:
            Number(row.chargingPoint) > 0 ||
            Number(row.TotalEVSpaces) > 0 ||
            Number(row.AvailableEVSpaces) > 0,
        },
        detectFacilitiesFromTexts(name, n, w, ex)
      ),
      availableFacilities: normalizeFacilities({
        charging: Number(row.AvailableEVSpaces) > 0,
      }),
      unavailableFacilities: normalizeFacilities({
        charging:
          Number(row.TotalEVSpaces) > 0 &&
          row.AvailableEVSpaces !== null &&
          row.AvailableEVSpaces !== undefined &&
          String(row.AvailableEVSpaces).trim() !== '' &&
          Number.isFinite(Number(row.AvailableEVSpaces)) &&
          Number(row.AvailableEVSpaces) === 0,
      }),
    });
  }
  return Array.from(byId.values());
}

async function fetchTaitungLotsDirect(lat: number, lng: number): Promise<ParkingSpotItem[]> {
  const indexJson = await clientRequestJson<{
    data?: Array<{ id?: number | string }>;
  }>(
    { url: TAITUNG_LOTS_INDEX_URL, method: 'GET', headers: { Accept: 'application/json' }, timeoutMs: 12000 },
    '台東縣交通網回應錯誤'
  );
  const ids = (Array.isArray(indexJson.data) ? indexJson.data : [])
    .map((x) => x?.id)
    .filter((id): id is number | string => id !== undefined && id !== null && String(id).trim() !== '');

  const details: Array<Record<string, unknown>> = [];
  for (let i = 0; i < ids.length; i += 12) {
    const chunk = ids.slice(i, i + 12);
    const chunkRes = await Promise.all(
      chunk.map(async (id) => {
        try {
          const json = await clientRequestJson<{ data?: Record<string, unknown> }>(
            {
              url: `${TAITUNG_LOTS_INDEX_URL}/${encodeURIComponent(String(id))}`,
              method: 'GET',
              headers: { Accept: 'application/json' },
              timeoutMs: 10000,
            },
            '台東縣停車場明細回應錯誤'
          );
          return json.data ?? null;
        } catch {
          return null;
        }
      })
    );
    for (const d of chunkRes) {
      if (d) details.push(d);
    }
  }

  const out: ParkingSpotItem[] = [];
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
    const name = String(item.name ?? '').trim();
    if (!id || !name) continue;
    const vacancy = item.vacancy;
    const hasVacancy =
      vacancy !== null &&
      vacancy !== undefined &&
      String(vacancy).trim() !== '' &&
      Number.isFinite(Number(vacancy)) &&
      Number(vacancy) >= 0;
    if (hasVacancy && Number(vacancy) <= 0) continue;
    const totalNum = Number(item.total);
    const totalSpaces = Number.isFinite(totalNum) && totalNum > 0 ? Math.floor(totalNum) : null;
    const chargeText = String(item.charge ?? '').trim();
    const hoursText = String(item.opening_hours ?? '').replace(/\r?\n/g, ' · ').trim();
    const fareDescription =
      [chargeText, hoursText].filter(Boolean).join(' · ') || '依台東縣政府公告費率計費';

    out.push({
      id: `tt-off-${id}`,
      name,
      type: 'offstreet',
      address: String(item.address ?? '').trim() || '台東縣',
      lat: lotLat,
      lng: lotLng,
      distanceMeters: haversineMeters(lat, lng, lotLat, lotLng),
      availableSpaces: hasVacancy ? Math.floor(Number(vacancy)) : 0,
      totalSpaces,
      fareDescription,
      serviceStatus: hasVacancy ? '營業中' : '靜態資料(依現場為主)',
      updatedAt: hasVacancy ? normalizeTaiwanLocalIso(item.updated_at as string | undefined) : null,
      isStatic: !hasVacancy,
      facilities: detectFacilitiesFromTexts(fareDescription),
    });
  }
  return out;
}

async function fetchMatsuLotsDirect(lat: number, lng: number): Promise<ParkingSpotItem[]> {
  const [lotsPayload, availPayload] = await Promise.all([
    clientRequestJson<{ parking_lots?: Array<Record<string, unknown>> }>(
      { url: MATSU_LOTS_URL, method: 'GET', headers: { Accept: 'application/json' }, timeoutMs: 12000 },
      '連江縣智慧停車服務回應錯誤'
    ),
    clientRequestJson<{ available_spaces?: Array<Record<string, unknown>> }>(
      { url: MATSU_AVAIL_URL, method: 'GET', headers: { Accept: 'application/json' }, timeoutMs: 12000 },
      '連江縣即時車位服務回應錯誤'
    ),
  ]);

  const availMap = new Map<string, number>();
  for (const row of Array.isArray(availPayload.available_spaces) ? availPayload.available_spaces : []) {
    const id = String(row.parking_id ?? '').trim();
    const avail = Number(row.spaces);
    if (id && Number.isFinite(avail)) {
      availMap.set(id, Math.max(0, Math.floor(avail)));
    }
  }

  const fetchedAt = new Date().toISOString();
  const out: ParkingSpotItem[] = [];
  for (const row of Array.isArray(lotsPayload.parking_lots) ? lotsPayload.parking_lots : []) {
    const lotLat = Number(row.lat);
    const lotLng = Number(row.lng);
    if (
      !Number.isFinite(lotLat) ||
      !Number.isFinite(lotLng) ||
      lotLat < 25.9 ||
      lotLat > 26.4 ||
      lotLng < 119.8 ||
      lotLng > 120.6
    ) {
      continue;
    }
    const id = String(row.parking_id ?? '').trim();
    const name = String(row.name ?? '').trim();
    if (!id || !name) continue;
    const avail = availMap.get(id);
    if (avail === undefined || avail <= 0) continue;
    const totalNum = Number(row.spaces);
    const desc = String(row.description ?? '').trim();
    const hours = String(row.service_hours ?? '').trim();
    out.push({
      id: `ms-off-${id}`,
      name,
      type: 'offstreet',
      address: String(row.address ?? '').trim() || '連江縣',
      lat: lotLat,
      lng: lotLng,
      distanceMeters: haversineMeters(lat, lng, lotLat, lotLng),
      availableSpaces: avail,
      totalSpaces: Number.isFinite(totalNum) && totalNum > 0 ? Math.floor(totalNum) : null,
      fareDescription:
        desc || (hours ? `開放時段 ${hours}，依現場公告費率` : '依連江縣停車場公告費率計費'),
      serviceStatus: '營業中',
      updatedAt: fetchedAt,
      isStatic: false,
    });
  }
  return out;
}

// ==========================================
// Shared Coordinate Helpers (TWD97 & Google Maps Short Links)
// ==========================================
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

const resolvedDirectMapCoordsCache = new Map<string, { lat: number; lng: number } | null>();

async function resolveGoogleMapsCoordsDirect(
  rawUrl: string
): Promise<{ lat: number; lng: number } | null> {
  const safeUrl = isAllowedGoogleMapsShortUrl(rawUrl);
  if (!safeUrl) return null;

  if (resolvedDirectMapCoordsCache.has(safeUrl)) {
    return resolvedDirectMapCoordsCache.get(safeUrl) ?? null;
  }

  try {
    const noRedirectRes = await clientHttpRequest({
      url: safeUrl,
      method: 'GET',
      disableRedirects: true,
      timeoutMs: 8000,
    });
    const locationHeader = noRedirectRes.headers['location'];
    if (locationHeader) {
      const coords = extractCoordsFromMapsRedirect(locationHeader);
      if (coords) {
        resolvedDirectMapCoordsCache.set(safeUrl, coords);
        return coords;
      }
    }

    // Fallback: follow redirects and inspect final URL or response body
    const followedRes = await clientHttpRequest({
      url: safeUrl,
      method: 'GET',
      disableRedirects: false,
      timeoutMs: 8000,
    });
    const coordsFromFinalUrl = followedRes.url
      ? extractCoordsFromMapsRedirect(followedRes.url)
      : null;
    const coords = coordsFromFinalUrl ?? extractCoordsFromMapsRedirect(followedRes.text);
    resolvedDirectMapCoordsCache.set(safeUrl, coords);
    return coords;
  } catch {
    return null;
  }
}

async function resolveGoogleMapsCoordsBatchDirect(
  urls: string[],
  concurrency = 20
): Promise<void> {
  const missing = Array.from(
    new Set(
      urls
        .map((u) => isAllowedGoogleMapsShortUrl(u))
        .filter((u): u is string => u !== null)
        .filter((u) => !resolvedDirectMapCoordsCache.has(u))
    )
  );
  if (missing.length === 0) return;

  for (let i = 0; i < missing.length; i += concurrency) {
    const chunk = missing.slice(i, i + concurrency);
    await Promise.all(chunk.map((url) => resolveGoogleMapsCoordsDirect(url)));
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
// 7. New Taipei Direct (data.ntpc.gov.tw)
// ==========================================
const NTPC_ONSTREET_DATASET_URL =
  'https://data.ntpc.gov.tw/api/datasets/54a507c4-c038-41b5-bf60-bbecb9d052c6/json';
const NTPC_STATIC_OFFSTREET_URL =
  'https://data.ntpc.gov.tw/api/datasets/b1464ef0-9c7c-4a6f-abf7-6bdf32847e68/json';

interface NtpcRawStall {
  id?: string | null;
  cellid?: string | null;
  name?: string | null;
  day?: string | null;
  hour?: string | null;
  pay?: string | null;
  paycash?: string | null;
  roadid?: string | null;
  roadname?: string | null;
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
  fetchedAtMs: number;
}

interface ParsedNtpcStaticLot {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  totalSpaces: number | null;
  fareDescription: string;
  facilities?: ParkingSpotFacilities;
}

let ntpcDirectStallsCache: CacheEntry<NtpcStallsSnapshot> | null = null;
let ntpcDirectStallsLastGood: NtpcStallsSnapshot | null = null;
let ntpcDirectStallsInFlight: Promise<NtpcStallsSnapshot> | null = null;
let ntpcDirectStaticOffCache: ParsedNtpcStaticLot[] | null = null;
let ntpcDirectStaticOffInFlight: Promise<ParsedNtpcStaticLot[]> | null = null;

async function fetchNtpcOnStreetStallsDirect(
  forceRefresh = false
): Promise<NtpcStallsSnapshot> {
  const now = Date.now();
  if (ntpcDirectStallsCache) {
    const isFreshEnoughForForce = now - ntpcDirectStallsCache.data.fetchedAtMs < 10_000;
    if ((!forceRefresh && ntpcDirectStallsCache.expiresAt > now) || isFreshEnoughForForce) {
      return ntpcDirectStallsCache.data;
    }
  }
  if (ntpcDirectStallsInFlight) {
    return ntpcDirectStallsInFlight;
  }

  ntpcDirectStallsInFlight = (async (): Promise<NtpcStallsSnapshot> => {
    const pageSize = 10000;
    const fetchPage = async (page: number): Promise<NtpcRawStall[]> => {
      const data = await clientRequestJson<unknown>(
        {
          url: `${NTPC_ONSTREET_DATASET_URL}?page=${page}&size=${pageSize}`,
          timeoutMs: 25000,
          headers: { Accept: 'application/json' },
        },
        '新北市路邊停車 API 回應錯誤'
      );
      return Array.isArray(data)
        ? data.filter((x): x is NtpcRawStall => Boolean(x && typeof x === 'object'))
        : [];
    };

    // Fetch in 2-page batches to halve peak native memory usage on Android CapacitorHttp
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
    const fetchedAtMs = Date.now();
    const snapshot: NtpcStallsSnapshot = {
      stalls: parsed,
      fetchedAt: new Date(fetchedAtMs).toISOString(),
      fetchedAtMs,
    };
    if (parsed.length > 0) {
      ntpcDirectStallsLastGood = snapshot;
      ntpcDirectStallsCache = {
        data: snapshot,
        expiresAt: fetchedAtMs + 60 * 1000,
      };
    }
    return snapshot;
  })();

  try {
    return await ntpcDirectStallsInFlight;
  } catch (err) {
    if (ntpcDirectStallsLastGood && ntpcDirectStallsLastGood.stalls.length > 0) {
      return ntpcDirectStallsLastGood;
    }
    throw err;
  } finally {
    ntpcDirectStallsInFlight = null;
  }
}

async function fetchNtpcStaticOffStreetLotsDirect(): Promise<ParsedNtpcStaticLot[]> {
  if (ntpcDirectStaticOffCache) {
    return ntpcDirectStaticOffCache;
  }
  if (ntpcDirectStaticOffInFlight) {
    return ntpcDirectStaticOffInFlight;
  }

  ntpcDirectStaticOffInFlight = (async (): Promise<ParsedNtpcStaticLot[]> => {
    const byId = new Map<string, ParsedNtpcStaticLot>();
    const pageSize = 1000;

    for (let page = 0; page < 5; page += 1) {
      const rows = await clientRequestJson<
        Array<{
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
        }>
      >(
        {
          url: `${NTPC_STATIC_OFFSTREET_URL}?page=${page}&size=${pageSize}`,
          timeoutMs: 15000,
          headers: { Accept: 'application/json' },
        },
        '新北市靜態停車場服務回應錯誤'
      );
      if (!Array.isArray(rows) || rows.length === 0) break;

      for (const row of rows) {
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
        const id =
          (row.ID ?? '').toString().trim() ||
          `${coords.lat.toFixed(5)}-${coords.lng.toFixed(5)}`;
        const name = (row.NAME ?? '').trim();
        if (!name) continue;
        const area = (row.AREA ?? '').trim();
        const address =
          (row.ADDRESS ?? '').trim() || (area ? `新北市${area}` : '新北市');
        const totalRaw = Number(row.TOTALCAR);
        const totalSpaces =
          Number.isFinite(totalRaw) && totalRaw > 0 ? Math.floor(totalRaw) : null;
        const pay = (row.PAYEX ?? '').trim();
        const hours = (row.SERVICETIME ?? '').trim();
        const fareDescription =
          pay ||
          (hours ? `營業時間 ${hours}，依現場公告費率計費` : '依新北市公有停車場公告費率計費');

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

      if (rows.length < pageSize) break;
    }

    const parsed = Array.from(byId.values());
    if (parsed.length > 0) {
      ntpcDirectStaticOffCache = parsed;
    }
    return parsed;
  })();

  try {
    return await ntpcDirectStaticOffInFlight;
  } finally {
    ntpcDirectStaticOffInFlight = null;
  }
}

// NewTaipei ATIS Direct (https://www.ntpcparking.ntpc.gov.tw/smartParking_Task/ATIS)
const NTPC_ATIS_DIRECT_BASE = 'https://www.ntpcparking.ntpc.gov.tw/SmartParking_Task/api';

interface ParsedNtpcAtisLotDirect {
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
  facilities?: ParkingSpotFacilities;
  availableFacilities?: ParkingSpotFacilities;
  unavailableFacilities?: ParkingSpotFacilities;
}

interface ParsedNtpcAtisStallDirect {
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

let ntpcAtisDirectLotsCache: CacheEntry<ParsedNtpcAtisLotDirect[]> | null = null;
let ntpcAtisDirectLotsInFlight: Promise<ParsedNtpcAtisLotDirect[]> | null = null;
const ntpcAtisDirectSectionCache = new Map<string, CacheEntry<ParsedNtpcAtisStallDirect[]>>();

function parseNtpcAtisGeometryPolygonDirect(
  geometryJson: unknown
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

async function fetchNtpcAtisOffStreetLotsDirect(
  forceRefresh = false
): Promise<ParsedNtpcAtisLotDirect[]> {
  if (!forceRefresh && ntpcAtisDirectLotsCache && ntpcAtisDirectLotsCache.expiresAt > Date.now()) {
    return ntpcAtisDirectLotsCache.data;
  }
  if (ntpcAtisDirectLotsInFlight) return ntpcAtisDirectLotsInFlight;

  ntpcAtisDirectLotsInFlight = (async () => {
    const payload = await clientRequestJson(
      {
        url: `${NTPC_ATIS_DIRECT_BASE}/ParkingAPI`,
        method: 'GET',
        headers: { Accept: 'application/json' },
        timeoutMs: 12000,
      },
      '新北市 ATIS 停車場 API 回應錯誤'
    );
    const rows = Array.isArray(payload)
      ? payload.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
      : [];

    const byId = new Map<string, ParsedNtpcAtisLotDirect>();
    for (const row of rows) {
      const id = String(row.ID ?? '').trim();
      const name = String(row.Name ?? row.Position ?? '').trim();
      const lat = Number(row.X); // X = lat in NTPC ATIS
      const lng = Number(row.Y); // Y = lng in NTPC ATIS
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
        for (const sp of row.Spaces as Array<{ Type?: unknown; NumberOfSpaces?: unknown }>) {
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
          facilities: mergeFacilities(
            {
              charging: (chargingTotalSpaces ?? 0) > 0 || (chargingAvailableSpaces ?? -1) >= 0,
              disabled: disabledTotal > 0 || disabledAvail >= 0,
              women: womenTotal > 0 || womenAvail >= 0,
              motorcycle: motorTotal > 0 || motorAvail >= 0,
              heavyMotorcycle: heavyMotorTotal > 0 || heavyMotorAvail >= 0,
            },
            detectFacilitiesFromTexts(
              name,
              row.Description as string | undefined,
              fareDescription
            )
          ),
          availableFacilities: normalizeFacilities({
            charging: (chargingAvailableSpaces ?? -1) > 0,
            disabled: Number.isFinite(disabledAvail) && disabledAvail > 0,
            women: Number.isFinite(womenAvail) && womenAvail > 0,
            motorcycle: Number.isFinite(motorAvail) && motorAvail > 0,
            heavyMotorcycle: Number.isFinite(heavyMotorAvail) && heavyMotorAvail > 0,
          }),
          unavailableFacilities: normalizeFacilities({
            charging: chargingAvailableSpaces === 0 && (chargingTotalSpaces ?? 0) > 0,
            disabled: disabledTotal > 0 && Number.isFinite(disabledAvail) && disabledAvail === 0,
            women: womenTotal > 0 && Number.isFinite(womenAvail) && womenAvail === 0,
            motorcycle: motorTotal > 0 && Number.isFinite(motorAvail) && motorAvail === 0,
            heavyMotorcycle:
              heavyMotorTotal > 0 && Number.isFinite(heavyMotorAvail) && heavyMotorAvail === 0,
          }),
        });
      }
    }

    const parsed = Array.from(byId.values());
    if (parsed.length > 0) {
      ntpcAtisDirectLotsCache = { data: parsed, expiresAt: Date.now() + 30 * 1000 };
    }
    return parsed;
  })();

  try {
    return await ntpcAtisDirectLotsInFlight;
  } finally {
    ntpcAtisDirectLotsInFlight = null;
  }
}

async function fetchNtpcAtisSectionStallsDirect(
  lat: number,
  lng: number,
  radiusMeters: number,
  forceRefresh = false
): Promise<ParsedNtpcAtisStallDirect[]> {
  const clampedRadius = Math.min(2500, Math.max(300, Math.round(radiusMeters)));
  const cacheKey = `${lat.toFixed(3)}:${lng.toFixed(3)}:${Math.ceil(clampedRadius / 200) * 200}`;
  if (!forceRefresh) {
    const cached = ntpcAtisDirectSectionCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data;
    }
  }

  const payload = await clientRequestJson(
    {
      url: `${NTPC_ATIS_DIRECT_BASE}/ParkingSectionAPI/${lng.toFixed(6)}/${lat.toFixed(6)}/${clampedRadius}`,
      method: 'GET',
      headers: { Accept: 'application/json' },
      timeoutMs: 10000,
    },
    '新北市 ATIS 路邊停車格 API 回應錯誤'
  );
  const rows = Array.isArray(payload)
    ? payload.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
    : [];

  const deduped = new Map<string, ParsedNtpcAtisStallDirect>();
  for (const row of rows) {
    const sLat = Number(row.X);
    const sLng = Number(row.Y);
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
        polygon: parseNtpcAtisGeometryPolygonDirect(row.GeometryJson),
        updatedAt,
      });
    }
  }

  const parsed = Array.from(deduped.values());
  if (ntpcAtisDirectSectionCache.size > 60) {
    const oldest = ntpcAtisDirectSectionCache.keys().next().value;
    if (oldest) ntpcAtisDirectSectionCache.delete(oldest);
  }
  ntpcAtisDirectSectionCache.set(cacheKey, { data: parsed, expiresAt: Date.now() + 25 * 1000 });
  return parsed;
}

// ==========================================
// 8. Tainan Direct (parkweb.tainan.gov.tw + parkmap.tainan.gov.tw)
// ==========================================
const TAINAN_BASE = 'https://parkmap.tainan.gov.tw';
const TAINAN_PARKWEB_DIRECT_URL = 'https://parkweb.tainan.gov.tw/api/parking.php?mode=0';

interface ParsedTainanParkwebDirect {
  id: string;
  code: string;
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
  facilities?: ParkingSpotFacilities;
  availableFacilities?: ParkingSpotFacilities;
  unavailableFacilities?: ParkingSpotFacilities;
}

let tainanParkwebDirectCache: CacheEntry<ParsedTainanParkwebDirect[]> | null = null;
let tainanParkwebDirectInFlight: Promise<ParsedTainanParkwebDirect[]> | null = null;

async function fetchTainanParkwebEntriesDirect(
  forceRefresh = false
): Promise<ParsedTainanParkwebDirect[]> {
  if (!forceRefresh && tainanParkwebDirectCache && tainanParkwebDirectCache.expiresAt > Date.now()) {
    return tainanParkwebDirectCache.data;
  }
  if (tainanParkwebDirectInFlight) return tainanParkwebDirectInFlight;

  tainanParkwebDirectInFlight = (async () => {
    const payload = await clientRequestJson(
      {
        url: TAINAN_PARKWEB_DIRECT_URL,
        method: 'GET',
        headers: { Accept: 'application/json' },
        timeoutMs: 12000,
      },
      '台南好停 API 回應錯誤'
    );
    const rows = Array.isArray(payload)
      ? payload.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
      : [];

    const byKey = new Map<string, ParsedTainanParkwebDirect>();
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

      const key = `${typeId}:${id}`;
      if (!byKey.has(key)) {
        byKey.set(key, {
          id,
          code,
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
          facilities: mergeFacilities(
            {
              charging: (chargingTotalSpaces ?? 0) > 0,
              disabled: Number.isFinite(disTotal) && disTotal > 0,
              women: Number.isFinite(womanTotal) && womanTotal > 0,
              motorcycle: Number.isFinite(motoTotal) && motoTotal > 0,
              bus: Number.isFinite(largeTotal) && largeTotal > 0,
            },
            detectFacilitiesFromTexts(name, feeStr)
          ),
          availableFacilities: normalizeFacilities({
            charging: (chargingAvailableSpaces ?? 0) > 0,
            disabled: Number.isFinite(disTotal) && disTotal > 0 && Number.isFinite(disAvail) && disAvail > 0,
            women: Number.isFinite(womanTotal) && womanTotal > 0 && Number.isFinite(womanAvail) && womanAvail > 0,
            motorcycle: Number.isFinite(motoTotal) && motoTotal > 0 && Number.isFinite(motoAvail) && motoAvail > 0,
            bus: Number.isFinite(largeTotal) && largeTotal > 0 && Number.isFinite(largeAvail) && largeAvail > 0,
          }),
          unavailableFacilities: normalizeFacilities({
            charging: chargingTotalSpaces !== null && chargingAvailableSpaces === 0,
            disabled: Number.isFinite(disTotal) && disTotal > 0 && Number.isFinite(disAvail) && disAvail === 0,
            women: Number.isFinite(womanTotal) && womanTotal > 0 && Number.isFinite(womanAvail) && womanAvail === 0,
            motorcycle: Number.isFinite(motoTotal) && motoTotal > 0 && Number.isFinite(motoAvail) && motoAvail === 0,
            bus: Number.isFinite(largeTotal) && largeTotal > 0 && Number.isFinite(largeAvail) && largeAvail === 0,
          }),
        });
      }
    }

    const parsed = Array.from(byKey.values());
    if (parsed.length > 0) {
      tainanParkwebDirectCache = { data: parsed, expiresAt: Date.now() + 30 * 1000 };
    }
    return parsed;
  })();

  try {
    return await tainanParkwebDirectInFlight;
  } finally {
    tainanParkwebDirectInFlight = null;
  }
}

interface TainanRawParking {
  parking_id?: string | null;
  parking_name?: string | null;
  parking_type?: string | null;
  parking_address?: string | null;
  parking_coordinate?: string | null;
  parking_space_car?: number | string | null;
  parking_space_instant?: number | string | null;
  parking_space_car_women?: number | string | null;
  parking_space_car_disabled?: number | string | null;
  parking_space_car_charge?: number | string | null;
  parking_space_big?: number | string | null;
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
  facilities?: ParkingSpotFacilities;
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

let tainanDirectParkingsCache: CacheEntry<ParsedTainanParking[]> & { fetchedAtMs?: number } | null = null;
let tainanDirectParkingsInFlight: Promise<ParsedTainanParking[]> | null = null;
let tainanDirectRoadsCache: (CacheEntry<ParsedTainanRoad[]> & { fetchedAtMs?: number }) | null = null;
let tainanDirectRoadsInFlight: Promise<ParsedTainanRoad[]> | null = null;
let tainanDirectSpacesCache: (CacheEntry<ParsedTainanSpace[]> & { fetchedAtMs?: number }) | null = null;
let tainanDirectSpacesInFlight: Promise<ParsedTainanSpace[]> | null = null;

async function fetchTainanJsonDirect<T>(endpoint: string, timeoutMs = 15000): Promise<T[]> {
  const payload = await clientRequestJson<{ data?: unknown }>(
    {
      url: `${TAINAN_BASE}${endpoint}`,
      timeoutMs,
      headers: {
        Accept: 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
    },
    '台南停車地圖 API 回應錯誤'
  );
  return Array.isArray(payload?.data)
    ? payload.data.filter((x): x is T => Boolean(x && typeof x === 'object'))
    : [];
}

async function fetchTainanParkingsDirect(
  forceRefresh = false
): Promise<ParsedTainanParking[]> {
  const now = Date.now();
  if (tainanDirectParkingsCache) {
    const isFresh = now - (tainanDirectParkingsCache.fetchedAtMs ?? 0) < 10_000;
    if ((!forceRefresh && tainanDirectParkingsCache.expiresAt > now) || isFresh) {
      return tainanDirectParkingsCache.data;
    }
  }
  if (tainanDirectParkingsInFlight) {
    return tainanDirectParkingsInFlight;
  }

  tainanDirectParkingsInFlight = (async (): Promise<ParsedTainanParking[]> => {
    const rawRows = await fetchTainanJsonDirect<TainanRawParking>('/api/parkings', 12000);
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
      if (!Number.isFinite(avail) || avail <= 0) continue;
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
      const fetchedAtMs = Date.now();
      tainanDirectParkingsCache = {
        data: parsed,
        expiresAt: fetchedAtMs + 30 * 1000,
        fetchedAtMs,
      };
    }
    return parsed;
  })();

  try {
    return await tainanDirectParkingsInFlight;
  } finally {
    tainanDirectParkingsInFlight = null;
  }
}

async function fetchTainanRoadsDirect(forceRefresh = false): Promise<ParsedTainanRoad[]> {
  const now = Date.now();
  if (tainanDirectRoadsCache) {
    const isFresh = now - (tainanDirectRoadsCache.fetchedAtMs ?? 0) < 10_000;
    if ((!forceRefresh && tainanDirectRoadsCache.expiresAt > now) || isFresh) {
      return tainanDirectRoadsCache.data;
    }
  }
  if (tainanDirectRoadsInFlight) {
    return tainanDirectRoadsInFlight;
  }

  tainanDirectRoadsInFlight = (async (): Promise<ParsedTainanRoad[]> => {
    const rawRows = await fetchTainanJsonDirect<TainanRawRoad>('/api/roads', 12000);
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

      const paths: Array<Array<{ lat: number; lng: number }>> = [];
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
            if (ring.length > 0) paths.push(ring);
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
      const fetchedAtMs = Date.now();
      tainanDirectRoadsCache = {
        data: parsed,
        expiresAt: fetchedAtMs + 30 * 1000,
        fetchedAtMs,
      };
    }
    return parsed;
  })();

  try {
    return await tainanDirectRoadsInFlight;
  } finally {
    tainanDirectRoadsInFlight = null;
  }
}

async function fetchTainanSpacesDirect(forceRefresh = false): Promise<ParsedTainanSpace[]> {
  const now = Date.now();
  if (tainanDirectSpacesCache) {
    const isFresh = now - (tainanDirectSpacesCache.fetchedAtMs ?? 0) < 10_000;
    if ((!forceRefresh && tainanDirectSpacesCache.expiresAt > now) || isFresh) {
      return tainanDirectSpacesCache.data;
    }
  }
  if (tainanDirectSpacesInFlight) {
    return tainanDirectSpacesInFlight;
  }

  tainanDirectSpacesInFlight = (async (): Promise<ParsedTainanSpace[]> => {
    const rawRows = await fetchTainanJsonDirect<TainanRawSpace>('/api/spaces', 18000);
    const byId = new Map<string, ParsedTainanSpace>();

    for (const row of rawRows) {
      const parked = Number(row.parked);
      if (parked !== 0 && parked !== 1) continue;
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
      const fetchedAtMs = Date.now();
      tainanDirectSpacesCache = {
        data: parsed,
        expiresAt: fetchedAtMs + 45 * 1000,
        fetchedAtMs,
      };
    }
    return parsed;
  })();

  try {
    return await tainanDirectSpacesInFlight;
  } finally {
    tainanDirectSpacesInFlight = null;
  }
}

// ==========================================
// 9. Chiayi City Direct (iparking.chiayi.gov.tw/car/open)
// ==========================================
interface ParsedChiayiDirectLot {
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
let chiayiDirectParkingCache: CacheEntry<ParsedChiayiDirectLot[]> | null = null;
let chiayiDirectLastGood: ParsedChiayiDirectLot[] | null = null;
let chiayiDirectInFlight: Promise<ParsedChiayiDirectLot[]> | null = null;

async function fetchChiayiParkingLotsDirect(
  forceRefresh = false
): Promise<ParsedChiayiDirectLot[]> {
  const now = Date.now();
  if (!forceRefresh && chiayiDirectParkingCache && chiayiDirectParkingCache.expiresAt > now) {
    return chiayiDirectParkingCache.data;
  }
  if (chiayiDirectInFlight) {
    return chiayiDirectInFlight;
  }

  chiayiDirectInFlight = (async (): Promise<ParsedChiayiDirectLot[]> => {
    let html = '';
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const res = await clientHttpRequest({
          url: CHIAYI_PARKING_URL,
          timeoutMs: 15000,
          headers: { Accept: 'text/html,application/xhtml+xml' },
        });
        if (!res.ok) {
          throw new Error(`嘉義市智慧停車雲端平台回應錯誤 (${res.status})`);
        }
        html = res.text;
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (!html) {
      if (chiayiDirectLastGood && chiayiDirectLastGood.length > 0) {
        return chiayiDirectLastGood;
      }
      throw lastErr instanceof Error ? lastErr : new Error('嘉義市智慧停車雲端平台連線逾時');
    }

    const rows: Array<{
      name: string;
      totalSpaces: number | null;
      availableSpaces: number;
      mapUrl: string;
      updatedAt: string | null;
    }> = [];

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

    await resolveGoogleMapsCoordsBatchDirect(
      rows.map((r) => r.mapUrl),
      20
    );

    const byName = new Map<string, ParsedChiayiDirectLot>();
    for (const row of rows) {
      const coords = resolvedDirectMapCoordsCache.get(row.mapUrl);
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
      chiayiDirectLastGood = parsed;
      chiayiDirectParkingCache = {
        data: parsed,
        expiresAt: Date.now() + 30 * 1000,
      };
    }
    return parsed;
  })();

  try {
    return await chiayiDirectInFlight;
  } finally {
    chiayiDirectInFlight = null;
  }
}

// ==========================================
// 10. Yunlin County Direct (yltraffic.yunlin.gov.tw + Legacy Fallback)
// ==========================================
interface YunlinDirectStaticLot {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  totalSpaces: number | null;
  chargingTotalSpaces?: number | null;
  fareDescription: string;
  facilities?: ParkingSpotFacilities;
}

const YUNLIN_TRAFFIC_PARK_URL = 'https://yltraffic.yunlin.gov.tw/backend/api/park';
const YUNLIN_TRAFFIC_CHARGE_URL = 'https://yltraffic.yunlin.gov.tw/backend/api/charge';
const YUNLIN_LEGACY_LOT_URL = 'https://parking.yunlin.gov.tw/ParkingLocation/ParkingLotPost';
const YUNLIN_DIRECT_CACHE_TTL_MS = 30 * 60 * 1000;
let yunlinDirectStaticCache: { lots: YunlinDirectStaticLot[]; fetchedAt: number } | null = null;
let yunlinDirectStaticInFlight: Promise<YunlinDirectStaticLot[]> | null = null;

function parseDirectPositiveInt(val: unknown): number {
  const n = Number.parseInt(String(val ?? '').trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

async function fetchYunlinStaticLotsDirect(): Promise<YunlinDirectStaticLot[]> {
  if (
    yunlinDirectStaticCache &&
    Date.now() - yunlinDirectStaticCache.fetchedAt < YUNLIN_DIRECT_CACHE_TTL_MS
  ) {
    return yunlinDirectStaticCache.lots;
  }
  if (yunlinDirectStaticInFlight) {
    return yunlinDirectStaticInFlight;
  }

  yunlinDirectStaticInFlight = (async (): Promise<YunlinDirectStaticLot[]> => {
    const byId = new Map<string, YunlinDirectStaticLot>();

    try {
      const [rawParks, rawCharges] = await Promise.all([
        clientRequestJson<
          Array<{
            id?: number | string;
            name?: string;
            fee?: string | null;
            l_car?: string | number | null;
            s_car?: string | number | null;
            address?: string | null;
            lat?: string | number;
            lng?: string | number;
          }>
        >(
          {
            url: YUNLIN_TRAFFIC_PARK_URL,
            method: 'GET',
            timeoutMs: 15000,
            headers: { Accept: 'application/json' },
          },
          '雲林縣即時交通資訊網回應錯誤'
        ),
        clientRequestJson<
          Array<{
            lat?: string | number;
            lng?: string | number;
            Spaces?: number | string;
            ChargingPoints?: number | string;
          }>
        >(
          {
            url: YUNLIN_TRAFFIC_CHARGE_URL,
            method: 'GET',
            timeoutMs: 10000,
            headers: { Accept: 'application/json' },
          },
          '雲林縣充電樁資料回應錯誤'
        ).catch(() => []),
      ]);

      const chargeStations: Array<{ lat: number; lng: number; spaces: number }> = [];
      for (const c of Array.isArray(rawCharges) ? rawCharges : []) {
        const clat = Number(c?.lat);
        const clng = Number(c?.lng);
        if (!Number.isFinite(clat) || !Number.isFinite(clng)) continue;
        chargeStations.push({
          lat: clat,
          lng: clng,
          spaces: parseDirectPositiveInt(c.ChargingPoints) || parseDirectPositiveInt(c.Spaces) || 1,
        });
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
        const smallCar = parseDirectPositiveInt(row.s_car);
        const largeCar = parseDirectPositiveInt(row.l_car);
        const totalSpaces = smallCar + largeCar > 0 ? smallCar + largeCar : null;
        const feeText = String(row.fee ?? '').replace(/\s+/g, ' ').trim();
        const fareDescription = feeText || '依雲林縣即時交通資訊網公告費率計費';
        const detected = detectFacilitiesFromTexts(name, feeText);
        const facilities: ParkingSpotFacilities = { ...(detected ?? {}) };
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
      const rawLots = await clientRequestJson<
        Array<{
          carParkID?: string;
          carParkName?: string;
          positionLat?: string | number;
          positionLon?: string | number;
          address?: string;
          fareDescription?: string;
          description?: string;
        }>
      >(
        {
          url: YUNLIN_LEGACY_LOT_URL,
          method: 'POST',
          timeoutMs: 15000,
          headers: {
            'Content-Type': 'application/json; charset=UTF-8',
            'X-Requested-With': 'XMLHttpRequest',
            Accept: 'application/json',
          },
          body: '{}',
        },
        '雲林縣停車場服務網回應錯誤'
      );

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
      yunlinDirectStaticCache = { lots: parsed, fetchedAt: Date.now() };
    }
    return parsed;
  })();

  try {
    return await yunlinDirectStaticInFlight;
  } finally {
    yunlinDirectStaticInFlight = null;
  }
}

// ==========================================
// 10B. Miaoli County Direct (苗栗通 APP / miaoparking.jotangi.net)
// ==========================================
interface MiaoliDirectParkingLot {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  totalSpaces: number | null;
  chargingTotalSpaces: number | null;
  fareDescription: string;
  updatedAt: string | null;
  facilities?: ParkingSpotFacilities;
}

const MIAOLI_DIRECT_PARKING_MAP_URL =
  'https://miaoparking.jotangi.net/parking_miaoli/map_parking.php';
const MIAOLI_DIRECT_CACHE_TTL_MS = 30 * 60 * 1000;
let miaoliDirectCache: { lots: MiaoliDirectParkingLot[]; fetchedAt: number } | null = null;
let miaoliDirectInFlight: Promise<MiaoliDirectParkingLot[]> | null = null;

function cleanDirectMiaoliRule(val: unknown): string {
  const s = String(val ?? '').replace(/\s+/g, ' ').trim();
  if (!s || s === '無' || s === '-' || s === 'null' || s === 'undefined') {
    return '';
  }
  return s;
}

async function fetchMiaoliParkingLotsDirect(): Promise<MiaoliDirectParkingLot[]> {
  if (
    miaoliDirectCache &&
    Date.now() - miaoliDirectCache.fetchedAt < MIAOLI_DIRECT_CACHE_TTL_MS
  ) {
    return miaoliDirectCache.lots;
  }
  if (miaoliDirectInFlight) {
    return miaoliDirectInFlight;
  }

  miaoliDirectInFlight = (async (): Promise<MiaoliDirectParkingLot[]> => {
    const resp = await clientHttpRequest({
      url: MIAOLI_DIRECT_PARKING_MAP_URL,
      method: 'GET',
      timeoutMs: 15000,
      headers: {
        Accept: 'text/html,application/xhtml+xml,*/*',
      },
    });
    if (!resp.ok) {
      throw new Error(`苗栗通停車地圖服務回應錯誤 (${resp.status})`);
    }
    const match = resp.text.match(/const\s+parkingLots\s*=\s*(\[[\s\S]*?\]);/);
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

    const byId = new Map<string, MiaoliDirectParkingLot>();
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
        parseDirectPositiveInt(row.car) ||
        parseDirectPositiveInt(row.sedan) ||
        parseDirectPositiveInt(row.total);
      const handicapSpaces = parseDirectPositiveInt(row.car_handicap);
      const womenSpaces = parseDirectPositiveInt(row.women_children);
      const electricSpaces = parseDirectPositiveInt(row.electric_car);
      const motoSpaces =
        parseDirectPositiveInt(row.motorcycle) + parseDirectPositiveInt(row.motorcycle_handicap);

      const fareParts: string[] = [];
      const sedanRule = cleanDirectMiaoliRule(row.sedan_rule);
      const carRule = cleanDirectMiaoliRule(row.car_rule);
      const motoRule = cleanDirectMiaoliRule(row.motorcycle_rule);
      const electricRule = cleanDirectMiaoliRule(row.electric_car_rule);
      const monthly = cleanDirectMiaoliRule(row.monthly_amount);
      const openTime = cleanDirectMiaoliRule(row.open_time);
      const remark = cleanDirectMiaoliRule(row.remark);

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
      const facilities: ParkingSpotFacilities = { ...(detected ?? {}) };
      if (handicapSpaces > 0) facilities.disabled = true;
      if (womenSpaces > 0) facilities.women = true;
      if (electricSpaces > 0) facilities.charging = true;
      if (motoSpaces > 0) facilities.motorcycle = true;

      const updatedAt =
        cleanDirectMiaoliRule(row.parkinglot_updated_at) ||
        cleanDirectMiaoliRule(row.parkinglot_created_at) ||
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
      miaoliDirectCache = { lots: parsed, fetchedAt: Date.now() };
    }
    return parsed;
  })();

  try {
    return await miaoliDirectInFlight;
  } finally {
    miaoliDirectInFlight = null;
  }
}

// ==========================================
// 11. Hsinchu County Direct (hcpark.hchg.gov.tw, Load-Once)
// ==========================================
interface HsinchuCountyDirectStaticLot {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  fareDescription: string;
}

const HSINCHU_COUNTY_STATIC_URL = 'https://hcpark.hchg.gov.tw/web/Parking';
let hsinchuCountyDirectStaticCache: HsinchuCountyDirectStaticLot[] | null = null;
let hsinchuCountyDirectStaticInFlight: Promise<HsinchuCountyDirectStaticLot[]> | null = null;

async function fetchHsinchuCountyStaticLotsDirect(): Promise<HsinchuCountyDirectStaticLot[]> {
  if (hsinchuCountyDirectStaticCache) {
    return hsinchuCountyDirectStaticCache;
  }
  if (hsinchuCountyDirectStaticInFlight) {
    return hsinchuCountyDirectStaticInFlight;
  }

  hsinchuCountyDirectStaticInFlight = (async (): Promise<HsinchuCountyDirectStaticLot[]> => {
    const res = await clientHttpRequest({
      url: HSINCHU_COUNTY_STATIC_URL,
      timeoutMs: 15000,
      headers: { Accept: 'text/html,application/xhtml+xml' },
    });
    if (!res.ok) {
      throw new Error(`新竹縣路邊停車中心回應錯誤 (${res.status})`);
    }
    const html = res.text;

    const rows: Array<{
      idxLabel: string;
      name: string;
      address: string;
      fareDescription: string;
      mapUrl: string;
    }> = [];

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

    await resolveGoogleMapsCoordsBatchDirect(
      rows.map((r) => r.mapUrl),
      20
    );

    const byId = new Map<string, HsinchuCountyDirectStaticLot>();
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      let coords = resolvedDirectMapCoordsCache.get(row.mapUrl) ?? null;
      if (!coords) {
        const cleanName = row.name.replace(/[（(][^）)]*[）)]/g, '').trim();
        const queries = [
          `新竹縣 ${cleanName}`,
          `${row.address.replace(/\([^)]*\)/g, '').trim()} 新竹縣`,
        ].filter(Boolean);
        for (const qText of queries) {
          try {
            const nomList = await clientRequestJson<Array<{ lat?: string; lon?: string }>>(
              {
                url: `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(qText)}&limit=1`,
                timeoutMs: 6000,
              },
              'Nominatim 地理編碼失敗'
            );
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
              resolvedDirectMapCoordsCache.set(row.mapUrl, coords);
              break;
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
      hsinchuCountyDirectStaticCache = parsed;
    }
    return parsed;
  })();

  try {
    return await hsinchuCountyDirectStaticInFlight;
  } finally {
    hsinchuCountyDirectStaticInFlight = null;
  }
}

// ==========================================
// Taipei (iTaipeiParking direct session + car/1, car/3, car/5)
// ==========================================
const ITAIPEI_DIRECT_BASE = 'https://itaipeiparking.pma.gov.taipei';

interface TaipeiDirectSession {
  cookie: string;
  csrfToken: string;
  expiresAt: number;
}

interface TaipeiDirectRawPark {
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
  remark?: string | null;
  remarkBm?: string | null;
  operationType?: string | null;
  udt?: string | null;
  deviceUpdateTime?: string | null;
  updateTime?: string | null;
}

let taipeiDirectSession: TaipeiDirectSession | null = null;
const taipeiDirectParksCache = new Map<string, CacheEntry<TaipeiDirectRawPark[]>>();

async function fetchTaipeiSessionDirect(forceRefresh = false): Promise<TaipeiDirectSession> {
  if (!forceRefresh && taipeiDirectSession && taipeiDirectSession.expiresAt > Date.now()) {
    return taipeiDirectSession;
  }

  const res = await clientHttpRequest({
    url: `${ITAIPEI_DIRECT_BASE}/`,
    timeoutMs: 10000,
    headers: {
      Accept: 'text/html,application/xhtml+xml',
    },
  });
  if (!res.ok) {
    throw new Error(`北市好停車連線失敗 (${res.status})`);
  }

  const rawSetCookie = res.headers['set-cookie'] ?? '';
  const cookie = extractCookiePairsFromSetCookie(rawSetCookie);
  const tokenMatch = res.text.match(/name="__RequestVerificationToken"[^>]*value="([^"]+)"/);
  const csrfToken = tokenMatch?.[1] ?? '';

  if (!cookie || !csrfToken) {
    throw new Error('無法取得北市好停車驗證憑證');
  }

  taipeiDirectSession = {
    cookie,
    csrfToken,
    expiresAt: Date.now() + 12 * 60 * 1000,
  };
  return taipeiDirectSession;
}

async function fetchTaipeiParksDirect(
  lon: number,
  lat: number,
  selectType: 1 | 5,
  forceRefresh = false
): Promise<TaipeiDirectRawPark[]> {
  const cacheKey = `${selectType}:${lon.toFixed(3)}:${lat.toFixed(3)}`;
  if (!forceRefresh) {
    const cached = taipeiDirectParksCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data;
    }
  }

  const performFetch = (session: TaipeiDirectSession) =>
    clientHttpRequest({
      url: `${ITAIPEI_DIRECT_BASE}/w1/GetParks/${lon}/${lat}/car/${selectType}`,
      timeoutMs: 12000,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-CSRF-TOKEN': session.csrfToken,
        Cookie: session.cookie,
        Referer: `${ITAIPEI_DIRECT_BASE}/`,
      },
    });

  let session = await fetchTaipeiSessionDirect(false);
  let res = await performFetch(session);
  if (
    res.status === 400 ||
    res.status === 401 ||
    res.status === 403 ||
    res.text.trimStart().startsWith('<')
  ) {
    session = await fetchTaipeiSessionDirect(true);
    res = await performFetch(session);
  }

  if (!res.ok || res.text.trimStart().startsWith('<')) {
    throw new Error(`北市好停車 API 回應異常 (${res.status})`);
  }

  const data = res.jsonData !== undefined ? res.jsonData : JSON.parse(res.text);
  const rows = Array.isArray(data)
    ? data.filter((x): x is TaipeiDirectRawPark => Boolean(x && typeof x === 'object'))
    : [];

  if (rows.length > 0) {
    taipeiDirectParksCache.set(cacheKey, {
      data: rows,
      expiresAt: Date.now() + 30 * 1000,
    });
  }
  return rows;
}

// ==========================================
// Public Direct Dispatchers
// ==========================================
export async function tryFetchDirectNearestParking(params: {
  lat: number;
  lng: number;
  city: string;
  filter: ParkingFilterType;
  forceRefresh?: boolean;
}): Promise<NearestParkingResponse | null> {
  const { lat, lng, city, filter, forceRefresh = false } = params;
  if (!canDirectFetchCity(city)) {
    return null;
  }

  const wantOffStreet = filter === 'all' || filter === 'offstreet';
  const wantOnStreet = filter === 'all' || filter === 'onstreet';
  const nlscPromise = wantOffStreet
    ? fetchCityNlscLandmarksDirect(city).catch(() => [] as NlscParkingLandmark[])
    : Promise.resolve([] as NlscParkingLandmark[]);
  const waitNlscFast = async (hasOfficialSpots: boolean): Promise<NlscParkingLandmark[]> => {
    if (!wantOffStreet) return [];
    const cached = nlscLandmarksCache.get(city);
    if (cached) return cached;
    if (!hasOfficialSpots) return nlscPromise;
    return Promise.race([
      nlscPromise,
      new Promise<NlscParkingLandmark[]>((resolve) => {
        window.setTimeout(() => resolve([]), 700);
      }),
    ]);
  };

  try {
    if (city === 'Taipei') {
      const [offRows, onRows] = await Promise.all([
        wantOffStreet
          ? fetchTaipeiParksDirect(lng, lat, 1, forceRefresh)
          : Promise.resolve([] as TaipeiDirectRawPark[]),
        wantOnStreet
          ? fetchTaipeiParksDirect(lng, lat, 5, forceRefresh).catch(
              () => [] as TaipeiDirectRawPark[]
            )
          : Promise.resolve([] as TaipeiDirectRawPark[]),
      ]);

      const mergedById = new Map<string, ParkingSpotItem>();

      const isTaipeiExplicitZero = (val: unknown, hasTotal: boolean) =>
        hasTotal &&
        val !== null &&
        val !== undefined &&
        String(val).trim() !== '' &&
        Number.isFinite(Number(val)) &&
        Number(val) === 0;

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

          const chTotalRaw = Number(item.chargeStationTotalNum);
          const chAvailRaw =
            item.chargeStation !== null &&
            item.chargeStation !== undefined &&
            String(item.chargeStation).trim() !== ''
              ? Number(item.chargeStation)
              : NaN;
          const chargingTotalSpaces =
            Number.isFinite(chTotalRaw) && chTotalRaw > 0
              ? Math.floor(chTotalRaw)
              : Array.isArray(item.chargingCarInfo) && item.chargingCarInfo.length > 0
                ? item.chargingCarInfo.length
                : null;
          const chargingAvailableSpaces =
            Number.isFinite(chAvailRaw) && chAvailRaw >= 0 ? Math.floor(chAvailRaw) : null;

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
              serviceStatus: String(item.operationType ?? '').trim() || '營業中',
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
            nearestOpen: { lat: number; lng: number; dist: number; updatedAt: string | null } | null;
            fareDescription: string;
            hasCharging: boolean;
            hasWomen: boolean;
            hasDisabled: boolean;
            hasTruck: boolean;
            hasMotorcycle: boolean;
            hasHeavyMotorcycle: boolean;
            hasBus: boolean;
            availCharging: boolean;
            availWomen: boolean;
            availDisabled: boolean;
            availTruck: boolean;
            availMotorcycle: boolean;
            availHeavyMotorcycle: boolean;
            availBus: boolean;
            occCharging: boolean;
            occWomen: boolean;
            occDisabled: boolean;
            occTruck: boolean;
            occMotorcycle: boolean;
            occHeavyMotorcycle: boolean;
            occBus: boolean;
            unkCharging: boolean;
            unkWomen: boolean;
            unkDisabled: boolean;
            unkTruck: boolean;
            unkMotorcycle: boolean;
            unkHeavyMotorcycle: boolean;
            unkBus: boolean;
          }
        >();

        for (const item of onRows) {
          const remarkStr = String(item.remark ?? '').trim();
          if (remarkStr === '設備調整中') continue;
          const streetName = String(item.parkName ?? '').trim();
          const itemLat = Number(item.lat);
          const itemLng = Number(item.lon);
          if (!streetName || !Number.isFinite(itemLat) || !Number.isFinite(itemLng)) continue;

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
              hasMotorcycle: false,
              hasHeavyMotorcycle: false,
              hasBus: false,
              availCharging: false,
              availWomen: false,
              availDisabled: false,
              availTruck: false,
              availMotorcycle: false,
              availHeavyMotorcycle: false,
              availBus: false,
              occCharging: false,
              occWomen: false,
              occDisabled: false,
              occTruck: false,
              occMotorcycle: false,
              occHeavyMotorcycle: false,
              occBus: false,
              unkCharging: false,
              unkWomen: false,
              unkDisabled: false,
              unkTruck: false,
              unkMotorcycle: false,
              unkHeavyMotorcycle: false,
              unkBus: false,
            };
            streetGroups.set(streetName, group);
          }
          group.totalCount += 1;
          const stallCharging = Number(item.chargeStationTotalNum) > 0;
          const stallWomen = Number(item.pregnancy_First) > 0;
          const stallDisabled = Number(item.handicap_First) > 0;
          const stallTextFac = detectFacilitiesFromTexts(streetName, payex, item.remark, item.remarkBm);
          const stallTruck = Boolean(stallTextFac?.truck);
          const stallMotorcycle =
            Number(item.motorTotalNum) > 0 || Boolean(stallTextFac?.motorcycle);
          const stallHeavyMotorcycle =
            Number(item.largeMotorTotalNum) > 0 || Boolean(stallTextFac?.heavyMotorcycle);
          const stallBus = Number(item.busTotalNum) > 0 || Boolean(stallTextFac?.bus);

          if (stallCharging) {
            group.hasCharging = true;
            group.chargingTotalCount += 1;
          }
          if (stallWomen) group.hasWomen = true;
          if (stallDisabled) group.hasDisabled = true;
          if (stallTruck) group.hasTruck = true;
          if (stallMotorcycle) group.hasMotorcycle = true;
          if (stallHeavyMotorcycle) group.hasHeavyMotorcycle = true;
          if (stallBus) group.hasBus = true;

          if (remarkStr === '目前空格') {
            group.availableCount += 1;
            if (stallCharging) {
              group.availCharging = true;
              group.chargingAvailableCount += 1;
            }
            if (stallWomen) group.availWomen = true;
            if (stallDisabled) group.availDisabled = true;
            if (stallTruck) group.availTruck = true;
            if (stallMotorcycle) group.availMotorcycle = true;
            if (stallHeavyMotorcycle) group.availHeavyMotorcycle = true;
            if (stallBus) group.availBus = true;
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
            if (stallMotorcycle) group.occMotorcycle = true;
            if (stallHeavyMotorcycle) group.occHeavyMotorcycle = true;
            if (stallBus) group.occBus = true;
          } else {
            if (stallCharging) group.unkCharging = true;
            if (stallWomen) group.unkWomen = true;
            if (stallDisabled) group.unkDisabled = true;
            if (stallTruck) group.unkTruck = true;
            if (stallMotorcycle) group.unkMotorcycle = true;
            if (stallHeavyMotorcycle) group.unkHeavyMotorcycle = true;
            if (stallBus) group.unkBus = true;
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
              motorcycle: group.hasMotorcycle,
              heavyMotorcycle: group.hasHeavyMotorcycle,
              bus: group.hasBus,
            }),
            availableFacilities: normalizeFacilities({
              charging: group.availCharging,
              women: group.availWomen,
              disabled: group.availDisabled,
              truck: group.availTruck,
              motorcycle: group.availMotorcycle,
              heavyMotorcycle: group.availHeavyMotorcycle,
              bus: group.availBus,
            }),
            unavailableFacilities: normalizeFacilities({
              charging: group.hasCharging && !group.availCharging && group.occCharging && !group.unkCharging,
              women: group.hasWomen && !group.availWomen && group.occWomen && !group.unkWomen,
              disabled: group.hasDisabled && !group.availDisabled && group.occDisabled && !group.unkDisabled,
              truck: group.hasTruck && !group.availTruck && group.occTruck && !group.unkTruck,
              motorcycle:
                group.hasMotorcycle && !group.availMotorcycle && group.occMotorcycle && !group.unkMotorcycle,
              heavyMotorcycle:
                group.hasHeavyMotorcycle &&
                !group.availHeavyMotorcycle &&
                group.occHeavyMotorcycle &&
                !group.unkHeavyMotorcycle,
              bus: group.hasBus && !group.availBus && group.occBus && !group.unkBus,
            }),
          });
        }
      }

      const nlscLandmarks = await waitNlscFast(true);
      return computeFusedNearestPayload({
        lat,
        lng,
        wantOffStreet,
        officialSpots: Array.from(mergedById.values()),
        preferRealtimeOverStatic: true,
        officialMeta: {
          city,
          filter,
          totalOffStreetWithData: offRows.length,
          totalOnStreetWithData: onRows.length,
          onStreetAvailableInCity: !wantOnStreet || onRows.length > 0,
          dataSource: 'itaipeiparking',
          fetchedAt: new Date().toISOString(),
        },
        nlscLandmarks,
      });
    }

    if (city === 'Kaohsiung') {
      const [lotsRes, smartRes] = await Promise.allSettled([
        wantOffStreet
          ? fetchKaohsiungLotsDirect(forceRefresh)
          : Promise.resolve({ lots: [] as ParsedKhLot[], fetchedAt: new Date().toISOString() }),
        wantOnStreet ? fetchKaohsiungSmartDirect(forceRefresh) : Promise.resolve([] as ParsedKhSmartStall[]),
      ]);
      const offFailed = wantOffStreet && lotsRes.status === 'rejected';
      const onFailed = wantOnStreet && smartRes.status === 'rejected';
      if ((offFailed && (!wantOnStreet || onFailed)) || (!wantOffStreet && onFailed)) {
        return null;
      }

      const lotsSnap =
        lotsRes.status === 'fulfilled'
          ? lotsRes.value
          : { lots: [] as ParsedKhLot[], fetchedAt: new Date().toISOString() };
      const smartStalls = smartRes.status === 'fulfilled' ? smartRes.value : [];
      if (wantOnStreet && (onFailed || smartStalls.length === 0)) {
        return null;
      }

      const spots: ParkingSpotItem[] = [];
      if (wantOffStreet) {
        for (const lot of lotsSnap.lots) {
          spots.push({
            id: `kh-off-${lot.id}`,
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
            updatedAt: lotsSnap.fetchedAt,
            facilities: lot.facilities,
          });
        }
      }
      if (wantOnStreet) {
        const roadGroups = new Map<
          string,
          {
            roadName: string;
            totalCount: number;
            availableCount: number;
            nearestOpen: { lat: number; lng: number; dist: number; updatedAt: string | null } | null;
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
          if (stall.spaceType === '計程車格') continue;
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
              group.nearestOpen = { lat: stall.lat, lng: stall.lng, dist, updatedAt: stall.updatedAt };
            }
          }
        }
        for (const [roadKey, group] of roadGroups.entries()) {
          if (group.availableCount <= 0 || !group.nearestOpen) continue;
          spots.push({
            id: `kh-on-${roadKey}`,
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

      const nlscLandmarks = await waitNlscFast(true);
      return computeFusedNearestPayload({
        lat,
        lng,
        wantOffStreet,
        officialSpots: spots,
        officialMeta: {
          city,
          filter,
          totalOffStreetWithData: lotsSnap.lots.length,
          totalOnStreetWithData: smartStalls.length,
          onStreetAvailableInCity: true,
          dataSource: 'kaohsiung',
          fetchedAt: new Date().toISOString(),
        },
        nlscLandmarks,
      });
    }

    if (city === 'Taoyuan') {
      const [offLots, onRoads, areaRoads] = await Promise.all([
        wantOffStreet ? fetchTaoyuanOffStreetDirect(forceRefresh) : Promise.resolve([] as ParsedTaoyuanLot[]),
        wantOnStreet ? fetchTaoyuanOnStreetDirect(forceRefresh) : Promise.resolve([] as ParsedTaoyuanRoad[]),
        wantOnStreet
          ? fetchTaoyuanRoadSideAreaDirect(forceRefresh).catch(
              () => [] as ParsedTaoyuanRoadSideArea[]
            )
          : Promise.resolve([] as ParsedTaoyuanRoadSideArea[]),
      ]);
      const spots: ParkingSpotItem[] = [];
      if (wantOffStreet) {
        for (const lot of offLots) {
          if (lot.availableSpaces <= 0) continue;
          spots.push({
            id: `ty-off-${lot.id}`,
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
          });
        }
      }
      if (wantOnStreet) {
        const coveredRoadKeys = new Set<string>();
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
          if (
            availableCount === 0 &&
            road.surplusCount > 0 &&
            (nonLoadingStallCount > 0 || road.stalls.length === 0)
          ) {
            availableCount = road.surplusCount;
            nearestOpen = {
              lat: road.lat,
              lng: road.lng,
              dist: haversineMeters(lat, lng, road.lat, road.lng),
            };
          }
          if (availableCount <= 0 || !nearestOpen) continue;
          coveredRoadKeys.add(road.rdId);
          coveredRoadKeys.add(road.displayName.replace(/\s+/g, ''));
          spots.push({
            id: `ty-on-${road.rdId}`,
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

        for (const areaRoad of areaRoads) {
          const displayName = areaRoad.areaName
            ? `${areaRoad.areaName}${areaRoad.roadName}`
            : areaRoad.roadName;
          const normKey = displayName.replace(/\s+/g, '');
          if (coveredRoadKeys.has(areaRoad.roadId) || coveredRoadKeys.has(normKey)) continue;
          spots.push({
            id: `ty-area-${areaRoad.roadId}`,
            name: displayName,
            type: 'onstreet',
            address: `桃園市 ${displayName}`,
            lat: areaRoad.lat,
            lng: areaRoad.lng,
            distanceMeters: haversineMeters(lat, lng, areaRoad.lat, areaRoad.lng),
            availableSpaces: areaRoad.availableCount,
            totalSpaces: areaRoad.totalCount,
            fareDescription: areaRoad.fareDescription,
            serviceStatus: '即時空位',
            updatedAt: areaRoad.updatedAt,
          });
        }
      }
      const nlscLandmarks = await waitNlscFast(true);
      return computeFusedNearestPayload({
        lat,
        lng,
        wantOffStreet,
        officialSpots: spots,
        officialMeta: {
          city,
          filter,
          totalOffStreetWithData: offLots.length,
          totalOnStreetWithData: Math.max(onRoads.length, areaRoads.length),
          onStreetAvailableInCity: true,
          dataSource: 'taoyuan',
          fetchedAt: new Date().toISOString(),
        },
        nlscLandmarks,
      });
    }

    if (city === 'ChanghuaCounty') {
      const [lots, smartStalls] = await Promise.all([
        wantOffStreet ? fetchChanghuaLotsDirect(forceRefresh) : Promise.resolve([] as ParsedChLot[]),
        wantOnStreet ? fetchChanghuaSmartDirect(forceRefresh) : Promise.resolve([] as ParsedChSmartStall[]),
      ]);
      const spots: ParkingSpotItem[] = [];
      if (wantOffStreet) {
        for (const lot of lots) {
          spots.push({
            id: `ch-off-${lot.id}`,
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
      if (wantOnStreet) {
        const roadGroups = new Map<
          string,
          {
            roadName: string;
            totalCount: number;
            availableCount: number;
            nearestOpen: { lat: number; lng: number; dist: number; updatedAt: string | null } | null;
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
              group.nearestOpen = { lat: stall.lat, lng: stall.lng, dist, updatedAt: stall.updatedAt };
            }
          }
        }
        for (const [roadName, group] of roadGroups.entries()) {
          if (group.availableCount <= 0 || !group.nearestOpen) continue;
          spots.push({
            id: `ch-on-${roadName}`,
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
      const nlscLandmarks = await waitNlscFast(true);
      return computeFusedNearestPayload({
        lat,
        lng,
        wantOffStreet,
        officialSpots: spots,
        officialMeta: {
          city,
          filter,
          totalOffStreetWithData: lots.length,
          totalOnStreetWithData: smartStalls.length,
          onStreetAvailableInCity: true,
          dataSource: 'changhua',
          fetchedAt: new Date().toISOString(),
        },
        nlscLandmarks,
      });
    }

    if (city === 'Hsinchu') {
      const snapshot = await fetchHsinchuPassDirect(lat, lng, forceRefresh);
      const spots: ParkingSpotItem[] = [];
      if (wantOffStreet) {
        for (const lot of snapshot.offStreetLots) {
          if (lot.availableSpaces <= 0) continue;
          spots.push({
            id: `hc-off-${lot.id}`,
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
            nearestOpen: { lat: number; lng: number; dist: number; updatedAt: string | null } | null;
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
              group.nearestOpen = { lat: stall.lat, lng: stall.lng, dist, updatedAt: stall.updatedAt };
            }
          }
        }
        for (const group of roadGroups.values()) {
          if (group.availableCount <= 0 || !group.nearestOpen) continue;
          spots.push({
            id: `hc-on-${group.segmentName}`,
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
      const nlscLandmarks = await waitNlscFast(true);
      return computeFusedNearestPayload({
        lat,
        lng,
        wantOffStreet,
        officialSpots: spots,
        officialMeta: {
          city,
          filter,
          totalOffStreetWithData: snapshot.offStreetLots.length,
          totalOnStreetWithData: snapshot.onStreetStalls.length,
          onStreetAvailableInCity: true,
          dataSource: 'hsinchupass',
          dataMode: 'realtime',
          fetchedAt: new Date().toISOString(),
        },
        nlscLandmarks,
      });
    }

    if (city === 'Taichung') {
      const [offStatic, atisInitial, streetStalls] = await Promise.all([
        wantOffStreet ? fetchTaichungStaticDirect() : Promise.resolve([] as ParsedTcStaticLot[]),
        wantOnStreet
          ? fetchTaichungAtisSectionStallsDirect(lat, lng, 1500, forceRefresh).catch(
              () => [] as ParsedTcAtisStall[]
            )
          : Promise.resolve([] as ParsedTcAtisStall[]),
        wantOnStreet
          ? fetchTaichungStallsDirect(forceRefresh).catch(() => [] as ParsedTcStreetStall[])
          : Promise.resolve([] as ParsedTcStreetStall[]),
      ]);
      const spots: ParkingSpotItem[] = [];
      if (wantOffStreet) {
        const candidates = offStatic
          .filter((l) => l.availableCarRgb === 'B' || l.availableCarRgb === 'Y')
          .map((l) => ({ l, dist: haversineMeters(lat, lng, l.lat, l.lng) }))
          .sort((a, b) => a.dist - b.dist)
          .slice(0, 40);
        const lotDetails = await fetchTaichungLotDetailsDirect(candidates.map((c) => c.l.id));
        for (const lot of lotDetails) {
          spots.push({
            id: `tc-off-${lot.id}`,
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

      let tcOnStreetCount = streetStalls.length;
      if (wantOnStreet) {
        let atisStalls = atisInitial;
        if (atisStalls.filter((s) => s.status === 'available').length === 0) {
          const wider = await fetchTaichungAtisSectionStallsDirect(lat, lng, 2500, forceRefresh).catch(
            () => [] as ParsedTcAtisStall[]
          );
          if (wider.length > atisStalls.length) {
            atisStalls = wider;
          }
        }

        if (atisStalls.length > 0) {
          tcOnStreetCount = Math.max(tcOnStreetCount, atisStalls.length);
          const psTypeByKey = new Map<string, string>();
          for (const st of streetStalls) {
            psTypeByKey.set(`${st.sectionId}:${st.psId}`, st.psType);
          }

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
              nearestOpen: { lat: number; lng: number; dist: number; updatedAt: string | null } | null;
              fareDescription: string;
            }
          >();

          for (const stall of atisStalls) {
            const roadName = stall.section || `路段 ${stall.sectionId}`;
            let g = roadGroups.get(roadName);
            if (!g) {
              g = {
                roadName,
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
              roadGroups.set(roadName, g);
            }
            const psType = psTypeByKey.get(`${stall.sectionId}:${stall.psId}`) ?? '0';
            const isOpen = stall.status === 'available';
            if (psType === '2') {
              g.hasTruck = true;
              if (isOpen) g.availTruck = true;
              continue;
            }
            g.totalCount += 1;
            if (psType === '1') {
              g.hasDisabled = true;
              if (isOpen) g.availDisabled = true;
            }
            if (psType === '4') {
              g.hasWomen = true;
              if (isOpen) g.availWomen = true;
            }
            if (isOpen) {
              g.availableCount += 1;
              const dist = haversineMeters(lat, lng, stall.lat, stall.lng);
              if (!g.nearestOpen || dist < g.nearestOpen.dist) {
                g.nearestOpen = {
                  lat: stall.lat,
                  lng: stall.lng,
                  dist,
                  updatedAt: stall.updatedAt,
                };
              }
            }
          }

          for (const [roadName, g] of roadGroups.entries()) {
            if (g.availableCount <= 0 || !g.nearestOpen) continue;
            spots.push({
              id: `tc-on-${roadName}`,
              name: g.roadName,
              type: 'onstreet',
              address: `台中市 ${g.roadName}`,
              lat: g.nearestOpen.lat,
              lng: g.nearestOpen.lng,
              distanceMeters: g.nearestOpen.dist,
              availableSpaces: g.availableCount,
              totalSpaces: g.totalCount,
              fareDescription: g.fareDescription,
              serviceStatus: '即時空位',
              updatedAt: g.nearestOpen.updatedAt,
              facilities: normalizeFacilities({
                disabled: g.hasDisabled,
                women: g.hasWomen,
                truck: g.hasTruck,
              }),
              availableFacilities: normalizeFacilities({
                disabled: g.availDisabled,
                women: g.availWomen,
                truck: g.availTruck,
              }),
              unavailableFacilities: normalizeFacilities({
                disabled: g.hasDisabled && !g.availDisabled,
                women: g.hasWomen && !g.availWomen,
                truck: g.hasTruck && !g.availTruck,
              }),
            });
          }
        } else {
          // Fallback to motoretag street stalls
          const secGroups = new Map<
            string,
            {
              sectionId: string;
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
            let g = secGroups.get(stall.sectionId);
            if (!g) {
              g = {
                sectionId: stall.sectionId,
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
              secGroups.set(stall.sectionId, g);
            }
            const isOpen = stall.status === 0;
            if (stall.psType === '2') {
              g.hasTruck = true;
              if (isOpen) g.availTruck = true;
              continue;
            }
            g.totalCount += 1;
            if (stall.psType === '1') {
              g.hasDisabled = true;
              if (isOpen) g.availDisabled = true;
            }
            if (stall.psType === '4') {
              g.hasWomen = true;
              if (isOpen) g.availWomen = true;
            }
            if (isOpen) {
              g.availableCount += 1;
              const dist = haversineMeters(lat, lng, stall.lat, stall.lng);
              if (!g.nearestOpen || dist < g.nearestOpen.dist) {
                g.nearestOpen = { lat: stall.lat, lng: stall.lng, dist, psId: stall.psId };
              }
            }
          }
          const nearestSecs = Array.from(secGroups.values())
            .filter(
              (g): g is typeof g & { nearestOpen: NonNullable<typeof g.nearestOpen> } =>
                g.availableCount > 0 && g.nearestOpen !== null
            )
            .sort((a, b) => a.nearestOpen.dist - b.nearestOpen.dist)
            .slice(0, 16);

          const secDetails = await fetchTaichungSectionDetailsDirect(
            nearestSecs.map((s) => ({ sectionId: s.sectionId, psId: s.nearestOpen.psId }))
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
              nearestOpen: { lat: number; lng: number; dist: number; updatedAt: string | null };
              fareDescription: string;
            }
          >();
          for (const sec of nearestSecs) {
            const d = secDetails.get(sec.sectionId);
            const roadName = d?.roadName ?? `路段 ${sec.sectionId}`;
            const fareDescription = d?.fareDescription ?? '依台中市路邊停車公告費率計費';
            const updatedAt = d?.updatedAt ?? null;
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
          for (const [roadName, g] of roadGroups.entries()) {
            spots.push({
              id: `tc-on-${roadName}`,
              name: g.roadName,
              type: 'onstreet',
              address: `台中市 ${g.roadName}`,
              lat: g.nearestOpen.lat,
              lng: g.nearestOpen.lng,
              distanceMeters: g.nearestOpen.dist,
              availableSpaces: g.availableCount,
              totalSpaces: g.totalCount,
              fareDescription: g.fareDescription,
              serviceStatus: '即時空位',
              updatedAt: g.nearestOpen.updatedAt,
              facilities: normalizeFacilities({
                disabled: g.hasDisabled,
                women: g.hasWomen,
                truck: g.hasTruck,
              }),
              availableFacilities: normalizeFacilities({
                disabled: g.availDisabled,
                women: g.availWomen,
                truck: g.availTruck,
              }),
              unavailableFacilities: normalizeFacilities({
                disabled: g.hasDisabled && !g.availDisabled,
                women: g.hasWomen && !g.availWomen,
                truck: g.hasTruck && !g.availTruck,
              }),
            });
          }
        }
      }
      const nlscLandmarks = await waitNlscFast(true);
      return computeFusedNearestPayload({
        lat,
        lng,
        wantOffStreet,
        officialSpots: spots,
        officialMeta: {
          city,
          filter,
          totalOffStreetWithData: offStatic.length,
          totalOnStreetWithData: tcOnStreetCount,
          onStreetAvailableInCity: true,
          dataSource: 'taichung',
          fetchedAt: new Date().toISOString(),
        },
        nlscLandmarks,
      });
    }

    if (city === 'NantouCounty') {
      const [staticData, smartStalls] = await Promise.all([
        fetchNantouStaticDirect(),
        wantOnStreet ? fetchNantouSmartDirect(forceRefresh).catch(() => [] as NantouSmartStall[]) : Promise.resolve([] as NantouSmartStall[]),
      ]);
      const spots: ParkingSpotItem[] = [];
      if (wantOffStreet) {
        for (const lot of staticData.lots) {
          spots.push({
            id: `nt-off-${lot.id}`,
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
            nearestOpen: { lat: number; lng: number; dist: number; updatedAt: string | null } | null;
          }
        >();
        for (const stall of smartStalls) {
          let g = smartGroups.get(stall.segmentName);
          if (!g) {
            g = {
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
            smartGroups.set(stall.segmentName, g);
          }
          const isOpen = stall.status === 'available';
          const isOcc = stall.status === 'occupied';
          if (stall.spaceType === '2' || /卸貨|貨車/.test(stall.spaceType)) {
            g.hasTruck = true;
            if (isOpen) g.availTruck = true;
            else if (isOcc) g.occTruck = true;
            else g.unkTruck = true;
            continue;
          }
          g.totalCount += 1;
          if (stall.spaceType === '3' || /身障/.test(stall.spaceType)) {
            g.hasDisabled = true;
            if (isOpen) g.availDisabled = true;
            else if (isOcc) g.occDisabled = true;
            else g.unkDisabled = true;
          }
          if (stall.spaceType === '4' || /婦幼|婦女|親子/.test(stall.spaceType)) {
            g.hasWomen = true;
            if (isOpen) g.availWomen = true;
            else if (isOcc) g.occWomen = true;
            else g.unkWomen = true;
          }
          if (stall.spaceType === '5' || /充電|電動/.test(stall.spaceType)) {
            g.hasCharging = true;
            if (isOpen) g.availCharging = true;
            else if (isOcc) g.occCharging = true;
            else g.unkCharging = true;
          }
          if (isOpen) {
            g.availableCount += 1;
            const dist = haversineMeters(lat, lng, stall.lat, stall.lng);
            if (!g.nearestOpen || dist < g.nearestOpen.dist) {
              g.nearestOpen = { lat: stall.lat, lng: stall.lng, dist, updatedAt: stall.updatedAt };
            }
          }
        }
        const coveredNames = new Set<string>();
        for (const g of smartGroups.values()) {
          if (g.availableCount <= 0 || !g.nearestOpen) continue;
          coveredNames.add(g.segmentName);
          spots.push({
            id: `nt-on-${g.segmentName}`,
            name: g.segmentName,
            type: 'onstreet',
            address: `南投縣 ${g.segmentName}`,
            lat: g.nearestOpen.lat,
            lng: g.nearestOpen.lng,
            distanceMeters: g.nearestOpen.dist,
            availableSpaces: g.availableCount,
            totalSpaces: g.totalCount,
            fareDescription: '依南投縣智慧路邊停車公告費率計費',
            serviceStatus: '即時空位',
            updatedAt: g.nearestOpen.updatedAt,
            isStatic: false,
            facilities: normalizeFacilities({
              charging: g.hasCharging,
              women: g.hasWomen,
              disabled: g.hasDisabled,
              truck: g.hasTruck,
            }),
            availableFacilities: normalizeFacilities({
              charging: g.availCharging,
              women: g.availWomen,
              disabled: g.availDisabled,
              truck: g.availTruck,
            }),
            unavailableFacilities: normalizeFacilities({
              charging: g.hasCharging && !g.availCharging && g.occCharging && !g.unkCharging,
              women: g.hasWomen && !g.availWomen && g.occWomen && !g.unkWomen,
              disabled: g.hasDisabled && !g.availDisabled && g.occDisabled && !g.unkDisabled,
              truck: g.hasTruck && !g.availTruck && g.occTruck && !g.unkTruck,
            }),
          });
        }
        for (const seg of staticData.segments) {
          if (coveredNames.has(seg.name)) continue;
          spots.push({
            id: `nt-on-${seg.id}`,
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
      const nlscLandmarks = await waitNlscFast(true);
      return computeFusedNearestPayload({
        lat,
        lng,
        wantOffStreet,
        officialSpots: spots,
        preferRealtimeOverStatic: true,
        officialMeta: {
          city,
          filter,
          totalOffStreetWithData: staticData.lots.length,
          totalOnStreetWithData: smartStalls.length || staticData.segments.length,
          onStreetAvailableInCity: smartStalls.length > 0 || staticData.segments.length > 0,
          dataSource: 'nantou',
          fetchedAt: new Date().toISOString(),
        },
        nlscLandmarks,
      });
    }

    if (city === 'Keelung') {
      if (!wantOffStreet) {
        return {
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
        };
      }
      const lots = (await fetchKeelungDirect()).map((s) => ({
        ...s,
        distanceMeters: haversineMeters(lat, lng, s.lat, s.lng),
      }));
      const nlscLandmarks = await waitNlscFast(true);
      return computeFusedNearestPayload({
        lat,
        lng,
        wantOffStreet: true,
        officialSpots: lots,
        preferRealtimeOverStatic: true,
        officialMeta: {
          city,
          filter,
          totalOffStreetWithData: lots.length,
          totalOnStreetWithData: 0,
          onStreetAvailableInCity: false,
          dataSource: 'keelung',
          fetchedAt: new Date().toISOString(),
        },
        nlscLandmarks,
      });
    }

    if (city === 'YilanCounty') {
      const [offLots, onStalls] = await Promise.all([
        wantOffStreet ? fetchYilanOffStreetDirect(lat, lng) : Promise.resolve([] as ParkingSpotItem[]),
        wantOnStreet ? fetchYilanOnStreetDirect() : Promise.resolve([] as ParsedYilanOnStall[]),
      ]);
      const spots: ParkingSpotItem[] = [...offLots];
      if (wantOnStreet) {
        const roadGroups = new Map<
          string,
          { displayRoad: string; totalCount: number; nearest: { lat: number; lng: number; dist: number } }
        >();
        for (const stall of onStalls) {
          const dist = haversineMeters(lat, lng, stall.lat, stall.lng);
          let g = roadGroups.get(stall.displayRoad);
          if (!g) {
            g = { displayRoad: stall.displayRoad, totalCount: 0, nearest: { lat: stall.lat, lng: stall.lng, dist } };
            roadGroups.set(stall.displayRoad, g);
          }
          g.totalCount += 1;
          if (dist < g.nearest.dist) g.nearest = { lat: stall.lat, lng: stall.lng, dist };
        }
        for (const g of roadGroups.values()) {
          spots.push({
            id: `yilan-on-${g.displayRoad}`,
            name: g.displayRoad,
            type: 'onstreet',
            address: `宜蘭縣 ${g.displayRoad}`,
            lat: g.nearest.lat,
            lng: g.nearest.lng,
            distanceMeters: g.nearest.dist,
            availableSpaces: 0,
            totalSpaces: g.totalCount,
            fareDescription: '依宜蘭縣路邊停車現場公告費率計費',
            serviceStatus: '靜態車格位置(依現場為主)',
            updatedAt: null,
            isStatic: true,
          });
        }
      }
      const nlscLandmarks = await waitNlscFast(true);
      return computeFusedNearestPayload({
        lat,
        lng,
        wantOffStreet,
        officialSpots: spots,
        preferRealtimeOverStatic: filter === 'all',
        officialMeta: {
          city,
          filter,
          totalOffStreetWithData: offLots.length,
          totalOnStreetWithData: onStalls.length,
          onStreetAvailableInCity: true,
          dataSource: 'yilan',
          fetchedAt: new Date().toISOString(),
        },
        nlscLandmarks,
      });
    }

    if (city === 'TaitungCounty') {
      if (!wantOffStreet) {
        return {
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
        };
      }
      const lots = await fetchTaitungLotsDirect(lat, lng);
      const nlscLandmarks = await waitNlscFast(true);
      return computeFusedNearestPayload({
        lat,
        lng,
        wantOffStreet: true,
        officialSpots: lots,
        officialMeta: {
          city,
          filter,
          totalOffStreetWithData: lots.length,
          totalOnStreetWithData: 0,
          onStreetAvailableInCity: false,
          dataSource: 'taitung',
          fetchedAt: new Date().toISOString(),
        },
        nlscLandmarks,
      });
    }

    if (city === 'LienchiangCounty') {
      if (!wantOffStreet) {
        return {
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
        };
      }
      const lots = await fetchMatsuLotsDirect(lat, lng);
      const nlscLandmarks = await waitNlscFast(true);
      return computeFusedNearestPayload({
        lat,
        lng,
        wantOffStreet: true,
        officialSpots: lots,
        officialMeta: {
          city,
          filter,
          totalOffStreetWithData: lots.length,
          totalOnStreetWithData: 0,
          onStreetAvailableInCity: false,
          dataSource: 'matsu',
          fetchedAt: new Date().toISOString(),
        },
        nlscLandmarks,
      });
    }

    if (city === 'NewTaipei') {
      const [atisLots, atisStallsInit] = await Promise.all([
        wantOffStreet
          ? fetchNtpcAtisOffStreetLotsDirect(forceRefresh).catch(
              () => [] as ParsedNtpcAtisLotDirect[]
            )
          : Promise.resolve([] as ParsedNtpcAtisLotDirect[]),
        wantOnStreet
          ? fetchNtpcAtisSectionStallsDirect(lat, lng, 1500, forceRefresh).catch(
              () => [] as ParsedNtpcAtisStallDirect[]
            )
          : Promise.resolve([] as ParsedNtpcAtisStallDirect[]),
      ]);

      const mergedById = new Map<string, ParkingSpotItem>();
      let totalOffWithData = atisLots.length;
      let totalOnWithData = atisStallsInit.length;
      let hasLiveOffStreet = false;

      if (wantOffStreet) {
        if (atisLots.length > 0) {
          for (const lot of atisLots) {
            const isRealtime = lot.availableSpaces !== null;
            if (isRealtime && (lot.availableSpaces ?? 0) <= 0) continue;
            if (isRealtime) hasLiveOffStreet = true;
            const spotId = `ntpc-atis-off-${lot.id}`;
            mergedById.set(spotId, {
              id: spotId,
              name: lot.name,
              type: 'offstreet',
              address: lot.address,
              lat: lot.lat,
              lng: lot.lng,
              distanceMeters: haversineMeters(lat, lng, lot.lat, lot.lng),
              availableSpaces: lot.availableSpaces ?? 0,
              totalSpaces: lot.totalSpaces,
              chargingAvailableSpaces: lot.chargingAvailableSpaces,
              chargingTotalSpaces: lot.chargingTotalSpaces,
              fareDescription: lot.fareDescription,
              serviceStatus: isRealtime ? '營業中' : '靜態資料(依現場為主)',
              updatedAt: lot.updatedAt,
              isStatic: !isRealtime,
              facilities: lot.facilities,
              availableFacilities: lot.availableFacilities,
              unavailableFacilities: lot.unavailableFacilities,
            });
          }
        } else {
          const localTdxNtpcOff = await loadClientTdxOffStreetCarParks('NewTaipei');
          const ntpcStaticOffStreet =
            localTdxNtpcOff && localTdxNtpcOff.length > 0
              ? localTdxNtpcOff
              : await fetchNtpcStaticOffStreetLotsDirect();
          totalOffWithData = ntpcStaticOffStreet.length;
          for (const cp of ntpcStaticOffStreet) {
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
      }

      if (wantOnStreet) {
        let atisStalls = atisStallsInit;
        if (atisStalls.filter((s) => s.status === 'available').length === 0) {
          const wider = await fetchNtpcAtisSectionStallsDirect(lat, lng, 2500, forceRefresh).catch(
            () => [] as ParsedNtpcAtisStallDirect[]
          );
          if (wider.length > atisStalls.length) {
            atisStalls = wider;
          }
        }

        if (atisStalls.length > 0) {
          totalOnWithData = atisStalls.length;
          const roadGroups = new Map<
            string,
            {
              roadname: string;
              totalCount: number;
              availableCount: number;
              nearestOpen: { lat: number; lng: number; dist: number; updatedAt: string | null } | null;
              fareDescription: string;
              facilities?: ParkingSpotFacilities;
            }
          >();
          for (const s of atisStalls) {
            const roadKey = s.section.replace(/\s+/g, '');
            let group = roadGroups.get(roadKey);
            if (!group) {
              group = {
                roadname: s.section,
                totalCount: 0,
                availableCount: 0,
                nearestOpen: null,
                fareDescription: s.note || '依新北市路邊停車公告費率計費',
                facilities: detectFacilitiesFromTexts(s.section, s.note),
              };
              roadGroups.set(roadKey, group);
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
              updatedAt: group.nearestOpen.updatedAt,
              isStatic: false,
              facilities: group.facilities,
            });
          }
        } else {
          // Fallback to legacy NTPC OpenData street stalls
          const ntpcSnapshot = await fetchNtpcOnStreetStallsDirect(forceRefresh);
          const ntpcStalls = ntpcSnapshot.stalls;
          totalOnWithData = ntpcStalls.length;
          const disabledRoadKeys = new Set<string>();
          const availDisabledRoadKeys = new Set<string>();
          const occDisabledRoadKeys = new Set<string>();
          const unkDisabledRoadKeys = new Set<string>();
          const womenRoadKeys = new Set<string>();
          const availWomenRoadKeys = new Set<string>();
          const occWomenRoadKeys = new Set<string>();
          const unkWomenRoadKeys = new Set<string>();
          const chargingRoadKeys = new Set<string>();
          const availChargingRoadKeys = new Set<string>();
          const occChargingRoadKeys = new Set<string>();
          const unkChargingRoadKeys = new Set<string>();
          const truckRoadKeys = new Set<string>();
          const availTruckRoadKeys = new Set<string>();
          const occTruckRoadKeys = new Set<string>();
          const unkTruckRoadKeys = new Set<string>();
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

          for (const s of ntpcStalls) {
            if (s.parkingstatus === '5') continue;
            const isOpen = s.parkingstatus === '2';
            const isOcc = s.parkingstatus === '1';
            if (s.name.includes('身心障礙')) {
              disabledRoadKeys.add(s.roadKey);
              if (isOpen) availDisabledRoadKeys.add(s.roadKey);
              else if (isOcc) occDisabledRoadKeys.add(s.roadKey);
              else unkDisabledRoadKeys.add(s.roadKey);
              continue;
            }
            if (s.name.includes('婦幼') || s.name.includes('婦女') || s.name.includes('親子') || s.name.includes('孕')) {
              womenRoadKeys.add(s.roadKey);
              if (isOpen) availWomenRoadKeys.add(s.roadKey);
              else if (isOcc) occWomenRoadKeys.add(s.roadKey);
              else unkWomenRoadKeys.add(s.roadKey);
              continue;
            }
            if (s.name.includes('充電') || s.name.includes('電動')) {
              chargingRoadKeys.add(s.roadKey);
              if (isOpen) availChargingRoadKeys.add(s.roadKey);
              else if (isOcc) occChargingRoadKeys.add(s.roadKey);
              else unkChargingRoadKeys.add(s.roadKey);
              continue;
            }
            if (s.name.includes('裝卸貨') || s.name.includes('卸貨') || s.name.includes('貨車') || s.name.includes('大型車')) {
              truckRoadKeys.add(s.roadKey);
              if (isOpen) availTruckRoadKeys.add(s.roadKey);
              else if (isOcc) occTruckRoadKeys.add(s.roadKey);
              else unkTruckRoadKeys.add(s.roadKey);
              continue;
            }
            if (s.name !== '汽車停車位') continue;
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
            if (isOpen) {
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
              facilities: normalizeFacilities({
                charging: chargingRoadKeys.has(roadKey),
                women: womenRoadKeys.has(roadKey),
                disabled: disabledRoadKeys.has(roadKey),
                truck: truckRoadKeys.has(roadKey),
              }),
              availableFacilities: normalizeFacilities({
                charging: availChargingRoadKeys.has(roadKey),
                women: availWomenRoadKeys.has(roadKey),
                disabled: availDisabledRoadKeys.has(roadKey),
                truck: availTruckRoadKeys.has(roadKey),
              }),
              unavailableFacilities: normalizeFacilities({
                charging:
                  chargingRoadKeys.has(roadKey) &&
                  !availChargingRoadKeys.has(roadKey) &&
                  occChargingRoadKeys.has(roadKey) &&
                  !unkChargingRoadKeys.has(roadKey),
                women:
                  womenRoadKeys.has(roadKey) &&
                  !availWomenRoadKeys.has(roadKey) &&
                  occWomenRoadKeys.has(roadKey) &&
                  !unkWomenRoadKeys.has(roadKey),
                disabled:
                  disabledRoadKeys.has(roadKey) &&
                  !availDisabledRoadKeys.has(roadKey) &&
                  occDisabledRoadKeys.has(roadKey) &&
                  !unkDisabledRoadKeys.has(roadKey),
                truck:
                  truckRoadKeys.has(roadKey) &&
                  !availTruckRoadKeys.has(roadKey) &&
                  occTruckRoadKeys.has(roadKey) &&
                  !unkTruckRoadKeys.has(roadKey),
              }),
            });
          }
        }
      }

      const nlscLandmarks = await waitNlscFast(true);
      const dataMode: ParkingDataMode =
        filter === 'onstreet'
          ? 'realtime'
          : hasLiveOffStreet
            ? 'realtime'
            : filter === 'offstreet'
              ? 'static'
              : 'mixed';

      return computeFusedNearestPayload({
        lat,
        lng,
        wantOffStreet,
        officialSpots: Array.from(mergedById.values()),
        preferRealtimeOverStatic: true,
        officialMeta: {
          city,
          filter,
          totalOffStreetWithData: totalOffWithData,
          totalOnStreetWithData: totalOnWithData,
          onStreetAvailableInCity: true,
          dataSource: 'ntpc',
          dataMode,
          fetchedAt: new Date().toISOString(),
        },
        nlscLandmarks,
      });
    }

    if (city === 'Tainan') {
      const [parkwebEntries, parkings, roads] = await Promise.all([
        fetchTainanParkwebEntriesDirect(forceRefresh).catch(
          () => [] as ParsedTainanParkwebDirect[]
        ),
        wantOffStreet
          ? fetchTainanParkingsDirect(forceRefresh).catch(() => [] as ParsedTainanParking[])
          : Promise.resolve([] as ParsedTainanParking[]),
        wantOnStreet
          ? fetchTainanRoadsDirect(forceRefresh).catch(() => [] as ParsedTainanRoad[])
          : Promise.resolve([] as ParsedTainanRoad[]),
      ]);
      const spots: ParkingSpotItem[] = [];

      const parkmapById = new Map<string, ParsedTainanParking>();
      const parkmapByName = new Map<string, ParsedTainanParking>();
      for (const cp of parkings) {
        parkmapById.set(cp.id, cp);
        parkmapByName.set(cp.name.replace(/\s+/g, ''), cp);
      }

      const addedOffNames = new Set<string>();
      const addedOffCoords: Array<{ lat: number; lng: number }> = [];
      const addedOnNames = new Set<string>();

      if (wantOffStreet) {
        for (const pw of parkwebEntries) {
          if (pw.type !== 'offstreet' || pw.availableSpaces <= 0) continue;
          const normName = pw.name.replace(/\s+/g, '');
          const matchedMap =
            parkmapById.get(pw.id) ?? parkmapById.get(pw.code) ?? parkmapByName.get(normName);
          const fareDescription = pw.hasExplicitFee
            ? pw.fareDescription
            : matchedMap?.fareDescription || pw.fareDescription;
          const facilities = mergeFacilities(pw.facilities, matchedMap?.facilities);
          addedOffNames.add(normName);
          addedOffCoords.push({ lat: pw.lat, lng: pw.lng });
          spots.push({
            id: `tn-pw-off-${pw.id}`,
            name: pw.name,
            type: 'offstreet',
            address: pw.address || matchedMap?.address || '台南市路外停車場',
            lat: pw.lat,
            lng: pw.lng,
            distanceMeters: haversineMeters(lat, lng, pw.lat, pw.lng),
            availableSpaces: pw.availableSpaces,
            totalSpaces: pw.totalSpaces ?? matchedMap?.totalSpaces ?? null,
            chargingAvailableSpaces: pw.chargingAvailableSpaces,
            chargingTotalSpaces: pw.chargingTotalSpaces,
            fareDescription,
            serviceStatus: '營業中',
            updatedAt: pw.updatedAt ?? matchedMap?.updatedAt ?? null,
            facilities,
            availableFacilities: pw.availableFacilities,
            unavailableFacilities: pw.unavailableFacilities,
          });
        }

        for (const cp of parkings) {
          if (cp.availableSpaces <= 0) continue;
          const normName = cp.name.replace(/\s+/g, '');
          if (addedOffNames.has(normName)) continue;
          const nearDup = addedOffCoords.some(
            (c) => haversineMeters(c.lat, c.lng, cp.lat, cp.lng) < 45
          );
          if (nearDup) continue;
          spots.push({
            id: `tn-off-${cp.id}`,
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

      if (wantOnStreet) {
        for (const pw of parkwebEntries) {
          if (pw.type !== 'onstreet' || pw.availableSpaces <= 0) continue;
          const normName = pw.name.replace(/\s+/g, '');
          addedOnNames.add(normName);
          spots.push({
            id: `tn-pw-on-${pw.id}`,
            name: pw.name,
            type: 'onstreet',
            address: pw.address || `台南市 ${pw.name}`,
            lat: pw.lat,
            lng: pw.lng,
            distanceMeters: haversineMeters(lat, lng, pw.lat, pw.lng),
            availableSpaces: pw.availableSpaces,
            totalSpaces: pw.totalSpaces,
            chargingAvailableSpaces: pw.chargingAvailableSpaces,
            chargingTotalSpaces: pw.chargingTotalSpaces,
            fareDescription: pw.fareDescription,
            serviceStatus: '即時空位',
            updatedAt: pw.updatedAt,
            facilities: pw.facilities,
            availableFacilities: pw.availableFacilities,
            unavailableFacilities: pw.unavailableFacilities,
          });
        }

        for (const road of roads) {
          if (road.availableSpaces <= 0) continue;
          if (addedOnNames.has(road.roadName.replace(/\s+/g, ''))) continue;
          spots.push({
            id: `tn-on-${road.roadId}`,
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

      const parkwebOffCount = parkwebEntries.filter((e) => e.type === 'offstreet').length;
      const parkwebOnCount = parkwebEntries.filter((e) => e.type === 'onstreet').length;

      const nlscLandmarks = await waitNlscFast(true);
      return computeFusedNearestPayload({
        lat,
        lng,
        wantOffStreet,
        officialSpots: spots,
        officialMeta: {
          city,
          filter,
          totalOffStreetWithData: Math.max(parkwebOffCount, parkings.length),
          totalOnStreetWithData: Math.max(parkwebOnCount, roads.length),
          onStreetAvailableInCity: true,
          dataSource: 'tainan',
          fetchedAt: new Date().toISOString(),
        },
        nlscLandmarks,
      });
    }

    if (city === 'Chiayi') {
      if (!wantOffStreet) {
        return {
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
        };
      }
      const lots = await fetchChiayiParkingLotsDirect(forceRefresh);
      const spots: ParkingSpotItem[] = lots.map((lot) => ({
        id: lot.id,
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
        isStatic: false,
      }));
      const nlscLandmarks = await waitNlscFast(true);
      return computeFusedNearestPayload({
        lat,
        lng,
        wantOffStreet: true,
        officialSpots: spots,
        officialMeta: {
          city,
          filter,
          totalOffStreetWithData: lots.length,
          totalOnStreetWithData: 0,
          onStreetAvailableInCity: false,
          dataSource: 'chiayi',
          dataMode: 'realtime',
          fetchedAt: new Date().toISOString(),
        },
        nlscLandmarks,
      });
    }

    if (city === 'YunlinCounty') {
      if (!wantOffStreet) {
        return {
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
        };
      }
      const lots = await fetchYunlinStaticLotsDirect();
      const spots: ParkingSpotItem[] = lots.map((lot) => ({
        id: `yl-off-${lot.id}`,
        name: lot.name,
        type: 'offstreet',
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
      }));
      const nlscLandmarks = await waitNlscFast(true);
      return computeFusedNearestPayload({
        lat,
        lng,
        wantOffStreet: true,
        officialSpots: spots,
        officialMeta: {
          city,
          filter,
          totalOffStreetWithData: lots.length,
          totalOnStreetWithData: 0,
          onStreetAvailableInCity: false,
          dataSource: 'yunlin',
          dataMode: 'static',
          fetchedAt: new Date().toISOString(),
        },
        nlscLandmarks,
      });
    }

    if (city === 'MiaoliCounty') {
      if (!wantOffStreet) {
        return {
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
        };
      }
      const lots = await fetchMiaoliParkingLotsDirect();
      const spots: ParkingSpotItem[] = lots.map((lot) => ({
        id: `ml-off-${lot.id}`,
        name: lot.name,
        type: 'offstreet',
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
      }));
      const nlscLandmarks = await waitNlscFast(true);
      return computeFusedNearestPayload({
        lat,
        lng,
        wantOffStreet: true,
        officialSpots: spots,
        officialMeta: {
          city,
          filter,
          totalOffStreetWithData: lots.length,
          totalOnStreetWithData: 0,
          onStreetAvailableInCity: false,
          dataSource: 'miaoli',
          dataMode: 'static',
          fetchedAt: new Date().toISOString(),
        },
        nlscLandmarks,
      });
    }

    if (city === 'HsinchuCounty') {
      if (!wantOffStreet) {
        return {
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
        };
      }
      const lots = await fetchHsinchuCountyStaticLotsDirect();
      const spots: ParkingSpotItem[] = lots.map((lot) => ({
        id: lot.id,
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
        facilities: detectFacilitiesFromTexts(lot.fareDescription),
      }));
      const nlscLandmarks = await waitNlscFast(true);
      return computeFusedNearestPayload({
        lat,
        lng,
        wantOffStreet: true,
        officialSpots: spots,
        officialMeta: {
          city,
          filter,
          totalOffStreetWithData: lots.length,
          totalOnStreetWithData: 0,
          onStreetAvailableInCity: false,
          dataSource: 'hcpark',
          dataMode: 'static',
          fetchedAt: new Date().toISOString(),
        },
        nlscLandmarks,
      });
    }

    if (city === 'ChiayiCounty') {
      if (!wantOffStreet) {
        return {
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
        };
      }
      const nlscLandmarks = await nlscPromise;
      return computeFusedNearestPayload({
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
      });
    }

    return null;
  } catch {
    return null;
  }
}

export async function tryFetchDirectOnStreetViewport(params: {
  city: string;
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
  forceRefresh?: boolean;
  signal?: AbortSignal;
}): Promise<OnStreetViewportResponse | null> {
  const { city, minLat, maxLat, minLng, maxLng, forceRefresh = false, signal } = params;
  if (!canDirectFetchCity(city)) {
    return null;
  }
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  const centerLat = (minLat + maxLat) / 2;
  const centerLng = (minLng + maxLng) / 2;

  try {
    if (city === 'Taipei') {
      const rows = await fetchTaipeiParksDirect(centerLng, centerLat, 5, forceRefresh).catch(
        () => [] as TaipeiDirectRawPark[]
      );
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

      const candidates: Array<{
        dist: number;
        item: TaipeiDirectRawPark;
        lat: number;
        lng: number;
      }> = [];

      for (const item of rows) {
        if (String(item.remark ?? '').trim() === '設備調整中') continue;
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

      const stalls: OnStreetStallItem[] = [];
      const seenIds = new Set<string>();
      for (let idx = 0; idx < candidates.length && stalls.length < 250; idx += 1) {
        const { item, lat: itemLat, lng: itemLng } = candidates[idx];
        const streetName = String(item.parkName ?? '').trim() || '台北市路邊停車格';
        const stallCode = String(item.parkId ?? '').trim() || String(idx + 1);
        let id = `${streetName}-${stallCode}`;
        if (seenIds.has(id)) id = `${streetName}-${stallCode}-${idx}`;
        seenIds.add(id);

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
        stalls.push({
          id,
          stallCode,
          segmentId: streetName,
          segmentName: streetName,
          lat: itemLat,
          lng: itemLng,
          status,
          statusLabel,
          fareDescription: payex
            ? servicetime
              ? `${payex} (${servicetime})`
              : payex
            : '依路段公告費率計費',
          updatedAt: item.deviceUpdateTime ?? item.udt ?? item.updateTime ?? null,
        });
      }

      return {
        segments: [],
        stalls,
        meta: {
          city,
          hasSpotCoordinates: stalls.length > 0,
          dataSource: 'itaipeiparking',
          isStatic: stalls.length === 0,
          fetchedAt: new Date().toISOString(),
        },
      };
    }

    if (city === 'Kaohsiung') {
      const smartStalls = await fetchKaohsiungSmartDirect(forceRefresh);
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (smartStalls.length === 0) {
        return null;
      }
      const candidates: Array<{ dist: number; stall: ParsedKhSmartStall }> = [];
      for (const stall of smartStalls) {
        if (stall.spaceType === '計程車格' || stall.spaceType === '大型車格') continue;
        if (stall.lat < minLat || stall.lat > maxLat || stall.lng < minLng || stall.lng > maxLng) continue;
        candidates.push({ dist: haversineMeters(centerLat, centerLng, stall.lat, stall.lng), stall });
      }
      candidates.sort((a, b) => a.dist - b.dist);

      const stalls: OnStreetStallItem[] = [];
      const seenIds = new Set<string>();
      for (const { stall } of candidates.slice(0, 250)) {
        const id = `kh-${stall.id}`;
        if (seenIds.has(id)) continue;
        seenIds.add(id);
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
        stalls.push({
          id,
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
      return {
        segments: [],
        stalls,
        meta: { city, hasSpotCoordinates: true, dataSource: 'kaohsiung', fetchedAt: new Date().toISOString() },
      };
    }

    if (city === 'Taoyuan') {
      const roads = await fetchTaoyuanOnStreetDirect(forceRefresh);
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const candidates: Array<{ dist: number; stall: ParsedTaoyuanStall }> = [];
      for (const road of roads) {
        for (const stall of road.stalls) {
          if (stall.lat < minLat || stall.lat > maxLat || stall.lng < minLng || stall.lng > maxLng) continue;
          candidates.push({ dist: haversineMeters(centerLat, centerLng, stall.lat, stall.lng), stall });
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
      const stalls: OnStreetStallItem[] = [];
      const seenIds = new Set<string>();
      for (const { stall } of candidates.slice(0, 250)) {
        const id = `ty-${stall.id}`;
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        const typeSuffix = gdTypeSuffixMap[stall.gdType];
        const displayRoad = typeSuffix ? `${stall.roadDisplayName}（${typeSuffix}）` : stall.roadDisplayName;
        const statusLabel =
          stall.status === 'available'
            ? '動態空位（桃園市交通資訊網）'
            : stall.status === 'occupied'
              ? '動態已佔用（桃園市交通資訊網）'
              : '無即時感測/靜態（桃園市交通資訊網）';
        stalls.push({
          id,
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
      return {
        segments: [],
        stalls,
        meta: { city, hasSpotCoordinates: true, dataSource: 'taoyuan', fetchedAt: new Date().toISOString() },
      };
    }

    if (city === 'ChanghuaCounty') {
      const [smartStalls, allRoads] = await Promise.all([
        fetchChanghuaSmartDirect(forceRefresh),
        fetchChanghuaRoadsDirect().catch(() => [] as OnStreetSegmentGeometryItem[]),
      ]);
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const segments: OnStreetSegmentGeometryItem[] = [];
      for (const seg of allRoads) {
        const inBox = seg.paths.some((line) =>
          line.some((pt) => pt.lat >= minLat && pt.lat <= maxLat && pt.lng >= minLng && pt.lng <= maxLng)
        );
        if (!inBox) continue;
        segments.push(seg);
        if (segments.length >= 80) break;
      }
      const candidates: Array<{ dist: number; stall: ParsedChSmartStall }> = [];
      for (const stall of smartStalls) {
        if (stall.lat < minLat || stall.lat > maxLat || stall.lng < minLng || stall.lng > maxLng) continue;
        candidates.push({ dist: haversineMeters(centerLat, centerLng, stall.lat, stall.lng), stall });
      }
      candidates.sort((a, b) => a.dist - b.dist);
      const stalls: OnStreetStallItem[] = [];
      const seenIds = new Set<string>();
      for (const { stall } of candidates.slice(0, 250)) {
        const id = `ch-${stall.id}`;
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        stalls.push({
          id,
          stallCode: stall.stallCode,
          segmentId: stall.roadName,
          segmentName:
            stall.spaceTypeCode !== '1' ? `${stall.roadName}（${stall.spaceTypeLabel}）` : stall.roadName,
          lat: stall.lat,
          lng: stall.lng,
          status: stall.status,
          statusLabel: stall.statusLabel,
          fareDescription: stall.fareDescription,
          updatedAt: stall.updatedAt,
        });
      }
      return {
        segments,
        stalls,
        meta: { city, hasSpotCoordinates: true, dataSource: 'changhua', fetchedAt: new Date().toISOString() },
      };
    }

    if (city === 'Taichung') {
      const halfDiag = Math.min(
        2500,
        Math.max(500, Math.ceil(haversineMeters(centerLat, centerLng, maxLat, maxLng) * 1.15))
      );
      const [atisStalls, motoretagStalls] = await Promise.all([
        fetchTaichungAtisSectionStallsDirect(centerLat, centerLng, halfDiag, forceRefresh).catch(
          () => [] as ParsedTcAtisStall[]
        ),
        fetchTaichungStallsDirect(forceRefresh).catch(() => [] as ParsedTcStreetStall[]),
      ]);
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const typeSuffixMap: Record<string, string> = {
        '1': '身障車格',
        '2': '卸貨車格',
        '4': '親子車格',
      };

      if (atisStalls.length > 0) {
        const psTypeByKey = new Map<string, string>();
        for (const st of motoretagStalls) {
          psTypeByKey.set(`${st.sectionId}:${st.psId}`, st.psType);
        }
        const candidates: Array<{ dist: number; stall: ParsedTcAtisStall }> = [];
        for (const stall of atisStalls) {
          if (stall.lat < minLat || stall.lat > maxLat || stall.lng < minLng || stall.lng > maxLng) {
            continue;
          }
          candidates.push({ dist: haversineMeters(centerLat, centerLng, stall.lat, stall.lng), stall });
        }
        candidates.sort((a, b) => a.dist - b.dist);

        const stalls: OnStreetStallItem[] = [];
        const seenIds = new Set<string>();
        for (const { stall } of candidates.slice(0, 250)) {
          const id = `tc-${stall.sectionId}-${stall.psId}`;
          if (seenIds.has(id)) continue;
          seenIds.add(id);
          const psType = psTypeByKey.get(`${stall.sectionId}:${stall.psId}`) ?? '0';
          const typeSuffix = typeSuffixMap[psType];
          const roadName = stall.section || `路段 ${stall.sectionId}`;
          stalls.push({
            id,
            stallCode: stall.psId,
            segmentId: roadName,
            segmentName: typeSuffix ? `${roadName}（${typeSuffix}）` : roadName,
            lat: stall.lat,
            lng: stall.lng,
            status: stall.status,
            statusLabel:
              stall.status === 'available'
                ? '動態空位（臺中交通網）'
                : '動態已佔用（臺中交通網）',
            fareDescription: stall.note || '依台中市路邊停車公告費率計費',
            updatedAt: stall.updatedAt,
          });
        }
        return {
          segments: [],
          stalls,
          meta: { city, hasSpotCoordinates: true, dataSource: 'taichung', fetchedAt: new Date().toISOString() },
        };
      }

      const candidates: Array<{ dist: number; stall: ParsedTcStreetStall }> = [];
      for (const stall of motoretagStalls) {
        if (stall.lat < minLat || stall.lat > maxLat || stall.lng < minLng || stall.lng > maxLng) continue;
        candidates.push({ dist: haversineMeters(centerLat, centerLng, stall.lat, stall.lng), stall });
      }
      candidates.sort((a, b) => a.dist - b.dist);
      const selected = candidates.slice(0, 250);
      const pairs: Array<{ sectionId: string; psId: string }> = [];
      const seenSecs = new Set<string>();
      for (const { stall } of selected) {
        if (seenSecs.has(stall.sectionId)) continue;
        seenSecs.add(stall.sectionId);
        pairs.push({ sectionId: stall.sectionId, psId: stall.psId });
      }
      const sectionDetails = await fetchTaichungSectionDetailsDirect(pairs);
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const stalls: OnStreetStallItem[] = [];
      const seenIds = new Set<string>();
      for (const { stall } of selected) {
        const id = `tc-${stall.sectionId}-${stall.psId}`;
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        const detail = sectionDetails.get(stall.sectionId);
        const roadName = detail?.roadName ?? `路段 ${stall.sectionId}`;
        const typeSuffix = typeSuffixMap[stall.psType];
        const status: 'available' | 'occupied' = stall.status === 0 ? 'available' : 'occupied';
        stalls.push({
          id,
          stallCode: stall.psId,
          segmentId: roadName,
          segmentName: typeSuffix ? `${roadName}（${typeSuffix}）` : roadName,
          lat: stall.lat,
          lng: stall.lng,
          status,
          statusLabel: status === 'available' ? '動態空位（臺中交通網）' : '動態已佔用（臺中交通網）',
          fareDescription: detail?.fareDescription ?? '依台中市路邊停車公告費率計費',
          updatedAt: detail?.updatedAt ?? null,
        });
      }
      return {
        segments: [],
        stalls,
        meta: { city, hasSpotCoordinates: true, dataSource: 'taichung', fetchedAt: new Date().toISOString() },
      };
    }

    if (city === 'Hsinchu') {
      const snapshot = await fetchHsinchuPassDirect(centerLat, centerLng, forceRefresh);
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const candidates: Array<{ dist: number; stall: ParsedHsinchuStall }> = [];
      for (const stall of snapshot.onStreetStalls) {
        if (stall.lat < minLat || stall.lat > maxLat || stall.lng < minLng || stall.lng > maxLng) continue;
        candidates.push({ dist: haversineMeters(centerLat, centerLng, stall.lat, stall.lng), stall });
      }
      candidates.sort((a, b) => a.dist - b.dist);
      const stalls: OnStreetStallItem[] = [];
      const seenIds = new Set<string>();
      for (const { stall } of candidates.slice(0, 250)) {
        const id = `hc-${stall.id}`;
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        stalls.push({
          id,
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
      return {
        segments: [],
        stalls,
        meta: { city, hasSpotCoordinates: true, dataSource: 'hsinchupass', fetchedAt: new Date().toISOString() },
      };
    }

    if (city === 'NantouCounty') {
      const [staticData, smartStalls] = await Promise.all([
        fetchNantouStaticDirect(),
        fetchNantouSmartDirect(forceRefresh).catch(() => [] as NantouSmartStall[]),
      ]);
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const segments: OnStreetSegmentGeometryItem[] = staticData.segments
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
        if (stall.lat < minLat || stall.lat > maxLat || stall.lng < minLng || stall.lng > maxLng) continue;
        candidates.push({ dist: haversineMeters(centerLat, centerLng, stall.lat, stall.lng), stall });
      }
      candidates.sort((a, b) => a.dist - b.dist);
      const stalls: OnStreetStallItem[] = [];
      const seenIds = new Set<string>();
      for (const { stall } of candidates.slice(0, 250)) {
        const id = `nt-${stall.id}`;
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        stalls.push({
          id,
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
      return {
        segments,
        stalls,
        meta: {
          city,
          hasSpotCoordinates: stalls.length > 0,
          dataSource: 'nantou',
          isStatic: stalls.length === 0,
          fetchedAt: new Date().toISOString(),
        },
      };
    }

    if (city === 'YilanCounty') {
      const allStalls = await fetchYilanOnStreetDirect();
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const candidates: Array<{ dist: number; stall: ParsedYilanOnStall }> = [];
      for (const stall of allStalls) {
        if (stall.lat < minLat || stall.lat > maxLat || stall.lng < minLng || stall.lng > maxLng) continue;
        candidates.push({ dist: haversineMeters(centerLat, centerLng, stall.lat, stall.lng), stall });
      }
      candidates.sort((a, b) => a.dist - b.dist);
      const stalls: OnStreetStallItem[] = [];
      const seenIds = new Set<string>();
      for (const { stall } of candidates.slice(0, 250)) {
        const id = `yilan-${stall.id}`;
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        stalls.push({
          id,
          stallCode: stall.stallCode || undefined,
          segmentId: stall.displayRoad,
          segmentName: stall.displayRoad,
          lat: stall.lat,
          lng: stall.lng,
          status: 'unknown',
          statusLabel: '路邊停車格(依現場為主)',
          fareDescription: '依宜蘭縣路邊停車現場公告費率計費',
          updatedAt: stall.updatedAt,
        });
      }
      return {
        segments: [],
        stalls,
        meta: {
          city,
          hasSpotCoordinates: true,
          dataSource: 'yilan',
          isStatic: true,
          fetchedAt: new Date().toISOString(),
        },
      };
    }

    if (city === 'NewTaipei') {
      const halfDiag = Math.min(
        2500,
        Math.max(500, Math.ceil(haversineMeters(centerLat, centerLng, maxLat, maxLng) * 1.15))
      );
      const atisStalls = await fetchNtpcAtisSectionStallsDirect(
        centerLat,
        centerLng,
        halfDiag,
        forceRefresh
      ).catch(() => [] as ParsedNtpcAtisStallDirect[]);
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

      if (atisStalls.length > 0) {
        const candidates: Array<{ dist: number; stall: ParsedNtpcAtisStallDirect }> = [];
        for (const stall of atisStalls) {
          if (stall.lat < minLat || stall.lat > maxLat || stall.lng < minLng || stall.lng > maxLng) {
            continue;
          }
          candidates.push({
            dist: haversineMeters(centerLat, centerLng, stall.lat, stall.lng),
            stall,
          });
        }
        candidates.sort((a, b) => a.dist - b.dist);

        const stalls: OnStreetStallItem[] = [];
        const seenIds = new Set<string>();
        for (let idx = 0; idx < candidates.length && stalls.length < 250; idx += 1) {
          const { stall } = candidates[idx];
          const uniqueId = `ntpc-atis-${stall.id}`;
          if (seenIds.has(uniqueId)) continue;
          seenIds.add(uniqueId);
          stalls.push({
            id: uniqueId,
            stallCode: stall.psId,
            segmentId: stall.sectionId,
            segmentName: stall.section,
            lat: stall.lat,
            lng: stall.lng,
            polygon: stall.polygon,
            status: stall.status,
            statusLabel:
              stall.status === 'available'
                ? '動態空位（新北市智慧停車）'
                : stall.status === 'occupied'
                  ? '動態已佔用（新北市智慧停車）'
                  : '非收費時段/靜態（新北市智慧停車）',
            fareDescription: stall.note || '依新北市路邊停車公告費率計費',
            updatedAt: stall.updatedAt,
          });
        }
        return {
          segments: [],
          stalls,
          meta: {
            city,
            hasSpotCoordinates: true,
            dataSource: 'ntpc',
            fetchedAt: new Date().toISOString(),
          },
        };
      }

      const ntpcSnapshot = await fetchNtpcOnStreetStallsDirect(forceRefresh);
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (ntpcSnapshot.stalls.length === 0) {
        return null;
      }
      const candidates: Array<{ dist: number; stall: ParsedNtpcStall }> = [];
      for (const stall of ntpcSnapshot.stalls) {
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

      const stalls: OnStreetStallItem[] = [];
      const seenIds = new Set<string>();
      for (let idx = 0; idx < candidates.length && stalls.length < 250; idx += 1) {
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

        stalls.push({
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

      return {
        segments: [],
        stalls,
        meta: {
          city,
          hasSpotCoordinates: true,
          dataSource: 'ntpc',
          fetchedAt: new Date().toISOString(),
        },
      };
    }

    if (city === 'Tainan') {
      const [allSpaces, allRoads] = await Promise.all([
        fetchTainanSpacesDirect(forceRefresh),
        fetchTainanRoadsDirect(forceRefresh).catch(() => [] as ParsedTainanRoad[]),
      ]);
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

      const segments: OnStreetSegmentGeometryItem[] = [];
      const seenRoadIds = new Set<string>();
      for (const road of allRoads) {
        if (seenRoadIds.has(road.roadId)) continue;
        const inBox =
          (road.lat >= minLat &&
            road.lat <= maxLat &&
            road.lng >= minLng &&
            road.lng <= maxLng) ||
          road.paths.some((ring) =>
            ring.some(
              (pt) =>
                pt.lat >= minLat &&
                pt.lat <= maxLat &&
                pt.lng >= minLng &&
                pt.lng <= maxLng
            )
          );
        if (!inBox) continue;
        seenRoadIds.add(road.roadId);
        segments.push({
          id: road.roadId,
          name: road.roadName,
          paths: road.paths,
          availableSpaces: road.availableSpaces,
          totalSpaces: road.totalSpaces,
          fareDescription: '依台南市路邊停車公告費率計費',
        });
        if (segments.length >= 80) break;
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

      const stalls: OnStreetStallItem[] = [];
      const seenIds = new Set<string>();
      for (let idx = 0; idx < candidates.length && stalls.length < 250; idx += 1) {
        const { space } = candidates[idx];
        const uniqueId = `tn-${space.id}`;
        if (seenIds.has(uniqueId)) continue;
        seenIds.add(uniqueId);

        const status: 'available' | 'occupied' =
          space.parked === 0 ? 'available' : 'occupied';
        const statusLabel =
          status === 'available'
            ? '動態空位（台南停車地圖）'
            : '動態已佔用（台南停車地圖）';

        stalls.push({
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

      return {
        segments,
        stalls,
        meta: {
          city,
          hasSpotCoordinates: true,
          dataSource: 'tainan',
          fetchedAt: new Date().toISOString(),
        },
      };
    }

    if (
      city === 'Keelung' ||
      city === 'TaitungCounty' ||
      city === 'LienchiangCounty' ||
      city === 'Chiayi' ||
      city === 'MiaoliCounty' ||
      city === 'YunlinCounty' ||
      city === 'HsinchuCounty' ||
      city === 'ChiayiCounty'
    ) {
      return {
        segments: [],
        stalls: [],
        meta: {
          city,
          hasSpotCoordinates: false,
          dataSource:
            city === 'Keelung'
              ? 'keelung'
              : city === 'TaitungCounty'
                ? 'taitung'
                : city === 'LienchiangCounty'
                  ? 'matsu'
                  : city === 'Chiayi'
                    ? 'chiayi'
                    : city === 'MiaoliCounty'
                      ? 'miaoli'
                      : city === 'YunlinCounty'
                        ? 'yunlin'
                        : city === 'HsinchuCounty'
                          ? 'hcpark'
                          : city === 'ChiayiCounty'
                            ? 'nlsc'
                            : 'static',
          isStatic:
            city === 'MiaoliCounty' ||
            city === 'YunlinCounty' ||
            city === 'HsinchuCounty' ||
            city === 'ChiayiCounty',
          fetchedAt: new Date().toISOString(),
        },
      };
    }

    return null;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    return null;
  }
}

export interface DirectEvRealtimeRecord {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  availableSpaces: number;
  totalSpaces: number | null;
  chargingRate?: string | null;
  updatedAt: string | null;
  source: string;
}

export interface DirectEvRealtimePayload {
  records: DirectEvRealtimeRecord[];
  tdxLiveByStationId: Record<
    string,
    { availableSpaces: number; totalSpaces: number | null; updatedAt: string | null }
  >;
  sources: string[];
}

export async function tryFetchDirectEvRealtime(params: {
  lat: number;
  lng: number;
  cityCode?: string;
  radiusMeters?: number;
  forceRefresh?: boolean;
}): Promise<DirectEvRealtimePayload | null> {
  if (!isCapacitorNative()) {
    return null;
  }
  const { lat, lng, cityCode, radiusMeters = 5000, forceRefresh = false } = params;
  const searchRadius = Math.max(radiusMeters, 3000);
  const records: DirectEvRealtimeRecord[] = [];
  const sources = new Set<string>();

  try {
    const city = cityCode || '';

    if (city === 'NewTaipei' || (!city && lat >= 24.65 && lat <= 25.32 && lng >= 121.25 && lng <= 122.02)) {
      const lots = await fetchNtpcAtisOffStreetLotsDirect(forceRefresh).catch(
        () => [] as ParsedNtpcAtisLotDirect[]
      );
      for (const lot of lots) {
        if (lot.chargingAvailableSpaces === null) continue;
        if (haversineMeters(lat, lng, lot.lat, lot.lng) > searchRadius) continue;
        records.push({
          id: `ntpc-ev-${lot.id}`,
          name: lot.name,
          address: lot.address,
          lat: lot.lat,
          lng: lot.lng,
          availableSpaces: lot.chargingAvailableSpaces,
          totalSpaces: lot.chargingTotalSpaces,
          updatedAt: lot.updatedAt,
          source: '新北市智慧停車即時充電樁',
        });
        sources.add('新北市智慧停車即時充電樁');
      }
    }

    if (city === 'Taipei' || (!city && lat >= 24.96 && lat <= 25.22 && lng >= 121.45 && lng <= 121.67)) {
      const rows = await fetchTaipeiParksDirect(lng, lat, 1, forceRefresh).catch(
        () => [] as TaipeiDirectRawPark[]
      );
      for (const row of rows) {
        const chAvailRaw =
          row.chargeStation !== null &&
          row.chargeStation !== undefined &&
          String(row.chargeStation).trim() !== ''
            ? Number(row.chargeStation)
            : NaN;
        if (!Number.isFinite(chAvailRaw) || chAvailRaw < 0) continue;
        const pLat = Number(row.lat);
        const pLng = Number(row.lon);
        const parkId = String(row.parkId ?? '').trim();
        const parkName = String(row.parkName ?? '').trim();
        if (!parkId || !parkName || !Number.isFinite(pLat) || !Number.isFinite(pLng)) continue;
        if (haversineMeters(lat, lng, pLat, pLng) > searchRadius) continue;
        const chTotalRaw = Number(row.chargeStationTotalNum);
        const chTotal =
          Number.isFinite(chTotalRaw) && chTotalRaw > 0
            ? Math.floor(chTotalRaw)
            : Array.isArray(row.chargingCarInfo) && row.chargingCarInfo.length > 0
              ? row.chargingCarInfo.length
              : null;
        records.push({
          id: `tpe-ev-${parkId}`,
          name: parkName,
          address: String(row.address ?? '').trim() || '台北市路外停車場',
          lat: pLat,
          lng: pLng,
          availableSpaces: Math.floor(chAvailRaw),
          totalSpaces: chTotal,
          updatedAt: row.updateTime ?? row.deviceUpdateTime ?? row.udt ?? null,
          source: '臺北市即時充電樁',
        });
        sources.add('臺北市即時充電樁');
      }
    }

    if (city === 'Taichung' || (!city && lat >= 23.98 && lat <= 24.46 && lng >= 120.46 && lng <= 121.46)) {
      const staticLots = await fetchTaichungStaticDirect().catch(
        () => [] as ParsedTcStaticLot[]
      );
      const evCandidates = staticLots
        .filter((l) => l.evTotal > 0 && haversineMeters(lat, lng, l.lat, l.lng) <= searchRadius)
        .map((l) => ({ l, dist: haversineMeters(lat, lng, l.lat, l.lng) }))
        .sort((a, b) => a.dist - b.dist)
        .slice(0, 50);
      if (evCandidates.length > 0) {
        const details = await fetchTaichungLotDetailsDirect(
          evCandidates.map((c) => c.l.id),
          { includeFullCarLots: true }
        ).catch(() => [] as ParsedTcLotDetail[]);
        for (const lot of details) {
          if (lot.chargingAvailableSpaces === null) continue;
          records.push({
            id: `tc-ev-${lot.id}`,
            name: lot.name,
            address: lot.address,
            lat: lot.lat,
            lng: lot.lng,
            availableSpaces: lot.chargingAvailableSpaces,
            totalSpaces: lot.chargingTotalSpaces,
            chargingRate: lot.chargingRate,
            updatedAt: lot.updatedAt,
            source: '臺中交通網即時充電樁',
          });
          sources.add('臺中交通網即時充電樁');
        }
      }
    }

    if (city === 'Taoyuan' || (!city && lat >= 24.58 && lat <= 25.14 && lng >= 120.98 && lng <= 121.48)) {
      const lots = await fetchTaoyuanOffStreetDirect(forceRefresh).catch(
        () => [] as ParsedTaoyuanLot[]
      );
      for (const lot of lots) {
        if (lot.chargingAvailableSpaces === null) continue;
        if (haversineMeters(lat, lng, lot.lat, lot.lng) > searchRadius) continue;
        records.push({
          id: `ty-ev-${lot.id}`,
          name: lot.name,
          address: lot.address,
          lat: lot.lat,
          lng: lot.lng,
          availableSpaces: lot.chargingAvailableSpaces,
          totalSpaces: lot.chargingTotalSpaces,
          updatedAt: lot.updatedAt,
          source: '桃園輕鬆GO即時充電樁',
        });
        sources.add('桃園輕鬆GO即時充電樁');
      }
    }

    if (city === 'Tainan' || (!city && lat >= 22.88 && lat <= 23.42 && lng >= 120.02 && lng <= 120.66)) {
      const pwEntries = await fetchTainanParkwebEntriesDirect(forceRefresh).catch(
        () => [] as ParsedTainanParkwebDirect[]
      );
      for (const pw of pwEntries) {
        if (pw.chargingAvailableSpaces === null) continue;
        if (haversineMeters(lat, lng, pw.lat, pw.lng) > searchRadius) continue;
        records.push({
          id: `tn-ev-${pw.id}`,
          name: pw.name,
          address: pw.address,
          lat: pw.lat,
          lng: pw.lng,
          availableSpaces: pw.chargingAvailableSpaces,
          totalSpaces: pw.chargingTotalSpaces,
          updatedAt: pw.updatedAt,
          source: '台南好停即時充電樁',
        });
        sources.add('台南好停即時充電樁');
      }
    }

    return {
      records,
      tdxLiveByStationId: {},
      sources: Array.from(sources),
    };
  } catch {
    return null;
  }
}
