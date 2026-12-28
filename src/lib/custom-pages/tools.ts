import { z } from 'zod';
import { registerTool } from '$lib/assistant/model-context';
import { createPageContextLease } from '$lib/assistant/page-context';
import { mayPublishInvocation } from '$lib/assistant/accepted-runs';
import { isEffectCurrent } from '$lib/assistant/effect-lease';
import { sendPageCommand, CustomPageClientError } from './client';
import {
  customPageDocument,
  documentShape,
  type CustomPageDocument,
  type SavedPage,
} from './document';

export const stageToolName = 'custom_pages.stage';
export interface PageDraft {
  revision: number;
  document: CustomPageDocument;
}

function describe(page: SavedPage): string {
  return (
    'Custom page at version ' +
    page.revision +
    '. Use custom_pages.inspect for the current document and dataset schema. ' +
    'Stage one complete typed document with custom_pages.stage, using a human Apply step. ' +
    'Never run backend actions from a preview.'
  );
}

/** Mounted only on a specific page. Tool calls never choose a tenant/page or commit. */
export function registerCustomPageTools(
  getPage: () => SavedPage,
  stage: (draft: PageDraft) => boolean,
  signal: AbortSignal,
) {
  const lease = createPageContextLease(describe(getPage()));
  const offInspect = registerTool(
    {
      name: 'custom_pages.inspect',
      description:
        'Return the active custom page document and dataset schema allowed to this viewer. No rows.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, untrustedContentHint: true },
      async execute(_input, ctx) {
        if (!ctx.capability || !mayPublishInvocation(ctx.capability, lease.token) || signal.aborted)
          return { error: 'Open a custom page and ask the Hub assistant there.' };
        const page = getPage();
        const response = await fetch('/api/sandbox/datasets', { signal: ctx.signal });
        if (!response.ok) return { error: 'Dataset catalog unavailable.' };
        const catalog: unknown = await response.json();
        if (!isEffectCurrent(ctx) || signal.aborted) return { error: 'Page changed.' };
        return { revision: page.revision, document: page.document, catalog };
      },
    },
    { signal },
  );
  const offStage = registerTool(
    {
      name: stageToolName,
      description:
        'Propose a complete custom page document without saving. Keep existing component IDs and kinds. ' +
        'A Select publishes its value, a Table filterEq reads that Select by componentId, and a Button ' +
        'actionId invokes a declared dataset.read with its Table ID. Use catalog IDs and text columns for filters. ' +
        'Only the person in the Hub can Apply.',
      inputSchema: z.toJSONSchema(documentShape, { io: 'input' }),
      annotations: { untrustedContentHint: true },
      async execute(input, ctx) {
        const capability = ctx.capability;
        if (!capability || !mayPublishInvocation(capability, lease.token) || signal.aborted)
          return { error: 'Open a custom page and ask the Hub assistant there.' };
        const document = customPageDocument.safeParse(input);
        if (!document.success)
          return {
            error: 'Invalid custom page document.',
            field: document.error.issues[0]?.path.join('.'),
          };
        const page = getPage();
        try {
          const result = await sendPageCommand(
            page.id,
            { kind: 'validate', revision: page.revision, document: document.data },
            ctx.signal,
          );
          if (
            result.kind !== 'validated' ||
            signal.aborted ||
            !isEffectCurrent(ctx) ||
            page.id !== getPage().id ||
            page.revision !== getPage().revision ||
            !mayPublishInvocation(capability, lease.token)
          )
            return { error: 'The custom page or assistant turn changed. No draft staged.' };
          if (!stage({ document: result.document, revision: page.revision }))
            return { error: 'Review or discard the open draft before staging another.' };
          return { staged: true, committed: false, revision: page.revision };
        } catch (e) {
          return e instanceof CustomPageClientError
            ? { error: e.code, field: e.field }
            : { error: 'Draft validation did not finish.' };
        }
      },
    },
    { signal },
  );
  return {
    update: () => lease.update(describe(getPage())),
    dispose() {
      offStage();
      offInspect();
      lease.dispose();
    },
  };
}
