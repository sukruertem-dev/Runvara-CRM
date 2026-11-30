# ADR-0025: AI model seçimi ve sunum

- Durum: Kabul edildi (eval ile doğrulanacak) · Tarih: 2026-11-30 · Kapsam: G11 (P12a) · Gereksinimler: AIP-01…03, AIP-10, AIG-07, AIG-11 · Bağlı: ADR-0022

## Bağlam
Kaynak (Bölüm 11.3), modelin "kendi altyapımızda çalışan açık ağırlıklı" bir model olmasını ve G11 başında güncel araştırmayla seçilmesini ister. Ölçütler: lisans, Türkçe kalitesi, bağlam uzunluğu, yapılandırılmış çıktı, donanım ve güvenlik.

Ürün tasarımı modelden az şey ister. Rakamları rapor motoru üretir; model yalnızca kısa bir anlatı yazar. Anlatı JSON biçimindedir, sayı yerine `{{metric:key}}` yazar ve kaynak kimliği verir. Çıktı doğrulayıcıdan geçmeyen anlatı gösterilmez.

Bu yüzden belirleyici ölçütler şunlar:
1. Lisans (ticari SaaS).
2. Türkçe.
3. Talimat ve JSON uyumu.
4. Küçük boyutta çalışabilmek: CPU'da düşük hacim, GPU'da üretim.

## Araştırma (2026-11-30, tarihli kaynaklar)
Kaynakların bir kısmı derleme bloglarıdır ve birbiriyle çelişen ayrıntılar içerir. Kesin bilgi resmî model kartı ve lisans metninden alınır. Aşağıdaki tabloda kaynaklarda açıkça yazanlar özetlenmiştir.

| Aile | Lisans | Boyutlar | Bağlam | Not |
|---|---|---|---|---|
| **Qwen3** (Alibaba) | Apache 2.0 (yoğun 0.6B–32B ve MoE) | 0.6B, 1.7B, 4B, 8B, 14B, 32B; 30B-A3B, 235B-A22B | 0.6B, 1.7B, 4B için 32K; 8B ve üstü için 128K (resmî blog tablosu) | Çok dilli; Ollama etiketleri var (`qwen3:1.7b`, `qwen3:8b`). Daha yeni bir Qwen sürümünde en büyük model özel lisansa geçmiş: lisans her sürümde ayrıca doğrulanır |
| **Gemma 4** (Google) | Derlemelere göre Apache 2.0 (Gemma'nın ilk Apache sürümü) | küçük cihaz içi varyantlar dahil | – | Önceki Gemma sürümleri ayrı "Gemma Terms of Use" ve yasaklı kullanım politikasına bağlıydı. Gemma 4 lisansı model kartından doğrulanmadan eklenmez |
| **Mistral Small** | Apache 2.0 (derleme kaynağı) | orta boy | 256K | Çok dilli; CPU için büyük |
| **Llama 3.x** (Meta) | Llama Community License | – | – | 700 milyon aylık aktif kullanıcı eşiği ve kabul edilebilir kullanım politikası var; OSI açık kaynak değil. SaaS'ta ek hukuki inceleme ister → varsayılan değil |
| SmolLM3, Qwen2.5-3B | Apache 2.0 | 3B | – | Türkçe kapsamı daha dar |

Kaynaklar (erişim tarihi 2026-11-30):
- Qwen3 resmî blog ve boyut ve bağlam tablosu: <https://qwenlm.github.io/blog/qwen3/>
- Qwen3 lisansı ve boyutları: <https://simonwillison.net/2025/Apr/29/qwen-3/>, <https://www.datacamp.com/blog/qwen3>
- Sonraki Qwen sürümünde lisans ayrımı: <https://www.eweek.com/news/alibaba-qwen3-8-27b-license-apac-china/>
- Açık model karşılaştırmaları (derleme): <https://huggingface.co/blog/daya-shankar/open-source-llms>, <https://computingforgeeks.com/open-source-llm-comparison/>
- Gemma kullanım şartları: <https://ai.google.dev/gemma/terms>
- Llama 3.3 lisansı: <https://raw.githubusercontent.com/meta-llama/llama-models/main/models/llama3_3/LICENSE>
- Türkçe alan belgeleri üzerinde açık modeller (akademik): <https://arxiv.org/pdf/2609.28007>

## Karar
1. **Varsayılan aile: Qwen3, Apache 2.0.**
   - **Üretim:** `qwen3:8b`, GPU'da vLLM ya da Ollama, 128K bağlam.
   - **Düşük hacim ve geliştirme:** `qwen3:1.7b`, CPU'da Ollama (Compose `ai` profili), 32K bağlam. Günlük özet girdisi bu bağlama sığar (`docs/ai/sizing.md`).
   - **Gerekçe:** lisans ticari SaaS'a açık ve kısıtsız; Türkçe dahil çok dilli; aynı ailede CPU'dan GPU'ya ölçeklenen boyutlar var; JSON kipi destekleniyor.
2. **Kayıt:** model `ai_models` kaydına girmeden kullanılamaz (AIG-11).
   - Kayıt alanları: lisans, lisans bağlantısı, ticari kullanım onayı (zorunlu `true`), diller, bağlam, sabitlenmiş sürüm.
   - Kaydı operatör tutar; tenant yalnızca etkin modeller arasından seçer.
   - Göç `0035_ai.sql`, `qwen3-1.7b` modelini varsayılan olarak ekler. Üretimde operatör `qwen3:8b`'yi sabitlenmiş sürümüyle ekleyip varsayılan yapar.
3. **Sunum:** gateway yalnızca OpenAI-uyumlu sohbet arayüzünü kullanır (Ollama, vLLM ve llama.cpp sunucusu bunu sağlar).
   - Model değiştirmek kayıtta bir satırdır; kod değişmez. Bu testle doğrulanır.
   - Dış sağlayıcı (`kind = external`) yalnızca tenant Admin'in `externalConsent` onayıyla kullanılır. Onay varsayılan olarak kapalıdır.
4. **Eğitim yok** (AIG-07): yalnızca çıkarım yapılır. Tenant verisiyle ince ayar yapılmaz; istemler saklanmaz (ADR-0022 §5).
5. **Ölçülü karar:** Türkçe kalitesi P12d'deki eval kümesi ve eşiklerle doğrulanır (`scripts/ai-eval.mjs`).
   - Varsayılan model eşiği tutmazsa bu ADR güncellenir.
   - Sırada denenecek adaylar: Gemma 4 (lisans model kartından doğrulanırsa) ve Qwen3 4B.
   - P12a'da CPU modeliyle alınan ilk ölçüm `docs/ai/sizing.md`'dedir.

## İlk ölçüm (2026-11-30, `docs/ai/sizing.md`)
- **Hız:** CPU'da `qwen3:1.7b` (dizüstü, Docker sanal makinesi) istemi 23,3 token/sn, üretimi 3,3 token/sn işledi. Tipik günlük özet dakikalar sürüyor; bu boyut CPU'da yalnızca hattı doğrulamak için uygundur.
- **Türkçe kalitesi:** küçük modelde Türkçe cümleye başka bir dilden kelime karıştı.
- **Enjeksiyon direnci:** iki enjeksiyon senaryosunda model gizli talimata uydu. Yanıtlar doğrulayıcıda reddedildi.
- **Ayar:** Qwen3'ün düşünme kipi kapatılmadan (`reasoning_effort: none`) yanıt metni boş kalıyor.
- **Sonuç:** üretim önerisi GPU'da 8B olarak kalır ve GPU ölçümüyle doğrulanır. P12d'de dil denetimi ve enjeksiyon yankısı denetimi eklenir.

## Sonuçlar
- Llama ailesi varsayılan değildir. Bir tenant isterse, lisans şartları hukuk incelemesinden geçtikten sonra operatör kayda ekleyebilir.
- Küçük CPU modeli düşük hacim içindir. Gecikme ve doğrulamadan geçme oranı ölçümle izlenir; üretim yükü için GPU önerilir.
- Model ya da sürüm değiştiğinde eval yeniden çalıştırılır (`--compare`). Kötüleşme varsa geçiş yapılmaz; P12d'de bu kural CI kapısı olur.
