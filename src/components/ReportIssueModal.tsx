import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Copy,
  ExternalLink,
  Loader2,
  MessageSquareWarning,
  Send,
  X,
} from 'lucide-react';
import { apiUrl } from '../lib/api';

interface ReportIssueModalProps {
  isOpen: boolean;
  onClose: () => void;
  cityNameZh: string;
  cityCode: string;
  originLabel: string;
  coordinates: { lat: number; lng: number };
}

const REPORT_CATEGORIES = [
  '車位數量/更新異常',
  '收費或設備資訊有誤',
  '定位/地圖顯示異常',
  '導航路線問題',
  '其他建議與問題',
] as const;

interface SubmitResult {
  createdIssue: boolean;
  issueNumber?: number | null;
  issueUrl?: string;
  issueBody?: string;
}

export function ReportIssueModal({
  isOpen,
  onClose,
  cityNameZh,
  cityCode,
  originLabel,
  coordinates,
}: ReportIssueModalProps) {
  const [category, setCategory] = useState<string>(REPORT_CATEGORIES[0]);
  const [description, setDescription] = useState('');
  const [contactInfo, setContactInfo] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [submitResult, setSubmitResult] = useState<SubmitResult | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    setErrorMsg(null);
    setSubmitResult(null);
    setCopied(false);
  }, [isOpen]);

  if (!isOpen) return null;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = description.trim();
    if (trimmed.length < 4) {
      setErrorMsg('請輸入至少 4 個字的問題描述。');
      return;
    }

    setSubmitting(true);
    setErrorMsg(null);
    try {
      const resp = await fetch(apiUrl('/api/report'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          category,
          description: trimmed,
          contactInfo: contactInfo.trim(),
          cityName: cityNameZh,
          cityCode,
          originLabel,
          lat: coordinates.lat,
          lng: coordinates.lng,
        }),
      });
      const rawText = await resp.text();
      if (rawText.trimStart().startsWith('<')) {
        setErrorMsg(`回報服務暫時回應異常（HTTP ${resp.status}），請重新整理頁面後再試。`);
        return;
      }
      let data: Partial<SubmitResult> & { error?: string; ok?: boolean } = {};
      try {
        data = rawText ? (JSON.parse(rawText) as Partial<SubmitResult> & { error?: string; ok?: boolean }) : {};
      } catch {
        data = {};
      }
      if (!resp.ok || !data.ok) {
        setErrorMsg(
          data.error || `送出問題回報時發生錯誤（HTTP ${resp.status}），請稍後再試。`
        );
        return;
      }
      setSubmitResult({
        createdIssue: Boolean(data.createdIssue),
        issueNumber: data.issueNumber ?? null,
        issueUrl: data.issueUrl,
        issueBody: data.issueBody,
      });
      setDescription('');
    } catch {
      setErrorMsg('網路連線異常，暫時無法送出回報。');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleCopyReport() {
    if (!submitResult?.issueBody) return;
    try {
      await navigator.clipboard.writeText(submitResult.issueBody);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-[2px] flex items-end md:items-center justify-center p-0 md:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="問題回報"
    >
      <div className="w-full max-w-md bg-white rounded-t-3xl md:rounded-3xl shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[90dvh]">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-amber-50 text-amber-600 border border-amber-200 flex items-center justify-center shrink-0">
              <MessageSquareWarning className="w-4.5 h-4.5" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm font-bold text-slate-900">問題回報</h2>
              <p className="text-[11px] text-slate-500 truncate">
                匿名送交問題單追蹤處理（不公開個人聯絡資訊）
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="關閉問題回報視窗"
            className="w-9 h-9 rounded-xl text-slate-400 hover:text-slate-700 hover:bg-slate-100 inline-flex items-center justify-center cursor-pointer"
          >
            <X className="w-4.5 h-4.5" />
          </button>
        </div>

        {/* Body */}
        {submitResult ? (
          <div className="p-5 space-y-4 overflow-y-auto">
            <div className="p-4 rounded-2xl bg-emerald-50 border border-emerald-200 flex items-start gap-3">
              <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0 mt-0.5" />
              <div className="min-w-0 space-y-1">
                <p className="text-sm font-bold text-emerald-950">
                  {submitResult.createdIssue
                    ? '已成功建立問題單'
                    : '已準備您的問題回報內容'}
                </p>
                <p className="text-xs text-emerald-800 leading-relaxed">
                  {submitResult.createdIssue
                    ? '感謝您的回報！'
                    : '請點擊下方按鈕前往 GitHub Issue 頁面確認送出回報。'}
                </p>
              </div>
            </div>

            {!submitResult.createdIssue &&
              submitResult.issueUrl &&
              /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/new\b/.test(
                submitResult.issueUrl
              ) && (
              <div className="space-y-2">
                <a
                  href={submitResult.issueUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="w-full min-h-[44px] px-4 rounded-xl bg-[#1A73E8] hover:bg-blue-700 text-white text-xs font-bold inline-flex items-center justify-center gap-2 transition-colors shadow-xs"
                >
                  <ExternalLink className="w-4 h-4 shrink-0" />
                  <span>前往 GitHub Issue 提交回報</span>
                </a>
                {submitResult.issueBody && (
                  <button
                    type="button"
                    onClick={() => void handleCopyReport()}
                    className="w-full min-h-[40px] px-4 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
                  >
                    <Copy className="w-3.5 h-3.5" />
                    <span>{copied ? '已複製回報內容' : '複製回報內容'}</span>
                  </button>
                )}
              </div>
            )}

            <button
              type="button"
              onClick={onClose}
              className="w-full min-h-[42px] rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-semibold cursor-pointer transition-colors"
            >
              完成
            </button>
          </div>
        ) : (
          <form onSubmit={(e) => void handleSubmit(e)} className="p-5 space-y-4 overflow-y-auto">
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-2">
                問題類型
              </label>
              <div className="flex flex-wrap gap-1.5">
                {REPORT_CATEGORIES.map((item) => {
                  const active = category === item;
                  return (
                    <button
                      key={item}
                      type="button"
                      onClick={() => setCategory(item)}
                      className={`px-2.5 py-1.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer ${
                        active
                          ? 'bg-[#1A73E8] text-white border-[#1A73E8]'
                          : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                      }`}
                    >
                      {item}
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <label
                htmlFor="issue-description"
                className="block text-xs font-semibold text-slate-700 mb-1.5"
              >
                問題描述 <span className="text-red-500">*</span>
              </label>
              <textarea
                id="issue-description"
                rows={4}
                maxLength={2000}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="請說明遇到的狀況，例如：縣市、停車場名稱或畫面異常情形…"
                className="w-full rounded-xl border border-slate-200 bg-slate-50/60 px-3 py-2.5 text-xs text-slate-900 placeholder:text-slate-400 focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#1A73E8]"
              />
              <div className="mt-1 flex items-center justify-between text-[11px] text-slate-400">
                <span>將自動附上目前縣市與地圖中心座標以利排查</span>
                <span className="font-mono tabular-nums">{description.length}/2000</span>
              </div>
            </div>

            <div>
              <label
                htmlFor="issue-contact-info"
                className="block text-xs font-semibold text-slate-700 mb-1.5"
              >
                聯絡方式（選填）
              </label>
              <input
                id="issue-contact-info"
                type="text"
                maxLength={120}
                value={contactInfo}
                onChange={(e) => setContactInfo(e.target.value)}
                placeholder="例如暱稱、聯絡帳號或 Email（不填亦可）"
                className="w-full h-10 rounded-xl border border-slate-200 bg-slate-50/60 px-3 text-xs text-slate-900 placeholder:text-slate-400 focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#1A73E8]"
              />
            </div>

            <div className="px-3 py-2 rounded-xl bg-slate-50 border border-slate-200/80 text-[11px] text-slate-600 flex items-center justify-between gap-2">
              <span className="truncate">
                回報範圍：{cityNameZh}（{originLabel}）
              </span>
              <span className="font-mono tabular-nums text-slate-500 shrink-0">
                {coordinates.lat.toFixed(4)}, {coordinates.lng.toFixed(4)}
              </span>
            </div>

            {errorMsg && (
              <p className="text-xs font-medium text-red-600 bg-red-50 border border-red-200 rounded-xl px-3 py-2">
                {errorMsg}
              </p>
            )}

            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                onClick={onClose}
                className="flex-1 min-h-[42px] rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 cursor-pointer transition-colors"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="flex-[2] min-h-[42px] px-4 rounded-xl bg-[#1A73E8] hover:bg-blue-700 disabled:opacity-60 text-white text-xs font-bold inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors shadow-xs"
              >
                {submitting ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>送出中…</span>
                  </>
                ) : (
                  <>
                    <Send className="w-3.5 h-3.5" />
                    <span>送出問題回報</span>
                  </>
                )}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
