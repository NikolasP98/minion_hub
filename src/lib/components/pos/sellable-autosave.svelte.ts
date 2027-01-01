import { onDestroy } from 'svelte';
import * as m from '$lib/paraglide/messages';
import { tryUseActions } from '$lib/services/actions/context';
import type { SaveStatus } from '$lib/records/save-status.svelte';
import { toastError } from '$lib/state/ui/toast.svelte';

type Shown = { productId: string; name: string } | null | undefined;

/**
 * Autosave for the sellable editor. The edit route reuses the editor across products, and the
 * record peek remounts it per record over one shared status: both count as a switch. On a switch
 * the status is reset (the previous product's saves no longer speak for this page), a save still
 * queued for the previous product is sent to it with its queue-time payload, and a failure for
 * it shows a toast naming it.
 * Call during component init.
 */
export function createSellableAutosave(
  saveStatus: () => SaveStatus | undefined,
  shown: () => Shown,
) {
  const actions = tryUseActions();
  let switches = 0;
  let shownId: string | undefined;
  $effect(() => {
    const id = shown()?.productId;
    if (shownId !== undefined && id !== shownId) {
      switches++;
      saveStatus()?.reset();
    }
    shownId = id;
  });
  onDestroy(() => {
    switches++;
    saveStatus()?.reset();
  });

  /**
   * `write` is the save with its payload captured now; a run retired by a switch sends it.
   * `current`, when given, runs instead while the editor still shows this product: it may read
   * the form at run time and roll it back, guarded by `isCurrent`.
   */
  return function autosave(
    write: () => Promise<unknown>,
    current?: (isCurrent: () => boolean) => Promise<unknown>,
  ): void {
    const status = saveStatus();
    const record = shown();
    if (!status || !record) return;
    const { name } = record;
    const scope = actions?.scopeVersion;
    const at = switches;
    const isCurrent = () => switches === at;
    let settled = false;
    const run = async () => {
      await (current ? current(isCurrent) : write());
      settled = true;
    };
    const retired = async () => {
      if (actions?.scopeVersion !== scope) return; // another org: nothing is sent
      await write();
      settled = true;
    };
    void status.run(run, { isCurrent, retired }).catch((e) => {
      // After a switch this save has no status bar: name its product in a toast.
      if (settled || switches === at || actions?.scopeVersion !== scope) return;
      toastError(
        m.pos_catalog_changes_not_saved({ name }),
        e instanceof Error ? e.message : String(e),
      );
    });
  };
}
