import http from "node:http";
import { readFile } from "node:fs/promises";
import { join, extname } from "node:path";

const PORT = Number(process.env.PORT || 3000);
const INGEST_TOKEN = process.env.BOT_INGEST_TOKEN || "";
const STALE_AFTER_MS = Number(process.env.STALE_AFTER_MS || 90000);
const botDefs = [
  { id: "adaptive", name: "Adaptive Engine", strategy: "Adaptive", project: "Adaptive Engine" },
  { id: "ema-hybrid", name: "EMA Hybrid", strategy: "EMA Hybrid", project: "EMA Hybrid" },
  { id: "multi-strategy", name: "Multi-strategy", strategy: "Multi-strategy", project: "Multi-strategy" }
];
const state = new Map(botDefs.map(b => [b.id, { ...b, lastHeartbeat: null, telemetry: null }]));
const events = [];
const publicBot = (b) => {
  const age = b.lastHeartbeat ? Date.now() - new Date(b.lastHeartbeat).getTime() : Infinity;
  const status = age <= STALE_AFTER_MS ? "online" : age <= STALE_AFTER_MS * 3 ? "stale" : "offline";
  return { ...b, status, heartbeatAgeMs: Number.isFinite(age) ? age : null };
};
function json(res, code, data) {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "access-control-allow-origin": "same-origin" });
  res.end(JSON.stringify(data));
}
async function body(req) {
  let raw = "";
  for await (const chunk of req) { raw += chunk; if (raw.length > 32_000) throw new Error("Payload too large"); }
  return raw ? JSON.parse(raw) : {};
}
function addEvent(type, botId, detail) {
  events.unshift({ id: Date.now() + Math.random(), at: new Date().toISOString(), type, botId, detail });
  if (events.length > 100) events.length = 100;
}
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    if (req.method === "OPTIONS") { res.writeHead(204, { "access-control-allow-methods": "GET,POST,OPTIONS", "access-control-allow-headers": "content-type,authorization" }); return res.end(); }
    if (req.method === "GET" && url.pathname === "/api/health") return json(res, 200, { ok: true, service: "bot-command-center", mode: "read-only", time: new Date().toISOString() });
    if (req.method === "GET" && url.pathname === "/api/bots") return json(res, 200, { bots: [...state.values()].map(publicBot), staleAfterMs: STALE_AFTER_MS, mode: "read-only" });
    if (req.method === "GET" && url.pathname === "/api/events") return json(res, 200, { events: events.slice(0, 50) });
    if (req.method === "POST" && url.pathname.startsWith("/api/heartbeat/")) {
      if (!INGEST_TOKEN || req.headers.authorization !== `Bearer ${INGEST_TOKEN}`) return json(res, 401, { error: "Unauthorized" });
      const botId = url.pathname.split("/").pop();
      const bot = state.get(botId);
      if (!bot) return json(res, 404, { error: "Unknown bot id" });
      const data = await body(req);
      const numericFields = ["equity", "balance", "pnlToday", "pnlTotal", "winRate", "openPositions", "tradesToday", "dailyDrawdownPct", "marginUsedPct"];
      for (const key of numericFields) if (data[key] !== undefined && (typeof data[key] !== "number" || !Number.isFinite(data[key]))) return json(res, 400, { error: `Invalid numeric field: ${key}` });
      bot.lastHeartbeat = new Date().toISOString();
      bot.telemetry = {
        equity: data.equity ?? null, balance: data.balance ?? null,
        pnlToday: data.pnlToday ?? null, pnlTotal: data.pnlTotal ?? null,
        winRate: data.winRate ?? null, openPositions: data.openPositions ?? null,
        tradesToday: data.tradesToday ?? null, dailyDrawdownPct: data.dailyDrawdownPct ?? null,
        marginUsedPct: data.marginUsedPct ?? null,
        exchangeConnected: typeof data.exchangeConnected === "boolean" ? data.exchangeConnected : null,
        lastSignal: typeof data.lastSignal === "string" ? data.lastSignal.slice(0, 160) : null,
        updatedAt: bot.lastHeartbeat
      };
      addEvent("heartbeat", botId, "Telemetry received");
      return json(res, 202, { accepted: true, botId, receivedAt: bot.lastHeartbeat });
    }
    if (req.method === "GET" && url.pathname === "/") {
      const html = await readFile(join(process.cwd(), "public", "index.html"));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }); return res.end(html);
    }
    if (req.method === "GET" && url.pathname.startsWith("/")) {
      const path = url.pathname === "/favicon.ico" ? null : null;
      return json(res, 404, { error: "Not found" });
    }
    return json(res, 405, { error: "Method not allowed" });
  } catch (e) { return json(res, 400, { error: e.message || "Bad request" }); }
});
server.listen(PORT, "0.0.0.0", () => console.log(`Bot Command Center listening on ${PORT}`));
