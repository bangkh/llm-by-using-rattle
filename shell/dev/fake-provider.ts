// Local stand-in for OpenRouter/Ollama: streams a fake answer in OpenAI SSE format. No network, no key.
// Usage: node shell/dev/fake-provider.ts [port]   (default 8090)
import { createServer } from "node:http";

const port = Number(process.argv[2] ?? 8090);
createServer(async (req, res) => {
  const parts: Buffer[] = [];
  for await (const c of req) parts.push(c);
  let body: any;
  try { body = JSON.parse(Buffer.concat(parts).toString("utf8")); } catch { res.writeHead(400); res.end(); return; }
  const last = body.messages?.at(-1)?.content ?? "";
  const answer = `[가짜 응답 · ${body.model}]\n받은 메시지: ${last}\n이전 대화 ${Math.max(0, (body.messages?.length ?? 2) - 2)}개를 함께 받았습니다.`;
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = (o: object) => res.write(`data: ${JSON.stringify(o)}\n\n`);
  let closed = false;
  res.on("close", () => { closed = true; });
  for (const piece of answer.match(/.{1,4}/gsu) ?? []) {
    if (closed) return;
    send({ choices: [{ index: 0, delta: { content: piece } }] });
    await new Promise(r => setTimeout(r, 25));
  }
  send({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: Math.ceil(JSON.stringify(body.messages).length / 3), completion_tokens: answer.length } });
  res.end("data: [DONE]\n\n");
}).listen(port, "127.0.0.1", () => console.error(`[fake-provider] http://127.0.0.1:${port}`));
