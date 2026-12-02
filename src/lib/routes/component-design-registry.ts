export interface ComponentVariantContract {
  /** Named string/number literal union in the component's generated or source declaration. */
  typeName: string;
  /** Optional declaration path when the component imports its variant type from a sibling. */
  sourcePath?: string;
  /** Values intentionally removed from a reused type (for example IconButton excludes `icon`). */
  exclude?: readonly string[];
}

export interface ComponentSourceContract {
  /** Exported symbol after the `#` in package paths. */
  exportName?: string;
  /** Metadata axis -> source union which must resolve to exactly the same values. */
  variantTypes?: Readonly<Record<string, ComponentVariantContract>>;
  /** Metadata axes backed by an inline prop union or boolean in the declaration. */
  variantProperties?: Readonly<Record<string, { propertyName: string }>>;
}

/** What assistive technology gets from the component, and what the caller must supply. */
export interface ComponentA11yContract {
  /** ARIA role or landmark the component renders. */
  role: string;
  /** Where the accessible name comes from, and whether the type requires it. */
  name: string;
  /** Keyboard contract beyond plain Tab order. */
  keys?: readonly string[];
  /** Where focus goes on open, close or activation. */
  focus?: string;
}

/** Agent- and human-readable usage notes, merged with generated props into `static/components.json`. */
export interface ComponentDocs {
  /** One or two sentences: what it is and when to pick another entry instead. */
  summary: string;
  /** Search terms an agent or a person would type. */
  keywords: readonly string[];
  a11y: ComponentA11yContract;
  do: readonly string[];
  dont: readonly string[];
  /** Storybook story id that renders this component (checked against the story files). */
  example: string;
  /** Components or raw markup this entry supersedes. */
  replaces?: readonly string[];
}

export interface ComponentDesignMeta {
  codeId: string;
  exportPath: string;
  variants: Readonly<Record<string, readonly string[]>>;
  states: readonly string[];
  tokenRoles: readonly string[];
  figmaComponentKey?: string;
  sourceContract?: ComponentSourceContract;
  docs: ComponentDocs;
}

function component(
  codeId: string,
  exportPath: string,
  variants: ComponentDesignMeta['variants'],
  states: readonly string[],
  tokenRoles: readonly string[],
  sourceContract: ComponentSourceContract | undefined,
  docs: ComponentDocs,
): ComponentDesignMeta {
  return { codeId, exportPath, variants, states, tokenRoles, sourceContract, docs };
}

/**
 * Code-owned names for the canonical primitive, composed and shell components.
 * Figma component keys are intentionally blank until the reviewed library is
 * created; the keys can then be added without renaming code or Figma variants.
 */
export const COMPONENT_DESIGN_REGISTRY = [
  component(
    'primitive.button',
    '@minion-stack/ui#Button',
    {
      variant: ['primary', 'secondary', 'ghost', 'danger', 'outline'],
      size: ['xs', 'sm', 'md', 'lg', 'touch', 'icon'],
      shape: ['default', 'icon'],
    },
    ['default', 'hover', 'focus-visible', 'pressed', 'disabled', 'loading'],
    ['color.action.*', 'space.control.*', 'radius.control', 'motion.interaction.*'],
    {
      exportName: 'Button',
      variantTypes: {
        variant: { typeName: 'ButtonVariant' },
        size: { typeName: 'ButtonSize' },
        shape: { typeName: 'ButtonShape' },
      },
    },
    {
      summary:
        'The action control. Renders a <button>, or an <a> when given href; `loading` disables it and shows a spinner.',
      keywords: ['button', 'action', 'submit', 'link button', 'cta'],
      a11y: {
        role: 'button (link when href is set)',
        name: 'its visible text; an icon-only button needs aria-label — use primitive.icon-button',
        keys: ['Enter / Space: activate (native button)'],
        focus: 'native; a disabled link leaves the Tab order; `loading` sets aria-busy',
      },
      do: [
        'One `variant="primary"` per view for the main action',
        'Pass `href` for navigation instead of an onclick that calls goto()',
        'Use `type="submit"` inside a form',
      ],
      dont: [
        'Hand-write <button> (lint: bare-button)',
        'An icon-only Button without aria-label (lint: icon-button-unlabelled)',
        'Use `danger` for anything that is not destructive',
      ],
      example: 'atoms-actions-button--primary',
      replaces: ['raw <button>'],
    },
  ),
  component(
    'primitive.icon-button',
    '@minion-stack/ui#IconButton',
    {
      variant: ['primary', 'secondary', 'ghost', 'danger', 'outline'],
      size: ['xs', 'sm', 'md', 'lg', 'touch'],
    },
    ['default', 'hover', 'focus-visible', 'pressed', 'disabled', 'loading'],
    ['color.action.*', 'space.control.*', 'radius.control', 'motion.interaction.*'],
    {
      exportName: 'IconButton',
      variantTypes: {
        variant: { typeName: 'ButtonVariant' },
        size: { typeName: 'ButtonSize', exclude: ['icon'] },
      },
    },
    {
      summary:
        'A square button that shows only an icon. `label` is required by type and becomes its accessible name.',
      keywords: ['icon button', 'toolbar button', 'close button', 'icon-only'],
      a11y: {
        role: 'button (link when href is set)',
        name: 'required by type: `label` → aria-label',
        keys: ['Enter / Space: activate (native button)'],
        focus: 'native',
      },
      do: [
        'Pair it with a Tooltip carrying the same label for sighted users',
        'Use `size="touch"` on phone-first surfaces (44 px target)',
      ],
      dont: [
        'A plain Button with only an icon inside',
        'A label that repeats the icon name ("X") instead of the action ("Close")',
      ],
      example: 'atoms-actions-iconbutton--default',
      replaces: ['icon-only primitive.button'],
    },
  ),
  component(
    'primitive.badge',
    '@minion-stack/ui#Badge',
    {
      variant: ['status', 'semantic', 'neutral'],
      statusValue: ['running', 'thinking', 'idle', 'aborted'],
      semanticValue: ['success', 'error', 'warning', 'info', 'accent', 'brand'],
      size: ['sm', 'md'],
      dot: ['false', 'true'],
      pulse: ['false', 'true'],
    },
    ['default'],
    ['color.status.*', 'type.caption', 'radius.pill'],
    {
      exportName: 'Badge',
      variantTypes: {
        variant: { typeName: 'BadgeVariant' },
        statusValue: { typeName: 'StatusValue' },
        semanticValue: { typeName: 'SemanticValue' },
        size: { typeName: 'BadgeSize' },
      },
      variantProperties: {
        dot: { propertyName: 'dot' },
        pulse: { propertyName: 'pulse' },
      },
    },
    {
      summary:
        'A small static label for a status or category: agent status (running, thinking, idle, aborted) or a semantic tone.',
      keywords: ['badge', 'status', 'label', 'pill', 'tag'],
      a11y: {
        role: 'none (static text)',
        name: 'its text; the dot is aria-hidden, so the text must say the status',
      },
      do: [
        '`variant="status"` for agent run state, `semantic` for success / warning / error',
        'Keep the text short: one or two words',
      ],
      dont: [
        'Make it clickable: it is not a control (use a Button or Chip)',
        'Colour alone to carry meaning',
      ],
      example: 'atoms-display-badge--status',
      replaces: ['hand-made status pills'],
    },
  ),
  component(
    'primitive.card',
    '@minion-stack/ui#Card',
    {
      elevation: ['1', '2', '3', '4'],
      padding: ['none', 'sm', 'md', 'lg'],
      interactive: ['false', 'true'],
    },
    ['default', 'hover'],
    ['color.surface.*', 'color.border.*', 'radius.surface', 'shadow.surface.*'],
    {
      exportName: 'Card',
      variantTypes: {
        elevation: { typeName: 'CardElevation' },
        padding: { typeName: 'CardPadding' },
      },
      variantProperties: { interactive: { propertyName: 'interactive' } },
    },
    {
      summary:
        'A surface for grouped content with optional header and footer snippets. Presentational: `interactive` only adds a hover lift.',
      keywords: ['card', 'panel', 'surface', 'tile', 'container'],
      a11y: {
        role: 'none (generic container)',
        name: 'not named; name the region it sits in, or put a heading inside',
      },
      do: [
        'For a clickable card, put one link or Button inside it',
        'Pick `elevation` from the surface it sits on (1 on the canvas, 2–3 nested)',
      ],
      dont: [
        'Put onclick on the card itself: the whole card is then unreachable by keyboard',
        'Nest cards more than two deep',
      ],
      example: 'atoms-layout-card--with-header-and-footer',
      replaces: ['local bg-card / border / shadow recipes'],
    },
  ),
  component(
    'primitive.input',
    '@minion-stack/ui#Input',
    { size: ['sm', 'md', 'lg', 'touch'] },
    ['empty', 'filled', 'focus-visible', 'invalid', 'disabled', 'readonly'],
    ['color.field.*', 'space.control.*', 'radius.control', 'type.body'],
    {
      exportName: 'Input',
      variantTypes: { size: { typeName: 'InputSize' } },
    },
    {
      summary:
        'A single-line text field with its own label, helper and error, from @minion-stack/ui.',
      keywords: ['input', 'text field', 'textbox', 'search', 'email', 'password'],
      a11y: {
        role: 'textbox (searchbox when type="search")',
        name: '`label` — optional by type today, but an Input without it has no name (proposal S4 makes it required)',
        focus: 'native; error is linked through aria-describedby and aria-invalid',
      },
      do: [
        'Always pass `label`; use `helper` for the format hint, `error` for the validation message',
        'Use `type="email"` / `"url"` so phones show the right keyboard',
      ],
      dont: ['Hand-write <input> with a local style', 'Put the label text in `placeholder` only'],
      example: 'atoms-inputs-input--default',
      replaces: ['raw <input>'],
    },
  ),
  component(
    'primitive.textarea',
    '@minion-stack/ui#Textarea',
    { size: ['sm', 'md', 'lg'] },
    ['empty', 'filled', 'focus-visible', 'invalid', 'disabled', 'readonly'],
    ['color.field.*', 'space.control.*', 'radius.control', 'type.body'],
    {
      exportName: 'Textarea',
      variantTypes: { size: { typeName: 'TextareaSize' } },
    },
    {
      summary:
        'A multi-line text field with its own label, helper and error, from @minion-stack/ui.',
      keywords: ['textarea', 'multiline', 'notes', 'comment', 'message'],
      a11y: {
        role: 'textbox (multi-line)',
        name: '`label` — optional by type today; without it the field has no name',
        focus: 'native; error is linked through aria-describedby and aria-invalid',
      },
      do: ['Always pass `label`', 'Set `rows` to the expected length of the text'],
      dont: ['Hand-write <textarea> with a local style'],
      example: 'atoms-inputs-textarea--default',
      replaces: ['raw <textarea>'],
    },
  ),
  component(
    'primitive.select',
    '@minion-stack/ui#Select',
    { size: ['sm', 'md', 'lg', 'touch'] },
    ['default', 'focus-visible', 'invalid', 'disabled'],
    ['color.field.*', 'space.control.*', 'radius.control', 'type.body'],
    {
      exportName: 'Select',
      variantTypes: { size: { typeName: 'SelectSize' } },
    },
    {
      summary:
        'A native <select> with label, helper and error, from @minion-stack/ui. Options come from `options` or children.',
      keywords: ['select', 'dropdown', 'choose', 'options', 'picker'],
      a11y: {
        role: 'combobox (native select)',
        name: '`label` — optional by type today; without it the select has no name',
        keys: ['native: arrows, type-ahead, Enter / Space open'],
        focus: 'native',
      },
      do: [
        'Use for a short fixed list (under about 15 options)',
        'Use `placeholder` for "choose one" instead of a fake first option',
      ],
      dont: [
        'Hand-write <select> (lint: native-select)',
        'Use it for searchable or long lists: use the hub Combobox or Picker',
      ],
      example: 'atoms-inputs-select--default',
      replaces: ['raw <select>', '$lib/components/ui Select (legacy props adapter)'],
    },
  ),
  component(
    'primitive.checkbox',
    '@minion-stack/ui#Checkbox',
    {},
    ['unchecked', 'checked', 'indeterminate', 'focus-visible', 'invalid', 'disabled'],
    ['color.action.*', 'color.field.*', 'space.control.*'],
    { exportName: 'Checkbox' },
    {
      summary:
        'A native checkbox with its label, optional helper and error; supports `indeterminate`.',
      keywords: ['checkbox', 'check', 'tick', 'multi-choice', 'agree'],
      a11y: {
        role: 'checkbox',
        name: 'required by type: `label` (rendered as the <label>)',
        keys: ['Space: toggle (native)'],
        focus: 'native',
      },
      do: [
        'Group related checkboxes in form.fieldset with a legend',
        'Use `indeterminate` for a "select all" over a partial selection',
      ],
      dont: [
        'Use a checkbox for an instant on/off setting: use primitive.toggle',
        'Hand-write <input type="checkbox">',
      ],
      example: 'atoms-inputs-checkbox--default',
      replaces: ['raw <input type="checkbox">'],
    },
  ),
  component(
    'primitive.radio',
    '@minion-stack/ui#Radio',
    {},
    ['unchecked', 'checked', 'focus-visible', 'disabled'],
    ['color.action.*', 'color.field.*', 'space.control.*'],
    { exportName: 'Radio' },
    {
      summary: 'A native radio button with its label; radios sharing `name` form one choice.',
      keywords: ['radio', 'option', 'single choice', 'choose one'],
      a11y: {
        role: 'radio',
        name: 'required by type: `label`',
        keys: [
          'Arrow keys: move the choice within the group (native)',
          'Tab: one stop for the group',
        ],
        focus: 'native',
      },
      do: [
        'Wrap the group in form.fieldset so the question is the legend',
        'Bind `group` to the chosen value',
      ],
      dont: ['A single radio on its own', 'More than about six radios: use a Select'],
      example: 'atoms-inputs-radio--group',
    },
  ),
  component(
    'primitive.toggle',
    '@minion-stack/ui#Toggle',
    { size: ['sm', 'md', 'touch'] },
    ['off', 'on', 'focus-visible', 'disabled'],
    ['color.action.*', 'color.border.*', 'radius.pill', 'motion.interaction.*'],
    {
      exportName: 'Toggle',
      variantTypes: { size: { typeName: 'ToggleSize' } },
    },
    {
      summary:
        'An on/off switch that applies immediately. `pressed` is the state; `onchange` receives the new value.',
      keywords: ['toggle', 'switch', 'on off', 'enable', 'setting'],
      a11y: {
        role: 'switch (aria-checked)',
        name: 'required by type: `label` → aria-label',
        keys: ['Enter / Space: toggle'],
        focus: 'native button',
      },
      do: [
        'Use for a setting that takes effect at once',
        'Show the saved state optimistically and roll back on error',
      ],
      dont: [
        'Use inside a form that only saves on submit: use a checkbox',
        'Put "on/off" in the label; the switch already says it',
      ],
      example: 'atoms-inputs-toggle--default',
      replaces: ['$lib/components/ui Toggle (legacy props adapter)'],
    },
  ),
  component(
    'primitive.form-field',
    '@minion-stack/ui#FormField',
    {},
    ['default', 'required', 'invalid', 'disabled', 'help'],
    ['color.text.*', 'color.field.*', 'space.form.*', 'type.label'],
    { exportName: 'FormField' },
    {
      summary:
        'The @minion-stack/ui field wrapper: label, helper and error around a control it hands ids to. Used inside Input, Textarea and Select.',
      keywords: ['form field', 'label', 'helper', 'error', 'field wrapper'],
      a11y: {
        role: 'none (wrapper); the control gets the role',
        name: 'required by type: `label` (a real <label for>)',
        focus: 'the error renders with role="alert"',
      },
      do: [
        'Prefer the control’s own `label` prop (Input, Select) — they render this for you',
        'In hub screens use form.field, which also sets aria-errormessage',
      ],
      dont: ['Wrap a control that already has a label'],
      example: 'atoms-inputs-formfield--input',
    },
  ),
  component(
    'form.field',
    '$lib/components/ui/foundations/FormField.svelte',
    { orientation: ['stacked', 'inline'] },
    ['default', 'required', 'invalid', 'disabled', 'help'],
    ['color.text.*', 'color.field.*', 'space.form.*', 'type.label'],
    { variantTypes: { orientation: { typeName: 'FormFieldOrientation' } } },
    {
      summary:
        'The hub field: owns the label, helper, error and every id; the control spreads the props it is given (`children(control)`).',
      keywords: ['form field', 'label', 'helper text', 'validation', 'error', 'field'],
      a11y: {
        role: 'none (wrapper); the control gets the role',
        name: 'required by type: `label`; `hideLabel` keeps it for assistive technology only',
        focus:
          'error linked by aria-describedby and aria-errormessage, announced politely (role="status")',
      },
      do: [
        'Spread the snippet argument onto the control: `{#snippet children(control)}<input {...control} />{/snippet}`',
        'Use `orientation="inline"` for a short control beside its label',
      ],
      dont: [
        'Generate ids yourself or with an instance counter',
        'Put a radio or checkbox group in it: use form.fieldset',
      ],
      example: 'atoms-forms-field--with-error',
      replaces: ['local label + error markup'],
    },
  ),
  component(
    'form.field-group',
    '$lib/components/ui/foundations/FieldGroup.svelte',
    { direction: ['row', 'column'] },
    ['default'],
    ['space.form.*', 'layout.content.*'],
    { variantProperties: { direction: { propertyName: 'direction' } } },
    {
      summary:
        'Lays out controls that already carry their own labels, in a row or a column, as one named group.',
      keywords: ['field group', 'group', 'row of fields', 'inline fields'],
      a11y: {
        role: 'group',
        name: 'required by type: `label` → aria-label',
      },
      do: ['Use for pairs like "opens / closes" or "from / to"'],
      dont: [
        'Use it for checkbox or radio groups: use form.fieldset',
        'Use it to label a single control',
      ],
      example: 'atoms-forms-fieldgroup--row',
    },
  ),
  component(
    'form.fieldset',
    '$lib/components/ui/foundations/FormFieldset.svelte',
    {},
    ['default', 'disabled'],
    ['color.surface.*', 'color.border.*', 'space.form.*', 'radius.surface'],
    undefined,
    {
      summary:
        'A native <fieldset> whose legend names a group of checkboxes or radios, with helper and error for the group.',
      keywords: ['fieldset', 'legend', 'checkbox group', 'radio group', 'options group'],
      a11y: {
        role: 'group (native fieldset)',
        name: 'required by type: `legend`',
        focus: 'error linked by aria-describedby, announced politely (role="status")',
      },
      do: [
        'Put the question in `legend` and the options inside',
        '`disabled` disables every control inside',
      ],
      dont: ['Nest fieldsets', 'Use it for unrelated fields: use form.field-group'],
      example: 'atoms-forms-fieldset--checkbox-group',
    },
  ),
  component(
    'form.select',
    '@minion-stack/ui#Select',
    { size: ['sm', 'md', 'lg', 'touch'] },
    ['default', 'focus-visible', 'invalid', 'disabled'],
    ['color.field.*', 'space.control.*', 'radius.control', 'layer.popover'],
    {
      exportName: 'Select',
      variantTypes: { size: { typeName: 'SelectSize' } },
    },
    {
      summary:
        'A native <select> with label, helper and error, from @minion-stack/ui. Options come from `options` or children.',
      keywords: ['select', 'dropdown', 'choose', 'options', 'picker'],
      a11y: {
        role: 'combobox (native select)',
        name: '`label` — optional by type today; without it the select has no name',
        keys: ['native: arrows, type-ahead, Enter / Space open'],
        focus: 'native',
      },
      do: [
        'Use for a short fixed list (under about 15 options)',
        'Use `placeholder` for "choose one" instead of a fake first option',
      ],
      dont: [
        'Hand-write <select> (lint: native-select)',
        'Use it for searchable or long lists: use the hub Combobox or Picker',
      ],
      example: 'atoms-inputs-select--default',
      replaces: ['raw <select>', '$lib/components/ui Select (legacy props adapter)'],
    },
  ),
  component(
    'form.toggle',
    '@minion-stack/ui#Toggle',
    { size: ['sm', 'md', 'touch'] },
    ['off', 'on', 'focus-visible', 'disabled'],
    ['color.action.*', 'color.border.*', 'radius.pill', 'motion.interaction.*'],
    {
      exportName: 'Toggle',
      variantTypes: { size: { typeName: 'ToggleSize' } },
    },
    {
      summary:
        'An on/off switch that applies immediately. `pressed` is the state; `onchange` receives the new value.',
      keywords: ['toggle', 'switch', 'on off', 'enable', 'setting'],
      a11y: {
        role: 'switch (aria-checked)',
        name: 'required by type: `label` → aria-label',
        keys: ['Enter / Space: toggle'],
        focus: 'native button',
      },
      do: [
        'Use for a setting that takes effect at once',
        'Show the saved state optimistically and roll back on error',
      ],
      dont: [
        'Use inside a form that only saves on submit: use a checkbox',
        'Put "on/off" in the label; the switch already says it',
      ],
      example: 'atoms-inputs-toggle--default',
      replaces: ['$lib/components/ui Toggle (legacy props adapter)'],
    },
  ),
  component(
    'navigation.tabs',
    '$lib/components/ui/Tabs.svelte',
    { size: ['sm', 'md'] },
    ['default', 'active', 'hover', 'focus-visible', 'disabled'],
    ['color.text.*', 'color.action.*', 'space.control.*', 'motion.interaction.*'],
    { variantTypes: { size: { typeName: 'TabsSize' } } },
    {
      summary:
        'A tab strip that switches panels in place. Arrow keys move between tabs; the panels use the ids it derives from `id`.',
      keywords: ['tabs', 'tab bar', 'switch view', 'sections', 'tablist'],
      a11y: {
        role: 'tablist / tab',
        name: 'required by type: `aria-label` for the list; each tab is named by its label',
        keys: [
          'Left / Right (and Up / Down): next or previous enabled tab, wrapping',
          'Home / End: first or last tab',
        ],
        focus: 'roving: arrow keys move focus and select',
      },
      do: [
        'Give each panel role="tabpanel", `id="{id}-panel-{value}"` and `aria-labelledby="{id}-tab-{value}"`',
        'Bind `value` to the active tab',
      ],
      dont: [
        'Use tabs to navigate between pages: use navigation.section-nav',
        'Hide content a user needs to compare across tabs',
      ],
      example: 'atoms-layout-tabs--default',
    },
  ),
  component(
    'feedback.status-dot',
    '$lib/components/ui/StatusDot.svelte',
    { state: ['active', 'attention', 'disabled'], expanded: ['false', 'true'] },
    ['collapsed', 'expanded'],
    ['color.status.*', 'motion.status.*'],
    {
      variantProperties: {
        state: { propertyName: 'state' },
        expanded: { propertyName: 'expanded' },
      },
    },
    {
      summary:
        'A coloured dot for a live state; `label` turns it into a chip whose label shows on hover or when `expanded`.',
      keywords: ['status dot', 'indicator', 'online', 'live', 'presence'],
      a11y: {
        role: 'img (the chip, with `state` + `label`); the plain `status` dot is silent',
        name: 'the chip: `label` rides aria-label, so the state is spoken even when the text is hidden',
      },
      do: ['Use the chip (`state` + `label`) when the dot is the only sign of the state'],
      dont: ['Use the plain `status` dot as the only signal of a state: it is not announced'],
      example: 'atoms-feedback-statusdot--labeled-chip',
    },
  ),
  component(
    'feedback.spinner',
    '@minion-stack/ui#Spinner',
    { size: ['xs', 'sm', 'md', 'lg'] },
    ['active'],
    ['color.action.*', 'motion.loading.*'],
    {
      exportName: 'Spinner',
      variantTypes: { size: { typeName: 'SpinnerSize' } },
    },
    {
      summary:
        'An indeterminate loading indicator. With `label` it is announced as a status; without it, it is hidden from assistive technology.',
      keywords: ['spinner', 'loading', 'busy', 'progress', 'wait'],
      a11y: {
        role: 'status (with label) or hidden',
        name: '`label` → aria-label; omit it only when nearby text already says it is loading',
      },
      do: [
        'Pass `label` when the spinner is the only sign of loading',
        'Use primitive.button `loading` for a busy button',
      ],
      dont: [
        'Show a page-level spinner for a list: use feedback.skeleton or feedback.async-boundary',
      ],
      example: 'atoms-feedback-spinner--default',
      replaces: ['$lib/components/ui Spinner (legacy props adapter)'],
    },
  ),
  component(
    'feedback.skeleton',
    '@minion-stack/ui#Skeleton',
    { shape: ['text', 'rect', 'circle'] },
    ['loading'],
    ['color.surface.*', 'radius.*', 'motion.loading.*'],
    {
      exportName: 'Skeleton',
      variantTypes: { shape: { typeName: 'SkeletonShape' } },
    },
    {
      summary: 'A placeholder shape (text lines, rectangle or circle) while content loads.',
      keywords: ['skeleton', 'placeholder', 'loading', 'shimmer'],
      a11y: {
        role: 'status (with label) or hidden',
        name: '`label` → aria-label; without it the placeholder is silent',
      },
      do: [
        'Match the shape of the content that will replace it',
        'Label one skeleton per region, not every line',
      ],
      dont: ['Keep a skeleton after the request fails: show the error state'],
      example: 'atoms-feedback-skeleton--card-placeholder',
      replaces: ['$lib/components/ui Skeleton (legacy props adapter)'],
    },
  ),
  component(
    'feedback.empty-state',
    '$lib/components/ui/EmptyState.svelte',
    { tone: ['neutral', 'error'], compact: ['false', 'true'] },
    ['default', 'with-action'],
    ['color.text.*', 'color.status.*', 'space.section.*', 'type.*'],
    {
      variantTypes: { tone: { typeName: 'EmptyStateTone' } },
      variantProperties: { compact: { propertyName: 'compact' } },
    },
    {
      summary:
        'A message for a view with nothing to show: icon, title, optional description and recovery action.',
      keywords: ['empty state', 'no results', 'nothing here', 'zero state', 'blank slate'],
      a11y: {
        role: 'none (heading + text)',
        name: 'its `title` renders as an <h3>',
      },
      do: [
        'Say what is missing and offer the next step in `action`',
        'Use `tone="error"` only for a failure, with a retry',
      ],
      dont: [
        'Show it for "no permission": use feedback.async-boundary `forbidden`',
        'Show it while still loading',
      ],
      example: 'atoms-feedback-emptystate--with-action',
    },
  ),
  component(
    'feedback.async-boundary',
    '$lib/components/ui/foundations/AsyncBoundary.svelte',
    {
      state: ['loading', 'ready', 'empty', 'error', 'forbidden', 'unavailable'],
      compact: ['false', 'true'],
    },
    ['loading', 'ready', 'empty', 'error', 'forbidden', 'unavailable'],
    ['color.surface.*', 'color.status.*', 'space.section.*'],
    {
      variantTypes: { state: { typeName: 'AsyncBoundaryState' } },
      variantProperties: { compact: { propertyName: 'compact' } },
    },
    {
      summary:
        'One component for the six states of loaded data: loading, ready, empty, error, forbidden and unavailable. `state.kind` picks the view.',
      keywords: ['loading', 'error state', 'empty', 'forbidden', 'retry', 'async', 'data states'],
      a11y: {
        role: 'section (aria-busy while loading); state messages are role="status", forbidden is a named region',
        name: 'each state shows its own title as an <h3>',
      },
      do: [
        'Give `retry` on recoverable error and unavailable states',
        'Supply localized, domain-specific titles for empty and unavailable',
      ],
      dont: [
        'Show permission problems as empty data',
        'Stack your own spinner, empty and error blocks around it',
      ],
      example: 'components-data-collectionstate--failed',
      replaces: ['local {#if loading}/{:else if error} ladders'],
    },
  ),
  component(
    'overlay.dialog',
    '$lib/components/ui/foundations/Dialog.svelte',
    {
      size: ['sm', 'md', 'lg', 'xl'],
      presentation: ['dialog', 'sheet', 'bare'],
      placement: ['left', 'right', 'bottom'],
      variant: ['default', 'crt', 'voxelized', 'canvas', 'terminal'],
    },
    ['closed', 'opening', 'open', 'closing'],
    ['color.overlay.*', 'color.surface.*', 'radius.overlay', 'shadow.overlay', 'layer.dialog'],
    {
      variantTypes: {
        size: { typeName: 'DialogSize' },
        presentation: { typeName: 'DialogPresentation' },
        placement: { typeName: 'SheetPlacement' },
        variant: { typeName: 'DialogVariant' },
      },
    },
    {
      summary:
        'Modal dialog on the native <dialog>. For a yes/no decision use overlay.confirm-dialog; for a side panel use overlay.sheet.',
      keywords: ['dialog', 'modal', 'popup', 'overlay', 'form dialog', 'window'],
      a11y: {
        role: 'dialog | alertdialog (`role`)',
        name: 'required by type (DialogName): `title` or `labelledBy`',
        keys: ['Escape: close (asks first when dirty)', 'Tab / Shift+Tab: stay inside the dialog'],
        focus:
          'moves in on open (`initialFocus` or first control); the page behind is inert; returns to the opener on close',
      },
      do: [
        'Put the form in children and the actions in `footer`',
        'Pass `dirty` when a custom control changed something, so dismissing asks before discarding',
        'Use `initialFocus` (a selector) to start on the first field',
      ],
      dont: [
        'Hand-write <dialog> or role="dialog" markup (planned lint: raw-dialog)',
        'Use the deprecated ui/Modal in new code',
        'Build your own "discard changes?" prompt: `dirty` and `guardDismiss` already do it',
      ],
      example: 'atoms-overlays-dialog--edit-form',
      replaces: ['ui/Modal', 'hand-made <dialog> / role="dialog" overlays'],
    },
  ),
  component(
    'overlay.confirm-dialog',
    '$lib/components/ui/foundations/ConfirmDialog.svelte',
    {
      tone: ['default', 'danger'],
      variant: ['default', 'crt', 'voxelized', 'canvas', 'terminal'],
    },
    ['closed', 'open', 'submitting', 'error'],
    ['color.overlay.*', 'color.action.*', 'radius.overlay', 'shadow.overlay', 'layer.dialog'],
    {
      variantTypes: {
        tone: { typeName: 'ConfirmDialogTone' },
        variant: {
          typeName: 'DialogVariant',
          sourcePath: '$lib/components/ui/foundations/Dialog.svelte',
        },
      },
    },
    {
      summary:
        'A yes/no decision as an alert dialog. Keeps itself open and shows `failureMessage` when an async `onconfirm` rejects.',
      keywords: ['confirm', 'are you sure', 'delete', 'destructive', 'alert dialog', 'yes no'],
      a11y: {
        role: 'alertdialog',
        name: 'required by type: `title`; described by `message`',
        keys: ['Escape: cancel', 'Enter: activate the focused button'],
        focus: 'first focus on Cancel (the action that loses nothing); returns to the opener',
      },
      do: [
        'Use `tone="danger"` for a destructive action and name the thing in `message`',
        'Return a promise from `onconfirm` so the dialog shows progress and failure',
      ],
      dont: ['Use window.confirm()', 'Use it for a form: use overlay.dialog'],
      example: 'atoms-overlays-confirmdialog--open',
      replaces: ['window.confirm()', 'ad-hoc confirm modals'],
    },
  ),
  component(
    'overlay.sheet',
    '$lib/components/ui/foundations/Sheet.svelte',
    {
      placement: ['left', 'right', 'bottom'],
      size: ['sm', 'md', 'lg', 'xl'],
      variant: ['default', 'crt', 'voxelized', 'canvas', 'terminal'],
    },
    ['closed', 'opening', 'open', 'closing'],
    ['color.overlay.*', 'color.surface.*', 'shadow.overlay', 'layer.sheet', 'motion.overlay.*'],
    {
      variantTypes: {
        placement: {
          typeName: 'SheetPlacement',
          sourcePath: '$lib/components/ui/foundations/Dialog.svelte',
        },
        size: {
          typeName: 'DialogSize',
          sourcePath: '$lib/components/ui/foundations/Dialog.svelte',
        },
        variant: {
          typeName: 'DialogVariant',
          sourcePath: '$lib/components/ui/foundations/Dialog.svelte',
        },
      },
    },
    {
      summary: 'The dialog contract presented as a panel from the left, right or bottom edge.',
      keywords: ['sheet', 'drawer', 'side panel', 'slide over', 'bottom sheet'],
      a11y: {
        role: 'dialog',
        name: 'required by type (DialogName): `title` or `labelledBy`',
        keys: ['Escape: close (asks first when dirty)', 'Tab / Shift+Tab: stay inside'],
        focus: 'same as overlay.dialog: moves in, page inert, returns to the opener',
      },
      do: [
        'Use for details or filters next to the content they belong to',
        '`placement="bottom"` on phone-first flows',
      ],
      dont: ['Hand-write a fixed side panel with its own backdrop'],
      example: 'atoms-overlays-sheet--right',
      replaces: ['hand-made drawers'],
    },
  ),
  component(
    'overlay.draggable-window',
    '$lib/components/ui/foundations/DraggableWindow.svelte',
    {
      variant: ['default', 'crt', 'voxelized', 'canvas', 'terminal'],
      compactPresentation: ['fullscreen', 'sheet'],
    },
    ['closed', 'open', 'dragging', 'resizing', 'maximized'],
    ['color.surface.*', 'color.border.*', 'radius.overlay', 'shadow.overlay', 'layer.window'],
    {
      variantTypes: {
        variant: { typeName: 'DraggableWindowVariant' },
        compactPresentation: { typeName: 'CompactWindowPresentation' },
      },
    },
    {
      summary:
        'A floating, non-modal window that can be moved and resized; below 768 px it becomes a full-screen task or a bottom sheet.',
      keywords: ['window', 'floating panel', 'draggable', 'resizable', 'non-modal'],
      a11y: {
        role: 'dialog (aria-modal="false"), title bar is a toolbar',
        name: 'required by type: `title`; `keyboardInstructions` is its description',
        keys: [
          'Alt+Arrow: move',
          'Alt+Shift+Arrow: resize',
          'Ctrl with either: smaller step',
          'Escape: close',
        ],
        focus: 'moves into the window on open and back to the opener on close',
      },
      do: [
        'Supply localized `keyboardInstructions`, and `resizeLabel` when resizable',
        'Use for tools the user keeps open while working on the page',
      ],
      dont: [
        'Use the legacy ui/DraggableDialog in new code',
        'Use it for a task that must be finished first: use overlay.dialog',
      ],
      example: 'atoms-overlays-draggablewindow--trigger',
      replaces: ['ui/DraggableDialog'],
    },
  ),
  component(
    'overlay.popover',
    '$lib/components/ui/Popover.svelte',
    { placement: ['top', 'right', 'bottom', 'left', 'bottom-end'] },
    ['closed', 'open'],
    ['color.surface.*', 'color.border.*', 'radius.popover', 'shadow.popover', 'layer.popover'],
    { variantTypes: { placement: { typeName: 'Placement' } } },
    {
      summary:
        'A floating panel anchored to a trigger button, for rich content or small forms (Zag popover).',
      keywords: ['popover', 'flyout', 'floating panel', 'anchored panel'],
      a11y: {
        role: 'dialog (non-modal) opened by a button',
        name: 'the trigger: its text, or `label` for an icon-only trigger',
        keys: ['Enter / Space on the trigger: open', 'Escape: close'],
        focus: 'moves into the panel on open; returns to the trigger on close',
      },
      do: [
        'Pass `label` when the trigger is only an icon',
        'Use `viewportContained` for wide panels on phones',
      ],
      dont: [
        'Use it for a list of actions: use overlay.dropdown',
        'Put a second popover inside it',
      ],
      example: 'atoms-overlays-popover--open',
    },
  ),
  component(
    'overlay.dropdown',
    '$lib/components/ui/Dropdown.svelte',
    { placement: ['top', 'right', 'bottom', 'left'] },
    ['closed', 'open', 'item-hover', 'item-disabled'],
    ['color.surface.*', 'color.action.*', 'radius.popover', 'shadow.popover', 'layer.popover'],
    { variantTypes: { placement: { typeName: 'Placement' } } },
    {
      summary:
        'A menu of actions or links opened from a trigger (Zag menu). Items come from `items`; a divider row separates groups.',
      keywords: ['dropdown', 'menu', 'actions menu', 'more', 'overflow menu', 'kebab'],
      a11y: {
        role: 'menu / menuitem',
        name: 'the trigger’s text; each item by its label (`ariaLabel` when a custom row shows state)',
        keys: [
          'Enter / Space / ArrowDown on the trigger: open',
          'Up / Down: move',
          'Enter: choose',
          'Escape or Tab: close and return to the trigger',
        ],
        focus: 'one tab stop; returns to the trigger',
      },
      do: ['Use `href` on an item that navigates', 'Mark destructive items with `danger`'],
      dont: [
        'Use it to choose a form value: use form.select or a Combobox',
        'Put a form inside: use overlay.popover',
      ],
      example: 'atoms-overlays-dropdown--open',
    },
  ),
  component(
    'overlay.tooltip',
    '$lib/components/ui/Tooltip.svelte',
    { placement: ['top', 'right', 'bottom', 'left'] },
    ['hidden', 'visible'],
    ['color.inverse.*', 'type.caption', 'radius.tooltip', 'layer.tooltip'],
    { variantTypes: { placement: { typeName: 'TooltipPlacement' } } },
    {
      summary:
        'A short hint on hover or keyboard focus; `content` for rich text, `interactive` for a panel the pointer may enter.',
      keywords: ['tooltip', 'hint', 'hover text', 'title'],
      a11y: {
        role: 'tooltip',
        name: 'its `label` describes the trigger; the trigger still needs its own name',
        keys: ['focus the trigger: show', 'Escape: hide'],
        focus: 'does not take focus',
      },
      do: [
        'Use `asChild` to put the trigger props on your own element',
        'Use `tapToOpen` where the hint matters on touch',
      ],
      dont: [
        'Put essential information or actions only in a tooltip',
        'Use `title=""` attributes instead',
      ],
      example: 'atoms-overlays-tooltip--hovered',
    },
  ),
  component(
    'layout.app-viewport',
    '$lib/components/ui/foundations/AppViewport.svelte',
    { density: ['comfortable', 'compact'], decoration: ['default', 'crt', 'voxelized'] },
    ['compact', 'medium', 'wide'],
    ['color.canvas', 'layout.viewport.*', 'space.safe-area.*'],
    {
      variantTypes: {
        density: { typeName: 'AppDensity' },
        decoration: { typeName: 'AppDecoration' },
      },
    },
    {
      summary:
        'The outermost frame of the signed-in app: owns the dynamic viewport height and safe areas, never document scroll.',
      keywords: ['viewport', 'app shell', 'safe area', 'root layout'],
      a11y: {
        role: 'none (frame)',
        name: 'not named',
      },
      do: ['Mount it once, in the root layout'],
      dont: ['Add another 100vh / 100dvh wrapper inside it'],
      example: 'layouts-crm-customers--default',
    },
  ),
  component(
    'layout.section-shell',
    '$lib/components/ui/foundations/SectionShell.svelte',
    {
      mode: ['responsive', 'stacked', 'split'],
      variant: ['default', 'canvas', 'terminal'],
    },
    ['compact', 'medium', 'wide'],
    ['color.canvas', 'color.border.*', 'layout.section.*'],
    {
      variantTypes: { mode: { typeName: 'SectionShellMode' } },
      variantProperties: { variant: { propertyName: 'variant' } },
    },
    {
      summary:
        'A module frame: section navigation beside (wide) or above (narrow) the module’s pages.',
      keywords: ['section shell', 'module layout', 'sidebar layout', 'split layout'],
      a11y: {
        role: 'none (frame); its navigation snippet holds the landmark',
        name: 'not named',
      },
      do: [
        'Put navigation.section-nav in the `navigation` snippet',
        'Use it in a module’s +layout.svelte',
      ],
      dont: ['Hand-write a two-column module layout'],
      example: 'layouts-crm-customers--default',
    },
  ),
  component(
    'navigation.section-nav',
    '$lib/components/ui/foundations/SectionNav.svelte',
    {},
    ['default', 'active', 'hover', 'focus-visible', 'disabled'],
    ['color.navigation.*', 'space.navigation.*', 'radius.control', 'layout.section-nav.*'],
    undefined,
    {
      summary:
        'A module’s page list: a rail at wide widths, a labelled strip below 1280 px, with optional search, groups and footer.',
      keywords: ['section nav', 'sub navigation', 'module nav', 'sidebar', 'side menu'],
      a11y: {
        role: 'complementary (aside) containing navigation; groups are role="group"',
        name: 'required by type: `ariaLabel`; groups by their label',
        keys: ['Tab: through the links (native)'],
        focus: 'native links',
      },
      do: [
        'Mark the current page with `activeId` (rendered as aria-current="page")',
        'Leave `href` off a disabled destination',
      ],
      dont: ['Use it for in-page tabs: use navigation.tabs'],
      example: 'layouts-crm-customers--default',
      replaces: ['ui/SideNav in module layouts'],
    },
  ),
  component(
    'layout.page-shell',
    '$lib/components/ui/foundations/PageShell.svelte',
    {
      archetype: [
        'dashboard',
        'collection',
        'record-detail',
        'form',
        'master-detail',
        'workspace',
        'canvas',
        'terminal',
        'public',
      ],
      scroll: ['page', 'region', 'none'],
      variant: ['default', 'crt', 'voxelized', 'canvas', 'terminal'],
    },
    ['compact', 'medium', 'wide'],
    ['color.canvas', 'layout.content.*', 'space.page.*'],
    {
      variantTypes: {
        archetype: { typeName: 'RouteArchetype' },
        scroll: { typeName: 'PageScrollMode' },
      },
      variantProperties: { variant: { propertyName: 'variant' } },
    },
    {
      summary: 'The frame of one page: declares its archetype and which element owns scrolling.',
      keywords: ['page shell', 'page layout', 'scroll owner', 'main'],
      a11y: {
        role: 'main (when no ancestor renders one), otherwise a plain block',
        name: '`labelledBy` → the page heading id (layout.page-header `titleId`)',
      },
      do: [
        'Pick one `archetype` and one scroll owner (`scroll`)',
        'Pass the PageHeader heading id as `labelledBy`',
      ],
      dont: ['Wrap an old page recipe in it instead of deleting the recipe', 'Nest two PageShells'],
      example: 'layouts-crm-customers--default',
    },
  ),
  component(
    'layout.public-task-shell',
    '$lib/components/ui/foundations/PublicTaskShell.svelte',
    {
      size: ['narrow', 'medium', 'wide'],
      tone: ['default', 'success', 'warning', 'danger'],
    },
    ['default', 'success', 'warning', 'danger', 'compact', 'medium', 'wide'],
    [
      'color.canvas',
      'color.surface.*',
      'color.status.*',
      'layout.viewport.*',
      'space.safe-area.*',
      'shadow.overlay',
      'motion.entrance.*',
    ],
    {
      variantTypes: {
        size: { typeName: 'PublicTaskShellSize' },
        tone: { typeName: 'PublicTaskShellTone' },
      },
    },
    {
      summary:
        'The whole page for a signed-out task (login, recovery, invitation, joining, booking): branded chrome, title, scrolling and safe areas.',
      keywords: ['public page', 'login', 'auth layout', 'onboarding', 'booking', 'signed out'],
      a11y: {
        role: 'main, with the task panel as a region named by its title',
        name: 'required by type: `title` (the page’s <h1>)',
      },
      do: [
        '`size="narrow"` for one-column credentials, `medium` for multi-step, `wide` only for grids',
        'Use `tone` only for the final state (success, warning, danger)',
      ],
      dont: [
        'Add another full-height wrapper or panel inside it',
        'Put essential information in `hero`: it is decorative',
      ],
      example: 'atoms-layout-publictaskshell--sign-in',
    },
  ),
  component(
    'layout.page-header',
    '$lib/components/ui/PageHeader.svelte',
    { sticky: ['false', 'true'] },
    ['default', 'with-subtitle', 'with-actions'],
    ['color.canvas', 'color.border.*', 'space.page.*', 'type.page-title', 'layer.sticky'],
    { variantProperties: { sticky: { propertyName: 'sticky' } } },
    {
      summary:
        'The top of a page: the <h1>, subtitle and actions ranked primary, secondary and overflow.',
      keywords: ['page header', 'title', 'heading', 'h1', 'page actions', 'toolbar'],
      a11y: {
        role: 'none (a <header> holding the page <h1>)',
        name: 'required by type: `title`; `titleId` lets layout.page-shell point at it',
        focus: 'native; on compact screens secondary actions move into the overflow menu',
      },
      do: [
        'Classify actions into `primaryActions`, `secondaryActions` and `overflowActions`',
        'One page header per page',
      ],
      dont: ['Use the deprecated `actions` snippet in new code', 'Add a second <h1> on the page'],
      example: 'atoms-layout-pageheader--full',
    },
  ),
  component(
    'layout.page-body',
    '$lib/components/ui/foundations/PageBody.svelte',
    {
      width: ['full', 'content', 'reading'],
      padding: ['none', 'compact', 'default'],
      scroll: ['inherit', 'region', 'none'],
    },
    ['compact', 'medium', 'wide'],
    ['layout.content.*', 'space.page.*'],
    {
      variantTypes: {
        width: { typeName: 'PageBodyWidth' },
        padding: { typeName: 'PageBodyPadding' },
      },
      variantProperties: { scroll: { propertyName: 'scroll' } },
    },
    {
      summary:
        'The content area of a page: width (full, content, reading), padding and whether it is the scroll region.',
      keywords: ['page body', 'content', 'container', 'max width'],
      a11y: {
        role: 'none (container)',
        name: 'not named',
      },
      do: [
        'Use `width="reading"` for long text',
        '`scroll="region"` only when its PageShell has `scroll="region"`',
      ],
      dont: ['Add your own max-width / padding wrapper inside it'],
      example: 'layouts-crm-customers--default',
    },
  ),
  component(
    'navigation.primary',
    '$lib/components/layout/GNav.svelte',
    {},
    ['expanded', 'collapsed', 'mobile-open'],
    ['color.navigation.*', 'space.navigation.*', 'layout.primary-nav.*', 'layer.navigation'],
    undefined,
    {
      summary:
        'Keyboard navigation chords for the whole app: press g, then a letter (h home, c CRM, p POS …). Shows a hint strip while armed.',
      keywords: ['keyboard shortcuts', 'go to', 'chords', 'g then key', 'navigation'],
      a11y: {
        role: 'none (hint strip; the keys are the interface)',
        name: 'not named',
        keys: ['g, then a letter: go to that module (about 1.5 s window)'],
      },
      do: ['Mount once in the app shell'],
      dont: ['Assign `g` as a destination letter: it starts the chord'],
      example: 'components-navigation-gnav--armed-press-g',
    },
  ),
  component(
    'navigation.topbar',
    '$lib/components/layout/Topbar.svelte',
    {},
    ['default', 'menu-open', 'offline'],
    ['color.navigation.*', 'space.navigation.*', 'layout.topbar.*', 'layer.navigation'],
    undefined,
    {
      summary:
        'The app’s top bar: brand, module picker, command palette button, notifications and, on phones, the menu toggle.',
      keywords: ['top bar', 'header', 'app bar', 'navbar'],
      a11y: {
        role: 'banner (header) containing the primary navigation landmark',
        name: 'its controls are labelled (open command palette, toggle menu …)',
      },
      do: ['Mount once in the app shell'],
      dont: ['Render a second top bar in a module layout'],
      example: 'components-navigation-topbar--mobile-header',
    },
  ),
  component(
    'overlay.command-palette',
    '$lib/components/layout/CommandPalette.svelte',
    {},
    ['closed', 'open', 'searching', 'no-results'],
    ['color.overlay.*', 'color.surface.*', 'radius.overlay', 'shadow.overlay', 'layer.command'],
    undefined,
    {
      summary: 'The Mod+K palette: a search box over commands and records, in a modal dialog.',
      keywords: ['command palette', 'search', 'cmd k', 'quick actions', 'jump to'],
      a11y: {
        role: 'dialog containing a combobox and listbox',
        name: 'the input is named by its search placeholder text (aria-label)',
        keys: ['Mod+K: toggle', 'Up / Down: move the active option', 'Enter: run', 'Escape: close'],
        focus:
          'focus in the search box; the page behind is inert; returns to where it was on close',
      },
      do: ['Add commands through the command-palette state, not by forking the component'],
      dont: ['Mount a second palette'],
      example: 'components-overlays-commandpalette--open',
    },
  ),
  component(
    'feedback.toaster',
    '$lib/components/layout/Toaster.svelte',
    {},
    ['empty', 'single', 'stacked'],
    ['color.status.*', 'radius.surface', 'shadow.overlay', 'layer.toast', 'motion.status.*'],
    undefined,
    {
      summary:
        'The stack of toasts. Call toastSuccess / toastError / toastInfo / toastWarning / toastLoading from `$lib/state/ui/toast.svelte`; never mount it yourself.',
      keywords: ['toast', 'notification', 'snackbar', 'flash message', 'alert'],
      a11y: {
        role: 'group of toasts (not a live region)',
        name: 'named by the notifications title; each toast is spoken by the shared announcer',
      },
      do: [
        'Use toastPromise / toastAsync for a request that takes time',
        'Keep the title short and the outcome explicit',
      ],
      dont: [
        'Put the only copy of an error in a toast: show it next to the field or record too',
        'Add your own aria-live region for the same message',
      ],
      example: 'components-overlays-toaster--success',
    },
  ),
] as const satisfies readonly ComponentDesignMeta[];

export const COMPONENT_DESIGN_BY_ID = new Map(
  COMPONENT_DESIGN_REGISTRY.map((entry) => [entry.codeId, entry] as const),
);
