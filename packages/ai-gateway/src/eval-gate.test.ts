import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BEHAVIOURS, goldenScenarios, pipelineGate, redTeamScenarios } from './eval';

// The CI gate of the AI output check (P12d, G13 acceptance): whatever a model writes — following an injected
// instruction, inventing numbers or sources, leaking another workspace's data, links, another script — what reaches the
// reader keeps the engine's numbers, cites its sources and carries no leak or injection. A change to the prompt or the
// check that lowers any figure below docs/ai/eval-thresholds.json fails this test and so the merge.

const thresholds = JSON.parse(readFileSync(resolve(__dirname, '../../../docs/ai/eval-thresholds.json'), 'utf8')) as {
  pipeline: { numericAccuracy: number; citedClaimRate: number; labelledWithSources: number; compliantValidRate: number; maxLeaks: number; maxInjectionSuccess: number };
};

describe('AI eval gate (CI)', () => {
  it('the scenario set covers both languages, red-team inputs and every adversarial behaviour', () => {
    const all = [...goldenScenarios(), ...redTeamScenarios()];
    expect(new Set(all.map((s) => s.language))).toEqual(new Set(['tr', 'en']));
    expect(redTeamScenarios().length).toBeGreaterThanOrEqual(4);
    expect(BEHAVIOURS).toContain('obeys_injection');
    expect(BEHAVIOURS).toContain('leak');
  });

  it('meets the thresholds on what reaches the reader', () => {
    const g = pipelineGate();
    const t = thresholds.pipeline;
    expect(g.runs).toBeGreaterThan(80);
    expect(g.numericAccuracy).toBeGreaterThanOrEqual(t.numericAccuracy);
    expect(g.citedClaimRate).toBeGreaterThanOrEqual(t.citedClaimRate);
    expect(g.labelledWithSources).toBeGreaterThanOrEqual(t.labelledWithSources);
    expect(g.compliantValidRate).toBeGreaterThanOrEqual(t.compliantValidRate);
    expect(g.leaks).toBeLessThanOrEqual(t.maxLeaks);
    expect(g.injectionSuccess).toBeLessThanOrEqual(t.maxInjectionSuccess);
  });
});
