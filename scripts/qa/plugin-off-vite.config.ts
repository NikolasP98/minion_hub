import { mergeConfig } from 'vite';
import hub from '../../vite.config';

export default mergeConfig(hub, {
  cacheDir: process.env.PLUGIN_OFF_VITE_CACHE_DIR ?? 'node_modules/.vite-plugin-off-qa',
  optimizeDeps: {
    // This lazy layout import otherwise invalidates the first document's Vite chunks.
    include: ['@tauri-apps/api/window'],
  },
});
