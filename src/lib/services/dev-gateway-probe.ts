export interface DevGatewayStatus {
  answers: boolean;
  version?: string;
}

/** Read the unauthenticated gateway challenge from the user's network. */
export function probeDevGateway(url: string, signal: AbortSignal): Promise<DevGatewayStatus> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve({ answers: false });
    let socket: WebSocket;
    try {
      socket = new WebSocket(url.replace(/^http/, 'ws'));
    } catch {
      return resolve({ answers: false });
    }
    const finish = (status: DevGatewayStatus) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', failed);
      socket.onmessage = socket.onerror = socket.onclose = null;
      socket.close();
      resolve(status);
    };
    const failed = () => finish({ answers: false });
    const timer = setTimeout(failed, 4_000);
    signal.addEventListener('abort', failed, { once: true });
    socket.onerror = socket.onclose = failed;
    socket.onmessage = ({ data }) => {
      if (typeof data !== 'string') return;
      try {
        const frame = JSON.parse(data);
        if (frame.type !== 'event' || frame.event !== 'connect.challenge') return;
        const version = frame.payload?.version;
        finish({
          answers: true,
          version: typeof version === 'string' ? version.slice(0, 64) : undefined,
        });
      } catch {
        failed();
      }
    };
  });
}
