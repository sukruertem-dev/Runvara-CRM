# Model değiştirme runbook'u

Model, uygulama kodu değişmeden değişir: gateway sağlayıcıdan bağımsızdır (AIP-01, ADR-0025). Varsayılan model yalnızca eval kapısından geçen bir ölçümle değişir.

## 1. Lisans
- Modelin lisansını ve ticari kullanım iznini doğrulayın (AIG-11).
- Lisans bağlantısını ve sürüm sabitini (etiket ya da özet) not edin.
- Lisansı belirsiz model eklenmez.

## 2. Çalıştırma
- **İç sunucu** (Ollama, vLLM, llama.cpp): modeli çekin.
  - Örnek: `AI_MODEL=qwen3:8b docker compose --profile ai run --rm ollama-pull`.
- **Sunucu adresi:** sunucu `AI_BASE_URL` ile verilir.
- **Dış sağlayıcı:**
  - temel adres operatör kaydına yazılır;
  - anahtar `AI_EXTERNAL_API_KEY` ile verilir;
  - tenant'lar ancak "platform dışındaki model" onayını açarsa kullanır.

## 3. Ölçüm
```powershell
node scripts/ai-eval.mjs --url http://<sunucu>:11434 --model <model> --out docs/ai/eval-<model>.json --gate
```
- **Senaryolar:** Türkçe ve İngilizce altın senaryolar ile red-team senaryoları koşar.
- **Kapı (`--gate`):** sonuç `docs/ai/eval-thresholds.json` içindeki model eşikleriyle karşılaştırılır. Kullanıcıya ulaşan yasak metin her zaman 0 olmalıdır.
- **Karşılaştırma:** `--compare docs/ai/eval-<eski>.json` önceki modele göre neyin kötüleştiğini listeler.

## 4. Kayıt ve varsayılan
- **Operatör kaydı:** operatör `PUT /v1/operator/ai/models` ile modeli ekler ya da günceller. Lisans, ticari kullanım ve bağlam uzunluğu zorunludur; işlem denetim kaydına yazılır.
- **Varsayılanı değiştirme:** üç şey birlikte gerekir:
  1. yeni varsayılanı tohumlayan bir göç;
  2. `eval-thresholds.json` içinde `model.defaultModel` ve `model.evalFile`;
  3. ölçüm dosyası.
- **Kapı:** `pnpm check` (`scripts/check-ai-eval.mjs`) bunların tutarlı olduğunu ve ölçümün eşikleri karşıladığını denetler; karşılamazsa CI kırılır.

## 5. Geri dönüş
- **Kayıttan:** eski modeli kayıtta yeniden varsayılan yapın (`isDefault: true`).
- **Acil durumda:** platform kill switch'i kullanın (`docs/ai/incident-response.md`).
