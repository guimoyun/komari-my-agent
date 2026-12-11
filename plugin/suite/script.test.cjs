const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

function fixture(call, options = {}) {
  const routes = new Map((options.existingRoutes || []).map(route => [route, 'legacy']));
  const context = vm.createContext({
    require: (name) => name === 'server' ? {
      call,
      hook() {}, injectHTML() {},
      route(method, url, handler) {
        const key = `${method} ${url}`;
        if (options.rejectDuplicateRoutes && routes.has(key)) throw new Error(`already registered: ${key}`);
        routes.set(key, handler);
      },
    } : require(name),
    __storageDir__: fs.mkdtempSync(path.join('/tmp', 'komari-suite-test-')),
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

test('offline detail chart extends only that node temperature to the query end', async () => {
  const {context} = fixture(async () => ({series:[]}));
  const now = Date.now();
  const sampleTime = now - 10 * 60 * 1000;
  vm.runInContext(`
    tempCacheFetchedAt = Date.now();
    tempCache.set('node-1', [{t:${sampleTime},ts:new Date(${sampleTime}).toISOString(),v:48}]);
    lastTemp.set('node-1', {t:${sampleTime},ts:new Date(${sampleTime}).toISOString(),v:48});
    nodeOnlineState.set('node-1', false);
  `, context);
  context.response = {body:JSON.stringify({result:{
    start:new Date(now-60*60*1000).toISOString(), end:new Date(now).toISOString(),
    series:[
      {metric_key:'cpu.usage',entity_id:'node-1',points:[{time:new Date(sampleTime).toISOString(),value:2}]},
      {metric_key:'cpu.usage',entity_id:'node-2',points:[{time:new Date(sampleTime).toISOString(),value:3}]},
    ],
  }})};
  await vm.runInContext(`handleTempResponse({url:'/api/rpc2'}, response)`, context);
  const series = JSON.parse(context.response.body).result.series;
  const temp = series.filter(s=>s.metric_key==='temperature');
  assert.equal(temp.length,1);
  assert.equal(temp[0].entity_id,'node-1');
  assert.deepEqual(temp[0].points.map(p=>p.value),[48,48]);
  assert.equal(Date.parse(temp[0].points[0].time),sampleTime);
  assert.equal(Date.parse(temp[0].points[1].time),now);
});

test('empty offline detail chart uses its Referer UUID and never another node cache', async () => {
  const {context} = fixture(async () => ({series:[]}));
  const now = Date.now();
  vm.runInContext(`
    tempCacheFetchedAt = Date.now();
    lastTemp.set('node-1', {t:${now-60000},v:44});
    lastTemp.set('node-2', {t:${now-60000},v:71});
    nodeOnlineState.set('node-1', false);
  `, context);
  context.response = {body:JSON.stringify({result:{
    start:new Date(now-3600000).toISOString(), end:new Date(now).toISOString(), series:[],
  }})};
  await vm.runInContext(`handleTempResponse({url:'/api/rpc2',headers:{referer:'https://panel.test/instance/node-1'}}, response)`, context);
  const series = JSON.parse(context.response.body).result.series;
  assert.equal(series.length,1);
  assert.equal(series[0].entity_id,'node-1');
  assert.deepEqual(series[0].points.map(p=>p.value),[44,44]);
});

test('empty temperature refresh preserves the last valid per-node sample', async () => {
  const now = Date.now();
  let calls = 0;
  const {context} = fixture(async () => {
    calls++;
    return calls === 1 ? {series:[{
      metric_key:'gpu.temperature',entity_id:'node-1',tags:{device_name:'CPU_Temp'},
      points:[{time:new Date(now).toISOString(),value:53}],
    }]} : {series:[]};
  });
  await vm.runInContext('refreshTempSeries(6)',context);
  await vm.runInContext('refreshTempSeries(6)',context);
  assert.equal(vm.runInContext("latestTempFor('node-1').v",context),53);
  assert.equal(vm.runInContext("tempCache.get('node-1').length",context),1);
});

test('capability heartbeat authenticates UUID, stores battery and temperature independently', async () => {
  const {context, routes} = fixture(async () => ({}));
  vm.runInContext('load()', context);
  const handler = routes.get('POST /api/cpu-model/capabilities');
  const invoke = (principal, body) => new Promise(async (resolve) => {
    const res = {setHeader() {}, end(bodyText) {resolve({code: res.statusCode, body: JSON.parse(bodyText)});}};
    await handler({context:{principal}, body: JSON.stringify(body)}, res);
  });
  let result = await invoke({type:'agent', client_uuid:'node-1'}, {
    battery:{available:true,level:0,charging:true,status:'charging'}, temperature:{available:true}, agent_version:'1.1.0'
  });
  assert.equal(result.code, 200);
  assert.equal(vm.runInContext("capabilityMap['node-1'].battery.level", context), 0);
  assert.equal(vm.runInContext("capabilityMap['node-1'].temperature.available", context), true);
  const publicHandler = routes.get('GET /api/cpu-model/battery-public');
  result = await new Promise(async resolve => {
    const res = {setHeader() {}, end(bodyText) {resolve(JSON.parse(bodyText));}};
    await publicHandler({url:'/api/cpu-model/battery-public?uuid=node-1'}, res);
  });
  assert.equal(result.battery['node-1'].level, 0);
  assert.equal(result.battery['node-1'].charging, true);
});

test('capability heartbeat clears removed hardware and rejects UUID spoofing', async () => {
  const {context, routes} = fixture(async () => ({}));
  vm.runInContext('load()', context);
  const handler = routes.get('POST /api/cpu-model/capabilities');
  const invoke = (principal, body) => new Promise(async resolve => {
    const res = {setHeader() {}, end(bodyText) {resolve({code:res.statusCode, body:JSON.parse(bodyText)});}};
    await handler({context:{principal}, body:JSON.stringify(body)}, res);
  });
  await invoke({type:'agent',client_uuid:'node-1'}, {battery:{available:true,level:55},temperature:{available:true}});
  vm.runInContext("lastTemp.set('node-1', {t:Date.now(), v:61})", context);
  const removed = await invoke({type:'agent',client_uuid:'node-1'}, {
    uuid:'node-1', battery:{available:false,reason:'not_present'}, temperature:{available:false,reason:'not_detected'}
  });
  assert.equal(removed.code, 200);
  assert.equal(Object.keys(vm.runInContext('publicBatteryMap()', context)).length, 0);
  assert.equal(vm.runInContext("latestTempFor('node-1')", context), null);
  const spoof = await invoke({type:'agent',client_uuid:'node-1'}, {uuid:'node-2',battery:{available:true,level:99},temperature:{available:false}});
  assert.equal(spoof.code, 403);
});

test('offline latest-status response restores stale CPU temperature', () => {
  const {context} = fixture(async () => ({series:[]}));
  vm.runInContext(`
    lastTemp.set('node-1', {t:Date.now()-600000,v:46});
    node = {client:'node-1',online:false,temp:0};
    fillLatestMapTemp({node});
  `,context);
  assert.equal(context.node.temp,46);
  assert.equal(vm.runInContext("nodeOnlineState.get('node-1')",context),false);
});

test('combined plugin does not register the legacy temperature debug route', async () => {
  const {context,routes} = fixture(async () => ({series:[]}), {
    existingRoutes:['GET /cpu-temp-status'], rejectDuplicateRoutes:true,
  });
  assert.doesNotThrow(()=>vm.runInContext('load()',context));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(routes.get('GET /cpu-temp-status'),'legacy');
});
