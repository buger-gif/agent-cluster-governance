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
npm test                    # node --test tests/
bash scripts/gate.sh --quick
```

Requirements: Node 22+, a DSH installation for manual verification.

## Rules

- Behaviour changes start as a spec in `docs/specs/active/`; finish by archiving it.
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
