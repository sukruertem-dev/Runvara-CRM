# Rapor kılavuzu

Menü → **Raporlar** (`reporting_advanced` modülü). Tasarım: `docs/p11-plan.md` §7–14, okuma modeli: ADR-0028.

## Kim neyi görür
Her rapor, onu açan kişinin yetkisiyle hesaplanır. Toplamlar ve grafikler de buna dahildir.

| Rol | Rapor kapsamı |
|---|---|
| Admin | Tüm çalışma alanı (segmentleri dahilinde) |
| Yönetici | Kendisi, ekip üyeleri ve yönettiği ekipler |
| Satış temsilcisi, çağrı temsilcisi | Yalnızca kendi kayıtları |
| Analist | Tüm çalışma alanı, salt okunur |

- Kayıt kapsamı da ayrıca uygulanır: paylaşım, hiyerarşi ve segment. Kişinin göremediği bir kayıt hiçbir sayıya girmez.
- Gizli alan (alan düzeyi güvenlik) rapordan da kaybolur. Örnek: fırsat tutarı gizliyse tutar ölçüleri listelenmez.
- Raporun "sahibi" veri kümesine göre değişir:
  - görevde atanan (yoksa sahip);
  - fırsat ve talepte sahip;
  - sipariş ve iadede müşterinin sahibi;
  - çağrıda temsilci.

## Hazır raporlar
Açık modüllere ve segmentlerinize göre listelenir:
- B2B raporları B2B segmentiyle görünür.
- B2C raporları B2C segmentiyle görünür.
- Çağrı raporları çağrı merkezi açıkken görünür.
- Segment karşılaştırma, iki segmentle birlikte satış yapan çalışma alanında, iki segmenti de olan kişiye görünür.

Dönem seçilebilir: son 7/30/90 gün, bu ay, geçen ay, bu çeyrek, bu yıl ya da özel aralık (en çok 400 gün). Günler çalışma alanının saat dilimine göre sayılır.

- "Şu anki durum" raporları (ekip iş yükü, pipeline değeri, aktivite uyumu) döneme bağlı değildir.

## Tanımlar
| Ölçü | Tanım |
|---|---|
| Ortalama çözüm | Kapanan kaydın açılıştan kapanışa geçen süresi |
| SLA uyumu | Süresi içinde karşılanan SLA saatleri / biten (karşılanan + aşılan) saatler |
| Kazanma oranı | Kazanılan / kapanan fırsat. Kazanılmış sayılan: olasılığı sıfırdan büyük kapanış aşaması |
| Döngü süresi | Kazanılan fırsatın açılıştan kapanışa geçen gün sayısı |
| Pipeline değeri, ağırlıklı değer | Açık fırsatların tutarı; ağırlıklı değerde tutar × olasılık |
| AOV | İptal edilmemiş siparişlerin cirosu / sayısı |
| Tekrar satın alma oranı | Müşterinin ilk siparişi olmayan siparişlerin payı |
| İade oranı | Onaylanmış iadesi olan siparişlerin payı |
| AHT | Konuşma + bekletme + çağrı sonrası işlem (bitişten sonuç koduna kadar) |
| ASA | Gelen cevaplı çağrıda çalmadan cevaba geçen süre |
| Terk | Gelen, cevaplanmamış ve bitmiş çağrı; oran gelen bitmiş çağrılara göre |
| Hizmet seviyesi | Gelen bitmiş çağrılardan 20 saniye içinde cevaplananların payı (B146) |
| İlk temasta çözüm | Cevaplanan gelen çağrıdan sonra aynı numaradan 72 saat içinde yeni gelen çağrı olmaması |
| İletişim oranı | Giden bitmiş çağrılardan cevaplananların payı |
| Aramadan satışa | Cevaplanan çağrının bağlı kişi ya da firmasında 7 gün içinde sipariş veya kazanılan fırsat |
| Forecast ve gerçekleşme | Ayın ilk forecast anlık görüntüsü ile ay içinde kazanılan tutar |

- **Para:** tutarlar çalışma alanı para birimine, işlem gününün kuruyla çevrilir. Açık fırsatlarda bugünün kuru kullanılır.
  - Kuru tanımlı olmayan kayıtlar tutarlara girmez. Raporda kaç kayıt olduğu yazılır.
  - Kurlar Ürünler → Döviz kurları ekranında girilir.

## Rapor oluşturucu
`reports.builder.use` izni gerekir (A20 ile aynı kapsam).
1. Veri kümesini seçin: görevler, talepler, fırsatlar, siparişler, iadeler ya da çağrılar.
2. En çok 6 ölçü seçin.
3. En çok iki gruplama seçin. Tarih alanında gün, hafta ya da ay seçilir.
4. Dönemin uygulanacağı tarihi seçin. Örnek: kazanma oranı için "Kapanış".
5. İsterseniz RQL filtresi yazın; liste filtreleriyle aynı dildir. Örnek: `statusCategory != "closed" AND priority >= 3`. Hatalı filtrede konum gösterilir.
6. **Çalıştır**. En çok 500 satır listelenir; toplamlar her satırı kapsar.

## Kaydetme ve paylaşma
- **Kaydet:** ad, açıklama ve görünürlük seçilir.
  - "Yalnızca ben": rapor yalnızca sizin listenizde görünür.
  - "Rapor görebilen herkes": tanım herkesle paylaşılır. Herkes raporu kendi verisiyle görür; sizin verinizi değil.
- Raporu yalnızca sahibi ya da Admin değiştirir veya siler.

## Zamanlanmış e-posta
`reports.schedule.manage` izni gerekir; Analist zamanlayamaz.
- Sıklık: her gün, her hafta (gün seçilir) ya da her ay (ayın 1–28. günü). Saat ve saat dilimi seçilir.
- En çok 20 alıcı seçilebilir.
- **Her alıcı raporu kendi yetkisiyle alır.** Yöneticinin raporu temsilciye giderse temsilci yalnızca kendi kayıtlarını görür.
- Rapor yetkisi olmayan, üyeliği bitmiş ya da raporu göremeyen alıcı atlanır. Nedeni "Son gönderimler" listesinde yazar.
- İçerik:
  - **Özet:** bölüm başına ilk 10 satır.
  - **Özet ve CSV:** filigranlı CSV yalnızca dışa aktarma izni olan alıcıya eklenir. Diğerleri yalnızca özeti ve nedenini görür.

## Dışa aktarma politikası
Ayarlar → Yapılandırma → **Rapor dışa aktarma** (`reporting.export_policy`).

| Alan | Varsayılan | Anlamı |
|---|---|---|
| Yönetici ve Analist dışa aktarabilir (`enabled`) | kapalı | Admin her zaman aktarır |
| Bir dosyadaki en çok satır (`maxRows`) | 10 000 | Admin için de geçerlidir |
| Filigran (`watermark`) | açık | Dosyanın ilk satırına çalışma alanı, dışa aktaran (ad, e-posta), zaman ve "Gizli" yazılır |

- Politika hem rapor dışa aktarmaya hem liste dışa aktarmaya (görev ve CRM listeleri) uygulanır.
- Satır sınırını aşan rapor reddedilir. Liste dışa aktarma sınırda durur.
- Her dışa aktarma denetim kaydına yazılır. Reddedilen her deneme de nedeniyle birlikte kaydedilir: `report.export_denied` (izin yok, politika kapalı, satır sınırı).

## Veri ne kadar güncel
- Dar kapsamlı raporlar ve filtreli sorgular canlı hesaplanır.
- Geniş kapsamlı (Admin, Analist), filtresiz ve günlük toplanabilen raporlar özet tablodan okunur.
  - Özet tablo 15 dakikada bir yenilenir. Raporun altında "özet tablo, güncelleme …" yazar.
- Aynı rapor 2 dakika içinde yeniden istenirse önbellekten gelir ("önbellekten").
- Bir çalışma alanında aynı anda en çok 3 rapor hesaplanır. Fazlası birkaç saniye sonra yeniden denenmelidir (429).
