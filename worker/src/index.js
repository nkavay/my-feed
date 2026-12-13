// 내 피드 저장소 (Cloudflare Worker)
// - 저장한 링크, 카테고리, 구독 목록, 모아 둔 새 글(feed)을 KV에 보관한다.
// - 링크를 저장할 때 제목을 서버에서 가져온다 (유튜브, 인스타, 네이버 블로그, 일반 웹).
// - 매일 오전 6시(cron) 구독한 유튜브 채널과 블로그 RSS에서 새 글을 모은다.
// 모든 요청은 비밀 키(API_KEY)가 있어야 한다.

const ORIGINS = ['https://nkavay.github.io', 'http://localhost:8765'];
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const YT_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const YT_HEADERS = { 'User-Agent': YT_UA, 'Accept-Language': 'ko,en;q=0.8', Cookie: 'CONSENT=YES+1; SOCS=CAI' };
const DEFAULT_STATE = { cats: ['코디', '커리어', '기타'], links: [] };
const DEFAULT_SUBS = {
  settings: { hide_shorts: true, max_per_channel: 8, max_age_days: 30 },
  channels: [{ name: 'TED (예시)', url: 'https://www.youtube.com/@TED', category: '커리어' }],
};

/* ---------- 공통 ---------- */
const load = async (env, key, def) => (await env.DB.get(key, 'json')) ?? structuredClone(def);
const store = (env, key, val) => env.DB.put(key, JSON.stringify(val));

function cors(req) {
  const o = req.headers.get('Origin');
  return {
    'Access-Control-Allow-Origin': ORIGINS.includes(o) ? o : ORIGINS[0],
    'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization,Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}
const json = (req, data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...cors(req) } });
const text = (req, s, status = 200) =>
  new Response(s, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...cors(req) } });

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

async function get(url, opts = {}) {
  return fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'ko,en;q=0.8' }, signal: AbortSignal.timeout(8000), ...opts });
}
async function getText(url, opts) {
  const r = await get(url, opts);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return (await r.text()).slice(0, 600000);
}

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function decode(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) =>
      e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : +e.slice(1)) : ENT[e.toLowerCase()] ?? m);
}
const stripTags = s => decode(String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' ')).replace(/[ \t]+/g, ' ').trim();
/* ---------- 사진 ---------- */
// Cloudflare KV 무료 용량은 1GB. 사진만 크기가 있으니, 저장한 사진 크기를 더해 사용량으로 쓴다
const STORAGE_LIMIT = 1024 * 1024 * 1024;
const MAX_PHOTO = 5 * 1024 * 1024;
const usageOf = state => {
  const photos = state.links.filter(l => l.type === 'photo');
  return { bytes: photos.reduce((n, l) => n + (l.bytes || 0), 0), photos: photos.reduce((n, l) => n + (l.photos || []).length, 0), limit: STORAGE_LIMIT };
};
const delPhotos = (env, ids) => Promise.all((ids || []).map(id => env.DB.delete('img:' + id)));

const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

/* ---------- 링크 해석 (index.html의 parseUrl과 같은 규칙) ---------- */
function parseUrl(raw) {
  const m = String(raw || '').match(/https?:\/\/[^\s]+/);
  if (!m) return null;
  let u; try { u = new URL(m[0]); } catch (e) { return null; }
  const h = u.hostname.replace(/^www\.|^m\./, '');
  if (h.endsWith('instagram.com')) {
    const p = u.pathname.match(/\/(p|reel|reels|tv)\/([\w-]+)/);
    if (p) { const k = p[1] === 'reels' ? 'reel' : p[1]; return { type: 'ig', ref: `${k}/${p[2]}`, url: `https://www.instagram.com/${k}/${p[2]}/` }; }
  }
  if (h === 'youtu.be') return { type: 'yt', ref: u.pathname.slice(1).split('/')[0], url: u.href };
  if (h.endsWith('youtube.com')) {
    const v = u.searchParams.get('v') || (u.pathname.match(/\/(shorts|live|embed)\/([\w-]{6,})/) || [])[2];
    if (v) return { type: 'yt', ref: v, url: u.href };
  }
  return { type: 'web', ref: h, url: u.href };
}

/* ---------- 제목 가져오기 ---------- */
function metaContent(html, prop) {
  const a = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]*content=["']([^"']*)["']`, 'i'));
  const b = html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${prop}["']`, 'i'));
  return decode((a || b || [])[1] || '').trim();
}

async function fetchTitle(p) {
  try {
    if (p.type === 'yt') {
      const r = await get(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent('https://www.youtube.com/watch?v=' + p.ref)}`);
      return r.ok ? ((await r.json()).title || '') : '';
    }
    if (p.type === 'ig') {
      const html = await getText(`https://www.instagram.com/${p.ref}/embed/captioned/`);
      const user = stripTags((html.match(/class="CaptionUsername"[^>]*>([\s\S]*?)<\/a>/) || [])[1]);
      const cap = (html.match(/class="Caption"[^>]*>([\s\S]*?)<div class="CaptionComments/) || [])[1] || '';
      const body = stripTags(cap.replace(/<a[^>]*class="CaptionUsername"[\s\S]*?<\/a>/, ''));
      const first = (body.split('\n').map(s => s.trim()).find(Boolean) || '').slice(0, 80);
      return [user, first].filter(Boolean).join(' · ');
    }
    let url = p.url;
    // 네이버 블로그 PC 주소는 본문이 iframe이라 모바일 주소에서 제목을 읽는다
    const nb = url.match(/^https?:\/\/blog\.naver\.com\/([\w-]+)\/(\d+)/);
    if (nb) url = `https://m.blog.naver.com/${nb[1]}/${nb[2]}`;
    const html = await getText(url);
    return (metaContent(html, 'og:title') || stripTags((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1])).slice(0, 200);
  } catch (e) {
    return '';
  }
}

/* ---------- 구독: 유튜브 + RSS ---------- */
function parseXml(xml) {
  const blocks = xml.match(/<entry[\s>][\s\S]*?<\/entry>/g) || xml.match(/<item[\s>][\s\S]*?<\/item>/g) || [];
  const tag = (b, names) => {
    for (const n of names) {
      const m = b.match(new RegExp(`<${n}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${n}>`));
      if (m) return m[1];
    }
    return '';
  };
  return blocks.map(b => {
    const atomLink = (b.match(/<link[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["']/) || b.match(/<link[^>]*href=["']([^"']+)["']/) || [])[1];
    const link = decode(atomLink || tag(b, ['link', 'guid'])).trim();
    const desc = tag(b, ['media:description', 'description', 'summary', 'content:encoded', 'content']);
    const thumb = (b.match(/<media:thumbnail[^>]*url=["']([^"']+)["']/) || b.match(/<enclosure[^>]*url=["']([^"']+\.(?:jpe?g|png|webp|gif)[^"']*)["']/i) || decode(desc).match(/<img[^>]+src=["']([^"']+)["']/) || [])[1];
    const date = stripTags(tag(b, ['published', 'pubDate', 'updated', 'dc:date']));
    return {
      videoId: stripTags(tag(b, ['yt:videoId'])),
      title: stripTags(tag(b, ['title'])),
      link,
      published: isNaN(new Date(date)) ? new Date().toISOString() : new Date(date).toISOString(),
      thumb: thumb ? decode(thumb) : '',
      desc: stripTags(decode(desc)).replace(/\s+/g, ' ').slice(0, 200),
    };
  });
}

const isYouTube = url => /(^|\.)youtube\.com|youtu\.be/.test((() => { try { return new URL(url).hostname; } catch (e) { return ''; } })());

async function resolveChannelId(url) {
  const m = url.match(/\/channel\/(UC[\w-]{22})/);
  if (m) return m[1];
  if (url.startsWith('@')) url = 'https://www.youtube.com/' + url;
  const r = await get(url, { headers: YT_HEADERS });
  const html = await r.text();
  for (const re of [/<link rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/(UC[\w-]{22})"/, /feeds\/videos\.xml\?channel_id=(UC[\w-]{22})/, /(?:"|\\x22)externalId(?:"|\\x22):(?:"|\\x22)(UC[\w-]{22})/, /youtube\.com\/channel\/(UC[\w-]{22})/, /(?:"|\\x22)browseId(?:"|\\x22):(?:"|\\x22)(UC[\w-]{22})/]) {
    const x = html.match(re);
    if (x) return x[1];
  }
  throw new Error('채널 ID를 찾지 못했어요');
}

async function resolveFeedUrl(url) {
  const nb = url.match(/^https?:\/\/(?:m\.)?blog\.naver\.com\/(?:PostList\.naver\?blogId=)?([\w-]+)/);
  if (nb) return `https://rss.blog.naver.com/${nb[1]}.xml`;
  const body = await getText(url);
  if (/<(rss|feed)[\s>]/.test(body.slice(0, 2000))) return url;
  const alt = body.match(/<link[^>]+type=["']application\/(?:rss|atom)\+xml["'][^>]*>/i);
  const href = alt && (alt[0].match(/href=["']([^"']+)["']/) || [])[1];
  if (!href) throw new Error('RSS 주소를 찾지 못했어요');
  return new URL(decode(href), url).href;
}

async function refreshFeed(env) {
  const subs = await load(env, 'subs', DEFAULT_SUBS);
  const st = subs.settings || {};
  const per = +st.max_per_channel || 8;
  const cutoff = Date.now() - (+st.max_age_days || 30) * 864e5;
  const items = [], errors = [];
  let changed = false;

  for (const ch of subs.channels) {
    let name = ch.name || ch.url;
    try {
      let entries;
      if (isYouTube(ch.url) || ch.channel_id) {
        if (!ch.channel_id) { ch.channel_id = await resolveChannelId(ch.url); changed = true; }
        const cid = ch.channel_id;
        // 채널마다 쇼츠를 어떻게 받을지: no=일반 영상만, with=일반+쇼츠, only=쇼츠만
        // (옛 설정은 전체 스위치를 따른다)
        const mode = ['no', 'with', 'only'].includes(ch.shorts) ? ch.shorts : (st.hide_shorts === false ? 'with' : 'no');
        // 유튜브는 채널마다 목록을 나눠 둔다: UULF=일반 영상, UUSH=쇼츠, UULV=라이브.
        // 라이브 목록은 읽지 않으니 라이브(다시 보기 포함)는 오지 않는다.
        const lists = mode === 'only' ? ['UUSH'] : mode === 'with' ? ['UULF', 'UUSH'] : ['UULF'];
        let all = [], xml = null;
        for (const pre of lists) {
          try {
            const x = await getText(`https://www.youtube.com/feeds/videos.xml?playlist_id=${pre}${cid.slice(2)}`, { headers: YT_HEADERS });
            xml = xml || x;
            all.push(...parseXml(x).map(v => ({ ...v, short: pre === 'UUSH' || v.link.includes('/shorts/') })));
          } catch (e) {}
        }
        if (!xml) {
          // 목록을 못 읽는 채널: 전체 영상에서 주소로 쇼츠를 가린다 (이때는 라이브를 못 거른다)
          xml = await getText(`https://www.youtube.com/feeds/videos.xml?channel_id=${cid}`, { headers: YT_HEADERS });
          all = parseXml(xml).map(v => ({ ...v, short: v.link.includes('/shorts/') }))
            .filter(v => mode === 'with' || (mode === 'only' ? v.short : !v.short));
        }
        if (!ch.name) { const n = stripTags((xml.match(/<author>\s*<name>([\s\S]*?)<\/name>/) || [])[1]); if (n) { ch.name = name = n; changed = true; } }
        const ids = new Set();
        entries = all
          .filter(v => v.videoId && !ids.has(v.videoId) && ids.add(v.videoId))
          .sort((x, y) => new Date(y.published) - new Date(x.published))
          .map(v => ({ kind: 'yt', id: v.videoId, title: v.title, published: v.published, thumb: v.thumb || `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`, desc: v.desc, short: v.short }));
      } else {
        if (!ch.feed_url) { ch.feed_url = await resolveFeedUrl(ch.url); changed = true; }
        const xml = await getText(ch.feed_url);
        if (!ch.name) { const n = stripTags((xml.match(/<title[^>]*>([\s\S]*?)<\/title>/) || [])[1]); if (n) { ch.name = name = n; changed = true; } }
        entries = parseXml(xml)
          .filter(v => v.link)
          .map(v => ({ kind: 'post', id: v.link, url: v.link, title: v.title, published: v.published, thumb: v.thumb, desc: v.desc }));
      }
      const kept = entries.filter(v => new Date(v.published) >= cutoff).slice(0, per);
      kept.forEach(v => items.push({ ...v, channel: name, category: ch.category || '기타' }));
    } catch (e) {
      errors.push({ channel: name, error: String(e.message || e).slice(0, 200) });
    }
  }
  items.sort((a, b) => (a.published < b.published ? 1 : -1));
  const feed = { updated: new Date().toISOString(), items, errors };
  await store(env, 'feed', feed);
  if (changed) await store(env, 'subs', subs);
  return feed;
}

/* ---------- 요청 처리 ---------- */
async function readBody(req) {
  const ct = req.headers.get('Content-Type') || '';
  if (ct.includes('application/json')) return req.json().catch(() => ({}));
  if (ct.includes('form')) return Object.fromEntries(await req.formData());
  const t = await req.text();
  try { return JSON.parse(t); } catch (e) { return { text: t }; }
}

async function handle(req, env, ctx) {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  if (path === '/') return text(req, '내 피드 저장소');

  const auth = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  const photoUp = path === '/photos' && req.method === 'POST';
  const body = ['POST', 'PUT', 'PATCH'].includes(req.method) && !photoUp ? await readBody(req) : {};
  const key = auth || body.key || url.searchParams.get('key') || '';
  if (!env.API_KEY || !safeEqual(String(key), env.API_KEY)) return json(req, { error: '키가 맞지 않아요' }, 401);

  // 사진 올리기: 본문이 사진 파일 그대로. 링크로 묶기 전까지는 사용량에 안 잡힌다
  if (photoUp) {
    const type = req.headers.get('Content-Type') || '';
    if (!type.startsWith('image/')) return json(req, { error: '사진 파일이 아니에요' }, 400);
    const buf = await req.arrayBuffer();
    if (!buf.byteLength) return json(req, { error: '빈 파일이에요' }, 400);
    if (buf.byteLength > MAX_PHOTO) return json(req, { error: '사진이 너무 커요 (5MB까지)' }, 413);
    const pending = Number(url.searchParams.get('pending') || 0);
    const u = usageOf(await load(env, 'state', DEFAULT_STATE));
    if (u.bytes + pending + buf.byteLength > STORAGE_LIMIT) return json(req, { error: '저장 공간이 꽉 찼어요. 안 쓰는 사진을 지워 주세요', full: true, usage: u }, 507);
    const id = crypto.randomUUID();
    await env.DB.put('img:' + id, buf, { metadata: { type, size: buf.byteLength } });
    return json(req, { ok: true, id, size: buf.byteLength });
  }
  const im = path.match(/^\/(?:img|photos)\/([\w-]+)$/);
  if (im && req.method === 'GET') {
    const { value, metadata } = await env.DB.getWithMetadata('img:' + im[1], 'arrayBuffer');
    if (!value) return json(req, { error: '없는 사진이에요' }, 404);
    return new Response(value, { headers: { 'Content-Type': (metadata && metadata.type) || 'image/jpeg', 'Cache-Control': 'private, max-age=31536000, immutable', ...cors(req) } });
  }
  // 링크로 묶지 않고 그만둔 사진 지우기
  if (im && req.method === 'DELETE') {
    const state = await load(env, 'state', DEFAULT_STATE);
    if (state.links.some(l => (l.photos || []).includes(im[1]))) return json(req, { error: '북마크에 쓰는 사진이에요' }, 409);
    await delPhotos(env, [im[1]]);
    return json(req, { ok: true });
  }
  if (path === '/usage' && req.method === 'GET') return json(req, usageOf(await load(env, 'state', DEFAULT_STATE)));

  // 단축어용: 카테고리를 한 줄에 하나씩
  if (path === '/cats' && req.method === 'GET') return text(req, (await load(env, 'state', DEFAULT_STATE)).cats.join('\n'));

  if (path === '/state' && req.method === 'GET') {
    const [state, subs, feed] = await Promise.all([load(env, 'state', DEFAULT_STATE), load(env, 'subs', DEFAULT_SUBS), env.DB.get('feed', 'json')]);
    return json(req, { ...state, subs, feed: feed || { items: [], updated: null, errors: [] }, usage: usageOf(state) });
  }

  // 링크 저장 (앱, 단축어 공용)
  if (path === '/save' && req.method === 'POST' && body.type === 'photo') {
    const state = await load(env, 'state', DEFAULT_STATE);
    const photos = (Array.isArray(body.photos) ? body.photos : []).filter(x => x && /^[\w-]+$/.test(x.id)).slice(0, 20);
    if (!photos.length) return json(req, { error: '사진이 없어요' }, 400);
    let cat = String(body.cat || '').trim() || (state.cats.includes('기타') ? '기타' : state.cats[0] || '기타');
    if (!state.cats.includes(cat)) state.cats.push(cat);
    const id = newId();
    const link = { id, added: Date.now(), done: false, url: 'photo:' + id, type: 'photo', ref: '', photos: photos.map(x => x.id), ratio: Number(photos[0].ratio) || 1, bytes: photos.reduce((n, x) => n + (Number(x.size) || 0), 0), cat, title: String(body.title || '').trim(), memo: String(body.memo || '').trim() };
    state.links.push(link);
    await store(env, 'state', state);
    return json(req, { ok: true, link, usage: usageOf(state), message: '사진을 저장했어요' });
  }
  if (path === '/save' && req.method === 'POST') {
    const p = parseUrl(body.url || body.text || body.input);
    if (!p) return json(req, { error: '링크를 찾지 못했어요' }, 400);
    const state = await load(env, 'state', DEFAULT_STATE);
    const dup = state.links.find(l => l.url === p.url);
    if (dup) return json(req, { ok: true, dup: true, link: dup, message: '이미 저장한 링크예요' });
    let cat = String(body.cat || '').trim();
    if (!cat) cat = state.cats.includes('기타') ? '기타' : state.cats[0] || '기타';
    if (!state.cats.includes(cat)) state.cats.push(cat);
    const title = String(body.title || '').trim() || (await fetchTitle(p));
    const link = { id: newId(), added: Date.now(), done: false, url: p.url, type: p.type, ref: p.ref, cat, title, memo: String(body.memo || '').trim() };
    state.links.push(link);
    await store(env, 'state', state);
    return json(req, { ok: true, link, message: `저장했어요${title ? ': ' + title : ''}` });
  }

  const lm = path.match(/^\/links\/([\w-]+)$/);
  if (lm && (req.method === 'PATCH' || req.method === 'DELETE')) {
    const state = await load(env, 'state', DEFAULT_STATE);
    const i = state.links.findIndex(l => l.id === lm[1]);
    if (i < 0) return json(req, { error: '없는 링크예요' }, 404);
    if (req.method === 'DELETE') { const [gone] = state.links.splice(i, 1); if (gone.photos) await delPhotos(env, gone.photos); }
    else {
      const l = state.links[i];
      for (const k of ['cat', 'memo', 'title', 'done']) if (k in body) l[k] = body[k];
      if (body.url && body.url !== l.url && l.type !== 'photo') { const p = parseUrl(body.url); if (p) Object.assign(l, { url: p.url, type: p.type, ref: p.ref }); }
      if (l.cat && !state.cats.includes(l.cat)) state.cats.push(l.cat);
    }
    await store(env, 'state', state);
    return json(req, { ok: true, link: state.links[i] || null, usage: usageOf(state) });
  }

  if (path === '/cats' && req.method === 'PUT') {
    const state = await load(env, 'state', DEFAULT_STATE);
    if (Array.isArray(body.cats)) state.cats = [...new Set(body.cats.map(String).map(s => s.trim()).filter(Boolean))];
    await store(env, 'state', state);
    return json(req, { ok: true, cats: state.cats });
  }

  // 카테고리 이름 바꾸기: 링크, 구독, 모아 둔 새 글까지 함께 바꾼다
  if (path === '/cats/rename' && req.method === 'POST') {
    const from = String(body.from || '').trim(), to = String(body.to || '').trim();
    if (!from || !to) return json(req, { error: '이름이 비어 있어요' }, 400);
    const [state, subs, feed] = await Promise.all([load(env, 'state', DEFAULT_STATE), load(env, 'subs', DEFAULT_SUBS), env.DB.get('feed', 'json')]);
    if (state.cats.includes(to)) return json(req, { error: '같은 이름이 이미 있어요' }, 409);
    state.cats = state.cats.map(c => (c === from ? to : c));
    state.links.forEach(l => { if (l.cat === from) l.cat = to; });
    subs.channels.forEach(c => { if (c.category === from) c.category = to; });
    if (feed) feed.items.forEach(v => { if (v.category === from) v.category = to; });
    await Promise.all([store(env, 'state', state), store(env, 'subs', subs), feed ? store(env, 'feed', feed) : null]);
    return json(req, { ok: true, cats: state.cats });
  }

  // 휴대폰에 있던 링크나 백업 파일을 합치기
  if (path === '/import' && req.method === 'POST') {
    const state = await load(env, 'state', DEFAULT_STATE);
    const have = new Set(state.links.map(l => l.url));
    let n = 0;
    for (const l of Array.isArray(body.links) ? body.links : []) {
      if (!l || !l.url || have.has(l.url)) continue;
      const p = parseUrl(l.url); if (!p) continue;
      state.links.push({ id: l.id || newId(), added: l.added || Date.now(), done: !!l.done, url: p.url, type: p.type, ref: p.ref, cat: l.cat || '기타', title: l.title || '', memo: l.memo || '' });
      have.add(p.url); n++;
    }
    for (const c of Array.isArray(body.cats) ? body.cats : []) if (c && !state.cats.includes(c)) state.cats.push(c);
    for (const l of state.links) if (!state.cats.includes(l.cat)) state.cats.push(l.cat);
    await store(env, 'state', state);
    return json(req, { ok: true, added: n, cats: state.cats, links: state.links });
  }

  if (path === '/subs' && req.method === 'PUT') {
    const old = await load(env, 'subs', DEFAULT_SUBS);
    const keep = new Map(old.channels.map(c => [c.url, c]));
    const channels = (Array.isArray(body.channels) ? body.channels : []).filter(c => c && c.url).map(c => {
      const prev = keep.get(c.url) || {};
      return { name: String(c.name || prev.name || '').trim(), url: String(c.url).trim(), category: String(c.category || '기타'), ...(['no', 'with', 'only'].includes(c.shorts) && { shorts: c.shorts }), ...(prev.channel_id && { channel_id: prev.channel_id }), ...(prev.feed_url && { feed_url: prev.feed_url }), ...(c.channel_id && { channel_id: c.channel_id }) };
    });
    const subs = { settings: { ...old.settings, ...(body.settings || {}) }, channels };
    await store(env, 'subs', subs);
    const feed = await refreshFeed(env);
    return json(req, { ok: true, subs: await load(env, 'subs', DEFAULT_SUBS), feed });
  }

  if (path === '/refresh' && req.method === 'POST') return json(req, { ok: true, feed: await refreshFeed(env) });

  return json(req, { error: '없는 주소예요' }, 404);
}

export default {
  async fetch(req, env, ctx) {
    try { return await handle(req, env, ctx); } catch (e) { return json(req, { error: String(e.message || e) }, 500); }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(refreshFeed(env));
  },
};
