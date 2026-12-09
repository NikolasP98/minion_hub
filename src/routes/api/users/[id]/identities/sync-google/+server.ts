import type { RequestHandler } from '@sveltejs/kit';
import { retiredGoogleWorkspaceRoute } from '$server/services/google-workspace-policy';

// The mixed, unqualified legacy grant cannot be exported or synchronized.
export const POST: RequestHandler = retiredGoogleWorkspaceRoute;
