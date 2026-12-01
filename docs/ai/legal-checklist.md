# Hukuk ve uyum gözden geçirme listesi — AI asistanı

> Bu liste hukuk danışmanının gözden geçirmesi içindir; hukuki görüş değildir. Her madde danışmanla doğrulanır (prompt 11.6, AIG-12).

## Gözden geçirilecekler
- [ ] **Çalışan verisinin işlenmesi:** kişi bazlı rapor, çalışanın iş verisinden (görev, not, satış, çağrı) üretilir.
  - Hukuki dayanak ve amaç sınırlaması belirlenmeli: performans değerlendirmesinde tek başına kullanılmamalı.
  - Varsayılanlar: Admin kişi raporunu kapatabilir (`personReportsEnabled`); dönem ve kapsam sınırlanabilir.
- [ ] **Şeffaflık:**
  - başkası hakkında üretilen her rapor çalışanın "Benim hakkımda" ekranında görünür (kim, ne zaman, dönem, kapsam);
  - çalışan içeriği göremez: içeriğe erişim hakkının nasıl karşılanacağı belirlenmeli.
- [ ] **Bilgilendirme metni:** aşağıdaki şablon tenant'a sunulur; tenant kendi metnine uyarlar.
- [ ] **Saklama süreleri:**
  - özet ve rapor sürümleri: üye silinene ya da tenant silinene kadar;
  - soru geçmişi: 30 gün (ayarlanabilir);
  - istek üst verisi: tenant silinene kadar.

  Sürelerin ölçülülüğü değerlendirilmeli.
- [ ] **Dış sağlayıcı:**
  - varsayılan kapalıdır;
  - açılırsa veri yurt dışına aktarılabilir;
  - onay akışı (`externalConsent`), sözleşme ve aktarım dayanağı gözden geçirilmeli.
- [ ] **Özel nitelikli veri:** notlarda sağlık ya da benzeri veri bulunabilir.
  - Maskeleme e-posta, telefon ve TC kimlik numarasını kapsar; diğerleri kapsamaz.
  - Kullanıcı yönlendirmesi ve not yazma kuralları değerlendirilmeli.
- [ ] **Silme hakkı:** üye silindiğinde AI verisi silinir (B176). İstek üst verisi takma kimlikle kalır: dayanak değerlendirilmeli.
- [ ] **Model lisansı:** varsayılan model Apache 2.0 (ADR-0025). Lisans kaydı operatör ekranında tutulur.

## Çalışan bilgilendirme metni şablonu (AIG-12)
> **[Şirket adı] — Yapay zekâ destekli özet ve rapor asistanı hakkında bilgilendirme**
>
> İş uygulamamızda yapay zekâ destekli bir asistan kullanılmaktadır. Asistan, görme yetkiniz olan iş kayıtlarından (görevler, notlar, satış ve çağrı kayıtları) sizin için günlük özet ve istediğinizde rapor hazırlar. Yöneticiniz, [şirket politikası] çerçevesinde, ekibindeki çalışanlar hakkında iş verilerine dayalı rapor hazırlatabilir. Böyle bir rapor hazırlandığında, raporu kimin, ne zaman, hangi dönem ve kapsam için hazırladığını "Benim hakkımda" ekranında görebilirsiniz. Özel olarak işaretlediğiniz notlar başkasının hazırlattığı raporlara girmez.
>
> Rakamlar sistemin raporlama altyapısından gelir; metin yapay zekâ tarafından yazılır ve öyle etiketlenir. Asistanın çıktıları tek başına değerlendirme ya da karar dayanağı olarak kullanılmaz.
>
> Veriler [barındırma yeri] içinde işlenir ve [dış sağlayıcı kullanılıyorsa: …]. Saklama süreleri: [özet ve raporlar …], [soru geçmişi … gün]. Haklarınız ve başvuru yolu için: [iletişim].
