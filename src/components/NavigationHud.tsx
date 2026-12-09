import React, { useState } from 'react';
import {
  ArrowUp,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  CornerUpLeft,
  CornerUpRight,
  ExternalLink,
  Flag,
  RotateCcw,
  X,
} from 'lucide-react';
import { formatUpdatedAt } from '../data/taiwanLocations';
import type { ActiveRouteSummary, ParkingSpotItem } from '../types/parking';

interface NavigationHudProps {
  targetSpot: ParkingSpotItem;
  origin: { lat: number; lng: number };
  routeSummary: ActiveRouteSummary | null;
  routeLoading: boolean;
  routeError: string | null;
  activeStepIndex: number;
  onChangeStepIndex: (nextIndex: number) => void;
  onExitNavigation: () => void;
}

function ManeuverIcon({ maneuver }: { maneuver: string }) {
  const upper = maneuver.toUpperCase();
  if (upper.includes('UTURN')) {
    return <RotateCcw className="w-7 h-7 text-white shrink-0" />;
  }
  if (upper.includes('LEFT')) {
    return <CornerUpLeft className="w-7 h-7 text-white shrink-0" />;
  }
  if (upper.includes('RIGHT')) {
    return <CornerUpRight className="w-7 h-7 text-white shrink-0" />;
  }
  if (upper.includes('DESTINATION') || upper.includes('ARRIVE')) {
    return <Flag className="w-7 h-7 text-white shrink-0" />;
  }
  return <ArrowUp className="w-7 h-7 text-white shrink-0" />;
}

export function NavigationBanner({
  routeSummary,
  routeLoading,
  routeError,
  activeStepIndex,
  onChangeStepIndex,
}: Pick<
  NavigationHudProps,
  'routeSummary' | 'routeLoading' | 'routeError' | 'activeStepIndex' | 'onChangeStepIndex'
>) {
  const steps = routeSummary?.steps ?? [];
  const currentStep = steps[activeStepIndex] ?? steps[0];

  return (
    <div className="bg-[#0F9D58] text-white px-4 pt-2 pb-3.5 shadow-md z-30">
      {routeLoading ? (
        <div className="flex items-center gap-3 py-1">
          <div className="w-7 h-7 rounded-full border-2 border-white/40 border-t-white animate-spin shrink-0" />
          <div className="min-w-0">
            <p className="text-sm font-semibold">正在計算最佳行車路線…</p>
            <p className="text-xs text-emerald-100">規劃行車導航與轉向指引中</p>
          </div>
        </div>
      ) : routeError ? (
        <div className="py-1">
          <p className="text-sm font-semibold">{routeError}</p>
        </div>
      ) : currentStep ? (
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-start gap-3 min-w-0">
            <div className="w-11 h-11 rounded-2xl bg-white/15 flex items-center justify-center shrink-0">
              <ManeuverIcon maneuver={currentStep.maneuver} />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 text-xs text-emerald-100 font-mono tabular-nums">
                <span>{currentStep.distanceText}</span>
                <span aria-hidden="true">·</span>
                <span>
                  步驟 {activeStepIndex + 1}/{steps.length}
                </span>
              </div>
              <p className="text-sm font-semibold leading-snug mt-0.5 line-clamp-2">
                {currentStep.instruction}
              </p>
            </div>
          </div>

          {steps.length > 1 && (
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() => onChangeStepIndex(Math.max(0, activeStepIndex - 1))}
                disabled={activeStepIndex === 0}
                aria-label="上一個轉向步驟"
                className="min-h-[44px] min-w-[40px] rounded-xl bg-white/15 hover:bg-white/25 disabled:opacity-35 flex items-center justify-center cursor-pointer transition-colors"
              >
                <ChevronLeft className="w-5 h-5" />
              </button>
              <button
                type="button"
                onClick={() =>
                  onChangeStepIndex(Math.min(steps.length - 1, activeStepIndex + 1))
                }
                disabled={activeStepIndex >= steps.length - 1}
                aria-label="下一個轉向步驟"
                className="min-h-[44px] min-w-[40px] rounded-xl bg-white/15 hover:bg-white/25 disabled:opacity-35 flex items-center justify-center cursor-pointer transition-colors"
              >
                <ChevronRight className="w-5 h-5" />
              </button>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

export function NavigationBottomDock({
  targetSpot,
  origin,
  routeSummary,
  activeStepIndex,
  onChangeStepIndex,
  onExitNavigation,
}: Omit<NavigationHudProps, 'routeLoading' | 'routeError'>) {
  const [stepsExpanded, setStepsExpanded] = useState(false);
  const externalMapsUrl = `https://www.google.com/maps/dir/?api=1&origin=${origin.lat},${origin.lng}&destination=${targetSpot.lat},${targetSpot.lng}&travelmode=driving`;

  return (
    <div className="bg-white border-t border-slate-200 shadow-[0_-6px_24px_rgba(15,23,42,0.08)] z-30 flex flex-col">
      {stepsExpanded && routeSummary && routeSummary.steps.length > 0 && (
        <div className="max-h-52 overflow-y-auto border-b border-slate-100 px-4 py-2 bg-slate-50/70">
          {routeSummary.steps.map((step) => {
            const isCurrent = step.index === activeStepIndex;
            return (
              <button
                key={step.index}
                type="button"
                onClick={() => onChangeStepIndex(step.index)}
                className={`w-full text-left flex items-center justify-between gap-3 py-2.5 px-2.5 rounded-xl min-h-[44px] transition-colors cursor-pointer ${
                  isCurrent ? 'bg-blue-50 text-[#1A73E8]' : 'hover:bg-white text-slate-700'
                }`}
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <span className="font-mono tabular-nums text-xs font-semibold w-5 text-slate-400 shrink-0">
                    {String(step.index + 1).padStart(2, '0')}
                  </span>
                  <span className="text-xs font-medium truncate">{step.instruction}</span>
                </div>
                <span className="font-mono tabular-nums text-xs text-slate-500 shrink-0">
                  {step.distanceText}
                </span>
              </button>
            );
          })}
        </div>
      )}

      <div className="p-4 flex flex-col gap-3">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-baseline gap-2">
              <span className="text-xl font-bold text-[#0F9D58] font-mono tabular-nums">
                {routeSummary?.durationText ?? '計算中'}
              </span>
              {routeSummary && (
                <span className="text-xs text-slate-500 font-mono tabular-nums">
                  · {routeSummary.distanceText}
                </span>
              )}
            </div>
            <p className="text-sm font-semibold text-slate-900 truncate mt-0.5">
              {targetSpot.name}
            </p>
            <p className="text-xs text-slate-500 truncate">
              {targetSpot.type === 'offstreet' ? '路外停車場' : '路邊停車格'} · 剩{' '}
              <span className="font-mono tabular-nums font-semibold text-slate-700">
                {targetSpot.availableSpaces}
              </span>{' '}
              格
              {formatUpdatedAt(targetSpot.updatedAt) && (
                <span className="text-slate-400 font-mono tabular-nums">
                  {' '}
                  · 更新 {formatUpdatedAt(targetSpot.updatedAt)}
                </span>
              )}
            </p>
          </div>

          <button
            type="button"
            onClick={onExitNavigation}
            aria-label="結束導航"
            className="min-h-[44px] px-4 rounded-2xl bg-red-50 text-red-700 hover:bg-red-100 text-xs font-semibold inline-flex items-center gap-1.5 shrink-0 cursor-pointer transition-colors"
          >
            <X className="w-4 h-4" />
            <span>結束導航</span>
          </button>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setStepsExpanded((prev) => !prev)}
            disabled={!routeSummary || routeSummary.steps.length === 0}
            className="flex-1 min-h-[44px] px-3 rounded-xl bg-slate-100 hover:bg-slate-200/80 text-slate-800 text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50 transition-colors"
          >
            {stepsExpanded ? (
              <>
                <ChevronDown className="w-4 h-4" />
                <span>收合路線步驟</span>
              </>
            ) : (
              <>
                <ChevronUp className="w-4 h-4" />
                <span>完整步驟清單 ({routeSummary?.steps.length ?? 0})</span>
              </>
            )}
          </button>

          <a
            href={externalMapsUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="min-h-[44px] px-3.5 rounded-xl border border-slate-200 text-slate-700 hover:bg-slate-50 text-xs font-semibold inline-flex items-center justify-center gap-1.5 shrink-0 transition-colors"
          >
            <span>Google 地圖</span>
            <ExternalLink className="w-3.5 h-3.5" />
          </a>
        </div>
      </div>
    </div>
  );
}
