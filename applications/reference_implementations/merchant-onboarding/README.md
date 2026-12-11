# Merchant Onboarding

Merchant KYB onboarding workflow: a React console over an API Gateway + Lambda backend
that stores applications in DynamoDB, runs Amazon Textract OCR on uploaded documents,
asks Claude on Amazon Bedrock to assess each document and each company, and tracks a
seven-stage human-in-the-loop approval chain.

> **Read this section before demoing.** The seven-stage workflow is a **status-tracking
> UI over a single DynamoDB record**, not an orchestrated backend workflow. Three of the
> seven stages render hardcoded content, the fraud score is synthesized in the browser,
> and the Bedrock Agent in this repository is never deployed. The "Not implemented"
> section below is itemized with file and line references. The parts that genuinely call
> AWS are document upload + Textract + Bedrock document analysis, the company analysis
> endpoint, and the sanctions lookup against a third-party API.

## What is actually deployed

Two CDK stacks, both instantiated in `infrastructure/app.py`:

| Stack | Creates |
|---|---|
| `<project>-core` (`onboarding_stack.py`) | 3 DynamoDB tables, 1 S3 document bucket, 1 Lambda, 1 API Gateway REST API with an `ANY /{proxy+}` passthrough |
| `<project>-frontend` (`frontend_stack.py`) | S3 hosting bucket (public access blocked), CloudFront distribution with Origin Access Control, a `BucketDeployment` of `frontend/dist`, and an optional CloudFront Function for AVA SSO |

A third stack file, `bedrock_agent_stack.py`, exists and is **not instantiated** — see
"The Bedrock Agent path is not deployed".

### Architecture

```
Browser
  └─ CloudFront (OAC, CACHING_DISABLED, SPA 403/404 -> /index.html)
       ├─ [optional] CloudFront Function: AVA SSO HMAC gate (jwt_auth_function.js)
       └─ S3 hosting bucket  <- frontend/dist + a generated config.json

Browser --(fetch/axios, no auth header)--> API Gateway (CORS *)
       └─ ANY /{proxy+} -> Lambda  backend/index.py  (python3.12, 256 MB, 30 s)
             ├─ DynamoDB  <project>-customers        (PK: id)
             ├─ S3        <project>-docs-<account>   (documents)
             ├─ Textract  DetectDocumentText
             ├─ Bedrock   InvokeModel (Claude Sonnet 4.5)
             └─ HTTPS     api.sanctions.network  (third party, unauthenticated)
```

The document bucket name is `f"{project_name}-docs-{self.account}"`, so the AWS account
id appears in the bucket name (for example `merchant-onboarding-docs-123456789012`). The
frontend bucket follows the same pattern.

### Data stores

`onboarding_stack.py` creates three tables; **the Lambda reads only the first**:

| Table | Key | Used by the code? |
|---|---|---|
| `<project>-customers` | `id` (S) | Yes. Every endpoint. Passed as `DYNAMODB_TABLE`. |
| `<project>-doc-processing` | `processing_id` (S), plus 4 GSIs (`filename-index`, `status-index`, `customer-id-index`, `customer-document-index`) | **No.** Passed as `DOCUMENT_PROCESSING_TABLE`; `index.py` never reads that variable. |
| `<project>-insights` | `customer_id` (S) | **No.** Passed as `CUSTOMER_INSIGHTS_TABLE`; never read. |

Everything lives on the single customers item: the ten document flags are stored as ten
flat `Y`/`N` attributes, each confidence score as `<doc_type>_confidence_score`, and the
whole seven-stage workflow as a nested `stage_status` map.

## Project structure

```
merchant-onboarding/
├── template.json                  # AVA catalog manifest
├── deploy.sh / destroy.sh         # CodeBuild-facing deploy + teardown
├── deployment-config.json         # {"deploymentId": "merchant-onboarding"}
├── backend/
│   ├── index.py                   # THE DEPLOYED HANDLER (531 lines)
│   ├── lambda_function.py         # UNUSED alternative API (338 lines) - see below
│   └── requirements.txt           # boto3, botocore
├── agents/                        # Bedrock Agent assets - NOT DEPLOYED
│   ├── action_groups/document_processor.py
│   ├── action_groups/compliance_checker.py
│   └── prompts/system_prompt.txt
├── infrastructure/
│   ├── app.py                     # instantiates core + frontend only
│   ├── cdk.json
│   ├── requirements.txt           # aws-cdk-lib, constructs
│   └── merchant_onboarding/
│       ├── onboarding_stack.py
│       ├── frontend_stack.py
│       ├── bedrock_agent_stack.py # never instantiated
│       └── jwt_auth_function.js   # CloudFront Function, AVA SSO
└── frontend/                      # Vite + React 18 + MUI 5
    ├── vite.config.js             # esbuild jsx loader for .js files
    ├── index.html                 # the real Vite entry
    ├── public/config.json         # runtime config, TRACKED IN GIT
    ├── public/index.html          # stale CRA template, still shipped
    └── src/
        ├── App.js                 # 2 routes: / and /customer/:id
        ├── auth.js                # Amplify v6 Cognito, disabled by default
        ├── config.js              # sync XHR load of /config.json
        ├── services/api.js        # 17 functions, 8 reach the network
        ├── services/uploadService.js
        ├── utils/helpers.js
        └── components/            # Dashboard, CustomerDetail, OnboardingTracker,
                                   # NewCustomerForm, ConfigManager*, ConfigTest*
                                   # (* unreachable, no route)
```

## API surface (`backend/index.py`)

API Gateway proxies everything to one handler which routes on substring matches against
`event['path']`. CORS is `Access-Control-Allow-Origin: *`. **There is no authorizer and
no credential check of any kind on any route.**

| Method | Path | What it does |
|---|---|---|
| GET | `/health` | Counts rows in the customers table. `queue_length` and `active_tasks` are hardcoded `0`. |
| GET | `/admin/customers` | Full table `scan`. No pagination. |
| POST | `/customers` | Creates a customer. Generates the id as 8 characters from `random.choices(ascii_uppercase + digits)` with **no uniqueness check**. Flattens the documents map into individual attributes and seeds `stage_status`. |
| GET | `/{...}/status` | Gets one customer and re-nests the document flags. With no id it falls through to a full table scan returning `all_data`. |
| GET | `/{...}/documents` | **Stub.** Verifies the customer exists, then always returns `{"documents": []}`. |
| GET | `/{...}/notifications` | **Stub.** Always returns `{"notifications": []}`. |
| POST | `/customers/{id}/upload` | The real work. Decodes a base64 `fileData` body, puts it to S3 at `{customer_id}/{doc_type}/{filename}`, runs Textract `detect_document_text`, averages WORD-block confidence, sends the extracted text to Claude Sonnet 4.5 for a validity/key-fields/concerns/completeness verdict, then sets the document flag to `Y` and writes `<doc_type>_confidence_score`. |
| GET | `/{...}/stage-status` | Returns the `stage_status` map. |
| POST | `/{...}/stage-status` | Writes one stage's `status` and `ai_insight`. This is the only workflow mutation the backend offers. |
| GET | `/company/analyze?name=` | Asks Claude Sonnet 4.5 for company type, business model, what they sell, industry insights and a risk assessment; strips markdown fences and validates the JSON parses. |
| GET | `/sanctions/check?name=` | `GET https://api.sanctions.network/rpc/search_sanctions?name=<name>` with no credentials, then asks Claude to summarize the result into risk level / findings / recommendations / compliance notes. |
| GET | `/admin/queue-status` | **Stub.** Always `{"queue_length": 0, "active_tasks": 0, "recent_tasks": []}`. |

IAM granted to the handler: read/write on all three tables, read/write on the document
bucket, `bedrock:InvokeModel` on `*`, and `textract:DetectDocumentText` +
`textract:AnalyzeDocument` on `*`. `AnalyzeDocument` is granted but never called.

### `backend/lambda_function.py` is dead code

A second, complete 338-line handler sits in the same directory. It implements a different
and incompatible API — `/merchants` instead of `/customers`, three tables
(`CUSTOMERS_TABLE` / `DOCUMENTS_TABLE` / `WORKFLOW_TABLE`) whose names match nothing the
CDK creates, a four-stage approval state machine, and `bedrock-agent-runtime.invoke_agent`
rather than direct model calls. **Nothing references `lambda_function`** — the CDK sets
`handler="index.lambda_handler"`. Because `Code.from_asset("../backend")` bundles the
whole directory, this file ships inside the deployed Lambda package but is never
imported. Read `index.py` for what the deployed API does.

## The Bedrock Agent path is not deployed

`agents/` and `infrastructure/merchant_onboarding/bedrock_agent_stack.py` describe a
Bedrock Agent with two action groups (`DocumentProcessor`, `ComplianceChecker`), full
OpenAPI schemas, and a human-in-the-loop system prompt. None of it runs:

- **`app.py` never instantiates `BedrockAgentStack`.** It constructs only
  `OnboardingStack` and `FrontendStack`, so `cdk deploy --all` cannot create the agent,
  the two action-group Lambdas, or the Bedrock execution role.
- Even if it were instantiated, `compliance_checker.py` reads `SANCTIONS_API_KEY` from the
  environment and the stack passes `environment={}` for that function. With no key,
  `check_sanctions` returns `{"screened": false, "warning": "SANCTIONS_API_KEY not
  configured - using mock response", "hits": [], "riskLevel": "UNKNOWN"}`. The sanctions
  action group can never screen anything.
- `deploy.sh` does read a `sanctions_api_key` parameter and store it in SSM at
  `/<project>/sanctions-api-key`, but **nothing reads that parameter**, and
  `sanctions_api_key` is not among the parameters `template.json` declares, so the
  control plane never collects it.
- `validate_document_type` returns `valid: True` on every input, including the
  unrecognized case.
- `assess_fraud_risk` falls back to a fabricated `{"riskLevel": "MEDIUM", "riskScore":
  50}` whenever the model's reply is not valid JSON, and `validate_compliance` defaults a
  missing `riskScore` to `50`. Both would feed a decision as if measured.
- Model ids differ across the four call sites: `index.py` and `document_processor.py` use
  `us.anthropic.claude-sonnet-4-5-20250929-v1:0`; `compliance_checker.py` and
  `bedrock_agent_stack.py` use `us.anthropic.claude-sonnet-4-20250514-v1:0`.

## Frontend

Vite 5 + React 18 + MUI 5 + `@mui/x-data-grid`, with `aws-amplify` v6 for the optional
Cognito path. `npm run build` emits `dist/`, which is what `frontend_stack.py` uploads.
The tree still carries un-migrated Create React App scaffolding: `public/index.html` with
`%PUBLIC_URL%` placeholders (shipped verbatim into `dist/`), `reportWebVitals.js`
(imported but called with no callback, so it is a permanent no-op), `setupTests.js` and
`App.test.js` (both import packages that are not in `package.json`), and `logo.svg`.
`vite.config.js` documents the migration itself: it forces the esbuild JSX loader over
`src/**/*.js`.

**Runtime config.** `src/config.js` loads `/config.json` with a *synchronous*
`XMLHttpRequest` at module evaluation and throws `"Application cannot start without
config.json"` if it fails. `frontend_stack.py` overwrites the file at deploy time with
the real API URL via `s3deploy.Source.data`. The committed `public/config.json` has an
empty `API_BASE_URL` and no `AUTH` block, so a local `npm start` against it will resolve
every request against the page origin and will not prompt for login.

**Auth.** `src/auth.js` is real Amplify Cognito wiring, not a stub, but it short-circuits
when `config.AUTH.USER_POOL_ID` is absent and then returns a hardcoded
`{username: 'guest'}`. Crucially, **no component ever calls `getSession()`**, `api.js`
registers no auth request interceptor, and `uploadService.js` sends no `Authorization`
header — so even a fully configured Cognito pool would not put a token on any API
request. The API is consumed anonymously in every configuration.

**Screens.** Two routes only (`App.js`): `/` renders `Dashboard` (stat cards + a DataGrid
of merchants), `/customer/:id` renders `CustomerDetail` (customer card, GenAI
recommendations panel, the `OnboardingTracker` stepper, a mandatory-documents grid, and a
confidence-score grid). `ConfigManager` and `ConfigTest` have no route and are imported
nowhere.

**Upload path.** `uploadService.js` base64-encodes the file in the browser with
`FileReader.readAsDataURL` and POSTs `{fileData: "<base64>"}` as JSON, passing the
filename and document type in `x-filename` and `x-document-type` headers. It uses raw
`fetch`, bypassing the axios instance, so there is no timeout and no logging. Base64
inflates the payload about 33%, which puts the effective ceiling at the API Gateway 10 MB
request limit; no size validation exists anywhere in the client.

## Deploy

`deploy.sh` is written for the AVA CodeBuild environment but runs standalone. It reads
`aws_region`, `project_name` and `sanctions_api_key` from a `deploy.auto.tfvars.json` if
one is present, upgrades Node to 22 when the host has less than 20, installs the latest
CDK CLI globally, bootstraps, builds the frontend, deploys both stacks, then collects the
CloudFormation outputs and writes them into the control plane's deployments table.

```bash
./deploy.sh
```

Manual equivalent:

```bash
cd frontend && npm install --legacy-peer-deps && npm run build && cd ..
cd infrastructure
pip3 install -r requirements.txt
npx cdk bootstrap "aws://<account>/<region>"
npx cdk deploy --all --require-approval never \
  --context project_name=merchant-onboarding \
  --context aws_region=us-east-2
```

### Prerequisites

- AWS credentials, Node.js 20+, Python 3, AWS CDK v2.
- **Amazon Bedrock model access for `us.anthropic.claude-sonnet-4-5-20250929-v1:0`** in
  the target region. Without it, document analysis and `/company/analyze` return their
  error paths.
- Outbound HTTPS to `api.sanctions.network` from the Lambda for `/sanctions/check`. The
  Lambda is not in a VPC, so it has internet egress by default.
- Default region is `us-east-2`; `template.json` restricts `aws_region` to
  `us-east-1`, `us-east-2`, `us-west-2`.

### Optional AVA SSO

Set `AVA_FSI_APP_SIGNING_SECRET` (and `AVA_UI_LOGIN_URL`) in the deploy environment to
attach `jwt_auth_function.js` as a CloudFront viewer-request function. It HMAC-verifies a
short-lived handoff token minted by the AVA backend, accepts a `?ava_token=` bootstrap
that it converts into an `ava_session` cookie, and performs the SPA rewrite for
extensionless paths. Leaving the variable unset deploys the distribution with no gate and
no SPA-rewrite function (the 403/404 error responses cover deep links instead).

## Teardown

```bash
./destroy.sh
```

Runs `cdk destroy --all --force` and deletes the SSM parameter. Both buckets are
`auto_delete_objects=True` with `RemovalPolicy.DESTROY`, and all three tables are
`RemovalPolicy.DESTROY`, so **teardown is unrecoverable**: uploaded merchant documents and
every application record are deleted with the stacks.

## Not implemented

Itemized so a demo is not built on top of it. Every entry was read in the file named.

### Stages that render assertions nothing produced

1. **`account_creation` is entirely static** (`OnboardingTracker.js:2015-2082`). The
   dialog states "System account has been successfully created and communication has been
   sent to the email address on file", then lists three always-green items including
   "Communication Sent / Email sent to {email} with provisioning instructions". **No
   account is created and no email is sent anywhere in this codebase.** Approve and Reject
   only write `stage_status`. `api.js:113` defines a `triggerAccountCreation` endpoint; it
   is never called, and the backend has no such route.
2. **`human_approval_3`'s "Final Review Checklist" is three hardcoded green checks**
   (`OnboardingTracker.js:1461-1520`) — "All Documents Verified", "Compliance Approved",
   "Account Setup Complete" — with no backing data, plus an "Activation Summary" asserting
   "All Stages Complete" while the stage is still awaiting approval. The button reads
   "Activate Customer Account" but only writes two `stage_status` keys.
3. **`ocr_processing`'s "Processing Details" card is two hardcoded list items**
   (`OnboardingTracker.js:1000-1026`), one with a permanently green check. The handler
   behind that stage is named `runOCRProcessing` but performs no OCR — it calls
   `/company/analyze`, and its own success toast says "Name check completed successfully".
4. **`human_approval_1` can auto-approve with no human**
   (`OnboardingTracker.js:261-265, 766-798`). If every uploaded document scores 75 or
   above, the client skips the dialog and POSTs `human_approval_1 -> completed` plus
   `compliance_check -> active` on the click that was meant to open the review.

### Fabricated or client-side values presented as data

5. **The fraud risk assessment is synthetic** (`api.js:362-410`, self-labelled "Simulate
   fraud risk assessment"). `businessAge` is the literal `5`, IP reputation is the literal
   string "Clean IP address" (+25), velocity risk is "Normal transaction patterns" (+25),
   and only the email domain is inspected. The score is therefore always 80 or 100, and
   `score >= 71` is classified "High" — so **every merchant is permanently High Risk**,
   `isLowRisk` (`score <= 40`) is never true, and the compliance panel's
   `fraud?.score > 70` gate always fires. The scale is also inverted against its own
   labels: better inputs produce a higher, worse-sounding score. The four rows render an
   unconditional green check icon regardless of value
   (`OnboardingTracker.js:1904-1931`).
6. **The compliance score is client-side arithmetic** (`api.js:237-359`), not a backend
   check. `validateCompliance` never touches the network: it awards 25 points for each of
   four hardcoded document types whose `*_confidence_score` is at least 75, and reports
   compliant at 75.
7. **"Rejected: 0" is a hardcoded string** (`CustomerDetail.js:1024`) sitting beside
   three computed counters. There is no document-rejection concept in the data model at
   all.
8. **Document filenames and per-document upload dates are synthesized**
   (`CustomerDetail.js:437-438, 531-532, 554-555`). The filename is built as
   `"<Display Name>.pdf"` and the "upload date" is the record's `last_updated`; both are
   then rendered as if the backend returned them. The real uploaded filename is written to
   S3 but never stored in DynamoDB or read back.
9. **Company names and application IDs are invented client-side**
   (`helpers.js:187-205`). `generateCompanyName` returns `"<Word> <Word> & Co."` or
   `"<name> Enterprises"` when `company_name` is absent; `generateApplicationId` returns
   `APP-` plus the first 8 characters of the id. Neither is a backend field, and both are
   rendered as authoritative columns.
10. **Progress percentage is recomputed in the browser**
    (`OnboardingTracker.js:185-204`). The `progressPercentage` prop carrying the backend's
    `customer.progress_percentage` is accepted and then never used; the displayed figure
    counts `completed` entries against the UI's own list of 7 stages.
11. **Textract failure fabricates a confidence score.** `index.py:317-319` catches any
    Textract exception and sets `confidence_score = 50` with the comment "fallback so
    frontend shows the document". A failed OCR is stored and rendered as a measured 50.
12. **The OFAC error path invents a hit** (`api.js:197-223`). If the request fails and the
    company name contains any of `blocked`, `sanctioned`, `banned`, `restricted`,
    `suspicious`, the client synthesizes a sanctions record with `id: 'fallback-1'`,
    `source: 'fallback'` and a fresh `new Date()` timestamp.
13. **The OFAC panel's subtitle claims three sources** — "US OFAC SDN List, UN Security
    Council, and EU Financial Sanctions" (`OnboardingTracker.js:1579`) — which is a static
    string, not a property of the single third-party call behind it.

### Missing capability

14. **6 of the 10 "mandatory" documents are not implemented.**
    `helpers.js:319-339` declares ten; `CustomerDetail.js:63-68` allows only four to be
    uploaded (`business_license`, `void_business_check`, `government_id`,
    `bank_statement`) and `:626-636` greys the other six out, relabelled "Not Required".
    The quick-stats "Total Documents" counter therefore cannot exceed 4 even though the
    grid below lists 10.
15. **OCR completion is decided and written by the browser**
    (`CustomerDetail.js:71-133`, duplicated at `:277-321`). A `useEffect` inspects the four
    confidence scores and POSTs `ocr_processing -> completed` itself. At `:307-319` the
    catch block marks it completed in local state **even when the API call failed** —
    comment: "Even if API call fails, update local state for better UX".
16. **A "Force Complete OCR" developer override ships in the UI**
    (`CustomerDetail.js:1320-1351`). With documents missing it sets a red warning banner
    and then forces the status anyway. No permission check.
17. **No authentication on any path.** No API Gateway authorizer, CORS `*`, no token ever
    attached client-side (see "Auth" above). Any caller who knows the API URL can scan
    every merchant record via `GET /admin/customers`.
18. **No tests of any kind.** No `test` script, no runner, no jest/vitest dependency.
    `App.test.js` is the unmodified CRA default asserting on the text "learn react", which
    does not exist in this app. `ConfigTest.js` is not a test — it is an unreachable
    component rendering three static strings. There are no Python tests either.
19. **9 of the 17 `api.js` functions are dead code** — `getCustomerDocuments`,
    `getCustomerNotifications`, `resubmitDocument`, `triggerComplianceCheck`,
    `triggerAccountCreation`, `approveStage`, and all three `systemAPI` methods
    (`/health`, `/admin/queue-status`, `/admin/notifications`). Several have no backend
    route at all.
20. **`ConfigManager` cannot save in production.** It attempts
    `fetch('/config.json', {method: 'PUT'})` against a static S3 object
    (`ConfigManager.js:83-89`), and its `reloadApiConfig()` dependency throws because
    `api.js:29` uses a CommonJS `require` inside an ESM module. It is unreachable anyway.
21. **`ENABLE_API_CALLS` and `DEV_SETTINGS.LOG_API_CALLS` do nothing.** Both are read only
    by the unreachable `ConfigManager`; `api.js` never checks either and its interceptors
    log unconditionally.
22. **Dashboard stat cards look like filters but are not.** Each `onClick` is a bare
    `console.log` (`Dashboard.js:343, 357, 371, 385`).
23. **Every merchant is created with `id: "N/A"`.** `NewCustomerForm.js:66` calls
    `generateApplicationId()` with no argument and `helpers.js:203` returns `'N/A'` for a
    falsy input; that value is both displayed as the "Auto-generated" Application ID and
    POSTed as the record `id`. The backend then overwrites it with its own 8-character
    random id, so the form's displayed ID never matches the stored one.
24. **No pagination, error boundary, retry, or upload size validation.** `/admin/customers`
    is an unbounded table scan rendered in full.
25. **Debug output ships to production.** `OnboardingTracker.js:242-253` and several
    `CustomerDetail.js` render-path helpers log full customer objects — including merchant
    email, phone and document flags — to the browser console on every render, and
    `OnboardingTracker.js:1813-1823` renders a raw document-flag dump as visible UI.
    Several success messages are routed through the `error` state and rendered in a red
    `Alert severity="error"` (`OnboardingTracker.js:430, 478, 612, 789`).
26. **`frontend/public/config.json` is tracked in git, not ignored.** Neither
    `.gitignore` covers it. The documented operator workflow is to edit this file with a
    real API Gateway URL and real Cognito pool, client and identity pool ids, which would
    commit them. (Its history holds only the empty-URL placeholder; nothing real has been
    committed.)
27. **Two Amazon-internal identifiers are hardcoded in a customer-facing reference
    implementation**: the federated provider name `AmazonFederate` (`auth.js:24, 53`) and
    the button label "Sign In with Midway" (`App.js:92`).
28. **`recharts` is declared as a dependency and imported nowhere.**
29. **`frontend_stack.py`'s module docstring is stale** — it says it deploys
    "`../frontend/build` (CRA output)" while the code uploads `../frontend/dist` (the Vite
    output, which is correct).

## Where this README disagrees with `template.json`

The manifest overstates the implementation on three counts. The code is what deploys.

| `template.json` says | The files say |
|---|---|
| `frameworks: [{id: "strands", name: "Strands Agents SDK", path: "agents"}]` | **There is no Strands code.** The only occurrences of the string "strands" in this directory are those three manifest lines. `agents/` holds two plain Bedrock Agent action-group Lambda handlers and a prompt file, and nothing imports `strands`. |
| "multi-agent workflow: DocumentProcessor, ComplianceChecker, **AccountProvisioner**" | There is **no AccountProvisioner** anywhere — the name appears only in that manifest string. There are two action groups, and neither is deployed (see above). |
| outputs include `user_pool_id` — "Cognito User Pool ID for admin authentication" | **No Cognito User Pool is created by either stack.** No `aws_cognito_*` or `aws_cdk.aws_cognito` construct exists in `infrastructure/`. The client-side Cognito code expects a pool supplied externally through `config.json`. |
| "Reduces onboarding time from 5-7 days to 1-2 days" | An unmeasured marketing claim. Nothing in this repository measures cycle time, and there is no baseline or telemetry to derive it from. |
| `deployment_patterns[0].description`: "Multi-stack CDK deployment (Onboarding API + Bedrock Agent + React Frontend)" | Two stacks deploy. The Bedrock Agent stack is not instantiated in `app.py`. |

One further catalog note: the index table in
[`applications/reference_implementations/README.md`](../README.md) lists 6 of the 9
reference implementations and does not include this one (nor `agentcore-in-a-box` or
`sales-recommend`).

## Related

- [Reference Implementations](../README.md) — the index for this directory
- [Case Management](../case-management/README.md) — the serverless fraud counterpart,
  same single-page-app-over-Lambda shape with a `public/config.json` runtime config
- [Payments Fraud](../payments-fraud/README.md) — what a genuinely Strands-based
  multi-agent reference implementation in this directory looks like
