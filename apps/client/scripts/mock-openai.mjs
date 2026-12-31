// 本地 mock OpenAI 兼容服务（AI 写作辅助验收用，SSE 流式）。
// 用法：node apps/client/scripts/mock-openai.mjs（端口 MOCK_PORT，默认 8791）
// 行为约定（verify-ai.mjs 依赖）：
// - Authorization: Bearer bad-key        -> 401 Invalid API key
// - model = "mock-error"                 -> 500 mock upstream exploded
// - model = "mock-slow"                  -> 慢速流式（测中断）
// - stream=true                          -> SSE 逐块输出，按指令关键词回不同标记文本
// - stream=false                         -> JSON pong（测连接测试）
// P2c 扩展（verify-p2c.mjs 用）：
// - POST */embeddings                    -> 确定性词袋向量（CJK bigram 哈希，128 维）
// - GET /__counts / POST /__reset        -> 请求计数（增量重嵌断言）
// - 带「引用片段」的问答                  -> 只依据引用抽句回答，无依据回「知识库里没有相关内容」
// - 带 tools 的请求                       -> 先回 tool_calls（优先 search_pages），
//                                            收到 role=tool 后回含工具结果/拒绝说明的终答
import http from "node:http";

const PORT = Number(process.env.MOCK_PORT || 8791);

const counts = { chatRequests: 0, embeddingRequests: 0, embeddingInputs: 0, models: [] };

/** 确定性词袋嵌入：CJK bigram + 拉丁词哈希到 128 维，L2 归一化。 */
function embedText(text) {
  const dim = 128;
  const vec = new Array(dim).fill(0);
  const tokens = [];
  const han = text.match(/[\u3400-\u9fff]+/g) ?? [];
  for (const seg of han) {
    const chars = [...seg];
    for (let i = 0; i + 1 < chars.length; i++) tokens.push(chars[i] + chars[i + 1]);
    if (chars.length === 1) tokens.push(chars[0]);
  }
  for (const w of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) tokens.push(w);
  for (const tok of tokens) {
    let h = 2166136261;
    for (const ch of tok) {
      h ^= ch.codePointAt(0);
      h = Math.imul(h, 16777619);
    }
    vec[Math.abs(h) % dim] += 1;
  }
  const norm = Math.sqrt(vec.reduce((sum, n) => sum + n * n, 0)) || 1;
  return vec.map((n) => n / norm);
}

function bigrams(text) {
  const out = new Set();
  for (const seg of text.match(/[\u3400-\u9fff]+/g) ?? []) {
    const chars = [...seg];
    for (let i = 0; i + 1 < chars.length; i++) out.add(chars[i] + chars[i + 1]);
  }
  return out;
}

/** 带引用问答：从引用片段里抽与问题 bigram 重叠最高的句子作答，无依据明说。 */
function groundedReply(messages) {
  const user = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
  const ctxMatch = user.match(/引用片段：\n([\s\S]*?)\n\n问题：([\s\S]*)$/);
  if (!ctxMatch) return null;
  const [, context, question] = ctxMatch;
  if (context.includes("（无引用片段）")) {
    return "知识库里没有相关内容，无法根据现有页面回答这个问题。";
  }
  const qGrams = bigrams(question);
  const sentences = context
    .replace(/^\[\d+\] 《[^》]*》$/gm, "")
    .split(/[。\n]/)
    .map((x) => x.trim())
    .filter((x) => x.length >= 4);
  let best = "";
  let bestScore = 0;
  for (const sentence of sentences) {
    const sGrams = bigrams(sentence);
    let score = 0;
    for (const g of qGrams) if (sGrams.has(g)) score++;
    if (score > bestScore) {
      bestScore = score;
      best = sentence;
    }
  }
  if (bestScore < 2 || !best) {
    return "知识库里没有相关内容，无法根据现有页面回答这个问题。";
  }
  return `根据引用：${best}。[1]`;
}

function replyFor(messages) {
  const grounded = groundedReply(messages);
  if (grounded) return grounded;
  const user = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
  if (user.includes("润色")) return "【润色结果】这段文字经过润色，表达通顺自然，不再啰嗦。";
  if (user.includes("扩写")) return "【扩写结果】这段文字补充了背景与细节，展开之后信息更完整，读起来也更有层次。";
  if (user.includes("缩写")) return "【缩写结果】精简后的核心意思。";
  if (user.includes("翻译")) return "[Translated] This is the translated text.";
  if (user.includes("续写")) return "【续写结果】顺着前文的语气，故事继续往下展开。";
  if (user.includes("语气")) return "【改语气结果】这段话已经换成了目标语气，意思不变。";
  if (user.includes("标题")) return "【标题结果】狌狌销账批的标题";
  if (user.includes("摘要")) return "【摘要结果】这段内容的核心已经被概括成两三句话。";
  if (user.includes("总结")) return "【总结结果】核心要点已经提炼完毕。";
  return "【AI生成】这是根据你的指令生成的一段文字，内容完整，语气克制。";
}

const server = http.createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }
  if (req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.url === "/__counts") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(counts));
    return;
  }
  if (req.url === "/__reset" && req.method === "POST") {
    counts.chatRequests = 0;
    counts.models = [];
    counts.embeddingRequests = 0;
    counts.embeddingInputs = 0;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.method === "POST" && req.url.endsWith("/embeddings")) {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      let json;
      try {
        json = JSON.parse(body);
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "bad json" } }));
        return;
      }
      if ((req.headers.authorization ?? "") === "Bearer bad-key") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Invalid API key provided" } }));
        return;
      }
      const inputs = Array.isArray(json.input) ? json.input : [json.input ?? ""];
      counts.embeddingRequests += 1;
      counts.embeddingInputs += inputs.length;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          model: json.model,
          data: inputs.map((text, index) => ({
            object: "embedding",
            index,
            embedding: embedText(String(text)),
          })),
          usage: { prompt_tokens: 0, total_tokens: 0 },
        }),
      );
    });
    return;
  }
  if (req.method !== "POST" || !req.url.endsWith("/chat/completions")) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "not found" } }));
    return;
  }

  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    let json;
    try {
      json = JSON.parse(body);
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "bad json" } }));
      return;
    }
    const auth = req.headers.authorization ?? "";
    if (auth === "Bearer bad-key") {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Invalid API key provided" } }));
      return;
    }
    if (json.model === "mock-error") {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "mock upstream exploded" } }));
      return;
    }

    counts.chatRequests += 1;
    counts.models.push(json.model);
    const messages = json.messages ?? [];

    /* 带工具：先发 tool_calls，收到工具结果后给终答 */
    if (Array.isArray(json.tools) && json.tools.length > 0) {
      const toolMsg = [...messages].reverse().find((m) => m.role === "tool");
      res.writeHead(200, { "Content-Type": "application/json" });
      if (toolMsg) {
        const toolText = String(toolMsg.content ?? "");
        const content = toolText.includes("用户拒绝")
          ? `你拒绝了外部工具调用，我先根据已有引用回答。${groundedReply(messages) ?? ""}`
          : `外部工具返回：${toolText.slice(0, 300)}`;
        res.end(
          JSON.stringify({
            id: "chatcmpl-mock",
            model: json.model,
            choices: [
              { message: { role: "assistant", content }, finish_reason: "stop" },
            ],
          }),
        );
        return;
      }
      const tool =
        json.tools.find((t) => (t.function?.name ?? "").includes("search_pages")) ??
        json.tools[0];
      const userText =
        [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
      const question = userText.match(/问题：([\s\S]*)$/)?.[1]?.trim() ?? userText;
      const args = (tool.function?.name ?? "").includes("search_pages")
        ? { query: question }
        : {};
      res.end(
        JSON.stringify({
          id: "chatcmpl-mock",
          model: json.model,
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_mock_1",
                    type: "function",
                    function: {
                      name: tool.function.name,
                      arguments: JSON.stringify(args),
                    },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        }),
      );
      return;
    }

    if (!json.stream) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-mock",
          model: json.model,
          choices: [{ message: { role: "assistant", content: "pong" } }],
        }),
      );
      return;
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    const slow = json.model === "mock-slow";
    const text = slow
      ? "缓慢生成的内容，".repeat(30)
      : replyFor(messages);
    const chunkSize = slow ? 8 : 4;
    const interval = slow ? 150 : 60;
    const chunks = [];
    for (let i = 0; i < text.length; i += chunkSize) {
      chunks.push(text.slice(i, i + chunkSize));
    }
    let idx = 0;
    const timer = setInterval(() => {
      if (idx >= chunks.length) {
        clearInterval(timer);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      const payload = {
        id: "chatcmpl-mock",
        model: json.model,
        choices: [{ delta: { content: chunks[idx] } }],
      };
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
      idx += 1;
    }, interval);
    // 注意挂 res 而非 req：req 的 close 在请求体读完就触发，会误杀流式定时器
    res.on("close", () => clearInterval(timer));
  });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`mock-openai listening on http://127.0.0.1:${PORT}/v1`);
});
