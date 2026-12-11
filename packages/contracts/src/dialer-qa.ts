import { z } from 'zod';
import { Uuid } from './schemas';

// P11d (docs/p11-plan.md §24–27): dialer campaigns over the P10 dialer lists (CC-15) and call quality (CC-17).

const IsoDate = z.iso.date();
const DateTime = z.iso.datetime();
const Person = z.object({ id: Uuid, displayName: z.string() });

// ------------------------------------------------------------------ campaigns
export const DIALER_MODES = ['preview', 'progressive'] as const;
export const DIALER_SKIP_REASONS = ['dnc', 'no_consent', 'agent', 'no_phone'] as const;
/** Minutes until the next attempt after a busy line, no answer or a failed call. */
export const DialerRetry = z
  .object({ busy: z.number().int().min(1).max(10_080), noAnswer: z.number().int().min(1).max(10_080), failed: z.number().int().min(1).max(10_080) })
  .strict();

export const DialerCampaignCreate = z
  .object({
    name: z.string().trim().min(1).max(120),
    listId: Uuid,
    mode: z.enum(DIALER_MODES),
    agentIds: z.array(Uuid).min(1).max(200).refine((x) => new Set(x).size === x.length, 'agents must be distinct'),
    /** The workspace's dialer.retry_rules when left out. */
    maxAttempts: z.number().int().min(1).max(10).optional(),
    retry: DialerRetry.optional(),
  })
  .strict()
  .openapi('DialerCampaignCreate');

export const DialerCampaignPatch = z
  .object({
    name: z.string().trim().min(1).max(120),
    mode: z.enum(DIALER_MODES),
    agentIds: z.array(Uuid).min(1).max(200).refine((x) => new Set(x).size === x.length, 'agents must be distinct'),
    maxAttempts: z.number().int().min(1).max(10),
    retry: DialerRetry,
  })
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'empty patch')
  .openapi('DialerCampaignPatch');

export const DialerCampaignStats = z.object({
  total: z.number().int(),
  pending: z.number().int(),
  inProgress: z.number().int(),
  done: z.number().int(),
  failed: z.number().int(),
  skipped: z.record(z.enum(DIALER_SKIP_REASONS), z.number().int()),
  attempts: z.number().int(),
  answered: z.number().int(),
  /** Answered over the campaign's calls that ended (percent); null before any ended. */
  contactRate: z.number().nullable(),
  perAgent: z.array(z.object({ user: Person, calls: z.number().int(), answered: z.number().int() })),
});

export const DialerCampaignView = z
  .object({
    id: Uuid,
    name: z.string(),
    list: z.object({ id: Uuid, name: z.string() }),
    segment: z.enum(['b2b', 'b2c']),
    team: z.object({ id: Uuid, name: z.string() }).nullable(),
    mode: z.enum(DIALER_MODES),
    agents: z.array(Person),
    maxAttempts: z.number().int(),
    retry: DialerRetry,
    status: z.enum(['draft', 'running', 'paused', 'finished']),
    startedAt: DateTime.nullable(),
    finishedAt: DateTime.nullable(),
    createdBy: Person,
    version: z.number().int(),
    stats: DialerCampaignStats,
  })
  .openapi('DialerCampaignView');
export const DialerCampaignListResponse = z.object({ data: z.array(DialerCampaignView) }).openapi('DialerCampaignListResponse');

/** A campaign as its agents see it (no other agents' figures). */
export const DialerAgentCampaign = z
  .object({ id: Uuid, name: z.string(), mode: z.enum(DIALER_MODES), status: z.enum(['draft', 'running', 'paused', 'finished']), pending: z.number().int(), mine: z.number().int() })
  .openapi('DialerAgentCampaign');
export const DialerAgentCampaignList = z.object({ data: z.array(DialerAgentCampaign) }).openapi('DialerAgentCampaignList');

export const DialerEntryView = z
  .object({
    id: Uuid,
    campaign: z.object({ id: Uuid, name: z.string() }),
    contact: z.object({ id: Uuid, name: z.string() }),
    phone: z.string(),
    segment: z.enum(['b2b', 'b2c']),
    status: z.enum(['pending', 'reserved', 'calling', 'done', 'failed', 'skipped']),
    attempts: z.number().int(),
    lastOutcome: z.enum(['answered', 'busy', 'no_answer', 'failed', 'canceled']).nullable(),
    reservedUntil: DateTime.nullable(),
    callId: Uuid.nullable(),
    openTasks: z.number().int(),
    lastCalls: z.array(z.object({ at: DateTime, direction: z.enum(['in', 'out']), answered: z.boolean(), disposition: z.string().nullable(), dispositionLabel: z.string().nullable() })),
  })
  .openapi('DialerEntryView');
/** The next contact of a preview campaign for the caller; null when nobody is due. */
export const DialerNext = z.object({ entry: DialerEntryView.nullable() }).openapi('DialerNext');

// ------------------------------------------------------------------ quality
const Key = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);
export const QaCriterion = z
  .object({
    key: Key,
    label: z.string().trim().min(1).max(200),
    weight: z.number().int().min(1).max(100),
    type: z.enum(['scale', 'yes_no']),
    /** Highest score of a scale (1–10); 1 for yes/no. */
    max: z.number().int().min(1).max(10).default(1),
    /** Failing it (no, or 0) makes the whole evaluation 0. */
    critical: z.boolean().default(false),
  })
  .strict()
  .refine((c) => c.type === 'scale' || c.max === 1, { message: 'a yes/no criterion has max 1', path: ['max'] });
export const QaSection = z.object({ title: z.string().trim().min(1).max(120), criteria: z.array(QaCriterion).min(1).max(30) }).strict();
export const QaFormInput = z
  .object({ name: z.string().trim().min(1).max(120), sections: z.array(QaSection).min(1).max(10), active: z.boolean().default(true) })
  .strict()
  .superRefine((f, ctx) => {
    const keys = f.sections.flatMap((s) => s.criteria.map((c) => c.key));
    if (new Set(keys).size !== keys.length) ctx.addIssue({ code: 'custom', path: ['sections'], message: 'criterion keys must be unique in a form' });
  })
  .openapi('QaFormInput');
export const QaFormView = z
  .object({ id: Uuid, name: z.string(), active: z.boolean(), version: z.number().int(), sections: z.array(QaSection), createdAt: DateTime, updatedAt: DateTime })
  .openapi('QaFormView');
export const QaFormListResponse = z.object({ data: z.array(QaFormView) }).openapi('QaFormListResponse');

export const QaSampleRequest = z
  .object({
    formId: Uuid,
    /** Agents within the caller's scope; all of them when left out. */
    agentIds: z.array(Uuid).max(200).optional(),
    from: IsoDate,
    until: IsoDate,
    perAgent: z.number().int().min(1).max(50),
    minTalkSec: z.number().int().min(0).max(36_000).default(0),
  })
  .strict()
  .refine((s) => s.from <= s.until, 'from must not be after until')
  .openapi('QaSampleRequest');
export const QaSampleResult = z.object({ created: z.number().int(), ids: z.array(Uuid) }).openapi('QaSampleResult');

export const QA_BOXES = ['todo', 'done', 'mine', 'all'] as const;
export const QaListQuery = z.object({ box: z.enum(QA_BOXES).default('todo'), agentId: Uuid.optional() }).strict();

export const QaEvaluationView = z
  .object({
    id: Uuid,
    call: z.object({ id: Uuid, direction: z.enum(['in', 'out']), startedAt: DateTime.nullable(), talkSec: z.number().int().nullable(), disposition: z.string().nullable(), dispositionLabel: z.string().nullable() }),
    agent: Person,
    evaluator: Person,
    form: z.object({ id: Uuid, name: z.string(), version: z.number().int(), sections: z.array(QaSection) }),
    status: z.enum(['pending', 'completed', 'acknowledged']),
    answers: z.record(z.string(), z.number()),
    score: z.number().nullable(),
    criticalFailed: z.boolean(),
    coachingNote: z.unknown().nullable(),
    coachingHtml: z.string().nullable(),
    agentResponse: z.string().nullable(),
    completedAt: DateTime.nullable(),
    acknowledgedAt: DateTime.nullable(),
    createdAt: DateTime,
    version: z.number().int(),
    /** The caller may score it (evaluator scope) / acknowledge it (the evaluated agent). */
    canScore: z.boolean(),
    canAcknowledge: z.boolean(),
  })
  .openapi('QaEvaluationView');
export const QaEvaluationListResponse = z.object({ data: z.array(QaEvaluationView) }).openapi('QaEvaluationListResponse');

export const QaScoreInput = z
  .object({
    answers: z.record(Key, z.number().int().min(0).max(10)),
    /** ProseMirror JSON; mentions notify people who may read the evaluation. */
    coachingNote: z.unknown().nullable().default(null),
  })
  .strict()
  .openapi('QaScoreInput');
export const QaAcknowledge = z.object({ response: z.string().trim().max(4000).nullable().default(null) }).strict().openapi('QaAcknowledge');

export const QaSummary = z
  .object({ data: z.array(z.object({ agent: Person, evaluations: z.number().int(), avgScore: z.number().nullable(), criticalFails: z.number().int() })) })
  .openapi('QaSummary');
