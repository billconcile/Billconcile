# Releasing Billconcile

Every guide starts with `npx billconcile`, so nothing works for a new user until the packages are on npm. These steps
need your accounts; `scripts/release.sh` does the rest.

## Once

1. **Version control.** `git init`, commit, and push to a public GitHub repository. The docs say the code is open
   source, and the CI workflow and the GitHub Action only run from a repository.
2. **Repository links.** Add the repository to each published package (`packages/{cli,core,pricing-engine,stripe,
   metronome,providers,recorder,mcp}/package.json`), so npm links to the source:
   `"repository": { "type": "git", "url": "git+https://github.com/<owner>/<repo>.git", "directory": "packages/cli" }`,
   plus `"homepage"` (the website) and `"bugs"`.
3. **License holder.** `LICENSE` says "The Billconcile authors". Put your name or company there if you prefer.
4. **npm.** `npm login`, then create the `@billconcile` organization (free for public packages). The unscoped name
   `billconcile` and `@billconcile/*` were unclaimed on 2026-12-03; check again before publishing.
5. **The GitHub Action.** The docs use `uses: billconcile/action@v1`. Either create a `billconcile/action` repository that
   holds `packages/github-action` (its `action.yml` and `dist/`), or change the four places that name it
   (`README.md`, `apps/website/docs/index.html`, `packages/github-action/README.md`, `packages/cli/README.md`) to
   `<owner>/<repo>/packages/github-action@v1`. Tag `v1` after each release.
6. **CI secrets** for the weekly live provider checks: `STRIPE_TEST_RESTRICTED_KEY`, `METRONOME_SANDBOX_TOKEN`,
   `LAGO_API_KEY`, `LAGO_API_URL` (see `.github/workflows/ci.yml`). Use test-mode and sandbox keys only.

7. **Trusted publishing (optional, recommended).** On npmjs.com, for each `@billconcile/*` package, add this
   repository's `.github/workflows/release.yml` as a trusted publisher, and create an `npm` environment in the
   repository settings (add required reviewers to make every publish wait for your approval). Then a release is: tag
   `vX.Y.Z`, push the tag, and run the **Release** workflow on that tag, typing `publish`. It publishes with
   provenance and stores no npm token. Provenance proves where a package was built, not that it is correct.

## Each release

1. Set one version everywhere: `packages/*/package.json` (the eight published packages and their `@billconcile/*`
   dependencies) and `VERSION` in `packages/cli/src/io.ts`.
2. `scripts/release.sh`: typecheck, every test, build, pack each package, install the packs in an empty folder and
   run the CLI on the revenue-assurance example from there. It publishes nothing.
3. `scripts/release.sh --publish`: the same, then `npm publish` in dependency order (pricing-engine, core, recorder,
   stripe, metronome, providers, cli, mcp), skipping any already published at this version.
4. `npm run accuracy` if the engine changed, and commit `docs/accuracy.json` and `docs/accuracy.md`.
   `scripts/website-samples.sh` if a report format changed: it regenerates the sample reports in `apps/website/public/samples/`.
5. Tag the release in git, and move the action's `v1` tag.

## After the first release

- Deploy the website, so the guides, `/privacy/` and `/support/` are live. Build it with `SITE_URL` set to
  its https address (canonical URLs, social cards and the sitemap need it), then submit `/sitemap.xml` in Google Search
  Console and Bing Webmaster Tools. Fill in the placeholders in
  `apps/website/privacy/` and `apps/website/support/` first.
- Deploy the hub when you are ready for hosted customers (`apps/hub/README.md`), then the Stripe App
  (`apps/stripe-app/README.md`, `npm run stripe-app:review`).
