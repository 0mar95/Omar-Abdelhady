import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import multer from 'multer';
import { config } from './config.js';
import { data, save, getAccount, setAccount } from './store.js';
import { providers, platforms, problemFor } from './platforms/index.js';
import { tick } from './scheduler.js';

const MEDIA_TYPES = {
  'image/jpeg': 'image', 'image/png': 'image',
  'video/mp4': 'video', 'video/quicktime': 'video', 'video/webm': 'video',
};
const EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/webm': '.webm' };

const demoAccounts = {
  youtube: () => ({ name: 'Demo channel' }),
  tiktok: () => ({ name: 'Demo TikTok' }),
  meta: () => ({ name: 'Demo user', pageId: 'demo', pages: [{ id: 'demo', name: 'Demo Page', instagram: { id: 'demo-ig', username: 'demo' } }] }),
};

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function passwordGate(req, res, next) {
  if (!config.password || req.path.startsWith('/media/')) return next();
  const [scheme, encoded] = (req.headers.authorization || '').split(' ');
  const given = scheme === 'Basic' ? Buffer.from(encoded || '', 'base64').toString().split(':').slice(1).join(':') : '';
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(config.password).digest();
  if (crypto.timingSafeEqual(a, b)) return next();
  res.set('WWW-Authenticate', 'Basic realm="Post Scheduler"').status(401).send('Password required');
}

/** What the browser may see about a connection: never the tokens. */
function publicAccount(id) {
  const a = getAccount(id);
  if (!a) return null;
  const out = { name: a.name };
  if (id === 'meta') {
    out.pageId = a.pageId;
    out.pages = (a.pages || []).map((p) => ({ id: p.id, name: p.name, instagram: p.instagram?.username || null }));
  }
  return out;
}

function platformReady(id) {
  const account = getAccount(platforms[id].provider);
  if (!account) return false;
  if (id === 'instagram') return Boolean(account.pages?.find((p) => p.id === account.pageId)?.instagram);
  return true;
}

function parsePostFields(body, existing = {}) {
  const pick = (k) => (body[k] !== undefined ? String(body[k]) : existing[k] ?? '');
  const scheduledAt = body.scheduledAt !== undefined ? new Date(body.scheduledAt) : new Date(existing.scheduledAt);
  if (Number.isNaN(scheduledAt.getTime())) throw new HttpError(400, 'Pick a valid date and time.');
  let targetIds = existing.targets ? Object.keys(existing.targets) : [];
  if (body.platforms !== undefined) {
    targetIds = typeof body.platforms === 'string' ? JSON.parse(body.platforms) : body.platforms;
  }
  let options = existing.options || {};
  if (body.options !== undefined) options = typeof body.options === 'string' ? JSON.parse(body.options) : body.options;
  return {
    caption: pick('caption'),
    title: pick('title').trim(),
    link: pick('link').trim(),
    scheduledAt: scheduledAt.toISOString(),
    options,
    targetIds: [...new Set(targetIds)],
  };
}

function validate(fields, media) {
  if (!fields.targetIds.length) throw new HttpError(400, 'Choose at least one platform.');
  if (fields.link && !/^https?:\/\//i.test(fields.link)) throw new HttpError(400, 'Links must start with http:// or https://');
  const problems = [];
  for (const id of fields.targetIds) {
    if (!platforms[id]) { problems.push(`Unknown platform "${id}"`); continue; }
    if (!platformReady(id)) problems.push(`${platforms[id].name} is not connected`);
    const p = problemFor(id, { ...fields, media });
    if (p) problems.push(p);
  }
  if (problems.length) throw new HttpError(400, problems.join('. ') + '.');
}

function removeMediaFile(media) {
  if (!media) return;
  const stillUsed = data().posts.some((p) => p.media?.file === media.file);
  if (!stillUsed) fs.rm(path.join(config.uploadsDir, media.file), { force: true }, () => {});
}

export function createApp() {
  const app = express();
  const oauthStates = new Map();

  const upload = multer({
    storage: multer.diskStorage({
      destination: config.uploadsDir,
      filename: (req, file, cb) => cb(null, crypto.randomBytes(16).toString('hex') + (EXT[file.mimetype] || '')),
    }),
    limits: { fileSize: 4 * 1024 ** 3 },
    fileFilter: (req, file, cb) => (MEDIA_TYPES[file.mimetype]
      ? cb(null, true)
      : cb(new HttpError(400, 'Upload a JPEG/PNG photo or an MP4/MOV/WebM video.'))),
  });

  app.disable('x-powered-by');
  app.use(passwordGate);
  app.use(express.json());
  app.use(express.static(path.join(import.meta.dirname, '..', 'public')));
  // Media must be fetchable by Instagram; file names are random and unguessable.
  app.use('/media', express.static(config.uploadsDir, { index: false, dotfiles: 'deny' }));

  app.get('/api/status', (req, res) => {
    res.json({
      dryRun: config.dryRun,
      baseUrl: config.baseUrl,
      providers: Object.values(providers).map((p) => ({
        id: p.id, name: p.name, configured: p.configured() || config.dryRun, account: publicAccount(p.id),
      })),
      platforms: Object.entries(platforms).map(([id, p]) => ({
        id, name: p.name, ready: platformReady(id), needs: p.needs, captionLimit: p.captionLimit,
      })),
    });
  });

  // --- Connecting accounts -------------------------------------------------
  app.get('/oauth/:provider/start', async (req, res, next) => {
    const p = providers[req.params.provider];
    if (!p) return next(new HttpError(404, 'Unknown platform'));
    if (!p.configured()) {
      if (!config.dryRun) return res.redirect(`/?error=${encodeURIComponent(`${p.name} API keys are missing from .env (see README).`)}`);
      await setAccount(p.id, demoAccounts[p.id]());
      return res.redirect(`/?connected=${p.id}`);
    }
    const state = crypto.randomBytes(16).toString('hex');
    oauthStates.set(state, { provider: p.id, expires: Date.now() + 10 * 60_000 });
    res.redirect(p.authUrl(state));
  });

  app.get('/oauth/:provider/callback', async (req, res) => {
    const p = providers[req.params.provider];
    const saved = oauthStates.get(req.query.state);
    oauthStates.delete(req.query.state);
    const fail = (msg) => res.redirect(`/?error=${encodeURIComponent(msg)}`);
    if (!p || !saved || saved.provider !== p.id || saved.expires < Date.now()) return fail('That login link expired, please try connecting again.');
    if (req.query.error) return fail(`${p.name}: ${req.query.error_description || req.query.error}`);
    if (!req.query.code) return fail(`${p.name} did not complete the login.`);
    try {
      await setAccount(p.id, await p.handleCallback({ code: String(req.query.code) }));
      res.redirect(`/?connected=${p.id}`);
    } catch (err) {
      console.error(`[oauth] ${p.id}:`, err.message);
      fail(`Could not connect ${p.name}: ${err.message}`);
    }
  });

  app.post('/api/accounts/:provider/disconnect', async (req, res) => {
    if (!providers[req.params.provider]) throw new HttpError(404, 'Unknown platform');
    await setAccount(req.params.provider, null);
    res.json({ ok: true });
  });

  app.post('/api/accounts/meta/page', async (req, res) => {
    const account = getAccount('meta');
    if (!account?.pages?.some((p) => p.id === req.body.pageId)) throw new HttpError(400, 'Unknown Page');
    account.pageId = req.body.pageId;
    await setAccount('meta', account);
    res.json({ ok: true });
  });

  // --- Posts ---------------------------------------------------------------
  app.get('/api/posts', (req, res) => {
    const posts = [...data().posts].sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt));
    res.json(posts.map((p) => ({ ...p, media: p.media && { ...p.media, url: `/media/${p.media.file}` } })));
  });

  app.post('/api/posts', upload.single('media'), async (req, res) => {
    const file = req.file;
    try {
      const fields = parsePostFields(req.body, { scheduledAt: new Date().toISOString() });
      const media = file && {
        file: file.filename,
        originalName: file.originalname,
        mimeType: file.mimetype,
        size: file.size,
        kind: MEDIA_TYPES[file.mimetype],
      };
      validate(fields, media);
      const { targetIds, ...rest } = fields;
      const post = {
        id: crypto.randomUUID(),
        createdAt: new Date().toISOString(),
        ...rest,
        media: media || null,
        targets: Object.fromEntries(targetIds.map((id) => [id, { status: 'pending', attempts: 0 }])),
      };
      data().posts.push(post);
      await save();
      if (Date.parse(post.scheduledAt) <= Date.now()) tick().catch(() => {});
      res.status(201).json(post);
    } catch (err) {
      if (file) fs.rm(file.path, { force: true }, () => {});
      throw err;
    }
  });

  const findPost = (id) => {
    const post = data().posts.find((p) => p.id === id);
    if (!post) throw new HttpError(404, 'Post not found');
    return post;
  };

  app.patch('/api/posts/:id', async (req, res) => {
    const post = findPost(req.params.id);
    if (Object.values(post.targets).some((t) => t.status !== 'pending')) {
      throw new HttpError(409, 'This post has already started publishing and can no longer be edited.');
    }
    const fields = parsePostFields(req.body, post);
    validate(fields, post.media);
    const { targetIds, ...rest } = fields;
    Object.assign(post, rest, {
      targets: Object.fromEntries(targetIds.map((id) => [id, post.targets[id] || { status: 'pending', attempts: 0 }])),
    });
    await save();
    res.json(post);
  });

  app.post('/api/posts/:id/publish-now', async (req, res) => {
    const post = findPost(req.params.id);
    post.scheduledAt = new Date().toISOString();
    for (const t of Object.values(post.targets)) if (t.status === 'retrying') t.nextAttemptAt = post.scheduledAt;
    await save();
    tick().catch(() => {});
    res.json(post);
  });

  app.post('/api/posts/:id/retry', async (req, res) => {
    const post = findPost(req.params.id);
    for (const t of Object.values(post.targets)) {
      if (t.status === 'failed' || t.status === 'retrying') Object.assign(t, { status: 'pending', attempts: 0, error: null, nextAttemptAt: null });
    }
    await save();
    tick().catch(() => {});
    res.json(post);
  });

  app.delete('/api/posts/:id', async (req, res) => {
    const post = findPost(req.params.id);
    if (Object.values(post.targets).some((t) => t.status === 'publishing')) {
      throw new HttpError(409, 'This post is being published right now; try again in a minute.');
    }
    data().posts = data().posts.filter((p) => p !== post);
    await save();
    removeMediaFile(post.media);
    res.json({ ok: true });
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    let status = err.status || 500;
    let message = err.message;
    if (err instanceof multer.MulterError) { status = 400; message = err.code === 'LIMIT_FILE_SIZE' ? 'That file is too large (max 4 GB).' : err.message; }
    if (err instanceof SyntaxError) { status = 400; message = 'Malformed request.'; }
    if (status >= 500) console.error(err);
    res.status(status).json({ error: message });
  });

  return app;
}
