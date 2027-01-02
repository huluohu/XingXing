// AI 配置（阶段 A：写作辅助）。红线：
// - BYOK / Ollama 双轨；桌面/移动直连，Docker 版 Web 经服务端代理（CORS）；
// - API Key 只存本机 localStorage，联机模式也不上传服务端；
// - AI 可完全关闭（enabled=false 时编辑器入口全隐藏）。
import { logDegraded } from "../errors";
import { useEffect, useState } from "react";

export type AiProviderKind = "openai" | "ollama";

export interface AiConfig {
  /** 总开关：关后编辑器 AI 入口全隐藏。 */
  enabled: boolean;
  provider: AiProviderKind;
  /** OpenAI 兼容 base URL，如 https://api.openai.com/v1 */
  baseUrl: string;
  /** 只存本机；Docker 版 Web 请求时随请求经服务端转发，不落库。 */
  apiKey: string;
  model: string;
  /** 写作辅助专用模型（可空=跟随主模型）。 */
  writingModel: string;
  /** 知识库问答专用模型（可空=跟随主模型）。 */
  qaModel: string;
  /** Ollama 地址，如 http://localhost:11434（走其 OpenAI 兼容端点 /v1）。 */
  ollamaUrl: string;
  ollamaModel: string;
  /** Ollama 写作模型（可空=跟随 ollamaModel）。 */
  ollamaWritingModel: string;
  /** Ollama 问答模型（可空=跟随 ollamaModel）。 */
  ollamaQaModel: string;
  /** 知识库问答嵌入模型（OpenAI 兼容 /embeddings）；留空则问答走关键词检索降级。 */
  embeddingModel: string;
  /** Ollama 嵌入模型（走 /v1/embeddings）；留空同上。 */
  ollamaEmbeddingModel: string;
  /** 外部 MCP 工具调用确认模式：ask=每次询问（默认），always=总是允许。 */
  toolConfirm: "ask" | "always";
  /** 首次使用隐私说明是否已确认。 */
  privacyAcked: boolean;
}

export const AI_CONFIG_KEY = "migu-ai-config";
const AI_CONFIG_EVENT = "migu-ai-config-changed";

export const DEFAULT_AI_CONFIG: AiConfig = {
  enabled: true,
  provider: "openai",
  baseUrl: "https://api.openai.com/v1",
  apiKey: "",
  model: "",
  writingModel: "",
  qaModel: "",
  ollamaUrl: "http://localhost:11434",
  ollamaModel: "",
  ollamaWritingModel: "",
  ollamaQaModel: "",
  embeddingModel: "",
  ollamaEmbeddingModel: "",
  toolConfirm: "ask",
  privacyAcked: false,
};

export function loadAiConfig(): AiConfig {
  try {
    const raw = localStorage.getItem(AI_CONFIG_KEY);
    if (!raw) return { ...DEFAULT_AI_CONFIG };
    const parsed = JSON.parse(raw) as Partial<AiConfig>;
    return {
      ...DEFAULT_AI_CONFIG,
      ...parsed,
      provider: parsed.provider === "ollama" ? "ollama" : "openai",
      enabled: parsed.enabled !== false,
      writingModel: typeof parsed.writingModel === "string" ? parsed.writingModel : "",
      qaModel: typeof parsed.qaModel === "string" ? parsed.qaModel : "",
      ollamaWritingModel:
        typeof parsed.ollamaWritingModel === "string" ? parsed.ollamaWritingModel : "",
      ollamaQaModel:
        typeof parsed.ollamaQaModel === "string" ? parsed.ollamaQaModel : "",
      embeddingModel:
        typeof parsed.embeddingModel === "string" ? parsed.embeddingModel : "",
      ollamaEmbeddingModel:
        typeof parsed.ollamaEmbeddingModel === "string"
          ? parsed.ollamaEmbeddingModel
          : "",
      toolConfirm: parsed.toolConfirm === "always" ? "always" : "ask",
      privacyAcked: parsed.privacyAcked === true,
    };
  } catch {
    return { ...DEFAULT_AI_CONFIG };
  }
}

export function saveAiConfig(cfg: AiConfig): void {
  try {
    localStorage.setItem(AI_CONFIG_KEY, JSON.stringify(cfg));
  } catch (e) {
    /* 存储不可用：配置仅本次会话有效，留日志 */
    logDegraded("AI 配置保存失败（存储不可用），仅本次会话有效", e);
  }
  window.dispatchEvent(new CustomEvent(AI_CONFIG_EVENT));
}

/** 订阅配置变化（设置页改动即时反映到编辑器入口显隐）。 */
export function useAiConfig(): AiConfig {
  const [cfg, setCfg] = useState<AiConfig>(() => loadAiConfig());
  useEffect(() => {
    const reload = () => setCfg(loadAiConfig());
    window.addEventListener(AI_CONFIG_EVENT, reload);
    window.addEventListener("storage", reload);
    return () => {
      window.removeEventListener(AI_CONFIG_EVENT, reload);
      window.removeEventListener("storage", reload);
    };
  }, []);
  return cfg;
}

export function isAiConfigured(cfg: AiConfig): boolean {
  if (cfg.provider === "ollama") {
    return cfg.ollamaUrl.trim() !== "" && cfg.ollamaModel.trim() !== "";
  }
  return (
    cfg.baseUrl.trim() !== "" &&
    cfg.apiKey.trim() !== "" &&
    cfg.model.trim() !== ""
  );
}

export interface AiEndpoint {
  /** chat/completions 完整地址。 */
  url: string;
  apiKey: string;
  model: string;
  /** 数据去向展示用（host，如 api.deepseek.com / localhost:11434）。 */
  host: string;
}

function stripTrailingSlash(s: string): string {
  return s.trim().replace(/\/+$/, "");
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * 解析实际请求端点。容忍用户填法差异：
 * - OpenAI 兼容：填到 /v1 或直接填完整 /chat/completions 都行；
 * - Ollama：填根地址自动补 /v1/chat/completions，填 /v1 补 /chat/completions。
 */
/** 功能维度：writing=写作辅助，qa=知识库问答；缺省主模型。 */
export type AiFeature = "writing" | "qa";

/** 某功能实际用的模型名：专用模型优先，留空跟随主模型。 */
export function modelForFeature(cfg: AiConfig, feature?: AiFeature): string {
  if (cfg.provider === "ollama") {
    const specific =
      feature === "writing" ? cfg.ollamaWritingModel : feature === "qa" ? cfg.ollamaQaModel : "";
    return specific.trim() || cfg.ollamaModel.trim();
  }
  const specific =
    feature === "writing" ? cfg.writingModel : feature === "qa" ? cfg.qaModel : "";
  return specific.trim() || cfg.model.trim();
}

export function resolveAiEndpoint(cfg: AiConfig, feature?: AiFeature): AiEndpoint {
  if (cfg.provider === "ollama") {
    const base = stripTrailingSlash(cfg.ollamaUrl) || "http://localhost:11434";
    const url = base.endsWith("/chat/completions")
      ? base
      : base.endsWith("/v1")
        ? `${base}/chat/completions`
        : `${base}/v1/chat/completions`;
    return {
      url,
      // Ollama 的 OpenAI 兼容端点不校验 Key，惯例填占位值。
      apiKey: "ollama",
      model: modelForFeature(cfg, feature),
      host: hostOf(base),
    };
  }
  const base = stripTrailingSlash(cfg.baseUrl);
  const url = base.endsWith("/chat/completions")
    ? base
    : `${base}/chat/completions`;
  return {
    url,
    apiKey: cfg.apiKey.trim(),
    model: modelForFeature(cfg, feature),
    host: hostOf(base),
  };
}

/** 是否已配置嵌入模型（问答向量模式的前提；未配置走关键词降级）。 */
export function isEmbeddingConfigured(cfg: AiConfig): boolean {
  if (!isAiConfigured(cfg)) return false;
  return cfg.provider === "ollama"
    ? cfg.ollamaEmbeddingModel.trim() !== ""
    : cfg.embeddingModel.trim() !== "";
}

/**
 * 解析嵌入端点（与对话同一供应商/地址/Key，只换模型与路径）：
 * OpenAI 兼容 /embeddings，Ollama 走其 /v1/embeddings。
 * 未配置嵌入模型返回 null（调用方走关键词降级，不报错）。
 */
export function resolveEmbeddingEndpoint(cfg: AiConfig): AiEndpoint | null {
  if (!isEmbeddingConfigured(cfg)) return null;
  if (cfg.provider === "ollama") {
    const base = stripTrailingSlash(cfg.ollamaUrl) || "http://localhost:11434";
    const root = base
      .replace(/\/chat\/completions$/, "")
      .replace(/\/embeddings$/, "");
    const url = root.endsWith("/v1")
      ? `${root}/embeddings`
      : `${root}/v1/embeddings`;
    return {
      url,
      apiKey: "ollama",
      model: cfg.ollamaEmbeddingModel.trim(),
      host: hostOf(base),
    };
  }
  const base = stripTrailingSlash(cfg.baseUrl)
    .replace(/\/chat\/completions$/, "")
    .replace(/\/embeddings$/, "");
  return {
    url: `${base}/embeddings`,
    apiKey: cfg.apiKey.trim(),
    model: cfg.embeddingModel.trim(),
    host: hostOf(base),
  };
}
