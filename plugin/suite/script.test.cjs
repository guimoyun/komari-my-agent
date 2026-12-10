const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

function fixture(call) {
  const routes = new Map();
  const context = vm.createContext({
    require: (name) => name === 'server' ? {
      call,
      hook() {}, injectHTML() {},
      route(method, url, handler) { routes.set(`${method} ${url}`, handler); },
    } : require(name),
    __storageDir__: '/unused',
    console: { log() {} },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'script.js'), 'utf8'), context);
  return { context, routes };
}

test('concurrent and empty temperature responses share a cached query', async () => {
  let calls = 0;
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const {context} = fixture(async () => { calls++; await pending; return {series: []}; });
  const first = vm.runInContext('ensureTempCache(6)', context);
  const second = vm.runInContext('ensureTempCache(6)', context);
  // Both callers must wait for the same data rather than return early.
  let settled = false;
  second.then(() => {settled = true;});
  await Promise.resolve();
  assert.equal(settled, false);
  finish();
  await Promise.all([first, second]);
  await vm.runInContext('ensureTempCache(6)', context);
  assert.equal(calls, 1);
});

test('rewriting preserves physical GPU and injects independent CPU temperature', async () => {
  const {context} = fixture(async () => ({series: []}));
  vm.runInContext(`tempCacheFetchedAt = Date.now(); tempCache.set('node-1', [{t: Date.now(), ts: '2026-12-09T00:00:00Z', v: 47}]);`, context);
  context.response = {body: JSON.stringify({result:{series:[
    {metric_key:'gpu.temperature',entity_id:'node-1',tags:{device_name:'CPU_Temp'},points:[{value:47}]},
    {metric_key:'gpu.temperature',entity_id:'node-1',tags:{device_name:'Battery'},points:[{value:68}]},
    {metric_key:'gpu.temperature',entity_id:'node-1',tags:{device_name:'RTX4090'},points:[{value:55}]},
  ]}})};
  await vm.runInContext('rewriteMetricsResponse(response)', context);
  const series = JSON.parse(context.response.body).result.series;
  assert.equal(series.length, 2);
  assert.equal(series[0].tags.device_name, 'RTX4090');
  assert.equal(series[1].metric_key, 'temperature');
  assert.equal(series[1].points[0].value, 47);
});

test('admin routes reject API keys even when the panel exposes an admin role', () => {
  const {context} = fixture(async () => ({}));
  const isAdmin = principal => vm.runInContext(`isAdmin({context:{principal:${JSON.stringify(principal)},role:'admin'}})`, context);
  assert.equal(isAdmin({type:'user', roles:['admin'], is_api_key:false}), true);
  assert.equal(isAdmin({type:'api_key', roles:['admin'], is_api_key:true}), false);
  assert.equal(isAdmin({type:'agent', roles:['client'], is_api_key:false}), false);
});

test('temperature cards do not borrow unknown nodes or stale historical samples', () => {
  const {context} = fixture(async () => ({series: []}));
  vm.runInContext(`
    tempCache.set('node-1', [{t: Date.now()-600000, v: 88}]);
    tempCache.set('', [{t: Date.now(), v: 99}]);
    var stale = {uuid:'node-1', temp:0};
    var unknown = {uuid:'node-2', temp:0};
    fillTempRecord(stale); fillTempRecord(unknown);
  `, context);
  assert.equal(context.stale.temp, 0);
  assert.equal(context.unknown.temp, 0);
  assert.equal(vm.runInContext("fillLatestMapTemp({'node-1':{temp:0}})", context), false);
  vm.runInContext(`tempCache.set('node-1', [{t:Date.now(),v:51}]); fillTempRecord(stale);`, context);
  assert.equal(context.stale.temp, 51);
});

function browserFixture() {
  const {context} = fixture(async () => ({}));
  const source = vm.runInContext('INJECT_JS', context);
  const uuid1 = '11111111-1111-1111-1111-111111111111';
  const uuid2 = '22222222-2222-2222-2222-222222222222';
  let badge = null;
  const parent = {
    querySelector() { return badge; },
    appendChild(node) { badge = node; },
  };
  const card = {parentElement: parent, querySelector() { return {}; }};
  const span = {textContent:'GPU', parentElement:{parentElement:card}};
  const pending = [];
  const intervals = [];
  const browser = vm.createContext({
    window: {addEventListener() {}},
    location: {href:'/instance/'+uuid1},
    document: {
      querySelectorAll(selector) {
        if (selector === 'span') return [span];
        if (selector === '[data-cpu-battery]') return badge ? [badge] : [];
        return [];
      },
      createElement() {
        const attrs = {};
        return {innerHTML:'', setAttribute(k,v) {attrs[k]=v;}, getAttribute(k) {return attrs[k];}, remove() {badge=null;}};
      },
    },
    fetch(url) {
      if (!url.includes('battery-public')) return Promise.resolve({json:()=>({})});
      return new Promise(resolve => pending.push(data => resolve({json:()=>data})));
    },
    setInterval(fn, ms) { intervals.push({fn,ms}); },
  });
  vm.runInContext(source, browser);
  return {browser, uuid1, uuid2, pending, intervals, getBadge:()=>badge};
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test('detail battery handles zero, timestamps, stale data and replaced DOM', async () => {
  const f = browserFixture();
  const b = {level:0,charging:true,ts:Date.now()};
  f.pending.shift()({battery:{[f.uuid1]:b}});
  await flush();
  assert.match(f.getBadge().innerHTML, /0%/);
  assert.match(f.getBadge().innerHTML, /充电中/);
  const tick = f.intervals.find(x=>x.ms===1500).fn;
  f.getBadge().remove();
  tick();
  assert.ok(f.getBadge());
  const old = f.getBadge().getAttribute('data-battery-signature');
  f.intervals.find(x=>x.ms===10000).fn();
  f.pending.shift()({battery:{[f.uuid1]:{...b,ts:b.ts+1000}}});
  await flush();
  assert.notEqual(f.getBadge().getAttribute('data-battery-signature'),old);
  f.intervals.find(x=>x.ms===10000).fn();
  f.pending.shift()({battery:{[f.uuid1]:{...b,ts:Date.now()-181000}}});
  await flush();
  assert.match(f.getBadge().innerHTML,/离线/);
  assert.doesNotMatch(f.getBadge().innerHTML,/充电中/);
});

test('detail navigation clears old battery and ignores a late previous-node request', async () => {
  const f = browserFixture();
  f.pending.shift()({battery:{[f.uuid1]:{level:80,ts:Date.now()}}});
  await flush();
  const poll = f.intervals.find(x=>x.ms===10000).fn;
  poll();
  f.browser.location.href = '/instance/'+f.uuid2;
  f.intervals.find(x=>x.ms===1500).fn();
  assert.equal(f.getBadge(),null);
  poll();
  f.pending.shift()({battery:{[f.uuid1]:{level:99,ts:Date.now()}}});
  await flush();
  assert.equal(f.getBadge(),null);
  f.pending.shift()({battery:{[f.uuid2]:{level:35,ts:Date.now()}}});
  await flush();
  assert.match(f.getBadge().innerHTML,/35%/);
  poll();
  f.pending.shift()({battery:{}});
  await flush();
  assert.equal(f.getBadge(),null);
});

test('chart uses each node actual CPU samples and replaces zero placeholders', async () => {
  const {context} = fixture(async () => ({series:[]}));
  context.response = {body:JSON.stringify({series:[
    {metric_key:'gpu.temperature',entity_id:'a',tags:{device_name:'CPU_Temp'},points:[{time:'2026-12-01T00:00:00Z',value:42}]},
    {metric_key:'gpu.temperature',entity_id:'b',tags:{device_name:'CPU_Temp'},points:[{time:'2026-12-01T00:00:00Z',value:64}]},
    {metric_key:'temperature',entity_id:'a',points:[{value:0}]},
  ]})};
  await vm.runInContext('rewriteMetricsResponse(response)',context);
  const series = JSON.parse(context.response.body).series;
  assert.equal(series.length,2);
  assert.equal(series.find(s=>s.entity_id==='a').points[0].value,42);
  assert.equal(series.find(s=>s.entity_id==='b').points[0].value,64);
});
