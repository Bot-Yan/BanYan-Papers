#!/usr/bin/env node
/**
 * tree2-files-server.mjs —— tree2 的「文件与清单」服务（零依赖，Node ≥ 18）。
 *
 * 为什么需要它：本站是纯静态站（Astro output: static），清单和界面可以直接托管，
 * 但「文件字节」有两件静态站做不了的事——① 跨域给 pdf.js / Flyfish 客户端读（CORS）；
 * ② 接收上传（静态站没有写权限）。这个服务把这两件事包成一组 /api/tree2/* 接口，
 * 页面用 `?api=http://127.0.0.1:8787` 切换过来，Flyfish 客户端则直接调这些接口。
 *
 * 启动
 *   TREE2_TOKEN=我的口令 node scripts/tree2-files-server.mjs
 *   node scripts/tree2-files-server.mjs --port 8787 --root . --allow-origin http://localhost:4321
 *
 * 接口（全部带 CORS，OPTIONS 预检直接放行）
 *   GET    /api/tree2/collections                           分组索引（public/tree2/data/collections.json）
 *   GET    /api/tree2/collections/:collection                     该分组的完整清单
 *   GET    /api/tree2/storage/:collection                     该分组哪些存储键已有真实字节
 *   GET    /api/tree2/files/:collection?k=<key>&n=<name>      读文件（支持 Range，图片/音频可拖动播放；
 *                                                       ?download=1 → Content-Disposition: attachment）
 *   GET    /api/tree2/files/:collection?h=<sha256>            查内容是否已在库（秒传探测）
 *   PUT    /api/tree2/files/:collection/part?k=<key>&i=0&n=3  上传第 i 片（每片 ≤ 8 MB，可乱序、可重传）
 *   POST   /api/tree2/files/:collection/commit                合并分片 → 校验 sha256 → 落成 key；顺带写进清单
 *   GET    /api/tree2/health                            自检
 *   GET    /s/<存储键>                                  分享落地页（确定性链接：同一文件同一地址）；
 *                                                       音频已注册黑胶页 → 302 到 /music/share/<id>
 *   GET    /s/<短码>?pin=<四位码>                        短链分享（带提取码；错码限流）
 *
 * 鉴权
 *   设置了 TREE2_TOKEN 后，写操作必须带 `Authorization: Bearer <token>` 或 `X-Tree2-Token`；
 *   读操作默认公开（和站点一样），要私开的话加 --private。
 *
 * 存储布局（默认 <repo>/storage/tree2）
 *   objects/<前两位>/<sha256>.<ext>   最终文件（按内容寻址，天然去重）
 *   tmp/<key>/<i>.part                正在接收的分片
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { spawn as cpSpawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import process from 'node:process';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { ArrangeError, planArrangement } from './tree2-arrange.mjs';
import { createWebdavHandler } from './tree2-webdav.mjs';
import { createShortLinkStore, shareLockPage } from './tree2-shortlinks.mjs';
import {
  createIngestPush,
  readUpdateCredentials,
  resolveUpdateEndpoint,
} from './tree2-ingest-push.mjs';
import { assignFolderIds, folderIndex, historicalFolderId, isFolderId, newFolder, rememberFolderChanges, removedFolder } from './tree2-folders.mjs';
import { UPLOG_MAX, makeEvent } from './tree2-uplog.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const MIME = {
  // 网页自己的资源：漏了这些，浏览器会因为 application/octet-stream 拒绝执行 module 脚本和样式
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  // 资料文件
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.doc': 'application/msword',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
  '.csv': 'text/csv; charset=utf-8',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.json': 'application/json; charset=utf-8',
  '.zip': 'application/zip',
};

// ---------------------------------------------------------------- 参数

function parseArgs(argv) {
  const o = {
    port: Number(process.env.PORT || 8787),
    host: process.env.TREE2_HOST || '127.0.0.1',
    root: ROOT,
    store: process.env.TREE2_STORE || path.join(ROOT, 'storage', 'tree2'),
    data: process.env.TREE2_DATA || path.join(ROOT, 'public', 'tree2', 'data'),
    allowOrigin: (process.env.TREE2_ALLOW_ORIGIN || '*').split(',').map((s) => s.trim()).filter(Boolean),
    token: process.env.TREE2_TOKEN || '',
    privateRead: false,
    maxPart: 8 * 1024 * 1024,
    // WebDAV 读缓存上限（MB）。设 0 关闭。客户端虚拟盘打开大 PDF 时随机读很重，
    // 缓存一份在本地盘能显著降低延迟，详见 tree2-webdav.mjs 的 cachePathFor。
    webdavCacheMb: Number(process.env.TREE2_WEBDAV_CACHE_MB || 512),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--port') o.port = Number(next());
    else if (a === '--host') o.host = next();
    else if (a === '--root') o.root = path.resolve(next());
    else if (a === '--store') o.store = path.resolve(next());
    else if (a === '--data') o.data = path.resolve(next());
    else if (a === '--allow-origin') o.allowOrigin = next().split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--token') o.token = next();
    else if (a === '--private') o.privateRead = true;
    else if (a === '--webdav-cache-mb') o.webdavCacheMb = Number(next());
    else if (a === '--help' || a === '-h') {
      console.log('用法见文件头部注释：--port --host --root --store --data --allow-origin --token --private --webdav-cache-mb');
      process.exit(0);
    }
  }
  return o;
}

const cfg = parseArgs(process.argv.slice(2));
// 站点运行时配置（如备案号）只放服务器环境，不进仓库：/etc/treenext.env → systemd EnvironmentFile
cfg.icp = process.env.TREE2_ICP || '';
const OBJECTS = path.join(cfg.store, 'objects');
const TMP = path.join(cfg.store, 'tmp');
const MAX_PARTS = 4096;

// ---------------------------------------------------------------- 工具

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// 清单引用跨分组共享对象，口令额度也跨分组共享。最终入库、清单修改及口令写入共用队列。
let libraryWrites = Promise.resolve();
function writeLibrary(fn) {
  const run = libraryWrites.then(fn);
  libraryWrites = run.catch(() => {});
  return run;
}

async function writeJsonAtomic(file, value, indent = 2) {
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    await fsp.writeFile(tmp, JSON.stringify(value, null, indent));
    await fsp.rename(tmp, file);
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {});
  }
}

// 改名时要保住的扩展名白名单。只认「明确是格式后缀」的那些，
// 不认任意 .ddd —— 否则「化学答案 12.09」里的 .09 会被当成扩展名。
// 长的排前面，保证 .tar.gz 先于 .gz 命中。
const KNOWN_EXT = [
  '.tar.gz', '.tar.bz2', '.tar.xz',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.xlsm', '.ppt', '.pptx',
  '.wps', '.et', '.dps', '.csv', '.txt', '.md', '.rtf', '.odt', '.ods', '.odp',
  '.zip', '.rar', '.7z', '.gz', '.bz2', '.xz', '.tar', '.iso',
  '.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg', '.wma', '.amr', '.ape',
  '.mp4', '.mkv', '.avi', '.mov', '.wmv', '.flv', '.webm',
  '.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp', '.tif', '.tiff', '.svg',
  '.json', '.xml', '.html', '.htm',
];

// ---------------------------------------------------------------- Navidrome 音频直通
// 配置 navidrome.json 的 internal 即启用服务端转发，否则直接读取本地对象。
const AUDIO_EXT = new Set(['.mp3', '.wav', '.m4a', '.ogg', '.flac', '.aac']);
const ND_CFG_FILE = path.join(HERE, '..', 'data', 'navidrome.json');
const ND_MAP_FILE = path.join(HERE, '..', 'data', 'audio-map.json');
const ND_SHARE_FILE = path.join(HERE, '..', 'data', 'share-map.json');
// 分享数据目录：短链注册表与 Navidrome 映射都放这里
const SHARES_DIR = process.env.TREE2_SHARES_DIR || path.join(HERE, '..', 'data');
// 短链分享：/s/<短码>?pin=<四位码>
const SHORTLINKS_FILE = path.join(SHARES_DIR, 'shortlinks.json');
const shortLinks = createShortLinkStore({ sharesFile: SHORTLINKS_FILE, log: (m) => console.log(m) });
const SHARE_ND_FILE = path.join(SHARES_DIR, 'share-nd-map.json');
let ndCache = { cfgMtime: 0, mapMtime: 0, sharesMtime: 0, shareNdMtime: 0, cfg: null, map: null, shares: null, shareNd: null };

async function readJsonCached(file, key, mtimeKey) {
  try {
    const st = await fsp.stat(file);
    if (st.mtimeMs !== ndCache[mtimeKey]) {
      const raw = await fsp.readFile(file, 'utf8');
      ndCache[key] = JSON.parse(raw);
      ndCache[mtimeKey] = st.mtimeMs;
    }
  } catch {
    ndCache[key] = null;
    ndCache[mtimeKey] = 0;
  }
  return ndCache[key];
}

/** 配了内网地址且音频已同步时，返回服务端可直连的流地址。 */
async function navidromeProxyStreamUrl(sha) {
  const cfg = await readJsonCached(ND_CFG_FILE, 'cfg', 'cfgMtime');
  const internal = cfg && (cfg.internal || cfg.internalBase);
  if (!internal || !cfg.user || !cfg.password) return null;
  const map = await readJsonCached(ND_MAP_FILE, 'map', 'mapMtime');
  const id = map && map[sha];
  if (!id) return null;
  const salt = crypto.randomBytes(6).toString('hex');
  const token = crypto.createHash('md5').update(cfg.password + salt).digest('hex');
  const qs = new URLSearchParams({
    u: cfg.user, t: token, s: salt, v: '1.16.1', c: 'tree2', id,
  });
  return `${String(internal).replace(/\/+$/, '')}/rest/stream.view?${qs.toString()}`;
}

/**
 * 服务端代理 Navidrome 的音频流：Range/206 透传（拖动进度靠它），
 * 上游的分块 pipe 给浏览器，字节不在服务端落盘、不进内存。
 */
async function proxyAudioStream(req, res, upstreamUrl) {
  const headers = {};
  if (req.headers.range) headers.Range = req.headers.range;
  // 连接超时只护住「等到响应头」这一段：头到了就撤掉定时器，音乐流本身可以慢慢放，
  // 不会被 30s 卡断；Navidrome 挂死时请求也能及时失败，不至于悬挂占住连接。
  const upstreamCtl = new AbortController();
  const upstreamTimer = setTimeout(() => upstreamCtl.abort(), 30000);
  const disconnect = () => upstreamCtl.abort();
  res.once('close', disconnect);
  if (res.destroyed) disconnect();
  try {
    const upstream = await fetch(upstreamUrl, { method: req.method, headers, redirect: 'error', signal: upstreamCtl.signal });
    clearTimeout(upstreamTimer);
    if (!upstream.ok && upstream.status !== 416) {
      await upstream.body?.cancel();
      throw new HttpError(502, `音频上游返回 HTTP ${upstream.status}`);
    }
    const responseHeaders = { ...cors(req), 'Cache-Control': 'no-store' };
    for (const name of ['content-type', 'accept-ranges', 'content-range', 'content-length']) {
      const value = upstream.headers.get(name);
      if (value != null) responseHeaders[name] = value;
    }
    if (upstream.headers.has('content-encoding')) delete responseHeaders['content-length'];
    res.writeHead(upstream.status, responseHeaders);
    if (!upstream.body) return res.end();
    await pipeline(Readable.fromWeb(upstream.body), res);
  } catch (error) {
    if (res.destroyed) return;
    if (res.headersSent) return res.destroy();
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, '音频上游（Navidrome）暂时无法连接，请稍后重试');
  } finally {
    clearTimeout(upstreamTimer);
    res.off('close', disconnect);
    upstreamCtl.abort();
  }
}

const router = [];
const route = (method, re, fn) => router.push({ method, re, fn });

function cors(req) {
  const origin = req.headers.origin || '';
  const allow = cfg.allowOrigin.includes('*') ? '*' : cfg.allowOrigin.includes(origin) ? origin : '';
  return {
    ...(allow ? { 'Access-Control-Allow-Origin': allow } : {}),
    'Access-Control-Allow-Methods': 'GET, HEAD, PUT, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Tree2, X-Tree2-Token',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, ETag, Content-Disposition, X-Tree2-Sha256',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
}

function json(res, status, body, extra = {}) {
  const buf = Buffer.from(JSON.stringify(body));
  // 默认带上 CORS：Flyfish / 其它域名的页面要能直接 fetch 这些 JSON
  const head = { ...cors(res.req || { headers: {} }), ...extra };
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': buf.length, 'Cache-Control': 'no-store', ...head });
  res.end(buf);
}

function sameToken(given) {
  const want = Buffer.from(cfg.token);
  const got = Buffer.from(String(given || ''));
  return want.length === got.length && timingSafeEqual(want, got);
}

function requireWrite(req) {
  if (!cfg.token) return;
  const h = req.headers.authorization || '';
  const bearer = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!sameToken(bearer) && !sameToken(req.headers['x-tree2-token'])) throw new HttpError(401, '需要上传口令：Authorization: Bearer <token>');
}

function requireRead(req) {
  if (cfg.privateRead) requireWrite(req);
}

/** 可选操作者标记：backend 代理转发时经 X-Tree2-Actor 传入，写进 uplog 便于审计（本机直连时为空）。 */
function actorOf(req) {
  return String(req.headers['x-tree2-actor'] || '').replace(/[^\w.-]/g, '').slice(0, 80);
}

/** 存储键只允许 `<hex2>/<hex64>[.ext]`，防止把读写指到对象目录以外。 */
function safeKey(k) {
  if (!/^[0-9a-f]{2}\/[0-9a-f]{64}(\.[a-z0-9]{1,8})?$/.test(String(k || ''))) throw new HttpError(400, '存储键不合法');
  return String(k);
}

const objPath = (key) => path.join(OBJECTS, safeKey(key));

function safeCollection(y) {
  // 分组 id：历史上是四位年份；现在放宽为「字母/数字/CJK 开头的短 id」
  //（如任意字符串 id 均可），让这类合集能与普通分组平级。名字沿用 safeCollection
  //（调用点多，避免大面积改动）。id 在 URL 路径里是百分号编码的，先解码
  // 再校验；禁止 . / \ 与空白：id 会拼进清单文件名，不能留路径穿越的口子。
  let s = String(y || '').trim();
  try { s = decodeURIComponent(s); } catch { throw new HttpError(400, '分组 id 不合法'); }
  s = s.trim();
  if (!/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,31}$/u.test(s)) throw new HttpError(400, '分组 id 不合法');
  return s;
}

/**
 * 两个集合，别混：
 *   manifestKeys —— 清单里登记过的存储键（可能有文件，也可能还没传）
 *   objectKeys   —— 磁盘上真实存在的对象（只有这些能预览/下载）
 * 清单扫描缓存 30 秒；对象目录每次读（readdir 很便宜），上传完立刻就能预览。
 */
const manifestCache = new Map();

async function manifestKeys(collection) {
  const hit = manifestCache.get(collection);
  if (hit && Date.now() - hit.at < 30000) return hit.keys;
  const keys = new Set();
  const manifest = await readManifestFile(collection).catch(() => null);
  const walk = (node) => {
    for (const c of node.c || []) {
      if (c.t === 'd') walk(c);
      else if (c.k) keys.add(c.k);
    }
  };
  for (const batch of (manifest && manifest.items) || []) walk(batch.tree);
  manifestCache.set(collection, { keys, at: Date.now() });
  return keys;
}

async function objectKeys() {
  const keys = new Set();
  for (const d of await fsp.readdir(OBJECTS).catch(() => [])) {
    if (!/^[0-9a-f]{2}$/.test(d)) continue;
    for (const f of await fsp.readdir(path.join(OBJECTS, d)).catch(() => [])) {
      if (!f.endsWith('.tmp')) keys.add(`${d}/${f}`);
    }
  }
  return keys;
}

// 秒传探测是公开接口，每次全量 readdir 对象库太重：加个短 TTL 缓存。
// 提交入库 / 引用清理会主动失效，缓存期间对象只会「多算存在」不会漏报；
// 万一漏报，客户端也会降级成分片上传，不影响正确性。
let objKeysCache = { keys: null, at: 0 };
async function objectKeysCached() {
  if (objKeysCache.keys && Date.now() - objKeysCache.at < 10000) return objKeysCache.keys;
  const keys = await objectKeys();
  objKeysCache = { keys, at: Date.now() };
  return keys;
}
function invalidateObjectKeys() {
  objKeysCache = { keys: null, at: 0 };
}

async function readManifestFile(collection) {
  return JSON.parse(await fsp.readFile(path.join(cfg.data, `${safeCollection(collection)}.json`), 'utf8'));
}

// ---- 清单树统计（唯一实现） ----
// countFiles/countDirs/sumBytes 之前在 remove / rename / batch / attach 里各抄了一份，
// 已经抄丢过东西（rename 忘了更新 totals）；统一走下面这几个 + recalcManifestStats。
const countTreeFiles = (n) => (n.c || []).reduce((x, c) => x + (c.t === 'd' ? countTreeFiles(c) : 1), 0);
const countTreeDirs = (n) => (n.c || []).reduce((x, c) => x + (c.t === 'd' ? countTreeDirs(c) + 1 : 0), 0);
const sumTreeBytes = (n) => (n.c || []).reduce((x, c) => x + (c.t === 'd' ? sumTreeBytes(c) : c.s || 0), 0);

/** 写盘前统一重算：每个集合的 files/dirs/bytes + 全部分组 totals。 */
function recalcManifestStats(manifest) {
  for (const b of manifest.items || []) {
    b.files = countTreeFiles(b.tree);
    b.dirs = countTreeDirs(b.tree);
    b.bytes = sumTreeBytes(b.tree);
  }
  manifest.totals = manifest.totals || {};
  manifest.totals.files = (manifest.items || []).reduce((n, b) => n + b.files, 0);
  manifest.totals.bytes = (manifest.items || []).reduce((n, b) => n + b.bytes, 0);
  // 条目数不在这里存。`totals.batches` 是 batch→item 改名前的旧字段名，
  // 改名后没有对应实现，历史清单里残留的值永远是旧的（实测卡在 21、实际 23 条），
  // 曾骗过 eea-bot 的状态抬头。既然 items 数组本身就是权威，就别再维护一个副本：
  // 需要条目数的消费端直接用 `manifest.items.length` / `items` 长度。
  // 存量清单里若还留着 batches 字段，当它不存在即可（本项目已无任何代码读它）。
  delete manifest.totals.batches;
}

// ---------------------------------------------------------------- 接口：清单

route('GET', /^\/api\/tree2\/collections$/, async (req, res) => {
  requireRead(req);
  const raw = await fsp.readFile(path.join(cfg.data, 'collections.json'), 'utf8').catch(() => '{"schema":"tree2/2","collections":[]}');
  const index = JSON.parse(raw);
  // collections.json 是**构建时**生成的静态文件，里面的 items / files / bytes
  // 只在构建那一刻算过一次，之后上传、删除、新建 folder 都不会回写它。
  // 实测 2026-12-10：它写着 2027 有 21 条目 / 406 文件，而实时 index 是 23 / 423。
  // 前端只靠它拿「有哪些资料库」（id/title），但把过期的数字一起发出去，
  // 任何照着数字做判断的调用方都会算错。这里用各集合的真实清单现算一遍覆盖掉。
  index.collections = await Promise.all((index.collections || []).map(async (meta) => {
    const manifestRaw = await fsp.readFile(
      path.join(cfg.data, `${meta.id}.json`), 'utf8').catch(() => null);
    if (!manifestRaw) return meta;
    let manifest;
    try { manifest = JSON.parse(manifestRaw); } catch { return meta; }
    const items = manifest.items || [];
    let files = 0;
    let bytes = 0;
    for (const b of items) {
      // 优先用清单里已算好的值；没有就现场数（老清单可能缺字段）
      files += typeof b.files === 'number' ? b.files : countTreeFiles(b.tree);
      bytes += typeof b.bytes === 'number' ? b.bytes : sumTreeBytes(b.tree);
    }
    // subtitle 是构建时写死的展示串（数字是当时的快照），不再回传；
    // 展示文案由前端用现算的 items / files / bytes 拼（单位文案留在前端）。
    const { subtitle: _staleSubtitle, ...rest } = meta;
    return {
      ...rest,
      title: manifest.title || meta.title,
      items: items.length,
      files,
      bytes,
      updatedAt: meta.updatedAt,
    };
  }));
  json(res, 200, index, { 'Cache-Control': cfg.privateRead ? 'no-store' : 'no-cache' });
});

route('GET', /^\/api\/tree2\/collections\/([^/]+)$/, async (req, res, [, collection]) => {
  requireRead(req);
  const raw = await fsp.readFile(path.join(cfg.data, `${safeCollection(collection)}.json`), 'utf8').catch(() => null);
  if (!raw) throw new HttpError(404, '该分组的清单还没生成');
  // 清单只在增删文件时才变：给内容算 ETag，浏览器每次进站带着 If-None-Match 来验证，
  // 没变就 304 空响应——以前是每次全量重拉（gzip 后 ~87KB × 每次进站，9 天 243 MB）
  const etag = `"${createHash('sha1').update(raw).digest('hex').slice(0, 20)}"`;
  const cacheControl = cfg.privateRead ? 'no-store' : 'no-cache';
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ...cors(req), ETag: etag, 'Cache-Control': cacheControl });
    return res.end();
  }
  // 在线标记：有真实字节的文件节点带 o=1，前端拿节点就能判断能不能预览，
  // 不必再拉一遍 /storage/:collection 的全量键列表（那一份 gzip 后也有 16~53KB）。
  // 对象集合只有随清单增删才变，所以标记与 ETag 一致，304 语义不受影响。
  const objects = await objectKeysCached();
  const manifest = JSON.parse(raw);
  const markOnline = (n) => {
    for (const c of n.c || []) {
      if (c.t === 'd') markOnline(c);
      else if (c.k && objects.has(c.k)) c.o = 1;
    }
  };
  for (const b of manifest.items || []) {
    markOnline(b.tree || {});
    // 派生字段：考试简称（不写回清单，见 examAbbrOf）
    b.abbr = examAbbrOf(b.name);
  }
  res.writeHead(200, { ...cors(req), 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': cacheControl, ETag: etag });
  res.end(JSON.stringify(manifest));
});

// 轻量分组索引：集合名单 + 计数 + 在线数 + 最近新增，不含整棵目录树。
// 主页/左树首屏只拉这份（几 KB），点开哪个集合再拉哪个集合的子树；
// 搜索/收藏/文件深链才回退到上面的整份清单。

// ---------------------------------------------------------------- 集合完成度
// 「全科齐」的判据（与 Console 侧一致，改这里就要同步改 src/scripts/tree2.ts）：
//   福建卷：集合里出现过的每个学科都要「试卷 + 答案」配对（听力可选）
//   省外卷：只看语文、数学、英语三科
// 放在服务端算，index 接口直接返回 done：Console 打开面板时不必再拉整个分组清单
// 遍历整棵树（那样每个分组要传 95KB+）。
const T2_PAPER_WORDS = ['原卷', '试卷', '试题', '真卷', '题库'];
const T2_ANSWER_WORDS = ['答案', '解析', '详解', '评分细则', '细则', '评分参考', '评分说明', '参考答案', '参考译文', '阅卷', '答题'];
const T2_HARD_JUNK = ['答题卡', '彩卡', '细目表', '切线', '单词', '必看', '词汇整理', '参考学校', '考试信息', '名单', '成绩', '组卷建议', '语料'];
const T2_AUDIO_EXT = /\.(mp3|wav|m4a|aac|flac|ogg)$/i;
const T2_DOC_EXT = /\.(pdf|doc|docx|wps|zip|rar|7z)$/i;
const SECTION_ORDER = 'ABCDEFGHZ';

// 文件类型归类，与前端 preview.js 的 kindOf 保持一致（首页的「X 份 PDF / X 份 Word」
// 统计用）。这是**现算值**，不写进清单——清单里的 kinds 是构建时的快照，
// 上传/删除后不会回写（实测 2027 的 kinds 合计 406 而实际 446 个文件）。
const T2_WORD_EXT = new Set(['docx', 'docm', 'dotx']);
const T2_SHEET_EXT = new Set(['xlsx', 'xlsm', 'xls', 'xlsb', 'ods', 'csv', 'tsv']);
const T2_IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'svg', 'ico']);
const T2_AUDIO_KIND_EXT = new Set(['mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac']);
const T2_TEXT_EXT = new Set([
  'txt', 'md', 'markdown', 'json', 'xml', 'html', 'htm', 'css', 'js', 'ts',
  'py', 'c', 'h', 'cpp', 'java', 'go', 'rs', 'sql', 'sh', 'ps1', 'ini', 'cfg',
  'conf', 'yaml', 'yml', 'toml', 'log', 'tex', 'srt', 'csv', 'tsv',
]);
const T2_ARCHIVE_EXT = new Set(['zip', 'rar', '7z', 'tar', 'gz', 'tgz']);

function kindOf(name) {
  const m = /\.([^./\\]+)$/.exec(String(name || ''));
  const e = (m ? m[1] : '').toLowerCase();
  if (e === 'pdf') return 'pdf';
  if (T2_WORD_EXT.has(e)) return 'docx';
  if (T2_SHEET_EXT.has(e)) return 'sheet';
  if (e === 'pptx' || e === 'ppsx' || e === 'pptm') return 'slides';
  if (T2_IMAGE_EXT.has(e)) return 'image';
  if (T2_AUDIO_KIND_EXT.has(e)) return 'audio';
  if (T2_TEXT_EXT.has(e)) return 'text';
  if (T2_ARCHIVE_EXT.has(e)) return 'archive';
  if (e === 'doc' || e === 'dot' || e === 'wps') return 'legacy-doc';
  if (e === 'ppt' || e === 'pps') return 'legacy-ppt';
  return 'other';
}
const T2_KINDS = new Set(['pdf', 'docx', 'sheet', 'slides', 'image', 'audio', 'text', 'archive', 'legacy-doc', 'legacy-ppt', 'other']);

/** 统计整份清单里各类型的文件数（现算，不读 manifest.kinds 的陈旧快照）。 */
function countKinds(manifest) {
  const out = {};
  const walk = (n) => {
    for (const c of n.c || []) {
      if (c.t === 'd') walk(c);
      else {
        const k = kindOf(c.n);
        out[k] = (out[k] || 0) + 1;
      }
    }
  };
  for (const b of manifest.items || []) walk(b.tree || {});
  return out;
}

/** 集合根目录是否是省外卷（无字母前缀）。 */
const isProvincial = (name) => !SECTION_ORDER.includes(String(name[0] || '').toUpperCase());

/**
 * 考试简称：从条目名现算，只用于展示（阶段页标题行、首页阶段卡片）。
 *
 * 条目名形如「批次编号 + 简称 + （日期） + 全名」：
 *   D3福高12月（2026.12）福州高级中学2027届高三12月月考 → 福高12月
 *   安徽天一大联考11月（2026.11） → 安徽天一大联考11月
 * 没有日期括号时取到「20XX届」前面一段（安徽A10联盟2027届… → 安徽A10联盟）。
 *
 * ⚠️ 2026-12-14 站主：以前阶段说明写在清单的 sections[].note 里（从 2026 复制来的
 * 静态文字，2027 的 D 还写着上一年的「六校联考、T8测评」）。改为从条目名现算，
 * 条目增删改名都自动跟上，不再过期。**不写回清单**。
 */
const examAbbrOf = (name) => {
  const s = String(name || '').trim();
  // 原始条目名常带「~ / ～」标记（如「金科10月联考~（2025.10）…」），简称里不显示
  const tidy = (t) => t.replace(/^[\s~～]+|[\s~～]+$/g, '');
  // 批次编号：A1..H12 / Z（Z 常跟【学科】），不要误伤以字母开头的考试名（T8联考…）
  const rest = s.replace(/^[A-HZ]\d+\s*/, '').replace(/^Z(?=[【\u4e00-\u9fa5])/, '').trim();
  // 日期括号（允许区间，如（2026.3.30-4.1））
  const byDate = /^(.*?)[（(]\s*\d{4}\s*[.\-/年]\s*\d{1,2}[^（）()]{0,24}[）)]/.exec(rest);
  if (byDate && tidy(byDate[1])) return tidy(byDate[1]);
  const byYear = /^(.*?)(?=\d{4}届)/.exec(rest);
  if (byYear && tidy(byYear[1])) return tidy(byYear[1]);
  return tidy(rest) || s;
};

/**
 * 找出「合集型」集合里真正代表各场次的子目录。
 *
 * 有些集合是把一批独立的考试打包在一起（「浙江省11月9场联考+质检」、
 * 「省质检10个地市卷」），父集合本身只是个壳，内容全在各子目录里。
 * 这类父集合在网页上保留成一整块更好浏览（拆开会把列表撑得很长），
 * 但接口（Console 的覆盖矩阵、Bot 的订阅）需要逐场可见——两边都用这个函数判定。
 *
 * 只有同时满足以下条件才拆：
 *   1. 父集合根目录下没有**内容文件**（有资料文件说明主体在本层，子目录只是补充）；
 *      但 清单.md / README 这类说明性文件不算——合集常放一份清单记录各场考试信息；
 *   2. 子目录数量 ≥ 2（只有一个子目录时拆开等于把名字换一遍，没有意义）；
 *   3. 子目录名不是「纯学科分类」（「地理」「化学」这种是分科，不是分场）。
 *
 * 反例（不拆）：A1 福州一检 / 数学（重庆八中模拟二）、物理（厦门质检）
 *   —— 周考借用了别的卷子，主体仍在本批根目录。
 *
 * 命名（2026-12-10 统一为 folder）：对外参数是 `expand=folder`、字段是 `folders`，
 * 代码里的函数/变量也从 subgroup 改成 folder。"子组"只是中文表述，
 * 它不是第三个层级——物理上就是条目下的一层 folder。
 *
 * @param {{c?: Array}} tree 集合的目录树
 * @returns {Array} 代表各场次的子目录节点；不是合集时返回空数组
 */
function folderDirs(tree) {
  const children = (tree && tree.c) || [];
  const subdirs = children.filter((c) => c.t === 'd');
  // 根目录的「说明性文件」不算内容——合集常放一份 清单.md / README 记录各场信息，
  // 它的存在不代表主体资料在本层，不能因此判定「不是合集」。
  // 注意：中文后面不能跟 \b（汉字和 "." 之间不构成单词边界），只匹配前缀即可。
  const CONTENT = /\.(md|txt|json|yml|yaml)$/i;
  const README = /^(清单|说明|目录|README|readme|index)/i;
  const rootFiles = children.filter((c) =>
    c.t === 'f' && !(CONTENT.test(c.n || '') && README.test(c.n || '')));
  if (rootFiles.length > 0) return [];
  const isSubjectDir = (name) => {
    const bracket = /^(.*?)[（(]([^）)]*)[）)]\s*$/.exec(name);
    const core = (bracket ? bracket[1] : name).trim();
    if (!T2_SUBJECTS.includes(core)) return false;
    // 「地理（省质检）」这种括号里带考试词的，是分科目录里再分场，仍算学科目录
    const SUBGROUP_HINT = /(\d{4}|届|考试|检测|联考|模拟|一模|二模|质检|期中|期末|月考|周考|调研)/;
    return !(bracket && SUBGROUP_HINT.test(bracket[2]));
  };
  const folders = subdirs.filter((sub) => !isSubjectDir(sub.n));
  return folders.length >= 2 ? folders : [];
}

/** 从文件名 + 祖先目录推断这一批里每个学科有没有试卷/答案，返回 学科 → {paper, answer, listen}。 */
function subjectDetail(tree, batchName, extraSubjects = []) {
  const detail = new Map();
  const files = [];
  const walk = (node, ancestorDirs, siblingNames) => {
    const children = node.c || [];
    const names = children.map((c) => c.n);
    for (const c of children) {
      if (c.t === 'd') walk(c, [...ancestorDirs, c.n], names);
      else files.push({ name: c.n, dirs: ancestorDirs, siblings: names });
    }
  };
  walk(tree || {}, [], []);
  // 仅 Z 集合把集合名当学科上下文（Z【英语】是真实学科标记）；
  // extraSubjects 用于「子目录名本身就是学科」的结构（如 G2 省质检按「地理」「化学」分目录）。
  const batchSubjs = [...extraSubjects, ...(/^Z/.test(batchName) ? T2_SUBJECTS.filter((s) => batchName.includes(s)) : [])];
  for (const file of files) {
    const base = file.name.replace(/\.[a-z0-9]+$/i, '');
    let subjects = T2_SUBJECTS.filter((s) => base.includes(s));
    if (!subjects.length) {
      const set = new Set(batchSubjs);
      // 跳过「缺X」这类反义目录，否则「缺历史」会被当成历史试卷
      for (const dir of file.dirs) {
        if (dir.includes('缺')) continue;
        for (const s of T2_SUBJECTS) if (dir.includes(s)) set.add(s);
      }
      subjects = set.size
        ? [...set]
        : T2_SUBJECTS.filter((s) => file.siblings.some((n) => n !== file.name && n.includes(s)));
    }
    if (!subjects.length) continue;
    const isAudio = T2_AUDIO_EXT.test(file.name);
    const isListen = isAudio || base.includes('听力');
    const junk = T2_HARD_JUNK.some((w) => file.name.includes(w));
    if (junk) continue;
    let isPaper = !isAudio && T2_PAPER_WORDS.some((w) => file.name.includes(w));
    const isAnswer = T2_ANSWER_WORDS.some((w) => file.name.includes(w));
    // 排除法兜底：既不是答案也不是听力、又没被 HARD_JUNK 排除的文档，就是试卷正文。
    // 很多卷子叫「语文安徽高三11月期中.pdf」，不含「试卷/试题」字样，
    // 只靠关键词会把它漏判成「没有试卷」。
    if (!isPaper && !isAnswer && !isListen && T2_DOC_EXT.test(file.name)) isPaper = true;
    if (!isPaper && !isAnswer && !isListen) continue;
    for (const subj of subjects) {
      const cell = detail.get(subj) || { paper: false, answer: false, listen: false };
      if (isPaper) cell.paper = true;
      if (isAnswer) cell.answer = true;
      // 听力只有英语/日语有意义（与前端 SUBJECTS[].listen 一致），其余科忽略
      if (isListen && (subj === '英语' || subj === '日语')) cell.listen = true;
      detail.set(subj, cell);
    }
  }
  return detail;
}

/** 这一批是否「全科齐」。
 *
 * ⚠️ 2026-12-13 站主反馈：「缺政治历史还是提示 Done」。
 * 原实现是 `[...detail.keys()]` —— 只要求**树上出现过的**学科齐全。
 * 后果：D3 福高12月里压根没有政治、历史文件，这两个学科就不进 detail，
 * 于是「语文数学英语物理化学生物地理」七科齐了就直接 Done，
 * 缺失的政治历史永远发现不了。B4 恰好九科都在，才会被要求九科齐 ——
 * 同一个资料库里两个条目用了两套标准。
 *
 * 现在：**省内卷按固定学科集判**（高考九科），缺哪科都算没完成。
 * 省外卷仍只看语数英（那边本来就不考全部九科）。
 */
const T2_FULL_SUBJECTS = ['语文', '数学', '英语', '物理', '化学', '生物', '政治', '历史', '地理'];

function itemDone(tree, batchName, extraSubjects = []) {
  const detail = subjectDetail(tree, batchName, extraSubjects);
  const names = isProvincial(batchName)
    ? [`语文`, `数学`, `英语`]
    : T2_FULL_SUBJECTS;
  return names.every((n) => {
    const cell = detail.get(n);
    return Boolean(cell && cell.paper && cell.answer);
  });
}

route('GET', /^\/api\/tree2\/collections\/([^/]+)\/index$/, async (req, res, [, collection], url) => {
  requireRead(req);
  collection = safeCollection(collection);
  // expand=folder：把「合集型」集合（如「浙江省11月9场联考」）里的各 folder
  // 摊平成独立条目，方便 Console / Bot 逐个看收集进度。
  // 网页左树不传这个参数——它保留大文件夹，点箭头缩进展开各 folder。
  // 旧参数名 expand=subgroups 已移除，不保留兼容别名。
  const expandFolder = url && url.searchParams.get('expand') === 'folder';
  const raw = await fsp.readFile(path.join(cfg.data, `${collection}.json`), 'utf8').catch(() => null);
  if (!raw) throw new HttpError(404, '该分组的清单还没生成');
  const manifest = JSON.parse(raw);
  const objects = await objectKeysCached();
  const freshCutoff = Date.now() - 8 * 86400000;
  const recent = [];
  const items = (manifest.items || []).flatMap((b) => {
    // 统计 + 最近新增：对整棵子树走一遍。合集型父集合走下面的摊平分支，
    // 由每个子场次各自调用 walkSub 统计，所以这里的 walk 只给普通集合用。
    let online = 0;
    const walk = (n, folder) => {
      for (const c of n.c || []) {
        if (c.t === 'd') walk(c, `${folder}/${c.n}`);
        else {
          if (c.k && objects.has(c.k)) online++;
          if (c.k && c.w && Date.parse(c.w) >= freshCutoff) {
            recent.push({ n: c.n, k: c.k, s: c.s || 0, e: c.e || '', w: c.w, o: objects.has(c.k) ? 1 : 0, folder });
          }
        }
      }
    };

    // 合集型集合（「浙江省11月9场联考」这类）摊平：每个 folder 各算一个集合。
    // 只在带 expand=folder 时生效——网页左树要保留大文件夹形式（点箭头缩进展开），
    // Console / Bot 需要逐个看进度，所以它们显式带上这个参数。
    const folders = expandFolder ? folderDirs(b.tree) : [];
    if (folders.length) {
      const rows = folders.map((sub) => {
        const bytes = sumTreeBytes(sub);
        const files = countTreeFiles(sub);
        // 这个 folder 自己的在线文件数与最近新增（recent 里带上它自己的路径前缀）
        let subOnline = 0;
        const walkFolder = (n, folder) => {
          for (const c of n.c || []) {
            if (c.t === 'd') walkFolder(c, `${folder}/${c.n}`);
            else {
              if (c.k && objects.has(c.k)) subOnline++;
              if (c.k && c.w && Date.parse(c.w) >= freshCutoff) {
                recent.push({ n: c.n, k: c.k, s: c.s || 0, e: c.e || '', w: c.w, o: objects.has(c.k) ? 1 : 0, folder });
              }
            }
          }
        };
        walkFolder(sub, `${b.name}/${sub.n}`);
        // folder 只判「本组涉及的学科」是否试卷+答案配对，不套省外卷只看语数英的规则
        const subCtx = T2_SUBJECTS.filter((x) => sub.n.includes(x));
        const detail = subjectDetail(sub, sub.n, subCtx);
        const subDone = detail.size > 0 && [...detail.values()].every((c) => c && c.paper && c.answer);
        return {
          // folder 名可能不含父条目名（「杭州一模…」），带上 parentName 便于调用方知道归属
          name: sub.n,
          parentName: b.name,
          isFolder: true,
          abbr: examAbbrOf(sub.n),
          section: b.section, type: b.type, date: b.date,
          files, dirs: (sub.c || []).filter((c) => c.t === 'd').length, bytes,
          subj: subCtx,
          folderId: sub.folderId,
          path: `${b.name}/${sub.n}`,
          tree: { n: sub.n, t: 'd', folderId: sub.folderId, p: sub.p },
          online: subOnline,
          done: subDone,
        };
      });

      // 父条目根目录下的直属文件（典型是 清单.md）不能因为摊平就消失：
      // folderDirs() 判定合集时把「说明性文件」排除在内容文件之外，
      // 所以根下可能还躺着文件。以前这里直接 return 子 folder 行，
      // 那些直属文件既不在任何子行里、父行也不再出现，白白少算。
      // 实测 2027：父行 files=14，子 folder 合计 13，差的就是 清单.md。
      // 这里补一条「直属文件」行，保证 sum(展开后 files) == 父条目 files。
      const ownFiles = (b.tree && b.tree.c || []).filter((c) => c.t === 'f');
      if (ownFiles.length) {
        let ownOnline = 0;
        let ownBytes = 0;
        for (const f of ownFiles) {
          ownBytes += f.s || 0;
          if (f.k && objects.has(f.k)) ownOnline++;
        }
        rows.push({
          // 用父条目名 + 后缀，避免和任何子 folder 重名；调用方靠 isFolder/parentName 区分
          name: `${b.name} · 直属文件`,
          parentName: b.name,
          isFolder: false,
          directFiles: true,
          abbr: examAbbrOf(b.name),
          section: b.section, type: b.type, date: b.date,
          files: ownFiles.length,
          dirs: 0,
          bytes: ownBytes,
          subj: [],
          folderId: (b.tree || {}).folderId,
          path: b.name,
          tree: { n: b.name, t: 'd', folderId: (b.tree || {}).folderId, p: (b.tree || {}).p },
          online: ownOnline,
          done: false,
        });
      }
      return rows;
    }

    walk(b.tree || {}, b.name);
    return [{
      name: b.name, section: b.section, type: b.type, date: b.date,
      // 考试简称由条目名现算（见 examAbbrOf）；前端阶段页/阶段卡片直接显示，
      // 不在清单里存（改条目名后自动变，不会像旧 note 那样停在上一年的内容）。
      abbr: examAbbrOf(b.name),
      files: b.files, dirs: b.dirs, bytes: b.bytes, subj: b.subj || [],
      folderId: (b.tree || {}).folderId,
      tree: { n: b.name, t: 'd', folderId: (b.tree || {}).folderId, p: (b.tree || {}).p },
      online,
      // 全科试卷+答案配对齐了没有：Console 顶层列表的红勾直接用这个，不再自己遍历
      done: itemDone(b.tree, b.name),
    }];
  });
  recent.sort((a, b) => String(b.w).localeCompare(String(a.w)));
  recent.length = Math.min(recent.length, 60);
  const onlineTotal = items.reduce((n, b) => n + b.online, 0);
  json(res, 200, {
    schema: manifest.schema, collection: manifest.collection, title: manifest.title,
    totals: { ...(manifest.totals || {}), online: onlineTotal },
    sections: manifest.sections, kinds: countKinds(manifest), generatedAt: manifest.generatedAt,
    items, recent,
  }, { 'Cache-Control': cfg.privateRead ? 'no-store' : 'no-cache' });
});

// 单个集合的子树：左树展开 / 目录页才拉（gzip 后中位 ~2KB，最大 ~11KB）。
// 子树自带 ETag：只改了一个集合时，其它集合的 304 不受影响。
// 第二段既可以是集合 folderId，也可以是集合名（早期数据没分配 folderId 也能用）。
// 覆盖矩阵：一个分组所有集合的「学科 × 试卷/答案/听力」网格，一次返回。
// 之前 Console 要逐个拉 /items/:id（单个资料库 53 个条目 ≈ 53 个请求、180KB），
// 只为把这些信息压成一张布尔表；这里直接算好，单个分组压缩后仅几 KB。
route('GET', /^\/api\/tree2\/collections\/([^/]+)\/matrix$/, async (req, res, [, collection]) => {
  requireRead(req);
  collection = safeCollection(collection);
  const raw = await fsp.readFile(path.join(cfg.data, `${collection}.json`), 'utf8').catch(() => null);
  if (!raw) throw new HttpError(404, '该分组的清单还没生成');
  const manifest = JSON.parse(raw);
  const subjects = T2_SUBJECTS;
  // 一批里若用子目录分了好几个子组（如「浙江9场联考」「省质检10个地市卷」），
  // 直接汇总会把它们压成一行、看不出哪个子组没齐。这种情况拆成子行：
  // 父行仍给出整体结论，children 里逐个子组给明细。
  const packCells = (detail) => subjects.map((name) => {
    const cell = detail.get(name);
    // 每科一个 [试卷, 答案, 听力] 三元组压成一个整数（bit0 试卷 bit1 答案 bit2 听力）
    return (cell && cell.paper ? 1 : 0) | (cell && cell.answer ? 2 : 0) | (cell && cell.listen ? 4 : 0);
  });
  // 只保留根目录下的文件，砍掉子目录：合集型批次（「浙江9场联考」）的父行是个空壳容器，
  // 内容都在各 folder 里、且已单独成行；父行再递归汇总就是重复计算，会出现
  // 「父行有绿格但自己一个文件都没有」的错位。
  const ownOnly = (tree) => ({ ...tree, c: (tree.c || []).filter((c) => c.t !== 'd') });
  const rows = (manifest.items || []).map((b) => {
    const tree = b.tree || {};
    const folders = folderDirs(tree);
    // 有 folder 时父行只算自己的直属文件；没有 folder 时照常看整棵树
    const scope = folders.length ? ownOnly(tree) : tree;
    const detail = subjectDetail(scope, b.name);
    const row = {
      name: b.name,
      folderId: tree.folderId,
      provincial: isProvincial(b.name),
      done: itemDone(scope, b.name),
      cells: packCells(detail),
    };
    // 「子目录」的含义有两种，只有整批按 folder/地区分包时才拆成子行——
    // 判定规则集中在 folderDirs()，index 接口的摊平用的是同一套。
    if (folders.length) {
      row.children = folders.map((sub) => {
        // folder 自带学科上下文的可能性低，条目名不带进来，避免把父名里的学科灌进每个 folder
        // 子目录名若直接是学科（「地理」「化学」），把它当学科上下文，
        // 否则子目录里那些不含学科名的文件（「答案（福州）.pdf」）会归属不到学科。
        const subCtx = T2_SUBJECTS.filter((name) => sub.n.includes(name));
        const childDetail = subjectDetail(sub, sub.n, subCtx);
        // folder 是条目内部的场比赛，不套「省外卷只看语数英」的规则
        // （子目录叫「地理」时首字不是字母，会被误判成省外卷而永远不齐）。
        // 判据统一用「本组涉及的学科都要试卷+答案配对」。
        const childDone = childDetail.size > 0
          && [...childDetail.keys()].every((name) => {
            const cell = childDetail.get(name);
            return Boolean(cell && cell.paper && cell.answer);
          });
        return {
          name: sub.n,
          folderId: sub.folderId,
          provincial: false,
          done: childDone,
          cells: packCells(childDetail),
        };
      });
    }
    return row;
  });
  json(res, 200, { schema: manifest.schema, collection: manifest.collection, subjects, rows }, { 'Cache-Control': cfg.privateRead ? 'no-store' : 'no-cache' });
});

route('GET', /^\/api\/tree2\/collections\/([^/]+)\/items\/([^/]+)$/, async (req, res, [, collection, rawBatchId]) => {
  requireRead(req);
  collection = safeCollection(collection);
  let id = rawBatchId;
  try { id = decodeURIComponent(rawBatchId); } catch { /* 原样用 */ }
  const manifest = await readManifestFile(collection).catch((error) => {
    if (error.code === 'ENOENT') throw new HttpError(404, '该分组的清单还没生成');
    throw error;
  });
  const item = (manifest.items || []).find((b) => (b.tree || {}).folderId === id)
    || (manifest.items || []).find((b) => b.name === id);
  if (!item) throw new HttpError(404, '集合不存在或已移除');
  const objects = await objectKeysCached();
  const tree = item.tree || {};
  const markItemOnline = (n) => {
    for (const c of n.c || []) {
      if (c.t === 'd') markItemOnline(c);
      else if (c.k && objects.has(c.k)) c.o = 1;
    }
  };
  markItemOnline(tree);
  const body = {
    name: item.name, section: item.section, type: item.type, date: item.date,
    files: item.files, dirs: item.dirs, bytes: item.bytes, subj: item.subj || [],
    folderId: (item.tree || {}).folderId, tree,
  };
  const etag = `"${createHash('sha1').update(JSON.stringify(body)).digest('hex').slice(0, 20)}"`;
  const cacheControl = cfg.privateRead ? 'no-store' : 'no-cache';
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ...cors(req), ETag: etag, 'Cache-Control': cacheControl });
    return res.end();
  }
  res.writeHead(200, { ...cors(req), 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': cacheControl, ETag: etag });
  res.end(JSON.stringify(body));
});

// 全局搜索：在服务端按「文件名 / 路径拼音链」匹配，返回剪枝后的集合子树。
// 前端把剪枝子树合并进当前索引即可渲染，不再回退整份清单。
// kind 可按类型过滤（可单独用，也可与 q 组合）；q 和 kind 至少给一个。
route('GET', /^\/api\/tree2\/search\/([^/]+)$/, async (req, res, [, collection], url) => {
  requireRead(req);
  const id = safeCollection(collection);
  const q = (url.searchParams.get('q') || '').trim().toLowerCase();
  const kind = (url.searchParams.get('kind') || '').trim().toLowerCase();
  if (!q && !kind) throw new HttpError(400, '搜索词不能为空');
  if (kind && !T2_KINDS.has(kind)) throw new HttpError(400, '文件类型不合法');
  const manifest = await readManifestFile(id).catch((error) => {
    if (error.code === 'ENOENT') throw new HttpError(404, '该分组的清单还没生成');
    throw error;
  });
  const objects = await objectKeysCached();
  const items = [];
  let total = 0;
  for (const b of manifest.items || []) {
    // 返回值与「集合懒加载」接口同构（减掉 root 里的 s/m 字段），前端合并渲染零适配
    const walk = (n, pathPy) => {
      const here = pathPy + (n.p || '');
      const out = { n: n.n, t: n.t, folderId: n.folderId, p: n.p || '', c: [] };
      for (const c of n.c || []) {
        if (c.t === 'd') {
          const sub = walk(c, here);
          if (sub.c.length) out.c.push(sub);
        } else {
          const filePy = here + (c.p || '');
          const matchesKind = !kind || kindOf(c.n) === kind;
          const matchesQ = !q || c.n.toLowerCase().includes(q) || filePy.includes(q);
          if (!matchesKind || !matchesQ) continue;
          total++;
          out.c.push({ n: c.n, t: 'f', s: c.s || 0, h: c.h, k: c.k, e: c.e || '', w: c.w || '', p: c.p || '', o: objects.has(c.k) ? 1 : 0 });
        }
      }
      return out;
    };
    const root = b.tree || {};
    const tree = walk(root, '');
    if (tree.c.length) items.push({ name: b.name, section: b.section, type: b.type, date: b.date, files: tree.c.length, folderId: root.folderId, tree });
  }
  json(res, 200, { collection: id, q, kind, total, items }, { 'Cache-Control': cfg.privateRead ? 'no-store' : 'no-cache' });
});

// 收藏夹反查：收藏只存内容 key（本浏览器 localStorage），打开收藏夹时前端把 key 批量发来，
// 服务端扫各分组清单换回文件元数据——省掉此前「每个分组拉一份整清单」（30~100KB × 分组数）。
route('POST', /^\/api\/tree2\/favorites$/, async (req, res) => {
  requireRead(req);
  let body;
  try { body = JSON.parse((await readBody(req, 64 * 1024)) || '{}'); } catch { throw new HttpError(400, '请求体不是 JSON'); }
  const wanted = new Set();
  if (Array.isArray(body.keys)) for (const k of body.keys) if (typeof k === 'string' && k && k.length <= 300) wanted.add(k);
  if (!wanted.size) throw new HttpError(400, 'keys 不能为空');
  if (wanted.size > 500) throw new HttpError(400, '收藏太多了（上限 500）');
  const objects = await objectKeysCached();
  const files = (await fsp.readdir(cfg.data).catch(() => [])).filter((x) => x.endsWith('.json') && x !== 'collections.json');
  const found = [];
  const matched = new Set();
  for (const f of files) {
    const id = f.slice(0, -5);
    const manifest = await readManifestFile(id).catch(() => null);
    if (!manifest) continue;
    for (const b of manifest.items || []) {
      const walk = (n, pathStr) => {
        for (const c of n.c || []) {
          if (c.t === 'd') walk(c, `${pathStr}/${c.n}`);
          else if (wanted.has(c.k)) {
            // 同一内容多个文件名（重命名/重复卷）都列出来，与旧前端行为一致
            matched.add(c.k);
            found.push({ collection: id, path: pathStr, n: c.n, s: c.s || 0, h: c.h, k: c.k, e: c.e || '', w: c.w || '', o: objects.has(c.k) ? 1 : 0 });
          }
        }
      };
      walk(b.tree || {}, b.name || '');
    }
  }
  const missing = [...wanted].filter((k) => !matched.has(k));
  json(res, 200, { found, missing }, { 'Cache-Control': cfg.privateRead ? 'no-store' : 'no-cache' });
});

route('GET', /^\/api\/tree2\/storage\/([^/]+)$/, async (req, res, [, collection]) => {
  requireRead(req);
  collection = safeCollection(collection);
  // 只报该分组清单里、且字节真的在盘上的键——对象库是全部分组共用的内容寻址存储，
  // 直接 readdir 会把别的分组的文件也算进来，主页的「可预览」数就串了
  const objects = await objectKeys();
  const known = await manifestKeys(collection);
  const keys = [...known].filter((k) => objects.has(k));
  json(res, 200, { collection, enabled: true, source: 'local', count: keys.length, keys }, { 'Cache-Control': cfg.privateRead ? 'no-store' : 'no-cache' });
});

// 黑胶页直达 id：库内点音频预览时前端先问这个接口；share-map 有映射就整页跳
// /music/share/<id>（与 /s/ 音频分享一致），没有就回退内嵌播放器
route('GET', /^\/api\/tree2\/nd-share$/, async (req, res, m, url) => {
  requireRead(req);
  let key = '';
  try { key = safeKey(url.searchParams.get('k') || ''); } catch { key = ''; }
  if (!key) return json(res, 200, { id: null });
  if (serveLocalPlayer && AUDIO_EXT.has(path.extname(key)) && (await keyMetaMap()).has(key)) {
    return json(res, 200, { id: localPlayerId(key) });
  }
  // share-map 的键是裸 sha256（无 xx/ 前缀、无扩展名），与 /s/ 落地页同款归一化
  const sha = path.basename(key, path.extname(key));
  const sm = (await readJsonCached(ND_SHARE_FILE, 'shares', 'sharesMtime')) || {};
  json(res, 200, { id: sm[sha] || null });
});

// ---------------------------------------------------------------- 接口：秒传探测 / 读文件

route('GET', /^\/api\/tree2\/files\/([^/]+)$/, async (req, res, [, collection], url) => {
  requireRead(req);
  collection = safeCollection(collection);
  const sha = String(url.searchParams.get('h') || '').toLowerCase();

  // ① 秒传探测：内容哈希 → 文件是否已在库
  if (/^[0-9a-f]{64}$/.test(sha)) {
    if (url.searchParams.has('ext')) {
      const ext = url.searchParams.get('ext');
      if (ext && !/^\.[a-z0-9]{1,8}$/.test(ext)) throw new HttpError(400, '扩展名不合法');
      const key = `${sha.slice(0, 2)}/${sha}${ext}`;
      const stat = await fsp.stat(objPath(key)).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      return json(res, 200, { exists: Boolean(stat?.isFile()), key: stat?.isFile() ? key : null });
    }
    const known = await manifestKeys(collection);
    const objects = await objectKeysCached();
    const hit = [...known].find((k) => k.includes(`/${sha}`)) || [...objects].find((k) => k.includes(`/${sha}`));
    return json(res, 200, { exists: Boolean(hit) && objects.has(hit), key: hit || null });
  }

  // ② 读文件
  const key = safeKey(url.searchParams.get('k'));
  const name = String(url.searchParams.get('n') || path.basename(key)).replace(/[\r\n"]/g, '');
  const download = url.searchParams.get('download') === '1';
  return servePreviewBytes(req, res, key, name, { download });
});

async function servePreviewBytes(req, res, key, name, { download = false } = {}) {
  // 音频预览优先走内网代理；下载和未同步的音频使用本地对象。
  const audioExt = path.extname(key).toLowerCase();
  if (AUDIO_EXT.has(audioExt) && !download) {
    const sha = path.basename(key, audioExt);
    const proxyUrl = await navidromeProxyStreamUrl(sha);
    if (proxyUrl) return proxyAudioStream(req, res, proxyUrl);
  }
  return serveObjectBytes(req, res, key, name, { download });
}

/**
 * 对象字节输出：Range/206（音频拖动、PDF 分段读）、ETag、attachment/inline。
 * files 路由和分享流路由共用；inline 时加 CSP sandbox，用户上传的 SVG/HTML 就带不动脚本。
 */
async function serveObjectBytes(req, res, key, name, { download = false } = {}) {
  const file = objPath(key);
  const st = await fsp.stat(file).catch(() => null);
  if (!st || !st.isFile()) throw new HttpError(404, '文件还没入库');
  // 下载计数放在确认文件真实存在之后：此前在路由层就 +1，探测不存在的文件也计了数
  if (download) bumpStat(key, 'dl');

  const ext = path.extname(key).toLowerCase();
  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=31536000, immutable',
    ETag: `"${path.basename(key, ext)}"`,
    'X-Tree2-Sha256': path.basename(key, ext),
    'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(name)}`,
  };
  // 用户上传的 HTML/SVG 可能带脚本：inline 时关掉一切能力。
  // 注意别把 CSP sandbox 加到 PDF 上——Chrome 的查看器在 sandbox 的 iframe 里不渲染，
  // 分享落地页的 PDF 预览会整块空白。
  if (!download && ['.svg', '.html', '.htm'].includes(ext)) {
    headers['Content-Security-Policy'] = "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox";
  }

  // Range：音频拖动、PDF 分段读都靠它
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || '').trim());
  let start = 0;
  let end = st.size - 1;
  let status = 200;
  if (range && (range[1] || range[2])) {
    if (range[1]) {
      start = Number(range[1]);
      end = range[2] ? Math.min(Number(range[2]), st.size - 1) : st.size - 1;
    } else {
      start = Math.max(0, st.size - Number(range[2]));
    }
    if (start > end || start >= st.size) {
      res.writeHead(416, { ...cors(req), 'Content-Range': `bytes */${st.size}` });
      return res.end();
    }
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
  }
  headers['Content-Length'] = end - start + 1;
  res.writeHead(status, { ...cors(req), ...headers });
  if (req.method === 'HEAD') return res.end();
  await pipeline(fs.createReadStream(file, { start, end }), res).catch(() => {});
}

// 音频 → Navidrome 歌曲页深链接（播放器里的「在 Navidrome 打开」用）
route('GET', /^\/api\/tree2\/navidrome$/, async (req, res, _m, url) => {
  requireRead(req);
  const sha = String(url.searchParams.get('h') || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sha)) throw new HttpError(400, 'h 需要 64 位 sha256');
  const cfg = await readJsonCached(ND_CFG_FILE, 'cfg', 'cfgMtime');
  const map = await readJsonCached(ND_MAP_FILE, 'map', 'mapMtime');
  const id = map && map[sha];
  if (!id) return json(res, 404, { ok: false });
  const base = (cfg && cfg.base) || '/music';
  // Navidrome 没有「单曲详情页」，能直达播放的只有分享页
  const shares = await readJsonCached(ND_SHARE_FILE, 'shares', 'sharesMtime');
  const shareId = shares && shares[sha];
  const shareUrl = shareId ? `${base}/share/${shareId}` : `${base}/app/`;
  return json(res, 200, { id, shareId: shareId || null, url: shareUrl });
});

// ---------------------------------------------------------------- 分享链接
// 链接是确定性的：/s/<存储键> —— 同一个文件对所有人都是同一个地址，无需注册表、无需接口。
// 音频已注册黑胶页（audio-map + share-map 都有映射）→ 直接 302；其余给「预览 + 下载」落地页。
// /s/<旧10位id> 仅兼容历史链接，只读。

const escHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtBytes = (n) =>
  n >= 1024 * 1024 * 1024 ? `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
    : n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB`
    : n >= 1024 ? `${(n / 1024).toFixed(0)} KB`
    : `${n} B`;

function kindLabelOf(ext) {
  if (ext === '.pdf') return 'PDF 文档';
  if (['.doc', '.docx'].includes(ext)) return 'Word 文档';
  if (['.xls', '.xlsx', '.csv'].includes(ext)) return '表格';
  if (ext === '.pptx') return '幻灯片';
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'].includes(ext)) return '图片';
  if (AUDIO_EXT.has(ext)) return '音频';
  if (['.mp4', '.webm'].includes(ext)) return '视频';
  if (['.zip'].includes(ext)) return '压缩包';
  if (['.txt', '.md'].includes(ext)) return '文本';
  return '文件';
}

const themeAsset = relative => fs.readFileSync(path.join(ROOT, 'public', 'tree2', relative), 'utf8');
const SHARE_PAGE_THEME = `<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#fffaf0">
<script>${themeAsset('js/theme.js')}</script><style>${themeAsset('css/theme.css')}</style>`;
const themeToggle = `<button class="t2-theme-switch" type="button" data-theme-toggle aria-label="切换至暗色"><svg class="t2-theme-moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8Z"/></svg><svg class="t2-theme-sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/></svg></button>`;

const SHARE_ICONS = {
  home: '<path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1zM9 21v-7h6v7"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  file: '<path d="M13 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V10zM13 3v7h7M8 14h8m-8 3h6"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z"/>',
  open: '<path d="M3 19V6a1 1 0 0 1 1-1h5l2 2h8a1 1 0 0 1 1 1v3M3 19h16a1 1 0 0 0 1-.7l2-6a1 1 0 0 0-1-1.3H7a1 1 0 0 0-1 .7z"/>',
  preview: '<path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6z"/><circle cx="12" cy="12" r="2.5"/>',
  download: '<path d="M12 3v12m-4-4 4 4 4-4M4 16v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4"/>',
  archive: '<path d="M3 4h18v4H3zm2 4v12h14V8M10 12h4m-2 0v5"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8" cy="9" r="1.5"/><path d="m3 17 5-5 4 4 4-5 5 6"/>',
  audio: '<path d="M9 18V5l11-2v13M9 8l11-2"/><ellipse cx="6" cy="18" rx="3" ry="2"/><ellipse cx="17" cy="16" rx="3" ry="2"/>',
  video: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="m10 8 6 4-6 4z"/>',
  table: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M3 14h18M9 9v11m6-11v11"/>',
  up: '<path d="m6 10 6-6 6 6M12 4v16"/>',
  chevron: '<path d="m9 6 6 6-6 6"/>',
  warning: '<path d="M10.3 4.6 2.6 18a1.3 1.3 0 0 0 1.1 2h16.6a1.3 1.3 0 0 0 1.1-2L13.7 4.6a2 2 0 0 0-3.4 0ZM12 9v4m0 3h.01"/>',
};
const shareIcon = kind => `<svg class="share-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${SHARE_ICONS[kind]}</svg>`;
const shareBrandLink = `<a class="brand" href="/">${shareIcon('home')}备考资料导航</a>`;
const shareBrand = `<header class="t2-theme-header">${shareBrandLink}${themeToggle}</header>`;
function shareCloseLink(sourceFolder, collection, className) {
  const href = sourceFolder || `/?s=${encodeURIComponent(collection)}`;
  const label = sourceFolder ? '关闭预览并返回文件夹' : '关闭预览并返回资料库';
  return `<a class="${className}" href="${escHtml(href)}" aria-label="${label}" title="${label}">${shareIcon('close')}</a>`;
}

const SHARE_IMAGES = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);
const SHARE_VIDEO = new Set(['.mp4', '.webm']);
const SHARE_WORD = new Set(['.docx', '.docm', '.dotx']);
const SHARE_TABLES = new Set(['.xlsx', '.xls', '.xlsm', '.xlsb', '.ods', '.csv', '.tsv']);
const SHARE_TEXT = new Set(['.txt', '.md', '.markdown', '.json', '.xml', '.html', '.htm', '.css', '.js', '.log']);
function shareFileIcon(ext) {
  if (SHARE_IMAGES.has(ext)) return 'image';
  if (SHARE_VIDEO.has(ext)) return 'video';
  if (AUDIO_EXT.has(ext)) return 'audio';
  if (SHARE_TABLES.has(ext)) return 'table';
  if (ext === '.zip') return 'archive';
  return 'file';
}
function canSharePreview(ext) {
  return ext === '.pdf' || SHARE_IMAGES.has(ext) || SHARE_VIDEO.has(ext) || AUDIO_EXT.has(ext) ||
    SHARE_WORD.has(ext) || SHARE_TABLES.has(ext) || SHARE_TEXT.has(ext);
}
const shareFooter = `<footer class="foot"><span>© 2026 备考资料导航</span>${cfg.icp ? ` <a href="https://beian.miit.gov.cn/" target="_blank" rel="noopener noreferrer">${escHtml(cfg.icp)}</a>` : ''}</footer>`;

const SHARE_PAGE_CSS = `
 body{margin:0;padding:48px 18px;font:15px/1.75 "Microsoft YaHei","PingFang SC",sans-serif;color:var(--t2-ink);
      background:radial-gradient(900px 340px at 50% -10%,var(--t2-glow),transparent 70%),var(--t2-paper);min-height:100vh;box-sizing:border-box}
 main{max-width:640px;margin:0 auto}
 main.word-share{max-width:760px}
 .card{background:var(--t2-card);border:1px solid var(--t2-line);border-radius:14px;padding:26px 26px 22px;box-shadow:var(--t2-shadow)}
 .brand{display:flex;align-items:center;gap:8px;font-weight:700;text-decoration:none;color:var(--t2-ink);margin:0;font-size:15px}
 .t2-theme-header{margin:0 0 18px}
 .share-icon{display:block;flex:none}
 .share-file-header{margin-bottom:12px}
 .share-close{box-sizing:border-box;flex:none;width:36px;height:36px;display:grid;place-items:center;border-radius:8px;
     border:1px solid var(--t2-line);color:var(--t2-ink)}
 .share-close:hover{background:var(--t2-soft)}
 .kind,.f-act a,.down{display:flex;align-items:center;gap:6px}
 .kind .share-icon,.f-act .share-icon,.crumb .share-icon{width:15px;height:15px}
 .crumb .share-icon{display:inline-block;vertical-align:middle;color:var(--t2-muted)}
 .empty-share{color:var(--t2-muted)}
 .empty-share .share-icon{margin-bottom:8px}
 .kind{font-size:12px;color:var(--t2-accent);letter-spacing:.12em;margin:0 0 6px}
 main > .card > h1{font-size:20px;line-height:1.45;margin:0 0 10px;word-break:break-all}
 .meta{color:var(--t2-muted);font-size:13px;margin:0 0 20px}
 .down{justify-content:center;text-align:center;padding:12px 20px;background:var(--t2-action);color:var(--t2-action-ink);border-radius:10px;
       text-decoration:none;font-weight:700;font-size:15px;margin:0 0 6px}
 .down:hover{background:var(--t2-action-hover)}
 .hint{color:var(--t2-muted);font-size:12.5px;margin:8px 0 0}
 .preview{margin:18px 0 0}
 .preview > img{max-width:100%;border-radius:10px;border:1px solid var(--t2-line);display:block;margin:0 auto}
 .preview iframe{width:100%;height:70vh;border:1px solid var(--t2-line);border-radius:10px;background:var(--t2-field)}
 .preview video{width:100%;border-radius:10px;border:1px solid var(--t2-line);display:block}
 .preview audio{width:100%;margin:4px 0 0}
 .t2-landing-doc{min-height:120px;font-size:13px;color:var(--t2-muted)}
 .crumb{color:var(--t2-muted);font-size:12.5px;margin:0 0 10px;word-break:break-all}
 .crumb a{color:var(--t2-ink)}
 .folder-list{list-style:none;margin:18px 0 0;padding:0}
 .folder-list li{display:flex;align-items:center;gap:10px;border-bottom:1px solid var(--t2-line);padding:9px 2px}
 .folder-list li:last-child{border-bottom:0}
 .folder-list .ico{flex:none;display:flex;align-items:center;width:20px;color:var(--t2-muted)}
 .folder-list .f-name{flex:1;min-width:0;word-break:break-all}
 .folder-list .f-name a{color:var(--t2-ink);text-decoration:none}
 .folder-list .f-name a:hover{text-decoration:underline}
 .folder-list .f-size{flex:none;color:var(--t2-muted);font-size:12px}
 .folder-list .f-act{flex:none;display:flex;gap:8px}
 .folder-list .f-act a{font-size:12.5px;color:var(--t2-ink);text-decoration:none;white-space:nowrap;border:1px solid var(--t2-line);border-radius:8px;padding:3px 9px}
 .folder-list .f-act a:hover{background:var(--t2-soft)}
 .foot{display:flex;flex-wrap:wrap;justify-content:center;gap:4px 14px;color:var(--t2-muted);font-size:12px;margin:18px 0 0}
 .foot a{color:inherit;text-underline-offset:3px}
 .word-share .card{padding-block:16px}
 .word-share .card > h1{margin-bottom:6px}
 .word-share .share-file-actions{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px 12px}
 .word-share .share-file-actions .meta{margin:0}
 .word-share .share-file-actions .down{padding:6px 12px;margin:0;font-size:13px}
 .t2-landing-word{min-height:0;max-height:min(55svh,30rem);overflow:auto;scrollbar-gutter:stable;margin-top:12px;
     padding:6px;border:1px solid var(--t2-line);border-radius:8px;background:var(--t2-field)}
 .t2-landing-word .t2-doc{width:100%;min-width:0;overflow-x:auto;color:#222;color-scheme:light}
 .t2-landing-word .docx-wrapper{width:max-content;margin-inline:auto;padding:0;background:transparent}
 .t2-landing-word .docx-wrapper > section.docx{box-sizing:border-box;margin-bottom:12px;background:#fff;box-shadow:0 2px 10px rgba(30,58,95,.12)}
 .t2-landing-word .docx-wrapper > section.docx:last-child{margin-bottom:0}
 .t2-landing-doc > :is(table,pre){color:var(--t2-ink)}
 @media(max-width:480px){
   body{padding:20px 10px}
   .card{padding:16px 12px}
   .folder-list li{display:grid;grid-template-columns:20px minmax(0,1fr) auto;gap:4px 8px}
   .folder-list .f-act{grid-column:2 / -1}
 }
`;

const SHARE_404_HTML = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>分享不存在</title>
${SHARE_PAGE_THEME}<style>${SHARE_PAGE_CSS}</style></head><body><main>
<div class="card">${shareBrand}<div class="empty-share">${shareIcon('warning')}</div>
<h1>分享不存在或已取消</h1><p class="meta">链接可能输错了，或者文件已不在库里。</p>
<a class="down" href="/">${shareIcon('home')}返回资料库</a></div>${shareFooter}
</main></body></html>`;

/** key → {name, collection}：从各分组清单反查显示名（落地页标题/下载文件名用）。
 *  缓存按清单文件 mtime 指纹失效——发布覆盖清单后下一次调用立即可见，不再有 30 秒旧数据窗口。 */
const keyMetaCache = new Map();
async function keyMetaMap() {
  const files = (await fsp.readdir(cfg.data).catch(() => [])).filter((x) => x.endsWith('.json'));
  const parts = [];
  for (const f of files) {
    const st = await fsp.stat(path.join(cfg.data, f)).catch(() => null);
    parts.push(`${f}:${st ? st.mtimeMs : 0}`);
  }
  const sig = parts.join('|');
  const hit = keyMetaCache.get('all');
  if (hit && hit.sig === sig) return hit.map;
  const map = new Map();
  for (const f of files.filter((x) => x !== 'collections.json')) {
    // 非年份 id（如 2026高考.json）整名就是分组，不能用 slice(0,4) 截断——否则会把这类分组的文件全部漏掉
    const collection = f.replace(/\.json$/, '');
    const manifest = await readManifestFile(collection).catch(() => null);
    if (!manifest) continue;
    const walk = (n) => {
      for (const c of n.c || []) {
        if (c.t === 'd') walk(c);
        else if (c.k) map.set(c.k, { name: c.n, collection: collection });
      }
    };
    for (const b of manifest.items || []) walk(b.tree);
  }
  keyMetaCache.set('all', { map, sig });
  return map;
}

function shareSourceFolder(shareUrl) {
  const base = 'http://tree2.local';
  const from = shareUrl.searchParams.get('from');
  if (!from?.startsWith('/d/')) return '';
  const folder = new URL(from, base);
  return folder.origin === base && /^\/d\/(?:id\/)?[^/]+\/.+/.test(folder.pathname) ? folder.pathname : '';
}

/** 文件分享页：按类型加载站内预览，并提供单独的下载入口。 */
function sendShareLanding(req, res, { key, name, ext, size, dateLabel, collection, visitsLabel = '', audioPending = false }) {
  const filesUrl = `/api/tree2/files/${encodeURIComponent(collection)}?k=${encodeURIComponent(key)}&n=${encodeURIComponent(name)}`;
  const sourceFolder = shareSourceFolder(new URL(req.url, 'http://tree2.local'));
  const isWord = SHARE_WORD.has(ext);
  // 客户端渲染类预览共用的净化器 + 容器
  const T2_CLEAN = '<script>function t2Clean(root){root.querySelectorAll(\'script,iframe,object,embed,link,meta\').forEach(function(e){e.remove()});[].forEach.call(root.querySelectorAll(\'*\'),function(e){[].slice.call(e.attributes).forEach(function(a){if(/^on/i.test(a.name))e.removeAttribute(a.name)})})}</script>';
  let preview = '';
  if (SHARE_IMAGES.has(ext)) {
    preview = `<div class="preview"><img src="${escHtml(filesUrl)}" alt=""></div>`;
  } else if (ext === '.pdf') {
    // pdf.js 渲染：浏览器原生 iframe 在 iPhone Safari 上对 PDF 支持很差（常常只出第一页）
    preview =
      `<div class="preview"><div id="t2-pdfview" class="t2-landing-doc">PDF 预览加载中…</div></div>` +
      `<script src="/vendor/pdfjs-3.11.174/pdf.min.js"></` + `script>` +
      `<script>
(function () {
  var host = document.getElementById('t2-pdfview');
  var url = ${JSON.stringify(filesUrl)};
  if (!window.pdfjsLib) { host.textContent = 'PDF 预览组件加载失败，请用「下载文件」查看。'; return; }
  pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs-3.11.174/pdf.worker.min.js';
  fetch(url).then(function (r) { return r.arrayBuffer(); }).then(function (buf) {
    return pdfjsLib.getDocument({ data: buf, cMapUrl: '/vendor/pdfjs-3.11.174/cmaps/', cMapPacked: true, isEvalSupported: false }).promise;
  }).then(function (doc) {
    host.innerHTML = '';
    var info = document.createElement('p');
    info.style.cssText = 'color:var(--t2-muted);font-size:12px;margin:0 0 10px';
    info.textContent = '共 ' + doc.numPages + ' 页 · 滚动查看';
    host.appendChild(info);
    var i = 1;
    var drawNext = function () {
      if (i > doc.numPages || !document.body.contains(host)) return Promise.resolve();
      var n = i++;
      return doc.getPage(n).then(function (page) {
        var v1 = page.getViewport({ scale: 1 });
        var holder = document.createElement('div');
        holder.style.cssText = 'margin:0 auto 14px;width:min(100%,760px)';
        var canvas = document.createElement('canvas');
        canvas.style.cssText = 'width:100%;display:block;border:1px solid var(--t2-line);border-radius:8px;background:#fff';
        host.appendChild(holder);
        holder.appendChild(canvas);
        var cssW = Math.min(host.clientWidth || 640, 760);
        var dpr = Math.min(Math.max(window.devicePixelRatio || 1, 2), 3);
        var scale = (cssW * dpr) / v1.width;
        if (v1.width * scale * (v1.height * scale) > 12e6) scale *= Math.sqrt(12e6 / (v1.width * scale * (v1.height * scale)));
        var vp = page.getViewport({ scale: scale });
        canvas.width = Math.floor(vp.width);
        canvas.height = Math.floor(vp.height);
        return page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise.then(function () {
          setTimeout(drawNext, 30);
        });
      });
    };
    return drawNext();
  }).catch(function () { host.textContent = 'PDF 预览失败，请用「下载文件」查看。'; });
})();
</` + `script>`;
  } else if (SHARE_VIDEO.has(ext)) {
    preview = `<div class="preview"><video controls preload="metadata" src="${escHtml(filesUrl)}"></video></div>`;
  } else if (AUDIO_EXT.has(ext)) {
    // 音频由 files 路由流式输出。
    preview =
      `<div class="preview"><audio controls preload="metadata" src="${escHtml(filesUrl)}"></audio>` +
      (audioPending ? `<p class="hint">音频正在同步到音乐库，同步完成后这个链接会直接打开在线播放页（最多一小时）。</p>` : ``) +
      `</div>`;
  } else if (isWord) {
    preview = `<div id="t2-preview" class="preview t2-landing-doc t2-landing-word" role="region" aria-label="Word 文档预览" tabindex="0">正在渲染 Word 预览…</div>
<script type="module">
  const host = document.getElementById('t2-preview');
  import('/js/preview.js?v=20261214-word-pages4')
    .then(({ render }) => render(host, ${JSON.stringify(filesUrl)}, ${JSON.stringify('preview' + ext)}))
    .catch(() => { host.textContent = 'Word 预览组件加载失败，请用「下载文件」查看。'; });
</script>`;
  } else if (SHARE_TABLES.has(ext)) {
    // 表格：与资料库同一套 SheetJS，每个工作表一段
    preview =
      `<div class="preview"><div id="t2-preview" class="t2-landing-doc">正在渲染表格预览…</div></div>` +
      `<script src="/vendor/xlsx-0.20.3/xlsx.full.min.js"></` + `script>` +
      T2_CLEAN +
      `<script>
(function () {
  var host = document.getElementById('t2-preview');
  fetch(${JSON.stringify(filesUrl)}).then(function (r) { return r.arrayBuffer(); }).then(function (buf) {
    var wb = XLSX.read(buf, { type: 'array', sheetRows: 2001 });
    host.innerHTML = '';
    wb.SheetNames.forEach(function (name) {
      var h = document.createElement('h4');
      h.textContent = name;
      h.style.cssText = 'margin:14px 0 6px;font-size:13px;color:var(--t2-muted)';
      var t = document.createElement('template');
      t.innerHTML = XLSX.utils.sheet_to_html(wb.Sheets[name], { header: '', footer: '' });
      t2Clean(t.content);
      host.appendChild(h);
      host.appendChild(t.content);
    });
    host.querySelectorAll('table').forEach(function (tb) {
      tb.style.cssText = 'border-collapse:collapse;width:100%;background:var(--t2-card);font-size:12px';
      [].forEach.call(tb.querySelectorAll('td,th'), function (td) {
        td.style.cssText = 'border:1px solid var(--t2-line);padding:4px 7px;white-space:nowrap';
      });
    });
  }).catch(function () { host.textContent = '预览渲染失败，请下载后查看。'; });
})();
</` + `script>`;
  } else if (SHARE_TEXT.has(ext)) {
    preview =
      `<div class="preview"><div id="t2-preview" class="t2-landing-doc">正在载入文本…</div></div>` +
      `<script>
(function () {
  var host = document.getElementById('t2-preview');
  fetch(${JSON.stringify(filesUrl)}).then(function (r) { return r.text(); }).then(function (t) {
    var pre = document.createElement('pre');
    pre.style.cssText = 'white-space:pre-wrap;word-break:break-all;background:var(--t2-field);border:1px solid var(--t2-line);border-radius:10px;padding:16px;font:12.5px/1.7 ui-monospace,Consolas,monospace;max-height:70vh;overflow:auto';
    pre.textContent = t.slice(0, 200000);
    host.replaceChildren(pre);
  }).catch(function () { host.textContent = '预览载入失败，请下载后查看。'; });
})();
</` + `script>`;
  }
  const html = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta http-equiv="Cache-Control" content="no-store">
<title>${escHtml(name)} · 文件分享</title>
 ${SHARE_PAGE_THEME}<style>${SHARE_PAGE_CSS}</style></head><body><main${isWord ? ' class="word-share"' : ''}>
<div class="card">
<header class="t2-theme-header share-file-header">${shareBrandLink}${shareCloseLink(sourceFolder, collection, 'share-close')}</header>
<p class="kind">${shareIcon(shareFileIcon(ext))}${escHtml(kindLabelOf(ext))} · 文件分享</p>
<h1>${escHtml(name)}</h1>
<div class="share-file-actions">
<p class="meta">${fmtBytes(size)} · ${escHtml(dateLabel)}${visitsLabel}</p>
<a class="down" href="${escHtml(filesUrl)}&download=1" download>${shareIcon('download')}下载文件</a>
</div>
${isWord ? '' : '<p class="hint">手机上长按上面的按钮也可以选择用其他应用打开。</p>'}
${preview}
</div>
${shareFooter}
</main></body>
<script>
// 倍速记忆：黑胶页（music-custom.js）把倍速存在 localStorage['musicRate']，
// 落地页的音频沿用同一倍速。这里只应用不切换——落地页没有倍速按钮，
// 之前留下的按钮逻辑操作的是不存在的 [data-rate] 元素，已裁掉。
(function () {
  var target = 1;
  try { target = parseFloat(localStorage.getItem('musicRate')) || 1; } catch (e) {}
  document.querySelectorAll('audio').forEach(function (a) { try { a.playbackRate = target; } catch (e) {} });
})();
</script></html>`;
  res.writeHead(200, { ...cors(req), 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(html);
}

/** 清单里最新的分组年份（分享落地页对不在清单里的键兜底用，别硬编码 2026）。 */
async function latestManifestGroup() {
  const files = await fsp.readdir(cfg.data).catch(() => []);
  const collections = files.filter((f) => f.endsWith('.json') && f !== 'collections.json').map((f) => f.replace(/\.json$/, '')).sort();
  return collections[collections.length - 1] || '';
}

const musicShareUrl = (config, id, key) =>
  `${config?.base || '/music'}/share/${encodeURIComponent(id)}?musicFile=${encodeURIComponent(key)}`;

// Navidrome 0.64.2 (10114574) 的分享页运行时，与 /music/share/ 使用同一份资源。
const VINYL_ASSETS = '/music/share/assets';
const vinylPath = (collection, key) => `/api/tree2/vinyl/${collection}/${path.basename(key)}`;
const vinylTrack = '([0-9a-f]{64}\\.(?:mp3|wav|m4a|ogg|flac|aac))';
const vinylKey = track => `${track.slice(0, 2)}/${track}`;
const scriptJson = value => JSON.stringify(JSON.stringify(value)).replaceAll('<', '\\u003c');

route('GET', /^\/api\/tree2\/vinyl\/playlist\.js$/, (req, res) =>
  serveStatic(req, res, '/tree2/music-playlist.js'));

route('GET', new RegExp(`^/api/tree2/vinyl/([^/]+)/${vinylTrack}$`), async (req, res, [, collection, track], url) => {
  requireRead(req);
  const key = vinylKey(track);
  const stat = await fsp.stat(objPath(key)).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!stat?.isFile()) throw new HttpError(404, '音频文件不存在');
  const name = (await keyMetaMap()).get(key)?.name || track;
  const title = name.slice(0, name.length - path.extname(name).length);
  const sourceFolder = shareSourceFolder(url);
  const standalone = url.searchParams.get('musicEmbed') !== '1';
  const config = {
    version: '0.64.2 (10114574)',
    defaultLanguage: '',
    defaultTheme: 'Dark',
    defaultUIVolume: 100,
    enableCoverAnimation: true,
    uiCoverArtSize: 300,
    baseURL: `/api/tree2/vinyl/${collection}`,
    shareURL: '',
    auth: { isAdmin: false },
  };
  const info = { id: track, description: title, downloadable: true, tracks: [{ id: track, title, duration: 0 }] };
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${escHtml(title)} · 黑胶播放器</title>
${SHARE_PAGE_THEME}
<script>window.process={env:{}};window.__APP_CONFIG__=${scriptJson(config)};window.__SHARE_INFO__=${scriptJson(info)};</script>
<link rel="stylesheet" href="${VINYL_ASSETS}/index-uCXnEN-G.css">
<link rel="stylesheet" href="/music-custom.css?v=20261116-preview-close">
<script src="/api/tree2/vinyl/playlist.js?v=1"></script>
<script defer src="/music-custom.js?v=20261116-playlist-share-preview"></script>
<script type="module" src="${VINYL_ASSETS}/index-7wbOXZOY.js"></script>
</head><body${standalone ? ' data-file-preview' : ''}><div id="root"></div>
${standalone ? `<div class="music-top">${shareCloseLink(sourceFolder, collection, 'music-back music-close')}</div>` : ''}</body></html>`;
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "frame-ancestors 'self'",
    'X-Frame-Options': 'SAMEORIGIN',
  });
  res.end(req.method === 'HEAD' ? undefined : html);
});

route('GET', new RegExp(`^/api/tree2/vinyl/([^/]+)/share/(s|d|img)/${vinylTrack}$`), async (req, res, [, , type, track]) => {
  requireRead(req);
  if (type === 'img') return serveStatic(req, res, '/tree2/assets/vinyl-cover.png');
  const key = vinylKey(track);
  const name = (await keyMetaMap()).get(key)?.name || track;
  return servePreviewBytes(req, res, key, name, { download: type === 'd' });
});

function redirectVinyl(req, res, collection, key, sourceFolder) {
  const destination = vinylPath(collection, key) + (sourceFolder ? `?from=${encodeURIComponent(sourceFolder)}` : '');
  res.writeHead(302, { ...cors(req), Location: destination, 'Cache-Control': 'no-store' });
  res.end();
}

// 短链分享：/s/<4 位短码>?pin=<4 位提取码>
// 没带 pin 或 pin 不对都回落地页（200），不泄露文件是否存在之外的更多信息；
// 连续输错按「短码 + 客户端」限流，避免四位数被枚举。
route('GET', /^\/s\/([0-9a-z]{4})$/, async (req, res, [, code], url) => {
  const pin = url.searchParams.get('pin') || '';
  const html = (status, body, extra = {}) => {
    res.writeHead(status, { ...cors(req), 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...extra });
    return res.end(body);
  };
  if (!pin) return html(200, shareLockPage({ code, title: '受保护的分享', message: '请输入分享者给你的四位提取码。' }));
  const check = await shortLinks.verify(code, pin, req);
  if (!check.ok) {
    if (check.reason === 'blocked') {
      return html(429, shareLockPage({ code, title: '尝试次数过多', message: '提取码输错次数太多，请稍后再试。' }), { 'Retry-After': String(Math.ceil((check.retryAfter || 0) / 1000)) });
    }
    if (check.reason === 'expired') return html(410, shareLockPage({ code, title: '分享已过期', message: '这个分享码已超过有效期。' }));
    if (check.reason === 'notfound') return html(404, shareLockPage({ code, title: '分享不存在', message: '分享码无效或已被撤销。' }));
    return html(200, shareLockPage({ code, title: '提取码不正确', message: check.remaining > 0 ? `还可以再试 ${check.remaining} 次。` : '再输错一次将临时锁定。' }));
  }
  const key = check.entry.key;
  const st = await fsp.stat(objPath(key)).catch(() => null);
  if (!st || !st.isFile()) return html(410, shareLockPage({ code, title: '文件已下架', message: '这个文件已不在资料库里。' }));
  bumpStat(key, 'pv');
  const ext = path.extname(key).toLowerCase();
  return sendShareLanding(req, res, {
    key,
    name: check.entry.name || path.basename(key),
    ext,
    size: st.size,
    collection: check.entry.collection || (await latestManifestGroup()) || '2026',
    dateLabel: st.mtime.toISOString().slice(0, 10),
  });
});

// 确定性分享链接：/s/<存储键>
route('GET', /^\/s\/([0-9a-f]{2}\/[0-9a-f]{64}(?:\.[a-z0-9]{1,8})?)$/, async (req, res, [, key], url) => {
  const st = await fsp.stat(objPath(key)).catch(() => null);
  if (!st || !st.isFile()) {
    res.writeHead(404, { ...cors(req), 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(SHARE_404_HTML);
  }
  bumpStat(key, 'pv'); // 分享页访问计数
  const ext = path.extname(key).toLowerCase();
  const meta = (await keyMetaMap()).get(key);
  const name = (meta && meta.name) || path.basename(key);
  const collection = (meta && meta.collection) || (await latestManifestGroup()) || '2026';

  if (AUDIO_EXT.has(ext)) {
    const sourceFolder = shareSourceFolder(url);
    if (!cfg.privateRead && key === vinylKey(path.basename(key))) return redirectVinyl(req, res, collection, key, sourceFolder);
    const sha = path.basename(key, ext);
    const am = (await readJsonCached(ND_MAP_FILE, 'map', 'mapMtime')) || {};
    const sm = (await readJsonCached(ND_SHARE_FILE, 'shares', 'sharesMtime')) || {};
    if (!sourceFolder && am[sha] && sm[sha]) {
      const ndCfg = await readJsonCached(ND_CFG_FILE, 'cfg', 'cfgMtime');
      res.writeHead(302, { ...cors(req), Location: musicShareUrl(ndCfg, sm[sha], key), 'Cache-Control': 'no-store' });
      return res.end();
    }
  }
  return sendShareLanding(req, res, {
    key,
    name,
    ext,
    size: st.size,
    collection,
    dateLabel: st.mtime.toISOString().slice(0, 10),
  });
});

// 新分享使用稳定目录 ID。历史路径仍可打开原目录。
const countNodeFiles = countTreeFiles;
const sumNodeBytes = sumTreeBytes;
const encodedFolderPath = segs => segs.map(s => encodeURIComponent(s)).join('/');
const folderIdLink = (collection, id) => `/d/id/${collection}/${id}`;
const folderLink = (collection, node, segs) => isFolderId(node?.folderId)
  ? folderIdLink(collection, node.folderId)
  : `/d/${collection}/${encodedFolderPath(segs)}`;

function sendFolderLanding(req, res, { collection, segs, node, batch, ancestors = [] }) {
  const zipUrl = `/api/tree2/zip/${collection}/${encodedFolderPath(segs)}`;
  const previewFrom = encodeURIComponent(folderLink(collection, node, segs));
  const dirs = (node.c || []).filter((c) => c.t === 'd');
  const files = (node.c || []).filter((c) => c.t === 'f');

  // 面包屑：每一段都能点回上一层
  const crumb = segs
    .map((s, i) => (i === segs.length - 1 ? escHtml(s) : `<a href="${escHtml(folderLink(collection, ancestors[i], segs.slice(0, i + 1)))}">${escHtml(s)}</a>`))
    .join(` ${shareIcon('chevron')} `);

  const rows = [
    ...dirs.map((d) => {
      const link = escHtml(folderLink(collection, d, [...segs, d.n]));
      const nFiles = countNodeFiles(d);
      return `<li><span class="ico">${shareIcon('folder')}</span><span class="f-name"><a href="${link}">${escHtml(d.n)}</a></span>` +
        `<span class="f-size">${nFiles} 个文件</span><span class="f-act"><a href="${link}">${shareIcon('open')}打开</a></span></li>`;
    }),
    ...files.map((f) => {
      const key = typeof f.k === 'string' ? f.k : '';
      const filesUrl = `/api/tree2/files/${encodeURIComponent(collection)}?k=${encodeURIComponent(key)}&n=${encodeURIComponent(f.n)}`;
      const ext = path.extname(key || f.n).toLowerCase();
      const previewUrl = `/s/${key.split('/').map(encodeURIComponent).join('/')}?from=${previewFrom}`;
      const safeName = escHtml(f.n);
      const preview = key && canSharePreview(ext);
      const label = preview ? `<a href="${previewUrl}">${safeName}</a>` : safeName;
      const action = preview ? `<a href="${previewUrl}">${shareIcon('preview')}预览</a>` : '';
      const download = key ? `<a href="${escHtml(filesUrl)}&download=1" download>${shareIcon('download')}下载</a>` : '';
      return `<li><span class="ico">${shareIcon(shareFileIcon(ext))}</span><span class="f-name">${label}</span>` +
        `<span class="f-size">${fmtBytes(f.s || 0)}</span><span class="f-act">${action}${download}</span></li>`;
    }),
  ].join('');

  const total = fmtBytes(sumNodeBytes(node));
  const batchMeta = segs.length === 1 && batch ? ` · ${escHtml(String(item.type || ''))}${item.date ? ' · ' + escHtml(String(item.date)) : ''}` : '';
  const html = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Cache-Control" content="no-store">
<title>${escHtml(segs[segs.length - 1])} · 文件夹分享</title>
${SHARE_PAGE_THEME}<style>${SHARE_PAGE_CSS}</style></head><body><main>
<div class="card">
${shareBrand}
<p class="crumb"><a href="/">资料库</a> ${shareIcon('chevron')} ${crumb}</p>
<p class="kind">${shareIcon('folder')}文件夹分享 · ${escHtml(collection)}${batchMeta}</p>
<h1>${escHtml(segs[segs.length - 1])}</h1>
<p class="meta">${countNodeFiles(node)} 个文件${dirs.length ? ` · ${dirs.length} 个子文件夹` : ''} · 共 ${total}</p>
<a class="down" href="${escHtml(zipUrl)}">${shareIcon('archive')}打包下载全部（zip）</a>
<p class="hint">整包是未压缩 zip，与资料库逐一对应；单个文件也可以在下面的列表里分别预览/下载，点子文件夹可以继续往下看。</p>
<ul class="folder-list">${rows || `<li><span class="ico">${shareIcon('folder')}</span><span class="f-name empty-share">这是个空文件夹</span></li>`}</ul>
</div>
${shareFooter}
</main></body></html>`;
  res.writeHead(200, { ...cors(req), 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(html);
}

function sendMissingFolder(req, res, collection, removed) {
  res.writeHead(removed ? 410 : 404, { ...cors(req), 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  if (!removed) return res.end(SHARE_404_HTML);
  const parent = removed.parent;
  const next = parent
    ? `<a class="down" href="${escHtml(folderLink(collection, parent.node, parent.segs))}">${shareIcon('up')}打开上级目录</a>`
    : `<a class="down" href="/">${shareIcon('home')}返回资料库</a>`;
  res.end(`<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>原目录已移除</title>
${SHARE_PAGE_THEME}<style>${SHARE_PAGE_CSS}</style></head><body><main><div class="card">${shareBrand}
<div class="empty-share">${shareIcon('warning')}</div><h1>原目录已移除</h1>${next}</div>${shareFooter}</main></body></html>`);
}

route('GET', /^\/d\/id\/([^/]+)\/([^/]+)$/, async (req, res, [, collection, id]) => {
  requireRead(req);
  collection = safeCollection(collection); // 解码 + 校验（此前这条路由没校验年份段）
  if (!isFolderId(id)) return sendMissingFolder(req, res, collection);
  const manifest = await readManifestFile(collection).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!manifest) return sendMissingFolder(req, res, collection);
  const current = folderIndex(manifest);
  const found = current.get(id);
  if (!found) return sendMissingFolder(req, res, collection, removedFolder(manifest, id, current));
  return sendFolderLanding(req, res, { collection, ...found });
});

route('GET', /^\/d\/([^/]+)\/(.+)$/, async (req, res, m) => {
  requireRead(req);
  const collection = safeCollection(m[1]);
  let segs;
  try {
    segs = decodeURIComponent(m[2]).split('/').map((s) => s.trim()).filter(Boolean);
  } catch {
    throw new HttpError(400, '路径不合法');
  }
  if (!segs.length || segs.some(s => s === '.' || s === '..' || s.includes('\\'))) {
    return sendMissingFolder(req, res, collection);
  }
  const manifest = await readManifestFile(collection).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!manifest) return sendMissingFolder(req, res, collection);
  const historicalId = historicalFolderId(manifest, segs);
  if (historicalId) {
    res.writeHead(302, { ...cors(req), Location: folderIdLink(collection, historicalId), 'Cache-Control': 'no-store' });
    return res.end();
  }
  const found = findManifestFolder(manifest, segs);
  return found ? sendFolderLanding(req, res, { collection, segs, ...found }) : sendMissingFolder(req, res, collection);
});

// ---------------- 文件夹打包下载（STORE zip，零依赖流式） ----------------
// STORE 模式不压缩：zip 长度完全可预计算，Content-Length 准确，进度条可用；
// mp3/pdf 本身已是压缩格式，STORE 也几乎不损失体积。
const ZIP_CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
const crc32File = (file) =>
  new Promise((resolve, reject) => {
    let c = -1;
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => {
      for (const b of chunk) c = (c >>> 8) ^ ZIP_CRC_TABLE[(c ^ b) & 255];
    });
    stream.on('end', () => resolve((c ^ -1) >>> 0));
    stream.on('error', reject);
  });
// 对象按内容寻址、不可变：同一存储键的 CRC 永远一样，缓存住省得每次打包下载都全量重读
const CRC_CACHE = new Map();
const crc32FileCached = (file, storageKey) => {
  const hit = CRC_CACHE.get(storageKey);
  if (hit !== undefined) return Promise.resolve(hit);
  return crc32File(file).then((crc) => {
    if (CRC_CACHE.size > 5000) {
      // 封顶时只淘汰最早插入的一半（Map 保持插入序），全清会惊群式重算所有 CRC
      for (const oldest of [...CRC_CACHE.keys()].slice(0, CRC_CACHE.size - 2500)) CRC_CACHE.delete(oldest);
    }
    CRC_CACHE.set(storageKey, crc);
    return crc;
  });
};
const zipDosTime = (d) => ({
  time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
  date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
});

// /d/ 与 zip 两条路由共用的「按路径找清单节点」
function findManifestFolder(manifest, segs) {
  const item = manifest && (manifest.items || []).find((b) => b.name === segs[0]);
  if (!item) return null;
  let node = item.tree;
  const ancestors = [];
  for (const s of segs.slice(1)) {
    ancestors.push(node);
    node = (node.c || []).find((c) => c.t === 'd' && c.n === s);
    if (!node) return null;
  }
  return { node, batch, ancestors };
}

route('GET', /^\/api\/tree2\/zip\/([^/]+)\/(.+)$/, async (req, res, m) => {
  requireRead(req);
  const collection = safeCollection(m[1]);
  let segs;
  try {
    segs = decodeURIComponent(m[2]).split('/').map((s) => s.trim()).filter(Boolean);
  } catch {
    throw new HttpError(400, '路径不合法');
  }
  const found = findManifestFolder(await readManifestFile(collection).catch(() => null), segs);
  if (!found) throw new HttpError(404, '文件夹不存在或已移除');
  const { node, batch } = found;

  // 收集全部文件（递归），统计真实大小
  const entries = [];
  const walk = (n, rel) => {
    for (const c of n.c || []) {
      if (c.t === 'd') walk(c, rel + c.n + '/');
      else if (c.k) entries.push({ rel: rel + c.n, k: c.k });
    }
  };
  walk(node, '');
  if (!entries.length) throw new HttpError(404, '空文件夹没有可打包的内容');
  let totalUncompressed = 0;
  for (const e of entries) {
    const st = await fsp.stat(objPath(e.k)).catch(() => null);
    if (!st || !st.isFile()) throw new HttpError(404, '有文件还没入库，无法打包');
    e.size = st.size;
    e.abs = objPath(e.k);
    totalUncompressed += st.size;
  }
  if (totalUncompressed > 1024 * 1024 * 1024) throw new HttpError(413, '文件夹太大（打包上限 1 GB）');

  // STORE 格式长度完全确定：本地头 30+名，数据 size，中央头 46+名，EOCD 22
  let dataOffset = 0;
  let centralSize = 22;
  for (const e of entries) {
    e.nameBuf = Buffer.from(e.rel, 'utf8');
    e.localHeaderLen = 30 + e.nameBuf.length;
    e.centralLen = 46 + e.nameBuf.length;
    centralSize += e.centralLen;
    dataOffset += e.localHeaderLen + e.size;
  }
  const zipTotal = dataOffset + centralSize;
  const { time: dosT, date: dosD } = zipDosTime(new Date());
  const zipName = `${collection}-${segs[segs.length - 1]}.zip`;

  res.writeHead(200, {
    ...cors(req),
    'Content-Type': 'application/zip',
    'Content-Length': String(zipTotal),
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(zipName)}`,
    'Cache-Control': 'no-store',
  });
  if (req.method === 'HEAD') return res.end();

  const writeBuf = (b) => new Promise((ok) => { if (res.write(b)) ok(); else res.once('drain', ok); });
  const pipeFile = (file) => new Promise((ok, no) => {
    const stream = fs.createReadStream(file);
    stream.on('data', (c) => { if (!res.write(c)) { stream.pause(); res.once('drain', () => stream.resume()); } });
    stream.on('end', ok);
    stream.on('error', no);
  });

  let offset = 0;
  const central = [];
  for (const e of entries) {
    const crc = await crc32FileCached(e.abs, e.k);
    const h = Buffer.alloc(30);
    h.write('PK\x03\x04', 0, 'latin1');
    h.writeUInt16LE(20, 4);       // 版本
    h.writeUInt16LE(0x0800, 6);   // 标志：UTF-8 文件名
    h.writeUInt16LE(0, 8);        // STORE 不压缩
    h.writeUInt16LE(dosT, 10);
    h.writeUInt16LE(dosD, 12);
    h.writeUInt32LE(crc, 14);
    h.writeUInt32LE(e.size, 18);
    h.writeUInt32LE(e.size, 22);
    h.writeUInt16LE(e.nameBuf.length, 26);
    h.writeUInt16LE(0, 28);
    await writeBuf(h);
    await writeBuf(e.nameBuf);
    await pipeFile(e.abs);
    central.push({ nameBuf: e.nameBuf, crc, size: e.size, offset, dosT, dosD });
    offset += e.localHeaderLen + e.size;
  }
  const cdStart = offset;
  for (const c of central) {
    const cd = Buffer.alloc(46);
    cd.write('PK\x01\x02', 0, 'latin1');
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(c.dosT, 12);
    cd.writeUInt16LE(c.dosD, 14);
    cd.writeUInt32LE(c.crc, 16);
    cd.writeUInt32LE(c.size, 20);
    cd.writeUInt32LE(c.size, 24);
    cd.writeUInt16LE(c.nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(c.offset, 42);
    await writeBuf(cd);
    await writeBuf(c.nameBuf);
  }
  const eocd = Buffer.alloc(22);
  eocd.write('PK\x05\x06', 0, 'latin1');
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(central.length, 8);
  eocd.writeUInt16LE(central.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(dataOffset, 16);
  eocd.writeUInt16LE(0, 20);
  await writeBuf(eocd);
  res.end();
});

// ---------------- 下载/分享计数 ----------------
// 内存累计，每 60 秒落一次盘；重启丢失最多 1 分钟的计数
const STATS_FILE = path.join(SHARES_DIR, 'download-stats.json');
const statsMem = new Map();
let statsDirty = false;
fsp.readFile(STATS_FILE, 'utf8').then((raw) => {
  const j = JSON.parse(raw);
  for (const [k, v] of Object.entries(j)) statsMem.set(k, { dl: v.dl || 0, pv: v.pv || 0 });
}).catch(() => {});
setInterval(() => {
  if (!statsDirty) return;
  const o = {};
  for (const [k, v] of statsMem) o[k] = v;
  fsp.writeFile(`${STATS_FILE}.tmp`, JSON.stringify(o, null, 1)).then(() => fsp.rename(`${STATS_FILE}.tmp`, STATS_FILE)).then(() => { statsDirty = false; }).catch(() => {});
}, 60000).unref();
function bumpStat(key, field) {
  const e = statsMem.get(key) || { dl: 0, pv: 0 };
  e[field] = (e[field] || 0) + 1;
  statsMem.set(key, e);
  statsDirty = true;
}

route('GET', /^\/api\/tree2\/stats$/, async (req, res) => {
  requireWrite(req); // 管理数据，跟写接口同一把口令
  const keyMeta = await keyMetaMap();
  const rows = [];
  for (const [k, v] of statsMem) {
    const meta = keyMeta.get(k);
    rows.push({ key: k, name: (meta && meta.name) || k, collection: (meta && meta.collection) || '', downloads: v.dl, visits: v.pv });
  }
  rows.sort((a, b) => b.downloads * 1e9 + b.visits - (a.downloads * 1e9 + a.visits));
  json(res, 200, { rows: rows.slice(0, 50) });
});

// ---------------- 对象回收（remove 与 WebDAV DELETE 共用） ----------------
// 引用面：所有分组的清单（^\d{4}\.json$，调用方已先写盘，当前分组不含被移除的条目，
// 其余分组可能有同内容去重条目）+ audio-map / share-map / shares（键为裸 sha256）。
// 用原文包含做保守判断：宁可少删，不可误删还在用的对象。
// uplog 只是历史日志，不算引用；preview-cache 不归本服务管，不动。
async function collectGarbage(keys) {
  const deleted = [];
  const list = Array.isArray(keys) ? keys : [...(keys || [])];
  if (!list.length) return deleted;
  const refChunks = [];
  try {
    for (const f of (await fsp.readdir(cfg.data)).filter((f) => f.endsWith('.json') && f !== 'collections.json')) {
      refChunks.push(await fsp.readFile(path.join(cfg.data, f), 'utf8'));
    }
    for (const f of [ND_MAP_FILE, ND_SHARE_FILE]) {
      refChunks.push(await fsp.readFile(f, 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return '';
      }));
    }
    const refs = refChunks.join('\n');
    for (const k of list) {
      const sha = path.basename(k, path.extname(k));
      if (!sha || refs.includes(sha)) continue;
      try {
        await fsp.unlink(objPath(k));
        deleted.push(k);
        invalidateObjectKeys();
      } catch (error) {
        if (error.code !== 'ENOENT') console.error('[tree2] 对象回收失败', error);
      }
    }
  } catch (error) {
    console.error('[tree2] 引用检查失败，保留对象', error);
  }
  return deleted;
}

// ---------------- 删除/下架（管理，要口令） ----------------
// 从清单移除集合/子目录/单个文件；对象本体保留在 objects/（内容寻址，可能被别的键引用）
route('POST', /^\/api\/tree2\/remove$/, async (req, res) => {
  requireWrite(req);
  const body = JSON.parse((await readBody(req, 16 * 1024)) || '{}');
  const collection = safeCollection(body.collection);
  const folder = String(body.path || '').replace(/^\/+|\/+$/g, '');
  const name = body.name ? String(body.name).split(/[\\/]/).pop() : '';
  const segs = folder.split('/').filter(Boolean);
  if (!segs.length) throw new HttpError(400, 'path 不合法');

  return writeLibrary(async () => {
    const file = path.join(cfg.data, `${collection}.json`);
    const raw = await fsp.readFile(file, 'utf8').catch(() => null);
    if (!raw) throw new HttpError(404, '清单不存在');
    const manifest = JSON.parse(raw);
    const item = (manifest.items || []).find((b) => b.name === segs[0]);
    if (!item) throw new HttpError(404, '集合不存在');

    if (!name) assignFolderIds(manifest);
    const before = name ? null : folderIndex(manifest);
    let parentNode = null;
    let node = item.tree;
    for (const s2 of segs.slice(1)) {
      parentNode = node;
      node = (node.c || []).find((c) => c.t === 'd' && c.n === s2);
      if (!node) throw new HttpError(404, '子目录不存在');
    }

    // 收集子树里所有带存储键的文件节点（过滤前），供清单写盘后的引用检查做垃圾回收
    const collectKeys = (n, out = []) => {
      for (const c of n.c || []) {
        if (c.t === 'd') collectKeys(c, out);
        else if (c.k) out.push(c.k);
      }
      return out;
    };
    let removedFiles = 0;
    let removedName = '';
    let removedKeys = [];
    if (name) {
      const victim = (node.c || []).find((c) => c.t === 'f' && c.n === name);
      removedKeys = victim && victim.k ? [victim.k] : [];
      const before = (node.c || []).length;
      node.c = (node.c || []).filter((c) => !(c.t === 'f' && c.n === name));
      removedFiles = before - (node.c || []).length;
      if (!removedFiles) throw new HttpError(404, '文件不存在');
      removedName = name;
    } else if (parentNode) {
      removedFiles = countTreeFiles(node);
      removedKeys = collectKeys(node);
      parentNode.c = (parentNode.c || []).filter(c => c !== node);
      removedName = segs[segs.length - 1];
    } else {
      removedFiles = countTreeFiles(node);
      removedKeys = collectKeys(node);
      manifest.items = manifest.items.filter((b) => b.name !== segs[0]);
      removedName = segs[0];
    }

    if (before) rememberFolderChanges(manifest, before);
    // 重新统计
    recalcManifestStats(manifest);

    await writeJsonAtomic(file, manifest);
    manifestCache.delete(collection);
    // —— 垃圾回收：被移除的存储键若已无引用，连对象本体一起删 ——
    const deletedObjects = removedKeys.length ? await collectGarbage(removedKeys) : [];
    // 删除事件也要写进 uplog：本机镜像靠它把对应文件挪进下架回收区。
    // 不再笼统地记一个 remove + kind，直接按「删的是什么东西」分型（契约见 tree2-uplog.mjs），
    // 消费端不用再按 path 里有几段去猜。
    const removedKind = name ? 'file' : segs.length > 1 ? 'dir' : 'item';
    await appendUplog(`${removedKind}-remove`, collection, {
      kind: removedKind,
      path: name ? `${segs.join('/')}/${name}` : segs.join('/'),
      name: name || segs[segs.length - 1] || '',
      files: removedFiles,
      deletedObjects,
      actor: actorOf(req),
    });
    json(res, 200, { ok: true, removedFiles, removedName, deletedObjects });
  });
});

// ---------------- 重命名（管理，要口令） ----------------
// 三种目标，body 统一 { collection, path, name?, newName }：
//   name 给了          → 重命名 path 目录下的文件
//   path 多级          → 重命名最后一级子目录
//   path 只有一级      → 重命名整个集合（b.name + tree.n 同步改）
// 只改清单里的名字；对象本体是内容寻址，k 不变、不用动。
route('POST', /^\/api\/tree2\/rename$/, async (req, res) => {
  requireWrite(req);
  const body = JSON.parse((await readBody(req, 16 * 1024)) || '{}');
  const collection = safeCollection(body.collection);
  const folder = String(body.path || '').replace(/^\/+|\/+$/g, '');
  const newName = String(body.newName || '').trim();
  const name = body.name ? String(body.name).split(/[\\/]/).pop() : '';
  const segs = folder.split('/').filter(Boolean);
  if (!segs.length) throw new HttpError(400, 'path 不合法');
  if (!newName || /[\\/]/.test(newName) || newName === '.' || newName === '..' || /[\x00-\x1f]/.test(newName)) {
    throw new HttpError(400, '新名字不合法（不能为空、不能带斜杠）');
  }
  if (newName.length > 120) throw new HttpError(400, '新名字太长（≤120 字）');

  return writeLibrary(async () => {
    const file = path.join(cfg.data, `${collection}.json`);
    const raw = await fsp.readFile(file, 'utf8').catch(() => null);
    if (!raw) throw new HttpError(404, '清单不存在');
    const manifest = JSON.parse(raw);
    const item = (manifest.items || []).find((b) => b.name === segs[0]);
    if (!item) throw new HttpError(404, '集合不存在');

    if (!name) assignFolderIds(manifest);
    const before = name ? null : folderIndex(manifest);
    let renamed = '';
    if (name) {
      // 文件重命名：扩展名不能变（存储键 = sha256+扩展名，改了就对不上对象）
      //
      // ⚠️ 2026-12-13 事故：原来用 /\.[a-z0-9]{1,8}$/ 取扩展名，把
      // 「化学答案 12.09.pdf → 化学答案 12.10」这种**日期里的小数点**当成扩展名，
      // 判定 .pdf ≠ .10 直接拒绝，站主明明没改扩展名。
      //
      // 改成：扩展名只认「已知文档/音频扩展名」白名单；原名的扩展名必须在
      // 新名字末尾原样保留。新名字里出现的其它小数点一律当普通字符，
      // 不参与扩展名比较 —— 因为存储键看的是原名扩展名，改不了。
      const knownExt = KNOWN_EXT.find((e) => name.toLowerCase().endsWith(e)) || '';
      if (knownExt && !newName.toLowerCase().endsWith(knownExt)) {
        throw new HttpError(
          400, `扩展名不能改（会破坏存储键），新名字要以 ${knownExt} 结尾`);
      }
      let node = item.tree;
      for (const s2 of segs.slice(1)) {
        node = (node.c || []).find((c) => c.t === 'd' && c.n === s2);
        if (!node) throw new HttpError(404, '子目录不存在');
      }
      const target = (node.c || []).find((c) => c.t === 'f' && c.n === name);
      if (!target) throw new HttpError(404, '文件不存在');
      if ((node.c || []).some((c) => c.t === 'f' && c.n === newName && c !== target)) {
        throw new HttpError(409, '同级已有同名文件');
      }
      target.n = newName;
      renamed = 'file';
    } else if (segs.length > 1) {
      // 子目录重命名
      let parent = item.tree;
      for (const s2 of segs.slice(1, -1)) {
        parent = (parent.c || []).find((c) => c.t === 'd' && c.n === s2);
        if (!parent) throw new HttpError(404, '子目录不存在');
      }
      const dirName = segs[segs.length - 1];
      const target = (parent.c || []).find((c) => c.t === 'd' && c.n === dirName);
      if (!target) throw new HttpError(404, '子目录不存在');
      if ((parent.c || []).some((c) => c.t === 'd' && c.n === newName && c !== target)) {
        throw new HttpError(409, '同级已有同名目录');
      }
      target.n = newName;
      renamed = 'dir';
    } else {
      // 集合重命名
      if ((manifest.items || []).some((b) => b.name === newName && b !== batch)) {
        throw new HttpError(409, '已有同名集合');
      }
      const oldName = item.name;
      item.name = newName;
      if (item.tree && item.tree.n === oldName) item.tree.n = newName;
      // 阶段/类型/日期都从名字推导：改名后必须重算，否则前端按 section 分组会挂在旧阶段下
      item.section = sectionOf(newName);
      item.type = itemTypeOf(newName);
      // 日期从名字里提（如 2026.12 / 2025-8 / 2026年3月）；此前正则写成 d{4}（少了反斜杠），
      // 永远匹配不上，每次重命名都把 date 清空
      item.date = (/(\d{4}[.\-年]\d{1,2})/.exec(newName) || [, ''])[1];
      renamed = 'batch';
    }

    if (before) rememberFolderChanges(manifest, before);
    // 重新统计（与 remove 同款；此前漏了 totals，首页合计会停在旧数字）
    recalcManifestStats(manifest);

    await writeJsonAtomic(file, manifest);
    manifestCache.delete(collection);
    // 改名事件写进 uplog：本机镜像靠它把磁盘上的旧名改成新名，
    // 否则下一次落盘会用本地旧名把云端新名覆盖回去
    await appendUplog('item-move', collection, {
      kind: renamed,
      path: folder,
      name: name || '',
      newName,
      actor: actorOf(req),
    });
    json(res, 200, { ok: true, kind: renamed, newName });
  });
});

// ---------------- 短链分享（管理，要口令） ----------------
// 给存储键生成「短码 + 四位提取码」，Console 只显示短链
route('POST', /^\/api\/tree2\/shortlink$/, async (req, res) => {
  requireWrite(req);
  const body = JSON.parse((await readBody(req, 16 * 1024)) || '{}');
  const collection = safeCollection(body.collection);
  const key = safeKey(body.key);
  const st = await fsp.stat(objPath(key)).catch(() => null);
  if (!st || !st.isFile()) throw new HttpError(404, '这个文件不在对象库里');
  const meta = (await keyMetaMap()).get(key);
  const result = await shortLinks.create({
    key,
    name: body.name || (meta && meta.name) || path.basename(key),
    collection: collection,
    ext: path.extname(key),
    size: st.size,
  });
  const base = `${(req.headers['x-forwarded-proto'] || 'https').split(',')[0]}://${req.headers['x-forwarded-host'] || req.headers.host || 'files.example.com'}`;
  json(res, 200, { ...result, url: `${base}/s/${result.code}` });
});

// 列出 / 吊销短链（运维）
route('GET', /^\/api\/tree2\/shortlink$/, async (req, res) => {
  requireWrite(req);
  json(res, 200, { items: (await shortLinks.list()).map(({ pin, ...rest }) => rest), total: (await shortLinks.load()).length });
});

route('DELETE', /^\/api\/tree2\/shortlink\/([0-9a-z]{4})$/, async (req, res, [, code]) => {
  requireWrite(req);
  const removed = await shortLinks.revoke(code);
  if (!removed) throw new HttpError(404, '分享码不存在');
  json(res, 200, { ok: true });
});

// ---------------- 集合内目录整理 ----------------
route('POST', /^\/api\/tree2\/arrange$/, async (req, res) => {
  requireWrite(req);
  let body;
  try { body = JSON.parse(await readBody(req, 16 * 1024)); }
  catch (error) { if (error instanceof SyntaxError) throw new HttpError(400, '目录操作请求格式不合法'); throw error; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, '目录操作请求格式不合法');
  const collection = safeCollection(body.collection);
  const { action, source, destination, name, kind, revision } = body;
  if (revision !== undefined && (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision))) {
    throw new HttpError(400, '请先预览目录操作');
  }
  const operation = { action, source, destination, name, kind };
  const run = async () => {
    const manifest = await readManifestFile(collection).catch(error => {
      if (error.code === 'ENOENT') throw new HttpError(404, '清单不存在');
      throw error;
    });
    let plan;
    try {
      plan = planArrangement(manifest, operation);
      if (revision !== undefined) {
        if (revision !== plan.summary.revision) throw new HttpError(409, '清单已更新，请重新预览');
        assignFolderIds(manifest);
        const before = folderIndex(manifest);
        plan.apply();
        assignFolderIds(manifest);
        rememberFolderChanges(manifest, before);
        // 跨集合移动后集合统计整体重算，页面数字与实际内容对得上
        if (plan.summary.crossBatch) recalcManifestStats(manifest);
      }
    } catch (error) {
      if (error instanceof ArrangeError) throw new HttpError(error.status, error.message);
      throw error;
    }
    if (revision === undefined) return json(res, 200, plan.summary);
    recalcManifestStats(manifest);
    await writeJsonAtomic(path.join(cfg.data, `${collection}.json`), manifest);
    manifestCache.delete(collection);
    await appendUplog('arrange', collection, { ...operation, actor: actorOf(req) });
    json(res, 200, { ok: true, ...plan.summary });
  };
  return revision === undefined ? run() : writeLibrary(run);
});

// ---------------- 预建空条目（admin：先建条目再发顾客口令） ----------------
route('POST', /^\/api\/tree2\/items$/, async (req, res) => {
  requireWrite(req);
  const body = JSON.parse((await readBody(req, 16 * 1024)) || '{}');
  const collection = safeCollection(body.collection);
  const name = String(body.name || '').trim().replace(/^\/+|\/+$/g, '');
  if (!name) throw new HttpError(400, '集合名不能为空');
  if (name === '.' || name === '..' || /[\\/\x00-\x1f]/.test(name)) throw new HttpError(400, '集合名不合法');
  if (name.length > 120) throw new HttpError(400, '集合名太长（≤120 字）');
  return writeLibrary(async () => {
    const file = path.join(cfg.data, collection + '.json');
    const raw = await fsp.readFile(file, 'utf8').catch(() => null);
    if (!raw) throw new HttpError(404, '该分组的清单还没生成');
    const manifest = JSON.parse(raw);
    manifest.items = manifest.items || [];
    if (manifest.items.some((b) => b.name === name)) return json(res, 200, { ok: true, created: false });
    manifest.items.push(newItem(name));
    manifest.items.sort(sortNames);
    recalcManifestStats(manifest); // 统一走共享实现（batch / attach / remove / rename 同款）
    await writeJsonAtomic(file, manifest);
    manifestCache.delete(collection);
    json(res, 200, { ok: true, created: true, section: sectionOf(name) });
  });
});

// ---------------- 创建板块定义（admin） ----------------
// POST /api/tree2/section { collection, key, name }
// 在清单的 sections 里登记一个板块（如「I · 十二月」）。只建定义，不建条目：
// section 本身是虚拟分组，条目靠名字首字母自动归入（sectionOf）。
// ⚠️ 2026-12-14 起不再收 note：阶段说明由前端从该阶段条目的现算简称 abbr 拼，
// 静态 note 会跟着上一年抄错（见 examAbbrOf 的注释）。
// 幂等：key 已存在时返回 created:false，不报错——与 POST /items 的语义一致。
route('POST', /^\/api\/tree2\/section$/, async (req, res) => {
  requireWrite(req);
  const body = JSON.parse((await readBody(req, 16 * 1024)) || '{}');
  const collection = safeCollection(body.collection);
  const key = String(body.key || '').trim();
  const name = String(body.name || '').trim();
  if (!key) throw new HttpError(400, '板块 key 不能为空');
  // key 是虚拟路径（section:A）与前端路由的一部分，只允许字母数字和 CJK
  if (!/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,15}$/u.test(key)) throw new HttpError(400, '板块 key 不合法（字母/数字/中文，≤16 字符）');
  if (key === 'undefined' || key === 'null') throw new HttpError(400, '板块 key 不合法');
  if (name.length > 60) throw new HttpError(400, '板块名太长（≤60 字）');
  if (!name) throw new HttpError(400, '板块 name 不能为空');
  return writeLibrary(async () => {
    const file = path.join(cfg.data, collection + '.json');
    const raw = await fsp.readFile(file, 'utf8').catch(() => null);
    if (!raw) throw new HttpError(404, '该资料库的清单还没生成');
    const manifest = JSON.parse(raw);
    manifest.sections = manifest.sections || {};
    if (manifest.sections[key]) return json(res, 200, { ok: true, created: false, key });
    manifest.sections[key] = { name };
    // sections 不是统计字段，无需 recalcManifestStats；但清单变了要失效缓存
    await writeJsonAtomic(file, manifest);
    manifestCache.delete(collection);
    json(res, 200, { ok: true, created: true, key });
  });
});

async function readBody(req, limit) {
  const chunks = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > limit) throw new HttpError(413, '请求体太大');
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// 集合元数据规则与 build-tree2-index.mjs 保持一致（新建集合时现场推导）
const T2_SUBJECTS = ['语文', '数学', '英语', '日语', '物理', '化学', '生物', '政治', '历史', '地理'];
const sectionOf = (batchName) => {
  const first = batchName.slice(0, 1).toUpperCase();
  return 'ABCDEFGHZ'.includes(first) ? first : '省外';
};
const itemTypeOf = (batchName) => {
  const st = sectionOf(batchName);
  if (st === 'Z') return '学科专练';
  if (st === 'H') return '考前模拟';
  for (const t of ['省质检', '一模', '二检', '三检', '一检', '开学考', '联考', '期中', '期末', '月考', '质检', '模拟', '测评']) {
    if (batchName.includes(t)) return t;
  }
  return '考试';
};
const sortNames = (a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true });
const sortChildren = (a, b) => a.t === b.t ? a.n.localeCompare(b.n, 'zh-Hans-CN', { numeric: true }) : a.t === 'd' ? -1 : 1;
function newItem(name) {
  return {
    name, section: sectionOf(name), type: itemTypeOf(name),
    date: (/(\d{4}[.\-年]\d{1,2})/.exec(name) || [, ''])[1],
    files: 0, dirs: 0, bytes: 0, subj: [],
    tree: newFolder(name),
  };
}

// ---------------- 分片上传（admin） ----------------
// `a580c0e` 移除网页上传时把这一整块（attachToManifest / uploadDirectory / mergeParts
// + part/commit 两条路由）都删了，只留一句「上传只走 WebDAV」的注释。
// 但 eea-bot 的私聊 /状态 上传一直调这三条路由 → 机器人入库全线 404。
// 2026-12-08 按现存命名重建，并按 uplog 新契约（appendUplog(type, collection, fields)）写入。
//
//   GET  /api/tree2/files/:collection?h=<sha256>&ext=.pdf      秒传探测 → {exists, key}
//   PUT  /api/tree2/files/:collection/part?k=&i=&n=&uploadId=  收第 i 片（≤8MB，可乱序可重传）
//   POST /api/tree2/files/:collection/commit                  合并 + 校验 sha256 + 落对象库 + 写清单
const MAX_PART = 8 * 1024 * 1024;

/** 上传会话的临时目录：按 collection+key+口令+uploadId 做哈希隔离，互不干扰。 */
function uploadDirectory(collection, key, auth, uploadId) {
  if (uploadId != null && (typeof uploadId !== 'string' || !/^[0-9a-f]{32}$/.test(uploadId))) {
    throw new HttpError(400, '上传会话不合法');
  }
  const scope = createHash('sha256')
    .update(JSON.stringify([collection, key, auth.kind, auth.rec?.id, uploadId ?? null]))
    .digest('hex');
  return path.join(TMP, scope);
}

/** 顺序合并分片到 tempFile，边写边算 sha256；缺片抛 409，校验不过抛 422。 */
async function mergeParts(dir, parts, tempFile, expect) {
  let size = 0;
  const hash = createHash('sha256');
  await pipeline(async function* () {
    for (let i = 0; i < parts; i++) {
      const piece = path.join(dir, `${i}.part`);
      const stat = await fsp.stat(piece).catch(error => {
        if (error.code === 'ENOENT') throw new HttpError(409, `缺第 ${i} 片，请重传`);
        throw error;
      });
      if (!stat.isFile()) throw new HttpError(409, `缺第 ${i} 片，请重传`);
      for await (const chunk of fs.createReadStream(piece)) {
        size += chunk.length;
        hash.update(chunk);
        yield chunk;
      }
    }
  }, fs.createWriteStream(tempFile, { flags: 'wx' }));
  if (hash.digest('hex') !== expect) throw new HttpError(422, '内容校验失败：合并后的 sha256 与上传前不一致');
  return size;
}

/**
 * 把一个已落库的对象挂到清单里的指定位置。
 * folder = [条目名, 子目录…]；条目/子目录不存在就现场建。同名文件视为覆盖（changed 才发推送）。
 */
async function attachToManifest(collection, manifest, key, body, actor, uploadKind) {
  const file = path.join(cfg.data, `${collection}.json`);
  const { folder: segs, name, size } = body;
  const ext = (/\.([a-z0-9]{1,8})$/i.exec(name) || [, ''])[1].toLowerCase();
  manifest.items ||= [];

  // 第一段是条目名（items 里的一项），找不到就新建
  let item = manifest.items.find(b => b.name === segs[0]);
  if (!item) {
    item = newItem(segs[0]);
    manifest.items.push(item);
    manifest.items.sort(sortNames);
  }

  // 其余段是子目录链，逐层找到/新建目录节点
  let parent = item.tree;
  for (const segment of segs.slice(1)) {
    let sub = (parent.c || []).find(c => c.t === 'd' && c.n === segment);
    if (!sub) {
      sub = newFolder(segment);
      (parent.c ||= []).push(sub);
      parent.c.sort(sortChildren);
    }
    parent = sub;
  }

  parent.c ||= [];
  const existing = (parent.c || []).find((c) => c.t === 'f' && c.n === name);
  const changed = existing?.k !== key;
  const attributes = { s: size, h: body.sha256, k: key, e: ext ? `.${ext}` : '' };
  if (existing) Object.assign(existing, attributes);
  else {
    // w（首次入库日期）与 build-tree2-index 同格式：首页「最近 7 天新增」和排序都靠它
    parent.c.push({ n: name, t: 'f', ...attributes, w: new Date().toISOString().slice(0, 10) });
    parent.c.sort(sortChildren);
  }
  item.subj = [...new Set([...(item.subj || []), ...T2_SUBJECTS.filter((s) => name.includes(s))])];

  // 更新统计，页面刷新后数字对得上
  recalcManifestStats(manifest);
  if (manifest.totals) manifest.totals.uniqueFiles = null;

  // 入库成功：排队一条推送事件（具体怎么发在 tree2-ingest-push.mjs 里）
  const notification = changed
    ? await ingestPush.enqueue({
        collection,
        batchId: item.tree.folderId,
        batch: item.name,
        name,
        origin: uploadKind,
        key,
        folder: segs,
      })
    : undefined;
  try {
    await writeJsonAtomic(file, manifest);
  } catch (error) {
    ingestPush.cancel(notification);
    throw error;
  }
  manifestCache.delete(collection);

  // 记录「本机上传」来源（区别于 pan-sync 从本地盘发布的那批），
  // 本地的 tree2-publish 每次发布会把这些采纳回本地清单，避免被重建覆盖。
  // 走 uplog 契约 v2：type='upload'，字段里只带 collection（不再写 group/season）
  await appendUplog('upload', collection, { key, name, folder: segs.join('/'), sha256: body.sha256, actor });
}

route('PUT', /^\/api\/tree2\/files\/([^/]+)\/part$/, async (req, res, [, collection], url) => {
  requireWrite(req);
  collection = safeCollection(collection);
  const key = safeKey(url.searchParams.get('k'));
  const index = Number(url.searchParams.get('i'));
  const total = Number(url.searchParams.get('n'));
  const uploadId = url.searchParams.get('uploadId') || null;
  if (!Number.isInteger(index) || index < 0 || index >= MAX_PARTS) throw new HttpError(400, '分片序号不合法');
  if (!Number.isInteger(total) || total < 1 || total > MAX_PARTS) throw new HttpError(400, '分片总数不合法');

  const dir = uploadDirectory(collection, key, { kind: 'admin' }, uploadId);
  await fsp.mkdir(dir, { recursive: true });

  // 收字节：边收边计数，超过单片上限立刻拒
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_PART) throw new HttpError(413, `单片不能超过 ${MAX_PART / 1024 / 1024} MB`);
    chunks.push(chunk);
  }
  await fsp.writeFile(path.join(dir, `${index}.part`), Buffer.concat(chunks));
  return json(res, 200, { ok: true, index, received: size });
});

route('POST', /^\/api\/tree2\/files\/([^/]+)\/commit$/, async (req, res, [, collection]) => {
  requireWrite(req);
  collection = safeCollection(collection);
  const body = JSON.parse((await readBody(req, 1024 * 1024)) || '{}');
  const key = safeKey(body.key);
  const name = String(body.name || '').replace(/[\r\n"]/g, '').trim();
  const folder = Array.isArray(body.folder) ? body.folder.map((s) => String(s).trim()).filter(Boolean) : [];
  const sha256 = String(body.sha256 || '').toLowerCase();
  const size = Number(body.size || 0);
  const parts = Number(body.parts || 1);
  const uploadId = body.uploadId || null;
  if (!name) throw new HttpError(400, '文件名不能为空');
  if (!folder.length) throw new HttpError(400, 'folder 至少要有一个条目名');
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new HttpError(400, 'sha256 不合法');
  if (key.split('/')[1].split('.')[0] !== sha256) throw new HttpError(400, 'key 与 sha256 不一致');

  const target = objPath(key);
  const already = await fsp.stat(target).then((s) => s.isFile()).catch(() => false);
  let reused = false;

  if (already) {
    // 秒传：对象已在库，不必再传字节
    reused = true;
  } else {
    const dir = uploadDirectory(collection, key, { kind: 'admin' }, uploadId);
    const tempFile = target + '.' + process.pid + '.tmp';
    try {
      await fsp.mkdir(path.dirname(target), { recursive: true });
      const got = await mergeParts(dir, parts, tempFile, sha256);
      if (size && got !== size) throw new HttpError(422, `大小不符：声明 ${size}，实际 ${got}`);
      await fsp.rename(tempFile, target);
    } catch (error) {
      await fsp.unlink(tempFile).catch(() => {});
      throw error;
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  // 写进清单（写库串行队列）
  const actor = actorOf(req) || 'admin';
  await writeLibrary(async () => {
    const manifest = await readManifestFile(collection);
    if (!manifest) throw new HttpError(404, '该分组的清单还没生成');
    await attachToManifest(collection, manifest, key, { folder, name, size, sha256 }, actor, 'api');
  });

  return json(res, 200, { ok: true, key, reused });
});

// 入库推送：队列、发送、重试全在 tree2-ingest-push.mjs。
// 这里只负责把「读配置 / 读 manifest」这两项能力注进去，然后起轮询。
const updateCredentials = cfg.token && !cfg.privateRead ? await readUpdateCredentials(SHARES_DIR) : {};
const ingestPush = createIngestPush({
  sharesDir: SHARES_DIR,
  endpoint: resolveUpdateEndpoint(cfg, updateCredentials),
  token: typeof updateCredentials.token === 'string' ? updateCredentials.token : '',
  writeLibrary,
  readManifest: readManifestFile,
  log: (m) => console.log(m),
});

const UPLOG_FILE = path.join(SHARES_DIR, 'uplog.json');

// 追加一条事件到 uplog，本机镜像程序读出来把改动落到 D:\web\2027届。
// 字段拼装与 type 取值全在 tree2-uplog.mjs 里（契约只此一份），这里只管读写这个 JSON 文件。
// 调用方写法：appendUplog('upload', collection, { key, name, ... })
async function appendUplog(type, collection, fields) {
  try {
    let entry;
    try {
      entry = makeEvent(type, collection, fields);
    } catch (error) {
      // 契约写错是代码 bug，不是运行期故障：记下来但别把整条请求打断
      console.error(`[tree2] uplog 事件不合法：${error.message}`);
      return;
    }
    let list = [];
    try {
      list = JSON.parse(await fsp.readFile(UPLOG_FILE, 'utf8'));
      if (!Array.isArray(list)) list = [];
    } catch { /* 首条 */ }
    list.push(entry);
    if (list.length > UPLOG_MAX) list = list.slice(-UPLOG_MAX);
    await writeJsonAtomic(UPLOG_FILE, list, 1);
  } catch (error) {
    console.error('[tree2] 写入上传日志失败', error);
  }
}


// 站点公开配置：静态页（index.html、Navidrome 页脚）从这里取备案号等环境值
route('GET', /^\/api\/tree2\/site$/, (req, res) => {
  // 备案号一辈子不变：让浏览器当天直接用本地缓存，不必每次回源拉这几十字节
  json(res, 200, { icp: cfg.icp }, { 'Cache-Control': 'public, max-age=86400' });
});

route('GET', /^\/api\/tree2\/health$/, async (req, res) => {
  const files = await fsp.readdir(cfg.data).catch(() => []);
  json(res, 200, {
    ok: true,
    store: cfg.store,
    data: cfg.data,
    manifests: files.filter((f) => f.endsWith('.json')).length,
    objects: (await objectKeys()).size,
    auth: Boolean(cfg.token),
    allowOrigin: cfg.allowOrigin,
  });
});

// ---------------------------------------------------------------- 静态：前端（开 8787 直接访问，或让 Flyfish 同源）

/**
 * 根路径落地页。
 * 直接开 http://host:8787/ 的人多半是想「看看有什么」，给一个带链接的页面比 {"error":"没找到"} 有用得多。
 */
route('GET', /^\/$/, async (req, res, m, url) => {
  // 带参数的根路径（/?s=2026 这类书签/分享，和线上站点一样的地址形态）直接进资料库；
  // 落地页只保留给裸根路径，纯本地开发用。
  if (url.search) {
    res.writeHead(302, { ...cors(req), Location: `/tree2/index.html${url.search}` });
    return res.end();
  }
  const files = await fsp.readdir(cfg.data).catch(() => []);
  const collections = files.filter((f) => f.endsWith('.json') && f !== 'collections.json').map((f) => f.replace(/\.json$/, '')).sort();
  const addr = req.headers.host || '127.0.0.1:8787';
  const api = `http://${addr}`;
  const row = (label, href, note) =>
    `<tr><td><a href="${href}">${label}</a></td><td><code>${href.replace(api, '')}</code></td><td>${note}</td></tr>`;
  const html = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>tree2 文件服务</title>
${SHARE_PAGE_THEME}
<style>
 :root{--paper:var(--t2-paper);--card:var(--t2-card);--ink:var(--t2-ink);--line:var(--t2-line);--sub:var(--t2-muted)}
 *{box-sizing:border-box}
 body{margin:0;padding:0 20px 48px;font:14px/1.7 "Microsoft YaHei","PingFang SC",sans-serif;color:var(--ink);
      background:radial-gradient(900px 340px at 50% -10%,#fff6e0,rgba(255,246,224,0) 70%),var(--paper);
      transition:background-color .3s ease,color .3s ease}
 html[data-theme="dark"] body{background:radial-gradient(900px 340px at 50% -10%,#232a36,rgba(35,42,54,0) 70%),var(--paper)}
 .t-top{position:sticky;top:0;z-index:10;display:flex;align-items:center;gap:12px;height:52px;
        margin:0 -20px 26px;padding:0 16px;background:rgba(255,250,240,.86);backdrop-filter:blur(10px);
        border-bottom:1px solid var(--t2-line);transition:background-color .3s ease,border-color .3s ease}
 html[data-theme="dark"] .t-top{background:rgba(23,25,29,.86)}
 .t-brand{font-weight:900;letter-spacing:.04em}
 .t-brand small{font-weight:500;font-size:11px;color:var(--sub);letter-spacing:.18em;margin-left:6px}
 .t-spacer{flex:1}
 .t-link{padding:7px 14px;background:var(--t2-action);color:var(--t2-action-ink);border-radius:9px;text-decoration:none;font-weight:600;font-size:13px}
 main{max-width:760px;margin:0 auto}
 h1{font-size:24px;margin:0 0 4px}p.deck{color:var(--sub);margin:0 0 24px}
 table{border-collapse:collapse;width:100%;background:var(--card);border:1px solid var(--line);border-radius:10px;overflow:hidden;transition:background-color .3s ease,border-color .3s ease}
 td{padding:9px 12px;border-bottom:1px solid var(--t2-line);vertical-align:top}
 tr:last-child td{border-bottom:0}
 code{font-size:12px;color:var(--sub);word-break:break-all}
 a{color:var(--ink)}
 .big{display:inline-block;margin:0 0 24px;padding:11px 20px;background:var(--t2-action);color:var(--t2-action-ink);border-radius:9px;text-decoration:none}
 h2{font-size:15px;margin:26px 0 8px}
 .theme-anim *,.theme-anim body{transition:background-color .32s ease,color .32s ease,border-color .32s ease !important}
</style></head>
<body>
<header class="t-top">
  <span class="t-brand">tree2 文件服务<small>DEV SERVER</small></span>
  <span class="t-spacer"></span>
  <a class="t-link" href="/tree2/index.html?api=${api}">打开资料库 →</a>
  ${themeToggle}
</header>
<main>
<h1>tree2 文件服务</h1>
<p class="deck">静态页面 + 清单 + 文件字节。下面每个链接都能直接点。</p>
<table>
${row('资料库页面', `/tree2/index.html?api=${api}`, '目录树、搜索、在线预览、上传')}
${row('健康检查', '/api/tree2/health', '存储路径、清单数、已入库对象数')}
${row('分组索引', '/api/tree2/collections', collections.join(' / ') || '还没有清单')}
${collections.map((y) => row(`${y} 分组清单`, `/api/tree2/collections/${y}`, '目录树 + 每个文件的 sha256 / 存储键')).join('')}
</table>
<h2>给 Flyfish 或别的页面用</h2>
<p class="deck">跨域直接请求下面这些地址；如果要嵌在本站域名下，用 <code>server/tree2.mjs</code> 网关做同源转发。</p>
<table>
${row('取文件', `/api/tree2/files/${collections[collections.length - 1] || '2026'}?k=ab%2F&lt;sha256&gt;.pdf`, '支持 Range，加 &amp;download=1 走附件下载')}
${row('秒传探测', `/api/tree2/files/${collections[collections.length - 1] || '2026'}?h=&lt;sha256&gt;`, '返回 {exists,key}')}
${row('存储状态', `/api/tree2/storage/${collections[collections.length - 1] || '2026'}`, '只列真正在盘上的键')}
</table>
</main>
</body></html>`;
  res.writeHead(200, { ...cors(req), 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(html);
});

async function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel.endsWith('/')) rel += 'index.html';
  const base = path.join(cfg.root, 'public');
  const file = path.join(base, rel);
  if (!file.startsWith(base + path.sep)) throw new HttpError(403, '禁止访问');
  const st = await fsp.stat(file).catch(() => null);
  if (!st || !st.isFile()) throw new HttpError(404, '没找到');
  const ext = path.extname(file).toLowerCase();
  // pdf.js 的 cmaps/*.bcmap 没有扩展名，漏掉会让中文 PDF 变成方块
  const isCmap = file.includes(`${path.sep}cmaps${path.sep}`) && !ext;
  // 缓存策略：页面的 HTML/JS/CSS 必须每次验证，配 ETag 走 304 很快。
  // 之前给 js/css 设了 max-age=3600，结果改完代码刷新时 HTML 是新的、JS 是缓存里的旧的，
  // 版本错配直接崩（新版 HTML 删掉的按钮，旧版 JS 还在绑事件）。
  // vendor/ 下的第三方库文件名带版本号、内容不变，可以放心长缓存。
  const isVendor = file.includes(`${path.sep}vendor${path.sep}`);
  const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ...cors(req), ETag: etag, 'Cache-Control': isVendor ? 'public, max-age=31536000, immutable' : 'no-cache' });
    return res.end();
  }
  res.writeHead(200, {
    ...cors(req),
    'Content-Type': isCmap ? 'application/octet-stream' : MIME[ext] || 'application/octet-stream',
    'Content-Length': st.size,
    ETag: etag,
    'Cache-Control': isVendor ? 'public, max-age=31536000, immutable' : 'no-cache',
  });
  if (req.method === 'HEAD') return res.end();
  await pipeline(fs.createReadStream(file), res).catch(() => {});
}

// ---------------------------------------------------------------- 主循环

// WebDAV 网关实例（只读访客账号，见 tree2-webdav.mjs 头部说明）
const webdav = createWebdavHandler({
  dataDir: cfg.data,
  objectsDir: OBJECTS,
  // ⚠️ WebDAV 只剩一个**只读**账号（2026-12-09 站主要求）。
  // 以前这里传 cfg.token + TREE2_WEBDAV_TOKEN + TREE2_CUSTOMER_TOKEN，于是
  //   · 主口令 = WebDAV 最高权限（读写删全开）
  //   · customer 口令 = 可上传
  // 两者都是「只要知道口令就能改资料库」的隐患，现已全部移除：
  //   · 主口令（cfg.token）只给 HTTP API（机器人 / 网页管理台），不进 WebDAV
  //   · TREE2_WEBDAV_TOKEN / TREE2_CUSTOMER_TOKEN / *_ADMIN_USER / *_CUSTOMER_USER
  //     这些键代码里**不再读取**，留在 .env 里也没用
  // WebDAV 的写路径（PUT/MKCOL/DELETE/MOVE）整段删除了，不复存在；
  // 要改资料请走 /api/tree2/*（机器人用的就是它）。
  visitorToken: process.env.TREE2_VISITOR_TOKEN || '',
  // Basic 用户名可选配（不配则用户名随意，口令决定角色）
  visitorUser: process.env.TREE2_VISITOR_USER || '',
  // WebDAV 读缓存：客户端（RaiDrive 等虚拟盘）打开大 PDF 时会反复随机 Range 读，
  // 每次都回对象库开销太大，WPS 等到崩。缓存一份在本地盘，随机读就变成普通本地读。
  // 放在 store 旁边（与对象库同盘同权限），不污染 web 根；容量按 LRU 淘汰，
  // 可用 TREE2_WEBDAV_CACHE_MB 调整，设 0 关闭。
  // 注意：测试用临时 store，缓存自然落到临时目录，不会在仓库里留垃圾。
  readCacheDir: cfg.webdavCacheMb > 0 ? path.join(cfg.store, 'webdav-cache') : '',
  readCacheBytes: cfg.webdavCacheMb * 1024 * 1024,
  log: (m) => console.log(m),
});

const playerDirectory = cfg.host === '127.0.0.1' && process.env.TREE2_LOCAL_PLAYER_DIR;
const { createLocalPlayer, localPlayerId } = playerDirectory ? await import('./preview-local-player.mjs') : {};
const serveLocalPlayer = await createLocalPlayer?.(playerDirectory, async key => (await keyMetaMap()).get(key));

async function tree2Handler(req, res) {
  // json() 需要读 Origin 才能回正确的 CORS 头
  res.req = req;
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // WebDAV 网关：把哈希对象库翻译成中文名目录树（读写双向），见 tree2-webdav.mjs。
  // 必须排在通用 OPTIONS 拦截之前——WebDAV 客户端靠 OPTIONS 的 DAV 头探测能力，
  // 拿不到 DAV: 1,2 会判定文件夹无效、不再尝试。
  if (req.url === '/webdav' || req.url.startsWith('/webdav/')) {
    return webdav(req, res);
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204, cors(req));
    return res.end();
  }
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (serveLocalPlayer && (req.method === 'GET' || req.method === 'HEAD')) {
      if (url.pathname.startsWith('/music/share/')) {
        requireRead(req);
        if (await serveLocalPlayer(req, res, url)) return;
      }
      if (/^\/(?:music-custom\.(?:js|css)|assets\/(?:facivon\.svg|pet\.gif))$/.test(url.pathname)) {
        return await serveStatic(req, res, `/tree2${url.pathname}`);
      }
    }
    for (const entry of router) {
      // HEAD 按 GET 处理：<audio preload="metadata">、下载器的探测、CORS 预检都会先发 HEAD，
      // 只认 GET 的话它们一律拿 404，音频就播不了、下载器也不认。
      const method = req.method === 'HEAD' ? 'GET' : req.method;
      if (entry.method !== method) continue;
      const match = entry.re.exec(url.pathname);
      if (!match) continue;
      return await entry.fn(req, res, match, url);
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      const pathname = /^(?:\/vendor\/|\/js\/(?:theme|preview|wmf-view)\.js$)/.test(url.pathname) ? `/tree2${url.pathname}` : url.pathname;
      return await serveStatic(req, res, pathname);
    }
    throw new HttpError(404, '没有这个接口');
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) console.error('[tree2]', url.pathname, e);
    if (res.headersSent) return res.end();
    json(res, status, {
      error: e instanceof HttpError ? e.message : '服务器错误',
      ...(e instanceof HttpError && e.code ? { code: e.code } : {}),
    }, cors(req));
  }
}

const server = http.createServer(tree2Handler);

// ---------------- 分片临时目录 GC ----------------
// 清理一天未更新的上传会话。
async function sweepTmpParts() {
  const dirs = await fsp.readdir(TMP).catch(() => []);
  const now = Date.now();
  for (const d of dirs) {
    if (!/^(?:[0-9a-f]{64}|[0-9a-f]{2}_[0-9a-f]{64}(?:\.[a-z0-9]{1,8})?)$/.test(d)) continue;
    const p = path.join(TMP, d);
    const s = await fsp.stat(p).catch(() => null);
    if (s && now - s.mtimeMs > 24 * 3600 * 1000) {
      await fsp.rm(p, { recursive: true, force: true }).catch(() => {});
    }
  }
}

async function sweepMergedFiles() {
  const cutoff = Date.now() - 24 * 3600 * 1000;
  for (const prefix of await fsp.readdir(OBJECTS).catch(() => [])) {
    if (!/^[0-9a-f]{2}$/.test(prefix)) continue;
    const directory = path.join(OBJECTS, prefix);
    for (const name of await fsp.readdir(directory).catch(() => [])) {
      if (!/^[0-9a-f]{64}(?:\.[a-z0-9]{1,8})?\.(?:\d+|[0-9a-f-]{36})\.tmp$/.test(name)) continue;
      const file = path.join(directory, name);
      const stat = await fsp.lstat(file).catch(() => null);
      if (stat?.isFile() && stat.mtimeMs < cutoff) await fsp.unlink(file).catch(() => {});
    }
  }
}
const sweepUploads = () => Promise.all([sweepTmpParts(), sweepMergedFiles()]);
setInterval(sweepUploads, 6 * 3600 * 1000).unref();

await fsp.mkdir(OBJECTS, { recursive: true });
await fsp.mkdir(TMP, { recursive: true });
sweepUploads();
function onListenError(error) {
  console.error(`tree2 无法监听 ${cfg.host}:${cfg.port}（${error.code || error.message}）`);
  if (process.connected) {
    process.send({ type: 'listen-error', code: error.code }, () => process.disconnect());
  }
  process.exitCode = 1;
}
server.once('error', onListenError);
server.listen(cfg.port, cfg.host, () => {
  server.off('error', onListenError);
  // 计入目录配置齐了才起推送轮询；没配就是空转，不影响别的功能
  if (ingestPush.enabled()) ingestPush.start();
  const addr = `${cfg.host}:${server.address().port}`;
  console.log(`tree2 文件服务已启动  http://${addr}`);
  console.log(`  静态站  http://${addr}/tree2/index.html?api=http://${addr}`);
  console.log(`  存储    ${cfg.store}`);
  console.log(`  清单    ${cfg.data}`);
  console.log(`  鉴权    ${cfg.token ? '写操作需要 Bearer token' : '未设口令（仅建议本机使用）'}${cfg.privateRead ? '，读也要口令' : ''}`);
  console.log(`  CORS    ${cfg.allowOrigin.join(', ')}`);
  if (process.connected) {
    process.once('disconnect', () => server.close());
    process.send({ type: 'listening', port: server.address().port });
  }
});
