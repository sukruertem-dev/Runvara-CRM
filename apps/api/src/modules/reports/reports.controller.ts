import { Body, Controller, Delete, Get, Headers, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Query, Res, UseGuards } from '@nestjs/common';
import { ReadyReportQuery, ReportExportRequest, ReportQuery, ReportScheduleInput, SavedReportCreate, SavedReportPatch, type z } from '@flexa/contracts';
import type { FastifyReply } from 'fastify';
import { TenantGuard } from '../../common/guards';
import { requireIfMatch } from '../../common/http-helpers';
import { Client, CurrentTenant, type ClientInfo, type TenantRequestContext } from '../../common/request-context';
import { ZodPipe } from '../../common/zod.pipe';
import { ReportExportService } from './report-export';
import { ReportsService } from './reports.service';
import { SavedReportsService } from './saved.service';

const Id = new ParseUUIDPipe();

@Controller('v1/reports')
@UseGuards(TenantGuard)
export class ReportsController {
  constructor(private readonly reports: ReportsService, private readonly saved: SavedReportsService, private readonly exporter: ReportExportService) {}

  @Get('catalog')
  catalog(@CurrentTenant() t: TenantRequestContext) {
    return this.reports.catalog(t);
  }

  @Post('run')
  @HttpCode(200)
  run(@CurrentTenant() t: TenantRequestContext, @Body(new ZodPipe(ReportQuery)) body: z.infer<typeof ReportQuery>) {
    return this.reports.run(t, body);
  }

  @Get('ready/:key')
  ready(@CurrentTenant() t: TenantRequestContext, @Param('key') key: string, @Query(new ZodPipe(ReadyReportQuery)) q: z.infer<typeof ReadyReportQuery>) {
    const period = q.from && q.until ? { from: q.from, until: q.until } : { preset: q.preset ?? 'last30' };
    return this.reports.runReady(t, key, period);
  }

  /** The export policy decides (and audits) before anything is computed; the file is refused over its row limit. */
  @Post('export')
  @HttpCode(200)
  async export(@CurrentTenant() t: TenantRequestContext, @Client() c: ClientInfo, @Body(new ZodPipe(ReportExportRequest)) body: z.infer<typeof ReportExportRequest>, @Res() reply: FastifyReply) {
    const policy = await this.exporter.allow(t, body.source, c.ip);
    const s = body.source;
    const result = s.kind === 'query' ? await this.reports.runQuery(t, s.query)
      : s.kind === 'ready' ? await this.reports.runReady(t, s.key, s.period)
        : await this.reports.runDefinition(t, await this.saved.definitionOf(t, s.id));
    const file = await this.exporter.file(t, s, result, policy, body.format, c.ip, await this.exporter.locale(t));
    await reply.header('content-type', file.contentType).header('content-disposition', `attachment; filename="${file.filename}"`).header('cache-control', 'no-store').send(file.body);
  }

  @Get('saved')
  list(@CurrentTenant() t: TenantRequestContext) {
    return this.saved.list(t);
  }

  @Post('saved')
  create(@CurrentTenant() t: TenantRequestContext, @Body(new ZodPipe(SavedReportCreate)) body: z.infer<typeof SavedReportCreate>) {
    return this.saved.create(t, body);
  }

  @Get('saved/:id')
  get(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string) {
    return this.saved.get(t, id);
  }

  @Patch('saved/:id')
  patch(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string, @Headers('if-match') im: string | undefined, @Body(new ZodPipe(SavedReportPatch)) body: z.infer<typeof SavedReportPatch>) {
    return this.saved.patch(t, id, requireIfMatch(im), body);
  }

  @Delete('saved/:id')
  @HttpCode(204)
  async remove(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string): Promise<void> {
    await this.saved.remove(t, id);
  }

  @Get('saved/:id/result')
  result(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string) {
    return this.saved.result(t, id);
  }

  @Put('saved/:id/schedule')
  schedule(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string, @Body(new ZodPipe(ReportScheduleInput)) body: z.infer<typeof ReportScheduleInput>) {
    return this.saved.putSchedule(t, id, body);
  }

  @Delete('saved/:id/schedule')
  @HttpCode(204)
  async unschedule(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string): Promise<void> {
    await this.saved.deleteSchedule(t, id);
  }

  @Get('saved/:id/deliveries')
  deliveries(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string) {
    return this.saved.deliveries(t, id);
  }
}
