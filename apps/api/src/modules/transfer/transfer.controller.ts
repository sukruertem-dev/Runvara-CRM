import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query, Res, UseGuards } from '@nestjs/common';
import { ExportQuery, ImportStart, ImportUploadQuery, type z } from '@flexa/contracts';
import type { FastifyReply } from 'fastify';
import { TenantGuard } from '../../common/guards';
import { Client, CurrentTenant, type ClientInfo, type TenantRequestContext } from '../../common/request-context';
import { ZodPipe } from '../../common/zod.pipe';
import { DataExportService } from './data-export.service';
import { RecordImportService } from './record-import.service';

const Id = new ParseUUIDPipe();

@Controller('v1/exports')
@UseGuards(TenantGuard)
export class ExportsController {
  constructor(private readonly svc: DataExportService) {}

  /** A list as CSV or XLSX, streamed (same filter, scope and field security as the list). */
  @Get(':type')
  async export(@CurrentTenant() t: TenantRequestContext, @Client() c: ClientInfo, @Param('type') type: string,
    @Query(new ZodPipe(ExportQuery)) q: z.infer<typeof ExportQuery>, @Res() reply: FastifyReply) {
    const out = await this.svc.start(t, type, q, c.ip);
    await reply.header('content-type', out.contentType).header('content-disposition', `attachment; filename="${out.filename}"`).header('cache-control', 'no-store').send(out.stream);
  }
}

@Controller('v1/imports')
@UseGuards(TenantGuard)
export class ImportsController {
  constructor(private readonly svc: RecordImportService) {}

  /** The file is the body (text/csv or the XLSX type); `?type=contact&name=file.csv`. */
  @Post()
  upload(@CurrentTenant() t: TenantRequestContext, @Client() c: ClientInfo, @Query(new ZodPipe(ImportUploadQuery)) q: z.infer<typeof ImportUploadQuery>, @Body() body: unknown) {
    return this.svc.upload(t, q, body, c.ip);
  }

  @Get()
  list(@CurrentTenant() t: TenantRequestContext) {
    return this.svc.list(t);
  }

  @Get(':id')
  get(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string) {
    return this.svc.get(t, id);
  }

  @Post(':id/dry-run')
  @HttpCode(202)
  dryRun(@CurrentTenant() t: TenantRequestContext, @Client() c: ClientInfo, @Param('id', Id) id: string, @Body(new ZodPipe(ImportStart)) body: z.infer<typeof ImportStart>) {
    return this.svc.start(t, id, body, 'dry_run', c.ip);
  }

  @Post(':id/run')
  @HttpCode(202)
  run(@CurrentTenant() t: TenantRequestContext, @Client() c: ClientInfo, @Param('id', Id) id: string, @Body(new ZodPipe(ImportStart)) body: z.infer<typeof ImportStart>) {
    return this.svc.start(t, id, body, 'run', c.ip);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  cancel(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string) {
    return this.svc.cancel(t, id);
  }

  @Get(':id/errors.csv')
  async errors(@CurrentTenant() t: TenantRequestContext, @Param('id', Id) id: string, @Res() reply: FastifyReply) {
    const csv = await this.svc.errorsCsv(t, id);
    await reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', `attachment; filename="import-${id}-errors.csv"`).send(csv);
  }
}
