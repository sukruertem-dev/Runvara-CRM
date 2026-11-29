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
