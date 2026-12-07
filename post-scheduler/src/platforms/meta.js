import { config, redirectUri, timing } from '../config.js';
import { request, ApiError } from '../http.js';
import { mediaBlob, mediaUrl } from './media.js';

// One Facebook login covers both the Facebook Page and the Instagram
// professional account linked to it.
const graph = (path) => `https://graph.facebook.com/${config.meta.graphVersion}${path}`;
const SCOPES = [
  'pages_show_list',
  'pages_read_engagement',
  'pages_manage_posts',
  'business_management',
  'instagram_basic',
  'instagram_content_publish',
];

export const provider = {
  id: 'meta',
  name: 'Facebook & Instagram',
  configured: () => Boolean(config.meta.appId && config.meta.appSecret),

  authUrl(state) {
    const q = new URLSearchParams({
      client_id: config.meta.appId,
      redirect_uri: redirectUri('meta'),
      state,
      response_type: 'code',
      scope: SCOPES.join(','),
    });
    return `https://www.facebook.com/${config.meta.graphVersion}/dialog/oauth?${q}`;
  },

  async handleCallback({ code }) {
    const base = { client_id: config.meta.appId, client_secret: config.meta.appSecret };
    const { body: short } = await request(graph(`/oauth/access_token?${new URLSearchParams({ ...base, redirect_uri: redirectUri('meta'), code })}`));
    // Swap for a long-lived user token: Page tokens derived from it never expire.
    const { body: long } = await request(graph(`/oauth/access_token?${new URLSearchParams({ ...base, grant_type: 'fb_exchange_token', fb_exchange_token: short.access_token })}`));
    const { body: me } = await request(graph('/me?fields=name'), { token: long.access_token });
    const pages = (await allPages(long.access_token)).map((p) => ({
      id: p.id,
      name: p.name,
      accessToken: p.access_token,
      instagram: p.instagram_business_account
        ? { id: p.instagram_business_account.id, username: p.instagram_business_account.username }
        : null,
    }));
    if (!pages.length) throw new ApiError('No Facebook Pages found. You need a Facebook Page (and to tick it during login).', { retryable: false });
    const preferred = pages.find((p) => p.instagram) || pages[0];
    return { name: me.name, pages, pageId: preferred.id };
  },
};

/** Every Page the person manages, following Facebook's pagination. */
async function allPages(token) {
  const pages = [];
  let url = graph('/me/accounts?fields=id,name,access_token,instagram_business_account{id,username}&limit=100');
  for (let i = 0; url && i < 50; i++) {
    const { body } = await request(url, { token });
    pages.push(...(body.data || []));
    url = body.paging?.next || null;
  }
  return pages;
}

export function selectedPage(account) {
  const page = account?.pages?.find((p) => p.id === account.pageId);
  if (!page) throw new ApiError('No Facebook Page selected: pick one under Accounts.', { retryable: false });
  return page;
}

export async function publishFacebook(post, account) {
  const page = selectedPage(account);
  const token = page.accessToken;
  const { media } = post;

  if (!media) {
    const { body } = await request(graph(`/${page.id}/feed`), {
      method: 'POST',
      form: { message: post.caption, link: post.link || undefined, access_token: token },
    });
    return { remoteId: body.id, url: `https://www.facebook.com/${body.id}` };
  }

  const form = new FormData();
  form.append('access_token', token);
  form.append('source', await mediaBlob(media), media.originalName || media.file);
  if (media.kind === 'image') {
    form.append('caption', post.caption);
    const { body } = await request(graph(`/${page.id}/photos`), { method: 'POST', form });
    return { remoteId: body.post_id || body.id, url: `https://www.facebook.com/${body.post_id || body.id}` };
  }
  form.append('description', post.caption);
  if (post.title) form.append('title', post.title);
  const url = `https://graph-video.facebook.com/${config.meta.graphVersion}/${page.id}/videos`;
  const { body } = await request(url, { method: 'POST', form });
  return { remoteId: body.id, url: `https://www.facebook.com/${page.id}/videos/${body.id}` };
}

/** Instagram caps API posts per account per 24 hours; check before uploading. */
async function checkPublishingLimit(ig, token) {
  let body;
  try {
    ({ body } = await request(graph(`/${ig}/content_publishing_limit?fields=quota_usage,config`), { token }));
  } catch {
    return; // only a courtesy check: publishing will report the limit too
  }
  const usage = body.data?.[0];
  const total = usage?.config?.quota_total;
  if (total && usage.quota_usage >= total) {
    throw new ApiError(`This Instagram account already made ${usage.quota_usage} API posts in the last 24 hours (the limit is ${total}). Try again later.`, { retryable: false });
  }
}

export async function publishInstagram(post, account) {
  const page = selectedPage(account);
  if (!page.instagram) throw new ApiError(`The Page "${page.name}" has no Instagram professional account linked to it.`, { retryable: false });
  const ig = page.instagram.id;
  const token = page.accessToken;
  const { media } = post;
  const story = Boolean(post.options?.instagramStory);
  let containerId;

  await checkPublishingLimit(ig, token);

  if (media.kind === 'image') {
    // Instagram fetches photos itself, so this app must be reachable from the internet.
    if (!/^https:\/\//.test(config.baseUrl) || /localhost|127\.0\.0\.1/.test(config.baseUrl)) {
      throw new ApiError('Instagram photo posts need BASE_URL to be a public https address (see README). Video Reels work without it.', { retryable: false });
    }
    // Use the copy fitted to Instagram's shape and format, if one was made.
    const file = media.instagramFile ? { ...media, file: media.instagramFile, mimeType: 'image/jpeg' } : media;
    if (file.mimeType !== 'image/jpeg') throw new ApiError('Instagram only accepts JPEG photos.', { retryable: false });
    const { body } = await request(graph(`/${ig}/media`), {
      method: 'POST',
      form: {
        image_url: mediaUrl(file),
        ...(story ? { media_type: 'STORIES' } : { caption: post.caption }),
        access_token: token,
      },
    });
    containerId = body.id;
  } else {
    // Reels and video Stories: upload the bytes straight to Meta, no public URL needed.
    const { body } = await request(graph(`/${ig}/media`), {
      method: 'POST',
      form: {
        upload_type: 'resumable',
        ...(story
          ? { media_type: 'STORIES' }
          : { media_type: 'REELS', caption: post.caption, share_to_feed: 'true' }),
        access_token: token,
      },
    });
    containerId = body.id;
    const uploadUri = body.uri || `https://rupload.facebook.com/ig-api-upload/${config.meta.graphVersion}/${containerId}`;
    await request(uploadUri, {
      method: 'POST',
      headers: { Authorization: `OAuth ${token}`, offset: '0', file_size: String(media.size) },
      body: await mediaBlob(media),
    });
  }

  // Wait until Instagram has processed the media (up to ~5 min).
  for (let i = 0; ; i++) {
    const { body } = await request(graph(`/${containerId}?fields=status_code,status`), { token });
    if (body.status_code === 'FINISHED') break;
    if (body.status_code === 'ERROR' || body.status_code === 'EXPIRED') {
      // "status" reads like "Error: ... 2207026": keep the code so it can be explained.
      const code = String(body.status || '').match(/\b(2207\d{3})\b/)?.[1];
      throw new ApiError(`Instagram could not process the media: ${body.status || body.status_code}`, { retryable: false, codes: code ? [code] : [] });
    }
    if (i >= 60) throw new ApiError('Instagram took too long to process the media.');
    await timing.sleep(5000);
  }

  const { body: published } = await request(graph(`/${ig}/media_publish`), {
    method: 'POST',
    form: { creation_id: containerId, access_token: token },
  });
  let url = null;
  try {
    ({ body: { permalink: url } } = await request(graph(`/${published.id}?fields=permalink`), { token }));
  } catch { /* the link is a nicety */ }
  return { remoteId: published.id, url, note: story ? 'Posted as a Story (visible for 24 hours)' : undefined };
}
