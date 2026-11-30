// LLM Gateway (ADR-0022 §2, P12a): one internal interface for every model server. Providers speak the OpenAI-compatible
// chat API (Ollama, vLLM, llama.cpp server, a tenant's own endpoint, an approved external provider); the gateway adds
// time limits, retries and a circuit breaker so the layers above never see provider details.

export type Role = 'system' | 'user' | 'assistant';
export interface ChatMessage { role: Role; content: string }

export interface CompletionRequest {
  model: string;
  messages: readonly ChatMessage[];
  maxTokens: number;
  temperature?: number;
  /** Ask for a JSON object (OpenAI `response_format: json_object`). */
  json?: boolean;
  /** Turn a reasoning model's thinking off (`reasoning_effort: none`): the narratives are short and checked, and the
   *  thinking would spend the token budget before any answer (measured with Qwen3, docs/ai/sizing.md). */
  noReasoning?: boolean;
  /** Overall limit for this call, retries included. */
  timeoutMs: number;
}

export interface CompletionResult {
  text: string;
  model: string;
  usage: { promptTokens: number; completionTokens: number };
  latencyMs: number;
}

export type AiErrorCode = 'AI_UNAVAILABLE' | 'AI_TIMEOUT' | 'AI_BAD_RESPONSE' | 'AI_CIRCUIT_OPEN';
export class AiError extends Error {
  constructor(readonly code: AiErrorCode, message: string, readonly retriable = false) {
    super(message);
    this.name = 'AiError';
  }
}

/** One model server. Implementations must not keep prompts or answers. */
export interface Provider {
  readonly id: string;
  complete(req: CompletionRequest, signal: AbortSignal): Promise<CompletionResult>;
  stream(req: CompletionRequest, signal: AbortSignal): AsyncIterable<string>;
  health(signal: AbortSignal): Promise<boolean>;
}

type Fetch = typeof fetch;

/** An OpenAI-compatible server (`{baseUrl}/v1/chat/completions`). */
export class OpenAiCompatibleProvider implements Provider {
  constructor(
    readonly id: string,
    private readonly baseUrl: string,
    private readonly opts: { apiKey?: string; fetch?: Fetch } = {},
  ) {}

  private get fetch(): Fetch {
    return this.opts.fetch ?? fetch;
  }

  private url(path: string): string {
    return `${this.baseUrl.replace(/\/+$/, '')}${path}`;
  }

  private headers(): Record<string, string> {
    return { 'content-type': 'application/json', ...(this.opts.apiKey ? { authorization: `Bearer ${this.opts.apiKey}` } : {}) };
  }

  private body(req: CompletionRequest, stream: boolean): string {
    return JSON.stringify({
      model: req.model, messages: req.messages, max_tokens: req.maxTokens, temperature: req.temperature ?? 0.2, stream,
      ...(req.json ? { response_format: { type: 'json_object' } } : {}),
      ...(req.noReasoning ? { reasoning_effort: 'none' } : {}),
    });
  }

  private async post(req: CompletionRequest, stream: boolean, signal: AbortSignal): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetch(this.url('/v1/chat/completions'), { method: 'POST', headers: this.headers(), body: this.body(req, stream), signal, redirect: 'error' });
    } catch (e) {
      if (signal.aborted) throw new AiError('AI_TIMEOUT', 'the model did not answer in time');
      throw new AiError('AI_UNAVAILABLE', `model server unreachable: ${(e as Error).message}`, true);
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new AiError('AI_UNAVAILABLE', `model server answered ${String(res.status)}`, res.status === 429 || res.status >= 500);
    }
    return res;
  }

  async complete(req: CompletionRequest, signal: AbortSignal): Promise<CompletionResult> {
    const started = performance.now();
    const res = await this.post(req, false, signal);
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new AiError('AI_BAD_RESPONSE', 'the model server did not answer JSON');
    }
    const b = body as { model?: unknown; choices?: { message?: { content?: unknown } }[]; usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } };
    const text = b.choices?.[0]?.message?.content;
    if (typeof text !== 'string') throw new AiError('AI_BAD_RESPONSE', 'no completion in the answer');
    const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    return {
      text, model: typeof b.model === 'string' ? b.model : req.model,
      usage: { promptTokens: n(b.usage?.prompt_tokens), completionTokens: n(b.usage?.completion_tokens) },
      latencyMs: Math.round(performance.now() - started),
    };
  }

  async *stream(req: CompletionRequest, signal: AbortSignal): AsyncIterable<string> {
    const res = await this.post(req, true, signal);
    if (!res.body) throw new AiError('AI_BAD_RESPONSE', 'no stream in the answer');
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      let nl = buffer.indexOf('\n');
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf('\n');
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') return;
        try {
          const piece = (JSON.parse(data) as { choices?: { delta?: { content?: unknown } }[] }).choices?.[0]?.delta?.content;
          if (typeof piece === 'string' && piece) yield piece;
        } catch {
          throw new AiError('AI_BAD_RESPONSE', 'a stream event was not JSON');
        }
      }
    }
  }

  async health(signal: AbortSignal): Promise<boolean> {
    try {
      const res = await this.fetch(this.url('/v1/models'), { headers: this.headers(), signal, redirect: 'error' });
      await res.body?.cancel();
      return res.ok;
    } catch {
      return false;
    }
  }
}

/** Opens after `threshold` failures in a row; lets one call through after `coolMs`. One per provider. */
export class CircuitBreaker {
  private failures = 0;
  private openUntil = 0;

  constructor(private readonly threshold = 5, private readonly coolMs = 30_000, private readonly now: () => number = Date.now) {}

  get open(): boolean {
    return this.now() < this.openUntil;
  }

  success(): void {
    this.failures = 0;
    this.openUntil = 0;
  }

  failure(): void {
    this.failures += 1;
    if (this.failures >= this.threshold) this.openUntil = this.now() + this.coolMs;
  }
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  const t = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
});

/** The gateway: a provider with an overall time limit, retries of retriable failures and a circuit breaker. */
export class Gateway {
  private readonly breakers = new Map<string, CircuitBreaker>();

  constructor(private readonly opts: { retries?: number; backoffMs?: number; breaker?: () => CircuitBreaker } = {}) {}

  private breaker(provider: Provider): CircuitBreaker {
    let b = this.breakers.get(provider.id);
    if (!b) {
      b = this.opts.breaker ? this.opts.breaker() : new CircuitBreaker();
      this.breakers.set(provider.id, b);
    }
    return b;
  }

  async complete(provider: Provider, req: CompletionRequest): Promise<CompletionResult> {
    const breaker = this.breaker(provider);
    if (breaker.open) throw new AiError('AI_CIRCUIT_OPEN', 'the model server is failing; calls are paused');
    const ctl = new AbortController();
    const timer = setTimeout(() => { ctl.abort(); }, req.timeoutMs);
    const retries = this.opts.retries ?? 2;
    try {
      for (let attempt = 0; ; attempt += 1) {
        try {
          const r = await provider.complete(req, ctl.signal);
          breaker.success();
          return r;
        } catch (e) {
          const err = e instanceof AiError ? e : new AiError('AI_UNAVAILABLE', (e as Error).message, true);
          if (ctl.signal.aborted) {
            breaker.failure();
            throw new AiError('AI_TIMEOUT', 'the model did not answer in time');
          }
          if (!err.retriable || attempt >= retries) {
            if (err.code !== 'AI_BAD_RESPONSE') breaker.failure();
            throw err;
          }
          await sleep((this.opts.backoffMs ?? 250) * 2 ** attempt, ctl.signal);
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /** Streams the answer; the time limit covers the whole stream. No retry once text has arrived. */
  async *stream(provider: Provider, req: CompletionRequest): AsyncIterable<string> {
    const breaker = this.breaker(provider);
    if (breaker.open) throw new AiError('AI_CIRCUIT_OPEN', 'the model server is failing; calls are paused');
    const ctl = new AbortController();
    const timer = setTimeout(() => { ctl.abort(); }, req.timeoutMs);
    try {
      for await (const piece of provider.stream(req, ctl.signal)) yield piece;
      breaker.success();
    } catch (e) {
      breaker.failure();
      if (ctl.signal.aborted) throw new AiError('AI_TIMEOUT', 'the model did not answer in time');
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }
}
