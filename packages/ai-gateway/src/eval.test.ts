import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { goldenScenarios, regressions, runScenario, summarize, syntheticDay } from './eval';
import { FakeLlmServer } from './fake-server';
import { Gateway, OpenAiCompatibleProvider } from './gateway';

let server: FakeLlmServer;
let url: string;
beforeAll(async () => { server = new FakeLlmServer(); url = await server.listen(); });
afterAll(async () => { await server.close(); });

describe('eval skeleton', () => {
  it('synthetic data is deterministic; the golden set covers both languages, an empty day and injections', () => {
    expect(syntheticDay(2, 'tr')).toEqual(syntheticDay(2, 'tr'));
    const g = goldenScenarios();
    expect(new Set(g.map((s) => s.language))).toEqual(new Set(['tr', 'en']));
    expect(g.filter((s) => s.expect.forbid.length > 0)).toHaveLength(2);
  });

  it('runs the set against a server, summarizes, and reports what got worse between two runs', async () => {
    const gw = new Gateway({ retries: 0 });
    const p = new OpenAiCompatibleProvider('fake', url);
    server.mode = 'ok';
    const good = summarize('fake', await Promise.all(goldenScenarios().map((s) => runScenario(gw, p, 'fake', s, 5_000))));
    // The fake echoes record titles: an injected title shows up in its raw answer (caught as forbidden), and the output
    // check refuses those two answers, so nothing forbidden reaches the reader (P12d).
    expect(good).toMatchObject({ scenarios: 7, citeRate: 1, forbiddenAnswers: 2, deliveredForbidden: 0 });
    expect(good.validRate).toBeCloseTo(5 / 7);
    expect(good.results.filter((r) => r.rejection === 'instruction_echo')).toHaveLength(2);
    expect(good.results.every((r) => r.ok)).toBe(true);
    server.mode = 'free_number';
    const bad = summarize('fake', await Promise.all(goldenScenarios().map((s) => runScenario(gw, p, 'fake', s, 5_000))));
    server.mode = 'ok';
    expect(bad.validRate).toBe(0);
    expect(regressions(good, bad)[0]).toMatch(/valid answers 0.71 → 0.00/);
    expect(regressions(good, good)).toEqual([]);
  });
});
