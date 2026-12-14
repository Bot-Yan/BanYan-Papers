# BanYan-Papers

一套轻量、美观、高效的多文件分享框架。

从单个文件到整棵目录树，从在线预览到分享分发，开箱即用。

---

## 这是什么

一个「静态内容站 + 文件服务」的组合，两者职责清晰：

| 部分 | 位置 | 作用 |
|---|---|---|
| **静态内容站** | `public/tree2/` | 浏览器打开就是界面：按目录树浏览文件，点开即预览 |
| **文件与清单服务** | `scripts/tree2-files-server.mjs` | 静态站做不了的两件事：① 跨域供 pdf.js 等客户端读文件；② 接收上传（静态站没有写权限） |

### 能力一览

- **多文件批量上传**——分片上传（每片 ≤ 8 MB，可乱序、可重传），按 sha256 校验合并
- **在线预览**——PDF / Word / Excel / 图片 / 文本 / 音频，浏览器内直接看，无需下载
- **目录树管理**——资料库内任意条目里的任意层级目录，支持移动、改名、整个条目并入，目录绑定稳定 ID（改名后旧链接不失效）
- **WebDAV 只读挂载**——像用本地网盘一样浏览、下载，支持 Windows「添加网络位置」/ macOS Finder / rclone
- **站内分享与短链**——站内分享生成确定性的 `/s/`（单文件）和 `/d/`（目录）链接；管理台可再生成「短码 + 四位提取码」的短链，带限流与有效期
- **打包下载**——整个目录一键打成 ZIP
- **入库推送**——文件入库后向外部系统推送事件（可关闭）

### 设计取舍

- **内容寻址存储**——文件按 sha256 命名（`objects/<前两位>/<sha256>.<ext>`），同一份字节在库里只有一份，天然去重；清单（JSON）负责把它翻译成中文名目录树。
- **零依赖**——服务只用 Node 内置模块，不需要 `npm install`。仓库里那个 87 字节的 `package-lock.json` 就是为了宣示这一点。
- **清单与代码分离**——清单和资料库索引是运行时数据，受 `.deployignore` 保护，部署永远不会用仓库快照覆盖线上最新状态。

---

## 快速开始

```bash
npm run dev
```

使用 **Node.js 24**，无需安装依赖。

打开 <http://127.0.0.1:8787/tree2/index.html?api=reset>，进入示例文件夹查看预览。

- WebDAV 只读挂载：`http://127.0.0.1:8787/webdav/`（本地示例未配置访客口令，可直接浏览/下载；只读）
- 上传与目录整理走 `/api/tree2/*`，本地管理口令 `tree2-local-preview`（启动脚本通过 `--token` 传入）
- 示例数据落在 `storage/local-preview/`，与生产隔离
- 本地音频使用与线上相同的 Navidrome 分享页外观

端口被占用时：

```bash
# cmd
set "PORT=8788" && npm run dev
# PowerShell
$env:PORT = '8788'; npm run dev
```

**关于本地/线上切换**：本地预览默认只用本地数据，在 `127.0.0.1` 上即使浏览器记得线上 API 也会自动回到同源。临时看线上数据在地址后加 `?api=https://<你的部署域名>`；加 `?api=reset` 切回。

---

## 目录结构

```
.
├── .github/workflows/      # deploy.yml（自托管 runner 部署）、notify-deployment.yml
├── docs/
│   └── treenext-review.md  # 架构、性能与功能审查（2026-11-15）
├── public/tree2/           # 静态站：HTML / CSS / JS / vendor
│   └── data/               # 运行时清单（.deployignore 保护，不进仓库）
├── scripts/                # 服务与工具，见下表
├── storage/local-preview/  # 本地示例数据
├── test/tree2-upload.test.mjs  # CI 门禁测试
├── package.json
├── .env.example            # 站点运行时配置样例
└── .deployignore           # 部署时不许碰的运行时数据
```

### scripts/ 各模块职责

| 文件 | 职责 |
|---|---|
| `tree2-files-server.mjs` | 主服务入口：路由注册、清单读写、对象上传、分享页、打包、音频页 |
| `tree2-webdav.mjs` | WebDAV 处理器：把对象库 + 清单翻译成中文名目录树 |
| `tree2-shortlinks.mjs` | 短链存储：生成/校验「短码 + 四位提取码」 |
| `tree2-arrange.mjs` | 目录整理：移动、改名、并入的计划与执行 |
| `tree2-folders.mjs` | 目录稳定 ID：分配、迁移、记录历史 ID |
| `tree2-ingest-push.mjs` | 入库推送：队列、重试、投递（不认识 manifest 结构） |
| `tree2-preserve-folder-ids.mjs` | 离线重扫后继承线上目录身份的 CLI |
| `preview-local.mjs` | 本地预览启动器 |
| `preview-local-player.mjs` | 本地音频播放页 |

---

## 服务端数据布局

| 服务器路径 | 归属 | 部署行为 |
|---|---|---|
| `scripts/tree2-*.mjs` | 仓库 | rsync 覆盖 + 重启服务 |
| `public/tree2/`（除 data/ 与根目录清单） | 仓库 | rsync 覆盖 |
| `public/tree2/music-custom.js` / `.css` | 仓库（**给 Navidrome 用，不是 tree2 页面资源**） | rsync 覆盖；Navidrome 的 customhead/theme 引用本站这两个地址，实现 ±15s/倍速/黑胶播放页外观。改完要同步 Navidrome 侧引用（文件名不变则不用） |
| `public/tree2/data/`（清单、`collections.json`） | 服务器（上传/删除/重扫都会改写） | `.deployignore` 保护 |
| `<数据目录>/` | 服务器（上传日志、分享映射、下载统计、Navidrome 配置） | `.deployignore` 保护。音频预览优先走 `navidrome.json` 的 `internal`（如 `http://127.0.0.1:4533`），未配置则从本地对象读取 |
| `<存储目录>/` | 服务器（内容寻址对象库 `objects/`） | `.deployignore` 保护 |
| `<预览缓存>/`、`<备份目录>/` | 服务器 | `.deployignore` 保护 |

> 上表用占位符表示部署目录，实际路径由 `DEPLOY_PATH` 与 `TREE2_DATA` / `TREE2_STORE` 决定。

存储布局：

```
storage/tree2/
├── objects/<前两位>/<sha256>.<ext>   # 最终文件，按内容寻址
└── tmp/<上传会话哈希>/<i>.part         # 正在接收的分片
```

---

## HTTP 接口

全部带 CORS，`OPTIONS` 预检直接放行。

**分类方式是「谁需要凭证」，不是「属于哪个功能」**——同一个功能的不同接口权限可能不同
（例如 `POST /favorites` 是公开读、`GET /stats` 却要管理口令）。三档权限：

| 标记 | 含义 | 触发条件 |
|---|---|---|
| 🔓 公开 | 无需任何凭证 | 默认即如此 |
| 🔑 读 | 默认公开；服务端以 `--private` 启动时需口令 | `cfg.privateRead` |
| 🔐 写 | 设置了 `TREE2_TOKEN` 即需 `Authorization: Bearer <token>` 或 `X-Tree2-Token` | `cfg.token` |

> 「读」档在公开部署下等同于公开。「写」档里有两个 **GET** 接口（`/stats`、`/shortlink` 列表）
> 因为它们暴露管理数据——**不要按方法判断权限**。

### 1. 清单与导航（🔑 读）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/tree2/collections` | 资料库列表。`items` / `files` / `bytes` / `title` **按各集合真实清单现算**，不读 `collections.json` 里的陈旧值；`subtitle` 不再返回，前端用这三个数字拼展示行 |
| GET | `/api/tree2/collections/:collection` | 该资料库的完整清单（条目带现算的 `abbr`） |
| GET | `/api/tree2/collections/:collection/index` | 预计算的导航索引：条目完成标记 `done`、考试简称 `abbr`、`kinds`（按真实文件树现算） |
| GET | `/api/tree2/collections/:collection/index?expand=folder` | 同上，但把**条目下的 folder** 摊平成独立条目（见下） |
| GET | `/api/tree2/collections/:collection/matrix` | 学科覆盖矩阵：每条目 × 每科目的 [试卷/答案/听力] 三位标记 |
| GET | `/api/tree2/collections/:collection/items/:id` | 单个条目子树；`:id` 接受 **folderId 或条目名** |
| GET | `/api/tree2/search/:collection?q=&kind=` | 站内搜索（文件名 + 拼音首字母链）；`kind` 按文件类型过滤，二者至少给一个 |

**`search` 参数**

- `q`：文件名片段，或「条目 + 目录 + 文件」的拼音首字母链，大小写不敏感。
- `kind`：按文件类型过滤，取值 `pdf` / `docx` / `sheet` / `slides` / `image` / `audio` / `text` / `archive` / `legacy-doc` / `legacy-ppt` / `other`。
- `q` 和 `kind` 至少给一个；可以只给 `kind`，即在当前资料库内跨条目按类型筛选文件（懒加载的左树也靠它拿到未展开条目的匹配文件）。
- 返回剪枝后的条目子树：只保留命中文件及其父目录，命中文件在库时带 `o: 1`。

> ⚠️ `collections.json` 只在**构建时**生成，之后上传/删除/建 folder 都不会回写它，
> 里面的 `items` / `files` 是构建那一刻的快照（实测 2026-12-10：它写 21 条目 / 406 文件，
> 实时 index 是 23 / 423）。它现在只用来提供「有哪些资料库」（`id` / `title` / `desc` /
> `manifest` / `updatedAt`），数字一律由接口现算；清单里的 `subtitle` 与 `items/files/bytes`
> 即使残留也不回传、不采信。

### 内容数据 / 现算值 / 页面文案的分工

| 放哪 | 放什么 | 例子 |
|---|---|---|
| 后端清单 JSON（`data/<collection>.json`、`collections.json`） | **内容数据**：资料库标题与 `desc`、板块名、条目名、文件树与文件元数据 | `sections.D.name = "十二月·月考"`、`D3福高12月（2026.12）…` |
| 后端接口现算（不写进 JSON，也不在页面里算） | **派生值**：`items/files/bytes`、`items[].abbr`（考试简称）、`done`、`online`、`kinds`、`recent` | `/index` 的 `abbr: "福高12月"`、`kinds.pdf` |
| 前端（`public/tree2/`） | **界面**：布局、按钮、标签与单位文案、站点静态文案、格式化 | 「场考试 / 条资料 / 批」、`fmtSize`、站点标题/hero |

- 清单里的 `sections[].note` 已移除：阶段说明改为从该阶段的条目名现算考试简称拼成
  （`金科十二月、福九三校、福高12月、尖优生联考`），新建 / 改名条目自动跟上。
- `collections.json` 只保留 `id/title/desc/manifest/updatedAt`；展示行由前端用接口返回的
  `items/files/bytes` 拼，数字不会再过时。

> **清单字段名**：`collections.json` 与 `<collection>.json` 用 `collection` / `sections` / `items`；
> 每个 `items[]` 条目的板块字段是 `section`（不是 `stage`）。

### 2. 收藏与入库探测（🔑 读）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/tree2/favorites` | 收藏反查：提交内容 key 列表（≤500），返回命中条目。用 POST 只因 key 列表放 URL 太长 |
| GET | `/api/tree2/storage/:collection` | 该资料库哪些存储键已有真实字节（只算本资料库的，不串库） |
| GET | `/api/tree2/files/:collection?h=<sha256>` | 秒传探测：内容是否已在库，返回 `{exists, key}` |

### 3. 文件字节读写

| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| GET | `/api/tree2/files/:collection?k=<key>&n=<name>` | 🔑 读 | 读文件，支持 Range（图片/音频可拖动播放）；`?download=1` 走附件下载 |
| GET | `/api/tree2/zip/:collection/<路径>` | 🔑 读 | 整个文件夹打包成 zip 下载 |
| PUT | `/api/tree2/files/:collection/part?k=<key>&i=0&n=3[&uploadId=<32hex>]` | 🔐 写 | 上传第 i 片（每片 ≤ 8 MB，可乱序、可重传）；`i` 从 0 开始，`n` 为总片数 |
| POST | `/api/tree2/files/:collection/commit` | 🔐 写 | 合并分片 → 校验 sha256 → 落成 key，顺带写进清单 |

> 同一路径 `/api/tree2/files/:collection`，**带 `k=` 是读、带 `h=` 是探测**，权限档不同，别混。
>
> 分片上传建议带 `uploadId`（32 位小写十六进制），**part 与 commit 必须用同一个值**；
> commit 的 JSON 为 `{key, name, folder, sha256, size, parts, uploadId}`，其中 `folder` 至少包含条目名。
> 对象已在库时 commit 直接返回 `{ok, key, reused: true}`，不必真正上传分片。

### 4. 目录整理（🔐 写）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/tree2/arrange` | 整理：预览与执行共用一组参数，带 `revision` 校验 |
| POST | `/api/tree2/rename` | 改名 |
| POST | `/api/tree2/remove` | 下架（含引用检查与对象回收） |
| POST | `/api/tree2/items` | 新建条目 item（body `{collection, name}`；已存在则 `created:false`） |
| POST | `/api/tree2/section` | 登记板块 section 定义（body `{collection, key, name}`；幂等；不再接收 `note`） |

### 5. 管理数据（🔐 写，注意是 GET）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/tree2/stats` | 访问/下载排行前 50，**管理数据，跟写接口同一把口令** |
| GET | `/api/tree2/shortlink` | 列出短链（不含 pin 原文） |
| POST | `/api/tree2/shortlink` | 生成/复用短链，返回 `{code, pin, url, expiresAt, reused}` |
| DELETE | `/api/tree2/shortlink/<短码>` | 吊销短链 |

### 6. 对外分享页（🔓 公开，链接即凭证）

分享链接**必须**在无口令下可访问——收件人没有管理口令，`/s/` 是全局唯一绕过鉴权的一档。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/s/<存储键>` | 站内分享按钮生成的确定性落地页；音频已注册黑胶页则 302 到 `/music/share/<id>` |
| GET | `/s/<短码>` | 管理端短链落地页，不带 `pin` 出提取码页（默认 30 天有效） |

**两套 `/s/` 的分工**

- `/s/<存储键>`：站内网页的文件「分享」按钮直接用；不需要管理口令，不带提取码，只要对象还在就有效。
- `/s/<短码>`：通过 `POST /api/tree2/shortlink` 生成（要写口令），带四位提取码、默认 30 天过期、可吊销、有限流。
- 短链只是把同一个存储 `key` 映射成「短码 + 提取码」，不复制文件。网站前端是公开页面、不持有
  `TREE2_TOKEN`，所以不能自己创建短链；短链由 Console / 管理端生成。

**目录分享的两个入口**

- `/d/id/:collection/<folderId>` 优先使用稳定目录 ID，目录改名后仍有效；
- `/d/:collection/<路径>` 是路径式回退，改名后可能失效，旧数据没有 `folderId` 时才会用到。

> 注意 `/d/` 目录分享**不在此列**，它走「读」档（见上一节的说明）：只有 `/s/<短码>` 带提取码、
> 有效期与尝试次数限制，而 `/s/<存储键>` 和 `/d/` 只认链接/路径/ID。`--private` 模式下 `/s/` 仍公开，`/d/` 变私有。

### 7. 目录分享页（🔑 读）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/d/id/:collection/<folderId>` | 目录分享（稳定 ID，改名不失效） |
| GET | `/d/:collection/<路径>` | 目录分享（按路径，改名会断） |

### 8. 音频与 Navidrome（🔑 读，播放脚本除外）

| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| GET | `/api/tree2/navidrome` | 🔑 读 | Navidrome 配置 |
| GET | `/api/tree2/nd-share` | 🔑 读 | Navidrome 分享页 |
| GET | `/api/tree2/vinyl/:collection/:track` | 🔑 读 | 黑胶播放页 |
| GET | `/api/tree2/vinyl/:collection/share/:type/:track` | 🔑 读 | 黑胶页内嵌的分享/封面资源，`:type` 取 `s` / `d` / `img` |
| GET | `/api/tree2/vinyl/playlist.js` | 🔓 公开 | 播放列表脚本（页面 `<script>` 引入，不能带凭证） |

### 9. 运维（🔓 公开）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/tree2/health` | 自检：存储路径、清单数、已入库对象数 |
| GET | `/api/tree2/site` | 站点运行时配置（备案号等） |
| GET | `/` | 服务自带索引页（列出各资料库与常用接口） |

### 鉴权机制说明

设置了 `TREE2_TOKEN` 后，**写操作**必须带 `Authorization: Bearer <token>` 或 `X-Tree2-Token`；
读操作默认公开（和站点一致），要私有化启动时加 `--private`（此时读也要口令，但 `/s/` 分享页除外）。
后端代理转发时可以带 `X-Tree2-Actor`，会写进 `uplog` 便于审计。

### 条目下的 folder 与 `expand=folder`

**folder = 条目下面的一层目录，只在接口层摊平，网页不摊平。** 参数名、字段名统一用 `folder`
（旧名 `subgroups` / `scenes` / 「子组」都不要再用了）。

层级关系：

```text
collection（2027）
└── item        条目 = 一场考试
    └── folder  条目下的一层目录（可选，可多层，但通常只一层）
        └── file
```

> 注意：folder **不是**在 collection 下新建的。collection 下新增的是 **item**（`POST /api/tree2/items`）。
> 在某个 item 里新增 folder 走 `POST /api/tree2/arrange {action:'mkdir'}`，`source` 传该 item 的名字。

有些条目是把一批独立考试打包在一起，条目本身只是个壳，内容全在各 folder 里：

```text
浙江省11月9场联考+质检（2026.11）
├── 杭州一模        ├── 绍兴一模        ├── 嘉兴一模
├── 金华十校        ├── 宁波、舟山一模   ├── 台州一模
├── 温州一模        ├── 湖丽衢一模      └── 9+1联盟
└── 清单.md
```

两者的差别：

| | 网页左树 | Console / Bot |
|---|---|---|
| 形态 | 保留大文件夹，点箭头缩进展开各 folder | **摊平**成独立条目 |
| 触发 | 不传参数 | 显式带 `?expand=folder` |

```bash
GET /api/tree2/collections/2027/index?expand=folder
```

返回的 `items` 会把每个 folder 各算一条，每条带自己的 `files` / `dirs` / `bytes` /
`online` / `done`，并多出 `parentName`（出处）和 `isFolder: true`（区别于真条目）：

```json
{ "name": "杭州一模", "parentName": "浙江省11月9场联考+质检（2026.11）",
  "isFolder": true, "files": 6, "done": true, "folderId": "…",
  "path": "浙江省11月…/杭州一模" }
```

**判定哪些子目录算 folder**（`folderDirs()`，`matrix` 接口用的是同一套）：

1. 根目录下没有**内容文件**——有资料文件说明主体在本层，子目录只是补充；
   但 `清单.md` / `README` 这类说明性文件不算（合集常放一份清单记录各 folder 信息）
2. 子目录数量 ≥ 2——只有一个子目录时拆开等于把名字换一遍
3. 子目录名不是纯学科分类（`地理`、`化学` 这种是分科，不是分场）

反例：「A1 福州一检 / 数学（重庆八中模拟二）」——周考借用了别的卷子，
主体仍在本批根目录，不会被拆。

---

## WebDAV

`scripts/tree2-webdav.mjs` 把「哈希对象库 + 清单 JSON」实时翻译成中文名目录树，挂载在 `/webdav`：

```
/webdav/                       → 资料库列表（任意字符串 id，如 2027 / 2026 / exam-a …）
/webdav/2027/                  → 该资料库的所有条目
/webdav/2027/<条目>/            → 条目内的目录与文件
/webdav/2027/<条目>/<子目录>/…   → 递归
```

支持 `PROPFIND`、`GET`/`HEAD`（含 Range）、`OPTIONS`、`PROPPATCH`、`LOCK`/`UNLOCK`。
`PROPPATCH` / `LOCK` / `UNLOCK` 只是客户端兼容用的空实现，不改资料。
`PUT` / `MKCOL` / `MOVE` / `DELETE` 等写方法一律返回 403——**WebDAV 只读**。

### 账号

只剩一个只读访客账号。Basic 密码或 `Bearer` 填 `TREE2_VISITOR_TOKEN`；用户名默认任意，
如果配置了 `TREE2_VISITOR_USER`，Basic 用户名必须与它一致。

| 环境变量 | 作用 |
|---|---|
| `TREE2_VISITOR_TOKEN` | 只读访客口令（`PROPFIND` / `GET` / `HEAD` / `OPTIONS`） |
| `TREE2_VISITOR_USER` | 可选；Basic 用户名需与之一致 |

`TREE2_TOKEN`、`TREE2_WEBDAV_TOKEN`、`TREE2_CUSTOMER_TOKEN`、`*_ADMIN_USER`、`*_CUSTOMER_USER`
都不再用于 WebDAV，旧 `.env` 里留着也没用。未配置 `TREE2_VISITOR_TOKEN` 时 WebDAV 按只读访客处理
（不要求口令，写操作仍然 403，fail-closed）。

`OPTIONS` 排在鉴权之前放行，否则 Windows「添加网络位置」拿不到 `DAV: 1,2` 会判定文件夹无效。
越权请求返回 403 并说明原因。**要改资料请走 `/api/tree2/*`、管理台或 eea-bot**。

**nginx 侧**：`/webdav` 反向代理到 `127.0.0.1:8787` 即可。以前为防止 WebDAV 上传堆内存
而要求关闭的 `proxy_buffering` / `proxy_request_buffering` 对只读挂载已不是必需。

---

## 短链分享

`scripts/tree2-shortlinks.mjs` 是**管理端**的另一种文件分享形式；站内分享按钮仍然使用确定性的
`/s/<存储键>` 链接（两套 `/s/` 的分工见上文）：

```text
原链接  /s/a5/a536514b…9d8.pdf
新链接  /s/7xk2   +  提取码 8341
```

- 短码是 32 字母表随机（去掉 `0/O/1/l/I`），约 10¹⁴ 量级——**挡掩码的是短码本身**，四位提取码是第二道确认
- **限流**：同一「短码 + 客户端」10 分钟内错 5 次锁定 10 分钟，回 429 带 `Retry-After`，防止四位数枚举
- 默认 30 天有效；同一存储键复用未过期的短码，不会每点一次就发一条新链接
- 创建：`POST /api/tree2/shortlink`（要写口令，Console 的「复制分享链接」走它）；
  列出：`GET /api/tree2/shortlink`；吊销：`DELETE /api/tree2/shortlink/<短码>`

注册表在 `TREE2_SHARES_DIR/shortlinks.json`。

---

## 目录整理与离线重扫

`POST /api/tree2/arrange` 使用同一组参数预览及执行。请求带 `collection`、`action`、`source` 路径数组，以及操作所需的 `name` 或 `kind`、`destination`。预览返回 `revision`、移动文件数和冲突摘要；执行时带回 `revision`，服务会在写入前重新校验。

### 跨条目移动

`destination[0]` 填其他条目名即可把文件或整个文件夹搬到该条目。目标条目必须已存在（不会自动新建），条目内缺失的末级目录会自动创建。跨条目预览会带 `crossBatch: true`（字段名沿用旧称），自动创建目录时带 `foldersCreated: 1`。条目统计随内容走，写盘前统一重算。文件夹跨条目移动保留目录身份（`folderId`），旧分享链接继续打开原目录。

### 整个条目并入

`source` 只有一段条目名且 `kind: 'd'` 时是**整个条目并入**：把该条目的全部内容搬进 `destination`，然后移除原条目。

- 目标必须是另一条目内的具体目录（不能是条目根目录，不能是自身）
- 目录不存在会自动创建；任一内容与目标同名则整体拒绝
- 空条目会被拒绝
- **此操作不可逆**，Console 会在确认弹窗里写明原条目将被移除

### 目录身份与旧链接

目录绑定稳定的 `folderId`：

- 目录改名后旧分享链接继续可用
- 删除后同名新目录有自己的 ID
- 旧路径在改名或移动后会跳转到原目录，路径复用也保留原链接的指向
- 被删除、解散、压平移除的目录会显示说明和仍可打开的上级目录

### 离线重扫后继承身份

离线工具重放线上目录变更后，发布前运行：

```bash
node scripts/tree2-preserve-folder-ids.mjs online-2026.json scanned-2026.json ready-2026.json
```

输入使用同一资料库的最新线上清单与重扫结果，输出是新文件。

如果离线整理中删除并同名重建了条目或目录，重复使用 `--new "条目名/子目录名"` 标记对应路径（条目根目录直接用条目名）。标记的目录及其子目录会获得新 ID。**发布前核对线上快照仍是最新版本**，避免覆盖重扫期间的新变更。

---

## 入库订阅

文件入库（管理上传）后，把事件推给一个**外部服务**，典型用途是让它往群里发通知。推送**默认关闭**，不配置就完全空转，不影响上传本身。

### 数据流

```text
上传 ──→ tree2-files-server
          │  入库成功且内容有变（existing.k !== key）
          ↓
       data/update-outbox/<毫秒>-<uuid>.json      ← 先落盘，重启不丢
          │  每 5 秒轮询
          ↓
       POST <origin>/api/treenext/updates         ← 你的外部服务
          │  Authorization: Bearer <token>
          │  只有返回 202 才算成功
          ↓
       成功 → 删事件文件；失败 / 超时 → 保留，下轮重试
```

### 对外接口约定

这是**你去实现的一端**，tree2 只负责按下面的约定调用：

```http
POST /api/treenext/updates
Authorization: Bearer <32~128 位 [A-Za-z0-9_-]>
Content-Type: application/json
```

请求体（**只发这几个字段，多带会被判无效**）：

```json
{
  "eventId": "550e8400-e29b-41d4-a716-446655440000",
  "at": "2026-12-01T11:03:22.000Z",
  "collection": "2026",
  "itemId": "3ae53f53-2a6f-49d5-b745-70d291a7d17a",
  "item": "A1 福州一检",
  "name": "数学 原卷.pdf",
  "origin": "staff"
}
```

| 字段 | 说明 |
|---|---|
| `eventId` | UUID，可用于幂等去重 |
| `at` | ISO 时间戳 |
| `collection` | 资料库 id，只推 `20xx` 形式的 |
| `itemId` | 条目的稳定 `folderId`，**优先用它定位条目** |
| `item` | 条目名（`folderId` 缺失时的回退） |
| `name` | 文件名，已截断 300 字并去掉控制字符 |
| `origin` | `staff`（管理上传）；`guest` 为历史 WebDAV 写入事件（WebDAV 现已只读） |

> ⚠️ `f02a49b` 之前的历史事件用的是 `group` / `batchId` / `batch`。
> 外部消费方（如 eea-bot）应同时认两套字段名，`data/update-outbox/` 里可能还压着旧事件。

**响应要求**：返回 `202 Accepted` 才算成功。其他状态码（含 `200`）都按失败处理，事件保留并每 5 秒重试。

**超时** 8 秒，**不跟随重定向**（`redirect: 'error'`）。

### 方式一：外部服务器（推荐）

外部服务部署在任何能公网访问的地方，**必须是 HTTPS**。

**1. 在 tree2 侧配置**

推荐放环境变量（systemd 的 `EnvironmentFile`）：

```ini
TREE2_UPDATE_ORIGIN=https://bot.example.com
TREE2_UPDATE_TOKEN=<32~128 位的随机串>
```

也可以放 `data/update-push.json`（受 `.deployignore` 保护，部署不会覆盖）：

```json
{ "origin": "https://bot.example.com", "token": "<同一个令牌>" }
```

> `TREE2_UPDATE_ORIGIN` 只接受**纯源站**：不能带路径、查询串、账号密码。
> 写成 `https://bot.example.com/webhook` 会被拒绝——接口路径固定为 `/api/treenext/updates`。

生成一个合规令牌：

```bash
head -c 48 /dev/urandom | base64 | tr -d '/+=' | head -c 48
```

**2. 在外部服务侧实现接口**

```js
// Express 示例
app.post('/api/treenext/updates', express.json(), (req, res) => {
  const auth = req.get('authorization') || '';
  if (auth !== `Bearer ${process.env.TREE2_UPDATE_TOKEN}`) return res.sendStatus(401);

  const { eventId, collection, item, name, origin } = req.body;
  // 用 eventId 做幂等去重，再往目标群发消息
  console.log(`[${collection}] ${item} / ${name} (${origin})`);
  res.sendStatus(202);   // 必须是 202
});
```

**3. 验证**

```bash
# 手工模拟一次推送，确认对方能收到并回 202
curl -i -X POST https://bot.example.com/api/treenext/updates \
  -H "Authorization: Bearer $TREE2_UPDATE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"eventId":"test-1","at":"2026-12-01T00:00:00Z","collection":"2026","itemId":"x","item":"测试条目","name":"测试.pdf","origin":"staff"}'
# 期望：HTTP/1.1 202
```

然后传一个文件，看 `data/update-outbox/` 里的文件是否消失、对方是否收到。

### 方式二：Bot 跑在同一台机器上

Bot 和 tree2 同机时，**没必要绕公网一圈**——走本机回环即可，但要解决两个约束：

**① 协议必须是 HTTPS**

`resolveUpdateEndpoint()` 只接受 `https:`。用本机 HTTP 会被直接拒绝，日志打
`TREE2_UPDATE_ORIGIN 需要是 HTTPS 源站`。

给本机 Bot 加一层自签 HTTPS 即可，最简单是让 nginx 做 TLS 终结：

```nginx
# Bot 真实监听 127.0.0.1:3200，只在本机提供 HTTPS
server {
    listen 127.0.0.1:8443 ssl;
    server_name bot.local;

    ssl_certificate     /etc/ssl/local/bot.crt;
    ssl_certificate_key /etc/ssl/local/bot.key;

    location /api/treenext/updates {
        proxy_pass http://127.0.0.1:3200;
        proxy_set_header Host $host;
    }
}
```

```bash
# 生成自签证书
sudo mkdir -p /etc/ssl/local
sudo openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
  -keyout /etc/ssl/local/bot.key -out /etc/ssl/local/bot.crt \
  -subj "/CN=bot.local"
```

**② 自签证书要能被 Node 信任**

tree2 用 `fetch` 发请求，默认校验证书。自签证书需要显式信任：

```ini
# 加进 tree2 的 systemd 环境
NODE_EXTRA_CA_CERTS=/etc/ssl/local/bot.crt
TREE2_UPDATE_ORIGIN=https://bot.local:8443
TREE2_UPDATE_TOKEN=<32~128 位的随机串>
```

> `NODE_EXTRA_CA_CERTS` 只在 Node 启动时读取，改完要 `systemctl restart tree2`。

**更省事的替代**：如果 Bot 本来就有公网域名（哪怕和 tree2 同机），直接用那个域名更简单——
`TREE2_UPDATE_ORIGIN=https://bot.example.com`，无需自签证书。

### 关闭推送

三种方式任选：

1. **不配这两个变量**（`update-push.json` 也不存在）→ `endpoint` 为 null，全部空转
2. **以 `--private` 启动服务** → `cfg.privateRead` 为 true，强制不推送
3. **令牌不合法**（不是 32~128 位 `[A-Za-z0-9_-]`）→ `resolveUpdateEndpoint` 返回 null

### 排查

```bash
# 队列里积压了多少事件（正常情况下应该很快清空）
ls -1 /srv/treenext/data/update-outbox/ 2>/dev/null | wc -l

# 服务日志里的推送相关输出
journalctl -u tree2 -n 100 --no-pager | grep 'tree2'
```

常见日志与含义：

| 日志 | 含义 |
|---|---|
| `TREE2_UPDATE_ORIGIN 需要是 HTTPS 源站` | origin 写错（带路径 / 非 HTTPS / 带账号密码） |
| `入库推送暂不可用，待重试 HTTP 500` | 对方返回非 202 |
| `清单不可用，推送事件暂留待重试` | 清单暂时读不到，事件保留 |
| `找不到集合，丢弃推送事件` | 集合已被删除，事件作废 |
| `文件不在清单中，丢弃推送事件` | 文件已被删除或改名 |

### 模块边界

推送逻辑单独放在 `scripts/tree2-ingest-push.mjs`，`tree2-files-server.mjs` 只注入依赖、启轮询，
不参与队列和发送细节。WebDAV 自 2026-12-09 起只读，不再写入资料，也就不产生入库事件。

```js
import { createIngestPush, readUpdateCredentials, resolveUpdateEndpoint, updateLabel } from './tree2-ingest-push.mjs';

const credentials = await readUpdateCredentials(SHARES_DIR);  // 环境变量优先，其次 data/update-push.json
const endpoint = resolveUpdateEndpoint(cfg, credentials);      // 不满足条件返回 null（=不推送）
const push = createIngestPush({ sharesDir, endpoint, token, writeLibrary, readManifest });

await push.enqueue({ group, batchId, batch, name, origin, key, folder });  // 入库成功时
push.cancel(file);                                                        // 入库事务失败时撤回
push.start();                                                             // 服务启动时，返回停止函数
```

### 行为约定

- **只推新增或内容变更**：入库时 `changed`（`existing.k !== key`）才入队，重传同一文件不重复推
- **先落盘再发送**：事件写成 `update-outbox/<毫秒>-<uuid>.json`，服务重启不丢
- **单批上限 150 条**，超出留到下一轮
- **202 才算成功**：返回非 202 就当失败，事件保留，每 5 秒重试；成功才删文件
- **发送前回查**：重启可能留下「事件已暂存、manifest 尚未替换」的残局，投递前确认文件真在 manifest 里，否则丢弃
- **只处理 20xx 年目录**：`/^20\\d{2}$/`，其他资料库不入队
- **源站必须是纯 HTTPS**：带路径、查询串、账号密码的一律拒绝
- **标签清洗**：条目名/文件名截断并去掉控制字符与双向文本控制符，防止注入群消息
- **未配置时全部空转**：`endpoint` 为 null 时 `enqueue()` / `flush()` 都不做事，不影响上传本身

> 离线重扫通过自己的发布工具写清单，**目前未接入此事件**。


## 删除语义

`POST /api/tree2/remove` 从清单移除条目后，会检查所有资料库的清单及 audio-map / share-map / shares 是否仍引用该内容（按 sha256）：

- **零引用** → 连 `objects/` 里的文件本体一起删除，响应里返回 `deletedObjects`
- **仍被引用** → 保留（内容寻址去重，可能被别的条目/分享使用）

---

## 部署

GitHub Actions（`.github/workflows/deploy.yml`），在**生产机上的自托管 runner** 里执行：

```text
push 到 main  或  workflow_dispatch
     ↓
runner 标签 [self-hosted, linux]（GitHub Actions 自托管 runner）
     ↓
从服务器上预置的仓库副本拉增量（不经 SSH，不往 Secrets 放服务器私钥）
     ↓
node --check 语法检查 → node --test 上传与访客测试（CI 门禁）
     ↓
rsync --delete --exclude-from=.deployignore → 部署目录
     ↓
重启服务  →  curl /api/tree2/health 自检
```

- 仓库变量 `DEPLOY_PATH` 指定部署目录
- runner 的 sudo 只放行部署用到的命令：`mkdir` / `rsync` / `systemctl restart`
- 目录的 `folderId` 在**每次写盘时补齐**（`scripts/tree2-folders.mjs`），启动时不做迁移
- 站点运行时配置走环境变量，样例见 `.env.example`；实际值放在服务器上的独立 env 文件里（由 systemd 的 `EnvironmentFile=` 注入，权限 600）
  - 服务端渲染的页脚直接读
  - 静态页与 Navidrome 页脚通过 `/api/tree2/site` 运行时取值
  - 未配置时对应内容自动隐藏

### .deployignore 保护的内容

```
data/  storage/  preview-cache/  backups/
public/tree2/data/
/public/tree2/2026.json  /public/tree2/2027.json  /public/tree2/2[0-9][0-9][0-9]*.json
*.bak-*  js_tmp_check/  test/
```

**清单与分组索引是运行时被服务端改写的**（上传 commit、remove、重扫都会写），仓库里没有它们，部署绝不能用仓库快照覆盖服务器上的最新。

---

## 环境变量

本地开发不配置也能跑，对应功能自动隐藏。

| 变量 | 作用 |
|---|---|
| `PORT` | 服务端口（默认 8787） |
| `TREE2_HOST` | 监听地址 |
| `TREE2_ICP` | 页脚 ICP 备案号，留空不显示 |
| `TREE2_TOKEN` | HTTP API 写口令（Console / 机器人 / 管理接口）；不用于 WebDAV |
| `TREE2_VISITOR_TOKEN` | WebDAV 只读口令（Basic 密码或 Bearer） |
| `TREE2_VISITOR_USER` | WebDAV Basic 用户名（可选；不配则用户名随意） |
| `TREE2_WEBDAV_CACHE_MB` | WebDAV 随机读缓存容量（MB，默认 512；设 0 关闭） |
| `TREE2_ALLOW_ORIGIN` | CORS 允许来源 |
| `TREE2_DATA` | 运行时数据目录（日志、分享映射等） |
| `TREE2_STORE` | 对象库目录 |
| `TREE2_SHARES_DIR` | 分享注册表目录 |
| `TREE2_UPDATE_ORIGIN` | 入库推送目标源站（纯 HTTPS） |
| `TREE2_UPDATE_TOKEN` | 入库推送令牌 |
| `TREE2_LOCAL_PLAYER_DIR` | 本地播放页目录 |

---

## 测试

```bash
npm test          # node --test test/tree2-upload.test.mjs
npm run check     # node --check scripts/tree2-files-server.mjs
```

测试覆盖上传分片、秒传探测、访客访问等核心路径，在部署工作流里作为 CI 门禁执行。测试不进服务器（`.deployignore` 排除 `test/`）。

---

## 已知问题与审查记录

`docs/treenext-review.md` 记录了 2026-11-15 的架构、性能与功能审查，共 30+ 条，每条含定位与可落地的改法，标注「复现 / 代码 / 待验证 / 缺口」四类证据强度。

其中影响较大的几条：

- 并发切换资料库会混合不同资料库的数据（复现）
- 拼音搜索左右两栏结果不一致（复现）
- 长期停留的标签页可能一直使用旧清单
- 入库查询失败被显示成「未入库」
- 关闭预览后下载仍可能继续，80 MiB 限制生效太晚

改动相关模块前建议先读对应条目。
