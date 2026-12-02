# OWASP Top 10 (2021) kontrol listesi

| # | Risk | Kontrol | Kanıt |
|---|---|---|---|
| A01 | Erişim denetiminin kırılması | Tek yetki noktası: `packages/authz` (`can()`, `predicate()`). Yetki için zorunlu RLS ve `withTenant`; tenant bağlamı yalnızca doğrulanmış kimlikten gelir. Görünmeyen kayıt 404, yetkisiz eylem 403. | `pentest-tenant`, `pentest-authz`, `authz`, `leaks` testleri; DB RLS testleri |
| A02 | Kriptografik hatalar | AES-256-GCM, AAD ile sahibe bağlı. Kiracı DEK'i, KEK ile sarılı. Parola Argon2id. TOTP sırrı şifreli. KEK döndürme. Üretimde HSTS. | `security.test.ts`, `key-rotation.int.test.ts`, `key-rotation.md` |
| A03 | Enjeksiyon | Parametreli SQL (drizzle `sql` şablonu); RQL derleyicisi yalnızca kayıtlı alanlar ve parametrelerle. Model SQL yazmaz (AI). Zengin metin arındırılır. | `query-lang` testleri, `ai-query`, `pentest-authz` |
| A04 | Güvensiz tasarım | ADR'ler. Yetki matrisi makine okunur ve CI'da denetlenir. Modül kapıları. Fallback ve kill switch'ler. | `docs/adr/`, `check-permission-matrix.mjs` |
| A05 | Güvenlik yapılandırma hatası | Helmet: CSP `default-src 'none'`, `frame-ancestors 'none'`. CORS izinli kökenler. Üretim ortam şeması doğrulanır; Compose sırları `.env` ile verilir. | `pentest-authz` (başlıklar), `config` testleri |
| A06 | Savunmasız bileşenler | `pnpm audit --prod` CI kapısı (yüksek ve kritik); istisnalar gerekçeli ve tarihli. | `scripts/audit-gate.mjs`, `docs/security/audit-exceptions.json` |
| A07 | Kimlik doğrulama hataları | Parola politikası; kaba kuvvete karşı hız sınırı; TOTP ve tekrar koruması; tek kullanımlık kurtarma kodları; oturum iptali; yenileme token rotasyonu; SSO (OIDC, SAML). | `auth`, `security-policy`, `oidc`, `saml` testleri |
| A08 | Yazılım ve veri bütünlüğü | Kilit dosyası (`--frozen-lockfile`). İmzalı webhook'lar. Göç checksum'ları. Yapılandırma paketi içe aktarmada doğrulama. | `integrations`, `transfer` testleri, `migrate.ts` |
| A09 | Günlük ve izleme hataları | Değiştirilemez audit log; operatör eylem kaydı; AI istek üst verisi; teslim ölçümleri ve alarm satırları. Gözlemlenebilirlik P13c'de. | `audit` testleri, `delivery.service.ts` |
| A10 | SSRF | Giden istekler `egress` ile: https, genel adres, yönlendirme yok (webhook, push, telefoni sağlayıcı, AI dış model). | `integrations.int.test.ts`, `egress` testleri |

**Ek:** sır taraması (`scripts/check-secrets.mjs`), CSRF (yenileme çerezi ve `X-CSRF-Token`), tenant başına hız ve kota.
