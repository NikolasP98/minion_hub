import type postgres from 'postgres';
import { matrixUuid } from './ids';

export const INSTAGRAM_ALPHA = matrixUuid('instagram-preferences.org.alpha');
export const INSTAGRAM_BETA = matrixUuid('instagram-preferences.org.beta');

/** The disposable sync runner starts the selected cohort with empty checkpoints.
 * Preserve existing fixtures unless the caller explicitly requests a reset. */
export async function resetInstagramTargetProgress(sql: ReturnType<typeof postgres>) {
  const [database] = await sql`
    select shobj_description(oid, 'pg_database') as marker from pg_database
    where datname = current_database()
  `;
  if (database?.marker !== 'minion-hub-qa:v1') throw new Error('Expected marked QA database');
  await sql`
    delete from public.meta_sync_target_progress where org_id in (${INSTAGRAM_ALPHA}, ${INSTAGRAM_BETA})
  `;
}

/** Provision only after the caller establishes an isolated stack and attests the two artifacts. */
export async function seedInstagramPreferences(
  sql: ReturnType<typeof postgres>,
  artifacts: { hub: string; worker: string },
  qualifiedUntil: Date,
): Promise<void> {
  const expiry = qualifiedUntil.toISOString();
  await sql`
    insert into public.hub_instagram_preferences
      (org_id, receipt_id, hub_artifact, worker_artifact, qualified_until)
    values
      (${INSTAGRAM_ALPHA}, 'qa-instagram-alpha', ${artifacts.hub}, ${artifacts.worker}, ${expiry}::timestamptz),
      (${INSTAGRAM_BETA}, 'qa-instagram-beta', ${artifacts.hub}, ${artifacts.worker}, ${expiry}::timestamptz)
    on conflict (org_id) do nothing
  `;
}
