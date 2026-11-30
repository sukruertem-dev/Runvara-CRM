# Dialer kampanyaları ve kalite kılavuzu (P11d)

Ayrıntılı kurallar `docs/p11-plan.md` §24–28'dedir.

## Kampanyalar (`/dialer`)
- **Kim:** Admin her kampanyayı, Yönetici kendi ekibinin listesiyle ve ekibinin temsilcileriyle kampanya kurar (A34). Kampanyada arayan temsilcinin dahili numarası olmalıdır.
- **Kurulum:** arama listesi, kip (önizlemeli ya da ilerlemeli), temsilciler, en çok deneme ve yeniden deneme dakikaları. Kampanya formundaki başlangıç değerleri tenant ayarı `dialer.retry_rules`'tan gelir (yapılandırma API'si ya da yapılandırma paketiyle değiştirilir); her kampanya kendi değerini taşıyabilir.
- **Başlatma:** listenin aranabilir kişileri kuyruğa alınır (telefonu olan, aranmayacaklar listesinde olmayan, B2C'de telefon rızası olan). Duraklatılan kampanya sürdürülünce listeye o arada eklenen kişiler de kuyruğa girer.
- **Önizlemeli kip:** temsilci **Kampanyalarım** sekmesinde "Sıradaki kişi"ye basar. Kişinin adı, numarası, açık işleri ve son aramaları görünür. Kişi 10 dakika ona ayrılır; temsilci **Ara** ya da **Atla** der.
- **İlerlemeli kip:** durumu "Hazır" olan ve görüşmede olmayan her temsilci için sıradaki kişi dakikada bir otomatik aranır. Temsilci başına aynı anda tek çağrı açılır.
- **Her aramadan hemen önce:**
  - Numara aranmayacaklar listesine girdiyse arama yapılmaz, kişi kampanyadan çıkar.
  - B2C kişinin telefon rızası geri alındıysa arama yapılmaz, kişi kampanyadan çıkar.
  - Arama saatleri dışındaysa (tenant saat dilimi) arama yapılmaz, kişi bekler.
  - Bu denetimden geçmeyen arama santrale hiç gitmez; nedeni denetim kaydına yazılır.
- **Sonuçlar:**
  - Cevaplanan çağrı kişiyi tamamlar.
  - Meşgul, cevapsız ya da başarısız çağrı kuralın dakikası kadar sonra yeniden denenir. Deneme sınırı dolunca kişi başarısız sayılır.
  - Kuyrukta kimse kalmayınca kampanya biter.
- **Rapor:** kampanya kartında tamamlanan, bekleyen, başarısız ve atlanan sayıları (nedene göre), iletişim oranı ve temsilci başına çağrı.

## Kalite (`/qa`)
- **Formlar** (Admin): bölümler ve ölçütler. Ölçüt alanları:
  - ağırlık;
  - tür: ölçek (0–N) ya da evet/hayır;
  - "kritik" bayrağı.
  - Form değişince yeni sürüm oluşur; puanlanmış değerlendirme eski sürümle kalır.
- **Örnek seç:** formu, tarih aralığını, temsilci başına çağrı sayısını ve en kısa konuşma süresini seçin.
  - Kapsamınızdaki temsilcilerin cevaplanmış çağrılarından rastgele seçilir. Yönetici yalnızca ekibini örnekler.
  - Aynı formla daha önce değerlendirilen çağrı yeniden seçilmez.
- **Puanlama:** her ölçüt cevaplanmalıdır.
  - Puan, ağırlıklı ortalamanın yüzdesidir. Kritik bir ölçüt 0 ya da "hayır" alırsa puan 0 olur.
  - Koçluk notunda @ ile kişi anabilirsiniz; yalnızca değerlendirmeyi görebilen kişiler listelenir.
- **Temsilci:** puanlanan değerlendirmesi **Sonuçlarım** sekmesine düşer ve bildirim alır. Okuyup onaylar, isterse yanıt yazar; değerlendiren bildirim alır.
- **Özet:** temsilci başına değerlendirme sayısı, ortalama puan ve kritik hata sayısı.
