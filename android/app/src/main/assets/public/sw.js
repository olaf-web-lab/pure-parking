/**
 * Copyright 2018 Google Inc. All Rights Reserved.
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *     http://www.apache.org/licenses/LICENSE-2.0
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

// If the loader is already loaded, just stop.
if (!self.define) {
  let registry = {};

  // Used for `eval` and `importScripts` where we can't get script URL by other means.
  // In both cases, it's safe to use a global var because those functions are synchronous.
  let nextDefineUri;

  const singleRequire = (uri, parentUri) => {
    uri = new URL(uri + ".js", parentUri).href;
    return registry[uri] || (
      
        new Promise(resolve => {
          if ("document" in self) {
            const script = document.createElement("script");
            script.src = uri;
            script.onload = resolve;
            document.head.appendChild(script);
          } else {
            nextDefineUri = uri;
            importScripts(uri);
            resolve();
          }
        })
      
      .then(() => {
        let promise = registry[uri];
        if (!promise) {
          throw new Error(`Module ${uri} didn’t register its module`);
        }
        return promise;
      })
    );
  };

  self.define = (depsNames, factory) => {
    const uri = nextDefineUri || ("document" in self ? document.currentScript.src : "") || location.href;
    if (registry[uri]) {
      // Module is already loading or loaded.
      return;
    }
    let exports = {};
    const require = depUri => singleRequire(depUri, uri);
    const specialDeps = {
      module: { uri },
      exports,
      require
    };
    registry[uri] = Promise.all(depsNames.map(
      depName => specialDeps[depName] || require(depName)
    )).then(deps => {
      factory(...deps);
      return exports;
    });
  };
}
define(['./workbox-13942bd7'], (function (workbox) { 'use strict';

  self.skipWaiting();
  workbox.clientsClaim();
  /**
   * The precacheAndRoute() method efficiently caches and responds to
   * requests for URLs in the manifest.
   * See https://goo.gl/S9QRab
   */
  workbox.precacheAndRoute([{
    "url": "pwa-maskable-512x512.png",
    "revision": "19b8341a028e82f46abde6d20ce34b77"
  }, {
    "url": "pwa-512x512.png",
    "revision": "716d3f5f8f17b744bc167ed4e9dfcdb5"
  }, {
    "url": "pwa-192x192.png",
    "revision": "09df09a2d296103affb79ecbb1650acf"
  }, {
    "url": "privacy-policy.html",
    "revision": "514e5b20f70b193d092a50931737cee7"
  }, {
    "url": "index.html",
    "revision": "0914be2322e43624b1df49f60ecf7fc4"
  }, {
    "url": "favicon.ico",
    "revision": "bb636d9d8922d7e19224ee902fd7f25b"
  }, {
    "url": "apple-touch-icon.png",
    "revision": "c3b46946b3b9716716f0fbe112eca096"
  }, {
    "url": "assets/workbox-window.prod.es5-Bd17z0YL.js",
    "revision": null
  }, {
    "url": "assets/web-F5PfOwOf.js",
    "revision": null
  }, {
    "url": "assets/web-B8eTEjib.js",
    "revision": null
  }, {
    "url": "assets/index-DS2QH6TX.css",
    "revision": null
  }, {
    "url": "assets/index-Bh0JOzoh.js",
    "revision": null
  }, {
    "url": "apple-touch-icon.png",
    "revision": "c3b46946b3b9716716f0fbe112eca096"
  }, {
    "url": "favicon.ico",
    "revision": "bb636d9d8922d7e19224ee902fd7f25b"
  }, {
    "url": "pwa-192x192.png",
    "revision": "09df09a2d296103affb79ecbb1650acf"
  }, {
    "url": "pwa-512x512.png",
    "revision": "716d3f5f8f17b744bc167ed4e9dfcdb5"
  }, {
    "url": "pwa-maskable-512x512.png",
    "revision": "19b8341a028e82f46abde6d20ce34b77"
  }, {
    "url": "manifest.webmanifest",
    "revision": "c5937cebe0370f801614d839865e36fd"
  }], {});
  workbox.cleanupOutdatedCaches();
  workbox.registerRoute(new workbox.NavigationRoute(workbox.createHandlerBoundToURL("index.html"), {
    denylist: [/^\/api\//, /^\/data\/tdx\//]
  }));
  workbox.registerRoute(/\/data\/tdx\/manifest\.json$/i, new workbox.NetworkFirst({
    "cacheName": "tdx-static-manifest-cache-v1",
    "networkTimeoutSeconds": 4,
    plugins: [new workbox.ExpirationPlugin({
      maxEntries: 5,
      maxAgeSeconds: 86400
    }), new workbox.CacheableResponsePlugin({
      statuses: [200]
    })]
  }), 'GET');
  workbox.registerRoute(/\/data\/tdx\/(?!manifest\.json$).+\.json$/i, new workbox.StaleWhileRevalidate({
    "cacheName": "tdx-static-json-cache-v1",
    plugins: [new workbox.ExpirationPlugin({
      maxEntries: 80,
      maxAgeSeconds: 604800
    }), new workbox.CacheableResponsePlugin({
      statuses: [200]
    })]
  }), 'GET');
  workbox.registerRoute(/^https:\/\/fonts\.googleapis\.com\/.*/i, new workbox.CacheFirst({
    "cacheName": "google-fonts-cache",
    plugins: [new workbox.ExpirationPlugin({
      maxEntries: 10,
      maxAgeSeconds: 31536000
    }), new workbox.CacheableResponsePlugin({
      statuses: [0, 200]
    })]
  }), 'GET');
  workbox.registerRoute(/^https:\/\/fonts\.gstatic\.com\/.*/i, new workbox.CacheFirst({
    "cacheName": "gstatic-fonts-cache",
    plugins: [new workbox.ExpirationPlugin({
      maxEntries: 10,
      maxAgeSeconds: 31536000
    }), new workbox.CacheableResponsePlugin({
      statuses: [0, 200]
    })]
  }), 'GET');
  workbox.registerRoute(/\/api\/tiles\/nlsc\/.*/i, new workbox.NetworkFirst({
    "cacheName": "nlsc-map-tiles-cache-v2",
    "networkTimeoutSeconds": 6,
    plugins: [new workbox.ExpirationPlugin({
      maxEntries: 400,
      maxAgeSeconds: 604800
    }), new workbox.CacheableResponsePlugin({
      statuses: [200]
    })]
  }), 'GET');

}));
