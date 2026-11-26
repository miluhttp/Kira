import { defineConfig } from '@playwright/test';

const port = 3101;
const origin = 'http://127.0.0.1:' + port;
const channel = process.env.PW_CHANNEL;
export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 45_000,
  expect: { timeout: 12_000 },
  workers: 1,
  use: {
    baseURL: origin, browserName: 'chromium', channel,
    launchOptions: { ignoreDefaultArgs: ['--mute-audio'], args: ['--auto-select-tab-capture-source-by-title=Watch Together Test Source'] },
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'node dist/server/backend/index.js',
    url: origin + '/healthz',
    env: { PORT: String(port), STUN_URLS: '', PUBLIC_ORIGIN: '', RENDER_EXTERNAL_URL: '' },
    reuseExistingServer: false,
  },
});
