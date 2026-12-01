# AI demosu

Tek komut, Compose yığınını ayağa kaldırır ve karma bir çalışma alanını AI asistanı açık olarak tohumlar.

```powershell
pnpm demo:ai -- --model off
```

```powershell
pnpm demo:ai -- --model on
```

- **`--model off`:** model sunucusu yoktur. Her AI yanıtı rapor motorunun rakamlarıyla ve "AI anlatısı kullanılamıyor" nedeniyle döner. Bu, fallback senaryosudur.
- **`--model on`:** Compose `ai` profili (Ollama ve `qwen3:1.7b`) başlar, model bir kez çekilir. CPU'da yanıtlar dakikalar sürer; üretim için GPU'da 8B önerilir (ADR-0025).
- **İkinci çalışma alanı:** `SEED_TENANT_SLUG=demo-ai-2` ile ilkinin yanına kurulur.

## Kurulanlar
- **Çalışma alanı:** temel demo çalışma alanı.
  - Kullanıcılar: Admin Ayşe, Yönetici Mert, temsilciler Can ve Zeynep, çağrı temsilcisi Selin, analist Deniz.
  - Veri: firmalar, kişiler, fırsatlar, lead'ler, talepler, görevler ve notlar.
  - Ekip: "Kurumsal Satış" (Mert yönetir).
- **Modüller:** B2B satış, gelişmiş raporlama ve AI asistanı açılır; AI ayarı açıktır.
- **Terim sözlüğü:** iki terim.
- **Örnekler:**
  - Can'ın günün özeti;
  - Mert'in ekip özeti;
  - Mert'in Can hakkındaki haftalık raporu (Can'ın "Benim hakkımda" ekranında görünür);
  - Can'ın sorusu;
  - bir kayıt özeti.

Komut sonunda giriş adresleri, bir kez üretilen parola ve her örneğin sonucu yazdırılır: anlatı üretildi mi, yoksa nedeni ne. Tohumlama API üzerinden yapılır: doğrulama, yetki ve RLS gerçek trafikte olduğu gibi uygulanır.
