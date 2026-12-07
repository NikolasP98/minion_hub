import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MODEL_PRICING } from '$lib/utils/model-pricing';
import { DEFAULT_AI_MODEL } from './default-ai-model';

// The features that fall back to the hub's default model. Each used to carry its
// own copy of the id, so when OpenRouter retired google/gemini-2.5-flash all nine
// broke at once and had to be found by grep.
const FEATURES = [
  'src/routes/api/crm/cleanup/review/+server.ts',
  'src/routes/api/crm/contacts/[id]/funnel/analyze/+server.ts',
  'src/routes/api/crm/tags/[id]/evaluate/+server.ts',
  'src/server/services/crm-conversation-analysis.service.ts',
  'src/server/services/crm-journey.service.ts',
  'src/server/services/crm-relationship-inference.service.ts',
  'src/server/services/crm-similarity.service.ts',
  'src/server/services/doors-faq-draft.service.ts',
  'src/server/services/reminder-compose.ts',
];

describe('DEFAULT_AI_MODEL', () => {
  it.each(FEATURES)('%s falls back to the shared constant, not its own model id', (file) => {
    const src = readFileSync(file, 'utf8');
    expect(src).toContain('DEFAULT_AI_MODEL');
    expect(src).not.toMatch(/'(google|anthropic|openai|moonshotai|x-ai)\/[^']+'/);
  });

  it('has its own price row, not a longer-named sibling matched by prefix', () => {
    expect(MODEL_PRICING[DEFAULT_AI_MODEL.split('/').pop()!]).toBeDefined();
  });
});
