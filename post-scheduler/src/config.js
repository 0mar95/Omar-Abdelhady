import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const port = Number(process.env.PORT || 3000);
const flag = (v) => ['1', 'true', 'yes'].includes(String(v || '').toLowerCase());

export const config = {
  port,
  baseUrl: (process.env.BASE_URL || `http://localhost:${port}`).replace(/\/+$/, ''),
  dataDir: process.env.DATA_DIR || path.join(root, 'data'),
  get uploadsDir() { return path.join(this.dataDir, 'uploads'); },
  dryRun: flag(process.env.DRY_RUN),
  password: process.env.APP_PASSWORD || '',
  tickSeconds: Number(process.env.TICK_SECONDS || 20),
  maxAttempts: 3,
  google: {
    clientId: process.env.GOOGLE_CLIENT_ID || '',
    clientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
  },
  tiktok: {
    clientKey: process.env.TIKTOK_CLIENT_KEY || '',
    clientSecret: process.env.TIKTOK_CLIENT_SECRET || '',
  },
  meta: {
    appId: process.env.META_APP_ID || '',
    appSecret: process.env.META_APP_SECRET || '',
    graphVersion: process.env.META_GRAPH_VERSION || 'v23.0',
  },
};

export const redirectUri = (provider) => `${config.baseUrl}/oauth/${provider}/callback`;

// Overridable so tests don't actually wait.
export const timing = { sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
