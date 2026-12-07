# S7 NumberInput Storybook evidence

Storybook source commit `e01d39ae201609db8d477be150e0449ea1a17041`.
Both captures show a fixture based on the scheduling event type's before-buffer
field. Each uses the same 520 × 210 viewport, theme, text, and hover position in
headless Chromium 158. The browser measured the field at (16, 36), 240 × 44, with
the value 5 in both. This is an isolated Storybook comparison, not the live Hub.

- [Before](before.png) shows the native input and its hover stepper.
- [After](after.png) shows the bare NumberInput. The hover stepper is absent.

The separate Default story received real browser key events with document
visibility confirmed as `visible`.

- Tab focused the spinbutton named `ROUNDS` in Chromium's accessibility tree.
- Select all and type `5` set the value to 5. Arrow Up and Arrow Down produced 6
  and 5.
- Page Up and Page Down produced 15 and 5. Out-of-range values are retained
  rather than clamped.
- Home and End produced the declared bounds, 1 and 10.
- Typing `12` and moving focus away left 12 in the field with `aria-invalid=true`.
