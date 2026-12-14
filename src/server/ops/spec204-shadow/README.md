# spec204-shadow-compare

Operator job for spec 204 slice 2, step 2.1 (minion-meta `specs/204-gateway-replica-parity/spec.md`, "Shadow storage and comparison receipt"). It writes an isolated candidate copy of approved Gateway exports and compares it. Serving reads and existing writers keep their authority. The job never writes canonical Hub rows, never calls a Gateway and is never mounted as serving state.

```text
approved immutable export → pure normalization → candidate transaction → comparison → private receipt
```

Normalization is the Hub's own channel mapping in `src/server/services/channel-projection.ts`: the importer's `gatewayConfigToChannelRows` and the hydration route's `toResolvedChannels`. The job's import closure is `node:*`, `postgres` and that module, and `contract.test.ts` checks it.

## Commands

```sh
bun run ops:spec204-shadow <command> --manifest manifest.json --destinations destinations.json [--export export.json]...
```

| Command     | Effect                                                                                                                                                                              |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provision` | On an operator-created, marked candidate database: creates the candidate tables, grants the run role select/insert/update only and sets the role's validity to the manifest expiry. |
| `run`       | Replays each approved export into the candidate (one transaction per store snapshot), compares, and writes the receipt.                                                             |
| `compare`   | Compares without writing and writes the receipt.                                                                                                                                    |
| `stop`      | Records `stop.json`, ends the run role's logins, cancels its running statement and revokes its writes.                                                                              |
| `discard`   | Records `discard.json`, then does what `stop` does and also drops the candidate data.                                                                                               |
| `expire`    | After `expiresAt`: records `expired.json` and does what `discard` does.                                                                                                             |
| `status`    | Prints whether the receipt can count toward the next gate.                                                                                                                          |

stdout prints one JSON result line. stderr prints counts and codes only. Exit `0` means complete, `1` means findings and `2` means refused, invalid or a candidate failure.

## Inputs

- **Manifest**: run identity (`cohort`, `runId`), the destination ID, exact Hub and Gateway revisions, the logical binding revision, approved source stores and orgs, and the sha256 of every approved export. It also holds the evidence window and `expiresAt`. See `fixture.ts` for the shape.
- **Destinations**: the operator-installed registry. It maps a destination ID to environment variable _names_ for the run-role and admin URLs, the run role and an absolute receipt root. The job accepts only IDs in the fixed allowlist in `contract.ts`. It refuses a missing, unknown or canonical destination, a canonical connection variable or a database outside `spec204_shadow_*` before it opens any connection. After connecting, it also checks the database marker `spec204-shadow-candidate:v1`.
- **Exports**: `spec204-source-export` v1 files, one per source store snapshot. An export is admitted only if its exact bytes match an approved sha256. Its sha256 is the source revision. Candidate keys are `(source store, type/account)`, so equal legacy keys in two stores never collide.
- **`SPEC204_SHADOW_ALIAS_KEY`**: 32–64 bytes of hex used to compute the receipt's org and record aliases. Never store it with the receipt.

## Receipt

The receipt is written to `<receiptRoot>/spec204/shadow/<cohort>/<run-id>/receipt.json` with mode 0600. Every record has one of four dispositions:

- `missing`: the candidate lacks the record, or the candidate could not be read.
- `stale`: the candidate revision differs from the source, or the export is older than the evidence window.
- `divergent`: the resolved state differs at the same revision.
- `complete`: the resolved state agrees at the source revision. A tombstone the candidate agrees with is also complete.

Accounts with missing or shared ownership are quarantined and block eligibility. Accounts owned by an org outside the manifest are listed as excluded. `status` treats a receipt as eligible only when it is `complete`, unexpired and has no stop, discard or expiry record.

## Proof

- `src/server/ops/spec204-shadow/contract.test.ts` runs in the ordinary unit suite.
- `src/server/ops/spec204-shadow/shadow.sql.integration.test.ts` runs in the `jobs` native PostgreSQL lane on a disposable loopback server.
