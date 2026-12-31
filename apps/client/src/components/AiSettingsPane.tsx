// 设置页「AI」页签：BYOK OpenAI 兼容 + Ollama 本地双轨。
// Key 只存本机 localStorage，联机模式也不上传服务端；改动即保存到本机。
import { humanizeError } from "../errors";
import { useState } from "react";
import {
  Check,
  CircleAlert,
  Eye,
  EyeOff,
  LoaderCircle,
  PlugZap,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import {
  isAiConfigured,
  resolveAiEndpoint,
  saveAiConfig,
  useAiConfig,
  type AiConfig,
  type AiProviderKind,
} from "../ai/config";
import { aiTransportDescription, testAiConnection } from "../ai/client";

/** 常用供应商 base URL 快填（模型名由用户按自己开通的填）。 */
const PRESETS: { name: string; baseUrl: string; apiKey?: string; hint?: string }[] = [
  {
    name: "LM Studio 本地",
    baseUrl: "http://localhost:1234/v1",
    apiKey: "lm-studio",
    hint: "LM Studio 开启 Local Server 并在设置里打开 CORS 后，模型名填已加载的模型",
  },
  { name: "OpenAI", baseUrl: "https://api.openai.com/v1" },
  { name: "DeepSeek", baseUrl: "https://api.deepseek.com/v1" },
  { name: "通义千问", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1" },
  { name: "Kimi", baseUrl: "https://api.moonshot.cn/v1" },
  { name: "智谱", baseUrl: "https://open.bigmodel.cn/api/paas/v4" },
  { name: "智谱 Coding", baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4" },
];

export default function AiSettingsPane(props: {
  toast: (msg: string) => void;
}) {
  const cfg = useAiConfig();
  const [showKey, setShowKey] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<
    { ok: true; model: string } | { ok: false; message: string } | null
  >(null);

  const update = (patch: Partial<AiConfig>) => {
    saveAiConfig({ ...cfg, ...patch });
    setTestResult(null);
  };

  const configured = isAiConfigured(cfg);
  const endpoint = resolveAiEndpoint(cfg);

  const runTest = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const model = await testAiConnection(cfg);
      setTestResult({ ok: true, model });
    } catch (e) {
      setTestResult({ ok: false, message: humanizeError(e, "连接测试失败") });
    } finally {
      setTesting(false);
    }
  };

  const providerBtn = (kind: AiProviderKind, label: string, desc: string) => (
    <button
      type="button"
      className={"ai-provider-option" + (cfg.provider === kind ? " active" : "")}
      data-testid={`ai-provider-${kind}`}
      onClick={() => update({ provider: kind })}
    >
      <span className="ai-provider-name">{label}</span>
      <span className="ai-provider-desc">{desc}</span>
    </button>
  );

  return (
    <div className="ai-settings" data-testid="ai-settings">
      <div className="share-label-row ai-enable-row">
        <span className="ai-enable-text">
          <span className="share-label">启用 AI 写作辅助</span>
          <span className="ai-field-hint">
            关闭后，编辑器 AI 入口与侧栏「AI 问答」全部隐藏，写作功能不受影响。
          </span>
        </span>
        <button
          type="button"
          className={"switch" + (cfg.enabled ? " on" : "")}
          role="switch"
          aria-checked={cfg.enabled}
          aria-label="启用 AI 写作辅助"
          data-testid="ai-enabled-switch"
          onClick={() => {
            update({ enabled: !cfg.enabled });
            props.toast(cfg.enabled ? "AI 已关闭，入口已隐藏" : "AI 已启用");
          }}
        >
          <span />
        </button>
      </div>

      <div className={cfg.enabled ? "" : "ai-settings-disabled"}>
        <div className="ai-provider-row">
          {providerBtn("openai", "OpenAI 兼容接口", "自带 Key，通吃各家供应商")}
          {providerBtn("ollama", "Ollama 本地模型", "跑在本机，内容不出设备")}
        </div>

        {cfg.provider === "openai" ? (
          <div className="ai-fields">
            <label className="ai-field">
              <span className="ai-field-label">接口地址（Base URL）</span>
              <input
                data-testid="ai-base-url"
                placeholder="https://api.openai.com/v1"
                value={cfg.baseUrl}
                spellCheck={false}
                onChange={(e) => update({ baseUrl: e.target.value })}
              />
              <span className="ai-presets">
                {PRESETS.map((p) => (
                  <button
                    key={p.name}
                    type="button"
                    className={
                      "ai-preset-chip" +
                      (cfg.baseUrl.trim() === p.baseUrl ? " active" : "")
                    }
                    data-testid={`ai-preset-${p.name}`}
                    title={p.hint ?? p.baseUrl}
                    onClick={() =>
                      update({
                        baseUrl: p.baseUrl,
                        ...(p.apiKey && !cfg.apiKey.trim()
                          ? { apiKey: p.apiKey }
                          : {}),
                      })
                    }
                  >
                    {p.name}
                  </button>
                ))}
              </span>
            </label>
            <label className="ai-field">
              <span className="ai-field-label">API Key</span>
              <span className="ai-key-row">
                <input
                  data-testid="ai-api-key"
                  type={showKey ? "text" : "password"}
                  placeholder="sk-…"
                  value={cfg.apiKey}
                  spellCheck={false}
                  autoComplete="off"
                  onChange={(e) => update({ apiKey: e.target.value })}
                />
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={showKey ? "隐藏 Key" : "显示 Key"}
                  onClick={() => setShowKey((v) => !v)}
                >
                  {showKey ? <EyeOff size={15} /> : <Eye size={15} />}
                </button>
                {cfg.apiKey && (
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label="删除已保存的 Key"
                    title="删除已保存的 Key"
                    onClick={() => {
                      update({ apiKey: "" });
                      props.toast("已删除本机保存的 Key");
                    }}
                  >
                    <Trash2 size={15} />
                  </button>
                )}
              </span>
              <span className="ai-field-hint">
                只存在这台设备；Docker 版 Web 请求时随请求经你的服务端转发，不落库、不记日志。
              </span>
            </label>
            <label className="ai-field">
              <span className="ai-field-label">模型名</span>
              <input
                data-testid="ai-model"
                placeholder="如 gpt-4o-mini / deepseek-chat / qwen-plus"
                value={cfg.model}
                spellCheck={false}
                onChange={(e) => update({ model: e.target.value })}
              />
            </label>
            <label className="ai-field">
              <span className="ai-field-label">写作模型（可空，跟随主模型）</span>
              <input
                data-testid="ai-writing-model"
                placeholder="如快模型；留空用上面的主模型"
                value={cfg.writingModel}
                spellCheck={false}
                onChange={(e) => update({ writingModel: e.target.value })}
              />
            </label>
            <label className="ai-field">
              <span className="ai-field-label">问答模型（可空，跟随主模型）</span>
              <input
                data-testid="ai-qa-model"
                placeholder="如强模型；留空用上面的主模型"
                value={cfg.qaModel}
                spellCheck={false}
                onChange={(e) => update({ qaModel: e.target.value })}
              />
              <span className="ai-field-hint">
                每个功能可单独选模型：写作辅助用写作模型，知识库问答用问答模型，
                嵌入用下面的嵌入模型；留空都跟随主模型。
              </span>
            </label>
            <label className="ai-field">
              <span className="ai-field-label">嵌入模型（知识库问答，可空）</span>
              <input
                data-testid="ai-embedding-model"
                placeholder="如 text-embedding-3-small / text-embedding-v3"
                value={cfg.embeddingModel}
                spellCheck={false}
                onChange={(e) => update({ embeddingModel: e.target.value })}
              />
              <span className="ai-field-hint">
                填了开启语义向量检索：建索引时页面文本发往同一接口的
                /embeddings；联机时向量与块文本存你的服务端，单机只存本机。
                留空则问答用关键词检索降级，不生成向量。
              </span>
            </label>
          </div>
        ) : (
          <div className="ai-fields">
            <label className="ai-field">
              <span className="ai-field-label">Ollama 地址</span>
              <input
                data-testid="ai-ollama-url"
                placeholder="http://localhost:11434"
                value={cfg.ollamaUrl}
                spellCheck={false}
                onChange={(e) => update({ ollamaUrl: e.target.value })}
              />
              <span className="ai-field-hint">
                走 Ollama 的 OpenAI 兼容端点（/v1）。若浏览器拦截跨域，
                启动 Ollama 时设置 OLLAMA_ORIGINS=* 后重启。
              </span>
            </label>
            <label className="ai-field">
              <span className="ai-field-label">模型名</span>
              <input
                data-testid="ai-ollama-model"
                placeholder="如 qwen2.5:7b / llama3.1:8b"
                value={cfg.ollamaModel}
                spellCheck={false}
                onChange={(e) => update({ ollamaModel: e.target.value })}
              />
              <span className="ai-field-hint">
                先在本机 ollama pull 拉好模型，再填这里。
              </span>
            </label>
            <label className="ai-field">
              <span className="ai-field-label">写作模型（可空，跟随主模型）</span>
              <input
                data-testid="ai-ollama-writing-model"
                placeholder="留空用上面的主模型"
                value={cfg.ollamaWritingModel}
                spellCheck={false}
                onChange={(e) => update({ ollamaWritingModel: e.target.value })}
              />
            </label>
            <label className="ai-field">
              <span className="ai-field-label">问答模型（可空，跟随主模型）</span>
              <input
                data-testid="ai-ollama-qa-model"
                placeholder="留空用上面的主模型"
                value={cfg.ollamaQaModel}
                spellCheck={false}
                onChange={(e) => update({ ollamaQaModel: e.target.value })}
              />
            </label>
            <label className="ai-field">
              <span className="ai-field-label">嵌入模型（知识库问答，可空）</span>
              <input
                data-testid="ai-ollama-embedding-model"
                placeholder="如 nomic-embed-text / bge-m3"
                value={cfg.ollamaEmbeddingModel}
                spellCheck={false}
                onChange={(e) =>
                  update({ ollamaEmbeddingModel: e.target.value })
                }
              />
              <span className="ai-field-hint">
                先 ollama pull 拉好嵌入模型。建索引时页面文本只发往上面的
                Ollama 地址（/v1/embeddings）；联机时向量与块文本存你的服务端。
                留空则问答用关键词检索降级。
              </span>
            </label>
          </div>
        )}

        <div className="ai-test-row">
          <button
            type="button"
            className="ghost-btn small"
            data-testid="ai-test-connection"
            disabled={!configured || testing}
            onClick={() => void runTest()}
          >
            {testing ? (
              <LoaderCircle size={14} className="ai-spin" />
            ) : (
              <PlugZap size={14} />
            )}
            {testing ? "测试中…" : "测试连接"}
          </button>
          {!configured && (
            <span className="ai-field-hint">
              {cfg.provider === "openai"
                ? "填齐接口地址、API Key 与模型名后可测试。"
                : "填齐 Ollama 地址与模型名后可测试。"}
            </span>
          )}
          {testResult?.ok && (
            <span className="ai-test-ok" data-testid="ai-test-ok">
              <Check size={14} /> 连接正常，模型 {testResult.model} 有响应。
            </span>
          )}
          {testResult && !testResult.ok && (
            <span className="ai-test-err" data-testid="ai-test-err">
              <CircleAlert size={14} /> {testResult.message}
            </span>
          )}
        </div>

        <div className="ai-privacy-box">
          <ShieldCheck size={16} strokeWidth={1.8} />
          <span>
            <strong>数据去向：</strong>
            使用 AI 时，选中内容或指令发往你配置的接口
            {configured ? (
              <>
                {" "}（当前为 <strong>{endpoint.host}</strong>）
              </>
            ) : (
              ""
            )}
            。{aiTransportDescription(cfg)}
            API Key 只存本机。
            {cfg.provider === "ollama"
              ? ""
              : "供应商如何处理数据，以其隐私政策为准。"}
            知识库问答同理：问题与引用片段发往同一接口；配置嵌入模型后，
            建索引时页面文本发往你配置的嵌入接口，联机时向量与块文本存你的
            服务端，单机只存本机。改动即保存到本机。
          </span>
        </div>
      </div>
    </div>
  );
}
