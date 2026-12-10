# Ana anahtar (KEK) döndürme runbook'u

Anahtar düzeni (ADR-0003 §7):
- **Kiracı anahtarı:** her kiracının veri anahtarı (DEK), platform ana anahtarıyla (`FLEXA_MASTER_KEY`, KEK) sarılı olarak `tenant_keys` tablosunda durur.
- **DEK ile şifreli:** webhook, SSO ve telefoni sırları ile çağrı kayıtları.
- **Kullanıcı sırları:** TOTP sırları, KEK'ten türetilen amaç anahtarıyla (`mfa`) şifrelidir.

Döndürme yalnızca **sarmayı** değiştirir: DEK'ler aynı kalır, onlarla şifreli hiçbir veri yeniden şifrelenmez. Kesintisizdir.

## Ne zaman
- Yılda bir, plan dahilinde.
- KEK'in sızdığından şüphelenildiğinde: hemen. Ayrıca `incident-response` sürecini başlatın.
- KEK'e erişimi olan bir kişi ayrıldığında.

## Adımlar
1. **Yeni anahtar üretin.** Anahtarı yalnızca sır kasasına yazın; sohbete, bilete ya da depoya yazmayın.
   ```powershell
   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
   ```
2. **İki anahtarla dağıtın:** `FLEXA_MASTER_KEY` = yeni, `FLEXA_MASTER_KEY_PREVIOUS` = eski. API, worker ve otomasyon yeniden başlar.
   - Okuma iki anahtarla da çalışır.
   - Yeni yazılan her şey yeni anahtarla yazılır: yeni kiracılar ve yeni TOTP kayıtları.
3. **Döndürmeyi çalıştırın** (sahip bağlantısı, tek transaction):
   ```powershell
   docker compose -f docker-compose.prod.yml run --rm -e FLEXA_MASTER_KEY -e FLEXA_MASTER_KEY_PREVIOUS migrate node node_modules/@flexa/db/dist/cli.js rotate-master-key
   ```
   - Çıktı: kaç kiracı anahtarı ve TOTP sırrının yeniden sarıldığı, kaçının zaten güncel olduğu.
   - Yeniden çalıştırmak güvenlidir.
   - Herhangi bir satır iki anahtarla da açılamazsa hiçbir şey değişmez (geri alınır); bu bir olaydır, inceleyin.
4. **Doğrulayın:** ikinci bir çalıştırma "0 yeniden sarıldı" demeli. Bir TOTP girişi ve bir webhook sırrı yenileme denenir.
5. **Eski anahtarı kaldırın:** `FLEXA_MASTER_KEY_PREVIOUS` boş bırakılır ve yeniden dağıtılır. Eski anahtarı sır kasasından silin.
6. **Yedekler:** eski anahtarla alınmış veritabanı yedekleri eski anahtarla açılır. Yedeklerin saklama süresi boyunca eski anahtarı ayrı ve kilitli tutun ya da yedekleri yenileyin. Bir yedeğin hangi anahtarla açıldığını yedek tatbikatı söyler (`infra/backup/restore-check.sh`, `docs/ops/runbook.md`).

## Kanıt
`apps/api/test/key-rotation.int.test.ts` şu adımları doğrular:
- iki anahtarla okuma;
- döndürme;
- tekrar çalıştırmanın bir şey yapmaması;
- yeni anahtarla TOTP girişi ve kiracı anahtarı;
- eski anahtarın artık açamaması.

`packages/security/src/security.test.ts` anahtar halkasını birim düzeyinde sınar.

## Kiracı veri anahtarı (DEK) döndürme
DEK'ler sürümlüdür (`tenant_keys.version`, `retired_at`). Her şifreli değer yazıldığı sürümü taşır (`key_version`) ve o sürümle okunur. Emekli sürüm yeni şifrelemede kullanılmaz, okunabilir kalır (P13c, B189).

### Ne zaman
- Bir kiracının anahtarının ya da sırlarının açığa çıktığından şüphelenildiğinde: o kiracı için hemen.
- KEK sızıntısında: önce KEK, sonra bütün kiracılar (`--all`).
- Plan dahilinde: yılda bir, KEK döndürmesinden sonra.

### Adımlar
1. **Yedek alın** (`infra/backup/pg-backup.sh`).
2. **Döndürmeyi çalıştırın** (sahip bağlantısı, kiracı başına tek transaction):
   ```powershell
   docker compose -f docker-compose.prod.yml run --rm -e FLEXA_MASTER_KEY migrate node node_modules/@flexa/db/dist/cli.js rotate-tenant-key <kiracı-kimliği>
   ```
   Bütün kiracılar için kimlik yerine `--all` yazılır. KEK döndürmesi sürüyorsa `-e FLEXA_MASTER_KEY_PREVIOUS` de verilir.
   - Yeni sürüm üretilir.
   - Webhook imza sırları (güncel ve önceki), OIDC istemci sırları, santral API token'ları ve webhook sırları yeni sürüme taşınır.
   - Eski sürümler emekliye ayrılır.
   - Bir satır açılamazsa o kiracı için hiçbir şey değişmez (geri alınır); bu bir olaydır, inceleyin.
   - Kesintisizdir: döndürme sırasında okuyan istek, satırın taşıdığı sürümle okur.
3. **Doğrulayın:**
   - çıktıda kiracı başına yeni sürüm, taşınan sır sayısı ve emekliye ayrılan sürüm sayısı yazar;
   - santral bağlantı testi (`POST /v1/telephony/providers/{id}/test`) ve bir webhook teslimatı denenir.
4. **Sırların kendisi sızdıysa:** DEK döndürmesi şifrelemeyi yeniler, sırların değerini değiştirmez. Kiracı Admin'i webhook ve santral sırlarını yeniler (`rotate-secret`), OIDC istemci sırrını kimlik sağlayıcısında değiştirir.

### Kayıtlar
Çağrı kayıtları büyük nesnelerdir. Yeniden şifrelenmezler, yazıldıkları sürümle okunurlar. Bu nedenle emekli sürümler silinmez. Kaydın saklama süresi dolunca (`delete_after`) nesne silinir; o sürüme bağlı başka değer kalmaz.

### Kanıt
`apps/api/test/tenant-key-rotation.int.test.ts`:
- sırların hepsi yeni sürüme taşınır;
- santral imzalı geri çağrısı kabul edilir, bağlantı testi geçer;
- OIDC sırrı okunur;
- webhook sırları açılır;
- eski sürümle saklanmış kayıt dinlenir;
- döndürmeden sonraki yazmalar tutarlıdır;
- ikinci döndürme çalışır.
