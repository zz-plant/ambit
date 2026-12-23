# Publishing the demo to Workers Static Assets

The demo is published to Cloudflare Workers at `ambit.kanav.net`. Cloudflare
builds and deploys every merge to main itself, through Workers Builds, so the
repository holds no Cloudflare key and a deploy uses no GitHub Actions minutes.
GitHub Pages published the same files under `/ambit/` until the cutover, and is
retired.

## What is in the repository

| File | What it does |
| --- | --- |
| `wrangler.jsonc` | The Worker, `ambit-web`: `dist/` as static assets, no Worker script, `ambit.kanav.net` as a custom domain |
| `.nvmrc` | The Node version, which Cloudflare's build reads too |
| `scripts/site.ts` | The origin and the path prefix, read by the page, the docs and the sitemap |
| `scripts/rewrite-site-origin.ts` | Points the hand-written absolute URLs in `dist/` at the configured host |

`npm run build` ends with `site:origin`. The default origin and prefix are the
production ones, so that step usually writes nothing. The two variables exist
for a build published somewhere else: a preview, a fork, or a mirror under a
path.

## Setup

The connection lives in the Cloudflare dashboard, in the account that holds
`ambit-web`:

1. Open **Workers & Pages**, then **ambit-web**, then **Settings**, then
   **Builds**, and connect the `zz-plant/ambit` repository.
2. Set the production branch to `main`, the build command to `npm run build`
   and the deploy command to `npx wrangler deploy`.
3. Turn off builds for other branches.

No variables are needed. The build takes the production origin from
`scripts/site.ts`, and Cloudflare supplies the commit as
`WORKERS_CI_COMMIT_SHA`, which `vite.config.ts` writes into the page as
`meta[name=ambit-revision]`.

Connecting publishes nothing by itself. The next push to main does. Each build
and its log is listed on the Worker in the dashboard.

The custom domain is declared in `wrangler.jsonc`, so a deploy writes its DNS
record and certificate for a zone in the same account. Without it the site
answers on `ambit-web.<subdomain>.workers.dev`.

## A preview

Pull requests get no preview link. To upload a version by hand, signed in with
`npx wrangler login`:

```bash
npm run build
npx wrangler versions upload --preview-alias local
```

## Rollback

The Worker keeps its previous versions. Roll back in the dashboard under
**Deployments**, or redeploy an earlier commit with
`AMBIT_SITE_REVISION=<sha> npm run deploy:worker`.

The `gh-pages` branch still holds the last Pages deploy. Restoring the old
`pages.yml` from git history and pointing the links back would serve it again,
and nothing else in the repository depends on it.

## What to watch

- **Version skew.** A page loaded before a deploy may ask for a hashed asset
  the new version does not contain, and Workers answers from the current
  version's manifest, so it is a 404. The Pages workflow kept five builds of
  assets to avoid this; on Workers the window is one deploy, and the previous
  version stays available. If a report of a broken page arrives right after a
  deploy, this is the first thing to check.
- **No engine.** The Worker serves files. The page reads the origin it was
  built for from `meta[name=ambit-site-origin]` and skips the `/api/health`
  probe on it, so a custom domain behaves like `*.workers.dev`. An API on the
  Worker would need that check changed.
- **`robots.txt`.** It takes effect now that the site is at a host's root. Its
  `Sitemap:` line is rewritten to the configured origin at build time.
