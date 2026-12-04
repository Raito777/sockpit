# Releasing a version

Pushing a `v<version>` tag to GitHub runs `.github/workflows/release.yml`:

1. tests, and a check that the tag matches the version in `packages/agent/package.json`;
2. `@sockpit/agent` published to npm, with a provenance attestation (a verifiable link between the package and this repository);
3. the `sockpit/sockpit` image published to Docker Hub for `linux/amd64` and `linux/arm64`, tagged `<version>`, `<major>.<minor>` and `latest`, with an SBOM and provenance; the Docker Hub description is updated from `.github/dockerhub/README.md`.

The same tag runs `.github/workflows/demo.yml`: the online demo of the page (`npm run build:demo -w @sockpit/web`) published to GitHub Pages, <https://raito777.github.io/sockpit/>, so the demo shows the released version.

The other packages (`@sockpit/protocol`, `@sockpit/collector`, `@sockpit/web`) are not published to npm: the collector and the web UI ship in the image.

## One-time settings

**GitHub repository.** The repository lives on a personal account: `github.com/Raito777/sockpit`. The links in the `package.json` files (`repository`, `homepage`, `bugs`), the README, `llms.txt` and the `Dockerfile` point to it. npm provenance requires the publishing repository to be the one in `repository` of `packages/agent/package.json`, and to be **public**: make it public before pushing the tag.

**GitHub settings (once the repository is public).** With the [GitHub CLI](https://cli.github.com/) installed and logged in (`gh auth login`), from the repository root:

```bash
bash scripts/github-settings.sh
```

On Windows, run it with Git for Windows' bash, not WSL's (`bash` in PowerShell starts WSL, which may have no Linux distribution). If the checkout uses Windows line endings, strip them on the fly:

```powershell
& "C:\Program Files\Git\bin\bash.exe" -c "tr -d '\r' < scripts/github-settings.sh | bash"
```

The script sets the description and topics, enables private vulnerability reporting (used by `SECURITY.md`) and Dependabot security alerts and updates, and creates the two rulesets of `main` (`.github/rulesets/`):

- `main: no force push, no deletion`: no exceptions, not even for administrators;
- `main: pull request and green CI`: changes go through a pull request with `test (22)`, `test (24)` and `docker` green; repository administrators can bypass it (GitHub flags the bypass).

On free accounts, rulesets only apply to public repositories. Without the CLI: Settings → Rules → Rulesets → New ruleset → *Import a ruleset*, once per JSON file. The CI checks only show up in the list after they have run once.

Recommended, by hand: a **tag ruleset** on `v*` with *Restrict deletions*, *Block force pushes* and *Restrict updates*, so that a released tag can't be moved or deleted.

Also by hand: Settings → General → **Social preview** → *Edit* → *Upload an image* → `.github/assets/social-preview.png` (1280 × 640; no API for this setting).

**GitHub Pages (online demo).** Settings → Pages → *Build and deployment* → Source: **GitHub Actions**. The first deployment creates the `github-pages` environment; to publish the demo without a new tag: Actions → Demo → *Run workflow*, choosing the latest `v*` tag.

**`release` environment.** Settings → Environments → New environment → `release`. Optional but recommended: *Required reviewers* (publishing waits for an approval in the Actions tab) and *Deployment branches and tags* limited to `v*` tags.

**npm.** Two-factor authentication enabled on the account and on the `sockpit` organization.

- Recommended: *trusted publishing* (no token). On npmjs.com, package `@sockpit/agent` → Settings → Trusted publishing → GitHub Actions: owner `Raito777`, repository `sockpit`, workflow `release.yml`, environment `release`. The npm organization stays `sockpit`: it owns `@sockpit/agent`.
- Trusted publishing is configured on the package page, so it can't be set before the package exists. For the very first version, use a short-lived token:
  - npmjs.com → Access Tokens → Generate New Token → **Granular access token**;
  - *Packages and scopes*: **Read and write (publish and stage)**, **Only select packages and scopes** → the `@sockpit` scope (it covers packages that don't exist yet); *Organizations*: **No access**;
  - **Bypass 2FA** enabled: the workflow runs `npm publish`, and CI can't answer a 2FA prompt;
  - short expiry (7 days);
  - stored as the `NPM_TOKEN` secret of the `release` environment.

  Once `0.1.0` is published, set up trusted publishing, then delete the secret and the token. npm plans to remove direct publishing with bypass-2FA tokens in early 2027.
- Alternative: a **Read and write (stage only)** token and `npm stage publish` (run from `packages/agent`: the command ignores workspaces), then `npm stage approve <id>` with 2FA. This needs a change to `release.yml`.

**Docker Hub.** Account `sockpit` → Account settings → Personal access tokens → a **Read, Write, Delete** token (updating the image description, done by the release, requires it). In the GitHub `release` environment, secrets `DOCKERHUB_USERNAME` (`sockpit`) and `DOCKERHUB_TOKEN`. Two-factor authentication enabled on Docker Hub. The `sockpit/sockpit` repository is created by the first push: check that it is public.

## Building the image locally

```bash
docker build -t sockpit/sockpit .
bash scripts/docker-smoke.sh            # Git Bash on Windows: tr -d '\r' < scripts/docker-smoke.sh | bash
```

`.dockerignore` must not exclude source folders: a broad pattern such as `**/data` once removed `packages/web/src/data` from the build context and broke the web build.

## Publishing

Before tagging: in `CHANGELOG.md`, replace `Unreleased` of the version with its date (`## [0.1.0] - 2026-12-10`) and keep an empty `## [Unreleased]` section above it.

```bash
# version in packages/agent/package.json (and in the root package.json, to keep them aligned)
git switch main
npm test
git tag v0.1.0
git push origin main v0.1.0
```

Then check: the Actions tab (all three jobs green; approve the `release` environment if reviewers are required), the npm page of `@sockpit/agent` (“Provenance” badge), and

```bash
docker run --rm -p 127.0.0.1:4700:4700 sockpit/sockpit:0.1.0
npm view @sockpit/agent@0.1.0 dist.attestations   # provenance attestation
```

A version published to npm can't be replaced: to fix something, publish `0.1.1`.

After publishing: create the GitHub release for the tag (Releases tab → *Draft a new release*), with the `CHANGELOG.md` section as its text.
