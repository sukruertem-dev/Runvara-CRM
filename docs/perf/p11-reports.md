# Rapor motoru performansı (P11b)

> Üretildi: 2026-11-30T07:57:28.290Z · `pnpm --filter @flexa/api test:perf` · 100000 görev (120 güne yayılmış, %60'ı kapalı, dört sahip), 30000 B2B fırsat (%40 kazanılmış, %20 kaybedilmiş). Senaryo başına 40 ardışık istek (3 ısınma isteği hariç). Önbellek kapalı: her istek hesaplanır.
> Ölçüm süreç içi (Fastify inject): kimlik doğrulama, tenant guard, okuma predicate’i ve rapor kapsamı (RLS dahil), rapor havuzu, salt okunur işlem ve tenant semaforu dahil. PostgreSQL 18 kapsayıcıda; rapor havuzu birincil veritabanında ayrı bir havuz (okuma kopyası yok).

## Rapor sorguları

| Senaryo | Kaynak | İstek | p50 (ms) | p95 (ms) | Hedef p95 (ms) | Sonuç |
|---|---|---|---|---|---|---|
| Admin: tasks per week × person, 90 days (summary) | summary | 40 | 29.2 | 53.4 | 300 | ✅ |
| Admin: the same with a filter (live, every row) | live | 40 | 176.2 | 225.8 | 1500 | ✅ |
| Admin: open, overdue, SLA by person (live) | live | 40 | 244.7 | 389.1 | 1500 | ✅ |
| Manager (team): open, overdue, SLA by person | live | 40 | 170.3 | 242.4 | 1500 | ✅ |
| Sales rep (own): tasks per week × person | live | 40 | 96.0 | 127.2 | 1500 | ✅ |
| Admin: win rate by owner, by closing date, 90 days (live) | live | 40 | 78.3 | 115.3 | 1500 | ✅ |
| Manager: funnel by stage, this year (live) | live | 40 | 82.1 | 115.5 | 1500 | ✅ |

## Özet tablo

- İlk kurulum (görev ve fırsat, bütün geçmiş): 2466 ms, 360 satır.
- Artımlı yenileme (yalnızca değişen gün): 194 ms.

## Operasyonel liste, rapor yükü altında

Satış temsilcisinin görev listesi (`GET /v1/tasks?limit=50`), 200 ardışık istek. Yük: dört rapor döngüsü (Admin ve Yönetici; canlı ve özet sorgular) beklemeden çalışır. Tenant başına en çok üç rapor aynı anda hesaplanır, fazlası 429 alır.

| Durum | p50 (ms) | p95 (ms) |
|---|---|---|
| Yüksüz | 257.1 | 440.0 |
| Rapor yükü altında | 477.6 | 688.2 |

- Ölçüm penceresinde 1533 rapor hesaplandı (15.2 rapor/sn); 0 istek eşzamanlılık sınırına takıldı (429 `REPORT_BUSY`).
- Hedef: yük altında liste p95'i yüksüz p95'in 2 katı + 50 ms'nin altında kalır (930 ms): ✅. Veritabanı ve makine ortaktır; okuma kopyası CPU'yu da ayırır.
- Neden yormuyor:
  - Geniş kapsamlı geniş raporlar özet tablodan okunur; özet tablo gün, segment ve sahip başına satır tutar.
  - Canlı sorgular tenant semaforuyla sınırlanır ve rapor havuzunda çalışır; operasyonel havuzun bağlantılarını almaz.
  - Zaman aşımı (`REPORT_STATEMENT_TIMEOUT_MS`) kontrolden çıkan sorguyu keser.
- Okuma kopyası (`REPORT_DATABASE_URL`) verildiğinde canlı sorguların CPU ve G/Ç yükü de birincilden çıkar (ADR-0028 §4).

## JIT

- Rapor işlemlerinde PostgreSQL JIT kapalıdır (`jit = off`, ADR-0028 §4).
- Kayıt predicate’inin alt planları maliyet tahminini JIT eşiğinin üstüne çıkarıyordu. Derleme tek başına ~3,2 sn sürüyordu, sorgunun kendisi 77 ms.
- İlk ölçümde temsilcinin görev raporu p95 3 535 ms, Yöneticininki 4 340 ms idi. JIT kapatılınca yukarıdaki değerlere indi.
- Operasyonel liste (temsilcinin görev listesi, yüksüz p50 ~260 ms) aynı predicate’i kullanır ve aynı nedenden etkileniyor olabilir. Bu, rapor motorunun dışında ayrı bir iş olarak ölçülecek.
