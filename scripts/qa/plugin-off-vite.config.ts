import { mergeConfig, type ViteDevServer } from 'vite';
import hub from '../../vite.config';

// The source is frozen during a proof run, so the browser may keep module files.
// Otherwise every page asks this one process for ~2,000 files again.
const MODULE = /^\/(?:src|node_modules|\.svelte-kit|@fs|@id|@vite)\//;

export default mergeConfig(hub, {
  plugins: [
    {
      name: 'plugin-off-module-cache',
      configureServer(server: ViteDevServer) {
        server.middlewares.use((req, res, next) => {
          if (MODULE.test(req.url ?? '')) {
            const setHeader = res.setHeader.bind(res);
            res.setHeader = (name, value) =>
              setHeader(
                name,
                name.toLowerCase() === 'cache-control' && value === 'no-cache'
                  ? 'max-age=7200'
                  : value,
              );
          }
          next();
        });
      },
    },
  ],
  cacheDir: process.env.PLUGIN_OFF_VITE_CACHE_DIR ?? 'node_modules/.vite-plugin-off-qa',
  optimizeDeps: {
    // This lazy layout import otherwise invalidates the first document's Vite chunks.
    include: ['@tauri-apps/api/window'],
  },
});
