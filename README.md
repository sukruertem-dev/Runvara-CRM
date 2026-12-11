# Flexa

Çok kiracılı CRM, görev yönetimi, B2B/B2C satış, çağrı merkezi ve AI asistan platformu. Sürüm: 1.0.0 ([değişiklikler](CHANGELOG.md), [sürüm notu](docs/release/1.0.0.md)).

Her çalışma alanı yalnız ihtiyacı olan modülleri açar. Kapalı modülün ekranı, API'si ve işi yoktur.

## Hızlı başlangıç
Gerekenler: Node.js 24 ve üstü, pnpm 10 (`npm i -g pnpm@10.34.9`), Docker Desktop (Compose v2).

```bash
pnpm install
pnpm demo
```

Bu komut `.env` dosyasını rastgele sırlarla üretir, imajları derler, yığını açar ve üç örnek çalışma alanı kurar. Kişilerin adresleri ve parola komutun sonunda yazılır. Ayrıntı: [`docs/guides/demo.md`](docs/guides/demo.md).

Örnek veri istemiyorsanız:
```bash
pnpm install
node scripts/dev-env.mjs
docker compose build migrate
docker compose build worker
docker compose build web
docker compose up --wait
```

| Servis | Adres (varsayılan port) |
|---|---|
| Web | http://localhost:3000 |
| API belgesi | http://localhost:4000/docs · `/openapi.json` |
| Gelen e-postalar (Mailpit) | http://localhost:8025 |

Port çakışırsa `.env` içine `FLEXA_WEB_PORT`, `FLEXA_API_PORT`, `FLEXA_PG_PORT`, `FLEXA_REDIS_PORT`, `FLEXA_MAILPIT_PORT` ya da `FLEXA_S3_PORT` yazın.

## Kılavuzlar
| Okur | Belge |
|---|---|
| Herkes | [Kullanıcı kılavuzu](docs/guides/user.md), [AI asistan](docs/ai/user-guide.md) |
| Çağrı temsilcisi | [Çağrı temsilcisi kılavuzu](docs/guides/call-agent.md), [dialer ve kalite](docs/guides/dialer-qa.md) |
| Yönetici | [Yönetici paneli](docs/guides/manager.md), [raporlar](docs/guides/reports.md), [AI raporları](docs/ai/manager-guide.md) |
| Admin | [Admin kılavuzu](docs/guides/admin.md), [içe aktarma](docs/guides/import.md), [AI ayarları](docs/ai/admin-guide.md) |
| Santral yöneticisi | [Webhook ile santral](docs/integrations/webhook-pbx.md), [Asterisk](docs/integrations/asterisk.md), [Data Servisi](docs/integrations/data-service.md) |
| Geliştirici | [Geliştirici kılavuzu](docs/guides/developer.md), [mimari](docs/architecture.md), [API koleksiyonu](docs/api/flexa.postman_collection.json) |
| İşletme | [Dağıtım](docs/ops/deploy.md), [runbook](docs/ops/runbook.md), [gözlemlenebilirlik](docs/ops/observability.md), [anahtar döndürme](docs/security/key-rotation.md) |

Bilinen sınırlar ve sonraki işler: [`docs/roadmap.md`](docs/roadmap.md).

## Güvenlik (özet)
- Kiracı bilgisi yalnız doğrulanmış kimlikten gelir.
- Uygulamanın veritabanı rolü satır düzeyi güvenliği (RLS) atlayamaz.
- Yetki kararı tek yerdedir: `packages/authz`.

Ayrıntı: [`docs/adr/`](docs/adr/README.md), [`docs/security/`](docs/security/owasp-checklist.md).

## Lisans
Tescilli yazılım; tüm hakları saklıdır. Ayrıntı: [`LICENSE`](LICENSE).
