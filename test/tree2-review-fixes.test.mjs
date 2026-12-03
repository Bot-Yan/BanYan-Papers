/**
 * 回归测试：docs/treenext-review.md 里已复现/有明确代码依据的几处修复。
 *
 * 不启动服务、不联网：把 app.js 顶部的 import 换成桩，其余源码原样写成临时 ESM 模块再导入，
 * 直接调用内部函数断言行为。
 *
 * 用法：node --test test/tree2-review-fixes.test.mjs
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

/** app.js / preview 的桩：只提供被测代码路径需要的形状，任何网络请求都视为失败。 */
const STUBS = `
const listCollections = async () => (globalThis.__groups || []);
const loadCollectionIndex = (id) => globalThis.__loadGroupIndex(String(id));
const loadItem = async () => ({ tree: { c: [] } });
const searchCollection = async (g, q) => globalThis.__searchGroup(g, q);
const resolveFavorites = async () => ({ found: [] });
const fileUrl = () => '';
const fetchBytes = async () => { throw new Error('测试环境不应读取文件'); };
const pref = { get: (k, d) => (k in globalThis.__pref ? globalThis.__pref[k] : d), set: (k, v) => { globalThis.__pref[k] = v; } };
const apiBase = () => 'http://x';
const apiOriginLabel = () => 'http://x';
const kindOf = (n) => (String(n).endsWith('.pdf') ? 'pdf' : 'text');
const canRender = (n) => kindOf(n) === 'pdf';
const extOf = (n) => String(n).split('.').pop() || '';
const render = async () => {};
const disposePdf = () => {};
const disposeWord = () => {};
`;

/** app.js 里 fileRow 是自己定义的内部函数，不能当桩覆盖；改成在导入后打补丁记录调用。 */
const PATCH = `
const __fileRows = [];
const __origFileRow = fileRow;
fileRow = (f, p, ...rest) => { __fileRows.push({ file: f, path: p }); return __origFileRow(f, p, ...rest); };
`;

/**
 * 驱动 renderTree() 的辅助：把渲染结果收集成可断言的扁平结构。
 *
 * 必须真的跑 renderTree，而不是只调内部辅助函数——线上那个 Z 穿透的 bug 就出在
 * renderTree 的入口分支里，只测辅助函数会漏掉。
 */
const HELPERS = `
function makeEl(tag) {
  const el = {
    tagName: tag || 'div', innerHTML: '', textContent: '', className: '', id: '',
    dataset: {}, style: {}, hidden: false, children: [], parentElement: null,
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener() {}, removeEventListener() {}, setAttribute() {}, getAttribute: () => null,
    removeAttribute() {}, closest: () => null, focus() {},
    append() { for (const a of arguments) this.children.push(a); },
    appendChild(c) { this.children.push(c); return c; },
    remove() {}, replaceChildren() {},
    querySelector: () => null, querySelectorAll: () => [], matches: () => false,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }),
  };
  return el;
}

/** 递归收集某个元素下 t2-name 的文本（左树每行的标题）。 */
function collectNames(el, out = []) {
  if (!el || typeof el !== 'object') return out;
  const html = String(el.innerHTML || '');
  const m = html.match(/t2-name[^>]*>([^<]*)</);
  if (m) out.push(m[1]);
  for (const c of el.children || []) collectNames(c, out);
  return out;
}

/** 递归收集某个元素下 t2-count 的文本（左树每行的计数）。 */
function collectCounts(el, out = []) {
  if (!el || typeof el !== 'object') return out;
  const html = String(el.innerHTML || '');
  const m = html.match(/t2-count">([^<]*)</);
  if (m) out.push(m[1]);
  for (const c of el.children || []) collectCounts(c, out);
  return out;
}

/** 跑一次 renderTree，返回假 #tree 宿主。 */
function renderTreeToHost() {
  const host = makeEl('div');
  host.id = 'tree';
  const prev = globalThis.document;
  globalThis.document = {
    ...prev,
    createElement: makeEl,
    querySelector: (sel) => (sel === '#tree' ? host : makeEl()),
    getElementById: (id) => (id === 'tree' ? host : null),
  };
  renderTree();
  globalThis.document = prev;
  return host;
}

const topLevelLabels = (host) => collectNames(host);
const topLevelCounts = (host) => collectCounts(host);
`;

/** 模块顶部会用到 window 的事件与 matchMedia，补上最小实现。 */
const WINDOW_STUB = `
if (typeof globalThis.addEventListener !== 'function') {
  globalThis.addEventListener = () => {};
  globalThis.removeEventListener = () => {};
}
`;
/** 最小 DOM 桩：够模块初始化与 renderAll/renderSearchResults 跑，不需要真实渲染。 */
const makeElement = () => {
  const e = {
    innerHTML: '', textContent: '', className: '', id: '', dir: '', hidden: false,
    dataset: {}, style: {}, children: [], parentElement: null,
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener() {}, removeEventListener() {}, setAttribute() {},
    getAttribute: () => null, removeAttribute() {}, closest: () => null,
    append() {}, appendChild(c) { this.children.push(c); }, remove() {}, focus() {},
    querySelector: () => makeElement(),
    querySelectorAll: () => [],
    matches: () => false,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }),
  };
  return e;
};

async function loadApp({ groups = [], manifestFor, pref = {} }) {
  globalThis.__groups = groups;
  globalThis.__loadGroupIndex = manifestFor;
  globalThis.__pref = pref;

  const document = {
    body: makeElement(),
    documentElement: makeElement(),
    createElement: makeElement,
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    addEventListener() {},
    activeElement: null,
    execCommand() {},
  };
  Object.assign(globalThis, {
    document,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { origin: 'http://x', pathname: '/index.html', search: '', hash: '' },
    history: { pushState() {}, replaceState() {} },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
  });
  // Node 的 navigator 是只读 getter，不能直接赋值
  Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent: 'node', clipboard: null },
    configurable: true,
    writable: true,
  });
  // app.js 在模块顶层用到了 window（事件、matchMedia）
  Object.defineProperty(globalThis, 'window', { value: globalThis, configurable: true, writable: true });

  const src = await readFile(join(root, 'public/tree2/js/app.js'), 'utf8');
  // function 声明不能重新赋值，改写成可重赋值的 var 绑定，方便打桩记录调用
  const body = src
    .replace(/^import \{[^}]*\} from '\.\/[^']*';$/gm, '')
    .replace(/^function fileRow\(/m, 'var fileRow = function fileRow_(');
  const dir = await mkdtemp(join(tmpdir(), 'tree2-review-'));
  const file = join(dir, 'app-under-test.mjs');
  await writeFile(
    file,
    `${WINDOW_STUB}\n${STUBS}\n${body}\n${PATCH}\n${HELPERS}\nexport const __t = { state, openCollection, switchCollection, renderSearchResults, matchNode, go, isSoloSection, itemFileCount, renderTreeToHost, topLevelLabels, topLevelCounts, get fileRows() { return __fileRows; } };\n`,
    'utf8',
  );
  const mod = await import(pathToFileURL(file).href);
  return { t: mod.__t, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('并发切分组：清单与当前分组始终一致，不被晚到的旧响应覆盖', async () => {
  let release2026;
  const gate = new Promise((r) => (release2026 = r));
  const manifestFor = (id) =>
    id === '2026' ? gate.then(() => ({ collection: '2026', title: '2026', items: [], sections: {} }))
                  : Promise.resolve({ collection: '2027', title: '2027', items: [], sections: {} });

  const { t, cleanup } = await loadApp({
    groups: [{ id: '2026', title: '2026' }, { id: '2027', title: '2027' }],
    manifestFor,
  });
  try {
    // 用户连点两次分组（用 openCollection 模拟两个并发请求），2026 的响应最后才到
    const first = t.openCollection('2026');
    const second = t.openCollection('2027');
    await second;
    release2026();
    await first;

    // 核心不变量：顶栏分组与目录清单必须来自同一份数据。
    // 旧实现会在 await 前写 state.query.s，后到的 2026 把 manifest 换掉 → 两者不一致。
    assert.equal(String(t.state.manifest.collection), String(t.state.query.s));
    assert.equal(t.state.collections.length, 2);
  } finally {
    await cleanup();
  }
});

test('搜索：集合级拼音（tree.p）在右侧结果里也能命中', async () => {  // 说明：审查 #10 说左树有命中、右侧 0 条。经核对 HEAD 的 renderSearchResults，
  // 它的 walk 逐层累加 pathPy，集合拼音并未丢失——这条测试防的是「以后有人把它改坏」，
  // 不是「复现并修复了旧 bug」。左侧对集合用的是 matchNode(b.tree, q, kind) 不带 pathPy，
  // 右侧改成显式带上 tree.p，两边口径在这份用例里一致。
  const manifest = {
    collection: '2026', title: '2026', sections: {},
    items: [{
      name: 'A2福州一检', section: 'A',
      tree: { n: 'A2福州一检', t: 'd', p: 'fzyj', c: [{ n: '语文答案.pdf', t: 'f', s: 10, k: 'k1', o: 1, p: '' }] },
    }],
  };
  const { t, cleanup } = await loadApp({
    groups: [{ id: '2026', title: '2026' }],
    manifestFor: async () => manifest,
  });
  try {
    t.state.manifest = manifest;
    t.state.query = { s: '2026', p: '', q: 'fzyj', k: '', fav: '' };

    // 右侧口径：集合拼音 tree.p 必须能把集合里的文件带出来
    const list = makeElement();
    t.renderSearchResults({
      innerHTML: '',
      querySelector: (s) => (s === '.t2-list' ? list : makeElement()),
    });
    assert.equal(t.fileRows.length, 1, '右侧应列出 1 条');
    assert.equal(t.fileRows[0].file.n, '语文答案.pdf');
  } finally {
    await cleanup();
  }
});

test('Z 阶段和 A/B/C 一样是父组：即使只有 1 个集合也不穿透', async () => {
  // 2026-12-03 线上现象：左树里 A/B/C 显示成「A · 八月 · 开学考」这种父组，
  // 而 Z 直接显示成集合名「Z【英语】湖南华东师大附中…」，层级不一致。
  // 根因：renderTree() 判断穿透时只看 batches.length === 1，绕过了 isSoloSection() 的 Z 例外。
  //
  // 这条测试必须走 renderTree()，不能只调 isSoloSection()——
  // 只调辅助函数的话，就算渲染入口退回 batches.length === 1 也测不出来。
  const manifest = {
    collection: '2027', title: '2027',
    sections: { A: { name: '八月 · 开学考' }, Z: { name: '冲刺卷' } },
    items: [
      { name: 'A1 莆田一检', section: 'A', files: 22, tree: { n: 'A1 莆田一检', t: 'd', folderId: 'a1' } },
      { name: 'A2 福州一检', section: 'A', files: 24, tree: { n: 'A2 福州一检', t: 'd', folderId: 'a2' } },
      { name: 'Z【英语】湖南华东师大附中', section: 'Z', files: 0, tree: { n: 'Z【英语】湖南华东师大附中', t: 'd', folderId: 'z1' } },
    ],
  };
  const { t, cleanup } = await loadApp({
    groups: [{ id: '2027', title: '2027' }],
    manifestFor: async () => manifest,
  });
  try {
    t.state.manifest = manifest;
    t.state.query = { s: '2027', p: '', q: '', k: '', fav: '' };

    const host = t.renderTreeToHost();
    const labels = t.topLevelLabels(host);

    // Z 必须是「Z · 冲刺卷」这样的阶段行，而不是集合名
    assert.ok(labels.some((l) => l.includes('冲刺卷')), `Z 应显示为阶段行，实际: ${JSON.stringify(labels)}`);
    assert.equal(labels.some((l) => l.includes('湖南华东师大附中')), false,
      `Z 不该被穿透成集合名，实际: ${JSON.stringify(labels)}`);
    // A 有两个集合，本来就该是阶段行
    assert.ok(labels.some((l) => l.includes('八月')), `A 应显示为阶段行，实际: ${JSON.stringify(labels)}`);
  } finally {
    await cleanup();
  }
});

test('左树计数：懒加载未展开时也要显示索引里的文件数', async () => {
  // 之前用 countFiles(b.tree)，而索引返回的批次默认不带子树（tree.c 为 undefined），
  // 于是没点开过任何批次时，所有阶段后面都是 0，看起来像资料库是空的。
  //
  // 关键：测试数据必须模拟真实的懒加载状态 —— 批次有 files 数，但 tree.c 不存在。
  // 如果给 tree 造一堆子节点，countFiles 也能算出数来，变异就测不出来了。
  const manifest = {
    collection: '2027', title: '2027',
    sections: { A: { name: '八月' }, B: { name: '十月' } },
    items: [
      // A 有两个条目：走「阶段行」分支（计数 = 各条目之和），不是单集合穿透分支。
      // 只给每个阶段放一个条目的话，渲染会走 isSoloSection 那条路，测不到求和逻辑。
      { name: 'A1 有文件', section: 'A', files: 22, tree: { n: 'A1 有文件', t: 'd', folderId: 'x1' } },
      { name: 'A2 有文件', section: 'A', files: 3, tree: { n: 'A2 有文件', t: 'd', folderId: 'x2' } },
      { name: 'B1 有文件', section: 'B', files: 23, tree: { n: 'B1 有文件', t: 'd', folderId: 'x3' } },
      { name: 'B2 有文件', section: 'B', files: 7, tree: { n: 'B2 有文件', t: 'd', folderId: 'x4' } },
    ],
  };
  const { t, cleanup } = await loadApp({
    groups: [{ id: '2027', title: '2027' }],
    manifestFor: async () => manifest,
  });
  try {
    t.state.manifest = manifest;
    t.state.query = { s: '2027', p: '', q: '', k: '', fav: '' };
    // 前提：所有条目都没加载子树，countFiles 只会算出 0
    assert.ok(manifest.items.every((b) => b.tree.c === undefined), '测试前提：条目未加载子树');
    const host = t.renderTreeToHost();
    const counts = t.topLevelCounts(host);
    // A = 22+3，B = 23+7
    assert.deepEqual(counts.sort(), ['25', '30'], `阶段计数应来自索引 files 之和，实际: ${JSON.stringify(counts)}`);
  } finally {
    await cleanup();
  }
});
