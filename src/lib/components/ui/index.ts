// UI primitives barrel.
// Co-located shadcn-style. Import via `$lib/components/ui`.
// Button/Badge/Card/Input are direct shared design-system exports. Select,
// Toggle, Spinner, and Skeleton remain thin Hub compatibility adapters over
// that same package until their legacy prop names are retired.
export { Button, Badge, Card, Input } from '@minion-stack/ui';
export { default as Spinner } from './Spinner.svelte';
export { default as Skeleton } from './Skeleton.svelte';
export { default as Combobox } from './Combobox.svelte';
export { default as PickerCombobox } from './PickerCombobox.svelte';
export { default as Modal } from './Modal.svelte';
export { default as PageHeader } from './PageHeader.svelte';
export { default as Select } from './Select.svelte';
export { default as MultiSelectFilter } from './MultiSelectFilter.svelte';
export { default as Toggle } from './Toggle.svelte';
export { default as NumberInput } from './NumberInput.svelte';
export { default as DateInput } from './DateInput.svelte';
export { default as TimeInput } from './TimeInput.svelte';
export { default as Banner } from './Banner.svelte';
export { default as CodeBlock } from './CodeBlock.svelte';
export { default as Collapsible } from './Collapsible.svelte';
export { default as Kbd } from './Kbd.svelte';
export { default as Tabs } from './Tabs.svelte';
export { default as SegmentedControl } from './SegmentedControl.svelte';
export { default as EmptyState } from './EmptyState.svelte';
export { default as MathFormula } from './MathFormula.svelte';
export { default as SideNav } from './SideNav.svelte';
export { default as Tooltip } from './Tooltip.svelte';
export { default as Dropdown } from './Dropdown.svelte';
export { default as Picker } from './Picker.svelte';
export { default as Popover } from './Popover.svelte';
export { default as ContextMenu } from './ContextMenu.svelte';
export { default as DraggableDialog } from './DraggableDialog.svelte';
export { default as StatusDot } from './StatusDot.svelte';
export { default as ProgressBar } from './ProgressBar.svelte';
export { default as Chip } from './Chip.svelte';
export { default as Avatar } from './Avatar.svelte';
export { default as DataSource } from './DataSource.svelte';
export { iconSizes, type IconSize } from './icon-sizes';
export type {
  ButtonVariant,
  ButtonSize,
  CardElevation,
  CardPadding,
  InputSize,
} from '@minion-stack/ui';
export type { ModalProps, ModalSize } from './Modal.svelte';
export type { SelectProps, SelectSize, SelectOption, SelectValue } from './Select.svelte';
export type { MultiSelectOption } from './MultiSelectFilter.svelte';
export type { ToggleProps, ToggleSize } from './Toggle.svelte';
export type {
  NumberInputProps,
  NumberInputSize,
  NumberInputPresentation,
} from './NumberInput.svelte';
export type {
  DateInputKind,
  DateInputPicker,
  DateInputPresentation,
  DateInputProps,
  DateInputSize,
} from './DateInput.svelte';
export type { TimeInputPresentation, TimeInputProps, TimeInputSize } from './TimeInput.svelte';
export type { BannerPresentation, BannerProps, BannerTone } from './Banner.svelte';
export type { CodeBlockPresentation, CodeBlockProps } from './CodeBlock.svelte';
export type { CollapsiblePresentation, CollapsibleProps } from './Collapsible.svelte';
export type { KbdPresentation, KbdProps } from './Kbd.svelte';
export type { SpinnerProps, SpinnerSize } from './Spinner.svelte';
export type { SkeletonProps } from './Skeleton.svelte';
export type { TabsSize, TabItem } from './Tabs.svelte';
export type { EmptyStateTone } from './EmptyState.svelte';
export type { ContextMenuItem } from './ContextMenu.svelte';
export type { SideNavItem, SideNavGroup } from './SideNav.svelte';
export type { TooltipPlacement } from './Tooltip.svelte';
export type { DropdownItem } from './Dropdown.svelte';
export type { ProgressBarProps, ProgressBarSize } from './ProgressBar.svelte';
export type {
  PickerColumn,
  PickerCreateConfig,
  PickerCreateContext,
  PickerDuplicatePolicy,
  PickerLoadResult,
  PickerSelectionMode,
} from './picker';
export type { ChipStatus } from './Chip.svelte';
export type { AvatarSize } from './Avatar.svelte';

export { default as SelectableList } from './SelectableList.svelte';
export type { SelectableListProps } from './SelectableList.svelte';
export { default as MorphPanel } from './MorphPanel.svelte';
export type { MorphPanelProps } from './MorphPanel.svelte';
export { default as StepTrail } from './StepTrail.svelte';
export type { StepTrailItem, StepTrailProps, StepTrailState } from './StepTrail.svelte';
export { default as Stepper } from './Stepper.svelte';
export type { StepperApi, StepperProps } from './Stepper.svelte';

export { default as TreeList } from './TreeList.svelte';
export type { TreeListApi, TreeListProps } from './TreeList.svelte';

export { default as Link } from './Link.svelte';
export type { LinkPresentation, LinkProps } from './Link.svelte';
