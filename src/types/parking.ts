export type ParkingType = 'offstreet' | 'onstreet';
export type ParkingFilterType = 'all' | ParkingType;

export type ParkingDataSource =
  | 'itaipeiparking'
  | 'ntpc'
  | 'taoyuan'
  | 'hsinchupass'
  | 'hcpark'
  | 'miaoli'
  | 'taichung'
  | 'changhua'
  | 'yunlin'
  | 'tainan'
  | 'kaohsiung'
  | 'keelung'
  | 'chiayi'
  | 'nantou'
  | 'yilan'
  | 'taitung'
  | 'matsu'
  | 'nlsc'
  | 'static'
  | 'tdx';

export type ParkingDataMode = 'realtime' | 'static' | 'mixed';

export interface ParkingSpotFacilities {
  charging?: boolean;
  women?: boolean;
  disabled?: boolean;
  truck?: boolean;
  motorcycle?: boolean;
  heavyMotorcycle?: boolean;
  bus?: boolean;
}

export interface ParkingSpotItem {
  id: string;
  name: string;
  type: ParkingType;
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
  facilities?: ParkingSpotFacilities;
  availableFacilities?: ParkingSpotFacilities;
  unavailableFacilities?: ParkingSpotFacilities;
}

export interface CityOption {
  code: string;
  nameZh: string;
  center: { lat: number; lng: number };
}

export interface LandmarkPreset {
  id: string;
  label: string;
  cityCode: string;
  lat: number;
  lng: number;
  isCustom?: boolean;
}

export interface NearestParkingResponse {
  spots: ParkingSpotItem[];
  meta: {
    city: string;
    filter: ParkingFilterType;
    totalOffStreetWithData: number;
    totalOnStreetWithData: number;
    onStreetAvailableInCity: boolean;
    dataSource?: ParkingDataSource;
    dataMode?: ParkingDataMode;
    nlscSupplemented?: boolean;
    fetchedAt: string;
  };
}

export interface RouteStepInfo {
  index: number;
  instruction: string;
  maneuver: string;
  distanceMeters: number;
  distanceText: string;
  durationText: string;
  startLocation?: { lat: number; lng: number };
}

export interface ActiveRouteSummary {
  distanceMeters: number;
  distanceText: string;
  durationMillis: number;
  durationText: string;
  geometry?: Array<[number, number]>;
  steps: RouteStepInfo[];
}

export type StallStatus = 'available' | 'occupied' | 'unknown';

export interface OnStreetStallItem {
  id: string;
  stallCode?: string;
  segmentId: string;
  segmentName: string;
  lat: number;
  lng: number;
  polygon?: Array<{ lat: number; lng: number }>;
  status: StallStatus;
  statusLabel?: string;
  rawSpotStatus?: number | null;
  fareDescription: string;
  updatedAt?: string | null;
}

export interface OnStreetSegmentGeometryItem {
  id: string;
  name: string;
  paths: Array<Array<{ lat: number; lng: number }>>;
  availableSpaces: number | null;
  totalSpaces: number | null;
  fareDescription: string;
}

export interface OnStreetViewportResponse {
  segments: OnStreetSegmentGeometryItem[];
  stalls: OnStreetStallItem[];
  meta: {
    city: string;
    hasSpotCoordinates: boolean;
    dataSource?: ParkingDataSource;
    isStatic?: boolean;
    fetchedAt: string;
  };
}

export interface EvConnectorSummary {
  connectorType: string;
  label: string;
  ratedPowerKW: number | null;
  currentType: string | null;
  quantity?: number | null;
}

export interface EvChargingStationItem {
  id: string;
  name: string;
  brandName: string | null;
  address: string;
  lat: number;
  lng: number;
  distanceMeters: number;
  chargingAvailabilityId: string | null;
  connectors: EvConnectorSummary[];
  chargingRate?: string | null;
  parkingRate?: string | null;
  serviceTime?: string | null;
  floors?: string | null;
  totalSpaces?: number | null;
  availableSpaces?: number | null;
  availabilityUpdatedAt?: string | null;
  availabilitySource?: string | null;
}

export interface EvChargingStationsResponse {
  stations: EvChargingStationItem[];
  meta: {
    source: 'tdx-static' | 'tomtom';
    attribution: string;
    cached: boolean;
    fetchedAt: string;
    radiusMeters: number;
    realtimeEnriched?: boolean;
    realtimeSource?: string;
  };
}

