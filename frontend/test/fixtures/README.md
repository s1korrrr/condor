# Offline workspace fixture

The Capital and V5 route integration tests execute the real workspace components.
Condor does not redistribute those private sources. Prepare the fixture once from
an authorized local Git object store, not from a working tree. From `frontend/`,
with `RSIBOT_GIT_DIR` set to the absolute path of that repository's Git directory:

```bash
set -eo pipefail
fixture=test/fixtures/workspace
mkdir "$fixture"
git --git-dir="$RSIBOT_GIT_DIR" archive "$(node -p 'require("./test/fixtures/workspace-manifest.json").commit')" \
  dashboard/condor-workspace/src dashboard/hummingbot-reporting-next/app |
  tar -x -C "$fixture"
```

For a separate scratch fixture, use a fresh directory instead and export its
absolute path as `V5_WORKSPACE_ROOT` for the test process. Both aliases use the
same fixture. Relative imports back into Condor use this checkout's `src/`, so
the app and the workspace share one clock. No adjacent checkout is discovered.
Before loading either tree, the harness checks both trees against the committed
Git blob IDs, rejects paths resolving outside the fixture and uses only the
verified bytes. On mismatch, prepare a fresh fixture from the pinned commit.

## Refresh the pin

For an intentional update, run this command from `frontend/` with the reviewed
full rsibot commit SHA (the current pin is shown):

```bash
node tooling/refresh-workspace-fixture.mjs f711d3f12d15c580f785417c93413394318ec50a
```

This reads the named Git tree through `RSIBOT_GIT_DIR`, not the installed
fixture. Review the manifest diff, prepare a new fixture and rerun the
workspace and V5 route tests before committing the new manifest.

The pin includes the retained-snapshot contract from rsibot `cb7db9b583` tested
by Condor `1fae8fa5`, and the strategy-chart render-loop fix `baf7ac5946`.
Do not commit the generated tree. Settings-only tests need no workspace fixture.
