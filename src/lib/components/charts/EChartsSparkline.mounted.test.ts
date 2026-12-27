// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/svelte';

const chart = vi.hoisted(() => ({ setOption: vi.fn(), resize: vi.fn(), dispose: vi.fn() }));
vi.mock('echarts/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('echarts/core')>()),
  use: vi.fn(),
  init: () => chart,
}));
import EChartsSparkline from './EChartsSparkline.svelte';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it('renders valid gradient colours for CSS variables and hex inputs', async () => {
  document.documentElement.style.setProperty('--color-accent', '#123456');
  const view = render(EChartsSparkline, {
    bins: [1, 4, 2],
    color: 'var(--color-accent)',
    ariaLabel: 'Trend',
  });
  await waitFor(() => expect(chart.setOption).toHaveBeenCalled());
  const check = (line: string, red: number, green: number, blue: number) => {
    const option = chart.setOption.mock.lastCall![0];
    const colors = option.series[0].areaStyle.color.colorStops.map(
      (stop: { color: string }) => stop.color,
    );
    expect(colors).toEqual([
      `rgba(${red},${green},${blue},0.3333333333333333)`,
      `rgba(${red},${green},${blue},0)`,
    ]);
    expect(option.series[0].lineStyle.color).toBe(line);
  };
  check('#123456', 18, 52, 86);
  document.documentElement.style.setProperty('--color-accent', '#654321');
  await waitFor(() => check('#654321', 101, 67, 33));
  await view.rerender({ bins: [1, 4, 2], color: '#abcdef', ariaLabel: 'Trend' });
  await waitFor(() => check('#abcdef', 171, 205, 239));
});
