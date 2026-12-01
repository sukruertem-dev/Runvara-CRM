import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query, Res, UseGuards } from '@nestjs/common';
import { AiFeedbackCreate, AiGlossaryPut, AiJobCreate, AiKillSwitch, AiModelInput, AiPreviewRequest, AiQueryRequest, AiReportDefinitionInput, AiReportExportQuery, AiReportRequest, AiSuggestionTask, AiSummaryRequest, AiUsageQuery, type z } from '@flexa/contracts';
import type { FastifyReply } from 'fastify';
import { sql, type DbHandle } from '@flexa/db';
import { Inject } from '@nestjs/common';
import { TenantGuard } from '../../common/guards';
import { Client, CurrentTenant, type ClientInfo, type TenantRequestContext } from '../../common/request-context';
import { ZodPipe } from '../../common/zod.pipe';
import { DB } from '../../infra/tokens';
import { CurrentOperator, OperatorGuard, type OperatorPrincipal } from '../operator/operator.guard';
import { AiAssistant, AiJobsService } from './ai-jobs.service';
import { AiService } from './ai.service';
import { contentDisposition } from '../../infra/storage';
import { AiNotesService } from './notes-summary.service';
import { AiQueryService } from './query.service';
import { AiReportDefinitionsService } from './report-definitions.service';
import { AiReportService } from './report.service';
import { AiSummaryService } from './summary.service';

// P12a routes (docs/p12-plan.md §5–6). `/v1/ai` is the ai_assistant module's (off → 404 MODULE_DISABLED); the model
// registry and the platform switch are the operator's.

@Controller('v1/ai')
@UseGuards(TenantGuard)
export class AiController {
  constructor(
    private readonly ai: AiService, private readonly assistant: AiAssistant, private readonly jobs: AiJobsService,
    private readonly summaries: AiSummaryService, private readonly reports: AiReportService,
    private readonly query: AiQueryService, private readonly notes: AiNotesService, private readonly definitions: AiReportDefinitionsService,
  ) {}

  @Get('status')
  status(@CurrentTenant() t: TenantRequestContext) {
    return this.ai.status(t);
  }

  @Post('preview')
  @HttpCode(200)
  preview(@CurrentTenant() t: TenantRequestContext, @Body(new ZodPipe(AiPreviewRequest)) _body: z.output<typeof AiPreviewRequest>) {
    return this.assistant.day(t);
  }

  @Post('jobs')
  @HttpCode(202)
  enqueue(@CurrentTenant() t: TenantRequestContext, @Body(new ZodPipe(AiJobCreate)) body: z.output<typeof AiJobCreate>) {
    return this.jobs.enqueue(t, body.feature);
  }

  @Get('jobs/:id')
  job(@CurrentTenant() t: TenantRequestContext, @Param('id') id: string) {
    return this.jobs.get(t, id);
  }

  // ------------------------------------------------------------------ P12b: daily summary
  @Get('summary')
  summary(@CurrentTenant() t: TenantRequestContext) {
    return this.summaries.today(t);
  }

  @Post('summary')
  @HttpCode(200)
  makeSummary(@CurrentTenant() t: TenantRequestContext, @Body(new ZodPipe(AiSummaryRequest)) body: z.output<typeof AiSummaryRequest>) {
    return this.summaries.make(t, body.refresh);
  }

  // ------------------------------------------------------------------ P12b: person report and transparency
  @Get('reports/subjects')
  reportSubjects(@CurrentTenant() t: TenantRequestContext) {
    return this.reports.subjects(t);
  }

  @Post('reports')
  @HttpCode(201)
  createReport(@CurrentTenant() t: TenantRequestContext, @Client() c: ClientInfo, @Body(new ZodPipe(AiReportRequest)) body: z.output<typeof AiReportRequest>) {
    return this.reports.create(t, body, c.ip);
  }

  @Get('reports')
  listReports(@CurrentTenant() t: TenantRequestContext) {
    return this.reports.list(t);
  }

  @Get('reports/:id')
  report(@CurrentTenant() t: TenantRequestContext, @Param('id') id: string) {
    return this.reports.get(t, id);
  }

  @Post('reports/:id/regenerate')
  @HttpCode(201)
  regenerate(@CurrentTenant() t: TenantRequestContext, @Client() c: ClientInfo, @Param('id') id: string) {
    return this.reports.regenerate(t, id, c.ip);
  }

  @Get('reports/:id/export')
  async exportReport(@CurrentTenant() t: TenantRequestContext, @Client() c: ClientInfo, @Param('id') id: string, @Query(new ZodPipe(AiReportExportQuery)) q: z.output<typeof AiReportExportQuery>, @Res() reply: FastifyReply): Promise<void> {
    const f = await this.definitions.exportRun(t, id, q.format, c.ip);
    await reply.header('content-type', f.contentType).header('content-disposition', contentDisposition(f.fileName)).header('cache-control', 'private, no-store')
      .header('x-content-type-options', 'nosniff').send(f.body);
  }

  // ------------------------------------------------------------------ P12c: saved and scheduled AI reports (AIR-07)
  @Get('report-definitions')
  listDefinitions(@CurrentTenant() t: TenantRequestContext) {
    return this.definitions.list(t);
  }

  @Post('report-definitions')
  @HttpCode(201)
  createDefinition(@CurrentTenant() t: TenantRequestContext, @Body(new ZodPipe(AiReportDefinitionInput)) body: z.output<typeof AiReportDefinitionInput>) {
    return this.definitions.create(t, body);
  }

  @Put('report-definitions/:id')
  updateDefinition(@CurrentTenant() t: TenantRequestContext, @Param('id') id: string, @Body(new ZodPipe(AiReportDefinitionInput)) body: z.output<typeof AiReportDefinitionInput>) {
    return this.definitions.update(t, id, body);
  }

  @Delete('report-definitions/:id')
  @HttpCode(204)
  async removeDefinition(@CurrentTenant() t: TenantRequestContext, @Param('id') id: string): Promise<void> {
    await this.definitions.remove(t, id);
  }

  // ------------------------------------------------------------------ P12c: smart query (AIQ-01…04)
  @Post('query')
  @HttpCode(200)
  ask(@CurrentTenant() t: TenantRequestContext, @Body(new ZodPipe(AiQueryRequest)) body: z.output<typeof AiQueryRequest>) {
    return this.query.ask(t, body.question);
  }

  @Get('queries')
  queries(@CurrentTenant() t: TenantRequestContext) {
    return this.query.history(t);
  }

  @Delete('queries')
  @HttpCode(204)
  async forgetAll(@CurrentTenant() t: TenantRequestContext): Promise<void> {
    await this.query.forget(t, null);
  }

  @Delete('queries/:id')
  @HttpCode(204)
  async forgetOne(@CurrentTenant() t: TenantRequestContext, @Param('id') id: string): Promise<void> {
    await this.query.forget(t, id);
  }

  // ------------------------------------------------------------------ P12c: note summary, suggestions, feedback
  @Post('records/:type/:id/summary')
  @HttpCode(200)
  recordSummary(@CurrentTenant() t: TenantRequestContext, @Param('type') type: string, @Param('id') id: string) {
    return this.notes.summarize(t, type, id);
  }

  @Post('suggestions/task')
  @HttpCode(201)
  acceptTask(@CurrentTenant() t: TenantRequestContext, @Client() c: ClientInfo, @Body(new ZodPipe(AiSuggestionTask)) body: z.output<typeof AiSuggestionTask>) {
    return this.notes.acceptTask(t, body, c.ip);
  }

  @Post('feedback')
  @HttpCode(201)
  feedback(@CurrentTenant() t: TenantRequestContext, @Body(new ZodPipe(AiFeedbackCreate)) body: z.output<typeof AiFeedbackCreate>) {
    return this.notes.feedback(t, body);
  }

  @Get('feedback')
  feedbackSummary(@CurrentTenant() t: TenantRequestContext) {
    return this.notes.feedbackSummary(t);
  }

  @Get('about-me')
  aboutMe(@CurrentTenant() t: TenantRequestContext) {
    return this.reports.aboutMe(t);
  }

  @Get('glossary')
  glossary(@CurrentTenant() t: TenantRequestContext) {
    return this.ai.glossary(t);
  }

  @Put('glossary')
  putGlossary(@CurrentTenant() t: TenantRequestContext, @Client() c: ClientInfo, @Body(new ZodPipe(AiGlossaryPut)) body: z.output<typeof AiGlossaryPut>) {
    return this.ai.putGlossary(t, body.entries, c.ip);
  }

  @Post('kill-switch')
  @HttpCode(200)
  killSwitch(@CurrentTenant() t: TenantRequestContext, @Client() c: ClientInfo, @Body(new ZodPipe(AiKillSwitch)) body: z.output<typeof AiKillSwitch>) {
    return this.ai.killSwitch(t, body.enabled, c.ip);
  }

  @Get('usage')
  usage(@CurrentTenant() t: TenantRequestContext, @Query(new ZodPipe(AiUsageQuery)) q: z.output<typeof AiUsageQuery>) {
    return this.ai.usageLog(t, q.days);
  }
}

type ModelRow = {
  id: string; key: string; name: string; server_model: string; version: string; license: string; license_url: string; languages: string[]; context_tokens: number;
  kind: 'internal' | 'external'; base_url: string | null; status: 'active' | 'deprecated' | 'disabled'; is_default: boolean;
};

/** The operator's model registry and platform switch (AIP-03, AIP-10, AIG-11). */
@Controller('v1/operator/ai')
@UseGuards(OperatorGuard)
export class OperatorAiController {
  constructor(@Inject(DB) private readonly db: DbHandle) {}

  private async list() {
    return this.db.withAnonymous(async (tx) => {
      const rows = (await tx.execute<ModelRow>(sql`
        SELECT id, key, name, server_model, version, license, license_url, languages, context_tokens, kind, base_url, status, is_default FROM ai_models ORDER BY is_default DESC, key`)).rows;
      const [f] = (await tx.execute<{ value: unknown }>(sql`SELECT value FROM platform_flags WHERE key = 'ai_enabled'`)).rows;
      return {
        platformEnabled: f?.value !== false,
        data: rows.map((m) => ({
          id: m.id, key: m.key, name: m.name, serverModel: m.server_model, version: m.version, license: m.license, licenseUrl: m.license_url, languages: m.languages,
          contextTokens: m.context_tokens, kind: m.kind, baseUrl: m.base_url, status: m.status, isDefault: m.is_default,
        })),
      };
    });
  }

  private async log(op: OperatorPrincipal, action: string, details: Record<string, unknown>, ip: string): Promise<void> {
    await this.db.withUser(op.userId, (tx) => tx.execute(sql`
      INSERT INTO operator_actions (operator_user_id, operator_name, tenant_id, action, details, ip)
      SELECT ${op.userId}, u.display_name, NULL, ${action}, ${JSON.stringify(details)}::jsonb, ${ip}::inet FROM users u WHERE u.id = ${op.userId}`));
  }

  @Get('models')
  models() {
    return this.list();
  }

  @Put('models')
  async upsert(@CurrentOperator() op: OperatorPrincipal, @Client() c: ClientInfo, @Body(new ZodPipe(AiModelInput)) body: z.output<typeof AiModelInput>) {
    await this.db.withAnonymous((tx) => tx.execute(sql`SELECT app.operator_upsert_ai_model(${JSON.stringify({
      key: body.key, name: body.name, server_model: body.serverModel, version: body.version, license: body.license, license_url: body.licenseUrl, commercial_ok: body.commercialOk,
      languages: body.languages, context_tokens: body.contextTokens, kind: body.kind, base_url: body.baseUrl, status: body.status, is_default: body.isDefault,
    })}::jsonb)`));
    await this.log(op, 'ai.model_saved', { key: body.key, version: body.version, license: body.license, status: body.status, isDefault: body.isDefault }, c.ip);
    const found = (await this.list()).data.find((m) => m.key === body.key);
    if (!found) throw new Error('the model was not saved');
    return found;
  }

  @Post('kill-switch')
  @HttpCode(200)
  async killSwitch(@CurrentOperator() op: OperatorPrincipal, @Client() c: ClientInfo, @Body(new ZodPipe(AiKillSwitch)) body: z.output<typeof AiKillSwitch>) {
    await this.db.withAnonymous((tx) => tx.execute(sql`SELECT app.operator_set_ai_flag(${body.enabled}, ${op.userId}::uuid)`));
    await this.log(op, body.enabled ? 'ai.platform_enabled' : 'ai.platform_kill_switch', {}, c.ip);
    return this.list();
  }
}
