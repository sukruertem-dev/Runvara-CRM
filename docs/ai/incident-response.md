# Olay müdahalesi — AI asistanı

## Anahtarlar
| Kapsam | Nasıl | Etki |
|---|---|---|
| Platform | Operatör: `POST /v1/operator/ai/kill-switch {enabled:false}` | Bütün tenant'larda anlatı durur; yanıtlar rakamlarla döner. Denetlenir. |
| Tenant | Admin: **Ayarlar → AI asistanı → Asistanı durdur** | Yalnızca o çalışma alanı. Denetlenir. |
| Özellik | Admin: özellik listesinden çıkarma | Yalnızca o özellik |
| Modül | Admin: modülü kapatma | API 404, menü yok, zamanlanmış işler çalışmaz; veri korunur |

## Model hatası (yanlış, uydurma ya da kötü yanıtlar)
1. **Belirti:** kullanım kaydında `rejected` ve `fallback` oranı yükselir. Geri bildirimde "yararlı değil" sayısı artar.
2. Çıktı denetimi yanlış sayıyı, uydurma kaynağı, bağlantıyı, talimat yankısını ve yabancı yazıyı zaten reddeder: kullanıcı yalnızca rakamları görür.
3. **Neden:** `ai_requests.reason` alanında görünür (`free_number`, `unknown_source`, `instruction_echo`, `wrong_language`, `timeout` …).
4. **Müdahale:**
   - gerekirse platform anahtarıyla durdurun;
   - eski modele dönün (`model-change-runbook.md` §5);
   - yeni modeli eval kapısından geçirmeden varsayılan yapmayın.

## Sızıntı şüphesi
1. **Hemen durdurun:** ilgili tenant'ı ya da platformu kill switch ile durdurun.
2. **Kapsam:** `ai_requests` kim, ne zaman, hangi özellik ve kaç kaynak kullandığını gösterir. Metin yoktur; içerik yeniden üretilmez.
3. **Kontrol:**
   - kişinin yetki özeti (`authz_hash`) ve rol, segment ya da politika değişiklikleri denetim kaydında;
   - başkası hakkındaki raporlar şeffaflık günlüğünde.
4. **Test:** sızıntı testlerini (`ai-leak.int.test.ts`, `ai-redteam.int.test.ts`) olayı yeniden üreten bir senaryoyla genişletin. Düzeltme bu testle birleşir.
5. **Bildirim:** KVKK kapsamında veri sorumlusu (tenant) bilgilendirilir; süreler hukuk birimiyle belirlenir.

## Kota ve maliyet
- **Kota dolunca:** tenant'ın aylık kotası dolunca yanıtlar `quota` nedeniyle anlatısız döner.
- **Hız sınırı:** kişi başına dakikalık sınır `AI_USER_RPM` ile ayarlanır.
- **Sabah yoğunluğu:** işler 10 dakikaya yayılır. Tenant başına eşzamanlılık `AI_TENANT_CONCURRENCY` ile sınırlanır.
