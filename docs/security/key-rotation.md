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
6. **Yedekler:** eski anahtarla alınmış veritabanı yedekleri eski anahtarla açılır. Yedeklerin saklama süresi boyunca eski anahtarı ayrı ve kilitli tutun ya da yedekleri yenileyin (P13c).

## Kanıt
`apps/api/test/key-rotation.int.test.ts` şu adımları doğrular:
- iki anahtarla okuma;
- döndürme;
- tekrar çalıştırmanın bir şey yapmaması;
- yeni anahtarla TOTP girişi ve kiracı anahtarı;
- eski anahtarın artık açamaması.

`packages/security/src/security.test.ts` anahtar halkasını birim düzeyinde sınar.

## Kiracı veri anahtarı (DEK) döndürme
DEK'ler sürümlüdür (`tenant_keys.version`, `retired_at`). Bir kiracının DEK'ini döndürmek için o DEK ile şifreli sırların yeni sürüme taşınması gerekir: webhook, SSO, telefoni ve kayıtlar. Bu, P13c'deki operasyon araçlarıyla ele alınır (B183).
