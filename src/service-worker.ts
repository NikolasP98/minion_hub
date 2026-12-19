/// <reference lib="webworker" />
import { build, version } from '$service-worker';

const worker = self as unknown as ServiceWorkerGlobalScope;
const prefix = 'minion-hub-offline-';
const cacheName = `${prefix}${version}`;
const fallback = '/offline.html';
// Only content-addressed application assets are eligible. Never cache HTML,
// API data, version.json, redirects, or the route data protocol.
const immutable = new Set(
  build.filter((path) => path.startsWith('/_app/immutable/') && !path.endsWith('.html')),
);

const offlinePage = async () =>
  (await (await caches.open(cacheName)).match(fallback)) ??
  new Response('Offline', { status: 503 });

/**
 * Documents stream through the worker, and fetch() resolves on the headers. A
 * server that dies mid-response would hand the browser an errored body: Firefox
 * shows a blank Quirks-mode page ("A ServiceWorker intercepted the request and
 * encountered an unexpected error"). End the stream instead: bytes already
 * shown stay; a document with nothing shown yet becomes the fallback page,
 * which retries on its own.
 */
function guardDocument(response: Response): Response {
  if (!response.body) return response;
  const reader = response.body.getReader();
  let shown = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) return controller.close();
        shown ||= value.byteLength > 0;
        controller.enqueue(value);
      } catch {
        if (!shown) controller.enqueue(new Uint8Array(await (await offlinePage()).arrayBuffer()));
        controller.close();
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return new Response(body, response);
}

worker.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(cacheName);
      const response = await fetch(fallback, { cache: 'no-store', credentials: 'omit' });
      if (!response.ok || response.redirected) throw new Error('Offline document unavailable');
      await cache.put(fallback, response);
      // Cache assets lazily: preloading every module would undo the boot diet.
      await worker.skipWaiting();
    })(),
  );
});

worker.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) {
        if (name.startsWith(prefix) && name !== cacheName) await caches.delete(name);
      }
      await worker.clients.claim();
    })(),
  );
});

worker.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (
    request.method !== 'GET' ||
    url.origin !== worker.location.origin ||
    url.pathname === '/api' ||
    url.pathname.startsWith('/api/')
  )
    return;
  if (request.mode === 'navigate') {
    event.respondWith(fetch(request, { cache: 'no-store' }).then(guardDocument, offlinePage));
    return;
  }
  if (!immutable.has(url.pathname) || url.search) return;
  event.respondWith(
    (async () => {
      let cache: Cache | undefined;
      try {
        cache = await caches.open(cacheName);
        const hit = await cache.match(request);
        if (hit) return hit;
      } catch {
        /* Optional cache storage must never break a live asset. */
      }
      const response = await fetch(request);
      if (
        response.ok &&
        !response.redirected &&
        !response.headers.get('content-type')?.includes('text/html')
      ) {
        try {
          await cache?.put(request, response.clone());
        } catch {
          /* Quota/disabled storage: use network response. */
        }
      }
      return response;
    })(),
  );
});
