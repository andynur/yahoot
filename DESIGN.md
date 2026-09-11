# Yahoot Design System

## Visual Direction

Yahoot is a cheerful, energetic live quiz experience designed to remain readable from the back of a classroom. Keep it **Kahoot-like** without copying Kahoot assets or interfaces: use bold screens, bright colors, recognizable answer shapes, and game-like interactions. Prioritize one primary action per screen—enter a PIN, answer, or continue—instead of dense dashboard layouts.

## Foundations

Use the bundled `Montserrat` font (weights 400–900) from `apps/web/src/fonts/`. Titles, PINs, scores, and primary actions use weight `800` or `900`; supporting text should use at least `600`. Use `clamp()` for important text so it remains legible on phones and projectors.

The default background is a full-screen purple radial gradient. Supported presets are `purple`, `midnight`, `sunset`, `forest`, `ocean`, and `candy`; their sources of truth are `apps/web/src/themePresets.ts` and `styles.css`. Always add a dark scrim over custom background images so white text remains readable.

| Role | Token | Color |
| --- | --- | --- |
| Brand / primary action | `--purple` | `#46178f` |
| Answer 1 / danger | `--red` | `#e21b3c` |
| Answer 2 | `--blue` | `#1368ce` |
| Answer 3 | `--gold` | `#d89e00` |
| Answer 4 / success | `--green` | `#26890c` |
| Answers 5 / 6 | `--star`, `--plum` | `#7d2ee6`, `#e2138b` |

Every button and answer color must use its darker shadow pair (`*-d`). Do not assign new meanings to answer colors: red remains destructive/incorrect, and green remains success/confirmation.

## Components and Patterns

- Use `.screen` as the full-screen stage with a 1000px maximum width. Prefer `.center`, `.stack`, and `.row` before creating new utilities.
- Use white `.card` or `.panel` surfaces with 12–14px radii and soft shadows for forms and information. Gameplay content may sit more freely on the purple background.
- Use `.btn` for every action. Buttons use a 6px radius, weight 800, and a 4px bottom shadow, then move down 4px when pressed. Available variants are `dark`, `green`, `ghost`, and `danger`.
- Answer choices must use `.a0`–`.a5` and `Shape` in this order: triangle, diamond, circle, square, star, and pentagon. Never change these color–shape pairs or rely on color alone.
- Use `.pill` for short statuses and white `.leaderboard` cards for rankings. Use podiums, confetti, or emoji sparingly for final celebrations. Dialogs must use `DialogHost` and native `<dialog>`, not `window.alert()` or `window.confirm()`.

## Motion, Responsiveness, and Accessibility

Use animation only as feedback: `pop` for entrances, `pulse` when time is critical, and `slidein` for rank changes. Avoid continuous decorative animation and never delay player actions. Always preserve `prefers-reduced-motion` behavior.

At widths `<=560px`, text answers become a single column while the shape controller remains a 2×2 grid. Keep touch targets generous; answers have a minimum height of 84px. Pair icons and shapes with visible labels or `aria-label`, retain visible keyboard focus, and never communicate essential information through color or animation alone.

## Implementation Checklist

Before submitting a UI change, check phone and projector layouts, empty/loading/error states, pressed and disabled buttons, text contrast across presets, and reduced-motion mode. After changing `apps/web/src/`, run:

```bash
bun run build:web
bun run check:web
bun test && bun run typecheck
```

Commit `apps/web/dist/` as well because deployment serves this bundle.
