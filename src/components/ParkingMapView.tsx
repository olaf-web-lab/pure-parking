import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import {
  Clock,
  Crosshair,
  Layers,
  LocateFixed,
  MapPin,
  Minus,
  Navigation,
  PlayCircle,
  Plus,
  RefreshCw,
  X,
  Zap,
  ZoomIn,
} from 'lucide-react';
import {
  extractHourlyFeeLabel,
  formatDistance,
  formatUpdatedAt,
  simplifyFareDescription,
} from '../data/taiwanLocations';
import { apiUrl, isCapacitorNative } from '../lib/api';
import { tryFetchDirectOnStreetViewport } from '../lib/directParking';
import { tryBuildClientStaticTdxOnStreetViewport } from '../lib/tdxStaticJson';
import { fetchDrivingRoute } from '../lib/directRouting';
import { EvStationsApiError, fetchNearbyEvStations } from '../lib/evStations';
import {
  fetchNativeTileDataUrl,
  TRANSPARENT_PNG_DATA_URL,
  type NlscLayerName,
} from '../lib/nativeTiles';
import type {
  ActiveRouteSummary,
  EvChargingStationItem,
  OnStreetSegmentGeometryItem,
  OnStreetStallItem,
  OnStreetViewportResponse,
  ParkingDataMode,
  ParkingSpotItem,
} from '../types/parking';

const STALL_ZOOM_THRESHOLD = 17;
const PURE_STATIC_CITY_SET = new Set([
  'HsinchuCounty',
  'YunlinCounty',
  'ChiayiCounty',
  'MiaoliCounty',
  'PenghuCounty',
  'KinmenCounty',
]);

interface ParkingMapViewProps {
  cityCode: string;
  origin: { lat: number; lng: number; label: string };
  originNonce: number;
  spots: ParkingSpotItem[];
  selectedSpot: ParkingSpotItem | null;
  spotSelectNonce: number;
  onSelectSpot: (spot: ParkingSpotItem) => void;
  onNavigateToStall: (stall: OnStreetStallItem) => void;
  onNavigateToEvStation: (station: EvChargingStationItem) => void;
  isNavigating: boolean;
  activeStepLocation?: { lat: number; lng: number } | null;
  onRouteComputed: (summary: ActiveRouteSummary | null) => void;
  onRouteError: (message: string | null) => void;
  onRouteLoading: (loading: boolean) => void;
  onRecenterGps: () => void;
  onManualRefresh: (
    center: { lat: number; lng: number }
  ) => Promise<{ lat: number; lng: number; cityCode: string } | null>;
  isRefreshing: boolean;
  refreshRemaining: number;
  maxRefreshCount: number;
  dataMode?: ParkingDataMode;
  onOpenAdModal: () => void;
  isPickingLocation: boolean;
  onPickLocation: (lat: number, lng: number) => void;
  onCancelPickLocation: () => void;
  onMapCenterChange: (center: { lat: number; lng: number }) => void;
  onUserInteract: () => void;
  evLimitReached: boolean;
  evResetNonce: number;
  onEvLimitReached: (issueAlreadyReported: boolean, coords?: { lat: number; lng: number }) => void;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function extractOnStreetSegmentKey(spotId: string): string | null {
  const prefixes = [
    'tpe-on-',
    'ntpc-on-',
    'ty-on-',
    'hc-on-',
    'tc-on-',
    'ch-on-',
    'tn-on-',
    'kh-on-',
    'nt-on-',
    'yilan-on-',
    'on-',
  ];
  for (const prefix of prefixes) {
    if (spotId.startsWith(prefix)) {
      return spotId.slice(prefix.length);
    }
  }
  return null;
}

const LEAFLET_EMPTY_IMAGE_URL =
  'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=';

function createNativeDirectTileLayer(
  layerName: NlscLayerName,
  options: L.TileLayerOptions
): L.TileLayer {
  const NativeTileLayer = L.TileLayer.extend({
    createTile(coords: L.Coords, done: L.DoneCallback): HTMLElement {
      const tile = document.createElement('img');
      tile.alt = '';
      tile.decoding = 'async';

      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        done(err, tile);
      };

      tile.onload = () => finish();
      tile.onerror = () => finish(new Error('Tile image decode failed'));

      const zoomForUrl =
        (this as unknown as { _getZoomForUrl?: () => number })._getZoomForUrl?.() ?? coords.z;

      fetchNativeTileDataUrl(layerName, zoomForUrl, coords.y, coords.x)
        .then((dataUrl) => {
          const layerMap = (this as unknown as { _map?: L.Map })._map;
          if (!layerMap || tile.getAttribute('src') === LEAFLET_EMPTY_IMAGE_URL) {
            finish();
            return;
          }
          tile.src = dataUrl;
        })
        .catch((err: unknown) => {
          const layerMap = (this as unknown as { _map?: L.Map })._map;
          if (!layerMap || tile.getAttribute('src') === LEAFLET_EMPTY_IMAGE_URL) {
            finish();
            return;
          }
          finish(err instanceof Error ? err : new Error('Tile load failed'));
        });

      return tile;
    },
  });

  return new (NativeTileLayer as unknown as {
    new (urlTemplate: string, opts?: L.TileLayerOptions): L.TileLayer;
  })('', options);
}

function attachWebTileRetry(layer: L.TileLayer, layerName: NlscLayerName) {
  layer.on('tileerror', (ev: L.TileErrorEvent) => {
    const img = ev.tile;
    if (!img) return;
    const rawSrc = img.getAttribute('src') || img.src;
    if (!rawSrc || rawSrc.includes('NaN')) return;

    const match = rawSrc.match(/\/api\/tiles\/nlsc\/(EMAP|PHOTO2|EMAP2)\/(\d+)\/(\d+)\/(\d+)/);

    if (img.dataset.nlscRetried !== '1') {
      img.dataset.nlscRetried = '1';
      window.setTimeout(() => {
        if (!img.isConnected) return;
        const sep = rawSrc.includes('?') ? '&' : '?';
        img.src = `${rawSrc}${sep}_r=1`;
      }, 650);
      return;
    }

    if (img.dataset.nlscDirectFallback !== '1' && match) {
      img.dataset.nlscDirectFallback = '1';
      const [, matchedLayer, z, y, x] = match;
      img.referrerPolicy = 'no-referrer';
      img.src = `https://wmts.nlsc.gov.tw/wmts/${matchedLayer}/default/GoogleMapsCompatible/${z}/${y}/${x}`;
      return;
    }

    if (img.dataset.nlscFallback !== '1') {
      img.dataset.nlscFallback = '1';
      const directMatch = rawSrc.match(
        /wmts\.nlsc\.gov\.tw\/wmts\/(EMAP|PHOTO2|EMAP2)\/default\/GoogleMapsCompatible\/(\d+)\/(\d+)\/(\d+)/
      );
      const coordsMatch = match || directMatch;
      if (layerName === 'EMAP' && coordsMatch) {
        const z = coordsMatch[2];
        const y = coordsMatch[3];
        const x = coordsMatch[4];
        img.referrerPolicy = 'no-referrer';
        img.src = `https://basemaps.cartocdn.com/rastertiles/voyager/${z}/${x}/${y}.png`;
      } else if (layerName === 'EMAP2' || layerName === 'PHOTO2') {
        img.src = TRANSPARENT_PNG_DATA_URL;
      }
    }
  });
}

function safeFitBounds(
  map: L.Map,
  bounds: L.LatLngBounds,
  paddingTopLeft: [number, number],
  paddingBottomRight: [number, number],
  maxZoom: number,
  fallbackCenter: { lat: number; lng: number }
) {
  if (!Number.isFinite(fallbackCenter.lat) || !Number.isFinite(fallbackCenter.lng)) {
    return;
  }

  map.invalidateSize({ animate: false });
  const mapSize = map.getSize();
  const padX = paddingTopLeft[0] + paddingBottomRight[0];
  const padY = paddingTopLeft[1] + paddingBottomRight[1];

  if (!bounds.isValid() || mapSize.x <= padX + 40 || mapSize.y <= padY + 40) {
    map.setView([fallbackCenter.lat, fallbackCenter.lng], Math.min(15, maxZoom), {
      animate: false,
    });
    return;
  }

  const targetZoom = map.getBoundsZoom(bounds, false, L.point(padX, padY));
  if (!Number.isFinite(targetZoom) || targetZoom < 6) {
    map.setView([fallbackCenter.lat, fallbackCenter.lng], Math.min(15, maxZoom), {
      animate: false,
    });
    return;
  }

  map.fitBounds(bounds, {
    paddingTopLeft,
    paddingBottomRight,
    maxZoom,
    animate: false,
  });

  if (!Number.isFinite(map.getZoom())) {
    map.setView([fallbackCenter.lat, fallbackCenter.lng], Math.min(15, maxZoom), {
      animate: false,
    });
  }
}

export function ParkingMapView({
  cityCode,
  origin,
  originNonce,
  spots,
  selectedSpot,
  spotSelectNonce,
  onSelectSpot,
  onNavigateToStall,
  onNavigateToEvStation,
  isNavigating,
  activeStepLocation,
  onRouteComputed,
  onRouteError,
  onRouteLoading,
  onRecenterGps,
  onManualRefresh,
  isRefreshing,
  refreshRemaining,
  maxRefreshCount,
  dataMode = 'realtime',
  onOpenAdModal,
  isPickingLocation,
  onPickLocation,
  onCancelPickLocation,
  onMapCenterChange,
  onUserInteract,
  evLimitReached,
  evResetNonce,
  onEvLimitReached,
}: ParkingMapViewProps) {
  const mapContainerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const originLayerRef = useRef<L.LayerGroup | null>(null);
  const stallsLayerRef = useRef<L.LayerGroup | null>(null);
  const evLayerRef = useRef<L.LayerGroup | null>(null);
  const spotsLayerRef = useRef<L.LayerGroup | null>(null);
  const routeLayerRef = useRef<L.LayerGroup | null>(null);

  const pendingOriginFitRef = useRef<number>(-1);
  const immediateOriginCenteredRef = useRef<number>(-1);
  const lastOriginNonceHandledRef = useRef<number>(-1);
  const lastRefreshedBoundsKeyRef = useRef<string>('');
  const stallsAbortRef = useRef<AbortController | null>(null);
  const evAbortRef = useRef<AbortController | null>(null);
  const evAttributionTextRef = useRef<string | null>(null);
  const routeAbortRef = useRef<AbortController | null>(null);
  const lastRouteKeyRef = useRef<string | null>(null);

  const [currentZoom, setCurrentZoom] = useState(15);
  const [stallsLoading, setStallsLoading] = useState(false);
  const [stallsLoadedOnce, setStallsLoadedOnce] = useState(false);
  const [viewportDirty, setViewportDirty] = useState(false);
  const [onStreetStalls, setOnStreetStalls] = useState<OnStreetStallItem[]>([]);
  const [activeStall, setActiveStall] = useState<OnStreetStallItem | null>(null);
  const [stallFareExpanded, setStallFareExpanded] = useState(false);

  const [showEvStations, setShowEvStations] = useState(false);
  const [layerMenuOpen, setLayerMenuOpen] = useState(false);
  const layerMenuContainerRef = useRef<HTMLDivElement | null>(null);
  const [evStations, setEvStations] = useState<EvChargingStationItem[]>([]);
  const [evLoading, setEvLoading] = useState(false);
  const [evError, setEvError] = useState<string | null>(null);
  const [evAttribution, setEvAttribution] = useState<string | null>(null);
  const [activeEvStation, setActiveEvStation] = useState<EvChargingStationItem | null>(null);

  useEffect(() => {
    setStallFareExpanded(false);
  }, [activeStall?.id]);

  const onSelectSpotRef = useRef(onSelectSpot);
  const onRouteComputedRef = useRef(onRouteComputed);
  const onRouteErrorRef = useRef(onRouteError);
  const onRouteLoadingRef = useRef(onRouteLoading);
  const onPickLocationRef = useRef(onPickLocation);
  const onMapCenterChangeRef = useRef(onMapCenterChange);
  const onUserInteractRef = useRef(onUserInteract);
  const onEvLimitReachedRef = useRef(onEvLimitReached);
  const isPickingLocationRef = useRef(isPickingLocation);
  const cityCodeRef = useRef(cityCode);
  const onStreetStallsRef = useRef<OnStreetStallItem[]>([]);
  onStreetStallsRef.current = onStreetStalls;
  const refreshOnStreetStallsRef = useRef<
    (resolved: { lat: number; lng: number; cityCode: string }) => void
  >(() => {});
  const lastSpotSelectNonceRef = useRef(0);
  const lastEvResetNonceRef = useRef(0);

  useEffect(() => {
    onSelectSpotRef.current = onSelectSpot;
    onRouteComputedRef.current = onRouteComputed;
    onRouteErrorRef.current = onRouteError;
    onRouteLoadingRef.current = onRouteLoading;
    onPickLocationRef.current = onPickLocation;
    onMapCenterChangeRef.current = onMapCenterChange;
    onUserInteractRef.current = onUserInteract;
    onEvLimitReachedRef.current = onEvLimitReached;
    isPickingLocationRef.current = isPickingLocation;
    cityCodeRef.current = cityCode;
  });

  const handleStallsLoaded = useCallback(
    (
      _segments: OnStreetSegmentGeometryItem[],
      stalls: OnStreetStallItem[],
      loading: boolean
    ) => {
      setStallsLoading(loading);
      if (loading) return;
      const seenStallIds: Record<string, true> = {};
      const uniqueStalls = stalls.filter((stall) => {
        if (seenStallIds[stall.id]) return false;
        seenStallIds[stall.id] = true;
        return true;
      });
      setOnStreetStalls(uniqueStalls);
      setStallsLoadedOnce(true);
      if (uniqueStalls.length === 0) {
        setActiveStall(null);
      }
    },
    []
  );

  // Initialize Leaflet Map + NLSC Tile Layers
  useEffect(() => {
    const container = mapContainerRef.current;
    if (!container || mapRef.current) return;

    const map = L.map(container, {
      center: [origin.lat, origin.lng],
      zoom: 15,
      minZoom: 6,
      maxZoom: 20,
      zoomControl: false,
      attributionControl: false,
      scrollWheelZoom: 'center',
      touchZoom: 'center',
      doubleClickZoom: 'center',
    });

    L.control
      .attribution({
        position: 'bottomleft',
        prefix: false,
      })
      .addTo(map);

    const useNativeDirectTiles = isCapacitorNative();
    const createNlscLayer = (
      layerName: NlscLayerName,
      attribution?: string
    ): L.TileLayer => {
      const tileOptions: L.TileLayerOptions = {
        minZoom: 6,
        maxZoom: 20,
        maxNativeZoom: 19,
        updateWhenIdle: false,
        updateWhenZooming: false,
        keepBuffer: 1,
        referrerPolicy: 'no-referrer',
        ...(attribution ? { attribution } : {}),
      };
      if (useNativeDirectTiles) {
        return createNativeDirectTileLayer(layerName, tileOptions);
      }
      const webLayer = L.tileLayer(
        apiUrl(`/api/tiles/nlsc/${layerName}/{z}/{y}/{x}`),
        tileOptions
      );
      attachWebTileRetry(webLayer, layerName);
      return webLayer;
    };

    const nlscAttribution =
      '&copy; <a href="https://maps.nlsc.gov.tw/" target="_blank" rel="noopener noreferrer">內政部國土測繪中心 NLSC</a>';
    const emapLayer = createNlscLayer('EMAP', nlscAttribution);
    emapLayer.addTo(map);

    const originLayer = L.layerGroup().addTo(map);
    const stallsLayer = L.layerGroup().addTo(map);
    const evLayer = L.layerGroup().addTo(map);
    const spotsLayer = L.layerGroup().addTo(map);
    const routeLayer = L.layerGroup().addTo(map);

    mapRef.current = map;
    originLayerRef.current = originLayer;
    stallsLayerRef.current = stallsLayer;
    evLayerRef.current = evLayer;
    spotsLayerRef.current = spotsLayer;
    routeLayerRef.current = routeLayer;

    const handleMapClick = (e: L.LeafletMouseEvent) => {
      if (isPickingLocationRef.current) {
        onPickLocationRef.current(e.latlng.lat, e.latlng.lng);
      }
    };
    map.on('click', handleMapClick);

    let resizeRaf = 0;
    let resizeSettleTimer: number | null = null;
    const scheduleInvalidate = () => {
      if (resizeRaf) window.cancelAnimationFrame(resizeRaf);
      resizeRaf = window.requestAnimationFrame(() => {
        resizeRaf = 0;
        if (mapRef.current) {
          mapRef.current.invalidateSize({ animate: false });
        }
      });
      if (resizeSettleTimer !== null) {
        window.clearTimeout(resizeSettleTimer);
      }
      resizeSettleTimer = window.setTimeout(() => {
        resizeSettleTimer = null;
        if (mapRef.current) {
          mapRef.current.invalidateSize({ animate: false });
        }
      }, 240);
    };

    const resizeObserver = new ResizeObserver(scheduleInvalidate);
    resizeObserver.observe(container);

    const initRaf = window.requestAnimationFrame(() => {
      map.invalidateSize({ animate: false });
    });
    const initTimer = window.setTimeout(() => {
      map.invalidateSize({ animate: false });
    }, 150);

    return () => {
      window.cancelAnimationFrame(initRaf);
      window.clearTimeout(initTimer);
      if (resizeRaf) window.cancelAnimationFrame(resizeRaf);
      if (resizeSettleTimer !== null) window.clearTimeout(resizeSettleTimer);
      map.off('click', handleMapClick);
      resizeObserver.disconnect();
      stallsAbortRef.current?.abort();
      evAbortRef.current?.abort();
      routeAbortRef.current?.abort();
      map.remove();
      mapRef.current = null;
      originLayerRef.current = null;
      stallsLayerRef.current = null;
      evLayerRef.current = null;
      spotsLayerRef.current = null;
      routeLayerRef.current = null;
      evAttributionTextRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Ensure Leaflet recalculates dimensions cleanly when picking mode or navigation toggles bottom dock height
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    let raf2 = 0;
    const raf1 = window.requestAnimationFrame(() => {
      map.invalidateSize({ animate: false });
      raf2 = window.requestAnimationFrame(() => {
        map.invalidateSize({ animate: false });
      });
    });
    const timer = window.setTimeout(() => {
      map.invalidateSize({ animate: false });
    }, 220);

    return () => {
      window.cancelAnimationFrame(raf1);
      if (raf2) window.cancelAnimationFrame(raf2);
      window.clearTimeout(timer);
    };
  }, [isPickingLocation, isNavigating]);

  // Track zoom & viewport movement ONLY (no auto-fetch when moving/panning map)
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    const syncViewportState = () => {
      const zoom = map.getZoom();
      if (!Number.isFinite(zoom)) {
        map.setZoom(15, { animate: false });
        setCurrentZoom(15);
        return;
      }
      setCurrentZoom(zoom);
      const center = map.getCenter();
      if (Number.isFinite(center.lat) && Number.isFinite(center.lng)) {
        onMapCenterChangeRef.current({ lat: center.lat, lng: center.lng });
      }

      const bounds = map.getBounds();
      if (!bounds.isValid()) return;
      const sw = bounds.getSouthWest();
      const ne = bounds.getNorthEast();
      const boundsKey = `${sw.lat.toFixed(4)},${ne.lat.toFixed(4)},${sw.lng.toFixed(
        4
      )},${ne.lng.toFixed(4)}`;

      if (lastRefreshedBoundsKeyRef.current !== boundsKey) {
        setViewportDirty(true);
      }
    };

    const handleZoom = () => {
      const zoom = map.getZoom();
      if (!Number.isFinite(zoom)) {
        map.setZoom(15, { animate: false });
        setCurrentZoom(15);
        return;
      }
      setCurrentZoom(zoom);
    };

    const handleDragStart = () => {
      onUserInteractRef.current();
    };

    map.on('dragstart', handleDragStart);
    map.on('moveend', syncViewportState);
    map.on('zoomend', handleZoom);
    syncViewportState();

    return () => {
      map.off('dragstart', handleDragStart);
      map.off('moveend', syncViewportState);
      map.off('zoomend', handleZoom);
    };
  }, []);

  // Reset street stalls when switching fixed location / origin
  useEffect(() => {
    if (lastOriginNonceHandledRef.current === originNonce) return;
    lastOriginNonceHandledRef.current = originNonce;
    pendingOriginFitRef.current = originNonce;
    stallsAbortRef.current?.abort();
    lastRefreshedBoundsKeyRef.current = '';
    setOnStreetStalls([]);
    setActiveStall(null);
    setStallsLoadedOnce(false);
    setViewportDirty(false);
  }, [originNonce]);

  // Immediately place the blue origin dot at map center whenever originNonce changes
  useEffect(() => {
    const map = mapRef.current;
    if (!map || isNavigating) return;
    if (immediateOriginCenteredRef.current === originNonce) return;
    immediateOriginCenteredRef.current = originNonce;

    map.invalidateSize({ animate: false });
    const currentZoomVal = map.getZoom();
    const safeZoom =
      Number.isFinite(currentZoomVal) && currentZoomVal >= 6
        ? Math.min(17, Math.max(15, currentZoomVal))
        : 15;
    map.setView([origin.lat, origin.lng], safeZoom, { animate: false });
  }, [originNonce, origin.lat, origin.lng, isNavigating]);

  // Adjust zoom symmetrically around [origin.lat, origin.lng] once spots finish loading,
  // keeping the blue solid origin dot at the exact center of the map.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || isNavigating) return;
    if (pendingOriginFitRef.current !== originNonce) return;
    if (isRefreshing) return;

    pendingOriginFitRef.current = -1;
    map.invalidateSize({ animate: false });

    if (spots.length === 0) {
      map.setView([origin.lat, origin.lng], 15, { animate: false });
      return;
    }

    let maxDLat = 0;
    let maxDLng = 0;
    spots.forEach((s) => {
      if (Number.isFinite(s.lat) && Number.isFinite(s.lng)) {
        maxDLat = Math.max(maxDLat, Math.abs(s.lat - origin.lat));
        maxDLng = Math.max(maxDLng, Math.abs(s.lng - origin.lng));
      }
    });

    if (maxDLat <= 1e-6 && maxDLng <= 1e-6) {
      map.setView([origin.lat, origin.lng], 15, { animate: false });
      return;
    }

    const symBounds = L.latLngBounds(
      [origin.lat - maxDLat, origin.lng - maxDLng],
      [origin.lat + maxDLat, origin.lng + maxDLng]
    );
    const rawZoom = map.getBoundsZoom(symBounds, false, L.point(72, 80));
    const targetZoom =
      Number.isFinite(rawZoom) && rawZoom >= 6
        ? Math.min(17, Math.max(13, rawZoom))
        : 15;
    map.setView([origin.lat, origin.lng], targetZoom, { animate: false });
  }, [originNonce, origin.lat, origin.lng, spots, isNavigating, isRefreshing]);

  // Pan to selected spot ONLY when explicitly selected by user (not on auto-selection after Refresh)
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !selectedSpot || isNavigating) return;
    if (spotSelectNonce === 0 || lastSpotSelectNonceRef.current === spotSelectNonce) return;
    lastSpotSelectNonceRef.current = spotSelectNonce;
    setShowEvStations(false);
    setActiveEvStation(null);

    if (!selectedSpot.id.startsWith('stall-')) {
      setActiveStall((prev) => {
        if (!prev) return null;
        if (selectedSpot.type === 'onstreet') {
          const segKey = extractOnStreetSegmentKey(selectedSpot.id);
          if (
            (segKey && prev.segmentId === segKey) ||
            prev.segmentName === selectedSpot.name
          ) {
            return prev;
          }
        }
        return null;
      });
    }
    map.panTo([selectedSpot.lat, selectedSpot.lng], { animate: true });

    if (
      selectedSpot.type === 'onstreet' &&
      !selectedSpot.id.startsWith('stall-') &&
      map.getZoom() >= STALL_ZOOM_THRESHOLD
    ) {
      const segKey = extractOnStreetSegmentKey(selectedSpot.id);
      const hasRoadStalls = onStreetStallsRef.current.some(
        (s) =>
          (segKey !== null && s.segmentId === segKey) ||
          s.segmentName === selectedSpot.name ||
          s.segmentName.startsWith(`${selectedSpot.name}（`)
      );
      if (!hasRoadStalls) {
        refreshOnStreetStallsRef.current({
          lat: selectedSpot.lat,
          lng: selectedSpot.lng,
          cityCode,
        });
      }
    }
  }, [selectedSpot, spotSelectNonce, isNavigating, cityCode]);

  // Pan to active navigation step
  const stepLat = activeStepLocation?.lat;
  const stepLng = activeStepLocation?.lng;
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !isNavigating || stepLat === undefined || stepLng === undefined) return;
    map.panTo([stepLat, stepLng], { animate: true });
  }, [isNavigating, stepLat, stepLng]);

  // Compute & render driving route polyline during navigation
  const destLat = selectedSpot?.lat ?? null;
  const destLng = selectedSpot?.lng ?? null;

  useEffect(() => {
    const map = mapRef.current;
    const routeLayer = routeLayerRef.current;
    if (!map || !routeLayer) return;

    if (!isNavigating || destLat === null || destLng === null) {
      routeAbortRef.current?.abort();
      routeLayer.clearLayers();
      lastRouteKeyRef.current = null;
      onRouteComputedRef.current(null);
      onRouteErrorRef.current(null);
      onRouteLoadingRef.current(false);
      return;
    }

    const requestKey = `${origin.lat.toFixed(5)},${origin.lng.toFixed(5)}->${destLat.toFixed(
      5
    )},${destLng.toFixed(5)}`;
    if (lastRouteKeyRef.current === requestKey && routeLayer.getLayers().length > 0) {
      return;
    }

    routeAbortRef.current?.abort();
    const controller = new AbortController();
    routeAbortRef.current = controller;
    routeLayer.clearLayers();
    lastRouteKeyRef.current = null;

    onRouteErrorRef.current(null);
    onRouteLoadingRef.current(true);

    fetchDrivingRoute({
      originLat: origin.lat,
      originLng: origin.lng,
      destLat,
      destLng,
      signal: controller.signal,
    })
      .then((summary) => {
        if (controller.signal.aborted) return;
        lastRouteKeyRef.current = requestKey;
        onRouteLoadingRef.current(false);

        const latLngs: L.LatLngExpression[] =
          summary.geometry && summary.geometry.length >= 2
            ? summary.geometry
            : [
                [origin.lat, origin.lng],
                [destLat, destLng],
              ];

        const casing = L.polyline(latLngs, {
          color: '#ffffff',
          weight: 9,
          opacity: 0.92,
          lineCap: 'round',
          lineJoin: 'round',
        });
        const line = L.polyline(latLngs, {
          color: '#1A73E8',
          weight: 5.5,
          opacity: 0.95,
          lineCap: 'round',
          lineJoin: 'round',
        });

        casing.addTo(routeLayer);
        line.addTo(routeLayer);
        onRouteComputedRef.current(summary);

        const bounds = line.getBounds();
        safeFitBounds(map, bounds, [28, 72], [28, 42], 18, {
          lat: origin.lat,
          lng: origin.lng,
        });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        onRouteLoadingRef.current(false);
        onRouteComputedRef.current(null);
        const msg =
          err instanceof Error && err.message
            ? err.message
            : '路徑規劃暫時無法取得，請改用外部地圖開啟導航。';
        onRouteErrorRef.current(msg);
      });

    return () => {
      controller.abort();
    };
  }, [isNavigating, origin.lat, origin.lng, destLat, destLng]);

  const loadEvStations = useCallback(async (lat: number, lng: number) => {
    evAbortRef.current?.abort();
    const controller = new AbortController();
    evAbortRef.current = controller;
    setEvLoading(true);
    setEvError(null);

    try {
      const data = await fetchNearbyEvStations({
        lat,
        lng,
        cityCode: cityCodeRef.current,
        radiusMeters: 5000,
        limit: 15,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      setEvStations(data.stations);
      setEvAttribution(data.meta.attribution);
      if (data.stations.length === 0) {
        setEvError('附近 5 公里內暫無充電站資料');
      }
      setActiveEvStation((prev) =>
        prev ? data.stations.find((s) => s.id === prev.id) ?? null : null
      );
    } catch (err) {
      if (controller.signal.aborted) return;
      const isQuotaExhausted =
        err instanceof EvStationsApiError &&
        (Boolean(err.limitReached) ||
          err.code === 'TOMTOM_DAILY_BUDGET_REACHED' ||
          err.code === 'TOMTOM_UPSTREAM_QUOTA_REACHED');
      if (isQuotaExhausted) {
        setShowEvStations(false);
        setEvStations([]);
        setActiveEvStation(null);
        setEvError(null);
        onEvLimitReachedRef.current(Boolean(err.issueReported), { lat, lng });
        return;
      }
      const msg =
        err instanceof EvStationsApiError
          ? err.message
          : err instanceof Error
            ? err.message
            : '無法取得充電站站點資料';
      setEvError(msg);
      setEvStations([]);
      setActiveEvStation(null);
    } finally {
      if (!controller.signal.aborted) {
        setEvLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (evLimitReached) {
      evAbortRef.current?.abort();
      setShowEvStations(false);
      setEvStations([]);
      setActiveEvStation(null);
      setEvError(null);
      setEvLoading(false);
    }
  }, [evLimitReached]);

  useEffect(() => {
    if (evResetNonce <= 0 || evResetNonce === lastEvResetNonceRef.current) return;
    lastEvResetNonceRef.current = evResetNonce;
    evAbortRef.current?.abort();
    setShowEvStations(false);
    setEvStations([]);
    setActiveEvStation(null);
    setEvError(null);
    setEvLoading(false);
  }, [evResetNonce]);

  useEffect(() => {
    const map = mapRef.current;
    const attrControl = map?.attributionControl;
    if (!map || !attrControl) return;

    const prevText = evAttributionTextRef.current;
    const shouldShowAttr = showEvStations && !isNavigating && evStations.length > 0;
    const nextText = shouldShowAttr
      ? escapeHtml(evAttribution || '交通部 TDX 充電樁靜態資料')
      : null;

    if (prevText && prevText !== nextText) {
      attrControl.removeAttribution(prevText);
      evAttributionTextRef.current = null;
    }
    if (nextText && evAttributionTextRef.current !== nextText) {
      attrControl.addAttribution(nextText);
      evAttributionTextRef.current = nextText;
    }
  }, [showEvStations, isNavigating, evStations.length, evAttribution]);

  useEffect(() => {
    const evLayer = evLayerRef.current;
    if (!evLayer) return;
    evLayer.clearLayers();

    if (!showEvStations || isNavigating || evStations.length === 0) {
      return;
    }

    evStations.forEach((station) => {
      const isSelected = activeEvStation?.id === station.id;
      const hasRealtime = typeof station.availableSpaces === 'number';
      const isFull = hasRealtime && (station.availableSpaces ?? 0) === 0;
      const primaryBadge = hasRealtime
        ? isFull
          ? '已滿'
          : `剩${station.availableSpaces}位`
        : station.connectors[0]?.label ?? 'EV';
      const pillClass = isFull
        ? isSelected
          ? 'bg-rose-700 text-white border-white scale-110'
          : 'bg-rose-600 text-white border-white/90'
        : isSelected
          ? 'bg-emerald-700 text-white border-white scale-110'
          : 'bg-emerald-600 text-white border-white/90';
      const pointerClass = isFull
        ? isSelected
          ? 'bg-rose-700 border-white'
          : 'bg-rose-600 border-white/90'
        : isSelected
          ? 'bg-emerald-700 border-white'
          : 'bg-emerald-600 border-white/90';

      const icon = L.divIcon({
        className: '',
        iconSize: [0, 0],
        iconAnchor: [0, 0],
        html: `
          <div style="transform: translate(-50%, -100%);" class="inline-flex flex-col items-center cursor-pointer transition-transform duration-150">
            <div class="flex items-center gap-1 px-2 py-1 rounded-xl border text-[11px] font-semibold shadow-md whitespace-nowrap ${pillClass}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" class="w-3 h-3 shrink-0 ${
                isFull ? 'text-rose-100' : 'text-emerald-100'
              }"><path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"/></svg>
              <span class="font-mono tabular-nums">${escapeHtml(primaryBadge)}</span>
            </div>
            <div class="w-2 h-2 rotate-45 -mt-1 border-r border-b ${pointerClass}"></div>
          </div>
        `,
      });

      const marker = L.marker([station.lat, station.lng], {
        icon,
        title: `充電站：${station.name}${
          hasRealtime
            ? isFull
              ? '（充電樁已滿）'
              : `（剩 ${station.availableSpaces} 位）`
            : ''
        }`,
        zIndexOffset: isSelected ? 390 : 140,
      });

      marker.on('click', (e) => {
        if (isPickingLocationRef.current) {
          onPickLocationRef.current(e.latlng.lat, e.latlng.lng);
          return;
        }
        setActiveStall(null);
        setActiveEvStation(station);
      });

      marker.addTo(evLayer);
    });
  }, [showEvStations, isNavigating, evStations, activeEvStation]);

  useEffect(() => {
    if (isNavigating || isPickingLocation) {
      setLayerMenuOpen(false);
    }
  }, [isNavigating, isPickingLocation]);

  useEffect(() => {
    if (!layerMenuOpen) return;
    const handleOutsidePointerDown = (event: PointerEvent) => {
      const container = layerMenuContainerRef.current;
      if (!container) return;
      if (!container.contains(event.target as Node)) {
        setLayerMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', handleOutsidePointerDown);
    return () => {
      document.removeEventListener('pointerdown', handleOutsidePointerDown);
    };
  }, [layerMenuOpen]);

  function handleSelectParkingLayer() {
    setLayerMenuOpen(false);
    if (!showEvStations) return;
    evAbortRef.current?.abort();
    setShowEvStations(false);
    setEvStations([]);
    setActiveEvStation(null);
    setEvError(null);
    setEvLoading(false);
  }

  function handleSelectEvLayer() {
    setLayerMenuOpen(false);
    if (showEvStations || evLimitReached || isNavigating) return;
    setActiveStall(null);
    setShowEvStations(true);
    const center = mapRef.current?.getCenter();
    const targetLat = center?.lat ?? origin.lat;
    const targetLng = center?.lng ?? origin.lng;
    void loadEvStations(targetLat, targetLng);
  }

  const refreshOnStreetStalls = useCallback(
    (resolved: { lat: number; lng: number; cityCode: string }) => {
      const map = mapRef.current;
      if (!map) return;

      const queryCity = resolved.cityCode;
      const targetIsStatic = PURE_STATIC_CITY_SET.has(queryCity);
      if (isNavigating || targetIsStatic) {
        return;
      }

      const bounds = map.getBounds();
      const sw = bounds.getSouthWest();
      const ne = bounds.getNorthEast();
      // Cover a focused ~660 m neighborhood box around resolved center (clamped to <= 3.3 km) so dense areas don't truncate center road stalls
      const minLat = Math.max(resolved.lat - 0.015, Math.min(sw.lat, resolved.lat - 0.003));
      const maxLat = Math.min(resolved.lat + 0.015, Math.max(ne.lat, resolved.lat + 0.003));
      const minLng = Math.max(resolved.lng - 0.015, Math.min(sw.lng, resolved.lng - 0.003));
      const maxLng = Math.min(resolved.lng + 0.015, Math.max(ne.lng, resolved.lng + 0.003));

      const boundsKey = `${sw.lat.toFixed(4)},${ne.lat.toFixed(4)},${sw.lng.toFixed(
        4
      )},${ne.lng.toFixed(4)}`;
      lastRefreshedBoundsKeyRef.current = boundsKey;
      setViewportDirty(false);

      stallsAbortRef.current?.abort();
      const controller = new AbortController();
      stallsAbortRef.current = controller;

      handleStallsLoaded([], [], true);

      const params = new URLSearchParams({
        city: queryCity,
        minLat: String(minLat),
        maxLat: String(maxLat),
        minLng: String(minLng),
        maxLng: String(maxLng),
        refresh: '1',
      });

      const runServerFetch = (attempt: number) => {
        fetch(apiUrl(`/api/parking/onstreet-stalls?${params.toString()}`), {
          signal: controller.signal,
          cache: 'no-store',
          headers: { Accept: 'application/json' },
        })
          .then(async (resp) => {
            const rawText = await resp.text();
            const isHtml = rawText.trimStart().startsWith('<');
            if (isHtml) {
              if (attempt === 0 && !controller.signal.aborted) {
                window.setTimeout(() => {
                  if (!controller.signal.aborted) runServerFetch(1);
                }, 1000);
                return null;
              }
              throw new Error('NON_JSON_HTML_RESPONSE');
            }
            if (!resp.ok) {
              throw new Error(`HTTP ${resp.status}`);
            }
            return JSON.parse(rawText) as OnStreetViewportResponse;
          })
          .then((data) => {
            if (!data || controller.signal.aborted) return;
            const segs = data.segments ?? [];
            const stalls = data.stalls ?? [];
            if (segs.length === 0 && stalls.length === 0) {
              void tryBuildClientStaticTdxOnStreetViewport({
                city: queryCity,
                minLat,
                maxLat,
                minLng,
                maxLng,
                signal: controller.signal,
              })
                .then((staticData) => {
                  if (controller.signal.aborted) return;
                  if (staticData) {
                    handleStallsLoaded(staticData.segments, staticData.stalls, false);
                  } else {
                    handleStallsLoaded([], [], false);
                  }
                })
                .catch(() => {
                  if (!controller.signal.aborted) handleStallsLoaded([], [], false);
                });
              return;
            }
            handleStallsLoaded(segs, stalls, false);
          })
          .catch(() => {
            if (controller.signal.aborted) return;
            void tryBuildClientStaticTdxOnStreetViewport({
              city: queryCity,
              minLat,
              maxLat,
              minLng,
              maxLng,
              signal: controller.signal,
            })
              .then((staticData) => {
                if (controller.signal.aborted) return;
                if (staticData) {
                  handleStallsLoaded(staticData.segments, staticData.stalls, false);
                } else {
                  handleStallsLoaded([], [], false);
                }
              })
              .catch(() => {
                if (!controller.signal.aborted) handleStallsLoaded([], [], false);
              });
          });
      };

      tryFetchDirectOnStreetViewport({
        city: queryCity,
        minLat,
        maxLat,
        minLng,
        maxLng,
        forceRefresh: true,
        signal: controller.signal,
      })
        .then((directData) => {
          if (controller.signal.aborted) return;
          if (
            directData &&
            ((directData.segments?.length ?? 0) > 0 || (directData.stalls?.length ?? 0) > 0)
          ) {
            handleStallsLoaded(directData.segments ?? [], directData.stalls ?? [], false);
            return;
          }
          runServerFetch(0);
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          runServerFetch(0);
        });
    },
    [handleStallsLoaded, isNavigating]
  );
  refreshOnStreetStallsRef.current = refreshOnStreetStalls;

  // Manual Refresh Handler (resolves GPS/center city quickly, then updates nearest spots + visible road stalls in parallel)
  async function handleManualRefreshClick() {
    const map = mapRef.current;
    if (!map) return;

    const center = map.getCenter();
    if (showEvStations && !evLimitReached && !isNavigating) {
      void loadEvStations(center.lat, center.lng);
      return;
    }

    const resolved = await onManualRefresh({ lat: center.lat, lng: center.lng });
    if (!resolved) {
      setOnStreetStalls([]);
      setActiveStall(null);
      return;
    }

    if (map.getZoom() >= STALL_ZOOM_THRESHOLD) {
      refreshOnStreetStalls(resolved);
    }
  }

  // Render Origin Marker
  useEffect(() => {
    const originLayer = originLayerRef.current;
    if (!originLayer) return;
    originLayer.clearLayers();

    const icon = L.divIcon({
      className: '',
      iconSize: [28, 28],
      iconAnchor: [14, 14],
      html: `
        <div class="relative w-7 h-7 flex items-center justify-center" title="${escapeHtml(origin.label)}">
          <span class="absolute w-7 h-7 rounded-full bg-[#1A73E8]/20"></span>
          <span class="w-4 h-4 rounded-full bg-[#1A73E8] border-2 border-white shadow-md"></span>
        </div>
      `,
    });

    L.marker([origin.lat, origin.lng], {
      icon,
      interactive: false,
      zIndexOffset: 500,
    }).addTo(originLayer);
  }, [origin.lat, origin.lng, origin.label]);

  const showStreetDetail = !isNavigating && !showEvStations && currentZoom >= STALL_ZOOM_THRESHOLD;

  // Auto-load street stalls once when the user zooms into street level (>= 17) via pinch or '+' button
  useEffect(() => {
    if (!showStreetDetail || stallsLoadedOnce || stallsLoading) return;
    const map = mapRef.current;
    if (!map) return;
    const center = map.getCenter();
    refreshOnStreetStalls({
      lat: center.lat,
      lng: center.lng,
      cityCode,
    });
  }, [showStreetDetail, stallsLoadedOnce, stallsLoading, cityCode, refreshOnStreetStalls]);

  const markerStalls = useMemo(
    () =>
      showStreetDetail
        ? onStreetStalls.filter((s) => !s.statusLabel?.includes('設備調整中'))
        : [],
    [showStreetDetail, onStreetStalls]
  );

  const highlightedSegment = (() => {
    if (activeStall) {
      return {
        segmentId: activeStall.segmentId,
        segmentName: activeStall.segmentName,
      };
    }
    if (selectedSpot?.type === 'onstreet') {
      const segKey = extractOnStreetSegmentKey(selectedSpot.id);
      return {
        segmentId: segKey,
        segmentName: selectedSpot.id.startsWith('stall-')
          ? selectedSpot.address
          : selectedSpot.name,
      };
    }
    return null;
  })();

  // Render Individual On-Street Parking Stall Markers (zoom >= 17)
  useEffect(() => {
    const stallsLayer = stallsLayerRef.current;
    if (!stallsLayer) return;
    stallsLayer.clearLayers();
    if (showEvStations) return;

    markerStalls.forEach((stall) => {
      const isStallSelected = activeStall?.id === stall.id;
      const isOnSelectedSegment = Boolean(
        highlightedSegment &&
          ((highlightedSegment.segmentId !== null &&
            stall.segmentId === highlightedSegment.segmentId) ||
            stall.segmentName === highlightedSegment.segmentName)
      );
      const displayCode = stall.stallCode ?? stall.id;
      const fillClass =
        stall.status === 'available'
          ? 'bg-[#0F9D58] text-white'
          : stall.status === 'occupied'
            ? 'bg-slate-400 text-white'
            : 'bg-sky-500 text-white';
      const borderClass = isOnSelectedSegment
        ? 'border-2 border-red-600'
        : stall.status === 'occupied'
          ? 'border border-white/90'
          : 'border border-white';
      const ringClass = isStallSelected ? 'scale-125 ring-2 ring-[#1A73E8]' : '';

      const icon = L.divIcon({
        className: '',
        iconSize: [20, 20],
        iconAnchor: [10, 10],
        html: `
          <div class="w-5 h-5 rounded-md text-[10px] font-bold flex items-center justify-center shadow-sm cursor-pointer transition-transform ${fillClass} ${borderClass} ${ringClass}">
            P
          </div>
        `,
      });

      const marker = L.marker([stall.lat, stall.lng], {
        icon,
        title: `${stall.segmentName} · 車格 ${displayCode}`,
        zIndexOffset: isStallSelected ? 450 : isOnSelectedSegment ? 260 : 120,
      });

      marker.on('click', (e) => {
        if (isPickingLocationRef.current) {
          onPickLocationRef.current(e.latlng.lat, e.latlng.lng);
          return;
        }
        setActiveEvStation(null);
        setActiveStall(stall);
      });

      marker.addTo(stallsLayer);
    });
  }, [markerStalls, activeStall, highlightedSegment?.segmentId, highlightedSegment?.segmentName]);

  // Render Ranked Top-5 Parking Markers
  const visibleSpots =
    isNavigating && selectedSpot
      ? [selectedSpot]
      : showEvStations
        ? []
        : spots;

  useEffect(() => {
    const spotsLayer = spotsLayerRef.current;
    if (!spotsLayer) return;
    spotsLayer.clearLayers();

    visibleSpots.forEach((spot) => {
      const rankIndex = spots.findIndex((s) => s.id === spot.id);
      const rank = rankIndex >= 0 ? rankIndex + 1 : 1;
      const isSelected = selectedSpot?.id === spot.id;
      const isLow = spot.availableSpaces <= 5;
      const isOffStreet = spot.type === 'offstreet';

      const pillStyle = isSelected
        ? 'bg-[#1A73E8] text-white border-white'
        : isOffStreet
          ? 'bg-white text-slate-900 border-slate-200'
          : 'bg-slate-900 text-white border-white/80';

      const badgeStyle = isSelected
        ? 'bg-white/20 text-white'
        : isOffStreet
          ? 'bg-[#1A73E8] text-white'
          : 'bg-emerald-500 text-white';

      const pointerStyle = isSelected
        ? 'bg-[#1A73E8] border-white'
        : isOffStreet
          ? 'bg-white border-slate-200'
          : 'bg-slate-900 border-white/80';

      const countText = spot.isStatic ? '--' : `${spot.availableSpaces}位`;
      const hourlyFee = extractHourlyFeeLabel(spot.fareDescription, spot.name);
      const countClass =
        !spot.isStatic && isLow && !isSelected
          ? isOffStreet
            ? 'text-amber-700'
            : 'text-amber-300'
          : '';
      const feeHtml = hourlyFee
        ? `<span class="font-mono tabular-nums ${
            isSelected ? 'text-blue-100' : isOffStreet ? 'text-slate-600' : 'text-slate-300'
          }">${escapeHtml(hourlyFee)}</span>`
        : '';

      const fac = spot.facilities;
      const avail = spot.availableFacilities;
      const unavail = spot.unavailableFacilities;

      const redSlashOverlayHtml = `<svg viewBox="0 0 16 16" fill="none" class="w-3.5 h-3.5 absolute inset-0 pointer-events-none" aria-hidden="true"><line x1="2.2" y1="13.8" x2="13.8" y2="2.2" stroke="#ffffff" stroke-width="3.2" stroke-linecap="round" opacity="0.88"/><line x1="2.2" y1="13.8" x2="13.8" y2="2.2" stroke="#EF4444" stroke-width="2" stroke-linecap="round"/></svg>`;

      const renderSpecialIcon = (
        key:
          | 'charging'
          | 'women'
          | 'disabled'
          | 'truck'
          | 'motorcycle'
          | 'heavyMotorcycle'
          | 'bus',
        labelZh: string,
        colorClass: string,
        innerSvgPaths: string,
        countSuffix?: string
      ) => {
        const hasBay = Boolean(fac?.[key] || avail?.[key] || unavail?.[key]);
        if (!hasBay) return;
        const isAvailable = Boolean(avail?.[key]);
        const isUnavailable = Boolean(unavail?.[key]) && !isAvailable;
        const statusDesc = isAvailable
          ? `尚有${labelZh}`
          : isUnavailable
            ? `${labelZh}已滿`
            : `有${labelZh}`;
        specialTitles.push(
          countSuffix ? `${labelZh}${countSuffix === '滿' ? '已滿' : `剩${countSuffix}位`}` : statusDesc
        );
        const iconColor = isUnavailable
          ? isSelected
            ? 'text-white/55'
            : 'text-slate-400'
          : colorClass;
        const countHtml = countSuffix
          ? `<span class="font-mono tabular-nums text-[10px] font-bold leading-none ${
              countSuffix === '滿'
                ? isSelected
                  ? 'text-rose-200'
                  : 'text-rose-600'
                : colorClass
            }">${escapeHtml(countSuffix)}</span>`
          : '';
        specialIcons.push(
          `<span class="relative inline-flex items-center justify-center gap-0.5 h-3.5 shrink-0" aria-label="${escapeHtml(
            statusDesc
          )}"><span class="relative inline-flex items-center justify-center w-3.5 h-3.5 shrink-0"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" class="w-3 h-3 shrink-0 ${iconColor}">${innerSvgPaths}</svg>${
            isUnavailable ? redSlashOverlayHtml : ''
          }</span>${countHtml}</span>`
        );
      };

      const specialIcons: string[] = [];
      const specialTitles: string[] = [];
      const chargingCountSuffix =
        typeof spot.chargingAvailableSpaces === 'number'
          ? spot.chargingAvailableSpaces > 0
            ? String(spot.chargingAvailableSpaces)
            : '滿'
          : undefined;
      renderSpecialIcon(
        'charging',
        '充電車位',
        isSelected ? 'text-emerald-200' : isOffStreet ? 'text-emerald-600' : 'text-emerald-400',
        '<path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"/>',
        chargingCountSuffix
      );
      renderSpecialIcon(
        'women',
        '婦女車位',
        isSelected ? 'text-pink-200' : isOffStreet ? 'text-pink-600' : 'text-pink-300',
        '<path d="M9 12h.01"/><path d="M15 12h.01"/><path d="M10 16c.5.3 1.2.5 2 .5s1.5-.2 2-.5"/><path d="M19 6.3a9 9 0 0 1 1.8 3.9 2 2 0 0 1 0 3.6 9 9 0 0 1-17.6 0 2 2 0 0 1 0-3.6A9 9 0 0 1 12 3c2 0 3.5 1.1 3.5 2.5s-.9 2.5-2 2.5c-.8 0-1.5-.4-1.5-1"/>'
      );
      renderSpecialIcon(
        'disabled',
        '殘障車位',
        isSelected ? 'text-sky-200' : isOffStreet ? 'text-sky-700' : 'text-sky-300',
        '<circle cx="16" cy="4" r="1"/><path d="m18 19 1-7-6 1"/><path d="m5 8 3-3 5.5 3-2.36 3.5"/><path d="M4.24 14.5a5 5 0 0 0 6.88 6"/><path d="M13.76 17.5a5 5 0 0 0-6.88-6"/>'
      );
      renderSpecialIcon(
        'truck',
        '貨車車位',
        isSelected ? 'text-amber-200' : isOffStreet ? 'text-amber-700' : 'text-amber-300',
        '<path d="M14 18V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v11a1 1 0 0 0 1 1h2"/><path d="M15 18H9"/><path d="M19 18h2a1 1 0 0 0 1-1v-3.65a1 1 0 0 0-.22-.624l-3.48-4.35A1 1 0 0 0 17.52 8H14"/><circle cx="17" cy="18" r="2"/><circle cx="7" cy="18" r="2"/>'
      );
      renderSpecialIcon(
        'motorcycle',
        '機車車位',
        isSelected ? 'text-teal-200' : isOffStreet ? 'text-teal-700' : 'text-teal-300',
        '<circle cx="18.5" cy="17.5" r="3.5"/><circle cx="5.5" cy="17.5" r="3.5"/><circle cx="15" cy="5" r="1"/><path d="M12 17.5V14l-3-3 4-3 2 3h2"/>'
      );
      renderSpecialIcon(
        'heavyMotorcycle',
        '重型機車車位',
        isSelected ? 'text-violet-200' : isOffStreet ? 'text-violet-700' : 'text-violet-300',
        '<path d="m18 14-1-3"/><path d="m3 9 6 2a2 2 0 0 1 2-2h2a2 2 0 0 1 1.99 1.81"/><path d="M8 17h3a1 1 0 0 0 1-1 6 6 0 0 1 6-6 1 1 0 0 0 1-1v-.75A5 5 0 0 0 17 5"/><circle cx="19" cy="17" r="3"/><circle cx="5" cy="17" r="3"/>'
      );
      renderSpecialIcon(
        'bus',
        '大型車/大客車位',
        isSelected ? 'text-indigo-200' : isOffStreet ? 'text-indigo-700' : 'text-indigo-300',
        '<path d="M8 6v6"/><path d="M15 6v6"/><path d="M2 12h19.6"/><path d="M18 18h3s.5-1.7.8-2.8c.1-.4.2-.8.2-1.2 0-.4-.1-.8-.2-1.2l-1.4-5C20.1 6.8 19.1 6 18 6H4a2 2 0 0 0-2 2v10h3"/><circle cx="7" cy="18" r="2"/><path d="M9 18h5"/><circle cx="16" cy="18" r="2"/>'
      );

      const specialIconsHtml =
        specialIcons.length > 0
          ? `<span class="inline-flex items-center gap-0.5 pl-1 ml-0.5 border-l ${
              isSelected ? 'border-white/30' : isOffStreet ? 'border-slate-200' : 'border-white/25'
            }">${specialIcons.join('')}</span>`
          : '';

      const icon = L.divIcon({
        className: '',
        iconSize: [0, 0],
        iconAnchor: [0, 0],
        html: `
          <div style="transform: translate(-50%, -100%);" class="inline-flex flex-col items-center cursor-pointer transition-transform duration-150 ${
            isSelected ? 'scale-110' : ''
          }">
            <div class="flex items-center gap-1 px-2 py-1 rounded-xl border text-xs font-semibold shadow-md whitespace-nowrap ${pillStyle}">
              <span class="inline-flex items-center justify-center w-4 h-4 rounded-md text-[10px] font-mono font-bold ${badgeStyle}">
                ${rank}
              </span>
              <span class="font-mono tabular-nums ${countClass}">${countText}</span>
              ${feeHtml}${specialIconsHtml}
            </div>
            <div class="w-2 h-2 rotate-45 -mt-1 border-r border-b ${pointerStyle}"></div>
          </div>
        `,
      });

      const marker = L.marker([spot.lat, spot.lng], {
        icon,
        title: `#${rank} ${spot.name} (${countText}${hourlyFee ? ` ${hourlyFee}` : ''}${
          specialTitles.length > 0 ? ` · ${specialTitles.join('、')}` : ''
        })`,
        zIndexOffset: isSelected ? 400 : 200 - rank * 10,
      });

      marker.on('click', (e) => {
        if (isPickingLocationRef.current) {
          onPickLocationRef.current(e.latlng.lat, e.latlng.lng);
          return;
        }
        setActiveStall(null);
        setActiveEvStation(null);
        onSelectSpotRef.current(spot);
      });

      marker.addTo(spotsLayer);
    });
  }, [visibleSpots, spots, selectedSpot, showEvStations]);

  function triggerZoomToStreetLevel() {
    const map = mapRef.current;
    if (!map) return;
    const center = map.getCenter();
    map.setView(center, 18, { animate: false });
    if (!stallsLoading && (!stallsLoadedOnce || viewportDirty || onStreetStallsRef.current.length === 0)) {
      refreshOnStreetStalls({
        lat: center.lat,
        lng: center.lng,
        cityCode,
      });
    }
  }

  function handleZoomIn() {
    mapRef.current?.zoomIn();
  }

  function handleZoomOut() {
    mapRef.current?.zoomOut();
  }

  const refreshBusy = showEvStations ? evLoading : isRefreshing || stallsLoading;
  const isStaticMode = dataMode === 'static';
  const isUnlimitedRefresh = isStaticMode || showEvStations;
  const quotaDepleted = !isUnlimitedRefresh && refreshRemaining <= 0;

  return (
    <div
      className={`absolute inset-0 bg-slate-200 overflow-hidden ${
        isPickingLocation ? 'picking-location-map' : ''
      }`}
    >
      <div ref={mapContainerRef} className="absolute inset-0 w-full h-full z-0" />

      {/* Center Map Pin Marker */}
      {!isNavigating && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute left-1/2 top-1/2 z-[450]"
        >
          <span className="absolute left-0 top-0 w-1.5 h-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#1A73E8] ring-2 ring-white shadow-xs" />
          <MapPin
            className="absolute left-0 top-0 w-6 h-6 -translate-x-1/2 -translate-y-full text-[#1A73E8] fill-white drop-shadow-md"
            strokeWidth={2.25}
          />
        </div>
      )}

      {/* Map Pick Mode Top Banner */}
      {isPickingLocation && (
        <div className="absolute left-3 right-3 top-3 z-[1100] px-3.5 py-2.5 rounded-2xl bg-[#1A73E8] text-white shadow-lg flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Crosshair className="w-4 h-4 shrink-0 animate-pulse" />
            <span className="text-xs font-semibold truncate">
              請點擊地圖上的位置以設定固定地點座標
            </span>
          </div>
          <button
            type="button"
            onClick={onCancelPickLocation}
            className="shrink-0 px-2.5 py-1 rounded-lg bg-white/20 hover:bg-white/30 text-xs font-semibold cursor-pointer"
          >
            取消
          </button>
        </div>
      )}

      {/* Top-Left Street-Level Stall Layer Bar */}
      {!isNavigating && !isPickingLocation && !showEvStations && (
        <div className="absolute left-3 top-3 z-[1000] max-w-[calc(100%-4.75rem)]">
          {!showStreetDetail ? (
            <button
              type="button"
              onClick={triggerZoomToStreetLevel}
              className="min-h-[38px] px-3 py-1.5 rounded-xl bg-white/95 backdrop-blur-sm border border-slate-200 shadow-sm text-xs font-semibold text-slate-800 hover:text-[#1A73E8] inline-flex items-center gap-1.5 cursor-pointer transition-colors"
            >
              <ZoomIn className="w-3.5 h-3.5 text-[#1A73E8] shrink-0" />
              <span>放大顯示路邊停車格位置</span>
            </button>
          ) : (
            <div className="px-3 py-2 rounded-2xl bg-white/95 backdrop-blur-sm border border-slate-200 shadow-md text-[11px] text-slate-700 space-y-1">
              <div className="flex items-center gap-2 font-semibold text-slate-900">
                <span>街景路邊車格圖層</span>
                <span className="font-mono tabular-nums text-slate-500">
                  {stallsLoading
                    ? '載入中…'
                    : stallsLoadedOnce
                      ? `${markerStalls.length} 格位`
                      : '待更新'}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[10px] text-slate-600">
                <span className="inline-flex items-center gap-1">
                  <span className="w-2.5 h-2.5 rounded-xs bg-[#0F9D58]" />
                  <span>動態空位</span>
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="w-2.5 h-2.5 rounded-xs bg-slate-400" />
                  <span>動態已佔用</span>
                </span>
                {cityCode !== 'Taipei' && cityCode !== 'Tainan' && cityCode !== 'Taichung' && cityCode !== 'Hsinchu' && (
                  <span className="inline-flex items-center gap-1">
                    <span className="w-2.5 h-2.5 rounded-xs bg-sky-500" />
                    <span>
                      {cityCode === 'NewTaipei'
                        ? '非收費時段/靜態'
                        : cityCode === 'Taoyuan'
                          ? '無即時感測/靜態'
                          : cityCode === 'Kaohsiung'
                            ? '暫無資料/靜態'
                            : cityCode === 'ChanghuaCounty'
                              ? '依現場為準/靜態'
                              : cityCode === 'YilanCounty'
                                ? '路邊停車格/靜態'
                                : cityCode === 'NantouCounty'
                                  ? '依現場為準/靜態'
                                  : '靜態車格(無單格動態)'}
                    </span>
                  </span>
                )}
                {highlightedSegment && (
                  <span className="inline-flex items-center gap-1 text-red-600 font-semibold">
                    <span className="w-2.5 h-2.5 rounded-xs border-2 border-red-600 bg-white" />
                    <span className="truncate max-w-[140px]">
                      已選路段：{highlightedSegment.segmentName}
                    </span>
                  </span>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Top-Right Map Layer Icon Button + Expandable Layer Menu (車位 / 充電樁) */}
      {!isNavigating && !isPickingLocation && (
        <div
          ref={layerMenuContainerRef}
          className="absolute right-3 top-3 z-[1010] flex flex-col items-end"
        >
          <button
            type="button"
            onClick={() => setLayerMenuOpen((prev) => !prev)}
            aria-expanded={layerMenuOpen}
            aria-haspopup="menu"
            aria-label="切換地圖圖層"
            title="切換地圖圖層"
            className={`w-[38px] h-[38px] rounded-xl border shadow-sm flex items-center justify-center cursor-pointer transition-colors ${
              showEvStations
                ? 'bg-emerald-600 border-emerald-600 text-white hover:bg-emerald-700'
                : layerMenuOpen
                  ? 'bg-blue-50 border-[#1A73E8]/50 text-[#1A73E8]'
                  : 'bg-white/95 backdrop-blur-sm border-slate-200 text-slate-700 hover:text-[#1A73E8]'
            }`}
          >
            <Layers className={`w-[18px] h-[18px] ${evLoading ? 'animate-pulse' : ''}`} />
          </button>

          {layerMenuOpen && (
            <div
              role="menu"
              aria-label="地圖圖層選擇"
              className="mt-1.5 min-w-[116px] p-1 rounded-xl bg-white/98 backdrop-blur-sm border border-slate-200 shadow-lg flex flex-col gap-1"
            >
              <button
                type="button"
                role="menuitemradio"
                aria-checked={!showEvStations}
                onClick={handleSelectParkingLayer}
                className={`min-h-[34px] px-2.5 rounded-lg text-xs font-semibold inline-flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                  !showEvStations
                    ? 'bg-[#1A73E8] text-white shadow-xs'
                    : 'text-slate-700 hover:text-[#1A73E8] hover:bg-slate-50'
                }`}
              >
                <span>車位</span>
                <span
                  className={`w-1.5 h-1.5 rounded-full ${
                    !showEvStations ? 'bg-white' : 'bg-transparent'
                  }`}
                />
              </button>

              {!evLimitReached && (
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={showEvStations}
                  onClick={handleSelectEvLayer}
                  className={`min-h-[34px] px-2.5 rounded-lg text-xs font-semibold inline-flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                    showEvStations
                      ? 'bg-emerald-600 text-white shadow-xs'
                      : 'text-slate-700 hover:text-emerald-700 hover:bg-emerald-50/70'
                  }`}
                >
                  <span className="inline-flex items-center gap-1.5">
                    <Zap
                      className={`w-3.5 h-3.5 shrink-0 ${
                        evLoading
                          ? 'animate-pulse'
                          : showEvStations
                            ? 'text-white'
                            : 'text-emerald-600'
                      }`}
                    />
                    <span>{evLoading ? '查詢中' : '充電樁'}</span>
                  </span>
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${
                      showEvStations ? 'bg-white' : 'bg-transparent'
                    }`}
                  />
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* EV Station Notice Pill (when TomTom key missing, quota reached, or empty) */}
      {showEvStations && evError && !isNavigating && !isPickingLocation && (
        <div className="absolute left-3 right-24 top-14 z-[1000] px-3 py-2 rounded-xl bg-amber-50/95 backdrop-blur-sm border border-amber-200 shadow-sm flex items-center justify-between gap-2 text-[11px] text-amber-800">
          <span className="truncate">{evError}</span>
          <button
            type="button"
            onClick={() => setEvError(null)}
            aria-label="關閉充電站提示"
            className="shrink-0 text-amber-600 hover:text-amber-900 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Selected EV Charging Station Floating Card */}
      {showEvStations && activeEvStation && !activeStall && !isPickingLocation && !isNavigating && (
        <div className="absolute left-3 right-16 bottom-7 z-[1000] p-3 rounded-2xl bg-white/98 backdrop-blur-sm border border-emerald-200 shadow-lg flex items-start justify-between gap-2.5">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 text-xs font-bold text-slate-900">
              <span className="inline-flex items-center justify-center w-4 h-4 rounded-md bg-emerald-100 text-emerald-700 shrink-0">
                <Zap className="w-3 h-3" />
              </span>
              <span className="truncate">{activeEvStation.name}</span>
              {activeEvStation.brandName && (
                <span className="shrink-0 px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200/80 text-[10px] font-semibold">
                  {activeEvStation.brandName}
                </span>
              )}
            </div>
            <p className="text-[11px] text-slate-600 truncate mt-0.5">
              <span className="font-mono tabular-nums font-semibold text-slate-800">
                {formatDistance(activeEvStation.distanceMeters)}
              </span>
              {typeof activeEvStation.availableSpaces === 'number' && (
                <>
                  {' · '}
                  <span
                    className={`font-mono tabular-nums font-bold ${
                      activeEvStation.availableSpaces > 0 ? 'text-emerald-700' : 'text-rose-600'
                    }`}
                  >
                    {activeEvStation.availableSpaces > 0
                      ? `即時剩 ${activeEvStation.availableSpaces}${
                          activeEvStation.totalSpaces ? `/${activeEvStation.totalSpaces}` : ''
                        } 格`
                      : `充電樁已滿${
                          activeEvStation.totalSpaces ? ` (0/${activeEvStation.totalSpaces})` : ''
                        }`}
                  </span>
                </>
              )}
              {' · '}
              <span>{activeEvStation.address}</span>
            </p>
            {activeEvStation.connectors.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1 mt-1.5">
                {activeEvStation.connectors.slice(0, 4).map((conn, idx) => (
                  <span
                    key={`${conn.connectorType}-${conn.ratedPowerKW ?? 'na'}-${idx}`}
                    className="px-1.5 py-0.5 rounded-md bg-slate-100 text-slate-700 text-[10px] font-mono font-semibold"
                  >
                    {conn.label}
                    {conn.ratedPowerKW ? ` ${conn.ratedPowerKW}kW` : ''}
                    {conn.quantity && conn.quantity > 1 ? ` ×${conn.quantity}` : ''}
                  </span>
                ))}
              </div>
            ) : (
              <p className="text-[10px] text-slate-500 mt-1">
                {typeof activeEvStation.availableSpaces === 'number'
                  ? '提供充電樁即時空位資訊（現場規格為準）'
                  : '僅提供充電站位置資訊（現場規格為準）'}
              </p>
            )}
            {(activeEvStation.floors || activeEvStation.serviceTime || activeEvStation.chargingRate) && (
              <p className="text-[10px] text-slate-500 mt-1 truncate">
                {[
                  activeEvStation.floors ? `樓層 ${activeEvStation.floors}` : null,
                  activeEvStation.serviceTime,
                  activeEvStation.chargingRate,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
            )}
            <p className="text-[10px] text-slate-400 mt-1 truncate">
              資料來源：{activeEvStation.availabilitySource || evAttribution || '交通部 TDX 充電樁靜態資料'}
              {activeEvStation.availabilityUpdatedAt
                ? ` · 更新 ${formatUpdatedAt(activeEvStation.availabilityUpdatedAt) ?? activeEvStation.availabilityUpdatedAt}`
                : ''}
            </p>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => onNavigateToEvStation(activeEvStation)}
              className="min-h-[40px] px-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold inline-flex items-center gap-1 cursor-pointer"
            >
              <Navigation className="w-3.5 h-3.5" />
              <span>導航</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveEvStation(null)}
              aria-label="關閉充電站資訊"
              className="min-h-[40px] min-w-[36px] rounded-xl text-slate-400 hover:bg-slate-100 flex items-center justify-center cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* Selected Individual Curbside Stall Floating Card */}
      {showStreetDetail && activeStall && !isPickingLocation && (
        <div className="absolute left-3 right-16 bottom-7 z-[1000] p-3 rounded-2xl bg-white/98 backdrop-blur-sm border border-slate-200 shadow-lg flex items-start justify-between gap-2.5">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 text-xs font-bold text-slate-900">
              <span className="truncate">{activeStall.segmentName}</span>
            </div>
            <p className="text-[11px] text-slate-600 font-mono tabular-nums truncate mt-0.5">
              格位 {activeStall.stallCode ?? activeStall.id} ·{' '}
              <span
                className={
                  activeStall.status === 'available'
                    ? 'text-[#0F9D58] font-semibold'
                    : activeStall.status === 'occupied'
                      ? 'text-slate-500'
                      : 'text-sky-600 font-semibold'
                }
              >
                {activeStall.statusLabel ??
                  (activeStall.status === 'available'
                    ? '動態車格 · 即時空位'
                    : activeStall.status === 'occupied'
                      ? '動態車格 · 已佔用'
                      : '靜態車格（無單格即時動態）')}
              </span>
            </p>
            {(() => {
              const simplifiedFare = simplifyFareDescription(activeStall.fareDescription);
              const hasMoreFareDetail =
                simplifiedFare !== activeStall.fareDescription.trim();
              return (
                <div className="mt-0.5 text-[10px] text-slate-500 leading-snug break-words">
                  <span>
                    {stallFareExpanded ? activeStall.fareDescription : simplifiedFare}
                  </span>
                  {hasMoreFareDetail && (
                    <button
                      type="button"
                      onClick={() => setStallFareExpanded((prev) => !prev)}
                      className="ml-1.5 inline text-[10px] font-semibold text-[#1A73E8] hover:underline cursor-pointer"
                    >
                      {stallFareExpanded ? '收合' : '詳細'}
                    </button>
                  )}
                </div>
              );
            })()}
            <p className="text-[10px] text-slate-400 flex items-center gap-1 truncate mt-0.5">
              <Clock className="w-2.5 h-2.5 shrink-0" />
              <span>動態最後更新：</span>
              <span className="font-mono tabular-nums text-slate-500">
                {formatUpdatedAt(activeStall.updatedAt) ?? '暫無更新時間'}
              </span>
            </p>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => onNavigateToStall(activeStall)}
              className="min-h-[40px] px-3 rounded-xl bg-[#1A73E8] hover:bg-blue-700 text-white text-xs font-semibold inline-flex items-center gap-1 cursor-pointer"
            >
              <Navigation className="w-3.5 h-3.5" />
              <span>導航</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveStall(null)}
              aria-label="關閉車格資訊"
              className="min-h-[40px] min-w-[36px] rounded-xl text-slate-400 hover:bg-slate-100 flex items-center justify-center cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* Floating Map Action Controls (Bottom-Right) */}
      {!isNavigating && (
        <div className="absolute right-3 bottom-3 z-[1000] flex flex-col items-end gap-1.5">
          <div className="flex flex-col rounded-2xl bg-white/95 backdrop-blur-sm border border-slate-200 shadow-md overflow-hidden">
            <button
              type="button"
              onClick={handleZoomIn}
              title="放大地圖"
              aria-label="放大地圖"
              className="w-11 h-10 flex items-center justify-center text-slate-700 hover:text-[#1A73E8] hover:bg-slate-50 border-b border-slate-100 cursor-pointer"
            >
              <Plus className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={handleZoomOut}
              title="縮小地圖"
              aria-label="縮小地圖"
              className="w-11 h-10 flex items-center justify-center text-slate-700 hover:text-[#1A73E8] hover:bg-slate-50 cursor-pointer"
            >
              <Minus className="w-4 h-4" />
            </button>
          </div>

          <button
            type="button"
            onClick={onRecenterGps}
            title="使用我的 GPS 位置"
            aria-label="使用我的 GPS 位置"
            className="w-11 h-11 rounded-2xl bg-white/95 backdrop-blur-sm border border-slate-200 shadow-md flex items-center justify-center text-[#1A73E8] hover:bg-blue-50 active:scale-95 transition-all cursor-pointer"
          >
            <LocateFixed className="w-5 h-5" />
          </button>

          {!isPickingLocation && (
            <button
              type="button"
              onClick={() => void handleManualRefreshClick()}
              disabled={refreshBusy}
              title={
                showEvStations
                  ? '依目前地圖中心重新載入附近充電樁（不扣次數）'
                  : isStaticMode
                    ? '依目前地圖中心重新排序附近靜態停車場（不扣次數）'
                    : quotaDepleted
                      ? '重新整理次數已用完，點擊觀看廣告重置'
                      : `重新整理目前地圖資訊（剩餘 ${refreshRemaining}/${maxRefreshCount} 次）`
              }
              aria-label={
                showEvStations
                  ? '依地圖中心重新載入附近充電樁'
                  : isStaticMode
                    ? '依地圖中心重新排序靜態停車場'
                    : `重新整理地圖資訊，剩餘 ${refreshRemaining} 次`
              }
              className={`relative w-11 h-11 rounded-2xl border shadow-md flex items-center justify-center active:scale-95 transition-all cursor-pointer disabled:opacity-60 ${
                quotaDepleted
                  ? 'bg-red-50 border-red-300 text-red-600 hover:bg-red-100'
                  : 'bg-white/95 backdrop-blur-sm border-slate-200 text-slate-700 hover:text-[#1A73E8]'
              }`}
            >
              <RefreshCw className={`w-5 h-5 ${refreshBusy ? 'animate-spin' : ''}`} />
              <span
                className={`absolute -top-1.5 -left-1.5 min-w-[20px] h-5 px-1 rounded-full text-[10px] font-mono font-bold flex items-center justify-center border border-white shadow-xs ${
                  showEvStations
                    ? 'bg-emerald-600 text-white'
                    : isStaticMode
                      ? 'bg-sky-600 text-white'
                      : quotaDepleted
                        ? 'bg-red-600 text-white'
                        : refreshRemaining <= 3
                          ? 'bg-amber-500 text-white'
                          : 'bg-[#1A73E8] text-white'
                }`}
              >
                {isUnlimitedRefresh ? '∞' : refreshRemaining}
              </span>
            </button>
          )}

          {!isPickingLocation && quotaDepleted && (
            <button
              type="button"
              onClick={onOpenAdModal}
              className="min-h-[38px] px-3 rounded-2xl bg-amber-500 hover:bg-amber-600 text-white text-xs font-bold shadow-md inline-flex items-center gap-1.5 cursor-pointer transition-colors"
            >
              <PlayCircle className="w-4 h-4 shrink-0" />
              <span>看廣告重置次數</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
