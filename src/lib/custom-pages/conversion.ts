import type { TableSpec } from '$lib/sandbox/blocks/schema';
import type { CustomPageDocument, RowResult } from './document';

export type ConversionPreview =
  | { kind: 'empty' }
  | { kind: 'manual'; blocks: { id: string; title: string }[] }
  | { kind: 'unavailable' }
  | {
      kind: 'ready';
      document: CustomPageDocument;
      source: { spec: TableSpec; title: string; rows: RowResult };
      snapshot: { rows: RowResult; values: Record<string, string> };
      mapping: { sourceId: string; componentId: string }[];
    };
