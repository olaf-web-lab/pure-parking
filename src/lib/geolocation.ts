export interface GpsPositionResult {
  lat: number;
  lng: number;
}

function getPositionAsync(options: PositionOptions): Promise<GeolocationPosition> {
  return new Promise((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(resolve, reject, options);
  });
}

export interface GpsPositionOptions {
  /** Use cached position when recent and cap wait time tightly for responsive refreshes. */
  fastMode?: boolean;
  /** Shorter initial startup timeout so the app never stalls 10+ seconds on cold boot. */
  initialLaunch?: boolean;
}

/**
 * Requests a GPS position. Manual refreshes use fastMode to avoid blocking
 * 7–11.5s when GPS is slow or unavailable, falling back to the map center cleanly.
 */
export async function getCurrentGpsPosition(
  options?: GpsPositionOptions
): Promise<GpsPositionResult> {
  if (typeof navigator === 'undefined' || !('geolocation' in navigator)) {
    throw new Error('UNSUPPORTED');
  }

  if (options?.fastMode) {
    const pos = await getPositionAsync({
      enableHighAccuracy: true,
      timeout: 900,
      maximumAge: 30000,
    });
    return {
      lat: pos.coords.latitude,
      lng: pos.coords.longitude,
    };
  }

  const highAccuracyTimeout = options?.initialLaunch ? 3000 : 5000;
  const lowAccuracyTimeout = options?.initialLaunch ? 1500 : 2500;
  const maxAge = options?.initialLaunch ? 20000 : 0;

  try {
    const pos = await getPositionAsync({
      enableHighAccuracy: true,
      timeout: highAccuracyTimeout,
      maximumAge: maxAge,
    });
    return {
      lat: pos.coords.latitude,
      lng: pos.coords.longitude,
    };
  } catch (err) {
    const geoErr = err as GeolocationPositionError | undefined;
    // Retry once with standard accuracy only if high-accuracy GPS timed out
    if (geoErr?.code === 3) {
      const fallbackPos = await getPositionAsync({
        enableHighAccuracy: false,
        timeout: lowAccuracyTimeout,
        maximumAge: 10000,
      });
      return {
        lat: fallbackPos.coords.latitude,
        lng: fallbackPos.coords.longitude,
      };
    }
    throw err;
  }
}
