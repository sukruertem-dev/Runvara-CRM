# ADR-0029: Bağımlılık kesintisinde davranış ve ileri yönlü göçler

- Durum: Kabul edildi · Tarih: 2026-12-09 · Kapsam: F8 + G10 (P13c) · Gereksinimler: Faz 8 dayanıklılık (kaos, migration geri alma), ADR-0009 §hız sınırı (kısmen değiştirir), ADR-0002 (tamamlar)

## Bağlam
P13c kaos ölçümü, API'nin Redis ve PostgreSQL bağlantılarını süreç içi bir TCP vekilinden geçirip kesti (`apps/api/test/chaos.int.test.ts`). Düzeltmeden önceki bulgular:
- **Redis kesintisi:** bütün API istekleri süresiz asılıyordu; Redis'e ihtiyaç duymayan okumalar da. Nedeni şuydu:
  - genel hız sınırı (`@fastify/rate-limit`) ve kiracı sınırı her istekte Redis'e soruyordu;
  - istemci `maxRetriesPerRequest: null` ile komutları sonsuza dek kuyrukta tutuyordu.
- **DB bağlantısı kopunca:** cevap 500 `INTERNAL` idi.
- **DB ağı asılınca:** istekler süresiz bekliyordu. Sunucu tarafı `statement_timeout` cevapsız bir ağda çalışmaz; istemcide bağlantı zaman aşımı da yoktu.
- **Süreç çökmesi riski:** bağlantı koptuğunda, havuzdan alınmış ama `error` dinleyicisi olmayan bir pg istemcisi yakalanmamış istisna atıyordu. Bu, süreci sonlandırır.

Göçler yalnız ileri yönlüdür (ADR-0002). Ancak bir sürüm geri alındığında şemanın ne olacağı ve büyük tablolarda kilit tutmadan indeks kurmanın yolu yazılı değildi. Çalıştırıcı bir dosyayı tek sorgu olarak gönderdiği için `CREATE INDEX CONCURRENTLY` kullanılamıyordu.

## Karar
1. **Redis istemcileri ikiye ayrılır** (`infra/redis.ts`):
   - **İstek yolu** (hız sınırları, giriş sayacı, idempotency, kuyruğa iş koyan üreticiler): komut zaman aşımı `REDIS_COMMAND_TIMEOUT_MS` (1000 ms) ve tek yeniden deneme.
   - **Engelleyici bağlantılar** (BullMQ worker'ları, abonelikler): `maxRetriesPerRequest: null`, zaman aşımı yok. Redis gelince kendiliğinden devam ederler.
2. **Kesintide hangi sınır açık kalır:**
   - **Kapasite sınırları açık kalır:** IP başına genel sınır, kiracı ve kullanıcı sınırı, API anahtarı sınırı. Bu süre içinde kullanım sayacı eksik kalır.
   - **Güvenlik sınırı kapalı kalır:** giriş denemesi sayacı (ADR-0009, 10 hata → 15 dk kilit). Redis yokken giriş 503 alır; kaba kuvvet koruması olmadan giriş yapılmaz. Açık oturumlar çalışmaya devam eder.
   - **Önbellek atlanır:** kayıt kotası önbelleği kullanılmaz, kota DB'den ölçülür.
   - **Diğer istekler:** Redis'e ihtiyaç duyan istekler (idempotency anahtarlı yazma, kuyruğa iş koyma) 503 alır.
3. **DB istemcisi asılmaz** (`packages/db/src/client.ts`):
   - bağlantı kurma 3 sn ile sınırlıdır;
   - TCP keepalive açıktır;
   - işlemin ilk deyimi (`BEGIN`) ve hazırlık yoklaması 3 sn içinde cevap almazsa bağlantı atılır.
   - Bu hatalar `DatabaseUnavailableError` olur.
   - Bozuk bir istemcinin `error` dinleyicisi kaldırılmaz; geç gelen kopma bildirimi süreci çökertmez.
4. **Bağımlılık hatası 503'tür:** problem filtresi DB ve Redis erişim hatalarını (ağ kodları, SQLSTATE 08xxx ve 57P0x, ioredis zaman aşımı ve kopukluk) `503 UPSTREAM_UNAVAILABLE` ve `Retry-After: 5` olarak döndürür.
   - İşlem içinde düşen bir yazma geri alınır; istemci tekrar dener.
   - `/readyz` 503 döner ve yük dengeleyici trafiği keser.
5. **Göçler ileri yönlüdür; geri alma uygulamayı geri almaktır:**
   - Bir sürüm yalnız genişleten değişiklik getirir: yeni tablo, yeni sütun (boş ya da varsayılanlı), yeni indeks, yeni fonksiyon.
   - Bir önceki sürüm yeni şemayla çalışabilmelidir.
   - Daraltan değişiklik (sütun ya da tablo silme, `NOT NULL` ekleme, ad değiştirme) en erken bir sonraki sürümde ve ayrı bir göçle yapılır.
   - Geri alma bir önceki imajı çalıştırmaktır. Son çare güncelleme öncesi yedektir.
6. **Kesintisiz indeks:**
   - `-- no-transaction` ile başlayan dosya deyim deyim çalışır; büyük tabloda indeks `CREATE INDEX CONCURRENTLY IF NOT EXISTS` ile kurulur.
   - Böyle bir dosya `$$` gövdesi içeremez.
   - Dosyadan sonra geçersiz indeks kalırsa göç kaydedilmez ve indeksin adı söylenir.
   - `migrate-status` bekleyen ve değişmiş göçleri gösterir.

## Alternatifler
- **Redis'te de sınırları kapalı tutmak:** Redis kesintisi bütün API'yi durdurur. Hız sınırı kapasite korumasıdır; birkaç dakikalık açık kalması, tam kesintiden daha az zararlıdır.
- **Giriş sayacını da açık tutmak:** kesinti sırasında parola deneme sınırı kalkar. Kesinti dışarıdan tetiklenebiliyorsa bu bir saldırı yolu olur.
- **Bellek içi yedek sayaç:** çok süreçli kurulumda tutarsızdır ve süreç başına sınır verir. Kesinti kısa olduğu için 503 yeterlidir.
- **İstemci tarafı `query_timeout`:** dışa aktarma (300 sn) ve rapor sorgularının uzun bütçeleriyle çatışır. Asılı ağ ilk deyimde yakalanır; işlemin ortasında asılan bağlantıyı keepalive bulur.
- **Aşağı yönlü (down) göçler:** veri kaybettiren geri alma yazmak ve sınamak, genişlet ve daralt düzeninden daha risklidir.

## Sonuçlar
- Redis kesintisinde okumalar ve çoğu yazma sürer. Giriş, idempotency anahtarlı yazma ve kuyruğa iş koyan istekler 503 alır. Olaylar outbox'ta bekler.
- DB kesintisinde istekler en geç birkaç saniyede 503 alır. Bağlantı gelince havuz kendini yeniler.
- Kesinti sırasında kullanım sayacı ve kota önbelleği eksik kalabilir; bir sonraki ölçümde DB'den düzelir.
- Kanıt:
  - `apps/api/test/chaos.int.test.ts` (iki bağımlılık, iki kesinti biçimi);
  - `packages/db/test/migrate.int.test.ts`;
  - runbook `docs/ops/runbook.md`.
