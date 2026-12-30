// 本地 mock OpenAI 兼容服务（AI 写作辅助验收用，SSE 流式）。
// 用法：node apps/client/scripts/mock-openai.mjs（端口 MOCK_PORT，默认 8791）
// 行为约定（verify-ai.mjs 依赖）：
// - Authorization: Bearer bad-key        -> 401 Invalid API key
// - model = "mock-error"                 -> 500 mock upstream exploded
// - model = "mock-slow"                  -> 慢速流式（测中断）
// - stream=true                          -> SSE 逐块输出，按指令关键词回不同标记文本
// - stream=false                         -> JSON pong（测连接测试）
import http from "node:http";

const PORT = Number(process.env.MOCK_PORT || 8791);

function replyFor(messages) {
  const user = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
  if (user.includes("润色")) return "【润色结果】这段文字经过润色，表达通顺自然，不再啰嗦。";
  if (user.includes("扩写")) return "【扩写结果】这段文字补充了背景与细节，展开之后信息更完整，读起来也更有层次。";
  if (user.includes("缩写")) return "【缩写结果】精简后的核心意思。";
  if (user.includes("翻译")) return "[Translated] This is the translated text.";
  if (user.includes("续写")) return "【续写结果】顺着前文的语气，故事继续往下展开。";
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

    const messages = json.messages ?? [];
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
