/* 声波 · 音乐播放器 主逻辑 */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const AUDIO_EXTS = new Set(['mp3', 'flac', 'm4a', 'aac', 'ogg', 'wav', 'wma', 'opus', 'aiff', 'aif', 'alac', 'mp2']);
const CFG_KEY = 'sonic_player_cfg_v1';
const FAV_KEY = 'sonic_player_favs_v1';
const PL_KEY = 'sonic_player_playlists_v1';
const QUEUE_KEY = 'sonic_player_queue_v1';

/* ---------- 工具 ---------- */
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtTime = s => {
  if (!isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60), sec = Math.floor(s % 60);
  return m + ':' + String(sec).padStart(2, '0');
};
const fmtSize = b => {
  if (!b && b !== 0) return '';
  if (b < 1024) return b + ' B';
  if (b < 1048576) return (b / 1024).toFixed(0) + ' KB';
  return (b / 1048576).toFixed(1) + ' MB';
};
const extOf = name => (name.split('.').pop() || '').toLowerCase();
// AList 的 fs/list 返回项通常不含 path 字段，必须自行用「当前目录 + 文件名」拼出绝对路径
const joinPath = (dir, name) => {
  const base = (dir || '/').replace(/\/+$/, '');
  return (base || '') + '/' + String(name).replace(/^\/+/, '');
};
let seq = 0;
const uid = () => 't' + (++seq) + '_' + Date.now().toString(36);

function parseName(name) {
  if (!cfg.parseNames) return { title: name, artist: '未知歌手' };
  const base = name.replace(/\.[^.]+$/, '');
  const parts = base.split(/\s+[-–—]\s+/);
  if (parts.length >= 2) return { title: parts.slice(1).join(' - ').trim(), artist: parts[0].trim() };
  return { title: base, artist: '未知歌手' };
}

let toastTimer;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

/* ---------- 状态 ---------- */
function loadJSON(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
}
const cfg = Object.assign({
  server: '', token: '', path: '/', volume: 80, repeat: 'all',
  parseNames: true, autoLrc: true,
  lmsHost: '', lmsPlayer: '', lmsVolume: 60
}, loadJSON(CFG_KEY, {}));
const saveCfg = () => localStorage.setItem(CFG_KEY, JSON.stringify(cfg));

let favorites = new Set(loadJSON(FAV_KEY, []));
const saveFavs = () => localStorage.setItem(FAV_KEY, JSON.stringify([...favorites]));

/* ---------- 歌单（可持久化） ----------
 * 歌单 = [{ id, name, created, tracks: [曲目快照] }]
 * 曲目快照只存可序列化的元数据（不含 File 对象）。
 * 云端曲目恢复时按下一次连接的 path 刷新 sign（sign 有时效）。
 * 本地曲目的 File 无法跨会话保存，恢复后标记为 fileMissing，需重新导入。
 */
let playlists = loadJSON(PL_KEY, []);
const savePlaylists = () => localStorage.setItem(PL_KEY, JSON.stringify(playlists));
const plId = () => 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

// track -> 可序列化快照
function snapshotTrack(t) {
  return {
    id: t.id, name: t.name, title: t.title, artist: t.artist,
    source: t.source, path: t.path || '', size: t.size || 0,
    sign: t.sign || '', lrcPath: t.lrcPath || ''
  };
}

// 快照 -> 可用 track；云端优先刷新 sign，本地尝试找回已导入的 File
function hydrateTrack(s) {
  if (s.source === 'alist') {
    // 用 path 在当前已加载的 Alist 目录里找最新项，刷新 sign
    const fresh = alist.items.find(i => !i.is_dir && (i.path || joinPath(alist.path, i.name)) === s.path);
    if (fresh) return makeAlistTrack(fresh);
    return { ...s }; // 离线时保留快照，sign 可能过期，播放时提示重连
  }
  // 本地：尝试在已导入文件里按 id 找回 File
  const found = localTracks.find(t => t.id === s.id);
  return found ? { ...found } : { ...s, fileMissing: true };
}

const alist = { connected: false, path: '/', items: [], history: [], user: '', pass: '' };
let localTracks = [];
let localAllFiles = [];
let queue = [];
let currentId = null;
let shuffle = false;
let repeat = cfg.repeat;
let searchTerm = '';
let currentView = 'alist';
let lyrics = [], lyricIdx = -1;
let currentObjectUrl = null;
let seeking = false;
let lmsPlayers = [];   // 自动发现的达菲播放器列表

const audio = $('#audio');
audio.volume = cfg.volume / 100;

/* ---------- 曲目 ---------- */
function makeAlistTrack(item) {
  const p = parseName(item.name);
  // 优先用接口返回的绝对路径，缺失时用当前目录 + 文件名拼接
  const path = item.path || joinPath(alist.path, item.name);
  return {
    id: 'a:' + path, name: item.name, title: p.title, artist: p.artist,
    source: 'alist', path, size: item.size, sign: item.sign || '',
    lrcPath: path.replace(/\.[^.]+$/, '.lrc')
  };
}
function makeLocalTrack(file) {
  const p = parseName(file.name);
  return {
    id: 'l:' + file.name + ':' + file.size + ':' + file.lastModified,
    name: file.name, title: p.title, artist: p.artist,
    source: 'local', size: file.size, file
  };
}
const getTrack = id => {
  const direct = queue.find(t => t.id === id) ||
    localTracks.find(t => t.id === id) ||
    alist.items.filter(i => !i.is_dir).map(makeAlistTrack).find(t => t.id === id);
  if (direct) return direct;
  for (const p of playlists) {
    const s = p.tracks.find(s => s.id === id);
    if (s) return hydrateTrack(s);
  }
  return null;
};

// 当前正在查看的歌单 id（进入某个歌单时设置，返回歌单列表时清空）
let activePlaylistId = null;

function currentViewTracks(view = currentView) {
  if (view === 'alist') return alist.items.filter(i => !i.is_dir && AUDIO_EXTS.has(extOf(i.name))).map(makeAlistTrack);
  if (view === 'local') return localTracks;
  if (view === 'favorites') return [...favorites].map(getTrack).filter(Boolean);
  if (view === 'queue') return queue.slice();
  if (view === 'playlists' && activePlaylistId) {
    const p = playlists.find(x => x.id === activePlaylistId);
    return p ? p.tracks.map(hydrateTrack) : [];
  }
  return [];
}

function trackRow(t, i) {
  const fav = favorites.has(t.id);
  const playing = t.id === currentId;
  const inPlDetail = currentView === 'playlists' && !!activePlaylistId;
  const missing = t.fileMissing ? ' track-missing' : '';
  return `<div class="track-row ${playing ? 'playing' : ''}${missing}" data-id="${esc(t.id)}">
    <span class="track-num">${playing ? '♪' : String(i + 1).padStart(2, '0')}</span>
    <div class="track-cover">♫</div>
    <div class="track-info">
      <div class="track-name">${esc(t.title)}${t.fileMissing ? ' <span class="track-badge">需重新导入</span>' : ''}</div>
      <div class="track-sub">${esc(t.artist)}${t.size ? ' · ' + fmtSize(t.size) : ''}</div>
    </div>
    <span class="track-badge">${t.source === 'alist' ? '云端' : '本地'}</span>
    ${t.source === 'alist' ? `<button class="track-cast" data-cast="${esc(t.id)}" title="推送到达菲">📡</button>` : ''}
    ${inPlDetail
      ? `<button class="track-remove" data-plremove="${esc(t.id)}" title="从此歌单移除">✕</button>`
      : `<button class="track-add" data-addto="${esc(t.id)}" title="加入歌单">＋</button>`}
    <button class="track-fav ${fav ? 'on' : ''}" data-fav="${esc(t.id)}" title="收藏">${fav ? '♥' : '♡'}</button>
  </div>`;
}

function renderList(el, tracks, emptyText) {
  const q = searchTerm.trim().toLowerCase();
  const list = q ? tracks.filter(t => (t.title + t.artist + t.name).toLowerCase().includes(q)) : tracks;
  el.innerHTML = list.length
    ? list.map(trackRow).join('')
    : `<div class="empty"><span class="big">♫</span>${esc(emptyText)}</div>`;
}

/* ---------- 播放引擎 ---------- */
function alistStreamUrl(t) {
  const base = cfg.server.replace(/\/+$/, '');
  const p = t.path.replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/');
  let src = base + '/d/' + p;
  if (t.sign) src += '?sign=' + encodeURIComponent(t.sign);
  const proxy = new URL('./__alist_proxy__', location.href);
  proxy.searchParams.set('src', src);
  proxy.searchParams.set('token', cfg.token);
  return proxy.toString();
}

function releaseUrl() {
  if (currentObjectUrl) { URL.revokeObjectURL(currentObjectUrl); currentObjectUrl = null; }
}

async function resolveUrl(t) {
  if (t.source === 'local') {
    if (!t.file || t.fileMissing) throw new Error('本地歌曲需重新导入文件后才能播放');
    return URL.createObjectURL(t.file);
  }
  if (navigator.serviceWorker && navigator.serviceWorker.controller) return alistStreamUrl(t);
  // 无 SW 控制时回退：带令牌拉取为 Blob
  const base = cfg.server.replace(/\/+$/, '');
  const p = t.path.replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/');
  let src = base + '/d/' + p;
  if (t.sign) src += '?sign=' + encodeURIComponent(t.sign);
  const headers = cfg.token ? { Authorization: cfg.token } : {};
  const resp = await fetch(src, { headers });
  if (!resp.ok) throw new Error('读取云端文件失败 HTTP ' + resp.status);
  return URL.createObjectURL(await resp.blob());
}

async function playTrack(t) {
  if (!t) return;
  currentId = t.id;
  saveQueue();
  try {
    const url = await resolveUrl(t);
    releaseUrl();
    if (url.startsWith('blob:')) currentObjectUrl = url;
    audio.src = url;
    audio.load();
    await audio.play();
    loadLyrics(t);
    refreshAll();
  } catch (err) {
    toast('播放失败：' + err.message);
  }
}

const saveQueue = () => localStorage.setItem(QUEUE_KEY, JSON.stringify({ tracks: queue.map(snapshotTrack), currentId }));

function playFromList(list, t) {
  queue = list.slice();
  saveQueue();
  playTrack(t);
}

function nextTrack(auto = false) {
  if (!queue.length) return;
  if (auto && repeat === 'one') { audio.currentTime = 0; audio.play(); return; }
  let i = queue.findIndex(t => t.id === currentId);
  if (shuffle) i = Math.floor(Math.random() * queue.length);
  else {
    i++;
    if (i >= queue.length) {
      if (auto && repeat === 'off') { audio.pause(); updatePlayerUI(); return; }
      i = 0;
    }
  }
  playTrack(queue[i]);
}

function prevTrack() {
  if (!queue.length) return;
  let i = queue.findIndex(t => t.id === currentId);
  i = (i <= 0 ? queue.length - 1 : i - 1);
  playTrack(queue[i]);
}

function togglePlay() {
  if (!audio.src) {
    const list = currentViewTracks();
    if (list.length) playFromList(list, list[0]);
    return;
  }
  if (audio.paused) audio.play().catch(() => toast('无法播放，请检查音频地址'));
  else audio.pause();
}

audio.addEventListener('play', updatePlayerUI);
audio.addEventListener('pause', updatePlayerUI);
audio.addEventListener('loadedmetadata', () => { updatePlayerUI(); renderListViews(); });
audio.addEventListener('ended', () => nextTrack(true));
audio.addEventListener('error', () => { if (audio.src) toast('音频加载失败，请检查 Alist 令牌或文件地址'); });
audio.addEventListener('timeupdate', () => {
  const dur = audio.duration || 0;
  if (!seeking) {
    const v = dur ? Math.round(audio.currentTime / dur * 1000) : 0;
    $('#seek').value = v; $('#seek2').value = v;
    $('#timeCur').textContent = fmtTime(audio.currentTime);
    $('#timeCur2').textContent = fmtTime(audio.currentTime);
  }
  syncLyrics(audio.currentTime);
});

/* ---------- 歌词 ---------- */
function parseLrc(text) {
  const out = [];
  text.split(/\r?\n/).forEach(line => {
    const m = line.match(/\[(\d{1,2}):(\d{1,2}(?:\.\d{1,3})?)\](.*)/);
    if (m) out.push({ t: +m[1] * 60 + parseFloat(m[2]), text: m[3].trim() });
  });
  return out.sort((a, b) => a.t - b.t);
}

async function loadLyrics(t) {
  lyrics = []; lyricIdx = -1;
  if (!cfg.autoLrc) { renderLyrics(); return; }
  try {
    let text = '';
    if (t.source === 'alist') {
      const lrcPath = t.lrcPath;
      const base = cfg.server.replace(/\/+$/, '');
      const p = lrcPath.replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/');
      const resp = await fetch(base + '/d/' + p, { headers: cfg.token ? { Authorization: cfg.token } : {} });
      if (resp.ok) text = await resp.text();
    } else {
      const f = localAllFiles.find(x => x.name.toLowerCase() === t.name.replace(/\.[^.]+$/, '').toLowerCase() + '.lrc');
      if (f) text = await f.text();
    }
    lyrics = parseLrc(text);
  } catch { /* 歌词失败不影响播放 */ }
  renderLyrics();
}

function renderLyrics() {
  $('#fpLyrics').innerHTML = lyrics.length
    ? lyrics.map((l, i) => `<p class="lyric-line ${i === lyricIdx ? 'active' : ''}" data-i="${i}">${esc(l.text) || '♪'}</p>`).join('')
    : '<p class="lyric-line">♪ 暂无歌词</p>';
}
function syncLyrics(time) {
  if (!lyrics.length) return;
  let idx = -1;
  for (let i = 0; i < lyrics.length; i++) { if (lyrics[i].t <= time + 0.15) idx = i; else break; }
  if (idx !== lyricIdx) {
    lyricIdx = idx;
    $$('#fpLyrics .lyric-line').forEach((el, i) => {
      el.classList.toggle('active', i === idx);
      if (i === idx) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });
  }
}

/* ---------- 渲染 ---------- */
function renderAlist() {
  const parts = alist.path.split('/').filter(Boolean);
  let html = `<button data-path="/">☁ 根目录</button>`;
  let acc = '';
  parts.forEach(p => {
    acc += '/' + p;
    html += `<span class="sep">›</span><button data-path="${esc(acc)}">${esc(p)}</button>`;
  });
  $('#breadcrumb').innerHTML = html;

  const folders = alist.items.filter(i => i.is_dir);
  $('#alistFolders').innerHTML = folders.map(f =>
    `<div class="folder" data-path="${esc(f.path || joinPath(alist.path, f.name))}"><span class="folder-ico">▣</span><span class="folder-name">${esc(f.name)}</span></div>`
  ).join('');

  const tracks = alist.items.filter(i => !i.is_dir && AUDIO_EXTS.has(extOf(i.name))).map(makeAlistTrack);
  $('#alistCount').textContent = `${folders.length} 个文件夹 · ${tracks.length} 首歌曲`;
  renderList($('#alistTracks'), tracks, '当前目录没有音频文件');
}
function renderLocal() {
  $('#localCount').textContent = `共 ${localTracks.length} 首歌曲`;
  renderList($('#localTracks'), localTracks, '还没有导入本地音乐，拖拽或选择文件开始');
}
function renderFavorites() {
  const list = [...favorites].map(getTrack).filter(Boolean);
  $('#favCount').textContent = `共 ${list.length} 首收藏`;
  renderList($('#favTracks'), list, '还没有收藏歌曲，点击歌曲右侧的 ♡ 收藏');
}
function renderQueue() {
  $('#queueCount').textContent = `共 ${queue.length} 首歌曲`;
  renderList($('#queueTracks'), queue, '播放队列为空');
}

function renderPlaylists() {
  const home = $('#plHome'), detail = $('#plDetail');
  if (!activePlaylistId) {
    home.classList.remove('hidden'); detail.classList.add('hidden');
    $('#plCount').textContent = `共 ${playlists.length} 个歌单`;
    $('#plGrid').innerHTML = playlists.length
      ? playlists.map(p => {
          const cloud = p.tracks.filter(s => s.source === 'alist').length;
          const local = p.tracks.length - cloud;
          return `<div class="pl-card" data-plid="${esc(p.id)}">
            <div class="pl-card-ico">▤</div>
            <div class="pl-card-name">${esc(p.name)}</div>
            <div class="pl-card-meta">${p.tracks.length} 首 · 云端 ${cloud}${local ? ' · 本地 ' + local : ''}</div>
          </div>`;
        }).join('')
      : `<div class="empty"><span class="big">▤</span>还没有歌单，点右上角「新建歌单」开始</div>`;
    return;
  }
  const p = playlists.find(x => x.id === activePlaylistId);
  if (!p) { activePlaylistId = null; renderPlaylists(); return; }
  home.classList.add('hidden'); detail.classList.remove('hidden');
  $('#plDetailName').textContent = p.name;
  const tracks = p.tracks.map(hydrateTrack);
  renderList($('#plTracks'), tracks, '这个歌单还没有歌曲，去其他列表点歌曲右侧的 ＋ 加入');
}

function renderListViews() {
  if (currentView === 'alist') renderAlist();
  else if (currentView === 'local') renderLocal();
  else if (currentView === 'favorites') renderFavorites();
  else if (currentView === 'queue') renderQueue();
  else if (currentView === 'playlists') renderPlaylists();
}

function updatePlayerUI() {
  const t = getTrack(currentId);
  const title = t ? t.title : '未在播放';
  const artist = t ? t.artist : '选择一首歌曲开始';
  $('#pbTitle').textContent = title;
  $('#pbArtist').textContent = artist;
  $('#fpTitle').textContent = title;
  $('#fpArtist').textContent = artist;
  const playIcon = audio.paused ? '▶' : '❚❚';
  $('#btnPlay').textContent = playIcon; $('#btnPlay2').textContent = playIcon;
  const fav = t && favorites.has(t.id);
  ['#btnFav', '#btnFav2'].forEach(s => {
    $(s).classList.toggle('on', !!fav);
    $(s).textContent = fav ? '♥' : '♡';
  });
  ['#btnShuffle', '#btnShuffle2'].forEach(s => $(s).classList.toggle('on', shuffle));
  ['#btnRepeat', '#btnRepeat2'].forEach(s => $(s).classList.toggle('on', repeat !== 'off'));
  $('#timeDur').textContent = fmtTime(audio.duration);
  $('#timeDur2').textContent = fmtTime(audio.duration);
}
function refreshAll() { renderListViews(); updatePlayerUI(); }

/* ---------- Alist API ---------- */
async function api(path, body) {
  const base = cfg.server.replace(/\/+$/, '');
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.token) headers.Authorization = cfg.token;
  const resp = await fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) });
  let json;
  try { json = await resp.json(); } catch { throw new Error('服务返回异常（HTTP ' + resp.status + '）'); }
  if (json.code !== 200) throw new Error(json.message || '请求失败');
  return json.data;
}

/* ---------- 达菲 / LMS 推流 ---------- */
// 达菲内置 LMS，通过 JSON-RPC 控制。
// 关键：手机 App 里 Capacitor 会把全局 fetch 代理成原生 HTTP（CapacitorHttp），
// 无 CORS 限制且能读到响应；网页版则用 no-cors 直连下发命令，读响应走 SW 代理兜底。
function lmsBase() {
  let h = (cfg.lmsHost || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(h)) h = 'http://' + h;
  return h + '/jsonrpc.js';
}

// 是否运行在 Capacitor 原生 App 内
function isNativeApp() {
  return !!(window.Capacitor && typeof window.Capacitor.isNativePlatform === 'function' && window.Capacitor.isNativePlatform());
}

// 解析 LMS 响应：兼容 data 为字符串或对象，返回完整 JSON（含 result）或 null
function parseLmsResponse(data) {
  if (data == null) return null;
  let obj = data;
  if (typeof data === 'string') {
    if (!data.trim()) return null;
    try { obj = JSON.parse(data); } catch { return null; }
  }
  return (obj && typeof obj === 'object' && 'result' in obj) ? obj : null;
}

// 取 CapacitorHttp 插件代理（普通 script 环境下从 Capacitor.Plugins 取）
function capHttp() {
  const C = window.Capacitor;
  const CH = (C && C.Plugins && C.Plugins.CapacitorHttp) || window.CapacitorHttp;
  return (CH && typeof CH.request === 'function') ? CH : null;
}

// 原生环境用 CapacitorHttp 显式原生 API 发请求（不依赖 fetch 补丁，无 CORS / 混合内容限制）
// 返回 undefined 表示插件不可用，null 表示命令已送达但无返回，对象表示读到 JSON
async function nativeHttp(target, body, expectResult) {
  const CH = capHttp();
  if (!CH) return undefined;
  const resp = await CH.request({
    url: target,
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
    data: body,
    responseType: 'text',
    readTimeout: 10000,
    connectTimeout: 10000
  });
  if (!expectResult) return null;
  return parseLmsResponse(resp && resp.data);
}

// 统一向达菲发一条命令。expectResult=true 时尽力返回解析后的 JSON（读不到返回 null）。
async function lmsRpc(playerId, command, expectResult = false) {
  const req = { id: 1, method: 'slim.request', params: [playerId, command] };
  const target = lmsBase();
  const body = JSON.stringify(req);
  const postInit = { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body };

  if (isNativeApp()) {
    // 首选：CapacitorHttp 显式原生 API（最可靠，绕开 WebView 的 CORS / 混合内容策略）
    try {
      const r = await nativeHttp(target, body, expectResult);
      if (r !== undefined) return r;
    } catch (e) { /* 插件调用失败，继续兜底 */ }
    // 兜底：被 Capacitor patch 的 fetch
    try {
      const resp = await fetch(target, postInit);
      if (!expectResult) return null;
      return parseLmsResponse(await resp.text());
    } catch (e) { /* 落到 SW 代理兜底 */ }
  } else if (!expectResult) {
    // 网页版下发命令：text/plain 属简单请求，no-cors 能送达且不受 SW 接管状态影响。
    try {
      await fetch(target, { ...postInit, mode: 'no-cors' });
      return null;
    } catch (e) { /* 落到 SW 代理兜底 */ }
  }

  // 读响应（自动发现 / 状态验证）或直连失败：走 SW 代理
  const proxy = new URL('./__lms_proxy__', location.href);
  proxy.searchParams.set('target', target);
  proxy.searchParams.set('body', body);
  proxy.searchParams.set('result', expectResult ? '1' : '0');
  const resp = await fetch(proxy.toString());
  if (!resp.ok) throw new Error('LMS 请求失败（HTTP ' + resp.status + '）');
  if (!expectResult) return null;
  return parseLmsResponse(await resp.text());
}

// 读取达菲播放状态（仅在原生 App 或 SW 可用时能拿到）
async function daphileStatus() {
  const res = await lmsRpc(cfg.lmsPlayer, ['status', '-'], true);
  return (res && res.result) || null;
}

// 推送后验证达菲是否真的开始播放，给出准确反馈（解决"提示已推送但没声音"）
async function verifyDaphilePlayback(label) {
  toast('指令已发出，正在确认达菲…');
  await new Promise(r => setTimeout(r, 1400));
  const st = await daphileStatus().catch(() => null);
  if (!st) {
    toast('指令已发出，但读不到达菲状态。请确认手机与达菲在同一局域网，且设置里地址/ID 正确');
    return;
  }
  const tracks = Number(st.playlist_tracks || 0);
  const mode = st.mode;
  const cur = st.playlist_cur_index;
  const loop = st.playlist_loop || [];
  const curTitle = (loop.find(x => String(x['playlist index']) === String(cur)) || {}).title || '';
  if (mode !== 'play' || tracks === 0) {
    toast(`达菲收到指令但未播放（模式 ${mode || '?'}，队列 ${tracks} 首）。请检查播放器 ID 与达菲是否在线`);
    return;
  }
  const t1 = Number(st.time || 0);
  await new Promise(r => setTimeout(r, 2600));
  const st2 = await daphileStatus().catch(() => null);
  const t2 = Number((st2 && st2.time) || 0);
  if (t2 > t1 || t1 > 0) {
    toast(`✓ ${label}：达菲正在播放${curTitle ? '「' + curTitle + '」' : ''}`);
  } else {
    toast('达菲已接收队列但未出声——多半是达菲访问不到 Alist 直链（地址需为达菲可达的内网地址）');
  }
}

// 达菲连接诊断：逐步测试并把结果以弹窗显示，便于手机端定位问题
async function diagnoseLms() {
  const lines = [];
  const P = (s) => lines.push(s);
  P('环境：' + (isNativeApp() ? '原生 App' : '网页浏览器'));
  P('达菲地址：' + lmsBase());
  P('播放器 ID：' + (cfg.lmsPlayer || '(未填)'));
  P('Alist 地址：' + (cfg.server || '(未连接)'));
  P('');
  // 1) CapacitorHttp 插件是否可用
  if (isNativeApp()) {
    P('原生 HTTP 插件：' + (capHttp() ? '✓ 可用' : '✗ 不可用（关键问题）'));
  }
  // 2) 读状态：分别用 lmsRpc 和原生直连各试一次
  let st = null;
  try { st = await daphileStatus(); } catch (e) { P('读状态(应用通道)：异常 ' + e.message); }
  P('读状态(应用通道)：' + (st ? '✓ 成功' : '✗ 失败'));
  if (isNativeApp() && capHttp()) {
    try {
      const req = { id: 1, method: 'slim.request', params: [cfg.lmsPlayer, ['status', '-']] };
      const resp = await capHttp().request({
        url: lmsBase(), method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        data: JSON.stringify(req), responseType: 'text',
        readTimeout: 10000, connectTimeout: 10000
      });
      P('原生直连 HTTP：' + (resp && resp.status ? 'HTTP ' + resp.status : '无响应') + '，数据长度 ' + ((resp && resp.data && resp.data.length) || 0));
    } catch (e) { P('原生直连：异常 ' + e.message); }
  }
  if (st) {
    P('达菲状态：模式=' + (st.mode || '?') + '，队列=' + (st.playlist_tracks || 0) + ' 首，音量=' + (st['mixer volume'] ?? '?'));
  }
  P('');
  P('若上面读状态失败但原生直连 HTTP 200：请反馈此结果');
  P('若都失败：确认手机与达菲同一 WiFi、地址/ID 正确');
  alert('达菲连接诊断\n\n' + lines.join('\n'));
}

// 自动发现达菲播放器（返回 [{id,name}]）。LMS 无 CORS 头时读取响应会失败，
// 此时抛错，让用户在设置里手动填写播放器 ID。
async function discoverDaphilePlayers() {
  const countRes = await lmsRpc('-', ['player', 'count', '?'], true);
  const count = countRes && countRes.result && Number(countRes.result._count);
  if (!count) throw new Error('未发现在线播放器，请确认达菲已开机且地址正确');
  const listRes = await lmsRpc('-', ['players', '0', String(count), ''], true);
  const r = (listRes && listRes.result) || {};
  const players = [];
  // 新版 LMS / 达菲返回 players_loop 数组；旧版返回 player_0_id 扁平字段，两种都兼容
  if (Array.isArray(r.players_loop)) {
    r.players_loop.forEach(p => {
      const id = p.playerid || p.id;
      if (id) players.push({ id, name: p.name || id });
    });
  } else {
    for (let i = 0; i < count; i++) {
      const id = r['player_' + i + '_id'];
      if (id) players.push({ id, name: r['player_' + i + '_name'] || id });
    }
  }
  return players;
}

// 构造达菲可直接拉取的 Alist 直链（用签名，达菲无需 Token）
function alistDirectUrl(t) {
  const base = cfg.server.replace(/\/+$/, '');
  const p = t.path.replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/');
  let url = base + '/d/' + p;
  if (t.sign) url += '?sign=' + encodeURIComponent(t.sign);
  return url;
}

function renderLmsPlayers() {
  const sel = $('#lmsPlayerSelect');
  if (!sel) return;
  if (!lmsPlayers.length) {
    sel.innerHTML = '<option value="">（未发现，请手动填写 ID）</option>';
  } else {
    sel.innerHTML = lmsPlayers.map(p =>
      `<option value="${esc(p.id)}" ${p.id === cfg.lmsPlayer ? 'selected' : ''}>${esc(p.name)} (${esc(p.id)})</option>`
    ).join('');
  }
  sel.value = cfg.lmsPlayer || '';
}
function syncLmsSelect() {
  const sel = $('#lmsPlayerSelect');
  if (sel) sel.value = cfg.lmsPlayer || '';
}

async function castToDaphile(t) {
  if (!t || t.source !== 'alist') { toast('本地音乐无法推送，请先上传到 Alist'); return false; }
  if (!cfg.lmsHost || !cfg.server) { toast('请先在设置里配置达菲地址，并连接 Alist'); return false; }
  if (!cfg.lmsPlayer) { toast('请先在设置里选择/填写播放器 ID'); return false; }
  const url = alistDirectUrl(t);
  // 清空当前队列 → 加入该曲 → 播放
  await lmsRpc(cfg.lmsPlayer, ['playlist', 'clear']);
  await lmsRpc(cfg.lmsPlayer, ['playlist', 'add', url, t.title || t.name]);
  await lmsRpc(cfg.lmsPlayer, ['play']);
  await verifyDaphilePlayback(t.title || t.name);
  return true;
}

async function castQueueToDaphile(viewName = currentView) {
  const view = currentViewTracks(viewName);
  const list = view.filter(t => t.source === 'alist');
  if (!list.length) { toast('当前列表没有可推送的 Alist 歌曲（本地音乐无法推送）'); return; }
  if (!cfg.lmsHost || !cfg.server) { toast('请先在设置里配置达菲地址，并连接 Alist'); return; }
  if (!cfg.lmsPlayer) { toast('请先在设置里配置播放器 ID'); return; }
  await lmsRpc(cfg.lmsPlayer, ['playlist', 'clear']);
  for (const t of list) {
    await lmsRpc(cfg.lmsPlayer, ['playlist', 'add', alistDirectUrl(t), t.title || t.name]);
  }
  await lmsRpc(cfg.lmsPlayer, ['play']);
  const skipped = view.length - list.length;
  await verifyDaphilePlayback(`${list.length} 首歌曲${skipped ? '（跳过 ' + skipped + ' 首本地）' : ''}`);
}

async function ensureToken() {
  if (cfg.token) return;
  if (alist.user && alist.pass) {
    const data = await api('/api/auth/login', { username: alist.user, password: alist.pass });
    cfg.token = data.token;
    saveCfg();
    $('#alistToken').value = cfg.token;
    return;
  }
  throw new Error('请填写 Token 或用户名 + 密码');
}

async function loadAlist(path, reset = false) {
  const data = await api('/api/fs/list', { path, password: '', page: 1, per_page: 0, refresh: false });
  alist.path = path;
  alist.items = data.content || [];
  if (reset) alist.history = [];
  else if (alist.history[alist.history.length - 1] !== path) alist.history.push(path);
  $('#alistConnect').classList.add('hidden');
  $('#alistBrowser').classList.remove('hidden');
  renderAlist();
  updateBackButton();
}

async function connectAlist() {
  cfg.server = $('#alistServer').value.trim().replace(/\/+$/, '');
  cfg.token = $('#alistToken').value.trim();
  cfg.path = $('#alistPath').value.trim() || '/';
  alist.user = $('#alistUser').value.trim();
  alist.pass = $('#alistPass').value.trim();
  if (!cfg.server) { toast('请填写 Alist 服务地址'); return; }
  saveCfg();
  const btn = $('#btnConnect');
  btn.disabled = true; btn.textContent = '连接中…';
  try {
    await ensureToken();
    await loadAlist(cfg.path, true);
    alist.connected = true;
    toast('已连接 Alist 曲库');
  } catch (err) {
    alist.connected = false;
    toast('连接失败：' + err.message);
  } finally {
    btn.disabled = false; btn.textContent = '连接并加载';
  }
}

/* ---------- 本地导入 ---------- */
function isAudio(file) {
  return file.type.startsWith('audio/') || AUDIO_EXTS.has(extOf(file.name));
}
function addFiles(files) {
  localAllFiles = [...localAllFiles, ...files];
  const added = files.filter(isAudio).map(makeLocalTrack);
  const exist = new Set(localTracks.map(t => t.id));
  const fresh = added.filter(t => !exist.has(t.id));
  localTracks = [...localTracks, ...fresh];
  renderLocal();
  toast(`已导入 ${fresh.length} 首歌曲`);
}

/* ---------- 视图切换 ---------- */
function switchView(view) {
  currentView = view;
  if (view !== 'playlists') activePlaylistId = null;
  searchTerm = ''; $('#searchInput').value = '';
  $$('.nav-item[data-view]').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  $$('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + view));
  updateViewTitle();
  renderListViews();
  closeDrawer();
  updateBackButton();
}

/* ---------- 手机抽屉 / 返回 ---------- */
function openDrawer() { $('#sidebar').classList.add('open'); $('#drawerMask').classList.add('open'); }
function closeDrawer() { $('#sidebar').classList.remove('open'); $('#drawerMask').classList.remove('open'); }
function isDrawerOpen() { return $('#sidebar').classList.contains('open'); }

// 是否处于"有上一级"的状态（用于决定是否显示返回按钮）
function hasBackTarget() {
  if (currentView === 'playlists' && activePlaylistId) return true;
  if (currentView === 'alist' && alist.connected && alist.history.length > 1) return true;
  return false;
}
function updateBackButton() {
  const btn = $('#btnBack');
  if (btn) btn.classList.toggle('show', hasBackTarget());
}

// 统一的返回处理：优先级从最高层到最低层，返回 true 表示已消费
function handleBack() {
  // 1) 弹窗
  const openModal = $('.modal.open');
  if (openModal) { openModal.classList.remove('open'); return true; }
  // 2) 抽屉
  if (isDrawerOpen()) { closeDrawer(); return true; }
  // 3) 全屏播放器
  if ($('#fullPlayer').classList.contains('open')) { $('#fullPlayer').classList.remove('open'); return true; }
  // 4) 歌单详情 → 歌单列表
  if (currentView === 'playlists' && activePlaylistId) {
    activePlaylistId = null; updateViewTitle(); renderPlaylists(); updateBackButton(); return true;
  }
  // 5) Alist 子目录 → 返回上级
  if (currentView === 'alist' && alist.connected && alist.history.length > 1) {
    alist.history.pop();
    const parent = alist.history[alist.history.length - 1] || '/';
    loadAlist(parent).catch(e => toast(e.message));
    updateBackButton();
    return true;
  }
  return false; // 没有可返回层级
}

// 安卓系统返回键 + 浏览器后退兜底
function setupBackHandler() {
  const C = window.Capacitor;
  // 原生 App：用 native-bridge 底层的 addListener 直接监听 App.backButton，
  // 不依赖 ES module 导入（本页是普通 script），最可靠。
  if (C && typeof C.addListener === 'function') {
    try {
      C.addListener('App', 'backButton', () => {
        if (handleBack()) return;
        // 已在顶层：再按一次退出
        if (window.__backOnce) {
          if (C.Plugins && C.Plugins.App && C.Plugins.App.exitApp) C.Plugins.App.exitApp();
          else if (navigator.app && navigator.app.exitApp) navigator.app.exitApp();
        } else {
          window.__backOnce = true; toast('再按一次返回键退出');
          setTimeout(() => window.__backOnce = false, 2200);
        }
      });
      return; // 原生已接管，无需 history 兜底
    } catch (e) { /* 落到 history 兜底 */ }
  }
  // 网页兜底：history.pushState 拦截 popstate
  history.pushState({ sonic: true }, '');
  window.addEventListener('popstate', () => {
    if (handleBack()) { history.pushState({ sonic: true }, ''); }
    else { history.back(); }
  });
}

function updateViewTitle() {
  const p = currentView === 'playlists' && activePlaylistId ? playlists.find(x => x.id === activePlaylistId) : null;
  $('#viewTitle').textContent = p ? p.name : ({ alist: 'Alist 曲库', local: '本地音乐', favorites: '我的收藏', playlists: '我的歌单', queue: '播放队列' })[currentView];
}

/* ---------- 歌单：选曲 / 弹窗 ---------- */
let pickTargetId = null;          // 正在加入歌单的曲目 id
let nameModalMode = 'create';     // create | rename

function openPickModal(t) {
  pickTargetId = t.id;
  $('#pickSongName').textContent = '曲目：' + (t.title || t.name);
  renderPickList();
  $('#pickNewName').value = '';
  $('#pickModal').classList.add('open');
}
function renderPickList() {
  const t = getTrack(pickTargetId);
  $('#pickList').innerHTML = playlists.length
    ? playlists.map(p => {
        const has = p.tracks.some(s => s.id === pickTargetId);
        return `<div class="pick-item" data-pick="${esc(p.id)}">
          <span class="pi-ico">▤</span><span>${esc(p.name)}</span>
          <span class="pi-meta">${p.tracks.length} 首</span>
          ${has ? '<span class="pi-in">已加入</span>' : ''}
        </div>`;
      }).join('')
    : '<p class="muted" style="margin:0;font-size:12.5px">还没有歌单，在下方输入名称新建一个吧。</p>';
}
function addToPlaylist(plId, trackId) {
  const p = playlists.find(x => x.id === plId);
  if (!p) return;
  const t = getTrack(trackId);
  if (!t) { toast('找不到该曲目'); return; }
  if (p.tracks.some(s => s.id === trackId)) { toast('该歌曲已在此歌单中'); return; }
  p.tracks.push(snapshotTrack(t));
  if (t.source === 'local' && !t.file) p.tracks[p.tracks.length - 1].fileMissing = true;
  savePlaylists();
  toast('已加入歌单「' + p.name + '」');
  renderPickList();
  refreshAll();
}
function createPlaylist(name) {
  if (!name) return null;
  const p = { id: plId(), name, created: Date.now(), tracks: [] };
  playlists.push(p); savePlaylists();
  toast('已创建歌单「' + name + '」');
  return p;
}
function openNameModal(mode) {
  nameModalMode = mode;
  const p = mode === 'rename' ? playlists.find(x => x.id === activePlaylistId) : null;
  $('#nameModalTitle').textContent = mode === 'rename' ? '重命名歌单' : '新建歌单';
  $('#nameInput').value = p ? p.name : '';
  $('#nameModal').classList.add('open');
  setTimeout(() => $('#nameInput').focus(), 50);
}
function confirmName() {
  const name = $('#nameInput').value.trim();
  if (!name) { toast('请输入歌单名称'); return; }
  if (nameModalMode === 'rename') {
    const p = playlists.find(x => x.id === activePlaylistId);
    if (p) { p.name = name; savePlaylists(); updateViewTitle(); refreshAll(); toast('已重命名'); }
  } else {
    createPlaylist(name);
    if (currentView === 'playlists') renderPlaylists();
  }
  $('#nameModal').classList.remove('open');
}

/* ---------- 歌单：导出 / 导入 ---------- */
function exportPlaylists() {
  if (!playlists.length) { toast('还没有歌单可导出'); return; }
  const payload = { app: 'sonic-player', version: 1, exportedAt: new Date().toISOString(), playlists };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = '声波歌单_' + new Date().toISOString().slice(0, 10) + '.json';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 1000);
  toast(`已导出 ${playlists.length} 个歌单`);
}
function importPlaylists(file) {
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const data = JSON.parse(reader.result);
      const incoming = Array.isArray(data) ? data : data.playlists;
      if (!Array.isArray(incoming)) throw new Error('文件格式不正确');
      let added = 0, merged = 0;
      incoming.forEach(p => {
        if (!p || !Array.isArray(p.tracks)) return;
        const exist = playlists.find(x => x.id === p.id || x.name === p.name);
        if (exist) {
          // 同名/同 ID：合并去重
          const ids = new Set(exist.tracks.map(t => t.id));
          p.tracks.forEach(t => { if (!ids.has(t.id)) { exist.tracks.push(t); ids.add(t.id); added++; } });
          merged++;
        } else {
          playlists.push({
            id: p.id || plId(), name: p.name || '导入的歌单',
            created: p.created || Date.now(),
            tracks: p.tracks.filter(t => t && t.id).map(t => ({ ...t }))
          });
          added += p.tracks.length;
        }
      });
      savePlaylists();
      renderPlaylists(); refreshAll();
      toast(`导入完成：${merged} 个已有歌单合并，新增 ${added} 首`);
    } catch (err) { toast('导入失败：' + err.message); }
  };
  reader.onerror = () => toast('读取文件失败');
  reader.readAsText(file);
}

/* ---------- 事件绑定 ---------- */
function bind() {
  $$('.nav-item[data-view]').forEach(b => b.addEventListener('click', () => switchView(b.dataset.view)));

  $('#btnConnect').addEventListener('click', connectAlist);
  // 重新打开 Alist 连接配置（保留已有值，可修改地址/Token/账号后重连）
  $('#btnEditAlist').addEventListener('click', () => {
    $('#alistServer').value = cfg.server;
    $('#alistToken').value = cfg.token;
    $('#alistPath').value = cfg.path || '/';
    $('#alistUser').value = alist.user;
    $('#alistPass').value = alist.pass;
    $('#alistBrowser').classList.add('hidden');
    $('#alistConnect').classList.remove('hidden');
    switchView('alist');
    toast('可修改连接信息后重新连接');
  });
  $('#btnRefreshList').addEventListener('click', () => loadAlist(alist.path).catch(e => toast(e.message)));
  $('#breadcrumb').addEventListener('click', e => {
    const b = e.target.closest('button[data-path]'); if (b) loadAlist(b.dataset.path).catch(e => toast(e.message));
  });
  $('#alistFolders').addEventListener('click', e => {
    const f = e.target.closest('.folder'); if (f) loadAlist(f.dataset.path).catch(e => toast(e.message));
  });

  // 列表点击：播放 / 收藏 / 推送 / 加入歌单 / 从歌单移除
  ['#alistTracks', '#localTracks', '#favTracks', '#queueTracks', '#plTracks'].forEach(sel => {
    $(sel).addEventListener('click', e => {
      const favBtn = e.target.closest('[data-fav]');
      if (favBtn) {
        const id = favBtn.dataset.fav;
        if (favorites.has(id)) favorites.delete(id); else favorites.add(id);
        saveFavs(); refreshAll(); return;
      }
      const castBtn = e.target.closest('[data-cast]');
      if (castBtn) {
        const t = getTrack(castBtn.dataset.cast);
        if (t) castToDaphile(t).catch(err => toast('推送失败：' + err.message));
        return;
      }
      const addBtn = e.target.closest('[data-addto]');
      if (addBtn) {
        const t = getTrack(addBtn.dataset.addto);
        if (t) openPickModal(t);
        return;
      }
      const rmBtn = e.target.closest('[data-plremove]');
      if (rmBtn) {
        const p = playlists.find(x => x.id === activePlaylistId);
        if (p) {
          p.tracks = p.tracks.filter(s => s.id !== rmBtn.dataset.plremove);
          savePlaylists(); refreshAll(); toast('已从歌单移除');
        }
        return;
      }
      const row = e.target.closest('.track-row');
      if (!row) return;
      const list = currentViewTracks();
      const t = list.find(x => x.id === row.dataset.id);
      if (t) playFromList(list, t);
    });
  });

  // 播放控制
  $('#btnPlay').addEventListener('click', togglePlay);
  $('#btnPlay2').addEventListener('click', togglePlay);
  $('#btnNext').addEventListener('click', () => nextTrack());
  $('#btnNext2').addEventListener('click', () => nextTrack());
  $('#btnPrev').addEventListener('click', prevTrack);
  $('#btnPrev2').addEventListener('click', prevTrack);
  const toggleShuffle = () => { shuffle = !shuffle; updatePlayerUI(); toast(shuffle ? '已开启随机播放' : '已关闭随机播放'); };
  $('#btnShuffle').addEventListener('click', toggleShuffle);
  $('#btnShuffle2').addEventListener('click', toggleShuffle);
  const cycleRepeat = () => {
    repeat = repeat === 'all' ? 'one' : repeat === 'one' ? 'off' : 'all';
    cfg.repeat = repeat; saveCfg(); updatePlayerUI();
    toast({ all: '列表循环', one: '单曲循环', off: '不循环' }[repeat]);
  };
  $('#btnRepeat').addEventListener('click', cycleRepeat);
  $('#btnRepeat2').addEventListener('click', cycleRepeat);

  const toggleFav = () => {
    const t = getTrack(currentId); if (!t) return;
    if (favorites.has(t.id)) favorites.delete(t.id); else favorites.add(t.id);
    saveFavs(); refreshAll();
  };
  $('#btnFav').addEventListener('click', toggleFav);
  $('#btnFav2').addEventListener('click', toggleFav);

  // 进度
  const onSeek = e => {
    seeking = true;
    const v = +e.target.value;
    $('#timeCur').textContent = fmtTime(v / 1000 * (audio.duration || 0));
    $('#timeCur2').textContent = $('#timeCur').textContent;
  };
  const onSeekEnd = e => {
    if (audio.duration) audio.currentTime = +e.target.value / 1000 * audio.duration;
    seeking = false;
  };
  ['#seek', '#seek2'].forEach(s => {
    $(s).addEventListener('input', onSeek);
    $(s).addEventListener('change', onSeekEnd);
    $(s).addEventListener('touchend', onSeekEnd);
  });

  // 音量
  const setVol = v => { audio.volume = v / 100; cfg.volume = v; $('#volume').value = v; $('#volume2').value = v; saveCfg(); };
  $('#volume').addEventListener('input', e => setVol(+e.target.value));
  $('#volume2').addEventListener('input', e => setVol(+e.target.value));

  // 全屏播放器
  $('#btnExpand').addEventListener('click', () => $('#fullPlayer').classList.add('open'));
  $('#btnCollapse').addEventListener('click', () => $('#fullPlayer').classList.remove('open'));

  // 设置
  const openSettings = () => {
    $('#volume2').value = cfg.volume; $('#repeatSelect').value = cfg.repeat;
    $('#parseNames').checked = cfg.parseNames; $('#autoLrc').checked = cfg.autoLrc;
    $('#lmsHost').value = cfg.lmsHost; $('#lmsPlayer').value = cfg.lmsPlayer;
    $('#lmsVolume').value = cfg.lmsVolume;
    renderLmsPlayers();
    $('#settingsModal').classList.add('open');
  };
  $('#btnSettings').addEventListener('click', openSettings);
  $('#btnSettingsMobile').addEventListener('click', openSettings);
  $('#btnMenu').addEventListener('click', () => isDrawerOpen() ? closeDrawer() : openDrawer());
  $('#btnCloseDrawer').addEventListener('click', closeDrawer);
  $('#drawerMask').addEventListener('click', closeDrawer);
  $('#btnBack').addEventListener('click', () => handleBack());
  $('#btnCloseSettings').addEventListener('click', () => $('#settingsModal').classList.remove('open'));
  $('#settingsModal').addEventListener('click', e => { if (e.target.id === 'settingsModal') $('#settingsModal').classList.remove('open'); });
  $('#repeatSelect').addEventListener('change', e => { repeat = cfg.repeat = e.target.value; saveCfg(); updatePlayerUI(); });
  $('#parseNames').addEventListener('change', e => { cfg.parseNames = e.target.checked; saveCfg(); renderListViews(); });
  $('#autoLrc').addEventListener('change', e => { cfg.autoLrc = e.target.checked; saveCfg(); const t = getTrack(currentId); if (t) loadLyrics(t); });

  // 达菲 / LMS 设置
  $('#lmsHost').addEventListener('change', e => { cfg.lmsHost = e.target.value.trim(); saveCfg(); });
  $('#lmsPlayerSelect').addEventListener('change', e => { cfg.lmsPlayer = e.target.value; $('#lmsPlayer').value = e.target.value; saveCfg(); });
  $('#lmsPlayer').addEventListener('change', e => { cfg.lmsPlayer = e.target.value.trim(); saveCfg(); syncLmsSelect(); });
  $('#btnDiscoverLms').addEventListener('click', async () => {
    cfg.lmsHost = $('#lmsHost').value.trim(); saveCfg();
    const btn = $('#btnDiscoverLms'); btn.disabled = true; btn.textContent = '发现中…';
    try {
      const players = await discoverDaphilePlayers();
      lmsPlayers = players;
      renderLmsPlayers();
      if (!cfg.lmsPlayer && players.length) { cfg.lmsPlayer = players[0].id; $('#lmsPlayer').value = players[0].id; saveCfg(); syncLmsSelect(); }
      toast(`发现 ${players.length} 个播放器`);
    } catch (err) {
      toast('发现失败：' + err.message + '（可手动填写播放器 ID）');
    } finally { btn.disabled = false; btn.textContent = '自动发现'; }
  });
  $('#lmsVolume').addEventListener('change', e => {
    cfg.lmsVolume = +e.target.value; saveCfg();
    if (cfg.lmsPlayer) lmsRpc(cfg.lmsPlayer, ['mixer', 'volume', String(cfg.lmsVolume)]).catch(err => toast('设置音量失败：' + err.message));
  });
  $('#btnLmsTest').addEventListener('click', async () => {
    if (!cfg.lmsHost || !cfg.lmsPlayer) { toast('请先填写达菲地址和播放器 ID'); return; }
    try {
      // 先探测能否读到状态，明确区分"命令送达"与"设备不可达"
      const st = await daphileStatus().catch(() => null);
      if (!st) { toast('连不上达菲：请点「诊断连接」查看细节'); return; }
      await lmsRpc(cfg.lmsPlayer, ['play']);
      await verifyDaphilePlayback('测试播放');
    } catch (err) { toast('测试失败：' + err.message); }
  });
  $('#btnLmsDiagnose').addEventListener('click', () => diagnoseLms());

  // 工具栏「推送整列表到达菲」（Alist 目录 / 收藏 / 播放队列 / 歌单）
  $('#btnCastList').addEventListener('click', () => castQueueToDaphile('alist').catch(err => toast('推送失败：' + err.message)));
  $('#btnCastFav').addEventListener('click', () => castQueueToDaphile('favorites').catch(err => toast('推送失败：' + err.message)));
  $('#btnCastQueue').addEventListener('click', () => castQueueToDaphile('queue').catch(err => toast('推送失败：' + err.message)));
  $('#btnCastPl').addEventListener('click', () => castQueueToDaphile('playlists').catch(err => toast('推送失败：' + err.message)));

  // 歌单：列表 / 详情
  $('#plGrid').addEventListener('click', e => {
    const card = e.target.closest('[data-plid]');
    if (card) { activePlaylistId = card.dataset.plid; updateViewTitle(); renderPlaylists(); updateBackButton(); }
  });
  $('#btnPlBack').addEventListener('click', () => { activePlaylistId = null; updateViewTitle(); renderPlaylists(); updateBackButton(); });
  $('#btnPlCreate').addEventListener('click', () => openNameModal('create'));
  $('#btnPlExport').addEventListener('click', exportPlaylists);
  $('#btnPlImport').addEventListener('click', () => $('#plImportFile').click());
  $('#plImportFile').addEventListener('change', e => {
    const f = e.target.files && e.target.files[0];
    if (f) importPlaylists(f);
    e.target.value = '';
  });
  $('#btnPlRename').addEventListener('click', () => openNameModal('rename'));
  $('#btnPlDelete').addEventListener('click', () => {
    const p = playlists.find(x => x.id === activePlaylistId);
    if (!p) return;
    if (!confirm('确定删除歌单「' + p.name + '」吗？此操作不可恢复。')) return;
    playlists = playlists.filter(x => x.id !== activePlaylistId);
    activePlaylistId = null; savePlaylists(); updateViewTitle(); renderPlaylists(); updateBackButton(); toast('已删除歌单');
  });
  $('#btnPlPlayAll').addEventListener('click', () => {
    const list = currentViewTracks('playlists');
    if (!list.length) { toast('歌单为空'); return; }
    playFromList(list, list[0]);
  });

  // 选曲弹窗
  $('#pickClose').addEventListener('click', () => $('#pickModal').classList.remove('open'));
  $('#pickModal').addEventListener('click', e => { if (e.target.id === 'pickModal') $('#pickModal').classList.remove('open'); });
  $('#pickList').addEventListener('click', e => {
    const item = e.target.closest('[data-pick]');
    if (item) addToPlaylist(item.dataset.pick, pickTargetId);
  });
  $('#pickNewName').addEventListener('keydown', e => { if (e.key === 'Enter') $('#pickNewBtn').click(); });
  $('#pickNewBtn').addEventListener('click', () => {
    const name = $('#pickNewName').value.trim();
    if (!name) { toast('请输入歌单名称'); return; }
    const p = createPlaylist(name);
    if (p) { addToPlaylist(p.id, pickTargetId); $('#pickNewName').value = ''; }
  });

  // 新建/重命名弹窗
  $('#nameClose').addEventListener('click', () => $('#nameModal').classList.remove('open'));
  $('#nameCancel').addEventListener('click', () => $('#nameModal').classList.remove('open'));
  $('#nameModal').addEventListener('click', e => { if (e.target.id === 'nameModal') $('#nameModal').classList.remove('open'); });
  $('#nameOk').addEventListener('click', confirmName);
  $('#nameInput').addEventListener('keydown', e => { if (e.key === 'Enter') confirmName(); });

  // 搜索
  $('#searchInput').addEventListener('input', e => { searchTerm = e.target.value; renderListViews(); });

  // 本地导入
  $('#btnPickFiles').addEventListener('click', () => $('#fileInput').click());
  $('#btnPickFolder').addEventListener('click', () => $('#folderInput').click());
  $('#fileInput').addEventListener('change', e => { addFiles([...e.target.files]); e.target.value = ''; });
  $('#folderInput').addEventListener('change', e => { addFiles([...e.target.files]); e.target.value = ''; });
  const dz = $('#dropZone');
  ['dragenter', 'dragover'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.remove('drag'); }));
  dz.addEventListener('drop', e => addFiles([...e.dataTransfer.files]));
  $('#btnClearLocal').addEventListener('click', () => { localTracks = []; localAllFiles = []; renderLocal(); toast('已清空本地音乐'); });
  $('#btnClearQueue').addEventListener('click', () => { queue = []; currentId = null; saveQueue(); audio.pause(); audio.removeAttribute('src'); releaseUrl(); renderQueue(); updatePlayerUI(); });

  // 键盘空格
  document.addEventListener('keydown', e => {
    if (e.code === 'Space' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) {
      e.preventDefault(); togglePlay();
    }
  });
}

/* ---------- 初始化 ---------- */
function init() {
  // 达菲地址/ID 不预填，由用户在设置里填写自己的设备信息
  $('#alistServer').value = cfg.server;
  $('#alistToken').value = cfg.token;
  $('#alistPath').value = cfg.path || '/';
  $('#volume').value = cfg.volume; $('#volume2').value = cfg.volume;
  $('#repeatSelect').value = cfg.repeat;
  $('#lmsHost').value = cfg.lmsHost; $('#lmsPlayer').value = cfg.lmsPlayer;
  $('#lmsVolume').value = cfg.lmsVolume;
  // 恢复上次播放队列（仅填充列表，不自动播放）
  try {
    const saved = loadJSON(QUEUE_KEY, null);
    if (saved && Array.isArray(saved.tracks)) {
      queue = saved.tracks.map(hydrateTrack);
      currentId = saved.currentId || null;
    }
  } catch { /* 队列损坏则忽略 */ }
  renderLmsPlayers();
  bind();
  renderListViews();
  updatePlayerUI();
  updateBackButton();
  setupBackHandler();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
}
init();
