// AI 配置（阶段 A：写作辅助）。红线：
// - BYOK / Ollama 双轨，纯客户端直连供应商，不经狌狌服务端；
// - API Key 只存本机 localStorage，联机模式也不上传服务端；
// - AI 可完全关闭（enabled=false 时编辑器入口全隐藏）。
import { useEffect, useState } from "react";

export type AiProviderKind = "openai" | "ollama";

export interface AiConfig {
  /** 总开关：关后编辑器 AI 入口全隐藏。 */
  enabled: boolean;
  provider: AiProviderKind;
  /** OpenAI 兼容 base URL，如 https://api.openai.com/v1 */
  baseUrl: string;
  /** 只存本机，永不上传狌狌服务端。 */
  apiKey: string;
  model: string;
  /** Ollama 地址，如 http://localhost:11434（走其 OpenAI 兼容端点 /v1）。 */
  ollamaUrl: string;
  ollamaModel: string;
  /** 首次使用隐私说明是否已确认。 */
  privacyAcked: boolean;
}

export const AI_CONFIG_KEY = "xx-ai-config";
const AI_CONFIG_EVENT = "xx-ai-config-changed";

export const DEFAULT_AI_CONFIG: AiConfig = {
  enabled: true,
  provider: "openai",
  baseUrl: "https://api.openai.com/v1",
  apiKey: "",
  model: "",
  ollamaUrl: "http://localhost:11434",
  ollamaModel: "",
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
      privacyAcked: parsed.privacyAcked === true,
    };
  } catch {
    return { ...DEFAULT_AI_CONFIG };
  }
}

export function saveAiConfig(cfg: AiConfig): void {
  try {
    localStorage.setItem(AI_CONFIG_KEY, JSON.stringify(cfg));
  } catch {
    /* 存储不可用时静默：配置仅本次会话有效 */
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
export function resolveAiEndpoint(cfg: AiConfig): AiEndpoint {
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
      model: cfg.ollamaModel.trim(),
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
    model: cfg.model.trim(),
    host: hostOf(base),
  };
}
