import { Inject, Injectable, Logger } from '@nestjs/common';
import { permissionScope } from '@flexa/authz';
import { sql, type Db, type DbHandle } from '@flexa/db';
import { decrypt, encrypt, hmacSha256, safeEqual } from '@flexa/security';
import { audit } from '../../common/audit';
import { authorize } from '../../common/authorize';
import { ProblemError } from '../../common/problem';
import { dbCtx, type TenantRequestContext } from '../../common/request-context';
import type { ObjectStorage } from '../../infra/storage';
import { DB, STORAGE } from '../../infra/tokens';
import { ProvisioningService } from '../tenancy/provisioning.service';
import { settingValue } from './settings';
import { TelephonyService, type ProviderRow } from './telephony.service';

// P10b (docs/p10-plan.md §11, CC-12): call recordings. The PBX reports a finished recording; we fetch the audio,
// encrypt it with the tenant key and keep it in object storage until the retention ends. Listening needs the
// permission (A30) with its policy on and the call in the listener's scope (own, team, all); otherwise the recording
// does not exist for them (404, SCN-09). Each listening link is short-lived, bound to the listener and audited. During
// a payment the agent pauses the recording (PCI).

const SYSTEM = ['b2b', 'b2c'] as const;
const LISTEN_TTL_SEC = 300;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ATTEMPTS = 10;
type RecordingRow = {
  id: string; tenant_id: string; call_id: string | null; provider_id: string; provider_call_id: string; recording_ref: string; duration_sec: number | null; status: 'pending' | 'stored' | 'failed' | 'deleted';
  storage_key: string | null; mime: string | null; key_version: number | null; attempts: number; stored_at: string | null; delete_after: string | null;
};
const iso = (v: string | null): string | null => (v ? new Date(v).toISOString() : null);
const b64url = (b: Buffer | string): string => Buffer.from(b).toString('base64url');

@Injectable()
export class RecordingsService {
  private readonly log = new Logger('recordings');

  constructor(
    @Inject(DB) private readonly db: DbHandle,
    @Inject(STORAGE) private readonly storage: ObjectStorage | null,
    private readonly telephony: TelephonyService,
    private readonly provisioning: ProvisioningService,
  ) {}

  // ------------------------------------------------------------------ fetch, store, expire
  /** Fetches and stores one pending recording; a failure is counted and tried again by the sweep. */
  async fetchSafely(tenantId: string, id: string): Promise<void> {
    try {
      await this.fetch(tenantId, id);
    } catch (e) {
      const message = (e as Error).message.slice(0, 500);
      this.log.warn(`recording ${id}: ${message}`);
      await this.db.withTenant({ tenantId, userId: null, segments: SYSTEM }, (tx) => tx.execute(sql`
        UPDATE call_recordings SET attempts = attempts + 1, error = ${message}, status = CASE WHEN attempts + 1 >= ${MAX_ATTEMPTS} THEN 'failed' ELSE status END
        WHERE id = ${id} AND status = 'pending'`));
    }
  }

  private async fetch(tenantId: string, id: string): Promise<void> {
    const ctx = { tenantId, userId: null, segments: SYSTEM };
    const prep = await this.db.withTenant(ctx, async (tx) => {
      const [r] = (await tx.execute<RecordingRow>(sql`SELECT * FROM call_recordings WHERE id = ${id} AND status = 'pending'`)).rows;
      if (!r) return null;
      const policy = await this.policy(tx);
      if (!policy.record) {
        // Recording is off for the workspace: nothing is kept.
        await tx.execute(sql`UPDATE call_recordings SET status = 'deleted', deleted_at = now(), error = 'recording is turned off' WHERE id = ${id}`);
        return null;
      }
      if (!r.call_id) {
        const [call] = (await tx.execute<{ id: string }>(sql`SELECT id FROM calls WHERE provider_id = ${r.provider_id} AND provider_call_id = ${r.provider_call_id}`)).rows;
        // Not known yet: counted as a try; the sweep comes back (10 tries, every 5 minutes).
        if (!call) throw new Error(`call ${r.provider_call_id} is not known yet`);
        await tx.execute(sql`UPDATE call_recordings SET call_id = ${call.id} WHERE id = ${id}`);
        r.call_id = call.id;
      }
      const provider = (await tx.execute<ProviderRow>(sql`SELECT * FROM telephony_providers WHERE id = ${r.provider_id}`)).rows[0];
      if (!provider) throw new Error('provider gone');
      return { r, adapter: await this.telephony.adapter(tx, provider), key: await this.provisioning.tenantKey(tx, tenantId), retentionDays: policy.retentionDays };
    });
    if (!prep) return;
    if (!this.storage) throw new Error('object storage is not configured');
    const got = await prep.adapter.fetchRecording(prep.r.recording_ref);
    if (!got.ok) throw new Error(`${got.code}${got.message ? `: ${got.message}` : ''}`);
    const key = `recordings/${tenantId}/${id}`;
    // Encrypted before it leaves the process: object storage only ever holds ciphertext (AAD binds it to this row).
    await this.storage.put(key, encrypt(prep.key.key, got.audio, `recording:${id}`), 'application/octet-stream', `${id}.bin`);
    await this.db.withTenant(ctx, async (tx) => {
      await tx.execute(sql`UPDATE call_recordings SET status = 'stored', storage_key = ${key}, size_bytes = ${got.audio.length}, mime = ${got.mime}, key_version = ${prep.key.version},
        stored_at = now(), delete_after = now() + make_interval(days => ${prep.retentionDays}), error = NULL WHERE id = ${id}`);
      await tx.execute(sql`INSERT INTO outbox_events (tenant_id, type, resource_type, resource_id, actor, payload, correlation_id)
        VALUES (${tenantId}, 'recording.ready', 'call', ${prep.r.call_id}, ${JSON.stringify({ type: 'system', id: null })}::jsonb, ${JSON.stringify({ recordingId: id, callId: prep.r.call_id })}::jsonb, gen_random_uuid())`);
    });
  }

  /** Every few minutes: pending recordings are fetched again; recordings past their retention are deleted. */
  async sweep(limit = 200): Promise<number> {
    const due = await this.db.withAnonymous(async (tx) => (await tx.execute<{ tenant_id: string; id: string; action: 'fetch' | 'expire' }>(sql`SELECT tenant_id, id, action FROM app.recordings_due(${limit})`)).rows);
    for (const d of due) {
      if (d.action === 'fetch') await this.fetchSafely(d.tenant_id, d.id);
      else await this.expire(d.tenant_id, d.id);
    }
    return due.length;
  }

  private async expire(tenantId: string, id: string): Promise<void> {
    await this.db.withTenant({ tenantId, userId: null, segments: SYSTEM }, async (tx) => {
      const [r] = (await tx.execute<RecordingRow>(sql`SELECT * FROM call_recordings WHERE id = ${id} AND status = 'stored' FOR UPDATE`)).rows;
      if (!r?.storage_key) return;
      if (this.storage) await this.storage.remove(r.storage_key);
      await tx.execute(sql`UPDATE call_recordings SET status = 'deleted', storage_key = NULL, stored_at = NULL, deleted_at = now() WHERE id = ${id}`);
      await audit(tx, tenantId, { action: 'recording.deleted', actorType: 'system', actorId: null, targetType: 'call_recording', targetId: id, details: { callId: r.call_id, reason: 'retention' } });
    });
  }

  private async policy(tx: Db): Promise<{ record: boolean; retentionDays: number }> {
    const v = await settingValue(tx, 'call_center.recording_policy') as { record: boolean; retentionDays: number };
    return { record: v.record, retentionDays: v.retentionDays };
  }

  // ------------------------------------------------------------------ listening (A30)
  /** May this person listen to the recordings of this call? Scope of A30 over the call's agent. */
  private async listenable(tx: Db, t: TenantRequestContext, callId: string): Promise<boolean> {
    const scope = permissionScope(t.authz, 'call_center.recording.listen');
    if (scope.kind === 'none') return false;
    const [c] = (await tx.execute<{ agent_user_id: string | null }>(sql`SELECT agent_user_id FROM calls WHERE id = ${callId}`)).rows;
    if (!c) return false;
    if (scope.kind === 'all') return true;
    const me = t.principal.userId;
    if (scope.own && c.agent_user_id === me) return true;
    return scope.team && c.agent_user_id !== null && t.access.teamMemberIds.includes(c.agent_user_id);
  }

  async list(t: TenantRequestContext, callId: string) {
    return this.db.withTenant(dbCtx(t), async (tx) => {
      if (!(await this.listenable(tx, t, callId))) throw new ProblemError('NOT_FOUND');
      const rows = (await tx.execute<RecordingRow>(sql`SELECT * FROM call_recordings WHERE call_id = ${callId} ORDER BY created_at`)).rows;
      const pauses = (await tx.execute<{ paused_at: string; resumed_at: string | null }>(sql`
        SELECT paused_at, resumed_at FROM recording_pauses WHERE call_id = ${callId} ORDER BY paused_at`)).rows.map((p) => ({ from: iso(p.paused_at) ?? '', to: iso(p.resumed_at) }));
      return { data: rows.map((r) => ({ id: r.id, callId: r.call_id, status: r.status, durationSec: r.duration_sec, storedAt: iso(r.stored_at), deleteAfter: iso(r.delete_after), pauses })) };
    });
  }

  /** A link to the audio for five minutes, bound to this listener; the issue is audited (CC-12 access audit). */
  async listen(t: TenantRequestContext, id: string) {
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const [r] = (await tx.execute<RecordingRow>(sql`SELECT * FROM call_recordings WHERE id = ${id}`)).rows;
      if (!r?.call_id || !(await this.listenable(tx, t, r.call_id))) throw new ProblemError('NOT_FOUND');
      if (r.status !== 'stored') throw new ProblemError('CONFLICT', `the recording is ${r.status}`);
      const exp = Math.floor(Date.now() / 1000) + LISTEN_TTL_SEC;
      const payload = b64url(JSON.stringify({ r: id, u: t.principal.userId, t: t.tenant.id, exp }));
      const { key } = await this.provisioning.tenantKey(tx, t.tenant.id);
      const token = `${payload}.${b64url(hmacSha256(key, `recording-listen|${payload}`))}`;
      await audit(tx, t.tenant.id, { action: 'recording.accessed', actorType: 'user', actorId: t.principal.userId, targetType: 'call_recording', targetId: id, details: { callId: r.call_id } });
      return { url: `/v1/recordings/${id}/audio?token=${encodeURIComponent(token)}`, expiresAt: new Date(exp * 1000).toISOString() };
    });
  }

  /** The audio behind a listening link: the token names the tenant, the recording and the listener, signed with the
   *  tenant key; expired → 410; anything else wrong → 404 (nothing to learn by guessing). */
  async audio(id: string, token: string | undefined): Promise<{ audio: Buffer; mime: string }> {
    const [payload, mac] = (token ?? '').split('.');
    if (!payload || !mac) throw new ProblemError('NOT_FOUND');
    let claims: { r?: unknown; u?: unknown; t?: unknown; exp?: unknown };
    try {
      claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as typeof claims;
    } catch {
      throw new ProblemError('NOT_FOUND');
    }
    if (claims.r !== id || typeof claims.t !== 'string' || typeof claims.u !== 'string' || typeof claims.exp !== 'number' || !UUID.test(claims.t)) throw new ProblemError('NOT_FOUND');
    const tenantId = claims.t;
    const out = await this.db.withTenant({ tenantId, userId: null, segments: SYSTEM }, async (tx) => {
      const { key } = await this.provisioning.tenantKey(tx, tenantId).catch(() => { throw new ProblemError('NOT_FOUND'); });
      if (!safeEqual(b64url(hmacSha256(key, `recording-listen|${payload}`)), mac)) throw new ProblemError('NOT_FOUND');
      if (claims.exp as number < Date.now() / 1000) throw new ProblemError('TOKEN_INVALID', 'the listening link expired');
      const [r] = (await tx.execute<RecordingRow>(sql`SELECT * FROM call_recordings WHERE id = ${id} AND status = 'stored'`)).rows;
      if (!r?.storage_key) throw new ProblemError('NOT_FOUND');
      // The link is signed with the current key; the audio opens with the key version it was stored under.
      return { r, key: r.key_version === null ? key : (await this.provisioning.tenantKey(tx, tenantId, r.key_version)).key };
    });
    if (!this.storage || !out.r.storage_key) throw new ProblemError('NOT_FOUND');
    const chunks: Buffer[] = [];
    for await (const c of await this.storage.stream(out.r.storage_key)) chunks.push(Buffer.from(c));
    return { audio: decrypt(out.key, Buffer.concat(chunks), `recording:${id}`), mime: out.r.mime ?? 'audio/mpeg' };
  }

  // ------------------------------------------------------------------ PCI pause
  /** The agent of a live call pauses or resumes its recording; the PBX must confirm, else 502. */
  async pause(t: TenantRequestContext, callId: string, action: 'pause' | 'resume') {
    authorize(t, 'call_center.call.receive');
    const prep = await this.db.withTenant(dbCtx(t), async (tx) => {
      const [c] = (await tx.execute<{ id: string; status: string; agent_user_id: string | null; provider_id: string; provider_call_id: string }>(sql`
        SELECT id, status, agent_user_id, provider_id, provider_call_id FROM calls WHERE id = ${callId}`)).rows;
      if (!c || c.agent_user_id !== t.principal.userId) throw new ProblemError('NOT_FOUND');
      if (c.status !== 'answered' && c.status !== 'held') throw new ProblemError('CALL_NOT_ACTIVE');
      const provider = await this.telephony.providerRow(tx, c.provider_id);
      return { c, adapter: await this.telephony.adapter(tx, provider) };
    });
    const r = await prep.adapter.setRecording(prep.c.provider_call_id, action);
    if (!r.ok) throw new ProblemError('TELEPHONY_UNAVAILABLE', r.message ?? r.code);
    return this.db.withTenant(dbCtx(t), async (tx) => {
      if (action === 'pause') {
        await tx.execute(sql`INSERT INTO recording_pauses (tenant_id, call_id, paused_by) VALUES (${t.tenant.id}, ${callId}, ${t.principal.userId}) ON CONFLICT DO NOTHING`);
      } else {
        await tx.execute(sql`UPDATE recording_pauses SET resumed_at = now() WHERE call_id = ${callId} AND resumed_at IS NULL`);
      }
      await audit(tx, t.tenant.id, { action: action === 'pause' ? 'recording.paused' : 'recording.resumed', actorType: 'user', actorId: t.principal.userId, targetType: 'call', targetId: callId });
      const open = (await tx.execute(sql`SELECT 1 FROM recording_pauses WHERE call_id = ${callId} AND resumed_at IS NULL`)).rowCount ?? 0;
      return { paused: open > 0 };
    });
  }
}
