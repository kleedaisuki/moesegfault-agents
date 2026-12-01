# Dashboard visual design

The dashboard (`apps/dashboard`) shares the moeSegFault ecosystem's visual language through a pinned
[moeSegFault Style](https://github.com/kleedaisuki/moesegfault-style) release and spends its own personality on a few
host-owned details. Library: palette, tokens, hairline structure, controls, dialogs, message bubbles. Host: layout,
the signature elements below, and copy discipline.

## Consumption

`src/vendor/moesegfault-style/v0.2.0/` holds unmodified release files verified against the release manifest's SHA-256
values (see its `PROVENANCE.md`). The package has no registry release and its Git source ships no build output, so a
pinned copy is the only reproducible path; the account site (`kleedaisuki.github.io`) uses the same arrangement. The
React components are not consumed: `src/ui.tsx` binds the public class contract (`moe-button` + `data-variant`,
`moe-field`, `moe-input`, `moe-select`, `moe-choice`, `moe-notice`, `moe-dialog`, …) as typed primitives. Host CSS in
`src/style.css` is unlayered, so it overrides the library's cascade layers without `!important`.

Theme: `public/appearance.js` and `setTheme` keep setting `data-theme` (existing tests and preference contract) and
now also set `data-moe-theme`, which the tokens read.

Upgrade: add a sibling `vendor/…/vX.Y.Z` directory, repoint the four `@import`s, and re-run the browser suite.

## Rules applied

| Rule | Where it shows |
| --- | --- |
| One primary action per view | `New agent`, `Upload files`, `Send`, `Save …`; everything else secondary or ghost. |
| Crimson acts, honey highlights, clover confirms | Honey: avatar, plan credit, storage meter, sigil spark. Clover: empty states, idle sessions, diagnostics receipt. |
| Mono for machine-read text | Model ids, agent/session ids, sizes, dates, money, token counts, skill names, panel titles. |
| No secondary labels the layout already conveys | Removed eyebrows, page descriptions, "Workspace enabled" text (now an icon with an accessible name), message role captions (kept for assistive technology; queued messages keep a visible label because their state is otherwise invisible). Hints that prevent a mistake stay: pinned instructions, workspace restore, operation ID, asset host format, local tool calls. |
| 44px targets | `--moe-control-sm/md` are raised to 44px on every viewport because the browser suites assert it for every visible button, select and public link. This trades the library's compact desktop density for the dashboard's existing accessibility contract. |
| 16px input text on touch | Library inputs are 14px; under `pointer: coarse` they return to 16px so iOS never zooms on focus. |

## Signature elements

- **Sigil** (`Sigil` in `ui.tsx`): a 5×5 mirrored pixel glyph derived from an id with FNV-1a, crimson cells plus one
  honey "spark" on the spine. Agents become recognisable without captions; an empty conversation shows the agent's
  sigil instead of instructional text. Decoration only, never identity evidence.
- **Dither seam** (`Dither`): an ordered Bayer 8×8 dither rendered as a single SVG pattern tile, ramping density rather
  than opacity so the palette stays flat (the same principle as the style site). Used where the page meets the crimson
  field on the public entry and along the top of the plan card. Pure SVG, so it renders in tests and needs no effect.
- **Bookmark rule**: every page heading's hairline starts with a short crimson segment that grows in on entry.
- **Rail tick**: the current navigation item is marked by one crimson tick on the rail edge; with CSS anchor
  positioning it is a single mark that springs between items (it becomes an underline in the mobile strip).
- **Live details**: running sessions pulse (honey heartbeat), streaming replies end in a blinking block caret, the
  diagnostics receipt sprouts a clover. All motion uses the library's `--moe-spring` / `--moe-bounce` pairs, which
  collapse to zero under reduced motion; the two infinite animations are disabled explicitly.

## Layout

- Desktop: a sticky sunken rail (brand, nav, preferences, account) and a centred 68rem page.
- ≤56rem: the rail uses `display: contents`, so its children join the shell grid: brand and account on top, a sticky
  translucent navigation strip, the page, then preferences.
- Conversation: sessions column + conversation panel, with a sticky composer at the bottom of the viewport; collapses
  to a horizontal session strip at ≤64rem.
- Public entry: copy on the page background, a crimson blueprint field holding the CLI transcript; stacked on narrow
  screens with the dither turned to run along the top edge.

## Verification

Vitest (113) and the Playwright suite (21: entry, localized management flow at 320–1280px in both themes, routing,
BYOK, Space, Responses on a narrow screen, subscription return) pass. Playwright's pinned headless shell was not
installed on the development machine; the suite was run with `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium`.
Not covered: WebKit/Firefox rendering of anchor positioning fallbacks, real assistive technology, physical devices.
