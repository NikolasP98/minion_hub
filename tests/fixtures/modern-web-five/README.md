# Five Hub interaction regressions

Production-bundled actual WeekStrip, Dialog/Modal/Sheet, CommandPalette,
FloatingAssistant and CustomerQuickAdd with app.css, installed tokens and fonts.
This extends the preserved 2026-12-01 audit fixture. All actors/data are synthetic;
fetch responses and navigation are stubbed, and the verifier denies non-fixture
network requests. No backend, database, messages or record creation are required.

From the Hub, after installing the locked dependencies:

```sh
bunx svelte-kit sync
bun run i18n:compile
node tests/fixtures/modern-web-five/build.mjs
node tests/fixtures/modern-web-five/verify.mjs
```

Generate SvelteKit's TypeScript configuration and compile messages before building
a fresh checkout; the fixture imports the generated configuration and Paraglide
modules but its standalone builder does not generate them.

`MODERN_WEB_OUT` selects the build directory (default `/tmp/minion-modern-web-five`).
`MODERN_WEB_EVIDENCE` selects JSON/screenshots (default `/tmp/minion-modern-web-five-evidence`).
Set both to fresh directories for each candidate and keep `MODERN_WEB_OUT` identical
for build and verification. The builder clears its output directory; the verifier
overwrites matching evidence filenames. Never reuse preserved baseline or receipt paths.
`MODERN_WEB_ENGINES` defaults to `chromium,firefox,webkit`. The runner uses the installed
`@playwright/test` browser versions. `MODERN_WEB_CHROMIUM_EXECUTABLE` (and the corresponding
Firefox/WebKit variables) can select an explicitly qualified installed executable;
record that path and the actual engine version with evidence. Do not count unavailable
engines as passing. The script reports them separately and exits nonzero unless
all 87 unique required engine/scenario pairs pass with no unavailable engines or
page errors. Missing, duplicate or unexpected results cannot qualify.
`MODERN_WEB_FILTER` and subset/duplicate/unknown engine selections are diagnostic
runs: JSON reports `qualification.qualified: false` and the CLI exits nonzero,
even if all executed scenarios pass or a filter matches every scenario.
Run `node --test tests/fixtures/modern-web-five/qualification.test.mjs` for the
qualification policy regressions.

The IME cases dispatch composition events through the mounted palette, including
Safari's compositionend-before-Enter/229 ordering. They are synthetic proof, not
native OS IME proof. All ordinary Enter/Escape/Tab/arrow input is real browser keyboard
input; calendar edges use actual pointer input and Chromium/WebKit touch emulation.
Assistant cases also cover BODY shortcut opening, unavailable invokers, connection
loss, static page clicks and native invoker focus handlers that redirect to another
page control. These checks preserve the nonmodal page navigation contract.
The focused launcher is checked with axe's label/content rule and accessible
name/description assertions. Real pointer drags at 320/390px, landscape and desktop
also qualify its 44px size, bubble placement and subsequent keyboard focus return.
Synthetic call state additionally exercises transcript-button Enter/Escape,
minimization, BODY shortcuts, unavailable invokers, caller focus redirection,
outside interactions and call start/end transitions while the panel is open.
The voice module is replaced only in this fixture with inert reactive state;
microphone/media and real call controls are never invoked. Call-pill return is
also checked after each viewport's drag without changing saved launcher geometry.
`fixture-source.json` records fixture-file hashes as well as production hashes.
Dialog cancellation calls the real browser Animation.cancel(); no animationend is
manually fired. The audit's exact Chrome 155 live-motion race has separate harness
evidence; it must not be inferred from another Chromium version.

The baseline is Hub `d1c7b06565433258d06c2819a0af4392b606317e`. Its preserved built
fixture is exercised separately from the candidate, with results under the meta
workspace `.local/audits/2026-12-01-modern-web/implementation/`. Do not rebuild over
baseline evidence. JSON includes source head and source-diff status; final receipts
must identify the committed candidate and the build actually exercised.
