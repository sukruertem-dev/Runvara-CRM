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
- Temiz başlangıç: `docker compose --profile demo down -v` yerel veritabanını **tamamen siler**, ardından `pnpm demo`.

## Çalışma alanları
| Alan | Satış modu | Modüller | Ne gösterir |
|---|---|---|---|
| Flexa Karma (`flexa-karma`) | B2B ve B2C | CRM, B2B, B2C, satış takibi, çağrı merkezi, otomasyon/SLA, gelişmiş raporlar | Matris B'nin on kişisi ve segment ayrımı |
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

AI asistan demosu ayrıdır: [`docs/ai/demo.md`](../ai/demo.md) (`pnpm demo:ai`).
