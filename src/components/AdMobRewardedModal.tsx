import React, { useEffect, useState } from 'react';
import { Award, CheckCircle2, PlayCircle, Sparkles, X } from 'lucide-react';

const AD_DURATION_SECONDS = 5;

interface AdMobRewardedModalProps {
  isOpen: boolean;
  onClose: () => void;
  onRewardEarned: () => void;
}

export function AdMobRewardedModal({
  isOpen,
  onClose,
  onRewardEarned,
}: AdMobRewardedModalProps) {
  const [secondsLeft, setSecondsLeft] = useState(AD_DURATION_SECONDS);
  const [confirmEarlyExit, setConfirmEarlyExit] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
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
  }, [isOpen]);

  if (!isOpen) return null;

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
              Google AdMob 獎勵式廣告（測試預覽）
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

        {/* Simulated Ad Content Stage */}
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
                ? '廣告觀看完成！已解鎖重置獎勵'
                : '獎勵式廣告播放中…'}
            </p>
            <p className="text-xs text-blue-100 leading-relaxed">
              {isCompleted
                ? '感謝觀看！點擊下方按鈕即可立即重置 10 次地圖重新整理額度。'
                : '完整觀看 5 秒後即可免費重置 10 次即時車位重新整理次數。'}
            </p>
            <p className="text-[10px] font-mono text-white/75 pt-1">
              Test Unit: ca-app-pub-3940256099942544/5224354917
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
                提前關閉廣告將不會重置重新整理次數，確定要放棄獎勵嗎？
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
                  ? '領取獎勵並重置為 10 次'
                  : `請稍候 ${secondsLeft} 秒…`}
              </span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
