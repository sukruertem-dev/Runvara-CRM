import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SearchResponse } from '@flexa/contracts';
import { Client, PASSWORD, signupAndLogin, startHarness, uniq, type Harness, type Res } from './harness';

// P11a (docs/p11-plan.md §1): global search. AC-F7-2: a record the caller cannot read is not a result; AC-F7-4:
// Turkish letters and case do not matter, typos are tolerated, Turkish and English word forms are found.

let h: Harness;
beforeAll(async () => { h = await startHarness(); });
afterAll(async () => { await h.close(); });

type Json = Record<string, unknown>;
const ok = (r: Res, status = 200): Json => {
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  return r.body;
};

async function member(admin: Client, role: string) {
  const email = `${uniq(role)}@firma.test`;
  ok(await admin.post('/v1/invitations', { email, roleKey: role }), 201);
  const c = new Client(h.app);
  ok(await c.post('/v1/invitations/accept', { token: h.mailer.tokenFrom('invitation', email), password: PASSWORD, displayName: email.split('@')[0] }));
  const userId = (ok(await c.post('/v1/auth/login', { email, password: PASSWORD })).user as { id: string }).id;
  return { c, userId };
}
const search = async (c: Client, q: string, extra = '') => {
  const body = ok(await c.get(`/v1/search?q=${encodeURIComponent(q)}${extra}`));
  expect(SearchResponse.safeParse(body).success).toBe(true);
  return body as { types: string[]; data: { type: string; id: string; title: { text: string; match: boolean }[]; snippet: { text: string; match: boolean }[] | null; via: string; segment: string | null }[] };
};
const names = (r: Awaited<ReturnType<typeof search>>) => r.data.map((d) => d.title.map((p) => p.text).join(''));

describe('global search (AC-F7-2, AC-F7-4)', () => {
  it('finds within the caller’s rights; Turkish letters, case and typos; stems; contact points; highlights', async () => {
    const admin = await signupAndLogin(h);
    ok(await admin.c.post('/v1/modules/crm/enable'));
    const rep = await member(admin.c, 'sales_rep');
    const tag = uniq('x').replace(/[^a-z0-9]/g, '').slice(-6);
    const secret = ok(await admin.c.post('/v1/contacts', { firstName: 'Gizli', lastName: `Kişi${tag}`, segments: ['b2b'], contactPoints: [{ kind: 'email', value: `gizli.${tag}@ornek.test` }] }), 201);
    const own = ok(await rep.c.post('/v1/contacts', { firstName: 'Işıl', lastName: `Öztürk${tag}`, segments: ['b2b'], contactPoints: [{ kind: 'email', value: `isil.${tag}@ornek.test` }, { kind: 'phone', value: '0532 765 43 21' }] }), 201);
    const account = ok(await admin.c.post('/v1/accounts', { name: `ŞİRKET Holding ${tag}`, segments: ['b2b'], description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Running several software projects for logistics.' }] }] }, descriptionText: 'Running several software projects for logistics.' }), 201);
    ok(await rep.c.post('/v1/tasks', { title: `Teklif hazırla ${tag}`, priority: 2 }), 201);

    // Folding: plain letters find Turkish ones and the other way round, whatever the case.
    expect(names(await search(admin.c, `sirket holding ${tag}`))).toContain(`ŞİRKET Holding ${tag}`);
    expect(names(await search(admin.c, `şirket ${tag}`))).toContain(`ŞİRKET Holding ${tag}`);
    expect(names(await search(rep.c, `isil ozturk${tag}`))).toContain(`Işıl Öztürk${tag}`);
    // Typo tolerance (trigram word similarity on the folded name).
    const typo = await search(rep.c, `Ozturkk${tag}`);
    expect(typo.data.find((d) => d.id === own.id)?.via).toBe('fuzzy');
    // English stems in the body (run → running, project → projects), with a highlighted snippet.
    const stem = await search(admin.c, `run project`, '&types=account');
    const hit = stem.data.find((d) => d.id === account.id);
    expect(hit?.via).toBe('text');
    expect(hit?.snippet?.filter((p) => p.match).map((p) => p.text.toLowerCase())).toEqual(expect.arrayContaining(['run', 'project']));
    // Highlight of the title marks the query's words (folded).
    const t = (await search(admin.c, `sirket ${tag}`)).data.find((d) => d.id === account.id);
    expect(t?.title.filter((p) => p.match).map((p) => p.text)).toEqual(['ŞİRKET', tag]);

    // AC-F7-2: the sales rep reads only their own records: the Admin's contact and account are not there at all.
    expect((await search(rep.c, `gizli kisi${tag}`)).data.find((d) => d.id === secret.id)).toBeUndefined();
    expect((await search(rep.c, `gizli.${tag}@ornek.test`)).data).toEqual([]);
    expect((await search(rep.c, `sirket ${tag}`)).data.find((d) => d.id === account.id)).toBeUndefined();
    expect((await search(admin.c, `gizli kisi${tag}`)).data.map((d) => d.id)).toContain(secret.id);

    // Contact points: an e-mail address or a phone number in any format.
    expect((await search(rep.c, `ISIL.${tag}@ornek.test`)).data[0]).toMatchObject({ id: own.id, type: 'contact', via: 'contact_point', segment: 'b2b' });
    expect((await search(rep.c, '+90 532 765 4321')).data.map((d) => d.id)).toContain(own.id);

    // Types: narrowed by `types=`; a disabled module's types are not searched.
    expect((await search(rep.c, `teklif ${tag}`, '&types=task')).data.map((d) => d.type)).toEqual(['task']);
    ok(await admin.c.post('/v1/modules/crm/disable'));
    const off = await search(admin.c, 'sirket holding');
    expect(off.types).toEqual(['task']);
    expect(off.data).toEqual([]);
    expect((await admin.c.get('/v1/search?q=a')).status).toBe(400);
  });
});
