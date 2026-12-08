/**
 * Komari CPU 温度「独立显示」插件 v3.0.0
 *
 * 效果：主题的独立「系统温度」曲线/卡片显示 CPU 温度；GPU 曲线里不再出现 CPU_Temp。
 *
 * 数据流：
 *   乙机 Agent 读本机 CPU 温度 -> 伪装成名为 CPU_Temp 的 GPU 设备上报
 *   -> 服务端 metricstore 存 gpu.temperature 指标(tags.device_name=CPU_Temp)
 *   -> 本插件用 public:queryMetrics 查出 CPU_Temp 历史点，按 entity_id 缓存
 *   -> 拦截主题的 public:queryMetrics 响应：
 *        ① 注入一条 metric_key="temperature" 的 series  -> 主题「系统温度」独立曲线出现
 *        ② 剔除 gpu.temperature series 中 device_name=CPU_Temp 的点/序列 -> GPU 曲线不再显示
 *   -> 保留对详情页卡片 /api/nodes、getNodeRecentStatus 的瞬时温度回填（兜底）
 *
 * 服务端零改动，主题零改动，Agent 零改动（沿用已发的 CPU 温度版）。
 */
const server = require("server");

const FAKE_NAME = "CPU_Temp";
const SRC_METRIC = "gpu.temperature";   // Agent 借道的指标
const NEW_METRIC = "temperature";       // 主题「系统温度」曲线真正读的指标
const CHART_KEYS = ["cpu.usage", "gpu.temperature", "memory.used", "load.average", "temperature"];

// 缓存：entityID -> [{t: 毫秒, v: 温度, ts: 原始时间}]，按 t 升序
const cache = new Map();
let cacheFetchedAt = 0;

function normTime(x) {
  if (x == null) return NaN;
  if (typeof x === "number") return x < 1e11 ? x * 1000 : x;
  const n = Date.parse(x);
  return isFinite(n) ? n : NaN;
}

// 拉取所有节点 CPU_Temp 历史点，按 entity_id 建索引
async function refreshTempSeries(hours = 6) {
  try {
    const res = await server.call("public:queryMetrics", {
      metric_key: SRC_METRIC,
      hours: hours,
      max_points: 2000,
      tags: { device_name: FAKE_NAME },
    });
    const series = Array.isArray(res?.series)
      ? res.series
      : (Array.isArray(res) ? res : (Array.isArray(res?.data?.series) ? res.data.series : []));

    const next = new Map();
    for (const s of series) {
      const pts = Array.isArray(s?.points) ? s.points : [];
      const arr = [];
      for (const p of pts) {
        if (p == null || p.value == null) continue;
        const t = normTime(p.time ?? p.timestamp ?? p.ts);
        if (!isFinite(t)) continue;
        const dev = p.tags?.device_name ?? s.tags?.device_name ?? s.tag?.device_name;
        if (dev && String(dev).toLowerCase() !== FAKE_NAME.toLowerCase()) continue;
        const v = Number(p.value);
        if (!isFinite(v) || v <= 0) continue;
        arr.push({ t, v: Math.round(v * 10) / 10, ts: p.time ?? new Date(t).toISOString() });
      }
      if (!arr.length) continue;
      const eid = String(s.entity_id ?? s.entityID ?? s.uuid ?? "");
      if (!next.has(eid)) next.set(eid, []);
      next.get(eid).push(...arr);
    }
    for (const [k, v] of next) {
      v.sort((a, b) => a.t - b.t);
      const dedup = [];
      for (const p of v) {
        if (dedup.length && dedup[dedup.length - 1].t === p.t) dedup[dedup.length - 1] = p;
        else dedup.push(p);
      }
      next.set(k, dedup);
    }
    cache.clear();
    for (const [k, v] of next) cache.set(k, v);
    cacheFetchedAt = Date.now();
    return true;
  } catch (e) {
    console.log("[cpu-temp] queryMetrics failed:", e && e.message);
    return false;
  }
}

async function ensureCache(hours = 6) {
  if (Date.now() - cacheFetchedAt > 20000 || cache.size === 0) await refreshTempSeries(hours);
}

function isCpuTempTag(o) {
  const tags = o?.tags ?? o?.tag ?? o?.labels ?? {};
  const n = String(tags.device_name ?? tags.gpu_name ?? tags.name ?? "");
  return n.trim().toLowerCase() === FAKE_NAME.toLowerCase();
}

function parseBody(body) {
  if (typeof body !== "string" || body.length < 2) return null;
  try { return JSON.parse(body); } catch (e) { return null; }
}

// 递归找出所有含 series 数组的对象（兼容各种 JSON-RPC 包装层级）
function getSeriesContainers(obj) {
  const found = [];
  const walk = (o, depth) => {
    if (!o || typeof o !== "object" || depth > 6) return;
    if (Array.isArray(o.series)) found.push(o);
    for (const k of Object.keys(o)) {
      const v = o[k];
      if (v && typeof v === "object") walk(v, depth + 1);
    }
  };
  walk(obj, 0);
  return found;
}

// 核心：拦截主题 queryMetrics 响应 -> 注入 temperature + 剔除 GPU 曲线里的 CPU_Temp
async function rewriteMetricsResponse(res) {
  await ensureCache(6);
  const obj = parseBody(res.body);
  if (!obj) return;
  const containers = getSeriesContainers(obj);
  if (!containers.length) return;

  let changed = false;
  for (const c of containers) {
    const series = c.series;
    if (!Array.isArray(series) || !series.length) continue;

    // 只处理图表类响应（至少含一个白名单指标），避免污染无关查询
    if (!series.some((s) => CHART_KEYS.includes(s?.metric_key))) continue;

    // 确定本响应对应的节点 entity_id
    let entity = "";
    for (const s of series) {
      if (s?.entity_id) { entity = String(s.entity_id); break; }
    }

    // ① 剔除 GPU 温度序列里的 CPU_Temp（整条序列或点上的标签）
    const gpuKept = [];
    for (const s of series) {
      if (s?.metric_key !== SRC_METRIC) { gpuKept.push(s); continue; }
      if (isCpuTempTag(s)) { changed = true; continue; }
      const pts = Array.isArray(s.points) ? s.points : [];
      const kept = pts.filter((p) => {
        const dev = p?.tags?.device_name ?? p?.device_name ?? p?.labels?.device_name;
        if (dev && String(dev).trim().toLowerCase() === FAKE_NAME.toLowerCase()) { changed = true; return false; }
        return true;
      });
      if (kept.length !== pts.length) { s.points = kept; changed = true; }
      gpuKept.push(s);
    }
    c.series = gpuKept;

    // ② 注入 temperature series（只注入当前节点的点，时间沿用原始格式）
    const hasTemp = c.series.some((s) => s?.metric_key === NEW_METRIC && Array.isArray(s.points) && s.points.length);
    const points = (cache.get(entity) || cache.get("") || []).map((p) => ({
      time: p.ts,
      value: p.v,
      tags: { device_name: "CPU" },
    }));
    if (!hasTemp && points.length) {
      c.series.push({
        metric_key: NEW_METRIC,
        entity_id: entity,
        type: "gauge",
        unit: "°C",
        tags: { device_name: "CPU" },
        downsampled: false,
        count: points.length,
        points: points,
      });
      changed = true;
    }
  }
  if (changed) res.body = JSON.stringify(obj);
}

// 按 record.time 找最接近的温度
function fillRecord(rec) {
  const uuid = String(rec.client ?? rec.uuid ?? "");
  const arr = cache.get(uuid) || cache.get("") || [];
  if (!arr.length) return false;
  const rt = normTime(rec.time);
  let best = arr[arr.length - 1];
  if (isFinite(rt)) {
    for (const p of arr) { if (Math.abs(p.t - rt) < Math.abs(best.t - rt)) best = p; }
  }
  if (best && best.v > 0) { rec.temp = best.v; return true; }
  return false;
}

// 回填 getNodeRecentStatus.records[] 的 temp（卡片 + 老图表数据源）
function fillRecentRecords(obj) {
  let changed = false;
  const apply = (o) => {
    if (!o || typeof o !== "object") return;
    const result = o.result ?? o;
    const records = result?.records;
    if (!Array.isArray(records)) return;
    for (const rec of records) {
      if (!rec || typeof rec !== "object") continue;
      if (Number(rec.temp ?? 0) > 0) continue;
      if (fillRecord(rec)) changed = true;
    }
  };
  if (Array.isArray(obj)) obj.forEach(apply); else apply(obj);
  return changed;
}

// 回填 getNodesLatestStatus 的 {uuid: {...}} map 的 temp
function fillLatestMap(obj) {
  let changed = false;
  const result = obj?.result ?? obj;
  if (!result || typeof result !== "object" || Array.isArray(result)) return false;
  for (const [k, node] of Object.entries(result)) {
    if (!node || typeof node !== "object") continue;
    if (Number(node.temp ?? 0) > 0) continue;
    const uuid = String(node.client ?? node.uuid ?? node.id ?? k);
    const arr = cache.get(uuid) || cache.get("") || [];
    if (!arr.length) continue;
    const v = arr[arr.length - 1].v;
    if (v > 0) { node.temp = v; changed = true; }
  }
  return changed;
}

// response hook：完全根据 res.body 的内容判断类型（req.body 在 response hook 里恒为空）
async function handleRpcResponse(res) {
  await ensureCache(6);
  const obj = parseBody(res.body);
  if (!obj) return;
  const result = obj.result ?? obj;

  // A) queryMetrics 响应：含 series 数组 -> 注入 temperature + 剔除 GPU 的 CPU_Temp
  const containers = getSeriesContainers(obj);
  if (containers.length && containers.some((c) => c.series.some((s) => s?.metric_key === "gpu.temperature"))) {
    await rewriteMetricsResponse(res);
    return;
  }

  // B) getNodeRecentStatus：result.records[] -> 回填每条 temp
  if (result && Array.isArray(result.records)) {
    if (fillRecentRecords(obj)) res.body = JSON.stringify(obj);
    return;
  }

  // C) getNodesLatestStatus：{uuid: node} map -> 回填最新 temp
  if (result && typeof result === "object" && !Array.isArray(result)) {
    if (fillLatestMap(obj)) res.body = JSON.stringify(obj);
    return;
  }
}

function load() {
  server.hook("response", "POST /api/rpc2", async (req, res) => {
    try { await handleRpcResponse(res); } catch (e) {}
  });
  server.hook("response", "GET /api/rpc2", async (req, res) => {
    try { await handleRpcResponse(res); } catch (e) {}
  });

  server.hook("response", "/api/recent/*", async (req, res) => { try { await handleRpcResponse(res); } catch (e) {} });
  server.hook("response", "/api/records/load", async (req, res) => { try { await handleRpcResponse(res); } catch (e) {} });

  server.route("GET", "/cpu-temp-status", async (req, res) => {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    await refreshTempSeries(1);
    const summary = {};
    let total = 0;
    for (const [k, v] of cache) { summary[k || "(default)"] = v.length ? v[v.length - 1].v : null; total += v.length; }
    res.end(JSON.stringify({ ok: true, latestByNode: summary, points: total }));
  });

  console.log("[cpu-temp] v3 loaded");
  refreshTempSeries(6);
}

function unload() {
  cache.clear();
  console.log("[cpu-temp] v3 unloaded");
}
