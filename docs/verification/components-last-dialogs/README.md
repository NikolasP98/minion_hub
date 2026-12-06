# Storybook review of the last hand-made dialogs

The before build is `cae0dfab069327ecde9fa9f9259216f4dd5bf03f` plus the three identical
review stories for the icon picker, chapter editor and node inspector. The after build is
`a013f8ccd3b17cf49d31a60025a4ed880c965ce9`. Both builds use the same five-story filter,
theme and synthetic fixtures.

The refreshed icon-picker after capture comes from `08cc0fdf99bf0adb3f0ea5ecb5a4319c7bf5896a`.
The before capture is identical to the original down to the pixels.

The desktop captures are 1280 × 800 at 1×. The two phone captures are 390 × 844 at 1×.
The icon-picker story uses a full-height canvas for both captures so the previous absolute
overlay does not clip at the bottom of the short Storybook fixture. Its trigger was opened
with Enter in both captures.

| Surface             | Before                                   | After                                   |
| ------------------- | ---------------------------------------- | --------------------------------------- |
| Bug report, desktop | [Capture](bug-reporter-before.png)       | [Capture](bug-reporter-after.png)       |
| Bug report, phone   | [Capture](bug-reporter-phone-before.png) | [Capture](bug-reporter-phone-after.png) |
| Note icon picker    | [Capture](note-icon-picker-before.png)   | [Capture](note-icon-picker-after.png)   |
| Chapter editor      | [Capture](chapter-editor-before.png)     | [Capture](chapter-editor-after.png)     |
| Node inspector      | [Capture](node-config-panel-before.png)  | [Capture](node-config-panel-after.png)  |
| AssistGuide         | [Capture](assist-guide-before.png)       | [Capture](assist-guide-after.png)       |

The chapter editor, node inspector and AssistGuide pairs have identical pixels. The app chrome
behind the overlays is omitted intentionally. These are isolated stories, not production captures.

## Keyboard and accessibility tree

- **Bug report.** Tab reached the screenshot. Enter opened the named lightbox. Escape closed
  the lightbox and returned focus to the thumbnail. The next Escape minimized the report and
  focused **Restore bug report** after the change. Enter reopened the preserved draft and moved
  focus inside the non-modal window.
- **Icon picker.** Tab shows a focus ring on **Choose an icon** in both builds. Enter left
  focus and the ring on the trigger before the migration. It now moves focus and the ring to
  **Search icons**. Escape closes the panel and shows the ring on the trigger in both builds.
  The trigger is 4 px shorter after the migration, and the shared popover gap is 8 px instead of
  6 px. The picker therefore starts 2 px higher. The focus fix does not change that geometry.
- **Chapter editor and node inspector.** They are now named complementary regions, not dialogs.
  Tab reached Close in both. Enter on Close dismissed the inspector. The stand-alone chapter
  story has a no-op close callback and the inspector story omits the parent canvas, so these
  stories do not qualify the parents' Escape or focus-restoration behavior.
- **AssistGuide.** ArrowRight advanced to the next step and Escape ended the guide, before and
  after. No shared overlay implements its spotlight or waits for its live target, so the custom
  non-modal guide is unchanged and remains the single raw-dialog lint entry.

The [keyboard capture log](keyboard.json) includes the names from Chromium's accessibility tree.
The [icon picker focus and geometry log](icon-focus.json) records all six keyboard states.
