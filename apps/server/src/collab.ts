// M2b 实时同步：Hocuspocus WebSocket（文档 CRDT）+ 元数据事件广播枢纽。
// 文档名 page:<pageId>；鉴权用现有 access token + 工作区成员校验，
// viewer 只读（connectionConfig.readOnly，服务端丢弃更新）。
// 持久化：Database 扩展 fetch/store 整快照到 page_docs.yjs_state，
// Hocuspocus 自带防抖（2s/最长 10s）节流落盘；store 内部 catch，
// 绝不把异常抛给框架（否则文档可能永不落盘，见调研报告）。
import { Hocuspocus } from "@hocuspocus/server";
import { Database } from "@hocuspocus/extension-database";
import type { WebSocket } from "ws";

export interface CollabUser {
  id: string;
  email: string;
  name: string;
}

export interface CollabDeps {
  /** access token → 用户；无效/过期返回 null。 */
  verifyToken: (token: string) => Promise<CollabUser | null>;
  /** 用户对某页的角色；非成员/页不存在返回 null。 */
  roleForPage: (
    userId: string,
    pageId: string,
  ) => Promise<{ role: string; workspaceId: string } | null>;
  fetchState: (pageId: string) => Promise<Uint8Array | null>;
  storeState: (pageId: string, state: Uint8Array) => Promise<void>;
  log: (msg: string, err?: unknown) => void;
}

export function pageIdFromDocName(documentName: string): string | null {
  return documentName.startsWith("page:") ? documentName.slice(5) : null;
}

export function createCollab(deps: CollabDeps): Hocuspocus {
  const authorize = async (token: string, documentName: string) => {
    const pageId = pageIdFromDocName(documentName);
    if (!pageId) throw new Error("unknown document");
    const user = await deps.verifyToken(token);
    if (!user) throw new Error("unauthorized");
    const grant = await deps.roleForPage(user.id, pageId);
    if (!grant) throw new Error("forbidden");
    return { user, pageId, role: grant.role, workspaceId: grant.workspaceId };
  };

  return new Hocuspocus({
    debounce: 2000,
    maxDebounce: 10000,
    quiet: process.env.COLLAB_QUIET === "true",
    extensions: [
      new Database({
        fetch: async ({ documentName }) => {
          const pageId = pageIdFromDocName(documentName);
          if (!pageId) return null;
          try {
            return await deps.fetchState(pageId);
          } catch (err) {
            deps.log(`collab fetch failed ${documentName}`, err);
            return null;
          }
        },
        store: async ({ documentName, state }) => {
          const pageId = pageIdFromDocName(documentName);
          if (!pageId) return;
          try {
            await deps.storeState(pageId, state);
          } catch (err) {
            // 页面可能已被彻底删除（FK 失败）：吞掉并告警，不抛框架
            deps.log(`collab store failed ${documentName}`, err);
          }
        },
      }),
    ],
    async onAuthenticate({ token, documentName, connectionConfig, context }) {
      const grant = await authorize(token, documentName);
      connectionConfig.readOnly = grant.role === "viewer";
      Object.assign(context as Record<string, unknown>, grant);
    },
    async onTokenSync({ token, documentName, connectionConfig }) {
      // 长连接中途复查：token 过期/被踢出工作区即断开
      const grant = await authorize(token, documentName);
      connectionConfig.readOnly = grant.role === "viewer";
    },
  });
}

/* ---------- 元数据事件广播（页面树/标题/数据库等变更通知） ---------- */

export interface MetaEvent {
  type: "meta";
  kind: string;
  id?: string;
  /** 发起端 clientId，客户端据此忽略自己的事件，避免回声刷新。 */
  origin?: string;
  at: number;
}

interface EventClient {
  ws: WebSocket;
  workspaceId: string;
  user: CollabUser;
  clientId: string;
}

/**
 * 工作区级事件枢纽：REST 变更成功后 broadcast，客户端收到后增量重拉
 * （元数据冲突策略 last-write-wins，服务端 updated_at 为准）。
 * 同时维护工作区在线成员（presence），供状态条/头像显示。
 */
export class EventsHub {
  private clients = new Set<EventClient>();

  constructor(
    private log: (msg: string, err?: unknown) => void = () => {},
  ) {}

  add(ws: WebSocket, workspaceId: string, user: CollabUser, clientId: string) {
    const client: EventClient = { ws, workspaceId, user, clientId };
    this.clients.add(client);
    const drop = () => {
      if (this.clients.delete(client)) this.broadcastPresence(workspaceId);
    };
    ws.on("close", drop);
    ws.on("error", drop);
    this.send(ws, { type: "hello", at: Date.now() });
    this.broadcastPresence(workspaceId);
    return client;
  }

  private send(ws: WebSocket, payload: unknown) {
    if (ws.readyState === ws.OPEN) {
      try {
        ws.send(JSON.stringify(payload));
      } catch (err) {
        this.log("事件广播发送失败", err);
      }
    }
  }

  broadcast(
    workspaceId: string,
    event: Omit<MetaEvent, "type" | "at">,
    /** 页面级权限过滤（M2c）：无权页面事件不下发给该用户。 */
    canSee?: (userId: string) => Promise<boolean>,
  ) {
    const payload: MetaEvent = { type: "meta", at: Date.now(), ...event };
    for (const c of this.clients) {
      if (c.workspaceId !== workspaceId) continue;
      if (!canSee) {
        this.send(c.ws, payload);
      } else {
        void canSee(c.user.id)
          .then((ok) => {
            if (ok) this.send(c.ws, payload);
          })
          .catch((err) => this.log("事件广播权限过滤失败", err));
      }
    }
  }

  private broadcastPresence(workspaceId: string) {
    const byUser = new Map<string, CollabUser>();
    for (const c of this.clients) {
      if (c.workspaceId === workspaceId) byUser.set(c.user.id, c.user);
    }
    const payload = {
      type: "presence",
      users: [...byUser.values()].map((u) => ({
        id: u.id,
        email: u.email,
        name: u.name,
      })),
      at: Date.now(),
    };
    for (const c of this.clients) {
      if (c.workspaceId === workspaceId) this.send(c.ws, payload);
    }
  }
}
