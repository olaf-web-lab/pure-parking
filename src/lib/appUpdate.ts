import { Capacitor, type PluginListenerHandle } from '@capacitor/core';
import {
  AppUpdate,
  AppUpdateAvailability,
  FlexibleUpdateInstallStatus,
} from '@capawesome/capacitor-app-update';

let checkInFlight: Promise<void> | null = null;
let promptedThisSession = false;
let flexibleListenerHandle: PluginListenerHandle | null = null;

async function startAndAutoCompleteFlexibleUpdate(): Promise<void> {
  if (!flexibleListenerHandle) {
    flexibleListenerHandle = await AppUpdate.addListener(
      'onFlexibleUpdateStateChange',
      (state) => {
        if (state.installStatus === FlexibleUpdateInstallStatus.DOWNLOADED) {
          void AppUpdate.completeFlexibleUpdate().catch(() => {
            // Ignored: Play Store will finish installation on next app restart
          });
        }
      }
    );
  }

  await AppUpdate.startFlexibleUpdate();
}

/**
 * Checks Google Play In-App Updates on Android and triggers Google Play's native update prompt.
 * Fails silently when sideloaded (non-Play Store install) or offline.
 */
export async function checkForGooglePlayUpdate(): Promise<void> {
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') {
    return;
  }

  if (checkInFlight) {
    return checkInFlight;
  }

  checkInFlight = (async () => {
    try {
      const info = await AppUpdate.getAppUpdateInfo();

      if (info.installStatus === FlexibleUpdateInstallStatus.DOWNLOADED) {
        await AppUpdate.completeFlexibleUpdate();
        return;
      }

      if (
        promptedThisSession ||
        info.updateAvailability !== AppUpdateAvailability.UPDATE_AVAILABLE
      ) {
        return;
      }

      const priority = info.updatePriority ?? 0;
      const stalenessDays = info.clientVersionStalenessDays ?? 0;
      const preferImmediate = priority >= 4 || stalenessDays >= 7;

      if (preferImmediate && info.immediateUpdateAllowed) {
        promptedThisSession = true;
        await AppUpdate.performImmediateUpdate();
        return;
      }

      if (info.flexibleUpdateAllowed) {
        promptedThisSession = true;
        await startAndAutoCompleteFlexibleUpdate();
        return;
      }

      if (info.immediateUpdateAllowed) {
        promptedThisSession = true;
        await AppUpdate.performImmediateUpdate();
      }
    } catch {
      // Expected when sideloaded outside Google Play, offline, or Play Services unavailable
    } finally {
      checkInFlight = null;
    }
  })();

  return checkInFlight;
}
