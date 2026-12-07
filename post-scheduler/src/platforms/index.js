import { provider as youtube, publishYouTube } from './youtube.js';
import { provider as tiktok, publishTikTok, tiktokProblem } from './tiktok.js';
import { provider as meta, publishFacebook, publishInstagram } from './meta.js';

/** Login providers (what you "connect"). */
export const providers = { youtube, tiktok, meta };

/** Places a post can go. Facebook and Instagram share the Meta login. */
export const platforms = {
  youtube: {
    name: 'YouTube', provider: 'youtube', publish: publishYouTube,
    captionLimit: 5000, needs: 'video',
  },
  tiktok: {
    name: 'TikTok', provider: 'tiktok', publish: publishTikTok,
    captionLimit: 2200, needs: 'video',
  },
  instagram: {
    name: 'Instagram', provider: 'meta', publish: publishInstagram,
    captionLimit: 2200, needs: 'media',
  },
  facebook: {
    name: 'Facebook', provider: 'meta', publish: publishFacebook,
    captionLimit: 63206, needs: 'anything',
  },
};

/** Why a post can't go to a platform, or null if it can. */
export function problemFor(platformId, post) {
  const p = platforms[platformId];
  if (!p) return 'Unknown platform';
  const kind = post.media?.kind;
  if (p.needs === 'video' && kind !== 'video') return `${p.name} needs a video`;
  if (p.needs === 'media' && !kind) return `${p.name} needs a photo or video`;
  if (p.needs === 'anything' && !kind && !post.caption?.trim() && !post.link) return `${p.name} needs text, a link, a photo or a video`;
  if ((post.caption || '').length > p.captionLimit) return `Caption is too long for ${p.name} (max ${p.captionLimit} characters)`;
  if (platformId === 'youtube' && !post.title?.trim()) return 'YouTube needs a title';
  if (platformId === 'tiktok') return tiktokProblem(post.options);
  return null;
}
