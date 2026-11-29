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
