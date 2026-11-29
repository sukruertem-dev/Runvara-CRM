# ADR-0027: Asterisk ARI ağ geçidi API sürecinde, sağlayıcı başına kira ile

- Durum: Kabul edildi · Tarih: 2026-11-29 · Kapsam: G7 (P10c) · Gereksinimler: CC-02, CC-03, ADR-0015 §1 (kısmen değiştirir)

## Bağlam
ADR-0015 §1 kalıcı santral bağlantılarını (Asterisk ARI WebSocket, FreeSWITCH ESL) ayrı bir `apps/telephony-gateway` uygulamasına koymuştu. P10a ve P10b'de tek sağlayıcı türü webhook CCaaS oldu; olaylar API'deki imzalı uca geliyor ve iş mantığı (DID ile tenant çözümü, idempotent kayıt, durumun yeniden türetilmesi) `CallsService`'te.

Asterisk ARI ise olayları istemcinin açtığı bir WebSocket'ten yollar. Ayrı bir uygulama şunları ister:
- yeni bir imaj ve compose servisi;
- CI'da ayrı bir derleme;
- kuyruk sözleşmesi ve iş mantığının ikinci bir kopyası ya da API'ye geri çağrı.

Öte yandan bir sağlayıcının bağlantısı tek olmalı. Birden çok API kopyası aynı santrale bağlanırsa olaylar kopyalanır. Olay kimlikleri deterministik olduğu için bu zararsızdır ama israftır. Ayrıca ses kaydı başlatma ve izleme köprüsü gibi eylemler iki kez yapılır.

## Karar
1. **Konum:** `AriGatewayService` API sürecinde çalışır. Olay tüketicileriyle (`EVENT_CONSUMERS`) birlikte başlar ve `TELEPHONY_GATEWAY=false` ile kapatılabilir. Olaylar webhook ile aynı yoldan işlenir (`CallsService.ingestParsed`).
2. **Tek bağlantı:** her etkin ARI sağlayıcısı için Redis kirası tutulur.
   - Anahtar `ari:lease:<providerId>`, süre 30 sn; 10 sn'de bir yenilenir.
   - Kirayı alan süreç bağlanır. Kirayı kaybeden süreç bağlantıyı kapatır.
   - Sağlayıcı kapanırsa ya da modül kapatılırsa bağlantı kapanır ve kira bırakılır.
   - Sağlayıcının ayarı değişirse (`version`) yeniden bağlanılır.
3. **Yeniden bağlanma:** kopan bağlantı 1 sn'den 30 sn'ye üstel beklemeyle yeniden açılır. Kopukluk sırasında kaçan çağrılar CDR içe aktarımıyla tamamlanır (DS-05).
4. **Kimlik:** ARI parolası tenant anahtarıyla şifreli saklanır. Bağlantıda `Authorization` başlığıyla gönderilir, URL'ye yazılmaz.
5. **Olay dönüştürücü:** `AriEventNormalizer` (`packages/telephony`) saf ve durumludur.
   - Bir çağrı ilk kanalının kimliğiyle tanınır. ARI kanal modelinde `linkedid` olmadığından diğer bacaklar `Dial` olaylarıyla çağrıya bağlanır. İzleme, temsilci bacağını `CHANNEL(linkedid)` değişkeniyle bulur.
   - Başlangıcını görmediği çağrının numaraları bizim kayıtlarımızdan çözülür. Örnek: tıkla-ara, santral originate'i aldıktan sonra kaydedilir.
6. **Yetenekler:** ARI'de temsilci durumu ve CDR çekme yoktur.
   - Temsilci durum senkronu desteklenmez. Kuyruk duraklatma santralin dialplan'ında yapılır.
   - Mutabakat bu sağlayıcıda CDR çekmez; CDR Data Servisi içe aktarımıyla gelir.
   - Kayıt ve canlı izleme desteklenir. Dialplan köprüsü ARI ile kaydedilemediğinden kayıt, temsilci bacağındaki bir snoop kanalının kaydıdır. İzleme snoop ve köprüyle yapılır.

## Sonuçlar
- (+) Yeni imaj ya da servis yok; iş mantığı tek yerde.
- (+) API ölçeklenince bağlantı sayısı artmaz; kira başka sürece geçer (en çok 30 sn kesinti, olaylar CDR ile tamamlanır).
- (−) Çok sayıda ARI sağlayıcısında tek API süreci çok sayıda WebSocket tutar. Gerekirse `TELEPHONY_GATEWAY` yalnızca ayrılmış kopyalarda açılır. ADR-0015'teki ayrı uygulama bu bayrakla aynı imajdan elde edilir.
- (−) FreeSWITCH ESL bu adımda yok; aynı kira deseniyle eklenir.
