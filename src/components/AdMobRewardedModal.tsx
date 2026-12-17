import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  Award,
  CheckCircle2,
  Loader2,
  PlayCircle,
  RefreshCw,
  Sparkles,
  X,
} from 'lucide-react';
import { showNativeRewardedAd } from '../lib/admob';
import { isCapacitorNative } from '../lib/api';

const AD_DURATION_SECONDS = 5;

export type RewardedAdPurpose = 'parking-quota';

interface AdMobRewardedModalProps {
  isOpen: boolean;
  purpose?: RewardedAdPurpose;
  onClose: () => void;
  onRewardEarned: () => void;
  onAdError?: (errorMessage: string) => void;
}

type NativeAdState = 'loading' | 'cancelled';

const PURPOSE_COPY: Record<
  RewardedAdPurpose,
  {
    nativeLoadingDesc: string;
    nativeCancelledDesc: string;
    webCompletedTitle: string;
    webCompletedDesc: string;
    webPlayingDesc: string;
    earlyExitConfirm: string;
    claimButtonLabel: string;
  }
> = {
  'parking-quota': {
    nativeLoadingDesc: '完整觀看廣告後，將自動重置 10 次即時車位重新整理額度。',
    nativeCancelledDesc: '需要完整觀看獎勵式廣告，才能重置 10 次重新整理次數。',
    webCompletedTitle: '廣告觀看完成！已解鎖重置獎勵',
    webCompletedDesc: '感謝觀看！點擊下方按鈕即可立即重置 10 次地圖重新整理額度。',
    webPlayingDesc: '完整觀看 5 秒後即可免費重置 10 次即時車位重新整理次數。',
    earlyExitConfirm: '提前關閉廣告將不會重置重新整理次數，確定要放棄獎勵嗎？',
    claimButtonLabel: '領取獎勵並重置為 10 次',
  },
};

export function AdMobRewardedModal({
  isOpen,
  purpose = 'parking-quota',
  onClose,
  onRewardEarned,
  onAdError,
}: AdMobRewardedModalProps) {
  const isNative = isCapacitorNative();
  const copy = PURPOSE_COPY[purpose];

  const [secondsLeft, setSecondsLeft] = useState(AD_DURATION_SECONDS);
  const [confirmEarlyExit, setConfirmEarlyExit] = useState(false);

  const [nativeState, setNativeState] = useState<NativeAdState>('loading');
  const [nativeAttempt, setNativeAttempt] = useState(0);

  const triggerNativeAd = useCallback(async (isDisposed: () => boolean) => {
    setNativeState('loading');
    try {
      const outcome = await showNativeRewardedAd();
      if (isDisposed()) return;
      if (outcome.rewarded) {
        onRewardEarned();
        onClose();
        return;
      }
      setNativeState('cancelled');
    } catch (err) {
      if (isDisposed()) return;
      const message =
        err instanceof Error && err.message
          ? err.message
          : '廣告載入或播放失敗（未知錯誤）';
      if (onAdError) {
        onAdError(message);
        return;
      }
      onRewardEarned();
      onClose();
    }
  }, [onAdError, onClose, onRewardEarned]);

  useEffect(() => {
    if (!isOpen || !isNative) return;
    let disposed = false;
    void triggerNativeAd(() => disposed);
    return () => {
      disposed = true;
    };
  }, [isOpen, isNative, nativeAttempt, triggerNativeAd]);

  useEffect(() => {
    if (!isOpen || isNative) return;
    setSecondsLeft(AD_DURATION_SECONDS);
    setConfirmEarlyExit(false);

    const timer = window.setInterval(() => {
      setSecondsLeft((prev) => {
        if (prev <= 1) {
          window.clearInterval(timer);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => window.clearInterval(timer);
  }, [isOpen, isNative]);

  if (!isOpen) return null;

  if (isNative) {
    return (
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="admob-reward-title"
        className="absolute inset-0 z-[1300] bg-slate-950/80 backdrop-blur-xs flex items-center justify-center p-4"
      >
        <div className="w-full max-w-sm bg-slate-900 text-white rounded-3xl border border-slate-700 shadow-2xl overflow-hidden flex flex-col">
          <div className="px-4 py-3 bg-slate-800/80 border-b border-slate-700 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span className="px-1.5 py-0.5 rounded bg-amber-400 text-slate-950 text-[10px] font-bold shrink-0">
                AD
              </span>
              <span id="admob-reward-title" className="text-xs font-semibold text-slate-200 truncate">
                獎勵式廣告
              </span>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="關閉廣告視窗"
              className="w-8 h-8 rounded-xl bg-slate-700/80 hover:bg-slate-600 text-slate-200 inline-flex items-center justify-center cursor-pointer shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="p-5 space-y-4 text-center">
            {nativeState === 'loading' ? (
              <div className="py-4 space-y-3">
                <Loader2 className="w-9 h-9 mx-auto text-[#1A73E8] animate-spin" />
                <div className="space-y-1">
                  <p className="text-sm font-bold text-white">正在載入獎勵式廣告…</p>
                  <p className="text-xs text-slate-300">
                    {copy.nativeLoadingDesc}
                  </p>
                </div>
              </div>
            ) : (
              <div className="space-y-4">
                <div className="w-12 h-12 mx-auto rounded-2xl bg-amber-500/15 border border-amber-400/30 flex items-center justify-center">
                  <AlertCircle className="w-6 h-6 text-amber-300" />
                </div>
                <div className="space-y-1">
                  <p className="text-sm font-bold text-white">尚未完成觀看廣告</p>
                  <p className="text-xs text-slate-300 leading-relaxed">
                    {copy.nativeCancelledDesc}
                  </p>
                </div>

                <div className="flex items-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={onClose}
                    className="flex-1 h-10 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold cursor-pointer transition-colors"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    onClick={() => setNativeAttempt((n) => n + 1)}
                    className="flex-[2] h-10 px-4 rounded-xl bg-[#0F9D58] hover:bg-emerald-600 text-white text-xs font-bold inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>重新觀看廣告</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  const isCompleted = secondsLeft === 0;
  const progressPct = Math.round(
    ((AD_DURATION_SECONDS - secondsLeft) / AD_DURATION_SECONDS) * 100
  );

  function handleAttemptClose() {
    if (isCompleted) {
      onRewardEarned();
      onClose();
      return;
    }
    setConfirmEarlyExit(true);
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="admob-reward-title"
      className="absolute inset-0 z-[1300] bg-slate-950/80 backdrop-blur-xs flex items-center justify-center p-4"
    >
      <div className="w-full max-w-sm bg-slate-900 text-white rounded-3xl border border-slate-700 shadow-2xl overflow-hidden flex flex-col">
        {/* Top Ad Bar */}
        <div className="px-4 py-3 bg-slate-800/80 border-b border-slate-700 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className="px-1.5 py-0.5 rounded bg-amber-400 text-slate-950 text-[10px] font-bold shrink-0">
              AD
            </span>
            <span id="admob-reward-title" className="text-xs font-semibold text-slate-200 truncate">
              獎勵式廣告（網頁預覽）
            </span>
          </div>

          <button
            type="button"
            onClick={handleAttemptClose}
            aria-label={isCompleted ? '領取獎勵並關閉廣告' : '關閉廣告'}
            className="min-h-[34px] px-2.5 rounded-xl bg-slate-700/80 hover:bg-slate-600 text-xs font-semibold text-slate-200 inline-flex items-center gap-1 cursor-pointer shrink-0"
          >
            {isCompleted ? (
              <>
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                <span>領取</span>
              </>
            ) : (
              <>
                <span className="font-mono tabular-nums">{secondsLeft}s</span>
                <X className="w-3.5 h-3.5" />
              </>
            )}
          </button>
        </div>

        {/* Simulated Ad Content Stage (Web / PWA preview fallback) */}
        <div className="p-5 space-y-4">
          <div className="rounded-2xl bg-gradient-to-br from-blue-600 via-indigo-600 to-emerald-600 p-5 text-center space-y-2.5 shadow-inner">
            <div className="w-12 h-12 mx-auto rounded-2xl bg-white/15 flex items-center justify-center">
              {isCompleted ? (
                <Award className="w-7 h-7 text-amber-300" />
              ) : (
                <PlayCircle className="w-7 h-7 text-white animate-pulse" />
              )}
            </div>
            <p className="text-sm font-bold text-white">
              {isCompleted
                ? copy.webCompletedTitle
                : '獎勵式廣告播放中…'}
            </p>
            <p className="text-xs text-blue-100 leading-relaxed">
              {isCompleted
                ? copy.webCompletedDesc
                : copy.webPlayingDesc}
            </p>
          </div>

          {/* Progress Bar */}
          <div className="space-y-1.5">
            <div className="h-2 w-full rounded-full bg-slate-800 overflow-hidden">
              <div
                className="h-full bg-emerald-400 transition-all duration-500 ease-linear"
                style={{ width: `${progressPct}%` }}
              />
            </div>
            <div className="flex items-center justify-between text-[11px] text-slate-400">
              <span>{isCompleted ? '獎勵已就緒' : `剩餘 ${secondsLeft} 秒完成`}</span>
              <span className="font-mono tabular-nums">{progressPct}%</span>
            </div>
          </div>

          {confirmEarlyExit && !isCompleted ? (
            <div className="p-3 rounded-2xl bg-amber-500/15 border border-amber-400/40 space-y-2">
              <p className="text-xs text-amber-200 font-medium">
                {copy.earlyExitConfirm}
              </p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setConfirmEarlyExit(false)}
                  className="flex-1 h-9 rounded-xl bg-white text-slate-900 text-xs font-semibold cursor-pointer"
                >
                  繼續觀看
                </button>
                <button
                  type="button"
                  onClick={onClose}
                  className="flex-1 h-9 rounded-xl bg-slate-800 text-slate-300 text-xs font-semibold cursor-pointer hover:bg-slate-700"
                >
                  放棄離開
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              disabled={!isCompleted}
              onClick={() => {
                onRewardEarned();
                onClose();
              }}
              className="w-full h-11 rounded-2xl bg-[#0F9D58] hover:bg-emerald-600 disabled:bg-slate-800 disabled:text-slate-500 text-white text-xs font-bold inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:cursor-not-allowed transition-colors"
            >
              <Sparkles className="w-4 h-4" />
              <span>
                {isCompleted
                  ? copy.claimButtonLabel
                  : `請稍候 ${secondsLeft} 秒…`}
              </span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
