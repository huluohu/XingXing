// 迷谷品牌配色：6 种 Logo 配色（五叶树）+ 对应配色主题 + 吉祥物围巾色。
// Logo/吉祥物图在 public/brand/；配色主题变量组在 styles.css
// [data-theme="brand-<id>"]。桌面系统图标（Dock/任务栏/安装包）是构建时
// 固定的朱砂版，运行时只能换应用内显示的 Logo 与网页 favicon。
export type LogoColorId =
  | "zhusha"
  | "shenqing"
  | "mosong"
  | "zanglan"
  | "nuancheng"
  | "zitang";

export interface LogoColor {
  id: LogoColorId;
  name: string;
  /** 品牌色（Logo 底色） */
  hex: string;
  logo: string;
  mascot: string;
}

export const LOGO_COLORS: LogoColor[] = [
  { id: "zhusha", name: "朱砂", hex: "#D63A2A", logo: "/brand/logo-zhusha.png", mascot: "/brand/mascot-zhusha.webp" },
  { id: "shenqing", name: "深青", hex: "#124D5C", logo: "/brand/logo-shenqing.png", mascot: "/brand/mascot-shenqing.webp" },
  { id: "mosong", name: "墨松", hex: "#183428", logo: "/brand/logo-mosong.png", mascot: "/brand/mascot-mosong.webp" },
  { id: "zanglan", name: "藏蓝", hex: "#1B2A52", logo: "/brand/logo-zanglan.png", mascot: "/brand/mascot-zanglan.webp" },
  { id: "nuancheng", name: "暖橙", hex: "#D96C27", logo: "/brand/logo-nuancheng.png", mascot: "/brand/mascot-nuancheng.webp" },
  { id: "zitang", name: "紫棠", hex: "#6B2D5B", logo: "/brand/logo-zitang.png", mascot: "/brand/mascot-zitang.webp" },
];

export const DEFAULT_LOGO_COLOR: LogoColorId = "zhusha";

const LOGO_COLOR_KEY = "migu-logo-color";
/** 主题跟随 Logo 配色开关（默认开，存 "0" 为关）。 */
const FOLLOW_KEY = "migu-theme-follow-logo";

export function isLogoColorId(v: string | null): v is LogoColorId {
  return LOGO_COLORS.some((c) => c.id === v);
}

export function logoColorOf(id: LogoColorId): LogoColor {
  return LOGO_COLORS.find((c) => c.id === id) ?? LOGO_COLORS[0];
}

export function loadLogoColor(): LogoColorId {
  try {
    const saved = localStorage.getItem(LOGO_COLOR_KEY);
    return isLogoColorId(saved) ? saved : DEFAULT_LOGO_COLOR;
  } catch {
    return DEFAULT_LOGO_COLOR;
  }
}

export function saveLogoColor(id: LogoColorId): void {
  try {
    localStorage.setItem(LOGO_COLOR_KEY, id);
  } catch {
    /* 存储不可用时只影响持久化 */
  }
}

export function loadFollowLogo(): boolean {
  try {
    return localStorage.getItem(FOLLOW_KEY) !== "0";
  } catch {
    return true;
  }
}

export function saveFollowLogo(on: boolean): void {
  try {
    localStorage.setItem(FOLLOW_KEY, on ? "1" : "0");
  } catch {
    /* 同上 */
  }
}

/** 配色主题 id（data-theme / migu-theme 存值），与 Logo 配色一一对应。 */
export function brandThemeId(id: LogoColorId): string {
  return `brand-${id}`;
}

export function isBrandTheme(v: string | null): boolean {
  return !!v && v.startsWith("brand-") && isLogoColorId(v.slice(6));
}

/** 网页 favicon 跟随 Logo 配色（桌面系统图标改不了，见文件头）。 */
export function applyFavicon(id: LogoColorId): void {
  const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (link) link.href = logoColorOf(id).logo;
  const meta = document.querySelector<HTMLMetaElement>(
    'meta[name="theme-color"]',
  );
  if (meta) meta.content = logoColorOf(id).hex;
}
