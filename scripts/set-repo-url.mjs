#!/usr/bin/env node
/**
 * Stamps the project's GitHub URL everywhere it appears, so publishing
 * (or forking the template) is a single command:
 *
 *   npm run set-repo-url -- https://github.com/owner/repo
 *
 * Updates:
 *   - package.json          repository / homepage / bugs
 *   - README.md             the `git clone` line in the 30-second start
 *   - .github/ISSUE_TEMPLATE/config.yml   the security-advisory link
 *   - .github/PULL_REQUEST_TEMPLATE.md    its links into CONTRIBUTING.md
 *
 * Idempotent: re-running with a new URL replaces the old one.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const files = {
  pkg: resolve(root, "package.json"),
  readme: resolve(root, "README.md"),
  issueConfig: resolve(root, ".github/ISSUE_TEMPLATE/config.yml"),
  prTemplate: resolve(root, ".github/PULL_REQUEST_TEMPLATE.md"),
};

const input = process.argv[2];
const match = input?.match(
  /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/,
);

if (!match) {
  const current =
    JSON.parse(readFileSync(files.pkg, "utf8")).repository?.url ?? "(not set)";
  console.log(`Usage: npm run set-repo-url -- https://github.com/owner/repo

Stamps the URL into package.json (repository/homepage/bugs), the README's
git-clone line, the issue template's security-advisory link, and the pull
request template's links into CONTRIBUTING.md.

Current repository.url: ${current}`);
  process.exit(input ? 1 : 0);
}

const [, owner, repo] = match;
if (owner === "OWNER" && repo === "REPO") {
  console.error("That's the placeholder. Pass your real GitHub URL.");
  process.exit(1);
}
const url = `https://github.com/${owner}/${repo}`;

// package.json — the canonical home of the URL
const pkg = JSON.parse(readFileSync(files.pkg, "utf8"));
pkg.repository = { type: "git", url: `git+${url}.git` };
pkg.homepage = `${url}#readme`;
pkg.bugs = { url: `${url}/issues` };
writeFileSync(files.pkg, JSON.stringify(pkg, null, 2) + "\n");

// README — the 30-second start's clone line
const readme = readFileSync(files.readme, "utf8");
const cloneLine = /git clone \S+ paypal-emulator/;
if (!cloneLine.test(readme)) {
  console.error(
    "README.md: could not find the `git clone … paypal-emulator` line.",
  );
  process.exit(1);
}
writeFileSync(
  files.readme,
  readme.replace(cloneLine, `git clone ${url}.git paypal-emulator`),
);

// Issue template — the private security-report link
const issueConfig = readFileSync(files.issueConfig, "utf8");
const advisoryUrl = /https:\/\/github\.com\/\S+\/security\/advisories\/new/;
if (!advisoryUrl.test(issueConfig)) {
  console.error("config.yml: could not find the security-advisories URL.");
  process.exit(1);
}
writeFileSync(
  files.issueConfig,
  issueConfig
    .replace(advisoryUrl, `${url}/security/advisories/new`)
    .replace(" (Update this URL after publishing the repo.)", ""),
);

// Pull request template — its links into this repository's CONTRIBUTING.md.
// A pull request body renders on the pull request's page, where a relative
// link resolves against /pull/<n>, so the links have to be absolute.
const prTemplate = readFileSync(files.prTemplate, "utf8");
const blobUrl = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/blob\//g;
if (!blobUrl.test(prTemplate)) {
  console.error(
    "PULL_REQUEST_TEMPLATE.md: could not find a link into this repository.",
  );
  process.exit(1);
}
writeFileSync(files.prTemplate, prTemplate.replace(blobUrl, `${url}/blob/`));

console.log(`Repo URL set to ${url} in:
  package.json  (repository, homepage, bugs)
  README.md     (git clone line)
  .github/ISSUE_TEMPLATE/config.yml
  .github/PULL_REQUEST_TEMPLATE.md`);
