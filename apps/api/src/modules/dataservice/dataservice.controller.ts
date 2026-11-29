import { Body, Controller, Delete, Get, Headers, HttpCode, Inject, Param, ParseUUIDPipe, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { RouteConfig } from '@nestjs/platform-fastify';
import {
  buildDataServiceOpenApi, DialerListCreate, DialerListPatch, DsAccessLogQuery, DsClientCreate, DsClientPatch, DsDialerExportQuery, DsLookupQuery, z,
} from '@flexa/contracts';
import { SIGNATURE_HEADER } from '@flexa/telephony';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { TenantGuard } from '../../common/guards';
import { requireIfMatch } from '../../common/http-helpers';
import { Client, CurrentTenant, type ClientInfo, type TenantRequestContext } from '../../common/request-context';
import { ZodPipe } from '../../common/zod.pipe';
import { ENV, type ApiEnv } from '../../infra/tokens';
import { DsClientsService } from './clients.service';
import { DialerListsService } from './dialer.service';
import { CurrentDsClient, DataServiceGuard, type DsClient } from './ds-auth';
import { DsIngestService } from './ingest.service';
import { DsLookupService } from './lookup.service';

const Id = new ParseUUIDPipe();
const started = (req: FastifyRequest): number => req.ds?.startedAt ?? performance.now();
const csvCell = (v: unknown): string => {
  const s = typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : Array.isArray(v) ? v.map((x) => csvCell(x)).join('; ') : '';
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** The PBX/IVR API (ADR-0016): client keys, its own rate limit per client (the per-IP limit does not apply), own OpenAPI. */
@Controller('dataservice/v1')
export class DataServiceController {
  private readonly document: ReturnType<typeof buildDataServiceOpenApi>;

  constructor(
    private readonly lookupSvc: DsLookupService,
    private readonly ingest: DsIngestService,
    private readonly dialer: DialerListsService,
    @Inject(ENV) env: ApiEnv,
  ) {
    this.document = buildDataServiceOpenApi(env.API_PUBLIC_URL);
  }

  @Get('openapi.json')
  @RouteConfig({ rateLimit: false })
  openapi(): unknown {
    return this.document;
  }

  @Get('lookup')
  @UseGuards(DataServiceGuard)
  @RouteConfig({ rateLimit: false })
  lookup(@CurrentDsClient() c: DsClient, @Req() req: FastifyRequest, @Query(new ZodPipe(DsLookupQuery)) q: z.infer<typeof DsLookupQuery>) {
    return this.lookupSvc.lookup(c, started(req), q.phone, q.fields);
  }

  @Get('routing')
  @UseGuards(DataServiceGuard)
  @RouteConfig({ rateLimit: false })
  routing(@CurrentDsClient() c: DsClient, @Req() req: FastifyRequest, @Query(new ZodPipe(z.object({ phone: z.string().trim().min(3).max(40) }).strict())) q: { phone: string }) {
    return this.lookupSvc.routing(c, started(req), q.phone);
  }

  @Post('events')
  @HttpCode(202)
  @UseGuards(DataServiceGuard)
  @RouteConfig({ rateLimit: false })
  events(@CurrentDsClient() c: DsClient, @Req() req: FastifyRequest, @Headers(SIGNATURE_HEADER) signature: string | undefined) {
    return this.ingest.events(c, started(req), (req as FastifyRequest & { rawBody?: Buffer }).rawBody?.toString('utf8'), signature);
  }

  @Post('cdr-imports')
  @HttpCode(202)
  @UseGuards(DataServiceGuard)
  @RouteConfig({ rateLimit: false })
  createImport(@CurrentDsClient() c: DsClient, @Req() req: FastifyRequest, @Body() body: unknown) {
    return this.ingest.createImport(c, started(req), req.headers['content-type'], body);
  }

  @Get('imports/:id')
  @UseGuards(DataServiceGuard)
  @RouteConfig({ rateLimit: false })
  importStatus(@CurrentDsClient() c: DsClient, @Req() req: FastifyRequest, @Param('id', Id) id: string) {
    return this.ingest.importStatus(c, started(req), id);
  }

  @Get('dialer-lists/:id/export')
  @UseGuards(DataServiceGuard)
  @RouteConfig({ rateLimit: false })
  async exportList(@CurrentDsClient() c: DsClient, @Req() req: FastifyRequest, @Param('id', Id) id: string, @Query(new ZodPipe(DsDialerExportQuery)) q: z.infer<typeof DsDialerExportQuery>,
    @Res({ passthrough: true }) reply: FastifyReply) {
    const { result, fields } = await this.dialer.export(c, started(req), id);
    if (q.format === 'json') return result;
    // CSV: one row per number; the calling hours travel as headers (the file stays a plain table).
    void reply.header('content-type', 'text/csv; charset=utf-8');
    void reply.header('content-disposition', `attachment; filename="dialer-${id}.csv"`);
    void reply.header('x-calling-hours', `${result.callingHours.days.join(',')} ${result.callingHours.from}-${result.callingHours.to} ${result.callingHours.timezone}`);
    const cols = ['phone', ...fields];
    return [cols.join(','), ...result.rows.map((r) => cols.map((k) => csvCell((r as Record<string, unknown>)[k])).join(','))].join('\r\n') + '\r\n';
  }
}

/** Client and access-log management (A36, Admin). */
@Controller('v1/dataservice-clients')
@UseGuards(TenantGuard)
export class DataServiceClientsController {
  constructor(private readonly svc: DsClientsService) {}

  @Get()
  list(@CurrentTenant() t: TenantRequestContext) {
    return this.svc.list(t);
  }

  @Post()
  create(@CurrentTenant() t: TenantRequestContext, @Client() c: ClientInfo, @Body(new ZodPipe(DsClientCreate)) body: z.infer<typeof DsClientCreate>) {
    return this.svc.create(t, body, c.ip);
  }

  @Get('access-log')
  accessLog(@CurrentTenant() t: TenantRequestContext, @Query(new ZodPipe(DsAccessLogQuery)) q: z.infer<typeof DsAccessLogQuery>) {
    return this.svc.accessLog(t, q);
  }

  @Get('usage')
  usage(@CurrentTenant() t: TenantRequestContext) {
    return this.svc.usage(t);
  }

  @Patch(':id')
  patch(@CurrentTenant() t: TenantRequestContext, @Client() c: ClientInfo, @Param('id', Id) id: string, @Body(new ZodPipe(DsClientPatch)) body: z.infer<typeof DsClientPatch>) {
    return this.svc.patch(t, id, body, c.ip);
  }

  @Post(':id/rotate-key')
  @HttpCode(200)
  rotate(@CurrentTenant() t: TenantRequestContext, @Client() c: ClientInfo, @Param('id', Id) id: string) {
    return this.svc.rotate(t, id, c.ip);
  }

  @Post(':id/revoke')
  @HttpCode(200)
  revoke(@CurrentTenant() t: TenantRequestContext, @Client() c: ClientInfo, @Param('id', Id) id: string) {
    return this.svc.revoke(t, id, c.ip);
  }
}

/** Dialer lists (A34 `dialer.list.manage`, B137). */
@Controller('v1/dialer/lists')
@UseGuards(TenantGuard)
export class DialerListsController {
  constructor(private readonly svc: DialerListsService) {}

  @Get()
  list(@CurrentTenant() t: TenantRequestContext) {
    return this.svc.list(t);
  }

  @Post()
  create(@CurrentTenant() t: TenantRequestContext, @Body(new ZodPipe(DialerListCreate)) body: z.infer<typeof DialerListCreate>) {
    return this.svc.create(t, body);
  }

  @Patch(':id')
  patch(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string, @Headers('if-match') ifMatch: string | undefined, @Body(new ZodPipe(DialerListPatch)) body: z.infer<typeof DialerListPatch>) {
    return this.svc.patch(t, id, requireIfMatch(ifMatch), body);
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string) {
    await this.svc.remove(t, id);
  }

  @Get(':id/preview')
  preview(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string) {
    return this.svc.preview(t, id);
  }
}
