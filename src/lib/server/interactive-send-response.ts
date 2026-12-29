import { error, json } from '@sveltejs/kit';
import {
  InteractiveDispatchError,
  SendTargetChangedError,
  SentNotRecordedError,
} from '$server/services/crm-send.service';
import { PluginDisabledError } from '$server/services/plugin-org.service';
import { pluginDisabledResponse } from './plugin-route-access';

export function interactiveSendFailure(cause: unknown): Response {
  if (cause instanceof PluginDisabledError) return pluginDisabledResponse();
  if (cause instanceof SendTargetChangedError)
    return json({ code: 'gateway_changed' }, { status: 409 });
  if (cause instanceof SentNotRecordedError)
    return json({ ok: true, outcome: 'accepted', recorded: false });
  if (cause instanceof InteractiveDispatchError) {
    if (cause.result.outcome === 'unknown') return json({ outcome: 'unknown' }, { status: 202 });
    if (cause.result.reason === 'connect')
      return json({ code: 'gateway_unavailable' }, { status: 503 });
    return json({ code: 'refused', reason: cause.result.reason }, { status: 422 });
  }
  throw error(502, cause instanceof Error ? cause.message : 'Send failed');
}
