import { mount } from 'svelte';
import '../../../src/app.css';
import App from './App.svelte';
import { applyTheme } from '$lib/themes/runtime';
import { PRESETS, ACCENT_OPTIONS } from '$lib/themes/presets';
window.fetch = async (url, options = {}) => {
  (window.__auditRequests ??= []).push({ url: String(url), method: options.method ?? 'GET' });
  return new Response(
    JSON.stringify({ error: 'Synthetic fixture response', data: [], results: [] }),
    { status: 400, headers: { 'content-type': 'application/json' } },
  );
};
const theme = new URLSearchParams(location.search).get('theme') ?? 'github-light';
applyTheme(PRESETS.find((p) => p.id === theme) ?? PRESETS[0], ACCENT_OPTIONS[0].value);
const target = document.getElementById('app');
if (!target) throw new Error('Fixture mount target missing');
mount(App, { target });
