/**
 * Which database a local Hub process talks to (item 185, owner 19 Dec 2026:
 * "Yes, local by default").
 *
 * A developer's `.env.local` (or the `minion` CLI's Infisical merge) holds the
 * production backend, so before this guard a plain `bun run dev`, a Playwright
 * `webServer` or a unit test run read production. Local is now the default:
 * any non-local value needs `HUB_DB_TARGET=prod`, which prints a warning.
 *
 * Pure: reads only the env object it is given; opens no connection.
 */
import { isLoopbackHostname, redactUrl } from './backend';

/** The backend endpoints a dev server or test process can read data from. */
export const DB_TARGET_ENV_KEYS = [
  'SUPABASE_DB_URL',
  'PUBLIC_SUPABASE_URL',
  'TURSO_DB_URL',
] as const;

export const DB_TARGET_OPT_IN = 'HUB_DB_TARGET';

function isLocalUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === 'file:' || isLoopbackHostname(url.hostname);
  } catch {
    return false; // unparseable: fail closed
  }
}

/** The backend keys whose value is set and not on this machine. */
export function remoteDbTargetKeys(env: Record<string, string | undefined>): string[] {
  return DB_TARGET_ENV_KEYS.filter((key) => {
    const raw = env[key]?.trim();
    return raw !== undefined && raw !== '' && !isLocalUrl(raw);
  });
}

/**
 * Throws unless every backend key is local, or the caller opted in with
 * `HUB_DB_TARGET=prod` (then prints a loud warning). Returns the target.
 */
export function assertLocalDbTargetOrOptIn(
  env: Record<string, string | undefined>,
  warn: (message: string) => void = console.warn,
): 'local' | 'prod' {
  const remote = remoteDbTargetKeys(env).map(
    (key) => `${key}=${redactUrl(env[key]?.trim() ?? '')}`,
  );
  if (remote.length === 0) return 'local';
  if (env[DB_TARGET_OPT_IN] === 'prod') {
    const bar = '!'.repeat(72);
    warn(
      [
        bar,
        `!! ${DB_TARGET_OPT_IN}=prod: this process reads and writes the PRODUCTION backend.`,
        ...remote.map((entry) => `!!   ${entry}`),
        "!! Only with the owner's OK. Use `bun run dev:local` for the seeded local DB.",
        bar,
      ].join('\n'),
    );
    return 'prod';
  }
  throw new Error(
    [
      `Refusing to start: the resolved env points at a non-local backend:`,
      ...remote.map((entry) => `  ${entry}`),
      'Local development and QA use the seeded local database: run `bun run dev:local`.',
      `To reach production on purpose (owner's OK only), set ${DB_TARGET_OPT_IN}=prod.`,
    ].join('\n'),
  );
}
