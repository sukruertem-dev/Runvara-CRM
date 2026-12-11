import { Inject, Injectable } from '@nestjs/common';
import { permissionScope, type RecordScope } from '@flexa/authz';
import type { QaAcknowledge, QaEvaluationView, QaFormInput, QaListQuery, QaSampleRequest, QaScoreInput, QaSection, z } from '@flexa/contracts';
import { sql, type Db, type DbHandle, type SQL } from '@flexa/db';
import { randomUUID } from 'node:crypto';
import { audit } from '../../common/audit';
import { authorize } from '../../common/authorize';
import { buildTenantContext } from '../../common/guards';
import { notify } from '../../common/notify';
import { isUniqueViolation, ProblemError } from '../../common/problem';
import { uuidArray } from '../../common/record-access';
import { dbCtx, type TenantRequestContext } from '../../common/request-context';
import { renderRichText } from '../../common/rich-text';
import { DB } from '../../infra/tokens';
import { dispositionLabels } from '../telephony/settings';

// Call quality (CC-17, docs/p11-plan.md §26): forms with versions, random samples of calls, weighted scores where a
// critical criterion failed makes the whole evaluation 0, a coaching note whose mentions reach only people who may read
// the evaluation, and the agent's acknowledgement. A35: Admin all, Manager their teams' agents, an agent their own
// results (read), Analyst all (read).

type Section = z.output<typeof QaSection>;
type View = z.output<typeof QaEvaluationView>;
type EvalRow = {
  id: string; call_id: string; agent_user_id: string; agent_name: string; evaluator_id: string; evaluator_name: string; form_id: string; form_name: string; form_version: number;
  sections: Section[]; status: View['status']; answers: Record<string, number>; score: string | null; critical_failed: boolean; coaching_note: unknown; coaching_html: string | null;
  agent_response: string | null; completed_at: string | null; acknowledged_at: string | null; created_at: string; version: number;
  direction: 'in' | 'out'; started_at: string | null; talk_sec: number | null; disposition: string | null; disposition_label: string | null;
};
const iso = (v: string | null): string | null => (v ? new Date(v).toISOString() : null);

/** Weighted score in percent; a critical criterion at 0 (or "no") makes it 0. Every criterion must be answered. */
export function scoreOf(sections: readonly Section[], answers: Readonly<Record<string, number>>): { score: number; criticalFailed: boolean } {
  let got = 0;
  let total = 0;
  let criticalFailed = false;
  for (const c of sections.flatMap((s) => s.criteria)) {
    const v = answers[c.key];
    if (v === undefined) throw new ProblemError('VALIDATION_FAILED', `"${c.label}" is not answered`, { field: `answers.${c.key}` });
    if (!Number.isInteger(v) || v < 0 || v > c.max) throw new ProblemError('VALIDATION_FAILED', `"${c.label}" takes 0–${String(c.max)}`, { field: `answers.${c.key}` });
    got += (c.weight * v) / c.max;
    total += c.weight;
    if (c.critical && v === 0) criticalFailed = true;
  }
  const extra = Object.keys(answers).filter((k) => !sections.some((s) => s.criteria.some((c) => c.key === k)));
  if (extra.length) throw new ProblemError('VALIDATION_FAILED', 'answers for criteria not on the form', { field: 'answers', keys: extra });
  return { score: criticalFailed || total === 0 ? 0 : Math.round((got * 10000) / total) / 100, criticalFailed };
}

const widest = (a: RecordScope, b: RecordScope): RecordScope => {
  if (a.kind === 'all' || b.kind === 'all') return { kind: 'all' };
  if (a.kind === 'none') return b;
  if (b.kind === 'none') return a;
  return { kind: 'scoped', own: a.own || b.own, team: a.team || b.team, queue: a.queue || b.queue };
};

const readScopeOf = (t: TenantRequestContext): RecordScope =>
  widest(permissionScope(t.authz, 'call_qa.evaluation.read', 'read'), permissionScope(t.authz, 'call_qa.evaluation.manage'));

/** Evaluations (alias `q`) `t` may read: all, their teams' agents', or their own once scored (A35). */
export function qaPredicate(t: TenantRequestContext): SQL {
  const s = readScopeOf(t);
  if (s.kind === 'all') return sql`TRUE`;
  if (s.kind === 'none') return sql`FALSE`;
  const own = sql`(q.agent_user_id = ${t.principal.userId} AND q.status <> 'pending')`;
  const team = s.team ? t.access.teamMemberIds.filter((u) => u !== t.principal.userId) : [];
  return team.length ? sql`(${own} OR q.agent_user_id = ANY(${uuidArray(team)}))` : own;
}

@Injectable()
export class QaService {
  constructor(@Inject(DB) private readonly db: DbHandle) {}

  // ------------------------------------------------------------------ scope
  private readScope(t: TenantRequestContext): RecordScope {
    return readScopeOf(t);
  }

  private readable(t: TenantRequestContext): SQL {
    if (this.readScope(t).kind === 'none') authorize(t, 'call_qa.evaluation.read', 'read');
    return qaPredicate(t);
  }

  /** Agents whose calls the caller evaluates: everyone, or their teams' members (never themself). */
  private scoresAgent(t: TenantRequestContext, agentId: string): boolean {
    const s = permissionScope(t.authz, 'call_qa.evaluation.manage');
    if (agentId === t.principal.userId) return false;
    if (s.kind === 'all') return true;
    return s.kind === 'scoped' && s.team && t.access.teamMemberIds.includes(agentId);
  }

  private assertForms(t: TenantRequestContext): void {
    authorize(t, 'call_qa.evaluation.manage');
    if (permissionScope(t.authz, 'call_qa.evaluation.manage').kind !== 'all') throw new ProblemError('FORBIDDEN', 'forms are the workspace’s; an Admin manages them');
  }

  // ------------------------------------------------------------------ forms
  private formView(f: { id: string; name: string; active: boolean; version: number; sections: Section[]; created_at: string; updated_at: string }) {
    return { id: f.id, name: f.name, active: f.active, version: f.version, sections: f.sections, createdAt: iso(f.created_at) ?? '', updatedAt: iso(f.updated_at) ?? '' };
  }

  private async forms(tx: Db, where: SQL) {
    return (await tx.execute<{ id: string; name: string; active: boolean; version: number; sections: Section[]; created_at: string; updated_at: string }>(sql`
      SELECT f.id, f.name, f.active, f.version, v.sections, f.created_at, f.updated_at FROM qa_forms f JOIN qa_form_versions v ON v.form_id = f.id AND v.version = f.version
      WHERE ${where} ORDER BY f.name, f.id`)).rows;
  }

  async listForms(t: TenantRequestContext) {
    this.readable(t);
    return this.db.withTenant(dbCtx(t), async (tx) => ({ data: (await this.forms(tx, sql`TRUE`)).map((f) => this.formView(f)) }));
  }

  async createForm(t: TenantRequestContext, body: z.output<typeof QaFormInput>) {
    this.assertForms(t);
    return this.db.withTenant(dbCtx(t), async (tx) => {
      try {
        const [f] = (await tx.execute<{ id: string }>(sql`
          INSERT INTO qa_forms (tenant_id, name, active, created_by) VALUES (${t.tenant.id}, ${body.name}, ${body.active}, ${t.principal.userId}) RETURNING id`)).rows;
        const id = f?.id ?? '';
        await tx.execute(sql`INSERT INTO qa_form_versions (tenant_id, form_id, version, sections) VALUES (${t.tenant.id}, ${id}, 1, ${JSON.stringify(body.sections)}::jsonb)`);
        await audit(tx, t.tenant.id, { action: 'qa.form_created', actorId: t.principal.userId, targetType: 'qa_form', targetId: id, details: { name: body.name } });
        const [view] = await this.forms(tx, sql`f.id = ${id}`);
        if (!view) throw new ProblemError('NOT_FOUND');
        return this.formView(view);
      } catch (e) {
        if (isUniqueViolation(e)) throw new ProblemError('CONFLICT', `a form named "${body.name}" exists`);
        throw e;
      }
    });
  }

  /** A change is a new version; evaluations already made keep the version they were scored with. */
  async updateForm(t: TenantRequestContext, id: string, version: number, body: z.output<typeof QaFormInput>) {
    this.assertForms(t);
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const [cur] = (await tx.execute<{ version: number }>(sql`SELECT version FROM qa_forms WHERE id = ${id} FOR UPDATE`)).rows;
      if (!cur) throw new ProblemError('NOT_FOUND');
      if (cur.version !== version) throw new ProblemError('PRECONDITION_FAILED');
      const next = cur.version + 1;
      try {
        await tx.execute(sql`INSERT INTO qa_form_versions (tenant_id, form_id, version, sections) VALUES (${t.tenant.id}, ${id}, ${next}, ${JSON.stringify(body.sections)}::jsonb)`);
        await tx.execute(sql`UPDATE qa_forms SET name = ${body.name}, active = ${body.active}, version = ${next} WHERE id = ${id}`);
      } catch (e) {
        if (isUniqueViolation(e)) throw new ProblemError('CONFLICT', `a form named "${body.name}" exists`);
        throw e;
      }
      // Evaluations not scored yet move to the new version (nothing was scored against the old one).
      await tx.execute(sql`UPDATE qa_evaluations SET form_version = ${next}, answers = '{}' WHERE form_id = ${id} AND status = 'pending'`);
      await audit(tx, t.tenant.id, { action: 'qa.form_updated', actorId: t.principal.userId, targetType: 'qa_form', targetId: id, details: { version: next } });
      const [view] = await this.forms(tx, sql`f.id = ${id}`);
      if (!view) throw new ProblemError('NOT_FOUND');
      return this.formView(view);
    });
  }

  // ------------------------------------------------------------------ sampling
  async sample(t: TenantRequestContext, body: z.output<typeof QaSampleRequest>) {
    authorize(t, 'call_qa.evaluation.manage');
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const [form] = (await tx.execute<{ id: string; version: number; active: boolean }>(sql`SELECT id, version, active FROM qa_forms WHERE id = ${body.formId}`)).rows;
      if (!form) throw new ProblemError('NOT_FOUND', 'no such form');
      if (!form.active) throw new ProblemError('VALIDATION_FAILED', 'the form is not active', { field: 'formId' });
      const s = permissionScope(t.authz, 'call_qa.evaluation.manage');
      const inScope = s.kind === 'all' ? null : t.access.teamMemberIds.filter((u) => u !== t.principal.userId);
      const agents: string[] | null = body.agentIds ?? inScope;
      if (body.agentIds && body.agentIds.some((a) => !this.scoresAgent(t, a))) throw new ProblemError('FORBIDDEN', 'agents of your teams only');
      if (agents && agents.length === 0) return { created: 0, ids: [] };
      const tz = t.tenant.timezone;
      const rows = (await tx.execute<{ id: string }>(sql`
        WITH picked AS (
          SELECT k.id, k.agent_user_id, row_number() OVER (PARTITION BY k.agent_user_id ORDER BY random()) AS n
          FROM calls k
          WHERE k.status = 'ended' AND k.answered_at IS NOT NULL AND k.agent_user_id IS NOT NULL AND k.agent_user_id <> ${t.principal.userId}
            ${agents ? sql`AND k.agent_user_id = ANY(${uuidArray(agents)})` : sql``}
            AND COALESCE(k.talk_sec, 0) >= ${body.minTalkSec}
            AND COALESCE(k.ringing_at, k.created_at) >= (${body.from}::date)::timestamp AT TIME ZONE ${tz}
            AND COALESCE(k.ringing_at, k.created_at) < ((${body.until}::date + 1)::timestamp) AT TIME ZONE ${tz}
            AND NOT EXISTS (SELECT 1 FROM qa_evaluations q WHERE q.call_id = k.id AND q.form_id = ${form.id})
        )
        INSERT INTO qa_evaluations (tenant_id, call_id, agent_user_id, form_id, form_version, evaluator_id)
        SELECT ${t.tenant.id}, p.id, p.agent_user_id, ${form.id}, ${form.version}, ${t.principal.userId} FROM picked p WHERE p.n <= ${body.perAgent}
        ON CONFLICT (tenant_id, call_id, form_id) DO NOTHING RETURNING id`)).rows;
      await audit(tx, t.tenant.id, { action: 'qa.sampled', actorId: t.principal.userId, targetType: 'qa_form', targetId: form.id, details: { created: rows.length, from: body.from, until: body.until, perAgent: body.perAgent } });
      return { created: rows.length, ids: rows.map((r) => r.id) };
    });
  }

  // ------------------------------------------------------------------ evaluations
  private async evalRows(tx: Db, where: SQL, limit = 200): Promise<EvalRow[]> {
    const rows = (await tx.execute<EvalRow>(sql`
      SELECT q.id, q.call_id, q.agent_user_id, a.display_name AS agent_name, q.evaluator_id, e.display_name AS evaluator_name, q.form_id, f.name AS form_name, q.form_version,
        v.sections, q.status, q.answers, q.score::text AS score, q.critical_failed, q.coaching_note, q.coaching_html, q.agent_response, q.completed_at, q.acknowledged_at, q.created_at, q.version,
        k.direction, COALESCE(k.ringing_at, k.created_at) AS started_at, k.talk_sec, k.disposition_code AS disposition
      FROM qa_evaluations q JOIN users a ON a.id = q.agent_user_id JOIN users e ON e.id = q.evaluator_id JOIN qa_forms f ON f.id = q.form_id
        JOIN qa_form_versions v ON v.form_id = q.form_id AND v.version = q.form_version JOIN calls k ON k.id = q.call_id
      WHERE ${where} ORDER BY q.created_at DESC, q.id DESC LIMIT ${limit}`)).rows;
    const labels = await dispositionLabels(tx);
    return rows.map((r) => ({ ...r, disposition_label: r.disposition && (labels.get(r.disposition) ?? r.disposition) }));
  }

  private view(t: TenantRequestContext, r: EvalRow): View {
    const own = r.agent_user_id === t.principal.userId;
    // An agent sees their result once it is scored; a pending evaluation shows nothing of the evaluator's draft.
    const shown = !own || r.status !== 'pending';
    return {
      id: r.id, call: { id: r.call_id, direction: r.direction, startedAt: iso(r.started_at), talkSec: r.talk_sec, disposition: r.disposition, dispositionLabel: r.disposition_label },
      agent: { id: r.agent_user_id, displayName: r.agent_name }, evaluator: { id: r.evaluator_id, displayName: r.evaluator_name },
      form: { id: r.form_id, name: r.form_name, version: r.form_version, sections: r.sections }, status: r.status,
      answers: shown ? r.answers : {}, score: shown && r.score !== null ? Number(r.score) : null, criticalFailed: shown && r.critical_failed,
      coachingNote: shown ? r.coaching_note : null, coachingHtml: shown ? r.coaching_html : null, agentResponse: r.agent_response,
      completedAt: iso(r.completed_at), acknowledgedAt: iso(r.acknowledged_at), createdAt: iso(r.created_at) ?? '', version: r.version,
      canScore: r.status === 'pending' && this.scoresAgent(t, r.agent_user_id), canAcknowledge: own && r.status === 'completed',
    };
  }

  async list(t: TenantRequestContext, q: z.output<typeof QaListQuery>) {
    const visible = this.readable(t);
    const box = q.box === 'todo' ? sql`q.status = 'pending' AND q.evaluator_id = ${t.principal.userId}`
      : q.box === 'done' ? sql`q.status <> 'pending'`
        : q.box === 'mine' ? sql`q.agent_user_id = ${t.principal.userId} AND q.status <> 'pending'`
          : sql`TRUE`;
    return this.db.withTenant(dbCtx(t), async (tx) => ({
      data: (await this.evalRows(tx, sql`${visible} AND ${box} ${q.agentId ? sql`AND q.agent_user_id = ${q.agentId}` : sql``}`)).map((r) => this.view(t, r)),
    }));
  }

  private async one(tx: Db, t: TenantRequestContext, id: string, lock = false): Promise<EvalRow> {
    if (lock) await tx.execute(sql`SELECT 1 FROM qa_evaluations WHERE id = ${id} FOR UPDATE`);
    const [r] = await this.evalRows(tx, sql`q.id = ${id} AND ${this.readable(t)}`, 1);
    // An agent's own evaluation still being scored is not theirs to open yet.
    if (!r || (r.agent_user_id === t.principal.userId && r.status === 'pending')) throw new ProblemError('NOT_FOUND');
    return r;
  }

  async get(t: TenantRequestContext, id: string) {
    return this.db.withTenant(dbCtx(t), async (tx) => this.view(t, await this.one(tx, t, id)));
  }

  /** May `userId` (another member) read evaluation `r` right now? */
  private async readableBy(tenantId: string, userId: string, r: EvalRow): Promise<boolean> {
    if (userId === r.agent_user_id) return true;
    try {
      const ctx = await buildTenantContext(this.db, { userId, sessionId: 'qa-mention', tenantId, amr: [] });
      const s = this.readScope(ctx);
      return s.kind === 'all' || (s.kind === 'scoped' && s.team && ctx.access.teamMemberIds.includes(r.agent_user_id));
    } catch {
      return false;
    }
  }

  /** The coaching note's `@` picker: people who may read the evaluation (never anyone else, B159). */
  async mentionable(t: TenantRequestContext, id: string, q: string) {
    authorize(t, 'call_qa.evaluation.manage');
    const r = await this.db.withTenant(dbCtx(t), (tx) => this.one(tx, t, id));
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const people = await this.db.withTenant(dbCtx(t), async (tx) => (await tx.execute<{ id: string; name: string }>(sql`
      SELECT u.id::text, u.display_name AS name FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.status = 'active' AND m.user_id <> ${t.principal.userId} AND u.display_name ILIKE ${like} ORDER BY u.display_name, u.id LIMIT 60`)).rows);
    const users: { id: string; displayName: string; grantsAccess: boolean }[] = [];
    for (const p of people) {
      if (users.length >= 8) break;
      if (await this.readableBy(t.tenant.id, p.id, r)) users.push({ id: p.id, displayName: p.name, grantsAccess: false });
    }
    return { users, teams: [] };
  }

  async score(t: TenantRequestContext, id: string, version: number, body: z.output<typeof QaScoreInput>) {
    authorize(t, 'call_qa.evaluation.manage');
    const pre = await this.db.withTenant(dbCtx(t), (tx) => this.one(tx, t, id));
    if (!this.scoresAgent(t, pre.agent_user_id)) throw new ProblemError('FORBIDDEN', 'you do not evaluate this agent');
    const rendered = body.coachingNote === null ? null : renderRichText(body.coachingNote);
    const before = pre.coaching_note === null ? new Set<string>() : renderRichText(pre.coaching_note).mentions.users;
    const added = [...(rendered?.mentions.users ?? new Set<string>())].filter((u) => !before.has(u));
    // A mention reaches only who may read the evaluation; anyone else is refused (MEN rules, B159).
    for (const u of added) {
      if (!(await this.readableBy(t.tenant.id, u, pre))) throw new ProblemError('MENTION_TARGET_NO_ACCESS', 'that person cannot see this evaluation', { userId: u });
    }
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const r = await this.one(tx, t, id, true);
      if (r.version !== version) throw new ProblemError('PRECONDITION_FAILED');
      if (r.status !== 'pending') throw new ProblemError('CONFLICT', 'the evaluation is already scored');
      const s = scoreOf(r.sections, body.answers);
      await tx.execute(sql`UPDATE qa_evaluations SET answers = ${JSON.stringify(body.answers)}::jsonb, score = ${s.score}, critical_failed = ${s.criticalFailed},
        coaching_note = ${body.coachingNote === null ? null : JSON.stringify(body.coachingNote)}::jsonb, coaching_html = ${rendered?.html ?? null},
        evaluator_id = ${t.principal.userId}, status = 'completed', completed_at = now(), version = version + 1 WHERE id = ${id}`);
      await audit(tx, t.tenant.id, { action: 'qa.evaluation_scored', actorId: t.principal.userId, targetType: 'qa_evaluation', targetId: id, details: { score: s.score, criticalFailed: s.criticalFailed } });
      // The agent learns their result; mentioned people get a mention notice. Both open the evaluation.
      await notify(tx, t, { users: [r.agent_user_id], kind: 'assigned', sourceType: 'qa_evaluation', sourceId: randomUUID(), recordType: 'qa_evaluation', recordId: id });
      if (added.length) await notify(tx, t, { users: added, kind: 'mention', sourceType: 'qa_evaluation', sourceId: randomUUID(), recordType: 'qa_evaluation', recordId: id });
      return this.view(t, await this.one(tx, t, id));
    });
  }

  async acknowledge(t: TenantRequestContext, id: string, body: z.output<typeof QaAcknowledge>) {
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const r = await this.one(tx, t, id, true);
      if (r.agent_user_id !== t.principal.userId) throw new ProblemError('FORBIDDEN', 'only the evaluated agent acknowledges');
      if (r.status !== 'completed') throw new ProblemError('CONFLICT', 'the evaluation is not waiting for acknowledgement');
      await tx.execute(sql`UPDATE qa_evaluations SET status = 'acknowledged', acknowledged_at = now(), agent_response = ${body.response}, version = version + 1 WHERE id = ${id}`);
      await audit(tx, t.tenant.id, { action: 'qa.evaluation_acknowledged', actorId: t.principal.userId, targetType: 'qa_evaluation', targetId: id, details: { responded: body.response !== null } });
      await notify(tx, t, { users: [r.evaluator_id], kind: 'assigned', sourceType: 'qa_evaluation', sourceId: randomUUID(), recordType: 'qa_evaluation', recordId: id, ...(body.response ? { message: body.response.slice(0, 200) } : {}) });
      return this.view(t, await this.one(tx, t, id));
    });
  }

  async summary(t: TenantRequestContext) {
    const visible = this.readable(t);
    return this.db.withTenant(dbCtx(t), async (tx) => ({
      data: (await tx.execute<{ id: string; name: string; n: number; avg: string | null; critical: number }>(sql`
        SELECT q.agent_user_id AS id, u.display_name AS name, count(*)::int AS n, round(avg(q.score), 2)::text AS avg, count(*) FILTER (WHERE q.critical_failed)::int AS critical
        FROM qa_evaluations q JOIN users u ON u.id = q.agent_user_id WHERE ${visible} AND q.status <> 'pending' GROUP BY 1, 2 ORDER BY 2`)).rows
        .map((r) => ({ agent: { id: r.id, displayName: r.name }, evaluations: r.n, avgScore: r.avg === null ? null : Number(r.avg), criticalFails: r.critical })),
    }));
  }
}
