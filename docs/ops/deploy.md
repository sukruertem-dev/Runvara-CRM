# Üretim kurulumu: flexacrm.net (tek sunucu, Docker Compose)

Bu kılavuz Flexa'yı bir Hetzner Cloud sunucusunda `flexacrm.net` alan adıyla yayına alır. Dosyalar:

| Dosya | Görev |
|---|---|
| `docker-compose.prod.yml` | Üretim yığını: Caddy (HTTPS), postgres, redis, SeaweedFS (S3), migrate (tek seferlik), api, automation, worker, web |
| `infra/caddy/Caddyfile` | Alan adları, Let's Encrypt, HSTS |
| `.env.production.example` | Ayar şablonu; sunucuda `.env.production` olur |
| `scripts/prod-env.mjs` | Şablondan `.env.production` yazar, sırları rastgele üretir |
| `infra/backup/pg-backup.sh` | Günlük `pg_dump` (+ isteğe bağlı ek dosyaları) yedeği |
| `infra/backup/restore-check.sh` | Aylık yedek tatbikatı: yedek dönüyor mu, RLS ve anahtarlar yerinde mi |
| `infra/observability/alerts.yml` | Prometheus alarm kuralları (`docs/ops/observability.md`) |

Yerel `docker-compose.yml`'den farkları: Mailpit yok (gerçek SMTP sağlayıcısı), postgres/redis/S3/api/web için açık port yok; dışarıya yalnızca Caddy 80/443 açılır. S3 kimlik doğrulamalı çalışır. Çerezler `Secure` ve `__Host-` önekli.

> **Güvenlik.** Parolaları, API anahtarlarını, SSH anahtarlarını ve `.env.production` içeriğini hiçbir sohbete, e-postaya, kayda ya da depoya yazmayın. Bütün komutları kendiniz çalıştırırsınız; sunucu erişimi kimseyle paylaşılmaz.

## 1. Alan adı düzeni

| Ad | Görev |
|---|---|
| `app.flexacrm.net` | Web arayüzü. Tarayıcı API'yi aynı köken üzerinden `/api` ile çağırır (`next.config.ts` rewrite → `api:4000`) |
| `api.flexacrm.net` | Doğrudan API: API anahtarlı istemciler, `/docs`, santral ve entegrasyon webhook'ları, ileride Data Servisi |
| `files.flexacrm.net` | Ek dosyaların imzalı indirme/yükleme adresleri (`S3_PUBLIC_ENDPOINT`) |
| `flexacrm.net`, `www.flexacrm.net` | `https://app.flexacrm.net` adresine kalıcı yönlendirme |

Operatör konsolu `https://app.flexacrm.net/operator` altındadır (B72).

### Tanıtım sitesi başka yerdeyse: flexacrm.com

`flexacrm.com` bugün başka bir sunucuda yayında olan tanıtım sitesidir (Lovable ile yapılmış, Cloudflare arkasında; DNS Name.com'da). Ürün bu siteye dokunmadan alt alan adlarına kurulur:

| Ad | Nerede | Görev |
|---|---|---|
| `flexacrm.com`, `www.flexacrm.com` | Tanıtım sitesi, olduğu gibi | Ürünü anlatır; "Giriş" ve "Ücretsiz deneyin" bağlantıları ürüne gider |
| `app.flexacrm.com` | Flexa sunucusu | Web arayüzü |
| `api.flexacrm.com` | Flexa sunucusu | API, santral webhook'ları, Data Servisi |
| `files.flexacrm.com` | Flexa sunucusu | Ek dosyalar |

1. **DNS (Name.com → Domains → flexacrm.com → DNS Records):** yalnız `app`, `api` ve `files` için `A` (ve varsa `AAAA`) kaydı ekleyin. `@` ve `www` kayıtlarına, Lovable'ın doğrulama kayıtlarına dokunmayın. Cloudflare yalnız tanıtım sitesinin önündedir; bu üç kayıt doğrudan sunucuyu göstermelidir, yoksa sertifika alınamaz.
2. **`.env.production`:**

   ```sh
   FLEXA_DOMAIN=flexacrm.com
   FLEXA_APEX=none                      # flexacrm.com ve www tanıtım sitesinde kalır; bu sunucu onlar için sertifika istemez
   API_PUBLIC_URL=https://api.flexacrm.com
   WEB_BASE_URL=https://app.flexacrm.com
   CORS_ORIGINS=https://app.flexacrm.com
   ACME_EMAIL=<ekibin posta kutusu>
   MAIL_FROM=Flexa <no-reply@flexacrm.com>
   VAPID_SUBJECT=mailto:no-reply@flexacrm.com
   ```

3. **E-posta:** `flexacrm.com` alan adında bugün posta (MX) kaydı yok. İşlemsel e-posta sağlayıcısında gönderici alan adı olarak `flexacrm.com`'u ekleyip aşağıdaki SPF, DKIM ve DMARC kayıtlarını Name.com'a yazın. Lovable sitesi e-posta göndermiyorsa SPF'de başka `include:` gerekmez.
4. **Tanıtım sitesindeki bağlantılar** (Lovable'da düzenlenir):
   - "Giriş yap" → `https://app.flexacrm.com/login`
   - "Ücretsiz deneyin" / "Hesap oluştur" → `https://app.flexacrm.com/signup`
   - Geliştiriciler için API belgeleri → `https://api.flexacrm.com/docs`
5. **Sitedeki iletişim formundan aday kaydı:** form, Flexa'da aday (lead) açabilir. Bunu tarayıcıdan değil, sitenin sunucu tarafından (ör. Lovable'ın bağlı olduğu Supabase Edge Function) yapın:
   - Flexa'da **Ayarlar → Webhook ve API anahtarları** ile yalnız `write` kapsamlı bir anahtar oluşturun. Anahtar, onu oluşturan kişinin yetkileriyle çalışır; Admin yerine yetkisi daha dar bir hesapla oluşturmayı tercih edin.
   - Anahtarı sitenin gizli ayarına (secret) yazın; sayfa koduna, depoya ya da sohbete yazmayın.
   - Sunucu fonksiyonu `POST https://api.flexacrm.com/v1/leads` isteğini `Authorization: Bearer <anahtar>` ile gönderir. Gövde örneği: `{"firstName":"…","lastName":"…","company":"…","segment":"b2b","source":"web","contactPoints":[{"kind":"email","value":"…"}]}`.
   - Gelen adaylar Flexa'da otomasyon kurallarıyla atanabilir ve bildirim üretebilir.

Bu düzende aşağıdaki bölümlerdeki `flexacrm.net` adlarını `flexacrm.com` olarak okuyun; `flexacrm.com` → `app` yönlendirmesi ile ilgili kontrol (§6) atlanır.

## 2. DNS kayıtları

Sunucuyu oluşturduktan sonra (§3) Hetzner panelinde görünen IPv4 ve IPv6 adresleriyle alan adı sağlayıcınızın DNS panelinde:

| Tür | Ad | Değer | TTL |
|---|---|---|---|
| A | `@` | sunucu IPv4 | 300 |
| A | `app` | sunucu IPv4 | 300 |
| A | `api` | sunucu IPv4 | 300 |
| A | `files` | sunucu IPv4 | 300 |
| A | `www` | sunucu IPv4 | 300 |
| AAAA | `@`, `app`, `api`, `files`, `www` | sunucu IPv6 (`…::1`) | 300 |

- Google Search Console'un `TXT` doğrulama kaydını silmeyin.
- Alan adında `CAA` kaydı varsa `0 issue "letsencrypt.org"` ekleyin; yoksa gerek yok.
- Kontrol: `nslookup app.flexacrm.net` sunucu IP'sini göstermeden §6'ya geçmeyin; Let's Encrypt sertifikası DNS doğru olmadan alınamaz.
- İsteğe bağlı: Hetzner panelinde sunucunun ters DNS (PTR) kaydını `app.flexacrm.net` yapın.

### E-posta kayıtları (SPF, DKIM, DMARC)

Flexa e-postaları (doğrulama, parola sıfırlama, bildirim, kampanya) bir işlemsel e-posta sağlayıcısından gönderir. Sağlayıcıda `flexacrm.net` gönderici alan adını ekleyin; size verdiği kayıtları DNS'e yazın.

| Kayıt | Postmark | Brevo | Amazon SES |
|---|---|---|---|
| SPF (`TXT @`) | Gerekmez; Postmark'ın verdiği `pm-bounces` CNAME'i (Return-Path) yeter | `v=spf1 include:spf.brevo.com ~all` | Özel MAIL FROM alt alanı (`mail.flexacrm.net`) için verilen `MX` + `TXT v=spf1 include:amazonses.com ~all` |
| DKIM | Verilen `…._domainkey` TXT kaydı | Verilen `brevo1._domainkey`, `brevo2._domainkey` CNAME'leri | Verilen 3 adet `…._domainkey` CNAME |
| SMTP | `smtp.postmarkapp.com:587`, kullanıcı ve parola = Server API Token | `smtp-relay.brevo.com:587`, SMTP anahtarı | `email-smtp.<bölge>.amazonaws.com:587`, SMTP kimlik bilgisi |

- Bir alan adında **tek** SPF kaydı olur; başka bir servis (ör. kurumsal posta) de gönderiyorsa `include:` ifadelerini aynı kayda ekleyin.
- DMARC (`TXT _dmarc`): önce `v=DMARC1; p=none; rua=mailto:dmarc@flexacrm.net`, iki-üç hafta raporlar temiz gelince `p=quarantine`.
- Hetzner yeni projelerde dışarı 25 ve 465 portlarını kapatır; SMTP için **587** kullanın.
- Sağlayıcı alan adını "doğrulandı" göstermeden kayıt e-postaları gelmez; ilk Admin hesabı (§7) bunu bekler.

## 3. Sunucu (Hetzner Cloud)

1. **SSH anahtarı** kendi bilgisayarınızda: `ssh-keygen -t ed25519`. Yalnızca **açık** anahtarı (`.pub`) Hetzner Console → Security → SSH Keys'e ekleyin. Özel anahtar bilgisayarınızdan çıkmaz.
2. **Sunucu**: Ubuntu 24.04, en az 4 vCPU / 8 GB RAM (ör. CX32 ya da CPX31), konum Nürnberg/Falkenstein/Helsinki. Hacim gerekirse sonra Volume eklenir. Yedek (Backups) seçeneğini açın.
3. **Güvenlik duvarı** (Hetzner Firewall): gelen TCP 22 (yalnızca kendi IP'niz), TCP 80, TCP 443, UDP 443. Docker yayınlanan portlarda `ufw`'yu atladığı için sunucu içi `ufw` yerine bu bulut güvenlik duvarını kullanın.
4. Bağlanın ve temel ayarlar:

   ```sh
   ssh root@<sunucu-ip>
   apt update && apt -y upgrade && apt -y install git unattended-upgrades
   dpkg-reconfigure -plow unattended-upgrades
   # Derleme sırasında bellek taşmasın diye 4 GB swap
   fallocate -l 4G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
   echo '/swapfile none swap sw 0 0' >> /etc/fstab
   ```

5. **Docker** (resmî apt deposu, docs.docker.com/engine/install/ubuntu):

   ```sh
   install -m 0755 -d /etc/apt/keyrings
   curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
   echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo $VERSION_CODENAME) stable" > /etc/apt/sources.list.d/docker.list
   apt update && apt -y install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
   docker compose version
   ```

6. **Çalıştırma kullanıcısı** (root ile uygulama çalıştırmayın):

   ```sh
   adduser --disabled-password --gecos "" flexa
   usermod -aG docker flexa          # docker grubu root yetkisine denktir; bu kullanıcıyı kimseyle paylaşmayın
   mkdir -p /home/flexa/.ssh && cp ~/.ssh/authorized_keys /home/flexa/.ssh/ && chown -R flexa:flexa /home/flexa/.ssh
   mkdir -p /opt/flexa /var/backups/flexa && chown flexa:flexa /opt/flexa /var/backups/flexa
   # Parolayla SSH girişini kapatın
   sed -i 's/^#\?PasswordAuthentication .*/PasswordAuthentication no/' /etc/ssh/sshd_config && systemctl reload ssh
   ```

Bundan sonra `ssh flexa@<sunucu-ip>` ile çalışın.

## 4. Kod ve ayarlar

```sh
git clone --branch main https://github.com/sukruertem-dev/Runvara-CRM.git /opt/flexa
cd /opt/flexa
# Sunucuda Node gerekmez: betik geçici bir Node konteynerinde çalışır.
docker run --rm -v "$PWD:/repo" -w /repo -u "$(id -u):$(id -g)" node:24-alpine node scripts/prod-env.mjs
chmod 600 .env.production
nano .env.production
```

`.env.production` içinde doldurmanız gerekenler:

- `SMTP_URL=smtp://<kullanıcı>:<parola>@<sağlayıcı-host>:587` (§2 tablosu; paroladaki özel karakterleri URL kodlayın, ör. `@` → `%40`).
- `ACME_EMAIL`: sertifika uyarılarını alacak gerçek bir posta kutusu.
- Alan adı ayarları (`FLEXA_DOMAIN`, `API_PUBLIC_URL`, `WEB_BASE_URL`, `CORS_ORIGINS`) şablonda `flexacrm.net` için hazırdır.

Bu dosyanın, özellikle `FLEXA_MASTER_KEY` değerinin bir kopyasını parola yöneticinize (ör. 1Password, Bitwarden) kaydedin. Anahtar kaybolursa yedekler de açılamaz. Dosyayı yeniden üretmeyin: betik var olan dosyanın üzerine yazmayı reddeder.

Kısaltma (her oturumda `cd /opt/flexa` ile kullanın):

```sh
echo "alias fx='docker compose -f docker-compose.prod.yml --env-file .env.production'" >> ~/.bashrc && . ~/.bashrc
fx config --quiet && echo "ayarlar tamam"
```

## 5. Görüntüleri derleme

Derlemeleri teker teker yapın (bellek):

```sh
fx build migrate     # API görüntüsü (api ve automation da bunu kullanır)
fx build worker
fx build web
```

## 6. İlk çalıştırma ve migration

```sh
fx up -d
fx ps                # hepsi "healthy"; migrate ve s3-init "exited (0)"
fx logs migrate      # "migrations: N applied ..."
fx logs -f caddy     # sertifika alımı: "certificate obtained successfully"
```

`migrate` her `up` çağrısında bekleyen migration'ları uygular ve çıkar; api, worker ve automation ancak o başarılı bitince başlar. İlk açılışta postgres `infra/postgres/init` ile `flexa_owner`, `flexa_app`, `flexa_relay` rollerini `.env.production` parolalarıyla oluşturur (yalnızca boş veri dizininde).

Kontroller:

- `https://app.flexacrm.net/login` açılıyor, kilit simgesi geçerli.
- `https://flexacrm.net` → `app.flexacrm.net`'e yönleniyor.
- `curl -s https://api.flexacrm.net/readyz` başarılı.

## 7. İlk Admin ve operatör hesabı

1. `https://app.flexacrm.net/signup` ile kendi şirketinizin tenant'ını ve Admin hesabını oluşturun. Doğrulama e-postası SMTP'den gelir; gelmezse `fx logs worker` ve sağlayıcının etkinlik ekranına bakın.
2. Giriş yapın, **Ayarlar → Güvenlik** bölümünden iki adımlı doğrulamayı (TOTP) açın ve kurtarma kodlarını saklayın. Operatör uç noktaları ikinci faktörle açılmış oturum ister.
3. Bu hesabı platform operatörü yapın (operatörler API'den oluşturulmaz; sahip bağlantısıyla eklenir):

   ```sh
   fx run --rm --no-deps migrate node node_modules/@flexa/db/dist/cli.js operator grant <sizin-e-postanız>
   ```

   Çıktı `granted` olmalı. Çıkış yapıp yeniden girin (parola + TOTP); konsol `https://app.flexacrm.net/operator`.
4. Diğer kullanıcıları tenant içinden **Ayarlar → Davetler** ile çağırın. Bir operatörü kaldırmak: aynı komut `operator revoke <e-posta>`.

Not: `/signup` herkese açıktır; alan adını duyuran herkes kendi tenant'ını açabilir. Kayıtları kapatmak için şu an bir ayar yok; operatör konsolundan tenant'lar izlenir ve askıya alınabilir.

## 8. Yedekleme

```sh
chmod +x infra/backup/pg-backup.sh
infra/backup/pg-backup.sh --with-files      # elle bir kez deneyin
crontab -e
# her gece 03:15 veritabanı, pazar günleri ek dosyalar da:
15 3 * * 1-6 /opt/flexa/infra/backup/pg-backup.sh >> /var/backups/flexa/backup.log 2>&1
15 3 * * 0   /opt/flexa/infra/backup/pg-backup.sh --with-files >> /var/backups/flexa/backup.log 2>&1
```

- Betik `pg_dump --format=custom --create` ile tüm veritabanını (roller hariç; roller `.env.production`'dan yeniden oluşur) yazar, dökümü `pg_restore --list` ile sınar, `BACKUP_KEEP_DAYS` günden eskileri siler.
- **Yedek tatbikatı:** ayda bir son yedeği geçici bir veritabanına döndürüp denetler, sonra siler; canlı veritabanına dokunmaz. Diskte veritabanı kadar boş yer ister (`docs/ops/runbook.md`):

  ```sh
  30 4 1 * * /opt/flexa/infra/backup/restore-check.sh >> /var/backups/flexa/restore-check.log 2>&1
  ```
- Yedekleri sunucu dışına kopyalayın (ör. Hetzner Storage Box'a `rsync`/`rclone`). Aynı diskteki yedek sunucu kaybında işe yaramaz.
- Yedekler şifreli alanları şifreli tutar; açmak için aynı `FLEXA_MASTER_KEY` gerekir.
- Tek tenant'ın geri yüklenmesi ayrı süreçtir: `docs/ops/tenant-restore.md`.

## 9. Güncelleme

```sh
cd /opt/flexa
infra/backup/pg-backup.sh                 # önce yedek
git pull --ff-only
fx build migrate && fx build worker && fx build web
fx run --rm migrate node node_modules/@flexa/db/dist/cli.js migrate-status   # bekleyenler; "modified" boş olmalı
fx run --rm migrate                       # göçler; eski sürüm çalışmaya devam eder. Hata verirse burada durun
fx up -d                                  # servisler yeni görüntüyle açılır
fx ps
docker image prune -f
```

Güncelleme sırasında birkaç saniyelik kesinti olur. `.env.example`'a yeni bir ayar eklenmişse sürüm notlarına bakıp `.env.production`'a da ekleyin; `fx config --quiet` eksik zorunlu ayarı söyler.

Geri alma: `git checkout <önceki-commit>`, yeniden derleyip `fx up -d`. Migration'lar geri alınmaz ve gerekmez: bir sürüm yalnız genişleten şema değişikliği getirir, önceki sürüm yeni şemayla çalışır (ADR-0029). Sürüm notu "daraltan göç" diyorsa §10 ile güncelleme öncesi yedeğe dönün. Göç başarısız olursa: `docs/ops/runbook.md`.

## 10. Yedekten dönüş (tüm veritabanı)

```sh
cd /opt/flexa
fx stop caddy web api automation worker
fx exec -T postgres dropdb -U postgres --force flexa
fx exec -T postgres pg_restore -U postgres -d postgres --create --exit-on-error < /var/backups/flexa/flexa-<zaman>.dump
fx exec -T postgres psql -U postgres -d flexa -c ANALYZE   # yedekte sorgu istatistikleri yoktur; onsuz ilk listeler zaman aşımına uğrayabilir
fx up -d
```

`--create` veritabanını sahibi (`flexa_owner`) ve bağlantı izinleriyle birlikte yeniden kurar. Yeni bir sunucuya dönüyorsanız önce §3–§6'yı **aynı** `.env.production` ile uygulayın (roller ve `FLEXA_MASTER_KEY` aynı olmalı), sonra bu adımları çalıştırın.

Ek dosyalar:

```sh
fx stop s3 api automation
docker run --rm -v flexa_s3data:/data alpine:3.22 sh -c 'rm -rf /data/* && tar -xzf - -C /data' < /var/backups/flexa/files-<zaman>.tar.gz
fx up -d
```

## 11. Sorun giderme

| Belirti | Bakılacak yer |
|---|---|
| Sertifika alınamıyor | DNS kayıtları sunucuyu gösteriyor mu; 80 ve 443 güvenlik duvarında açık mı; `fx logs caddy` |
| Servis "unhealthy" | `fx logs <servis>`; eksik/yanlış ayar açılışta Zod hatasıyla listelenir (değerler yazılmaz) |
| E-posta gitmiyor | `fx logs worker`; SMTP portu 587 mi; sağlayıcıda alan adı doğrulandı mı |
| Ek dosya indirilemiyor | `files.flexacrm.net` DNS kaydı ve sertifikası; `fx logs s3` |
| Disk doluyor | `docker system df`; günlükler servis başına 50 MB ile sınırlı; eski yedekler `BACKUP_KEEP_DAYS` |

Olay adımları (kesinti, kuyruk, telefoni, tenant ve yetki olayı): `docs/ops/runbook.md`.

## Bu kurulumda olmayanlar

- ClamAV: ek dosyalar `unscanned` işaretlenir, `clean` sayılmaz. Gerekirse `CLAMAV_HOST` ile bir clamd konteyneri eklenir (≈1,5 GB RAM).
- OpenTelemetry dışa aktarımı (`OTEL_EXPORTER_OTLP_ENDPOINT`) ve merkezi günlük toplama.
- Yüksek erişilebilirlik: tek sunucu; kesintisiz güncelleme ve çoklu düğüm ayrı bir çalışma.
- Raporlar için okuma kopyası (ADR-0028). Raporlar birincil veritabanında kendi bağlantı havuzlarıyla çalışır. Bir PostgreSQL okuma kopyası kurulursa API'ye şu ayarlar verilir:
  - `REPORT_DATABASE_URL`: `flexa_app` rolüyle okuma kopyası adresi.
  - İsteğe bağlı: `REPORT_POOL_MAX` (6), `REPORT_STATEMENT_TIMEOUT_MS` (15 000), `REPORT_TENANT_CONCURRENCY` (3), `REPORT_CACHE_SECONDS` (120).
- Yük ayarları (P13b, `docs/perf/README.md`):
  - `TELEPHONY_TENANT_CONCURRENCY` (4): bir API sürecinin aynı kiracıdan aynı anda işlediği santral olayı. API havuzu 20 bağlantıdır; bir kiracının patlaması havuzun en çok bu kadarını tutar.
  - `DATASERVICE_LOOKUP_TIMEOUT_MS` (120): Data Servisi aramasının bütçesi. Aşılırsa santrale 504 ve `Retry-After: 0` döner, santral varsayılan akışına geçer.
- Dayanıklılık ve izleme ayarları (P13c):
  - `METRICS_TOKEN` (boş): `GET /metrics` token'ı, en az 32 karakter. Boşsa uç yoktur. Prometheus bu kurulumda yoktur; nasıl bağlanacağı `docs/ops/observability.md`'dedir.
  - `REDIS_COMMAND_TIMEOUT_MS` (1000): istek yolundaki bir Redis komutunun bütçesi. Aşılırsa istek asılmaz (ADR-0029).
