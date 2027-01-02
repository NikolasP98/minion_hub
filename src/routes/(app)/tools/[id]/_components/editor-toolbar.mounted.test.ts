// @vitest-environment happy-dom
import { cleanup, render } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as m from '$lib/paraglide/messages';
import EditorToolbar from './EditorToolbar.svelte';

vi.mock('$lib/nav/back-nav.svelte', () => ({ createBackNav: () => ({ go: vi.fn() }) }));

const noop = () => {};
function toolbar(isAdmin: boolean, canEdit: boolean, hasDraft: boolean, dirty = false) {
  return render(EditorToolbar, {
    isAdmin,
    canEdit,
    hasDraft,
    isGatewayTool: false,
    gatewayTool: null,
    name: 'QA script',
    status: 'published',
    scriptLang: 'javascript',
    langOptions: [],
    saving: false,
    dirty,
    running: false,
    publishing: false,
    permModule: '',
    permAction: 'view',
    onNameInput: noop,
    onSwitchLanguage: noop,
    onRunTool: noop,
    onPublishTool: noop,
    onToggleGatewayToolEnabled: noop,
    onPermChange: noop,
  });
}

afterEach(cleanup);

describe('custom tool draft toolbar', () => {
  it('lets an authorized member edit without displaying Publish', () => {
    const view = toolbar(false, true, true);
    expect(view.getByDisplayValue('QA script')).toBeInstanceOf(HTMLInputElement);
    expect(view.queryByTitle(m.builder_republishLatest())).toBeNull();
  });

  it('lets a platform administrator publish a saved draft', () => {
    const view = toolbar(true, true, true);
    expect((view.getByTitle(m.builder_republishLatest()) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it.each([
    { hasDraft: true, dirty: true },
    { hasDraft: false, dirty: false },
  ])('disables Publish for hasDraft=$hasDraft, dirty=$dirty', ({ hasDraft, dirty }) => {
    const view = toolbar(true, true, hasDraft, dirty);
    expect((view.getByTitle(m.builder_republishLatest()) as HTMLButtonElement).disabled).toBe(true);
  });
});
