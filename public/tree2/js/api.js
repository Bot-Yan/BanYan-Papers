// tree2/js/api.js —— 数据层：清单、存储状态、上传、取文件字节。
//
// 地址约定（页面只认 API_BASE）：
//   https://files.example.com         —— 生产：静态站与文件服务同源（nginx 反代 /api/tree2/）
//   http://127.0.0.1:8787/api/tree2/...  —— 本地：node scripts/tree2-files-server.mjs（Flyfish / 本地调试）
// 管理操作另有第三条路：console.example.com 的 /api/tree2/* 经 backend 代理转发，不走这里。
// 页面在 URL 里带 ?api=… 即可切换（固定到 localStorage），见 apiBase()。

const LS_API = 'tree2.api';
const LS_PREF = 'tree2.pref';

/**
 * 允许外部传一个绝对地址（Flyfish 客户端、本地文件服务）；默认同源。
 *
 * 只负责"读 + 记忆"，**不动 URL**：地址栏由 app.js 的 writeUrl() 统一维护，
 * 一处管一件事，才不会出现两边互相抹掉的情况。
 * ?api= 只在明确给了 http(s) 地址时才写进记忆，空值不该覆盖已有配置。
 * ?api=reset 清掉记忆，回到同源。
 */
export function apiBase() {
  const localPreview = /^(127\.0\.0\.1|localhost|\[::1\])$/.test(location.hostname);
  // 本地预览永远只读本地库：忽略地址里残留的 ?api=线上地址，也清掉旧记忆。
  if (localPreview) {
    try {
      localStorage.removeItem(LS_API);
    } catch {
      /* 隐私模式 */
    }
    return '';
  }
  const q = new URLSearchParams(location.search).get('api');
  if (q !== null) {
    const clean = q.trim().replace(/\/+$/, '');
    try {
      if (clean === '' || clean === 'reset') localStorage.removeItem(LS_API);
      else if (/^https?:\/\//i.test(clean)) localStorage.setItem(LS_API, clean);
    } catch {
      /* 隐私模式 */
    }
  }
  let base = '';
  try {
    base = localStorage.getItem(LS_API) || '';
  } catch {
    /* 隐私模式 */
  }
  return base.replace(/\/+$/, '');
}

/** 当前数据服务地址，给报错信息用（空字符串表示同源）。 */
export function apiOriginLabel() {
  return apiBase() || location.origin;
}

export const pref = {
  get(key, fallback = null) {
    try {
      const all = JSON.parse(localStorage.getItem(LS_PREF) || '{}');
      return key in all ? all[key] : fallback;
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      const all = JSON.parse(localStorage.getItem(LS_PREF) || '{}');
      all[key] = value;
      localStorage.setItem(LS_PREF, JSON.stringify(all));
    } catch {
      /* 隐私模式 */
    }
  },
};

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function request(path, { method = 'GET', body, signal, timeout = 15000 } = {}) {
  const headers = {};
  if (method !== 'GET') {
    // 写请求标记。真正的 CSRF 防护是 token 这个自定义头（跨站表单带不了自定义头），
    // 服务端并不校验 X-Tree2——它只是个便于日志识别写请求的标记
    headers['X-Tree2'] = '1';
    if (!(body instanceof Blob) && body !== undefined) headers['Content-Type'] = 'application/json';
  }
  // 地址指错时请求会一直挂着，页面就永远停在"正在读取"。给个上限，宁可报错也别装死。
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  const onAbort = () => ctl.abort();
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  const timeoutErr = () => new ApiError(0, `资料服务 ${apiOriginLabel()} 没有响应（${Math.round(timeout / 1000)} 秒超时）`);
  try {
    let res;
    let text;
    try {
      res = await fetch(`${apiBase()}${path}`, {
        method,
        headers,
        body: body instanceof Blob ? body : body === undefined ? undefined : JSON.stringify(body),
        signal: ctl.signal,
        // 不写 cookie：站点是静态的，写操作靠 Bearer 口令鉴权，避免第三方站点借 cookie 上传
        credentials: 'omit',
        cache: 'no-cache',
      });
      // 读响应体也要在超时范围内：旧写法在拿到响应头后就 clearTimeout，
      // 于是服务端回了头却卡住不回 body 时（慢清单、被反代挂住），页面会无限等下去。
      text = await res.text();
    } catch (e) {
      if (signal && signal.aborted) throw e; // 调用方主动取消，原样抛出
      if (e.name === 'AbortError' || ctl.signal.aborted) throw timeoutErr();
      throw new ApiError(0, `连接不上资料服务 ${apiOriginLabel()}，请检查网络或稍后再试`);
    }
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      /* 非 JSON */
    }
    if (!res.ok) throw new ApiError(res.status, (data && (data.error || data.message)) || `服务返回 ${res.status}`);
    return data;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

// ---------------------------------------------------------------- 清单

const collectionCache = new Map();
const collectionIndexCache = new Map();
const itemCache = new Map(); // `${collection}/${folderId}` -> { etag, data }

export async function listCollections() {
  const data = await request('/api/tree2/collections');
  return data.collections || [];
}

export async function loadCollection(id) {
  if (collectionCache.has(id)) return collectionCache.get(id);
  // 失败的结果不能留在缓存里：否则网络抖一次，之后切分组/收藏夹的重试
  // 全部立刻复用同一个 rejection，直到刷新页面。失败时移除，下次重新请求。
  const p = request(`/api/tree2/collections/${encodeURIComponent(id)}`).catch((e) => {
    collectionCache.delete(id);
    throw e;
  });
  collectionCache.set(id, p);
  return p;
}

/** 清掉缓存（上传完成后目录树计数会变）。 */
export function invalidate(id) {
  collectionCache.delete(id);
}

/** 轻量分组索引：集合名单 + 计数 + 最近新增，不含整棵目录树（主页首屏用，几 KB）。 */
export async function loadCollectionIndex(id) {
  if (collectionIndexCache.has(id)) return collectionIndexCache.get(id);
  const p = request(`/api/tree2/collections/${encodeURIComponent(id)}/index`).catch((e) => {
    collectionIndexCache.delete(id);
    throw e;
  });
  collectionIndexCache.set(id, p);
  return p;
}

/** 单个集合的子树：左树展开 / 目录页用。带 ETag，没变就是 304（流量不走 body）。 */
export async function loadItem(collection, folderId) {
  const cacheKey = `${encodeURIComponent(collection)}/${encodeURIComponent(folderId)}`;
  const hit = itemCache.get(cacheKey);
  const headers = {};
  if (hit && hit.etag) headers['If-None-Match'] = hit.etag;
  let res;
  try {
    res = await fetch(`${apiBase()}/api/tree2/collections/${encodeURIComponent(collection)}/items/${encodeURIComponent(folderId)}`, {
      headers,
      cache: 'no-cache',
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    if (hit) return hit.data; // 断网时退回上一次拿到的子树
    throw e;
  }
  if (res.status === 304 && hit) return hit.data;
  if (!res.ok) throw new ApiError(res.status, `服务返回 ${res.status}`);
  const data = await res.json();
  itemCache.set(cacheKey, { etag: res.headers.get('etag') || '', data });
  return data;
}

/**
 * 服务端搜索：按文件名/路径拼音链匹配，返回剪枝后的集合子树（前端合并渲染）。
 * kind 可按文件类型过滤；q 和 kind 至少给一个（类型筛选也走这个接口，
 * 否则懒加载下只靠已展开的子树，未加载的集合会漏掉）。
 */
export async function searchCollection(collection, q, kind = '') {
  const params = new URLSearchParams();
  if (q) params.set('q', q);
  if (kind) params.set('kind', kind);
  return request(`/api/tree2/search/${encodeURIComponent(collection)}?${params}`);
}

/** 收藏反查：把本浏览器收藏的内容 key 批量换成文件元数据（服务端扫清单，响应只有命中条目）。 */
export async function resolveFavorites(keys) {
  return request('/api/tree2/favorites', { method: 'POST', body: { keys } });
}

/** 存储状态：这个赛季有哪些文件已经有真实字节（可在线预览/下载）。 */
export async function storageState(collection) {
  const data = await request(`/api/tree2/storage/${encodeURIComponent(collection)}`).catch(() => null);
  const keys = new Set((data && data.keys) || []);
  return {
    keys,
    enabled: Boolean(data && data.enabled),
    source: data && data.source, // "local" | "github" | "none"
    count: keys.size,
    note: data && data.note,
  };
}

/** 文件地址：有字节时走 files 接口，返回一个可直接放进 <img>/<audio> 的 URL。 */
export function fileUrl(collection, file, { download = false } = {}) {
  const qs = `k=${encodeURIComponent(file.k)}&n=${encodeURIComponent(file.n)}${download ? '&download=1' : ''}`;
  return `${apiBase()}/api/tree2/files/${encodeURIComponent(collection)}?${qs}`;
}

/**
 * 拉一个在线文件的字节；一次给多条线路（镜像 / 本地站），按顺序试，太慢的换下一条。
 * 规则抄自 XMUHub 的 fetchPart：*  8 秒内不响应 → 下一条；* 跑满 6 秒后平均速度 < 150 KB/s → 下一条。
 */
export async function fetchBytes(candidates, { signal, onProgress } = {}) {
  let lastErr;
  for (let i = 0; i < candidates.length; i++) {
    const url = candidates[i];
    const hasNext = i < candidates.length - 1;
    const ctl = new AbortController();
    const link = () => (signal ? signal.addEventListener('abort', () => ctl.abort(), { once: true }) : null);
    link();
    let timer;
    const deadman = (ms) => {
      clearTimeout(timer);
      timer = setTimeout(() => ctl.abort(), ms);
    };
    try {
      deadman(hasNext ? 8000 : 30000);
      const res = await fetch(url, { signal: ctl.signal, mode: 'cors', credentials: 'omit', cache: 'force-cache' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const reader = res.body.getReader();
      const total = Number(res.headers.get('content-length')) || 0;
      const chunks = [];
      let got = 0;
      const t0 = performance.now();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        got += value.length;
        if (onProgress) onProgress(got, total);
        deadman(30000);
        const secs = (performance.now() - t0) / 1000;
        if (hasNext && secs > 6 && got / secs < 150 * 1024) {
          ctl.abort();
          throw new Error('这条线路太慢');
        }
      }
      clearTimeout(timer);
      return new Blob(chunks);
    } catch (e) {
      lastErr = e;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new Error('没有可用的文件线路');
}
