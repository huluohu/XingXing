// 网页剪藏（P2b 二期）：服务端抓取 + 正文提取 + 快照清洗。
//
// 选型（体积实测，npm dist.unpackedSize / 本机 node_modules du）：
// - @mozilla/readability 0.6.0：154KB —— 正文提取算法本体（Firefox 阅读模式同源）
// - linkedom 0.18.15：1.19MB（装后含 htmlparser2 等依赖 du 约 5.4MB）—— 轻量 DOM
// - jsdom 31.x：7.07MB + 18 个依赖 —— 太重，弃
// - 自研密度提取：0 体积，但任意站点正文识别质量与 Readability 差距明显，
//   剪藏是入场券级刚需（docs/research-competitors-cn.md），选 Readability+linkedom。
// 微信公众号走专用规则（#js_content 等），不经 Readability。
//
// SSRF 防护：协议白名单、禁凭据 URL、主机名黑名单（localhost/*.local/*.internal）、
// DNS 全记录校验（任一解析到内网/回环/链路本地/保留段即拒绝）、重定向逐跳复检、
// 超时、响应大小上限、content-type 校验。残余风险：校验与连接之间 DNS 重绑定
// TOCTOU（fetch 不暴露对端 IP 无法钉扎；经代理部署时解析在代理侧），见
// docs/clipper-wechat.md 安全说明。XX_CLIP_TEST_ORIGIN 仅供验收脚本放行本地
// 测试文章源（精确 origin 匹配），生产环境禁止设置。
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { parseHTML } from "linkedom";
import { Readability } from "@mozilla/readability";

export class ClipError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}
const clipBad = (msg: string) => new ClipError(400, "clip_bad_url", msg);
const clipFail = (msg: string) => new ClipError(422, "clip_fetch_failed", msg);

export interface ClipMeta {
  title: string;
  author: string | null;
  /** 站点/公众号名。 */
  siteName: string | null;
  /** 发布时间（原文字符串或 ISO 日期），未知为 null。 */
  publishedAt: string | null;
  excerpt: string | null;
  /** 重定向后的最终 URL。 */
  sourceUrl: string;
  isWechat: boolean;
}

export interface ExtractedClip {
  meta: ClipMeta;
  /** BlockNote 块 JSON；图片块 props.url 为原文绝对 URL，调用方下载转附件后改写。 */
  blocks: unknown[];
  imageUrls: string[];
  /** 清洗后原文 HTML（快照附件用）。 */
  snapshotHtml: string;
}

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 XingxingClipper/0.1";
const HTML_MAX = 5 * 1024 * 1024;
const IMAGE_MAX = 8 * 1024 * 1024;
const MAX_REDIRECTS = 5;

/* ---------- SSRF 校验 ---------- */

/** IPv4 私有/保留段判定。 */
function isPrivateIpv4(ip: string): boolean {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
  const [a, b] = p;
  if (a === 0 || a === 10 || a === 127) return true; // 本网/私有/回环
  if (a === 169 && b === 254) return true; // 链路本地（含云元数据 169.254.169.254）
  if (a === 172 && b >= 16 && b <= 31) return true; // 私有
  if (a === 192 && b === 168) return true; // 私有
  if (a === 192 && b === 0) return true; // 192.0.0.0/24 + TEST-NET-1 192.0.2.0/24
  // 198.18.0.0/15 基准段不拦：Clash 等 fake-IP 代理把公网域名解析到该段，
  // 拦了会让这类自托管部署剪藏全灭；该段非内网/回环/元数据，风险可接受。
  if (a === 198 && b === 51) return true; // TEST-NET-2
  if (a === 203 && b === 0) return true; // TEST-NET-3 203.0.113.0/24
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a >= 224) return true; // 组播 + 保留 + 广播
  return false;
}

/** IPv6 文本 → 8 组 16 位整数；解析失败返回 null。 */
function parseIpv6(ip: string): number[] | null {
  let s = ip.toLowerCase().split("%")[0]; // 去 zone id
  // 末尾内嵌 IPv4 点分 → 两组 hex
  const v4 = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    const p = v4[1].split(".").map(Number);
    if (p.some((n) => n > 255)) return null;
    s =
      s.slice(0, s.length - v4[1].length) +
      ((p[0] << 8) | p[1]).toString(16) +
      ":" +
      ((p[2] << 8) | p[3]).toString(16);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const out: number[] = [];
    for (const g of part.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const head = parsePart(halves[0]);
  const tail = halves.length === 2 ? parsePart(halves[1]) : [];
  if (!head || !tail) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const fill = 8 - head.length - tail.length;
  if (fill < 1) return null;
  return [...head, ...Array(fill).fill(0), ...tail];
}

export function isPrivateIp(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return isPrivateIpv4(ip);
  if (kind !== 6) return true;
  const g = parseIpv6(ip);
  if (!g) return true;
  const embeddedV4 = (hi: number, lo: number) =>
    isPrivateIpv4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  const first = g[0];
  if (g.every((n) => n === 0)) return true; // :: 未指定
  if (g.slice(0, 7).every((n) => n === 0) && g[7] === 1) return true; // ::1 回环
  // IPv4 映射 ::ffff:a.b.c.d 与 IPv4 兼容 ::a.b.c.d（已弃用但仍可达内嵌）
  if (g.slice(0, 5).every((n) => n === 0) && (g[5] === 0xffff || g[5] === 0)) {
    return embeddedV4(g[6], g[7]);
  }
  // NAT64 64:ff9b::/96（及本地用 64:ff9b:1::/48）：内嵌 IPv4 在末 32 位
  if (first === 0x0064 && g[1] === 0xff9b) return embeddedV4(g[6], g[7]);
  // 6to4 2002::/16：内嵌 IPv4 在第 2-3 组
  if (first === 0x2002) return embeddedV4(g[1], g[2]);
  // Teredo 2001:0000::/32：服务器 IPv4 在第 3-4 组、客户端在末 32 位（取反）
  if (first === 0x2001 && g[1] === 0x0000) {
    return (
      embeddedV4(g[2], g[3]) ||
      embeddedV4(g[6] ^ 0xffff, g[7] ^ 0xffff)
    );
  }
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 链路本地
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 唯一本地
  if ((first & 0xff00) === 0xff00) return true; // 组播
  if (first === 0x2001 && g[1] === 0x0db8) return true; // 文档段 2001:db8::/32
  if (first === 0x0100 && (g[1] & 0xffc0) === 0) return true; // 100::/64 丢弃段
  if (first === 0x2001 && (g[1] & 0xfff0) === 0x0010) return true; // ORCHID 2001:10::/28 等保留
  return false;
}

const BLOCKED_HOST_SUFFIX = [".localhost", ".local", ".internal", ".intranet", ".home", ".corp"];

/**
 * 校验一个待访问 URL 是否允许服务端访问（SSRF 防护，剪藏/Webhook/AI 代理共用）：
 * 协议白名单、禁凭据、主机名黑名单、IP 私有段、DNS 全记录校验（任一解析到
 * 内网即拒绝）。allowOrigin 为验收脚本专用精确放行（如 http://127.0.0.1:34567），
 * 生产不设。purpose 只影响人话报错文案（如「剪藏」「Webhook 派发」）。
 * 注意：校验与连接之间仍有 DNS 重绑定 TOCTOU 残余（fetch 不暴露对端 IP），
 * 调用方须逐跳复检重定向（剪藏 fetchGuarded）或拒绝跟随重定向（Webhook）。
 */
export async function assertPublicUrlAllowed(
  raw: string,
  opts: { allowOrigin?: string | null; purpose?: string } = {},
): Promise<URL> {
  const purpose = opts.purpose ?? "访问";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw clipBad("链接格式不对，粘贴完整的 http(s) 地址试试");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw clipBad("只支持 http/https 链接");
  }
  if (url.username || url.password) throw clipBad("链接里不能带账号密码");
  if (opts.allowOrigin && url.origin === opts.allowOrigin) return url;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    host === "localhost" ||
    host === "metadata.google.internal" ||
    BLOCKED_HOST_SUFFIX.some((s) => host.endsWith(s))
  ) {
    throw clipBad(`这个地址指向内网，已拒绝${purpose}`);
  }
  if (isIP(host)) {
    if (isPrivateIp(host)) throw clipBad(`这个地址指向内网，已拒绝${purpose}`);
    return url;
  }
  let records: { address: string }[];
  try {
    records = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw clipFail("域名解析失败，检查链接是否正确");
  }
  if (!records.length || records.some((r) => isPrivateIp(r.address))) {
    throw clipBad(`这个地址指向内网，已拒绝${purpose}`);
  }
  return url;
}

/** 剪藏专用入口（保留原签名，文案为「剪藏」）。 */
export async function assertClipUrlAllowed(
  raw: string,
  allowOrigin?: string | null,
): Promise<URL> {
  return assertPublicUrlAllowed(raw, { allowOrigin, purpose: "剪藏" });
}

/* ---------- 抓取（逐跳校验重定向、限流式读体） ---------- */

async function readCapped(res: Response, max: number): Promise<Buffer> {
  const len = Number(res.headers.get("content-length") ?? 0);
  if (len > max) throw clipFail("页面太大了，剪藏不了");
  if (!res.body) return Buffer.from(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw clipFail("页面太大了，剪藏不了");
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

async function fetchGuarded(
  rawUrl: string,
  opts: {
    allowOrigin?: string | null;
    maxBytes: number;
    accept: string;
    timeoutMs: number;
    referer?: string;
  },
): Promise<{ finalUrl: string; contentType: string; bytes: Buffer }> {
  let current = rawUrl;
  const deadline = Date.now() + opts.timeoutMs;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const url = await assertClipUrlAllowed(current, opts.allowOrigin);
    const remain = deadline - Date.now();
    if (remain <= 0) throw clipFail("抓取超时，对方站点响应太慢");
    let res: Response;
    try {
      res = await fetch(url, {
        redirect: "manual",
        signal: AbortSignal.timeout(remain),
        headers: {
          "user-agent": UA,
          accept: opts.accept,
          "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
          ...(opts.referer ? { referer: opts.referer } : {}),
        },
      });
    } catch (e) {
      if (e instanceof ClipError) throw e;
      const name = (e as Error).name;
      throw clipFail(
        name === "TimeoutError" || name === "AbortError"
          ? "抓取超时，对方站点响应太慢"
          : "连不上这个地址，检查链接或稍后再试",
      );
    }
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      if (!loc) throw clipFail("对方站点重定向异常");
      if (hop === MAX_REDIRECTS) throw clipFail("重定向次数太多，剪藏不了");
      current = new URL(loc, url).toString();
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw clipFail(
        res.status === 403 || res.status === 401
          ? "对方站点拒绝了抓取（可能需要登录或有反爬）"
          : res.status === 404
            ? "链接已失效（404）"
            : `对方站点返回 ${res.status}，剪藏失败`,
      );
    }
    const bytes = await readCapped(res, opts.maxBytes);
    return {
      finalUrl: url.toString(),
      contentType: (res.headers.get("content-type") ?? "").toLowerCase(),
      bytes,
    };
  }
  throw clipFail("重定向次数太多，剪藏不了");
}

function decodeHtml(bytes: Buffer, contentType: string): string {
  let charset = contentType.match(/charset=([\w-]+)/)?.[1];
  if (!charset) {
    const head = bytes.subarray(0, 4096).toString("latin1");
    charset = head.match(/<meta[^>]+charset=["']?([\w-]+)/i)?.[1];
  }
  for (const cs of [charset, "utf-8"]) {
    if (!cs) continue;
    try {
      return new TextDecoder(cs).decode(bytes);
    } catch { /* 换下一个 */ }
  }
  return bytes.toString("utf-8");
}

export async function fetchClipPage(
  rawUrl: string,
  allowOrigin?: string | null,
): Promise<{ finalUrl: string; html: string }> {
  const { finalUrl, contentType, bytes } = await fetchGuarded(rawUrl, {
    allowOrigin,
    maxBytes: HTML_MAX,
    accept: "text/html,application/xhtml+xml",
    timeoutMs: 20_000,
  });
  const isHtml =
    contentType.includes("text/html") ||
    contentType.includes("application/xhtml+xml") ||
    contentType === "" ||
    contentType.includes("text/plain");
  if (!isHtml) {
    throw clipFail("这个链接不是网页（可能是文件下载），剪藏不了");
  }
  const html = decodeHtml(bytes, contentType);
  if (!/<(html|body|article|div|p)[\s>]/i.test(html.slice(0, 200_000))) {
    throw clipFail("这个链接不是网页，剪藏不了");
  }
  return { finalUrl, html };
}

/** 下载一张剪藏图片转附件用；失败返回 null（调用方保留原 URL）。 */
export async function fetchClipImage(
  rawUrl: string,
  allowOrigin?: string | null,
  referer?: string,
): Promise<{ bytes: Buffer; mime: string } | null> {
  try {
    const { contentType, bytes } = await fetchGuarded(rawUrl, {
      allowOrigin,
      maxBytes: IMAGE_MAX,
      accept: "image/avif,image/webp,image/png,image/jpeg,image/gif,image/*",
      timeoutMs: 12_000,
      referer,
    });
    const mime = contentType.split(";")[0].trim();
    if (!mime.startsWith("image/") || bytes.length === 0) return null;
    return { bytes, mime };
  } catch {
    return null;
  }
}

/* ---------- DOM → BlockNote 块 ---------- */

// linkedom 的 DOM 类型与 lib.dom 不完全一致，这里用最小结构类型收口。
type El = {
  tagName: string;
  childNodes: ArrayLike<El>;
  children: ArrayLike<El>;
  textContent: string | null;
  getAttribute(name: string): string | null;
  querySelector(sel: string): El | null;
  querySelectorAll(sel: string): ArrayLike<El>;
  remove(): void;
  className?: string;
  nodeType: number;
  nodeValue?: string | null;
};

let blockSeq = 0;
function block(
  type: string,
  content?: unknown,
  props: Record<string, unknown> = {},
  children: unknown[] = [],
): Record<string, unknown> {
  blockSeq += 1;
  return { id: `clip-${Date.now()}-${blockSeq}`, type, props, content, children };
}
type Inline = Record<string, unknown>;
const textInline = (text: string, styles: Record<string, unknown> = {}): Inline => ({
  type: "text",
  text,
  styles,
});

function absolutize(href: string | null, base: string): string | null {
  if (!href) return null;
  const h = href.trim();
  if (!h || h.startsWith("javascript:") || h.startsWith("#")) return null;
  try {
    const u = new URL(h, base);
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

function imageSrcOf(img: El, base: string): string | null {
  // 微信/懒加载：data-src 优先，其次 data-original/srcset 首项/src
  const candidates = [
    img.getAttribute("data-src"),
    img.getAttribute("data-original"),
    img.getAttribute("data-lazy-src"),
    img.getAttribute("src"),
  ];
  for (const c of candidates) {
    if (c && !c.startsWith("data:")) return absolutize(c, base);
  }
  const srcset = img.getAttribute("srcset");
  if (srcset) return absolutize(srcset.split(",")[0].trim().split(/\s+/)[0], base);
  return null;
}

function isDecorativeImage(img: El, url: string): boolean {
  const w = Number(img.getAttribute("width") ?? 0);
  const h = Number(img.getAttribute("height") ?? 0);
  if ((w > 0 && w <= 2) || (h > 0 && h <= 2)) return true; // 追踪像素
  if (/avatar|logo|icon|sprite|emoji|badge/i.test(url)) return true;
  if (/\.svg(\?|$)/i.test(url)) return true; // 多为图标
  return false;
}

function inlineOf(node: El, base: string, styles: Record<string, unknown> = {}): Inline[] {
  const out: Inline[] = [];
  const pushText = (t: string, st: Record<string, unknown>) => {
    const clean = t.replace(/\s+/g, " ");
    if (!clean) return;
    const last = out[out.length - 1];
    if (
      last?.type === "text" &&
      JSON.stringify(last.styles) === JSON.stringify(st)
    ) {
      last.text = (last.text as string) + clean;
    } else {
      out.push(textInline(clean, st));
    }
  };
  const walk = (n: El, st: Record<string, unknown>, depth = 0) => {
    if (depth > 128) return;
    if (n.nodeType === 3) {
      pushText(n.nodeValue ?? "", st);
      return;
    }
    if (n.nodeType !== 1) return;
    const tag = n.tagName.toLowerCase();
    if (tag === "br") {
      pushText("\n", st);
      return;
    }
    if (tag === "script" || tag === "style" || tag === "img") return;
    let next = st;
    if (tag === "strong" || tag === "b") next = { ...st, bold: true };
    else if (tag === "em" || tag === "i") next = { ...st, italic: true };
    else if (tag === "code") next = { ...st, code: true };
    else if (tag === "s" || tag === "del" || tag === "strike") next = { ...st, strike: true };
    else if (tag === "u") next = { ...st, underline: true };
    if (tag === "a") {
      const href = absolutize(n.getAttribute("href"), base);
      const inner: Inline[] = [];
      const saved = out.splice(0, out.length);
      for (const c of Array.from(n.childNodes)) walk(c, next, depth + 1);
      inner.push(...out.splice(0, out.length));
      out.push(...saved);
      const label = inner
        .map((i) => (i.type === "text" ? (i.text as string) : ""))
        .join("")
        .trim();
      if (href && label) {
        out.push({
          type: "link",
          href,
          content: [textInline(label, next)],
        });
      } else if (label) {
        pushText(label, next);
      }
      return;
    }
    for (const c of Array.from(n.childNodes)) walk(c, next, depth + 1);
  };
  walk(node, styles);
  // 首尾空白修剪（保留内部空格）
  if (out.length && out[0].type === "text") {
    out[0].text = (out[0].text as string).replace(/^\s+/, "");
  }
  const last = out[out.length - 1];
  if (last?.type === "text") last.text = (last.text as string).replace(/\s+$/, "");
  return out.filter((i) => i.type !== "text" || (i.text as string).length > 0);
}

const inlineText = (inline: Inline[], depth = 0): string =>
  depth > 64
    ? ""
    : (Array.isArray(inline) ? inline : [])
        .map((i) =>
          i.type === "text"
            ? (i.text as string)
            : Array.isArray(i.content)
              ? inlineText(i.content as Inline[], depth + 1)
              : "",
        )
        .join("");

const SKIP_TAGS = new Set([
  "script", "style", "noscript", "iframe", "form", "button", "input",
  "select", "textarea", "nav", "footer", "aside", "svg", "canvas",
  "object", "embed", "audio",
]);

function blocksOf(root: El, base: string, imageUrls: string[]): unknown[] {
  const out: unknown[] = [];
  const pushImage = (img: El, caption: string) => {
    const url = imageSrcOf(img, base);
    if (!url || isDecorativeImage(img, url)) return;
    if (!imageUrls.includes(url)) imageUrls.push(url);
    out.push(
      block("image", undefined, {
        url,
        caption: caption || img.getAttribute("alt")?.trim() || "",
      }),
    );
  };

  const walkChildren = (node: El, depth = 0) => {
    for (const child of Array.from(node.children)) walk(child, depth);
  };

  const listItems = (list: El, type: string, depth = 0): unknown[] => {
    if (depth > 64) return [];
    const items: unknown[] = [];
    for (const li of Array.from(list.children)) {
      if (li.tagName.toLowerCase() !== "li") continue;
      const nested: unknown[] = [];
      // li 内的嵌套列表转 children，其余内联拼文本
      const cloneTextNodes: El[] = [];
      for (const c of Array.from(li.children)) {
        const t = c.tagName.toLowerCase();
        if (t === "ul" || t === "ol") {
          nested.push(...listItems(c, t === "ul" ? "bulletListItem" : "numberedListItem", depth + 1));
        } else {
          cloneTextNodes.push(c);
        }
      }
      const inline = inlineOf(li, base);
      // inlineOf 会把嵌套 li 文本也拼进来：按嵌套文本长度回切不可靠，
      // 改为只取 li 直接文本与非列表子元素
      let direct = "";
      for (const c of Array.from(li.childNodes)) {
        if (c.nodeType === 3) direct += c.nodeValue ?? "";
      }
      const useInline =
        nested.length === 0
          ? inline
          : [
              ...cloneTextNodes.flatMap((c) => inlineOf(c, base)),
              ...(direct.trim() ? [textInline(direct.replace(/\s+/g, " ").trim())] : []),
            ];
      const checkbox = li.querySelector("input[type=checkbox]");
      if (checkbox) {
        items.push(
          block("checkListItem", useInline.length ? useInline : [textInline("")], {
            checked: checkbox.getAttribute("checked") !== null,
          }, nested),
        );
      } else {
        items.push(
          block(type, useInline.length ? useInline : [textInline("")], {}, nested),
        );
      }
    }
    return items;
  };

  const walk = (node: El, depth = 0) => {
    if (out.length > 2000 || depth > 128) return;
    const tag = node.tagName.toLowerCase();
    if (SKIP_TAGS.has(tag)) return;
    if (/^h[1-6]$/.test(tag)) {
      const inline = inlineOf(node, base);
      if (inlineText(inline).trim()) {
        out.push(block("heading", inline, { level: Math.min(3, Number(tag[1])) }));
      }
      return;
    }
    switch (tag) {
      case "p": {
        const imgs = Array.from(node.querySelectorAll("img"));
        const inline = inlineOf(node, base);
        const text = inlineText(inline).trim();
        if (imgs.length && !text) {
          for (const img of imgs) pushImage(img, "");
          return;
        }
        if (text) out.push(block("paragraph", inline));
        for (const img of imgs) pushImage(img, "");
        return;
      }
      case "ul":
      case "ol":
        out.push(...listItems(node, tag === "ul" ? "bulletListItem" : "numberedListItem"));
        return;
      case "blockquote": {
        const inner: unknown[] = [];
        const savedLen = out.length;
        walkChildren(node, depth + 1);
        inner.push(...out.splice(savedLen));
        if (inner.length) {
          for (const b of inner) {
            const bb = b as Record<string, unknown>;
            if (bb.type === "paragraph") bb.type = "quote";
            out.push(bb);
          }
        } else {
          const inline = inlineOf(node, base);
          if (inlineText(inline).trim()) out.push(block("quote", inline));
        }
        return;
      }
      case "pre": {
        const code = (node.textContent ?? "").replace(/\n$/, "");
        const cls = node.querySelector("code")?.getAttribute("class") ?? node.getAttribute("class") ?? "";
        const lang = cls.match(/language-([\w-]+)/)?.[1] ?? "text";
        if (code.trim()) {
          out.push(block("codeBlock", [textInline(code)], { language: lang }));
        }
        return;
      }
      case "figure": {
        const img = node.querySelector("img");
        const caption = node.querySelector("figcaption")?.textContent?.trim() ?? "";
        if (img) pushImage(img, caption);
        else walkChildren(node, depth + 1);
        return;
      }
      case "img":
        pushImage(node, "");
        return;
      case "hr":
        out.push(block("divider", undefined));
        return;
      case "table": {
        const rows: string[][] = [];
        for (const tr of Array.from(node.querySelectorAll("tr"))) {
          const cells = Array.from(tr.children)
            .filter((c) => ["td", "th"].includes(c.tagName.toLowerCase()))
            .map((c) => (c.textContent ?? "").replace(/\s+/g, " ").trim());
          if (cells.length) rows.push(cells);
        }
        if (rows.length) {
          const width = Math.max(...rows.map((r) => r.length));
          out.push(
            block("table", {
              type: "tableContent",
              columnWidths: Array.from({ length: width }, () => 180),
              headerRows: 1,
              rows: rows.map((r) => ({
                cells: Array.from({ length: width }, (_, i) => [
                  textInline(r[i] ?? ""),
                ]),
              })),
            }),
          );
        }
        return;
      }
      case "video": {
        const src = absolutize(
          node.getAttribute("src") ?? node.querySelector("source")?.getAttribute("src") ?? null,
          base,
        );
        if (src) {
          out.push(
            block("paragraph", [
              { type: "link", href: src, content: [textInline("🎬 视频（原文链接）")] },
            ]),
          );
        }
        return;
      }
      default: {
        // 容器（div/section/article/main/span 等）：有块级子元素就递归，
        // 纯文本容器当段落（微信正文大量 section/p 混排）
        const hasBlockChild = Array.from(node.children).some((c) =>
          /^(p|div|section|article|main|ul|ol|blockquote|pre|figure|table|h[1-6]|hr)$/.test(
            c.tagName.toLowerCase(),
          ),
        );
        if (hasBlockChild) {
          walkChildren(node, depth + 1);
        } else {
          const imgs = Array.from(node.querySelectorAll("img"));
          const inline = inlineOf(node, base);
          const text = inlineText(inline).trim();
          if (text && ["div", "section", "article", "main", "span", "li"].includes(tag)) {
            out.push(block("paragraph", inline));
          }
          for (const img of imgs) pushImage(img, "");
        }
      }
    }
  };
  walkChildren(root);
  return out;
}

/* ---------- 快照清洗 ---------- */

/**
 * 快照清洗（防御纵深：查看端另有沙箱 iframe 兜底）：
 * - 剥脚本类元素与 meta refresh；
 * - 属性名 on 开头事件属性与 srcdoc/formaction/ping 一律剥；
 * - URL 类属性（href/src/xlink:href/action/background/poster/data/
 *   data-src 等）先做控制字符归一化（去掉全部 C0/DEL/空白，防
 *   "java\tscript:"、"&#x0A;javascript:" 解码后绕过）再按协议白名单
 *   判定：href 类只收 http/https/mailto/tel 与相对引用，src 类只收
 *   http/https、data:image|audio|video|font 与相对引用，其余剥属性；
 * - data-src 提升为 src 前同样过白名单（此前无校验直接提升）。
 */
export function sanitizeSnapshot(html: string, finalUrl: string): string {
  const { document } = parseHTML(html);
  const doc = document as unknown as El & {
    documentElement: El & { outerHTML: string };
    head: El & { innerHTML: string };
    createElement(tag: string): El & { setAttribute(n: string, v: string): void };
  };
  for (const el of Array.from(
    doc.querySelectorAll("script, iframe, object, embed, form, base, noscript"),
  )) {
    el.remove();
  }
  for (const el of Array.from(doc.querySelectorAll("meta"))) {
    const equiv = (el.getAttribute("http-equiv") ?? "").toLowerCase();
    if (equiv === "refresh") el.remove();
  }
  // 剥离事件属性与 javascript: 链接（linkedom 无 attributes 枚举的统一类型，走 any）
  const all = Array.from(doc.querySelectorAll("*")) as unknown as {
    attributes?: { name: string; value: string }[];
    removeAttribute(name: string): void;
    setAttribute(name: string, value: string): void;
    getAttribute(name: string): string | null;
  }[];
  const HREF_ATTRS = new Set(["href", "xlink:href", "action", "cite", "longdesc", "usemap"]);
  const SRC_ATTRS = new Set([
    "src", "background", "poster", "data", "manifest", "dynsrc", "lowsrc",
    "data-src", "data-original", "data-lazy-src",
  ]);
  // 控制字符归一化：浏览器解析 URL 时会剥 tab/换行等，判定前先同口径剥净
  const normalizeUrl = (v: string) => v.replace(/[\u0000-\u0020\u007f]/g, "");
  const urlAllowed = (raw: string, kind: "href" | "src"): boolean => {
    const v = normalizeUrl(raw);
    if (!v) return false;
    if (v.startsWith("#")) return kind === "href";
    if (v.startsWith("//")) return true; // 协议相对，继承 https/http
    if (v.startsWith("/") || v.startsWith("./") || v.startsWith("../")) return true;
    const m = v.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
    if (!m) return true; // 无协议相对引用
    const scheme = m[1].toLowerCase();
    if (scheme === "http" || scheme === "https") return true;
    if (kind === "href") return scheme === "mailto" || scheme === "tel";
    return /^data:(image|audio|video|font)\//i.test(v);
  };
  for (const el of all) {
    for (const attr of [...(el.attributes ?? [])]) {
      const name = attr.name.toLowerCase();
      if (
        name.startsWith("on") ||
        name === "srcdoc" ||
        name === "formaction" ||
        name === "ping" ||
        name === "xlink:href" && !urlAllowed(attr.value, "href")
      ) {
        el.removeAttribute(attr.name);
      } else if (HREF_ATTRS.has(name) && !urlAllowed(attr.value, "href")) {
        el.removeAttribute(attr.name);
      } else if (SRC_ATTRS.has(name) && !urlAllowed(attr.value, "src")) {
        el.removeAttribute(attr.name);
      } else if (name === "style" && /expression\s*\(|javascript:|vbscript:/i.test(normalizeUrl(attr.value))) {
        el.removeAttribute(attr.name);
      }
    }
    // 懒加载图片在快照里也要能显示（data-src 已过协议白名单才提升）
    const dataSrc = el.getAttribute("data-src");
    if (dataSrc && !el.getAttribute("src") && urlAllowed(dataSrc, "src")) {
      el.setAttribute("src", dataSrc);
    }
  }
  // base 让相对资源（图片/CSS）在快照里可解析；脚本已清 + 伺服时 CSP sandbox
  const base = doc.createElement("base");
  base.setAttribute("href", finalUrl);
  (doc.head as unknown as { prepend(n: unknown): void }).prepend(base);
  return `<!DOCTYPE html>\n${doc.documentElement.outerHTML}`;
}

/* ---------- 元数据 + 提取主入口 ---------- */

function metaContent(doc: El, selectors: string[]): string | null {
  for (const sel of selectors) {
    const v = doc.querySelector(sel)?.getAttribute("content")?.trim();
    if (v) return v;
  }
  return null;
}

function cleanTitle(t: string): string {
  return t.replace(/\s+/g, " ").trim().slice(0, 300);
}

export function extractClip(html: string, finalUrl: string): ExtractedClip {
  const host = new URL(finalUrl).hostname.toLowerCase();
  const { document } = parseHTML(html);
  const doc = document as unknown as El;
  // 公众号判定：官方域名，或镜像站同款结构（#js_content + 标题节点）
  const isWechat =
    host === "mp.weixin.qq.com" ||
    Boolean(doc.querySelector("#js_content") && doc.querySelector("#activity-name"));

  let title = "";
  let author: string | null = null;
  let siteName: string | null = null;
  let publishedAt: string | null = null;
  let excerpt: string | null = null;
  let contentRoot: El | null = null;

  const jsContent = isWechat ? doc.querySelector("#js_content") : null;
  if (isWechat && jsContent) {
    // 微信公众号专用规则
    title =
      doc.querySelector("#activity-name")?.textContent?.trim() ||
      doc.querySelector(".rich_media_title")?.textContent?.trim() ||
      metaContent(doc, ['meta[property="og:title"]']) ||
      "";
    author =
      doc.querySelector("#js_author_name")?.textContent?.trim() ||
      metaContent(doc, ['meta[name="author"]']);
    siteName =
      doc.querySelector("#js_name")?.textContent?.trim() ||
      doc.querySelector(".rich_media_meta_nickname")?.textContent?.trim() ||
      "微信公众号";
    publishedAt =
      doc.querySelector("#publish_time")?.textContent?.trim() ||
      metaContent(doc, ['meta[property="article:published_time"]']);
    if (!publishedAt) {
      // 页面脚本里的 var ct = "epoch秒"（publish_time 元素常由 JS 填充）
      const ct = html.match(/\bvar\s+ct\s*=\s*"?(\d{10})"?/);
      if (ct) publishedAt = new Date(Number(ct[1]) * 1000).toISOString().slice(0, 10);
    }
    excerpt = metaContent(doc, ['meta[property="og:description"]', 'meta[name="description"]']);
    contentRoot = jsContent;
  } else {
    // 通用：Readability 提取（独立 parse，Readability 会改 DOM）
    const { document: doc2 } = parseHTML(html);
    let article: {
      title?: string | null; byline?: string | null; siteName?: string | null;
      publishedTime?: string | null; excerpt?: string | null;
      content?: string | null; textContent?: string | null;
    } | null = null;
    try {
      article = new Readability(doc2 as never).parse();
    } catch {
      article = null;
    }
    title =
      article?.title?.trim() ||
      metaContent(doc, ['meta[property="og:title"]', 'meta[name="twitter:title"]']) ||
      doc.querySelector("title")?.textContent?.trim() ||
      "";
    author =
      article?.byline?.trim() ||
      metaContent(doc, ['meta[name="author"]', 'meta[property="article:author"]']);
    siteName =
      article?.siteName?.trim() ||
      metaContent(doc, ['meta[property="og:site_name"]']) ||
      host;
    publishedAt =
      article?.publishedTime?.trim() ||
      metaContent(doc, [
        'meta[property="article:published_time"]',
        'meta[name="date"]',
        'meta[name="publishdate"]',
      ]) ||
      doc.querySelector("time[datetime]")?.getAttribute("datetime") ||
      null;
    excerpt =
      article?.excerpt?.trim() ||
      metaContent(doc, ['meta[property="og:description"]', 'meta[name="description"]']);
    if (article?.content && (article.textContent ?? "").trim().length >= 120) {
      const { document: doc3 } = parseHTML(
        `<!DOCTYPE html><html><body>${article.content}</body></html>`,
      );
      contentRoot = (doc3 as unknown as El).querySelector("body");
    } else {
      // 语义标签兜底：article/main/常见正文容器取文本最长者
      const candidates = [
        "article", "main", '[role="main"]', ".post-content",
        ".article-content", ".entry-content", "#content", "body",
      ];
      let best: El | null = null;
      let bestLen = 0;
      for (const sel of candidates) {
        for (const el of Array.from(doc.querySelectorAll(sel))) {
          const len = (el.textContent ?? "").trim().length;
          if (len > bestLen) {
            best = el;
            bestLen = len;
          }
        }
      }
      contentRoot = best;
    }
  }

  if (!contentRoot) throw clipFail("没提取到正文，这个页面可能需要登录或靠脚本渲染");
  const imageUrls: string[] = [];
  const bodyBlocks = blocksOf(contentRoot, finalUrl, imageUrls);
  const bodyText = bodyBlocks
    .map((b) => inlineText(((b as Record<string, unknown>).content as Inline[]) ?? []))
    .join("")
    .trim();
  if (bodyText.length < 30 && imageUrls.length === 0) {
    throw clipFail("没提取到正文，这个页面可能需要登录或靠脚本渲染");
  }
  title = cleanTitle(title) || host;

  // 页首来源信息块：作者/站点/时间 + 原文链接（属性行另有 sourceUrl）
  const metaParts = [author, siteName, publishedAt?.slice(0, 10)]
    .filter((v): v is string => Boolean(v && v.trim()))
    .map((v) => v.trim());
  const header = block("quote", [
    textInline(`🔖 剪藏自${metaParts.length ? " " + metaParts.join(" · ") : ""} · `),
    { type: "link", href: finalUrl, content: [textInline("查看原文")] },
  ]);
  const blocks = [header, block("divider", undefined), ...bodyBlocks];

  return {
    meta: {
      title,
      author: author?.trim() || null,
      siteName: siteName?.trim() || null,
      publishedAt: publishedAt?.trim() || null,
      excerpt: excerpt?.trim().slice(0, 500) || null,
      sourceUrl: finalUrl,
      isWechat,
    },
    blocks,
    imageUrls,
    snapshotHtml: sanitizeSnapshot(html, finalUrl),
  };
}
