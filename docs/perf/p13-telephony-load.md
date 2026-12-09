# Çağrı olay yükü (P13b, G10)

> Üretildi: 2026-12-09T10:21:34.810Z · `pnpm --filter @flexa/api test:perf` · A: 250 çağrı × 4 olay, 20 çağrı aynı anda; B: ardışık çağrılar.
> Ölçüm süreç içi (Fastify inject): imza, DID yönlendirme, RLS, çağrı durumu, ekran açma ve outbox dahil; ağ gecikmesi hariç. PostgreSQL 18 ve Redis kapsayıcıda.

| Akış | Olay | p50 (ms) | p95 (ms) | p99 (ms) | Hedef p95 (ms) | Sonuç |
|---|---|---|---|---|---|---|
| B tek başına | 120 | 35.0 | 46.5 | 55.8 | 250 | ✅ |
| B, A yük altındayken | 236 | 62.5 | 85.1 | 105.7 | 250 | ✅ |
| A (20 eşzamanlı çağrı) | 1000 | 292.4 | 347.4 | 388.5 | — | — |

- A'nın yükü 15.2 sn sürdü, 66 olay/sn kabul edildi (tek API süreci).
- A'nın 253 çağrısının hepsi bitti; 1012 olayın hepsi işlendi, hata yok.
- 100 olay ikinci kez gönderildi: 202 ile kabul edildi, yeni olay veya çağrı oluşmadı.
- Kiracılar arası olay-çağrı eşleşmesi: 0.
- Sağlayıcı başına sınır dakikada 1200 olaydır; aşan istekler 429 alır ve sağlayıcı yeniden dener.
