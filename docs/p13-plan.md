# P13 — Sertleştirme ve teslim (F8 + G10) · uygulama planı

> 2026-12-01. Kaynak: prompt Faz 8 ve Faz G10. Kullanıcı kararıyla dört adım:
> - **P13a:** güvenlik ve penetrasyon.
> - **P13b:** performans ve yük.
> - **P13c:** dayanıklılık ve operasyon.
> - **P13d:** belgeler ve sürüm.

# P13a — Güvenlik ve penetrasyon

Gereksinimler:
- G10: tenant penetrasyonu, yetki penetrasyonu, sızıntı yüzeyi, matris tabanlı test, şifreleme ve sır yönetimi;
- Faz 8 güvenlik denetimi: OWASP Top 10, bağımlılık ve sır taraması, IDOR, SSRF, XSS, CSRF, hız sınırı ve kaba kuvvet.

## 1. Envanter (mevcut kanıt)
P13a, mevcut kanıtın üstüne kurulur; eksikleri kapatır ve hepsini tek raporda toplar (`docs/security/pentest-report.md`):
- **Sızıntı ve yetki:**
  - tenant sızıntı paketi (`leaks.int.test.ts`);
  - matris testleri (`authz.int.test.ts`, `check-permission-matrix.mjs`);
  - AI sızıntısı ve red-team.
- **Kimlik ve oturum:** SSRF ve egress; CSRF ve oturum (`auth.int.test.ts`); güvenlik politikası.
- **Kanallar:** telefoni imzası; Data Servisi.

## 2. Rota taramalı IDOR testi (tenant)
- **Kaynak:** `@flexa/contracts` uç nokta kataloğundaki yol parametreli her rota.
- **Yöntem:** B tenant'ının kullanıcısı, A tenant'ının gerçek kimlikleriyle her rotayı çağırır. Kimlik havuzu: görev, firma, kişi, aday, fırsat, talep, not, ekip, rapor, AI raporu, soru, iş, dosya.
- **Beklenen:**
  - hiçbir yanıt 2xx değildir;
  - hiçbir gövde A'nın işaret metnini taşımaz.
- **Kapsam:** katalog büyüdükçe kapsam da kendiliğinden büyür.
- **Sahte tenant kimliği:** başlıkta ya da gövdede verilen `tenantId` yok sayılır; telefoni olayında sahte DID ya da imza reddedilir.

## 3. Yetki penetrasyonu
- **Ayrıcalık yükseltme:**
  - Yönetici kendine ya da başkasına Admin rolü veremez;
  - Admin daveti gönderemez;
  - modül, rol, alan politikası ve yapılandırma yazamaz.
- **Yönetim rotaları:** temsilci ve analist her birinde 403 alır; tarama katalogdan yapılır.
- **Eski token ve oturum:**
  - iptal edilen oturumun yenileme token'ı reddedilir;
  - rolü düşürülen kişinin erişim token'ı yetki sürümüyle geçersizleşir;
  - askıya alınan üyenin token'ı reddedilir.
- **Segment sızıntısı:**
  - yalnız B2B kişi B2C kayıtları listede, aramada, sayımda ve raporda görmez;
  - `X-Segment` başlığı kişinin segmentlerini genişletemez.

## 4. Sızıntı yüzeyi ve web güvenliği
- **Hata gövdeleri:** yığın izi, SQL ve iç yol taşımaz (500 dahil).
- **Güvenlik başlıkları:** API ve web yanıtlarında CSP, `frame-ancestors`, `nosniff`, HSTS (üretim) ve referrer politikası bulunur.
- **XSS:** zengin metin ve not gövdesindeki `<script>` ile olay öznitelikleri arındırılır.
- **Kaba kuvvet:** girişte hız sınırı ve kilitlenme; bilinmeyen ve bilinen e-postada aynı yanıt.

## 5. Bağımlılık ve sır taraması
- **Bağımlılık:** `pnpm audit --prod --audit-level=high` CI'da. Yüksek ya da kritik açık birleştirmeyi engeller; düzeltmesi olmayan açık gerekçesiyle `docs/security/audit-exceptions.json`'a yazılır.
- **Sır:** `scripts/check-secrets.mjs` (`pnpm check`) izlenen dosyalarda özel anahtar, bulut ve GitHub token'ı, sabit parola kalıbı arar. Test sabitleri izinli listededir.

## 6. Şifreleme ve anahtar döndürme
- **Mevcut:**
  - kiracı başına DEK, platform KEK ile sarılı (ADR-0003 §7);
  - kullanıcı sırları (TOTP) KEK'ten türetilen amaç anahtarıyla şifreli;
  - telefoni, webhook ve SSO sırları kiracı DEK'iyle şifreli.
- **KEK döndürme (yeni):**
  - `FLEXA_MASTER_KEY_PREVIOUS` ile API eski ve yeni anahtarla okur;
  - `node dist/cli.js rotate-master-key` (sahip bağlantısı) bütün DEK'leri yeni KEK ile yeniden sarar ve TOTP sırlarını yeniden şifreler;
  - sonra eski anahtar kaldırılır.
  - Kesintisizdir; runbook `docs/security/key-rotation.md`.
- **Kiracı DEK döndürme:** sırlar kendi DEK sürümünü taşır. Webhook, SSO ve telefoni sırlarının yeni sürüme taşınması P13c'de ele alınır (varsayım).

## 7. Raporlar
- `docs/security/pentest-report.md`: senaryolar, sonuçlar, bulgular.
- `docs/security/owasp-checklist.md`: OWASP Top 10, kontrol ve kanıt.
- `docs/security/compliance-checklist.md`: KVKK ve GDPR, rıza, çağrı kaydı saklama ve anons, arama izni; hukuk danışmanı listesi.

## 8. Kabul (P13a)
| Kriter | Kanıt |
|---|---|
| Açık kritik ya da yüksek bulgu yok | `pentest-report.md`, `pnpm audit` |
| Tenant, segment ve kapsam sızıntı testleri sıfır sızıntıyla geçiyor | `pentest-tenant.int.test.ts`, `pentest-authz.int.test.ts`, `leaks.int.test.ts` |
| Bağımlılık ve sır taraması CI'da | `ci.yml`, `check-secrets.mjs` |
| KEK döndürme kesintisiz ve testli | `rotate-master-key` testi, `key-rotation.md` |

# P13b — Performans ve yük

Gereksinimler:
- G10 performans ve yük: 100 bin sipariş, 20 bin fırsat, 500 kullanıcı, eşzamanlı çağrı ve olay yükü, lookup gecikmesi, bildirim gecikmesi (p95 < 2 sn), yetki predicate'li sorgu planları;
- Faz 8 performans: 10 bin ve 100 bin kayıt, eşzamanlı kullanıcı, `EXPLAIN ANALYZE`, eksik indeks, liste API p95 < 200 ms;
- test kapsamı raporu.

## 9. Mevcut kanıt
`docs/perf/` altındaki ölçümler:
- görev listesi (10 bin);
- B2C siparişler (100 bin);
- Data Servisi araması (100 bin, p95 < 150 ms);
- 50 bin satırlık içe aktarma;
- raporlar (100 bin görev ve 30 bin fırsat);
- genel arama (2 × 100 bin);
- AI sabah yükü (`docs/ai/load.md`).

Bildirim teslim gecikmesi (p95 < 2 sn) CI'daki e2e işinde ölçülür (`notification-latency`).

## 10. Yeni ölçümler
- **CRM ölçeği** (`crm-scale.perf.test.ts`):
  - Veri: 500 kullanıcı (20 ekip × 25), 20 bin firma, 20 bin fırsat, 100 bin görev, sahiplikler kişilere dağıtılmış.
  - Kimler: Admin (hepsi), Yönetici (ekibi) ve temsilci (kendi kayıtları).
  - Uçlar: fırsat, firma ve görev listesi ile yönetici paneli.
  - Hedef: listelerde p95 < 200 ms, panelde p95 < 1 sn.
  - Yetki predicate'li sorguların uygulama rolüyle `EXPLAIN ANALYZE` planı → `docs/perf/p13-crm-scale.md`.
- **Telefoni olay yükü** (`telephony-load.perf.test.ts`):
  - Yük: A tenant'ı imzalı çağrı olaylarını eşzamanlı yağdırır; B tenant'ı aynı sırada kendi olaylarını gönderir.
  - Ölçülenler:
    - B'nin kabul gecikmesi, yalnızken ve A'nın yükündeyken (komşu etkisi);
    - kabul edilen her olayın çağrıya işlenmesi;
    - tekrarların tek kayıt olması.
  - Sonuç → `docs/perf/p13-telephony-load.md`.

## 11. Eksik indeks taraması
`packages/db` testi: her yabancı anahtarın sütunları bir indeksin başında yer almalıdır. Silme ve birleştirmede sıralı taramayı önler. İstisnalar gerekçeyle listelenir.

## 12. Kapsam raporu
- **Kapsam:** kritik paketlerde (`authz`, `query-lang`, `workflow`, `sla`, `security`, `ai-gateway`) satır ve dal kapsamı ölçülür.
- **Kapı:** eşik altına düşmek CI'ı kırar.
- **Rapor:** özet CI çıktısında yer alır.

## 13. Kararlılık
- `dataservice.int.test.ts`, tam koşunun yükü altında 120 ms'lik arama bütçesine takılıyordu.
- Bütçe ortam ayarı olur (`DATASERVICE_LOOKUP_TIMEOUT_MS`, varsayılan 120). Data Servisi test dosyası bütçeyi 600 ms'ye genişletir; zaman aşımı testleri aramayı bütçenin 300 ms ötesine yavaşlatır.
- Perf testleri her gece CI'da koşar (`perf.yml`, elle de tetiklenir); sonuçlar artifact olarak saklanır.

## 14. Bulgular ve düzeltmeler
Ayrıntılar ve sayılar: `docs/perf/README.md`.
- **Liste predicate'i:**
  - Sorun: kapsamlı kullanıcıların görev listesi 100 bin görevde p95 450–670 ms idi.
  - Düzeltme: listeler görünür kimlikleri terim terim indeksle seçer (`listPredicate`, `taskListPredicate`). Tek kayıt denetimleri ve raporlar bugünkü OR biçimini kullanır. Cevap aynıdır (B185).
- **Kiracı başına çağrı olayı eşzamanlılığı:**
  - Sorun: bir kiracının olay patlaması komşunun kabul gecikmesini 417 ms'ye çıkarıyordu.
  - Düzeltme: işlemde kiracı başına sınır; sağlayıcı satırı seyrek yazılır (B186).
- **Yabancı anahtar indeksleri:** 37 indeks eklendi. Gerekmeyen anahtarlar kuralla belirlenir: kişi, yapılandırma, yalnız tenant (B187).
- **Kapsam kapısı:** kapsam karar paketlerinde ölçülür (B188).

## 15. Kabul (P13b)
| Kriter | Kanıt |
|---|---|
| Performans ve gecikme hedefleri ölçümle belgelendi | `docs/perf/*.md`, `docs/perf/README.md`, gece `perf` iş akışı |
| 500 kullanıcı ve 20 bin fırsatta listeler p95 < 200 ms | `crm-scale.perf.test.ts` |
| Çağrı olay yükü komşuyu yavaşlatmaz; olay kaybı ve tekrarı yok | `telephony-load.perf.test.ts` |
| Eksik indeks yok | `foreign-key-indexes` testi |
| Kapsam raporu CI'da | `test:coverage` |

# P13c — Dayanıklılık ve işletim

Gereksinimler:
- Faz 8 dayanıklılık: yedekleme ve geri yükleme prosedürü, migration geri alma planı, kaos testleri (Redis ve DB kesintisi);
- Faz 8 gözlemlenebilirlik: pano ve alarm önerileri (hata oranı, kuyruk gecikmesi, SLA worker sağlığı);
- Faz 8 ve G10 runbook: dağıtım, geri alma, olay müdahalesi, DLQ; tenant olayı, telefoni kesintisi, yetki olayı;
- G10 şifreleme: tenant bazlı anahtarlar ve anahtar döndürme (P13a'dan kalan kiracı DEK döndürme).

## 16. Mevcut kanıt
- **Telefoni dayanıklılığı:**
  - P10b: olay kaybı, tekrarı ve sırasızlığı; santral kopması; mutabakat (`call-center.int.test.ts`).
  - P13b: komşu etkisi (`telephony-load.perf.test.ts`).
- **Otomasyon:** relay ve tüketici ölümünde kayıp ve çift yok (`automation.int.test.ts`); DLQ runbook'u (`docs/ops/automation-dlq.md`).
- **Yedek:**
  - günlük `pg_dump` (`infra/backup/pg-backup.sh`);
  - tüm veritabanının dönüşü (`docs/ops/deploy.md` §10);
  - tek tenant'ın dönüşü (`docs/ops/tenant-restore.md`).
- **Sağlık:** `/healthz`, `/readyz` (DB ve Redis, 2 sn); isteğe bağlı OpenTelemetry izleri.

## 17. Kaos: bağımlılık kesintisi
Ölçüm, API'nin Redis ve PostgreSQL bağlantılarını süreç içi bir TCP vekilinden geçirerek yapılır. İki kesinti biçimi vardır:
- **reset:** bağlantılar kopar, yenileri reddedilir;
- **blackhole:** ağ asılır, cevap gelmez.

Bulgular (düzeltmeden önce):
- **Redis kesintisi:** her iki biçimde de bütün API istekleri, salt DB okumaları dahil, süresiz asılıyordu. Neden: hız sınırlayıcı Redis'i bekliyor, istemci komutları kuyrukta sonsuza dek tutuyor (`maxRetriesPerRequest: null`).
- **DB bağlantısı koptuğunda:** cevap 500 `INTERNAL` idi.
- **DB ağı asıldığında:** istekler süresiz bekliyordu; istemcide bağlantı zaman aşımı yoktu.

Hedef davranış:
- **Redis kesintisi:**
  - Redis'e ihtiyaç duymayan istekler çalışmaya devam eder.
  - Genel ve kiracı hız sınırları kesinti boyunca açık kalır (kullanılabilirlik öncelikli).
  - Giriş denemesi sayacı kapalı kalır: kaba kuvvet koruması olmadan giriş yapılmaz. Cevap 503 `UPSTREAM_UNAVAILABLE` ve `Retry-After`; açık oturumlar etkilenmez.
  - Kuyruğa iş koyan istekler 503 alır; iş kaybolmaz, istemci tekrar dener. Olay akışı outbox'tadır, Redis gelince relay devam eder.
  - Worker'ların engelleyici bağlantıları ayrı kalır ve kendiliğinden yeniden bağlanır.
- **DB kesintisi:**
  - İstekler en geç birkaç saniyede 503 `UPSTREAM_UNAVAILABLE` ve `Retry-After` ile döner; asılı kalmaz.
  - `/readyz` 503 döner.
  - Bağımlılık geri gelince ilk istekler başarılı olur; havuz kendini yeniler.
- **Uygulama:**
  - İstek yolundaki Redis istemcisi hızlı hata verir: komut zaman aşımı `REDIS_COMMAND_TIMEOUT_MS` (1000 ms), tek yeniden deneme.
  - Worker'lar engelleyici ayarlı kopyayı kullanır.
  - DB havuzunda bağlantı zaman aşımı, TCP keepalive ve işlem başında kısa bir yoklama vardır.
  - Problem filtresi bağımlılık hatalarını 503'e çevirir.

## 18. Kesintisiz göç ve geri alma planı
- **Kesintisiz indeks:**
  - `-- no-transaction` ile başlayan göç dosyaları deyim deyim çalışır; böylece `CREATE INDEX CONCURRENTLY` kullanılabilir.
  - Böyle bir dosya `$$` gövdesi içeremez.
  - Dosyadan sonra geçersiz (`INVALID`) indeks kalırsa göç durur ve adını söyler.
- **Geri alma planı:**
  - Göçler yalnız ileri yönlüdür. Bir sürüm yalnız genişleten değişiklik getirir; bir önceki sürüm yeni şemayla çalışabilmelidir.
  - Daraltan değişiklik (sütun ya da tablo silme) bir sonraki sürüme kalır.
  - Geri alma uygulama imajını geri almaktır; son çare güncelleme öncesi yedektir.
  - `migrate-status` bekleyen göçleri listeler.

## 19. Yedek doğrulama
- **Test:** veritabanının `pg_dump` dökümü yeni bir veritabanına `pg_restore` ile döner. Ardından şunlar doğrulanır:
  - göç listesi ve satır sayıları aynıdır;
  - bütün tenant tablolarında RLS zorunludur;
  - uygulama rolü tenant bağlamı olmadan satır görmez;
  - şifreli sırlar aynı ana anahtarla açılır.
- **Üretim tatbikatı:** `infra/backup/restore-check.sh` son dökümü geçici bir veritabanına döndürüp aynı denetimleri yapar ve veritabanını siler. Aylık tatbikat önerilir.

## 20. Kiracı DEK döndürme
- **Bulgu:** sırlar `key_version` taşır, ama okuma her zaman son DEK ile yapılıyordu. Bazı kısmi güncellemeler bir satırda iki sürümü karıştırabiliyordu (telefoni token'ı, sır döndürmede önceki sır). Döndürme bu hâliyle güvenli değildi.
- **Düzeltme:**
  - Okuma satırın `key_version`'ıyla yapılır.
  - Kısmi güncelleme satırın kendi sürümüyle şifreler; yeni satır güncel sürümle yazılır.
- **Komut:** `rotate-tenant-key <tenant-id | --all>` (sahip bağlantısı), tek işlemde:
  - yeni DEK sürümü üretir;
  - webhook, SSO ve telefoni sırlarını yeni sürüme taşır;
  - eski sürümü emekliye ayırır. Emekli anahtar yeni şifrelemede kullanılmaz, okunabilir kalır.
- **Kayıtlar:** ses kayıtları büyük nesnelerdir. Kendi sürümleriyle okunmaya devam eder, yeniden şifrelenmez.

## 21. Gözlemlenebilirlik
- **Uç:** `GET /metrics`, Prometheus metin biçiminde. `METRICS_TOKEN` ayarlanmamışsa 404 döner, ayarlıysa Bearer token ister.
- **İçerik** (kiracı verisi içermez, yalnız toplamlar):
  - HTTP istek sayısı ve süre dağılımı (durum sınıfına göre);
  - outbox birikimi ve en eski olayın yaşı;
  - açık DLQ kaydı;
  - kuyruk başına bekleyen, geciken ve başarısız iş;
  - SLA denetiminin son çalışmasından geçen süre;
  - başarısız webhook teslimatı;
  - eşleşmeyen çağrı olayları;
  - DB ve Redis erişilebilirliği.
- **Belgeler:** pano ve alarm önerileri `docs/ops/observability.md`; Prometheus kuralları `infra/observability/alerts.yml`.

## 22. Runbook
`docs/ops/runbook.md` olay türüne göre adımları toplar ve mevcut belgelere bağlar:
- dağıtım ve geri alma;
- Redis ya da DB kesintisi;
- kuyruk birikimi ve DLQ;
- SLA worker durması;
- telefoni kesintisi (manuel mod, mutabakat);
- tenant olayı (sızıntı şüphesi, destek erişimi kesme);
- yetki olayı (oturum iptali, rol geri alma);
- anahtar döndürme;
- yedekten dönüş tatbikatı.

## 23. Kabul (P13c)
| Kriter | Kanıt |
|---|---|
| Redis ve DB kesintisinde API asılmaz; 503 ve `Retry-After` döner; bağımlılık gelince kendiliğinden düzelir; olay kaybı yok | `chaos.int.test.ts` |
| Kesintisiz indeks göçü ve geçersiz indeks denetimi | `migrate.int.test.ts` |
| Yedek döner ve doğrulanır | `backup-restore.int.test.ts`, `restore-check.sh` |
| Kiracı DEK döndürme sırları kaybetmez; eski kayıtlar okunur | `tenant-key-rotation.int.test.ts` |
| Metrikler kiracı verisi sızdırmaz, token ister | `metrics.int.test.ts` |
| Runbook ve gözlemlenebilirlik belgeleri | `docs/ops/runbook.md`, `docs/ops/observability.md` |

# P13d — Belgeler ve sürüm

Gereksinimler:
- Faz 8: eksik E2E senaryoları, belge seti (README, mimari, API koleksiyonu, geliştirici ve kullanıcı kılavuzu), tek komutla demo, sürüm hazırlığı, `docs/roadmap.md`, 15 dakikada kurulum;
- G10: rol kılavuzları, santral entegrasyon kılavuzu, hukuk gözden geçirme listesi, karma demo (Matris B kişileri, canlı arama akışı, modül farkı), sürüm notları ve mevcut tenant'lar için geçiş planı.

## 24. Mevcut durum
- **Var olanlar:** Yönetici, rapor, içe aktarma, dialer ve QA kılavuzları; Asterisk ve Data Servisi belgeleri; runbook; üretim Compose; AI demosu; KVKK ve hukuk listeleri (`compliance-checklist.md`, `ai/legal-checklist.md`).
- **Eksikler:**
  - demo kişileri Matris B'ye uymuyor, demo B2C siparişi ve çağrı içermiyor;
  - canlı arama akışı yalnızca testlerde oynatılıyor;
  - "talep → SLA ihlali → eskalasyon" ve "görev → iş akışı → tekrar" uçtan uca arayüz testi yok;
  - README ve mimari belgesi P1 ve Faz 0 durumunu anlatıyor;
  - Admin, çağrı temsilcisi, genel kullanıcı ve geliştirici kılavuzu, genel webhook santral kılavuzu, API koleksiyonu, CHANGELOG, sürüm notu ve yol haritası yok.

## 25. Demo
- **`pnpm demo`:** Compose yığınını açar ve üç çalışma alanı kurar. Hepsi API üzerinden tohumlanır; doğrulama, yetki ve RLS gerçek trafikteki gibidir.
  - **Karma:** B2B, B2C ve çağrı merkezi; Matris B'nin on kişisi rol, segment, ekip ve dahilileriyle.
  - **Kurumsal:** yalnız B2B, çağrı merkezi kapalı.
  - **Mağaza:** yalnız B2C, çağrı merkezi açık.
- **`pnpm demo:call`:** sahte santral, karma çalışma alanına canlı bir gelen arama oynatır; temsilcinin ekranı açılır.
  - Olaylar çalışan API'nin imzalı webhook ucuna gider.
  - Sahte santral yalnızca adresi `http://demo-pbx:4700/` olan sağlayıcıları oynatır; bu adresi yalnızca demo tohumu yazar.
- Var olan `pnpm demo:ai` değişmez.

## 26. Eksik uçtan uca testler
- Talep: SLA politikası, ihlal, eskalasyon kuralı, yöneticiye bildirim, atama, ana sayfadaki SLA kartında ihlal (kayıt ekranında rozet yoktur: `docs/roadmap.md`).
- Görev: iş akışı adımlarıyla kapanış, tekrar kuralının sıradaki görevi açması.

## 27. Belgeler
- README, mimari belgesi (gerçekleşen yapı), geliştirici kılavuzu.
- Admin, çağrı temsilcisi ve genel kullanıcı kılavuzu; genel webhook santral kılavuzu.
- API koleksiyonu: OpenAPI belgesinden üretilen Postman koleksiyonu (Bruno da içe aktarır). Katalog değişince CI kontrolü kırılır.
- `docs/roadmap.md`: bilinen sınırlar ve sonraki işler.

## 28. Sürüm
- 1.0.0: bütün paketler ve API sürümü tek yerden denetlenir.
- `CHANGELOG.md`, `docs/release/1.0.0.md` (sürüm notu, kurulum, var olan tenant'ların yeni modüllere geçiş planı).
- Etiketleme ve yayın kullanıcı kararıdır; PR birleşince yapılır.

## 29. Kabul (P13d)
| Kriter | Kanıt |
|---|---|
| Demo tenant'lar tek komutla ayağa kalkar; modül farkı ve Matris B kapsamı doğrudur | `demo.int.test.ts`, yerel `pnpm demo` |
| Canlı arama akışı demoda oynar | `demo.int.test.ts`, yerel `pnpm demo:call` |
| Faz 8'in E2E senaryoları yeşil | `service.spec.ts` ve var olan paket |
| API koleksiyonu katalogla aynı | `scripts/api-collection.mjs` (`pnpm check`) |
| README adımlarıyla sıfırdan kurulum 15 dakikadan kısa | ölçüm, `docs/release/1.0.0.md` |
| Bilinen sınırlar ve yol haritası | `docs/roadmap.md` |
