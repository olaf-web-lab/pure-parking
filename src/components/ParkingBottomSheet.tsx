import React, { useRef, useState } from 'react';
import {
  Accessibility,
  Baby,
  Bike,
  Bus,
  ChevronDown,
  ChevronUp,
  Clock,
  Motorbike,
  Navigation,
  PlayCircle,
  RefreshCw,
  Truck,
  Zap,
} from 'lucide-react';
import {
  formatDistance,
  formatUpdatedAt,
  simplifyFareDescription,
} from '../data/taiwanLocations';
import type {
  ParkingDataMode,
  ParkingDataSource,
  ParkingFilterType,
  ParkingSpotItem,
} from '../types/parking';

type SheetMode = 'collapsed' | 'half' | 'expanded';

const COLLAPSED_HEIGHT_PX = 58;
const HALF_RATIO = 0.47;
const EXPANDED_RATIO = 0.74;

interface ParkingBottomSheetProps {
  spots: ParkingSpotItem[];
  selectedSpot: ParkingSpotItem | null;
  filter: ParkingFilterType;
  onChangeFilter: (filter: ParkingFilterType) => void;
  onSelectSpot: (spot: ParkingSpotItem) => void;
  onStartNavigation: (spot: ParkingSpotItem) => void;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  onStreetAvailableInCity: boolean;
  cityNameZh: string;
  dataSource?: ParkingDataSource;
  dataMode?: ParkingDataMode;
  nlscSupplemented?: boolean;
  refreshRemaining: number;
  maxRefreshCount: number;
  onWatchAdReset: () => void;
}

export function ParkingBottomSheet({
  spots,
  selectedSpot,
  filter,
  onChangeFilter,
  onSelectSpot,
  onStartNavigation,
  loading,
  error,
  onRetry,
  onStreetAvailableInCity,
  cityNameZh,
  dataSource = 'tdx',
  dataMode = 'realtime',
  nlscSupplemented = false,
  refreshRemaining,
  maxRefreshCount,
  onWatchAdReset,
}: ParkingBottomSheetProps) {
  const [sheetMode, setSheetMode] = useState<SheetMode>('half');
  const [dragHeightPx, setDragHeightPx] = useState<number | null>(null);
  const [expandedFareIds, setExpandedFareIds] = useState<Record<string, boolean>>({});

  const sheetRef = useRef<HTMLElement | null>(null);
  const dragStateRef = useRef<{
    active: boolean;
    pointerId: number;
    startY: number;
    startHeight: number;
    parentHeight: number;
    moved: boolean;
  } | null>(null);
  const suppressNextClickRef = useRef(false);

  function getParentHeight(): number {
    return sheetRef.current?.parentElement?.clientHeight ?? 680;
  }

  function stepUp() {
    setSheetMode((prev) => (prev === 'collapsed' ? 'half' : 'expanded'));
  }

  function stepDown() {
    setSheetMode((prev) => (prev === 'expanded' ? 'half' : 'collapsed'));
  }

  function handleHandlePointerDown(e: React.PointerEvent<HTMLDivElement>) {
    // Ignore drag initiation when tapping the explicit step buttons
    if ((e.target as HTMLElement).closest('button')) {
      return;
    }
    const sheetEl = sheetRef.current;
    if (!sheetEl) return;

    const parentHeight = getParentHeight();
    const startHeight = sheetEl.getBoundingClientRect().height;

    dragStateRef.current = {
      active: true,
      pointerId: e.pointerId,
      startY: e.clientY,
      startHeight,
      parentHeight,
      moved: false,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  }

  function handleHandlePointerMove(e: React.PointerEvent<HTMLDivElement>) {
    const state = dragStateRef.current;
    if (!state || !state.active || state.pointerId !== e.pointerId) return;

    const deltaY = state.startY - e.clientY;
    if (Math.abs(deltaY) > 5) {
      state.moved = true;
    }
    if (!state.moved) return;

    const minH = COLLAPSED_HEIGHT_PX;
    const maxH = Math.max(240, Math.round(state.parentHeight * 0.82));
    const nextHeight = Math.min(maxH, Math.max(minH, state.startHeight + deltaY));
    setDragHeightPx(nextHeight);
  }

  function finishPointerDrag(e: React.PointerEvent<HTMLDivElement>) {
    const state = dragStateRef.current;
    if (!state || !state.active || state.pointerId !== e.pointerId) return;

    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }

    const wasMoved = state.moved;
    const deltaY = state.startY - e.clientY;
    const finalHeight = dragHeightPx ?? state.startHeight;
    const parentHeight = state.parentHeight;
    dragStateRef.current = null;
    setDragHeightPx(null);

    if (!wasMoved) {
      return;
    }

    suppressNextClickRef.current = true;
    window.setTimeout(() => {
      suppressNextClickRef.current = false;
    }, 80);

    const halfPx = parentHeight * HALF_RATIO;
    const expandedPx = parentHeight * EXPANDED_RATIO;
    const collapseThreshold = (COLLAPSED_HEIGHT_PX + halfPx) * 0.48;
    const expandThreshold = (halfPx + expandedPx) * 0.52;

    if (finalHeight < collapseThreshold || (deltaY < -70 && finalHeight < halfPx * 0.9)) {
      setSheetMode('collapsed');
    } else if (finalHeight > expandThreshold || (deltaY > 70 && finalHeight > halfPx * 1.05)) {
      setSheetMode('expanded');
    } else {
      setSheetMode('half');
    }
  }

  function handleHeaderClick() {
    if (suppressNextClickRef.current) return;
    setSheetMode((prev) => {
      if (prev === 'collapsed') return 'half';
      if (prev === 'half') return 'expanded';
      return 'half';
    });
  }

  const computedHeight =
    dragHeightPx !== null
      ? `${Math.round(dragHeightPx)}px`
      : sheetMode === 'collapsed'
        ? `${COLLAPSED_HEIGHT_PX}px`
        : sheetMode === 'expanded'
          ? `${Math.round(EXPANDED_RATIO * 100)}%`
          : `${Math.round(HALF_RATIO * 100)}%`;

  const isCollapsed = dragHeightPx !== null ? dragHeightPx <= COLLAPSED_HEIGHT_PX + 24 : sheetMode === 'collapsed';

  return (
    <section
      ref={sheetRef}
      aria-label="最近五個可用停車位清單"
      style={{ height: computedHeight }}
      className={`shrink-0 bg-white border-t border-slate-200 rounded-t-3xl shadow-[0_-8px_28px_rgba(15,23,42,0.08)] flex flex-col z-20 overflow-hidden ${
        dragHeightPx === null ? 'transition-[height] duration-200 ease-out' : ''
      }`}
    >
      {/* Drag / Resize Header */}
      <div
        onPointerDown={handleHandlePointerDown}
        onPointerMove={handleHandlePointerMove}
        onPointerUp={finishPointerDrag}
        onPointerCancel={finishPointerDrag}
        onClick={handleHeaderClick}
        className="w-full pt-2 pb-2 px-4 flex flex-col items-center justify-center gap-1 cursor-grab active:cursor-grabbing hover:bg-slate-50/70 rounded-t-3xl shrink-0 touch-none select-none"
      >
        <span className="w-10 h-1 rounded-full bg-slate-300" />
        <div className="w-full flex items-center justify-between gap-2">
          <div className="flex items-baseline gap-2 min-w-0">
            <h2 className="text-sm font-bold text-slate-900 shrink-0">
              最近 5 個空位
            </h2>
            <span className="text-xs text-slate-500 truncate">
              {isCollapsed
                ? `${cityNameZh} · ${loading ? '查詢中…' : `共 ${spots.length} 筆 · 點擊或上拉展開`}`
                : `${cityNameZh} · ${loading ? '查詢中…' : `共 ${spots.length} 筆`}`}
            </span>
          </div>

          <div className="flex items-center gap-0.5 shrink-0">
            {sheetMode !== 'expanded' && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  stepUp();
                }}
                aria-label="展開停車位清單"
                title="展開清單"
                className="w-8 h-8 rounded-lg text-slate-500 hover:text-[#1A73E8] hover:bg-slate-100 inline-flex items-center justify-center cursor-pointer"
              >
                <ChevronUp className="w-4 h-4" />
              </button>
            )}
            {sheetMode !== 'collapsed' && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  stepDown();
                }}
                aria-label="縮小或收合停車位清單"
                title={sheetMode === 'expanded' ? '縮小為半高' : '收合清單以檢視地圖'}
                className="w-8 h-8 rounded-lg text-slate-500 hover:text-[#1A73E8] hover:bg-slate-100 inline-flex items-center justify-center cursor-pointer"
              >
                <ChevronDown className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>
      </div>

      {!isCollapsed && (
        <>
          {/* Filter Segmented Control */}
          <div className="px-4 pb-2.5 shrink-0">
            <div
              role="tablist"
              aria-label="車位類型篩選"
              className="grid grid-cols-3 gap-1 p-1 bg-slate-100 rounded-xl"
            >
              {(
                [
                  { id: 'all', label: '全部車位' },
                  { id: 'offstreet', label: '路外停車場' },
                  { id: 'onstreet', label: '路邊停車格' },
                ] as const
              ).map((tab) => {
                const active = filter === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => onChangeFilter(tab.id)}
                    className={`min-h-[40px] px-2 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap truncate cursor-pointer ${
                      active
                        ? 'bg-white text-[#1A73E8] shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Refresh Quota & Rewarded Reset Strip */}
          {dataMode !== 'static' && (
            <div className="px-4 pb-2 shrink-0 flex items-center justify-between gap-2">
              <div className="text-[11px] text-slate-600 flex items-center gap-1.5">
                <span>重新整理額度：</span>
                <span
                  className={`font-mono tabular-nums font-bold ${
                    refreshRemaining === 0
                      ? 'text-red-600'
                      : refreshRemaining <= 3
                        ? 'text-amber-600'
                        : 'text-[#0F9D58]'
                  }`}
                >
                  {refreshRemaining}/{maxRefreshCount} 次
                </span>
              </div>

              <button
                type="button"
                onClick={onWatchAdReset}
                className={`min-h-[30px] px-2.5 rounded-lg text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer transition-colors ${
                  refreshRemaining === 0
                    ? 'bg-amber-500 hover:bg-amber-600 text-white shadow-xs'
                    : 'bg-blue-50 hover:bg-blue-100 text-[#1A73E8] border border-blue-200/80'
                }`}
              >
                <PlayCircle className="w-3.5 h-3.5 shrink-0" />
                <span>看廣告重置</span>
              </button>
            </div>
          )}

          {/* Scrollable List Content */}
          <div className="flex-1 min-h-0 overflow-y-auto px-4 pb-3 space-y-2">
            {loading ? (
              <div className="space-y-2.5 py-1">
                {[1, 2, 3].map((idx) => (
                  <div
                    key={idx}
                    className="p-3.5 rounded-2xl border border-slate-100 bg-slate-50 animate-pulse space-y-2"
                  >
                    <div className="h-4 w-2/3 bg-slate-200 rounded" />
                    <div className="h-3 w-1/2 bg-slate-200 rounded" />
                  </div>
                ))}
              </div>
            ) : error ? (
              <div className="py-5 px-4 rounded-2xl bg-red-50/70 border border-red-200 text-center space-y-2.5">
                <p className="text-xs font-semibold text-red-700">{error}</p>
                <div className="flex items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={dataMode === 'static' || refreshRemaining > 0 ? onRetry : onWatchAdReset}
                    className="min-h-[40px] px-3.5 rounded-xl bg-white border border-red-200 text-red-700 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer hover:bg-red-50"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>
                      {dataMode === 'static' || refreshRemaining > 0 ? '重新查詢' : '看廣告重置次數'}
                    </span>
                  </button>
                </div>
              </div>
            ) : spots.length === 0 ? (
              <div className="py-6 px-4 rounded-2xl bg-slate-50 border border-slate-200 text-center space-y-2.5">
                <p className="text-sm font-semibold text-slate-800">
                  {filter === 'onstreet' && !onStreetAvailableInCity
                    ? `${cityNameZh}目前未提供即時路邊格位資料`
                    : '附近暫無符合條件的空餘停車位'}
                </p>
                <p className="text-xs text-slate-500 leading-relaxed">
                  {filter === 'onstreet' && !onStreetAvailableInCity
                    ? '部分縣市僅開放路外停車場即時剩餘車位，建議切換至「全部車位」或「路外停車場」。'
                    : '請嘗試切換其他縣市、熱門地標，或重新整理最新車位動態。'}
                </p>
                {filter !== 'all' && (
                  <button
                    type="button"
                    onClick={() => onChangeFilter('all')}
                    className="min-h-[40px] px-4 rounded-xl bg-[#1A73E8] text-white text-xs font-semibold cursor-pointer hover:bg-blue-700"
                  >
                    切換為全部車位
                  </button>
                )}
              </div>
            ) : (
              spots.map((spot, idx) => {
                const isSelected = selectedSpot?.id === spot.id;
                const isLow = spot.availableSpaces <= 5;
                const rankLabel = String(idx + 1).padStart(2, '0');
                const formattedUpdatedAt = formatUpdatedAt(spot.updatedAt);
                const simplifiedFare = simplifyFareDescription(spot.fareDescription);
                const hasMoreFareDetail = simplifiedFare !== spot.fareDescription.trim();
                const isFareExpanded = Boolean(expandedFareIds[spot.id]);

                return (
                  <div
                    key={spot.id}
                    onClick={() => onSelectSpot(spot)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onSelectSpot(spot);
                      }
                    }}
                    className={`w-full text-left p-3.5 rounded-2xl border transition-colors cursor-pointer ${
                      isSelected
                        ? 'bg-blue-50/70 border-[#1A73E8]'
                        : 'bg-white border-slate-200 hover:bg-slate-50'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2.5">
                      <div className="flex-1 flex items-start gap-2.5 min-w-0">
                        <span
                          className={`font-mono tabular-nums text-xs font-bold mt-0.5 shrink-0 ${
                            isSelected ? 'text-[#1A73E8]' : 'text-slate-400'
                          }`}
                        >
                          {rankLabel}
                        </span>

                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <h3 className="text-sm font-bold text-slate-900 truncate">
                              {spot.name}
                            </h3>
                            {(spot.facilities?.charging ||
                              spot.facilities?.women ||
                              spot.facilities?.disabled ||
                              spot.facilities?.truck ||
                              spot.facilities?.motorcycle ||
                              spot.facilities?.heavyMotorcycle ||
                              spot.facilities?.bus) && (
                              <span className="inline-flex items-center gap-1 shrink-0">
                                {(
                                  [
                                    {
                                      key: 'charging',
                                      label: '充電車位',
                                      activeClass:
                                        'bg-emerald-50 text-emerald-600 border-emerald-200/80',
                                      Icon: Zap,
                                    },
                                    {
                                      key: 'women',
                                      label: '婦女車位',
                                      activeClass: 'bg-pink-50 text-pink-600 border-pink-200/80',
                                      Icon: Baby,
                                    },
                                    {
                                      key: 'disabled',
                                      label: '殘障車位',
                                      activeClass: 'bg-sky-50 text-sky-700 border-sky-200/80',
                                      Icon: Accessibility,
                                    },
                                    {
                                      key: 'truck',
                                      label: '貨車車位',
                                      activeClass: 'bg-amber-50 text-amber-700 border-amber-200/80',
                                      Icon: Truck,
                                    },
                                    {
                                      key: 'motorcycle',
                                      label: '機車車位',
                                      activeClass: 'bg-teal-50 text-teal-700 border-teal-200/80',
                                      Icon: Bike,
                                    },
                                    {
                                      key: 'heavyMotorcycle',
                                      label: '重型機車車位',
                                      activeClass:
                                        'bg-violet-50 text-violet-700 border-violet-200/80',
                                      Icon: Motorbike,
                                    },
                                    {
                                      key: 'bus',
                                      label: '大型車/大客車位',
                                      activeClass:
                                        'bg-indigo-50 text-indigo-700 border-indigo-200/80',
                                      Icon: Bus,
                                    },
                                  ] as const
                                ).map(({ key, label, activeClass, Icon }) => {
                                  const hasBay = Boolean(
                                    spot.facilities?.[key] ||
                                      spot.availableFacilities?.[key] ||
                                      spot.unavailableFacilities?.[key]
                                  );
                                  if (!hasBay) return null;
                                  const isAvailable = Boolean(spot.availableFacilities?.[key]);
                                  const isUnavailable =
                                    Boolean(spot.unavailableFacilities?.[key]) && !isAvailable;
                                  const statusDesc = isAvailable
                                    ? `尚有${label}`
                                    : isUnavailable
                                      ? `${label}已滿`
                                      : `有${label}`;
                                  return (
                                    <span
                                      key={key}
                                      title={statusDesc}
                                      aria-label={statusDesc}
                                      className={`relative inline-flex items-center justify-center w-5 h-5 rounded-md border ${
                                        isUnavailable
                                          ? 'bg-slate-100 text-slate-400 border-slate-200/90'
                                          : activeClass
                                      }`}
                                    >
                                      <Icon className="w-3 h-3" />
                                      {isUnavailable && (
                                        <svg
                                          viewBox="0 0 16 16"
                                          fill="none"
                                          className="w-4 h-4 absolute inset-0 m-auto pointer-events-none"
                                          aria-hidden="true"
                                        >
                                          <line
                                            x1="2.2"
                                            y1="13.8"
                                            x2="13.8"
                                            y2="2.2"
                                            stroke="#ffffff"
                                            strokeWidth="3"
                                            strokeLinecap="round"
                                            opacity="0.88"
                                          />
                                          <line
                                            x1="2.2"
                                            y1="13.8"
                                            x2="13.8"
                                            y2="2.2"
                                            stroke="#EF4444"
                                            strokeWidth="1.8"
                                            strokeLinecap="round"
                                          />
                                        </svg>
                                      )}
                                    </span>
                                  );
                                })}
                              </span>
                            )}
                          </div>

                          {/* Clean unboxed metadata with typographic separators */}
                          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-slate-600 mt-1">
                            <span className="font-mono tabular-nums font-semibold text-slate-800">
                              {formatDistance(spot.distanceMeters)}
                            </span>
                            <span aria-hidden="true">·</span>
                            <span>
                              {spot.type === 'offstreet' ? '路外停車場' : '路邊停車格'}
                            </span>
                            <span aria-hidden="true">·</span>
                            {spot.isStatic ? (
                              <span className="font-mono tabular-nums font-semibold text-sky-700">
                                {spot.totalSpaces
                                  ? `總車位 ${spot.totalSpaces} 格 (靜態·現場為主)`
                                  : '靜態位置 (依現場空位為主)'}
                              </span>
                            ) : (
                              <span
                                className={`font-mono tabular-nums font-semibold ${
                                  isLow ? 'text-amber-700' : 'text-[#0F9D58]'
                                }`}
                              >
                                剩 {spot.availableSpaces}
                                {spot.totalSpaces ? `/${spot.totalSpaces}` : ''} 格
                                {isLow ? ' (緊張)' : ' (充足)'}
                              </span>
                            )}
                            {spot.chargingAvailableSpaces !== null &&
                              spot.chargingAvailableSpaces !== undefined && (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span
                                    className={`inline-flex items-center gap-0.5 font-mono tabular-nums font-semibold ${
                                      spot.chargingAvailableSpaces > 0
                                        ? 'text-emerald-700'
                                        : 'text-rose-600'
                                    }`}
                                  >
                                    <Zap className="w-3 h-3 shrink-0" />
                                    {spot.chargingAvailableSpaces > 0
                                      ? `充電剩 ${spot.chargingAvailableSpaces}${
                                          spot.chargingTotalSpaces
                                            ? `/${spot.chargingTotalSpaces}`
                                            : ''
                                        } 格`
                                      : `充電已滿${
                                          spot.chargingTotalSpaces
                                            ? ` (0/${spot.chargingTotalSpaces})`
                                            : ''
                                        }`}
                                  </span>
                                </>
                              )}
                          </div>

                          <div className="mt-1 text-[11px] text-slate-500 leading-snug break-words">
                            <span>{isFareExpanded ? spot.fareDescription : simplifiedFare}</span>
                            {hasMoreFareDetail && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setExpandedFareIds((prev) => ({
                                    ...prev,
                                    [spot.id]: !prev[spot.id],
                                  }));
                                }}
                                className="ml-1.5 inline text-[10px] font-semibold text-[#1A73E8] hover:underline cursor-pointer"
                              >
                                {isFareExpanded ? '收合' : '詳細'}
                              </button>
                            )}
                          </div>

                          {!spot.isStatic && (
                            <div className="flex items-center gap-1 text-[10px] text-slate-400 mt-1">
                              <Clock className="w-3 h-3 shrink-0" />
                              <span>動態最後更新：</span>
                              <span className="font-mono tabular-nums text-slate-500">
                                {formattedUpdatedAt ?? '暫無更新時間'}
                              </span>
                            </div>
                          )}
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelectSpot(spot);
                          onStartNavigation(spot);
                        }}
                        aria-label={`導航至 ${spot.name}`}
                        className={`min-h-[44px] px-3 rounded-xl text-xs font-semibold inline-flex items-center gap-1 shrink-0 cursor-pointer transition-colors ${
                          isSelected
                            ? 'bg-[#1A73E8] text-white hover:bg-blue-700'
                            : 'bg-slate-100 text-slate-800 hover:bg-blue-50 hover:text-[#1A73E8]'
                        }`}
                      >
                        <Navigation className="w-3.5 h-3.5" />
                        <span>導航</span>
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* Sticky Thumb-Zone Primary CTA when a spot is selected */}
          {selectedSpot && spots.length > 0 && (
            <div className="shrink-0 px-4 py-2.5 border-t border-slate-100 bg-white">
              <button
                type="button"
                onClick={() => onStartNavigation(selectedSpot)}
                className="w-full h-12 rounded-2xl bg-[#1A73E8] hover:bg-blue-700 active:scale-[0.99] text-white text-sm font-semibold flex items-center justify-center gap-2 shadow-sm cursor-pointer transition-all"
              >
                <Navigation className="w-4 h-4" />
                <span className="truncate max-w-[80%]">
                  開始導航至「{selectedSpot.name}」
                </span>
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
