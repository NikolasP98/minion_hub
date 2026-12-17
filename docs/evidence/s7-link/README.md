# S7 Link browser proof

Chromium loaded the existing RowActions · Phone DataTable story at 414 × 360 CSS pixels and device scale 1 before and after the migration. The images are pixel-identical and the first record link has the same bounds, text, and href. The baseline Storybook is from `ae731749b1a2001268a17d4aab9a08d1d48a98b1`; the migrated runtime Storybook is from `bfa69364c207b15c157a3629a4beef3cabb96d85`, before a type-only change to Link discovery metadata.

![Native anchor in the mobile record table](link-table-before.png)

![Shared Link in the mobile record table](link-table-after.png)

[Browser receipt](browser.json) records Tab into both grids, ArrowRight and F2 to the same record link, and a trusted click to the same href from Enter. A standalone icon-only example is exposed as a native link named Open record and receives a trusted activation from Enter. The test verifies the Storybook anchor and key behavior, not navigation to a live CRM record.
