# Data Servisi lookup performansı (P10c, DS-02)

> Üretildi: 2026-11-29T15:16:40.670Z · `pnpm --filter @flexa/api test:perf` · 100000 kişi (her birinin telefonu var, onda birinin açık görevi var), senaryo başına 300 ardışık istek (10 ısınma isteği hariç).
> Ölçüm süreç içi (Fastify inject): istemci anahtarı, hız sınırı, istemcinin segmentleriyle RLS, önbellek (Redis), alan politikası ve erişim kaydı dahil; ağ gecikmesi hariç. PostgreSQL 18 ve Redis 7 kapsayıcıda.
> "Soğuk" senaryolarda her istek farklı bir numara sorar; yanıt önbellekten gelmez, veritabanından kurulur.

| Senaryo | İstek | p50 (ms) | p95 (ms) | p99 (ms) | Hedef p95 < 150 ms |
|---|---|---|---|---|---|
| Lookup, cold (a new number every time) | 300 | 12.3 | 18.4 | 23.3 | ✅ |
| Lookup, cached (the same number) | 300 | 3.0 | 4.9 | 6.6 | ✅ |
| Lookup, national format, 3 fields | 300 | 3.1 | 4.9 | 6.2 | ✅ |
| Lookup, unknown number (cold) | 300 | 7.9 | 13.1 | 16.9 | ✅ |
| Routing, cold | 300 | 11.4 | 15.8 | 18.9 | ✅ |

## Eşleşme sorgusunun planı (uygulama rolü, RLS)

```text
Limit (actual time=0.077..0.079 rows=1.00 loops=1)
  Buffers: shared hit=12
  ->  Nested Loop (actual time=0.076..0.077 rows=1.00 loops=1)
        Buffers: shared hit=12
        ->  Index Scan using contact_points_e164 on contact_points p (actual time=0.058..0.059 rows=1.00 loops=1)
              Index Cond: ((tenant_id = (NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid) AND (e164 = '+905330012340'::text))
              Filter: ((owner_type = 'contact'::text) AND (kind = 'phone'::text) AND EXISTS(SubPlan 1))
              Index Searches: 1
              Buffers: shared hit=8
              SubPlan 1
                ->  Result (actual time=0.026..0.026 rows=1.00 loops=1)
                      One-Time Filter: ((NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid = p.tenant_id)
                      Buffers: shared hit=4
                      ->  Index Scan using record_registry_pkey on record_registry r (actual time=0.024..0.024 rows=1.00 loops=1)
                            Index Cond: ((tenant_id = p.tenant_id) AND (record_type = p.owner_type) AND (record_id = p.owner_id))
                            Filter: (((segments IS NULL) OR (segments && COALESCE((NULLIF(current_setting('app.segments'::text, true), ''::text))::segment[], '{}'::segment[]))) AND ((segment IS NULL) OR (segment = ANY (COALESCE((NULLIF(current_setting('app.segments'::text, true), ''::text))::segment[], '{}'::segment[])))))
                            Index Searches: 1
                            Buffers: shared hit=4
        ->  Index Scan using contacts_pkey on contacts c (actual time=0.016..0.016 rows=1.00 loops=1)
              Index Cond: (id = p.owner_id)
              Filter: ((deleted_at IS NULL) AND (merged_into IS NULL) AND (segments && COALESCE((NULLIF(current_setting('app.segments'::text, true), ''::text))::segment[], '{}'::segment[])) AND (tenant_id = (NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid))
              Index Searches: 1
              Buffers: shared hit=4
Planning:
  Buffers: shared hit=10
Planning Time: 0.902 ms
Execution Time: 0.189 ms
```
