# tnil architecture config

Configuration for the tnil architecture pipeline (depgraph static analysis, arch-agent reviewers and the reference swarm).

- `modules.yml`: the module partition: `server`, `shared`, `client` (the dashboard in `src/`), `web-sdk`, `web-ui-kit`,
  `embed`, `extension` and `scripts`. Tests are out of scope.
- `registry.yml`: 25 architecture rules derived by `arch-agent rules` on Claude Opus 5.5 at `32bc150` from `AGENTS.md`
  and the dependency graph. The code had no violations when it was derived. The rules are not reviewed yet
  (`reviewed: false`).

tnil picks up `.tnil/` in the analysed checkout by itself, so no `--config` is needed. Run it on a frozen snapshot,
never the live checkout:

```sh
git worktree add --detach /tmp/tnil-snap HEAD && (cd /tmp/tnil-snap && bun install)
node <hackatum26>/apps/tnil/bin/tnil.mjs check /tmp/tnil-snap --out <run-dir> --json --no-preview
git worktree remove --force /tmp/tnil-snap
```

Add `--llm --reference --model anthropic-env/claude-opus-5-5 --scope code` for the LLM reviewers and the reference
swarm. `tests/kit-boundary.test.ts` enforces the embed kit boundary in `bun test`, so it doesn't depend on tnil.

Change `registry.yml` only on purpose. Runs are comparable only while this config stays the same.
