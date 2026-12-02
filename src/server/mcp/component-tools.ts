/**
 * Read-only component library tools of the hub MCP endpoint (AI-ready S2). They read the committed
 * `static/components.json` (public at /components.json), so every caller kind gets them.
 */
import { getComponent, searchComponents } from '$server/ui-audit/component-search';
import { ToolFailure, type McpTool } from './protocol';

export const componentTools: McpTool<unknown>[] = [
  {
    name: 'components_search',
    description:
      'Search the hub UI component library by what you need ("dialog", "date range", "data table"). Returns up to 10 component ids with a one-line summary, best match first; read one with components_get.',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
      additionalProperties: false,
    },
    call: async ({ query }) => {
      if (typeof query !== 'string' || !query.trim())
        throw new ToolFailure('query is required: a word or two describing the component.');
      return { components: searchComponents(query) };
    },
  },
  {
    name: 'components_get',
    description:
      'One component of the hub UI library by id (from components_search): the import line, props with types and defaults, variants, accessibility contract, do / dont and a Storybook example id.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
      additionalProperties: false,
    },
    call: async ({ id }) => {
      const entry = typeof id === 'string' ? getComponent(id) : undefined;
      if (!entry)
        throw new ToolFailure(
          `Unknown component id: ${String(id)}. Use components_search to find the id.`,
        );
      return entry;
    },
  },
];
