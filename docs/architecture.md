# Flexa Mimari Dokümanı

> Durum: **1.0.0 sürümündeki gerçek yapı** (P13d) · Tarih: 2026-12-10
> Kaynak gereksinimler: `CRM_TASK_PLATFORM_PROMPT.md` (Bölüm 1–12). Kararların gerekçeleri `docs/adr/` altındadır.

## 1. Sistem bağlamı

```mermaid
flowchart LR
  subgraph Clients
    W[Tarayıcı]:::c
    PBX[Santral / CCaaS]:::x
    IVR[IVR<br/>Data Servisi istemcisi]:::x
    EXT[Dış sistemler<br/>API anahtarı / webhook]:::x
  end
  subgraph Flexa
    WEB[apps/web<br/>Next.js<br/>tenant arayüzü ve /operator]
    API[api<br/>apps/api<br/>REST, SSE, Data Servisi]
    AUT[automation<br/>apps/api, EVENT_CONSUMERS<br/>otomasyon, SLA, zamanlanmış işler]
    WK[worker<br/>apps/worker<br/>outbox relay, e-posta]
  end
  subgraph Data
    PG[(PostgreSQL 18<br/>RLS)]
    RD[(Redis 7<br/>önbellek, kuyruk, pub/sub)]
    S3[(S3 uyumlu<br/>SeaweedFS)]
    MS[Model sunucusu<br/>isteğe bağlı]
  end
  W -->|HTTPS + SSE| WEB --> API
  PBX -->|imzalı webhook| API
  AUT -->|ARI WebSocket| PBX
  IVR -->|API anahtarı| API
  EXT --> API
  API --> PG & RD & S3
  AUT --> PG & RD & S3
  WK --> PG & RD
  API & AUT -->|packages/ai-gateway| MS
  classDef c fill:#fff,stroke:#2B2D31
  classDef x fill:#ECE8DF,stroke:#2B2D31
```

`api` ve `automation` aynı imajdır; farkı `EVENT_CONSUMERS` değişkenidir. Böylece iş mantığı tek yerde kalır ve iki süreç ayrı ölçeklenir.

## 2. Teknoloji kararları (özet)

| Katman | Karar | ADR |
|---|---|---|
| Monorepo | pnpm workspaces + Turborepo, TypeScript 5.x `strict`, Node 24 LTS | 0001 |
| API | **NestJS 11 + Fastify adaptörü**; Zod sözleşmeleri → OpenAPI 3.1 (`/docs`) | 0001, 0012 |
| Web | Next.js (App Router), Tailwind, shadcn/ui, TanStack Query/Table, dnd-kit, Framer Motion | 0001 |
| ORM | **Drizzle ORM** + elle yazılmış SQL migration'ları (RLS, trigger, fonksiyon) | 0002 |
| DB | **PostgreSQL 18** (yerel `uuidv7()`, RLS, JSONB, FTS, `pg_trgm`, `unaccent`) | 0002 |
| Kuyruk | Redis 7 + BullMQ; tenant'a bölünmüş adil kuyruk | 0006, 0014 |
| Olay yolu | Transactional outbox → relay → BullMQ | 0006 |
| Gerçek zamanlı | **SSE** (Last-Event-ID ile yeniden oynatma) + Redis pub/sub fan-out; softphone medyası SIP/WSS (WebRTC) doğrudan santrale | 0007 |
| Kimlik | argon2id, kısa ömürlü erişim JWT (EdDSA, 10 dk) + httpOnly döner refresh çerezi, TOTP, OIDC (openid-client), SAML (G1) | 0009 |
| Yetki | Merkezi motor `can()` + aynı kuraldan SQL predicate; RLS son savunma hattı | 0004 |
| Sorgu dili | **RQL** (Flexa Query Language): el yazımı lexer/parser → AST → parametreli SQL | 0008 |
| Dosya | S3 uyumlu (yerelde ve tek sunucuda SeaweedFS), imzalı URL, tenant ön eki | 0013 |
| Gözlemlenebilirlik | Pino, OpenTelemetry (OTLP), `/healthz`, `/readyz` | 0001 |
| Test | Vitest, Testcontainers (PG + Redis), Playwright, fast-check (property/fuzz) | 0001 |
| Telefoni | `TelephonyProvider` arayüzü; ilk adaptörler Asterisk ARI + genel webhook CCaaS; simülatör | 0015 |
| AI | `packages/ai-gateway` (OpenAI uyumlu iç arayüz); model seçimi G11'de ADR ile | 0022 |

## 3. Monorepo yapısı

```text
apps/
  api/            NestJS + Fastify: REST, SSE, Data Servisi, operatör API'si, otomasyon tüketicileri
    src/modules/  iş modülleri (auth, access, tasks, crm, quotes, customers, telephony, dialer, qa, reports, ai, …)
    src/seed/     demo tohumları ve sahte santral
  worker/         outbox relay ve e-posta
  web/            Next.js: tenant arayüzü; operatör konsolu /operator altında
packages/
  db/             şema, SQL göçleri, RLS, withTenant, işletme araçları (yedek doğrulama, anahtar döndürme)
  contracts/      Zod sözleşmeleri, uç kataloğu, hata kodları, OpenAPI
  authz/          can(), predicate(), alan politikası; matristen üretilir
  modules/        modül kataloğu, planlar, bağımlılık grafiği
  config/         ortam değişkeni doğrulaması
  security/       argon2id, JWT, TOTP, zarf şifreleme
  query-lang/     RQL: ayrıştırıcı, SQL derleyici
  formula/        özel alan formülleri
  workflow/       durum makinesi ve bağımlılık grafiği
  recurrence/     tekrar kuralları (RRULE, saat dilimi)
  sla/            çalışma takvimi ve SLA hesabı
  tabular/        CSV ve Excel okuma, yazma
  telephony/      TelephonyProvider, Asterisk ve webhook uyarlayıcıları, simülatör
  ai-gateway/     model istemcisi, temizleyici, yanıt doğrulayıcı, eval
  ui/  brand/     tasarım sistemi, token'lar, logo
infra/            Dockerfile'lar, Caddy, yedekleme, alarm kuralları
scripts/          denetimler ve üreticiler (pnpm check), demo, ölçüm
docs/             ADR, kılavuzlar, işletme, güvenlik
```

**Modül sınırı kuralları**

1. `apps/*` birbirini import etmez (E2E testleri dahil); ortak kod `packages/*` içindedir.
2. Veritabanına yalnızca `packages/db` üzerinden erişilir; bir modül başka modülün tablosuna **yazmaz**, yalnızca o modülün servis arayüzünü çağırır veya olayına abone olur.
3. Yetki kararı yalnızca `packages/authz` üzerinden verilir (yeni yetki mantığı başka yerde yazılmaz).
4. Bir modülün API rotaları, menü öğeleri, izinleri ve işleri yalnızca manifestinde bildirilir (`packages/modules`), modül kapısı merkezi olarak uygular.

## 4. İstek yaşam döngüsü (tenant bağlamı ve yetki)

```mermaid
sequenceDiagram
  participant C as İstemci
  participant G as Fastify hook'ları
  participant A as AuthN
  participant M as Modül kapısı
  participant Z as authz.can()
  participant S as Servis/Repository
  participant DB as PostgreSQL (RLS)
  C->>G: HTTPS isteği (Bearer JWT / API anahtarı)
  G->>G: request-id, rate limit (tenant + kullanıcı), güvenlik başlıkları
  G->>A: kimlik doğrula
  A-->>G: principal {userId, tenantId, authzVersion}
  Note over A: tenantId JWT/anahtar kaydından gelir,<br/>gövde/başlık/sorgu parametresinden ASLA
  G->>M: rota modülü bu tenant'ta açık mı?
  M-->>G: kapalı → 404 MODULE_DISABLED
  G->>Z: AuthzContext yükle (Redis: tenant,user,authzVersion)
  G->>S: handler
  S->>Z: can(ctx, action, resource) / predicate(ctx, type, action)
  S->>DB: BEGIN + set_config(app.tenant_id, app.user_id,<br/>app.segments, app.authz_version) yerel
  S->>DB: SELECT ... WHERE <authz predicate> (parametreli)
  DB-->>S: RLS (tenant + segment) süzülmüş satırlar
  S->>DB: INSERT outbox_events (aynı transaction)
  S->>DB: COMMIT
  S-->>C: yanıt (FLS uygulanmış alanlar)
```

- **İki katmanlı savunma:** (1) uygulama katmanı `authz` predicate'i (kapsam, rol, alan), (2) veritabanı RLS (tenant + segment). Kapsam (kendi/ekip/kuyruk) RLS'te değil predicate'te uygulanır; tenant ve segment **her iki katmanda** da uygulanır.
- **Transaction başına bağlam:** `set_config(..., true)` (= `SET LOCAL`); bağlantı havuzuna sızmaz. Bağlam ayarlanmadan çalıştırılan sorgu RLS politikası gereği **sıfır satır** döner (`current_setting('app.tenant_id', true)` NULL).

## 5. Veritabanı rolleri

| Rol | Kullanım | Özellik |
|---|---|---|
| `flexa_owner` | Migration'lar | Tabloların sahibi; uygulama asla bu rolle bağlanmaz |
| `flexa_app` | API ve worker iş işleme | `NOBYPASSRLS`, tablo sahibi değil, tüm tenant tablolarında `FORCE ROW LEVEL SECURITY` |
| `flexa_relay` | Outbox relay | `BYPASSRLS` ama yalnızca `outbox_events` üzerinde `SELECT, UPDATE` izni |
| (çözümleyiciler) | Kimlik, tenant ve sistem işleri | Ayrı rol yerine `app` şemasındaki dar kapsamlı `SECURITY DEFINER` fonksiyonları; sahipleri `flexa_owner`, `flexa_app` yalnızca EXECUTE iznine sahip. Kullanıcıya bağlı olanlar parametre yerine `app.user_id()` kullanır |

- **Operatör konsolu** ayrı bir veritabanı rolü kullanmaz: `flexa_app` ile çalışır, operatörlük `platform_operators` tablosundan doğrulanır ve platform işlemleri definer fonksiyonlarından geçer. Tenant verisine yalnız süreli destek erişimiyle girilir (ADR-0014).
- **Raporlar** ayrı bağlantı havuzuyla çalışır; `REPORT_DATABASE_URL` verilirse okuma kopyasına gider (ADR-0028).

## 6. Tenant'a bağlı olmayan (global) tablolar: kapalı liste

"Her tabloda `tenant_id`" kuralının bilinçli ve kapalı istisnaları (ADR-0003). Listenin kaynağı `packages/db/src/schema.ts` içindeki `GLOBAL_TABLES`'tır.

| Tablo | Neden global |
|---|---|
| `tenants` | Tenant kaydının kendisi |
| `users`, `user_credentials`, `user_mfa`, `auth_sessions`, `refresh_tokens`, `email_tokens`, `auth_events` | Bir kişi birden çok tenant'a üye olabilir |
| `platform_operators`, `operator_actions` | Platform verisi |
| `telephony_unrouted_events` | Hiçbir tenant'a çözülemeyen santral olayları; işlenmez |
| `ai_models`, `platform_flags` | Platform model kaydı ve anahtarları |
| `schema_migrations` | Göç kaydı |

Global tablolarda da RLS zorunludur. Listeye ekleme yalnızca ADR ile yapılır; `rls.int.test.ts` listede olmayan ve `tenant_id` ya da zorunlu RLS içermeyen tabloyu reddeder.

## 7. Olay mimarisi

```text
Servis (tx) ─┬─ iş tablosu yazımı
             ├─ activity_events (append-only, timeline)
             └─ outbox_events (aynı tx)            ← en az bir kez teslim
                    │  relay: LISTEN/NOTIFY uyandırma + FOR UPDATE SKIP LOCKED
                    ▼
        BullMQ olay kuyrukları  (tenant_id hash → shard; `automation` servisi tüketir)
                    │
     ┌──────────────┼───────────────┬──────────────┬───────────────┐
     ▼              ▼               ▼              ▼               ▼
 otomasyon      bildirim/mention  webhook teslim  SSE fan-out    arama indeksi /
 motoru         (G6)              (HMAC, retry)   (Redis pub/sub) okuma modeli
```

- Olay zarfı: `{id(uuidv7), type, version, tenantId, occurredAt, actor, resource{type,id,segment}, causationId, correlationId, depth, payload}`. Katalog: `docs/events.md`.
- **İdempotency:** tüketici başına `processed_events(consumer, event_id)` benzersiz anahtarı; otomasyon için `automation_runs(rule_id, event_id, record_id)` benzersiz.
- **Döngü koruması:** `depth` (zincir derinliği, varsayılan max 5) + `causation` zincirinde aynı `rule_id` tekrar görülürse durdurma.
- **DLQ:** denemeleri biten olay `dead_letters` tablosuna yazılır; yeniden oynatma `docs/ops/automation-dlq.md`.

## 8. Yetki modeli (özet; ayrıntı ADR-0004)

```text
ERİŞİM = ModülAçık ∧ RolYetkisi(eylem) ∧ SegmentYetkisi ∧ KapsamEşleşmesi ∧ AlanPolitikası   (varsayılan: reddet)
```

- `AuthzContext` = {tenantId, userId, roleIds, permissions[modül.kaynak.eylem → kapsam], segments(etkin, süreli), teamIds (üye/yönetici), queueIds, roleHierarchyPath, fieldPolicies, enabledModules, authzVersion}.
- Önbellek: Redis `authz:{tenant}:{user}:{authzVersion}`; her yetki/ekip/segment/modül değişikliği `memberships.authz_version` değerini artırır, JWT'deki sürüm DB'deki sürümle eşleşmezse bağlam yeniden yüklenir → "en geç bir sonraki istek" (G2 kabul kriteri).
- `predicate(ctx, resourceType, action)` → Drizzle `SQL` parçası; liste, sayım, arama, rapor, export, SSE abonelik süzgeci, ekran açma ve Data Servisi **aynı fonksiyonu** kullanır.
- 404 / 403: kayıt predicate'e takılıyorsa **404** (varlık sızdırılmaz); görünür ama eylem yetkisizse **403**.
- Faz 4 RBAC'ı ile G2 yetki çekirdeği **tek motor olarak** inşa edilir (iki ayrı motor yazılmaz).

## 9. Segment modeli (ayrıntı ADR-0010)

- Kimlik tabloları (`accounts`, `contacts`): `segments segment[] NOT NULL` (bir kişi/firma iki segmentte olabilir, SEG-05).
- İşlem tabloları (`leads`, `opportunities`, `quotes`, `orders`, `returns`, `campaigns`, `calls`, …): `segment segment NOT NULL` (tek değer).
- `tasks`, `cases`, `notes`, `activity_events`: `segment segment NULL`; NULL = segmentten bağımsız (iç iş); ilişkili kayıttan türetilir.
- RLS: `segment IS NULL OR segment = ANY(app_segments())` / `segments && app_segments()`.
- Tenant satış modu `b2b_only` ise kullanıcı yetkisi ne olursa olsun etkin segment kümesi `{b2b}` ile kesişir.

## 10. Dağıtım topolojisi (Docker Compose)

| Servis | İmaj | Not |
|---|---|---|
| `postgres` | postgres:18 | İlk açılışta rolleri oluşturur |
| `redis` | redis:7 | AOF açık (kuyruk dayanıklılığı) |
| `s3` | SeaweedFS | Ekler, ses kayıtları, dışa aktarmalar |
| `migrate` | `flexa-api` | Tek seferlik; göçler bitmeden API açılmaz |
| `api` | `flexa-api` | Durumsuz; çoğaltılabilir |
| `automation` | `flexa-api` | Olay tüketicileri ve zamanlanmış işler; dışa açık portu yok |
| `worker` | `flexa-worker` | Outbox relay, e-posta |
| `web` | `flexa-web` | |
| `mailpit` | mailpit | Yalnız yerel |
| `demo-pbx` | `flexa-api` | Yalnız yerel, `demo` profili: sahte santral |
| `ollama` | ollama | İsteğe bağlı, `ai` profili |
| `caddy` | caddy | Yalnız üretim: HTTPS |

Üretim dosyası `docker-compose.prod.yml`, kurulum [`docs/ops/deploy.md`](ops/deploy.md). Ölçümler ve alarmlar [`docs/ops/observability.md`](ops/observability.md).

## 11. Fonksiyonel olmayan hedefler ve nasıl kanıtlanacakları

| Hedef | Ölçüm yöntemi | Faz |
|---|---|---|
| Liste API p95 < 200 ms (10 bin kayıt, yetki predicate'li) | `perf.yml` ölçümleri + `EXPLAIN ANALYZE` çıktısı `docs/perf/` | 2, 4, 8 |
| Lookup p95 < 150 ms | `docs/perf/p10-dataservice-lookup.md` | G7 |
| Bildirim uçtan uca p95 < 2 sn | CI'da `notification-latency` ölçümü | G6 |
| Tenant/segment sızıntı = 0 | matris tabanlı üretilmiş test paketi | 1, G1, G2, G10 |
| Kanban optimistic < 100 ms | Playwright performans ölçümü | 6 |

## 12. İlgili dokümanlar

- ADR dizini: `docs/adr/README.md`
- ER diyagramı: `docs/er-diagram.md`
- API taslağı: `docs/api-draft.md`
- Olay kataloğu: `docs/events.md`
- Risk kaydı: `docs/risks.md`
- Varsayımlar: `docs/assumptions.md`
- Faz planı: `docs/phase-plan.md` · bilinen sınırlar: `docs/roadmap.md`
- Gereksinim analizi ve düzeltmeler: `docs/requirements-review.md`
- Kurumsal: `docs/enterprise/` (izlenebilirlik, kullanıcı hikâyeleri, yetki matrisi YAML, modül manifest şeması, wireframe'ler)
- Marka/token: `packages/ui/tokens.json`, `docs/contrast-report.md`
