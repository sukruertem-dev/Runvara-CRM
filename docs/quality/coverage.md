# Test kapsamı (P13b)

> Üretildi: 2026-12-09T19:47:27.401Z · `pnpm test:coverage` · paketlerin birim testleri, V8 kapsamı (`src/**/*.ts`, testler ve üretilen dosyalar hariç).
> Eşikler `docs/quality/coverage-thresholds.json` dosyasındadır; altına düşen paket CI'ı kırar. API ve web, birim kapsamı yerine entegrasyon ve E2E testleriyle doğrulanır.

| Paket | Satır (%) | Dal (%) | Eşik (satır / dal) | Sonuç |
|---|---|---|---|---|
| authz | 80.8 | 95.9 | 78 / 93 | ✅ |
| query-lang | 99.1 | 95.7 | 97 / 93 | ✅ |
| workflow | 100.0 | 97.7 | 98 / 95 | ✅ |
| sla | 100.0 | 96.3 | 98 / 94 | ✅ |
| security | 92.0 | 87.7 | 90 / 85 | ✅ |
| ai-gateway | 93.1 | 82.5 | 90 / 80 | ✅ |
