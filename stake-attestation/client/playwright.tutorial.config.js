import { defineConfig, devices } from '@playwright/test';

import base from './playwright.config.js';

// LOCAL, NEVER COMMITTED: the tutorial video's captures. The same stack and specs as playwright.config.js, with the
// page drawn at CSS width 1280 and deviceScaleFactor 2 (2560 px wide PNGs). SA_TUTORIAL_FLOW=1 runs the maker's-flow
// capture spec in ./tutorial instead of the specs in ./e2e.
const flow = process.env.SA_TUTORIAL_FLOW === '1';
export default defineConfig({
  ...base,
  testDir: flow ? './tutorial' : './e2e',
  outputDir: './test-results/tutorial-run',
  retries: 0,
  reporter: 'list',
  use: { ...base.use, trace: 'off', screenshot: 'off' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 720 }, deviceScaleFactor: 2 } }],
});
