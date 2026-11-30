# Varsayımlar ve Açık Sorular

> Faz 0 + G0 · 2026-11-20. Kaynak §4 kural 3: varsayımla devam edilir; ilerlemeyi engelleyen belirsizlik için **tek toplu soru** sorulur (bkz. sonda "Toplu soru"). Bir varsayım değişirse bu dosya ve ilgili ADR güncellenir.

## A. Kaynak dokümandaki varsayılanlar (§10.2.4, §11.2.4) — kabul edildi

| # | Konu | Varsayım |
|---|---|---|
| A01 | "Data Servisi" | Santral/IVR için güvenli lookup + olay alma + toplu senkron (DS-01…09), ADR-0016 — Q1: onaylandı (2026-11-28, P10 planı) |
| A02 | İlk santral | Asterisk (ARI) + genel webhook CCaaS (Twilio uyumlu sözleşme) — Q2: onaylandı (2026-11-28): webhook CCaaS P10a, Asterisk P10c |
| A03 | Softphone | İlk sürümde isteğe bağlı; CTI birincil |
| A04 | Tenant izolasyonu | Paylaşımlı şema + RLS; kurumsal ayrı şema/DB yalnızca hazırlık (ADR-0003) |
| A05 | Yönetici birden çok ekip | Evet |
| A06 | Kullanıcı birden çok ekip | Evet, bir **birincil ekip** zorunlu |
| A07 | Yönetici silme | Yalnızca arşivler; kalıcı silme Admin |
| A08 | Rapor export'u | Varsayılan kapalı; Admin politikasıyla açılır |
| A09 | Çağrı kaydı dinleme | Varsayılan kapalı; yetkili Yönetici/Admin + tenant politikası |
| A10 | Canlı dinleme/devreye girme | Varsayılan kapalı; politika + bildirim/anons zorunlu (yerel mevzuat hukuk danışmanıyla doğrulanır) |
| A11 | B2C giden arama | Rıza + arama saati zorunlu; İYS benzeri sistemler için entegrasyon noktası (`consents.external_ref`), kapsam hukuk danışmanıyla |
| A12 | Erişimsiz kişiye mention | Anılamaz; "anınca erişim ver" Admin ayarıyla (varsayılan kapalı) |
| A13 | Çoklu para birimi | Evet; tenant ana para birimi + kur tablosu (ADR-0005 §6) |
| A14 | Maliyet/marj alanları | Satış ve Çağrı Temsilcisi'nden gizli (FLS) |
| A15 | "Açık kaynak AI" | Açık ağırlıklı model kendi altyapımızda; lisans eklemeden önce doğrulanır |
| A16 | AI donanımı | Ölçülerek belirlenir (G11), tahmin yapılmaz |
| A17 | AI dış sağlayıcı | Varsayılan kapalı, tenant Admin onayıyla |
| A18 | Embedding/vektör arama | İlk sürümde yok |
| A19 | Kişi bazlı AI raporu | Kendi raporu herkes; başkası için Yönetici (ekibi, segment dahilinde) ve Admin |
| A20 | Özel not | Başkasının raporuna/özetine girmez |
| A21 | Çağrı transkripti | Kapsam dışı (sonraki sürüm) |
| A22 | Özet saati | Kullanıcı saat diliminde 08:30 |
| A23 | Ham istem/yanıt | Saklanmaz; yalnızca üst veri |
| A24 | Çalışan bilgilendirme | Şeffaflık günlüğü zorunlu; metin tenant onaylı |
| A25 | AI çıktı dili | Kullanıcının arayüz dili |

## B. Faz 0 analizinde alınan ek kararlar

| # | Konu | Varsayım / karar | Bağ |
|---|---|---|---|
| B01 | Faz sırası | Faz 0 + G0 birlikte; Faz 4 ve G2 tek yetki motoru; bütünleşik plan | `phase-plan.md` |
| B02 | Yığın seçimi | NestJS + Fastify, Drizzle, PostgreSQL 18, SSE | ADR-0001/2/7 |
| B03 | Modül kapalı yanıtı | **Tüm modüller için** 404 `MODULE_DISABLED` (kaynak yalnızca AI için 404 diyordu; tutarlılık için genelleştirildi) | ADR-0014 |
| B04 | Özel not görünürlüğü | Yalnızca yazar okur (Admin dahil başkası okuyamaz); KVKK dışa aktarımında yazarın verisi | ADR-0004 §9 |
| B05 | Analist mention | Matris A'da "—": Analist mention oluşturamaz; yorum yazma da yok (salt okuma rolü) | permission-matrix A27 |
| B06 | `@ekip` mention | Yalnızca kayda erişimi olan üyeler bildirim alır; erişimsiz üyeler sessizce atlanır | ADR-0017 |
| B07 | Kuyruk kapsamı | Kuyruktaki kayıtlar + kuyruğa bağlanmış müşteriler + aktif/24 saat içindeki çağrının müşterisi | ADR-0004 §2 |
| B08 | Çağrı kısayolları | `Alt+` kombinasyonları (wireframes.md'de listelendi); tarayıcıyla çakışan `Alt+D/F/H/E` kullanılmaz | wireframes |
| B09 | Kontrast düzeltmeleri | Koyu `--accent`/`--b2c` → `#FF6B70`; yeni `--border-strong`, `--accent-btn-hover`, grafik token'ları; tam tema paritesi — **Q4 ile teyit isteniyor** | requirements-review §D |
| B10 | Varsayılan onay limitleri (seed) | Yönetici iskonto onay limiti %15, Satış Temsilcisi'nin onaysız iskontosu %8'e kadar | ADR-0021, seed |
| B11 | Varsayılan hız sınırı (seed) | Kullanıcı başına 600 istek/dk, tenant başına plan değeri | ADR-0012 |
| B12 | Operatör destek erişimi süresi | En fazla 8 saat, varsayılan 4 saat | ADR-0014 §6 |
| B13 | Elif (B2C Yönetici) – Zeynep'in siparişi | Aynı ekip + segment → erişebilir (kaynakta açıkça yazmıyor, kapsam tanımından türetildi) | Matris B |
| B14 | GraphQL | Kapsam dışı (kaynakta "isteğe bağlı") | ADR-0012 |
| B15 | Matris B export sütunu | Burak "Hayır", Selin "Evet": kullanıcı düzeyi `export_allowed` ile, politika açık demo tenant'ta | permission-matrix |
| B16 | Platform Operatörü konsolu | §12.3 modül ailesinde yok; ayrı uygulama (`apps/operator`), tenant modül kataloğunda yer almaz | ADR-0014 |
| B17 | Ülke ve telefon normalizasyonu | Varsayılan ülke tenant ülkesi (TR), E.164 | ADR-0005 §4 |
| B18 | Depo konumu | Depo OneDrive dışına, yerel `C:\Users\Casper\Projects\runvara` klasörüne taşındı (2026-11-20). OneDrive kopyası artık kullanılmıyor | R-25 |
| B19 | Ürün adı | Runvara → **Flexa** (2026-11-20, kullanıcı kararı); marka kaynağı `packages/ui/brand.json`, `docs/brand.md` | docs/brand.md |
| B20 | Flexa ikincil metin rengi | JSON'daki `#8B93A7` metin kontrastını sağlamadığından metinde `#646B7E`; `#8B93A7` metin dışı öğelerde | docs/brand.md §3 |
| B21 | Flexa logosu | Resmi SVG verildi (2026-11-20); açık zemin sürümü yalnızca yazı rengiyle, sembol yalnızca viewBox kırpmasıyla türetildi | docs/brand.md §2 |
| B22 | RQL ayrıntıları | Tırnaksız kelime metin değeri sayılır; `today()`/tarih değeri datetime alanında tüm yerel gün; boş `myTeams()` hiçbir şeyle eşleşmez; liste uç noktasında `ORDER BY` yerine `sort` parametresi | packages/query-lang |
| B23 | Görev yetki kapsamı (P2) | `own` = sahip, atanan veya oluşturan; ekip/kuyruk kapsamı P4'e kadar `own`'a daraltılır (fail-closed); başkasına görev vermek `reassign` (yalnızca Admin) | ADR-0004, docs/p2-plan.md §6 |
| B24 | Segment varsayılanı (P3) | Kullanıcı segment yetkisi P4'e kadar = tenant satış modu; tenant iki segmentte satıyorsa kayıt oluştururken segment zorunlu (`SEGMENT_REQUIRED`), tek segmentte otomatik | docs/p3-plan.md |
| B25 | Kayda bağlı görev/not segmenti | Görev ve not, bağlandığı kaydın segmentini devralır (kimlik kaydı iki segmentteyse segmentsiz); böylece gizli segmentin görevi/notu da gizlenir | ADR-0010, docs/p3-plan.md |
| B26 | Merge ve görünmeyen segment | Birleştirilen kayıtlardan biri çağıranın göremediği bir segmentteyse merge reddedilir (`MERGE_INVALID`): RLS altında taşınamayan satırlar silinmiş kayıtta kalmasın | docs/p3-plan.md |
| B27 | `*record*` kaynak daraltması | Matris A'daki `resources` listesi uygulanır (Çağrı Temsilcisi yalnızca lead ve kişi oluşturur; görev oluşturamaz) | permission-matrix.yaml A09 |
| B28 | Rol atamada `no_escalation` | Kayıt izinlerinde kapsam katı karşılaştırılır (own < {queue, team} < segment < all). Kayıt dışı referans verisinin okunması (A17 katalog, A26 kampanya) granter aynı izne herhangi bir yetkiyle sahipse kapsanmış sayılır; aksi hâlde Yönetici Satış Temsilcisi atayamazdı (A04 ile çelişki). Sonuç: Yönetici yalnızca Satış Temsilcisi ve Yönetici rolü verebilir; Çağrı Temsilcisi (kuyruk kapsamı) ve Analist (tümünü okuma) veremez | ADR-0004 §7, packages/authz `canAssignRole` |
| B29 | OWD varsayılanı | Her nesne için `private`; Admin `read` / `read_write` yapabilir. OWD ve paylaşım (manuel, kural) yalnızca **okuma ve düzenlemeyi** genişletir; arşivleme, yeniden atama, toplu işlem ve kalıcı silme genişlemez; rolün eylem izni yoksa hiçbir paylaşım onu vermez | docs/p4-plan.md §3 |
| B30 | Davet edilen kullanıcının segmentleri | Varsayılan: davet edenin etkin segmentleri; Admin istediğini seçer, Yönetici yalnızca kendi segmentlerinden | ADR-0010, A04/A05 |
| B31 | Rol hiyerarşisi | Sistem rolleri düz başlar; Admin bir rolü diğerinin altına koyabilir (`PUT /v1/roles/{id}/parent`). Üst rol, alt rol sahiplerinin kayıtlarını okur/düzenler/arşivler (rolün o eylem izni varsa) | ADR-0004 §1 |
| B32 | Ekip listesi | Ekip yapısı tüm üyelerce okunabilir (paylaşım seçicileri için); değiştirme `teams.manage` / `teams.members.manage` | permission-matrix.yaml A06 |
| B33 | Yerel/test S3 | MinIO topluluk imajları artık herkese açık çekilemiyor; geliştirme ve testte S3 uyumlu **SeaweedFS** (`chrislusf/seaweedfs:3.80`). Üretimde herhangi bir S3 uyumlu depo (`S3_*` ortam değişkenleri) | ADR-0013 §2 |
| B34 | Mention geri çekme | Kaldırılan mention'ın **okunmamış** bildirimi silinir (okunmuşlar geçmiş olarak kalır); yeniden anılırsa yeniden bildirilir | ADR-0017 §2.5 |
| B35 | Delegasyon süresi | Yetki, süre dolduğu an bir sonraki istekte kalkar (`valid_until`); süre dolumunun ayrı audit satırı P5 zamanlanmış işiyle yazılır | A07, SCN-18 |
| B36 | Matris düzenleme | Tenant'a özel değişiklik yalnızca sistem rollerinin hücrelerinde; değer gönderilen sürüme eşitse override silinir (matris en küçük farkla kalır); geri alma yeni sürüm olarak kaydedilir (geçmiş yeniden yazılmaz) | A03, AUTH-11 |
| B37 | Otomasyon tüketicisinin yeri | Kural aksiyonları alan servislerini (doğrulama, yetki, timeline) kullandığından tüketici API imajında ayrı bir süreçte (`automation` servisi, `EVENT_CONSUMERS=true`); relay worker'da (`flexa_relay`) | ADR-0006 |
| B38 | Kuralın kimliği | Kural son kaydeden Admin'in **güncel** yetkisiyle çalışır; yetki düşerse çalıştırma `failed`/DLQ olur ve loglanır | docs/p5-plan.md §2 |
| B39 | Döngü koruması | Derinlik > 5 → `halted_depth`; aynı zincirde aynı kural aynı kayda ikinci kez → `halted_loop` (genelde derinlikten önce keser) | ADR-0006 §3 |
| B40 | Otomasyon e-postası | Kuyruğa commit'ten sonra deterministik iş kimliğiyle; yeniden teslimde aynı iş yeniden eklenir, kuyruk yinelenmeyi düşürür (en az bir kez, çift gönderim yok) | ADR-0006 §2 |
| B41 | SLA ilk yanıt | İlk durum geçişi (kullanıcı/otomasyon), kayda kullanıcı yorumu ya da e-posta/arama logu ilk yanıttır; `closed` kategorisi çözümdür. Yeni kayda ilk eşleşen (sıraya göre) tek politika uygulanır | ADR-0020 not |
| B42 | SLA takvim değişikliği | Takvim değişince çalışan saatlerin hesaplanmış hedefleri değişmez; yeni saatler yeni takvimle başlar (geçmiş taahhüt yeniden yazılmaz) | ADR-0020 |
| B43 | Webhook otomatik kapatma | 24 saat kesintisiz başarısızlık (ilk başarısızlıktan bu yana hiç başarı yok) → abonelik kapanır, Admin'ler bildirim alır; tek başarı sayacı sıfırlar | ADR-0013 not |
| B44 | Idempotency-Key deposu | DB tablosu yerine Redis (24 saat TTL); ADR-0012'nin depolama kısmını değiştirir | ADR-0023 |
| B45 | API anahtarı yetkisi | Anahtar oluşturanın güncel yetkisi ∩ anahtar kapsamı; anahtarla anahtar/matris/rol yönetimi yok; oluşturma ve iptal `tenant.config.manage` | ADR-0023 |
| B46 | SSE yeniden oynatma | Son 72 saat ve en çok 500 olay; ötesi `resync.required` | ADR-0007 not |
| B47 | E-posta özeti | 10 dakikadan eski okunmamış bildirimler, 5 dakikada bir, yalnızca `email` kanalını seçen kullanıcılara; bildirim başına en çok bir e-posta | ADR-0017 not |
| B48 | Kişi rehberi | `GET /v1/directory/users` her üyeye açık; yalnızca etkin üyelerin kimliği ve görünen adı (e-posta, rol, segment yok). Atanan seçici ve ad gösterimi içindir | p6-plan §2 |
| B49 | WIP limiti | Durum başına isteğe bağlı yumuşak sınır (`statuses.wip_limit`); aşılınca Kanban uyarır, taşıma engellenmez | p6-plan §4 |
| B50 | Arayüz yetenekleri | `/v1/me/navigation.capabilities` yalnızca arayüzde gizleme içindir; her istek yine API'de yetkilendirilir. Görev yetenekleri kayıt kapsamından (`*record*` × `core.task`) hesaplanır | p6-plan §2 |
| B51 | Kayıtlı arayüz tercihleri | Tema, yoğunluk, segment seçimi, menü daraltma, tablo sütunları ve son görüntülenenler tarayıcıda (`localStorage`) tutulur; sunucu tarafı kullanıcı tercihleri P7 yapılandırma motoruyla gelir | ADR-0024 |
| B52 | Refresh rotasyonu ve yarıda kalan yanıt | Tam sayfa yüklemesi refresh çerezini döndürür; yanıt tarayıcıya ulaşmadan sayfadan çıkılırsa (≈100 ms pencere) bir sonraki yenileme eski belirteci sunar ve ADR-0009 gereği oturum kapanır. Karar (kullanıcı "en iyi kararı ver" dedi): 30 sn tanıma; halef hiç kullanılmamışsa ve sunulan belirteç tanımayla tüketilmemişse yeni belirteç verilir, aksi halde aile iptal edilir. Tespit korunur, en fazla bir adım gecikir | ADR-0009 not |
| B53 | Çalışma alanı görünümleri | Herkes kişisel görünüm kaydedebilir; çalışma alanı görünümü yayımlamak `tenant.config.manage` ister. Görünüm yalnızca süzgeç tanımıdır; açan kişi yine yalnızca okuyabildiği kayıtları görür | p6-plan §7 |
| B54 | Toplama uç noktası | En çok 200 grup. Gruplama ve toplama yalnızca liste kayıt defterindeki alanlarla yapılır; gizli alanla yapılamaz. Tutar toplamı para birimini dönüştürmez; pipeline ve huni tenant para birimiyle gösterilir, kur dönüşümü P9'da | p6-plan §7 |
| B55 | Takvim ve Gantt tarihleri | Takvim bitiş tarihine göre gösterir; taşımada saat korunur. Gantt çubuğu başlangıç → bitiş; biri eksikse tek gün. Kritik yol bağımlılık zincirinin gün cinsinden en uzunudur (takvim tatilleri hesaba katılmaz) | p6-plan §7 |
| B56 | SLA özeti | `GET /v1/sla/summary` kaydın en kötü saat durumunu sayar (ihlal > çalışıyor > duraklatıldı > karşılandı) ve yalnızca çağıranın okuyabildiği kayıtları içerir | p6-plan §7 |
| B57 | Workflow düzenleme | Yerinde düzenleme, kayıt başına sürüm yok; kaldırılan durumdaki kayıtlar eşlemeyle taşınır, kayıt başına zaman çizelgesi olayı üretilmez (yapılandırma göçü, audit'te sayımlar). Durum anahtarı değişmez | ADR-0026 |
| B58 | Özel alan düzenleme | Anahtar, tür, ilişki hedefi ve formül sabit; kullanılan seçenek kaldırılamaz; arşivden çıkarılan formül alanı döngü denetiminden yeniden geçer (formüller değişmez olduğundan döngü bugün oluşamaz; denetim savunma amaçlıdır) | p6-plan §9 |
| B59 | Lighthouse ölçümü | Mobil profil, simüle yavaşlatma, oturum açık; CI'da tek koşu (yerelde `LH_RUNS=3` ile medyan). Paylaşılan CI makinesinde puan oynayabilir; eşik altı sonuç işi düşürür | p6-plan §9 |
| B60 | Ekran görüntüsü temeli | Temel görüntüler yalnızca sabit Playwright Linux imajında üretilir; piksel farkı eşiği %1. Veri sabit adlarla tohumlanır (tenant "Atlas Lojistik") | p6-plan §9 |
| B61 | Tenant logosu | Logo veritabanında (`tenant_assets`, ≤ 512 KB): PNG/WebP imza denetimiyle, SVG izin listesiyle yeniden yazılarak. Eski logolar sürüm geçmişi geri alınabilsin diye tutulur; tenant silinince birlikte gider (P7c) | ADR-0011 §4 |
| B62 | Marka rengi reddi | Açık temada açıklığın 0,30'dan fazla değişmesi gerekiyorsa renk "başka bir renk" sayılır ve 422 `BRAND_CONTRAST_UNSATISFIABLE` ile reddedilir (ör. saf sarı). Koyu temadaki metin tonu bu sınıra tabi değildir (lacivert gibi koyu markalar açılarak kullanılabilir) | ADR-0011 §4 |
| B63 | Yerel saat ve tarih | `locale` ayarı arayüz dilini, gösterilen zaman damgalarının saat dilimini, sayısal tarih sırasını, 12/24 saati ve takvimin hafta başlangıcını belirler. Takvim ızgarası ve tarih seçici gün sınırlarını cihazın saat diliminde hesaplar; sunucu tarafı hesaplar (SLA, görece RQL tarihleri) tenant saat dilimini kullanır | p7-plan §4 |
| B64 | Kullanıcı tercihlerinin taşınması | P7 öncesi yalnızca tarayıcıda tutulan tema/yoğunluk seçimi (B51), kullanıcının sunucuda geçersiz kılması yoksa ilk girişte bir kez kullanıcı katmanına yazılır; sonrasında sunucu değeri geçerlidir | p7-plan §4 |
| B65 | Göç sağlama toplamı | Göç dosyasının sağlama toplamı LF satır sonuyla hesaplanır; Windows (CRLF) ve Linux (LF) çalışma kopyaları aynı göçü değişmiş saymaz. Kural öncesi yazılmış satırlar ham dosyanın toplamıyla da eşleşir | packages/db/src/migrate.ts |
| B66 | Onboarding zorunlu değil | Yeni tenant `onboarding: pending` ile doğar; Admin ana sayfada "Kurulumu tamamla" kartını görür. Kart atlanabilir ve sihirbaz zorla açılmaz (davetle gelen kullanıcılar ve API istemcileri etkilenmez). P7b öncesi tenant'lar için platform varsayılanı `completed`'dır. Onboarding bir kez uygulanır; sonrası Ayarlar'dan yapılır | p7-plan §8 |
| B67 | Yapılandırma paketinin kapsamı | Paket `flexa.config/1`: satış modu, modüller, taşınabilir ayarlar, özel alanlar, görev akışları, takvimler, SLA politikaları, etiketler, kuyruklar. Taşınmayanlar: CRM süreçleri ve pipeline'lar (her tenant'ta tohumlu; düzenleyici P8), otomasyon kuralları (bir kullanıcı adına çalışır), roller ve matris, gizli değerler, logo (`brand.logoAssetId` yerel kalır). İçe aktarma yalnızca ekler veya günceller, hiçbir şeyi silmez | p7-plan §7 |
| B68 | Çakışma kuralı | Ayarlar sürümlü ve geri alınabilir olduğundan farklı değer `update` sayılır. Diğer tanımlarda aynı doğal anahtarla farklı tanım `conflict` olur ve `keep` ile mevcut tanım korunur; üzerine yazma yoktur (kayıtların kullandığı durum veya seçenekleri bozmamak için). Plan dışı modül, eksik bağımlılık, eksik takvim ve geçersiz öğe her zaman engeller (409 `IMPORT_CONFLICTS`). Onboarding `keep` ile uygulanır | p7-plan §7 |
| B69 | Planlar | Planlar kodda (`packages/modules/src/plans.json`): `trial` (14 gün, kurumsal modül kademesi, küçük sınırlar), `starter`, `growth`, `enterprise`. Yeni tenant `trial` ile açılır; P7b öncesi tenant'lar `enterprise` alır (davranış değişmez). Ek modül (`addOn: true`) her planda satın alınabilir. Plan değişikliği ve deneme bitişindeki geçiş P7c operatör konsolundadır; plan düşürmek açık modülü kapatmaz, yalnızca yeni açmayı engeller | p7-plan §9 |
| B70 | Kota ölçümü | Kullanıcı = etkin üye + bekleyen davet; depolama = silinmemiş ekler (yükleme süren dahil) + logolar; kayıt = silinmemiş müşteri, kişi, aday, fırsat, vaka, görev. Arama dakikası ve AI token'ı takvim ayı (UTC) bazındadır. Kayıt sayımı uyarı eşiğinin altında 60 sn önbelleğe güvenir, üstünde her oluşturmada tam sayar. Eşik duyurusu ay başına bir kez; ölçüm sıçrarsa yalnızca en yüksek yeni eşik e-postalanır | p7-plan §9 |
| B71 | Hız sınırı | Tenant ve kullanıcı (API anahtarında anahtar) başına token bucket; dolu kova bir dakikalık bütçe kadar ani isteğe izin verir. Redis saatini kullanır. `TENANT_RATE_LIMIT_MULTIPLIER` tüm planların hızını ölçekleyen işletim ayarıdır (varsayılan 1; testler 100). Olay kuyruğu `EVENT_SHARDS` parçaya bölünür; parça sayısı yalnızca kuyruklar boşaltıldıktan sonra değiştirilir | p7-plan §10 |
| B72 | Operatör konsolu yeri | B16'nın yerine: ayrı uygulama (`apps/operator`) yerine `apps/web` içinde ayrı alan (`/operator`), kendi düzeniyle. Tasarım sistemi ve derleme ortak kalır. Ayrım API'de: operatör uç noktaları ayrı korumadan geçer (operatör işareti + ikinci faktör), tenant kabuğu operatöre hiçbir şey göstermez | p7-plan §13 |
| B73 | Crypto-shredding kapsamı | DEK imhası yalnızca DEK ile şifrelenmiş alanları (webhook ve SSO sırları) yedeklerde de okunamaz kılar. Diğer satırlar düz metindir; yedeklerden saklama süresi (35 gün) sonunda düşer. Tenant satırı `deleted` mezar taşı olarak kalır. Başka üyeliği olmayan kişiler silinmez, anonimleştirilir; başka tenant'larda kendilerine işaret eden satırlar bozulmaz | p7-plan §15 |
| B74 | Destek oturumu | Operatör tenant üyesi olmaz. Kendi oturumu süreli onaya bağlanır; bağlam Admin okuma kapsamıyla kurulur, onaylı modüllerle daraltılır, yalnızca okunur. Onay her istekte yeniden denetlenir; biten onaydan yalnızca çıkış yapılabilir. Destek oturumu destek erişimi taleplerini onaylayamaz | p7-plan §14 |
| B75 | Bekleyen silmede erişim | `pending_deletion` durumundaki çalışma alanına giriş yapılabilir (tenant listesinde görünür), ama API yalnızca durum, iptal, dışa aktarma ve kabuk yollarını açar (403 `TENANT_PENDING_DELETION`). İptal, silme talebinden önceki duruma (deneme, askı veya etkin) döndürür | p7-plan §15 |
| B76 | Politika etkisi | Güvenlik politikası oturum bir tenant'a bağlanırken (giriş, seçim, yenileme, SSO dönüşü) değerlendirilir; her istekte değil. Sıkılaştırma, açık oturumlarda en geç erişim belirtecinin ömründe (10 dk) etkili olur. Destek oturumları ve API anahtarları kapsam dışıdır | p7-plan §19 |
| B77 | Parola kuralının tenant'a uygulanması | Parola kişiye aittir, kural tenant'a. Girişte parolanın kendisi değil yalnızca uzunluğu ve karma olup olmadığı oturum satırına yazılır; tenant'a girişte kurala bu ölçüyle bakılır. Yaş `user_credentials.updated_at`'tan hesaplanır. Ölçüsü olmayan eski oturumlarda yalnızca yaş denetlenir | p7-plan §19 |
| B78 | SAML kapsamı | Yalnızca SP başlatmalı giriş (InResponseTo zorunlu); IdP başlatmalı giriş, tekli çıkış (SLO) ve şifreli assertion bu sürümde yok. İmzalı assertion zorunlu. IdP sertifikası elle girilir (metadata URL'den otomatik çekme yok) | p7-plan §20 |
| B79 | SSO ve 2FA | Varsayılan olarak SSO girişi ikinci faktör sayılır (IdP kendi MFA'sını uygular); tenant `mfa.ssoSatisfies` ile kapatabilir. "SSO zorunlu" iken Admin'ler varsayılan olarak parolayla da girebilir (IdP arızasında yönetimin kilitlenmemesi için); kapatılabilir | p7-plan §18 |
| B80 | Fiyat çözümleme | Müşteriye özel → segmente özel → genel liste; aynı düzeyde istenen para birimi, sonra en yeni başlangıç tarihi. Listede ürün ya da miktar kırılımı yoksa sonraki liste. Çevrilen birim fiyat 4 haneye yuvarlanır (satır toplamlarının yuvarlaması P9 teklifinde, ADR-0021). Kur yoksa liste atlanır | p8-plan §3 |
| B81 | Katalog kayıtları | Ürün, vergi oranı ve fiyat listesi silinmez, pasifleştirilir. Listenin para birimi, segmenti ve müşterisi oluşturulduktan sonra değişmez | p8-plan §1 |
| B82 | Müşteriye özel liste | Müşteri kaydını okuyamayana görünmez; müşteriler birleştirilince liste kalan müşteriye taşınır | p8-plan §2 |
| B83 | Birincil ekip | İlk ekip birincildir; ayrılınca kalan en eski ekip. Yönetici yalnızca, eski ve yeni birincil ekibin ikisini de yönetiyorsa değiştirebilir | p8-plan §4 |
| B84 | Kendi yetkisi içindeki talep | Onaysız sınır, yöneticinin kendi limiti ya da Admin: talep anında onaylı ve 'otomatik' kaydedilir; kimse kendi talebine karar vermez | p8-plan §7 |
| B85 | Onay kurallarının yeri | Kurallar `approvals` ayar anahtarında (varsayılan: onaysız %8, yönetici %15, 24 saat); ADR-0021 tablosu yerine | p8-plan §8, ADR-0021 |
| B86 | Hedef gerçekleşmesi | Kazanılan = kapalı aşama ve olasılık > 0, kapanış tarihi dönem içinde, sahibi sayılır; görev atanana, yoksa sahibine. Para birimi farklı tutar toplanmaz, sayısı gösterilir. Segment yetkisi dışındaki kayıt sayılmaz | p8-plan §10 |
| B87 | Riskli hedef | Dönemin %25'i geçmiş ve gerçekleşme < geçen süre × 0,75; hedef başına bir bildirim (hedef değişirse yeniden) | p8-plan §10 |
| B88 | Yetki talepleri | P4b akışı korunur (Admin ya da yöneten Yönetici); onay motoruna taşınmaz | p8-plan §7 |
| B89 | Anınca erişim ver | Yalnızca doğrudan kişi anmasında ve kaydı paylaşabilen (düzenleyebilen) kişi için; okuma paylaşımı, segment dışına verilmez. Anma kaldırılınca paylaşım kalır, elle kaldırılır. Otomasyon erişim vermez | p8-plan §14 |
| B90 | Anma sınırları | Dakikada 30 anma (ekip tek sayılır), ekip en çok 100 kişi | p8-plan §14 |
| B91 | Seçici taraması | İstek başına ada uyan en çok 60 üye denetlenir, ilk 8 uygun kişi döner; daha fazlası için arama daraltılır | p8-plan §15 |
| B92 | Kapsam sırası kayıt predicate'inde | `team` ve `queue` kapsamı kişinin kendi kayıtlarını (sahibi, oluşturanı, görevde atananı veya iş kuyruğu) her eylemde kapsar: Yönetici, ekibi dışından kendisine atanan görevi okur, düzenler ve arşivleyebilir. Yeniden atama hedefleri değişmez (ekip üyeleri / kendi kuyrukları) | ADR-0004 §2 notu |
| B93 | Sessiz saatte push | Gönderilmez ve sonradan da gönderilmez (bildirim uygulamada bekler); e-posta sessiz saat bitince gider | p8-plan §17 |
| B94 | E-posta yedeği | Kişinin açık akışı (çevrimiçi işareti) varken gönderilmez | p8-plan §17 |
| B95 | Teslim ölçümü | İstemci onayı %10 örneklenir; satırlar 30 gün saklanır, kayıt ya da içerik taşımaz | p8-plan §19 |
| B96 | P9 sırası (Q5) | Kullanıcı kararı 2026-11-25: önce B2B (P9a–P9c), sonra B2C (P9d–P9f) | p9-plan |
| B97 | Teklif yetkisi | Fırsattan türer: fırsatı (paylaşımla da olsa) düzenleyebilen ve teklif izni olan kişi teklifini de düzenler; fırsat tutarı gizliyse teklif görünmez | p9-plan §2 |
| B98 | Onay oranı | En yüksek satır iskontosu esas alınır (toplam ortalaması değil), tamamlama anındaki liste fiyatına göre. Liste fiyatı olmayan üründe girilen fiyat kendi referansıdır | p9-plan §4 |
| B99 | Kabul edilen teklif | Fırsatın tutarını ve aşamasını kendiliğinden değiştirmez (sözleşme/sipariş P9b) | p9-plan §4 |
| B100 | Sözleşme izni | `sales_b2b.contract.manage` matriste hiçbir role verilmemişti; teklif satırına (A14) eklendi: Admin tümü, Yönetici ekibi, Temsilci kendi | p9-plan §9 |
| B101 | Sözleşme ve sipariş koşulu | Yalnızca kazanılan fırsat; sipariş yalnızca kabul edilen tekliften, teklif başına bir | p9-plan §9, §11 |
| B102 | Yenileme süresi | Takvim süresi korunur (`age`): 1 Ocak–30 Haziran → 1 Temmuz–31 Aralık | p9-plan §9 |
| B103 | Hatırlatma alıcısı | Fırsat sahibi; üyeliği pasifse ilk Admin | p9-plan §10 |
| B104 | Forecast izinleri | `sales_b2b.forecast.read` ve `.adjust` matriste yoktu. Okuma teklif satırına (A14) eklendi: Admin tümü, Yönetici ekibi, Temsilci kendi. Ayar iskonto onayı satırına (A15) eklendi ve `approve` modunda denetlenir: Admin, Yönetici (yönettiği ekip, kendisi hariç) | p9-plan §16–17 |
| B105 | Forecast tanımı | Açık fırsat kapanış tarihiyle, kazanılan kapanma anıyla döneme girer. Kapanış tarihi olmayan sayılmaz. Para birimleri ayrı toplanır. Yönetici ayarı kişinin tahmininin yerini alır | p9-plan §15 |
| B106 | Zamanlanmış anlık görüntü | Pazartesi 01:00 UTC; içinde bulunulan ay ve çeyrek; tüm workspace (okurken kapsam süzülür) | p9-plan §18 |
| B107 | Dokunulmamış fırsat | Son işlem: oluşturma, zaman çizelgesi olayı ya da bağlı görev güncellemesi. Eşik tenant ayarı (7 gün). Uyarı sahibine ve ekip yöneticilerine, son işlem başına bir kez; tarama saatlik | p9-plan §19 |
| B108 | Sonraki adım | Fırsata bağlı açık görev. Zorunluluk tenant ayarıyla açılır (varsayılan kapalı), yalnızca açık aşamadan açık aşamaya geçişte | p9-plan §20 |
| B109 | B2C müşteri verisi | Profil ve adres kişinin kayıt yetkisini izler. Etiketler serbest metin (en çok 20, virgülsüz), adresler en çok 20 | p9-plan §22 |
| B110 | Rıza kapsamı | A25 kapsamı müşterinin sahibine göre: kendi / ekip / tümü. Çağrı temsilcisinin kuyruk kapsamı okuyabildiği müşterileri kapsar | p9-plan §23 |
| B111 | Rıza zamanı | Müşterinin bildirdiği an kaydedilir (geçmiş olabilir, gelecek olamaz); sistem ayrıca kayıt anını tutar | p9-plan §23 |
| B112 | Birleştirmede rıza | Birleşen kişinin izinleri taşınmaz; izin varsayılmaz, kalan kişininki geçerli | p9-plan §26 |
| B113 | Otomasyon e-postası | `email_customer` yalnızca kişi kuralında; izinsizse engellenir ve çalıştırmada nedeni görünür. Dil şimdilik Türkçe şablon | p9-plan §25 |
| B114 | B2C sipariş yetkisi | Sipariş, müşterisinin görünürlüğünü izler; oluşturmak müşteriyi düzenleme hakkı ister. Adımların rolleri tenant ayarıdır (`sales_b2c.order_workflow`) | p9-plan §30–31 |
| B115 | İade talebi izni | `sales_b2c.return.create` matriste yoktu; A16 satırına eklendi, `request` modunda (herhangi bir yetkisi olan talep eder) | p9-plan §32 |
| B116 | İade onay limiti | Yönetici, ekibinin müşterilerine ait iadeleri `managerLimit` tutarına kadar onaylar (varsayılan 5000, kur yok); üstü Admin. Kendi talebine kimse karar veremez | p9-plan §32 |
| B117 | İade tutarı | Kalemin KDV dahil tutarı × iade miktarı / sipariş miktarı, para biriminin küsuratına yuvarlanır | p9-plan §32 |
| B118 | KVKK anonimleştirme | Kimlik verisi silinir, siparişler ve iadeler muhasebe için kalır, izinler geri çekilir. Admin ve müşteri adının yeniden yazılması gerekir | p9-plan §34 |
| B119 | RFM okuma izni | `sales_b2c.rfm.read` matriste yoktu; A25 satırına (rıza kayıtları) eklendi: aynı kapsam | p9-plan §42 |
| B120 | Kampanya onayı | Yöneticinin kampanyası (A26 `requires_approval`) Admin onayıyla başlar; Admin'inki doğrudan. Kampanya yetkisi müşteri kapsamıyla daralmaz, hedef ise gönderenin görebildiği müşterilerdir | p9-plan §39, §41 |
| B121 | Çakışma kuralı | Otomatik kampanya indirimi ile kupon toplanır; biri birleşmez işaretliyse büyük olan tek başına geçerli; üst sınır %100 | p9-plan §40 |
| B122 | RFM eşikleri | Mutlak bantlar (R: 30/60/90 gün ve uyku eşiği; F: 1/2/3/5/10 sipariş); M göreli beşte birlik dilim. İptal ve iade edilmiş siparişler sayılmaz | p9-plan §42 |
| B123 | B2C otomasyonları | Yerleşik üç otomasyon, varsayılan kapalı; her konu için bir kez; e-posta yalnızca izinle. İleti dili şimdilik Türkçe şablon | p9-plan §43 |
| B124 | B2C aday ve firmayı aramak | Rıza kişide tutulur; B2C aday ya da firma için kayıtlı rıza olamayacağından tıkla-ara `CONSENT_REQUIRED` döner (önce kişiye dönüştürülür) | p10-plan §5 |
| B125 | Çağrının görünürlüğü | Çağrıyı alan temsilci onu müşterisi kim olursa olsun görür; müşteri kaydı yalnızca kaydı okuyabilene gösterilir. Çağrıda segment kuralı yok; bağlı kaydın segmenti `customer_segment` olarak raporlar için tutulur | p10-plan §4 |
| B126 | Çağrının zaman çizelgesine yazılması | Olaylar tamam görünce yazılır (cevaplanan çağrıda cevap var, açık bekleme yok); 5 dakikada tamamlanmayan çağrıyı periyodik iş eldeki bilgiyle yazar | p10-plan §6 |
| B127 | Webhook CCaaS sözleşmesi | Twilio benzeri JSON durum geri çağrıları ve `X-Flexa-Signature` HMAC imzası; yerel sağlayıcılar (Netgsm, Verimor) bu sözleşmeye bir uyarlayıcıyla bağlanır (G7 sonrası) | p10-plan §1 |
| B128 | Takip görevi oluşturan sonuç kodu | Görev oluşturamayan rol (Temsilci, A09) bu kodu görmez ve seçemez (403); Admin kodları buna göre tanımlar | p10-plan §8 |
| B129 | Kayıt dinleme ve canlı izleme politikaları | Matrisin `recording_listen_enabled`, `recording_listen_own_enabled`, `live_monitoring_enabled` politikaları `call_center.recording_policy` (`listenTeam`, `listenOwn`) ve `call_center.monitoring_policy` (`enabled`) ayarlarından okunur; ikisi de varsayılan kapalı | p10-plan §15 |
| B130 | Sonuç kodu, temsilci durumu ve geri arama izinleri | `call_center.disposition.set`, `agent_state.set`, `callback.manage` kaynak matristeki A29 (arama yapma/alma) satırına eklendi; matris tablosu yeni satır almadı | p10-plan §8–10 |
| B131 | CDR ile çağrı farkı | Santralin süresi bizimkinden 5 saniyeden fazla farklıysa mutabakat raporuna yazılır, üzerine yazılmaz; alınan olaylar doğru kabul edilir | p10-plan §13 |
| B132 | Canlı pano | `/wallboard` P10b'de temsilci durumlarını ve süren görüşmeleri gösterir; kuyruk metrikleri (hizmet seviyesi, terk) P11'de raporlamayla gelir | p10-plan §12 |
| B133 | Data Servisi mTLS | İstemcide SHA-256 sertifika parmak izi sabitlenebilir. Sertifika doğrudan TLS soketinden ya da TLS'i sonlandıran vekilin `DATASERVICE_CLIENT_CERT_HEADER` başlığından okunur; vekil bu başlığı gelen isteklerden silmelidir. Sabitlenmiş istemci sertifikasını göstermezse 401 `CLIENT_CERT_REQUIRED` | p10-plan §17 |
| B134 | Data Servisi alan politikası | ER'deki `data_service_field_policies` tablosu yerine iki katman var. Tenant üst sınırı `data_service.field_policy.allowed` ayarındadır; istemcinin kendi alanları bunun alt kümesidir; etkin küme ikisinin kesişimidir. Varsayılan beş minimum alandır | p10-plan §18 |
| B135 | Lookup önceliği ve açık talep | Ayrı talep modülü olmadığından açık talep, kayda bağlı kapanmamış görevdir. Öncelik `high` olur: yüksek ya da acil açık görev varsa veya B2C RFM `champions`/`loyal` ise. `hibernating` ise `low`, değilse `normal` | p10-plan §18 |
| B136 | Data Servisi erişim kaydı saklama | Kayıtlar 90 gün tutulur ve günlük işle silinir. Tablo bölümlenmedi; hacim gerektirirse P13'te günlük bölümlemeye geçilir | p10-plan §17 |
| B137 | Arama listeleri | Dialer modülünün kampanya ve hız yönetimi P11'dedir. P10c yalnızca listeyi getirir: segment, B2C etiket ve RFM, isteğe bağlı ekip. Liste `dialer.list.manage` iznine bağlıdır; izin kaynak matristeki A34 satırına eklendi. Dışa aktarım Data Servisi ile yapılır | p10-plan §20 |
| B138 | Asterisk ARI sınırları | Temsilci durum senkronu (ARI'de yok) ve CDR çekme desteklenmez; Asterisk CDR'ı Data Servisi içe aktarımıyla gelir. Ağ geçidi API sürecindedir ve sağlayıcı başına Redis kirasıyla tek bağlantı tutar (ADR-0027). Olay hattı `subscribeAll` (Asterisk 16+) varsayar; bacaklar `Dial` olaylarıyla, gelen çağrı `Ring` durumuyla tanınır. Kayıt, temsilci bacağındaki snoop kanalının kaydıdır | p10-plan §22 |
| B139 | Arama ve Türkçe | Arama, Türkçe harfleri sadeleştirerek eşleşir: "sirket" ile "ŞİRKET" birbirini bulur ve sonuç veritabanı yerelinden bağımsızdır. Vektör, sadeleştirilmiş metnin yanında özgün metnin `turkish` ve `english` köklerini de taşır. Yazım toleransı yalnızca adda uygulanır (trigram `word_similarity` ≥ 0,4) | p11-plan §1 |
| B140 | Aramada alan güvenliği | Açıklaması FLS ile gizli olan türde arama yalnızca adda eşleşir ve özet gösterilmez. Özel alanlar aranmaz | p11-plan §1 |
| B141 | Liste dışa aktarma | `reports.export` izniyle yapılır (A22, `report_export_enabled` politikası). Liste uç noktasıyla aynı RQL, kapsam ve FLS uygulanır. Bir dışa aktarmada en çok 100 000 satır olur; satır sınırı, filigran ve politika ayarı P11b'de gelir. CSV hücresi `=`, `+`, `-`, `@` ile başlıyorsa başına `'` eklenir (formül enjeksiyonu) | p11-plan §2 |
| B142 | İçe aktarma yetkisi ve mükerrer | Satırlar yükleyenin yetkisiyle ve kayıt API'sinden yazılır. Mükerrer araması yükleyenin görebildiği kayıtlarla sınırlıdır: görünmeyen bir kayıt varmış gibi davranılmaz. Segment verilmezse yükleyenin çalıştığı segmentler kullanılır | p11-plan §3 |
| B143 | Üye silme (KVKK) | Üyelik satırı kayıtlar ona bağlı olduğundan silinmez, askıya alınır. Sahiplik bir üyeye devredilir (kişi, firma, aday, fırsat, talep, görev, bekleyen geri arama ve paylaşılan görünümler). Kişinin başka çalışma alanında etkin üyeliği yoksa ad ve e-posta anonimleşir; kimlik bilgileri ve oturumlar silinir. Denetim kaydında kişinin kimliği takma ad olarak kalır | p11-plan §5 |
| B144 | Saklama süreleri | `privacy.retention`: okunmuş bildirimler (varsayılan 180 gün) ve içe aktarma dosyaları (30 gün). Denetim kaydı ve giriş olayları değiştirilemez olduğu için kapsam dışıdır | p11-plan §5 |
| B145 | Arama hızı ve RLS | Sızıntı güvenli (LEAKPROOF) olmayan `@@` ve `<%` işleçleri RLS koşullarından önce çalışamaz; GIN dizinleri aday seçmede kullanılamaz ve segmentteki her satır süzülür. Ölçülen p95 75–281 ms'dir (100 000 kişi ve görev, hedef 300 ms), pay dardır. Yazım toleransı yalnızca kelime eşleşmesi yetersiz kaldığında çalışır. Kalıcı çözüm (kurulum adımında LEAKPROOF sarmalayıcılar) P13'te ADR ile ele alınacak | p11-plan §1 |
| B146 | Çağrı ölçülerinin eşikleri | Hizmet seviyesi eşiği 20 saniye, ilk temasta çözüm penceresi 72 saat, aramadan satışa atıf penceresi 7 gündür. Bu değerler kodda sabittir; tenant ayarı olması P11c'de wallboard metrikleriyle birlikte değerlendirilecek | p11-plan §7 |
| B147 | Temsilci uyumu (adherence) | Uyum, temsilcinin vardiya planına göre ölçülür. Veri modelinde vardiya planı olmadığından hazır raporda yer almaz. Vardiya planı ileride gelirse uyum raporu buna dayanacak | p11-plan §9 |
| B148 | Rapor oluşturucu ve zamanlama izinleri | `reports.builder.use` ve `reports.schedule.manage`, A20 satırındaki `reports.view` ile aynı kapsam ve kipte verilir. İzinler katalogda `core` modülüne taşındı (kaynak Matris A'nın satır sayısı değişmesin diye). Modül kapısı `/v1/reports` önekidir: `reporting_advanced` kapalıyken bütün uçlar 404 `MODULE_DISABLED` döner | p11-plan §8 |
| B149 | Rapor para birimi | Tutarlar tenant para birimine, işlem gününün kuruyla çevrilir: kazanılan ve kaybedilen fırsatta kapanış günü, açık fırsatta bugün, siparişte sipariş günü. Kuru olmayan satır toplamlara girmez, sayısı `unconverted` olarak bildirilir. Özet tablodaki tutarlar yenileme anındaki kurla hesaplanır; geçmiş tarihli kur düzeltmesi, o günün kaynak satırı değişene kadar özetlere yansımaz | p11-plan §7, ADR-0028 |
| B150 | Rapor sahibi ve önbellek | Rapor kapsamı veri kümesine göre bir sahip sütununa uygulanır: görevde atanan (yoksa sahip), fırsat ve talepte sahip, sipariş ve iadede müşterinin sahibi, çağrıda temsilci. Sonuç 120 saniye kişi, yetki sürümü ve segmentlerle önbelleklenir. Ekip ve paylaşım değişiklikleri en geç bu sürede yansır | p11-plan §8, §12 |
| B151 | Dışa aktarma politikasının kapsamı | `reporting.export_policy` hem rapor hem liste dışa aktarmaya uygulanır. Satır sınırını aşan rapor reddedilir (422 `EXPORT_ROW_LIMIT`). Liste dışa aktarma sınırda durur ve `truncated` olarak denetlenir; büyük listeler filtreyle parçalanır. Politika ayarı `reporting_advanced` modülüne aittir: modül kapalıyken Yönetici ve Analist liste dışa aktaramaz, Admin aktarabilir | p11-plan §11 |
