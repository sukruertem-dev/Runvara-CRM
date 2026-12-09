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
