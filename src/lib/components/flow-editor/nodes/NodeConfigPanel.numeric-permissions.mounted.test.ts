// @vitest-environment happy-dom
import { cleanup, fireEvent, render } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as m from '$lib/paraglide/messages';
import {
  closeNodeConfig,
  flowEditorState,
  openNodeConfig,
  setPluginNodeDescriptors,
  type FlowNode,
  type PluginActionNodeData,
} from '$lib/state/features/flow-editor.svelte';
import NodeConfigPanel from './NodeConfigPanel.svelte';

const auth = vi.hoisted(() => ({ edit: false }));
vi.mock('$app/state', () => ({ page: { data: {} } }));
vi.mock('$lib/access/can.svelte', () => ({
  canAct: (module: string, action: string) => module === 'flows' && action === 'edit' && auth.edit,
}));
vi.mock('$lib/state/gateway', () => ({ conn: { connected: false } }));

const node: FlowNode = {
  id: 'fixture-numeric',
  type: 'pluginAction',
  position: { x: 0, y: 0 },
  data: {
    pluginId: 'fixture',
    contributionId: 'numeric',
    method: 'fixture.numeric',
    label: 'Numeric fixture',
    config: { limit: 3 },
  },
};

function mountInspector(edit: boolean) {
  auth.edit = edit;
  flowEditorState.nodes = [node];
  setPluginNodeDescriptors([
    {
      pluginId: 'fixture',
      id: 'numeric',
      kind: 'action',
      label: 'Numeric fixture',
      config: [{ key: 'limit', label: 'Retry limit', type: 'number' }],
    },
  ]);
  openNodeConfig(node.id);
  const view = render(NodeConfigPanel);
  const inspector = view.getByRole('complementary', {
    name: edit ? m.flowcfg_nodeConfig() : m.flow_inspectNode(),
  });
  const input = view.getByRole('spinbutton', { name: 'Retry limit' }) as HTMLInputElement;
  expect(inspector.contains(input)).toBe(true);
  expect(input.dataset.component).toBe('number-input');
  expect(input.getAttribute('aria-labelledby')).toBe('cfg-limit-label');
  expect(input.value).toBe('3');
  return input;
}

function limit() {
  return (flowEditorState.nodes[0]?.data as PluginActionNodeData).config?.limit;
}

afterEach(() => {
  cleanup();
  closeNodeConfig();
  flowEditorState.nodes = [];
  setPluginNodeDescriptors([]);
});

describe('numeric plugin config in the Flow inspector', () => {
  it('names the shared NumberInput for viewers and keeps it inside the disabled fieldset', async () => {
    const input = mountInspector(false);
    expect(input.closest('fieldset')?.disabled).toBe(true);
    await fireEvent.input(input, { target: { value: '7.5' } });
    expect(limit()).toBe(3);
  });

  it('keeps editor input controlled by the graph and preserves numeric and clear semantics', async () => {
    const input = mountInspector(true);
    expect(input.closest('fieldset')?.disabled).toBe(false);
    await fireEvent.input(input, { target: { value: '7.5' } });
    expect(limit()).toBe(7.5);
    await fireEvent.input(input, { target: { value: '' } });
    expect(limit()).toBeUndefined();
    expect(input.value).toBe('');
  });
});
