# Admin kılavuzu

Çalışma alanını kuran ve yöneten kişi içindir. Ayarlar ekranı yalnız yetkiniz olan ve modülü açık bölümleri listeler.

## İlk kurulum
1. **Kayıt:** `/signup` ile çalışma alanını açın, e-postanızı doğrulayın. İlk kişi Admin olur.
2. **Karşılama sihirbazı:** sektör şablonunu, satış modunu (B2B, B2C ya da ikisi) ve modülleri seçin.
3. **Genel ve Marka:** saat dilimi, dil, para birimi, logo ve renk.
4. **Ekipler:** ekipleri ve üst ekipleri kurun. Yönetici, yönettiği ekibin ve alt ekiplerinin kayıtlarını görür.
5. **Davetler:** kişileri rolleriyle davet edin.
6. **Güvenlik politikaları:** parola, iki adımlı doğrulama, oturum süresi ve tek oturum açma.
7. **İçe aktarma:** mevcut veriyi CSV ya da Excel'den alın ([kılavuz](import.md)).

## Roller
| Rol | Kapsam |
|---|---|
| Admin | Çalışma alanının tamamı ve ayarlar |
| Yönetici | Ekipleri |
| Satış temsilcisi | Kendi kayıtları |
| Çağrı temsilcisi | Kendi çağrıları, kuyruğu ve müşterileri |
| Analist | Raporlar; okuma |

- Erişim üç şeyin kesişimidir: rol, segment (B2B/B2C) ve kapsam. Biri yoksa kayıt görünmez.
- **Ayarlar → Roller ve izinler** her rolün neyi yapabildiğini gösterir.
- Yeni üye, davet anındaki satış modunun segmentleriyle gelir. Satış modunu sonradan genişletirseniz var olan üyeler yeni segmenti kendiliğinden almaz. Modüller ekranı bunu hatırlatır ve segmenti olmayan üyelere götürür.

### Rol ve segment değiştirme
**Ayarlar → Üyeler.** Kişiyi bulun, **Düzenle** ile rollerini ve segmentlerini işaretleyin. Değişiklik kişinin sonraki isteğinde geçerli olur.
- Kendi rolünüzü değiştiremezsiniz; çalışma alanında kalıcı en az bir Admin kalır.
- Erişim isteğiyle verilmiş süreli rol ve segment bitiş tarihiyle görünür; kaydetmek bu tarihi değiştirmez. Kalıcı yapmak için önce kaldırıp kaydedin, sonra yeniden verin.
- Yönetici yalnız yönettiği ekiplerin üyelerini görür ve yalnız kendisinde olan segmentleri verir ya da alır. Rol değiştirmez.

## Modüller
**Ayarlar → Modüller.**
- Bağımlı modül kendiliğinden istenir (örneğin dialer, çağrı merkezini ister).
- Modül kapatılınca ekranı, API'si ve zamanlanmış işleri durur; verisi silinmez. Yeniden açınca yerindedir.
- Planda olmayan modül açılamaz.

## Yapılandırma
| İş | Ekran |
|---|---|
| Durumlar ve geçişler | İş akışları |
| Ek alanlar ve formüller | Özel alanlar |
| Satış aşamaları | Satış hatları |
| İskonto onayı | Onay kuralları |
| Teklif çıktısı | Teklif şablonu |
| Kural: tetik, koşul, eylem | Otomasyon kuralları |
| Hedef süreler ve mesai | SLA ve çalışma takvimleri |
| Santral, numara, dahili, arama saatleri, görüşme sonuçları, ses kaydı | Telefoni |
| Raporu ve listeyi dosya olarak alma | Rapor dışa aktarma |
| Dış sistemler | Webhook ve API anahtarları, Data Servisi |
| Kimin neyi ne zaman değiştirdiği ve geri alma | Yapılandırma geçmişi |
| Ayarları başka çalışma alanına taşıma | İçe/dışa aktarma |

## Çağrı merkezi
1. Telefoni ekranında sağlayıcıyı, numaraları ve dahilileri tanımlayın ([webhook](../integrations/webhook-pbx.md), [Asterisk](../integrations/asterisk.md)).
2. Ses kaydı ve canlı izleme siz açana kadar kapalıdır. Açmadan önce aydınlatma ve anons yükümlülüklerini [uyum listesinden](../security/compliance-checklist.md) gözden geçirin.
3. Canlı izlemede temsilciye her zaman bildirim gider.
4. **Arama saatleri:** giden aramalar ve kampanya aramaları yalnız bu gün ve saatlerde başlar. Saat dilimi Ayarlar → Genel'dedir.
5. **Görüşme sonuçları ve molalar:** temsilcinin seçtiği sonuçlar, sonuçtan sonra açılan görev ya da geri arama, görüşme sonrası süre ve mola nedenleri. Bir sonucu kaldırmadan önce düşünün: eski görüşmelerde ve raporlarda kısa koduyla görünür.

## Kişisel veri (KVKK)
- **Ayarlar → Veri ve silme:** çalışma alanının dışa aktarılması, kişi silme, çalışma alanını kapatma.
- **Saklama süreleri** aynı ekrandadır: okunmuş bildirimler ve içe aktarma dosyaları süresi dolunca her gün silinir. Ses kayıtlarının süresi Telefoni, soru geçmişininki AI ayarlarındadır.
- Müşterinin veri kopyası ve anonimleştirilmesi müşteri kaydından yapılır.
- Ayrılan çalışan için önce [devir](manager.md#ayrılan-kullanıcı-devri), sonra silme.

## Rapor dışa aktarma
**Ayarlar → Rapor dışa aktarma:** Yönetici ve Analist'in dosya alması siz açana kadar kapalıdır. Satır sınırı ve filigran da buradadır ([ayrıntı](reports.md#dışa-aktarma-politikası)).

## API ile yapılandırma
Ayarlar API'den de yazılabilir: `PUT /v1/config/{anahtar}?scope=tenant`. [API koleksiyonunu](../api/flexa.postman_collection.json) Postman ya da Bruno'ya alın, kendi kullanıcınızla giriş isteğini çalıştırın.

Yapılandırma yazarken önce `GET` ile değeri ve sürümünü alın, sürümü `If-Match` başlığıyla gönderin. Başka biri arada değiştirdiyse `412` alırsınız.

## Sorun giderme
| Belirti | Neden |
|---|---|
| Kişi bir kaydı göremiyor | Kayıt başka segmentte, ekipte ya da sahipte; Ayarlar → Üyeler kişinin rol, segment ve ekiplerini gösterir |
| Menüde bir bölüm yok | Modül kapalı ya da rolün izni yok |
| "Bağlantı yok" uyarısı | Santral sağlık denetimine yanıt vermiyor; Telefoni ekranında bağlantıyı deneyin |
| Otomasyon çalışmadı | Kuralın çalıştırma geçmişinde nedeni yazar |
