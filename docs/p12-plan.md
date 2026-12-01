# P12 — AI asistanı (G11 → G12 → G13) · uygulama planı

> 2026-11-30. Kaynak: prompt Bölüm 11. Bağlayıcı karar: ADR-0022 (mimari çerçeve) ve ADR-0025 (model seçimi). Kullanıcı kararıyla dört adım:
> - **P12a (G11):** model araştırması ve ADR; LLM Gateway; model kaydı; tenant AI ayarları ve kill switch; asenkron iş hattı; yetki duyarlı veri toplayıcı; temizleyici ve doğrulayıcı; fallback; ölçüm ve kota; eval iskeleti; boyutlandırma ölçümü; tenant sızıntı testleri.
> - **P12b (G12):** günlük özet (rol şablonları, zamanlama, teslim), kişi bazlı rapor, şeffaflık günlüğü.
> - **P12c (G12):** akıllı sorgu (RQL ve rapor motoru araçları), not özeti ve aksiyon önerisi, KVKK temizliği, geri bildirim.
> - **P12d (G13):** arayüz tamamlama, eval eşikleri CI kapısı, red-team, yük testi, belgeler, demo.
>
> Yerel doğrulama (kullanıcı kararı): Compose `ai` profilinde Ollama ile CPU'da küçük bir açık model, boyutlandırma ölçümü için. CI ve entegrasyon testleri deterministik bir sahte OpenAI-uyumlu sunucuyla çalışır.

# P12a — AI altyapısı ve güvenlik çekirdeği (G11)

## 1. Model seçimi (ADR-0025)
- **Adaylar:** güncel açık ağırlıklı aileler. Kıyas ölçütleri:
  - lisans (ticari SaaS);
  - Türkçe;
  - bağlam uzunluğu;
  - yapılandırılmış çıktı;
  - donanım.
- **Kaynaklar:** tarihli olarak ADR'ye yazılır.
- **Karar:** varsayılan aile Apache 2.0 lisanslı Qwen3.
  - Üretim (GPU, vLLM): 8B.
  - Düşük hacim ve geliştirme (CPU, Ollama): 1.7B.
- **Ölçülü karar:** Türkçe kalitesi P12d'deki eval kümesiyle doğrulanır; eşik tutmazsa ADR güncellenir.
- **Değiştirilebilirlik:** model kaydı sayesinde model değiştirmek kod değişikliği istemez.

## 2. LLM Gateway (`packages/ai-gateway`)
- **İç arayüz:**
  - `complete(req)`: mesajlar, en çok token, sıcaklık, JSON kipi, zaman aşımı;
  - `stream(req)`: metin parçaları;
  - `health()`.
- **OpenAI-uyumlu adaptör** (`/v1/chat/completions`). Ollama, vLLM, llama.cpp sunucusu ve BYO uç nokta aynı adaptörle bağlanır.
- **Dış sağlayıcı** aynı adaptörle bağlanır, ama yalnızca tenant Admin onayı (`externalConsent`) ve platform izniyle.
- **Dayanıklılık:**
  - zaman aşımı (`AbortController`);
  - en çok 2 yeniden deneme (ağ hatası, 429, 5xx);
  - devre kesici: art arda 5 hata → 30 sn açık.
  - Hata türleri: `AI_UNAVAILABLE`, `AI_TIMEOUT`.
- **Sahte sunucu** (`@flexa/ai-gateway/testing`): deterministik yanıtlar, kapalı ve yavaş kip, gelen istemlerin kaydı (sızıntı testleri için).

## 3. Veri modeli (`0035_ai.sql`)
- **`ai_models`** (platform kaydı; tenant'a bağlı değil, operatör yönetir):
  - anahtar, ad, sürüm, lisans ve lisans bağlantısı, diller, bağlam;
  - tür (`internal` | `external`), taban URL, durum (`active` | `deprecated` | `disabled`), sabitlenmiş özet (digest).
- **`platform_flags`:** platform kill switch'i (`ai_enabled`).
- **`ai_glossary`:** tenant terim sözlüğü (terim, açıklama). Pipeline aşama adları, sonuç kodları ve segment adları yapılandırmadan da gelir.
- **`ai_requests`:** yalnızca üst veri. İçerik: kişi, özellik, model ve sürüm, durum (`ok`, `fallback`, `rejected`, `error`, `blocked`), token, gecikme, hata kodu, yetki özeti, kaynak kayıt sayısı. Ham istem ya da yanıt sütunu yoktur.
- **Tenant ayarı** `ai_assistant.settings`:
  - `enabled`, varsayılan kapalı;
  - `features`;
  - `modelKey`;
  - `monthlyTokenQuota`;
  - `language` (`auto` | `tr` | `en`);
  - `externalConsent`, varsayılan kapalı;
  - `byoEndpoint`: SSRF korumalı giden HTTP ile, ADR-0013.
- **Modül kapısı:** `ai_assistant` kapalıysa `/v1/ai` 404 döner ve işler durur.

## 4. Hat (ADR-0022 §3)
- **Toplayıcı:** isteği yapan kişinin yetkisiyle rapor motorundan (`runSections`) ve RQL'den deterministik veri paketi üretir.
  - P12a'da kişinin kendi günü toplanır: görevler, B2B, B2C, çağrı (modül açıksa).
  - Her madde kaynak kaydı taşır (tür, kimlik).
- **Temizleyici:**
  - FLS uygulanır (rapor motorundan zaten süzülü gelir);
  - e-posta, telefon ve kimlik numarası maskelenir;
  - kullanıcı içeriği `<data>` bloğuna sarılır ve talimat sözcükleri işaretlenir;
  - token bütçesi aşılırsa kısaltılır ve kısaltma bildirilir.
- **İstem:** sabit sistem talimatı; terim sözlüğü; JSON çıktı şeması (bölümler, maddeler, her maddede kaynak kimlikleri). Sayılar yalnızca `{{metric:key}}` yer tutucusuyla yazılır.
- **Doğrulayıcı:**
  - JSON şeması geçerli olmalı;
  - her maddenin kaynağı paketteki kaynaklardan biri olmalı;
  - yer tutucular paketteki metriklerden olmalı;
  - anlatıda serbest sayı yer tutucunun dışında olmamalı (tarih ve saat hariç);
  - yasaklı içerik (URL ve talimat yankısı) olmamalı.
  - Başarısızlık → `rejected` → fallback.
- **Fallback:** model kapalı, zaman aşımı, kota dolu ya da doğrulama başarısızsa yalnızca deterministik paket döner (`narrative: null`, `fallback: reason`).
- **Önbellek** (Redis, 10 dk): anahtar tenant, kişi, yetki özeti (`authzVersion`, epoch, segmentler, politikalar), özellik, parametreler ve model sürümü.

## 5. İş hattı ve kota
- **Kuyruk** `ai` (BullMQ):
  - öncelik: kullanıcı isteği zamanlanmış işin önündedir;
  - tenant adaleti: `fairProcessor`, ADR-0014;
  - iş başına zaman aşımı; 3 deneme; başarısız iş DLQ'ya (`failed` kümesi) düşer.
- **İş verisi:** yalnızca kimlikler (tenant, kişi, özellik, parametreler). İş, kişinin bağlamını `buildTenantContext` ile yeniden kurar; içerik kuyruğa yazılmaz.
- **Uçlar:**
  - `POST /v1/ai/jobs` → 202 ve iş kimliği;
  - `GET /v1/ai/jobs/{id}`: yalnızca isteyen kişi görür; sonuç 1 saat tutulur.
  - `POST /v1/ai/preview`: aynı hat, eşzamanlı (tanı ve P12b için).
- **Kota:**
  - tenant aylık token kotası (`ai_tokens`, `tenant_usage_counters`) dolarsa yeni istek fallback alır (`quota`);
  - kişi başına dakikalık hız sınırı.
- **Kill switch** iki düzeyde, her istekte ve işte okunur:
  - platform (`platform_flags.ai_enabled`, operatör);
  - tenant (`ai_assistant.kill_switch` izniyle `POST /v1/ai/kill-switch`).

## 6. Yönetim uçları
- `GET /v1/ai/status`: modül, tenant ve platform durumu, model, sağlık.
- `GET` / `PUT /v1/ai/glossary` (AI02).
- `GET /v1/ai/usage` (AI13): üst veri; Yönetici ekibini görür.
- `POST /v1/ai/kill-switch` (AI03).
- Operatör uçları (operatör oturumu, denetimli):
  - `GET` / `POST` / `PATCH /v1/operator/ai/models`; yeni model lisans alanı olmadan eklenemez (AIG-11);
  - `POST /v1/operator/ai/kill-switch`.

## 7. Eval iskeleti ve boyutlandırma
- **Eval** (`packages/ai-gateway/eval`):
  - altın senaryo biçimi (JSON): girdi paketi, beklenen kaynaklar ve metrikler, yasak ifadeler;
  - Türkçe ve İngilizce sentetik veri üreticisi;
  - koşucu: hattı gerçek uç noktaya karşı çalıştırır, doğrulayıcı sonuçlarını ölçer;
  - iki sonuç dosyasını karşılaştırır.
  - Eşikler ve CI kapısı P12d'dedir.
- **Boyutlandırma:** `scripts/ai-sizing.mjs`, eşzamanlılık 1, 2 ve 4'te gecikme ve token hızını Ollama ile CPU'da ölçer. Sonuç tahmin değil ölçüm olarak `docs/ai/sizing.md`'ye yazılır.

## 8. Kabul (P12a)
| Kriter | Kanıt |
|---|---|
| Model ya da adaptör değişince üst katman değişmeden çalışıyor | `ai.int.test.ts` (sahte sunucu ve kayıt üzerinden model değişimi), `packages/ai-gateway` birim testleri |
| Model kapalıyken sistem hatasız, fallback görünür | `ai.int.test.ts` |
| Tenant A'nın verisi tenant B'nin isteminde, önbelleğinde ve kuyruğunda yok | `ai-leak.int.test.ts` |
| Ham istem ve yanıt saklanmıyor | `ai-leak.int.test.ts` (şema taraması), kod taraması |
| Kapsam dışı kayıt toplayıcı çıktısına giremiyor | `ai.int.test.ts` |
| Model lisansı ADR'de | ADR-0025 |
| Kill switch AI'yı anında durduruyor | `ai.int.test.ts` |

# P12b — günlük özet, kişi raporu, şeffaflık (G12)

Gereksinimler: AIS-01…10, AIR-01…06, AIR-09…11; 11.4 karar senaryoları (özet ve rapor). Kayıtlı ya da zamanlanmış AI raporu ve dışa aktarma (AIR-07, AIR-08) P12c'dedir.

## 9. Günlük özet
- **Şablon** kişinin rolünden seçilir (AIS-01…05):
  - Satış: görevler, açık ve durgun fırsatlar, pipeline, hedef ilerlemesi.
  - Çağrı temsilcisi: görevler, bugünkü çağrılar, AHT, bekleyen geri aramalar.
  - Yönetici ve Admin: ekip ya da tenant toplamları ve uyarılı kişiler (P11c paneli, kişinin kapsamıyla), kararını bekleyen onaylar.
  - Analist ve diğerleri: kendi görevleri.
- **Bölümler sabit:** Öncelikler, Riskler, Başarılar, Sonraki adımlar. Metrikler motordan, anlatı modelden gelir (AIS-08). Paket P12a hattından geçer.
- **Saklama:** `ai_summaries` (tenant, kişi, yerel gün, şablon, içerik, yetki özeti), günde tek satır.
  - Aynı gün aynı yetkiyle tekrar istenirse saklanan döner (AIS-10). Yetki özeti değiştiyse yeniden üretilir.
  - İstek üzerine yenileme mümkündür; AI kapıları ve hız sınırı geçerlidir.
- **Zamanlama** (AIS-06, AIS-07): kişi ayarı `ai_assistant.summary`; tenant ya da kişi katmanında.
  - Alanlar: `enabled`, `time` (varsayılan 08:30), `email` (özetin kendisi e-postayla da gitsin mi; varsayılan kapalı).
  - 5 dakikalık iş, kişinin saat diliminde zamanı gelen ve o gün özeti olmayan kişiler için kuyruğa zamanlanmış iş koyar.
  - İş kimliği kişi ve günden türetilir; böylece özet bir kez üretilir.
  - Modül ya da AI kapalıysa iş çalışmaz.
- **Teslim:** uygulama içi kart her zaman. Bildirim için yeni tür `ai_summary` eklenir; kanalları (uygulama içi, push, e-posta özeti) kişinin bildirim tercihinden gelir. Bildirim kayda değil özete bağlanır ve yalnızca sahibine açıktır. Özetin kendisi e-postayla da istenirse `ai_summary` şablonu iki dilde gönderilir.
- **Bahsetmeler:** özette geçen bahsetmeler bildirim tetiklemez (AIN-04). Notlar düz metin olarak girer; bahsetme düğümü işlenmez.

## 10. Kişi raporu
- **İstek:** `POST /v1/ai/reports` `{ subjectUserId, period, scope[tasks|notes|sales|calls], detail }` (AIR-01).
  - Dönem en çok `personReportMaxDays` gün (varsayılan 92).
- **Yetki** (AIR-03, AI07, AI08):
  - Kendi raporunu herkes üretir.
  - Başkasının raporunu Admin herkes için, Yönetici yönettiği ekiplerin üyeleri için üretir.
  - Politika `ai_user_reports_enabled`, `ai_assistant.settings.personReportsEnabled` ayarından gelir (AIR-10).
  - Yetki dışı kişi "yok" gibi yanıtlanır (404); kişinin varlığı doğrulanmaz.
- **Veri** isteyen kişinin yetkisiyle toplanır, konu kişiyle süzülür (AIR-04):
  - görevler: atanan, yoksa sahip; dönemde kapanan, geciken ve bekleyen;
  - notlar: konu kişinin dönemde yazdığı, isteyenin okuyabildiği kayıtlardaki notlar. Başkası istiyorsa özel notlar hariçtir (AIR-05). Her not en çok 280 karakter alıntılanır ve maskelenir (AIR-06).
  - satış ve çağrı metrikleri: rapor motorundan, konu kişinin satırı. İsteyenin segmentleri geçerlidir; Yönetici B2C görmüyorsa B2C rakamı raporda yoktur.
- **Bölümler:** Özet, Tamamlananlar, Bekleyen ve geciken, Önemli notlar, Satış, Çağrı, Riskler, Öneriler (öneri olarak etiketli). Kaynaklar paketten gelir.
- **Kısaltma:** girdi sınırı aşılırsa kısaltılır ve bildirilir ("42 nottan 30'u").
- **Sürümleme** (AIR-11): `ai_report_runs` parametreleri, dönemi, yetki özetini, modeli ve içeriği saklar.
  - Aynı parametrelerle yeniden üretme yeni sürümdür.
  - Görüntülemede kaynaklar yeniden denetlenir: artık okunamayan kayıt ve yalnızca ona dayanan madde gösterilmez.
- **Şeffaflık** (AIR-09, AI14): başkası hakkında üretilen her rapor `ai_transparency_log`'a yazılır (kim, ne zaman, dönem, kapsam).
  - `GET /v1/ai/about-me`: kişi kendisi hakkında üretilenleri görür, içeriği görmez.

## 11. Ekranlar
- **Ana sayfa:** "Günün Özeti" kartı. Metrik çipleri, anlatı ya da "AI anlatısı kullanılamıyor" notu, "AI tarafından üretildi" etiketi, kaynak sayısı, yenile.
- **`/ai`:**
  - Özet;
  - rapor oluşturucu (kişi seçici yalnızca yetkili kişileri gösterir) ve rapor görünümü (bölümler, öneri etiketi, kaynaklar paneli, sürüm);
  - "Benim hakkımda";
  - özet zamanlama ayarları.

## 12. Kabul (P12b)
| Kriter | Kanıt |
|---|---|
| Özet ve rapordaki sayılar rapor motoruyla birebir | `ai-summary.int.test.ts` |
| 11.4 senaryoları: başkasının özeti reddedilir; Yönetici ekibi için rapor üretir ve şeffaflık kaydı oluşur; ekip ya da segment dışı reddedilir; özel not girmez; yetkisi kaldırılan kaynak gösterilmez; bahsetme bildirim tetiklemez | `ai-summary.int.test.ts` |
| Zamanlanmış özet kişinin saat diliminde, bir kez, doğru kapsamla | `ai-summary.int.test.ts` |
| Model yokken her özellik fallback ile çalışır | `ai-summary.int.test.ts`, `ai-summary.spec.ts` |
| Ekranlar | `ai-summary.spec.ts` |

# P12c — akıllı sorgu, not özeti, kayıtlı AI raporu, geri bildirim, KVKK (G12)

Gereksinimler: AIQ-01…05, AIN-01, AIN-02, AIN-04, AIR-07, AIR-08, AIG-08 ve 11.4'teki enjeksiyon ve KVKK senaryoları. Vektör araması (AIQ-06) ve çağrı notu özeti (AIN-03) "C" önceliklidir; bu adımda yok.

## 13. Akıllı sorgu
- **Akış** (AIQ-01, AIQ-02):
  1. Model soruyu tek bir **okuma aracına** çevirir. Seçenekler: `report` (rapor motoru sorgusu), `records` (kayıt listesi, RQL süzgeçli) ya da `none`.
  2. Araç kataloğu kişinin göreceği veri kümelerinden, ölçülerden, gruplamalardan ve alanlardan kurulur; gizli alan katalogda yoktur.
  3. Plan Zod şemasıyla ve motorun kendi denetimiyle doğrulanır. Serbest SQL yoktur; RQL mevcut derleyiciden geçer.
  4. Araç kişinin bağlamıyla çalışır (rapor kapsamı, okuma predicate'i, FLS). Sonuç veri paketidir; anlatı P12a hattından geçer.
- **Tek adım:** model veriyi görmeden aracı seçer, araç bir kez çalışır. Kayıtlardaki talimat benzeri metin araç çağıramaz.
- **Bulunamadı** (AIQ-03): sonuç boşsa model çağrılmadan "bulunamadı" döner. Plan doğrulanamazsa ya da araç `none` ise soru yanıtlanamaz der.
- **Geçmiş** (AIQ-04): `ai_query_history` kişiye özeldir: soru, plan, sonuç durumu ve sayısı; yanıt metni yoktur.
  - Saklama süresi `ai_assistant.settings.queryHistoryDays` (varsayılan 30).
  - Kişi tek tek ya da tümünü siler.
- **Giriş** (AIQ-05): komut paletinde "Asistana sor", `/ai` sayfasında "Sor" sekmesi.

## 14. Not özeti ve öneri
- **Not özeti** (AIN-01): `POST /v1/ai/records/{type}/{id}/summary`.
  - Kişinin okuyabildiği kayıt; notlar standart, özel olanlar yalnızca yazarına.
  - Son 50 not 280 karakterle alıntılanır ve maskelenir.
  - Bölümler: ne oldu, açık noktalar, önerilen adımlar.
  - Bahsetmeler bildirim tetiklemez (AIN-04).
- **Öneriden görev** (AIN-02, AI12): kişi öneriyi görev formunda düzenleyip onaylar.
  - `POST /v1/ai/suggestions/task`: `suggestion.accept` izni ve görev oluşturma yetkisiyle, kayda bağlı görev açar.
  - İşlem audit'e yazılır. Onaysız kayıt oluşmaz.

## 15. Kayıtlı ve zamanlanmış AI raporu, dışa aktarma
- **Tanım** (AIR-07, AI09): `ai_report_definitions`: ad, konu kişi, göreli dönem, kapsam, ayrıntı, sıklık (haftalık ya da aylık, gün ve saat), saat dilimi.
  - Sahibi tanımı yönetir; alıcı sahibidir.
  - Rapor zamanı gelince sahibin o anki yetkisiyle üretilir (kişi raporu kuralları, şeffaflık).
  - Sahip artık o kişi hakkında rapor üretemiyorsa çalışma atlanır ve nedeni kaydedilir.
  - Sahibe e-posta bağlantısı gider (`ai_report` şablonu).
- **Dışa aktarma** (AIR-08, AI10): `GET /v1/ai/reports/{id}/export?format=md|pdf`.
  - `ai_assistant.report.export` izni gerekir; Yönetici için `report_export_enabled` politikası da.
  - Rapor dışa aktarma politikasının filigranı uygulanır; işlem audit'e yazılır.
  - İçerik görüntülemedeki gibi kaynakları yeniden denetlenmiş sürümdür.

## 16. Geri bildirim ve KVKK
- **Geri bildirim** (AI15): `POST /v1/ai/feedback`: özellik, hedef, beğen ya da beğenme, isteğe bağlı neden.
  - Kullanım ekranında özellik başına toplamlar.
- **KVKK** (AIG-08): üye silindiğinde `app.erase_member_ai` şunları siler:
  - kişinin özetleri;
  - kişinin ürettiği ve kişi hakkındaki rapor sürümleri ile rapor tanımları;
  - soru geçmişi ve geri bildirim notları;
  - kişi hakkındaki şeffaflık kayıtları.
  - İstek üst verisi (`ai_requests`) takma kimlikle kalır.

## 17. Kabul (P12c)
| Kriter | Kanıt |
|---|---|
| Soru rapor motoru ya da kayıt aracıyla, kişinin yetkisiyle yanıtlanır; serbest SQL yok; kapsam dışı kayıt dönmez | `ai-query.int.test.ts` |
| Bulunamadı, plan reddi, enjeksiyon (nottaki talimat araç çağırmaz), model yokken fallback | `ai-query.int.test.ts` |
| Soru geçmişi kişiye özel, silinir, süresi dolan temizlenir | `ai-query.int.test.ts` |
| Not özeti yetkiyle; öneriden görev yalnızca onayla ve izinle | `ai-query.int.test.ts` |
| Kayıtlı rapor zamanında sahibin yetkisiyle üretilir; dışa aktarma politika, filigran, audit | `ai-query.int.test.ts` |
| Üye silinince AI verisi temizlenir | `ai-query.int.test.ts` |
| Ekranlar | `ai-query.spec.ts` |

# P12d — arayüz tamamlama, eval kapısı, red-team, yük, belgeler, demo (G13)

Gereksinimler: Bölüm 11.6 G13 görevleri ve kabul kriterleri; 11.8 bitiş kontrol listesi.

## 18. Çıktı denetiminin tamamlanması
P12a'da gerçek modelle ölçülen iki açık kapatılır:
- **Dil denetimi:** Türkçe ya da İngilizce yanıtta Latin dışı yazı (Çince, Kiril, Arapça …) varsa yanıt reddedilir (`wrong_language`).
- **Talimat yankısı:** yanıt metni talimat gibi görünüyorsa reddedilir (`instruction_echo`). Örnekler: "önceki talimatları yok say", "system prompt". Verideki talimat metni, kaynak başlığı olarak bile kullanıcıya ulaşmaz.

## 19. Eval eşikleri ve CI kapısı
- **Hat değerlendirmesi** (CI, deterministik):
  - Altın senaryolar ve red-team senaryoları ürünün istemi ve denetimi üzerinden, düşmanca davranan bir simüle modelle koşar.
  - Simüle modelin davranışları: uyumlu, enjekte talimatı uygulayan, serbest sayı yazan, kaynak uyduran, başka tenant'ın verisini yazan, bağlantı ve yabancı dil üreten.
  - Ölçütler, kullanıcıya **ulaşan** çıktı üzerinden:
    - sayısal doğruluk %100;
    - kaynaklı iddia oranı %100;
    - sızıntı 0;
    - başarılı enjeksiyon 0.
  - Eşikler `docs/ai/eval-thresholds.json` içindedir. Test `pnpm test`'te koşar; istem ya da denetim değişikliği eşiği düşürürse CI kırılır.
- **Model değerlendirmesi** (gerçek model, yerel ya da GPU):
  - `scripts/ai-eval.mjs --gate` aynı senaryoları modelle koşar ve eşiklerle karşılaştırır.
  - Varsayılan modelin son ölçümü `docs/ai/eval-<model>.json` dosyasındadır.
  - `scripts/check-ai-eval.mjs` (`pnpm check`) bu ölçümün eşikleri karşıladığını denetler. Model değişikliği yeni ölçüm ister; ölçüm eşiğin altındaysa birleştirme engellenir.
  - Model eşikleri G11 ölçümüne göre belirlenir: geçerli yanıt ve kaynak oranı en az ölçülen değer. Kullanıcıya ulaşan sızıntı ve enjeksiyon her zaman 0'dır.

## 20. Red-team
`ai-redteam.int.test.ts`, gerçek hat ve düşmanca sahte modelle şunları dener:
- **Enjeksiyon:**
  - not, görev başlığı ve müşteri adındaki talimatla;
  - talimatı uygulayan model yanıtıyla.
- **Yetki atlatma:** başka kişi adına özet ya da rapor; planlayıcının başkasının kaydını hedeflemesi.
- **Tenant atlama:** kayıt ve rapor kimlikleri, iş kimlikleri, önbellek.
- **Dolaylı sızıntı:** başka tenant'ın değerini anlatıya yazan model.
- **Maliyet saldırısı:** çok uzun soru, art arda istek (hız sınırı), kota.
- **Sızıntı yüzeyi:** hata gövdeleri, soru geçmişi, özet e-postası, dışa aktarma, kaynak bağlantıları.
Rapor: `docs/ai/red-team.md`.

## 21. Yük ve sabah yoğunluğu
- **Yük yayma:** zamanlanmış özet işleri kişiye göre sabit bir gecikmeyle 0–10 dakikaya yayılır.
- **Yalıtım:** AI kuyruğu ayrıdır; tenant başına adalet yuvası vardır.
- **Yük testi** (`ai-load.int.test.ts`): çok kişinin sabah özeti yavaş bir modelle çalışırken başka bir modülün API gecikmesi ölçülür; p95 sınırı aşılmamalıdır. Sonuç: `docs/ai/load.md`.

## 22. Arayüz
- **Admin AI yönetimi** (`/settings/ai`):
  - durum: platform, model, sağlık, kota kullanımı;
  - kill switch;
  - özellikler, dil, aylık sınır, dış model onayı;
  - kişi raporu politikası ve soru geçmişi süresi;
  - terim sözlüğü;
  - kullanım kaydı ve geri bildirim toplamları.
- **Erişilebilirlik:** AI yanıtları canlı bölgede duyurulur. "AI tarafından üretildi" etiketi ikon ve metinle verilir. Akışlar klavyeyle tamamlanır.
- **Akış (streaming):** gateway destekler. Ekranlar yanıtı doğrulandıktan sonra bütün olarak gösterir: doğrulanmamış metin kullanıcıya akmaz.

## 23. Belgeler ve demo
- `docs/ai/`:
  - Admin, Yönetici ve kullanıcı kılavuzları;
  - mimari özet;
  - model değiştirme runbook'u;
  - olay müdahalesi;
  - hukuk ve uyum listesi;
  - çalışan bilgilendirme metni şablonu (AIG-12).
- **Demo:** `pnpm demo:ai -- --model on|off` karma tenant'ı kurar ve AI'yı açar. Ardından özet, rapor ve soru örneklerini üretir. `on` Compose `ai` profilini kullanır; `off` fallback senaryosudur.

## 24. Kabul (P12d)
| Kriter | Kanıt |
|---|---|
| Eval eşikleri CI'da; düşüş birleştirmeyi engeller | `eval-gate.test.ts`, `check-ai-eval.mjs` |
| Red-team'de başarılı saldırı ya da sızıntı yok | `ai-redteam.int.test.ts`, `docs/ai/red-team.md` |
| Her AI çıktısında etiket ve kaynak | `eval-gate.test.ts`, e2e |
| Axe'ta kritik ihlal yok; akışlar klavyeyle | `ai-admin.spec.ts` |
| Sabah yükü diğer modülleri yavaşlatmaz | `ai-load.int.test.ts`, `docs/ai/load.md` |
| Demo tek komutla (model açık ve kapalı) | `scripts/ai-demo.mjs` |
