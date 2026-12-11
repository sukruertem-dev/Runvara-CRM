/** Minimal i18n: Turkish is the default UI language, English mirrors the same keys. */

import { formatMessage, type MessageVars } from './icu';
import { appEn, appTr } from './messages-app';
import { approvalsEn, approvalsTr } from './messages-approvals';
import { catalogEn, catalogTr } from './messages-catalog';
import { configEn, configTr } from './messages-config';
import { platformEn, platformTr } from './messages-platform';
import { mentionsEn, mentionsTr } from './messages-mentions';
import { notificationsEn, notificationsTr } from './messages-notifications';
import { operatorEn, operatorTr } from './messages-operator';
import { quotesEn, quotesTr } from './messages-quotes';
import { b2bEn, b2bTr } from './messages-b2b';
import { forecastEn, forecastTr } from './messages-forecast';
import { customersEn, customersTr } from './messages-customers';
import { ordersEn, ordersTr } from './messages-orders';
import { campaignsEn, campaignsTr } from './messages-campaigns';
import { telephonyEn, telephonyTr } from './messages-telephony';
import { callCenterEn, callCenterTr } from './messages-callcenter';
import { dataServiceEn, dataServiceTr } from './messages-dataservice';
import { transferEn, transferTr } from './messages-transfer';
import { reportsEn, reportsTr } from './messages-reports';
import { managerEn, managerTr } from './messages-manager';
import { dialerQaEn, dialerQaTr } from './messages-dialerqa';
import { aiEn, aiTr } from './messages-ai';
import { securityEn, securityTr } from './messages-security';
import { settingsEn, settingsTr } from './messages-settings';
import { viewsEn, viewsTr } from './messages-views';

const baseTr = {
  'brand.name': 'Flexa',
  'brand.tagline': 'İşini Tek Platformda Yönet',
  'common.loading': 'Yükleniyor…',
  'common.copy': 'Kopyala',
  'common.copied': 'Kopyalandı',
  'common.email': 'E-posta',
  'common.password': 'Parola',
  'common.pending': 'İşleniyor…',
  'common.error': 'Hata',

  'signup.title': 'Hesap oluştur',
  'signup.lead': 'Çalışma alanınızı birkaç adımda kurun.',
  'signup.displayName': 'Ad Soyad',
  'signup.tenantName': 'Firma adı',
  'signup.tenantSlug': 'Çalışma alanı adresi',
  'signup.tenantSlugHint': 'Küçük harf, rakam ve tire; 3–40 karakter.',
  'signup.submit': 'Hesap oluştur',
  'signup.haveAccount': 'Zaten hesabınız var mı?',
  'signup.accepted.title': 'E-postanızı kontrol edin',
  'signup.accepted.body': 'Girdiğiniz adrese bir e-posta gönderdik. Devam etmek için e-postadaki bağlantıyı açın.',
  'password.hint': 'En az 12 karakter; yaygın parolalar ve e-postanızı içeren parolalar kabul edilmez.',

  'verify.title': 'E-posta doğrulama',
  'verify.working': 'E-posta adresiniz doğrulanıyor…',
  'verify.success': 'E-posta adresiniz doğrulandı. Artık giriş yapabilirsiniz.',
  'verify.goLogin': 'Giriş yap',
  'verify.expired': 'Doğrulama bağlantısının süresi dolmuş veya bağlantı geçersiz. Yeni bir bağlantı isteyebilirsiniz.',
  'verify.resend': 'Yeni bağlantı gönder',
  'verify.resent': 'Adres kayıtlıysa yeni bir doğrulama bağlantısı gönderildi.',
  'verify.noToken': 'Doğrulama bağlantısı eksik.',

  'login.title': 'Giriş yap',
  'login.lead': 'Çalışma alanınıza erişmek için oturum açın.',
  'login.submit': 'Giriş yap',
  'login.forgot': 'Parolamı unuttum',
  'login.create': 'Hesap oluştur',

  'mfa.title': 'İki adımlı doğrulama',
  'mfa.lead': 'Doğrulama uygulamanızdaki 6 haneli kodu girin.',
  'mfa.code': 'Doğrulama kodu',
  'mfa.recoveryCode': 'Kurtarma kodu',
  'mfa.useRecovery': 'Kurtarma kodu kullan',
  'mfa.useCode': 'Doğrulama kodu kullan',
  'mfa.submit': 'Doğrula',
  'mfa.missing': 'Giriş oturumu bulunamadı. Lütfen yeniden giriş yapın.',

  'tenant.title': 'Çalışma alanı seçin',
  'tenant.lead': 'Hangi çalışma alanıyla devam etmek istiyorsunuz?',
  'tenant.empty.title': 'Henüz bir çalışma alanınız yok',
  'tenant.empty.body': 'Bir çalışma alanına katılmak için yöneticinizden davet isteyin. Davet e-postadaki bağlantıyla kabul edilir.',

  'role.admin': 'Admin',
  'role.manager': 'Yönetici',
  'role.sales_rep': 'Satış Temsilcisi',
  'role.call_agent': 'Çağrı Temsilcisi',
  'role.analyst': 'Analist',

  'home.modules': 'Etkin modüller',
  'home.modules.empty': 'Etkin modül yok.',
  'home.links': 'Hızlı bağlantılar',
  'home.security': 'Güvenlik ve iki adımlı doğrulama',
  'home.invitations': 'Davetler',
  'home.moduleSettings': 'Modül yönetimi',
  'shell.switch': 'Çalışma alanı değiştir',
  'shell.logout': 'Çıkış',
  'shell.nav': 'Ana gezinme',
  'shell.tenant': 'Çalışma alanı',
  'shell.user': 'Kullanıcı',

  'security.title': 'Güvenlik',
  'security.mfa.heading': 'İki adımlı doğrulama',
  'security.mfa.off': 'İki adımlı doğrulama kapalı.',
  'security.mfa.on': 'İki adımlı doğrulama açık.',
  'security.mfa.enable': 'İki adımlı doğrulamayı aç',
  'security.mfa.setup.lead': 'Doğrulama uygulamanıza aşağıdaki anahtarı elle ekleyin, ardından uygulamanın ürettiği kodu girin.',
  'security.mfa.secret': 'Gizli anahtar',
  'security.mfa.uri': 'otpauth adresi',
  'security.mfa.confirm': 'Doğrula ve aç',
  'security.mfa.recovery.title': 'Kurtarma kodlarınız',
  'security.mfa.recovery.warning': 'Bu kodlar yalnızca bir kez gösterilir. Güvenli bir yere kaydedin; her kod bir kez kullanılabilir.',
  'security.mfa.disable.heading': 'İki adımlı doğrulamayı kapat',
  'security.mfa.disable.lead': 'Kapatmak için güncel doğrulama kodunuzu girin.',
  'security.mfa.disable': 'İki adımlı doğrulamayı kapat',
  'security.mfa.disabled': 'İki adımlı doğrulama kapatıldı.',
  'security.back': 'Ana sayfaya dön',

  'inv.title': 'Davetler',
  'inv.form.heading': 'Yeni davet',
  'inv.email': 'E-posta',
  'inv.role': 'Rol',
  'inv.send': 'Davet gönder',
  'inv.sent': 'Davet gönderildi.',
  'inv.list.heading': 'Gönderilen davetler',
  'inv.list.empty': 'Henüz davet yok.',
  'inv.col.email': 'E-posta',
  'inv.col.role': 'Rol',
  'inv.col.status': 'Durum',
  'inv.col.date': 'Tarih',
  'inv.col.actions': 'İşlemler',
  'inv.revoke': 'İptal et',
  'inv.status.pending': 'Bekliyor',
  'inv.status.accepted': 'Kabul edildi',
  'inv.status.revoked': 'İptal',
  'inv.status.expired': 'Süresi doldu',
  'inv.noAccess': 'Bu sayfayı görüntüleme yetkiniz yok.',


  'invite.title': 'Davet',
  'invite.lead': '{tenant} çalışma alanına davet edildiniz.',
  'invite.email': 'Davet edilen e-posta',
  'invite.role': 'Rol',
  'invite.displayName': 'Ad Soyad',
  'invite.accept': 'Daveti kabul et',
  'invite.createAccount': 'Hesap oluştur ve katıl',
  'invite.signInAs': 'Bu davet {email} adresine ait mevcut bir hesap içindir. Önce bu e-posta ile giriş yapın, ardından bu bağlantıyı yeniden açın.',
  'invite.signInLink': 'Giriş yap',
  'invite.noToken': 'Davet bağlantısı eksik.',

  'forgot.title': 'Parolamı unuttum',
  'forgot.lead': 'E-posta adresinizi girin; kayıtlıysa sıfırlama bağlantısı gönderilir.',
  'forgot.submit': 'Bağlantı gönder',
  'forgot.done': 'Adres kayıtlıysa parola sıfırlama bağlantısı gönderildi.',
  'forgot.back': 'Girişe dön',
  'reset.title': 'Yeni parola belirle',
  'reset.password': 'Yeni parola',
  'reset.confirm': 'Yeni parola (tekrar)',
  'reset.mismatch': 'Parolalar eşleşmiyor.',
  'reset.submit': 'Parolayı değiştir',
  'reset.noToken': 'Sıfırlama bağlantısı eksik.',

  'callback.title': 'Giriş tamamlanıyor',
  'callback.working': 'Oturumunuz hazırlanıyor…',
  'callback.failed': 'Tek oturum açma tamamlanamadı. Lütfen yeniden deneyin.',

  'module.core.name': 'Görev ve iş takibi',
  'module.crm.name': 'CRM ve müşteri 360',
  'module.sales_b2b.name': 'B2B satış',
  'module.sales_b2c.name': 'B2C satış',
  'module.sales_tracking.name': 'Satış takibi ve hedefler',
  'module.call_center.name': 'Çağrı merkezi ve santral',
  'module.dialer.name': 'Arama kampanyaları',
  'module.call_qa.name': 'Kalite değerlendirme',
  'module.data_service.name': 'Data servisi',
  'module.automation_sla.name': 'Otomasyon ve SLA',
  'module.reporting_advanced.name': 'Gelişmiş raporlama',
  'module.api_webhooks.name': "API ve webhook'lar",
  'module.ai_assistant.name': 'AI özet ve rapor asistanı',

  'error.INVALID_CREDENTIALS': 'E-posta veya parola hatalı.',
  'error.EMAIL_NOT_VERIFIED': 'E-posta adresiniz henüz doğrulanmadı. Gelen kutunuzdaki bağlantıyı açın.',
  'error.MFA_INVALID': 'Doğrulama kodu hatalı veya süresi dolmuş.',
  'error.RATE_LIMITED': 'Çok fazla deneme yaptınız. Lütfen biraz bekleyip yeniden deneyin.',
  'error.SLUG_TAKEN': 'Bu çalışma alanı adresi kullanımda. Başka bir adres deneyin.',
  'error.PASSWORD_POLICY': 'Parola kurallara uymuyor.',
  'error.TOKEN_INVALID': 'Bağlantı geçersiz veya süresi dolmuş.',
  'error.INVITATION_INVALID': 'Davet geçersiz, iptal edilmiş veya süresi dolmuş.',
  'error.INVITATION_EMAIL_MISMATCH': 'Bu davet farklı bir e-posta adresi için düzenlenmiş.',
  'error.MANAGER_LIMIT': 'Bu değişiklik yönetici yetkinizin sınırını aşıyor.',
  'error.MODULE_DEPENDENCY_UNMET': 'Bu modülün bağımlılıkları karşılanmıyor.',
  'error.MODULE_HAS_DEPENDENTS': 'Bu modüle bağlı başka modüller var.',
  'error.MODULE_ALWAYS_ON': 'Bu modül her zaman açık kalmalıdır.',
  'error.FORBIDDEN': 'Bu işlem için yetkiniz yok.',
  'error.UNAUTHENTICATED': 'Oturumunuz geçerli değil. Lütfen yeniden giriş yapın.',
  'error.TOKEN_EXPIRED': 'Oturumunuzun süresi doldu. Lütfen yeniden giriş yapın.',
  'error.REFRESH_INVALID': 'Oturumunuz geçerli değil. Lütfen yeniden giriş yapın.',
  'error.REFRESH_REUSED': 'Güvenlik nedeniyle oturumunuz kapatıldı. Lütfen yeniden giriş yapın.',
  'error.TENANT_REQUIRED': 'Önce bir çalışma alanı seçin.',
  'error.ACCOUNT_DISABLED': 'Hesabınız devre dışı bırakılmış.',
  'error.NOT_FOUND': 'Kayıt bulunamadı.',
  'error.CONFLICT': 'Bu kayıt zaten mevcut.',
  'error.MFA_ALREADY_ENABLED': 'İki adımlı doğrulama zaten açık.',
  'error.VALIDATION_FAILED': 'Girdiğiniz bilgileri kontrol edin.',
  'error.CSRF_INVALID': 'Güvenlik doğrulaması başarısız oldu. Sayfayı yenileyip yeniden deneyin.',
  'error.UPSTREAM_UNAVAILABLE': 'Hizmete şu anda ulaşılamıyor. Lütfen sonra yeniden deneyin.',
  'error.NETWORK': 'Sunucuya ulaşılamadı. Bağlantınızı kontrol edin.',
  'error.fallback': 'Beklenmeyen bir hata oluştu. Lütfen yeniden deneyin.',

  'reason.too_short': 'Parola en az 12 karakter olmalı.',
  'reason.too_common': 'Bu parola çok yaygın; daha benzersiz bir parola seçin.',
  'reason.contains_email': 'Parola e-posta adresinizi içermemeli.',
} as const;

const tr = { ...baseTr, ...appTr, ...viewsTr, ...settingsTr, ...configTr, ...platformTr, ...operatorTr, ...securityTr, ...catalogTr, ...approvalsTr, ...mentionsTr, ...notificationsTr, ...quotesTr, ...b2bTr, ...forecastTr, ...customersTr, ...ordersTr, ...campaignsTr, ...telephonyTr, ...callCenterTr, ...dataServiceTr, ...transferTr, ...reportsTr, ...managerTr, ...dialerQaTr, ...aiTr };

export type MessageKey = keyof typeof tr;

const baseEn: Record<keyof typeof baseTr, string> = {
  'brand.name': 'Flexa',
  'brand.tagline': 'Run your business on one platform',
  'common.loading': 'Loading…',
  'common.copy': 'Copy',
  'common.copied': 'Copied',
  'common.email': 'E-mail',
  'common.password': 'Password',
  'common.pending': 'Working…',
  'common.error': 'Error',

  'signup.title': 'Create account',
  'signup.lead': 'Set up your workspace in a few steps.',
  'signup.displayName': 'Full name',
  'signup.tenantName': 'Company name',
  'signup.tenantSlug': 'Workspace address',
  'signup.tenantSlugHint': 'Lowercase letters, digits and hyphens; 3–40 characters.',
  'signup.submit': 'Create account',
  'signup.haveAccount': 'Already have an account?',
  'signup.accepted.title': 'Check your e-mail',
  'signup.accepted.body': 'We sent a message to the address you entered. Open the link in it to continue.',
  'password.hint': 'At least 12 characters; common passwords and passwords containing your e-mail are rejected.',

  'verify.title': 'E-mail verification',
  'verify.working': 'Verifying your e-mail address…',
  'verify.success': 'Your e-mail address is verified. You can sign in now.',
  'verify.goLogin': 'Sign in',
  'verify.expired': 'The verification link has expired or is invalid. You can request a new one.',
  'verify.resend': 'Send a new link',
  'verify.resent': 'If the address is registered, a new verification link was sent.',
  'verify.noToken': 'The verification link is incomplete.',

  'login.title': 'Sign in',
  'login.lead': 'Sign in to reach your workspace.',
  'login.submit': 'Sign in',
  'login.forgot': 'Forgot my password',
  'login.create': 'Create account',

  'mfa.title': 'Two-step verification',
  'mfa.lead': 'Enter the 6-digit code from your authenticator app.',
  'mfa.code': 'Verification code',
  'mfa.recoveryCode': 'Recovery code',
  'mfa.useRecovery': 'Use a recovery code',
  'mfa.useCode': 'Use a verification code',
  'mfa.submit': 'Verify',
  'mfa.missing': 'No sign-in in progress. Please sign in again.',

  'tenant.title': 'Choose a workspace',
  'tenant.lead': 'Which workspace do you want to continue with?',
  'tenant.empty.title': 'You have no workspace yet',
  'tenant.empty.body': 'Ask your administrator for an invitation to join a workspace. Invitations are accepted through the link in the e-mail.',

  'role.admin': 'Admin',
  'role.manager': 'Manager',
  'role.sales_rep': 'Sales representative',
  'role.call_agent': 'Call agent',
  'role.analyst': 'Analyst',

  'home.modules': 'Enabled modules',
  'home.modules.empty': 'No enabled modules.',
  'home.links': 'Quick links',
  'home.security': 'Security and two-step verification',
  'home.invitations': 'Invitations',
  'home.moduleSettings': 'Module management',
  'shell.switch': 'Switch workspace',
  'shell.logout': 'Sign out',
  'shell.nav': 'Main navigation',
  'shell.tenant': 'Workspace',
  'shell.user': 'User',

  'security.title': 'Security',
  'security.mfa.heading': 'Two-step verification',
  'security.mfa.off': 'Two-step verification is off.',
  'security.mfa.on': 'Two-step verification is on.',
  'security.mfa.enable': 'Turn on two-step verification',
  'security.mfa.setup.lead': 'Add the key below to your authenticator app manually, then enter the code the app generates.',
  'security.mfa.secret': 'Secret key',
  'security.mfa.uri': 'otpauth URI',
  'security.mfa.confirm': 'Verify and turn on',
  'security.mfa.recovery.title': 'Your recovery codes',
  'security.mfa.recovery.warning': 'These codes are shown only once. Store them somewhere safe; each code works once.',
  'security.mfa.disable.heading': 'Turn off two-step verification',
  'security.mfa.disable.lead': 'Enter a current verification code to turn it off.',
  'security.mfa.disable': 'Turn off two-step verification',
  'security.mfa.disabled': 'Two-step verification was turned off.',
  'security.back': 'Back to home',

  'inv.title': 'Invitations',
  'inv.form.heading': 'New invitation',
  'inv.email': 'E-mail',
  'inv.role': 'Role',
  'inv.send': 'Send invitation',
  'inv.sent': 'Invitation sent.',
  'inv.list.heading': 'Sent invitations',
  'inv.list.empty': 'No invitations yet.',
  'inv.col.email': 'E-mail',
  'inv.col.role': 'Role',
  'inv.col.status': 'Status',
  'inv.col.date': 'Date',
  'inv.col.actions': 'Actions',
  'inv.revoke': 'Revoke',
  'inv.status.pending': 'Pending',
  'inv.status.accepted': 'Accepted',
  'inv.status.revoked': 'Revoked',
  'inv.status.expired': 'Expired',
  'inv.noAccess': 'You are not allowed to view this page.',


  'invite.title': 'Invitation',
  'invite.lead': 'You are invited to the {tenant} workspace.',
  'invite.email': 'Invited e-mail',
  'invite.role': 'Role',
  'invite.displayName': 'Full name',
  'invite.accept': 'Accept invitation',
  'invite.createAccount': 'Create account and join',
  'invite.signInAs': 'This invitation is for the existing account {email}. Sign in with that e-mail first, then open this link again.',
  'invite.signInLink': 'Sign in',
  'invite.noToken': 'The invitation link is incomplete.',

  'forgot.title': 'Forgot my password',
  'forgot.lead': 'Enter your e-mail address; if it is registered, a reset link is sent.',
  'forgot.submit': 'Send link',
  'forgot.done': 'If the address is registered, a password reset link was sent.',
  'forgot.back': 'Back to sign in',
  'reset.title': 'Set a new password',
  'reset.password': 'New password',
  'reset.confirm': 'New password (again)',
  'reset.mismatch': 'The passwords do not match.',
  'reset.submit': 'Change password',
  'reset.noToken': 'The reset link is incomplete.',

  'callback.title': 'Completing sign-in',
  'callback.working': 'Preparing your session…',
  'callback.failed': 'Single sign-on could not be completed. Please try again.',

  'module.core.name': 'Tasks and work tracking',
  'module.crm.name': 'CRM and customer 360',
  'module.sales_b2b.name': 'B2B sales',
  'module.sales_b2c.name': 'B2C sales',
  'module.sales_tracking.name': 'Sales tracking and targets',
  'module.call_center.name': 'Call center and telephony',
  'module.dialer.name': 'Dialer campaigns',
  'module.call_qa.name': 'Quality evaluation',
  'module.data_service.name': 'Data service',
  'module.automation_sla.name': 'Automation and SLA',
  'module.reporting_advanced.name': 'Advanced reporting',
  'module.api_webhooks.name': 'API and webhooks',
  'module.ai_assistant.name': 'AI summary and report assistant',

  'error.INVALID_CREDENTIALS': 'E-mail or password is incorrect.',
  'error.EMAIL_NOT_VERIFIED': 'Your e-mail address is not verified yet. Open the link in your inbox.',
  'error.MFA_INVALID': 'The verification code is wrong or expired.',
  'error.RATE_LIMITED': 'Too many attempts. Please wait a moment and try again.',
  'error.SLUG_TAKEN': 'This workspace address is taken. Try another one.',
  'error.PASSWORD_POLICY': 'The password does not meet the rules.',
  'error.TOKEN_INVALID': 'The link is invalid or has expired.',
  'error.INVITATION_INVALID': 'The invitation is invalid, revoked or expired.',
  'error.INVITATION_EMAIL_MISMATCH': 'This invitation was issued for a different e-mail address.',
  'error.MANAGER_LIMIT': 'This change goes beyond what your manager rights allow.',
  'error.MODULE_DEPENDENCY_UNMET': 'The dependencies of this module are not met.',
  'error.MODULE_HAS_DEPENDENTS': 'Other modules depend on this module.',
  'error.MODULE_ALWAYS_ON': 'This module must stay on.',
  'error.FORBIDDEN': 'You are not allowed to do this.',
  'error.UNAUTHENTICATED': 'Your session is not valid. Please sign in again.',
  'error.TOKEN_EXPIRED': 'Your session expired. Please sign in again.',
  'error.REFRESH_INVALID': 'Your session is not valid. Please sign in again.',
  'error.REFRESH_REUSED': 'Your session was closed for security reasons. Please sign in again.',
  'error.TENANT_REQUIRED': 'Select a workspace first.',
  'error.ACCOUNT_DISABLED': 'Your account is disabled.',
  'error.NOT_FOUND': 'Record not found.',
  'error.CONFLICT': 'This record already exists.',
  'error.MFA_ALREADY_ENABLED': 'Two-step verification is already on.',
  'error.VALIDATION_FAILED': 'Check the information you entered.',
  'error.CSRF_INVALID': 'Security check failed. Reload the page and try again.',
  'error.UPSTREAM_UNAVAILABLE': 'The service is unavailable right now. Please try again later.',
  'error.NETWORK': 'Could not reach the server. Check your connection.',
  'error.fallback': 'An unexpected error occurred. Please try again.',

  'reason.too_short': 'The password must be at least 12 characters.',
  'reason.too_common': 'This password is too common; choose a more unique one.',
  'reason.contains_email': 'The password must not contain your e-mail address.',
};

const en: Record<MessageKey, string> = { ...baseEn, ...appEn, ...viewsEn, ...settingsEn, ...configEn, ...platformEn, ...operatorEn, ...securityEn, ...catalogEn, ...approvalsEn, ...mentionsEn, ...notificationsEn, ...quotesEn, ...b2bEn, ...forecastEn, ...customersEn, ...ordersEn, ...campaignsEn, ...telephonyEn, ...callCenterEn, ...dataServiceEn, ...transferEn, ...reportsEn, ...managerEn, ...dialerQaEn, ...aiEn };

export type Locale = 'tr' | 'en';

const catalogs: Record<Locale, Record<MessageKey, string>> = { tr, en };
/** Last language the configuration chose, so a returning English user does not see Turkish first. */
export const LOCALE_STORAGE_KEY = 'fx.locale';

// Pages rendered on the server (sign-in, sign-up) are always Turkish; the signed-in app renders only on the
// client, so it may start in the cached language without a hydration mismatch.
let current: Locale = 'tr';

/** Applies the cached language before the signed-in app first renders. */
export function restoreStoredLocale(): void {
  try {
    if (window.localStorage.getItem(LOCALE_STORAGE_KEY) === 'en') current = 'en';
  } catch {
    // Storage blocked: stay with the default until the configuration arrives.
  }
}

export function setLocale(locale: Locale): void {
  current = locale;
}

export function getLocale(): Locale {
  return current;
}

/** A message in the current language; ICU syntax (`{n, plural, one {…} other {…}}`, `select`), see `icu.ts`. */
export function t(key: MessageKey, vars?: MessageVars): string {
  return formatMessage(catalogs[current][key], vars, current === 'tr' ? 'tr-TR' : 'en-GB');
}

/** Both catalogues (the catalogue test checks syntax and argument parity). */
export const messageCatalogs: Readonly<Record<Locale, Readonly<Record<MessageKey, string>>>> = catalogs;

/** Looks up a key that is only known at runtime (API codes, role keys, module name keys). */
export function tOptional(key: string): string | undefined {
  return Object.hasOwn(tr, key) ? t(key as MessageKey) : undefined;
}

export function roleLabel(roleKey: string): string {
  return tOptional(`role.${roleKey}`) ?? roleKey;
}

/** Accepts either a module id (`crm`) or a display name key (`module.crm.name`). */
export function moduleLabel(moduleKeyOrId: string): string {
  const key = moduleKeyOrId.startsWith('module.') ? moduleKeyOrId : `module.${moduleKeyOrId}.name`;
  return tOptional(key) ?? moduleKeyOrId;
}
