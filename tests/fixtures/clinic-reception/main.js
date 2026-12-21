import { mount } from 'svelte';
import Fixture from './Fixture.svelte';
import '../../../src/app.css';

const target = document.getElementById('fixture');
if (!target) throw new Error('Missing fixture mount target');
mount(Fixture, { target });
