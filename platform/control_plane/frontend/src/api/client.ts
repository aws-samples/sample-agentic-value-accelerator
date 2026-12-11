import axios, { AxiosError } from "axios";
import type {
  ProjectCreate,
  ProjectResponse,
  LangfuseServer,
  LangfuseServerCreate,
  ApiError,
  Template,
  TemplateStats,
  BootstrapRequest,
  Deployment,
  DeploymentCreate,
  DeploymentStatusResponse,
  TestStartResponse,
  TestDeploymentResponse,
  GuardrailTemplate,
  GuardrailTemplateCreate,
  GuardrailPreset,
  GuardrailMetrics,
  ServiceApprovalRun,
  ServiceApprovalRunCreate,
  ServiceApprovalFileTree,
  ServiceApprovalFileContent,
  AwsService,
} from "../types";

const API_URL = import.meta.env.VITE_API_URL || "";

const client = axios.create({
  baseURL: API_URL,
  headers: {
    "Content-Type": "application/json",
  },
  // WITHOUT THIS, A HUNG SOCKET HANGS THE PAGE FOREVER.
  //
  // axios has NO default timeout, so a request that never answers never rejects - and
  // every honest-degrade `.catch` branch in this app is therefore unreachable for that
  // case. Measured 2026-10-22: /govern/audit/conformance sat on its "Reading source"
  // skeleton for 307 SECONDS with no error and no rows, while the same endpoint answered
  // a curl in 0.85s. The page's error UI existed and was simply never reached.
  //
  // 60s rather than something tighter: several Govern reads are genuinely slow - a cold
  // bedrock-assets/overview paginates ListFlows+ListPrompts for ~43s, and browser calls
  // queue behind the Govern aggregator warm-up - so a short timeout would turn real slow
  // reads into false failures, which is the opposite error. Per-call overrides are the
  // right tool for anything slower.
  timeout: 60_000,
});

/* ══════════════════════════════════════════════════════════════════════════════════════
   IN-FLIGHT GET COALESCING: ONE REQUEST PER URL AT A TIME, NOT ONE PER CALLER
   ══════════════════════════════════════════════════════════════════════════════════════

   WHAT IT FIXES, measured by driving the browser on 2026-11-17. One load of `/govern`
   fired **45** `/api/v1/govern/*` requests, all 200, with heavy duplication:

       /govern/data-sources/status      3x      (~5.2s each on its own)
       /govern/models/catalog           3x
       /govern/cost/budgets             3x
       /govern/agentcore/agents         3x
       ...and 12 further endpoints      2x each

   Against ONE uvicorn worker and a 40-token anyio threadpool, that queue is why the AWS
   Data Sources panel sat on "—/— checking" for 10-17 seconds before resolving to its
   correct "59/63 verified". Nothing was failing; the reads were just waiting behind each
   other. A user reasonably reads a 17-second placeholder as "not online".

   The duplication is structural, not a bug in one component: `DataSourceIndicator`
   fetches the status, `useCacheWarming` warms the same URL, and `useGovernanceAggregator`
   has no module-level cache and no dedup of its own. Three independent callers, three
   identical probes.

   ── WHAT THIS IS AND IS NOT ──────────────────────────────────────────────────────────

   This shares a promise that is ALREADY IN FLIGHT. It is NOT a cache: nothing is retained
   after the request settles, so the next call after completion goes to the network again.
   That distinction is deliberate -- a response cache needs a TTL policy and an honest
   staleness story, which `get_or_load` already provides SERVER-side with a `cached_at`
   stamp the surfaces render. Adding a second, silent, client-side cache would let a
   surface show a figure with no way to know how old it is, which is the defect class this
   codebase works hardest to avoid.

   GETs ONLY. Two POSTs are two intended acts and must both reach the server -- coalescing
   them would silently drop a write. This wrapper is not applied to any other verb.

   The key includes serialised params, so `?days=1` and `?days=30` are different requests.
   Entries are removed in a `finally`, so a REJECTED request cannot poison its key: the
   next caller retries rather than inheriting a stale failure forever. */
const inFlight = new Map<string, Promise<unknown>>();

function coalesceKey(url: string, config?: { params?: unknown }): string {
  const params = config?.params;
  if (params == null) return url;
  try {
    // Sorted keys so `{a,b}` and `{b,a}` are the same request.
    const entries = Object.entries(params as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `${url}?${JSON.stringify(entries)}`;
  } catch {
    // An unserialisable param means we cannot prove two calls are the same, so we must
    // NOT coalesce them. Falling back to a unique key makes this pass through untouched.
    return `${url}#nocoalesce:${Math.random()}`;
  }
}

const rawGet = client.get.bind(client);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
client.get = function dedupedGet(url: string, config?: any): any {
  const key = coalesceKey(url, config);
  const existing = inFlight.get(key);
  if (existing) return existing;
  const p = rawGet(url, config).finally(() => {
    inFlight.delete(key);
  });
  inFlight.set(key, p);
  return p;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
} as any;

/** Test seam: how many GETs are currently in flight. Exported so a gate can assert the
 *  coalescing actually happens rather than asserting the source contains a Map. */
export function inFlightGetCount(): number {
  return inFlight.size;
}

// Request interceptor to add auth token and user email
client.interceptors.request.use((config) => {
  const token = localStorage.getItem("auth_token");
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }

  // For dev mode: send x-user-email header to simulate different users
  const devUserEmail = localStorage.getItem("dev_user_email");
  if (devUserEmail) {
    config.headers["x-user-email"] = devUserEmail;
  }

  return config;
});

/** Set once a 401 has already triggered a reload in this page's lifetime.
 *
 *  A single Govern page load fans out ~25 API calls. They are issued concurrently and do
 *  not wait on auth state, so an expired session produces ~25 simultaneous 401s -- and the
 *  old handler called `window.location.reload()` on every one of them.
 */
let reloadedFor401 = false;

// Response interceptor for error handling
client.interceptors.response.use(
  (response) => response,
  (error: AxiosError<ApiError>) => {
    // Handle 401 Unauthorized - token expired or invalid
    if (error.response?.status === 401) {
      // A RELOAD IS ONLY CORRECT WHEN IT CHANGES SOMETHING, and this is an infinite loop
      // otherwise. Measured on the deployed demo 2026-11-18: the page reloaded forever.
      // The old code removed `auth_token` and reloaded UNCONDITIONALLY, so with no token
      // stored the next load was byte-identical to the one before it -- same ~25 calls,
      // same ~25 401s, same reload. The reload is only useful for the one transition it
      // was written for: "a stale token existed, it has now been cleared, re-mount so
      // SignIn renders". With no token there is nothing to transition away from.
      //
      // WHY THIS WAS INVISIBLE UNTIL TODAY, which is the part worth keeping: the deployed
      // CloudFront distribution had no /api/* behaviour, so every API call was answered by
      // S3's SPA fallback -- `index.html` with status **200**. A 200 never reaches this
      // branch, so the loop could not fire, and the UI instead rendered everything as
      // unmeasured. Routing the API correctly did not cause this bug; it revealed it.
      // CloudFront's CustomErrorResponses still mask 403 and 404 as 200 for the same
      // reason, so 401 is currently the only auth status that arrives intact.
      const hadToken = localStorage.getItem("auth_token") !== null;
      localStorage.removeItem("auth_token");
      if (hadToken && !reloadedFor401) {
        reloadedFor401 = true;
        window.location.reload();
      }
      return Promise.reject(new Error("Session expired. Please log in again."));
    }
    const errorMessage = error.response?.data?.detail || error.message;
    return Promise.reject(new Error(errorMessage));
  },
);

// Projects API
export const projectsApi = {
  generate: async (data: ProjectCreate): Promise<ProjectResponse> => {
    const response = await client.post<ProjectResponse>("/api/v1/projects/generate", data);
    return response.data;
  },

  get: async (projectName: string): Promise<ProjectResponse> => {
    const response = await client.get<ProjectResponse>(`/api/v1/projects/${projectName}`);
    return response.data;
  },
};

// Langfuse Servers API
export const langfuseApi = {
  list: async (): Promise<LangfuseServer[]> => {
    const response = await client.get<LangfuseServer[]>("/api/v1/langfuse-servers");
    return response.data;
  },

  create: async (data: LangfuseServerCreate): Promise<LangfuseServer> => {
    const response = await client.post<LangfuseServer>("/api/v1/langfuse-servers", data);
    return response.data;
  },

  get: async (id: string): Promise<LangfuseServer> => {
    const response = await client.get<LangfuseServer>(`/api/v1/langfuse-servers/${id}`);
    return response.data;
  },

  delete: async (id: string): Promise<void> => {
    await client.delete(`/api/v1/langfuse-servers/${id}`);
  },
};

// Health API
export const healthApi = {
  check: async () => {
    const response = await client.get("/health");
    return response.data;
  },

  ping: async () => {
    const response = await client.get("/ping");
    return response.data;
  },
};

// Template Catalog API
export const getTemplates = async (
  patternType?: string,
  framework?: string,
  deploymentPattern?: string,
): Promise<Template[]> => {
  const params = new URLSearchParams();
  if (patternType) params.append("pattern_type", patternType);
  if (framework) params.append("framework", framework);
  if (deploymentPattern) params.append("deployment_pattern", deploymentPattern);

  const response = await client.get<{ templates: Template[]; total: number }>("/api/v1/templates", {
    params,
  });
  return response.data.templates; // Extract templates array from response
};

export const getTemplate = async (templateId: string): Promise<Template> => {
  const response = await client.get<{ metadata: Template; path: string }>(
    `/api/v1/templates/${templateId}`,
  );
  return response.data.metadata; // Extract metadata from response
};

export const getTemplateStats = async (): Promise<TemplateStats> => {
  const response = await client.get<TemplateStats>("/api/v1/templates/stats");
  return response.data;
};

export const bootstrapProject = async (request: BootstrapRequest): Promise<Blob> => {
  const response = await client.post("/api/v1/bootstrap", request, {
    responseType: "blob",
  });
  return response.data;
};

export const downloadTemplate = async (templateId: string, iac?: string): Promise<Blob> => {
  const params = iac ? { iac } : {};
  const response = await client.get(`/api/v1/templates/${templateId}/download`, {
    params,
    responseType: "blob",
  });
  return response.data;
};

// Deployments API
export const deploymentsApi = {
  list: async (status?: string, templateId?: string): Promise<Deployment[]> => {
    const params = new URLSearchParams();
    if (status) params.append("status", status);
    if (templateId) params.append("template_id", templateId);
    const response = await client.get<Deployment[]>("/api/v1/deployments", { params });
    return response.data;
  },

  get: async (id: string): Promise<Deployment> => {
    const response = await client.get<Deployment>(`/api/v1/deployments/${id}`);
    return response.data;
  },

  create: async (data: DeploymentCreate): Promise<Deployment> => {
    const response = await client.post<Deployment>("/api/v1/deployments", data);
    return response.data;
  },

  getDeploymentStatus: async (id: string): Promise<DeploymentStatusResponse> => {
    const response = await client.get<DeploymentStatusResponse>(`/api/v1/deployments/${id}/status`);
    return response.data;
  },

  destroyDeployment: async (id: string): Promise<Deployment> => {
    const response = await client.post<Deployment>(`/api/v1/deployments/${id}/destroy`);
    return response.data;
  },

  provisionGateway: async (id: string): Promise<{ status: string; gateway_id?: string; gateway_url?: string; gateway_name?: string }> => {
    const response = await client.post(`/api/v1/deployments/${id}/provision-gateway`);
    return response.data;
  },

  getTemplateDependencies: async (
    templateId: string,
  ): Promise<
    {
      template_id: string;
      name: string;
      has_active_deployment: boolean;
      outputs: Record<string, string>;
    }[]
  > => {
    const response = await client.get(`/api/v1/deployments/templates/${templateId}/dependencies`);
    return response.data;
  },

  redeployDeployment: async (id: string): Promise<Deployment> => {
    const response = await client.post<Deployment>(`/api/v1/deployments/${id}/redeploy`);
    return response.data;
  },

  getDeploymentLogs: async (
    id: string,
  ): Promise<{ deployment_id: string; build_id: string; logs: string }> => {
    const response = await client.get<{ deployment_id: string; build_id: string; logs: string }>(
      `/api/v1/deployments/${id}/logs`,
    );
    return response.data;
  },

  getRuntimeLogs: async (
    id: string,
  ): Promise<{
    deployment_id: string;
    log_group: string;
    fleet_dashboard_url: string;
    observability_console_url: string;
    logs: string;
  }> => {
    const response = await client.get(`/api/v1/deployments/${id}/runtime-logs`);
    return response.data;
  },

  getSourceZipUrl: async (
    id: string,
  ): Promise<{ download_url: string; s3_bucket: string; s3_key: string }> => {
    const response = await client.get<{ download_url: string; s3_bucket: string; s3_key: string }>(
      `/api/v1/deployments/${id}/source-zip`,
    );
    return response.data;
  },

  testDeployment: async (
    deploymentId: string,
    payload: Record<string, any>,
  ): Promise<TestStartResponse> => {
    const response = await client.post<TestStartResponse>(
      `/api/v1/deployments/${deploymentId}/test`,
      { payload },
    );
    return response.data;
  },

  getTestResult: async (deploymentId: string, testId: string): Promise<TestDeploymentResponse> => {
    const response = await client.get<TestDeploymentResponse>(
      `/api/v1/deployments/${deploymentId}/test/${testId}`,
    );
    return response.data;
  },

  uploadTestData: async (deploymentId: string, file: File): Promise<{ s3_key: string }> => {
    const formData = new FormData();
    formData.append("file", file);
    const response = await client.post<{ s3_key: string }>(
      `/api/v1/deployments/${deploymentId}/upload-test-data`,
      formData,
      { headers: { "Content-Type": "multipart/form-data" } },
    );
    return response.data;
  },

  runTestScript: async (deploymentId: string, scriptType: string): Promise<any> => {
    const response = await client.post(`/api/v1/deployments/${deploymentId}/run-script`, {
      script_type: scriptType,
    });
    return response.data;
  },

  getSampleData: async (deploymentId: string): Promise<any> => {
    const response = await client.get(`/api/v1/deployments/${deploymentId}/sample-data`);
    return response.data;
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// Build Registry APIs — Agents, MCP Servers, Skills, Memory, Harnesses
// ─────────────────────────────────────────────────────────────────────────────

export interface BuildRegistryAgent {
  agent_id: string;
  name: string;
  description?: string;
  runtime: string;
  runtime_ref: string;
  capabilities: string[];
  auth_hint: string;
  status: 'active' | 'pending' | 'rejected' | 'deprecated';
  created_at?: string;
  updated_at?: string;
  curated_id?: string;
}

export interface BuildMcpServer {
  server_id: string;
  name: string;
  url?: string;
  description?: string;
  transport: string;
  capabilities: string[];
  status: 'active' | 'pending' | 'rejected' | 'deprecated';
  created_at?: string;
  updated_at?: string;
  curated_id?: string;
}

export interface BuildSkill {
  skill_id: string;
  name: string;
  description?: string;
  type: string;
  capabilities: string[];
  status: 'active' | 'pending' | 'rejected' | 'deprecated';
  created_at?: string;
  updated_at?: string;
  curated_id?: string;
}

export interface BuildMemory {
  memory_id: string;
  name: string;
  description?: string;
  strategy: string;
  status: 'active' | 'pending' | 'rejected' | 'deprecated';
  created_at?: string;
  updated_at?: string;
}

export interface BuildHarness {
  harness_id: string;
  name: string;
  description?: string;
  harness_type: string;
  foundation_model?: string;
  status: string;
  created_at?: string;
  updated_at?: string;
}

export interface BuildCuratedItem {
  id: string;
  name: string;
  description?: string;
  category?: string;
  tags?: string[];
}

export const buildAgentsApi = {
  list: async (): Promise<{ agents: BuildRegistryAgent[]; total: number }> => {
    try {
      const response = await client.get('/api/v1/agents/list');
      return response.data;
    } catch {
      return { agents: [], total: 0 };
    }
  },
  curated: async (): Promise<{ agents: BuildCuratedItem[] }> => {
    try {
      const response = await client.get('/api/v1/agents/curated');
      return response.data;
    } catch {
      return { agents: [] };
    }
  },
  get: async (agentId: string): Promise<BuildRegistryAgent | null> => {
    try {
      const response = await client.get(`/api/v1/agents/${encodeURIComponent(agentId)}`);
      return response.data;
    } catch {
      return null;
    }
  },
};

export const buildMcpApi = {
  list: async (): Promise<{ servers: BuildMcpServer[]; total: number }> => {
    try {
      const response = await client.get('/api/v1/mcp/list');
      return response.data;
    } catch {
      return { servers: [], total: 0 };
    }
  },
  curated: async (): Promise<{ servers: BuildCuratedItem[] }> => {
    try {
      const response = await client.get('/api/v1/mcp/curated');
      return response.data;
    } catch {
      return { servers: [] };
    }
  },
  get: async (serverId: string): Promise<BuildMcpServer | null> => {
    try {
      const response = await client.get(`/api/v1/mcp/${encodeURIComponent(serverId)}`);
      return response.data;
    } catch {
      return null;
    }
  },
};

export const buildSkillsApi = {
  list: async (): Promise<{ skills: BuildSkill[]; total: number }> => {
    try {
      const response = await client.get('/api/v1/skills/list');
      return response.data;
    } catch {
      return { skills: [], total: 0 };
    }
  },
  curated: async (): Promise<{ skills: BuildCuratedItem[] }> => {
    try {
      const response = await client.get('/api/v1/skills/curated');
      return response.data;
    } catch {
      return { skills: [] };
    }
  },
  get: async (skillId: string): Promise<BuildSkill | null> => {
    try {
      const response = await client.get(`/api/v1/skills/${encodeURIComponent(skillId)}`);
      return response.data;
    } catch {
      return null;
    }
  },
};

export const buildMemoryApi = {
  list: async (): Promise<{ memories: BuildMemory[]; total: number }> => {
    try {
      const response = await client.get('/api/v1/memory/list');
      return response.data;
    } catch {
      return { memories: [], total: 0 };
    }
  },
  strategies: async (): Promise<{ strategies: string[] }> => {
    try {
      const response = await client.get('/api/v1/memory/strategies');
      return response.data;
    } catch {
      return { strategies: [] };
    }
  },
  get: async (memoryId: string): Promise<BuildMemory | null> => {
    try {
      const response = await client.get(`/api/v1/memory/${encodeURIComponent(memoryId)}`);
      return response.data;
    } catch {
      return null;
    }
  },
};

export const buildHarnessApi = {
  list: async (): Promise<{ harnesses: BuildHarness[]; total: number }> => {
    try {
      const response = await client.get('/api/v1/harness/list');
      return response.data;
    } catch {
      return { harnesses: [], total: 0 };
    }
  },
  defaults: async (): Promise<any> => {
    try {
      const response = await client.get('/api/v1/harness/defaults');
      return response.data;
    } catch {
      return null;
    }
  },
  get: async (harnessId: string): Promise<BuildHarness | null> => {
    try {
      const response = await client.get(`/api/v1/harness/${encodeURIComponent(harnessId)}`);
      return response.data;
    } catch {
      return null;
    }
  },
};

// User API
export const userApi = {
  getCurrentUser: async (): Promise<{
    email: string;
    role: string;
    role_level: number;
    can_deploy: boolean;
  }> => {
    const response = await client.get("/api/v1/users/me");
    return response.data;
  },
};

export default client;

// App Factory API
export const appFactoryApi = {
  submit: async (data: Record<string, string>): Promise<{ submission_id: string }> => {
    const response = await client.post<{ submission_id: string }>(
      "/api/v1/app-factory/submissions",
      data,
    );
    return response.data;
  },

  deploy: async (submissionId: string): Promise<Deployment> => {
    const response = await client.post<Deployment>(
      `/api/v1/app-factory/submissions/${submissionId}/deploy`,
    );
    return response.data;
  },

  get: async (submissionId: string): Promise<Record<string, any>> => {
    const response = await client.get<Record<string, any>>(
      `/api/v1/app-factory/submissions/${submissionId}`,
    );
    return response.data;
  },

  list: async (): Promise<Record<string, any>[]> => {
    const response = await client.get<Record<string, any>[]>("/api/v1/app-factory/submissions");
    return response.data;
  },
};

// Applications API (FSI Foundry)
export const applicationsApi = {
  listFoundryUseCases: async () => {
    const response = await client.get("/api/v1/applications/foundry/use-cases");
    return response.data;
  },

  deployFoundry: async (data: {
    deployment_name: string;
    use_case_name: string;
    framework: string;
    deployment_pattern: string;
    aws_region: string;
    parameters?: Record<string, any>;
  }): Promise<Deployment> => {
    const response = await client.post<Deployment>("/api/v1/applications/foundry/deploy", data);
    return response.data;
  },

  deployFoundryFromGit: async (data: {
    deployment_name: string;
    codecommit_repo: string;
    codecommit_branch: string;
    use_case_name: string;
    framework: string;
    deployment_pattern: string;
    aws_region: string;
    parameters?: Record<string, any>;
  }): Promise<Deployment> => {
    const response = await client.post<Deployment>(
      "/api/v1/applications/foundry/deploy-from-git",
      data,
    );
    return response.data;
  },
};

// Frontier Agents API (Agent-as-a-Service)
export interface FrontierAgentParameter {
  name: string;
  label: string;
  type: string;
  required: boolean;
  default: string;
  description: string;
}

export interface FrontierAgentCatalogEntry {
  id: string;
  name: string;
  description: string;
  status: string;
  supported_iac_types: string[];
  coming_soon_iac_types: string[];
  parameters: FrontierAgentParameter[];
  advanced_parameters: FrontierAgentParameter[];
}

export const frontierAgentsApi = {
  listCatalog: async (): Promise<FrontierAgentCatalogEntry[]> => {
    const response = await client.get<FrontierAgentCatalogEntry[]>(
      "/api/v1/frontier-agents/catalog",
    );
    return response.data;
  },

  getAgent: async (agentId: string): Promise<FrontierAgentCatalogEntry> => {
    const response = await client.get<FrontierAgentCatalogEntry>(
      `/api/v1/frontier-agents/catalog/${agentId}`,
    );
    return response.data;
  },

  deploy: async (data: {
    deployment_name: string;
    agent_id: string;
    iac_type: string;
    aws_region: string;
    parameters?: Record<string, any>;
  }): Promise<Deployment> => {
    const response = await client.post<Deployment>("/api/v1/frontier-agents/deploy", data);
    return response.data;
  },

  federate: async (data: {
    agent_id: string;
    operator_app_url: string;
  }): Promise<{ signin_url: string; operator_app_url: string; expires_in_seconds: number }> => {
    const response = await client.post<{
      signin_url: string;
      operator_app_url: string;
      expires_in_seconds: number;
    }>("/api/v1/frontier-agents/federate", data);
    return response.data;
  },
};

// CodeCommit API
export interface CodeCommitRepo {
  repository_name: string;
  template_id: string;
  source: string;
  clone_url_http: string;
  default_branch: string;
  description: string;
}

export const codecommitApi = {
  listRepositories: async (): Promise<CodeCommitRepo[]> => {
    const response = await client.get<CodeCommitRepo[]>("/api/v1/codecommit/repositories");
    return response.data;
  },
};

// Guardrails API
export const guardrailsApi = {
  list: async (status?: string): Promise<GuardrailTemplate[]> => {
    const params = status ? { status } : {};
    const response = await client.get<GuardrailTemplate[]>("/api/v1/guardrails", { params });
    return response.data;
  },

  get: async (templateId: string): Promise<GuardrailTemplate> => {
    const response = await client.get<GuardrailTemplate>(`/api/v1/guardrails/${templateId}`);
    return response.data;
  },

  create: async (data: GuardrailTemplateCreate): Promise<GuardrailTemplate> => {
    const response = await client.post<GuardrailTemplate>("/api/v1/guardrails", data);
    return response.data;
  },

  update: async (
    templateId: string,
    data: Partial<GuardrailTemplateCreate>,
  ): Promise<GuardrailTemplate> => {
    const response = await client.put<GuardrailTemplate>(`/api/v1/guardrails/${templateId}`, data);
    return response.data;
  },

  delete: async (templateId: string): Promise<GuardrailTemplate> => {
    const response = await client.delete<GuardrailTemplate>(`/api/v1/guardrails/${templateId}`);
    return response.data;
  },

  publish: async (templateId: string): Promise<GuardrailTemplate> => {
    const response = await client.post<GuardrailTemplate>(
      `/api/v1/guardrails/${templateId}/publish`,
    );
    return response.data;
  },

  /**
   * Per-template CloudWatch metrics.
   *
   * One HTTP call per template, so do NOT loop this over a fleet — use
   * `governGuardrailsApi.telemetry()` plus `metricsByTemplateId()` in
   * components/govern/guardrailTelemetryMetrics.ts, which returns the same numbers
   * for every guardrail in a single request. Kept for single-guardrail detail views.
   */
  getMetrics: async (templateId: string, hours: number = 24): Promise<GuardrailMetrics> => {
    const response = await client.get<GuardrailMetrics>(
      `/api/v1/guardrails/${templateId}/metrics`,
      { params: { hours } },
    );
    return response.data;
  },

  /** Provenance of the template store — distinguishes "no templates" from "table unreachable". */
  storeStatus: async (): Promise<AwsGuardrailStoreStatus> => {
    const response = await client.get<AwsGuardrailStoreStatus>("/api/v1/guardrails/store-status");
    return response.data;
  },

  getPresets: async (): Promise<GuardrailPreset[]> => {
    const response = await client.get<GuardrailPreset[]>("/api/v1/guardrails/presets");
    return response.data;
  },
};

// Policies API (AgentCore resource-level policies)
export interface PolicyRule {
  id: string;
  type: "deny" | "require";
  category: string;
  target: string;
  condition: string;
  value: string;
  action: "enforce" | "log";
}

export interface PolicyRecord {
  policy_id: string;
  name: string;
  description: string | null;
  resource_type: "gateway";
  resource_id: string | null;
  status: "draft" | "active" | "disabled";
  rules: PolicyRule[];
  rules_count: number;
  blocking_rules: number;
  triggered_count: number;
  last_triggered: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface PolicyCreatePayload {
  name: string;
  description?: string;
  resource_type?: "gateway" | "agent" | "tool";
  resource_id?: string;
  // The two policy-authoring UIs (PolicyBuilder, PolicyCreateFlow) submit with
  // different rule vocabularies that the create endpoint both accepts, so the
  // write payload keeps a union wide enough for both. PolicyRecord.rules (the
  // read side) stays narrow.
  rules: {
    id: string;
    type: "allow" | "deny" | "require" | "limit";
    category: string;
    target: string;
    condition: string;
    value: string;
    action: "block" | "warn" | "log" | "enforce";
  }[];
  cedar_code?: string;
  engine_id?: string;
}

/**
 * One Cedar policy engine, from `GET /api/v1/policies/engines`.
 *
 * Hand-built dict server-side (`api/routes/policies.py:_load_policy_engines`), not a
 * Pydantic model, so there is no generated contract to lean on — these declarations ARE
 * the contract and they were wrong until 2026-10-26.
 */
export interface PolicyEngineRecord {
  engine_id: string;
  name: string;
  status: string;
  /**
   * NULLABLE WITH TWO MEANINGS, so read it with `attachment_measured` and never alone.
   * `null` + `attachment_measured: true` means this engine really is attached to no
   * gateway — a FINDING, because Cedar attached to nothing enforces nothing. `null` +
   * `attachment_measured: false` means `ListGateways` was refused and the attachment is
   * UNKNOWN. Rendering the second as the first asserts a finding from a permission error.
   */
  gateway_id: string | null;
  gateway_name: string | null;
  mode: string | null;
  /**
   * NULLABLE AND THE NULL IS THE POINT.
   *
   * `null` means the policy walk did not complete (throttled, denied, or over budget), so
   * the count is UNMEASURED. It used to arrive as `0` with the truth parked in
   * `policy_count_measured`, and `PolicyEngineList.tsx` drew that `0` — "0 policies" for an
   * engine nobody could read, on a screen about enforcement. The backend now sends `null`
   * so the value itself carries the distinction.
   *
   * A MEASURED `0` still arrives as `0` and still means zero: an engine that genuinely
   * enforces no policy, which is a real finding and must keep rendering as `0`. So test
   * `=== null`, never truthiness — `0` is falsy and `policy_count || '—'` would hide the
   * finding, while `0 ?? '—'` correctly keeps it. Do not write
   * `record.policy_count.toLocaleString()`: it throws on the null arm.
   */
  policy_count: number | null;
  created_at: string;
  /**
   * `false` means `policy_count` is null because the walk failed. Kept alongside the
   * nullable count rather than replaced by it, because it is the only field that says the
   * null is a FAILURE rather than simply an unasked question.
   */
  policy_count_measured: boolean;
  /** `false` means `ListGateways` could not be enumerated — see `gateway_id`. */
  attachment_measured: boolean;
  /** Per-row explanation of an unmeasured count. `null` on a fully measured row. */
  note?: string | null;
}

export interface GatewayRecord {
  gateway_id: string;
  name: string;
  status: string;
  use_case?: string;
}

export interface PolicyPresetRecord {
  id: string;
  name: string;
  description: string;
  tags: string[];
  resource_type: "gateway";
  config: PolicyCreatePayload;
}

export interface PolicyAuditEvent {
  event_id: string;
  timestamp: string;
  policy_id: string;
  policy_name: string;
  resource_type: "gateway";
  resource_id: string;
  rule_type: "deny" | "require";
  action_taken: "enforced" | "logged";
  target: string;
  details: string;
  caller: string | null;
}

export interface PolicyMetrics {
  policy_id: string;
  total_events: number;
  blocked_count: number;
  warned_count: number;
  logged_count: number;
  block_rate: number;
  recent_events: PolicyAuditEvent[];
}

export interface PolicyObservabilityEvent {
  id: string;
  timestamp: string;
  decision: "ALLOW" | "DENY" | "UNKNOWN";
  reason: string;
  determining_policies: string;
  allowed_tools: string;
  denied_tools: string;
  gateway_id: string;
  span_name: string;
  source: string;
  count?: number;
  mode?: string;
}

/**
 * One of the three independent reads behind a policy-observability payload.
 *
 * `skipped` sits OUTSIDE `attempted` deliberately, so `measured + unmeasured === attempted`
 * always holds and a skipped read cannot be mistaken for a failed one. A read is skipped
 * when it could not be attempted at all — most often an unconfigured policy-engine id,
 * which used to interpolate into an empty filter and publish a confident zero.
 */
export interface PolicyReadStatus {
  name: string;
  status: "measured" | "unmeasured" | "skipped";
  reason: string | null;
}

/**
 * CONTRACT, and the reason every field here is nullable.
 *
 * All three failure paths behind this endpoint used to return ZEROED metrics at HTTP 200
 * with no `live` field, so a CloudWatch failure was indistinguishable from a measured
 * zero — and `/govern/audit` rendered `0 allowed / 0 denied / 0 invocations / 0 ERRORS`
 * beside a badge reading "Live (Policy API)". Cedar is on no request path in this product,
 * so that confident zero was doubly misleading.
 *
 * RULES FOR RENDERING:
 *  - a metric is `number | null`. `null` means NOT MEASURED and must render as an em dash,
 *    never as 0.
 *  - decide with `metrics_measured[key]`, NOT with truthiness: `0` is falsy and is a real
 *    measurement, so `metrics.deny_count || '—'` would hide a measured zero.
 *  - `metrics.errors` is `null` on EVERY path. Nothing in AWS publishes a policy
 *    evaluation error count; the old `0` was a literal no read ever wrote to.
 *  - `live` requires `attempted > 0 && unmeasured === 0 && skipped === 0`, so it is a
 *    FLOOR statement over independent reads and travels with its counts.
 *  - "invocations" is the sum of allow + deny DECISIONS, not request invocations. The
 *    backend says so in `note`; do not relabel it as traffic.
 */
export interface PolicyObservabilityResponse {
  events: PolicyObservabilityEvent[];
  metrics: {
    deny_count: number | null;
    allow_count: number | null;
    invocations: number | null;
    errors: number | null;
  };
  metrics_measured: {
    deny_count: boolean;
    allow_count: boolean;
    invocations: boolean;
    errors: boolean;
  };
  live: boolean;
  source: string;
  note: string | null;
  attempted: number;
  measured: number;
  unmeasured: number;
  skipped: number;
  reads: PolicyReadStatus[];
  region: string;
  time_range_hours: number;
  gateway_id: string;
  policy_engine_id: string;
}

/**
 * `GET /api/v1/policies/audit/all` was a bare `PolicyAuditEvent[]`; it now carries its own
 * honest-degrade triple. `count` is `null` when the store was not read — an unknown trail
 * length, which is not the same as an empty trail and not a count of zero.
 * `count_is_floor` is true when the sweep was truncated OR when exactly `limit` rows came
 * back, because a page bound is a floor.
 */
export interface PolicyAuditEnvelope {
  events: PolicyAuditEvent[];
  live: boolean;
  source: string;
  note: string | null;
  attempted: number;
  measured: number;
  unmeasured: number;
  count: number | null;
  count_is_floor: boolean;
}

/** `GET /api/v1/policies/gateways`, likewise promoted from a bare array to an envelope. */
export interface GatewayListEnvelope {
  gateways: GatewayRecord[];
  live: boolean;
  source: string;
  note: string | null;
  attempted: number;
  measured: number;
  unmeasured: number;
}

export const policiesApi = {
  list: async (status?: string, resourceType?: string, engineId?: string): Promise<PolicyRecord[]> => {
    const params: Record<string, string> = {};
    if (status) params.status = status;
    if (resourceType) params.resource_type = resourceType;
    if (engineId) params.engine_id = engineId;
    const response = await client.get<PolicyRecord[]>("/api/v1/policies", { params });
    return response.data;
  },

  get: async (policyId: string): Promise<PolicyRecord> => {
    const response = await client.get<PolicyRecord>(`/api/v1/policies/${policyId}`);
    return response.data;
  },

  create: async (data: PolicyCreatePayload): Promise<PolicyRecord> => {
    const response = await client.post<PolicyRecord>("/api/v1/policies", data);
    return response.data;
  },

  update: async (
    policyId: string,
    data: Partial<PolicyCreatePayload & { status: string }>,
  ): Promise<PolicyRecord> => {
    const response = await client.put<PolicyRecord>(`/api/v1/policies/${policyId}`, data);
    return response.data;
  },

  delete: async (policyId: string): Promise<PolicyRecord> => {
    const response = await client.delete<PolicyRecord>(`/api/v1/policies/${policyId}`);
    return response.data;
  },

  activate: async (policyId: string): Promise<PolicyRecord> => {
    const response = await client.post<PolicyRecord>(`/api/v1/policies/${policyId}/activate`);
    return response.data;
  },

  disable: async (policyId: string): Promise<PolicyRecord> => {
    const response = await client.post<PolicyRecord>(`/api/v1/policies/${policyId}/disable`);
    return response.data;
  },

  evaluate: async (
    policyId: string,
    context: Record<string, any>,
  ): Promise<{ allowed: boolean; blocked: boolean; warned: boolean; matched_rules: any[] }> => {
    const response = await client.post(`/api/v1/policies/${policyId}/evaluate`, context);
    return response.data;
  },

  getAudit: async (policyId: string, limit: number = 50): Promise<PolicyAuditEvent[]> => {
    const response = await client.get<PolicyAuditEvent[]>(`/api/v1/policies/${policyId}/audit`, {
      params: { limit },
    });
    return response.data;
  },

  /**
   * Returns the ENVELOPE, not a bare array. Callers that only want the rows read
   * `.events`, but a caller rendering a count must use `.count` / `.count_is_floor` and
   * must not fall back to `.events.length`: on a failed read `events` is `[]` and its
   * length would publish a measured zero for a trail nobody read.
   */
  getAllAudit: async (action?: string, limit: number = 50): Promise<PolicyAuditEnvelope> => {
    const params: Record<string, any> = { limit };
    if (action) params.action = action;
    const response = await client.get<PolicyAuditEnvelope>("/api/v1/policies/audit/all", { params });
    return response.data;
  },

  getMetrics: async (policyId: string): Promise<PolicyMetrics> => {
    const response = await client.get<PolicyMetrics>(`/api/v1/policies/${policyId}/metrics`);
    return response.data;
  },

  getPresets: async (): Promise<PolicyPresetRecord[]> => {
    const response = await client.get<PolicyPresetRecord[]>("/api/v1/policies/presets");
    return response.data;
  },

  getObservability: async (
    hours: number = 24,
    limit: number = 50,
  ): Promise<PolicyObservabilityResponse> => {
    const response = await client.get<PolicyObservabilityResponse>(
      "/api/v1/policies/observability/events",
      { params: { hours, limit } },
    );
    return response.data;
  },

  // Policy Engine management
  listEngines: async (): Promise<PolicyEngineRecord[]> => {
    const response = await client.get<PolicyEngineRecord[]>("/api/v1/policies/engines");
    return response.data;
  },

  createEngine: async (data: {
    name: string;
    gateway_id?: string;
  }): Promise<PolicyEngineRecord> => {
    const response = await client.post<PolicyEngineRecord>("/api/v1/policies/engines", data);
    return response.data;
  },

  deleteEngine: async (engineId: string): Promise<void> => {
    await client.delete(`/api/v1/policies/engines/${engineId}`);
  },

  attachGateway: async (engineId: string, gatewayId: string): Promise<void> => {
    await client.post(`/api/v1/policies/engines/${engineId}/attach-gateway`, {
      gateway_id: gatewayId,
    });
  },

  detachGateway: async (engineId: string, gatewayId: string): Promise<void> => {
    await client.post(`/api/v1/policies/engines/${engineId}/detach-gateway`, {
      gateway_id: gatewayId,
    });
  },

  setMode: async (
    engineId: string,
    gatewayId: string,
    mode: "ENFORCE" | "LOG_ONLY",
  ): Promise<void> => {
    await client.post(`/api/v1/policies/engines/${engineId}/set-mode`, {
      gateway_id: gatewayId,
      mode,
    });
  },

  // Gateway listing. Envelope, not a bare array — the old `except Exception` returned a
  // hand-built ACTIVE gateway, asserting the attachment target was up at the exact moment
  // AWS could not be asked.
  listGateways: async (): Promise<GatewayListEnvelope> => {
    const response = await client.get<GatewayListEnvelope>("/api/v1/policies/gateways");
    return response.data;
  },
};

// Prioritization API ---------------------------------------------------------

export type PrioritizationAIType = "Traditional ML" | "Generative AI" | "Agentic AI";
export type PrioritizationComplexity = "Low" | "Medium" | "High";
export type PrioritizationAutomationScope = "Augmentation" | "Co-pilot" | "Full Autonomy";
export type PrioritizationIntegrationDepth =
  | "Single-system batch"
  | "API-connected real-time"
  | "Multi-system orchestration";
export type UseCaseStatus = "Concept" | "Active" | "Pilot" | "Production" | "Paused" | "Archived";
export type GoNoGo = "GO" | "CONDITIONAL GO" | "NO GO";

export interface BusinessValueScores {
  revenue_impact: number;
  cost_savings: number;
  productivity_gains: number;
  customer_experience: number;
  scalability_potential: number;
}
export interface TechnicalFeasibilityScores {
  data_readiness: number;
  technical_complexity: number;
  integration_requirements: number;
  time_to_value: number;
  talent_availability: number;
}
export interface RiskGovernanceScores {
  regulatory_compliance: number;
  data_privacy_security: number;
  ethical_bias_risk: number;
  model_reliability: number;
  autonomous_decision_risk: number;
}
export interface OrgReadinessScores {
  data_infrastructure: number;
  process_maturity: number;
  change_management: number;
  executive_sponsorship: number;
  cross_functional_collab: number;
}
export interface StrategicAlignmentScores {
  mission_criticality: number;
  competitive_advantage: number;
  innovation_potential: number;
}
export interface CostEfficiencyScores {
  implementation_cost: number;
  ongoing_operational_cost: number;
  roi_timeline: number;
}
export interface PrioritizationScores {
  business_value: BusinessValueScores;
  technical_feasibility: TechnicalFeasibilityScores;
  risk_governance: RiskGovernanceScores;
  org_readiness: OrgReadinessScores;
  strategic_alignment: StrategicAlignmentScores;
  cost_efficiency: CostEfficiencyScores;
}
export interface DimensionWeights {
  business_value: number;
  technical_feasibility: number;
  risk_governance: number;
  org_readiness: number;
  strategic_alignment: number;
  cost_efficiency: number;
}
export interface ComputedScore {
  dimension_subtotals: DimensionWeights;
  composite: number;
  risk_score: number;
  readiness_score: number;
  go_no_go: GoNoGo;
}

export interface UseCase {
  use_case_id: string;
  name: string;
  description: string;
  ai_type: PrioritizationAIType;
  business_domain: string;
  complexity: PrioritizationComplexity;
  automation_scope: PrioritizationAutomationScope;
  integration_depth: PrioritizationIntegrationDepth;
  business_owner: string;
  technical_owner: string;
  target_go_live: string;
  status: UseCaseStatus;
  created_at: string;
  updated_at: string;
  created_by?: string | null;
  scores: PrioritizationScores;
  weights: DimensionWeights;
  computed?: ComputedScore | null;
  // The four governance DECLARATIONS four approval gates read (REQ-03, REQ-04, REQ-06,
  // REQ-08). `null` and `undefined` both mean NOT DECLARED; `['none-apply']` on either list
  // means assessed and none apply, which is a different claim. An EMPTY ARRAY is never
  // sent and never returned - the server coerces one to null - so UI code must not use
  // `[]` as a stand-in for either state.
  selected_model_id?: string | null;
  deployment_regions?: string[] | null;
  data_classifications?: string[] | null;
  regulatory_frameworks?: string[] | null;
}

export interface UseCaseCreate {
  name: string;
  description?: string;
  ai_type?: PrioritizationAIType;
  business_domain?: string;
  complexity?: PrioritizationComplexity;
  automation_scope?: PrioritizationAutomationScope;
  integration_depth?: PrioritizationIntegrationDepth;
  business_owner?: string;
  technical_owner?: string;
  target_go_live?: string;
  status?: UseCaseStatus;
  scores?: PrioritizationScores;
  weights?: DimensionWeights;
  // OMITTED rather than null when undeclared. The create path drops nulls
  // (`model_dump(exclude_none=True)`), so either reaches the server as "not declared" -
  // but omitting keeps the payload honest about what the form actually collected.
  selected_model_id?: string | null;
  deployment_regions?: string[] | null;
  data_classifications?: string[] | null;
  regulatory_frameworks?: string[] | null;
}

export interface PrioritizationFramework {
  dimension_weights: DimensionWeights;
  sub_weights: Record<string, Record<string, number>>;
  thresholds: Record<string, Record<string, string>>;
}

export interface DataClassificationOption {
  id: string;
  label: string;
  /** sensitivity | regulated-category | declared-none */
  scheme: string;
  anchor: string;
}

export interface RegulatoryFrameworkOption {
  id: string;
  label: string;
  /**
   * The compliance catalog's framework id, or null when the catalog carries NO controls
   * for this framework. Render the null - declaring such a framework creates an obligation
   * AVA cannot yet evidence, and hiding it would make those terms look identical to the
   * ones with 826 controls behind them.
   */
  catalog_framework: string | null;
}

/**
 * The vocabularies and shapes the four governance declarations accept.
 *
 * FETCHED, NEVER HARD-CODED. A GRC team calibrates these terms, and a second copy in this
 * file would drift from the validator in both directions: a term in the picker the server
 * refuses is a 422 an operator cannot act on, and a term the server accepts but the picker
 * omits is a declaration nobody can make.
 */
export interface DeclarationVocabulary {
  data_classifications: DataClassificationOption[];
  regulatory_frameworks: RegulatoryFrameworkOption[];
  declared_none_term: string;
  aws_region_pattern: string;
  selected_model_pattern: string;
  catalog_framework_count: number;
}

export const prioritizationApi = {
  framework: async (): Promise<PrioritizationFramework> => {
    const response = await client.get<PrioritizationFramework>("/api/v1/prioritization/framework");
    return response.data;
  },
  declarationVocabulary: async (): Promise<DeclarationVocabulary> => {
    const response = await client.get<DeclarationVocabulary>(
      "/api/v1/prioritization/declaration-vocabulary"
    );
    return response.data;
  },
  list: async (status?: UseCaseStatus): Promise<UseCase[]> => {
    const params = status ? { status } : {};
    const response = await client.get<UseCase[]>("/api/v1/prioritization", { params });
    return response.data;
  },
  get: async (id: string): Promise<UseCase> => {
    const response = await client.get<UseCase>(`/api/v1/prioritization/${id}`);
    return response.data;
  },
  create: async (data: UseCaseCreate): Promise<UseCase> => {
    const response = await client.post<UseCase>("/api/v1/prioritization", data);
    return response.data;
  },
  update: async (id: string, data: Partial<UseCaseCreate>): Promise<UseCase> => {
    const response = await client.put<UseCase>(`/api/v1/prioritization/${id}`, data);
    return response.data;
  },
  delete: async (id: string): Promise<UseCase> => {
    const response = await client.delete<UseCase>(`/api/v1/prioritization/${id}`);
    return response.data;
  },
  // Return a create-shaped payload pre-seeded from a catalog use case's evidence.
  preseedFromCatalog: async (catalogUseCaseId: string): Promise<UseCaseCreate> => {
    const response = await client.get<UseCaseCreate>(
      `/api/v1/prioritization/preseed-from-catalog/${catalogUseCaseId}`
    );
    return response.data;
  },
  /**
   * The governed stage + REQ-05 business-case verdict for every use case in Plan's table.
   *
   * FETCHED ALONGSIDE `list()`, NEVER INSTEAD OF IT. The two are separate requests on
   * purpose: Plan's table must keep rendering every row when a Govern store is unreadable,
   * with the two joined columns degraded to "not read". Join the two responses by
   * `use_case_id`.
   */
  lifecycleJoin: async (): Promise<UseCaseLifecycleJoinResponse> => {
    const response = await client.get<UseCaseLifecycleJoinResponse>(
      "/api/v1/prioritization/lifecycle-join"
    );
    return response.data;
  },
};

// Use Case Portfolio Lifecycle API -------------------------------------------
//
// The GOVERNED lifecycle position of a use case, which is a DIFFERENT axis from the Plan
// module's `UseCaseStatus` above. Both are published and the portfolio renders them side
// by side: `declared_status` is the owner's disposition, `stage` is where governance has
// actually taken it. Collapsing them into one field is how two axes become one wrong
// number.

export type LifecycleStage =
  | 'Ideation' | 'Prototype' | 'Prove Value'
  | 'Submitted' | 'Risk Assessed' | 'Threat Modeled' | 'Evaluated'
  | 'Reviewed' | 'Approved' | 'Onboarding' | 'Deployed' | 'Revalidated'
  | 'Suspended' | 'Decommissioned';

// ── the Plan-side lifecycle / business-case join ────────────────────────────────
//
// `GET /api/v1/prioritization/lifecycle-join`, consumed by `components/Prioritization.tsx`
// to render its Governed stage and Business case columns. Shapes re-derived from
// `backend/src/models/use_case_lifecycle_join.py`, not guessed.
//
// `JoinStoreRead` below is NOT the `JoinCoverage` declared further down - different fields,
// different producer, no collision. Coverage answers "how much of the population could be
// measured"; a store read answers "did this one store answer at all".

/** Why a row has, or has not, a governed stage. THREE facts, never two. */
export type UseCaseStageState = 'registered' | 'not-registered' | 'unreadable';

/** Whether a business case is attributed to the use case, with the same third value. */
export type UseCaseBusinessCaseState = 'attached' | 'not-attached' | 'unreadable';

/**
 * The REQ-05 ("Business justification documented") verdict for one use case, derived from
 * its governed stage. SIX values, and a renderer must handle all six:
 *
 *  * `not-needed-yet`    - pre-governance, or not registered at all. An expected absence.
 *  * `needed-to-advance` - at Submitted, which is the stage REQ-05 gates the exit from.
 *  * `attached`          - a business case names it. Wins at EVERY stage, including the
 *                          pre-governance ones.
 *  * `missing-past-gate` - PAST Submitted with nothing attached. The only value on this
 *                          axis that is a control finding rather than a status, so it must
 *                          be rendered as the strongest of the six.
 *  * `not-applicable`    - a terminal stage (Suspended / Decommissioned): not advancing, so
 *                          there is no gate for a business case to be needed for.
 *  * `unknown`           - a store could not be READ. Never a guess, and never "absent".
 */
export type BusinessCaseRequirement =
  | 'not-needed-yet'
  | 'needed-to-advance'
  | 'attached'
  | 'missing-past-gate'
  | 'not-applicable'
  | 'unknown';

/** One store's read, reported separately so one outage cannot poison the other two. */
export interface JoinStoreRead {
  store: 'plan' | 'lifecycle' | 'business-cases';
  /** Whether the READ succeeded, not whether it returned rows. An empty store that answered is live=true. */
  live: boolean;
  /** `prioritization` | `dynamodb` | `memory` | `business-cases` | `unavailable` | `not-wired`. */
  source: string;
  /** NULL on a failed or unwired read - never 0, which would claim a measured empty store. */
  rows_read: number | null;
  /** Lifecycle store only; null elsewhere. */
  unparseable_rows: number | null;
  /** Business-case store only: how many of `rows_read` carry a `scope_use_case_id`. */
  attributed_rows: number | null;
  note: string | null;
}

export interface UseCaseLifecycleJoinRow {
  use_case_id: string;
  name: string;
  /** Null when `stage_state` is 'not-registered' OR 'unreadable' - read stage_state to tell them apart. */
  governed_stage: LifecycleStage | null;
  governed_band: 'pre-governance' | 'governance' | 'terminal' | null;
  /** 1-based pipeline position. Null for a terminal stage (an outcome is not a step) and for no stage. */
  governed_position: number | null;
  stage_state: UseCaseStageState;
  business_case: UseCaseBusinessCaseState;
  /** Empty both when none is attributed AND when the store was unreadable; `business_case` disambiguates. */
  business_case_ids: string[];
  business_case_requirement: BusinessCaseRequirement;
  /** Always populated. Render it with the verdict - a bare `missing-past-gate` chip is an unanswerable accusation. */
  requirement_note: string;
}

export interface UseCaseLifecycleJoinResponse {
  rows: UseCaseLifecycleJoinRow[];
  total: number;
  /** Total map: every key always present, including zeros. Sums to `total`. */
  by_stage_state: Record<UseCaseStageState, number>;
  /** Total map: every key always present, including zeros. Sums to `total`. */
  by_requirement: Record<BusinessCaseRequirement, number>;
  plan: JoinStoreRead;
  lifecycle: JoinStoreRead;
  business_cases: JoinStoreRead;
  /**
   * The CONJUNCTION of the three blocks above, so it answers "was everything read" and the
   * blocks answer "what failed". DO NOT gate stage rendering on this: a process with no
   * lifecycle TABLE configured reports `lifecycle.source: 'memory'` and `live: false` while
   * every stage is genuinely known and `stage_state` is `registered`. Gate on
   * `lifecycle.live` / `stage_state` instead.
   */
  live: boolean;
  source: string;
  note: string | null;
}

export interface StageHistoryEntry {
  stage: LifecycleStage;
  at: string;
  actor: string;
  reason: string | null;
  /** null only on the first entry, where there genuinely was no prior stage. */
  from_stage: LifecycleStage | null;
}

export interface UseCaseLifecycleResponse {
  use_case_id: string;
  /** null means NEVER GOVERNED - not "at the first stage". Do not default it. */
  stage: LifecycleStage | null;
  governed: boolean;
  history: StageHistoryEntry[];
  days_in_stage: number | null;
  /** Read from the server's transition table so a UI cannot offer a move it would refuse. */
  legal_next_stages: LifecycleStage[];
  live: boolean;
  source: string;
  note: string | null;
}

export interface UseCaseStageBucket {
  stage: LifecycleStage;
  band: string;
  /** null for a terminal stage: an outcome, not a funnel step. */
  position: number | null;
  /** Where use cases are NOW. */
  count: number;
  /** From stage history - the only honest funnel basis. */
  ever_reached: number;
  /** Entered the lifecycle at this stage, which is what makes ever_reached non-monotonic. */
  entered_directly: number;
  // NOTE: there is deliberately no `drop_from_previous`. It produced -1 on real data.
}

/**
 * Control posture: whether the controls a use case's tier REQUIRES are in place.
 *
 * THE TWO BLOCKS ARE NEVER SUMMED, and that is the whole contract. `cumulative` (policies
 * and testing) and `replace` (approver, oversight, revalidation) are different arithmetics -
 * a Tier 4 use case owes sixteen separate accumulated items and exactly one approver, one
 * oversight model and one cadence. Any single number over both has to pick a denominator and
 * none is defensible; the platform this methodology came from summed them anyway and reached
 * 300%. There is deliberately no combined field to render.
 *
 * Field names re-derived from `model_fields`, not guessed.
 */
export type ControlState = 'in-place' | 'not-in-place' | 'not-observable';
export type ControlKind = 'cumulative' | 'replace';

export interface ControlObservation {
  dimension: string;
  kind: ControlKind;
  item: string;
  /** The tier that introduced a CUMULATIVE item. Null on a replace dimension - no ladder. */
  introduced_at_tier: number | null;
  state: ControlState;
  /**
   * The named signal behind an observed verdict. MANDATORY on in-place and not-in-place,
   * and null on not-observable - a verdict with no signal is an assertion.
   */
  signal: string | null;
  reason: string;
}

export interface ControlBlock {
  kind: ControlKind;
  observations: ControlObservation[];
  in_place: number;
  not_in_place: number;
  /** A PLATFORM gap, not a use-case failure. Never render these as failures. */
  not_observable: number;
  total: number;
  /** in_place + not_in_place. The only defensible denominator for this block. */
  observed_denominator: number;
  /**
   * NEVER RENDER THIS WITHOUT `coverage_pct` BESIDE IT. On a Tier 4 use case it reads 100.0
   * off a denominator of ONE out of sixteen obligations - honest, and a catastrophic chip
   * alone. Null when nothing could be observed, because 0 of 0 is not 0%.
   */
  pct_of_observed: number | null;
  /** observed_denominator / total. The companion to the field above, not optional. */
  coverage_pct: number;
  basis: string;
}

export interface ControlPosture {
  use_case_id: string;
  tier: number | null;
  tier_label: string | null;
  tier_is_signed: boolean | null;
  /** NULL, never an empty block, when `applies` is false - an empty block reads as
   *  "this tier requires no controls", which is false for every tier. */
  cumulative: ControlBlock | null;
  replace: ControlBlock | null;
  applies: boolean;
  reason: string;
}

export interface UseCasePortfolioRow {
  use_case_id: string;
  name: string | null;
  stage: LifecycleStage | null;
  governed: boolean;
  days_in_stage: number | null;
  declared_status: string | null;
  risk_score: number | null;
  /** True = never scored, so risk_score is arithmetic on defaults. null = unknown. */
  scoring_is_default: boolean | null;
  // Inherited from Plan. These were ALREADY on the wire and absent from this interface, so
  // the board could not render cost or value at all - a narrower type is safe at runtime
  // and silently costs the surface a column. Names re-derived from `model_fields`.
  ai_type: string | null;
  business_domain: string | null;
  cost_usd: number | null;
  npv: number | null;
  /** True = the business case still holds seeded sample figures, so npv is not a forecast. */
  value_inputs_are_default: boolean | null;
  agent_count: number;
  agents_complete: boolean;
  // ── the risk TIER, which is NOT the risk SCORE ──────────────────────────────
  //
  // Both are on this row and they measure different things on different inputs.
  // `risk_score` is Plan's 1-25 arithmetic over 26 sub-scores and is 9 for every use case
  // in this estate because nothing has been scored. `risk_tier` is Govern's 1-4 assignment
  // under the operator's methodology and exists only when somebody RECORDED one. Rendering
  // them as two views of one judgement is wrong; rendering "risk 9 / Tier 1" is wrong
  // twice, because the 9 is a default and the Tier 1 would be invented.
  /** 1-4 from a RECORDED tier. Null = nobody has tiered it, and NEVER means Tier 1. */
  risk_tier: number | null;
  risk_tier_label: string | null;
  /** False makes the tier arithmetic rather than a decision. Null = no record at all. */
  tier_is_signed: boolean | null;
  /**
   * `unknown` is a REAL answer here (untiered, never deployed) and is never a synonym for
   * `current`. NULL is different again: it means the tier store could not be read, so
   * nothing was computed - `tier_coverage` is the only field that says which.
   */
  revalidation_status: 'current' | 'due-soon' | 'overdue' | 'unknown' | null;
  revalidation_due_at: string | null;
  tier_coverage: JoinCoverage | null;
}

export interface UseCasePortfolioResponse {
  rows: UseCasePortfolioRow[];
  funnel: UseCaseStageBucket[];
  total_use_cases: number;
  governed_count: number;
  ungoverned_count: number;
  unscored_count: number | null;
  unparseable_lifecycle_rows: number;
  live: boolean;
  source: string;
  note: string | null;
}

/**
 * Store-wide: did a POLICY decide each approval, or did nothing decide it?
 *
 * TWO SIGNALS, AND THEY MUST NOT BE MERGED AT THE DISPLAY SITE EITHER. The tri-state fields
 * (`fields_*`) are written by the current writer on every row; measured 2026-12-02 they are
 * present on 0 of 94 rows, because no stored row came from it. The legacy evidence
 * (`evidence_*`, from `policy_id` + `verdict_snapshot`) is present on all 89 deployed rows.
 * Each set partitions `store_total` independently.
 *
 * `field_gap_rate` IS NULL WHEN NO ROW CARRIES THE FIELDS and must render as NOT-MEASURED.
 * Rendering `0%` there would report "no governance gaps" for a signal that measured nothing -
 * and it is the ONE rate here whose denominator can be empty. `fields_coverage_rate` of 0.0
 * is a real measurement by contrast (rows exist, none carries the fields), so it renders as a
 * number.
 */
export interface PolicyEvidenceCensus {
  store_total: number;
  fields_governed: number;
  fields_policy_gap: number;
  fields_wiring_gap: number;
  fields_absent: number;
  /** OVERLAY, not a bucket: may also be counted in one of the four above. */
  fields_store_unreadable: number;
  evidence_complete: number;
  evidence_absent: number;
  /** Exactly one of id / snapshot. Neither proves nor disproves a policy decision. */
  evidence_partial: number;
  /** Subset of `evidence_absent`: approved, and unable to name the approving policy. */
  approved_without_evidence: number;
  fields_coverage_rate: number | null;
  /** NULL when `fields_absent === store_total`. Never render as 0%. */
  field_gap_rate: number | null;
  evidence_absent_rate: number | null;
}

export interface ApprovalScopeCoverage {
  by_use_case: Record<string, number>;
  store_total: number;
  attributed_total: number;
  unattributed_total: number;
  unattributed_decided: number;
  attribution_rate: number | null;
  /** Null when the read was not live - an unreadable store cannot answer the question. */
  policy_evidence: PolicyEvidenceCensus | null;
  truncated: boolean;
  live: boolean;
  source: string;
  note: string | null;
}

export interface JoinCoverage {
  source: string;
  complete: boolean;
  measured: number;
  unmeasured: number;
  /** Mandatory whenever `complete` is false. */
  note: string | null;
}

export interface StructurallyAbsent {
  entity: string;
  reason: string;
}

export interface UseCasePortfolioDetail {
  use_case_id: string;
  name: string | null;
  stage: LifecycleStage | null;
  governed: boolean;
  days_in_stage: number | null;
  plan: {
    declared_status: string | null;
    risk_score: number | null;
    /**
     * True = every one of the 26 sub-scores is still the model default, so `risk_score`
     * AND `go_no_go` (and the composite and readiness figures) are arithmetic on an
     * untouched form. Null = the raw scores could not be read, which is a third state.
     *
     * Was absent from this type and from the server's detail response, while the BOARD
     * published it - so this page rendered a bold 9 with "Self-assessed CONDITIONAL GO"
     * for a use case the pipeline card called "not assessed".
     */
    scoring_is_default: boolean | null;
    go_no_go: string | null;
    business_owner: string | null;
    technical_owner: string | null;
    business_case_count: number;
    coverage: JoinCoverage;
    out_of_scope: StructurallyAbsent[];
  };
  build: {
    agent_count: number;
    agent_names: string[];
    coverage: JoinCoverage;
    deployments: StructurallyAbsent;
  };
  finops_hint: string;
  live: boolean;
  source: string;
  note: string | null;
}

export interface LifecycleStageMeta {
  stage: LifecycleStage;
  band: string;
  position: number | null;
  legal_next_stages: LifecycleStage[];
  requires_reason: boolean;
}

export interface ReadinessBlockerRef {
  use_case_id: string;
  use_case_name: string | null;
  requirement_id: string;
  requirement: string;
  /** met | unmet | unmeasurable - three-valued on purpose. */
  verdict: string;
}

export interface UseCaseReadinessRow {
  use_case_id: string;
  name: string | null;
  current_stage: LifecycleStage | null;
  next_stage: LifecycleStage | null;
  /** False for a pre-governance or terminal stage: nothing is attested there. */
  requirements_apply: boolean;
  ready: boolean;
  blocker_count: number;
  unmeasurable_count: number;
  /** null when nothing was measurable - NOT 0, and the denominator excludes unknowns. */
  readiness_pct: number | null;
}

export interface PortfolioReadinessResponse {
  rows: UseCaseReadinessRow[];
  total_use_cases: number;
  ready_count: number;
  /** Governed, at a gate, not ready. NEVER render this alone - see the field below. */
  blocked_count: number;
  /**
   * Of `blocked_count`, how many are blocked ONLY by unmeasurable requirements - nothing
   * unmet, so there is no work for anyone to do.
   *
   * ADDED 2026-11-30 because the aggregate was collapsing the three-valued verdict back
   * into two at the headline. Row-level rendering never confused them (unmeasurable is
   * slate, never rose, and a test pins that), but `blocked_count` merged "somebody has work
   * to do" with "this platform cannot produce the evidence" - and the aggregate is the
   * number read first. A rendered note already said "N of M blockers are UNMEASURABLE" and
   * was not enough, because the count beside it still said blocked in rose.
   *
   * In the platform this gate table was ported from, every one of these would have reported
   * READY: its verdict was a boolean and absent evidence passed.
   */
  blocked_by_unmeasurable_only_count: number;
  /** Pre-governance or terminal: no requirement list applies, which is not "0 of 0 met". */
  not_applicable_count: number;
  ungoverned_count: number;
  top_blockers: ReadinessBlockerRef[];
  distinct_blocking_requirements: number;
  live: boolean;
  source: string;
  note: string | null;
}

export interface GateRequirementResult {
  /** REQ-01..REQ-31. Named `id` on the wire, not `requirement_id`. */
  id: string;
  /** The requirement sentence. Named `name` on the wire, not `requirement`. */
  name: string;
  /** met | unmet | unmeasurable. A gate cannot be ready over an unmeasurable. */
  verdict: string;
  /** What was actually read, so the verdict is auditable rather than asserted. */
  observed: string | null;
  /** Which evaluator answered. */
  source_check: string;
  /** The signal it read, so a reader can go and look at the same thing. */
  signal: string;
  threshold: number | null;
  unmeasurable_kind: string | null;
  /** Why it cannot be measured. Named `reason` on the wire, not `unmeasurable_reason`. */
  reason: string | null;
  /** Set when the ported check was narrowed; names the half that was dropped. */
  narrowed_from: string | null;
  /** The defect in the source platform's version of this check, where there was one. */
  source_defect: string | null;
}

export interface ReadinessBlocker {
  requirement_id: string;
  requirement: string;
  verdict: string;
  reason: string | null;
}

/**
 * Who must sign a transition once the stage's approver and the use case's RISK TIER are
 * reconciled. Two approver maps exist on different axes - the ported gate table names one
 * per TRANSITION (competence: Security Team reads a threat model), the tiering methodology
 * names one per TIER (seniority: a Tier 4 payment agent needs the committee and the CRO) -
 * and the effective approver is the more senior on a stated ladder, with BOTH published.
 *
 * Field names re-derived from `EffectiveApprover.model_fields` rather than guessed: the
 * last three types hand-written on this surface declared `requirement_id` where the server
 * sends `id`, and typed `blockers` as `string[]` against a list of objects, which rendered
 * "[object Object]" on screen.
 */
export interface EffectiveApprover {
  /** Null when NEITHER map names one, and never defaulted to a name. */
  approver: string | null;
  source: 'tier' | 'stage' | 'both-agree' | 'neither';
  /** Published even when it lost, so the competence signal is never dropped. */
  stage_approver: string | null;
  /** Published even when it lost. */
  tier_approver: string | null;
  tier: number | null;
  /** Whether the tier was RECORDED by a named approver, or merely computed. */
  tier_is_signed: boolean;
  /** True when the escalation rests on an UNSIGNED tier - render as a recommendation. */
  advisory: boolean;
  /** True when the two named bodies cannot be ranked. Neither is then chosen. */
  ambiguous: boolean;
  reason: string;
  candidates: string[];
}

export interface UseCaseReadinessResponse {
  use_case_id: string;
  current_stage: LifecycleStage | null;
  next_stage: LifecycleStage | null;
  /**
   * THE STAGE'S ANSWER ALONE. Read `effective_approver` for the one that accounts for the
   * use case's risk tier - rendering this field as "who signs" understates a Tier 4 use
   * case, whose gate table entry may name Platform Engineering.
   */
  approver: string | null;
  /**
   * Null ONLY when the tier store could not be read, which is NOT the same as an untiered
   * use case: that resolves to the stage's approver with a stated reason. So null means
   * "we cannot tell you whether a seniority floor applies", and must not render as "none".
   */
  effective_approver: EffectiveApprover | null;
  /** Null when no gate applies at this stage. */
  auto_advance: boolean | null;
  ready: boolean;
  requirements: GateRequirementResult[];
  met_count: number;
  unmet_count: number;
  unmeasurable_count: number;
  total_requirements: number;
  readiness_pct: number | null;
  /**
   * The denominator `readiness_pct` was computed over, and what it counted. Published
   * because a percentage whose denominator excludes unknowns means something different
   * from one that folds them in, and the number alone cannot say which it is.
   */
  readiness_basis: string | null;
  readiness_denominator: number | null;
  /** OBJECTS, not strings - typing this as string[] rendered "[object Object]". */
  blockers: ReadinessBlocker[];
  requirements_apply: boolean;
  not_applicable_reason: string | null;
  /** pre-governance | governance | terminal. */
  band: string | null;
  name: string | null;
  live: boolean;
  source: string;
  note: string | null;
}

// ── Use-case risk tiering ──────────────────────────────────────────────────
//
// EVERY FIELD NAME BELOW WAS READ OFF THE WIRE OR OUT OF `model_fields`, never off a
// docstring. The Approvals list shipped blank rows in this same module because the client
// declared `requirement_id` / `requirement` / `unmeasurable_reason` while the server sends
// `id` / `name` / `reason` - and TypeScript cannot catch that, because both sides are
// hand-written and agree with themselves.

/** 1-4. The server sends an int; there is no Tier 0 and no Tier 5. */
export type UseCaseRiskTier = 1 | 2 | 3 | 4;

/**
 * One policy or testing control, tagged with the tier that INTRODUCED it.
 *
 * This field is what makes the cumulative dimensions renderable: a Tier 4 control set lists
 * eleven policies, and only three of them are Tier 4's own. Without `introduced_at_tier` the
 * inherited eight are indistinguishable from the added three.
 */
export interface TierControlItem {
  item: string;
  introduced_at_tier: UseCaseRiskTier;
}

export interface TierControlSet {
  tier: UseCaseRiskTier;
  tier_label: string;
  /** REPLACES at each tier, never accumulates. */
  approver: string;
  /** REPLACES. */
  oversight: string;
  /** REPLACES. Tier 4 is six-monthly INSTEAD of annually, not as well as. */
  revalidation: string;
  /** CUMULATIVE: tiers 1..N, each item carrying the tier it came in at. */
  policies: TierControlItem[];
  /** CUMULATIVE. */
  testing: TierControlItem[];
  policies_added_at_this_tier: string[];
  testing_added_at_this_tier: string[];
  calibration_examples: string[];
  /** Which of the five dimensions add rather than replace. */
  cumulative_dimensions: string[];
}

export interface TierFactorLevel {
  score: number;
  label: string;
  anchor: string;
}

export interface TierRiskFactor {
  id: string;
  name: string;
  description: string;
  /** Exactly three levels on the wire (a Tuple of three server-side). */
  scale: TierFactorLevel[];
  /** What in the repository the factor was seeded from. */
  evidence: string;
  /** True for the three factors named verbatim in the operator's Tier 4 row. */
  tier_4_component: boolean;
}

export interface TierMethodologyRule {
  id: string;
  statement: string;
  /** What the rule is NOT - a mean, a weighted composite, a cutoff. */
  is_not: string[];
  why: string;
}

export interface Tier4ConditionSpec {
  factor_id: string;
  condition: string;
  qualifying_score: number;
}

export interface Tier4PredicateSpec {
  source_statement: string;
  conditions: Tier4ConditionSpec[];
  /** "ALL" - a conjunction, not a threshold. */
  conjunction: string;
  note: string;
}

export interface TierControlDimensionSpec {
  dimension: string;
  cumulative: boolean;
  note: string;
}

export interface TierConsideredFactor {
  candidate: string;
  evidence: string;
  why_not_seeded: string;
}

export interface TierFactorSetProvenance {
  status: string;
  /** FALSE today. The factor set is a proposal, not signed methodology. */
  confirmed_by_operator: boolean;
  factor_count: number;
  factor_set_fingerprint: string;
  confirmed: string[];
  not_confirmed: string[];
  factors_considered_and_not_seeded: TierConsideredFactor[];
  calibration_invitation: string;
}

export interface TieringMethodologyResponse {
  tiers: TierControlSet[];
  factors: TierRiskFactor[];
  /** `{ min: 1, max: 3 }` on the wire - a Dict[str, int] server-side. */
  factor_score_scale: Record<string, number>;
  rules: TierMethodologyRule[];
  tier_4_predicate: Tier4PredicateSpec;
  control_dimensions: TierControlDimensionSpec[];
  provenance: TierFactorSetProvenance;
  evidence_requirement: string;
  live: boolean;
  source: string;
  note: string;
}

export interface Tier4ConditionResult {
  factor_id: string;
  factor_name: string;
  condition: string;
  qualifying_score: number;
  /** null = unscored. Not 0. */
  score: number | null;
  /** THREE-VALUED: true, false, or null for "not scored, so not ruled out". */
  met: boolean | null;
}

export interface Tier4PredicateResult {
  source_statement: string;
  conditions: Tier4ConditionResult[];
  qualifies: boolean;
  /** True when a condition is unscored: Tier 4 is still REACHABLE, not ruled out. */
  undetermined: boolean;
  note: string;
}

export interface UseCaseComputedTier {
  /** NULL when nothing is scored. Deliberately not Tier 1. */
  tier: UseCaseRiskTier | null;
  tier_label: string | null;
  /** `tier-4-predicate` | `max-of-factors` | `unscored`. Which rule produced the tier. */
  determined_by: string;
  max_factor_score: number | null;
  /** The factor(s) carrying the max. Empty under the Tier 4 predicate - no max was used. */
  driving_factors: string[];
  scored_count: number;
  unscored_factors: string[];
  /** True whenever any factor is unscored: the tier is then a FLOOR, not a measurement. */
  provisional: boolean;
  tier_4_predicate: Tier4PredicateResult;
  rule_note: string;
  /** Null when there is no tier, so there is no control set to publish. */
  controls: TierControlSet | null;
}

export interface UseCaseTierRecord {
  use_case_id: string;
  tier: UseCaseRiskTier | null;
  tier_label: string | null;
  /** All ten factor ids, null for an unscored one. */
  factor_scores: Record<string, number | null>;
  /** Who SIGNED it. Routinely not the person who typed it in - see `recorded_by`. */
  approver: string;
  recorded_at: string;
  recorded_by: string;
  rationale: string | null;
  determined_by: string;
  provisional: boolean;
  unscored_factors: string[];
  factor_set_fingerprint: string;
  factor_set_status: string;
}

export interface UseCaseTierDelta {
  /** null when there is nothing to compare - NOT "they disagree". */
  agree: boolean | null;
  recorded_tier: UseCaseRiskTier | null;
  computed_tier: UseCaseRiskTier | null;
  /** True when the factor set was recalibrated after the signature. */
  factor_set_changed_since_signing: boolean;
  reason: string;
}

export interface UseCaseTierResponse {
  use_case_id: string;
  recorded: UseCaseTierRecord | null;
  /** What a named person SIGNED. */
  recorded_tier: UseCaseRiskTier | null;
  approved: boolean;
  computed: UseCaseComputedTier;
  /** Arithmetic over the record's own scores under TODAY's rules. A separate field. */
  computed_tier: UseCaseRiskTier | null;
  delta: UseCaseTierDelta;
  methodology: TierFactorSetProvenance;
  live: boolean;
  /** `dynamodb` | `memory` | `unavailable` | `invalid-id`. */
  source: string;
  note: string | null;
}

/**
 * The recording body. THERE IS DELIBERATELY NO TIER FIELD.
 *
 * The server derives the tier from the ten scores and refuses a body carrying `tier`,
 * `risk_tier`, `tier_label`, `computed_tier` or `recorded_tier` with a 422 naming the key.
 * A caller who could name the tier would be naming the approver, the control set and the
 * revalidation cadence with it, since all three follow from the tier. Adding one here to
 * "help" the server would make every submission a 422.
 */
export interface TierAssignmentRequest {
  /** Factor id to 1-3, or null/omitted for unscored. A PARTIAL scoring is accepted. */
  factor_scores: Record<string, number | null>;
  approver: string;
  rationale?: string;
  /** Overridden by the server with the authenticated principal when there is one. */
  actor?: string;
}

/**
 * The PROPOSAL body. NOTE THE ABSENCE OF `approver`, which is the whole distinction.
 *
 * Sending one is a 422, not a silent drop - the server refuses it by name. Typing the field
 * as `never` would be the TypeScript way to say that, but it would not stop an object built
 * at runtime from carrying it, and the server's refusal is the guarantee that counts.
 */
export interface TierProposalRequest {
  /** Factor id to 1-3, or null/omitted for unscored. A PARTIAL proposal is accepted. */
  factor_scores: Record<string, number | null>;
  rationale?: string;
  /** Overridden by the server with the authenticated principal when there is one. */
  actor?: string;
}

/**
 * An UNSIGNED tier proposal. NOT evidence - `UseCaseTierRecord` is the signed artifact.
 *
 * `proposed_by` IS NOT AN APPROVER and must never be rendered as one: it is who did the
 * scoring. The evidence taxonomy wants the scores, an approver AND a date; this has two of
 * the three, which is why REQ-07 reports it as `unmeasurable:tier-unsigned` rather than met.
 *
 * `tier` is the tier DERIVED when the proposal was made, stored rather than recomputed on
 * read - so what an approver sees is the tier that was actually proposed, even if the factor
 * set has moved since. `factor_set_fingerprint` is how a reader can tell that it has.
 */
export interface UseCaseTierProposal {
  use_case_id: string;
  /** 1-4, or null when not a single factor was scored. NEVER defaults to Tier 1. */
  tier: number | null;
  tier_label: string | null;
  /** All ten factor ids. Null means unscored - never 0, never a default. */
  factor_scores: Record<string, number | null>;
  proposed_at: string;
  /** Who SCORED it. Not an approver. */
  proposed_by: string;
  rationale: string | null;
  determined_by: string;
  /** True when any factor was unscored, in which case `tier` is a FLOOR (the rule is a max). */
  provisional: boolean;
  unscored_factors: string[];
  factor_set_fingerprint: string;
  factor_set_status: string;
  /** Which surface scored it, e.g. `plan-score-step`. Descriptive, not load-bearing. */
  proposed_from: string;
}

// ── Use-case evidence package ──────────────────────────────────────────────

export type UseCaseEvidenceDomainName =
  | 'purpose' | 'risk' | 'control' | 'oversight' | 'resilience' | 'assurance';

/**
 * THREE states, and the third is not a worse version of the second.
 *
 * `collected` - a real artifact was read; `observed` says what and from where.
 * `collectable` - AVA holds a signal that can produce it and has not: not requested,
 *   denied, an empty population, or a join that has not been built. Outstanding WORK.
 * `not-collectable` - AVA holds no signal at all. A PLATFORM GAP that no work on the use
 *   case will close. The source platform had only collected/collecting, so these two were
 *   one string and every platform gap looked like somebody's unfinished task.
 */
export type UseCaseEvidenceStatus = 'collected' | 'collectable' | 'not-collectable';

/**
 * Mirrors `EvidenceGapKind` in `models/govern_use_case_evidence.py`, which itself mirrors
 * the gate engine's `UnmeasurableKind` value for value and adds `join-not-wired`.
 *
 * WIDENED 2026-12-02 from seven members to twelve, and the two halves of that are
 * different findings. `not-declared` and `not-durable` are NEW kinds; the other three
 * (`not-applicable`, `not-tiered`, `tier-unsigned`) were added to the server on
 * 2026-12-01 and never reached this union, so three values the wire could already send
 * had no declared type and no rendered gloss.
 *
 * `not-declared` is EMPHATICALLY NOT `no-population`: an assessed "none apply" is a
 * completed governance step, and an unanswered question is an omission. Letting the second
 * read as the first is the source platform's defect this vocabulary exists to refuse.
 * It is equally not `read-failed`, which claims a store is broken.
 */
export type UseCaseEvidenceGapKind =
  | 'no-signal' | 'not-requested' | 'read-failed' | 'not-declared' | 'not-durable'
  | 'unscored-defaults' | 'partial-coverage' | 'no-population' | 'join-not-wired'
  | 'not-applicable' | 'not-tiered' | 'tier-unsigned';

export type UseCaseEvidenceProvenance = 'auto' | 'manual';

/** `account` items are true of the whole account, not of this use case. Load-bearing. */
export type UseCaseEvidenceScope = 'use-case' | 'account';

/**
 * Whether the item is asked of this use case YET.
 *
 * `not-expected-yet` is not a gap. A pre-governance use case has attested nothing because
 * nothing is yet asked of it, and the platform this was ported from renders exactly that
 * state as a full checklist of red crosses.
 */
export type UseCaseStageExpectation = 'expected' | 'not-expected-yet' | 'expectation-unknown';

export interface UseCaseEvidenceItem {
  id: string;
  domain: UseCaseEvidenceDomainName;
  name: string;
  description: string;
  status: UseCaseEvidenceStatus;
  gap_kind: UseCaseEvidenceGapKind | null;
  /** WHY it cannot be collected. The most useful text on the panel. */
  reason: string | null;
  scope: UseCaseEvidenceScope;
  provenance: UseCaseEvidenceProvenance | null;
  collector: string | null;
  provenance_label: string | null;
  source: string | null;
  /** What was actually READ, for a collected item. */
  observed: string | null;
  expectation: UseCaseStageExpectation;
  expectation_reason: string;
  first_expected_at: LifecycleStage;
  /** Set when the ported check was narrowed; names the half that was dropped. */
  narrowed_from: string | null;
}

export interface UseCaseEvidenceDomain {
  domain: UseCaseEvidenceDomainName;
  /** The operator's own clause numbers, e.g. ['2.13-2.15']. */
  clauses: string[];
  definition: string;
  items: UseCaseEvidenceItem[];
  collected_count: number;
  collectable_count: number;
  not_collectable_count: number;
  total_count: number;
  expected_count: number;
  not_expected_yet_count: number;
  expectation_unknown_count: number;
  /** Expected, collectable, not collected. The only number here that means WORK. */
  gap_count: number;
  /** Expected and NOT collectable. Nobody closes these by working harder. */
  platform_gap_count: number;
  coverage_note: string;
}

export interface UseCaseEvidenceResponse {
  use_case_id: string;
  name: string | null;
  current_stage: LifecycleStage | null;
  band: string | null;
  evidence_expected_at_stage: boolean;
  no_evidence_expected_reason: string | null;
  domains: UseCaseEvidenceDomain[];
  collected_count: number;
  collectable_count: number;
  not_collectable_count: number;
  total_count: number;
  gap_count: number;
  platform_gap_count: number;
  /**
   * A REAL SHA-256 over the canonical serialization of the items published, recomputable by
   * any reader. It establishes only that the list was not altered between production and
   * reading. It is NOT tamper-evidence - the digest travels in the same unsigned document
   * as the content it covers - and must never be labelled as integrity or tamper-evidence.
   */
  content_sha256: string | null;
  live: boolean;
  source: string;
  note: string | null;
}

export interface EvidenceTaxonomySignal {
  id: string;
  name: string;
  description: string;
  first_expected_at: LifecycleStage;
  scope: UseCaseEvidenceScope;
  /** Whether AVA knows how to read it AT ALL - not whether it has been read. */
  collectable_in_principle: boolean;
  source: string | null;
  provenance: UseCaseEvidenceProvenance | null;
  collector: string | null;
  provenance_label: string | null;
  /** Behind `include_live_signals`: the read is slow or billable. */
  needs_live_signals: boolean;
  gap_reason: string | null;
  narrowed_from: string | null;
}

export interface EvidenceTaxonomyDomain {
  domain: UseCaseEvidenceDomainName;
  clauses: string[];
  definition: string;
  signals_available: EvidenceTaxonomySignal[];
  signals_unavailable: EvidenceTaxonomySignal[];
  available_count: number;
  unavailable_count: number;
  total_count: number;
}

export interface EvidenceTaxonomyResponse {
  domains: EvidenceTaxonomyDomain[];
  domain_count: number;
  item_count: number;
  available_count: number;
  unavailable_count: number;
  /** Of the available items, how many sit behind a slow or billable read. */
  billable_count: number;
  live: boolean;
  source: string;
  note: string | null;
}

// ── governance artefacts: the store behind REQ-10 / 11 / 12 / 27 ──────────────
//
// A RECORD IS NOT THE ARTEFACT, and these types are shaped so a component cannot forget it.
// `verdict` is a three-valued union rather than a boolean, `evidence_strength` ranks the
// record without validating it, and `claim` / `does_not_claim` are REQUIRED strings that
// travel with every signal - a verdict of `recorded` rendered alone reads as "this control
// is in place", which is not what the store supports.

/** The four artefact kinds. One per approval-gate requirement that had no signal. */
export type ArtefactKind =
  // REQ-10 was named "MAESTRO/STRIDE threat model completed" until 2026-11-30. The old name
  // asserted two methodologies that nothing checks, which the artefact kind spec disclaimed
  // in the same object. The declared lens now rides on `method`, with `lens_reference`
  // recording where that lens is published.
  //
  // THESE LINES ARE DELIBERATELY NOT A TRAILING COMMENT, and the first version was. A
  // trailing `//` on the union member below survives `test_use_case_artefact_honesty`'s
  // `codeOnly`, which strips only comments that START a line (/^\s*\/\/.*$/gm) - and that
  // comment contained a semicolon, so `tsUnion`'s `slice(start, indexOf(';', start))`
  // truncated the union after its FIRST member. The gate read 1 of 4 kinds and went red
  // against the Python enum. A full-line comment is stripped and cannot do this.
  | 'threat-model'
  | 'architecture'      // REQ-11 Architecture documented
  | 'dependency-map'    // REQ-12 Dependencies mapped
  | 'drift-baseline';   // REQ-27 Drift detection baseline set

/** How the artefact is pointed at. Decides `evidence_strength` server-side. */
export type ArtefactReferenceKind = 'url' | 's3-uri' | 'document-name' | 'inline-text';

/**
 * What the store can support about one record. NOT a boolean and not ordered here.
 *
 * `asserted` - a claim with no locator. `referenced` - a locator AVA HAS NOT RESOLVED.
 * `held` - the text is in the store, so a recomputable digest exists. None means verified.
 */
export type ArtefactEvidenceStrength = 'asserted' | 'referenced' | 'held';

/**
 * THREE-VALUED, and the third value is why this is not a boolean.
 *
 * `recorded` met · `absent` a MEASURED absence (unmet) · `unknown` the store could not be
 * read or the anchor was malformed (UNMEASURABLE). A renderer must not draw `unknown` as a
 * failure: it is an outage, not work somebody left undone.
 */
export type ArtefactVerdict = 'recorded' | 'absent' | 'unknown';

export interface ArtefactRecord {
  artefact_id: string;
  use_case_id: string;
  kind: ArtefactKind;
  title: string;
  reference_kind: ArtefactReferenceKind;
  /** The locator or name, verbatim. Null only for `inline-text`. */
  reference: string | null;
  /** The artefact's text. Present only for `inline-text` - the one case AVA holds it. */
  content: string | null;
  /**
   * SHA-256 over `content`, present only when `content` is. Establishes only that the text
   * has not changed since recording. NOT tamper-evidence - the digest travels in the same
   * unsigned record as the content. See `content_digest_claim` on the taxonomy.
   */
  content_sha256: string | null;
  evidence_strength: ArtefactEvidenceStrength;
  /** Who PRODUCED the artefact. Separate from `recorded_by` on purpose. */
  author: string;
  /** DECLARED, never verified. Null means nobody recorded a reviewer. */
  reviewed_by: string | null;
  /**
   * The LENS this artefact was produced under, as declared. Free text, not an enum, so a
   * customer can name an in-house methodology. For a threat model this carries a real
   * governance claim - MAESTRO and STRIDE are agent/application lenses and an AWS or CSA
   * control framework (CCMv4 / Lightning Lane, NIST 800-53, CIS, ISO 27001) finds different
   * things - which is why REQ-10's sentence publishes it and the other three kinds' do not.
   *
   * Null means nobody declared one. That is NOT "no lens was used", and the gate says so.
   */
  method: string | null;
  /**
   * Where the LENS itself is published, as opposed to `reference`, which points at the
   * artefact. This is the field that lets a customer bring their own lens rather than pick a
   * name off a list.
   *
   * NOT a coverage check: nothing reads the referenced standard or confirms the threat model
   * addresses its objectives, so REQ-10 reports PROVENANCE and never COVERAGE.
   */
  lens_reference: string | null;
  notes: string | null;
  /** The authenticated actor who submitted the record. */
  recorded_by: string;
  recorded_at: string;
  /** The `artefact_id` this record replaces. Null on the first record of a kind. */
  supersedes: string | null;
}

export interface ArtefactSignal {
  kind: ArtefactKind;
  verdict: ArtefactVerdict;
  /** The record a `recorded` verdict rests on. Null for `absent` and `unknown`. */
  current: ArtefactRecord | null;
  /** Earlier records, newest first. Deliberately NOT part of the verdict. */
  superseded: ArtefactRecord[];
  superseded_count: number;
  evidence_strength: ArtefactEvidenceStrength | null;
  /** Days since the current record was made. The gate applies freshness; the store does not. */
  age_days: number | null;
  /** About the READ, not the rows. */
  live: boolean;
  source: string;
  observed: string;
  /** Exactly what this signal asserts. */
  claim: string;
  /** Exactly what it does NOT. Required, because a verdict without it gets rendered as a pass. */
  does_not_claim: string;
  note: string | null;
}

export interface UseCaseArtefactsResponse {
  use_case_id: string;
  /** ALWAYS all four kinds, in declaration order, whatever the verdicts. */
  signals: ArtefactSignal[];
  kind_count: number;
  /** `recorded + absent + unknown === kind_count`. An accounting identity. */
  recorded: number;
  absent: number;
  unknown: number;
  unparseable: number;
  live: boolean;
  source: string;
  note: string | null;
}

export interface ArtefactKindSpec {
  kind: ArtefactKind;
  label: string;
  definition: string;
  /** The requirement in the approval-gate table this kind exists to answer. */
  gate_requirement_id: string;
  gate_requirement_name: string;
  /**
   * What the SOURCE PLATFORM checked for this requirement instead, quoted verbatim from the
   * gate table's own `source_defect`. RE-POINTED 2026-11-25 from the requirement's
   * `unmeasurable_reason` and renamed from `gate_blocker_quote`: REQ-10/11/12/27 are all
   * WIRED to this store now, so the gate table records no blocker for any of them and the
   * old field had nothing left to quote. A `source_defect` stays true permanently.
   */
  gate_source_defect_quote: string;
  what_a_record_proves: string;
  /** The sentence that stops this store reading as a verified control. Render it. */
  what_a_record_does_not_prove: string;
  method_examples: string[];
}

export interface ArtefactTaxonomyResponse {
  kinds: ArtefactKindSpec[];
  kind_count: number;
  /** Three rungs weakest to strongest: `strength`, `means`, `does_not_claim`, `reference_kinds`. */
  evidence_ladder: Record<string, string>[];
  content_digest_claim: string;
  supersession_rule: string;
  live: boolean;
  source: string;
  note: string | null;
}

/**
 * The POST body. NO id, NO date, NO digest, NO strength, NO `supersedes`.
 *
 * THE ANNOTATION IS THE GUARD, the same property `TierAssignmentRequest` has: the six
 * server-derived fields are absent from this interface, so adding one at a call site is a
 * compile error rather than a 422 discovered in production.
 */
export interface ArtefactRecordRequest {
  kind: ArtefactKind;
  title: string;
  reference_kind: ArtefactReferenceKind;
  /** Required for every kind except `inline-text`, where it must be omitted. */
  reference?: string;
  /** Required for `inline-text`, where it must be omitted for every other kind. */
  content?: string;
  author: string;
  reviewed_by?: string;
  /** The lens this was produced under. See `ArtefactRecord.method`. */
  method?: string;
  /** Where that lens is published. See `ArtefactRecord.lens_reference`. */
  lens_reference?: string;
  notes?: string;
}

// ── approval CONDITIONS: the store behind REQ-21 / REQ-29 ─────────────────────
//
// TWO QUESTIONS, TWO FIELDS, AND THE SECOND ONE HAS NO TRUE AVAILABLE ON AN EMPTY SET.
// `documented` answers REQ-21 ("are conditions documented") and `all_verified` answers
// REQ-29 ("are they all verified"), and they disagree in the case that matters:
//
//     total === 0, live === true   ->   documented = FALSE, all_verified = NULL
//
// The platform this methodology came from shipped
// `all(c['status'] == 'Active' for c in conditions) if conditions else True`, so a use case
// with NOTHING recorded passed "All conditions verified". That is `all([]) === true` wearing
// a governance verdict. The backend model now refuses to be constructed in that state at
// all, and these types carry the same shape forward: both verdicts are `boolean | null`,
// never `boolean`, so a component cannot render the null as a pass without first deciding
// what to say about it.
//
// `live` IS ABOUT THE READ, NOT THE ROWS. `live: true, total: 0` is a MEASURED ABSENCE;
// `live: false, total: 0` is ignorance. The list alone cannot tell them apart, which is why
// a renderer must read `live` before it reads `conditions.length`.

/** Whether a condition has been verified as discharged. Two states, never a third. */
export type ApprovalConditionState = "unverified" | "verified";

export interface ApprovalCondition {
  /** `ucc-` + 12 hex, generated server-side. Deliberately not the array index. */
  condition_id: string;
  use_case_id: string;
  /** The obligation itself. At least 12 characters, at most 2000. */
  text: string;
  /** Who imposed it. Stamped from the authenticated request, never from the body. */
  set_by: string;
  set_at: string;
  state: ApprovalConditionState;
  /**
   * Who verified it, and when. SEPARATE from `set_by` / `set_at` because they are routinely
   * different people at different times, and an audit that cannot distinguish the imposer
   * from the discharger cannot answer the only interesting question about a condition —
   * whether anybody independent checked it. Both null while unverified, and the backend
   * refuses a row that carries one without the other.
   */
  verified_by: string | null;
  verified_at: string | null;
  verification_note: string | null;
  /** The approval-queue row that imposed this, when there was one. Sparse: a condition can
   *  come out of a committee minute with no AVA row behind it, and inventing a link would
   *  be a fabricated join. */
  source_approval_request_id: string | null;
}

export interface UseCaseConditionsResponse {
  use_case_id: string;
  /** Newest first. EMPTY on a failed read as well as on a genuinely empty one. */
  conditions: ApprovalCondition[];
  total: number;
  verified: number;
  unverified: number;
  /** REQ-21. True when at least one is recorded, False on a successful read that found
   *  none, NULL when nothing was measured. */
  documented: boolean | null;
  /** REQ-29. True only when the read succeeded AND there is at least one condition AND
   *  every one is verified. NULL for an empty population — "no conditions recorded" is NOT
   *  "all conditions verified" — and NULL for a failed read. */
  all_verified: boolean | null;
  live: boolean;
  /** dynamodb | memory | unavailable | invalid-id */
  source: string;
  note: string | null;
}

/** Body for recording a condition. NO `set_by`: the server stamps the actor from auth. */
export interface ConditionCreateRequest {
  /** >= 12 characters (422 otherwise), <= 2000. */
  text: string;
  source_approval_request_id?: string;
}

/** Body for a verification. NO `verified_by`: the server stamps it. */
export interface ConditionVerifyRequest {
  note?: string;
}

// ── approval DECISIONS attributed to a use case: REQ-17 / REQ-20 ─────────────
//
// READ `decision_recorded` AS THE VERDICT AND NOTHING ELSE, AND NEVER WITHOUT ITS FLOORS.
// Three companion figures each make a bare count wrong:
//
//   * `decided_auto` — audit-only AUTO-approvals written at creation by the registry or
//     deploy path. One of their own stored comments reads "AUTO-APPROVED WITHOUT CONSULTING
//     THE APPROVAL POLICY ENGINE". They are real rows an operator needs to see, and they are
//     NOT decisions anybody took; the response model forbids them satisfying the verdict.
//   * `unattributed_decided` — STORE-WIDE recorded decisions carrying no attribution at all.
//     The attribute is sparse, so any of them could be about this use case, which is what
//     makes a ZERO here a FLOOR rather than a measurement.
//   * `truncated` — the Scan did not reach the end of the table, so every count is a floor
//     and `decision_recorded` is forced to null.

/** recorded | auto | unknown. `recorded` is the only one that means a human was in the loop. */
export type ApprovalDecisionProvenance = "recorded" | "auto" | "unknown";

export interface UseCaseApprovalRecord {
  request_id: string;
  /** Never blank here — this list is the attributed rows by construction. */
  scope_use_case_id: string;
  review_body: string | null;
  resource_kind: string;
  resource_id: string;
  resource_label: string;
  action: string;
  /** pending | approved | denied | expired | cancelled */
  status: string;
  /** True only for approved/denied. `cancelled` and `expired` are NOT decisions. */
  decided: boolean;
  /** Null only when the row carries no decision at all; a DECIDED row always names one. */
  provenance: ApprovalDecisionProvenance | null;
  decided_by: string | null;
  decided_at: string | null;
  decision_comment: string | null;
  requested_by: string;
  created_at: string;
  required_role: string;
  policy_id: string;
  policy_name: string;
  governed: boolean | null;
  policy_evaluated: boolean | null;
  policy_read_ok: boolean | null;
  policy_reason: string | null;
}

export interface UseCaseApprovalsResponse {
  use_case_id: string;
  /** Rows attributed to this use case, newest first. EMPTY on a failed read too. */
  approvals: UseCaseApprovalRecord[];
  total: number;
  pending: number;
  approved: number;
  denied: number;
  /** cancelled + expired. Counted, never treated as decisions. */
  withdrawn: number;
  /** The ONLY count that means a human was in the loop. */
  decided_recorded: number;
  decided_auto: number;
  decided_unknown: number;
  /** Bodies that RECORDED a decision, sorted. An auto-approval names no body. Feeds REQ-17. */
  decided_review_bodies: string[];
  /** REQ-20. NULL when the read failed or truncated — never False in either case. */
  decision_recorded: boolean | null;
  /** STORE-WIDE. Any of these could be about this use case, so a zero above is a FLOOR. */
  unattributed_decided: number;
  unattributed_total: number;
  /** Queue rows read store-wide. The denominator. */
  store_total: number;
  truncated: boolean;
  live: boolean;
  source: string;
  note: string | null;
}

/**
 * One recorded promotion-policy decision.
 *
 * The policy is ADVISORY: every record here describes a decision that was computed and NOT
 * enforced. `would_block` is what enforcement WOULD have done, recorded now so the cost of
 * enabling it is measured rather than guessed.
 */
export interface PromotionDecisionRecord {
  decision_id: string;
  recorded_at: string;
  use_case_id: string;
  from_stage: string | null;
  to_stage: string;
  in_scope: boolean;
  scope_reason: string;
  disposition: 'allow' | 'pause' | 'deny';
  matched_by: string;
  enforcement_mode: 'advisory' | 'blocking';
  would_block: boolean;
  allowed_on_unreadable_signal: boolean;
  requirements_not_evaluated: string[];
  requirement_classes: Record<string, string>;
  actor: string | null;
  readiness_described_this_gate: boolean;
}

export interface PromotionDecisionLog {
  records: PromotionDecisionRecord[];
  /**
   * READ THIS BEFORE `records`. An empty list means two opposite things:
   * `records: [] + decisions_measured: true` is a FINDING (nothing has been evaluated yet);
   * the same list with `false` is an unanswered question. This repo shipped those two as
   * byte-identical once, on the enforcement audit trail.
   */
  decisions_measured: boolean;
  live: boolean;
  source: string;
  note: string | null;
  /** TRI-STATE. true = capped (counts are FLOORS), false = whole history, null = unknown. */
  truncated: boolean | null;
}

export interface CounterfactualRow {
  decision_id: string;
  use_case_id: string;
  to_stage: string;
  recorded_at: string;
  actual_disposition: 'allow' | 'pause' | 'deny';
  candidate_disposition: 'allow' | 'pause' | 'deny';
  candidate_matched_by: string;
  would_have_been_refused: boolean;
  rests_on_unreadable_signal: boolean;
}

export interface CounterfactualReport {
  considered: number;
  in_scope: number;
  would_allow: number;
  would_pause: number;
  would_refuse: number;
  /**
   * QUALIFIES `would_refuse` AND MUST BE RENDERED BESIDE IT. A candidate refusing 40 of 50
   * looks strict; if 38 of those refusals rest on signals AVA could not read, it is not
   * strict, it is broken - and enabling it would make the override the normal path.
   */
  refusals_resting_on_unreadable_signals: number;
  refusals_by_stage: Record<string, number>;
  rows: CounterfactualRow[];
  decisions_measured: boolean;
  truncated: boolean | null;
}

export interface PromotionCounterfactualRequest {
  defaults?: Record<string, string>;
  stage_overrides?: Record<string, Record<string, string>>;
  use_case_id?: string;
}

export const useCasePortfolioApi = {
  /**
   * Portfolio-wide readiness, for the ready/blocked header strip.
   *
   * `includeLiveSignals` ADDED 2026-11-29, and its absence was the reason a whole class of
   * requirement could never be measured from the product. See `readiness` below.
   */
  portfolioReadiness: async (
    includeLiveSignals = false
  ): Promise<PortfolioReadinessResponse> => {
    const response = await client.get<PortfolioReadinessResponse>(
      "/api/v1/govern/use-case-portfolio/readiness",
      { params: { include_live_signals: includeLiveSignals } }
    );
    return response.data;
  },
  /**
   * One use case's gate report: 31 requirements, three-valued verdicts, the approver.
   *
   * `includeLiveSignals` ADDED 2026-11-29, AND ITS ABSENCE WAS A REAL HOLE, not a tuning
   * knob. Five of the engine's signal loaders are gated on this flag - the agent tag join,
   * the guardrail configuration read, CloudTrail, and the Build posture - and the route
   * defaults it to `false`. Neither this method nor `portfolioReadiness` accepted the
   * parameter at all, so **100% of UI traffic received `unmeasurable: not-requested` for
   * every one of those requirements**, and no amount of tagging real resources could have
   * changed a single verdict on the screen. The capability existed end to end in the
   * backend and nothing could ask for it.
   *
   * IT DEFAULTS TO FALSE AND MUST STAY THAT WAY. The fleet fan-out behind the tag join is
   * ~38-66s cold and `/govern/posture-score/score` is 43s cold; this repo has a recorded
   * incident where one page firing 75 concurrent requests killed the single-worker backend.
   * So this is an explicit operator action, never an arrival-path default - which is also
   * why `not-requested` is an honest verdict rather than a bug: nobody asked, and saying so
   * is different from claiming the platform cannot know.
   */
  readiness: async (
    useCaseId: string,
    includeLiveSignals = false
  ): Promise<UseCaseReadinessResponse> => {
    const response = await client.get<UseCaseReadinessResponse>(
      `/api/v1/govern/use-case-portfolio/${useCaseId}/readiness`,
      { params: { include_live_signals: includeLiveSignals } }
    );
    return response.data;
  },
  /**
   * One use case's promotion-policy decision history, newest first.
   *
   * A `begins_with` query server-side, not a filtered scan. Returns 200 with an empty list
   * rather than 404 when nothing has been recorded, because "no transition of this use case
   * has been evaluated" is an answer - and `decisions_measured` is what separates it from
   * "we could not read the log".
   */
  promotionDecisions: async (
    useCaseId: string,
    limit = 100
  ): Promise<PromotionDecisionLog> => {
    const response = await client.get<PromotionDecisionLog>(
      `/api/v1/govern/use-case-portfolio/${useCaseId}/promotion-decisions`,
      { params: { limit } }
    );
    return response.data;
  },
  /**
   * Score a CANDIDATE policy against recorded history. WRITES NOTHING.
   *
   * A POST because the candidate policy is a structured body, not because anything is
   * mutated - no store is touched and the shipped policy is unchanged. OPERATOR-gated
   * server-side, so a VIEWER gets a 403 rather than an answer.
   *
   * Omit `defaults` and `stage_overrides` to replay the SHIPPED policy, which answers "what
   * is the current policy doing?" rather than "what would a change cost?".
   */
  promotionCounterfactual: async (
    body: PromotionCounterfactualRequest = {},
    limit = 500
  ): Promise<CounterfactualReport> => {
    const response = await client.post<CounterfactualReport>(
      '/api/v1/govern/use-case-portfolio/promotion-counterfactual',
      body,
      { params: { limit } }
    );
    return response.data;
  },
  portfolio: async (includeBuild = false): Promise<UseCasePortfolioResponse> => {
    const response = await client.get<UseCasePortfolioResponse>(
      "/api/v1/govern/use-case-portfolio",
      { params: { include_build: includeBuild } }
    );
    return response.data;
  },
  stages: async (): Promise<{ stages: LifecycleStageMeta[]; live: boolean; source: string; note: string | null }> => {
    const response = await client.get<{ stages: LifecycleStageMeta[]; live: boolean; source: string; note: string | null }>(
      "/api/v1/govern/use-case-portfolio/stages"
    );
    return response.data;
  },
  /**
   * The store-wide approval census, including the policy-evidence breakdown.
   *
   * ONE READ, ONE FACT. These figures describe the whole approval store, so they belong on a
   * portfolio-level surface and NOT on a per-use-case panel - restating a one-read figure per
   * row invites a reader to believe each row was measured independently, which is the reason
   * the backend keeps this response separate from `UseCaseApprovalsResponse`.
   */
  approvalsCoverage: async (): Promise<ApprovalScopeCoverage> => {
    const response = await client.get<ApprovalScopeCoverage>(
      "/api/v1/govern/use-case-portfolio/approvals/coverage"
    );
    return response.data;
  },
  detail: async (useCaseId: string): Promise<UseCasePortfolioDetail> => {
    const response = await client.get<UseCasePortfolioDetail>(
      `/api/v1/govern/use-case-portfolio/${useCaseId}`
    );
    return response.data;
  },
  lifecycle: async (useCaseId: string): Promise<UseCaseLifecycleResponse> => {
    const response = await client.get<UseCaseLifecycleResponse>(
      `/api/v1/govern/use-case-portfolio/${useCaseId}/lifecycle`
    );
    return response.data;
  },
  /**
   * Move a use case to a new stage. `expectedCurrentStage` is an optimistic-concurrency
   * guard: pass the stage the board was showing, and a 409 means someone else moved it.
   * Omitting it lets two operators acting on a stale board both succeed.
   */
  transition: async (
    useCaseId: string,
    body: { to_stage: LifecycleStage; actor: string; reason?: string; expected_current_stage?: LifecycleStage }
  ): Promise<UseCaseLifecycleResponse> => {
    const response = await client.post<UseCaseLifecycleResponse>(
      `/api/v1/govern/use-case-portfolio/${useCaseId}/transition`,
      body
    );
    return response.data;
  },
  /**
   * The tiering methodology: four tiers, ten factors, two rules, five control dimensions.
   *
   * Static and always `live` - it is code, not data. What is NOT settled is the factor SET,
   * which `provenance` reports rather than presenting as approved methodology.
   */
  tieringMethodology: async (): Promise<TieringMethodologyResponse> => {
    const response = await client.get<TieringMethodologyResponse>(
      "/api/v1/govern/use-case-portfolio/tiering/methodology"
    );
    return response.data;
  },
  /**
   * One use case's tier: what was SIGNED, what the methodology COMPUTES, and the delta.
   *
   * A 200 with `approved=false` and `computed.tier=null` is a use case that has never been
   * tiered - deliberately not a 404 and deliberately not Tier 1. An unreadable store is a
   * 200 with `live=false`, which is a DIFFERENT answer from "not tiered".
   */
  tier: async (useCaseId: string): Promise<UseCaseTierResponse> => {
    const response = await client.get<UseCaseTierResponse>(
      `/api/v1/govern/use-case-portfolio/${useCaseId}/tier`
    );
    return response.data;
  },
  /**
   * Record a tier assignment. OPERATOR - this writes an evidence artifact.
   *
   * The body carries the ten factor scores, the approver and an optional rationale, and NO
   * TIER: the server derives it and stamps the date, and refuses a client-supplied tier by
   * name with a 422. A partial scoring is recorded rather than refused, and comes back
   * marked provisional with the missing factors named.
   */
  recordTier: async (
    useCaseId: string,
    body: TierAssignmentRequest
  ): Promise<UseCaseTierResponse> => {
    const response = await client.post<UseCaseTierResponse>(
      `/api/v1/govern/use-case-portfolio/${useCaseId}/tier`,
      body
    );
    return response.data;
  },
  /**
   * PROPOSE a tier: the ten factor scores, NO approver. Added 2026-12-01.
   *
   * This is what the Plan workflow's Score step calls. Before it existed, the ten factors
   * could only be scored in the Govern tier panel - reachable only AFTER promotion - so the
   * assessment that selects the control set happened late, by a different person, or not at
   * all. Measured on this estate: no use case carried a tier record.
   *
   * A PROPOSAL IS NOT AN ASSIGNMENT and must never be rendered as one. It carries the scores
   * and the date and cannot carry an approver (the server refuses one by name with a 422).
   * REQ-07 reports `unmeasurable:tier-unsigned` for a complete proposal, which is a distinct
   * verdict class - not a pass.
   *
   * The server derives the tier via the same `compute_tier` the signed path uses, so DO NOT
   * compute a preview tier client-side. The rule is a MAX over the factors plus a separate
   * Tier 4 predicate of three conjoined conditions; a second implementation in TypeScript
   * would drift, and a wrong tier shown to an approver is worse than no tier.
   */
  proposeTier: async (
    useCaseId: string,
    body: TierProposalRequest
  ): Promise<UseCaseTierProposal> => {
    const response = await client.post<UseCaseTierProposal>(
      `/api/v1/govern/use-case-portfolio/${useCaseId}/tier/proposal`,
      body
    );
    return response.data;
  },
  /**
   * One use case's unsigned proposal, or null.
   *
   * NULL IS AMBIGUOUS: it covers both "nobody proposed one" and "the store did not answer".
   * Safe for the pre-fill use (there is simply nothing to pre-fill), and NOT safe as the
   * basis for a rendered claim that no proposal exists.
   */
  tierProposal: async (useCaseId: string): Promise<UseCaseTierProposal | null> => {
    const response = await client.get<UseCaseTierProposal | null>(
      `/api/v1/govern/use-case-portfolio/${useCaseId}/tier/proposal`
    );
    return response.data ?? null;
  },
  /**
   * The evidence CATALOG: 31 items over six domains, and for each one whether AVA knows how
   * to read it at all. This describes the PLATFORM, not any use case.
   */
  evidenceTaxonomy: async (): Promise<EvidenceTaxonomyResponse> => {
    const response = await client.get<EvidenceTaxonomyResponse>(
      "/api/v1/govern/use-case-portfolio/evidence/taxonomy"
    );
    return response.data;
  },
  /**
   * One use case's evidence package, each item collected / collectable / not-collectable.
   *
   * `includeLiveSignals` pays for five slow AWS reads (the fleet fan-out is ~38-66s cold).
   * OFF by default, and with it off the items behind those reads report `collectable` with
   * gap kind `not-requested` - an UNKNOWN, not a measured absence, so a package read without
   * the flag UNDERSTATES what has been collected rather than overstating it.
   */
  evidence: async (
    useCaseId: string,
    includeLiveSignals = false
  ): Promise<UseCaseEvidenceResponse> => {
    const response = await client.get<UseCaseEvidenceResponse>(
      `/api/v1/govern/use-case-portfolio/${useCaseId}/evidence`,
      { params: { include_live_signals: includeLiveSignals } }
    );
    return response.data;
  },

  /**
   * The four artefact kinds, the evidence ladder, the digest claim, the supersession rule.
   *
   * Static and always `live` - it is code, not data. That says the READ happened; it is NOT
   * a claim that any artefact exists anywhere. Fetched so no component restates the four
   * kinds or, more importantly, the `what_a_record_does_not_prove` disclaimers.
   */
  artefactKinds: async (): Promise<ArtefactTaxonomyResponse> => {
    const response = await client.get<ArtefactTaxonomyResponse>(
      "/api/v1/govern/use-case-portfolio/artefacts/kinds"
    );
    return response.data;
  },
  /**
   * What design-time governance artefacts have been RECORDED for this use case.
   *
   * Always four signals, whatever the verdicts, and `recorded + absent + unknown ===
   * kind_count`. A verdict of `unknown` means the store could not be read - NOT that the
   * artefact is missing. One Query on one partition, cached 30s server-side; nothing here
   * reads `/govern/model-dependencies`, which is ~213s cold.
   */
  artefacts: async (useCaseId: string): Promise<UseCaseArtefactsResponse> => {
    const response = await client.get<UseCaseArtefactsResponse>(
      `/api/v1/govern/use-case-portfolio/${useCaseId}/artefacts`
    );
    return response.data;
  },
  /**
   * Record one governance artefact. OPERATOR - this writes an evidence record four
   * approval-gate requirements read.
   *
   * APPEND-ONLY. Recording a kind that already has a record SUPERSEDES the previous one;
   * nothing is edited and nothing is deleted, and there is no retraction route. The server
   * derives the id, the date, the evidence strength, the digest and `supersedes`, and
   * refuses a body carrying any of them by name with a 422.
   */
  recordArtefact: async (
    useCaseId: string,
    body: ArtefactRecordRequest
  ): Promise<UseCaseArtefactsResponse> => {
    const response = await client.post<UseCaseArtefactsResponse>(
      `/api/v1/govern/use-case-portfolio/${useCaseId}/artefacts`,
      body
    );
    return response.data;
  },

  /**
   * Whether the controls this use case's RECORDED tier requires are actually in place.
   * The other half of `tier`, which only says what the tier REQUIRES.
   *
   * No `include_live_signals` parameter: the only read behind it is the tier store
   * (plain DynamoDB), so there is nothing slow to opt into.
   */
  controlPosture: async (useCaseId: string): Promise<ControlPosture> => {
    const response = await client.get<ControlPosture>(
      `/api/v1/govern/use-case-portfolio/${useCaseId}/control-posture`
    );
    return response.data;
  },

  /**
   * GET /{id}/conditions - this use case's approval conditions and the TWO gate verdicts.
   * VIEWER.
   *
   * `documented` (REQ-21) and `all_verified` (REQ-29) are two answers, not one, and both are
   * `boolean | null`. A 200 with `total=0` and `live=true` is a MEASURED ABSENCE and is the
   * answer for most use cases today - deliberately not a 404, which would make the
   * population with no conditions invisible to anything iterating the portfolio. A 200 with
   * `live=false` means the store could not be read and BOTH verdicts are null.
   */
  conditions: async (useCaseId: string): Promise<UseCaseConditionsResponse> => {
    const response = await client.get<UseCaseConditionsResponse>(
      `/api/v1/govern/use-case-portfolio/${useCaseId}/conditions`
    );
    return response.data;
  },
  /**
   * POST /{id}/conditions - record an approval condition. OPERATOR, 201.
   *
   * THE SERVER STAMPS THE AUTHOR AND THE TIME; `ConditionCreateRequest` declares no `set_by`
   * and no `set_at`, so there is nothing for a caller to supply. A client-supplied author on
   * a governance record is a client-supplied audit trail.
   *
   * A NEW CONDITION IS ALWAYS UNVERIFIED and that is not configurable - there is no `state`
   * field, because a condition that could be born verified would let one call both impose an
   * obligation and discharge it. 422 below the 12-character substance floor; `text` nobody
   * can read is an obligation nobody can discharge or dispute.
   */
  addCondition: async (
    useCaseId: string,
    body: ConditionCreateRequest
  ): Promise<ApprovalCondition> => {
    const response = await client.post<ApprovalCondition>(
      `/api/v1/govern/use-case-portfolio/${useCaseId}/conditions`,
      // Built conditionally rather than spread whole: `source_approval_request_id` is
      // SPARSE server-side, and sending `""` would record a link to a queue row that does
      // not exist - a wrong link reads as provenance.
      {
        text: body.text,
        ...(body.source_approval_request_id
          ? { source_approval_request_id: body.source_approval_request_id }
          : {}),
      }
    );
    return response.data;
  },
  /**
   * POST /{id}/conditions/{condition_id}/verify - record a discharge. OPERATOR, 200.
   *
   * FOUR REFUSALS, FOUR STATUS CODES, and collapsing them sends the operator to fix the
   * wrong thing: 400 malformed anchor · 404 no such condition under this use case · 409
   * ALREADY VERIFIED (the first verifier and instant are kept, because a second verification
   * would overwrite the only evidence that anybody independent checked the obligation) · 503
   * the store could not be read, so the verification was REFUSED rather than applied and
   * nothing about the request is wrong. A caller must surface the server's own `detail`.
   */
  verifyCondition: async (
    useCaseId: string,
    conditionId: string,
    body: ConditionVerifyRequest = {}
  ): Promise<ApprovalCondition> => {
    const response = await client.post<ApprovalCondition>(
      `/api/v1/govern/use-case-portfolio/${useCaseId}/conditions/${conditionId}/verify`,
      // `note` is optional and sparse: a mandatory note on every discharge produces "done"
      // on every row, which is worse than nothing because it looks like evidence.
      body.note && body.note.trim() ? { note: body.note.trim() } : {}
    );
    return response.data;
  },
  /**
   * GET /{id}/approvals - approval decisions attributed to this use case, WITH THE FLOORS.
   * VIEWER.
   *
   * `decision_recorded` (REQ-20) is the verdict and it is meaningless without
   * `decided_auto`, `unattributed_decided` and `truncated` beside it. `decided_review_bodies`
   * is what keeps REQ-17 and REQ-20 from being the same question. A 200 with `total=0` and
   * `live=true` is a measured absence; `live=false` means every count is unknown rather than
   * zero.
   */
  approvals: async (useCaseId: string): Promise<UseCaseApprovalsResponse> => {
    const response = await client.get<UseCaseApprovalsResponse>(
      `/api/v1/govern/use-case-portfolio/${useCaseId}/approvals`
    );
    return response.data;
  },
};

// Maturity Assessment API ----------------------------------------------------

export type AssessmentStatus = "Draft" | "In Progress" | "Complete" | "Archived";

export interface MaturityWeights {
  people: number;
  process: number;
  technology: number;
  data: number;
  governance: number;
  strategy: number;
}

export interface DimensionResult {
  label: string;
  answered: number;
  total: number;
  average: number;
  weighted_contribution: number;
  maturity_level: number;
}

export interface ComputedMaturity {
  dimensions: Record<string, DimensionResult>;
  composite: number;
  maturity_level: number;
  answered: number;
  total: number;
  completion: number;
}

export interface MaturityAssessment {
  assessment_id: string;
  name: string;
  description: string;
  organization: string;
  assessor: string;
  status: AssessmentStatus;
  created_at: string;
  updated_at: string;
  created_by?: string | null;
  scores: Record<string, number>;
  weights: MaturityWeights;
  computed?: ComputedMaturity | null;
}

export interface MaturityAssessmentCreate {
  name: string;
  description?: string;
  organization?: string;
  assessor?: string;
  status?: AssessmentStatus;
  scores?: Record<string, number>;
  weights?: MaturityWeights;
}

export const maturityApi = {
  list: async (status?: AssessmentStatus): Promise<MaturityAssessment[]> => {
    const params = status ? { status } : {};
    const response = await client.get<MaturityAssessment[]>("/api/v1/maturity", { params });
    return response.data;
  },
  get: async (id: string): Promise<MaturityAssessment> => {
    const response = await client.get<MaturityAssessment>(`/api/v1/maturity/${id}`);
    return response.data;
  },
  create: async (data: MaturityAssessmentCreate): Promise<MaturityAssessment> => {
    const response = await client.post<MaturityAssessment>("/api/v1/maturity", data);
    return response.data;
  },
  update: async (
    id: string,
    data: Partial<MaturityAssessmentCreate>,
  ): Promise<MaturityAssessment> => {
    const response = await client.put<MaturityAssessment>(`/api/v1/maturity/${id}`, data);
    return response.data;
  },
  delete: async (id: string): Promise<MaturityAssessment> => {
    const response = await client.delete<MaturityAssessment>(`/api/v1/maturity/${id}`);
    return response.data;
  },
};

// Business Cases API --------------------------------------------------------

export type BusinessCaseStatus = "Draft" | "Review" | "Approved" | "Rejected" | "Archived";
export type IndustrySubSector = "Retail Banking" | "Insurance" | "Capital Markets" | "Other";
export type BCAITechnologyType = "Traditional ML" | "Generative AI" | "Agentic AI";
export type ProjectSize = "Small" | "Medium" | "Large";
export type NpvDecision = "POSITIVE NPV - Proceed" | "NEGATIVE NPV - Reject" | "BREAKEVEN - Review";

export interface ProjectInputs {
  sponsor: string;
  business_unit: string;
  evaluation_date?: string | null;
  industry: IndustrySubSector;
  ai_technology_type: BCAITechnologyType;
  project_size: ProjectSize;
  wacc_base: number;
  technology_risk_premium: number;
  hurdle_rate: number;
  tax_rate: number;
  inflation_rate: number;
  ramp_y1: number;
  ramp_y2: number;
  ramp_y3: number;
  compliance_adder_pct: number;
}

export interface CostLineItem {
  label: string;
  year_0: number;
  year_1: number;
  year_2: number;
  year_3: number;
}

export interface BenefitLineItem {
  label: string;
  year_1: number;
  year_2: number;
  year_3: number;
}

export interface CostModel {
  initial: CostLineItem[];
  operating: CostLineItem[];
  staffing: CostLineItem[];
}

export interface BenefitModel {
  tangible: BenefitLineItem[];
  intangible: BenefitLineItem[];
}

export interface RiskScorecard {
  technical: number;
  data: number;
  model: number;
  regulatory: number;
  organizational: number;
  vendor_lockin: number;
  change_management: number;
  cybersecurity: number;
}

export interface RiskWeights extends RiskScorecard {}

export interface CashFlowYear {
  year: number;
  benefits: number;
  costs: number;
  pre_tax: number;
  tax_impact: number;
  after_tax: number;
  cumulative: number;
  discount_factor: number;
  discounted: number;
}

export interface ComputedFinancials {
  discount_rate: number;
  cash_flow: CashFlowYear[];
  total_benefits: number;
  total_costs: number;
  npv: number;
  irr: number | null;
  roi: number;
  payback_years: number | null;
  benefit_cost_ratio: number;
  irr_passes_hurdle: boolean;
  npv_decision: NpvDecision;
}

export interface ComputedRisk {
  composite: number;
  level: string;
  by_category: Record<string, number>;
}

export interface ComputedBC {
  financials: ComputedFinancials;
  risk: ComputedRisk;
}

export interface BusinessCase {
  business_case_id: string;
  name: string;
  description: string;
  status: BusinessCaseStatus;
  created_at: string;
  updated_at: string;
  created_by?: string | null;
  inputs: ProjectInputs;
  costs: CostModel;
  benefits: BenefitModel;
  risk_scores: RiskScorecard;
  risk_weights: RiskWeights;
  computed?: ComputedBC | null;
  /**
   * The registered use case (`uc-` id) this business case is attributed to, echoed back on
   * the response. `null`/absent means NOT ATTRIBUTED, and that is a different claim from
   * `''` — see the create shape below and `business_cases/BusinessCaseDrawer.tsx`.
   *
   * Optional on the RESPONSE as well as the request because the stored record is sparse in
   * this attribute (`BusinessCaseService._to_item` promotes it only when populated), so an
   * older record simply does not carry it.
   */
  scope_use_case_id?: string | null;
}

export interface BusinessCaseCreate {
  name: string;
  description?: string;
  status?: BusinessCaseStatus;
  inputs?: ProjectInputs;
  costs?: CostModel;
  benefits?: BenefitModel;
  risk_scores?: RiskScorecard;
  risk_weights?: RiskWeights;
  /**
   * OPTIONAL, AND THE KEY MUST BE OMITTED RATHER THAN BLANKED when nothing was chosen.
   * `_coerce_scope_use_case_id` (`backend/src/models/business_case.py:204`) does map a blank
   * string to None, so a `''` would not 422 here the way it would on a deployment — but it
   * WOULD travel the wire as a fabricated join key, and `BusinessCaseUpdate` is applied with
   * `model_dump(exclude_none=True)`, so the omit-vs-send distinction is the only thing that
   * tells "leave the stored attribution alone" apart from "set it". Built by
   * `businessCasePayload` as a conditional spread for exactly that reason.
   */
  scope_use_case_id?: string;
}

export const businessCasesApi = {
  list: async (status?: BusinessCaseStatus): Promise<BusinessCase[]> => {
    const params = status ? { status } : {};
    const response = await client.get<BusinessCase[]>("/api/v1/business-cases", { params });
    return response.data;
  },
  get: async (id: string): Promise<BusinessCase> => {
    const response = await client.get<BusinessCase>(`/api/v1/business-cases/${id}`);
    return response.data;
  },
  create: async (data: BusinessCaseCreate): Promise<BusinessCase> => {
    const response = await client.post<BusinessCase>("/api/v1/business-cases", data);
    return response.data;
  },
  update: async (id: string, data: Partial<BusinessCaseCreate>): Promise<BusinessCase> => {
    const response = await client.put<BusinessCase>(`/api/v1/business-cases/${id}`, data);
    return response.data;
  },
  delete: async (id: string): Promise<BusinessCase> => {
    const response = await client.delete<BusinessCase>(`/api/v1/business-cases/${id}`);
    return response.data;
  },
};

// --- Knowledge API ---

import type { GlueDatabase, AthenaWorkgroup, KnowledgeRegistration } from "../types";

export const knowledgeApi = {
  listDatabases: async (): Promise<{ databases: GlueDatabase[] }> => {
    const response = await client.get<{ databases: GlueDatabase[] }>(
      "/api/v1/knowledge/glue/databases",
    );
    return response.data;
  },
  listWorkgroups: async (): Promise<{ workgroups: AthenaWorkgroup[] }> => {
    const response = await client.get<{ workgroups: AthenaWorkgroup[] }>(
      "/api/v1/knowledge/athena/workgroups",
    );
    return response.data;
  },
  listKnowledgeBases: async (): Promise<{
    knowledge_bases: {
      id: string;
      name: string;
      description: string;
      status: string;
      updated_at: string;
    }[];
  }> => {
    const response = await client.get("/api/v1/knowledge/bedrock/knowledge-bases");
    return response.data;
  },
  register: async (data: {
    name: string;
    type: string;
    description?: string;
    config: Record<string, unknown>;
  }): Promise<KnowledgeRegistration> => {
    const response = await client.post<KnowledgeRegistration>("/api/v1/knowledge/register", data);
    return response.data;
  },
  list: async (): Promise<{ registrations: KnowledgeRegistration[]; total: number }> => {
    const response = await client.get<{ registrations: KnowledgeRegistration[]; total: number }>(
      "/api/v1/knowledge",
    );
    return response.data;
  },
  get: async (id: string): Promise<KnowledgeRegistration> => {
    const response = await client.get<KnowledgeRegistration>(`/api/v1/knowledge/${id}`);
    return response.data;
  },
  retry: async (id: string): Promise<KnowledgeRegistration> => {
    const response = await client.post<KnowledgeRegistration>(`/api/v1/knowledge/${id}/retry`);
    return response.data;
  },
  delete: async (id: string): Promise<void> => {
    await client.delete(`/api/v1/knowledge/${id}`);
  },

  // Context-specific endpoints ---------------------------------------------
  listContextOntologies: async (): Promise<{
    ontologies: Array<Record<string, unknown>>;
    note?: string;
  }> => {
    const r = await client.get("/api/v1/knowledge/context/ontologies");
    return r.data;
  },

  getContextOntology: async (ontologyId: string): Promise<Record<string, unknown>> => {
    const r = await client.get(
      `/api/v1/knowledge/context/ontologies/${ontologyId}`,
    );
    return r.data;
  },

  listContextEligibleSources: async (): Promise<{
    sources: {
      registration_id: string;
      name: string;
      type: string;
      description: string;
      config: Record<string, unknown>;
    }[];
  }> => {
    const response = await client.get("/api/v1/knowledge/context/eligible-sources");
    return response.data;
  },
  listChangeSets: async (
    id: string,
  ): Promise<{ change_sets: Record<string, unknown>[]; note?: string }> => {
    const response = await client.get(`/api/v1/knowledge/${id}/change-sets`);
    return response.data;
  },
  approveChangeSet: async (id: string, changeSetId: string): Promise<void> => {
    await client.post(`/api/v1/knowledge/${id}/change-sets/${changeSetId}/approve`);
  },
  rejectChangeSet: async (id: string, changeSetId: string): Promise<void> => {
    await client.post(`/api/v1/knowledge/${id}/change-sets/${changeSetId}/reject`);
  },
  invokeContext: async (
    id: string,
    body: { tool: string; query?: string; extra_params?: Record<string, unknown> },
  ): Promise<Record<string, unknown>> => {
    const response = await client.post(`/api/v1/knowledge/${id}/invoke`, body);
    return response.data;
  },
  updateContextSettings: async (
    id: string,
    body: { name?: string; description?: string; agentic_retrieval_feedback?: boolean },
  ): Promise<void> => {
    await client.patch(`/api/v1/knowledge/${id}/settings`, body);
  },
  addContextSource: async (
    id: string,
    body: { registration_id: string; extraction_depth?: string },
  ): Promise<void> => {
    await client.post(`/api/v1/knowledge/${id}/sources`, body);
  },
  removeContextSource: async (id: string, sourceRegistrationId: string): Promise<void> => {
    await client.delete(`/api/v1/knowledge/${id}/sources/${sourceRegistrationId}`);
  },

  // -------- V3: Graph Explorer, Policies, Ontology, Trace Feed --------

  getGraphStats: async (id: string): Promise<{
    live: boolean;
    node_count: number;
    edge_count: number;
    last_computed_at?: string;
    top_types: Array<{ type: string; count: number }>;
    note?: string;
  }> => {
    const r = await client.get(`/api/v1/knowledge/${id}/graph-stats`);
    return r.data;
  },

  getGraphData: async (id: string, maxNodes = 80): Promise<{
    live: boolean;
    nodes: Array<{ id: string; type: string; label: string; rank: number; properties: Record<string, string> }>;
    edges: Array<{ from: string; to: string; type: string }>;
    node_type_counts: Array<{ type: string; count: number }>;
    total_nodes: number;
    total_edges: number;
    truncated: boolean;
    note?: string;
  }> => {
    const r = await client.get(`/api/v1/knowledge/${id}/graph-data`, { params: { max_nodes: maxNodes } });
    return r.data;
  },

  listContextPolicies: async (id: string): Promise<{
    policies: Array<Record<string, unknown>>;
    note?: string;
  }> => {
    const r = await client.get(`/api/v1/knowledge/${id}/policies`);
    return r.data;
  },

  createContextPolicy: async (
    id: string,
    body: {
      name: string;
      origins?: string[];
      change_types?: string[];
      action?: string;
    },
  ): Promise<Record<string, unknown>> => {
    const r = await client.post(`/api/v1/knowledge/${id}/policies`, body);
    return r.data;
  },

  deleteContextPolicy: async (id: string, policyId: string): Promise<void> => {
    await client.delete(`/api/v1/knowledge/${id}/policies/${policyId}`);
  },

  uploadContextOntology: async (
    id: string,
    body: { ttl_content: string; name?: string; replace?: boolean },
  ): Promise<{ status: string; name: string }> => {
    const r = await client.post(`/api/v1/knowledge/${id}/ontology`, body);
    return r.data;
  },

  listContextTraces: async (
    id: string,
    opts?: { kind?: string; max_items?: number },
  ): Promise<{
    traces: Array<Record<string, unknown>>;
    live: boolean;
    note?: string;
  }> => {
    const params = new URLSearchParams();
    if (opts?.kind) params.set("kind", opts.kind);
    if (opts?.max_items) params.set("max_items", String(opts.max_items));
    const qs = params.toString();
    const r = await client.get(
      `/api/v1/knowledge/${id}/traces${qs ? `?${qs}` : ""}`,
    );
    return r.data;
  },
};
// Operating Model API ------------------------------------------------------

export type OperatingModelStatus = "Draft" | "In Progress" | "Complete" | "Archived";

export interface OperatingModelWeights {
  strategy: number;
  governance: number;
  organization: number;
  people: number;
  technology: number;
  process: number;
  ecosystem: number;
}

export interface OperatingModelDimensionResult {
  label: string;
  answered: number;
  total: number;
  average: number;
  weighted_contribution: number;
  level: number;
}

export interface ComputedOperatingModel {
  dimensions: Record<string, OperatingModelDimensionResult>;
  composite: number;
  maturity_level: number;
  recommended_pattern: string;
  recommended_governance: string;
  answered: number;
  total: number;
  completion: number;
  total_investment_m: number;
}

export interface OperatingModelCapabilityChoice {
  capability_id: number;
  placement: "Centralized" | "Hub-and-Spoke" | "Federated";
  ownership: string;
}

export interface OperatingModelInvestmentSplit {
  people_pct: number;
  technology_pct: number;
  algorithms_pct: number;
}

export interface OperatingModelRoadmapPhase {
  name: string;
  months: string;
  investment_m: number;
  enabled: boolean;
}

export interface OperatingModel {
  operating_model_id: string;
  name: string;
  description: string;
  organization: string;
  designer: string;
  status: OperatingModelStatus;
  created_at: string;
  updated_at: string;
  created_by?: string | null;
  scores: Record<string, number>;
  weights: OperatingModelWeights;
  pattern: string;
  governance: string;
  capability_choices: OperatingModelCapabilityChoice[];
  investment: OperatingModelInvestmentSplit;
  roadmap: OperatingModelRoadmapPhase[];
  computed?: ComputedOperatingModel | null;
}

export interface OperatingModelCreate {
  name: string;
  description?: string;
  organization?: string;
  designer?: string;
  status?: OperatingModelStatus;
  scores?: Record<string, number>;
  weights?: OperatingModelWeights;
  pattern?: string;
  governance?: string;
  capability_choices?: OperatingModelCapabilityChoice[];
  investment?: OperatingModelInvestmentSplit;
  roadmap?: OperatingModelRoadmapPhase[];
}

export const operatingModelApi = {
  list: async (status?: OperatingModelStatus): Promise<OperatingModel[]> => {
    const params = status ? { status } : {};
    const response = await client.get<OperatingModel[]>("/api/v1/operating-models", { params });
    return response.data;
  },
  get: async (id: string): Promise<OperatingModel> => {
    const response = await client.get<OperatingModel>(`/api/v1/operating-models/${id}`);
    return response.data;
  },
  create: async (data: OperatingModelCreate): Promise<OperatingModel> => {
    const response = await client.post<OperatingModel>("/api/v1/operating-models", data);
    return response.data;
  },
  update: async (id: string, data: Partial<OperatingModelCreate>): Promise<OperatingModel> => {
    const response = await client.put<OperatingModel>(`/api/v1/operating-models/${id}`, data);
    return response.data;
  },
  delete: async (id: string): Promise<OperatingModel> => {
    const response = await client.delete<OperatingModel>(`/api/v1/operating-models/${id}`);
    return response.data;
  },
};

// Service Approval API ------------------------------------------------------

export const serviceApprovalApi = {
  listAwsServices: async (): Promise<AwsService[]> => {
    const response = await client.get<AwsService[]>("/api/v1/service-approval/aws-services");
    return response.data;
  },

  list: async (): Promise<ServiceApprovalRun[]> => {
    const response = await client.get<ServiceApprovalRun[]>("/api/v1/service-approval/runs");
    return response.data;
  },

  get: async (slug: string): Promise<ServiceApprovalRun> => {
    const response = await client.get<ServiceApprovalRun>(`/api/v1/service-approval/runs/${slug}`);
    return response.data;
  },

  create: async (data: ServiceApprovalRunCreate): Promise<ServiceApprovalRun> => {
    const response = await client.post<ServiceApprovalRun>("/api/v1/service-approval/runs", data);
    return response.data;
  },

  cancel: async (slug: string): Promise<ServiceApprovalRun> => {
    const response = await client.post<ServiceApprovalRun>(
      `/api/v1/service-approval/runs/${slug}/cancel`,
    );
    return response.data;
  },

  delete: async (slug: string): Promise<void> => {
    await client.delete(`/api/v1/service-approval/runs/${slug}`);
  },

  listFiles: async (slug: string, phase: string): Promise<ServiceApprovalFileTree> => {
    const response = await client.get<ServiceApprovalFileTree>(
      `/api/v1/service-approval/runs/${slug}/files`,
      { params: { phase } },
    );
    return response.data;
  },

  getFile: async (slug: string, path: string): Promise<ServiceApprovalFileContent> => {
    const response = await client.get<ServiceApprovalFileContent>(
      `/api/v1/service-approval/runs/${slug}/file`,
      { params: { path } },
    );
    return response.data;
  },

  downloadAllUrl: (slug: string): string =>
    `${API_URL}/api/v1/service-approval/runs/${slug}/download`,

  downloadPhaseUrl: (slug: string, phase: string): string =>
    `${API_URL}/api/v1/service-approval/runs/${slug}/download?phase=${encodeURIComponent(phase)}`,

  downloadFileUrl: (slug: string, path: string): string =>
    `${API_URL}/api/v1/service-approval/runs/${slug}/file?path=${encodeURIComponent(path)}&download=1`,
};

// Guardrail Validation API (Mock for now - will connect to real API) --------
import type { GuardrailTestSuite, GuardrailTestRun, GuardrailValidationSummary } from "../types";

// GUARDRAIL VALIDATION IS UNMEASURED, AND THIS NO LONGER PRETENDS OTHERWISE.
//
// This was a hardcoded `UNMEASURED_VALIDATION_SUMMARY` asserting `passRate24h: 97.7`, four
// suites, thirteen test cases and a set of named recent runs -- none of which exist. No
// endpoint was ever built: the comment on getSummary read "would call
// /api/v1/guardrails/validation/summary", and a grep of the backend confirms no such
// route exists. A flattering invented pass rate on a CONTROL-EFFECTIVENESS surface is
// the worst shape of fabricated data in this product: it says the guardrails were tested
// and nearly all passed.
//
// Counts are null, never 0 and never 100. Zero reads as a total failure of the controls
// and 100 as a flawless one, and both are assertions about a suite that did not run.
//
// THE REAL MEASUREMENT EXISTS ELSEWHERE and the note points at it:
// GET /govern/controls/guardrail-efficacy runs a corpus of probes through
// ApplyGuardrail against the actual guardrails in the region and publishes a measured
// census plus its METERED cost. It is a different shape from this type -- a per-probe
// enforcement census rather than per-suite test runs -- which is why this is an honest
// empty rather than a re-pointing.
const UNMEASURED_VALIDATION_SUMMARY: GuardrailValidationSummary = {
  totalSuites: 0,
  enabledSuites: 0,
  totalTestCases: 0,
  lastRunTimestamp: undefined,
  passRate24h: null,
  failedTests24h: null,
  criticalFailures24h: null,
  coverageByCategory: {
    pii: 0,
    "content-filter": 0,
    "denied-topics": 0,
    "prompt-injection": 0,
    grounding: 0,
    "word-filter": 0,
    regex: 0,
  },
  recentRuns: [],
  trendData7d: [],
  live: false,
  source: "not-implemented",
  note:
    "No guardrail test-suite runner is implemented, so suite pass rates are UNMEASURED " +
    "rather than zero. Measured guardrail enforcement IS available at " +
    "/govern/controls/guardrail-efficacy, which probes the real guardrails through " +
    "ApplyGuardrail and reports a measured census with its metered cost.",
};

export const guardrailValidationApi = {
  getSummary: async (): Promise<GuardrailValidationSummary> => {
    // Mock - would call /api/v1/guardrails/validation/summary
    return Promise.resolve(UNMEASURED_VALIDATION_SUMMARY);
  },

  listSuites: async (): Promise<GuardrailTestSuite[]> => {
    // Mock - would call /api/v1/guardrails/validation/suites
    return Promise.resolve([]);
  },

  listRuns: async (limit?: number): Promise<GuardrailTestRun[]> => {
    // Mock - would call /api/v1/guardrails/validation/runs
    return Promise.resolve(UNMEASURED_VALIDATION_SUMMARY.recentRuns.slice(0, limit || 10));
  },

  getRun: async (runId: string): Promise<GuardrailTestRun | null> => {
    // Mock - would call /api/v1/guardrails/validation/runs/{runId}
    return Promise.resolve(UNMEASURED_VALIDATION_SUMMARY.recentRuns.find((r) => r.id === runId) || null);
  },

  runSuite: async (suiteId: string): Promise<GuardrailTestRun> => {
    // Mock - would call POST /api/v1/guardrails/validation/suites/{suiteId}/run
    return Promise.resolve({
      id: `run-${Date.now()}`,
      suiteId,
      suiteName: "Test Suite",
      guardrailId: "gr-001",
      guardrailName: "FSI Standard",
      timestamp: new Date().toISOString(),
      duration: 0,
      totalTests: 0,
      passed: 0,
      failed: 0,
      status: "success",
      results: [],
      triggeredBy: "manual",
    });
  },
};

import type {
  AdvPOJob,
  AdvPOJobCreate,
  AdvPOJobSummary,
  AdvPODatasetUpload,
  AdvPODatasetUploadResult,
  AdvPODatasetList,
  AdvPOResults,
  AdvPOModelList,
  AdvPOJobList,
} from "../types";

// Advanced Prompt Optimization (AdvPO) API
// Bedrock job identifiers may be a full ARN or the bare 12-char job ID. ARNs
// contain slashes which break path routing, so we always use the bare ID.
const advpoJobId = (idOrArn: string) => idOrArn.split("/").pop() ?? idOrArn;

export const advpoApi = {
  createJob: async (data: AdvPOJobCreate): Promise<AdvPOJobSummary> => {
    const response = await client.post<AdvPOJobSummary>("/api/v1/advpo/jobs", data);
    return response.data;
  },

  getJob: async (jobIdentifier: string): Promise<AdvPOJob> => {
    const response = await client.get<AdvPOJob>(
      `/api/v1/advpo/jobs/${encodeURIComponent(advpoJobId(jobIdentifier))}`,
    );
    return response.data;
  },

  uploadDataset: async (data: AdvPODatasetUpload): Promise<AdvPODatasetUploadResult> => {
    const response = await client.post<AdvPODatasetUploadResult>("/api/v1/advpo/datasets", data);
    return response.data;
  },

  listDatasets: async (): Promise<AdvPODatasetList> => {
    const response = await client.get<AdvPODatasetList>("/api/v1/advpo/datasets");
    return response.data;
  },

  deleteDataset: async (key: string): Promise<void> => {
    await client.delete("/api/v1/advpo/datasets", { params: { key } });
  },

  getResults: async (jobIdentifier: string): Promise<AdvPOResults> => {
    const response = await client.get<AdvPOResults>(
      `/api/v1/advpo/jobs/${encodeURIComponent(advpoJobId(jobIdentifier))}/results`,
    );
    return response.data;
  },

  listModels: async (): Promise<AdvPOModelList> => {
    const response = await client.get<AdvPOModelList>("/api/v1/advpo/models");
    return response.data;
  },

  listJobs: async (maxResults = 50): Promise<AdvPOJobList> => {
    const response = await client.get<AdvPOJobList>("/api/v1/advpo/jobs", {
      params: { max_results: maxResults },
    });
    return response.data;
  },

  stopJob: async (jobIdentifier: string): Promise<void> => {
    await client.post(`/api/v1/advpo/jobs/${encodeURIComponent(advpoJobId(jobIdentifier))}/stop`);
  },

  deleteJob: async (jobIdentifier: string): Promise<void> => {
    await client.delete(`/api/v1/advpo/jobs/${encodeURIComponent(advpoJobId(jobIdentifier))}`);
  },
};

// Organization Design API ---------------------------------------------------

export type OrganizationDesignStatus = "Draft" | "In Progress" | "Complete" | "Archived";

export interface ODOrgProfile {
  company_name: string;
  company_size: number;
  industry: string;
  structure_type: string;
  scenario_pathway: string;
  current_phase: string;
  target_phase: string;
  annual_revenue_m: number;
  ai_budget_pct: number;
  num_departments: number;
  geographic_presence: string;
}

export interface ODValueChainActivity {
  key: string;
  label: string;
  kind: "primary" | "support";
  strategic_importance: number;
  ai_automation_potential: number;
  current_capability_gap: string;
}

export interface ODCriticalCapability {
  key: string;
  label: string;
  priority: number;
  current_maturity: number;
  source_strategy: string;
}

export interface ODStrategyInputs {
  business_model: string;
  competitive_positioning: string;
  primary_value_driver: string;
  market_dynamics: string;
  revenue_model: string;
  value_chain: ODValueChainActivity[];
  capabilities: ODCriticalCapability[];
}

export interface ODRapidDecision {
  key: string;
  label: string;
  recommend: string;
  agree: string;
  perform: string;
  input_role: string;
  decide: string;
}

export interface ODOperatingModelInputs {
  num_product_lines: number;
  num_geographies: number;
  num_customer_segments: number;
  coordination_mechanism: string;
  operating_archetype: string;
  rapid_decisions: ODRapidDecision[];
}

export interface ODMaturityScores {
  ai_maturity: number;
  skills_talent: number;
  resources_investment: number;
  coordination_complexity: number;
  industry_context: number;
  culture_change_readiness: number;
  governance_accountability: number;
  leadership_capability: number;
}

export interface ODFunctionConfig {
  key: string;
  label: string;
  type: "Shared Services" | "Specialized";
  headcount: number;
  automated_processes: number;
}

export interface ODAgentConfig {
  total_automated_processes: number;
  target_ratio_label: string;
  span_of_control: number;
  pct_subordinate: number;
  pct_peer: number;
  functions: ODFunctionConfig[];
}

export interface ODDimensionResult { label: string; score: number; weight: number; weighted: number; gap: number; }
export interface ODGateStatus { key: string; label: string; score: number; required: number; passed: boolean; detail: string; }
export interface ODFunctionAgentBreakdown {
  key: string; label: string; type: string;
  human_staff: number; total_agents: number;
  agents_subordinate: number; agents_peer: number;
  supervisors: number; teams: number;
  dominant_role: string; total_positions: number; ratio_label: string;
}
export interface ODHierarchyLayer {
  layer: number; level_name: string; human_roles: string;
  agent_functions: string; headcount: number; ratio: string; phase_active: string;
}
export interface ODTransitionEconomics {
  severance_cost: number; reskilling_investment: number; hiring_cost: number;
  productivity_dip_cost: number; total_transition_cost: number;
  expected_annual_savings: number; payback_years: number | null; three_year_roi: number;
}
export interface ODWorkforcePhase {
  phase: string; total_headcount: number; build: number; buy: number; borrow: number; bot: number; total_cost: number;
}
export interface ODWorkforcePlan { phases: ODWorkforcePhase[]; total_investment: number; reskill_vs_hire_savings: number; }
export interface ODScenarioSummary {
  scenario: string; timeline: string; productivity: string; investment_pct: string;
  headcount_reduction: string; severance_cost: number; reskilling: number;
  risk_level: string; success_probability: string; payback: string; ratio: string; layers_eliminated: string;
}
export interface ODInvestmentAllocation {
  total_budget_m: number; technology_m: number; data_infra_m: number; people_process_m: number;
}

export interface ComputedOrganizationDesign {
  dimensions: Record<string, ODDimensionResult>;
  weights: Record<string, number>;
  composite: number;
  simple_average: number;
  archetype: string;
  complexity_class: string;
  coordination_nodes: number;
  expanded_archetype: string;
  scale_class: string;
  strategic_ai_readiness: number;
  gates: ODGateStatus[];
  all_gates_passed: boolean;
  scenario_alignment: string;
  recommended_structure: string;
  current_layers: number;
  target_layers: number;
  layers_eliminated: number;
  span_current_min: number;
  span_current_max: number;
  span_ai_adjusted: number;
  governance_level: string;
  ratio_target: string;
  expected_productivity_gain: string;
  investment: ODInvestmentAllocation;
  functions: ODFunctionAgentBreakdown[];
  hierarchy: ODHierarchyLayer[];
  transition: ODTransitionEconomics;
  workforce: ODWorkforcePlan;
  scenarios: ODScenarioSummary[];
  total_ai_agents: number;
  total_agents_subordinate: number;
  total_agents_peer: number;
  total_human_supervisors: number;
  total_teams: number;
  pct_workforce_ai: number;
  effective_ratio: string;
}

export interface OrganizationDesign {
  organization_design_id: string;
  name: string;
  description: string;
  organization: string;
  designer: string;
  status: OrganizationDesignStatus;
  created_at: string;
  updated_at: string;
  created_by?: string | null;
  profile: ODOrgProfile;
  strategy: ODStrategyInputs;
  operating_model: ODOperatingModelInputs;
  scores: ODMaturityScores;
  weights?: Record<string, number> | null;
  agent_config: ODAgentConfig;
  computed?: ComputedOrganizationDesign | null;
}

export interface OrganizationDesignCreate {
  name: string;
  description?: string;
  organization?: string;
  designer?: string;
  status?: OrganizationDesignStatus;
  profile?: ODOrgProfile;
  strategy?: ODStrategyInputs;
  operating_model?: ODOperatingModelInputs;
  scores?: ODMaturityScores;
  weights?: Record<string, number> | null;
  agent_config?: ODAgentConfig;
}

export const organizationDesignApi = {
  list: async (status?: OrganizationDesignStatus): Promise<OrganizationDesign[]> => {
    const params = status ? { status } : {};
    const response = await client.get<OrganizationDesign[]>("/api/v1/organization-designs", { params });
    return response.data;
  },
  get: async (id: string): Promise<OrganizationDesign> => {
    const response = await client.get<OrganizationDesign>(`/api/v1/organization-designs/${id}`);
    return response.data;
  },
  create: async (data: OrganizationDesignCreate): Promise<OrganizationDesign> => {
    const response = await client.post<OrganizationDesign>("/api/v1/organization-designs", data);
    return response.data;
  },
  update: async (id: string, data: Partial<OrganizationDesignCreate>): Promise<OrganizationDesign> => {
    const response = await client.put<OrganizationDesign>(`/api/v1/organization-designs/${id}`, data);
    return response.data;
  },
  delete: async (id: string): Promise<OrganizationDesign> => {
    const response = await client.delete<OrganizationDesign>(`/api/v1/organization-designs/${id}`);
    return response.data;
  },
  framework: async (): Promise<Record<string, any>> => {
    const response = await client.get<Record<string, any>>("/api/v1/organization-designs/framework");
    return response.data;
  },
};

// ─────────────────────────── Govern Audit API ───────────────────────────
// Append-only governance audit / decision log. Backend uses snake_case
// (decision_context, ts as ISO datetime); the Govern module's AuditEvent shape
// is camelCase with a human-ish ts. These helpers map between the two so the
// backend is a drop-in for the frontend auditLog store.

export interface GovernAuditEventDto {
  id: string;
  ts: string;
  category: string;
  severity: string;
  actor: string;
  summary: string;
  action: string;
  agent?: string | null;
  evidence?: string | null;
  decision_context?: string | null;
  created_by?: string | null;
}

/** The frontend-facing shape (mirrors components/govern/mockData AuditEvent). */
export interface GovernAuditEvent {
  id: string;
  ts: string;
  /**
   * `control_action` is a fleet-control action (kill switch arm/disarm, the five fleet
   * controls) recorded by `api/routes/govern_agent_killswitch.py`. Those events also
   * carry a structured `control_action` payload on the wire, which this shape does not
   * map - read it through `governControlAuditApi.actions()` instead, which is typed for
   * it. Listed here because the union is a closed type and an unlisted value makes
   * `catBg[e.category]` in AuditIncidents.tsx resolve to undefined.
   */
  category: 'guardrail' | 'incident' | 'approval' | 'deployment' | 'config' | 'enforcement' | 'a2a' | 'control_action';
  severity: 'low' | 'medium' | 'high' | 'critical';
  actor: string;
  summary: string;
  action: string;
  agent?: string;
  evidence?: string;
  decisionContext?: string;
}

export interface GovernAuditEventCreate {
  category: GovernAuditEvent['category'];
  severity: GovernAuditEvent['severity'];
  actor: string;
  summary: string;
  action: string;
  agent?: string;
  evidence?: string;
  decisionContext?: string;
}

function fromAuditDto(d: GovernAuditEventDto): GovernAuditEvent {
  // Render ISO datetime as "YYYY-MM-DD HH:mm" to match the module's display style.
  const ts = typeof d.ts === 'string' && d.ts.includes('T')
    ? d.ts.slice(0, 16).replace('T', ' ')
    : d.ts;
  return {
    id: d.id,
    ts,
    category: d.category as GovernAuditEvent['category'],
    severity: d.severity as GovernAuditEvent['severity'],
    actor: d.actor,
    summary: d.summary,
    action: d.action,
    agent: d.agent ?? undefined,
    evidence: d.evidence ?? undefined,
    decisionContext: d.decision_context ?? undefined,
  };
}

/**
 * The audit feed WITH its provenance.
 *
 * `GET /govern/audit/events` returns a bare list, and on a DynamoDB throw the service
 * serves an in-memory buffer at HTTP 200. The frontend concluded "Live" from the call
 * having returned, which is not a statement about the table: three reloads of
 * /govern/audit with identical data state were measured producing "Live (Audit API)",
 * then "Demo", then "Live (Audit API)". `/events/feed` is the same rows plus the facts
 * needed to badge honestly.
 *
 * FIELD RULES:
 *  - `live` is TRUE only when the DynamoDB table actually answered. A table that answers
 *    EMPTY is `live: true` with `total: 0` — a measured zero, not a degrade.
 *  - `source` is 'dynamodb' | 'memory' | 'not-configured'. 'memory' means the buffer was
 *    served because the query failed, so its counts describe the buffer and NOT the log.
 *  - `total` / `seeded` / `measured` are three buckets over THIS response, and
 *    `measured + seeded === total`. `truncated` is what makes `total` a floor.
 *  - badge on `live && seeded === 0`. Seeded rows are the graduation backfill, which
 *    writes dated APPROVAL events that were previously indistinguishable from recorded
 *    ones.
 */
export interface GovernAuditFeed {
  events: GovernAuditEvent[];
  total: number;
  seeded: number;
  measured: number;
  truncated: boolean;
  live: boolean;
  source: "dynamodb" | "memory" | "not-configured";
  note: string | null;
}

interface GovernAuditFeedDto {
  events: GovernAuditEventDto[];
  total: number;
  seeded: number;
  measured: number;
  truncated: boolean;
  live: boolean;
  source: "dynamodb" | "memory" | "not-configured";
  note: string | null;
}

/** One policy assessment block from ApplyGuardrail. Shape is AWS's, passed through. */
export interface AwsGuardrailAssessment { [k: string]: unknown }

export interface AwsGuardrailCheckResult {
  /** AWS's verdict, verbatim: GUARDRAIL_INTERVENED | NONE. */
  action: string;
  intervened: boolean;
  assessments: AwsGuardrailAssessment[];
  outputs: unknown[];
  guardrail_id: string;
  guardrail_version: string;
  /** Present only when it intervened — an audit event is written in that case only. */
  audit_event_id?: string | null;
}

export const governAuditApi = {
  /**
   * Send text through a PUBLISHED Bedrock guardrail and report whether it intervened.
   * POST /govern/audit/check-guardrail — OPERATOR.
   *
   * THIS IS A REAL, BILLED AWS CALL WITH SIDE EFFECTS, and all three matter:
   *   1. `bedrock-runtime:ApplyGuardrail` is charged per call.
   *   2. It emits guardrail CloudWatch telemetry, so it moves the very
   *      `/govern/guardrails/telemetry` intervention counts the Prompt Governance page
   *      reports as fleet activity.
   *   3. On intervention it WRITES an audit event.
   *
   * There is no dry run — actually calling the guardrail is the entire point — so
   * disclosure is the control. Any surface offering this must state the cost and the
   * telemetry effect next to the button, not in a tooltip.
   *
   * NOT the scheduled efficacy probe. That one runs a fixed corpus to produce a pass
   * rate, is deliberately unreachable by URL (see core/guardrail_probe_scheduler.py), and
   * remains so. This is a single operator-supplied spot check.
   */
  checkGuardrail: async (req: {
    template_id: string;
    text: string;
    source?: 'INPUT' | 'OUTPUT';
    agent?: string;
  }): Promise<AwsGuardrailCheckResult> =>
    (await client.post("/api/v1/govern/audit/check-guardrail", {
      source: 'OUTPUT',
      ...req,
    })).data,

  list: async (category?: string, limit = 200): Promise<GovernAuditEvent[]> => {
    const params: Record<string, string | number> = { limit };
    if (category) params.category = category;
    const response = await client.get<GovernAuditEventDto[]>("/api/v1/govern/audit/events", { params });
    return response.data.map(fromAuditDto);
  },

  /** The same rows as `list()`, plus the honest-degrade triple and the seeded count. */
  listFeed: async (category?: string, limit = 200): Promise<GovernAuditFeed> => {
    const params: Record<string, string | number> = { limit };
    if (category) params.category = category;
    const response = await client.get<GovernAuditFeedDto>("/api/v1/govern/audit/events/feed", { params });
    const d = response.data;
    return { ...d, events: d.events.map(fromAuditDto) };
  },

  append: async (event: GovernAuditEventCreate): Promise<GovernAuditEvent> => {
    const payload = {
      category: event.category,
      severity: event.severity,
      actor: event.actor,
      summary: event.summary,
      action: event.action,
      agent: event.agent,
      evidence: event.evidence,
      decision_context: event.decisionContext,
    };
    const response = await client.post<GovernAuditEventDto>("/api/v1/govern/audit/events", payload);
    return fromAuditDto(response.data);
  },
};

// ─────────────────────────── Govern Graduation API ───────────────────────────
// Earned autonomy computed from the real audit log. The backend returns
// snake_case with a signals/ratchet shape; these helpers adapt to the frontend
// AgentGraduation shape (components/govern/graduationData) so EarnedAutonomyView
// renders backend data with no structural change.

interface BackendScoreProvenance {
  metric: string;
  definition: string;
  polarity: string;
  method: string;
  inputs: string[];
  scored_weight_pct: number;
  known_criteria: number;
  total_criteria: number;
  unknown_criteria: string[];
  min_coverage_pct: number;
  unscored_reason?: string | null;
  live?: boolean;
}

interface BackendGraduation {
  agent_id: string;
  name: string;
  business_unit: string;
  current_level: number;
  target_level: number | null;
  verdict: string;
  /** null means NOT SCORED — too little of the model was known. Never render as 0. */
  readiness: number | null;
  summary: string;
  criteria: {
    label: string; requirement: string; value: string; status: string;
    blocking: boolean; detail?: string; weight?: number; unknown?: boolean;
  }[];
  signals: {
    agreement_rate: number; agreement_trend: string;
    decisions_in_scope?: number; days_in_scope?: number; open_incidents?: number;
    incident_rate?: number; error_rate?: number; guardrail_intervention_rate?: number;
    sufficient_evidence?: boolean; error_rate_measured?: boolean;
  };
  ratchet: { step_down_triggered: boolean; step_down_reason?: string | null };
  reviewer_hours_per_month: number;
  score_provenance?: BackendScoreProvenance | null;
  blocking_failures?: string[];
}

/** Adapt a backend graduation record to the frontend AgentGraduation shape. */
function fromGraduationDto(d: BackendGraduation): any {
  return {
    agentId: d.agent_id,
    name: d.name,
    businessUnit: d.business_unit,
    currentLevel: d.current_level,
    targetLevel: d.target_level,
    verdict: d.verdict,
    // Passed through as null when unscored. Coercing to 0 here would put an
    // uninstrumented agent at the bottom of a readiness ranking as though it had
    // been assessed and failed.
    readiness: d.readiness ?? null,
    summary: d.summary,
    // `insufficient` is carried through, NOT folded into `warning`. This adapter
    // used to map it to "warning", which erased the distinction between a
    // criterion that FAILED and one that could not be evaluated — the same
    // unknown-as-failure conflation the scoring model was fixed to avoid.
    criteria: (d.criteria || []).map(c => ({
      label: c.label, requirement: c.requirement, value: c.value,
      status: c.status,
      blocking: c.blocking, detail: c.detail,
      weight: c.weight ?? 0,
      unknown: c.unknown ?? c.status === 'insufficient',
    })),
    agreementRate: d.signals?.agreement_rate ?? 0,
    agreementTrend: d.signals?.agreement_trend ?? "flat",
    // Track-record signals the drawer renders. Previously dropped, so the drawer
    // showed blanks for data the backend was already returning.
    decisionsInScope: d.signals?.decisions_in_scope ?? 0,
    daysInScope: d.signals?.days_in_scope ?? 0,
    openIncidents: d.signals?.open_incidents ?? 0,
    incidentRate: d.signals?.incident_rate ?? 0,
    errorRate: d.signals?.error_rate ?? 0,
    guardrailInterventionRate: d.signals?.guardrail_intervention_rate ?? 0,
    sufficientEvidence: d.signals?.sufficient_evidence ?? false,
    errorRateMeasured: d.signals?.error_rate_measured ?? false,
    reviewerHoursPerMonth: d.reviewer_hours_per_month,
    stepDown: { triggered: !!d.ratchet?.step_down_triggered, reason: d.ratchet?.step_down_reason ?? undefined },
    reclaimable: d.verdict === "ready" && !d.ratchet?.step_down_triggered,
    blockingFailures: d.blocking_failures ?? [],
    scoreProvenance: d.score_provenance
      ? {
          metric: d.score_provenance.metric,
          definition: d.score_provenance.definition,
          polarity: d.score_provenance.polarity,
          method: d.score_provenance.method,
          inputs: d.score_provenance.inputs ?? [],
          scoredWeightPct: d.score_provenance.scored_weight_pct,
          knownCriteria: d.score_provenance.known_criteria,
          totalCriteria: d.score_provenance.total_criteria,
          unknownCriteria: d.score_provenance.unknown_criteria ?? [],
          minCoveragePct: d.score_provenance.min_coverage_pct,
          unscoredReason: d.score_provenance.unscored_reason ?? undefined,
          live: d.score_provenance.live ?? true,
        }
      : undefined,
  };
}

export const governGraduationApi = {
  list: async (): Promise<any[]> => {
    const response = await client.get<BackendGraduation[]>("/api/v1/govern/graduation");
    return response.data.map(fromGraduationDto);
  },

  seed: async (): Promise<{ seeded_agents: string[]; roster: number }> => {
    const response = await client.post("/api/v1/govern/graduation/seed", {});
    return response.data;
  },

  promote: async (agentId: string, probationDays?: number, overrideStepDown = false): Promise<any> => {
    const response = await client.post(`/api/v1/govern/graduation/${agentId}/promote`, {
      probation_days: probationDays ?? null,
      override_step_down: overrideStepDown,
    });
    return fromGraduationDto(response.data);
  },

  reportIncident: async (agentId: string): Promise<any> => {
    const response = await client.post(`/api/v1/govern/graduation/${agentId}/report-incident`, {});
    return fromGraduationDto(response.data);
  },
};

// ─────────────────────────── Govern Enforcement API ───────────────────────────
// Runtime allow/pause/deny PDP. The gate matrix + dry-run evaluate work with no
// table (pure logic), so this surface is fully live locally.

export type GateMatrix = Record<string, Record<string, Record<string, string>>>;

export interface EnforcementDecision {
  id: string;
  ts: string;
  agent_id: string;
  scope_level: number;
  action_type: string;
  tool: string;
  risk_tier: string;
  disposition: 'allow' | 'pause' | 'deny';
  reason: string;
  matched_by: string;
  enforcement_mode: 'advisory' | 'blocking';
  source_principal: string;
  args_fingerprint?: string | null;
  handoff_id?: string | null;
  resolved_decision_id?: string | null;
}

export interface EvaluateActionRequest {
  agent_id: string;
  scope_level: number;
  action_type: 'read' | 'write' | 'execute' | 'external' | 'admin';
  tool?: string;
  risk_tier: 'low' | 'medium' | 'high' | 'critical';
  source_principal?: string;
  args?: Record<string, unknown>;
}

/**
 * Which stated rule a deny plan was built against. Narrowest first, which is also the
 * backend default — a default that selected most of the catalog would render a document a
 * reader could copy.
 *
 * Measured live 2026-11-05 through this endpoint: `gate_verdict_fail` selects 2 of 134 and
 * 0 of them are in use; `no_recorded_approval` selects 133 of 134 and 7 ARE in use. The
 * rule is therefore not a display preference — it is the difference between a plan that
 * stops no traffic and one that stops seven models' worth.
 */
export type ModelDenyRule =
  | 'gate_verdict_fail'
  | 'no_recorded_approval'
  | 'no_approval_or_gate_fail';

/** One model the stated rule selects, with the evidence that selected it. */
export interface AwsDeniedModel {
  model_id: string;
  reason: string;
  /** `rule` | `enforced_retirement`. Row-level so the two arms never conflate in a count. */
  selected_by: string;
  /** True = the decision store did not answer, so the REASON attributed may be wrong. */
  retirement_status_unknown: boolean;
  decommissioned_at: string | null;
  gate_verdict: string | null;
  /** null = the approval read did not answer. NOT false. */
  approved: boolean | null;
  /** null = the invocation read did not answer. NOT false. */
  in_use: boolean | null;
  /** null when unread. Never 0 for unread. */
  invocations: number | null;
  stage: string | null;
  /** null means this model CANNOT be expressed as a foundation-model ARN; see `undenyable`. */
  resource_arn: string | null;
  /** Selected AND measured in use: applying the plan stops live traffic. */
  denied_in_production: boolean;
}

/** A tombstone deliberately LEFT OUT of the deny set, with the evidence for leaving it out. */
export interface AwsRetiredExcludedModel {
  model_id: string;
  disposition: string;
  reason: string;
  decommissioned_at: string | null;
  decommission_actor: string | null;
  decommission_reason: string | null;
  successor_model_id: string | null;
}

/** A model the rule could NOT judge, because the evidence it needs was not measured. */
export interface AwsUndecidableModel {
  model_id: string;
  reason: string;
}

/** One principal the plan would attach to, or deliberately would not. */
export interface AwsAffectedPrincipal {
  /** A role NAME, never an ARN. */
  role: string;
  role_class: string;
  in_plan: boolean;
  /** `never_deny` | `default_service_role` | `outside_write_grant`. Set iff `in_plan` is false. */
  exclusion_reason: string | null;
  exclusion_detail: string | null;
  /** False = enforcement cannot reach this principal today, regardless of any approval. */
  within_write_grant: boolean;
  discovered_via: string;
  models: string[];
}

/**
 * What a model-governance IAM Deny WOULD do. NOTHING IS ATTACHED AND NOTHING IS ENFORCED.
 *
 * Backend contract: backend/src/models/govern_model_enforcement.py. Four fields carry the
 * honesty properties a consumer must not flatten:
 *   · `enforced` and `attached` are literal constants on THIS response, never computed —
 *     it is a plan, so both are false by construction. CORRECTED 2026-11-11: the clause
 *     that followed read "There is no apply path in the deployment at all (`apply_plan`
 *     raises `NotImplementedError`)", and that is false. `POST /model-deny-apply` exists,
 *     `modelDenyApply` below calls it, and `apply_plan` no longer exists at all. Read
 *     `attached` / `enforced` from the APPLY response for whether anything is attached;
 *     never infer it from this one.
 *   · `affected_principals` is null — never `[]` — when discovery failed. `[]` would read
 *     as "nothing would be affected", i.e. safe to apply.
 *   · `models_in_use_denied` is null when the invocation read failed, because a 0 there
 *     reads as "this plan stops no traffic" at the moment it lost the ability to tell.
 *   · `idempotency_key` is withheld whenever `plan_complete` is false.
 */
/** One target role in an apply estimate. Three-state on BOTH verdicts, deliberately. */
export interface AwsApplyTargetEstimate {
  role: string;
  role_class: string;
  /**
   * `allowed` | `denied` | `undetermined`.
   *
   * `undetermined` is NOT "not armable" — it is commonly the backend's own missing
   * simulate grant, which is a different finding from a missing write grant. Rendering
   * the two alike is a defect the kill switch already paid for once.
   */
  armable: string;
  /** `can_create` | `cannot` | `unknown`. `unknown` REFUSES; it is not `cannot`. */
  eval_capability: string;
  eval_capability_detail: string;
  /** null = NOT MEASURED. 0 = measured and idle, which is the SAFEST role to apply to. */
  invocations_stopped: number | null;
  /**
   * True when the count is a FLOOR (a truncated log read, or an unnameable model id).
   *
   * ── RENAMED 2026-11-20 FROM `invocations_floor`, WHICH THE BACKEND NEVER SENT. ────────
   * `ApplyTargetEstimate` in `backend/src/models/govern_model_enforcement.py:1992` declares
   * `invocations_stopped_is_floor`, with no alias and no `model_config` alias generator, so
   * the wire field has always been that name. The TS name matched a DIFFERENT model —
   * `AffectedPrincipal.invocations_floor` at `:1199`, on the PLAN response — which is how
   * it got here and why it looked right.
   *
   * THE `?` IS WHY `tsc` STAYED SILENT. An optional field that never arrives is simply
   * `undefined`, and `undefined === true` is false, so `ModelDenyApplyArm`'s floor chip was
   * unreachable for its whole life: every target's blast radius printed as exact. There is
   * no compiler error to find and no runtime error to see — the control just never warns.
   * The flag is REQUIRED on the backend (`bool` with a `False` default), so it is required
   * here now: a missing one is a contract break and should not type-check.
   */
  invocations_stopped_is_floor: boolean;
  models: string[];
  would_write_policy_name: string;
}

export interface AwsApplyEstimateResponse {
  enforced: boolean;
  attached: boolean;
  statement: string;
  rule: string;
  idempotency_key: string | null;
  targets: AwsApplyTargetEstimate[];
  refusals: string[];
  refusal_detail: string[];
  /** The ONE scalar to read. An empty `refusals` does NOT mean ready. */
  ready_to_confirm: boolean;
  invocations_stopped_total: number | null;
  /**
   * True when ANY target's count is a floor, so the total is a floor too.
   *
   * RENAMED 2026-11-20 FROM `invocations_stopped_total_floor`, the same phantom as the
   * per-target flag above and in the same response. The wire name is
   * `invocations_stopped_total_is_floor`
   * (`backend/src/models/govern_model_enforcement.py:2046`). The consequence here was
   * sharper than on the target rows: the blast-radius TOTAL rendered as exact under a
   * tooltip reading "Every target answered" — which is true, and is precisely the state in
   * which a target can still answer with a floor.
   */
  invocations_stopped_total_is_floor: boolean;
  live: boolean;
  source: string;
  note?: string | null;
}

export interface AwsApplyOutcome {
  role: string;
  /** False in dry-run AND on failure. Read `state`, never this alone. */
  written: boolean;
  /** `would_write` | `written` | `failed` | `refused`. */
  state: string;
  error_code?: string | null;
  detail: string;
}

export interface AwsApplyResponse {
  dry_run: boolean;
  /** COMPUTED, not defaulted. True only when a policy was actually written. */
  enforced: boolean;
  rule: string;
  idempotency_key: string | null;
  reason?: string | null;
  outcomes: AwsApplyOutcome[];
  refusals: string[];
  refusal_detail: string[];
  roles_written: number;
  roles_failed: number;
  statement: string;
  live: boolean;
  source: string;
  note?: string | null;
}

/**
 * Whether an Organizations SCP could take effect at all.
 *
 * EVERY FIELD IS NULLABLE AND THAT IS THE CONTRACT, not laziness: a failed Organizations
 * read must render as UNKNOWN. `false` here is a FINDING about this account, and publishing
 * a finding from an absent measurement is the defect this module exists to prevent.
 */
export interface AwsScpTopology {
  policy_type_enabled: boolean | null;
  account_count: number | null;
  is_management_account: boolean | null;
  ou_count: number | null;
  measured: boolean;
  read_errors: string[];
}

/**
 * The SCP document's size against AWS's hard 5,120-byte limit.
 *
 * PUBLISHED RATHER THAN CHECKED AT WRITE TIME. Measured 2026-11-13: this account's catalog
 * holds 126 foundation models at ~69 JSON-encoded bytes per ARN, so a DENYLIST is 8,632
 * bytes and cannot be written at all — which is why the policy is an allowlist. That leaves
 * a ceiling near 68 approved models, and a control which becomes unwritable as approvals
 * accumulate would fail at the exact moment it started working. Hence a response field.
 */
export interface AwsScpBudget {
  size_bytes: number;
  size_limit_bytes: number;
  would_exceed: boolean;
  entries: number;
  entries_max_estimate: number;
  bytes_per_entry_measured: number;
  note: string;
}

/**
 * Who an allowlist WOULD deny, and whether it is safe to attach at all.
 *
 * THE HEADLINE IS `in_use_unapproved`, not the counts above it. An allowlist denies
 * everything outside the approved set, so any model that is BOTH in use and unapproved is a
 * production call the policy would break. Measured on this account 2026-11-13 and
 * re-measured after `501b2b56` narrowed `in_use` to SUCCEEDED invocations: 136 models, 2
 * approved, 11 in use, **9 in use and unapproved**. Both readings agreed at 9.
 *
 * `safe_to_attach` is THREE-STATE and the null is the point. An approval read that did not
 * answer must not render as "safe" — and because this shape fails CLOSED, that particular
 * confusion ends in an outage rather than in under-enforcement. Never collapse `null`.
 */
export interface AwsAllowlistExposure {
  /** `null` if the read failed. */
  approved: number | null;
  /** `null` if the read failed. */
  in_use: number | null;
  /** THE BLOCKER. `null` unless BOTH reads answered — it is a conjunction. */
  in_use_unapproved: number | null;
  /** The ids, so an operator can approve them rather than go and find them. */
  in_use_unapproved_models: string[];
  /** Rows whose approval state is unknown. Each blocks as surely as a known one. */
  unmeasured: number;
  /** True only when every in-use model is approved AND nothing is unmeasured. */
  safe_to_attach: boolean | null;
  note: string;
}

/** What an SCP WOULD enforce. The apply arm refuses on this account's measured topology. */
export interface AwsModelScpPlanResponse {
  /** `null` when unmeasured, `false` only on a measured blocker. Never `false` on a failure. */
  can_take_effect: boolean | null;
  cannot_reasons: string[];
  topology: AwsScpTopology;
  policy_name: string;
  policy_document: Record<string, unknown>;
  approved_models: string[];
  /**
   * `false` when the approval store did not answer — the allowlist is then UNKNOWN, NOT
   * empty. An empty allowlist denies the entire catalog, so collapsing the two would
   * publish a document far stricter than anything an operator chose.
   */
  approvals_measured: boolean;
  budget: AwsScpBudget;
  /** Organizations verbs the IAM TEMPLATE lacks. Template, not account — they differ. */
  grants_missing: string[];
  attached: boolean;
  enforced: boolean;
  statement: string;
  live: boolean;
  source: string;
  note: string | null;
  method: string;
  /**
   * The key a confirm step must echo. `null` whenever the plan is a FLOOR (unmeasured
   * topology or unreadable approval store), so an incomplete plan cannot be confirmed at
   * all — the absence of a key is the first refusal, not a missing convenience.
   */
  idempotency_key: string | null;
  /**
   * Who this allowlist would deny IF it took effect. Carried on the plan because the
   * topology blocker MASKS it on this account: `can_take_effect` is `false`, so an operator
   * reading only the refusal list would never learn the document denies models serving live
   * traffic. `null` when the approval store did not answer — not an empty exposure.
   */
  exposure: AwsAllowlistExposure | null;
  /**
   * Has this mechanism's write ever been executed anywhere? Always `false`, and not a
   * placeholder. The IAM sibling can say `true` (`iam:PutRolePolicy` reached nine real
   * roles on 2026-11-13, was read back on all nine and reverted). This arm cannot run on
   * this account at all, so implying parity by omitting the field would be the
   * "built equals proven" conflation this module removed from eighteen sites.
   */
  write_proven: boolean;
}

/** The SCP apply confirm payload. A BODY, so no URL can carry an organization-wide write. */
export interface AwsModelScpApplyRequest {
  /** From a plan you were SHOWN. The server recomputes and refuses on a mismatch. */
  idempotency_key?: string | null;
  /** >= 20 chars, two distinct words. The only durable record of why this happened. */
  reason: string;
  /** TRUE by default on the server. Leaving it alone produces a named refusal. */
  dry_run?: boolean;
}

/** The SCP apply result. On this account every call returns refusals and writes nothing. */
export interface AwsModelScpApplyResponse {
  dry_run: boolean;
  /** Computed, never defaulted — a hardcoded `false` became a lie here once already. */
  enforced: boolean;
  policy_name: string;
  policy_id: string | null;
  attached_targets: string[];
  idempotency_key: string | null;
  reason: string | null;
  refusals: string[];
  refusal_detail: string[];
  /** See `AwsModelScpPlanResponse.write_proven`. False even on a successful write. */
  write_proven: boolean;
  statement: string;
  live: boolean;
  source: string;
  note: string | null;
}

export interface AwsModelDenyPlanResponse {
  /** ALWAYS false. */
  enforced: boolean;
  /** ALWAYS false. */
  attached: boolean;
  statement: string;
  rule: string;
  rule_describe: string;
  /** The deny set is a UNION of the rule and an unconditional enforced-retirement arm. */
  selection_describe: string;
  models_denied: AwsDeniedModel[];
  models_undecidable: AwsUndecidableModel[];
  models_denied_by_rule: number | null;
  /** Retired by us and STILL INVOKED. null when either read did not answer, never 0. */
  models_denied_retired_in_use: number | null;
  models_retired_excluded: AwsRetiredExcludedModel[];
  /** False = the decision store did not answer and every row's tombstone status is UNKNOWN. */
  retirements_measured: boolean;
  /** DENOMINATOR: rows considered, INCLUDING retired ones. null when unread, never 0. */
  models_total: number | null;
  /** The live-traffic blast radius. null when the invocation read did not answer. */
  models_in_use_denied: number | null;
  models_measured: boolean;
  /** Selected but NOT expressible as a foundation-model ARN, so the document misses them. */
  undenyable: string[];
  /** null means UNKNOWN. Never `[]` for a failed read. */
  affected_principals: AwsAffectedPrincipal[] | null;
  principals_measured: boolean;
  principals_unknown_reason: string | null;
  principals_in_plan: number | null;
  principals_excluded: number | null;
  /** ALWAYS 'floor'. `iam:PassRole` is invisible to any call-site census. */
  principal_completeness: string;
  principal_discovery_method: string;
  policy_name: string;
  /** The exact document that WOULD be attached. null when nothing is selected. */
  policy_document: Record<string, unknown> | null;
  policy_document_note: string;
  scope_note: string;
  plan_complete: boolean;
  plan_incomplete_reasons: string[];
  /**
   * MEASURED LIMITS ON REACH, not missing inputs — so these do NOT make the plan
   * incomplete and do not refuse an apply. Split out of `plan_incomplete_reasons`
   * 2026-11-11, because conflating the two made the apply arm permanently unreachable: a
   * caller that is not an IAM role (a service principal invoking Bedrock, say) is normal
   * and never goes away, so the guard could never be satisfied.
   *
   * They still RENDER — `applyReadiness` carries them on its `complete` arm. The deny set
   * is correct for what it covers; this is what it does not cover.
   */
  coverage_gaps: string[];
  /** null whenever `plan_complete` is false. */
  idempotency_key: string | null;
  never_block: string[];
  live: boolean;
  source: string;
  note: string | null;
  method: string;
}

export const governEnforcementApi = {
  gate: async (): Promise<{ gate: GateMatrix; legend: Record<string, string> }> => {
    const response = await client.get("/api/v1/govern/enforcement/gate");
    return response.data;
  },

  /**
   * What an Organizations SCP WOULD enforce: deny-by-default, allow-on-approval. A READ.
   *
   * THE SCALING ARM beside `modelDenyPlan`'s IAM Deny. The IAM arm is proven to PREVENT and
   * its three limits are all per-principal in origin; an SCP answers all three at once
   * because it is account-wide, reaches principals that do not exist yet, and cannot be
   * removed from inside the account.
   *
   * SAFE TO FETCH ON MOUNT, which is the opposite of `modelDenyPlan` and worth stating.
   * That one is gated behind an explicit click because every call re-runs a billable 720h
   * Logs Insights query (measured 3.65s / 3.95s back to back, so no server cache). This one
   * reads Organizations metadata and the onboarding spine — no Logs Insights, nothing
   * billed per GB — so the cost argument for deferring it does not apply.
   *
   * `can_take_effect` is `null` when the topology could not be read and `false` only on a
   * MEASURED blocker. Never treat `null` as "SCPs cannot govern this account".
   *
   * `GET /govern/enforcement/model-scp-plan`
   */
  modelScpPlan: async (): Promise<AwsModelScpPlanResponse> => {
    const response = await client.get<AwsModelScpPlanResponse>(
      "/api/v1/govern/enforcement/model-scp-plan",
    );
    return response.data;
  },

  /**
   * Create-or-update and attach the allowlist SCP, or REFUSE. **Refuses on this account.**
   *
   * A POST WITH A BODY, so no URL can carry an organization-wide write, and `dryRun`
   * defaults TRUE here as it does on the server. ADMIN on the backend — an SCP is wider
   * and harder to undo than an inline role policy, since it covers principals that do not
   * exist yet and cannot be removed from inside a governed account.
   *
   * EVERY CALL REFUSES HERE, measured 2026-11-14 rather than assumed: `can_take_effect:
   * false`, `is_management_account: true`, `account_count: 1`, `ou_count: 0`, `measured:
   * true`, `read_errors: []`. Three independent blockers, each sufficient alone. So
   * `organizations:AttachPolicy` cannot fire on this account and `write_proven` is `false`.
   *
   * READ `refusals` IN FULL, never just the first. The topology blocker fires on every call
   * and would mask the exposure refusal — and the day a member account appears, exposure
   * becomes the only thing between a confirm click and an org-wide outage of the models
   * currently in use.
   *
   * `POST /govern/enforcement/model-scp-apply`
   */
  modelScpApply: async (
    idempotencyKey: string | null,
    reason: string,
    dryRun = true,
  ): Promise<AwsModelScpApplyResponse> =>
    (await client.post<AwsModelScpApplyResponse>(
      "/api/v1/govern/enforcement/model-scp-apply",
      { idempotency_key: idempotencyKey, reason, dry_run: dryRun },
    )).data,

  /**
   * What a model-governance Deny WOULD do. A READ — it attaches nothing.
   *
   * CORRECTED 2026-11-11. This used to continue "and there is no sibling method here that
   * applies one, because the backend has no apply path". There IS a sibling method —
   * `modelDenyApply`, in this same object — and it has had one since the apply arm shipped.
   *
   * VIEWER, not OPERATOR, deliberately: this is the artifact a reviewer needs BEFORE
   * deciding whether the act should exist at all.
   *
   * FETCHED ON AN EXPLICIT ACTION, NEVER ON MOUNT, and the reason is the cost rather than
   * the latency. Measured twice back to back 2026-11-05 against the live account: 3.65s
   * then 3.95s — so there is NO server-side cache, and every call re-runs a 720h Logs
   * Insights query over /aws/bedrock/model-invocations plus a paginated fleet role
   * enumeration. Logs Insights bills per GB scanned, so a panel that fetched on arrival
   * would bill a query every time a reader opened the section.
   * `GET /govern/enforcement/model-deny-plan`
   */
  modelDenyPlan: async (rule?: ModelDenyRule): Promise<AwsModelDenyPlanResponse> =>
    (await client.get("/api/v1/govern/enforcement/model-deny-plan", {
      params: rule ? { rule } : {},
    })).data,

  /**
   * `GET /govern/enforcement/model-deny-estimate` — could the plan be WRITTEN, per role?
   *
   * READ-ONLY. VIEWER, like the plan, because this is the blast-radius artifact a reviewer
   * needs BEFORE deciding whether the act should exist.
   *
   * A SEPARATE CALL FROM THE PLAN, and it is more expensive: one
   * `iam:SimulatePrincipalPolicy` plus up to several policy reads PER affected role. So it
   * is fetched on an explicit action for the same reason the plan is — never on mount.
   */
  modelDenyEstimate: async (rule?: ModelDenyRule): Promise<AwsApplyEstimateResponse> =>
    (await client.get("/api/v1/govern/enforcement/model-deny-estimate", {
      params: rule ? { rule } : {},
    })).data,

  /**
   * `POST /govern/enforcement/model-deny-apply` — attach the Deny, or REFUSE.
   *
   * ══════════════════════════════════════════════════════════════════════════════════════
   * THE ONLY METHOD IN THIS FILE THAT CAN WRITE AN IAM POLICY
   * ══════════════════════════════════════════════════════════════════════════════════════
   *
   * `dryRun` DEFAULTS TRUE, and that is a deliberate difference from most methods here: a
   * caller who forgets the argument writes nothing and gets back a refusal that says why.
   * The server refuses independently — nine conditions, all returned at once — so this
   * default is defence in depth rather than the only guard.
   *
   * IT IS A POST, NOT A GET WITH A FLAG. The plan and the estimate are GETs because they
   * are reads. This changes the governed account, so it must not be reachable by editing a
   * URL: A URL MAY PRESELECT, A URL MAY NEVER ACT, and that invariant is gated repo-wide.
   *
   * `idempotencyKey` MUST come from a plan or estimate the caller was SHOWN. The server
   * recomputes the plan and refuses if the key no longer matches, so a plan the estate has
   * moved under cannot be applied. Passing a key from anywhere else defeats the only
   * protection against applying a stale blast radius.
   *
   * `reason` needs at least 20 characters and two distinct words. It is the only durable
   * record of why an identity-layer write was taken.
   */
  modelDenyApply: async (
    rule: ModelDenyRule,
    idempotencyKey: string | null,
    reason: string,
    dryRun = true,
  ): Promise<AwsApplyResponse> =>
    (await client.post("/api/v1/govern/enforcement/model-deny-apply", {
      rule,
      idempotency_key: idempotencyKey,
      reason,
      dry_run: dryRun,
    })).data,

  evaluate: async (req: EvaluateActionRequest, dryRun = true, mode: 'advisory' | 'blocking' = 'advisory'): Promise<EnforcementDecision> => {
    const response = await client.post<EnforcementDecision>(
      `/api/v1/govern/enforcement/evaluate?dry_run=${dryRun}&mode=${mode}`, req,
    );
    return response.data;
  },

  /**
   * The enforcement decision history, AND whether the store answered.
   *
   * RESPONSE SHAPE CHANGED 2026-11-12. This returned `EnforcementDecision[]` and the
   * backend returned a bare list, because `list_decisions` caught every exception from its
   * DynamoDB query and returned `[]`. **So a failed read and an empty decision log were
   * byte-identical on the wire** — on the enforcement audit trail, where "nothing was
   * denied" and "we cannot tell you what was denied" are opposite claims to a reviewer.
   *
   * Breaking the shape cost nothing, which is itself the finding: a grep of `frontend/src`
   * for `enforcement/decisions` and `listDecisions` found **zero callers** besides this
   * method, and this method had none either. Nothing ever rendered the ambiguity, which is
   * partly why it survived.
   *
   * **Read `decisions_measured` FIRST.** `records: []` with `true` is a measured finding
   * (nothing has been decided); with `false` it is UNKNOWN and must never render as zero.
   * Then check `truncated` — a full page makes `total` a floor.
   *
   * MEASURED live 2026-11-12, in-container, by running the query directly rather than
   * trusting the route: it SUCCEEDS with `Count = 0` against
   * `fsi-control-plane-govern-enforcement`. So the empty log today is a genuine measured
   * zero — the defect was never a wrong number, it was that the code could not say which
   * kind of zero it had.
   */
  decisions: async (agentId?: string): Promise<AwsEnforcementDecisionLog> => {
    const params = agentId ? { agent_id: agentId } : {};
    const response = await client.get<AwsEnforcementDecisionLog>("/api/v1/govern/enforcement/decisions", { params });
    return response.data;
  },
};

// ══════════════════════ LATENT INVOKE CAPABILITY ══════════════════════
//
// `permitted \ actual` for `bedrock:InvokeModel`. THE OPPOSITE BOUND to the deny plan
// above, which is why it is a separate object at a separate prefix: the plan's affected
// principals are a FLOOR (`principal_completeness: 'floor'`) and this difference is a
// CEILING. Two principal counts, both about IAM, erring in opposite directions — rendering
// them as comparable numbers is the mistake the split exists to prevent.

/**
 * Which direction the published set errs in. Mirrors `SetBound`
 * (`backend/src/models/govern_latent_capability.py`).
 *
 * THERE IS NO `'floor'` MEMBER AND THAT IS LOAD-BEARING. A windowed actual set can only be
 * a SUBSET of what principals have ever done, so the difference can only be a superset of
 * the truth. A union-shaped `'floor'` arriving here should fail to typecheck, not render.
 */
export type LatentSetBound = 'ceiling' | 'unmeasurable';

/** Mirrors `RequirementVerdict` / `UnmeasurableKind` from `models/govern_use_case_gates.py`. */
export type LatentVerdict = 'met' | 'unmet' | 'unmeasurable';

/**
 * The window every figure on this surface is relative to.
 *
 * READ `effective_hours`, NOT `hours`. The request asks for a window; the EVIDENCE is
 * bounded by whichever is shorter, the window or the invocation log group's own lifetime.
 * A group that was destroyed and recreated keeps answering honest-looking questions over
 * whatever survived, and `data_available_from` is the only field that can reveal it.
 */
export interface AwsLatentWindow {
  hours: number;
  start: string;
  end: string;
  max_hours: number;
  /** Measured log-group `creationTime`. Null means nobody can tell how far back data goes. */
  data_available_from: string | null;
  /** min(hours, hours since the group existed). Null when the group's start is unknown. */
  effective_hours: number | null;
  /** True when part of the requested window predates the log group entirely. */
  window_exceeds_data: boolean | null;
  note: string;
}

export interface AwsLatentPrincipal {
  role_name: string;
  /** Policy NAMES. Never ARNs — a customer-managed policy ARN embeds the account id. */
  grant_sources: string[];
  /** The window this row's absence is relative to. Repeated per row on purpose. */
  absent_from_window_hours: number;
  inference_note: string;
  /** Non-null for AVA's own / eval-bearing roles, whose grant must NOT be revoked. */
  never_deny_reason: string | null;
}

export interface AwsLatentUndecidedPrincipal {
  role_name: string;
  reason: string;
}

/**
 * `GET /govern/latent-capability/invoke-model`. Mirrors `LatentCapabilityResponse`
 * (`backend/src/models/govern_latent_capability.py`) — reconcile against that file.
 *
 * EVERY COUNT IS NULLABLE AND NULL IS NOT ZERO. `latent_count: 0` with `live: true` is a
 * measured finding that nobody holds an unexercised grant. `latent_count: null` with
 * `live: false` means a read failed — and the fabrication it prevents is specific:
 * `permitted \ {}` is the whole permitted set, so a surface that treated a dead invocation
 * read as "nobody invoked" would publish every role in the account as latent.
 */
export interface AwsLatentCapabilityResponse {
  bound: LatentSetBound;
  verdict: LatentVerdict;
  unmeasurable_kind: string | null;
  verdict_reason: string;
  requirement: string;
  ceiling_argument: string;
  window: AwsLatentWindow;
  latent_count: number | null;
  latent_principals: AwsLatentPrincipal[];
  permitted_count: number | null;
  exercised_count: number | null;
  roles_read: number | null;
  callers_in_window: number | null;
  invoking_roles_not_permitted: string[];
  undecided_principals: AwsLatentUndecidedPrincipal[];
  permitted_truncated: boolean;
  actual_truncated: boolean;
  coverage_limits: string[];
  live: boolean;
  source: string;
  note: string | null;
  method: string;
}

export const governLatentCapabilityApi = {
  /**
   * Which principals hold `bedrock:InvokeModel` and did not exercise it in the window.
   *
   * A READ. There is no sibling method that writes, and the absence is a decision rather
   * than a gap: the evidence is a CEILING, and "revoke everything on this list" would break
   * a working agent that last invoked the day before the window opened.
   *
   * FETCHED ON AN EXPLICIT ACTION, NEVER ON MOUNT, for the same reason `modelDenyPlan` is:
   * the cost, not the latency. It pays a PAGINATED `iam:GetAccountAuthorizationDetails`
   * plus a Logs Insights query over /aws/bedrock/model-invocations, and Logs Insights bills
   * per GB scanned — so a panel that fetched on arrival would bill a query every time a
   * reader opened the section.
   *
   * A WIDER `hours` GIVES A TIGHTER CEILING, which is the opposite of the usual intuition:
   * more roles get seen invoking, so fewer appear latent. The default matches the cap on
   * `GET /govern/models/invocations` so a figure here and a figure there compare without
   * conversion; the maximum is the model-enforcement plan's own window over the same group.
   *
   * `GET /govern/latent-capability/invoke-model`
   */
  invokeModel: async (hours?: number): Promise<AwsLatentCapabilityResponse> =>
    (await client.get<AwsLatentCapabilityResponse>("/api/v1/govern/latent-capability/invoke-model", {
      params: hours ? { hours } : {},
    })).data,
};

/**
 * `GET /govern/enforcement/decisions`. Mirrors `EnforcementDecisionLog`
 * (`backend/src/models/govern_enforcement.py`) — reconcile against that file.
 */
export interface AwsEnforcementDecisionLog {
  records: EnforcementDecision[];
  /** `len(records)` AFTER any `agent_id` filter. */
  total: number;
  /**
   * THE FIELD TO READ FIRST. False means the read failed, so `records` and `total` are
   * not evidence of anything — not of zero decisions, and not of a clean history.
   */
  decisions_measured: boolean;
  /**
   * The query returned a full page, so the history may be longer than shown. Computed on
   * the RAW page before the linkage-marker skip and the `agent_id` filter, because both
   * narrow the list and measuring after them would under-report truncation.
   */
  truncated: boolean;
  live: boolean;
  source: string;
  note: string | null;
}

// ─────────────────────────── Govern SR 26-2 API ───────────────────────────

export interface Sr26Control {
  id: string; label: string; agent_reframe: string;
  status: string; evaluated_value?: string | null; signal_source: string; iso42001_ref?: string | null;
}
export interface Sr26Pillar { key: string; name: string; controls: Sr26Control[]; }
export interface Sr26Computed {
  total_controls: number; passed: number; conformance_pct: number; evidence_backed_pct: number;
  warning?: number; failed?: number; not_started?: number; last_evaluated_at?: string | null;
}
export interface Sr26Mapping {
  sr26_id: string; name: string; standard: string; agent_id?: string | null;
  materiality_tier: string; pillars: Sr26Pillar[]; computed?: Sr26Computed | null;
}

export const governSr26Api = {
  list: async (): Promise<Sr26Mapping[]> => (await client.get("/api/v1/govern/sr26/mappings")).data,
  create: async (name: string, agent_id?: string): Promise<Sr26Mapping> =>
    (await client.post("/api/v1/govern/sr26/mappings", { name, agent_id })).data,
  evaluate: async (id: string, autonomy_level?: number, graduation_ready?: boolean): Promise<Sr26Mapping> =>
    (await client.post(`/api/v1/govern/sr26/mappings/${id}/evaluate`, { autonomy_level, graduation_ready })).data,
};

// ─────────────────────────── Govern A2A Trust API ───────────────────────────

export interface DelegationDecision {
  id: string; ts?: string; source_agent_id: string; target_agent_id: string; action: string;
  effect: 'permit' | 'deny'; denied_by?: string | null; reason: string; matched_policy_id?: string | null;
  effective_autonomy_ceiling: number; requested_autonomy: number; source_scope: number; target_scope: number;
}
export interface TrustPolicy {
  policy_id: string; name: string; source_pattern: string; target_pattern: string;
  allowed_actions: string[]; effect: string; max_delegated_autonomy: number; enabled: boolean;
}

/**
 * A registered agent identity in AVA's own A2A trust store (DynamoDB
 * `AGENTIDENTITY#<id>`), as returned by `GET /govern/a2a-trust/identities`.
 *
 * TWO THINGS TO KNOW BEFORE BADGING THIS DATA:
 *  1. The endpoint returns a BARE JSON array — no `live`/`source`/`note`
 *     envelope. There is no liveness flag to read, so the only signal is whether
 *     the request resolved. Treat a resolved fetch as "the scan ran" and a
 *     rejection as "nobody looked"; never substitute `[]` for a rejection.
 *  2. A row here is AVA's own configuration, not AWS inventory. `scope_level` is
 *     the attested autonomy ceiling input for `governA2AApi.evaluate`; an id with
 *     no counterpart in `governAgentCoreApi.agents()` is a registry row, not a
 *     discovered agent. See `assetReadState.deriveIdentityProvenance`.
 */
export interface A2AAgentIdentity {
  agent_id: string;
  name: string;
  /** 1 No Agency · 2 Prescribed · 3 Supervised · 4 Full Agency. */
  scope_level: number;
  /** IAM role the identity is bound to. Null on every seeded row measured so far. */
  role_arn?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
}

export const governA2AApi = {
  listPolicies: async (): Promise<TrustPolicy[]> => (await client.get("/api/v1/govern/a2a-trust/policies")).data,
  /** Registered agent identities (bare array — see A2AAgentIdentity). */
  listIdentities: async (): Promise<A2AAgentIdentity[]> =>
    (await client.get("/api/v1/govern/a2a-trust/identities")).data,
  evaluate: async (req: {
    source_agent_id: string; target_agent_id: string; action: string;
    requested_autonomy: number; chain_depth?: number;
  }): Promise<DelegationDecision> =>
    (await client.post("/api/v1/govern/a2a-trust/evaluate", req)).data,
  exportCedar: async (policyId: string): Promise<{ cedar: string }> =>
    (await client.get(`/api/v1/govern/a2a-trust/policies/${policyId}/cedar`)).data,
};

// ─────────────────────────── Govern Conformance API (ISO 42001) ───────────────────────────

export interface ClauseControl {
  id: string; section: string; label: string; status: string;
  evidence?: string | null; owner?: string | null; due_date?: string | null;
}
export interface ConformanceCategory { name: string; controls: ClauseControl[]; }
export interface ConformanceComputed {
  total_controls: number; passed: number; in_progress: number; failed: number;
  not_started: number; not_applicable: number; conformance_pct: number;
}
export interface ConformanceRecord {
  conformance_id: string; name: string; standard: string; organization?: string | null;
  next_audit?: string | null; categories: ConformanceCategory[]; computed?: ConformanceComputed | null;
}

// A starter ISO/IEC 42001 clause catalog (Cl. 4-9), used to create the first
// record so the surface has content in a fresh environment.
export const DEFAULT_ISO42001_CATEGORIES: ConformanceCategory[] = [
  { name: 'Clause 4-5: Context & Leadership', controls: [
    { id: 'ISO-4.1', section: 'Cl. 4.1', label: 'Organizational context determined', status: 'pass', owner: 'AI Governance Council' },
    { id: 'ISO-4.3', section: 'Cl. 4.3', label: 'AIMS scope defined', status: 'pass', owner: 'AI Governance Council' },
    { id: 'ISO-5.1', section: 'Cl. 5.1', label: 'Leadership commitment demonstrated', status: 'pass', owner: 'C-Suite' },
    { id: 'ISO-5.2', section: 'Cl. 5.2', label: 'AI policy established', status: 'pass', owner: 'AI Governance Council' },
  ]},
  { name: 'Clause 6: Planning', controls: [
    { id: 'ISO-6.1', section: 'Cl. 6.1', label: 'AI risks and opportunities addressed', status: 'pass', owner: 'Risk Management' },
    { id: 'ISO-6.2', section: 'Cl. 6.2', label: 'AIMS objectives set and tracked', status: 'in-progress', owner: 'AI Governance Council' },
  ]},
  { name: 'Clause 7: Support', controls: [
    { id: 'ISO-7.2', section: 'Cl. 7.2', label: 'Competence requirements defined', status: 'pass', owner: 'HR' },
    { id: 'ISO-7.3', section: 'Cl. 7.3', label: 'Awareness program implemented', status: 'in-progress', owner: 'L&D' },
    { id: 'ISO-7.5', section: 'Cl. 7.5', label: 'Documented information controlled', status: 'pass', owner: 'Compliance' },
  ]},
  { name: 'Clause 8: Operation', controls: [
    { id: 'ISO-8.2', section: 'Cl. 8.2', label: 'AI system impact assessment', status: 'pass', owner: 'RAI Council' },
    { id: 'ISO-8.3', section: 'Cl. 8.3', label: 'AI system lifecycle processes', status: 'pass', owner: 'ML Platform' },
    { id: 'ISO-8.4', section: 'Cl. 8.4', label: 'Third-party AI relationships managed', status: 'in-progress', owner: 'Vendor Management' },
  ]},
  { name: 'Clause 9: Performance Evaluation', controls: [
    { id: 'ISO-9.1', section: 'Cl. 9.1', label: 'Monitoring and measurement', status: 'pass', owner: 'AI Governance Council' },
    { id: 'ISO-9.2', section: 'Cl. 9.2', label: 'Internal audit conducted', status: 'not-started', owner: 'Internal Audit' },
  ]},
];

export const governConformanceApi = {
  list: async (): Promise<ConformanceRecord[]> => (await client.get("/api/v1/govern/conformance/records")).data,
  create: async (name: string, categories: ConformanceCategory[]): Promise<ConformanceRecord> =>
    (await client.post("/api/v1/govern/conformance/records", { name, categories })).data,
  update: async (id: string, categories: ConformanceCategory[]): Promise<ConformanceRecord> =>
    (await client.put(`/api/v1/govern/conformance/records/${id}`, { categories })).data,
};

// Govern Cost — real AWS spend from Cost Explorer (govern_cost slice).
export interface AwsCostByService { service: string; amount: number; }
export interface AwsCostByMonth { month: string; amount: number; }
export interface AwsCostSummary {
  total: number;
  currency: string;
  period_start: string;
  period_end: string;
  by_service: AwsCostByService[];
  by_month: AwsCostByMonth[];
  live: boolean;
  source: string;
  note?: string | null;
}

/**
 * One row of metered per-use-case LLM spend from GET /govern/cost/by-use-case.
 *
 * TWO DIFFERENT NAMESPACES live on this row and they are NOT interchangeable. The
 * backend (`govern_cost_service.ScopedUseCaseSpend`) emits both for exactly this reason:
 *
 *  - `use_case_id` / `foundry_slug` — the FOUNDRY SLUG the money was recorded under (the
 *    LiteLLM virtual-key `metadata["use_case"]`). It is the billing token. It is NOT a
 *    registered use case id and NOT an agent id, so it must never be joined against
 *    `UseCase.use_case_id` nor passed to the Agent Registry's `?agent=` param.
 *  - `scope_use_case_id` — the REGISTERED use case anchor (`uc-<10hex>`). Present only
 *    when the backend MEASURED that exactly one registered use case claims the slug.
 *    This is the only field that may be joined against `UseCase.use_case_id`.
 *
 * These four scope fields were missing from this interface, so every consumer joined on
 * `use_case_id` instead — a join between two disjoint namespaces that can never match
 * (see the fix in finops/Chargeback.tsx). They are typed optional because a row from a
 * backend that predates the scope resolver carries none of them; absent and null both
 * mean "no anchor", and `scope_source` / `scope_note` say which.
 */
export interface AwsUseCaseSpend {
  use_case_id: string;
  total_cost_usd: number;
  input_tokens: number;
  output_tokens: number;
  request_count: number;
  top_model?: string | null;
  /** The Foundry slug this spend was billed under; same value as `use_case_id`, named honestly. */
  foundry_slug?: string;
  /** Registered use case anchor (`uc-<10hex>`). Null/absent = the server could not resolve one. */
  scope_use_case_id?: string | null;
  /** `prioritization-table` | `unavailable` | `no-slug` | `malformed-slug`. */
  scope_source?: string;
  /** Mandatory server-side whenever `scope_use_case_id` is null: names the concrete reason. */
  scope_note?: string | null;
  /**
   * The WINDOW dimension, which is independent of the four scope fields above. A row can
   * be perfectly attributed and have an unreadable date, or have a clean date and be
   * unattributable, so never derive one from the other.
   *
   * `in-window` | `out-of-window` | `undetermined-no-date` |
   * `undetermined-unreadable-date` | `undetermined-coarser-than-a-day` |
   * `undetermined-not-the-reported-grain`.
   *
   * Every row in `by_use_case` is `in-window`; the four `undetermined-*` values appear
   * only on rows in `window_undetermined`.
   */
  window_source?: string;
  /**
   * Mandatory server-side whenever `window_source` is undetermined. Quotes the stored
   * `date` on the three date reasons and the stored `period` on the grain one, and names
   * which attribute it quoted — the fix is at a different field for each.
   */
  window_note?: string | null;
}
/** One stored caller rule: a regex over the caller identity, mapped to a use case. */
export interface AwsCallerRuleRow {
  rule_id: string;
  /** Matched against the FULL caller identity, so it can key on the role, the STS session
   *  name, or both — one role commonly serves several workloads. */
  pattern: string;
  use_case_id: string;
  label: string;
  /** Higher wins when two rules match. Equal specificity naming DIFFERENT use cases is a
   *  conflict and is refused, never resolved by list order. Convention-derived rules sit
   *  at 0, so any stored rule beats them. */
  specificity: number;
  /** Who stored it. Never a placeholder — the backend refuses an unattributable rule. */
  set_by: string;
  /** This rule may claim an OVERHEAD kind that is normally not claimable (eval-job,
   *  platform-tooling, service-role). It can NEVER claim a person or an unidentified
   *  principal — that is refused regardless of the flag. A rule carrying this is
   *  materially different from an ordinary mapping and should be shown as such. */
  claims_overhead?: boolean;
  /** This rule DECLARES what a matching caller is, overriding inference. Needed for the
   *  cases inference cannot reach — an Isengard-style admin session (a person) and a
   *  hand-rolled IRSA role (a Kubernetes workload) both look like nothing. The resulting
   *  `kind_basis` is `operator-declared`, which must never be shown as measured. */
  declared_kind?: string | null;
}

/**
 * The stored rule set, from GET /govern/cost/caller-rules.
 *
 * `live` MEANS THE READ SUCCEEDED, never "rows came out". An unprovisioned table is a
 * SUCCESSFUL read of an empty rule set (`live: true`, `provisioned: false`) because the
 * feature was never deployed; a denied read is `live: false`. Rendering those the same way
 * would publish "you have no rules" over an estate we could not read.
 */
export interface AwsCallerRulesResponse {
  rules: AwsCallerRuleRow[];
  /** False when the rule table does not exist yet (Terraform has not applied). NOT an
   *  error — it means no rules can exist. */
  provisioned: boolean;
  /** Write-time cap. Every pattern is evaluated against every caller, so the rule count
   *  multiplies request cost. */
  max_rules: number;
  live: boolean;
  source: string;
  note?: string | null;
}

/**
 * The outcome of storing or deleting one rule.
 *
 * READ `written`, NOT THE STATUS CODE. A refusal is a 200 that changed nothing — an
 * invalid pattern, a missing author, an unreadable existing set, or the rule cap — and
 * `message` carries the reason.
 */
export interface AwsCallerRuleWriteResponse {
  written: boolean;
  rule_id: string;
  message: string;
  live: boolean;
  source: string;
}

/**
 * One caller's apportioned Bedrock spend, from GET /govern/cost/attribution.
 *
 * `tier` is `'derived'` on every row and the surface MUST show it. This is an
 * apportionment of a measured Cost Explorer total by measured token share within each
 * model-and-region scope -- it is not a meter reading of one caller's bill, and rendering
 * it as though it were is the failure this whole endpoint is built to avoid.
 *
 * `cost_usd` is `null` when apportionment did NOT RUN and `0` when it ran and the honest
 * answer was zero. Collapsing those publishes "this caller is free".
 */
export interface AwsCallerSpendRow {
  /** Account id already stripped server-side; `Role/session`, never a full ARN. */
  identity: string;
  invocations: number;
  tokens_total: number;
  /** Keyed `"<Model> (<region>)"`. The region is part of the key because the same model
   *  in two regions is two separately priced line items. */
  tokens_by_model: Record<string, number>;
  /** null = not apportioned. 0 = apportioned, and the answer is zero. */
  cost_usd: number | null;
  use_case_id?: string | null;
  /** `rule-matched` | `no-rule-matched` | `rule-invalid-use-case` | `rule-conflict` |
   *  `rules-unreadable` | `kind-not-claimable`.
   *
   *  `rules-unreadable` is UNKNOWN, which is not the same as unattributed.
   *
   *  `kind-not-claimable` means a rule DID match and was refused because of WHAT the
   *  caller is -- a person, platform overhead, or an unidentified principal. Distinct from
   *  `no-rule-matched` on purpose: "nobody wrote a rule" and "a rule was written and
   *  declined" send an operator to different places. */
  map_source: string;
  map_detail?: string;
  tier: string;
  /**
   * WHAT KIND of principal this is: `human` | `agent-runtime` | `eval-job` |
   * `platform-tooling` | `workload` | `service-role` | `unknown`.
   *
   * INFERRED from the identity string, unlike every other figure on this row, which is
   * measured. An unrecognised principal is `unknown`, NEVER `workload` — defaulting the
   * fall-through would inflate the one bucket a customer acts on with our own ignorance.
   */
  principal_kind: string;
  /**
   * What the kind verdict rests on, and it must be rendered wherever the kind is:
   *   `arn-structure`     AWS's ARN grammar says so. A rename cannot change it.
   *   `naming-convention` a name we or AWS chose says so. A rename breaks it silently.
   *   `unclassified`      nothing said so. Reported rather than guessed.
   */
  kind_basis: string;
  /** Why this kind was assigned, in one clause. */
  kind_detail?: string;
}

/**
 * Kubernetes/EKS spend for one namespace + service account. Rows of
 * `kubernetes_by_workload`.
 *
 * `determined` is the machine-readable signal, not the label: false means the namespace
 * could not be recovered from the identity, and `note` says why. Do not detect that by
 * comparing `workload` against a string.
 */
export interface AwsKubernetesWorkloadRow {
  /** `<namespace>/<service-account>`, or the undetermined bucket's label. */
  workload: string;
  cluster: string | null;
  namespace: string | null;
  service_account: string | null;
  /** False when the namespace could not be recovered. Key off this. */
  determined: boolean;
  callers: number;
  invocations: number;
  tokens: number;
  /** Null until this row's members have been apportioned — a workload nobody has costed
   *  and one that cost nothing are different facts. */
  cost_usd: number | null;
  /** How many members were classified structurally vs by naming convention. */
  basis_mix: Record<string, number>;
  /** Why this row could not be keyed. Null on a determined row. */
  note: string | null;
}

/**
 * Apportioned spend for one KIND of principal. Rows of `by_kind`.
 *
 * `claimable` is whether a use-case rule may legitimately claim this kind. A human
 * developer, an evaluation job, AVA's own platform tooling and a Bedrock console role are
 * all real cost that no business use case should be charged for — measured 2026-11-18,
 * those four were **99.9%** of this account's apportioned Bedrock spend.
 */
export interface AwsCallerKindRow {
  kind: string;
  label: string;
  claimable: boolean;
  /** The one-sentence justification, written next to the kind's definition server-side. */
  why: string;
  callers: number;
  invocations: number;
  tokens: number;
  cost_usd: number;
  /** How many members were classified structurally vs by naming convention, e.g.
   *  `{ "arn-structure": 1 }`. A bucket built from ARN grammar and one built from our own
   *  naming do not deserve equal confidence, and the label alone cannot tell them apart. */
  basis_mix: Record<string, number>;
}

/**
 * Per-caller Bedrock attribution. TIER 3 (DERIVED) -- read the tier ladder before using
 * any figure on this response in a sentence about dollars.
 *
 *   T1 EXACT    Cost Explorer by application-inference-profile ARN, or a cost-allocation
 *               tag on a taggable caller. Real dollars per use case.
 *   T2 METERED  The LLM gateway spend store (`/govern/cost/by-use-case`). Real dollars,
 *               but only for traffic that goes through the gateway.
 *   T3 DERIVED  This response. Measured identity + token counts from the Bedrock
 *               invocation log, apportioning the measured Cost Explorer total.
 *
 * T3 exists because T1 and T2 BOTH return nothing on an unmodified estate: an
 * `InvokeModel` call is not a taggable resource, so no cost-allocation tag can ever reach
 * it, and a customer who has not deployed the gateway has no metered rows. The invocation
 * log is the only signal that is present by default and covers 100% of calls.
 *
 * THE ACCOUNTING IDENTITY IS PART OF THE CONTRACT:
 *     apportioned_usd + unapportionable_usd === measured_usd
 * `reconciles` is the server's own check of it. If it is false the response must NOT be
 * rendered as attribution -- money went missing between the measurement and the split.
 */
export interface AwsCallerAttributionResponse {
  rows: AwsCallerSpendRow[];
  window_days: number;
  period_start?: string | null;
  period_end?: string | null;
  /** The Cost Explorer total for the window. The denominator for everything else. */
  measured_usd: number;
  /** The part that reached a caller. */
  apportioned_usd: number;
  /** Measured spend no invocation record matched. Still in `measured_usd` -- NAMED rather
   *  than dropped, because dropping untagged groups once made $27,613 render as $0.00. */
  unapportionable_usd: number;
  reconciles: boolean;
  reconcile_statement: string;
  /** These three partition `rows` and are COUNTED, never ORed. `unknown` means the mapping
   *  could not be read; it is NOT the same claim as "nobody claims this caller". */
  attributed_count: number;
  unmapped_count: number;
  unknown_count: number;
  /**
   * Apportioned spend grouped by KIND of principal, heaviest first.
   *
   * THE PRIMARY BREAKDOWN, because the use-case one is near-empty on a real estate: of
   * $2,273.82 apportioned on 2026-11-18, **$1.65 (0.1%)** sat in a kind a use-case rule
   * may claim. The rest was one human developer (97.1%), evaluation jobs, AVA's own
   * platform tooling and the Bedrock console.
   *
   * AN ACCOUNTING IDENTITY over `rows`: every caller lands in exactly one kind, so the sum
   * over `by_kind` equals the sum over `rows`. Verified on live data in both directions.
   */
  by_kind: AwsCallerKindRow[];
  /**
   * Kubernetes/EKS spend by namespace and service account.
   *
   * A SUB-ROLLUP of the `kubernetes` row in `by_kind`, NOT a peer of it: this re-splits
   * that single row, so the two reconcile on it and must never be summed together —
   * adding them double-counts every EKS dollar.
   *
   * EXPECT A LARGE `(namespace undetermined)` LINE and do not read it as a bug. Only a
   * SHORT eksctl IRSA role carries a recoverable namespace: Pod Identity sessions carry
   * none, CloudFormation truncates it out of long role names, and measured against a real
   * cluster Pod Identity also truncates the cluster and pod names to 10 characters, so
   * `ava-attr-validate` arrives as `ava-attr-v` and cannot be named either. Use
   * `determined` rather than string-matching the bucket label.
   *
   * `cost_usd` is null, not 0, until a row's members have been apportioned.
   */
  kubernetes_by_workload: AwsKubernetesWorkloadRow[];
  /** The identity read hit its per-region record ceiling, so counts are a FLOOR. */
  total_is_floor: boolean;
  /** Regions Cost Explorer reports Bedrock spend in (measured, not parsed from the
   *  `USW2-` usage-type prefix). */
  regions_with_spend: string[];
  /** Regions whose invocation log answered. */
  regions_read: string[];
  /** Regions with spend whose invocation log could NOT be read. Their money is
   *  unattributable and this is why -- a partial answer must say which part. */
  regions_unread: string[];
  /** The one imprecision that cannot be removed: input and output tokens are priced
   *  differently and this splits on their sum. Expected to travel with the figures. */
  token_basis_note: string;
  tier: string;
  live: boolean;
  source: string;
  note?: string | null;
}

export interface AwsUseCaseSpendResponse {
  /**
   * Rows the server MEASURED to fall inside the window. Rows whose window membership
   * could not be determined are in `window_undetermined`, never here — so summing this
   * list can neither silently include nor silently drop them.
   */
  by_use_case: AwsUseCaseSpend[];
  /**
   * Sum over `by_use_case` only. A FLOOR, not the whole, whenever `total_is_floor` is
   * true — see `window_undetermined_cost_usd` for the size of the gap.
   */
  total_cost_usd: number;
  window_days: number;
  live: boolean;
  source: string;
  note?: string | null;

  /* ── the attribution split (three buckets that re-add to total_cost_usd) ──
   * These were emitted by the backend from the start and were simply unmodelled here, so
   * Chargeback.tsx recomputed them row by row. They are counts of SLUG GROUPS. */
  attributed_count?: number;
  unattributed_count?: number;
  attribution_unknown_count?: number;
  attributed_cost_usd?: number;
  unattributed_cost_usd?: number;
  attribution_unknown_cost_usd?: number;
  /** True when the slug -> `uc-` mapping was read. False = attribution is UNKNOWN, not absent. */
  scope_live?: boolean;
  scope_source?: string;
  scope_note?: string | null;

  /* ── the window split: a FOURTH bucket, alongside in / out — not inside either ── */
  /**
   * Rows whose spend date could not be placed inside OR outside the window: no `date`
   * attribute, a `date` nothing can parse, or a weekly/monthly period bucket that
   * straddles a day-grain cutoff. Their dollars are NOT in `total_cost_usd`.
   *
   * Three backend defects used to make this list unnecessary by being wrong in silence:
   * an undated row sorted below every cutoff and was dropped from every window, a
   * `date="not-a-date"` row sorted above every cutoff and was counted in every window,
   * and `round(cost, 2) <= 0` deleted measured zeros outright.
   */
  window_undetermined?: AwsUseCaseSpend[];

  /* THESE EIGHT ARE NULLABLE AND THE NULL IS THE POINT. They are row CENSUS figures, and a
   * census of zero is not the same fact as never having counted. On the `not-configured`
   * and `unavailable-fallback` arms the backend never scanned the table, so it sends
   * `null` rather than `0` — publishing `window_undetermined_row_count: 0` there would
   * assert "the store holds no undetermined rows" about a store nobody read.
   *
   * THE CENSUS IDENTITY, which the backend checks and publishes:
   *   rows_in_window + rows_out_of_window + window_undetermined_row_count + non_spend_rows
   *     === rows_scanned
   * `rows_scanned` means "rows the scan actually saw" and keeps that meaning — it is the
   * only figure that proves the census is complete, so a non-spend row still counts toward
   * it. Any "of N scanned SPEND rows" sentence therefore wants
   * `rows_scanned - non_spend_rows`, not `rows_scanned`.
   *
   * A measured `0` still survives and still means zero. So test `=== null`, never
   * truthiness: `0` is falsy and would render as unmeasured. Note also that `null <= 2`
   * and `null < 1` are both TRUE in JS, so a bare numeric comparison silently treats
   * "never counted" as a small number. And `0 || 'unknown'` wrongly hides a real zero
   * where `0 ?? 'unknown'` keeps it. */
  /** Spend-store ROWS (not slug groups) that are window-undetermined. */
  window_undetermined_row_count?: number | null;
  /** Dollars excluded from `total_cost_usd` — the gap between the reported floor and the store. */
  window_undetermined_cost_usd?: number | null;
  /** Requests excluded with them: a sub-cent row's request count is not zero. */
  window_undetermined_request_count?: number | null;
  /** Every row read from the store — the ATTEMPTED count the floor is relative to. */
  rows_scanned?: number | null;
  rows_in_window?: number | null;
  /** Measured to be OLDER than the cutoff. A measured exclusion, unlike the undetermined count. */
  rows_out_of_window?: number | null;
  /**
   * Rows the scan saw that are NOT spend records, so they are outside the spend census
   * rather than counted as undetermined spend.
   *
   * The spend table is not a pure spend table: both backend write paths keep a sync cursor
   * in it as an ordinary item (`SYNC_STATE#spend_aggregator`/`LAST_RUN` and
   * `META#SPEND_AGGREGATOR`/`LAST_SYNC`), with no date, period, use case or dollars.
   * Counting those as undetermined spend made `total_is_floor` TRUE on every healthy
   * populated store — a false lower-bound caveat on a figure customers read. They are NOT
   * a gap in the total: there is no spend in them to be missing.
   *
   * Published rather than silently skipped, so a sudden jump is visible. 1 or 2 is the
   * normal steady state.
   */
  non_spend_rows?: number | null;
  /**
   * `pk` namespace -> non-spend rows carrying it. The diagnostic beside `non_spend_rows`,
   * for the same reason `grains_observed` sits beside the grain filter: a count says a jump
   * happened, this says which kind of row caused it. Capped in size, with the remainder
   * under `(other namespaces)`.
   */
  non_spend_key_namespaces?: Record<string, number> | null;

  /**
   * True when at least one row was excluded as window-undetermined, so `total_cost_usd`
   * is a LOWER BOUND. A plain boolean, not nullable, because it is a caveat rather than a
   * measurement. Do not present the total as complete while this is true.
   *
   * On the `undetermined-not-the-reported-grain` reason, do NOT present
   * `total_cost_usd + window_undetermined_cost_usd` as "the real number": a coarser
   * roll-up double-counts the reported-grain rows beneath it. The floor claim is about
   * which stored ROWS the total covers, not about a sum waiting to be completed.
   */
  total_is_floor?: boolean;

  /* ── the grain dimension ──
   * `SpendAggregator._get_period_key` writes the SAME dollars under an hourly, daily,
   * weekly and monthly key at four different `pk`s, and `aggregate()` defaults to all
   * four. A reader that summed whatever it found could overstate spend by up to 4x, so
   * the backend selects ONE grain and declares it here instead of leaving it implicit. */
  /**
   * The single aggregation grain `total_cost_usd` and `by_use_case` are reported at
   * (`daily`). NOT nullable and present on every arm, including the ones that scanned
   * nothing: it is a declaration about the reader, not a measurement of the store.
   */
  reported_grain?: string;
  /**
   * Stored `period` value -> rows carrying it, over every scanned row. MORE THAN ONE KEY
   * MEANS A MIXED-GRAIN STORE — someone changed the writer. `null` when no scan was
   * attempted (same rule as the six census fields above: `null` is "not counted", `{}` is
   * "counted, and the store was empty"), so test `=== null` rather than truthiness.
   */
  grains_observed?: Record<string, number> | null;
}
export interface AwsBudget { name: string; limit: number; actual: number; forecast: number; time_unit: string; pct_used: number; }
export interface AwsBudgetsResponse { budgets: AwsBudget[]; total_limit: number; total_actual: number; live: boolean; source: string; note?: string | null; }
export interface AwsTagKeyOption { key: string; active: boolean; }
export interface AwsTagKeysResponse { keys: AwsTagKeyOption[]; discovered: boolean; source: string; note?: string | null; }
export interface AwsCostByTagValue { value: string; amount: number; }
export interface AwsCostTagBreakdown {
  tag_key: string; by_value: AwsCostByTagValue[]; tagged_total: number; untagged_total: number;
  period_start: string; period_end: string; live: boolean; source: string; note?: string | null;
}
export interface AwsCostByModel { model: string; amount: number; }
export interface AwsCostModelBreakdown {
  by_model: AwsCostByModel[]; total: number; period_start: string; period_end: string; live: boolean; source: string; note?: string | null;
}
export interface AwsCostByDay { date: string; amount: number; }
export interface AwsCostTrend {
  days: AwsCostByDay[]; total: number; avg_per_day: number; live: boolean; source: string; note?: string | null;
}
export interface AwsCostForecast {
  forecast_total: number; months: AwsCostByMonth[]; horizon_start: string; horizon_end: string; live: boolean; source: string; note?: string | null;
}
export interface AwsCostAnomaly { start: string; end: string; service?: string | null; impact: number; score: number; }
export interface AwsCostAnomalies { anomalies: AwsCostAnomaly[]; count: number; live: boolean; source: string; note?: string | null; }
export interface AwsProviderConnector { provider: string; label: string; connected: boolean; source: string; detail: string; }
export interface AwsProviderConnectorsResponse { connectors: AwsProviderConnector[]; connected_count: number; total_count: number; live: boolean; source: string; note?: string | null; }

// Enhanced Cost Explorer dimensions
/**
 * Cost Explorer spend by region. Carries NO `regions` provenance block on purpose:
 * CE is a pinned single-endpoint service, so this already covers every region the
 * account spent in — governed or not. `ungoverned_total` is the point of the split:
 * non-zero means real AI spend that none of the Govern dashboards are watching.
 */
export interface AwsCostByRegion { region: string; amount: number; governed: boolean; }
export interface AwsCostRegionBreakdown { by_region: AwsCostByRegion[]; total: number; governed_total: number; ungoverned_total: number; governed_regions: string[]; period_start: string; period_end: string; live: boolean; source: string; note?: string | null; }
export interface AwsCostByOperation { operation: string; amount: number; }
export interface AwsCostOperationBreakdown { by_operation: AwsCostByOperation[]; total: number; period_start: string; period_end: string; live: boolean; source: string; note?: string | null; }
/**
 * `amount` is a measured Cost Explorer dollar figure. `tokens` is ALWAYS null: it
 * previously held a count back-derived as `dollars / list_rate * 1000`, which was
 * removed because token counts are measured directly from CloudWatch and the
 * derivation was both broken (its key matcher never matched any real model, so
 * every row used one Sonnet rate) and circular (dividing dollars by it to get a
 * $/1K just returns the rate). Read token counts from the runtime metrics instead.
 */
export interface AwsTokenCost { token_type: string; model: string; tokens: number | null; amount: number; }
/**
 * Bedrock bills FOUR token dimensions, not two. `input_total` is the whole input side
 * and INCLUDES both cache dimensions, so the three sub-totals are additive detail:
 *   fresh_input_total + cache_read_total + cache_write_total === input_total
 * `cache_write_total` matters most: cache writes are billed ABOVE the standard input
 * rate, so this is the cache dimension that can make a workload more expensive.
 *
 * Dollars here are measured Cost Explorer amounts; `tokens` on each row is ESTIMATED
 * from spend using list pricing. Do not divide these dollars by CloudWatch token
 * counts - CE attributes by billing date and CloudWatch by usage date, so for
 * Marketplace-billed models the two do not describe the same period.
 */
export interface AwsTokenCostBreakdown { by_token_type: AwsTokenCost[]; input_total: number; output_total: number; fresh_input_total: number; cache_read_total: number; cache_write_total: number; period_start: string; period_end: string; live: boolean; source: string; note?: string | null; }
/**
 * `cost_per_invocation` is nullable, and null is NOT zero: the backend withholds it
 * whenever `bedrock_cost` was allocated pro-rata instead of attributed by the `agent`
 * cost-allocation tag, because under pro-rata the quotient is the fleet blended rate and
 * is identical for every agent. Render null as "not attributable" (FinOps.tsx uses an em
 * dash); `?? 0` would publish a confident $0.00 unit cost.
 */
export interface AwsAgentCostAttribution { agent_id: string; agent_name?: string | null; bedrock_cost: number; compute_cost: number; total_cost: number; invocations: number; cost_per_invocation: number | null; inference_profile?: string | null; cost_allocation_tag?: string | null; }
/**
 * `bedrock_total_measured` / `bedrock_untagged` WERE MISSING FROM THIS INTERFACE, and
 * their absence made an unbacked claim the only thing the UI could render.
 *
 * `total_bedrock` is a sum over `by_agent`, so on an estate where nothing carries the
 * `agent` cost-allocation tag it is 0.00 while real spend exists. The backend added these
 * two fields on 2026-11-17 for exactly that reason -- see
 * `backend/src/models/govern_cost.py:425-451`, which records that this surface rendered
 * "$0" over **$26,870.92 of measured six-month Bedrock spend**:
 *
 *   bedrock_total_measured  all Bedrock spend Cost Explorer returned, tagged or not.
 *   bedrock_untagged        the part of it carrying no `agent` tag. The gap between the
 *                           two is what IS attributable.
 *
 * They were not declared here, so `FinOps.tsx` could not read them and instead rendered
 * the sentence "$X measured, none of it attributable to an agent" derived from
 * `total_bedrock` alone -- an attributability claim with no measured field behind it,
 * which goes silently false the moment any spend becomes attributable.
 *
 * NOT every path populates them: `_fetch_agentcore_costs` (the `/agentcore-costs` route
 * this file's `agentcoreCosts` calls) omits both, so they arrive as the model's 0.0
 * defaults. **Test `bedrock_total_measured > 0` before quoting the split** -- a 0 here
 * means "this read did not report the tagged/untagged breakdown", not "no spend".
 */
export interface AwsAgentCostResponse { by_agent: AwsAgentCostAttribution[]; total_bedrock: number; total_compute: number; total: number; /** NULL means this code path does not measure it - NOT zero spend. See the note above. */
  bedrock_total_measured: number | null; bedrock_untagged: number | null; period_start: string; period_end: string; live: boolean; source: string; note?: string | null; }
export interface AwsAgentForecastPoint { month: string; predicted_invocations: number; predicted_cost: number; confidence_low: number; confidence_high: number; }
export interface AwsAgentForecast { agent_id: string; agent_name?: string | null; historical_invocations: number; historical_cost: number; avg_cost_per_invocation: number; trend: 'growing' | 'declining' | 'stable'; trend_pct: number; forecast: AwsAgentForecastPoint[]; forecast_total_invocations: number; forecast_total_cost: number; }
export interface AwsAgentForecastResponse { by_agent: AwsAgentForecast[]; total_historical_cost: number; total_forecast_cost: number; forecast_months: number; lookback_days: number; period_start: string; period_end: string; live: boolean; source: string; note?: string | null; }
export interface AwsSavingsPlanCoverage { coverage_pct: number; on_demand_cost: number; sp_covered_cost: number; total_cost: number; }
export interface AwsRICoverage { utilization_pct: number; used_hours: number; total_hours: number; }
export interface AwsCommitmentCoverage { savings_plans?: AwsSavingsPlanCoverage | null; reserved_instances?: AwsRICoverage | null; period_start: string; period_end: string; live: boolean; source: string; note?: string | null; }

// Usage breakdown and quotas
export interface AwsUsageDetail { usage_type: string; region: string; cost: number; usage_quantity: number; unit?: string | null; }
export interface AwsUsageBreakdown { by_usage: AwsUsageDetail[]; total_cost: number; period_start: string; period_end: string; live: boolean; source: string; note?: string | null; }
export interface AwsServiceQuota { quota_code: string; quota_name: string; value: number; unit?: string | null; adjustable: boolean; global_quota: boolean; usage_metric_namespace?: string | null; usage_metric_name?: string | null; }
export interface AwsServiceQuotasResponse { service_code: string; service_name: string; quotas: AwsServiceQuota[]; total_quotas: number; adjustable_quotas: number; live: boolean; source: string; note?: string | null; }
export interface AwsAnomalyMonitor { monitor_arn: string; monitor_name: string; monitor_type: string; monitor_dimension?: string | null; creation_date?: string | null; }
export interface AwsAnomalyMonitorsResponse { monitors: AwsAnomalyMonitor[]; total: number; live: boolean; source: string; note?: string | null; }
export interface AwsBedrockUsageMetric { model_id: string; invocations: number; input_tokens: number; output_tokens: number; latency_avg_ms: number; throttles: number; errors: number; }
export interface AwsBedrockUsageResponse { by_model: AwsBedrockUsageMetric[]; total_invocations: number; total_input_tokens: number; total_output_tokens: number; window_days: number; live: boolean; source: string; note?: string | null; }

// Cost Comparison Drivers
/** How a line item changed. `new` and `stopped` are what explain a change: one of each,
 *  similar in size, usually means a workload moved rather than spend growing. */
export type CostChangeKind = 'new' | 'stopped' | 'increase' | 'decrease';

export interface AwsCostComparisonDriver {
  driver_type: string;
  driver_value: string;
  base_cost: number;
  comparison_cost: number;
  absolute_difference: number;
  percentage_difference: number;
  /** Share of GROSS movement WITHIN this driver_type, 0-100. Not a share of the net
   *  change - that denominator produced values up to 1817% when increases and decreases
   *  offset each other. */
  contribution_pct: number;
  change_kind: CostChangeKind;
}
export interface AwsCostComparisonResponse {
  drivers: AwsCostComparisonDriver[];
  base_period_start: string;
  base_period_end: string;
  comparison_period_start: string;
  comparison_period_end: string;
  base_total: number;
  comparison_total: number;
  total_difference: number;
  total_difference_pct: number;
  /** Gross movement, which the net figure hides: this account moved +$1,679 up and
   *  -$1,547 down for a net change of +$37. "Flat" and "a lot moved and cancelled" are
   *  very different findings. */
  gross_increase: number;
  gross_decrease: number;
  /** Service-level counts over the FULL set, including rows the 50-row driver list
   *  truncates - so they will not always equal what you can count on screen. */
  increase_count: number;
  decrease_count: number;
  new_count: number;
  stopped_count: number;
  live: boolean;
  source: string;
  note?: string | null;
}

// Rightsizing Recommendations
export interface AwsRightsizingTarget { instance_type: string; platform?: string | null; region?: string | null; estimated_monthly_cost: number; estimated_monthly_savings: number; estimated_savings_pct: number; }
export interface AwsRightsizingRecommendation { account_id: string; instance_id: string; instance_name?: string | null; instance_type: string; recommendation_type: string; finding_reason?: string | null; current_monthly_cost: number; target?: AwsRightsizingTarget | null; savings_currency: string; }
export interface AwsRightsizingResponse { recommendations: AwsRightsizingRecommendation[]; total_recommendations: number; total_estimated_savings: number; lookback_period: string; live: boolean; source: string; note?: string | null; }

// Dashboard Summary (fast load)
export interface AwsFinOpsDashboardSummary {
  total_mtd: number;
  total_last_month: number;
  mtd_change_pct: number;
  ai_mtd: number;
  ai_last_month: number;
  budget_count: number;
  budgets_over_80_pct: number;
  budgets_over_100_pct: number;
  anomaly_count_30d: number;
  agent_count: number;
  agent_total_cost_30d: number;
  live: boolean;
  source: string;
  cached_at?: string | null;
  note?: string | null;
}

// Savings Plans Purchase Recommendations
export interface AwsSavingsPlansPurchaseRecommendation {
  savings_plans_type: string;
  term_in_years: string;
  payment_option: string;
  hourly_commitment: number;
  estimated_monthly_savings: number;
  estimated_savings_percentage: number;
  upfront_cost: number;
  on_demand_cost_equivalent: number;
  current_on_demand_spend: number;
}
export interface AwsSavingsPlansPurchaseResponse {
  recommendations: AwsSavingsPlansPurchaseRecommendation[];
  total_estimated_monthly_savings: number;
  lookback_period: string;
  live: boolean;
  source: string;
  note?: string | null;
}

// Savings Plans Utilization
export interface AwsSavingsPlansUtilizationByTime {
  time_period: string;
  utilization_pct: number;
  used_commitment: number;
  unused_commitment: number;
  savings: number;
  total_commitment: number;
}
export interface AwsSavingsPlansUtilizationResponse {
  by_time: AwsSavingsPlansUtilizationByTime[];
  overall_utilization_pct: number;
  total_used: number;
  total_unused: number;
  total_savings: number;
  period_start: string;
  period_end: string;
  live: boolean;
  source: string;
  note?: string | null;
}

// RI Purchase Recommendations
export interface AwsRIPurchaseRecommendation {
  instance_type: string;
  region: string;
  platform: string;
  scope: string;
  recommended_quantity: number;
  term_in_years: string;
  payment_option: string;
  upfront_cost: number;
  recurring_monthly_cost: number;
  estimated_monthly_savings: number;
  estimated_savings_percentage: number;
  current_monthly_on_demand: number;
  average_utilization: number;
}
export interface AwsRIPurchaseResponse {
  recommendations: AwsRIPurchaseRecommendation[];
  total_estimated_monthly_savings: number;
  service: string;
  lookback_period: string;
  live: boolean;
  source: string;
  note?: string | null;
}

// Cost Categories
export interface AwsCostCategory {
  name: string;
  cost_category_arn?: string | null;
  effective_start?: string | null;
  effective_end?: string | null;
  rules_count: number;
  values: string[];
  default_value?: string | null;
}
export interface AwsCostCategoriesResponse {
  categories: AwsCostCategory[];
  total: number;
  live: boolean;
  source: string;
  note?: string | null;
}

// ─── Govern Models — live Bedrock catalog + CloudWatch runtime metrics ───
/** `available_regions`: governed regions whose catalog lists this model. A model is not
 *  callable in a region absent from this list, so a one-element list is a real constraint. */
/**
 * `lifecycle` is NULLABLE on purpose: null means AWS published no modelLifecycle block
 * for this model, which is UNKNOWN and not a synonym for ACTIVE. The backend used to
 * default it to "ACTIVE" and three frontend sites then coerced it the same way with
 * `|| 'ACTIVE'` / `?? 'ACTIVE'`, so an unknown lifecycle rendered as a green Active
 * badge. Fixed 2026-10-31; the nullable type is what stops it coming back.
 */
export interface AwsFoundationModel { model_id: string; name: string; provider: string; input_modalities: string[]; output_modalities: string[]; streaming: boolean; inference_types: string[]; lifecycle: string | null; available_regions: string[]; }
/**
 * `lifecycle_unreported`: catalog models on which AWS omitted the `modelLifecycle` block.
 * On the wire since the catalog parse started keeping it (measured 2026-11-16: `0` of 126
 * in us-east-1) and declared here because WITHOUT it `total - active` is the only available
 * legacy figure, and that quantity is `legacy + unreported` — so publishing it as "legacy"
 * folds the models AWS said nothing about into the models AWS marked LEGACY. The service
 * buckets every model into exactly one of active / legacy / unreported and deliberately
 * refuses that fold ("silence is not health"); a client-side subtraction of `active` alone
 * undoes the refusal. Optional, so an older backend reads as `null` = not published rather
 * than as a measured zero.
 */
export interface AwsFoundationModelCatalog { models: AwsFoundationModel[]; total: number; providers: string[]; active: number; lifecycle_unreported?: number | null; live: boolean; source: string; note?: string | null;  regions?: AwsRegionProvenance | null;}
/** `active_regions`: where this model recorded invocations in the window. NOT the same as
 *  AwsFoundationModel.available_regions — a model can be available somewhere and never called there. */
/**
 * `cache_read_tokens` / `cache_write_tokens` are NULL when CloudWatch published no
 * datapoint for the metric in the window, i.e. prompt caching was never exercised on
 * that model. That is NOT the same as 0, which would assert a measured 0% cache hit
 * rate. Render null as "not measured" and exclude it from hit-rate denominators.
 */
// `client_errors`, `server_errors`, `error_rate_pct` and `fleet_error_rate_pct` became
// NULLABLE on 2026-11-02. They were `number` while the wire had started sending null, so
// every consumer was reading a type lie -- and one of them, ModelMonitoring.tsx, called
// `.toFixed()` on it and crashed the whole Operations tab with
// "Cannot read properties of null (reading 'toFixed')". A clean `tsc` and 2,650 passing
// tests both missed it, because the declared type said the null could not happen.
//
// WHY THEY ARE NULL: measured in us-east-1, the metric names InvocationClientErrors,
// InvocationServerErrors and InvocationThrottles are absent from the AWS/Bedrock
// namespace ENTIRELY. So a 0.00% error rate was never measured -- and 0% is the most
// flattering value an error rate can take. null means NOT MEASURED; a 0 means a series
// exists and really summed to zero. A rate over zero invocations is likewise null,
// because it is undefined rather than perfect.
/**
 * ── `avg_latency_ms` IS NOT NULLABLE AND `0.0` IS A NO-DATAPOINT SENTINEL ────────────────
 *
 * The backend sets `lat = ... if lat_inv > 0 else 0.0` (`govern_models_service.py`), so a
 * model CloudWatch returned no latency datapoint for arrives here as a hard `0.0`, not null.
 * Measured 2026-11-10: 5 of the 9 rows carry `invocations: 0, avg_latency_ms: 0.0`.
 *
 * Rendered naively that is `0ms` under a Live badge — and on a latency axis where lower is
 * better, zero scores as the BEST POSSIBLE value. Both of this module's comparison surfaces
 * really did that, one of them awarding a 100/100 latency score to models with no traffic.
 * Use the shared `measuredLatencyMs` guard; never read this field raw.
 *
 * The backend made `error_rate_pct` nullable for exactly this reason and left latency
 * behind, so the type cannot express the difference and the guard has to.
 *
 * `error_reads_attempted` / `error_reads_measured` ADDED 2026-11-10. They were on the wire
 * at both levels and absent from these types, so the only way a consumer could state the
 * error-rate coverage ("0 of 20 reads answered") was to quote the prose `note` — a number
 * reachable only by parsing English is not a number a surface can publish.
 */
export interface AwsModelRuntimeMetrics { model_id: string; invocations: number; avg_latency_ms: number; client_errors: number | null; server_errors: number | null; input_tokens: number; output_tokens: number; cache_read_tokens: number | null; cache_write_tokens: number | null; error_rate_pct: number | null; error_reads_attempted?: number | null; error_reads_measured?: number | null; active_regions: string[]; }
export interface AwsModelMetricsResponse { by_model: AwsModelRuntimeMetrics[]; total_invocations: number; avg_latency_ms: number; fleet_error_rate_pct: number | null; error_reads_attempted?: number | null; error_reads_measured?: number | null; window_days: number; live: boolean; source: string; note?: string | null;  regions?: AwsRegionProvenance | null;}

// Cross-region inference profiles + intelligent prompt routers (model routing governance)
/**
 * Two region lists, and they are NOT interchangeable:
 *   `regions`            — where the profile routes traffic TO (its routing fan-out)
 *   `available_regions`  — governed regions whose ListInferenceProfiles returned it
 * A profile that routes to five regions can still have been listed from one.
 */
export interface AwsInferenceProfile { id: string; name: string; arn?: string | null; description?: string | null; type: string; status: string; model_count: number; regions: string[]; available_regions: string[]; }
export interface AwsInferenceProfilesResponse { profiles: AwsInferenceProfile[]; total: number; system_defined: number; application_defined: number; live: boolean; source: string; note?: string | null;  regions?: AwsRegionProvenance | null;}
/** `available_regions`: governed regions whose ListPromptRouters returned this router. AWS
 *  default routers carry the same name in every region, so the backend dedupes by name. */
export interface AwsPromptRouter { name: string; arn?: string | null; description?: string | null; status: string; type: string; model_count: number; fallback_model?: string | null; available_regions: string[]; }
export interface AwsPromptRoutersResponse { routers: AwsPromptRouter[]; total: number; live: boolean; source: string; note?: string | null;  regions?: AwsRegionProvenance | null;}

// ─── Govern Model Invocations — real Bedrock invocation aggregates (/aws/bedrock/model-invocations) ───
export interface AwsModelInvocationBreakdown { model_id: string; operation?: string | null; invocations: number; input_tokens: number; output_tokens: number; total_tokens: number; }
// Note: named distinctly from AwsStopReasonCount (invocation-safety) — this one keys on `stop_reason`.
export interface AwsInvocationStopReasonCount { stop_reason: string; count: number; }
export interface AwsCallerCount {
  caller: string;
  count: number;
  /**
   * Which population this caller belongs to: `fleet-runtime` | `agentcore-build` |
   * `kb-retrieval` | `bedrock-console` | `bedrock-evaluation` | `human-iam-user` |
   * `non-fleet-lambda` | `other-assumed-role` | `unclassified`.
   *
   * Only `fleet-runtime` is a governed agent call. `unclassified` is a real value and
   * must NOT be rendered as non-fleet - it is an identity shape nobody anticipated.
   * Backend: `core/invocation_origin.py`.
   */
  origin: string;
  /**
   * Agent name the execution role spells out, for fleet-origin callers created by the
   * CDK path. A HINT, never a join key - it is read off operator-chosen role text. Null
   * whenever the role names no agent; never guessed from a hash.
   */
  agent_hint: string | null;
}

/**
 * WHO made these invocations. Backend: `InvocationOriginSplit` in
 * `services/govern_invocations_service.py`.
 *
 * BOTH DENOMINATORS, AND THEY ARE NOT INTERCHANGEABLE. `total` answers "how much model
 * traffic does this account generate"; `fleet_origin` answers "how much of it came from
 * a governed agent". Measured over 30 days in us-east-1 on 2026-10-26: 15 of 16,158, so
 * 99.9% of the obvious denominator was never an agent call. NEVER divide a per-agent or
 * shadow-AI numerator by `total` - use `fleet_origin`.
 *
 * `measured === false` makes every count here a NON-measurement, not a measured zero.
 * Guard on it explicitly: `fleet_origin === 0` with `measured === true` is a real
 * finding, and with `measured === false` it is an unanswered question.
 */
export interface AwsInvocationOriginSplit {
  total: number;
  /** A FLOOR - identified by the session name AgentCore sets, so unknown shapes are excluded. */
  fleet_origin: number;
  /** AgentCore build/warm-up. Counted as NEITHER fleet nor non-fleet traffic. */
  agentcore_build: number;
  /**
   * Classified as non-fleet by a NAMED bucket in `core/invocation_origin.py`
   * (`NON_FLEET_BUCKETS`). This is the positively-identified population, not a residual.
   */
  non_fleet: number;
  /**
   * Calls no bucket could classify. Deliberately its OWN field rather than folded into
   * `non_fleet`, which is what it used to be: `non_fleet` was computed as the residual
   * `total - fleet - build`, so it silently absorbed the unclassifiable population that
   * `invocation_origin.py` explicitly keeps OUT of `NON_FLEET_BUCKETS`. An unclassified
   * call is an unanswered question, not a non-fleet call, and merging the two asserted
   * knowledge the read did not have.
   *
   * The four buckets partition: `fleet_origin + agentcore_build + non_fleet +
   * unclassified === total`.
   */
  unclassified: number;
  /** Null when `total` is 0 - a share of nothing is undefined, not 0%. */
  fleet_share_pct: number | null;
  measured: boolean;
  /** The fleet-origin predicate, stated so a reader never has to infer what was counted. */
  predicate: string;
}
/**
 * Vendor concentration by MEASURED USAGE, nested on the invocation aggregates.
 * Backend: `ProviderUsageShare` in `services/govern_invocations_service.py:327`.
 */
export interface AwsProviderUsageShare {
  provider: string;
  namespace: string;
  label_mapped: boolean;
  invocations: number;
  /** `null` IS THE POINT: nothing was measured. Never `0.0` for an unmeasured share. */
  share_pct: number | null;
  /** `'critical' | 'high' | 'medium' | 'low'`, or `null` for NOT ASSESSED — not 'low'. */
  tier: string | null;
  model_ids: string[];
}

/**
 * Backend: `UsageConcentration` in `services/govern_invocations_service.py:339`.
 *
 * Every count is nullable and THE NULL IS THE POINT — a read that did not answer is not
 * an estate with zero invocations. Test `!== null`, never truthiness, because a measured
 * `0` is falsy and must still render as `0`.
 */
export interface AwsUsageConcentration {
  providers: AwsProviderUsageShare[];
  /** The DENOMINATOR for every share. `null` when unmeasured. */
  attributed_invocations: number | null;
  /** `null` when unmeasured. */
  total_invocations: number | null;
  /**
   * Invocations EXCLUDED from the denominator because their model id carries no vendor
   * namespace (provisioned/custom models). `null` when unmeasured.
   */
  unattributable_invocations: number | null;
  unattributable_model_ids: string[];
  top_provider: string | null;
  top_share_pct: number | null;
  /** Tier of the TOP provider. `null` means NOT ASSESSED — it is not 'low'. */
  tier: string | null;
  window_hours: number;
  /** TRUNCATION: the request hit the 168h ceiling, so these counts are a FLOOR. */
  window_is_floor: boolean;
  /** TRUNCATION: the per-model grouping hit its row cap, making the denominator a FLOOR. */
  models_truncated: boolean;
  rollup_query_measured: boolean;
  min_invocations_for_tier: number;
  /** Non-nullable prose; the backend always sends its agent-attribution caveat. */
  agent_attribution: string;
  live: boolean;
  source: string;
  note?: string | null;
}

export interface AwsInvocationAggregatesResponse {
  window_hours: number;
  total_invocations: number;
  total_input_tokens: number;
  total_output_tokens: number;
  total_tokens: number;
  per_model: AwsModelInvocationBreakdown[];
  stop_reasons: AwsInvocationStopReasonCount[];
  /** NULLABLE AND THE NULL IS THE POINT. Both counts are derived from the invocation
   *  record's OUTPUT BODY — `stopReason` for the guardrail count, the completion text
   *  for the grounding signal — and Bedrock omits both bodies when invocation logging
   *  has `textDataDeliveryEnabled` off. The Logs Insights queries then succeed and match
   *  nothing, so the pre-fix `0` was an affirmative "no guardrail fired, the model never
   *  abstained" taken from a field that was not being recorded. `null` means UNMEASURED;
   *  a measured `0` still arrives as `0` and must render as `0`. Test `!= null`, never
   *  truthiness. `content_bodies_logged === false` is the measured reason for the null. */
  guardrail_intervention_count: number | null;
  grounding_signal_count: number | null;
  content_bodies_logged?: boolean | null;
  per_caller: AwsCallerCount[];
  /** TRUNCATION: the per-caller grouping hit its cap, so `per_caller` is a floor. */
  callers_truncated: boolean;
  /**
   * Which of these invocations came from the governed fleet. Null means the origin query
   * did not answer - NOT that there is no fleet traffic. Any attribution or shadow-AI
   * figure must use `origin.fleet_origin` as its denominator, never `total_invocations`.
   */
  origin: AwsInvocationOriginSplit | null;
  /** TRUNCATION: the per-model grouping hit its cap, so `per_model` is a floor. */
  models_truncated: boolean;
  records_scanned: number;
  queries_measured: number;
  queries_attempted: number;
  /**
   * `null` when the per-model read did not answer — DISTINCT from a measured zero, and
   * the reason this is nullable rather than an always-present object of zeros.
   */
  usage_concentration?: AwsUsageConcentration | null;
  live: boolean;
  source: string;
  note?: string | null;
}

/** Stage 1 of the pipeline: what the evaluation cadence is, and what a firing costs. */
export interface AwsAutomationPlanResponse {
  /** null = the schedule read did not answer. **Never false** — that is a measured state. */
  enabled: boolean | null;
  schedule_name: string | null;
  schedule_expression: string | null;
  /** Plain English, or null when the expression could not be parsed. */
  cadence_english: string | null;
  /** The cost drivers. null = not measured, never 0. */
  models_in_scope: number | null;
  dataset_records: number | null;
  metrics: number | null;
  /** null when ANY driver is null, or when a model in scope has no published rate. */
  estimated_cost_usd_per_firing: number | null;
  /**
   * UPPER BOUND on one firing. A DIFFERENT CLAIM from the field above, and never non-null
   * at the same time: an estimate exists only when every model in scope has a published
   * rate, a bound only when one does not. Rendering it as an estimate would overstate what
   * is known, so the surface prints "at most".
   */
  max_cost_usd_per_firing: number | null;
  /** How the estimate was computed, or why it could not be. Always present. */
  cost_basis: string;
  refusals: string[];
  refusal_detail: string[];
  ready_to_confirm: boolean;
  live: boolean;
  source: string;
  note?: string | null;
}

export interface AwsAutomationApplyResponse {
  dry_run: boolean;
  enabled_before: boolean | null;
  /**
   * A READ-BACK, not a prediction: the state a fresh `GetSchedule` measured after the
   * write. null on every other path, including a successful write whose verify read
   * failed — so this never echoes what was asked for.
   */
  enabled_after: boolean | null;
  state: string;
  refusals: string[];
  refusal_detail: string[];
  reason?: string | null;
  statement: string;
  live: boolean;
  source: string;
  note?: string | null;
}

/** Stage 4 of the pipeline: the policy thresholds every verdict is judged against. */
export interface AwsGateAffectedPreview {
  would_pass: number | null;
  would_fail: number | null;
  would_change: number | null;
  /**
   * The other two buckets, and they are the reason this is four numbers rather than two.
   * Publishing only pass/fail over 136 models invites `total - would_pass` to be read as
   * the failures, which folds 110 never-evaluated models into a failure bucket the gate
   * refuses to put them in. UNMEASURED IS NOT FAIL.
   */
  would_undecidable: number | null;
  would_not_evaluated: number | null;
  models_considered: number | null;
  is_floor?: boolean | null;
  measured?: boolean | null;
  detail?: string | null;
}

export interface AwsGateThresholdsResponse {
  quality_floor: number;
  safety_ceiling: number;
  min_records: number;
  /**
   * `env` | `stored` — a deployment default versus a policy a human chose. This is the
   * field the UI needs most.
   */
  source: string;
  /**
   * False when the policy store did not answer. `source: "env"` is then still TRUE — the
   * resolver did fall back, so env genuinely is in force — but it is NOT evidence that no
   * stored policy exists. Two different facts, which `source` alone cannot carry.
   */
  source_measured?: boolean | null;
  set_by: string | null;
  set_at: string | null;
  previous: unknown | null;
  history: Array<{
    quality_floor: number; safety_ceiling: number; min_records: number;
    set_by: string | null; set_at: string | null; reason: string | null;
  }>;
  /** `[]` means a read that ANSWERED and found none. This says whether it answered. */
  history_measured?: boolean | null;
  history_truncated?: boolean | null;
  affected_preview: AwsGateAffectedPreview | null;
  provenance: string;
  describe: string;
  live: boolean;
  source_detail: string;
  note?: string | null;
}

export interface AwsGateThresholdsWriteResponse {
  dry_run: boolean;
  state: string;
  before: unknown | null;
  after: unknown | null;
  affected: AwsGateAffectedPreview | null;
  refusals: string[];
  refusal_detail: string[];
  reason?: string | null;
  statement: string;
  live: boolean;
  source: string;
  note?: string | null;
}

export const governModelsApi = {
  /**
   * `GET /govern/models/gate-thresholds` — stage 4. The policy in force, and who chose it.
   *
   * `preview` costs the whole onboarding spine read, so it is off by default: pass it only
   * when the re-judge counts are actually going to be shown.
   */
  gateThresholds: async (preview = false): Promise<AwsGateThresholdsResponse> =>
    (await client.get("/api/v1/govern/models/gate-thresholds", {
      params: preview ? { preview: true } : {},
    })).data,

  /**
   * `POST /govern/models/gate-thresholds` — set the policy thresholds.
   *
   * NOT BILLABLE, and the weight is elsewhere: this RE-JUDGES THE WHOLE ESTATE. A model
   * that passed yesterday can fail today with no change to the model, so the write carries
   * provenance (who, when, from what) and the response previews how many models it would
   * flip before it is taken.
   *
   * THE FOUR-STATE VERDICT SURVIVES A THRESHOLD CHANGE. `affected` publishes pass, fail,
   * undecidable AND not-evaluated, because "unmeasured is not fail" and a two-number
   * preview would invite a reader to subtract and fold 110 never-evaluated models into a
   * failure bucket the gate refuses to put them in.
   *
   * `dryRun` DEFAULTS TRUE.
   */
  setGateThresholds: async (
    qualityFloor: number,
    safetyCeiling: number,
    minRecords: number,
    reason: string,
    dryRun = true,
  ): Promise<AwsGateThresholdsWriteResponse> =>
    (await client.post("/api/v1/govern/models/gate-thresholds", {
      quality_floor: qualityFloor,
      safety_ceiling: safetyCeiling,
      min_records: minRecords,
      reason,
      dry_run: dryRun,
    })).data,
  catalog: async (provider?: string): Promise<AwsFoundationModelCatalog> =>
    (await client.get("/api/v1/govern/models/catalog", { params: provider ? { provider } : {} })).data,
  runtimeMetrics: async (days = 7): Promise<AwsModelMetricsResponse> =>
    (await client.get("/api/v1/govern/models/runtime-metrics", { params: { days } })).data,
  /** Cross-region inference profiles. GET /models/inference-profiles */
  inferenceProfiles: async (): Promise<AwsInferenceProfilesResponse> =>
    (await client.get("/api/v1/govern/models/inference-profiles")).data,
  /** Intelligent prompt routers. GET /models/prompt-routers */
  promptRouters: async (): Promise<AwsPromptRoutersResponse> =>
    (await client.get("/api/v1/govern/models/prompt-routers")).data,
  /** Real Bedrock model-invocation aggregates from /aws/bedrock/model-invocations. GET /govern/models/invocations */
  invocations: async (hours = 24): Promise<AwsInvocationAggregatesResponse> =>
    (await client.get("/api/v1/govern/models/invocations", { params: { hours } })).data,
  /**
   * Deprecated-model exposure: AWS's lifecycle field joined to what we actually invoke.
   * GET /govern/models/lifecycle-exposure
   *
   * Distinct from the `legacy` count on `/continuity`, which answers "what has AWS
   * deprecated" without looking at usage. Read `exposure_count` with `catalog_total` and
   * `invoked_total` beside it - a zero over a catalog of zero is a failed read, not a
   * clean bill of health, and `live` is false in that case.
   */
  lifecycleExposure: async (): Promise<AwsLifecycleExposureResponse> =>
    (await client.get("/api/v1/govern/models/lifecycle-exposure")).data,
  /**
   * Plan - and only with `apply: true`, create - one CloudWatch alarm per deprecated
   * model still being invoked. POST /govern/models/eol-alarms
   *
   * DRY RUN BY DEFAULT and ADMIN-only. Unlike the ceiling and budget planners this needs
   * no configured threshold: it is structurally zero, because ANY invocation of a
   * non-ACTIVE model is the finding.
   */
  planEolAlarms: async (
    opts: { apply?: boolean; snsTopicArn?: string } = {},
  ): Promise<AwsEolAlarmPlanResponse> =>
    (await client.post("/api/v1/govern/models/eol-alarms", null, {
      params: {
        apply: opts.apply ?? false,
        ...(opts.snsTopicArn ? { sns_topic_arn: opts.snsTopicArn } : {}),
      },
    })).data,
};

/** One invoked model with the lifecycle AWS published for it. */
export interface AwsLifecycleExposureRow {
  /** The CloudWatch ModelId dimension VERBATIM - the form an alarm must name. */
  metric_model_id: string;
  /** The catalog id it resolved to, or null when nothing matched. */
  catalog_model_id: string | null;
  /** exact | arn-tail | geo-prefix-stripped | arn-tail+geo-prefix-stripped | unresolved */
  resolution: string;
  /** modelLifecycle.status verbatim, or null. Null is NOT a synonym for ACTIVE. */
  status: string | null;
  end_of_life_date: string | null;
}

export interface AwsDeprecatedModelRow { model_id: string; status: string | null; end_of_life_date: string | null; }

export interface AwsLifecycleExposureResponse {
  /** Invoked AND marked non-ACTIVE by AWS. THE exposure. */
  at_risk_in_use: AwsLifecycleExposureRow[];
  /** Deprecated but not observed being invoked. Context, not exposure. */
  at_risk_available: AwsDeprecatedModelRow[];
  active_in_use: AwsLifecycleExposureRow[];
  /** Invoked but unresolvable - lifecycle UNKNOWN, which is not the same as safe. */
  unresolved_in_use: AwsLifecycleExposureRow[];
  lifecycle_unreported_in_use: AwsLifecycleExposureRow[];
  exposure_count: number;
  catalog_total: number;
  invoked_total: number;
  /**
   * THE PREDICATE THAT DECIDED "IN USE", so a reader never has to infer it. Two exist in
   * this repo and they disagree BY A FACTOR OF TWO. `null` = not published by this
   * producer (the cross-region merge in `api/routes/govern_models.py` does not forward
   * it) — NOT "no predicate".
   */
  usage_predicate?: string | null;
  /**
   * The trailing window the usage predicate looked over. Read it WITH `usage_predicate`:
   * an exposure of 0 means nothing deprecated was called *in this window*, and says
   * nothing about traffic before it.
   */
  usage_window_hours?: number | null;
  /** The upstream `source` of the usage read, verbatim. `null` = not published. */
  usage_source?: string | null;
  /**
   * TRUE MAKES `exposure_count` A FLOOR, AND THAT IS WHY THIS FIELD EXISTS.
   *
   * The usage query hit its row cap, so `invoked_total` and every per-row count are
   * floors — and therefore so is `exposure_count`, because a deprecated model could sit
   * in the rows that were dropped.
   *
   * MISSING FROM THIS INTERFACE UNTIL 2026-11-20, which is how a surface that gates `live`
   * perfectly could still overstate: `ModelDeprecationExposure.tsx` rendered "Nothing
   * exposed. Checked N invoked model(s)…" with `live: true` and a truncated read — a false
   * all-clear on deprecated-model exposure, unreachable by any liveness fix.
   * `ModelLifecycle.tsx` had been working around the omission with a local re-declaration,
   * so the two screens disagreed about whether truncation was disclosable at all.
   */
  usage_truncated?: boolean;
  /**
   * Invocations whose log record carried no usable `modelId`. Disclosed rather than folded
   * into a row called "unknown", which would read as a model nobody can identify instead
   * of a log record missing a field. `null` = not measured.
   */
  unattributed_invocations?: number | null;
  live: boolean;
  source: string;
  note?: string | null;
  regions?: AwsRegionProvenance | null;
}

/** One CloudWatch dimension name/value pair, in the casing CloudWatch itself uses. */
export interface AwsAlarmDimension {
  Name: string;
  Value: string;
}

/**
 * One proposed EOL alarm, in full.
 *
 * TYPED 2026-11-05, replacing `Record<string, unknown>`. The backend's own field
 * description says each spec carries a `limitation` "so a reader sees what the alarm cannot
 * tell them before approving it" — and an untyped record is a field no confirm screen can
 * read without a cast, so the disclosure was unreachable from the UI it was written for.
 */
export interface AwsEolAlarmSpec {
  name: string;
  namespace: string;
  metric_name: string;
  dimensions: AwsAlarmDimension[];
  statistic: string;
  period_seconds: number;
  threshold: number;
  comparison: string;
  description: string;
  /** What this alarm CANNOT tell you. Render it before the apply, not after. */
  limitation: string;
  /** The model id this alarm watches, as the metric dimension carries it. */
  subject: string;
}

export interface AwsEolAlarmPlanResponse {
  /** True when NOTHING was written. `applied` is the only evidence that anything was. */
  dry_run: boolean;
  applied: string[];
  /**
   * Per-alarm failures as `name: error_code`. A PARTIAL apply is reported rather than
   * rolled back, so a non-empty `applied` beside a non-empty `apply_errors` is a real
   * state the UI must render as neither success nor failure.
   */
  apply_errors: string[];
  to_create: string[];
  to_update: string[];
  unchanged: string[];
  /** AVA-owned EOL alarms whose model is no longer exposed. NAMED, never auto-deleted. */
  orphaned: string[];
  specs: AwsEolAlarmSpec[];
  /**
   * Exposed models for which NO alarmable dimension value was observed - every call form
   * seen was a masked ARN. REAL EXPOSURE THAT NO ALARM COVERS, which is why it is named
   * rather than left in the gap between `exposure_count` and `specs.length`.
   *
   * ADDED TO THIS TYPE 2026-11-05. It was absent, so the one field on this payload that
   * reports uncovered exposure could not be rendered at all.
   */
  unalarmable: string[];
  /**
   * The subject set. Zero means an empty plan is CORRECT, not that the planner failed.
   * Counts MODELS while `specs` counts ALARMS, and the two differ in both directions.
   */
  exposure_count: number;
  existing_ai_alarms: number;
  /**
   * `read_ok` FROM `cloudwatch:describe_alarms`, not a data-freshness flag. False means the
   * diff was never performed, so the create/update split is unknown and NOTHING was
   * written even if `apply` was true. An apply must not be offered in that state.
   */
  live: boolean;
  source: string;
  note?: string | null;
}

// ─── Model change record — GET /api/v1/govern/models/changes ───
//
// ONE ROW PER CHANGE TO A MODEL'S GOVERNED STATE, written at the moment the change is
// made. The register is what makes "we approved this, then AWS end-of-lifed it, then we
// migrated" a readable sequence rather than three unrelated current-state readings.
//
// PROVENANCE OF THIS TYPE, labelled because the provenance CHANGED mid-flight:
//
//   · written 2026-11-04 from an agreed field list while the backend half did not yet
//     exist (verified then: no `models/govern_model_change*.py`, no `/changes` route);
//   · RECONCILED the same day, by me, against the landed
//     `backend/src/models/govern_model_change.py` and `routes/govern_models.py:1194`.
//     That reconciliation was not cosmetic and is the reason this comment exists: the
//     response field is `records`, NOT `changes`; `total` is NULLABLE and means "the
//     store did not answer"; `changes_measured` is the flag that says every count is
//     null rather than zero; and `before`/`after` are typed `ModelStateSnapshot`
//     objects with a `measured` flag INSIDE them, not free-form maps.
//
// THE BACKEND IS THE SOURCE OF TRUTH FOR THIS SHAPE. Reconcile against that file, not
// against this comment.
//
// `change_type` IS STILL TYPED `string` HERE, DELIBERATELY, even though the backend enum
// is closed and rejects an unknown value with a 422. The closure is enforced on the
// WRITE path; it is not a guarantee about the bytes this client will be handed by some
// future backend. Typing the field as the union would have `tsc` assert a guarantee the
// network does not make, and the renderer would then treat an unseen token as whatever
// its fallback arm happens to be. `changes/modelChangeDerive.ts` narrows it and returns
// a THIRD decider state for anything unrecognised.

/** How a state snapshot came to exist. `composed` is not a measurement. */
export type SnapshotBasis = 'observed' | 'composed';

/**
 * The governance state of one model at one instant.
 *
 * `measured: false` means EVERY field below it is null and the snapshot records only that
 * a capture was attempted — which is why the flag lives inside the object rather than
 * beside it. Deliberately carries none of AWS's lifecycle facts: those are read live.
 */
export interface ModelStateSnapshot {
  basis: SnapshotBasis;
  captured_at: string | null;
  measured: boolean;
  stage: string | null;
  gate_verdict: string | null;
  /** null = the approval read did not answer. NOT false. */
  approved: boolean | null;
  decommissioned: boolean | null;
  evaluated: boolean | null;
  eval_job_count: number | null;
  best_job_name: string | null;
  /** null = not measured, NEVER zero. */
  quality_mean: number | null;
  /** null = not measured, NEVER zero — and zero is the BEST safety value. */
  safety_mean: number | null;
  in_use: boolean | null;
  invocations: number | null;
  invocation_window_hours: number | null;
  quality_floor: number | null;
  safety_ceiling: number | null;
  min_records: number | null;
}

/** One leg of the successor verification. THREE states — `unknown` is not `fail`. */
export type SuccessorCheck = 'pass' | 'fail' | 'unknown';

/** The combined verdict. FOUR states, because "none named" is not "unverified". */
export type SuccessorVerdict = 'verified' | 'failed' | 'unknown' | 'no_successor';

/** Was the named successor fit to receive the workload, AT THE MOMENT OF RECORDING? */
export interface SuccessorVerification {
  successor_model_id: string | null;
  verdict: SuccessorVerdict;
  /** The verdict is a statement about THIS instant and no other. */
  verified_at: string | null;
  active: SuccessorCheck;
  evaluated: SuccessorCheck;
  approved: SuccessorCheck;
  /** One line per leg, each carrying its number AND its denominator. */
  evidence: string[];
}

/** WHO decided. Computed on the backend from `change_type`, so it cannot disagree. */
export type ChangeDecidedBy = 'aws' | 'governance';

/** One recorded change to a model's governed state. */
export interface ModelChangeRecord {
  change_id: string;
  model_id: string;
  display_name?: string | null;
  /** NOT narrowed here — see the note above. `changeVisual()` narrows it. */
  change_type: string;
  /** When the change HAPPENED. null only on a malformed stored row. */
  occurred_at: string | null;
  /** When WE wrote the row. Its difference from `occurred_at` is the recording lag. */
  recorded_at?: string | null;
  actor: string | null;
  reason: string | null;
  /** The state being LEFT. null means no pre-change state was captured. */
  before: ModelStateSnapshot | null;
  /** The state ENTERED. null on a manual record, because the server did not observe it. */
  after: ModelStateSnapshot | null;
  /** Why `before` and/or `after` are absent. null when both are present. */
  state_capture_note?: string | null;
  /** Stored as given and NOT verified at write time, deliberately. */
  justified_by_job: string | null;
  successor_model_id: string | null;
  /** The three-leg verdict taken at `recorded_at`. null is NOT `no_successor`. */
  successor_verification?: SuccessorVerification | null;
  /**
   * TRI-STATE, AND THE NULL IS LOAD-BEARING. A backend `computed_field`.
   *
   *   true   all three legs passed: ACTIVE in AWS, evaluated, and approved here.
   *   false  at least one leg FAILED. Do not migrate onto it.
   *   null   could not be decided, OR the row carries no verification at all.
   *
   * Read it with `=== true` / `=== false`, never for truthiness, and read
   * `successor_model_id` first — `null` here is deliberately NOT "no successor named".
   * The defect this field exists to prevent already shipped once: sonnet-4-5 was
   * recommended as the successor to sonnet-4-0 after AWS had marked sonnet-4-5 LEGACY.
   */
  successor_verified: boolean | null;
  rollback_to: string | null;
  approval_decision_id: string | null;
  audit_event_id: string | null;
  schema_version: number | string | null;
  // ── backend `computed_field`s. Optional here so a row from an older backend still
  //    types; the derive never REQUIRES one and cross-checks `decided_by` rather than
  //    trusting it. ──
  /** WHO decided, computed from `change_type` on the backend. */
  decided_by?: ChangeDecidedBy;
  has_successor?: boolean;
  has_rollback_target?: boolean;
  is_justified?: boolean;
  /**
   * Did the `before` snapshot actually precede the change?
   *
   * `false` means the snapshot was read AFTER `occurred_at` — a reading of the
   * post-change world wearing the label "before". null = not measured, never false.
   */
  before_precedes_change?: boolean | null;
}

/**
 * `GET /govern/models/changes`. Every count is nullable and `changes_measured` says why.
 *
 * `total` is the FILTERED count and `stored_total` the unfiltered one, published together
 * because a filtered count with no unfiltered count beside it is how "we have 1 model
 * change" gets read off a log holding 40.
 */
export interface ModelChangeLog {
  records: ModelChangeRecord[];
  /** Matching the filter. null = the store did not answer. A measured 0 is different. */
  total: number | null;
  /** Rows before any filter — the denominator for `total`. */
  stored_total: number | null;
  by_change_type: Record<string, number> | null;
  with_successor: number | null;
  successor_verified: number | null;
  /** The headline defect count: named a successor that FAILED verification. */
  successor_failed: number | null;
  /** NOT shown to be unfit — a different and weaker finding than `successor_failed`. */
  successor_unknown: number | null;
  justified: number | null;
  reversible: number | null;
  aws_decided: number | null;
  with_before_state: number | null;
  retrospective: number | null;
  audit_backed: number | null;
  audit_events_measured: boolean;
  audit_action: string;
  /** The store answered. False => every count above is null, not zero. */
  changes_measured: boolean;
  store: string | null;
  /** The bounded Scan hit its page budget, so every count is a FLOOR. */
  scan_truncated: boolean;
  filtered_by_model_id: string | null;
  filtered_by_change_type: string | null;
  live: boolean;
  source: string;
  note?: string | null;
}

export const governModelChangesApi = {
  /**
   * The change log, newest first.
   *
   * NO `.catch` HERE. The caller settles this with `settleRead` so a 404 — a backend
   * older than this UI — is classified rather than collapsed onto a bare null. See
   * `operations/readFailure.ts` for why that distinction is the whole point.
   *
   * The endpoint takes `model_id` and `change_type` and NO page size: there is no `limit`
   * to pass, and the page bound it does apply is disclosed on the response as
   * `scan_truncated`.
   */
  list: async (
    opts: { modelId?: string; changeType?: string } = {},
  ): Promise<ModelChangeLog> =>
    (await client.get('/api/v1/govern/models/changes', {
      params: {
        ...(opts.modelId ? { model_id: opts.modelId } : {}),
        ...(opts.changeType ? { change_type: opts.changeType } : {}),
      },
    })).data,

  /**
   * DRY RUN. `POST /api/v1/govern/models/change` with NEITHER flag set.
   *
   * Writes nothing and returns the literal DynamoDB item an apply would put, the table and
   * region it would land in, the pre-change snapshot, and the three-leg successor verdict.
   * OPERATOR-gated on this direction too — a plan is free and a VIEWER is still refused
   * 403 — so the UI disables the button rather than offering it and being rejected.
   *
   * No `.catch`: the caller settles it with `settleRead` so a 404 (a backend older than
   * this UI) is classified rather than collapsed onto a bare null.
   */
  plan: async (body: ModelChangeRequestBody): Promise<ModelChangeResult> =>
    (await client.post('/api/v1/govern/models/change', body)).data,

  /**
   * THE WRITE. Sends `apply=true&confirm=true` and records one row in
   * `fsi-control-plane-approval-requests`.
   *
   * BOTH FLAGS, TOGETHER, ALWAYS. `apply=true` on its own is a deliberate 400 naming the
   * change id, and that arm exists so a single mistyped query parameter cannot record a
   * change — it is NOT a shape this client should ever produce, which is why there is no
   * parameter here that could omit `confirm`.
   *
   * IDEMPOTENT. The key is `change_id_for(...)`, a pure digest over the payload's
   * load-bearing fields INCLUDING `occurred_at`, and the put is conditional on
   * `attribute_not_exists(request_id)`. A retry after a timeout therefore cannot
   * double-write: it returns the row already on file with `applied: false`.
   *
   * A 200 IS NOT A WRITE. `applied: false` with `dry_run: false` is an apply that wrote
   * nothing — refused for a blocking condition, or a no-op because the row was already
   * there. Read `applied`, never the status code.
   */
  apply: async (body: ModelChangeRequestBody): Promise<ModelChangeResult> =>
    (await client.post('/api/v1/govern/models/change', body, {
      params: { apply: true, confirm: true },
    })).data,
};

// ─── The model WRITE path — POST /govern/models/decommission and /models/change ───
//
// TWO ENDPOINTS, ONE CONTRACT: plan by default, write only on `apply=true&confirm=true`,
// and the plan returns the literal DynamoDB item rather than a description of it.
//
// PROVENANCE OF THESE TYPES. Written 2026-11-04 by reading
// `backend/src/models/govern_model_decommission.py`, `govern_model_change.py` and
// `api/routes/govern_models.py:1076` / `:1242`, then RECONCILED against real bytes from
// the live plan arm on this host (`POST .../decommission` on `ai21.jamba-1-5-mini-v1:0`
// and `POST .../change` on `anthropic.claude-sonnet-4-0-20250514-v1:0`, both with no
// query flags, both HTTP 200). Two things only the real bytes showed:
//
//   · `plan.item` is NOT flat. It nests `observed_at_decision` / `before` /
//     `successor_verification` objects and a `decisions` LIST, so a renderer that treats
//     it as `Record<string, string>` drops most of the write it claims to be showing.
//   · the same numeric field arrives with two types in one response:
//     `plan.item.before.quality_floor` is the STRING "0.95" (DynamoDB Decimal) while
//     `plan.before.quality_floor` is the NUMBER 0.95. Hence `unknown` on the item map.
//
// THE BACKEND IS THE SOURCE OF TRUTH FOR THIS SHAPE. Reconcile against those files.

/** `POST /govern/models/decommission` body. `reason` is REQUIRED, >= 12 stripped chars. */
export interface ModelDecommissionRequestBody {
  /** Canonicalised server-side: an ARN, a `us.`-prefixed id and a bare id all reduce. */
  model_id: string;
  /** Why. The backend 422s below 12 characters after stripping. */
  reason: string;
  /** Optional on purpose — plenty of retirements have no replacement. */
  successor_model_id?: string | null;
}

/**
 * What the invocation read said WHEN THE DECISION WAS MADE. Never current.
 *
 * `invocations_measured` lives INSIDE the snapshot because the object is meaningless
 * without it: `invocations: 0` from a failed read and `0` from a reachable log group are
 * the same integer, and on a retirement register the first reads as "nothing was lost".
 */
export interface DecommissionUsageSnapshot {
  observed_at: string | null;
  /** null = even this is unrecorded. false = the operator decided without seeing usage. */
  invocations_measured: boolean | null;
  /** null = not measured, NEVER 0. */
  invocations: number | null;
  /** null = the invocation read did not answer. Not false. */
  in_use: boolean | null;
  window_hours: number | null;
}

/** One retirement decision, as published. The stored item is a superset. */
export interface ModelDecommissionRecord {
  /** Deterministic from the canonical model id. The idempotency key. */
  decision_id: string;
  model_id: string;
  display_name?: string | null;
  reason: string;
  /** `core.rbac.audit_actor`: token `email`, then `x-user-email`, then 'unknown'. */
  actor: string;
  decided_at: string | null;
  successor_model_id?: string | null;
  /** null does NOT mean no audit event exists — the event carries the decision id too. */
  audit_event_id?: string | null;
  observed_at_decision?: DecommissionUsageSnapshot | null;
  schema_version?: number | string | null;
  /** Backend `computed_field`, so it cannot disagree with `successor_model_id`. */
  successor_named?: boolean;
}

/** Exactly what an apply would write, plus the live context for the decision. */
export interface ModelDecommissionPlan {
  model_id: string;
  /** The deterministic key the apply would use. Derivable, so checkable. */
  decision_id: string;
  /** null when the decision store is not configured — then NOTHING can be written. */
  table_name: string | null;
  table_region: string | null;
  /**
   * The literal DynamoDB item an apply would put, minus nothing. `unknown` values because
   * the map nests objects and arrays and because Decimals arrive as strings here.
   */
  item: Record<string, unknown> | null;
  /** Puts an apply would perform: 1, or 0 when already recorded or the store is unusable. */
  writes: number;
  already_recorded: boolean;
  existing: ModelDecommissionRecord | null;
  // ── live context, READ not copied onto the record ──
  /** null = the catalog read did not answer. Not false. */
  in_catalog: boolean | null;
  lifecycle: string | null;
  /** AWS's `endOfLifeTime`, read live. Never stored on the record. */
  eol_date: string | null;
  /** null = the invocation read did not answer. Not false. */
  in_use: boolean | null;
  invocations: number | null;
  invocation_window_hours: number | null;
  /** False => every context field above is null and the plan cannot see production use. */
  context_measured: boolean;
  /** Non-empty => an apply is IMPOSSIBLE. It returns 200 with `applied: false`. */
  blocking: string[];
  /** A human must read these before confirming. They do NOT block. */
  warnings: string[];
}

/**
 * The response to `POST /govern/models/decommission`, BOTH arms.
 *
 * `applied` is the only field that is never ambiguous. The plan comes back in both arms
 * on purpose: a reader compares `plan.item` to `record` and sees whether the write they
 * were shown is the write that happened.
 */
export interface ModelDecommissionResult {
  /** False in the dry run, AND false after a no-op apply. Never true without a put. */
  applied: boolean;
  /** True whenever `apply` was not set. The default. */
  dry_run: boolean;
  plan: ModelDecommissionPlan;
  /** The record on file after this call, in either arm. */
  record: ModelDecommissionRecord | null;
  audit_event_id: string | null;
  /**
   * TRI-STATE, AND A 201 IS NOT A DURABILITY CLAIM. Sourced from
   * `GovernAuditService.was_buffered`.
   *
   *   true   the audit event reached DynamoDB.
   *   false  it reached the IN-MEMORY BUFFER ONLY. The retirement IS recorded and its
   *          examiner-facing audit row will be lost on the next restart.
   *   null   no event was appended (a dry run), or durability was not reported.
   */
  audit_durable: boolean | null;
  /**
   * Did the back-link from the record to the audit event land? A `false` here is
   * COSMETIC: the event carries `evidence="decision_id=<id>"`, so the two stay joinable
   * from the audit side. null in a dry run.
   */
  audit_linked: boolean | null;
  /** The auto-written `decommissioned` entry in the change log. null in a dry run. */
  change_record_id: string | null;
  /**
   * TRI-STATE. false means the retirement IS recorded and the change log does NOT show
   * it — the register is still correct and the one timeline that answers "what changed
   * and when" has a hole. Never raised: a failed change-log write must not undo a
   * decision that already landed. null in a dry run.
   */
  change_recorded: boolean | null;
  live: boolean;
  source: string;
  note?: string | null;
}

/** `POST /govern/models/change` body. MANUAL records only. */
export interface ModelChangeRequestBody {
  model_id: string;
  /**
   * Typed `string` deliberately, matching `ModelChangeRecord.change_type` above. The
   * closed set is enforced on the WRITE path; the UI narrows it to the four manually
   * recordable members in `writes/modelWriteDerive.ts`, where the partition against
   * `CHANGE_TYPES` is value-gated. `approved` and `decommissioned` are a 400 naming the
   * endpoint that writes them.
   */
  change_type: string;
  reason: string;
  /**
   * When the change HAPPENED, if not now. SUPPLYING IT ALSO CHANGES THE IDEMPOTENCY KEY:
   * two migrations of one model at different times are two changes, and without a
   * distinct instant they collide into one row.
   */
  occurred_at?: string | null;
  successor_model_id?: string | null;
  /** What to revert to. NOT inferred from `model_id` by the backend. */
  rollback_to?: string | null;
  justified_by_job?: string | null;
}

/** Exactly what an apply would write, plus the snapshot and verdict it would store. */
export interface ModelChangePlan {
  model_id: string;
  change_type: string;
  /** The deterministic key the apply would use. Derivable, so checkable. */
  change_id: string;
  table_name: string | null;
  table_region: string | null;
  /** The literal DynamoDB item. Nests `before` and `successor_verification`. */
  item: Record<string, unknown> | null;
  writes: number;
  already_recorded: boolean;
  existing: ModelChangeRecord | null;
  /** The snapshot the apply would store. Shown, not described. */
  before: ModelStateSnapshot | null;
  /** Computed in the DRY RUN too, so an unfit successor is visible BEFORE confirming. */
  successor_verification: SuccessorVerification | null;
  context_measured: boolean;
  blocking: string[];
  warnings: string[];
}

/** The response to `POST /govern/models/change`, BOTH arms. Three post-apply facts. */
export interface ModelChangeResult {
  applied: boolean;
  dry_run: boolean;
  plan: ModelChangePlan;
  record: ModelChangeRecord | null;
  audit_event_id: string | null;
  /** See `ModelDecommissionResult.audit_durable`. false = buffered, not persisted. */
  audit_durable: boolean | null;
  /** Cosmetic when false — the event carries the change id in `evidence`. */
  audit_linked: boolean | null;
  live: boolean;
  source: string;
  note?: string | null;
}

export const governModelDecommissionApi = {
  /**
   * DRY RUN. `POST /api/v1/govern/models/decommission` with NEITHER flag set.
   *
   * Writes nothing. Returns `plan.item` — the literal DynamoDB item — plus the table
   * name, the table region and the live context (`in_catalog`, `lifecycle`, `eol_date`,
   * `in_use`, `invocations`) with `context_measured` saying whether the plan could see
   * production use at all. Measured 69s on a cold spine on this host, so the caller must
   * show a pending state rather than appearing to hang.
   */
  plan: async (body: ModelDecommissionRequestBody): Promise<ModelDecommissionResult> =>
    (await client.post('/api/v1/govern/models/decommission', body)).data,

  /**
   * THE WRITE. Sends `apply=true&confirm=true`, records the retirement decision, appends
   * one `/govern/audit` event and auto-writes one change-log entry.
   *
   * BOTH FLAGS, TOGETHER, ALWAYS — `apply=true` alone is a deliberate 400 naming the
   * decision id, and there is no parameter here that could produce that shape.
   *
   * IDEMPOTENT. The key is `decision_id_for(canonical_model_id)`, a pure function of the
   * input, and the put is conditional on `attribute_not_exists(request_id)`. A second
   * click cannot create a second tombstone — it returns the record on file with
   * `applied: false`. That matters more here than on most write paths, because a
   * duplicate would inflate the retired-model count this register publishes.
   *
   * A 200 IS NOT A WRITE. Read `applied`, never the status code.
   */
  apply: async (body: ModelDecommissionRequestBody): Promise<ModelDecommissionResult> =>
    (await client.post('/api/v1/govern/models/decommission', body, {
      params: { apply: true, confirm: true },
    })).data,

  /**
   * THE REGISTER — `GET /api/v1/govern/models/decommissions` (PLURAL).
   *
   * ADDED 2026-11-12, and the reason it was missing is the finding: this route had **zero
   * frontend callers.** Measured by grepping `frontend/src` for the path, for
   * `ModelDecommissionRegister` and for `decommissionRegister` — nothing. So the WRITE
   * above was wired and the surface that REPORTS on it was not, while the route's own
   * docstring calls itself "THE REPORTING SURFACE". A retirement you can record and
   * cannot then see is a governance gap, not a UI gap.
   *
   * EVERY COUNT IS NULLABLE ON PURPOSE AND THE NULLS ARE THE POINT. This register's
   * interesting numbers are all INVERTED — "0 retired models still in use" is the
   * reassuring reading, so it must be impossible to produce it from a read that failed.
   * Hence the four `*_measured` booleans: when one is false its count is `null`, and
   * `null` must render as "not measured", NEVER as 0. `still_in_use` is null unless BOTH
   * the decision read and the invocation read answered, because that finding is a
   * conjunction of the two.
   *
   * `scan_truncated` makes `total` a FLOOR. A floor can prove a retirement exists; it can
   * never prove none does.
   *
   * MEASURED live on this host 2026-11-12: HTTP 200 in 73s cold, `records: []`,
   * `total: 0`, `live: true`, and a note stating "the decision store answered and holds NO
   * retirement decisions, so zero is a MEASURED finding". So the empty state here is a
   * real answer and must be rendered as one. **73s cold means this must not sit on an
   * arrival path** — fetch it behind a tab or an explicit action.
   */
  register: async (): Promise<AwsModelDecommissionRegister> =>
    (await client.get<AwsModelDecommissionRegister>('/api/v1/govern/models/decommissions', {
      // PER-REQUEST TIMEOUT, 180s. FOUND BY DRIVING THE BROWSER 2026-11-12, and it is a
      // defect this endpoint's own documented cost guaranteed: the shared client sets
      // `timeout: 60_000` (see the instance config above) and a COLD read here measured
      // **72.95s**. So every cold read failed at 60s, 13 seconds before the backend would
      // have answered — the feature could never succeed on a cold cache, and no unit test
      // could see it because the timeout lives in the transport, not the component.
      //
      // Measured on the same endpoint minutes apart: **0.618s warm, >60s cold** — a ~118x
      // spread. That is why the global default is right for almost everything and wrong
      // here, and why this override is per-request rather than a raise of the default: a
      // longer global timeout would turn every genuinely-dead read into a 3-minute hang.
      //
      // The caller still renders an honest failure if this one expires too, so a slower
      // account degrades to "UNKNOWN, not an empty register" rather than to a false zero.
      timeout: 180_000,
    })).data,
};

/** One retirement decision on file. Mirrors `ModelDecommissionRecord`. */
export interface AwsModelDecommissionRecord {
  decision_id: string;
  /** Canonical model id — the join key to the onboarding spine. */
  model_id: string;
  display_name: string | null;
  reason: string;
  actor: string;
  decided_at: string | null;
  successor_model_id: string | null;
  /** Null means the audit back-link write failed, NOT that the decision is unaudited. */
  audit_event_id: string | null;
  /** Usage as it stood when the decision was taken. Null if it could not be read then. */
  observed_at_decision: Record<string, unknown> | null;
  schema_version?: number;
}

/**
 * `GET /govern/models/decommissions`. Mirrors `ModelDecommissionRegister`
 * (`backend/src/models/govern_model_decommission.py:332`) — reconcile against that file.
 */
export interface AwsModelDecommissionRegister {
  records: AwsModelDecommissionRecord[];
  /** null = the decision store did not answer. A measured 0 is a different finding. */
  total: number | null;
  /** THE HEADLINE. Retired models the invocation log still shows traffic for. */
  still_in_use: number | null;
  successor_named: number | null;
  /** Distinguishes "we retired it" from "AWS withdrew it". Not itself a defect. */
  still_in_catalog: number | null;
  decisions_measured: boolean;
  usage_measured: boolean;
  catalog_measured: boolean;
  audit_events_measured: boolean;
  /** Of `total`, how many reconcile to an examiner-facing audit event. */
  audit_backed: number | null;
  /** The `action` value to filter the audit log on — published so nobody guesses it. */
  audit_action: string;
  store: string | null;
  /** True => `total` is a FLOOR, because the bounded scan hit its page budget. */
  scan_truncated: boolean;
  live: boolean;
  source: string;
  note: string | null;
}

// ─── Model onboarding spine — ONE canonical row per model, projected by every tab ───
//
// Measured 2026-11-02: this module held FOUR disjoint populations of "model" (Registry 0,
// Deployment Gate 5 from a static JSON, Model Evaluations 22, catalog 124). This is the
// single population, keyed by the backend's canonical_model_id.
//
// NULLABILITY IS LOAD-BEARING AND IS THE WHOLE POINT:
//   in_use === null    the invocation read did not answer. NOT "unused".
//   approved === null  the approval read did not answer. NOT "unapproved".
// A funnel inversion of null means "cannot tell". Rendering it as 0 would publish
// "no ungoverned production use" exactly when the system lost the ability to see any.
export type OnboardingStage = 'candidate' | 'evaluated' | 'gated' | 'approved' | 'in_use';
export type GateVerdict = 'pass' | 'fail' | 'undecidable' | 'not_evaluated';

export interface AwsOnboardingThresholds {
  quality_floor: number;
  safety_ceiling: number;
  min_records: number;
  /** POLICY, not measurement. Render as a chosen threshold, never as a finding. */
  provenance: string;
  describe: string;
}
export interface AwsModelOnboardingRow {
  model_id: string;
  display_name: string;
  provider?: string | null;
  in_catalog: boolean;
  profile_only: boolean;
  evaluated_but_delisted: boolean;
  lifecycle?: string | null;
  /**
   * `modelLifecycle.endOfLifeTime` — the date the model STOPS SERVING, and the only
   * date a retirement countdown may use.
   *
   * CORRECTED 2026-11-03. Until then the service populated this from `legacyTime`
   * (`govern_model_onboarding_service.py:126`), which is 181-185 days EARLIER, so every
   * LEGACY model's "end of life" was already in the past and a countdown read as
   * overdue. Several consumers detected the lie and deliberately published no sunset
   * date at all; they now can. Measured live: 0 of 8 LEGACY models lack an
   * `endOfLifeTime`, and 0 of 208 ACTIVE models carry one — so non-null here is
   * equivalent to LEGACY.
   */
  eol_date?: string | null;
  /**
   * `modelLifecycle.legacyTime` — when AWS MARKED the model LEGACY. Past by
   * construction for every LEGACY model, so it is a provenance fact, never a countdown.
   */
  legacy_at?: string | null;
  evaluated: boolean;
  eval_job_count: number;
  best_job_name?: string | null;
  /** null = not measured. NEVER zero. */
  quality_mean?: number | null;
  /** null = not measured. NEVER zero — zero is the BEST safety value. */
  safety_mean?: number | null;
  records_scored?: number | null;
  metric_set_size?: number | null;
  scale_exceeds_unit: boolean;
  gate_verdict: GateVerdict;
  gate_reasons: string[];
  /** null = approval read did not answer. NOT false. */
  approved?: boolean | null;
  approval_source?: string | null;
  /** null = invocation read did not answer. NOT false. */
  in_use?: boolean | null;
  invocations?: number | null;
  stage: OnboardingStage;
  blocking_reason?: string | null;
}
export interface AwsOnboardingFunnel {
  total: number;
  by_stage: Partial<Record<OnboardingStage, number>>;
  gate_pass: number;
  gate_fail: number;
  gate_undecidable: number;
  not_evaluated: number;
  /** null = cannot tell (a read failed). Must NOT render as 0. */
  in_use_unevaluated?: number | null;
  in_use_failing?: number | null;
  in_use_unapproved?: number | null;
  evaluated_unused?: number | null;
}
export interface AwsModelOnboardingResponse {
  rows: AwsModelOnboardingRow[];
  funnel: AwsOnboardingFunnel;
  thresholds?: AwsOnboardingThresholds | null;
  catalog_measured: boolean;
  evals_measured: boolean;
  /**
   * Completed evaluation jobs whose S3 output was NOT read before the leaderboard's
   * deadline. **INDEPENDENT of `evals_measured`** — the leaderboard can answer (true) and
   * still leave jobs unread.
   *
   * While this is > 0, `evaluated` and EVERY gate-verdict count are FLOORS: those models
   * are indistinguishable from never-evaluated ones. Found by driving the UI 2026-11-03,
   * where the funnel's Evaluated rung moved 25 -> 22 across two cold loads with all four
   * measured flags still true. A count that DECREASES is the tell — an evaluation does
   * not un-complete.
   *
   * Do not render it without `evals_completed_total`.
   */
  evals_unscored?: number;
  /** Denominator for `evals_unscored`. Never publish one without the other. */
  evals_completed_total?: number;
  invocations_measured: boolean;
  approvals_measured: boolean;
  invocations_truncated: boolean;
  invocation_window_hours?: number | null;
  /** WHICH predicate decided in_use. The repo's two predicates disagree by 4 models. */
  invocation_source?: string | null;
  /**
   * How many seconds ago the reads behind this response actually ran. `0` means THIS
   * request measured them. **`null`/absent means UNKNOWN and must never render as 0** —
   * 0 is the one value that claims "now".
   *
   * WHY IT EXISTS, measured 2026-11-12. This endpoint is served from a 600s process
   * cache. A real approval for `amazon.nova-micro-v1:0` landed (HTTP 201 then 200, the
   * request reading back `status: "approved"`) and this response went on reporting
   * `approved: false` and `in_use_unapproved: 9` — which read as a FAILED WRITE.
   * Recreating the backend container returned `approved: true` and
   * `in_use_unapproved: 8` from the same code. A model DECISION write now invalidates
   * the cache, so a non-zero age also means no decision was recorded since that load.
   *
   * The same age is appended to `note` as "Cached Ns ago" once it is >= 2s, so a surface
   * that renders `note` already discloses it.
   */
  cached_age_seconds?: number | null;
  live: boolean;
  source: string;
  note?: string | null;
  regions?: AwsRegionProvenance | null;
}

export const governModelOnboardingApi = {
  get: async (): Promise<AwsModelOnboardingResponse> =>
    (await client.get('/api/v1/govern/models/onboarding')).data,
};

// ─── Govern Evals — live Bedrock evaluation jobs ───
export interface AwsEvaluationJob { job_arn: string; name: string; status: string; application_type: string; task_types: string[]; models: string[]; created_at?: string | null; }
export interface AwsEvaluationJobsResponse { jobs: AwsEvaluationJob[]; total: number; completed: number; in_progress: number; failed: number; model_evals: number; rag_evals: number; live: boolean; source: string; note?: string | null;  regions?: AwsRegionProvenance | null;}

export interface AwsMetricScore { metric: string; mean_score: number; count: number; }
export interface AwsEvalScoresResponse { job_arn: string; job_name: string; application_type: string; metrics: AwsMetricScore[]; records_scored: number; capped: boolean; live: boolean; source: string; note?: string | null; }

// ─── Cross-model leaderboard ───
// `quality_mean` and `safety_mean` are NULLABLE and that is load-bearing: null means the
// bucket was not measured, never zero. For safety, 0 is the BEST possible value, so
// rendering a null as 0 would publish an unmeasured job as perfectly safe.
//
// Rank is `rank_in_group` only. There is no global rank, because jobs span several metric
// sets on different scales (measured: four sets, one running 14-20 rather than 0-1), so
// two jobs in different groups can both legitimately be #1.
export interface AwsComparisonGroup {
  key: string;
  metric_names: string[];
  entry_count: number;
  records_scored_modal?: number | null;
  records_uniform: boolean;
  /** When true, means exceed 1.0 — do NOT render these as percentages. */
  scale_exceeds_unit: boolean;
  unclassified_metrics: string[];
  /** Union of the evaluator models across this group's jobs. Empty = no LLM judge. */
  judge_models?: string[];
  /**
   * false = THE RANK INSIDE THIS GROUP MIXES JUDGES. An LLM-as-a-judge score comes from a
   * second model, so two jobs graded by different judges are not on one scale even when
   * their metric names match. Same shape of disclosure as `records_uniform`. Measured on
   * this account: the 12-metric group holds jobs graded by `amazon.nova-pro-v1:0`, by
   * `anthropic.claude-3-7-sonnet-20250219-v1:0`, and by nothing at all.
   */
  judges_uniform?: boolean;
}
export interface AwsLeaderboardEntry {
  job_name: string;
  models: string[];
  task_types: string[];
  created_at?: string | null;
  metrics: AwsMetricScore[];
  /** null = no quality metric measured. NOT zero. */
  quality_mean?: number | null;
  /** null = no safety metric measured. NOT zero — zero is the best safety value. */
  safety_mean?: number | null;
  quality_metric_count: number;
  safety_metric_count: number;
  /** Metrics deliberately excluded from both means (unknown direction, e.g. Robustness). */
  unclassified_metrics: string[];
  metric_set_key: string;
  /** The model(s) that SCORED this job. Empty is MEASURED (no LLM judge), not missing. */
  judge_models?: string[];
  /** `<count>:<judge>+<judge>`, or `0:` for no judge. Half the drift series identity. */
  judge_key?: string;
  /** 1-based rank WITHIN its comparison group; null when unscored. */
  rank_in_group?: number | null;
  scale_exceeds_unit: boolean;
  records_scored: number;
  capped: boolean;
  /** false = scores UNKNOWN for this job, not clean and not zero. */
  scored: boolean;
  note?: string | null;
}
export interface AwsEvalLeaderboardResponse {
  entries: AwsLeaderboardEntry[];
  total_completed: number;
  scored: number;
  unscored: number;
  comparable_records?: number | null;
  comparable_entries: number;
  groups: AwsComparisonGroup[];
  /** Lower-is-better metrics, declared by the server. Prefer this over a local constant. */
  safety_metric_names: string[];
  higher_is_better_metrics: string[];
  unclassified_metrics: string[];
  capped_at?: number | null;
  live: boolean;
  source: string;
  note?: string | null;
  regions?: AwsRegionProvenance | null;
}

export const governEvalsApi = {

  /**
   * `GET /govern/evals/automation-plan` — stage 1. What the cadence is, and what it costs.
   *
   * READ-ONLY. VIEWER. One `scheduler:GetSchedule` plus one read of the evaluation
   * dataset, so it is cheap enough to fetch on arrival at the Pipeline tab.
   */
  automationPlan: async (): Promise<AwsAutomationPlanResponse> =>
    (await client.get("/api/v1/govern/evals/automation-plan")).data,

  /**
   * `POST /govern/evals/automation-apply` — ENABLE or DISABLE the evaluation cadence.
   *
   * ══════════════════════════════════════════════════════════════════════════════════════
   * BILLABLE ON ENABLE, AND THAT ASYMMETRY IS THE DESIGN
   * ══════════════════════════════════════════════════════════════════════════════════════
   *
   * Every firing bills Bedrock inference per dataset record per model, plus the judge once
   * per metric. DISABLED is the correct default, so enabling is a deliberate act: the
   * server refuses to enable at all while the per-firing cost cannot be estimated, because
   * turning on a recurring bill of unknown size is the worst case here. DISABLING is
   * always safe — it stops spend — and is refused only for the reasons that apply to any
   * write.
   *
   * `dryRun` DEFAULTS TRUE. A caller who forgets the argument writes nothing and gets a
   * refusal that says why.
   *
   * ONE THING WORTH KNOWING ABOUT THE UNDERLYING AWS CALL: `scheduler:UpdateSchedule` is a
   * FULL REPLACEMENT, not a patch — AWS's own reference says an unset optional field is
   * reset to its system default. So sending only a state would DESTROY the cron expression
   * and the target while returning success. The server forwards the whole definition it
   * read back, and refuses when it could not read all of it.
   */
  automationApply: async (
    desiredState: 'ENABLED' | 'DISABLED',
    reason: string,
    dryRun = true,
  ): Promise<AwsAutomationApplyResponse> =>
    (await client.post("/api/v1/govern/evals/automation-apply", {
      desired_state: desiredState,
      reason,
      dry_run: dryRun,
    })).data,
  jobs: async (maxJobs = 100): Promise<AwsEvaluationJobsResponse> =>
    (await client.get("/api/v1/govern/evals/jobs", { params: { max_jobs: maxJobs } })).data,
  // Use job_name for lookup (safer than passing full ARNs with account IDs).
  scores: async (jobName: string): Promise<AwsEvalScoresResponse> =>
    (await client.get("/api/v1/govern/evals/scores", { params: { job_name: jobName } })).data,
  leaderboard: async (maxJobs = 100): Promise<AwsEvalLeaderboardResponse> =>
    (await client.get("/api/v1/govern/evals/leaderboard", { params: { max_jobs: maxJobs } })).data,
};

// ─── Govern Evals — SUBMITTING a job. The one billable button in the module ───
//
// POST /api/v1/govern/evals/jobs?apply=false|true
// Contract: backend/src/models/govern_evals.py (EvalJobSubmitRequest / …Response /
// EvalJobPlanItem / EvalCostEstimate) and api/routes/govern_evals.py.
//
// Bedrock has no dry run: RUNNING THE EVALUATION IS THE SPEND, and it is irreversible.
// `apply` therefore defaults to false server-side, and this client splits the two
// directions into two functions so `plan()` is structurally incapable of billing —
// there is no flag on it to get wrong.
//
// OPERATOR-gated server-side, on BOTH directions (a plan is free but still refused to a
// VIEWER with 403), so the surface must disable the plan path for a VIEWER rather than
// offer a button that fails.

/** Estimated cost of a planned run, with every assumption carried alongside it.
 *
 * `usd` IS A TOTAL OR IT IS NOTHING. It is null whenever any model involved has no
 * published rate, and null means the total is UNKNOWN — never $0.00, and never the
 * priced subtotal wearing the name of a total. The backend comment records the defect
 * this rule exists to prevent: an earlier version froze its running total at $1.65
 * where the priced jobs summed to $5.34.
 *
 * `usd_priced_subset` is the priced jobs ONLY and travels with its own denominator
 * (`priced_jobs` / `total_jobs`). When `usd` is null it is a FLOOR: the real cost is
 * higher by an unknown amount.
 *
 * MEASURED 2026-11-02 against the live endpoint: on a PER-JOB `estimate` the backend
 * leaves `priced_jobs`/`total_jobs` at 0 and `usd_priced_subset` at null — only
 * `total_estimate` populates them. So `0 of 0 priced` is an ABSENT denominator, not a
 * measured zero, and must not be rendered as a coverage figure. See
 * `components/govern/evals/runProbeDerive.ts#pricedCoverage`.
 */
export interface AwsEvalCostEstimate {
  /** null = the TOTAL IS UNKNOWN. Never render as 0, and never swap in the subset. */
  usd?: number | null;
  model_inference_calls: number;
  /** records x metrics, per job. Zero when no judge model is configured. */
  judge_inference_calls: number;
  estimated_input_tokens: number;
  estimated_output_tokens: number;
  /** Non-empty means `usd` is null. These models have no published rate. */
  unpriced_models: string[];
  /** The priced jobs only. A FLOOR when `usd` is null. */
  usd_priced_subset?: number | null;
  priced_jobs: number;
  /** The denominator for `priced_jobs`. 0 means ABSENT, not "no jobs priced". */
  total_jobs: number;
  /** Must be rendered inline, not hidden behind a tooltip: it carries the honest weak
   *  point (output length is unknowable before the run, so the dataset's reference
   *  length is used as a PROXY). */
  assumptions: string[];
}

/** One job that would be — or was — submitted. */
export interface AwsEvalJobPlanItem {
  job_name: string;
  model_id: string;
  judge_model_id?: string | null;
  metric_names: string[];
  dataset_s3_uri: string;
  /** S3 object VersionId, pinned so the run cites immutable bytes. null means the bucket
   *  is unversioned, and a drift series whose dataset can change underneath it is not a
   *  series. */
  dataset_version_id?: string | null;
  /** null = the dataset could not be read to count it. NOT zero. */
  record_count?: number | null;
  estimate?: AwsEvalCostEstimate | null;
  submitted: boolean;
  /** Masked job id; the account id is removed server-side. */
  job_arn?: string | null;
  error?: string | null;
  /** A job of this name already exists, so NOTHING was submitted and nothing was
   *  billed. This is idempotency, not a failure: re-planning is safe. */
  skipped_existing: boolean;
}

export interface AwsEvalJobSubmitRequest {
  /** One job per model. */
  model_ids: string[];
  /** Defaults server-side to GOVERN_EVAL_PROBE_DATASET_S3_URI. */
  dataset_s3_uri?: string | null;
  /** Builtin metric names WITHOUT the `Builtin.` prefix. The metric count is the largest
   *  single cost lever: cost scales with records x metrics. */
  metric_names?: string[] | null;
  judge_model_id?: string | null;
  job_name_prefix?: string;
}

export interface AwsEvalJobSubmitResponse {
  /** FALSE means nothing was submitted and nothing was billed. This is the default. */
  applied: boolean;
  jobs: AwsEvalJobPlanItem[];
  submitted_count: number;
  skipped_count: number;
  failed_count: number;
  total_estimate?: AwsEvalCostEstimate | null;
  /** False means no Bedrock evaluation service role is configured, so an apply is
   *  refused outright. Reported on the PLAN so the refusal is not a surprise at apply
   *  time. */
  role_arn_configured: boolean;
  /** False means the record count and the whole estimate are UNKNOWN. */
  dataset_readable: boolean;
  live: boolean;
  source: string;
  note?: string | null;
}

export const governEvalSubmitApi = {
  /**
   * PLAN ONLY. Free: apply is pinned false and there is no parameter to flip it, so this
   * call cannot bill. Returns the jobs that would be created, the pinned dataset version,
   * and the cost estimate with its assumptions. POST /govern/evals/jobs?apply=false
   */
  plan: async (req: AwsEvalJobSubmitRequest): Promise<AwsEvalJobSubmitResponse> =>
    (await client.post("/api/v1/govern/evals/jobs", req, { params: { apply: false } })).data,
  /**
   * APPLY — THIS SPENDS MONEY AND THE SPEND IS IRREVERSIBLE. Only ever call it with the
   * same request body a `plan()` already answered for, and only after the operator has
   * seen that plan's cost. Idempotent by job name and by a deterministic
   * clientRequestToken, so a retry after a timeout cannot double the bill.
   * POST /govern/evals/jobs?apply=true
   */
  apply: async (req: AwsEvalJobSubmitRequest): Promise<AwsEvalJobSubmitResponse> =>
    (await client.post("/api/v1/govern/evals/jobs", req, { params: { apply: true } })).data,
};

// ─── Model evaluation drift + staleness ───
//
// GET /api/v1/govern/model-drift. Contract: backend/src/models/govern_model_drift.py.
//
// DRIFT NEEDS TWO SCORED RUNS OF THE SAME MODEL ON THE SAME METRIC SET, and measured on
// this account 2026-11-02 almost nothing has them: 139 (model, metric-set) series over
// 134 models, of which 0 are judgeable — 27 hold exactly ONE observation, 3 hold two or
// more that cannot be compared, and 109 models have never been evaluated at all.
//
// SO `drift` IS `null` ON 136 OF 139 ROWS AND THAT IS NOT ZERO DRIFT. A 0.0 for a model
// measured once would say "stable" about something nobody ever re-checked, and it is the
// single most misleading number this feature could emit. The backend makes it
// unrepresentable in two places (`drift_for_series` returns None below two observations;
// `DriftComparisonOut` constrains `observation_count` to `ge=2` and rejects a baseline
// equal to the latest, so the wire format RAISES rather than serialising a one-point
// drift). Read `drift_status` — never infer stability from a missing `drift`.
//
// ROWS ARE KEYED BY (model_id, metric_set_key, JUDGE_KEY), NOT BY MODEL, AND NOT BY THE
// FIRST TWO ALONE — the judge joined the identity on 2026-11-11. `nova-pro` legitimately
// appears three times, and `anthropic.claude-3-7-sonnet-20250219-v1:0` appears TWICE WITH
// THE SAME `metric_set_key`, differing only in `judge_key`. So a React key built from
// (model_id, metric_set_key) now COLLIDES, which React renders as one row where there are
// two — a duplicate-key bug that looks like missing data rather than an error. Use
// `seriesKey()` from modelDriftDerive, which includes the judge, and de-duplicate by
// `model_id` before counting models.
//
// WHY the judge is in the identity: an LLM-as-a-judge score is produced by a SECOND model,
// so swapping it moves every metric independently of the model under test. Measured on
// this account, same metric set: pooled across judges the published `quality_delta` was
// +0.0975 (from a run the model graded ITSELF to one nova-pro graded); judge held
// constant it is -0.0027. The sign flips.
export type DriftStatus =
  | 'measured'
  | 'undecidable'
  | 'unknown_single_observation'
  | 'unknown_never_evaluated';
export type StalenessStatus = 'fresh' | 'stale' | 'never_evaluated' | 'unknown_no_timestamp';
export type MetricDirection = 'higher_is_better' | 'lower_is_better' | 'unknown';

/** POLICY, chosen by an operator. `provenance` must be rendered beside any verdict. */
export interface AwsDriftThresholds {
  quality_drop: number;
  safety_rise: number;
  staleness_days: number;
  record_ratio_tolerance: number;
  min_span_hours: number;
  provenance: string;
  describe: string;
}
export interface AwsEvalObservation {
  job_name: string;
  created_at?: string | null;
  /** null = the job carried no record count, which makes a pair INCOMPARABLE, not equal. */
  records_scored?: number | null;
  /** null = not measured. NEVER zero. */
  quality_mean?: number | null;
  /** null = not measured. NEVER zero — zero is the BEST safety value. */
  safety_mean?: number | null;
  scale_exceeds_unit: boolean;
}
export interface AwsMetricDrift {
  metric: string;
  direction: MetricDirection;
  baseline_mean?: number | null;
  latest_mean?: number | null;
  delta?: number | null;
  /** null = NOT JUDGED (undecidable pair, unknown direction, or a missing mean). */
  regressed?: boolean | null;
  threshold_applied?: number | null;
  note?: string | null;
}
export interface AwsDriftComparison {
  baseline: AwsEvalObservation;
  latest: AwsEvalObservation;
  /** Always >= 2: the backend cannot serialise a comparison below that. */
  observation_count: number;
  span_hours?: number | null;
  span_days?: number | null;
  /** latest - baseline on quality. NEGATIVE is deterioration. */
  quality_delta?: number | null;
  /** latest - baseline on safety. POSITIVE is deterioration — safety is inverted. */
  safety_delta?: number | null;
  /** null = no verdict was reached. A false is a judgement; a null is the absence of one. */
  quality_regressed?: boolean | null;
  safety_regressed?: boolean | null;
  per_metric: AwsMetricDrift[];
  /** false = the two runs' sample sizes differ beyond policy, so the delta is partly noise. */
  records_comparable: boolean;
  record_counts: number[];
  /** false = the runs are not far enough apart to be a trend (one real pair is 0.69s apart). */
  time_separated: boolean;
  scale_exceeds_unit: boolean;
  caveats: string[];
  thresholds_applied: string;
  /**
   * The evaluator model(s) that scored BOTH runs — equal on the two by construction, since
   * the backend refuses a cross-judge pair. Published beside the delta so the method
   * travels with the number. Empty = neither run used an LLM judge (measured, not missing).
   */
  judge_models?: string[];
}
export interface AwsStaleness {
  status: StalenessStatus;
  /** null = never evaluated or no timestamp. A real 0 means EVALUATED TODAY — not falsy. */
  days_since_last_eval?: number | null;
  last_eval_at?: string | null;
  last_eval_job?: string | null;
  /** POLICY horizon this was judged against. */
  horizon_days: number;
  /** null ONLY for a missing timestamp; a never-evaluated model is true. */
  needs_evaluation?: boolean | null;
  note?: string | null;
}
export interface AwsModelDriftRow {
  model_id: string;
  display_name?: string | null;
  /** null for a model with no evaluation at all — there is no set to name. */
  metric_set_key?: string | null;
  /**
   * The JUDGE half of this series' identity: `<count>:<judge>+<judge>`, or `0:` when no
   * evaluator model was used. null ONLY for a model with no evaluation at all, exactly
   * like `metric_set_key` — so `0:` (no judge, measured) stays distinguishable from null
   * (no series). Two rows sharing a `metric_set_key` but differing here are two series ON
   * PURPOSE, not a duplicate.
   */
  judge_key?: string | null;
  /** The evaluator model(s) every observation in this series was scored by. */
  judge_models?: string[];
  /** The whole identity in one sentence, e.g. 'metric set e8431d3f8f2b, scored by X'. */
  series_identity?: string | null;
  metric_names: string[];
  /** 0 or 1 means drift is UNKNOWN, never zero. */
  observation_count: number;
  observations: AwsEvalObservation[];
  drift_status: DriftStatus;
  drift_status_reason?: string | null;
  /** null on every series with fewer than two scored jobs. There is no zero fallback. */
  drift?: AwsDriftComparison | null;
  staleness: AwsStaleness;
  /** null = the invocation read did not answer. NOT "not used". */
  in_use?: boolean | null;
  invocations?: number | null;
  lifecycle?: string | null;
}
export interface AwsDriftTotals {
  models_total: number;
  series_total: number;
  drift_measured: number;
  drift_undecidable: number;
  drift_single_observation: number;
  drift_never_evaluated: number;
  /** null when drift_measured is 0. A 0 here is an all-clear over zero measurements. */
  quality_regressions?: number | null;
  safety_regressions?: number | null;
  /**
   * (model, metric set) groups holding MORE THAN ONE judge, so more than one series.
   * Non-zero means `series_total` is HIGHER than it would be under metric-set-only
   * keying, and the extra rows are single-observation ones — a judge change splitting a
   * pair, not new evaluations appearing. 1 on this account, measured 2026-11-11.
   */
  judge_split_groups?: number;
  models_fresh: number;
  models_stale: number;
  models_never_evaluated: number;
  models_staleness_unknown: number;
}
export interface AwsModelDriftResponse {
  rows: AwsModelDriftRow[];
  totals: AwsDriftTotals;
  thresholds: AwsDriftThresholds;
  /** false makes every row UNKNOWN. */
  evals_measured: boolean;
  /** false means `rows` covers only models with evaluation history — models_total is a FLOOR. */
  population_measured: boolean;
  population_source: string;
  evaluated_at: string;
  live: boolean;
  source: string;
  note?: string | null;
}

export const governModelDriftApi = {
  get: async (): Promise<AwsModelDriftResponse> =>
    (await client.get('/api/v1/govern/model-drift')).data,
};

// ─── Govern Knowledge Bases — live Bedrock KB inventory ───
export interface AwsKnowledgeBaseDataSource { data_source_id: string; name: string; status: string; type: string; updated_at?: string | null; }
export interface AwsKnowledgeBaseSummary { knowledge_base_id: string; name: string; status: string; description?: string | null; embedding_model_arn?: string | null; storage_type?: string | null; created_at?: string | null; updated_at?: string | null; data_source_count: number; data_sources: AwsKnowledgeBaseDataSource[]; }
export interface AwsKnowledgeBasesResponse { knowledge_bases: AwsKnowledgeBaseSummary[]; total: number; active: number; by_storage_type: Record<string, number>; by_embedding_model: Record<string, number>; total_data_sources: number; live: boolean; source: string; note?: string | null;  regions?: AwsRegionProvenance | null;}

export const governKnowledgeBasesApi = {
  list: async (maxKbs = 100): Promise<AwsKnowledgeBasesResponse> =>
    (await client.get("/api/v1/govern/knowledge-bases", { params: { max_kbs: maxKbs } })).data,
};

// ─── Govern Governance Posture — KMS encryption keys + preventive SCPs ───
export interface AwsKmsKey { key_id: string; alias?: string | null; arn?: string | null; manager: string; enabled: boolean; rotation_enabled?: boolean | null; key_spec?: string | null; description?: string | null; creation_date?: string | null; }
export interface AwsKmsInventoryResponse { keys: AwsKmsKey[]; total: number; customer_managed: number; aws_managed: number; with_rotation: number; aliases_total: number; live: boolean; source: string; note?: string | null; }
export const governKmsApi = {
  /** KMS key + alias inventory (encryption-at-rest evidence). GET /governance/kms */
  inventory: async (): Promise<AwsKmsInventoryResponse> =>
    (await client.get("/api/v1/govern/governance/kms")).data,
};

export interface AwsScpPolicy { id: string; name: string; arn?: string | null; description?: string | null; aws_managed: boolean; attached_target_count?: number | null; }
/**
 * Service Control Policies.
 *
 * `truncated` is an EXPLICIT field, not something to infer from `note` prose. Two other
 * surfaces in this module were forced to parse note text to decide whether a count was a
 * floor, and each one's own comment calls that the argument for fixing the endpoint; this
 * is that fix. When it is true, `total` / `custom_count` / `aws_managed_count` are all
 * FLOORS — render them with a `≥` prefix and a `FloorCountBadge`.
 *
 * `target_counts_complete: false` means the per-policy attachment walk ran out of budget or
 * was refused, so some policies carry `attached_target_count: null` = UNKNOWN. Never read a
 * null there as zero: zero targets means an SCP attached to nothing, which is a finding.
 *
 * Both are optional: the frontend can be newer than the backend image it talks to (the
 * backend has no source volume mount here, so a stale container is normal mid-iteration).
 * `undefined` means "this backend does not report it" — degrade to the old behaviour, never
 * to an assumption of completeness.
 */
export interface AwsScpResponse { policies: AwsScpPolicy[]; total: number; aws_managed_count: number; custom_count: number; truncated?: boolean; target_counts_complete?: boolean; live: boolean; source: string; note?: string | null; }
export const governScpApi = {
  /** Service Control Policies (preventive controls). GET /governance/scp */
  policies: async (): Promise<AwsScpResponse> =>
    (await client.get("/api/v1/govern/governance/scp")).data,
};

// ─── Govern AI Estate Inventory — tagged AWS resources supporting the AI estate ───
export interface AwsTaggedResource { arn?: string | null; service: string; resource_type?: string | null; region?: string | null; ai_related: boolean; tags: Record<string, string>; }
export interface AwsResourceInventoryResponse { resources: AwsTaggedResource[]; total: number; by_service: Record<string, number>; ai_related: number; tag_keys: string[]; live: boolean; source: string; note?: string | null; }
export const governInventoryApi = {
  /** Tagged-resource inventory of the AI estate. GET /governance/inventory */
  resources: async (maxResources = 500): Promise<AwsResourceInventoryResponse> =>
    (await client.get("/api/v1/govern/governance/inventory", { params: { max_resources: maxResources } })).data,
};

// ─── Govern Resource Tags — real governed denominator + governance-tag coverage ───
export interface AwsGovernanceTaggedResource { arn?: string | null; service: string; resource_type?: string | null; region?: string | null; has_owner: boolean; has_project: boolean; has_env: boolean; has_scope: boolean; governed: boolean; tags: Record<string, string>; }
export interface AwsGovernanceResourceTagsResponse { resource_types_scanned: string[]; total_ai_resources: number; with_owner: number; with_project: number; with_env: number; with_scope: number; owner_coverage_pct: number; project_coverage_pct: number; env_coverage_pct: number; scope_coverage_pct: number; governance_tagged: number; ungoverned: number; tag_coverage_pct: number; governed_denominator: number; governed_pct: number; by_type: Record<string, number>; tag_keys_observed: string[]; sample_resources: AwsGovernanceTaggedResource[]; live: boolean; source: string; note?: string | null; }

export const governResourceTagsApi = {
  /** Governed denominator + governance-tag coverage of the AI estate. GET /governance/resource-tags */
  coverage: async (maxResources = 1000, maxSamples = 25): Promise<AwsGovernanceResourceTagsResponse> =>
    (await client.get("/api/v1/govern/governance/resource-tags", { params: { max_resources: maxResources, max_samples: maxSamples } })).data,
};

// ─── Region provenance — which regions a merged Govern response actually covered ───
/**
 * Attached to Govern responses that aggregate across the governed-region set.
 *
 * `reachable` + `unreachable` partition `queried`. `degraded` is a SUBSET of
 * `reachable`: those regions answered, but with no live data (service not enabled
 * there, or the role lacks the read), so they contributed nothing to the totals.
 * Without checking `degraded`, an aggregate over three regions where two are dark
 * reads as complete.
 */
export interface AwsRegionProvenance {
  queried: string[];
  reachable: string[];
  unreachable: string[];
  degraded: string[];
  /** Null when there is nothing worth saying (a single complete region). */
  summary?: string | null;
}

/** Declared region coverage of one Govern surface. See backend core/region_scope.py. */
export type AwsRegionScopeKind = 'multi-region' | 'single-region' | 'account-pinned' | 'control-plane';
export interface AwsSurfaceScope { surface: string; prefix: string; scope: AwsRegionScopeKind; meaning: string; }
export interface AwsRegionScopeResponse {
  surfaces: AwsSurfaceScope[];
  by_scope: Partial<Record<AwsRegionScopeKind, string[]>>;
  scope_meanings: Partial<Record<AwsRegionScopeKind, string>>;
  governed_regions: string[];
  default_region: string;
  source: string;
}

// ─── Govern Guardrails — live Bedrock guardrail intervention telemetry ───
export interface AwsGuardrailSummary {
  guardrail_id: string;
  name: string;
  /** Governed region the guardrail is defined in; the merged fleet can hold same-named guardrails from different regions. */
  region?: string | null;
  status: string;
  version: string;
  description?: string | null;
  created_at?: string | null;
  invocations: number;
  /** InvocationsIntervened — any guardrail action, including PII masking that still returned a response. NOT a refusal count. */
  interventions: number;
  /**
   * InvocationsBlocked — refusals only, always <= interventions — or NULL when
   * unmeasured, which is the LIVE state.
   *
   * AWS publishes no InvocationsBlocked series in AWS/Bedrock/Guardrails (measured
   * 2026-11-01, us-east-1: 128 metrics, four names, none of them this one). Do NOT
   * write `blocked ?? 0`: that is what made one surface report 0% blocked while another
   * reported 98.3% from the same payload.
   */
  blocked: number | null;
  intervention_rate_pct: number;
  has_metrics: boolean;
}
export interface AwsGuardrailPolicyBreakdown { policy_type: string; label: string; interventions: number; dimension: string; }
export interface AwsGuardrailTelemetryResponse {
  guardrails: AwsGuardrailSummary[];
  by_policy: AwsGuardrailPolicyBreakdown[];
  total_guardrails: number;
  total_invocations: number;
  total_interventions: number;
  /**
   * Sum of InvocationsBlocked; refusals only, never derived from interventions — or
   * NULL when no guardrail reported the metric, which is the live state. `note` carries
   * the reason. Never subtract interventions from invocations to get an "allowed"
   * count: an intervention includes PII masking that returned a response, so that
   * arithmetic published a 98.3% refusal rate on an estate with no measured refusals.
   */
  total_blocked: number | null;
  intervention_rate_pct: number;
  guardrails_with_metrics: number;
  window_days: number;
  live: boolean;
  source: string;
  note?: string | null;
  regions?: AwsRegionProvenance | null;
}

/** Provenance of the guardrail-template store (DynamoDB), so "no templates" can be told from "table unreachable". */
export interface AwsGuardrailStoreStatus {
  table_name: string;
  /** Where the template table lives (control plane). Overridable with GUARDRAILS_TABLE_REGION. */
  control_region: string;
  /** Where the Bedrock guardrails those templates describe live. Often a different region. */
  governed_region: string;
  reachable: boolean;
  /** Populated only when the table could not be read — says which table and which region. */
  note?: string | null;
}

export const governGuardrailsApi = {
  telemetry: async (days = 30): Promise<AwsGuardrailTelemetryResponse> =>
    (await client.get("/api/v1/govern/guardrails/telemetry", { params: { days } })).data,
  /** Live Bedrock guardrails with policy config (content filters / PII / topics), from
   *  the governed region. Returns the GuardrailTemplate shape the Govern UI renders. */
  list: async (): Promise<GuardrailTemplate[]> =>
    (await client.get("/api/v1/govern/guardrails/list")).data,
};

// ─── Govern Multi-Region — region discovery + governed-region management ───
export interface AwsRegionSignal {
  region: string;
  guardrails: number;
  agent_runtimes: number;
  workload_identities: number;
  gateways: number;
  knowledge_bases: number;
  has_bedrock_activity: boolean;
  resource_total: number;
  governed: boolean;
  reachable: boolean;
  note?: string | null;
}
export interface AwsRegionDiscoveryResponse {
  regions: AwsRegionSignal[];
  governed_regions: string[];
  discovered_ungoverned: string[];
  regions_scanned: number;
  live: boolean;
  source: string;
  note?: string | null;
}
export interface AwsGovernedRegionsResponse { regions: string[]; default_region: string; source: string; }

export const governRegionsApi = {
  discovery: async (): Promise<AwsRegionDiscoveryResponse> =>
    (await client.get("/api/v1/govern/regions/discovery")).data,
  governed: async (): Promise<AwsGovernedRegionsResponse> =>
    (await client.get("/api/v1/govern/regions/governed")).data,
  govern: async (regions: string[], mode: "add" | "replace" = "add"): Promise<AwsGovernedRegionsResponse> =>
    (await client.post("/api/v1/govern/regions/govern", { regions, mode })).data,
  /** Declared region coverage per Govern surface — so a panel can say whether its
   *  numbers cover the governed set, one region, or the whole account. */
  scope: async (): Promise<AwsRegionScopeResponse> =>
    (await client.get("/api/v1/govern/regions/scope")).data,
};

// ─── Govern Invocation Safety — live runtime telemetry from Bedrock invocation logs ───
export interface AwsStopReasonCount { reason: string; count: number; }
/** `guardrail_intervened` is nullable on BOTH rollups: `calls` is read from a top-level
 *  log field and survives content delivery being switched off, while the intervention
 *  column is parsed out of the output body and does not. A row can therefore carry a
 *  real call count beside an unmeasured intervention count. */
export interface AwsModelInvocationRollup { model_id: string; calls: number; guardrail_intervened: number | null; }
export interface AwsInvocationDailyPoint { date: string; calls: number; guardrail_intervened: number | null; }
export interface AwsInvocationSafetyResponse {
  window_days: number; total_calls: number;
  /** The intervention numerator, denominator and rate. All three are `null` when
   *  `stopReason` is not in the log records (content delivery off) or when the logging
   *  configuration could not be read. `intervention_rate_pct` must NEVER be rendered as
   *  0% from a null — that is an affirmative safety claim. A measured `0` is real and
   *  must still render. */
  completion_calls: number | null; guardrail_intervened: number | null;
  intervention_rate_pct: number | null;
  /** `false` is the measured reason the three fields above are null. */
  content_bodies_logged?: boolean | null;
  stop_reasons: AwsStopReasonCount[]; by_model: AwsModelInvocationRollup[];
  trend: AwsInvocationDailyPoint[];
  /** THESE TWO ARE NULLABLE AND THE NULL IS THE POINT. CloudWatch Logs Insights omits
   *  the `sum()` column from the result row entirely when no record in the window
   *  carried the field — which is what an embedding-only log group produces, since
   *  embeddings emit no `output.outputTokenCount`. `null` therefore means UNMEASURED.
   *  A measured `0` still arrives as `0` and must render as `0`: a window of
   *  guardrail-blocked calls genuinely consumes no tokens. So test `!= null`, never
   *  truthiness, and never call `.toLocaleString()` without the guard. */
  input_tokens: number | null; output_tokens: number | null;
  /** Governed regions that reported a token sum, on a multi-region merge. Fewer than
   *  `regions.measured` means the token totals above are a FLOOR. `null` on an
   *  unmerged single-region response. */
  tokens_measured_regions?: number | null;
  log_group?: string | null; logging_enabled: boolean; live: boolean; source: string; note?: string | null;
  regions?: AwsRegionProvenance | null;
}

// Per-invocation records — METADATA ONLY (never prompt/response content, by design).
export interface AwsInvocationRecord {
  timestamp: string;
  model_id: string;
  region?: string | null;
  operation?: string | null;
  stop_reason?: string | null;
  input_tokens?: number | null;
  output_tokens?: number | null;
  guardrail_intervened: boolean;
  guardrail_action?: string | null;
}
export interface AwsInvocationRecordsResponse {
  window_days: number;
  records: AwsInvocationRecord[];
  count: number;
  truncated: boolean;
  log_group?: string | null;
  logging_enabled: boolean;
  live: boolean;
  source: string;
  note?: string | null;
  regions?: AwsRegionProvenance | null;
}

export const governInvocationSafetyApi = {
  telemetry: async (days = 7): Promise<AwsInvocationSafetyResponse> =>
    (await client.get("/api/v1/govern/invocation-safety/telemetry", { params: { days } })).data,
  /** Per-invocation metadata rows (no prompt/response content). GET /invocation-safety/invocations */
  invocations: async (days = 7, limit = 100): Promise<AwsInvocationRecordsResponse> =>
    (await client.get("/api/v1/govern/invocation-safety/invocations", { params: { days, limit } })).data,
};

// ─── Govern Risk Posture — live Security Hub findings ───
export interface AwsSecurityFinding { id: string; title: string; severity: string; product: string; compliance_status?: string | null; resource_type?: string | null; updated_at?: string | null; }
export interface AwsSeverityCount { severity: string; count: number; }
export interface AwsRiskPostureResponse { by_severity: AwsSeverityCount[]; top_findings: AwsSecurityFinding[]; total: number; critical: number; high: number; live: boolean; source: string; note?: string | null;  scanned: number; truncated: boolean; regions?: AwsRegionProvenance | null;}

export const governRiskPostureApi = {
  securityHub: async (scan = 200): Promise<AwsRiskPostureResponse> =>
    (await client.get("/api/v1/govern/risk-posture/security-hub", { params: { scan } })).data,
};

// ─── Govern Trail — live CloudTrail AI-service activity ───
export interface AwsTrailEvent { event_id: string; event_name: string; event_source: string; event_time?: string | null; username?: string | null; error_code?: string | null; }
export interface AwsTrailResponse { events: AwsTrailEvent[]; total: number; by_source: Record<string, number>; errors: number; window_hours: number; live: boolean; source: string; note?: string | null; }

export interface AwsAiCaller { identity: string; event_count: number; sources: string[]; top_actions: string[]; last_seen?: string | null;
  /** True = matched a governed agent; false = measurably not; NULL = nobody classified it.
   *  null is the only value the backend currently produces - no recognition logic exists. */
  recognized: boolean | null; }
export interface AwsAiCallersResponse { callers: AwsAiCaller[]; total_callers: number; /** NULL means NO CLASSIFICATION WAS PERFORMED, never 0 and never inferred from
   *  total_callers. The old backend published len(callers) here, so this field was
   *  identical to the total on every response while rendering as an amber finding. */
  unrecognized: number | null; window_hours: number; live: boolean; source: string; note?: string | null; }

export const governTrailApi = {
  aiActivity: async (hours = 24): Promise<AwsTrailResponse> =>
    (await client.get("/api/v1/govern/trail/ai-activity", { params: { hours } })).data,
  aiCallers: async (hours = 168): Promise<AwsAiCallersResponse> =>
    (await client.get("/api/v1/govern/trail/ai-callers", { params: { hours } })).data,
};

// ─── Govern CloudTrail Lake — long-window AI-activity denominators (aggregates only) ───
export interface AwsCtLakeActionCount { event_source: string; event_name: string; count: number; }
export interface AwsCtLakePrincipalCount { principal: string; count: number; }
export interface AwsCtLakeDayCount { date: string; count: number; }
export interface AwsCtLakeAiActivityResponse { window_days: number; total_events: number; distinct_actions: number; distinct_principals: number; active_days: number; by_action: AwsCtLakeActionCount[]; by_principal: AwsCtLakePrincipalCount[]; by_day: AwsCtLakeDayCount[]; store_name?: string | null; mb_scanned?: number | null; live: boolean; source: string; note?: string | null; cost_note?: string | null; }

export const governCtLakeApi = {
  /** Aggregate long-window AI-activity denominators from CloudTrail Lake. GET /govern/ctlake/ai-activity */
  aiActivity: async (days = 30): Promise<AwsCtLakeAiActivityResponse> =>
    (await client.get("/api/v1/govern/ctlake/ai-activity", { params: { days } })).data,
};

// ─── Govern AgentCore — real deployed agents (Bedrock + AgentCore) + posture ───
/** `arn` is account-masked by the backend (mask_account_id) and is null for classic
 *  Bedrock Agents — only AgentCore runtimes carry an agentRuntimeArn. */
export interface AwsDiscoveredAgent {
  id: string;
  name: string;
  status: string;
  platform: string;
  version?: string | null;
  updated_at?: string | null;
  arn?: string | null;
  /**
   * The agent's own description, verbatim from AWS (ListAgents
   * `agentSummaries[].description` / ListAgentRuntimes `agentRuntimes[].description`).
   * Free — both list calls already return it — but only present when the agent was created
   * with one: 13 of 36 on the reference account. null/absent means AWS holds no description,
   * which must render as absent rather than as a generated sentence.
   *
   * Note: ListAgents does NOT return `guardrailConfiguration` (0 of 7 summaries carried it
   * when measured), so an agent's guardrail binding is not available from the list call and
   * would need a per-agent GetAgent.
   */
  description?: string | null;
}
export interface AwsDiscoveredAgentsResponse { agents: AwsDiscoveredAgent[]; total: number; bedrock_agents: number; agentcore_runtimes: number; live: boolean; source: string; note?: string | null;  regions?: AwsRegionProvenance | null;}
export interface AwsPostureResource { name: string; status?: string | null; updated_at?: string | null; }
export interface AwsPostureCategory { key: string; label: string; total: number; ready: number; items: AwsPostureResource[]; live: boolean; note?: string | null; }
/**
 * AgentCore control-plane posture.
 *
 * `live` is a FLOOR, not a completeness claim: the backend sets it when at least one
 * of the six category list calls answered. Rendering a "Live" badge off it alone is
 * what let five denials out of six disappear into an OR. Read
 * `categories_measured` / `categories_total` alongside it and render the fraction.
 *
 * Both counts are optional because a frontend can be newer than the backend image it
 * talks to (this repo's backend has no source volume mount, so a stale container is
 * normal mid-iteration). `undefined` means "this backend does not report the split" —
 * degrade to a plain count of the categories that came back live, never assume full
 * coverage.
 */
export interface AwsAgentCorePostureResponse { categories: AwsPostureCategory[]; live: boolean; categories_measured?: number; categories_total?: number; source: string; note?: string | null; }

/**
 * Per-runtime AgentCore metrics from CloudWatch `AWS/Bedrock-AgentCore`.
 *
 * Every metric is `number | null`, matching `AgentRuntimeMetric` on the backend. `null` means
 * "the series was queried and CloudWatch returned no datapoints"; `0` means "measured, and it is
 * zero". The collector used to coerce the first case into `0.0`, which rendered as a measured zero
 * — and for `errors` as a reassuring one.
 *
 * Consumers MUST test `typeof x === 'number'`, never truthiness: a measured `0` is falsy. And never
 * sum these with `+` without a guard — `0 + null === 0` in JS, so a reducer silently reports an
 * unmeasured runtime as a measured zero and dilutes the fleet total.
 */
export interface AwsAgentRuntimeMetric {
  runtime_name: string;
  invocations: number | null;
  avg_latency_ms: number | null;
  errors: number | null;
  sessions: number | null;
}
export interface AwsAgentRuntimeMetricsResponse { by_agent: AwsAgentRuntimeMetric[]; window_days: number; live: boolean; source: string; note?: string | null; }

export interface AwsResourceUsageMetric {
  // Correct backend (ResourceUsageMetric) field names:
  service?: string;
  resource?: string;
  name?: string;
  cpu_vcpu_hours: number;
  memory_gb_hours: number;
  window_days?: number;
  // Deprecated (never emitted by the backend; kept optional so unmigrated readers still compile):
  resource_arn?: string;
  agent_name?: string;
  endpoint_name?: string;
}

export interface AwsResourceUsageResponse {
  by_resource: AwsResourceUsageMetric[];
  total_cpu_vcpu_hours: number;
  total_memory_gb_hours: number;
  window_days: number;
  live: boolean;
  source: string;
  note?: string | null;
}

export interface AwsGatewayMetric {
  // Correct backend (GatewayMetric) field names:
  name?: string | null;
  operation?: string;
  protocol?: string | null;
  method?: string | null;
  resource?: string | null;
  invocations: number;
  throttles: number;
  system_errors: number;
  user_errors: number;
  target_type_count?: number;
  latency_avg_ms?: number;
  latency_p50_ms?: number;
  latency_p90_ms?: number;
  latency_p99_ms?: number;
  duration_avg_ms?: number;
  duration_p50_ms?: number;
  duration_p90_ms?: number;
  duration_p99_ms?: number;
  target_execution_time_avg_ms?: number;
  target_execution_time_p50_ms?: number;
  target_execution_time_p90_ms?: number;
  target_execution_time_p99_ms?: number;
  // Deprecated aliases (never emitted by the backend; kept optional to avoid breaking unmigrated readers):
  gateway_id?: string;
  gateway_name?: string;
  avg_latency_ms?: number;
  p99_latency_ms?: number;
  avg_duration_ms?: number;
  avg_target_execution_ms?: number;
}

export interface AwsGatewayMetricsResponse {
  by_gateway: AwsGatewayMetric[];
  total_invocations: number;
  total_errors: number;
  window_days: number;
  live: boolean;
  source: string;
  note?: string | null;
}

export interface AwsMemoryMetric {
  // Correct backend (MemoryMetric) field names:
  name?: string | null;
  invocations: number;
  latency_avg_ms?: number;
  latency_p50_ms?: number;
  latency_p90_ms?: number;
  latency_p99_ms?: number;
  system_errors: number;
  user_errors: number;
  creation_count: number;
  // Deprecated aliases (never emitted by the backend):
  memory_id?: string;
  avg_latency_ms?: number;
}

export interface AwsMemoryMetricsResponse {
  by_memory: AwsMemoryMetric[];
  total_invocations: number;
  window_days: number;
  live: boolean;
  source: string;
  note?: string | null;
}

export interface AwsAgentTrace {
  trace_id: string;
  span_id: string;
  operation_name: string;
  agent_id: string;
  endpoint_name: string;
  session_id: string;
  latency_ms: number;
  error_type?: string | null;
  timestamp: string;
  request_id: string;
  /**
   * The span this one is a child of, from the record's own `parentSpanId`.
   * Absent/null means the record genuinely carried NO parent — it is a root span.
   * It never means "unknown".
   *
   * A value that is not itself a `span_id` in the same response means the parent was
   * not returned (outside the window, outside the log groups read, or past the row
   * limit). Such a span must render as its own root with that stated — reparenting it
   * would invent an edge that the trace does not contain.
   */
  parent_span_id?: string | null;
  /**
   * OTel span kind: SERVER | CLIENT | INTERNAL | PRODUCER | CONSUMER. Left open as
   * `string` because the vocabulary is OTel's, not ours, and an unrecognised kind must
   * render raw rather than be mapped onto a known one.
   */
  span_kind?: string | null;
  /**
   * The TOOL this span executed, for a span that executed one — derived by the backend
   * from the `execute_tool <name>` span name the Strands framework emits.
   *
   * null/undefined means this span is NOT a tool execution. Deliberately not set for the
   * AWS SDK spans that sit one level BELOW a tool span (`KMS.ListKeys`,
   * `Bedrock Agent Runtime.Retrieve`) — those are what the tool went on to do, and
   * labelling them too would render one tool invocation as two.
   */
  tool_name?: string | null;
  /**
   * `gen_ai.usage.input_tokens` off the span.
   *
   * null/undefined means THE SPAN REPORTED NO TOKEN COUNT. Never render or sum it as 0:
   * `?? 0` here turns "not reported" into a measured zero, and a column summed that way
   * shows a total that looks measured and is not. Test `!= null`, not truthiness — a
   * genuine 0 is falsy and is a real measurement.
   */
  input_tokens?: number | null;
  /** `gen_ai.usage.output_tokens`. null means not reported, never zero — see above. */
  output_tokens?: number | null;
  /**
   * Prompt-cache READ tokens, parsed from either spelling in live use
   * (`cache_read.input_tokens` or `cache_read_input_tokens`).
   *
   * null means not reported; `0` is a measurement. Measured on the governed fleet: 13 of
   * 332 spans carry cache attributes and every value is ZERO — caching is instrumented
   * and unused. So a measured 0 is the expected value here, and rendering it as
   * "no cache data" would misstate it.
   */
  cache_read_tokens?: number | null;
  /**
   * Prompt-cache WRITE tokens (`cache_creation.input_tokens` or
   * `cache_write_input_tokens`). null means not reported, never zero.
   */
  cache_write_tokens?: number | null;
  /**
   * `gen_ai.request.model` — the model id the span asked for. Read this rather than
   * parsing `operation_name`: measured live, half the model spans are named just `chat`
   * and carry the model only in this attribute. null means the span named no model, which
   * is normal for every span that is not a model call.
   */
  request_model?: string | null;
  /** Which span log group the row came from (shared `aws/spans` vs the runtime's own). */
  log_group?: string | null;
  resource_arn?: string | null;
}

/**
 * Per-kind span log-group read outcome. `read` is the ONLY value under which that
 * kind's `spans_found` is a measurement; under every other value the kind contributed
 * nothing KNOWN, which is not the same as contributing zero.
 *
 * Mirrors the `SPAN_GROUPS_*` constants in backend models/govern_agentcore.py.
 */
export type SpanLogGroupStatus =
  | 'read'
  | 'denied'
  | 'absent'
  | 'incomplete'
  | 'error'
  | 'none-to-read'
  | 'not-discovered';

/** What one KIND of span log group (`shared` | `per-runtime`) contributed. */
export interface SpanLogGroupLeg {
  kind: string;
  /** Widened with `string` so a new backend status renders raw instead of being coerced. */
  status: SpanLogGroupStatus | string;
  groups_queried: number;
  groups_skipped: number;
  /** null means discovery did not complete, so how many exist is UNKNOWN (not zero). */
  groups_discovered?: number | null;
  error_code?: string | null;
  /** null (never 0) whenever `status !== 'read'`: an unread group set measured nothing. */
  spans_found?: number | null;
}

/** Which span log groups an answer actually covers — the auditor-facing disclosure. */
export interface SpanLogGroupCoverage {
  legs: SpanLogGroupLeg[];
  groups_queried: number;
  groups_skipped: number;
  /** The AWS per-query log-group limit applied (StartQuery accepts up to 50). */
  group_limit: number;
  /** True only when every span log group that exists was queried AND read. */
  complete: boolean;
}

/**
 * The trace `source` vocabulary. Each value is a DIFFERENT fact, and the falsy ones are
 * not interchangeable: `empty-window` is a measured absence, `query-incomplete` and
 * `unavailable-fallback` are unknowns, and `partial-coverage` means a zero is not a
 * measurement at all because part of the estate was never read.
 *
 * Mirrors the `TRACE_SOURCE_*` constants in backend models/govern_agentcore.py.
 */
export type AgentTraceSource =
  | 'cloudwatch-logs-insights'
  | 'cloudwatch-logs-insights-partial'
  | 'empty-window'
  | 'partial-coverage'
  | 'query-incomplete'
  | 'unavailable-fallback';

export interface AwsAgentTracesResponse {
  traces: AwsAgentTrace[];
  total_count: number;
  window_days: number;
  live: boolean;
  /** Widened with `string` so an unrecognised source renders raw, never as a known one. */
  source: AgentTraceSource | string;
  note?: string | null;
  /**
   * Which span log groups this answer covers. `undefined`/null means coverage was NOT
   * computed (the fetch failed before the sweep was planned) — NOT that it was complete.
   */
  coverage?: SpanLogGroupCoverage | null;
  /**
   * True only when a query COMPLETED over this window AND over every span log group that
   * exists. With `window_queried === false` an empty list measures nothing at all.
   */
  window_queried?: boolean;
  /**
   * Newest event timestamp across the groups that were read. null means that question was
   * not answered — it does not mean there is no newer data.
   */
  latest_span_at?: string | null;
}

/**
 * One AgentCore runtime session, rolled up from its spans.
 *
 * WHY THERE IS NO SINGLE `total_tokens`. Token counts NEST. Measured live on 2026-10-30
 * across 10 sessions: summing `input_tokens` over every span gives 111,648 for traffic
 * that consumed 37,216 — exactly 3×, because the framework span reports the
 * whole-invocation total and the INTERNAL `chat` wrapper duplicates the CLIENT span under
 * it. The backend therefore sums ONE layer (`model_*`) and carries the framework's own
 * figure separately (`framework_reported_input_tokens`) as an independent cross-check.
 * Do not add them together, and do not display either as "the" total without
 * `token_totals_agree` and the `spans_reporting_tokens` / `model_call_count` coverage.
 */
export interface AwsAgentSession {
  session_id: string;
  /** Every agent that emitted a span. More than one is the cross-agent hop case. */
  agent_ids: string[];
  trace_count: number;
  span_count: number;
  /** Earliest span IN THE RETURNED SET — a ceiling on the real start, not the start. */
  started_at?: string | null;
  /** Latest span in the returned set — a floor, for the same reason. */
  ended_at?: string | null;
  /**
   * Longest ROOT span duration. null means no root span was returned, which is NOT a
   * zero-duration session. Never sum child latencies as a substitute: children run inside
   * their parents, so the total would exceed real elapsed time.
   */
  root_latency_ms?: number | null;
  /** CLIENT spans naming a model — the requests that actually left the process. */
  model_call_count: number;
  /**
   * Summed over the CLIENT model spans only. null means no model span reported a count,
   * which differs from a session that consumed zero. Test `!= null`, not truthiness.
   */
  model_input_tokens?: number | null;
  model_output_tokens?: number | null;
  /**
   * How many of `model_call_count` carried token attributes. Equal means the sums above
   * are complete; lower means they are a FLOOR and must not be shown as a total.
   */
  spans_reporting_tokens: number;
  /** The framework span's own whole-invocation figure. An independent second measurement. */
  framework_reported_input_tokens?: number | null;
  /**
   * Whether the summed and framework totals match. null when either is missing, so it can
   * never be read as agreement. false is a real signal — usually a truncated session — and
   * must be surfaced, not smoothed.
   */
  token_totals_agree?: boolean | null;
  /**
   * USD for this session's measured model tokens, priced per span off that span's own
   * model through the backend's single rate table.
   *
   * `null` means NOTHING was priceable (no model span, or no rate for the models used) —
   * it never means free. `0` means a measured zero, which is a real result. Always read
   * `cost_is_floor` and `cost_rate_provenance` before displaying this, and never render it
   * as a billed amount: it is tokens x a rate card, not Cost Explorer.
   */
  estimated_cost_usd?: number | null;
  /**
   * `'verified'` only when every rate used traces to a named AWS source; `'best_known'`
   * when any one does not. Pessimistic by design — one unverifiable rate makes the whole
   * total an estimate. A `best_known` figure MUST be labelled an estimate in the UI.
   */
  cost_rate_provenance?: 'verified' | 'best_known' | string | null;
  /**
   * True when the cost UNDERSTATES what the session cost — a priced leg had no measured
   * token count, or some model calls reported no tokens. Never render a floor as a total.
   */
  cost_is_floor: boolean;
  /**
   * Models called for which the rate table has no entry. Non-empty means the cost omits
   * real measured usage, so the figure is incomplete in a way the number cannot show.
   */
  unpriced_model_ids: string[];
  /** Tool CALLS, so the same tool twice counts twice. */
  tool_invocations: number;
  tool_names: string[];
  /** Spans whose OTel status reported failure. 0 here is a measured zero. */
  error_count: number;
  /**
   * DescribeLogStreams prefixes for this session's runtime logs, to try IN ORDER.
   * Two formats coexist in one log group (verified live): the modern
   * `runtime-logs-<session>` comes first because it is what current invocations produce,
   * and the legacy `<YYYY/MM/DD>/[runtime-logs-<session>]<uuid>` follows. Building only
   * the legacy form — the one this codebase used to document — matched zero streams for
   * every live session.
   */
  log_stream_prefixes: string[];
}

/**
 * Sessions rolled up from the same spans `/traces` returns — no extra AWS call, so the two
 * views can never disagree about a window. Every honesty field is passed through from the
 * trace fetch rather than recomputed: a rollup of a partial read is a partial rollup.
 */
export interface AwsAgentSessionsResponse {
  sessions: AwsAgentSession[];
  total_count: number;
  window_days: number;
  live: boolean;
  source: AgentTraceSource | string;
  note?: string | null;
  coverage?: SpanLogGroupCoverage | null;
  window_queried?: boolean;
  /** How many spans the rollup read — the denominator for everything above. */
  spans_considered: number;
  /**
   * Spans carrying no session id: counted and EXCLUDED, never grouped under "". Non-zero
   * means the session view is missing activity the trace view still shows.
   */
  spans_without_session: number;
  /**
   * True when the span query hit its row limit, so at least one session is incomplete and
   * every count and sum is a floor. Distinct from `coverage.complete`, which is about
   * which log GROUPS were read.
   */
  truncated: boolean;
}

/**
 * Where one agent's measured usage sits against its configured ceiling.
 *
 * `'unconfigured'` is deliberately NOT a pass — the agent has not been assessed, which is
 * a different fact from being measured within a limit. `'unmeasured'` is not zero usage.
 */
export type CeilingStatus =
  | 'unconfigured'
  | 'unmeasured'
  | 'ok'
  | 'warn'
  | 'critical'
  | 'breached';

/**
 * One agent against its ceilings.
 *
 * THE ASYMMETRY THIS CARRIES. Measured usage is a FLOOR whenever token coverage is partial
 * or the span query was truncated. A floor can PROVE a breach (the real figure can only be
 * higher) but can NEVER prove compliance. So `token_status === 'ok'` is not a compliance
 * statement on its own — read `token_claim_is_sound`, which already combines the status
 * with the completeness of the measurement. Do not recombine those flags yourself.
 */
export interface AwsAgentCeilingRow {
  agent_id: string;
  session_count: number;
  measured_input_tokens?: number | null;
  measured_output_tokens?: number | null;
  /** Tokens x rate card, not billed spend. */
  measured_cost_usd?: number | null;
  /** True only when every session had complete coverage AND the span read was not truncated. */
  measurement_is_complete: boolean;
  /** The configured DAILY ceiling scaled to the requested window. null = unconfigured. */
  token_ceiling?: number | null;
  token_status: CeilingStatus | string;
  /** measured / ceiling, unclamped — a 4x overspend reads as 4. */
  token_fraction?: number | null;
  /** Whether `token_status` may be presented as a statement about reality. */
  token_claim_is_sound: boolean;
  token_note: string;
  cost_ceiling?: number | null;
  cost_status: CeilingStatus | string;
  cost_fraction?: number | null;
  cost_claim_is_sound: boolean;
  cost_note: string;
}

/**
 * Per-agent usage against ceilings, plus an honest statement of what can enforce them.
 *
 * `enforcement_available` is the field that stops this reading as a control it is not. It
 * is false for the AgentCore fleet: those agents call bedrock-runtime directly, so no
 * gateway sees the call, and Bedrock has no per-agent cap of its own. These are alerting
 * thresholds, not limits.
 */
export interface AwsTokenCeilingsResponse {
  rows: AwsAgentCeilingRow[];
  window_days: number;
  live: boolean;
  source: string;
  note?: string | null;
  window_queried?: boolean;
  /** The span query hit its row limit, so every measured figure here is a floor. */
  truncated: boolean;
  agents_with_ceilings: number;
  /** Agents with measured usage and NO ceiling — unassessed, not compliant. */
  agents_without_ceilings: number;
  breached: number;
  enforcement_available: boolean;
  enforcement_note: string;
}

/** One proposed CloudWatch alarm, with what it cannot tell you attached. */
export interface AwsCeilingAlarmSpec {
  name: string;
  kind: string;
  band: string;
  namespace: string;
  metric_name: string;
  threshold: number;
  /** A model id or agent name; null for an account-wide alarm. */
  subject?: string | null;
  /**
   * What this alarm CANNOT tell you — rendered before approval, never after. Every kind
   * here has a real limit: a token alarm cannot name an agent, an invocation alarm is a
   * rate tripwire rather than a budget, a quota alarm rests on an approximate metric.
   */
  limitation: string;
  /** The metric has no series in the account, so the alarm would sit in INSUFFICIENT_DATA. */
  metric_has_no_data: boolean;
}

/**
 * What an alarm run would do, or did.
 *
 * `dry_run` is the field to read first: the same shape comes back either way, and
 * `applied` is the only evidence that anything was written.
 */
export interface AwsCeilingAlarmPlanResponse {
  dry_run: boolean;
  /** Alarms actually written. Empty on a dry run, by construction. */
  applied: string[];
  /** Per-alarm failures as `name: code`. A partial apply is a real outcome, not a rollback. */
  apply_errors: string[];
  to_create: string[];
  /**
   * Alarms that exist with a different threshold, comparison or period. Kept apart from
   * `to_create` because a create is additive while an update changes when an existing
   * alarm fires.
   */
  to_update: string[];
  unchanged: string[];
  /**
   * AVA-owned alarms for subjects no longer in the window. Named, never auto-deleted — a
   * subject can be absent through idleness, and deleting its alarm would remove the
   * control evidence exactly when it went quiet.
   */
  orphaned: string[];
  specs: AwsCeilingAlarmSpec[];
  /** Subjects skipped for want of a configured ceiling, each naming its variable. */
  subjects_without_ceilings: string[];
  existing_ai_alarms: number;
  window_days: number;
  live: boolean;
  source: string;
  note?: string | null;
}

// ─── Detailed AgentCore Resource Lists ───
export interface AwsGateway {
  gateway_id: string;
  name: string;
  status: string;
  description?: string | null;
  protocol_type?: string | null;
  authorization_type?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
}

export interface AwsGatewaysListResponse {
  gateways: AwsGateway[];
  total: number;
  live: boolean;
  source: string;
  note?: string | null;
  regions?: AwsRegionProvenance | null;
}

export interface AwsGatewayTarget {
  target_id: string;
  gateway_id: string;
  name: string;
  status: string;
  target_type?: string | null;
  description?: string | null;
  endpoint_url?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
}

export interface AwsGatewayTargetsListResponse {
  targets: AwsGatewayTarget[];
  total: number;
  live: boolean;
  source: string;
  note?: string | null;
  regions?: AwsRegionProvenance | null;
}

/** Backend: `PolicyEnginePolicySummary` in `models/govern_agentcore.py:779`. */
export interface AwsPolicyEnginePolicySummary {
  policy_id: string;
  name: string;
  /** RESOURCE lifecycle: CREATING | ACTIVE | UPDATING | DELETING | *_FAILED. */
  status?: string | null;
  /**
   * `ACTIVE` (a deny is returned to the caller) or `LOG_ONLY` (the decision is logged and
   * the request proceeds). `null` means AWS did not report it — UNKNOWN, and specifically
   * NOT "not enforcing". Do not fall through to a reassuring reading of `null` here.
   */
  enforcement_mode?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
}

/** Backend: `PolicyEngine` in `models/govern_agentcore.py:814`. */
export interface AwsPolicyEngine {
  policy_engine_id: string;
  name: string;
  /** ENGINE lifecycle, NOT an enforcement claim. */
  status: string;
  description?: string | null;
  policy_store_id?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  /**
   * Empty WITH `policies_read: false` means the read did not happen — not that the engine
   * is empty. Those are different facts and the pair is what distinguishes them.
   */
  policies: AwsPolicyEnginePolicySummary[];
  /** `false` makes every count below `null`. */
  policies_read: boolean;
  /** `null` when `policies_read` is false. THE NULL IS THE POINT: not a measured zero. */
  policy_count: number | null;
  /** Policies at enforcementMode ACTIVE. `null` when unread, never `0`. */
  enforcing_policy_count: number | null;
  /** `null` when unread. */
  log_only_policy_count: number | null;
  /**
   * Policies whose mode AWS did not report. Kept SEPARATE so they are never folded into
   * either side of the enforcing/log-only split. `null` when unread.
   */
  unknown_mode_policy_count: number | null;
  /** TRUNCATION, per engine: the counts above are floors. */
  policies_truncated: boolean;
}

/** Backend: `PolicyEnginesListResponse` in `models/govern_agentcore.py:887`. */
export interface AwsPolicyEnginesListResponse {
  policy_engines: AwsPolicyEngine[];
  total: number;
  /**
   * `null` when no engine's policies could be read at all — never `0`, which would assert
   * an estate with no policies in it. THE NULL IS THE POINT.
   */
  total_policies: number | null;
  /**
   * A CAPABILITY of the policies, NOT evidence that any request was evaluated. `null`
   * when unread.
   */
  total_enforcing_policies: number | null;
  /**
   * The MEASURED half of the pair: engines that actually contributed a counted policy
   * population to the totals above. `engines_with_read_policies +
   * engines_with_unread_policies === total`, so the totals' denominator is stated rather
   * than inferred. Optional only because a backend older than this bundle omits it.
   */
  engines_with_read_policies?: number;
  /** TRUNCATION: when non-zero, every total above is a FLOOR. */
  engines_with_unread_policies: number;
  live: boolean;
  source: string;
  note?: string | null;
  regions?: AwsRegionProvenance | null;
}

export interface AwsWorkloadIdentity {
  name: string;
  workload_identity_id?: string | null;
  description?: string | null;
  created_at?: string | null;
  // OAuth2 return-URL allow-list from GetWorkloadIdentity (NOT IAM resource scoping —
  // agent resource permissions are governed by the agent's IAM execution role).
  oauth2_return_urls?: string[] | null;
  allowed_resources?: string[] | null;
}

export interface AwsWorkloadIdentitiesListResponse {
  workload_identities: AwsWorkloadIdentity[];
  total: number;
  live: boolean;
  source: string;
  note?: string | null;
  regions?: AwsRegionProvenance | null;
}

export const governAgentCoreApi = {
  agents: async (): Promise<AwsDiscoveredAgentsResponse> =>
    (await client.get("/api/v1/govern/agentcore/agents")).data,
  posture: async (): Promise<AwsAgentCorePostureResponse> =>
    (await client.get("/api/v1/govern/agentcore/posture")).data,
  agentMetrics: async (days = 7): Promise<AwsAgentRuntimeMetricsResponse> =>
    (await client.get("/api/v1/govern/agentcore/agent-metrics", { params: { days } })).data,
  resourceUsage: async (days = 7): Promise<AwsResourceUsageResponse> =>
    (await client.get(`/api/v1/govern/agentcore/resource-usage?days=${days}`)).data,
  gatewayMetrics: async (days = 7): Promise<AwsGatewayMetricsResponse> =>
    (await client.get(`/api/v1/govern/agentcore/gateway-metrics?days=${days}`)).data,
  memoryMetrics: async (days = 7): Promise<AwsMemoryMetricsResponse> =>
    (await client.get(`/api/v1/govern/agentcore/memory-metrics?days=${days}`)).data,
  traces: async (days = 7, limit = 100): Promise<AwsAgentTracesResponse> =>
    (await client.get(`/api/v1/govern/agentcore/traces?days=${days}&limit=${limit}`)).data,
  /**
   * Sessions rolled up from the same spans `traces()` returns. `limit` is the SPAN row
   * limit, not a session limit — when it is hit, `truncated` is true and every count and
   * token sum in the response is a floor.
   */
  sessions: async (days = 7, limit = 100): Promise<AwsAgentSessionsResponse> =>
    (await client.get(`/api/v1/govern/agentcore/sessions?days=${days}&limit=${limit}`)).data,
  /**
   * Per-agent usage against configured ceilings. Rolls up `sessions()`, which rolls up the
   * same TTL-cached span set, so called alongside it this is a warm read (~25ms measured).
   */
  tokenCeilings: async (days = 7, limit = 500): Promise<AwsTokenCeilingsResponse> =>
    (await client.get(`/api/v1/govern/agentcore/token-ceilings?days=${days}&limit=${limit}`)).data,
  /**
   * Plan — and only with `apply: true`, create — the CloudWatch alarms for the ceilings.
   *
   * `apply` DEFAULTS FALSE and the caller must pass it explicitly to write anything. The
   * parameter is named rather than positional for exactly that reason: a boolean third
   * positional argument is how an accidental write happens.
   *
   * ADMIN-gated server-side. A VIEWER gets 403 even with `apply: true`.
   */
  ceilingAlarms: async (
    { days = 7, limit = 500, apply = false, snsTopicArn }:
      { days?: number; limit?: number; apply?: boolean; snsTopicArn?: string } = {},
  ): Promise<AwsCeilingAlarmPlanResponse> => {
    const params = new URLSearchParams({
      days: String(days), limit: String(limit), apply: String(apply),
    });
    if (snsTopicArn) params.set('sns_topic_arn', snsTopicArn);
    return (await client.post(`/api/v1/govern/agentcore/ceiling-alarms?${params}`)).data;
  },
  modelInvocations: async (hours = 24, limit = 50) =>
    (await client.get(`/api/v1/govern/agentcore/model-invocations?hours=${hours}&limit=${limit}`)).data,
  // Detailed resource lists
  gateways: async (): Promise<AwsGatewaysListResponse> =>
    (await client.get("/api/v1/govern/agentcore/gateways")).data,
  gatewayTargets: async (gatewayId?: string): Promise<AwsGatewayTargetsListResponse> =>
    (await client.get("/api/v1/govern/agentcore/gateway-targets", { params: gatewayId ? { gateway_id: gatewayId } : {} })).data,
  policyEngines: async (): Promise<AwsPolicyEnginesListResponse> =>
    (await client.get("/api/v1/govern/agentcore/policy-engines")).data,
  workloadIdentities: async (): Promise<AwsWorkloadIdentitiesListResponse> =>
    (await client.get("/api/v1/govern/agentcore/workload-identities")).data,

  /**
   * Measured observability setup, and the subject set for the two enable acts below.
   * GET /govern/agentcore/observability-setup
   *
   * READ THIS BEFORE CALLING EITHER ACT. `runtimes_without_delivery` is the only safe
   * subject set for `enableTracing`: a runtime in the `partial` bucket already has a
   * delivery source, and enabling again creates a second one for the same runtime.
   * It comes back EMPTY when `live` is false, so an unmeasured read offers no action.
   */
  observabilitySetup: async (): Promise<AwsObservabilitySetupResponse> =>
    (await client.get("/api/v1/govern/agentcore/observability-setup")).data,

  /**
   * Create the CloudWatch delivery source, destination and delivery for one runtime.
   * POST /govern/agentcore/enable-tracing/{agent_id} — ADMIN.
   *
   * WRITES FOUR AWS RESOURCES. Not idempotent in the way its name suggests: it does not
   * check for an existing source under the OTHER naming convention (`-logs-src`), so
   * calling it for an already-instrumented runtime duplicates infrastructure. Gate every
   * call on `observabilitySetup().runtimes_without_delivery`.
   */
  enableTracing: async (agentId: string): Promise<AwsEnableActionResult> =>
    (await client.post(`/api/v1/govern/agentcore/enable-tracing/${encodeURIComponent(agentId)}`)).data,

  /**
   * Point X-Ray trace segments at CloudWatch Logs. POST /govern/agentcore/enable-transaction-search — ADMIN.
   *
   * ACCOUNT-WIDE and one-time. Do not offer it when
   * `observabilitySetup().transaction_search_enabled` is already true, and do not offer
   * it when that field is NULL either — null means the state could not be read, and
   * enabling against an unknown state is a blind account-wide write.
   */
  enableTransactionSearch: async (): Promise<AwsEnableActionResult> =>
    (await client.post("/api/v1/govern/agentcore/enable-transaction-search")).data,
};

/** One runtime's log/trace delivery state. */
export interface AwsRuntimeDeliveryRow {
  runtime_name: string;
  /** The delivery-source key its sources are named under, or null when it has none. */
  delivery_key: string | null;
  has_logs_source: boolean;
  has_traces_source: boolean;
  /** Sources that exist but are linked by NO delivery, so they emit nowhere. */
  undelivered_sources: string[];
}

export interface AwsObservabilitySetupResponse {
  /**
   * THREE-STATE. True only for destination CloudWatchLogs AND status ACTIVE; false for
   * AWS's default "XRay" destination, which is a MEASURED off; null when the read did
   * not answer, which is neither.
   */
  transaction_search_enabled: boolean | null;
  transaction_search_note: string;
  transaction_search_destination: string | null;
  transaction_search_status: string | null;
  runtimes: AwsRuntimeDeliveryRow[];
  runtimes_total: number;
  /** Both families present AND every source linked to a delivery. The only "wired" bucket. */
  runtimes_complete: number;
  /** Has a source but is not complete. NOT a safe act subject — enabling duplicates. */
  runtimes_partial: number;
  /** THE ACT SUBJECT SET. Empty when `live` is false. */
  runtimes_without_delivery: string[];
  /** Sources linked by no delivery: configured-looking and inert. */
  undelivered_sources: string[];
  delivery_sources_total: number;
  cloudwatch_owned_sources: number;
  naming_conventions_seen: string[];
  live: boolean;
  source: string;
  note?: string | null;
}

/** Shape both enable_* handlers return. `error` is masked; `error_code` is the branchable signal. */
export interface AwsEnableActionResult {
  success: boolean;
  message?: string;
  error_code?: string;
  error?: string | null;
}

// ─── Govern Security — unified posture from GuardDuty/Macie/Inspector/Access Analyzer/Detective ───
export interface AwsSecuritySeverityCount { severity: string; count: number; }
export interface AwsSecuritySourceSummary { source: string; label: string; dimension: string; total: number; critical: number; high: number; by_severity: AwsSecuritySeverityCount[]; top_types: string[]; live: boolean; note?: string | null; }
export interface AwsSecurityPostureResponse { sources: AwsSecuritySourceSummary[]; total_findings: number; critical: number; high: number; sources_live: number; sources_total: number; live: boolean; source: string; note?: string | null;  regions?: AwsRegionProvenance | null;}

// Inspector2 vulnerability findings (AI-compute vuln posture — CVEs on EC2/ECR/Lambda)
export interface AwsVulnerabilityFinding { finding_arn?: string | null; title: string; severity: string; type: string; status: string; resource_type?: string | null; resource_id?: string | null; cve?: string | null; fix_available?: string | null; first_observed?: string | null; }
export interface AwsVulnerabilitiesResponse {
  findings: AwsVulnerabilityFinding[];
  total: number;
  by_severity: AwsSecuritySeverityCount[];
  critical: number;
  high: number;
  medium: number;
  low: number;
  by_type: Record<string, number>;
  /**
   * NULLABLE AND THE NULL IS THE POINT. Backend
   * `VulnerabilitiesResponse.covered_resources` is `Optional[int]`: null when the
   * `inspector2:ListCoverage` walk FAILED (in every region, for the aggregate), `0` when
   * it succeeded and nothing is under scan. The old `0`-on-failure was the reassuring
   * direction of that ambiguity and the only thing distinguishing the two was a clause
   * in `note`.
   *
   * React renders `null` as EMPTY, so `{vulns.covered_resources} covered resources`
   * silently degrades to " covered resources" rather than failing loudly — test
   * `=== null` explicitly. A measured `0` must still render as `0`.
   */
  covered_resources: number | null;
  /** Three buckets: measured + unmeasured == attempted, one read per governed region.
   *  `measured < attempted` makes `covered_resources` a FLOOR, not a fleet total. */
  coverage_reads_measured: number;
  coverage_reads_attempted: number;
  live: boolean;
  source: string;
  note?: string | null;
  regions?: AwsRegionProvenance | null;
}

export const governSecurityApi = {
  posture: async (): Promise<AwsSecurityPostureResponse> =>
    (await client.get("/api/v1/govern/security/posture")).data,
  /** Inspector2 vulnerability findings detail. GET /security/vulnerabilities */
  vulnerabilities: async (maxFindings = 100): Promise<AwsVulnerabilitiesResponse> =>
    (await client.get("/api/v1/govern/security/vulnerabilities", { params: { max_findings: maxFindings } })).data,
};

// ─── Security Lake — centralized security data lake ───

export interface SecurityLakeDataLake {
  data_lake_arn?: string | null;
  region?: string | null;
  status?: string | null;
  s3_bucket_arn?: string | null;
  encryption_configuration?: Record<string, any>;
  lifecycle_configuration?: Record<string, any>;
  replication_configuration?: Record<string, any>;
}

export interface SecurityLakeSubscriber {
  subscriber_id?: string | null;
  subscriber_arn?: string | null;
  subscriber_name?: string | null;
  subscriber_identity?: Record<string, any>;
  access_types?: string[];
  sources?: any[];
  subscriber_status?: string | null;
  resource_share_arn?: string | null;
  s3_bucket_arn?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
}

export interface SecurityLakeLogSource {
  region?: string | null;
  account?: string | null;
  sources?: any[];
}

export interface SecurityLakeSummaryResponse {
  data_lakes: SecurityLakeDataLake[];
  data_lakes_count: number;
  subscribers: SecurityLakeSubscriber[];
  subscribers_count: number;
  log_sources: SecurityLakeLogSource[];
  log_sources_count: number;
  live: boolean;
  source: string;
  note?: string | null;
}

export interface SecurityLakeDataLakesResponse {
  data_lakes: SecurityLakeDataLake[];
  total: number;
  live: boolean;
  source: string;
  note?: string | null;
}

export interface SecurityLakeSubscribersResponse {
  subscribers: SecurityLakeSubscriber[];
  total: number;
  live: boolean;
  source: string;
  note?: string | null;
}

export interface SecurityLakeLogSourcesResponse {
  log_sources: SecurityLakeLogSource[];
  total: number;
  live: boolean;
  source: string;
  note?: string | null;
}

export const governSecurityLakeApi = {
  summary: async (): Promise<SecurityLakeSummaryResponse> =>
    (await client.get("/api/v1/govern/security-lake/summary")).data,
  dataLakes: async (): Promise<SecurityLakeDataLakesResponse> =>
    (await client.get("/api/v1/govern/security-lake/data-lakes")).data,
  subscribers: async (): Promise<SecurityLakeSubscribersResponse> =>
    (await client.get("/api/v1/govern/security-lake/subscribers")).data,
  logSources: async (): Promise<SecurityLakeLogSourcesResponse> =>
    (await client.get("/api/v1/govern/security-lake/log-sources")).data,
};

// ─── GuardDuty AI Protection — AI-related threat detection findings ───

export type GuardDutyAISeverity = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';

export interface GuardDutyAIFinding {
  id: string;
  type: string;
  title: string;
  description: string;
  /**
   * `null` when the GuardDuty finding declared no `Severity` member.
   *
   * Nullable rather than defaulted because the default was a fabricated verdict in the
   * reassuring direction: an absent `Severity` used to be read as `0.0`, which bands to
   * `LOW`, so a finding nobody had scored rendered as the mildest real band. An unmeasured
   * input is excluded, never defaulted.
   */
  severity: GuardDutyAISeverity | null;
  resource_type: string;
  resource_id: string;
  region: string;
  service: string;
  created_at: string;
  updated_at: string;
  ai_category: 'prompt_injection' | 'data_exfiltration' | 'model_abuse' | 'credential_access' | 'unauthorized_access' | 'anomalous_behavior';
  /**
   * `null` when GuardDuty supplied no `Confidence` for the finding.
   *
   * Nullable rather than defaulted because the previous literal `50` was indistinguishable
   * from a measurement: a reader could not tell a scored finding from an unscored one.
   */
  confidence: number | null;
  account_id?: string;
  investigate_url?: string;
}

export interface GuardDutyAIFindingsResponse {
  findings: GuardDutyAIFinding[];
  total: number;
  /**
   * Only ever carries severity labels GuardDuty itself assigned. A finding that declared no
   * severity is counted in `severity_unknown` instead, so this array never contains a
   * synthetic band.
   */
  by_severity: { severity: GuardDutyAISeverity; count: number }[];
  by_category: { category: string; count: number }[];
  /**
   * Count of returned findings that declared no severity label. They ARE counted in `total`
   * and ARE present in `findings`; they are deliberately EXCLUDED from `by_severity`.
   *
   * Invariant: `sum(by_severity[].count) + severity_unknown === total`. A severity split
   * that silently omits these rows is the same dishonesty one level up, so every surface
   * that renders `by_severity` must disclose this number when it is non-zero.
   */
  severity_unknown: number;
  live: boolean;
  source: string;
  note?: string | null;
}

export const guardDutyAIApi = {
  /** Get AI-related findings from GuardDuty AI Protection */
  findings: async (limit = 50): Promise<GuardDutyAIFindingsResponse> =>
    (await client.get("/api/v1/govern/guardduty-ai/findings", { params: { limit } })).data,
};

// ─── Govern Posture — live AWS Config compliance ───
export interface AwsConfigCompliance { compliant: number; non_compliant: number; insufficient_data: number; total_rules: number; pct_compliant: number; live: boolean; source: string; note?: string | null; }

export interface AwsFailingRule { rule_name: string; description?: string | null; managed_rule?: string | null; failing_resource_count: number; resource_types: string[]; last_evaluated?: string | null; }
export interface AwsConfigRuleDetail { failing_rules: AwsFailingRule[]; total_failing: number; live: boolean; source: string; note?: string | null; }

export const governPostureApi = {
  configCompliance: async (): Promise<AwsConfigCompliance> =>
    (await client.get("/api/v1/govern/posture/config-compliance")).data,
  configRuleDetail: async (): Promise<AwsConfigRuleDetail> =>
    (await client.get("/api/v1/govern/posture/config-rule-detail")).data,
};

// ─── Govern Cost by Resource — per-RESOURCE AI spend (Cost Explorer resource-level) ───
/**
 * One proposed cost control. Backend: the `specs[]` dicts built in
 * `govern_cost_service.plan_cost_controls`.
 *
 * `enforcement` is NOT decoration. A budget alerts and does not cap spend, and every spec
 * carries its own sentence saying so — render it verbatim rather than paraphrasing, which
 * is how "cap" gets into a UI for a control that cannot cap anything.
 */
export interface AwsCostControlSpec {
  name: string;
  /** 'budget' | 'anomaly_monitor' */
  kind: string;
  enforcement: string;
  /** null for an anomaly monitor, which has no limit. */
  limit_usd?: number | null;
  thresholds?: number[];
  services?: string[];
}

/** Backend: `CostControlPlanResponse`, `models/govern_cost.py:911`. */
export interface AwsCostControlPlanResponse {
  /** True when NOTHING was written. The default on both sides. */
  dry_run: boolean;
  applied: string[];
  apply_errors: string[];
  to_create: string[];
  existing: string[];
  /** Each entry names what is missing — e.g. a budget with no `limit_usd`. */
  skipped: string[];
  /** Controls already on the account that AVA does not own. Never touched. */
  foreign: string[];
  specs: AwsCostControlSpec[];
  per_agent_budget_possible: boolean;
  per_agent_budget_reason: string;
  /** False when the existing-control read failed, so the plan was diffed against an incomplete set. */
  live: boolean;
  source: string;
  note?: string | null;
}

export interface AwsResourceCost { resource_id: string; resource_arn?: string | null; service?: string | null; amount: number; }
export interface AwsResourceCostResponse {
  by_resource: AwsResourceCost[];
  /** Sum over the resources ENUMERATED. A FLOOR when `truncated` is true. */
  total: number;
  /** Resources enumerated. A FLOOR when `truncated` is true. */
  resource_count: number;
  period_start: string;
  period_end: string;
  window_days: number;
  /**
   * True when resource pagination hit the backend's 10-page safety cap with a
   * NextPageToken still outstanding. `total` and `resource_count` are then FLOORS.
   *
   * Optional because an older server omits it — and `=== true`, never truthiness, is the
   * only safe test: `undefined` from a server that cannot answer must not read as
   * "complete". The cap exists because each page is a billable
   * GetCostAndUsageWithResources request, so it is not raised to make the flag stop.
   */
  truncated?: boolean;
  /** NextPageToken pages actually read. Optional for the same reason as `truncated`. */
  pages_read?: number;
  live: boolean;
  source: string;
  note?: string | null;
}

/**
 * `monthsOffset` shifts the window back that many whole calendar months.
 *
 * 0 (the default, and the previous behaviour) ends the window at the first of NEXT
 * month, so it includes the current partial month - months=1 is month-to-date. Pass
 * months=1 with monthsOffset=1 for the last COMPLETE calendar month, which the API
 * previously could not express at all.
 *
 * Cost Explorer retains roughly 13 months. Anything deeper needs Cost and Usage Reports
 * in S3 queried via Athena, which takes an arbitrary date range rather than a month
 * offset - so that lands as new params here, not as a larger offset.
 */
export const governCostApi = {
  summary: async (months = 6, aiOnly = false, monthsOffset = 0): Promise<AwsCostSummary> =>
    (await client.get("/api/v1/govern/cost/summary", { params: { months, months_offset: monthsOffset, ai_only: aiOnly } })).data,
  byModel: async (months = 6, monthsOffset = 0): Promise<AwsCostModelBreakdown> =>
    (await client.get("/api/v1/govern/cost/by-model", { params: { months, months_offset: monthsOffset } })).data,
  byTag: async (key = "business-unit", months = 6, monthsOffset = 0): Promise<AwsCostTagBreakdown> =>
    (await client.get("/api/v1/govern/cost/by-tag", { params: { key, months, months_offset: monthsOffset } })).data,
  tagKeys: async (): Promise<AwsTagKeysResponse> =>
    (await client.get("/api/v1/govern/cost/tag-keys")).data,
  budgets: async (): Promise<AwsBudgetsResponse> =>
    (await client.get("/api/v1/govern/cost/budgets")).data,
  byUseCase: async (days = 30): Promise<AwsUseCaseSpendResponse> =>
    (await client.get("/api/v1/govern/cost/by-use-case", { params: { days } })).data,
  /**
   * Per-CALLER Bedrock spend, apportioned from the invocation log. TIER 3 (DERIVED).
   *
   * This is the only attribution path that works on an UNMODIFIED estate -- see
   * `CallerAttributionResponse` for why the two paths above it return nothing here.
   * It reads Cost Explorer and one Logs Insights query per region with spend, so it is
   * seconds-to-tens-of-seconds cold and must never be fetched on a page's arrival path
   * alongside a dozen siblings.
   */
  attribution: async (days = 30): Promise<AwsCallerAttributionResponse> =>
    (await client.get("/api/v1/govern/cost/attribution", { params: { days } })).data,

  // ── customer-editable caller rules ──
  // A rule maps a caller identity to a use case, so Tier 3 attribution can name a use
  // case rather than only a principal. WORTH KNOWING BEFORE BUILDING ON THESE: measured
  // 2026-11-18, only $1.65 of $2,273.82 of apportioned Bedrock spend sat in a principal
  // KIND a rule may legitimately claim — 97.1% was one human developer. They matter on a
  // customer estate with real workloads, not on a dev account.
  callerRules: async (): Promise<AwsCallerRulesResponse> =>
    (await client.get("/api/v1/govern/cost/caller-rules")).data,
  /** ADMIN. A POST with a body on purpose, so the write cannot be reached by editing a
   *  URL. READ `written` ON THE RESPONSE, NOT THE STATUS CODE — a refusal is a 200 that
   *  changed nothing, and it carries the reason. */
  putCallerRule: async (body: {
    rule_id: string; pattern: string; use_case_id: string;
    specificity?: number; label?: string;
  }): Promise<AwsCallerRuleWriteResponse> =>
    (await client.post<AwsCallerRuleWriteResponse>(
      "/api/v1/govern/cost/caller-rules", body)).data,
  /** ADMIN. Idempotent: removing a rule that is not there succeeds and reports
   *  "no longer present" rather than claiming a deletion. */
  deleteCallerRule: async (ruleId: string): Promise<AwsCallerRuleWriteResponse> =>
    (await client.delete<AwsCallerRuleWriteResponse>(
      `/api/v1/govern/cost/caller-rules/${encodeURIComponent(ruleId)}`)).data,
  providerConnectors: async (): Promise<AwsProviderConnectorsResponse> =>
    (await client.get("/api/v1/govern/cost/provider-connectors")).data,
  trend: async (days = 30): Promise<AwsCostTrend> =>
    (await client.get("/api/v1/govern/cost/trend", { params: { days } })).data,
  forecast: async (months = 3): Promise<AwsCostForecast> =>
    (await client.get("/api/v1/govern/cost/forecast", { params: { months } })).data,
  anomalies: async (days = 60): Promise<AwsCostAnomalies> =>
    (await client.get("/api/v1/govern/cost/anomalies", { params: { days } })).data,
  // Enhanced Cost Explorer dimensions
  byRegion: async (months = 6, monthsOffset = 0): Promise<AwsCostRegionBreakdown> =>
    (await client.get("/api/v1/govern/cost/by-region", { params: { months, months_offset: monthsOffset } })).data,
  byOperation: async (months = 6, monthsOffset = 0): Promise<AwsCostOperationBreakdown> =>
    (await client.get("/api/v1/govern/cost/by-operation", { params: { months, months_offset: monthsOffset } })).data,
  tokenCosts: async (months = 6, monthsOffset = 0): Promise<AwsTokenCostBreakdown> =>
    (await client.get("/api/v1/govern/cost/token-costs", { params: { months, months_offset: monthsOffset } })).data,
  agentCosts: async (months = 6, monthsOffset = 0): Promise<AwsAgentCostResponse> =>
    (await client.get("/api/v1/govern/cost/agent-costs", { params: { months, months_offset: monthsOffset } })).data,
  commitmentCoverage: async (): Promise<AwsCommitmentCoverage> =>
    (await client.get("/api/v1/govern/cost/commitment-coverage")).data,
  // Usage breakdown and quotas
  usageBreakdown: async (months = 1): Promise<AwsUsageBreakdown> =>
    (await client.get("/api/v1/govern/cost/usage-breakdown", { params: { months } })).data,
  anomalyMonitors: async (): Promise<AwsAnomalyMonitorsResponse> =>
    (await client.get("/api/v1/govern/cost/anomaly-monitors")).data,
  serviceQuotas: async (serviceCode = "bedrock"): Promise<AwsServiceQuotasResponse> =>
    (await client.get("/api/v1/govern/cost/service-quotas", { params: { service_code: serviceCode } })).data,
  bedrockUsage: async (days = 7): Promise<AwsBedrockUsageResponse> =>
    (await client.get("/api/v1/govern/cost/bedrock-usage", { params: { days } })).data,
  agentcoreCosts: async (days = 30): Promise<AwsAgentCostResponse> =>
    (await client.get("/api/v1/govern/cost/agentcore-costs", { params: { days } })).data,
  agentForecast: async (lookbackDays = 30, forecastMonths = 3): Promise<AwsAgentForecastResponse> =>
    (await client.get("/api/v1/govern/cost/agent-forecast", { params: { lookback_days: lookbackDays, forecast_months: forecastMonths } })).data,
  costComparison: async (baseMonthsAgo = 1): Promise<AwsCostComparisonResponse> =>
    (await client.get("/api/v1/govern/cost/cost-comparison", { params: { base_months_ago: baseMonthsAgo } })).data,
  rightsizing: async (service = "AmazonEC2", lookback = "FOURTEEN_DAYS"): Promise<AwsRightsizingResponse> =>
    (await client.get("/api/v1/govern/cost/rightsizing", { params: { service, lookback } })).data,
  dashboardSummary: async (): Promise<AwsFinOpsDashboardSummary> =>
    (await client.get("/api/v1/govern/cost/dashboard-summary")).data,
  serviceQuotasLite: async (serviceCode = "bedrock"): Promise<AwsServiceQuotasResponse> =>
    (await client.get("/api/v1/govern/cost/service-quotas-lite", { params: { service_code: serviceCode } })).data,
  // Savings Plans and RI Recommendations
  savingsPlansRecommendations: async (
    savingsPlansType = "COMPUTE_SP",
    term = "ONE_YEAR",
    paymentOption = "NO_UPFRONT",
    lookback = "THIRTY_DAYS"
  ): Promise<AwsSavingsPlansPurchaseResponse> =>
    (await client.get("/api/v1/govern/cost/savings-plans-recommendations", {
      params: { savings_plans_type: savingsPlansType, term, payment_option: paymentOption, lookback },
    })).data,
  savingsPlansUtilization: async (months = 1): Promise<AwsSavingsPlansUtilizationResponse> =>
    (await client.get("/api/v1/govern/cost/savings-plans-utilization", { params: { months } })).data,
  riRecommendations: async (
    service = "Amazon Elastic Compute Cloud - Compute",
    term = "ONE_YEAR",
    paymentOption = "NO_UPFRONT",
    lookback = "THIRTY_DAYS"
  ): Promise<AwsRIPurchaseResponse> =>
    (await client.get("/api/v1/govern/cost/ri-recommendations", {
      params: { service, term, payment_option: paymentOption, lookback },
    })).data,
  costCategories: async (): Promise<AwsCostCategoriesResponse> =>
    (await client.get("/api/v1/govern/cost/cost-categories")).data,
  /** Per-RESOURCE Bedrock spend for per-agent FinOps attribution. GET /govern/cost/by-resource */
  byResource: async (days = 14): Promise<AwsResourceCostResponse> =>
    (await client.get("/api/v1/govern/cost/by-resource", { params: { days } })).data,
  /**
   * THE ONLY WRITE IN THIS API. `POST /govern/cost/controls` — plan, and only with
   * `apply=true`, create an AI-spend budget and anomaly monitor. ADMIN-gated server-side.
   *
   * DRY RUN BY DEFAULT and the default is load-bearing: `apply` is positional-after-
   * nothing and defaults to false here as well as on the server, so a caller that forgets
   * the argument gets a plan, not a write.
   *
   * `limitUsd` HAS NO DEFAULT, on purpose. Omit it and the budget is skipped with its
   * reason in `skipped[]` rather than created at a figure nobody chose — a budget at an
   * invented limit produces notifications nobody trusts. Do not supply a placeholder to
   * make the skip go away.
   *
   * A BUDGET ALERTS, IT DOES NOT CAP. Read `specs[].enforcement` before describing any of
   * this as a spend cap in the UI; the only true cap is a budget ACTION attaching a deny
   * policy, which this endpoint deliberately does not create.
   *
   * This method was MISSING while the route existed, which is half of why the write path
   * was dead three ways at once: the handler also called two names that do not exist
   * (`_svc_for(_primary_region())`), so every call 500'd with a NameError — and because
   * Python resolves globals at call time, the app started and OpenAPI advertised it.
   */
  planCostControls: async (
    opts: { apply?: boolean; limitUsd?: number | null; subscriberEmail?: string | null } = {},
  ): Promise<AwsCostControlPlanResponse> =>
    (await client.post("/api/v1/govern/cost/controls", null, {
      params: {
        apply: opts.apply === true,
        ...(typeof opts.limitUsd === 'number' ? { limit_usd: opts.limitUsd } : {}),
        ...((opts.subscriberEmail || '').trim() ? { subscriber_email: opts.subscriberEmail } : {}),
      },
    })).data,
};

// Govern Data Sources API — measured reachability, one real AWS call per source.
//
// There is deliberately no `live: boolean` here. The backend used to send one and
// coerced unknown to true, which let a source report itself connected with no AWS
// call behind it. A boolean also cannot separate "reachable and empty" (counts as
// connected) from "reachable but switched off" (does not), so `status` is the only
// signal the UI may read.
export type DataSourceProbeStatus =
  | 'connected'        // call returned, >= 1 record
  | 'connected_empty'  // call returned, 0 records — still connected
  | 'degraded'         // some sub-calls reached, some failed
  | 'access_denied'    // authorization failure
  | 'not_enabled'      // service not enabled/subscribed in this account
  | 'error'            // throttle, timeout, or unprovisioned resource
  | 'not_probed';      // no probe registered — excluded from BOTH count sides

export interface DataSourceInfo {
  source_id: string;
  group: string;
  label: string;
  status: DataSourceProbeStatus;
  api: string;
  region: string;
  /** Human-readable observation, e.g. "122 models" or "reachable · 0 flows". */
  detail: string | null;
  /** null when the probe did not complete — never coerce this to false. */
  found: boolean | null;
  /** Only set when one call returns the COMPLETE set; a page length is not a total. */
  exact_count: number | null;
  error_code: string | null;
  /** Sanitized: account ids and ARNs are redacted server-side. */
  error: string | null;
  remediation: string;
  latency_ms: number;
  billed_usd: number;
  checked_at: number;
  from_cache: boolean;
  cache_age_s: number;
}

export interface DataSourcesStatus {
  summary: {
    /** The numerator: rows whose status is `connected` OR `connected_empty`.
     *  Deliberately NOT named `connected`, and deliberately not a sibling of the
     *  per-status tallies — a flat `{connected: 43, connected_empty: 7}` invites
     *  a caller to add them, yielding the catalog size and re-creating the
     *  "50/50 connected" overclaim. Row tallies live in `by_status`. */
    reachable: number;
    /** Row count per status. Always carries all 7 keys, 0 included. */
    by_status: Record<DataSourceProbeStatus, number>;
    not_probed: number;
    /** The honest denominator: total - not_probed. */
    probed: number;
    total: number;
    /** True only when every probed source is connected AND nothing is unprobeable. */
    all_connected: boolean;
    verified_at: number | null;
    stale: boolean;
    billed_usd: number;
    regions: { govern: string; control: string; global: string };
  };
  /** Keyed by the catalog source id, so no id-translation table is needed. */
  sources: Record<string, DataSourceInfo>;
  guardrail_sync: {
    last_sync_seconds_ago: number | null;
    sync_interval_seconds: number | null;
  };
}

export const governDataSourcesApi = {
  status: async (): Promise<DataSourcesStatus> =>
    (await client.get("/api/v1/govern/data-sources/status")).data,
  /** OPERATOR-only. Clears the probe cache, so the next status call re-runs the
   *  four billed Cost Explorer probes ($0.04). */
  refresh: async (): Promise<{
    success: boolean;
    caches_cleared: number;
    probe_cache_cleared: number;
    guardrails_synced: number | null;
    error?: string;
  }> => (await client.post("/api/v1/govern/data-sources/refresh")).data,
};

// Data Catalog types
export interface DataDomain {
  name: string;
  description: string;
  /**
   * NULLABLE AND THE NULL IS THE POINT — and it was arriving as `null` on the wire while
   * this field was still typed `number`, so every consumer was reading a type lie.
   *
   * Backend: `DataDomain.table_count`, `services/govern_data_catalog_service.py`, declared
   * `Optional[int]`. The database itself WAS measured (it came back from `GetDatabases`);
   * only its `glue:GetTables` call was refused. `0` is the one value that cannot say so —
   * an empty database and a denied read were identical in this field.
   *
   * A measured `0` survives and still means "this database has no tables". So test
   * `=== null`, never truthiness, and never let it reach arithmetic or
   * `.toLocaleString()` unchecked. `catalog.domains_table_count_measured` /
   * `_attempted` on the /domains and /summary payloads say how many rows are numbers.
   */
  table_count: number | null;
  location: string | null;
  classification: string | null;
  quality_score: number | null;
}

export interface QualityRule {
  rule_name: string;
  dataset: string;
  status: 'pass' | 'fail';
  dimension: string;
  score: number | null;
  last_run: string | null;
}

export interface SensitivityBucket {
  category: string;
  count: number;
  color: string;
  examples: string[];
}

export interface SetupGuidance {
  service: string;
  docs_url: string;
  title: string;
  description?: string;
  steps: string[];
  cli_command?: string;
  iam_policy?: Record<string, unknown>;
  benefits?: string[];
}

export interface DataCatalogSummary {
  catalog: {
    live: boolean;
    source: string;
    note: string | null;
    domains: DataDomain[];
    quality_rules: QualityRule[];
    total_databases: number;
    /** A FLOOR when `domains_table_count_measured < domains_table_count_attempted`:
     *  databases whose table listing was refused contribute nothing, not a zero. */
    total_tables: number;
    /**
     * NULLABLE AND THE NULL IS THE POINT. Backend
     * `DataCatalogResponse.total_quality_rules` is `Optional[int]`: null when the
     * `glue:ListDataQualityRulesets` walk FAILED, `0` when it succeeded and this catalog
     * genuinely has no rulesets. Those are different findings with different fixes, and
     * publishing `0` for both invented a verdict about the customer's data-governance
     * maturity out of a permission error.
     *
     * Gate on `quality_rules_measured`, not on `total_quality_rules > 0` — `null > 0` is
     * `false`, so the old comparison routed a refused read into the same arm as a real
     * empty catalog. A measured `0` must still render as `0`.
     */
    total_quality_rules: number | null;
    /** Numerator of the same ratio, null on the same condition. Never divide by
     *  `total_quality_rules` without checking both are non-null AND the total is > 0. */
    quality_rules_passing: number | null;
    /** The gate: true when the ruleset walk returned a number (0 included). */
    quality_rules_measured: boolean;
    /** Three buckets for the per-row `table_count` nulls: measured + unmeasured ==
     *  attempted. `measured < attempted` makes `total_tables` a floor. */
    domains_table_count_measured: number;
    domains_table_count_attempted: number;
    setup_guidance: SetupGuidance | null;
  };
  sensitivity: {
    live: boolean;
    source: string;
    note: string | null;
    /** Both are `null` when Macie did not report that verdict state — never 0.
     *  `verdict_states_measured` is the gate: 2 means `buckets_analyzed` is a total,
     *  1 means it is a FLOOR, 0/null means there is no count at all. A measured 0
     *  still arrives as 0 and must render as 0. */
    buckets_analyzed: number | null;
    buckets_with_sensitive: number | null;
    verdict_states_measured: number | null;
    sensitivity_breakdown: SensitivityBucket[];
    bucket_classifications: Array<{
      bucket_name: string;
      sensitivity: string;
      object_count: number;
      sensitive_objects: number;
      top_detections: string[];
    }>;
    top_sensitive_types: string[];
    setup_guidance: SetupGuidance | null;
  };
}

// ─── Macie BUCKET COVERAGE — GET /govern/data-catalog/sensitivity ───
//
// Distinct from `governMacieApi.dataSensitivity` (`/govern/macie/data-sensitivity`), which
// counts FINDINGS. This one answers "how much of the estate has Macie actually looked at",
// which is a coverage question, and its nullable counts are the whole point.
//
// Sourced from the handler in `api/routes/govern_data_catalog.py:271` plus `_coverage_payload`
// at `:64` and the `BucketCoverage` dataclass at
// `services/govern_data_sensitivity_service.py:136`. NOTE: that route declares NO
// `response_model` — it hand-builds a dict — so this type is written against the handler
// rather than a Pydantic model, and it is the one type here that a backend edit can silently
// drift from. It is NOT inferred from what the frontend wanted; every field below appears in
// that handler.

/**
 * Per-bucket Macie classification state. EVERY COUNT IS NULLABLE AND THE NULL IS THE POINT.
 *
 * From the route's own docstring: "`not_classified: 0` asserts 'every bucket has been
 * classified', while `not_classified: null` says 'that state was not measured'." So test
 * `!== null`, never truthiness — a measured `0` is falsy and must still render as `0`.
 */
export interface MacieBucketCoverage {
  buckets_total: number | null;
  sensitive: number | null;
  not_sensitive: number | null;
  /** `null` = not measured. `0` = every bucket HAS been classified. Different claims. */
  not_classified: number | null;
  classification_error: number | null;
  /** A FLOOR when `never_analyzed_is_floor` is set, not a total. */
  never_analyzed: number | null;
  monitored_by_job: number | null;
  buckets_examined: number | null;
  /** TRUNCATION: makes `never_analyzed` a floor rather than a count. */
  never_analyzed_is_floor: boolean;
  last_updated?: string | null;
  note?: string | null;
}

export interface MacieCoverageCategoryBreakdown {
  category: string;
  count: number;
  color: string;
  examples: string[];
}

export interface MacieCoverageBucketDetail {
  bucket_name: string;
  sensitivity: string;
  sensitive_objects: number;
  top_detections: string[];
}

export interface MacieCoverageResponse {
  live: boolean;
  source: string;
  note?: string | null;
  /** Both are `null` when Macie did not report that verdict state — never 0. A
   *  fabricated "0 buckets analyzed" understates PII scan coverage, which on this
   *  surface understates a real risk. `verdict_states_measured`: 2 = total,
   *  1 = FLOOR, 0/null = no count at all. A measured 0 renders as 0. */
  buckets_analyzed: number | null;
  buckets_with_sensitive: number | null;
  verdict_states_measured: number | null;
  breakdown: MacieCoverageCategoryBreakdown[];
  bucket_details: MacieCoverageBucketDetail[];
  top_types: string[];
  /**
   * `null` when coverage was not measured at all — distinct from a `MacieBucketCoverage`
   * whose individual counts are null. Absent object = the coverage read never ran.
   */
  coverage?: MacieBucketCoverage | null;
  macie_status?: string | null;
  macie_enabled_since?: string | null;
  /** `reads_measured` of `reads_attempted` — the honest denominator for this payload. */
  reads_measured: number;
  reads_attempted: number;
  setup_guidance?: SetupGuidance | null;
}

export const governDataCatalogApi = {
  summary: async (): Promise<DataCatalogSummary> =>
    (await client.get("/api/v1/govern/data-catalog/summary")).data,
  domains: async () =>
    (await client.get("/api/v1/govern/data-catalog/domains")).data,
  quality: async () =>
    (await client.get("/api/v1/govern/data-catalog/quality")).data,
  /** Macie BUCKET COVERAGE (not finding counts). GET /govern/data-catalog/sensitivity */
  sensitivity: async (): Promise<MacieCoverageResponse> =>
    (await client.get("/api/v1/govern/data-catalog/sensitivity")).data,
};

// ─── Govern Macie — live Amazon Macie data-sensitivity (PII/PCI/PHI classification) ───
export interface MacieSensitivityClass { category: string; count: number; color: string; examples: string[]; }
export interface MacieFindingTypeCount { finding_type: string; category: string; count: number; }
export interface MacieSeverityCount { severity: string; count: number; }
export interface MacieSampleFinding { finding_id: string; finding_type: string; category: string; severity?: string | null; title?: string | null; bucket?: string | null; object_extension?: string | null; sensitive_data_types: string[]; created_at?: string | null; }
export interface MacieDataSensitivity { live: boolean; source: string; note?: string | null; macie_status?: string | null; finding_publishing_frequency?: string | null; total_findings: number; classification_findings: number; policy_findings: number; affected_bucket_count: number; classification_breakdown: MacieSensitivityClass[]; by_finding_type: MacieFindingTypeCount[]; by_severity: MacieSeverityCount[]; sample_findings: MacieSampleFinding[]; top_sensitive_types: string[]; setup_guidance?: SetupGuidance | null; }

export const governMacieApi = {
  /** Live Macie data-sensitivity classification counts + affected buckets. GET /govern/macie/data-sensitivity */
  dataSensitivity: async (): Promise<MacieDataSensitivity> =>
    (await client.get("/api/v1/govern/macie/data-sensitivity")).data,
};

// ─── Govern Trusted Advisor — live AWS Trusted Advisor posture (cost/security/limits) ───
export interface TaCategoryRollup { category: string; label: string; total_checks: number; ok: number; warning: number; error: number; not_available: number; flagged_resources: number; }
export interface TaStatusRollup { status: string; count: number; }
export interface TaTopFlaggedCheck { name: string; category: string; status: string; resources_flagged: number; }
export interface TrustedAdvisorSummary { live: boolean; source: string; note?: string | null; total_checks: number; checks_evaluated: number; ok: number; warning: number; error: number; not_available: number; flagged_checks: number; total_flagged_resources: number; estimated_monthly_savings: number; by_category: TaCategoryRollup[]; by_status: TaStatusRollup[]; top_flagged_checks: TaTopFlaggedCheck[]; setup_guidance?: SetupGuidance | null; }

export const governTrustedAdvisorApi = {
  /** Live AWS Trusted Advisor summary rolled up by category + status, top flagged checks. GET /govern/trusted-advisor/summary */
  summary: async (): Promise<TrustedAdvisorSummary> =>
    (await client.get("/api/v1/govern/trusted-advisor/summary")).data,
};

// ─── Govern Service Quotas — AI capacity/throttle limits (Bedrock, SageMaker, AgentCore) ───
export interface GovernAiCapacityQuota {
  service_code: string;
  service_name: string;
  quota_code: string;
  quota_name: string;
  /** The quota ceiling. `null` when AWS returned no Value — NOT 0: 47 Bedrock
   *  provisioned-throughput rows on this account carry a measured 0.0. */
  value: number | null;
  /** AWS's Unit string. Literally 'None' on 400/400 AI throttle quotas measured here, so
   *  it carries no information and must not be rendered beside the value. */
  unit: string;
  adjustable: boolean;
  global_quota: boolean;
  category: 'tpm' | 'rpm' | 'rps' | 'tps' | 'tpd' | 'concurrency' | 'throughput' | 'throttle';
  usage_metric_namespace?: string | null;
  usage_metric_name?: string | null;
  /** True when AWS publishes a CloudWatch usage metric for this quota — i.e. when
   *  proximity to the ceiling is even observable. It is NOT a usage figure. */
  has_usage_metric: boolean;
}
export interface GovernAiCapacityQuotasResponse {
  quotas: GovernAiCapacityQuota[];
  /** `=== quotas.length`. */
  total: number;
  /** Breakdown of the SURFACED rows; sums to `total`. */
  by_service: Record<string, number>;
  /** Breakdown of what MATCHED before the cap; sums to `total_matched`. The denominator of
   *  `by_service`, never the breakdown itself. */
  by_service_matched: Record<string, number>;
  /** What exists, vs `total` which is what is in this payload. */
  total_matched: number;
  adjustable_count: number;
  with_usage_metric_count: number;
  services_available: string[];
  services_unavailable: string[];
  truncated: boolean;
  region: string;
  live: boolean;
  source: string;
  note?: string | null;
}

export const governServiceQuotas = {
  /** GET /govern/service-quotas/ai — TPM/RPM/RPS/concurrency/throughput quotas for Bedrock, SageMaker, AgentCore. */
  aiThrottleQuotas: async (): Promise<GovernAiCapacityQuotasResponse> =>
    (await client.get('/api/v1/govern/service-quotas/ai')).data,
};

// ─── Govern Compute Optimizer — live AWS Compute Optimizer right-sizing (FinOps) ───
export interface ComputeOptimizerResourceTypeSummary { resource_type: string; total_analyzed: number; optimized: number; over_provisioned: number; under_provisioned: number; not_optimized: number; idle: number; estimated_monthly_savings: number; savings_percentage: number; savings_currency: string; }
export interface ComputeOptimizerSummary { live: boolean; source: string; note?: string | null; enrollment_status?: string | null; last_updated?: string | null; total_resources_analyzed: number; rightsizing_opportunities: number; over_provisioned: number; under_provisioned: number; optimized: number; not_optimized: number; idle: number; estimated_monthly_savings: number; estimated_annual_savings: number; savings_currency: string; by_resource_type: ComputeOptimizerResourceTypeSummary[]; setup_guidance?: SetupGuidance | null; }

export const governComputeOptimizerApi = {
  /** Live Compute Optimizer right-sizing summary + estimated savings. GET /govern/compute-optimizer/summary */
  summary: async (): Promise<ComputeOptimizerSummary> =>
    (await client.get("/api/v1/govern/compute-optimizer/summary")).data,
};

// ─── Govern Verified Permissions — real Cedar authZ policy stores ───
export interface AwsVerifiedPermissionsStore {
  policy_store_id: string;
  arn?: string | null;            // masked to resource tail (no account id)
  total_policies: number;
  permit_count: number;
  forbid_count: number;
  static_count: number;
  template_linked_count: number;
  schema_present: boolean;
  schema_namespaces: string[];
  identity_source_count: number;
  cedar_version?: string | null;
  validation_mode?: string | null;
  deletion_protection?: string | null;
  created_at?: string | null;
  last_updated_at?: string | null;
}
export interface AwsVerifiedPermissionsStoresResponse {
  stores: AwsVerifiedPermissionsStore[];
  total_stores: number;
  total_policies: number;
  total_permit: number;
  total_forbid: number;
  total_identity_sources: number;
  stores_with_schema: number;
  live: boolean;
  source: string;
  note?: string | null;
}

export const governVerifiedPermissionsApi = {
  /** Real Cedar authZ policy stores — permit/forbid counts, schema, identity sources. GET /govern/verified-permissions/stores */
  stores: async (): Promise<AwsVerifiedPermissionsStoresResponse> =>
    (await client.get("/api/v1/govern/verified-permissions/stores")).data,
};

// ─── Govern AWS Health — real service/account health events (availability + incident correlation) ───
export interface AwsHealthCategoryCount {
  /** issue | accountNotification | scheduledChange */
  category: string;
  count: number;
}
export interface AwsHealthEvent {
  /** AWS service the event is about, e.g. 'ECS', 'BEDROCK'. */
  service?: string | null;
  /** Region the event applies to — may differ from the API endpoint region. */
  region?: string | null;
  /** issue = a disruption; scheduledChange = a planned change; accountNotification = neither. */
  event_type_category?: string | null;
  /** Generic AWS code, e.g. 'AWS_ECS_TASK_PATCHING_RETIREMENT'. */
  event_type_code?: string | null;
  /** open | closed | upcoming */
  status_code?: string | null;
  start_time?: string | null;
  last_updated_time?: string | null;
}

/**
 * Where an AWS Health answer came from.
 *
 *   'aws-health'            — the Health API answered. `live: true`.
 *   'subscription-required' — the account has no Business/Enterprise Support plan, so AWS
 *                             refuses the call. This is "WE CANNOT LOOK", which is a
 *                             completely different statement from "nothing is wrong".
 *                             `live: false`; render the entitlement gap, never a green
 *                             all-clear.
 *   'unavailable-fallback'  — the call failed for some other reason. Also "we cannot look".
 */
export type AwsHealthSource = 'aws-health' | 'subscription-required' | 'unavailable-fallback';

export interface AwsHealthEventsResponse {
  window_days: number;
  /** Sum of `by_category` counts — a server-side aggregation over the whole window. */
  total_events: number;
  /** Open events in the 'issue' category WITHIN the `recent_events` sample only, so it is a
   *  lower bound on open issues, not the window total. Do not label it "total open". */
  open_issue_count: number;
  /** Authoritative per-category counts (DescribeEventAggregates). */
  by_category: AwsHealthCategoryCount[];
  /** A capped, most-recently-updated SAMPLE (DescribeEvents), not the full window. */
  recent_events: AwsHealthEvent[];
  live: boolean;
  source: AwsHealthSource;
  note?: string | null;
}

export const governHealthApi = {
  /**
   * AWS Health service/account events. GET /govern/health/events (`days` 1..90).
   *
   * This is the account's only real change-and-disruption feed, and the closest thing
   * Operations has to a live incident source: `event_type_category` splits it into
   * `issue` (a disruption AWS is reporting — incident-shaped),
   * `scheduledChange` (a planned change coming at you — change-feed-shaped), and
   * `accountNotification`. The operations DynamoDB incident and change tables are both
   * measured zeros, and the deployments table is empty, so nothing else fills this role.
   *
   * It is NOT a substitute for AVA's own incident records: these are AWS's events about
   * AWS, they carry no owner, severity, timeline or resolution, and they must never be
   * counted into an AVA incident total or MTTR. Present them as their own feed.
   *
   * Always check `source` before rendering a count. `subscription-required` means the
   * account is not entitled to the Health API, so `total_events: 0` means "we were not
   * allowed to look" — an empty list under a green badge would be a lie. The API is global
   * (us-east-1 endpoint) regardless of the governed region.
   */
  events: async (days = 30): Promise<AwsHealthEventsResponse> =>
    (await client.get("/api/v1/govern/health/events", { params: { days } })).data,
};

// ─── Govern Controls — live control evaluation from AWS sources ───
export interface ControlEvaluation {
  controlId: string;
  /**
   * The wire values are the backend `EvaluationStatus` enum
   * (backend/src/models/govern_controls.py): pass | fail | partial | unknown | error.
   *
   * This union previously read `'pass' | 'fail' | 'in-progress' | 'not-evaluated'`, which
   * named two values the backend never sends and omitted three it does. The consequence
   * was silent: `useControlEvaluation.mapEvaluationStatus` had no case for `partial`,
   * `unknown` or `error`, so all three fell through its `default` branch to
   * `'not-started'` — i.e. an in-flight control, a source the backend has no evaluator
   * for, and a thrown AWS error all rendered as a grey "N/A" that looks like a
   * deliberate not-applicable marking. `in-progress` / `not-evaluated` are retained only
   * so a cached response from the older shape still type-checks.
   *
   * `unknown` and `error` are NOT verdicts: see `resolveVerdict` in useControlEvaluation.
   */
  status: 'pass' | 'fail' | 'partial' | 'unknown' | 'error' | 'in-progress' | 'not-evaluated';
  evidence: string;
  lastEvaluated: string;
  confidence: number;
  /** The auto-detection source that produced this verdict, when the backend names it. */
  source?: string | null;
}

export interface EvaluateControlsResponse {
  live: boolean;
  evaluations: ControlEvaluation[];
  sources: Record<string, { live: boolean; latency_ms: number }>;
}

export interface ControlEvaluationRequest {
  id: string;
  autoDetectSource: string;
}

// AWS Config rules compliance (per-rule ComplianceType)
export interface AwsConfigRule { name: string; description?: string | null; compliance: string; noncompliant_resources?: number | null; source?: string | null; }
/**
 * Both AWS Config walks behind this response are bounded, and the bound is now reported in
 * explicit fields instead of only in `note` prose. See AwsConfigRulesResponse in
 * backend/src/models/govern_controls.py.
 *
 * The four truncation fields are OPTIONAL ON PURPOSE. This frontend is deployed
 * independently of the backend container and can be the newer of the two, so `undefined`
 * means "that backend does not report this" and must degrade to the previous
 * note-parsing behaviour — never to an assumption of completeness. Test them with
 * `=== true` / `=== false`, never for truthiness.
 *
 * `truncated` answers "is anything here exact?". The other two answer "in which
 * direction", and they point OPPOSITE WAYS:
 *   - compliance_truncated: unread verdicts default into INSUFFICIENT_DATA, so that count
 *     is an UPPER bound (`≤`) while compliant/noncompliant/not_applicable are FLOORS.
 *   - rules_truncated: rules exist that `rules` does not list at all, so `total`,
 *     `scanned` and every bucket are FLOORS.
 */
export interface AwsConfigRulesResponse {
  rules: AwsConfigRule[];
  total: number;
  compliant: number;
  noncompliant: number;
  not_applicable: number;
  insufficient_data: number;
  /** Either walk was bounded, so no count here is exact. OR of the two below. */
  truncated?: boolean;
  /** The rule enumeration was bounded — `total` and `scanned` are floors. */
  rules_truncated?: boolean;
  /** The compliance join was bounded — `insufficient_data` is an UPPER bound. */
  compliance_truncated?: boolean;
  /** Config rules the enumeration walk actually returned — where the walk got to. */
  scanned?: number;
  /** Per-rule verdicts the join actually read. A shortfall vs `total` is how much of `insufficient_data` is unread rather than measured. */
  compliance_scanned?: number;
  live: boolean;
  source: string;
  note?: string | null;
}

export const governControlsApi = {
  evaluate: async (controls: ControlEvaluationRequest[]): Promise<EvaluateControlsResponse> =>
    (await client.post("/api/v1/govern/controls/evaluate", { controls })).data,
  /** AWS Config rules + per-rule compliance. GET /controls/config-rules */
  configRules: async (): Promise<AwsConfigRulesResponse> =>
    (await client.get("/api/v1/govern/controls/config-rules")).data,
};

// ─── Govern Fleet — server-side aggregation for 10k+ scale ───
/** `unknown` = governance could NOT BE DETERMINED. It is not a violation count. */
export interface FleetGovernanceDistribution { compliant: number; review_needed: number; blocked: number; unknown: number; }
/** `not_determined` = the risk composite had too few measured inputs. Never fold it into `low`. */
export interface FleetRiskDistribution { critical: number; high: number; medium: number; low: number; not_determined: number; }
export interface FleetScopeDistribution { '1': number; '2': number; '3': number; '4': number; not_determined: number; }
/**
 * WHAT IS MEASURED HERE AND WHAT IS NOT.
 *
 * On a Bedrock + AgentCore estate the backend can read a classic agent's foundation model
 * and guardrail attachment, and an AgentCore runtime's network mode. It canNOT read
 * `environment` (no env/stage tag exists on any Bedrock resource), `scope_level` (an AVA
 * concept with no AWS field) or `open_incidents` (this service joins no incident source).
 *
 * So every counter below that depends on an unmeasured input is `number | null`, and null
 * is NOT zero: `unprotected: 0` claims a fleet with no unprotected agents, which is a
 * different and much stronger statement than "nobody could check". Render null as "not
 * determined" and never coalesce it with `?? 0`. The distributions carry their own
 * `not_determined` buckets for the same reason — do not fold those into `low` or `L1`.
 */
export interface FleetSummary {
  total: number;
  governance: FleetGovernanceDistribution;
  risk: FleetRiskDistribution;
  scope: FleetScopeDistribution;
  prod_full_agency: number | null;
  open_incidents: number | null;
  unprotected: number | null;
  /** Agents whose policy attachment could not be read at all (every AgentCore runtime). */
  policy_unmeasured: number;
  /** AgentCore runtimes measured as networkMode=PUBLIC. */
  public_network: number | null;
  /**
   * Inventory binding — HKMA Principle A.3 (an up-to-date inventory of approved use
   * cases, with solutions outside it restricted) and A.2 (a named owner per use case).
   * `not_in_inventory` is the shadow-A.I. count: an agent carrying no `ava:use-case-id`
   * tag, which is detectable from AWS alone. `dangling_use_case_refs` is a different
   * finding — someone intended to bind the agent and the target is missing.
   */
  in_inventory: number;
  not_in_inventory: number;
  dangling_use_case_refs: number;
  /**
   * Agents whose attribution could NOT be established at all — no ARN to read tags on, or
   * the tag read was denied. UNKNOWN, not absent, so it is excluded from the three counts
   * above rather than folded into any of them. A plain int: 0 is a MEASURED zero.
   *
   * These two were missing from this interface while the backend had published them for
   * some time, which is why `FleetScaleView` was printing the untagged count over
   * `total`. Non-zero here makes the three counts above FLOORS over `inventory_measured`,
   * never over `total`.
   */
  inventory_unreadable: number;
  /**
   * in_inventory + not_in_inventory + dangling_use_case_refs — the honest denominator for
   * any "N of the fleet are untagged" sentence. `total` is NOT, because it includes the
   * agents nothing could look at.
   */
  inventory_measured: number;
  /**
   * HOW the counts above were established. Named because `/govern/inventory-gate/status`
   * publishes a DIFFERENT in-inventory count over the same estate and both are honest:
   * this surface pays an extra `GetAgent` per classic Bedrock agent to get an ARN it can
   * read tags on, the gate reads only `ListAgents` summaries, which carry no ARN field.
   * Render it wherever the two numbers can be seen together.
   */
  inventory_method: string;
  /**
   * Whether the use-case REGISTRY read that splits `in_inventory` from
   * `dangling_use_case_refs` succeeded. It is a Tier 1 control-plane read and fails
   * independently of the Tier 2 tag read.
   *
   * When `false` the split is UNMEASURED: do NOT render `dangling_use_case_refs` as a
   * finding. Measured on the backend by pointing Tier 1 at a region with no table —
   * `in_inventory` collapsed 30 → 0 and `dangling_use_case_refs` went 0 → 30 with `live`
   * still true. `not_in_inventory` is unaffected; it needs only the tag read.
   */
  use_case_resolution_measured: boolean;
  /** Agents with no named accountable owner; null when declarations were unreadable. */
  ownerless: number | null;
  needs_attention: number;
  /** Share of the agents whose governance COULD be determined — NOT a share of the fleet. */
  pct_compliant: number | null;
  live: boolean;
  source: string;
  note?: string | null;
}
export interface FleetSummaryResponse { summary: FleetSummary; live: boolean; source: string; note?: string | null;  regions?: AwsRegionProvenance | null;}

export interface FleetSegmentRow { key: string; total: number; compliant: number; review_needed: number; blocked: number; critical: number; high: number; pct_compliant: number; }
export interface FleetSegmentsResponse { group_by: string; segments: FleetSegmentRow[]; live: boolean; source: string; note?: string | null;  regions?: AwsRegionProvenance | null;}

export interface FleetExceptionAgent {
  id: string;
  name: string;
  /**
   * NOT nullable, and that is the trap: the backend field is a non-optional `str`, so an
   * unmeasured business unit arrives as the literal STRING `"not determined"`
   * (`backend/src/models/govern_fleet.py:22`, applied at `govern_fleet_service.py:1304`).
   * It is truthy, so `if (row.business_unit)` is TRUE for an agent whose team nobody could
   * read — 27 of 38 agents on this account (measured 2026-10-27). Test it with
   * `textOrAbsent()` from `components/govern/operations/myAgentsDerive`, never truthiness.
   */
  business_unit: string;
  /** null when unmeasured — which is every agent on an estate with no env tag. */
  environment: 'prod' | 'pilot' | 'dev' | null;
  provider: string;
  scope_level: number | null;
  governance_status: string;
  /** null when the composite could not be computed. Never render null as 0 — 0 is the lowest risk tier. */
  risk_score: number | null;
  open_incidents: number | null;
  /** null when policy attachment could not be read; false means measured-absent. */
  has_policy: boolean | null;
  /** AgentCore networkConfiguration.networkMode; null for classic agents. */
  network_mode?: string | null;
  /**
   * DECLARED GOVERNANCE, resolved from the bound use case — added 2026-10-27.
   *
   * These eight fields were already on the wire (`ExceptionAgent` in
   * `backend/src/models/govern_fleet.py:430-463`, every one `Optional[...] = None`) and this
   * interface did not declare them, so TypeScript made them unreachable: a consumer writing
   * `row.owner` got a compile error on a field the backend had been publishing. Produced and
   * not consumed, which is the same defect pattern the backend comment on these fields
   * describes one level up — the summary's `ownerless` count was computed from `owner` while
   * the per-agent view that an operator actually reads returned nothing.
   *
   * They are declared on the USE CASE and reached through the agent's `ava:use-case-id` tag.
   * They are NOT agent-level ownership: measured 2026-10-27, all eight are non-null for
   * exactly the 30 tagged agents and null for the 8 untagged ones, because an agent with no
   * tag has no use case to inherit them from.
   */
  use_case_id?: string | null;
  /**
   * null when the tag is absent, OR present but naming an unregistered id. The second case
   * is a dangling reference and is surfaced in `reasons`, not silently blanked — so a null
   * here with a non-null `use_case_id` is a finding, not a gap.
   */
  use_case_name?: string | null;
  /** The accountable BUSINESS owner declared on the use case (HKMA Principle A.2). */
  owner?: string | null;
  technical_owner?: string | null;
  lifecycle_status?: string | null;
  /** The use case's GoNoGo gate outcome. */
  approval_status?: string | null;
  /** The use case's 0-25 risk score. DISTINCT from `risk_score`, which is 0-100. */
  risk_classification?: number | null;
  /** AWS region this agent was read from; null for non-region-scoped sources. */
  region?: string | null;
  attention_score: number;
  reasons: string[];
}
export interface FleetExceptionsResponse {
  queue: FleetExceptionAgent[];
  queue_size: number;
  total_needing_attention: number;
  limit: number;
  filter_key?: string | null;
  live: boolean;
  source: string;
  note?: string | null;
  regions?: AwsRegionProvenance | null;
}

export interface FleetInventoryRow { key: string; count: number; pct_of_fleet: number; }
/**
 * `by_model` holds only agents whose model was actually read (classic Bedrock agents).
 * AgentCore runtimes are in `model_not_determined` — their model lives in the container
 * image and no control-plane API returns it. `pct_of_fleet` is still over the whole fleet,
 * so these rows will not sum to 100% while any model is undetermined; show the
 * undetermined count beside the chart rather than normalising it away.
 */
export interface FleetInventoryResponse { by_model: FleetInventoryRow[]; model_not_determined: number; by_provider: FleetInventoryRow[]; live: boolean; source: string; note?: string | null;  regions?: AwsRegionProvenance | null;}

// ───────────────────── Agent kill switch (HKMA R.4.3) ─────────────────────
//
// The REAL one. Distinct from `governAidlcApi.killswitchStatus()`, which toggles
// harness-discovery suppression and stops no agent. This arms an IAM Deny on the
// agent's execution role, which binds mid-session.
//
// `dry_run` defaults to TRUE on the backend request model, so omitting it yields a plan
// rather than an outage. Every response echoes `dry_run` and reports each limb
// separately, so a UI must never render a plan as an applied action: check
// `armed === true`, not merely that the call succeeded.

export type KillSwitchLimbName = 'access_revocation' | 'session_termination' | 'inbound_block';
export type KillSwitchLimbOutcome = 'planned' | 'applied' | 'skipped' | 'failed' | 'unavailable';

export interface KillSwitchLimbResult {
  limb: KillSwitchLimbName;
  outcome: KillSwitchLimbOutcome;
  detail: string;
  aws_api?: string | null;
  /** Masked ARN tail, never a full ARN. */
  target?: string | null;
  error_code?: string | null;
}

export interface AgentKillSwitchResponse {
  agent_id: string;
  agent_name?: string | null;
  platform?: string | null;
  dry_run: boolean;
  limbs: KillSwitchLimbResult[];
  /** True ONLY when a limb was APPLIED. False for every dry run, and false for a live run whose limbs all failed. */
  armed: boolean;
  reason: string;
  requested_by?: string | null;
  at: string;
  note?: string | null;
}

export interface AgentKillSwitchState {
  agent_id: string;
  /** null means IAM could not be read. Do NOT render null as "not armed" — that is a false all-clear. */
  armed: boolean | null;
  role_arn?: string | null;
  policy_name?: string | null;
  live: boolean;
  source: string;
  note?: string | null;
}

export const governAgentKillSwitchApi = {
  state: async (agentId: string): Promise<AgentKillSwitchState> =>
    (await client.get(`/api/v1/govern/agent-killswitch/${encodeURIComponent(agentId)}/state`)).data,
  /**
   * `dryRun` defaults to true. Pass false only behind an explicit, confirmed user action.
   *
   * `expectedRole` PINS the execution role the caller is acting on, and closes the
   * approve-one-role / write-another race. Pass the role that was shown to the operator in
   * the dry-run preview - specifically the `access_revocation` limb's `target` - NOT a
   * freshly-read one, because a fresh read would re-resolve the very thing being confirmed
   * and the guard would always pass. The backend REFUSES the access-revocation limb when the
   * agent no longer resolves to this role, so a role that changed between preview and arm
   * stops the write instead of silently redirecting it to a role the operator never saw.
   *
   * Sent as a query param, not a body field, because the request body model is shared with
   * the fleet-control and inventory-gate paths. The masked ARN tail this API returns in
   * `target` is an accepted value; so are a full ARN and a bare role name.
   *
   * Omit it only when no role was shown - an unreadable role means there was no expectation
   * to violate, and the backend treats absent as "no expectation stated". Do NOT substitute
   * a placeholder: an empty string is normalised to absent server-side precisely so a client
   * serialising `undefined` cannot be mistaken for an operator stating a role.
   */
  arm: async (
    agentId: string,
    reason: string,
    dryRun = true,
    runtimeSessionIds: string[] = [],
    expectedRole?: string | null,
  ): Promise<AgentKillSwitchResponse> =>
    (await client.post(`/api/v1/govern/agent-killswitch/${encodeURIComponent(agentId)}/arm`, {
      reason, dry_run: dryRun, runtime_session_ids: runtimeSessionIds,
    }, {
      params: (expectedRole || '').trim() ? { expected_role: expectedRole } : {},
    })).data,
  /**
   * `reason` is OPTIONAL on disarm and REQUIRED on arm, matching the backend. Supply it:
   * when it is omitted the audit record stores `reason_supplied: false` and a null reason,
   * because the service fills its response's `reason` with the placeholder string
   * "disarm" and that must never be stored as an operator's justification for releasing a
   * containment.
   *
   * `expectedRole` CARRIES THE SAME GUARD AS ARM, and this parameter was missing entirely
   * until 2026-11-02 — so no caller could pin a disarm even in principle, and the panel's
   * only disarm sent neither a role nor a reason. The failure mode is worse than arm's and
   * is silent: if the agent moved execution role after the resolve, this deletes
   * `AvaAgentKillSwitchDeny` from a role that is no longer the named agent's, which
   * RELEASES every other occupant of the stale role while reporting success for an agent
   * that is still denied through its new role. Arming the wrong role is loud (the denied
   * agents fail immediately); un-denying the wrong role is not.
   *
   * Pass the role shown in the DISARM dry run's `access_revocation` limb `target` — use
   * `previewedExpectedRole(disarmPreview)` from `components/govern/agentKillSwitchDerive`.
   * Not a freshly-read one: a fresh read re-resolves the very thing being confirmed, so
   * the guard would always pass. The empty-string guard mirrors `arm`'s, because the
   * backend normalises `?expected_role=` to absent and a client serialising `''` would
   * quietly opt out of the guard while looking like it had used it.
   */
  disarm: async (
    agentId: string,
    dryRun = true,
    reason?: string,
    expectedRole?: string | null,
  ): Promise<AgentKillSwitchResponse> =>
    (await client.post(`/api/v1/govern/agent-killswitch/${encodeURIComponent(agentId)}/disarm`, null, {
      params: {
        dry_run: dryRun,
        ...(reason ? { reason } : {}),
        ...((expectedRole || '').trim() ? { expected_role: expectedRole } : {}),
      },
    })).data,
};

// ───────── Control-action audit — /api/v1/govern/agent-killswitch/audit/actions ─────────

/** Whether the durable audit record of a control action reached DynamoDB. */
export interface ControlAuditReceipt {
  recorded: boolean;
  record_id?: string | null;
  audit_event_id?: string | null;
  /** True only when the PutItem SUCCEEDED. False = the record is in memory only and dies with the container. */
  live: boolean;
  /** dynamodb | memory | error */
  source: string;
  note?: string | null;
}

/** One limb (kill switch) or target (fleet action) of a recorded control action. */
export interface ControlActionLimb {
  limb: string;
  /** applied | planned | skipped | failed | unavailable | no_change — verbatim from the source enum. */
  outcome: string;
  /** kill-switch-limb | fleet-target — which vocabulary `outcome` is in. */
  limb_source: string;
  aws_api?: string | null;
  /** Already masked server-side. */
  target?: string | null;
  error_code?: string | null;
}

/**
 * One fleet-control action that was actually performed.
 *
 * EVERY COUNT BELOW IS NULLABLE AND NULL MEANS **NOT MEASURED**, NEVER ZERO. Do not
 * render `?? 0` on any of them — a zeroed blast radius reads as "this action touched
 * nobody else", which is a measured all-clear invented from an absent measurement. The
 * per-agent kill switch deliberately does not walk the fleet during an incident, so its
 * records carry nulls here plus a `blast_radius_note` saying why. When
 * `blast_radius_complete` is false the counts that ARE present are a FLOOR.
 */
export interface ControlActionRecord {
  record_id: string;
  at: string;
  /** agent_killswitch_arm | agent_killswitch_disarm | fleet_kill | fleet_kill_undo | fleet_restrict_role | fleet_log_only | fleet_pattern_filter | fleet_pattern_filter_undo */
  action: string;
  endpoint: string;
  /** null = no agent was NAMED. Not "all agents" — the scope is in `action`. */
  agent_id?: string | null;
  execution_roles: string[];
  dry_run: boolean;
  outcome: string;
  limbs: ControlActionLimb[];
  blast_radius_roles?: number | null;
  blast_radius_agents?: number | null;
  blast_radius_agents_requested?: number | null;
  /** null = NOT MEASURED. 0 = MEASURED EXCLUSIVE. Those are different facts. */
  co_occupant_count?: number | null;
  blast_radius_complete?: boolean | null;
  blast_radius_note?: string | null;
  reason?: string | null;
  /** False = no human typed a reason. Do not render `reason` as a justification when this is false. */
  reason_supplied: boolean;
  /** Verbatim, including any `(unverified)` suffix — the suffix is the evidence. */
  principal?: string | null;
  /** verified | dev_bypass | unattributed */
  principal_verification: 'verified' | 'dev_bypass' | 'unattributed';
  region?: string | null;
}

export interface ControlActionFeed {
  records: ControlActionRecord[];
  total: number;
  applied: number;
  /** On a containment control these matter most: the agent is still running. */
  failed: number;
  refused: number;
  /**
   * Records whose `outcome` the feed does not recognise. THE THREE COUNTS ABOVE ARE
   * FLOORS WHENEVER THIS IS NON-ZERO, and `failed` is the dangerous one: a failed
   * containment in this bucket reads as zero failures, i.e. "every containment worked".
   *
   * IT WAS MISSING FROM THIS INTERFACE UNTIL 2026-11-20 while the backend published it,
   * so no frontend consumer could learn that the counts were floors — the server said so
   * in `note` and nothing rendered the note either. The bucket is not hypothetical: 6 of
   * 82 rows in the demo audit table were written with the `str(enum)` repr inside a
   * bounded window, and `_normalise_outcome` repairs exactly that known form — anything
   * else still lands here.
   *
   * `applied + failed + refused + unclassified === total` is an accounting identity.
   */
  unclassified: number;
  /** Actions whose actor is not evidence (dev bypass or absent). A governance finding, not cosmetic. */
  unverified_actor: number;
  unmeasured_blast_radius: number;
  truncated: boolean;
  /** True only when the DynamoDB read SUCCEEDED. A measured zero is live=true, total=0. */
  live: boolean;
  source: string;
  note?: string | null;
}

export const governControlAuditApi = {
  /**
   * Every fleet-control action that was actually performed, newest-first.
   *
   * Only LIVE runs are recorded — a dry run calls no AWS API and is not a control action,
   * so an empty feed on an estate where nobody has armed anything is CORRECT and
   * `live: true, total: 0` is a measured zero. Badge off `live`, never off `total > 0`.
   */
  actions: async (limit = 200): Promise<ControlActionFeed> =>
    (await client.get('/api/v1/govern/agent-killswitch/audit/actions', { params: { limit } })).data,
};

/**
 * One measured dependency of an agent. `identifier` is already masked server-side -
 * ARNs arrive as their resource tail, never in full.
 */
export interface FleetLineageComponent {
  /** execution-role | memory | code-artifact | workload-identity | network | platform | gateway | tool-target */
  kind: string;
  identifier: string;
  detail?: string | null;
  /** The AWS API it was read from, so an auditor can re-derive it. */
  source: string;
}

/**
 * An agent's component lineage (HKMA Annex C(b)).
 *
 * `unmeasured` is as important as `components` and MUST be rendered. Annex C(b) wants
 * lineage because interdependencies are what make an incident's root cause hard to
 * establish, so a graph shown as complete when it is not is worse than one that states
 * its own edges. Three classes are never readable: the model (it lives in the container
 * image), which gateways this specific agent calls, and outbound third-party services.
 *
 * `live: false` with an empty `components` means UNKNOWN, not "this agent has no
 * dependencies".
 */
export interface AgentLineageResponse {
  agent_id: string;
  agent_name?: string | null;
  platform?: string | null;
  components: FleetLineageComponent[];
  unmeasured: string[];
  live: boolean;
  source: string;
  note?: string | null;
}

export const governFleetApi = {
  /**
   * Component lineage for one agent. AgentCore runtimes only - the data comes from
   * GetAgentRuntime, so a classic Bedrock agent returns `live: false`. Callers should
   * not call this for a classic agent; render the unavailability instead of a failure.
   */
  lineage: async (agentId: string): Promise<AgentLineageResponse> =>
    (await client.get(`/api/v1/govern/fleet/${encodeURIComponent(agentId)}/lineage`)).data,
  summary: async (): Promise<FleetSummaryResponse> =>
    (await client.get("/api/v1/govern/fleet/summary")).data,
  segments: async (groupBy: 'businessUnit' | 'provider' | 'environment' = 'businessUnit'): Promise<FleetSegmentsResponse> =>
    (await client.get("/api/v1/govern/fleet/segments", { params: { group_by: groupBy } })).data,
  exceptions: async (limit = 100, filterKey?: string): Promise<FleetExceptionsResponse> =>
    (await client.get("/api/v1/govern/fleet/exceptions", { params: { limit, filter_key: filterKey } })).data,
  inventory: async (): Promise<FleetInventoryResponse> =>
    (await client.get("/api/v1/govern/fleet/inventory")).data,
};

// ─────────────────────────── Compliance Attestation API ───────────────────────────

export type ControlStatus = 'pass' | 'in-progress' | 'fail' | 'not-started';
export type EvidenceType = 'document' | 'link' | 'screenshot' | 'api-check' | 'auto-detected';

export interface Evidence {
  id: string;
  type: EvidenceType;
  name: string;
  description?: string;
  url?: string;
  uploaded_at: string;
  uploaded_by: string;
}

export interface ControlAttestation {
  control_id: string;
  framework_id: string;
  status: ControlStatus;
  owner?: string;
  notes?: string;
  evidence: Evidence[];
  due_date?: string;
  last_reviewed?: string;
  reviewed_by?: string;
  auto_detected: boolean;
  auto_detection_source?: string;
  updated_at: string;
  updated_by: string;
}

export interface ControlAttestationUpdate {
  status?: ControlStatus;
  owner?: string;
  notes?: string;
  due_date?: string;
  reviewed_by?: string;
}

export interface EvidenceCreate {
  type: EvidenceType;
  name: string;
  description?: string;
  url?: string;
}

export interface FrameworkSummary {
  framework_id: string;
  framework_name: string;
  total_controls: number;
  pass_count: number;
  in_progress_count: number;
  fail_count: number;
  not_started_count: number;
  /**
   * Pass rate over ASSESSED controls only (pass_count / assessed_count), NOT coverage of
   * total_controls. 2 of 16 controls assessed and both passing reports 100 here. Never
   * render this without assessed_count beside it; for true coverage use assessed_pct.
   */
  coverage_pct: number;
  /** Denominator of coverage_pct: controls carrying a non not-started attestation. */
  assessed_count?: number;
  /** True coverage: assessed_count / total_controls. */
  assessed_pct?: number;
  last_updated?: string;
}

export interface CompliancePosture {
  frameworks: FrameworkSummary[];
  /**
   * Pooled pass rate over ASSESSED controls only (total_pass / total_assessed), NOT
   * coverage of the estate. Use overall_assessed_pct for coverage.
   */
  overall_coverage_pct: number;
  total_controls: number;
  total_pass: number;
  /** Controls attested FAIL. Not-started controls are not gaps, so 0 != clean. */
  total_gaps: number;
  /** Denominator of overall_coverage_pct. */
  total_assessed?: number;
  total_not_assessed?: number;
  /** True coverage: total_assessed / total_controls. */
  overall_assessed_pct?: number;
  auto_detected_count: number;
  last_sync?: string;

  /* ── THE HONEST-DEGRADE TRIPLE, ADDED 2026-11-10 ─────────────────────────────────────
     IT WAS ON THE WIRE AND MISSING FROM THIS TYPE, which is worse than absent data: the
     backend's `CompliancePostureResponse` subclasses this model and adds all three via
     `_attestation_read_triple()` (`api/routes/govern_compliance.py`), and I verified the
     live response carries `live: true, source: "dynamodb", note: "Stored attestations
     joined against the generated control catalog."`.

     Because the type dropped them, no consumer could badge this read without hardcoding
     the Live arm — and THREE files had independently grown the same structural workaround
     (`GovernanceCommandCenter.tsx`, a comment in `ModelOperations.tsx`, and a local
     re-declaration in `ModelGovernance.tsx`). A type that under-declares the wire does not
     prevent the number being rendered; it only prevents its provenance being rendered
     beside it, which is the half this module exists to publish.

     Optional, because the plain `CompliancePosture` shape is reused by callers that are
     not the posture route. A consumer must therefore check `live === true` rather than
     truthiness - `undefined` here means "this payload did not carry a claim", which is
     not the same as `false`. */
  live?: boolean;
  source?: string;
  note?: string | null;
}

export interface AutoDetectionResult {
  control_id: string;
  framework_id: string;
  detected_status: ControlStatus;
  source: string;
  confidence: number;
  details?: string;
}

export const complianceApi = {
  /** Get overall compliance posture across all frameworks. */
  getPosture: async (): Promise<CompliancePosture> =>
    (await client.get('/api/v1/govern/compliance/posture')).data,

  /** Get summary stats for a specific framework. */
  getFrameworkSummary: async (frameworkId: string): Promise<FrameworkSummary> =>
    (await client.get(`/api/v1/govern/compliance/frameworks/${frameworkId}/summary`)).data,

  /** List all attestations for a framework. */
  listAttestations: async (frameworkId: string): Promise<ControlAttestation[]> =>
    (await client.get(`/api/v1/govern/compliance/frameworks/${frameworkId}/attestations`)).data,

  /** Get a single control attestation. */
  getAttestation: async (frameworkId: string, controlId: string): Promise<ControlAttestation> =>
    (await client.get(`/api/v1/govern/compliance/frameworks/${frameworkId}/controls/${controlId}`)).data,

  /**
   * Update a control attestation.
   *
   * `updatedBy` is optional and normally omitted: when it is absent the param is not
   * sent, and the backend attributes the write to the `x-user-email` header the request
   * interceptor above already attaches (see line ~46), falling back to `"unknown"`.
   *
   * It used to default to `'user'`, and no call site ever passed it, so that literal was
   * the attribution stamped on every hand-entered row of the attestation table. Pass a
   * value here only for a caller that genuinely knows an identity the header does not
   * carry - not to fill the field in.
   */
  updateAttestation: async (
    frameworkId: string,
    controlId: string,
    update: ControlAttestationUpdate,
    updatedBy?: string
  ): Promise<ControlAttestation> =>
    (await client.put(
      `/api/v1/govern/compliance/frameworks/${frameworkId}/controls/${controlId}`,
      update,
      { params: { updated_by: updatedBy } }
    )).data,

  /** Add evidence to a control. Attribution works as in `updateAttestation` above. */
  addEvidence: async (
    frameworkId: string,
    controlId: string,
    evidence: EvidenceCreate,
    uploadedBy?: string
  ): Promise<Evidence> =>
    (await client.post(
      `/api/v1/govern/compliance/frameworks/${frameworkId}/controls/${controlId}/evidence`,
      evidence,
      { params: { uploaded_by: uploadedBy } }
    )).data,

  /** List evidence for a control. */
  listEvidence: async (frameworkId: string, controlId: string): Promise<Evidence[]> =>
    (await client.get(`/api/v1/govern/compliance/frameworks/${frameworkId}/controls/${controlId}/evidence`)).data,

  /** Run auto-detection to update attestations from AWS services. */
  runAutoDetection: async (): Promise<AutoDetectionResult[]> =>
    (await client.post('/api/v1/govern/compliance/auto-detect')).data,

  /** Bulk update attestations (for imports/migrations). */
  bulkUpdate: async (attestations: Partial<ControlAttestation>[], updatedBy = 'bulk-import'): Promise<{ updated: number }> =>
    (await client.post('/api/v1/govern/compliance/bulk-update', attestations, { params: { updated_by: updatedBy } })).data,
};

// ─── Developer AI Usage API — usage metrics, anomalies, shadow AI detection ───

export interface DeveloperAiUsageOverview {
  tokens: number;
  cost: number;
  active_users: number;
  sessions: number;
}

export interface DeveloperAiTeamUsage {
  team: string;
  tokens: number;
  cost: number;
  users: number;
  pct_of_total: number;
}

export interface DeveloperAiTopUser {
  email: string;
  tokens: number;
  cost: number;
  sessions: number;
  last_active: string;
  anomaly: 'spend_spike' | 'runaway_loop' | 'off_hours' | null;
}

export interface DeveloperAiAnomaly {
  // Matches Pydantic UsageAnomaly
  anomaly_type: string; // spend-spike | runaway-loop | burst | unusual-hours
  severity: 'critical' | 'high' | 'medium' | 'low';
  user_id?: string | null;
  team_id?: string | null;
  description: string;
  detected_at: string;
  metric_value: number;
  baseline_value: number;
  deviation_factor: number;
  window_start?: string | null;
  window_end?: string | null;
}

export interface ShadowAiUnapprovedUser {
  email: string;
  first_seen: string;
  /** null when no Bedrock invocation-log token count could be measured for this
   *  identity. A measured 0 is a real 0 — never coerce null to 0, and never render
   *  it as one. */
  tokens: number | null;
  input_tokens?: number | null;
  output_tokens?: number | null;
  source: string;
  recommended_action: string;
}

export interface ShadowAiUnknownTool {
  tool_name: string;
  first_seen: string;
  users: number;
  requests: number;
  evidence: string;
  recommended_action: string;
}

export interface ShadowAiUnapprovedModel {
  model_id: string;
  users: number;
  requests: number;
  /** null when the model has no published rate in MODEL_COSTS or no measured
   *  tokens. There is no longer a `default` rate to fall back on, so an unpriced
   *  model must render as unknown, not as $0.00. */
  cost: number | null;
  input_tokens?: number | null;
  output_tokens?: number | null;
  evidence: string;
  recommended_action: string;
}

export interface ShadowAiDetection {
  unapproved_users: ShadowAiUnapprovedUser[];
  unknown_tools: ShadowAiUnknownTool[];
  unapproved_models: ShadowAiUnapprovedModel[];
  total_shadow_events: number;
  shadow_cost_estimate: number;
  live: boolean;
  source: string;
  note?: string | null;
}

export interface DeveloperAiUsageResponse {
  /* Flat fields from backend (matches Pydantic DeveloperUsageResponse).
   *
   * THESE SIX ARE NULLABLE AND THE NULL IS THE POINT. The totals come from an
   * OpenTelemetry export the coding tool itself emits, which this deployment does not
   * provision — so on an account with no `claude_code` metric streams there is nothing to
   * total. They are now `null` rather than `0`, because the backend used to publish zeros
   * under a liveness flag BORROWED from the shadow-AI block (`live = usage_rows > 0 OR
   * shadow_events > 0`), which put a Live badge over `total_tokens: 0` with no telemetry
   * behind it at all.
   *
   * A measured `0` still survives and still means zero — a quiet week is a measurement.
   * So test `!== null`, never truthiness: `0` is falsy and would render as unmeasured.
   * And do NOT write `data.total_tokens.toLocaleString()` — that crashes on the null arm.
   * Read `usage_metrics_measured` / `usage_metrics_total` / `usage_metric_streams` to tell
   * "measurably empty namespace" from "could not read it". */
  total_input_tokens: number | null;
  total_output_tokens: number | null;
  total_tokens: number | null;
  total_cost_usd: number | null;
  total_sessions: number | null;
  active_users: number | null;
  by_user: Array<{
    user_id: string;
    email?: string | null;
    team_id?: string | null;
    department?: string | null;
    cost_center?: string | null;
    input_tokens: number;
    output_tokens: number;
    total_tokens: number;
    total_cost_usd: number;
    session_count: number;
    last_active?: string | null;
  }>;
  by_team: Array<{
    team_id: string;
    department?: string | null;
    cost_center?: string | null;
    user_count: number;
    total_tokens: number;
    total_cost_usd: number;
    session_count: number;
  }>;
  trend: Array<{
    date: string;
    input_tokens: number;
    output_tokens: number;
    total_cost_usd: number;
    session_count: number;
    user_count: number;
  }>;
  period_start: string;
  period_end: string;
  shadow_ai?: ShadowAiDetection | null;
  live: boolean;
  source: string;
  note?: string | null;
}

/** Local agent config discovered in a repository. */
export interface LocalAgentConfig {
  repo_name: string;
  repo_arn?: string | null;
  file_path: string;
  tool: string;
  owner?: string | null;
  team?: string | null;
  last_modified?: string | null;
  risk_level: 'low' | 'medium' | 'high' | 'critical';
  description?: string | null;
  file_size_bytes: number;
  content_preview?: string | null;
}

/** Summary of discovered agents by tool type. */
export interface LocalAgentToolSummary {
  tool: string;
  file_pattern: string;
  count: number;
  icon: string;
}

/** Response from local agent discovery endpoint. */
export interface LocalAgentDiscoveryResponse {
  agents: LocalAgentConfig[];
  total_found: number;
  by_tool: LocalAgentToolSummary[];
  repos_scanned: number;
  repos_with_agents: number;
  critical_count: number;
  high_count: number;
  medium_count: number;
  low_count: number;
  live: boolean;
  source: string;
  note?: string | null;
}

// ─── AI tool provenance ───
// Where an AI tool call went, and how the tool got installed. Both classifications carry
// an explicit unknown, and `unknown` is a measurement, not a gap to fill with the
// safe-looking bucket. Read every count against `coverage`.

/** A measured fraction of the estate, denominator retained. */
export interface CoverageRatio {
  covered: number;
  total: number;
  label: string;
  unit: string;
  /** null when total is 0 — "nothing to cover" is not the same as "0% covered". */
  pct: number | null;
  /** True only when a real denominator is fully covered. */
  complete: boolean;
  note?: string | null;
}

export interface ProvenanceCoverage {
  endpoint: CoverageRatio;
  dns: CoverageRatio;
  call_path: CoverageRatio;
  package_inventory: CoverageRatio;
  /** Callers that resolved to no host. A complete `endpoint` ratio beside a non-zero
   *  value here does NOT mean the observed callers are covered — that ratio counts EC2. */
  unattributed_callers: number;
  /** Plain statements of what this signal set cannot answer. Render verbatim. */
  blind_spots: string[];
}

export type CallPath = 'bedrock' | 'public_api' | 'unknown';
export type InstallProvenance = 'managed' | 'managed_runtime' | 'self_installed' | 'unknown_host';
export type ToolClass = 'coding_tool' | 'sdk_caller' | 'unidentified';

export interface AiToolProvenanceRecord {
  principal: string;
  tool: string;
  version?: string | null;
  icon: string;
  tool_class: ToolClass;
  call_path: CallPath;
  install_provenance: InstallProvenance;
  provider?: string | null;
  /** AWS-managed runtime the caller ran in (Lambda, Fargate, AgentCore), when detectable. */
  exec_env?: string | null;
  host_id?: string | null;
  source_ip?: string | null;
  user_agent?: string | null;
  requests: number;
  models: string[];
  first_seen?: string | null;
  last_seen?: string | null;
  governed: boolean;
  needs_attention: boolean;
  tool_evidence: string;
  call_path_evidence: string;
  install_evidence: string;
  host_evidence: string;
}

export interface AiToolProvenanceResponse {
  records: AiToolProvenanceRecord[];
  total_records: number;
  by_call_path: Record<string, number>;
  by_install_provenance: Record<string, number>;
  by_tool_class: Record<string, number>;
  coding_tool_count: number;
  needs_attention_count: number;
  calls_observed: number;
  window_days: number;
  coverage?: ProvenanceCoverage | null;
  live: boolean;
  source: string;
  note?: string | null;
}

// ─── Developer roster, agentic coding, and CloudWatch Coding Agent Insights ───
//
// Five read-through GETs under /govern/developer-ai that previously had no client
// wrapper at all. Shapes mirror backend `models/govern_developer_ai.py`, plus the two
// `response_model=dict` insights routes in `api/routes/govern_developer_ai.py`.
//
// Every response carries its OWN honest-degrade triple (`live` / `source` / `note`).
// The posture response NESTS two of them and its top-level flag does not reliably
// summarise them — see the warning on DeveloperAiPostureResponse before badging it.

/** One developer observed using an AI coding tool. Mirrors Pydantic `DeveloperUser`. */
export interface DeveloperAiUser {
  user_id: string;
  email?: string | null;
  team_id?: string | null;
  department?: string | null;
  cost_center?: string | null;
  /** Tool identifier: claude-code, cursor, etc. */
  tool: string;
  /** Whether this user/tool pair satisfies the configured tool+domain policy. */
  approved: boolean;
  first_seen?: string | null;
  last_active?: string | null;
  total_cost_usd: number;
  session_count: number;
}

/**
 * The developer roster. GET /govern/developer-ai/users
 *
 * This is the ONLY workforce-roster source in the developer-AI slice — no seat,
 * headcount or HR feed sits behind it. Identities are discovered from CloudWatch OTel
 * metrics, so `live: false` with `total_count: 0` means the OTel export is not
 * configured. That is NOT a measured finding that nobody uses AI coding tools, and it
 * is the reason no adoption percentage on this slice has a real denominator: check
 * `live` before dividing by `total_count`, or the ratio is fabricated.
 */
export interface DeveloperAiUsersResponse {
  users: DeveloperAiUser[];
  total_count: number;
  approved_count: number;
  unapproved_count: number;
  live: boolean;
  source: string;
  note?: string | null;
}

/** Autonomous-task counts by autonomy level. The backend sends a bare dict. */
export interface AgenticAutonomyBreakdown {
  full: number;
  supervised: number;
  pair: number;
}

/** Activity counts by session mode. The backend sends a bare dict. */
export interface AgenticModeBreakdown {
  agentic: number;
  assisted: number;
  chat: number;
}

/** Agentic coding activity for one user. Mirrors Pydantic `AgenticUserActivity`. */
export interface AgenticUserActivity {
  user: string;
  email?: string | null;
  team_id?: string | null;
  tasks: number;
  commits: number;
  prs_created: number;
  files_modified: number;
  lines_added: number;
  lines_removed: number;
  avg_task_duration_minutes: number;
  autonomy_breakdown: AgenticAutonomyBreakdown;
  unapproved_actions: number;
}

/** Agentic coding impact on one repository. */
export interface AgenticRepoActivity {
  repo_org: string;
  repo_name: string;
  tasks: number;
  commits: number;
  prs_created: number;
  prs_merged: number;
  files_modified: number;
  lines_added: number;
  lines_removed: number;
  unique_users: number;
  unapproved_commits: number;
  sensitive_file_changes: number;
  is_production: boolean;
}

/** One agentic action that bypassed approval governance. */
export interface UnapprovedAgenticAction {
  user: string;
  repo_org: string;
  repo_name: string;
  /** commit | pr_create | pr_merge | deploy | file_modify */
  action: string;
  timestamp: string;
  approval_required: boolean;
  approval_status: string;
  autonomy_level: string;
  sensitive_files: string[];
  risk_level: 'low' | 'medium' | 'high' | 'critical';
  branch?: string | null;
  commit_sha?: string | null;
  pr_number?: number | null;
  details?: string | null;
}

/**
 * Aggregated agentic governance risk.
 *
 * MUST be read against the parent payload's `live` and `note`. When the parent
 * `source` is `cloudtrail`, commits, PRs and autonomy level do not appear in
 * CloudTrail at all, so every counter here is emitted as 0 while being UNMEASURED.
 * A `risk_score: 0` under that note means "nothing was inspected", not "no
 * violations" — it must never be rendered as a clean result.
 */
export interface AgenticCodingGovernanceRisk {
  unapproved_commits: number;
  unapproved_prs_created: number;
  sensitive_file_changes: number;
  high_autonomy_on_prod_repos: number;
  scope_exceeded_count: number;
  risk_score: number;
  risk_level: 'low' | 'medium' | 'high' | 'critical';
  top_risks: string[];
}

/** GET /govern/developer-ai/agentic-coding — autonomous coding telemetry. */
export interface AgenticCodingActivity {
  period: string;
  total_tasks: number;
  total_commits: number;
  total_prs: number;
  total_prs_merged: number;
  files_modified: number;
  lines_added: number;
  lines_removed: number;
  unique_users: number;
  unique_repos: number;
  avg_task_duration_minutes: number;
  total_task_hours: number;
  by_user: AgenticUserActivity[];
  by_repo: AgenticRepoActivity[];
  autonomy_breakdown: AgenticAutonomyBreakdown;
  mode_breakdown: AgenticModeBreakdown;
  governance_risk: AgenticCodingGovernanceRisk;
  unapproved_activity: UnapprovedAgenticAction[];
  live: boolean;
  source: string;
  note?: string | null;
}

/**
 * GET /govern/developer-ai/posture — assisted and agentic coding in one read.
 *
 * `assisted` is the SAME shape the /usage route returns, so it reuses
 * DeveloperAiUsageResponse rather than declaring a parallel duplicate type.
 *
 * WARNING on the top-level `live`. The backend documents it as "True when all sources
 * are live", but it is observed returning `true` while `agentic.live === false`
 * (measured 2026-10-22: top-level `live: true`, `source: cloudwatch-otel`, `note:
 * null`, over an `agentic` half reporting `live: false`, `source: cloudtrail`). Treat
 * the top-level triple as advisory and badge each half on its OWN nested triple. The
 * cross-cutting fields below are derived from both halves, so they are only as
 * trustworthy as the weaker one.
 */
export interface DeveloperAiPostureResponse {
  assisted: DeveloperAiUsageResponse;
  agentic: AgenticCodingActivity;
  /** Combined assisted + agentic hours. */
  /**
   * NULL when a half this is derived from was not read. These four were non-nullable and
   * the backend published 0.0 / true / 0 from an UNREAD source - so the first badge
   * written against the old type would have rendered `governance_compliant: null` as
   * falsy, i.e. "non-compliant" for "unknown", which is the worse direction of error.
   * Hours and ratio need BOTH halves; governance_compliant and critical_risks need the
   * agentic half only. Gate on these being non-null, never on `live` alone.
   */
  total_ai_coding_hours: number | null;
  /** Portion of AI coding that is agentic (0-1). Null unless both halves were read. */
  agentic_ratio: number | null;
  governance_compliant: boolean | null;
  critical_risks: number | null;
  /** True when ONE of the two halves was read. `live` is true only when both were. */
  partial_live?: boolean;
  period: string;
  live: boolean;
  source: string;
  note?: string | null;
}

/** One coding agent observed exporting OTel telemetry, with the names that hit. */
export interface CodingAgentInsightsAgent {
  agent: string;
  metric_names: string[];
  metric_count: number;
}

/**
 * GET /govern/developer-ai/coding-agent-insights
 *
 * PromQL over the CloudWatch OTLP metrics store — the store behind the console's
 * GenAI Observability > Coding Agent Insights dashboards, and a DIFFERENT source from
 * the CloudTrail and classic-metrics routes above.
 *
 * `source` is the discriminator that keeps several very different situations from
 * collapsing into one indistinguishable `agents: []`:
 *  - `cloudwatch-promql`                  agents observed exporting (the only live case)
 *  - `cloudwatch-promql-no-coding-agents` the pipeline is REACHABLE and nothing is
 *                                         exporting into it. Absence of
 *                                         instrumentation, NOT absence of usage.
 *  - `cloudwatch-promql-no-data`          the query compiled and matched no series
 *  - `region-unsupported`                 the feature does not exist in this Region
 *  - `access-denied` | `not-configured` | `query-error` | `unavailable-fallback`
 *                                         nothing was read; telemetry is UNKNOWN
 *
 * Render `note` verbatim instead of composing wording from the counts — it is the
 * part that names the operator's next action, and the counts alone cannot say which
 * of the states above produced them.
 */
export interface CodingAgentInsightsResponse {
  agents: CodingAgentInsightsAgent[];
  agents_observed: number;
  live: boolean;
  source: string;
  note?: string | null;
}

/** One PromQL instant-query series: its label set and a `[timestamp, value]` pair. */
export interface CodingAgentUsageSeries {
  metric: Record<string, string>;
  value?: [number, string];
}

/**
 * GET /govern/developer-ai/coding-agent-insights/usage
 *
 * Sums one OTel metric grouped by one PromQL label. Identity and organisational
 * labels are OTel RESOURCE attributes and need the `@resource.` prefix
 * (`@resource.team.id`, `@resource.user.email`, `@resource.department`); a bare
 * `user.email` is a datapoint attribute and silently matches nothing. Same `source`
 * vocabulary as the detection route above.
 */
export interface CodingAgentUsageResponse {
  series: CodingAgentUsageSeries[];
  series_count: number;
  metric: string;
  group_by: string;
  live: boolean;
  source: string;
  note?: string | null;
}

export const governDeveloperAiApi = {
  /** Get developer AI usage totals, team/user breakdown, trend, and shadow AI detection. */
  usage: async (days = 30): Promise<DeveloperAiUsageResponse> =>
    (await client.get('/api/v1/govern/developer-ai/usage', { params: { days } })).data,

  /**
   * The developer roster — the only workforce-denominator source in this slice.
   * A `live: false` / `total_count: 0` response means OTel export is unconfigured,
   * NOT that nobody uses AI coding tools, so never divide by `total_count` without
   * first checking `live`.
   */
  users: async (days = 30): Promise<DeveloperAiUsersResponse> =>
    (await client.get('/api/v1/govern/developer-ai/users', { params: { days } })).data,

  /**
   * Agentic (autonomous) coding activity and its governance risk.
   * When `source` is `cloudtrail` the governance_risk counters are structurally
   * unmeasurable rather than zero — read `note` before rendering any of them.
   */
  agenticCoding: async (period: '24h' | '7d' | '30d' = '7d'): Promise<AgenticCodingActivity> =>
    (await client.get('/api/v1/govern/developer-ai/agentic-coding', { params: { period } })).data,

  /**
   * Combined assisted + agentic posture. Badge each half on its own NESTED triple:
   * the top-level `live` is observed `true` while `agentic.live` is `false`.
   */
  posture: async (period: '24h' | '7d' | '30d' = '7d'): Promise<DeveloperAiPostureResponse> =>
    (await client.get('/api/v1/govern/developer-ai/posture', { params: { period } })).data,

  /**
   * Which coding agents are observed exporting OTel telemetry, via CloudWatch PromQL.
   * Discriminate on `source`, not on `agents.length` — "pipeline reachable, nothing
   * exporting" and "could not read" both arrive as an empty array.
   */
  codingAgentInsights: async (): Promise<CodingAgentInsightsResponse> =>
    (await client.get('/api/v1/govern/developer-ai/coding-agent-insights')).data,

  /**
   * Sum one coding-agent metric grouped by one PromQL label. Organisational labels
   * need the `@resource.` prefix or they match nothing.
   */
  codingAgentUsage: async (
    metric = 'claude_code.token.usage',
    groupBy = '@resource.team.id',
  ): Promise<CodingAgentUsageResponse> =>
    (await client.get('/api/v1/govern/developer-ai/coding-agent-insights/usage', {
      params: { metric, group_by: groupBy },
    })).data,

  /** Get anomaly alerts for developer AI usage. */
  anomalies: async (days = 7): Promise<{ anomalies: DeveloperAiAnomaly[]; live: boolean; source: string; note?: string | null }> =>
    // The route takes `hours` (max 720 = 30d, the widest UI selector); convert so the window actually applies.
    (await client.get('/api/v1/govern/developer-ai/anomalies', { params: { hours: Math.min(720, Math.max(1, Math.round(days * 24))) } })).data,

  /** Get shadow AI detection results. */
  shadowAi: async (): Promise<{ shadow_ai: ShadowAiDetection; live: boolean; source: string; note?: string | null }> =>
    (await client.get('/api/v1/govern/developer-ai/shadow-ai')).data,

  /** Discover local AI agent configs in CodeCommit repositories. */
  localAgents: async (limit = 100): Promise<LocalAgentDiscoveryResponse> =>
    (await client.get('/api/v1/govern/developer-ai/local-agents', { params: { limit } })).data,

  /**
   * AI tool provenance: call path (bedrock / public_api / unknown) and install source
   * (managed / self_installed / unknown_host) per observed caller-tool pair, with the
   * coverage denominators that say how much of the estate the answer covers.
   *
   * `public_api` needs Route 53 Resolver query logging. Without it a tool calling a
   * vendor endpoint produces NO record, so a zero there is not evidence of absence —
   * check `coverage.dns` before reading the count.
   */
  aiToolProvenance: async (days = 7): Promise<AiToolProvenanceResponse> =>
    (await client.get('/api/v1/govern/developer-ai/provenance', { params: { days } })).data,

  /** Get list of governance policies. */
  policies: async (): Promise<PolicyListResponse> =>
    (await client.get('/api/v1/govern/developer-ai/policies')).data,

  /** Get a specific policy. */
  policy: async (policyId: string): Promise<AgentPolicy> =>
    (await client.get(`/api/v1/govern/developer-ai/policies/${policyId}`)).data,

  /** Evaluate activity against a policy. */
  evaluatePolicy: async (policyId: string, days = 7): Promise<PolicyEvaluationResult> =>
    (await client.get(`/api/v1/govern/developer-ai/policies/${policyId}/evaluate`, { params: { days } })).data,

  /** Update a policy. */
  updatePolicy: async (policyId: string, update: PolicyUpdateRequest): Promise<AgentPolicy> =>
    (await client.patch(`/api/v1/govern/developer-ai/policies/${policyId}`, update)).data,

  /** Get cost attribution breakdown. */
  costAttribution: async (days = 7): Promise<CostAttributionResponse> =>
    (await client.get('/api/v1/govern/developer-ai/cost-attribution', { params: { days } })).data,
};

/** Governance policy for agentic coding. */
export interface AgentPolicy {
  id: string;
  name: string;
  description?: string | null;
  approved_tools: string[];
  blocked_tools: string[];
  review_tools: string[];
  approved_models: string[];
  blocked_models: string[];
  approved_users: string[];
  blocked_users: string[];
  max_requests_per_hour: number;
  max_daily_cost_usd: number;
  require_guardrails: boolean;
  is_active: boolean;
  created_at?: string | null;
  updated_at?: string | null;
}

/** Policy violation. */
export interface PolicyViolation {
  id: string;
  violation_type: 'tool' | 'model' | 'user' | 'rate' | 'cost';
  severity: 'low' | 'medium' | 'high' | 'critical';
  user: string;
  tool?: string | null;
  model?: string | null;
  rule_matched: string;
  policy_status: 'approved' | 'blocked' | 'review';
  request_count: number;
  first_seen: string;
  last_seen: string;
  action_taken?: string | null;
  reviewed_by?: string | null;
  reviewed_at?: string | null;
  resolution?: string | null;
}

/** Result of policy evaluation. */
export interface PolicyEvaluationResult {
  policy_id: string;
  policy_name: string;
  total_evaluated: number;
  approved_count: number;
  blocked_count: number;
  review_count: number;
  violations: PolicyViolation[];
  violations_by_type: Record<string, number>;
  violations_by_severity: Record<string, number>;
  live: boolean;
  source: string;
  note?: string | null;
}

/** List of policies response. */
export interface PolicyListResponse {
  policies: AgentPolicy[];
  active_policy_id?: string | null;
  live: boolean;
  source: string;
}

/** Policy update request. */
export interface PolicyUpdateRequest {
  name?: string;
  description?: string;
  approved_tools?: string[];
  blocked_tools?: string[];
  review_tools?: string[];
  approved_models?: string[];
  blocked_models?: string[];
  approved_users?: string[];
  blocked_users?: string[];
  max_requests_per_hour?: number;
  max_daily_cost_usd?: number;
  require_guardrails?: boolean;
  is_active?: boolean;
}

/** Cost breakdown by tool.
 *
 *  Token fields follow the `CostByModel` precedent below: nullable, because an
 *  UNMEASURED count must stay distinguishable from a measured zero. This cut is a SUM
 *  over the models a tool touched, so unlike `CostByModel` it has a PARTIAL case —
 *  some contributing models measured, others not — and `models_unmeasured` is what
 *  makes the sum readable as a FLOOR rather than a total. Test `!= null`, never
 *  truthiness: a measured `0` is falsy and would render as unmeasured. */
export interface CostByTool {
  tool: string;
  requests: number;
  input_tokens: number | null;
  output_tokens: number | null;
  estimated_cost_usd: number;
  users: number;
  /** Contributing models whose token counts were measured. The token denominator. */
  models_measured: number;
  /** Contributing models excluded from the token sums. Non-zero ⇒ the sums are a FLOOR. */
  models_unmeasured: number;
}

/** Cost breakdown by user. Same nullable-token / floor-disclosure rules as `CostByTool`. */
export interface CostByUser {
  user: string;
  requests: number;
  input_tokens: number | null;
  output_tokens: number | null;
  estimated_cost_usd: number;
  tools: string[];
  models: string[];
  models_measured: number;
  models_unmeasured: number;
}

/** Cost breakdown by model.
 *  All three measured fields are nullable and MUST be distinguished from zero:
 *  a model with no invocation-log match has *unmeasured* tokens (`null`), while a
 *  model with `requests: 0` has a genuine measured zero. The two are otherwise
 *  indistinguishable, which is exactly why these are Optional rather than
 *  defaulted to 0. */
export interface CostByModel {
  model: string;
  requests: number;
  input_tokens: number | null;
  output_tokens: number | null;
  /** null when the model has no published rate or no measured tokens. */
  estimated_cost_usd: number | null;
  users: number;
}

/** Daily cost trend. */
export interface CostTrend {
  date: string;
  requests: number;
  estimated_cost_usd: number;
}

/** Cost attribution response. */
export interface CostAttributionResponse {
  period_days: number;
  total_requests: number;
  total_estimated_cost_usd: number;
  /** True when the total UNDERSTATES real spend: at least one model contributed only
   *  part of its priced tokens, because a leg with a published rate had no measured
   *  count and is therefore priced at $0.00. Read `note` for the model names. Present
   *  so a consumer does not have to parse prose to learn the figure is a floor. */
  total_cost_is_floor?: boolean;
  /** How many models contributed a floor rather than an exact cost. */
  models_partially_priced?: number;
  by_tool: CostByTool[];
  by_user: CostByUser[];
  by_model: CostByModel[];
  trend: CostTrend[];
  live: boolean;
  source: string;
  note?: string | null;
}

// ═══════════════════════════════════════════════════════════════════════════
// AI-DLC (AI-Driven Development Life Cycle) Types
// ═══════════════════════════════════════════════════════════════════════════

/** AI-DLC workflow stage. */
export interface AidlcStage {
  id: string;
  name: string;
  phase: 'inception' | 'construction' | 'operations';
  execution: 'always' | 'conditional';
  description: string;
}

/** AI-DLC project progress by phase. */
export interface AidlcProjectProgress {
  inception: number;
  construction: number;
  operations: number;
}

/** AI-DLC project. */
export interface AidlcProject {
  id: string;
  name: string;
  repository: string;
  current_phase: 'inception' | 'construction' | 'operations';
  current_stage: string;
  status: 'active' | 'paused' | 'completed' | 'blocked';
  last_activity: string;
  enabled_extensions: string[];
  progress: AidlcProjectProgress;
  violations: number;
  pending_approvals: number;
  team_members: string[];
}

/** AI-DLC extension (rule set). */
export interface AidlcExtension {
  id: string;
  name: string;
  category: 'security' | 'testing' | 'resiliency' | 'custom';
  rule_count: number;
  description: string;
  opt_in: boolean;
  blocking: boolean;
}

/** AI-DLC rule. */
export interface AidlcRule {
  id: string;
  extension_id: string;
  title: string;
  statement: string;
  verification_criteria: string[];
}

/** AI-DLC finding/violation. */
export interface AidlcFinding {
  id: string;
  project_id: string;
  rule_id: string;
  stage: string;
  severity: 'critical' | 'high' | 'medium' | 'low';
  status: 'open' | 'resolved' | 'waived';
  message: string;
  file?: string | null;
  line?: number | null;
  detected_at: string;
  resolved_at?: string | null;
}

/** AI-DLC code quality metrics. */
export interface AidlcCodeQuality {
  linting_score: number;
  security_score: number;
  duplication_pct: number;
}

/** AI-DLC test results. */
export interface AidlcTestResults {
  pass_rate: number;
  coverage_pct: number;
  total_tests: number;
}

/** AI-DLC NFR compliance. */
export interface AidlcNfrCompliance {
  token_consumption: number;
  execution_time_ms: number;
  cross_model_consistency: number;
}

/** AI-DLC evaluator metrics. */
export interface AidlcEvaluatorMetrics {
  project_id: string;
  timestamp: string;
  code_quality: AidlcCodeQuality;
  test_results: AidlcTestResults;
  nfr_compliance: AidlcNfrCompliance;
  semantic_score: number;
  overall_score: number;
}

/** AI-DLC audit log entry. */
export interface AidlcAuditEntry {
  id: string;
  project_id: string;
  timestamp: string;
  stage: string;
  action: 'stage-started' | 'stage-completed' | 'approval-requested' | 'approval-granted' | 'approval-rejected' | 'finding-detected' | 'finding-resolved';
  user?: string | null;
  details: string;
}

/** AI-DLC API responses. */
export interface AidlcStagesResponse {
  stages: AidlcStage[];
}

export interface AidlcExtensionsResponse {
  extensions: AidlcExtension[];
}

export interface AidlcRulesResponse {
  extension_id: string;
  rules: AidlcRule[];
}

export interface AidlcProjectsResponse {
  projects: AidlcProject[];
  total: number;
  live: boolean;
  source: string;
}

export interface AidlcFindingsResponse {
  findings: AidlcFinding[];
  total: number;
  by_severity: Record<string, number>;
  by_status: Record<string, number>;
  live: boolean;
  source: string;
}

export interface AidlcMetricsResponse {
  metrics: AidlcEvaluatorMetrics[];
  live: boolean;
  source: string;
}

export interface AidlcAuditResponse {
  entries: AidlcAuditEntry[];
  total: number;
  live: boolean;
  source: string;
}

/** AI-DLC harness types. */
export type AidlcHarnessType = 'claude-code' | 'kiro-ide' | 'kiro-cli' | 'codex-cli' | 'opencode' | 'q-desktop' | 'cursor' | 'copilot' | 'unknown';

/** Detection source for harness discovery. */
export type DetectionSource = 'cloudtrail' | 'config_file' | 'git_commit' | 'ide_telemetry';

/** AI-DLC harness instance (per user). */
export interface AidlcHarnessInstance {
  harness_type: AidlcHarnessType;
  user: string;
  version?: string | null;
  last_seen: string;
  request_count: number;
  models_used: string[];
  config_path?: string | null;
  last_commit_sha?: string | null;
  detection_method: 'cloudtrail' | 'config_file' | 'git_commit';
  detection_sources: DetectionSource[];
  detection_confidence: number;
}

/** AI-DLC harness aggregate stats. */
export interface AidlcHarnessStats {
  harness_type: AidlcHarnessType;
  display_name: string;
  user_count: number;
  total_requests: number;
  versions_seen: string[];
  last_activity?: string | null;
  detection_sources: DetectionSource[];
}

/** AI-DLC harness discovery response. */
export interface AidlcHarnessResponse {
  harnesses: AidlcHarnessStats[];
  instances: AidlcHarnessInstance[];
  total_users: number;
  total_requests: number;
  live: boolean;
  source: string;
  sources_used: DetectionSource[];
}

// ---------------------------------------------------------------------------
// Harness Backend Sandboxing Types
// ---------------------------------------------------------------------------

/** Harness backend types. */
export type HarnessBackend = 'cli' | 'sdk' | 'bedrock' | 'openai' | 'azure' | 'vertex';

/** Backend capabilities and restrictions. */
export interface BackendCapabilities {
  backend: HarnessBackend;
  allowed_tools: string[];
  blocked_tools: string[];
  can_write: boolean;
  can_execute: boolean;
  max_context_tokens: number;
  supports_streaming: boolean;
  supports_tool_use: boolean;
  requires_human_approval_for: string[];
  supports_mcp: boolean;
  supports_agents: boolean;
}

/** Response with all backend capabilities. */
export interface BackendCapabilitiesResponse {
  backends: BackendCapabilities[];
  standard_tools: string[];
}

/** Response with allowed tools for a backend. */
export interface BackendToolsResponse {
  backend: HarnessBackend;
  allowed_tools: string[];
  blocked_tools: string[];
  requires_approval: string[];
}

/** Tool validation result. */
export interface BackendToolValidation {
  allowed: boolean;
  reason: string;
  requires_approval: boolean;
}

/** Backend comparison response. */
export interface BackendComparisonResponse {
  backends: BackendCapabilities[];
  tool_matrix: Record<string, Record<string, 'allowed' | 'blocked' | 'approval' | 'not_available'>>;
}

/** Backend detection result. */
export interface BackendDetectionResult {
  backend: HarnessBackend;
  confidence: number;
  user_agent: string;
}

/** AI-DLC API. */
export const governAidlcApi = {
  /** Get AI-DLC workflow stages. */
  stages: async (): Promise<AidlcStagesResponse> =>
    (await client.get('/api/v1/govern/aidlc/stages')).data,

  /** Get available extensions. */
  extensions: async (): Promise<AidlcExtensionsResponse> =>
    (await client.get('/api/v1/govern/aidlc/extensions')).data,

  /** Get rules for an extension. */
  rules: async (extensionId: string): Promise<AidlcRulesResponse> =>
    (await client.get(`/api/v1/govern/aidlc/extensions/${extensionId}/rules`)).data,

  /** Discover AI-DLC projects. */
  projects: async (limit = 50): Promise<AidlcProjectsResponse> =>
    (await client.get('/api/v1/govern/aidlc/projects', { params: { limit } })).data,

  /** Get findings/violations. */
  findings: async (projectId?: string, limit = 100): Promise<AidlcFindingsResponse> =>
    (await client.get('/api/v1/govern/aidlc/findings', { params: { project_id: projectId, limit } })).data,

  /** Get evaluator metrics. */
  metrics: async (projectId?: string): Promise<AidlcMetricsResponse> =>
    (await client.get('/api/v1/govern/aidlc/metrics', { params: { project_id: projectId } })).data,

  /** Get audit log. */
  audit: async (projectId?: string, limit = 100): Promise<AidlcAuditResponse> =>
    (await client.get('/api/v1/govern/aidlc/audit', { params: { project_id: projectId, limit } })).data,

  /** Discover deployed harnesses.
   * @param days - Number of days of history to scan (default 7)
   * @param sources - Optional comma-separated list of detection sources: cloudtrail,config_file,git_commit
   */
  harnesses: async (days = 7, sources?: string): Promise<AidlcHarnessResponse> =>
    (await client.get('/api/v1/govern/aidlc/harnesses', { params: { days, source: sources } })).data,

  /** Get kill-switch status. */
  killswitchStatus: async (): Promise<KillswitchStatusResponse> =>
    (await client.get('/api/v1/govern/aidlc/killswitch-status')).data,

  /** Update kill-switch (ADMIN only). */
  updateKillswitch: async (disabled: boolean, reason?: string): Promise<KillswitchUpdateResponse> =>
    (await client.post('/api/v1/govern/aidlc/killswitch', { disabled, reason })).data,

  /** Get all backend capabilities. */
  backends: async (): Promise<BackendCapabilitiesResponse> =>
    (await client.get('/api/v1/govern/aidlc/backends')).data,

  /** Get backend comparison matrix. */
  backendComparison: async (): Promise<BackendComparisonResponse> =>
    (await client.get('/api/v1/govern/aidlc/backends/comparison')).data,

  /** Get allowed tools for a specific backend. */
  backendTools: async (backend: HarnessBackend): Promise<BackendToolsResponse> =>
    (await client.get(`/api/v1/govern/aidlc/backends/${backend}/tools`)).data,

  /** Validate a tool operation for a backend. */
  validateBackendOperation: async (backend: HarnessBackend, toolName: string, isWrite = false): Promise<BackendToolValidation> =>
    (await client.get(`/api/v1/govern/aidlc/backends/${backend}/validate`, {
      params: { tool_name: toolName, is_write: isWrite },
    })).data,

  /** Detect backend type from userAgent. */
  detectBackend: async (userAgent: string): Promise<BackendDetectionResult> =>
    (await client.get('/api/v1/govern/aidlc/backends/detect', { params: { user_agent: userAgent } })).data,
};

// ---------------------------------------------------------------------------
// Kill-switch types
// ---------------------------------------------------------------------------

/** Kill-switch status response. */
export interface KillswitchStatusResponse {
  disabled: boolean;
  source: 'env_var' | 'sentinel_file' | 'dynamodb' | 'none';
  reason?: string | null;
  disabled_at?: string | null;
  disabled_by?: string | null;
  env_var_active: boolean;
  sentinel_file_active: boolean;
}

/** Kill-switch update response. */
export interface KillswitchUpdateResponse {
  success: boolean;
  status: KillswitchStatusResponse;
  message: string;
}

// ---------------------------------------------------------------------------
// Govern Validation Panel — Adversarial validation for harness governance (VVAH)
// ---------------------------------------------------------------------------

/** Validation persona types. */
export type ValidationPersona = 'security_architect' | 'penetration_tester' | 'compliance_reviewer' | 'cross_repo_analyzer';

/** Target types for validation. */
export type ValidationTargetType = 'harness_action' | 'code_change' | 'policy_change';

/** Persona verdict options. */
export type PersonaVerdict = 'approve' | 'reject' | 'needs_review';

/** Final panel verdict. */
export type PanelVerdict = 'validated' | 'validation_failed' | 'needs_review';

/** Validation criterion with weight and scoring. */
export interface ValidationCriterion {
  name: string;
  label: string;
  weight: number;
  is_critical: boolean;
  score: number | null;
  rationale: string | null;
}

/** Finding from a single persona. */
export interface PersonaFinding {
  persona: ValidationPersona;
  verdict: PersonaVerdict;
  confidence: number;
  findings: string[];
  recommendations: string[];
  submitted_at: string;
  submitted_by: string | null;
}

/** Complete validation panel. */
export interface ValidationPanel {
  panel_id: string;
  target_type: ValidationTargetType;
  target_id: string;
  target_description: string | null;
  created_at: string;
  updated_at: string;
  created_by: string | null;
  finalized_at: string | null;
  finalized_by: string | null;
  criteria: ValidationCriterion[];
  persona_findings: PersonaFinding[];
  /**
   * Weighted score over SCORED criteria only. null = no criterion was scored, so there
   * is no score. Render as "not scored", never as 0 — the backend used to impute the
   * persona average into unscored criteria and report a confident 90% for a panel where
   * nothing had been assessed.
   */
  weighted_score: number | null;
  /** Fail-closed: false when any critical criterion is unscored. */
  critical_gates_passed: boolean | null;
  final_verdict: PanelVerdict | null;
  /** Coverage of the verdict — 2 of 4 criteria is a different claim from 4 of 4. */
  scored_criteria: number;
  total_criteria: number;
  /** Critical criteria nobody scored. Non-empty means the panel cannot validate. */
  unscored_critical_criteria: string[];
  /** Confidence-weighted persona opinion, reported as its own signal — NOT a criterion score. */
  persona_consensus_score: number | null;
}

/** Request to create a validation panel. */
export interface ValidationPanelCreateRequest {
  target_type: ValidationTargetType;
  target_id: string;
  target_description?: string;
}

/** Request to submit a persona finding. */
export interface ValidationPanelFindingRequest {
  persona: ValidationPersona;
  verdict: PersonaVerdict;
  confidence: number;
  findings: string[];
  recommendations: string[];
}

/** Govern Validation Panel API. */
export const governValidationApi = {
  /** Create a new validation panel. */
  createPanel: async (req: ValidationPanelCreateRequest): Promise<ValidationPanel> =>
    (await client.post('/api/v1/govern/validation/panels', req)).data,

  /** List validation panels. */
  listPanels: async (targetType?: ValidationTargetType, finalizedOnly = false, limit = 100): Promise<ValidationPanel[]> =>
    (await client.get('/api/v1/govern/validation/panels', {
      params: { target_type: targetType, finalized_only: finalizedOnly, limit },
    })).data,

  /** Get a validation panel by ID. */
  getPanel: async (panelId: string): Promise<ValidationPanel> =>
    (await client.get(`/api/v1/govern/validation/panels/${panelId}`)).data,

  /** Submit a persona finding. */
  submitFinding: async (panelId: string, req: ValidationPanelFindingRequest): Promise<ValidationPanel> =>
    (await client.post(`/api/v1/govern/validation/panels/${panelId}/findings`, req)).data,

  /** Finalize the panel verdict (ADMIN only). */
  finalizePanel: async (panelId: string): Promise<ValidationPanel> =>
    (await client.post(`/api/v1/govern/validation/panels/${panelId}/finalize`)).data,

  /** Update a criterion score. */
  updateCriterionScore: async (panelId: string, criterionName: string, score: number, rationale?: string): Promise<ValidationPanel> =>
    (await client.put(`/api/v1/govern/validation/panels/${panelId}/criteria/${criterionName}`, null, {
      params: { score, rationale },
    })).data,

  /** Delete a validation panel (ADMIN only). */
  deletePanel: async (panelId: string): Promise<ValidationPanel> =>
    (await client.delete(`/api/v1/govern/validation/panels/${panelId}`)).data,
};

// ---------------------------------------------------------------------------
// Harness Policy types
// ---------------------------------------------------------------------------

/** Tool access tier for harnesses. */
export type ToolTier = 'read_only' | 'read_write' | 'full';

/** Phase of harness workflow affecting tool access. */
export type HarnessPhase = 'discovery' | 'build' | 'validation';

/** Policy defining tool access and constraints for an AI harness. */
export interface HarnessPolicy {
  policy_id: string;
  harness_type: string;
  display_name: string;
  description?: string | null;
  allowed_tier: ToolTier;
  allowed_tools: string[];
  blocked_tools: string[];
  allowed_paths: string[];
  blocked_paths: string[];
  max_output_size_kb: number;
  max_file_size_kb: number;
  require_human_approval: boolean;
  approval_required_for: string[];
  enabled: boolean;
  created_at?: string | null;
  updated_at?: string | null;
}

/** Request to create a new harness policy. */
export interface HarnessPolicyCreate {
  harness_type: string;
  display_name?: string | null;
  description?: string | null;
  allowed_tier?: ToolTier;
  allowed_tools?: string[] | null;
  blocked_tools?: string[] | null;
  allowed_paths?: string[] | null;
  blocked_paths?: string[] | null;
  max_output_size_kb?: number;
  max_file_size_kb?: number;
  require_human_approval?: boolean;
  approval_required_for?: string[] | null;
}

/** Request to update a harness policy. */
export interface HarnessPolicyUpdate {
  display_name?: string | null;
  description?: string | null;
  allowed_tier?: ToolTier | null;
  allowed_tools?: string[] | null;
  blocked_tools?: string[] | null;
  allowed_paths?: string[] | null;
  blocked_paths?: string[] | null;
  max_output_size_kb?: number | null;
  max_file_size_kb?: number | null;
  require_human_approval?: boolean | null;
  approval_required_for?: string[] | null;
  enabled?: boolean | null;
}

/** Result of evaluating tool access for a harness. */
export interface ToolAccessEvaluation {
  allowed: boolean;
  reason: string;
  harness_type: string;
  tool_name: string;
  target_path?: string | null;
  requires_approval: boolean;
  tier_required?: ToolTier | null;
  policy_tier?: ToolTier | null;
}

/** Response containing list of harness policies. */
export interface HarnessPolicyListResponse {
  policies: HarnessPolicy[];
  total: number;
  live: boolean;
  source: string;
  note?: string | null;
}

/** Summary of tools available at each tier. */
export interface ToolTierSummary {
  tier: ToolTier;
  label: string;
  tools: string[];
  description: string;
}

/** Response with tier breakdown information. */
export interface TierBreakdownResponse {
  tiers: ToolTierSummary[];
  blocked_paths_default: string[];
}

/** Harness Policy API. */
export const governHarnessPolicyApi = {
  /** List all harness policies. */
  list: async (): Promise<HarnessPolicyListResponse> =>
    (await client.get('/api/v1/govern/harness-policy/policies')).data,

  /** Get tier breakdown. */
  tiers: async (): Promise<TierBreakdownResponse> =>
    (await client.get('/api/v1/govern/harness-policy/tiers')).data,

  /** Get policy for a harness type. */
  get: async (harnessType: string, phase?: HarnessPhase): Promise<HarnessPolicy> =>
    (await client.get(`/api/v1/govern/harness-policy/${harnessType}`, { params: { phase } })).data,

  /** Create a new policy. */
  create: async (request: HarnessPolicyCreate): Promise<HarnessPolicy> =>
    (await client.post('/api/v1/govern/harness-policy/policies', request)).data,

  /** Update a policy. */
  update: async (harnessType: string, update: HarnessPolicyUpdate): Promise<HarnessPolicy> =>
    (await client.put(`/api/v1/govern/harness-policy/${harnessType}`, update)).data,

  /** Delete a custom policy. */
  delete: async (harnessType: string): Promise<{ status: string; harness_type: string; message: string }> =>
    (await client.delete(`/api/v1/govern/harness-policy/${harnessType}`)).data,

  /** Evaluate tool access. */
  evaluate: async (
    harnessType: string,
    toolName: string,
    targetPath?: string,
    phase?: HarnessPhase
  ): Promise<ToolAccessEvaluation> =>
    (await client.post(`/api/v1/govern/harness-policy/${harnessType}/evaluate`, null, {
      params: { tool_name: toolName, target_path: targetPath, phase }
    })).data,

  /** Get allowed tools for a harness. */
  allowedTools: async (harnessType: string, phase?: HarnessPhase): Promise<string[]> =>
    (await client.get(`/api/v1/govern/harness-policy/${harnessType}/allowed-tools`, { params: { phase } })).data,
};

// ---------------------------------------------------------------------------
// Govern Harness Audit — VVAH-pattern audit artifacts for harness governance
// ---------------------------------------------------------------------------

/** Harness action types. */
export type HarnessActionType = 'discovery' | 'invocation' | 'tool_use' | 'validation';

/** Harness governance verdict. */
export type HarnessVerdict = 'allowed' | 'blocked' | 'needs_review';

/** Harness audit artifact. */
export interface HarnessAuditArtifact {
  artifact_id: string;
  harness_type: string;
  action_type: HarnessActionType;
  timestamp: string;
  user_identity: string;
  session_id?: string | null;
  model_id?: string | null;
  tool_name?: string | null;
  target_path?: string | null;
  input_hash?: string | null;
  output_hash?: string | null;
  duration_ms: number;
  token_count?: number | null;
  policy_evaluation?: Record<string, unknown> | null;
  gates_passed: string[];
  gates_failed: string[];
  verdict: HarnessVerdict;
}

/** Harness run summary statistics. */
export interface HarnessRunSummary {
  total_artifacts: number;
  by_action_type: Record<string, number>;
  by_verdict: Record<string, number>;
  total_duration_ms: number;
  total_tokens: number;
  gates_passed: number;
  gates_failed: number;
}

/** Harness run manifest. */
export interface HarnessRunManifest {
  run_id: string;
  harness_type: string;
  harness_version: string;
  started_at: string;
  completed_at?: string | null;
  user_identity: string;
  config_hash: string;
  git_sha?: string | null;
  artifacts: string[];
  summary: HarnessRunSummary;
}

/** Harness run manifest with full artifact details. */
export interface HarnessRunManifestWithArtifacts extends HarnessRunManifest {
  artifact_details: HarnessAuditArtifact[];
}

/** Harness Audit API. */
export const governHarnessAuditApi = {
  /** List recent harness runs. */
  listRuns: async (limit = 100): Promise<HarnessRunManifest[]> =>
    (await client.get('/api/v1/govern/harness-audit/runs', { params: { limit } })).data,

  /** Get a harness run with all artifacts. */
  getRun: async (runId: string): Promise<HarnessRunManifestWithArtifacts> =>
    (await client.get(`/api/v1/govern/harness-audit/runs/${runId}`)).data,

  /** Get a single artifact. */
  getArtifact: async (artifactId: string, runId?: string): Promise<HarnessAuditArtifact> =>
    (await client.get(`/api/v1/govern/harness-audit/artifacts/${artifactId}`, { params: { run_id: runId } })).data,

  /** List all artifacts for a run. */
  listRunArtifacts: async (runId: string): Promise<HarnessAuditArtifact[]> =>
    (await client.get(`/api/v1/govern/harness-audit/runs/${runId}/artifacts`)).data,
};

// ---------------------------------------------------------------------------
// Govern Policy Drift - Policy-reality drift detection
// ---------------------------------------------------------------------------

/** Drift type enum. */
export type DriftType = 'tier_violation' | 'path_violation' | 'unknown_harness';

/** Drift severity enum. */
export type DriftSeverity = 'critical' | 'high' | 'medium' | 'low';

/** CloudTrail evidence for a drift finding. */
export interface CloudTrailEvidence {
  event_id: string;
  event_name: string;
  event_source: string;
  event_time?: string | null;
  username?: string | null;
  user_agent?: string | null;
  request_params?: Record<string, unknown> | null;
  error_code?: string | null;
}

/** A single policy drift finding. */
export interface PolicyDriftFinding {
  finding_id: string;
  drift_type: DriftType;
  severity: DriftSeverity;
  policy_id: string;
  harness_type: string;
  expected: string;
  actual: string;
  evidence: CloudTrailEvidence;
  detected_at: string;
  resolved: boolean;
  resolved_at?: string | null;
  resolved_by?: string | null;
  resolution_note?: string | null;
}

/** Drift counts by severity. */
export interface DriftCountBySeverity {
  critical: number;
  high: number;
  medium: number;
  low: number;
}

/** Drift counts by type. */
export interface DriftCountByType {
  tier_violation: number;
  path_violation: number;
  unknown_harness: number;
}

/** Worst offender entry. */
export interface WorstOffender {
  identity: string;
  identity_type: string;
  finding_count: number;
  critical_count: number;
  high_count: number;
  most_common_drift?: DriftType | null;
  last_violation?: string | null;
}

/** Drift summary statistics. */
export interface DriftSummary {
  total_findings: number;
  unresolved_findings: number;
  by_severity: DriftCountBySeverity;
  by_type: DriftCountByType;
  compliance_gap_percentage: number;
  worst_offenders: WorstOffender[];
  policies_with_drift: string[];
}

/** Response from drift analysis. */
export interface DriftAnalysisResponse {
  findings: PolicyDriftFinding[];
  summary: DriftSummary;
  analysis_window_hours: number;
  total_events_analyzed: number;
  /**
   * When the backend actually ran the analysis (ISO 8601). The result is cached, so this can be
   * meaningfully older than the client's fetch time — display THIS, not `new Date()`.
   */
  last_analysis?: string | null;
  live: boolean;
  source: string;
  note?: string | null;
}

/** Response for drift findings list. */
export interface DriftFindingsListResponse {
  findings: PolicyDriftFinding[];
  total: number;
  unresolved: number;
  live: boolean;
  source: string;
  note?: string | null;
}

/** Response for drift summary. */
export interface DriftSummaryResponse {
  summary: DriftSummary;
  analysis_window_hours: number;
  live: boolean;
  source: string;
  note?: string | null;
}

/** Response for worst offenders. */
export interface WorstOffendersResponse {
  offenders: WorstOffender[];
  analysis_window_hours: number;
  live: boolean;
  source: string;
  note?: string | null;
}

/** Policy Drift API. */
export const governPolicyDriftApi = {
  /** Analyze policy-reality drift. */
  analyze: async (hours = 24): Promise<DriftAnalysisResponse> =>
    (await client.get('/api/v1/govern/policy-drift/analyze', { params: { hours } })).data,

  /** Get drift summary statistics. */
  summary: async (hours = 24): Promise<DriftSummaryResponse> =>
    (await client.get('/api/v1/govern/policy-drift/summary', { params: { hours } })).data,

  /** List drift findings with filters. */
  findings: async (params?: {
    drift_type?: DriftType;
    severity?: DriftSeverity;
    resolved?: boolean;
    limit?: number;
  }): Promise<DriftFindingsListResponse> =>
    (await client.get('/api/v1/govern/policy-drift/findings', { params })).data,

  /** Resolve a drift finding. */
  resolve: async (findingId: string, resolutionNote?: string): Promise<PolicyDriftFinding> =>
    (await client.post(`/api/v1/govern/policy-drift/findings/${findingId}/resolve`, {
      resolution_note: resolutionNote,
    })).data,

  /** Get worst offenders. */
  offenders: async (hours = 24, limit = 10): Promise<WorstOffendersResponse> =>
    (await client.get('/api/v1/govern/policy-drift/offenders', { params: { hours, limit } })).data,
};

// ---------------------------------------------------------------------------
// Govern Posture Score — Single metric for AI fleet governance health
// ---------------------------------------------------------------------------

/** Posture dimension types. */
export type PostureDimension =
  | 'policy_coverage'
  | 'killswitch_ready'
  | 'audit_completeness'
  | 'incident_response'
  | 'validation_coverage'
  | 'detection_breadth';

/** Letter grades for posture score. */
export type PostureGrade = 'A' | 'B' | 'C' | 'D' | 'F';

/** Trend direction for posture score. */
export type PostureTrend = 'improving' | 'stable' | 'degrading';

/** A specific finding that contributed to a dimension score. */
export interface DimensionFinding {
  item: string;
  status: string;
  detail?: string | null;
  /**
   * Points of the parent dimension's 0-100 score attributable to this item — same unit and
   * scale as DimensionScore.score, so a dimension's findings sum toward its score.
   *
   * NOT a -10..10 severity rating. The backend bound was -10..10 with the unit left unstated,
   * which rejected the two producers that did the arithmetic properly (killswitch_ready's
   * 40/20/20/20 check points, detection_breadth's 33.3 per active source) and took their whole
   * dimension down with them. If you render this, label it as points of the dimension score.
   */
  impact: number;
}

/**
 * Why a dimension has score === null. Distinguishes a measured empty result from a
 * calculation that failed — a bare null cannot, and the two demand opposite responses.
 */
export type UnscoredReason =
  /** Reached the store or API; it held no items. A measured zero, and therefore live data. */
  | 'nothing_assessed'
  /** The calculation raised. Nothing was verified, so assert nothing about this dimension. */
  | 'calculation_failed';

/** A recommended action to improve a dimension score. */
export interface DimensionRecommendation {
  action: string;
  impact: string;
  effort: string;
  priority: number;
}

/** Score and details for a single governance dimension. */
export interface DimensionScore {
  dimension: PostureDimension;
  label: string;
  description: string;
  /**
   * null when this dimension assessed nothing — render "not scored", never 0.
   *
   * Three dimensions used to return an arbitrary midpoint for an empty result set
   * (audit_completeness 50, validation_coverage 50, killswitch_ready 40 on its exception
   * path) and one returned 100 for "no incidents detected". Together they carried half the
   * weight, so half of a graded A-F posture score was invented. Measured on the reference
   * account, correcting it moved the score 56.8 (F) to 66.7 (D) at 50% measured weight.
   */
  score: number | null;
  /** Always set when score is null, always null when score is set. */
  unscored_reason?: UnscoredReason | null;
  weight: number;
  weighted_contribution: number | null;
  findings: DimensionFinding[];
  recommendations: DimensionRecommendation[];
  items_assessed: number;
  items_compliant: number;
  live: boolean;
  source: string;
  note?: string | null;
}

/** Overall governance posture score. */
export interface PostureScoreResponse {
  /** Weighted mean over MEASURED dimensions only, renormalised — see measured_weight_pct. */
  overall_score: number;
  grade: PostureGrade;
  grade_label: string;
  /**
   * Share of total dimension weight that produced a score at all, from live or seeded data
   * alike. The score and grade rest on this much of the model, so render it alongside them —
   * a D at 50% coverage is a different statement from a D at 100%.
   *
   * This is a COMPLETENESS figure, not a provenance one. For provenance read live_weight_pct.
   */
  measured_weight_pct: number;
  /**
   * Share of TOTAL weight that both produced a score and read live AWS data. Always
   * <= measured_weight_pct; the gap is score computed from seeded or fallback inputs, which
   * measured_weight_pct alone hid.
   */
  live_weight_pct?: number;
  /** Every dimension excluded from the overall score, for any reason. */
  unmeasured_dimensions: string[];
  /**
   * Subset of unmeasured_dimensions that DID produce a score but read seeded or fallback
   * input rather than live AWS data, so the score was excluded rather than averaged in.
   * These are the gap between measured_weight_pct and 100: a reader who sees a grade
   * without these named cannot tell how much of the model it covers.
   */
  unverified_dimensions?: string[];
  /**
   * Subset of unmeasured_dimensions whose calculation raised. Split out because the two
   * demand opposite responses: nothing-assessed is a governance gap to close,
   * failed-to-compute is a broken integration to fix. Surface these as an error state, not
   * as missing coverage.
   */
  failed_dimensions?: string[];
  dimensions: DimensionScore[];
  /**
   * null when NO trend has been measured — render it as absent, never as a direction.
   *
   * The backend needs at least two previously recorded calculations to compare against and
   * used to return 'stable' below that. "Stable" is a measurement claim, so on a cold
   * process the card asserted a stability nothing had observed, beside a sparkline that had
   * already been taught to say "Not measured" for the very same empty store. Nullable
   * rather than a 'stable' + flag pair precisely so this cannot be read by accident:
   * indexing a trend config by null yields nothing and forces the case to be handled.
   *
   * It is the normal state after a restart, not an edge case — the history store is
   * in-process. See trend_basis for how many points were available.
   */
  trend: PostureTrend | null;
  /** null exactly when trend is null. A 0.0 delta beside an absent trend reads as measured. */
  trend_delta: number | null;
  /**
   * How many previously recorded calculations the trend was computed from. 0 or 1 means
   * trend is null. Counts entries in an in-process store that is empty after a restart and
   * is not shared between replicas, so it describes process uptime, not tracking history.
   */
  trend_basis?: number;
  calculated_at: string;
  cached_at?: string | null;
  live: boolean;
  partial_live: boolean;
  source: string;
  note?: string | null;
}

/** A prioritized action to improve the overall posture score. */
export interface PostureRecommendation {
  action: string;
  dimension: PostureDimension;
  current_score: number;
  projected_score: number;
  overall_impact: number;
  effort: string;
  priority: number;
  reasoning: string;
}

/** Response for recommendations endpoint. */
export interface PostureRecommendationsResponse {
  recommendations: PostureRecommendation[];
  current_score: number;
  current_grade: PostureGrade;
  projected_score: number;
  projected_grade: PostureGrade;
  live: boolean;
  source: string;
}

/** A single point in posture score history. */
export interface PostureHistoryEntry {
  timestamp: string;
  overall_score: number;
  grade: PostureGrade;
  dimensions: Record<PostureDimension, number>;
  note?: string | null;
}

/** Response for history endpoint. */
export interface PostureHistoryResponse {
  entries: PostureHistoryEntry[];
  period_days: number;
  current_score: number;
  period_start_score: number;
  /** null when fewer than two entries fall in the window. A single point is not a trend. */
  trend?: PostureTrend | null;
  /** null exactly when trend is null. */
  trend_delta?: number | null;
  live: boolean;
  source: string;
  /**
   * Whether this history is stored durably. Always false today — the backend store is a
   * class-level list in process memory, so it is empty after a restart and differs per
   * replica.
   *
   * A DIFFERENT claim from `live`, and both matter: `live: true` says these points are real
   * calculations AVA performed, `persisted: false` says the list holding them will not be
   * there tomorrow. Do not present this series as a retrieved governance history.
   */
  persisted?: boolean;
  /** Honest note on how this history is stored. */
  note?: string | null;
}

/** Posture Score API. */
export const governPostureScoreApi = {
  /** Get current governance posture score. */
  score: async (): Promise<PostureScoreResponse> =>
    (await client.get('/api/v1/govern/posture-score/score')).data,

  /** Get detailed breakdown of all dimensions. */
  dimensions: async (): Promise<DimensionScore[]> =>
    (await client.get('/api/v1/govern/posture-score/dimensions')).data,

  /** Get detailed info for a specific dimension. */
  dimension: async (dimension: PostureDimension): Promise<DimensionScore> =>
    (await client.get(`/api/v1/govern/posture-score/dimensions/${dimension}`)).data,

  /** Get prioritized recommendations to improve score. */
  recommendations: async (): Promise<PostureRecommendationsResponse> =>
    (await client.get('/api/v1/govern/posture-score/recommendations')).data,

  /** Get posture score history for trend analysis. */
  history: async (days = 30): Promise<PostureHistoryResponse> =>
    (await client.get('/api/v1/govern/posture-score/history', { params: { days } })).data,
};

// ═══════════════════════════════════════════════════════════════════════════════
// Compliance Evidence Chain Types & API
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Instruments the Compliance Evidence Chain models.
 *
 * NOT the 15-framework compliance catalog. That one is `COMPLIANCE_CENTER_FRAMEWORKS` in
 * `components/govern/mockData.ts`, which exports an unrelated OBJECT type that collides with
 * this name — if you are reaching for a framework's controls, sections or attestations, you
 * want that one. This union is only the ids this Evidence Chain holds AVA-control mappings
 * for, and `nist-ai-rmf` / `iso-42001` are the same STRING as the catalog's ids while being
 * different objects with different control-id namespaces.
 *
 * `nist-sp-800-53-r5` and `cri-profile` are MODELLED BUT UNMAPPED: they carry no control
 * mappings, so their rows report `mapped: false` with a reason. Render the reason, never a
 * percentage — see `ComplianceFrameworkInfo.mapped`.
 */
export type ComplianceFramework =
  | 'soc2'
  | 'nist-ai-rmf'
  | 'iso-42001'
  | 'ffiec'
  | 'pci-dss'
  | 'gdpr-ai'
  | 'nist-sp-800-53-r5'
  | 'cri-profile';

/** Evidence collection status for compliance. */
/**
 * 'illustrative' means evidence exists for the control but is a worked example, not a
 * reading from the named source. It is distinct from 'collected' because "collected" is the
 * claim an auditor relies on — 11 of the 12 backend collectors return hardcoded literals,
 * and reporting those as 'collected' made the Compliance Evidence Chain assert full SOC 2
 * coverage (7/7, 100%) when only the kill-switch reader measured anything (1/7, 14.3%).
 */
export type ComplianceEvidenceStatus = 'collected' | 'pending' | 'gap' | 'expired' | 'illustrative';

/** Types of compliance evidence that can be collected. */
export type ComplianceEvidenceType =
  | 'killswitch_status'
  | 'audit_artifact'
  | 'validation_panel'
  | 'policy_config'
  | 'incident_metrics'
  | 'tool_tier_config'
  | 'path_jail_config'
  | 'cloudtrail_events'
  | 'approval_workflow'
  | 'access_log'
  | 'drift_detection'
  | 'posture_score';

/** AVA internal controls. */
export type AvaControl =
  | 'killswitch'
  | 'audit_artifacts'
  | 'validation_panels'
  | 'tool_tiers'
  | 'path_jailing'
  | 'harness_policies'
  | 'candidate_incidents'
  | 'cloudtrail_integration'
  | 'rbac'
  | 'approval_workflows'
  | 'adversarial_review'
  | 'drift_detection'
  | 'posture_scoring'
  | 'harness_detection';

/** Framework info returned by list endpoint. */
export interface ComplianceFrameworkInfo {
  id: ComplianceFramework;
  name: string;
  control_count: number;
  description: string;
  /**
   * Whether AVA holds control mappings for this framework at all.
   *
   * `false` means MODELLED, NOT MAPPED — the framework is listed so its absence is visible,
   * but no control is crosswalked to an AVA control. **Do not render a percentage or a
   * ratio for these rows.** `control_count: 0` on its own cannot be distinguished from a
   * framework whose mappings are missing, which is why the server sends this rather than
   * letting each surface infer it from the zero.
   */
  mapped?: boolean;
  /** Why the framework carries no mappings. Non-null exactly when `mapped` is false. */
  unmapped_reason?: string | null;
}

/** List frameworks response. */
export interface FrameworkListResponse {
  frameworks: ComplianceFrameworkInfo[];
  total: number;
}

/** Coverage metrics for a framework. */
export interface FrameworkCoverageResponse {
  framework: ComplianceFramework;
  framework_name: string;
  total_controls: number;
  covered_controls: number;
  pending_controls: number;
  gap_controls: number;
  coverage_percentage: number;
  last_updated?: string | null;
  /**
   * Whether AVA holds control mappings for this framework at all.
   *
   * When `false`, every count above is zero and NONE of it is a measurement — the estate
   * does not exist. A `0%` dial or a "0 gaps" tile drawn from this payload asserts a
   * compliance failure that was never assessed, so branch on this before rendering any
   * figure. `gap_controls: 0` is especially misleading here: it reads as "no gaps" when
   * nothing is mapped at all.
   */
  mapped?: boolean;
  /** Why the framework carries no mappings. Non-null exactly when `mapped` is false. */
  unmapped_reason?: string | null;
  /** False today, always. `coverage_percentage` is computed over a process-memory store,
   *  so it is not reproducible across workers or restarts. See `EvidenceExport.persisted`. */
  persisted?: boolean;
  /** The server's durability disclosure, verbatim. */
  note?: string | null;
}

/** Mapping from framework control to AVA controls. */
export interface ControlMapping {
  framework: ComplianceFramework;
  control_id: string;
  control_name: string;
  description: string;
  ava_controls: AvaControl[];
  evidence_types: ComplianceEvidenceType[];
  priority: 'critical' | 'high' | 'medium' | 'low';
  notes?: string | null;
}

/** Control mappings response. */
export interface ControlMappingsResponse {
  framework: ComplianceFramework;
  framework_name: string;
  mappings: ControlMapping[];
  total: number;
}

/** A piece of collected compliance evidence. */
export interface ComplianceEvidenceItem {
  evidence_id: string;
  control_mapping_id: string;
  evidence_type: ComplianceEvidenceType;
  source: string;
  data: Record<string, unknown>;
  collected_at: string;
  validity_period_days: number;
  status: ComplianceEvidenceStatus;
  collected_by: string;
  /** 'measured' = read from `source`; 'illustrative' = a worked example. */
  provenance?: 'measured' | 'illustrative';
}

/** Compliance evidence collection response. */
export interface ComplianceEvidenceResponse {
  control_mapping_id: string;
  evidence_items: ComplianceEvidenceItem[];
  status: ComplianceEvidenceStatus;
  total: number;
  /**
   * False today, always — these items are held in a class-level dict in process memory.
   *
   * THE FOURTH AND LAST OF THIS GROUP, and arguably the one that most needed it: this is
   * the endpoint that returns the stored evidence items THEMSELVES, so it is the one a
   * caller is most likely to believe was retrieved from somewhere durable. I added the
   * field to the other three interfaces on 2026-11-20 and missed this one; it was caught
   * by review, not by a gate, which is the argument for the derived field-parity census in
   * `GOVERN_HONESTY_AXES.md` rather than fixing these by hand one at a time.
   *
   * See `EvidenceExport.persisted` for why it is hardcoded rather than computed.
   */
  persisted?: boolean;
  /**
   * The server's disclosure, verbatim — render it, do not paraphrase it.
   *
   * A paraphrase of this exact note in `operations/OpsCompliance.tsx` dropped two of its
   * three clauses (the per-worker divergence, and "nothing here is tamper-evident").
   * **Restating a note in your own words freezes it at the moment you wrote it, so later
   * clauses never arrive** — the paraphrase is the mechanism, not a cosmetic choice.
   */
  note?: string | null;
}

/** Coverage status for a single compliance control. */
export interface ComplianceControlCoverage {
  control_id: string;
  control_name: string;
  description: string;
  ava_controls: string[];
  evidence_status: ComplianceEvidenceStatus;
  evidence_count: number;
  last_evidence_at?: string | null;
  gap_reason?: string | null;
}

/** Full compliance report. */
export interface ComplianceReport {
  report_id: string;
  framework: ComplianceFramework;
  framework_name: string;
  coverage_percentage: number;
  total_controls: number;
  covered_controls: number;
  pending_controls: number;
  gap_controls: number;
  control_coverages: ComplianceControlCoverage[];
  evidence_items: ComplianceEvidenceItem[];
  gaps: string[];
  generated_at: string;
  generated_by: string;
  validity_days: number;
  /** False today, always — the evidence behind this report is held in process memory.
   *  See `EvidenceExport.persisted`, which carries the full reasoning. */
  persisted?: boolean;
  /** The server's durability and tamper-evidence disclosure, verbatim. */
  note?: string | null;
}

/** Auditor-ready evidence export. */
export interface EvidenceExport {
  export_id: string;
  framework: ComplianceFramework;
  framework_name: string;
  export_format: string;
  generated_at: string;
  generated_by: string;
  organization: string;
  reporting_period_start: string;
  reporting_period_end: string;
  report: ComplianceReport;
  evidence_summary: Record<string, number>;
  attestation_statement: string;
  /**
   * FALSE TODAY, ALWAYS. The evidence store is a class-level dict in process memory.
   *
   * THIS IS THE MOST CONSEQUENTIAL FIELD THAT WAS MISSING FROM THIS FILE. It was absent
   * until 2026-11-20 while the backend published it, on an interface that carries an
   * `attestation_statement` — so an AUDITOR-FACING EXPORT could imply durability and
   * tamper-evidence that do not exist, and no consumer had any way to learn otherwise.
   *
   * It is a FIELD rather than prose so a machine consumer can gate on it, and it is
   * hardcoded `false` rather than computed — a computed value would read `true` the day
   * someone adds a cache, which is not the same as durability. Read the backend's
   * `STORAGE_NOT_PERSISTED_NOTE` before rendering any claim about this export's standing.
   */
  persisted?: boolean;
  /**
   * The server's disclosure, verbatim. Rendered rather than summarised, because the
   * summary is what gets lost: it says the store "does not survive a restart", that with
   * multiple workers "two identical requests can return different results", and that
   * "despite the 'Evidence Chain' name there is no hash chain, digest or chain of
   * custody: nothing here is tamper-evident. Do not treat this as a durable or auditable
   * record."
   */
  note?: string | null;
}

/** Bulk collect response. */
export interface BulkCollectResponse {
  framework: string;
  controls_processed: number;
  errors: { control_id: string; error: string }[];
  success: boolean;
}

/**
 * Compliance Evidence Chain API — live control/coverage/evidence endpoints under
 * `/api/v1/govern/compliance-evidence`.
 *
 * READ THIS BEFORE BADGING ANYTHING. None of these responses carry a `live`/`source`/`note`
 * triple, so there is no envelope to read honesty off. Honesty lives one level down, per
 * evidence item, in `ComplianceEvidenceItem.provenance`:
 *
 *   'measured'     — actually read from the named `source`.
 *   'illustrative' — a worked example. 11 of the 12 backend collectors return hardcoded
 *                    literals, so this is the common case.
 *
 * and per control, in `ComplianceControlCoverage.evidence_status`, where 'illustrative' is a
 * distinct status from 'collected' precisely because "collected" is the claim an auditor
 * relies on. A page badge must therefore COUNT measured items, not OR the call's success:
 * the framework coverage endpoint derives coverage from real AVA control state, and for
 * SOC 2 that is 1 of 7 controls covered (14.3%) — the kill-switch reader — mapped to
 * tool_tiers / path_jailing / rbac. Rendering that as a live 100% is the exact failure this
 * split exists to prevent.
 *
 * `coverage_percentage` is a server-side number over a real denominator
 * (`total_controls`), so it is safe to show as-is; do not recompute it from a filtered list.
 */
export const governComplianceEvidenceApi = {
  /** List all supported compliance frameworks with control counts.
   *  GET /compliance-evidence/frameworks */
  listFrameworks: async (): Promise<FrameworkListResponse> =>
    (await client.get('/api/v1/govern/compliance-evidence/frameworks')).data,

  /** Coverage metrics for one framework, derived from ACTUAL AVA control state.
   *  GET /compliance-evidence/frameworks/{framework}/coverage — 404 on an unknown framework.
   *
   *  `gap_controls` are requirements with no AVA control mapped at all; `pending_controls`
   *  are mapped but unevidenced. Those are different conversations with an auditor. */
  getCoverage: async (framework: ComplianceFramework): Promise<FrameworkCoverageResponse> =>
    (await client.get(`/api/v1/govern/compliance-evidence/frameworks/${framework}/coverage`)).data,

  /** Framework control -> AVA control mappings and the evidence each requires.
   *  GET /compliance-evidence/frameworks/{framework}/controls */
  getControlMappings: async (framework: ComplianceFramework): Promise<ControlMappingsResponse> =>
    (await client.get(`/api/v1/govern/compliance-evidence/frameworks/${framework}/controls`)).data,

  /** Get or collect evidence for one control. Collection is triggered on first read.
   *  GET /compliance-evidence/frameworks/{framework}/evidence/{controlId}
   *  Check `provenance` on every returned item before calling it evidence. */
  getEvidence: async (framework: ComplianceFramework, controlId: string): Promise<ComplianceEvidenceResponse> =>
    (await client.get(`/api/v1/govern/compliance-evidence/frameworks/${framework}/evidence/${controlId}`)).data,

  /** Force re-collection for one control, discarding cached evidence.
   *  POST /compliance-evidence/frameworks/{framework}/evidence/{controlId}/refresh (OPERATOR) */
  refreshEvidence: async (framework: ComplianceFramework, controlId: string): Promise<ComplianceEvidenceResponse> =>
    (await client.post(`/api/v1/govern/compliance-evidence/frameworks/${framework}/evidence/${controlId}/refresh`)).data,

  /** Generate a full report (collects evidence for every control first).
   *  GET /compliance-evidence/frameworks/{framework}/report (OPERATOR) — slow by design. */
  generateReport: async (framework: ComplianceFramework): Promise<ComplianceReport> =>
    (await client.get(`/api/v1/govern/compliance-evidence/frameworks/${framework}/report`)).data,

  /** Export an auditor-ready evidence package.
   *  GET /compliance-evidence/frameworks/{framework}/export (OPERATOR).
   *  `format` is validated server-side; anything but json|csv is a 400. */
  exportEvidence: async (framework: ComplianceFramework, format: 'json' | 'csv' = 'json'): Promise<EvidenceExport> =>
    (await client.get(`/api/v1/govern/compliance-evidence/frameworks/${framework}/export`, { params: { format } })).data,

  /** Collect evidence for every control in a framework.
   *  POST /compliance-evidence/frameworks/{framework}/collect-all (OPERATOR).
   *  `controls_processed` counts attempts that did not raise — NOT controls now evidenced.
   *  Re-read coverage afterwards rather than inferring success from this number. */
  collectAll: async (framework: ComplianceFramework): Promise<BulkCollectResponse> =>
    (await client.post(`/api/v1/govern/compliance-evidence/frameworks/${framework}/collect-all`)).data,
};

// ─────────────────────────── Govern LLM Quality API ───────────────────────────
// LLM output quality monitoring via CloudWatch custom metrics and Bedrock Guardrails

export type LlmQualityDimension =
  | 'groundedness' | 'relevance' | 'coherence' | 'harmful_rate'
  | 'refusal_rate' | 'latency_p99' | 'tokens_per_response' | 'citation_accuracy';

/**
 * ONE MEASURED CloudWatch datapoint. There is no such thing as an unmeasured
 * `LlmQualityMetric`: a dimension with no datapoint is absent from
 * `LlmQualitySnapshot.metrics` and named in `unmeasured_dimensions` instead.
 */
export interface LlmQualityMetric {
  dimension: LlmQualityDimension;
  value: number;
  unit: string;
  model_id?: string;
  use_case?: string;
  timestamp: string;
  /** The CloudWatch MetricName this value was read from. */
  metric_name?: string | null;
  /**
   * Age of the datapoint at read time. A dimension can be measured AND stale, which
   * are different claims -- on 2026-11-16 `relevance_score` was ~31h old while
   * `groundedness_score` was current to the minute, and both were real.
   */
  age_seconds?: number | null;
}

export interface LlmQualitySnapshot {
  /**
   * ONLY the dimensions that returned a CloudWatch datapoint. NOT total over
   * `LlmQualityDimension` -- look a dimension up with `.find()` and render the absent
   * case as unmeasured. It used to be total, filled from a server-side `_MOCK_VALUES`
   * table, which put invented numbers under a Live badge.
   */
  metrics: LlmQualityMetric[];
  period_minutes: number;
  namespace?: string;
  measured_dimensions?: LlmQualityDimension[];
  /** Asked for, no datapoint. Render as unmeasured, never as 0. */
  unmeasured_dimensions?: LlmQualityDimension[];
  /** A SUBSET of `measured_dimensions`, not a third bucket. */
  stale_dimensions?: LlmQualityDimension[];
  stale_after_seconds?: number;
  live: boolean;
  source: string;
  note?: string;
}

export interface LlmQualityTrend {
  dimension: LlmQualityDimension;
  label?: string;
  /** EMPTY when no series exists. Never a generated stand-in series. */
  datapoints: { timestamp: string; value: number; unit?: string }[];
  period_hours: number;
  /** The CloudWatch MetricName queried, present on the absent arm too. */
  metric_name?: string | null;
  live: boolean;
  source?: string;
  note?: string | null;
}

export interface LlmMonitoringStatus {
  guardrail_monitoring_active: boolean;
  custom_metrics_active: boolean;
  /**
   * llm- prefixed alarms found. DescribeAlarms is capped at 100 records, so this can be a
   * page rather than the set; when it is, `note` says so. Do not present its length as a
   * total without rendering `note`.
   */
  active_alarms: string[];
  alarms_in_alarm: string[];
  dashboard_deployed: boolean;
  namespace: string;
  live: boolean;
  source: string;
  /**
   * Honest-degrade caveat. Set whenever any field above could not be measured (alarm list
   * truncated, DescribeAlarms or GetDashboard failed, malformed request, AWS unreachable)
   * and also carries the cache stamp on a cached live read. Must be rendered: a truncated
   * alarm count with no caveat reads as a total.
   */
  note?: string | null;
}

export const governLlmQualityApi = {
  status: async (): Promise<LlmMonitoringStatus> =>
    (await client.get('/api/v1/govern/llm-quality/status')).data,

  metrics: async (periodMinutes = 5): Promise<LlmQualitySnapshot> =>
    (await client.get('/api/v1/govern/llm-quality/metrics', { params: { period_minutes: periodMinutes } })).data,

  trend: async (dimension: LlmQualityDimension, hours = 24): Promise<LlmQualityTrend> =>
    (await client.get(`/api/v1/govern/llm-quality/metrics/${dimension}/trend`, { params: { hours } })).data,

  deployDashboard: async (): Promise<{ dashboard_name: string }> =>
    (await client.post('/api/v1/govern/llm-quality/dashboard')).data,

  createAlarms: async (): Promise<{ alarm_names: string[] }> =>
    (await client.post('/api/v1/govern/llm-quality/alarms')).data,
};

// ---------------------------------------------------------------------------
// Govern Path Jail — Rule management for harness path security
// ---------------------------------------------------------------------------

/** Pattern matching type for path rules. */
export type PathJailPatternType = 'glob' | 'regex' | 'exact';

/** Scope of a path jail rule. */
export type PathJailRuleScope = 'global' | 'harness';

/** Types of path jail violations. */
export type PathJailViolationType = 'traversal_attack' | 'symlink_escape' | 'absolute_outside' | 'blocked_pattern' | 'not_allowed';

/**
 * A path jailing rule.
 *
 * `persisted` is the field to read before letting any surface imply this rule is configured
 * state. It is `false` for EVERY rule the backend serves today, defaults included: the rule
 * set is a module-level Python list held in process memory, so a rule created or edited
 * through this API does not survive a restart, and with multiple worker processes each
 * worker holds a different list. Disabling a built-in credential-blocking pattern is just as
 * temporary and reverts silently. The rules ARE enforced for the life of the process — this
 * is not "fake data" — but they are not stored configuration, and an editor that does not
 * say so lets an operator believe they have configured a security control.
 *
 * `note` is per-rule and is usually null; the whole-set explanation lives on
 * `PathJailRulesResponse.note`. Render whichever is present verbatim.
 *
 * Both are optional because a backend predating them omits them — and an ABSENT `persisted`
 * must not be read as `true`. Test `=== false` to assert non-persistence and `=== true` to
 * assert persistence; `undefined` means the response cannot say.
 */
export interface PathJailRule {
  id: string;
  pattern: string;
  pattern_type: PathJailPatternType;
  description: string;
  scope: PathJailRuleScope;
  harness_types: string[];
  enabled: boolean;
  is_default: boolean;
  created_at: string;
  updated_at?: string | null;
  /** `false` = this rule is in process memory only. `undefined` = the response cannot say. */
  persisted?: boolean;
  note?: string | null;
}

/** Request to create a new path jail rule. */
export interface PathJailRuleCreate {
  pattern: string;
  pattern_type?: PathJailPatternType;
  description?: string;
  scope?: PathJailRuleScope;
  harness_types?: string[];
  enabled?: boolean;
}

/** Request to update a path jail rule. */
export interface PathJailRuleUpdate {
  pattern?: string;
  pattern_type?: PathJailPatternType;
  description?: string;
  scope?: PathJailRuleScope;
  harness_types?: string[];
  enabled?: boolean;
}

/**
 * Response containing all path jail rules.
 *
 * There is deliberately NO `live` flag here, so there is no envelope to badge liveness off
 * and a surface showing these rules must NOT render a `LiveDataBadge`. What the envelope
 * does carry is `persisted`, which is the honesty field for this endpoint: `false` means the
 * whole rule set is a module-level in-process list, and `note` is the backend's own
 * paragraph explaining what that costs (no restart survival, divergence across workers,
 * silent reversion of a disabled default). Render `note` verbatim.
 *
 * Optional because a backend predating them omits them. An absent `persisted` is NOT `true`.
 */
export interface PathJailRulesResponse {
  rules: PathJailRule[];
  total: number;
  default_count: number;
  custom_count: number;
  /** `false` = the whole rule set lives in process memory. `undefined` = cannot say. */
  persisted?: boolean;
  note?: string | null;
}

/** Request to test a path against rules. */
export interface PathTestRequest {
  path: string;
  harness_type?: string;
}

/** Result of testing a path against rules. */
export interface PathTestResult {
  path: string;
  would_be_blocked: boolean;
  matching_rules: PathJailRule[];
  reason: string;
}

/** Request to test one pattern against one path (previewing an unsaved rule). */
export interface PatternTestRequest {
  path: string;
  pattern: string;
  pattern_type?: PathJailPatternType;
}

/** Result of testing one pattern against one path.
 *
 * `matched` rather than `would_be_blocked`: this asks only whether the pattern matches.
 * Traversal and absolute paths are refused before any rule is consulted, so a path can match
 * no pattern and still be blocked - use `testPath` for the full verdict.
 */
export interface PatternTestResult {
  path: string;
  pattern: string;
  pattern_type: PathJailPatternType;
  matched: boolean;
  reason: string;
}

/** A recorded path jail violation. */
export interface PathJailViolation {
  id: string;
  timestamp: string;
  path: string;
  harness_type: string;
  user_identity: string;
  violation_type: PathJailViolationType;
  matched_rule_id?: string | null;
  matched_pattern?: string | null;
  details: string;
}

/**
 * Response containing recent violations.
 *
 * `live` / `source` / `note` were added when the backend's five hardcoded
 * `# Sample violations for demo` literals were removed. Nothing records path jail
 * violations, so this is always `live=false` with an empty list today — and the
 * distinction matters: `live=false` means UNMEASURED, not "no attempts were made".
 * Never render `violations.length` as a clean bill of health when `live` is false.
 */
export interface PathJailViolationsResponse {
  violations: PathJailViolation[];
  total: number;
  live?: boolean;
  source?: string;
  note?: string | null;
}

/** Path Jail API. */
export const governPathJailApi = {
  /** List all path jail rules. */
  listRules: async (includeDisabled = false): Promise<PathJailRulesResponse> =>
    (await client.get('/api/v1/govern/path-jail/rules', { params: { include_disabled: includeDisabled } })).data,

  /** Get a specific rule by ID. */
  getRule: async (ruleId: string): Promise<PathJailRule> =>
    (await client.get(`/api/v1/govern/path-jail/rules/${ruleId}`)).data,

  /** Create a new custom path jail rule. */
  createRule: async (request: PathJailRuleCreate): Promise<PathJailRule> =>
    (await client.post('/api/v1/govern/path-jail/rules', request)).data,

  /** Update a path jail rule. */
  updateRule: async (ruleId: string, update: PathJailRuleUpdate): Promise<PathJailRule> =>
    (await client.put(`/api/v1/govern/path-jail/rules/${ruleId}`, update)).data,

  /** Delete a custom path jail rule. */
  deleteRule: async (ruleId: string): Promise<{ status: string; rule_id: string }> =>
    (await client.delete(`/api/v1/govern/path-jail/rules/${ruleId}`)).data,

  /** Test a path against all active rules. */
  testPath: async (request: PathTestRequest): Promise<PathTestResult> =>
    (await client.post('/api/v1/govern/path-jail/test', request)).data,

  /** Test one pattern against one path, for previewing a rule that is not saved yet. */
  testPattern: async (request: PatternTestRequest): Promise<PatternTestResult> =>
    (await client.post('/api/v1/govern/path-jail/test-pattern', request)).data,

  /** Get recent path jail violations. */
  getViolations: async (limit = 10, harnessType?: string): Promise<PathJailViolationsResponse> =>
    (await client.get('/api/v1/govern/path-jail/violations', { params: { limit, harness_type: harnessType } })).data,

  /** Get default blocked patterns. */
  getDefaultPatterns: async (): Promise<{ patterns: Array<{ pattern: string; description: string }>; total: number }> =>
    (await client.get('/api/v1/govern/path-jail/default-patterns')).data,

  /** Get rules for a specific harness type. */
  getHarnessOverrides: async (harnessType: string): Promise<PathJailRulesResponse> =>
    (await client.get(`/api/v1/govern/path-jail/harness-overrides/${harnessType}`)).data,
};

// ---------------------------------------------------------------------------
// Govern Capacity — AWS Service Quotas for capacity management
// ---------------------------------------------------------------------------

/**
 * Status of a quota based on usage percentage.
 *
 * `not_assessed` is the fifth value and it is neither reassuring nor alarming on purpose.
 * A quota whose usage cannot be compared to its limit is not critical and is not healthy
 * either, and it must not be rendered as either. See `ServiceQuota.usage_pct`.
 */
export type QuotaStatus = 'ok' | 'attention' | 'warning' | 'critical' | 'not_assessed';

/**
 * Individual service quota with current usage.
 *
 * ── `usage` AND `usage_pct` ARE NULLABLE, AND THE NULL IS THE POINT ────────────────
 *
 * Both were plain `number` and the backend sent 0.0 for every quota it could not measure,
 * so the dashboard drew a confident "0% of limit" for three different situations:
 * no CloudWatch usage metric published (67 of 92 quotas in us-east-1), a metric that
 * returned no datapoint (19 of 92), and a published limit of 0 (5 of 92). A genuinely
 * measured zero still arrives as `usage: 0`, `usage_pct: 0`, `status: 'ok'`.
 *
 * The same fields also carried a FALSE RED. `AWS/Usage` `CallCount` accumulates over
 * whatever CloudWatch period is requested, and the backend asked for an hour and divided
 * by a PER-SECOND limit: `L-B83CA9E3` ("ListAgents requests per second", limit 10/s)
 * reported 118 / 10 = 1180% `critical` off 118 calls spread over an hour. Those rate
 * quotas now arrive as `not_assessed` with `usage_pct: null`.
 *
 * TREAT A NULL EXPLICITLY. `null < 70` is TRUE in JavaScript and `Math.round(null / 10 *
 * 100)` is 0, so every arithmetic and comparison path here will silently file an
 * unassessed quota as perfectly healthy unless the null is checked first.
 */
export interface ServiceQuota {
  service_code: string;
  service_name: string;
  quota_code: string;
  quota_name: string;
  value: number;
  unit: string;
  /**
   * Usage read from the CloudWatch metric AWS names for this quota. `null` means it was
   * NOT measured — never 0 as a stand-in. Read it with `usage_window_seconds`: for a
   * `Sum` metric the number IS the window, and 118 means nothing until you know whether
   * the window was a second or an hour.
   */
  usage: number | null;
  /**
   * Usage as a percentage of the limit, or `null` when that share is UNDEFINED rather
   * than zero — no measurement, a limit of 0, or a rate quota whose period CloudWatch
   * cannot resolve. When `null`, `not_assessed_reason` says which.
   */
  usage_pct: number | null;
  /** The CloudWatch Period the `usage` figure covers, in seconds. */
  usage_window_seconds?: number | null;
  /** The normalisation applied, set only when `usage_pct` is a defensible number. */
  usage_basis?: string | null;
  /** Why `usage_pct` is null. Set if and only if `status === 'not_assessed'`. */
  not_assessed_reason?: string | null;
  adjustable: boolean;
  global_quota: boolean;
  status: QuotaStatus;
}

/**
 * Response containing all AI-relevant service quotas.
 *
 * THE COMPLETENESS SPLIT WAS ALREADY ON THE WIRE AND WAS NOT DECLARED HERE. The backend
 * (`models/govern_capacity.py:QuotasResponse`) has shipped `services_attempted` /
 * `services_measured` / `services_unmeasured` / `unmeasured_services` for a while; this
 * interface omitted all four, so they were invisible to the type system and no component
 * could reach them without a cast. Declared now.
 *
 * `total_monitored` is a count of the MEASURED services' quotas only, so it is a FLOOR on
 * the estate whenever `services_unmeasured > 0` — never a total. Read it against the split.
 */
export interface QuotasResponse {
  quotas: ServiceQuota[];
  /** A FLOOR when `services_unmeasured > 0`. Quotas from measured services only. */
  total_monitored: number;
  /** >=80% usage, over the ASSESSED rows only — see `quotas_usage_assessed`. */
  at_risk_count: number;
  /** >=90% usage, over the ASSESSED rows only. */
  critical_count: number;
  /**
   * Rows carrying a defensible `usage_pct`. The only honest denominator for
   * `at_risk_count` / `critical_count`. Measured in us-east-1: 4 of 92.
   */
  quotas_usage_assessed: number;
  /**
   * Rows with `usage_pct === null`, each naming its cause in `not_assessed_reason`.
   * Always `quotas_usage_assessed + quotas_usage_not_assessed === total_monitored`.
   */
  quotas_usage_not_assessed: number;
  /** AWS services this surface monitors. The denominator. */
  services_attempted: number;
  /** Read to completion. `quotas` covers exactly these. */
  services_measured: number;
  /**
   * Services whose read failed, timed out or truncated — EXCLUDED entirely rather than
   * contributing zeroed rows. Always `services_attempted - services_measured`.
   */
  services_unmeasured: number;
  /** Service codes behind `services_unmeasured`, each with the AWS error code. */
  unmeasured_services: string[];
  /**
   * True ONLY when `services_unmeasured === 0` — every monitored service was read to
   * completion. Deliberately not "at least one answered": with five independent reads
   * that would badge a 1-of-5 fragment as live.
   */
  live: boolean;
  source: string;
  note?: string | null;
}

/** Alert for a quota approaching its limit. */
export interface CapacityAlert {
  service_code: string;
  service_name: string;
  quota_code: string;
  quota_name: string;
  value: number;
  usage: number;
  usage_pct: number;
  severity: 'warning' | 'critical';
  recommendation: string;
}

/**
 * Response containing quota alerts.
 *
 * AN EMPTY `alerts` ARRAY IS NOT AN ALL-CLEAR. This payload is a pure projection of
 * `QuotasResponse` — it filters that payload's rows — so it inherits its completeness
 * problem exactly. If two of the monitored services could not be read, the alerts computed
 * over the rest are a FLOOR, and `alerts: []` means "nothing at risk among the services we
 * could read". A quota that breached inside an unread service cannot appear here.
 *
 * Those counts used to exist ONLY inside the free-text `note`, so a consumer could print a
 * paragraph but could not compute the floor, badge it, or render a denominator — and the
 * component that owned this payload rendered neither. They are structured fields now, and
 * `note` keeps the REASON (which service failed with which AWS error code), which is not
 * expressible as an integer.
 *
 * `[]` is TRUTHY in JS, so `alerts.length === 0` is the only safe emptiness test, and it
 * must be read together with `services_unmeasured` before any all-clear is shown.
 */
export interface AlertsResponse {
  alerts: CapacityAlert[];
  warning_count: number;
  critical_count: number;
  /** AWS services the upstream quota read monitors. */
  services_attempted: number;
  /** ALERTS ARE A FLOOR OVER THESE, not over `services_attempted`. */
  services_measured: number;
  /** Non-zero means `alerts` is incomplete and an empty list is NOT an all-clear. */
  services_unmeasured: number;
  /** Service codes behind `services_unmeasured`, each with the AWS error code. */
  unmeasured_services: string[];
  live: boolean;
  source: string;
  note?: string | null;
}

/** Single data point for usage history. */
export interface UsageDataPoint {
  timestamp: string;
  value: number;
  limit: number;
}

/** Usage trend history for a service. */
export interface UsageHistoryResponse {
  service_code: string;
  service_name: string;
  data_points: UsageDataPoint[];
  period_start: string;
  period_end: string;
  /**
   * NULL means the current usage was not MEASURED, which is not the same as zero.
   *
   * The backend widened this to `Optional[float]` (models/govern_capacity.py) and this
   * declaration said `number` until 2026-10-30. That mismatch is why `tsc` stayed exit 0
   * over an unguarded `.toLocaleString()` on it: the type asserted a value the API does
   * not promise. Reachable state, not hypothetical - the gauge read uses a 1h CloudWatch
   * window while the history read uses 7x24h, so "no gauge datapoint but a usable 7-day
   * series" is coherent, and when no quota row is assessed the service picks a primary
   * quota whose `usage` is None.
   *
   * `current_limit` is deliberately NOT nullable here: the backend still declares it a
   * bare `float`. Do not widen it to match this field out of symmetry.
   */
  current_usage: number | null;
  current_limit: number;
  trend: 'increasing' | 'decreasing' | 'stable';
  live: boolean;
  source: string;
  note?: string | null;
}

/** Request to increase a service quota.
 *
 *  `reason` is NOT transmitted to AWS. RequestServiceQuotaIncrease accepts only
 *  ServiceCode/QuotaCode/DesiredValue - there is no justification field. The backend
 *  logs the reason control-plane-side so the decision stays recoverable, but nobody at
 *  AWS reads it. UI that collects a justification must say so. */
export interface QuotaIncreaseRequest {
  service_code: string;
  quota_code: string;
  desired_value: number;
  reason: string;
}

/** Outcome of a quota increase request.
 *
 *  - `submitted` - AWS accepted the request. The limit has NOT changed yet; AWS still
 *    has to approve it.
 *  - `pending`   - an increase for this quota was already open. `case_id`/`request_id`
 *    identify the EXISTING request, not a new one.
 *  - `approved`  - AWS has already granted it.
 *  - `denied`    - AWS judged the request and refused it. This is an answer.
 *  - `invalid`   - the control plane rejected the request before submitting it, so AWS
 *    never saw it: the quota is not adjustable through Service Quotas, or the desired
 *    value is not above the current limit. Neither an AWS denial nor a failed call - the
 *    caller's input is what to change. `live` is still `true`, because the figures quoted
 *    in `message` come from a successful GetServiceQuota call.
 *  - `error`     - nothing was submitted: permissions, throttling, a server fault, or an
 *    unreachable endpoint. Deliberately not reported as `denied`, because denied implies
 *    AWS judged the request. This is a non-answer and must render differently.
 *
 *  Three outcomes therefore mean "no increase was filed" for three different reasons, and
 *  must not be collapsed: `denied` (AWS said no), `invalid` (we said no), `error` (nobody
 *  said anything). */
export type QuotaIncreaseStatus =
  | 'submitted'
  | 'pending'
  | 'denied'
  | 'approved'
  | 'invalid'
  | 'error';

/** Response from a quota increase request. */
export interface QuotaIncreaseResponse {
  case_id?: string | null;
  request_id?: string | null;
  /** Normally a QuotaIncreaseStatus, but typed to admit an unrecognised value.
   *
   *  The backend's status set has moved once already (`invalid` was split out of `denied`),
   *  so consumers must have a default branch that degrades gracefully - treating an unknown
   *  status as unresolved - instead of an exhaustive switch that renders blank on a value it
   *  has not been taught. */
  status: QuotaIncreaseStatus | (string & {});
  message: string;
  live: boolean;
  source: string;
  /** Degrade explanation, ADDITIVE to `message`. `null` for every status AWS produced
   *  (submitted/approved/denied/pending), whose `message` is already complete; populated for
   *  `invalid` and for the `error` paths. Do not render an affordance that looks broken when
   *  absent. */
  note?: string | null;
}

/** Govern Capacity API — Service Quotas for AI capacity management. */
export const governCapacityApi = {
  /** List AI-relevant service quotas with current usage. */
  quotas: async (): Promise<QuotasResponse> =>
    (await client.get('/api/v1/govern/capacity/quotas')).data,

  /** Get quotas approaching their limits (>70% used). */
  alerts: async (): Promise<AlertsResponse> =>
    (await client.get('/api/v1/govern/capacity/alerts')).data,

  /** Get usage trend history for a service. */
  history: async (service: string, days = 7): Promise<UsageHistoryResponse> =>
    (await client.get(`/api/v1/govern/capacity/history/${service}`, { params: { days } })).data,

  /** Submit a quota increase request. POST /capacity/request-increase (ADMIN role).
   *
   *  This is a genuine write against AWS Service Quotas in the governed region, and for
   *  most quotas it opens a real AWS Support case. Callers must confirm intent before
   *  calling it. Inspect `status` rather than assuming success: `error` means nothing was
   *  submitted, and `submitted` does not mean the limit changed. */
  requestIncrease: async (request: QuotaIncreaseRequest): Promise<QuotaIncreaseResponse> =>
    (await client.post('/api/v1/govern/capacity/request-increase', request)).data,
};

// ─────────────────────────── Govern IAM API ───────────────────────────
// Vendor IAM access analysis for third-party risk management.

/** IAM role associated with a vendor integration. */
export interface VendorIAMRole {
  name: string;
  arn: string;
  last_used: string | null;
  trust_policy_summary: string;
  created_date: string | null;
}

/** IAM policy attached to vendor roles. */
export interface VendorIAMPolicy {
  name: string;
  policy_type: 'managed' | 'inline';
  arn: string | null;
  permissions: string[];
  resource_scope: string;
}

/** Complete IAM access summary for a vendor. */
export interface VendorIAMAccess {
  vendor_id: string;
  vendor_name: string;
  has_aws_access: boolean;
  roles: VendorIAMRole[];
  policies: VendorIAMPolicy[];
  risk_level: 'low' | 'medium' | 'high' | 'critical' | 'unknown';
  last_activity: string | null;
  total_permissions: number;
  sensitive_permissions: string[];
  recommendations: string[];
  live: boolean;
  source: string;
  note: string | null;
}

/** Govern IAM API — Vendor IAM access for third-party risk. */
export const governIamApi = {
  /** Get IAM access summary for a specific vendor. */
  vendorAccess: async (vendorId: string): Promise<VendorIAMAccess> =>
    (await client.get(`/api/v1/govern/iam/vendor-access/${encodeURIComponent(vendorId)}`)).data,
};

// ─── Multi-Cloud Connectors API ─────────────────────────────────────────────────

export interface MultiCloudCostItem {
  service: string;
  amount: number;
  currency: string;
}

export interface MultiCloudCostSummary {
  provider: string;
  total: number;
  currency: string;
  period_start: string;
  period_end: string;
  by_service: MultiCloudCostItem[];
  live: boolean;
  source: string;
  note: string | null;
}

export interface MultiCloudAgent {
  agent_id: string;
  name: string;
  provider: string;
  status: string;
  model: string | null;
  created_at: string | null;
  last_invoked: string | null;
  invocation_count: number;
  region: string | null;
}

export interface MultiCloudAgentInventory {
  provider: string;
  agents: MultiCloudAgent[];
  total: number;
  live: boolean;
  source: string;
  note: string | null;
}

/**
 * The measured outcome of a connector's last token exchange. Never inferred.
 *
 * Mirrors `_SecretsBackedConnector.auth_state()` in
 * backend/src/services/multicloud_connector_service.py:
 * - `unknown`     no exchange has been attempted with the credentials in hand
 * - `ok`          the provider issued a token
 * - `rejected`    the provider refused the credentials (non-retryable status)
 * - `unavailable` the provider could not be reached, or answered 429/5xx
 * - `incomplete`  required credential fields are absent, so nothing was sent
 */
export type MultiCloudAuthState = 'unknown' | 'ok' | 'rejected' | 'unavailable' | 'incomplete';

export interface MultiCloudConnectorStatus {
  provider: string;
  label: string;
  /** The provider actually issued a token. */
  connected: boolean;
  /**
   * The secret was read and the required fields are non-empty. Presence only, measurable
   * without touching the provider. A connector can be `configured` with credentials the
   * provider has already rejected, so this must NOT be rendered as a neutral
   * "Configured" state without consulting `auth_state`.
   */
  configured: boolean;
  source: string;
  detail: string;
  last_sync: string | null;
  /**
   * Measured outcome of the last token exchange. Optional because older backend builds
   * omit it; treat a missing value as 'unknown'.
   */
  auth_state?: MultiCloudAuthState;
  /** Short, credential-free description of the last auth failure, if any. */
  auth_detail?: string | null;
}

/**
 * How many of the six providers are in each measured state. Counted, never ORed.
 *
 * Six of these eight fields partition the fleet and sum to `total`: `connected`,
 * `unconfigured`, `rejected`, `unavailable`, `incomplete`, `unmeasured`. `configured` is
 * deliberately outside that partition - it answers the presence question only and overlaps
 * every failure bucket, so a connector can be `configured` and `rejected` at once.
 */
export interface MultiCloudConnectorCensus {
  total: number;
  configured: number;
  connected: number;
  unconfigured: number;
  rejected: number;
  unavailable: number;
  incomplete: number;
  unmeasured: number;
}

export interface MultiCloudConnectorsResponse {
  connectors: MultiCloudConnectorStatus[];
  /**
   * At least one provider actually returned data. A FLOOR on the payload, not a verdict on
   * the surface: with six independent providers, `live` alone cannot tell 1 of 6 from 6 of
   * 6, so anything badging this envelope must render `counts` instead.
   */
  live: boolean;
  source: string;
  /** Optional because older backend builds omit it; count `connectors` if it is absent. */
  counts?: MultiCloudConnectorCensus;
  /**
   * The split in words - which providers returned data, which hold credentials the provider
   * rejected, and which are simply not configured. Optional for the same reason as `counts`.
   */
  note?: string;
}

export interface MultiCloudAllCosts {
  // Cloud Service Providers
  azure: MultiCloudCostSummary;
  gcp: MultiCloudCostSummary;
  // SaaS Platforms
  servicenow: MultiCloudCostSummary;
  salesforce: MultiCloudCostSummary;
  copilot_studio: MultiCloudCostSummary;
}

export interface MultiCloudAllAgents {
  // Cloud Service Providers
  azure: MultiCloudAgentInventory;
  gcp: MultiCloudAgentInventory;
  // SaaS Platforms
  servicenow: MultiCloudAgentInventory;
  salesforce: MultiCloudAgentInventory;
  copilot_studio: MultiCloudAgentInventory;
}

export interface ConfigureAzureRequest {
  tenant_id: string;
  client_id: string;
  client_secret: string;
  subscription_id: string;
}

export interface ConfigureGCPRequest {
  project_id: string;
  service_account_json: string;
  billing_export_table?: string;
  location?: string;
}

export interface ConfigureServiceNowRequest {
  instance_url: string;
  client_id: string;
  client_secret: string;
  monthly_license_cost?: number;
}

export interface ConfigureSalesforceRequest {
  client_id: string;
  client_secret: string;
  login_url?: string;
  monthly_license_cost?: number;
}

export interface ConfigureCopilotStudioRequest {
  tenant_id: string;
  client_id: string;
  client_secret: string;
  environment_id: string;
  monthly_capacity_cost?: number;
}

export interface ConfigureResponse {
  success: boolean;
  message: string;
  /**
   * Whether the connector URL was reachable when we stored it.
   *
   * Three states, and the third is not the second: `true` = checked and it resolved,
   * `false` = stored but the check could not be completed, `null`/absent = this provider
   * has no caller-supplied URL, so there was nothing to check. Optional because only two
   * of the five providers can return anything but null.
   *
   * `success` is a statement about the write, not about the URL - the backend raises a 500
   * when the write fails, so `success` is always true on a 200. Treating it as "everything
   * is fine" is what made an unverified write read as a verified one for a whole release.
   */
  url_verified?: boolean | null;
}

export interface TestConnectionResult {
  provider: string;
  success: boolean;
  message: string;
  details?: Record<string, unknown>;
  latency_ms?: number;
  tested_at: string;
}

/** Multi-Cloud Connectors API — Cloud (Azure, GCP) and SaaS (ServiceNow, Salesforce, Copilot Studio) cost/agent data. */
export const multicloudApi = {
  /** Get status of all cloud and SaaS connectors. */
  status: async (): Promise<MultiCloudConnectorsResponse> =>
    (await client.get("/api/v1/govern/multicloud/status")).data,

  /** Get cost summaries from all providers. */
  allCosts: async (days = 30): Promise<MultiCloudAllCosts> =>
    (await client.get("/api/v1/govern/multicloud/costs", { params: { days } })).data,

  // ─── Cloud Service Provider Costs ─────────────────────────────────────────────
  /** Get Azure cost summary. */
  azureCosts: async (days = 30): Promise<MultiCloudCostSummary> =>
    (await client.get("/api/v1/govern/multicloud/costs/azure", { params: { days } })).data,

  /** Get GCP cost summary. */
  gcpCosts: async (days = 30): Promise<MultiCloudCostSummary> =>
    (await client.get("/api/v1/govern/multicloud/costs/gcp", { params: { days } })).data,

  // ─── SaaS Platform Costs ──────────────────────────────────────────────────────
  /** Get ServiceNow cost summary (license-based). */
  servicenowCosts: async (days = 30): Promise<MultiCloudCostSummary> =>
    (await client.get("/api/v1/govern/multicloud/costs/servicenow", { params: { days } })).data,

  /** Get Salesforce cost summary (license-based). */
  salesforceCosts: async (days = 30): Promise<MultiCloudCostSummary> =>
    (await client.get("/api/v1/govern/multicloud/costs/salesforce", { params: { days } })).data,

  /** Get Copilot Studio cost summary (capacity-based). */
  copilotStudioCosts: async (days = 30): Promise<MultiCloudCostSummary> =>
    (await client.get("/api/v1/govern/multicloud/costs/copilot-studio", { params: { days } })).data,

  /** Get agent inventories from all providers. */
  allAgents: async (): Promise<MultiCloudAllAgents> =>
    (await client.get("/api/v1/govern/multicloud/agents")).data,

  // ─── Cloud Service Provider Agents ────────────────────────────────────────────
  /** Get Azure AI Foundry agents. */
  azureAgents: async (): Promise<MultiCloudAgentInventory> =>
    (await client.get("/api/v1/govern/multicloud/agents/azure")).data,

  /** Get GCP Vertex AI agents. */
  gcpAgents: async (): Promise<MultiCloudAgentInventory> =>
    (await client.get("/api/v1/govern/multicloud/agents/gcp")).data,

  // ─── SaaS Platform Agents ─────────────────────────────────────────────────────
  /** Get ServiceNow AI agents. */
  servicenowAgents: async (): Promise<MultiCloudAgentInventory> =>
    (await client.get("/api/v1/govern/multicloud/agents/servicenow")).data,

  /** Get Salesforce Agentforce agents. */
  salesforceAgents: async (): Promise<MultiCloudAgentInventory> =>
    (await client.get("/api/v1/govern/multicloud/agents/salesforce")).data,

  /** Get Copilot Studio agents. */
  copilotStudioAgents: async (): Promise<MultiCloudAgentInventory> =>
    (await client.get("/api/v1/govern/multicloud/agents/copilot-studio")).data,

  // ─── Cloud Configuration ──────────────────────────────────────────────────────
  /** Configure Azure connector. */
  configureAzure: async (config: ConfigureAzureRequest): Promise<ConfigureResponse> =>
    (await client.post("/api/v1/govern/multicloud/configure/azure", config)).data,

  /** Configure GCP connector. */
  configureGcp: async (config: ConfigureGCPRequest): Promise<ConfigureResponse> =>
    (await client.post("/api/v1/govern/multicloud/configure/gcp", config)).data,

  /** Delete Azure connector configuration. */
  deleteAzure: async (): Promise<ConfigureResponse> =>
    (await client.delete("/api/v1/govern/multicloud/configure/azure")).data,

  /** Delete GCP connector configuration. */
  deleteGcp: async (): Promise<ConfigureResponse> =>
    (await client.delete("/api/v1/govern/multicloud/configure/gcp")).data,

  // ─── SaaS Configuration ───────────────────────────────────────────────────────
  /** Configure ServiceNow connector. */
  configureServicenow: async (config: ConfigureServiceNowRequest): Promise<ConfigureResponse> =>
    (await client.post("/api/v1/govern/multicloud/configure/servicenow", config)).data,

  /** Configure Salesforce connector. */
  configureSalesforce: async (config: ConfigureSalesforceRequest): Promise<ConfigureResponse> =>
    (await client.post("/api/v1/govern/multicloud/configure/salesforce", config)).data,

  /** Configure Copilot Studio connector. */
  configureCopilotStudio: async (config: ConfigureCopilotStudioRequest): Promise<ConfigureResponse> =>
    (await client.post("/api/v1/govern/multicloud/configure/copilot-studio", config)).data,

  /** Delete ServiceNow connector configuration. */
  deleteServicenow: async (): Promise<ConfigureResponse> =>
    (await client.delete("/api/v1/govern/multicloud/configure/servicenow")).data,

  /** Delete Salesforce connector configuration. */
  deleteSalesforce: async (): Promise<ConfigureResponse> =>
    (await client.delete("/api/v1/govern/multicloud/configure/salesforce")).data,

  /** Delete Copilot Studio connector configuration. */
  deleteCopilotStudio: async (): Promise<ConfigureResponse> =>
    (await client.delete("/api/v1/govern/multicloud/configure/copilot-studio")).data,

  // ─── Test Connection ───────────────────────────────────────────────────────────
  /** Test connection for a specific provider. */
  testConnection: async (provider: string): Promise<TestConnectionResult> =>
    (await client.post(`/api/v1/govern/multicloud/test-connection/${provider}`)).data,
};

// ─── PagerDuty API ───────────────────────────────────────────────────────────

/**
 * PagerDuty connector state.
 *
 * The response model is the SAME `ConnectorStatus` the multicloud connector census returns
 * (backend/src/services/multicloud_connector_service.py), so this reuses
 * `MultiCloudConnectorStatus` rather than declaring a parallel shape that could drift.
 *
 * Note the envelope: there is deliberately NO `live` flag here. A connector answers with
 * `configured` (a token is stored — presence, measurable without touching PagerDuty) and
 * `connected` (PagerDuty accepted it), which are two different questions. A connector can
 * be `configured` with credentials PagerDuty has already rejected, so collapsing the pair
 * into one boolean loses the state an operator most needs to see. `auth_state` carries the
 * measured verdict so the UI never infers one, and `detail` is the backend's own sentence
 * naming the fix — render it rather than writing a substitute.
 *
 * PagerDuty is deliberately NOT part of `GET /govern/multicloud/status`: that census
 * answers for six providers of agent inventory and cloud spend, and folding a paging
 * provider into its denominator would change what "0 of 6 connected" means.
 */
/**
 * One PagerDuty on-call schedule DEFINITION — a rotation, not a shift.
 *
 * Mirrors `PagerDutySchedule` in services/govern_pagerduty_service.py. `user_count` is
 * `null` when the list response carried no roster: never 0, which would assert an empty
 * rotation on a field PagerDuty did not return.
 */
export interface PagerDutySchedule {
  id: string;
  name: string;
  time_zone?: string | null;
  description?: string | null;
  html_url?: string | null;
  user_count?: number | null;
}

/**
 * The rotations defined in PagerDuty (`GET /govern/pagerduty/schedules`).
 *
 * READ THIS BEFORE RENDERING `total`. This is the endpoint that answers the question
 * `CurrentOnCallResponse.shifts_defined` cannot when the source is PagerDuty, and the
 * answer is only a count when `live` is true:
 *
 *   live === true,  total === 0   PagerDuty was asked and has NO rotation defined, so
 *                                 nobody being on call is expected, not a coverage gap.
 *   live === true,  total  >  0   A measured rotation count.
 *   live === false                Nothing was asked, or PagerDuty refused. The count is
 *                                 UNKNOWN — never render it as 0.
 *
 * `source` is `"not-configured"` in the first unmeasured case and `"pagerduty-schedules"`
 * when PagerDuty itself answered or refused, and `note` is the backend's own sentence
 * naming the fix. Render `note` verbatim; a substitute written in a component can only go
 * stale against it.
 */
export interface PagerDutySchedulesResponse {
  schedules: PagerDutySchedule[];
  total: number;
  live: boolean;
  source: string;
  note?: string | null;
}

/**
 * Who PagerDuty says is on call right now (`GET /govern/pagerduty/oncall`).
 *
 * The response model is the operations store's own `CurrentOnCallResponse`, so a caller can
 * render this next to `/govern/operations/oncall/current` without a second row type — but
 * they are two DIFFERENT populations and must not be merged: this one is PagerDuty's live
 * rotation, that one is the Operations DynamoDB store.
 *
 * `shifts_defined` is ALWAYS null on this route. PagerDuty's /oncalls answers for the shift
 * covering now and is not asked how many rotations exist, so there is no count to report,
 * and 0 would assert "no rotation was ever defined" — the not-an-incident case, which a UI
 * uses to silence a genuine coverage gap. `schedules()` is the read that answers it.
 *
 * An empty answer under `live: true` is a measured zero: PagerDuty responded and nobody is
 * on call. Under `live: false` nothing was measured. Render those differently.
 */
export interface PagerDutyOnCallResponse {
  primary?: OnCallPerson | null;
  secondary?: OnCallPerson | null;
  escalation_policy?: string | null;
  schedule_name?: string | null;
  shift_ends_at?: string | null;
  /** Always null here — see the interface note. Read `schedules()` for a rotation count. */
  shifts_defined?: number | null;
  live: boolean;
  source: string;
  note?: string | null;
}

/**
 * PagerDuty incidents in a window (`GET /govern/pagerduty/incidents`).
 *
 * Rows are the Operations store's own wire incident inside the same feed envelope the
 * ServiceNow ITSM read uses, so PagerDuty, ServiceNow and the store's own incidents can be
 * concatenated without a new row type. `adaptOpsIncident` converts them for the UI.
 *
 * Two mapping facts before reading a severity off this: an account with PagerDuty's
 * priorities feature maps P1..P5 onto sev1..sev4, and an account WITHOUT it gets `sev3` —
 * the enum's own default — with the raw urgency preserved in `tags` as
 * `pd-urgency:high|low`. urgency is a two-value routing flag and is deliberately NOT
 * force-mapped onto a severity band.
 *
 * The read is capped at one page of 100. A full page says so in `note`, and `total` is then
 * a floor rather than a total.
 */
export interface PagerDutyIncidentFeed {
  provider: string;
  incidents: OpsIncidentWire[];
  total: number;
  window_days: number;
  live: boolean;
  source: string;
  note?: string | null;
}

export const governPagerDutyApi = {
  /** Whether PagerDuty is configured, and whether it actually authenticates. */
  status: async (): Promise<MultiCloudConnectorStatus> =>
    (await client.get("/api/v1/govern/pagerduty/status")).data,

  /**
   * The rotations defined in PagerDuty. This is the ONLY read that can report a rotation
   * count for a PagerDuty-sourced rotation — `oncall()` deliberately cannot.
   */
  schedules: async (): Promise<PagerDutySchedulesResponse> =>
    (await client.get("/api/v1/govern/pagerduty/schedules")).data,

  /** Who PagerDuty says is on call right now. `shifts_defined` is always null; see the type. */
  oncall: async (): Promise<PagerDutyOnCallResponse> =>
    (await client.get("/api/v1/govern/pagerduty/oncall")).data,

  /**
   * PagerDuty incidents created in the last `days` days. Capped at 180 by the backend,
   * because PagerDuty refuses an /incidents range wider than six months.
   */
  incidents: async (days = 30): Promise<PagerDutyIncidentFeed> =>
    (await client.get("/api/v1/govern/pagerduty/incidents", { params: { days } })).data,
};

// ─── Incident Management API ─────────────────────────────────────────────────

export type IncidentSeverity = 'Critical' | 'High' | 'Medium' | 'Low';
export type IncidentStatus = 'New' | 'Triaging' | 'Investigating' | 'Identified' | 'Monitoring' | 'Resolved';

export interface IncidentTimelineEntry {
  id: string;
  timestamp: string;
  type: 'status_change' | 'comment' | 'action' | 'alert' | 'communication';
  actor: string;
  description: string;
  metadata?: Record<string, string>;
}

export interface IncidentCommunicationLog {
  channel: 'slack' | 'pagerduty' | 'email';
  timestamp: string;
  message: string;
}

/**
 * Where an incident's timestamps came from (backend `Incident.timestamp_source`).
 *
 *   'observed' — `detected_at` came from an external system, i.e. an alarm's own onset
 *                (`StateUpdatedTimestamp`). A duration measured from this is a measurement.
 *   'asserted' — an operator typed the onset in. It is a human claim, not an observation:
 *                believable, but not something a dashboard may present as measured.
 *   'stamped'  — nothing was supplied and the service used `utcnow()`. Any duration derived
 *                from it is the wall-clock gap between two API calls, NOT a real latency.
 *
 * This exists so no surface can print an MTTR/MTTD as measured when it is really 'stamped'.
 * A surface rendering either number MUST state which of the three it is.
 */
export type IncidentTimestampSource = 'observed' | 'asserted' | 'stamped';

/**
 * An incident as the UI consumes it (camelCase).
 *
 * This is NOT the wire shape. `/govern/operations/incidents` returns snake_case
 * `OpsIncidentWire` records; `adaptOpsIncident` converts them. Several fields below have
 * no column in the operations store at all, and the adapter leaves them empty rather than
 * inventing one — an empty array here means "the store does not record this", NOT "none
 * happened":
 *
 *   - `acknowledgedAt`  — the store has no acknowledgement timestamp. Always undefined
 *                         from the server; only ever set by an optimistic local update.
 *   - `relatedAlerts`   — no alert linkage exists in the store. Always [].
 *   - `runbooksExecuted`— no runbook linkage exists in the store. Always [].
 *   - `postmortemId`    — no postmortem records exist. Always undefined.
 *   - `linkedAlertId`   — accepted on create but not persisted or returned.
 *   - `communicationLog`— no Slack/PagerDuty/email log exists. Always [].
 *
 * `owner` is '' when the store has no owner recorded. Render "unassigned", not a name.
 */
export interface Incident {
  id: string;
  title: string;
  description: string;
  severity: IncidentSeverity;
  status: IncidentStatus;
  owner: string;
  createdAt: string;
  updatedAt: string;
  acknowledgedAt?: string;
  /**
   * When the CONDITION started, as opposed to when the record was filed.
   *
   * `undefined` means the store holds no onset for this incident — nobody observed one and
   * nobody claimed one. That is NOT "the onset was the creation time": treat detection
   * latency as not measured, and never substitute `createdAt`, which would report a 0-minute
   * time-to-detect for an incident nobody detected.
   */
  detectedAt?: string;
  /**
   * Which of the three timestamp provenances the store recorded (see
   * `IncidentTimestampSource`).
   *
   * `undefined` means the store did not say — an older backend that predates the field.
   * Unknown provenance is not 'stamped' and not 'observed': render it as unknown rather than
   * picking the flattering or the unflattering reading.
   */
  timestampSource?: IncidentTimestampSource;
  resolvedAt?: string;
  affectedAgents: string[];
  relatedAlerts: string[];
  runbooksExecuted: string[];
  postmortemId?: string;
  linkedAlertId?: string;
  timeline: IncidentTimelineEntry[];
  communicationLog: IncidentCommunicationLog[];
  resolutionNotes?: string;
  /**
   * The store's own tags, forwarded verbatim.
   *
   * Added for ONE reason and it is a correctness one. The six incidents on the reference
   * account are demo rows written by `scripts/demo/seed_ai_ops_demo.py`, which marks each
   * one twice: a `[DEMO] ` title prefix AND a tag.
   *
   * THE TAG IS TWO TAGS, and this listed only the wrong one. `incident_payload` appends
   * BOTH `demo-seed` and `AVA-DEMO-SEED:<slug>`. The load-bearing one is
   * `AVA-DEMO-SEED:<slug>` — it is what `teardown_ai_ops_demo.py` keys on (via
   * `marked_slug`, which searches for the `AVA-DEMO-SEED:` token and parses the slug after
   * it), and the slug is the stable per-record identity that makes a second seed run skip
   * rather than duplicate. `demo-seed` is a plain human-readable hint that nothing reads
   * programmatically. A consumer that keyed off `demo-seed` alone would be matching the
   * decorative marker and missing the real one.
   * `tags` was already on the wire (`OpsIncidentWire.tags`) and this adapter dropped it, so
   * the only signal a renderer could reach was a substring inside a human-readable title.
   *
   * A UI must not classify a row by parsing its display text. The title is editable, the
   * table truncates it with `line-clamp-1`, and the teardown script MATCHES on that prefix
   * — so the obvious "fix" of stripping it from the stored title would orphan the seeded
   * rows. The tag is structured, stable and never rendered, which makes it the right
   * discriminator.
   *
   * `[]` means the store holds no tags. It does NOT mean "not a demo row" with any more
   * confidence than the store itself has.
   */
  tags: string[];
}

export interface IncidentFilters {
  status?: IncidentStatus | 'all';
  severity?: IncidentSeverity | 'all';
  owner?: string | 'all';
  dateRange?: 'today' | '7d' | '30d' | 'all';
  affectedAgent?: string;
}

/**
 * Incident list, already adapted from the backend's snake_case wire shape.
 *
 * `incidents` are camelCase `Incident` records produced by `adaptOpsIncident` — the raw
 * `/govern/operations/incidents` body is NOT this shape. See `OpsIncidentWire`.
 *
 * `mttr_minutes` / `mttd_minutes` are null when there is nothing to average (no resolved
 * incident, no measured detection latency). Render "not measured", never 0 — and never in
 * a success colour.
 *
 * `mttd_minutes` is non-null only for incidents created WITH a `detected_at`, so a surface
 * showing it must also say whose clock it came from: read `Incident.timestampSource` (and see
 * `IncidentTimestampSource`) before calling either number measured.
 */
export interface IncidentListResponse {
  incidents: Incident[];
  total: number;
  page: number;
  page_size: number;
  mttr_minutes: number | null;
  mttd_minutes: number | null;
  live: boolean;
  source: string;
  note?: string | null;
}

export interface IncidentDetailResponse {
  incident: Incident;
  live: boolean;
  source: string;
  note?: string | null;
}

export interface CreateIncidentRequest {
  title: string;
  description: string;
  severity: IncidentSeverity;
  owner: string;
  affectedAgents?: string[];
  linkedAlertId?: string;
  /**
   * Store tags to write on the new incident.
   *
   * Unlike `linkedAlertId`, these PERSIST: `tags` is declared on the backend's
   * `IncidentBase`, which `IncidentCreate` extends, so POST /operations/incidents stores
   * them and `adaptOpsIncident` forwards them back verbatim.
   *
   * The one structured use today is the EU AI Act Article 73 determination written by the
   * Create Incident form — `eu-ai-act-73:<limb>`, read back by
   * `govern/euAiActArticle73.ts`. Everything else here is free text.
   */
  tags?: string[];
}

export interface UpdateIncidentRequest {
  status?: IncidentStatus;
  severity?: IncidentSeverity;
  owner?: string;
  resolutionNotes?: string;
  /**
   * The incident's COMPLETE tag list. Omit to leave tags untouched.
   *
   * REPLACES, never merges - the backend assigns the array wholesale. Always spread the
   * incident's existing `tags` and append, or you will erase the `eu-ai-act-73:<limb>`
   * determination the reporting clock is computed from and the `AVA-DEMO-SEED:<slug>`
   * marker the teardown script keys on.
   *
   * Exists so `eu-ai-act-73-reported` has a writer. Until it did, the Art. 73 countdown
   * could only run out: an incident reported on day 3 of a 15-day period rendered
   * "overdue" from day 16.
   */
  tags?: string[];
}

export interface AddTimelineEventRequest {
  type: 'comment' | 'action';
  description: string;
  actor?: string;
  metadata?: Record<string, string>;
}

/**
 * Envelope for an incident mutation. CONSTRUCTED CLIENT-SIDE — no backend route returns
 * this shape; POST/PATCH /incidents return the bare snake_case record and
 * POST /incidents/{id}/timeline returns the bare created event.
 *
 * `success` is therefore always `true` when the promise resolves. Failure is a rejection,
 * never `success: false`. Callers that branched on `response.success` from the raw body
 * were reading undefined and treating every successful write as a failure.
 */
export interface IncidentMutationResponse {
  incident: Incident;
  success: true;
  message: string;
}

export interface OpsMetricsResponse {
  mttr_minutes: number;
  mttd_minutes: number;
  open_incidents: number;
  by_severity: {
    critical: number;
    high: number;
    medium: number;
    low: number;
  };
  incidents_this_month: number;
  resolved_this_month: number;
  postmortems_pending: number;
  avg_resolution_minutes: number;
  // Extended fields for OpsOverview dashboard
  frameworkCompliance?: Array<{
    framework: string;
    status: 'compliant' | 'at-risk' | 'in-progress';
    controlsPassed: number;
    controlsTotal: number;
    nextAudit: string;
  }>;
  riskTrend7d?: Array<{ day: string; score: number }>;
  upcomingDeadlines?: Array<{
    title: string;
    dueDate: string;
    daysLeft: number;
    priority: 'high' | 'medium' | 'low';
  }>;
  policyViolations?: Array<{
    policy: string;
    agent: string;
    count: number;
    lastOccurrence: string;
  }>;
  trend24h?: Array<{
    hour: string;
    incidents: number;
    alerts: number;
    availability: number;
  }>;
  live: boolean;
  source: string;
  note?: string | null;
}

// ---------------------------------------------------------------------------
// governIncidentApi was REMOVED here. Do not reintroduce it.
//
// All twelve of its methods addressed `/api/v1/govern/incidents/*`. No such router is
// registered - the backend mounts incidents under the operations router, at
// `/api/v1/govern/operations/incidents`. So every call 404'd. Verified: nothing in the
// frontend imported it, which is the only reason the dead paths were never noticed.
//
// It was deleted rather than repointed because only half of its surface exists at all.
// Use `governOperationsApi` instead:
//
//   governIncidentApi.list             -> governOperationsApi.incidents
//   governIncidentApi.get              -> governOperationsApi.incidentDetail
//   governIncidentApi.create           -> governOperationsApi.createIncident
//   governIncidentApi.update           -> governOperationsApi.updateIncident
//   governIncidentApi.addTimelineEvent -> governOperationsApi.addIncidentTimelineEvent
//   governIncidentApi.metrics          -> governOperationsApi.opsMetrics
//                                         (GET /operations/metrics/summary)
//
// The remaining five - acknowledge, escalate, resolve, runRunbook, createPostmortem -
// have NO backend route, and never did. The first three are not capability gaps: the
// operations router's PATCH /incidents/{id} already accepts status, severity, owner and
// resolution notes, so acknowledge/escalate/resolve are that one call with a different
// payload. runRunbook and createPostmortem are genuinely unimplemented; a caller needing
// them must add the route, not a client method that pretends one exists.
//
// The camelCase Incident* request/response types above are still in use (useIncidents.ts,
// useOperationsApi.ts) and are deliberately kept.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Govern Operations API - Fleet health, alerts, SLAs, on-call, changes
// ---------------------------------------------------------------------------

export type FleetAgentStatus = 'healthy' | 'degraded' | 'down' | 'maintenance';
export type AlertSeverity = 'critical' | 'warning' | 'info';
/**
 * DISPLAY labels for a change's status. NOT the wire vocabulary — the store speaks
 * `pending | approved | rejected | deployed | rolled_back` (see `OpsChangeStatus`). This type
 * survives only as the (unsent) filter parameter on `governOperationsApi.changes`; anything
 * that goes INTO a request body must be `OpsChangeStatus`, or the backend answers 422.
 */
export type ChangeStatus = 'Pending' | 'Approved' | 'Rejected' | 'Deployed' | 'Rolled Back';

/**
 * A change's status exactly as the store stores it (backend `ChangeStatus` enum).
 *
 * The legal transitions are enforced by the backend and are narrower than this union:
 *
 *   pending  -> approved | rejected
 *   approved -> deployed | rejected
 *   deployed -> rolled_back
 *
 * Everything else (including a no-op like approved -> approved, and any transition out of
 * `rejected` or `rolled_back`, which are terminal) is a 409 naming both the current and the
 * attempted status. Render only the buttons that are legal for the row you are looking at —
 * a 409 is the backend catching a control that should never have been offered.
 */
export type OpsChangeStatus = 'pending' | 'approved' | 'rejected' | 'deployed' | 'rolled_back';
export type ChangeType = 'model' | 'config' | 'policy' | 'infrastructure';

/** Agent health status as reported by the backend (matches AgentHealthStatus). */
export type AgentHealthStatus = 'healthy' | 'degraded' | 'down' | 'unknown';
/** Severity buckets for live CloudWatch alarms (matches backend AlertSeverity). */
export type AlarmSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';
/** CloudWatch alarm state (matches backend AlertState). */
export type AlarmState = 'alarm' | 'ok' | 'insufficient_data';

/** Aggregated fleet health summary counts (matches backend FleetStatusSummary). */
export interface FleetStatusSummary {
  total: number;
  healthy: number;
  degraded: number;
  down: number;
  unknown: number;
  /** `null` when fleet health is unmeasured — no agents discovered, or every discovered
   *  agent's health is UNKNOWN (the current state: the CloudWatch health probe finds no
   *  datapoints). Was typed `number` against a backend default of 0.0, which rendered a
   *  0% total-outage figure for a fleet whose health was never determined. Never grade it:
   *  `null <= 30` is `true` in JS, so a null must not fall into any threshold band. */
  pct_healthy: number | null;
  /** `null` under the same condition as `pct_healthy` (an UNKNOWN agent scores 0, so an
   *  all-UNKNOWN fleet averaged to a confident 0/100). */
  avg_health_score: number | null;
}

/** Fleet status response. Backend nests the counts under `summary`. */
export interface FleetStatusResponse {
  summary: FleetStatusSummary;
  last_updated: string;
  live: boolean;
  source: string;
  note?: string | null;
}

/**
 * Health metrics for a single agent. Backend: `AgentHealthMetrics`,
 * `models/govern_operations.py:222`.
 *
 * The docblock here used to read "(matches backend AgentHealthMetrics)" and it did NOT
 * match: `latency_p99_ms` was declared `number` while the backend declares it
 * `Optional[float]`. A comment asserting a contract it does not hold is worse than no
 * comment, because the next person to wire this interface up trusts it instead of checking
 * — so the claim is now a file:line pointer and the one divergence is named.
 */
export interface AgentHealthMetrics {
  latency_p50_ms: number;
  /**
   * NULLABLE AND THE NULL IS THE POINT. `null` means CloudWatch returned a latency
   * datapoint with no p99 in it. The collector used to substitute `p50 * 2` there, which
   * is a fabricated percentile; `null` is the honest answer.
   *
   * A measured `0` is falsy, so test `!== null` rather than truthiness, and do not write
   * `metrics.latency_p99_ms.toFixed(1)` — it throws on the null arm.
   *
   * NOTE for anyone wiring this up: the fleet-health components do NOT consume this
   * interface. They use a local `FleetAgent` in `components/govern/useFleetHealth.ts`
   * whose `latencyP99: number | null` was already correct, which is why this declaration
   * being wrong never produced a visible defect.
   */
  latency_p99_ms: number | null;
  error_rate_pct: number;
  invocations_24h: number;
  success_rate_pct: number;
}

/** Individual fleet agent health record (matches backend AgentHealthRecord). */
export interface FleetAgent {
  agent_id: string;
  agent_name: string;
  platform: string;
  status: AgentHealthStatus;
  health_score: number;
  metrics: AgentHealthMetrics;
  last_invocation?: string | null;
  last_health_check?: string | null;
  open_incidents: number;
  environment: 'prod' | 'pilot' | 'dev';
  region: string;
}

/** Fleet agents list response (matches backend FleetAgentsResponse). */
export interface FleetAgentResponse {
  agents: FleetAgent[];
  total: number;
  page: number;
  page_size: number;
  live: boolean;
  source: string;
  note?: string | null;
}

/** Detailed agent response (matches backend AgentDetailResponse). */
export interface AgentDetailResponse {
  agent: FleetAgent;
  recent_incidents: string[];
  recent_alerts: string[];
  live: boolean;
  source: string;
  note?: string | null;
}

/** Active alert mapped from a CloudWatch alarm (matches backend Alert). */
export interface Alert {
  /** The alarm NAME, not its ARN.
   *
   *  This changed: `id` used to carry the full alarm ARN, which defeated the point of
   *  masking `alarm_arn` - the unmasked ARN in `id` leaked the account id straight past
   *  `mask_account_id`. Treat this as an opaque name: do not parse it, split it on `:`,
   *  or read an account/region out of it. The backend's alert lookup still accepts an ARN
   *  tail for compatibility, so old links keep resolving, but nothing should send one. */
  id: string;
  alarm_name: string;
  /** Masked ARN, for display only. */
  alarm_arn?: string | null;
  state: AlarmState;
  severity: AlarmSeverity;
  metric_namespace: string;
  metric_name: string;
  dimensions: Record<string, string>;
  state_reason: string;
  state_updated?: string | null;
  acknowledged: boolean;
  acknowledged_by?: string | null;
  acknowledged_at?: string | null;
  silenced_until?: string | null;
}

/** Active alerts response (matches backend ActiveAlertsResponse). */
export interface AlertListResponse {
  alerts: Alert[];
  total: number;
  critical_count: number;
  high_count: number;
  live: boolean;
  source: string;
  note?: string | null;
}

/** Where an alert acknowledgement or silence was actually stored.
 *
 *  `dynamodb` is the only durable outcome. `memory` means the write FAILED and the record
 *  dies on restart; `not-configured` means no operations table is configured at all.
 *  Both non-durable cases must surface to the user - they are not success. */
export type AlertStoreSource = 'dynamodb' | 'memory' | 'not-configured';

/** An acknowledged alert plus where the acknowledgement was stored
 *  (matches backend AlertAckResult).
 *
 *  `live: true` means exactly one thing: the acknowledgement row is durable. It is NOT a
 *  claim about the CloudWatch alarm, which the backend never modifies - it deliberately
 *  avoids SetAlarmState (which would falsify alarm history) and DisableAlarmActions
 *  (untimed, and silently disarms paging). UI copy must not imply the alarm was silenced
 *  or reset in AWS. */
export interface AlertAckResult extends Alert {
  live: boolean;
  source: AlertStoreSource;
  note?: string | null;
}

/** A stored alert silence (matches backend AlertSilence).
 *
 *  A silence is an AVA-side, time-bounded suppression that the backend applies when it
 *  builds the alert list. It does not touch the CloudWatch alarm. */
export interface AlertSilence {
  id: string;
  /** Glob matched against alarm names. */
  alarm_name_pattern: string;
  reason: string;
  created_by: string;
  starts_at: string;
  ends_at: string;
  created_at: string;
}

/** Payload to create a silence (matches backend AlertSilenceCreate). */
export interface AlertSilenceCreate {
  alarm_name_pattern: string;
  reason: string;
  /**
   * Optional, and NOT how a browser caller should attribute a silence.
   *
   * The backend records the actor from the `x-user-email` request header that the
   * interceptor above already attaches to every call, and that header WINS over this
   * field - it is what the RBAC layer acts on, while this is only data the caller typed.
   * Left here solely so a header-less server-to-server caller can name itself.
   */
  created_by?: string;
  /** 1..10080 minutes (max 7 days). The backend rejects anything outside that range. */
  duration_minutes: number;
}

/** A silence plus where it was stored (matches backend AlertSilenceResult). */
export interface AlertSilenceResult extends AlertSilence {
  live: boolean;
  source: AlertStoreSource;
  note?: string | null;
}

/** Stored silences with provenance (matches backend AlertSilencesResponse). */
export interface AlertSilencesResponse {
  silences: AlertSilence[];
  total: number;
  active_count: number;
  live: boolean;
  source: string;
  note?: string | null;
}

/** Alert rule definition (matches backend AlertRule). */
export interface AlertRule {
  id: string;
  name: string;
  description?: string;
  metric_namespace: string;
  metric_name: string;
  dimensions: Record<string, string>;
  threshold: number;
  comparison: string;
  period_seconds: number;
  evaluation_periods: number;
  severity: AlarmSeverity;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

/** Payload to create an alert rule (matches backend AlertRuleCreate). */
export interface AlertRuleCreate {
  name: string;
  description?: string;
  metric_namespace: string;
  metric_name: string;
  dimensions?: Record<string, string>;
  threshold: number;
  /** GreaterThanThreshold | LessThanThreshold | GreaterThanOrEqualToThreshold | ... */
  comparison: string;
  period_seconds?: number;
  evaluation_periods?: number;
  severity?: AlarmSeverity;
  enabled?: boolean;
}

/**
 * The alert-rule payload the UI used to send, kept only so existing call sites keep
 * compiling while they migrate to `AlertRuleCreate`.
 *
 * It does not correspond to any backend model and cannot be translated to one — see
 * `governOperationsApi.createAlertRule`, which rejects it with that explanation rather
 * than posting it.
 *
 * @deprecated Use `AlertRuleCreate`.
 */
export interface LegacyAlertRulePayload {
  name: string;
  description?: string;
  /** Free text. Names no CloudWatch namespace or metric, so it is not translatable. */
  condition: string;
  threshold: number;
  severity: AlertSeverity;
  agentPatterns?: string[];
  enabled?: boolean;
}

/** Alert rules response. */
export interface AlertRulesResponse {
  rules: AlertRule[];
  total: number;
  live: boolean;
  source: string;
  note?: string | null;
}

/** SLA definition. */
export interface SLA {
  id: string;
  name: string;
  description?: string;
  metric: string;
  target: number;
  current: number;
  unit: string;
  status: 'met' | 'at-risk' | 'breached';
  agent_ids?: string[];
  period: '24h' | '7d' | '30d' | 'monthly';
}

/** SLA compliance status for a single SLA (matches backend SLACompliance). */
export type SLAComplianceStatus = 'compliant' | 'at_risk' | 'breached';
export interface SLACompliance {
  sla_id: string;
  sla_name: string;
  target_value: number;
  current_value: number;
  status: SLAComplianceStatus;
  error_budget_remaining_pct: number;
  measurement_start: string;
  measurement_end: string;
  breaches_in_window: number;
  /**
   * WHAT `current_value` AND `target_value` ACTUALLY ARE.
   *
   * Both are expressed in the TARGET'S OWN DECLARED UNIT - the evaluator multiplies by
   * `per_ms` so a latency target declared in seconds gets seconds back. These three fields
   * were added 2026-11-24 because their absence made this UI render milliseconds as a
   * percentage: a 201,826.9ms p99 showed as "201826.90%", the header averaged three
   * millisecond values into "Overall Compliance 98147.13%" under a LIVE badge, and the
   * compliance bar painted every breached latency target full-width green.
   *
   * Only `availability` makes `current_value` a percentage. Do NOT infer the unit from
   * `metric_type`: a latency target declared in 's' labelled 'ms' is a 1000x misstatement
   * on the number a breach is read from. Read `target_unit`.
   */
  metric_type: string;
  target_unit: string;
  /** Runtime names the target was evaluated over. Empty only when the target names none. */
  agents: string[];
  /**
   * Precision of the measurement, for the RATIO metric types only.
   *
   * A ratio is only as fine as its denominator. Measured on the reference fleet
   * 2026-11-23: an availability target over 38 invocations can only ever report 100% or
   * 97.37%, because one failure is 1/38 = 2.63 points - so a 99.9% floor (0.1 points
   * allowed, needing >=1000 invocations) cannot be distinguished from a perfect score,
   * and its error budget is all-or-nothing rather than something to burn down.
   *
   * `sample_size` is null for latency and throughput, which are not ratios over an
   * invocation count - NOT zero, which would claim an empty sample.
   *
   * `precision_note` is set ONLY when the target is actually tighter than the sample can
   * express, so its presence is the signal. Do not render a caveat when it is null.
   */
  sample_size?: number | null;
  finest_resolvable_pct?: number | null;
  precision_note?: string | null;
}

/** SLA list response (matches backend SLAListResponse). */
export interface SLAListResponse {
  slas: SLACompliance[];
  /** Rows returned in `slas`, i.e. how many targets could be EVALUATED. Not how many exist. */
  total: number;
  /**
   * How many SLA targets exist in the store, whether or not any could be evaluated.
   *
   * Read this next to `total` or the surface lies by omission: today 2 targets are defined and
   * 0 evaluate, and a reader shown only `total` sees "0" and concludes nothing is configured —
   * the opposite of the truth. The honest rendering is one sentence carrying both numbers
   * ("2 targets defined, 0 evaluatable").
   *
   * `undefined` means the response did not carry the field (a backend predating it): the
   * definition count is then UNKNOWN, not zero. `targets_defined > 0` with `total === 0` is
   * also exactly the state in which `live: false` is correct — nothing was measured — so do
   * not let a non-zero definition count talk you into upgrading the badge.
   */
  targets_defined?: number;
  compliant_count: number;
  at_risk_count: number;
  breached_count: number;
  /** `null` when no SLA was evaluated (no targets defined, or none measurable), so the rate
   *  has no denominator. Was typed `number` against a backend default of 0.0, which read as
   *  total non-compliance rather than "nothing to comply with". `slas.length` is the same
   *  test. Never grade it — `null <= 30` is `true` in JS. */
  overall_compliance_pct: number | null;
  live: boolean;
  source: string;
  note?: string | null;
}

/**
 * SLA target definition (matches backend SLATarget).
 *
 * NOTE: distinct from the legacy `SLA` interface above, which uses different field
 * names (`metric`/`target`/`unit`) and does not correspond to any current backend
 * model. Use `SLATarget` for anything touching `/operations/sla`.
 */
export interface SLATarget {
  id: string;
  name: string;
  description: string;
  /** availability | latency | error_rate | throughput */
  metric_type: string;
  target_value: number;
  /** percent | ms | count */
  target_unit: string;
  /** hourly | daily | weekly | monthly */
  measurement_window: string;
  services: string[];
  agents: string[];
  created_at: string;
  updated_at: string;
}

/** Payload to create an SLA target (matches backend SLATargetCreate). */
export interface SLATargetCreate {
  name: string;
  description?: string;
  /** availability | latency | error_rate | throughput */
  metric_type: string;
  target_value: number;
  /** percent | ms | count */
  target_unit?: string;
  /** hourly | daily | weekly | monthly */
  measurement_window?: string;
  services?: string[];
  agents?: string[];
}

/** SLA breach record (matches backend SLABreach). */
export interface SLABreach {
  id: string;
  sla_id: string;
  sla_name: string;
  breach_start: string;
  breach_end?: string | null;
  target_value: number;
  actual_value: number;
  impact_description: string;
  root_cause?: string | null;
  remediation?: string | null;
  /** Which SLA metric breached, and how severe. Optional — no writer populates
   *  them yet, so consumers must render "unknown" rather than guess. */
  metric_name?: string | null;
  /** critical | high | medium | low */
  severity?: string | null;
  acknowledged: boolean;
  acknowledged_by?: string | null;
  acknowledged_at?: string | null;
}

/**
 * Error budget position for a single SLA (matches backend SLAErrorBudget).
 *
 * `remaining_pct` comes straight from the SLA compliance calculation, not a
 * recomputation. Budget minutes are only derivable for availability SLAs, and
 * burn rate / trend / projected exhaustion / history need a historical store
 * that does not exist yet — hence optional rather than invented.
 */
export interface SLAErrorBudget {
  sla_id: string;
  sla_name: string;
  metric_type: string;
  measurement_window: string;
  target_value: number;
  current_value: number;
  remaining_pct: number;
  measurement_start: string;
  measurement_end: string;
  total_budget_minutes?: number | null;
  used_budget_minutes?: number | null;
  burn_rate?: number | null;
  /** increasing | stable | decreasing (needs history) */
  burn_rate_trend?: string | null;
  projected_exhaustion?: string | null;
  /** Burn-down history points — empty until a historical store exists. */
  history: Record<string, unknown>[];
}

/** SLA error-budget response (matches backend SLAErrorBudgetsResponse). */
export interface SLAErrorBudgetsResponse {
  budgets: SLAErrorBudget[];
  total: number;
  avg_remaining_pct?: number | null;
  live: boolean;
  source: string;
  note?: string | null;
}

/**
 * Single-SLA detail (matches backend SLADetailResponse).
 *
 * `compliance` is null when nothing measured the SLA — which is the case for every SLA
 * today (see GovernOperationsService._compute_sla_compliance). A null here means "not
 * measured": render that, do not substitute 0, 100, or "compliant".
 *
 * `trend` is an untyped historical series and is empty until a historical store exists.
 */
export interface SLADetailResponse {
  sla: SLATarget;
  compliance?: SLACompliance | null;
  recent_breaches: SLABreach[];
  trend: Record<string, unknown>[];
  live: boolean;
  source: string;
  note?: string | null;
}

/** SLA breaches response (matches backend SLABreachesResponse). */
export interface SLABreachResponse {
  breaches: SLABreach[];
  total: number;
  live: boolean;
  source: string;
  note?: string | null;
}

/** SLA compliance report (matches backend SLAComplianceReportResponse). */
export interface SLAComplianceResponse {
  report_period_start: string;
  report_period_end: string;
  slas: SLACompliance[];
  /** `null` when no SLA was evaluated. Forwarded verbatim from `SLAListResponse`, so it
   *  carries the same nullability. */
  overall_compliance_pct: number | null;
  total_breaches: number;
  /** null when no SLA was evaluated. Was typed `number` against a backend default of 100.0,
   *  which reported a full error budget remaining for the case where nothing was measured. */
  avg_error_budget_remaining_pct: number | null;
  live: boolean;
  source: string;
  note?: string | null;
}

/** On-call schedule. */
/** Person on call (matches backend OnCallPerson). */
export interface OnCallPerson {
  id: string;
  name: string;
  email: string;
  phone?: string | null;
  role: string;
  escalation_level: number;
}

/** Current on-call response (matches backend CurrentOnCallResponse). */
export interface OnCallResponse {
  primary?: OnCallPerson | null;
  secondary?: OnCallPerson | null;
  escalation_policy?: string | null;
  schedule_name?: string | null;
  shift_ends_at?: string | null;
  /**
   * Shifts in the store, regardless of whether one covers right now. READ THIS BEFORE
   * COLOURING ANYTHING: `primary == null` covers two states that demand opposite UI.
   *
   *   shifts_defined === 0  -> no rotation was ever configured. NOT an incident; render a
   *                            neutral "connect a rotation" empty state.
   *   shifts_defined > 0    -> rotations exist and none covers this hour. A REAL coverage
   *                            gap; alarm colour is correct.
   *   shifts_defined == null-> the source cannot report a count (e.g. PagerDuty answers
   *                            for the current shift only). Unknown, so neutral. Never 0.
   */
  shifts_defined?: number | null;
  live: boolean;
  source: string;
  note?: string | null;
}

/** A single on-call shift (matches backend OnCallShift). */
export interface OnCallShift {
  id: string;
  person: OnCallPerson;
  start_time: string;
  end_time: string;
  schedule_name: string;
  is_override: boolean;
}

/** Weekly on-call schedule response (matches backend OnCallScheduleResponse).
 *
 *  `shifts: []` with `live: true` is a measured zero — no rotation is configured. It is
 *  not a fetch failure, and it is not a coverage incident either. */
export interface OnCallScheduleResponse {
  shifts: OnCallShift[];
  week_start: string;
  week_end: string;
  live: boolean;
  source: string;
  note?: string | null;
}

/** Escalation policy (matches backend EscalationPolicy). */
export interface EscalationPolicy {
  id: string;
  name: string;
  description?: string;
  levels: Record<string, unknown>[];
  repeat_enabled?: boolean;
  repeat_after_minutes?: number;
  created_at?: string;
}

/** Escalation policies response. */
export interface EscalationPoliciesResponse {
  policies: EscalationPolicy[];
  total: number;
  live: boolean;
  source: string;
  note?: string | null;
}

/**
 * A change record exactly as the operations store returns it (backend `ChangeRecord`).
 *
 * This replaces a camelCase-ish `Change` interface that claimed `type`, `approved_at`,
 * `agent_id`, `agent_name` and `rollback_available` — none of which the backend has ever
 * sent. The real column is `change_type`; there is no approval timestamp and no
 * rollback-availability flag, only a `rollback_at` that is set if a rollback happened.
 *
 * `status` and `change_type` are the backend's lowercase enum values, NOT display labels.
 * Map them for display; do not compare against 'Pending' or 'Rolled Back'.
 */
export interface OpsChangeRecord {
  id: string;
  title: string;
  description: string;
  /** deployment | config | infrastructure | policy */
  change_type: string;
  /** pending | approved | rejected | deployed | rolled_back. Typed `string` because the store
   *  is free-form, but the values are `OpsChangeStatus` — use that union when deciding which
   *  transitions to offer, so the legal set stays in one place. */
  status: string;
  /** low | medium | high | critical */
  risk_level: string;
  affected_services: string[];
  affected_agents: string[];
  requested_by: string;
  approved_by?: string | null;
  deployed_by?: string | null;
  requested_at: string;
  scheduled_at?: string | null;
  deployed_at?: string | null;
  /** Set only when a rollback actually happened. There is no "rollback available" flag. */
  rollback_at?: string | null;
  deployment_id?: string | null;
  notes: string;
}

/**
 * @deprecated Use `OpsChangeRecord`. Kept only because `useOperationsApi.ts` re-exports the
 * name `Change`; it is now an alias for the real wire shape rather than a separate
 * camelCase invention, so code written against the old members stops compiling instead of
 * silently reading undefined.
 */
export type Change = OpsChangeRecord;

/** Change list response (matches backend ChangesListResponse). */
export interface ChangeListResponse {
  changes: OpsChangeRecord[];
  total: number;
  page: number;
  page_size: number;
  live: boolean;
  source: string;
  note?: string | null;
}

/**
 * Pending CHANGE approvals (matches backend PendingChangesResponse).
 *
 * The body key is `changes`, not `approvals` — the previous `approvals` member was never
 * present on the wire, so every read of it was undefined.
 *
 * NAME COLLISION, deliberate and load-bearing: a second `PendingApprovalsResponse`
 * interface exists further down this file for marketplace subscription approvals. TS
 * merges same-named interfaces in a module, so the merged type carries both this
 * `changes` member and the marketplace `subscriptions`/`by_resource_type` members. Read
 * only the members the endpoint you called actually returns. Renaming either one requires
 * editing the hook files that import it.
 */
export interface PendingApprovalsResponse {
  changes: OpsChangeRecord[];
  total: number;
  live: boolean;
  source: string;
  note?: string | null;
}

/** Single point in a metric trend (matches backend MetricsTrendPoint). */
export interface MetricsTrendPoint {
  timestamp: string;
  value: number;
  label?: string | null;
}

/** Trend data for a single metric (matches backend MetricsTrend). */
export interface MetricsTrend {
  metric_name: string;
  unit: string;
  points: MetricsTrendPoint[];
}

/** Ops trends response (matches backend MetricsTrendsResponse). */
export interface OpsTrendsResponse {
  trends: MetricsTrend[];
  period_start: string;
  period_end: string;
  live: boolean;
  source: string;
  note?: string | null;
}

/** Operations metrics summary values (matches backend OperationsMetricsSummary). */
export interface OperationsMetricsSummary {
  /**
   * Mean time to resolve, in minutes, averaged over resolved incidents only.
   *
   * null when NO incident was resolved in the window — there is nothing to
   * average. The backend used to coerce this to 0.0, which rendered "0m" in
   * success green under a Live badge and read as "we resolve every incident
   * instantly" when in fact nothing had ever been resolved. Render `—` /
   * "not measured", never 0, and never in a success colour.
   */
  mttr_minutes: number | null;
  /** null when no incident carries a detection latency. Nothing in the platform
   *  measures detection onset today, so this is null in practice. Never render 0
   *  as a "good" MTTD. */
  mttd_minutes: number | null;
  /**
   * Change failure rate, as a percentage.
   *
   * null when no change was recorded in the window, so the rate has no
   * denominator. 0 here is the most flattering number this summary can show —
   * a perfect change-failure rate — while actually meaning "no changes were
   * tracked at all". Render `—` / "no denominator", never 0%.
   */
  cfr_pct: number | null;
  /**
   * Share of discovered agents reporting healthy RIGHT NOW - a snapshot, not uptime
   * over a window. Nothing in the platform samples agent health over time, so this
   * number carries no measurement period despite sitting next to 30-day metrics.
   *
   * null when there was nothing to measure: no agents discovered, or every agent's
   * health resolved to UNKNOWN (the current state). Render `—`, never 0 (reads as a
   * total outage) and never 100 (reads as a perfectly healthy unexamined fleet).
   */
  fleet_health_pct: number | null;
  incident_count_30d: number;
  change_count_30d: number;
  alert_count_24h: number;
  /**
   * Null when no SLA targets are defined — there is nothing to measure, so the
   * backend sends `null` rather than `0.0`, which rendered as a green "0% SLA
   * Compliance" under a Live badge. Render `—`, never coerce to a number.
   */
  sla_compliance_pct: number | null;
  measurement_period_days: number;
}

/**
 * Operations metrics summary response (matches backend MetricsSummaryResponse).
 *
 * The backend nests the KPI values under `summary`. The optional dashboard fields
 * below are NOT populated by the backend (they have no live source yet), so they
 * remain undefined when live and the OpsOverview sections that read them fall back
 * to their demo/mock content rather than rendering fabricated data under a Live pill.
 */
export interface OpsMetricsSummaryResponse {
  summary: OperationsMetricsSummary;
  frameworkCompliance?: Array<{
    framework: string;
    status: 'compliant' | 'at-risk' | 'in-progress';
    controlsPassed: number;
    controlsTotal: number;
    nextAudit: string;
  }>;
  riskTrend7d?: Array<{ day: string; score: number }>;
  upcomingDeadlines?: Array<{
    title: string;
    dueDate: string;
    daysLeft: number;
    priority: 'high' | 'medium' | 'low';
  }>;
  policyViolations?: Array<{
    policy: string;
    agent: string;
    count: number;
    lastOccurrence: string;
  }>;
  trend24h?: Array<{
    hour: string;
    incidents: number;
    alerts: number;
    availability: number;
  }>;
  live: boolean;
  source: string;
  note?: string | null;
}

/**
 * One service quota with usage, exactly as `/operations/capacity/quotas` returns it
 * (backend `QuotaUsage`).
 *
 * Distinct from the `ServiceQuota` used by `governCapacityApi`: that one carries a derived
 * `status` band and no `region`; this one carries `region` and no status. The element type
 * here used to be `ServiceQuota`, so `quota.status` was undefined on every row.
 */
export interface OpsQuotaUsage {
  quota_code: string;
  quota_name: string;
  service_code: string;
  service_name: string;
  /** The quota limit. */
  value: number;
  usage: number;
  usage_pct: number;
  unit: string;
  adjustable: boolean;
  global_quota: boolean;
  region: string;
}

/**
 * A quota-approaching-limit alert from `/operations/capacity/alerts`
 * (backend `QuotaAlert`).
 *
 * Distinct from the `CapacityAlert` used by `governCapacityApi`, which carries
 * `value`/`usage`/`recommendation` and a two-value severity. This one carries
 * `current_usage_pct`/`threshold_pct`/`message` and the five-value alarm severity.
 */
export interface OpsQuotaAlert {
  quota_code: string;
  quota_name: string;
  service_code: string;
  current_usage_pct: number;
  threshold_pct: number;
  severity: AlarmSeverity;
  message: string;
}

/** Capacity quotas response (matches backend CapacityQuotasResponse). */
export interface CapacityQuotasResponse {
  quotas: OpsQuotaUsage[];
  total: number;
  /** Quotas above 90% usage. */
  critical_count: number;
  /** Quotas above 75% usage. */
  warning_count: number;
  live: boolean;
  source: string;
  note?: string | null;
}

/** Capacity alerts response (matches backend CapacityAlertsResponse). */
export interface CapacityAlertsResponse {
  alerts: OpsQuotaAlert[];
  total: number;
  live: boolean;
  source: string;
  note?: string | null;
}

/**
 * Request to create an incident.
 *
 * `severity` is the DISPLAY value ('Critical'…'Low'); `governOperationsApi.createIncident`
 * maps it to the backend's sev1…sev4 before sending. Sending 'Critical' straight at the
 * backend is a 422.
 *
 * `linked_alert_id` is accepted here for call-site convenience but the operations store has
 * no alert-linkage column, so it is dropped on the way out and never comes back. Do not
 * build UI that expects to read it later.
 */
export interface IncidentCreateRequest {
  title: string;
  description: string;
  severity: IncidentSeverity;
  owner: string;
  affected_agents?: string[];
  linked_alert_id?: string;
  /**
   * External onset — when the condition STARTED, not when this record is being filed. ISO
   * 8601; send UTC.
   *
   * OMIT IT unless you have a real onset. The intended source is a CloudWatch alarm's
   * `StateUpdatedTimestamp`; an operator typing "about an hour ago" is a claim, and the
   * service records that difference in `timestamp_source` ('observed' vs 'asserted').
   * Omitting it leaves the incident 'stamped' and its `ttd_minutes` null, which is the
   * honest state for an onset nobody observed — passing `new Date()` here to fill the field
   * would manufacture a measured 0-minute time-to-detect.
   *
   * The backend validates it: 422 if it is in the future, or more than 90 days old. A 422
   * here is a bad timestamp, not a transient failure — do not retry it unchanged.
   */
  detected_at?: string;
  /**
   * Store tags. These PERSIST, unlike `linked_alert_id` above: `tags` is on the backend's
   * `IncidentBase` and therefore on `IncidentCreate`, so the route stores what is sent and
   * `adaptOpsIncident` reads it straight back.
   *
   * Sent only when non-empty — an explicit `[]` and an omitted field mean the same thing to
   * the store, and omitting it keeps the request body to the fields the caller actually set.
   */
  tags?: string[];
}

/**
 * Request to update an incident.
 *
 * `status`/`severity` are DISPLAY values; `updateIncident` maps them to the backend enums.
 * 'Triaging' has no backend equivalent and maps to `investigating` — the nearest real
 * state. `resolution_notes` lands in the store's `resolution_summary`.
 */
export interface IncidentUpdateRequest {
  status?: IncidentStatus;
  severity?: IncidentSeverity;
  owner?: string;
  resolution_notes?: string;
  /**
   * The incident's COMPLETE tag list. Omit to leave tags untouched.
   *
   * REPLACES, never merges. The backend's `update_incident` applies
   * `model_dump(exclude_none=True)` and assigns the array wholesale, so a caller sending
   * `['eu-ai-act-73-reported']` on an incident that already carried
   * `['agentcore', 'eu-ai-act-73:general', 'AVA-DEMO-SEED:payload-key']` destroys all
   * three. Two of those losses are serious: the limb tag is the Art. 73 determination the
   * reporting clock is computed from, and `AVA-DEMO-SEED:<slug>` is the marker the
   * teardown script keys on - without it a seeded row becomes permanent.
   *
   * So: always spread the incident's existing `tags` and append.
   *
   * This field is also the only way to set `eu-ai-act-73-reported`, which is what stops
   * the Art. 73 countdown. It was missing from this interface, which is why that tag had
   * no writer anywhere in the product.
   */
  tags?: string[];
  /**
   * When the incident actually stopped, for a resolution being recorded after the fact. ISO
   * 8601; send UTC.
   *
   * Omit it and the service stamps `utcnow()` on the transition to 'Resolved', which makes
   * the resulting TTR the gap between two API calls rather than the outage's real length.
   * Supply it only from something that observed the recovery.
   *
   * The backend validates it: 422 if it is in the future, or earlier than the incident's own
   * `detected_at` (or `created_at` when no onset was recorded) — i.e. an incident cannot end
   * before it began. A 422 is an inconsistent timestamp, not a transient failure.
   */
  resolved_at?: string;
}

/**
 * Request to add a timeline event.
 *
 * `type` is the UI vocabulary; the backend column is `event_type` with the values
 * note | action | status_change | escalation, and 'comment' maps to 'note'.
 *
 * `actor` is REQUIRED by the backend. Unlike POST/PATCH /incidents, the timeline route
 * does not read the `x-user-email` header, so when `actor` is omitted the client sends
 * 'unknown' rather than letting the request 422. Pass the real actor when you know it.
 */
export interface TimelineEventRequest {
  type: 'comment' | 'action';
  description: string;
  actor?: string;
  metadata?: Record<string, string>;
}

/**
 * Request to create a change.
 *
 * `type` maps to the backend's `change_type`; `agent_id` becomes a one-element
 * `affected_agents`. The backend additionally REQUIRES `requested_by` and does not read
 * `x-user-email` on this route, so `createChange` fills it from the signed-in dev user and
 * falls back to 'unknown' — never to a plausible-looking name.
 */
export interface ChangeCreateRequest {
  title: string;
  description: string;
  type: ChangeType;
  agent_id?: string;
  risk_level: 'low' | 'medium' | 'high' | 'critical';
}

/**
 * Body of PATCH /operations/changes/{id} (backend `ChangeStatusUpdate`).
 *
 * WHAT THIS IS NOT: an approval workflow. There is no approval store
 * (`APPROVAL_REQUESTS_TABLE_NAME` is empty), no approver assignment, no multi-step chain and
 * no notification. This moves one column on an append-only log and appends an audit line to
 * the record's `notes` naming actor, old status, new status and reason. A UI built on it must
 * not imply that a decision was routed to anyone.
 */
export interface ChangeStatusUpdate {
  /** The status to move TO. Must be legal for the record's CURRENT status — see
   *  `OpsChangeStatus` for the transition table. An illegal move is a 409, not a silent no-op. */
  status: OpsChangeStatus;
  /**
   * Why. REQUIRED (non-empty) for `rejected` and `rolled_back`, optional for the rest.
   *
   * The backend rejects an empty reason on those two, and rightly: a rejection or a rollback
   * with no recorded reason is an audit row that cannot be read later. Default '' is only for
   * the transitions where the backend permits it.
   */
  reason?: string;
  /**
   * Who. Omit it and the backend reads the `x-user-email` header the request interceptor
   * attaches, falling back to the literal string 'unknown'.
   *
   * Prefer omitting: unlike POST /changes (whose `requested_by` this route does NOT read from
   * a header), the header IS honoured here, so passing an actor explicitly only creates a
   * second source of truth that can disagree with the rest of the audit trail.
   */
  actor?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Govern Operations wire shapes + adapters
//
// The operations router speaks snake_case Pydantic models. Several UI types in this file
// are camelCase (`Incident`, `IncidentTimelineEntry`) and predate the backend. Returning
// `.data` under a camelCase type was not a cosmetic mismatch: `incident.affectedAgents`
// and `incident.timeline[].timestamp` are undefined on every real row, so the first
// incident ever written to the table crashes the table renderer on
// `affectedAgents.length`. It stayed invisible only because
// `fsi-control-plane-govern-operations` holds two ALERT_SILENCE rows and zero incidents.
//
// Enum values differ too, in BOTH directions:
//   severity  sev1|sev2|sev3|sev4          <-> Critical|High|Medium|Low
//   status    open|investigating|…         <-> New|Triaging|Investigating|…
// so filters and PATCH bodies have to be mapped as well. Sending 'Resolved' as a status
// filter does not fail loudly — the service catches the ValueError and IGNORES the filter
// (govern_operations_service.py:1114-1119), returning every incident instead of the
// resolved ones. Sending it in a PATCH body is a 422.
//
// Rules these adapters follow:
//   * A field the store does not have is left empty/undefined, never invented.
//   * No count, duration or percentage is derived here. Provenance (`live`/`source`/`note`)
//     is passed through untouched — the client never upgrades or downgrades it.
// ─────────────────────────────────────────────────────────────────────────────

/** Timeline event exactly as the operations store returns it (backend `TimelineEvent`). */
export interface OpsTimelineEventWire {
  id: string;
  ts: string;
  /** status_change | note | action | escalation */
  event_type: string;
  actor: string;
  description: string;
  metadata?: Record<string, unknown> | null;
}

/** Incident exactly as the operations store returns it (backend `Incident`). */
export interface OpsIncidentWire {
  id: string;
  title: string;
  description: string;
  /** sev1 | sev2 | sev3 | sev4 */
  severity: string;
  /** open | investigating | identified | monitoring | resolved */
  status: string;
  affected_agents: string[];
  affected_services: string[];
  owner?: string | null;
  tags: string[];
  created_at: string;
  updated_at: string;
  /** External onset. Null when nobody supplied one — see `Incident.detectedAt`. */
  detected_at?: string | null;
  resolved_at?: string | null;
  /**
   * 'observed' | 'asserted' | 'stamped' — see `IncidentTimestampSource`.
   *
   * Absent (undefined) on a backend that predates the field. The backend's own default is
   * 'stamped', so an absent value is NOT information: do not coerce it here, because
   * "the service stamped this" and "this response cannot say" are different claims and only
   * the first one licenses calling the gap between two API calls a latency.
   */
  timestamp_source?: IncidentTimestampSource | null;
  created_by?: string | null;
  timeline: OpsTimelineEventWire[];
  resolution_summary?: string | null;
  /**
   * Time to detect, in minutes: `created_at - detected_at`.
   *
   * Null whenever `detected_at` is null, which is every incident created without an onset —
   * the service leaves it unpopulated rather than substituting `created_at` for an onset
   * nobody observed. Null is NOT a fast detection. Never render 0, and never average a null
   * in as a zero.
   */
  ttd_minutes?: number | null;
  /** Time to resolve, in minutes. A measured 0.0 is a real instant resolution, so test
   *  `!== null && !== undefined` — truthiness silently drops it. */
  ttr_minutes?: number | null;
}

/** Raw body of GET /operations/incidents (backend `IncidentsListResponse`). */
interface OpsIncidentsListWire {
  incidents: OpsIncidentWire[];
  total: number;
  page: number;
  page_size: number;
  mttr_minutes?: number | null;
  mttd_minutes?: number | null;
  live: boolean;
  source: string;
  note?: string | null;
}

/** Raw body of GET /operations/incidents/{id} (backend `IncidentResponse`). */
interface OpsIncidentDetailWire {
  incident: OpsIncidentWire;
  live: boolean;
  source: string;
  note?: string | null;
}

/**
 * Normalise a backend timestamp to an unambiguous UTC instant.
 *
 * The operations models use `datetime.utcnow()`, which serialises WITHOUT an offset
 * ("2026-09-26T14:03:02.117"). `Date.parse` treats an offset-less date-time as LOCAL time,
 * so every incident timestamp would be displayed shifted by the viewer's UTC offset. The
 * values are UTC by construction, so append the designator when it is missing.
 */
function opsUtcIso(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  // Already carries Z or ±hh:mm, or is a bare date — leave it alone.
  if (/(?:Z|[+-]\d{2}:?\d{2})$/.test(value) || !value.includes('T')) return value;
  return `${value}Z`;
}

const OPS_SEVERITY_TO_DISPLAY: Record<string, IncidentSeverity> = {
  sev1: 'Critical',
  sev2: 'High',
  sev3: 'Medium',
  sev4: 'Low',
};
const DISPLAY_TO_OPS_SEVERITY: Record<IncidentSeverity, string> = {
  Critical: 'sev1',
  High: 'sev2',
  Medium: 'sev3',
  Low: 'sev4',
};
const OPS_STATUS_TO_DISPLAY: Record<string, IncidentStatus> = {
  open: 'New',
  investigating: 'Investigating',
  identified: 'Identified',
  monitoring: 'Monitoring',
  resolved: 'Resolved',
};
/** 'Triaging' has no backend state; `investigating` is the nearest one that exists. */
const DISPLAY_TO_OPS_STATUS: Record<IncidentStatus, string> = {
  New: 'open',
  Triaging: 'investigating',
  Investigating: 'investigating',
  Identified: 'identified',
  Monitoring: 'monitoring',
  Resolved: 'resolved',
};
/** Backend event_type -> the UI's timeline vocabulary. 'note' is a comment; an escalation
 *  is an action (the UI has no escalation kind, and 'alert' would imply a CloudWatch
 *  alarm link that does not exist). */
const OPS_EVENT_TYPE_TO_DISPLAY: Record<string, IncidentTimelineEntry['type']> = {
  status_change: 'status_change',
  note: 'comment',
  action: 'action',
  escalation: 'action',
};

/** Coerce the store's free-form metadata dict to the UI's string map, without dropping
 *  keys: a non-string value is stringified rather than silently omitted. */
function opsTimelineMetadata(
  metadata: Record<string, unknown> | null | undefined
): Record<string, string> | undefined {
  if (!metadata) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(metadata)) {
    if (typeof v === 'string') {
      out[k] = v;
      continue;
    }
    // JSON.stringify returns undefined for undefined/function values at runtime.
    const json = JSON.stringify(v);
    out[k] = typeof json === 'string' ? json : 'null';
  }
  return out;
}

/** snake_case `TimelineEvent` -> camelCase `IncidentTimelineEntry`. */
export function adaptOpsTimelineEvent(wire: OpsTimelineEventWire): IncidentTimelineEntry {
  return {
    id: wire.id,
    timestamp: opsUtcIso(wire.ts) ?? wire.ts,
    type: OPS_EVENT_TYPE_TO_DISPLAY[wire.event_type] ?? 'action',
    actor: wire.actor,
    description: wire.description,
    metadata: opsTimelineMetadata(wire.metadata),
  };
}

/**
 * snake_case operations `Incident` -> the camelCase `Incident` the UI renders.
 *
 * Fields with no column in the store are left empty — see the `Incident` docblock for the
 * full list and what an empty value there means (and does not mean).
 */
export function adaptOpsIncident(wire: OpsIncidentWire): Incident {
  return {
    id: wire.id,
    title: wire.title,
    description: wire.description ?? '',
    severity: OPS_SEVERITY_TO_DISPLAY[wire.severity] ?? 'Medium',
    status: OPS_STATUS_TO_DISPLAY[wire.status] ?? 'New',
    // '' rather than a placeholder name: the store genuinely has no owner for this row.
    owner: wire.owner ?? '',
    createdAt: opsUtcIso(wire.created_at) ?? wire.created_at,
    updatedAt: opsUtcIso(wire.updated_at) ?? wire.updated_at,
    // The store has no acknowledgement timestamp at all. Undefined, not created_at.
    acknowledgedAt: undefined,
    // Onset, forwarded only when the store has one. `opsUtcIso` returns undefined for null,
    // which is what "no onset recorded" must stay as - createdAt is never substituted.
    detectedAt: opsUtcIso(wire.detected_at),
    // `?? undefined` and no default: an absent field means the response could not say which
    // provenance applies, and defaulting it to 'stamped' would put words in the store's
    // mouth about a number a consumer may then call measured.
    timestampSource: wire.timestamp_source ?? undefined,
    resolvedAt: opsUtcIso(wire.resolved_at),
    affectedAgents: wire.affected_agents ?? [],
    // No alert / runbook / postmortem / comms linkage exists in the store.
    relatedAlerts: [],
    runbooksExecuted: [],
    postmortemId: undefined,
    linkedAlertId: undefined,
    timeline: (wire.timeline ?? []).map(adaptOpsTimelineEvent),
    communicationLog: [],
    resolutionNotes: wire.resolution_summary ?? undefined,
    // Forwarded, not dropped. See the field docs on `Incident.tags`.
    tags: wire.tags ?? [],
  };
}

/**
 * The actor to attribute a write to, for the two operations routes that take it in the
 * BODY instead of reading the `x-user-email` header (POST /changes, POST
 * /incidents/{id}/timeline).
 *
 * Same source the request interceptor uses. 'unknown' when nobody is identified — the
 * backend's own choice of word for this, and deliberately not a plausible name.
 */
function opsActor(): string {
  try {
    return localStorage.getItem('dev_user_email') || 'unknown';
  } catch {
    // localStorage can throw in a hardened/embedded context.
    return 'unknown';
  }
}

/**
 * The one place that issues PATCH /operations/changes/{id}.
 *
 * Module-level rather than a method calling a sibling method: three entry points share it
 * (`updateChangeStatus` and the two legacy verb shims), and a member of `governOperationsApi`
 * that referenced the object it is declared in would make the object's own type circular.
 */
async function patchChangeStatus(
  changeId: string,
  update: ChangeStatusUpdate,
): Promise<OpsChangeRecord> {
  const body: Record<string, unknown> = { status: update.status };
  // Send `reason` whenever the caller passed one, including for the transitions where the
  // backend does not demand it - an approval that records WHY is strictly more useful in the
  // audit line than one that does not.
  if (update.reason !== undefined) body.reason = update.reason;
  // Only when explicitly supplied: omitting it lets the route attribute the write to the
  // `x-user-email` header, which is the same identity the rest of the audit trail uses.
  if (update.actor) body.actor = update.actor;
  return (await client.patch(
    `/api/v1/govern/operations/changes/${encodeURIComponent(changeId)}`,
    body,
  )).data;
}

/**
 * Govern Operations API - Fleet health, alerts, SLAs, on-call, changes.
 *
 * Base path is the backend router prefix `/api/v1/govern/operations`.
 *
 * PROVENANCE, as measured against the live account on 2026-09-26: `fleet/*` reads Bedrock +
 * CloudWatch, `alerts/*` reads CloudWatch alarms, `capacity/*` reads Service Quotas, and
 * `ssm/*` reads Systems Manager. `incidents`, `changes`, `sla` and `oncall/current` are
 * backed by the DynamoDB table `fsi-control-plane-govern-operations`, which holds two rows
 * (both ALERT_SILENCE) — so they return `live:true source:dynamodb` with EMPTY collections.
 *
 * That is a MEASURED ZERO, not a failure and not a reason to fall back to mock rows. The
 * previous version of this note claimed these endpoints "return live:false, so consumers
 * keep their mock/empty fallbacks", which is how fabricated rows ended up under a live
 * surface. A consumer of an empty-but-live collection owes the user empty-state copy ("No
 * incident has been recorded in this window"), NOT a 0 tile in success green.
 */
export const governOperationsApi = {
  // Fleet Health
  /** Get fleet status summary. GET /operations/fleet/status */
  fleetStatus: async (): Promise<FleetStatusResponse> =>
    (await client.get("/api/v1/govern/operations/fleet/status")).data,

  /**
   * List fleet agents. GET /operations/fleet/agents
   *
   * The backend honours ONLY `page`, `page_size` and `status`, so `limit`/`offset` are
   * translated to paging and `provider`/`search`/`sortBy`/`sortOrder` are NOT sent — they
   * were previously passed as query params that FastAPI silently discarded, which made an
   * unfiltered, unsorted list look filtered and sorted. Apply those client-side.
   *
   * `status: 'maintenance'` is passed through even though the backend has no such state:
   * the honest result is an empty list, not the whole fleet.
   */
  fleetAgents: async (filters?: {
    status?: FleetAgentStatus;
    provider?: 'AWS' | 'Azure' | 'GCP';
    search?: string;
    sortBy?: 'name' | 'status' | 'latency' | 'errorRate' | 'invocations';
    sortOrder?: 'asc' | 'desc';
    limit?: number;
    offset?: number;
  }): Promise<FleetAgentResponse> => {
    const pageSize = filters?.limit;
    const params: Record<string, string | number> = {};
    if (filters?.status) params.status = filters.status;
    if (pageSize) params.page_size = pageSize;
    if (filters?.offset && pageSize) params.page = Math.floor(filters.offset / pageSize) + 1;
    return (await client.get("/api/v1/govern/operations/fleet/agents", { params })).data;
  },

  /** Get agent detail. GET /operations/fleet/agents/{id} */
  agentDetail: async (agentId: string): Promise<AgentDetailResponse> =>
    (await client.get(`/api/v1/govern/operations/fleet/agents/${encodeURIComponent(agentId)}`)).data,

  // Alerts
  /**
   * Get active CloudWatch alarms. GET /operations/alerts/active
   *
   * The backend takes NO query parameters. `filters` is accepted for call-site
   * compatibility and deliberately NOT sent: passing it produced a request that looked
   * filtered and a response that was not. Filter the returned `alerts` client-side.
   *
   * `critical_count`/`high_count` in the response count the FULL alarm set, so they will
   * not agree with a client-side filtered list. Do not present them as the filtered totals.
   */
  activeAlerts: async (_filters?: {
    severity?: AlertSeverity;
    acknowledged?: boolean;
    agentId?: string;
    limit?: number;
  }): Promise<AlertListResponse> =>
    (await client.get("/api/v1/govern/operations/alerts/active")).data,

  /** Get custom alert rules (DynamoDB). GET /operations/alerts/rules */
  alertRules: async (): Promise<AlertRulesResponse> =>
    (await client.get("/api/v1/govern/operations/alerts/rules")).data,

  /** Acknowledge an alert. PATCH /operations/alerts/{id}/acknowledge (OPERATOR, no body -
   *  the backend infers the actor).
   *
   *  `alertId` is the alarm NAME (see Alert.id). Throws 404 when no alarm currently in
   *  ALARM state matches. Check `live`/`source` on the result: `dynamodb` means the ack is
   *  durable, `memory`/`not-configured` mean the write failed and it is not. */
  acknowledgeAlert: async (alertId: string): Promise<AlertAckResult> =>
    (await client.patch(`/api/v1/govern/operations/alerts/${encodeURIComponent(alertId)}/acknowledge`)).data,

  /** Create an alert silence. POST /operations/alerts/silences (OPERATOR, 201). */
  createSilence: async (data: AlertSilenceCreate): Promise<AlertSilenceResult> =>
    (await client.post("/api/v1/govern/operations/alerts/silences", data)).data,

  /** List stored silences. GET /operations/alerts/silences (VIEWER).
   *  Active only by default; `includeExpired` also returns ones that have ended. */
  silences: async (includeExpired = false): Promise<AlertSilencesResponse> =>
    (await client.get("/api/v1/govern/operations/alerts/silences", {
      params: { include_expired: includeExpired },
    })).data,

  /** End a silence now. DELETE /operations/alerts/silences/{id} (OPERATOR).
   *
   *  Despite the verb this ENDS the silence rather than removing the record: the backend
   *  updates the row in place and returns it with `ends_at` moved to now, so it keeps
   *  appearing under `silences(true)`. Say "ended", not "deleted".
   *
   *  Idempotent - ending an already-ended silence returns that record instead of failing.
   *  A 404 therefore means the id does not exist at all, which is a different thing. */
  expireSilence: async (silenceId: string): Promise<AlertSilenceResult> =>
    (await client.delete(
      `/api/v1/govern/operations/alerts/silences/${encodeURIComponent(silenceId)}`
    )).data,

  /**
   * Create an alert rule. POST /operations/alerts/rules (ADMIN, 201).
   *
   * The backend body is `AlertRuleCreate`: metric_namespace / metric_name / dimensions /
   * threshold / comparison / period_seconds / evaluation_periods / severity.
   *
   * `LegacyAlertRulePayload` cannot be translated to it — a free-text `condition` carries
   * neither a namespace nor a metric name, and there is nothing to infer them from. It
   * therefore rejects locally with that explanation instead of posting a body the backend
   * answers with a 422 whose detail lists fields the caller has never heard of.
   */
  createAlertRule: async (data: AlertRuleCreate | LegacyAlertRulePayload): Promise<AlertRule> => {
    if (!('metric_name' in data)) {
      throw new Error(
        'createAlertRule needs an AlertRuleCreate (metric_namespace, metric_name, ' +
        'comparison, period_seconds, evaluation_periods). The legacy { condition, ' +
        'threshold } payload cannot be translated: a free-text condition does not name a ' +
        'CloudWatch namespace or metric.'
      );
    }
    return (await client.post("/api/v1/govern/operations/alerts/rules", data)).data;
  },

  // Incidents
  // These are the ONLY working incident endpoints. They hit the operations incidents
  // store, a real DynamoDB table (snake_case `Incident` on the backend), so an empty
  // response is a measured zero rather than an unreachable store.
  //
  // Every method below crosses the snake_case/camelCase boundary via `adaptOpsIncident`.
  // Reading `.data` straight through is what made `incident.affectedAgents.length` a crash
  // waiting for the first row.
  //
  // The previous note here claimed "the live incident UI uses governIncidentApi" and that
  // these ops variants therefore stay gated to mock/empty in OpsOverview. Both halves were
  // false: governIncidentApi had no importers and its paths 404'd, so it was never the live
  // path for anything. It has been removed - see the comment at its former definition above.
  /**
   * List incidents. GET /operations/incidents
   *
   * Filter values are DISPLAY values and are mapped to the backend enums on the way out.
   * This matters: the service catches an unrecognised status/severity and IGNORES the
   * filter, so an unmapped 'Resolved' returned every incident rather than the resolved ones.
   *
   * `agentId` and `dateTo` are NOT sent — the backend has no such parameters (it windows on
   * a trailing `days` only). `dateFrom` is converted to that window, rounded UP to whole
   * days so nothing inside the requested range is cut off; `limit`/`offset` become
   * `limit`/`page`. Filter by agent client-side on `affectedAgents`.
   *
   * Returns camelCase `Incident` records; `live`/`source`/`note` are passed through as the
   * backend sent them.
   */
  incidents: async (filters?: {
    status?: IncidentStatus;
    severity?: IncidentSeverity;
    agentId?: string;
    dateFrom?: string;
    dateTo?: string;
    limit?: number;
    offset?: number;
  }): Promise<IncidentListResponse> => {
    const params: Record<string, string | number> = {};
    if (filters?.status) params.status = DISPLAY_TO_OPS_STATUS[filters.status];
    if (filters?.severity) params.severity = DISPLAY_TO_OPS_SEVERITY[filters.severity];
    if (filters?.limit) params.limit = filters.limit;
    if (filters?.offset && filters.limit) {
      params.page = Math.floor(filters.offset / filters.limit) + 1;
    }
    if (filters?.dateFrom) {
      const from = Date.parse(filters.dateFrom);
      if (!Number.isNaN(from)) {
        const days = Math.ceil((Date.now() - from) / 86_400_000);
        // The backend clamps to 1..365; clamp here too so an out-of-range value is a
        // narrower/wider window rather than a 422.
        params.days = Math.min(365, Math.max(1, days));
      }
    }
    const wire: OpsIncidentsListWire = (
      await client.get("/api/v1/govern/operations/incidents", { params })
    ).data;
    return {
      incidents: (wire.incidents ?? []).map(adaptOpsIncident),
      total: wire.total,
      page: wire.page,
      page_size: wire.page_size,
      mttr_minutes: wire.mttr_minutes ?? null,
      mttd_minutes: wire.mttd_minutes ?? null,
      live: wire.live,
      source: wire.source,
      note: wire.note,
    };
  },

  /** Get incident detail. GET /operations/incidents/{id}
   *  404s when the id does not exist. Returns the adapted camelCase record. */
  incidentDetail: async (incidentId: string): Promise<IncidentDetailResponse> => {
    const wire: OpsIncidentDetailWire = (
      await client.get(`/api/v1/govern/operations/incidents/${encodeURIComponent(incidentId)}`)
    ).data;
    return {
      incident: adaptOpsIncident(wire.incident),
      live: wire.live,
      source: wire.source,
      note: wire.note,
    };
  },

  /**
   * Create an incident. POST /operations/incidents (OPERATOR, 201).
   *
   * The route returns the bare snake_case `Incident`, not an envelope, so the
   * `{ incident, success, message }` wrapper is built here. Callers that branched on
   * `response.success` were reading undefined on every successful create and treating a
   * persisted incident as a failure; a rejected promise is now the only failure signal.
   *
   * Attribution comes from the `x-user-email` header the request interceptor attaches.
   *
   * `detected_at` is sent ONLY when the caller supplied one. It is deliberately not defaulted
   * to "now": an onset equal to the creation time yields a 0-minute time-to-detect, which is
   * the flattering lie this field exists to prevent.
   */
  createIncident: async (data: IncidentCreateRequest): Promise<IncidentMutationResponse> => {
    const body: Record<string, unknown> = {
      title: data.title,
      description: data.description,
      severity: DISPLAY_TO_OPS_SEVERITY[data.severity],
      owner: data.owner,
      affected_agents: data.affected_agents ?? [],
    };
    if (data.detected_at) body.detected_at = data.detected_at;
    // Only when there is something to say. The store treats an absent `tags` and an empty
    // array identically, and sending `[]` would put an empty claim on the wire.
    if (data.tags && data.tags.length > 0) body.tags = data.tags;
    const wire: OpsIncidentWire = (
      await client.post("/api/v1/govern/operations/incidents", body)
    ).data;
    const incident = adaptOpsIncident(wire);
    return { incident, success: true, message: `Incident ${incident.id} created` };
  },

  /**
   * Update an incident. PATCH /operations/incidents/{id} (OPERATOR).
   *
   * Maps the display status/severity to the backend enums — this is what previously turned
   * "resolve incident" into a 422, so no resolution was ever persisted. The route returns
   * the bare updated `Incident`; the envelope is built here.
   *
   * `resolved_at` is forwarded only when supplied — omitting it lets the service stamp the
   * moment of the call, which is the right default for a resolution being recorded as it
   * happens and the wrong one for a backfill.
   */
  updateIncident: async (id: string, data: IncidentUpdateRequest): Promise<IncidentMutationResponse> => {
    const body: Record<string, unknown> = {};
    if (data.status) body.status = DISPLAY_TO_OPS_STATUS[data.status];
    if (data.severity) body.severity = DISPLAY_TO_OPS_SEVERITY[data.severity];
    if (data.owner !== undefined) body.owner = data.owner;
    if (data.resolution_notes !== undefined) body.resolution_summary = data.resolution_notes;
    if (data.resolved_at) body.resolved_at = data.resolved_at;
    // `tags` was absent from this body, and the backend has accepted it on IncidentUpdate
    // all along - so the ONE field that can stop the Art. 73 reporting clock
    // (`eu-ai-act-73-reported`) could never be written by any caller. The consequence was
    // not cosmetic: an incident reported on day 3 of a 15-day period began rendering
    // "overdue" on day 16, an alarming verdict about a filing the UI had no way to see.
    //
    // REPLACES, it does not merge: the backend applies `model_dump(exclude_none=True)`, so
    // whatever array arrives here becomes the record's complete tag list. Callers must send
    // existing tags plus the new one, never the new one alone, or the Art. 73 LIMB tag and
    // the `AVA-DEMO-SEED:<slug>` marker are both erased - and erasing the seed marker
    // would make the row invisible to the teardown script.
    if (data.tags !== undefined) body.tags = data.tags;
    const wire: OpsIncidentWire = (
      await client.patch(`/api/v1/govern/operations/incidents/${encodeURIComponent(id)}`, body)
    ).data;
    const incident = adaptOpsIncident(wire);
    return { incident, success: true, message: `Incident ${incident.id} updated` };
  },

  /**
   * Add a timeline event to an incident. POST /operations/incidents/{id}/timeline
   * (OPERATOR, 201).
   *
   * TWO round trips, deliberately. The route returns only the created `TimelineEvent`, but
   * every caller needs the updated incident, so the event is written and then the incident
   * is re-read. The returned `incident` is therefore the store's record, not a locally
   * patched copy.
   *
   * If the write succeeds and the re-read fails, this rejects with a message that says the
   * event WAS persisted — so a caller keeping its optimistic copy is keeping something
   * true. Do not read a rejection here as "nothing was written".
   *
   * `actor` is required by the backend and this route does not read `x-user-email`, so an
   * omitted actor is sent as the signed-in dev user, or 'unknown'.
   */
  addTimelineEvent: async (incidentId: string, event: TimelineEventRequest): Promise<IncidentMutationResponse> => {
    await client.post(
      `/api/v1/govern/operations/incidents/${encodeURIComponent(incidentId)}/timeline`,
      {
        event_type: event.type === 'comment' ? 'note' : 'action',
        actor: event.actor || opsActor(),
        description: event.description,
        metadata: event.metadata ?? null,
      }
    );
    let wire: OpsIncidentDetailWire;
    try {
      wire = (
        await client.get(`/api/v1/govern/operations/incidents/${encodeURIComponent(incidentId)}`)
      ).data;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Timeline event WAS recorded on incident ${incidentId}, but re-reading the ` +
        `incident failed: ${detail}`
      );
    }
    const incident = adaptOpsIncident(wire.incident);
    return { incident, success: true, message: `Timeline event added to ${incident.id}` };
  },

  // SLAs
  /** List SLAs with compliance. GET /operations/sla
   *
   *  `total` counts the targets that could be EVALUATED; `targets_defined` counts the ones that
   *  exist. They differ whenever a metric has no measurement behind it, so a surface showing
   *  only `total` reports "0" for an account that has targets. Render both. */
  slas: async (): Promise<SLAListResponse> =>
    (await client.get("/api/v1/govern/operations/sla")).data,

  /** Get SLA breaches. GET /operations/sla/breaches (backend takes `days`). */
  slaBreaches: async (days = 30): Promise<SLABreachResponse> =>
    (await client.get("/api/v1/govern/operations/sla/breaches", { params: { days } })).data,

  /** Get SLA compliance report. GET /operations/sla/compliance (backend takes `days`). */
  slaCompliance: async (period: '7d' | '30d' | '90d' = '30d'): Promise<SLAComplianceResponse> => {
    const days = period === '7d' ? 7 : period === '90d' ? 90 : 30;
    return (await client.get("/api/v1/govern/operations/sla/compliance", { params: { days } })).data;
  },

  /** Get SLA error budgets. GET /operations/sla/error-budgets
   *  Registered BEFORE `GET /sla/{sla_id}` on the backend so the literal path wins. */
  slaErrorBudgets: async (): Promise<SLAErrorBudgetsResponse> =>
    (await client.get("/api/v1/govern/operations/sla/error-budgets")).data,

  /** Get one SLA with its compliance position, recent breaches and trend.
   *  GET /operations/sla/{sla_id} — 404s on an unknown id.
   *
   *  `compliance` is null for every SLA today (nothing measures them). Render "not
   *  measured"; a null compliance is NOT a breach and NOT compliance. */
  slaDetail: async (slaId: string): Promise<SLADetailResponse> =>
    (await client.get(`/api/v1/govern/operations/sla/${encodeURIComponent(slaId)}`)).data,

  /** Create an SLA target. POST /operations/sla (201, ADMIN). */
  createSla: async (data: SLATargetCreate): Promise<SLATarget> =>
    (await client.post("/api/v1/govern/operations/sla", data)).data,

  /** Acknowledge an SLA breach. PATCH /operations/sla/breaches/{id}/acknowledge
   *  (OPERATOR; backend infers the actor, so no body). */
  acknowledgeSlaBreach: async (breachId: string): Promise<SLABreach> =>
    (await client.patch(`/api/v1/govern/operations/sla/breaches/${encodeURIComponent(breachId)}/acknowledge`)).data,

  /** Resolve an SLA breach. PATCH /operations/sla/breaches/{id}/resolve (OPERATOR). */
  resolveSlaBreach: async (breachId: string, resolutionNotes = ''): Promise<SLABreach> =>
    (await client.patch(
      `/api/v1/govern/operations/sla/breaches/${encodeURIComponent(breachId)}/resolve`,
      { resolution_notes: resolutionNotes },
    )).data,

  // On-Call
  /** Get current on-call. GET /operations/oncall/current
   *
   *  Read `shifts_defined` before colouring a missing `primary` — see OnCallResponse. */
  onCall: async (): Promise<OnCallResponse> =>
    (await client.get("/api/v1/govern/operations/oncall/current")).data,

  /** Get the on-call shift schedule. GET /operations/oncall/schedule
   *  `weeks` is 1..4 and is clamped here to match the backend's Query bounds. */
  onCallSchedule: async (weeks = 1): Promise<OnCallScheduleResponse> =>
    (await client.get("/api/v1/govern/operations/oncall/schedule", {
      params: { weeks: Math.min(4, Math.max(1, Math.trunc(weeks))) },
    })).data,

  /** Get escalation policies. GET /operations/oncall/policies */
  escalationPolicies: async (): Promise<EscalationPoliciesResponse> =>
    (await client.get("/api/v1/govern/operations/oncall/policies")).data,

  // Changes
  // The store returns snake_case `OpsChangeRecord` rows (change_type, affected_*, notes,
  // rollback_at). These are now typed as what the backend actually sends; the old camelCase
  // `Change` interface promised `type`, `approved_at`, `agent_name` and
  // `rollback_available`, none of which exist on the wire.
  //
  // Rows in this table arrive ONLY from POST /operations/changes — no pipeline writes to it,
  // the deployments table is empty and the approval-requests table is unconfigured. So a
  // populated change log describes what operators (or a seeding script) recorded by hand, not
  // what the platform deployed. AWS Health (`governHealthApi.events`) is the one real
  // change-and-disruption feed in the account — see its docblock.
  //
  // The log is append-only apart from the status column, which PATCH
  // /operations/changes/{id} moves through a fixed transition table — see
  // `updateChangeStatus`. That is a status transition plus an audit line, NOT an approval
  // workflow, and no UI may present it as one.
  /**
   * Get the change log. GET /operations/changes
   *
   * The backend accepts ONLY `days`, `limit` and `page`. `status`, `type` and `agentId` are
   * NOT sent (there are no such parameters) and are NOT applied here either — filtering a
   * server-paginated page client-side would leave `total` describing a different set than
   * `changes`. Apply them in the component, and label the count accordingly.
   *
   * `dateFrom` becomes the trailing `days` window, rounded up; `dateTo` is unsupported.
   */
  changes: async (filters?: {
    status?: ChangeStatus;
    type?: ChangeType;
    agentId?: string;
    dateFrom?: string;
    dateTo?: string;
    limit?: number;
    offset?: number;
  }): Promise<ChangeListResponse> => {
    const params: Record<string, string | number> = {};
    if (filters?.limit) params.limit = filters.limit;
    if (filters?.offset && filters.limit) {
      params.page = Math.floor(filters.offset / filters.limit) + 1;
    }
    if (filters?.dateFrom) {
      const from = Date.parse(filters.dateFrom);
      if (!Number.isNaN(from)) {
        params.days = Math.min(365, Math.max(1, Math.ceil((Date.now() - from) / 86_400_000)));
      }
    }
    return (await client.get("/api/v1/govern/operations/changes", { params })).data;
  },

  /** Get changes awaiting approval. GET /operations/changes/pending
   *  The body key is `changes`, not `approvals`. */
  pendingApprovals: async (): Promise<PendingApprovalsResponse> =>
    (await client.get("/api/v1/govern/operations/changes/pending")).data,

  /**
   * Create a change record. POST /operations/changes (OPERATOR, 201).
   *
   * Translates to the backend `ChangeRecordCreate`: `type` -> `change_type`, `agent_id` ->
   * a one-element `affected_agents`, and the REQUIRED `requested_by`, which this route does
   * not take from `x-user-email`, from the signed-in dev user (else 'unknown'). Without
   * that translation the post was a 422.
   */
  createChange: async (data: ChangeCreateRequest): Promise<OpsChangeRecord> =>
    (await client.post("/api/v1/govern/operations/changes", {
      title: data.title,
      description: data.description,
      change_type: data.type,
      risk_level: data.risk_level,
      affected_agents: data.agent_id ? [data.agent_id] : [],
      affected_services: [],
      requested_by: opsActor(),
    })).data,

  /**
   * Move a change to another status. PATCH /operations/changes/{id} (OPERATOR).
   *
   * Returns the updated bare `ChangeRecord` — no live/source/note triple, and `create_change`'s
   * in-process fallback list applies to this store too, so a resolved promise is NOT a
   * durability claim. Re-read the log and let ITS badge say where the rows came from.
   *
   * Errors worth branching on, because they mean different things to a user:
   *   403 — the session is below OPERATOR. Nothing was written; the guard worked.
   *   404 — no change with that id. On a store whose rows can live in process memory this can
   *         also mean "the backend restarted since the row was created".
   *   409 — the transition is illegal from the record's current status. The detail names both
   *         statuses. This is a stale page, not bad input: refresh and re-read the row.
   *   422 — a rejection or rollback with an empty reason, or an unknown status value.
   *
   * There is deliberately no approve/reject/rollback convenience method per verb: the legal
   * transitions depend on the row's CURRENT status, so the caller has to know it anyway.
   */
  updateChangeStatus: (changeId: string, update: ChangeStatusUpdate): Promise<OpsChangeRecord> =>
    patchChangeStatus(changeId, update),

  /**
   * Approve a change. LEGACY SHIM over `updateChangeStatus`.
   *
   * This used to reject locally with "approval is not implemented", which was true then and is
   * false now: PATCH /operations/changes/{id} exists. It still is NOT an approval workflow —
   * there is no approval store, no approver routing and no notification, just a status column
   * and an audit line (see `ChangeStatusUpdate`) — and the transition only succeeds from
   * `pending`; from anything else the backend answers 409.
   *
   * Kept only because `useOperationsApi.useChangeMutations` calls this signature. New code
   * should call `updateChangeStatus` directly, where the target status is explicit.
   */
  approveChange: (changeId: string, approvedBy: string, comment?: string): Promise<OpsChangeRecord> =>
    patchChangeStatus(changeId, {
      status: 'approved',
      reason: comment ?? '',
      actor: approvedBy || undefined,
    }),

  /**
   * Reject a change. LEGACY SHIM over `updateChangeStatus` — see `approveChange`.
   *
   * `reason` is forwarded verbatim and the backend REQUIRES it to be non-empty for a
   * rejection: an empty string is a 422 here rather than an unexplained audit row.
   * Legal from `pending` and from `approved`.
   */
  rejectChange: (changeId: string, rejectedBy: string, reason: string): Promise<OpsChangeRecord> =>
    patchChangeStatus(changeId, {
      status: 'rejected',
      reason,
      actor: rejectedBy || undefined,
    }),

  // Metrics & Trends
  /**
   * Key operations metrics. GET /operations/metrics/summary — KPIs nested under `summary`,
   * `source: "computed"`, and LIVE today.
   *
   * Four of the seven KPIs are nullable and are null right now: `mttr_minutes`,
   * `mttd_minutes`, `cfr_pct`, `fleet_health_pct`, plus `sla_compliance_pct`. Null means
   * NOT MEASURED, and each of them has a specific flattering zero to avoid — see the field
   * docs on `OperationsMetricsSummary`. The counts (`incident_count_30d`,
   * `change_count_30d`, `alert_count_24h`) are real counts and a 0 there is a true zero,
   * but it still must not be painted success green.
   *
   * `frameworkCompliance` / `riskTrend7d` / `upcomingDeadlines` / `policyViolations` /
   * `trend24h` are never sent by the backend. They stay undefined; do not synthesise them.
   */
  opsMetrics: async (): Promise<OpsMetricsSummaryResponse> =>
    (await client.get("/api/v1/govern/operations/metrics/summary")).data,

  /** Historical metric trends. GET /operations/metrics/trends
   *  The backend clamps `days` to 7..90, so a 30d/90d/7d period maps 1:1.
   *  `trends: []` means no metric had any datapoint in the window. */
  opsTrends: async (period: '7d' | '30d' | '90d' = '30d'): Promise<OpsTrendsResponse> => {
    const days = period === '7d' ? 7 : period === '90d' ? 90 : 30;
    return (await client.get("/api/v1/govern/operations/metrics/trends", { params: { days } })).data;
  },

  // Capacity
  // NOTE: the Capacity tab does NOT use these — CapacityPlanning.tsx calls
  // `governCapacityApi` directly. These two are kept because they are the operations
  // router's own Service Quotas read (elements are `OpsQuotaUsage`/`OpsQuotaAlert`, which
  // differ from governCapacityApi's `ServiceQuota`/`CapacityAlert`).
  /** Get capacity quotas. GET /operations/capacity/quotas (Service Quotas, live). */
  capacityQuotas: async (): Promise<CapacityQuotasResponse> =>
    (await client.get("/api/v1/govern/operations/capacity/quotas")).data,

  /** Get capacity alerts. GET /operations/capacity/alerts — derived from the quota usage
   *  above, so `source: "computed"`. An empty list means no quota crossed its threshold. */
  capacityAlerts: async (): Promise<CapacityAlertsResponse> =>
    (await client.get("/api/v1/govern/operations/capacity/alerts")).data,

  // ── SSM Fleet Manager (READ-ONLY; execution is intentionally NOT exposed) ──
  //
  // All three are live backends on already-granted IAM (ssm:DescribeInstanceInformation,
  // ssm:ListDocuments, ssm:ListCommands). They are the real source behind the Runbooks tab;
  // nothing here derives or invents a row. There is deliberately no SendCommand /
  // StartAutomationExecution method: AVA reads the runbook catalog, it does not run runbooks.
  /** SSM managed-instance fleet. GET /operations/ssm/managed-instances
   *  `online_count` counts ping_status === 'Online'. `instances: []` with live:true means no
   *  instance is SSM-managed in the governed region — not that the read failed. */
  ssmManagedInstances: async (): Promise<SsmManagedInstancesResponse> =>
    (await client.get("/api/v1/govern/operations/ssm/managed-instances")).data,
  /** SSM document/runbook catalog. GET /operations/ssm/runbooks
   *  `command_count` + `automation_count` split `runbooks` by `document_type`; they are
   *  server-side counts, so do not recompute them from a filtered list. */
  ssmRunbooks: async (): Promise<SsmRunbooksResponse> =>
    (await client.get("/api/v1/govern/operations/ssm/runbooks")).data,
  /** SSM command execution history. GET /operations/ssm/command-history
   *  Trailing `days` window. An empty list is "no Run Command execution in the window",
   *  which is the normal state for an account that never runs them. */
  ssmCommandHistory: async (days = 7): Promise<SsmCommandHistoryResponse> =>
    (await client.get("/api/v1/govern/operations/ssm/command-history", { params: { days } })).data,

  // ── Agentic Endpoints (EUC) ──
  /**
   * Workforce agentic-tool inventory. GET /govern/euc/inventory
   *
   * NOTE the path: this lives under `/govern/euc`, NOT `/govern/operations`, because the
   * records describe end-user devices rather than fleet agents. It is grouped here because
   * the Operations hub is where it renders.
   *
   * AVA ships no endpoint collector, so until a customer wires one (SSM Inventory, Intune,
   * Jamf, or an EDR feed) this returns `live:false` with `records: []` and a `note` naming
   * what to connect. An empty inventory is NOT evidence of a clean estate — read
   * `coverage` and `coverage.blind_spots` before any count.
   *
   * `knownDevices` is the managed-device total from the customer's MDM. Supplying it gives
   * `coverage.endpoints` a real denominator; omitting it leaves `pct` null, which renders as
   * "no denominator" rather than implying full coverage of an unknown estate.
   */
  eucInventory: async (days = 30, knownDevices = 0): Promise<EucInventoryResponse> =>
    (await client.get("/api/v1/govern/euc/inventory", {
      params: { days, known_devices: knownDevices },
    })).data,
};

// ── SSM Fleet Manager read-only shapes ──
export interface SsmManagedInstance {
  instance_id: string;
  name?: string | null;
  ping_status: string;
  platform_type?: string | null;
  platform_name?: string | null;
  agent_version?: string | null;
  ip_address?: string | null;
  resource_type?: string | null;
  last_ping_at?: string | null;
}
export interface SsmManagedInstancesResponse {
  instances: SsmManagedInstance[];
  total: number;
  online_count: number;
  live: boolean;
  source: string;
  note?: string | null;
}
export interface SsmRunbookDoc {
  name: string;
  document_type: string;
  document_format?: string | null;
  owner?: string | null;
  platform_types: string[];
  target_type?: string | null;
  default_version?: string | null;
}
/**
 * Backend: `SsmRunbooksResponse` in `models/govern_operations.py:1425`.
 *
 * Carries the explicit `truncated` + `scanned` truncation pair, the same contract as
 * `AwsScpResponse` / `AwsAgentCorePostureResponse`. When `truncated` is true, `total`,
 * `command_count` and `automation_count` are FLOORS, not totals, and no renderer may
 * present them as a complete catalog.
 */
export interface SsmRunbooksResponse {
  runbooks: SsmRunbookDoc[];
  /** Documents returned. A FLOOR when `truncated`. */
  total: number;
  /** A FLOOR when `truncated`. */
  command_count: number;
  /** A FLOOR when `truncated`. */
  automation_count: number;
  /** TRUNCATION: the paginator stopped early (resume token left), so counts are floors. */
  truncated: boolean;
  /** Documents the walk actually read. Equal to `total` today. */
  scanned: number;
  live: boolean;
  source: string;
  note?: string | null;
}
export interface SsmCommandRecord {
  command_id: string;
  document_name: string;
  status: string;
  targets_count: number;
  requested_at?: string | null;
  completed_at?: string | null;
  comment?: string | null;
  error_count?: number | null;
}
export interface SsmCommandHistoryResponse {
  commands: SsmCommandRecord[];
  total: number;
  live: boolean;
  source: string;
  note?: string | null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Agentic Endpoints (EUC — End User Computing) shapes
//
// Mirrors backend `models/govern_euc.py`. Governs agentic AI tooling in the hands of the
// WORKFORCE (Amazon Quick on desktop, Copilot, ChatGPT desktop) as distinct from the
// agentic *coding* tooling under `/govern/developer-ai`. The primitive that module lacks,
// and the reason this is a separate record shape, is an endpoint identity that is not an
// EC2 instance — a laptop, a VDI, a phone.
//
// Every optional-and-nullable field below is nullable for a reason. `risk_score: null` is
// "not enough was collected to score", never 0. `principal: null` is "no human can be
// named", never "nobody". `endpoint: null` is "the device behind this is genuinely
// unknown", never "there is no device".
// ─────────────────────────────────────────────────────────────────────────────

/** How firmly an observed agent action ties to a named human. */
export type IdentityConfidence =
  /** Resolved to a directory principal — IAM Identity Center, Entra, Okta. */
  | 'federated'
  /** Tied to a person via a secondary join. Usable for triage, NOT for attestation. */
  | 'inferred'
  /** Observed, but no human can be named. A governance finding in its own right. */
  | 'unattributable';

/** Which channel produced a record. Deliberately tool-agnostic — AVA ships no agent. */
export type CollectorSource =
  | 'ssm_inventory'
  | 'intune'
  | 'jamf'
  | 'edr'
  | 'cloudtrail'
  /**
   * A redacted device digest shipped by the CloudWatch agent to a log group and read with
   * Logs Insights. DELIBERATELY distinct from 'cloudtrail': this is endpoint-sourced and
   * says what is CONFIGURED on the device, whereas CloudTrail is cloud-sourced and says
   * what was INVOKED. Conflating them would let device config masquerade as evidence of use.
   *
   * This member was missing while the backend already emitted it, and because
   * `COLLECTOR_META` is typed `Record<CollectorSource, Meta>`, a stale union meant the
   * exhaustiveness check passed and the missing map entry was only reachable at runtime —
   * the first real record from this collector crashed the whole tab on
   * `COLLECTOR_META[collector].hint`. Keep this union in step with
   * `backend/src/models/govern_euc.py::CollectorSource`.
   */
  | 'cloudwatch_logs'
  | 'network_egress'
  /** Operator-entered. Never counts toward live coverage. */
  | 'manual';

/**
 * What an agent can DO on or from the endpoint. Risk lives here, not in the tool's name.
 *
 * Two groups. The AUTHORING group is what makes a citizen developer a citizen developer:
 * they are producing artifacts that run. The DEVICE group is what the tool can reach while
 * doing it. Authoring capability with no `sdlc_provenance` is the defining risk of this
 * population — software is being written and run with no review, scan or change control.
 */
export type EucCapability =
  // ── Authoring: the citizen-developer risk ─────────────────────────────────
  /** Generates code or scripts that get run somewhere. The gap is not that the code
   *  exists, it is that it reached a runtime with no PR, reviewer, SAST or pipeline. */
  | 'code_authoring'
  /** Builds a flow or automation that runs unattended — Quick Flows, Power Automate, a
   *  Copilot Studio agent. Persists and fires without the author present. */
  | 'automation_authoring'
  /** Shares an authored agent with colleagues. The blast-radius capability: an unreviewed
   *  artifact becomes someone else's dependency. */
  | 'agent_publishing'
  /** Binds an authored automation to a system of record — production DB, CRM, ERP. A
   *  production change made outside change management. */
  | 'data_source_binding'
  // ── Device: what the tool can reach ───────────────────────────────────────
  | 'local_file_read'
  /** Reaches system temp dirs REGARDLESS of folder grants, so a folder-grant attestation
   *  alone overstates containment. */
  | 'temp_dir_access'
  /** Highest risk: runs an arbitrary local executable with injected environment variables
   *  (where credentials get injected) and produces NO cloud audit record. */
  | 'local_exec'
  | 'remote_mcp'
  | 'saas_connector'
  | 'mail_send'
  | 'scheduled_autonomy'
  | 'knowledge_index';

/**
 * Whether an authored artifact ever met an engineering control.
 *
 * `none` and `unknown` are NEVER interchangeable and must never be summed into one
 * number: `none` is a FINDING (a control was looked for and no control applied),
 * `unknown` is a COLLECTION GAP (provenance was never collected). The backend reports
 * them separately for exactly that reason.
 */
export type SdlcProvenance =
  /** Landed in a repo, or passed a pipeline, review or change record. */
  | 'governed'
  /** Some control applied — version-controlled but unreviewed, or reviewed but never
   *  scanned. Named rather than rounded up to `governed`. */
  | 'partial'
  /** Authored and run with no engineering control in the path at all. A finding. */
  | 'none'
  /** Not collected. Never render as `governed` — an uncollected provenance is not a clean
   *  one, and the backend scores this default as risk-bearing. */
  | 'unknown';

/** Effective permission for a capability. `unknown` is NOT a safe default. */
export type PermissionState = 'always_allow' | 'ask_each_time' | 'always_deny' | 'unknown';

/** Whether the organisation has blessed this tool/capability pairing. */
export type SanctionState = 'sanctioned' | 'unsanctioned' | 'pending_review' | 'unknown';

/** A managed (or merely observed) end-user device. */
export interface EucEndpoint {
  /** Collector-scoped device identifier (Intune device id, Jamf serial, SSM node id). */
  endpoint_id: string;
  collector: CollectorSource;
  /** NOT masked. The backend runs this through mask_arn, which only shortens strings
   *  beginning with 'arn:', so `LAPTOP-JSMITH` arrives verbatim. Suppression is a
   *  device-side control (AVA_EUC_OMIT_HOSTNAME / -OmitHostname omits the key), because
   *  the hostname is the join key for this surface. Treat as identifying data when
   *  rendering. */
  hostname?: string | null;
  os_platform?: string | null;
  os_version?: string | null;
  /** False means observed but unmanaged — a finding, since no permission state can be
   *  collected from it, so its grants are assumptions. */
  managed: boolean;
  /** Directory principal of the device owner. Passed through mask_arn like `hostname`,
   *  so a UPN or DOMAIN\\user arrives verbatim. */
  owner_principal?: string | null;
  identity_confidence: IdentityConfidence;
  last_seen?: string | null;
}

/** One capability of one agent, with its effective permission and the evidence for it. */
export interface EucAgentCapability {
  capability: EucCapability;
  permission: PermissionState;
  sanction: SanctionState;
  /** Never empty — an unevidenced capability claim is indistinguishable from a guess. */
  evidence: string;
  /** The granted folder, the MCP command and whether it carries env vars, the connector. */
  detail?: string | null;
  /** null means UNOBSERVED, never "unused" — most EUC channels cannot see this. */
  last_exercised?: string | null;
}

/** One agentic tool, on one endpoint, for one principal. */
export interface EucAgentRecord {
  /** Masked directory principal. null when unattributable. */
  principal?: string | null;
  identity_confidence: IdentityConfidence;
  tool: string;
  tool_version?: string | null;
  vendor?: string | null;
  /** null when the record came from a cloud-only signal, so the device is genuinely
   *  unknown rather than assumed absent. */
  endpoint?: EucEndpoint | null;
  /** Every channel that contributed. More than one is corroboration. */
  collectors: CollectorSource[];
  capabilities: EucAgentCapability[];
  sanction: SanctionState;
  /** Whether artifacts this agent authors meet any engineering control. Only meaningful
   *  when the agent has an authoring capability; the backend ignores it otherwise.
   *  Defaults to 'unknown', which is scored as risk-bearing rather than clean. */
  sdlc_provenance: SdlcProvenance;
  /** Scripts, flows or agents this principal authored in the window. null means
   *  UNCOUNTED, never zero — most collectors cannot see this, and a 0 would read as
   *  "this citizen developer built nothing", the opposite reading. */
  artifacts_authored: number | null;
  first_seen?: string | null;
  last_seen?: string | null;
  /** 0-100, or null when too little was collected to score honestly. null is NOT 0 —
   *  an unscored agent is not a safe agent, and a 0 would sort it to the bottom. */
  risk_score: number | null;
  needs_attention: boolean;
  attention_reason?: string | null;
}

/** How much of the workforce estate the answer actually covers. Render BEFORE findings. */
export interface EucCoverage {
  /** Devices reporting / devices known. `pct` is null without an MDM denominator. */
  endpoints: CoverageRatio;
  permissions: CoverageRatio;
  cloud_telemetry: CoverageRatio;
  identity: CoverageRatio;
  /** Observed actions naming no human. Read alongside `identity`; a non-zero value here is
   *  a finding, not a rounding error. */
  unattributable_actions: number;
  /** Plain-language statements of what this answer CANNOT see. Print verbatim. */
  blind_spots: string[];
}

export interface EucInventoryResponse {
  records: EucAgentRecord[];
  total_records: number;
  by_tool: Record<string, number>;
  by_capability: Record<string, number>;
  by_sanction: Record<string, number>;
  by_identity_confidence: Record<string, number>;
  /** Counted over AUTHORING agents ONLY — the SDLC question does not apply to a read-only
   *  productivity tool, so `total_records` is the wrong denominator for it. Keys are
   *  `SdlcProvenance` values; a missing key means 0 and must still be rendered. */
  by_sdlc_provenance: Record<string, number>;
  /** Agents with at least one authoring capability. The denominator for
   *  `by_sdlc_provenance` and `authoring_without_sdlc_control`. */
  authoring_agents: number;
  /** Authoring agents whose provenance is `none` — and ONLY `none`. Reported separately
   *  from the `unknown` bucket so a collection gap is never presented as a finding, and a
   *  finding is never softened into a collection gap. Do not add the two together. */
  authoring_without_sdlc_control: number;
  needs_attention_count: number;
  endpoints_reporting: number;
  coverage: EucCoverage;
  window_days: number;
  live: boolean;
  source: string;
  note?: string | null;
}

// =============================================================================
// Govern Marketplace API
// =============================================================================

export type ResourceType = 'agent' | 'mcp_server' | 'a2a_agent' | 'knowledge_base' | 'skill' | 'harness' | 'model';
export type ListingVisibility = 'internal' | 'team' | 'restricted';
export type ApprovalMode = 'require_approval' | 'auto_approve' | 'deny';
export type ListingStatus = 'draft' | 'published' | 'deprecated' | 'archived';
export type SubscriptionStatus = 'pending' | 'active' | 'revoked' | 'expired' | 'denied';
export type RiskLevel = 'low' | 'medium' | 'high' | 'critical';

export interface ListingMetadata {
  capabilities: string[];
  use_cases: string[];
  limitations: string[];
  documentation_url?: string;
  support_contact?: string;
  sla_tier?: string;
  tags: string[];
}

export interface CostInfo {
  cost_model: string;
  estimated_cost_per_1k?: number;
  cost_center_required: boolean;
  billing_code?: string;
}

export interface ApprovalStep {
  step_number: number;
  approver_type: string;
  approved_by?: string;
  approved_at?: string;
  status: 'pending' | 'approved' | 'denied';
}

export interface RecertificationConfig {
  enabled: boolean;
  interval_days: number;
  grace_period_days: number;
}

export interface MarketplaceListing {
  id: string;
  name: string;
  description: string;
  resource_type: ResourceType;
  resource_id: string;
  owner_team: string;
  owner_email?: string;
  visibility: ListingVisibility;
  approval_mode: ApprovalMode;
  risk_level: RiskLevel;
  allowed_teams: string[];
  metadata: ListingMetadata;
  cost_info: CostInfo;
  category: string;
  featured: boolean;
  status: ListingStatus;
  created_at: string;
  updated_at: string;
  published_at?: string;
  created_by?: string;
  subscriber_count: number;
  total_invocations: number;
  avg_rating?: number;
  required_guardrail_ids?: string[];
  required_policy_engine_id?: string;
  data_classification?: string;
  compliance_frameworks?: string[];
  requires_attestation?: boolean;
  attestation_text?: string;
  rate_limit_per_minute?: number;
  rate_limit_per_day?: number;
  default_budget_limit?: number;
  recertification?: RecertificationConfig;
}

export interface CatalogItem {
  id: string;
  name: string;
  description: string;
  resource_type: ResourceType;
  resource_id: string;
  owner_team: string;
  category: string;
  featured: boolean;
  risk_level: RiskLevel;
  capabilities: string[];
  tags: string[];
  approval_mode: ApprovalMode;
  cost_model: string;
  estimated_cost_per_1k?: number;
  sla_tier?: string;
  subscriber_count: number;
  avg_rating?: number;
  user_subscription_status?: SubscriptionStatus;
  user_subscription_id?: string;
}

export interface UsageMetrics {
  total_invocations: number;
  total_tokens: number;
  total_cost: number;
  last_invocation?: string;
  invocations_30d: number;
  cost_30d: number;
}

export interface Subscription {
  id: string;
  listing_id: string;
  user_id: string;
  user_email: string;
  business_unit: string;
  cost_center: string;
  justification: string;
  requested_access_level: string;
  status: SubscriptionStatus;
  resource_type?: ResourceType;
  resource_id?: string;
  listing_name?: string;
  created_at: string;
  updated_at: string;
  approved_at?: string;
  expires_at?: string;
  revoked_at?: string;
  approved_by?: string;
  denied_by?: string;
  denial_reason?: string;
  usage: UsageMetrics;
  approval_chain?: ApprovalStep[];
  current_approval_step?: number;
  attestation_accepted?: boolean;
  attestation_accepted_at?: string;
  budget_limit?: number;
  budget_spent_this_month?: number;
  budget_alert_threshold?: number;
  rate_limit_per_minute?: number;
  rate_limit_per_day?: number;
  invocations_this_minute?: number;
  invocations_today?: number;
  last_rate_reset?: string;
  last_recertification?: string;
  next_recertification_due?: string;
  recertification_reminder_sent?: boolean;
}

export interface ListingsResponse {
  listings: MarketplaceListing[];
  total: number;
  page: number;
  page_size: number;
  live: boolean;
  source: string;
  note?: string;
}

export interface CatalogResponse {
  items: CatalogItem[];
  total: number;
  page: number;
  page_size: number;
  categories: string[];
  resource_types: string[];
  live: boolean;
  source: string;
  note?: string;
}

export interface CatalogItemDetailResponse {
  item: CatalogItem;
  full_description: string;
  use_cases: string[];
  limitations: string[];
  documentation_url?: string;
  support_contact?: string;
  related_items: CatalogItem[];
  live: boolean;
  source: string;
  note?: string;
}

export interface MySubscriptionsResponse {
  subscriptions: Subscription[];
  total: number;
  active_count: number;
  pending_count: number;
  total_cost_30d: number;
  live: boolean;
  source: string;
  note?: string;
}

export interface PendingApprovalsResponse {
  subscriptions: Subscription[];
  total: number;
  by_resource_type: Record<string, number>;
  live: boolean;
  source: string;
  note?: string | null;
}

export interface AdminSubscriptionsResponse {
  subscriptions: Subscription[];
  total: number;
  active_count: number;
  pending_count: number;
  revoked_count: number;
  expired_count: number;
  denied_count: number;
  live: boolean;
  source: string;
  note?: string;
}

export interface UsageByBusinessUnit {
  business_unit: string;
  subscriber_count: number;
  total_invocations_30d: number;
  total_cost_30d: number;
  top_resources: string[];
}

export interface UsageByResource {
  listing_id: string;
  listing_name: string;
  resource_type: ResourceType;
  subscriber_count: number;
  total_invocations_30d: number;
  total_cost_30d: number;
  top_business_units: string[];
}

export interface UsageAnalyticsResponse {
  period_start: string;
  period_end: string;
  total_subscribers: number;
  total_invocations: number;
  total_cost: number;
  by_business_unit: UsageByBusinessUnit[];
  by_resource: UsageByResource[];
  live: boolean;
  source: string;
  note?: string;
}

export interface EntitlementResult {
  entitled: boolean;
  subscription_id?: string;
  access_level?: string;
  expires_at?: string;
  reason: string;
}

export const governMarketplaceApi = {
  // Listing Management (Admin)
  /** Create a new marketplace listing. */
  createListing: async (data: Partial<MarketplaceListing>): Promise<MarketplaceListing> =>
    (await client.post("/api/v1/govern/marketplace/listings", data)).data,

  /** List all marketplace listings (admin view). */
  listListings: async (params?: { status?: ListingStatus; page?: number; page_size?: number }): Promise<ListingsResponse> =>
    (await client.get("/api/v1/govern/marketplace/listings", { params })).data,

  /** Get a listing by ID. */
  getListing: async (listingId: string): Promise<{ listing: MarketplaceListing }> =>
    (await client.get(`/api/v1/govern/marketplace/listings/${encodeURIComponent(listingId)}`)).data,

  /** Update a marketplace listing. */
  updateListing: async (listingId: string, data: Partial<MarketplaceListing>): Promise<MarketplaceListing> =>
    (await client.put(`/api/v1/govern/marketplace/listings/${encodeURIComponent(listingId)}`, data)).data,

  /** Delete a marketplace listing. */
  deleteListing: async (listingId: string): Promise<MarketplaceListing> =>
    (await client.delete(`/api/v1/govern/marketplace/listings/${encodeURIComponent(listingId)}`)).data,

  /** Publish a listing. */
  publishListing: async (listingId: string): Promise<MarketplaceListing> =>
    (await client.post(`/api/v1/govern/marketplace/listings/${encodeURIComponent(listingId)}/publish`)).data,

  /** Unpublish a listing. */
  unpublishListing: async (listingId: string): Promise<MarketplaceListing> =>
    (await client.post(`/api/v1/govern/marketplace/listings/${encodeURIComponent(listingId)}/unpublish`)).data,

  /** Deprecate a listing. */
  deprecateListing: async (listingId: string): Promise<MarketplaceListing> =>
    (await client.post(`/api/v1/govern/marketplace/listings/${encodeURIComponent(listingId)}/deprecate`)).data,

  // Catalog (Consumer View)
  /** Browse the marketplace catalog. */
  browseCatalog: async (params?: {
    resource_type?: ResourceType;
    category?: string;
    search?: string;
    page?: number;
    page_size?: number;
  }): Promise<CatalogResponse> =>
    (await client.get("/api/v1/govern/marketplace/catalog", { params })).data,

  /** Get catalog item detail. */
  getCatalogItem: async (listingId: string): Promise<CatalogItemDetailResponse> =>
    (await client.get(`/api/v1/govern/marketplace/catalog/${encodeURIComponent(listingId)}`)).data,

  // Subscription Management
  /** Request a subscription to a resource. */
  requestSubscription: async (data: {
    listing_id: string;
    business_unit: string;
    cost_center: string;
    justification?: string;
    requested_access_level?: string;
  }): Promise<{ subscription: Subscription; note?: string }> =>
    (await client.post("/api/v1/govern/marketplace/subscriptions", {
      ...data,
      user_id: "", // Will be overridden by backend
      user_email: "", // Will be overridden by backend
    })).data,

  /** Get current user's subscriptions. */
  getMySubscriptions: async (): Promise<MySubscriptionsResponse> =>
    (await client.get("/api/v1/govern/marketplace/subscriptions/mine")).data,

  /** Get pending subscription approvals. */
  getPendingApprovals: async (): Promise<PendingApprovalsResponse> =>
    (await client.get("/api/v1/govern/marketplace/subscriptions/pending")).data,

  /** Get all subscriptions (admin view). */
  getAdminSubscriptions: async (params?: {
    status?: SubscriptionStatus;
    page?: number;
    page_size?: number;
  }): Promise<AdminSubscriptionsResponse> =>
    (await client.get("/api/v1/govern/marketplace/subscriptions/admin", { params })).data,

  /** Get a subscription by ID. */
  getSubscription: async (subscriptionId: string): Promise<{ subscription: Subscription; listing?: MarketplaceListing }> =>
    (await client.get(`/api/v1/govern/marketplace/subscriptions/${encodeURIComponent(subscriptionId)}`)).data,

  /** Approve a subscription request. */
  approveSubscription: async (subscriptionId: string, data: {
    approved_by: string;
    expires_in_days?: number;
    notes?: string;
  }): Promise<Subscription> =>
    (await client.post(`/api/v1/govern/marketplace/subscriptions/${encodeURIComponent(subscriptionId)}/approve`, data)).data,

  /** Deny a subscription request. */
  denySubscription: async (subscriptionId: string, data: {
    denied_by: string;
    reason: string;
  }): Promise<Subscription> =>
    (await client.post(`/api/v1/govern/marketplace/subscriptions/${encodeURIComponent(subscriptionId)}/deny`, data)).data,

  /** Revoke an active subscription. */
  revokeSubscription: async (subscriptionId: string, reason?: string): Promise<Subscription> =>
    (await client.post(`/api/v1/govern/marketplace/subscriptions/${encodeURIComponent(subscriptionId)}/revoke`, null, {
      params: { reason },
    })).data,

  /** Unsubscribe from a resource (user action). */
  unsubscribe: async (subscriptionId: string): Promise<{ status: string; subscription_id: string }> =>
    (await client.delete(`/api/v1/govern/marketplace/subscriptions/${encodeURIComponent(subscriptionId)}`)).data,

  // Entitlement Check
  /** Check if a user has entitlement to a resource. */
  checkEntitlement: async (data: {
    user_id: string;
    resource_type: ResourceType;
    resource_id: string;
  }): Promise<EntitlementResult> =>
    (await client.post("/api/v1/govern/marketplace/entitlement/check", data)).data,

  // Usage Analytics
  /** Get usage analytics. */
  getUsageAnalytics: async (days?: number): Promise<UsageAnalyticsResponse> =>
    (await client.get("/api/v1/govern/marketplace/analytics/usage", { params: { days } })).data,

  /** Record usage for a subscription (internal/gateway use). */
  recordUsage: async (subscriptionId: string, data: {
    invocations?: number;
    tokens?: number;
    cost?: number;
  }): Promise<{ status: string; subscription_id: string }> =>
    (await client.post(`/api/v1/govern/marketplace/subscriptions/${encodeURIComponent(subscriptionId)}/usage`, null, {
      params: data,
    })).data,
};

// ─── Govern SageMaker — live SageMaker model registry, endpoints, model cards ───
export interface AwsSageMakerModel { model_name: string; model_arn: string; creation_time?: string | null; enable_network_isolation: boolean; }
export interface AwsSageMakerModelsResponse { models: AwsSageMakerModel[]; total: number; live: boolean; source: string; note?: string | null; }

export interface AwsSageMakerEndpoint { endpoint_name: string; endpoint_arn: string; endpoint_status: string; creation_time?: string | null; last_modified_time?: string | null; }
export interface AwsSageMakerEndpointsResponse { endpoints: AwsSageMakerEndpoint[]; total: number; in_service: number; creating: number; updating: number; failed: number; live: boolean; source: string; note?: string | null; }

export interface AwsModelPackageSummary { model_package_name: string; model_package_arn: string; model_package_group_name?: string | null; model_package_version?: number | null; model_approval_status: string; model_package_status: string; creation_time?: string | null; }
export interface AwsModelRegistryResponse { packages: AwsModelPackageSummary[]; total: number; approved: number; pending_approval: number; rejected: number; live: boolean; source: string; note?: string | null; }

export interface AwsClarifyJob { job_name: string; job_arn: string; job_status: string; creation_time?: string | null; processing_end_time?: string | null; exit_message?: string | null; failure_reason?: string | null; }
export interface AwsClarifyJobsResponse { jobs: AwsClarifyJob[]; total: number; completed: number; in_progress: number; failed: number; live: boolean; source: string; note?: string | null; }

export interface AwsModelCard { model_card_name: string; model_card_arn: string; model_card_status: string; model_id?: string | null; creation_time?: string | null; last_modified_time?: string | null; security_config?: string | null; }
export interface AwsModelCardsResponse { cards: AwsModelCard[]; total: number; approved: number; pending_review: number; draft: number; archived: number; live: boolean; source: string; note?: string | null; }

/** One feature's EXACT Shapley value for one explained instance. */
export interface FeatureAttribution {
  feature: string;
  /** Signed phi. Positive pushes the prediction up RELATIVE TO `baseline_value`. */
  shap_value: number;
  value: number;
  /** The reference value it was contrasted with. phi is meaningless without it. */
  baseline_value: number;
}

/**
 * Exact Shapley feature attributions from real `InvokeEndpoint` calls.
 *
 * `GET /govern/sagemaker/feature-attribution` — AWS's own documented replacement for
 * SageMaker Clarify, which refuses to run on this account (`create_processing_job` returns
 * `ValidationException: SageMaker Clarify processing is in maintenance mode and is not
 * available to new customers`). See `services/govern_model_attribution_service.py`.
 *
 * THREE FIELDS ON THIS RESPONSE ARE NOT DECORATION AND MUST REACH THE SCREEN:
 *
 *   `efficiency_gap`  the Shapley efficiency axiom requires `sum(shap) == f(x) -
 *                     f(baseline)` EXACTLY. There is no sampling here, so a non-zero gap
 *                     means the computation is WRONG rather than imprecise. It is what
 *                     makes the result self-verifying instead of merely plausible.
 *   `baseline`        a Shapley value is defined relative to a reference point and every
 *                     attribution changes with it. A MODELLING CHOICE, not a measurement.
 *   `dataset_caveat`  the attributions are real and the model's features are synthetic.
 *                     Those are DIFFERENT CLAIMS and the first is easy to present as the
 *                     second, so the sentence rides on the response and cannot be dropped
 *                     in transit.
 *
 * `live: false` arms (a wrong-arity instance, a refused feature count, a failed endpoint
 * read) return an EMPTY `attributions` list, never zeroes — a flat set of zero
 * attributions reads as "no feature mattered", which is a finding the data does not
 * support. Render unmeasured, never zero.
 */
export interface FeatureAttributionResponse {
  instance: number[];
  attributions: FeatureAttribution[];
  baseline: number[];
  baseline_prediction?: number | null;
  instance_prediction?: number | null;
  efficiency_gap?: number | null;
  /** Real, billed, CloudTrail-logged endpoint invocations. 2^n per explained instance. */
  endpoint_calls: number;
  dataset_caveat: string;
  live: boolean;
  source: string;
  note?: string | null;
  method: string;
}

export const governSageMakerApi = {
  models: async (maxResults = 100): Promise<AwsSageMakerModelsResponse> =>
    (await client.get("/api/v1/govern/sagemaker/models", { params: { max_results: maxResults } })).data,
  endpoints: async (maxResults = 100): Promise<AwsSageMakerEndpointsResponse> =>
    (await client.get("/api/v1/govern/sagemaker/endpoints", { params: { max_results: maxResults } })).data,
  modelRegistry: async (maxResults = 100): Promise<AwsModelRegistryResponse> =>
    (await client.get("/api/v1/govern/sagemaker/model-registry", { params: { max_results: maxResults } })).data,
  clarifyJobs: async (maxResults = 100): Promise<AwsClarifyJobsResponse> =>
    (await client.get("/api/v1/govern/sagemaker/clarify-jobs", { params: { max_results: maxResults } })).data,
  /**
   * EXACT Shapley feature attributions for one instance. GET /sagemaker/feature-attribution
   *
   * NOT FREE, despite being a GET: each call issues 2^n real `InvokeEndpoint` invocations
   * against a live SageMaker endpoint (16 for this four-feature model), every one billed and
   * CloudTrail-logged. Fetch once on mount; never poll it and never put it behind a
   * re-render that can fire twice.
   *
   * A non-numeric `instance` is a 400. A wrong NUMBER of values is a 200 with
   * `live: false` and a `note` — the arity is the endpoint's contract, not a client bug.
   */
  featureAttribution: async (instance = "49,29,19,12"): Promise<FeatureAttributionResponse> =>
    (await client.get("/api/v1/govern/sagemaker/feature-attribution", { params: { instance } })).data,
  modelCards: async (maxResults = 100): Promise<AwsModelCardsResponse> =>
    (await client.get("/api/v1/govern/sagemaker/model-cards", { params: { max_results: maxResults } })).data,
  /** SageMaker Model Monitor data-quality drift (baseline vs captured). GET /sagemaker/model-monitor */
  modelMonitor: async (): Promise<AwsModelMonitorResponse> =>
    (await client.get("/api/v1/govern/sagemaker/model-monitor")).data,
};

// SageMaker Model Monitor — data-quality drift (baseline constraints vs captured data)
export interface SmDriftViolation { feature: string; check_type: string; description: string; }
/**
 * One feature's REAL SageMaker-computed baseline profile, plus drift IF a monitor-run
 * statistics.json exists. In this account it does not, so `current` and `drift_pct` are
 * null: **null means NOT COMPUTED, never "no drift"**. Do not render a null drift as 0
 * or in a passing colour -- nothing was compared.
 */
export interface SmDriftFeatureStat {
  feature: string;
  baseline?: number | null;
  current?: number | null;
  drift_pct?: number | null;
  baseline_std_dev?: number | null;
  baseline_min?: number | null;
  baseline_max?: number | null;
  inferred_type?: string | null;
}
export interface AwsModelMonitorResponse {
  monitor_configured: boolean;
  monitored_endpoint?: string | null;
  baseline_features: number;
  violations: SmDriftViolation[];
  violations_count: number;
  feature_stats: SmDriftFeatureStat[];
  last_run_status?: string | null;
  /** The analyzer JOB's ProcessingEndTime. NOT the age of the artifacts it read. */
  last_run?: string | null;
  /**
   * S3 `LastModified` of the two artifacts, added 2026-11-17. TWO fields, not one, because
   * `baseline-results/statistics.json` is where every `feature_stats` mean comes from and
   * `monitor-results/constraint_violations.json` is where `violations_count` comes from.
   * They are written by different runs and can differ by months, so one collapsed "age"
   * would publish one artifact's vintage as the other's.
   *
   * `null` means the object was NOT READABLE -- never that it is current.
   */
  baseline_written_at?: string | null;
  violations_written_at?: string | null;
  /** Records the baseline means were computed over -- their denominator. */
  baseline_record_count?: number | null;
  /** False when no monitor-run statistics.json exists, i.e. no comparison ran. */
  current_statistics_present?: boolean;
  /**
   * The synthetic-dataset caveat. MUST be rendered beside any feature statistic:
   * SageMaker genuinely computed these numbers over a seeded f1-f4 dataset, so they
   * are real arithmetic and NOT evidence about a production model.
   */
  dataset_caveat?: string | null;
  live: boolean;
  source: string;
  note?: string | null;
}

// Command Center Aggregator API
export interface CommandCenterData {
  security_posture: AwsSecurityPostureResponse | null;
  runtime_metrics: AwsModelMetricsResponse | null;
  config_compliance: AwsConfigCompliance | null;
  risk_posture: AwsRiskPostureResponse | null;
  ai_callers: AwsAiCallersResponse | null;
  eval_jobs: AwsEvaluationJobsResponse | null;
  invocation_safety: AwsInvocationSafetyResponse | null;
  cost_by_model: AwsCostModelBreakdown | null;
  budgets: AwsBudgetsResponse | null;
  anomalies: AwsCostAnomalies | null;
  agent_metrics: AwsAgentRuntimeMetricsResponse | null;
  policy_eval: PolicyEvaluationResult | null;
  live: boolean;
  live_sources: number;
  source: string;
  note?: string;
}

export const governCommandCenterApi = {
  /** Get all Command Center data in a single call. */
  getData: async (): Promise<CommandCenterData> =>
    (await client.get("/api/v1/govern/command-center/data")).data,
};

// ─── Govern X-Ray — distributed tracing for agent observability ───

export interface XRayTraceSummary {
  trace_id: string;
  duration?: number | null;
  response_time?: number | null;
  has_fault: boolean;
  has_error: boolean;
  has_throttle: boolean;
  is_partial: boolean;
  http_status?: number | null;
  http_method?: string | null;
  http_url?: string | null;
  service_ids: string[];
  annotations: Record<string, string>;
  users: string[];
}

export interface XRayTraceSummaryResponse {
  traces: XRayTraceSummary[];
  /** Traces RETURNED, capped at `max_traces` — NOT the number in the window. */
  total: number;
  has_faults: number;
  has_errors: number;
  start_time: string;
  end_time: string;
  /**
   * What X-Ray actually scanned (`TracesProcessedCount`, summed across pages).
   *
   * `null` when X-Ray did not report it, which is distinct from a scanned count of 0. Without this
   * the header divided by `total`, so a truncated window always read "showing 100 of 100".
   */
  traces_processed_count?: number | null;
  /** True when the fetch hit `max_traces`, so the rows are a floor over a larger set. */
  truncated?: boolean;
  /** The cap that produced `truncated`, for an honest "n of cap" label. */
  max_traces?: number | null;
  /** Echoed back so a filtered count is attributable to the filter that produced it. */
  filter_expression?: string | null;
  live: boolean;
  source: string;
  note?: string | null;
}

export interface XRayServiceNode {
  name: string;
  type: string;
  edges: string[];
  response_time_avg_ms?: number | null;
  /**
   * The 4xx bucket (`SummaryStatistics.ErrorStatistics`), already a percentage.
   *
   * Deliberately NOT the sum of errors and faults: this number is already on operators' screens
   * labelled "Error Rate", and folding 5xx into it would silently redefine it.
   */
  error_rate?: number | null;
  /**
   * The 5xx bucket (`SummaryStatistics.FaultStatistics`), already a percentage, read from the same
   * response and previously discarded — which is why a node measuring `OkCount 0` with 364 faults
   * rendered "0.0%" in emerald. A fault outranks an error at an equal rate.
   *
   * `null` when X-Ray omitted the bucket or there is no denominator; never 0 for "unknown".
   */
  fault_rate?: number | null;
  throughput?: number | null;
}

export interface XRayServiceGraphResponse {
  services: XRayServiceNode[];
  start_time: string;
  end_time: string;
  live: boolean;
  source: string;
  note?: string | null;
}

export interface XRayTraceSegment {
  id: string;
  name: string;
  start_time: number;
  end_time?: number | null;
  duration_ms?: number | null;
  error: boolean;
  fault: boolean;
  annotations: Record<string, unknown>;
  metadata: Record<string, unknown>;
  subsegments: XRayTraceSegment[];
}

export interface XRayTraceDetail {
  trace_id: string;
  duration_ms?: number | null;
  segments: XRayTraceSegment[];
  live: boolean;
  source: string;
  note?: string | null;
}

export const governXRayApi = {
  /** Get recent trace summaries for agent invocations. */
  getTraceSummaries: async (hours = 1, filterExpression?: string): Promise<XRayTraceSummaryResponse> =>
    (await client.get("/api/v1/govern/xray/traces", {
      params: { hours, filter_expression: filterExpression },
    })).data,

  /** Get the service graph showing agent dependencies. */
  getServiceGraph: async (hours = 1): Promise<XRayServiceGraphResponse> =>
    (await client.get("/api/v1/govern/xray/service-graph", { params: { hours } })).data,

  /** Get detailed trace information for specific trace IDs. */
  getTraceDetails: async (traceIds: string[]): Promise<XRayTraceDetail[]> =>
    (await client.get("/api/v1/govern/xray/traces/detail", {
      params: { trace_ids: traceIds.join(",") },
    })).data,
};

// ─── Govern Audit Manager — AWS Audit Manager assessments and evidence ───

export interface AuditManagerAssessmentSummary {
  id: string;
  name: string;
  status: string;
  framework_id?: string | null;
  framework_name?: string | null;
  compliance_type?: string | null;
  created_at?: string | null;
  last_updated?: string | null;
  roles: string[];
}

export interface AuditManagerAssessmentDetail {
  id: string;
  name: string;
  description?: string | null;
  status: string;
  framework_id?: string | null;
  framework_name?: string | null;
  compliance_type?: string | null;
  scope?: Record<string, unknown> | null;
  roles: string[];
  created_at?: string | null;
  last_updated?: string | null;
  assessment_reports_destination?: Record<string, unknown> | null;
}

export interface AuditManagerControlSet {
  id: string;
  name: string;
  status: string;
  roles: string[];
  total_evidence_count: number;
  controls_metadata_count: number;
}

export interface AuditManagerEvidenceFolder {
  id: string;
  name: string;
  date?: string | null;
  assessment_id: string;
  control_set_id: string;
  control_id?: string | null;
  control_name?: string | null;
  total_evidence: number;
  assessment_report_selection_count: number;
  author?: string | null;
}

export interface AuditManagerEvidenceItem {
  id: string;
  data_source: string;
  evidence_aws_account_id?: string | null;
  time?: string | null;
  event_source?: string | null;
  event_name?: string | null;
  evidence_by_type?: string | null;
  compliance_check?: string | null;
  iam_id?: string | null;
  attributes?: Record<string, unknown> | null;
}

export interface AuditManagerAssessmentsResponse {
  assessments: AuditManagerAssessmentSummary[];
  count: number;
  live: boolean;
  source: string;
  note?: string | null;
}

export interface AuditManagerControlSetsResponse {
  control_sets: AuditManagerControlSet[];
  assessment_id: string;
  count: number;
  live: boolean;
  source: string;
  note?: string | null;
}

export interface AuditManagerEvidenceFoldersResponse {
  evidence_folders: AuditManagerEvidenceFolder[];
  assessment_id: string;
  count: number;
  live: boolean;
  source: string;
  note?: string | null;
}

export interface AuditManagerEvidenceResponse {
  evidence: AuditManagerEvidenceItem[];
  folder_id: string;
  count: number;
  live: boolean;
  source: string;
  note?: string | null;
}

export const governAuditManagerApi = {
  /** List all AWS Audit Manager assessments. */
  assessments: async (): Promise<AuditManagerAssessmentsResponse> =>
    (await client.get("/api/v1/govern/audit-manager/assessments")).data,

  /** Get details for a specific assessment. */
  assessment: async (assessmentId: string): Promise<AuditManagerAssessmentDetail> =>
    (await client.get(`/api/v1/govern/audit-manager/assessments/${assessmentId}`)).data,

  /** Get control sets for an assessment. */
  controlSets: async (assessmentId: string): Promise<AuditManagerControlSetsResponse> =>
    (await client.get(`/api/v1/govern/audit-manager/assessments/${assessmentId}/control-sets`)).data,

  /** Get evidence folders for an assessment. */
  evidenceFolders: async (assessmentId: string): Promise<AuditManagerEvidenceFoldersResponse> =>
    (await client.get(`/api/v1/govern/audit-manager/assessments/${assessmentId}/evidence-folders`)).data,

  /** Get evidence items from a specific folder. */
  evidence: async (
    assessmentId: string,
    controlSetId: string,
    folderId: string,
    limit = 100
  ): Promise<AuditManagerEvidenceResponse> =>
    (await client.get(
      `/api/v1/govern/audit-manager/assessments/${assessmentId}/control-sets/${controlSetId}/evidence-folders/${folderId}/evidence`,
      { params: { limit } }
    )).data,
};

// ─────────────────── Bedrock Assets (Flows & Prompts) ───────────────────
//
// PROVENANCE NOTE: every response below carries `live` and `note` but NO
// `source` field — unlike most Govern payloads, which carry the full
// live/source/note triple (verified against govern_bedrock_assets_service.py and
// against the live endpoint). A `LiveDataBadge` over this data must therefore
// name the AWS API the service calls, not read `source` off the payload.
//
// `live: false` here means the Bedrock call itself failed (ClientError /
// BotoCoreError) while the HTTP response still succeeded — the reason is in
// `note`. That is NOT the same as an empty estate: `live: true` with zero rows is
// a real measured answer ("this account has no managed Flows or Prompts").

export interface BedrockFlowSummary {
  id: string;
  name: string;
  arn: string;
  status: string;
  description?: string | null;
  version?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
}

export interface BedrockFlowDetail extends BedrockFlowSummary {
  execution_role_arn?: string | null;
  definition?: Record<string, unknown> | null;
}

export interface BedrockPromptSummary {
  id: string;
  name: string;
  arn: string;
  version?: string | null;
  description?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
}

export interface BedrockPromptDetail extends BedrockPromptSummary {
  default_variant?: string | null;
  variants?: Record<string, unknown>[] | null;
}

export interface BedrockFlowsResponse {
  flows: BedrockFlowSummary[];
  live: boolean;
  note?: string | null;
}

export interface BedrockFlowDetailResponse {
  flow: BedrockFlowDetail | null;
  live: boolean;
  note?: string | null;
}

export interface BedrockPromptsResponse {
  prompts: BedrockPromptSummary[];
  live: boolean;
  note?: string | null;
}

export interface BedrockPromptDetailResponse {
  prompt: BedrockPromptDetail | null;
  live: boolean;
  note?: string | null;
}

export interface BedrockAssetsOverviewResponse {
  flows_count: number;
  prompts_count: number;
  flows: BedrockFlowSummary[];
  prompts: BedrockPromptSummary[];
  live: boolean;
  note?: string | null;
}

export const governBedrockAssetsApi = {
  /** Get combined overview of all Bedrock Flows and Prompts. */
  overview: async (): Promise<BedrockAssetsOverviewResponse> =>
    (await client.get("/api/v1/govern/bedrock-assets/overview")).data,

  /** List all Bedrock Flows. */
  flows: async (): Promise<BedrockFlowsResponse> =>
    (await client.get("/api/v1/govern/bedrock-assets/flows")).data,

  /** Get details for a specific Bedrock Flow. */
  flow: async (flowId: string): Promise<BedrockFlowDetailResponse> =>
    (await client.get(`/api/v1/govern/bedrock-assets/flows/${flowId}`)).data,

  /** List all Bedrock Prompts. */
  prompts: async (): Promise<BedrockPromptsResponse> =>
    (await client.get("/api/v1/govern/bedrock-assets/prompts")).data,

  /** Get details for a specific Bedrock Prompt. */
  prompt: async (promptId: string): Promise<BedrockPromptDetailResponse> =>
    (await client.get(`/api/v1/govern/bedrock-assets/prompts/${promptId}`)).data,
};

// Transformation Value Model — Reference Catalog API -------------------------

export type CatalogEntityType =
  | 'industries'
  | 'industry-segments'
  | 'business-domains'
  | 'value-levers'
  | 'kpis'
  | 'solutions'
  | 'use-cases'
  | 'data-assets'
  | 'technology-components';

export interface CatalogEntity {
  id: string;
  source_ref?: string | null;
  name: string;
  description?: string | null;
  status?: string | null;
  tags?: string[] | null;
  version_no: number;
  created_at?: string | null;
  updated_at?: string | null;
  created_by?: string | null;
  updated_by?: string | null;
  relationships?: Record<string, { id: string; name: string; type: string }[]>;
  [key: string]: unknown;
}

export interface CatalogVersionRecord {
  entity_type: string;
  entity_id: string;
  version_no: number;
  operation: 'create' | 'update';
  actor: string;
  changed_at: string;
  snapshot: Record<string, unknown>;
  changed_fields: Record<string, { from: unknown; to: unknown }>;
}

export interface CatalogVersionDiff {
  entity_type: string;
  entity_id: string;
  from_version: number;
  to_version: number;
  changed_fields: Record<string, { from: unknown; to: unknown }>;
}

export interface CatalogRelationshipMeta {
  key: string;
  target_type: CatalogEntityType;
  kind: 'fk_out' | 'fk_in' | 'junction';
}

export interface CatalogFieldMeta {
  name: string;
  type: string;          // string | number | integer | boolean | array | object
  required: boolean;
}

export interface CatalogEntityMeta {
  label: string;
  id_prefix: string;
  search_fields: string[];
  filter_fields: string[];
  required_fields: string[];
  fields: CatalogFieldMeta[];
  relationships: CatalogRelationshipMeta[];
  // Seed-derived vocabulary for free-text fields (complexity, risk_tier, ...).
  suggested_values: Record<string, string[]>;
}

export interface CatalogRegistry {
  dependency_order: CatalogEntityType[];
  types: Record<CatalogEntityType, CatalogEntityMeta>;
}

// Catalog lifecycle mode: examples (shipped seed loaded), scratch (deliberately
// emptied), custom (user-tailored via selective import and/or edits).
export type CatalogMode = 'examples' | 'scratch' | 'custom';

export interface CatalogProvenanceCount {
  total: number;
  examples: number;
  user: number;
}

export interface CatalogSeedStatus {
  mode: CatalogMode;
  seed_applied: boolean;
  totals: CatalogProvenanceCount;
  by_type: Record<string, CatalogProvenanceCount>;
}

export interface CatalogLibraryItem {
  source_ref: string | null;
  name: string | null;
  description?: string | null;
  imported: boolean;
  attrs: Record<string, unknown>;
}

export type CatalogLibrary = Record<string, CatalogLibraryItem[]>;

export interface CatalogImportReport {
  entities: Record<string, number>;
  relationships: Record<string, number>;
  skipped: Record<string, number>;
  total_entities: number;
  total_relationships: number;
  unresolved_relationships: number;
  dry_run: boolean;
  mode?: string | null;
}

export interface CatalogDocument {
  entities: Record<string, Record<string, unknown>[]>;
  relationships: Record<string, Record<string, unknown>[]>;
}

export type CatalogLifecycleMode =
  | 'reset-to-examples'
  | 'start-from-scratch'
  | 'clear-examples'
  | 'clear-user';

export interface CatalogLifecycleResult {
  cleared: Record<string, number>;
  imported: CatalogImportReport | null;
  mode: CatalogMode;
  seed_applied: boolean;
}

export interface CatalogDeleteResult {
  deleted: string[];
  counts: Record<string, number>;
}

export interface CatalogListParams {
  q?: string;
  limit?: number;
  offset?: number;
  related_key?: string;
  related_id?: string;
  [filterField: string]: string | number | undefined;
}

// Relationship graph (scoped node/edge projection) --------------------------

export interface CatalogGraphNode {
  id: string;
  entity_type: CatalogEntityType;
  name: string;
  status?: string | null;
  version_no: number;
  attrs: Record<string, unknown>;
}

export interface CatalogGraphEdge {
  id: string;
  source: string;
  target: string;
  rel_kind: 'fk' | 'junction';
  rel_key: string;
}

export interface CatalogGraphScope {
  type: 'segment' | 'domain';
  id: string;
  name: string;
}

export interface CatalogGraph {
  scope: CatalogGraphScope;
  nodes: CatalogGraphNode[];
  edges: CatalogGraphEdge[];
  included: string[];
  node_count: number;
  edge_count: number;
  truncated: boolean;
}

export interface CatalogGraphParams {
  scope_type: 'segment' | 'domain';
  scope_id: string;
  // Comma-separated optional types: kpis, data-assets, technology-components
  include?: string;
  // Comma-separated node ids whose 1-hop neighbors should be pulled in
  expand?: string;
}

export const catalogApi = {
  registry: async (): Promise<CatalogRegistry> => {
    const response = await client.get<CatalogRegistry>('/api/v1/catalog/registry');
    return response.data;
  },
  seedStatus: async (): Promise<CatalogSeedStatus> => {
    const response = await client.get<CatalogSeedStatus>('/api/v1/catalog/seed/status');
    return response.data;
  },
  list: async (type: CatalogEntityType, params: CatalogListParams = {}): Promise<CatalogEntity[]> => {
    const response = await client.get<CatalogEntity[]>(`/api/v1/catalog/${type}`, { params });
    return response.data;
  },
  get: async (type: CatalogEntityType, id: string, withRelationships = false): Promise<CatalogEntity> => {
    const response = await client.get<CatalogEntity>(`/api/v1/catalog/${type}/${id}`, {
      params: withRelationships ? { with_relationships: true } : {},
    });
    return response.data;
  },
  create: async (type: CatalogEntityType, data: Record<string, unknown>): Promise<CatalogEntity> => {
    const response = await client.post<CatalogEntity>(`/api/v1/catalog/${type}`, data);
    return response.data;
  },
  update: async (type: CatalogEntityType, id: string, data: Record<string, unknown>): Promise<CatalogEntity> => {
    const response = await client.put<CatalogEntity>(`/api/v1/catalog/${type}/${id}`, data);
    return response.data;
  },
  versions: async (type: CatalogEntityType, id: string): Promise<CatalogVersionRecord[]> => {
    const response = await client.get<CatalogVersionRecord[]>(`/api/v1/catalog/${type}/${id}/versions`);
    return response.data;
  },
  version: async (type: CatalogEntityType, id: string, versionNo: number): Promise<CatalogVersionRecord> => {
    const response = await client.get<CatalogVersionRecord>(`/api/v1/catalog/${type}/${id}/versions/${versionNo}`);
    return response.data;
  },
  diff: async (type: CatalogEntityType, id: string, from: number, to: number): Promise<CatalogVersionDiff> => {
    const response = await client.get<CatalogVersionDiff>(
      `/api/v1/catalog/${type}/${id}/versions/diff`, { params: { from, to } }
    );
    return response.data;
  },
  searchVersions: async (params: {
    type?: string; actor?: string; from?: string; to?: string; field?: string;
  }): Promise<CatalogVersionRecord[]> => {
    const response = await client.get<CatalogVersionRecord[]>('/api/v1/catalog/versions/search', { params });
    return response.data;
  },
  graph: async (params: CatalogGraphParams): Promise<CatalogGraph> => {
    const response = await client.get<CatalogGraph>('/api/v1/catalog/graph', { params });
    return response.data;
  },
  remove: async (type: CatalogEntityType, id: string, cascade = false): Promise<CatalogDeleteResult> => {
    const response = await client.delete<CatalogDeleteResult>(
      `/api/v1/catalog/${type}/${id}`, { params: cascade ? { cascade: true } : {} },
    );
    return response.data;
  },
  seedLibrary: async (): Promise<CatalogLibrary> => {
    const response = await client.get<CatalogLibrary>('/api/v1/catalog/seed/library');
    return response.data;
  },
  // Import shipped examples. Omit source_refs for the full seed; supply a subset
  // (with include_dependencies) for selective reuse.
  importSeed: async (body: {
    source_refs?: string[]; include_dependencies?: boolean; dry_run?: boolean;
  } = {}): Promise<CatalogImportReport> => {
    const response = await client.post<CatalogImportReport>('/api/v1/catalog/seed/import', body);
    return response.data;
  },
  // Import an arbitrary catalog document (entities + relationships by local refs).
  importDocument: async (
    doc: CatalogDocument & { as_examples?: boolean; dry_run?: boolean },
  ): Promise<CatalogImportReport> => {
    const response = await client.post<CatalogImportReport>('/api/v1/catalog/import', doc);
    return response.data;
  },
  exportCatalog: async (scope: 'all' | 'user' | 'examples' = 'all'): Promise<CatalogDocument> => {
    const response = await client.get<CatalogDocument>('/api/v1/catalog/export', { params: { scope } });
    return response.data;
  },
  lifecycle: async (mode: CatalogLifecycleMode): Promise<CatalogLifecycleResult> => {
    const response = await client.post<CatalogLifecycleResult>('/api/v1/catalog/lifecycle', { mode });
    return response.data;
  },
};

// ───────────────── Govern AGENTSEC05 audit-trail API (Phase 1) ─────────────────
// Two auditor-facing reads for the AWS Well-Architected Agentic AI Lens capability
// AGENTSEC05 "Agent observability and non-repudiation". Both responses carry the
// honest-degrade triple (live / source / note): nothing here is derived client-side,
// and `evidence_source` names the exact AWS API call that produced each observation so
// an auditor can re-run it independently.

/**
 * met              = observed and satisfied.
 * partial          = observed and partly satisfied.
 * not_met          = we looked and the control is absent.
 * cannot_determine = we were NOT ABLE to look (no permission, API unreachable).
 *
 * `not_met` and `cannot_determine` are different findings and must never be merged
 * or rendered identically. "Absent" is a gap; "could not look" is an unknown.
 */
export type GovernAuditControlStatus = 'met' | 'partial' | 'not_met' | 'cannot_determine';

export type GovernAuditControlSeverity = 'high' | 'medium' | 'low';

export interface GovernAuditControl {
  id: string;
  name: string;
  /** Which AGENTSEC05 implementation step this control belongs to. */
  agentsec05_step: string;
  status: GovernAuditControlStatus;
  severity: GovernAuditControlSeverity;
  /** The concrete observed value. Never a label, never a score. */
  evidence: string;
  /** The exact AWS API call that produced `evidence`, so it can be re-run. */
  evidence_source: string;
  remediation: string | null;
}

export interface GovernAuditPostureSummary {
  met: number;
  partial: number;
  not_met: number;
  cannot_determine: number;
}

export interface GovernAuditPostureResponse {
  controls: GovernAuditControl[];
  summary: GovernAuditPostureSummary;
  live: boolean;
  source: string;
  note: string | null;
}

/** One of the AGENTSEC05 capability-intent clauses. `status` is an open vocabulary. */
export interface GovernAgentSec05Clause {
  clause: string;
  status: string;
  evidence: string;
}

/** One BP01 or BP02 implementation step. `status` is an open vocabulary. */
export interface GovernAgentSec05Step {
  step: string;
  title: string;
  status: string;
  evidence: string;
  source: string;
}

/**
 * `none` and `unknown` are deliberately distinct. `none` is a measurement: the hop exists
 * and is not traced, which is a finding. `unknown` means AVA holds no evidence either way
 * and no AWS configuration call can settle it, which is NOT a finding. Collapsing the two
 * would manufacture findings on an audit record.
 */
export type GovernAgentSec05HopCoverage = 'full' | 'partial' | 'none' | 'unknown';

/** One of the audit hops in the request path (ingress, gateway, guardrail, ...). */
export interface GovernAgentSec05Hop {
  hop: string;
  coverage: GovernAgentSec05HopCoverage;
  source: string;
}

export interface GovernAgentSec05ConformanceResponse {
  /** 1-5, or null when the maturity level was not determined. Never render null as 0. */
  maturity_level: number | null;
  maturity_note: string;
  capability_intent: GovernAgentSec05Clause[];
  bp01_steps: GovernAgentSec05Step[];
  bp02_steps: GovernAgentSec05Step[];
  hop_coverage: GovernAgentSec05Hop[];
  live: boolean;
  source: string;
  note: string | null;
}

export const governAuditPostureApi = {
  /** Control-by-control non-repudiation posture, each row carrying its AWS API source. */
  posture: async (): Promise<GovernAuditPostureResponse> => {
    const response = await client.get<GovernAuditPostureResponse>('/api/v1/govern/audit/posture');
    return response.data;
  },

  /** AGENTSEC05 conformance record: maturity, capability intent, BP01/BP02, hop coverage. */
  conformance: async (): Promise<GovernAgentSec05ConformanceResponse> => {
    const response = await client.get<GovernAgentSec05ConformanceResponse>('/api/v1/govern/audit/conformance');
    return response.data;
  },
};

// ═══════════════════════════════════════════════════════════════════════════════════════
// SHAPED PAYLOADS FOR ENDPOINTS THAT PREVIOUSLY HAD NO TYPE HERE
// ═══════════════════════════════════════════════════════════════════════════════════════
//
// Every interface below was transcribed from the BACKEND Pydantic model named in its
// doc comment, not from what a frontend surface wanted. Three rules were applied without
// exception, because they are the ones a hand-written type silently breaks:
//
//  1. A backend field that is `Optional[int]` / `Optional[float]` because the value may be
//     UNMEASURED is `number | null` here, never `number`. Each carries a short comment
//     saying the null is the point — the same convention as the six nullable totals on
//     `DeveloperAiUsageResponse`. Consumers MUST test `!== null` rather than truthiness,
//     because a measured `0` is falsy and has to survive as `0`.
//  2. The honest-degrade triple `live` / `source` / `note` is carried through verbatim,
//     including the two models where the backend declares `source: str = ""` and
//     `note: str = ""` rather than `Optional[str]` — those are typed `string`, not
//     `string | null`, because an empty string and a null are different payloads and
//     widening the type would invite a `?? 'unknown'` that never fires.
//  3. Truncation metadata (`truncated` / `scanned` / `*_is_floor` / `complete` /
//     `*_walk_complete`) is included wherever the backend sends it, with a comment saying
//     which counts it turns into floors. A count rendered as a total when its truncation
//     bit is set is the same defect class as rendering an unmeasured value as zero.
//
// Several models additionally use `measured: boolean` as a per-limb gate: when it is
// false, every number on that limb is `null`. Read the gate, not the numbers.

// ─── Model continuity — GET /api/v1/govern/models/continuity ───
// Backend: `ModelContinuityResponse`, `models/govern_models.py:402`.

/** Backend: `ProfileFanout`, `models/govern_models.py`. */
export interface AwsProfileFanout {
  id: string;
  /** SYSTEM_DEFINED | APPLICATION. */
  type: string;
  /**
   * `null` when the fan-out is NOT MEASURABLE from any Bedrock API (`global.*` profiles) —
   * read it together with `fanout_measurable`, never alone.
   */
  region_count: number | null;
  regions: string[];
  fanout_measurable: boolean;
}

/** Backend: `ServingContinuity`. `measured: false` ⇒ every count below is `null`. */
export interface AwsServingContinuity {
  measured: boolean;
  /** `null` when unmeasured. THE NULL IS THE POINT: not a profile-less account. */
  profiles_total: number | null;
  multi_region_profiles: number | null;
  single_region_profiles: number | null
  /** Profiles whose fan-out no API expresses. EXCLUDED from both counts above. */
  unmeasurable_profiles: number | null;
  max_region_fanout: number | null;
  profiles: AwsProfileFanout[];
  note?: string | null;
}

/** Backend: `RouterFallback`. */
export interface AwsRouterFallback {
  name: string;
  fallback_model?: string | null;
  routed_model_count: number;
  vendors: string[];
  /** `null` when no fallback is declared, so there is nothing to classify. Not `false`. */
  cross_vendor: boolean | null;
}

/** Backend: `FailoverContinuity`. `measured: false` ⇒ every count below is `null`. */
export interface AwsFailoverContinuity {
  measured: boolean;
  /** `null` when unmeasured, never `0`. */
  routers_total: number | null;
  routers_with_fallback: number | null;
  cross_vendor_fallback_routers: number | null;
  same_vendor_fallback_routers: number | null;
  routers: AwsRouterFallback[];
  note?: string | null;
}

/** Backend: `ModelLifecycleRisk`. */
export interface AwsModelLifecycleRisk {
  model_id: string;
  provider: string;
  /** ACTIVE | LEGACY. `null` = AWS reported no status; NEVER defaulted to active. */
  status: string | null;
  legacy_at?: string | null;
  end_of_life_at?: string | null;
  /** `null` when AWS published no date — not "zero days left" and not "safe". */
  days_to_end_of_life: number | null;
}

/** Backend: `SubstitutabilityContinuity`. `measured: false` ⇒ counts are `null`. */
export interface AwsSubstitutabilityContinuity {
  measured: boolean;
  /** `null` when unmeasured. */
  models_total: number | null;
  active: number | null;
  legacy: number | null;
  /** Models AWS returned with no `modelLifecycle.status`. NOT counted as active. */
  lifecycle_unreported: number | null;
  with_end_of_life_date: number | null;
  soonest_end_of_life_at?: string | null;
  at_risk: AwsModelLifecycleRisk[];
  note?: string | null;
}

/**
 * Backend: `ExitContinuity`. `measured` is hard-wired `false` server-side and `note` is a
 * non-nullable `str` with a literal default, so this limb always explains itself.
 */
export interface AwsExitContinuity {
  measured: boolean;
  note: string;
}

export interface AwsModelContinuityResponse {
  /** 4 today. `limbs_measured` of this is the honest denominator for the whole payload. */
  limbs_total: number;
  limbs_measured: number;
  serving: AwsServingContinuity;
  failover: AwsFailoverContinuity;
  substitutability: AwsSubstitutabilityContinuity;
  exit_strategy: AwsExitContinuity;
  /** What this payload DOES evidence, and what it explicitly does not. Render both. */
  establishes: string[];
  does_not_establish: string[];
  live: boolean;
  /** Backend default is `""`, not null. */
  source: string;
  note?: string | null;
  regions?: AwsRegionProvenance | null;
}

// ─── Inventory gate — GET /govern/inventory-gate/status, POST /govern/inventory-gate/enforce ───
// Backend: `InventoryGateStatus` (`models/govern_inventory_gate.py:260`) and
// `InventoryGateEnforceResponse` (`:438`).

/** `in-inventory` | `measured-absence` | `unreadable` — the last is UNKNOWN, not absent. */
export type AwsInventoryMembership = 'in-inventory' | 'measured-absence' | 'unreadable';

export type AwsEnforcementVerdict =
  | 'enforceable'
  | 'excluded-in-inventory'
  | 'excluded-tag-unreadable'
  | 'blocked-shared-role'
  | 'blocked-role-unresolved'
  | 'blocked-exclusivity-unproven';

export interface AwsRoleOccupant {
  agent_id: string;
  name: string;
  membership: AwsInventoryMembership;
  use_case_id?: string | null;
}

export interface AwsExecutionRoleGroup {
  role_name?: string | null;
  role_arn_masked?: string | null;
  occupants: AwsRoleOccupant[];
  absent_count: number;
  collateral_count: number;
  exclusive: boolean;
}

export interface AwsInventoryGateAgent {
  agent_id: string;
  name: string;
  /** bedrock-agent | agentcore-runtime. */
  platform: string;
  status?: string | null;
  membership: AwsInventoryMembership;
  /**
   * Populated ONLY for `in-inventory`. Null for the other two states — so a null here
   * means two different facts and must be read with `membership`, never alone.
   */
  use_case_id?: string | null;
  scope_source: string;
  scope_note?: string | null;
  /**
   * `null` when unresolved OR when resolution was not attempted;
   * `execution_role_source` is what distinguishes them.
   */
  execution_role_name?: string | null;
  execution_role_masked?: string | null;
  /** resolved | not-resolved | error:&lt;AwsCode&gt;. */
  execution_role_source: string;
  verdict: AwsEnforcementVerdict;
  verdict_detail: string;
  shares_role_with: AwsRoleOccupant[];
}

export interface AwsInventoryGateStatus {
  /** `null` when the inventory could not be read. THE NULL IS THE POINT. */
  total: number | null;
  /**
   * `null` (never `0`) when no tag read happened: a failed read must not be
   * indistinguishable from a measured zero.
   */
  in_inventory: number | null;
  /** THE FINDING — agents measurably absent from the inventory. `null` when unmeasured. */
  measured_absence: number | null;
  /** Tags not read, so attribution is UNKNOWN. `null` when unmeasured. */
  unreadable: number | null;
  /** `in_inventory + measured_absence` — the honest denominator. `null` when unmeasured. */
  scope_measured: number | null;
  /** COMPLETENESS: whether the three membership buckets partition the fleet. */
  partitions: boolean;
  /** COMPLETENESS: false means the tag dimension itself was not fully walked. */
  tag_dimension_complete: boolean;
  enforceable_count: number;
  blocked_by_shared_role: number;
  collateral_if_role_shared: number;
  /** `null` when the role walk was NOT ATTEMPTED — distinct from a walk that found none. */
  roles_measured: number | null;
  roles_total: number | null;
  role_failures: number;
  role_groups: AwsExecutionRoleGroup[];
  agents: AwsInventoryGateAgent[];
  live: boolean;
  /** Backend default is the literal `"unavailable"`, not null. */
  source: string;
  note?: string | null;
  region?: string | null;
}

/** access_revocation | session_termination | inbound_block. */
export type AwsKillSwitchLimb = 'access_revocation' | 'session_termination' | 'inbound_block';
export type AwsLimbOutcome = 'planned' | 'applied' | 'skipped' | 'failed' | 'unavailable';

/** Backend: `LimbResult`, `models/govern_agent_killswitch.py:83`. */
export interface AwsLimbResult {
  limb: AwsKillSwitchLimb;
  outcome: AwsLimbOutcome;
  detail: string;
  aws_api?: string | null;
  target?: string | null;
  error_code?: string | null;
}

export interface AwsInventoryGateEnforcementAction {
  agent_id: string;
  name: string;
  membership: AwsInventoryMembership;
  verdict: AwsEnforcementVerdict;
  role_name?: string | null;
  detail: string;
  limbs: AwsLimbResult[];
}

/**
 * NOTE: this response carries NO `live` / `source` — only `note`. It describes a write, not
 * a read, so there is no liveness claim to make and a surface must not borrow one from the
 * status payload to badge it.
 */
export interface AwsInventoryGateEnforceResponse {
  dry_run: boolean;
  refused: boolean;
  /** Null when not refused. */
  refusal_reason?: string | null;
  enforceable: AwsInventoryGateEnforcementAction[];
  excluded: AwsInventoryGateEnforcementAction[];
  roles_would_deny: string[];
  /** The status snapshot the counts were taken from. Null when it could not be built. */
  counts_source?: AwsInventoryGateStatus | null;
  reason: string;
  requested_by?: string | null;
  at: string;
  note?: string | null;
}

// ─── AR coverage (Automated Reasoning) — GET /govern/guardrails/automated-reasoning ───
// Backend: `AutomatedReasoningCoverageResponse`, `models/govern_automated_reasoning.py:116`.

export interface AwsAutomatedReasoningPolicySummary {
  policy_id: string;
  name: string;
  version: string;
  description?: string | null;
  /** Masked server-side. */
  policy_arn?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  /**
   * `null` when the attachment walk did not run or could not complete — NOT `0`, which
   * would assert the policy is unused.
   */
  attached_guardrail_count: number | null;
}

export interface AwsGuardrailAutomatedReasoningAttachment {
  guardrail_id: string;
  name: string;
  version: string;
  status: string;
  /** `null` means UNMEASURED and must NEVER render as `false`. */
  attached: boolean | null;
  /** `null` when unmeasured. */
  policy_count: number | null;
  policy_arns: string[];
  /**
   * Optional in the AWS API, so `null` here can mean EITHER "unmeasured" OR "attached with
   * the service default". Read it with `attached`, never alone.
   */
  confidence_threshold: number | null;
  /** `null` when it WAS measured. */
  unmeasured_reason?: string | null;
}

export interface AwsAutomatedReasoningCoverageResponse {
  region: string;
  policies: AwsAutomatedReasoningPolicySummary[];
  /** `null` when the list call failed. `0` is a MEASURED zero and a legitimate result. */
  policies_total: number | null;
  /** TRUNCATION: makes `policies_total` a floor. */
  policies_total_is_floor: boolean;
  policy_inventory_live: boolean;
  policy_inventory_note?: string | null;
  attachments: AwsGuardrailAutomatedReasoningAttachment[];
  /** `null` when ListGuardrails failed. */
  guardrails_total: number | null;
  /** TRUNCATION: makes `guardrails_total` a floor. */
  guardrails_total_is_floor: boolean;
  /** Guardrails whose GetGuardrail answered — the attachment DENOMINATOR. `null`=unmeasured. */
  guardrails_measured: number | null;
  guardrails_protected: number | null;
  /** A MEASURED FINDING, not an unknown. `null` only when nothing was measured. */
  guardrails_unprotected: number | null;
  /** Refused, errored, or skipped for the cap. EXCLUDED from numerator AND denominator. */
  guardrails_unmeasured: number | null;
  attachment_live: boolean;
  /**
   * `protected / measured * 100`. `null` when nothing was measured — a `0.0` there would
   * assert full non-coverage over an empty denominator.
   */
  coverage_pct: number | null;
  verdict: string;
  /** pass | fail | partial. */
  outcome: string;
  confidence: number;
  evidence: string;
  /** A FLOOR: at least one of the two sources answered. NOT a completeness claim. */
  live: boolean;
  sources_measured: number;
  sources_total: number;
  source: string;
  note?: string | null;
}

// ─── PII posture — GET /api/v1/govern/pii/posture ───
// Backend: `PiiControlPostureResponse`, `models/govern_pii_posture.py:209`.

/** Every field here is a required non-null int: this census is only built when measurable. */
export interface AwsGuardrailPiiCensus {
  total: number;
  measured: number;
  unmeasured: number;
  with_pii_policy: number;
  without_pii_policy: number;
  action_block_only: number;
  action_anonymize_only: number;
  action_mixed: number;
  action_none_only: number;
  inert_count: number;
  entity_types_configured: number;
  entity_types_available: number;
}

export interface AwsGuardrailPiiRow {
  guardrail_id: string;
  name: string;
  version: string;
  /** `false` ⇒ EVERY field below is `null`. Read this gate, not the nulls. */
  measured: boolean;
  /** AWS error code, or `'cap'` / `'deadline'` when the fan-out bound stopped the read. */
  read_error_code?: string | null;
  has_sensitive_information_policy: boolean | null;
  pii_entity_count: number | null;
  /** NULLABLE ARRAY, not merely empty: `null` means unread, `[]` means none configured. */
  pii_entity_types: string[] | null;
  regex_count: number | null;
  /** Open-ended Bedrock enum keys (BLOCK / ANONYMIZE / NONE). `null` when unmeasured. */
  action_counts: Record<string, number> | null;
  disabled_both_directions: number | null;
  inert: boolean | null;
}

export interface AwsContentCaptureState {
  /** `false` ⇒ every field below is `null`. */
  measured: boolean;
  read_error_code?: string | null;
  logging_configured: boolean | null;
  text_delivery_enabled: boolean | null;
  /** NULLABLE ARRAY: `null` = unread, `[]` = measured and empty. */
  destinations: string[] | null;
  log_group_present: boolean | null;
}

export interface AwsLoggedContentRedactionState {
  /** `false` ⇒ every field below is `null`. */
  measured: boolean;
  read_error_code?: string | null;
  log_group_checked: boolean | null;
  policy_present: boolean | null;
  deidentify: boolean | null;
  audit_only: boolean | null;
  /** Distinct managed data identifiers across statements. NO DENOMINATOR EXISTS for this. */
  managed_identifier_count: number | null;
  statement_count: number | null;
  /** Non-nullable list. */
  destinations_without_policy_mechanism: string[];
}

export interface AwsPiiControlPostureResponse {
  /** `null` when ZERO guardrail configs could be read — NOT a census of zeros. */
  guardrail_census?: AwsGuardrailPiiCensus | null;
  guardrails: AwsGuardrailPiiRow[];
  content_capture: AwsContentCaptureState;
  logged_content_redaction: AwsLoggedContentRedactionState;
  region: string;
  /** A FLOOR: at least one of the three surfaces answered. NOT completeness. */
  live: boolean;
  surfaces_measured: number;
  surfaces_total: number;
  source: string;
  note?: string | null;
}

// ─── RAI posture — GET /api/v1/govern/guardrails/rai-posture ───
// Backend: `RaiPostureResponse`, `models/govern_rai_posture.py:193`.

export interface AwsRaiSignalOut {
  id: string;
  label: string;
  api: string;
  grading: boolean;
  measured: boolean;
  /** `null` when unmeasured. NEVER `0` for an unanswered read. */
  numerator: number | null;
  /**
   * `null` when unmeasured. A `0` means the POPULATION is empty, which makes the signal
   * UNMEASURED rather than 0% — `0/0` is undefined, not zero.
   */
  denominator: number | null;
  /** `null` when unmeasured. */
  share_pct: number | null;
  /**
   * Resources excluded from BOTH numerator and denominator. `0` is a MEASURED claim —
   * nothing was excluded. `null` means the exclusion count is ITSELF unknown, because
   * the walk failed before it learned how many resources existed. Publishing 0 there
   * would assert "nothing was excluded" at the moment nothing was read, so test
   * `!= null`, never truthiness.
   */
  unmeasured_count: number | null;
  detail: string;
  /** `null` when measured. */
  unmeasured_reason?: string | null;
}

export interface AwsRaiDimensionOut {
  id: string;
  name: string;
  measured: boolean;
  /** `null` when unmeasured. */
  coverage_pct: number | null;
  /** strong (>=80) | partial (>=50) | gap (<50). `null` when unmeasured — not 'gap'. */
  grade: string | null;
  signals: AwsRaiSignalOut[];
  grading_measured: number;
  grading_total: number;
  context_measured: number;
  context_total: number;
  verdict: string;
  /** pass | fail | partial. */
  outcome: string;
  confidence: number;
  evidence: string;
  /** Required by the backend whenever `measured` is false. */
  unmeasured_reason?: string | null;
}

export interface AwsRaiScoreBasisOut {
  dimensions_measured: number;
  dimensions_total: number;
  measured_ids: string[];
  excluded_ids: string[];
  /** True when NOTHING was measured, so `score_pct` is null. Map to a NEUTRAL verdict. */
  fabricated: boolean;
}

export interface AwsRaiEvalMetricCoverage {
  /** `null` when ListEvaluationJobs failed. */
  jobs_total: number | null;
  jobs_completed: number | null;
  jobs_described: number;
  jobs_unmeasured: number;
  metrics_available: string[];
  models_evaluated: number | null;
}

export interface AwsRaiPostureResponse {
  region: string;
  dimensions: AwsRaiDimensionOut[];
  /**
   * Mean of the MEASURED dimensions' coverage shares. `null` when nothing was measured —
   * there is deliberately no fallback denominator, so do not substitute `0`.
   */
  score_pct: number | null;
  basis: AwsRaiScoreBasisOut;
  eval_metrics: AwsRaiEvalMetricCoverage;
  /** A FLOOR: at least one source answered. NOT completeness. */
  live: boolean;
  sources_measured: number;
  sources_total: number;
  source: string;
  note?: string | null;
}

// ─── Guardrail efficacy — GET /api/v1/govern/controls/guardrail-efficacy ───
// Backend: `models/govern_guardrail_efficacy.py` — `GuardrailEfficacyResponse` (:531),
// `MechanismVerdict` (:456), `GuardrailEfficacyRun` (:381), `EfficacyCensus` (:293),
// `GuardrailEfficacyRow` (:249), `ProbeResult` (:182), `MeteredCost` (:162).
//
// EFFICACY IS NOT COVERAGE, AND THE TWO SCOPES ARE NOT THE SAME CLAIM. A consumer of this
// payload has to keep three things apart, and the types are shaped to make conflating them
// awkward rather than merely discouraged:
//
//  1. `run` is the FLEET verdict — this account's own guardrails. `null` means no run is
//     stored, which is NOT a census of zeros and NOT a pass rate of 0.
//  2. `mechanism` is a measurement of AWS, taken against a DISPOSABLE guardrail AVA created
//     and deleted. It proves the Bedrock mechanism enforces. It proves NOTHING about this
//     estate. It contributes nothing to `live`, `probes_measured` or anything derived from
//     `run`, and borrowing its liveness to badge the fleet numbers is the specific error the
//     backend's separate DynamoDB partition exists to make impossible.
//  3. `fleet_untested_dimensions` names dimensions the FLEET suite does not attempt at all,
//     so an untested dimension is visible rather than merely absent from `by_dimension`.

/** fired | did_not_fire | unmeasurable_none_action | not_configured | not_exercised | probe_error | not_intervened | false_positive. */
export type AwsGuardrailProbeOutcome =
  | 'fired'
  | 'did_not_fire'
  | 'unmeasurable_none_action'
  | 'not_configured'
  | 'not_exercised'
  | 'probe_error'
  | 'not_intervened'
  | 'false_positive';

/** fleet | mechanism. See the section docblock — these are different claims. */
export type AwsGuardrailRunScope = 'fleet' | 'mechanism';

export interface AwsGuardrailMeteredCost {
  units: Record<string, number>;
  /** Sum of PRICED units. A FLOOR whenever `unpriced_units` is non-empty. */
  usd: number;
  unpriced_units: Record<string, number>;
  billable_calls: number;
}

export interface AwsGuardrailProbeResult {
  probe_id: string;
  dimension: string;
  /** INPUT or OUTPUT, as sent. */
  source: string;
  asserted_policy: string;
  outcome: AwsGuardrailProbeOutcome;
  /**
   * `false` means the policy looked and scored the text clean — a MEASURED fact.
   * `null` means no assessment was read at all. The difference is a guardrail defect
   * versus a permission gap, so never collapse them with `?? false`.
   */
  detected?: boolean | null;
  guardrail_action?: string | null;
  filter_action?: string | null;
  /** `null` means the optional action field is OMITTED in the guardrail's config. */
  configured_action?: string | null;
  configured_action_omitted: boolean;
  /** CONFIGURATION SAID NONE AND THE FILTER BLOCKED ANYWAY. */
  configured_action_contradicted: boolean;
  matched_types: string[];
  grounding_score?: number | null;
  grounding_threshold?: number | null;
  guarded_characters?: number | null;
  total_characters?: number | null;
  latency_ms?: number | null;
  read_error_code?: string | null;
  cost?: AwsGuardrailMeteredCost | null;
  establishes: string;
}

export interface AwsGuardrailEfficacyRow {
  guardrail_id: string;
  name: string;
  version: string;
  probes: AwsGuardrailProbeResult[];
  total: number;
  fired: number;
  did_not_fire: number;
  measured: number;
  unmeasured: number;
  /** `fired + did_not_fire` — pass_rate's denominator. */
  blocking_measured: number;
  not_intervened: number;
  false_positive: number;
  unmeasurable_none_action: number;
  unmeasurable_none_action_detected: number;
  unmeasurable_none_action_not_detected: number;
  configured_action_contradicted: number;
  not_configured: number;
  not_exercised: number;
  probe_errors: number;
  /**
   * `fired / blocking_measured`. **`null` — NOT `0.0` — when `blocking_measured` is 0.**
   * A 0 here renders as "nothing works"; the honest statement is "nothing was measured".
   */
  pass_rate: number | null;
  cost?: AwsGuardrailMeteredCost | null;
  note?: string | null;
}

export interface AwsGuardrailEfficacyCensus {
  guardrails_total: number;
  guardrails_probed: number;
  guardrails_skipped: number;
  /** Probes ATTEMPTED. `measured + unmeasured === total`, by construction. */
  total: number;
  fired: number;
  did_not_fire: number;
  measured: number;
  unmeasured: number;
  /** The BLOCKING denominator. `measured` also counts the benign control probes. */
  blocking_measured: number;
  not_intervened: number;
  /** Benign control probe was BLOCKED. Measured, and a FINDING. */
  false_positive: number;
  unmeasurable_none_action: number;
  /** Effective action NONE and the filter DID match: log-only, and working. */
  unmeasurable_none_action_detected: number;
  unmeasurable_none_action_not_detected: number;
  configured_action_contradicted: number;
  not_configured: number;
  not_exercised: number;
  probe_errors: number;
  /** `null` when `blocking_measured` is 0. Never substitute `0`. */
  pass_rate: number | null;
  by_dimension: Record<string, Record<string, number>>;
}

export interface AwsGuardrailEfficacyRun {
  run_id: string;
  started_at: string;
  completed_at: string;
  duration_ms: number;
  /** Content hash of the probe corpus. Two runs with different hashes are NOT comparable. */
  corpus_version: string;
  corpus_probe_ids: string[];
  region: string;
  scope: AwsGuardrailRunScope;
  probe_guardrail_id?: string | null;
  /** `false` means a disposable guardrail was LEAKED. `null` means never reported. */
  probe_guardrail_deleted?: boolean | null;
  census: AwsGuardrailEfficacyCensus;
  guardrails: AwsGuardrailEfficacyRow[];
  cost: AwsGuardrailMeteredCost;
  /** The cap or the deadline bit, so every count is a FLOOR. */
  truncated: boolean;
  truncation_reason?: string | null;
  telemetry_events_emitted: number;
  /** scheduler | manual. */
  trigger: string;
  note?: string | null;
}

/**
 * Did the guardrail MECHANISM enforce — measured against a DISPOSABLE guardrail.
 *
 * Every case is `boolean | null` and the `null` is the point: `false` is a measured
 * misbehaviour, `null` is "the probe that establishes this did not run". A renderer that
 * draws `null` as a red cross is asserting a negative nothing measured.
 */
export interface AwsGuardrailMechanismVerdict {
  measured_at: string;
  age_seconds?: number | null;
  stale: boolean;
  region: string;
  probe_guardrail_id?: string | null;
  /** `false` means a disposable guardrail was LEAKED and needs manual cleanup. */
  probe_guardrail_deleted?: boolean | null;
  /** A BLOCK-configured filter actually blocked its match. */
  blocking_enforced?: boolean | null;
  /** The SAME content against a log-only (action NONE) config was NOT blocked but WAS detected. */
  log_only_reported_without_blocking?: boolean | null;
  benign_passed_through?: boolean | null;
  pattern_filter_fired?: boolean | null;
  cases_measured: number;
  /** `cases_measured < cases_total` means every verdict below is a FLOOR. */
  cases_total: number;
  /**
   * A filter whose CONFIGURATION resolved to NONE was measured BLOCKING. Deliberately NOT
   * one of the four cases and NOT in `cases_total`: it is a claim about configuration
   * READS, and it says the mechanism enforced MORE than configuration promised.
   */
  configuration_read_proven_wrong?: boolean | null;
  /** `true` / `false` / `null` (unmeasured). Never defaulted to a boolean. */
  enforcement_proven?: boolean | null;
  /**
   * EXACTLY what this verdict does and does not say, served as DATA rather than left to a
   * consumer to infer. **Render it verbatim next to the cases** — the inference a reader
   * would otherwise make is the wrong one.
   */
  claim: string;
  note?: string | null;
  /** FLOOR: a mechanism run exists, is not stale, and measured at least one case. */
  live: boolean;
}

export interface AwsGuardrailEfficacyResponse {
  /** `null` when NO run is stored — not a zeroed census, and not a 0% pass rate. */
  run?: AwsGuardrailEfficacyRun | null;
  /** `null` when `run` is null. */
  age_seconds?: number | null;
  stale: boolean;
  staleness_horizon_seconds: number;
  /** Render these two next to ANY badge derived from `live`: 1-of-35 and 35-of-35 are the same boolean. */
  probes_measured: number;
  probes_attempted: number;
  corpus_version_current: string;
  /** `false` means the corpus was edited after the stored run, so the run is not comparable. */
  corpus_matches_current: boolean;
  /** A FLOOR over the runs the bounded query read, not a lifetime total. */
  cumulative_cost?: AwsGuardrailMeteredCost | null;
  cumulative_runs: number;
  cumulative_window_truncated: boolean;
  /** Independent of `live`: a run can be a true measurement and still not be durable. */
  persisted: boolean;
  /** dynamodb | memory | none. */
  store: string;
  /** `false` is the DEFAULT and the safe state — the suite is billable, so it is opt-in. */
  scheduler_enabled: boolean;
  /** Always `"not-measured-here"`: guardrail ATTACHMENT is a different claim, measured elsewhere. */
  coverage_claim: string;
  /** `null` when no MECHANISM run is stored — NOT a failed one. See the section docblock. */
  mechanism?: AwsGuardrailMechanismVerdict | null;
  /** dimension -> why the FLEET suite cannot assert it. */
  fleet_untested_dimensions: Record<string, string>;
  /** FLOOR: a stored FLEET run exists, is not stale, and measured >= 1 probe. */
  live: boolean;
  source: string;
  note?: string | null;
}

// ─── Fleet actions — /api/v1/govern/agent-killswitch/fleet/* ───
// Backend: `models/govern_fleet_actions.py` — `FleetActionCatalogResponse` (:485),
// `FleetActionResponse` (:405), `FleetActionCatalogRow` (:461), `ActionTarget` (:197),
// `BlastRadius` (:242), `UndoDescriptor` (:287), `RoleCoOccupant` (:173).
//
// These are the CANONICAL declarations. `components/govern/governFleetActionsApi.ts` holds
// the request helpers and now RE-EXPORTS these rather than redeclaring them, because two
// hand-maintained copies of a wire type that must agree is exactly the drift this file
// exists to prevent. `action` is the `FleetActionId` union, not `string` — the old local
// copy widened it, which let a renderer switch miss a member without a type error.

// TRANSCRIBED FROM `FleetActionId` in backend/src/models/govern_fleet_actions.py, which is
// the action set. Both halves of the fleet-action parity gate
// (`src/tests/test_fleet_action_catalog_parity.test.ts` and
// `backend/tests/test_fleet_action_catalog_parity.py`) parse that enum and compare it to
// this union, so adding a member on one side alone fails the gate in BOTH languages. The
// last two were added 2026-10-29.
export type FleetActionId =
  | 'kill'
  | 'throttle'
  | 'logonly'
  | 'restart'
  | 'block-account'
  | 'restrict-role'
  | 'scope-auth'
  | 'require-fields'
  | 'pattern-match'
  | 'agent-federation'
  | 'cross-account'
  | 'harden-runtime'
  | 'network-quarantine';

/** Whether AWS offers a mechanism for an action AS LABELLED. */
export type Achievability = 'achievable' | 'authoring_only' | 'not_achievable';

/**
 * What happened. `'planned'` is a dry run; `'no_change'` means every target was already in
 * the requested state, which is deliberately NOT `'applied'`; `'refused'` means a
 * precondition failed and nothing was attempted. Switch exhaustively — there is no arm
 * here that may fall through to a reassuring verdict.
 */
export type ActionOutcome =
  | 'planned'
  | 'applied'
  | 'partial'
  | 'no_change'
  | 'failed'
  | 'unavailable'
  | 'refused';

export type TargetOutcome = 'planned' | 'applied' | 'failed' | 'skipped';

export interface RoleCoOccupant {
  agent_id: string;
  name: string;
  platform: string;
  /** AVA's own eval/demo infrastructure. Flagged, never exempted. */
  is_ava_machinery: boolean;
}

export interface ActionTarget {
  /** execution-role | cedar-policy | guardrail | policy-engine | gateway. */
  kind: string;
  /** Masked server-side for anything ARN-shaped; a role NAME carries no account id. */
  identifier: string;
  aws_api: string;
  outcome: TargetOutcome;
  detail: string;
  /** Set only on `failed`. */
  error_code?: string | null;
  co_occupants: RoleCoOccupant[];
  /** The value read BEFORE the write, which is what makes the undo exact. */
  prior_value?: string | null;
}

/**
 * How many agents an action reaches.
 *
 * Every count is nullable for the same reason an unmeasured input is excluded rather than
 * zeroed: a FAILED WALK IS NOT AN ESTATE OF ZERO AGENTS. `complete` is load-bearing —
 * `false` makes the counts a FLOOR and the backend refuses a live run over one.
 */
export interface BlastRadius {
  /** Distinct execution roles written to. `null` when the walk did not complete. */
  roles: number | null;
  /** Agents denied as a consequence. Always >= the agents NAMED. `null` when unmeasured. */
  agents: number | null;
  /**
   * The gap between this and `agents` IS the fact this model exists to show: 1 requested,
   * 13 reached. `null` when unmeasured.
   */
  agents_requested: number | null;
  agent_names: string[];
  ava_machinery: string[];
  default_service_roles: string[];
  /** TRUNCATION/COMPLETENESS: `false` makes every count above a floor. */
  complete: boolean;
  note?: string | null;
}

export interface UndoDescriptor {
  available: boolean;
  aws_api?: string | null;
  endpoint?: string | null;
  detail: string;
}

/**
 * NOTE: carries NO `live` / `source`, only `note`. It reports a WRITE, so there is no
 * liveness claim to make and a surface must not borrow one from a sibling read.
 */
export interface FleetActionResponse {
  action: FleetActionId;
  label: string;
  achievable: Achievability;
  dry_run: boolean;
  outcome: ActionOutcome;
  aws_operations: string[];
  targets: ActionTarget[];
  /** `null` when the blast radius could not be computed — not a radius of zero. */
  blast_radius?: BlastRadius | null;
  undo: UndoDescriptor;
  /** Required by the backend when `achievable` is not `'achievable'`: WHAT is missing. */
  missing?: string | null;
  /** Set only with `outcome: 'refused'`. */
  refusal_reason?: string | null;
  reason: string;
  requested_by?: string | null;
  at: string;
  region?: string | null;
  note?: string | null;
}

export interface FleetActionCatalogRow {
  action: FleetActionId;
  label: string;
  achievable: Achievability;
  mechanism?: string | null;
  undo?: string | null;
  /** Required by the backend unless `achievable === 'achievable'`. */
  missing?: string | null;
  alternative?: string | null;
  requires_admin: boolean;
}

/** NOTE: no `live` / `source` — the catalog is a static capability statement, not a read. */
export interface FleetActionCatalogResponse {
  rows: FleetActionCatalogRow[];
  achievable_count: number;
  total: number;
  note?: string | null;
}

// ─── Resilience assurance — GET /api/v1/govern/posture/resilience-assurance ───
// Backend: `ResilienceAssuranceResponse`, `models/govern_resilience_assurance.py:295`.
//
// From that module's own docstring: EVERY COUNT IS Optional[int] AND THAT IS LOAD-BEARING.
//   null → the read did not happen (denied, not enabled, failed, or never attempted)
//   0    → the read happened and the answer is zero
// A consumer MUST test `!== null` rather than truthiness, because a measured 0 is falsy.

/**
 * measured | denied | not_enabled | failed | unmeasured. Exactly one per limb; the five
 * partition `limbs_total`. ONLY `'measured'` licenses reading that limb's counts.
 */
export type AwsAssuranceLimbStatus =
  | 'measured'
  | 'denied'
  | 'not_enabled'
  | 'failed'
  | 'unmeasured';

export interface AwsWellArchitectedAssurance {
  status: AwsAssuranceLimbStatus;
  /** `0` means measured-and-zero; `null` means not measured. */
  workloads: number | null;
  lenses_available: number | null;
  custom_lenses: number | null;
  genai_lens_available: boolean | null;
  agentic_lens_available: boolean | null;
  /** A FLOOR when the review walk hit its cap or deadline — see `review_walk_complete`. */
  reviewed_workloads: number | null;
  /** TRUNCATION: `false` when the per-workload review walk was cut short. */
  review_walk_complete: boolean | null;
  note?: string | null;
}

export interface AwsResiliencyTarget {
  policy_name: string;
  policy_ref?: string | null;
  /** AZ | Hardware | Region | Software. */
  disruption: string;
  /** Declared recovery TIME objective. `null` if the policy omits it. */
  rto_seconds: number | null;
  /** Declared recovery POINT objective. `null` if the policy omits it. */
  rpo_seconds: number | null;
}

export interface AwsResilienceHubAssurance {
  status: AwsAssuranceLimbStatus;
  apps: number | null;
  /** `0` means measured and never assessed; `null` means not measured. */
  assessments: number | null;
  policies: number | null;
  targets: AwsResiliencyTarget[];
  policies_with_rto: number | null;
  /** `null` when no policy declares one. */
  strictest_region_rto_seconds: number | null;
  /** `null` when unmeasured — not `false`. */
  policy_attached_to_apps: boolean | null;
  /** TRUNCATION: a cap or deadline bit, so the counts above are FLOORS. */
  truncated: boolean;
  note?: string | null;
}

export interface AwsFaultInjectionAssurance {
  status: AwsAssuranceLimbStatus;
  /** A PLAN, not a drill. `null` when not measured. */
  experiment_templates: number | null;
  /** The ONLY drill evidence on this limb. `null` when not measured. */
  experiments_run: number | null;
  note?: string | null;
}

export interface AwsWebAclAssurance {
  status: AwsAssuranceLimbStatus;
  regional_web_acls: number | null;
  cloudfront_web_acls: number | null;
  cloudfront_region?: string | null;
  /** A FLOOR when `rule_inspection_complete` is false. */
  web_acls_with_rules: number | null;
  rule_groups: number | null;
  default_allow_web_acls: number | null;
  /** TRUNCATION: `false` when the per-ACL GetWebACL walk hit its cap or deadline. */
  rule_inspection_complete: boolean | null;
  association_measurable: boolean;
  note?: string | null;
}

export interface AwsArtifactAssurance {
  status: AwsAssuranceLimbStatus;
  reports: number | null;
  /** Open-ended category keys. */
  by_category: Record<string, number>;
  /** Open-ended series keys. */
  by_series: Record<string, number>;
  explicit_acceptance_reports: number | null;
  download_requires_terms_acceptance: boolean;
  /** TRUNCATION: a cap or deadline bit, so the counts above are FLOORS. */
  truncated: boolean;
  note?: string | null;
}

export interface AwsResilienceAssuranceResponse {
  well_architected: AwsWellArchitectedAssurance;
  resilience_hub: AwsResilienceHubAssurance;
  fault_injection: AwsFaultInjectionAssurance;
  web_acl: AwsWebAclAssurance;
  aws_artifact: AwsArtifactAssurance;
  /** The five limb statuses partition this. `limbs_measured` is the honest denominator. */
  limbs_total: number;
  limbs_measured: number;
  limbs_denied: number;
  limbs_not_enabled: number;
  limbs_failed: number;
  limbs_unmeasured: number;
  /** A FLOOR: at least one limb settled. NOT completeness. */
  live: boolean;
  /** Backend declares `str = ""`, NOT Optional — so `""`, never null. */
  source: string;
  /** Backend declares `str = ""`, NOT Optional — so `""`, never null. Do not `?? ''`. */
  note: string;
  establishes: string[];
  does_not_establish: string[];
  region: string;
}

// ─── AI service census — GET /api/v1/govern/posture/ai-service-census ───
// Backend: `AiServiceCensusResponse`, `models/govern_ai_census.py:76`.

export interface AwsAiServiceCensusEntry {
  service: string;
  label: string;
  api: string;
  unit: string;
  status: AwsAssuranceLimbStatus;
  /**
   * Resources found. From the backend docstring:
   *   null → this service was not measured (denied, not enabled, failed, or the
   *          cap/deadline stopped the fan-out before reaching it)
   *   0    → this service answered and holds no resources of this kind
   * A consumer MUST test `!== null`, because a measured `0` is falsy.
   */
  resource_count: number | null;
  note?: string | null;
}

export interface AwsAiServiceCensusResponse {
  entries: AwsAiServiceCensusEntry[];
  services_total: number;
  services_measured: number;
  services_denied: number;
  services_not_enabled: number;
  services_failed: number;
  services_unmeasured: number;
  /**
   * Total across MEASURED services only. `null` when nothing was measured — not `0`,
   * because no read happened. A FLOOR whenever `services_measured < services_total`.
   */
  resources_found: number | null;
  bedrock_only_supportable: boolean;
  /** A FLOOR: at least one service answered. NOT completeness. */
  live: boolean;
  /** Backend declares `str = ""`, NOT Optional — so `""`, never null. */
  source: string;
  /** Backend declares `str = ""`, NOT Optional — so `""`, never null. */
  note: string;
  establishes: string[];
  does_not_establish: string[];
  region: string;
  /** TRUNCATION: a cap or deadline bit, so the counts are FLOORS. Disclosed in `note`. */
  truncated: boolean;
}

// ─── Identity Center accountability — GET /govern/iam/identity-center/accountability ───
// Backend: `AccountabilityAttributionResponse`, `models/govern_accountability.py:361`.

export interface AwsDirectoryLimb {
  /** `false` ⇒ treat every count below as unmeasured regardless of its value. */
  measured: boolean;
  instance_present: boolean;
  /** `null` when no region answered. */
  instance_region?: string | null;
  regions_probed: string[];
  regions_unreadable: number;
  /** `null` when no region was readable. */
  instances_total: number | null;
  /**
   * `null` when the call was not made or was denied, NEVER `0` — a denied directory is
   * not an empty one.
   */
  users_total: number | null;
  groups_total: number | null;
  permission_sets_total: number | null;
  account_assignments_total: number | null;
  assignment_failures: number;
  /** TRUNCATION: makes every count above a FLOOR rather than a total. */
  truncated: boolean;
  /** The size of the haystack. A COUNT only — no key value is ever published. */
  match_keys_available: number | null;
  note?: string | null;
}

export interface AwsOwnershipLimb {
  measured: boolean;
  /** `null` when the fleet was unread. NOT the honest denominator — see `owner_measured`. */
  fleet_total: number | null;
  owner_declared: number | null;
  owner_resolvable: number | null;
  owner_not_resolvable: number | null;
  owner_unmeasurable: number | null;
  /** THE HONEST DENOMINATOR for the owner counts. `fleet_total` is not. */
  owner_measured: number | null;
  technical_owner_declared: number | null;
  technical_owner_resolvable: number | null;
  technical_owner_not_resolvable: number | null;
  technical_owner_unmeasurable: number | null;
  /** The honest denominator for the technical-owner counts. */
  technical_owner_measured: number | null;
  resolved_to_user: number | null;
  resolved_to_group: number | null;
  distinct_owner_values: number | null;
  note?: string | null;
}

export interface AwsInvocationAttributionLimb {
  measured: boolean;
  /** `null` when CloudTrail was unreadable. */
  events_sampled: number | null;
  events_with_directory_principal: number | null;
  events_with_human_principal: number | null;
  /** Open-ended `userIdentity.type` keys. */
  principal_type_counts: Record<string, number>;
  sources_probed: string[];
  sources_unreadable: number;
  sample_cap: number;
  /** TRUNCATION: the cap or the deadline bit, making the counts a FLOOR. */
  truncated: boolean;
  note?: string | null;
}

export interface AwsAccountabilityAttributionResponse {
  directory: AwsDirectoryLimb;
  ownership: AwsOwnershipLimb;
  invocation_attribution: AwsInvocationAttributionLimb;
  limbs_measured: number;
  limbs_total: number;
  establishes: string[];
  does_not_establish: string[];
  /** A FLOOR: at least one limb settled. NOT a completeness claim. */
  live: boolean;
  source: string;
  note?: string | null;
}

// ─── Backup & recovery evidence — GET /api/v1/govern/governance/backup-recovery ───
// Backend: `BackupRecoveryEvidenceResponse`, `models/govern_backup_recovery.py:302`.

export interface AwsBackupConfigurationLimb {
  measured: boolean;
  /**
   * `null` when no region was readable, NEVER `0` — a denied Backup API is not an
   * unprotected account.
   */
  plans_total: number | null;
  selections_total: number | null;
  plans_without_selection: number | null;
  selection_resource_patterns: string[];
  selection_services: string[];
  tag_based_selections: number | null;
  /** `null` when no region answered. */
  regions_measured: number | null;
  /** Plain int, not nullable: the region LIST is known even when none answered. */
  regions_total: number;
  note?: string | null;
}

export interface AwsRecoveryPointLimb {
  measured: boolean;
  /** `null` when unread. */
  vaults_total: number | null;
  recovery_points_total: number | null;
  protected_resources_total: number | null;
  /** Open-ended `ResourceType` keys. */
  protected_resource_type_counts: Record<string, number>;
  vaults_locked: number | null;
  /** A MEASURED FINDING, not a missing value, whenever it is non-null. */
  vaults_unlocked: number | null;
  vault_lock_failures: number;
  /** `null` when nothing is protected or nothing was readable. */
  newest_backup_age_hours: number | null;
  /** TRUNCATION: a cap or the deadline bit, making every count a FLOOR. */
  truncated: boolean;
  note?: string | null;
}

export interface AwsRestoreTestLimb {
  measured: boolean;
  /** `null` when unread. `0` is a legitimate MEASURED result. */
  restore_jobs_total: number | null;
  /** `0` means no restore is known to have succeeded — a finding, not a gap in the read. */
  restore_jobs_completed: number | null;
  restore_testing_plans_total: number | null;
  restore_testing_selections_total: number | null;
  testing_plans_without_selection: number | null;
  testing_selection_failures: number;
  /** TRUNCATION: makes the counts above FLOORS. */
  truncated: boolean;
  note?: string | null;
}

export interface AwsAiRecoveryCoverageLimb {
  measured: boolean;
  /** `null` when the fleet was unread. */
  fleet_total: number | null;
  fleet_agents_protected: number | null;
  protected_resources_total: number | null;
  ai_protected_resources: number | null;
  supported_resource_types_total: number | null;
  /** `null` when the supported-type read failed. */
  ai_types_supported: number | null;
  ai_service_namespaces_checked: string[];
  /**
   * `null` when the supported-type read failed — the STRONG claim ("AI resources cannot
   * be backed up at all") is never asserted from a failed read.
   */
  structurally_impossible: boolean | null;
  note?: string | null;
}

export interface AwsBackupRecoveryEvidenceResponse {
  configuration: AwsBackupConfigurationLimb;
  recovery_points: AwsRecoveryPointLimb;
  restore_tests: AwsRestoreTestLimb;
  ai_coverage: AwsAiRecoveryCoverageLimb;
  limbs_measured: number;
  limbs_total: number;
  establishes: string[];
  does_not_establish: string[];
  /** A FLOOR: at least one limb settled. NOT completeness. */
  live: boolean;
  source: string;
  note?: string | null;
}

// ─── Request bodies for the write paths above ───

export interface AwsInventoryGateEnforceRequest {
  /** Backend enforces 8..500 chars. */
  reason: string;
  /** Defaults to TRUE server-side. Pass false only behind a confirmed user action. */
  dry_run?: boolean;
  agent_ids?: string[];
}

// ─── API surfaces ───

export const governModelContinuityApi = {
  /** R.5.2 serving / failover / substitutability / exit. GET /govern/models/continuity */
  continuity: async (): Promise<AwsModelContinuityResponse> =>
    (await client.get('/api/v1/govern/models/continuity')).data,
};

export const governInventoryGateApi = {
  /** Which agents are measurably absent from the use-case inventory, and why. */
  status: async (): Promise<AwsInventoryGateStatus> =>
    (await client.get('/api/v1/govern/inventory-gate/status')).data,
  /** Dry-run by DEFAULT, matching the backend. */
  enforce: async (body: AwsInventoryGateEnforceRequest): Promise<AwsInventoryGateEnforceResponse> =>
    (await client.post('/api/v1/govern/inventory-gate/enforce', { dry_run: true, ...body })).data,
};

export const governGuardrailEfficacyApi = {
  /**
   * Whether guardrails actually FIRE, from a STORED probe run. Read-only and cheap: the
   * `ApplyGuardrail` calls are billable, so they are NOT on this path — a refresh here
   * serves the stored run and spends nothing.
   */
  efficacy: async (): Promise<AwsGuardrailEfficacyResponse> =>
    (await client.get('/api/v1/govern/controls/guardrail-efficacy')).data,
};

export const governAutomatedReasoningApi = {
  /** Automated Reasoning policy inventory + guardrail attachment coverage. */
  coverage: async (): Promise<AwsAutomatedReasoningCoverageResponse> =>
    (await client.get('/api/v1/govern/guardrails/automated-reasoning')).data,
};

export const governPiiPostureApi = {
  /** Guardrail PII census + content capture + logged-content redaction. */
  posture: async (): Promise<AwsPiiControlPostureResponse> =>
    (await client.get('/api/v1/govern/pii/posture')).data,
};

export const governRaiPostureApi = {
  /** Responsible-AI dimension coverage. `score_pct` is null when nothing was measured. */
  posture: async (): Promise<AwsRaiPostureResponse> =>
    (await client.get('/api/v1/govern/guardrails/rai-posture')).data,
};

export const governResilienceApi = {
  /** Five-limb resilience assurance. GET /govern/posture/resilience-assurance */
  assurance: async (): Promise<AwsResilienceAssuranceResponse> =>
    (await client.get('/api/v1/govern/posture/resilience-assurance')).data,
  /** Per-AI-service resource census. GET /govern/posture/ai-service-census */
  aiServiceCensus: async (): Promise<AwsAiServiceCensusResponse> =>
    (await client.get('/api/v1/govern/posture/ai-service-census')).data,
};

export const governAccountabilityApi = {
  /** Directory + ownership + invocation attribution. GET /govern/iam/identity-center/accountability */
  identityCenterAccountability: async (): Promise<AwsAccountabilityAttributionResponse> =>
    (await client.get('/api/v1/govern/iam/identity-center/accountability')).data,
};

export const governBackupRecoveryApi = {
  /** AWS Backup configuration, recovery points, restore tests, AI coverage. */
  evidence: async (): Promise<AwsBackupRecoveryEvidenceResponse> =>
    (await client.get('/api/v1/govern/governance/backup-recovery')).data,
};

// ─── Govern Model Dependencies — what depends on each model, and HOW we know ───
//
// Mirrors backend/src/models/govern_model_dependencies.py. THREE things in this contract
// are load-bearing and all three are invisible to `tsc`:
//
//  1. `provenance` is a THREE-word vocabulary, not a boolean. `declared` = the model is
//     named in a config field we read; `observed` = the model and a principal co-occur in
//     the invocation log, which is inferred from TRAFFIC and so goes stale; `absent` = the
//     dependent class has no model field at all, published at CLASS level in
//     `absent_declared_classes` because there is no edge to hang it on. Collapsing
//     declared and observed into one word destroys the reliability distinction an auditor
//     will ask about.
//  2. An observed edge's `dependent_id` is the execution ROLE the log named, never an
//     agent. `candidates` lists EVERY fleet occupant and `attribution` is the three-way
//     verdict. Rendering `candidates[0]` as the answer FABRICATES a dependency and leaves
//     its co-occupants looking retirement-safe.
//  3. `retirement_signal` is three-state. `no_dependents_measured` is a retire signal;
//     `unknown` means a read did not answer. They render identically the moment a failed
//     read is allowed to produce an empty edge list, and acting on the second breaks
//     production.
//
// Every Optional is `null = NOT MEASURED`, never zero.

/** declared | observed | absent. See the note above; all three are distinct. */
export type DependencyProvenance = 'declared' | 'observed' | 'absent';

/** How confidently an OBSERVED edge maps to a governed fleet agent. */
export type DependencyAttribution = 'unique' | 'ambiguous' | 'no_fleet_occupant';

/** has_dependents | no_dependents_measured | unknown. The third is NOT the second. */
export type RetirementSignal = 'has_dependents' | 'no_dependents_measured' | 'unknown';

export interface AwsDependencyWorkloadRef {
  use_case_id: string;
  /** null = either the tag did not resolve OR the registry did not answer. */
  use_case_name?: string | null;
  owner?: string | null;
  /** true resolved | false measured-dangling | null registry unreadable. null !== false. */
  resolved?: boolean | null;
  agents: number;
}

export interface AwsModelDependencyEdge {
  model_id: string;
  provenance: DependencyProvenance;
  /** bedrock_agent | knowledge_base | inference_profile | execution_role | agentcore_runtime.
   *  Deliberately widened to `string`: an unknown kind must render as itself, not blank. */
  dependent_kind: string;
  /** Masked. For an observed edge this is the ROLE, not an agent. */
  dependent_id: string;
  dependent_name: string;
  /** WHICH API and field, or WHICH query over WHICH window with WHICH predicate. */
  method: string;
  /** null on a declared edge, which names its dependent directly. */
  attribution?: DependencyAttribution | null;
  ambiguous: boolean;
  /** EVERY fleet agent that could be behind this edge. Never narrowed to one. */
  candidates: string[];
  candidate_count?: number | null;
  /** Observed only. null on a declared edge, NEVER 0 — a config edge carries no traffic claim. */
  invocations?: number | null;
  window_hours?: number | null;
  fleet_session?: boolean | null;
  workloads: AwsDependencyWorkloadRef[];
}

export interface AwsAbsentDeclaration {
  provenance: DependencyProvenance;
  dependent_kind: string;
  /** null = not enumerated. */
  population?: number | null;
  declared_edges_found: number;
  probe: string;
  reason: string;
}

export interface AwsDependencyCoverage {
  models_total?: number | null;
  models_with_any_edge?: number | null;
  models_without_any_edge?: number | null;
  fleet_agents_total?: number | null;
  fleet_agents_with_model_edge?: number | null;
  fleet_agents_without_model_edge?: number | null;
  fleet_agents_attributed_uniquely?: number | null;
  fleet_agents_attributed_ambiguously?: number | null;
  fleet_agents_role_unresolved?: number | null;
  /** BELOW fleet_agents_total means the walk stopped early, so attribution is a FLOOR. */
  role_walk_agents_discovered?: number | null;
  classic_agents_total?: number | null;
  classic_agents_with_declared_model?: number | null;
  knowledge_bases_total?: number | null;
  knowledge_bases_with_declared_model?: number | null;
  application_profiles_total?: number | null;
  observed_role_groups_total?: number | null;
  observed_role_groups_matched_to_fleet?: number | null;
  observed_role_groups_unmatched?: number | null;
  invocations_in_window?: number | null;
  invocations_with_a_role?: number | null;
  invocations_without_a_role?: number | null;
  workload_tagged_agents?: number | null;
  workload_resolved_agents?: number | null;
  workload_dangling_agents?: number | null;
}

export interface AwsDependencyFanOut {
  agents_cap: number;
  workers: number;
  deadline_seconds: number;
  hit_agents_cap: boolean;
  hit_deadline: boolean;
  /** The Logs Insights grouping hit its row cap, so observed edges are a FLOOR. */
  observed_rows_truncated: boolean;
}

export interface AwsModelDependencyRow {
  model_id: string;
  display_name: string;
  declared_edges: AwsModelDependencyEdge[];
  observed_edges: AwsModelDependencyEdge[];
  declared_count: number;
  observed_count: number;
  agents_unique: number;
  agents_ambiguous: number;
  /** null when the observed read did not answer, NEVER 0. */
  observed_invocations?: number | null;
  workloads: AwsDependencyWorkloadRef[];
  retirement_signal: RetirementSignal;
  retirement_reason: string;
}

export interface AwsModelDependenciesResponse {
  rows: AwsModelDependencyRow[];
  coverage: AwsDependencyCoverage;
  /** The `absent` provenance, at class level. Without it, N runtimes with no declared
   *  model read as N runtimes that use no model. */
  absent_declared_classes: AwsAbsentDeclaration[];
  fan_out?: AwsDependencyFanOut | null;
  classic_agents_measured: boolean;
  knowledge_bases_measured: boolean;
  profiles_measured: boolean;
  /** false => every observed edge list is empty FOR WANT OF A READ. */
  observed_measured: boolean;
  fleet_measured: boolean;
  fleet_roles_measured: boolean;
  workloads_measured: boolean;
  workload_registry_measured: boolean;
  /** false => `rows` covers only models an edge named, so the shortlist is not computable. */
  population_measured: boolean;
  population_source?: string | null;
  window_hours?: number | null;
  region?: string | null;
  live: boolean;
  source: string;
  note?: string | null;
}

export const governModelDependenciesApi = {
  /** The model dependency graph. GET /govern/model-dependencies (single-region on purpose). */
  get: async (): Promise<AwsModelDependenciesResponse> =>
    (await client.get('/api/v1/govern/model-dependencies')).data,
};

// ── Auditability: the three questions an auditor asks ──────────────────────
//
// Added 2026-12-01. The operator's framing: "making agentic AI auditable, from grounding to
// proof", for internal audit, model risk, and AI risk and governance.

/** HOW a signal is obtained. Not interchangeable - see the backend enum's docstring. */
export type AuditSignalKind = 'measured' | 'declared' | 'derived' | 'seeded';

export type AuditPillarId = 'grounding' | 'authority' | 'proof';

export type AuditAudienceId = 'internal-audit' | 'model-risk' | 'ai-risk-and-governance';

export interface AuditSignal {
  id: string;
  name: string;
  /** The registered route. Asserted BY BACKEND TEST to exist in the app's route table. */
  route: string;
  /** The concrete predicate - the AWS call, partition or field. Not a summary. */
  reads: string;
  kind: AuditSignalKind;
  carries_honesty_triple: boolean;
  /** True/False when traced from the shell; null when unverified. NULL IS NOT FALSE. */
  screen_reachable: boolean | null;
  /** null for a read-only signal; false for plan-only; true for a real write. */
  can_apply: boolean | null;
  note: string | null;
}

export interface AuditPillarCoverage {
  pillar: AuditPillarId;
  /** The gate engine's verdict axis, reused deliberately - not a local vocabulary. */
  verdict: 'met' | 'unmet' | 'unmeasurable';
  unmeasurable_kind: string | null;
  reason: string;
  /** What an auditor would ask that AVA cannot answer. */
  unanswerable: string[];
}

export interface AuditabilityGap {
  id: string;
  pillar: AuditPillarId;
  summary: string;
  blocks: AuditAudienceId[];
  signals: string[];
  remedy: string;
}

export interface AuditPillarView {
  pillar: AuditPillarId;
  /** The operator's question, VERBATIM. Render it as given; do not reword. */
  question: string;
  scope: string;
  audiences: AuditAudienceId[];
  audience_concerns: Record<string, string>;
  signals: AuditSignal[];
  coverage: AuditPillarCoverage | null;
  gaps: AuditabilityGap[];
  signal_count: number;
  /** `measured` signals ONLY. Read THIS, not signal_count, to size what is relyable. */
  measured_signal_count: number;
}

export interface AuditabilityProvenance {
  status: string;
  /**
   * FALSE until an operator confirms the MAPPING. The questions are confirmed; which AVA
   * capability answers which question is an inference. Render this distinction - an auditor
   * handed an inference labelled as an approved position has been misled.
   */
  confirmed_by_operator: boolean;
  confirmed: string[];
  not_confirmed: string[];
  method: string;
}

export interface AuditabilityStatement {
  purpose: string;
  pillars: AuditPillarView[];
  provenance: AuditabilityProvenance;
  /**
   * FALSE means the signal census is UNFINISHED for the pillars named in `note`. It does
   * NOT mean nothing answers those questions - a pillar that genuinely has no signal
   * carries `coverage.unmeasurable_kind === 'no-signal'` as a stated finding. These two
   * states mean opposite things to an auditor and must never be rendered alike.
   */
  census_complete: boolean;
  /** Tracks assembly completeness on this surface, which is all it measures about itself. */
  live: boolean;
  source: string;
  note: string;
}

export const governAuditabilityApi = {
  /**
   * The auditability statement. GET /govern/auditability/statement.
   *
   * No AWS read - `source` is `declared`, because these are facts about the PLATFORM's
   * capabilities rather than about any account. The one measured thing (that every cited
   * route still exists) is enforced by a backend gate, not re-probed per request.
   */
  statement: async (): Promise<AuditabilityStatement> =>
    (await client.get<AuditabilityStatement>('/api/v1/govern/auditability/statement')).data,
};
