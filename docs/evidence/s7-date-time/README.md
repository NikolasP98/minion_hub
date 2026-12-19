# S7 DateInput and TimeInput Storybook evidence

These captures are historical. They predate the #809 implementation in master.
The current DataTable migration uses the shared NumberInput's native engine and
keeps the original `step="any"` and decimal entry. The screenshots below do
not describe the recomposed grid or qualify any current-master caller.

The grid comparison uses the existing Editable DataTable story. The before
build is `e01d39ae201609db8d477be150e0449ea1a17041` (NumberInput slice before
changing DataTable). The after build is
`b44be2d19f0596e6d86b4574ceb06710eee7d2ab` (date and time slice).

- [Before](grid-before.png) and [after](grid-after.png) are both 840 × 520.
  Both show the same editing cell at (470, 92.5), 82 × 28, with the value 0.
  The native hover arrows disappear in the after capture.
- Chromium found the after editor in the accessibility tree as a spinbutton
  named Qty. Arrow Up increased the value and Enter committed and closed it.
- The [optional day calendar](calendar.png) opened on Enter from its Tab stop.
  Arrow Right moved from December 6 to December 7. Enter selected
  `2026-12-07` and closed the calendar.
- The native time story took focus on Tab and Arrow Up changed `09:30` to
  `10:30`.

All key events were sent to headless Chromium after confirming the document
was visible. These are fixture checks, not live Hub or account checks.
