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
