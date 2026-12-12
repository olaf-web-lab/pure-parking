export interface GpsPositionResult {
  lat: number;
  lng: number;
}

function getPositionAsync(options: PositionOptions): Promise<GeolocationPosition> {
  return new Promise((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(resolve, reject, options);
  });
}

/**
 * Requests a fresh high-accuracy GPS position so all entry points
 * (map GPS button and fixed-location modal) share consistent coordinates.
 */
export async function getCurrentGpsPosition(): Promise<GpsPositionResult> {
  if (typeof navigator === 'undefined' || !('geolocation' in navigator)) {
    throw new Error('UNSUPPORTED');
  }

  try {
    const pos = await getPositionAsync({
      enableHighAccuracy: true,
      timeout: 7000,
      maximumAge: 0,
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
        timeout: 4500,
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
