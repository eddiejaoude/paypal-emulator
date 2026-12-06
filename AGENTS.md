<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Rules for this repository

Before any work in this repository, read
[Commits, pull requests and copy](CONTRIBUTING.md#commits-pull-requests-and-copy):
the commit format, pull request rules, copy and voice, accessibility, and how to
sign text an agent writes on GitHub. Before you push, read
[Before you open a PR](CONTRIBUTING.md#before-you-open-a-pr) for the gate the
pre-push hook runs. Read the rest of [CONTRIBUTING.md](CONTRIBUTING.md) by task:
[Tests](CONTRIBUTING.md#tests) before writing a test,
[Documentation checks](CONTRIBUTING.md#documentation-checks) before editing a
doc. [SECURITY.md](SECURITY.md) holds the threat model.

Issues and pull requests live on `eddiejaoude/paypal-emulator`, so pass
`-R eddiejaoude/paypal-emulator` to every `gh issue` and `gh pr` command.

## Validation and push cadence

For issue branches, commit locally as often as useful, but do not push intermediate commits by
default. Run focused tests while implementing, then run the full pre-push gate once when the branch
is ready for its pull request. After review, batch related fixes and push them together after focused
verification. Push earlier only when the user requests it or a handoff or remote backup requires it.
