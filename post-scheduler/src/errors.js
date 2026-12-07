import { ApiError } from './http.js';

// What the platforms' error codes mean, in plain words, and whether trying
// again later could help. Codes come from each platform's API documentation;
// the list of codes worth handling was informed by the open-source schedulers
// Postiz and PostFalcon (see README). Messages and code are this project's own.
//
//   retry:     a temporary problem, worth trying again automatically
//   reconnect: the login no longer works; the account must be connected again
const T = (message, extra = {}) => ({ message, ...extra });
const retry = { retry: true };
const reconnect = { reconnect: true };

const KNOWN = {
  tiktok: {
    access_token_invalid: T('TikTok login expired.', reconnect),
    invalid_grant: T('TikTok login expired or was revoked.', reconnect),
    scope_not_authorized: T('TikTok permission to post was not granted.', reconnect),
    scope_permission_missed: T('TikTok needs more permissions.', reconnect),
    rate_limit_exceeded: T('TikTok is limiting requests right now.', retry),
    internal_error: T('TikTok had a server problem.', retry),
    spam_risk_too_many_posts: T('TikTok daily post limit reached for this account. Try again tomorrow.'),
    spam_risk_too_many_pending_share: T('TikTok allows only 5 unfinished drafts per 24 hours. Finish or delete the drafts in your TikTok inbox, then retry.'),
    spam_risk_user_banned_from_posting: T('TikTok has blocked this account from posting. Check the account in the TikTok app.'),
    spam_risk_text: T('TikTok flagged the caption as possible spam. Change the caption and retry.'),
    spam_risk: T('TikTok flagged this post as possible spam.'),
    reached_active_user_cap: T('Your TikTok developer app reached its daily limit of users. Try again tomorrow.'),
    unaudited_client_can_only_post_to_private_accounts: T('Your TikTok developer app is not approved yet, so it can only post as "Only me".'),
    privacy_level_option_mismatch: T('That TikTok visibility is not available for this account. Pick another one.'),
    file_format_check_failed: T('TikTok does not accept this video format. Use an MP4 (H.264).'),
    duration_check_failed: T('The video is too long or too short for this TikTok account.'),
    frame_rate_check_failed: T('TikTok does not accept this video\'s frame rate (it allows 23 to 60 fps).'),
    picture_size_check_failed: T('TikTok does not accept this video size: videos must be at least 360 pixels on each side.'),
    video_pull_failed: T('TikTok could not download the video.', retry),
  },
  youtube: {
    invalid_grant: T('YouTube login expired or was revoked.', reconnect),
    UNAUTHENTICATED: T('YouTube login expired.', reconnect),
    quotaExceeded: T('Your Google project used up today\'s YouTube upload quota (about 6 videos a day by default). Retry tomorrow, or ask Google for more quota.'),
    uploadLimitExceeded: T('This YouTube channel reached its upload limit for now. Try again later.'),
    rateLimitExceeded: T('YouTube is limiting requests right now.', retry),
    backendError: T('YouTube had a server problem.', retry),
    youtubeSignupRequired: T('This Google account has no YouTube channel. Create one on youtube.com, then reconnect.', reconnect),
    invalidTitle: T('YouTube rejected the title (it must be 1 to 100 characters, without < or >).'),
    invalidDescription: T('YouTube rejected the caption (max 5,000 characters, without < or >).'),
    invalidTags: T('YouTube rejected the tags (500 characters at most in total).'),
    forbidden: T('YouTube refused the upload. Check that the channel is in good standing.'),
  },
  meta: {
    // Graph API error codes
    190: T('Facebook login expired or was revoked.', reconnect),
    102: T('Facebook session expired.', reconnect),
    10: T('Facebook did not grant permission for this.', reconnect),
    200: T('Facebook did not grant permission to post to this Page or Instagram account.', reconnect),
    4: T('Facebook is limiting requests from your app right now.', retry),
    17: T('Facebook is limiting requests from your account right now.', retry),
    32: T('Facebook is limiting requests to this Page right now.', retry),
    613: T('Facebook is limiting requests right now.', retry),
    1: T('Facebook had an unknown problem.', retry),
    2: T('Facebook had a temporary problem.', retry),
    368: T('Facebook temporarily blocked posting from this account for policy reasons.'),
    // Instagram publishing sub-codes
    2207001: T('Instagram had a server problem.', retry),
    2207003: T('Instagram timed out downloading the media.', retry),
    2207004: T('The photo is too large for Instagram (max 8 MB).'),
    2207005: T('Instagram does not accept this photo format.'),
    2207006: T('Instagram could not find the uploaded media.', retry),
    2207008: T('The Instagram upload expired before it could be published.', retry),
    2207009: T('Instagram does not accept this photo shape (it must be between 4:5 portrait and 1.91:1 landscape).'),
    2207010: T('The caption is too long for Instagram (max 2,200 characters, 30 hashtags, 20 @mentions).'),
    2207020: T('The Instagram upload expired.', retry),
    2207026: T('Instagram does not accept this video format. Use an MP4 (H.264, AAC audio).'),
    2207027: T('Instagram had not finished processing the media.', retry),
    2207032: T('Instagram could not create the post.', retry),
    2207042: T('This Instagram account reached its daily limit of API posts. Try again tomorrow.'),
    2207050: T('This Instagram account is restricted. Check it in the Instagram app.'),
    2207051: T('Instagram blocked this post (spam or policy filter).'),
    2207052: T('Instagram could not download the media.', retry),
    2207053: T('Instagram had a problem with the upload.', retry),
    2207077: T('Instagram could not download the video.', retry),
    36001: T('The photo resolution is too high for Instagram.'),
    36003: T('Instagram does not accept this photo shape (it must be between 4:5 portrait and 1.91:1 landscape).'),
    1366046: T('Facebook does not accept this photo. Try a JPEG or PNG under 4 MB.'),
    1363047: T('Facebook could not process the video.', retry),
    1390008: T('Facebook asks you to slow down posting. Try again later.', retry),
  },
};

const PROVIDER_NAME = { tiktok: 'TikTok', youtube: 'YouTube', meta: 'Facebook & Instagram' };

/**
 * Rewrite a platform error into something a person can act on, and decide
 * whether it is worth retrying. Unknown errors keep the platform's own text.
 */
export function explain(provider, err) {
  if (!(err instanceof ApiError)) return err;
  if (err.explained) return err;
  const table = KNOWN[provider] || {};
  const code = err.codes?.find((c) => table[c]);
  if (code) {
    const known = table[code];
    const original = String(err.message || '').trim();
    const detail = original && original !== code ? ` Details: ${original.replace(/[.\s]*$/, '.')}` : '';
    err.message = `${known.message}${detail}`;
    err.retryable = Boolean(known.retry);
    err.reconnect = Boolean(known.reconnect);
  } else if (err.status === 401) {
    err.reconnect = true;
    err.retryable = false;
  }
  if (err.reconnect) err.message += ` Reconnect ${PROVIDER_NAME[provider] || 'the account'} under Accounts, then press Retry.`;
  err.explained = true;
  return err;
}
