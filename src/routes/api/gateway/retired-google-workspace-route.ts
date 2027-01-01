import { json } from '@sveltejs/kit';

// Independent of feature flags. The legacy broker has no supported grant shape.
export const retiredGoogleWorkspaceRoute = () =>
  json(
    { error: 'Google Workspace is unavailable.' },
    { status: 503, headers: { 'cache-control': 'no-store' } },
  );
