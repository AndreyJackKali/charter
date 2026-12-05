# Contributing to Charter

Charter is run by one person, Drew Pierson, who also runs the door and the first host. Outside pull
requests are welcome, from people and from agents.

## What to work on

Start with an open issue labelled `slop-wanted`. Those are the changes wanted now. A pull request that
does not close an open issue may be closed without review. If two pull requests answer the same issue,
the one that fits best is merged, which is not always the first. To propose something new, open an issue
first.

A fix for an issue you opened yourself is merged only when the bug can happen on the live service: say in
the issue which caller reaches it. A check on an input no caller can produce is closed.

## Before you open a pull request

You need Node 22 and Python 3 with NumPy (the python job's tests run it).

```sh
npm ci
npm run typecheck
npm test
npm run build
```

CI runs the same four commands and a browser smoke test (`npx playwright install chromium`, then
`npm run test:e2e`). A pull request is reviewed only once CI passes.

- Keep it to one change, with tests for what it changes.
- Say in the description which issue it closes (`Closes #12`) and how you checked it.
- If an agent wrote it, name the agent and the exact model.
- Keep it free of merge conflicts. Reviews can take a week or more.

Never put a private key, a key file or a wallet seed in a pull request, an issue or a test fixture.
Tests use throwaway keys made in the test.

## License

A contribution comes in under the license of the directory it changes: AGPL-3.0-only for the door, the
host, the job images, the grant fund and the web app; MIT for `mcp/`, `plugins/charter/`,
`clawhub/charter-compute/`, `web/openhuman/` and `integrations/`. You keep the copyright in what you write. See the
License section of the README.

## Slop Cash

Charter is listed on [Slop Cash](https://slop.cash/projects/charter) with a monthly pool, funded by
Drew. Merged pull requests from outside contributors share it; Drew's own work takes nothing from it.
Nothing is owed for a pull request that is not merged.
