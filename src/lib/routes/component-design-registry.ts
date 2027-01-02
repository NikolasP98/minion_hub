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
    'feedback.banner',
    '$lib/components/ui/Banner.svelte',
    { tone: ['info', 'success', 'warning', 'danger'], presentation: ['banner', 'bare'] },
    ['status', 'alert'],
    ['color.info.*', 'color.warning.*', 'color.success.*', 'color.danger.*'],
    {
      variantTypes: {
        tone: { typeName: 'BannerTone' },
        presentation: { typeName: 'BannerPresentation' },
      },
    },
    {
      summary:
        'An inline, named notice that stays in the reading flow next to the affected content.',
      keywords: ['notice', 'alert', 'warning', 'status', 'inline banner'],
      a11y: {
        role: 'status by default, alert when urgent',
        name: 'required by FieldName, reuse the visible title when available',
        focus: 'does not steal focus; any child controls keep their native tab order',
      },
      do: [
        'Use warning or danger for an actionable problem, and reserve urgent for immediate errors',
      ],
      dont: ['Use it as a page header or a temporary toast'],
      example: 'foundations-staticprimitives--banner',
      replaces: ['hand-made inline notices'],
    },
  ),
  component(
    'navigation.collapsible',
    '$lib/components/ui/Collapsible.svelte',
    { presentation: ['panel', 'bare'] },
    ['collapsed', 'expanded', 'focus-visible'],
    ['color.surface-1', 'color.border-default', 'space.card'],
    { variantTypes: { presentation: { typeName: 'CollapsiblePresentation' } } },
    {
      summary:
        'A native named disclosure with optional custom summary content and bindable open state.',
      keywords: ['details', 'summary', 'disclosure', 'expand', 'collapse', 'accordion'],
      a11y: {
        role: 'native summary disclosure button',
        name: 'a label is required; custom visual summary content can include a count or icon',
        keys: ['Enter or Space: toggle the disclosure', 'Tab: move through expanded content'],
        focus: 'stays on the summary while toggling',
      },
      do: ['Use group to pair mutually exclusive disclosures, such as an FAQ'],
      dont: ['Put another button or link inside the summary'],
      example: 'foundations-staticprimitives--disclosure',
      replaces: ['hand-made details/summary disclosures'],
    },
  ),
  component(
    'content.code-block',
    '$lib/components/ui/CodeBlock.svelte',
    { presentation: ['block', 'bare'] },
    ['wrap', 'scroll'],
    ['color.surface-2', 'color.border-default', 'type.mono'],
    { variantTypes: { presentation: { typeName: 'CodeBlockPresentation' } } },
    {
      summary:
        'Preserves whitespace in a named code or tool-output region and displays a code string as text.',
      keywords: ['code', 'preformatted', 'logs', 'json', 'tool output'],
      a11y: {
        role: 'region containing native preformatted code',
        name: 'required by FieldName, normally the visible heading above the block',
        focus: 'no custom keyboard handler',
      },
      do: ['Pass a code string for escaped text, or a snippet for trusted rendered markup'],
      dont: ['Use it as an editable code field'],
      example: 'foundations-staticprimitives--tool-output',
      replaces: ['hand-made preformatted tool outputs'],
    },
  ),
  component(
    'content.kbd',
    '$lib/components/ui/Kbd.svelte',
    { presentation: ['keycap', 'bare'] },
    ['keycap', 'bare'],
    ['color.surface-3', 'color.border-default', 'type.mono'],
    { variantTypes: { presentation: { typeName: 'KbdPresentation' } } },
    {
      summary: 'Displays the key or chord in a shortcut hint using native keyboard-input markup.',
      keywords: ['keyboard', 'keycap', 'shortcut', 'hotkey', 'kbd'],
      a11y: {
        role: 'native keyboard input text',
        name: 'requires visible key text or a child snippet',
        focus: 'not interactive and not a tab stop',
      },
      do: ['Keep the action description near the key or chord'],
      dont: ['Use it as a replacement for a Button or create a keyboard handler on the keycap'],
      example: 'foundations-staticprimitives--keys',
      replaces: ['hand-made kbd keycaps'],
    },
  ),
  component(
    'navigation.stepper',
    '$lib/components/ui/Stepper.svelte',
    {},
    ['current', 'completed', 'upcoming', 'linear'],
    ['color.accent', 'color.on-accent', 'color.border'],
    undefined,
    {
      summary: 'Named sequence of setup steps with a bindable active index and linked panels.',
      keywords: ['steps', 'wizard', 'progress', 'step indicator'],
      a11y: {
        role: 'named tablist with step tabs and their linked tabpanels',
        name: 'required label describes the entire sequence; each step title names its tab',
        keys: [
          'Arrow Left/Right or Home/End: select the adjacent or outer step in a non-linear flow',
          'Tab: leave the step list for the current panel',
        ],
        focus: 'moves with non-linear keyboard navigation; linear flows provide separate actions',
      },
      do: [
        'Render a panel with getContentProps for every step and keep form validation in the flow',
      ],
      dont: ['Use step triggers to bypass a validation requirement in a linear flow'],
      example: 'foundations-navigationprimitives--steps',
      replaces: ['direct Zag steps chrome in multi-step forms'],
    },
  ),
  component(
    'navigation.step-trail',
    '$lib/components/ui/StepTrail.svelte',
    {},
    ['done', 'current', 'upcoming', 'expanded', 'collapsed'],
    ['color.accent', 'color.on-accent', 'color.border-strong', 'color.surface-1'],
    undefined,
    {
      summary:
        'Vertical sequence of the steps left for one piece of work, with one step open in place.',
      keywords: ['steps', 'checklist', 'timeline', 'what is next', 'journey'],
      a11y: {
        role: 'named ordered list; the current item has aria-current="step"',
        name: 'required label names the sequence; each openable step title names its disclosure',
        keys: ['Enter or Space: open or close the focused step'],
        focus: 'each openable step head is one tab stop; a step without content is plain text',
      },
      do: ['Derive the states from the record, and say in `summary` why a step waits'],
      dont: ['Use for a wizard whose panels replace each other; that is Stepper'],
      example: 'foundations-worksurface--step-trail',
      replaces: ['hand-made numbered step cards'],
    },
  ),
  component(
    'collection.selectable-list',
    '$lib/components/ui/SelectableList.svelte',
    {},
    ['selected', 'hover', 'focus-visible', 'empty'],
    ['color.text-primary', 'color.surface-2', 'color.accent'],
    undefined,
    {
      summary: 'Plain list to pick one record from; the host draws the row.',
      keywords: ['list', 'listbox', 'master detail', 'clients', 'pick one'],
      a11y: {
        role: 'listbox with options',
        name: 'required label describes the list; the row content names each option',
        keys: [
          'Arrow Up/Down or Home/End: move without selecting',
          'Enter or Space: select the focused row',
        ],
        focus: 'one tab stop: the last focused row, else the selected one, else the first',
      },
      do: ['Keep the selection in the host and pass stable keys'],
      dont: ['Put buttons or links inside a row', 'Use for columns or bulk actions; use DataTable'],
      example: 'foundations-worksurface--selectable-list',
      replaces: ['hand-made lists of selectable buttons'],
    },
  ),
  component(
    'layout.morph-panel',
    '$lib/components/ui/MorphPanel.svelte',
    {},
    ['open', 'closed', 'moving', 'reduced-motion'],
    ['color.surface-1', 'motion.duration-slow', 'motion.ease-standard'],
    undefined,
    {
      summary: 'One surface that turns into another, growing out of an element of the first.',
      keywords: ['transition', 'morph', 'expand', 'detail', 'calendar to details'],
      a11y: {
        role: 'none; the covered side is inert while the other one is open',
        name: 'the host names both surfaces',
        keys: [],
        focus: 'the host returns focus to the origin when it closes the panel',
      },
      do: [
        'Return the element that was opened from `origin`, and give the way back a visible control',
      ],
      dont: ['Use for a layer above the page; that is Dialog or Sheet'],
      example: 'foundations-worksurface--morph-panel',
      replaces: ['swapping two views with an {#if}'],
    },
  ),
  component(
    'navigation.tree-list',
    '$lib/components/ui/TreeList.svelte',
    {},
    ['expanded', 'collapsed', 'selected', 'focus-visible'],
    ['color.text-primary', 'color.surface-2', 'color.accent'],
    undefined,
    {
      summary: 'Named, single-selection hierarchical list backed by a Zag tree collection.',
      keywords: ['tree', 'files', 'hierarchy', 'directory', 'expand'],
      a11y: {
        role: 'tree with treeitems and nested groups',
        name: 'required label describes the tree; the collection supplies item names',
        keys: [
          'Arrow Up/Down or Home/End: navigate visible items',
          'Arrow Right/Left: expand, collapse, or move between levels',
          'Enter or Space: select a leaf or toggle a branch',
        ],
        focus: 'one tab stop represents the focused tree item',
      },
      do: ['Use stable unique values and apply all Zag props when supplying custom rows'],
      dont: ['Use a tree for controls or content without a hierarchy'],
      example: 'foundations-navigationprimitives--files',
      replaces: ['direct Zag tree root and list wrappers'],
    },
  ),
  component(
    'navigation.link',
    '$lib/components/ui/Link.svelte',
    { presentation: ['inline', 'bare'] },
    ['focus-visible'],
    ['color.link', 'space.0-5'],
    { variantTypes: { presentation: { typeName: 'LinkPresentation' } } },
    {
      summary:
        'Native destination link with an underlined inline default and a bare option for existing record layouts.',
      keywords: ['anchor', 'navigation', 'href', 'record link', 'external link'],
      a11y: {
        role: 'native link',
        name: 'supply meaningful visible text or a snippet; name icon-only snippets with aria-label',
        keys: ['Enter: follow the destination', 'Tab: move to the next control'],
        focus: 'uses the native tab order and the application focus ring',
      },
      do: [
        'Keep a real href so browser actions like copying a link and opening it in a new tab work',
        'Use the bare presentation if the parent owns an existing link style',
      ],
      dont: ['Use a link for a command with no destination; use Button instead'],
      example: 'foundations-link--inline',
      replaces: ['hand-made inline and record anchor wrappers'],
    },
  ),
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
        name: 'required by type (FieldName): `label` (a visible <label>), `labelledBy` / `aria-labelledby` (the id of a visible label elsewhere, such as a column header or the hub FormField label, which hands out `aria-labelledby` with its control props) or `ariaLabel` / `aria-label` when nothing on screen names it; a native spelling wins over its camelCase twin',
        focus: 'native; error is linked through aria-describedby and aria-invalid',
      },
      do: [
        'Pass `label` (or reuse a visible label with `labelledBy`); use `helper` for the format hint, `error` for the validation message',
        'Use `type="email"` / `"url"` so phones show the right keyboard',
      ],
      dont: [
        'Hand-write a text <input> (lint: raw-text-input)',
        'Use `type="number"` for a number: use form.number-input',
        'Put the label text in `placeholder` only',
      ],
      example: 'atoms-inputs-input--default',
      replaces: ['raw <input>'],
    },
  ),
  component(
    'form.number-input',
    '$lib/components/ui/NumberInput.svelte',
    {
      size: ['sm', 'md'],
      presentation: ['field', 'bare'],
      engine: ['native', 'zag'],
      binding: ['value', 'draft', 'controlled'],
    },
    ['empty', 'filled', 'focus-visible', 'out-of-range', 'invalid', 'disabled', 'readonly'],
    ['color.field.*', 'space.control.*', 'radius.control', 'type.body'],
    {
      variantTypes: {
        size: { typeName: 'NumberInputSize' },
        presentation: { typeName: 'NumberInputPresentation' },
        engine: { typeName: 'NumberInputEngine' },
        binding: { typeName: 'NumberInputBinding' },
      },
    },
    {
      summary:
        'A native number field by default: binds a `number | null` and preserves browser typing, clipboard, step alignment and bounds. For money shown as text use formatMoney; for a range use two fields.',
      keywords: [
        'number input',
        'numeric field',
        'spinbutton',
        'quantity',
        'stepper field',
        'integer',
        'decimal',
      ],
      a11y: {
        role: 'spinbutton (native unless engine="zag")',
        name: 'required by type (FieldName): `label` (a visible <label>), `labelledBy` / `aria-labelledby` (the id of a visible label elsewhere, such as a column header or the hub FormField label) or `ariaLabel` / `aria-label` when nothing on screen names it',
        keys: [
          'Native: browser numeric grammar, clipboard and step alignment',
          'Zag opt-in: Arrow keys add or remove one step; Page Up / Page Down use ten steps',
          'Zag opt-in: Home / End jump to explicit bounds',
          'Enter: commit (`onValueCommit`)',
        ],
        focus: 'native number input; aria-invalid is forwarded unless out of range or `invalid`',
      },
      do: [
        'Bind a number: `bind:value={qty}` (it is `null` while the field is empty)',
        'Choose binding once per instance. Use `binding="draft" bind:draft={draft}` for a textual seed, or `binding="controlled" nativeValue={draft} oninput={handler}` to keep the parent in control. Neither mode changes when the draft is unset.',
        'Forward input metadata via `name`, `form`, `autocomplete`, `inputmode`, `title`, `tabindex`, native accessible naming and description attributes, and app-specific `data-*` attributes. The wrapper owns the input type, value and component state.',
        'Set `min`, `max` and `step` so the arrow keys move in useful amounts',
        'Use `engine="zag"` only when intentionally choosing its different parser and keyboard behavior',
        'Use `presentation="bare"` and `class` only to keep an existing local look; new fields use the default',
      ],
      dont: [
        'Hand-write <input type="number"> (lint: raw-number-input)',
        'Clamp or round in `oninput`: set `min` / `max` / `step` and read the value on commit',
      ],
      example: 'atoms-inputs-numberinput--default',
      replaces: ['raw <input type="number">', 'Input type="number"'],
    },
  ),
  component(
    'form.date-input',
    '$lib/components/ui/DateInput.svelte',
    {
      kind: ['date', 'datetime-local', 'month'],
      picker: ['native', 'calendar'],
      presentation: ['field', 'bare'],
      size: ['sm', 'md'],
    },
    ['empty', 'filled', 'focus-visible', 'disabled', 'readonly', 'invalid'],
    ['color.field.*', 'space.control.*', 'radius.control', 'type.body'],
    {
      variantTypes: {
        kind: { typeName: 'DateInputKind' },
        picker: { typeName: 'DateInputPicker' },
        presentation: {
          typeName: 'TemporalInputPresentation',
          sourcePath: '$lib/components/ui/temporal-input.ts',
        },
        size: { typeName: 'TemporalInputSize', sourcePath: '$lib/components/ui/temporal-input.ts' },
      },
    },
    {
      summary:
        'Binds a native local date, date and time, or month string. The optional Zag day calendar shares the date-only value with the native field. An empty control binds an empty string.',
      keywords: ['date', 'month', 'calendar', 'datetime-local', 'date picker'],
      a11y: {
        role: 'native date control, with an optional calendar grid',
        name: 'required by FieldName: label, labelledBy, ariaLabel, or the native ARIA spelling',
        keys: [
          'Tab and arrow keys: native date segments',
          'Enter on the calendar button: open the optional day grid',
          'Arrow keys or Page Up / Down in the grid: navigate days or months',
          'Enter in the grid: select a date. Escape closes the calendar',
        ],
        focus: 'native field focus, with the calendar taking focus while navigating dates',
      },
      do: [
        'Use `bind:value` to read a local string without converting time zones',
        'Use `kind="month"` or `kind="datetime-local"` when the value is not just a day',
        'Use `presentation="bare"` to keep existing field styles',
      ],
      dont: [
        'Hand-write <input type="date"> (lint: raw-date-input)',
        'Use the calendar picker for month-only or date-time fields',
      ],
      example: 'atoms-inputs-dateinput--default',
      replaces: ['raw date, datetime-local and month inputs'],
    },
  ),
  component(
    'form.time-input',
    '$lib/components/ui/TimeInput.svelte',
    { presentation: ['field', 'bare'], size: ['sm', 'md'] },
    ['empty', 'filled', 'focus-visible', 'disabled', 'readonly', 'invalid'],
    ['color.field.*', 'space.control.*', 'radius.control', 'type.body'],
    {
      variantTypes: {
        presentation: {
          typeName: 'TemporalInputPresentation',
          sourcePath: '$lib/components/ui/temporal-input.ts',
        },
        size: { typeName: 'TemporalInputSize', sourcePath: '$lib/components/ui/temporal-input.ts' },
      },
    },
    {
      summary:
        'Binds a local time of day with native platform time segments and time picker. An empty control binds an empty string.',
      keywords: ['time', 'time picker', 'clock time', 'schedule'],
      a11y: {
        role: 'native time control',
        name: 'required by FieldName: label, labelledBy, ariaLabel, or the native ARIA spelling',
        keys: ['Tab and arrow keys: native time segments'],
        focus: 'native; follows browser and platform conventions',
      },
      do: [
        'Set `min`, `max`, and numeric `step` in seconds when the caller restricts time slots',
        'Use `presentation="bare"` to keep existing field styles',
      ],
      dont: ['Hand-write <input type="time"> (lint: raw-date-input)'],
      example: 'atoms-inputs-timeinput--default',
      replaces: ['raw <input type="time">'],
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
        name: 'required by type (FieldName): `label` (a visible <label>), `labelledBy` / `aria-labelledby` (the id of a visible label elsewhere, such as a column header or the hub FormField label, which hands out `aria-labelledby` with its control props) or `ariaLabel` / `aria-label` when nothing on screen names it; a native spelling wins over its camelCase twin',
        focus: 'native; error is linked through aria-describedby and aria-invalid',
      },
      do: [
        'Pass `label` (or reuse a visible label with `labelledBy`)',
        'Set `rows` to the expected length of the text',
      ],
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
        name: 'required by type (FieldName): `label` (a visible <label>), `labelledBy` / `aria-labelledby` (the id of a visible label elsewhere, such as a column header or the hub FormField label, which hands out `aria-labelledby` with its control props) or `ariaLabel` / `aria-label` when nothing on screen names it; a native spelling wins over its camelCase twin',
        keys: ['native: arrows, type-ahead, Enter / Space open'],
        focus: 'native',
      },
      do: [
        'Use for a short fixed list (under about 15 options)',
        'Use `placeholder` for "choose one" instead of a fake first option',
      ],
      dont: [
        'Hand-write <select> (lint: native-select)',
        'Leave a hub $lib/components/ui Select unnamed (a type error; lint: unnamed-select)',
        'Use it for searchable or long lists: use the hub Combobox or Picker',
      ],
      example: 'atoms-inputs-select--default',
      replaces: [
        'raw <select>',
        '$lib/components/ui Select (legacy props adapter)',
        'form.select (merged into this entry)',
      ],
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
        'Hand-write <input type="checkbox"> (lint: raw-checkbox)',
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
      dont: [
        'A single radio on its own',
        'More than about six radios: use a Select',
        'Hand-write <input type="radio"> (lint: raw-radio)',
      ],
      example: 'atoms-inputs-radio--group',
      replaces: ['raw <input type="radio">'],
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
      replaces: [
        '$lib/components/ui Toggle (legacy props adapter)',
        'form.toggle (merged into this entry)',
      ],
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
        'Spread the snippet argument onto the control: `{#snippet children(control)}<Input {...control} />{/snippet}`',
        'Use `orientation="inline"` for a short control beside its label',
      ],
      dont: [
        'Generate ids yourself or with an instance counter',
        'Put a radio or checkbox group in it: use form.fieldset',
        'Hand-write a date or time <input>: use form.date-input or form.time-input with the supplied control props',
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
        'Hand-write <dialog> or role="dialog" markup (lint: raw-dialog)',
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
      dont: [
        'Use window.confirm()',
        'Use it for a form: use overlay.dialog',
        'Hand-write role="alertdialog" markup (lint: raw-dialog)',
      ],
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
      dont: [
        'Hand-write a fixed side panel with its own backdrop',
        'Hand-write <dialog> or role="dialog" markup for it (lint: raw-dialog)',
      ],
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
        name: "required by type (PopoverName): `labelledBy` (the id of the visible text inside the trigger) or `label` for an icon-only trigger; the panel is named by its trigger; a blank name (`''`) is a console error in dev",
        keys: ['Enter / Space on the trigger: open', 'Escape: close'],
        focus: 'moves into the panel on open; returns to the trigger on close',
      },
      do: [
        'Give the trigger text an id and pass it as `labelledBy`; pass `label` when the trigger is only an icon',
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
        'Use it to choose a form value: use primitive.select or a Combobox',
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
  // ── AI-ready S3: every barrel export and the shared composites (DataTable, BoardView, Chart, AI kit) ──
  component(
    'form.combobox',
    '$lib/components/ui/Combobox.svelte',
    {},
    ['closed', 'open', 'focus-visible', 'no-matches', 'disabled'],
    ['color.field.*', 'space.control.*', 'radius.control', 'layer.popover'],
    undefined,
    {
      summary:
        'A text input that filters a list as you type and picks one value (Zag combobox). For a long list that needs columns or a full window, use form.picker-combobox or overlay.picker.',
      keywords: ['combobox', 'autocomplete', 'typeahead', 'searchable select', 'filter list'],
      a11y: {
        role: 'combobox (input) + listbox of options',
        name: "required by type (ComboboxName): `label` (a visible <label>), `labelledBy` (the id of a visible label elsewhere, such as a column header) or `ariaLabel` when nothing on screen names it; a blank name (`''`) is a console error in dev",
        keys: [
          'type: filter the list',
          'ArrowDown / ArrowUp: open and move through options',
          'Enter: pick the highlighted option',
          'Escape: close the list',
        ],
        focus:
          'stays in the input; the list is in the top layer, so it is not clipped inside a dialog',
      },
      do: [
        'Name it by what is on screen: `label`, or `labelledBy` a visible header; `ariaLabel` only when nothing visible names it',
        'Pass a stable `id` per instance (it keys the Zag machine)',
        'Use for one value out of a list too long to scan (more than about 15)',
      ],
      dont: [
        'Use for a short fixed list: use primitive.select',
        'Use for several values: use form.multi-select-filter or overlay.picker with selectionMode="multiple"',
      ],
      example: 'atoms-inputs-combobox--default',
      replaces: ['hand-made input + dropdown suggestion lists'],
    },
  ),
  component(
    'form.picker-combobox',
    '$lib/components/ui/PickerCombobox.svelte',
    {},
    ['closed', 'open', 'picker-open', 'focus-visible', 'disabled'],
    ['color.field.*', 'space.control.*', 'radius.control', 'layer.popover', 'layer.window'],
    undefined,
    {
      summary:
        'One field with two ways in over the same items: type to filter (form.combobox), or press the trailing icon to browse them in overlay.picker with columns. Both write the same bound `value`.',
      keywords: [
        'picker combobox',
        'combobox with browse',
        'lookup field',
        'record field',
        'select record',
      ],
      a11y: {
        role: 'combobox (input) + a button (aria-haspopup="dialog") that opens the picker window',
        name: 'required by type (ComboboxName, as form.combobox) for the input; the icon button is named by `pickerLabel`, else `pickerTitle`',
        keys: ['as form.combobox', 'Enter / Space on the icon: open the picker'],
        focus: 'the picker window takes focus and returns it to the icon on close',
      },
      do: [
        'Pre-filter `items` once (for example a service’s assignees): both paths respect it',
        'Give `columns` that tell similar records apart (code, phone, date)',
      ],
      dont: ['Use when the list is short enough to scan: use form.combobox or primitive.select'],
      example: 'atoms-inputs-pickercombobox--default',
      replaces: ['a combobox next to a separate "browse" button'],
    },
  ),
  component(
    'overlay.picker',
    '$lib/components/ui/Picker.svelte',
    {},
    ['open', 'loading', 'empty', 'load-error', 'create-tab'],
    ['color.surface.*', 'color.border.*', 'radius.overlay', 'shadow.overlay', 'layer.window'],
    undefined,
    {
      summary:
        'A window that lists records in a searchable table for picking one or many, with optional async loading, disabled rows with a reason, and a create tab. Built on overlay.draggable-window and the shared table.',
      keywords: ['picker', 'record picker', 'lookup', 'choose records', 'select rows', 'browse'],
      a11y: {
        role: 'dialog (overlay.draggable-window), a search input and a table of rows; a tablist when `create` adds a tab',
        name: 'required by type: `title`',
        keys: [
          'type: search',
          'arrows: move through rows',
          'Enter: pick the row',
          'Escape: close',
          'Alt+Arrow: move the window',
        ],
        focus: 'moves into the window on open and back to the opener on close',
      },
      do: [
        'Pass `pickedIds` from the form: it is authoritative, so reopening shows what is already picked',
        'Pass `onUnpick` when the form allows removing a pick from here',
        'Explain disabled rows with `rowDisabledReason`',
      ],
      dont: [
        'Use the deprecated `multi`: use `selectionMode="multiple"`',
        'Show UUIDs as a column: show the human code',
      ],
      example: 'atoms-inputs-picker--open-single',
      replaces: ['page-specific record lookup modals'],
    },
  ),
  component(
    'overlay.context-menu',
    '$lib/components/ui/ContextMenu.svelte',
    {},
    ['open', 'submenu-open', 'disabled-item', 'checked-item'],
    ['color.surface.*', 'color.border.*', 'radius.popover', 'shadow.popover', 'layer.popover'],
    undefined,
    {
      summary:
        'A menu opened at the pointer (right-click or long-press), not under a trigger. Items can carry an icon, be dangerous, act as radio or checkbox choices, or open a submenu. For a menu under a button use overlay.dropdown.',
      keywords: ['context menu', 'right click', 'menu at pointer', 'long press', 'actions menu'],
      a11y: {
        role: 'menu with menuitem / menuitemradio / menuitemcheckbox rows',
        name: 'required by type: `label`; a submenu is named by its parent row',
        keys: [
          'ArrowDown / ArrowUp, Home / End, type-ahead: move',
          'ArrowRight / ArrowLeft: open / close a submenu',
          'Enter / Space: pick',
          'Escape or Tab: close',
        ],
        focus: 'first enabled row on open; back to the element that had focus on close',
      },
      do: [
        'Render it only while open and only with at least one item (`{#if at && items.length}`)',
        'Give every action an icon; choice rows use the check column',
        'Offer the same actions somewhere visible too (a kebab or toolbar) for touch and keyboard users',
      ],
      dont: [
        'Show a "Loading…" row: items must be ready when it opens',
        'Nest submenus to make a maze; one level is the norm',
      ],
      example: 'atoms-overlays-contextmenu--open',
      replaces: ['DataTable’s own header menu copy', 'hand-positioned menus'],
    },
  ),
  component(
    'form.multi-select-filter',
    '$lib/components/ui/MultiSelectFilter.svelte',
    {},
    ['nothing-selected', 'some-selected', 'open', 'focus-visible'],
    ['color.field.*', 'color.status.*', 'radius.pill', 'layer.popover'],
    undefined,
    {
      summary:
        'A compact filter trigger that opens a checklist of options; chosen ones show as removable pills next to it. Nothing selected means "show everything". The parent owns the selection.',
      keywords: ['multi select', 'filter', 'checklist', 'facet', 'filter pills', 'multiselect'],
      a11y: {
        role: 'button (popover trigger) + listbox (aria-multiselectable) of options',
        name: 'required by type: `label` names the list; each pill’s × reads "Remove <option>"',
        keys: [
          'Enter / Space on the trigger: open',
          'arrows, Home / End, type-ahead: move (one Tab stop)',
          'Enter / Space: toggle the option',
          'Escape: close',
        ],
        focus: 'popover takes focus and returns it to the trigger',
      },
      do: [
        'Keep the selection in the parent (`selected`, `onToggle`, `onClear`)',
        'Give options a `color` when the same colour means the same thing elsewhere (calendar, board)',
      ],
      dont: ['Use as a form field that must be submitted: use form.fieldset with checkboxes'],
      example: 'atoms-inputs-multiselectfilter--selected-interactive',
      replaces: ['ad-hoc checkbox popovers in toolbars'],
    },
  ),
  component(
    'form.segmented-control',
    '$lib/components/ui/SegmentedControl.svelte',
    { size: ['sm', 'md'] },
    ['default', 'active', 'hover', 'focus-visible', 'disabled'],
    ['color.action.*', 'color.border.*', 'radius.pill', 'motion.interaction.*'],
    { variantTypes: { size: { typeName: 'SegmentedSize' } } },
    {
      summary:
        'A pill group of two to five mutually exclusive options that apply at once (a view mode, a date range). The active option is tinted, never fully filled.',
      keywords: [
        'segmented control',
        'toggle group',
        'button group',
        'view switcher',
        'range picker',
      ],
      a11y: {
        role: 'group of buttons with aria-pressed',
        name: 'required by type: `aria-label` for the group; with `iconOnly` each item’s `label` names its button',
        keys: ['Tab: move between options', 'Enter / Space: choose'],
        focus: 'native buttons',
      },
      do: [
        'Use for switching how the same content is shown (list / board, day / week)',
        'Explain a disabled option with its `title`',
      ],
      dont: [
        'Use for navigation between pages or panels: use navigation.tabs',
        'Use for more than about five options: use primitive.select',
      ],
      example: 'atoms-inputs-segmentedcontrol--default',
      replaces: ['hand-made button groups'],
    },
  ),
  component(
    'primitive.chip',
    '$lib/components/ui/Chip.svelte',
    { status: ['success', 'warning', 'danger', 'info'] },
    ['default', 'removable', 'focus-visible'],
    ['color.status.*', 'color.border.*', 'radius.pill', 'type.caption'],
    { variantTypes: { status: { typeName: 'ChipStatus' } } },
    {
      summary:
        'A pill for an applied value (a filter, a chosen item) with an optional status dot, count and remove ×. For a static status label use primitive.badge.',
      keywords: ['chip', 'pill', 'token', 'removable tag', 'applied filter'],
      a11y: {
        role: 'none (text); the × is a button',
        name: 'its text; the × reads "Remove <chip text>" (aria-labelledby)',
        keys: ['Enter / Space on ×: remove'],
        focus: 'only the × is focusable',
      },
      do: ['Pass `onRemove` when the user can take the value back'],
      dont: [
        'Use the status dot as the only way to tell states apart',
        'Use for tags on records: use the tags components (TagChip)',
      ],
      example: 'atoms-display-chip--removable',
      replaces: ['hand-made pills with a close button'],
    },
  ),
  component(
    'primitive.avatar',
    '$lib/components/ui/Avatar.svelte',
    { size: ['xs', 'sm', 'md', 'lg', 'touch'] },
    ['image', 'initials'],
    ['color.surface.*', 'color.text.*', 'radius.pill', 'type.label'],
    { variantTypes: { size: { typeName: 'AvatarSize' } } },
    {
      summary:
        'A round picture of a person or organisation; when there is no image or it fails to load, shows the initials of the first two words of `name`.',
      keywords: ['avatar', 'profile picture', 'user photo', 'initials'],
      a11y: {
        role: 'img',
        name: 'required by type: `name` → aria-label (and the image alt)',
      },
      do: ['Match `size` to the row it sits in (control heights)'],
      dont: [
        'Repeat the name as visible text inside a control already named by it: hide one of them',
      ],
      example: 'atoms-display-avatar--initials',
      replaces: ['raw <img> avatars without a fallback'],
    },
  ),
  component(
    'feedback.progress-bar',
    '$lib/components/ui/ProgressBar.svelte',
    { size: ['xs', 'sm', 'md'] },
    ['determinate', 'indeterminate', 'complete'],
    ['color.action.*', 'color.surface.*', 'radius.pill', 'motion.loading.*'],
    { variantTypes: { size: { typeName: 'ProgressBarSize' } } },
    {
      summary:
        'A progress bar with optional label and detail text. `value={null}` is indeterminate (a sweeping bar); values above `max` or below 0 are clamped.',
      keywords: ['progress', 'progress bar', 'loading bar', 'upload progress', 'percent'],
      a11y: {
        role: 'progressbar (aria-valuemin / max / now)',
        name: "required by type (ProgressBarName): `label` (text → aria-label; a snippet is linked by aria-labelledby) or `ariaLabel` for a bar with no visible label; a blank name (`''`) is a console error in dev",
        focus: 'not focusable',
      },
      do: [
        'Use `null` while the total is unknown instead of a fake value',
        'Put counts or an ETA in `detail`',
      ],
      dont: ['Use for a short wait with no measurable progress: use feedback.spinner'],
      example: 'atoms-feedback-progressbar--default',
      replaces: ['hand-made width-percentage bars'],
    },
  ),
  component(
    'navigation.side-nav',
    '$lib/components/ui/SideNav.svelte',
    {},
    ['default', 'active', 'hover', 'focus-visible', 'disabled', 'collapsed'],
    ['color.navigation.*', 'space.navigation.*', 'type.label'],
    undefined,
    {
      summary:
        'Legacy side list of items or groups (links or buttons) with optional search, badges and an unsaved-changes dot; narrow below 1280 px. Module layouts use navigation.section-nav instead.',
      keywords: ['side nav', 'settings nav', 'legacy sidebar', 'item list nav'],
      a11y: {
        role: 'complementary (<aside>) with links or buttons; the active item has aria-current="page"',
        name: '`ariaLabel` — optional by type; pass it',
        keys: ['Tab: move between items', 'Enter: open (Space too for button items)'],
        focus: 'native',
      },
      do: ['Pass `ariaLabel`', 'Keep using it only where it is today (settings-style panels)'],
      dont: ['Use for a module’s page list: use navigation.section-nav'],
      example: 'atoms-layout-sidenav--grouped',
    },
  ),
  component(
    'primitive.math-formula',
    '$lib/components/ui/MathFormula.svelte',
    { displayMode: ['false', 'true'] },
    ['loading', 'rendered', 'fallback'],
    ['color.text.*', 'type.body'],
    { variantProperties: { displayMode: { propertyName: 'displayMode' } } },
    {
      summary:
        'Renders a LaTeX formula with KaTeX (loaded on demand) and shrinks a wide formula to fit its box. Invalid TeX falls back to the raw source text.',
      keywords: ['math', 'formula', 'latex', 'katex', 'equation'],
      a11y: {
        role: 'none: KaTeX renders HTML only (no MathML), so a screen reader gets loose glyphs',
        name: 'none reliable: the caller must give a text version of the formula',
      },
      do: [
        'Use `displayMode` for a formula on its own line',
        'Put a text version of the formula next to it (a sentence or a visually hidden span)',
      ],
      dont: ['Use for plain numbers or money: render formatted text'],
      example: 'atoms-display-mathformula--inline',
    },
  ),
  component(
    'feedback.data-source',
    '$lib/components/ui/DataSource.svelte',
    { compact: ['false', 'true'] },
    ['granted', 'denied'],
    ['color.text.*', 'type.caption'],
    { variantProperties: { compact: { propertyName: 'compact' } } },
    {
      summary:
        'Wraps one load slot: renders its children with the data, or a "you can’t view <dataset>" state when the server returned the denied marker for the viewer’s role.',
      keywords: ['permission', 'denied', 'forbidden', 'dataset', 'role access', 'load slot'],
      a11y: {
        role: 'none; the denied state is feedback.async-boundary’s forbidden state (or one caption line when compact)',
        name: 'the denied title names the dataset',
      },
      do: [
        'Wrap every dataset a role may be denied (`datasetCtx` in the load)',
        'Use `compact` inside a layout slot such as a banner',
      ],
      dont: ['Show a generic error or an empty list for a permission denial'],
      example: 'atoms-feedback-datasource--denied',
      replaces: ['per-page "no access" messages'],
    },
  ),
  component(
    'overlay.legacy-draggable-dialog',
    '$lib/components/ui/DraggableDialog.svelte',
    {},
    ['open', 'dragging', 'fullscreen'],
    ['color.surface.*', 'radius.overlay', 'shadow.overlay', 'layer.window'],
    undefined,
    {
      summary:
        'Deprecated: the first floating agent window (move by title bar, fullscreen toggle). New code uses overlay.draggable-window, which adds keyboard move and resize and a phone presentation.',
      keywords: ['deprecated', 'legacy draggable dialog', 'agent window'],
      a11y: {
        role: 'dialog (non-modal, Zag); the title bar is a toolbar',
        name: 'required by type: `title`',
        keys: ['Escape: close'],
        focus: 'no keyboard move or resize',
      },
      do: ['Migrate the remaining callers to overlay.draggable-window'],
      dont: ['Use in new code: use overlay.draggable-window'],
      example: 'atoms-overlays-draggabledialog--open',
    },
  ),
  component(
    'overlay.legacy-modal',
    '$lib/components/ui/Modal.svelte',
    {},
    ['closed', 'open', 'dirty'],
    ['color.surface.*', 'radius.overlay', 'shadow.overlay', 'layer.dialog'],
    undefined,
    {
      summary:
        'Deprecated compatibility wrapper over overlay.dialog with the old prop names (`header` snippet, `size`). New code uses overlay.dialog, overlay.confirm-dialog or overlay.sheet.',
      keywords: ['deprecated', 'legacy modal'],
      a11y: {
        role: 'dialog (aria-modal), from overlay.dialog',
        name: 'required by type: `title`, or the `header` snippet via aria-labelledby',
        keys: ['Escape: close when dismissible', 'Tab: stays inside'],
        focus: 'as overlay.dialog: moves in on open, returns to the opener on close',
      },
      do: ['Migrate callers to overlay.dialog when you touch them'],
      dont: ['Use in new code: use overlay.dialog'],
      example: 'atoms-overlays-modal--open',
    },
  ),
  component(
    'layout.layer',
    '$lib/components/ui/foundations/Layer.svelte',
    {},
    ['inline', 'portalled'],
    [
      'layer.sticky',
      'layer.navigation',
      'layer.popover',
      'layer.dialog',
      'layer.toast',
      'layer.command',
    ],
    undefined,
    {
      summary:
        'Puts its content on one named stacking tier (base, sticky, navigation, dropdown, popover, modal, toast, command, debug) instead of a hand-picked z-index; `portal` also moves it to the body.',
      keywords: ['layer', 'z-index', 'stacking', 'tier', 'overlay order'],
      a11y: {
        role: 'none, or the `role` you pass',
        name: 'none of its own',
      },
      do: ['Use the tier that matches what the content is (a toast is `toast`)'],
      dont: [
        'Write z-index numbers in components (lint: raw-layer)',
        'Wrap overlay.dialog, overlay.popover and friends: they already sit on their tier',
      ],
      example: 'atoms-layout-layer--tiers',
      replaces: ['raw z-index values'],
    },
  ),
  component(
    'layout.portal',
    '$lib/components/ui/foundations/Portal.svelte',
    {},
    ['portalled', 'inline'],
    ['layer.popover'],
    undefined,
    {
      summary:
        'Moves its children to the document body (or another target) so a parent’s overflow or transform cannot clip them. Usually you want layout.layer with `portal`, which also sets the tier.',
      keywords: ['portal', 'teleport', 'move to body', 'escape overflow'],
      a11y: {
        role: 'none (display: contents)',
        name: 'none of its own',
        focus: 'moving content away from its trigger breaks Tab order: manage focus yourself',
      },
      do: ['Prefer layout.layer with `portal` so the tier is set too'],
      dont: ['Portal a popup that already uses the top layer (form.combobox, overlay.dialog)'],
      example: 'atoms-layout-portal--to-body',
    },
  ),
  component(
    'form.error-summary',
    '$lib/components/ui/foundations/ErrorSummary.svelte',
    {},
    ['hidden', 'shown'],
    ['color.status.*', 'radius.surface', 'space.form.*', 'type.label'],
    undefined,
    {
      summary:
        'A box at the top of a form that lists every field error as a link; following a link focuses the field. Renders nothing when there are no errors.',
      keywords: ['error summary', 'form errors', 'validation', 'submit errors'],
      a11y: {
        role: 'alert (section), named by its heading',
        name: 'required by type: `title`',
        keys: ['Enter on a link: focus that field'],
        focus: 'links move focus to the field with the matching `id`',
      },
      do: [
        'Show it after a failed submit, with ids matching the fields',
        'Keep each field’s own error next to it too (form.field `error`)',
      ],
      dont: ['Put the only copy of an error in a toast'],
      example: 'atoms-forms-errorsummary--two-errors',
    },
  ),
  component(
    'data.table',
    '$lib/components/data-table/DataTable.svelte',
    {
      density: ['compact', 'normal', 'comfortable'],
      interactionMode: ['table', 'grid'],
    },
    ['loading', 'empty', 'error', 'populated', 'selected', 'editing', 'grouped'],
    ['color.surface.*', 'color.border.*', 'color.text.*', 'space.control.*', 'type.body'],
    {
      variantTypes: { density: { typeName: 'Density' } },
      variantProperties: { interactionMode: { propertyName: 'interactionMode' } },
    },
    {
      summary:
        'The shared data table: sort, filter, search, group, column show/hide/reorder/resize, selection with bulk actions, inline edit, export, virtualised rows and server mode, all from one typed `columns` array.',
      keywords: ['table', 'data table', 'grid', 'list records', 'spreadsheet', 'datagrid'],
      a11y: {
        role: 'grid (interactionMode="grid", the default) or a native table ("table")',
        name: 'required by type: `ariaLabel` ("Customers", "API keys")',
        keys: [
          'arrows, Home / End, Ctrl+Home / End: move the cell cursor (header is row 0)',
          'Enter: sort a header, activate a cell’s single control, or enter a cell with several',
          'F2: edit an editable cell',
          'Space: select the row when `selectable`',
          'Escape: leave the cell',
        ],
        focus:
          'one Tab stop; controls inside cells leave the Tab order and are reached with the cell cursor',
      },
      do: [
        'Pass `tableId` so the org’s table settings (labels, ID prefix, visibility) apply',
        'Show the human code in `idColumn`, never the UUID',
        'Pass `server` (server mode) for lists that can grow past a few thousand rows',
      ],
      dont: [
        'Hand-write <table> for record lists',
        'Put text inputs in every row for data entry: the grid takes their Tab stops',
      ],
      example: 'components-data-datatable--basic',
      replaces: ['raw <table>', 'page-specific list tables'],
    },
  ),
  component(
    'data.board-view',
    '$lib/components/data-view/BoardView.svelte',
    {},
    ['empty', 'populated', 'dragging', 'picked-up', 'move-refused'],
    ['color.surface.*', 'color.border.*', 'radius.surface', 'space.section.*'],
    undefined,
    {
      summary:
        'A kanban board: one column per group, cards drawn by your `card` snippet, rows without a group in an "unset" column. With `onmove`, cards move by a "Move to…" menu, by keyboard and by drag, all through the same write.',
      keywords: ['board', 'kanban', 'columns', 'cards', 'drag and drop', 'pipeline'],
      a11y: {
        role: 'a labelled section per column; cards are buttons when `onopen` is set',
        name: 'each column is named by its label; `rowLabel` names a card in announcements',
        keys: [
          'Space (Enter when the card opens nothing): pick up',
          'ArrowLeft / ArrowRight: choose the column',
          'Space / Enter: drop',
          'Escape: cancel',
        ],
        focus: 'the moved card keeps focus in its new column; each step is announced',
      },
      do: [
        'Return `false` from `onmove` when the write is refused, so the card goes back and it is announced',
        'Use `fit` and `unclassified={false}` when the board is not a full page',
      ],
      dont: ['Rely on drag alone: the menu and keys are the baseline'],
      example: 'components-data-boardview--movable',
      replaces: ['page-specific kanban boards'],
    },
  ),
  component(
    'data.chart',
    '$lib/components/charts/Chart.svelte',
    {},
    ['loading', 'empty', 'rendered'],
    ['color.status.*', 'color.text.*', 'type.caption', 'motion.entrance.*'],
    undefined,
    {
      summary:
        'An ECharts chart (loaded on demand) with theme colours and reduced motion applied, and series buttons that mirror the legend for keyboard users. A data table disclosure is built only for pie, sankey, scatter, and line/bar on one category axis.',
      keywords: ['chart', 'graph', 'plot', 'echarts', 'bar chart', 'line chart', 'pie chart'],
      a11y: {
        role: 'img for the canvas, a group of series toggle buttons, and a <details> "View chart data as table" only for the supported shapes',
        name: 'required by type: `ariaLabel` (what the chart shows)',
        keys: [
          'Tab to the series buttons, Enter / Space: show or hide a series',
          'Enter on "View chart data as table": open the table',
        ],
        focus:
          'series buttons appear on keyboard focus; an overflowing table is a focusable region',
      },
      do: [
        'Say what the chart shows in `ariaLabel` ("Sales per week, last 8 weeks")',
        'Set `tableCategoryLabel` so the data table’s first column has a header',
        'For other shapes (radar, gauge, treemap, dataset/encode) give your own text or table alternative',
      ],
      dont: [
        'Hard-code colours in `options`: the theme supplies them',
        'Use for a tiny inline trend: use the Sparkline component',
      ],
      example: 'components-charts-chart--bar',
      replaces: ['direct echarts.init calls'],
    },
  ),
  component(
    'ai.prompt-input',
    '$lib/components/ai/AiPromptInput.svelte',
    { status: ['idle', 'thinking', 'streaming', 'done', 'error'] },
    ['empty', 'typed', 'sending', 'disabled', 'error', 'over-limit'],
    ['color.field.*', 'radius.surface', 'space.control.*'],
    {
      variantTypes: {
        status: { typeName: 'AIState', sourcePath: '$lib/components/ai/ai-state.ts' },
      },
    },
    {
      summary:
        'The chat composer: grows with the draft, Enter sends, the send button turns into Stop while a reply runs, optional attachments and a counter near `maxLength`.',
      keywords: ['prompt', 'chat input', 'composer', 'message box', 'ai input', 'send message'],
      a11y: {
        role: 'textbox (multiline) + buttons for attach, remove attachment and send / stop',
        name: '`aria-label`, else the placeholder; the send button is "Send message" or `submitLabel`',
        keys: [
          'Enter: send',
          'Shift+Enter: new line',
          '`onkeydown` runs first and may claim a key',
        ],
        focus:
          'native: Enter sends without leaving the textarea; clicking send leaves focus on the button',
      },
      do: ['Pass `status` from the chat so Stop appears while a reply streams'],
      dont: ['Build a separate textarea + button for chat'],
      example: 'components-ai-aipromptinput--typed',
    },
  ),
  component(
    'ai.conversation',
    '$lib/components/ai/AiConversation.svelte',
    {},
    ['pinned', 'scrolled-up', 'empty'],
    ['color.surface.*', 'space.section.*'],
    undefined,
    {
      summary:
        'The scroll container for a chat thread: follows new content only while the reader is at the bottom; scrolled up, it shows a pill to jump back down.',
      keywords: ['conversation', 'chat thread', 'message list', 'auto scroll', 'transcript'],
      a11y: {
        role: 'none (scroll container); the jump pill is a button',
        name: 'none of its own: name the surrounding region',
        focus: 'never moves focus; the reader’s scroll position is never stolen',
      },
      do: ['Pass a `contentKey` that changes when content grows (message count, streamed length)'],
      dont: ['Scroll to the bottom yourself on every token'],
      example: 'components-ai-aiconversation--short-3-turns',
    },
  ),
  component(
    'ai.message',
    '$lib/components/ai/AiMessage.svelte',
    { from: ['assistant', 'user'] },
    ['default', 'hover', 'focus-within'],
    ['color.surface.*', 'color.text.*', 'type.caption'],
    { variantProperties: { from: { propertyName: 'from' } } },
    {
      summary:
        'One chat message row anchored to its author’s side, with a timestamp and an action row that appears on hover or focus.',
      keywords: ['message', 'chat bubble', 'chat message', 'reply'],
      a11y: {
        role: 'none (layout row); actions are buttons',
        name: 'its content',
        focus: 'the action row also appears when focus is inside the message',
      },
      do: ['Pass a preformatted `timestamp`'],
      dont: ['Hide the only copy of an action behind hover'],
      example: 'components-ai-aimessage--thread-both-sides',
    },
  ),
  component(
    'ai.reasoning',
    '$lib/components/ai/AiReasoning.svelte',
    { compact: ['false', 'true'] },
    ['active', 'collapsed', 'expanded'],
    ['color.text.*', 'type.caption', 'motion.loading.*'],
    { variantProperties: { compact: { propertyName: 'compact' } } },
    {
      summary:
        'The model’s reasoning trace as a disclosure: "Thinking…" with a shimmer while active, then "Thought for N s", collapsing after a short beat.',
      keywords: ['reasoning', 'thinking', 'chain of thought', 'trace'],
      a11y: {
        role: 'button (disclosure, aria-expanded) + the trace text',
        name: 'the summary line ("Thought for 4 s")',
        keys: ['Enter / Space: open or close'],
        focus: 'native button; the shimmer stops under reduced motion',
      },
      do: ['Pass `active` while the trace streams'],
      dont: ['Show raw reasoning by default in compact panels'],
      example: 'components-ai-aireasoning--complete-collapsed-with-duration',
    },
  ),
  component(
    'ai.tool-call',
    '$lib/components/ai/AiToolCall.svelte',
    { status: ['idle', 'pending', 'running', 'success', 'error'] },
    ['collapsed', 'expanded'],
    ['color.status.*', 'color.text.*', 'type.caption'],
    {
      variantTypes: {
        status: { typeName: 'AIToolStatus', sourcePath: '$lib/components/ai/ai-state.ts' },
      },
    },
    {
      summary:
        'One tool use (or a group of them) as a disclosure row: a status ring, the tool name, and its arguments and result when opened.',
      keywords: ['tool call', 'tool use', 'function call', 'agent step'],
      a11y: {
        role: 'button (disclosure, aria-expanded when there is detail)',
        name: '"<name> — <status>" (queued, running, done, failed)',
        keys: ['Enter / Space: open or close'],
        focus: 'native button',
      },
      do: ['Use `mono` for a real tool id and plain text for a group label'],
      dont: ['Use for steps that are not tool calls: use ai.steps for the folded line'],
      example: 'components-ai-aitoolcall--success-expanded',
    },
  ),
  component(
    'ai.tool-status-ring',
    '$lib/components/ai/AiToolStatusRing.svelte',
    { status: ['idle', 'pending', 'running', 'success', 'error'] },
    ['default'],
    ['color.status.*', 'motion.loading.*'],
    {
      variantTypes: {
        status: { typeName: 'AIToolStatus', sourcePath: '$lib/components/ai/ai-state.ts' },
      },
    },
    {
      summary:
        'One ring that shows a tool’s lifecycle: breathes while queued, spins while running, draws a check when done or a cross when it failed.',
      keywords: ['status ring', 'tool status', 'spinner', 'progress ring'],
      a11y: {
        role: 'none (aria-hidden)',
        name: 'none: the row that holds it must say the status in text',
      },
      do: ['Use inside a control that already names the status (ai.tool-call does)'],
      dont: ['Use on its own as the only status signal'],
      example: 'components-ai-aitoolstatusring--all-statuses',
    },
  ),
  component(
    'ai.steps',
    '$lib/components/ai/AiSteps.svelte',
    {},
    ['running', 'done', 'collapsed', 'expanded'],
    ['color.text.*', 'type.caption', 'motion.loading.*'],
    undefined,
    {
      summary:
        'Everything the assistant did before answering — reasoning and tool calls — folded into one line ("Working for 3 s" → "Worked for 15 s") that opens into the step rows.',
      keywords: ['steps', 'agent steps', 'working for', 'tool steps', 'activity'],
      a11y: {
        role: 'button (disclosure, aria-expanded) + your step rows',
        name: 'the summary line',
        keys: ['Enter / Space: open or close'],
        focus: 'native button; opens by itself while the turn runs',
      },
      do: ['Pass a stable `turnKey` so the live and saved renders share the timer'],
      dont: ['List every tool call loose in the thread'],
      example: 'components-ai-aisteps--three-steps-done',
    },
  ),
  component(
    'ai.sources',
    '$lib/components/ai/AiSources.svelte',
    {},
    ['collapsed', 'expanded', 'empty'],
    ['color.text.*', 'type.caption'],
    undefined,
    {
      summary:
        'The pages behind an answer: a quiet stack of site marks that opens into the list of links. Uses a neutral globe, never fetched favicons (that would leak the viewer’s address).',
      keywords: ['sources', 'citations', 'references', 'links'],
      a11y: {
        role: 'button (disclosure, aria-expanded) + a list of links',
        name: 'the "N sources" label',
        keys: ['Enter / Space: open or close'],
        focus: 'native',
      },
      do: ['Build the list with `turnSources`'],
      dont: ['Load favicons from the cited hosts'],
      example: 'components-ai-aisources--three-sources',
    },
  ),
  component(
    'ai.orb',
    '$lib/components/ai/AiOrb.svelte',
    {},
    ['animated', 'still', 'fallback'],
    ['color.action.*'],
    undefined,
    {
      summary:
        'A WebGL2 marbled sphere, the assistant’s body. At most 60 fps, stops off-screen and under reduced motion, falls back to a painted sphere without WebGL.',
      keywords: ['orb', 'assistant avatar', 'webgl', 'blob'],
      a11y: {
        role: 'none (aria-hidden, decorative)',
        name: 'none: name the control that contains it',
      },
      do: ['Use ai.orb-face when it should show the assistant’s status'],
      dont: ['Render many at once in a list: each takes a WebGL context'],
      example: 'components-ai-aiorb--default-128-px',
    },
  ),
  component(
    'ai.orb-face',
    '$lib/components/ai/AiOrbFace.svelte',
    { status: ['idle', 'listening', 'thinking', 'streaming', 'done', 'error'] },
    ['idle', 'listening', 'thinking', 'streaming', 'done', 'error'],
    ['color.action.*', 'motion.status.*'],
    {
      variantTypes: {
        status: { typeName: 'FaceState', sourcePath: '$lib/components/ai/orb-face.ts' },
      },
    },
    {
      summary:
        'The assistant as a character: an orb with two eyes whose expression shows its status (squints while thinking, wide eyes while listening, a hop when done, spiral eyes on error).',
      keywords: ['orb face', 'assistant face', 'mascot', 'assistant status'],
      a11y: {
        role: 'img when `aria-label` is set; otherwise hidden (decorative)',
        name: '`aria-label` — optional; set it when the face is the only status signal',
      },
      do: ['Use `gaze={false}` in dense UI', 'Map chat state with `chatFaceState`'],
      dont: ['Use `size`: the prop is `diameter`'],
      example: 'components-ai-aiorbface--all-states',
    },
  ),
  component(
    'ai.approval',
    '$lib/components/ai/AiApproval.svelte',
    {},
    ['pending', 'resolved', 'read-only'],
    ['color.action.*', 'color.status.*', 'radius.surface'],
    undefined,
    {
      summary:
        'The card an agent shows before it acts: a question and option buttons; the chosen option fills the card and the others collapse. Without `onDecide` it is read-only.',
      keywords: ['approval', 'confirm action', 'human in the loop', 'agent choice', 'decision'],
      a11y: {
        role: 'buttons for the options; the decision is a status region',
        name: 'each option’s label',
        keys: ['Enter / Space: choose'],
        focus: 'native buttons; the result is announced politely',
      },
      do: [
        'Mark destructive options with `destructive`',
        'Pass `resolvedId` when replaying a transcript',
      ],
      dont: ['Ask the same question again in the bubble and the card'],
      example: 'components-ai-aiapproval--pending',
    },
  ),
  // ── Outside the barrels, imported by pages (S6): each has a story and a docs page. ──
  component(
    'data.sparkline',
    '$lib/components/Sparkline.svelte',
    {},
    ['empty', 'drawn'],
    ['color.text.*'],
    undefined,
    {
      summary:
        'A small line-and-area trend drawn as one SVG at a fixed `width` × `height`, in the current text colour. For a full-width card trend use data.sparkline-smooth; for bar or stepped styles use data.sparkline-echarts.',
      keywords: ['sparkline', 'trend', 'mini chart', 'line', 'spend trend'],
      a11y: {
        role: 'img (svg)',
        name: 'required by type: `ariaLabel` (what the trend shows), or `decorative` when the figure beside it already says it (then aria-hidden)',
        focus: 'not focusable',
      },
      do: [
        'Set the colour with a text-colour class on a wrapper (`stroke` and `fill` default to currentColor)',
        'Pass `decorative` when a number next to it states the same trend',
      ],
      dont: [
        'Draw fewer than two values: nothing is drawn',
        'Use it as the only place a value is shown without `ariaLabel`',
      ],
      example: 'components-charts-linesparkline--default',
    },
  ),
  component(
    'data.sparkline-smooth',
    '$lib/components/charts/Sparkline.svelte',
    {},
    ['empty', 'drawn', 'glow'],
    ['color.accent', 'color.text.*'],
    undefined,
    {
      summary:
        'A smooth (Catmull-Rom) SVG trend with a gradient fill that fills its container width at 20px high. Used by the sandbox KPI block; for a fixed-size line use data.sparkline.',
      keywords: ['sparkline', 'trend', 'smooth', 'kpi trend', 'bins'],
      a11y: {
        role: 'img (wrapper div)',
        name: 'required by type: `ariaLabel`, or `decorative` (then aria-hidden)',
        focus: 'not focusable',
      },
      do: [
        'Give the container its width; the sparkline stretches to it',
        'Pass `color` as a token: `var(--color-success-fg)`',
      ],
      dont: ['Pass a raw hex colour', 'Use `glow` for anything but an emphasised KPI'],
      example: 'components-charts-sparkline--default',
    },
  ),
  component(
    'data.sparkline-echarts',
    '$lib/components/charts/EChartsSparkline.svelte',
    {},
    ['empty', 'area', 'line', 'bar', 'stepped', 'glow'],
    ['color.accent', 'color.text.*'],
    undefined,
    {
      summary:
        'A 20px-high ECharts trend whose style (area, line, bar, stepped) follows `chartStyle`, the user preference set in Settings. Used by agent rows and the agent dashboard.',
      keywords: ['sparkline', 'echarts', 'bar sparkline', 'activity', 'agent activity'],
      a11y: {
        role: 'img (wrapper div; the canvas inside is not read)',
        name: 'required by type: `ariaLabel`, or `decorative` (then aria-hidden)',
        focus: 'not focusable',
      },
      do: ["Pass the user's sparkline style when the surface honours the preference"],
      dont: [
        'Pass `color` as a CSS `var()` string: the canvas needs a resolved colour (`cssVar()` / `chartColors()`)',
      ],
      example: 'components-charts-echartssparkline--area',
    },
  ),
  component(
    'data.tag-chip',
    '$lib/components/tags/TagChip.svelte',
    {},
    ['default', 'small', 'dashed', 'removable', 'with-origin'],
    ['color.link', 'radius.pill', 'type.caption'],
    undefined,
    {
      summary:
        "One tag pill: the name in the tag's own colour, an optional origin label (own, contact, service, ingredient), and a × when `onremove` is passed. For picking tags use form.tags-field.",
      keywords: ['tag', 'chip', 'label', 'pill', 'tag chip'],
      a11y: {
        role: 'text; the × is a button',
        name: 'the × is named "Remove" plus the tag name (aria-labelledby over its own label and the name)',
        keys: ['Enter / Space on the ×: remove'],
        focus: 'the × is a native button',
      },
      do: [
        "Pass the tag's stored `color`; without one the chip uses the accent",
        'Use `dashed` for tags the system derived, not the user',
      ],
      dont: ['Hand-roll a tag pill with local colours', 'Use it for status: use primitive.badge'],
      example: 'components-tags-tagchip--removable',
      replaces: ['hand-made tag pills (TagsField, CRM contact page, EventHoverCard, POS catalog)'],
    },
  ),
  component(
    'form.tags-field',
    '$lib/components/tags/TagsField.svelte',
    {},
    ['empty', 'selected', 'pending', 'disabled', 'table-mode'],
    ['color.surface.*', 'color.border.*', 'space.control.*', 'radius.pill'],
    undefined,
    {
      summary:
        'Notion-style multi-select over one scope\'s tags: selected tags as removable chips and a "+" pill that opens the tag list (search, toggle, create, rename, recolour, delete). It only manages the id list; the caller saves.',
      keywords: ['tags', 'tag picker', 'multi-select', 'labels', 'add tag'],
      a11y: {
        role: 'a group of data.tag-chip chips plus an overlay.popover trigger',
        name: 'the popover is named "Add tag"; with tags selected the "+" trigger shows only an icon',
        keys: ['Enter / Space: open the list', 'Escape: close it (overlay.popover)'],
        focus: 'returns to the "+" trigger when the list closes',
      },
      do: [
        'Return the save promise from `onchange` so the field shows pending and rolls back on a 4xx',
        'Pass `onregistrychange` so sibling rows see a created or renamed tag',
      ],
      dont: [
        'Mix scopes: `allTags` must be the list for `scope`',
        'Save inside the field and again in the caller',
      ],
      example: 'components-tags-tagsfield--selected',
    },
  ),
  component(
    'form.tag-filter',
    '$lib/components/tags/TagFilter.svelte',
    {},
    ['all', 'active'],
    ['color.accent', 'color.surface.*', 'radius.pill'],
    undefined,
    {
      summary:
        'A toolbar tag filter for calendars: a trigger with the selected count and the same tag list as form.tags-field, with an "All" row on top. An empty selection means no filtering. Tables filter tags with the DataTable column filter instead.',
      keywords: ['tag filter', 'filter by tag', 'calendar filter', 'tags'],
      a11y: {
        role: 'overlay.popover trigger with a listbox of tag options',
        name: 'the popover is named by the trigger text (`label`, default "Tags")',
        keys: ['Enter / Space: open', 'Escape: close'],
        focus: 'returns to the trigger on close',
      },
      do: ['Reload the page data in `ontagschange` after a tag is created, renamed or deleted'],
      dont: ['Use it in a DataTable toolbar: the column filter already filters tags'],
      example: 'components-tags-tagfilter--active-2-selected',
    },
  ),
  component(
    'primitive.entity-chip',
    '$lib/components/ui/EntityChip.svelte',
    { size: ['sm', 'md'] },
    ['text', 'link', 'with-image'],
    ['color.text.*', 'radius.control', 'type.caption'],
    { variantProperties: { size: { propertyName: 'size' } } },
    {
      summary:
        "An org, area, agent, skill, tool or user shown inline in a sentence: a kind icon (or the ref's image) and its label, tinted with the ref's colour. It is a link when the ref has an `href`.",
      keywords: ['entity', 'chip', 'mention', 'reference', 'agent chip', 'user chip'],
      a11y: {
        role: 'link when the ref has an href and `link` is true, otherwise text',
        name: "the ref's label; the icon and image are hidden",
        focus: 'native link',
      },
      do: ['Build the ref with the helpers in `$lib/types/entities` (orgRef, areaRef, agentRef…)'],
      dont: ['Pass `link={false}` inside another link or button'],
      example: 'atoms-display-entitychip--inline-in-a-sentence',
    },
  ),
  component(
    'ai.thinking-shader',
    '$lib/components/assistant/ThinkingShader.svelte',
    {},
    ['animated', 'still (reduced motion)', 'fallback spinner'],
    ['color.accent'],
    undefined,
    {
      summary:
        'The assistant\'s "thinking" mark: a small WebGL shader in the accent colour, in the material the user picked in Appearance (or `style`). It holds still under reduced motion and falls back to a spinner without WebGL.',
      keywords: ['thinking', 'loading', 'assistant', 'shader', 'working indicator'],
      a11y: {
        role: 'none (canvas is aria-hidden)',
        name: 'none: put the status in text next to it, as the assistant does',
        focus: 'not focusable',
      },
      do: ['Pair it with a text status ("Thinking…") in a live region'],
      dont: [
        'Use it as the only sign that work is in progress',
        'Use it for non-AI loading: use feedback.spinner',
      ],
      example: 'components-ai-thinkingshader--inline-with-text',
    },
  ),
  component(
    'form.date-range-controls',
    '$lib/components/dashboard/DateRangeControls.svelte',
    {},
    ['preset', 'custom range', 'open bound', 'with time'],
    ['color.accent', 'color.surface.*', 'space.control.*'],
    undefined,
    {
      summary:
        'The dashboard date picker: inclusive from/to dates, quick-range pills, a ⋯ menu (also right-click) to show or hide ranges and pick the default, and a period picker that disables granularities too coarse for the span.',
      keywords: [
        'date range',
        'period',
        'from to',
        'dashboard dates',
        'last 30 days',
        'quick range',
      ],
      a11y: {
        role: 'two labelled date inputs, two radio groups (form.segmented-control) and a menu',
        name: 'the inputs by their visible From / To labels; the groups by aria-label (quick ranges, period); the ⋯ button by aria-label',
        keys: [
          'Arrow keys: move within a pill group',
          'Shift+F10 / ContextMenu on the quick ranges: open the range menu',
          'Escape: close the menu',
        ],
        focus: 'the range menu returns focus to ⋯ when it closes',
      },
      do: [
        'Treat `to` as inclusive (see the range rules in ui-design-governance)',
        'Pass `periods={[]}` on a dashboard that does not bucket by period',
        'Pass `storageKey` so each user keeps their pills and default',
      ],
      dont: [
        'Hand-roll from/to inputs on a dashboard',
        'Use `withTime` outside telemetry surfaces',
      ],
      example: 'components-calendar-daterangecontrols--last-30-days-preset-match',
      replaces: ['page-local from/to date inputs and range buttons'],
    },
  ),
  component(
    'form.party-picker',
    '$lib/components/crm/PartyPicker.svelte',
    {},
    ['search', 'selected', 'browse', 'create'],
    ['color.field.*', 'space.control.*'],
    undefined,
    {
      summary:
        'Find a CRM party by typing into a field or browsing the shared picker. Use form.customer-picker for checkout where document and phone requirements must be visible.',
      keywords: ['party', 'contact', 'customer', 'supplier', 'contraparte', 'CRM'],
      a11y: {
        role: 'textbox and a button that opens the named party-picker dialog',
        name: 'the supplied visible label, or the localized "Search parties…" fallback',
        keys: ['Tab to Browse parties', 'Enter or Space to open the dialog'],
      },
      do: ['Pass a visible label when the form distinguishes the party role, such as Supplier'],
      dont: ['Use it to create a stock item or pick a sellable'],
      example: 'components-forms-partypicker--search-field',
    },
  ),
  component(
    'form.stock-item-picker',
    '$lib/components/stock/StockItemPicker.svelte',
    { selectionMode: ['single', 'multiple'] },
    ['open', 'empty', 'selected', 'create'],
    ['color.surface.*', 'color.field.*', 'space.control.*'],
    undefined,
    {
      summary:
        'Browse stocked items by code, name and unit of measure with overlay.picker. Pass the allowed rows and optionally let authorized users create a missing item.',
      keywords: ['stock item', 'inventory', 'SKU', 'material', 'artículo', 'warehouse'],
      a11y: {
        role: 'dialog through overlay.picker',
        name: 'the supplied title or the localized "Add items" default',
        keys: ['Escape closes', 'see overlay.picker for row navigation and selection'],
        focus: 'the shared picker returns focus to the opener when it closes',
      },
      do: ['Supply a named opener and bind `open` to its state'],
      dont: ['Use it to choose a warehouse, unit of measure or sales procedure'],
      example: 'components-forms-stockitempicker--open',
    },
  ),
  component(
    'form.customer-picker',
    '$lib/components/pos/CustomerPicker.svelte',
    {},
    ['empty', 'empty-required', 'selected', 'missing-requirement', 'editing'],
    ['color.surface.*', 'color.status.*', 'space.form.*'],
    undefined,
    {
      summary:
        "The POS customer field: one button opens overlay.picker over the org's parties (search by name, email, document or phone; create in place), and the chosen customer shows as a summary with document, phone and missing-requirement badges.",
      keywords: ['customer', 'client', 'party', 'pos customer', 'cliente', 'dni'],
      a11y: {
        role: 'a button that opens overlay.picker (a dialog); a summary with a "Remove" button once chosen',
        name: '`label` is visible text above the control; the open button is named by its own text',
        keys: ['Enter / Space: open the picker', 'see overlay.picker for keys inside it'],
        focus: 'returns to the open button when the picker closes',
      },
      do: [
        'Bind `partyId`, `customerName`, `phone` and `docNumber` together',
        'Pass the org `requirements` so a missing document or phone shows before checkout',
      ],
      dont: ['Add a second search input next to it: search and create live inside the picker'],
      example: 'components-forms-customerpicker--selected',
    },
  ),
  component(
    'form.uom-picker',
    '$lib/components/stock/UomPicker.svelte',
    {},
    ['select', 'other (typing)', 'disabled'],
    ['color.field.*', 'space.control.*'],
    undefined,
    {
      summary:
        'A unit-of-measure field: primitive.select over the preset units plus the units the org already uses, with an "Other unit…" row that swaps in a text input for a new unit.',
      keywords: ['unit', 'uom', 'unit of measure', 'unidad', 'stock unit'],
      a11y: {
        role: 'combobox (native select), or textbox after "Other unit…"',
        name: 'required by type: `label`, visible, on both the select and the input',
        keys: ['native select keys'],
        focus: 'native',
      },
      do: ["Pass the org's units in `options` so existing spellings are reused"],
      dont: ['Use a free-text input for units: duplicates like "Unidad" / "unidad" follow'],
      example: 'components-forms-uompicker--presets-only',
    },
  ),
  component(
    'form.service-picker',
    '$lib/components/scheduling/ServicePickerField.svelte',
    {},
    ['empty', 'selected', 'inactive-selected'],
    ['color.surface.*', 'space.control.*'],
    undefined,
    {
      summary:
        'Single-select booking service (event type) field: a button showing the chosen service opens overlay.picker; inactive services are hidden from the list but still resolve when already selected.',
      keywords: ['service', 'event type', 'booking service', 'procedure', 'servicio'],
      a11y: {
        role: 'button (aria-haspopup="dialog") that opens overlay.picker; a reset icon button when a service is chosen',
        name: 'the button is named "Choose a service" when empty, or "Service" plus the chosen service',
        keys: ['Enter / Space: open the picker'],
        focus: 'returns to the button when the picker closes',
      },
      do: ['Keep a visible field caption where the rest of the form uses captions'],
      dont: ['Use a native select for services: the list is long and searchable'],
      example: 'components-forms-servicepickerfield--selected',
    },
  ),
  component(
    'form.resource-picker',
    '$lib/components/scheduling/ResourcePickerField.svelte',
    {},
    ['empty', 'selected', 'inactive-selected'],
    ['color.surface.*', 'space.control.*'],
    undefined,
    {
      summary:
        'Multi-select team field for an event type: the chosen staff as badges, each with a remove button, and an "add" button that opens overlay.picker over active staff resources.',
      keywords: ['team', 'staff', 'resources', 'assignable', 'event type team'],
      a11y: {
        role: 'badges with remove buttons, and a button (aria-haspopup="dialog") that opens overlay.picker',
        name: 'the group defaults to "Assigned team"; remove buttons include the member name',
        keys: ['Enter / Space: open the picker or remove'],
        focus: 'returns to the add button when the picker closes',
      },
      do: ['Pass `label` if the form uses a different caption for the team field'],
      dont: ['Use it for rooms or equipment: it lists staff only'],
      example: 'components-forms-resourcepickerfield--several-selected',
    },
  ),
  component(
    'form.procedure-picker',
    '$lib/components/scheduling/ProcedurePickerField.svelte',
    {},
    ['empty', 'selected'],
    ['color.surface.*', 'space.control.*'],
    undefined,
    {
      summary:
        'Single-select "linked procedure" field: a button that opens overlay.picker over the catalog\'s service products, and a reset icon button once one is chosen.',
      keywords: ['procedure', 'product', 'linked procedure', 'catalog service'],
      a11y: {
        role: 'button (aria-haspopup="dialog") that opens overlay.picker',
        name: 'the button is named by the prompt when empty, or "Linked procedure" plus the chosen product',
        keys: ['Enter / Space: open the picker'],
        focus: 'returns to the button when the picker closes',
      },
      do: ['Keep a visible field caption where the rest of the form uses captions'],
      dont: ['Use it to pick bookable services: use form.service-picker'],
      example: 'components-forms-procedurepickerfield--selected',
    },
  ),
  component(
    'ai.markdown-message',
    '$lib/components/chat/MarkdownMessage.svelte',
    {},
    ['streaming', 'settled', 'user tone', 'assistant tone', 'block-only'],
    ['color.text.*', 'color.surface.*', 'type.body'],
    undefined,
    {
      summary:
        "Renders a chat message's Markdown (GFM tables, code, task lists) sanitized and reactive while streaming. It strips UI tool-call fences, shows `ui.choice` calls as buttons, wraps tables in a scroll container, and keeps internal links inside the app.",
      keywords: ['markdown', 'message', 'chat message', 'render markdown', 'assistant reply'],
      a11y: {
        role: 'the rendered document (headings, lists, tables, links); choice buttons are buttons',
        name: 'from the content; table scroll toggles and choice buttons carry their own names',
        focus: 'native links and buttons; choice buttons are disabled without `onChoice`',
      },
      do: ['Pass `onChoice` where the surface can send the next turn'],
      dont: [
        'Render model output with {@html} yourself',
        'Use it for page copy: it is for chat turns',
      ],
      example: 'components-chat-markdownmessage--lists',
    },
  ),
  component(
    'layout.editable-grid',
    '$lib/components/dashboard/EditableGrid.svelte',
    {},
    ['view', 'editing', 'compact', 'read-only'],
    ['color.surface.*', 'color.border.*', 'space.section.*'],
    undefined,
    {
      summary:
        'A dashboard grid of cards the user can reorder, resize and hide in an edit mode, saved per user (or as the org default by admins). In controlled mode the caller owns the layout through `onchange`.',
      keywords: ['dashboard', 'grid', 'layout', 'widgets', 'reorder cards', 'resize cards'],
      a11y: {
        role: 'group; in edit mode each card has a menu button and drag / resize buttons',
        name: "each card's menu and handles are named with the card label (`getItemLabel`)",
        keys: ["Enter / Space on a card's menu: move, resize or hide it without dragging"],
        focus: 'changes are announced in a status line',
      },
      do: [
        'Pass `getItemLabel` so handles and menus name their card',
        'Set `readonly` for roles that cannot change the module',
      ],
      dont: ['Rely on drag alone: the card menu is the keyboard path'],
      example: 'components-cards-editablegrid--editing',
    },
  ),
  component(
    'data.view',
    '$lib/components/data-view/DataView.svelte',
    {},
    ['one view (no switcher)', 'several views'],
    ['color.accent'],
    undefined,
    {
      summary:
        'Headless view host for a collection page: it owns which views (table, board, calendar, gallery) are offered and which is active, and hands the page a `switcher` snippet to place in its toolbar. It renders no data itself.',
      keywords: ['view switcher', 'table board calendar', 'data view', 'views'],
      a11y: {
        role: 'the switcher is a form.segmented-control (radio group) of icon-only options',
        name: 'the switcher group by aria-label ("Switch view"); each option by its view name',
        keys: ['Arrow keys: move between views'],
        focus: 'native radio group behaviour',
      },
      do: [
        'Keep `value` in the URL or a preference so the view survives a reload',
        'Render the active view inside `children`',
      ],
      dont: ["Add a second switcher in a view's own toolbar"],
      example: 'components-data-dataview--interactive',
    },
  ),
  component(
    'feedback.collection-state',
    '$lib/components/data-view/CollectionState.svelte',
    {},
    [
      'initial-load',
      'refreshing',
      'stale',
      'partial',
      'empty',
      'no-results',
      'denied',
      'failed',
      'recovered',
    ],
    ['color.status.*', 'color.text.*', 'type.caption'],
    undefined,
    {
      summary:
        "The one presentation of a collection's state: skeleton rows in the view's shape on first load, a caption for refresh / stale / partial, and feedback.async-boundary for empty, no results, denied and failed. Placed above the renderer or in DataTable's empty / error snippets.",
      keywords: ['loading', 'empty', 'error', 'collection state', 'no results', 'stale'],
      a11y: {
        role: 'status for the caption states; feedback.async-boundary for the terminal ones',
        name: 'the message text',
        focus: 'the retry button is a native button; retry only re-reads',
      },
      do: [
        'Pass `onRetry` that re-reads, never writes',
        'Give `empty` its create action and `no-results` its clear-filters action',
      ],
      dont: ['Add an overlay spinner on top of it', 'Hand-write "no X yet" markup'],
      example: 'components-data-collectionstate--partial',
    },
  ),
  component(
    'layout.splitter',
    '$lib/components/layout/Splitter.svelte',
    {},
    ['expanded', 'mini', 'collapsed'],
    ['color.border.*', 'color.surface.*'],
    undefined,
    {
      summary:
        'A two-pane layout with a resizable left panel (Zag splitter) that snaps between expanded, a mini bar and collapsed, and remembers its size under `storageKey`. When collapsed a small tab brings it back.',
      keywords: ['splitter', 'resizable panel', 'sidebar', 'split view', 'panes'],
      a11y: {
        role: 'separator (aria-valuenow, min, max) between the panels',
        name: 'the separator is named "Resize panels"; the collapsed tab is named "Expand sidebar"',
        keys: ['Arrow keys: resize', 'Home / End: smallest / largest', 'Enter: collapse or expand'],
        focus: 'the separator is one Tab stop',
      },
      do: ['Render the panel from the `collapseLevel` it receives'],
      dont: ['Nest splitters for one page'],
      example: 'components-navigation-splitter--expanded',
    },
  ),
  component(
    'feedback.live-indicator',
    '$lib/components/LiveIndicator.svelte',
    {},
    ['default label', 'custom label and interval'],
    ['color.status.*', 'color.text.*', 'type.caption'],
    undefined,
    {
      summary:
        'A visible Live label with a pulsing dot and an interval hint. The parent owns refreshing the data.',
      keywords: ['live', 'polling', 'refresh', 'status', 'en vivo'],
      a11y: {
        role: 'static text, not a live region',
        name: 'the supplied label or the localized "Live" default',
      },
      do: ['Pass the actual polling interval in milliseconds'],
      dont: ['Assume rendering the indicator starts polling or announces an update'],
      example: 'components-shared-liveindicator--default',
    },
  ),
  component(
    'primitive.channel-brand-icon',
    '$lib/components/channels/ChannelBrandIcon.svelte',
    {},
    ['known brand', 'alias', 'initial fallback'],
    ['color.text.*', 'icon.size.*'],
    undefined,
    {
      summary:
        "Render a channel's brand mark or its initial when it has no known mark. Known aliases share their brand path.",
      keywords: ['channel', 'brand', 'icon', 'WhatsApp', 'Telegram', 'Gmail'],
      a11y: {
        role: 'named SVG graphic',
        name: 'the channel identifier',
      },
      do: [
        'Pair the graphic with readable channel text when the surrounding UI needs identification',
      ],
      dont: ['Rely on this graphic to label an icon-only action'],
      example: 'components-channels-channelbrandicon--known-brands',
    },
  ),
  component(
    'data.doc-timeline',
    '$lib/components/shared/DocTimeline.svelte',
    {},
    ['empty', 'comments', 'audit entries', 'mixed'],
    ['color.text.*', 'color.border.*', 'type.caption'],
    undefined,
    {
      summary:
        "A record's activity timeline: comments and field changes in the order `items` gives them (the loader merges them by time), with a comment box on top that calls `onComment`.",
      keywords: ['timeline', 'activity', 'comments', 'audit log', 'history'],
      a11y: {
        role: 'an ordered list of entries; a text input and a button',
        name: 'the comment input is named "Add a comment" by its associated localized label',
        keys: ['Enter in the input: post the comment'],
        focus: 'native',
      },
      do: ['Pass `items` already merged and sorted by the record loader'],
      dont: ['Build a second comment box for a record that has this one'],
      example: 'components-cards-doctimeline--mixed',
    },
  ),
] as const satisfies readonly ComponentDesignMeta[];

export const COMPONENT_DESIGN_BY_ID = new Map(
  COMPONENT_DESIGN_REGISTRY.map((entry) => [entry.codeId, entry] as const),
);
