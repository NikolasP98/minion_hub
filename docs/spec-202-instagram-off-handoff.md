# Spec 202 Instagram Off handoff

Hub draft [#854](https://github.com/NikolasP98/minion_hub/pull/854) implements the disposable Hub-only Instagram Off slice approved in [Spec 202](https://github.com/NikolasP98/minion-meta/tree/8e8e201a7308ccb6f08c436ba48ca7cfb44e2d81/specs/202-meta-capability-controls). The same setting stays separate from Ads, Messenger and QR-linked WhatsApp. The QR witness uses the recorded #853 pin `87947a9ac1cf25aa0d9002619f28973fad94d8db` in a separate Node build. The standalone draft has no dependency on that branch.

## Scoped sync contract

Manual Sync now and scheduled sync check eligible selected assets and their owning credentials before adding work. The worker repeats that decision under the preference lock before claiming an existing job. The org and job kind retain their existing queue and lease. Each scoped claim advances one target. The checkpoint records its exact asset and connection key, credential fingerprint, original date window, continuation, completion watermark and policy revision. The short Instagram write transaction checks the lease, binding and policy revision and commits the page's facts with the checkpoint. A failed or stale attempt does not advance it. An expired or invalid continuation restarts from its own bounded window. Replayed facts use the existing deduplicating keys.

The tick schedules and evaluates each eligible target independently. A recent Facebook or Messenger completion cannot satisfy the restored Instagram target's revision. A paused target stays outside scheduler health while Off. A scoped tail tick can advance up to four targets in separate claims. The unadmitted path uses the existing queue and positional cursors.

Run focused checks with `bunx vitest run src/server/services/meta/meta-sync-targets.test.ts src/server/services/meta/meta-sync.service.test.ts src/routes/api/meta/sync/tick/server.test.ts`. The end-to-end witness requires the isolated Node writer, a separate worker from the same build, the loopback provider doubles and real signed-in QA users. Record exact standalone and combined ancestry separately and retain provider receipts and PostgreSQL snapshots. A useful restart witness holds an Instagram provider response while a second client attempts the same job, saves Off, verifies the log and checkpoint, completes the Facebook sibling, saves On, and restarts the worker between two committed Instagram pages.

## Open qualification

- Complete the remaining derived CRM, assistant, POS, attachment and client replay cases in QA-1 through QA-5. The signed-in evidence is scoped to the surfaces and effects it exercises.
- Qualify exact Page-linked Instagram and multi-owner grants, OAuth and refresh, retries and redirects, creative/mirror/outbox publication, and the wider Gateway configuration and account inventory. Validate checkpoint lifecycle and load for any broader cohort. The scoped IG Login media endpoint is cursor-based and provides no date filter.
- The pre-guard worker exclusion requires the separate database login and explicit `CONNECT` denial. After a database or cluster restore, reapply that access provisioner and verify both connection denial and the absence of old active sessions before enrollment. An emergency app rollback must retain the guard or deny Instagram for enrolled organizations.
- Keep production unenrolled while the Vercel accepting writer, external worker provisioning and independent review remain open. WhatsApp Business Cloud needs its own provider and ownership qualification. QR-linked WhatsApp uses the separately pinned fixture.
