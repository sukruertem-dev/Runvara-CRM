import { sql, type Db } from '@flexa/db';

// The agent state machine (CC-10, docs/p10-plan.md §9): offline, ready, on_call, wrap_up, break (with a reason).
// A call moves its agent (answer → on_call, end → wrap_up, wrap-up saved or its timer → ready); the agent sets
// ready, break or offline; the PBX reports its side. Every change closes the open history row and opens one.

export type AgentState = 'offline' | 'ready' | 'on_call' | 'wrap_up' | 'break';
export type StateSource = 'manual' | 'call' | 'provider' | 'system';
export type AgentStateRow = { state: AgentState; reason: string | null; since: string; call_id: string | null };

export async function currentState(tx: Db, userId: string): Promise<AgentStateRow> {
  const [row] = (await tx.execute<AgentStateRow>(sql`SELECT state, reason, since, call_id FROM agent_states WHERE user_id = ${userId}`)).rows;
  return row ?? { state: 'offline', reason: null, since: new Date(0).toISOString(), call_id: null };
}

/** Moves an agent; nothing happens when the state, reason and call are already those. Answers whether it moved. */
export async function moveAgent(
  tx: Db, tenantId: string, userId: string,
  next: { state: AgentState; reason?: string | null; callId?: string | null; source: StateSource },
): Promise<boolean> {
  const reason = next.state === 'break' ? (next.reason ?? null) : null;
  const callId = next.state === 'on_call' || next.state === 'wrap_up' ? (next.callId ?? null) : null;
  const [cur] = (await tx.execute<AgentStateRow>(sql`SELECT state, reason, since, call_id FROM agent_states WHERE user_id = ${userId} FOR UPDATE`)).rows;
  if (cur && cur.state === next.state && cur.reason === reason && cur.call_id === callId) return false;
  await tx.execute(sql`
    INSERT INTO agent_states (tenant_id, user_id, state, reason, since, call_id) VALUES (${tenantId}, ${userId}, ${next.state}, ${reason}, now(), ${callId})
    ON CONFLICT (tenant_id, user_id) DO UPDATE SET state = EXCLUDED.state, reason = EXCLUDED.reason, since = now(), call_id = EXCLUDED.call_id, version = agent_states.version + 1`);
  await tx.execute(sql`UPDATE agent_state_history SET ended_at = now() WHERE user_id = ${userId} AND ended_at IS NULL`);
  await tx.execute(sql`INSERT INTO agent_state_history (tenant_id, user_id, state, reason, source) VALUES (${tenantId}, ${userId}, ${next.state}, ${reason}, ${next.source})`);
  // Supervisors' boards and the agent's own other tabs follow (the stream delivers it to the agent; the board refetches).
  await tx.execute(sql`INSERT INTO outbox_events (tenant_id, type, resource_type, resource_id, actor, payload, correlation_id)
    VALUES (${tenantId}, 'agent.state_changed', 'user', ${userId}, ${JSON.stringify({ type: 'system', id: null })}::jsonb,
      ${JSON.stringify({ userIds: [userId], state: next.state })}::jsonb, gen_random_uuid())`);
  return true;
}

/** A call's effect on its agent: answered → on call; ended → wrap-up (only from being on that call). */
export async function followCall(tx: Db, tenantId: string, userId: string, callId: string, status: 'ringing' | 'answered' | 'held' | 'ended'): Promise<void> {
  if (status === 'answered' || status === 'held') {
    const cur = await currentState(tx, userId);
    if (cur.state === 'on_call' && cur.call_id === callId) return;
    await moveAgent(tx, tenantId, userId, { state: 'on_call', callId, source: 'call' });
  } else if (status === 'ended') {
    const cur = await currentState(tx, userId);
    // On this call, or on a call the PBX reported without naming it: the end of this call ends it.
    if (cur.state === 'on_call' && (cur.call_id === callId || cur.call_id === null)) await moveAgent(tx, tenantId, userId, { state: 'wrap_up', callId, source: 'call' });
  }
}
