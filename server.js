'use strict';
/*
 * webtor-clone（学习版）服务端
 * ---------------------------------------------------------------------------
 * 架构对照 Webtor（webtor.io 开源栈）：
 *   - 本文件整体 ≈ torrent-web-seeder：服务端常驻一个 BitTorrent 客户端，
 *     浏览器永远不跑 BT，只发普通 HTTP 请求。
 *   - 元数据阶段 ≈ magnet2torrent + torrent-store：先靠磁力里的 tracker /
 *     DHT 把 info 元数据抓回来，文件清单在数据下完之前就返回前端
 *     （'metadata' 事件）；抓到的 .torrent 会落盘，服务重启后自动恢复
 *     （≈ torrent-store 的持久化角色）。
 *   - /stream 接口 ≈ Webtor 用 Go http.ServeContent 输出文件流的做法：
 *     这里用 webtorrent 的 file.createReadStream({start,end}) 挂在一个
 *     手写的 Range 感知端点后面，拖动进度条 = 浏览器发新 Range。
 *   - 分片优先级 ≈ Webtor 的 Reader 驱动优先（NOW > READAHEAD > NORMAL）：
 *     起播时进入「播放独占」——撤掉元数据阶段加的全种子默认选择，只给
 *     正在播的文件优先级 1、读取点前方的预读窗口（READAHEAD_MB）优先级 2、
 *     文件头 critical；同一秒里其他文件不下载，避免抢带宽饿死播放头
 *     （实测教训：多文件种子里没在播的文件抢跑，被播的文件饿到卡帧；
 *     webtorrent 的默认选择是全种子一视同仁，不独占必然重演）。
 *   - linger ≈ Webtor 的 READER_LINGER（默认 90s）：最后一个读者断开后，
 *     独占再保留 90 秒才撤销、恢复全种子背景下载，给拖动/重连留窗口。
 *   - 不做 webtor.io 官网的 20 分钟限速：那是 SaaS 的商业限制，
 *     不属于协议/架构本身，本学习版按要求不实现任何时间限速。
 *
 * 版本说明：webtorrent 特意钉 1.9.7。2.8.5 + parse-torrent 11.0.24 组合
 * 在 Node 24 上 add 磁力必崩（_onTorrentId 里 infoHash 为 undefined），
 * 1.9.7 是久经验证的服务端版本，API 对本项目足够。
 */
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import WebTorrent from 'webtorrent';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = parseInt(process.env.PORT || '8080', 10);
const DOWNLOAD_DIR = process.env.DOWNLOAD_DIR || path.join(__dirname, 'data');
const TORRENT_DIR = path.join(DOWNLOAD_DIR, '.torrents'); // 恢复用的 .torrent 存档
const APP_PASSWORD = process.env.APP_PASSWORD || '';

/* ---------------- 可调参数（调优实验入口，含义见 README） ----------------
 * MAX_PEERS:     单个种子的最大 peer 连接数（webtorrent 的 maxConns）。
 * READAHEAD_MB:  流式播放时的预读窗口（MB）——Webtor seeder 的 MAX_READAHEAD
 *                默认 20MB，但那是给 1080p 时代定的：20MB 在 4K 码率
 *                （15–40 Mbps）下只够 4–10 秒，窗口一耗尽播放头就裸奔。
 *                本学习版默认 96MB（4K 下约 20–50 秒），可用环境变量覆盖。
 * EXTRA_TRACKERS: 额外 tracker（逗号分隔），追加到磁力自带 tracker 之外；
 *                不设此变量时用下面这份内置公共 tracker 列表。
 * METADATA_TIMEOUT_S: 元数据等待超时（秒），超时后 UI 给明确提示（不删种）。
 */
const MAX_PEERS = parseInt(process.env.MAX_PEERS || '55', 10);
const READAHEAD_MB = parseFloat(process.env.READAHEAD_MB || '96');
const METADATA_TIMEOUT_S = parseInt(process.env.METADATA_TIMEOUT_S || '120', 10);
const LINGER_MS = parseInt(process.env.LINGER_S || '90', 10) * 1000; // 对应 Webtor READER_LINGER 默认 90 秒
const DEFAULT_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://explodie.org:6969/announce',
  'udp://tracker.coppersurfer.tk:6969/announce',
  'udp://tracker.leechers-paradise.org:6969/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'wss://tracker.openwebtorrent.com',
  'wss://tracker.btorrent.xyz',
];
const EXTRA_TRACKERS = (process.env.EXTRA_TRACKERS
  ? process.env.EXTRA_TRACKERS.split(',').map((s) => s.trim()).filter(Boolean)
  : DEFAULT_TRACKERS);

fs.mkdirSync(TORRENT_DIR, { recursive: true });

const app = express();
app.use(express.json());

/* ---------------- 简单密码门（对应 Webtor 自托管的 ADMIN_PASSWORD 思路） -- */
const AUTH_TOKEN = APP_PASSWORD
  ? crypto.createHash('sha256').update('wtc:' + APP_PASSWORD).digest('hex')
  : null;

function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}

app.post('/login', (req, res) => {
  if (!AUTH_TOKEN) return res.json({ ok: true, needed: false });
  if (req.body && req.body.password === APP_PASSWORD) {
    res.setHeader('Set-Cookie', `wtc_auth=${AUTH_TOKEN}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`);
    return res.json({ ok: true });
  }
  return res.status(401).json({ ok: false, error: '密码不对' });
});

app.use((req, res, next) => {
  if (!AUTH_TOKEN) return next();
  if (parseCookies(req).wtc_auth === AUTH_TOKEN) return next();
  if (req.path === '/' || req.path.endsWith('.html')) {
    return res.type('html').send(LOGIN_HTML);
  }
  return res.status(401).json({ error: '需要登录' });
});

/* ---------------- 服务端 BT 客户端（≈ torrent-web-seeder 本体） ---------- */
const client = new WebTorrent({
  // 与 Webtor seeder 相同的思路：连接数等上限留给部署配置（见上方 MAX_PEERS）；
  // DHT 与 tracker 默认开启，负责找 peer 和抓元数据。
  dht: true,
  tracker: true,
  maxConns: MAX_PEERS,
  // BT 监听端口（默认 0=随机；自托管/端口映射场景可固定，如 TORRENT_PORT=6881）
  torrentPort: parseInt(process.env.TORRENT_PORT || '0', 10),
});

client.on('error', (err) => console.error('[webtorrent]', err.message));

// infoHash -> { ready, addedAt, error }，元数据到达后 ready=true
const stateMap = new Map();
// infoHash -> 播放独占状态 { fileIndex, fileStart, fileEnd, windows, active, timer }
const focusMap = new Map();

function pieceRangeOf(t, f) {
  const start = Math.floor(f.offset / t.pieceLength);
  const end = start + Math.ceil(f.length / t.pieceLength) - 1;
  return [start, Math.min(end, t.pieces.length - 1)];
}

// 撤销一个独占状态加过的全部选择；restoreDefault=true 时把全种子默认选择加回来
function teardownFocus(t, fc, restoreDefault) {
  try { t.deselect(fc.fileStart, fc.fileEnd, 1); } catch (e) { /* 种子已销毁等情况忽略 */ }
  for (const w of fc.windows.values()) {
    try { t.deselect(w.from, w.to, 2); } catch (e) { /* 同上 */ }
  }
  fc.windows.clear();
  if (restoreDefault && !t.destroyed) {
    try { t.select(0, t.pieces.length - 1, 0); } catch (e) { /* 同上 */ }
  }
}

// 进入/维持播放独占：同一秒里只有正在播的文件能下，其他文件让路。
// webtorrent 1.9.7 的选择模型是「选择列表」：select 追加一条、deselect 按
// (from,to,priority) 精确删除一条。元数据到达时它加了一条覆盖全种子的
// 优先级 0 选择（torrent.js _onMetadata），不先精确撤掉它，任何「优先」
// 都是隔靴搔痒——这正是改造前被播文件会被其他文件饿死的原因。
function enterFocus(t, fileIndex) {
  const ih = t.infoHash;
  let fc = focusMap.get(ih);
  if (fc && fc.timer) { clearTimeout(fc.timer); fc.timer = null; }
  if (fc && fc.fileIndex === fileIndex) return fc;
  if (fc) {
    teardownFocus(t, fc, false); // 切换播放文件：撤旧独占，随即建新独占，不恢复默认
  } else {
    try { t.deselect(0, t.pieces.length - 1, 0); } catch (e) { /* 无此选择则忽略 */ }
  }
  const [s, e] = pieceRangeOf(t, t.files[fileIndex]);
  try { t.select(s, e, 1); } catch (err) { /* 忽略 */ }
  fc = { fileIndex, fileStart: s, fileEnd: e, windows: new Map(), active: 0, timer: null };
  focusMap.set(ih, fc);
  console.log('[focus] 独占开始', ih.slice(0, 8), 'file#', fileIndex, t.files[fileIndex].name);
  return fc;
}

// 预读窗口登记（优先级 2）：teardown 时要按 (from,to,2) 精确撤销，
// 所以必须把加过的窗口都记账；只保留最近 16 个，老的立即撤销防列表膨胀
//（改造前 linger 用逐片 deselect 撤销整段窗口，(from,to) 对不上，是空操作）。
function addFocusWindow(t, fc, from, to) {
  const key = from + ':' + to;
  if (fc.windows.has(key)) return;
  try { t.select(from, to, 2); } catch (e) { return; }
  fc.windows.set(key, { from, to });
  if (fc.windows.size > 16) {
    const oldestKey = fc.windows.keys().next().value;
    const w = fc.windows.get(oldestKey);
    fc.windows.delete(oldestKey);
    try { t.deselect(w.from, w.to, 2); } catch (e) { /* 忽略 */ }
  }
}

// 最后一个读者断开后，独占保留 LINGER_MS 再释放（≈ Webtor READER_LINGER）
function scheduleFocusRelease(t, fc) {
  if (fc.timer) clearTimeout(fc.timer);
  fc.timer = setTimeout(() => {
    if (focusMap.get(t.infoHash) !== fc) return;
    focusMap.delete(t.infoHash);
    console.log('[focus] 独占释放（linger 到期），恢复背景下载', t.infoHash.slice(0, 8));
    if (!t.destroyed) teardownFocus(t, fc, true);
  }, LINGER_MS);
  if (fc.timer.unref) fc.timer.unref();
}

function addTorrent(input) {
  // announce: 把 EXTRA_TRACKERS 追加到磁力/种子自带的 tracker 之外，
  // tracker 越多、活的越多，元数据和 peer 发现越快（webtorrent 会合并去重）
  const torrent = client.add(input, { path: DOWNLOAD_DIR, announce: EXTRA_TRACKERS });
  const ih = torrent.infoHash;
  if (ih && !stateMap.has(ih)) {
    stateMap.set(ih, { ready: false, addedAt: Date.now(), error: null });
  }
  torrent.on('infoHash', () => {
    if (!stateMap.has(torrent.infoHash)) {
      stateMap.set(torrent.infoHash, { ready: false, addedAt: Date.now(), error: null });
    }
  });
  torrent.on('metadata', () => {
    // 元数据先行：此刻文件清单已完整，但数据可能 0% —— 和 Webtor 一样
    const st = stateMap.get(torrent.infoHash) || { addedAt: Date.now(), error: null };
    st.ready = true;
    stateMap.set(torrent.infoHash, st);
    console.log('[metadata]', torrent.infoHash, torrent.name, torrent.files.length, '个文件');
    // 持久化 .torrent（≈ torrent-store）：重启后靠它恢复任务列表
    try {
      fs.writeFileSync(path.join(TORRENT_DIR, torrent.infoHash + '.torrent'), torrent.torrentFile);
    } catch (e) { console.error('[persist]', e.message); }
  });
  torrent.on('error', (err) => {
    console.error('[torrent]', torrent.infoHash, err.message);
    const st = stateMap.get(torrent.infoHash);
    if (st) st.error = String(err.message || err);
  });
  return torrent;
}

function fileType(name) {
  const ext = path.extname(name).toLowerCase();
  if (['.mp4', '.webm', '.mkv', '.mov', '.m4v', '.avi'].includes(ext)) return 'video';
  if (['.mp3', '.flac', '.m4a', '.wav', '.ogg'].includes(ext)) return 'audio';
  return 'other';
}

function torrentSummary(t) {
  const st = stateMap.get(t.infoHash) || { ready: false, addedAt: Date.now(), error: null };
  // 元数据超时：明确告诉前端「等太久了」，而不是无限转圈（种子保留，可继续等或删）
  const metadataTimeout = !st.ready && (Date.now() - st.addedAt > METADATA_TIMEOUT_S * 1000);
  return {
    infoHash: t.infoHash,
    name: t.name || null,
    ready: st.ready,
    paused: !!t.paused,
    progress: t.progress,
    downloaded: t.downloaded,
    uploaded: t.uploaded,
    downloadSpeed: t.downloadSpeed,
    uploadSpeed: t.uploadSpeed,
    numPeers: t.numPeers,
    length: t.length || 0,
    error: st.error,
    metadataTimeout,
    files: st.ready
      ? t.files.map((f, i) => ({
          index: i, name: f.name, path: f.path, length: f.length,
          progress: fileProgress(t, f), type: fileType(f.name),
        }))
      : [],
  };
}

// 单文件进度自算，不用 webtorrent 1.9.7 的 f.progress：它的 downloaded
// getter 有个边界 bug——文件末尾正好落在分片边界上时，(offset+length)
// % pieceLength === 0，公式会把最后一个完整分片整段扣掉，文件永远差
// 一个分片到不了 100%（实测：bitfield 全满、'done' 已触发时 8MB 文件
// 只报 0.9375、400MB 文件只报 0.9988）。这里按 bitfield 逐片数本文件
// 字节区间内已校验的字节，和 Webtor v2.1.2「只认已验哈希数据」同口径。
function fileProgress(t, f) {
  if (!f.length || !t.bitfield || !t.pieces) return 0;
  const pl = t.pieceLength;
  const startByte = f.offset;
  const endByte = f.offset + f.length;
  let got = 0;
  const p0 = Math.floor(startByte / pl);
  const p1 = Math.floor((endByte - 1) / pl);
  for (let p = p0; p <= p1; p++) {
    if (!t.bitfield.get(p)) continue;
    const pieceStart = p * pl;
    const pieceEnd = Math.min(pieceStart + pl, t.length);
    got += Math.min(endByte, pieceEnd) - Math.max(startByte, pieceStart);
  }
  return got / f.length;
}

/* ------------------------------ 添加种子：三入口 ------------------------------ */
// 入口一：磁力链 / .torrent 的 URL（JSON）
app.post('/api/add', (req, res) => {
  const input = (req.body && (req.body.input || req.body.magnet || req.body.url) || '').trim();
  if (!input) return res.status(400).json({ error: '缺少磁力链或种子地址' });
  if (!/^(magnet:\?|https?:\/\/)/i.test(input)) {
    return res.status(400).json({ error: '只接受 magnet: 链接或 http(s) 的 .torrent 地址' });
  }
  if (/^magnet:\?/i.test(input) && !/btih:[a-zA-Z0-9]{32,}/i.test(input)) {
    return res.status(400).json({ error: '磁力链无效：缺少合法的 btih infoHash' });
  }
  try {
    const m = input.match(/btih:([a-zA-Z0-9]+)/i);
    if (m) {
      const dup = client.torrents.find((t) => t.infoHash && t.infoHash.toLowerCase() === m[1].toLowerCase());
      if (dup) return res.json(torrentSummary(dup));
    }
    const t = addTorrent(input);
    return res.json({ infoHash: t.infoHash || null, name: t.name || null, ready: false });
  } catch (err) {
    return res.status(500).json({ error: String((err && err.message) || err) });
  }
});

// 入口二：.torrent 文件上传（二进制 body，前端用 fetch 直接发文件字节）
app.post('/api/add-file', express.raw({ type: () => true, limit: '16mb' }), (req, res) => {
  if (!req.body || !req.body.length) return res.status(400).json({ error: '没有收到文件内容' });
  try {
    const t = addTorrent(req.body);
    return res.json({ infoHash: t.infoHash || null, name: t.name || null, ready: false });
  } catch (err) {
    return res.status(400).json({ error: '种子文件解析失败：' + String((err && err.message) || err) });
  }
});

/* ------------------------------ 状态与任务管理 ------------------------------ */
app.get('/api/status', (req, res) => {
  // 全局进度按字节加权自算：webtorrent 1.9.7 的 client.progress 在全部
  // 种子完成时仍返回 0（实测），不可靠，不用它。
  const totalLen = client.torrents.reduce((s, t) => s + (t.length || 0), 0);
  const totalDl = client.torrents.reduce((s, t) => s + (t.downloaded || 0), 0);
  res.json({
    global: {
      progress: totalLen > 0 ? totalDl / totalLen : 0,
      downloadSpeed: client.downloadSpeed,
      uploadSpeed: client.uploadSpeed,
      numTorrents: client.torrents.length,
      numPeers: client.torrents.reduce((s, t) => s + t.numPeers, 0),
    },
    torrents: client.torrents.map(torrentSummary),
  });
});

// 兼容旧接口：只返回种子数组
app.get('/api/torrents', (req, res) => {
  res.json(client.torrents.map(torrentSummary));
});

// 当前生效的可调参数（UI 状态区展示，方便对照实验）
app.get('/api/config', (req, res) => {
  res.json({
    maxPeers: MAX_PEERS,
    readaheadMb: READAHEAD_MB,
    metadataTimeoutS: METADATA_TIMEOUT_S,
    extraTrackers: EXTRA_TRACKERS,
    downloadDir: DOWNLOAD_DIR,
  });
});

app.post('/api/torrent/:infoHash/pause', (req, res) => {
  const t = client.get(req.params.infoHash);
  if (!t) return res.status(404).json({ error: '没有这个种子' });
  t.pause();
  res.json(torrentSummary(t));
});

app.post('/api/torrent/:infoHash/resume', (req, res) => {
  const t = client.get(req.params.infoHash);
  if (!t) return res.status(404).json({ error: '没有这个种子' });
  t.resume();
  res.json(torrentSummary(t));
});

app.delete('/api/torrent/:infoHash', (req, res) => {
  const t = client.get(req.params.infoHash);
  if (!t) return res.status(404).json({ error: '没有这个种子' });
  const ih = t.infoHash;
  const fc0 = focusMap.get(ih);
  if (fc0) { if (fc0.timer) clearTimeout(fc0.timer); focusMap.delete(ih); }
  // 记录各文件在下载目录下的一级目录名，销毁后顺手清掉空壳目录，保持目录整洁
  const topDirs = [...new Set((t.files || []).map((f) => f.path.split('/')[0]).filter(Boolean))];
  t.destroy({ destroyStore: true }, () => {
    stateMap.delete(ih);
    // HLS 制备缓存一并清掉（正在跑的制备先杀进程）
    for (const [k, job] of hlsJobs) {
      if (k.startsWith(ih + ':')) { if (job.proc) { try { job.proc.kill('SIGKILL'); } catch (e) { /* 忽略 */ } } hlsJobs.delete(k); }
    }
    try { fs.rmSync(path.join(HLS_DIR, ih), { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
    for (const d of topDirs) {
      try { fs.rmdirSync(path.join(DOWNLOAD_DIR, d)); } catch (e) { /* 非空或不存在则忽略 */ }
    }
    try { fs.unlinkSync(path.join(TORRENT_DIR, ih + '.torrent')); } catch (e) { /* 已不存在则忽略 */ }
    res.json({ ok: true });
  });
});

/* ------------- Range 流式端点（≈ ServeContent + Reader 优先） ------------ */
const MIME = {
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.srt': 'text/plain; charset=utf-8',
  '.jpg': 'image/jpeg', '.png': 'image/png',
};

app.get('/stream/:infoHash/:index', (req, res) => {
  const t = client.get(req.params.infoHash);
  const st = stateMap.get(req.params.infoHash);
  if (!t || !st || !st.ready) return res.status(404).end('种子或元数据不存在');
  const fileIndex = parseInt(req.params.index, 10);
  const file = t.files[fileIndex];
  if (!file) return res.status(404).end('文件不存在');

  const pieceLength = t.pieceLength;
  const [fileStartPiece, fileEndPiece] = pieceRangeOf(t, file);

  const total = file.length;
  const range = req.headers.range;
  let start = 0;
  let end = total - 1;
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    if (m) {
      if (m[1]) start = parseInt(m[1], 10);
      if (m[2]) end = parseInt(m[2], 10);
      if (start >= total) {
        res.setHeader('Content-Range', `bytes */${total}`);
        return res.status(416).end();
      }
      end = Math.min(end, total - 1);
    }
  }

  // 响应头手写、不带 ETag/Last-Modified：媒体请求绝不能被条件请求
  // 短路成 304 空响应（Webtor self-hosted v2.0.5 的原样教训）
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', MIME[path.extname(file.name).toLowerCase()] || 'application/octet-stream');
  if (req.query.download === '1') {
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`);
  }
  res.setHeader('Content-Length', end - start + 1);
  if (range) {
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
  }
  // HEAD 只回头、不开流、也不进播放独占（express 会把 HEAD 路由进本处理器）
  if (req.method === 'HEAD') return res.end();

  // 播放独占：撤全种子默认选择，只让正在播的文件下（见 enterFocus 注释）。
  // createReadStream 自己还会把本次请求区间提为优先级 1 并对读取点
  // critical 约 1MB——独占解决的是「其他文件抢带宽」这个更上层的问题。
  const fc = enterFocus(t, fileIndex);
  fc.active += 1;

  // 文件头优先：起播时把文件最前面 2 个分片标 critical
  //（容器元数据 moov/头部都在开头，先到才能秒开画面）
  t.critical(fileStartPiece, Math.min(fileEndPiece, fileStartPiece + 1));

  // 预读窗口（对应 Webtor seeder 的 MAX_READAHEAD）：把本次读取点前方
  // READAHEAD_MB 覆盖的分片整段提到优先级 2，播放器往前播时数据已在路上。
  // 拖动（seek）就是发一个新 Range 请求，于是新位置自动获得新窗口。
  {
    const startPiece = fileStartPiece + Math.floor(start / pieceLength);
    const windowPieces = Math.max(1, Math.ceil((READAHEAD_MB * 1024 * 1024) / pieceLength));
    const winEnd = Math.min(fileEndPiece, startPiece + windowPieces - 1);
    if (winEnd >= startPiece) addFocusWindow(t, fc, startPiece, winEnd);
  }

  const stream = file.createReadStream({ start, end });
  stream.on('error', (err) => { console.error('[stream]', err.message); res.destroy(); });
  // 用 res 的 close 而不是 req 的 close：GET 请求没有 body，req 的 close
  // 只代表「请求消息收完」，在某些客户端下会提前触发、误杀正在播的流；
  // res 的 close 才是「响应结束或连接真的断了」。
  res.on('close', () => {
    stream.destroy();
    fc.active -= 1;
    // linger：最后一个读者断开后，独占保留 LINGER_MS 才释放并恢复
    // 全种子背景下载（≈ Webtor READER_LINGER，拖动/重连回来不用重建）
    if (fc.active <= 0) scheduleFocusRelease(t, fc);
  });
  stream.pipe(res);
});

/* ------------- HLS 制备（≈ Webtor 的 content-transcoder） -------------
 * Webtor 官网从不把原文件整条推给播放器：服务端先把视频处理成 HLS
 * （小分片 + 标准编码），播放器只拉分片——这正是它在 iPhone 上稳的原因：
 * Safari 的 AVFoundation 对 HLS 是原生支持，对「一条大文件 Range 流」
 * 则要求数据又快又稳，还对 H.264 的 profile/level 严格卡表（4K60 标
 * L5.1 这类不规范文件会被拒解码、只放声音画面黑；桌面 Chrome 不卡表，
 * 所以同一个文件电脑能播手机不能播）。
 * 本制备层做同样的事：
 *   - 编码已规范（H.264 且 level 容量够装下分辨率×帧率、音轨是 AAC）
 *     → -c copy 只切分片，秒级完成、画质无损；
 *   - 否则 → 转码到 1080p30 H.264 High@L4.2 + AAC（所有 iPhone 都能解
 *     的标准规格），转码产物落盘缓存，第二次播放直接 ready。
 * 制备要求文件已下完（转码读本地完整文件最稳；下载本身在这台机器上
 * 很快）。原文件与 /stream 直出保持不动，HLS 是播放器的首选路径。
 */
import { spawn, execFile } from 'node:child_process';

const HLS_DIR = path.join(DOWNLOAD_DIR, '.hls');
fs.mkdirSync(HLS_DIR, { recursive: true });
// key `${infoHash}:${index}` -> { state, mode, progress, error, proc }
const hlsJobs = new Map();

function hlsDirFor(infoHash, index) { return path.join(HLS_DIR, infoHash, String(index)); }

function ffprobeJson(filePath) {
  return new Promise((resolve, reject) => {
    execFile('ffprobe', ['-v', 'quiet', '-print_format', 'json', '-show_streams', '-show_format', filePath],
      (err, out) => {
        if (err) return reject(err);
        try { resolve(JSON.parse(out)); } catch (e) { reject(e); }
      });
  });
}

function fpsOf(rate) {
  const parts = String(rate || '0/1').split('/').map(Number);
  return parts[1] ? parts[0] / parts[1] : 0;
}

// H.264 level 容量表：[MaxFS(宏块), MaxMBPS(宏块/秒)]——判断声明的 level
// 是否真能装下这条流（分辨率×帧率），装不下 = 不规范文件，苹果会拒解
const H264_LEVEL_CAPS = {
  40: [8192, 245760], 41: [8192, 245760], 42: [8704, 522240],
  50: [22080, 589824], 51: [36864, 983040], 52: [36864, 2073600],
};
function h264LevelOk(v) {
  const lvl = v.level || 0;
  const cap = H264_LEVEL_CAPS[lvl];
  if (!cap || !v.width || !v.height) return false;
  const mbfs = Math.ceil(v.width / 16) * Math.ceil(v.height / 16);
  const mbps = mbfs * (fpsOf(v.avg_frame_rate || v.r_frame_rate) || 25);
  return mbfs <= cap[0] && mbps <= cap[1];
}

function hlsStatus(infoHash, index) {
  const job = hlsJobs.get(infoHash + ':' + index);
  const dir = hlsDirFor(infoHash, index);
  const hasPlaylist = fs.existsSync(path.join(dir, 'index.m3u8'));
  if (!job) {
    if (fs.existsSync(path.join(dir, 'done')) && hasPlaylist) {
      return { state: 'ready', mode: 'cache', progress: 1, playlist: `/hls/${infoHash}/${index}/index.m3u8`, error: null };
    }
    return { state: 'idle', mode: null, progress: 0, playlist: null, error: null };
  }
  return {
    state: job.state, mode: job.mode, progress: job.progress || 0,
    playlist: hasPlaylist ? `/hls/${infoHash}/${index}/index.m3u8` : null,
    error: job.error || null,
  };
}

async function runHlsJob(t, fileIndex, job) {
  const file = t.files[fileIndex];
  const dir = hlsDirFor(t.infoHash, fileIndex);
  const filePath = path.join(DOWNLOAD_DIR, file.path);
  try {
    const probe = await ffprobeJson(filePath);
    const streams = probe.streams || [];
    const v = streams.find((s) => s.codec_type === 'video');
    const a = streams.find((s) => s.codec_type === 'audio');
    if (!v) throw new Error('文件里没有视频轨');
    job.duration = parseFloat((probe.format && probe.format.duration) || 0) || 0;
    const clean = v.codec_name === 'h264' && h264LevelOk(v);
    const args = ['-hide_banner', '-y', '-i', filePath, '-map', '0:v:0', '-map', '0:a:0?'];
    if (clean) {
      job.mode = a && a.codec_name !== 'aac' ? 'copy-fix-audio' : 'copy';
      args.push('-c:v', 'copy');
      if (a && a.codec_name !== 'aac') args.push('-c:a', 'aac', '-b:a', '160k', '-ac', '2');
      else if (a) args.push('-c:a', 'copy');
    } else {
      job.mode = 'transcode';
      args.push(
        '-vf', 'fps=30,scale=-2:min(1080\\,ih)',
        '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'high', '-level', '4.2',
        '-crf', '20', '-maxrate', '10M', '-bufsize', '20M',
        '-c:a', 'aac', '-b:a', '160k', '-ac', '2',
      );
    }
    fs.mkdirSync(dir, { recursive: true });
    args.push(
      '-f', 'hls', '-hls_time', '4', '-hls_playlist_type', 'event',
      '-hls_flags', 'append_list+independent_segments',
      '-hls_segment_filename', path.join(dir, 'seg_%05d.ts'),
      '-progress', 'pipe:2',
      path.join(dir, 'index.m3u8'),
    );
    console.log('[hls] 开始制备', t.infoHash.slice(0, 8), 'file#', fileIndex, '模式', job.mode);
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    job.proc = proc;
    let stderrTail = '';
    proc.stderr.on('data', (chunk) => {
      const text = String(chunk);
      stderrTail = (stderrTail + text).slice(-2000);
      const m = text.match(/out_time_ms=(\d+)/g);
      if (m && job.duration > 0) {
        const last = m[m.length - 1];
        const us = parseInt(last.split('=')[1], 10);
        job.progress = Math.min(0.99, (us / 1e6) / job.duration);
      }
    });
    proc.on('error', (err) => { job.state = 'error'; job.error = 'ffmpeg 启动失败：' + err.message; });
    proc.on('close', (code) => {
      job.proc = null;
      if (code === 0) {
        try { fs.writeFileSync(path.join(dir, 'done'), job.mode); } catch (e) { /* 忽略 */ }
        job.state = 'ready'; job.progress = 1;
        console.log('[hls] 制备完成', t.infoHash.slice(0, 8), 'file#', fileIndex, job.mode);
      } else {
        job.state = 'error';
        job.error = 'ffmpeg 退出码 ' + code + '：' + stderrTail.split('\n').filter(Boolean).slice(-2).join(' ');
        console.error('[hls] 制备失败', job.error);
      }
    });
  } catch (err) {
    job.state = 'error';
    job.error = String((err && err.message) || err);
  }
}

function ensureHlsJob(t, fileIndex) {
  const key = t.infoHash + ':' + fileIndex;
  const existing = hlsJobs.get(key);
  if (existing && (existing.state === 'preparing' || existing.state === 'ready')) return existing;
  const st = hlsStatus(t.infoHash, fileIndex);
  if (st.state === 'ready') {
    const job = { state: 'ready', mode: st.mode, progress: 1, error: null, proc: null };
    hlsJobs.set(key, job);
    return job;
  }
  const file = t.files[fileIndex];
  const job = { state: 'preparing', mode: null, progress: 0, error: null, proc: null };
  if (fileProgress(t, file) < 0.999) {
    job.state = 'waiting-download';
    hlsJobs.set(key, job);
    return job;
  }
  hlsJobs.set(key, job);
  runHlsJob(t, fileIndex, job);
  return job;
}

app.post('/api/hls/:infoHash/:index/start', (req, res) => {
  const t = client.get(req.params.infoHash);
  const st = stateMap.get(req.params.infoHash);
  if (!t || !st || !st.ready) return res.status(404).json({ error: '种子或元数据不存在' });
  const fileIndex = parseInt(req.params.index, 10);
  if (!t.files[fileIndex]) return res.status(404).json({ error: '文件不存在' });
  const job = ensureHlsJob(t, fileIndex);
  // 还在下载的种子：下载完成后下一次 start 自动转入制备
  if (job.state === 'waiting-download' && fileProgress(t, t.files[fileIndex]) >= 0.999) {
    job.state = 'preparing';
    runHlsJob(t, fileIndex, job);
  }
  res.json(hlsStatus(req.params.infoHash, fileIndex));
});

app.get('/api/hls/:infoHash/:index/status', (req, res) => {
  res.json(hlsStatus(req.params.infoHash, parseInt(req.params.index, 10)));
});

app.get('/hls/:infoHash/:index/:file', (req, res) => {
  const name = path.basename(req.params.file);
  if (!/^(index\.m3u8|seg_\d+\.ts)$/.test(name)) return res.status(404).end();
  const p = path.join(hlsDirFor(req.params.infoHash, parseInt(req.params.index, 10)), name);
  if (!fs.existsSync(p)) return res.status(404).end();
  if (name.endsWith('.m3u8')) {
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('Cache-Control', 'no-cache');
  } else {
    res.setHeader('Content-Type', 'video/mp2t');
    res.setHeader('Cache-Control', 'public, max-age=3600');
  }
  res.sendFile(p);
});

app.use(express.static(path.join(__dirname, 'public')));

/* ---------------- 启动恢复（≈ torrent-store 持久化） ---------------------- */
function restoreFromDisk() {
  let files = [];
  try { files = fs.readdirSync(TORRENT_DIR).filter((f) => f.endsWith('.torrent')); } catch (e) { /* 目录为空 */ }
  for (const f of files) {
    try {
      addTorrent(fs.readFileSync(path.join(TORRENT_DIR, f)));
      console.log('[restore]', f);
    } catch (e) { console.error('[restore]', f, e.message); }
  }
  return files.length;
}

app.listen(PORT, () => {
  const n = restoreFromDisk();
  console.log(`webtor-clone 学习版已启动: http://localhost:${PORT}  下载目录=${DOWNLOAD_DIR}  密码门=${AUTH_TOKEN ? '开' : '关'}  恢复种子=${n}`);
  console.log(`参数: MAX_PEERS=${MAX_PEERS}  READAHEAD_MB=${READAHEAD_MB}  METADATA_TIMEOUT_S=${METADATA_TIMEOUT_S}  EXTRA_TRACKERS=${EXTRA_TRACKERS.length} 条`);
});

/* ---------------- 未设密码门时不会用到的登录页（极简） -------------------- */
const LOGIN_HTML = `<!doctype html><html lang="zh" data-theme="dark"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>登录</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0d1015;color:#fff;font-family:system-ui}
form{background:rgba(23,26,33,.6);backdrop-filter:blur(24px) saturate(180%);padding:28px;border-radius:22px;border:1px solid rgba(255,255,255,.14)}
input,button{font-size:16px;padding:10px 14px;border-radius:12px;border:1px solid rgba(255,255,255,.2);background:rgba(255,255,255,.08);color:#fff}
button{background:#30d158;color:#04150a;border:0;font-weight:600;cursor:pointer}</style></head>
<body><form id="f"><h3 style="margin-top:0">webtor-clone 学习版</h3>
<input type="password" id="p" placeholder="访问密码" autocomplete="current-password"> <button>进入</button>
<p id="e" style="color:#ff453a"></p></form>
<script>document.getElementById('f').onsubmit=async(e)=>{e.preventDefault();
const r=await fetch('/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:document.getElementById('p').value})});
if(r.ok)location.reload();else document.getElementById('e').textContent='密码不对';};</script></body></html>`;
