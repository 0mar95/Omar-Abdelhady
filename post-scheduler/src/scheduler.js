import { config } from './config.js';
import { ApiError } from './http.js';
import { explain } from './errors.js';
import { data, save, getAccount, setAccount } from './store.js';
import { platforms } from './platforms/index.js';

const RETRY_BASE_MS = 60_000;
let running = false;
let timer = null;

/** A target left "publishing" by a crash may already be live: don't repost it blindly. */
export function recoverInterrupted() {
  let changed = false;
  for (const post of data().posts) {
    for (const t of Object.values(post.targets)) {
      if (t.status === 'publishing') {
        Object.assign(t, {
          status: 'failed',
          error: 'Interrupted by an app restart while publishing. Check the platform before retrying so it is not posted twice.',
        });
        changed = true;
      }
    }
  }
  if (changed) save();
}

const isDue = (t, now) =>
  t.status === 'pending' || (t.status === 'retrying' && Date.parse(t.nextAttemptAt) <= now);

/** Publish everything that is due. Safe to call at any time; never overlaps itself. */
export async function tick(now = Date.now()) {
  if (running) return false;
  running = true;
  try {
    const due = [];
    for (const post of data().posts) {
      if (Date.parse(post.scheduledAt) > now) continue;
      for (const [id, t] of Object.entries(post.targets)) if (isDue(t, now)) due.push([post, id, t]);
    }
    await Promise.all(due.map(([post, id, t]) => publishTarget(post, id, t)));
    return true;
  } finally {
    running = false;
  }
}

async function publishTarget(post, platformId, target) {
  const platform = platforms[platformId];
  Object.assign(target, { status: 'publishing', attempts: (target.attempts || 0) + 1, error: null, nextAttemptAt: null });
  await save();
  try {
    let result;
    if (config.dryRun) {
      result = { remoteId: `dry-run-${Date.now()}`, url: null, note: 'Dry run: nothing was really posted' };
    } else {
      const account = getAccount(platform.provider);
      if (!account) throw new ApiError(`${platform.name} is not connected.`, { retryable: false });
      result = await platform.publish(post, account, (a) => setAccount(platform.provider, a));
    }
    Object.assign(target, {
      status: 'published',
      publishedAt: new Date().toISOString(),
      remoteId: result.remoteId ?? null,
      url: result.url ?? null,
      note: result.note ?? null,
    });
    console.log(`[publish] ${platform.name}: post ${post.id} published`);
  } catch (err) {
    explain(platform.provider, err);
    if (err.reconnect) {
      const account = getAccount(platform.provider);
      if (account && !account.needsReconnect) await setAccount(platform.provider, { ...account, needsReconnect: true });
    }
    const retry = err.retryable !== false && target.attempts < config.maxAttempts;
    Object.assign(target, {
      status: retry ? 'retrying' : 'failed',
      error: err.message,
      nextAttemptAt: retry ? new Date(Date.now() + RETRY_BASE_MS * 2 ** (target.attempts - 1)).toISOString() : null,
    });
    console.error(`[publish] ${platform.name}: post ${post.id} ${target.status}: ${err.message}`);
  }
  await save();
}

export function start() {
  recoverInterrupted();
  const loop = () => tick().catch((e) => console.error('[scheduler]', e));
  timer = setInterval(loop, config.tickSeconds * 1000);
  loop();
}

export const stop = () => clearInterval(timer);
