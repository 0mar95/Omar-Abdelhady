import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-app-'));
process.env.DRY_RUN = '1';
const { load, data } = await import('../src/store.js');
const { createApp } = await import('../src/app.js');
const sharp = (await import('sharp')).default;
const scheduler = await import('../src/scheduler.js');

let server, base;
before(async () => {
  load();
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const video = () => new Blob([Buffer.alloc(2048)], { type: 'video/mp4' });
async function createPost(fields, file, thumb) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, typeof v === 'string' ? v : JSON.stringify(v));
  if (file) fd.append('media', file, file.type === 'video/mp4' ? 'clip.mp4' : 'pic.jpg');
  if (thumb) fd.append('thumbnail', thumb, 'thumb.jpg');
  const res = await fetch(`${base}/api/posts`, { method: 'POST', body: fd });
  return { status: res.status, body: await res.json() };
}

test('connecting in demo mode creates accounts without tokens leaking', async () => {
  for (const p of ['youtube', 'tiktok', 'meta']) {
    const res = await fetch(`${base}/oauth/${p}/start`, { redirect: 'manual' });
    assert.equal(res.headers.get('location'), `/?connected=${p}`);
  }
  const status = await (await fetch(`${base}/api/status`)).json();
  assert.ok(status.platforms.every((p) => p.ready));
  assert.equal(status.providers.find((p) => p.id === 'meta').account.pages[0].instagram, 'demo');
});

test('rejects posts a platform cannot take', async () => {
  const when = new Date(Date.now() + 3600e3).toISOString();
  let r = await createPost({ platforms: [], caption: 'hi', scheduledAt: when });
  assert.equal(r.status, 400);
  r = await createPost({ platforms: ['youtube'], caption: 'hi', title: 'T', scheduledAt: when });
  assert.match(r.body.error, /YouTube needs a video/);
  r = await createPost({ platforms: ['youtube'], caption: 'hi', scheduledAt: when }, video());
  assert.match(r.body.error, /YouTube needs a title/);
  r = await createPost({ platforms: ['instagram'], caption: 'hi', scheduledAt: when });
  assert.match(r.body.error, /Instagram needs a photo or video/);
  r = await createPost({ platforms: ['tiktok'], caption: 'x'.repeat(2201), scheduledAt: when, options: { tiktokPrivacy: 'SELF_ONLY' } }, video());
  assert.match(r.body.error, /too long for TikTok/);
  const bad = new Blob(['x'], { type: 'application/pdf' });
  const fd = new FormData();
  fd.append('platforms', '["facebook"]'); fd.append('scheduledAt', when); fd.append('media', bad, 'a.pdf');
  const res = await fetch(`${base}/api/posts`, { method: 'POST', body: fd });
  assert.equal(res.status, 400);
  assert.equal(fs.readdirSync(path.join(process.env.DATA_DIR, 'uploads')).length, 0, 'rejected uploads are cleaned up');
});

test('a scheduled post waits for its time, then publishes everywhere', async () => {
  const when = new Date(Date.now() + 3600e3);
  const { status, body: post } = await createPost({
    platforms: ['youtube', 'tiktok', 'instagram', 'facebook'], caption: 'Hello all', title: 'My video', scheduledAt: when.toISOString(),
    options: { tiktokPrivacy: 'PUBLIC_TO_EVERYONE' },
  }, video());
  assert.equal(status, 201);
  assert.deepEqual(Object.keys(post.targets).sort(), ['facebook', 'instagram', 'tiktok', 'youtube']);

  await scheduler.tick(Date.now());
  assert.ok(Object.values(data().posts.find((p) => p.id === post.id).targets).every((t) => t.status === 'pending'));

  await scheduler.tick(when.getTime() + 1000);
  const after = data().posts.find((p) => p.id === post.id);
  assert.ok(Object.values(after.targets).every((t) => t.status === 'published'));

  const media = await fetch(`${base}/media/${after.media.file}`);
  assert.equal(media.status, 200);
});

test('pending posts can be edited and cancelled; cancelling removes the file', async () => {
  const { body: post } = await createPost({ platforms: ['facebook'], caption: 'draft', scheduledAt: new Date(Date.now() + 864e5).toISOString() }, video());
  let res = await fetch(`${base}/api/posts/${post.id}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ caption: 'final' }),
  });
  assert.equal((await res.json()).caption, 'final');
  const file = path.join(process.env.DATA_DIR, 'uploads', post.media.file);
  assert.ok(fs.existsSync(file));
  res = await fetch(`${base}/api/posts/${post.id}`, { method: 'DELETE' });
  assert.equal(res.status, 200);
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(!fs.existsSync(file));
});

test('a post interrupted mid-publish is marked failed, not reposted', () => {
  data().posts.push({ id: 'x', scheduledAt: new Date().toISOString(), caption: '', targets: { facebook: { status: 'publishing', attempts: 1 } } });
  scheduler.recoverInterrupted();
  assert.equal(data().posts.find((p) => p.id === 'x').targets.facebook.status, 'failed');
});

const uploads = () => path.join(process.env.DATA_DIR, 'uploads');
const when = () => new Date(Date.now() + 864e5).toISOString();

test('TikTok posts need a visibility choice, and paid partnerships cannot be private', async () => {
  let r = await createPost({ platforms: ['tiktok'], caption: 'hi', scheduledAt: when() }, video());
  assert.match(r.body.error, /Choose who can see the TikTok post/);
  r = await createPost({ platforms: ['tiktok'], caption: 'hi', scheduledAt: when(), options: { tiktokPrivacy: 'SELF_ONLY', tiktokBrandedContent: true } }, video());
  assert.match(r.body.error, /paid partnership/);
  r = await createPost({ platforms: ['tiktok'], caption: 'hi', scheduledAt: when(), options: { tiktokDraft: true } }, video());
  assert.equal(r.status, 201, 'drafts are finished in the TikTok app, so no visibility is needed');
});

test('the TikTok creator settings are available to the page', async () => {
  const c = await (await fetch(`${base}/api/tiktok/creator`)).json();
  assert.ok(c.privacyOptions.length && c.nickname);
});

test('a photo for Instagram gets a fitted JPEG copy; deleting the post removes both', async () => {
  const png = await sharp({ create: { width: 400, height: 1200, channels: 4, background: '#08f8' } }).png().toBuffer();
  const { status, body: post } = await createPost(
    { platforms: ['instagram', 'facebook'], caption: 'tall', scheduledAt: when() },
    new Blob([png], { type: 'image/png' }),
  );
  assert.equal(status, 201);
  const fitted = path.join(uploads(), post.media.instagramFile);
  const meta = await sharp(fitted).metadata();
  assert.equal(meta.format, 'jpeg');
  assert.ok(Math.abs(meta.width / meta.height - 0.8) < 0.01);
  await fetch(`${base}/api/posts/${post.id}`, { method: 'DELETE' });
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(!fs.existsSync(fitted));
  assert.ok(!fs.existsSync(path.join(uploads(), post.media.file)));
});

test('YouTube thumbnails are stored with the post and checked', async () => {
  const jpg = await sharp({ create: { width: 1280, height: 720, channels: 3, background: '#000' } }).jpeg().toBuffer();
  const thumb = new Blob([jpg], { type: 'image/jpeg' });
  let r = await createPost({ platforms: ['facebook'], caption: 'x', scheduledAt: when() }, video(), thumb);
  assert.match(r.body.error, /only used for YouTube/);
  r = await createPost({ platforms: ['youtube'], title: 'T', caption: 'x', scheduledAt: when(), options: { youtubeTags: 'a, b' } }, video(), thumb);
  assert.equal(r.status, 201);
  assert.equal(r.body.thumbnail.mimeType, 'image/jpeg');
  assert.ok(fs.existsSync(path.join(uploads(), r.body.thumbnail.file)));
});
