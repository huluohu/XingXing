/** 协作者颜色：邮箱哈希取色板，同账号跨端同色。
 * 独立小模块：评论面板等只需取色，不应拖入 collab 的 Yjs/Hocuspocus。 */
const PALETTE = [
  "#d63a2a", "#2563eb", "#059669", "#d97706",
  "#7c3aed", "#db2777", "#0891b2", "#65a30d",
];
export function userColor(seed: string): string {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return PALETTE[h % PALETTE.length];
}
