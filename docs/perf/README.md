# Performans ve yük ölçümleri

Her tablo bir test tarafından üretilir. Testler Testcontainers'ta PostgreSQL 18 ve Redis 7 kurar, veriyi doğrudan SQL ile tohumlar ve API'yi süreç içinde (Fastify inject) ölçer. Kimlik doğrulama, tenant guard, RLS, yetki predicate'i ve JSON serileştirme ölçüme dahildir; ağ gecikmesi dahil değildir.

```text
pnpm --filter @flexa/api test:perf                     # hepsi (yaklaşık 30–40 dk)
pnpm --filter @flexa/api test:perf crm-scale           # tek dosya
PERF_ONLY='^Temsilci' pnpm --filter @flexa/api test:perf crm-scale   # senaryoları süz (CRM ölçeği)
```

CI'da `perf` iş akışı her gece ve elle tetiklenerek koşar; bir bütçe aşılırsa iş kırılır ve üretilen tablolar artifact olarak 30 gün saklanır.

| Ölçüm | Veri | Hedef | Rapor |
|---|---|---|---|
| Görev listesi | 10 bin görev | p95 < 200 ms | [p2-task-list.md](p2-task-list.md) |
| B2C sipariş listesi | 100 bin sipariş, 5 bin müşteri | p95 < 200 ms | [p9-b2c-orders.md](p9-b2c-orders.md) |
| Data Servisi araması | 100 bin kişi | p95 < 150 ms | [p10-dataservice-lookup.md](p10-dataservice-lookup.md) |
| CSV içe aktarma | 50 bin satır | arka planda tamamlanır, hatalı satırlar raporlanır | [p11-import.md](p11-import.md) |
| Raporlar ve operasyon listesine etkisi | 100 bin görev, 30 bin fırsat | rapor p95 < 1,5 sn, özet p95 < 300 ms | [p11-reports.md](p11-reports.md) |
| Genel arama | 100 bin kişi, 100 bin görev | p95 < 300 ms | [p11-search.md](p11-search.md) |
| **CRM ölçeği** | 500 kişi, 20 bin firma, 20 bin fırsat, 100 bin görev | listeler p95 < 200 ms, yönetici paneli p95 < 1 sn | [p13-crm-scale.md](p13-crm-scale.md) |
| **Çağrı olay yükü** | 250 eşzamanlı çağrı, komşu kiracı | komşunun olay kabulü p95 < 250 ms; kayıp ve tekrar yok | [p13-telephony-load.md](p13-telephony-load.md) |
| AI sabah yükü | özet dağıtımı | `docs/ai/load.md` | [../ai/load.md](../ai/load.md) |
| İş akışı döngü denetimi | 100 bin kenar | < 1 sn | `pnpm --filter @flexa/workflow test:perf` |

Bildirim teslim gecikmesi (p95 < 2 sn) CI'daki e2e işinde gerçek yığın üzerinde ölçülür (`notification-latency`).

## P13b bulguları

- **Kapsamlı kullanıcıların listeleri.** 100 bin görevde yönetici ve temsilcinin görev listesi p95 450–670 ms idi:
  - Neden: yetki predicate'i tek bir OR olduğu için planlayıcı listenin sıralama indeksini yürüyor ve her satırı bütün terimlere karşı deniyordu. 200 görevi olan temsilci için bu 25 bin satır demekti; fırsat ve firma üst kaydı kolları da her istekte tam tarama yapıyordu.
  - Düzeltme: listeler artık görünür kimlikleri her terim kendi indeksiyle seçerek birleştiriyor (`visibleIds`, `t.id IN (… UNION ALL …)`). Paylaşım kuralı ölçütleri süzgeç olarak kalıyor.
  - Sonuç: yönetici 74 ms, temsilci 40 ms. Bütün görevleri bir kuralla gören temsilci 37–52 ms.
- **Çağrı olaylarında komşu etkisi.** A kiracısının 20 eşzamanlı çağrısı altında B'nin olay kabulü p95 417 ms idi:
  - Neden: A bağlantı havuzunun tamamını tutuyordu ve her olay sağlayıcı satırını güncelliyordu.
  - Düzeltme: kiracı başına eşzamanlılık sınırı (`TELEPHONY_TENANT_CONCURRENCY`, varsayılan 4). `last_event_at` en çok 5 saniyede bir yazılıyor.
  - Sonuç: B'nin p95'i 85 ms. A'nın hacmi de 43 olay/sn'den 66 olay/sn'ye çıktı.
- **Yabancı anahtar indeksleri.** Büyüyen tablolardaki 37 yabancı anahtara indeks eklendi (`0038_foreign_key_indexes.sql`). Kuralı `packages/db/test/foreign-key-indexes.int.test.ts` korur.
