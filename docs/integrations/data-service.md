# Data Servisi API kılavuzu (`/dataservice/v1`)

Bu kılavuz santralin, IVR'ın ya da otomatik arayıcının Flexa müşteri verisine erişmesi içindir. Tasarım: ADR-0016, `docs/p10-plan.md` §17–21. Sözleşmenin kendisi: `GET /dataservice/v1/openapi.json` (kopyası `docs/api/dataservice-v1.openapi.json`).

## Kimlik
- Ayarlar → Data Servisi → **Yeni istemci**. Anahtar (`fxds_…`) yalnızca bir kez gösterilir.
- Her istek anahtarı taşır: `Authorization: Bearer fxds_<önek>_<sır>`.
- İstemci şunlarla sınırlanabilir:
  - kapsamlar (`lookup`, `routing`, `ingest`, `dialer_export`);
  - segmentler (B2B, B2C);
  - alanlar;
  - IP izin listesi;
  - mTLS sertifika parmak izi;
  - dakikalık istek sınırı (aşılınca 429 ve `Retry-After`).
- Her istek erişim kaydına yazılır ve kayıt 90 gün tutulur. Numara kayda düz metin olarak yazılmaz, özeti tutulur.

## Arayan bilgisi
```http
GET /dataservice/v1/lookup?phone=05321112233&fields=displayName,priority,ownerExtension
```
```json
{ "phone": "+905321112233", "known": true, "ambiguous": false,
  "match": { "displayName": "Deniz Kara", "priority": "high", "ownerExtension": "101" }, "deniedFields": [] }
```
- Numara E.164 ya da çalışma alanının ülkesindeki ulusal biçimde verilebilir.
- Yalnızca istemcinin segmentlerindeki kayıtlar eşleşir. Görünmeyen kayıt "bilinmiyor" olarak döner; kaç kayıt olduğu ya da segmenti sızmaz.
- `fields` verilmezse istemcinin aldığı tüm alanlar döner. İzin dışı istenen alan dönmez, `deniedFields` içinde listelenir ve istek kaydedilir.
- **Gecikme:** sunucu 120 ms içinde cevap veremezse `504` ve `Retry-After: 0` döner. Santral bu durumda ve 150 ms içinde yanıt alamadığında varsayılan akışına geçmelidir. Ölçüm: `docs/perf/p10-dataservice-lookup.md`.

## Yönlendirme
`GET /dataservice/v1/routing?phone=…` şunları döner: `ownerExtension`, `segment`, `priority`, `preferredQueue` (sahibin ekibine bağlı kuyruk). Alan politikası burada da geçerlidir.

## Olaylar
`POST /dataservice/v1/events` normalize şemadaki (`flexa.telephony.v1`) en çok 100 çağrı olayını alır:
- İstemcinin bağlı santrali için çalışır.
- Gövde `{ "events": [...] }` biçimindedir.
- Gövde santralin webhook sırrıyla imzalanır: `X-Flexa-Signature: t=<unix>,v1=<hex HMAC-SHA256(sır, t + "." + gövde)>`.
- Gelen çağrı yalnızca çalışma alanının DID'iyle kabul edilir.
- Yanıt `{ accepted, duplicates, unrouted }` biçimindedir. Aynı olay ikinci kez `duplicates` olarak sayılır.

## CDR içe aktarımı
`POST /dataservice/v1/cdr-imports` ile CDR dosyası gönderilir:
- Biçim: `Content-Type: application/x-ndjson` ya da `text/csv`; en çok 5 MB.
- Sütunlar ya da alanlar: `callId, direction (in|out), from, to, startedAt, answeredAt, endedAt, durationSec, cause, agentExtension, queueRef`.

```text
callId,direction,from,to,startedAt,answeredAt,endedAt,durationSec,agentExtension
1700000001.42,in,05321112233,02121234567,2026-11-29T10:00:00+03:00,2026-11-29T10:00:05+03:00,2026-11-29T10:01:05+03:00,60,101
```

- Yanıt `202` ve içe aktarma kimliğidir. Durum `GET /dataservice/v1/imports/{id}` ile sorulur: `queued`, `running`, `done` ya da `failed`; ayrıca uygulanan ve atlanan satır sayıları ve hatalar.
- Kayıtlar mutabakatla aynı işlenir:
  - eksik çağrı oluşturulur;
  - bitişi eksik olan tamamlanır;
  - elle kaydedilmiş çağrı birleştirilir;
  - süre farkı raporlanır.
- Aynı dosyayı tekrar göndermek bir şey eklemez.

## Arama listesi dışa aktarımı
`GET /dataservice/v1/dialer-lists/{id}/export?format=csv|json` listeyi verir:
- Listeler Arama listeleri ekranında tanımlanır.
- Telefonu olmayanlar, aranmayacaklar listesindekiler ve B2C'de telefon rızası olmayanlar çıkarılır.
- JSON çıktı arama saatlerini (`callingHours`) taşır. CSV'de bunlar `X-Calling-Hours` başlığındadır.
- Her dışa aktarma denetim kaydına yazılır.

## Sürüm
`/dataservice/v1` yalnızca ek değişiklik alır: yeni alan, yeni uç ya da yeni isteğe bağlı parametre. Bozucu değişiklik `/dataservice/v2` olur. CI'daki `scripts/check-dataservice-contract.mjs` yayımlanmış sözleşmeden bir şey kaldırılmasını ya da zorunlu hale getirilmesini engeller.
