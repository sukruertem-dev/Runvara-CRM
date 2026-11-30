# ADR-0028: Rapor okuma modeli — ayrı havuz, özet tablo, yetki kapsamlı motor

- Durum: Kabul edildi · Tarih: 2026-11-30 · Kapsam: F7 + G8 (P11b) · Gereksinimler: AC-F7-1, AC-G8-1, AC-G8-2, AC-G8-6, MGR-05–07, SEG-03

## Bağlam
Raporlar operasyonel tabloları (görev, fırsat, sipariş, çağrı) okur. Kaynak iki şey ister:
- "rapor sorguları operasyonel performansı bozmuyor";
- "materialized view / özet tablo ve read-replica yapılandırması".

Öte yandan her rapor sonucu kişinin kayıt kapsamına göre süzülmelidir; toplamlar ve grafikler de buna dahildir. Kapsamın kaynakları:
- RLS ile tenant ve segment;
- kayıt predicate'i (sahiplik, ekip, hiyerarşi, paylaşım, OWD);
- `reports.view` kapsamı.

PostgreSQL materialized view'ları RLS desteklemez; bir MV'yi okuyan herkes satırların hepsini görür. Kayıt düzeyindeki paylaşımlar da kişiye özeldir; önceden toplanmış bir tablo bunları temsil edemez.

## Karar
1. **Tek motor, iki kaynak.** Bütün raporlar (hazır, oluşturucu, kayıtlı, zamanlanmış, dışa aktarma) `ReportEngine` üzerinden çalışır.
   - Motor sorguyu veri kümesinin alan kaydından üretir. Serbest SQL yoktur; filtre RQL'dir.
   - Her sorguya iki koşul eklenir: kaydın okuma predicate'i ve `reports.view` kapsamının sahip koşulu.
2. **Özet tablo, MV değil.** `report_daily` normal bir tablodur ve RLS'e tabidir:
   - tenant izolasyonu;
   - `segment` sütunu üzerinde kısıtlayıcı `segment_isolation` politikası.
   - Satır anahtarı: veri kümesi, gün (tenant saat dilimi), segment ve rapor sahibi. Satırda ölçülerin toplanabilir parçaları bulunur (`parts jsonb`).
   - Oranlar (kazanma oranı, AOV, AHT) pay ve paydadan yeniden kurulur.
   - Motor özet tabloyu yalnızca şu durumda kullanır: kişinin kayıt kapsamı ve rapor kapsamı tümüdür (Admin, Analist), filtre yoktur, gruplama birincil tarih, segment ya da sahip üzerindedir ve ölçülerin hepsi toplanabilirdir.
   - Böylece özet tablo kimseye kapsamının dışında satır göstermez. Segment RLS'i burada da uygulanır.
   - Dar kapsamlı kişinin sorgusu canlı çalışır. Sahip sütunundaki dizinler sayesinde okunan veri küçüktür.
3. **Yenileme:** `reporting.mv.refresh` (15 dk). Son yenilemeden beri değişen kaynak satırların (`updated_at` > iz − 5 dk) günleri silinip yeniden toplanır.
   - Kaynak tablolarına `(tenant_id, updated_at)` dizini eklenir.
   - Yanıt `freshAt` taşır; veri en çok 15 dakika geridedir.
   - Toplanamayan ya da başka tablolara bağlı ölçüler (SLA uyumu, iade oranı, FCR, hizmet seviyesi, dönüşüm) her zaman canlı hesaplanır.
4. **Ayrı havuz ve okuma kopyası:** raporlar `REPORT_DB` bağlantı havuzunu kullanır.
   - `REPORT_DATABASE_URL` verilirse havuz okuma kopyasına bağlanır; verilmezse birincile, ama ayrı bir havuzla. Böylece rapor yükü operasyonel havuzu tüketemez.
   - İşlem salt okunurdur (`transaction_read_only`), `statement_timeout` = `REPORT_STATEMENT_TIMEOUT_MS`.
   - JIT kapalıdır (`jit = off`). Kayıt predicate'inin alt planları maliyet tahminini JIT eşiğinin üstüne çıkarır. Derleme saniyeler sürerken sorgu onlarca milisaniyede biter (ölçüm: `docs/perf/p11-reports.md`).
   - RLS bağlamı (`app.tenant_id`, `app.segments`) okuma kopyasında da `SET LOCAL` ile kurulur. Okuma kopyası rol ve politikaları birincilden aynen alır.
   - Yazan işler (denetim, kayıtlı rapor, teslim kaydı) birincile gider.
5. **Adil kullanım:** tenant başına eşzamanlı rapor sayısı Redis semaforuyla sınırlanır (`REPORT_TENANT_CONCURRENCY`).
   - Semafor ADR-0014'teki kuyruk adaletiyle aynıdır.
   - Yer açılmazsa 429 `REPORT_BUSY` döner.
6. **Önbellek:** sonuç Redis'te `REPORT_CACHE_SECONDS` saklanır.
   - Anahtar: tenant, kişi, yetki sürümü (`authzVersion`), segmentler ve normalleştirilmiş sorgunun özeti. Başka birinin sonucu asla dönmez.
   - Rol değişikliği yetki sürümünü artırır. Ekip ve paylaşım değişiklikleri en geç önbellek süresi sonunda yansır.
7. **Zamanlanmış rapor alıcının yetkisiyle üretilir.** İş, her alıcı için `buildTenantContext` ile tam bağlam kurar; istekle aynı motor çalışır. Oluşturanın yetkisi alıcıya geçmez.

## Sonuçlar
- Kapsamı geniş kişinin geniş raporu özet tablodan, dar kapsamlının raporu dizinli canlı sorgudan gelir. İkisi de operasyonel tabloyu taramaz. Ölçüm: `docs/perf/p11-reports.md`.
- Özet tablo kaydın sonradan değişen alanını (ör. fırsatın kapanması) `updated_at` ile yakalar.
  - Sert silinen satırlar (tenant silme) tenant ile birlikte gider.
  - Geçmiş tarihli kur düzeltmesi, ilgili günün kaynak satırı değişene kadar yansımaz. Bu durum `docs/guides/reports.md`'de yazılıdır.
- Yeni ölçü eklemek: ölçü toplanabilirse `parts` tanımı yeterlidir; bir sonraki yenileme onu da hesaplar. Tanım değişince `report_refresh_state` sıfırlanır (sürüm alanı).
- Hesap ayarları (P11c): para birimi, saat dilimi ve çağrı eşikleri (`call_center.service_level`) özet tanımının parmak izine girer; değişince özet yeniden kurulur. Aynı ayarlar sonuç önbelleğinin anahtarındadır.
- Aynı motor yönetici panelini de besler (P11c, `runSections`): panel ayrı bir okuma yolu açmaz.
