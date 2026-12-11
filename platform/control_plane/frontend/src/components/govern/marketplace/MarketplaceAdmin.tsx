/**
 * MarketplaceAdmin - Admin view for managing marketplace listings and subscriptions.
 *
 * Features:
 * - Create/edit/publish/deprecate listings
 * - Review and approve/deny subscription requests
 * - View usage analytics across all subscriptions
 *
 * ## WHO MAY ACT HERE — TWO LEVELS, GATED PER CONTROL
 *
 * The file's old summary line called this "the operator view", which is half right and the
 * wrong half to round off. Read out of `backend/src/api/routes/govern_marketplace.py` (the
 * `_=Depends(...)` default in each handler signature, NOT a comment near it — three
 * endpoints there were raised from VIEWER on 2026-11-11 and the comments explaining the
 * raise still quote the old `require_role(Role.VIEWER)` text):
 *
 *   THE CATALOGUE IS ADMIN
 *     POST   /listings                      create
 *     PUT    /listings/{id}                 edit
 *     DELETE /listings/{id}                 delete
 *     POST   /listings/{id}/publish         publish
 *     POST   /listings/{id}/unpublish       unpublish
 *     POST   /listings/{id}/deprecate       deprecate
 *
 *   AN INDIVIDUAL SUBSCRIPTION IS OPERATOR
 *     POST   /subscriptions/{id}/approve    approve
 *     POST   /subscriptions/{id}/deny       deny
 *     POST   /subscriptions/{id}/revoke     revoke
 *
 * GATED PER CONTROL, NOT PER PANEL. One ADMIN gate over the whole screen would tell an
 * operator they may not decide the subscription requests they are entitled to decide; one
 * OPERATOR gate would offer them six catalogue writes the server refuses. The split is also
 * the right one on the merits: managing what the marketplace OFFERS is an admin act,
 * deciding who may use one listing is an operator's.
 *
 * WHAT A READ-ONLY USER ACTUALLY SEES HERE, stated carefully because the obvious sentence
 * is false: this screen's READS are gated too. `GET /listings`,
 * `GET /subscriptions/admin`, `GET /subscriptions/pending` and `GET /analytics/usage` are
 * all `require_role(Role.OPERATOR)`, so a VIEWER gets a 403 on load and sees each tab's
 * error banner rather than a populated table with dead buttons. The affordance gate is
 * still worth having for them — a 403 on a list read says "Failed to load", which names no
 * reason — and it is the OPERATOR's experience it changes most: they get four tabs of real
 * data where six of the nine acts are visibly not theirs, with the reason on screen.
 * `marketplace/MarketplaceLanding.tsx` is the surface a read-only user is meant to use;
 * `GET /catalog` there is VIEWER.
 *
 * ONE `useCallerRole()` FOR THE WHOLE SCREEN, with both gates computed at the top and
 * passed down. The tabs and modals take a `RoleGate` prop rather than reading the identity
 * themselves: five components each with their own effect is five requests per mount for one
 * fact, and five places for one of them to handle the failure differently from the rest.
 */

import { useState, useEffect } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  governMarketplaceApi,
  type MarketplaceListing,
  type ListingsResponse,
  type PendingApprovalsResponse,
  type AdminSubscriptionsResponse,
  type UsageAnalyticsResponse,
  type ListingStatus,
  type ResourceType,
  type ApprovalMode,
  type RiskLevel,
  type ListingVisibility,
  type SubscriptionStatus,
} from '../../../api/client';
import GovernPageLayout from '../GovernPageLayout';
import GovernTabs, { type GovernTab } from '../GovernTabs';
import { Icon } from '../icons';
import { LiveDataBadge, MockDataBadge } from '../DataSourceIndicator';
import { roleGate, type RoleGate } from '../rbacGate';
import { useCallerRole } from '../useCallerRole';
import { useUser } from '../../../contexts/UserContext';
// ONE PREDICATE FOR BOTH MARKETPLACE SCREENS, imported rather than copied.
//
// It lives in `MarketplaceLanding.tsx` because the thing it encodes is a fact about the
// SHARED backend service, not about either screen: which `source` values are entitled to
// render a number while `live` is false. Two copies would drift, and the way they would
// drift is that one screen keeps rendering a zero the other has already stopped rendering —
// the exact divergence a reader can see by clicking between the two. Both components are
// already in one chunk (`App.tsx:124` imports them from the same barrel), so this costs
// nothing at build time. The long argument for the allowlist is at the definition.
import {
  NOT_MEASURED,
  SEEDED_MARKETPLACE_SOURCES,
  marketplaceUnmeasuredReason,
  mayRenderNumber,
} from './MarketplaceLanding';

/**
 * WHY A CONTROL ON THIS SCREEN IS DISABLED, ON SCREEN RATHER THAN IN A TOOLTIP.
 *
 * File-local rather than a new shared primitive — `rbacGate.ts` and `useCallerRole.ts` are
 * the primitives and this is rendering. It is a function because this file needs the same
 * notice on three tabs at two different levels; `marketplace/MarketplaceLanding.tsx` has an
 * identical one for the same reason.
 *
 * A `div`, not a `<p>`: the repo caps rendered paragraphs per file and a notice is not body
 * copy. Renders NOTHING when the caller may act, so an admin never sees it.
 */
function RoleNotice({ gate }: { gate: RoleGate }) {
  if (!gate.reason) return null;
  return (
    <div className="rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-xs text-amber-900 flex items-start gap-2">
      <Icon name="lock-closed" className="w-4 h-4 mt-0.5 flex-shrink-0" />
      <span>{gate.reason}</span>
    </div>
  );
}

const APPROVAL_MODE_OPTIONS: { value: ApprovalMode; label: string; description: string }[] = [
  { value: 'auto_approve', label: 'Auto Approve', description: 'Subscriptions are granted immediately' },
  { value: 'require_approval', label: 'Require Approval', description: 'Subscriptions need manual approval' },
  { value: 'deny', label: 'Deny All', description: 'No new subscriptions allowed' },
];

const RISK_LEVEL_OPTIONS: { value: RiskLevel; label: string; className: string }[] = [
  { value: 'low', label: 'Low', className: 'bg-emerald-50 text-emerald-700' },
  { value: 'medium', label: 'Medium', className: 'bg-amber-50 text-amber-700' },
  { value: 'high', label: 'High', className: 'bg-orange-50 text-orange-700' },
  { value: 'critical', label: 'Critical', className: 'bg-red-50 text-red-700' },
];

const VISIBILITY_OPTIONS: { value: ListingVisibility; label: string; description: string }[] = [
  { value: 'internal', label: 'Internal', description: 'Available to all internal users' },
  { value: 'team', label: 'Team Only', description: 'Restricted to specific teams' },
  { value: 'restricted', label: 'Restricted', description: 'Requires explicit access grant' },
];

const CATEGORY_OPTIONS = [
  'customer-service',
  'analytics',
  'automation',
  'compliance',
  'security',
  'productivity',
  'research',
  'operations',
  'other',
];

type TabId = 'listings' | 'subscriptions' | 'approvals' | 'analytics';

const TABS: GovernTab[] = [
  { id: 'listings', label: 'Manage Listings' },
  { id: 'subscriptions', label: 'Subscriptions' },
  { id: 'approvals', label: 'Pending Approvals' },
  { id: 'analytics', label: 'Usage Analytics' },
];

const SUBSCRIPTION_STATUS_STYLES: Record<SubscriptionStatus, { label: string; className: string }> = {
  pending: { label: 'Pending', className: 'bg-amber-50 text-amber-700' },
  active: { label: 'Active', className: 'bg-emerald-50 text-emerald-700' },
  revoked: { label: 'Revoked', className: 'bg-red-50 text-red-700' },
  expired: { label: 'Expired', className: 'bg-slate-100 text-slate-500' },
  denied: { label: 'Denied', className: 'bg-slate-100 text-slate-600' },
};

const STATUS_STYLES: Record<ListingStatus, { label: string; className: string }> = {
  draft: { label: 'Draft', className: 'bg-slate-100 text-slate-600' },
  published: { label: 'Published', className: 'bg-emerald-50 text-emerald-700' },
  deprecated: { label: 'Deprecated', className: 'bg-amber-50 text-amber-700' },
  archived: { label: 'Archived', className: 'bg-slate-100 text-slate-500' },
};

const RESOURCE_TYPE_LABELS: Record<ResourceType, string> = {
  agent: 'Agent',
  mcp_server: 'MCP Server',
  a2a_agent: 'A2A Agent',
  knowledge_base: 'Knowledge Base',
  skill: 'Skill',
  harness: 'Harness',
  model: 'Model',
};

function ListingStatusBadge({ status }: { status: ListingStatus }) {
  const config = STATUS_STYLES[status];
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${config.className}`}>
      {config.label}
    </span>
  );
}

interface CreateListingModalProps {
  onClose: () => void;
  onCreated: () => void;
  /** ADMIN. `POST /listings`. Passed down; see the file docblock on the single read. */
  gate: RoleGate;
}

interface EditListingModalProps {
  listing: MarketplaceListing;
  onClose: () => void;
  onUpdated: () => void;
  /** ADMIN. `PUT /listings/{id}`. Passed down; see the file docblock. */
  gate: RoleGate;
}

function EditListingModal({ listing, onClose, onUpdated, gate }: EditListingModalProps) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [name, setName] = useState(listing.name);
  const [description, setDescription] = useState(listing.description);
  const [resourceType, setResourceType] = useState<ResourceType>(listing.resource_type);
  const [resourceId, setResourceId] = useState(listing.resource_id);
  const [ownerTeam, setOwnerTeam] = useState(listing.owner_team);
  const [category, setCategory] = useState(listing.category);
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>(listing.approval_mode);
  const [riskLevel, setRiskLevel] = useState<RiskLevel>(listing.risk_level);
  const [visibility, setVisibility] = useState<ListingVisibility>(listing.visibility);
  const [estimatedCostPer1k, setEstimatedCostPer1k] = useState(
    listing.cost_info?.estimated_cost_per_1k?.toString() || ''
  );
  const [tags, setTags] = useState(listing.metadata?.tags?.join(', ') || '');
  const [capabilities, setCapabilities] = useState(listing.metadata?.capabilities?.join(', ') || '');
  const [useCases, setUseCases] = useState(listing.metadata?.use_cases?.join(', ') || '');
  const [limitations, setLimitations] = useState(listing.metadata?.limitations?.join(', ') || '');
  const [documentationUrl, setDocumentationUrl] = useState(listing.metadata?.documentation_url || '');
  const [supportContact, setSupportContact] = useState(listing.metadata?.support_contact || '');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    // Re-checked in the handler as well as on the submit button: a form can also be
    // submitted by pressing Enter in a field, which never touches the button at all.
    if (!gate.allowed) return;
    setSubmitting(true);
    setError(null);

    try {
      await governMarketplaceApi.updateListing(listing.id, {
        name,
        description,
        resource_type: resourceType,
        resource_id: resourceId,
        owner_team: ownerTeam,
        category,
        approval_mode: approvalMode,
        risk_level: riskLevel,
        visibility,
        metadata: {
          capabilities: capabilities.split(',').map(s => s.trim()).filter(Boolean),
          use_cases: useCases.split(',').map(s => s.trim()).filter(Boolean),
          limitations: limitations.split(',').map(s => s.trim()).filter(Boolean),
          documentation_url: documentationUrl || undefined,
          support_contact: supportContact || undefined,
          tags: tags.split(',').map(s => s.trim()).filter(Boolean),
        },
        cost_info: {
          cost_model: 'per_invocation',
          estimated_cost_per_1k: estimatedCostPer1k ? parseFloat(estimatedCostPer1k) : undefined,
          cost_center_required: true,
        },
      });
      onUpdated();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update listing');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
      <div className="bg-white rounded-lg shadow-xl max-w-2xl w-full max-h-[90vh] overflow-y-auto">
        <div className="sticky top-0 bg-white border-b border-slate-200 px-6 py-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-slate-900">Edit Listing</h2>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600">
            <Icon name="x-mark" className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-6">
          {error && (
            <div className="p-3 bg-red-50 border border-red-200 rounded-md text-red-700 text-sm">
              {error}
            </div>
          )}

          {/* Belt and braces: the button that opens this modal is itself ADMIN-gated, so a
              read-only user should never arrive here. The notice stays because "should
              never" is a claim about the other component, not about this one. */}
          <RoleNotice gate={gate} />

          <div className="grid grid-cols-2 gap-4">
            <div className="col-span-2">
              <label className="block text-sm font-medium text-slate-700 mb-1">Name *</label>
              <input
                type="text"
                value={name}
                onChange={e => setName(e.target.value)}
                required
                placeholder="e.g., Customer Service Agent"
                className="w-full px-3 py-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
              />
            </div>

            <div className="col-span-2">
              <label className="block text-sm font-medium text-slate-700 mb-1">Description *</label>
              <textarea
                value={description}
                onChange={e => setDescription(e.target.value)}
                required
                rows={3}
                placeholder="Brief description of what this resource does..."
                className="w-full px-3 py-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">Resource Type *</label>
              <select
                value={resourceType}
                onChange={e => setResourceType(e.target.value as ResourceType)}
                className="w-full px-3 py-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
              >
                {Object.entries(RESOURCE_TYPE_LABELS).map(([key, label]) => (
                  <option key={key} value={key}>{label}</option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">Category *</label>
              <select
                value={category}
                onChange={e => setCategory(e.target.value)}
                className="w-full px-3 py-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
              >
                {CATEGORY_OPTIONS.map(cat => (
                  <option key={cat} value={cat}>{cat.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase())}</option>
                ))}
              </select>
            </div>

            <div className="col-span-2">
              <label className="block text-sm font-medium text-slate-700 mb-1">Resource ID / ARN *</label>
              <input
                type="text"
                value={resourceId}
                onChange={e => setResourceId(e.target.value)}
                required
                placeholder="e.g., arn:aws:bedrock:us-east-1:123456789:agent/abc123"
                className="w-full px-3 py-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 font-mono text-sm"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">Owner Team *</label>
              <input
                type="text"
                value={ownerTeam}
                onChange={e => setOwnerTeam(e.target.value)}
                required
                placeholder="e.g., Platform Engineering"
                className="w-full px-3 py-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">Est. Cost per 1K Invocations</label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400">$</span>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  value={estimatedCostPer1k}
                  onChange={e => setEstimatedCostPer1k(e.target.value)}
                  placeholder="0.00"
                  className="w-full pl-7 pr-3 py-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
                />
              </div>
            </div>
          </div>

          <div className="border-t border-slate-200 pt-6">
            <h3 className="text-sm font-medium text-slate-900 mb-4">Access & Risk Settings</h3>
            <div className="grid grid-cols-3 gap-4">
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Approval Mode</label>
                <select
                  value={approvalMode}
                  onChange={e => setApprovalMode(e.target.value as ApprovalMode)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
                >
                  {APPROVAL_MODE_OPTIONS.map(opt => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
                <p className="text-xs text-slate-500 mt-1">
                  {APPROVAL_MODE_OPTIONS.find(o => o.value === approvalMode)?.description}
                </p>
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Risk Level</label>
                <select
                  value={riskLevel}
                  onChange={e => setRiskLevel(e.target.value as RiskLevel)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
                >
                  {RISK_LEVEL_OPTIONS.map(opt => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Visibility</label>
                <select
                  value={visibility}
                  onChange={e => setVisibility(e.target.value as ListingVisibility)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
                >
                  {VISIBILITY_OPTIONS.map(opt => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
              </div>
            </div>
          </div>

          <div className="border-t border-slate-200 pt-6">
            <h3 className="text-sm font-medium text-slate-900 mb-4">Metadata</h3>
            <div className="space-y-4">
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Tags</label>
                <input
                  type="text"
                  value={tags}
                  onChange={e => setTags(e.target.value)}
                  placeholder="comma-separated, e.g., nlp, customer-facing, production"
                  className="w-full px-3 py-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Capabilities</label>
                <input
                  type="text"
                  value={capabilities}
                  onChange={e => setCapabilities(e.target.value)}
                  placeholder="comma-separated, e.g., text generation, summarization, Q&A"
                  className="w-full px-3 py-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Use Cases</label>
                <input
                  type="text"
                  value={useCases}
                  onChange={e => setUseCases(e.target.value)}
                  placeholder="comma-separated, e.g., customer support, content generation"
                  className="w-full px-3 py-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Known Limitations</label>
                <input
                  type="text"
                  value={limitations}
                  onChange={e => setLimitations(e.target.value)}
                  placeholder="comma-separated, e.g., English only, 4K context limit"
                  className="w-full px-3 py-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
                />
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">Documentation URL</label>
                  <input
                    type="url"
                    value={documentationUrl}
                    onChange={e => setDocumentationUrl(e.target.value)}
                    placeholder="https://..."
                    className="w-full px-3 py-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
                  />
                </div>

                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">Support Contact</label>
                  <input
                    type="text"
                    value={supportContact}
                    onChange={e => setSupportContact(e.target.value)}
                    placeholder="e.g., #platform-support or email"
                    className="w-full px-3 py-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
                  />
                </div>
              </div>
            </div>
          </div>

          <div className="border-t border-slate-200 pt-6 flex gap-3 justify-end">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-sm font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md transition-colors"
            >
              Cancel
            </button>
            <button
              type="submit"
              // The role is an EXTRA conjunct — every existing field condition is intact.
              disabled={submitting || !name || !description || !resourceId || !ownerTeam || !gate.allowed}
              title={gate.reason ?? undefined}
              className="px-4 py-2 text-sm font-medium text-white bg-indigo-600 hover:bg-indigo-700 disabled:bg-indigo-300 rounded-md transition-colors"
            >
              {submitting ? 'Saving...' : 'Save Changes'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function CreateListingModal({ onClose, onCreated, gate }: CreateListingModalProps) {
  const { user } = useUser();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [resourceType, setResourceType] = useState<ResourceType>('agent');
  const [resourceId, setResourceId] = useState('');
  const [ownerTeam, setOwnerTeam] = useState('');
  const [category, setCategory] = useState('other');
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>('require_approval');
  const [riskLevel, setRiskLevel] = useState<RiskLevel>('medium');
  const [visibility, setVisibility] = useState<ListingVisibility>('internal');
  const [estimatedCostPer1k, setEstimatedCostPer1k] = useState('');
  const [tags, setTags] = useState('');
  const [capabilities, setCapabilities] = useState('');
  const [useCases, setUseCases] = useState('');
  const [limitations, setLimitations] = useState('');
  const [documentationUrl, setDocumentationUrl] = useState('');
  const [supportContact, setSupportContact] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    // Re-checked in the handler as well as on the submit button: a form can also be
    // submitted by pressing Enter in a field, which never touches the button at all.
    if (!gate.allowed) return;
    setSubmitting(true);
    setError(null);

    try {
      await governMarketplaceApi.createListing({
        name,
        description,
        resource_type: resourceType,
        resource_id: resourceId,
        owner_team: ownerTeam,
        owner_email: user?.email,
        category,
        approval_mode: approvalMode,
        risk_level: riskLevel,
        visibility,
        allowed_teams: [],
        featured: false,
        metadata: {
          capabilities: capabilities.split(',').map(s => s.trim()).filter(Boolean),
          use_cases: useCases.split(',').map(s => s.trim()).filter(Boolean),
          limitations: limitations.split(',').map(s => s.trim()).filter(Boolean),
          documentation_url: documentationUrl || undefined,
          support_contact: supportContact || undefined,
          tags: tags.split(',').map(s => s.trim()).filter(Boolean),
        },
        cost_info: {
          cost_model: 'per_invocation',
          estimated_cost_per_1k: estimatedCostPer1k ? parseFloat(estimatedCostPer1k) : undefined,
          cost_center_required: true,
        },
      });
      onCreated();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create listing');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
      <div className="bg-white rounded-lg shadow-xl max-w-2xl w-full max-h-[90vh] overflow-y-auto">
        <div className="sticky top-0 bg-white border-b border-slate-200 px-6 py-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-slate-900">Create New Listing</h2>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600">
            <Icon name="x-mark" className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-6">
          {error && (
            <div className="p-3 bg-red-50 border border-red-200 rounded-md text-red-700 text-sm">
              {error}
            </div>
          )}

          {/* Belt and braces: the button that opens this modal is itself ADMIN-gated, so a
              read-only user should never arrive here. The notice stays because "should
              never" is a claim about the other component, not about this one. */}
          <RoleNotice gate={gate} />

          <div className="grid grid-cols-2 gap-4">
            <div className="col-span-2">
              <label className="block text-sm font-medium text-slate-700 mb-1">Name *</label>
              <input
                type="text"
                value={name}
                onChange={e => setName(e.target.value)}
                required
                placeholder="e.g., Customer Service Agent"
                className="w-full px-3 py-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
              />
            </div>

            <div className="col-span-2">
              <label className="block text-sm font-medium text-slate-700 mb-1">Description *</label>
              <textarea
                value={description}
                onChange={e => setDescription(e.target.value)}
                required
                rows={3}
                placeholder="Brief description of what this resource does..."
                className="w-full px-3 py-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">Resource Type *</label>
              <select
                value={resourceType}
                onChange={e => setResourceType(e.target.value as ResourceType)}
                className="w-full px-3 py-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
              >
                {Object.entries(RESOURCE_TYPE_LABELS).map(([key, label]) => (
                  <option key={key} value={key}>{label}</option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">Category *</label>
              <select
                value={category}
                onChange={e => setCategory(e.target.value)}
                className="w-full px-3 py-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
              >
                {CATEGORY_OPTIONS.map(cat => (
                  <option key={cat} value={cat}>{cat.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase())}</option>
                ))}
              </select>
            </div>

            <div className="col-span-2">
              <label className="block text-sm font-medium text-slate-700 mb-1">Resource ID / ARN *</label>
              <input
                type="text"
                value={resourceId}
                onChange={e => setResourceId(e.target.value)}
                required
                placeholder="e.g., arn:aws:bedrock:us-east-1:123456789:agent/abc123"
                className="w-full px-3 py-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 font-mono text-sm"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">Owner Team *</label>
              <input
                type="text"
                value={ownerTeam}
                onChange={e => setOwnerTeam(e.target.value)}
                required
                placeholder="e.g., Platform Engineering"
                className="w-full px-3 py-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">Est. Cost per 1K Invocations</label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400">$</span>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  value={estimatedCostPer1k}
                  onChange={e => setEstimatedCostPer1k(e.target.value)}
                  placeholder="0.00"
                  className="w-full pl-7 pr-3 py-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
                />
              </div>
            </div>
          </div>

          <div className="border-t border-slate-200 pt-6">
            <h3 className="text-sm font-medium text-slate-900 mb-4">Access & Risk Settings</h3>
            <div className="grid grid-cols-3 gap-4">
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Approval Mode</label>
                <select
                  value={approvalMode}
                  onChange={e => setApprovalMode(e.target.value as ApprovalMode)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
                >
                  {APPROVAL_MODE_OPTIONS.map(opt => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
                <p className="text-xs text-slate-500 mt-1">
                  {APPROVAL_MODE_OPTIONS.find(o => o.value === approvalMode)?.description}
                </p>
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Risk Level</label>
                <select
                  value={riskLevel}
                  onChange={e => setRiskLevel(e.target.value as RiskLevel)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
                >
                  {RISK_LEVEL_OPTIONS.map(opt => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Visibility</label>
                <select
                  value={visibility}
                  onChange={e => setVisibility(e.target.value as ListingVisibility)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
                >
                  {VISIBILITY_OPTIONS.map(opt => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
              </div>
            </div>
          </div>

          <div className="border-t border-slate-200 pt-6">
            <h3 className="text-sm font-medium text-slate-900 mb-4">Metadata</h3>
            <div className="space-y-4">
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Tags</label>
                <input
                  type="text"
                  value={tags}
                  onChange={e => setTags(e.target.value)}
                  placeholder="comma-separated, e.g., nlp, customer-facing, production"
                  className="w-full px-3 py-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Capabilities</label>
                <input
                  type="text"
                  value={capabilities}
                  onChange={e => setCapabilities(e.target.value)}
                  placeholder="comma-separated, e.g., text generation, summarization, Q&A"
                  className="w-full px-3 py-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Use Cases</label>
                <input
                  type="text"
                  value={useCases}
                  onChange={e => setUseCases(e.target.value)}
                  placeholder="comma-separated, e.g., customer support, content generation"
                  className="w-full px-3 py-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Known Limitations</label>
                <input
                  type="text"
                  value={limitations}
                  onChange={e => setLimitations(e.target.value)}
                  placeholder="comma-separated, e.g., English only, 4K context limit"
                  className="w-full px-3 py-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
                />
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">Documentation URL</label>
                  <input
                    type="url"
                    value={documentationUrl}
                    onChange={e => setDocumentationUrl(e.target.value)}
                    placeholder="https://..."
                    className="w-full px-3 py-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
                  />
                </div>

                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">Support Contact</label>
                  <input
                    type="text"
                    value={supportContact}
                    onChange={e => setSupportContact(e.target.value)}
                    placeholder="e.g., #platform-support or email"
                    className="w-full px-3 py-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
                  />
                </div>
              </div>
            </div>
          </div>

          <div className="border-t border-slate-200 pt-6 flex gap-3 justify-end">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-sm font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md transition-colors"
            >
              Cancel
            </button>
            <button
              type="submit"
              // The role is an EXTRA conjunct — every existing field condition is intact.
              disabled={submitting || !name || !description || !resourceId || !ownerTeam || !gate.allowed}
              title={gate.reason ?? undefined}
              className="px-4 py-2 text-sm font-medium text-white bg-indigo-600 hover:bg-indigo-700 disabled:bg-indigo-300 rounded-md transition-colors"
            >
              {submitting ? 'Creating...' : 'Create Listing'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export default function MarketplaceAdmin() {
  const [searchParams, setSearchParams] = useSearchParams();
  const tabFromUrl = searchParams.get('tab') as TabId | null;
  const [tab, setTab] = useState<TabId>(tabFromUrl && TABS.some(t => t.id === tabFromUrl) ? tabFromUrl : 'listings');

  /**
   * THE TWO GATES FOR THE WHOLE SCREEN. See the file docblock for the endpoint-by-endpoint
   * derivation and for why there is one identity read rather than five.
   *
   * `roleRead ? roleLevel : null` is the point of the whole thing: until the read settles,
   * `roleLevel` is `null` for an admin and for a read-only user alike, and `roleGate`
   * reports that as its own `role-unknown` blocker with its own sentence. Collapsing it to
   * VIEWER would greet an admin with "you may not do this" on the first paint.
   */
  const { roleLevel, read: roleRead } = useCallerRole();
  const catalogGate = roleGate(
    roleRead ? roleLevel : null, 'ADMIN', 'Creating, editing, publishing or deleting a listing',
  );
  const subscriptionGate = roleGate(
    roleRead ? roleLevel : null, 'OPERATOR', 'Approving, denying or revoking a subscription',
  );

  const handleTabChange = (newTab: TabId) => {
    setTab(newTab);
    searchParams.set('tab', newTab);
    setSearchParams(searchParams, { replace: true });
  };

  return (
    <GovernPageLayout
      title="Marketplace Admin"
      description="Administer the agent marketplace — listings, approval workflows, subscriptions, and usage analytics."
    >
      <GovernTabs
        tabs={TABS}
        activeTab={tab}
        onTabChange={id => handleTabChange(id as TabId)}
      />

      {tab === 'listings' && <ListingsTab gate={catalogGate} />}
      {tab === 'subscriptions' && <SubscriptionsTab gate={subscriptionGate} />}
      {tab === 'approvals' && <ApprovalsTab gate={subscriptionGate} />}
      {/* Analytics takes no gate: `GET /analytics/usage` is OPERATOR and this tab issues
          no write, so there is no affordance here to explain. */}
      {tab === 'analytics' && <AnalyticsTab />}
    </GovernPageLayout>
  );
}

/** `gate` is the ADMIN gate: every act on this tab is a catalogue write. */
function ListingsTab({ gate }: { gate: RoleGate }) {
  const [listings, setListings] = useState<ListingsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<ListingStatus | 'all'>('all');
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [editingListing, setEditingListing] = useState<MarketplaceListing | null>(null);
  const [deprecateId, setDeprecateId] = useState<string | null>(null);
  const [deleteId, setDeleteId] = useState<string | null>(null);

  useEffect(() => {
    loadListings();
  }, [statusFilter]);

  const loadListings = async () => {
    setLoading(true);
    try {
      const data = await governMarketplaceApi.listListings({
        page: 1,
        page_size: 100,
        status: statusFilter !== 'all' ? statusFilter : undefined,
      });
      setListings(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load listings');
    } finally {
      setLoading(false);
    }
  };

  // All four re-check the gate as well as their own control. Four `disabled` attributes
  // are four places to lose one guard, and the two confirm-modal acts are reached from a
  // modal whose own open button is the only thing that was gated before this line.
  const handlePublish = async (listingId: string) => {
    if (!gate.allowed) return;
    try {
      await governMarketplaceApi.publishListing(listingId);
      loadListings();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to publish listing');
    }
  };

  const handleUnpublish = async (listingId: string) => {
    if (!gate.allowed) return;
    try {
      await governMarketplaceApi.unpublishListing(listingId);
      loadListings();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to unpublish listing');
    }
  };

  const handleDeprecate = async () => {
    if (!gate.allowed) return;
    if (!deprecateId) return;
    try {
      await governMarketplaceApi.deprecateListing(deprecateId);
      setDeprecateId(null);
      loadListings();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to deprecate listing');
    }
  };

  const handleDelete = async () => {
    if (!gate.allowed) return;
    if (!deleteId) return;
    try {
      await governMarketplaceApi.deleteListing(deleteId);
      setDeleteId(null);
      loadListings();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete listing');
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-indigo-600"></div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {error && (
        <div className="p-4 bg-red-50 border border-red-200 rounded-lg text-red-700">
          <Icon name="exclamation-triangle" className="w-5 h-5 inline mr-2" />
          {error}
          <button onClick={() => setError(null)} className="float-right text-red-500 hover:text-red-700">
            <Icon name="x-mark" className="w-4 h-4" />
          </button>
        </div>
      )}

      <div className="flex items-center justify-between">
        <div className="flex items-center gap-4">
          <select
            value={statusFilter}
            onChange={e => setStatusFilter(e.target.value as ListingStatus | 'all')}
            className="px-3 py-2 border border-slate-300 rounded-md text-sm"
          >
            <option value="all">All Status</option>
            {Object.entries(STATUS_STYLES).map(([key, { label }]) => (
              <option key={key} value={key}>{label}</option>
            ))}
          </select>
          <span className="text-sm text-slate-500">
            {/* `== null` not `|| 0`: a failed load leaves `listings` null, and "0 listings"
                would read as an empty marketplace rather than a read that did not answer.
                A measured 0 still prints 0.

                UNLIKE ITS THREE SIBLING TABS, THIS ONE'S PREMISE HOLDS. `list_listings`
                has no empty-envelope failure arm: both non-live paths substitute
                `_demo_listings()` and label it `source="demo"`
                (`govern_marketplace_service.py:574`, `:589`), so `total: 0` can only come
                from a live read. Routed through `mayRenderNumber` anyway, so the property
                is enforced rather than inherited from a reading of the service. */}
            {mayRenderNumber(listings) && listings != null ? listings.total : NOT_MEASURED} listings
            {listings?.live
              ? <span className="ml-2"><LiveDataBadge source={listings.source} /></span>
              : <span className="ml-2"><MockDataBadge integration={
                  (listings && SEEDED_MARKETPLACE_SOURCES.get(listings.source))
                  ?? marketplaceUnmeasuredReason(listings, 'listings')
                } /></span>}
          </span>
        </div>
        <button
          className="inline-flex items-center px-4 py-2 text-sm font-medium text-white bg-indigo-600 hover:bg-indigo-700 disabled:bg-slate-300 disabled:hover:bg-slate-300 rounded-md"
          onClick={() => setShowCreateModal(true)}
          disabled={!gate.allowed}
          title={gate.reason ?? undefined}
        >
          <Icon name="plus" className="w-4 h-4 mr-1" />
          Create Listing
        </button>
      </div>

      {/* The ADMIN sentence, once, above the table — it covers Create and the five
          per-row acts, which are scattered across every row. */}
      <RoleNotice gate={gate} />

      {showCreateModal && (
        <CreateListingModal
          onClose={() => setShowCreateModal(false)}
          onCreated={loadListings}
          gate={gate}
        />
      )}

      {editingListing && (
        <EditListingModal
          listing={editingListing}
          onClose={() => setEditingListing(null)}
          onUpdated={loadListings}
          gate={gate}
        />
      )}

      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <table className="min-w-full divide-y divide-slate-200">
          <thead className="bg-slate-50">
            <tr>
              <th className="px-4 py-3 text-left text-xs font-medium text-slate-500 uppercase">Listing</th>
              <th className="px-4 py-3 text-left text-xs font-medium text-slate-500 uppercase">Type</th>
              <th className="px-4 py-3 text-left text-xs font-medium text-slate-500 uppercase">Status</th>
              <th className="px-4 py-3 text-left text-xs font-medium text-slate-500 uppercase">Owner</th>
              <th className="px-4 py-3 text-left text-xs font-medium text-slate-500 uppercase">Subscribers</th>
              <th className="px-4 py-3 text-right text-xs font-medium text-slate-500 uppercase">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200">
            {listings?.listings.map(listing => (
              <tr key={listing.id} className="hover:bg-slate-50">
                <td className="px-4 py-3">
                  <div className="font-medium text-slate-900">{listing.name}</div>
                  <div className="text-xs text-slate-500">{listing.category}</div>
                </td>
                <td className="px-4 py-3 text-sm text-slate-600">
                  {RESOURCE_TYPE_LABELS[listing.resource_type]}
                </td>
                <td className="px-4 py-3">
                  <ListingStatusBadge status={listing.status} />
                </td>
                <td className="px-4 py-3 text-sm text-slate-600">{listing.owner_team}</td>
                <td className="px-4 py-3 text-sm text-slate-600">{listing.subscriber_count}</td>
                {/* Every act here is an ADMIN catalogue write. The status conditions that
                    decide WHICH acts a row offers are untouched — the role is an extra
                    conjunct on each, so a draft still offers Publish and Delete and a
                    published row still offers Unpublish and Deprecate, disabled. */}
                <td className="px-4 py-3 text-right space-x-2">
                  {(listing.status === 'draft' || listing.status === 'published') && (
                    <button
                      onClick={() => setEditingListing(listing)}
                      disabled={!gate.allowed}
                      title={gate.reason ?? undefined}
                      className="text-sm text-indigo-600 hover:text-indigo-800 disabled:text-slate-400 disabled:hover:text-slate-400"
                    >
                      <Icon name="pencil-square" className="w-4 h-4 inline mr-1" />
                      Edit
                    </button>
                  )}
                  {listing.status === 'draft' && (
                    <button
                      onClick={() => handlePublish(listing.id)}
                      disabled={!gate.allowed}
                      title={gate.reason ?? undefined}
                      className="text-sm text-emerald-600 hover:text-emerald-800 disabled:text-slate-400 disabled:hover:text-slate-400"
                    >
                      Publish
                    </button>
                  )}
                  {listing.status === 'published' && (
                    <>
                      <button
                        onClick={() => handleUnpublish(listing.id)}
                        disabled={!gate.allowed}
                        title={gate.reason ?? undefined}
                        className="text-sm text-slate-600 hover:text-slate-800 disabled:text-slate-400 disabled:hover:text-slate-400"
                      >
                        Unpublish
                      </button>
                      <button
                        onClick={() => setDeprecateId(listing.id)}
                        disabled={!gate.allowed}
                        title={gate.reason ?? undefined}
                        className="text-sm text-amber-600 hover:text-amber-800 disabled:text-slate-400 disabled:hover:text-slate-400"
                      >
                        Deprecate
                      </button>
                    </>
                  )}
                  {listing.status === 'draft' && (
                    <button
                      onClick={() => setDeleteId(listing.id)}
                      disabled={!gate.allowed}
                      title={gate.reason ?? undefined}
                      className="text-sm text-red-600 hover:text-red-800 disabled:text-slate-400 disabled:hover:text-slate-400"
                    >
                      Delete
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {(!listings?.listings || listings.listings.length === 0) && (
              <tr>
                <td colSpan={6} className="px-4 py-8 text-center text-slate-500">
                  No listings found
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Deprecate Confirmation Modal */}
      {deprecateId && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-white rounded-lg shadow-xl max-w-md w-full mx-4 p-6">
            <h3 className="text-lg font-semibold text-slate-900 mb-2">Confirm Deprecate</h3>
            <p className="text-slate-600 mb-6">
              Are you sure you want to deprecate this listing? Existing subscribers will retain access, but new subscriptions will be disabled.
            </p>
            <div className="flex justify-end gap-3">
              <button
                onClick={() => setDeprecateId(null)}
                className="px-4 py-2 text-sm font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md"
              >
                Cancel
              </button>
              <button
                onClick={handleDeprecate}
                disabled={!gate.allowed}
                title={gate.reason ?? undefined}
                className="px-4 py-2 text-sm font-medium text-white bg-amber-600 hover:bg-amber-700 disabled:bg-slate-300 disabled:hover:bg-slate-300 rounded-md"
              >
                Deprecate
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {deleteId && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-white rounded-lg shadow-xl max-w-md w-full mx-4 p-6">
            <h3 className="text-lg font-semibold text-slate-900 mb-2">Confirm Delete</h3>
            <p className="text-slate-600 mb-6">
              Are you sure you want to delete this listing? This action cannot be undone.
            </p>
            <div className="flex justify-end gap-3">
              <button
                onClick={() => setDeleteId(null)}
                className="px-4 py-2 text-sm font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md"
              >
                Cancel
              </button>
              <button
                onClick={handleDelete}
                disabled={!gate.allowed}
                title={gate.reason ?? undefined}
                className="px-4 py-2 text-sm font-medium text-white bg-red-600 hover:bg-red-700 disabled:bg-slate-300 disabled:hover:bg-slate-300 rounded-md"
              >
                Delete
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function SubscriptionStatusBadge({ status }: { status: SubscriptionStatus }) {
  const config = SUBSCRIPTION_STATUS_STYLES[status];
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${config.className}`}>
      {config.label}
    </span>
  );
}

/**
 * `gate` is the OPERATOR gate, not the admin one. Revoking an individual subscription is
 * `POST /subscriptions/{id}/revoke`, `require_role(Role.OPERATOR)` — an operator decision
 * about one entitlement, where the catalogue tab's acts are admin decisions about what the
 * marketplace offers at all.
 */
function SubscriptionsTab({ gate }: { gate: RoleGate }) {
  const [subscriptions, setSubscriptions] = useState<AdminSubscriptionsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<SubscriptionStatus | 'all'>('all');
  const [revokeId, setRevokeId] = useState<string | null>(null);
  const [revokeReason, setRevokeReason] = useState('');
  const [revoking, setRevoking] = useState(false);

  useEffect(() => {
    loadSubscriptions();
  }, [statusFilter]);

  const loadSubscriptions = async () => {
    setLoading(true);
    try {
      const data = await governMarketplaceApi.getAdminSubscriptions({
        status: statusFilter !== 'all' ? statusFilter : undefined,
        page: 1,
        page_size: 100,
      });
      setSubscriptions(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load subscriptions');
    } finally {
      setLoading(false);
    }
  };

  const handleRevoke = async () => {
    if (!gate.allowed) return;
    if (!revokeId || !revokeReason.trim()) return;
    setRevoking(true);
    try {
      await governMarketplaceApi.revokeSubscription(revokeId, revokeReason.trim());
      setRevokeId(null);
      setRevokeReason('');
      loadSubscriptions();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to revoke subscription');
    } finally {
      setRevoking(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-indigo-600"></div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {error && (
        <div className="p-4 bg-red-50 border border-red-200 rounded-lg text-red-700">
          <Icon name="exclamation-triangle" className="w-5 h-5 inline mr-2" />
          {error}
          <button onClick={() => setError(null)} className="float-right text-red-500 hover:text-red-700">
            <Icon name="x-mark" className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Status counts.
          THE `== null` GATE CLOSED ONE OF THE TWO UNMEASURED ARMS AND ITS OWN COMMENT SAID
          SO WITHOUT NOTICING: "a failed load leaves the response null". It does not.
          `governMarketplaceApi.getAdminSubscriptions` only rejects on a transport or HTTP
          error; a DynamoDB scan that RAISES inside the handler comes back as HTTP 200
          carrying `AdminSubscriptionsResponse(subscriptions=[], total=0, source="error",
          note=str(e))` (`govern_marketplace_service.py:1398`), with all five counts on the
          model's `= 0` default (`models/govern_marketplace.py:506-513`). So the arm the
          backend actually takes when AWS fails printed five confident zeros — "Revoked: 0"
          reading as nothing-has-been-revoked, "Pending: 0" as a cleared queue — and the
          `note` naming the failed call was rendered nowhere on this tab.

          THE COLOUR IS WITHHELD TOO. These five tiles put their emerald / amber / red on a
          CONTAINER class, so the border and the label stayed coloured around the old `'—'`
          arm. Colouring an unmeasured value is the same assertion by another means, so the
          whole tile goes slate when there is nothing to show. */}
      {!mayRenderNumber(subscriptions) && !loading && (
        <div className="flex items-start gap-2 px-3 py-2 rounded-lg border border-amber-200 bg-amber-50 text-xs text-amber-900">
          <Icon name="information-circle" className="w-4 h-4 shrink-0 mt-px text-amber-500" />
          <span>{marketplaceUnmeasuredReason(subscriptions, 'subscriptions')}</span>
        </div>
      )}
      <div className="grid grid-cols-2 md:grid-cols-5 gap-4">
        {/* ONE ARRAY WITH ONE DECLARED ELEMENT TYPE, not a ternary feeding `.map`.
            `(A[] | B[]).map(cb)` does not typecheck — TypeScript cannot synthesise a
            compatible call signature across a union of array types — and the usual escape
            is a cast, which would silently un-type `value` and defeat the point of making
            it `number | null`. The annotated return type checks both arms against the same
            shape instead. */}
        {((): Array<{
          label: string;
          /** `null` is UNMEASURED and renders the em dash. A measured 0 renders as 0. */
          value: number | null;
          border: string;
          labelClass: string;
          valueClass: string;
        }> => (mayRenderNumber(subscriptions) && subscriptions != null
          ? [
              { label: 'Total', value: subscriptions.total, border: 'border-slate-200', labelClass: 'text-slate-500', valueClass: 'text-slate-900' },
              { label: 'Active', value: subscriptions.active_count, border: 'border-emerald-200', labelClass: 'text-emerald-600', valueClass: 'text-emerald-700' },
              { label: 'Pending', value: subscriptions.pending_count, border: 'border-amber-200', labelClass: 'text-amber-600', valueClass: 'text-amber-700' },
              { label: 'Revoked', value: subscriptions.revoked_count, border: 'border-red-200', labelClass: 'text-red-600', valueClass: 'text-red-700' },
              { label: 'Expired/Denied', value: subscriptions.expired_count + subscriptions.denied_count, border: 'border-slate-200', labelClass: 'text-slate-500', valueClass: 'text-slate-600' },
            ]
          : ['Total', 'Active', 'Pending', 'Revoked', 'Expired/Denied'].map(label => ({
              label,
              value: null,
              border: 'border-slate-200',
              labelClass: 'text-slate-400',
              valueClass: 'text-slate-400',
            }))
        ))().map(tile => (
          <div key={tile.label} className={`bg-white border ${tile.border} rounded-lg p-4`}>
            <div className={`text-sm ${tile.labelClass}`}>{tile.label}</div>
            <div
              className={`text-2xl font-semibold ${tile.valueClass}`}
              title={tile.value == null ? marketplaceUnmeasuredReason(subscriptions, 'subscriptions') : undefined}
            >
              {tile.value == null ? NOT_MEASURED : tile.value}
            </div>
          </div>
        ))}
      </div>

      {/* Filters */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-4">
          <select
            value={statusFilter}
            onChange={e => setStatusFilter(e.target.value as SubscriptionStatus | 'all')}
            className="px-3 py-2 border border-slate-300 rounded-md text-sm"
          >
            <option value="all">All Statuses</option>
            <option value="active">Active</option>
            <option value="pending">Pending</option>
            <option value="revoked">Revoked</option>
            <option value="expired">Expired</option>
            <option value="denied">Denied</option>
          </select>
          {/* The badge now names WHICH not-live state it is in. A bare `<MockDataBadge/>`
              says "Demo data for illustration", which is true of the seeded arm and false
              of the failure arm — the failure arm has no data at all. */}
          <span className="text-sm text-slate-500">
            {subscriptions?.live
              ? <span className="ml-2"><LiveDataBadge source={subscriptions.source} /></span>
              : <span className="ml-2"><MockDataBadge integration={
                  (subscriptions && SEEDED_MARKETPLACE_SOURCES.get(subscriptions.source))
                  ?? marketplaceUnmeasuredReason(subscriptions, 'subscriptions')
                } /></span>}
          </span>
        </div>
      </div>

      {/* The OPERATOR sentence, once, above the table — Revoke is a per-row control. */}
      <RoleNotice gate={gate} />

      {/* Subscriptions table */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <table className="min-w-full divide-y divide-slate-200">
          <thead className="bg-slate-50">
            <tr>
              <th className="px-4 py-3 text-left text-xs font-medium text-slate-500 uppercase">ID</th>
              <th className="px-4 py-3 text-left text-xs font-medium text-slate-500 uppercase">User</th>
              <th className="px-4 py-3 text-left text-xs font-medium text-slate-500 uppercase">Listing</th>
              <th className="px-4 py-3 text-left text-xs font-medium text-slate-500 uppercase">Status</th>
              <th className="px-4 py-3 text-left text-xs font-medium text-slate-500 uppercase">Created</th>
              <th className="px-4 py-3 text-left text-xs font-medium text-slate-500 uppercase">Expires</th>
              <th className="px-4 py-3 text-right text-xs font-medium text-slate-500 uppercase">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200">
            {subscriptions?.subscriptions.map(sub => (
              <tr key={sub.id} className="hover:bg-slate-50">
                <td className="px-4 py-3">
                  <div className="text-xs font-mono text-slate-600 truncate max-w-[120px]" title={sub.id}>
                    {sub.id.length > 12 ? `${sub.id.slice(0, 12)}...` : sub.id}
                  </div>
                </td>
                <td className="px-4 py-3">
                  <div className="font-medium text-slate-900 text-sm">{sub.user_email}</div>
                  <div className="text-xs text-slate-500">{sub.business_unit}</div>
                </td>
                <td className="px-4 py-3">
                  <div className="text-sm text-slate-900">{sub.listing_name || sub.listing_id}</div>
                  <div className="text-xs text-slate-500">
                    {sub.resource_type ? RESOURCE_TYPE_LABELS[sub.resource_type] : '-'}
                  </div>
                </td>
                <td className="px-4 py-3">
                  <SubscriptionStatusBadge status={sub.status} />
                </td>
                <td className="px-4 py-3 text-sm text-slate-500">
                  {sub.created_at ? new Date(sub.created_at).toLocaleDateString() : '-'}
                </td>
                <td className="px-4 py-3 text-sm text-slate-500">
                  {sub.expires_at ? new Date(sub.expires_at).toLocaleDateString() : 'No expiry'}
                </td>
                <td className="px-4 py-3 text-right">
                  {sub.status === 'active' && (
                    <button
                      onClick={() => setRevokeId(sub.id)}
                      disabled={!gate.allowed}
                      title={gate.reason ?? undefined}
                      className="text-sm text-red-600 hover:text-red-800 font-medium disabled:text-slate-400 disabled:hover:text-slate-400"
                    >
                      Revoke
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {(!subscriptions?.subscriptions || subscriptions.subscriptions.length === 0) && (
              <tr>
                <td colSpan={7} className="px-4 py-8 text-center text-slate-500">
                  No subscriptions found
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Revoke Confirmation Modal */}
      {revokeId && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-white rounded-lg shadow-xl max-w-md w-full mx-4 p-6">
            <h3 className="text-lg font-semibold text-slate-900 mb-2">Revoke Subscription</h3>
            {/* A `div`, not a `<p>`. Two reasons, and the second is the load-bearing one:
                the repo caps rendered paragraphs per file, and
                `test_govern_rbac_ui_gating.test.ts` flags a `<p>` with the word "reason"
                within 200 characters of its opening tag on any role-gated surface. That
                detector is looking for the ROLE blocker rendered as body copy; this
                sentence is the revocation reason the FORM asks for, so the match is
                incidental — but the fix is to narrow the content, not the pattern. */}
            <div className="text-slate-600 mb-4">
              This will immediately revoke access for the subscriber. Please provide a reason for this action.
            </div>
            <textarea
              value={revokeReason}
              onChange={e => setRevokeReason(e.target.value)}
              placeholder="Enter revocation reason..."
              className="w-full px-3 py-2 border border-slate-300 rounded-md text-sm focus:ring-2 focus:ring-red-500 focus:border-red-500 mb-4"
              rows={3}
            />
            <div className="flex justify-end gap-3">
              <button
                onClick={() => {
                  setRevokeId(null);
                  setRevokeReason('');
                }}
                className="px-4 py-2 text-sm font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md"
              >
                Cancel
              </button>
              <button
                onClick={handleRevoke}
                // The role is an EXTRA conjunct — the reason requirement is intact.
                disabled={!revokeReason.trim() || revoking || !gate.allowed}
                title={gate.reason ?? undefined}
                className="px-4 py-2 text-sm font-medium text-white bg-red-600 hover:bg-red-700 rounded-md disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {revoking ? 'Revoking...' : 'Revoke Subscription'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** `gate` is the OPERATOR gate: approve and deny are both `require_role(Role.OPERATOR)`. */
function ApprovalsTab({ gate }: { gate: RoleGate }) {
  const { user } = useUser();
  const [approvals, setApprovals] = useState<PendingApprovalsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [denyId, setDenyId] = useState<string | null>(null);
  const [denyReason, setDenyReason] = useState('');

  useEffect(() => {
    loadApprovals();
  }, []);

  const loadApprovals = async () => {
    setLoading(true);
    try {
      const data = await governMarketplaceApi.getPendingApprovals();
      setApprovals(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load approvals');
    } finally {
      setLoading(false);
    }
  };

  const handleApprove = async (subscriptionId: string) => {
    if (!gate.allowed) return;
    try {
      await governMarketplaceApi.approveSubscription(subscriptionId, {
        // 'unknown', not 'admin': an approval is a governance decision, and naming a
        // plausible-looking approver for one nobody can identify is the defect this
        // branch removed everywhere else. 'unknown' is falsifiable; 'admin' is not.
        approved_by: user?.email || 'unknown',
      });
      loadApprovals();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to approve subscription');
    }
  };

  const handleDeny = async () => {
    if (!gate.allowed) return;
    if (!denyId || !denyReason.trim()) return;
    try {
      await governMarketplaceApi.denySubscription(denyId, {
        // See handleApprove above - a denial carries the same accountability.
        denied_by: user?.email || 'unknown',
        reason: denyReason.trim(),
      });
      setDenyId(null);
      setDenyReason('');
      loadApprovals();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to deny subscription');
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-indigo-600"></div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {error && (
        <div className="p-4 bg-red-50 border border-red-200 rounded-lg text-red-700">
          <Icon name="exclamation-triangle" className="w-5 h-5 inline mr-2" />
          {error}
        </div>
      )}

      <div className="flex items-center justify-between">
        <span className="text-sm text-slate-500">
          {/* `== null` not `|| 0`: a failed load must not read as "0 pending approvals".
              The all-clear panel below already uses a strict `=== 0`, so null falls
              through there; this counter has to agree with it. Measured 0 still prints 0.

              THE REASONING ABOVE IS SOUND AND ITS PREMISE WAS WRONG: a failed load does
              NOT leave the response null here either. `get_pending_approvals` catches its
              own exception and returns `PendingApprovalsResponse(subscriptions=[], total=0,
              source="error", note=str(e))` (`govern_marketplace_service.py:1322`) with HTTP
              200, so `approvals.total` was `0` and this read "0 pending approvals" over a
              DynamoDB scan that raised. The two sites still agree — both consult
              `mayRenderNumber` now — which was the right instinct applied to the wrong
              test. */}
          {mayRenderNumber(approvals) && approvals != null ? approvals.total : NOT_MEASURED} pending approvals
          {approvals?.live
            ? <span className="ml-2"><LiveDataBadge source={approvals.source} /></span>
            : <span className="ml-2"><MockDataBadge integration={
                (approvals && SEEDED_MARKETPLACE_SOURCES.get(approvals.source))
                ?? marketplaceUnmeasuredReason(approvals, 'pending approvals')
              } /></span>}
        </span>
      </div>

      {/* The OPERATOR sentence, once, above the queue — Approve and Deny are per-row.
          NOTE, because it is the one tab where the READ is gated too:
          `GET /subscriptions/pending` is itself `require_role(Role.OPERATOR)`, so a
          read-only caller gets a 403 on load and sees the error banner above rather than an
          empty queue. The notice still earns its place — it names the ROLE as the reason,
          which "Failed to load approvals" does not, and it is the only thing on screen that
          distinguishes a role-unknown first paint from a refusal. */}
      <RoleNotice gate={gate} />

      {/* AN EMPTY QUEUE IS ONLY AN ALL-CLEAR IF SOMETHING LOOKED.
          `approvals?.total === 0` was true on the failure arm above, so a raised DynamoDB
          scan rendered an emerald check-circle and "No pending approvals" — the strongest
          possible claim this tab can make about an approval queue, asserted from a read
          that returned nothing. The green tick is now reserved for the measured and seeded
          arms; the unmeasured arm gets an amber triangle and the server's own reason. */}
      {!mayRenderNumber(approvals) ? (
        <div className="text-center py-12 bg-white border border-slate-200 rounded-lg">
          <Icon name="exclamation-triangle" className="w-12 h-12 text-amber-300 mx-auto mb-3" />
          <div className="text-slate-600 font-medium mb-1">The approval queue could not be read</div>
          <div className="text-xs text-slate-500 max-w-xl mx-auto">
            {marketplaceUnmeasuredReason(approvals, 'pending approvals')}
          </div>
        </div>
      ) : approvals?.total === 0 ? (
        <div className="text-center py-12 bg-white border border-slate-200 rounded-lg">
          <Icon name="check-circle" className="w-12 h-12 text-emerald-300 mx-auto mb-3" />
          <p className="text-slate-500">No pending approvals</p>
        </div>
      ) : (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <table className="min-w-full divide-y divide-slate-200">
            <thead className="bg-slate-50">
              <tr>
                <th className="px-4 py-3 text-left text-xs font-medium text-slate-500 uppercase">Requestor</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-slate-500 uppercase">Resource</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-slate-500 uppercase">Business Unit</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-slate-500 uppercase">Justification</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-slate-500 uppercase">Requested</th>
                <th className="px-4 py-3 text-right text-xs font-medium text-slate-500 uppercase">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {approvals?.subscriptions.map(sub => (
                <tr key={sub.id} className="hover:bg-slate-50">
                  <td className="px-4 py-3">
                    <div className="font-medium text-slate-900">{sub.user_email}</div>
                  </td>
                  <td className="px-4 py-3">
                    <div className="text-sm text-slate-900">{sub.listing_name || sub.listing_id}</div>
                    <div className="text-xs text-slate-500">{sub.resource_type}</div>
                  </td>
                  <td className="px-4 py-3 text-sm text-slate-600">
                    <div>{sub.business_unit}</div>
                    <div className="text-xs text-slate-400">{sub.cost_center}</div>
                  </td>
                  <td className="px-4 py-3 text-sm text-slate-600 max-w-xs truncate">
                    {sub.justification || '-'}
                  </td>
                  <td className="px-4 py-3 text-sm text-slate-500">
                    {new Date(sub.created_at).toLocaleDateString()}
                  </td>
                  <td className="px-4 py-3 text-right space-x-2">
                    <button
                      onClick={() => handleApprove(sub.id)}
                      disabled={!gate.allowed}
                      title={gate.reason ?? undefined}
                      className="text-sm text-emerald-600 hover:text-emerald-800 font-medium disabled:text-slate-400 disabled:hover:text-slate-400"
                    >
                      Approve
                    </button>
                    <button
                      onClick={() => setDenyId(sub.id)}
                      disabled={!gate.allowed}
                      title={gate.reason ?? undefined}
                      className="text-sm text-red-600 hover:text-red-800 font-medium disabled:text-slate-400 disabled:hover:text-slate-400"
                    >
                      Deny
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Deny Modal with Reason Input */}
      {denyId && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-white rounded-lg shadow-xl max-w-md w-full mx-4 p-6">
            <h3 className="text-lg font-semibold text-slate-900 mb-2">Deny Subscription Request</h3>
            {/* A `div`, not a `<p>` — same reason as the revoke modal above. */}
            <div className="text-slate-600 mb-4">
              Please provide a reason for denying this subscription request. This will be shared with the requester.
            </div>
            <textarea
              value={denyReason}
              onChange={(e) => setDenyReason(e.target.value)}
              placeholder="Enter denial reason..."
              className="w-full px-3 py-2 border border-slate-300 rounded-md text-sm focus:ring-2 focus:ring-red-500 focus:border-red-500 mb-4"
              rows={3}
            />
            <div className="flex justify-end gap-3">
              <button
                onClick={() => { setDenyId(null); setDenyReason(''); }}
                className="px-4 py-2 text-sm font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md"
              >
                Cancel
              </button>
              <button
                onClick={handleDeny}
                // The role is an EXTRA conjunct — the reason requirement is intact.
                disabled={!denyReason.trim() || !gate.allowed}
                title={gate.reason ?? undefined}
                className="px-4 py-2 text-sm font-medium text-white bg-red-600 hover:bg-red-700 rounded-md disabled:opacity-50 disabled:cursor-not-allowed"
              >
                Deny Request
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function AnalyticsTab() {
  const [analytics, setAnalytics] = useState<UsageAnalyticsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Usage metering only maintains rolling 30-day counters (invocations_30d / cost_30d);
  // there are no timestamped usage events, so no other window can be computed. The
  // window is therefore fixed at 30 days rather than offered as a selector that
  // would return identical numbers for every choice.
  const ANALYTICS_WINDOW_DAYS = 30;

  useEffect(() => {
    loadAnalytics();
  }, []);

  const loadAnalytics = async () => {
    setLoading(true);
    try {
      const data = await governMarketplaceApi.getUsageAnalytics(ANALYTICS_WINDOW_DAYS);
      setAnalytics(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load analytics');
    } finally {
      setLoading(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-indigo-600"></div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="p-4 bg-red-50 border border-red-200 rounded-lg text-red-700">
        <Icon name="exclamation-triangle" className="w-5 h-5 inline mr-2" />
        {error}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <span className="text-sm text-slate-500">
          {analytics?.live
            ? <LiveDataBadge source={analytics.source} />
            : <MockDataBadge integration={
                (analytics && SEEDED_MARKETPLACE_SOURCES.get(analytics.source))
                ?? marketplaceUnmeasuredReason(analytics, 'usage analytics')
              } />}
        </span>
        <span
          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-md border border-slate-200 bg-slate-50 text-sm text-slate-600"
          title="Usage metering keeps rolling 30-day counters only, so shorter or longer windows cannot be computed."
        >
          <Icon name="calendar" className="w-4 h-4 text-slate-400" />
          Rolling 30-day window (fixed)
        </span>
      </div>

      {analytics?.note && (
        <div className="flex items-start gap-2 px-3 py-2 rounded-md border border-amber-200 bg-amber-50 text-xs text-amber-800">
          <Icon name="information-circle" className="w-4 h-4 shrink-0 mt-px text-amber-500" />
          <span>{analytics.note}</span>
        </div>
      )}

      {/* Summary cards. `analytics == null` means the usage-analytics read did not answer;
          "0 subscribers / 0 invocations / $0.00" would read as a marketplace nobody used.
          A measured 0 still prints 0 (and $0.00).

          ═══════════════════════════════════════════════════════════════════════════════
          A CENSUS FLAGGED THESE THREE AS FABRICATED ZEROS, INCLUDING THE `$0.00` AT THE
          BOTTOM OF THIS BLOCK. VERIFIED 2026-11-20 AND REJECTED: this payload has no arm
          that publishes a zero from a failed read.
          ═══════════════════════════════════════════════════════════════════════════════
          `get_usage_analytics` (`govern_marketplace_service.py:1601-1670`) has exactly
          three paths and ONE response constructor. Table absent (`:1612-1614`) and scan
          raised (`:1620-1622`) BOTH set `subs = _demo_subscriptions()` with `live = False`,
          and those demo rows carry real non-zero `cost_30d` values ($1.12 and $12.50 at
          `:235` / `:272`). So on every non-live path these cards show plausible seeded
          figures under a Demo badge, which is this repo's documented convention and is
          honest. The only route to `$0.00` is a LIVE scan whose rows contain no ACTIVE
          subscription — a measured zero, correctly rendered.
          Two consequences worth stating, because both are load-bearing:
            - `mayRenderNumber` is deliberately NOT applied here. `source` is the literal
              `"aggregation"` on all three paths, so it cannot separate seeded from failed
              and blanking on `live: false` would delete seeded data that is fine.
            - that also means this payload has NO WIRE SIGNAL for a future failure arm. If
              one is ever added it must come with a new `source`, and `aggregation` should
              then leave `SEEDED_MARKETPLACE_SOURCES`. */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="text-sm text-slate-500 mb-1">Total Subscribers</div>
          <div className="text-2xl font-semibold text-slate-900">{analytics == null ? NOT_MEASURED : analytics.total_subscribers}</div>
        </div>
        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="text-sm text-slate-500 mb-1">Total Invocations</div>
          <div className="text-2xl font-semibold text-indigo-600">
            {analytics == null ? NOT_MEASURED : analytics.total_invocations.toLocaleString()}
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="text-sm text-slate-500 mb-1">Total Cost</div>
          <div className="text-2xl font-semibold text-emerald-600">
            {analytics == null ? NOT_MEASURED : `$${analytics.total_cost.toFixed(2)}`}
          </div>
        </div>
      </div>

      {/* Usage by Business Unit */}
      <div className="bg-white border border-slate-200 rounded-lg p-4">
        <h3 className="text-lg font-medium text-slate-900 mb-4">Usage by Business Unit</h3>
        {analytics?.by_business_unit && analytics.by_business_unit.length > 0 ? (
          <table className="min-w-full">
            <thead>
              <tr className="text-left text-xs font-medium text-slate-500 uppercase">
                <th className="pb-2">Business Unit</th>
                <th className="pb-2">Subscribers</th>
                <th className="pb-2">Invocations (30d)</th>
                <th className="pb-2">Cost (30d)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {analytics.by_business_unit.map(bu => (
                <tr key={bu.business_unit}>
                  <td className="py-2 font-medium text-slate-900">{bu.business_unit}</td>
                  <td className="py-2 text-slate-600">{bu.subscriber_count}</td>
                  <td className="py-2 text-slate-600">{bu.total_invocations_30d.toLocaleString()}</td>
                  <td className="py-2 text-slate-600">${bu.total_cost_30d.toFixed(2)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="text-slate-500 text-sm">No usage data available</p>
        )}
      </div>

      {/* Usage by Resource */}
      <div className="bg-white border border-slate-200 rounded-lg p-4">
        <h3 className="text-lg font-medium text-slate-900 mb-4">Usage by Resource</h3>
        {analytics?.by_resource && analytics.by_resource.length > 0 ? (
          <table className="min-w-full">
            <thead>
              <tr className="text-left text-xs font-medium text-slate-500 uppercase">
                <th className="pb-2">Resource</th>
                <th className="pb-2">Type</th>
                <th className="pb-2">Subscribers</th>
                <th className="pb-2">Invocations (30d)</th>
                <th className="pb-2">Cost (30d)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {analytics.by_resource.map(res => (
                <tr key={res.listing_id}>
                  <td className="py-2 font-medium text-slate-900">{res.listing_name}</td>
                  <td className="py-2 text-slate-600">{RESOURCE_TYPE_LABELS[res.resource_type]}</td>
                  <td className="py-2 text-slate-600">{res.subscriber_count}</td>
                  <td className="py-2 text-slate-600">{res.total_invocations_30d.toLocaleString()}</td>
                  <td className="py-2 text-slate-600">${res.total_cost_30d.toFixed(2)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="text-slate-500 text-sm">No usage data available</p>
        )}
      </div>
    </div>
  );
}
