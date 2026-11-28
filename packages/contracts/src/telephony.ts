import { z } from 'zod';
import { Uuid } from './schemas';

// P10a: telephony configuration, calls, screen pop, click-to-call (docs/p10-plan.md §1–6).

const Person = z.object({ id: Uuid, displayName: z.string() });
const Phone = z.string().trim().min(3).max(40);
const Cidr = z.string().regex(/^(\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?|[0-9a-fA-F:]{2,39})$/);

// ------------------------------------------------------------------ configuration (A33)
export const ProviderCreate = z
  .object({
    kind: z.literal('webhook_ccaas'),
    name: z.string().trim().min(1).max(120),
    baseUrl: z.url().max(500).refine((u) => /^https?:\/\//.test(u), 'http(s) only'),
    accountId: z.string().trim().min(1).max(200),
    apiToken: z.string().min(1).max(500),
    ipAllowlist: z.array(Cidr).max(50).default([]),
  })
  .strict()
  .openapi('ProviderCreate');
export const ProviderPatch = z
  .object({
    name: z.string().trim().min(1).max(120),
    baseUrl: z.url().max(500),
    accountId: z.string().trim().min(1).max(200),
    apiToken: z.string().min(1).max(500),
    ipAllowlist: z.array(Cidr).max(50),
    status: z.enum(['active', 'disabled']),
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
    source: z.enum(['webhook', 'click_to_call']),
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
