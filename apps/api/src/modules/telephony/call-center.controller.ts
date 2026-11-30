import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Query, Res, UseGuards } from '@nestjs/common';
import { AgentStateSet, CallbackComplete, CallbackCreate, CallbackListQuery, ManualCall, MonitorStart, WrapUp, type z } from '@flexa/contracts';
import type { FastifyReply } from 'fastify';
import { TenantGuard } from '../../common/guards';
import { CurrentTenant, type TenantRequestContext } from '../../common/request-context';
import { ZodPipe } from '../../common/zod.pipe';
import { CallCenterService } from './call-center.service';
import { ReconcileService } from './reconcile.service';
import { RecordingsService } from './recordings.service';

// P10b routes (docs/p10-plan.md §8–15): wrap-up, manual calls, agent state, the supervisor board, monitoring,
// callbacks, recordings, the PBX connection and reconciliation.

const Id = new ParseUUIDPipe();

@Controller()
@UseGuards(TenantGuard)
export class CallCenterController {
  constructor(private readonly svc: CallCenterService, private readonly recordings: RecordingsService, private readonly reconcile: ReconcileService) {}

  @Get('v1/call-center/dispositions')
  dispositions(@CurrentTenant() t: TenantRequestContext) {
    return this.svc.dispositions(t);
  }

  @Post('v1/calls/manual')
  manual(@CurrentTenant() t: TenantRequestContext, @Body(new ZodPipe(ManualCall)) body: z.infer<typeof ManualCall>) {
    return this.svc.manualCall(t, body);
  }

  @Post('v1/calls/:id/wrap-up')
  @HttpCode(200)
  wrapUp(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string, @Body(new ZodPipe(WrapUp)) body: z.infer<typeof WrapUp>) {
    return this.svc.wrapUp(t, id, body);
  }

  @Get('v1/me/agent-state')
  myState(@CurrentTenant() t: TenantRequestContext) {
    return this.svc.myState(t);
  }

  @Put('v1/me/agent-state')
  setState(@CurrentTenant() t: TenantRequestContext, @Body(new ZodPipe(AgentStateSet)) body: z.infer<typeof AgentStateSet>) {
    return this.svc.setState(t, body);
  }

  @Get('v1/call-center/agents')
  board(@CurrentTenant() t: TenantRequestContext) {
    return this.svc.board(t);
  }

  @Get('v1/wallboard/queues')
  queues(@CurrentTenant() t: TenantRequestContext) {
    return this.svc.queues(t);
  }

  @Post('v1/calls/:id/monitor')
  monitor(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string, @Body(new ZodPipe(MonitorStart)) body: z.infer<typeof MonitorStart>) {
    return this.svc.monitor(t, id, body);
  }

  @Get('v1/callbacks')
  callbacks(@CurrentTenant() t: TenantRequestContext, @Query(new ZodPipe(CallbackListQuery)) q: z.infer<typeof CallbackListQuery>) {
    return this.svc.listCallbacks(t, q);
  }

  @Post('v1/callbacks')
  createCallback(@CurrentTenant() t: TenantRequestContext, @Body(new ZodPipe(CallbackCreate)) body: z.infer<typeof CallbackCreate>) {
    return this.svc.createCallback(t, body);
  }

  @Post('v1/callbacks/:id/claim')
  @HttpCode(200)
  claim(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string) {
    return this.svc.claimCallback(t, id);
  }

  @Post('v1/callbacks/:id/complete')
  @HttpCode(200)
  complete(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string, @Body(new ZodPipe(CallbackComplete)) body: z.infer<typeof CallbackComplete>) {
    return this.svc.completeCallback(t, id, body.outcome);
  }

  @Get('v1/calls/:id/recordings')
  recordingsOf(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string) {
    return this.recordings.list(t, id);
  }

  @Post('v1/recordings/:id/listen')
  @HttpCode(200)
  listen(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string) {
    return this.recordings.listen(t, id);
  }

  @Post('v1/calls/:id/recording/pause')
  @HttpCode(200)
  pause(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string) {
    return this.recordings.pause(t, id, 'pause');
  }

  @Post('v1/calls/:id/recording/resume')
  @HttpCode(200)
  resume(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string) {
    return this.recordings.pause(t, id, 'resume');
  }

  @Get('v1/telephony/status')
  status(@CurrentTenant() t: TenantRequestContext) {
    return this.reconcile.status(t);
  }

  @Post('v1/telephony/providers/:id/reconcile')
  @HttpCode(200)
  reconcileNow(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string) {
    return this.reconcile.reconcileNow(t, id);
  }

  @Get('v1/telephony/reconciliations')
  reconciliations(@CurrentTenant() t: TenantRequestContext) {
    return this.reconcile.list(t);
  }
}

/** The audio behind a signed listening link: no session (an audio element cannot send one); the token decides. */
@Controller('v1/recordings')
export class RecordingAudioController {
  constructor(private readonly recordings: RecordingsService) {}

  @Get(':id/audio')
  async audio(@Param('id', Id) id: string, @Query('token') token: string | undefined, @Res() reply: FastifyReply): Promise<void> {
    const { audio, mime } = await this.recordings.audio(id, token);
    await reply
      .header('content-type', mime)
      .header('cache-control', 'private, no-store')
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; sandbox")
      .send(audio);
  }
}
