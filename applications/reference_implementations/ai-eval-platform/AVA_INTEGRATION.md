# AVA Integration Notes — ai-eval-platform

This file documents the delta applied to the upstream `ai-eval-platform` tree so it
can deploy through the AVA Control Plane pipeline **and** be gated by the AVA FSI
SSO handoff mechanism. The upstream project is otherwise unchanged — standalone
`./scripts/deploy.sh` keeps working exactly as it did.

## What was added

| File | Purpose |
|---|---|
| `jwt_auth_function.js` | AVA edge auth CloudFront Function (copied verbatim from `case-management/jwt_auth_function.js`). HMAC-verifies `?ava_token=` on the bootstrap hop, sets the `ava_session` cookie, verifies the cookie on subsequent hops, 302s to the AVA login URL on failure, and does the SPA extensionless → `/index.html` rewrite. |
| `api/ava_sso_authorizer.py` | HTTP API Lambda authorizer. HMAC-verifies the handoff token on every `/api/*` request. Exempts `/api/health`, `/health`, and `OPTIONS` so health probes and CORS preflights keep working. |
| `dashboard/src/services/avaSso.ts` | Browser helper: reads the `ava_session` cookie and returns `{ Authorization: 'Bearer <token>' }` for `fetch` headers. |
| `buildspec.yml` | Thin delegator buildspec for AVA CodeBuild — mirrors `sales-recommend/buildspec.yml`, forwards `ACTION=deploy|destroy`, writes outputs to `/tmp/outputs.json`. |
| `template.json` | AVA catalog manifest (id, parameters, outputs, tags). |
| `deployment-config.json` | AVA pipeline manifest (engine=cdk, outputs schema, prerequisites, SSO wiring). |

## What was changed (minimal)

| File | Change |
|---|---|
| `cdk/bin/app.ts` | Reads `avaFsiAppSigningSecret` + `avaUiLoginUrl` from CDK context or env; passes them to `ApiStack` + `DashboardStack`; when SSO is active, widens WAF to `0.0.0.0/0 + ::/0` (AVA SSO becomes the gate). |
| `cdk/lib/dashboard-stack.ts` | New props `avaFsiAppSigningSecret` + `avaUiLoginUrl`. When set, replaces the inline SPA-routing CF Function with `jwt_auth_function.js` (secret and login URL substituted at synth, `cloudfront-js-2.0` runtime). When unset, keeps the original inline SPA function unchanged. |
| `cdk/lib/api-stack.ts` | New prop `avaFsiAppSigningSecret`. When set, provisions `${project}/ava/signing-secret` in Secrets Manager, builds `AvaSsoAuthorizerFn` from `ava_sso_authorizer.py`, and attaches it as an `HttpLambdaAuthorizer` on the catch-all `/{proxy+}` route. Existing `X-Origin-Verify` gate is preserved (defense in depth). |
| `scripts/deploy.sh` | When `AVA_FSI_APP_SIGNING_SECRET` / `AVA_UI_LOGIN_URL` are in env, forwards them to CDK as `-c` context. No change otherwise. |
| `dashboard/src/utils/api.js` | Imports `avaAuthHeaders` from `../services/avaSso` and spreads it into every `fetch` call. No-op (empty headers) when the cookie is absent. |
| `api/ava_sso_authorizer.py` | Added `/api/health`, `/health`, and `OPTIONS` short-circuit so the authorizer never rejects health probes or preflights. |

## Secret flow

```
AVA Control Plane  →  Secrets Manager (shared)  →  CodeBuild env
                                                      │
                                                      ├─ AVA_FSI_APP_SIGNING_SECRET
                                                      └─ AVA_UI_LOGIN_URL
                                                      │
                                            scripts/deploy.sh
                                                      │
                                   npx cdk deploy -c avaFsiAppSigningSecret=…
                                                   -c avaUiLoginUrl=…
                                                      │
                               ┌──────────────────────┼──────────────────────┐
                               ▼                                             ▼
            DashboardStack: baked into                       ApiStack: stored in SM at
            jwt_auth_function.js at synth                    ${project}/ava/signing-secret
                                                             + injected into authorizer env
```

Standalone deploy (no env set) → both stacks fall through to the pre-AVA behavior:
inline SPA-routing function, no API authorizer, WAF IP allowlist as the gate.

## Open the dashboard from AVA

The AVA Control Plane catalog renders the "Open" button on every reference
implementation. It calls `openFsiApp(dashboard_url)` from
`platform/control_plane/frontend/src/lib/fsiAppLink.ts`, which asks the AVA backend
to mint an HMAC handoff token (RS256-verified against the caller's Cognito id_token)
and appends `?ava_token=<blob>` to the URL. The CloudFront Function in
`dashboard-stack.ts` verifies the blob and lands the user on the SPA without a
second login.
