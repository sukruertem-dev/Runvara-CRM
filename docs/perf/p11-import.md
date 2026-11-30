# İçe aktarma: 50 000 satır (P11a, AC-F7-3)

> Üretildi: 2026-11-29T20:38:37.365Z · `pnpm --filter @flexa/api test:perf` · PostgreSQL 18 kapsayıcıda, tek API süreci.

| Satır | Oluşturulan | Hatalı (raporlandı) | Süre (sn) | Satır/sn |
|---|---|---|---|---|
| 50000 | 49950 | 50 | 493 | 101 |

Her satır kayıt API’sinden yazılır: doğrulama, iletişim noktaları (telefon E.164), zaman çizelgesi ve olay dahil. İş 500 satırlık parçalarla, 4 eşzamanlı yazımla ilerler; kirasını her parçada yeniler.
