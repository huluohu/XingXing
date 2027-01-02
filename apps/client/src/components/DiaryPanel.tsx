/**
 * 日记与每日笔记（P3a）。
 * 数据模型：日记页 = 普通页，tags 含「日记」+ 日期标签 YYYY-MM-DD；
 * 心情/习惯打卡存 tags 前缀「心情:😊」「习惯:阅读」，不新增表结构，
 * 单机/联机/导出全兼容。归档：日记父页 → 年月页 → 日记页（页面树折叠）。
 * 性能：日历只渲染 42 格、年历热力图 365 格单次渲染、最近列表增量加载，
 * 不随日记总量全量渲染。
 */
import { useMemo, useState } from "react";
import { CalendarDays, ChevronLeft, ChevronRight, X } from "lucide-react";
import type { PageMeta } from "@migu/core";

export const DIARY_TAG = "日记";
export const MOODS = ["😄", "🙂", "😐", "😔", "😤"] as const;
export const HABITS = ["阅读", "运动", "早睡", "写作", "冥想"] as const;

export function diaryDateKey(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function diaryTitle(key: string): string {
  const [y, m, d] = key.split("-").map(Number);
  const week = "日一二三四五六"[new Date(y, m - 1, d).getDay()];
  return `${key} 周${week}`;
}

/** 日记模板：今日记事 / 感恩 / 明日计划。 */
export function diaryTemplateBlocks(key: string): unknown[] {
  const text = (t: string) => [{ type: "text", text: t, styles: {} }];
  return [
    {
      id: `diary-h1-${key}`,
      type: "heading",
      props: { level: 2 },
      content: text("今日记事"),
      children: [],
    },
    {
      id: `diary-body-${key}`,
      type: "paragraph",
      props: {},
      content: text(""),
      children: [],
    },
    {
      id: `diary-h2-${key}`,
      type: "heading",
      props: { level: 2 },
      content: text("感恩"),
      children: [],
    },
    {
      id: `diary-grateful-${key}`,
      type: "bulletListItem",
      props: {},
      content: text(""),
      children: [],
    },
    {
      id: `diary-h3-${key}`,
      type: "heading",
      props: { level: 2 },
      content: text("明日计划"),
      children: [],
    },
    {
      id: `diary-plan-${key}`,
      type: "checkListItem",
      props: { checked: false },
      content: text(""),
      children: [],
    },
  ];
}

export function isDiaryPage(p: PageMeta): boolean {
  return (p.tags ?? []).includes(DIARY_TAG) && diaryDateOf(p) !== null;
}

export function diaryDateOf(p: PageMeta): string | null {
  const tag = (p.tags ?? []).find((t) => /^\d{4}-\d{2}-\d{2}$/.test(t));
  return tag ?? null;
}

interface Props {
  pages: PageMeta[];
  /** 打开（不存在则创建）某日日记。 */
  onOpenDate: (key: string) => Promise<void>;
  /** 心情/习惯打卡写回 tags。 */
  onToggleTag: (page: PageMeta, tag: string, exclusivePrefix?: string) => void;
  onClose: () => void;
}

export default function DiaryPanel({ pages, onOpenDate, onToggleTag, onClose }: Props) {
  const todayKey = diaryDateKey(new Date());
  const [cursor, setCursor] = useState(() => {
    const now = new Date();
    return { year: now.getFullYear(), month: now.getMonth() };
  });
  const [showYear, setShowYear] = useState(false);
  const [listLimit, setListLimit] = useState(30);
  const [busy, setBusy] = useState(false);

  const diaryByDate = useMemo(() => {
    const map = new Map<string, PageMeta>();
    for (const p of pages) {
      if (p.deletedAt !== null) continue;
      const key = diaryDateOf(p);
      if (key && (p.tags ?? []).includes(DIARY_TAG)) map.set(key, p);
    }
    return map;
  }, [pages]);

  const recent = useMemo(
    () =>
      [...diaryByDate.entries()]
        .sort((a, b) => b[0].localeCompare(a[0]))
        .slice(0, listLimit),
    [diaryByDate, listLimit],
  );

  const todayPage = diaryByDate.get(todayKey) ?? null;
  const todayMood = (todayPage?.tags ?? []).find((t) => t.startsWith("心情:"));
  const todayHabits = new Set(
    (todayPage?.tags ?? []).filter((t) => t.startsWith("习惯:")),
  );

  const open = async (key: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await onOpenDate(key);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  /* 月历 42 格（周一起始） */
  const cells = useMemo(() => {
    const first = new Date(cursor.year, cursor.month, 1);
    const startOffset = (first.getDay() + 6) % 7;
    const start = new Date(cursor.year, cursor.month, 1 - startOffset);
    return Array.from({ length: 42 }, (_, i) => {
      const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
      return {
        key: diaryDateKey(d),
        day: d.getDate(),
        inMonth: d.getMonth() === cursor.month,
      };
    });
  }, [cursor]);

  /* 年历热力图：当年 365/366 格 */
  const yearCells = useMemo(() => {
    if (!showYear) return [];
    const year = cursor.year;
    const days = (Date.UTC(year + 1, 0, 1) - Date.UTC(year, 0, 1)) / 86400000;
    return Array.from({ length: days }, (_, i) => {
      const d = new Date(year, 0, 1 + i);
      const key = diaryDateKey(d);
      return { key, has: diaryByDate.has(key) };
    });
  }, [showYear, cursor.year, diaryByDate]);

  const moveMonth = (delta: number) =>
    setCursor((c) => {
      const d = new Date(c.year, c.month + delta, 1);
      return { year: d.getFullYear(), month: d.getMonth() };
    });

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal diary-modal"
        role="dialog" aria-modal="true"
        aria-label="日记"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="share-head">
          <span>
            <CalendarDays size={16} strokeWidth={1.9} /> 日记
          </span>
          <button className="icon-btn" aria-label="关闭" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="diary-today-row">
          <button
            className="primary-btn"
            data-testid="diary-today"
            disabled={busy}
            onClick={() => void open(todayKey)}
          >
            {todayPage ? "打开今日日记" : "写今日日记"}
          </button>
          <span className="diary-streak">
            已记录 {diaryByDate.size} 天
          </span>
        </div>

        {todayPage && (
          <div className="diary-checkin" data-testid="diary-checkin">
            <div className="diary-checkin-row">
              <span className="diary-checkin-label">心情</span>
              {MOODS.map((mood) => (
                <button
                  key={mood}
                  type="button"
                  className={"diary-mood" + (todayMood === `心情:${mood}` ? " on" : "")}
                  aria-label={`心情 ${mood}`}
                  aria-pressed={todayMood === `心情:${mood}`}
                  onClick={() => onToggleTag(todayPage, `心情:${mood}`, "心情:")}
                >
                  {mood}
                </button>
              ))}
            </div>
            <div className="diary-checkin-row">
              <span className="diary-checkin-label">习惯</span>
              {HABITS.map((habit) => (
                <button
                  key={habit}
                  type="button"
                  className={"diary-habit" + (todayHabits.has(`习惯:${habit}`) ? " on" : "")}
                  aria-pressed={todayHabits.has(`习惯:${habit}`)}
                  onClick={() => onToggleTag(todayPage, `习惯:${habit}`)}
                >
                  {habit}
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="diary-cal-head">
          <button className="icon-btn" aria-label="上个月" onClick={() => moveMonth(-1)}>
            <ChevronLeft size={16} />
          </button>
          <span className="diary-cal-title">
            {cursor.year} 年 {cursor.month + 1} 月
          </span>
          <button className="icon-btn" aria-label="下个月" onClick={() => moveMonth(1)}>
            <ChevronRight size={16} />
          </button>
          <button
            className="ghost-btn small diary-year-toggle"
            aria-pressed={showYear}
            onClick={() => setShowYear((v) => !v)}
          >
            {showYear ? "月历" : "年历回顾"}
          </button>
        </div>

        {!showYear ? (
          <div className="diary-cal" data-testid="diary-calendar">
            {"一二三四五六日".split("").map((w) => (
              <span key={w} className="diary-cal-week">
                {w}
              </span>
            ))}
            {cells.map((cell) => {
              const has = diaryByDate.has(cell.key);
              return (
                <button
                  key={cell.key}
                  type="button"
                  data-date={cell.key}
                  className={
                    "diary-cal-day" +
                    (cell.inMonth ? "" : " out") +
                    (cell.key === todayKey ? " today" : "") +
                    (has ? " has" : "")
                  }
                  aria-label={`${cell.key}${has ? "（有日记）" : ""}`}
                  onClick={() => void open(cell.key)}
                >
                  {cell.day}
                  {has && <span className="diary-dot" />}
                </button>
              );
            })}
          </div>
        ) : (
          <div className="diary-year" data-testid="diary-year">
            {yearCells.map((cell) => (
              <button
                key={cell.key}
                type="button"
                data-date={cell.key}
                title={cell.key}
                aria-label={cell.key}
                className={"diary-year-cell" + (cell.has ? " has" : "")}
                onClick={() => void open(cell.key)}
              />
            ))}
          </div>
        )}

        {recent.length > 0 && (
          <div className="diary-recent">
            <div className="diary-recent-title">最近日记</div>
            {recent.map(([key, page]) => (
              <button
                key={key}
                type="button"
                className="diary-recent-row"
                onClick={() => void open(key)}
              >
                <span>{page.title || diaryTitle(key)}</span>
                <span className="diary-recent-tags">
                  {(page.tags ?? [])
                    .filter((t) => t.startsWith("心情:") || t.startsWith("习惯:"))
                    .map((t) => t.slice(3))
                    .join(" · ")}
                </span>
              </button>
            ))}
            {diaryByDate.size > listLimit && (
              <button
                type="button"
                className="ghost-btn small"
                onClick={() => setListLimit((v) => v + 30)}
              >
                加载更多（共 {diaryByDate.size} 天）
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
