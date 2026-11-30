# P11 — Raporlama, arama, veri taşıma, yönetici paneli, dialer ve QA (F7 + G8) · uygulama planı

> 2026-11-30 · Kaynak: prompt Faz 7 ve Faz G8; ADR-0004 (yetki), ADR-0012 (API). Kullanıcı kararıyla dört adım:
> - **P11a:** global arama, CSV/XLSX içe ve dışa aktarma, i18n tamamlama, kullanıcı düzeyinde KVKK.
> - **P11b:** rapor motoru. Özet tablolar, hazır raporlar (görev, B2B, B2C, çağrı, ortak), rapor oluşturucu, kayıtlı ve zamanlanmış raporlar, dışa aktarma politikası (MGR-07).
> - **P11c:** yönetici paneli, tekli ve toplu yeniden atama, ayrılan kullanıcı devir sihirbazı, ekip aktivite denetimi, wallboard kuyruk metrikleri, liderlik tablosu.
> - **P11d:** dialer kampanyaları (önizlemeli ve ilerlemeli) ve kalite (QA).
>
> Önceki fazlarda tamamlananlar (yeniden yapılmaz):
> - hedef ve gerçekleşme, onay kutusu (P8b);
> - B2C müşteri KVKK (P9e), tenant dışa aktarma ve silme (P7c);
> - dashboard (P6b), toplu düzenleme ve geri alma (P6a);
> - kullanıcı saat dilimi ve yerel biçimler (P7a).

# P11a — arama, veri taşıma, i18n, kullanıcı KVKK

## 1. Global arama (AC-F7-2)
- `GET /v1/search?q=&types=&limit=`: görev, kişi, firma, aday, fırsat ve talep (`case`) içinde arar. Tür başına en çok 10 sonuç döner; sonuçlar puana göre sıralanır.
- **Dizin:** her tabloda üretilmiş `fts` sütunu (GIN) ve katlanmış ad üzerinde trigram dizini (GIN, `pg_trgm`). Katlama `app.search_fold(text)` ile yapılır:
  - Türkçe harfler sadeleşir: İ, I, ı → i; ş → s; ğ → g; ü → u; ö → o; ç → c. Ardından küçük harfe çevrilir.
  - Böylece "sirket" ile "ŞİRKET" eşleşir ve büyük/küçük harf veritabanı yerelinden bağımsız olur.
  - `fts`, katlanmış metnin `simple` vektörüne ek olarak özgün metnin `turkish` ve `english` kök vektörlerini de içerir.
- **Sorgu:**
  - Tam metin (`websearch_to_tsquery`: `simple` katlanmış, `turkish`, `english`) ya da yazım toleransı (`word_similarity` ≥ 0,4).
  - E-posta veya telefona benzeyen terim iletişim noktalarında da aranır.
  - Puan `ts_rank` ve benzerliğin birleşimidir.
- **Yetki:** her tür, okuma predicate'iyle süzülür (`recordPredicate`, ADR-0004). Yetkisiz kayıt sonuçta yoktur, sayıya da girmez. Kapalı modülün türü aranmaz.
- **Vurgulama:** sunucu adı ve kısa bir özeti parçalar halinde döner (`[{ text, match }]`). İstemci HTML üretmez.
- **Ekran:** komut paleti tüm türlerde arar; `/search` sayfası türe göre gruplu sonuç gösterir.
- **Performans:** 100 000 kişi ve görevle p95 < 300 ms; ölçüm tek başına çalıştırılır (`docs/perf/p11-search.md`). RLS altında tam metin ve trigram dizinleri aday seçmede kullanılamadığından pay dardır (B145).

## 2. Dışa aktarma (F7)
- `GET /v1/exports/{type}?q=&sort=&fields=&format=csv|xlsx`: görev ve CRM türleri.
  - Liste ile aynı filtre (RQL), kapsam ve alan güvenliği (FLS) uygulanır.
  - Satırlar sayfa sayfa okunur ve yanıt akış olarak yazılır; büyük veri belleğe alınmaz.
- **İzin:** `reports.export`, `report_export_enabled` politikasıyla (A22). Satır sınırı ve filigran P11b'deki dışa aktarma politikasıyla gelir.
- Her dışa aktarma denetim kaydına yazılır (`data.exported`): tür, filtre, satır sayısı, alanlar.
- **Biçimler:**
  - CSV: UTF-8 BOM ile; Excel Türkçe karakterleri doğru açar.
  - XLSX: `packages/tabular`; dış bağımlılık yoktur. Akışla yazılır, sıkıştırma `node:zlib` ile yapılır.

## 3. İçe aktarma (AC-F7-3)
- Türler: kişi, firma, aday.
- **Akış:**
  1. `POST /v1/imports`: dosya (CSV ya da XLSX, en çok 20 MB) ve tür. Dosya nesne deposunda saklanır. Başlıklar, örnek satırlar ve önerilen sütun eşlemesi döner.
  2. `POST /v1/imports/{id}/dry-run`: eşleme ve mükerrer politikasıyla bütün satırları doğrular; hiçbir şey yazmaz.
  3. `POST /v1/imports/{id}/run`: iş kuyruğa alınır ve 1 000 satırlık parçalar halinde işlenir.
- **Mükerrer politikası:** `skip`, `update` ya da `create`.
  - Eşleşme anahtarı kişide e-posta ya da telefon, firmada alan adı ya da ad, adayda e-posta.
  - `update`, kaydı güncelleyebilen kişide çalışır; güncelleyemeyen için satır hata olur.
- **İzin ve kurallar:** her satır, oluşturan kişinin yetkisiyle ve kayıt API'si kurallarıyla yazılır (doğrulama, segment, sahip, kota, aktivite, olay). Toplu yazım hiçbir kuralı atlamaz.
- **İlerleme:** `GET /v1/imports/{id}` toplamı, işleneni, oluşturulan, güncellenen, atlanan ve hatalı satırları verir. Gerçek zamanlı olay `import.progress` yayınlanır.
- **Hata raporu:** `GET /v1/imports/{id}/errors.csv` satır numarası, alan ve iletiyi verir.
- **Yeniden alma:** süreci ölen iş, kiraya göre yeniden alınır ve kaldığı parçadan devam eder (P10c'deki CDR içe aktarımıyla aynı desen).
- **Hedef:** 50 000 satır arka planda tamamlanır; hatalı satırlar raporlanır (`imports.int.test.ts`, ölçüm `docs/perf/p11-import.md`).
- Şablon dosyaları ve kılavuz: `docs/guides/import.md`.

## 4. i18n (NFR-09, NFR-10)
- **ICU mesaj biçimi:** `t()` çoğul (`{n, plural, one {...} other {...}}`) ve seçim (`{x, select, ...}`) destekler. Sayılar `Intl.NumberFormat` ile, kuralar `Intl.PluralRules` ile çalışır.
- **Eksik çeviri denetimi** (`scripts/check-i18n.mjs`, CI):
  - İngilizce katalog her anahtarı taşır (TypeScript bunu zaten zorlar).
  - Koddaki dinamik anahtar kalıpları (`` t(`ds.field.${…}`) ``) katalogdaki karşılıklarıyla eşleşir.
  - İngilizce değeri Türkçeyle aynı kalmış metin uyarı olarak listelenir; izin verilenler beyaz listededir.
  - ICU sözdizimi geçerlidir ve iki dilde aynı değişkenleri kullanır.
- **Saat dilimi ve biçim:** sunucu UTC'dir, istemci kullanıcının saat dilimiyle gösterir. Göreli tarih ve gün sınırı testleri DST'li bir bölge (Europe/London) ve Europe/Istanbul ile yazılır.
- **E-posta şablonları:** her şablonun iki dilde olduğu ve değişkenlerin dolduğu testle doğrulanır.

## 5. Kullanıcı KVKK (AC-F7-5)
- `GET /v1/me/data-export`: kişinin kendi verisi, JSON olarak. İçerik:
  - profil, üyelikler ve roller, oturumlar (IP ve tarayıcı), bildirim tercihleri;
  - kendi yorumları ve bahsetmeleri;
  - oluşturduğu kayıtların kimlik ve başlıkları.
- `POST /v1/users/{id}/erase` (Admin, `users.manage`): üyelik kaldırılır, oturumlar biter.
  - Kişinin başka çalışma alanında üyeliği yoksa adı, e-postası, telefonu ve avatarı anonimleşir. Denetim kaydında takma ad kalır.
  - Sahibi olduğu kayıtlar seçilen kişiye devredilir; devretmeden silme yapılamaz.
  - Tam devir sihirbazı P11c'dedir.
- **Saklama** (`privacy.retention`): okunmuş bildirimler, içe aktarma dosyaları ve tamamlanmış dışa aktarma kayıtları için gün sayısı. Günlük iş süresi dolanı siler.

## 6. Kabul (P11a)
| Kriter | Kanıt |
|---|---|
| Arama yetkisiz kayıtları döndürmüyor (AC-F7-2) | `search.int.test.ts` |
| Türkçe karakter ve yazım toleransı; saat dilimi (AC-F7-4) | `search.int.test.ts`, `packages/tabular` ve web i18n birim testleri |
| 50 bin satırlık içe aktarma arka planda tamamlanıyor, hatalılar raporlanıyor (AC-F7-3) | `imports.int.test.ts`, `docs/perf/p11-import.md` |
| Dışa aktarma kapsam ve FLS'ye uyuyor, denetimli | `exports.int.test.ts` |
| Kullanıcı silme kişisel veriyi anonimleştiriyor (AC-F7-5) | `user-privacy.int.test.ts` |
| Eksik çeviri CI'da yakalanıyor (NFR-09) | `check-i18n.mjs` |
| Ekranlar | `search-import.spec.ts` |

# P11b — rapor motoru

Modül: `reporting_advanced` (`/v1/reports`, menü `/reports`). Modül kapalıyken bütün uçlar 404 `MODULE_DISABLED` döner. Okuma modeli ADR-0028'dedir.

## 7. Veri kümeleri
Her veri kümesi (`apps/api/src/modules/reports/datasets.ts`) şunları tanımlar:
- kaynak tablo ve okuma predicate'i;
- rapor kapsamındaki sahip sütunu;
- tarih alanları, boyutlar ve ölçüler;
- filtre için RQL alan kaydı.

| Veri kümesi | Modül, segment | Okuma predicate'i | Rapor sahibi |
|---|---|---|---|
| `tasks` (görevler) | `core` | `taskReadPredicate` | atanan, yoksa sahip |
| `cases` (talepler) | `crm` | `recordPredicate(case)` | sahip |
| `opportunities` (B2B fırsatlar) | `sales_b2b`, B2B | `recordPredicate(opportunity)` | sahip |
| `orders` (B2C siparişler) | `sales_b2c`, B2C | müşterinin okuma predicate'i | müşterinin sahibi |
| `returns` (B2C iadeler) | `sales_b2c`, B2C | siparişin müşterisi | müşterinin sahibi |
| `calls` (çağrılar) | `call_center` | çağrı kapsamı (`call_center.call`) | temsilci |

- **Para:** tutarlar tenant para birimine çevrilir. Çevrimde işlem tarihindeki kur kullanılır (`fx_rates`, C5).
  - Kuru olmayan satırlar toplama girmez.
  - Sonuçta `unconverted` sayısı olarak bildirilir.
- **Gizli alan:** gizli alana dayanan ölçü listelenmez ve kullanılamaz. Örnek: fırsat tutarı gizliyse tutar ölçüleri yoktur (`UNKNOWN_FIELD`).
- **Ölçüler (özet):**

| Veri kümesi | Ölçüler |
|---|---|
| Görevler | sayı, açık, kapanan, geciken, ortalama çözüm (saat), SLA uyumu, tahmini süre |
| Talepler | sayı, açık, kapanan, ortalama çözüm, SLA uyumu |
| Fırsatlar | sayı, pipeline değeri, ağırlıklı değer, kazanılan/kaybedilen sayı, kazanılan tutar, kazanma oranı, ortalama döngü (gün), ortalama anlaşma, sonraki adımı olmayan, dokunulmamış |
| Siparişler | sayı, ciro, AOV, indirim, tekrar eden sipariş oranı, iade oranı, iade tutarı, müşteri sayısı |
| İadeler | sayı, tutar |
| Çağrılar | sayı, gelen, giden, cevaplanan, terk, terk oranı, AHT, ASA, hizmet seviyesi, ilk temasta çözüm (FCR), iletişim oranı, satışa dönen çağrı ve dönüşüm oranı |

- **Tanımlar** (`docs/guides/reports.md`):
  - Terk: gelen, cevaplanmamış ve bitmiş çağrı.
  - AHT: konuşma + bekletme + çağrı sonrası işlem süresi.
  - ASA: gelen cevaplı çağrıda çalma ile cevap arasındaki süre.
  - Hizmet seviyesi: gelen çağrılarda 20 saniye içinde cevap oranı (B146).
  - FCR: cevaplanan gelen çağrıdan sonra aynı numaradan 72 saat içinde yeni gelen çağrı olmaması.
  - Aramadan satışa atıf: çağrının bağlı olduğu kişi veya firmada 7 gün içinde sipariş ya da kazanılan fırsat olması.
  - Tekrar eden sipariş: müşterinin ilk siparişi olmayan sipariş.

## 8. Rapor sorgusu ve kapsam
- **Gövde** (`ReportQuery`):
  - `dataset`;
  - 1–6 ölçü (`measures`);
  - en çok iki gruplama (`groupBy`, tarih alanında `day`/`week`/`month`);
  - RQL filtresi (`filter`);
  - dönem: hazır (`last7`, `last30`, `last90`, `thisMonth`, `lastMonth`, `thisQuarter`, `thisYear`) ya da `from`/`until`, en çok 400 gün;
  - tarih alanı (`dateField`), sıralama ve en çok 500 satır.
- **Kapsam:** her sonuç iki süzgeçten geçer. Toplamlar ve grafikler de dahildir.
  1. Kaydın okuma predicate'i (paylaşım, hiyerarşi, OWD, segment RLS).
  2. `reports.view` kapsamı: kendi (`own`), ekip (`team`: ekip üyeleri ve yönettiği ekipler) ya da tümü.
- Örnek: Yönetici, ekibindeki kişinin görmediği segmentteki kayıtlarını rapor üzerinden de göremez.
- **İzinler:**
  - Hazır raporlar ve kayıtlı raporu çalıştırmak: `reports.view`.
  - Rapor oluşturucu (serbest sorgu, kaydetme): `reports.builder.use`.
  - Zamanlama: `reports.schedule.manage`.
  - Üç izin de A20 satırındadır, kapsam ve kip `reports.view` ile aynıdır.
- **Sonuç:** sütunlar (boyut ve ölçü, tür), satırlar (boyut değeri ve etiketi, ölçü değerleri), toplamlar ve meta bilgisi döner. Meta:
  - `source`: `live` ya da `summary`;
  - `freshAt`: özet tablonun güncellendiği an;
  - `scope`, `cached`, `generatedAt`, `currency`, `unconverted`, `truncated`.

## 9. Hazır raporlar
`GET /v1/reports/ready` sağlanan raporları listeler; `GET /v1/reports/ready/{key}?period=&from=&until=` raporu çalıştırır. Bir rapor bir ya da birkaç bölümden oluşur. Görünürlük modül ve satış moduna bağlıdır (Matris C):
- B2B raporları yalnızca B2B segmentinde;
- B2C raporları yalnızca B2C'de;
- segment karşılaştırma iki segment birlikteyken;
- çağrı raporları `call_center` açıkken görünür.

| Grup | Raporlar |
|---|---|
| Görev ve talep | ekip iş yükü, burndown (gün sonu açık iş), velocity (haftalık kapanan), ortalama çözüm süresi, SLA uyumu |
| B2B | pipeline değeri (aşamaya göre), satış hunisi, kazanma oranı, döngü süresi, forecast ve gerçekleşme |
| B2C | sipariş sayısı ve tutarı, AOV, kanal, iade oranı ve nedenleri, tekrar satın alma, RFM dağılımı, kampanya etkisi |
| Çağrı | AHT, ASA, terk, hizmet seviyesi, FCR, iletişim oranı, disposition dağılımı, aramadan satışa atıf |
| Ortak | kişi performansı, aktivite uyumu, kayıp ve iade nedenleri, segment karşılaştırma |

- Hedef ve gerçekleşme P8b'deki hedef ekranındadır, burada yinelenmez.
- Temsilci uyumu (adherence) vardiya planı gerektirir; bu veri modelde yoktur (B147).

## 10. Kayıtlı ve zamanlanmış raporlar
- **Kayıtlı rapor** (`saved_reports`): ad, açıklama, tanım ve görünürlük.
  - Tanım: oluşturucu sorgusu ya da hazır rapor ve dönemi.
  - Görünürlük: `private` ya da `shared`. Paylaşılan raporu `reports.view` izni olan herkes görür.
  - Rapor kim açarsa onun yetkisiyle çalışır. Tanım paylaşılır, veri paylaşılmaz.
  - Düzenleme ve silme: sahibi ya da kapsamı `all` olan kişi (Admin).
- **Zamanlama** (`report_schedules`):
  - Sıklık: günlük, haftalık (gün) ya da aylık (ayın günü). Saat ve saat dilimi seçilir.
  - En çok 20 alıcı; alıcılar etkin üyelerdir.
- **Gönderim:** `reporting.scheduled.send` işi 10 dakikada bir vadesi gelenleri alır.
  - Zamanlama satırı koşullu güncellemeyle sahiplenilir; aynı gönderim iki süreçte yapılmaz.
  - Her alıcı için rapor **o alıcının bağlamıyla** üretilir: rolleri, segmentleri, ekipleri ve kayıt kapsamı (`buildTenantContext`).
  - `reports.view` izni olmayan, üyeliği bitmiş ya da modülü göremeyen alıcı atlanır. Nedeni teslim kaydına yazılır (`report_deliveries`).
  - E-posta (`scheduled_report` şablonu) bölüm başına ilk 10 satırın özetini ve rapora bağlantıyı taşır.
  - Biçim `csv` seçildiyse ve alıcının dışa aktarma politikası izin veriyorsa, filigranlı CSV eklenir. İzin vermiyorsa ek gönderilmez ve e-postada belirtilir.
  - `report.scheduled_sent` olayı yayınlanır.

## 11. Dışa aktarma politikası (MGR-07)
- Ayar `reporting.export_policy`:
  - `enabled` (varsayılan kapalı): `report_export_enabled` politikasını belirler. Yönetici ve Analist bu politikayla dışa aktarır, Admin her zaman aktarabilir (A21).
  - `maxRows` (varsayılan 10 000, en çok 100 000).
  - `watermark` (varsayılan açık).
- Politika hem rapor dışa aktarmaya (`POST /v1/reports/export`, CSV/XLSX) hem liste dışa aktarmaya (P11a, `GET /v1/exports/{type}`) uygulanır.
- **Kapsam:** dışa aktarılan, ekranda görülenle aynıdır; ikisi de aynı motor ve kapsamla üretilir.
- **Satır sınırı:**
  - Rapor `maxRows`'u aşarsa reddedilir (`EXPORT_ROW_LIMIT`, 422).
  - Liste dışa aktarma sınırda durur ve `truncated` olarak denetlenir.
- **Filigran:** dosyanın ilk satırında çalışma alanı, dışa aktaran kişi (ad, e-posta), zaman ve "Gizli" ibaresi yazar.
- **Denetim:**
  - Her dışa aktarma `report.exported` ya da `data.exported` olarak kaydedilir.
  - Politika dışı her deneme `report.export_denied` olarak kaydedilir, neden ile birlikte: `policy_disabled`, `no_permission`, `row_limit`.

## 12. Okuma modeli ve yük (ADR-0028)
- **Ayrı havuz:** `REPORT_DATABASE_URL` verilirse sorgular okuma kopyasında çalışır; verilmezse birincil veritabanında ayrı bir havuzda.
  - Rapor yükü operasyonel bağlantıları tüketemez.
  - İşlem salt okunurdur; `statement_timeout` = `REPORT_STATEMENT_TIMEOUT_MS` (15 sn).
- **Tenant başına eşzamanlılık:** `REPORT_TENANT_CONCURRENCY` (3), Redis semaforuyla.
  - Boş yer 2 saniyede açılmazsa 429 `REPORT_BUSY` ve `Retry-After` döner.
- **Sonuç önbelleği:** Redis, `REPORT_CACHE_SECONDS` (120 sn). Anahtar tenant, kişi, yetki sürümü, segmentler ve sorgu özetinden oluşur.
- **Özet tablo** `report_daily`: veri kümesi, gün (tenant saat dilimi), segment ve sahip başına toplanabilir ölçü parçaları.
  - `reporting.mv.refresh` işi 15 dakikada bir, son yenilemeden beri değişen satırların günlerini yeniden hesaplar (`updated_at` ile).
  - İlk çalışmada bütün geçmiş hesaplanır.
  - Motor sorguyu şu koşulların hepsi sağlanınca özet tablodan yanıtlar:
    - kişinin kapsamı tümüdür;
    - gruplama yalnızca birincil tarih, segment ya da sahip üzerindedir;
    - filtre yoktur;
    - ölçülerin hepsi toplanabilirdir.
  - Aksi halde sorgu canlı çalışır (kapsamı dar olan kişinin verisi zaten küçüktür).
  - Yanıt `source: summary` ve `freshAt` taşır; veri en çok 15 dakika geridedir.
- **Yük testi:** `reports.perf.test.ts`. 100 000 görev, 30 000 fırsat, sipariş ve çağrıyla rapor p95'i ölçülür. Rapor yükü altında operasyonel liste p95'i, yüksüz ölçümle karşılaştırılır (`docs/perf/p11-reports.md`).

## 13. Ekranlar
- `/reports`: hazır raporlar gruplu kartlarla, kayıtlı raporlar, "Yeni rapor".
- `/reports/ready/[key]`: dönem seçici, bölüm başına grafik (çubuk ya da huni) ve tablo, dışa aktarma.
- `/reports/builder` ve `/reports/saved/[id]`: oluşturucu.
  - Veri kümesi, ölçüler, gruplama, tarih alanı ve dönem seçilir. RQL filtresi hata konumuyla gösterilir.
  - Sonuç önizlenir; rapor kaydedilir, zamanlanır ve dışa aktarılır.
- Veri tazeliği ve kapsam her raporda yazılır. Örnek: "Ekibiniz · özet tablo, 5 dk önce".

## 14. Kabul (P11b)
| Kriter | Kanıt |
|---|---|
| Yönetici yalnızca ekibi ve segmentleri için veri görüyor; toplamlar dahil (AC-G8-1) | `reports.int.test.ts` |
| Zamanlanmış rapor alıcının kapsamı dışında veri içermiyor (AC-G8-2) | `report-schedules.int.test.ts` |
| Export politika dışında reddediliyor ve denetleniyor (AC-G8-5) | `report-export.int.test.ts` |
| Rapor sorguları operasyonel tabloları yormuyor (AC-F7-1, AC-G8-6) | `reports.perf.test.ts`, `docs/perf/p11-reports.md` |
| Özet tablo ve canlı sorgu aynı sonucu veriyor | `reports.int.test.ts` |
| Ekranlar | `reports.spec.ts` |

# P11c — yönetici paneli, yeniden atama, devir, ekip aktivitesi, wallboard kuyrukları, liderlik tablosu

Kapsam: MGR-02, MGR-03, MGR-08, CC-14, TRK-06; G8 "Yönetici cockpit API'leri", "Yeniden atama araçları", "Wallboard servisi", "Ekip aktivite denetimi; liderlik tablosu". Hedef ve gerçekleşme (P8b) ile onay kutusu (P8b) yeniden yapılmaz; panel bunları okur.

## 15. Yetki
- **Panel:** `manager.cockpit.view` (çekirdek), A22 satırında ("Dashboard özelleştirme", Yönetici hücresi "ekip panosu").
  - Kapsam: Admin tümü, Yönetici ekibi, Analist tümü (okuma).
  - Temsilcinin hücresi "kişisel" olduğundan kapsamı kendisidir. Panel ekip panosudur: kapsamı yalnızca kendisi olan kişiye menü görünmez, uç 403 döner (B152).
  - Katalogdaki kullanılmayan `sales_tracking.manager_cockpit.view` kaldırılır; `/v1/manager` öneki çekirdeğe geçer. Böylece satış modülü olmayan çağrı merkezi tenant'ında da panel vardır.
- **Kişiler:** panelde, yeniden atamada ve aktivitede listelenen kişiler `reports.view` kapsamıyla aynıdır. Yönetici için ekip üyeleri ve yönettiği üyeler, Admin ve Analist için bütün etkin üyeler.
- **Yeniden atama:** `*record*.reassign` (A13).
  - Kaynak kişinin kayıtlarından yalnızca çağıranın görebildiği ve yeniden atayabildiği kayıtlar taşınır.
  - Hedef kişi `canAssignTo` ile denetlenir: Yönetici yalnızca kendi ekibine atar.
- **Devir sihirbazı:** kayıtlar A13 ile taşınır. Ayrıca:
  - üyeliği askıya almak `users.manage` ister (A04; Yönetici yalnızca ekibindeki kişi için);
  - kişinin ekip ve kuyruk üyeliklerini kaldırmak `teams.members.manage` ister.
- **Ekip aktivitesi (MGR-08):** `audit.read` (A23). Yönetici yalnızca ekibinin eylemlerini görür, Admin herkesinkini.
- **Wallboard kuyrukları (CC-14):** `call_center.wallboard.view` (A32). Kuyruk görünür sayılır:
  - kapsam tümüyse;
  - ya da kuyruğun bağlı olduğu ekip çağıranın ekiplerinden biriyse (Yönetici: ekip/kuyruk, Çağrı temsilcisi: kendi kuyruğu).

## 16. Yönetici paneli (MGR-02)
`GET /v1/manager/board?period=today|week|month`. Satırlar kişi başınadır; ekip toplamı ayrıca döner.
- **Veri:** rapor motorundan gelir (ADR-0028): aynı kayıt predicate'i, `reports.view` kapsamı, okuma havuzu ve önbellek.
- **Görev:** açık, geciken (şu an) ve dönemde kapanan.
- **B2B** (`sales_b2b` açık ve segment varsa): açık fırsat, pipeline değeri, durgun fırsat (şu an); dönemde kazanılan sayı ve tutar.
- **B2C:** dönemde sipariş sayısı ve ciro.
- **Çağrı** (`call_center` açıksa): dönemde çağrı, cevaplanan, AHT; kişinin şu anki temsilci durumu (CC-10).
- **Hedef** (`sales_tracking` açıksa): kişinin bu dönemdeki hedef ilerlemesi ve risk bayrağı (P8b hedef servisi, kişinin `target.read` kapsamıyla).
- **Uyarılar:** geciken görevi, durgun fırsatı ya da riskteki hedefi olan kişiler; ayrıca çağıranın karar bekleyen onay sayısı (P8b onay kutusu).
- **Kapanmış modül:** bölümü yanıtta yoktur; ekranda sütun görünmez.

## 17. Yeniden atama (MGR-03)
- `GET /v1/manager/reassignments/preview?from=<user>`: çağıranın taşıyabileceği kayıt sayıları, türe göre. Türler:
  - görev (sahip ve atanan);
  - aday, kişi, firma, fırsat, talep;
  - B2C müşteri (`customers.owner`);
  - bekleyen geri arama.
  - Açık ve kapalı kayıtlar ayrı sayılır.
- `POST /v1/manager/reassignments` `{ from, to, types[], openOnly }`:
  - Küme tabanlı tek işlem: her tür için `owner = from AND <çağıranın okuma predicate'i> AND <reassign kapsamı>`.
  - Satır sürümü artar, `updated_at` dokunur. Her kayıt için `assigned` zaman çizelgesi olayı ve `record.reassigned` olayı (outbox, bildirim) üretilir.
  - Denetim tek satırdır: `records.reassigned_bulk`; türe göre sayılar ve ilk 500 kimlik.
  - Tek seferde en çok 5 000 kayıt (B153). Aşan tür 422 `REASSIGN_LIMIT` döner; çağıran türü bölerek ya da `openOnly` ile yeniden dener.
  - Tekli yeniden atama mevcut `PATCH` uçlarıyla yapılır (değişmez).

## 18. Ayrılan kullanıcı devri (MGR-03)
`POST /v1/manager/handovers` `{ userId, to: { <tür>: userId }, suspend, removeMemberships }`. Varsayılan olarak her tür tek bir kişiye gider; türe göre başka kişi seçilebilir.
- **Kayıtlar:** §17'deki kurallarla türe göre seçilen kişiye taşınır.
- **Paylaşılan görünümler ve raporlar:** çalışma alanıyla paylaşılan kayıtlı görünüm, paylaşılan kayıtlı rapor ve zamanlaması yeni sahibe geçer. Kişisel olanlara dokunulmaz.
- **Bekleyen onaylar:**
  - kişinin talep ettikleri iptal edilmez, yalnızca listelenir;
  - kişinin karar vereceği onaylar zaten yöneticisine yükselir (P8b), bu yüzden listelenir.
- **İsteğe bağlı:**
  - ekip ve kuyruk üyeliklerinden çıkarma;
  - üyeliği askıya alma; oturumlar biter.
- **Kayıt:** devir `user_handovers` satırıdır: kim, kimden, plan, sonuç, zaman. `GET /v1/manager/handovers?userId=` geçmişi döner. Denetim `user.handover`.
- **Sonrası:** devirden sonra P11a'nın KVKK silmesi (`erase`) aktarılacak kayıt kalmadığı için yalnızca anonimleştirir.

## 19. Ekip aktivite denetimi (MGR-08)
`GET /v1/manager/activity?period=&userId=`
- **Kişi başına sayılar** (dönemde): kayıt zaman çizelgesi olayları (`activity_events`, türe göre: oluşturma, alan ve durum değişikliği, atama, yorum, çağrı kaydı), kapanan görevler, oturum açma sayısı ve son etkinlik zamanı.
- **Kişinin akışı** (`userId` verilince, sayfalı): olay türü, kayıt türü ve zaman.
  - Kaydın adı yalnızca çağıran o kaydı okuyabiliyorsa gösterilir; diğerlerinde "erişiminiz olmayan kayıt" yazar.
  - Böylece denetim, görmediği kaydın içeriğini sızdırmaz.
- **Dizin:** `activity_events (tenant_id, actor_id, occurred_at)`.

## 20. Wallboard kuyrukları (CC-14)
`GET /v1/wallboard/queues`. Kuyruk başına, bugün (tenant saat dilimi):
- şu an: bekleyen çağrı ve en uzun bekleme;
- bugün: gelen, cevaplanan, terk ve terk oranı, hizmet seviyesi %, ASA;
- kuyruğa bağlı ekipteki hazır, görüşmede ve molada temsilci sayısı.
- Hesaplar rapor motorundaki tanımlarla aynıdır (terk: cevaplanmadan biten gelen çağrı; hizmet seviyesi: eşik içinde cevaplanan / biten gelen). Böylece wallboard ve çağrı raporu aynı sayıyı verir.
- Mutabakat işinin (CC-21) CDR'dan tamamladığı çağrılar da sayılır; test bunu doğrular.
- Ekran 10 saniyede bir yenilenir (temsilci ızgarasıyla aynı).
- **Eşikler tenant ayarı olur** (B146 güncellenir): `call_center.service_level` `{ thresholdSeconds: 20, fcrHours: 72, attributionDays: 7 }`.
  - Rapor motoru ve wallboard aynı değeri kullanır.
  - Eşik özet tablonun parmak izine girer; değişince özet yeniden kurulur.

## 21. Liderlik tablosu (TRK-06)
- **Ayar:** `sales_tracking.leaderboard` `{ enabled: false, audience: 'team' | 'all', metrics: [...] }`. Varsayılan kapalı.
- **Uç:** `GET /v1/leaderboard?metric=&period=today|week|month`.
  - Ayar kapalıyken 404 `LEADERBOARD_DISABLED`.
  - `audience: team` ise çağıranın ekip arkadaşları, `all` ise bütün etkin üyeler sıralanır.
- **Ölçüler:** kazanılan tutar, kazanılan sayı, sipariş cirosu, cevaplanan çağrı, kapanan görev.
- **Kapsam:** liderlik tablosu kayıt kapsamını bilerek aşar; kişinin görmediği kayıtların toplamı da sayılır (Admin'in açık kararı, B154). Yalnızca kişi adı, sıra ve tek bir toplam döner; kayıt dönmez. Segment RLS'i uygulanır: segmenti olmayan kişi o segmentin cirosunu görmez.
- **Ekran:** `/targets` sayfasında "Liderlik" sekmesi; ayar kapalıyken görünmez.

## 22. Ekranlar
- **`/manager`** sekmeleri:
  - "Ekip" (kişi tablosu, uyarılar, ekip toplamı);
  - "Aktivite";
  - "Yeniden atama".
- **Devir sihirbazı:** `/manager/handover`.
  1. Kişi seçimi.
  2. Önizleme (türe göre sayılar).
  3. Türe göre hedef kişi.
  4. Seçenekler (üyelikleri kaldır, askıya al).
  5. Onay ve sonuç.
- **Wallboard:** temsilci ızgarasının üstünde kuyruk kartları.
- **Ayarlar:** çağrı merkezi ayarlarında hizmet seviyesi eşikleri; hedefler sayfasında liderlik tablosu ayarı (Admin).

## 23. Kabul (P11c)
| Kriter | Kanıt |
|---|---|
| Panel yalnızca ekibin verisini gösteriyor; toplamlar dahil (MGR-02, AC-G8-1) | `manager.int.test.ts` |
| Toplu yeniden atama kapsam dışı kaydı taşımıyor ve denetleniyor (MGR-03) | `manager.int.test.ts` |
| Devir sihirbazı kayıtları, paylaşılan görünümleri ve raporları devrediyor; askıya alma oturumları bitiriyor (MGR-03) | `manager.int.test.ts` |
| Ekip aktivite denetimi yalnızca kendi ekibi için (MGR-08) | `manager.int.test.ts` |
| Wallboard metrikleri santral verisiyle ve çağrı raporuyla tutarlı (mutabakat dahil) | `wallboard.int.test.ts` |
| Liderlik tablosu tenant ayarıyla açılıp kapanıyor (TRK-06) | `manager.int.test.ts` |
| Ekranlar | `manager.spec.ts` |

# P11d — dialer kampanyaları ve kalite (QA)

Kapsam: CC-15, CC-17; G8 "Dialer (`dialer` modülü)" ve "Kalite (QA, `call_qa` modülü)"; kabul "Dialer, rıza/DNC/saat kurallarını ihlal eden arama yapmıyor". Arama listeleri, DNC ve arama saatleri (P10) yeniden yapılmaz; kampanya onların üstüne kurulur. Kestirimli dialer (CC-16, C) ve konuşma metni (CC-20, C) kapsam dışıdır.

## 24. Yetki
- **Kampanya yönetimi:** `dialer.campaign.manage` (A34). Admin her kampanyayı, Yönetici kendi ekibinin kampanyasını yönetir. Kampanyanın listesi de çağıranın yönetebildiği bir liste olmalıdır.
- **Kampanyada arama:** kampanyaya atanmış temsilci `call_center.call.place` (A29) ile arar. Atanmamış kişi kampanyayı görmez (404).
- **Kalite:** `call_qa.evaluation.manage` / `call_qa.evaluation.read` (A35).
  - Admin hepsini, Yönetici ekibinin çağrılarını değerlendirir.
  - Çağrı temsilcisi kendi sonuçlarını okur, onaylar ve yanıt yazar.
  - Analist hepsini okur.
  - Formları kapsamı tümü olan yönetir (Admin).
- **Katalog temizliği** (B156): matriste hiçbir role verilmeyen `dialer.campaign.run`, `dialer.dnc.manage` ve `call_qa.form.manage` kaldırılır. DNC yönetimi P10'daki telefoni ayarındadır.

## 25. Kampanya (CC-15)
- **Tanım:** `dialer_campaigns`: ad, liste, kip (`preview` | `progressive`), temsilciler, en çok deneme (1–10), yeniden deneme kuralı ve durum (`draft`, `running`, `paused`, `finished`).
  - Yeniden deneme kuralı sonuca göre dakika cinsindendir: meşgul, cevapsız, başarısız. Varsayılan tenant ayarı `dialer.retry_rules`'tan gelir; kampanya kendi değerini taşıyabilir.
- **Başlatma:** listenin aranabilir kişileri (telefonu olan, DNC'de olmayan, B2C'de telefon rızası olan) `dialer_entries` satırlarına yazılır, en çok 50 000.
  - Aynı kampanya ikinci kez başlatılırsa yeni kişiler eklenir; var olanlara dokunulmaz.
- **Önizlemeli kip:** temsilci "Sıradaki" der ve bir kişi ona ayrılır (`FOR UPDATE SKIP LOCKED`, 10 dakikalık rezervasyon).
  - Kişinin özeti, açık işleri ve son aramaları görünür.
  - Temsilci "Ara" ya da "Atla" der.
- **İlerlemeli kip:** dakikalık iş, kampanyanın hazır (`ready`) ve görüşmede olmayan her temsilcisi için sıradaki kişiyi otomatik arar. Temsilci başına aynı anda en çok bir çağrı olur (tahminli fazla arama yoktur).
- **Arama anı denetimi** (AC-G8-3), her aramadan hemen önce, iki kipte de:
  - DNC: numara DNC listesindeyse kişi kalıcı olarak atlanır (`dnc`).
  - Rıza: B2C kişide telefon rızası geri alınmışsa kalıcı olarak atlanır (`no_consent`).
  - Arama saatleri: tenant saat diliminde arama saati dışındaysa arama yapılmaz, kişi beklemede kalır. Kişiye özel saat dilimi kayıtta yoktur (B157).
  - Denetimden geçemeyen arama santrale hiç gitmez. Atlama nedeni satıra ve denetim kaydına yazılır.
- **Sonuç:** dakikalık iş, biten çağrının sonucunu satıra işler.
  - Cevaplanan → `done`.
  - Meşgul, cevapsız ya da başarısız: deneme sınırı dolmadıysa kurala göre yeniden zamanlanır, dolduysa `failed` olur.
  - Rezervasyonu dolup aranmayan satır kuyruğa geri döner.
  - Liste bitince kampanya `finished` olur; `dialer.campaign.finished` olayı yayınlanır.
- **Çağrı kaydı:** kampanya çağrısı mevcut çağrı satırıdır: kaynak `dialer`, ilgili kişi, kampanya ve satır kimliği. Wrap-up ve sonuç kodu olağan akışla yazılır; çağrı raporları kampanya çağrılarını da sayar.
- **Kampanya raporu:**
  - kişi sayıları: toplam, bekleyen, arandı, tamamlandı, başarısız;
  - atlananlar nedene göre;
  - deneme sayısı, iletişim oranı (cevaplanan / biten);
  - temsilci başına tamamlanan.

## 26. Kalite (CC-17)
- **Formlar** (`qa_forms`):
  - Ölçütler bölümlere ayrılır. Ölçüt alanları: anahtar, ad, ağırlık, tür (`scale` 0–N ya da `yes_no`), kritik bayrağı.
  - Form değişince yeni sürüm olur; değerlendirme sürümüne bağlı kalır.
- **Örnekleme:** `POST /v1/qa/samples` `{ formId, agentIds?, from, until, perAgent, minTalkSec }`.
  - Kapsamdaki temsilcilerin cevaplanmış ve bitmiş, henüz değerlendirilmemiş çağrılarından temsilci başına rastgele N çağrı seçilir.
  - Seçilen çağrılar örnekleyene atanmış `pending` değerlendirmeler olur.
- **Puanlama:**
  - Puan = Σ(ağırlık × puan / en yüksek) / Σ ağırlık × 100.
  - Kritik bir ölçüt "hayır" ya da 0 alırsa toplam 0 olur.
  - Durum: `pending` → `completed` → `acknowledged`.
- **Koçluk notu:** zengin metin; bahsetme (mention) ile kişi anılır.
  - Anılan kişiye, değerlendirmeyi görebiliyorsa bildirim gider (değerlendirilen temsilci ya da kapsamı onu kapsayan kişi). Göremiyorsa anma reddedilir (422).
  - Bildirim değerlendirmeye bağlantı verir. Erişim her okumada yeniden denetlenir.
- **Temsilci geri bildirimi:** temsilci tamamlanmış değerlendirmesini görür, onaylar ve bir yanıt yazar (`acknowledged`). Yanıt değerlendirene bildirilir.
- **Özet:** temsilci başına değerlendirme sayısı, ortalama puan, kritik hata sayısı (`GET /v1/qa/summary`).

## 27. Ekranlar
- **`/dialer`:**
  - Listeler (mevcut).
  - Kampanyalar: oluştur, başlat, duraklat, bitir; ilerleme ve rapor.
  - "Kampanyalarım": temsilcinin önizleme ekranı (sıradaki kişi, ara, atla).
- **`/qa`:**
  - Değerlendirmeler: bekleyen, tamamlanan, benim sonuçlarım.
  - Değerlendirme ekranı: çağrı özeti, kayıt dinleme bağlantısı (A30 kurallarıyla), ölçütler, koçluk notu.
  - Formlar (Admin), örnekleme, özet.

## 28. Kabul (P11d)
| Kriter | Kanıt |
|---|---|
| Dialer rıza, DNC ve arama saati kurallarını ihlal eden arama yapmıyor (AC-G8-3) | `dialer.int.test.ts` |
| Önizlemeli ve ilerlemeli kip; deneme sınırı ve yeniden deneme kuralı (CC-15) | `dialer.int.test.ts` |
| QA formu, örnekleme, puanlama, koçluk notu (mention) ve temsilci geri bildirimi; kapsam (CC-17) | `qa.int.test.ts` |
| Ekranlar | `dialer-qa.spec.ts` |
