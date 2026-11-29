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


# P10b — çağrı merkezi işlemleri

## 8. Görüşme sonucu (CC-08, CC-09)
- Sonuç kodları tenant ayarıdır: `call_center.dispositions`. Her kodun bir etiketi vardır. Kod not isteyebilir ve ardından takip görevi ya da geri arama planlatabilir.
- `POST /v1/calls/{id}/wrap-up`: kod, not ve gerekiyorsa geri arama zamanı. Kaydı çağrının temsilcisi yapar; tüm çağrıları kapsamında tutan biri de yapabilir.
- Bir çağrının sonucu bir kez kaydedilir (`ALREADY_WRAPPED`).
- Not, yorumlarla aynı biçimde sunucuda işlenir. Bahsetme (mention) yalnızca çağrı bir müşteri kaydına bağlıysa yapılabilir; bahsedilen kişi o kaydı okuyabiliyorsa bildirim alır.
- Görev oluşturan kod yalnızca görev oluşturabilen kişiye sunulur (B128).
- Zaman çizelgesindeki çağrı satırı kodu, etiketi ve notu çağrının kendisinden okur.

## 9. Temsilci durumu (CC-10)
- Durumlar: `offline`, `ready`, `on_call`, `wrap_up`, `break` (mola nedeniyle).
  - Çağrı cevaplanınca `on_call`, bitince `wrap_up` olur.
  - Sonuç kaydedilince ya da `wrapUpSeconds` dolunca `ready` olur. `wrapUpSeconds` 0 ise kayıt beklenir.
- Temsilci kendi durumunu hazır, mola (ayardaki nedenlerden biri) ya da çevrimdışı yapar. Görüşmedeyken değiştiremez (`AGENT_ON_CALL`).
- Santralle iki yönlü senkron:
  - Buradaki değişiklik santrale gönderilir. Santral almazsa durum burada yine değişir ve temsilciye söylenir.
  - Santralin bildirdiği durum da buraya yansır.
- Her değişiklik geçmişe yazılır; kaynağı temsilci, çağrı, santral ya da zamanlayıcıdır.

## 10. Geri arama (CC-11)
- Geri arama görüşme sonucundan ya da kayıttan planlanır.
- Zamanı gelince:
  - Sahibi müsaitse (hazır, görüşmede ya da görüşme sonrası) hatırlatma alır.
  - Molada ya da çevrimdışıysa geri arama kuyruğa düşer ve hazır temsilcilere duyurulur.
- Kuyruktan bir temsilci üstlenir; aynı anda üstlenmeye çalışan diğerine 409 döner.

## 11. Ses kaydı (CC-12)
- Santral kaydın bittiğini bildirir. Ses alınır, tenant anahtarıyla şifrelenir ve nesne deposuna şifreli metin olarak yazılır.
- Saklama süresi `call_center.recording_policy.retentionDays` ile belirlenir; süresi dolan kayıt silinir, satırı kanıt olarak kalır.
- Dinleme A30 kuralıyla açılır ve politikası kapalıyken kayıt yokmuş gibi davranılır (404, SCN-09):
  - `listenTeam`: Yönetici kendi ekibinin, Admin tüm kayıtları dinleyebilir.
  - `listenOwn`: temsilci kendi görüşmelerini dinleyebilir.
- Dinleme bağlantısı beş dakikalıktır, dinleyene bağlıdır ve tenant anahtarıyla imzalıdır. Her bağlantı `recording.accessed` olarak denetim kaydına yazılır.
- PCI: temsilci süren görüşmesinin kaydını duraklatır ve sürdürür; aralıklar kayıtla birlikte saklanır.

## 12. Canlı izleme (CC-13)
- Yalnızca `call_center.monitoring_policy.enabled` açıkken mümkündür (A31; varsayılan kapalı). Kapsam: Yönetici ekibini, Admin herkesi izleyebilir.
- Yönetici kendi dahilisiyle dinler, fısıldar ya da görüşmeye katılır.
- Temsilci anında haberdar edilir (`call.monitored`); oturum denetim kaydına yazılır.
- Canlı pano (`/wallboard`): kapsamdaki temsilcilerin durumu, süren görüşmesi ve izleyenler. Kuyruk metrikleri P11'de gelir.

## 13. Mutabakat (CC-21)
- Santralin çağrı kayıtları (CDR) son başarılı mutabakattan 10 dakika geriye giden bir pencereyle alınır.
  - Bizde olmayan çağrı oluşturulur (`source = reconciliation`).
  - Bizde bitişi eksik olan çağrı tamamlanır.
  - Elle kaydedilmiş çağrı santral kaydıyla birleştirilir (§14).
  - Süresi 5 saniyeden fazla farklı olan çağrı raporlanır (B131).
- Yalnızca eksik olaylar eklenir; alınmış olaylar doğru kabul edilir.
- Her çalışma `telephony_reconciliations` tablosuna yazılır ve tekrar çalıştırmak bir şey eklemez.

## 14. Bağlantı kopması
- Sağlayıcının sağlık denetimi her dakika yapılır.
  - Bağlantı kopunca temsilcilere haber verilir; tüm sağlayıcılar koptuysa elle kayıt modu açılır.
  - Bağlantı gelince mutabakat hemen çalışır; bağlantı sürdükçe 15 dakikada bir çalışır.
- Elle kayıt (`POST /v1/calls/manual`) yalnızca bu modda yapılabilir (`MANUAL_MODE_OFF`).
- Elle kaydedilen çağrı, aynı temsilci ya da aynı müşteri numarasıyla ve ±2 dakika içinde başlayan santral kaydıyla birleştirilir. Sonucu ve notu korunur; zaman çizelgesine bir kez yazılır.

## 15. Politikalar
- A30 ve A31 politikaları (`recording_listen_enabled`, `recording_listen_own_enabled`, `live_monitoring_enabled`) artık sabit varsayılan değildir; tenant ayarından okunur ve `can()` bu değerlere göre karar verir (B129).

## 16. Kabul (P10b)
| Kriter | Kanıt |
|---|---|
| Gelen arama → ekran açma → görüşme → sonuç kodu → aktivite (AC-G7-1) | `call-center.spec.ts`, `call-center.int.test.ts` |
| Bağlantı kesilip geri gelince mutabakat eksik çağrıları tamamlar (kaos, AC-G7-7) | `call-center.int.test.ts` (kaos) |
| Çağrı kaydı erişimi yetkiye bağlı ve denetimli (AC-G7-8, SCN-09) | `call-center.int.test.ts` |
| Canlı izleme: politika, temsilciye bildirim, denetim (SCN-10) | `call-center.int.test.ts` |


# P10c — Data Servisi ve Asterisk ARI

## 17. Servis istemcisi (DS-03, DS-08)
- `data_service_clients`: ad, anahtar (`fxds_<önek>_<sır>`, yalnızca SHA-256 özeti saklanır, bir kez gösterilir), kapsamlar (`lookup`, `routing`, `ingest`, `dialer_export`), segmentler, alanlar, IP izin listesi, isteğe bağlı mTLS sertifika parmak izi, dakikalık hız sınırı ve olay alma için bağlı santral.
- İstemci kimliği `app.resolve_ds_client(hash)` ile, tenant bağlamından önce çözülür (B1 gibi). Çözüm 30 sn bellek içinde tutulur; iptal edilen anahtar en geç 30 sn içinde düşer.
- mTLS: parmak izi sabitlenmiş istemci, sertifikasını TLS soketinde ya da güvenilen vekil başlığında (`DATASERVICE_CLIENT_CERT_HEADER`) göstermelidir; göstermezse 401 (B133).
- Tenant askıda ya da `data_service` modülü kapalıysa istek işlenmez (404 `MODULE_DISABLED`).
- Hız sınırı istemci başınadır (429 + `Retry-After`). Her istek `data_service_access_log`'a yazılır: uç nokta, numara özeti, sonuç, gecikme, dönen ve reddedilen alanlar. Yazma yanıt yolunu beklemez. Kayıtlar 90 gün tutulur (B136).
- Yönetim (`/v1/dataservice-clients`, A36, yalnızca Admin): liste, oluşturma, düzenleme, anahtar yenileme, iptal, erişim kaydı ve kullanım (istek sayısı, isabet, p95 gecikme).

## 18. Lookup ve yönlendirme (DS-01, DS-02, DS-04, DS-07)
- `GET /dataservice/v1/lookup?phone=&fields=`: numara tenant ülkesine göre E.164'e çevrilir. İstemcinin segmentleriyle RLS altında kişi, firma ve aday eşleşir; ilk eşleşme döner, birden çoksa `ambiguous: true`.
- Alan politikası (DS-04, B134): tenant ayarı `data_service.field_policy.allowed` en geniş kümedir; istemcinin alanları bunun alt kümesidir; etkin küme ikisinin kesişimidir.
  - Varsayılan: `displayName`, `segment`, `priority`, `ownerExtension`, `openCaseCount`.
  - Ek alanlar: `recordType`, `recordId`, `ownerName`, `accountName`, `openCaseSummary`, `preferredQueue`, `lastCallAt`.
  - İzin dışı istenen alan dönmez; istek `field_denied` olarak kaydedilir ve `dataservice.lookup.field_denied` olayı yazılır (SCN-20).
- Öncelik ve açık talep (B135): açık talep, kayda bağlı kapanmamış görevdir. Öncelik `high` olur: acil ya da yüksek öncelikli açık görev varsa veya B2C RFM `champions`/`loyal` ise. `hibernating` ise `low`, değilse `normal`.
- Önbellek: Redis, 60 sn; bilinmeyen numara 15 sn. Anahtar tenant kuşağını içerir. Kişi, firma, aday, iletişim noktası, görev, müşteri ve birleştirme olayları kuşağı artırır; ilgili kayıtlar hemen tazelenir.
- Gecikme: sunucu 120 ms'de cevap veremezse 504 + `Retry-After: 0`; santral varsayılan akışına düşer. Hedef p95 < 150 ms; ölçüm `docs/perf/p10-dataservice-lookup.md`.
- `GET /dataservice/v1/routing?phone=`: `ownerExtension`, `segment`, `priority`, `preferredQueue` (sahibin ekibine bağlı kuyruk). Alan politikası burada da geçerlidir.

## 19. Olay alma (DS-05)
- `POST /dataservice/v1/events`: istemcinin bağlı santrali için normalize şema `flexa.telephony.v1` olayları. Gövde santralin webhook sırrıyla imzalıdır (`X-Flexa-Signature`). Gelen çağrının DID kuralı webhook ile aynıdır; çözülemeyen olay `telephony_unrouted_events`'e düşer.
- `POST /dataservice/v1/cdr-imports`: NDJSON ya da CSV CDR, en çok 5 MB. İş kuyruğa alınır, 202 ile iş kimliği döner. Durum `GET /dataservice/v1/imports/{id}` ile sorulur.
  - Kayıtlar mutabakatla aynı şekilde işlenir: eksik çağrı oluşturulur, bitişi eksik olan tamamlanır, elle kayıt birleştirilir.
  - Her içe aktarma `telephony_reconciliations`'a `trigger = import` olarak yazılır. Aynı dosyayı tekrar göndermek bir şey eklemez.
  - Çalışan iş kirasını 200 kayıtta bir yeniler. Süreci ölen iş 10 dakika sonra dakikalık işte yeniden alınır; üç denemeden sonra `failed` olur.

## 20. Arama listesi dışa aktarımı (DS-06)
- `dialer_lists` (B137): ad, segment, etiketler, RFM segmentleri, isteğe bağlı ekip. Yönetim `/v1/dialer/lists`'tedir (`dialer.list.manage`, A34 satırı). Admin her listeyi, Yönetici kendi ekibinin listesini yönetir. Kampanya ve hız ayarı P11'de gelir.
- `GET /dataservice/v1/dialer-lists/{id}/export?format=csv|json`:
  - Telefonu olan kişileri verir; DNC'dekiler çıkarılır.
  - B2C'de telefon rızası olmayanlar çıkarılır.
  - Ekipli listede yalnızca ekip üyelerinin müşterileri yer alır.
  - Çıktı arama saatlerini (gün, başlangıç, bitiş, saat dilimi) taşır. Alan politikası satırlara da uygulanır.
  - Her dışa aktarma denetim kaydına (`dataservice.dialer_exported`) ve erişim kaydına yazılır.

## 21. Sürüm ve sözleşme (DS-09)
- `/dataservice/v1` ayrı OpenAPI belgesidir (`GET /dataservice/v1/openapi.json`). Belgenin kopyası `docs/api/dataservice-v1.openapi.json` olarak tutulur.
- `scripts/check-dataservice-contract.mjs` üretilen belgeyi bu kopyayla karşılaştırır. Yol, alan ya da enum değeri kaldırılır veya zorunlu alan eklenirse başarısız olur; yalnızca ek değişikliğe izin verir. CI'da çalışır.
- Sözleşme testleri her uç noktanın yanıtını sözleşme şemasıyla doğrular (`dataservice.int.test.ts`).

## 22. Asterisk ARI (CC-02, B138, ADR-0027)
- `AsteriskAriProvider` (`packages/telephony`), REST komutları:
  - Sağlık: `GET /ari/asterisk/info`.
  - Arama başlatma: `POST /ari/channels`. Önce temsilcinin dahilisi çalar, ardından giden bağlamla müşteri aranır. `channelId` bizim çağrı kimliğimizdir.
  - Kapatma: `DELETE /ari/channels/{id}`.
  - PCI duraklatma: `recordings/live/{ad}/pause`.
  - Canlı izleme: snoop kanalı ve köprü; dinleme, fısıldama ya da katılma. Temsilci kanalı `CHANNEL(linkedid)` değişkeniyle bulunur.
  - Kayıt sesi: `recordings/stored/{ad}/file`.
- Temsilci durum senkronu ve CDR çekme ARI'de yoktur (`CAPABILITY_UNSUPPORTED`). Asterisk CDR'ı Data Servisi `cdr-imports` ile gönderilir. Mutabakat bu sağlayıcıda CDR çekmeyi atlar.
- Olay dönüştürücü (saf, durumlu): `subscribeAll` ARI olaylarını normalize şemaya çevirir.
  - Çağrı kimliği ilk kanalın kimliğidir. ARI kanal modelinde `linkedid` olmadığından diğer bacaklar çağrıya kendilerini bağlayan `Dial` olaylarıyla katılır.
  - `Ring` durumunda açılan hat kanalı gelen çağrıdır ve `ringing` olayını üretir. `Dial` ile açılan bacaklar `Down` durumunda başlar.
  - `Dial` olayında `ANSWER` durumu `answered` olur; dahili, temsilci kanalının adından okunur.
  - `ChannelHold` ve `ChannelUnhold` sırasıyla `held` ve `resumed` olur.
  - Hat kanalının ya da ilk kanalın kapanması `ended` olur; neden kodu eşlenir.
  - `RecordingFinished` olayı `recording.ready` olur.
  - Olay kimliği deterministik özettir; tekrar gelen olay etkisizdir.
- Kayıt: dialplan'ın kurduğu köprü bir Stasis köprüsü değildir ve ARI onu kaydetmez (409). Politika `record` açıksa ağ geçidi, görüşme cevaplanınca temsilci bacağına iki yönü de duyan bir snoop kanalı açar. Uygulamaya giren bu kanal `flexa-<çağrı>` adıyla kaydedilir.
- Ağ geçidi (ADR-0027): API sürecinde `AriGatewayService` çalışır.
  - Her etkin ARI sağlayıcısı için Redis kirası (30 sn, 10 sn'de bir yenilenir) alınır. Kirayı alan süreç ARI WebSocket'ine bağlanır; böylece birden çok API kopyasında bağlantı tektir.
  - Kopan bağlantı yeniden kurulur (1 sn'den 30 sn'ye üstel bekleme). Kira kaybedilirse bağlantı kapatılır.
  - Olaylar webhook ile aynı hattan işlenir: DID ile tenant çözümü, idempotent kayıt, durumun yeniden türetilmesi.
- Sağlayıcı ayarı: `kind = asterisk_ari`; temel adres, ARI kullanıcısı ve parolası (şifreli), uygulama adı, hat kanalı öneki, giden bağlam, dahili teknolojisi (`options`).
- Simülatör: `AriSimulator` ARI REST'ini ve olay WebSocket'ini sunar; gelen arama, cevap, bekletme, kapanış, kayıt ve bağlantı kopması senaryolarını üretir.

## 23. Ekranlar
- Ayarlar → Data Servisi (`/settings/data-service`):
  - istemci listesi; oluşturma (anahtar bir kez gösterilir), düzenleme, anahtar yenileme, iptal;
  - tenant alan politikası;
  - kullanım ve erişim kaydı (sonuç ve istemci filtresi).
- Ayarlar → Telefoni: sağlayıcı türü seçimi; Asterisk alanları; ağ geçidi bağlantı durumu.
- Arama listeleri (`/dialer`): liste oluşturma, düzenleme, silme; aranabilir kişi sayısı ve örnek.

## 24. Kabul (P10c)
| Kriter | Kanıt |
|---|---|
| Lookup p95 < 150 ms (DS-02) | `dataservice-lookup.perf.test.ts`, `docs/perf/p10-dataservice-lookup.md` |
| Whitelist dışı alan dönmez, kaydedilir (SCN-20, DS-04) | `dataservice.int.test.ts` |
| İstemci yalnızca kendi tenant'ı ve segmentlerini görür; iptal, IP, sertifika, kapsam, hız sınırı, modül kapısı (DS-03, DS-08) | `dataservice.int.test.ts` |
| İmzalı olay ve CDR içe aktarma idempotent (DS-05) | `dataservice.int.test.ts` |
| Arama listesi dışa aktarımı rıza ve DNC'ye uyar (DS-06, AC-G7-5) | `dataservice.int.test.ts` |
| Sözleşme yalnızca ek değişiklik alır (DS-09) | `check-dataservice-contract.mjs`, sözleşme testleri |
| Asterisk: gelen arama → ekran açma → görüşme → kayıt → aktivite; giden arama; bağlantı kopup gelince yeniden bağlanma; tek bağlantı (CC-02) | `telephony.test.ts`, `asterisk.int.test.ts` |
| Yönetim ekranları | `data-service.spec.ts` |
