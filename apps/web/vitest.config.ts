import { defineConfig } from 'vitest/config';

// Unit tests of the web app's libraries (message catalogue, ICU formatting, date formatting); the screens are covered
// by Playwright (e2e/).
export default defineConfig({ test: { include: ['lib/**/*.test.ts'], environment: 'node' } });
