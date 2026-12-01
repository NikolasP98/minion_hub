import { REST_MOUTH, type AgentVoiceState } from '$lib/voice/visemeMap';

export const voiceCall = $state({
  active: false,
  status: 'idle' as AgentVoiceState,
  muted: false,
  error: null as string | null,
  interim: '',
  agentId: null as string | null,
});

export const mouth = { ...REST_MOUTH };

export function toggleMute() {
  throw new Error('Voice operations are forbidden in the synthetic fixture');
}

export function endCall() {
  throw new Error('Voice operations are forbidden in the synthetic fixture');
}
