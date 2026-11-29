# Global arama performansı (P11a)

> Üretildi: 2026-11-29T20:43:17.966Z · `pnpm --filter @flexa/api test:perf` · 100000 kişi ve 100000 görev (onda biri satış temsilcisinin), senaryo başına 150 ardışık istek (5 ısınma isteği hariç).
> Ölçüm süreç içi (Fastify inject): kimlik doğrulama, tenant guard, her türde okuma predicate’i (RLS dahil), tam metin + trigram eşleşme ve vurgulama dahil; ağ gecikmesi hariç. PostgreSQL 18 kapsayıcıda.

| Senaryo | İstek | p50 (ms) | p95 (ms) | p99 (ms) | Hedef p95 < 300 ms |
|---|---|---|---|---|---|
| Admin, a name (folded: "sukru") | 150 | 46.9 | 75.6 | 136.9 | ✅ |
| Admin, two words with Turkish letters | 150 | 132.4 | 190.1 | 236.8 | ✅ |
| Admin, a typo ("Ozturkk") | 150 | 197.1 | 281.3 | 386.0 | ✅ |
| Admin, a stem in the body ("projeleri" → proje) | 150 | 118.5 | 144.1 | 188.1 | ✅ |
| Sales rep (own records), a name | 150 | 124.3 | 168.0 | 242.0 | ✅ |
| Sales rep, a task title | 150 | 150.6 | 217.4 | 270.2 | ✅ |

## Pay neden dar (B145)

- Arama tabloları RLS altındadır. PostgreSQL, sızıntı güvenli (LEAKPROOF) olmayan işleçleri (`@@`, `<%`) satır güvenliği koşullarından önce çalıştırmaz. Bu yüzden `fts` ve trigram GIN dizinleri aday seçmek için kullanılamaz: tenant ve segment koşuluyla gelen her satır sırayla süzülür.
- Alınan önlemler:
  - Sorgu sabitleri plana gömülür.
  - Puanlama önce en çok 500 aday üzerinde yapılır.
  - Türler paralel aranır.
  - Yazım toleransı (trigram) ikinci aşamadır: kelime eşleşmesi yetersiz kaldığında çalışır.
- Kalıcı çözüm, süper kullanıcıyla çalışan kurulum adımında (`packages/db/sql/roles.sql`) sızıntı güvenli sarmalayıcı işleçler tanımlamaktır; böylece GIN dizinleri RLS ile birlikte kullanılabilir. Bu karar ADR ile P13 sertleştirmesinde ele alınacak.
