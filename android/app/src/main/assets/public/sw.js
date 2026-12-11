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
define(['./workbox-afac4cd2'], (function (workbox) { 'use strict';

  self.skipWaiting();
  workbox.clientsClaim();
  /**
   * The precacheAndRoute() method efficiently caches and responds to
   * requests for URLs in the manifest.
   * See https://goo.gl/S9QRab
   */
  workbox.precacheAndRoute([{
    "url": "pwa-maskable-512x512.png",
    "revision": "da6a4529e6bd8987c9c8180842408706"
  }, {
    "url": "pwa-512x512.png",
    "revision": "bc4a3bca2fd76d7185d0861c5e735045"
  }, {
    "url": "pwa-192x192.png",
    "revision": "e10427ba70d587178983aaec3e420816"
  }, {
    "url": "index.html",
    "revision": "f3883a2d5ee134be086602f62c82f3e3"
  }, {
    "url": "icon.svg",
    "revision": "52ad1bd5d81477a52f6393ca9817fdcd"
  }, {
    "url": "favicon.ico",
    "revision": "bb636d9d8922d7e19224ee902fd7f25b"
  }, {
    "url": "apple-touch-icon.png",
    "revision": "885aae2e81bbb6b6ece7ef9683a028bd"
  }, {
    "url": "assets/workbox-window.prod.es5-Bd17z0YL.js",
    "revision": null
  }, {
    "url": "assets/web-1jFZxDEP.js",
    "revision": null
  }, {
    "url": "assets/index-DldoHMZN.js",
    "revision": null
  }, {
    "url": "assets/index-D_Q8ALXe.css",
    "revision": null
  }, {
    "url": "apple-touch-icon.png",
    "revision": "885aae2e81bbb6b6ece7ef9683a028bd"
  }, {
    "url": "icon.svg",
    "revision": "52ad1bd5d81477a52f6393ca9817fdcd"
  }, {
    "url": "pwa-192x192.png",
    "revision": "e10427ba70d587178983aaec3e420816"
  }, {
    "url": "pwa-512x512.png",
    "revision": "bc4a3bca2fd76d7185d0861c5e735045"
  }, {
    "url": "pwa-maskable-512x512.png",
    "revision": "da6a4529e6bd8987c9c8180842408706"
  }, {
    "url": "manifest.webmanifest",
    "revision": "bf8e1e15fb876bd41bb38eae8e52322b"
  }], {});
  workbox.cleanupOutdatedCaches();
  workbox.registerRoute(new workbox.NavigationRoute(workbox.createHandlerBoundToURL("index.html"), {
    denylist: [/^\/api\//]
  }));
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
  workbox.registerRoute(/\/api\/tiles\/nlsc\/.*/i, new workbox.CacheFirst({
    "cacheName": "nlsc-map-tiles-cache",
    plugins: [new workbox.ExpirationPlugin({
      maxEntries: 400,
      maxAgeSeconds: 604800
    }), new workbox.CacheableResponsePlugin({
      statuses: [0, 200]
    })]
  }), 'GET');

}));
