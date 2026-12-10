/** In-process HTTP counters for GET /metrics (Prometheus text format, P13c §21). Labels are the status class and
 *  nothing else: no path, tenant or user, so the series stay few and say nothing about who called what. */
const BUCKETS = [0.025, 0.05, 0.1, 0.2, 0.5, 1, 2, 5] as const;
type StatusClass = '2xx' | '3xx' | '4xx' | '5xx';

export class HttpMetrics {
  private readonly counts = new Map<StatusClass, number>();
  private readonly buckets = new Map<StatusClass, number[]>();
  private readonly sums = new Map<StatusClass, number>();

  observe(status: number, seconds: number): void {
    const cls = (status >= 500 ? '5xx' : status >= 400 ? '4xx' : status >= 300 ? '3xx' : '2xx') satisfies StatusClass;
    this.counts.set(cls, (this.counts.get(cls) ?? 0) + 1);
    this.sums.set(cls, (this.sums.get(cls) ?? 0) + seconds);
    const b = this.buckets.get(cls) ?? BUCKETS.map(() => 0);
    BUCKETS.forEach((le, i) => { if (seconds <= le) b[i] = (b[i] ?? 0) + 1; });
    this.buckets.set(cls, b);
  }

  render(): string[] {
    const out = [
      '# HELP flexa_http_requests_total HTTP requests answered, by status class.',
      '# TYPE flexa_http_requests_total counter',
    ];
    for (const [cls, n] of this.counts) out.push(`flexa_http_requests_total{status_class="${cls}"} ${String(n)}`);
    out.push('# HELP flexa_http_request_duration_seconds Time to answer, by status class.', '# TYPE flexa_http_request_duration_seconds histogram');
    for (const [cls, n] of this.counts) {
      const b = this.buckets.get(cls) ?? [];
      BUCKETS.forEach((le, i) => out.push(`flexa_http_request_duration_seconds_bucket{status_class="${cls}",le="${String(le)}"} ${String(b[i] ?? 0)}`));
      out.push(`flexa_http_request_duration_seconds_bucket{status_class="${cls}",le="+Inf"} ${String(n)}`);
      out.push(`flexa_http_request_duration_seconds_sum{status_class="${cls}"} ${String(this.sums.get(cls) ?? 0)}`);
      out.push(`flexa_http_request_duration_seconds_count{status_class="${cls}"} ${String(n)}`);
    }
    return out;
  }
}

export function gauge(name: string, help: string, values: readonly { labels?: Record<string, string>; value: number }[]): string[] {
  const out = [`# HELP ${name} ${help}`, `# TYPE ${name} gauge`];
  for (const v of values) {
    const labels = v.labels ? `{${Object.entries(v.labels).map(([k, x]) => `${k}="${x}"`).join(',')}}` : '';
    out.push(`${name}${labels} ${String(v.value)}`);
  }
  return out;
}
