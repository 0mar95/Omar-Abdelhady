import { config, redirectUri, timing } from '../config.js';
import { request, ApiError } from '../http.js';
import { mediaBlob } from './media.js';

const API = 'https://open.tiktokapis.com/v2';
const MB = 1024 * 1024;

export const provider = {
  id: 'tiktok',
  name: 'TikTok',
  configured: () => Boolean(config.tiktok.clientKey && config.tiktok.clientSecret),

  authUrl(state) {
    const q = new URLSearchParams({
      client_key: config.tiktok.clientKey,
      scope: 'user.info.basic,video.publish',
      response_type: 'code',
      redirect_uri: redirectUri('tiktok'),
      state,
    });
    return `https://www.tiktok.com/v2/auth/authorize/?${q}`;
  },

  async handleCallback({ code }) {
    const tok = await tokenRequest({
      code,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri('tiktok'),
    });
    let name = 'TikTok account';
    try {
      const { body } = await request(`${API}/user/info/?fields=open_id,display_name,avatar_url`, { token: tok.access_token });
      name = body.data?.user?.display_name || name;
    } catch { /* the name is only cosmetic */ }
    return { ...tokenFields(tok), openId: tok.open_id, name };
  },
};

async function tokenRequest(fields) {
  const { body } = await request(`${API}/oauth/token/`, {
    method: 'POST',
    form: { client_key: config.tiktok.clientKey, client_secret: config.tiktok.clientSecret, ...fields },
  });
  if (body.error) throw new ApiError(body.error_description || body.error, { retryable: false });
  return body;
}

const tokenFields = (tok) => ({
  accessToken: tok.access_token,
  refreshToken: tok.refresh_token,
  expiresAt: Date.now() + tok.expires_in * 1000,
});

async function accessToken(account, saveAccount) {
  if (account.expiresAt - 60_000 > Date.now()) return account.accessToken;
  let tok;
  try {
    tok = await tokenRequest({ grant_type: 'refresh_token', refresh_token: account.refreshToken });
  } catch (err) {
    err.message = `TikTok login expired, reconnect TikTok (${err.message})`;
    throw err;
  }
  Object.assign(account, tokenFields(tok));
  await saveAccount(account);
  return account.accessToken;
}

// TikTok answers 200 with { error: { code: 'ok' } } on success.
async function call(path, token, json) {
  const { body } = await request(`${API}${path}`, { method: 'POST', token, json });
  if (body.error && body.error.code !== 'ok') {
    const retryable = ['rate_limit_exceeded', 'internal_error'].includes(body.error.code);
    throw new ApiError(`${body.error.message || body.error.code}`, { retryable });
  }
  return body.data;
}

/** TikTok's chunk rules: 5–64 MB per chunk, the last one absorbs the remainder. */
export function chunkPlan(size) {
  if (size <= 64 * MB) return { chunkSize: size, count: 1 };
  const chunkSize = 10 * MB;
  return { chunkSize, count: Math.floor(size / chunkSize) };
}

export async function publishTikTok(post, account, saveAccount) {
  const token = await accessToken(account, saveAccount);
  const { media } = post;

  const creator = await call('/post/publish/creator_info/query/', token, {});
  const allowed = creator.privacy_level_options || [];
  const wanted = post.options?.tiktokPrivacy || 'PUBLIC_TO_EVERYONE';
  // Apps that have not passed TikTok's audit may only post privately.
  const privacy = allowed.includes(wanted) ? wanted : (allowed.includes('SELF_ONLY') ? 'SELF_ONLY' : allowed[0]);

  const { chunkSize, count } = chunkPlan(media.size);
  const init = await call('/post/publish/video/init/', token, {
    post_info: {
      title: post.caption.slice(0, 2200),
      privacy_level: privacy,
      disable_comment: Boolean(creator.comment_disabled),
      disable_duet: Boolean(creator.duet_disabled),
      disable_stitch: Boolean(creator.stitch_disabled),
    },
    source_info: { source: 'FILE_UPLOAD', video_size: media.size, chunk_size: chunkSize, total_chunk_count: count },
  });

  const blob = await mediaBlob(media);
  for (let i = 0; i < count; i++) {
    const start = i * chunkSize;
    const end = i === count - 1 ? media.size : start + chunkSize;
    await request(init.upload_url, {
      method: 'PUT',
      headers: { 'Content-Type': media.mimeType, 'Content-Range': `bytes ${start}-${end - 1}/${media.size}` },
      body: blob.slice(start, end),
    });
  }

  // TikTok processes the video after upload; wait for a verdict (up to ~3 min).
  for (let i = 0; i < 36; i++) {
    const status = await call('/post/publish/status/fetch/', token, { publish_id: init.publish_id });
    if (status.status === 'FAILED') throw new ApiError(`TikTok rejected the video: ${status.fail_reason || 'unknown reason'}`, { retryable: false });
    if (status.status === 'PUBLISH_COMPLETE' || status.status === 'SEND_TO_USER_INBOX') {
      const id = status.publicaly_available_post_id?.[0];
      return {
        remoteId: String(id || init.publish_id),
        url: id ? `https://www.tiktok.com/video/${id}` : null,
        note: privacy === 'SELF_ONLY' ? 'Posted as private (only you can see it)' : undefined,
      };
    }
    await timing.sleep(5000);
  }
  return { remoteId: init.publish_id, url: null, note: 'Uploaded, TikTok is still processing it' };
}
