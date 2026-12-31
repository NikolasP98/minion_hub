import type { RequestHandler } from '@sveltejs/kit';
import { error, json } from '@sveltejs/kit';
import { z } from 'zod';
import { requireFinanceProvider } from '$server/services/finance-availability';
import { getCoreCtx } from '$server/auth/core-ctx';
import { parseBody } from '$server/api/validate';
import { requireOrgCapability } from '$server/services/rbac.service';
import { decryptCreds } from '$server/services/finance-secrets';
import { getSource, setSourceProbe } from '$server/services/finance.service';
import {
  classifySunatProbeError,
  probeSunatCredentials,
} from '$server/finance/connectors/sunat-source';

import { probeSusiiCredentials } from '$server/finance/connectors/susii-connector';

const probeSchema = z.object({ provider: z.enum(['sunat-sire', 'susii']) });

export const POST: RequestHandler = async ({ locals, request }) => {
  await requireOrgCapability(locals, 'finance', 'edit');
  const ctx = await getCoreCtx(locals);
  if (!ctx) throw error(401);
  const { provider } = await parseBody(request, probeSchema);
  await requireFinanceProvider(ctx, provider);
  const source = await getSource(ctx, provider);
  if (!source?.enabled)
    throw error(
      409,
      provider === 'susii'
        ? 'Save the Susii connection before testing.'
        : 'Enable and save the SUNAT source before probing.',
    );

  const refs = source.secretRefs as { ciphertext?: unknown; iv?: unknown } | null;
  if (typeof refs?.ciphertext !== 'string' || typeof refs.iv !== 'string') {
    throw error(
      409,
      provider === 'susii'
        ? 'Save the Susii login before testing.'
        : 'Save the SUNAT credentials before probing.',
    );
  }

  if (provider === 'susii') {
    const result = await probeSusiiCredentials(source.config as Record<string, unknown>, () =>
      decryptCreds(String(refs.ciphertext), String(refs.iv)),
    );
    await setSourceProbe(ctx, provider, result);
    return json({ ok: result.status === 'valid', ...result });
  }

  try {
    const result = await probeSunatCredentials(
      source.config,
      decryptCreds(refs.ciphertext, refs.iv),
    );
    const message = 'Credentials validated live with SUNAT.';
    await setSourceProbe(ctx, provider, { status: result.status, message });
    return json({ ok: true, message, ...result });
  } catch (cause) {
    const failure = classifySunatProbeError(cause);
    await setSourceProbe(ctx, provider, failure);
    return json({ ok: false, ...failure });
  }
};
