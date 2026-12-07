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
      scope: 'user.info.basic,video.publish,video.upload',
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
  if (body.error) throw new ApiError(body.error_description || body.error, { retryable: false, codes: [body.error] });
  return body;
}

const tokenFields = (tok) => ({
  accessToken: tok.access_token,
  refreshToken: tok.refresh_token,
  expiresAt: Date.now() + tok.expires_in * 1000,
});

async function accessToken(account, saveAccount) {
  if (account.expiresAt - 60_000 > Date.now()) return account.accessToken;
  const tok = await tokenRequest({ grant_type: 'refresh_token', refresh_token: account.refreshToken });
  Object.assign(account, tokenFields(tok));
  await saveAccount(account);
  return account.accessToken;
}

// TikTok answers 200 with { error: { code: 'ok' } } on success.
async function call(path, token, json) {
  const { body } = await request(`${API}${path}`, { method: 'POST', token, json });
  if (body.error && body.error.code !== 'ok') {
    throw new ApiError(body.error.message || body.error.code, { codes: [body.error.code], retryable: false });
  }
  return body.data;
}

/**
 * What this TikTok account allows right now. TikTok requires apps to show
 * these choices (and the account's name) before every post.
 */
export async function creatorInfo(account, saveAccount) {
  const token = await accessToken(account, saveAccount);
  const c = await call('/post/publish/creator_info/query/', token, {});
  return {
    nickname: c.creator_nickname || c.creator_username || account.name,
    username: c.creator_username || null,
    privacyOptions: c.privacy_level_options || [],
    commentDisabled: Boolean(c.comment_disabled),
    duetDisabled: Boolean(c.duet_disabled),
    stitchDisabled: Boolean(c.stitch_disabled),
    maxDurationSec: c.max_video_post_duration_sec || null,
  };
}

/** TikTok's chunk rules: 5–64 MB per chunk, the last one absorbs the remainder. */
export function chunkPlan(size) {
  if (size <= 64 * MB) return { chunkSize: size, count: 1 };
  const chunkSize = 10 * MB;
  return { chunkSize, count: Math.floor(size / chunkSize) };
}

/** Upload one chunk. TikTok asks clients to resend a chunk after a 5xx or 429. */
async function uploadChunk(url, blob, start, end, total, mimeType) {
  for (let attempt = 1; ; attempt++) {
    try {
      await request(url, {
        method: 'PUT',
        headers: { 'Content-Type': mimeType, 'Content-Range': `bytes ${start}-${end - 1}/${total}` },
        body: blob.slice(start, end),
      });
      return;
    } catch (err) {
      if (!err.retryable || attempt >= 3) throw err;
      await timing.sleep(5000 * attempt);
    }
  }
}

/** Check a post's TikTok settings against TikTok's rules. Returns a problem or null. */
export function tiktokProblem(options = {}) {
  if (options.tiktokDraft) return null; // drafts are finished in the TikTok app
  if (!options.tiktokPrivacy) return 'Choose who can see the TikTok post';
  if (options.tiktokBrandedContent && options.tiktokPrivacy === 'SELF_ONLY') {
    return 'TikTok does not allow paid partnership posts to be private ("Only me")';
  }
  return null;
}

export async function publishTikTok(post, account, saveAccount) {
  const token = await accessToken(account, saveAccount);
  const { media } = post;
  const o = post.options || {};
  const { chunkSize, count } = chunkPlan(media.size);
  const source_info = { source: 'FILE_UPLOAD', video_size: media.size, chunk_size: chunkSize, total_chunk_count: count };

  let init;
  let privacy = null;
  if (o.tiktokDraft) {
    // Sent to the creator's TikTok inbox; they add the caption and post it in the app.
    init = await call('/post/publish/inbox/video/init/', token, { source_info });
  } else {
    const creator = await creatorInfo(account, saveAccount);
    privacy = o.tiktokPrivacy;
    if (!creator.privacyOptions.includes(privacy)) {
      // Apps that have not passed TikTok's audit may only post privately.
      if (!creator.privacyOptions.includes('SELF_ONLY') || o.tiktokBrandedContent) {
        throw new ApiError('That TikTok visibility is not available for this account.', { codes: ['privacy_level_option_mismatch'] });
      }
      privacy = 'SELF_ONLY';
    }
    const allow = (key, disabledByCreator) => Boolean(o[key] ?? true) && !disabledByCreator;
    init = await call('/post/publish/video/init/', token, {
      post_info: {
        title: post.caption.slice(0, 2200),
        privacy_level: privacy,
        disable_comment: !allow('tiktokAllowComments', creator.commentDisabled),
        disable_duet: !allow('tiktokAllowDuet', creator.duetDisabled),
        disable_stitch: !allow('tiktokAllowStitch', creator.stitchDisabled),
        is_aigc: Boolean(o.tiktokAiGenerated),
        brand_organic_toggle: Boolean(o.tiktokBrandOrganic),
        brand_content_toggle: Boolean(o.tiktokBrandedContent),
      },
      source_info,
    });
  }

  const blob = await mediaBlob(media);
  for (let i = 0; i < count; i++) {
    const start = i * chunkSize;
    const end = i === count - 1 ? media.size : start + chunkSize;
    await uploadChunk(init.upload_url, blob, start, end, media.size, media.mimeType);
  }

  // From here on the video is with TikTok: never upload it again automatically.
  const uploaded = { remoteId: init.publish_id, url: null };
  try {
    for (let i = 0; i < 36; i++) { // TikTok processes the video; wait up to ~3 min
      const status = await call('/post/publish/status/fetch/', token, { publish_id: init.publish_id });
      if (status.status === 'FAILED') {
        throw new ApiError(status.fail_reason || 'TikTok rejected the video', { codes: [status.fail_reason], retryable: false });
      }
      if (status.status === 'SEND_TO_USER_INBOX') {
        return { ...uploaded, note: 'Sent to your TikTok inbox: open TikTok to add the caption and post it' };
      }
      if (status.status === 'PUBLISH_COMPLETE') {
        const id = status.publicaly_available_post_id?.[0];
        return {
          remoteId: String(id || init.publish_id),
          url: id ? `https://www.tiktok.com/video/${id}` : null,
          note: privacy === 'SELF_ONLY' && o.tiktokPrivacy !== 'SELF_ONLY' ? 'Posted as private (only you can see it) until your TikTok app is approved' : undefined,
        };
      }
      await timing.sleep(5000);
    }
  } catch (err) {
    err.retryable = false;
    throw err;
  }
  return { ...uploaded, note: 'Uploaded; TikTok is still processing it. Check the TikTok app.' };
}
