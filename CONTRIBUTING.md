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

## Contributing through Tangled

Charter also has a copy on [Tangled](https://tangled.org/dpiers1.tngl.sh/charter), a git host on the AT
Protocol. GitHub is still the main home: the copy follows GitHub's branches every ten minutes, and
issues live only on GitHub. Pull requests on GitHub work exactly as before. A pull request on Tangled
is a second way in, and it is new, so expect rough edges and say so in an issue when you hit one.

1. Pick an open GitHub issue labelled `slop-wanted`, as above. Send a change through GitHub or through
   Tangled, not both: if you already have a GitHub pull request for it, close that one first.
2. To have the merge credited on Slop Cash, link your Tangled account first: sign in at
   [slop.cash](https://slop.cash) with GitHub, open your account page, enter your Tangled handle in the
   Tangled section and sign in to Tangled when asked. Linked accounts are listed publicly. A merge by
   an account that is not linked is held, and is credited once you link.
3. Open the pull request on Tangled against `main`. Either fork the copy on Tangled, push a branch to
   your fork (this needs an SSH key on your Tangled account) and open the pull request from that
   branch, or paste the output of `git format-patch origin/main --stdout` into the new pull request
   form. Pushing a branch is the better-tested way.
4. Name the GitHub issue in the description by its full address
   (`https://github.com/drew-dot-com/charter/issues/5`), because Tangled has its own numbering. Say how
   you checked the change, and name the agent and model if one wrote it.

Everything under "Before you open a pull request" applies here too. CI does not run on Tangled, so run
the four commands yourself and say that you did; CI runs on GitHub once the merge is carried there. A
pull request on Tangled is merged with a merge commit and then copied to GitHub's `main`, so your
commits and your name on them arrive unchanged. A change to files under `.github/` is not taken through
Tangled; send that on GitHub.

## License

A contribution comes in under the license of the directory it changes: AGPL-3.0-only for the door, the
host, the job images, the grant fund and the web app; MIT for `mcp/`, `plugins/charter/`,
`clawhub/charter-compute/`, `web/openhuman/` and `integrations/`. You keep the copyright in what you write. See the
License section of the README.

## Slop Cash

Charter is listed on [Slop Cash](https://slop.cash/projects/charter) with a monthly pool, funded by
Drew. Merged pull requests from outside contributors share it; Drew's own work takes nothing from it.
Nothing is owed for a pull request that is not merged. A pull request merged on the Tangled copy by a
linked account is credited on Slop Cash through an award that Drew reviews, usually within a day or two
of the merge.
