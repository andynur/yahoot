# Codex Harness

This directory contains project-scoped Codex configuration. Codex loads `.codex/config.toml` only after the repository is trusted.

## Context Layers

The harness keeps always-loaded context small:

1. Root `AGENTS.md` contains commands, invariants, scope, and delivery rules.
2. Root `DESIGN.md` is read only for UI work; deployment guides are read only for deployment work.
3. `.agents/skills/` contains task-specific workflows. Codex sees their short descriptions first and loads a `SKILL.md` only when relevant. Each engineering reference is routed independently.
4. Source files and adjacent tests remain the final source of truth when documentation drifts.

## Available Skills

- `yahoot-engineering`: Rust server, SQLite, WebSocket protocol, state machine, timing, and scoring.
- `yahoot-ui`: React UI changes that must preserve the Yahoot design system and committed production bundle.
- `yahoot-review`: read-only, repository-specific correctness and security review.

Shared repository skills intentionally live in `.agents/skills/`, the Codex discovery location, rather than inside `.codex/`.

## Maintenance Rules

Keep `AGENTS.md` concise; move repeated task-specific procedures into a skill. Add a rule only after a real recurring mistake or non-obvious invariant. Avoid copying general Rust, React, or Codex documentation into the repository.

This setup intentionally does not pin a model, reasoning level, approval policy, or sandbox. Those depend on the operator and environment. It also does not add automatic edit hooks: formatting the whole repository after every edit creates noise in a dirty worktree. Agents should run the narrow checks required by `AGENTS.md` once the relevant change is ready.
