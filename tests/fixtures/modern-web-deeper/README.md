# Hub interaction contracts

Actual shared helpers and all seven original binding sites, both composers, disclosures and native
Dialog/Sheet/assistant. Synthetic input and service responses use no credentials.
Every fetch is intercepted before mounting; browser HTTP/WebSockets outside the
owned loopback server are denied. The original fixture's inert voice alias throws
on call/microphone actions. Never mount a real service or production session.

Follow the [shared fixture preparation](../modern-web-five/README.md) to install
locked dependencies, generate SvelteKit's configuration and compile translations.
Use installed Node22 (the CI major) for the standalone runners. From Hub, set
MODERN_WEB_OUT to a fresh private directory and
run `node tests/fixtures/modern-web-deeper/build.mjs`. Set MODERN_WEB_EVIDENCE to a
fresh evidence path, MODERN_WEB_WEBKIT_EXECUTABLE to the verified installed WebKit
launcher if needed, and run `node tests/fixtures/modern-web-deeper/verify.mjs`.
Run policy tests with `node --test tests/fixtures/modern-web-deeper/qualification.test.mjs`.

Qualification requires all38 scenarios in Chromium, Firefox and WebKit (114 pairs).
MODERN_WEB_ENGINES and MODERN_WEB_FILTER are diagnostic only and exit nonzero.
Missing engines, runtime failures, missing/duplicate/unexpected pairs cannot pass.
Source head/diff/hashes and failure evidence remain in each output receipt.

CI runs this matrix after the original 87 interaction pairs in the existing
critical-browser job, sharing its three-engine installation. Both receipts and
screenshots are retained in the `interaction-contracts-browser` artifact.

Enter with `isComposing === true` or `keyCode === 229` belongs to the input. The
shared submit helpers leave it uncancelled and skip their callbacks; ChatInput also skips
suggestion selection, send and capture, and AiPromptInput skips its parent
keydown hook as well as submit/stop. Ordinary shortcuts, parent key ownership
and unattached native forms retain their existing behavior.

After checking authority suspension, the assistant yields Escape to a focused
ordinary native modal outside its root. Assistant or page focus keeps the
existing assistant Escape behavior; Mod+J is unchanged. Three-argument users of
the modal hotkey helper retain their existing behavior.

Keyboard and pointer operations are trusted browser input. CompositionEvent and
Enter229 are synthetic, not real OS IME. Mac Mod is navigator.platform emulation,
not Apple Safari hardware. Firefox uses native pointer and the narrow shared floor;
other engines also exercise emulated touch. No physical-touch/speech claim is made.

Touch-emulated transcript setup uses touch for the launcher and Steps as well as
the disclosures; Firefox uses its native pointer at narrow widths. Immediate
Space/Enter and all size, state and focus expectations are retained. A separate
deliberate mixed mouse/touch-to-Space observation has a draft meta follow-up;
consistent coarse setup does not prove that hybrid interval fixed. No inactive-CSS
wait, timeout, retry, skip or baseline change is introduced.

Popover fallback case removes the fixture root's popover attribute and makes the API throw, emulating an engine with no attribute/API behavior; native hidden-popover styling is not misclassified as the fallback.

The explicit Control helper case emulates Linux platform and user agent before
module load; explicit Meta emulates Mac platform. Other Mod input follows the
engine's actual platform/user-agent resolution (Linux WebKit can report Mac).
The compact disclosure minimums yield to the existing shared narrow/coarse floor;
fine desktop heights remain 24/24/26px for AiSources/AiToolCall/AiSteps.
Geometry uses the page's native DOMRect: those fine heights exactly and narrow/coarse
minimum44px directly, plus computed minimum44px. Protocol boxes are retained
separately because their coordinate subtraction can serialize tiny height errors. The redirect case exercises the
assistant invoker after an ordinary modal lifecycle, not a second restoration
inside the ordinary Dialog itself; that independently reproduced pre-existing
Dialog issue has an exact-site TODO and a separate draft proposal.
