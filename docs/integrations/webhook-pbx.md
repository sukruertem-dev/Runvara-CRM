# Webhook ile santral bağlama kılavuzu

Bu kılavuz, bulut santralini Flexa'ya bağlayacak santral yöneticileri ve entegratörler içindir. Asterisk için [`asterisk.md`](asterisk.md), santralin müşteri sorgulaması için [`data-service.md`](data-service.md) belgesine bakın. Sözleşmenin kaynağı `packages/telephony/src/webhook-ccaas.ts` dosyasıdır.

## Nasıl çalışır
- **Santral → Flexa:** çağrı, kayıt ve temsilci olayları imzalı bir HTTP isteğiyle gelir.
- **Flexa → santral:** arama başlatma, kapatma ve diğer komutlar santralin REST adresine gider.
- Çağrının hangi çalışma alanına ait olduğunu yalnız sağlayıcı kaydı ve aranan numara (DID) belirler. İstek gövdesindeki bir kiracı bilgisi dikkate alınmaz.
- Olaylar tekrar ya da sırasız gelebilir; çağrı tek ve doğru kalır.

Santraliniz bu sözleşmeyi konuşmuyorsa arada küçük bir uyarlayıcı gerekir.

## 1. Flexa tarafı
**Ayarlar → Telefoni** (Admin, çağrı merkezi modülü açık):
1. **Sağlayıcı ekle:** ad, santralin API adresi (sonunda `/` ile), hesap kimliği, API anahtarı. İsterseniz izinli IP adresleri.
2. Gösterilen **webhook sırrını** santrale girin. Sır bir kez gösterilir. Yenilerseniz eskisi 24 saat daha geçerlidir.
3. **Numaralar (DID)** ve **Dahililer** bölümlerini doldurun. Bir numara yalnız bir çalışma alanına ait olabilir.
4. **Bağlantıyı dene** ile denetleyin.

## 2. Olaylar
`POST https://<api adresi>/v1/telephony/webhooks/<sağlayıcı kimliği>`; tam yol Telefoni ekranındadır. Başarılı yanıt `202`'dir. Sağlayıcı başına dakikada en çok 1200 istek kabul edilir. Gövde tek olay ya da `{"events":[…]}` (en çok 100) olabilir.

### İmza
```text
X-Flexa-Signature: t=<unix saniye>,v1=<hex HMAC-SHA256(sır, "<t>.<ham gövde>")>
```
Zaman damgası en çok 5 dakika sapabilir. İmza, gönderilen baytların aynısı üzerinden hesaplanır.

```js
import { createHmac } from 'node:crypto';
const body = JSON.stringify(event);
const t = Math.floor(Date.now() / 1000);
const v1 = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
await fetch(url, { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-flexa-signature': `t=${t},v1=${v1}` } });
```

### Çağrı olayı
```json
{
  "CallSid": "CA1001",
  "EventId": "EV1",
  "CallStatus": "ringing",
  "Direction": "inbound",
  "From": "+905321112233",
  "To": "+902125550101",
  "Timestamp": "2026-12-10T09:00:00Z",
  "AgentExtension": "201",
  "QueueRef": "destek"
}
```
| Alan | Kural |
|---|---|
| `CallSid` | Çağrının santraldeki kimliği; bütün olaylarında aynıdır |
| `EventId` | İsteğe bağlı ama önerilir; aynı kimlik ikinci kez işlenmez |
| `CallStatus` | `ringing`, `in-progress`, `on-hold`, `resumed`, `transferred`, `completed`, `busy`, `no-answer`, `failed`, `canceled` |
| `Direction` | `inbound`, `outbound`, `outbound-api` |
| `From`, `To` | E.164 biçimi (`+90…`) |
| `Timestamp` | Olayın santraldeki zamanı, saat dilimiyle |
| `AgentExtension`, `QueueRef` | Varsa dahili ve kuyruk |
| `Duration` | Son olayda konuşma süresi (saniye) |
| `TransferTo` | `transferred` olayında hedef |

### Ses kaydı olayı
```json
{ "RecordingSid": "RE1", "CallSid": "CA1001", "RecordingStatus": "completed", "RecordingDuration": 42, "Timestamp": "2026-12-10T09:01:00Z" }
```
Flexa sesi `GET Recordings/RE1` ile çeker.

### Temsilci durumu olayı
```json
{ "AgentExtension": "201", "AgentStatus": "break", "BreakReason": "Yemek", "Timestamp": "2026-12-10T12:00:00Z" }
```
Durumlar: `available`, `busy`, `break`, `offline`.

## 3. Santralin sunması gereken uçlar
Kimlik: Basic (`hesap kimliği:API anahtarı`). Zaman aşımı 5 saniyedir.

| Uç | Ne için | Yanıt |
|---|---|---|
| `GET Health` | Dakikalık bağlantı denetimi | 2xx |
| `POST Calls` `{From, CallerId, To, Reference}` | Tıkla-ara ve dialer; `From` dahilidir | `{"CallSid":"…"}` |
| `DELETE Calls/{CallSid}` | Kapatma | 2xx |
| `POST Agents/{dahili}/Status` `{Status, Reason}` | Temsilci durumu | 2xx |
| `POST Calls/{CallSid}/Recording` `{Action: pause\|resume}` | Kaydı duraklatma | 2xx |
| `POST Calls/{CallSid}/Monitor` `{Mode, Extension}` | Canlı izleme | 2xx |
| `GET Calls?StartTimeAfter&StartTimeBefore` | Mutabakat (CDR) | `{"calls":[…]}` |
| `GET Recordings/{RecordingSid}` | Ses dosyası | ses |

CDR satırı: `CallSid`, `Direction`, `From`, `To`, `StartTime`, `AnswerTime`, `EndTime`, `Duration`, `Status`, `AgentExtension`, `QueueRef`.

`Health` yanıt vermezse sağlayıcı "Bağlantı yok" durumuna geçer ve temsilciler görüşmeyi elle kaydeder. Bağlantı gelince CDR ile eksikler tamamlanır.

## 4. Sorun giderme
| Belirti | Neden |
|---|---|
| `401 SIGNATURE_INVALID` | Sır yanlış, gövde imzadan sonra değişmiş ya da santralin saati 5 dakikadan fazla sapmış |
| `403` | İstek izinli IP listesinde olmayan bir adresten geliyor |
| `404` | Sağlayıcı yok ya da kapalı, veya çağrı merkezi modülü kapalı |
| `429` | Dakikalık sınır aşıldı |
| `202` ama çağrı görünmüyor | Aranan numara bu sağlayıcıya DID olarak tanımlı değil |
| Çağrı var, ekran açılmıyor | Dahili bir kişiye atanmamış |
