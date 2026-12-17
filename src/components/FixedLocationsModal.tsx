import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  Crosshair,
  LocateFixed,
  MapPin,
  Pencil,
  Plus,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react';
import {
  inferNearestTaiwanCity,
  resolveTaiwanCity,
  TAIWAN_CITIES,
} from '../data/taiwanLocations';
import { getCurrentGpsPosition } from '../lib/geolocation';
import type { LandmarkPreset } from '../types/parking';

interface FixedLocationsModalProps {
  isOpen: boolean;
  locations: LandmarkPreset[];
  activeLocationId: string | null;
  currentMapCenter: { lat: number; lng: number };
  pickedCoordinate: { lat: number; lng: number; nonce: number } | null;
  onClose: () => void;
  onSelectLocation: (loc: LandmarkPreset) => void;
  onAddLocation: (loc: LandmarkPreset) => void;
  onRenameLocation: (id: string, nextLabel: string) => void;
  onDeleteLocation: (id: string) => void;
  onResetDefaults: () => void;
  onRequestMapPick: () => void;
}

export function FixedLocationsModal({
  isOpen,
  locations,
  activeLocationId,
  currentMapCenter,
  pickedCoordinate,
  onClose,
  onSelectLocation,
  onAddLocation,
  onRenameLocation,
  onDeleteLocation,
  onResetDefaults,
  onRequestMapPick,
}: FixedLocationsModalProps) {
  const [nameInput, setNameInput] = useState('');
  const [selectedLat, setSelectedLat] = useState(currentMapCenter.lat);
  const [selectedLng, setSelectedLng] = useState(currentMapCenter.lng);
  const [cityCode, setCityCode] = useState(
    () => inferNearestTaiwanCity(currentMapCenter.lat, currentMapCenter.lng)?.code ?? 'Taipei'
  );
  const [coordSourceLabel, setCoordSourceLabel] = useState(() => {
    const inferred = inferNearestTaiwanCity(currentMapCenter.lat, currentMapCenter.lng);
    return inferred ? `${inferred.nameZh}預設位置` : '台北市預設位置';
  });
  const [formError, setFormError] = useState<string | null>(null);
  const [gpsLoading, setGpsLoading] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingLabel, setEditingLabel] = useState('');
  const lastAppliedPickedNonceRef = useRef<number | null>(null);
  const wasOpenRef = useRef(false);
  const resolveCitySeqRef = useRef(0);

  useEffect(() => {
    if (!isOpen) {
      wasOpenRef.current = false;
      resolveCitySeqRef.current += 1;
      return;
    }
    const justOpened = !wasOpenRef.current;
    wasOpenRef.current = true;

    if (pickedCoordinate && pickedCoordinate.nonce !== lastAppliedPickedNonceRef.current) {
      lastAppliedPickedNonceRef.current = pickedCoordinate.nonce;
      setSelectedLat(pickedCoordinate.lat);
      setSelectedLng(pickedCoordinate.lng);
      const inferred = inferNearestTaiwanCity(pickedCoordinate.lat, pickedCoordinate.lng);
      if (inferred) {
        setCityCode(inferred.code);
      }
      setCoordSourceLabel('地圖點選位置');
      setFormError(null);

      const seq = ++resolveCitySeqRef.current;
      void resolveTaiwanCity(pickedCoordinate.lat, pickedCoordinate.lng, { timeoutMs: 1000 }).then(
        (resolved) => {
          if (seq !== resolveCitySeqRef.current || !resolved) return;
          setCityCode(resolved.code);
        }
      );
      return;
    }

    if (justOpened) {
      setSelectedLat(currentMapCenter.lat);
      setSelectedLng(currentMapCenter.lng);
      const inferred = inferNearestTaiwanCity(currentMapCenter.lat, currentMapCenter.lng);
      if (inferred) {
        setCityCode(inferred.code);
        setCoordSourceLabel(`${inferred.nameZh}目前位置`);
      }
      setFormError(null);

      const seq = ++resolveCitySeqRef.current;
      void resolveTaiwanCity(currentMapCenter.lat, currentMapCenter.lng, { timeoutMs: 1000 }).then(
        (resolved) => {
          if (seq !== resolveCitySeqRef.current || !resolved) return;
          setCityCode(resolved.code);
          setCoordSourceLabel(`${resolved.nameZh}目前位置`);
        }
      );
    }
  }, [isOpen, pickedCoordinate, currentMapCenter.lat, currentMapCenter.lng]);

  if (!isOpen) return null;

  function handleUseGps() {
    if (typeof navigator === 'undefined' || !('geolocation' in navigator)) {
      setFormError('此裝置不支援 GPS 定位功能。');
      return;
    }
    setGpsLoading(true);
    setFormError(null);
    const seq = ++resolveCitySeqRef.current;
    void getCurrentGpsPosition()
      .then(async ({ lat, lng }) => {
        const inferred = await resolveTaiwanCity(lat, lng, { timeoutMs: 1200 });
        if (seq !== resolveCitySeqRef.current) return;
        setGpsLoading(false);
        if (!inferred) {
          setFormError('目前 GPS 位置不在台灣本島／離島範圍內。');
          return;
        }
        setSelectedLat(lat);
        setSelectedLng(lng);
        setCityCode(inferred.code);
        setCoordSourceLabel('目前 GPS 座標');
      })
      .catch(() => {
        if (seq !== resolveCitySeqRef.current) return;
        setGpsLoading(false);
        setFormError('無法取得 GPS 定位權限，請改用「地圖點選」。');
      });
  }

  function handleCitySelectChange(nextCode: string) {
    resolveCitySeqRef.current += 1;
    setCityCode(nextCode);
    const found = TAIWAN_CITIES.find((c) => c.code === nextCode);
    if (found && coordSourceLabel !== '地圖點選位置' && coordSourceLabel !== '目前 GPS 座標') {
      setSelectedLat(found.center.lat);
      setSelectedLng(found.center.lng);
      setCoordSourceLabel(`${found.nameZh}預設位置`);
    }
  }

  function handleCreateLocation(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = nameInput.trim();
    if (!trimmed) {
      setFormError('請輸入固定地點名稱（例如：公司、住家附近）。');
      return;
    }
    const newLoc: LandmarkPreset = {
      id: `custom-${Date.now()}`,
      label: trimmed,
      cityCode,
      lat: selectedLat,
      lng: selectedLng,
      isCustom: true,
    };
    onAddLocation(newLoc);
    setNameInput('');
    setFormError(null);
  }

  function commitRename(id: string) {
    const trimmed = editingLabel.trim();
    if (trimmed) {
      onRenameLocation(id, trimmed);
    }
    setEditingId(null);
    setEditingLabel('');
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="fixed-locations-title"
      className="absolute inset-0 z-[1200] bg-slate-950/45 backdrop-blur-xs flex items-end md:items-center justify-center p-3"
    >
      <div className="w-full max-w-md max-h-[88%] bg-white rounded-3xl shadow-2xl border border-slate-200 flex flex-col overflow-hidden">
        <div className="shrink-0 flex items-center justify-between px-4 py-3.5 border-b border-slate-100">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-blue-50 text-[#1A73E8] flex items-center justify-center">
              <MapPin className="w-4 h-4" />
            </div>
            <div>
              <h2 id="fixed-locations-title" className="text-sm font-bold text-slate-900">
                固定地點管理
              </h2>
              <p className="text-[11px] text-slate-500">
                可自訂名稱、在地圖選點並快速切換起點
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="關閉固定地點視窗"
            className="min-h-[40px] min-w-[40px] rounded-xl text-slate-500 hover:bg-slate-100 flex items-center justify-center cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4">
          {/* Add New Fixed Location Form */}
          <form
            onSubmit={handleCreateLocation}
            className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200 space-y-3"
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-slate-800">新增固定地點</span>
              <span className="text-[10px] font-mono tabular-nums text-slate-500">
                {selectedLat.toFixed(5)}, {selectedLng.toFixed(5)}
              </span>
            </div>

            <div>
              <label
                htmlFor="fixed-loc-name"
                className="block text-[11px] font-semibold text-slate-600 mb-1"
              >
                地點名稱
              </label>
              <input
                id="fixed-loc-name"
                type="text"
                maxLength={24}
                value={nameInput}
                onChange={(e) => setNameInput(e.target.value)}
                placeholder="例如：公司大樓、住家巷口、常去賣場"
                className="w-full h-10 px-3 rounded-xl bg-white border border-slate-200 text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#1A73E8]"
              />
            </div>

            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={onRequestMapPick}
                className="min-h-[38px] px-2.5 rounded-xl bg-white border border-blue-200 text-[#1A73E8] hover:bg-blue-50 text-[11px] font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Crosshair className="w-3.5 h-3.5 shrink-0" />
                <span>地圖點選</span>
              </button>
              <button
                type="button"
                onClick={handleUseGps}
                disabled={gpsLoading}
                className="min-h-[38px] px-2.5 rounded-xl bg-white border border-slate-200 text-slate-700 hover:bg-slate-100 text-[11px] font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-60"
              >
                <LocateFixed className="w-3.5 h-3.5 shrink-0" />
                <span>{gpsLoading ? '定位中' : 'GPS 座標'}</span>
              </button>
            </div>

            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="text-[11px] text-slate-500 shrink-0">資料區域：</span>
                <select
                  aria-label="選擇固定地點所屬縣市"
                  value={cityCode}
                  onChange={(e) => handleCitySelectChange(e.target.value)}
                  className="h-8 px-2 rounded-lg bg-white border border-slate-200 text-[11px] font-semibold text-slate-700"
                >
                  {TAIWAN_CITIES.map((c) => (
                    <option key={c.code} value={c.code}>
                      {c.nameZh}
                    </option>
                  ))}
                </select>
              </div>
              <span className="text-[10px] text-slate-400 truncate">
                來源：{coordSourceLabel}
              </span>
            </div>

            {formError && (
              <p role="alert" className="text-[11px] font-medium text-red-600">
                {formError}
              </p>
            )}

            <button
              type="submit"
              className="w-full h-10 rounded-xl bg-[#1A73E8] hover:bg-blue-700 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
            >
              <Plus className="w-4 h-4" />
              <span>儲存並加入固定地點</span>
            </button>
          </form>

          {/* Saved Fixed Locations List */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-slate-800">
                已儲存固定地點 ({locations.length})
              </span>
              <button
                type="button"
                onClick={onResetDefaults}
                className="text-[11px] text-slate-500 hover:text-[#1A73E8] inline-flex items-center gap-1 cursor-pointer"
              >
                <RotateCcw className="w-3 h-3" />
                <span>恢復預設地點</span>
              </button>
            </div>

            <div className="space-y-1.5">
              {locations.map((loc) => {
                const isActive = activeLocationId === loc.id;
                const isEditing = editingId === loc.id;
                const cityLabel =
                  TAIWAN_CITIES.find((c) => c.code === loc.cityCode)?.nameZh ?? loc.cityCode;

                return (
                  <div
                    key={loc.id}
                    className={`p-2.5 rounded-2xl border flex items-center justify-between gap-2 transition-colors ${
                      isActive
                        ? 'bg-blue-50/70 border-[#1A73E8]'
                        : 'bg-white border-slate-200 hover:bg-slate-50'
                    }`}
                  >
                    {isEditing ? (
                      <div className="flex-1 flex items-center gap-1.5">
                        <input
                          type="text"
                          maxLength={24}
                          value={editingLabel}
                          onChange={(e) => setEditingLabel(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') commitRename(loc.id);
                            if (e.key === 'Escape') {
                              setEditingId(null);
                              setEditingLabel('');
                            }
                          }}
                          autoFocus
                          className="flex-1 h-9 px-2.5 rounded-lg border border-blue-300 text-xs text-slate-900 bg-white focus:outline-none focus:ring-2 focus:ring-[#1A73E8]"
                        />
                        <button
                          type="button"
                          onClick={() => commitRename(loc.id)}
                          aria-label="確認重新命名"
                          className="w-9 h-9 rounded-lg bg-[#0F9D58] text-white flex items-center justify-center cursor-pointer"
                        >
                          <Check className="w-4 h-4" />
                        </button>
                      </div>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            onSelectLocation(loc);
                            onClose();
                          }}
                          className="flex-1 min-w-0 text-left cursor-pointer"
                        >
                          <div className="flex items-center gap-1.5">
                            <span className="text-xs font-bold text-slate-900 truncate">
                              {loc.label}
                            </span>
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 shrink-0">
                              {cityLabel}
                            </span>
                          </div>
                          <p className="text-[10px] font-mono tabular-nums text-slate-400 mt-0.5">
                            {loc.lat.toFixed(4)}, {loc.lng.toFixed(4)}
                          </p>
                        </button>

                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            onClick={() => {
                              setEditingId(loc.id);
                              setEditingLabel(loc.label);
                            }}
                            title="重新命名"
                            aria-label={`重新命名 ${loc.label}`}
                            className="w-8 h-8 rounded-lg text-slate-500 hover:text-[#1A73E8] hover:bg-slate-100 flex items-center justify-center cursor-pointer"
                          >
                            <Pencil className="w-3.5 h-3.5" />
                          </button>
                          {locations.length > 1 && (
                            <button
                              type="button"
                              onClick={() => onDeleteLocation(loc.id)}
                              title="刪除地點"
                              aria-label={`刪除 ${loc.label}`}
                              className="w-8 h-8 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 flex items-center justify-center cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
