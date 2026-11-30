import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.e2e.ts',
  timeout: 60_000,
  workers: 1,
  use: { headless: true },
  projects: [
    // Starts a real relay and serves dist/ (npm run build first).
    { name: 'relay', testIgnore: '**/design.e2e.ts' },
    // Builds its own design-mode bundle and needs no relay.
    { name: 'design', testMatch: '**/design.e2e.ts' },
  ],
});
