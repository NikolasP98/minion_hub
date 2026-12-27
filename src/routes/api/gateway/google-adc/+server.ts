import type { RequestHandler } from '@sveltejs/kit';
import { retiredGoogleWorkspaceRoute } from '../retired-google-workspace-route';

// The mixed, unqualified legacy grant cannot be exported or synchronized.
export const GET: RequestHandler = retiredGoogleWorkspaceRoute;
