import { config } from './config.js';
import { load } from './store.js';
import { createApp } from './app.js';
import * as scheduler from './scheduler.js';

load();
createApp().listen(config.port, () => {
  console.log(`Post Scheduler running at ${config.baseUrl}${config.dryRun ? ' (DRY RUN: nothing is really posted)' : ''}`);
  scheduler.start();
});
