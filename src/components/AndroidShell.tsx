import React, { useEffect, useState } from 'react';
import { Battery, Maximize2, Minimize2, Signal, Wifi } from 'lucide-react';
import { isCapacitorNative, isStandalonePwa } from '../lib/api';

interface AndroidShellProps {
  children: React.ReactNode;
  isNavigating: boolean;
}

export function AndroidShell({ children, isNavigating }: AndroidShellProps) {
  const [fullScreenDesktop, setFullScreenDesktop] = useState(false);
  const [isNativeOrStandalone, setIsNativeOrStandalone] = useState(
    () => isCapacitorNative() || isStandalonePwa()
  );
  const [clockText, setClockText] = useState(() => {
    const now = new Date();
    return now.toLocaleTimeString('zh-TW', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  });

  useEffect(() => {
    setIsNativeOrStandalone(isCapacitorNative() || isStandalonePwa());
    const media = window.matchMedia('(display-mode: standalone)');
    const handleChange = () => {
      setIsNativeOrStandalone(isCapacitorNative() || isStandalonePwa());
    };
    media.addEventListener?.('change', handleChange);

    const timer = window.setInterval(() => {
      const now = new Date();
      setClockText(
        now.toLocaleTimeString('zh-TW', {
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        })
      );
    }, 30000);
    return () => {
      media.removeEventListener?.('change', handleChange);
      window.clearInterval(timer);
    };
  }, []);

  if (isNativeOrStandalone) {
    return (
      <div className="w-full h-dvh bg-white overflow-hidden flex flex-col relative pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]">
        <div className="flex-1 min-h-0 flex flex-col relative overflow-hidden">
          {children}
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen w-full bg-slate-100 flex flex-col items-center justify-center md:p-4 lg:p-6">
      {/* Desktop viewport toggle outside the simulated Android screen */}
      <div className="hidden md:flex items-center justify-between w-full max-w-[1100px] mb-3 px-2">
        <div className="flex items-center gap-2 text-xs text-slate-500">
          <span className="font-semibold text-slate-800">ParkPulse TW</span>
          <span aria-hidden="true">·</span>
          <span>Android 智慧停車導航預覽</span>
        </div>
        <button
          type="button"
          onClick={() => setFullScreenDesktop((prev) => !prev)}
          className="inline-flex items-center gap-1.5 min-h-[40px] px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-xl hover:bg-slate-50 transition-colors shadow-xs cursor-pointer"
        >
          {fullScreenDesktop ? (
            <>
              <Minimize2 className="w-3.5 h-3.5" />
              <span>手機外框預覽</span>
            </>
          ) : (
            <>
              <Maximize2 className="w-3.5 h-3.5" />
              <span>展開寬螢幕視圖</span>
            </>
          )}
        </button>
      </div>

      {/* Device Frame Container */}
      <div
        className={
          fullScreenDesktop
            ? 'w-full h-dvh md:h-[calc(100vh-5.5rem)] md:max-w-[1100px] md:rounded-3xl md:border md:border-slate-200 md:shadow-xl bg-white overflow-hidden flex flex-col relative'
            : 'w-full h-dvh md:w-[412px] md:h-[min(860px,calc(100vh-5.5rem))] md:rounded-[42px] md:border-[10px] md:border-slate-900 md:shadow-2xl bg-white overflow-hidden flex flex-col relative'
        }
      >
        {/* Android Status Bar (with subtle camera punch-hole dot on desktop phone frame) */}
        <div
          className={`shrink-0 h-8 px-5 flex items-center justify-between text-[11px] font-semibold select-none transition-colors ${
            isNavigating
              ? 'bg-[#0F9D58] text-white'
              : 'bg-white text-slate-800'
          }`}
        >
          <span className="font-mono tabular-nums tracking-tight">{clockText}</span>

          {!fullScreenDesktop && (
            <div
              aria-hidden="true"
              className="hidden md:block w-3 h-3 rounded-full bg-slate-900 ring-2 ring-slate-800/30"
            />
          )}

          <div className="flex items-center gap-1.5">
            <Signal className="w-3.5 h-3.5" />
            <Wifi className="w-3.5 h-3.5" />
            <Battery className="w-4 h-4" />
          </div>
        </div>

        {/* Main Android App Content */}
        <div className="flex-1 min-h-0 flex flex-col relative overflow-hidden">
          {children}
        </div>

        {/* Android Gesture Navigation Pill */}
        <div className="shrink-0 h-5 bg-white border-t border-slate-100 flex items-center justify-center">
          <div className="w-28 h-1 rounded-full bg-slate-300" />
        </div>
      </div>
    </div>
  );
}
