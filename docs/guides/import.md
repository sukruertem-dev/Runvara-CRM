# İçe aktarma kılavuzu (kişi, firma, aday)

CRM → (Kişiler, Firmalar ya da Adaylar) → **İçe aktar**. Tasarım: `docs/p11-plan.md` §3.

## Dosya
- Biçim: CSV ya da Excel (XLSX). CSV ayırıcısı otomatik bulunur: virgül, noktalı virgül (Türkçe Excel) ya da sekme.
- Boyut: en çok 20 MB ve 100 000 satır.
- İlk satır başlıktır. Excel dosyasında yalnızca ilk sayfa okunur.
- Türkçe karakterler için CSV'yi UTF-8 kaydedin. Excel'de "CSV UTF-8" seçeneğini kullanın.

## Sütunlar
Başlıklar Türkçe ya da İngilizce adlarından tanınır ve alan eşlemesi önerilir. Öneriyi ekranda değiştirebilir ya da sütunu "Aktarılmasın" yapabilirsiniz.

| Alan | Tanınan başlıklar (örnek) | Kişi | Firma | Aday |
|---|---|---|---|---|
| Ad | Ad, İsim, First name | ● | | ● |
| Soyad | Soyad, Last name | ● | | ● |
| Firma adı | Firma adı, Şirket adı, Company name | | ● | |
| Firma | Firma, Şirket, Company | | | ● |
| Unvan | Unvan, Görev, Title | ● | | ● |
| E-posta | E-posta, Email, Mail | ● | ● | ● |
| Telefon | Telefon, Tel, GSM, Cep | ● | ● | ● |
| Segment(ler) | Segment (`b2b`, `b2c`, `kurumsal`, `bireysel`; kişi ve firmada ikisi birden: `b2b,b2c`) | ● | ● | ● (tek) |
| Sahip | Sahip, Sorumlu, Owner: üyenin e-postası | ● | ● | ● |
| Alan adı, Web sitesi, Sektör | Alan adı, Web, Sektör | | ● | |
| Kaynak | Kaynak, Source | | | ● |
| Açıklama | Açıklama, Not, Notes | ● | ● | ● |
| Özel alan | `custom.<anahtar>` olarak eşlenir | ● | ● | ● |

- Segment sütunu yoksa çalıştığınız segmentler kullanılır; adayda bunların ilki.
- Sahip sütunu yoksa sahip sizsiniz.

Örnek (`;` ayırıcılı):

```text
Ad;Soyad;E-posta;Telefon;Segment;Sahip
Ayşe;Yılmaz;ayse@ornek.com.tr;0532 111 22 33;b2b;deniz@firma.com.tr
```

## Mükerrer kayıtlar
- **Atla:** aynı e-posta ya da telefon görebildiğiniz bir kayıtta varsa satır atlanır. Firmada alan adı ya da ad karşılaştırılır. Dosyanın içinde tekrar eden satırlar da atlanır.
- **Güncelle:** var olan kaydın alanları dosyadaki değerlerle güncellenir. İletişim bilgileri ve segment değişmez. Güncelleme yetkiniz yoksa satır hata olur.
- **Yine de oluştur:** mükerrer denetimi yapılmaz.

## Adımlar
1. **Kuru çalıştırma:** her satır denetlenir, hiçbir şey yazılmaz. Sonuçta kaç kaydın oluşturulacağı, atlanacağı ve hangilerinin hatalı olduğu görünür.
2. **Aktarım:** arka planda 500 satırlık parçalarla yürür. İlerleme anlık güncellenir; sayfadan ayrılabilirsiniz.
   - Her satır kayıt API'sinden ve sizin yetkinizle yazılır. Doğrulama, segment, sahip, kota, zaman çizelgesi ve olaylar uygulanır.
   - Sunucu yeniden başlarsa iş kaldığı parçadan devam eder.
3. **Hatalı satırlar:** "Hatalı satırlar (CSV)" dosyasında satır numarası (başlık 1. satırdır), alan ve ileti bulunur. Dosyayı düzeltip yalnızca bu satırları yeniden aktarabilirsiniz.

İçe aktarılan dosyalar saklama süresi dolunca silinir (Ayarlar → Veri ve silme → **Saklama süreleri**, varsayılan 30 gün).
