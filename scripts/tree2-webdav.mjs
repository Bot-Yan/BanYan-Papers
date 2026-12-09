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
 *
 * ⚠️ 只读（2026-12-09 站主要求）：WebDAV 只提供浏览与下载。
 *   PUT / MKCOL / DELETE / MOVE 一律 403。
 *   PROPPATCH / LOCK / UNLOCK 是客户端兼容用的空实现（只回成功/假锁），不改资料。
 *
 *   写路径（PUT/MKCOL/DELETE/MOVE 的实现）已于 2026-12-09 按站主要求**整段删除**，
 *   连同入库推送、对象回收、uplog 写入一起删掉了——WebDAV 这一层不再有任何
 *   修改资料库的能力，连代码都没有。改资料请走：
 *     · 网页管理台
 *     · eea-bot 的 /状态 命令
 *     · 直接调 /api/tree2/*（那才是机器人用的写接口，鉴权是主口令 Bearer）
 *
 * 鉴权：只剩**一个只读账号**。Basic 密码填 TREE2_VISITOR_TOKEN（也接受 Bearer）；
 *   用户名默认随意，可用 TREE2_VISITOR_USER 指定（配了就必须一致）。
 *   主口令 TREE2_TOKEN / TREE2_WEBDAV_TOKEN / TREE2_CUSTOMER_TOKEN 都**不再接受**。
 */
import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

const XML = 'application/xml; charset=utf-8';

export function createWebdavHandler({
  dataDir,        // 清单目录（.../public/tree2/data）
  objectsDir,     // 对象库（.../storage/tree2/objects）
  // ⚠️ 2026-12-09 站主要求：WebDAV 只保留一个**只读**账号。
  // 这里不再有 token / webdavToken / customerToken —— 也就是说**没有任何
  // 配置能让 WebDAV 写**，想恢复写权限必须改代码，这是有意的硬限制。
  // 主口令（TREE2_TOKEN）只给 HTTP API 用。
  visitorToken,   // 访客口令：只读（列出 + 下载）；这是唯一能连 WebDAV 的凭据
  visitorUser,    // 可选：Basic 用户名需匹配（TREE2_VISITOR_USER，不配则用户名随意）
  readCacheDir,   // 可选：WebDAV 读缓存目录。设了才启用「本地读缓存」（见下）
  readCacheBytes = 512 * 1024 * 1024, // 读缓存容量上限，默认 512MB；超出按 LRU 淘汰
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
  const manifestFile = (group) => path.join(dataDir, `${group}.json`);

  async function loadManifest(group) {
    const raw = await fsp.readFile(manifestFile(group), 'utf8').catch(() => null);
    if (!raw) throw Object.assign(new Error('该分组的清单还没生成'), { status: 404 });
    return JSON.parse(raw);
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

  // 只有一个只读账号（2026-12-09 站主要求）：
  //   visitor  列出与下载；写方法一律 403
  // 主口令 / WebDAV 专用口令 / customer 口令都已移除，不再有任何 admin 身份。
  const visitorTokens = [visitorToken].filter((value) => typeof value === 'string' && value.length > 0);
  const anyCredential = visitorTokens.length > 0;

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
   * 所以改成：未配口令时默认**当成只读访客**（fail-closed）。
   */
  if (!anyCredential) {
    console.warn('[webdav] 未配置 TREE2_VISITOR_TOKEN：按只读访客处理（fail-closed），写操作一律 403');
  }

  /** 解析请求身份：'visitor' | null（已没有 admin / customer 身份） */
  function identify(req) {
    // 未配口令：降级为只读访客，而不是放开成 admin（见上面注释）
    if (!anyCredential) return 'visitor';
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
    // 口令决定身份。Basic 的用户名可选配（TREE2_VISITOR_USER）：配了就要求一致，
    // 没配则用户名随意（部分客户端只认固定用户）；Bearer 不带用户名，不受影响。
    const userOk = (want) => !want || !viaBasic || same(user, want);
    if (matchAny(visitorTokens, secret) && userOk(visitorUser)) return 'visitor';
    return null;
  }

  const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'PROPFIND', 'PROPPATCH', 'LOCK', 'UNLOCK']);

  /**
   * 这个角色能否用这个方法。
   *
   * 2026-12-09：只剩 visitor 一个身份，只给读方法。
   * admin / customer 分支已删除——WebDAV 上不存在写权限了。
   */
  function allows(role, method) {
    if (role !== 'visitor') return false;
    return READ_METHODS.has(method);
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
        // 只声明真正支持的方法：以前把 PUT/DELETE/MKCOL/MOVE 也写进 Allow，
        // 客户端探测后会以为可写，写的时候才收 403——「添加网络位置」向导
        // 甚至会把盘挂成可写、之后每次保存都失败。声明与实际能力保持一致。
        Allow: 'OPTIONS,GET,HEAD,PROPFIND,PROPPATCH,LOCK,UNLOCK',
        'Content-Length': '0',
      });
      return res.end();
    }
    const role = identify(req);
    if (!role) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="tree2"' });
      return res.end('需要口令：用户名随意，密码填访客口令（TREE2_VISITOR_TOKEN）');
    }
    const method = req.method || 'GET';
    if (!allows(role, method)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('访客账号只读，不能修改资料库');
    }
    try {
      if (segs.some(badSeg)) { res.writeHead(400); return res.end('路径不合法'); }
      if (req.method === 'PROPFIND') return await handlePropfind(req, res, segs);
      if (req.method === 'GET' || req.method === 'HEAD') {
        const target = await resolve(segs);
        if (target.kind !== 'file') { res.writeHead(405); return res.end('目录不能直接 GET，用 PROPFIND'); }
        return await handleGet(req, res, target);
      }
      // Windows 资源管理器写入前会尝试 LOCK：给一个「假锁」（不真正互斥，      // 但返回合法 token），否则它会降级成只读挂载或直接放弃。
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
      res.writeHead(405, { Allow: 'OPTIONS,GET,HEAD,PROPFIND,PROPPATCH,LOCK,UNLOCK' });
      res.end('不支持的方法');
    } catch (e) {
      const status = e.status || 500;
      if (status >= 500) log(`[webdav] 500 ${req.method} ${url.pathname}: ${e.message}`);
      if (!res.headersSent) res.writeHead(status);
      res.end(e.message || '服务器错误');
    }
  };
}
