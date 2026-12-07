# Spec 134 slice 1 Storybook evidence

Both captures are 1280 × 800. The same Spanish Storybook fixture is rendered
first with the mapping disabled and then with it enabled. The open Nov 14
fixture still has raw status `accepted` in both stories, so the second
capture demonstrates the read fallback without a database or jobs worker.

| Disabled                                | Enabled                                        |
| --------------------------------------- | ---------------------------------------------- |
| ![Calendar shows Confirmada](antes.png) | ![Same calendar shows Por cerrar](despues.png) |

The browser reported a dashed left border for the enabled appointment. With
the appointment focused, a real Enter key opened exactly `demo-open`. The
observed key event had `isTrusted: true` and `document.visibilityState:
"visible"`. Closed fixtures remain closed and use their mapped labels.

To reproduce, run `bun run build-storybook` and serve `storybook-static`
locally. Open **BookingLifecycle → Antes** and **BookingLifecycle → Después**,
then focus the Por cerrar block and press Enter. The fixture prints the ID
that its open handler receives. It contains no production data and needs no
Hub QA stack.
