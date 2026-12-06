import { mount } from 'svelte';
import '../../../src/app.css';
import App from './App.svelte';
import { applyTheme } from '$lib/themes/runtime';
import { PRESETS, ACCENT_OPTIONS } from '$lib/themes/presets';
window.__deeperRequests = [];
window.__deeperEvents = [];
window.fetch = async (url, options = {}) => {
  const name = url instanceof Request ? url.url : String(url);
  window.__deeperRequests.push({
    url: name,
    method: options.method ?? (url instanceof Request ? url.method : 'GET'),
    body:
      options.body !== undefined
        ? String(options.body)
        : url instanceof Request
          ? await url.clone().text()
          : '',
  });
  let data: unknown = { error: 'Synthetic fixture rejection', data: [], results: [] };
  let status = 400;
  if (name.endsWith('/api/builder/ai/dry-run')) {
    status = 200;
    data = {
      output: 'Synthetic output',
      durationMs: 1,
      usage: { promptTokens: 1, completionTokens: 1 },
    };
  }
  if (name.endsWith('/api/builder/ai/analyze-run')) {
    status = 200;
    data = { overallScore: 100, dimensions: [], recommendations: [] };
  }
  if (name.endsWith('/api/crm/cleanup/standardize')) {
    status = 200;
    data = {};
  }
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
};
applyTheme(PRESETS.find((p) => p.id === 'github-light') ?? PRESETS[0], ACCENT_OPTIONS[0].value);
const target = document.getElementById('app');
if (!target) throw new Error('Fixture mount target missing');
mount(App, { target });
