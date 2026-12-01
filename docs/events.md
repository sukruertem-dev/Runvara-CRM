# Domain Olay Kataloğu

> Faz 0 + G0 · 2026-11-20 · Altyapı: ADR-0006 (outbox), ADR-0007 (SSE). Tipler `packages/events` içinde Zod şemalarıyla sürümlenir. Ad biçimi `<kaynak>.<geçmiş zaman fiili>`; geriye uyumsuz değişiklik `version` artırır.

## Zarf

```json
{
  "id": "uuidv7", "type": "task.status_changed", "version": 1,
  "tenantId": "uuid", "occurredAt": "2026-11-20T10:15:00.000Z",
  "actor": { "type": "user | service | automation | operator | system", "id": "uuid", "ruleId": "uuid?" },
  "resource": { "type": "task", "id": "uuid", "segment": "b2b | b2c | null", "version": 7 },
  "causationId": "uuid?", "correlationId": "uuid", "depth": 0,
  "payload": { }
}
```
- `payload` **minimaldir**: değişen alan adları ve gerekiyorsa eski/yeni değerler; FLS gizli alanların değerleri olaya **yazılmaz** (yalnızca alan adı). Kişisel veri (telefon, e-posta) yalnızca gerekliyse ve maskeli.
- Webhook'a giden yük, abonenin servis bağlamının FLS maskesinden geçer.

## Katalog

| Olay | Yayıncı modül | Önemli payload alanları | Tüketiciler |
|---|---|---|---|
| `tenant.created` | core | plan, blueprint | provisioning, audit |
| `tenant.status_changed` | core | from, to, reason | operator, işler, telefoni |
| `tenant.sales_mode_changed` | core | from, to | authz (epoch), menü, işler |
| `module.toggled` | core | moduleId, enabled, cascade[] | authz (epoch), işler, SSE |
| `config.changed` | core | key, scope, version (değer yok) | önbellek, SSE, ilgili modül |
| `quota.threshold` | core | dimension, level (warning/soft/hard), used, limit, period | Admin e-postası, webhook |
| `user.invited` / `user.joined` / `user.suspended` / `user.anonymized` | core | userId, roleIds | bildirim, KVKK işi |
| `authz.changed` | core | userIds[] veya tenantEpoch | SSE (yeniden süzme), önbellek |
| `role.matrix_published` | core | version, diffSummary, affectedUserCount | audit, SSE |
| `delegation.started` / `delegation.expired` | core | delegationId | authz, bildirim |
| `access_request.created` / `.decided` | core | requestId, decision | onay, bildirim |
| `task.created` / `task.updated` / `task.deleted` / `task.restored` | core | changedFields[] | otomasyon, SSE, arama, webhook |
| `task.status_changed` | core | fromStatusId, toStatusId, category | otomasyon, SLA, tekrar üretici |
| `task.assigned` | core | ownerType, ownerId | bildirim, iş yükü |
| `task.dependency_added` / `_removed` | core | blockerId, blockedId | Gantt SSE |
| `task.recurrence_materialized` | core | seriesId, occurrenceIndex | SSE |
| `comment.created` / `.updated` / `.deleted` | core | recordRef | mention, SSE, timeline |
| `mention.created` / `mention.retracted` | core | mentionedUserId \| teamId, sourceRef | bildirim (G6) |
| `notification.created` / `.read` / `.retracted` | core | notificationId | SSE, push, e-posta |
| `attachment.uploaded` / `.scanned` | core | scanStatus | tarama, SSE |
| `lead.created` / `lead.converted` | crm | accountId, contactId, opportunityId | otomasyon, rapor |
| `opportunity.stage_changed` | crm | fromStageId, toStageId, probability, amount | forecast, otomasyon, hedef |
| `opportunity.won` / `.lost` | crm | reason | sözleşme önerisi, rapor |
| `case.created` / `case.status_changed` | crm | priority, queueId | SLA, atama |
| `record.merged` | crm | survivorId, mergedIds[] | arama, timeline taşıma |
| `contact_point.changed` | crm | e164 (maskeli, son dört hane) | Data Servisi önbellek geçersiz kılma (P10c'den beri yazılıyor) |
| `sla.warning` / `sla.breached` / `sla.met` | automation_sla | milestone, targetAt | otomasyon, bildirim, eskalasyon |
| `automation.run.failed` / `automation.run.halted` | automation_sla | ruleId, reason (depth/loop) | DLQ, Admin bildirimi |
| `webhook.delivery_failed` / `webhook.disabled` | api_webhooks | subscriptionId, attempts | Admin bildirimi |
| `approval.requested` / `approval.decided` / `approval.escalated` | core (G3) | kind, subject, level, decision | konu modül, bildirim |
| `discount.approval_requested` | sales_b2b | quoteId, version, percent | onay motoru |
| `quote.created` / `quote.submitted` / `quote.revised` / `quote.sent` / `quote.accepted` / `quote.rejected` / `quote.expired` | sales_b2b | quoteId, version | otomasyon, timeline |
| `contract.created` / `contract.updated` / `contract.renewed` / `contract.terminated` / `contract.renewal_due` | sales_b2b | contractId (renewal_due: endDate, taskId) | hatırlatıcı görev |
| `order.created` / `order.fulfilled` / `order.cancelled` (B2B) | sales_b2b | orderId | otomasyon |
| `forecast.snapshot_taken` | sales_b2b | snapshotId, period, kind | rapor |
| `opportunity.stale` | sales_b2b | opportunityId, idleDays, staleDays | bildirim, otomasyon |
| `order.created` / `order.status_changed` | sales_b2c | fromStatus, toStatus, channel, sourceCallId | otomasyon, hedef, stok/finans webhook |
| `return.requested` / `return.decided` | sales_b2c | amount, reason | onay, finans webhook |
| `consent.changed` | sales_b2c | channel, status | dialer, kampanya, tıkla-ara |
| `customer.updated` | sales_b2c | changedFields | otomasyon |
| `order.status_changed` / `order.payment_changed` (B2C) | sales_b2c | orderId | stok, finans, otomasyon |
| `return.requested` / `return.approved` / `return.rejected` / `return.cancelled` | sales_b2c | returnId | stok, finans |
| `customer.anonymized` | sales_b2c | — | entegrasyonlar (KVKK) |
| `campaign.started` | sales_b2c | campaignId, sent | otomasyon |
| `customer.rfm_recomputed` | sales_b2c | customers, segmentChanges | otomasyon (geri kazanım) |
| `target.at_risk` | sales_tracking | targetId, progress, expected | Yönetici bildirimi |
| `call.ringing` | call_center | callId, userIds (temsilci) — kayıt bilgisi taşımaz; ekran açma yetkiyle ayrıca sorulur | ekran açma (SSE), wallboard |
| `call.answered` / `call.held` / `call.resumed` / `call.transferred` | call_center | agentUserId | wallboard, durum |
| `call.answered` (P10a) | call_center | callId, userIds | ekran açma (SSE) |
| `call.ended` | call_center | callId, userIds (süreler çağrıdan okunur) | aktivite, SLA, rapor, dialer |
| `call.wrapped_up` | call_center | dispositionCode, followUp | görev/geri arama üretimi |
| `recording.ready` | call_center | recordingId, callId (kayıt şifreli saklandığında) | QA örnekleme |
| `agent.state_changed` | call_center | userIds (temsilci), state | canlı pano, temsilcinin diğer sekmeleri |
| `call.monitored` (P10b) | call_center | callId, userIds (temsilci), mode, by | temsilciye izleme bildirimi |
| `callback.queued` (P10b) | call_center | callbackId, userIds (hazır temsilciler) | geri arama kuyruğu |
| `telephony.connection_lost` / `telephony.connection_restored` | call_center | userIds (sağlayıcının temsilcileri) | arayüz elle kayıt modu, mutabakat |
| `telephony.reconciliation_completed` | call_center | created, corrected | rapor, audit |
| `dialer.attempt.completed` / `dialer.campaign.finished` | dialer | campaignId, callId, outcome, attempt (campaign.finished: boş) | kampanya raporu |
| `qa.evaluation.completed` | call_qa | score | bildirim (temsilci) |
| `dataservice.lookup.field_denied` | data_service | fields[] (kaynak: istemci) | audit, webhook (SCN-20) |
| `import.progress` | core | userIds (yükleyen), processed, total, finished? | içe aktarma ekranı (SSE) |
| `report.scheduled_sent` (P11b) | reporting_advanced | scheduleId, reportId, runAt, sent, skipped (alıcı başına sonuç `report_deliveries`'te) | otomasyon, audit |
| `export.completed` | reporting_advanced | rows, watermark | audit |
| `ai.summary.generated` (P12b) | ai_assistant | summaryId, userId, day, template, aiGenerated (anlatı var mı) | ölçüm |
| `ai.report.generated` (P12b) | ai_assistant | runId, reportId, version, subjectUserId, self | ölçüm, audit (başkası hakkındaysa audit'e de `ai.person_report` yazılır) |
| `ai.report.generated` (P12c, kayıtlı rapor) | ai_assistant | aynı yük; kayıtlı raporun çalışması da bu olayı yayınlar | ölçüm |
| `ai.fallback_used` | ai_assistant | kind, status | ölçüm (P12a'dan beri `ai_requests` satırı bu bilgiyi taşır; olay yayınlanmıyor) |
| `privacy.request_completed` | core | kind (export/erase) | audit |

## Audit'e ayrıca yazılan kritik eylemler (outbox'tan bağımsız, aynı transaction)
Giriş/çıkış ve başarısız giriş, MFA değişikliği, rol/izin/segment/kapsam/delegasyon değişikliği, matris yayımı, modül aç/kapat, satış modu, yapılandırma değişikliği, dışa aktarma (`report.exported`, `data.exported`) ve politika dışı her dışa aktarma denemesi (`report.export_denied`, P11b), kalıcı silme, KVKK talebi, çağrı kaydı dinleme, canlı izleme, "kullanıcı olarak gör", operatör destek erişimi, Data Servisi istemci/anahtar yönetimi, AI başka kullanıcı raporu, API anahtarı oluşturma/iptal.
