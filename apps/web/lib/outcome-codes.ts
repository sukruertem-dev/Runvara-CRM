import { suggestSlug } from './slug';

// Editing the workspace's call outcomes (call_center.dispositions). Calls keep the code, people see the name: a new
// outcome gets its code from its name once, and renaming it later never changes the code.

export interface Outcome { code: string; label: string; requiresNote: boolean; followUp: 'none' | 'task' | 'callback' }
export interface OutcomeSettings { codes: Outcome[]; wrapUpSeconds: number; breakReasons: string[] }
export const MAX_OUTCOMES = 50;
export const MAX_BREAK_REASONS = 20;
export const MAX_BREAK_REASON_LENGTH = 80;

const norm = (s: string): string => s.trim().toLocaleLowerCase('tr-TR');

/** Trims the names and gives every outcome without a code one that no other outcome has and no earlier version of
 *  the settings gave out: calls keep a removed outcome's code, and a new outcome must not take over its calls. */
export function withCodes(list: readonly Outcome[], reserved: Iterable<string> = []): Outcome[] {
  const used = new Set([...reserved, ...list.map((c) => c.code).filter(Boolean)]);
  return list.map((c) => {
    const label = c.label.trim();
    if (c.code) return { ...c, label };
    const slug = suggestSlug(label).replaceAll('-', '_');
    const base = (/^[a-z]/.test(slug) ? slug : `sonuc_${slug}`).slice(0, 36).replace(/_+$/, '');
    let code = base;
    for (let n = 2; used.has(code); n += 1) code = `${base}_${String(n)}`;
    used.add(code);
    return { ...c, code, label };
  });
}

/** One break reason per line; empty and repeated lines are dropped. */
export function parseReasons(text: string): string[] {
  const byName = new Map<string, string>();
  for (const line of text.split('\n').map((l) => l.trim())) {
    if (line && !byName.has(norm(line))) byName.set(norm(line), line);
  }
  return [...byName.values()];
}

export type OutcomeProblem = 'emptyName' | 'sameName' | 'noReason' | 'manyReasons' | 'longReason';

/** Why the settings cannot be saved yet; null when they can. */
export function outcomeProblem(codes: readonly Outcome[], reasons: readonly string[]): OutcomeProblem | null {
  const names = codes.map((c) => norm(c.label));
  if (names.includes('')) return 'emptyName';
  if (new Set(names).size < names.length) return 'sameName';
  if (reasons.length === 0) return 'noReason';
  if (reasons.length > MAX_BREAK_REASONS) return 'manyReasons';
  return reasons.some((r) => r.length > MAX_BREAK_REASON_LENGTH) ? 'longReason' : null;
}
