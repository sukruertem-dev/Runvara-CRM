import { Inject, Injectable } from '@nestjs/common';
import { recordScope } from '@flexa/authz';
import { SEARCH_TYPES, type SearchQuery, type z } from '@flexa/contracts';
import { sql, type Db, type DbHandle, type SQL } from '@flexa/db';
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import { hiddenFields, recordPredicate, uuidArray } from '../../common/record-access';
import { dbCtx, type TenantRequestContext } from '../../common/request-context';
import { DB } from '../../infra/tokens';
import { CRM } from '../crm/crm-objects';
import { phoneCountry } from '../crm/crm.service';
import { TASK_SHAPE, taskReadPredicate } from '../tasks/tasks.service';

// P11a (docs/p11-plan.md §1, AC-F7-2): one search over tasks and CRM records. Each type is searched only when the
// caller may read it, and only among the records they may read (the same predicate as the lists): a record they
// cannot see is not a result and not a count. Text matches the stored `fts` vector (folded, Turkish and English
// stems); typos match the folded name by trigram word similarity; an e-mail or phone matches contact points exactly.

type SType = (typeof SEARCH_TYPES)[number];
type Hit = { type: SType; id: string; name: string; body: string | null; seg: 'b2b' | 'b2c' | 'both' | null; via: 'text' | 'fuzzy' | 'contact_point'; score: number };
const FUZZY_THRESHOLD = 0.4;
/** Index matches ranked per type: enough for the best results of a common word without ranking thousands of rows. */
const CANDIDATES = 500;

/** Turkish letters to plain ones, lower case: the same fold as `app.search_fold`, one character for one. */
const FOLD: Record<string, string> = { 'İ': 'i', 'I': 'i', 'ı': 'i', 'Ş': 's', 'ş': 's', 'Ğ': 'g', 'ğ': 'g', 'Ü': 'u', 'ü': 'u', 'Ö': 'o', 'ö': 'o', 'Ç': 'c', 'ç': 'c', 'Â': 'a', 'â': 'a', 'Î': 'i', 'î': 'i', 'Û': 'u', 'û': 'u' };
export function fold(s: string): string {
  let out = '';
  for (const ch of s) {
    const f = FOLD[ch] ?? ch.toLowerCase();
    out += f.length === ch.length ? f : ch;
  }
  return out;
}

/** The text in pieces, the query's words marked (case and Turkish letters ignored). */
export function highlight(text: string, q: string): { text: string; match: boolean }[] {
  const words = [...new Set(fold(q).split(/[^\p{L}\p{N}@.+]+/u).filter((w) => w.length >= 2))].sort((a, b) => b.length - a.length);
  const f = fold(text);
  const marks = new Array<boolean>(text.length).fill(false);
  for (const w of words) {
    for (let i = f.indexOf(w); i >= 0; i = f.indexOf(w, i + w.length)) for (let k = i; k < i + w.length; k += 1) marks[k] = true;
  }
  const out: { text: string; match: boolean }[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const m = marks[i] ?? false;
    const last = out.at(-1);
    if (last && last.match === m) last.text += text.charAt(i);
    else out.push({ text: text.charAt(i), match: m });
  }
  return out;
}

/** A window of the body around its first hit (null when the query's words are not in it). */
function snippet(body: string | null, q: string): { text: string; match: boolean }[] | null {
  if (!body) return null;
  const f = fold(body);
  const words = fold(q).split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2);
  const at = Math.min(...words.map((w) => f.indexOf(w)).filter((i) => i >= 0));
  if (!Number.isFinite(at)) return null;
  const start = Math.max(0, at - 50);
  const end = Math.min(body.length, at + 110);
  const parts = highlight(body.slice(start, end).replace(/\s+/g, ' '), q);
  if (start > 0) parts.unshift({ text: '…', match: false });
  if (end < body.length) parts.push({ text: '…', match: false });
  return parts;
}

interface TypeDef { from: SQL; name: SQL; body: SQL; seg: SQL; live: SQL }
const IDENTITY_SEG = sql`(CASE WHEN cardinality(t.segments) = 2 THEN 'both' ELSE t.segments[1]::text END)`;
const DEFS: Record<SType, TypeDef> = {
  task: { from: TASK_SHAPE.from, name: sql`t.title`, body: sql`t.description_text`, seg: sql`t.segment::text`, live: sql`t.deleted_at IS NULL` },
  contact: { from: CRM.contact.from, name: sql`t.full_name`, body: sql`t.description_text`, seg: IDENTITY_SEG, live: sql`t.deleted_at IS NULL AND t.merged_into IS NULL` },
  account: { from: CRM.account.from, name: sql`t.name`, body: sql`t.description_text`, seg: IDENTITY_SEG, live: sql`t.deleted_at IS NULL AND t.merged_into IS NULL` },
  lead: { from: CRM.lead.from, name: sql`(t.full_name || ' ' || coalesce(t.company, ''))`, body: sql`t.description_text`, seg: sql`t.segment::text`, live: sql`t.deleted_at IS NULL` },
  opportunity: { from: CRM.opportunity.from, name: sql`t.name`, body: sql`t.description_text`, seg: sql`t.segment::text`, live: sql`t.deleted_at IS NULL` },
  case: { from: CRM.case.from, name: sql`t.subject`, body: sql`t.description_text`, seg: sql`t.segment::text`, live: sql`t.deleted_at IS NULL` },
};
const resourceOf = (type: SType) => (type === 'task' ? 'core.task' : CRM[type].resource);

@Injectable()
export class SearchService {
  constructor(@Inject(DB) private readonly db: DbHandle) {}

  /** Types the caller may read (module on, some read scope), narrowed by `types=`. */
  private readable(t: TenantRequestContext, wanted: string | undefined): SType[] {
    const asked = wanted ? new Set(wanted.split(',').map((s) => s.trim())) : null;
    return SEARCH_TYPES.filter((type) => (!asked || asked.has(type)) && recordScope(t.authz, 'read', resourceOf(type)).kind !== 'none');
  }

  private predicate(tx: Db, t: TenantRequestContext, type: SType): Promise<SQL> {
    return type === 'task' ? taskReadPredicate(tx, t) : recordPredicate(tx, t, CRM[type].shape, 'read');
  }

  /** One type: words (`text`, the stored vector) or, as a second pass, typos in the name (`fuzzy`, trigram). Under RLS
   *  neither operator may run ahead of the row filters (they are not leakproof), so every row of the tenant's segments
   *  is checked: the fuzzy pass, the costlier one, runs only when the words found too little (B145). */
  private async byText(tx: Db, t: TenantRequestContext, type: SType, q: string, limit: number, mode: 'text' | 'fuzzy'): Promise<Hit[]> {
    const d = DEFS[type];
    // Field-level security: a hidden description is neither matched nor shown; the name still is.
    const bodyHidden = hiddenFields(t, type).has('description') || hiddenFields(t, type).has('descriptionText');
    const vector = bodyHidden ? sql`ts_filter(t.fts, '{a}')` : sql`t.fts`;
    const pred = await this.predicate(tx, t, type);
    // The query written inline (immutable functions of a parameter, folded at plan time), so the GIN indexes on `fts`
    // and on the folded name are used; candidates are taken from the indexes first (at most 500), then ranked.
    const ts = sql`(websearch_to_tsquery('simple', app.search_fold(${q})) || websearch_to_tsquery('turkish', ${q}) || websearch_to_tsquery('english', ${q}))`;
    const f = sql`app.search_fold(${q})`;
    const rows = (await tx.execute<{ id: string; name: string; body: string | null; seg: Hit['seg']; text_hit: boolean; score: number }>(sql`
      WITH m AS MATERIALIZED (
        SELECT t.id FROM ${d.from}
        WHERE ${d.live} AND ${mode === 'text' ? sql`${vector} @@ ${ts}` : sql`${f} <% app.search_fold(${d.name}) AND NOT (${vector} @@ ${ts})`} AND ${pred}
        LIMIT ${CANDIDATES}
      )
      SELECT t.id::text AS id, ${d.name} AS name, ${bodyHidden ? sql`NULL::text` : sql`left(${d.body}, 4000)`} AS body, ${d.seg} AS seg,
        (${vector} @@ ${ts}) AS text_hit, (ts_rank(${vector}, ${ts}) + word_similarity(${f}, app.search_fold(${d.name})))::float8 AS score
      FROM ${d.from} JOIN m ON m.id = t.id
      ORDER BY score DESC, t.id LIMIT ${limit}`)).rows;
    return rows.map((r) => ({ type, id: r.id, name: r.name, body: r.body, seg: r.seg, via: r.text_hit ? 'text' : 'fuzzy', score: r.score }));
  }

  /** An e-mail address or a phone number: the people and companies holding it. */
  private async byContactPoint(tx: Db, t: TenantRequestContext, types: readonly SType[], q: string, limit: number): Promise<Hit[]> {
    const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(q) ? q.toLowerCase() : null;
    const phone = /^[+\d][\d\s()-]{5,}$/.test(q) ? (parsePhoneNumberFromString(q, phoneCountry(t.tenant.locale))?.number ?? null) : null;
    if (!email && !phone) return [];
    const out: Hit[] = [];
    for (const type of types) {
      if (type !== 'contact' && type !== 'account' && type !== 'lead') continue;
      // Field-level security: hidden contact points are neither shown nor searched (as on the lists, customer-mask.ts).
      if (hiddenFields(t, type).has('contactPoints')) continue;
      const owners = (await tx.execute<{ id: string }>(sql`
        SELECT DISTINCT owner_id::text AS id FROM contact_points WHERE owner_type = ${type}
          AND (${email ? sql`lower(value) = ${email}` : sql`FALSE`} OR ${phone ? sql`e164 = ${phone}` : sql`FALSE`}) LIMIT 50`)).rows.map((r) => r.id);
      if (!owners.length) continue;
      const d = DEFS[type];
      const pred = await this.predicate(tx, t, type);
      const rows = (await tx.execute<{ id: string; name: string; seg: Hit['seg'] }>(sql`
        SELECT t.id::text AS id, ${d.name} AS name, ${d.seg} AS seg FROM ${d.from}
        WHERE ${d.live} AND t.id = ANY(${uuidArray(owners)}) AND ${pred} ORDER BY t.id LIMIT ${limit}`)).rows;
      for (const r of rows) out.push({ type, id: r.id, name: r.name, body: null, seg: r.seg, via: 'contact_point', score: 10 });
    }
    return out;
  }

  async search(t: TenantRequestContext, query: z.infer<typeof SearchQuery>) {
    const types = this.readable(t, query.types);
    // The types are searched side by side (one transaction each); typos only when the words found too little.
    const pass = (mode: 'text' | 'fuzzy') => Promise.all(types.map((type) => this.db.withTenant(dbCtx(t), async (tx) => {
      if (mode === 'fuzzy') await tx.execute(sql`SELECT set_config('pg_trgm.word_similarity_threshold', ${String(FUZZY_THRESHOLD)}, true)`);
      return this.byText(tx, t, type, query.q, query.limit, mode);
    })));
    const hits: Hit[] = [];
    if (types.length) {
      const [points, words] = await Promise.all([this.db.withTenant(dbCtx(t), (tx) => this.byContactPoint(tx, t, types, query.q, query.limit)), pass('text')]);
      hits.push(...points, ...words.flat());
      if (hits.length < query.limit) hits.push(...(await pass('fuzzy')).flat());
    }
    // One entry per record (a contact point hit outranks the same record's text hit).
    const seen = new Set<string>();
    const data = hits.sort((a, b) => b.score - a.score).filter((h) => {
      const k = `${h.type}:${h.id}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    }).slice(0, query.limit * 3).map((h) => ({
      type: h.type, id: h.id, title: highlight(h.name, query.q), snippet: snippet(h.body, query.q), segment: h.seg, via: h.via, score: Math.round(h.score * 1000) / 1000,
    }));
    return { q: query.q, types, data };
  }
}
