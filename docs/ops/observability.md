# Gözlemlenebilirlik: metrikler, panolar ve alarmlar

> P13c (Faz 8 gözlemlenebilirlik). Nöbetçi ve işletim ekibi içindir. Alarmlar: `infra/observability/alerts.yml`. Olay adımları: `docs/ops/runbook.md`.

## Kaynaklar
| Kaynak | Ne verir | Nasıl açılır |
|---|---|---|
| `GET /metrics` | Prometheus metinleri: HTTP hata oranı ve süre dağılımı, outbox, DLQ, kuyruklar, SLA denetimi, webhook teslimatı, telefoni, bağımlılıklar | `METRICS_TOKEN` (en az 32 karakter) ayarlanır; boşsa uç yoktur (404) |
| `GET /readyz` | DB ve Redis erişimi (2 sn); 503 olunca yük dengeleyici trafiği keser | Her zaman açık |
| `GET /healthz` | Süreç ayakta | Her zaman açık |
| OpenTelemetry izleri | İstek ve SQL süreleri | `OTEL_EXPORTER_OTLP_ENDPOINT` |
| Günlükler | JSON (pino), istek kimliği (`x-request-id`) | `docker compose logs`; servis başına 50 MB |

## `/metrics` erişimi
- **Ağ:** uç yalnız iç ağda okunur. Caddy, genel adlarda (`api.<alan>/metrics`, `app.<alan>/api/metrics`) 404 döner.
- **Toplayıcı:** Prometheus ya da Grafana Agent aynı Docker ağına bağlanır ve `http://api:4000/metrics` adresini okur. Başlık: `Authorization: Bearer <METRICS_TOKEN>`.
- **Token:** sır kasasında durur, `.env.production`'a yazılır. Sohbete, bilete ya da depoya yazılmaz.
- **İçerik:** platform toplamlarıdır. Kiracı, kişi ya da kayıt adı ya da kimliği yer almaz; `metrics.int.test.ts` bunu denetler. Bir kiracının metriği gerekiyorsa operatör konsolu kullanılır.

Örnek toplayıcı işi:
```yaml
scrape_configs:
  - job_name: flexa-api
    scrape_interval: 30s
    authorization: { type: Bearer, credentials_file: /etc/prometheus/flexa-metrics-token }
    static_configs: [{ targets: ['api:4000'] }]
rule_files: [/etc/prometheus/flexa-alerts.yml]   # infra/observability/alerts.yml
```

## Metrikler
| Metrik | Tür | Anlamı |
|---|---|---|
| `flexa_http_requests_total{status_class}` | sayaç | Cevaplanan istekler (2xx, 3xx, 4xx, 5xx). Sondalar ve toplama dahil değildir |
| `flexa_http_request_duration_seconds{status_class}` | histogram | Cevap süresi; dilimler 25 ms–5 sn |
| `flexa_dependency_up{dependency}` | gösterge | `postgres`, `redis`: 1 erişilebilir, 0 erişilemez |
| `flexa_outbox_backlog` | gösterge | Relay'in henüz yayımlamadığı alan olayları |
| `flexa_outbox_oldest_seconds` | gösterge | En eski yayımlanmamış olayın yaşı; otomasyon, bildirim ve webhook gecikmesi |
| `flexa_dead_letters_open` | gösterge | Yeniden oynatılmamış otomasyon DLQ kayıtları |
| `flexa_queue_jobs{queue,state}` | gösterge | BullMQ kuyruk başına bekleyen, çalışan, geciken ve başarısız iş |
| `flexa_sla_check_last_success_age_seconds` | gösterge | SLA denetiminin son başarılı çalışmasından geçen süre; denetim dakikada bir çalışır. `NaN`: hiç çalışmadı |
| `flexa_webhook_deliveries_dead_24h`, `flexa_webhook_deliveries_failing_24h` | gösterge | Son 24 saatte bırakılan ve yeniden denenen webhook teslimatları |
| `flexa_call_events_unprocessed` | gösterge | Bir dakikadan eski, uygulanmamış santral olayları |
| `flexa_telephony_unrouted_1h` | gösterge | Son bir saatte hiçbir kiracıya eşleşmeyen santral olayları |

Kuyruklar: `events`, `events-0`…`events-N` (kiracıya göre bölümlenmiş olay tüketimi), `automation-schedule`, `sla-check`, `mail`, `webhook-deliveries`, `push`, `tenant-exports`, `ai`.

## Pano önerisi
Tek panoda dört satır:
1. **Kullanılabilirlik:**
   - `up` ve `flexa_dependency_up`;
   - 5xx oranı: `sum(rate(flexa_http_requests_total{status_class="5xx"}[5m])) / sum(rate(flexa_http_requests_total[5m]))`;
   - istek hızı (durum sınıfına göre).
2. **Gecikme:**
   - 2xx p50, p95 ve p99: `histogram_quantile(0.95, sum by (le) (rate(flexa_http_request_duration_seconds_bucket{status_class="2xx"}[5m])))`;
   - liste hedefi 200 ms (P13b, `docs/perf/README.md`).
3. **Olay yolu ve kuyruklar:**
   - `flexa_outbox_oldest_seconds`, `flexa_outbox_backlog`;
   - `flexa_queue_jobs` kuyruk ve durum başına yığılı grafik;
   - `flexa_dead_letters_open`.
4. **Zamanlanmış işler ve kanallar:**
   - `flexa_sla_check_last_success_age_seconds`;
   - webhook teslimatları;
   - `flexa_call_events_unprocessed`, `flexa_telephony_unrouted_1h`.

Sunucu metrikleri (CPU, bellek, disk, Postgres bağlantı sayısı) için node-exporter ve postgres-exporter eklenebilir. Disk doluluğu %80'i geçince uyarı önerilir; yedekler aynı diskte birikir.

## Alarmlar
`infra/observability/alerts.yml`:

| Alarm | Koşul | Önem |
|---|---|---|
| `FlexaApiDown` | API toplama isteğine 2 dk cevap vermiyor | kritik |
| `FlexaDependencyDown` | DB ya da Redis 1 dk erişilemiyor | kritik |
| `FlexaHighErrorRate` | 5 dk boyunca cevapların %2'sinden fazlası 5xx | kritik |
| `FlexaSlowAnswers` | 2xx p95 10 dk boyunca > 500 ms | uyarı |
| `FlexaOutboxLag` | en eski olay 5 dk boyunca > 2 dk bekliyor | kritik |
| `FlexaQueueBacklog` | bir kuyrukta 10 dk boyunca > 1000 bekleyen iş | uyarı |
| `FlexaQueueFailures` | bir kuyrukta 30 dk'da > 20 başarısız iş | uyarı |
| `FlexaDeadLetters` | son saatte yeni DLQ kaydı | uyarı |
| `FlexaSlaWorkerStalled` | SLA denetimi 5 dk'dır tamamlanmadı | kritik |
| `FlexaWebhookDeliveriesDead` | son saatte > 10 webhook teslimatı bırakıldı | uyarı |
| `FlexaCallEventsStuck` | 10 dk boyunca > 50 uygulanmamış santral olayı | kritik |
| `FlexaUnroutedCalls` | son saatte > 100 eşleşmeyen santral olayı | uyarı |

Eşikler tek sunucu için başlangıç değerleridir. Birkaç haftalık gerçek trafikten sonra ayarlanır. Her alarmın `runbook` bağlantısı ilgili adımlara gider.
