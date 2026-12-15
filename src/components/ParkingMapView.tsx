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
  ZoomIn,
} from 'lucide-react';
import {
  extractHourlyFeeLabel,
  formatUpdatedAt,
  simplifyFareDescription,
} from '../data/taiwanLocations';
import { apiUrl, isCapacitorNative } from '../lib/api';
import { tryFetchDirectOnStreetViewport } from '../lib/directParking';
import { fetchDrivingRoute } from '../lib/directRouting';
import {
  fetchNativeTileDataUrl,
  TRANSPARENT_PNG_DATA_URL,
  type NlscLayerName,
} from '../lib/nativeTiles';
import type {
  ActiveRouteSummary,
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

type NlscBasemapMode = 'EMAP' | 'PHOTO';

interface ParkingMapViewProps {
  cityCode: string;
  origin: { lat: number; lng: number; label: string };
  originNonce: number;
  spots: ParkingSpotItem[];
  selectedSpot: ParkingSpotItem | null;
  spotSelectNonce: number;
  onSelectSpot: (spot: ParkingSpotItem) => void;
  onNavigateToStall: (stall: OnStreetStallItem) => void;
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

    if (img.dataset.nlscRetried !== '1') {
      img.dataset.nlscRetried = '1';
      window.setTimeout(() => {
        if (!img.isConnected) return;
        const sep = rawSrc.includes('?') ? '&' : '?';
        img.src = `${rawSrc}${sep}_r=1`;
      }, 650);
      return;
    }

    if (img.dataset.nlscFallback !== '1') {
      img.dataset.nlscFallback = '1';
      if (layerName === 'EMAP') {
        const match = rawSrc.match(/\/api\/tiles\/nlsc\/EMAP\/(\d+)\/(\d+)\/(\d+)/);
        if (match) {
          const [, z, y, x] = match;
          img.referrerPolicy = 'no-referrer';
          img.src = `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;
        }
      } else if (layerName === 'EMAP2') {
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
}: ParkingMapViewProps) {
  const mapContainerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const emapLayerRef = useRef<L.TileLayer | null>(null);
  const photoGroupRef = useRef<L.LayerGroup | null>(null);
  const originLayerRef = useRef<L.LayerGroup | null>(null);
  const spotsLayerRef = useRef<L.LayerGroup | null>(null);
  const stallsLayerRef = useRef<L.LayerGroup | null>(null);
  const routeLayerRef = useRef<L.LayerGroup | null>(null);

  const pendingOriginFitRef = useRef<number>(-1);
  const immediateOriginCenteredRef = useRef<number>(-1);
  const lastOriginNonceHandledRef = useRef<number>(-1);
  const lastRefreshedBoundsKeyRef = useRef<string>('');
  const stallsAbortRef = useRef<AbortController | null>(null);
  const routeAbortRef = useRef<AbortController | null>(null);
  const lastRouteKeyRef = useRef<string | null>(null);

  const [basemapMode, setBasemapMode] = useState<NlscBasemapMode>('EMAP');
  const [currentZoom, setCurrentZoom] = useState(15);
  const [stallsLoading, setStallsLoading] = useState(false);
  const [stallsLoadedOnce, setStallsLoadedOnce] = useState(false);
  const [viewportDirty, setViewportDirty] = useState(false);
  const [onStreetStalls, setOnStreetStalls] = useState<OnStreetStallItem[]>([]);
  const [activeStall, setActiveStall] = useState<OnStreetStallItem | null>(null);
  const [stallFareExpanded, setStallFareExpanded] = useState(false);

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
  const isPickingLocationRef = useRef(isPickingLocation);
  const lastSpotSelectNonceRef = useRef(0);

  useEffect(() => {
    onSelectSpotRef.current = onSelectSpot;
    onRouteComputedRef.current = onRouteComputed;
    onRouteErrorRef.current = onRouteError;
    onRouteLoadingRef.current = onRouteLoading;
    onPickLocationRef.current = onPickLocation;
    onMapCenterChangeRef.current = onMapCenterChange;
    onUserInteractRef.current = onUserInteract;
    isPickingLocationRef.current = isPickingLocation;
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
    const photoTile = createNlscLayer('PHOTO2', nlscAttribution);
    const labelOverlay = createNlscLayer('EMAP2');

    const photoGroup = L.layerGroup([photoTile, labelOverlay]);

    emapLayer.addTo(map);

    const originLayer = L.layerGroup().addTo(map);
    const stallsLayer = L.layerGroup().addTo(map);
    const spotsLayer = L.layerGroup().addTo(map);
    const routeLayer = L.layerGroup().addTo(map);

    mapRef.current = map;
    emapLayerRef.current = emapLayer;
    photoGroupRef.current = photoGroup;
    originLayerRef.current = originLayer;
    stallsLayerRef.current = stallsLayer;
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
      routeAbortRef.current?.abort();
      map.remove();
      mapRef.current = null;
      emapLayerRef.current = null;
      photoGroupRef.current = null;
      originLayerRef.current = null;
      stallsLayerRef.current = null;
      spotsLayerRef.current = null;
      routeLayerRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Switch NLSC basemap mode (EMAP <-> PHOTO2+EMAP2)
  useEffect(() => {
    const map = mapRef.current;
    const emap = emapLayerRef.current;
    const photo = photoGroupRef.current;
    if (!map || !emap || !photo) return;

    if (basemapMode === 'EMAP') {
      if (map.hasLayer(photo)) map.removeLayer(photo);
      if (!map.hasLayer(emap)) map.addLayer(emap);
    } else {
      if (map.hasLayer(emap)) map.removeLayer(emap);
      if (!map.hasLayer(photo)) map.addLayer(photo);
    }
  }, [basemapMode]);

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
  }, [selectedSpot, spotSelectNonce, isNavigating]);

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

  // Manual Refresh Handler (resolves GPS city first, then updates nearest spots + local road stalls)
  async function handleManualRefreshClick() {
    const map = mapRef.current;
    if (!map) return;

    const center = map.getCenter();
    const resolved = await onManualRefresh({ lat: center.lat, lng: center.lng });
    if (!resolved) {
      setOnStreetStalls([]);
      setActiveStall(null);
      return;
    }

    const queryCity = resolved.cityCode;
    const targetIsStatic = PURE_STATIC_CITY_SET.has(queryCity);
    if (isNavigating || targetIsStatic) {
      return;
    }

    const bounds = map.getBounds();
    const sw = bounds.getSouthWest();
    const ne = bounds.getNorthEast();
    // Cover at least a ~1.3 km neighborhood box around resolved center, clamped within API's 0.08 deg limit
    const minLat = Math.max(resolved.lat - 0.035, Math.min(sw.lat, resolved.lat - 0.006));
    const maxLat = Math.min(resolved.lat + 0.035, Math.max(ne.lat, resolved.lat + 0.006));
    const minLng = Math.max(resolved.lng - 0.035, Math.min(sw.lng, resolved.lng - 0.006));
    const maxLng = Math.min(resolved.lng + 0.035, Math.max(ne.lng, resolved.lng + 0.006));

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
          handleStallsLoaded(data.segments ?? [], data.stalls ?? [], false);
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          handleStallsLoaded([], [], false);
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
        if (directData) {
          handleStallsLoaded(directData.segments ?? [], directData.stalls ?? [], false);
          return;
        }
        runServerFetch(0);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        runServerFetch(0);
      });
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

  const showStreetDetail = !isNavigating && currentZoom >= STALL_ZOOM_THRESHOLD;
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
        setActiveStall(stall);
      });

      marker.addTo(stallsLayer);
    });
  }, [markerStalls, activeStall, highlightedSegment?.segmentId, highlightedSegment?.segmentName]);

  // Render Ranked Top-5 Parking Markers
  const visibleSpots = isNavigating && selectedSpot ? [selectedSpot] : spots;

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
              ${feeHtml}
            </div>
            <div class="w-2 h-2 rotate-45 -mt-1 border-r border-b ${pointerStyle}"></div>
          </div>
        `,
      });

      const marker = L.marker([spot.lat, spot.lng], {
        icon,
        title: `#${rank} ${spot.name} (${countText}${hourlyFee ? ` ${hourlyFee}` : ''})`,
        zIndexOffset: isSelected ? 400 : 200 - rank * 10,
      });

      marker.on('click', (e) => {
        if (isPickingLocationRef.current) {
          onPickLocationRef.current(e.latlng.lat, e.latlng.lng);
          return;
        }
        setActiveStall(null);
        onSelectSpotRef.current(spot);
      });

      marker.addTo(spotsLayer);
    });
  }, [visibleSpots, spots, selectedSpot]);

  function triggerZoomToStreetLevel() {
    mapRef.current?.setZoom(18, { animate: true });
  }

  function handleZoomIn() {
    mapRef.current?.zoomIn();
  }

  function handleZoomOut() {
    mapRef.current?.zoomOut();
  }

  const refreshBusy = isRefreshing || stallsLoading;
  const isStaticMode = dataMode === 'static';
  const quotaDepleted = !isStaticMode && refreshRemaining <= 0;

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
      {!isNavigating && !isPickingLocation && (
        <div className="absolute left-3 top-3 z-[1000] max-w-[calc(100%-6.5rem)]">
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

      {/* Top-Right NLSC Basemap Switcher */}
      {!isNavigating && (
        <button
          type="button"
          onClick={() => setBasemapMode((prev) => (prev === 'EMAP' ? 'PHOTO' : 'EMAP'))}
          title={basemapMode === 'EMAP' ? '切換 NLSC 正射航照圖' : '切換 NLSC 通用電子地圖'}
          aria-label="切換 NLSC 底圖圖層"
          className={`absolute right-3 z-[1000] min-h-[38px] px-2.5 rounded-xl bg-white/95 backdrop-blur-sm border border-slate-200 shadow-sm text-[11px] font-semibold text-slate-700 hover:text-[#1A73E8] inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
            isPickingLocation ? 'top-16' : 'top-3'
          }`}
        >
          <Layers className="w-3.5 h-3.5 text-[#1A73E8]" />
          <span>{basemapMode === 'EMAP' ? '航照' : '電子'}</span>
        </button>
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
                isStaticMode
                  ? '依目前地圖中心重新排序附近靜態停車場（不扣次數）'
                  : quotaDepleted
                    ? '重新整理次數已用完，點擊觀看廣告重置'
                    : `重新整理目前地圖資訊（剩餘 ${refreshRemaining}/${maxRefreshCount} 次）`
              }
              aria-label={
                isStaticMode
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
                  isStaticMode
                    ? 'bg-sky-600 text-white'
                    : quotaDepleted
                      ? 'bg-red-600 text-white'
                      : refreshRemaining <= 3
                        ? 'bg-amber-500 text-white'
                        : 'bg-[#1A73E8] text-white'
                }`}
              >
                {isStaticMode ? '∞' : refreshRemaining}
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
