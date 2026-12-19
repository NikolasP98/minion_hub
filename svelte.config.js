import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { paraglide } from '@inlang/paraglide-sveltekit/vite';
import { svelteKitOutDir } from './scripts/config/sveltekit-outdir.js';
import { workerArtifactVersion } from './scripts/config/worker-artifact-version.js';
import { instagramQaAdapter } from './scripts/config/instagram-qa-adapter.js';

// D-05: dynamic import() selects adapter based on DESKTOP env var.
// Top-level await works because package.json has "type": "module".
const adapterModule =
  process.env.DESKTOP === '1'
    ? await import('@sveltejs/adapter-node')
    : await import('@sveltejs/adapter-vercel');

const adapter = adapterModule.default;
const workerArtifactSha = workerArtifactVersion();
const instagramQaArtifact = process.env.HUB_INSTAGRAM_QA_BUILD_SHA;
if (instagramQaArtifact && !/^[0-9a-f]{40}$/.test(instagramQaArtifact)) {
  throw new Error('Instagram QA build requires an exact source SHA');
}

// @sveltejs/vite-plugin-svelte 7 removed the `plugin.api.sveltePreprocess`
// auto-registration hook that @inlang/paraglide-sveltekit (deprecated) relies on
// to inject its link-translation preprocessor (href/action locale-prefixing).
// Pull it off the plugin's `api` and add it to `preprocess` manually so i18n link
// behavior is identical to before the vite 8 / plugin-svelte 7 bump.
const paraglidePreprocessor = paraglide({
  project: './project.inlang',
  outdir: './src/lib/paraglide',
}).find((p) => p.name === '@inlang/paraglide-sveltekit/vite/register-preprocessor')?.api
  ?.sveltePreprocess;

/** @type {import('@sveltejs/kit').Config} */
const config = {
  preprocess: [vitePreprocess(), ...(paraglidePreprocessor ? [paraglidePreprocessor] : [])],
  kit: {
    outDir: svelteKitOutDir(process.env.VITE_CACHE_DIR),
    // Single serverless function (no per-route `export const config`): split
    // functions break locale-prefixed URLs — the /en|/es catchall lands in a
    // routes:[] 404 function where reroute() has nothing to resolve to.
    adapter: instagramQaArtifact
      ? instagramQaAdapter()
      : process.env.DESKTOP === '1'
        ? adapter()
        : // cle1 = us-east-2, the Supabase region: every DB round trip stays in-region.
          adapter({ runtime: 'nodejs22.x', maxDuration: 300, regions: ['cle1'] }),
    alias: {
      $server: 'src/server',
      '$server/*': 'src/server/*',
    },
    paths: {
      relative: false,
    },
    // The built-in form-origin check cannot exempt one path, and a harness's token request is a
    // form POST with no Origin (spec 143 P1). Turn it off here; `csrfHandle` in hooks.server.ts
    // reproduces the same rule, first in the sequence, for every path except /api/oauth/token.
    csrf: { trustedOrigins: ['*'] },
    // Version-skew detection: the hub is a long-lived SPA (ssr=false), so a
    // tab opened before a deploy keeps running the OLD bundle indefinitely —
    // users never receive fixes without a manual hard refresh. Polling
    // _app/version.json lets the root layout turn the next navigation after a
    // deploy into a full-page load (see beforeNavigate in +layout.svelte).
    version: {
      pollInterval: 300_000,
      ...(instagramQaArtifact || workerArtifactSha
        ? { name: instagramQaArtifact ?? workerArtifactSha }
        : {}),
    },
  },
};

export default config;
