import { z } from 'zod';
import { Uuid } from './schemas';
import { AgentState } from './telephony';

// P11c (docs/p11-plan.md §15–22): the manager's board, reassignment and hand-over, team activity, wallboard queues and
// the leaderboard. Every figure is the caller's own scope (reports.view for people and records, A32 for queues).

const IsoDate = z.iso.date();
const DateTime = z.iso.datetime();
/** A decimal amount in the tenant currency. */
const Money = z.string();
const Person = z.object({ id: Uuid, displayName: z.string() });

export const MANAGER_PERIODS = ['today', 'week', 'month'] as const;
export const ManagerPeriod = z.enum(MANAGER_PERIODS);
export const ManagerPeriodQuery = z.object({ period: ManagerPeriod.default('today') }).strict();

// ------------------------------------------------------------------ board (MGR-02)
const TaskFigures = z.object({ open: z.number().int(), overdue: z.number().int(), closed: z.number().int() });
/** Amounts are null when the amount field is hidden from the caller (field-level security). */
const B2bFigures = z.object({ open: z.number().int(), pipelineValue: Money.nullable(), stale: z.number().int(), wonCount: z.number().int(), wonAmount: Money.nullable() });
const B2cFigures = z.object({ orders: z.number().int(), revenue: Money });
const CallFigures = z.object({ count: z.number().int(), answered: z.number().int(), ahtSec: z.number().nullable() });
export const BOARD_ALERTS = ['overdue', 'stale', 'target_at_risk'] as const;

export const BoardPerson = z.object({
  user: Person,
  tasks: TaskFigures.nullable(),
  b2b: B2bFigures.nullable(),
  b2c: B2cFigures.nullable(),
  calls: CallFigures.extend({ state: AgentState, stateSince: DateTime.nullable() }).nullable(),
  targets: z.array(z.object({ id: Uuid, metric: z.string(), targetValue: z.string(), actual: z.string(), progress: z.number(), elapsed: z.number(), atRisk: z.boolean() })),
  alerts: z.array(z.enum(BOARD_ALERTS)),
});

export const ManagerBoard = z
  .object({
    period: z.object({ from: IsoDate, until: IsoDate }),
    scope: z.enum(['team', 'all']),
    currency: z.string(),
    generatedAt: DateTime,
    /** Which parts the caller gets: a module off, a segment they lack, or a field hidden from them (a date, a grouping
     *  or a measure the part needs) leaves the part out; the rest of the board stays. */
    sections: z.object({ tasks: z.boolean(), b2b: z.boolean(), b2c: z.boolean(), calls: z.boolean(), targets: z.boolean() }),
    people: z.array(BoardPerson),
    /** Over every record in scope (people no longer listed included). */
    totals: z.object({ tasks: TaskFigures.nullable(), b2b: B2bFigures.nullable(), b2c: B2cFigures.nullable(), calls: CallFigures.nullable() }),
    /** Approvals waiting for the caller's decision; null without the approval inbox. */
    pendingApprovals: z.number().int().nullable(),
  })
  .openapi('ManagerBoard');

// ------------------------------------------------------------------ reassignment (MGR-03)
export const REASSIGN_TYPES = ['task', 'lead', 'contact', 'account', 'opportunity', 'case', 'callback'] as const;
export const ReassignType = z.enum(REASSIGN_TYPES);
/** The most records of one type one reassignment moves (B153). */
export const REASSIGN_MAX = 5000;

export const ReassignPreviewQuery = z.object({ from: Uuid }).strict();
export const ReassignPreview = z
  .object({
    from: Person,
    /** What the caller may move, per type: open and closed (or, for types without a close, all as open). */
    types: z.array(z.object({ type: ReassignType, open: z.number().int(), closed: z.number().int() })),
    /** Records of the person the caller cannot move (outside their scope): counted, never listed. */
    outOfScope: z.number().int(),
    /** People the caller may give records to. */
    candidates: z.array(Person),
  })
  .openapi('ReassignPreview');

export const ReassignRequest = z
  .object({
    from: Uuid,
    to: Uuid,
    types: z.array(ReassignType).min(1).refine((x) => new Set(x).size === x.length, 'types must be distinct'),
    openOnly: z.boolean().default(true),
  })
  .strict()
  .refine((r) => r.from !== r.to, { message: 'from and to must differ', path: ['to'] })
  .openapi('ReassignRequest');

export const ReassignResult = z
  .object({ moved: z.record(z.string(), z.number().int()), total: z.number().int() })
  .openapi('ReassignResult');

// ------------------------------------------------------------------ hand-over of a leaving member (MGR-03)
export const HandoverRequest = z
  .object({
    userId: Uuid,
    /** Who receives each type; `default` for the types not named. */
    to: z.object({ default: Uuid }).catchall(Uuid),
    openOnly: z.boolean().default(false),
    /** Also remove the person from their teams and queues. */
    removeMemberships: z.boolean().default(false),
    /** Also suspend the membership (their sessions end). */
    suspend: z.boolean().default(false),
  })
  .strict()
  .superRefine((r, ctx) => {
    for (const [k, v] of Object.entries(r.to)) {
      if (k !== 'default' && !(REASSIGN_TYPES as readonly string[]).includes(k)) ctx.addIssue({ code: 'custom', path: ['to', k], message: 'unknown record type' });
      if (v === r.userId) ctx.addIssue({ code: 'custom', path: ['to', k], message: 'records cannot go back to the leaving person' });
    }
  })
  .openapi('HandoverRequest');

export const HandoverView = z
  .object({
    id: Uuid,
    user: Person,
    by: Person,
    moved: z.record(z.string(), z.number().int()),
    /** Workspace views, shared reports and their schedules given to the default receiver. */
    shared: z.object({ views: z.number().int(), reports: z.number().int() }),
    /** Approvals the person asked for that are still waiting (left as they are, listed for follow-up). */
    pendingRequests: z.number().int(),
    removedMemberships: z.boolean(),
    suspended: z.boolean(),
    createdAt: DateTime,
  })
  .openapi('HandoverView');
export const HandoverListQuery = z.object({ userId: Uuid.optional() }).strict();
export const HandoverListResponse = z.object({ data: z.array(HandoverView) }).openapi('HandoverListResponse');

// ------------------------------------------------------------------ team activity (MGR-08)
export const ACTIVITY_KINDS = ['created', 'field_changed', 'status_changed', 'assigned', 'deleted', 'restored', 'converted', 'merged', 'comment', 'attachment', 'email_log', 'call_log'] as const;
export const TeamActivityQuery = z
  .object({ period: ManagerPeriod.default('week'), userId: Uuid.optional(), before: z.string().max(200).optional() })
  .strict();
export const TeamActivity = z
  .object({
    period: z.object({ from: IsoDate, until: IsoDate }),
    people: z.array(z.object({
      user: Person,
      /** Timeline events the person caused, by kind. */
      events: z.record(z.string(), z.number().int()),
      tasksClosed: z.number().int(),
      signIns: z.number().int(),
      lastActiveAt: DateTime.nullable(),
    })),
    /** The chosen person's events, newest first; a record the caller cannot read shows without its name. */
    feed: z.array(z.object({ id: Uuid, kind: z.string(), recordType: z.string(), recordId: Uuid, recordName: z.string().nullable(), readable: z.boolean(), at: DateTime })).nullable(),
    nextCursor: z.string().nullable(),
  })
  .openapi('TeamActivity');

// ------------------------------------------------------------------ wallboard queues (CC-14)
export const WallboardQueue = z.object({
  id: Uuid,
  name: z.string(),
  team: Person.nullable(),
  waiting: z.number().int(),
  longestWaitSec: z.number().int().nullable(),
  offered: z.number().int(),
  answered: z.number().int(),
  abandoned: z.number().int(),
  /** Percentages over the calls that ended today; null when none did. */
  abandonRate: z.number().nullable(),
  serviceLevel: z.number().nullable(),
  asaSec: z.number().nullable(),
  agents: z.object({ ready: z.number().int(), onCall: z.number().int(), wrapUp: z.number().int(), onBreak: z.number().int() }),
});
export const WallboardQueues = z
  .object({ day: IsoDate, thresholdSeconds: z.number().int(), generatedAt: DateTime, data: z.array(WallboardQueue) })
  .openapi('WallboardQueues');

// ------------------------------------------------------------------ leaderboard (TRK-06)
export const LEADERBOARD_METRICS = ['wonAmount', 'wonCount', 'revenue', 'callsAnswered', 'tasksClosed'] as const;
export const LeaderboardMetric = z.enum(LEADERBOARD_METRICS);
export const LeaderboardQuery = z.object({ metric: LeaderboardMetric.optional(), period: ManagerPeriod.default('month') }).strict();
export const Leaderboard = z
  .object({
    metric: LeaderboardMetric,
    metrics: z.array(LeaderboardMetric),
    audience: z.enum(['team', 'all']),
    period: z.object({ from: IsoDate, until: IsoDate }),
    currency: z.string(),
    rows: z.array(z.object({ rank: z.number().int(), user: Person, value: z.union([z.number(), z.string()]), me: z.boolean() })),
  })
  .openapi('Leaderboard');
