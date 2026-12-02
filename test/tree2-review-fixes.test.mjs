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
const listGroups = async () => (globalThis.__groups || []);
const loadGroupIndex = (id) => globalThis.__loadGroupIndex(String(id));
const loadBatch = async () => ({ tree: { c: [] } });
const searchGroup = async (g, q) => globalThis.__searchGroup(g, q);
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
    `${STUBS}\n${body}\n${PATCH}\nexport const __t = { state, openGroup, switchGroup, renderSearchResults, matchNode, go, get fileRows() { return __fileRows; } };\n`,
    'utf8',
  );
  const mod = await import(pathToFileURL(file).href);
  return { t: mod.__t, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('并发切分组：清单与当前分组始终一致，不被晚到的旧响应覆盖', async () => {
  let release2026;
  const gate = new Promise((r) => (release2026 = r));
  const manifestFor = (id) =>
    id === '2026' ? gate.then(() => ({ group: '2026', title: '2026', batches: [], stages: {} }))
                  : Promise.resolve({ group: '2027', title: '2027', batches: [], stages: {} });

  const { t, cleanup } = await loadApp({
    groups: [{ id: '2026', title: '2026' }, { id: '2027', title: '2027' }],
    manifestFor,
  });
  try {
    // 用户连点两次分组（用 openGroup 模拟两个并发请求），2026 的响应最后才到
    const first = t.openGroup('2026');
    const second = t.openGroup('2027');
    await second;
    release2026();
    await first;

    // 核心不变量：顶栏分组与目录清单必须来自同一份数据。
    // 旧实现会在 await 前写 state.query.s，后到的 2026 把 manifest 换掉 → 两者不一致。
    assert.equal(String(t.state.manifest.group), String(t.state.query.s));
    assert.equal(t.state.groups.length, 2);
  } finally {
    await cleanup();
  }
});

test('搜索：集合级拼音（tree.p）在右侧结果里也能命中', async () => {
  // 说明：审查 #10 说左树有命中、右侧 0 条。经核对 HEAD 的 renderSearchResults，
  // 它的 walk 逐层累加 pathPy，集合拼音并未丢失——这条测试防的是「以后有人把它改坏」，
  // 不是「复现并修复了旧 bug」。左侧对集合用的是 matchNode(b.tree, q, kind) 不带 pathPy，
  // 右侧改成显式带上 tree.p，两边口径在这份用例里一致。
  const manifest = {
    group: '2026', title: '2026', stages: {},
    batches: [{
      name: 'A2福州一检', stage: 'A',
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
