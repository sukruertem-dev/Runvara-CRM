# AI mimari özeti

Kaynak: ADR-0022, ADR-0025 ve `docs/p12-plan.md`. Bu belge, kodu okumadan hattın nasıl çalıştığını anlatır.

## Temel kurallar
1. **Sayıları model değil rapor motoru üretir.** Model metinde sayı yazamaz; `{{metric:anahtar}}` yer tutucusu yazar. Değeri motorun çıktısından hat yerleştirir.
2. **Veri, isteyenin yetkisiyle toplanır.** Kaynaklar:
   - rapor motoru: rapor kapsamı, kayıt predicate'i ve alan düzeyi güvenlik;
   - kayıtlar: okuma predicate'i.

   Model, kişinin açamayacağı hiçbir şeyi görmez.
3. **Kullanıcı içeriği talimat değil veridir.** Kayıt metinleri bir `<data>` bloğu içinde gider. Talimat benzeri metin işaretlenir; yanıtta yankılanırsa yanıt reddedilir.
4. **Ham istem ve yanıt saklanmaz.** `ai_requests` yalnızca üst veri tutar. Saklananlar yalnızca şunlardır:
   - özet ve rapor için denetlenmiş sonuç (B164);
   - soru geçmişi için soru ve plan (B171).
5. **Tenant'lar karışmaz.** Hiçbir istem, önbellek anahtarı, kuyruk işi ya da kayıt iki tenant'ın verisini birlikte taşımaz.

## Hat
```
istek ─► kapılar ─► toplayıcı ─► korumalar ─► gateway ─► model ─► doğrulayıcı ─► yerleştirme ─► yanıt
           │           │            │                               │
           │           │            └ maskeleme, <data> bloğu        └ şema, bölüm, kaynak, yer tutucu,
           │           └ rapor motoru (canlı) + okuma predicate'i       serbest sayı, bağlantı, talimat yankısı,
           └ platform/tenant anahtarı, özellik, model, onay, kota, hız    yabancı yazı
```
- **Kapılar:**
  - platform kill switch;
  - tenant ayarı (varsayılan kapalı);
  - özellik listesi;
  - aktif model;
  - dış model onayı;
  - aylık kota;
  - kişi başına dakikalık hız.
- **Fallback:** herhangi bir adım başarısız olursa yanıt, nedeniyle birlikte deterministik veri paketidir (rakamlar ve kayıtlar). Kullanıcı "AI anlatısı kullanılamıyor: …" notunu görür.
- **Önbellek:** anahtar; tenant, kişi, yetki özeti, veri paketi, model ve dilden oluşur. Yetki ya da veri değişince eski anlatı dönmez.

## Özellikler
| Özellik | Veri | Saklanan |
|---|---|---|
| Günün özeti | Rol şablonu; yönetici ve admin için yönetici paneli | `ai_summaries` (günde bir, yetki özetiyle) |
| Kişi raporu | İsteyenin yetkisi, konu kişiye daraltılmış | `ai_report_runs` (sürümlü); başkası hakkındaysa `ai_transparency_log` |
| Kayıtlı rapor | Sahibin o anki yetkisi | `ai_report_definitions` |
| Akıllı sorgu | Planlayıcı tek okuma aracı seçer: rapor motoru ya da RQL'li liste | `ai_query_history` (soru ve plan, yanıt yok) |
| Kayıt özeti | Kaydın okunabilen notları | — |

## İş kuyruğu
- **Kuyruk:** `ai` kuyruğu ayrıdır. Tenant başına adalet yuvası vardır (`AI_TENANT_CONCURRENCY`) ve işler yalnızca kimlik taşır.
- **Zamanlanmış özet:** kişinin saat diliminde hazırlanır; kişiye göre 0–10 dakikalık sabit bir gecikmeyle yayılır.
- **Üretim dağılımı:** işçi otomasyon sürecinde, API'den ayrı çalışır.

## Bileşenler
- **`packages/ai-gateway`:**
  - OpenAI-uyumlu sağlayıcı;
  - korumalar ve doğrulayıcı;
  - eval ve kapı;
  - test için sahte sunucu.
- **`apps/api/src/modules/ai`:** hat (`ai.service.ts`), toplayıcılar, özet, rapor, sorgu, not özeti, kayıtlı rapor ve işler.
- **Göçler:** `0035`–`0037`.
- **Ekranlar:** `/ai`, `/settings/ai`, ana sayfa kartı, kayıtların "Notlar" sekmesi, komut paleti.
