import { z } from 'zod';
import { Uuid } from './schemas';

// P11a (docs/p11-plan.md §2–3): list exports and record imports.

export const ExportQuery = z
  .object({
    q: z.string().max(4000).optional(),
    sort: z.string().max(200).optional(),
    fields: z.string().max(2000).optional(),
    format: z.enum(['csv', 'xlsx']).default('csv'),
  })
  .strict();

export const IMPORT_TYPES = ['contact', 'account', 'lead'] as const;
export const ImportType = z.enum(IMPORT_TYPES);
/** Fields a column can go to; `custom.<key>` for a custom field. */
export const IMPORT_FIELDS: Readonly<Record<(typeof IMPORT_TYPES)[number], readonly string[]>> = {
  contact: ['firstName', 'lastName', 'title', 'email', 'phone', 'segments', 'owner', 'descriptionText'],
  account: ['name', 'domain', 'website', 'industry', 'email', 'phone', 'segments', 'owner', 'descriptionText'],
  lead: ['firstName', 'lastName', 'company', 'title', 'email', 'phone', 'segment', 'source', 'owner', 'descriptionText'],
};
export const ImportField = z.string().regex(/^([a-zA-Z]{2,40}|custom\.[a-z][a-z0-9_]{0,62})$/);

export const ImportUploadQuery = z.object({ type: ImportType, name: z.string().trim().min(1).max(255) }).strict();
export const ImportStart = z
  .object({
    /** Column index → field; columns left out are ignored. */
    mapping: z.record(z.string().regex(/^\d{1,3}$/), ImportField).refine((m) => Object.keys(m).length > 0, 'map at least one column'),
    duplicatePolicy: z.enum(['skip', 'update', 'create']).default('skip'),
  })
  .strict()
  .openapi('ImportStart');

const Counts = z.object({ total: z.number().int(), processed: z.number().int(), created: z.number().int(), updated: z.number().int(), skipped: z.number().int(), failed: z.number().int() });
export const ImportView = z
  .object({
    id: Uuid, type: ImportType, fileName: z.string(), fileSize: z.number().int(), format: z.enum(['csv', 'xlsx']),
    headers: z.array(z.string()), sample: z.array(z.array(z.string())),
    /** Proposed from the column names (Turkish and English) until a mapping is set. */
    mapping: z.record(z.string(), z.string()),
    fields: z.array(z.string()),
    duplicatePolicy: z.enum(['skip', 'update', 'create']),
    status: z.enum(['uploaded', 'validating', 'validated', 'queued', 'running', 'done', 'failed', 'cancelled']),
    mode: z.enum(['dry_run', 'run']),
    ...Counts.shape,
    dryRun: Counts.nullable(),
    error: z.string().nullable(),
    createdAt: z.string(), finishedAt: z.string().nullable(),
  })
  .openapi('ImportView');
export const ImportListResponse = z.object({ data: z.array(ImportView) }).openapi('ImportListResponse');

// ------------------------------------------------------------------ a member's personal data (P11a §5, AC-F7-5)
/** Everything the workspace holds about the person (profile, membership, sessions, sign-ins, notifications, comments). */
export const UserDataExport = z.object({ generatedAt: z.string(), profile: z.record(z.string(), z.unknown()).nullable() }).loose().openapi('UserDataExport');
export const UserErase = z.object({ transferTo: Uuid }).strict().openapi('UserErase');
export const UserEraseResult = z.object({ transferred: z.record(z.string(), z.number().int()), anonymized: z.boolean() }).openapi('UserEraseResult');
