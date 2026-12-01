import { Inject, Injectable } from '@nestjs/common';
import { cleanText, maskPii, type Packet } from '@flexa/ai-gateway';
import type { AiFeedbackCreate, AiResult, AiSuggestionTask, z } from '@flexa/contracts';
import { sql, type DbHandle } from '@flexa/db';
import { audit } from '../../common/audit';
import { authorize } from '../../common/authorize';
import { ProblemError } from '../../common/problem';
import { dbCtx, type TenantRequestContext } from '../../common/request-context';
import { DB } from '../../infra/tokens';
import { isCrmType } from '../crm/crm-objects';
import { CrmService } from '../crm/crm.service';
import { TasksService } from '../tasks/tasks.service';
import { AiService } from './ai.service';
import { readableNote } from './readable';

// What happened on a record (AIN-01, docs/p12-plan.md §14): its notes the caller may read, quoted short and masked,
// summarized with suggested next steps. A suggestion becomes a task only when the person confirms it (AIN-02); a
// mention inside a note is plain text here and notifies nobody (AIN-04). Feedback on any AI answer (AI15) lives here too.

type Result = z.output<typeof AiResult>;
const NOTES = 50;
const QUOTE_CHARS = 280;
const TITLE: Record<string, string> = { task: 'title', account: 'name', contact: 'fullName', lead: 'fullName', opportunity: 'name', case: 'subject' };

@Injectable()
export class AiNotesService {
  constructor(
    @Inject(DB) private readonly db: DbHandle,
    private readonly ai: AiService,
    private readonly crm: CrmService,
    private readonly tasks: TasksService,
  ) {}

  /** The record as the caller sees it (404 when they may not read it), with field policies applied. */
  private async record(t: TenantRequestContext, type: string, id: string): Promise<Record<string, unknown>> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ProblemError('NOT_FOUND');
    if (type === 'task') return await this.tasks.get(t, id);
    if (isCrmType(type)) return this.crm.get(t, type, id);
    throw new ProblemError('NOT_FOUND');
  }

  async summarize(t: TenantRequestContext, type: string, id: string): Promise<Result> {
    authorize(t, 'ai_assistant.summary.own');
    const view = await this.record(t, type, id);
    const title = typeof view[TITLE[type] ?? ''] === 'string' ? cleanText(maskPii(String(view[TITLE[type] ?? ''])), 140).text : '–';
    const { notes, total } = await this.db.withTenant(dbCtx(t), async (tx) => {
      const where = sql`n.related_type = ${type} AND n.related_id = ${id} AND ${await readableNote(tx, t, sql`n`)}`;
      const rows = (await tx.execute<{ id: string; body_text: string; created_at: string; author: string | null }>(sql`
        SELECT n.id, n.body_text, n.created_at, u.display_name AS author FROM notes n LEFT JOIN users u ON u.id = n.author_id
        WHERE ${where} ORDER BY n.created_at DESC, n.id DESC LIMIT ${NOTES}`)).rows;
      const [c] = (await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM notes n WHERE ${where}`)).rows;
      return { notes: rows, total: c?.n ?? 0 };
    });
    const packet: Packet = {
      subject: `${type} · ${title}`,
      metrics: { notes: { label: 'notes on the record', value: total, unit: 'count' } },
      items: notes.map((n) => ({
        id: `note:${n.id}`, type: 'note', recordId: n.id, link: { type, id },
        title: maskPii(cleanText(n.body_text.replace(/\s+/g, ' '), QUOTE_CHARS).text),
        fields: { date: new Date(n.created_at).toISOString().slice(0, 10), author: n.author ? maskPii(n.author) : null },
      })),
      truncated: Math.max(0, total - notes.length),
    };
    return this.ai.narrate(t, 'notes', packet, {
      task: 'a short account of what happened on this record, its open points, and suggested next steps worded as suggestions',
      sections: ['what_happened', 'open_points', 'suggested_actions'],
    }, { type, id });
  }

  /** AIN-02: the task the person confirmed (and could edit) from a suggestion, with their own right to create tasks. */
  async acceptTask(t: TenantRequestContext, body: z.output<typeof AiSuggestionTask>, ip: string) {
    authorize(t, 'ai_assistant.suggestion.accept');
    await this.record(t, body.related.type, body.related.id);
    const task = await this.tasks.create(t, {
      title: body.title,
      ...(body.dueAt ? { dueAt: body.dueAt } : {}),
      ...(body.related.type === 'task' ? { parentId: body.related.id } : { related: { type: body.related.type, id: body.related.id } }),
    });
    await this.db.withTenant(dbCtx(t), (tx) => audit(tx, t.tenant.id, {
      action: 'ai.suggestion_accepted', actorId: t.principal.userId, targetType: 'task', targetId: (task as { id: string }).id, ip,
      details: { kind: 'task', related: body.related },
    }));
    return task;
  }

  // ------------------------------------------------------------------ feedback (AI15)
  async feedback(t: TenantRequestContext, body: z.output<typeof AiFeedbackCreate>): Promise<{ id: string }> {
    authorize(t, 'ai_assistant.feedback.create');
    const [r] = await this.db.withTenant(dbCtx(t), async (tx) => (await tx.execute<{ id: string }>(sql`
      INSERT INTO ai_feedback (tenant_id, user_id, feature, target_id, rating, reason, note)
      VALUES (${t.tenant.id}, ${t.principal.userId}, ${body.feature}, ${body.targetId}, ${body.rating}, ${body.reason}, ${body.note}) RETURNING id`)).rows);
    if (!r) throw new Error('feedback was not stored');
    return { id: r.id };
  }

  /** Totals per feature, for those who read AI usage (a Manager: their teams' feedback). Notes are not shown. */
  async feedbackSummary(t: TenantRequestContext) {
    const d = authorize(t, 'ai_assistant.audit.read', 'read');
    const team = d.grant.scope !== 'all' ? t.access.teamMemberIds : null;
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const rows = (await tx.execute<{ feature: string; up: number; down: number }>(sql`
        SELECT feature, count(*) FILTER (WHERE rating = 'up')::int AS up, count(*) FILTER (WHERE rating = 'down')::int AS down FROM ai_feedback
        WHERE ${team ? sql`user_id = ANY(${`{${team.join(',')}}`}::uuid[])` : sql`TRUE`} GROUP BY feature ORDER BY feature`)).rows;
      return { data: rows };
    });
  }
}
