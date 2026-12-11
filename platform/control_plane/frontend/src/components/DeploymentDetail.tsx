import { useState, useEffect, useCallback } from 'react';
import { Link, useParams, useNavigate } from 'react-router-dom';
import { deploymentsApi } from '../api/client';
import type { Deployment, DeploymentStatus, AppUseCase } from '../types';
import StatusBadge from './StatusBadge';
import LoadingSpinner from './LoadingSpinner';
import PipelineProgress from './PipelineProgress';
import PipelineVisualization from './PipelineVisualization';
import LogsViewer from './LogsViewer';
import TestDeploymentDrawer from './TestDeploymentDrawer';
import MarkdownRenderer from './MarkdownRenderer';
import { useUser } from '../contexts/UserContext';
import { Icon } from './govern/icons';
// Route "Open App" clicks through openFsiApp so the AVA CP mints an HMAC-signed
// handoff token (?ava_token=...) — same behavior as the tile-side buttons in
// ReferenceImplementations / FSIFoundryCatalog / MyApps. Without this, apps that
// enforce edge auth (case-management, merchant-onboarding, agentcore-in-a-box,
// foundry runtimes) would redirect the user to
// the AVA login instead of setting the session cookie.
import { openFsiApp } from '../lib/fsiAppLink';

const TERMINAL_STATUSES: DeploymentStatus[] = ['deployed', 'destroyed', 'failed', 'rolled_back', 'delivered'];

export default function DeploymentDetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { user } = useUser();
  const isViewer = user?.role === 'viewer';
  const [deployment, setDeployment] = useState<Deployment | null>(null);
  const [loading, setLoading] = useState(true);
  const [logsOpen, setLogsOpen] = useState(false);
  const [runtimeLogsOpen, setRuntimeLogsOpen] = useState(false);
  const [destroying, setDestroying] = useState(false);
  const [destroyError, setDestroyError] = useState<string | null>(null);
  const [redeploying, setRedeploying] = useState(false);
  const [redeployError, setRedeployError] = useState<string | null>(null);
  const [testDrawerOpen, setTestDrawerOpen] = useState(false);
  const [useCase, setUseCase] = useState<AppUseCase | undefined>(undefined);
  const [downloadingSource, setDownloadingSource] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [showAllOutputs, setShowAllOutputs] = useState(false);
  const [provisioningGateway, setProvisioningGateway] = useState(false);
  const [gatewayMessage, setGatewayMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!id) return;
    deploymentsApi.get(id).then(setDeployment).catch(() => {}).finally(() => setLoading(false));
  }, [id]);

  // Load use case metadata from offerings.json for foundry deployments
  useEffect(() => {
    if (!deployment?.template_id?.startsWith('foundry-')) return;
    const useCaseName = deployment.template_id.replace('foundry-', '');
    fetch('/offerings.json')
      .then((r) => r.json())
      .then((data) => {
        const match = data.use_cases?.find((uc: AppUseCase) => uc.use_case_name === useCaseName);
        if (match) setUseCase(match);
      })
      .catch(() => {});
  }, [deployment?.template_id]);

  const pollStatus = useCallback(async () => {
    if (!id) return;
    try {
      const statusResp = await deploymentsApi.getDeploymentStatus(id);
      setDeployment(prev => prev ? {
        ...prev,
        status: statusResp.status,
        status_history: statusResp.status_history,
        outputs: statusResp.outputs,
        failed_stage: statusResp.failed_stage,
        error_message: statusResp.error_message,
        build_id: statusResp.build_id,
      } : prev);
    } catch { }
  }, [id]);

  useEffect(() => {
    if (!deployment) return;
    if (TERMINAL_STATUSES.includes(deployment.status)) return;
    const interval = setInterval(pollStatus, 5000);
    return () => clearInterval(interval);
  }, [deployment?.status, pollStatus]);

  const handleDestroy = async () => {
    if (!id) return;
    setDestroying(true);
    setDestroyError(null);
    try {
      const updated = await deploymentsApi.destroyDeployment(id);
      setDeployment(prev => prev ? { ...prev, ...updated } : prev);
    } catch (e: any) {
      setDestroyError(e.message || 'Failed to initiate destroy');
    } finally {
      setDestroying(false);
    }
  };

  const handleDownloadSource = async () => {
    if (!id) return;
    setDownloadingSource(true);
    setDownloadError(null);
    try {
      const { download_url } = await deploymentsApi.getSourceZipUrl(id);
      window.location.href = download_url;
    } catch (e: any) {
      setDownloadError(e?.response?.data?.detail || e.message || 'Failed to get download link');
    } finally {
      setDownloadingSource(false);
    }
  };

  const handleProvisionGateway = async () => {
    if (!id) return;
    setProvisioningGateway(true);
    setGatewayMessage(null);
    try {
      const res = await deploymentsApi.provisionGateway(id);
      if (res.gateway_id) {
        setGatewayMessage(`Gateway ready: ${res.gateway_name || res.gateway_id}. Attach it to a policy engine from the Policy page.`);
        // refresh outputs so the gateway shows up
        await pollStatus();
      } else {
        setGatewayMessage(res.status === 'skipped' ? 'Skipped — deployment not in a deployable state.' : 'Gateway request submitted.');
      }
    } catch (e: any) {
      setGatewayMessage(e?.response?.data?.detail || e.message || 'Failed to provision gateway');
    } finally {
      setProvisioningGateway(false);
    }
  };

  const isAppFactory = deployment?.template_id?.startsWith('app-factory-') ?? false;
  const hasGateway = Boolean(deployment?.outputs?.gateway_id);
  const hasSourceZip = isAppFactory && Boolean(deployment?.outputs?.source_zip_key);
  const aboutMarkdown = isAppFactory ? (deployment?.outputs?.about_markdown ?? '').trim() : '';

  const handleRedeploy = async () => {
    if (!id) return;
    setRedeploying(true);
    setRedeployError(null);
    try {
      const updated = await deploymentsApi.redeployDeployment(id);
      setDeployment(prev => prev ? { ...prev, ...updated } : prev);
    } catch (e: any) {
      setRedeployError(e.message || 'Failed to initiate redeploy');
    } finally {
      setRedeploying(false);
    }
  };

  const isPipelineDeployment = deployment?.execution_arn != null;
  const showPipelineProgress = isPipelineDeployment && deployment != null;

  if (loading) return <div className="flex justify-center items-center py-20"><LoadingSpinner /></div>;
  if (!deployment) return (
    <div className="min-h-[calc(100vh-4rem)] flex items-center justify-center">
      <div className="card text-center py-16 max-w-md">
        <p className="text-lg font-semibold text-slate-700 mb-4">Deployment not found</p>
        <button onClick={() => navigate('/deployments')} className="btn-secondary">← Back to Deployments</button>
      </div>
    </div>
  );

  return (
    <div className="min-h-[calc(100vh-4rem)] relative">
      {/* Ombre gradient background */}
      <div className="absolute inset-0 pointer-events-none" style={{
        background: 'radial-gradient(ellipse 80% 70% at 20% 50%, rgba(219,234,254,0.8) 0%, transparent 60%), radial-gradient(ellipse 60% 80% at 80% 40%, rgba(221,214,254,0.6) 0%, transparent 55%), radial-gradient(ellipse 50% 60% at 50% 80%, rgba(252,231,243,0.5) 0%, transparent 50%)',
        animation: 'gradientDrift 20s ease-in-out infinite',
      }} />
      <div className="relative max-w-7xl mx-auto px-6 py-10">
        {/* Header */}
        <div className="mb-8 animate-fade-in">
          <button onClick={() => navigate('/deployments')} className="text-sm text-blue-600 hover:text-blue-700 font-semibold mb-4 inline-flex items-center gap-1 transition-colors">
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M15 19l-7-7 7-7" /></svg>
            Back to Deployments
          </button>
          <div className="flex items-center gap-4">
            <h1 className="text-3xl font-semibold text-slate-900 tracking-tight">{deployment.deployment_name}</h1>
            <StatusBadge status={deployment.status} />
            {deployment.status === 'deployed' && (() => {
              const operatorUrl = deployment.outputs?.operator_app_url || deployment.outputs?.operatorappurl || deployment.outputs?.OperatorAppUrl;
              const appUrl = deployment.outputs?.ui_url || deployment.outputs?.app_url || deployment.outputs?.AmplifyUrl;
              const launchUrl = operatorUrl || appUrl;
              const launchLabel = operatorUrl ? 'Open Operator App' : 'Open App';
              const blockedForViewer = isViewer && !!operatorUrl && deployment.template_id === 'frontier-agents-aws-security';
              return (
              <div className="flex items-center gap-2 ml-auto">
                {launchUrl && (
                  <button
                    onClick={() => openFsiApp(launchUrl)}
                    disabled={blockedForViewer}
                    title={blockedForViewer ? 'Viewers cannot launch the Operator App for AWS Security Agent' : ''}
                    className="inline-flex items-center gap-1.5 text-sm py-2 px-4 rounded-lg font-medium bg-blue-50 text-blue-700 border border-blue-200 hover:bg-blue-100 hover:border-blue-300 transition-colors disabled:bg-slate-100 disabled:text-slate-400 disabled:border-slate-200 disabled:cursor-not-allowed disabled:hover:bg-slate-100 disabled:hover:border-slate-200"
                  >
                    {launchLabel}
                    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M13.5 6H5.25A2.25 2.25 0 003 8.25v10.5A2.25 2.25 0 005.25 21h10.5A2.25 2.25 0 0018 18.75V10.5m-10.5 6L21 3m0 0h-5.25M21 3v5.25" />
                    </svg>
                  </button>
                )}
                {deployment.template_id?.startsWith('foundry-') && (
                <button
                  onClick={() => setTestDrawerOpen(true)}
                  className="inline-flex items-center gap-1.5 text-sm py-2 px-4 rounded-lg font-medium bg-emerald-50 text-emerald-700 border border-emerald-200 hover:bg-emerald-100 hover:border-emerald-300 transition-colors"
                >
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664z" />
                    <path strokeLinecap="round" strokeLinejoin="round" d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                  </svg>
                  Test Deployment
                </button>
                )}
                {deployment.template_id?.startsWith('foundry-') && (
                <button
                  onClick={handleProvisionGateway}
                  disabled={provisioningGateway}
                  className="inline-flex items-center gap-1.5 text-sm py-2 px-4 rounded-lg font-medium bg-indigo-50 text-indigo-700 border border-indigo-200 hover:bg-indigo-100 hover:border-indigo-300 transition-colors disabled:opacity-50"
                  title={hasGateway ? 'Re-provision / verify this use case gateway' : 'Create a dedicated AgentCore gateway for this use case'}
                >
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M21 7.5l-9-5.25L3 7.5m18 0l-9 5.25m9-5.25v9l-9 5.25M3 7.5l9 5.25M3 7.5v9l9 5.25m0-9v9" />
                  </svg>
                  {provisioningGateway ? 'Provisioning...' : hasGateway ? 'Gateway ✓' : 'Add Gateway'}
                </button>
                )}
                {hasSourceZip && (
                <button
                  onClick={handleDownloadSource}
                  disabled={downloadingSource}
                  className="inline-flex items-center gap-1.5 text-sm py-2 px-4 rounded-lg font-medium bg-violet-50 text-violet-700 border border-violet-200 hover:bg-violet-100 hover:border-violet-300 transition-colors disabled:opacity-50"
                >
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5M16.5 12L12 16.5m0 0L7.5 12m4.5 4.5V3" />
                  </svg>
                  {downloadingSource ? 'Preparing...' : 'Download Source'}
                </button>
                )}
              </div>
              );
            })()}
          </div>
          {gatewayMessage && (
            <div className="mt-3 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2 text-sm text-indigo-800 animate-fade-in">
              {gatewayMessage}
            </div>
          )}
          <p className="text-slate-500 mt-2">Deployed from <span className="font-semibold text-slate-700">{deployment.template_id}</span></p>
        </div>

        {/* Frontier Agent operator-app session notice */}
        {deployment.status === 'deployed' && (deployment.outputs?.operator_app_url || deployment.outputs?.operatorappurl || deployment.outputs?.OperatorAppUrl) && (
          <div className="mb-6 rounded-xl border border-amber-200/70 bg-amber-50/60 px-4 py-3 flex gap-3 animate-fade-in">
            <svg className="w-5 h-5 text-amber-600 flex-shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z" />
            </svg>
            <div className="text-sm text-amber-900">
              <span className="font-semibold">Operator App access requires a live AWS console session.</span>{' '}
              The Open Operator App session is authenticated via your AWS account login and expires after 30 minutes of inactivity.
              If clicking <span className="font-medium">Open Operator App</span> shows a sign-in page, first sign into the target AWS account console in another tab, then retry from here.
            </div>
          </div>
        )}

        {/* About this deployment (app-factory only) */}
        {isAppFactory && aboutMarkdown && (
          <div className="card mb-6 animate-fade-in">
            <h3 className="text-base font-semibold text-slate-900 mb-4">About this deployment</h3>
            <MarkdownRenderer markdown={aboutMarkdown} />
          </div>
        )}

        {/* Pipeline Progress */}
        {showPipelineProgress && (
          <div className="card mb-6 animate-fade-in">
            <h3 className="text-base font-semibold text-slate-900 mb-4">Pipeline Progress</h3>
            <PipelineProgress status={deployment.status} failedStage={deployment.failed_stage} statusHistory={deployment.status_history} />
          </div>
        )}

        {/* Error Details Panel */}
        {deployment.status === 'failed' && deployment.error_message && (
          <div className="card bg-red-50/80 border-red-200/60 mb-6 animate-fade-in">
            <div className="flex items-start gap-3">
              <div className="w-8 h-8 rounded-xl bg-red-100 flex items-center justify-center flex-shrink-0 mt-0.5">
                <svg className="w-4 h-4 text-red-600" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
              </div>
              <div className="flex-1">
                <h3 className="text-sm font-semibold text-red-900 mb-1">{deployment.status_history && [...deployment.status_history].reverse().find(e => e.status !== 'failed')?.status === 'destroying' ? 'Destroy Failed' : 'Deployment Failed'}</h3>
                {deployment.failed_stage && (
                  <p className="text-xs text-red-700 mb-2">Failed at stage: <span className="font-semibold">{deployment.failed_stage}</span></p>
                )}
                <p className="text-sm text-red-800">{deployment.error_message}</p>
              </div>
            </div>
          </div>
        )}


        {/* Amplify URL note */}
        {deployment.status === 'deployed' && deployment.outputs?.AmplifyUrl && (
          <div className="card bg-blue-50/50 border-blue-200/60 mb-6 animate-fade-in">
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-xl bg-blue-100 flex items-center justify-center flex-shrink-0">
                <svg className="w-5 h-5 text-blue-600" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M13.5 6H5.25A2.25 2.25 0 003 8.25v10.5A2.25 2.25 0 005.25 21h10.5A2.25 2.25 0 0018 18.75V10.5m-10.5 6L21 3m0 0h-5.25M21 3v5.25" />
                </svg>
              </div>
              <div>
                <h3 className="text-base font-semibold text-blue-900 mb-1">Your app is ready</h3>
                <p className="text-sm text-blue-700/80 mb-3">
                  The deployment is complete. Open the Amplify URL below to access the UI.
                </p>
                <button
                  onClick={() => openFsiApp(deployment.outputs?.AmplifyUrl)}
                  className="inline-flex items-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium rounded-lg transition-colors"
                >
                  Open App
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M13.5 6H5.25A2.25 2.25 0 003 8.25v10.5A2.25 2.25 0 005.25 21h10.5A2.25 2.25 0 0018 18.75V10.5m-10.5 6L21 3m0 0h-5.25M21 3v5.25" />
                  </svg>
                </button>
                <p className="text-xs text-blue-600/70 mt-2 font-mono break-all">{deployment.outputs.AmplifyUrl}</p>
              </div>
            </div>
          </div>
        )}

        {/* Deployment Outputs Panel */}
        {deployment.status === 'deployed' && deployment.outputs && Object.keys(deployment.outputs).length > 0 && (() => {
          const hiddenKeys = new Set(['deployment_instructions', 'demo_user', 'demo_password', 'status', 'deployment_id']);
          const keyPatterns = [
            /url$/i, /endpoint$/i, /^frontend/i, /^app_url/i, /^ui_url/i, /^AmplifyUrl$/,
            /^MainRuntime/i, /^RuntimeArn$/i, /^RuntimeId$/i, /^MemoryId$/i,
            /^Gateway(Url|Id|Arn)$/i, /^GatewayTargetCount$/i,
            /^cognito_user_pool_id$/, /^UserPoolId/i, /^region$/i,
            /^langfuse/i, /^enable_tracing/i,
            /^agentcore/i, /^runtime_arn$/i, /^runtime_id$/i,
          ];
          const allEntries = Object.entries(deployment.outputs).filter(([key]) => !hiddenKeys.has(key));
          const keyOutputs = allEntries.filter(([key]) => keyPatterns.some(p => p.test(key)));
          const otherOutputs = allEntries.filter(([key]) => !keyPatterns.some(p => p.test(key)));

          return (
          <div className="card bg-emerald-50/50 border-emerald-200/60 mb-6 animate-fade-in">
            <h3 className="text-base font-semibold text-emerald-900 mb-4 flex items-center gap-2">
              <div className="w-7 h-7 rounded-lg bg-emerald-100 flex items-center justify-center">
                <svg className="w-4 h-4 text-emerald-600" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
              </div>
              Deployment Outputs
            </h3>

            {deployment.outputs.deployment_instructions && (
              <div className="mb-4 p-4 bg-white border border-emerald-200/60 rounded-xl">
                <div className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-3">Deployment Instructions</div>
                <div className="font-mono text-sm text-slate-900 space-y-1">
                  {deployment.outputs.deployment_instructions.split('\n').map((line: string, i: number) => {
                    const trimmed = line.trim();
                    if (!trimmed) return <div key={i} className="h-2" />;
                    if (trimmed.startsWith('==='))
                      return <div key={i} className="text-emerald-700 font-bold text-base mt-2">{trimmed.replace(/=/g, '').trim()}</div>;
                    if (trimmed.includes(':') && !trimmed.startsWith('aws ') && !trimmed.startsWith('--') && !trimmed.startsWith('USE_CASE'))
                      return (
                        <div key={i} className="flex gap-2">
                          <span className="text-slate-500 whitespace-nowrap">{trimmed.split(':')[0].trim()}:</span>
                          <span className="text-slate-900 break-all">{trimmed.split(':').slice(1).join(':').trim()}</span>
                        </div>
                      );
                    if (trimmed.startsWith('aws ') || trimmed.startsWith('--') || trimmed.startsWith('USE_CASE'))
                      return <div key={i} className="pl-4 text-blue-700 bg-blue-50 rounded-lg px-3 py-0.5">{trimmed}</div>;
                    if (trimmed.match(/^\d\./))
                      return <div key={i} className="font-semibold text-slate-800 mt-3">{trimmed}</div>;
                    return <div key={i} className="text-slate-700">{trimmed}</div>;
                  })}
                </div>
              </div>
            )}

            {keyOutputs.length > 0 && (
              <div className="space-y-2 mb-4">
                {keyOutputs.map(([key, value]) => (
                  <div key={key} className="p-3 bg-white border border-emerald-200/60 rounded-xl">
                    <div className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-1">{key}</div>
                    <div className="text-sm font-mono text-slate-900 break-all">{value}</div>
                  </div>
                ))}
              </div>
            )}

            {otherOutputs.length > 0 && (
              <div>
                <button
                  onClick={() => setShowAllOutputs(!showAllOutputs)}
                  className="text-sm text-slate-500 hover:text-slate-700 font-medium flex items-center gap-1 mb-2 transition-colors"
                >
                  <svg className={`w-4 h-4 transition-transform ${showAllOutputs ? 'rotate-90' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M8.25 4.5l7.5 7.5-7.5 7.5" />
                  </svg>
                  {showAllOutputs ? 'Hide' : 'Show'} {otherOutputs.length} additional outputs
                </button>
                {showAllOutputs && (
                  <div className="space-y-2">
                    {otherOutputs.map(([key, value]) => (
                      <div key={key} className="p-3 bg-white border border-slate-200/60 rounded-xl">
                        <div className="text-xs font-semibold text-slate-400 uppercase tracking-wide mb-1">{key}</div>
                        <div className="text-sm font-mono text-slate-700 break-all">{value}</div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Guardrail Info */}
            {deployment.parameters?.GUARDRAIL_ID && (
              <div className="mt-4 p-3 bg-white border border-purple-200/60 rounded-xl">
                <div className="text-xs font-semibold text-purple-600 uppercase tracking-wide mb-1 flex items-center gap-1.5">
                  <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12.75L11.25 15 15 9.75m-3-7.036A11.959 11.959 0 013.598 6 11.99 11.99 0 003 9.749c0 5.592 3.824 10.29 9 11.623 5.176-1.332 9-6.03 9-11.622 0-1.31-.21-2.571-.598-3.751h-.152c-3.196 0-6.1-1.248-8.25-3.285z" /></svg>
                  Guardrail Attached
                </div>
                <div className="text-sm font-mono text-slate-900">
                  ID: {deployment.parameters.GUARDRAIL_ID} &bull; Version: {deployment.parameters.GUARDRAIL_VERSION || 'DRAFT'}
                </div>
              </div>
            )}

            {/* LLM Gateway routing badge — present when the deploy handler
                provisioned a virtual key. Lets operators see at a glance
                whether the agent's model calls are flowing through the
                gateway (visible in /secure/llm-gateway audit log) or
                hitting Bedrock directly. */}
            {deployment.parameters?.LLM_GATEWAY_BASE_URL && (
              <div className="mt-3 p-3 bg-white border border-rose-200/60 rounded-xl">
                <div className="text-xs font-semibold text-rose-600 uppercase tracking-wide mb-1 flex items-center gap-1.5">
                  <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3.75 13.5l10.5-11.25L12 10.5h8.25L9.75 21.75 12 13.5H3.75z" />
                  </svg>
                  Routed via LLM Gateway
                </div>
                <div className="text-sm font-mono text-slate-900 truncate" title={String(deployment.parameters.LLM_GATEWAY_BASE_URL)}>
                  Endpoint: {deployment.parameters.LLM_GATEWAY_BASE_URL}
                </div>
                {deployment.parameters.LLM_GATEWAY_API_KEY_SECRET_ARN && (
                  <div className="text-[11px] text-slate-500 mt-0.5 truncate" title={String(deployment.parameters.LLM_GATEWAY_API_KEY_SECRET_ARN)}>
                    Virtual key: <span className="font-mono">{String(deployment.parameters.LLM_GATEWAY_API_KEY_SECRET_ARN).split(':secret:')[1]?.split('-')[0] || 'secret-stored'}</span>
                  </div>
                )}
                <Link
                  to="/secure/llm-gateway/audit"
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-rose-700 hover:text-rose-900 mt-1.5"
                >
                  View audit log
                  <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M13 7l5 5m0 0l-5 5m5-5H6" />
                  </svg>
                </Link>
              </div>
            )}
          </div>
          );
        })()}

        {/* Governance Status Section */}
        {deployment.status === 'deployed' && (
          <div className="card bg-violet-50/50 border-violet-200/60 mb-6 animate-fade-in">
            <h3 className="text-base font-semibold text-violet-900 mb-4 flex items-center gap-2">
              <div className="w-7 h-7 rounded-lg bg-violet-100 flex items-center justify-center">
                <Icon name="shield-check" className="w-4 h-4 text-violet-600" />
              </div>
              Governance Status
            </h3>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {/* Guardrail Coverage */}
              <Link
                to="/govern/prompt-governance"
                className="p-3 bg-white border border-violet-200/60 rounded-xl hover:bg-violet-50 hover:border-violet-300 transition-colors group"
              >
                <div className="flex items-center gap-2 mb-1">
                  <Icon name="shield-check" className="w-4 h-4 text-violet-600" />
                  <div className="text-xs font-semibold text-slate-500 uppercase tracking-wide">Guardrails</div>
                </div>
                <div className="flex items-center justify-between">
                  <span className={`text-sm font-medium ${deployment.parameters?.GUARDRAIL_ID ? 'text-emerald-700' : 'text-amber-700'}`}>
                    {deployment.parameters?.GUARDRAIL_ID ? 'Protected' : 'Not Configured'}
                  </span>
                  <Icon name="chevron-right" className="w-4 h-4 text-slate-400 group-hover:text-violet-600 transition-colors" />
                </div>
              </Link>

              {/* Policy Compliance */}
              <Link
                to="/govern/compliance"
                className="p-3 bg-white border border-violet-200/60 rounded-xl hover:bg-violet-50 hover:border-violet-300 transition-colors group"
              >
                <div className="flex items-center gap-2 mb-1">
                  <Icon name="document-check" className="w-4 h-4 text-violet-600" />
                  <div className="text-xs font-semibold text-slate-500 uppercase tracking-wide">Compliance</div>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-sm font-medium text-slate-700">View Policies</span>
                  <Icon name="chevron-right" className="w-4 h-4 text-slate-400 group-hover:text-violet-600 transition-colors" />
                </div>
              </Link>

              {/* Audit Events */}
              <Link
                to={`/govern/audit?deployment=${deployment.deployment_id}`}
                className="p-3 bg-white border border-violet-200/60 rounded-xl hover:bg-violet-50 hover:border-violet-300 transition-colors group"
              >
                <div className="flex items-center gap-2 mb-1">
                  <Icon name="clipboard-list" className="w-4 h-4 text-violet-600" />
                  <div className="text-xs font-semibold text-slate-500 uppercase tracking-wide">Audit Trail</div>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-sm font-medium text-slate-700">View Events</span>
                  <Icon name="chevron-right" className="w-4 h-4 text-slate-400 group-hover:text-violet-600 transition-colors" />
                </div>
              </Link>
            </div>
          </div>
        )}

        {deployment.status === 'deployed' && ['true','True','TRUE','1'].includes(String(deployment.outputs?.agentcore_observability_enabled ?? '')) && (
          <div className="card bg-sky-50/60 border-sky-200/60 mb-6 animate-fade-in">
            <h3 className="text-base font-semibold text-sky-900 mb-4 flex items-center gap-2">
              <div className="w-7 h-7 rounded-lg bg-sky-100 flex items-center justify-center">
                <svg className="w-4 h-4 text-sky-700" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M3 12h3m12 0h3M5.636 5.636l2.122 2.122m8.484 8.484l2.122 2.122M12 3v3m0 12v3M5.636 18.364l2.122-2.122m8.484-8.484l2.122-2.122" />
                </svg>
              </div>
              CloudWatch Observability
            </h3>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-4">
              {deployment.outputs?.agentcore_log_group_name && (
                <div className="p-3 bg-white border border-sky-200/60 rounded-xl">
                  <div className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-1">Log Group</div>
                  <div className="text-xs font-mono text-slate-900 break-all">{deployment.outputs.agentcore_log_group_name}</div>
                </div>
              )}
              {deployment.outputs?.use_case_id && (
                <div className="p-3 bg-white border border-sky-200/60 rounded-xl">
                  <div className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-1">Use Case</div>
                  <div className="text-xs font-mono text-slate-900 break-all">{deployment.outputs.use_case_id}</div>
                </div>
              )}
            </div>

            <div className="flex flex-wrap gap-2">
              <button
                onClick={() => setRuntimeLogsOpen(true)}
                className="text-xs px-3 py-2 rounded-lg font-semibold bg-sky-600 text-white hover:bg-sky-700 transition-colors"
              >
                View runtime logs
              </button>
              {(() => {
                const region = deployment.aws_region || 'us-east-1';
                const href = `https://${region}.console.aws.amazon.com/cloudwatch/home?region=${region}#/gen-ai-observability/agent-core/agents`;
                return (
                  <a
                    href={href}
                    target="_blank"
                    rel="noreferrer"
                    className="text-xs px-3 py-2 rounded-lg font-semibold bg-white border border-sky-200 text-sky-700 hover:bg-sky-50 transition-colors"
                  >
                    Bedrock AgentCore Observability Dashboard ↗
                  </a>
                );
              })()}
            </div>
          </div>
        )}

        {destroyError && (
          <div className="card bg-red-50 border-red-200 mb-6 animate-fade-in">
            <p className="text-red-700">{destroyError}</p>
          </div>
        )}

        {downloadError && (
          <div className="card bg-red-50 border-red-200 mb-6 animate-fade-in">
            <p className="text-red-700">{downloadError}</p>
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
          {/* Left - Details */}
          <div className="lg:col-span-2 space-y-6">
            {/* Configuration */}
            <div className="card animate-fade-in stagger-1">
              <h3 className="text-base font-semibold text-slate-900 mb-4">Configuration</h3>
              <div className="grid grid-cols-2 gap-4">
                {[
                  [
                    deployment.template_id?.startsWith('frontier-agents-') ? 'Frontier Agent' :
                    deployment.template_id?.startsWith('custom-agents-') ? 'Custom Agent' :
                    deployment.template_id?.startsWith('foundry-') ? 'FSI Foundry Use Case' :
                    'Template',
                    deployment.template_id,
                  ],
                  ['IaC Type', deployment.iac_type],
                  ['Framework', deployment.framework_id || '—'],
                  // Masked by the backend to `************`. `??` not `||`: a masked
                  // value is a MEASURED account and must not fall through to the
                  // placeholder. Only `null` — the record never resolved an account —
                  // gets the dash.
                  ['AWS Account', deployment.aws_account ?? '—'],
                  ['Region', deployment.aws_region],
                  ['Created by', deployment.created_by],
                ].map(([label, value]) => (
                  <div key={label}>
                    <div className="text-xs font-semibold text-slate-400 uppercase tracking-wide mb-1">{label}</div>
                    <div className="text-sm font-medium text-slate-900">{value}</div>
                  </div>
                ))}
              </div>
            </div>

            {/* S3 Location */}
            {deployment.s3_key && (
              <div className="card animate-fade-in stagger-2">
                <h3 className="text-base font-semibold text-slate-900 mb-4">S3 Location</h3>
                <div className="p-4 bg-slate-50 border border-slate-200/60 rounded-xl font-mono text-sm break-all text-slate-700">
                  s3://{deployment.s3_bucket}/{deployment.s3_key}
                </div>
              </div>
            )}

            {/* Status History */}
            <div className="card animate-fade-in stagger-3">
              <h3 className="text-base font-semibold text-slate-900 mb-4">Status History</h3>
              {showPipelineProgress ? (
                <PipelineVisualization
                  status={deployment.status}
                  statusHistory={deployment.status_history}
                  failedStage={deployment.failed_stage}
                  buildId={deployment.build_id}
                />
              ) : (
                <div className="border-l-2 border-slate-200 ml-3">
                  {deployment.status_history.map((entry, i) => (
                    <div key={i} className="ml-6 mb-4 relative">
                      <div className="absolute -left-[1.9rem] w-3 h-3 bg-blue-500 rounded-full border-2 border-white"></div>
                      <div className="flex items-center gap-3">
                        <StatusBadge status={entry.status as any} />
                        <span className="text-sm text-slate-500">{new Date(entry.timestamp).toLocaleString(undefined, { timeZoneName: "short" })}</span>
                      </div>
                      {entry.message && <p className="text-sm text-slate-500 mt-1">{entry.message}</p>}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Right - Quick Info */}
          <div className="lg:col-span-1">
            <div className="card bg-slate-50/50 sticky top-20 animate-fade-in stagger-1">
              <h3 className="text-base font-semibold text-slate-900 mb-4">Quick Info</h3>
              <div className="space-y-4">
                <div>
                  <div className="text-xs font-semibold text-slate-400 uppercase tracking-wide mb-2">Status</div>
                  <StatusBadge status={deployment.status} />
                </div>
                <div>
                  <div className="text-xs font-semibold text-slate-400 uppercase tracking-wide mb-2">Created</div>
                  <div className="text-sm text-slate-900">{new Date(deployment.created_at).toLocaleString(undefined, { timeZoneName: "short" })}</div>
                </div>
                <div>
                  <div className="text-xs font-semibold text-slate-400 uppercase tracking-wide mb-2">Last Updated</div>
                  <div className="text-sm text-slate-900">{new Date(deployment.updated_at).toLocaleString(undefined, { timeZoneName: "short" })}</div>
                </div>
                <div>
                  <div className="text-xs font-semibold text-slate-400 uppercase tracking-wide mb-2">Deployment ID</div>
                  <div className="text-xs text-slate-500 font-mono break-all bg-white px-3 py-2 rounded-lg border border-slate-200/60">{deployment.deployment_id}</div>
                </div>
              </div>

              {/* Action Buttons */}
              <div className="mt-6 pt-4 border-t border-slate-200 space-y-3">
                {isPipelineDeployment && (
                  <button
                    onClick={() => setLogsOpen(true)}
                    className="w-full btn-secondary text-sm py-2.5 justify-center gap-2"
                  >
                    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                    </svg>
                    View Logs
                  </button>
                )}
                {!isAppFactory && (deployment.status === 'deployed' || deployment.status === 'failed') && (
                  <button
                    onClick={handleRedeploy}
                    disabled={redeploying}
                    className="w-full text-sm font-semibold px-4 py-2.5 rounded-xl bg-blue-50 text-blue-700 border border-blue-200 hover:bg-blue-100 transition-all duration-200 disabled:opacity-50 flex items-center justify-center gap-2"
                  >
                    {redeploying ? (
                      <LoadingSpinner size="sm" />
                    ) : (
                      <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                      </svg>
                    )}
                    {redeploying ? 'Redeploying...' : 'Redeploy'}
                  </button>
                )}
                {!isAppFactory && redeployError && (
                  <p className="text-xs text-red-600 mt-1">{redeployError}</p>
                )}
                {!isAppFactory && (deployment.status === 'deployed' || deployment.status === 'failed') && (
                  <button
                    onClick={handleDestroy}
                    disabled={destroying}
                    className="w-full text-sm font-semibold px-4 py-2.5 rounded-xl bg-red-50 text-red-700 border border-red-200 hover:bg-red-100 transition-all duration-200 disabled:opacity-50 flex items-center justify-center gap-2"
                  >
                    {destroying ? (
                      <LoadingSpinner size="sm" />
                    ) : (
                      <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                      </svg>
                    )}
                    {destroying ? 'Destroying...' : 'Destroy'}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>

      {id && <LogsViewer deploymentId={id} isOpen={logsOpen} onClose={() => setLogsOpen(false)} source="build" />}
      {id && <LogsViewer deploymentId={id} isOpen={runtimeLogsOpen} onClose={() => setRuntimeLogsOpen(false)} source="runtime" />}
      {testDrawerOpen && (
        <TestDeploymentDrawer
          deployment={deployment}
          useCase={useCase}
          onClose={() => setTestDrawerOpen(false)}
        />
      )}
    </div>
  );
}
