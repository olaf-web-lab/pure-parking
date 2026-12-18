import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BookmarkCheck, MessageSquareWarning, Plus } from 'lucide-react';
import { AdMobRewardedModal } from './components/AdMobRewardedModal';
import { AndroidShell } from './components/AndroidShell';
import { FixedLocationsModal } from './components/FixedLocationsModal';
import { NavigationBanner, NavigationBottomDock } from './components/NavigationHud';
import { ParkingBottomSheet } from './components/ParkingBottomSheet';
import { ParkingMapView } from './components/ParkingMapView';
import { OfflineIndicator, PWAInstallButton } from './components/PWAInstallButton';
import { ReportIssueModal } from './components/ReportIssueModal';
import { reportAdPlaybackIssue } from './lib/admob';
import { apiUrl } from './lib/api';
import { tryFetchDirectNearestParking } from './lib/directParking';
import {
  prefetchTdxStaticManifest,
  tryBuildClientStaticTdxNearestResponse,
} from './lib/tdxStaticJson';
import {
  clearEvLimitReachedLocally,
  fetchEvStationStatus,
  isEvLimitReachedLocallyToday,
  markEvLimitReachedLocallyToday,
  reportEvLimitIssueOnce,
} from './lib/evStations';
import { getCurrentGpsPosition } from './lib/geolocation';
import {
  LANDMARK_PRESETS,
  resolveTaiwanCity,
  TAIWAN_CITIES,
} from './data/taiwanLocations';
import type {
  ActiveRouteSummary,
  EvChargingStationItem,
  LandmarkPreset,
  NearestParkingResponse,
  OnStreetStallItem,
  ParkingDataMode,
  ParkingDataSource,
  ParkingFilterType,
  ParkingSpotItem,
} from './types/parking';

const MAX_REFRESH_COUNT = 10;
const PURE_STATIC_CITIES = new Set([
  'HsinchuCounty',
  'YunlinCounty',
  'ChiayiCounty',
  'MiaoliCounty',
  'PenghuCounty',
  'KinmenCounty',
]);
const FIXED_LOCATIONS_STORAGE_KEY = 'parkpulse_fixed_locations_v1';
const REFRESH_QUOTA_STORAGE_KEY = 'parkpulse_refresh_remaining_v1';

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

const ALLOWED_CITY_CODES = new Set(TAIWAN_CITIES.map((c) => c.code));

function pickCustomFallbackLocation(locations: LandmarkPreset[]): LandmarkPreset {
  return locations.find((loc) => loc.isCustom) ?? locations[0] ?? LANDMARK_PRESETS[0];
}

function loadSavedFixedLocations(): LandmarkPreset[] {
  try {
    const raw = window.localStorage.getItem(FIXED_LOCATIONS_STORAGE_KEY);
    if (!raw) return LANDMARK_PRESETS;
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) return LANDMARK_PRESETS;
    const valid = parsed.filter(
      (item): item is LandmarkPreset =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as LandmarkPreset).id === 'string' &&
        (item as LandmarkPreset).id !== 'xinyi-101' &&
        typeof (item as LandmarkPreset).label === 'string' &&
        (item as LandmarkPreset).label.trim().length > 0 &&
        typeof (item as LandmarkPreset).cityCode === 'string' &&
        ALLOWED_CITY_CODES.has((item as LandmarkPreset).cityCode) &&
        Number.isFinite((item as LandmarkPreset).lat) &&
        (item as LandmarkPreset).lat >= -90 &&
        (item as LandmarkPreset).lat <= 90 &&
        Number.isFinite((item as LandmarkPreset).lng) &&
        (item as LandmarkPreset).lng >= -180 &&
        (item as LandmarkPreset).lng <= 180
    );
    return valid.length > 0 ? valid : LANDMARK_PRESETS;
  } catch {
    return LANDMARK_PRESETS;
  }
}

function loadSavedRefreshRemaining(): number {
  try {
    const raw = window.localStorage.getItem(REFRESH_QUOTA_STORAGE_KEY);
    if (raw === null) return MAX_REFRESH_COUNT;
    const n = Number(raw);
    if (!Number.isFinite(n)) return MAX_REFRESH_COUNT;
    return Math.min(MAX_REFRESH_COUNT, Math.max(0, Math.floor(n)));
  } catch {
    return MAX_REFRESH_COUNT;
  }
}

export default function App() {
  const [fixedLocations, setFixedLocations] = useState<LandmarkPreset[]>(loadSavedFixedLocations);
  const [refreshRemaining, setRefreshRemaining] = useState<number>(loadSavedRefreshRemaining);

  const initialPreset = pickCustomFallbackLocation(fixedLocations);
  const [origin, setOrigin] = useState({
    lat: initialPreset.lat,
    lng: initialPreset.lng,
    label: initialPreset.label,
    cityCode: initialPreset.cityCode,
    presetId: initialPreset.id as string | null,
  });
  const [originNonce, setOriginNonce] = useState(0);

  const [currentMapCenter, setCurrentMapCenter] = useState({
    lat: initialPreset.lat,
    lng: initialPreset.lng,
  });
  const [activeQueryLocation, setActiveQueryLocation] = useState({
    lat: initialPreset.lat,
    lng: initialPreset.lng,
    cityCode: initialPreset.cityCode,
  });

  const [fixedModalOpen, setFixedModalOpen] = useState(false);
  const [reportModalOpen, setReportModalOpen] = useState(false);
  const [isPickingLocation, setIsPickingLocation] = useState(false);
  const [pickedCoordinate, setPickedCoordinate] = useState<{
    lat: number;
    lng: number;
    nonce: number;
  } | null>(null);
  const [adModalOpen, setAdModalOpen] = useState(false);
  const [evLimitReached, setEvLimitReached] = useState<boolean>(isEvLimitReachedLocallyToday);
  const [evResetNonce, setEvResetNonce] = useState(0);

  const [gpsNotice, setGpsNotice] = useState<string | null>(null);
  const [filter, setFilter] = useState<ParkingFilterType>('all');

  const [spots, setSpots] = useState<ParkingSpotItem[]>([]);
  const [onStreetAvailableInCity, setOnStreetAvailableInCity] = useState(true);
  const [dataSource, setDataSource] = useState<ParkingDataSource>('itaipeiparking');
  const [dataMode, setDataMode] = useState<ParkingDataMode>('realtime');
  const [nlscSupplemented, setNlscSupplemented] = useState(false);
  const [loadingSpots, setLoadingSpots] = useState(true);
  const [spotsError, setSpotsError] = useState<string | null>(null);

  const [selectedSpot, setSelectedSpot] = useState<ParkingSpotItem | null>(null);
  const [spotSelectNonce, setSpotSelectNonce] = useState(0);
  const [isNavigating, setIsNavigating] = useState(false);
  const [routeSummary, setRouteSummary] = useState<ActiveRouteSummary | null>(null);
  const [routeLoading, setRouteLoading] = useState(false);
  const [routeError, setRouteError] = useState<string | null>(null);
  const [activeStepIndex, setActiveStepIndex] = useState(0);

  const skipInitialAutoGpsRef = useRef(false);
  const skipNextOriginEffectFetchRef = useRef(false);
  const fixedLocationsRef = useRef<LandmarkPreset[]>(fixedLocations);
  fixedLocationsRef.current = fixedLocations;
  const originNonceRef = useRef(originNonce);
  originNonceRef.current = originNonce;

  useEffect(() => {
    try {
      window.localStorage.setItem(FIXED_LOCATIONS_STORAGE_KEY, JSON.stringify(fixedLocations));
    } catch {
      // Ignore storage quota errors
    }
  }, [fixedLocations]);

  useEffect(() => {
    try {
      window.localStorage.setItem(REFRESH_QUOTA_STORAGE_KEY, String(refreshRemaining));
    } catch {
      // Ignore storage quota errors
    }
  }, [refreshRemaining]);

  const fetchNearestSpots = useCallback(
    async (
      lat: number,
      lng: number,
      cityCode: string,
      activeFilter: ParkingFilterType,
      forceRefresh = false
    ) => {
      setLoadingSpots(true);
      setSpotsError(null);
      try {
        let payload: (Partial<NearestParkingResponse> & { code?: string; error?: string }) | null =
          null;

        const directPayload = await tryFetchDirectNearestParking({
          lat,
          lng,
          city: cityCode,
          filter: activeFilter,
          forceRefresh,
        });

        if (
          directPayload &&
          (directPayload.spots.length > 0 ||
            directPayload.meta.totalOffStreetWithData > 0 ||
            directPayload.meta.totalOnStreetWithData > 0 ||
            (activeFilter === 'onstreet' &&
              directPayload.meta.onStreetAvailableInCity === false))
        ) {
          payload = directPayload;
        } else {
          const params = new URLSearchParams({
            lat: String(lat),
            lng: String(lng),
            city: cityCode,
            filter: activeFilter,
          });
          if (forceRefresh) {
            params.set('refresh', '1');
          }
          const resp = await fetch(apiUrl(`/api/parking/nearest?${params.toString()}`), {
            cache: 'no-store',
          });
          const serverPayload = (await resp.json().catch(() => ({}))) as Partial<NearestParkingResponse> & {
            code?: string;
            error?: string;
          };

          if (resp.status === 401 && serverPayload.code === 'TDX_CREDENTIALS_MISSING') {
            const staticTdxPayload = await tryBuildClientStaticTdxNearestResponse({
              lat,
              lng,
              city: cityCode,
              filter: activeFilter,
            });
            if (staticTdxPayload) {
              payload = staticTdxPayload;
            } else {
              setSpotsError(
                '此縣市目前未配置 TDX 服務金鑰，請選擇台北市、新北市、基隆市、桃園市、新竹市、新竹縣、苗栗縣、台中市、彰化縣、南投縣、雲林縣、嘉義市、嘉義縣、台南市、高雄市、宜蘭縣、台東縣或連江縣。'
              );
              setSpots([]);
              setSelectedSpot(null);
              return;
            }
          } else if (!resp.ok) {
            if (directPayload) {
              payload = directPayload;
            } else {
              const staticTdxPayload = await tryBuildClientStaticTdxNearestResponse({
                lat,
                lng,
                city: cityCode,
                filter: activeFilter,
              });
              if (staticTdxPayload) {
                payload = staticTdxPayload;
              } else {
                setSpotsError(serverPayload.error || '無法取得即時停車位資料。');
                setSpots([]);
                setSelectedSpot(null);
                return;
              }
            }
          } else {
            payload = serverPayload;
          }
        }

        const rawList = payload?.spots ?? [];
        const seenIds = new Set<string>();
        const list = rawList.filter((item) => {
          if (seenIds.has(item.id)) return false;
          seenIds.add(item.id);
          return true;
        });
        setSpots(list);
        setOnStreetAvailableInCity(payload.meta?.onStreetAvailableInCity ?? true);
        setNlscSupplemented(Boolean(payload.meta?.nlscSupplemented));
        setDataSource(
          payload.meta?.dataSource ??
            (cityCode === 'Taipei'
              ? 'itaipeiparking'
              : cityCode === 'NewTaipei'
                ? 'ntpc'
                : cityCode === 'Keelung'
                  ? 'keelung'
                  : cityCode === 'Taoyuan'
                    ? 'taoyuan'
                    : cityCode === 'Hsinchu'
                      ? 'hsinchupass'
                      : cityCode === 'HsinchuCounty'
                        ? 'hcpark'
                        : cityCode === 'MiaoliCounty'
                          ? 'miaoli'
                          : cityCode === 'Taichung'
                            ? 'taichung'
                            : cityCode === 'ChanghuaCounty'
                              ? 'changhua'
                              : cityCode === 'YunlinCounty'
                                ? 'yunlin'
                                : cityCode === 'Chiayi'
                                  ? 'chiayi'
                                  : cityCode === 'ChiayiCounty' ||
                                      cityCode === 'PingtungCounty' ||
                                      cityCode === 'PenghuCounty' ||
                                      cityCode === 'KinmenCounty'
                                    ? 'nlsc'
                                    : cityCode === 'Tainan'
                                      ? 'tainan'
                                      : cityCode === 'Kaohsiung'
                                        ? 'kaohsiung'
                                        : cityCode === 'NantouCounty'
                                          ? 'nantou'
                                          : cityCode === 'YilanCounty'
                                            ? 'yilan'
                                            : cityCode === 'TaitungCounty'
                                              ? 'taitung'
                                              : cityCode === 'LienchiangCounty'
                                                ? 'matsu'
                                                : PURE_STATIC_CITIES.has(cityCode)
                                                  ? 'static'
                                                  : 'tdx')
        );
        setDataMode(
          payload.meta?.dataMode ??
            (PURE_STATIC_CITIES.has(cityCode) ? 'static' : 'realtime')
        );
        setSelectedSpot((prev) => {
          if (prev?.id.startsWith('stall-')) {
            return prev;
          }
          if (prev && list.some((s) => s.id === prev.id)) {
            return list.find((s) => s.id === prev.id) ?? list[0] ?? null;
          }
          return list[0] ?? null;
        });
      } catch {
        const staticTdxPayload = await tryBuildClientStaticTdxNearestResponse({
          lat,
          lng,
          city: cityCode,
          filter: activeFilter,
        }).catch(() => null);
        if (staticTdxPayload) {
          setSpots(staticTdxPayload.spots);
          setOnStreetAvailableInCity(staticTdxPayload.meta.onStreetAvailableInCity);
          setNlscSupplemented(false);
          setDataSource('tdx');
          setDataMode('static');
          setSelectedSpot(staticTdxPayload.spots[0] ?? null);
        } else {
          setSpotsError('網路連線異常，無法取得即時停車位資料。');
        }
      } finally {
        setLoadingSpots(false);
      }
    },
    []
  );

  const applyOrigin = useCallback(
    (nextOrigin: {
      lat: number;
      lng: number;
      label: string;
      cityCode: string;
      presetId: string | null;
    }) => {
      setIsNavigating(false);
      setSelectedSpot(null);
      setSpots([]);
      setLoadingSpots(true);
      setRouteSummary(null);
      setActiveStepIndex(0);
      setOrigin(nextOrigin);
      setOriginNonce((n) => n + 1);
      setEvResetNonce((n) => n + 1);
      setActiveQueryLocation({
        lat: nextOrigin.lat,
        lng: nextOrigin.lng,
        cityCode: nextOrigin.cityCode,
      });
    },
    []
  );

  const requestGpsLocation = useCallback(
    (options?: { isInitialLaunch?: boolean }) => {
      const isInitialLaunch = Boolean(options?.isInitialLaunch);
      const customFallback = pickCustomFallbackLocation(fixedLocationsRef.current);

      const fallbackToCustom = (notice: string) => {
        if (isInitialLaunch) {
          if (skipInitialAutoGpsRef.current) return;
          applyOrigin({
            lat: customFallback.lat,
            lng: customFallback.lng,
            label: customFallback.label,
            cityCode: customFallback.cityCode,
            presetId: customFallback.id,
          });
        }
        setGpsNotice(notice);
      };

      if (typeof navigator === 'undefined' || !('geolocation' in navigator)) {
        fallbackToCustom(
          isInitialLaunch
            ? `裝置不支援 GPS 定位，已定位於「${customFallback.label}」`
            : '裝置不支援 GPS 定位，已維持目前固定地點'
        );
        return;
      }

      setGpsNotice('正在取得 GPS 定位…');
      void getCurrentGpsPosition({ initialLaunch: isInitialLaunch })
        .then(async ({ lat, lng }) => {
          if (isInitialLaunch && skipInitialAutoGpsRef.current) return;
          const nearestCity = await resolveTaiwanCity(lat, lng, { timeoutMs: 1200 });
          if (isInitialLaunch && skipInitialAutoGpsRef.current) return;
          if (!nearestCity) {
            if (isInitialLaunch) {
              fallbackToCustom(`目前 GPS 位置不在台灣服務範圍內，已定位於「${customFallback.label}」`);
            } else {
              setGpsNotice('此地點超出服務範圍');
              setSpotsError('此地點超出服務範圍');
              setSpots([]);
              setSelectedSpot(null);
            }
            return;
          }
          setGpsNotice(null);
          applyOrigin({
            lat,
            lng,
            label: '目前位置 (GPS)',
            cityCode: nearestCity.code,
            presetId: 'gps',
          });
        })
        .catch(() => {
          fallbackToCustom(
            isInitialLaunch
              ? `未取得 GPS 定位信號，已指向「${customFallback.label}」`
              : '未取得 GPS 定位信號，可使用固定地點快速切換'
          );
        });
    },
    [applyOrigin]
  );

  useEffect(() => {
    prefetchTdxStaticManifest();
    requestGpsLocation({ isInitialLaunch: true });
  }, [requestGpsLocation]);

  useEffect(() => {
    if (originNonce === 0) return;
    if (skipNextOriginEffectFetchRef.current) {
      skipNextOriginEffectFetchRef.current = false;
      return;
    }
    void fetchNearestSpots(origin.lat, origin.lng, origin.cityCode, filter);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [originNonce, filter]);

  const currentCityNameZh = useMemo(() => {
    return TAIWAN_CITIES.find((c) => c.code === activeQueryLocation.cityCode)?.nameZh ?? '台北市';
  }, [activeQueryLocation.cityCode]);

  const handleEvLimitReached = useCallback(
    (issueAlreadyReported: boolean, coords?: { lat: number; lng: number }) => {
      markEvLimitReachedLocallyToday();
      setEvLimitReached(true);
      if (!issueAlreadyReported) {
        void reportEvLimitIssueOnce({
          cityName: currentCityNameZh,
          cityCode: activeQueryLocation.cityCode,
          originLabel: origin.label,
          lat: coords?.lat ?? currentMapCenter.lat,
          lng: coords?.lng ?? currentMapCenter.lng,
          reason: 'TomTom 充電站每日額度已達上限',
        });
      }
    },
    [currentCityNameZh, activeQueryLocation.cityCode, origin.label, currentMapCenter.lat, currentMapCenter.lng]
  );

  useEffect(() => {
    let active = true;
    void fetchEvStationStatus()
      .then((status) => {
        if (!active) return;
        if (status.limitReached) {
          handleEvLimitReached(status.issueReported);
        } else {
          clearEvLimitReachedLocally();
          setEvLimitReached(false);
        }
      })
      .catch(() => {
        // Ignore transient status fetch failures on startup
      });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function handleSelectPreset(preset: LandmarkPreset) {
    skipInitialAutoGpsRef.current = true;
    setGpsNotice(null);
    applyOrigin({
      lat: preset.lat,
      lng: preset.lng,
      label: preset.label,
      cityCode: preset.cityCode,
      presetId: preset.id,
    });
  }

  function handleCityChange(newCityCode: string) {
    skipInitialAutoGpsRef.current = true;
    const cityObj = TAIWAN_CITIES.find((c) => c.code === newCityCode);
    if (!cityObj) return;
    setGpsNotice(null);
    applyOrigin({
      lat: cityObj.center.lat,
      lng: cityObj.center.lng,
      label: `${cityObj.nameZh}中心`,
      cityCode: cityObj.code,
      presetId: null,
    });
  }

  function handleAddFixedLocation(loc: LandmarkPreset) {
    setFixedLocations((prev) => [loc, ...prev]);
    handleSelectPreset(loc);
    setFixedModalOpen(false);
  }

  function handleRenameFixedLocation(id: string, nextLabel: string) {
    setFixedLocations((prev) =>
      prev.map((loc) => (loc.id === id ? { ...loc, label: nextLabel } : loc))
    );
    setOrigin((prev) => (prev.presetId === id ? { ...prev, label: nextLabel } : prev));
  }

  function handleDeleteFixedLocation(id: string) {
    setFixedLocations((prev) => {
      const next = prev.filter((loc) => loc.id !== id);
      if (origin.presetId === id && next.length > 0) {
        const fallback = next[0];
        applyOrigin({
          lat: fallback.lat,
          lng: fallback.lng,
          label: fallback.label,
          cityCode: fallback.cityCode,
          presetId: fallback.id,
        });
      }
      return next;
    });
  }

  function handleResetDefaultLocations() {
    setFixedLocations(LANDMARK_PRESETS);
    const first = LANDMARK_PRESETS[0];
    applyOrigin({
      lat: first.lat,
      lng: first.lng,
      label: first.label,
      cityCode: first.cityCode,
      presetId: first.id,
    });
  }

  function openRewardedAd() {
    setAdModalOpen(true);
  }

  async function handleManualRefresh(
    center: { lat: number; lng: number }
  ): Promise<{ lat: number; lng: number; cityCode: string } | null> {
    const targetLat = center.lat;
    const targetLng = center.lng;

    const detectedCity = await resolveTaiwanCity(targetLat, targetLng, { timeoutMs: 850 });
    if (!detectedCity) {
      setSpotsError('此地點超出服務範圍');
      setGpsNotice('此地點超出服務範圍');
      setSpots([]);
      setSelectedSpot(null);
      setLoadingSpots(false);
      return null;
    }

    const targetCity = detectedCity.code;
    const isStaticTarget = PURE_STATIC_CITIES.has(targetCity);

    if (!isStaticTarget) {
      if (refreshRemaining <= 0) {
        setLoadingSpots(false);
        openRewardedAd();
        return null;
      }
      setRefreshRemaining((prev) => Math.max(0, prev - 1));
    }

    setLoadingSpots(true);
    setSpotsError(null);
    setGpsNotice(null);
    setOrigin((prev) => (prev.cityCode === targetCity ? prev : { ...prev, cityCode: targetCity }));

    setActiveQueryLocation({
      lat: targetLat,
      lng: targetLng,
      cityCode: targetCity,
    });
    void fetchNearestSpots(targetLat, targetLng, targetCity, filter, true);
    return { lat: targetLat, lng: targetLng, cityCode: targetCity };
  }

  function handleRetrySpots() {
    void handleManualRefresh(currentMapCenter);
  }

  function completeRewardedAdAction() {
    setRefreshRemaining(MAX_REFRESH_COUNT);
  }

  function handleRewardEarned() {
    completeRewardedAdAction();
  }

  function handleAdPlaybackError(errorMessage: string) {
    completeRewardedAdAction();
    setAdModalOpen(false);
    void reportAdPlaybackIssue({
      errorMessage,
      cityName: currentCityNameZh,
      cityCode: activeQueryLocation.cityCode,
      originLabel: origin.label,
      lat: currentMapCenter.lat,
      lng: currentMapCenter.lng,
    });
  }

  function handleUserSelectSpot(spot: ParkingSpotItem) {
    setSelectedSpot(spot);
    setSpotSelectNonce((n) => n + 1);
  }

  function handleStartNavigation(spot: ParkingSpotItem) {
    setSelectedSpot(spot);
    setActiveStepIndex(0);
    setRouteError(null);
    setIsNavigating(true);
  }

  function handleNavigateToStall(stall: OnStreetStallItem) {
    const displayCode = stall.stallCode ?? stall.id;
    const stallSpot: ParkingSpotItem = {
      id: `stall-${stall.id}`,
      name: `${stall.segmentName} · 格位 ${displayCode}`,
      type: 'onstreet',
      address: stall.segmentName,
      lat: stall.lat,
      lng: stall.lng,
      distanceMeters: Math.round(haversineMeters(origin.lat, origin.lng, stall.lat, stall.lng)),
      availableSpaces: stall.status === 'occupied' ? 0 : 1,
      totalSpaces: 1,
      fareDescription: stall.fareDescription,
      serviceStatus:
        stall.statusLabel ??
        (stall.status === 'available'
          ? '即時空位'
          : stall.status === 'occupied'
            ? '已佔用'
            : '登記車格位置'),
      updatedAt: stall.updatedAt ?? null,
    };
    setSelectedSpot(stallSpot);
    setActiveStepIndex(0);
    setRouteError(null);
    setIsNavigating(true);
  }

  function handleNavigateToEvStation(station: EvChargingStationItem) {
    const connectorSummary =
      station.connectors.length > 0
        ? station.connectors
            .map((c) => `${c.label}${c.ratedPowerKW ? ` ${c.ratedPowerKW}kW` : ''}`)
            .join('、')
        : '依現場充電設備規格為主';
    const evSpot: ParkingSpotItem = {
      id: station.id,
      name: station.name,
      type: 'offstreet',
      address: station.address,
      lat: station.lat,
      lng: station.lng,
      distanceMeters: Math.round(haversineMeters(origin.lat, origin.lng, station.lat, station.lng)),
      availableSpaces: 0,
      totalSpaces: null,
      fareDescription: `充電接頭：${connectorSummary}`,
      serviceStatus: '電動車充電站（TomTom 站點）',
      updatedAt: null,
      isStatic: true,
      facilities: { charging: true },
    };
    setSelectedSpot(evSpot);
    setActiveStepIndex(0);
    setRouteError(null);
    setIsNavigating(true);
  }

  function handleExitNavigation() {
    setIsNavigating(false);
    setRouteSummary(null);
    setRouteError(null);
    setActiveStepIndex(0);
  }

  return (
    <div className="min-h-screen w-full flex flex-col bg-slate-100">
      <AndroidShell isNavigating={isNavigating}>
        {/* Top Chrome: Explore Header vs Turn-by-Turn Navigation Banner */}
        {isNavigating ? (
          <NavigationBanner
            routeSummary={routeSummary}
            routeLoading={routeLoading}
            routeError={routeError}
            activeStepIndex={activeStepIndex}
            onChangeStepIndex={setActiveStepIndex}
          />
        ) : (
          <header className="shrink-0 bg-white border-b border-slate-200 z-20">
            {/* Compact Material Top App Bar */}
            <div className="h-12 px-3.5 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <img
                  src={`${import.meta.env.BASE_URL}pwa-192x192.png`}
                  alt="好好找車位"
                  className="w-8 h-8 rounded-xl shrink-0"
                />
                <div className="min-w-0">
                  <h1 className="text-sm font-bold text-slate-900 leading-tight truncate">
                    好好找車位
                  </h1>
                  <p className="text-[11px] text-slate-500 truncate">
                    起點：{origin.label}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1 shrink-0">
                <select
                  aria-label="選擇台灣縣市"
                  value={origin.cityCode}
                  onChange={(e) => handleCityChange(e.target.value)}
                  className="h-9 px-2 rounded-xl bg-slate-100 border border-slate-200 text-xs font-semibold text-slate-800 focus:outline-none focus:ring-2 focus:ring-[#1A73E8] cursor-pointer"
                >
                  {TAIWAN_CITIES.map((city) => (
                    <option key={city.code} value={city.code}>
                      {city.nameZh}
                    </option>
                  ))}
                </select>

                <button
                  type="button"
                  onClick={() => setFixedModalOpen(true)}
                  aria-label="管理固定地點"
                  title="固定地點管理與命名"
                  className="min-h-[36px] px-2 rounded-xl border bg-white border-slate-200 text-slate-700 hover:bg-slate-50 hover:text-[#1A73E8] text-xs font-semibold inline-flex items-center gap-1 cursor-pointer transition-colors"
                >
                  <BookmarkCheck className="w-3.5 h-3.5 shrink-0" />
                  <span>固定地點</span>
                </button>
                <button
                  type="button"
                  onClick={() => setReportModalOpen(true)}
                  aria-label="問題回報"
                  title="問題回報"
                  className="min-h-[36px] px-2 rounded-xl border bg-white border-slate-200 text-slate-700 hover:bg-amber-50 hover:text-amber-700 hover:border-amber-200 text-xs font-semibold inline-flex items-center gap-1 cursor-pointer transition-colors"
                >
                  <MessageSquareWarning className="w-3.5 h-3.5 shrink-0" />
                  <span>問題回報</span>
                </button>
                <PWAInstallButton />
              </div>
            </div>

            {/* Horizontal Saved Fixed Locations Quick-Switch Strip */}
            <div className="px-3.5 pb-2 flex items-center gap-1.5 overflow-x-auto no-scrollbar">
              {fixedLocations.map((preset) => {
                const active = origin.presetId === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => handleSelectPreset(preset)}
                    className={`min-h-[34px] px-2.5 rounded-lg text-xs font-semibold shrink-0 cursor-pointer transition-colors whitespace-nowrap ${
                      active
                        ? 'bg-[#1A73E8] text-white'
                        : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                    }`}
                  >
                    {preset.label}
                  </button>
                );
              })}

              <button
                type="button"
                onClick={() => setFixedModalOpen(true)}
                className="min-h-[34px] px-2.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1 shrink-0 cursor-pointer bg-blue-50 text-[#1A73E8] hover:bg-blue-100 border border-blue-200/70 transition-colors whitespace-nowrap"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>自訂地點</span>
              </button>
            </div>

            {gpsNotice && (
              <div className="px-3.5 py-1 bg-slate-50 border-t border-slate-100 text-[11px] text-slate-500 truncate">
                {gpsNotice}
              </div>
            )}
          </header>
        )}

        {/* Map Canvas (Leaflet + NLSC) */}
        <div className="flex-1 min-h-0 relative">
          <ParkingMapView
            cityCode={activeQueryLocation.cityCode}
            origin={origin}
            originNonce={originNonce}
            spots={spots}
            selectedSpot={selectedSpot}
            spotSelectNonce={spotSelectNonce}
            onSelectSpot={handleUserSelectSpot}
            onNavigateToStall={handleNavigateToStall}
            onNavigateToEvStation={handleNavigateToEvStation}
            isNavigating={isNavigating}
            activeStepLocation={
              activeStepIndex > 0
                ? routeSummary?.steps[activeStepIndex]?.startLocation ?? null
                : null
            }
            onRouteComputed={setRouteSummary}
            onRouteError={setRouteError}
            onRouteLoading={setRouteLoading}
            onRecenterGps={() => {
              skipInitialAutoGpsRef.current = false;
              requestGpsLocation();
            }}
            onManualRefresh={handleManualRefresh}
            isRefreshing={loadingSpots}
            refreshRemaining={refreshRemaining}
            maxRefreshCount={MAX_REFRESH_COUNT}
            dataMode={dataMode}
            onOpenAdModal={openRewardedAd}
            evLimitReached={evLimitReached}
            evResetNonce={evResetNonce}
            onEvLimitReached={handleEvLimitReached}
            isPickingLocation={isPickingLocation}
            onPickLocation={(lat, lng) => {
              setIsPickingLocation(false);
              setPickedCoordinate({ lat, lng, nonce: Date.now() });
              setFixedModalOpen(true);
            }}
            onCancelPickLocation={() => {
              setIsPickingLocation(false);
              setFixedModalOpen(true);
            }}
            onMapCenterChange={setCurrentMapCenter}
            onUserInteract={() => {
              skipInitialAutoGpsRef.current = true;
              if (originNonceRef.current === 0) {
                const customFallback = pickCustomFallbackLocation(fixedLocationsRef.current);
                applyOrigin({
                  lat: customFallback.lat,
                  lng: customFallback.lng,
                  label: customFallback.label,
                  cityCode: customFallback.cityCode,
                  presetId: customFallback.id,
                });
              }
            }}
          />
        </div>

        {/* Bottom Dock: Navigation Controls OR Top-5 Parking Bottom Sheet */}
        {isNavigating && selectedSpot ? (
          <NavigationBottomDock
            targetSpot={selectedSpot}
            origin={origin}
            routeSummary={routeSummary}
            activeStepIndex={activeStepIndex}
            onChangeStepIndex={setActiveStepIndex}
            onExitNavigation={handleExitNavigation}
          />
        ) : !isPickingLocation ? (
          <ParkingBottomSheet
            spots={spots}
            selectedSpot={selectedSpot}
            filter={filter}
            onChangeFilter={setFilter}
            onSelectSpot={handleUserSelectSpot}
            onStartNavigation={handleStartNavigation}
            loading={loadingSpots}
            error={spotsError}
            onRetry={handleRetrySpots}
            onStreetAvailableInCity={onStreetAvailableInCity}
            cityNameZh={currentCityNameZh}
            dataSource={dataSource}
            dataMode={dataMode}
            nlscSupplemented={nlscSupplemented}
            refreshRemaining={refreshRemaining}
            maxRefreshCount={MAX_REFRESH_COUNT}
            onWatchAdReset={openRewardedAd}
          />
        ) : null}

        <FixedLocationsModal
          isOpen={fixedModalOpen}
          locations={fixedLocations}
          activeLocationId={origin.presetId}
          currentMapCenter={currentMapCenter}
          pickedCoordinate={pickedCoordinate}
          onClose={() => setFixedModalOpen(false)}
          onSelectLocation={handleSelectPreset}
          onAddLocation={handleAddFixedLocation}
          onRenameLocation={handleRenameFixedLocation}
          onDeleteLocation={handleDeleteFixedLocation}
          onResetDefaults={handleResetDefaultLocations}
          onRequestMapPick={() => {
            setFixedModalOpen(false);
            setIsPickingLocation(true);
          }}
        />

        <AdMobRewardedModal
          isOpen={adModalOpen}
          purpose="parking-quota"
          onClose={() => setAdModalOpen(false)}
          onRewardEarned={handleRewardEarned}
          onAdError={handleAdPlaybackError}
        />
        <ReportIssueModal
          isOpen={reportModalOpen}
          onClose={() => setReportModalOpen(false)}
          cityNameZh={currentCityNameZh}
          cityCode={activeQueryLocation.cityCode}
          originLabel={origin.label}
          coordinates={currentMapCenter}
        />
        <OfflineIndicator />
      </AndroidShell>
    </div>
  );
}
