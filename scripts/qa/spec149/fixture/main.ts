import { mount } from 'svelte';
import Fixture from './Fixture.svelte';
import CheckoutFixture from './CheckoutFixture.svelte';
import '../../../../src/app.css';
import { setLanguageTag } from '$lib/paraglide/runtime';

setLanguageTag('es');
const root = document.getElementById('app');
if (!root) throw new Error('fixture root missing');
if (new URLSearchParams(location.search).has('checkout')) mount(CheckoutFixture, { target: root });
else mount(Fixture, { target: root });
