# Appointment drawer comparison

The same fictional Storybook appointment (two services and one product) was rendered at 390 × 844 and 1440 × 900 in headless Chromium. On the master comparison, only the Storybook fixture was copied in. The drawer, application CSS and messages were from `8064731e2da501a9c89f818ad42a80ddeb446783`.

- Option A, #796: `ce24ccdede73b622316c9eed14e0daa855cabf24`.
- Option B, #821: `34c171027ff5695701baa22b660e09a7a0fa0dfc`.
- Master: each service name measured 0 px at 390 px.
- A and B: service names measured about 218 and 231 px at 390 px. Product names, prices and inline quantity controls remained visible.
- B shows one 44 px trigger per service at phone width and uses the compact control height on a fine-pointer desktop. The 390 px menu screenshot was opened by touch, and the 1440 px menu screenshot by mouse.

The JSON files contain computed layout boxes and keyboard receipts. Key presses came through Chromium CDP, not DOM-dispatched synthetic events. The driver checked `visibilityState === 'visible'` and `document.hasFocus()` before each key. Every recorded action press was trusted, and the receipt captured the drawer's original Storybook stub request body or the open confirmation before any write was attempted. B also verifies that Tab and Shift+Tab close the portalled menu and advance focus in their respective directions, while Escape closes just the menu and returns focus to its own trigger.

To reproduce: start the repository's Storybook on loopback port 6138 from the relevant checkout, open the drawer story in the local dedicated headless Browser Harness tab, and run `PHONE_DRAWER_VARIANT=A browser-harness < proof.py` (or `B` or `master`) with that same Browser Harness connection. The script writes files to `~/.cache/claude-tmp/phone-proof-takeover/`. The PNGs are full viewport captures or crops of those captures.

No production access, persisted booking mutations, physical devices or SUNAT calls were part of the proof.
