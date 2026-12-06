/**
 * Type-level proof, checked by `bun run check` (svelte-check), that an accessible name is required
 * by type (AI-ready S4, and S4b for the @minion-stack/ui fields). Each component has a complete use
 * that passes and the same use without a name that must fail: if a name ever becomes optional
 * again, the `@ts-expect-error` line stops erroring and the check fails. Never imported at runtime.
 */
import type { ComponentProps, Snippet } from 'svelte';
import type { Input, Select, Textarea } from '@minion-stack/ui';
import type { FormControlProps } from './foundations/FormField.svelte';
import type Banner from './Banner.svelte';
import type CodeBlock from './CodeBlock.svelte';
import type Collapsible from './Collapsible.svelte';
import type Combobox from './Combobox.svelte';
import type DateInput from './DateInput.svelte';
import type Kbd from './Kbd.svelte';
import type NumberInput from './NumberInput.svelte';
import type TimeInput from './TimeInput.svelte';
import type { LinkProps } from './Link.svelte';
import type PickerCombobox from './PickerCombobox.svelte';
import type Popover from './Popover.svelte';
import type ProgressBar from './ProgressBar.svelte';
import type HubSelect from './Select.svelte';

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

// S4b: the package fields (@minion-stack/ui FieldName). The hub FormField's control props carry
// `aria-labelledby` (its own label), so `<Input {...control} />` is named by the visible label.
declare const control: FormControlProps;
type InputProps = ComponentProps<typeof Input>;
const input = { value: '', size: 'sm' as const };
({ ...input, label: 'Email' }) satisfies InputProps;
({ ...input, labelledBy: 'email-heading' }) satisfies InputProps;
({ ...input, ariaLabel: 'Email' }) satisfies InputProps;
({ ...input, ...control }) satisfies InputProps;
// @ts-expect-error an input with no name
input satisfies InputProps;

type TextareaProps = ComponentProps<typeof Textarea>;
const textarea = { value: '', rows: 3 };
({ ...textarea, label: 'Notes' }) satisfies TextareaProps;
({ ...textarea, ...control }) satisfies TextareaProps;
// @ts-expect-error a textarea with no name
textarea satisfies TextareaProps;

type SelectProps = ComponentProps<typeof Select>;
const select = { value: 'dni', options: [{ value: 'dni', label: 'DNI' }] };
({ ...select, label: 'Document type' }) satisfies SelectProps;
({ ...select, 'aria-label': 'Document type' }) satisfies SelectProps;
({ ...select, ...control }) satisfies SelectProps;
// @ts-expect-error a select with no name
select satisfies SelectProps;

// Gap 5d: the hub's own Select (numeric values, `xs` size) requires a name the same way.
type HubSelectProps = ComponentProps<typeof HubSelect>;
const hubSelect = { value: 1, size: 'xs' as const, options: [{ value: 1, label: 'One' }] };
({ ...hubSelect, label: 'Quantity' }) satisfies HubSelectProps;
({ ...hubSelect, labelledBy: 'qty-heading' }) satisfies HubSelectProps;
({ ...hubSelect, ariaLabel: 'Quantity' }) satisfies HubSelectProps;
({ ...hubSelect, ...control }) satisfies HubSelectProps;
// @ts-expect-error a hub select with no name
hubSelect satisfies HubSelectProps;

// S7: NumberInput takes the same FieldName as the package fields.
type NumberInputProps = ComponentProps<typeof NumberInput>;
const numberInput = { value: 3, min: 0 };
({ ...numberInput, label: 'Rounds' }) satisfies NumberInputProps;
({ ...numberInput, labelledBy: 'rounds-heading' }) satisfies NumberInputProps;
({ ...numberInput, ariaLabel: 'Rounds' }) satisfies NumberInputProps;
({ ...numberInput, ...control }) satisfies NumberInputProps;
// @ts-expect-error a number input with no name
numberInput satisfies NumberInputProps;

type DateInputProps = ComponentProps<typeof DateInput>;
type TimeInputProps = ComponentProps<typeof TimeInput>;
const dateInput = { value: '2026-11-28' };
const timeInput = { value: '09:30' };
({ ...dateInput, ...control }) satisfies DateInputProps;
({ ...dateInput, labelledBy: 'due-label' }) satisfies DateInputProps;
({ ...timeInput, ariaLabel: 'Start time' }) satisfies TimeInputProps;
({ ...timeInput, label: 'Start time' }) satisfies TimeInputProps;
// @ts-expect-error a date input with no name
dateInput satisfies DateInputProps;
// @ts-expect-error a time input with no name
timeInput satisfies TimeInputProps;
({ children: snippet, label: 'Stock alert' }) satisfies ComponentProps<typeof Banner>;
// @ts-expect-error a banner with no accessible name
({ children: snippet }) satisfies ComponentProps<typeof Banner>;
({ code: '{}', ariaLabel: 'Result' }) satisfies ComponentProps<typeof CodeBlock>;
// @ts-expect-error a code block with no accessible name
({ code: '{}' }) satisfies ComponentProps<typeof CodeBlock>;
({ children: snippet, label: 'More information' }) satisfies ComponentProps<typeof Collapsible>;
// @ts-expect-error a disclosure with no labelled summary
({ children: snippet }) satisfies ComponentProps<typeof Collapsible>;
({ text: 'Enter' }) satisfies ComponentProps<typeof Kbd>;
// @ts-expect-error a keycap with no visible key or chord
({}) satisfies ComponentProps<typeof Kbd>;

import type { StepperApi, StepperProps } from './Stepper.svelte';
import type { TreeListProps } from './TreeList.svelte';

declare const stepPanels: Snippet<[StepperApi]>;
const stepper = { steps: [{ title: 'Identity' }], children: stepPanels };
({ ...stepper, label: 'Agent setup' }) satisfies StepperProps;
// @ts-expect-error a step list with no name
stepper satisfies StepperProps;

declare const treeList: Pick<TreeListProps<{ id: string }>, 'collection'>;
({ ...treeList, label: 'Agent files' }) satisfies TreeListProps<{ id: string }>;
// @ts-expect-error a tree with no name
treeList satisfies TreeListProps<{ id: string }>;

({ href: '/records', text: 'Records' }) satisfies LinkProps;
({ href: '/records', children: snippet, 'aria-label': 'Records' }) satisfies LinkProps;
const linkWithoutDestination = { text: 'Records' };
// @ts-expect-error a link must have a destination
linkWithoutDestination satisfies LinkProps;
const linkWithoutContent = { href: '/records' };
// @ts-expect-error a link must have text or content
linkWithoutContent satisfies LinkProps;
