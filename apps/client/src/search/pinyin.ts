// 拼音字段与单页索引构建：pinyin-pro（词组级多音字消歧：备份 beifen、
// 迁移 qianyi、银行 yinhang）体积约 450KB min，不进首屏主包——
// 本模块只被索引 Worker 静态引入，主线程增量重索引时动态 import 懒加载。
// 与服务端 apps/server/src/search.ts pinyinFields 同实现（含片段缓存）。
import { pinyin } from "pinyin-pro";
import type { PageMeta } from "@xingxing/core";
import { extractText, indexTerms, type PageIndexRecord } from "./core";

const HAN_RUN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;
// 汉字片段 → 拼音缓存：正文句式大量重复，索引构建/重建时命中率很高。
// 片段内词组消歧不受影响（词组不跨标点/拉丁边界）。
const pinyinCache = new Map<string, { full: string; initials: string }>();
function pinyinOfRun(run: string): { full: string; initials: string } {
  const hit = pinyinCache.get(run);
  if (hit) return hit;
  // pinyin-pro type:"array" 与 [...run] 逐字对齐；ü 写 v（与输入 lvse 一致）
  const arr = pinyin(run, { toneType: "none", type: "array" });
  const chars = [...run];
  let full = "";
  let initials = "";
  for (let i = 0; i < chars.length; i++) {
    const py = (arr[i] ?? "").toLowerCase().replace(/ü/g, "v");
    if (!/^[a-z]+$/.test(py)) continue;
    full += py;
    initials += py[0];
  }
  const out = { full, initials };
  if (pinyinCache.size > 20000) pinyinCache.clear();
  pinyinCache.set(run, out);
  return out;
}

export function pinyinFields(text: string): { full: string; initials: string } {
  let full = "";
  let initials = "";
  for (const m of text.matchAll(HAN_RUN_RE)) {
    const r = pinyinOfRun(m[0]);
    full += r.full;
    initials += r.initials;
  }
  return { full, initials };
}

export function buildPageIndex(
  page: Pick<PageMeta, "id" | "title" | "icon" | "updatedAt">,
  content: unknown,
): PageIndexRecord {
  const bodyText = extractText(content);
  const tp = pinyinFields(page.title);
  const bp = pinyinFields(bodyText);
  return {
    pageId: page.id,
    title: page.title,
    icon: page.icon,
    bodyText,
    titlePinyin: tp.full,
    titleInitials: tp.initials,
    bodyInitials: bp.initials,
    terms: indexTerms(page.title, bodyText, tp.full, tp.initials, bp.initials),
    updatedAt: page.updatedAt,
  };
}
