/* 声波播放器 Service Worker
 * 1) 代理 Alist 音频请求，注入 Authorization 头并转发 Range（音频拖动关键）
 * 2) 缓存应用外壳，支持离线启动与 PWA 安装
 */
const CACHE = 'sonic-player-v6';
const SHELL = ['./', './index.html', './style.css', './app.js', './manifest.json', './icon.svg'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);

  // Alist 音频代理：/__alist_proxy__?src=<真实地址>&token=<令牌>
  if (url.pathname.endsWith('/__alist_proxy__')) {
    event.respondWith(proxyAlist(event.request, url));
    return;
  }

  // 达菲 / LMS JSON-RPC 代理：/__lms_proxy__?target=<jsonrpc.js>&body=<json>&result=0|1
  if (url.pathname.endsWith('/__lms_proxy__')) {
    event.respondWith(proxyLms(url));
    return;
  }

  // 应用外壳：同源 GET 走「网络优先」，保证代码更新后立即生效，离线时回退缓存
  if (event.request.method === 'GET' && url.origin === self.location.origin) {
    event.respondWith(networkFirst(event.request));
  }
});

async function proxyAlist(request, url) {
  const src = url.searchParams.get('src');
  const token = url.searchParams.get('token');
  if (!src) return new Response('Missing src', { status: 400 });

  const headers = new Headers();
  if (token) headers.set('Authorization', token);
  const range = request.headers.get('Range');
  if (range) headers.set('Range', range);

  try {
    const resp = await fetch(src, { headers, redirect: 'follow' });
    const h = new Headers(resp.headers);
    h.set('Access-Control-Allow-Origin', '*');
    if (!h.has('Accept-Ranges')) h.set('Accept-Ranges', 'bytes');
    return new Response(resp.body, {
      status: resp.status,
      statusText: resp.statusText,
      headers: h
    });
  } catch (err) {
    return new Response('代理失败: ' + String(err), { status: 502 });
  }
}

async function proxyLms(url) {
  const target = url.searchParams.get('target');
  const body = url.searchParams.get('body');
  const wantResult = url.searchParams.get('result') === '1';
  if (!target || !body) return new Response('Missing target/body', { status: 400 });

  // 需要读取响应（发现播放器）时用 cors；只需下发命令时用 no-cors，
  // 因为 LMS 默认不带 CORS 头，cors 模式会被浏览器拦截，no-cors 则能把命令送达。
  const mode = wantResult ? 'cors' : 'no-cors';
  try {
    const resp = await fetch(target, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body,
      mode
    });
    if (resp.type === 'opaque') {
      return new Response('', { status: 200, headers: { 'Access-Control-Allow-Origin': '*' } });
    }
    const text = await resp.text();
    return new Response(text, { status: resp.status, headers: { 'Access-Control-Allow-Origin': '*' } });
  } catch (err) {
    return new Response('LMS 代理失败: ' + String(err), { status: 502 });
  }
}

async function networkFirst(request) {
  try {
    const resp = await fetch(request);
    if (resp && resp.status === 200 && resp.type === 'basic') {
      const c = await caches.open(CACHE);
      c.put(request, resp.clone());
    }
    return resp;
  } catch (e) {
    const cached = await caches.match(request);
    return cached || (request.mode === 'navigate' ? await caches.match('./index.html') : Response.error());
  }
}
