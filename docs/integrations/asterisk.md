# Asterisk (ARI) entegrasyon kılavuzu

Bu kılavuz Flexa'yı bir Asterisk santraline bağlayacak santral yöneticileri içindir. Tasarım: `docs/p10-plan.md` §22, ADR-0027.

## Nasıl çalışır
- Flexa, Asterisk REST Interface (ARI) üzerinden bağlanır.
  - Olaylar sürekli açık bir WebSocket ile alınır: `/ari/events?app=<uygulama>&subscribeAll=true`.
  - Komutlar ARI REST uçlarına gider: arama başlatma, kapatma, kayıt duraklatma, canlı izleme.
- Gelen çağrının hangi çalışma alanına ait olduğunu yalnızca aranan numara (DID) belirler. DID Flexa'da tanımlı değilse çağrı işlenmez.
- Olaylar tekrar ya da sırasız gelse de çağrı tek ve doğru kalır. Bağlantı koparsa Flexa yeniden bağlanır. Kopukluk sırasında kaçan çağrılar CDR içe aktarımıyla tamamlanır (aşağıda).

## Gereksinimler
- `subscribeAll` destekleyen bir Asterisk (16 veya üstü).
- Flexa API sunucusundan santralin ARI HTTP adresine erişim; varsayılan port 8088. Mümkünse TLS kullanın (`https://`, `wss://`).

## 1. ARI kullanıcısı
`/etc/asterisk/ari.conf`:

```ini
[general]
enabled = yes

[flexa]
type = user
read_only = no
password = <güçlü bir parola>
```

`/etc/asterisk/http.conf` içinde HTTP (tercihen TLS) sunucusunu açın.

## 2. Kanal adları
Flexa iki tür kanalı adından ayırır:
- **Hat (müşteri) kanalı:** adı Flexa'daki "Hat kanalı öneki" ile başlar. Varsayılan `PJSIP/trunk`; örnek kanal adı `PJSIP/trunk-00000012`.
- **Temsilci kanalı:** `<teknoloji>/<dahili>-<n>` biçimindedir, örneğin `PJSIP/101-0000000a`. Dahili numarası Flexa'daki dahili eşlemesiyle aynı olmalıdır (Ayarlar → Telefoni → Dahililer).

## 3. Dialplan
Gelen çağrılar kuyruğa ya da temsilciye her zamanki gibi gider. Flexa olayları `subscribeAll` ile izlediği için ayrıca Stasis gerekmez. Arama başlatmada (tıkla-ara) Flexa önce temsilcinin telefonunu çaldırır, ardından giden bağlamda müşteriyi arar:

```ini
[from-flexa]
; Flexa'nın arama başlatması: ${EXTEN} müşterinin E.164 numarasıdır.
exten => _+X.,1,NoOp(Flexa giden arama ${EXTEN})
 same => n,Dial(PJSIP/${EXTEN}@trunk,60)
 same => n,Hangup()
```

Bağlam adı Flexa'daki "Giden bağlam" alanıyla aynı olmalıdır (varsayılan `from-flexa`).

## 4. Flexa'da santral
Ayarlar → Telefoni → **Yeni santral** → tür **Asterisk (ARI)**:
- **ARI adresi:** örneğin `https://pbx.firma.local:8089/`.
- **ARI kullanıcısı ve parolası:** parola çalışma alanı anahtarıyla şifreli saklanır.
- **Uygulama adı:** varsayılan `flexa`.
- **Hat kanalı öneki** ve **giden bağlam.**

**Bağlantıyı test et** düğmesi `GET /ari/asterisk/info` ile kimlik bilgilerini dener. Ardından DID'leri, kuyrukları ve dahilileri tanımlayın.

## Ses kaydı ve canlı izleme
- Çalışma alanında ses kaydı açıksa, görüşme cevaplanınca Flexa temsilcinin kanalına iki yönü de duyan bir snoop kanalı açar ve onu `flexa-<çağrı>` adıyla kaydeder. Dialplan'ın kurduğu köprü ARI ile kaydedilemez. Kayıt bitince dosya alınır, şifrelenir ve saklanır.
- Santralde ayrıca `MixMonitor` ile kayıt yapıyorsanız aynı görüşme iki kez kaydedilir. Birini kapatın.
- PCI duraklatma bu kaydı `recordings/live/flexa-<çağrı>/pause` ile durdurur ve sürdürür.
- Canlı izlemede temsilci kanalına bir snoop kanalı açılır, yöneticinin telefonu çaldırılır ve ikisi bir köprüde buluşturulur:
  - **Dinleme:** yönetici her iki tarafı duyar.
  - **Fısıldama:** temsilci de yöneticiyi duyar.
  - **Katılma:** iki taraf da yöneticiyi duyar.

## Desteklenmeyenler
- **Temsilci durum senkronu:** ARI'de karşılığı yok. Kuyruk üyesi duraklatmayı dialplan ya da AMI tarafında yönetin. Flexa'daki durum yine çalışır; temsilciye "santral almadı" uyarısı gösterilir.
- **CDR çekme:** ARI CDR vermez. Asterisk CDR'ını (`cdr_csv` ya da `cdr_adaptive_odbc` ile dışa aktarılmış) Data Servisi ile düzenli olarak gönderin (`docs/integrations/data-service.md`, "CDR içe aktarımı"). Mutabakat bu dosyalarla çalışır.

## Sorun giderme
- **Bağlantı kurulmuyor:**
  - Ayarlar → Telefoni → bağlantı testinin hata metnine bakın.
  - ARI kullanıcısının `read_only = no` olduğunu doğrulayın.
- **Çağrı görünmüyor:**
  - DID'in Flexa'da tanımlı olduğunu doğrulayın.
  - Hat kanalı önekinin gerçek kanal adlarıyla eşleştiğini doğrulayın.
- **Ekran temsilcide açılmıyor:** dahili eşlemesini ve temsilci kanal adını (`PJSIP/<dahili>-…`) kontrol edin.
