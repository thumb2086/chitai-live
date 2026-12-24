/**
 * Exercises the caption provider chain against local mock endpoints: which
 * provider serves a request, and when the chain falls over to the other one.
 *
 * Providers are injected rather than stubbed, so the failure modes exercised
 * are the ones that matter in production — a dead endpoint, a rejected
 * credential, and a healthy fallback.
 *
 * 2026-12-24：原本直接打對外 router 與 api.groq.com，外面一掛測試就紅、
 * 也無法在離線環境驗證。改成在同一台機器開一個 mock HTTP 伺服器
 * （實作 OpenAI Whisper 契約），仍然走真實的 fetch／FormData／AbortController，
 * 三種情境全部可離線重現。
 *
 * Usage: node_modules\.bin\jiti.cmd scripts\test-provider-failover.ts
 */
import http from "node:http";
import { transcribePcm, type Provider } from "../src/lib/captions-groq";

/** 2s of tone: enough to clear the caller's silence gate, not real speech. */
const pcm = Buffer.alloc(16000 * 2 * 2);
for (let i = 0; i < 16000 * 2; i++) pcm.writeInt16LE(Math.round(Math.sin(i / 6) * 1500), i * 2);

const ROUTER_KEY = "ak_mock_router";
const REJECTED_KEY = "gsk_not-a-real-key";

function drain(req: http.IncomingMessage): Promise<void> {
  return new Promise((resolve) => {
    req.on("data", () => {});
    req.on("end", () => resolve());
  });
}

const server = http.createServer(async (req, res) => {
  await drain(req);
  if (req.url === "/router/audio/transcriptions") {
    if (req.headers.authorization !== `Bearer ${ROUTER_KEY}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Invalid API Key" } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      text: "測試",
      duration: 2,
      segments: [{ start: 0, end: 2, text: "測試", no_speech_prob: 0.01 }],
    }));
    return;
  }
  if (req.url === "/rejected/audio/transcriptions") {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Invalid API Key" } }));
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { message: "Not found" } }));
});

async function attempt(providers: Provider[]) {
  const t0 = performance.now();
  try {
    const r = await transcribePcm(pcm, { language: "zh", timeoutMs: 20000 }, providers);
    return {
      outcome: "ok" as const,
      provider: r.provider,
      attempts: r.attempts,
      fellBackFrom: r.fellBackFrom ?? null,
      failReason: r.failReason ?? null,
      upstreamMs: r.latencyMs,
      roundMs: Math.round(performance.now() - t0),
      segments: r.segments.length,
    };
  } catch (e: any) {
    return {
      outcome: "error" as const,
      message: String(e?.message ?? e),
      status: typeof e?.status === "number" ? e.status : null,
      roundMs: Math.round(performance.now() - t0),
    };
  }
}

let failures = 0;
const check = (name: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!cond) failures++;
};

async function main() {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const base = `http://127.0.0.1:${port}`;

  const ROUTER: Provider = { id: "router", url: `${base}/router`, key: ROUTER_KEY };
  /** Port 9 (discard) is closed, so connecting fails immediately. */
  const DEAD: Provider = { id: "direct", url: "http://127.0.0.1:9/openai/v1", key: "gsk_unused" };
  /** Mock endpoint that rejects the credential with 401. */
  const REJECTED: Provider = { id: "direct", url: `${base}/rejected`, key: REJECTED_KEY };

  try {
    console.log("=== router only (the path that exists today) ===");
    const a = await attempt([ROUTER]);
    console.log(" ", JSON.stringify(a));
    check("served by the router", a.outcome === "ok" && a.provider === "router", a.outcome === "ok" ? a.provider : a.message);
    check("took one attempt", a.outcome === "ok" && a.attempts === 1, String(a.attempts));

    console.log("\n=== direct unreachable, router behind it ===");
    const b = await attempt([DEAD, ROUTER]);
    console.log(" ", JSON.stringify(b));
    check("falls back to the router", b.outcome === "ok" && b.provider === "router");
    check("reports where it fell back from", b.fellBackFrom === "direct", String(b.fellBackFrom));
    check("took two attempts", b.attempts === 2, String(b.attempts));

    console.log("\n=== direct reachable but credential rejected (401) ===");
    const c = await attempt([REJECTED, ROUTER]);
    console.log(" ", JSON.stringify(c));
    check("surfaces the error", c.outcome === "error", c.outcome === "ok" ? "unexpectedly succeeded" : c.message);
    check("does not waste a router call", c.outcome === "error" && c.status === 401, `status ${c.status}`);
  } finally {
    // 關掉 fetch 的 keep-alive 連線，等伺服器真的收完再退出。
    // 直接 process.exit() 在 Windows 上會撞到 libuv 的
    // `!(handle->flags & UV_HANDLE_CLOSING)` 斷言（exit code -1073740791）。
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  console.log(`\n${failures === 0 ? "ALL CHECKS PASSED" : `${failures} CHECK(S) FAILED`}`);
  process.exitCode = failures === 0 ? 0 : 1;
}

void main();
