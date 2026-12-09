import { describe, expect, it } from 'vitest';
import { KeyedLimiter } from './keyed-limiter';

const tick = () => new Promise((r) => setTimeout(r, 1));

describe('KeyedLimiter', () => {
  it('runs at most `limit` tasks per key, in arrival order, and other keys are not held up', async () => {
    const limiter = new KeyedLimiter(2);
    const order: string[] = [];
    const gates = new Map<string, () => void>();
    const task = (name: string) => () => new Promise<string>((resolve) => {
      order.push(`start ${name}`);
      gates.set(name, () => { order.push(`end ${name}`); resolve(name); });
    });
    const a = ['a1', 'a2', 'a3', 'a4'].map((n) => limiter.run('A', task(n)));
    await tick();
    expect(limiter.active('A')).toBe(2);
    expect(order).toEqual(['start a1', 'start a2']);
    // Tenant B starts at once although A is full.
    const b = limiter.run('B', task('b1'));
    await tick();
    expect(order).toContain('start b1');
    gates.get('a1')!();
    await tick();
    expect(order.filter((o) => o.startsWith('start a'))).toEqual(['start a1', 'start a2', 'start a3']);
    for (const n of ['a2', 'a3']) gates.get(n)!();
    await tick();
    gates.get('a4')!();
    gates.get('b1')!();
    expect(await Promise.all(a)).toEqual(['a1', 'a2', 'a3', 'a4']);
    expect(await b).toBe('b1');
    expect(limiter.active('A')).toBe(0);
    expect(limiter.active('B')).toBe(0);
  });

  it('a failing task frees its slot', async () => {
    const limiter = new KeyedLimiter(1);
    await expect(limiter.run('A', () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(await limiter.run('A', () => Promise.resolve(7))).toBe(7);
    expect(limiter.active('A')).toBe(0);
  });
});
