import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import { expect, it, vi } from 'vitest';
import { writeInstagramResponse } from './instagram-node-writer';

it('closes on the hard deadline with an accepted segment blocked on drain and a pending renewal', async () => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'],
  });
  const output = Object.assign(new EventEmitter(), {
    destroyed: false,
    writableEnded: false,
    writableLength: 0,
    setHeader: vi.fn(),
    writeHead: vi.fn(),
    write: vi.fn(),
    destroy() {
      output.destroyed = true;
      output.emit('close');
    },
  });
  const cancel = vi.fn();
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(4));
    },
    cancel,
  });
  let releaseRenewal: ((value: boolean) => void) | undefined;
  const handoff = vi
    .fn()
    .mockImplementationOnce(async (accept: () => boolean) => accept())
    .mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          releaseRenewal = resolve;
        }),
    );
  try {
    const response = writeInstagramResponse(
      new Response(source),
      output as unknown as ServerResponse,
      handoff,
    );
    await vi.advanceTimersByTimeAsync(999);
    expect(output.write).toHaveBeenCalledTimes(1);
    expect(output.destroyed).toBe(false);
    expect(releaseRenewal).toBeTypeOf('function');
    await vi.advanceTimersByTimeAsync(1);
    expect(output.destroyed).toBe(true);
    expect(cancel).toHaveBeenCalledOnce();
    expect(output.write).toHaveBeenCalledTimes(1);
    releaseRenewal?.(false);
    await response;
  } finally {
    vi.useRealTimers();
  }
});
