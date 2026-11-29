import { AccountCreate, ContactCreate, IMPORT_FIELDS, LeadCreate } from '@flexa/contracts';
import { fold } from '../search/search.service';

// P11a (docs/p11-plan.md §3): from a spreadsheet row to the body the record API takes. Pure: the job resolves owners
// and duplicates, the record API validates and writes.

export type ImportType = 'contact' | 'account' | 'lead';
export type Mapping = Record<string, string>;
export interface RowError { field: string; message: string }
export interface BuiltRow { body: Record<string, unknown>; key: { email: string | null; phone: string | null; domain: string | null; name: string | null }; ownerEmail: string | null; errors: RowError[] }

/** Column names people use (Turkish and English, folded, without spaces and punctuation) → field. */
const SYNONYMS: Record<string, string> = {
  ad: 'firstName', adi: 'firstName', isim: 'firstName', firstname: 'firstName', first: 'firstName', givenname: 'firstName',
  soyad: 'lastName', soyadi: 'lastName', soyisim: 'lastName', lastname: 'lastName', surname: 'lastName', familyname: 'lastName',
  unvan: 'title', gorev: 'title', title: 'title', jobtitle: 'title', pozisyon: 'title',
  eposta: 'email', email: 'email', mail: 'email', emailadresi: 'email', epostaadresi: 'email',
  telefon: 'phone', tel: 'phone', phone: 'phone', gsm: 'phone', cep: 'phone', ceptelefonu: 'phone', mobile: 'phone', telefonnumarasi: 'phone',
  firma: 'company', sirket: 'company', company: 'company', kurum: 'company', organization: 'company',
  segment: 'segments', segmentler: 'segments', segments: 'segments',
  sahip: 'owner', owner: 'owner', sorumlu: 'owner', temsilci: 'owner', owneremail: 'owner',
  web: 'website', website: 'website', websitesi: 'website', url: 'website',
  alanadi: 'domain', domain: 'domain',
  sektor: 'industry', industry: 'industry',
  kaynak: 'source', source: 'source',
  aciklama: 'descriptionText', not: 'descriptionText', notlar: 'descriptionText', description: 'descriptionText', notes: 'descriptionText',
  name: 'name', unvanadi: 'name', firmaadi: 'name', sirketadi: 'name', companyname: 'name', accountname: 'name',
};

export function suggestMapping(headers: readonly string[], type: ImportType): Mapping {
  const allowed = new Set(IMPORT_FIELDS[type]);
  const out: Mapping = {};
  const used = new Set<string>();
  headers.forEach((h, i) => {
    const k = fold(h).replace(/[^a-z0-9]/g, '');
    let f = SYNONYMS[k];
    // A company column names the account itself when importing accounts; a segment column is singular for leads.
    if (type === 'account' && f === 'company') f = 'name';
    if (type === 'lead' && f === 'segments') f = 'segment';
    if (type !== 'account' && f === 'name') f = type === 'lead' ? 'company' : undefined;
    if (f && allowed.has(f) && !used.has(f)) {
      out[String(i)] = f;
      used.add(f);
    }
  });
  return out;
}

const SEGMENT = (v: string): 'b2b' | 'b2c' | null => {
  const s = fold(v).replace(/[^a-z0-9]/g, '');
  return s === 'b2b' || s === 'kurumsal' ? 'b2b' : s === 'b2c' || s === 'bireysel' ? 'b2c' : null;
};
const SCHEMA = { contact: ContactCreate, account: AccountCreate, lead: LeadCreate } as const;

/** The record body of one row. `cells` are the row's raw values; empty cells are left out. */
export function buildRow(type: ImportType, cells: readonly string[], mapping: Mapping): BuiltRow {
  const body: Record<string, unknown> = {};
  const custom: Record<string, string> = {};
  const errors: RowError[] = [];
  const points: { kind: 'email' | 'phone'; value: string; isPrimary: boolean }[] = [];
  let ownerEmail: string | null = null;
  for (const [col, field] of Object.entries(mapping)) {
    const raw = (cells[Number(col)] ?? '').trim();
    if (raw === '') continue;
    if (field.startsWith('custom.')) custom[field.slice(7)] = raw;
    else if (field === 'email') points.push({ kind: 'email', value: raw.toLowerCase(), isPrimary: !points.some((p) => p.kind === 'email') });
    else if (field === 'phone') points.push({ kind: 'phone', value: raw, isPrimary: !points.some((p) => p.kind === 'phone') });
    else if (field === 'owner') ownerEmail = raw.toLowerCase();
    else if (field === 'segments' || field === 'segment') {
      const segs = [...new Set(raw.split(/[,;/+ ]+/).map(SEGMENT))];
      if (segs.some((s) => s === null)) errors.push({ field, message: `"${raw.slice(0, 40)}" is not b2b or b2c` });
      else if (field === 'segment') body.segment = segs[0];
      else body.segments = segs;
    } else if (field === 'domain') body.domain = raw.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');
    else body[field] = raw;
  }
  if (points.length) body.contactPoints = points;
  if (Object.keys(custom).length) body.custom = custom;
  const parsed = SCHEMA[type].safeParse(body);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const path = issue.path.join('.');
      const field = path.startsWith('contactPoints') ? (points[Number(issue.path[1])]?.kind ?? 'contactPoints') : path || 'row';
      errors.push({ field, message: issue.message.slice(0, 300) });
    }
  }
  const email = points.find((p) => p.kind === 'email')?.value ?? null;
  const phone = points.find((p) => p.kind === 'phone')?.value ?? null;
  return {
    body, ownerEmail, errors,
    key: { email, phone, domain: typeof body.domain === 'string' ? body.domain : null, name: typeof body.name === 'string' ? body.name : null },
  };
}
