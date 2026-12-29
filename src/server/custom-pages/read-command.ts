import { PageCommandError } from './commands';

const MAX_COMMAND_BYTES = 65_536;

export async function readPageCommand(request: Request): Promise<unknown> {
  if (request.headers.get('content-type')?.split(';', 1)[0]?.trim() !== 'application/json')
    throw new PageCommandError('expected_json', 415);
  if (!request.body) throw new PageCommandError('invalid_command', 400);
  const reader = request.body.getReader();
  const bytes = new Uint8Array(MAX_COMMAND_BYTES);
  let offset = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (offset + chunk.value.length > MAX_COMMAND_BYTES) {
        void reader.cancel().catch(() => {});
        throw new PageCommandError('command_too_large', 413);
      }
      bytes.set(chunk.value, offset);
      offset += chunk.value.length;
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset)));
  } catch (cause) {
    if (cause instanceof PageCommandError) throw cause;
    throw new PageCommandError('invalid_command', 400);
  } finally {
    reader.releaseLock();
  }
}
