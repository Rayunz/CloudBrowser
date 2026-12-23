// Windows end-to-end test. Only the disposable browser instance is measured.
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {windowsTestEnv} from './windows-env.mjs';

const baseline = process.argv.includes('--baseline');
const automatic = process.argv.includes('--auto');
const startup = process.argv.includes('--restore');
const exe = process.argv.slice(2).find(arg => !arg.startsWith('--')) ||
    fileURLToPath(new URL('../../src/out/Release/chrome.exe', import.meta.url));
const tmp = path.join(os.tmpdir(), 'opencode');
fs.mkdirSync(tmp, {recursive:true});
const dir = fs.mkdtempSync(path.join(tmp, 'cloud-memory-'));
const loads = new Map();
// Send enough bytes for MIME detection and a real in-progress browser item.
const chunk = 'start\n'.repeat(16384);
let download, progress;
const server = http.createServer((req, res) => {
  const name = new URL(req.url, 'http://localhost').pathname.slice(1);
  if (name === 'favicon.ico') return res.writeHead(204).end();
  if (name === 'file.txt') {
    download = res;
    res.writeHead(200, {'Content-Type':'text/plain', 'Content-Disposition':'attachment; filename="file.txt"',
      'Content-Length':chunk.length+4, 'X-Content-Type-Options':'nosniff'});
    res.write(chunk);
    return;
  }
  loads.set(name, (loads.get(name) || 0) + 1);
  res.writeHead(200, {'Content-Type':'text/html; charset=utf-8', 'Cache-Control':'no-store'});
  // Touch every page of the buffer. Reserving virtual address space would not
  // be a useful test of resident RAM. All sites are local, with separate hosts.
  res.end(`<!doctype html><title>${name}</title><input id="draft"><a href="/file.txt" download>File</a>
    <script>
      ${name.startsWith('Idle') ? `
        window.buffer = new Uint8Array(48 * 1048576).fill(47);
        if (!document.wasDiscarded) {
          document.cookie = 'test=present; path=/';
          sessionStorage.setItem('test', 'page');
          localStorage.setItem('test', 'site');
        }` : ''}
      ${name === 'Locked' ? `navigator.locks.request('hold', () => {
        window.ready = true; return new Promise(() => {});
      });` : ''}
      ${name === 'Call' ? `navigator.mediaDevices.getUserMedia({audio:true, video:true})
        .then(stream => window.stream = stream);` : ''}
    </script>`);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const port = server.address().port;
const url = name => `http://${name.startsWith('Idle') || name==='Important' ? name.toLowerCase()+'.test' : '127.0.0.1'}:${port}/${name}?path=one#two`;
const env = windowsTestEnv(dir, tmp);
const switches = [`--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check',
  '--headless', '--disable-sync', '--disable-component-update', '--disable-background-networking',
  '--no-proxy-server', '--host-resolver-rules=EXCLUDE 127.0.0.1, MAP *.test 127.0.0.1, MAP * ~NOTFOUND',
  '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--lang=ru',
  '--remote-debugging-port=0', '--window-size=1360,960'];
let browser, exit, ws, serial = 0, stderr = '';
const requests = new Map();
function send(method, params = {}, sessionId) {
  return new Promise((resolve,reject) => {
    const id = ++serial;
    const timer = setTimeout(() => {requests.delete(id); reject(Error(method+' timeout'));}, 15000);
    requests.set(id, message => {
      clearTimeout(timer);
      requests.delete(id);
      if (message.error) reject(Error(method+' '+message.error.message));
      else resolve(message.result);
    });
    ws.send(JSON.stringify({id, method, params, sessionId}));
  });
}
async function until(read, ready, label, timeout = 15000, interval = 180) {
  const end = Date.now() + timeout;
  let last;
  do {
    assert.equal(browser.exitCode, null, 'Browser quit: '+stderr);
    last = await read();
    if (ready(last)) return last;
    await delay(interval);
  } while (Date.now() < end);
  throw Error(label+' timeout: '+JSON.stringify(last));
}
const create = async (url, newWindow = false) => (await send('Target.createTarget',{url, newWindow})).targetId;
const focus = targetId => send('Target.activateTarget', {targetId});
async function attach(targetId) {
  const {sessionId} = await send('Target.attachToTarget',{targetId, flatten:true});
  const call = (method, params) => send(method, params, sessionId);
  async function js(expression) {
    const result = await call('Runtime.evaluate',{expression, awaitPromise:true, returnByValue:true});
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  }
  async function click(selector) {
    const [x,y] = await js(`(async () => {
      const e = document.querySelector(${JSON.stringify(selector)});
      e.scrollIntoView({block:'center',behavior:'instant'});
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const box = e.getBoundingClientRect();
      const x=box.x+box.width/2,y=box.y+box.height/2;
      if (!e.contains(document.elementFromPoint(x,y))) throw Error('Obscured '+e.id);
      return [x,y];
    })()`);
    for (const type of ['mousePressed','mouseReleased']) {
      await call('Input.dispatchMouseEvent',{type,x,y,button:'left',clickCount:1});
    }
  }
  const wait = expr => until(() => js(expr), Boolean, expr);
  return {js, call, click, wait, detach:() => send('Target.detachFromTarget',{sessionId})};
}

async function windowsSample(label) {
  const {processInfo} = await send('SystemInfo.getProcessInfo');
  const ids = [...new Set(processInfo.map(p => p.id).filter(id => Number.isInteger(id) && id>0))];
  assert.ok(ids.includes(browser.pid));
  const result = JSON.parse(execFileSync('powershell.exe', ['-NoProfile','-Command',`
    $ids = @(${ids.join(',')})
    $p = @(Get-CimInstance Win32_PerfRawData_PerfProc_Process -Filter "Name LIKE 'chrome%'" | Where-Object { $ids -contains $_.IDProcess })
    [PSCustomObject]@{processes=$p.Count; privateMiB=[math]::Round(($p | Measure-Object PrivateBytes -Sum).Sum/1MB,1); residentPrivateMiB=[math]::Round(($p | Measure-Object WorkingSetPrivate -Sum).Sum/1MB,1)} | ConvertTo-Json -Compress
  `], {encoding:'utf8'}));
  assert.ok(result.processes>1 && result.residentPrivateMiB>0);
  result.liveProcessCpuSeconds = +processInfo.reduce((total,p)=>total+p.cpuTime,0).toFixed(2);
  console.log(label, result);
  return result;
}

async function launch(arg) {
  fs.rmSync(path.join(dir,'DevToolsActivePort'),{force:true});
  browser = spawn(exe, [...switches,arg], {env, stdio:['ignore','ignore','pipe']});
  exit = once(browser, 'exit');
  browser.stderr.on('data', data => stderr = (stderr + data).slice(-1000));
  const address = await until(() => {
    try { return fs.readFileSync(path.join(dir,'DevToolsActivePort'),'utf8').trim().split(/\r?\n/); } catch { return []; }
  }, lines => lines.length===2, 'debug port', 45000);
  ws = new WebSocket(`ws://127.0.0.1:${address[0]}${address[1]}`);
  ws.onmessage = ({data}) => {
    const m=JSON.parse(data);
    if (m.method==='Browser.downloadProgress') progress = m.params;
    requests.get(m.id)?.(m);
  };
  await once(ws, 'open');
}

async function close() {
  if (ws?.readyState === WebSocket.OPEN) await send('Browser.close').catch(()=>{});
  ws?.close();
  const guard = setTimeout(()=>browser.kill(),8000);
  await exit;
  clearTimeout(guard);
}

async function restoreTest() {
  const sites = Array.from({length:18}, (_,i) => 'Idle'+i);
  for (const name of sites) await create(url(name));
  await until(()=>loads.has('Important') && sites.every(name=>loads.has(name)),Boolean,'load initial session',45000);
  // Two distinct selected tabs must be restored even with a limited budget.
  await create(url('SelectedA'));
  await create(url('SelectedB'), true);
  await until(()=>loads.has('SelectedA') && loads.has('SelectedB'),Boolean,'both windows');
  await delay(1800);
  await close();
  assert.equal(browser.exitCode,0);
  // The oldest tab is explicitly excluded from Memory Saver. It must survive
  // the preload budget even when all the other background tabs are newer.
  const prefsFile = path.join(dir,'Default','Preferences');
  const prefs = JSON.parse(fs.readFileSync(prefsFile,'utf8'));
  const performanceTuning = prefs.performance_tuning ||= {};
  const discard = performanceTuning.tab_discarding ||= {};
  discard.exceptions_with_time = {'important.test':String((Date.now()+11644473600000)*1000)};
  fs.writeFileSync(prefsFile, JSON.stringify(prefs));
  loads.clear();
  const start = performance.now();
  await launch('--restore-last-session');
  await until(()=>[...loads.keys()],names=>names.includes('SelectedA') && names.includes('SelectedB'),'active tabs after restart',30000);
  console.log('Both active pages requested within', Math.round(performance.now()-start), 'ms');
  await delay(12000);
  console.log('Background pages requested at 12s:',sites.filter(name=>loads.has(name)).length);
  await windowsSample('Startup after 12s');
  // Allow the stock loaded-idle tracker and background load queue to settle.
  await delay(33000);
  const remaining = sites.filter(name=>!loads.has(name));
  console.log('Restored background pages loaded:',sites.length-remaining.length,'deferred:',remaining.length);
  await windowsSample('Startup after 45s');
  const targets = (await send('Target.getTargets')).targetInfos.filter(t=>t.type==='page');
  assert.ok(targets.length>=21,'Missing restored tabs: '+targets.length);
  if (baseline) return;
  assert.ok(loads.has('Important'),'Background Memory Saver exception was deferred');
  assert.ok(remaining.length>=sites.length-6,'Preload budget exceeded');
  const name = remaining[0];
  const id = targets.find(t=>t.url===url(name) || t.title===name)?.targetId;
  assert.ok(id, 'Missing deferred page: '+JSON.stringify(targets.map(t=>[t.title,t.url])));
  await focus(id);
  await until(()=>loads.get(name),n=>n===1,'load on activation');
  const tab = await attach(id);
  await tab.wait(`document.readyState==='complete' && window.buffer?.length===48*1048576`);
  assert.equal(await tab.js('location.href'),url(name));
  console.log('Deferred page restored on activation.');
}

async function run() {
  await launch(startup ? url('Important') : 'about:blank');
  if (startup) return restoreTest();
  const open = async name => {
    const id = await create('about:blank');
    const p = await attach(id);
    const nav = await p.call('Page.navigate',{url:url(name)});
    assert.ok(!nav.errorText,`${name}: ${nav.errorText}`);
    await p.wait(`document.title === '${name}' && document.readyState === 'complete'`);
    if (name === 'Form') {
      await p.click('#draft');
      await p.call('Input.insertText',{text:'draft to keep'});
    }
    if (name === 'Locked') await p.wait('window.ready');
    if (name === 'Call') await p.wait('!!window.stream?.active');
    // Do not leave DevTools attached: that itself can prevent a discard.
    await p.detach();
    return id;
  };
  const idle = [];
  for (let i = 0; i < 6; i++) idle.push(await open('Idle'+i));
  const form = await open('Form');
  await open('Locked');
  const call = await open('Call');
  const first = await create('about:blank');
  const home = await attach(first);
  await home.call('Page.navigate',{url:'chrome://newtab/'});
  await home.wait(`document.documentElement?.hasAttribute('data-ready')`);
  const second = await create(url('OtherWindow'), true);
  const win1 = await send('Browser.getWindowForTarget',{targetId:first});
  const win2 = await send('Browser.getWindowForTarget',{targetId:second});
  assert.notEqual(win1.windowId,win2.windowId,'Two separate windows');
  await focus(first);
  await home.call('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
  if (baseline) {
    await delay(6500);
    await windowsSample('Baseline, six 48 MiB web pages and protected tabs');
    return;
  }
  const snapshot = () => home.js(`import('chrome://resources/js/cr.js').then(m=>m.sendWithPromise('cloudMemory','snapshot',0))`);
  const byName = (sample, title) => sample.tabs.find(t=>t.title===title);
  const before = await until(snapshot, s => s?.browserMiB>0 && s.tabs.filter(t=>t.title.startsWith('Idle') && t.mib>0 && !t.protected).length===6,
      'idle tabs available', 75000, 1200);
  assert.ok(before.auto && !before.managed && before.threshold===80);
  assert.ok(before.availableMiB>0 && before.totalMiB>before.availableMiB);
  assert.ok(byName(before,'OtherWindow')?.active);
  for (const title of ['Form','Locked','Call']) assert.ok(byName(before,title)?.protected, title);
  await home.click('#memory-tool');
  await home.wait(`document.querySelector('#memory-tabs')?.childElementCount===${before.tabs.length} && document.querySelector('#memory-cpu').textContent.includes('%')`);
  await home.click('#memory-auto');
  await until(snapshot,s=>s?.auto===false,'disable automatic');
  await home.click('#memory-threshold');
  await until(snapshot,s=>s && s.threshold!==80,'save threshold');
  for (const type of ['keyDown','keyUp']) await home.call('Input.dispatchKeyEvent',{type,key:'Home',code:'Home',windowsVirtualKeyCode:36});
  await until(snapshot,s=>s?.threshold===20,'slider minimum');
  const pre = await windowsSample('Before');
  console.log('Chromium private footprint before:', before.browserMiB, 'Idle tabs:',before.tabs.filter(t=>t.title.startsWith('Idle')).map(t=>t.mib));
  if (automatic) {
    assert.ok(1-before.availableMiB/before.totalMiB>=.2, 'System needs at least 20% physical RAM in use');
    await home.click('#memory-auto');
    await until(snapshot,s=>s?.auto===true,'enable automatic');
    await home.click('#memory .close');
    await home.wait(`!document.querySelector('#memory').open && !document.querySelector('#memory-tabs').childElementCount`);
    // Close the dashboard for the entire two-minute age window. The native
    // controller must keep working without even a single new-tab WebUI open.
    const observer = await create(url('Observer'));
    await send('Target.closeTarget',{targetId:first});
    await delay(128000);
    const again = await create('about:blank');
    const p = await attach(again);
    await p.call('Page.navigate',{url:'chrome://newtab/'});
    await p.wait(`document.documentElement?.hasAttribute('data-ready')`);
    const sample = await p.js(`import('chrome://resources/js/cr.js').then(m=>m.sendWithPromise('cloudMemory','snapshot',0))`);
    assert.ok(sample.tabs.some(t=>t.title.startsWith('Idle') && t.discarded), JSON.stringify(sample));
    assert.ok(sample.tabs.every(t=>!t.discarded || t.title.startsWith('Idle')));
    assert.ok(!byName(sample,'Observer').discarded && observer);
    console.log('Automatic reclaim without dashboard:',sample.tabs.filter(t=>t.discarded).length,'tabs');
    return;
  }
  const {data} = await home.call('Page.captureScreenshot',{format:'png'});
  fs.writeFileSync(path.join(tmp,'cloudbrowser-memory.png'),Buffer.from(data,'base64'));
  await home.click('#memory-optimize');
  await home.wait(`document.querySelector('#toast').textContent==='Выгружено вкладок: 6'`);
  const after = await until(snapshot,s=>s && s.tabs.filter(t=>t.discarded).length===6 && s.browserMiB && s.browserMiB<before.browserMiB-200,'RAM reclaimed',18000,1000).catch(async error => {
    await windowsSample('Discard diagnostics');
    for (const query of ['FastShutdownIfPossible','AttemptFastKillForDiscardResult']) {
      console.log(JSON.stringify(await send('Browser.getHistograms',{query})));
    }
    throw error;
  });
  assert.equal(after.tabs.length, before.tabs.length);
  assert.ok(after.tabs.every(t => t.discarded === t.title.startsWith('Idle')));
  const post = await windowsSample('After');
  assert.ok(pre.residentPrivateMiB-post.residentPrivateMiB>160,'Resident memory did not fall');
  console.log('Native footprint MiB',before.browserMiB.toFixed(1),'->',after.browserMiB.toFixed(1));
  await home.call('Emulation.setDeviceMetricsOverride',{width:320,height:560,deviceScaleFactor:1,mobile:false});
  assert.ok(await home.js(`[...document.querySelectorAll('#memory, #memory-panel, #memory-list')].every(e=>e.scrollWidth<=e.clientWidth+1)`));
  await home.call('Emulation.clearDeviceMetricsOverride');
  await home.click('#memory .close');
  await home.wait(`!document.querySelector('#memory-tabs').childElementCount`);
  await focus(form);
  const edited = await attach(form);
  assert.equal(await edited.js('document.querySelector("#draft").value'),'draft to keep');
  const media = await attach(call);
  assert.ok(await media.js('stream.active && stream.getTracks().every(t=>t.readyState==="live")'));
  // Discard can replace the underlying DevTools target. Find the current tab
  // by its full URL, then activate it just as the user would.
  const targets = (await send('Target.getTargets')).targetInfos;
  const restoredId = targets.find(t => t.url === url('Idle0'))?.targetId || idle[0];
  await focus(restoredId);
  const restored = await attach(restoredId);
  await restored.wait(`document.readyState==='complete' && !!window.buffer`);
  assert.deepEqual(await restored.js(`[location.href,document.wasDiscarded,document.cookie,sessionStorage.test,localStorage.test]`),
      [url('Idle0'),true,'test=present','page','site']);
  assert.equal(loads.get('Idle0'),2);
  await restored.detach();
  await send('Browser.setDownloadBehavior',{behavior:'allow', downloadPath:dir, eventsEnabled:true});
  const downloading = await open('Downloading');
  const file = await attach(downloading);
  await file.click('a');
  await until(()=>progress,p=>download && p?.state==='inProgress' && p.receivedBytes>0,'active download');
  await file.detach();
  // CDP creates new tabs in the most recent window, which can be either one.
  // Select the original documents in BOTH windows to put the download in back.
  await focus(second);
  await focus(first);
  await until(snapshot,s=>s && byName(s,'Idle0')?.protected===false && !byName(s,'Idle0').discarded &&
      byName(s,'OtherWindow')?.active && byName(s,'Downloading')?.protected && !byName(s,'Downloading').active,
      'restored tab ready, background download protected',75000,1000);
  await home.click('#memory-tool');
  await home.wait(`!document.querySelector('#memory-optimize').disabled`);
  // Wait until the page is fully idle so loading alone cannot explain protection.
  await delay(6500);
  const eligible = await until(snapshot, s=>!!s,'before second discard');
  assert.deepEqual(eligible.tabs.filter(t=>!t.discarded && !t.protected).map(t=>t.title),['Idle0']);
  await home.click('#memory-optimize');
  const result = await until(()=>home.js(`document.querySelector('#toast').textContent`),
      text=>text && text!=='Выгружено вкладок: 6', 'second discard result');
  console.log('During download:', result);
  const during = await until(snapshot,s=>s && byName(s,'Idle0')?.discarded,'second discard');
  assert.equal(result,'Выгружено вкладок: 1');
  assert.ok(!byName(during,'Downloading').discarded);
  assert.ok(byName(during,'OtherWindow').active);
  download.end('end\n');
  await until(()=>fs.existsSync(path.join(dir,'file.txt')), Boolean, 'download finished');
  assert.ok(fs.readFileSync(path.join(dir,'file.txt'),'utf8')===chunk+'end\n');
  await until(snapshot,s=>s && byName(s,'Downloading')?.protected===false,'download protection released',45000,1000);
  console.log('Restored URL, cookie and site storage; preserved form, live media, lock, download and second window.');
}

let passed = false;
try {
  await run();
  passed = true;
} finally {
  await close();
  server.close();
  server.closeAllConnections();
  if (passed) assert.equal(browser.exitCode,0);
  else console.error('Browser diagnostics:',stderr);
  fs.rmSync(dir,{recursive:true,force:true,maxRetries:5});
}
