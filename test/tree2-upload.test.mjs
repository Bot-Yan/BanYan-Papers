import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { Script, createContext } from 'node:vm';

const script = fileURLToPath(new URL('../scripts/tree2-files-server.mjs', import.meta.url));
const preserveFolderIds = fileURLToPath(new URL('../scripts/tree2-preserve-folder-ids.mjs', import.meta.url));
const uplogModule = fileURLToPath(new URL('../scripts/tree2-uplog.mjs', import.meta.url));
const adminToken = 'local-test-admin-token';
// WebDAV 分级账号口令：customer 只能上传，visitor 只读
const customerToken = 'customer-secret-token-for-test-1234567890';
const visitorToken = 'visitor-secret-token-for-test-12345678901';
const item = name => ({ name, tree: { n: name, t: 'd', c: [] } });
// 「最近新增」用当天日期，别写死：服务端只收 8 天内的 w，写死的日期会让测试过期。
const today = (offsetDays = 0) => new Date(Date.now() + offsetDays * 86400000).toISOString().slice(0, 10);
const fixture = input => {
  const bytes = Buffer.from(input);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return { bytes, sha256, key: `${sha256.slice(0, 2)}/${sha256}.txt`, uploadId: randomBytes(16).toString('hex') };
};

test('closing a pending PDF preview destroys its document and suppresses stale errors', async () => {
  const previewUrl = new URL('../public/tree2/js/preview.js', import.meta.url);
  const source = await readFile(previewUrl, 'utf8');
  const { promise: firstPage, reject: failPage } = Promise.withResolvers();
  const { promise: pageRequested, resolve: requestPage } = Promise.withResolvers();
  let destroyed = 0;
  const box = { innerHTML: 'New preview', appendChild() { assert.fail('Stale PDF wrote to the new preview'); } };
  const context = createContext({
    Blob, URL, setTimeout, clearTimeout,
    location: { href: 'https://fixture.example/' },
    document: { createElement: () => ({}), head: { appendChild: script => queueMicrotask(script.onload) } },
    window: {
      pdfjsLib: {
        GlobalWorkerOptions: {},
        getDocument: () => ({
          promise: Promise.resolve({
            numPages: 1,
            getPage() { requestPage(); return firstPage; },
            async destroy() { destroyed++; },
          }),
        }),
      },
      addEventListener() { assert.fail('Stale PDF registered a window listener'); },
    },
  });
  const scriptSource = source
    .replace(/^export /gm, '')
    .replaceAll('import.meta.url', JSON.stringify(previewUrl.href));
  const { render, disposePdf } = new Script(scriptSource + '\n;({ render, disposePdf });').runInContext(context);
  let current = true;
  const preview = render(box, new Blob(['fixture']), 'first.pdf', { isCurrent: () => current });
  await pageRequested;
  current = false;
  disposePdf();
  failPage(new Error('PDF was closed'));
  await preview;
  assert.equal(destroyed, 1);
  assert.equal(box.innerHTML, 'New preview');
});

test('folder shares bypass service worker caching so updates and removals are visible', async () => {
  const source = await readFile(new URL('../public/tree2/sw.js', import.meta.url), 'utf8');
  const origin = 'https://test.invalid';
  let fetchHandler;
  new Script(source).runInContext(createContext({
    URL, location: { origin },
    self: { addEventListener: (type, listener) => { if (type === 'fetch') fetchHandler = listener; } },
  }));
  for (const path of ['/d/2026/old', '/d/id/2026/2ac475ac-b878-4ccc-a9da-3d3547093569']) {
    fetchHandler({
      request: { method: 'GET', url: origin + path, headers: new Headers() },
      respondWith: () => assert.fail('Folder shares must go straight to the network'),
    });
  }
});

test('catalogue writes, webdav and short links', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tree2-upload-test-'));
  const data = join(root, 'data'), store = join(root, 'store'), shares = join(root, 'shares');
  const serverDir = join(root, 'scripts');
  const fixtureScript = join(serverDir, 'tree2-files-server.mjs');
  const faultInjection = join(serverDir, 'write-failure.mjs');
  const blockedStream = fixture('fixture for failed merge stream');
  const tokensFile = join(shares, 'customer-tokens.json');
  const legacy = { id: 'f'.repeat(12), token: 'a'.repeat(32), items: ['Unique', 'Shared'], uses: 2, maxUses: 3, expiresAt: Date.now() + 3600000 };
  const scopedLegacy = { id: 'e'.repeat(12), token: 'b'.repeat(32), itemCollection: [{ name: 'Shared', collection: '2027' }], uses: 0, maxUses: 1 };
  let child;
  async function stop() {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
  }
  t.after(async () => { await stop(); await rm(root, { recursive: true, force: true }); });
  await Promise.all([mkdir(data), mkdir(shares), mkdir(serverDir)]);
  // 把整个 scripts/ 复制过去，而不是逐个点名：
  // 服务端拆出子模块后（如 tree2-ingest-push.mjs），逐个复制很容易漏，
  // 漏了就会 ERR_MODULE_NOT_FOUND，而这里恰恰是部署前的门禁测试。
  await copyFile(script, fixtureScript);
  const scriptsDir = fileURLToPath(new URL('../scripts', import.meta.url));
  for (const entry of await readdir(scriptsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.mjs') || entry.name === 'tree2-files-server.mjs') continue;
    await copyFile(join(scriptsDir, entry.name), join(serverDir, entry.name));
  }
  for (const [directory, file] of [['js', 'theme.js'], ['css', 'theme.css']]) {
    const fixtureDir = join(root, 'public', 'tree2', directory);
    await mkdir(fixtureDir, { recursive: true });
    await copyFile(new URL(`../public/tree2/${directory}/${file}`, import.meta.url), join(fixtureDir, file));
  }
  await writeFile(faultInjection, `
import fs from 'node:fs';
import { Writable } from 'node:stream';
import { basename } from 'node:path';
const create = fs.createWriteStream;
const fetchUpstream = globalThis.fetch;
globalThis.fetch = (url, options) => String(url).startsWith('https://tree-updates.example.test/')
  ? Promise.resolve(new Response(null, { status: 503 }))
  : fetchUpstream(url, options);
fs.createWriteStream = (file, ...args) => basename(file).startsWith('${blockedStream.sha256}.txt.')
  ? new Writable({ write(chunk, encoding, callback) { callback(Object.assign(new Error('fixture disk write failed'), { code: 'EIO' })); } })
  : create(file, ...args);
`);
  await Promise.all([
    writeFile(join(data, '2026.json'), JSON.stringify({ items: [item('Unique'), item('Shared')] })),
    writeFile(join(data, '2027.json'), JSON.stringify({ items: [item('Shared')] })),
    writeFile(join(data, '2029.json'), JSON.stringify({ items: [{
      ...item('原集合'),
      tree: { ...item('原集合').tree, c: [item('原目录').tree, item('目标').tree] },
    }, item('Guest 目标集合')] })),
    writeFile(tokensFile, JSON.stringify([legacy, scopedLegacy])),
  ]);
  let origin;
  async function start(updateEnv = {}) {
    child = spawn(process.execPath, ['--import', pathToFileURL(faultInjection).href, fixtureScript, '--port', '0', '--data', data, '--store', store, '--token', adminToken,
      '--allow-origin', 'https://allowed.example'], { env: { ...process.env, TREE2_SHARES_DIR: shares, TREE2_UPDATE_ORIGIN: '', TREE2_UPDATE_TOKEN: '', TREE2_CUSTOMER_TOKEN: customerToken, TREE2_VISITOR_TOKEN: visitorToken, ...updateEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', bytes => { stderr += bytes; });
    const lines = createInterface({ input: child.stdout });
    try {
      const ready = await Promise.race([
        once(lines, 'line').then(([line]) => line),
        once(child, 'exit').then(() => { throw new Error(stderr || 'Tree2 exited before listening'); }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Tree2 startup timed out')), 5000).unref()),
      ]);
      origin = ready.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      assert.ok(origin, ready);
    } finally {
      lines.close();
      child.stdout.resume();
    }
  }
  await start({ TREE2_ICP: '闽ICP备00000000号-1' });
  const readManifest = async collection => JSON.parse(await readFile(join(data, collection + '.json'), 'utf8'));
  async function api(path, { token = adminToken, method = 'GET', body, headers = {} } = {}) {
    const response = await fetch(origin + '/api/tree2/' + path, {
      method, headers: { 'X-Tree2-Token': token, ...headers },
      body: Buffer.isBuffer(body) ? body : body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    return { status: response.status, headers: response.headers, body: await response.json() };
  }
  const create = (items, maxUses) => api('ctoken', { method: 'POST', body: { items, maxUses } });
  // 分片上传辅助：与服务器重建后的路由签名一致
  //   PUT  files/:c/part?k=&i=&n=&uploadId=
  //   POST files/:c/commit { key, name, folder: [], sha256, size, parts, uploadId }
  const part = (file, { collection = '2026', token = adminToken, index = 0, parts = 1, bytes } = {}) =>
    api(`files/${collection}/part?k=${encodeURIComponent(file.key)}&i=${index}&n=${parts}&uploadId=${file.uploadId}`,
      { method: 'PUT', token, body: bytes ?? file.bytes });
  const commit = (file, { collection = '2026', token = adminToken, name = 'x.txt', folder = ['Shared'], parts = 1, size, key } = {}) =>
    api(`files/${collection}/commit`, {
      method: 'POST', token,
      // uploadId 必须与 part 阶段一致：会话目录是按 [collection,key,auth,uploadId] 哈希出来的，
      // 一边传一边不传会算成两个目录，commit 报「缺第 0 片」。
      body: { name, folder, parts, key: key ?? file.key, sha256: file.sha256, size: size ?? file.bytes.length,
              uploadId: file.uploadId },
    });


  const file = fixture('existing fixture');



  await t.test('audio forwards HEAD and Range, and unconfigured preview serves local bytes', async () => {
    const bytes = Buffer.from('audio fixture');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const key = `${sha256.slice(0, 2)}/${sha256}.mp3`;
    const audioUrl = origin + '/api/tree2/files/2026?k=' + encodeURIComponent(key);
    const vinylRoute = `/api/tree2/vinyl/2029/${sha256}.mp3`;
    const vinylStream = origin + vinylRoute.replace('/2029/', '/2029/share/s/');
    await mkdir(join(store, 'objects', sha256.slice(0, 2)), { recursive: true });
    await writeFile(join(store, 'objects', key), bytes);
    assert.deepEqual(Buffer.from(await (await fetch(audioUrl)).arrayBuffer()), bytes);
    assert.deepEqual(Buffer.from(await (await fetch(vinylStream)).arrayBuffer()), bytes);
    const share = await fetch(`${origin}/s/${key}`, { redirect: 'manual' });
    assert.equal(share.status, 302);
    assert.equal(share.headers.get('location'), vinylRoute);
    const document = await fetch(origin + vinylRoute);
    assert.equal(document.status, 200);
    assert.equal(document.headers.get('content-security-policy'), "frame-ancestors 'self'");
    assert.match(await document.text(), /\/music\/share\/assets\/index-7wbOXZOY\.js/);
    const calls = [];
    const upstream = createServer((req, res) => {
      calls.push([req.method, req.headers.range]);
      res.writeHead(req.headers.range ? 206 : 200, {
        'Content-Type': 'audio/mpeg', 'Accept-Ranges': 'bytes',
        'Content-Length': req.headers.range ? 2 : bytes.length,
        ...(req.headers.range ? { 'Content-Range': `bytes 1-2/${bytes.length}` } : {}),
      });
      res.end(req.method === 'HEAD' ? undefined : bytes.subarray(1, 3));
    }).listen(0, '127.0.0.1');
    try {
      await once(upstream, 'listening');
      await writeFile(join(data, 'navidrome.json'), JSON.stringify({ internal: 'http://127.0.0.1:' + upstream.address().port, user: 'fixture', password: 'fixture' }));
      await writeFile(join(data, 'audio-map.json'), JSON.stringify({ [sha256]: 'fixture' }));
      const head = await fetch(audioUrl, { method: 'HEAD' });
      assert.equal(head.status, 200);
      assert.equal(head.headers.get('content-length'), String(bytes.length));
      const range = await fetch(audioUrl, { headers: { Range: 'bytes=1-2' } });
      assert.equal(range.status, 206);
      assert.equal(range.headers.get('content-range'), `bytes 1-2/${bytes.length}`);
      assert.deepEqual(Buffer.from(await range.arrayBuffer()), bytes.subarray(1, 3));
      const vinylRange = await fetch(vinylStream, { headers: { Range: 'bytes=1-2' } });
      assert.equal(vinylRange.status, 206);
      assert.deepEqual(Buffer.from(await vinylRange.arrayBuffer()), bytes.subarray(1, 3));
      assert.deepEqual(calls, [['HEAD', undefined], ['GET', 'bytes=1-2'], ['GET', 'bytes=1-2']]);
    } finally {
      upstream.closeAllConnections();
      await new Promise(resolve => upstream.close(resolve));
    }
  });

  await t.test('directory preview blocks conflicts and rejects stale confirmations', async () => {
    const collection = '2028';
    const entry = name => ({ t: 'f', n: name, k: file.key, s: file.bytes.length });
    const folder = (n, c) => ({ t: 'd', n, c });
    await writeFile(join(data, collection + '.json'), JSON.stringify({ items: [
      { name: '整理', tree: folder('整理', [
        entry('Keep.txt'),
        folder('外层', [folder('内层', [entry('A.txt')])]),
        folder('卷子', [entry('B.txt'), folder('科目', [entry('C.txt')])]),
        folder('冲突目录', [entry('KEEP.txt')]),
      ]) },
      item('另一个集合'),
    ] }));
    const arrange = (body, token) => api('arrange', { method: 'POST', token, body: { collection, ...body } });
    const previewAndApply = async (operation, counters = {}) => {
      const preview = await arrange(operation);
      assert.equal(preview.status, 200);
      for (const [key, value] of Object.entries(counters)) assert.deepEqual(preview.body[key], value);
      const result = await arrange({ ...operation, revision: preview.body.revision });
      assert.equal(result.status, 200);
      assert.equal(result.body.ok, true);
    };
    const conflict = { action: 'dissolve', source: ['整理', '冲突目录'] };
    const before = await readManifest(collection);
    const preview = await arrange(conflict);
    assert.deepEqual(preview.body.conflicts, ['KEEP.txt']);
    assert.equal((await arrange({ ...conflict, revision: preview.body.revision })).status, 409);
    assert.deepEqual(await readManifest(collection), before);
    const move = { action: 'move', kind: 'd', source: ['整理', '外层'], destination: ['整理', '卷子'] };
    assert.equal((await arrange({ ...move, destination: ['整理', '外层', '内层'] })).status, 400);
    assert.equal((await arrange(move, 'guest')).status, 401);
    const stale = await arrange(move);
    await previewAndApply({ action: 'mkdir', source: ['整理'], name: '归档' });
    assert.equal((await arrange({ ...move, revision: stale.body.revision })).status, 409);
    await previewAndApply({ action: 'dissolve', source: ['整理', '外层'] }, { movedEntries: 1, movedFiles: 1, foldersRemoved: 1 });
    await previewAndApply({ ...move, source: ['整理', '内层'], destination: ['整理', '归档'] }, { movedFiles: 1 });
    await previewAndApply({ action: 'flatten', source: ['整理', '卷子'] }, { movedFiles: 1, foldersRemoved: 1 });
    const manifest = await readManifest(collection);
    const root = manifest.items[0].tree.c;
    assert.deepEqual(root.find(row => row.n === '卷子').c.map(row => row.n), ['B.txt', 'C.txt']);
    assert.equal(root.find(row => row.n === '归档').c[0].c[0].k, file.key);
    assert.equal(manifest.totals.files, 5);
    assert.equal(manifest.totals.bytes, 5 * file.bytes.length);
    const uplog = JSON.parse(await readFile(join(shares, 'uplog.json'), 'utf8'));
    assert.deepEqual(uplog.filter(row => row.type === 'arrange').map(row => row.action), ['mkdir', 'dissolve', 'move', 'flatten']);
  });

  await t.test('directory move can cross items and keeps item stats and folder identity', async () => {
    const collection = '2031';
    const entry = name => ({ t: 'f', n: name, k: file.key, s: file.bytes.length });
    const folder = (n, c) => ({ t: 'd', n, c });
    await writeFile(join(data, collection + '.json'), JSON.stringify({ items: [
      { name: '源集合', tree: folder('源集合', [
        entry('根文件.txt'),
        folder('搬家目录', [entry('D.txt'), folder('深层', [entry('E.txt')])]),
        folder('留下', [entry('F.txt')]),
      ]) },
      { name: '目标集合', tree: folder('目标集合', [entry('G.txt')]) },
      item('空集合'),
    ] }));
    const arrange = async operation => {
      const preview = await api('arrange', { method: 'POST', body: { collection, ...operation } });
      assert.equal(preview.status, 200, `preview ${JSON.stringify(operation)} => ${preview.status} ${JSON.stringify(preview.body)}`);
      return preview.body;
    };
    // 文件夹跨集合移动：预览标注 crossBatch，搬走 2 个文件
    const folderMove = await arrange({ action: 'move', kind: 'd', source: ['源集合', '搬家目录'], destination: ['目标集合'] });
    assert.equal(folderMove.crossBatch, true);
    assert.equal(folderMove.movedEntries, 1);
    assert.equal(folderMove.movedFiles, 2);
    assert.equal(folderMove.conflictCount, 0);
    assert.equal((await api('arrange', { method: 'POST', body: { collection, ...{ action: 'move', kind: 'd', source: ['源集合', '搬家目录'], destination: ['目标集合'] }, revision: folderMove.revision } })).status, 200);
    // 单个文件跨集合移动
    const fileMove = await arrange({ action: 'move', kind: 'f', source: ['源集合', '根文件.txt'], destination: ['目标集合', '收件夹'] });
    assert.equal(fileMove.crossBatch, true);
    assert.equal(fileMove.movedFiles, 1);
    const apply = await api('arrange', { method: 'POST', body: { collection, ...{ action: 'move', kind: 'f', source: ['源集合', '根文件.txt'], destination: ['目标集合', '收件夹'] }, revision: fileMove.revision } });
    assert.equal(apply.status, 200);
    const manifest = await readManifest(collection);
    const source = manifest.items.find(b => b.name === '源集合');
    const target = manifest.items.find(b => b.name === '目标集合');
    const inbox = target.tree.c.find(row => row.n === '收件夹');
    assert.deepEqual(inbox.c.map(row => row.n), ['根文件.txt']);
    assert.deepEqual(target.tree.c.find(row => row.n === '搬家目录').c.map(row => row.n), ['D.txt', '深层']);
    assert.equal(source.tree.c.some(row => row.n === '搬家目录'), false);
    // 集合统计随内容走（服务端 recalcManifestStats 兜底后的结果）
    assert.equal(source.files, 1);
    assert.equal(source.bytes, file.bytes.length);
    assert.equal(target.files, 4);
    assert.equal(target.bytes, 4 * file.bytes.length);
    assert.equal(manifest.totals.files, 5);
    assert.equal(manifest.totals.bytes, 5 * file.bytes.length);
    // 移走后原路径 404，/id/ 稳定链接 302 到新集合路径；旧集合内路径不复用
    const moved = target.tree.c.find(row => row.n === '搬家目录');
    assert.match(await (await fetch(origin + `/d/id/${collection}/${moved.folderId}`, { redirect: 'manual' })).text(), /目标集合/);
    // 不存在的目标集合拒绝，不会无中生有
    const missing = await api('arrange', { method: 'POST', body: { collection, action: 'move', kind: 'f', source: ['源集合', '留下', 'F.txt'], destination: ['不存在集合'] } });
    assert.equal(missing.status, 404);
  });

  await t.test('webdav gateway browses, uploads and recycles objects', async () => {
    const collection = '2033';
    const dav = (method, pathname, { body, headers = {}, token = adminToken, auth } = {}) => fetch(origin + pathname, {
      method,
      headers: {
        ...(auth === null ? {} : {
          Authorization: 'Basic ' + Buffer.from(`${auth || 'anyuser'}:${token}`).toString('base64'),
        }),
        ...headers,
      },
      body,
      signal: AbortSignal.timeout(5000),
    });
    await writeFile(join(data, collection + '.json'), JSON.stringify({ items: [
      { name: 'DAV 集合', tree: { n: 'DAV 集合', t: 'd', c: [] } },
    ] }));
    const item = encodeURIComponent('DAV 集合');
    // 匿名 OPTIONS 必须放行并声明 DAV 能力（Windows 映射网络驱动器靠它探测）
    const options = await dav('OPTIONS', '/webdav/', { auth: null });
    assert.equal(options.status, 200);
    assert.equal(options.headers.get('dav'), '1,2');
    assert.match(options.headers.get('allow'), /PROPFIND/);
    // 无口令 / 错口令一律 401
    assert.equal((await dav('PROPFIND', '/webdav/', { auth: null })).status, 401);
    assert.equal((await dav('PROPFIND', '/webdav/', { token: 'wrong' })).status, 401);
    // PROPFIND 列出分组与集合
    const root = await dav('PROPFIND', '/webdav/', { headers: { Depth: '1' } });
    assert.equal(root.status, 207);
    const rootXml = await root.text();
    assert.match(rootXml, /资料库/);
    assert.match(rootXml, new RegExp(String(collection)));
    // 目录列表
    const list = await dav('PROPFIND', `/webdav/${collection}/`, { headers: { Depth: '1' } });
    assert.equal(list.status, 207);
    assert.match(await list.text(), /DAV 集合/);
    // MKCOL → PUT → GET
    assert.equal((await dav('MKCOL', `/webdav/${collection}/${item}/新目录`)).status, 201);
    assert.equal((await dav('MKCOL', `/webdav/${collection}/${item}/新目录`)).status, 405);
    const put = await dav('PUT', `/webdav/${collection}/${item}/新目录/a.txt`, { body: 'webdav payload' });
    assert.equal(put.status, 201);
    const got = await dav('GET', `/webdav/${collection}/${item}/新目录/a.txt`);
    assert.equal(got.status, 200);
    assert.equal(await got.text(), 'webdav payload');
    // Range 请求
    const ranged = await dav('GET', `/webdav/${collection}/${item}/新目录/a.txt`, { headers: { Range: 'bytes=0-5' } });
    assert.equal(ranged.status, 206);
    assert.equal(await ranged.text(), 'webdav');
    // 双击打开相关：Content-Type 必须按扩展名给，不能一律 octet-stream。
    // 系统拿到 octet-stream 会按「未知二进制」挑关联程序，是双击崩溃的主因。
    assert.match(got.headers.get('content-type') || '', /^text\/plain/);
    const head = await dav('HEAD', `/webdav/${collection}/${item}/新目录/a.txt`);
    assert.equal(head.status, 200);
    assert.match(head.headers.get('content-type') || '', /^text\/plain/);
    assert.equal(head.headers.get('content-length'), String('webdav payload'.length));
    assert.match(head.headers.get('accept-ranges') || '', /bytes/);
    // PROPFIND 的 getcontenttype 也要与 GET 一致，否则资源管理器按错误的类型派发
    const devTree = await dav('PROPFIND', `/webdav/${collection}/${item}/新目录/`, { headers: { Depth: '1' } });
    assert.match(await devTree.text(), /<D:getcontenttype>text\/plain/);
    // 读缓存：GET 之后对象应在 store/webdav-cache 留一份。
    // 客户端虚拟盘（RaiDrive/Dokan）打开 PDF 会反复随机 Range 读，缓存到本地盘能显著降低延迟。
    const cached = await readdir(join(store, 'webdav-cache')).catch(() => []);
    assert.equal(cached.filter((f) => f.endsWith('.txt')).length, 1, 'GET 后应产生 WebDAV 读缓存');
    // 同名覆盖返回 204
    assert.equal((await dav('PUT', `/webdav/${collection}/${item}/新目录/a.txt`, { body: 'webdav payload 2' })).status, 204);
    const manifest = await readManifest(collection);
    const node = manifest.items[0].tree.c.find(r => r.n === '新目录').c.find(r => r.n === 'a.txt');
    assert.equal(node.s, 'webdav payload 2'.length);
    // 对象确实落到对象库
    assert.equal((await stat(join(store, 'objects', node.k))).size, node.s);
    // 软件副产物（Office/WPS 锁文件等）可以上传成功，但不能进清单、不能推送。
    // 线上实际事故：WPS 打开文档生成的 ~$xxx.docx 被当资料入库并推送了通知。
    const lockPut = await dav('PUT', `/webdav/${collection}/${item}/新目录/~$锁文件.docx`, { body: 'lock payload' });
    assert.equal(lockPut.status, 201, '锁文件上传要成功，否则会干扰 WPS 保存');
    const afterLock = (await readManifest(collection)).items[0].tree.c.find(r => r.n === '新目录').c;
    assert.equal(afterLock.some((r) => r.n.startsWith('~$')), false, '锁文件不能出现在清单里');
    // macOS 元数据同理
    await dav('PUT', `/webdav/${collection}/${item}/新目录/._资源分支`, { body: 'x' });
    assert.equal((await readManifest(collection)).items[0].tree.c.find(r => r.n === '新目录').c
      .some((r) => r.n === '._资源分支'), false, '._ 文件不能出现在清单里');
    // DELETE 后对象被回收
    assert.equal((await dav('DELETE', `/webdav/${collection}/${item}/新目录/a.txt`)).status, 204);
    await assert.rejects(stat(join(store, 'objects', node.k)), { code: 'ENOENT' });
    assert.equal((await readManifest(collection)).items[0].tree.c.find(r => r.n === '新目录').c.length, 0);
    // 集合级操作：新建 → 改名 → 删除，都不再需要 Console
    const created = await dav('MKCOL', `/webdav/${collection}/B9 新集合`);
    assert.equal(created.status, 201);
    assert.equal((await dav('MKCOL', `/webdav/${collection}/B9 新集合`)).status, 405);
    const newItemRec = (await readManifest(collection)).items.find(b => b.name === 'B9 新集合');
    assert.equal(newItemRec.section, 'B');
    const renamed = await dav('MOVE', `/webdav/${collection}/${encodeURIComponent('B9 新集合')}`, {
      headers: { Destination: `${origin}/webdav/${collection}/${encodeURIComponent('C9 改名集合')}` },
    });
    assert.equal(renamed.status, 201, `rename => ${renamed.status} ${await renamed.text()}`);
    const afterRename = (await readManifest(collection)).items.find(b => b.name === 'C9 改名集合');
    assert.equal(afterRename.section, 'C');
    assert.equal(afterRename.tree.n, 'C9 改名集合');
    assert.equal((await dav('DELETE', `/webdav/${collection}/${encodeURIComponent('C9 改名集合')}`)).status, 204);
    assert.equal((await readManifest(collection)).items.some(b => b.name === 'C9 改名集合'), false);
    // 写入口必须落在集合内
    assert.equal((await dav('PUT', `/webdav/${collection}/loose.txt`, { body: 'x' })).status, 409);
  });

  await t.test('webdav roles: customer can only upload, visitor is read-only', async () => {
    const collection = '2035';
    const item = encodeURIComponent('角色集合');
    const cDir = encodeURIComponent('顾客目录');
    const vDir = encodeURIComponent('访客目录');
    const cNew = encodeURIComponent('顾客自建集合');
    await writeFile(join(data, collection + '.json'), JSON.stringify({ items: [
      { name: '角色集合', tree: { n: '角色集合', t: 'd', folderId: '11111111-2222-3333-4444-555555555555', c: [] } },
    ] }));
    const customerSecret = customerToken;
    const visitorSecret = visitorToken;
    const call = (method, pathname, secret, opts = {}) => fetch(origin + pathname, {
      method,
      headers: {
        Authorization: 'Basic ' + Buffer.from(`anyuser:${secret}`).toString('base64'),
        ...opts.headers,
      },
      body: opts.body,
      signal: AbortSignal.timeout(5000),
    });
    // 三种口令并存：管理员仍可全权操作
    assert.equal((await call('PROPFIND', `/webdav/${collection}/`, adminToken, { headers: { Depth: '1' } })).status, 207);
    // 顾客：能看、能建目录、能上传
    assert.equal((await call('PROPFIND', `/webdav/${collection}/`, customerSecret, { headers: { Depth: '1' } })).status, 207);
    assert.equal((await call('MKCOL', `/webdav/${collection}/${item}/${cDir}`, customerSecret)).status, 201);
    assert.equal((await call('PUT', `/webdav/${collection}/${item}/${cDir}/c.txt`, customerSecret, { body: 'from customer' })).status, 201);
    const got = await call('GET', `/webdav/${collection}/${item}/${cDir}/c.txt`, customerSecret);
    assert.equal(got.status, 200);
    assert.equal(await got.text(), 'from customer');
    // 顾客：不能覆盖已有文件（只允许新建，或给 0 字节占位补内容）
    assert.equal((await call('PUT', `/webdav/${collection}/${item}/${cDir}/c.txt`, customerSecret, { body: 'overwritten' })).status, 403);
    assert.equal(await (await call('GET', `/webdav/${collection}/${item}/${cDir}/c.txt`, customerSecret)).text(), 'from customer');
    // 顾客：不能删除、不能改名、不能建集合
    assert.equal((await call('DELETE', `/webdav/${collection}/${item}/${cDir}/c.txt`, customerSecret)).status, 403);
    assert.equal((await call('MOVE', `/webdav/${collection}/${item}/${cDir}/c.txt`, customerSecret, {
      headers: { Destination: `${origin}/webdav/${collection}/${item}/${cDir}/d.txt` },
    })).status, 403);
    assert.equal((await call('MKCOL', `/webdav/${collection}/${cNew}`, customerSecret)).status, 403);
    // 访客：只能看和下载
    assert.equal((await call('PROPFIND', `/webdav/${collection}/`, visitorSecret, { headers: { Depth: '1' } })).status, 207);
    assert.equal((await call('GET', `/webdav/${collection}/${item}/${cDir}/c.txt`, visitorSecret)).status, 200);
    assert.equal((await call('PUT', `/webdav/${collection}/${item}/v.txt`, visitorSecret, { body: 'nope' })).status, 403);
    assert.equal((await call('MKCOL', `/webdav/${collection}/${item}/${vDir}`, visitorSecret)).status, 403);
    assert.equal((await call('DELETE', `/webdav/${collection}/${item}/${cDir}/c.txt`, visitorSecret)).status, 403);
    // 错误口令仍然 401
    assert.equal((await call('PROPFIND', `/webdav/${collection}/`, 'wrong-secret', { headers: { Depth: '0' } })).status, 401);
    // 被拒绝的写操作确实没落库
    const manifest = await readManifest(collection);
    const dir = manifest.items[0].tree.c.find(r => r.n === '顾客目录');
    assert.deepEqual(dir.c.map(r => r.n), ['c.txt']);
    assert.equal(manifest.items.some(b => b.name === '顾客自建集合'), false);
  });

  await t.test('webdav concurrent PUTs keep every entry (serialized manifest writes)', async () => {
    const put = (name, body) => fetch(origin + '/webdav/2026/Shared/' + encodeURIComponent(name), {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}` },
      body,
      signal: AbortSignal.timeout(15000),
    });
    const [ra, rb] = await Promise.all([put('并发甲.txt', '甲的内容'), put('并发乙.txt', '乙的内容')]);
    assert.equal(ra.status, 201, `甲 => ${ra.status}`);
    assert.equal(rb.status, 201, `乙 => ${rb.status}`);
    const shared = (await readManifest('2026')).items.find(b => b.name === 'Shared').tree.c.map(r => r.n);
    assert.ok(shared.includes('并发甲.txt') && shared.includes('并发乙.txt'), `两个 PUT 都要留在清单里：${shared.join('、')}`);
  });

  await t.test('webdav MOVE refuses to move a folder into its own subtree', async () => {
    const mk = async (pathname) => {
      const made = await fetch(origin + pathname, { method: 'MKCOL', headers: { Authorization: `Bearer ${adminToken}` }, signal: AbortSignal.timeout(10000) });
      assert.equal(made.status, 201, `MKCOL ${pathname} => ${made.status}`);
    };
    await mk('/webdav/2026/Shared/自环目录');
    await mk('/webdav/2026/Shared/自环目录/内部');
    const moved = await fetch(origin + '/webdav/2026/Shared/' + encodeURIComponent('自环目录'), {
      method: 'MOVE',
      headers: { Authorization: `Bearer ${adminToken}`, Destination: origin + '/webdav/2026/Shared/' + encodeURIComponent('自环目录') + '/' + encodeURIComponent('内部') + '/' + encodeURIComponent('挪走') },
      signal: AbortSignal.timeout(10000),
    });
    assert.equal(moved.status, 409);
    const shared = (await readManifest('2026')).items.find(b => b.name === 'Shared').tree;
    const dir = shared.c.find(r => r.n === '自环目录');
    assert.ok(dir, '目录仍要在清单里');
    assert.ok(dir.c.some(r => r.n === '内部'), '子目录仍要在清单里');
  });

  await t.test('matrix: 200 with rows and subgroup children (rename regression guard)', async () => {
    // 这条盯的是一次真实事故：把 const m 改名成 manifest 时，matrix 末尾的
    // m.schema / m.collection 漏改，接口直接 500。此前 matrix 没有任何测试覆盖。
    const collection = '2038';
    const ctx = (name) => ({ t: 'd', n: name, c: [
      { t: 'f', n: `${name}试卷.pdf`, s: 4, h: 'a'.repeat(64), k: `aa/${'a'.repeat(64)}.pdf`, e: '.pdf', w: '2026-11-30' },
      { t: 'f', n: `${name}答案.pdf`, s: 4, h: 'b'.repeat(64), k: `bb/${'b'.repeat(64)}.pdf`, e: '.pdf', w: '2026-11-30' },
    ] });
    await writeFile(join(data, collection + '.json'), JSON.stringify({
      schema: 'tree2/1', collection, title: '矩阵测试',
      items: [
        // 普通集合：两科试卷+答案齐
        { name: 'L1 普通考试', section: 'L', type: '考试', tree: { n: 'L1 普通考试', t: 'd', folderId: 'box1', c: [
          { t: 'f', n: '语文试卷.pdf', s: 4, h: 'c'.repeat(64), k: `cc/${'c'.repeat(64)}.pdf`, e: '.pdf', w: '2026-11-30' },
          { t: 'f', n: '语文答案.pdf', s: 4, h: 'd'.repeat(64), k: `dd/${'d'.repeat(64)}.pdf`, e: '.pdf', w: '2026-11-30' },
        ] } },
        // 合集型：根目录只有说明文件，内容在各子组里 → 应拆出 children
        // 子组名不能用纯学科（数学/英语 会被 isSubjectDir 判为分科目录，本来就该不拆）
        { name: '某省9场联考', section: 'L', type: '合集', tree: { n: '某省9场联考', t: 'd', folderId: 'box2', c: [
          { t: 'f', n: '清单.md', s: 2, h: 'e'.repeat(64), k: `ee/${'e'.repeat(64)}.md`, e: '.md', w: '2026-11-30' },
          ctx('杭州一模'), ctx('温州一模'),
        ] } },
      ],
    }));

    const res = await api(`collections/${collection}/matrix`);
    assert.equal(res.status, 200, 'matrix 不能 500');
    assert.equal(res.body.collection, collection, '响应要带上 collection');
    assert.equal(res.body.schema, 'tree2/1', '响应要带上 schema');
    assert.equal(res.body.rows.length, 2);

    const plain = res.body.rows.find((r) => r.name === 'L1 普通考试');
    assert.ok(plain.cells.length > 0, '每行要有学科格子');
    assert.equal(plain.children, undefined, '普通集合不拆子行');

    const coll = res.body.rows.find((r) => r.name === '某省9场联考');
    assert.equal(coll.children.length, 2, '合集型要拆出子组');
    assert.deepEqual(new Set(coll.children.map((c) => c.name)), new Set(['杭州一模', '温州一模']));
    // 子组目录名里没有学科（「杭州一模」），文件也不含学科名 → 无法判断齐全，done 应为 false。
    // 这条同时锁住「不会因为算不出学科就误判成齐全」。
    assert.ok(coll.children.every((c) => c.done === false), '学科不明的子组不应判为 done');
  });

  await t.test('lazy catalogue: index, per-item subtree and online flags', async () => {
    const collection = '2033';
    const hash = 'c'.repeat(64);
    const key = `cc/${hash}.pdf`;
    await writeFile(join(data, collection + '.json'), JSON.stringify({ items: [
      { name: '懒加载集合', section: 'L', type: '考试', tree: { n: '懒加载集合', t: 'd', folderId: '88888888-4444-4444-4444-444444444444', c: [
        // w 必须是「最近 8 天内」：index 的 recent 只收 freshCutoff 之后的文件。
        // 原来写死 2026-11-26，测试跟着系统日期走，过了 12-04 就必挂。
        { t: 'd', n: '卷子', c: [{ t: 'f', n: '在线卷.pdf', s: 8, h: hash, k: key, e: '.pdf', w: today() }] },
      ] } },
    ] }));
    await mkdir(join(store, 'objects', 'cc'), { recursive: true });
    await writeFile(join(store, 'objects', 'cc', hash + '.pdf'), 'pdfbytes');
    const index = await api(`collections/${collection}/index`);
    assert.equal(index.status, 200);
    assert.equal(index.body.items[0].name, '懒加载集合');
    assert.equal(index.body.items[0].online, 1);
    assert.equal(index.body.items[0].tree.c, undefined, '索引里不带子树');
    assert.equal(index.body.totals.online, 1);
    assert.equal(index.body.recent.length, 1);
    assert.equal(index.body.recent[0].o, 1);
    const fid = index.body.items[0].folderId;
    const itemRes = await api(`collections/${collection}/items/${fid}`);
    assert.equal(itemRes.status, 200);
    const files = itemRes.body.tree.c[0].c;
    assert.equal(files[0].o, 1, '子树节点要带在线标记');
    const again = await fetch(origin + `/api/tree2/collections/${collection}/items/${fid}`, {
      headers: { 'If-None-Match': itemRes.headers.get('etag') },
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(again.status, 304);
    const full = await api(`collections/${collection}`);
    assert.equal(full.body.items[0].tree.c[0].c[0].o, 1, '整份清单也带在线标记');
  });

  await t.test('subgroups: expand=subgroups flattens a collection, old expand=scenes is gone', async () => {
    const collection = '2037';
    // 合集型集合：根目录只有说明文件，内容全在 3 个子组里
    const sub = (name, fileName) => ({ t: 'd', n: name, folderId: `1111-${name}`, c: [
      { t: 'f', n: fileName, s: 4, h: 'e'.repeat(64), k: `ee/${'e'.repeat(64)}.pdf`, e: '.pdf', w: '2026-11-30' },
    ] });
    await writeFile(join(data, collection + '.json'), JSON.stringify({
      collection, title: '子组测试',
      items: [{ name: '某省11月联考', section: 'L', type: '合集', tree: { n: '某省11月联考', t: 'd', folderId: '2222', c: [
        { t: 'f', n: '清单.md', s: 2, h: 'f'.repeat(64), k: `ff/${'f'.repeat(64)}.md`, e: '.md', w: '2026-11-30' },
        sub('甲市一模', '数学.pdf'), sub('乙市一模', '语文.pdf'), sub('丙市一模', '英语.pdf'),
      ] } }],
    }));

    // 默认不摊平：网页左树要的大文件夹形态
    const flat = await api(`collections/${collection}/index`);
    assert.equal(flat.status, 200);
    assert.equal(flat.body.items.length, 1, '不传参数时保留大文件夹');
    assert.equal(flat.body.items[0].name, '某省11月联考');

    // expand=subgroups 摊平成 3 条，每条带 parentName
    const expanded = await api(`collections/${collection}/index?expand=subgroups`);
    assert.equal(expanded.status, 200);
    assert.equal(expanded.body.items.length, 3, '子组各算一条');
    assert.deepEqual(expanded.body.items.map((b) => b.name).sort(), ['丙市一模', '乙市一模', '甲市一模']);
    for (const b of expanded.body.items) {
      assert.equal(b.parentName, '某省11月联考', '子组要知道自己属于哪个合集');
      assert.equal(b.files, 1);
    }

    // 旧参数名已移除（不保留兼容别名）
    const legacy = await api(`collections/${collection}/index?expand=scenes`);
    assert.equal(legacy.status, 200);
    assert.equal(legacy.body.items.length, 1, 'expand=scenes 不再生效');
  });

  await t.test('server search: pinyin chain, pruning, online flag, empty q, unknown collection', async () => {
    const collection = '2035';
    const hash = 'd'.repeat(64);
    const key = `dd/${hash}.pdf`;
    await writeFile(join(data, collection + '.json'), JSON.stringify({ items: [
      { name: 'F1 福州一检', section: 'F', type: '质检', tree: { n: 'F1 福州一检', t: 'd', p: 'fzyj', c: [
        { t: 'd', n: '数学', p: 'sx', c: [
          { t: 'f', n: '数学试卷.pdf', s: 8, h: hash, k: key, e: '.pdf', p: 'sj' },
          { t: 'f', n: '数学答案.pdf', s: 4, h: 'e'.repeat(64), k: 'ee/' + 'e'.repeat(64) + '.pdf', e: '.pdf', p: 'da' },
        ] },
      ] } },
      { name: 'G1 省质检', section: 'G', type: '质检', tree: { n: 'G1 省质检', t: 'd', p: 'szj', c: [
        { t: 'f', n: '语文卷.pdf', s: 6, h: 'f'.repeat(64), k: 'ff/' + 'f'.repeat(64) + '.pdf', e: '.pdf', p: 'ywj' },
      ] } },
    ] }));
    await mkdir(join(store, 'objects', 'dd'), { recursive: true });
    await writeFile(join(store, 'objects', 'dd', hash + '.pdf'), 'pdfbytes');
    // 在线标记走 objectKeysCached（10s TTL，早前用例已把缓存捂热）——等缓存过期才能看到刚落盘的对象
    await new Promise(r => setTimeout(r, 10100));

    // 拼音链命中：集合+目录+文件首字母连起来搜
    const chain = await api(`search/${collection}?q=${encodeURIComponent('fzyjsxda')}`);
    assert.equal(chain.status, 200);
    assert.equal(chain.body.total, 1, '全链拼音只命中数学答案');
    const dir = chain.body.items[0].tree.c[0];
    assert.equal(dir.n, '数学', '只保留命中文件所在的目录');
    assert.equal(dir.c[0].n, '数学答案.pdf');
    assert.equal(dir.c[0].o, 0, '不在对象库里的文件不标在线');

    // 集合拼音命中：没命中的集合不出现在结果里，在库文件要标在线
    const wide = await api(`search/${collection}?q=fzyj`);
    assert.equal(wide.body.total, 2);
    assert.equal(wide.body.items[0].tree.c[0].c.find(f => f.n === '数学试卷.pdf').o, 1, '在库文件要标在线');
    assert.equal(wide.body.items.some(b => b.name === 'G1 省质检'), false, '没命中的集合不出现在结果里');

    // 中文文件名命中
    const cn = await api(`search/${collection}?q=${encodeURIComponent('语文')}`);
    assert.equal(cn.body.total, 1);
    assert.equal(cn.body.items[0].name, 'G1 省质检');

    // 空词 400；不存在的分组 404
    assert.equal((await api(`search/${collection}?q=`)).status, 400);
    assert.equal((await api('search/9999?q=a')).status, 404);
  });

  await t.test('favorites resolve: keys across items without full manifests', async () => {
    const collection = '2036';
    const key1 = '11/' + '1'.repeat(64) + '.pdf';
    const key2 = '22/' + '2'.repeat(64) + '.pdf';
    await writeFile(join(data, collection + '.json'), JSON.stringify({ items: [
      { name: '甲集合', tree: { n: '甲集合', t: 'd', c: [
        { t: 'd', n: '子目录', c: [{ t: 'f', n: '甲卷.pdf', s: 9, k: key1, e: '.pdf', w: '2026-11-30' }] },
      ] } },
      { name: '乙集合', tree: { n: '乙集合', t: 'd', c: [{ t: 'f', n: '乙卷.pdf', s: 3, k: key2, e: '.pdf' }] } },
    ] }));
    const ghost = '99/' + '9'.repeat(64) + '.pdf';
    const res = await api('favorites', { method: 'POST', body: { keys: [key1, key2, ghost] } });
    assert.equal(res.status, 200);
    const a = res.body.found.find(f => f.k === key1);
    assert.equal(a.collection, collection);
    assert.equal(a.path, '甲集合/子目录', '路径 = 集合名 + 子目录链');
    assert.equal(a.n, '甲卷.pdf');
    assert.equal(a.s, 9);
    assert.equal(a.w, '2026-11-30');
    assert.equal(a.o, 0, '对象不在库里不标在线');
    assert.equal(res.body.found.find(f => f.k === key2).path, '乙集合');
    assert.deepEqual(res.body.missing, [ghost], '查不到的 key 原样回报');
    // 空键 400
    assert.equal((await api('favorites', { method: 'POST', body: { keys: [] } })).status, 400);
  });

  await t.test('non-numeric collection id works end to end', async () => {
    const id = '2026高考';
    await writeFile(join(data, id + '.json'), JSON.stringify({ schema: 'tree2/1', collection: id, title: '2026 高考', totals: { items: 0, files: 0, bytes: 0, online: 0 }, kinds: {}, sections: {}, items: [] }));
    const index = await api(`collections/${encodeURIComponent(id)}/index`);
    assert.equal(index.status, 200);
    assert.equal(index.body.title, '2026 高考');
    assert.deepEqual(index.body.items, []);
    const full = await api(`collections/${encodeURIComponent(id)}`);
    assert.equal(full.status, 200);
    assert.equal(full.body.collection, id);
    // keyMetaMap 反查：非年份清单里的文件要能被找到（落地页标题取清单名而不是哈希文件名）
    const gk = 'ab/' + 'ab'.repeat(32) + '.pdf';
    await mkdir(join(store, 'objects', 'ab'), { recursive: true });
    await writeFile(join(store, 'objects', ...gk.split('/')), 'pdf');
    await writeFile(join(data, id + '.json'), JSON.stringify({ schema: 'tree2/1', collection: id, title: '2026 高考', totals: { items: 1, files: 1, bytes: 3, online: 0 }, kinds: {}, sections: {}, items: [
      { name: '高考真题', tree: { n: '高考真题', t: 'd', c: [{ t: 'f', n: '高考真题.pdf', s: 3, k: gk, e: '.pdf' }] } },
    ] }));
    const created2 = await api('shortlink', { method: 'POST', body: { collection: id, key: gk } });
    assert.equal(created2.status, 200, JSON.stringify(created2.body));
    // 打开 /s/{key} 落地页：标题应来自 keyMetaMap 反查到的清单名
    const landing = await fetch(origin + '/s/' + gk, { signal: AbortSignal.timeout(5000) });
    assert.equal(landing.status, 200);
    const landingHtml = await landing.text();
    assert.match(landingHtml, /高考真题\.pdf/, '非年份清单的 key 也要能反查到显示名');
  });

  await t.test('short link requires the pin and throttles guessing', async () => {
    const collection = '2034';
    const entry = { t: 'f', n: 'short.pdf', k: file.key, s: file.bytes.length };
    await writeFile(join(data, collection + '.json'), JSON.stringify({ items: [
      { name: '短链集合', tree: { n: '短链集合', t: 'd', c: [entry] } },
    ] }));
    // 对象要真实存在，创建短链时会 stat
    await mkdir(join(store, 'objects', file.key.split('/')[0]), { recursive: true });
    await writeFile(join(store, 'objects', ...file.key.split('/')), file.bytes);
    const created = await api('shortlink', { method: 'POST', body: { collection, key: file.key, name: 'short.pdf' } });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const { code, pin, url } = created.body;
    assert.match(code, /^[0-9a-z]{4}$/);
    assert.match(pin, /^[0-9a-z]{4}$/);
    assert.match(url, /\/s\/[0-9a-z]{4}$/);
    // 同一文件再次创建复用短码，不会每次点都发新的
    const again = await api('shortlink', { method: 'POST', body: { collection, key: file.key, name: 'short.pdf' } });
    assert.equal(again.body.code, code);
    assert.equal(again.body.reused, true);
    const open = pathname => fetch(origin + pathname, { signal: AbortSignal.timeout(5000) });
    // 不带 pin：给落地页，不泄露文件
    const locked = await open(`/s/${code}`);
    assert.equal(locked.status, 200);
    assert.match(await locked.text(), /提取码/);
    // 正确 pin：给出真实分享页
    const opened = await open(`/s/${code}?pin=${pin}`);
    assert.equal(opened.status, 200);
    assert.match(await opened.text(), /short\.pdf/);
    // 错误 pin 只给提示，不给文件
    const wrong = await open(`/s/${code}?pin=zzzz`);
    assert.equal(wrong.status, 200);
    assert.doesNotMatch(await wrong.text(), /short\.pdf/);
    // 连续输错触发限流
    let throttled = null;
    for (let i = 0; i < 6; i++) {
      const attempt = await open(`/s/${code}?pin=zzzz`);
      if (attempt.status === 429) { throttled = attempt; break; }
    }
    assert.ok(throttled, '连续输错应触发限流');
    assert.ok(Number(throttled.headers.get('retry-after')) > 0);
    // 不存在的短码：不带 pin 只给落地页（不泄露存在性），带 pin 才回 404
    assert.equal((await open('/s/zzzz')).status, 200);
    assert.equal((await open('/s/zzzz?pin=1234')).status, 404);
    // 吊销后失效（换一个客户端来源，避开上面的锁定）
    const list = await api('shortlink');
    assert.equal(list.status, 200);
    assert.ok(list.body.items.some(row => row.code === code));
    assert.equal((await api(`shortlink/${code}`, { method: 'DELETE' })).status, 200);
    const gone = await fetch(origin + `/s/${code}?pin=${pin}`, { signal: AbortSignal.timeout(5000) });
    assert.ok([404, 403, 429].includes(gone.status), `吊销后 => ${gone.status}`);
  });

  await t.test('site config endpoint serves ICP from environment', async () => {
    const response = await fetch(origin + '/api/tree2/site', { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).icp, '闽ICP备00000000号-1');
  });

  await t.test('totals.batches 不再被维护（旧字段彻底退场）', async () => {
    // 背景：`batches` 是 batch→item 改名前的旧字段名，改名后没有任何实现维护它，
    // 历史清单里残留的值永远是旧的（2026-12-08 实测停在 21，实际 23 条），
    // 曾骗过 eea-bot 的状态抬头显示「21 场」。
    //
    // 决定：**不再往清单里写这个字段**，条目数以 items 数组为准。
    // 这条测试同时守住两件事：写盘后会清掉残留值；条目数请直接数 items。
    const collection = '2043';
    await writeFile(join(data, collection + '.json'), JSON.stringify({
      schema: 'tree2/2', collection, title: '计数测试',
      sections: {}, items: [],
      // 故意塞一个历史残留值，模拟线上老清单
      totals: { batches: 999 },
    }));
    const read = async () => JSON.parse(await readFile(join(data, collection + '.json'), 'utf8'));

    for (const name of ['A1甲', 'A2乙', 'B1丙']) {
      const r = await api('items', { method: 'POST', body: { collection, name } });
      assert.equal(r.body.created, true);
    }
    const after = await read();
    assert.equal(after.items.length, 3, '条目数看 items.length');
    assert.equal(after.totals.batches, undefined, '残留的 batches 应被清掉，不再写回');

    const del = await api('remove', { method: 'POST', body: { collection, path: 'A2乙' } });
    assert.equal(del.status, 200);
    const final = await read();
    assert.equal(final.items.length, 2, '删 1 条后 items.length 应为 2');
    assert.equal(final.totals.batches, undefined, '删条目后也不应写回 batches');
  });

  await t.test('POST /section creates a section definition in the manifest', async () => {
    const collection = '2039';
    // 直接写一份最小清单：section 接口只认已存在的清单（与 POST /items 一样，不负责建库）
    await writeFile(join(data, collection + '.json'), JSON.stringify({
      schema: 'tree2/2', collection, title: '板块测试',
      sections: {}, items: [],
    }));
    // 建板块定义
    const created = await api('section', { method: 'POST', body: { collection, key: 'I', name: '十二月 · 期末', note: '期末季' } });
    assert.equal(created.status, 200);
    assert.equal(created.body.ok, true);
    assert.equal(created.body.created, true);
    assert.equal(created.body.key, 'I');
    // 清单里应出现 sections.I
    const manifest = await readManifest(collection);
    assert.equal(manifest.sections.I.name, '十二月 · 期末');
    assert.equal(manifest.sections.I.note, '期末季');
    // 幂等：重复建同一 key 返回 created:false，不报错
    const again = await api('section', { method: 'POST', body: { collection, key: 'I', name: '改名字' } });
    assert.equal(again.status, 200);
    assert.equal(again.body.created, false);
    // 已存在的 key 不覆盖原定义
    const manifest2 = await readManifest(collection);
    assert.equal(manifest2.sections.I.name, '十二月 · 期末', '已存在的板块不应被覆盖');
    // 新建另一个 key 追加
    const second = await api('section', { method: 'POST', body: { collection, key: 'J', name: '一月 · 期末' } });
    assert.equal(second.body.created, true);
    assert.equal((await readManifest(collection)).sections.J.name, '一月 · 期末');
    // 校验失败：空 key / 过长 key / 空 name
    const bad1 = await api('section', { method: 'POST', body: { collection, key: '', name: 'x' } });
    assert.equal(bad1.status, 400);
    const bad2 = await api('section', { method: 'POST', body: { collection, key: 'a'.repeat(17), name: 'x' } });
    assert.equal(bad2.status, 400);
    const bad3 = await api('section', { method: 'POST', body: { collection, key: 'K', name: '' } });
    assert.equal(bad3.status, 400);
    // 清单不存在：404
    const missing = await api('section', { method: 'POST', body: { collection: '2050', key: 'A', name: 'x' } });
    assert.equal(missing.status, 404);
  });

  await t.test('分片上传：part → commit 落库写清单，秒传命中 reused:true', async () => {
    const collection = '2041';
    await writeFile(join(data, collection + '.json'), JSON.stringify({
      schema: 'tree2/2', collection, title: '分片上传测试', sections: {}, items: [],
    }));

    const bytes = Buffer.from('tree2 chunked upload fixture ' + Date.now());
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const key = `${sha256.slice(0, 2)}/${sha256}.txt`;
    const uploadId = createHash('md5').update(sha256 + 'part-test').digest('hex');

    // ① 秒传探测：还没入库
    const before = await api(`files/${collection}?h=${sha256}&ext=.txt`);
    assert.equal(before.status, 200);
    assert.equal(before.body.exists, false);

    // ② 传分片（单片）
    const put = await part({ key, bytes, uploadId, sha256 }, { collection, parts: 1 });
    assert.equal(put.status, 200, `part => ${put.status} ${JSON.stringify(put.body)}`);
    assert.equal(put.body.ok, true);
    assert.equal(put.body.received, bytes.length);

    // ③ commit：合并 + 校验 + 写清单
    const done = await commit({ key, sha256, bytes, uploadId }, {
      collection, name: '甲卷.pdf', folder: ['Z1上传自检', '答案（含解析）'], parts: 1,
    });
    assert.equal(done.status, 200, `commit => ${done.status} ${JSON.stringify(done.body)}`);
    assert.equal(done.body.ok, true);
    assert.equal(done.body.reused, false);
    assert.equal(done.body.key, key);

    // ④ 清单里应出现 条目 → 子目录 → 文件
    const manifest = await readManifest(collection);
    const item = manifest.items.find((b) => b.name === 'Z1上传自检');
    assert.ok(item, '应新建条目');
    const sub = (item.tree.c || []).find((c) => c.t === 'd' && c.n === '答案（含解析）');
    assert.ok(sub, '应新建子目录');
    const node = (sub.c || []).find((c) => c.t === 'f' && c.n === '甲卷.pdf');
    assert.ok(node, '文件应挂在子目录下');
    assert.equal(node.k, key);
    assert.equal(node.h, sha256);
    assert.equal(node.s, bytes.length);

    // ⑤ 再探测：应命中
    const after = await api(`files/${collection}?h=${sha256}&ext=.txt`);
    assert.equal(after.body.exists, true);
    assert.equal(after.body.key, key);

    // ⑥ 秒传：同 key 再 commit 一次（不传分片），reused 必须为 true
    const again = await commit({ key, sha256, bytes, uploadId }, {
      collection, name: '甲卷（副本）.pdf', folder: ['Z1上传自检'], parts: 1,
    });
    assert.equal(again.status, 200);
    assert.equal(again.body.reused, true, '对象已在库时应走秒传');

    // ⑦ 校验：sha256 与 key 不一致 → 400
    const badKey = `00/${'0'.repeat(64)}.txt`;
    const mismatch = await api(`files/${collection}/commit`, {
      method: 'POST', body: { name: 'x.txt', folder: ['A'], key: badKey, sha256, size: 1, parts: 1 },
    });
    assert.equal(mismatch.status, 400);

    // ⑧ 校验：folder 为空 → 400
    const noFolder = await api(`files/${collection}/commit`, {
      method: 'POST', body: { name: 'x.txt', folder: [], key, sha256, size: 1, parts: 1 },
    });
    assert.equal(noFolder.status, 400);
  });

  await t.test('分片上传：缺片时 commit 报 409 而不是静默成功', async () => {
    const collection = '2042';
    await writeFile(join(data, collection + '.json'), JSON.stringify({
      schema: 'tree2/2', collection, title: '缺片测试', sections: {}, items: [],
    }));
    const bytes = Buffer.from('missing part fixture');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const key = `${sha256.slice(0, 2)}/${sha256}.txt`;
    const uploadId = createHash('md5').update(sha256 + 'missing').digest('hex');
    // 只传第 0 片，却声明 2 片
    const firstPart = await api(`files/${collection}/part?k=${encodeURIComponent(key)}&i=0&n=2&uploadId=${uploadId}`,
      { method: 'PUT', body: bytes });
    assert.equal(firstPart.status, 200);
    const done = await api(`files/${collection}/commit`, {
      method: 'POST', body: { name: 'z.txt', folder: ['B'], key, sha256, size: bytes.length, parts: 2, uploadId },
    });
    assert.equal(done.status, 409, `缺片应 409，实际 ${done.status}`);
  });

  await t.test('移动到已有同名文件的目录应 409，不能静默覆盖', async () => {
    // 踩过的坑：集合内 move 的文件级冲突检测曾写死成 conflicts:[]，
    // apply() 里 `output.c = [...retained, ...incoming]` 直接把旧的同名文件挤掉，
    // 静默丢数据。上传侧的「同名覆盖」是重新上传同一份的正常语义，
    // 但移动不该覆盖，必须报冲突。
    const collection = '2044';
    const entry = (name, content) => ({ t: 'f', n: name, k: file.key, s: content });
    const folder = (n, c) => ({ t: 'd', n, c });
    await writeFile(join(data, collection + '.json'), JSON.stringify({ items: [
      {
        name: 'I1自检', tree: folder('I1自检', [
          entry('甲卷.pdf', 100),
          folder('目标', [entry('甲卷.pdf', 999)]),
        ]),
      },
    ] }));

    const op = { action: 'move', kind: 'f', source: ['I1自检', '甲卷.pdf'], destination: ['I1自检', '目标'] };

    // 预览阶段就应该报冲突
    const preview = await api('arrange', { method: 'POST', body: { collection, ...op } });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.conflictCount, 1, '应检出 1 个文件级冲突');
    assert.deepEqual(preview.body.conflicts, ['甲卷.pdf']);

    // 带着 revision 提交时被 apply() 拦成 409
    const applied = await api('arrange', {
      method: 'POST', body: { collection, ...op, revision: preview.body.revision },
    });
    assert.equal(applied.status, 409, `同名文件应 409，实际 ${applied.status}`);

    // 关键：目标目录里那份文件没被覆盖，源文件也还在
    const manifest = await readManifest(collection);
    const item = manifest.items.find(b => b.name === 'I1自检');
    const srcFile = (item.tree.c || []).find(c => c.t === 'f' && c.n === '甲卷.pdf');
    const tgt = (item.tree.c || []).find(c => c.t === 'd' && c.n === '目标');
    const tgtFile = (tgt.c || []).find(c => c.t === 'f' && c.n === '甲卷.pdf');
    assert.ok(srcFile, '源文件应还在原位置');
    assert.equal(tgtFile.s, 999, '目标那份不应被覆盖');
  });

  await t.test('whole item can be merged into another item', async () => {
    const collection = '2032';
    const entry = name => ({ t: 'f', n: name, k: file.key, s: file.bytes.length });
    const folder = (n, c) => ({ t: 'd', n, c });
    await writeFile(join(data, collection + '.json'), JSON.stringify({ items: [
      { name: '待并入集合', tree: folder('待并入集合', [entry('甲.txt'), folder('答案', [entry('乙.txt')])]) },
      { name: '接收集合', tree: folder('接收集合', [folder('归档', [])]) },
    ] }));
    const arrange = async operation => {
      const preview = await api('arrange', { method: 'POST', body: { collection, ...operation } });
      assert.equal(preview.status, 200, `preview ${JSON.stringify(operation)} => ${preview.status} ${JSON.stringify(preview.body)}`);
      const applied = await api('arrange', { method: 'POST', body: { collection, ...operation, revision: preview.body.revision } });
      assert.equal(applied.status, 200);
      return preview.body;
    };
    // 目标目录已存在
    const first = await arrange({ action: 'move', kind: 'd', source: ['待并入集合'], destination: ['接收集合', '归档'] });
    assert.equal(first.crossBatch, true);
    assert.equal(first.movedEntries, 2);
    assert.equal(first.movedFiles, 2);
    assert.equal(first.foldersRemoved, 1);
    const manifest = await readManifest(collection);
    assert.deepEqual(manifest.items.map(b => b.name), ['接收集合']);
    assert.deepEqual(manifest.items[0].tree.c.find(r => r.n === '归档').c.map(r => r.n), ['答案', '甲.txt']);
    assert.equal(manifest.totals.files, 2);
    assert.equal(manifest.totals.bytes, 2 * file.bytes.length);
    // 目标目录不存在时自动创建
    await writeFile(join(data, collection + '.json'), JSON.stringify({ items: [
      { name: '待并入集合', tree: folder('待并入集合', [entry('丙.txt')]) },
      { name: '接收集合', tree: folder('接收集合', []) },
    ] }));
    const second = await arrange({ action: 'move', kind: 'd', source: ['待并入集合'], destination: ['接收集合', '新归档'] });
    assert.equal(second.foldersCreated, 1);
    assert.deepEqual((await readManifest(collection)).items[0].tree.c.find(r => r.n === '新归档').c.map(r => r.n), ['丙.txt']);
    // 拒绝不安全的整个并入
    await writeFile(join(data, collection + '.json'), JSON.stringify({ items: [
      { name: '待并入集合', tree: folder('待并入集合', [entry('甲.txt')]) },
      { name: '接收集合', tree: folder('接收集合', [folder('归档', [entry('甲.txt')])]) },
      item('空集合'),
    ] }));
    const conflict = await api('arrange', { method: 'POST', body: { collection, action: 'move', kind: 'd', source: ['待并入集合'], destination: ['接收集合', '归档'] } });
    assert.equal(conflict.body.conflictCount, 1);
    assert.deepEqual(conflict.body.conflicts, ['甲.txt']);
    for (const destination of [['待并入集合', '归档'], ['接收集合'], ['不存在', '归档']]) {
      const rejected = await api('arrange', { method: 'POST', body: { collection, action: 'move', kind: 'd', source: ['待并入集合'], destination } });
      assert.ok(rejected.status === 400 || rejected.status === 404, `${destination.join('/')} => ${rejected.status}`);
    }
    const empty = await api('arrange', { method: 'POST', body: { collection, action: 'move', kind: 'd', source: ['空集合'], destination: ['接收集合', '归档'] } });
    assert.equal(empty.status, 400);
  });

  await t.test('webdav: a configured Basic username is required (TREE2_CUSTOMER_USER)', async () => {
    await stop();
    await start({ TREE2_CUSTOMER_USER: 'alice' });
    const basic = (user) => `Basic ${Buffer.from(`${user}:${customerToken}`).toString('base64')}`;
    const url = origin + '/webdav/2026/Shared/用户名测试.txt';
    const wrong = await fetch(url, { method: 'PUT', headers: { Authorization: basic('anyuser') }, body: 'x', signal: AbortSignal.timeout(10000) });
    assert.equal(wrong.status, 401, '错用户名要 401');
    const right = await fetch(url, { method: 'PUT', headers: { Authorization: basic('alice') }, body: 'x', signal: AbortSignal.timeout(10000) });
    assert.equal(right.status, 201, '对用户名要放行');
    const bearer = await fetch(url, { method: 'PUT', headers: { Authorization: `Bearer ${adminToken}` }, body: 'y', signal: AbortSignal.timeout(10000) });
    assert.equal(bearer.status, 204, 'Bearer 管理员不受用户名配置影响');
  });

  // uplog 是服务器和本机镜像之间的唯一事件渠道。2026-12-07 实测生产 uplog 里有三套字段名
  // （collection 12 条 / group 15 条 / season 6 条）和两个孤儿类型（batch、stage-rename），
  // 本地 pull 只认其中一种，另外那批事件被静默丢掉。这些用例把契约钉住——
  // 注释里的约定靠不住，只有测试能拦住下一次手写事件对象。
  await t.test('uplog: every event the server writes uses the collection field only', async () => {
    const collection = '2038';
    const up = fixture('uplog contract');
    const manifest = () => readFile(join(data, collection + '.json'), 'utf8').then(JSON.parse);
    await writeFile(join(data, collection + '.json'), JSON.stringify({ collection, items: [
      { name: '原集合', section: 'A', tree: { n: '原集合', t: 'd', folderId: 'aaaa', c: [] } },
      { name: '目标集合', section: 'A', tree: { n: '目标集合', t: 'd', folderId: 'bbbb', c: [] } },
    ] }));
    const readUplog = async () => JSON.parse(await readFile(join(shares, 'uplog.json'), 'utf8'));

    // ① 站内上传已随 a580c0e 移除（上传只走 WebDAV），所以 upload 事件由下面的 WebDAV PUT 覆盖。

    // ② WebDAV 上传 + 建目录 + 改名 + 删除
    const dav = (p) => `${origin}/webdav/${collection}/${p}`;
    // Destination 头只能是 ByteString：中文必须百分号编码，否则 fetch 直接抛 TypeError
    const davDest = (p) => `${origin}/webdav/${collection}/${p.split('/').map(encodeURIComponent).join('/')}`;
    const davAuth = { Authorization: `Bearer ${adminToken}` };
    const put = await fetch(dav('原集合/webdav卷.pdf'), { method: 'PUT', headers: davAuth, body: 'dav', signal: AbortSignal.timeout(10000) });
    assert.ok(put.status === 201 || put.status === 204, `PUT => ${put.status}`);
    const mk = await fetch(dav('原集合/新建页'), { method: 'MKCOL', headers: davAuth, signal: AbortSignal.timeout(10000) });
    assert.equal(mk.status, 201);
    const move = await fetch(dav('原集合/新建页'), {
      method: 'MOVE', headers: { ...davAuth, Destination: davDest('原集合/改名页') }, signal: AbortSignal.timeout(10000),
    });
    assert.equal(move.status, 201);
    const del = await fetch(dav('原集合/webdav卷.pdf'), { method: 'DELETE', headers: davAuth, signal: AbortSignal.timeout(10000) });
    assert.equal(del.status, 204);

    // ③ 站内改名与删除（POST /rename、POST /remove）——path 是 / 分隔的字符串
    const renamed = await api('rename', { method: 'POST', body: { collection, path: '原集合', newName: '改过的集合' } });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
    const afterRename = await manifest();
    assert.equal(afterRename.items[0].name, '改过的集合');
    const removed = await api('remove', { method: 'POST', body: { collection, path: '改过的集合/改名页' } });
    assert.equal(removed.status, 200, JSON.stringify(removed.body));

    const list = await readUplog();
    assert.ok(list.length >= 8, `uplog 事件太少：${list.length}`);
    // uplog 是全服务共用的，前面的用例也往里写过：只校验「每条都合规」，不假定只有本条资料库
    for (const e of list) {
      assert.equal(e.group, undefined, `事件里还有 group 字段：${JSON.stringify(e)}`);
      assert.equal(e.season, undefined, `事件里还有 season 字段：${JSON.stringify(e)}`);
      assert.ok(typeof e.collection === 'string' && e.collection.length > 0, `事件缺 collection：${JSON.stringify(e)}`);
      assert.equal(typeof e.at, 'string');
      assert.ok(!Number.isNaN(Date.parse(e.at)), `at 不是时间戳：${JSON.stringify(e)}`);
      assert.ok(!/^(batch|stage-rename|remove|rename|move|mkdir)$/.test(e.type), `事件类型是旧的孤儿值：${e.type}`);
    }
    // 本次用例产生的这几条必须真的在（否则上面的循环可能只是没覆盖到我们的写点）
    const mine = list.filter((e) => e.collection === collection);
    const types = new Set(mine.map((e) => e.type));
    for (const want of ['upload', 'page', 'dir-move', 'file-remove', 'item-move']) {
      assert.ok(types.has(want), `uplog 里没有 ${want} 事件，产事件的地方没有被覆盖：${[...types].join(', ')}`);
    }
    // 删除整条集合应当记成 item-remove（不是笼统的 remove）
    const del2 = await api('remove', { method: 'POST', body: { collection, path: '改过的集合' } });
    assert.equal(del2.status, 200, JSON.stringify(del2.body));
    const kinds = (await readUplog()).map((e) => e.type);
    assert.ok(kinds.includes('item-remove'), `删除整条条目应记 item-remove：${kinds.join(', ')}`);
  });

  await t.test('uplog: contract rejects unknown types and fills collection/at itself', async () => {
    const { makeEvent, normalizeEvent, eventFingerprint, EVENT_TYPES } = await import(pathToFileURL(uplogModule).href);
    // 12-01 之前的孤儿类型：写进去时就得炸，而不是等本地程序读不懂
    assert.throws(() => makeEvent('stage-rename', '2027', { name: 'x' }), /未知事件类型/);
    assert.throws(() => makeEvent('batch', '2027', { name: 'x' }), /未知事件类型/);
    assert.throws(() => makeEvent('upload', '', { key: 'k' }), /缺少 collection/);
    const made = makeEvent('upload', '2027', { key: 'k', name: 'n' });
    assert.equal(made.type, 'upload');
    assert.equal(made.collection, '2027');
    assert.equal(made.group, undefined);
    assert.ok(!Number.isNaN(Date.parse(made.at)));
    // 生产 uplog 里还躺着旧事件：读端必须能归一化，不能因为字段名变了就当没看见
    const legacyGroup = normalizeEvent({ type: 'upload', group: '2027', key: 'k', name: 'n' });
    assert.equal(legacyGroup.collection, '2027');
    assert.equal(legacyGroup.group, undefined);
    const legacySeason = normalizeEvent({ type: 'batch', season: '2027届', name: 'x' });
    assert.equal(legacySeason.collection, '2027', '「届」后缀要剥掉');
    assert.equal(legacySeason.type, 'item');
    const legacyStage = normalizeEvent({ type: 'stage-rename', group: '2027', stage: 'D', name: '十二月·月考', newName: 'D十二月·月考' });
    assert.equal(legacyStage.type, 'item-move');
    assert.equal(legacyStage.path, 'D十二月·月考');
    assert.equal(legacyStage.stage, undefined);
    // 认不出来的返回 null，调用方据此记账而不是静默吞掉
    assert.equal(normalizeEvent({ type: 'who-knows', group: '2027' }), null);
    assert.equal(normalizeEvent({ type: 'upload' }), null);
    assert.equal(normalizeEvent(null), null);
    // 指纹只用事件自身内容：同一个事件在数组里挪来挪去，指纹不变
    const a = eventFingerprint({ at: 't', collection: '2027', type: 'upload', key: 'k', name: 'n' });
    assert.equal(a, eventFingerprint({ at: 't', collection: '2027', type: 'upload', key: 'k', name: 'n' }));
    assert.notEqual(a, eventFingerprint({ at: 't', collection: '2027', type: 'upload', key: 'k2', name: 'n' }));
    assert.ok(EVENT_TYPES.includes('upload') && EVENT_TYPES.includes('item-move'));
  });

});
