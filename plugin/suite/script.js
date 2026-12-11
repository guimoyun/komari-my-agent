/*
 * Komari 监控增强插件（合并版 v3.1.0）
 * ---------------------------------------------------------------
 * 由两个插件合并而来，一套搞定：
 *   A. CPU 型号管理器 + 跑分链接站点配置（原 cpu-model-manager v2.0.0）
 *   B. CPU 温度独立显示（原 cpu-temp-report v3.0.1）
 *
 * 合并要点：两个插件原本都挂 /api/rpc2 的 response hook，合并为单一 hook，
 * 先做 cpu_name 改写，再做温度注入/回填，避免双 hook 互相覆盖。
 * Agent 通过独立能力心跳上报电池与温度能力；电量不再伪装成 GPU 指标。
 */

/*
 * Komari CPU 型号管理器 + 跑分链接站点配置
 * ---------------------------------------------------------------
 * 功能一：pages/admin.html 左边选服务器、右边填型号，按 UUID 改写下发到前端的 cpu_name
 *         （映射存 mapping.json，通过 response / wsSend 钩子改写 /rpc2）
 * 功能二：跑分链接可指定任意网站 / 按型号关键词自动选站 / 按服务器覆盖。
 *         通过 server.injectHTML() 注入一段前端脚本，拦截主题生成的 PassMark 链接并重写 href，
 *         主题源码无需改动。配置存 bench-config.json，注入脚本实时 fetch，改完刷新即生效。
 */

const server = require("server");
const fs = require("fs");
const path = require("path");

/* ============================================================
 * 零、CPU 温度独立显示模块（原 cpu-temp-report 合并入）
 * ------------------------------------------------------------
 * 数据流：Agent 读 CPU 温度 -> 兼容上报 CPU_Temp 指标 -> 插件注入独立 temperature 曲线。
 * 电量与能力状态走独立 capabilities 心跳，前端和后台各自显示。
 * ============================================================ */
const TEMP_FAKE = "CPU_Temp";
const BATT_FAKE = "Battery"; // legacy metric, always removed from GPU charts
const SRC_METRIC = "gpu.temperature";        // Agent 借道的指标
const NEW_METRIC = "temperature";            // 主题「系统温度」曲线真正读的指标
const CHART_KEYS = ["cpu.usage", "gpu.temperature", "memory.used", "load.average", "temperature"];

const TEMP_MAX_AGE_MS = 180000;
const CAPABILITY_STALE_MS = 180000;
const tempCache = new Map();   // entityID -> [{t:ms, v:温度, ts:原始时间}]
const lastTemp = new Map();    // entityID -> latest valid sample, retained across outages
const nodeOnlineState = new Map(); // entityID -> latest panel online status
let tempCacheFetchedAt = 0;
let tempRefreshInFlight = null;

function tempNormTime(x) {
  if (x == null) return NaN;
  if (typeof x === "number") return x < 1e11 ? x * 1000 : x;
  const n = Date.parse(x);
  return isFinite(n) ? n : NaN;
}

async function refreshTempSeries(hours) {
  hours = hours || 6;
  try {
    const res = await server.call("public:queryMetrics", {
      metric_key: SRC_METRIC, hours: hours, max_points: 2000,
      tags: { device_name: TEMP_FAKE },
    });
    const series = metricSeriesFromResult(res);
    const next = new Map();
    for (const s of series) {
      const pts = Array.isArray(s?.points) ? s.points : [];
      const arr = [];
      for (const p of pts) {
        if (p == null || p.value == null) continue;
        const t = tempNormTime(p.time ?? p.timestamp ?? p.ts);
        if (!isFinite(t)) continue;
        const dev = p.tags?.device_name ?? s.tags?.device_name ?? s.tag?.device_name;
        if (dev && String(dev).toLowerCase() !== TEMP_FAKE.toLowerCase()) continue;
        const v = Number(p.value);
        if (!isFinite(v) || v <= 0 || v >= 150) continue;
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
    // A temporary empty query is common while a node is offline. Keep the
    // previous per-node history and a last-known sample so the detail chart
    // can render a horizontal line until the node reports again.
    for (const [k, v] of next) {
      tempCache.set(k, v);
      const latest = v[v.length - 1];
      const previous = lastTemp.get(k);
      if (latest && (!previous || latest.t >= previous.t)) lastTemp.set(k, latest);
    }
    tempCacheFetchedAt = Date.now();
    return true;
  } catch (e) {
    console.log("[cpu-model] 温度 queryMetrics 失败: " + (e && e.message));
    return false;
  }
}

async function ensureTempCache(hours) {
  // Empty results also have a TTL; concurrent responses share one RPC query.
  if (tempRefreshInFlight) return tempRefreshInFlight;
  if (tempCacheFetchedAt && Date.now() - tempCacheFetchedAt <= 20000) return;
  if (!tempRefreshInFlight) {
    tempCacheFetchedAt = Date.now();
    tempRefreshInFlight = refreshTempSeries(hours || 6).finally(() => { tempRefreshInFlight = null; });
  }
  await tempRefreshInFlight;
}

function metricSeriesFromResult(res) {
  const seen = new Set();
  const walk = (value, depth) => {
    if (!value || typeof value !== "object" || depth > 6 || seen.has(value)) return null;
    seen.add(value);
    if (Array.isArray(value)) {
      // queryMetrics may return the series array directly.
      if (value.length === 0 || value.every((item) => item && typeof item === "object" &&
          (Array.isArray(item.points) || typeof item.metric_key === "string"))) return value;
      for (const item of value) {
        const found = walk(item, depth + 1);
        if (found) return found;
      }
      return null;
    }
    if (Array.isArray(value.series)) return value.series;
    for (const key of Object.keys(value)) {
      const found = walk(value[key], depth + 1);
      if (found) return found;
    }
    return null;
  };
  return walk(res, 0) || [];
}

function isVirtualDevice(o, name) {
  const tags = o?.tags ?? o?.tag ?? o?.labels ?? {};
  const n = String(tags.device_name ?? tags.gpu_name ?? tags.name ?? "");
  return n.trim().toLowerCase() === name.toLowerCase();
}

function isOfflineNode(o, uuid) {
  if (o && typeof o === "object") {
    if (o.online === false || o.is_online === false || o.connected === false) return true;
    if (o.online === 0 || o.is_online === 0 || o.connected === 0) return true;
    const status = String(o.status ?? o.state ?? "").trim().toLowerCase();
    if (status === "offline" || status === "disconnected" || status === "离线") return true;
  }
  return !!uuid && nodeOnlineState.get(uuid) === false;
}

function latestTempFor(uuid) {
  const capability = capabilityMap && capabilityMap[uuid];
  if (capability && capability.temperature && capability.temperature.available === false) return null;
  const direct = lastTemp.get(uuid);
  if (direct) return direct;
  const arr = tempCache.get(uuid) || [];
  return arr.length ? arr[arr.length - 1] : null;
}

function flatTempPoints(sample, start, end) {
  if (!sample || !isFinite(sample.v) || sample.v <= 0) return [];
  if (isFinite(end) && sample.t > end) return [];
  const from = isFinite(start) ? Math.max(start, sample.t) : sample.t;
  const to = isFinite(end) ? Math.max(end, from) : from;
  const ts = (t) => new Date(t).toISOString();
  if (to === from) return [{ time: ts(from), value: sample.v }];
  return [{ time: ts(from), value: sample.v }, { time: ts(to), value: sample.v }];
}

function detailUUIDFromRequest(req) {
  const headers = req?.headers ?? {};
  const candidates = [headers.referer, headers.referrer, headers.Referer, req?.url];
  for (const candidate of candidates) {
    const value = Array.isArray(candidate) ? candidate[0] : candidate;
    const match = String(value ?? "").match(/(?:^|\/)instance\/([^/?#]+)/i);
    if (!match) continue;
    try { return decodeURIComponent(match[1]); } catch (e) { return match[1]; }
  }
  return "";
}

function makeTempSeries(entity, points) {
  return {
    metric_key: NEW_METRIC, entity_id: entity, type: "gauge", unit: "°C",
    tags: { device_name: "CPU" }, downsampled: false, count: points.length, points,
  };
}

function tempParseBody(body) {
  if (typeof body !== "string" || body.length < 2) return null;
  try { return JSON.parse(body); } catch (e) { return null; }
}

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

// 拦截图表响应：注入独立 temperature 曲线并移除 CPU_Temp 假设备
async function rewriteMetricsResponse(res, req) {
  await ensureTempCache(6);
  const obj = tempParseBody(res.body);
  if (!obj) return;
  const containers = getSeriesContainers(obj);
  if (!containers.length) return;
  const detailUUID = detailUUIDFromRequest(req);
  let changed = false;
  for (const c of containers) {
    const series = c.series;
    if (!Array.isArray(series)) continue;
    if (!series.length) {
      // queryMetrics can return an empty series list during an agent outage.
      // The browser Referer identifies the current detail page, so only that
      // node's last sample may be used as a fallback.
      const latest = detailUUID && latestTempFor(detailUUID);
      if (!latest || (!isOfflineNode(null, detailUUID) && Date.now() - latest.t > TEMP_MAX_AGE_MS)) continue;
      const rangeEnd = tempNormTime(c.end ?? c.end_time);
      const end = isFinite(rangeEnd) ? rangeEnd : Date.now();
      const rangeStart = tempNormTime(c.start ?? c.start_time);
      const points = flatTempPoints(latest, rangeStart, end)
        .map((p) => ({...p, tags:{device_name:"CPU"}}));
      if (!points.length) continue;
      c.series.push(makeTempSeries(detailUUID, points));
      changed = true;
      continue;
    }
    if (!series.some((s) => CHART_KEYS.includes(s?.metric_key))) continue;
    const entities = new Set(series.map((s) => String(s?.entity_id ?? "")).filter(Boolean));
    if (!entities.size && detailUUID) entities.add(detailUUID);
    const directTemps = new Map();
    for (const s of series) {
      if (s?.metric_key !== SRC_METRIC) continue;
      const entity = String(s.entity_id ?? "");
      if (!entity) continue;
      const pts = (s.points || []).filter((p) => {
        const device = p?.tags?.device_name ?? s.tags?.device_name ?? s.tag?.device_name;
        return String(device || "").toLowerCase() === TEMP_FAKE.toLowerCase() &&
          Number(p.value) > 0 && Number(p.value) < 150;
      });
      if (pts.length && !(capabilityMap[entity]?.temperature?.available === false)) {
        directTemps.set(entity, (directTemps.get(entity) || []).concat(pts));
      }
    }
    // ① 剔除 GPU 温度序列里的假设备（CPU_Temp 温度 + Battery 电量）
    const gpuKept = [];
    for (const s of series) {
      if (s?.metric_key !== SRC_METRIC) { gpuKept.push(s); continue; }
      if (isVirtualDevice(s, TEMP_FAKE) || isVirtualDevice(s, BATT_FAKE)) { changed = true; continue; }
      const pts = Array.isArray(s.points) ? s.points : [];
      const kept = pts.filter((p) => {
        const dev = p?.tags?.device_name ?? p?.device_name ?? p?.labels?.device_name;
        const n = String(dev ?? "").trim().toLowerCase();
        if (n === TEMP_FAKE.toLowerCase() || n === BATT_FAKE.toLowerCase()) { changed = true; return false; }
        return true;
      });
      if (kept.length !== pts.length) { s.points = kept; changed = true; }
      gpuKept.push(s);
    }
    c.series = gpuKept;

    // ② 注入 temperature series（主题「系统温度」独立曲线）
    for (const entity of entities) {
      const hasTemp = c.series.some((s) => s?.metric_key === NEW_METRIC &&
        String(s.entity_id ?? "") === entity && Array.isArray(s.points) && s.points.some((p) => Number(p.value) > 0));
      if (hasTemp) continue;
      // Use the CPU samples in this response first: they already match its
      // time range and downsampling. Never use another node's history.
      const times = series.filter((s) => String(s.entity_id ?? "") === entity)
        .flatMap((s) => (s.points || []).map((p) => tempNormTime(p.time ?? p.timestamp ?? p.ts)))
        .filter((t) => isFinite(t));
      const responseStart = tempNormTime(c.start ?? c.start_time);
      const responseEnd = tempNormTime(c.end ?? c.end_time);
      const start = isFinite(responseStart) ? responseStart
        : (times.length ? times.reduce((a, b) => Math.min(a, b), Infinity) : Date.now() - 6 * 3600000);
      const end = isFinite(responseEnd) ? responseEnd
        : (times.length ? times.reduce((a, b) => Math.max(a, b), -Infinity) : Date.now());
      let points = directTemps.get(entity);
      if (!points) {
        points = (tempCache.get(entity) || []).filter((p) => p.t >= start && p.t <= end)
          .map((p) => ({time:p.ts, value:p.v}));
      }
      if (!points.length) {
        const latest = latestTempFor(entity);
        if (!isOfflineNode(null, entity) && latest && Date.now() - latest.t > TEMP_MAX_AGE_MS) continue;
        points = flatTempPoints(latest, start, end);
      } else {
        // The panel exposes the authoritative query window in start/end.
        // Continue an offline node's last value to the chart's right edge.
        const latest = latestTempFor(entity);
        if (latest && isFinite(end) && latest.t < end &&
            (isOfflineNode(null, entity) || latest.t < end - TEMP_MAX_AGE_MS)) {
          points = points.concat([{ time: new Date(end).toISOString(), value: latest.v }]);
        }
      }
      if (!points.length) continue;
      // Remove zero-only placeholder curves for this node.
      c.series = c.series.filter((s) => !(s?.metric_key === NEW_METRIC && String(s.entity_id ?? "") === entity));
      points = points.map((p) => ({...p, tags:{device_name:"CPU"}}));
      c.series.push(makeTempSeries(entity, points));
      changed = true;
    }
  }
  if (changed) res.body = JSON.stringify(obj);
}

function fillTempRecord(rec) {
  const uuid = String(rec.client ?? rec.uuid ?? "");
  const arr = tempCache.get(uuid) || [];
  const latest = latestTempFor(uuid);
  if (!arr.length && !latest) return false;
  const rt = tempNormTime(rec.time);
  let best = latest || arr[arr.length - 1];
  if (isFinite(rt)) for (const p of arr) { if (Math.abs(p.t - rt) < Math.abs(best.t - rt)) best = p; }
  if (best && best.v > 0 &&
      (isOfflineNode(rec, uuid) || Math.abs(best.t - (isFinite(rt) ? rt : Date.now())) <= TEMP_MAX_AGE_MS)) {
    rec.temp = best.v;
    return true;
  }
  return false;
}

function fillRecentRecordsTemp(obj) {
  let changed = false;
  const apply = (o) => {
    if (!o || typeof o !== "object") return;
    const result = o.result ?? o;
    const records = result?.records;
    if (!Array.isArray(records)) return;
    for (const rec of records) {
      if (!rec || typeof rec !== "object") continue;
      if (Number(rec.temp ?? 0) > 0) continue;
      if (fillTempRecord(rec)) changed = true;
    }
  };
  if (Array.isArray(obj)) obj.forEach(apply); else apply(obj);
  return changed;
}

function fillLatestMapTemp(obj) {
  let changed = false;
  const result = obj?.result ?? obj;
  if (!result || typeof result !== "object") return false;
  const nodes = Array.isArray(result) ? result.map((node) => ["", node])
    : (result.client || result.uuid || result.id ? [["", result]] : Object.entries(result));
  for (const [k, node] of nodes) {
    if (!node || typeof node !== "object") continue;
    const uuid = String(node.client ?? node.uuid ?? node.id ?? k);
    if (typeof node.online === "boolean") nodeOnlineState.set(uuid, node.online);
    else if (typeof node.is_online === "boolean") nodeOnlineState.set(uuid, node.is_online);
    if (Number(node.temp ?? 0) > 0) continue;
    const latest = latestTempFor(uuid);
    if (!latest) continue;
    const v = latest.v;
    if (!isOfflineNode(node, uuid) && Date.now() - latest.t > TEMP_MAX_AGE_MS) continue;
    if (v > 0) { node.temp = v; changed = true; }
  }
  return changed;
}

// 温度响应处理：根据 res.body 内容判断类型（req.body 在 response hook 里恒为空）
async function handleTempResponse(req, res) {
  await ensureTempCache(6);
  const obj = tempParseBody(res.body);
  if (!obj) return;
  const result = obj.result ?? obj;
  const containers = getSeriesContainers(obj);
  const isRPC2 = /(?:^|\/)api\/rpc2(?:\?|$)|(?:^|\/)rpc2(?:\?|$)/i.test(String(req?.url ?? ""));
  if (containers.length && containers.some((c) => c.series.some((s) => CHART_KEYS.includes(s?.metric_key)))) {
    await rewriteMetricsResponse(res, req);
    return;
  }
  if (isRPC2 && containers.some((c) => Array.isArray(c.series) && c.series.length === 0)) {
    await rewriteMetricsResponse(res, req);
    return;
  }
  if (result && Array.isArray(result.records)) {
    if (fillRecentRecordsTemp(obj)) res.body = JSON.stringify(obj);
    return;
  }
  if (result && typeof result === "object" && !Array.isArray(result)) {
    if (fillLatestMapTemp(obj)) res.body = JSON.stringify(obj);
    return;
  }
}

/* ============================================================
 * 一、CPU 型号按服务器覆盖
 * ============================================================ */
const MAP_FILE = path.join(__storageDir__, "mapping.json");
let cpuMap = {}; // { "<uuid>": "自定义型号" }

function loadMap() {
  try {
    if (fs.existsSync(MAP_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(MAP_FILE, "utf8"));
      cpuMap = parsed && typeof parsed === "object" ? parsed : {};
    }
  } catch (e) {
    console.log("[cpu-model] 读取映射失败: " + e.message);
    cpuMap = {};
  }
}

function saveMap() {
  try {
    fs.writeFileSync(MAP_FILE, JSON.stringify(cpuMap, null, 2), "utf8");
    return true;
  } catch (e) {
    console.log("[cpu-model] 保存映射失败: " + e.message);
    return false;
  }
}

function rewrite(value, stats, keyHint) {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) rewrite(value[i], stats, null);
    return;
  }
  if (value && typeof value === "object") {
    if (typeof value.cpu_name === "string") {
      const uuid = typeof value.uuid === "string" ? value.uuid : keyHint;
      if (uuid && Object.prototype.hasOwnProperty.call(cpuMap, uuid)) {
        const target = cpuMap[uuid];
        if (target && target !== value.cpu_name) {
          value.cpu_name = target;
          stats.count++;
        }
      }
    }
    for (const k in value) {
      if (Object.prototype.hasOwnProperty.call(value, k)) rewrite(value[k], stats, k);
    }
  }
}

function processBody(raw) {
  if (!raw || typeof raw !== "string") return null;
  const t = raw.trim();
  if (t.charAt(0) !== "{" && t.charAt(0) !== "[") return null;
  let obj;
  try { obj = JSON.parse(t); } catch (e) { return null; }
  const stats = { count: 0 };
  rewrite(obj, stats, null);
  if (!stats.count) return null;
  return JSON.stringify(obj);
}

async function onHttpResponse(req, res) {
  // 先做 CPU 型号改写（原 cpu-model 功能）
  try {
    const next = processBody(res.body);
    if (next !== null) res.body = next;
  } catch (e) {}
  // 再做温度注入/回填（原 cpu-temp 功能）
  try {
    await handleTempResponse(req, res);
  } catch (e) {}
}

function onWsSend(ctx, msg) {
  if (!msg || typeof msg.data !== "string") return;
  const next = processBody(msg.data);
  if (next !== null) return { data: next, type: msg.type };
}

/* ============================================================
 * 二、跑分链接网站配置
 * ============================================================ */
const BENCH_FILE = path.join(__storageDir__, "bench-config.json");
const RATING_FILE = path.join(__storageDir__, "rating.json");
const CAPABILITY_FILE = path.join(__storageDir__, "battery.json");
let ratingMap = {}; // { "<uuid>": { tier: "C", label: "入门 ARM 级" } }
let capabilityMap = {}; // schema 2: UUID -> received capability heartbeat

function loadRating() {
  try {
    if (fs.existsSync(RATING_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(RATING_FILE, "utf8"));
      ratingMap = parsed && typeof parsed === "object" ? parsed : {};
    }
  } catch (e) {
    console.log("[cpu-model] 分级配置读取失败: " + e.message);
    ratingMap = {};
  }
}

function saveRating() {
  try {
    fs.writeFileSync(RATING_FILE, JSON.stringify(ratingMap, null, 2), "utf8");
    return true;
  } catch (e) {
    console.log("[cpu-model] 分级配置保存失败: " + e.message);
    return false;
  }
}

function loadCapabilities() {
  try {
    if (!fs.existsSync(CAPABILITY_FILE)) return;
    const parsed = JSON.parse(fs.readFileSync(CAPABILITY_FILE, "utf8"));
    // Deliberately ignore pre-capability battery files so an old value cannot
    // survive forever after a device is replaced or loses its battery.
    capabilityMap = parsed && parsed.schema === 2 && parsed.nodes && typeof parsed.nodes === "object"
      ? parsed.nodes : {};
  } catch (e) {
    console.log("[cpu-model] 读取能力状态失败: " + e.message);
    capabilityMap = {};
  }
}

function saveCapabilities() {
  const tmp = CAPABILITY_FILE + ".tmp";
  try {
    fs.writeFileSync(tmp, JSON.stringify({schema: 2, nodes: capabilityMap}, null, 2), "utf8");
    fs.renameSync(tmp, CAPABILITY_FILE);
    return true;
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    console.log("[cpu-model] 保存能力状态失败: " + e.message);
    return false;
  }
}

function principalAgentUUID(req) {
  const p = req && req.context && req.context.principal;
  if (!p) return "";
  // Komari's native plugin context exposes the authenticated Agent identity
  // as `client_uuid`. Keep the older aliases for panel compatibility, but
  // never use a body supplied UUID as the source of identity.
  for (const key of ["client_uuid", "uuid", "client_id", "clientId", "node_id", "nodeId", "subject", "id"]) {
    if (typeof p[key] === "string" && p[key].trim()) return p[key].trim();
  }
  return "";
}

function isAgentPrincipal(req) {
  const p = req && req.context && req.context.principal;
  if (!p) return false;
  const type = String(p.type || p.kind || p.principal_type || "").toLowerCase();
  // Depending on the panel version, token-authenticated agents are exposed
  // as `agent`, `client`, or an API-key principal carrying a client UUID.
  return type === "agent" || type === "client" || p.is_agent === true ||
    (type === "api_key" && !!principalAgentUUID(req));
}

function capabilityUUID(req, body) {
  const principalUUID = principalAgentUUID(req);
  const bodyUUID = typeof body.uuid === "string" ? body.uuid.trim() : "";
  if (principalUUID && bodyUUID && principalUUID !== bodyUUID) return {error: "uuid 与认证设备不一致"};
  if (principalUUID) return {uuid: principalUUID};
  if (isAgentPrincipal(req) && bodyUUID) return {uuid: bodyUUID};
  return {error: "无法确认 Agent 设备身份"};
}

function normalizeCapability(body) {
  const normalize = (value, kind) => {
    const available = value && value.available === true;
    if (!available) return {available: false, reason: String(value && value.reason || (kind === "battery" ? "not_present" : "not_detected"))};
    if (kind === "battery") {
      const level = Number(value.level);
      if (!Number.isFinite(level) || level < 0 || level > 100) throw new Error("电量 level 无效");
      const status = String(value.status || (value.charging ? "charging" : "unknown"));
      return {available: true, level: Math.round(level), charging: value.charging === true, status};
    }
    return {available: true};
  };
  return {
    battery: normalize(body.battery, "battery"),
    temperature: normalize(body.temperature, "temperature"),
    agent_version: typeof body.agent_version === "string" ? body.agent_version.slice(0, 64) : "",
  };
}

function publicBatteryMap() {
  const now = Date.now(), result = {};
  for (const [uuid, node] of Object.entries(capabilityMap)) {
    const b = node && node.battery;
    if (!b || b.available !== true) continue;
    result[uuid] = {level: b.level, charging: b.charging === true, status: b.status || "unknown",
      ts: Number(node.received_at || node.last_heartbeat || 0),
      stale: now - Number(node.received_at || node.last_heartbeat || 0) > CAPABILITY_STALE_MS,
      source: "agent"};
  }
  return result;
}

function publicCapabilities() {
  const now = Date.now(), out = {};
  for (const [uuid, node] of Object.entries(capabilityMap)) {
    const ts = Number(node && (node.received_at || node.last_heartbeat) || 0);
    out[uuid] = Object.assign({}, node, {stale: !ts || now - ts > CAPABILITY_STALE_MS});
  }
  return out;
}

// Agent capability heartbeat. Authentication identifies the UUID; body UUID is
// optional and can only confirm that identity.
function handleCapabilities(req, res) {
  if (!isAgentPrincipal(req)) return json(res, 401, {error: "需要 Agent 认证"});
  let body;
  try { body = JSON.parse(req.body || "{}"); } catch (e) { return json(res, 400, {error: "JSON 解析失败"}); }
  const identity = capabilityUUID(req, body);
  if (identity.error) return json(res, 403, {error: identity.error});
  let cap;
  try { cap = normalizeCapability(body); } catch (e) { return json(res, 400, {error: e.message}); }
  const now = Date.now();
  capabilityMap[identity.uuid] = {last_heartbeat: now, received_at: now, reported_at: body.reported_at || null,
    agent_version: cap.agent_version, battery: cap.battery, temperature: cap.temperature};
  if (!saveCapabilities()) return json(res, 500, {error: "写入能力状态失败"});
  return json(res, 200, {ok: true, uuid: identity.uuid, received_at: now});
}

function defaultBench() {
  return {
    defaultSite: "passmark",   // 全局默认网站 key
    autoMode: true,            // 是否按型号关键词自动选站
    sites: {
      passmark: "https://www.cpubenchmark.net/cpu_lookup.php?cpu={cpu}",
      geekbench: "https://browser.geekbench.com/v6/cpu/search?q={cpu}",
      cpumonkey: "https://www.cpu-monkey.com/en/search?q={cpu}",
      notebookcheck: "https://www.notebookcheck.net/index.php?id=95&type=988&search={cpu}",
      bmcx: "https://cpu.bmcx.com/",
      sbc: "https://sbc.compare/"
    },
    customTemplate: "",        // 自定义模板，用 {cpu} 占位
    autoRules: [
      // ARM / 移动 SoC / Apple Silicon：Geekbench 收录更全
      { pattern: "cortex-a|aarch64|armv8|armv9|apple m[1-9]|snapdragon|kirin|exynos|dimensity|neoverse|graviton|ampere|kunpeng|phytium|thunderx|cortex-x|mountain", site: "geekbench" },
      // 常见 x86：PassMark 收录更全
      { pattern: "xeon|epyc|core i|core ultra|ryzen|celeron|pentium|atom|threadripper|opteron|amd fx|core 2", site: "passmark" }
    ],
    byServer: {}               // { "<uuid>": "<site key | custom>" }
  };
}

let bench = defaultBench();

function normalizeBench(p) {
  const d = defaultBench();
  if (!p || typeof p !== "object") return d;
  return {
    defaultSite: typeof p.defaultSite === "string" ? p.defaultSite : d.defaultSite,
    autoMode: typeof p.autoMode === "boolean" ? p.autoMode : d.autoMode,
    sites: Object.assign({}, d.sites, (p.sites && typeof p.sites === "object") ? p.sites : {}),
    customTemplate: typeof p.customTemplate === "string" ? p.customTemplate : d.customTemplate,
    autoRules: Array.isArray(p.autoRules) ? p.autoRules : d.autoRules,
    byServer: (p.byServer && typeof p.byServer === "object") ? p.byServer : {}
  };
}

function loadBench() {
  try {
    if (fs.existsSync(BENCH_FILE)) {
      bench = normalizeBench(JSON.parse(fs.readFileSync(BENCH_FILE, "utf8")));
    }
  } catch (e) {
    console.log("[cpu-model] 跑分配置读取失败: " + e.message);
    bench = defaultBench();
  }
}

function saveBench() {
  try {
    fs.writeFileSync(BENCH_FILE, JSON.stringify(bench, null, 2), "utf8");
    return true;
  } catch (e) {
    console.log("[cpu-model] 跑分配置保存失败: " + e.message);
    return false;
  }
}

/* 注入到浏览器的脚本：拦截主题生成的 PassMark 链接并按配置重写。
 * 使用反引号字符串，内部不使用 ${} 模板插值，避免被运行时提前解析。 */
const INJECT_JS = `(function () {
  "use strict";
  var API = "/api/cpu-model/bench-config-public";
  var cfg = null;
  var UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

  // 主题分级配色（与 cpuBenchmark.ts / InstanceDetail.vue 保持一致）
  var ALL_TEXT = ["text-yellow-500", "text-blue-500", "text-green-500", "text-orange-500", "text-red-400", "text-muted-foreground"];
  var ALL_BAR = ["bg-yellow-500", "bg-blue-500", "bg-green-500", "bg-orange-500", "bg-red-400", "bg-slate-400"];
  var TIER_TEXT = { S: "text-yellow-500", A: "text-blue-500", B: "text-green-500", C: "text-orange-500", D: "text-red-400", "?": "text-muted-foreground" };
  var TIER_BAR = { S: "bg-yellow-500", A: "bg-blue-500", B: "bg-green-500", C: "bg-orange-500", D: "bg-red-400", "?": "bg-slate-400" };
  var TIER_PCT = { S: 92, A: 76, B: 58, C: 38, D: 20, "?": 0 };

  function currentUuid() {
    var m = String(location.href || "").match(UUID_RE);
    return m ? m[0] : "";
  }

  function pickSite(cpu, uuid) {
    if (!cfg) return null;
    // 1) 按服务器覆盖优先
    if (uuid && cfg.byServer && cfg.byServer[uuid]) {
      var s = cfg.byServer[uuid];
      if (s === "custom" || cfg.sites[s]) return s;
    }
    // 2) 按型号关键词自动选站
    if (cfg.autoMode && Array.isArray(cfg.autoRules)) {
      for (var i = 0; i < cfg.autoRules.length; i++) {
        var r = cfg.autoRules[i];
        if (!r || !r.pattern) continue;
        try {
          if (new RegExp(r.pattern, "i").test(cpu)) {
            if (r.site === "custom" || cfg.sites[r.site]) return r.site;
          }
        } catch (e) {}
      }
    }
    // 3) 全局默认
    return cfg.defaultSite || "passmark";
  }

  function templateFor(site) {
    if (!cfg) return "";
    if (site === "custom") return cfg.customTemplate || "";
    return cfg.sites[site] || "";
  }

  function rewrite() {
    if (!cfg) return;
    var uuid = currentUuid();
    var links = document.querySelectorAll('a[href*="cpubenchmark.net"]');
    for (var i = 0; i < links.length; i++) {
      var a = links[i];
      var href = a.getAttribute("href") || "";
      var cpu = "";
      try {
        var u = new URL(href, location.href);
        cpu = u.searchParams.get("cpu") || "";
      } catch (e) {}
      if (!cpu) continue;
      var site = pickSite(cpu, uuid);
      if (!site) continue;
      var tpl = templateFor(site);
      if (!tpl || tpl.indexOf("{cpu}") < 0) continue;
      var target = tpl.replace(/\\{cpu\\}/g, encodeURIComponent(cpu));
      if (a.getAttribute("href") !== target) {
        a.setAttribute("href", target);
        a.setAttribute("data-bench-site", site);
        a.setAttribute("title", "跑分查询（站点：" + site + "）");
      }
    }
    applyRating(uuid);
  }

  // 手动覆盖分级徽章：把主题算出的 tier / label / 进度条 / 配色改成指定值
  // 健壮版：纯遍历定位，不依赖跑分链接（二者是兄弟节点），且绝不使用带方括号的 CSS 选择器
  var applying = false;
  function findBadge() {
    // 进度条 div 带 inline width，是徽章最稳定的锚点；它的爷爷即徽章容器
    var bars = document.querySelectorAll('div[style*="width"]');
    for (var i = 0; i < bars.length; i++) {
      var bar = bars[i];
      var box = bar.parentElement && bar.parentElement.parentElement;
      if (!box) continue;
      var spans = box.querySelectorAll('span');
      var tierSpan = null, labelSpan = null;
      for (var j = 0; j < spans.length; j++) {
        var c = spans[j].className || "";
        if (!tierSpan && c.indexOf("font-bold") >= 0) tierSpan = spans[j];
        if (!labelSpan && c.indexOf("text-[11px]") >= 0) labelSpan = spans[j];
      }
      if (tierSpan && labelSpan) return { tierSpan: tierSpan, bar: bar, labelSpan: labelSpan };
    }
    return null;
  }

  function applyRating(uuid) {
    if (applying) return;
    if (!cfg || !cfg.rating || !uuid || !cfg.rating[uuid]) return;
    var r = cfg.rating[uuid];
    var tier = r.tier || "";
    var label = r.label || "";
    if (!tier && !label) return;
    var badge = findBadge();
    if (!badge) return;
    applying = true;
    try {
      var defaultLabel = { S: "顶级", A: "高性能", B: "主流", C: "较旧平台", D: "入门/老旧", "?": "未收录" };
      if (tier && TIER_TEXT[tier]) {
        var ts = badge.tierSpan;
        if (ts.textContent !== tier) ts.textContent = tier;
        for (var a = 0; a < ALL_TEXT.length; a++) if (ts.classList.contains(ALL_TEXT[a])) ts.classList.remove(ALL_TEXT[a]);
        if (!ts.classList.contains(TIER_TEXT[tier])) ts.classList.add(TIER_TEXT[tier]);
      }
      if (tier && TIER_BAR[tier]) {
        var bar = badge.bar;
        var wantW = TIER_PCT[tier] + "%";
        if (bar.style.width !== wantW) bar.style.width = wantW;
        for (var b = 0; b < ALL_BAR.length; b++) if (bar.classList.contains(ALL_BAR[b])) bar.classList.remove(ALL_BAR[b]);
        if (!bar.classList.contains(TIER_BAR[tier])) bar.classList.add(TIER_BAR[tier]);
      }
      var text = label || defaultLabel[tier] || "";
      if (text && badge.labelSpan.textContent !== text) badge.labelSpan.textContent = text;
    } catch (e) {
    } finally {
      applying = false;
    }
  }

  function init() {
    fetch(API, { credentials: "same-origin" })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (j && j.config) { cfg = j.config; cfg.rating = j.rating || {}; rewrite(); }
      })
      .catch(function () {});
  }

  /* ---------- 电量徽章 ---------- */
  var BATT_API = "/api/cpu-model/battery-public";
  var battState = null;
  var BATT_POLL_MS = 10000;
  var battUuid = "";
  var BATT_STALE_MS = 180000;

  function battColor(level, charging) {
    if (charging) return "#22c55e";
    if (level <= 15) return "#ef4444";
    if (level <= 35) return "#f59e0b";
    return "#22c55e";
  }

  // 找到 GPU 卡片：含文本 "GPU" 且带 break-words 值的小卡片
  function findGpuCard() {
    var spans = document.querySelectorAll("span");
    for (var i = 0; i < spans.length; i++) {
      var s = spans[i];
      if ((s.textContent || "").trim() !== "GPU") continue;
      // 向上找同时包含 break-words 兄弟的卡片容器
      var box = s.parentElement && s.parentElement.parentElement;
      if (!box) continue;
      if (box.querySelector(".break-words")) return box;
    }
    return null;
  }

  function renderBattery() {
    var uuid = currentUuid();
    if (uuid !== battUuid) {
      battUuid = uuid;
      battState = null;
    }
    if (!uuid || !battState || typeof battState.level !== "number") {
      var old = document.querySelectorAll('[data-cpu-battery]');
      for (var i = 0; i < old.length; i++) old[i].remove();
      return;
    }
    var stale = !battState.ts || Date.now() - battState.ts > BATT_STALE_MS;
    var level = Math.max(0, Math.min(100, Math.round(battState.level)));
    var charging = !stale && !!battState.charging;
    var sig = uuid + ":" + level + ":" + charging + ":" + stale + ":" + battState.ts;
    var card = findGpuCard();
    if (!card || !card.parentElement) return;
    var color = stale ? "#94a3b8" : battColor(level, charging);
    var parent = card.parentElement;
    var badge = parent.querySelector('[data-cpu-battery]');
    if (badge && badge.getAttribute("data-battery-signature") === sig) return;

    // 图标：充满/充电闪电 / 普通电池
    var icon = charging
      ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="' + color + '" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2L4.09 12.55a1 1 0 0 0 .77 1.63H11l-1 8 8.91-10.55a1 1 0 0 0-.77-1.63H12l1-8z"/></svg>'
      : '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="' + color + '" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="7" width="18" height="10" rx="2"/><path d="M22 11v2"/></svg>';

    if (!badge) {
      badge = document.createElement("div");
      badge.setAttribute("data-cpu-battery", "1");
      parent.appendChild(badge);
    }
    badge.className = "min-w-0 flex flex-col gap-1 rounded-sm bg-slate-500/5 p-2";
    badge.innerHTML =
      '<div class="flex gap-1 items-center text-muted-foreground">' + icon +
      '<span class="text-xs sm:text-sm">电量</span></div>' +
      '<div class="flex items-center gap-1.5">' +
        '<span class="text-xs sm:text-sm break-words" style="color:' + color + ';font-weight:600">' +
          level + '%' + (stale ? " · 离线（最后上报）" : (charging ? " ⚡充电中" : "")) + '</span>' +
      '</div>' +
      '<div style="height:5px;border-radius:9999px;background:rgba(148,163,184,.2);overflow:hidden;margin-top:2px">' +
        '<div style="height:100%;border-radius:9999px;background:' + color + ';width:' + level + '%;transition:width .6s"></div>' +
      '</div>' +
      '<span class="text-[11px] text-muted-foreground" data-cpu-battery-time>' +
        (battState.ts ? new Date(battState.ts).toLocaleString() : "上报时间未知") + '</span>';

    badge.setAttribute("data-battery-signature", sig);
  }

  function fetchBattery() {
    renderBattery();
    var uuid = currentUuid();
    if (!uuid) return;
    fetch(BATT_API + "?uuid=" + encodeURIComponent(uuid), { credentials: "same-origin", cache: "no-store" })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (currentUuid() !== uuid) return;
        var b = j && j.battery && j.battery[uuid];
        battState = b ? { level: b.level, charging: b.charging, ts: b.ts } : null;
        renderBattery();
      })
      .catch(function () {});
  }

  // 防重复初始化（injectHTML 可能被多次注入）
  if (window.__cpuModelInjected) return;
  window.__cpuModelInjected = true;

  init();
  fetchBattery();
  setInterval(fetchBattery, BATT_POLL_MS);
  window.addEventListener("hashchange", function () { rewrite(); renderBattery(); fetchBattery(); });
  window.addEventListener("popstate", function () { rewrite(); renderBattery(); fetchBattery(); });
  setInterval(function () { rewrite(); renderBattery(); }, 1500);
  // 说明：已移除 MutationObserver。它会因 renderBattery 重建 badge 节点而无限递归，
  // 导致页面（含管理后台）卡死。改用 1.5s 定时 rewrite + 10s 定时电量 + 路由事件兜底。
})();`;

/* ============================================================
 * 三、公共工具与路由
 * ============================================================ */
function json(res, code, obj) {
  res.statusCode = code;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(obj));
}

function isAdmin(req) {
  try {
    const p = req.context && req.context.principal;
    if (!p) return false;
    // Komari exposes the legacy "admin" role on scoped API keys too. These
    // browser-only management routes must require a logged-in user session.
    if (p.is_api_key === true || p.type === "api_key") return false;
    const roles = p.roles || [];
    const adminRole = roles.some((r) => String(r).toLowerCase() === "admin")
      || req.context.role === "admin";
    if (!adminRole) return false;
    return p.type === "user" || !p.type; // !type keeps compatibility with older panel contexts.
  } catch (e) {
    return false;
  }
}

function requestedBatteryUUID(req) {
  try {
    const raw = String(req?.url || "");
    const query = raw.indexOf("?") >= 0 ? raw.slice(raw.indexOf("?") + 1) : "";
    const pair = query.split("&").find((part) => part.split("=", 1)[0] === "uuid");
    if (!pair) return "";
    return decodeURIComponent(pair.slice(pair.indexOf("=") + 1).replace(/\+/g, " "));
  } catch (e) { return ""; }
}

function batteryResponse(req) {
  const uuid = requestedBatteryUUID(req);
  if (!uuid) return {};
  const all = publicBatteryMap();
  return Object.prototype.hasOwnProperty.call(all, uuid) ? {[uuid]: all[uuid]} : {};
}
function load() {
  loadMap();
  loadBench();
  loadRating();
  loadCapabilities();

  // 改写 /rpc2 下发数据（HTTP 与 WebSocket 都覆盖）
  server.hook("response", "/api/rpc2", onHttpResponse);
  server.hook("response", "/rpc2", onHttpResponse);
  server.hook("wsSend", "/api/rpc2", onWsSend);
  server.hook("wsSend", "/rpc2", onWsSend);
  // 温度：详情页卡片/老图表的额外数据接口
  server.hook("response", "/api/recent/*", onHttpResponse);
  server.hook("response", "/api/records/load", onHttpResponse);

  // ---------- CPU 型号管理接口 ----------
  server.route("GET", "/api/cpu-model/nodes", async function (req, res) {
    if (!isAdmin(req)) return json(res, 403, { error: "需要管理员登录" });
    try {
      const clients = await server.call("common:getNodes");
      const list = [];
      for (const uuid of Object.keys(clients || {})) {
        const c = clients[uuid] || {};
        list.push({
          uuid: uuid,
          name: c.name || "",
          cpu_name: c.cpu_name || "",
          customized: Object.prototype.hasOwnProperty.call(cpuMap, uuid)
        });
      }
      list.sort((a, b) => String(a.name).localeCompare(String(b.name)));
      return json(res, 200, { nodes: list });
    } catch (e) {
      return json(res, 502, { error: String(e && e.message || e) });
    }
  });

  server.route("GET", "/api/cpu-model/map", function (req, res) {
    if (!isAdmin(req)) return json(res, 403, { error: "需要管理员登录" });
    return json(res, 200, { map: cpuMap });
  });

  server.route("POST", "/api/cpu-model/map", function (req, res) {
    if (!isAdmin(req)) return json(res, 403, { error: "需要管理员登录" });
    let body;
    try { body = JSON.parse(req.body || "{}"); } catch (e) {
      return json(res, 400, { error: "JSON 解析失败" });
    }
    const uuid = body.uuid;
    if (!uuid || typeof uuid !== "string") {
      return json(res, 400, { error: "缺少 uuid" });
    }
    const model = typeof body.cpu_name === "string" ? body.cpu_name.trim() : "";
    if (model) cpuMap[uuid] = model;
    else delete cpuMap[uuid];
    if (!saveMap()) return json(res, 500, { error: "写入配置失败" });
    return json(res, 200, { ok: true, map: cpuMap });
  });

  // ---------- 跑分网站配置接口 ----------
  // 管理界面读写（管理员）
  server.route("GET", "/api/cpu-model/bench-config", function (req, res) {
    if (!isAdmin(req)) return json(res, 403, { error: "需要管理员登录" });
    return json(res, 200, { config: bench });
  });

  server.route("POST", "/api/cpu-model/bench-config", function (req, res) {
    if (!isAdmin(req)) return json(res, 403, { error: "需要管理员登录" });
    let body;
    try { body = JSON.parse(req.body || "{}"); } catch (e) {
      return json(res, 400, { error: "JSON 解析失败" });
    }
    bench = normalizeBench(body.config || body);
    if (!saveBench()) return json(res, 500, { error: "写入配置失败" });
    return json(res, 200, { ok: true, config: bench });
  });

  // 分级覆盖：读取（管理员）
  server.route("GET", "/api/cpu-model/rating", function (req, res) {
    if (!isAdmin(req)) return json(res, 403, { error: "需要管理员登录" });
    return json(res, 200, { rating: ratingMap });
  });

  // 分级覆盖：保存/清除某台服务器的 tier 与 label（均空则清除）
  server.route("POST", "/api/cpu-model/rating", function (req, res) {
    if (!isAdmin(req)) return json(res, 403, { error: "需要管理员登录" });
    let body;
    try { body = JSON.parse(req.body || "{}"); } catch (e) {
      return json(res, 400, { error: "JSON 解析失败" });
    }
    const uuid = body.uuid;
    if (!uuid || typeof uuid !== "string") {
      return json(res, 400, { error: "缺少 uuid" });
    }
    const tier = typeof body.tier === "string" ? body.tier.trim() : "";
    const label = typeof body.label === "string" ? body.label.trim() : "";
    if (tier || label) ratingMap[uuid] = { tier: tier, label: label };
    else delete ratingMap[uuid];
    if (!saveRating()) return json(res, 500, { error: "写入配置失败" });
    return json(res, 200, { ok: true, rating: ratingMap });
  });

  // 注入脚本读取（公开，仅含非敏感配置）
  server.route("GET", "/api/cpu-model/bench-config-public", function (req, res) {
    return json(res, 200, { config: bench, rating: ratingMap });
  });

  // ---------- Agent 能力心跳与电量查询 ----------
  server.route("POST", "/api/cpu-model/capabilities", handleCapabilities);
  server.route("GET", "/api/cpu-model/battery-public", function (req, res) {
    return json(res, 200, {battery: batteryResponse(req), now: Date.now(), source: "agent"});
  });
  server.route("GET", "/api/cpu-model/battery-admin", function (req, res) {
    if (!isAdmin(req)) return json(res, 403, {error: "需要管理员登录"});
    return json(res, 200, {battery: publicBatteryMap(), capabilities: publicCapabilities(), now: Date.now(), source: "agent"});
  });

  // ---------- 注入前端脚本 ----------
  server.injectHTML("", '<script>' + INJECT_JS + '</script>');

  console.log("[cpu-model] 合并版已加载：映射 " + Object.keys(cpuMap).length + " 条，跑分站点 " + bench.defaultSite + "，温度模块就绪");
  ensureTempCache(6); // 预热温度缓存
}

function unload() {
  tempCache.clear();
  lastTemp.clear();
  nodeOnlineState.clear();
  capabilityMap = {};
  console.log("[cpu-model] 合并版已卸载");
}
