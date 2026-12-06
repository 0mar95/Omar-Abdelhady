const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const NOTES = {
  youtube: 'Needs a video and a title',
  tiktok: 'Needs a video',
  instagram: 'Needs a photo or video',
  facebook: 'Text, link, photo or video',
};
const STATUS_LABEL = { pending: 'Scheduled', publishing: 'Publishing…', published: 'Published', retrying: 'Will retry', failed: 'Failed' };

let status = null;
let posts = [];
let tab = 'upcoming';

async function api(url, opts = {}) {
  const res = await fetch(url, opts);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}
const send = (url, method, json) => api(url, { method, headers: { 'Content-Type': 'application/json' }, body: json && JSON.stringify(json) });

function flash(msg, bad = false) {
  const el = $('#flash');
  el.textContent = msg;
  el.className = `flash${bad ? ' bad' : ''}`;
  el.hidden = false;
  clearTimeout(flash.t);
  flash.t = setTimeout(() => { el.hidden = true; }, bad ? 12000 : 5000);
}

// Local time <-> <input type=datetime-local>
const toLocalInput = (d) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
const fromLocalInput = (v) => new Date(v);
const fmtWhen = (iso) => new Date(iso).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const fmtSize = (b) => (b > 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${(b / 1e6).toFixed(1)} MB`);

// ---------------------------------------------------------------- Accounts
function renderAccounts() {
  const names = { youtube: 'YouTube', tiktok: 'TikTok', meta: 'Facebook & Instagram' };
  $('#accounts').innerHTML = status.providers.map((p) => {
    const a = p.account;
    let detail = !p.configured ? 'API keys not set up yet (see README)' : 'Not connected';
    let extra = '';
    if (a) {
      detail = esc(a.name);
      if (p.id === 'meta') {
        const page = a.pages.find((x) => x.id === a.pageId);
        detail += page?.instagram ? ` · Instagram @${esc(page.instagram)}` : ' · <em>no Instagram linked to this Page</em>';
        if (a.pages.length > 1) {
          extra = `<select data-page aria-label="Facebook Page">${a.pages.map((x) => `<option value="${esc(x.id)}" ${x.id === a.pageId ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select>`;
        } else if (page) detail += ` · Page: ${esc(page.name)}`;
      }
    }
    const button = a
      ? `<button class="small" data-disconnect="${p.id}">Disconnect</button>`
      : (p.configured ? `<a class="button small primary" href="/oauth/${p.id}/start">Connect</a>` : '<button class="small" disabled>Connect</button>');
    return `<li><div class="who"><strong>${names[p.id]}</strong><span>${detail}</span></div>${extra}${button}</li>`;
  }).join('');
}

$('#accounts').addEventListener('click', async (e) => {
  const id = e.target.dataset.disconnect;
  if (!id || !confirm('Disconnect this account? Scheduled posts for it will fail until you reconnect.')) return;
  await send(`/api/accounts/${id}/disconnect`, 'POST');
  await refresh();
});
$('#accounts').addEventListener('change', async (e) => {
  if (!e.target.matches('[data-page]')) return;
  try { await send('/api/accounts/meta/page', 'POST', { pageId: e.target.value }); } catch (err) { flash(err.message, true); }
  await refresh();
});

// ---------------------------------------------------------------- Composer
const form = $('#compose');
let mediaFile = null;

function renderPlatformPicks() {
  const checked = new Set([...form.querySelectorAll('[name=platform]:checked')].map((i) => i.value));
  $('#platform-picks').innerHTML = status.platforms.map((p) => `
    <label class="chip" title="${p.ready ? NOTES[p.id] : 'Connect it under Accounts first'}">
      <input type="checkbox" name="platform" value="${p.id}" ${p.ready ? '' : 'disabled'} ${p.ready && checked.has(p.id) ? 'checked' : ''}>
      ${esc(p.name)}
    </label>`).join('');
  updateComposer();
}

const selected = () => [...form.querySelectorAll('[name=platform]:checked')].map((i) => i.value);
const mediaKind = () => (mediaFile ? (mediaFile.type.startsWith('video/') ? 'video' : 'image') : null);

function problems() {
  const out = [];
  const plats = selected();
  const kind = mediaKind();
  const caption = form.caption.value;
  if (!plats.length) out.push('Choose at least one platform.');
  for (const id of plats) {
    const p = status.platforms.find((x) => x.id === id);
    if (p.needs === 'video' && kind !== 'video') out.push(`${p.name} needs a video.`);
    if (p.needs === 'media' && !kind) out.push(`${p.name} needs a photo or video.`);
    if (p.needs === 'anything' && !kind && !caption.trim() && !form.link.value.trim()) out.push(`${p.name} needs some text, a link or media.`);
    if (caption.length > p.captionLimit) out.push(`Caption is too long for ${p.name} (max ${p.captionLimit}).`);
  }
  if (plats.includes('youtube') && !form.title.value.trim()) out.push('Add a YouTube title.');
  if (plats.includes('instagram') && kind === 'image' && mediaFile.type !== 'image/jpeg') out.push('Instagram only accepts JPEG photos.');
  return out;
}

function updateComposer() {
  const plats = selected();
  for (const el of form.querySelectorAll('[data-for]')) el.hidden = !plats.includes(el.dataset.for);
  const limits = plats.map((id) => status.platforms.find((p) => p.id === id).captionLimit);
  const limit = limits.length ? Math.min(...limits) : null;
  const n = form.caption.value.length;
  $('#caption-count').textContent = limit ? `${n} / ${limit}` : '';
  $('#caption-count').style.color = limit && n > limit ? 'var(--bad)' : '';
}

form.addEventListener('input', () => { updateComposer(); $('#problems').hidden = true; });

function setMedia(file) {
  mediaFile = file || null;
  const preview = $('#preview');
  $('#drop-empty').hidden = Boolean(file);
  preview.hidden = !file;
  $('#media').hidden = Boolean(file);
  if (!file) { preview.innerHTML = ''; $('#media').value = ''; return; }
  const url = URL.createObjectURL(file);
  const thumb = file.type.startsWith('video/') ? `<video src="${url}" muted></video>` : `<img src="${url}" alt="">`;
  preview.innerHTML = `${thumb}<div><strong>${esc(file.name)}</strong><br><small>${fmtSize(file.size)}</small></div><button type="button" class="small" id="remove-media">Remove</button>`;
  $('#remove-media').onclick = () => setMedia(null);
  updateComposer();
}
$('#media').addEventListener('change', (e) => setMedia(e.target.files[0]));
const drop = $('#drop');
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); if (e.dataTransfer.files[0]) setMedia(e.dataTransfer.files[0]); });

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const now = e.submitter?.dataset.mode === 'now';
  const issues = problems();
  const when = now ? new Date() : fromLocalInput(form.when.value);
  if (!now && (Number.isNaN(when.getTime()))) issues.push('Pick a date and time.');
  else if (!now && when < Date.now() - 60000) issues.push('That time is in the past. Use "Post now" instead.');
  if (issues.length) { $('#problems').textContent = issues.join(' '); $('#problems').hidden = false; return; }

  const fd = new FormData();
  fd.append('platforms', JSON.stringify(selected()));
  fd.append('caption', form.caption.value);
  fd.append('title', form.title.value);
  fd.append('link', form.link.value);
  fd.append('scheduledAt', when.toISOString());
  fd.append('options', JSON.stringify({ youtubePrivacy: form.youtubePrivacy.value, tiktokPrivacy: form.tiktokPrivacy.value }));
  if (mediaFile) fd.append('media', mediaFile);

  const buttons = form.querySelectorAll('button');
  buttons.forEach((b) => { b.disabled = true; });
  try {
    await api('/api/posts', { method: 'POST', body: fd });
    flash(now ? 'Publishing now…' : `Scheduled for ${fmtWhen(when.toISOString())}.`);
    form.caption.value = ''; form.title.value = ''; form.link.value = '';
    setMedia(null);
    resetWhen();
    tab = 'upcoming';
    await refresh();
  } catch (err) {
    $('#problems').textContent = err.message; $('#problems').hidden = false;
  } finally {
    buttons.forEach((b) => { b.disabled = false; });
  }
});

function resetWhen() {
  const d = new Date(Date.now() + 60 * 60000);
  d.setMinutes(0, 0, 0);
  form.when.value = toLocalInput(d);
  form.when.min = toLocalInput(new Date());
}

// ---------------------------------------------------------------- Queue
function bucket(post) {
  const s = Object.values(post.targets).map((t) => t.status);
  if (s.some((x) => x === 'failed' || x === 'retrying')) return 'problems';
  if (s.every((x) => x === 'published')) return 'done';
  return 'upcoming';
}

function renderQueue() {
  for (const b of document.querySelectorAll('[data-tab]')) {
    const count = posts.filter((p) => bucket(p) === b.dataset.tab).length;
    b.setAttribute('aria-selected', b.dataset.tab === tab);
    b.textContent = `${b.dataset.tab === 'upcoming' ? 'Upcoming' : b.dataset.tab === 'done' ? 'Published' : 'Problems'}${count ? ` (${count})` : ''}`;
  }
  let list = posts.filter((p) => bucket(p) === tab);
  if (tab !== 'upcoming') list = list.reverse();
  if (!list.length) {
    $('#queue').innerHTML = `<li class="empty">${{ upcoming: 'Nothing scheduled yet.', done: 'Nothing published yet.', problems: 'No problems. 🎉' }[tab]}</li>`;
    return;
  }
  const platformName = (id) => status.platforms.find((p) => p.id === id)?.name || id;
  $('#queue').innerHTML = list.map((post) => {
    const m = post.media;
    const thumb = !m ? '<div class="noimg">text</div>'
      : m.kind === 'image' ? `<img src="${esc(m.url)}" alt="" loading="lazy">` : `<video src="${esc(m.url)}#t=0.5" muted preload="metadata"></video>`;
    const targets = Object.entries(post.targets);
    const chips = targets.map(([id, t]) => {
      const label = `${platformName(id)}: ${STATUS_LABEL[t.status]}`;
      return `<span class="status ${t.status}">${t.url ? `<a href="${esc(t.url)}" target="_blank" rel="noopener">${esc(label)} ↗</a>` : esc(label)}</span>`;
    }).join('');
    const errors = targets.filter(([, t]) => t.error).map(([id, t]) =>
      `<li>${esc(platformName(id))}: ${esc(t.error)}${t.status === 'retrying' ? ` (retrying ${fmtWhen(t.nextAttemptAt)})` : ''}</li>`).join('');
    const notes = targets.filter(([, t]) => t.note).map(([id, t]) => `${esc(platformName(id))}: ${esc(t.note)}`).join(' · ');
    const allPending = targets.every(([, t]) => t.status === 'pending');
    const busy = targets.some(([, t]) => t.status === 'publishing');
    const hasFailed = targets.some(([, t]) => t.status === 'failed' || t.status === 'retrying');
    const actions = [
      allPending && `<button data-act="now">Post now</button>`,
      allPending && `<button data-act="edit">Edit</button>`,
      hasFailed && `<button data-act="retry">Retry failed</button>`,
      !busy && `<button data-act="delete">${allPending ? 'Cancel' : 'Remove'}</button>`,
    ].filter(Boolean).join('');
    return `<li class="post" data-id="${post.id}">
      <div class="post-top">${thumb}<div class="post-text">
        <div class="post-when">${fmtWhen(post.scheduledAt)}</div>
        ${post.title ? `<strong>${esc(post.title)}</strong>` : ''}
        <p class="post-caption">${esc(post.caption) || '<small>(no caption)</small>'}</p>
      </div></div>
      <div class="statuses">${chips}</div>
      ${errors ? `<ul class="errors">${errors}</ul>` : ''}
      ${notes ? `<p class="notes">${notes}</p>` : ''}
      ${actions ? `<div class="actions">${actions}</div>` : ''}
    </li>`;
  }).join('');
}

document.querySelector('.tabs').addEventListener('click', (e) => {
  if (!e.target.dataset.tab) return;
  tab = e.target.dataset.tab;
  renderQueue();
});

$('#queue').addEventListener('click', async (e) => {
  const act = e.target.dataset.act;
  if (!act) return;
  const id = e.target.closest('.post').dataset.id;
  const post = posts.find((p) => p.id === id);
  try {
    if (act === 'now') { await send(`/api/posts/${id}/publish-now`, 'POST'); flash('Publishing now…'); }
    if (act === 'retry') { await send(`/api/posts/${id}/retry`, 'POST'); flash('Trying again…'); }
    if (act === 'delete') {
      if (!confirm(bucket(post) === 'done' ? 'Remove this post from the list? (It stays on the platforms.)' : 'Cancel this post?')) return;
      await send(`/api/posts/${id}`, 'DELETE');
    }
    if (act === 'edit') return openEditor(post);
    await refresh();
  } catch (err) { flash(err.message, true); }
});

function openEditor(post) {
  const dlg = $('#edit-dialog');
  const f = $('#edit-form');
  f.title.value = post.title || '';
  f.title.closest('.field').hidden = !post.targets.youtube;
  f.caption.value = post.caption;
  f.when.value = toLocalInput(new Date(post.scheduledAt));
  const err = f.querySelector('.problems');
  err.hidden = true;
  f.onsubmit = async (e) => {
    if (e.submitter?.value !== 'save') return;
    e.preventDefault();
    try {
      await send(`/api/posts/${post.id}`, 'PATCH', { title: f.title.value, caption: f.caption.value, scheduledAt: fromLocalInput(f.when.value).toISOString() });
      dlg.close();
      flash('Saved.');
      await refresh();
    } catch (ex) { err.textContent = ex.message; err.hidden = false; }
  };
  dlg.showModal();
}

// ---------------------------------------------------------------- Boot
async function refresh() {
  [status, posts] = await Promise.all([api('/api/status'), api('/api/posts')]);
  $('#dry-run').hidden = !status.dryRun;
  renderAccounts();
  renderPlatformPicks();
  renderQueue();
}

const params = new URLSearchParams(location.search);
if (params.get('connected')) flash('Account connected.');
if (params.get('error')) flash(params.get('error'), true);
if (params.size) history.replaceState(null, '', '/');

resetWhen();
refresh().catch((e) => flash(e.message, true));
setInterval(() => { if (!document.hidden && !$('#edit-dialog').open) refresh().catch(() => {}); }, 10000);
