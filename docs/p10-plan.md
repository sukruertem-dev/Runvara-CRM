# P10 — Çağrı merkezi, santral ve Data Servisi (G7) · uygulama planı

> 2026-11-28 · Kaynak: prompt Faz G7, §10 (CC-01…21, DS-01…09), ADR-0015, ADR-0016. Kullanıcı kararı:
> - **Bölünme:** üç adım.
> - **İlk santral:** Twilio uyumlu webhook CCaaS adaptörü ve sahte santral simülatörü (P10a), ardından Asterisk ARI (P10c). Yerel sağlayıcılar (Netgsm, Verimor) G7 sonrasına kalır.
> - Bu karar `assumptions.md` A01/A02 (Q1/Q2) için verilmiş onaydır.
>
> **Adımlar:**
> - **P10a (bu dal):** telefoni çekirdeği.
>   - `packages/telephony`: adaptör arayüzü, normalize olay şeması, durum makinesi, webhook CCaaS adaptörü, simülatör.
>   - Tenant santral ayarları: sağlayıcı, DID, dahili, kuyruk, webhook sırrı, IP izin listesi, bağlantı testi.
>   - İmzalı olay alma hattı: DID ile tenant çözümü, idempotency, sıra bağımsızlığı.
>   - Çağrı kaydı ve aktiviteye yazılması.
>   - Yetki duyarlı ekran açma.
>   - Tıkla-ara: rıza, arama saati ve DNC kontrolü.
>   - Ekranlar: santral ayarları, gelen arama paneli, çağrı listesi, tıkla-ara düğmeleri.
> - **P10b:** wrap-up ve sonuç kodu (disposition), temsilci durumu, geri arama, ses kaydı yönetimi (şifreli, imzalı dinleme, erişim denetimi, PCI duraklatma), canlı izleme, mutabakat (CDR), bağlantı kopmasında elle kayıt ve kaos testi.
> - **P10c:** Data Servisi (lookup p95 < 150 ms, istemciler, alan whitelist'i, olay alma, dialer dışa aktarımı, yönlendirme, sözleşme testleri) ve Asterisk ARI adaptörü.

# P10a — telefoni çekirdeği

## 1. Paket `packages/telephony`
- **`TelephonyProvider` arayüzü** (ADR-0015 §2) ve yetenek bildirimi. Desteklenmeyen komut `CAPABILITY_UNSUPPORTED` döner.
- **Normalize olay şeması v1:** `flexa.telephony.v1`, Zod. Gövdede tenant alanı yoktur; gelse de yok sayılır.
- **Durum makinesi** (saf fonksiyon): bir çağrının tüm olaylarından durum ve zamanlar türetilir. Olayların sırası ve tekrarı sonucu değiştirmez; `ended` son durumdur. Süreler zaman damgalarından, saat kayması 5 sn'yi aşarsa sağlayıcının verdiği süreden hesaplanır.
- **Webhook CCaaS adaptörü** (Twilio uyumlu sözleşme):
  - Doğrulama: `X-Flexa-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, t + "." + body)>`, 5 dakika tolerans. Sağlayıcı ayarındaki IP izin listesi de uygulanır.
  - Olay alanları: `CallSid`, `EventId`, `CallStatus`, `Direction`, `From`, `To`, `Timestamp`, `AgentExtension`, `QueueRef`, `Duration`.
  - Komutlar: sağlayıcının REST adresine Basic auth ile gider (`/Calls` ile originate, `/Calls/{sid}` ile hangup, `/Health` ile bağlantı testi).
- **Simülatör:** senaryo DSL'i; imzalı webhook gönderir, komut uçlarını sunar. Tekrar, sırasız ve kayıp olay enjekte edebilir. Testlerde ve demoda kullanılır.

## 2. Veri
- `telephony_providers`: tür, ad, temel adres, şifreli kimlik bilgisi ve webhook sırrı, IP izin listesi, durum, son olay zamanı.
- `telephony_numbers`: DID (E.164), sistem genelinde tekil. Tenant çözümü yalnızca buradan ve `SECURITY DEFINER` fonksiyonla yapılır (B1).
- `agent_extensions` (dahili ↔ kullanıcı) ve `telephony_queues` (kuyruk ↔ ekip).
- `calls`: yön, numaralar, durum, zamanlar, temsilci, kuyruk, eşleşen kayıt, segment, kaynak (`webhook`, `click_to_call`).
- `call_events`: `UNIQUE (tenant_id, provider_id, provider_event_id)`.
- `telephony_unrouted_events`: çözülemeyen olaylar; operatör görür.
- `dnc_numbers`: aranmayacak numaralar ve gerekçe.
- Ayar `call_center.calling_hours`: haftanın günleri ve saat aralığı, tenant saat diliminde.

## 3. Olay alma hattı
- **Uç nokta:** `POST /v1/telephony/webhooks/{providerId}`; kimlik doğrulama yok, imza zorunlu. Sağlayıcı ve sırrı `SECURITY DEFINER` çözümleyiciyle okunur.
- **Tenant:** gelen çağrıda DID'in tenant'ı, sağlayıcının tenant'ı ile aynı olmalıdır. Değilse ya da DID bilinmiyorsa olay `telephony_unrouted_events`'e düşer ve işlenmez. Gövdedeki tenant kimliği etkisizdir.
- **İşleme:**
  1. Olay `call_events`'e idempotent yazılır.
  2. Çağrı satırı kilitlenir (`FOR UPDATE`).
  3. Durum, çağrının tüm olaylarından yeniden türetilir; böylece tekrar ya da sırasız gelen olay sonucu bozmaz.
- **Geri baskı:** sağlayıcı başına hız sınırı (429). İşlenemeyen olay `failed` olarak kalır; saatlik iş yeniden dener ve bu yeniden oynatma işlevi görür.

## 4. Ekran açma (CC-04, CC-05)
- Gelen çağrı çaldığında temsilciye yalnızca çağrı kimliğini taşıyan bir `call.ringing` olayı gider (SSE).
- İstemci `GET /v1/calls/{id}/screen-pop` ile temsilcinin kendi yetkisiyle sorar:
  - E.164 eşleşmesi temsilcinin okuyabildiği kişi, firma ve aday kayıtlarıyla sınırlıdır.
  - Hiçbiri okunamıyorsa cevap yalnızca `unknown` olur; kaç kayıt olduğu ya da segmenti sızmaz.
  - Çoklu eşleşmede seçim yapılır; bilinmeyen numarada hızlı kişi oluşturma sunulur.
- Senaryolar: SCN-03 (yetkisiz → bilinmeyen), SCN-04 (iki segment → 360 kartı ve rozetler).

## 5. Tıkla-ara (CC-06, SCN-19)
- `POST /v1/calls` kişi ve numarayla. Gereken izin `call_center.call.place`; Temsilci için ayrıca `sales_rep_telephony_enabled` politikası.
- Kontroller sırasıyla:
  1. DNC (`DNC_LISTED`);
  2. B2C kişide telefon rızası (`CONSENT_REQUIRED`, P9d `reachability`);
  3. arama saati (`OUTSIDE_CALLING_HOURS`).
- Engelin nedeni ekranda gösterilir. Kontrollerden geçen arama sağlayıcıya originate komutu olarak gider.

## 6. Aktivite
- Biten çağrı, eşleşen kaydın zaman çizelgesine `call_log` olarak yazılır: yön, süre, bekleme, çağrı kimliği.
- Olaylar: `call.ringing`, `call.answered`, `call.ended`.

## 7. Kabul (P10a)
| Kriter | Kanıt |
|---|---|
| Simülatörle gelen arama → ekran açma → görüşme → aktivite (AC-G7-1'in P10a kısmı) | `calls.spec.ts` |
| Tekrar ya da sırasız olayda tek ve doğru çağrı (AC-G7-2) | `call-state.test.ts`, `telephony.int.test.ts` |
| DID tenant'ı belirler; gövdedeki sahte tenant etkisiz (AC-G7-3) | `telephony.int.test.ts` |
| Yetkisiz segmentten arayanda kayıt bilgisi yok (AC-G7-4) | `telephony.int.test.ts` |
| Rızasız ya da DNC müşteriye giden arama engellenir (AC-G7-5) | `telephony.int.test.ts`, `calls.spec.ts` |
