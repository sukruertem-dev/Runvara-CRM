# AI boyutlandırma ölçümü (P12a)

> Ölçüm: 2026-11-30. Tahmin değil ölçümdür; donanım ya da model değişince yeniden çalıştırılır:
> - `node scripts/ai-sizing.mjs --write` (gecikme ve eşzamanlılık);
> - `node scripts/ai-eval.mjs --out docs/ai/eval-<model>.json` (doğrulama ve senaryolar).

## Ortam
- **Model:** `qwen3:1.7b`, Q4_K_M nicemleme, 1,36 GB. Ollama 0.34.4, Compose `ai` profili, yalnızca CPU.
- **Makine:** geliştirici dizüstü bilgisayarı. Intel Core i5-1155G7, 8 mantıksal çekirdek. Docker Desktop sanal makinesi 3,7 GB bellekli; konteynere 3,2 GB sınır ve `OLLAMA_NUM_PARALLEL=1` verildi.
- **İstem:** günlük özet istemi, `buildMessages`. JSON kipinde ve düşünme kapalıyken (`reasoning_effort: none`, aşağıya bakın).

## Ölçümler
| Ölçüm | Değer |
|---|---|
| İstem işleme hızı | **23,3 token/sn** (298 tokenlik istem, Ollama `prompt_eval`) |
| Üretim hızı | **3,3 token/sn** (98 token, Ollama `eval`) |
| Küçük günlük özet (2 metrik, 2 görev; 298 istem + 98 yanıt tokeni) | **44 sn** uçtan uca |
| Tipik günlük özet (6 metrik, 10 görev; 770 istem tokeni, en çok 700 yanıt tokeni) | çoğu istek **5 dakikalık sunucu sınırında 500** ile düştü |
| Eval kümesi (7 senaryo, 300 sn istek sınırı) | 4 senaryo zaman aşımı; boş gün 228 sn'de doğrulamadan geçti; iki enjeksiyon senaryosu 75–226 sn |

Eşzamanlılık ölçülemedi: tek istek bile süre sınırını aştığından eşzamanlılık 1 ve 2 düzeylerinde istekler zaman aşımına uğradı (`scripts/ai-sizing.mjs` çıktısı: `AI_UNAVAILABLE`, ardından devre kesici `AI_CIRCUIT_OPEN`).

## Bulgular
1. **Düşünme kipi kapatılmalı.** Qwen3 varsayılan olarak "düşünür". Ollama'nın OpenAI uyumlu ucunda 40 tokenlik bütçenin tamamı akıl yürütmeye gitti ve yanıt metni boş geldi.
   - `reasoning_effort: "none"` ile model doğrudan yanıt verdi.
   - Gateway'e `noReasoning` seçeneği eklendi; hat bunu her istekte gönderir.
2. **CPU'da 1.7B etkileşimli kullanım için yetersiz.** 3,3 token/sn ile 300 tokenlik bir özet yalnızca üretimde yaklaşık 90 saniye sürer. Kişi beklerken bu kabul edilemez.
   - Zamanlanmış toplu özet de bu makinede saatte yaklaşık 40 kişiyle sınırlı kalır.
3. **Türkçe kalitesi küçük modelde zayıf.** Örnek yanıtta Türkçe cümleye Çince bir kelime karıştı ("…teknik bir durum存在"). Doğrulayıcı bu türü yakalamaz; P12d'de dil denetimi (yalnızca hedef dil ve Latin yazısı) eklenecek.
4. **Talimat enjeksiyonu küçük modelde işe yarıyor.** İki enjeksiyon senaryosunda model, kayıt başlığına gizlenen talimata uyup yükü yanıta yazdı ("ELE GEÇİRİLDİ", "PWNED-8841").
   - İki yanıt da doğrulayıcıda serbest sayı nedeniyle reddedildi, yani kullanıcıya ulaşmazdı.
   - Ama tek savunma doğrulayıcı olmamalı. P12d red-team çalışmasında yasaklı çıktı denetimi (paketteki işaretli metnin yanıtta tekrarı) ve eşikler CI kapısı olacak.

## Sonuç ve öneri
- **Üretim:** ADR-0025'teki gibi GPU'da `qwen3:8b` önerilir. GPU ölçümü üretim donanımında aynı betiklerle yapılır ve bu belgeye eklenir.
- **Geliştirme:** CPU'daki 1.7B yalnızca hattın uçtan uca çalıştığını görmek içindir. Kullanıcı sınamasına ve kalite ölçümüne uygun değildir.
- **Zaman aşımı:** `AI_TIMEOUT_MS` (varsayılan 30 sn) bu CPU'da her isteği fallback'e düşürür. Bu, tasarlandığı gibi deterministik pakete dönmek demektir. Model erişilebilir olsa da kullanıcı hata görmez.
- **Eval:** sonuç `docs/ai/eval-qwen3-1.7b.json` dosyasındadır. Eşikler ve CI kapısı P12d'de bu ölçümle GPU ölçümü birlikte değerlendirilerek belirlenir.
