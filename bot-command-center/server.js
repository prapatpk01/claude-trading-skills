import http from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import pg from "pg";

const { Pool } = pg;
const PORT = Number(process.env.PORT || 3000);
const INGEST_TOKEN = process.env.BOT_INGEST_TOKEN || "";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const STALE_AFTER_MS = Number(process.env.STALE_AFTER_MS || 90000);
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const sessions = new Map();
const loginAttempts = new Map();
const botDefs = [
  { id: "adaptive", name: "Adaptive Engine", strategy: "Adaptive", project: "Adaptive Engine" },
  { id: "ema-hybrid", name: "EMA Hybrid", strategy: "EMA Hybrid", project: "EMA Hybrid" },
  { id: "multi-strategy", name: "Multi-strategy", strategy: "Multi-strategy", project: "Multi-strategy" }
];
const state = new Map(botDefs.map(b => [b.id, { ...b, lastHeartbeat: null, telemetry: null }]));
const events = [];
let pool = null;
let dbReady = false;
let dbError = null;
let lastDbCheck = null;

if (process.env.DATABASE_URL) {
  pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_SSL === "disable" ? false : { rejectUnauthorized: false },
    max: 8,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000
  });
  pool.on("error", err => { dbError = err.message; dbReady = false; });
}

const schema = [
  `CREATE TABLE IF NOT EXISTS bots (bot_id text PRIMARY KEY, name text NOT NULL, strategy text NOT NULL, last_heartbeat timestamptz, telemetry jsonb NOT NULL DEFAULT '{}'::jsonb, updated_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS metric_snapshots (id bigserial PRIMARY KEY, bot_id text NOT NULL, captured_at timestamptz NOT NULL DEFAULT now(), balance numeric, equity numeric, pnl_today numeric, pnl_total numeric, realized_pnl numeric, unrealized_pnl numeric, win_rate numeric, open_positions integer, trades_today integer, daily_drawdown_pct numeric, margin_used_pct numeric, fees numeric, funding_fees numeric)`,
  `CREATE INDEX IF NOT EXISTS metric_snapshots_bot_time_idx ON metric_snapshots(bot_id, captured_at DESC)`,
  `CREATE TABLE IF NOT EXISTS positions (bot_id text NOT NULL, position_id text NOT NULL, symbol text NOT NULL, side text, quantity numeric, entry_price numeric, mark_price numeric, leverage numeric, margin numeric, unrealized_pnl numeric, pnl_pct numeric, stop_loss numeric, take_profit numeric, liquidation_price numeric, updated_at timestamptz NOT NULL DEFAULT now(), raw jsonb NOT NULL DEFAULT '{}'::jsonb, PRIMARY KEY(bot_id, position_id))`,
  `CREATE INDEX IF NOT EXISTS positions_updated_idx ON positions(updated_at DESC)`,
  `CREATE TABLE IF NOT EXISTS orders (bot_id text NOT NULL, order_id text NOT NULL, symbol text, side text, order_type text, price numeric, quantity numeric, filled_quantity numeric, status text, reduce_only boolean, created_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now(), raw jsonb NOT NULL DEFAULT '{}'::jsonb, PRIMARY KEY(bot_id, order_id))`,
  `CREATE INDEX IF NOT EXISTS orders_status_idx ON orders(bot_id, status, updated_at DESC)`,
  `CREATE TABLE IF NOT EXISTS trades (bot_id text NOT NULL, trade_id text NOT NULL, strategy text, symbol text, side text, entry_time timestamptz, exit_time timestamptz, entry_price numeric, exit_price numeric, quantity numeric, leverage numeric, gross_pnl numeric, trading_fee numeric, funding_fee numeric, net_pnl numeric, exit_reason text, holding_seconds numeric, raw jsonb NOT NULL DEFAULT '{}'::jsonb, PRIMARY KEY(bot_id, trade_id))`,
  `CREATE INDEX IF NOT EXISTS trades_exit_idx ON trades(bot_id, exit_time DESC)`,
  `CREATE TABLE IF NOT EXISTS system_events (id bigserial PRIMARY KEY, bot_id text, event_type text NOT NULL, severity text NOT NULL DEFAULT 'info', detail text, symbol text, occurred_at timestamptz NOT NULL DEFAULT now(), raw jsonb NOT NULL DEFAULT '{}'::jsonb)`,
  `CREATE INDEX IF NOT EXISTS events_time_idx ON system_events(occurred_at DESC)`
];

async function initDb() {
  if (!pool) return;
  try {
    for (const sql of schema) await pool.query(sql);
    await pool.query("DELETE FROM metric_snapshots WHERE captured_at < now() - interval '30 days'");
    await pool.query("DELETE FROM system_events WHERE occurred_at < now() - interval '30 days'");
    await pool.query(`DELETE FROM trades t WHERE t.trade_id NOT IN (SELECT trade_id FROM trades x WHERE x.bot_id=t.bot_id ORDER BY x.exit_time DESC NULLS LAST LIMIT 30)`);
    await pool.query(`DELETE FROM orders o WHERE lower(coalesce(o.status,'')) NOT IN ('open','live','partially_filled','partially-filled') AND o.order_id NOT IN (SELECT order_id FROM orders x WHERE x.bot_id=o.bot_id AND lower(coalesce(x.status,'')) NOT IN ('open','live','partially_filled','partially-filled') ORDER BY x.updated_at DESC LIMIT 30)`);
    dbReady = true; dbError = null; lastDbCheck = new Date().toISOString();
    for (const b of botDefs) await pool.query("INSERT INTO bots(bot_id,name,strategy) VALUES($1,$2,$3) ON CONFLICT(bot_id) DO NOTHING", [b.id,b.name,b.strategy]);
  } catch (err) { dbReady = false; dbError = err.message; console.error("Database initialization failed:", err.message); }
}

function json(res, code, data, extra = {}) {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...extra });
  res.end(JSON.stringify(data));
}
async function body(req) {
  let raw = "";
  for await (const chunk of req) { raw += chunk; if (raw.length > 1_000_000) throw new Error("Payload too large"); }
  return raw ? JSON.parse(raw) : {};
}
function addEvent(type, botId, detail, severity = "info", symbol = null) {
  const item = { id: Date.now() + Math.random(), at: new Date().toISOString(), type, botId, detail, severity, symbol };
  events.unshift(item); if (events.length > 100) events.length = 100;
}
function safeEqual(a, b) {
  const aa = Buffer.from(String(a)); const bb = Buffer.from(String(b));
  return aa.length === bb.length && timingSafeEqual(aa, bb);
}
function sessionFor(req) {
  const cookie = req.headers.cookie || "";
  const match = cookie.match(/(?:^|;\s*)cc_session=([A-Za-z0-9_-]+)/);
  if (!match) return null;
  const expiry = sessions.get(match[1]);
  if (!expiry || expiry < Date.now()) { sessions.delete(match[1]); return null; }
  return match[1];
}
function requireAuth(req, res) {
  if (!ADMIN_PASSWORD) { json(res, 503, { error: "Dashboard login is not configured. Set ADMIN_PASSWORD in Railway Variables." }); return false; }
  if (!sessionFor(req)) { json(res, 401, { error: "Authentication required" }); return false; }
  return true;
}
function num(v) { return v === null || v === undefined || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null; }
function iso(v) { if (!v) return null; const d = new Date(v); return Number.isNaN(d.getTime()) ? null : d.toISOString(); }
function publicBot(b) {
  const age = b.lastHeartbeat ? Date.now() - new Date(b.lastHeartbeat).getTime() : Infinity;
  const status = age <= STALE_AFTER_MS ? "online" : age <= STALE_AFTER_MS * 3 ? "stale" : "offline";
  return { ...b, status, heartbeatAgeMs: Number.isFinite(age) ? age : null };
}
async function dbQuery(sql, params = []) { if (!pool || !dbReady) throw new Error("Database unavailable"); return pool.query(sql, params); }
async function loadBots() {
  if (pool && dbReady) {
    const r = await dbQuery("SELECT bot_id,name,strategy,last_heartbeat,telemetry FROM bots ORDER BY bot_id");
    return r.rows.map(x => publicBot({ id:x.bot_id,name:x.name,strategy:x.strategy,project:x.name,lastHeartbeat:x.last_heartbeat,telemetry:x.telemetry }));
  }
  return [...state.values()].map(publicBot);
}
async function persistHeartbeat(bot, data) {
  if (!pool || !dbReady) return;
  const telemetry = bot.telemetry;
  await dbQuery(`INSERT INTO bots(bot_id,name,strategy,last_heartbeat,telemetry,updated_at) VALUES($1,$2,$3,now(),$4,now())
    ON CONFLICT(bot_id) DO UPDATE SET last_heartbeat=now(),telemetry=EXCLUDED.telemetry,updated_at=now()`,
    [bot.id,bot.name,bot.strategy,JSON.stringify(telemetry)]);
  const last = await dbQuery("SELECT max(captured_at) AS at FROM metric_snapshots WHERE bot_id=$1",[bot.id]);
  if (!last.rows[0].at || Date.now() - new Date(last.rows[0].at).getTime() >= 60000) {
    await dbQuery(`INSERT INTO metric_snapshots(bot_id,balance,equity,pnl_today,pnl_total,realized_pnl,unrealized_pnl,win_rate,open_positions,trades_today,daily_drawdown_pct,margin_used_pct,fees,funding_fees)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [bot.id,...["balance","equity","pnlToday","pnlTotal","realizedPnl","unrealizedPnl","winRate","openPositions","tradesToday","dailyDrawdownPct","marginUsedPct","fees","fundingFees"].map(k=>num(data[k]))]);
  }
}
async function persistCollections(botId, data) {
  if (!pool || !dbReady) return;
  if (Array.isArray(data.positions)) {
    const ids = [];
    for (const p of data.positions) {
      if (!p.positionId || !p.symbol) continue;
      ids.push(String(p.positionId));
      await dbQuery(`INSERT INTO positions(bot_id,position_id,symbol,side,quantity,entry_price,mark_price,leverage,margin,unrealized_pnl,pnl_pct,stop_loss,take_profit,liquidation_price,raw,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,now())
      ON CONFLICT(bot_id,position_id) DO UPDATE SET symbol=EXCLUDED.symbol,side=EXCLUDED.side,quantity=EXCLUDED.quantity,entry_price=EXCLUDED.entry_price,mark_price=EXCLUDED.mark_price,leverage=EXCLUDED.leverage,margin=EXCLUDED.margin,unrealized_pnl=EXCLUDED.unrealized_pnl,pnl_pct=EXCLUDED.pnl_pct,stop_loss=EXCLUDED.stop_loss,take_profit=EXCLUDED.take_profit,liquidation_price=EXCLUDED.liquidation_price,raw=EXCLUDED.raw,updated_at=now()`,
      [botId,String(p.positionId),String(p.symbol),p.side||null,num(p.quantity),num(p.entryPrice),num(p.markPrice),num(p.leverage),num(p.margin),num(p.unrealizedPnl),num(p.pnlPct),num(p.stopLoss),num(p.takeProfit),num(p.liquidationPrice),JSON.stringify(p)]);
    }
    if (ids.length) await dbQuery("DELETE FROM positions WHERE bot_id=$1 AND NOT(position_id = ANY($2::text[]))",[botId,ids]);
    else await dbQuery("DELETE FROM positions WHERE bot_id=$1",[botId]);
  }
  if (Array.isArray(data.orders)) {
    for (const o of data.orders) {
      if (!o.orderId) continue;
      await dbQuery(`INSERT INTO orders(bot_id,order_id,symbol,side,order_type,price,quantity,filled_quantity,status,reduce_only,created_at,raw,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,now())
      ON CONFLICT(bot_id,order_id) DO UPDATE SET status=EXCLUDED.status,filled_quantity=EXCLUDED.filled_quantity,price=EXCLUDED.price,raw=EXCLUDED.raw,updated_at=now()`,
      [botId,String(o.orderId),o.symbol||null,o.side||null,o.orderType||null,num(o.price),num(o.quantity),num(o.filledQuantity),o.status||"unknown",!!o.reduceOnly,iso(o.createdAt),JSON.stringify(o)]);
    }
  }
  if (Array.isArray(data.trades)) {
    for (const t of data.trades) {
      if (!t.tradeId) continue;
      await dbQuery(`INSERT INTO trades(bot_id,trade_id,strategy,symbol,side,entry_time,exit_time,entry_price,exit_price,quantity,leverage,gross_pnl,trading_fee,funding_fee,net_pnl,exit_reason,holding_seconds,raw)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
      ON CONFLICT(bot_id,trade_id) DO UPDATE SET exit_time=EXCLUDED.exit_time,exit_price=EXCLUDED.exit_price,gross_pnl=EXCLUDED.gross_pnl,trading_fee=EXCLUDED.trading_fee,funding_fee=EXCLUDED.funding_fee,net_pnl=EXCLUDED.net_pnl,exit_reason=EXCLUDED.exit_reason,raw=EXCLUDED.raw`,
      [botId,String(t.tradeId),t.strategy||null,t.symbol||null,t.side||null,iso(t.entryTime),iso(t.exitTime),num(t.entryPrice),num(t.exitPrice),num(t.quantity),num(t.leverage),num(t.grossPnl),num(t.tradingFee),num(t.fundingFee),num(t.netPnl),t.exitReason||null,num(t.holdingSeconds),JSON.stringify(t)]);
    }
    await dbQuery(`DELETE FROM trades t WHERE t.bot_id=$1 AND t.trade_id NOT IN (SELECT trade_id FROM trades WHERE bot_id=$1 ORDER BY exit_time DESC NULLS LAST LIMIT 30)`,[botId]);
  }
  if (Array.isArray(data.events)) {
    for (const e of data.events.slice(0,50)) {
      await dbQuery("INSERT INTO system_events(bot_id,event_type,severity,detail,symbol,occurred_at,raw) VALUES($1,$2,$3,$4,$5,$6,$7)",
        [botId,String(e.type||"bot_event").slice(0,80),String(e.severity||"info").slice(0,16),String(e.detail||"").slice(0,500),e.symbol||null,iso(e.at)||new Date().toISOString(),JSON.stringify(e)]);
    }
  }
  await dbQuery("DELETE FROM metric_snapshots WHERE captured_at < now() - interval '30 days'");
  await dbQuery("DELETE FROM system_events WHERE occurred_at < now() - interval '30 days'");
  await dbQuery(`DELETE FROM orders o WHERE o.bot_id=$1 AND lower(coalesce(o.status,'')) NOT IN ('open','live','partially_filled','partially-filled') AND o.order_id NOT IN (SELECT order_id FROM orders WHERE bot_id=$1 AND lower(coalesce(status,'')) NOT IN ('open','live','partially_filled','partially-filled') ORDER BY updated_at DESC LIMIT 30)`,[botId]);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (req.method === "OPTIONS") { res.writeHead(204, { "access-control-allow-methods": "GET,POST,OPTIONS", "access-control-allow-headers": "content-type,authorization" }); return res.end(); }
    if (req.method === "GET" && url.pathname === "/api/health") return json(res, 200, { ok: true, service: "bot-command-center", mode: "read-only", database: dbReady ? "connected" : "unavailable", authConfigured: !!ADMIN_PASSWORD, time: new Date().toISOString() });
    if (req.method === "GET" && url.pathname === "/api/session") return json(res, 200, { authConfigured: !!ADMIN_PASSWORD, authenticated: !!sessionFor(req) });
    if (req.method === "POST" && url.pathname === "/api/login") {
      if (!ADMIN_PASSWORD) return json(res, 503, { error: "Set ADMIN_PASSWORD in Railway Variables before using the dashboard." });
      const ip = req.socket.remoteAddress || "unknown"; const attempt = loginAttempts.get(ip) || { count:0, until:0 };
      if (attempt.until > Date.now()) return json(res, 429, { error: "Too many attempts. Try again later." });
      const data = await body(req);
      if (!safeEqual(data.password || "", ADMIN_PASSWORD)) {
        attempt.count++; if (attempt.count >= 5) { attempt.until = Date.now() + 10*60*1000; attempt.count = 0; } loginAttempts.set(ip,attempt);
        return json(res, 401, { error: "Invalid password" });
      }
      loginAttempts.delete(ip); const token = randomBytes(32).toString("base64url"); sessions.set(token,Date.now()+SESSION_TTL_MS);
      return json(res, 200, { authenticated:true }, { "set-cookie": `cc_session=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=43200` });
    }
    if (req.method === "POST" && url.pathname === "/api/logout") {
      const token=sessionFor(req); if(token) sessions.delete(token);
      return json(res,200,{authenticated:false},{ "set-cookie":"cc_session=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0" });
    }
    if (req.method === "POST" && url.pathname.startsWith("/api/heartbeat/")) {
      if (!INGEST_TOKEN || !safeEqual(req.headers.authorization || "", `Bearer ${INGEST_TOKEN}`)) return json(res, 401, { error: "Unauthorized" });
      const requestedBotId=url.pathname.split("/").pop(); const botId=requestedBotId==="adaptive-engine"?"adaptive":requestedBotId; const bot=state.get(botId); if(!bot) return json(res,404,{error:"Unknown bot id"});
      const data=await body(req);
      const numericFields=["equity","balance","pnlToday","pnlTotal","realizedPnl","unrealizedPnl","winRate","openPositions","tradesToday","dailyDrawdownPct","marginUsedPct","fees","fundingFees"];
      for(const key of numericFields) if(data[key]!==undefined && num(data[key])===null) return json(res,400,{error:`Invalid numeric field: ${key}`});
      bot.lastHeartbeat=new Date().toISOString();
      bot.telemetry=Object.fromEntries(numericFields.map(k=>[k,data[k]===undefined?null:num(data[k])]));
      bot.telemetry.exchangeConnected=typeof data.exchangeConnected==="boolean"?data.exchangeConnected:null;
      bot.telemetry.lastSignal=typeof data.lastSignal==="string"?data.lastSignal.slice(0,160):null;
      bot.telemetry.updatedAt=bot.lastHeartbeat;
      await persistHeartbeat(bot,data); await persistCollections(botId,data);
      addEvent("heartbeat",botId,"Telemetry received");
      return json(res,202,{accepted:true,botId,receivedAt:bot.lastHeartbeat,database:dbReady?"connected":"unavailable"});
    }
    if (url.pathname.startsWith("/api/") && !requireAuth(req,res)) return;
    if (req.method==="GET" && url.pathname==="/api/bots") return json(res,200,{bots:await loadBots(),staleAfterMs:STALE_AFTER_MS,mode:"read-only"});
    if (req.method==="GET" && url.pathname==="/api/overview") {
      const bots=await loadBots(); let positions=[],trades=[],latest=null;
      if(dbReady){ const [p,t,m]=await Promise.all([dbQuery("SELECT * FROM positions ORDER BY updated_at DESC"),dbQuery("SELECT * FROM trades ORDER BY exit_time DESC NULLS LAST LIMIT 90"),dbQuery("SELECT captured_at FROM metric_snapshots ORDER BY captured_at DESC LIMIT 1")]); positions=p.rows; trades=t.rows; latest=m.rows[0]?.captured_at||null; }
      const sum=k=>bots.reduce((a,b)=>a+(num(b.telemetry?.[k])??0),0);
      return json(res,200,{bots,summary:{equity:sum("equity"),balance:sum("balance"),pnlToday:sum("pnlToday"),realizedPnl:sum("realizedPnl"),unrealizedPnl:sum("unrealizedPnl"),openPositions:dbReady?positions.length:bots.reduce((a,b)=>a+(num(b.telemetry?.openPositions)??0),0),winRate:null,marginUsedPct:null},positions:positions.slice(0,100),recentTrades:trades.slice(0,10),dataFreshness:latest,database:dbReady?"connected":"unavailable"});
    }
    if (req.method==="GET" && url.pathname==="/api/positions") { const r=await dbQuery("SELECT * FROM positions ORDER BY updated_at DESC"); return json(res,200,{positions:r.rows}); }
    if (req.method==="GET" && url.pathname==="/api/orders") { const r=await dbQuery("SELECT * FROM orders ORDER BY updated_at DESC LIMIT 200"); return json(res,200,{orders:r.rows}); }
    if (req.method==="GET" && url.pathname==="/api/trades") { const r=await dbQuery("SELECT * FROM trades ORDER BY exit_time DESC NULLS LAST LIMIT 90"); return json(res,200,{trades:r.rows}); }
    if (req.method==="GET" && url.pathname==="/api/events") {
      if(dbReady){const r=await dbQuery("SELECT id,bot_id AS botId,event_type AS type,severity,detail,symbol,occurred_at AS at FROM system_events WHERE occurred_at>now()-interval '30 days' ORDER BY occurred_at DESC LIMIT 100");return json(res,200,{events:r.rows});}
      return json(res,200,{events:events.slice(0,50)});
    }
    if (req.method==="GET" && url.pathname==="/api/performance") {
      const days=Math.min(30,Math.max(1,Number(url.searchParams.get("days")||30)));
      const r=await dbQuery(`SELECT bot_id,date_trunc('day',captured_at) AS day,max(equity) AS equity,max(balance) AS balance,max(pnl_total) AS pnl_total FROM metric_snapshots WHERE captured_at>now()-make_interval(days => $1::int) GROUP BY bot_id,date_trunc('day',captured_at) ORDER BY day`,[days]);
      const t=await dbQuery("SELECT bot_id,count(*)::int AS trades,sum(net_pnl) AS net_pnl,count(*) FILTER (WHERE net_pnl>0)::int AS wins,count(*) FILTER (WHERE net_pnl<0)::int AS losses,avg(net_pnl) AS avg_trade FROM trades GROUP BY bot_id");
      return json(res,200,{snapshots:r.rows,tradeStats:t.rows,days});
    }
    if (req.method==="GET" && url.pathname==="/api/risk") {
      const r=await dbQuery("SELECT bot_id,symbol,side,quantity,entry_price,mark_price,leverage,margin,unrealized_pnl,liquidation_price,updated_at FROM positions ORDER BY margin DESC NULLS LAST");
      return json(res,200,{positions:r.rows,openPositions:r.rowCount});
    }
    if (req.method==="GET" && url.pathname==="/") { const html=await readFile(join(process.cwd(),"public","index.html")); res.writeHead(200,{"content-type":"text/html; charset=utf-8","cache-control":"no-store","content-security-policy":"default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:"}); return res.end(html); }
    if (req.method==="GET" && url.pathname==="/favicon.ico") { res.writeHead(204); return res.end(); }
    return json(res,404,{error:"Not found"});
  } catch(e) { console.error("Request failed:",e.message); return json(res,400,{error:e.message||"Bad request"}); }
});
server.listen(PORT,"0.0.0.0",async()=>{ console.log(`Bot Command Center listening on ${PORT}`); await initDb(); });
