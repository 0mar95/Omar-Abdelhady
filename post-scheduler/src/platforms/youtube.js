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
  if (!account.refreshToken) throw new ApiError('YouTube login expired: reconnect YouTube.', { retryable: false });
  let tok;
  try {
    ({ body: tok } = await request(TOKEN, {
      method: 'POST',
      form: {
        client_id: config.google.clientId,
        client_secret: config.google.clientSecret,
        refresh_token: account.refreshToken,
        grant_type: 'refresh_token',
      },
    }));
  } catch (err) {
    if (err.status === 400 || err.status === 401) err.message = `YouTube login expired, reconnect YouTube (${err.message})`;
    throw err;
  }
  Object.assign(account, { accessToken: tok.access_token, expiresAt: Date.now() + tok.expires_in * 1000 });
  await saveAccount(account);
  return account.accessToken;
}

export async function publishYouTube(post, account, saveAccount) {
  const token = await accessToken(account, saveAccount);
  const { media } = post;
  const metadata = {
    snippet: {
      title: post.title.slice(0, 100),
      description: post.caption.slice(0, 5000),
      categoryId: '22',
    },
    status: {
      privacyStatus: post.options?.youtubePrivacy || 'public',
      selfDeclaredMadeForKids: Boolean(post.options?.youtubeMadeForKids),
    },
  };
  // Resumable upload: one request for the metadata, one for the bytes.
  const init = await request('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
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
  return { remoteId: video.id, url: `https://www.youtube.com/watch?v=${video.id}` };
}
