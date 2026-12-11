# Evaluation Dashboard (React)

A React (Vite) single-page app for the AI evaluation platform. It lets you
trigger evaluation runs, browse results per phase, compare runs, and manage
datasets and prompts — all from the browser.

## How it fits

- Served by the `ai-eval-fsi-dashboard` CDK stack from S3 behind CloudFront.
- The **API is same-origin** at `/api` (CloudFront routes `/api/*` to the HTTP
  API), so there is no cross-origin call and no API URL in the code.
- **Private by default:** a WAF IP allowlist restricts the site and API to the
  deploying user's IP. See the root [DEPLOY.md](../DEPLOY.md) to change the IP or
  go public.

## No hardcoded values, no secrets

All account-specific values come from a runtime `config.json` that the CDK
dashboard stack writes to the site root from its stack outputs:

```json
{ "apiBaseUrl": "/api", "region": "us-west-2" }
```

That is the whole file. No observability URL is injected: each run's
`observability` object in the API response carries its own Langfuse and
CloudWatch deep-links, so the dashboard renders them from the data rather than
building them from a base URL.

`src/utils/config.js` loads it before the app renders (`src/main.jsx`). The same
built artifact works in any account. There is no login in this dashboard — access
is controlled by the WAF allowlist, not by browser credentials.

## Structure

```
dashboard/
├── index.html
├── vite.config.js          # Dev server proxies /api -> localhost backend
├── package.json
└── src/
    ├── main.jsx            # Loads config.json, then renders
    ├── App.jsx             # Routes
    ├── utils/
    │   ├── config.js       # Runtime config loader (config.json)
    │   └── api.js          # API client (base URL from config)
    ├── components/         # Nav, cards, panels, pipeline view
    ├── pages/              # Eval runs, run detail, pipeline, prompts, datasets, agents, registry
    ├── hooks/
    └── data/
```

## Build

`cdk deploy` builds and uploads this app automatically using your **local npm**
(no Docker required; Docker is only a fallback), so you normally do not build it
by hand. For local development:

```bash
npm install
npm run dev     # http://localhost:5174, proxies /api to a local backend
```

To produce a production build locally (optional):

```bash
npm run build   # outputs to dist/
```

## Extending

The per-phase detail pages (model comparison, prompt comparison, RAG health,
agent trajectory, multi-agent, safety, trends, regressions) are already routed in
`src/App.jsx` and linked from the sidebar in `src/components/Nav.jsx`. To add a
view of your own, drop a page in `src/pages/`, add a `<Route>` in `App.jsx`, and
add a `link(...)` entry in `Nav.jsx`.
