/**
 * bun run ops:spec204-shadow <command> --manifest <file> --destinations <file> [--export <file>]...
 * Commands: provision | run | compare | stop | discard | expire | status. See README.md.
 * stdout: one JSON result line; stderr: counts and codes only; exit 0/1/2 as in the README.
 */
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { MAX_INPUT_BYTES } from './contract';
import { COMMANDS, runJob, type Command } from './job';

function readInput(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_INPUT_BYTES) throw new Error('input-file');
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function main(argv: string[]): Promise<number> | number {
  const [command, ...rest] = argv;
  const flags: Record<string, string[]> = {
    '--manifest': [],
    '--destinations': [],
    '--export': [],
  };
  for (let i = 0; i < rest.length; i += 2) {
    const values = flags[rest[i]];
    if (!values || rest[i + 1] === undefined) return usage();
    values.push(rest[i + 1]);
  }
  if (
    !COMMANDS.includes(command as Command) ||
    flags['--manifest'].length !== 1 ||
    flags['--destinations'].length !== 1
  )
    return usage();
  let texts: { manifest: string; registry: string; exports: string[] };
  try {
    texts = {
      manifest: readInput(flags['--manifest'][0]),
      registry: readInput(flags['--destinations'][0]),
      exports: flags['--export'].map(readInput),
    };
  } catch {
    process.stderr.write('spec204-shadow-compare input-file\n');
    return 2;
  }
  return runJob({
    command: command as Command,
    manifestText: texts.manifest,
    registryText: texts.registry,
    exportTexts: texts.exports,
    env: process.env,
  }).then((result) => {
    process.stdout.write(
      `${JSON.stringify({ code: result.code, exitCode: result.exitCode, reasons: result.reasons })}\n`,
    );
    process.stderr.write(`${result.summary}\n`);
    return result.exitCode;
  });
}

function usage(): number {
  process.stderr.write(
    `usage: ops:spec204-shadow <${COMMANDS.join('|')}> --manifest <file> --destinations <file> [--export <file>]...\n`,
  );
  return 2;
}

// TODO(handoff): the spec also limits the job's network to the candidate and receipt stores; that is
// host/network policy for the run environment, not enforced here. minion-meta proposals/2026-12-14-spec204-shadow-compare-open-items.md
// A driver fault outside a query promise, thrown or rejected, must still end with a bounded code,
// not a trace that can carry host:port.
const internalError = () => {
  process.stderr.write('spec204-shadow-compare internal-error\n');
  process.exit(2);
};
process.on('uncaughtException', internalError);
process.on('unhandledRejection', internalError);
process.exitCode = await main(process.argv.slice(2));
