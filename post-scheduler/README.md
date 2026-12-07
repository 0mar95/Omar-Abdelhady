# Post Scheduler

Write a post once, pick **YouTube, TikTok, Instagram and/or Facebook**, choose a time, and the app publishes it for you.

- Upload a photo or video, write a caption (and a title for YouTube), pick a date and time.
- It checks each platform's rules before scheduling (YouTube and TikTok need a video, Instagram needs a photo or video, and so on).
- Lists upcoming, published and failed posts, with links to the live posts.
- If a platform has a temporary problem it tries again by itself (up to 3 times). Errors are explained in plain words, and problems that a retry can't fix (such as a daily limit) aren't retried.
- If a login expires, the account shows a **Reconnect** button.
- **YouTube:** tags, custom thumbnail, "made for kids" setting, and the choice to notify subscribers or not.
- **TikTok:** visibility, comments/Duet/Stitch, "made with AI" label, promotion disclosure, and a "send to my TikTok inbox as a draft" mode. These are the settings TikTok requires an app to show before it approves the app.
- **Instagram:** photos of any shape or format are fitted automatically (no cropping), posts can go out as Stories, and the daily posting limit is checked before uploading.
- Your account logins stay on your own machine, in `data/db.json`.

## Try it in 1 minute (demo mode, no accounts needed)

You need [Node.js](https://nodejs.org) 20.12 or newer.

```bash
cd post-scheduler
npm install
npm run demo
```

Open http://localhost:3000, click **Connect** on each account and schedule something. In demo mode nothing is really posted.

## Using it for real

```bash
cp .env.example .env     # then fill in the keys below
npm start
```

**The app must be running at the scheduled time.** It publishes from your computer or server, so for posts to go out while your laptop is off, run it on an always-on machine (a small VPS, a Raspberry Pi, Railway/Render/Fly.io with a persistent disk for `data/`).

Each platform makes you register a free "developer app" so you can post through its API. You only need to set up the platforms you'll use. In each one, set the **redirect URL** to `BASE_URL` + the path shown below.

### YouTube
1. Go to [Google Cloud Console](https://console.cloud.google.com/), create a project, and enable **YouTube Data API v3**.
2. Set up the **OAuth consent screen** (External) and add yourself as a test user.
3. Credentials → **Create OAuth client ID** → *Web application*. Redirect URI: `http://localhost:3000/oauth/youtube/callback`.
4. Put the client ID and secret into `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`.

> Until Google verifies your project, videos uploaded through the API are locked to **private**. Apply for an [API audit](https://support.google.com/youtube/contact/yt_api_form) to post publicly. The default quota is about 6 uploads a day.

### TikTok
1. At [developers.tiktok.com](https://developers.tiktok.com/), create an app and add **Login Kit** and **Content Posting API** (turn on *Direct Post*).
2. Request the scopes `user.info.basic`, `video.publish` and `video.upload` (the last one is for draft mode).
3. Redirect URI: `https://YOUR-DOMAIN/oauth/tiktok/callback`. TikTok only accepts https addresses, so use a public address or a tunnel (see below).
4. Put the keys into `TIKTOK_CLIENT_KEY` / `TIKTOK_CLIENT_SECRET`.

> Until TikTok audits your app, posts can only be **private** ("Only me"). The app falls back to private automatically and says so next to the post.

### Facebook + Instagram (one login covers both)
Requirements: a **Facebook Page**, and for Instagram a **Business or Creator** Instagram account [linked to that Page](https://www.facebook.com/business/help/898752960195806).

1. At [developers.facebook.com](https://developers.facebook.com/apps), create an app of type **Business**.
2. Add **Facebook Login for Business**, and under its settings add the redirect URI `https://YOUR-DOMAIN/oauth/meta/callback` (`http://localhost:3000/...` works while the app is in development mode).
3. Put the App ID and secret into `META_APP_ID` / `META_APP_SECRET`.
4. In the app, click **Connect**, and tick your Page and Instagram account in the Facebook popup. If you manage several Pages, choose one under Accounts.

> While your Meta app is in *development mode* it works for you and anyone you add as a tester. To let other people use it, Meta requires App Review for `pages_manage_posts` and `instagram_content_publish`.

**Instagram photos** are converted to JPEG and fitted to Instagram's allowed shapes automatically, but Instagram downloads them from this app, so `BASE_URL` has to be a public `https://` address. Instagram **videos (Reels)** are uploaded directly and work from localhost too.

### A public address (needed for TikTok and Instagram photos)
For testing, a tunnel works: `cloudflared tunnel --url http://localhost:3000` or `ngrok http 3000`. Set `BASE_URL` to the https address it gives you, use that address in each platform's redirect URL, and restart. **Set `APP_PASSWORD`** whenever the app is reachable from the internet.

## Good to know

- Times are in your browser's time zone.
- You can edit or cancel a post until it starts publishing. "Remove" on a published post only removes it from this list.
- If the app is stopped mid-upload, that post is marked failed rather than re-posted, so nothing gets posted twice. Check the platform before you press **Retry**.
- Uploaded files stay in `data/uploads/` until you remove the post.
- Settings: `PORT`, `DATA_DIR` (where posts, logins and media are stored), `TICK_SECONDS` (how often it checks for due posts, default 20).

## Credits

These open-source projects showed which platform errors and edge cases matter in practice:

- [Postiz](https://github.com/gitroomhq/postiz-app) (AGPL-3.0): the list of TikTok, YouTube, Instagram and Facebook error codes worth explaining, retrying TikTok upload chunks, the TikTok draft mode and disclosure settings, YouTube thumbnails and tags.
- [PostFalcon](https://github.com/postfalcon/postfalcon) (AGPL-3.0): fitting photos to Instagram's shapes on a blurred background, and spotting logins that need reconnecting.
- [Activepieces](https://github.com/activepieces/activepieces) (MIT): following Facebook's paging to find every Page.

No code was copied from them. Postiz and PostFalcon are AGPL-licensed, and copying their code would put this app under the AGPL too, so only their ideas are reused. Facts about how each platform's API behaves come from the platforms' own documentation.

## Development

```bash
npm test
```

The tests run the whole app in demo mode and check every platform's API calls against a fake server, so they need no keys or network.

Code layout: `src/app.js` (web server and API), `src/scheduler.js` (publishes due posts and retries), `src/errors.js` (what each platform error means), `src/imageFit.js` (Instagram photo fitting), `src/platforms/` (one file per platform), `public/` (the web page).
