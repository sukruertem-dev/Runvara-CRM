import { Body, Controller, Delete, Get, Headers, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { RouteConfig } from '@nestjs/platform-fastify';
import { CallLink, CallListQuery, ClickToCall, DncCreate, ExtensionSet, NumberCreate, ProviderCreate, ProviderPatch, TelephonyQueueCreate, type z } from '@flexa/contracts';
import { SIGNATURE_HEADER } from '@flexa/telephony';
import type { FastifyRequest } from 'fastify';
import { TenantGuard } from '../../common/guards';
import { CurrentTenant, type TenantRequestContext } from '../../common/request-context';
import { ZodPipe } from '../../common/zod.pipe';
import { CallsService } from './calls.service';
import { TelephonyService } from './telephony.service';

const Id = new ParseUUIDPipe();

/** Provider callbacks: no session, a signature (and the provider's IP allow list); limited per provider. */
@Controller('v1/telephony/webhooks')
export class TelephonyWebhookController {
  constructor(private readonly calls: CallsService) {}

  @Post(':providerId')
  @HttpCode(202)
  @RouteConfig({ rateLimit: { max: 1200, timeWindow: '1 minute', keyGenerator: (req: FastifyRequest) => `tel:${String((req.params as { providerId?: string }).providerId)}` } })
  async hook(@Param('providerId', Id) providerId: string, @Headers(SIGNATURE_HEADER) signature: string | undefined, @Req() req: FastifyRequest): Promise<void> {
    await this.calls.ingest(providerId, (req as FastifyRequest & { rawBody?: Buffer }).rawBody?.toString('utf8'), signature, req.ip);
  }
}

@Controller('v1/telephony')
@UseGuards(TenantGuard)
export class TelephonyController {
  constructor(private readonly svc: TelephonyService) {}

  @Get('config')
  config(@CurrentTenant() t: TenantRequestContext) {
    return this.svc.config(t);
  }

  @Post('providers')
  createProvider(@CurrentTenant() t: TenantRequestContext, @Body(new ZodPipe(ProviderCreate)) body: z.infer<typeof ProviderCreate>) {
    return this.svc.createProvider(t, body);
  }

  @Patch('providers/:id')
  patchProvider(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string, @Body(new ZodPipe(ProviderPatch)) body: z.infer<typeof ProviderPatch>) {
    return this.svc.patchProvider(t, id, body);
  }

  @Post('providers/:id/rotate-secret')
  @HttpCode(200)
  rotate(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string) {
    return this.svc.rotateSecret(t, id);
  }

  @Post('providers/:id/test')
  @HttpCode(200)
  test(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string) {
    return this.svc.testProvider(t, id);
  }

  @Post('numbers')
  addNumber(@CurrentTenant() t: TenantRequestContext, @Body(new ZodPipe(NumberCreate)) body: z.infer<typeof NumberCreate>) {
    return this.svc.addNumber(t, body);
  }

  @Delete('numbers/:id')
  @HttpCode(200)
  removeNumber(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string) {
    return this.svc.removeNumber(t, id);
  }

  @Post('queues')
  addQueue(@CurrentTenant() t: TenantRequestContext, @Body(new ZodPipe(TelephonyQueueCreate)) body: z.infer<typeof TelephonyQueueCreate>) {
    return this.svc.addQueue(t, body);
  }

  @Put('extensions')
  setExtension(@CurrentTenant() t: TenantRequestContext, @Body(new ZodPipe(ExtensionSet)) body: z.infer<typeof ExtensionSet>) {
    return this.svc.setExtension(t, body);
  }

  @Delete('extensions/:providerId/:extension')
  @HttpCode(200)
  removeExtension(@CurrentTenant() t: TenantRequestContext, @Param('providerId', Id) providerId: string, @Param('extension') extension: string) {
    return this.svc.removeExtension(t, providerId, extension);
  }

  @Get('dnc')
  dnc(@CurrentTenant() t: TenantRequestContext) {
    return this.svc.listDnc(t);
  }

  @Post('dnc')
  addDnc(@CurrentTenant() t: TenantRequestContext, @Body(new ZodPipe(DncCreate)) body: z.infer<typeof DncCreate>) {
    return this.svc.addDnc(t, body);
  }

  @Delete('dnc/:e164')
  @HttpCode(200)
  removeDnc(@CurrentTenant() t: TenantRequestContext, @Param('e164') e164: string) {
    return this.svc.removeDnc(t, e164);
  }
}

@Controller('v1/calls')
@UseGuards(TenantGuard)
export class CallsController {
  constructor(private readonly svc: CallsService) {}

  @Get()
  list(@CurrentTenant() t: TenantRequestContext, @Query(new ZodPipe(CallListQuery)) q: z.infer<typeof CallListQuery>) {
    return this.svc.list(t, q);
  }

  @Post()
  place(@CurrentTenant() t: TenantRequestContext, @Body(new ZodPipe(ClickToCall)) body: z.infer<typeof ClickToCall>) {
    return this.svc.clickToCall(t, body);
  }

  @Get(':id')
  get(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string) {
    return this.svc.get(t, id);
  }

  @Get(':id/screen-pop')
  screenPop(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string) {
    return this.svc.screenPop(t, id);
  }

  @Put(':id/related')
  link(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string, @Body(new ZodPipe(CallLink)) body: z.infer<typeof CallLink>) {
    return this.svc.link(t, id, body);
  }
}
