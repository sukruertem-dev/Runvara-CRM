# Veri uyumu kontrol listesi (G10)

> Hukuk danışmanının gözden geçirmesi içindir; hukuki görüş değildir. AI asistanına özgü liste: `docs/ai/legal-checklist.md`.

## KVKK ve GDPR
- [x] **Kişinin erişim hakkı:** `GET /v1/me/data-export` (denetlenir).
- [x] **Müşteri verisi:** dışa aktarma ve anonimleştirme (KVKK ekranı, denetlenir).
- [x] **Üye silme** (B143, B176):
  - kayıtlar devredilir;
  - kişisel veri anonimleştirilir;
  - AI verisi silinir.
- [x] **Tenant dışa aktarma ve silme:** bekleme süresi ve kalıcı silme (TEN-05).
- [x] **Saklama süreleri:** okunmuş bildirim, içe aktarma dosyası, soru geçmişi, Data Servisi erişim kaydı.
- [ ] Saklama sürelerinin ölçülülüğü (danışman).
- [ ] Veri işleme envanteri (VERBİS) ve aydınlatma metinleri (tenant sorumluluğu; şablon gerekir).
- [ ] Yurt dışına aktarım: barındırma yeri, AI dış sağlayıcı (varsayılan kapalı).

## Rıza ve iletişim izinleri
- [x] Kanal başına rıza kaydı ve kaynağı (B2C, `consent`); kampanya ve dialer gönderiminden hemen önce denetlenir.
- [x] Aranmayacaklar listesi ve arama saatleri (dialer).
- [ ] İYS (İleti Yönetim Sistemi) entegrasyon noktası: rıza kaydı dışa aktarılabilir; doğrudan entegrasyon kapsam dışı (danışman ve iş kararı).

## Çağrı kaydı
- [x] Kayıt saklama süresi politikası ve süresi dolanların silinmesi (`recordings-sweep`).
- [x] Kayıt dinleme yetkisi ve politikası (`recording_listen_*`); dinleme denetlenir.
- [x] Kayıtlar kiracı DEK'iyle şifreli saklanır.
- [ ] Kayıt anonsu metni (santral tarafı) ve yasal dayanak (danışman).

## Güvenlik
- [x] Şifreleme: bekleyen veri (sırlar ve kayıtlar DEK ile), aktarımda TLS (üretim), KEK döndürme.
- [x] Erişim kayıtları: audit log, operatör eylemleri, destek erişimi (TEN-08).
- [ ] Veri ihlali bildirim süreci (72 saat) ve sorumlular (danışman ve operasyon; P13c runbook'u).
