import { z } from 'zod';
import { Uuid } from './schemas';

// P10a: telephony configuration, calls, screen pop, click-to-call (docs/p10-plan.md §1–6).
// P10b: wrap-up, agent state, callbacks, recordings, live monitoring, connection and reconciliation (§8–15).

const Person = z.object({ id: Uuid, displayName: z.string() });
const Phone = z.string().trim().min(3).max(40);
const Cidr = z.string().regex(/^(\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?|[0-9a-fA-F:]{2,39})$/);

// ------------------------------------------------------------------ configuration (A33)
/** Asterisk ARI (P10c, §22): the Stasis app, how trunk and agent channels are named, where outbound calls go. */
export const AriOptions = z
  .object({
    appName: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/).default('flexa'),
    /** Channel names of the trunk (the customer's leg) start with this, e.g. `PJSIP/trunk`. */
    trunkPrefix: z.string().regex(/^[A-Za-z0-9/_.-]{2,80}$/).default('PJSIP/trunk'),
    /** Dialplan context that dials the customer once the agent's phone answers. */
    outboundContext: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/).default('from-flexa'),
    /** Agents' channel technology: an agent channel is `<tech>/<extension>-<n>`. */
    agentTech: z.enum(['PJSIP', 'SIP', 'IAX2']).default('PJSIP'),
  })
  .strict()
  .openapi('AriOptions');
const ProviderBase = {
  name: z.string().trim().min(1).max(120),
  baseUrl: z.url().max(500).refine((u) => /^https?:\/\//.test(u), 'http(s) only'),
  /** CCaaS account id, or the ARI user. */
  accountId: z.string().trim().min(1).max(200),
  /** CCaaS API token, or the ARI password. */
  apiToken: z.string().min(1).max(500),
  ipAllowlist: z.array(Cidr).max(50).default([]),
};
export const ProviderCreate = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('webhook_ccaas'), ...ProviderBase }).strict(),
    z.object({ kind: z.literal('asterisk_ari'), ...ProviderBase, options: AriOptions.default({ appName: 'flexa', trunkPrefix: 'PJSIP/trunk', outboundContext: 'from-flexa', agentTech: 'PJSIP' }) }).strict(),
  ])
  .openapi('ProviderCreate');
export const ProviderPatch = z
  .object({
    name: z.string().trim().min(1).max(120),
    baseUrl: z.url().max(500),
    accountId: z.string().trim().min(1).max(200),
    apiToken: z.string().min(1).max(500),
    ipAllowlist: z.array(Cidr).max(50),
    status: z.enum(['active', 'disabled']),
    /** Asterisk ARI only. */
    options: AriOptions,
  })
  .partial()
  .strict()
  .openapi('ProviderPatch');
export const ProviderView = z
  .object({
    id: Uuid, kind: z.string(), name: z.string(), baseUrl: z.string(), accountId: z.string(), ipAllowlist: z.array(z.string()), status: z.enum(['active', 'disabled']),
    /** Path of the webhook the provider calls (signed with the secret). */
    webhookPath: z.string(),
    lastEventAt: z.string().nullable(),
    lastTest: z.object({ at: z.string(), ok: z.boolean(), error: z.string().nullable() }).nullable(),
    capabilities: z.record(z.string(), z.boolean()),
    connection: z.enum(['connected', 'lost']),
    lastReconciledAt: z.string().nullable(),
    /** Asterisk ARI options (empty for a webhook provider). */
    options: z.record(z.string(), z.string()),
    version: z.number().int(),
  })
  .openapi('ProviderView');
/** The webhook secret is shown once, when created or rotated. */
export const ProviderSecret = z.object({ provider: ProviderView, webhookSecret: z.string() }).openapi('ProviderSecret');
export const ProviderTest = z.object({ ok: z.boolean(), error: z.string().nullable() }).openapi('ProviderTest');
export const NumberCreate = z.object({ providerId: Uuid, number: Phone, label: z.string().trim().max(120).default(''), queueId: Uuid.nullable().default(null) }).strict().openapi('NumberCreate');
export const TelephonyQueueCreate = z.object({ providerId: Uuid, queueRef: z.string().trim().min(1).max(80), name: z.string().trim().min(1).max(120), teamId: Uuid.nullable().default(null) }).strict().openapi('TelephonyQueueCreate');
export const ExtensionSet = z.object({ providerId: Uuid, extension: z.string().regex(/^[0-9A-Za-z*#_.-]{1,40}$/), userId: Uuid }).strict().openapi('ExtensionSet');
export const TelephonyConfigView = z
  .object({
    providers: z.array(ProviderView),
    numbers: z.array(z.object({ id: Uuid, providerId: Uuid, e164: z.string(), label: z.string(), queueId: Uuid.nullable() })),
    queues: z.array(z.object({ id: Uuid, providerId: Uuid, queueRef: z.string(), name: z.string(), teamId: Uuid.nullable() })),
    extensions: z.array(z.object({ providerId: Uuid, extension: z.string(), user: Person })),
  })
  .openapi('TelephonyConfigView');
export const DncCreate = z.object({ number: Phone, reason: z.string().trim().max(300).default('') }).strict().openapi('DncCreate');
export const DncListResponse = z.object({ data: z.array(z.object({ e164: z.string(), reason: z.string(), createdBy: Person, createdAt: z.string() })) }).openapi('DncListResponse');

// ------------------------------------------------------------------ calls
export const CallStatus = z.enum(['ringing', 'answered', 'held', 'ended']);
const Related = z.object({ type: z.enum(['contact', 'account', 'lead']), id: Uuid, name: z.string() });
export const CallView = z
  .object({
    id: Uuid, direction: z.enum(['in', 'out']), from: z.string(), to: z.string(), status: CallStatus,
    cause: z.enum(['completed', 'busy', 'no_answer', 'failed', 'canceled']).nullable(),
    ringingAt: z.string().nullable(), answeredAt: z.string().nullable(), endedAt: z.string().nullable(),
    heldSec: z.number().int(), durationSec: z.number().int().nullable(), talkSec: z.number().int().nullable(),
    agent: Person.nullable(), queue: z.object({ id: Uuid, name: z.string() }).nullable(), related: Related.nullable(),
    source: z.enum(['webhook', 'click_to_call', 'manual', 'reconciliation']),
    /** The wrap-up (CC-09): outcome code with its label, the note rendered on the server. */
    wrapUp: z.object({ code: z.string(), label: z.string(), noteHtml: z.string().nullable(), at: z.string(), by: Person.nullable() }).nullable(),
    /** PCI: the recording is paused right now. */
    recordingPaused: z.boolean(),
  })
  .openapi('CallView');
export const CallListQuery = z
  .object({ status: CallStatus.optional(), mine: z.enum(['true', 'false']).optional(), cursor: Uuid.optional(), limit: z.coerce.number().int().min(1).max(100).default(50) })
  .strict();
export const CallListResponse = z.object({ data: z.array(CallView), nextCursor: Uuid.nullable() }).openapi('CallListResponse');
/** What the agent may see about the caller: matches they may read, or nothing at all (CC-05). */
export const ScreenPop = z
  .object({
    call: CallView,
    known: z.boolean(),
    matches: z.array(z.object({ type: z.enum(['contact', 'account', 'lead']), id: Uuid, name: z.string(), segments: z.array(z.enum(['b2b', 'b2c'])), accountName: z.string().nullable() })),
  })
  .openapi('ScreenPop');
export const CallLink = z.object({ type: z.enum(['contact', 'account', 'lead']), id: Uuid }).strict().openapi('CallLink');
export const ClickToCall = z
  .object({ related: z.object({ type: z.enum(['contact', 'account', 'lead']), id: Uuid }).strict(), contactPointId: Uuid })
  .strict()
  .openapi('ClickToCall');

// ------------------------------------------------------------------ wrap-up (CC-08, CC-09)
const Disposition = z.object({ code: z.string(), label: z.string(), requiresNote: z.boolean(), followUp: z.enum(['none', 'task', 'callback']) });
export const DispositionListResponse = z
  .object({ codes: z.array(Disposition), wrapUpSeconds: z.number().int(), breakReasons: z.array(z.string()) })
  .openapi('DispositionListResponse');
export const WrapUp = z
  .object({
    dispositionCode: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/),
    /** ProseMirror JSON (mentions allowed when the call has a customer record). */
    note: z.unknown().nullable().default(null),
    /** Required when the code is followed by a callback. */
    callbackAt: z.iso.datetime({ offset: true }).nullable().default(null),
    /** The task a code followed by a task creates (default: the code's label). */
    taskTitle: z.string().trim().min(1).max(200).nullable().default(null),
  })
  .strict()
  .openapi('WrapUp');

// ------------------------------------------------------------------ agent state (CC-10)
export const AgentState = z.enum(['offline', 'ready', 'on_call', 'wrap_up', 'break']);
export const AgentStateView = z
  .object({
    state: AgentState, reason: z.string().nullable(), since: z.string(), callId: Uuid.nullable(),
    /** The PBX did not take the change (the state here still changed); shown to the agent. */
    syncError: z.string().nullable(),
  })
  .openapi('AgentStateView');
export const AgentStateSet = z
  .object({ state: z.enum(['ready', 'break', 'offline']), reason: z.string().trim().min(1).max(80).nullable().default(null) })
  .strict()
  .openapi('AgentStateSet');
export const AgentBoardResponse = z
  .object({
    data: z.array(z.object({
      user: Person, state: AgentState, reason: z.string().nullable(), since: z.string(),
      call: z.object({ id: Uuid, direction: z.enum(['in', 'out']), status: CallStatus, since: z.string().nullable(), monitoredBy: z.array(Person) }).nullable(),
    })),
    /** What the caller may do on a call shown here (the live monitoring policy and the role decide). */
    monitorModes: z.array(z.enum(['listen', 'whisper', 'barge'])),
  })
  .openapi('AgentBoardResponse');

// ------------------------------------------------------------------ callbacks (CC-11)
export const CallbackView = z
  .object({
    id: Uuid, number: z.string(), dueAt: z.string(), note: z.string().nullable(), status: z.enum(['pending', 'done', 'canceled']),
    owner: Person.nullable(), queue: z.object({ id: Uuid, name: z.string() }).nullable(), related: Related.nullable(), callId: Uuid.nullable(),
    /** Fell to the queue because its owner was not available when it came due. */
    queuedAt: z.string().nullable(), createdAt: z.string(), version: z.number().int(),
  })
  .openapi('CallbackView');
export const CallbackListQuery = z.object({ scope: z.enum(['mine', 'queue', 'team']).default('mine'), status: z.enum(['pending', 'done', 'canceled']).default('pending') }).strict();
export const CallbackListResponse = z.object({ data: z.array(CallbackView) }).openapi('CallbackListResponse');
export const CallbackCreate = z
  .object({
    related: z.object({ type: z.enum(['contact', 'account', 'lead']), id: Uuid }).strict(),
    contactPointId: Uuid,
    dueAt: z.iso.datetime({ offset: true }),
    note: z.string().trim().max(2000).nullable().default(null),
  })
  .strict()
  .openapi('CallbackCreate');
export const CallbackComplete = z.object({ outcome: z.enum(['done', 'canceled']) }).strict().openapi('CallbackComplete');

// ------------------------------------------------------------------ recordings (CC-12)
export const RecordingView = z
  .object({
    id: Uuid, callId: Uuid, status: z.enum(['pending', 'stored', 'failed', 'deleted']), durationSec: z.number().int().nullable(),
    storedAt: z.string().nullable(), deleteAfter: z.string().nullable(), pauses: z.array(z.object({ from: z.string(), to: z.string().nullable() })),
  })
  .openapi('RecordingView');
export const RecordingListResponse = z.object({ data: z.array(RecordingView) }).openapi('RecordingListResponse');
/** A short-lived link to the audio, bound to the listener; every issue is audited. */
export const RecordingListen = z.object({ url: z.string(), expiresAt: z.string() }).openapi('RecordingListen');
export const RecordingPauseView = z.object({ paused: z.boolean() }).openapi('RecordingPauseView');

// ------------------------------------------------------------------ live monitoring (CC-13)
export const MonitorStart = z.object({ mode: z.enum(['listen', 'whisper', 'barge']) }).strict().openapi('MonitorStart');
export const MonitorView = z.object({ callId: Uuid, mode: z.enum(['listen', 'whisper', 'barge']), startedAt: z.string() }).openapi('MonitorView');

// ------------------------------------------------------------------ connection, manual mode, reconciliation (CC-21)
export const TelephonyStatus = z
  .object({
    /** No active provider is reachable: calls are logged by hand until it is back. */
    manualMode: z.boolean(),
    providers: z.array(z.object({ id: Uuid, name: z.string(), connection: z.enum(['connected', 'lost']), changedAt: z.string().nullable(), lastReconciledAt: z.string().nullable() })),
  })
  .openapi('TelephonyStatus');
export const ManualCall = z
  .object({
    direction: z.enum(['in', 'out']),
    number: Phone,
    related: z.object({ type: z.enum(['contact', 'account', 'lead']), id: Uuid }).strict().nullable().default(null),
    startedAt: z.iso.datetime({ offset: true }),
    durationSec: z.number().int().min(0).max(86_400),
    dispositionCode: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/),
    note: z.unknown().nullable().default(null),
  })
  .strict()
  .openapi('ManualCall');
export const ReconciliationView = z
  .object({
    id: Uuid, providerId: Uuid, trigger: z.enum(['schedule', 'reconnect', 'manual', 'import']), windowFrom: z.string(), windowTo: z.string(), ranAt: z.string(),
    cdrCount: z.number().int(), createdCalls: z.number().int(), completedCalls: z.number().int(), mergedManual: z.number().int(),
    mismatches: z.array(z.object({ callId: Uuid, field: z.string(), ours: z.number().nullable(), cdr: z.number().nullable() })), error: z.string().nullable(),
  })
  .openapi('ReconciliationView');
export const ReconciliationListResponse = z.object({ data: z.array(ReconciliationView) }).openapi('ReconciliationListResponse');
