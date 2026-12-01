# Sabah yoğunluğu — yük ölçümü

Kanıt: `apps/api/test/ai-load.int.test.ts`. Ham sonuç: `docs/ai/load-run.json`; her koşuda yeniden yazılır.

## Senaryo
- **Kişiler:** bir çalışma alanında 31 kişi (30 temsilci ve Admin).
- **Özet saati:** hepsinin özet saati 00:00, yani hepsi aynı anda zamanı gelmiş. Yayma kapalıdır; bu, yaymanın önlemek için var olduğu en kötü durumdur.
- **Model:** her yanıtta 400 ms bekleyen yavaş bir model; tenant eşzamanlılığı 4.
- **Ölçüm:** özetler üretilirken başka bir modülün ucu (görev listesi) 40 kez çağrılır; p95 gecikme yüksüz duruma göre karşılaştırılır.
- **Aynı süreç:** API ve AI işçisi aynı süreçtedir. Üretimde işçi otomasyon sürecinde ayrıdır, yani ölçüm kötü durumu yansıtır.

## Sonuç (2026-12-01, geliştirme makinesi, iki koşu)
İkinci koşu, tam entegrasyon koşusunun içinde makine yüklüyken yapıldı. `load-run.json` ilk koşudur.

| Ölçüt | Değer | Sınır |
|---|---|---|
| Görev listesi p95, yüksüz | 37 ms / 47 ms | — |
| Görev listesi p95, sabah yükünde | 87 ms / 148 ms | 3 × yüksüz ya da 250 ms'nin büyüğü; en çok 750 ms |
| 31 özetin bitmesi | 4,7 sn / 6,0 sn | — |
| Tekrar | 0 (her özet bir kez) | 0 |

## Önlemler
- **Yayma:** zamanlanmış özetler kişiye göre sabit bir gecikmeyle 0–10 dakikaya yayılır (SHA-256 tabanlı ofset; `spreadDelay`).
- **Ayrı kuyruk:** `ai` kuyruğu diğer kuyruklardan ayrıdır. Tenant başına eşzamanlılık `AI_TENANT_CONCURRENCY` ile sınırlıdır ve işçi eşzamanlılığı 4'tür.
- **Tek teslim:** her özet satırla bir kez teslim edilir (`scheduled_at`).

## Boyutlandırma ile ilişki
`docs/ai/sizing.md` CPU'da 1.7B modelin üretim hızını 3,3 token/sn olarak ölçtü; bu hız sabah yükü için yetersizdir. Üretim önerisi GPU'da 8B modeldir (ADR-0025).

Kuyruk gecikmesi kabaca şöyle hesaplanır: kişi sayısı × yanıt süresi ÷ (eşzamanlılık × tenant sayısı). 10 dakikalık yayma penceresi, GPU'da yanıt başına birkaç saniyeyle yüzlerce kişilik tenant'ları karşılar.
