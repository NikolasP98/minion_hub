import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';

type OrderedHandoff = (acceptImmediately: () => boolean) => Promise<boolean>;

/** The request stays unsent until a connected socket can accept its first write. */
export async function submitInstagramRequest(
  input: URL,
  init: RequestInit,
  handoff: OrderedHandoff,
): Promise<Response> {
  const tls = input.protocol === 'https:';
  if (!tls && !(input.protocol === 'http:' && input.hostname === '127.0.0.1')) {
    throw new Error('Unsupported Instagram transport destination');
  }
  const request = new Request(input, init);
  const body = request.body ? Buffer.from(await request.arrayBuffer()) : null;
  const headers = Object.fromEntries(request.headers);
  if (body) headers['content-length'] = String(body.length);

  return new Promise<Response>((resolve, reject) => {
    const output = (tls ? httpsRequest : httpRequest)(
      input,
      { method: request.method, headers, agent: false, signal: request.signal },
      (incoming: IncomingMessage) => {
        const responseHeaders = new Headers();
        for (const [name, values] of Object.entries(incoming.headers)) {
          for (const value of Array.isArray(values) ? values : [values]) {
            if (value !== undefined) responseHeaders.append(name, value);
          }
        }
        const status = incoming.statusCode ?? 500;
        const hasBody = request.method !== 'HEAD' && ![204, 205, 304].includes(status);
        if (!hasBody) incoming.resume();
        // Node exposes the same runtime Web Stream under its own type declaration.
        const stream = hasBody
          ? (Readable.toWeb(incoming) as unknown as ReadableStream<Uint8Array>)
          : null;
        resolve(
          new Response(stream, {
            status,
            headers: responseHeaders,
          }),
        );
      },
    );
    output.once('error', reject);
    output.once('socket', (socket) => {
      // A fresh socket avoids reuse, pipelining and delayed Agent dispatch.
      // Wait for TCP and, for https, TLS readiness before entering the gate.
      socket.once(tls ? 'secureConnect' : 'connect', () => {
        void handoff(() => {
          if (request.signal.aborted || !socket.writable || socket.destroyed || output.destroyed) {
            return false;
          }
          output.end(body ?? undefined);
          return true;
        }).then(
          (accepted) => {
            if (!accepted) output.destroy(new Error('Instagram request unavailable'));
          },
          (cause: unknown) => {
            output.destroy(new Error('Instagram request unavailable', { cause }));
          },
        );
      });
    });
  });
}
