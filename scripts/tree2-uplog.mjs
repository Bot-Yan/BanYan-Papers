/**
 * tree2-uplog.mjs —— 服务器侧「变更事件」的唯一出口（uplog 契约 v2）。
 *
 * 为什么要有这个文件
 * ------------------
 * uplog 是服务器和本机镜像之间的**唯一事件渠道**：服务器每次改清单（谁上传、谁改名、
 * 谁下架）往 `data/uplog.json` 追加一条，本地那几个同步程序（pull / 三个网盘的 watch）
 * 读出来把改动落到 `D:\web\2027届`。渠道两头都是散着写的，于是同一条信息有三套字段名
 * 在跑。2026-12-07 实测生产 uplog 33 条：12 条写 `collection`、15 条写 `group`、
 * 6 条写 `season`——消费端只认其中一种，另外那批就被静默丢掉了（湖北华中师大附中那次
 * 英语上传就是这么丢的）。还有 4 条 `type:"batch"`、2 条 `type:"stage-rename"`，
 * 是 12-01 把 batch 改名成 item 之前留在渠道里的孤儿，没有任何消费端认识它们。
 *
 * 所以：**生产方只调这里的 appendUplog**，字段拼装、`type` 取值、`at` 时间戳全在这一处，
 * 别处再手写对象字面量就等于又开了一套契约。
 *
 * 契约（schema tree2/uplog@2）
 * ---------------------------
 * 每条事件都带：
 *   collection  string  资料库 id（如 "2027"）——**唯一的名字**，不再有 group / season
 *   type        string  见下面 EVENT_TYPES
 *   at          string  ISO 时间戳，服务器时钟
 *   actor       string  操作者：'' 表示站内匿名/本机，'admin' / 'customer' / 'api' 等具体身份
 *
 * 各 type 的其余字段：
 *   upload     key, name, folder(相对资料库根, '' 表示根), sha256
 *   item       新建条目：name
 *   item-move  条目改名：path(旧名), newName（合集型父行的子组改名也是它）
 *   page       新建子目录：path(父目录，相对资料库根), name
 *   item-remove  删除整条条目：path(条目名), files(牵连文件数), deletedObjects
 *   dir-remove   删除子目录：path(相对资料库根，含被删目录本身), name, files, deletedObjects
 *   file-remove  删除单个文件：path(相对资料库根，含文件名), name, files, deletedObjects
 *   file-move  文件改名/移动：source, destination, kind:'file'
 *   dir-move   子目录改名/移动：source, destination, kind:'dir'
 *   arrange    目录整理（Console 的 mkdir/dissolve/move/flatten 批操作）：原样透传 operation
 *
 * 历史别名：local 侧那些还没升级的程序会读 group / season / type:'batch' / type:'stage-rename'。
 * 这里**不写别名**——契约只有一套，读端升级一次即可。生产 uplog 里残留的旧事件由读端
 * 自己归一化（`normalizeEvent` 给了同一份规则的正则版）。
 */

/** 全部合法 type。新增取值必须同时改 README 和本地 pull 程序的 switch。 */
export const EVENT_TYPES = Object.freeze([
  'upload',
  'item',
  'item-move',
  'page',
  'item-remove',
  'dir-remove',
  'file-remove',
  'file-move',
  'dir-move',
  'arrange',
]);

const TYPE_SET = new Set(EVENT_TYPES);

/** 单个 uplog 最多留多少条。到顶了从最老的开始丢，别让它无限长。 */
export const UPLOG_MAX = 1000;

/**
 * 事件指纹：判断「这条我处理过了没有」。
 * 必须**只用事件自身的内容**，不能依赖它在数组里的位置——生产方随时会追加新事件、
 * 也会把已处理的老事件摘掉，位置天天在变。
 */
export function eventFingerprint(e) {
  if (!e || typeof e !== 'object') return '';
  return JSON.stringify([
    e.at ?? '',
    e.collection ?? '',
    e.type ?? 'upload',
    e.key ?? '',
    e.path ?? '',
    e.name ?? '',
    e.newName ?? '',
    e.folder ?? '',
    e.source ?? '',
    e.destination ?? '',
  ]);
}

/**
 * 把一条事件写成契约形态。生产方只管说「发生了什么」，collection/at/type 的兜底在这里。
 * 未知 type 直接抛——宁可在写入时炸掉，也不要往渠道里灌消费端不认识的孤儿
 * （type:"stage-rename" 那类就是这么留下的，还活了一年）。
 */
export function makeEvent(type, collection, fields = {}) {
  if (!TYPE_SET.has(type)) throw new Error(`uplog: 未知事件类型 ${JSON.stringify(type)}`);
  const id = String(collection ?? '').trim();
  if (!id) throw new Error('uplog: 事件缺少 collection');
  return {
    type,
    collection: id,
    ...fields,
    at: fields.at || new Date().toISOString(),
  };
}

/**
 * 把一条「可能是历史格式」的事件归一化成契约形态。
 * 只在读端用：生产 uplog 里还躺着 12-01 之前的旧事件，读端不能因为字段名换了就丢掉它们。
 * 认不出来的返回 null（调用方可以据此跳过并记账，而不是静默忽略）。
 */
export function normalizeEvent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const collection = String(raw.collection ?? raw.group ?? raw.season ?? '').trim().replace(/届$/, '');
  if (!collection) return null;
  // 12-01 之前的历史类型：batch -> item，stage-rename -> item-move（stage 阶段改名其实就是条目改名）
  let type = String(raw.type ?? 'upload');
  if (type === 'batch') type = 'item';
  else if (type === 'stage-rename') type = 'item-move';
  if (!TYPE_SET.has(type)) return null;
  const out = { ...raw, type, collection };
  // 历史字段名一并扶正，免得下游各写一套兼容分支
  delete out.group;
  delete out.season;
  if (type === 'item-move' && raw.stage !== undefined && !out.path) {
    // stage-rename 的 path 是阶段字母（"D"）加条目名；条目名在 name 里
    out.path = raw.stage && raw.name ? `${raw.stage}${raw.name}` : String(raw.name ?? '');
  }
  delete out.stage;
  return out;
}
