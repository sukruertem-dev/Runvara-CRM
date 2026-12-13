# Değişiklikler

Biçim: [Keep a Changelog](https://keepachangelog.com/). Sürümleme: [SemVer](https://semver.org/). Ürün sürümü kök `package.json` içindedir.

## [1.0.0]
İlk sürüm. Kurulum ve var olan çalışma alanlarının geçişi: [`docs/release/1.0.0.md`](docs/release/1.0.0.md).

### Eklendi
- **Talep ve aday kaydı:** başlıkta SLA rozeti; kalan süre, uyarı, aşım ya da karşılandı.
- **Kurulum:** `FLEXA_APEX=none`, ürün alt alan adlarındayken ana alan adını başka bir siteye (tanıtım sitesi) bırakır.
- **Demo:** özellik turu listesi ve haftalık tekrar eden örnek görev.
- **Çekirdek:** çok kiracılı yapı (RLS), roller, segmentler, ekipler, üyeler ekranı, görevler, iş akışları, özel alanlar, tekrarlayan görevler, kayıtlı görünümler.
- **CRM:** firma, kişi, aday, fırsat, talep, zaman çizelgesi, birleştirme, içe ve dışa aktarma.
- **B2B satış:** teklif ve sürümleri, iskonto onayı, sözleşme, sipariş, tahmin, hedefler.
- **B2C satış:** müşteri profili, rıza kayıtları, sipariş, iade, kampanya ve kupon, RFM.
- **Çağrı merkezi:** Asterisk ve webhook santralleri, ekran açma, sonuç kodları, geri arama, ses kaydı, canlı izleme, wallboard, dialer kampanyaları, kalite değerlendirme, Data Servisi.
- **Otomasyon:** kurallar, SLA ve çalışma takvimi, webhook, API anahtarları.
- **Raporlar:** hazır raporlar, rapor oluşturucu, zamanlanmış gönderim, yönetici paneli.
- **AI asistan:** özet, rapor ve soru-yanıt; model olmadan da çalışan yedek yanıtlar; yanıt denetimi.
- **Platform:** modül ve plan yönetimi, katmanlı yapılandırma, sektör şablonları, marka, SSO (OIDC ve SAML), iki adımlı doğrulama, operatör konsolu, kişisel veri dışa aktarma ve silme.
- **İşletim:** üretim Compose, yedek ve yedek denetimi, metrikler, alarm kuralları, runbook.
- **Demo:** `pnpm demo` üç örnek çalışma alanı kurar, `pnpm demo:call` canlı gelen arama oynatır.
- **Belgeler:** rol kılavuzları, geliştirici kılavuzu, santral kılavuzları, API koleksiyonu, yol haritası.

### Düzeltildi
- Kaldırılan bir görüşme sonucunun kodu, benzer adla eklenen yeni sonuca verilebiliyordu; eski görüşmeler yeni sonucun adını alıyordu.
- Durdurulmuşken son görevi kapanan seri, sürdürülünce yeni görev açmıyordu.
- Görüşme sonucu rapor, kampanya ve kalite ekranlarında adıyla değil kısa koduyla görünüyordu.
- Başlangıcı bitişinden sonra olan arama saati ve aynı kodlu iki görüşme sonucu kaydedilebiliyordu; ilki bütün giden aramaları sessizce engelliyordu.
- Yapılandırma geçmişi görüşme sonuçlarını okunmaz gösteriyordu.
- SLA denetiminin son başarı metriği aynı kuyruktaki başka işleri de sayıyordu; yalnız SLA denetimi durursa alarm çalmıyordu.
- Tek segmentli kişinin menüsü, çalışma alanı iki segmentte satıyorsa diğer segmentin ekranlarını da gösteriyordu (kayıtlar zaten görünmüyordu).
- Rolleri kaydetmek süreli bir rolü kalıcı yapıyordu; geçici Admin de "son Admin" denetiminde sayılıyordu.
- Yönetici, segment seçicisi tek segmentteyken kendisinde olan diğer segmenti ekibine veremiyordu.
- Tekrarlayan serinin yeni görevi etiketleri almıyor, zaman çizelgesi, otomasyon, SLA ve webhook için oluşturma olayı üretmiyordu.
- Otomasyon kuralının bildirim mesajı panelde görünmüyordu; yalnız kaydın adı yazıyordu.
- Windows'ta temiz klonda kabuk betikleri CRLF ile geliyor ve PostgreSQL açılmıyordu.
