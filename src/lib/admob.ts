import type { PluginListenerHandle } from '@capacitor/core';
import {
  AdMob,
  AdmobConsentStatus,
  RewardAdPluginEvents,
} from '@capacitor-community/admob';
import { isCapacitorNative } from './api';

const DEFAULT_REWARDED_AD_UNIT_ID = 'ca-app-pub-2119560105676936/8121919513';

function resolveRewardedAdUnitId(): string {
  const configured = import.meta.env.VITE_ADMOB_REWARDED_AD_UNIT_ID?.trim();
  if (configured && /^ca-app-pub-\d+\/\d+$/.test(configured)) {
    return configured;
  }
  return DEFAULT_REWARDED_AD_UNIT_ID;
}

export const ADMOB_REWARDED_AD_UNIT_ID = resolveRewardedAdUnitId();

export function isAdMobTestingMode(): boolean {
  return import.meta.env.VITE_ADMOB_TESTING?.trim().toLowerCase() === 'true';
}

let initPromise: Promise<void> | null = null;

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
  })().catch((err) => {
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
    throw new Error('原生 AdMob 僅支援在 Android / iOS App 中播放。');
  }

  await ensureAdMobInitialized();

  const handles: PluginListenerHandle[] = [];
  let earnedReward = false;
  let settled = false;

  try {
    return await new Promise<NativeRewardedAdOutcome>((resolve, reject) => {
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        fn();
      };

      const setupAndShow = async () => {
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
            const msg = err?.message ? `廣告播放失敗（${err.message}）` : '廣告播放失敗，請稍後再試。';
            finish(() => reject(new Error(msg)));
          })
        );

        await AdMob.prepareRewardVideoAd({
          adId: ADMOB_REWARDED_AD_UNIT_ID,
          isTesting: isAdMobTestingMode(),
        });

        await AdMob.showRewardVideoAd()
          .then(() => {
            earnedReward = true;
          })
          .catch((err) => {
            const msg =
              err instanceof Error && err.message
                ? err.message
                : '無法啟動獎勵式廣告，請稍後再試。';
            finish(() => reject(new Error(msg)));
          });
      };

      setupAndShow().catch((err) => {
        const msg =
          err instanceof Error && err.message
            ? err.message
            : '廣告載入失敗，請檢查網路連線後重試。';
        finish(() => reject(new Error(msg)));
      });
    });
  } finally {
    await Promise.allSettled(handles.map((h) => h.remove()));
  }
}
