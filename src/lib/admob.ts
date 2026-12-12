import { Capacitor, type PluginListenerHandle } from '@capacitor/core';
import {
  AdMob,
  AdmobConsentStatus,
  RewardAdPluginEvents,
  type AdMobError,
} from '@capacitor-community/admob';
import { apiUrl, isCapacitorNative } from './api';

const PROD_REWARDED_AD_UNIT_ID = 'ca-app-pub-2119560105676936/8121919513';
const TEST_REWARDED_AD_UNIT_ID = 'ca-app-pub-3940256099942544/5224354917';
const INIT_SETTLE_DELAY_MS = 600;
const EVENT_FLUSH_DELAY_MS = 50;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

export function isAdMobTestingMode(): boolean {
  return import.meta.env.VITE_ADMOB_TESTING?.trim().toLowerCase() !== 'false';
}

function resolveRewardedAdUnitId(): string {
  const configured = import.meta.env.VITE_ADMOB_REWARDED_AD_UNIT_ID?.trim();
  if (configured && /^ca-app-pub-\d+\/\d+$/.test(configured)) {
    return configured;
  }
  return isAdMobTestingMode() ? TEST_REWARDED_AD_UNIT_ID : PROD_REWARDED_AD_UNIT_ID;
}

export const ADMOB_REWARDED_AD_UNIT_ID = resolveRewardedAdUnitId();

function describeAdMobErrorCode(code: number): string | null {
  switch (code) {
    case 0:
      return '廣告 SDK 內部錯誤';
    case 1:
      return '廣告請求或單元設定無效';
    case 2:
      return '網路連線異常';
    case 3:
      return '目前無可填充廣告（No fill）';
    case 8:
      return '缺少或無效的應用程式 ID';
    default:
      return null;
  }
}

function formatAdMobError(
  actionLabel: string,
  err?: Partial<AdMobError> | null,
  fallbackMessage?: string
): string {
  const code = typeof err?.code === 'number' ? err.code : null;
  const rawMessage = typeof err?.message === 'string' ? err.message.trim() : '';
  const hint = code !== null ? describeAdMobErrorCode(code) : null;

  const detail = [hint, rawMessage || fallbackMessage]
    .filter((v, idx, arr) => Boolean(v) && arr.indexOf(v) === idx)
    .join('：');

  if (code !== null) {
    return detail
      ? `${actionLabel}（錯誤碼 ${code}：${detail}）`
      : `${actionLabel}（錯誤碼 ${code}）`;
  }

  return detail ? `${actionLabel}（${detail}）` : `${actionLabel}，請稍後再試。`;
}

let initPromise: Promise<void> | null = null;
let preloadPromise: Promise<void> | null = null;
let preloadedReady = false;

export async function preloadRewardedAd(): Promise<void> {
  if (!isCapacitorNative() || preloadedReady) return;
  if (preloadPromise) return preloadPromise;

  preloadPromise = (async () => {
    try {
      await ensureAdMobInitialized();
      if (preloadedReady) return;
      await AdMob.prepareRewardVideoAd({
        adId: ADMOB_REWARDED_AD_UNIT_ID,
        isTesting: isAdMobTestingMode(),
      });
      preloadedReady = true;
    } catch {
      preloadedReady = false;
    } finally {
      preloadPromise = null;
    }
  })();

  return preloadPromise;
}

export async function ensureAdMobInitialized(): Promise<void> {
  if (!isCapacitorNative()) return;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const testing = isAdMobTestingMode();
    await AdMob.initialize(testing ? { initializeForTesting: true } : {});

    try {
      const consentInfo = await AdMob.requestConsentInfo();
      if (
        consentInfo.isConsentFormAvailable &&
        consentInfo.status === AdmobConsentStatus.REQUIRED
      ) {
        await AdMob.showConsentForm();
      }
    } catch {
      // UMP consent form may be unavailable offline or outside EEA/UK; continue safely
    }

    // Allow Google Mobile Ads SDK adapters to finish async initialization before loading ads
    await sleep(INIT_SETTLE_DELAY_MS);
  })()
    .then(() => {
      // Best-effort background preload right after initialization settles
      window.setTimeout(() => {
        void preloadRewardedAd();
      }, 0);
    })
    .catch((err) => {
      initPromise = null;
      throw err;
    });

  return initPromise;
}

export interface NativeRewardedAdOutcome {
  rewarded: boolean;
  cancelled: boolean;
}

export async function showNativeRewardedAd(): Promise<NativeRewardedAdOutcome> {
  if (!isCapacitorNative()) {
    throw new Error('原生廣告僅支援在 Android / iOS App 中播放。');
  }

  await ensureAdMobInitialized();

  if (preloadPromise) {
    await preloadPromise.catch(() => {});
  }

  const handles: PluginListenerHandle[] = [];
  let earnedReward = false;
  let settled = false;
  let lastLoadError: Partial<AdMobError> | null = null;

  try {
    return await new Promise<NativeRewardedAdOutcome>((resolve, reject) => {
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        fn();
      };

      const prepareAd = async () => {
        lastLoadError = null;
        await AdMob.prepareRewardVideoAd({
          adId: ADMOB_REWARDED_AD_UNIT_ID,
          isTesting: isAdMobTestingMode(),
        });
        preloadedReady = true;
      };

      const setupAndShow = async () => {
        handles.push(
          await AdMob.addListener(RewardAdPluginEvents.FailedToLoad, (err) => {
            preloadedReady = false;
            lastLoadError = err ?? null;
          })
        );

        handles.push(
          await AdMob.addListener(RewardAdPluginEvents.Rewarded, () => {
            earnedReward = true;
          })
        );

        handles.push(
          await AdMob.addListener(RewardAdPluginEvents.Dismissed, () => {
            finish(() =>
              resolve({
                rewarded: earnedReward,
                cancelled: !earnedReward,
              })
            );
          })
        );

        handles.push(
          await AdMob.addListener(RewardAdPluginEvents.FailedToShow, (err) => {
            preloadedReady = false;
            finish(() => reject(new Error(formatAdMobError('廣告播放失敗', err))));
          })
        );

        if (!preloadedReady) {
          try {
            await prepareAd();
          } catch (err) {
            await sleep(EVENT_FLUSH_DELAY_MS);
            const fallbackMsg = err instanceof Error ? err.message : undefined;
            finish(() =>
              reject(new Error(formatAdMobError('廣告載入失敗', lastLoadError, fallbackMsg)))
            );
            return;
          }
        }

        const wasPreloaded = preloadedReady;
        preloadedReady = false;

        try {
          await AdMob.showRewardVideoAd();
          earnedReward = true;
        } catch (showErr) {
          // If the previously preloaded ad expired or became unavailable, prepare once and retry
          if (wasPreloaded) {
            try {
              await prepareAd();
              preloadedReady = false;
              await AdMob.showRewardVideoAd();
              earnedReward = true;
              return;
            } catch (retryErr) {
              await sleep(EVENT_FLUSH_DELAY_MS);
              const fallbackMsg =
                retryErr instanceof Error
                  ? retryErr.message
                  : showErr instanceof Error
                    ? showErr.message
                    : undefined;
              finish(() =>
                reject(new Error(formatAdMobError('廣告載入失敗', lastLoadError, fallbackMsg)))
              );
              return;
            }
          }

          await sleep(EVENT_FLUSH_DELAY_MS);
          const fallbackMsg = showErr instanceof Error ? showErr.message : undefined;
          finish(() =>
            reject(
              new Error(
                formatAdMobError(
                  lastLoadError ? '廣告載入失敗' : '無法啟動獎勵式廣告',
                  lastLoadError,
                  fallbackMsg
                )
              )
            )
          );
        }
      };

      setupAndShow().catch(async (err) => {
        await sleep(EVENT_FLUSH_DELAY_MS);
        const fallbackMsg = err instanceof Error ? err.message : undefined;
        finish(() =>
          reject(
            new Error(
              formatAdMobError(
                '廣告載入失敗',
                lastLoadError,
                fallbackMsg || '請檢查網路連線後重試。'
              )
            )
          )
        );
      });
    });
  } finally {
    await Promise.allSettled(handles.map((h) => h.remove()));
    window.setTimeout(() => {
      void preloadRewardedAd();
    }, 800);
  }
}

export async function reportAdPlaybackIssue(params: {
  errorMessage: string;
  cityName: string;
  cityCode: string;
  originLabel: string;
  lat: number;
  lng: number;
}): Promise<void> {
  try {
    const platform = Capacitor.getPlatform();
    const description = [
      '獎勵式廣告載入或播放失敗，已自動重置重新整理次數。',
      `錯誤訊息：${params.errorMessage}`,
      `平台：${platform}`,
      `測試模式：${isAdMobTestingMode() ? 'true' : 'false'}`,
      `廣告單元：${ADMOB_REWARDED_AD_UNIT_ID}`,
    ].join('\n');

    await fetch(apiUrl('/api/report'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        category: '廣告播放異常',
        description,
        contactInfo: '系統自動回報',
        cityName: params.cityName,
        cityCode: params.cityCode,
        originLabel: params.originLabel,
        lat: params.lat,
        lng: params.lng,
      }),
    });
  } catch {
    // Never surface auto-report errors to the user
  }
}
