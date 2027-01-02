import type { SeedContext } from './db';
import { matrixTextId } from './ids';
import { ORG_BUSINESS } from './tenancy';

export const TOOL_WITH_DRAFT = matrixTextId('tools.tool.published');
export const LIVE_TOOL_CODE = '// QA fixture: published content';
export const DRAFT_TOOL_CODE = '// QA fixture: draft content';

export async function seed({ sql, register }: SeedContext): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`
      insert into built_tools (id, tenant_id, name, status, script_code, published_at)
      values (${TOOL_WITH_DRAFT}, ${ORG_BUSINESS}, 'QA custom tool', 'published', ${LIVE_TOOL_CODE}, now())
      on conflict (id) do nothing
    `;
    await tx`
      insert into built_tool_drafts (tool_id, revision, content)
      values (${TOOL_WITH_DRAFT}, 'qa-tool-draft-v1', ${sql.json({
        name: 'QA custom tool draft',
        description: '',
        scriptLang: 'javascript',
        scriptCode: DRAFT_TOOL_CODE,
        envVars: '{}',
        validationRules: '{}',
        executionConfig: '{}',
      })})
      on conflict (tool_id) do nothing
    `;
  });
  register('tools.tool.published', { table: 'built_tools', where: { id: TOOL_WITH_DRAFT } });
  register('tools.tool.draft', { table: 'built_tool_drafts', where: { tool_id: TOOL_WITH_DRAFT } });
}
