import { EventEmitter } from 'node:events';
import postgres from 'postgres';
import { describe, expect, test, vi } from 'vitest';

vi.mock('$env/dynamic/private', () => ({ env: {} }));
vi.mock('$app/environment', () => ({ dev: false }));

const { PG_WIRE_OPTIONS } = await import('./pg-pool');

/**
 * Just enough of a Postgres backend for the patched postgres.js: trust auth,
 * the extended protocol, one text column per row. It answers each
 * Sync-terminated query a few ms later and records how many were in flight at
 * once on this connection. More than one is a pipeline, which Supavisor's
 * transaction mode does not keep on one backend (prod: rows with another
 * query's columns, stranded queries, wedged pools).
 */
class FakeBackend extends EventEmitter {
  readyState = 'open';
  inFlight = 0;
  maxInFlight = 0;
  private inTransaction = false;
  private pending: Buffer[] = [];
  private buffer = Buffer.alloc(0);
  private started = false;

  write(chunk: Buffer, callback?: () => void) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    this.drain();
    callback?.();
    return true;
  }
  setKeepAlive() {}
  end() {
    this.destroy();
  }
  destroy() {
    this.readyState = 'closed';
    queueMicrotask(() => this.emit('close'));
  }

  private send(type: string, body: Buffer = Buffer.alloc(0)) {
    const header = Buffer.alloc(5);
    header.write(type, 0);
    header.writeInt32BE(body.length + 4, 1);
    return Buffer.concat([header, body]);
  }

  private drain() {
    if (!this.started) {
      if (this.buffer.length < 4 || this.buffer.length < this.buffer.readInt32BE(0)) return;
      this.buffer = this.buffer.subarray(this.buffer.readInt32BE(0));
      this.started = true;
      const ok = Buffer.alloc(4); // AuthenticationOk
      queueMicrotask(() =>
        this.emit('data', Buffer.concat([this.send('R', ok), this.send('Z', Buffer.from('I'))])),
      );
    }
    while (this.buffer.length >= 5 && this.buffer.length >= this.buffer.readInt32BE(1) + 1) {
      const length = this.buffer.readInt32BE(1) + 1;
      const message = this.buffer.subarray(0, length);
      this.buffer = this.buffer.subarray(length);
      if (message[0] === 0x58) return this.destroy(); // X Terminate
      this.pending.push(message);
      // S Sync ends one extended query; Q is a whole simple query (sql.begin's BEGIN).
      if (message[0] === 0x53 || message[0] === 0x51) this.answer(this.pending.splice(0));
    }
  }

  private answer(messages: Buffer[]) {
    this.inFlight += 1;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    const parse = messages.find((m) => m[0] === 0x50 || m[0] === 0x51);
    const fields = parse ? parse.toString('utf8', 5).split('\0') : [];
    const text = (parse?.[0] === 0x51 ? fields[0] : (fields[1] ?? '')).trim().toLowerCase();
    const command = text.startsWith('begin') ? 'BEGIN' : text.startsWith('commit') ? 'COMMIT' : '';
    if (command === 'BEGIN') this.inTransaction = true;
    if (command === 'COMMIT') this.inTransaction = false;
    const column = Buffer.concat([Buffer.from('v\0'), Buffer.alloc(18)]);
    column.writeUInt32BE(25, 8); // text
    const rowDescription = Buffer.concat([Buffer.from([0, 1]), column]);
    const dataRow = Buffer.concat([Buffer.from([0, 1, 0, 0, 0, 2]), Buffer.from('ok')]);
    const replies: Buffer[] = [];
    for (const m of messages) {
      const type = String.fromCharCode(m[0]);
      if (type === 'P') replies.push(this.send('1'));
      if (type === 'D') {
        replies.push(this.send('t', Buffer.from([0, 0])));
        replies.push(command ? this.send('n') : this.send('T', rowDescription));
      }
      if (type === 'B') replies.push(this.send('2'));
      if (type === 'E') {
        if (!command) replies.push(this.send('D', dataRow));
        replies.push(this.send('C', Buffer.from(`${command || 'SELECT 1'}\0`)));
      }
      if (type === 'Q') replies.push(this.send('C', Buffer.from(`${command || 'SELECT 1'}\0`)));
      if (type === 'S' || type === 'Q')
        replies.push(this.send('Z', Buffer.from(this.inTransaction ? 'T' : 'I')));
    }
    setTimeout(() => {
      this.inFlight -= 1;
      if (this.readyState === 'open') this.emit('data', Buffer.concat(replies));
    }, 3);
  }
}

function client(options: Partial<postgres.Options<Record<string, postgres.PostgresType>>>) {
  const backends: FakeBackend[] = [];
  // `socket` is a runtime option postgres.js reads but does not declare in its types.
  const withSocket = {
    host: 'fake-pooler',
    max: 2,
    ...options,
    socket: () => {
      const backend = new FakeBackend();
      backends.push(backend);
      return backend;
    },
  };
  const sql = postgres(withSocket);
  return { sql, backends };
}

async function burst(sql: postgres.Sql) {
  const rows = await Promise.all(
    Array.from({ length: 20 }, (_, i) => sql.unsafe('select $1::text as v', [String(i)])),
  );
  const transaction = await sql.begin(async (tx) => {
    await tx.unsafe('select $1::text as v', ['in tx']);
    return 'committed';
  });
  return { rows, transaction };
}

describe('Hub pool wire options', () => {
  test('one query in flight per pooler connection, and sql.begin still works', async () => {
    const { sql, backends } = client(PG_WIRE_OPTIONS);
    const { rows, transaction } = await burst(sql);
    await sql.end({ timeout: 1 });
    expect(rows.every((r) => r[0]?.v === 'ok')).toBe(true);
    expect(transaction).toBe('committed');
    expect(Math.max(...backends.map((b) => b.maxInFlight))).toBe(1);
  });

  test('control: without max_pipeline the patched library pipelines (what prod ran)', async () => {
    const { max_pipeline: _unused, ...withoutLimit } = PG_WIRE_OPTIONS;
    const { sql, backends } = client(withoutLimit);
    await burst(sql);
    await sql.end({ timeout: 1 });
    expect(Math.max(...backends.map((b) => b.maxInFlight))).toBeGreaterThan(1);
  });
});
