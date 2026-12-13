# Demo kılavuzu (P13d)

Demo, ürünü gerçek kullanımdaki gibi gösteren üç çalışma alanı kurar. Veriler API üzerinden yazılır; doğrulama, yetki ve veritabanı izolasyonu gerçek trafikteki gibidir. Demo yalnız yerel kurulum içindir; üretim Compose dosyasında yoktur.

## Kurulum
```bash
pnpm install
pnpm demo
```
Komut `.env` dosyasını üretir, imajları derler, yığını ve sahte santrali açar, çalışma alanlarını kurar. Sonunda kişilerin adreslerini ve ortak parolayı yazar.

- Parola rastgele üretilir ve bir kez gösterilir. Kaçırırsanız giriş ekranındaki "Parolamı unuttum" akışını kullanın; e-posta http://localhost:8025 adresine düşer.
- Var olan çalışma alanı olduğu gibi kalır; komutu yeniden çalıştırmak zarar vermez.
- Demo çalışma alanları Kurumsal plandadır: deneme süresi bitmez, kullanıcı kotası dolmaz.
- Temiz başlangıç: `docker compose --profile demo down -v` yerel veritabanını **tamamen siler**, ardından `pnpm demo`.

## Çalışma alanları
| Alan | Satış modu | Modüller | Ne gösterir |
|---|---|---|---|
| Flexa Karma (`flexa-karma`) | B2B ve B2C | CRM, B2B, B2C, satış takibi, çağrı merkezi, arama kampanyaları, kalite, otomasyon/SLA, gelişmiş raporlar, webhook ve API, AI asistan | Matris B'nin on kişisi ve segment ayrımı |
| Flexa Kurumsal (`flexa-kurumsal`) | yalnız B2B | CRM, B2B, otomasyon/SLA | Çağrı merkezi ve B2C ekranları hiç yoktur |
| Flexa Mağaza (`flexa-magaza`) | yalnız B2C | CRM, B2C, çağrı merkezi, otomasyon/SLA | B2B ekranları hiç yoktur |

## Karma çalışma alanındaki kişiler
Adres biçimi: `<ad>@karma.demo.flexa.test`.

| Kişi | Rol | Segment | Ekip |
|---|---|---|---|
| ayse | Admin | ikisi | — |
| mert | Yönetici | B2B | Kurumsal Satış |
| elif | Yönetici | B2C | Perakende Satış |
| burak | Yönetici | ikisi | Karma Satış, Müşteri Hizmetleri, Karma Çağrı Ekibi |
| can | Satış temsilcisi | B2B | Kurumsal Satış |
| zeynep | Satış temsilcisi | B2C | Perakende Satış |
| deniz | Satış temsilcisi | ikisi | Karma Satış |
| tuba | Çağrı temsilcisi | B2C | Müşteri Hizmetleri |
| okan | Çağrı temsilcisi | ikisi | Karma Çağrı Ekibi |
| selin | Analist | ikisi | — |

## Canlı arama
1. `tuba@karma.demo.flexa.test` ile giriş yapın.
2. Başka bir pencerede:
   ```bash
   pnpm demo:call
   ```
3. Tuba'nın ekranında gelen arama paneli açılır ve arayanın kaydı (Nalan Güler) görünür. Arama 6 saniye çalar, 30 saniye sürer. Bitince sonuç kodunu girin.

Seçenekler:

| Komut | Ne olur |
|---|---|
| `pnpm demo:call -- --to okan` | Okan aranır; arayan iki segmentte de kayıtlıdır |
| `pnpm demo:call -- --unknown` | Arayan tanınmaz; panel yeni kişi önerir |
| `pnpm demo:call -- --workspace flexa-magaza` | Mağaza çalışma alanı çalar |
| `pnpm demo:call -- --ring 10 --talk 60` | Çalma ve görüşme süresi (saniye) |

Tıkla-ara da çalışır: dahilisi olan bir kişiyle (Can, Deniz, Tuba, Okan) bir telefon numarasına basın. Sahte santral gerçek bir numarayı aramaz.

## On dakikalık gösterim
1. **Segment ayrımı:** Can ile girin, B2C müşteriler ve siparişler menüde yoktur. Zeynep ile girin, satış hattı yoktur. Deniz ikisini de görür.
2. **B2B:** Deniz ile satış hattını, sonra teklifleri açın; "Boğaziçi Enerji" için hazırlanmış bir teklif vardır.
3. **B2C:** Elif ile siparişleri açın; beş sipariş beş ayrı aşamadadır.
4. **Çağrı:** Tuba ile canlı arama akışını gösterin.
5. **Yönetici:** Burak ile Yönetici panelini ve canlı panoyu açın.
6. **Modül farkı:** `ayse@kurumsal.demo.flexa.test` ile girin; çağrı merkezi ve B2C ekranları yoktur.

## Özellik turu: hepsini deneme listesi
Karma çalışma alanında (`<ad>@karma.demo.flexa.test`), ilgili kişiyle girin. Adresleri tarayıcıya yazabilirsiniz (ör. `http://localhost:3000/tasks`). Her madde bir dakikadan kısa sürer.

### Herkes
| Ne | Kiminle | Nerede | Ne görmelisiniz |
|---|---|---|---|
| Ana sayfa | can | `/` | Bugünkü görevler, açık fırsatlar, SLA kartı |
| Görevler | can | `/tasks` | Liste, pano ve takvim görünümü; sürükleyerek durum değiştirme |
| Tekrarlayan görev | burak | `/tasks` → "Haftalık ekip değerlendirmesi" | Kural sözle yazılı; **Tekrarı durdur** ve **Tekrarı sürdür** |
| Yeni tekrarlayan görev | can | `/tasks` → Yeni görev → Tekrar | Günlük, iş günleri, haftalık, aylık, yıllık; aralık ve son tarih |
| Arama | herkes | üst çubuk ya da `/search` | Firma, kişi, görev bir arada; yalnız görmeye yetkili olduklarınız |
| Bildirimler | burak | zil simgesi | Atama, bahsetme ve SLA bildirimleri |
| Tercihler ve güvenlik | herkes | `/settings/preferences`, `/settings/security` | Dil, saat dilimi, iki adımlı doğrulama |

### CRM ve satış
| Ne | Kiminle | Nerede | Ne görmelisiniz |
|---|---|---|---|
| Firma ve kişiler | can | `/crm` | Altı firma; kayıt sayfasında alanlar, yorum, zaman çizelgesi |
| Talep ve SLA rozeti | ayse | `/crm?type=case` → "Siparişim gecikti" | Başlıkta **İlk yanıt** ve **Çözüm** rozetleri, kalan süreyle. Durumu değiştirince ilk yanıt "karşılandı" olur. Takvim yalnız hafta içi 09–18'i sayar |
| Aday | can | `/crm?type=lead` | Kemal Toprak ve Seda Güneş; adayı dönüştürme |
| B2B satış hattı | deniz | `/sales/b2b`, `/sales/b2b/quotes` | Aşamalarda fırsatlar; "Boğaziçi Enerji" teklifi |
| İskonto onayı | can → mert | teklif sayfası, `/approvals` | Sınırı aşan iskonto onaya düşer |
| Hedefler | can | `/targets` | Aylık 500.000 TL kazanılan tutar hedefi |
| B2C siparişler | elif | `/sales/b2c`, `/sales/b2c/customers` | Beş aşamada beş sipariş; teslim edilen siparişte iade |
| Rıza kaydı | zeynep | bir B2C müşterinin sayfası | E-posta ve telefon izni; Murat Şen'de geri çekilmiş |
| Kampanya ve kupon | ayse | `/sales/b2c/campaigns` | "Kış indirimi", `KIS10` kuponu |
| Ürünler | ayse | `/products` | İki fiyat listesi, adet indirimi |
| İçe aktarma | ayse | `/crm/import` | CSV yükleme, alan eşleme, deneme çalıştırması |

### Çağrı merkezi
| Ne | Kiminle | Nerede | Ne görmelisiniz |
|---|---|---|---|
| Gelen arama | tuba | `pnpm demo:call` | Ekran açma, Nalan Güler'in kaydı, sonuç kodu |
| Arama geçmişi ve geri arama | tuba | `/calls`, `/calls/callbacks` | Görüşmeler, sonuç adları, geri arama listesi |
| Canlı pano | burak | `/wallboard` | Kuyruk, temsilci durumları |
| Dialer ve kalite | burak | `/dialer`, `/qa` | Kampanya listesi, görüşme değerlendirme |
| Arama saatleri ve sonuçlar | ayse | `/settings/telephony` | Gün ve saat aralığı; sonuç ekle, zorunlu not ve ardından görev seç |

### Yönetici ve raporlar
| Ne | Kiminle | Nerede | Ne görmelisiniz |
|---|---|---|---|
| Yönetici paneli | burak | `/manager` | Ekip yükü, gecikenler; devir |
| Raporlar | selin | `/reports`, `/reports/builder` | Hazır raporlar, kendi raporunuz, zamanlanmış gönderim |
| Dışa aktarma politikası | ayse | `/settings/exports` | Hangi rolün dosya alacağı, satır sınırı, filigran |
| AI asistan | ayse | `/ai` | Günün özeti ve soru-yanıt. Model kurulmadıysa yedek yanıtlar gelir; model ile deneme için `pnpm demo:ai` |

### Yönetim (ayse)
| Ne | Nerede | Ne görmelisiniz |
|---|---|---|
| Üyeler | `/settings/members` | Rol ve segment değiştirme, devre dışı bırakma, davet |
| Ekipler | `/settings/teams` | Dört ekip ve yöneticileri |
| Modüller | `/settings/modules` | Bir modülü kapatınca ekranı tamamen kaybolur |
| İş akışları, alanlar, roller | `/settings/workflows`, `/settings/fields`, `/settings/roles` | Durum ve geçişler, özel alan, izin matrisi |
| Otomasyon ve SLA | `/settings/automation`, `/settings/sla` | "SLA ihlalinde yöneticiye bildir" kuralı, mesai takvimi |
| Veri ve silme | `/settings/data` | Saklama süreleri |
| Yapılandırma geçmişi | `/settings/history` | Her ayar değişikliği, kim ve ne zaman |
| Marka | `/settings/brand` | Logo ve renk |

AI asistan demosu ayrıdır: [`docs/ai/demo.md`](../ai/demo.md) (`pnpm demo:ai`).
