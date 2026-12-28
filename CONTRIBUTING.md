# Contributing

## Layout

```
dsh-plugin/                 DSH plugin (host + engine + panel + skills + tests)
docs/architecture/          architecture overview and data flow
docs/specs/                 specs (contracts/ are the stable interfaces)
docs/methodology/           long-form methodology and final design plan
docs/implementation/runbooks/  operational and methodology runbooks
docs/INDEX.md               authoritative document navigation
```

## Development

```bash
cd dsh-plugin
npm install                 # 仅装开发依赖 acorn，供 gate 的复杂度检查用；不改 profile
npm test                    # node --test tests/
bash scripts/gate.sh --quick
```

`npm test` does not need devDependencies; `scripts/gate.sh --quick` needs `acorn`
(a devDependency), so run `npm install` once after a clean clone. The plugin has
zero runtime third-party dependencies and this does not touch your DSH profile.

Requirements: Node `>=22.5` for development/testing, a DSH installation
(`0.4.0-rc.1+`) for manual verification. DSH `0.4.0-rc.1` itself requires Node
`^24.22.3` or `>=26.13.1`.

## Rules

- Behaviour changes start as a spec in `docs/specs/active/`; stable clauses finish by
  syncing `docs/specs/contracts/` (historical proposals/archived specs are not
  exported in this public snapshot).
- Contract changes (REST, tool schemas, state files, ledger events) sync `docs/specs/contracts/`.
- Prompt/SKILL changes follow `docs/implementation/runbooks/skill-hygiene.md` and
  `skill-prompt-lean-bench.md`; skill authoring follows `skill-authoring-methodology.md`.
- Pure logic modules (topology, validation, ledger, planner) need unit tests.
- `bash scripts/gate.sh --quick` must pass before a PR.
- No listener ports, no third-party runtime dependencies, native DOM panel only.
- Follow `AGENTS.md` for human-only approvals, independent verification, and write boundaries.

## Security

See `SECURITY.md`. Do not include credentials, customer data or production
endpoints in issues, tests or fixtures.
