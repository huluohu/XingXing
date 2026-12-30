// M2b 客户端实时同步：Yjs 文档 + Hocuspocus Provider + y-indexeddb 离线持久化。
// 只在联机模式打开页面时建 Y.Doc；单机模式不依赖 Yjs（JSON 存储照常，
// 绑定上行时再由 blocksToYDoc 生成状态，见 sync/bind.ts）。
import * as Y from "yjs";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { IndexeddbPersistence } from "y-indexeddb";
import type { ServerSession } from "../storage/api";

export type CollabUser = { name: string; color: string } & Record<string, string>;

export interface PresenceUser {
  id?: string;
  name: string;
  color: string;
}

export type SyncStatus = "local" | "synced" | "syncing" | "offline";

/** 协作者颜色：邮箱哈希取色板，同账号跨端同色。 */
const PALETTE = [
  "#d63a2a", "#2563eb", "#059669", "#d97706",
  "#7c3aed", "#db2777", "#0891b2", "#65a30d",
];
export function userColor(seed: string): string {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

export function wsBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/^http/i, "ws");
}

export interface PageCollab {
  doc: Y.Doc;
  provider: HocuspocusProvider;
  user: CollabUser;
  /** provider 首次同步完成（服务端状态已合并进本地 doc）。 */
  synced: Promise<void>;
  destroy: () => void;
}

/**
 * 打开一页的协作会话：本地 y-indexeddb 先恢复离线改动，
 * Provider 连服务端合并；离线编辑留在本地，重连自动合并（CRDT 不丢字）。
 */
export function openPageCollab(
  session: ServerSession,
  pageId: string,
  opts: {
    onStatus?: (status: "connected" | "disconnected" | "connecting") => void;
    onPresence?: (users: PresenceUser[]) => void;
  } = {},
): PageCollab {
  const doc = new Y.Doc();
  const persistence = new IndexeddbPersistence(`xx-yjs-${pageId}`, doc);
  const user: CollabUser = {
    name: session.email.split("@")[0] || session.email,
    color: userColor(session.email),
  };
  const provider = new HocuspocusProvider({
    url: `${wsBaseUrl(session.baseUrl)}/collab`,
    name: `page:${pageId}`,
    document: doc,
    token: session.accessToken,
    onStatus: ({ status }) => opts.onStatus?.(status),
  });
  provider.awareness?.setLocalStateField("user", user);

  const emitPresence = () => {
    if (!opts.onPresence || !provider.awareness) return;
    const users: PresenceUser[] = [];
    provider.awareness.getStates().forEach((state) => {
      const u = (state as { user?: PresenceUser }).user;
      if (u?.name) users.push(u);
    });
    opts.onPresence(users);
  };
  provider.awareness?.on("change", emitPresence);

  const synced = new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        resolve();
      }
    };
    provider.on("synced", finish);
    // 离线打开也不能无限等：本地持久化恢复后即可编辑，合并在重连时发生
    void persistence.whenSynced.then(() => window.setTimeout(finish, 2500));
  });

  return {
    doc,
    provider,
    user,
    synced,
    destroy: () => {
      provider.awareness?.off("change", emitPresence);
      provider.destroy();
      void persistence.destroy();
      doc.destroy();
    },
  };
}

/* ---------- 元数据事件连接（页面树/数据库变更广播 + 在线成员） ---------- */

export interface MetaEventMsg {
  type: "meta" | "presence" | "hello";
  kind?: string;
  id?: string;
  origin?: string;
  users?: { id: string; email: string; name: string }[];
}

export function connectEvents(
  session: ServerSession,
  clientId: string,
  opts: {
    onEvent: (event: MetaEventMsg) => void;
    onStatus: (online: boolean) => void;
  },
): () => void {
  let ws: WebSocket | null = null;
  let closed = false;
  let retry = 0;
  let timer: number | null = null;

  const connect = () => {
    if (closed) return;
    const url =
      `${wsBaseUrl(session.baseUrl)}/events?workspaceId=${encodeURIComponent(session.workspaceId)}` +
      `&token=${encodeURIComponent(session.accessToken)}&clientId=${encodeURIComponent(clientId)}`;
    ws = new WebSocket(url);
    ws.onopen = () => {
      retry = 0;
      opts.onStatus(true);
    };
    ws.onmessage = (e) => {
      try {
        opts.onEvent(JSON.parse(e.data as string) as MetaEventMsg);
      } catch {
        /* 忽略坏帧 */
      }
    };
    ws.onclose = () => {
      opts.onStatus(false);
      if (closed) return;
      retry = Math.min(retry + 1, 6);
      timer = window.setTimeout(connect, 1000 * 2 ** retry);
    };
    ws.onerror = () => ws?.close();
  };
  connect();

  return () => {
    closed = true;
    if (timer) window.clearTimeout(timer);
    ws?.close();
  };
}
