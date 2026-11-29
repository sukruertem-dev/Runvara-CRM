import type { TelephonyEvent } from './schema';

// The adapter interface (ADR-0015 §2). P10a implements the webhook CCaaS adapter; Asterisk ARI follows in P10c.
// A command a provider cannot do answers `CAPABILITY_UNSUPPORTED`; the UI hides it from the capabilities.

export interface ProviderCapabilities {
  originate: boolean;
  hangup: boolean;
  hold: boolean;
  transfer: boolean;
  recording: boolean;
  monitoring: boolean;
  agentStateSync: boolean;
  cdrPull: boolean;
}

export interface ProviderConfig {
  /** The provider's REST base URL (commands, health). */
  baseUrl: string;
  accountId: string;
  apiToken: string;
}

export type CommandResult = { ok: true; providerCallId?: string } | { ok: false; code: 'CAPABILITY_UNSUPPORTED' | 'PROVIDER_ERROR' | 'PROVIDER_UNREACHABLE'; message?: string };

export interface OriginateCommand {
  /** The agent's extension that rings first. */
  fromExtension: string;
  /** The caller ID shown to the customer (one of the tenant's DIDs). */
  callerId: string;
  to: string;
  /** Our call id, echoed back by the provider so its events join the call. */
  reference: string;
}

export interface TelephonyProvider {
  readonly kind: string;
  capabilities(): ProviderCapabilities;
  /** Reachable and the credentials accepted. */
  health(): Promise<CommandResult>;
  originate(cmd: OriginateCommand): Promise<CommandResult>;
  hangup(providerCallId: string): Promise<CommandResult>;
  /** A raw webhook body as normalized events (verification happens before, with the stored secret). */
  parseWebhook(body: unknown, receivedAt: Date): TelephonyEvent[];
}
