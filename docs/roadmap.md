# Bilinen sınırlar ve yol haritası (1.0.0)

Kararların gerekçeleri `docs/assumptions.md` (B numaraları) ve `docs/adr/` içindedir. Sıra öneridir; öncelik ürün sahibinindir.

## Önce yapılması önerilenler
| Sınır | Bugünkü yol | Yapılacak |
|---|---|---|
| Kişinin rolünü ve segmentini değiştirme ekranı yok | `PUT /v1/users/{id}/roles` ve `/segments` | Üyeler ekranı |
| Tekrarlayan görev serisi ekrandan kurulamıyor | `POST /v1/task-series` | Görev formunda tekrar alanı |
| Sonuç kodu, arama saati, rapor dışa aktarma ve saklama süresi ayarlarının ekranı yok | Yapılandırma API'si ya da paketi | Ayar ekranları |
| SLA durumu kayıt ekranında gösterilmiyor | Ana sayfadaki SLA kartı, bildirim ve rapor | Talep kaydında kalan süre rozeti |

## Çağrı merkezi
- Yerel sağlayıcılar (Netgsm, Verimor) için hazır uyarlayıcı yok; [webhook sözleşmesine](integrations/webhook-pbx.md) çeviren bir katman gerekir (B127).
- Asterisk'te temsilci durum senkronu ve CDR çekme yok; CDR Data Servisi ile gelir (B138).
- Görüşme metne dökülmüyor (A21). Kestirimli arama yok (B158).

## Satış
- Kampanya iletisi yalnız e-posta ile gider; SMS ve WhatsApp sağlayıcısı bağlı değil.
- Kampanya indirimi ve iade limiti kur çevirmez.
- Müşteriye giden hazır iletiler yalnız Türkçedir (B113, B123).
- Kişiler birleşince kapanan kaydın izinleri taşınmaz (B112).

## AI asistan
- Yanıt denetlendikten sonra bütün olarak gösterilir; harf harf akmaz (B180).
- Rapor çıktısı Markdown ve PDF'tir, DOCX yok (B174).
- Yerel CPU ile yanıt süresi uzundur; donanım önerisi `docs/ai/sizing.md` içindedir.

## Platform
- Güvenlik politikası sıkılaşınca açık oturum erişim belirtecinin ömrü kadar sürebilir (B76).
- Redis kesintisinde kullanım sayaçları eksik kalabilir (ADR-0029).
- Çağrı kayıtları kiracı anahtarı dönünce yeniden şifrelenmez; eski sürümle okunur (B189).
- Yeni kurulumda ilk büyük yüklemeden sonra listeler, PostgreSQL istatistikleri oluşana kadar (yaklaşık bir dakika) yavaş olabilir. Beklemek istemezseniz `ANALYZE` çalıştırın.
- GraphQL yoktur (B14).
- Açık güvenlik maddeleri: [sızma testi raporu](security/pentest-report.md).

## Yayın öncesi ürün sahibinin işleri
- [Uyum listesindeki](security/compliance-checklist.md) ve [AI hukuk listesindeki](ai/legal-checklist.md) danışman maddeleri.
- Flexa adı için marka ve alan adı araştırması (R-21).
- İYS kaydı ve entegrasyon kararı.
- `restore-check.sh` betiğinin gerçek sunucuda ilk çalıştırması.
