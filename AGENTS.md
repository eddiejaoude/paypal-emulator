<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:house-rules -->

## House rules

Read `/Users/eddie/Downloads/brain/docs/project-rules.md` before doing any work in this repository.
It is the source of truth for safety, decisions, voice, accessibility, tracking, attribution,
commits, review, handoff, documentation research, code standards, types, dependencies, data
correctness, security, error handling, performance, secrets, testing, and CI. If you cannot read
that file, stop and say so rather than guessing.

Repo: `eddiejaoude/paypal-emulator` (working directory `paypal-emulator`, so pass
`-R eddiejaoude/paypal-emulator` to every `gh issue` and `gh pr` command).
Board: project `21`, addressed as `--owner "@me"`.

<!-- END:house-rules -->

## Validation and push cadence

For issue branches, commit locally as often as useful, but do not push intermediate commits by
default. Run focused tests while implementing, then run the full pre-push gate once when the branch
is ready for its pull request. After review, batch related fixes and push them together after focused
verification. Push earlier only when the user requests it or a handoff or remote backup requires it.
