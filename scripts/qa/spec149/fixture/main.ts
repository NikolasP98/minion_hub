import { mount } from 'svelte';
import Fixture from './Fixture.svelte';
import '../../../../src/app.css';
import { setLanguageTag } from '$lib/paraglide/runtime';

setLanguageTag('es');
const root = document.getElementById('app');
if (!root) throw new Error('fixture root missing');
mount(Fixture, { target: root });
