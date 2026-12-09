import { Module, type DynamicModule } from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core';
import { KeyRing, TokenSigner } from '@flexa/security';
import { ProblemFilter } from './common/problem.filter';
import { AccessGuard, TenantGuard } from './common/guards';
import { DB, ENV, HTTP_METRICS, KEYRING, MAILER, REDIS, REPORT_DB, SCANNER, SIGNER, STORAGE, type ApiDeps } from './infra/tokens';
import { AuthController } from './modules/auth/auth.controller';
import { AuthService } from './modules/auth/auth.service';
import { SessionService } from './modules/auth/session.service';
import { HealthController } from './modules/health/health.controller';
import { MetricsController } from './modules/health/metrics.controller';
import { HttpMetrics } from './infra/metrics';
import { InvitationsController } from './modules/invitations/invitations.controller';
import { MeController } from './modules/me/me.controller';
import { OidcService } from './modules/sso/oidc.service';
import { SamlService } from './modules/sso/saml.service';
import { SsoMembersService } from './modules/sso/sso-members.service';
import { SsoProvidersService } from './modules/sso/sso-providers.service';
import { SecurityPolicyService } from './modules/auth/security-policy.service';
import { SsoController } from './modules/sso/sso.controller';
import { ProvisioningService } from './modules/tenancy/provisioning.service';
import { TenancyController } from './modules/tenancy/tenancy.controller';
import { TaskConfigController } from './modules/tasks/config.controller';
import { ConfigEditService } from './modules/tasks/config-edit.service';
import { RqlController } from './modules/tasks/rql.controller';
import { TaskListService } from './modules/tasks/task-list.service';
import { TasksController } from './modules/tasks/tasks.controller';
import { TasksService } from './modules/tasks/tasks.service';
import { AccountsController, CasesController, ContactsController, CrmOperationsController, LeadsController, NotesController, OpportunitiesController } from './modules/crm/crm.controller';
import { CrmOpsService } from './modules/crm/crm-ops.service';
import { CrmService } from './modules/crm/crm.service';
import { NotesService } from './modules/crm/notes.service';
import { AccessAdminController, SHARES_CONTROLLERS } from './modules/access/access-admin.controller';
import { AccessAdminService } from './modules/access/access-admin.service';
import { GovernanceController } from './modules/access/governance.controller';
import { GovernanceService } from './modules/access/governance.service';
import { AttachmentsService } from './modules/records/attachments.service';
import { NotificationsService } from './modules/records/notifications.service';
import { RECORD_EXTRAS_CONTROLLERS, RecordItemsController } from './modules/records/records.controller';
import { RecordsService } from './modules/records/records.service';
import { AutomationController } from './modules/automation/automation.controller';
import { AutomationService } from './modules/automation/automation.service';
import { AutomationQueues } from './modules/automation/queues';
import { AutomationRunner } from './modules/automation/runner.service';
import { ApiKeysService } from './modules/integrations/api-keys.service';
import { IntegrationsController } from './modules/integrations/integrations.controller';
import { SlaService } from './modules/integrations/sla.service';
import { WebhooksService } from './modules/integrations/webhooks.service';
import { ApprovalsController } from './modules/approvals/approvals.controller';
import { ApprovalsService } from './modules/approvals/approvals.service';
import { TargetsService } from './modules/approvals/targets.service';
import { B2bController } from './modules/quotes/b2b.controller';
import { B2bService } from './modules/quotes/b2b.service';
import { ForecastController } from './modules/quotes/forecast.controller';
import { ForecastService } from './modules/quotes/forecast.service';
import { CustomersController } from './modules/customers/customers.controller';
import { CustomersService } from './modules/customers/customers.service';
import { OrdersController } from './modules/customers/orders.controller';
import { OrdersService } from './modules/customers/orders.service';
import { CampaignsController } from './modules/customers/campaigns.controller';
import { CampaignsService } from './modules/customers/campaigns.service';
import { RfmService } from './modules/customers/rfm.service';
import { CallsController, TelephonyController, TelephonyWebhookController } from './modules/telephony/telephony.controller';
import { CallsService } from './modules/telephony/calls.service';
import { CallCenterController, RecordingAudioController } from './modules/telephony/call-center.controller';
import { CallCenterService } from './modules/telephony/call-center.service';
import { ReconcileService } from './modules/telephony/reconcile.service';
import { RecordingsService } from './modules/telephony/recordings.service';
import { TelephonyService } from './modules/telephony/telephony.service';
import { AriGatewayService } from './modules/telephony/ari-gateway.service';
import { DataServiceClientsController, DataServiceController, DialerListsController } from './modules/dataservice/dataservice.controller';
import { DsClientsService } from './modules/dataservice/clients.service';
import { DialerListsService } from './modules/dataservice/dialer.service';
import { DataServiceGuard, DsAccessLog, DsClientResolver } from './modules/dataservice/ds-auth';
import { DsIngestService } from './modules/dataservice/ingest.service';
import { DsLookupService } from './modules/dataservice/lookup.service';
import { SearchController } from './modules/search/search.controller';
import { SearchService } from './modules/search/search.service';
import { DataExportService } from './modules/transfer/data-export.service';
import { RecordImportService } from './modules/transfer/record-import.service';
import { UserPrivacyService } from './modules/privacy/user-privacy.service';
import { UserPrivacyController } from './modules/privacy/user-privacy.controller';
import { ReportsController } from './modules/reports/reports.controller';
import { TeamActivityService } from './modules/manager/activity.service';
import { ManagerBoardService } from './modules/manager/board.service';
import { LeaderboardService } from './modules/manager/leaderboard.service';
import { LeaderboardController, ManagerController } from './modules/manager/manager.controller';
import { ReassignService } from './modules/manager/reassign.service';
import { DialerCampaignsService } from './modules/dialer/campaigns.service';
import { DialerCampaignsController, QaController } from './modules/dialer/dialer.controller';
import { QaService } from './modules/qa/qa.service';
import { AiController, OperatorAiController } from './modules/ai/ai.controller';
import { AiAssistant, AiJobsService } from './modules/ai/ai-jobs.service';
import { AiService } from './modules/ai/ai.service';
import { AiCollector } from './modules/ai/collector';
import { AiNotesService } from './modules/ai/notes-summary.service';
import { AiQueryService } from './modules/ai/query.service';
import { AiReportDefinitionsService } from './modules/ai/report-definitions.service';
import { AiReportService } from './modules/ai/report.service';
import { AiSummaryService } from './modules/ai/summary.service';
import { ReportExportService } from './modules/reports/report-export';
import { ReportReadModel } from './modules/reports/read-model';
import { ReportsService } from './modules/reports/reports.service';
import { SavedReportsService } from './modules/reports/saved.service';
import { ReportSummaryService } from './modules/reports/summary.service';
import { ExportsController, ImportsController } from './modules/transfer/transfer.controller';
import { QuotesController } from './modules/quotes/quotes.controller';
import { QuotesService } from './modules/quotes/quotes.service';
import { CatalogController } from './modules/catalog/catalog.controller';
import { CatalogService } from './modules/catalog/catalog.service';
import { PricingService } from './modules/catalog/pricing.service';
import { ViewsController } from './modules/views/views.controller';
import { ViewsService } from './modules/views/views.service';
import { ConfigController } from './modules/config/config.controller';
import { ConfigService } from './modules/config/config.service';
import { DeliveryService } from './modules/records/delivery.service';
import { PushService } from './modules/records/push.service';
import { DigestService } from './modules/records/digest.service';
import { StreamService } from './modules/records/stream.service';
import { BundleController } from './modules/config/bundle.controller';
import { BundleService } from './modules/config/bundle.service';
import { QuotaService } from './modules/usage/quota.service';
import { UsageController } from './modules/usage/usage.controller';
import { UsageService } from './modules/usage/usage.service';
import { OperatorController } from './modules/operator/operator.controller';
import { OperatorService } from './modules/operator/operator.service';
import { SupportAccessController } from './modules/operator/support-access.controller';
import { DeletionService } from './modules/privacy/deletion.service';
import { ExportsService } from './modules/privacy/exports.service';
import { PrivacyController } from './modules/privacy/privacy.controller';
import { IdempotencyInterceptor } from './common/idempotency';
import { ClamdScanner } from './infra/scanner';
import { storageFromEnv } from './infra/storage';

@Module({})
export class AppModule {
  static forRoot(deps: ApiDeps): DynamicModule {
    return {
      module: AppModule,
      controllers: [HealthController, MetricsController, AuthController, MeController, TenancyController, InvitationsController, SsoController, TasksController, TaskConfigController, RqlController, ViewsController, ConfigController,
        // Operation routes first: Fastify matches static segments before parameters either way, but keep it explicit.
        CrmOperationsController, AccountsController, ContactsController, LeadsController, OpportunitiesController, CasesController, NotesController,
        AccessAdminController, ...SHARES_CONTROLLERS,
        GovernanceController, RecordItemsController, ...RECORD_EXTRAS_CONTROLLERS, AutomationController, IntegrationsController, BundleController, UsageController, OperatorController, SupportAccessController, PrivacyController, CatalogController, ApprovalsController, QuotesController, B2bController, ForecastController, CustomersController, OrdersController, CampaignsController, TelephonyController, TelephonyWebhookController, CallsController, CallCenterController, RecordingAudioController, DataServiceController, DataServiceClientsController, DialerListsController, SearchController, ExportsController, ImportsController, UserPrivacyController, ReportsController, ManagerController, LeaderboardController, DialerCampaignsController, QaController, AiController, OperatorAiController],
      providers: [
        { provide: ENV, useValue: deps.env },
        { provide: DB, useValue: deps.db },
        { provide: REPORT_DB, useValue: deps.reportDb ?? deps.db },
        { provide: REDIS, useValue: deps.redis },
        { provide: HTTP_METRICS, useValue: deps.httpMetrics ?? new HttpMetrics() },
        { provide: MAILER, useValue: deps.mailer },
        { provide: SIGNER, useValue: TokenSigner.fromBase64(deps.env.JWT_PRIVATE_KEY_B64, deps.env.JWT_ISSUER) },
        { provide: KEYRING, useValue: new KeyRing(deps.env.FLEXA_MASTER_KEY, deps.env.FLEXA_MASTER_KEY_PREVIOUS ?? null) },
        { provide: APP_FILTER, useClass: ProblemFilter },
        AccessGuard,
        TenantGuard,
        SessionService,
        QuotaService,
        UsageService,
        BundleService,
        OperatorService,
        ExportsService,
        DeletionService,
        CatalogService,
        ApprovalsService,
        TargetsService,
        QuotesService,
        B2bService,
        ForecastService,
        CustomersService,
        OrdersService,
        CampaignsService,
        RfmService,
        TelephonyService,
        CallsService,
        RecordingsService,
        CallCenterService,
        ReconcileService,
        AriGatewayService,
        DsClientResolver,
        DsAccessLog,
        DataServiceGuard,
        DsLookupService,
        DsClientsService,
        DialerListsService,
        DsIngestService,
        SearchService,
        DataExportService,
        RecordImportService,
        UserPrivacyService,
        ReportReadModel,
        ReportsService,
        SavedReportsService,
        ManagerBoardService,
        ReassignService,
        TeamActivityService,
        LeaderboardService,
        DialerCampaignsService,
        QaService,
        AiService,
        AiCollector,
        AiAssistant,
        AiJobsService,
        AiSummaryService,
        AiReportService,
        AiQueryService,
        AiNotesService,
        AiReportDefinitionsService,
        ReportExportService,
        ReportSummaryService,
        PricingService,
        ProvisioningService,
        AuthService,
        SecurityPolicyService,
        SsoProvidersService,
        SsoMembersService,
        OidcService,
        SamlService,
        TasksService,
        TaskListService,
        ConfigEditService,
        CrmService,
        CrmOpsService,
        NotesService,
        AccessAdminService,
        GovernanceService,
        RecordsService,
        AttachmentsService,
        NotificationsService,
        DeliveryService,
        PushService,
        AutomationRunner,
        AutomationQueues,
        AutomationService,
        SlaService,
        ViewsService,
        ConfigService,
        WebhooksService,
        ApiKeysService,
        StreamService,
        DigestService,
        { provide: APP_INTERCEPTOR, useClass: IdempotencyInterceptor },
        { provide: STORAGE, useValue: deps.storage !== undefined ? deps.storage : storageFromEnv(deps.env) },
        { provide: SCANNER, useValue: deps.scanner !== undefined ? deps.scanner : deps.env.CLAMAV_HOST ? new ClamdScanner(deps.env.CLAMAV_HOST, deps.env.CLAMAV_PORT) : null },
      ],
    };
  }
}
