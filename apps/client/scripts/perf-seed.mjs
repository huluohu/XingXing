// 性能压测种子生成器（客户端 perf-client.mjs 与服务端 perf-server.mjs 共用）。
// 确定性：同一 (seed, 下标) 永远生成同一页，脚本可流式分批生成、不必把全语料
// 驻留内存。语料形态（默认全量）：
//   - pages 页普通页：sqrt(pages) 个根页 × 其余子页两层树，每页正文约 2KB
//     UTF-8 中文（约 680 汉字、6 个段落块），含标题/标签/专属标记词。
//   - 1 页大页：bigBlocks 个段落块。
//   - 1 个数据库页 + rows 行（状态/优先级/分数/日期/完成/备注六列，
//     表格+看板双视图）。
// PERF_SCALE=ci 时调用方传小参数（1000 页 / 500 行 / 1000 块）供 CI 防回归。
// 本文件只生成数据，不连浏览器/服务端。

export function scaleFromEnv(env = process.env) {
  const ci = env.PERF_SCALE === "ci";
  const num = (name, dflt) => {
    const v = Number(env[name]);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : dflt;
  };
  return {
    scale: ci ? "ci" : "full",
    pages: num("PERF_PAGES", ci ? 1000 : 10000),
    rows: num("PERF_ROWS", ci ? 500 : 5000),
    bigBlocks: num("PERF_BIG_BLOCKS", ci ? 1000 : 5000),
  };
}

/** mulberry32：小而稳的确定性 PRNG。 */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 确定性 UUID 形态 id（计数器编码），保证复现与服务端导入幂等。 */
export function perfId(n) {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
}

const TOPICS = [
  "产品", "搜索", "同步", "编辑器", "部署", "协作", "导出", "数据库",
  "主题", "性能", "存储", "索引", "权限", "备份", "迁移", "渲染",
  "缓存", "队列", "接口", "日志", "移动端", "离线", "版本", "附件",
  "评论", "分享", "模板", "导入", "加密", "审计",
];
const ASPECTS = [
  "设计", "方案", "复盘", "调研", "规范", "清单", "记录", "评估",
  "路线", "细节", "边界", "取舍", "验证", "观察", "总结", "计划",
];
const SUBJECTS = [
  "本地优先的知识库", "中文全文搜索", "多端同步引擎", "块编辑器",
  "自托管部署方案", "页面级权限模型", "增量索引维护", "附件内容寻址",
  "数据库表格视图", "命令面板", "双链与反向链接", "版本历史快照",
  "离线队列", "冲突合并策略", "导出流水线", "移动端输入法兼容",
  "主题变量系统", "全文倒排索引", "拼音检索通道", "回收站恢复流程",
  "分享链接鉴权", "评论线程模型", "模板系统", "导入对账报告",
  "白板元素存储", "文档快照层", "元数据事件广播", "附件签名地址",
  "搜索结果排序", "页面树渲染",
];
const ACTIONS = [
  "把数据主权还给用户", "保证离线也能完整工作", "压低运维成本",
  "让召回率经得起日常使用", "避免误删造成不可逆损失",
  "把冲突收敛到可解释的副本", "让键盘流不被打断",
  "使导出格式开放可读", "把首屏时间控制在感知阈值内",
  "让筛选与排序在本地即时完成", "减少重复落盘的写放大",
  "把权限边界画在页面粒度上", "让大工作区滚动依然顺滑",
  "使索引体积与原文成正比", "把同步延迟藏进后台",
  "让协作评论不打扰阅读", "保证附件只落盘一份",
  "使搜索延迟稳定在百毫秒内", "把启动路径上的全量扫描砍掉",
  "让虚拟滚动只渲染可见行",
];
const DETAILS = [
  "二字词预分词决定了中文召回的下限",
  "拼音全拼与首字母是中文用户的高频习惯",
  "冲突自由复制数据类型保证多端最终一致",
  "内容寻址去重让相同附件只存一份",
  "增量重索引只重算被修改的那一页",
  "页面树在万页量级必须做虚拟滚动",
  "表格视图五千行全量渲染会拖垮首屏",
  "权限判定不该每次全表扫描工作区",
  "搜索打分不该逐页扫正文做子串匹配",
  "导出逐页串行读库在大工作区会线性变慢",
  "冷启动要把索引构建移出关键路径",
  "大文档打开耗时主要花在块渲染上",
  "存储效率要用原始文本字节做分母来量",
  "并发用户下接口延迟要看尾部分位",
  "数据库各表大小要按关系总大小统计",
  "看板卡片数量与行数同阶时需要剔除",
  "筛选排序是纯内存运算不该触发整表重绘",
  "附件上传十次相同文件只该落一份盘",
  "同步文档加载要量状态体积与往返时间",
  "滚动帧率要用动画帧采样而不是体感",
];
const TAGS = [
  "重要", "待办", "已归档", "研究", "工程", "产品", "读书", "旅行",
  "会议", "灵感", "财务", "健康", "项目", "复盘", "收藏", "草稿",
];

const pick = (r, arr) => arr[Math.floor(r() * arr.length)];

/* 长尾词库：由常用字确定性拼出的 4000 个双字词，模拟真实语料的长尾词表
 * （否则 distinct term 只有两千上下，索引形态失真）。 */
const CHAR_POOL =
  "的一是不了人我在有他这为之大来以个中上们到说国和地也子时道出而要于就下得可你年生自会那后能对着事其里所去行过家十用发天如然作方成者多日都三小军二无同么经法当起与好看学进种将还分此心前面又定见只主没公从";
const LEXICON = (() => {
  const r = rng(0x1eaf);
  const chars = [...new Set([...CHAR_POOL])];
  const words = new Set();
  while (words.size < 4000) {
    words.add(pick(r, chars) + pick(r, chars));
  }
  return [...words];
})();

function sentence(r) {
  const kind = Math.floor(r() * 4);
  if (kind === 0) return `${pick(r, SUBJECTS)}${pick(r, ACTIONS)}，${pick(r, DETAILS)}。`;
  if (kind === 1) return `关于${pick(r, TOPICS)}的${pick(r, ASPECTS)}，${pick(r, DETAILS)}，${pick(r, SUBJECTS)}也需要${pick(r, ACTIONS)}。`;
  if (kind === 2) return `${pick(r, DETAILS)}；${pick(r, SUBJECTS)}在${pick(r, TOPICS)}场景下要${pick(r, ACTIONS)}。`;
  return `围绕${pick(r, LEXICON)}与${pick(r, LEXICON)}展开讨论，${pick(r, LEXICON)}的${pick(r, ASPECTS)}和${pick(r, LEXICON)}的取舍都要落到${pick(r, TOPICS)}的实际场景里验证。`;
}

const textBlock = (id, text) => ({
  id,
  type: "paragraph",
  props: {},
  content: [{ type: "text", text, styles: {} }],
  children: [],
});

const encoder = new TextEncoder();
export const utf8Bytes = (s) => encoder.encode(s).length;

/**
 * 语料布局：根页数 = ceil(sqrt(pages))，子页均匀挂在根页下。
 * 返回 id 分配表，pageAt(i) 依此生成第 i 页（0 起）。
 */
export function layout(pages) {
  const roots = Math.ceil(Math.sqrt(pages));
  const bigPageIndex = pages; // 大页 id 槽位
  const dbPageIndex = pages + 1; // 数据库页 id 槽位
  const rowStart = pages + 2; // 行页 id 起点
  return {
    roots,
    bigPageId: perfId(bigPageIndex),
    dbPageId: perfId(dbPageIndex),
    rowId: (i) => perfId(rowStart + i),
    pageId: (i) => perfId(i),
    parentOf: (i) => (i < roots ? null : perfId(i % roots)),
    sortOf: (i) => (i < roots ? i : Math.floor(i / roots)),
  };
}

const BASE_TIME = 1735689600000; // 2025-01-01，固定时间保证复现

function meta(id, workspaceId, parentId, kind, databaseId, title, tags, sortOrder, i) {
  return {
    id,
    workspaceId,
    parentId,
    kind,
    databaseId,
    title,
    icon: null,
    cover: null,
    tags,
    sourceUrl: null,
    snapshotAttachmentId: null,
    sortOrder,
    createdAt: BASE_TIME + i * 60000,
    updatedAt: BASE_TIME + i * 60000,
    deletedAt: null,
  };
}

/** 第 i 页普通页：{ meta, content, rawTextBytes, chars }。workspaceId 可后填。 */
export function pageAt(i, pages, workspaceId = "") {
  const lay = layout(pages);
  const r = rng(0x9e3779b9 ^ (i * 2654435761));
  const topic = pick(r, TOPICS);
  const title = `${topic}${pick(r, ASPECTS)} ${i + 1}`;
  const tags = [...new Set([pick(r, TAGS), pick(r, TAGS)])];
  const paras = [];
  let chars = 0;
  // 正文约 680 汉字 ≈ 2KB UTF-8
  while (chars < 660) {
    let p = "";
    while (p.length < 110) p += sentence(r);
    paras.push(p);
    chars += p.length;
  }
  paras.push(`本页专属标记词是紫石英${i}号矿脉，仅此一页出现。`);
  const content = paras.map((p, j) => textBlock(perfId(0xf0000000 + i * 16 + j), p));
  const body = paras.join("\n");
  return {
    meta: meta(lay.pageId(i), workspaceId, lay.parentOf(i), "page", null, title, tags, lay.sortOf(i), i),
    content,
    rawTextBytes: utf8Bytes(title) + utf8Bytes(body),
    chars: title.length + body.length,
  };
}

/** 大页：bigBlocks 个短段落块。 */
export function bigPage(pages, bigBlocks, workspaceId = "") {
  const lay = layout(pages);
  const r = rng(0x51ab3);
  const content = [];
  let rawTextBytes = utf8Bytes("五千块大页");
  for (let i = 0; i < bigBlocks; i++) {
    const text = `第${i + 1}块：${pick(r, DETAILS)}，${pick(r, SUBJECTS)}${pick(r, ACTIONS)}。`;
    content.push(textBlock(perfId(0xe0000000 + i), text));
    rawTextBytes += utf8Bytes(text);
  }
  return {
    meta: meta(lay.bigPageId, workspaceId, null, "page", null, "五千块大页", ["性能"], pages + 1, pages),
    content,
    rawTextBytes,
  };
}

/* ---------- 数据库种子 ---------- */

export const PROP = {
  status: "perf-prop-status",
  priority: "perf-prop-priority",
  score: "perf-prop-score",
  date: "perf-prop-date",
  done: "perf-prop-done",
  note: "perf-prop-note",
};
export const OPT = {
  todo: "perf-opt-todo",
  doing: "perf-opt-doing",
  done: "perf-opt-done",
  high: "perf-opt-high",
  mid: "perf-opt-mid",
  low: "perf-opt-low",
};

export function databaseDef(dbPageId) {
  const tableView = {
    id: "perf-view-table", name: "表格", type: "table",
    filters: [], sorts: [], groupBy: null, datePropertyId: null, hidden: [],
  };
  const kanbanView = {
    id: "perf-view-kanban", name: "看板", type: "kanban",
    filters: [], sorts: [], groupBy: PROP.status, datePropertyId: null, hidden: [],
  };
  const galleryView = {
    id: "perf-view-gallery", name: "画廊", type: "gallery",
    filters: [], sorts: [], groupBy: null, datePropertyId: null, hidden: [],
  };
  return {
    pageId: dbPageId,
    titleWidth: 280,
    filters: [],
    sorts: [],
    groupBy: null,
    views: [tableView, kanbanView, galleryView],
    activeViewId: tableView.id,
    properties: [
      {
        id: PROP.status, name: "状态", type: "select", width: 130, hidden: false,
        options: [
          { id: OPT.todo, name: "未开始", color: "gray" },
          { id: OPT.doing, name: "进行中", color: "blue" },
          { id: OPT.done, name: "已完成", color: "green" },
        ],
      },
      {
        id: PROP.priority, name: "优先级", type: "select", width: 110, hidden: false,
        options: [
          { id: OPT.high, name: "高", color: "red" },
          { id: OPT.mid, name: "中", color: "yellow" },
          { id: OPT.low, name: "低", color: "gray" },
        ],
      },
      { id: PROP.score, name: "分数", type: "number", width: 100, hidden: false },
      { id: PROP.date, name: "日期", type: "date", width: 130, hidden: false },
      { id: PROP.done, name: "完成", type: "checkbox", width: 80, hidden: false },
      { id: PROP.note, name: "备注", type: "text", width: 220, hidden: false },
    ],
  };
}

export function databasePage(pages, workspaceId = "") {
  const lay = layout(pages);
  return {
    meta: meta(lay.dbPageId, workspaceId, null, "database", null, "压测数据库", ["性能"], pages + 2, pages + 1),
    content: [textBlock(perfId(0xd0000000), "五千行压测数据库：表格首屏、筛选、排序与看板渲染量测对象。")],
    def: databaseDef(lay.dbPageId),
  };
}

/** 第 i 行：{ meta, content, values, sortOrder }。 */
export function rowAt(i, pages, workspaceId = "") {
  const lay = layout(pages);
  const r = rng(0x77c1 ^ (i * 40503));
  const statuses = [OPT.todo, OPT.doing, OPT.done];
  const priorities = [OPT.high, OPT.mid, OPT.low];
  const day = new Date(BASE_TIME + (i % 730) * 86400000);
  const title = `${pick(r, TOPICS)}任务 ${i + 1}`;
  const values = {
    [PROP.status]: statuses[i % 3],
    [PROP.priority]: priorities[Math.floor(r() * 3)],
    [PROP.score]: (i * 37) % 1000,
    [PROP.date]: day.toISOString().slice(0, 10),
    [PROP.done]: i % 3 === 2,
    [PROP.note]: pick(r, DETAILS),
  };
  return {
    meta: meta(lay.rowId(i), workspaceId, null, "row", lay.dbPageId, title, [], 0, i),
    content: [textBlock(perfId(0xc0000000 + i), `行页正文 ${i + 1}：${pick(r, DETAILS)}。`)],
    values,
    sortOrder: i,
  };
}

/* ---------- 搜索查询集（每类 20 个，均保证语料内有命中） ---------- */

export const SEARCH_QUERIES = {
  zh: [
    "数据", "搜索", "同步", "编辑器", "部署", "协作", "导出", "数据库",
    "主题", "性能", "存储", "索引", "权限", "备份", "迁移", "渲染",
    "缓存", "队列", "接口", "日志",
  ],
  // 注：备份/迁移用正确拼音 beifen/qianyi（pinyin-pro 已修正多音字；
  // 基线轮曾因 tiny-pinyin 错音被迫用 baofen/qieyi，见 docs/performance.md）。
  pinyin: [
    "chanpin", "sousuo", "tongbu", "bianjiqi", "bushu", "xiezuo",
    "daochu", "shujuku", "zhuti", "xingneng", "cunchu", "suoyin",
    "quanxian", "beifen", "qianyi", "xuanran", "huancun", "duilie",
    "jiekou", "rizhi",
  ],
  initials: [
    "cp", "ss", "tb", "bjq", "bs", "xz", "dc", "sjk", "zt", "xn",
    "cc", "sy", "qx", "bf", "qy", "xr", "hc", "dl", "jk", "rz",
  ],
};

/** 分位统计（nearest-rank）。 */
export function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
  return {
    n: sorted.length,
    min: sorted[0],
    p50: at(0.5),
    p95: at(0.95),
    max: sorted[sorted.length - 1],
    mean: samples.reduce((a, b) => a + b, 0) / samples.length,
  };
}

export const fmtMs = (v) =>
  v === undefined || v === null ? "—" : v >= 1000 ? `${(v / 1000).toFixed(2)}s` : `${v.toFixed(1)}ms`;
export const fmtBytes = (v) =>
  v === undefined || v === null
    ? "—"
    : v >= 1024 * 1024
      ? `${(v / 1024 / 1024).toFixed(2)}MB`
      : v >= 1024
        ? `${(v / 1024).toFixed(1)}KB`
        : `${v}B`;
