// 设置「自动化」页签（P2c）：Webhook 管理 + 数据库自动化规则 + 双日志。
// 仅联机可用（派发与触发都在服务端）；单机明示需连接服务端。
// 权限：Webhook 需工作区 admin/owner；规则 member 可读、admin 可写（服务端校验，
// 这里如实展示 403 原因，不假装可用）。
import { humanizeError, logDegraded } from "../errors";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Copy,
  LoaderCircle,
  Play,
  Plus,
  RefreshCw,
  Trash2,
  Webhook,
  Zap,
} from "lucide-react";
import type { DatabaseDef, PageMeta, PropertyDef } from "@xingxing/core";
import type { ApiStorage } from "../storage/api";

const EVENT_LABELS: Record<string, string> = {
  "page.created": "页面创建",
  "page.updated": "页面更新",
  "page.deleted": "页面删除",
  "comment.created": "新评论",
  "database.row_changed": "数据库行变更",
  "share.viewed": "分享页被访问",
  "automation.triggered": "自动化触发",
  ping: "测试 ping",
};
const ALL_EVENTS = Object.keys(EVENT_LABELS).filter((e) => e !== "ping");

interface WebhookRow {
  id: string;
  url: string;
  events: string[];
  enabled: boolean;
  createdAt: number;
  secret?: string;
}
interface DeliveryRow {
  id: string;
  webhookId: string;
  eventType: string;
  status: string;
  attempts: number;
  lastStatusCode: number | null;
  lastError: string | null;
  createdAt: number;
}
interface RuleRow {
  id: string;
  databaseId: string;
  name: string;
  trigger: { propertyId: string; toValue: unknown };
  actions: {
    type: string;
    text?: string;
    propertyId?: string;
    value?: unknown;
  }[];
  enabled: boolean;
  createdAt: number;
}
interface LogRow {
  id: string;
  ruleId: string;
  rowPageId: string | null;
  status: string;
  detail: string;
  createdAt: number;
}

function fmtTime(ts: number): string {
  return new Date(ts).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function AutomationPane(props: {
  api: ApiStorage | null;
  workspaceId: string;
  toast: (msg: string) => void;
}) {
  const { api, workspaceId } = props;
  const [webhooks, setWebhooks] = useState<WebhookRow[]>([]);
  const [deliveries, setDeliveries] = useState<DeliveryRow[]>([]);
  const [rules, setRules] = useState<RuleRow[]>([]);
  const [logs, setLogs] = useState<LogRow[]>([]);
  const [databases, setDatabases] = useState<PageMeta[]>([]);
  const [defs, setDefs] = useState<Record<string, DatabaseDef>>({});
  const [hookError, setHookError] = useState("");
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);

  /* 新建 Webhook 表单 */
  const [newUrl, setNewUrl] = useState("");
  const [newEvents, setNewEvents] = useState<string[]>([
    "page.created",
    "automation.triggered",
  ]);
  const [createdSecret, setCreatedSecret] = useState<{
    url: string;
    secret: string;
  } | null>(null);

  /* 新建规则表单 */
  const [ruleName, setRuleName] = useState("");
  const [ruleDb, setRuleDb] = useState("");
  const [triggerProp, setTriggerProp] = useState("");
  const [triggerValue, setTriggerValue] = useState("");
  const [actComment, setActComment] = useState(true);
  const [commentText, setCommentText] = useState("");
  const [actSetProp, setActSetProp] = useState(false);
  const [setPropId, setSetPropId] = useState("");
  const [setPropValue, setSetPropValue] = useState("");
  const [actWebhook, setActWebhook] = useState(false);

  const load = useCallback(async () => {
    if (!api) return;
    setLoading(true);
    try {
      const [pagesR, rulesR, logsR] = await Promise.all([
        api.call<{ pages: PageMeta[] }>(
          "GET",
          `/api/workspaces/${workspaceId}/pages`,
        ),
        api.call<{ rules: RuleRow[] }>(
          "GET",
          `/api/workspaces/${workspaceId}/automation-rules`,
        ),
        api.call<{ logs: LogRow[] }>(
          "GET",
          `/api/workspaces/${workspaceId}/automation-logs?limit=30`,
        ),
      ]);
      const dbs = pagesR.pages.filter(
        (p) => p.kind === "database" && p.deletedAt === null,
      );
      setDatabases(dbs);
      setRules(rulesR.rules);
      setLogs(logsR.logs);
      // 规则涉及的数据库定义（列表摘要用）
      const needDefs = [...new Set(rulesR.rules.map((r) => r.databaseId))];
      const loaded: Record<string, DatabaseDef> = {};
      for (const id of needDefs) {
        try {
          const r = await api.call<{ database: { def: DatabaseDef } | null }>(
            "GET",
            `/api/pages/${id}/database`,
          );
          if (r.database) loaded[id] = r.database.def;
        } catch (e) {
          /* 定义读不到时摘要降级显示 id，留日志 */
          logDegraded("自动化规则数据库定义读取失败", e);
        }
      }
      setDefs((prev) => ({ ...prev, ...loaded }));
      try {
        const [hooksR, deliveriesR] = await Promise.all([
          api.call<{ webhooks: WebhookRow[] }>(
            "GET",
            `/api/workspaces/${workspaceId}/webhooks`,
          ),
          api.call<{ deliveries: DeliveryRow[] }>(
            "GET",
            `/api/workspaces/${workspaceId}/webhook-deliveries?limit=30`,
          ),
        ]);
        setWebhooks(hooksR.webhooks);
        setDeliveries(deliveriesR.deliveries);
        setHookError("");
      } catch (e) {
        setHookError(
          (e as { status?: number }).status === 403
            ? "Webhook 管理需要工作区管理员权限，你当前的角色只能查看自动化规则。"
            : humanizeError(e, "Webhook 列表载入失败"),
        );
      }
    } catch (e) {
      props.toast(humanizeError(e));
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, workspaceId]);

  useEffect(() => {
    void load();
  }, [load]);

  /* 选数据库后拉定义，填充触发/动作属性下拉 */
  useEffect(() => {
    if (!api || !ruleDb || defs[ruleDb]) return;
    void api
      .call<{ database: { def: DatabaseDef } | null }>(
        "GET",
        `/api/pages/${ruleDb}/database`,
      )
      .then((r) => {
        if (r.database) {
          setDefs((prev) => ({ ...prev, [ruleDb]: r.database!.def }));
        }
      })
      .catch((e) => props.toast(humanizeError(e, "数据库定义载入失败，属性下拉暂不可用")));
  }, [api, ruleDb, defs]);

  const ruleDef = ruleDb ? defs[ruleDb] : undefined;
  const selectProps: PropertyDef[] = useMemo(
    () =>
      (ruleDef?.properties ?? []).filter(
        (p) => p.type === "select" || p.type === "multiSelect",
      ),
    [ruleDef],
  );
  const triggerPropDef = selectProps.find((p) => p.id === triggerProp);
  const setPropDef = (ruleDef?.properties ?? []).find(
    (p) => p.id === setPropId,
  );

  if (!api) {
    return (
      <div data-testid="automation-pane">
        <p className="share-hint">
          Webhook 与自动化规则在服务端派发、触发，单机模式不可用。
          连接或绑定你的服务端后，这里可以配置：页面/评论/数据库变更时
          推送到 n8n 等外部系统，或让数据库行状态变化自动评论、改属性、发通知。
        </p>
        <p className="share-hint">
          单机功能不受影响；集成全档开放，连接自己的服务端即可用，不锁付费墙。
        </p>
      </div>
    );
  }

  const copyText = (text: string) =>
    void navigator.clipboard
      .writeText(text)
      .then(() => props.toast("已复制"));

  const createWebhook = async () => {
    if (!newUrl.trim() || newEvents.length === 0) {
      props.toast("填 URL 并至少选一个事件");
      return;
    }
    setBusy(true);
    try {
      const r = await api.call<{ webhook: WebhookRow }>(
        "POST",
        `/api/workspaces/${workspaceId}/webhooks`,
        { url: newUrl.trim(), events: newEvents },
      );
      if (r.webhook.secret) {
        setCreatedSecret({ url: r.webhook.url, secret: r.webhook.secret });
      }
      setNewUrl("");
      props.toast("Webhook 已创建");
      await load();
    } catch (e) {
      props.toast(humanizeError(e));
    } finally {
      setBusy(false);
    }
  };

  const patchWebhook = async (id: string, patch: Record<string, unknown>) => {
    try {
      await api.call("PATCH", `/api/webhooks/${id}`, patch);
      await load();
    } catch (e) {
      props.toast(humanizeError(e));
    }
  };
  const testWebhook = async (id: string) => {
    try {
      await api.call("POST", `/api/webhooks/${id}/test`, {});
      props.toast("测试 ping 已发送，看下方发送日志确认送达");
      window.setTimeout(() => void load(), 800);
    } catch (e) {
      props.toast(humanizeError(e));
    }
  };
  const deleteWebhook = async (id: string) => {
    try {
      await api.call("DELETE", `/api/webhooks/${id}`);
      props.toast("Webhook 已删除");
      await load();
    } catch (e) {
      props.toast(humanizeError(e));
    }
  };

  const createRule = async () => {
    const actions: Record<string, unknown>[] = [];
    if (actComment) {
      if (!commentText.trim()) {
        props.toast("填评论内容，或取消「追加评论」");
        return;
      }
      actions.push({ type: "comment", text: commentText.trim() });
    }
    if (actSetProp) {
      if (!setPropId) {
        props.toast("选要修改的属性");
        return;
      }
      const value =
        setPropDef?.type === "checkbox"
          ? setPropValue === "true"
          : setPropDef?.type === "number"
            ? Number(setPropValue)
            : setPropValue;
      actions.push({ type: "set_property", propertyId: setPropId, value });
    }
    if (actWebhook) actions.push({ type: "webhook" });
    if (!ruleDb || !triggerProp || !triggerValue) {
      props.toast("选数据库、触发属性和目标值");
      return;
    }
    if (actions.length === 0) {
      props.toast("至少选一个动作");
      return;
    }
    setBusy(true);
    try {
      await api.call("POST", `/api/workspaces/${workspaceId}/automation-rules`, {
        databaseId: ruleDb,
        name: ruleName.trim(),
        // toValue 写单选选项名，服务端按名/ id 双命中
        trigger: { propertyId: triggerProp, toValue: triggerValue },
        actions,
      });
      setRuleName("");
      setCommentText("");
      props.toast("自动化规则已创建");
      await load();
    } catch (e) {
      props.toast(humanizeError(e));
    } finally {
      setBusy(false);
    }
  };

  const patchRule = async (id: string, patch: Record<string, unknown>) => {
    try {
      await api.call("PATCH", `/api/automation-rules/${id}`, patch);
      await load();
    } catch (e) {
      props.toast(humanizeError(e));
    }
  };
  const deleteRule = async (id: string) => {
    try {
      await api.call("DELETE", `/api/automation-rules/${id}`);
      props.toast("规则已删除");
      await load();
    } catch (e) {
      props.toast(humanizeError(e));
    }
  };

  const propName = (dbId: string, propId: string): string =>
    defs[dbId]?.properties.find((p) => p.id === propId)?.name ?? propId;
  const dbTitle = (dbId: string): string =>
    databases.find((d) => d.id === dbId)?.title || "数据库";
  const ruleSummary = (rule: RuleRow): string => {
    const acts = rule.actions
      .map((a) =>
        a.type === "comment"
          ? `评论「${a.text ?? ""}」`
          : a.type === "set_property"
            ? `改 ${propName(rule.databaseId, a.propertyId ?? "")} = ${String(a.value ?? "")}`
            : "发 Webhook",
      )
      .join("；");
    return `${dbTitle(rule.databaseId)} · ${propName(rule.databaseId, rule.trigger.propertyId)} 变为「${String(rule.trigger.toValue ?? "")}」→ ${acts}`;
  };

  return (
    <div data-testid="automation-pane">
      <div className="automation-head">
        <p className="share-hint">
          页面、评论、数据库变更推送到外部系统（n8n / Zapier / 自建服务），
          请求带 HMAC-SHA256 签名头 X-Xingxing-Signature 可验真；
          数据库行状态变化可自动评论、改属性、发通知。
          出于安全，接收地址默认不能指向内网/本机；自托管同局域网服务
          （如内网 n8n）需在服务端设置 ALLOW_PRIVATE_WEBHOOKS=1。
        </p>
        <button
          type="button"
          className="ghost-btn small"
          data-testid="automation-refresh"
          disabled={loading}
          onClick={() => void load()}
        >
          {loading ? (
            <LoaderCircle size={13} className="ai-spin" />
          ) : (
            <RefreshCw size={13} />
          )}
          刷新
        </button>
      </div>

      {/* ---------- Webhook ---------- */}
      <div className="share-label-row">
        <span className="share-label">
          <Webhook size={14} /> Webhook
        </span>
      </div>
      {hookError ? (
        <p className="share-hint" data-testid="webhook-forbidden">
          {hookError}
        </p>
      ) : (
        <>
          <div className="automation-form">
            <input
              data-testid="webhook-url"
              placeholder="接收地址，如 https://n8n.example.com/webhook/xxx"
              value={newUrl}
              spellCheck={false}
              onChange={(e) => setNewUrl(e.target.value)}
            />
            <div className="automation-events">
              {ALL_EVENTS.map((ev) => (
                <label key={ev} className="check-label">
                  <input
                    type="checkbox"
                    data-testid={`webhook-event-${ev}`}
                    checked={newEvents.includes(ev)}
                    onChange={(e) =>
                      setNewEvents((prev) =>
                        e.target.checked
                          ? [...prev, ev]
                          : prev.filter((x) => x !== ev),
                      )
                    }
                  />
                  {EVENT_LABELS[ev]}
                  <code>{ev}</code>
                </label>
              ))}
            </div>
            <button
              type="button"
              className="primary-btn small"
              data-testid="webhook-create"
              disabled={busy}
              onClick={() => void createWebhook()}
            >
              <Plus size={14} /> 创建 Webhook
            </button>
          </div>

          {createdSecret && (
            <div className="automation-secret" data-testid="webhook-secret">
              <p>
                签名密钥（只显示这一次，存到接收端验签）：
              </p>
              <div className="link-row">
                <input readOnly value={createdSecret.secret} aria-label="Webhook 签名密钥" />
                <button
                  type="button"
                  className="ghost-btn small"
                  onClick={() => copyText(createdSecret.secret)}
                >
                  <Copy size={14} /> 复制
                </button>
              </div>
              <p className="share-hint">
                验签：HMAC-SHA256(密钥, 原始请求体) 的十六进制，
                与请求头 X-Xingxing-Signature 的 sha256= 后缀比对。
              </p>
            </div>
          )}

          <div className="member-list">
            {webhooks.map((hook) => (
              <div className="member-row automation-row" key={hook.id} data-testid="webhook-row">
                <span className="member-meta">
                  <span className="member-name">{hook.url}</span>
                  <span className="member-email">
                    {hook.events.map((e) => EVENT_LABELS[e] ?? e).join(" · ")}
                    {hook.enabled ? "" : " · 已停用"}
                  </span>
                </span>
                <button
                  type="button"
                  className="ghost-btn small"
                  data-testid="webhook-test"
                  onClick={() => void testWebhook(hook.id)}
                >
                  <Play size={13} /> 测试发送
                </button>
                <button
                  type="button"
                  className={"switch" + (hook.enabled ? " on" : "")}
                  role="switch"
                  aria-checked={hook.enabled}
                  aria-label={`启用 Webhook ${hook.url}`}
                  onClick={() =>
                    void patchWebhook(hook.id, { enabled: !hook.enabled })
                  }
                >
                  <span />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="删除 Webhook"
                  title="删除"
                  onClick={() => void deleteWebhook(hook.id)}
                >
                  <Trash2 size={15} />
                </button>
              </div>
            ))}
            {webhooks.length === 0 && (
              <p className="share-hint">还没有 Webhook。</p>
            )}
          </div>

          <div className="share-label-row">
            <span className="share-label">发送日志</span>
          </div>
          <div className="automation-logs" data-testid="webhook-deliveries">
            {deliveries.map((d) => (
              <div className="automation-log-row" key={d.id}>
                <span className={`automation-status ${d.status}`}>
                  {d.status === "success"
                    ? "已送达"
                    : d.status === "failed"
                      ? "失败"
                      : "发送中"}
                </span>
                <span className="automation-log-main">
                  {EVENT_LABELS[d.eventType] ?? d.eventType}
                  <code>{d.eventType}</code>
                  {d.lastStatusCode ? ` · HTTP ${d.lastStatusCode}` : ""}
                  {d.lastError ? ` · ${d.lastError}` : ""}
                </span>
                <span className="automation-log-meta">
                  尝试 {d.attempts} 次 · {fmtTime(d.createdAt)}
                </span>
              </div>
            ))}
            {deliveries.length === 0 && (
              <p className="share-hint">还没有发送记录。</p>
            )}
          </div>
        </>
      )}

      {/* ---------- 自动化规则 ---------- */}
      <div className="share-label-row">
        <span className="share-label">
          <Zap size={14} /> 自动化规则
        </span>
      </div>
      <p className="share-hint">
        数据库行的单选属性变为目标值时触发。发 Webhook 动作经工作区
        Webhook 派发 automation.triggered 事件（在上方订阅）。
      </p>
      <div className="automation-form" data-testid="rule-form">
        <input
          data-testid="rule-name"
          placeholder="规则名（可空），如：任务完成通知"
          value={ruleName}
          onChange={(e) => setRuleName(e.target.value)}
        />
        <div className="automation-form-row">
          <select
            data-testid="rule-database"
            aria-label="数据库"
            value={ruleDb}
            onChange={(e) => {
              setRuleDb(e.target.value);
              setTriggerProp("");
              setTriggerValue("");
              setSetPropId("");
              setSetPropValue("");
            }}
          >
            <option value="">选数据库…</option>
            {databases.map((d) => (
              <option key={d.id} value={d.id}>
                {d.title || "无标题数据库"}
              </option>
            ))}
          </select>
          <select
            data-testid="rule-trigger-prop"
            aria-label="触发属性"
            value={triggerProp}
            disabled={!ruleDb}
            onChange={(e) => {
              setTriggerProp(e.target.value);
              setTriggerValue("");
            }}
          >
            <option value="">触发属性（单选）…</option>
            {selectProps.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <select
            data-testid="rule-trigger-value"
            aria-label="目标值"
            value={triggerValue}
            disabled={!triggerPropDef}
            onChange={(e) => setTriggerValue(e.target.value)}
          >
            <option value="">变为…</option>
            {(triggerPropDef?.options ?? []).map((o) => (
              <option key={o.id} value={o.name}>
                {o.name}
              </option>
            ))}
          </select>
        </div>
        {ruleDb && selectProps.length === 0 && (
          <p className="share-hint">
            这个数据库没有单选/多选属性，先在数据库里加一个状态列。
          </p>
        )}
        <div className="automation-actions-form">
          <label className="check-label">
            <input
              type="checkbox"
              data-testid="rule-action-comment"
              checked={actComment}
              onChange={(e) => setActComment(e.target.checked)}
            />
            追加评论
          </label>
          {actComment && (
            <input
              data-testid="rule-comment-text"
              placeholder="评论内容，如：任务完成了 🎉"
              value={commentText}
              onChange={(e) => setCommentText(e.target.value)}
            />
          )}
          <label className="check-label">
            <input
              type="checkbox"
              data-testid="rule-action-setprop"
              checked={actSetProp}
              onChange={(e) => setActSetProp(e.target.checked)}
            />
            改属性
          </label>
          {actSetProp && (
            <span className="automation-form-row">
              <select
                data-testid="rule-setprop-prop"
                aria-label="要改的属性"
                value={setPropId}
                disabled={!ruleDef}
                onChange={(e) => {
                  setSetPropId(e.target.value);
                  setSetPropValue("");
                }}
              >
                <option value="">属性…</option>
                {(ruleDef?.properties ?? [])
                  .filter((p) => p.type !== "relation" && p.type !== "rollup")
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
              </select>
              {setPropDef?.type === "select" ||
              setPropDef?.type === "multiSelect" ? (
                <select
                  data-testid="rule-setprop-value"
                  aria-label="属性值"
                  value={setPropValue}
                  onChange={(e) => setSetPropValue(e.target.value)}
                >
                  <option value="">值…</option>
                  {(setPropDef.options ?? []).map((o) => (
                    <option key={o.id} value={o.name}>
                      {o.name}
                    </option>
                  ))}
                </select>
              ) : setPropDef?.type === "checkbox" ? (
                <select
                  data-testid="rule-setprop-value"
                  aria-label="属性值"
                  value={setPropValue}
                  onChange={(e) => setSetPropValue(e.target.value)}
                >
                  <option value="">值…</option>
                  <option value="true">勾选</option>
                  <option value="false">取消勾选</option>
                </select>
              ) : (
                <input
                  data-testid="rule-setprop-value"
                  placeholder="值"
                  value={setPropValue}
                  onChange={(e) => setSetPropValue(e.target.value)}
                />
              )}
            </span>
          )}
          <label className="check-label">
            <input
              type="checkbox"
              data-testid="rule-action-webhook"
              checked={actWebhook}
              onChange={(e) => setActWebhook(e.target.checked)}
            />
            发 Webhook（automation.triggered）
          </label>
        </div>
        <button
          type="button"
          className="primary-btn small"
          data-testid="rule-create"
          disabled={busy}
          onClick={() => void createRule()}
        >
          <Plus size={14} /> 创建规则
        </button>
      </div>

      <div className="member-list">
        {rules.map((rule) => (
          <div className="member-row automation-row" key={rule.id} data-testid="rule-row">
            <span className="member-meta">
              <span className="member-name">
                {rule.name || "未命名规则"}
                {rule.enabled ? "" : " · 已停用"}
              </span>
              <span className="member-email automation-rule-summary">
                {ruleSummary(rule)}
              </span>
            </span>
            <button
              type="button"
              className={"switch" + (rule.enabled ? " on" : "")}
              role="switch"
              aria-checked={rule.enabled}
              aria-label={`启用规则 ${rule.name || "未命名"}`}
              onClick={() => void patchRule(rule.id, { enabled: !rule.enabled })}
            >
              <span />
            </button>
            <button
              type="button"
              className="icon-btn"
              aria-label="删除规则"
              title="删除"
              onClick={() => void deleteRule(rule.id)}
            >
              <Trash2 size={15} />
            </button>
          </div>
        ))}
        {rules.length === 0 && <p className="share-hint">还没有自动化规则。</p>}
      </div>

      <div className="share-label-row">
        <span className="share-label">执行日志</span>
      </div>
      <div className="automation-logs" data-testid="automation-logs">
        {logs.map((log) => {
          const rule = rules.find((r) => r.id === log.ruleId);
          return (
            <div className="automation-log-row" key={log.id}>
              <span className={`automation-status ${log.status}`}>
                {log.status === "success"
                  ? "成功"
                  : log.status === "failed"
                    ? "失败"
                    : log.status}
              </span>
              <span className="automation-log-main">
                {rule?.name || "规则"} · {log.detail}
              </span>
              <span className="automation-log-meta">{fmtTime(log.createdAt)}</span>
            </div>
          );
        })}
        {logs.length === 0 && <p className="share-hint">还没有执行记录。</p>}
      </div>
    </div>
  );
}
