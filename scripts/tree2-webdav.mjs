/**
 * tree2 WebDAV 网关：把「哈希对象库 + 清单 JSON」实时翻译成中文名目录树。
 *
 * 存储层不变（仍是 objects/<sha前2>/<sha256>.<ext> + 年份清单 JSON），这里只做路径翻译：
 *   /webdav/                       → 分组列表（2027 / 2026 / exam-a …）
 *   /webdav/2027/                  → 该分组所有集合
 *   /webdav/2027/<集合>/            → 集合内目录与文件
 *   /webdav/2027/<集合>/<子目录>/…   → 递归
 *
 * 读：GET 文件 → 对象库流式返回（支持 Range）；PROPFIND → 目录与属性
 * 写：PUT 新文件 → 落对象库 + 写清单 + uplog（本地 pan-sync 会跟着取回）
 *     MKCOL 建目录 / DELETE 下架（移出清单，对象保留，与 console 下架同语义）
 *     MOVE 同集合内移动/改名
 *
 * 鉴权：Basic 密码填以下任一口令（也接受 Bearer）；用户名默认随意，
 *   可用 TREE2_ADMIN_USER / TREE2_WEBDAV_USER / TREE2_CUSTOMER_USER /
 *   TREE2_VISITOR_USER 按角色指定（配了就必须一致）：
 *   - token      主服务 TREE2_TOKEN（console/backend/bot 用的那个）
 *   - webbavToken WebDAV 专用口令（TREE2_WEBDAV_TOKEN），便于单独轮换
 */
import { createHash } from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Writable } from 'node:stream';
// 目录身份的唯一实现：主服务、WebDAV、离线重扫共用，避免各写一份后不一致
import { assignFolderIds } from './tree2-folders.mjs';
// uplog 契约的唯一实现：字段名与 type 取值都在那边，这里不手写事件对象
import { UPLOG_MAX, makeEvent } from './tree2-uplog.mjs';

const XML = 'application/xml; charset=utf-8';

/**
 * 软件副产物文件名（Office 锁文件、系统元数据、半截下载）。
 *
 * WPS/Office 打开文档会在同目录写 `~$文件名.docx`，WebDAV 客户端会把它当普通文件
 * 上传；macOS 会写 `._xxx`，Windows 资源管理器会写 `Thumbs.db`/`desktop.ini`。
 * 这些既不该进资料清单，也不该触发「新资料入库」推送。
 *
 * 与 tree2-ingest-push.mjs 的 TRANSIENT_FILE 保持同一套规则：
 * 推送层再挡一次，是为了不漏掉主服务的上传接口那条路径。
 */
const TRANSIENT_NAME = [
  /^~\$/,                    // Office/WPS 锁文件
  /^\.~lock\./,              // LibreOffice 锁文件
  /^\._/,                    // macOS 资源分支
  /^\.DS_Store$/i,           // macOS 目录元数据
  /^(?:Thumbs\.db|desktop\.ini)$/i, // Windows 目录元数据
  /\.(?:tmp|part|crdownload|download)$/i, // 浏览器/下载器半成品
];
const isTransientName = (name) => {
  const base = String(name || '').split('/').pop();
  return Boolean(base) && TRANSIENT_NAME.some((re) => re.test(base));
};

/** 丢弃写入内容用的接收器：临时文件也要把请求体读完，否则客户端会报连接错误。 */
const devNullSink = () => new Writable({ write(chunk, encoding, callback) { callback(); } });

/** 新建集合节点（与主服务 newBatch 同结构：名字推导 stage/type/date + 空目录树）。 */
function newBatch({ name, sectionOf, typeOf }) {
  return {
    name,
    section: sectionOf(name),
    type: typeOf(name),
    date: (/(\d{4}[.\-年]\d{1,2})/.exec(name) || [, ''])[1],
    files: 0, dirs: 0, bytes: 0, subj: [],
    tree: { n: name, t: 'd', folderId: randomUUID(), c: [] },
  };
}

export function createWebdavHandler({
  dataDir,        // 清单目录（.../public/tree2/data）
  objectsDir,     // 对象库（.../storage/tree2/objects）
  uplogFile,      // uplog.json
  writeLibrary,   // 可选：主服务的串行写队列。WebDAV 的清单读-改-写进同一把锁，
                  // 否则并发 PUT 会互相覆盖（实测两个并发 PUT 常常只剩一个条目）
  token,          // 主服务口令；空则不加鉴权（仅本机）
  webdavToken,    // WebDAV 专用口令（可与主口令并行有效）
  customerToken,  // 顾客口令：只能新建集合目录与上传，不能删改
  visitorToken,   // 访客口令：只读（列出 + 下载）
  adminUser,      // 可选：Basic 用户名需匹配（TREE2_ADMIN_USER，不配则用户名随意）
  webdavUser,     // 可选：同上（TREE2_WEBDAV_USER）
  customerUser,   // 可选：同上（TREE2_CUSTOMER_USER）
  visitorUser,    // 可选：同上（TREE2_VISITOR_USER）
  collectGarbage, // 可选：删除后回收无引用对象（由主服务注入，做全库引用检查）
  ingestPush,     // 可选：入库推送队列（主服务注入），WebDAV 上传后也要通知
  readCacheDir,   // 可选：WebDAV 读缓存目录。设了才启用「本地读缓存」（见下）
  readCacheBytes = 512 * 1024 * 1024, // 读缓存容量上限，默认 512MB；超出按 LRU 淘汰
  sectionOf = (name) => (/^[ABCDEFGHZ]/i.test(name) ? name.slice(0, 1).toUpperCase() : '省外'),
  typeOf = () => '考试',
  groupLabel = (y) => String(y),
  log = () => {},
}) {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const safeGroup = (y) => {
    // 兼容历史数据里的「2027届」写法：老客户端的书签可能还带后缀，
    // 但 href 是 /webdav/2027/。有客户端（RaiDrive 实测）按 displayname 拼子路径，
    // 这里把「届」当别名一并剥掉，老路径仍可访问。
    // 分组 id 现在也放宽为安全短 id（允许任意字符串），与站点保持一致。
    const s = String(y || '').trim().replace(/届$/, '');
    if (!/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,31}$/u.test(s)) throw Object.assign(new Error('分组 id 不合法'), { status: 400 });
    return s;
  };
  const badSeg = (s) => !s || s === '.' || s === '..' || /[\\/\x00-\x1f]/.test(s);

  /** 收集节点自身的 key 及其子树里的所有文件 key（删除前调用）。 */
  function collectKeys(node, out) {
    if (!node) return out;
    if (node.t === 'f') {
      if (node.k) out.add(node.k);
      return out;
    }
    for (const c of node.c || []) collectKeys(c, out);
    return out;
  }

  const manifestFile = (group) => path.join(dataDir, `${group}.json`);

  async function loadManifest(group) {
    const raw = await fsp.readFile(manifestFile(group), 'utf8').catch(() => null);
    if (!raw) throw Object.assign(new Error('该分组的清单还没生成'), { status: 404 });
    return JSON.parse(raw);
  }

  async function saveManifest(group, m) {
    const countFiles = (n) => (n.c || []).reduce((x, c) => x + (c.t === 'd' ? countFiles(c) : 1), 0);
    const countDirs = (n) => (n.c || []).reduce((x, c) => x + (c.t === 'd' ? countDirs(c) + 1 : 0), 0);
    const sumBytes = (n) => (n.c || []).reduce((x, c) => x + (c.t === 'd' ? sumBytes(c) : c.s || 0), 0);
    // 写盘前补齐所有目录的 folderId：推送、口令、稳定分享链接都靠它定位目录。
    // 用共享的 assignFolderIds（主服务/离线重扫同一份实现），不要在这里另写一份。
    assignFolderIds(m);
    for (const b of m.items || []) {
      b.files = countFiles(b.tree);
      b.dirs = countDirs(b.tree);
      b.bytes = sumBytes(b.tree);
    }
    m.totals = m.totals || {};
    m.totals.files = (m.items || []).reduce((n, b) => n + b.files, 0);
    m.totals.bytes = (m.items || []).reduce((n, b) => n + b.bytes, 0);
    m.totals.uniqueFiles = null;
    const tmp = `${manifestFile(group)}.${process.pid}.dav.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(m, null, 2));
    await fsp.rename(tmp, manifestFile(group));
  }

  // 契约在 tree2-uplog.mjs（makeEvent），这里只负责把这批事件写进同一个 JSON。
  async function appendUplog(type, collection, fields) {
    try {
      let entry;
      try {
        entry = makeEvent(type, collection, fields);
      } catch (error) {
        log(`[webdav] uplog 事件不合法：${error.message}`);
        return;
      }
      let list = [];
      try {
        list = JSON.parse(await fsp.readFile(uplogFile, 'utf8'));
        if (!Array.isArray(list)) list = [];
      } catch { /* 首条 */ }
      list.push(entry);
      if (list.length > UPLOG_MAX) list = list.slice(-UPLOG_MAX);
      const tmp = `${uplogFile}.${process.pid}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify(list, null, 1));
      await fsp.rename(tmp, uplogFile);
    } catch { /* 事件日志失败不影响主流程 */ }
  }

  async function listGroups() {
    const files = await fsp.readdir(dataDir).catch(() => []);
    return files.filter((f) => f.endsWith('.json') && f !== 'collections.json').map((f) => f.replace(/\.json$/, '')).sort().reverse();
  }

  async function resolve(segs) {
    if (!segs.length) return { kind: 'root' };
    const group = safeGroup(segs[0]);
    if (segs.length === 1) return { kind: 'group', group };
    const m = await loadManifest(group);
    const item = (m.items || []).find((b) => b.name === segs[1]);
    if (!item) return { kind: 'missing', group };
    let node = item.tree;
    for (const s of segs.slice(2)) {
      if (!node || node.t !== 'd') return { kind: 'missing', group };
      node = (node.c || []).find((c) => c.n === s);
      if (!node) return { kind: 'missing', group };
    }
    return { kind: node.t === 'f' ? 'file' : 'dir', group, item, node };
  }

  const keyPath = (key) => path.join(objectsDir, ...String(key).split('/'));

  const same = (a, b) => {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
  };

  // 三级账号：
  //   admin    主口令 / WebDAV 专用口令 —— 读写全部
  //   customer 只能新建集合目录与上传文件，不能删除、移动、改名
  //   visitor  只读：列出与下载
  // 主口令与 WebDAV 专用口令并行有效，console/backend/bot 继续用主口令。
  const adminTokens = [token, webdavToken].filter((value) => typeof value === 'string' && value.length > 0);
  const customerTokens = [customerToken].filter((value) => typeof value === 'string' && value.length > 0);
  const visitorTokens = [visitorToken].filter((value) => typeof value === 'string' && value.length > 0);
  const anyCredential = adminTokens.length + customerTokens.length + visitorTokens.length > 0;

  function matchAny(list, value) {
    return list.some((expected) => same(value, expected));
  }

  /**
   * 一个口令都没配时的行为。
   *
   * ⚠️ 这曾经是个**危险的默认值**：以前直接 `return 'admin'`（全放开），
   * 理由是「仅本机开发用」。但 2026-12-09 站主要求 WebDAV 只留只读账号后，
   * 生产环境的 admin/customer 口令被清空——只剩 visitor 时没问题，
   * 可**万一 visitor 口令也被清空/打错**，整个 WebDAV 会静默变成读写全开，
   * 也就是「本想关权限，结果开了权限」。
   *
   * 所以改成：未配口令时默认**当成只读访客**（fail-closed），
   * 真要全放开必须显式设 TREE2_WEBDAV_OPEN=1（只应在本地开发用）。
   */
  const OPEN_WHEN_NO_CREDENTIAL = /^(1|true|yes)$/i.test(String(process.env.TREE2_WEBDAV_OPEN || ''));
  if (!anyCredential) {
    console.warn(OPEN_WHEN_NO_CREDENTIAL
      ? '[webdav] ⚠️ 未配置任何口令且 TREE2_WEBDAV_OPEN=1：读写全开（仅限开发环境！）'
      : '[webdav] 未配置任何口令：按只读访客处理（fail-closed）。要全开放请显式设 TREE2_WEBDAV_OPEN=1');
  }

  /** 解析请求身份：'admin' | 'customer' | 'visitor' | null */
  function identify(req) {
    // 未配口令：默认降级为只读访客，而不是放开成 admin（见上面注释）
    if (!anyCredential) return OPEN_WHEN_NO_CREDENTIAL ? 'admin' : 'visitor';
    const h = req.headers.authorization || '';
    let secret = '';
    let user = '';
    let viaBasic = false;
    if (h.startsWith('Bearer ')) secret = h.slice(7);
    else if (h.startsWith('Basic ')) {
      try {
        const [u, pass] = Buffer.from(h.slice(6), 'base64').toString('utf8').split(':');
        if (!u) return null; // Windows 要求用户名非空
        user = u;
        secret = pass || '';
        viaBasic = true;
      } catch { return null; }
    }
    if (!secret) return null;
    // 口令决定角色。Basic 的用户名可选配（TREE2_*_USER）：配了就要求一致，
    // 没配则用户名随意（部分客户端只认固定用户）；Bearer 不带用户名，不受影响。
    const userOk = (want) => !want || !viaBasic || same(user, want);
    if (matchAny(adminTokens, secret) && userOk(adminUser)) return 'admin';
    if (matchAny(customerTokens, secret) && userOk(customerUser)) return 'customer';
    if (matchAny(visitorTokens, secret) && userOk(visitorUser)) return 'visitor';
    return null;
  }

  const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'PROPFIND', 'PROPPATCH', 'LOCK', 'UNLOCK']);

  // 入库推送去重：同一「集合/路径 + 存储键」在该窗口内只推一次。
  // Windows 复制文件会写临时名再改名、失败还会重试，同一文件常 PUT 多次。
  const PUSH_DEDUPE_MS = 10 * 60 * 1000;
  const recentPushes = new Map();

  /**
   * 这个角色能否用这个方法操作该路径。
   * segs 是 /webdav/ 之后的路径段（如 ['2027', '集合', '子目录', 'a.pdf']）。
   * customer 额外限制：不能新建集合（MKCOL 至少要到第 3 段，即集合内的目录）。
   */
  function allows(role, method, segs = []) {
    if (role === 'admin') return true;
    if (role === 'visitor') return READ_METHODS.has(method);
    if (role === 'customer') {
      if (READ_METHODS.has(method)) return true;
      if (method === 'MKCOL') return segs.length >= 3; // 集合内建目录；新建集合需管理员
      if (method === 'PUT') return segs.length >= 3;   // 文件必须落在集合内
      return false;
    }
    return false;
  }

  const ISO = (d) => new Date(d || Date.now()).toISOString();

  /**
   * 按扩展名给 Content-Type。
   *
   * 以前 PROPFIND 和 GET 一律回 application/octet-stream，Windows 资源管理器
   * 双击时拿不到真实类型，会按「未知二进制」交给系统默认程序——本机装了
   * 某类文件关联后（尤其 .pdf / .docx），常表现为相关软件打开即崩或直接报错。
   * 这里给常见文档类型正确的 MIME，其余仍退回 octet-stream（触发下载而非误开）。
   */
  const MIME_BY_EXT = {
    pdf: 'application/pdf',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt: 'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    txt: 'text/plain; charset=utf-8',
    md: 'text/markdown; charset=utf-8',
    csv: 'text/csv; charset=utf-8',
    json: 'application/json',
    zip: 'application/zip',
    rar: 'application/vnd.rar',
    '7z': 'application/x-7z-compressed',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    mp3: 'audio/mpeg',
    m4a: 'audio/mp4',
    wav: 'audio/wav',
    flac: 'audio/flac',
    mp4: 'video/mp4',
  };
  const contentTypeOf = (name) => {
    const ext = String(name || '').split('.').pop().toLowerCase();
    return MIME_BY_EXT[ext] || 'application/octet-stream';
  };

  function propEntry({ href, isDir, size, mtime, displayName }) {
    return `<D:response><D:href>${esc(href)}</D:href><D:propstat><D:prop>` +
      `<D:displayname>${esc(displayName)}</D:displayname>` +
      (isDir
        ? '<D:resourcetype><D:collection/></D:resourcetype><D:getcontentlength>0</D:getcontentlength>'
        : `<D:resourcetype/><D:getcontentlength>${size || 0}</D:getcontentlength><D:getcontenttype>${contentTypeOf(displayName)}</D:getcontenttype>`) +
      `<D:getlastmodified>${ISO(mtime)}</D:getlastmodified>` +
      `<D:creationdate>${ISO(mtime)}</D:creationdate>` +
      '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>';
  }

  async function handlePropfind(req, res, segs) {
    const target = await resolve(segs);
    if (target.kind === 'missing') { res.writeHead(404); return res.end(); }
    const depth = String(req.headers.depth || '1');
    const items = [];
    const pushNode = (href, name, node) => {
      if (node?.t === 'f') items.push(propEntry({ href, isDir: false, size: node.s, mtime: node.w, displayName: name }));
      else items.push(propEntry({ href: href.endsWith('/') ? href : `${href}/`, isDir: true, mtime: Date.now(), displayName: name }));
    };

    if (target.kind === 'root') {
      pushNode('/webdav', '资料库', { t: 'd' });
      if (depth !== '0') for (const y of await listGroups()) pushNode(`/webdav/${y}`, groupLabel(y), { t: 'd' });
    } else if (target.kind === 'group') {
      const m = await loadManifest(target.group);
      // 用「请求里的原始路径段」拼自身 href：分组可能以 2027 或 2027届 两种写法访问，
      // 若固定回 /webdav/2027，客户端发现自己的 href 与请求路径不一致，
      // 会把这行「自己」当成一个子目录显示出来（RaiDrive 实测）。
      const selfHref = segs.length ? `/webdav/${segs.map(encodeURIComponent).join('/')}` : `/webdav/${target.group}`;
      pushNode(selfHref, groupLabel(target.group), { t: 'd' });
      if (depth !== '0') for (const b of m.items || []) pushNode(`${selfHref}/${encodeURIComponent(b.name)}`, b.name, b.tree);
    } else {
      const { node } = target;
      const selfHref = `/webdav/${segs.map(encodeURIComponent).join('/')}`;
      pushNode(selfHref, node.n, node);
      if (depth !== '0' && node.t === 'd') {
        for (const c of node.c || []) pushNode(`${selfHref}/${encodeURIComponent(c.n)}`, c.n, c);
      }
    }

    const body = `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${items.join('')}</D:multistatus>`;
    res.writeHead(207, { 'Content-Type': XML, 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  }

  /**
   * WebDAV 读缓存：按内容键把文件在服务端本地留一份。
   *
   * 为什么需要：RaiDrive 这类客户端（Dokan 虚拟盘）打开 PDF 时不做整文件落地，
   * WPS 会按 PDF 规范反复跳到文件末尾读 xref 等结构。这些随机 Range 请求每次都
   * 到对象库重新 stat + 开流，40MB 的文件在客户端侧实测要 30 秒以上，WPS 的缓冲
   * 被击穿后就崩。把文件在服务端本地留一份，随机读变成普通本地读，问题消失。
   *
   * 实现要点：
   * - 用内容键（sha256 路径）做文件名，内容寻址，天然不会读到旧内容；
   * - 写入走「临时文件 + rename」，并发请求不会读到写了一半的文件；
   * - 按容量上限做 LRU 淘汰（记录 atime，淘汰最久未用的），避免撑爆磁盘；
   * - 关闭缓存（不传 readCacheDir）时行为与以前完全一致。
   */
  const cacheRoot = readCacheDir ? path.resolve(readCacheDir) : null;
  const cacheKeyOf = (key) => path.join(cacheRoot, key.replace(/\//g, '__'));
  const cacheInFlight = new Map(); // 同一个键的并发填充共用一次落盘
  let cacheBytes = 0;

  /** 统计缓存当前占用（启动时算一次，之后增量维护）。 */
  async function cacheScan() {
    if (!cacheRoot) return;
    let total = 0;
    for (const entry of await fsp.readdir(cacheRoot, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isFile() || entry.name.endsWith('.tmp')) continue;
      const st = await fsp.stat(path.join(cacheRoot, entry.name)).catch(() => null);
      if (st) total += st.size;
    }
    cacheBytes = total;
  }

  /** LRU 淘汰：按访问时间最旧的先删，直到降到上限以下。 */
  async function cacheEvict() {
    if (!cacheRoot || cacheBytes <= readCacheBytes) return;
    const entries = [];
    for (const entry of await fsp.readdir(cacheRoot, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isFile() || entry.name.endsWith('.tmp')) continue;
      const full = path.join(cacheRoot, entry.name);
      const st = await fsp.stat(full).catch(() => null);
      if (st) entries.push({ full, size: st.size, at: st.atimeMs || st.mtimeMs });
    }
    entries.sort((a, b) => a.at - b.at);
    for (const e of entries) {
      if (cacheBytes <= readCacheBytes) break;
      // 留 10% 余量，避免每来一个文件就淘汰一次
      if (cacheBytes <= readCacheBytes * 0.9) break;
      await fsp.unlink(e.full).catch(() => {});
      cacheBytes -= e.size;
    }
  }

  /**
   * 返回一个可读的本地路径：命中缓存直接用，未命中先从对象库复制一份。
   * 缓存不可用时退回原对象路径（行为等同没开缓存）。
   */
  async function cachePathFor(key, sourceFile) {
    if (!cacheRoot) return sourceFile;
    const dest = cacheKeyOf(key);
    const hit = await fsp.stat(dest).catch(() => null);
    if (hit && hit.isFile()) {
      // 刷新 atime 供 LRU 排序；不 await 失败也无所谓
      const now = new Date();
      fsp.utimes(dest, now, now).catch(() => {});
      return dest;
    }
    const pending = cacheInFlight.get(key);
    if (pending) return pending;
    const task = (async () => {
      try {
        await fsp.mkdir(cacheRoot, { recursive: true });
        // 临时文件带随机后缀：两个客户端同时要同一个文件时不会互相踩
        const tmp = `${dest}.${randomUUID()}.tmp`;
        await pipeline(createReadStream(sourceFile), createWriteStream(tmp));
        await fsp.rename(tmp, dest);
        const st = await fsp.stat(dest);
        cacheBytes += st.size;
        // 超上限就淘汰，放到后台做，别拖慢这次请求
        cacheEvict().catch((e) => log(`[webdav] 读缓存淘汰失败：${e.message}`));
        return dest;
      } catch (e) {
        // 缓存失败不能影响读：清掉半成品，回退到对象库
        log(`[webdav] 读缓存写入失败 ${key}：${e.message}`);
        return sourceFile;
      } finally {
        cacheInFlight.delete(key);
      }
    })();
    cacheInFlight.set(key, task);
    return task;
  }

  if (cacheRoot) cacheScan().catch((e) => log(`[webdav] 读缓存初始化失败：${e.message}`));

  async function handleGet(req, res, target) {
    const node = target.node;
    if (!node.k) { res.writeHead(404); return res.end('这个条目没有对应的文件内容'); }
    const sourceFile = keyPath(node.k);
    const sourceStat = await fsp.stat(sourceFile).catch(() => null);
    if (!sourceStat) { res.writeHead(404); return res.end('对象已不在库里'); }
    // 走读缓存：第一次请求把整份文件落到本地，之后的 Range（PDF 的随机读）全走本地盘。
    const file = await cachePathFor(node.k, sourceFile);
    const st = await fsp.stat(file).catch(() => sourceStat);
    // 用清单里的真实文件名判类型：对象库 key 只保留扩展名，两者一致，
    // 但 node.n 还带中文名，便于排查日志。
    const name = String(node.n || node.k || '');
    const base = {
      // 之前固定 octet-stream，双击时系统按未知二进制挑程序，关联软件常直接崩。
      'Content-Type': contentTypeOf(name),
      'Accept-Ranges': 'bytes',
      'Last-Modified': new Date(node.w || st.mtime).toUTCString(),
      ETag: `"${node.h || st.size}"`,
    };
    // HEAD 只回头：以前 HEAD 也走完整 pipe，客户端算完大小还要白读一遍整个文件，
    // 大文件尤其拖垮资源管理器（它会先 HEAD 再 GET）。
    if (req.method === 'HEAD') {
      res.writeHead(200, { ...base, 'Content-Length': st.size });
      return res.end();
    }
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (m) {
        let start = m[1] ? Number(m[1]) : 0;
        let end = m[2] ? Number(m[2]) : st.size - 1;
        // 后缀式（bytes=-500）表示「最后 500 字节」，以前被当成 0-500 处理
        if (!m[1] && m[2]) {
          const want = Number(m[2]);
          start = Math.max(0, st.size - want);
          end = st.size - 1;
        }
        if (start > end || start >= st.size) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
        end = Math.min(end, st.size - 1);
        res.writeHead(206, { ...base, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
        return createReadStream(file, { start, end }).pipe(res);
      }
      // 多段 Range（bytes=0-1,3-4）以前解析失败后回落成 200 全量下发，
      // 客户端按多段解析却收到整份文件，容易把播放器/预览器搞崩。
      // 这里按 RFC 9110 允许「忽略 Range、直接回 200 全量」，但下面这个分支
      // 只在确实解析不出单段时走到，且保持 Content-Type 正确。
    }
    res.writeHead(200, { ...base, 'Content-Length': st.size });
    createReadStream(file).pipe(res);
  }

  // 清单写操作（PUT/MKCOL/DELETE/MOVE）进主服务的串行写队列；未注入时就地执行（仅本机开发）
  const inQueue = (fn) => (writeLibrary ? writeLibrary(fn) : fn());

  async function handlePut(req, res, segs, role) {
    if (segs.length < 3) { res.writeHead(409); return res.end('必须写到集合目录里'); }
    const group = safeGroup(segs[0]);
    const fileName = segs[segs.length - 1];
    if (badSeg(fileName)) { res.writeHead(400); return res.end('文件名不合法'); }

    // Office/WPS 打开文档会在同目录生成锁文件（~$xxx.docx），系统元数据（._xxx、
    // Thumbs.db）同理。它们是软件副产物，不该出现在资料清单里，也不该推送。
    // 这里直接收下但**不写清单**：客户端拿到 201 保持行为正常，资料库保持干净。
    // （历史遗留的这类条目在 2026-12-02 一次性清理过，见 HANDOFF。）
    if (isTransientName(fileName)) {
      await pipeline(req, devNullSink()).catch(() => {});
      res.writeHead(201, { 'Content-Length': '0' });
      return res.end();
    }

    // 请求体先流式落盘（不在内存里攒整份文件），边写边算 sha256。
    const tmp = path.join(objectsDir, '..', `.dav-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}.tmp`);
    const hash = createHash('sha256');
    let size = 0;
    try {
      await pipeline(req, async function* (source) {
        for await (const chunk of source) { hash.update(chunk); size += chunk.length; yield chunk; }
      }, createWriteStream(tmp));
    } catch (error) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      log(`[webdav] PUT 接收失败 ${segs.join('/')}: ${error.message}`);
      res.writeHead(500); return res.end('接收失败');
    }
    const sha256 = hash.digest('hex');
    const ext = (/\.[a-z0-9]{1,8}$/i.exec(fileName) || [''])[0].toLowerCase();
    const key = `${sha256.slice(0, 2)}/${sha256}${ext}`;
    const dst = keyPath(key);
    await fsp.mkdir(path.dirname(dst), { recursive: true });

    // 清单的读-改-写与对象落盘放进主服务的串行写队列：
    // 并发 PUT 互不覆盖，也不再和主服务的上传/整理互相踩清单。
    // 任何一步失败都清掉临时文件：既不留孤儿对象，也不会留下缺对象的清单条目。
    let existing;
    let reusedObject = false;
    try {
      await inQueue(() => commitPut());
    } catch (error) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      if (error && error.status) { res.writeHead(error.status); return res.end(error.message || ''); }
      throw error;
    }
    log(`[webdav] PUT ${segs.join('/')} (${size} B) → ${key}${reusedObject ? '（复用已有对象）' : ''}`);
    res.writeHead(existing ? 204 : 201);
    res.end();

    async function commitPut() {
      const m = await loadManifest(group);
      const item = (m.items || []).find((b) => b.name === segs[1]);
      if (!item) throw Object.assign(new Error('集合不存在（先建集合再上传）'), { status: 409 });
      let node = item.tree;
      for (const s of segs.slice(2, -1)) {
        let next = (node.c || []).find((c) => c.t === 'd' && c.n === s);
        if (!next) { next = { n: s, t: 'd', c: [] }; (node.c = node.c || []).push(next); }
        node = next;
      }
      existing = (node.c || []).find((c) => c.n === fileName && c.t === 'f');
      // 顾客账号只能新建文件，或给自己刚传的 0 字节占位补真实内容；
      // 覆盖别人的既有文件属于越权。
      if (role === 'customer' && existing && existing.s > 0) {
        throw Object.assign(new Error('顾客账号不能覆盖已有文件，请换一个文件名或找管理员'), { status: 403 });
      }
      const today = new Date().toISOString().slice(0, 10);
      if (existing) {
        Object.assign(existing, { s: size, h: sha256, k: key, e: ext, w: existing.w || today });
      } else {
        (node.c = node.c || []).push({ n: fileName, t: 'f', s: size, h: sha256, k: key, e: ext, w: today });
      }
      await saveManifest(group, m);
      const existedObject = await fsp.stat(dst).catch(() => null);
      reusedObject = Boolean(existedObject);
      // 同哈希对象已存在 → 丢弃临时文件复用（不重复占空间）
      await fsp.rename(tmp, dst).catch(async () => { await fsp.rm(tmp, { force: true }).catch(() => {}); });
      // Windows 资源管理器上传会先 PUT 一个 0 字节占位、再 PUT 真实内容。
      // 空文件既不该推送，也不能占用去重窗口——否则紧随其后的真实内容会被
      // 误判成「重复 PUT」而永远不通知群里。
      const emptyUpload = size === 0;
      const pushSignature = `${item.name}/${segs.slice(1).join('/')}|${key}`;
      const now = Date.now();
      const duplicate = !emptyUpload && now - (recentPushes.get(pushSignature) || 0) <= PUSH_DEDUPE_MS;
      if (!emptyUpload && !duplicate) recentPushes.set(pushSignature, now);
      if (!emptyUpload && !duplicate) {
        await appendUplog('upload', group, { key, name: fileName, folder: segs.slice(1, -1).join('/'), sha256 });
      }
      // 入库推送：和主服务的上传接口一样，WebDAV 写入也要排队一条事件。
      if (ingestPush && !emptyUpload && !duplicate) {
        // 只保留最近的一段，避免长期运行内存增长
        if (recentPushes.size > 500) {
          for (const [signature, at] of recentPushes) if (now - at > PUSH_DEDUPE_MS) recentPushes.delete(signature);
        }
        await ingestPush.enqueue({
          group,
          batchId: item.tree.folderId,
          item: item.name,
          name: fileName,
          // 按实际身份标记来源：以前写死 'admin'，导致顾客/访客上传也显示「管理员上传」。
          // enqueue 内部会把 'admin' 映射成 staff、其余映射成 guest。
          origin: role,
          key,
          folder: segs.slice(1, -1),
        }).catch((error) => log(`[webdav] 入库推送排队失败：${error.message}`));
      }
    }
  }

  async function handleMkcol(req, res, segs) {
    if (segs.length < 2) { res.writeHead(405); return res.end('不能在分组下直接建目录'); }
    const group = safeGroup(segs[0]);
    const m = await loadManifest(group);
    // /webdav/<分组>/<集合> 即新建集合（与 Console「新建集合」同语义）
    if (segs.length === 2) {
      const name = segs[1];
      if (badSeg(name)) { res.writeHead(400); return res.end('集合名不合法'); }
      if ((m.items || []).some((b) => b.name === name)) { res.writeHead(405); return res.end('同名集合已存在'); }
      m.items = [...(m.items || []), newBatch({ name, sectionOf, typeOf })];
      m.items.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true }));
      await saveManifest(group, m);
      await appendUplog('item', group, { name });
      log(`[webdav] MKCOL 集合 ${segs.join('/')}`);
      res.writeHead(201);
      return res.end();
    }
    const item = (m.items || []).find((b) => b.name === segs[1]);
    if (!item) { res.writeHead(409); return res.end('集合不存在'); }
    let node = item.tree;
    for (const s of segs.slice(2, -1)) {
      const next = (node.c || []).find((c) => c.t === 'd' && c.n === s);
      if (!next) { res.writeHead(409); return res.end('上级目录不存在'); }
      node = next;
    }
    const name = segs[segs.length - 1];
    if ((node.c || []).some((c) => c.n === name)) { res.writeHead(405); return res.end('同名条目已存在'); }
    (node.c = node.c || []).push({ n: name, t: 'd', c: [] });
    await saveManifest(group, m);
    await appendUplog('page', group, { path: segs.slice(1, -1).join('/'), name });
    log(`[webdav] MKCOL ${segs.join('/')}`);
    res.writeHead(201);
    res.end();
  }

  async function handleDelete(req, res, segs) {
    if (segs.length < 2) { res.writeHead(403); return res.end('不能删除分组'); }
    const group = safeGroup(segs[0]);
    const m = await loadManifest(group);
    const item = (m.items || []).find((b) => b.name === segs[1]);
    if (!item) { res.writeHead(404); return res.end(); }
    // 直接删集合目录（资源管理器里删除集合文件夹）
    if (segs.length === 2) {
      const candidates = new Set();
      collectKeys(item.tree, candidates);
      m.items = (m.items || []).filter((b) => b !== item);
      await saveManifest(group, m);
      await appendUplog('item-remove', group, { kind: 'item', path: segs.join('/'), name: item.name });
      const deleted = await recycle(candidates, item.name);
      log(`[webdav] DELETE 集合 ${segs.join('/')}${deleted.length ? `（回收 ${deleted.length} 个对象）` : ''}`);
      res.writeHead(204);
      return res.end();
    }
    let parent = item.tree;
    for (const s of segs.slice(2, -1)) {
      parent = (parent.c || []).find((c) => c.t === 'd' && c.n === s);
      if (!parent) { res.writeHead(404); return res.end(); }
    }
    const name = segs[segs.length - 1];
    const idx = (parent.c || []).findIndex((c) => c.n === name);
    if (idx < 0) { res.writeHead(404); return res.end(); }
    // 摘除前记下 key：清单落盘后才能判断这个对象是否还被别处引用
    const candidates = new Set();
    // 删的是文件还是子目录，按节点类型判（segs 是 [资料库, 条目, …目录, 名字]，
    // 用段数猜会差一层——条目下的直接子项段数是 3，既不是 2 也不是 4）
    const removedNode = parent.c[idx];
    collectKeys(removedNode, candidates);
    parent.c.splice(idx, 1);
    await saveManifest(group, m);
    await appendUplog(removedNode.t === 'f' ? 'file-remove' : 'dir-remove', group, { path: segs.join('/'), name });
    // 无引用则回收对象本体（与 console 删除同语义）
    const deleted = await recycle(candidates, name);
    log(`[webdav] DELETE ${segs.join('/')}${deleted.length ? `（回收 ${deleted.length} 个对象）` : ''}`);
    res.writeHead(204);
    res.end();
  }

  /** 删除后回收无引用对象；未注入 collectGarbage 时只记日志。 */
  async function recycle(candidates, name) {
    if (!collectGarbage) {
      log('[webdav] 未注入 collectGarbage，跳过对象回收');
      return [];
    }
    if (!candidates.size) {
      log(`[webdav] 删除条目无 key（${name}），无需回收`);
      return [];
    }
    try {
      return await collectGarbage(candidates);
    } catch (e) {
      log(`[webdav] GC 失败：${e.message}`);
      return [];
    }
  }

  async function handleMove(req, res, segs) {
    const dest = String(req.headers.destination || '');
    if (!dest) { res.writeHead(400); return res.end('缺少 Destination 头'); }
    let destPath = '';
    try {
      destPath = decodeURIComponent(new URL(dest, 'http://x').pathname);
    } catch { res.writeHead(400); return res.end('Destination 不合法'); }
    const prefix = '/webdav/';
    if (!destPath.startsWith(prefix)) { res.writeHead(400); return res.end('只能移到 /webdav/ 下'); }
    const toSegs = destPath.slice(prefix.length).split('/').filter(Boolean);
    const group = safeGroup(segs[0]);
    if (toSegs.length && safeGroup(toSegs[0]) !== group) { res.writeHead(409); return res.end('暂不支持跨分组移动'); }
    const m = await loadManifest(group);

    // 集合级 MOVE：/webdav/<分组>/<集合> → /webdav/<分组>/<新名> 即重命名整个集合
    if (segs.length === 2) {
      const item = (m.items || []).find((b) => b.name === segs[1]);
      if (!item) { res.writeHead(404); return res.end('集合不存在'); }
      if (toSegs.length !== 2) { res.writeHead(409); return res.end('集合只能在本分组内改名'); }
      const newName = toSegs[1];
      if (badSeg(newName)) { res.writeHead(400); return res.end('集合名不合法'); }
      if ((m.items || []).some((b) => b.name === newName && b !== item)) { res.writeHead(405); return res.end('已有同名集合'); }
      const oldName = item.name;
      item.name = newName;
      if (item.tree && item.tree.n === oldName) item.tree.n = newName;
      // 阶段/类型/日期都由名字推导，改名后必须重算，否则站点按 stage 分组会挂在旧阶段下
      item.section = sectionOf(newName);
      item.type = typeOf(newName);
      item.date = (/(\d{4}[.\-年]\d{1,2})/.exec(newName) || [, ''])[1];
      await saveManifest(group, m);
      await appendUplog('item-move', group, { kind: 'item', path: oldName, name: '', newName });
      log(`[webdav] MOVE 集合 ${oldName} → ${newName}`);
      res.writeHead(201);
      return res.end();
    }

    if (toSegs.length < 3) { res.writeHead(409); return res.end('目标必须在集合内'); }
    const locate = (s) => {
      const b = (m.items || []).find((x) => x.name === s[1]);
      if (!b) return null;
      let parent = b.tree;
      for (const seg of s.slice(2, -1)) {
        parent = (parent.c || []).find((c) => c.t === 'd' && c.n === seg);
        if (!parent) return null;
      }
      const name = s[s.length - 1];
      const idx = (parent.c || []).findIndex((c) => c.n === name);
      if (idx < 0) return null;
      return { parent, idx, node: parent.c[idx] };
    };
    const src = locate(segs);
    if (!src) { res.writeHead(404); return res.end('源条目不存在'); }
    // 文件夹不能移进自己或自己的子目录：先摘除再挂回，挂回的部分不在树里，目录会凭空消失
    if (src.node.t === 'd' && toSegs.length >= segs.length && toSegs.slice(0, segs.length).every((seg, i) => seg === segs[i])) {
      res.writeHead(409); return res.end('文件夹不能移入自身或其子目录');
    }
    const dstBatch = (m.items || []).find((x) => x.name === toSegs[1]);
    if (!dstBatch) { res.writeHead(409); return res.end('目标集合不存在'); }
    let dstParent = dstBatch.tree;
    for (const seg of toSegs.slice(2, -1)) {
      dstParent = (dstParent.c || []).find((c) => c.t === 'd' && c.n === seg);
      if (!dstParent) { res.writeHead(409); return res.end('目标目录不存在'); }
    }
    const newName = toSegs[toSegs.length - 1];
    if ((dstParent.c || []).some((c) => c.n === newName)) { res.writeHead(405); return res.end('目标已存在同名条目'); }

    src.parent.c.splice(src.idx, 1);
    src.node.n = newName;
    (dstParent.c = dstParent.c || []).push(src.node);
    await saveManifest(group, m);
    await appendUplog(src.node.t === 'f' ? 'file-move' : 'dir-move', group, {
      source: segs.join('/'), destination: toSegs.join('/'), kind: src.node.t === 'f' ? 'file' : 'dir',
    });
    log(`[webdav] MOVE ${segs.join('/')} → ${toSegs.join('/')}`);
    res.writeHead(201);
    res.end();
  }

  return async function webdavHandler(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const segs = url.pathname.slice('/webdav'.length).split('/').filter(Boolean).map((s) => {
      try { return decodeURIComponent(s); } catch { return s; }
    });
    // OPTIONS 必须在鉴权之前：Windows「添加网络位置」向导和 macOS Finder 靠匿名 OPTIONS
    // 探测服务器能力，收到 401 会直接判定「文件夹无效」并不再尝试。
    if (req.method === 'OPTIONS') {
      res.writeHead(200, {
        DAV: '1,2',
        'MS-Author-Via': 'DAV',
        'MS-Author-Via-Lock': 'DAV',
        Allow: 'OPTIONS,GET,HEAD,PUT,DELETE,MKCOL,MOVE,PROPFIND,PROPPATCH,LOCK,UNLOCK',
        'Content-Length': '0',
      });
      return res.end();
    }
    const role = identify(req);
    if (!role) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="tree2"' });
      return res.end('需要口令：用户名任意，密码填管理员 / 顾客 / 访客口令之一');
    }
    const method = req.method || 'GET';
    if (!allows(role, method, segs)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end(
        role === 'visitor' ? '访客账号只读，不能修改资料库' : '顾客账号只能新建目录与上传文件，不能删除或移动',
      );
    }
    try {
      if (segs.some(badSeg)) { res.writeHead(400); return res.end('路径不合法'); }
      if (req.method === 'PROPFIND') return await handlePropfind(req, res, segs);
      if (req.method === 'GET' || req.method === 'HEAD') {
        const target = await resolve(segs);
        if (target.kind !== 'file') { res.writeHead(405); return res.end('目录不能直接 GET，用 PROPFIND'); }
        return await handleGet(req, res, target);
      }
      if (req.method === 'PUT') return await handlePut(req, res, segs, role);
      if (req.method === 'MKCOL') return await inQueue(() => handleMkcol(req, res, segs));
      if (req.method === 'DELETE') return await inQueue(() => handleDelete(req, res, segs));
      if (req.method === 'MOVE') return await inQueue(() => handleMove(req, res, segs));
      // Windows 资源管理器写入前会尝试 LOCK：给一个「假锁」（不真正互斥，
      // 但返回合法 token），否则它会降级成只读挂载或直接放弃。
      if (req.method === 'LOCK') {
        const token = `opaquelocktoken:${randomUUID()}`;
        const body = `<?xml version="1.0" encoding="utf-8"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock>` +
          `<D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope>` +
          `<D:depth>infinity</D:depth><D:timeout>Second-3600</D:timeout>` +
          `<D:locktoken><D:href>${token}</D:href></D:locktoken></D:activelock></D:lockdiscovery></D:prop>`;
        res.writeHead(200, { 'Content-Type': XML, 'Lock-Token': `<${token}>`, 'Content-Length': Buffer.byteLength(body) });
        return res.end(body);
      }
      if (req.method === 'UNLOCK') { res.writeHead(204); return res.end(); }
      if (req.method === 'PROPPATCH') {
        // 只回成功，不真正存自定义属性（资源管理器设「标记/标签」时会发）
        const body = `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response>` +
          `<D:href>${esc(url.pathname)}</D:href><D:propstat><D:prop/><D:status>HTTP/1.1 200 OK</D:status></D:propstat>` +
          '</D:response></D:multistatus>';
        res.writeHead(207, { 'Content-Type': XML, 'Content-Length': Buffer.byteLength(body) });
        return res.end(body);
      }
      res.writeHead(405, { Allow: 'OPTIONS,GET,HEAD,PUT,DELETE,MKCOL,MOVE,PROPFIND,PROPPATCH,LOCK,UNLOCK' });
      res.end('不支持的方法');
    } catch (e) {
      const status = e.status || 500;
      if (status >= 500) log(`[webdav] 500 ${req.method} ${url.pathname}: ${e.message}`);
      if (!res.headersSent) res.writeHead(status);
      res.end(e.message || '服务器错误');
    }
  };
}
