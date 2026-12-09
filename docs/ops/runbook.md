# Runbook: olay müdahalesi ve işletim

> P13c (Faz 8 ve G10 runbook). Nöbetçi ve işletim ekibi içindir. Kurulum ve güncelleme: `docs/ops/deploy.md`. Metrikler ve alarmlar: `docs/ops/observability.md`. Kısaltma: `fx` = `docker compose -f docker-compose.prod.yml --env-file .env.production` (deploy.md §7).

> **Güvenlik.** Parolaları, token'ları, `FLEXA_MASTER_KEY`'i ve `.env.production` içeriğini sohbete, bilete, kayda ya da depoya yazmayın. Komutları sunucuda kendiniz çalıştırırsınız.

## Her olayda
1. **Kayıt:** olay kanalında zamanı, belirtiyi ve alarmın adını yazın. Kişisel veri ya da sır yazmayın.
2. **Durum:** `fx ps`, `fx exec api wget -qO- http://127.0.0.1:4000/readyz`, son 15 dakikanın günlükleri `fx logs --since 15m api worker automation`.
3. **Etki:** bir kiracı mı, hepsi mi? Bir kanal mı (telefoni, e-posta, webhook), yoksa bütün uygulama mı?
4. **Önce durdur, sonra düzelt:** veri kaybı ya da sızıntı şüphesinde ilgili akışı durdurun (aşağıdaki bölümler), sonra kök nedeni arayın.
5. **Kapanış:** olaydan sonra kısa bir not yazın: zaman çizelgesi, neden, alınan önlem, kalıcı düzeltme bileti.

## Dağıtım ve geri alma
- **Güncelleme:** `docs/ops/deploy.md` §9.
  - Önce yedek alın.
  - İmajları derledikten sonra `fx run --rm migrate node node_modules/@flexa/db/dist/cli.js migrate-status` ile bekleyen göçlere bakın. `modified` boş olmalı.
  - Göçü `fx up -d`'den **önce** ayrı çalıştırın: `fx run --rm migrate`. Eski sürüm bu sırada çalışmaya devam eder, çünkü göçler yalnız genişletir.
- **Göç başarısız olursa:** komut hata ile çıkar. `fx up -d` çalıştırmayın: eski konteynerler hizmet vermeyi sürdürür. (`up` önce eski konteynerleri durdurur; göç o sırada başarısız olursa API kapalı kalır.)
  - İşlemli göç hiçbir şey bırakmaz.
  - `-- no-transaction` göçü yarım kalmışsa çıktıda geçersiz indeksin adı yazar. İndeksi `DROP INDEX CONCURRENTLY <ad>;` ile silip göçü yeniden çalıştırın (ADR-0029).
- **Geri alma:** önceki commit'e dönün, imajları yeniden derleyin, `fx up -d`.
  - Göçler geri alınmaz. Bir sürüm yalnız genişleten değişiklik getirdiği için önceki sürüm yeni şemayla çalışır (ADR-0029 §5).
  - Sürüm notu "daraltan göç" diyorsa geri alma güncelleme öncesi yedeğe dönüştür: deploy.md §10.

## API yanıt vermiyor
- **Belirti:** `FlexaApiDown`; web 502 veriyor.
- **İlk adımlar:**
  1. `fx ps api`. Kapalıysa `fx logs --tail 200 api`: açılışta ayar hatası Zod listesiyle görünür (değerler yazılmaz).
  2. Bellek: `docker stats --no-stream`. Bellek bitmişse önce worker ve automation'ı yeniden başlatın.
  3. `fx up -d api`. Sağlık denetimi `/readyz` 200 olunca Caddy trafiği verir.

## Redis ya da veritabanı kesintisi
- **Belirti:** `FlexaDependencyDown`; `/readyz` 503.
- **Redis yokken ne olur** (ADR-0029):
  - okumalar ve çoğu yazma sürer;
  - giriş, idempotency anahtarlı yazma ve kuyruğa iş koyan istekler 503 ve `Retry-After: 5` alır;
  - e-posta, push, webhook ve otomasyon kuyrukları bekler. Olaylar outbox'ta kalır, kaybolmaz.
- **DB yokken ne olur:** her istek birkaç saniyede 503 alır; hiçbir istek asılı kalmaz.
- **Adımlar:**
  1. `fx ps redis postgres`, `fx logs --tail 100 redis` / `postgres`.
  2. Disk: `df -h`. Disk dolu ise Postgres yazamaz: eski yedekleri sunucu dışına taşıyın, `docker system prune` yalnız kullanılmayan imajlar için.
  3. `fx up -d redis` / `fx up -d postgres`. Uygulama yeniden başlatılmadan düzelir; havuz kendini yeniler, worker'lar yeniden bağlanır.
  4. **Sonrası:**
     - `flexa_outbox_oldest_seconds` dakikalar içinde düşmeli;
     - `flexa_queue_jobs{state="wait"}` erimeli.
     - Kesinti sırasında kullanım sayaçları eksik kalmış olabilir; bilinen sınırdır.
- **Veri bozulması şüphesi:** Postgres açılmıyor ya da veri tutarsızsa deploy.md §10 ile son yedeğe dönün. Önce yedeğin geçerliliğini `infra/backup/restore-check.sh` ile denetleyin.

## Hata oranı yükseldi
- **Belirti:** `FlexaHighErrorRate`.
- **Adımlar:**
  1. `fx logs --since 15m api | grep '"level":50'`: problem kodu ve `requestId`.
  2. `UPSTREAM_UNAVAILABLE` ağırlıktaysa bir bağımlılık sorunu vardır (yukarıdaki bölüm).
  3. Son dağıtımdan sonra başladıysa geri alın (Dağıtım ve geri alma).

## Yanıtlar yavaşladı
- **Belirti:** `FlexaSlowAnswers`.
- **Adımlar:**
  1. Postgres'te uzun süren sorgular: `fx exec postgres psql -U postgres -d flexa -c "SELECT pid, now()-query_start AS süre, left(query,120) FROM pg_stat_activity WHERE state <> 'idle' ORDER BY 2 DESC LIMIT 10"`.
  2. Kilit bekleyenler: `SELECT pid, wait_event_type, wait_event FROM pg_stat_activity WHERE wait_event_type = 'Lock'`.
  3. Rapor yükü: raporlar kendi havuzundadır (ADR-0028). Okuma kopyası yoksa `REPORT_TENANT_CONCURRENCY` düşürülebilir.
  4. Ölçümle karşılaştırın: `docs/perf/README.md` (liste p95 hedefi 200 ms).

## Olaylar gecikiyor
- **Belirti:** `FlexaOutboxLag`; otomasyonlar, bildirimler ve webhook'lar geç kalıyor.
- **Adımlar:**
  1. `fx logs --since 15m worker | grep relay`: relay hatası varsa olaylar outbox'ta bekler, kaybolmaz.
  2. `fx ps worker automation`. Kapalıysa `fx up -d worker automation`.
  3. Ayrıntı: `docs/ops/automation-dlq.md` (akış, gözlem, DLQ).

## Kuyruk birikti
- **Belirti:** `FlexaQueueBacklog` ya da `FlexaQueueFailures`.
- **Kuyruklar ve tüketicileri:**
  - `mail`: worker servisi;
  - ötekilerin hepsi (`events*`, `automation-schedule`, `sla-check`, `webhook-deliveries`, `push`, `tenant-exports`, `ai`): automation servisi.
- **Adımlar:**
  1. İlgili servisin günlüğünde iş hatasını arayın.
  2. Tek kiracının yükü mü? Olay kuyruklarında kiracı başına adalet sınırı vardır (ADR-0014); bir kiracı diğerlerini bekletmez ama kendi işleri gecikir.
  3. Kalıcı otomasyon hataları DLQ'ya düşer: `docs/ops/automation-dlq.md`.

## SLA denetimi durdu
- **Belirti:** `FlexaSlaWorkerStalled`; SLA ihlalleri ve eskalasyonlar üretilmiyor.
- **Adımlar:**
  1. `fx ps automation`; `fx logs --since 30m automation | grep -i sla`.
  2. `fx restart automation`. Denetim dakikada bir çalışır ve kaçırdığı ihlalleri bir sonraki çalışmada bulur.
  3. Redis kesintisi de denetimi durdurur; Redis gelince kendiliğinden devam eder.

## Webhook teslimatları düşüyor
- **Belirti:** `FlexaWebhookDeliveriesDead`.
- **Adımlar:**
  1. Genellikle müşterinin alıcı adresi kapalıdır ya da reddediyordur. 24 saat kesintisiz başarısızlıktan sonra abonelik kendiliğinden kapanır ve Admin'e bildirilir.
  2. Kiracı Admin'i abonelik ekranında teslimat geçmişini görür ve yeniden etkinleştirir. Platform tarafında işlem gerekmez.
  3. Bütün kiracılarda aynı anda düşüyorsa sorun giden ağdadır (DNS, güvenlik duvarı): `fx exec api wget -qO- https://example.com`.

## Telefoni kesintisi
- **Belirti:**
  - `FlexaCallEventsStuck` ya da `FlexaUnroutedCalls`;
  - temsilcilerde "santral bağlantısı koptu" uyarısı (`telephony.connection_lost`).
- **Kesinti sırasında:**
  - Arayüz elle kayıt moduna geçer: temsilciler çağrıları elle kaydeder (`POST /v1/calls/manual`).
  - Santral olayları imzalı uca gelmeye devam ederse kaybolmaz. Gelmezse santral döndüğünde CDR mutabakatı eksikleri tamamlar.
- **Adımlar:**
  1. Telefoni durumu: `GET /v1/telephony/status` (kiracı Admin'i), ya da santral sağlayıcısının durum sayfası.
  2. Uygulanmamış olaylar (`flexa_call_events_unprocessed`): 5 dakikada bir yeniden denenir. Hata automation ve api günlüğünde `call event` ile görünür.
  3. **Eşleşmeyen olaylar:**
     - `SELECT reason, count(*) FROM telephony_unrouted_events WHERE received_at > now() - interval '1 hour' GROUP BY 1`;
     - `unknown_did`: kiracının DID ayarı eksiktir;
     - `unknown_provider`: yanlış webhook adresidir;
     - `provider_disabled`: santral sağlayıcısı kapatılmıştır;
     - `did_of_other_tenant`: yapılandırma hatasıdır ya da sondalamadır. Yanlış kiracıya hiçbir şey yazılmaz.
  4. **Santral dönünce:** mutabakat kendiliğinden başlar. Elle başlatmak için `POST /v1/telephony/providers/{id}/reconcile`. Sonuç `GET /v1/telephony/reconciliations`.
  5. **Komşu etkisi:** bir kiracının olay patlaması kendi `TELEPHONY_TENANT_CONCURRENCY` sınırında sıralanır (P13b).

## Tenant olayı (sızıntı şüphesi)
- **Belirti:** bir kiracı başka bir kiracının verisini gördüğünü bildiriyor, ya da güvenlik taraması bir bulgu verdi.
- **Adımlar:**
  1. **Ciddiye alın, doğrulayın:** ekran görüntüsü, zaman, kullanıcı, `x-request-id`. Kişisel veriyi olay kanalına kopyalamayın.
  2. **Durdurun:** etkilenen akış belli ise (ör. bir dışa aktarma, bir rapor) ilgili modülü o kiracılar için kapatın: Admin ekranı ya da operatör konsolu.
     - Kaynak belli değilse ve sızıntı sürüyorsa kiracıyı askıya alın: `POST /v1/operator/tenants/{id}/status` (`to: suspended`, gerekçe ile). Her operatör eylemi `operator_actions`'a ve kiracının denetim kaydına yazılır.
  3. **Kapsam:** kiracının denetim kaydı (`GET /v1/audit`), destek erişimleri (`GET /v1/support-access`), API anahtarı kullanımı.
     - Uygulama rolü RLS'i atlayamaz; tenant bağlamı istek gövdesinden alınmaz.
     - Kaynak çoğunlukla bir tanımlı SECURITY DEFINER fonksiyonu, bir önbellek anahtarı ya da bir kuyruk işidir.
  4. **Destek erişimini kesin:** kiracı Admin'i "Erişimi sonlandır" der; operatör `POST /v1/operator/support/exit`. Ayrıntı: `docs/ops/tenant-restore.md`.
  5. **Bildirim:** KVKK ve GDPR süreleri (72 saat) için hukuk danışmanını hemen bilgilendirin: `docs/security/compliance-checklist.md`.
  6. **Kanıt:** düzeltmeyle birlikte sızıntıyı yeniden üreten bir test eklenir (`leaks.int.test.ts`, IDOR taraması).

## Yetki olayı
- **Belirti:**
  - bir kullanıcı yetkisi olmayan bir şeyi yapabiliyor ya da görebiliyor;
  - bir hesabın ele geçirildiğinden şüpheleniliyor.
- **Adımlar:**
  1. **Rol geri alma:**
     - Yanlış rol atamasında kiracı Admin'i rolü geri alır: `PUT /v1/users/{id}/roles`.
     - Değişiklik bir sonraki istekte geçerlidir (B4: izinler istek başına sürümlü yüklenir).
     - Rol hiyerarşisi yanlışsa rolün üstü düzeltilir: `PUT /v1/roles/{id}/parent`. Hatalı bir yapılandırma ayarı önceki sürümüne döndürülür: `POST /v1/config/{key}/revert`.
  2. **Hesabı kesin:** ele geçirilme şüphesinde kullanıcının oturumları kapatılır ve parolası sıfırlanır.
     ```sql
     UPDATE auth_sessions SET revoked_at = now(), revoke_reason = 'incident' WHERE user_id = '…' AND revoked_at IS NULL;
     ```
     - Parolayı kullanıcı sıfırlar: `POST /v1/auth/password/forgot` e-postayla sıfırlama bağlantısı gönderir. Parola sıfırlanınca öteki oturumlar da kapanır.
     - İki adımlı doğrulama açık değilse kullanıcıdan açması istenir. Kiracı güvenlik politikası bunu zorunlu kılabilir (P13a).
     - API anahtarı sızdıysa Admin anahtarı iptal eder: `POST /v1/api-keys/{id}/revoke`.
  3. **Kapsam:** denetim kaydında kullanıcının işlemleri (`GET /v1/audit?actorId=…`).
  4. **Kalıcı düzeltme:** hata yetki motorundaysa (`packages/authz`) matris testi (`check-permission-matrix.mjs`) ve yetki penetrasyon testleri genişletilir.

## Anahtar döndürme
- **Ana anahtar (KEK) ve kiracı anahtarı (DEK):** `docs/security/key-rotation.md`.
- **Sızıntı şüphesinde sıra:**
  1. Önce KEK döndürülür.
  2. Ardından etkilenen kiracıların DEK'i döndürülür (`rotate-tenant-key`).
  3. Webhook ve santral sırları kiracı Admin'i tarafından yenilenir.

## Yedek tatbikatı
- **Ne zaman:** ayda bir, ve büyük bir şema değişikliğinden sonra.
- **Komut:** `infra/backup/restore-check.sh`.
  - Son dökümü geçici bir veritabanına döndürür, denetler ve siler. Canlı veritabanına dokunmaz.
- **Denetimler:**
  - göç listesi;
  - bütün kiracı tablolarında zorunlu RLS;
  - uygulama rolünün kiracı bağlamı olmadan satır görmemesi;
  - her kiracı anahtarının `FLEXA_MASTER_KEY` ile açılması.
- **Başarısız olursa:** "FAIL" satırı ne olduğunu söyler.
  - Anahtar açılmıyorsa yedek bu ana anahtarla kullanılamaz: eski ana anahtarı sır kasasından bulun (key-rotation.md §6).
  - RLS eksikse yedek alma ya da göç sürecini inceleyin.
- **Kayıt:** süreyi (çıktıdaki saniye) ve sonucu tatbikat günlüğüne yazın. Geri dönüş süresi hedefi (RTO) için bu süre esas alınır.
