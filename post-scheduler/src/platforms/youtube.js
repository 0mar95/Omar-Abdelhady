import { config, redirectUri } from '../config.js';
import { request, ApiError } from '../http.js';
import { mediaBlob } from './media.js';

const AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN = 'https://oauth2.googleapis.com/token';
const SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.readonly',
];

export const provider = {
  id: 'youtube',
  name: 'YouTube',
  configured: () => Boolean(config.google.clientId && config.google.clientSecret),

  authUrl(state) {
    const q = new URLSearchParams({
      client_id: config.google.clientId,
      redirect_uri: redirectUri('youtube'),
      response_type: 'code',
      scope: SCOPES.join(' '),
      access_type: 'offline',
      prompt: 'consent', // always hand back a refresh token
      include_granted_scopes: 'true',
      state,
    });
    return `${AUTH}?${q}`;
  },

  async handleCallback({ code }) {
    const { body: tok } = await request(TOKEN, {
      method: 'POST',
      form: {
        code,
        client_id: config.google.clientId,
        client_secret: config.google.clientSecret,
        redirect_uri: redirectUri('youtube'),
        grant_type: 'authorization_code',
      },
    });
    const { body: ch } = await request('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', { token: tok.access_token });
    const channel = ch.items?.[0];
    if (!channel) throw new ApiError('This Google account has no YouTube channel yet. Create one on youtube.com first.', { retryable: false });
    return {
      accessToken: tok.access_token,
      refreshToken: tok.refresh_token,
      expiresAt: Date.now() + tok.expires_in * 1000,
      channelId: channel.id,
      name: channel.snippet.title,
    };
  },
};

async function accessToken(account, saveAccount) {
  if (account.expiresAt - 60_000 > Date.now()) return account.accessToken;
  if (!account.refreshToken) throw new ApiError('YouTube login expired.', { retryable: false, codes: ['invalid_grant'] });
  const { body: tok } = await request(TOKEN, {
    method: 'POST',
    form: {
      client_id: config.google.clientId,
      client_secret: config.google.clientSecret,
      refresh_token: account.refreshToken,
      grant_type: 'refresh_token',
    },
  });
  Object.assign(account, { accessToken: tok.access_token, expiresAt: Date.now() + tok.expires_in * 1000 });
  await saveAccount(account);
  return account.accessToken;
}

/** "cats, travel vlog" -> ['cats', 'travel vlog'], within YouTube's 500-character budget. */
export function parseTags(text = '') {
  const tags = [];
  let used = 0;
  for (const raw of String(text).split(',')) {
    const tag = raw.trim().replace(/^#/, '').replace(/[<>]/g, '');
    if (!tag || tags.includes(tag)) continue;
    const cost = tag.length + (tag.includes(' ') ? 2 : 0) + (tags.length ? 1 : 0);
    if (used + cost > 500) break;
    tags.push(tag);
    used += cost;
  }
  return tags;
}

export async function publishYouTube(post, account, saveAccount) {
  const token = await accessToken(account, saveAccount);
  const { media } = post;
  const o = post.options || {};
  const tags = parseTags(o.youtubeTags);
  const metadata = {
    snippet: {
      title: post.title.slice(0, 100),
      description: post.caption.slice(0, 5000),
      categoryId: '22',
      ...(tags.length ? { tags } : {}),
    },
    status: {
      privacyStatus: o.youtubePrivacy || 'public',
      // YouTube requires every upload to say whether it is made for kids.
      selfDeclaredMadeForKids: o.youtubeMadeForKids === true,
    },
  };
  const notify = o.youtubeNotifySubscribers === false ? 'false' : 'true';
  // Resumable upload: one request for the metadata, one for the bytes.
  const init = await request(`https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status&notifySubscribers=${notify}`, {
    method: 'POST',
    token,
    headers: { 'X-Upload-Content-Length': String(media.size), 'X-Upload-Content-Type': media.mimeType },
    json: metadata,
  });
  const uploadUrl = init.headers.get('location');
  if (!uploadUrl) throw new ApiError('YouTube did not return an upload address.');
  const { body: video } = await request(uploadUrl, {
    method: 'PUT',
    token,
    headers: { 'Content-Type': media.mimeType },
    body: await mediaBlob(media),
  });
  const result = { remoteId: video.id, url: `https://www.youtube.com/watch?v=${video.id}` };

  // The video is live now; a thumbnail problem must not make it look failed
  // (a retry would upload the video a second time).
  if (post.thumbnail) {
    try {
      await request(`https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${encodeURIComponent(video.id)}`, {
        method: 'POST',
        token,
        headers: { 'Content-Type': post.thumbnail.mimeType },
        body: await mediaBlob(post.thumbnail),
      });
    } catch (err) {
      const why = err.status === 403
        ? 'custom thumbnails need a phone-verified channel (youtube.com/verify)'
        : err.message;
      result.note = `Video uploaded, but the thumbnail was not set: ${why}. You can set it in YouTube Studio.`;
    }
  }
  return result;
}
