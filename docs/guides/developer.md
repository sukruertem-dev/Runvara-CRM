# Geliştirici kılavuzu

Önce [`CLAUDE.md`](../../CLAUDE.md) içindeki değişmez kuralları ve [mimariyi](../architecture.md) okuyun. Mimari bir kararı değiştiriyorsanız yeni bir ADR yazın.

## Komutlar
| Komut | Ne yapar | Docker |
|---|---|---|
| `pnpm build` | Bütün paketleri derler; diğer komutlardan önce bir kez gerekir | hayır |
| `pnpm typecheck`, `pnpm lint` | Tip ve kural denetimi | hayır |
| `pnpm test` | Birim testleri | hayır |
| `pnpm test:int` | Entegrasyon: geçici PostgreSQL, Redis ve SeaweedFS kapsayıcıları | evet |
| `pnpm check` | Kontrast, yetki matrisi, modül kataloğu, Data Servisi sözleşmesi, AI eval, sır taraması, sürüm, API koleksiyonu | hayır |
| `pnpm test:coverage` | Karar paketlerinin kapsam eşikleri | hayır |
| `pnpm e2e` | Çalışan Compose yığınına karşı Playwright | evet |

- Tek entegrasyon dosyası: `cd apps/api` ve `npx vitest run -c vitest.int.config.ts test/crm.int.test.ts`.
- E2E öncesi hız sınırlarını yükseltin: `RATE_LIMIT_PER_MINUTE=20000 AUTH_RATE_LIMIT_PER_MINUTE=2000 docker compose up -d --wait`.
- Docker belleği azsa (4 GB civarı) imajları tek tek derleyin ve entegrasyon testinden önce yığını durdurun (`docker compose stop`).
- Ekran görüntüsü testi Linux kapsayıcısında çalışır: `node scripts/e2e-visual.mjs`.

## Çalışma akışı
1. `main`'den dal açın: `feat/…`, `fix/…`, `docs/…`.
2. Commit iletisi Conventional Commits biçimindedir; husky denetler.
3. PR hedefi `main`'dir. CI'daki bütün işler yeşil olmalıdır.

## Yeni bir uç eklemek
1. İstek ve yanıt şemasını `packages/contracts/src` altında Zod ile yazın.
2. Ucu `packages/contracts/src/endpoints.ts` kataloğuna ekleyin. OpenAPI buradan üretilir.
3. Denetleyiciyi ve servisi `apps/api/src/modules/<modül>` altında yazın. Girdi `ZodPipe` ile doğrulanır.
4. Veriye yalnız `withTenant` içinde erişin. Yetki için `can()` ve `predicate()` kullanın.
5. Hata kuralı: görünmeyen kayıt 404, görünür ama yetkisiz eylem 403, kapalı modül 404 `MODULE_DISABLED`.
6. `node scripts/api-collection.mjs --write` ile koleksiyonu yenileyin; yoksa `pnpm check` kırılır.

## Yeni bir izin eklemek
1. İzni `packages/modules/src/catalog.json` içindeki modüle ekleyin.
2. `docs/enterprise/permission-matrix.yaml` içinde hangi rolün hangi kapsamda aldığını yazın.
3. `node scripts/check-permission-matrix.mjs` ve `node scripts/check-module-catalog.mjs` ile doğrulayın.
4. Kaynak matriste olmayan izinleri `docs/assumptions.md` içine yazın.

## Alan eklemek
- **Tek bir çalışma alanına özel alan** için kod gerekmez: Ayarlar → Özel alanlar ya da `/v1/custom-fields`.
- **Ürün alanı** için sırayla: göç, `packages/db/src/schema*.ts`, sözleşme, servis, ekran, test. Alan bazı rollerden gizlenecekse alan politikasına ekleyin.

## Yeni bir nesne eklemek
1. Göç: tabloda `tenant_id` (ve gerekiyorsa `segment`), `FORCE ROW LEVEL SECURITY`, politika ve yabancı anahtar indeksleri. `packages/db/test` indeks ve izolasyon kurallarını denetler.
2. Modül kataloğunda kaynak ve izinler; matriste roller.
3. Sözleşme, katalog ve servis. Değişiklikler aynı işlemde outbox olayına yazılır.
4. Arama, rapor, dışa aktarma ve kişisel veri silme kapsamını tek tek düşünün.
5. Testler: kiracı sızıntısı, segment, rol kapsamı ve kapalı modül.

## Göçler
- Dosyalar `packages/db/migrations/NNNN_ad.sql`; sıra numarasıyla bir kez çalışır. Birleşmiş göç değiştirilmez.
- Göç yalnız ileri yönlüdür ve bir sürüm yalnız genişletir ([ADR-0029](../adr/0029-bagimlilik-kesintisi-ve-ileri-yonlu-goc.md)). Sütun ya da tablo silmek bir sonraki sürüme kalır.
- Büyük tabloda indeks: ilk satıra `-- no-transaction` yazın ve `CREATE INDEX CONCURRENTLY IF NOT EXISTS` kullanın.
- Global tablo eklemek ADR ister (mimari §6).

## Arayüz
- Renkler yalnız `packages/ui/tokens.json` içinden gelir.
- Metinler `apps/web/lib/messages-*.ts` dosyalarındadır; Türkçe ve İngilizce birlikte eklenir.
- Her ekran boş, yükleniyor, hata ve yetkisiz durumlarını gösterir. Yeni ekranın E2E testi erişilebilirlik taraması içerir.

## Sürüm
Ürün sürümü kök `package.json` içindedir.
1. Kök sürümü değiştirin ve `node scripts/check-version.mjs --write` çalıştırın.
2. `CHANGELOG.md` içine bölüm ekleyin.
3. `node scripts/api-collection.mjs --write` çalıştırın (`pnpm build` sonrasında).

Modül kataloğundaki `version` modülün kendi sürümüdür; Data Servisi sözleşmesinin sürümü de ayrıdır.
