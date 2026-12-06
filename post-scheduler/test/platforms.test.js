import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-plat-'));
process.env.BASE_URL = 'https://scheduler.example.com';
Object.assign(process.env, {
  GOOGLE_CLIENT_ID: 'g', GOOGLE_CLIENT_SECRET: 'gs', TIKTOK_CLIENT_KEY: 't', TIKTOK_CLIENT_SECRET: 'ts',
  META_APP_ID: 'm', META_APP_SECRET: 'ms', META_GRAPH_VERSION: 'v23.0',
});
const { timing } = await import('../src/config.js');
const { load, data, setAccount } = await import('../src/store.js');
const { publishYouTube } = await import('../src/platforms/youtube.js');
const { publishTikTok, chunkPlan } = await import('../src/platforms/tiktok.js');
const { publishFacebook, publishInstagram } = await import('../src/platforms/meta.js');
const { tick } = await import('../src/scheduler.js');

timing.sleep = async () => {};
load();
const MB = 1024 * 1024;
fs.writeFileSync(path.join(process.env.DATA_DIR, 'uploads', 'v.mp4'), Buffer.alloc(1000, 1));
fs.writeFileSync(path.join(process.env.DATA_DIR, 'uploads', 'p.jpg'), Buffer.alloc(10, 2));
const video = { file: 'v.mp4', mimeType: 'video/mp4', size: 1000, kind: 'video' };
const photo = { file: 'p.jpg', mimeType: 'image/jpeg', size: 10, kind: 'image' };

/** Replace fetch with a script of [matcher, response] pairs; record every call. */
let calls;
function mockFetch(routes) {
  calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url: String(url), ...opts });
    const route = routes.find(([m]) => (typeof m === 'string' ? String(url).includes(m) : m.test(String(url))));
    if (!route) throw new Error(`unexpected fetch ${url}`);
    const r = typeof route[1] === 'function' ? route[1](url, opts) : route[1];
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200, headers: r.headers });
  };
}
beforeEach(() => { data().posts = []; });

test('TikTok chunking follows its 5–64 MB rules', () => {
  assert.deepEqual(chunkPlan(3 * MB), { chunkSize: 3 * MB, count: 1 });
  assert.deepEqual(chunkPlan(64 * MB), { chunkSize: 64 * MB, count: 1 });
  const big = chunkPlan(125 * MB);
  assert.equal(big.count, 12);
  assert.ok(125 * MB - big.chunkSize * (big.count - 1) <= 128 * MB);
});

test('YouTube: refreshes an expired token, then uploads resumably', async () => {
  const account = { accessToken: 'old', refreshToken: 'r', expiresAt: 0 };
  let saved = null;
  mockFetch([
    ['oauth2.googleapis.com/token', { body: { access_token: 'new', expires_in: 3600 } }],
    ['uploadType=resumable', { headers: { location: 'https://upload.example/session1' } }],
    ['upload.example/session1', { body: { id: 'abc123' } }],
  ]);
  const out = await publishYouTube({ caption: 'desc', title: 'Title', media: video, options: { youtubePrivacy: 'unlisted' } }, account, (a) => { saved = a; });
  assert.equal(out.url, 'https://www.youtube.com/watch?v=abc123');
  assert.equal(saved.accessToken, 'new');
  const meta = JSON.parse(calls[1].body);
  assert.equal(meta.snippet.title, 'Title');
  assert.equal(meta.status.privacyStatus, 'unlisted');
  assert.equal(calls[1].headers.Authorization, 'Bearer new');
  assert.equal(calls[2].method, 'PUT');
});

test('TikTok: falls back to private when the app may not post publicly', async () => {
  const account = { accessToken: 'tok', expiresAt: Date.now() + 3600e3 };
  let statusCalls = 0;
  mockFetch([
    ['creator_info', { body: { data: { privacy_level_options: ['SELF_ONLY'] }, error: { code: 'ok' } } }],
    ['video/init', { body: { data: { publish_id: 'p1', upload_url: 'https://up.tiktok.example/u' }, error: { code: 'ok' } } }],
    ['up.tiktok.example', { status: 201 }],
    ['status/fetch', () => ({ body: { data: ++statusCalls < 2 ? { status: 'PROCESSING_UPLOAD' } : { status: 'PUBLISH_COMPLETE', publicaly_available_post_id: [777] }, error: { code: 'ok' } } })],
  ]);
  const out = await publishTikTok({ caption: 'hey', media: video, options: {} }, account, () => {});
  const init = JSON.parse(calls[1].body);
  assert.equal(init.post_info.privacy_level, 'SELF_ONLY');
  assert.deepEqual(init.source_info, { source: 'FILE_UPLOAD', video_size: 1000, chunk_size: 1000, total_chunk_count: 1 });
  assert.equal(calls[2].headers['Content-Range'], 'bytes 0-999/1000');
  assert.equal(out.url, 'https://www.tiktok.com/video/777');
  assert.match(out.note, /private/);
});

const metaAccount = { pageId: 'pg', pages: [{ id: 'pg', name: 'Page', accessToken: 'pagetok', instagram: { id: 'ig1', username: 'me' } }] };

test('Facebook: text post with link, and video upload', async () => {
  mockFetch([['/pg/feed', { body: { id: 'pg_1' } }], ['graph-video.facebook.com', { body: { id: 'v9' } }]]);
  const text = await publishFacebook({ caption: 'hello', link: 'https://x.com' }, metaAccount);
  assert.equal(text.url, 'https://www.facebook.com/pg_1');
  const form = new URLSearchParams(calls[0].body);
  assert.equal(form.get('message'), 'hello');
  assert.equal(form.get('access_token'), 'pagetok');
  const vid = await publishFacebook({ caption: 'clip', media: video }, metaAccount);
  assert.equal(vid.url, 'https://www.facebook.com/pg/videos/v9');
  assert.ok(calls[1].body instanceof FormData);
});

test('Instagram: Reel via resumable upload, then publish', async () => {
  let polls = 0;
  mockFetch([
    [/\/ig1\/media$/, { body: { id: 'c1', uri: 'https://rupload.facebook.com/ig-api-upload/v23.0/c1' } }],
    ['rupload.facebook.com', { body: { success: true } }],
    ['/c1?fields=status_code', () => ({ body: { status_code: ++polls < 3 ? 'IN_PROGRESS' : 'FINISHED' } })],
    ['/ig1/media_publish', { body: { id: 'm1' } }],
    ['/m1?fields=permalink', { body: { permalink: 'https://instagram.com/reel/m1' } }],
  ]);
  const out = await publishInstagram({ caption: 'reel', media: video }, metaAccount);
  assert.equal(out.url, 'https://instagram.com/reel/m1');
  assert.equal(new URLSearchParams(calls[0].body).get('media_type'), 'REELS');
  assert.equal(calls[1].headers.Authorization, 'OAuth pagetok');
  assert.equal(calls[1].headers.file_size, '1000');
});

test('Instagram: photo is fetched by Instagram from the public media URL', async () => {
  mockFetch([
    [/\/ig1\/media$/, { body: { id: 'c2' } }],
    ['/c2?fields', { body: { status_code: 'FINISHED' } }],
    ['media_publish', { body: { id: 'm2' } }],
    ['/m2?fields', { body: { permalink: 'p' } }],
  ]);
  await publishInstagram({ caption: 'pic', media: photo }, metaAccount);
  assert.equal(new URLSearchParams(calls[0].body).get('image_url'), 'https://scheduler.example.com/media/p.jpg');
});

test('scheduler retries temporary errors and gives up on permanent ones', async () => {
  await setAccount('meta', metaAccount);
  data().posts.push({ id: 'a', caption: 'x', scheduledAt: new Date(0).toISOString(), targets: { facebook: { status: 'pending', attempts: 0 } } });
  mockFetch([['/pg/feed', { status: 503, body: { error: { message: 'Service unavailable' } } }]]);
  await tick();
  const t = data().posts[0].targets.facebook;
  assert.equal(t.status, 'retrying');
  assert.equal(t.error, 'Service unavailable');
  assert.ok(Date.parse(t.nextAttemptAt) > Date.now());

  mockFetch([['/pg/feed', { status: 400, body: { error: { message: 'Invalid token' } } }]]);
  await tick(Date.parse(t.nextAttemptAt) + 1);
  assert.equal(t.status, 'failed');
  assert.equal(t.attempts, 2);
});
