import React, { useState } from 'react';
import { Download, Smartphone, WifiOff } from 'lucide-react';
import { useOnlineStatus, usePWAInstall } from '../hooks/usePWAInstall';

export const PWAInstallButton: React.FC = () => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showIOSGuide, setShowIOSGuide] = useState(false);

  if (isInstalled) {
    return null;
  }

  if (isInstallable) {
    return (
      <button
        type="button"
        onClick={() => void install()}
        aria-label="安裝 Android App"
        title="安裝為 Android 應用程式"
        className="min-h-[40px] px-2.5 rounded-xl bg-[#1A73E8] text-white hover:bg-[#1557B0] text-xs font-semibold inline-flex items-center gap-1 cursor-pointer transition-colors shadow-xs shrink-0"
      >
        <Download className="w-3.5 h-3.5" />
        <span>安裝 App</span>
      </button>
    );
  }

  if (isIOS) {
    return (
      <>
        <button
          type="button"
          onClick={() => setShowIOSGuide(true)}
          aria-label="加入主畫面"
          className="min-h-[40px] px-2.5 rounded-xl border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 text-xs font-semibold inline-flex items-center gap-1 cursor-pointer transition-colors shrink-0"
        >
          <Smartphone className="w-3.5 h-3.5" />
          <span>加入主畫面</span>
        </button>

        {showIOSGuide && (
          <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 p-4">
            <div className="w-full max-w-sm rounded-2xl bg-white p-5 shadow-xl border border-slate-200">
              <h3 className="text-base font-bold text-slate-900">安裝 ParkPulse 到主畫面</h3>
              <p className="mt-2 text-xs text-slate-600 leading-relaxed">
                1. 點選 Safari 工具列的「分享」圖示。<br />
                2. 向下滑動並點選「加入主畫面」。
              </p>
              <button
                type="button"
                onClick={() => setShowIOSGuide(false)}
                className="mt-4 w-full min-h-[40px] rounded-xl bg-slate-100 text-xs font-semibold text-slate-800 hover:bg-slate-200 cursor-pointer"
              >
                關閉
              </button>
            </div>
          </div>
        )}
      </>
    );
  }

  return null;
};

export const OfflineIndicator: React.FC = () => {
  const isOnline = useOnlineStatus();

  if (isOnline) {
    return null;
  }

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed top-14 left-1/2 -translate-x-1/2 z-[90] flex items-center gap-1.5 rounded-xl bg-amber-500 px-3 py-1.5 text-xs font-semibold text-white shadow-lg"
    >
      <WifiOff className="w-3.5 h-3.5 shrink-0" />
      <span>離線模式 · 顯示已快取地圖與介面</span>
    </div>
  );
};
