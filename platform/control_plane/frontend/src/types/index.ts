export interface ProjectCreate {
  project_name: string;
  framework: "langraph" | "strands";
  iac_type: "terraform" | "cdk" | "cloudformation";
  langfuse_server_id?: string;
  aws_region: string;
  tags?: Record<string, string>;
}

export interface ProjectResponse {
  id: string;
  project_name: string;
  framework: string;
  template_name: string;
  iac_type: string;
  aws_region: string;
  tags?: Record<string, string>;
  langfuse_server_id?: string;
  s3_url: string;
  /**
   * When the presigned `s3_url` stops being honoured (ISO 8601), when that is MEASURED.
   *
   * `null` IS THE CONTRACT, not an edge case. The backend declares it
   * `Optional[str]` (`backend/src/schemas/project.py`, `ProjectResponse.expires_at`) and
   * the column is nullable on purpose (`backend/src/models/project.py`); on the ambient
   * credential path `core.aws_clients.presign_lifetime()` returns `expires_at=None`
   * because S3 stops accepting a presigned URL when the credentials that signed it
   * expire, and this backend cannot measure when that is. `docker-compose.yaml`
   * bind-mounts `~/.aws`, so null is the COMMON local case rather than a rare one.
   *
   * This was typed `string` — required and non-nullable — which made the type lie about
   * the wire and let `new Date(project.expires_at).toLocaleString()` compile. `new
   * Date(null)` is the Unix epoch, so the UI rendered `1/1/1970` under the label
   * "Download Link Expires": a date nobody measured, presented as a measurement.
   *
   * Null means UNMEASURED. It does not mean "never expires" (reassuring and false) and it
   * does not mean "expired" (alarming and false). Exclude it; never substitute a value,
   * so no `||` or `??` on this field.
   */
  expires_at: string | null;
  created_by: string;
  created_at: string;
}

export interface LangfuseServer {
  id: string;
  name: string;
  endpoint: string;
  region: string;
  public_key: string;
  secret_name?: string;
  secret_key_field?: string;
  status: "active" | "inactive" | "maintenance";
  created_at: string;
  updated_at: string;
}

export interface LangfuseServerCreate {
  name: string;
  endpoint: string;
  region: string;
  public_key: string;
  secret_name?: string;
  secret_key_field?: string;
  status?: "active" | "inactive" | "maintenance";
}

export interface ApiError {
  detail: string;
  error?: string;
}

// Template Catalog Types
export interface Framework {
  id: string;
  name: string;
  description: string;
  path: string;
}

export interface DeploymentPattern {
  id: string;
  name: string;
  description: string;
  path: string;
  disabled?: boolean;
}

export interface Parameter {
  name: string;
  description: string;
  type: string;
  required: boolean;
  default?: any;
  minimum?: number;
  maximum?: number;
  input_type?: "text" | "email" | "password";
}

export interface Template {
  id: string;
  name: string;
  description: string;
  version: string;
  // Nullable because the backend no longer invents one. TemplateMetadata.tier used to
  // default to "module" — a tier no template declares — so the 9 reference
  // implementations arrived carrying a tier they never asserted. They now arrive as null,
  // and every reader must handle the absence rather than substituting a plausible value.
  tier?: string | null;
  category: string;
  iac_options: string[];
  // Empty object means the template declared nothing, which is NOT the same as declaring
  // all four false. Render it as undeclared, not as four denials.
  includes: { infra?: boolean; agent_code?: boolean; ui?: boolean; tests?: boolean };
  tags: string[];
  aws_services: string[];
  frameworks_list: string[];
  built_with: string[];
  resources?: { name: string; description: string }[];
  parameters?: {
    name: string;
    type: string;
    required: boolean;
    description: string;
    default?: string;
  }[];
  pattern_description?: string;
  learn_more?: { title: string; url: string }[];
  // Legacy fields (used by BootstrapForm and DeploymentCreate)
  pattern_type?: string;
  frameworks?: Framework[];
  deployment_patterns?: DeploymentPattern[];
  type?: string;
  dependencies?: string[];
}

export interface TemplateStats {
  total_templates: number;
  /** Only tiers a template actually declared. */
  tiers: Record<string, number>;
  /** Templates that declare no tier. sum(tiers) + tiers_undeclared === total_templates. */
  tiers_undeclared?: number;
  categories: Record<string, number>;
  frameworks: string[];
  iac_options: string[];
}

export interface BootstrapRequest {
  template_id: string;
  project_name: string;
  parameters: Record<string, any>;
  framework_id: string;
  deployment_pattern_id: string;
}

// Deployment Types
export type DeploymentStatus =
  | "pending"
  | "validating"
  | "packaging"
  | "deploying"
  | "verifying"
  | "deployed"
  | "destroying"
  | "destroyed"
  | "packaged"
  | "delivered"
  | "failed"
  | "rolled_back";

export interface StatusHistoryEntry {
  status: string;
  timestamp: string;
  message?: string;
}

export interface DeploymentCreate {
  deployment_name: string;
  template_id: string;
  iac_type: string;
  framework_id?: string;
  aws_region: string;
  parameters: Record<string, any>;
  target_account_id?: string;
  target_role_arn?: string;
  /**
   * Registered-use-case scope anchor (`uc-<10 lowercase hex>`, minted by
   * `backend/src/models/prioritization.py`). This is the join key that makes a deploy
   * countable as evidence for an initiative rather than only evidence about a template.
   *
   * OPTIONAL AND SPARSE ON THE WIRE, and the two are not the same thing. The backend
   * validator (`normalize_scope_use_case_id`, `backend/src/models/deployment.py:69`) raises
   * ValueError for any string that is not a `uc-` id, so sending `''` 422s the whole
   * deploy — a blank picker would take the deployment down rather than leave it
   * unattributed. The storage layer is sparse for the same reason at the far end
   * (`DeploymentService._to_item` pops the attribute when unset, so an unattributed deploy
   * writes no attribute at all instead of a DynamoDB NULL).
   *
   * So a writer must OMIT the key, never blank it. Build the body with
   * `...(scope ? { scope_use_case_id: scope } : {})` — see `deploymentCreatePayload` in
   * `components/DeploymentCreate.tsx`, which is the only producer of this field, and do
   * NOT carry it in the wizard's `form` state where an empty default would be posted
   * verbatim.
   */
  scope_use_case_id?: string;
}

export interface Deployment {
  deployment_id: string;
  deployment_name: string;
  template_id: string;
  iac_type: string;
  framework_id?: string;
  /**
   * MASKED at the response boundary (`backend/src/models/deployment.py`,
   * `DeploymentResponse`). Arrives as `************`, never as the twelve digits — the
   * backend keeps the real id internally because CodeBuild needs it, and does not publish
   * it. Display only; do not build an ARN, bucket name or console URL from this.
   *
   * `null` IS THE POINT: it means the deployment record never resolved an account, which
   * is a different fact from "the account is twelve asterisks". An unmeasured input is
   * excluded rather than defaulted, so render it as an explicit placeholder — and use
   * `??`, not `||`, so a legitimately masked value is never mistaken for absence.
   */
  aws_account: string | null;
  aws_region: string;
  s3_bucket: string;
  s3_key?: string;
  status: DeploymentStatus;
  status_history: StatusHistoryEntry[];
  error_message?: string;
  failed_stage?: string;
  /**
   * MASKED to the execution's resource tail by the same boundary, so this is NOT an ARN
   * despite the name. Safe to test for presence (that is all any consumer does today);
   * not safe to pass to an AWS API or to interpolate into one.
   */
  execution_arn?: string | null;
  build_id?: string;
  outputs?: Record<string, string>;
  parameters?: Record<string, string>;
  /** Masked on the way back out. Send the real value on create; never read it back. */
  target_account_id?: string | null;
  /** Masked to the role name on the way back out. Send the real ARN on create. */
  target_role_arn?: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface DeploymentStatusResponse {
  deployment_id: string;
  status: DeploymentStatus;
  status_history: StatusHistoryEntry[];
  outputs: Record<string, string>;
  failed_stage?: string;
  error_message?: string;
  build_id?: string;
}

// Application Types
export interface AppAgent {
  id: string;
  name: string;
}

export interface AppUseCase {
  id: string;
  category?: string;
  use_case_name: string;
  name: string;
  description: string;
  application_path: string;
  data_path: string;
  supported_frameworks: string[];
  supported_patterns: string[];
  agents: AppAgent[];
  id_field?: string;
  type_field?: string;
  type_values?: string[];
  test_entities?: string[];
  test_accounts?: string[];
}

export interface TestDeploymentRequest {
  payload: Record<string, any>;
}

export interface TestStartResponse {
  test_id: string;
  status: string;
}

export interface TestDeploymentResponse {
  test_id: string;
  status: string;
  success?: boolean;
  response?: any;
  error?: string;
  output?: string;
  exit_code?: number;
  duration_ms?: number;
}

export interface ScriptTestResponse {
  success: boolean;
  output: string;
  exit_code: number;
  /**
   * `null` when the run reported no duration — `TestDeploymentResponse.duration_ms` is
   * optional on the wire, and a partial poll has not finished timing anything. Both
   * `ResultBlock` and the inline "Duration:" line already guard with `!= null`; this used
   * to be a required `number`, so the adapter coalesced to 0 and those guards could never
   * fire, printing "0ms" for a script nothing had timed. A measured 0 is still a number.
   */
  duration_ms: number | null;
}

export type AppDeploymentStatus = "pending" | "building" | "deploying" | "active" | "failed";

export interface AppDeployment {
  deployment_id: string;
  use_case_id: string;
  use_case_name: string;
  framework: string;
  aws_region: string;
  status: AppDeploymentStatus;
  runtime_arn?: string;
  endpoint?: string;
  created_at: string;
  updated_at: string;
}

// --- Guardrails ---

export type GuardrailFilterStrength = "NONE" | "LOW" | "MEDIUM" | "HIGH";
export type GuardrailFilterType =
  | "HATE"
  | "INSULTS"
  | "SEXUAL"
  | "VIOLENCE"
  | "MISCONDUCT"
  | "PROMPT_ATTACK";
export type GuardrailPiiAction = "BLOCK" | "ANONYMIZE";
export type GuardrailStatus =
  | "draft"
  | "creating"
  | "active"
  | "updating"
  | "failed"
  | "deleting"
  | "deleted";

export interface ContentFilterConfig {
  type: GuardrailFilterType;
  input_strength: GuardrailFilterStrength;
  output_strength: GuardrailFilterStrength;
}

export interface DeniedTopic {
  name: string;
  definition: string;
  examples: string[];
}

export interface PiiEntityConfig {
  type: string;
  action: GuardrailPiiAction;
}

export interface SensitiveRegexConfig {
  name: string;
  pattern: string;
  description?: string;
  action: GuardrailPiiAction;
}

export interface WordFilterConfig {
  enable_profanity: boolean;
  blocked_words: string[];
}

export interface ContextualGroundingConfig {
  enabled: boolean;
  grounding_threshold: number;
  relevance_threshold: number;
}

export interface GuardrailTemplateCreate {
  name: string;
  description?: string;
  content_filters: ContentFilterConfig[];
  denied_topics: DeniedTopic[];
  pii_entities: PiiEntityConfig[];
  sensitive_regexes: SensitiveRegexConfig[];
  word_filter?: WordFilterConfig;
  contextual_grounding?: ContextualGroundingConfig;
}

export interface GuardrailTemplate {
  template_id: string;
  name: string;
  description?: string;
  status: GuardrailStatus;
  guardrail_id?: string;
  guardrail_arn?: string;
  guardrail_version?: string;
  content_filters: ContentFilterConfig[];
  denied_topics: DeniedTopic[];
  pii_entities: PiiEntityConfig[];
  sensitive_regexes: SensitiveRegexConfig[];
  word_filter?: WordFilterConfig;
  contextual_grounding?: ContextualGroundingConfig;
  status_history: { status: string; timestamp: string; message?: string }[];
  created_by?: string;
  created_at: string;
  updated_at: string;
}

export interface GuardrailPreset {
  id: string;
  name: string;
  description: string;
  tags: string[];
  config: GuardrailTemplateCreate;
}

export interface GuardrailMetrics {
  guardrail_id: string;
  total_invocations: number;
  /**
   * Refusals, or NULL when unmeasured — which is the live state.
   *
   * AWS publishes no InvocationsBlocked series in AWS/Bedrock/Guardrails, so this is
   * null rather than 0. It was `number` with a `?? 0` upstream, which made every
   * guardrail report "0 blocked, 0% block rate" while a sibling surface reported 98.3%
   * blocked from the same payload. Do not reintroduce a `?? 0`.
   */
  blocked_count: number | null;
  /**
   * NOT the complement of `blocked_count`, and null whenever that is null. An
   * invocation the guardrail masked was both acted on AND answered, so "allowed" is not
   * a quantity CloudWatch reports and cannot be derived by subtraction.
   */
  allowed_count: number | null;
  anonymized_count: number;
  /** Null when `blocked_count` is. A 0% block rate asserted from an absent metric reads as a measured all-clear. */
  block_rate: number | null;
  top_triggered_filter?: string;
  filter_breakdown: Record<string, number>;
  time_series: { timestamp: string; invocations: number }[];
  recent_events: GuardrailEvent[];
}

export interface GuardrailEvent {
  timestamp: string;
  guardrail_id: string;
  guardrail_name?: string;
  action: string;
  filter_type?: string;
  input_snippet?: string;
  details?: Record<string, any>;
}

// -----------------------------------------------------------------------------
// Knowledge
// -----------------------------------------------------------------------------

export interface GlueTable {
  name: string;
  table_type: string;
}

export interface GlueDatabase {
  name: string;
  description: string;
  tables: GlueTable[];
}

export interface AthenaWorkgroup {
  name: string;
  state: string;
}

export interface KnowledgeRegistration {
  registration_id: string;
  name: string;
  type: string;
  description: string;
  status: "PROVISIONING" | "ACTIVE" | "FAILED" | "DELETING" | "DELETED";
  config: Record<string, any>;
  gateway_endpoint: string;
  tools: string[];
  mcp_server: string;
  iam_role_arn: string;
  runtime_id: string;
  gateway_id: string;
  target_id: string;
  error_message: string;
  created_at: string;
  updated_at: string;
}
// Service Approval (Service Onboarding) ------------------------------------

export type ServiceApprovalTestingMode = "skip" | "dry-run" | "full-deploy";
export type ServiceApprovalFramework = "ccmv4" | "nist" | "cis" | "iso";
export type ServiceApprovalRunStatus = "pending" | "running" | "completed" | "failed" | "cancelled";
export type ServiceApprovalPhaseStatus = "pending" | "running" | "complete" | "failed";

export interface ServiceApprovalPhaseState {
  key: string; // assess | research | validate | map | generate | test | summarize | evidence
  label: string;
  status: ServiceApprovalPhaseStatus;
  file_count: number;
  started_at?: string | null;
  completed_at?: string | null;
  error?: string | null;
}

export interface ServiceApprovalRun {
  slug: string;
  service: string;
  framework: ServiceApprovalFramework;
  testing_mode: ServiceApprovalTestingMode;
  status: ServiceApprovalRunStatus;
  created_at: string;
  updated_at: string;
  created_by?: string | null;
  execution_arn?: string | null;
  phases: ServiceApprovalPhaseState[];
  approval_report_path?: string | null; // s3 key relative to slug, e.g. 07-summarize/APPROVAL-REPORT.md
  error?: string | null;
  // The registered use case (`uc-` + 10 lowercase hex) this run was requested FOR, or
  // absent/null when the run is not attributed. Backed by `ScopeUseCaseId` on the API, so a
  // malformed value is a 422 and a blank one is stored as an OMISSION rather than "".
  // Read back per use case by `ServiceApprovalService.service_approval_state`, which is the
  // signal gate requirement REQ-22 ("Service approval granted") reads.
  //
  // NOT YET SENT BY THIS UI. Declared here because the API returns it, so the type is
  // honest about the wire; populating it needs a use-case picker on the create form. Until
  // that lands, every run this UI creates is unattributed - which is exactly the shape
  // `BusinessCase.scope_use_case_id` is in (declared, validated, backend writer, no
  // frontend path), recorded as REQ-05's blocker. Treat this comment as the open item.
  scope_use_case_id?: string | null;
}

export interface ServiceApprovalRunCreate {
  service: string;
  framework: ServiceApprovalFramework;
  testing_mode: ServiceApprovalTestingMode;
  // Optional on the wire and optional here. See the note on `ServiceApprovalRun`.
  scope_use_case_id?: string | null;
}

export interface ServiceApprovalFileEntry {
  path: string; // relative to slug, e.g. 05-generate/preventive/CTRL-ORG-PRV-001.json
  size: number;
  modified_at: string;
}

export interface ServiceApprovalFileTree {
  slug: string;
  phase: string; // e.g. 05-generate
  groups: { name: string; files: ServiceApprovalFileEntry[] }[];
}

export interface ServiceApprovalFileContent {
  path: string;
  size: number;
  content: string;
  encoding: "utf-8" | "base64";
  language?: string;
}

export interface AwsService {
  label: string;
  slug: string;
}

// Guardrail Validation (Test Suite) ------------------------------------------

export type GuardrailTestCaseCategory =
  | "pii"
  | "content-filter"
  | "denied-topics"
  | "prompt-injection"
  | "grounding"
  | "word-filter"
  | "regex";
export type GuardrailTestSeverity = "critical" | "high" | "medium" | "low";
export type GuardrailTestSchedule = "hourly" | "daily" | "weekly" | "manual";
export type GuardrailTestRunStatus = "success" | "partial" | "failed";

export interface GuardrailTestCase {
  id: string;
  name: string;
  description: string;
  input: string;
  expectedResult: "block" | "pass";
  category: GuardrailTestCaseCategory;
  severity: GuardrailTestSeverity;
}

export interface GuardrailTestSuite {
  id: string;
  name: string;
  description: string;
  guardrailId: string;
  guardrailName: string;
  testCases: GuardrailTestCase[];
  schedule: GuardrailTestSchedule;
  lastRun?: string;
  nextRun?: string;
  enabled: boolean;
  createdAt: string;
  createdBy?: string;
}

export interface GuardrailTestResult {
  testCaseId: string;
  testCaseName: string;
  input: string;
  expectedResult: "block" | "pass";
  actualResult: "block" | "pass";
  passed: boolean;
  latency: number;
  details?: string;
}

export interface GuardrailTestRun {
  id: string;
  suiteId: string;
  suiteName: string;
  guardrailId: string;
  guardrailName: string;
  timestamp: string;
  duration: number;
  totalTests: number;
  passed: number;
  failed: number;
  status: GuardrailTestRunStatus;
  results: GuardrailTestResult[];
  triggeredBy?: "scheduled" | "manual";
}

export interface GuardrailValidationSummary {
  totalSuites: number;
  enabledSuites: number;
  totalTestCases: number;
  lastRunTimestamp?: string;
  /** Null when nothing was measured. NEVER 0 or 100 in that case: 0 reads as a total
   *  failure and 100 as a flawless control, and both are assertions about a suite that
   *  did not run. */
  passRate24h: number | null;
  failedTests24h: number | null;
  criticalFailures24h: number | null;
  coverageByCategory: Record<GuardrailTestCaseCategory, number>;
  recentRuns: GuardrailTestRun[];
  trendData7d: { date: string; passed: number; failed: number }[];
  /** The honest-degrade triple, which this type was missing while its only producer was
   *  a hardcoded literal asserting a 97.7% pass rate. */
  live?: boolean;
  source?: string;
  note?: string | null;
}

// Advanced Prompt Optimization (AdvPO) -------------------------------------

export type AdvPOJobStatus =
  | "Submitted"
  | "InProgress"
  | "Completed"
  | "PartiallyCompleted"
  | "Failed"
  | "Stopping"
  | "Stopped"
  | "Deleting";

export interface AdvPOInferenceConfig {
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
  stop_sequences?: string[];
}

export interface AdvPOModelConfiguration {
  model_id: string;
  inference_config?: AdvPOInferenceConfig;
  additional_model_request_fields?: Record<string, unknown>;
}

export interface AdvPOJobCreate {
  job_name: string;
  input_s3_uri: string;
  model_configurations: AdvPOModelConfiguration[];
  output_s3_uri?: string;
  job_description?: string;
  encryption_key_arn?: string;
  tags?: Record<string, string>;
}

export interface AdvPOJobSummary {
  job_arn: string;
  job_name: string;
  status: AdvPOJobStatus;
}

export interface AdvPOJob {
  job_arn: string;
  job_name: string;
  status: AdvPOJobStatus;
  input_s3_uri?: string;
  output_s3_uri?: string;
  model_configurations: AdvPOModelConfiguration[];
  encryption_key_arn?: string;
  failure_message?: string;
  creation_time?: string;
  last_modified_time?: string;
  results_uri?: string;
}

export interface AdvPODatasetUpload {
  name: string;
  content: string;
}

export interface AdvPODatasetUploadResult {
  s3_uri: string;
  bucket: string;
  key: string;
  size: number;
}

export interface AdvPODatasetItem {
  key: string;
  name: string;
  s3_uri: string;
  size: number;
  last_modified?: string;
}

export interface AdvPODatasetList {
  bucket: string;
  datasets: AdvPODatasetItem[];
}

export interface AdvPOResults {
  job_arn: string;
  s3_uri: string;
  content: string;
}

export type AdvPOModelScope = "global" | "regional" | "in_region";

export interface AdvPOModel {
  id: string;
  name: string;
  scope: AdvPOModelScope;
  provider?: string;
  cris_geo?: string;
}

export interface AdvPOModelList {
  region: string;
  cris_geo: string;
  models: AdvPOModel[];
}

export interface AdvPOJobListItem {
  job_arn: string;
  job_name: string;
  status: AdvPOJobStatus;
  creation_time?: string;
  last_modified_time?: string;
}

export interface AdvPOJobList {
  jobs: AdvPOJobListItem[];
  next_token?: string;
}
