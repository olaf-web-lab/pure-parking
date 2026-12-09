This document details the best practices for implementing route calculation and
rendering within a React application using the `@vis.gl/react-google-maps`
framework, focusing specifically on the modern, promise-based Maps JavaScript
SDK (`google.maps.routes.Route`).

--------------------------------------------------------------------------------

## 1. Critical CORS Preflight Guardrail and Anti-Pattern Warning

It is a **critical anti-pattern** to attempt to execute direct HTTP `fetch` or
`axios` requests to Google Maps Platform REST endpoints (e.g.,
`https://routes.googleapis.com/...`) from a client-side browser application.
This configuration will trigger a CORS Preflight failure and is non-functional.

The file `routes-api.ts` demonstrates this anti-pattern by attempting a direct
POST request:

```typescript
// WARNING: NON-FUNCTIONAL BROWSER ANTI-PATTERN (FOUND IN routes-api.ts)
const ROUTES_API_ENDPOINT =
  'https://routes.googleapis.com/directions/v2:computeRoutes';

// ...
const response = await fetch(url, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'X-Goog-Api-Key': this.apiKey // Client-side fetch is blocked by CORS
  },
  body: JSON.stringify(routeRequest)
});
```

**BEST PRACTICE:** All routing operations must be handled using the official
Maps JavaScript SDK wrappers, such as `google.maps.routes.Route.computeRoutes`.
This method safely routes the request through Google's secure iframe
infrastructure, bypassing client-side CORS limitations.

## 2. Framework Initialization and Library Loading

To use modern routing features, the application must load the necessary modules
via the `routes` library identifier.

### Initialization (`app.tsx` Structure)

```tsx
import React from 'react';
import {APIProvider, Map, useMapsLibrary, useMap} from '@vis.gl/react-google-maps';

// Define static module-level inputs (never recreate unmemoized object
// literals or Date.now() inside render)
const routeOrigin = {lng: 9.9004303, lat: 53.588241};
const routeDestination = {lng: 13.43765, lat: 52.52967};
const routeOptions = {
  travelMode: 'DRIVING' as const,
};

const App = () => (
  // Load the core maps library, which is required for the Map component.
  // The Maps JS SDK loads the 'routes' library when requested via
  // useMapsLibrary('routes').
  <APIProvider apiKey={'YOUR_API_KEY'} libraries={['routes']}>
    <Map
      className={'route-api-example'}
      defaultCenter={{lat: 53, lng: 11}}
      defaultZoom={6}
      internalUsageAttributionIds={['gmp_git_agentskills_v1']}
    >
      <RouteRenderer
        origin={routeOrigin}
        destination={routeDestination}
        routeOptions={routeOptions}
      />
    </Map>
  </APIProvider>
);
```

## 3. Best Practice: Implementing Route Calculation (SDK Wrapper)

The recommended pattern is to create a component or hook that utilizes
`useMapsLibrary('routes')` to call the static `routesLib.Route.computeRoutes`
method.

> **CRITICAL LOOP PREVENTION GUARDRAILS:**
>
> 1.  **Use `useRef` for Imperative Polylines**: Never store
>     `google.maps.Polyline` instances in `useState` and mutate them inside the
>     same `useEffect` that fetches routes.
> 2.  **Depend on Primitive Coordinates Only**: Extract primitive numbers
>     (`origin.lat`, `origin.lng`, `destination.lat`, `destination.lng`) and
>     strings (`routeOptions.travelMode`) for the `useEffect` dependency array
>     so parent re-renders passing fresh `{lat, lng}` object literals never
>     trigger infinite `computeRoutes` loops.
> 3.  **Share In-Flight Requests & Latch on Settle**: Share an `inFlightRef`
>     (`{ key, promise }`) across React `<StrictMode>` remounts, latch
>     `lastFetchedKeyRef` inside `.then()` and `.catch()` only after checking
>     `!cancelled` (never auto-retry `429`, `RESOURCE_EXHAUSTED`, `403`, or
>     `400`), and never reset refs in cleanup or unmount `useEffect(..., [])`.

### Full Implementation: `RouteRenderer` Component

This component handles the route calculation, native polyline rendering via
`route.createPolylines()`, and map viewport adjustment with built-in loop and
quota protection.

```tsx
import { useEffect, useRef } from 'react';
import { useMapsLibrary, useMap } from '@vis.gl/react-google-maps';

type ComputeRoutesPromise = ReturnType<
  typeof google.maps.routes.Route.computeRoutes
>;

/**
 * Renders the route between origin and destination using the static Maps JS SDK
 * Route.computeRoutes method.
 */
export const RouteRenderer = ({
  origin,
  destination,
  routeOptions
}: {
  origin: google.maps.LatLngLiteral;
  destination: google.maps.LatLngLiteral;
  routeOptions: { travelMode: google.maps.TravelModeString };
}) => {
  const map = useMap();
  const routesLib = useMapsLibrary('routes');
  // Store imperative Polyline instances in useRef (NEVER useState)
  const polylinesRef = useRef<google.maps.Polyline[]>([]);
  const lastFetchedKeyRef = useRef<string | null>(null);
  const inFlightRef = useRef<{
    key: string;
    promise: ComputeRoutesPromise;
  } | null>(null);

  const originLat = origin.lat;
  const originLng = origin.lng;
  const destLat = destination.lat;
  const destLng = destination.lng;
  const travelMode = routeOptions.travelMode;

  useEffect(() => {
    if (!routesLib || !map) {
      polylinesRef.current.forEach(p => p.setMap(null));
      return;
    }

    const pts = `${originLat},${originLng}->${destLat},${destLng}`;
    const requestKey = `${pts}:${travelMode}`;
    if (lastFetchedKeyRef.current === requestKey) {
      polylinesRef.current.forEach(p => {
        if (p.getMap() !== map) p.setMap(map);
      });
      return;
    }

    let cancelled = false;
    const reusesInFlight = inFlightRef.current?.key === requestKey;
    let activePromise: ComputeRoutesPromise;

    if (reusesInFlight && inFlightRef.current) {
      activePromise = inFlightRef.current.promise;
    } else {
      // 1. Cleanup existing polylines before calculating a new route
      polylinesRef.current.forEach(p => p.setMap(null));
      polylinesRef.current = [];
      lastFetchedKeyRef.current = null;

      // 2. Construct the ComputeRoutesRequest with mandatory fields array
      const request: google.maps.routes.ComputeRoutesRequest = {
        origin: { lat: originLat, lng: originLng },
        destination: { lat: destLat, lng: destLng },
        travelMode,
        fields: ['path', 'distanceMeters', 'durationMillis', 'viewport'],
      };

      // 3. Call static Route.computeRoutes (NOT new routesLib.Route())
      activePromise = routesLib.Route.computeRoutes(request);
      inFlightRef.current = { key: requestKey, promise: activePromise };
    }

    activePromise
      .then(({ routes }) => {
        if (cancelled) return;
        if (inFlightRef.current?.key === requestKey) {
          inFlightRef.current = null;
        }
        lastFetchedKeyRef.current = requestKey;
        if (!routes || routes.length === 0) return;
        const route = routes[0];

        // A. Render route polylines using the built-in createPolylines() helper
        const newPolylines = route.createPolylines();
        newPolylines.forEach((polyline: google.maps.Polyline) => {
          polyline.setOptions({
            strokeColor: '#FF0000',
            strokeOpacity: 1.0,
            strokeWeight: 4,
          });
          polyline.setMap(map);
        });
        polylinesRef.current = newPolylines;

        // B. Fit map bounds directly to the LatLngBounds viewport
        if (route.viewport) {
          map.fitBounds(route.viewport);
        }
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        // Keep lastFetchedKeyRef latched -- NEVER auto-retry inside catch
        if (inFlightRef.current?.key === requestKey) {
          inFlightRef.current = null;
        }
        lastFetchedKeyRef.current = requestKey;
        console.error('Route computation failed:', error);
      });

    // 4. Cancel in-flight request on dependency change
    return () => {
      cancelled = true;
    };
  }, [routesLib, map, originLat, originLng, destLat, destLng, travelMode]);

  // 5. Remove polylines on component unmount
  useEffect(() => {
    return () => {
      polylinesRef.current.forEach(p => p.setMap(null));
      polylinesRef.current = [];
    };
  }, []);

  return null;
};
```

## 4. REST API Schema Casing Nuance and Structure (Context Only)

Although the Maps JavaScript SDK handles the request translation internally,
developers must understand the strict casing differences if they ever need to
debug the raw REST payload or use another language outside the SDK.

### Routes API v2 Input Structure Comparison

Parameter              | Maps JS SDK Wrapper (`computeRoutes`)                | Direct REST API Payload (`computeRoutes` JSON)                                        | Notes
:--------------------- | :--------------------------------------------------- | :------------------------------------------------------------------------------------ | :----
**Origin/Destination** | Uses flat `LatLngLiteral`: `{ lat: 53.5, lng: 9.9 }` | Uses nested structure: `{ location: { latLng: { latitude: 53.5, longitude: 9.9 } } }` | SDK simplifies coordinate input.
**Travel Mode**        | Uses SDK Enum: `TravelMode.TRANSIT`                  | Uses UPPERCASE String: `"TRANSIT"`                                                    |
**Departure Time**     | Uses JavaScript `Date` object                        | Uses RFC 3339 String: `"2025-10-21T15:00:00Z"`                                        |
**Avoid Tolls**        | Uses boolean (e.g., `avoidTolls: true`)              | Must be nested inside `routeModifiers`: `{ routeModifiers: { avoidTolls: true } }`    | REST requires strict nesting for options.

### REST Payload Example (Nested Structure)

The direct REST request requires fully nested parameters, contrasting with the
simplified structure used by the SDK:

```json
// Example of the raw JSON body required by routes.googleapis.com
{
  "origin": {
    "location": { "latLng": { "latitude": 53.588241, "longitude": 9.9004303 } }
  },
  "destination": {
    "location": { "latLng": { "latitude": 52.52967, "longitude": 13.43765 } }
  },
  "travelMode": "TRANSIT",
  "routingPreference": "TRAFFIC_AWARE",
  "departureTime": "2025-10-21T15:00:00Z",
  "routeModifiers": {
    "avoidTolls": true
  }
}
```

**Best Practice Summary:** Always use the Maps JS SDK wrappers
(`Route.computeRoutes`) to automatically handle the casing, nesting, CORS
authorization, and coordinate transformation between the flat JavaScript objects
and the strict REST schema.
