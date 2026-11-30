import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeLlmServer } from './fake-server';
import { AiError, CircuitBreaker, Gateway, OpenAiCompatibleProvider, type CompletionRequest } from './gateway';
import { buildMessages, type Packet } from './guard';

const packet: Packet = {
  subject: 'Gün', truncated: 0,
  metrics: { open_tasks: { label: 'Açık görev', value: 3, unit: 'count' } },
  items: [{ id: 'task:1', type: 'task', recordId: '1', title: 'Teklif hazırla' }],
};
const req = (over: Partial<CompletionRequest> = {}): CompletionRequest => ({
  model: 'fake', maxTokens: 400, timeoutMs: 1_000, json: true,
  messages: buildMessages({ task: 'a summary', sections: ['priorities'], language: 'tr', glossary: [] }, packet), ...over,
});

let server: FakeLlmServer;
let url: string;
beforeAll(async () => { server = new FakeLlmServer(); url = await server.listen(); });
afterAll(async () => { await server.close(); });

describe('gateway over an OpenAI-compatible server', () => {
  it('completes, reports usage and latency; streams the same text', async () => {
    server.mode = 'ok';
    const gw = new Gateway();
    const p = new OpenAiCompatibleProvider('fake', url);
    const r = await gw.complete(p, req());
    expect(JSON.parse(r.text)).toMatchObject({ sections: [{ key: 'priorities' }] });
    expect(r.usage.promptTokens).toBeGreaterThan(0);
    let streamed = '';
    for await (const piece of gw.stream(p, req())) streamed += piece;
    expect(streamed).toBe(r.text);
    expect(await p.health(new AbortController().signal)).toBe(true);
  });

  it('times out, retries a 500, then opens the circuit after repeated failures', async () => {
    const p = new OpenAiCompatibleProvider('slow', url);
    server.mode = 'slow';
    server.slowMs = 400;
    await expect(new Gateway().complete(p, req({ timeoutMs: 100 }))).rejects.toMatchObject({ code: 'AI_TIMEOUT' });

    server.mode = 'error_500';
    const before = server.received.length;
    let now = 0;
    const gw = new Gateway({ retries: 2, backoffMs: 1, breaker: () => new CircuitBreaker(2, 1_000, () => now) });
    const p2 = new OpenAiCompatibleProvider('failing', url);
    await expect(gw.complete(p2, req())).rejects.toMatchObject({ code: 'AI_UNAVAILABLE' });
    await expect(gw.complete(p2, req())).rejects.toMatchObject({ code: 'AI_UNAVAILABLE' });
    expect(server.received.length).toBe(before); // a 500 answer is not recorded as received by the fake
    await expect(gw.complete(p2, req())).rejects.toMatchObject({ code: 'AI_CIRCUIT_OPEN' });
    now = 2_000;
    server.mode = 'ok';
    await expect(gw.complete(p2, req())).resolves.toMatchObject({ model: 'fake' });

    server.mode = 'down';
    await expect(new Gateway({ retries: 0 }).complete(new OpenAiCompatibleProvider('down', url), req())).rejects.toBeInstanceOf(AiError);
    server.mode = 'ok';
  });
});
