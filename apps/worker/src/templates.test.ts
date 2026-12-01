import { describe, expect, it } from 'vitest';
import { MailJob } from '@flexa/contracts';
import { render } from './templates';

/** A filled job of every template (P11a, NFR-09: every e-mail exists in both languages). */
const SAMPLES: Record<MailJob['template'], Record<string, unknown>> = {
  verify_email: { displayName: 'Ayşe', url: 'https://x.test/v' },
  reset_password: { displayName: 'Ayşe', url: 'https://x.test/r' },
  signup_exists: { loginUrl: 'https://x.test/l', resetUrl: 'https://x.test/r' },
  invitation: { tenantName: 'Örnek A.Ş.', inviterName: 'Deniz', url: 'https://x.test/i' },
  notification_digest: { tenantName: 'Örnek A.Ş.', items: [{ title: 'Görev atandı', message: null, url: 'https://x.test/n' }], more: 2, url: 'https://x.test/n' },
  automation_notice: { tenantName: 'Örnek A.Ş.', subject: 'Konu', body: 'Gövde', url: 'https://x.test/a' },
  customer_message: { tenantName: 'Örnek A.Ş.', subject: 'Kampanya', body: 'Merhaba' },
  quota_warning: { tenantName: 'Örnek A.Ş.', dimension: 'users', level: 'soft', used: '9', limit: '10', url: 'https://x.test/q' },
  support_request: { tenantName: 'Örnek A.Ş.', operatorName: 'Destek', reason: 'Hata', minutes: 60, url: 'https://x.test/s' },
  ai_summary: {
    tenantName: 'Örnek A.Ş.', day: '01.12.2026', metrics: [{ label: 'Açık görevler', value: '3' }],
    sections: [{ title: 'Öncelikler', lines: ['Teklifi gönderin'] }], fallback: false, url: 'https://x.test/ai',
  },
  ai_report: { tenantName: 'Örnek A.Ş.', reportName: 'Haftalık Can', period: '23.11.2026 – 29.11.2026', skipped: null, url: 'https://x.test/ai' },
  quote: { tenantName: 'Örnek A.Ş.', number: 'TK-1', message: 'Ekte', total: '1.000 TL', validUntil: '31.12.2026' },
  scheduled_report: {
    tenantName: 'Örnek A.Ş.', reportName: 'Haftalık ekip', period: '23.11.2026 – 29.11.2026',
    sections: [{ title: 'Kazanma oranı', lines: ['Mert Kaya: %42'], more: 3 }], noAttachment: 'not_allowed', url: 'https://x.test/r',
  },
};

describe('mail templates', () => {
  it('every template renders in Turkish and English, distinct, with nothing left unfilled', () => {
    const templates = MailJob.options.map((o) => o.shape.template.value);
    expect(templates.sort()).toEqual(Object.keys(SAMPLES).sort());
    for (const template of templates) {
      const rendered = (['tr-TR', 'en-US'] as const).map((locale) => render(MailJob.parse({
        template, to: 'a@b.c', locale, vars: SAMPLES[template],
        ...(template === 'quote' ? { attachment: { fileName: 'TK-1.pdf', mime: 'application/pdf', base64: 'JVBERg==' } } : {}),
      })));
      const [tr, en] = rendered;
      // The subject of an automation notice or a customer message is the sender's own text; the rest is translated.
      if (template === 'automation_notice' || template === 'customer_message') expect(tr?.text, template).not.toBe(en?.text);
      else expect(tr?.subject, template).not.toBe(en?.subject);
      for (const m of rendered) {
        for (const part of [m.subject, m.text, m.html]) {
          expect(part.length, template).toBeGreaterThan(3);
          expect(part, template).not.toMatch(/undefined|\[object Object\]|\$\{/);
        }
      }
    }
  });

  it('renders Turkish and English with the action link in text and HTML', () => {
    const url = 'https://app.flexa.test/verify-email?token=abc';
    const tr = render({ template: 'verify_email', to: 'a@b.c', locale: 'tr-TR', vars: { displayName: 'Ayşe', url } });
    expect(tr.subject).toBe('E-posta adresinizi doğrulayın');
    expect(tr.text).toContain(url);
    expect(tr.html).toContain(url);
    const en = render({ template: 'verify_email', to: 'a@b.c', locale: 'en-US', vars: { displayName: 'Ayse', url } });
    expect(en.subject).toBe('Verify your e-mail address');
  });

  it('escapes user-controlled values in HTML', () => {
    const m = render({ template: 'invitation', to: 'a@b.c', locale: 'tr-TR', vars: { tenantName: '<script>x</script>', inviterName: 'A&B', url: 'https://x.test/?a=1&b="2"' } });
    expect(m.html).not.toContain('<script>x</script>');
    expect(m.html).toContain('&lt;script&gt;');
    expect(m.html).toContain('A&amp;B');
    expect(m.html).toContain('&quot;2&quot;');
  });

  it('covers every template in both locales', () => {
    const vars = { displayName: 'x', url: 'https://x.test', loginUrl: 'https://x.test/l', resetUrl: 'https://x.test/r', tenantName: 't', inviterName: 'i' };
    for (const template of ['verify_email', 'reset_password', 'signup_exists', 'invitation'] as const) {
      for (const locale of ['tr-TR', 'en-US'] as const) {
        const m = render({ template, to: 'a@b.c', locale, vars });
        expect(m.subject.length, `${template} ${locale}`).toBeGreaterThan(5);
      }
    }
  });
});
