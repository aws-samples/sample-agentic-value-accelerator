# AVA Control Plane — Frontend

React 19 + TypeScript + Vite 8 + Tailwind 4. 652 source files, ~374k lines, 164 routes
across four pillars (Plan / Build / Secure / Govern), all registered in a single
`src/App.tsx`.

Everything below the "Vite template notes" heading is generic scaffolding text. The rest of
this file is specific to this app, and the four gotchas are each worth an afternoon.

## Commands

```bash
npm install
npm run dev         # Vite dev server on http://localhost:3000, proxies /api -> 127.0.0.1:8000
npm run typecheck   # tsc -p tsconfig.app.json --noEmit   <- THE GATE
npm run test        # vitest --run
npm run build       # vite build -> dist/   (bundles only; does NOT type-check)
npm run lint        # eslint .  (baseline is dirty repo-wide; not a gate)
```

`predev` and `prebuild` both copy
`../../../applications/fsi_foundry/data/registry/offerings.json` into `public/`, so the FSI
Foundry catalog count is computed from that registry at runtime rather than hardcoded.
Running `vite` directly skips that copy.

## 1. `npm run typecheck` is the gate. `npx tsc --noEmit` checks ZERO files.

`tsconfig.json` is solution-style — `{"files": [], "references": [...]}` — so without
`--build` the program is empty and `npx tsc --noEmit` exits 0 instantly with no output.
Verified 2026-10-26. Both commands exit 0 today, which is why the difference stays
invisible until something is genuinely broken.

`npm run build` is **not** a type check either: `vite build` transpiles through esbuild and
strips types without checking them, so it will happily emit a bundle from code `tsc`
rejects.

## 2. `npm run build` on the host is MANDATORY before `docker compose build frontend`

The `Dockerfile` only `COPY`s a host-built `dist/`. It does not build. Skip the host build
and nginx silently serves the previous bundle — no error, no warning, nothing in the logs.

```bash
npm run build
cd .. && docker compose build frontend && docker compose up -d --force-recreate frontend
```

This is also why the Docker build cannot catch a type error for you.

## 3. Two different things can hold port 3000

Host Vite (`npm run dev`, hot reload, live source) and the `frontend` container (nginx
serving that host-built `dist/`). Whichever binds first wins, so after a reboot you may be
demoing the other one. `vite.config.ts` sets `host: true` deliberately — without it Node
17+ resolves `localhost` to `::1` and Vite listens on `[::1]:3000` only, so every IPv4
client sees `ECONNREFUSED`, which surfaces in the UI as "Couldn't reach the AgentCore
service" and reads like a backend outage. Check which one you have:

```bash
docker compose ps frontend     # "Created" or absent means you are on host Vite
```

Prefer `127.0.0.1` over `localhost` when curling either, for the same resolution reason.

## 4. Honesty gating — never render a fabricated number under a Live badge

`LiveDataBadge live={...}` for measured data, `MockDataBadge integration="..."` for seeded.
A `LiveDataBadge` with `live={false}` **renders as a MockDataBadge**, so the prop is the
claim, not the component name. Backend responses carry an honest-degrade triple —
`live` / `source` / `note` — and a surface must not derive a value and present it as
measured. There are currently ~417 `LiveDataBadge` and ~401 `MockDataBadge` sites under
`src/components/govern/`, 26 of them passing `live={false}`.

## Fonts — do not delete `public/assets/files/`

`src/index.css` imports `@fontsource-variable/geist`, and `--font-sans` resolves to
`'Geist Variable'`. Under Vite 8 the built CSS keeps the package's **relative**
`url(./files/geist-*-wght-normal.woff2)` references verbatim — Vite neither rewrites them
to hashed assets nor copies the files out of `node_modules`. Because the stylesheet is
emitted to `dist/assets/index-<hash>.css`, those URLs resolve to `/assets/files/*.woff2`,
which nothing was serving: every page 404'd on the font and silently fell back to generic
`sans-serif`.

The five `wght-normal` subsets are therefore vendored into `public/assets/files/`, which
Vite copies verbatim into `dist/` so the paths the CSS already asks for resolve. Deleting
them reintroduces the 404 with no build error and no test failure — the only symptom is
the wrong typeface. If a future Vite release starts emitting these assets properly, drop
the vendored copies and confirm with
`docker compose exec -T frontend sh -c 'ls /usr/share/nginx/html/assets/files/'`.

Verify the font actually applies (not merely that the request 200s):

```js
await document.fonts.ready;
document.fonts.check('16px "Geist Variable"'); // must be true
```

---

# Vite template notes

Generic scaffolding documentation from `create-vite`, kept for reference. **This project
uses `@vitejs/plugin-react` (v6), configured in `vite.config.ts`** — the SWC variant is not
installed.

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Oxc](https://oxc.rs)
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/)

## React Compiler

The React Compiler is not enabled here because of its impact on dev & build performance. To add it, see [this documentation](https://react.dev/learn/react-compiler/installation).

## Expanding the ESLint configuration

The snippets below are the upstream template's suggestions and are **not** what this repo
runs. `eslint.config.js` here is not type-aware, and the lint baseline is dirty repo-wide —
`npm run typecheck` is the gate, not `npm run lint`.

If you are developing a production application, we recommend updating the configuration to enable type-aware lint rules:

```js
export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      // Other configs...

      // Remove tseslint.configs.recommended and replace with this
      tseslint.configs.recommendedTypeChecked,
      // Alternatively, use this for stricter rules
      tseslint.configs.strictTypeChecked,
      // Optionally, add this for stylistic rules
      tseslint.configs.stylisticTypeChecked,

      // Other configs...
    ],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.node.json', './tsconfig.app.json'],
        tsconfigRootDir: import.meta.dirname,
      },
      // other options...
    },
  },
])
```

You can also install [eslint-plugin-react-x](https://github.com/Rel1cx/eslint-react/tree/main/packages/plugins/eslint-plugin-react-x) and [eslint-plugin-react-dom](https://github.com/Rel1cx/eslint-react/tree/main/packages/plugins/eslint-plugin-react-dom) for React-specific lint rules:

```js
// eslint.config.js
import reactX from 'eslint-plugin-react-x'
import reactDom from 'eslint-plugin-react-dom'

export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      // Other configs...
      // Enable lint rules for React
      reactX.configs['recommended-typescript'],
      // Enable lint rules for React DOM
      reactDom.configs.recommended,
    ],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.node.json', './tsconfig.app.json'],
        tsconfigRootDir: import.meta.dirname,
      },
      // other options...
    },
  },
])
```
