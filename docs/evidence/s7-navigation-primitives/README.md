# S7 navigation primitives browser proof

Chromium loaded the existing New Agent Wizard Storybook fixture at 740 × 640, device scale 1. Both screenshots show Step 2 with the same 478 × 69 list bounds and unchanged spacing. The only changed pixels are in the step indicator region, where the completed marker and line use the accent and the current step gains an outline and a stronger label. The baseline is the `ae731749b1a2001268a17d4aab9a08d1d48a98b1` Storybook before the navigation migration. The migrated build is `1a62b8ed0bc46b827838430a398a2ec5cf7188ce`.

![New Agent Wizard before the migration](navigation-wizard-before.png)

![New Agent Wizard with the shared Stepper](navigation-wizard-after.png)

[Browser receipt](browser.json) records Tab and ArrowRight/Home/End on the wizard and Tab, expansion, selection, movement and collapse on the [standalone TreeList](navigation-file-tree.png). The tree fixture is independent of the gateway.

The [targeted Axe receipt](axe.json) confirms no `aria-required-children` violation in the standalone Steps story after moving the current-step attribute onto its tab and making the step layout wrappers presentational. The keyboard receipt was rerun at the accessible source head `7e3af6849f4d07133aa871e9ced6c55f8165899a`. All three screenshots were pixel-identical to the images already recorded.
