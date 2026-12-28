// 上金所实时行情代理 Worker（部署名：gold-silver-live）
// 访问地址：https://gold-silver-live.hejieyanghomei520.workers.dev/live
// 数据来源：https://www.sge.com.cn/graph/quotations?instid=Au99.99 / Ag(T+D)
// 返回当前交易时段的分钟价（now 指针处）、时段高低价和分时序列；带 CORS，缓存 15 秒。
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";
const TARGETS = [
  { key: "gold", instid: "Au99.99", name: "上金所 Au99.99", metal: "黄金", factor: 1 },
  { key: "silver", instid: "Ag(T+D)", name: "上金所 Ag(T+D)", metal: "白银", factor: 0.001 },
];

function beijingNow() {
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  }).formatToParts(new Date());
  const p = Object.fromEntries(parts.map(x => [x.type, x.value]));
  return {
    date: p.year + "-" + p.month + "-" + p.day,
    time: p.hour + ":" + p.minute,
    iso: p.year + "-" + p.month + "-" + p.day + "T" + p.hour + ":" + p.minute + ":" + p.second + "+08:00",
  };
}

function num(v) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  if (!s || s === "-" || s === "-2" || s === "-2.0") return null;
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseSeries(data, factor) {
  const times = Array.isArray(data.times) ? data.times : [];
  const raw = Array.isArray(data.data) ? data.data : [];
  const now = typeof data.now === "string" ? data.now : "";
  const nowIdx = times.lastIndexOf(now);
  const end = nowIdx >= 0 ? nowIdx : times.length - 1;
  let last = -1;
  for (let i = end; i >= 0; i--) {
    if (num(raw[i]) !== null) { last = i; break; }
  }
  if (last < 0) return null;
  let high = null, low = null;
  const outTimes = [], outValues = [];
  for (let i = 0; i <= last; i++) {
    const n = num(raw[i]);
    const p = n === null ? null : Math.round(n * factor * 1000) / 1000;
    outTimes.push(times[i]);
    outValues.push(p);
    if (p !== null) {
      if (high === null || p > high) high = p;
      if (low === null || p < low) low = p;
    }
  }
  const price = Math.round(num(raw[last]) * factor * 1000) / 1000;
  return {
    price, time: times[last] || now || "", high, low,
    live: nowIdx >= 0 && last === nowIdx,
    series: { times: outTimes, values: outValues },
  };
}

async function fetchOne(target) {
  const url = "https://www.sge.com.cn/graph/quotations?instid=" + encodeURIComponent(target.instid);
  const res = await fetch(url, {
    headers: { "User-Agent": UA, "Referer": "https://www.sge.com.cn/", "Accept": "application/json" },
    cf: { cacheTtl: 15, cacheEverything: true },
  });
  if (!res.ok) throw new Error("sge " + target.instid + " HTTP " + res.status);
  const data = await res.json();
  const q = parseSeries(data, target.factor);
  if (!q) throw new Error("sge " + target.instid + " no price");
  return {
    key: target.key, name: target.name, metal: target.metal, unit: "元/克",
    price: q.price, time: q.time, high: q.high, low: q.low, live: q.live,
    series: q.series,
  };
}

async function buildPayload() {
  const settled = await Promise.allSettled(TARGETS.map(fetchOne));
  const market = [], errors = [];
  settled.forEach((r, i) => {
    if (r.status === "fulfilled") market.push(r.value);
    else errors.push(TARGETS[i].instid + ": " + ((r.reason && r.reason.message) || r.reason));
  });
  const now = beijingNow();
  return {
    ok: market.length > 0, updated_at: now.iso, date: now.date, time: now.time,
    source: "上海黄金交易所（https://www.sge.com.cn/）", market, errors,
  };
}

export default {
  async fetch(request, env, ctx) {
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Cache-Control": "public, max-age=15",
      "Content-Type": "application/json; charset=utf-8",
    };
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const url = new URL(request.url);
    if (url.pathname !== "/" && url.pathname !== "/live") {
      return new Response(JSON.stringify({ ok: false, error: "not found" }), { status: 404, headers: cors });
    }
    try {
      const payload = await buildPayload();
      return new Response(JSON.stringify(payload), { status: payload.ok ? 200 : 502, headers: cors });
    } catch (e) {
      return new Response(JSON.stringify({ ok: false, error: String((e && e.message) || e) }), { status: 502, headers: cors });
    }
  },
};
