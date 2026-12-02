---
name: yahoot-ui
description: Create or modify Yahoot React screens, components, CSS, responsive behavior, animations, or visual feedback while preserving the current Kahoot-like design system. Use for apps/web UI work; skip backend-only and copy-only documentation tasks.
---

# Yahoot UI

Read the repository-root `DESIGN.md` before editing UI. Reuse the existing component and class vocabulary in `apps/web/src/` and `styles.css`; introduce a new token or pattern only when no existing one expresses the requirement.

For UI implementation, apply the [Anti Slop core](../antislop/SKILL.md) and [UI guidance](../antislop-ui/SKILL.md) during the work. For review-only requests, use them as review criteria. Use [mobile layout](../antislop-layoutmobile/SKILL.md) for responsive work and [accessibility](../antislop-human/SKILL.md) for interaction and accessibility checks.

Use these repository defaults unless the user explicitly selects an Anti Slop mode. Follow `DESIGN.md` and the requested scope for design decisions, asset use, and deliverables.

Preserve the experience by role:

- Player: one obvious action, large touch targets, fast feedback, and recovery from reconnects.
- Host/projector: readable from the back of a classroom, no essential content below the fold during play.
- Teacher dashboard: compact and practical, while retaining the same typography, cards, buttons, and colors.

Keep answer color/shape pairs and their ordering unchanged. Use `DialogHost` instead of browser alert/confirm dialogs. Motion must communicate state and honor `prefers-reduced-motion`; never make color or animation the only signal. Preserve keyboard focus, semantic controls, labels, and useful ARIA text.

Verify the changed path in a browser at a phone viewport and a projector/desktop viewport when tooling is available. Exercise loading, empty, error, disabled, and active states relevant to the change. Static or type checks are not rendered UI evidence.

Any change under `apps/web/src/` requires:

```bash
bun run build:web
bun run check:web
bun test && bun run typecheck
```

Include the regenerated `apps/web/dist/` in the change. Report browser verification separately from build/test results.
