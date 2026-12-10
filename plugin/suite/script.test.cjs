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
