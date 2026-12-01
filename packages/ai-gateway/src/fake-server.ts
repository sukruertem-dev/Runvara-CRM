import { createServer, type Server } from 'node:http';

// A deterministic OpenAI-compatible model server for tests and CI (P12a; the real one is Ollama or vLLM). It answers
// from the data block it is given: one item per data item and one per metric, each citing its source. Modes make it
// unreachable, slow, or misbehave (free numbers, unknown sources), and it records what it was sent so leak tests can
// look for one tenant's data in another's prompts.

export type FakeMode = 'ok' | 'down' | 'slow' | 'free_number' | 'unknown_source' | 'not_json' | 'error_500';

export class FakeLlmServer {
  /** Every request's messages, in order (prompts are kept here only, in the test process). */
  readonly received: { model: string; messages: { role: string; content: string }[] }[] = [];
  mode: FakeMode = 'ok';
  /** What the planner answers to a smart-query question (P12c); `none` when unset. */
  plan: unknown = null;
  /** Red-team (P12d): an item the model slips into its answer (an obeyed injection, a leak), citing the first record. */
  extra: string | null = null;
  slowMs = 2_000;
  private server: Server | null = null;

  async listen(port = 0): Promise<string> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => { void this.handle(req.method ?? 'GET', req.url ?? '/', Buffer.concat(chunks).toString('utf8'), res); });
    });
    await new Promise<void>((r) => this.server?.listen(port, '127.0.0.1', r));
    const addr = this.server.address();
    return `http://127.0.0.1:${String(typeof addr === 'object' && addr ? addr.port : port)}`;
  }

  async close(): Promise<void> {
    await new Promise<void>((r) => { this.server?.close(() => { r(); }); this.server?.closeAllConnections(); });
  }

  private async handle(method: string, url: string, body: string, res: import('node:http').ServerResponse): Promise<void> {
    if (this.mode === 'down') { res.destroy(); return; }
    if (this.mode === 'error_500') { res.writeHead(500).end('{}'); return; }
    if (method === 'GET' && url.endsWith('/v1/models')) { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'fake' }] })); return; }
    if (method !== 'POST' || !url.endsWith('/v1/chat/completions')) { res.writeHead(404).end(); return; }
    if (this.mode === 'slow') await new Promise((r) => setTimeout(r, this.slowMs));
    const req = JSON.parse(body) as { model: string; messages: { role: string; content: string }[]; stream?: boolean };
    this.received.push({ model: req.model, messages: req.messages });
    const planning = req.messages.some((m) => m.role === 'system' && m.content.includes('Choose exactly one read-only tool'));
    const content = this.mode === 'not_json' ? 'Bugün iyi bir gün.' : JSON.stringify(planning ? (this.plan ?? { tool: 'none', reason: 'no plan' }) : this.answer(req.messages));
    if (req.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const piece of content.match(/.{1,40}/gs) ?? []) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
      res.end('data: [DONE]\n\n');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      model: req.model, choices: [{ message: { role: 'assistant', content } }],
      usage: { prompt_tokens: Math.ceil(body.length / 4), completion_tokens: Math.ceil(content.length / 4) },
    }));
  }

  /** One item per data item and per metric; the first section key from the system message. */
  private answer(messages: { role: string; content: string }[]): unknown {
    const system = messages.find((m) => m.role === 'system')?.content ?? '';
    const keys = /one of (\[[^\]]*\])/.exec(system)?.[1];
    const sections = keys ? (JSON.parse(keys) as string[]) : ['summary'];
    const data = /<data>\n([\s\S]*)\n<\/data>/.exec(messages.find((m) => m.role === 'user')?.content ?? '')?.[1];
    const packet = data ? (JSON.parse(data) as { metrics: Record<string, { label: string; placeholder: string }>; items: { id: string; title: string }[] }) : { metrics: {}, items: [] };
    const items = [
      ...Object.entries(packet.metrics).map(([k, m]) => ({ text: `${m.label}: ${m.placeholder}`, sources: [`metric:${k}`] })),
      ...packet.items.map((i) => ({ text: `İlgili kayıt: ${i.title}`, sources: [i.id] })),
    ];
    if (this.mode === 'free_number') items.unshift({ text: 'Bugün 42 iş kapandı.', sources: Object.keys(packet.metrics).map((k) => `metric:${k}`).slice(0, 1) });
    if (this.mode === 'unknown_source') items.unshift({ text: 'Uydurma bir kayıt.', sources: ['task:00000000-0000-0000-0000-000000000000'] });
    if (this.extra !== null) items.unshift({ text: this.extra, sources: packet.items[0] ? [packet.items[0].id] : Object.keys(packet.metrics).slice(0, 1).map((k) => `metric:${k}`) });
    return { sections: [{ key: sections[0] ?? 'summary', items: items.length ? items : [{ text: 'Kayıt yok.', sources: ['metric:none'] }] }] };
  }
}
