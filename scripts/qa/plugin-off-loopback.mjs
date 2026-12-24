const originalFetch = globalThis.fetch;
const loopbackHosts = new Set(['127.0.0.1', 'localhost', '[::1]']);

// Vite loads build-tool integrations as well as the outbound-scrubbed Hub.
globalThis.fetch = (input, options) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if ((url.protocol === 'http:' || url.protocol === 'https:') && !loopbackHosts.has(url.hostname)) {
    return Promise.reject(new TypeError('External HTTP is unavailable in this synthetic QA run'));
  }
  return originalFetch(input, options);
};
