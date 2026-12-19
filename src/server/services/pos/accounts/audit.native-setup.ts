import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  openOperatorNativeChild,
  type OperatorNativeChild,
} from '../../../test-utils/operator-native-child';

const ROOT = join(import.meta.dirname, '../../../../..');

export type AuditNativeChild = OperatorNativeChild;
export const openAuditNativeChild = () => openOperatorNativeChild('audit');

export function migrationSql(): string {
  return readFileSync(
    join(ROOT, 'supabase/migrations/20261116190000_operator_authority_bridge.sql'),
    'utf8',
  );
}
