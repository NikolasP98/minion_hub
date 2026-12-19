import type { ServerResponse } from 'node:http';

type OrderedHandoff = (acceptImmediately: () => boolean) => Promise<boolean>;
const segmentBytes = 64 * 1024;
const authorityDeadlineMs = 1_000;

/** Give each segment to Node's actual HTTP writer under the same gate as Off. */
export async function writeInstagramResponse(
  response: Response,
  output: ServerResponse,
  handoff: OrderedHandoff,
  clearOAuthCookieOnFailure = false,
): Promise<void> {
  const reader = response.body?.getReader();
  let lastChecked = performance.now();
  let checking = false;
  let closed = false;
  let sentHeaders = false;
  let watchdog: ReturnType<typeof setTimeout>;

  function cancelSource() {
    closed = true;
    clearTimeout(watchdog);
    void reader?.cancel().catch(() => {});
  }

  function unavailable() {
    cancelSource();
    if (output.destroyed || output.writableEnded) return;
    if (sentHeaders) {
      output.destroy();
      return;
    }
    for (const name of output.getHeaderNames()) output.removeHeader(name);
    if (clearOAuthCookieOnFailure) {
      const cleared = response.headers
        .getSetCookie()
        .filter(
          (cookie) =>
            /^meta_ig_oauth_state=;/.test(cookie) && /(?:^|;)\s*Max-Age=0(?:;|$)/i.test(cookie),
        );
      if (cleared.length) output.setHeader('set-cookie', cleared);
    }
    output.writeHead(404, { 'cache-control': 'private, no-store' }).end();
  }

  async function check(accept: () => boolean): Promise<boolean> {
    if (closed || performance.now() - lastChecked >= authorityDeadlineMs) return false;
    const accepted = await handoff(() => {
      if (closed || performance.now() - lastChecked >= authorityDeadlineMs) return false;
      if (!accept()) return false;
      lastChecked = performance.now();
      clearTimeout(watchdog);
      watchdog = setTimeout(unavailable, authorityDeadlineMs);
      return true;
    });
    return accepted;
  }

  watchdog = setTimeout(unavailable, authorityDeadlineMs);
  output.once('close', cancelSource);
  const deadline = setInterval(() => {
    if (performance.now() - lastChecked >= authorityDeadlineMs) {
      unavailable();
    } else if (!checking && !closed) {
      checking = true;
      void check(() => true)
        .then((current) => {
          if (!current) unavailable();
        }, unavailable)
        .finally(() => {
          checking = false;
        });
    }
  }, 250);

  function writeHeaders() {
    if (sentHeaders) return;
    for (const [name, value] of response.headers) {
      if (name !== 'set-cookie') output.setHeader(name, value);
    }
    const cookies = response.headers.getSetCookie();
    if (cookies.length) output.setHeader('set-cookie', cookies);
    output.setHeader('cache-control', 'private, no-store');
    output.writeHead(response.status);
    sentHeaders = true;
  }

  async function segment(bytes: Uint8Array): Promise<boolean> {
    let finishWrite: () => void = () => {};
    const writeFinished = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });
    output.once('close', finishWrite);
    try {
      const accepted = await check(() => {
        if (output.destroyed || output.writableEnded || output.writableLength > 0) return false;
        writeHeaders();
        output.write(bytes, finishWrite);
        return true;
      });
      if (accepted) await writeFinished;
      return accepted;
    } finally {
      output.off('close', finishWrite);
    }
  }

  try {
    while (reader && !closed) {
      const { value, done } = await reader.read();
      if (done) break;
      for (let offset = 0; offset < value.byteLength; offset += segmentBytes) {
        if (!(await segment(value.subarray(offset, offset + segmentBytes)))) {
          unavailable();
          return;
        }
      }
    }
    if (
      !closed &&
      !(await check(() => {
        if (output.destroyed || output.writableEnded) return false;
        writeHeaders();
        output.end();
        return true;
      }))
    )
      unavailable();
  } catch {
    unavailable();
  } finally {
    clearInterval(deadline);
    clearTimeout(watchdog);
    output.off('close', cancelSource);
  }
}
