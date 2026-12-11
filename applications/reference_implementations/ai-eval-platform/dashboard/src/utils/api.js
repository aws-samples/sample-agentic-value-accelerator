// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { getConfig } from './config'
import { avaAuthHeaders } from '../services/avaSso'

// The API base URL comes from runtime config (config.json, written by the CDK
// dashboard stack from its outputs). Local dev falls back to the Vite proxy at
// /api. No account-specific URL is hardcoded here.
function apiBase() {
  return getConfig().apiBaseUrl || '/api'
}

// Build an Error that carries the HTTP status and the API's error detail, so
// callers can distinguish (e.g.) a "503 not configured" from a gateway timeout.
async function toError(res) {
  let detail = res.statusText
  try {
    const j = await res.json()
    detail = j.detail || j.message || detail
  } catch { /* non-JSON body */ }
  const err = new Error(`API ${res.status}: ${detail}`)
  err.status = res.status
  err.detail = detail
  return err
}

async function get(path, params = {}) {
  const fullUrl = apiBase() + path
  const url = new URL(fullUrl, window.location.origin)
  Object.entries(params).forEach(([k, v]) => { if (v != null) url.searchParams.set(k, v) })
  // cache: 'no-store' — never let the browser serve a stale cached API response
  // (e.g. a transient HTML error page cached earlier) which would break JSON parsing.
  // avaAuthHeaders() forwards the ava_session cookie as Authorization: Bearer so the
  // API Gateway Lambda authorizer can HMAC-verify the AVA handoff token; it is a
  // no-op in standalone deploys (no cookie = empty object).
  const res = await fetch(url.toString(), {
    cache: 'no-store',
    headers: { ...avaAuthHeaders() },
  })
  if (!res.ok) throw await toError(res)
  return res.json()
}

async function post(path, body) {
  const res = await fetch(apiBase() + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...avaAuthHeaders() },
    body: JSON.stringify(body),
    cache: 'no-store',
  })
  if (!res.ok) throw await toError(res)
  return res.json()
}

export const api = {
  listRuns: (params) => get('/runs', params),
  listPipelines: (limit = 20) => get('/pipelines', { limit }),
  getRun: (id) => get(`/runs/${id}`),
  getRunDetails: (id) => get(`/runs/${id}/details`),
  compare: (run1, run2) => get('/compare', { run1, run2 }),
  getTrends: (systemId, metricName) => get(`/trends/${systemId}`, { metric_name: metricName }),
  getTrendsOverview: () => get('/trends'),
  getRegressions: () => get('/regressions'),
  getStats: () => get('/stats'),
  getAgentTrajectory: (id) => get(`/agents/trajectories/${id}`),
  getMultiAgent: (id) => get(`/agents/multi/${id}`),
  getRagHealth: () => get('/rag/health'),
  getSafetyScorecard: () => get('/safety/scorecard'),
  getBaseline: (sysId, dsId) => get(`/baselines/${sysId}/${dsId}`),
  saveBaseline: (sysId, dsId, body) => post(`/baselines/${sysId}/${dsId}`, body),

  // Pipeline
  invokePipeline: (model, config = {}) => post(`/pipeline/invoke?model=${encodeURIComponent(model)}`, config),
  getPipelineStatus: (sessionId) => get(`/pipeline/status/${sessionId}`),
  listPipelineSessions: () => get('/pipeline/sessions'),

  // Prompt Management
  listPrompts: () => get('/prompts'),
  getPrompt: (name, params) => get(`/prompts/${encodeURIComponent(name)}`, params),
  createPrompt: (body) => post('/prompts', body),
  testPrompt: (name, body) => post(`/prompts/${encodeURIComponent(name)}/test`, body),
  getPromptHistory: (name, limit = 10) => get(`/prompts/${encodeURIComponent(name)}/history`, { limit }),

  // Datasets
  listDatasets: () => get('/datasets'),
  getDataset: (id) => get(`/datasets/${encodeURIComponent(id)}`),
  createDataset: (body) => post('/datasets', body),
  uploadDatasetRows: (id, rows) => post(`/datasets/${encodeURIComponent(id)}/upload`, { rows }),

  // Agent Registry (DynamoDB - eval config)
  listAgents: () => get('/agents'),
  getAgent: (id) => get(`/agents/${encodeURIComponent(id)}`),
  createAgent: (body) => post('/agents', body),
  updateAgent: (id, body) => post(`/agents/${encodeURIComponent(id)}`, body),  // PUT via post wrapper

  // AWS Agent Registry (discovery & governance)
  listRegistryRecords: () => get('/registry/records'),
  searchRegistry: (query) => get('/registry/search', { query }),
}
