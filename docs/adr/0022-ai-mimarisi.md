# ADR-0022: AI asistan mimarisi (çerçeve; model seçimi G11'de)

- Durum: Kabul edildi (P12a, 2026-11-30) · Tarih: 2026-11-20 · Kapsam: G11–G13 · Gereksinimler: AIP-*, AIG-*, 11.2.3

## Karar (bu fazda bağlayıcı olanlar)
1. **Model seçimi ayrı ADR'dedir:** ADR-0025 (G11 başında güncel araştırma; lisans, Türkçe, bağlam, donanım, tarihli kaynaklar). 0023 numarası başka bir karara verildiği için seçim, dizinde ayrılmış 0025 numarasıyla yazıldı.
2. **LLM Gateway** (`packages/ai-gateway`): `complete(req)` / `stream(req)` iç arayüzü, OpenAI uyumlu adaptör (Ollama, vLLM, llama.cpp sunucusu, BYO uç nokta), isteğe bağlı dış sağlayıcı adaptörü **varsayılan kapalı**. Zaman aşımı, retry, devre kesici, token bütçesi, tenant kotası gateway'de.
3. **Hat:** yetki motoru → deterministik veri toplayıcı (RQL + rapor motoru; araçlar salt okuma) → temizleyici (FLS, PII maskeleme, `<data>` bloğu, bütçe) → gateway → doğrulayıcı (sayı eşleşmesi, kaynak kimliği, yasaklı içerik) → çıktı. Model DB'ye ve araçlara **yazma** erişimi olmadan çalışır.
4. **Sayılar:** model çıktısı metrikleri yalnızca `{{metric:key}}` yer tutucularıyla referans verir; değerler motor çıktısından sunucuda yerleştirilir. Doğrulayıcı serbest sayısal ifadeyi motor değerleriyle karşılaştırır; uyuşmazlık → anlatı reddedilir, fallback.
5. **Saklama:** `ai_requests` yalnızca üst veri; ham istem/yanıt sütunu **yok**; hata ayıklama kaydı yalnızca tenant Admin onayıyla, süreli ve maskeli ayrı tabloda (`ai_debug_captures`, varsayılan devre dışı, TTL 72 saat).
6. **Önbellek anahtarı:** `tenant + user + authzHash + tür + dönem + parametre hash + model sürümü`. `authzHash` = AuthzContext'in kanonik özeti (sürüm numaraları dahil).
7. **Dağıtım:** Compose `ai` profili (CPU: Ollama; GPU: vLLM) — G11'de ölçüm (`docs/ai/sizing.md`).
8. **Kill switch:** platform (`platform_flags.ai_enabled`) ve tenant (`ai_tenant_settings.enabled`) bayrakları her istek/iş başında okunur (Redis 5 sn önbellek; değişimde silme).

## P12a'da uygulama (2026-11-30)
- **Tenant ayarları:** `ai_tenant_settings` tablosu yerine yapılandırma kayıt defterinde tek anahtar: `ai_assistant.settings` (ADR-0011). Sürümlü ve denetimli; varsayılan değeri kapalı. Kill switch (`POST /v1/ai/kill-switch`) bu anahtara yazar.
- **Bayraklar:** platform (`platform_flags.ai_enabled`) ve tenant anahtarı her istekte veritabanından okunur. Önbellek yoktur; durdurma anında etki eder.
- **Önbellek anahtarı:** maddedeki alanlara veri paketinin kendisi de eklendi. Veri değişince eski anlatı dönmez.
- **Hata ayıklama kaydı** (`ai_debug_captures`): varsayılan kapalı olduğu için P12a'da kurulmadı. İhtiyaç olursa aynı kurallarla eklenir: Admin onayı, maskeleme, 72 saat.
- **Model seçimi:** ADR-0025. **Gateway:** `packages/ai-gateway`. **Hat:** `apps/api/src/modules/ai`.

## P12b'de uygulama (2026-12-01)
- **Saklanan çıktı:** istek kaydı yine yalnızca üst veridir. Günlük özet (`ai_summaries`) ve kişi raporu sürümleri (`ai_report_runs`) kişinin istediği çıktıdır ve saklanır; içerik kişinin o anki yetkisiyle toplanmış paketten ve denetlenmiş anlatıdan oluşur (B164).
- **Yetki özeti:** özet, saklandığı yetki özetiyle okunur; yetki değişince gösterilmez ve yeniden üretilir. Rapor açılırken kaynakları bugünkü yetkiyle yeniden denetlenir.
- **Önbellek:** yenileme ve yeniden üretme istekleri anlatı önbelleğini atlar (`fresh`).
- **Zamanlama:** iş kuyruğu P12a'daki `ai` kuyruğudur; zamanlanmış özet öncelik 10 ile kişinin isteklerinden sonra gelir. İş yalnızca kimlik ve gün taşır.

## P12c'de uygulama (2026-12-01)
- **Akıllı sorgu:** model yalnızca planlayıcıdır. Kişinin kataloğundan tek bir okuma aracı seçer (rapor motoru ya da RQL'li kayıt listesi), veriyi görmeden. Araç kişinin bağlamıyla çalışır, sonucu her AI yanıtı gibi veri paketidir. Serbest SQL yoktur; plan Zod şemasından ve motorun kendi denetiminden geçer (B170).
- **Planlayıcı çağrısı:** anlatıyla aynı kapılardan, hız sınırından ve kotadan geçer; önbelleğe alınmaz. İstek kaydına `reason = plan` ile yazılır.
- **Geçmiş ve silme:** soru geçmişi yanıt metni tutmaz (B171); üye silindiğinde AI verisi tek fonksiyonla temizlenir (B176).
- **Doğrulayıcı:** atıf yapılan metrik etiketindeki rakamlar veriye aittir (B175).

## P12d'de uygulama (2026-12-01)
- **Çıktı denetimi:** talimat yankısı ve yabancı yazı reddedilir (B177). Kural, hat kapısının bulduğu bir açıktan geldi: model, enjekte edilen yükü talimat kelimesi olmadan yazdığında yanıt geçiyordu.
- **Eval kapısı:** iki katmanlıdır. CI'da deterministik hat kapısı, `pnpm check`'te gerçek modelin son ölçümü (B178).
- **Red-team, yük ve belgeler:** `docs/ai/red-team.md`, `docs/ai/load.md` ve diğer `docs/ai/` belgeleri.
- **Akış:** ekranlarda kullanılmaz; denetlenmemiş metin gösterilmez (B180).
