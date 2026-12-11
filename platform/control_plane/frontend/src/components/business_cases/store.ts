import { businessCasesApi } from '../../api/client';
import type { BusinessCase, BusinessCaseCreate } from '../../api/client';
import {
  DEFAULT_INPUTS, DEFAULT_COSTS, DEFAULT_BENEFITS,
  DEFAULT_RISK, DEFAULT_RISK_WEIGHTS,
} from './types';
import { computeBC } from './scoring';

const LS_KEY = 'ava.businessCases';

function genId(): string { return 'bc-' + Math.random().toString(36).slice(2, 12); }

function readLocal(): BusinessCase[] {
  try { const raw = localStorage.getItem(LS_KEY); return raw ? JSON.parse(raw) as BusinessCase[] : []; }
  catch { return []; }
}
function writeLocal(items: BusinessCase[]) { localStorage.setItem(LS_KEY, JSON.stringify(items)); }

/**
 * `hydrate` is called two ways and they disagree about ONE field's null.
 *
 * The drawer passes a `BusinessCaseCreate`, where the scope anchor is `string | undefined`:
 * a request may NAME a use case or say nothing, and `null` is deliberately not a request
 * shape (see `businessCasePayload` — an omitted key is the only way to mean "untouched").
 * The local update fallback below passes a stored `BusinessCase` spread over one, and a
 * RESPONSE may carry an explicit `null`, because the backend model serialises
 * `Optional[str]` rather than dropping it.
 *
 * So the widening lives HERE, on an internal parameter, rather than on `BusinessCaseCreate`
 * — widening the request type would make `scope_use_case_id: null` a legal thing to send,
 * which is exactly the fabricated-join-key shape the whole writer is built to avoid.
 *
 * `Omit<..> &`, NOT a bare `&`: an intersection NARROWS a shared property rather than
 * widening it (`string | undefined` ∩ `string | null | undefined` is `string | undefined`),
 * so the obvious spelling compiles into exactly the type it was meant to relax and tsc
 * still rejects the call below. Measured — it was written that way first and `tsc --noEmit`
 * returned the identical TS2345 with `HydrateInput` substituted for `BusinessCaseCreate` in
 * the message, which is the tell.
 */
type HydrateInput =
  Omit<BusinessCaseCreate, 'scope_use_case_id'> & { scope_use_case_id?: string | null };

function hydrate(req: HydrateInput, base?: BusinessCase): BusinessCase {
  const now = new Date().toISOString();
  const inputs = req.inputs ?? base?.inputs ?? DEFAULT_INPUTS;
  const costs = req.costs ?? base?.costs ?? DEFAULT_COSTS;
  const benefits = req.benefits ?? base?.benefits ?? DEFAULT_BENEFITS;
  const riskScores = req.risk_scores ?? base?.risk_scores ?? DEFAULT_RISK;
  const riskWeights = req.risk_weights ?? base?.risk_weights ?? DEFAULT_RISK_WEIGHTS;
  // THE OFFLINE MIRROR MUST CARRY THE SCOPE ANCHOR TOO, or the one path that runs when the
  // API is unreachable silently drops it — and this mirror is what the list then renders,
  // so an operator would see a business case they just attributed come back unattributed
  // with no error anywhere. Same precedence as every field above (request wins, then the
  // record being edited), and the SAME sparse shape as the request body and the stored
  // DynamoDB item: absent means "not attributed", never '' and never null.
  const scope = req.scope_use_case_id ?? base?.scope_use_case_id ?? '';
  return {
    business_case_id: base?.business_case_id ?? genId(),
    name: req.name,
    description: req.description ?? base?.description ?? '',
    status: req.status ?? base?.status ?? 'Draft',
    created_at: base?.created_at ?? now,
    updated_at: now,
    created_by: base?.created_by ?? null,
    inputs, costs, benefits,
    risk_scores: riskScores,
    risk_weights: riskWeights,
    computed: computeBC(inputs, costs, benefits, riskScores, riskWeights),
    ...(scope ? { scope_use_case_id: scope } : {}),
  };
}

export type Source = 'api' | 'local';
export class NameTakenError extends Error {
  constructor(name: string) { super(`Business case name "${name}" is already in use`); this.name = 'NameTakenError'; }
}

function nameMatches(items: BusinessCase[], name: string, exceptId?: string) {
  const lc = name.trim().toLowerCase();
  return items.some((b) => b.business_case_id !== exceptId && b.name.trim().toLowerCase() === lc);
}

export const businessCaseStore = {
  async list(): Promise<{ items: BusinessCase[]; source: Source }> {
    try {
      const items = await businessCasesApi.list();
      writeLocal(items); // Sync API items to localStorage
      return { items, source: 'api' };
    } catch { return { items: readLocal(), source: 'local' }; }
  },
  async create(req: BusinessCaseCreate): Promise<{ item: BusinessCase; source: Source }> {
    try {
      const item = await businessCasesApi.create(req);
      const items = readLocal();
      items.unshift(item);
      writeLocal(items); // Sync to localStorage
      return { item, source: 'api' };
    }
    catch (e: any) {
      if (e?.message?.toLowerCase?.().includes('already in use')) throw new NameTakenError(req.name);
      const items = readLocal();
      if (nameMatches(items, req.name)) throw new NameTakenError(req.name);
      const item = hydrate(req);
      items.unshift(item);
      writeLocal(items);
      return { item, source: 'local' };
    }
  },
  async update(id: string, req: Partial<BusinessCaseCreate>): Promise<{ item: BusinessCase; source: Source }> {
    try {
      const item = await businessCasesApi.update(id, req);
      const items = readLocal();
      const idx = items.findIndex((b) => b.business_case_id === id);
      if (idx !== -1) {
        items[idx] = item;
        writeLocal(items); // Sync to localStorage
      }
      return { item, source: 'api' };
    } catch (e: any) {
      if (e?.message?.toLowerCase?.().includes('already in use')) throw new NameTakenError(req.name ?? '');
      const items = readLocal();
      const idx = items.findIndex((b) => b.business_case_id === id);
      if (idx === -1) throw new Error('Business case not found');
      if (req.name && nameMatches(items, req.name, id)) throw new NameTakenError(req.name);
      const updated = hydrate({ ...items[idx], ...req, name: req.name ?? items[idx].name }, items[idx]);
      items[idx] = updated;
      writeLocal(items);
      return { item: updated, source: 'local' };
    }
  },
  async delete(id: string): Promise<{ source: Source }> {
    try {
      await businessCasesApi.delete(id);
      writeLocal(readLocal().filter((b) => b.business_case_id !== id)); // Sync to localStorage
      return { source: 'api' };
    } catch {
      writeLocal(readLocal().filter((b) => b.business_case_id !== id));
      return { source: 'local' };
    }
  },
};
