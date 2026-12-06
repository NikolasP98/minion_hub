# S7 static primitives browser proof

Chromium loaded `components-doors-faqpublic--several-entries` in Storybook at 600 × 360 CSS pixels with device scale 1. Tab focused the first question, Enter opened it, and Space closed it in both builds. The expanded row bounds and text match, and both PNGs are byte-identical. The baseline Storybook build is from `e01d39ae201609db8d477be150e0449ea1a17041`; the FAQ source is unchanged from that build to this PR's base. The migrated Storybook build is from `ae731749b1a2001268a17d4aab9a08d1d48a98b1`.

| Original native details                                             | Shared Collapsible                                                |
| ------------------------------------------------------------------- | ----------------------------------------------------------------- |
| ![Original FAQ with the first question open](static-faq-before.png) | ![Migrated FAQ with the same question open](static-faq-after.png) |

[Browser receipt](browser.json) also records the named Banner status and CodeBlock region from Chromium's accessibility tree, and confirms that Kbd does not add a tab stop.
