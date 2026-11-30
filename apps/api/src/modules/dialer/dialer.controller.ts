import { Body, Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Query, UseGuards } from '@nestjs/common';
import { DialerCampaignCreate, DialerCampaignPatch, QaAcknowledge, QaFormInput, QaListQuery, QaSampleRequest, QaScoreInput, type z } from '@flexa/contracts';
import { TenantGuard } from '../../common/guards';
import { requireIfMatch } from '../../common/http-helpers';
import { CurrentTenant, type TenantRequestContext } from '../../common/request-context';
import { ZodPipe } from '../../common/zod.pipe';
import { QaService } from '../qa/qa.service';
import { DialerCampaignsService } from './campaigns.service';

// P11d routes (docs/p11-plan.md §24–26): `/v1/dialer` belongs to the dialer module, `/v1/qa` to call_qa.

const Id = new ParseUUIDPipe();

@Controller('v1/dialer')
@UseGuards(TenantGuard)
export class DialerCampaignsController {
  constructor(private readonly svc: DialerCampaignsService) {}

  @Get('campaigns')
  list(@CurrentTenant() t: TenantRequestContext) {
    return this.svc.list(t);
  }

  @Post('campaigns')
  create(@CurrentTenant() t: TenantRequestContext, @Body(new ZodPipe(DialerCampaignCreate)) body: z.infer<typeof DialerCampaignCreate>) {
    return this.svc.create(t, body);
  }

  @Get('campaigns/:id')
  get(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string) {
    return this.svc.get(t, id);
  }

  @Patch('campaigns/:id')
  patch(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string, @Headers('if-match') ifMatch: string | undefined, @Body(new ZodPipe(DialerCampaignPatch)) body: z.infer<typeof DialerCampaignPatch>) {
    return this.svc.patch(t, id, requireIfMatch(ifMatch), body);
  }

  @Post('campaigns/:id/start')
  @HttpCode(200)
  start(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string) {
    return this.svc.start(t, id);
  }

  @Post('campaigns/:id/pause')
  @HttpCode(200)
  pause(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string) {
    return this.svc.pause(t, id);
  }

  @Post('campaigns/:id/finish')
  @HttpCode(200)
  finish(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string) {
    return this.svc.finish(t, id);
  }

  @Get('my-campaigns')
  mine(@CurrentTenant() t: TenantRequestContext) {
    return this.svc.myCampaigns(t);
  }

  @Post('campaigns/:id/next')
  @HttpCode(200)
  next(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string) {
    return this.svc.next(t, id);
  }

  @Post('entries/:id/dial')
  @HttpCode(200)
  dial(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string) {
    return this.svc.dial(t, id);
  }

  @Post('entries/:id/skip')
  @HttpCode(200)
  skip(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string) {
    return this.svc.skip(t, id);
  }
}

@Controller('v1/qa')
@UseGuards(TenantGuard)
export class QaController {
  constructor(private readonly svc: QaService) {}

  @Get('forms')
  forms(@CurrentTenant() t: TenantRequestContext) {
    return this.svc.listForms(t);
  }

  @Post('forms')
  createForm(@CurrentTenant() t: TenantRequestContext, @Body(new ZodPipe(QaFormInput)) body: z.output<typeof QaFormInput>) {
    return this.svc.createForm(t, body);
  }

  @Put('forms/:id')
  updateForm(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string, @Headers('if-match') ifMatch: string | undefined, @Body(new ZodPipe(QaFormInput)) body: z.output<typeof QaFormInput>) {
    return this.svc.updateForm(t, id, requireIfMatch(ifMatch), body);
  }

  @Post('samples')
  sample(@CurrentTenant() t: TenantRequestContext, @Body(new ZodPipe(QaSampleRequest)) body: z.output<typeof QaSampleRequest>) {
    return this.svc.sample(t, body);
  }

  @Get('evaluations')
  list(@CurrentTenant() t: TenantRequestContext, @Query(new ZodPipe(QaListQuery)) q: z.output<typeof QaListQuery>) {
    return this.svc.list(t, q);
  }

  @Get('evaluations/:id')
  get(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string) {
    return this.svc.get(t, id);
  }

  @Put('evaluations/:id')
  score(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string, @Headers('if-match') ifMatch: string | undefined, @Body(new ZodPipe(QaScoreInput)) body: z.output<typeof QaScoreInput>) {
    return this.svc.score(t, id, requireIfMatch(ifMatch), body);
  }

  @Get('evaluations/:id/mentionable')
  mentionable(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string, @Query('q') q: string | undefined) {
    return this.svc.mentionable(t, id, (q ?? '').slice(0, 100));
  }

  @Post('evaluations/:id/acknowledge')
  @HttpCode(200)
  acknowledge(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string, @Body(new ZodPipe(QaAcknowledge)) body: z.output<typeof QaAcknowledge>) {
    return this.svc.acknowledge(t, id, body);
  }

  @Get('summary')
  summary(@CurrentTenant() t: TenantRequestContext) {
    return this.svc.summary(t);
  }
}
