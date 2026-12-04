/**
 * Type-level proof, checked by `bun run check` (svelte-check), that an accessible name is required
 * by type (AI-ready S4). Each component has a complete use that passes and the same use without a
 * name that must fail: if a name ever becomes optional again, the `@ts-expect-error` line stops
 * erroring and the check fails. Never imported at runtime.
 */
import type { ComponentProps, Snippet } from 'svelte';
import type Combobox from './Combobox.svelte';
import type PickerCombobox from './PickerCombobox.svelte';
import type Popover from './Popover.svelte';
import type ProgressBar from './ProgressBar.svelte';

declare const snippet: Snippet;

type ComboboxProps = ComponentProps<typeof Combobox<string>>;
const combobox = { id: 'city', items: ['lima'], itemToValue: String, itemToString: String };
({ ...combobox, label: 'City' }) satisfies ComboboxProps;
({ ...combobox, labelledBy: 'city-heading' }) satisfies ComboboxProps;
({ ...combobox, ariaLabel: 'City' }) satisfies ComboboxProps;
// @ts-expect-error a combobox with no name
combobox satisfies ComboboxProps;

type PickerComboboxProps = ComponentProps<typeof PickerCombobox<string>>;
const pickerCombobox = { ...combobox, pickerTitle: 'Cities', columns: [] };
({ ...pickerCombobox, label: 'City' }) satisfies PickerComboboxProps;
({ ...pickerCombobox, labelledBy: 'city-heading' }) satisfies PickerComboboxProps;
({ ...pickerCombobox, ariaLabel: 'City' }) satisfies PickerComboboxProps;
// @ts-expect-error a picker combobox with no name
pickerCombobox satisfies PickerComboboxProps;

type PopoverProps = ComponentProps<typeof Popover>;
const popover = { trigger: snippet, children: snippet };
({ ...popover, label: 'More options' }) satisfies PopoverProps;
({ ...popover, labelledBy: 'filters-trigger' }) satisfies PopoverProps;
// @ts-expect-error a popover with no name
popover satisfies PopoverProps;

type ProgressBarProps = ComponentProps<typeof ProgressBar>;
const progressBar = { value: 40 };
({ ...progressBar, label: 'Syncing' }) satisfies ProgressBarProps;
({ ...progressBar, label: snippet }) satisfies ProgressBarProps;
({ ...progressBar, ariaLabel: 'Upload' }) satisfies ProgressBarProps;
// @ts-expect-error a progress bar with no name
progressBar satisfies ProgressBarProps;
