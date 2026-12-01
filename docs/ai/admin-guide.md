# Admin kılavuzu — AI asistanı

## Açma
1. **Ayarlar → Modüller:** "AI özet ve rapor asistanı" modülünü açın. Kurumsal planda vardır; diğer planlarda ek modüldür.
2. **Ayarlar → AI asistanı:** "Asistanı aç" düğmesine basın. Modül açık olsa da asistan, siz açana kadar kapalıdır (B161).
3. Açık özellikleri seçin: günlük özet, kişi raporu, akıllı sorgu, kayıt özeti.

## Ayarlar (`ai_assistant.settings`)
| Ayar | Varsayılan | Not |
|---|---|---|
| Yanıt dili | Kişinin arayüz dili | Türkçe ya da İngilizce sabitlenebilir |
| Aylık token sınırı | Planın sınırı | Planın altında bir tavan koyar |
| Platform dışındaki model | Kapalı | Açılırsa veri dış sağlayıcıya gider; önce hukuk birimine danışın |
| Kişi bazlı raporlar | Açık | Kapalıyken yalnızca herkesin kendi raporu üretilir |
| En uzun dönem | 92 gün | Kendi raporu için de geçerlidir |
| İzinli kapsamlar | Dördü de | Görevler, notlar, satış, çağrılar |
| Soru geçmişi | 30 gün | Günlük iş süresi dolanı siler |

Her değişiklik sürümlenir ve denetim kaydına yazılır. **Ayarlar → Geçmiş** ekranından geri alınabilir.

## Durdurma (kill switch)
**Ayarlar → AI asistanı → Asistanı durdur.** Asistan bu çalışma alanında hemen durur. Yanıtlar yalnızca rapor motorunun rakamlarıyla döner; zamanlanmış özetler üretilmez. İşlem denetim kaydına yazılır. Platform genelinde durdurma operatöre aittir (`/v1/operator/ai/kill-switch`).

## Terim sözlüğü
Çalışma alanının terimleri (aşama adları, iç kısaltmalar) istemlere veri olarak girer. En çok 200 terim tanımlanabilir.

## Kullanım kaydı ve geri bildirim
- **Kayıt yalnızca üst veridir:** kim, hangi özellik, sonuç (anlatılı ya da nedenli), token, süre. İstem ve yanıt metni hiçbir yerde saklanmaz.
- **Geri bildirim** özellik başına beğeni ve beğenmeme toplamı olarak görünür. Kişilerin notları gösterilmez.
- **Yönetici** yalnızca kendi ekiplerinin kaydını görür.

## Üye silme (KVKK)
Bir üye silindiğinde AI verisi de silinir:
- özetleri;
- ürettiği ve hakkındaki raporlar;
- kayıtlı raporları;
- soruları ve geri bildirimi;
- hakkındaki şeffaflık kayıtları.

Üst veri, denetim kaydı gibi takma kimlikle kalır (B176).
