// Run with src/third_party/node/win/node.exe. Only --native-translation needs
// external downloads; the other scenarios use HTTP(S) fixtures on loopback.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import {X509Certificate, createHash} from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';

import {windowsTestEnv} from './windows-env.mjs';

const writerTest = process.argv.includes('--gemini-fixture');
const nativeTest = process.argv.includes('--native-translation');
const restartTest = process.argv.includes('--restart');
assert.ok([writerTest,nativeTest,restartTest].filter(Boolean).length<=1, 'Run each scenario separately');
const exe = process.argv.slice(2).find(arg=>!arg.startsWith('--')) || fileURLToPath(new URL('../../src/out/Release/chrome.exe', import.meta.url));
const tmp = path.join(os.tmpdir(), 'opencode');
fs.mkdirSync(tmp, {recursive:true});
const dir = fs.mkdtempSync(path.join(tmp, 'cloud-check-'));
const env = windowsTestEnv(dir, tmp);
const fixtureKey = 'AQ.cloudbrowser_local-test';
if (writerTest) env.GEMINI_API_KEY = fixtureKey;

function fixture(req,res) {
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Access-Control-Allow-Origin','*');
  if (req.url.startsWith('/ping')) return res.end('allowed');
  res.setHeader('Content-Type','text/html; charset=utf-8');
  const title = req.url==='/docs/first' ? 'Первая страница' : req.url.startsWith('/docs/part') ? 'Вторая страница' : 'Selection test';
  res.end(`<!doctype html><title>${title}</title><body style="padding:120px;font:24px/2 Arial;background:#eee">
    <div id="text">This is a paragraph in English for translation.</div>
    <textarea id="field">A short test</textarea><input id="private" type="password" value="sample">
    <iframe srcdoc="<p>Inside a frame</p>"></iframe></body>`);
}
const server = http.createServer(fixture);
server.listen(0,'127.0.0.1');
await once(server,'listening');
const port = server.address().port;
const pinnedUrl = `http://pinned.test:${port}/start?mode=manual#saved`;
const otherUrl = `http://other.test:${port}/article/42`;
const latestUrl = `http://page.test:${port}/docs/part%202?topic=a%26b&view=full#section-3`;
const options = [];
const hosts = ['MAP *.test 127.0.0.1', 'MAP counter.yadro.ru 127.0.0.1', 'MAP * ~NOTFOUND'];
if (nativeTest) {
  // The optional live test allows Chromium's component updater to fetch the
  // native TranslateKit engine and EN-RU pack into a temporary profile.
  hosts.unshift('EXCLUDE 127.0.0.1','EXCLUDE update.googleapis.com','EXCLUDE *.gvt1.com',
                'EXCLUDE *.googleusercontent.com','EXCLUDE dl.google.com','EXCLUDE *.gstatic.com');
} else {
  options.push('--disable-component-update','--disable-background-networking');
}
let tls, tlsPort, reply = 'ok';
const calls = [], translations = [], forecasts = [], searches = [];
const forecastDates = Array.from({length:4},(_,i)=>new Date(Date.now()+(24*i+3)*3600000).toISOString().slice(0,10));
const forecastHost = 'api.open-meteo.com', searchHost = 'geocoding-api.open-meteo.com';
const translateHost = 'translate.googleapis.com', geminiHost = 'generativelanguage.googleapis.com';
const shieldOrigin = 'chrome-extension://pabgfleclpeghikeecahmkkidcplcbph';

async function secureFixture(req,res) {
  const {hostname,pathname,searchParams} = new URL(req.url,'https://'+req.headers.host);
  if (hostname==='page.test') return fixture(req,res);
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Content-Type','application/json; charset=utf-8');
  const json = data=>res.end(JSON.stringify(data));
  const cookie = !!req.headers.cookie;
  const query = Object.fromEntries(searchParams);
  if (hostname===forecastHost && pathname==='/v1/forecast' && req.method==='GET') {
    forecasts.push({query,cookie});
    const kazan = query.latitude==='55.8' && query.longitude==='49.11';
    return json({utc_offset_seconds:10800,
      current:{temperature_2m:kazan?-3.2:14.8, apparent_temperature:kazan?-6:13, is_day:1,
        relative_humidity_2m:64, weather_code:kazan?71:0, wind_speed_10m:4.5},
      daily:{time:forecastDates, weather_code:[0,61,71,95],
        temperature_2m_max:kazan?[-1,2,0,4]:[17,11,2,9],
        temperature_2m_min:kazan?[-7,-1,-5,-2]:[8,5,-3,0]}});
  }
  if (hostname===searchHost && pathname==='/v1/search' && req.method==='GET') {
    searches.push({query,cookie});
    return json({results:[{name:'Казань',admin1:'Татарстан',country:'Россия',latitude:55.7961,longitude:49.1064}]});
  }
  let body='';
  req.setEncoding('utf8');
  for await (const chunk of req) body+=chunk;
  if (hostname===translateHost && pathname==='/translate_a/single') {
    translations.push({method:req.method,pathname,query,cookie,referrer:!!req.headers.referer,
      form:Object.fromEntries(new URLSearchParams(body))});
    return json([[['你好，'],['世界！']],null,'en']);
  }
  if (writerTest && hostname===geminiHost && req.method==='POST') {
    calls.push({url:req.url, authenticated:req.headers['x-goog-api-key']===fixtureKey,cookie,body:JSON.parse(body)});
    if (reply === 'pending') return;
    if (typeof reply === 'number') {
      res.statusCode = reply;
      return json({});
    }
    return json({candidates:[{finishReason:reply === 'ok' ? 'STOP':'MAX_TOKENS',content:{parts:[
      {thought:true,text:'skipped'}, {text:'При'}, {text:'вет'}]}}]});
  }
  res.statusCode=404;
  json({});
}

if (!nativeTest) {
  // Trust only Chromium's bundled localhost certificate for the mapped origins.
  const cert = fs.readFileSync(new URL('../../src/net/data/ssl/certificates/localhost_cert.pem', import.meta.url));
  const spki = new X509Certificate(cert).publicKey.export({type:'spki',format:'der'});
  options.push(`--ignore-certificate-errors-spki-list=${createHash('sha256').update(spki).digest('base64')}`);
  tls = https.createServer({cert, key:cert}, secureFixture);
  tls.listen(0,'127.0.0.1');
  await once(tls,'listening');
  tlsPort = tls.address().port;
  const services = [forecastHost,searchHost,translateHost];
  if (writerTest) services.push(geminiHost);
  for (const host of services) hosts.unshift(`MAP ${host}:443 127.0.0.1:${tlsPort}`);
}
let ws, id=0, pagesCreated=0;
const pending = new Map();
const selectionWorlds = new Map();
const exceptions = [];
function event(page, method) {
  return new Promise((resolve,reject)=>{
    const onMessage=({data})=>{
      const m=JSON.parse(data);
      if (m.method !== method || m.sessionId !== page.sessionId) return;
      ws.removeEventListener('message',onMessage);
      clearTimeout(timer);
      resolve(m.params);
    };
    const timer=setTimeout(()=>{
      ws.removeEventListener('message',onMessage);
      reject(Error(method+' timeout'));
    },12000);
    ws.addEventListener('message',onMessage);
  });
}
function send(method, params={}, sessionId) {
  return new Promise((resolve,reject) => {
    const key = ++id;
    const timer = setTimeout(() => reject(Error(method + ' timeout')),
      nativeTest && method==='Runtime.callFunctionOn' ? 130000 : 14000);
    pending.set(key, m => {
      clearTimeout(timer);
      if (m.error) reject(Error(m.error.message));
      else resolve(m.result);
    });
    ws.send(JSON.stringify({id:key,method,params,sessionId}));
  });
}
async function page(url) {
  // Attach before navigation. Otherwise the first wait can accidentally run
  // in the initial empty document and be destroyed by the real navigation.
  const {targetId} = await send('Target.createTarget',{url:'about:blank'});
  const {sessionId} = await send('Target.attachToTarget',{targetId,flatten:true});
  const call = (m,p) => send(m,p,sessionId);
  const focus = () => send('Target.activateTarget',{targetId});
  await call('Runtime.enable');
  await call('Log.enable');
  await call('Page.enable');
  async function navigate(to) {
    const loaded = event({sessionId}, 'Page.loadEventFired');
    const nav = to ? await call('Page.navigate',{url:to}) : await call('Page.reload');
    assert.ok(!nav.errorText,nav.errorText);
    await loaded;
  }
  await navigate(url);
  async function js(expression) {
    const v = await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
    if (v.exceptionDetails) throw Error(v.exceptionDetails.exception?.description || v.exceptionDetails.text);
    return v.result.value;
  }
  const wait = expr => js(`new Promise((resolve,reject)=>{const start=performance.now();function test(){
      if(${expr}) resolve(true);else if(performance.now()-start>6000) reject(Error(location.href+' '+document.body?.innerText.slice(0,400)));else requestAnimationFrame(test)} test()})`)
    .catch(e => {throw Error(expr+' → '+e.message);});
  async function mouse(x,y,kind='mousePressed',buttons=1) {
    await call('Input.dispatchMouseEvent',{type:kind,x,y,button:'left',buttons,clickCount:1});
  }
  async function click(selector) {
    const pos = await js(`(async()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el||!el.offsetWidth)return null;
      el.scrollIntoView({block:'nearest',behavior:'instant'});
      await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
      const r=el.getBoundingClientRect(), x=r.x+r.width/2, y=r.y+r.height/2;
      if(!el.contains(document.elementFromPoint(x,y))) throw Error('Obscured: '+el.outerHTML.slice(0,100));
      return [x,y]})()`);
    assert.ok(pos,'Visible control: '+selector);
    await mouse(...pos);
    await mouse(...pos,'mouseReleased',0);
  }
  async function shot(name) {
    const {data}=await call('Page.captureScreenshot',{format:'png'});
    fs.writeFileSync(path.join(tmp,'cloudbrowser-'+name+'.png'),Buffer.from(data,'base64'));
  }
  const resize = (width,height) => call('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
  return {id:targetId, sessionId, call, focus, navigate, reload:()=>navigate(), js, wait, click, mouse, shot, resize};
}

const homeReady = `document.documentElement.hasAttribute('data-ready')`;
const reduceMotion = home=>home.call('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});

async function addPin(home) {
  await home.click('#add-link');
  await home.js(`document.querySelector('#link-name').value='Вручную';document.querySelector('#link-url').value=${JSON.stringify(pinnedUrl)}`);
  await home.click('#link-form .primary');
  await home.wait(`!document.querySelector('#shortcut').open`);
}

async function checkTiles(home,recent=[],pinned=[pinnedUrl]) {
  const urls = [...pinned,...recent];
  await home.wait(`${homeReady} && document.querySelectorAll('#quick-links .tile').length===8 &&
    ${JSON.stringify(urls)}.every((url,i)=>document.querySelectorAll('#quick-links .tile a')[i]?.href===url)`);
  const rows = await home.js(`Array.from(document.querySelectorAll('#quick-links .tile'),tile=>({
    kind:tile.dataset.kind, url:tile.querySelector('a').href, title:tile.querySelector('span').textContent}))`);
  assert.equal(rows[0].title,'Вручную');
  assert.deepEqual(rows.map(row=>row.kind),[...pinned.map(()=>'pinned'),...recent.map(()=>'recent'),...Array(8-urls.length).fill('default')]);
  assert.equal(new Set(rows.map(row=>new URL(row.url).hostname.replace(/^www\./,''))).size,8,'One tile per site');
}

async function removeRecent(home,url) {
  await home.click('.tile[data-kind=recent] button');
  assert.equal(await home.js(`document.querySelector('#link-url').value`),url);
  await home.click('#remove-link');
  await home.wait(`!document.querySelector('#shortcut').open &&
    !Array.from(document.querySelectorAll('.tile a')).some(a=>a.href===${JSON.stringify(url)})`);
}

async function testRecent(home) {
  const first = `http://page.test:${port}/docs/first`;
  const site = await page(first);
  assert.equal(await site.js('document.title'),'Первая страница');
  await home.focus();
  await checkTiles(home,[first]);
  await site.focus();
  await site.navigate(otherUrl);
  await site.navigate(latestUrl);
  // A newer visit on the pinned host must not overwrite the manual URL.
  await site.navigate(`http://pinned.test:${port}/another-page`);
  await home.focus();
  await checkTiles(home,[latestUrl,otherUrl]);
  const loaded = event(home,'Page.loadEventFired');
  await home.click('.tile[data-kind=recent] a');
  await loaded;
  assert.equal(await home.js('location.href'),latestUrl);
  assert.equal(await home.js('document.title'),'Вторая страница');
  await home.navigate('chrome://newtab/');
  await checkTiles(home,[latestUrl,otherUrl]);
  await removeRecent(home,latestUrl);
  await checkTiles(home,[otherUrl]);
  await home.reload();
  await checkTiles(home,[otherUrl]);
  // Dismissal is per visit: neither the older page nor the dismissed one
  // replaces the tile, but revisiting the exact same URL brings it back.
  await site.focus();
  await site.navigate(latestUrl);
  await home.focus();
  await checkTiles(home,[latestUrl,otherUrl]);
  // Pin the less recent site: it moves ahead of history, after the first pin.
  await home.click('.tile[data-kind=recent]:nth-child(3) button');
  assert.equal(await home.js(`document.querySelector('#link-url').value`),otherUrl);
  await home.click('#link-form .primary');
  await checkTiles(home,[latestUrl],[pinnedUrl,otherUrl]);
  await site.focus();
  console.log('Tiles: eight slots, pin priority, latest page per host, exact navigation, dismissal and revisit OK');
  return site;
}

async function testWeather(home) {
  const {js,wait,call,click,reload}=home;
  const report = `document.querySelector('#weather-dialog').open && !document.querySelector('#weather-forecast').hidden`;
  const kazan = `document.querySelector('#weather-city').textContent==='Казань' && document.querySelector('#weather-temp').textContent==='-3°'`;
  const cards = ()=>js(`[...document.querySelectorAll('#weather-days > div')].filter(card=>card.offsetWidth && card.offsetHeight).map(card=>[
    card.querySelector('time').dateTime, card.querySelector('svg').ariaLabel,
    card.querySelector('span').firstChild.textContent, card.querySelector('small').textContent])`);
  await wait(`document.querySelector('#weather-city').textContent==='Москва' && document.querySelector('#weather-temp').textContent==='+15°'`);
  await click('#weather');
  await wait(`${report} && document.querySelector('#weather-current').textContent==='+15°'`);
  assert.deepEqual(await cards(),[
    [forecastDates[0],'Ясно','+17°','+8°'], [forecastDates[1],'Дождь','+11°','+5°'],
    [forecastDates[2],'Снег','+2°','-3°'], [forecastDates[3],'Гроза','+9°','0°'],
  ]);
  await home.shot('cloud-weather');
  await click('#weather-change');
  await call('Input.insertText',{text:'Казань'});
  assert.equal(searches.length,0,'No geocoding before submit');
  await click('#weather-form button');
  await wait(`document.querySelector('#weather-results button small')?.textContent==='Татарстан, Россия'`);
  assert.deepEqual(searches,[{cookie:false,query:{name:'Казань',language:'ru',format:'json',count:'6'}}]);
  await click('#weather-results button');
  await wait(`${report} && ${kazan} && document.querySelector('#weather-current').textContent==='-3°'`);
  assert.equal(await js(`document.querySelector('#weather-description').textContent`),'Снег');
  const changed = await cards();
  assert.deepEqual(changed.map(card=>card.slice(2)),[['-1°','-7°'],['+2°','-1°'],['0°','-5°'],['+4°','-2°']]);
  const forecast = (latitude,longitude)=>({cookie:false,query:{latitude,longitude,timezone:'auto',forecast_days:'4',wind_speed_unit:'ms',
    current:'temperature_2m,apparent_temperature,relative_humidity_2m,is_day,weather_code,wind_speed_10m',
    daily:'weather_code,temperature_2m_max,temperature_2m_min'}});
  assert.deepEqual(forecasts,[forecast('55.75','37.62'),forecast('55.8','49.11')]);
  await reload();
  await wait(`${homeReady} && ${kazan}`);
  await click('#weather');
  await wait(report);
  assert.deepEqual(await cards(),changed);
  assert.equal(forecasts.length,2,'Fresh forecast reused after reload');
  await click('#weather-dialog .close');
  await click('[data-open=preferences]');
  await click('#weather-enabled');
  await wait(`document.querySelector('#weather').hidden`);
  await click('#preferences .close');
  // A warm cache must not mask a request when the widget is disabled.
  await js(`localStorage.removeItem('cloud.weather.forecast')`);
  await reload();
  await wait(homeReady);
  assert.ok(await js(`document.querySelector('#weather').hidden && !document.querySelector('#weather-enabled').checked`));
  assert.equal(forecasts.length,2);
  console.log('Open-Meteo HTTPS fixture: four cards, city search, rounded coordinates, cache and disable OK');
}

async function testHome(home) {
  const {js,wait,call,click,resize,shot}=home;
  await wait(`${homeReady} && document.querySelectorAll('.tile[data-kind=default]').length===8`);
  assert.equal(await js('location.origin'),'chrome://new-tab-page');
  await js(`Promise.all(document.getAnimations().map(a=>a.finished)).then(()=>true)`);
  await shot('cloud-home');
  assert.equal(await js('document.getAnimations().length'),0);
  const heap=(await call('Runtime.getHeapUsage')).usedSize;
  console.log(`Idle Cloud Home: 0 animations, JS heap ${(heap/1048576).toFixed(2)} MiB`);
  for (const [w,h] of [[1920,1080],[1000,690],[730,560],[390,720],[320,560],[1280,810]]) {
    await resize(w,h);
    assert.equal(await js('document.documentElement.scrollWidth-document.documentElement.clientWidth'),0,`Home ${w}`);
  }
  await reduceMotion(home);
  await testWeather(home);
  await click('#game-mode');
  await wait(`document.documentElement.hasAttribute('data-game')`);
  await click('#game-mode');
  await wait(`!document.documentElement.hasAttribute('data-game')`);
  await click('[data-open=preferences]');
  await click('button[data-theme=neon]');
  await wait(`document.documentElement.dataset.theme==='neon'`);
  await shot('cloud-themes');
  await click('#preferences .close');
  await addPin(home);
  await checkTiles(home);
  await click('[data-open=notes]');
  await call('Input.insertText',{text:'Тест заметки'});
  await click('#notes .close');
  await click('#write');
  await wait(`document.querySelector('#draft') && document.querySelector('#home').hidden`);
  await click('#draft');
  await call('Input.insertText',{text:'Превет из CloudBrowser!'});
  await wait(`document.getElementById('saved').textContent==='Сохранено'`);
  await shot('cloud-editor');
  await click('[data-task=fix]');
  await wait(`document.getElementById('gemini-options').open`);
  await click('#gemini-options .close');
  assert.equal(await js('document.getElementById("draft").value'),'Превет из CloudBrowser!');
  await click('#create');
  await call('Input.insertText',{text:'Другой черновик'});
  await wait(`document.querySelectorAll('.document').length===2`);
  await click('#filter');
  await call('Input.insertText',{text:'превет'});
  await wait(`document.querySelectorAll('.document').length===1`);
  await click('.document button');
  assert.equal(await js('document.getElementById("draft").value'),'Превет из CloudBrowser!');
  for (const [w,h] of [[1024,700],[850,600],[375,690],[320,540],[1280,810]]) {
    await resize(w,h);
    assert.equal(await js('document.documentElement.scrollWidth-document.documentElement.clientWidth'),0,`Editor ${w}`);
  }
  await click('#return');
  await home.reload();
  await checkTiles(home);
  assert.equal(await js(`document.documentElement.dataset.theme`),'neon');
  assert.equal(await js(`localStorage.getItem('cloud.memo')`),'Тест заметки');
  await click('#write');
  await wait(`document.querySelectorAll('.document').length===2`);
  await click('.document button:last-child');
  await click('#confirm-delete .danger');
  await wait(`document.querySelectorAll('.document').length===1`);
  await click('#return');
  console.log('Cloud Home: themes, game switch, motion, notes, sites, autosave, history, deletion, Gemini setup and adaptive layout OK');

  const site=await testRecent(home);
  await site.wait(`!!document.getElementById('text') && document.readyState==='complete'`);
  const ping=()=>site.js(`fetch('http://counter.yadro.ru:${port}/ping').then(r=>r.text()).catch(()=>'blocked')`);
  assert.equal(await ping(),'blocked');
  await home.focus();
  await click('#protection-icon');
  await js(`document.getElementById('exception').value='page.test'`);
  await click('#exception-form button');
  await wait(`document.querySelector('#exception-list button')`);
  await site.focus();
  assert.equal(await ping(),'allowed');
  await home.focus();
  await click('#exception-list button');
  await wait(`!document.querySelector('#exception-list button')`);
  await click('#shield-enabled');
  await wait(`document.querySelector('#shield-status').textContent==='Выкл.'`);
  await site.focus();
  assert.equal(await ping(),'allowed');
  await home.focus();
  await click('#shield-enabled');
  await wait(`document.querySelector('#shield-status').textContent==='Вкл.'`);
  await click('#protection .close');
  await site.focus();
  assert.equal(await ping(),'blocked');
  console.log('Shield: block → exception → disabled → enabled OK');
  const popup = `document.querySelector('html > div')`;
  await site.mouse(130,148);
  await site.mouse(392,148,'mouseMoved');
  await site.mouse(392,148,'mouseReleased',0);
  await site.wait(`${popup}?.matches(':popover-open')`);
  const selection=await site.js('getSelection().toString().trim()');
  assert.match(selection,/^This is/);
  await site.js('new Promise(r=>setTimeout(r,200))');
  await site.shot('cloud-selection');
  const language=(await selectionBar(site)).children.find(node=>node.nodeName==='SELECT');
  await site.call('DOM.focus',{nodeId:language.nodeId});
  for (const type of ['rawKeyDown','keyUp']) await site.call('Input.dispatchKeyEvent',{type,key:'End',code:'End',windowsVirtualKeyCode:35});
  await site.wait(`${popup}?.matches(':popover-open')`);
  assert.equal(translations.length,0,'Selecting text and changing language must not send it');
  const translation=await translateSelection(site);
  assert.equal(translation.text,'你好，世界！',translation.message);
  assert.deepEqual(translations,[{method:'POST',pathname:'/translate_a/single',query:{client:'gtx',sl:'auto',tl:'zh',dt:'t'},
    form:{q:selection},cookie:false,referrer:false}]);
  const {targetInfos}=await send('Target.getTargets');
  assert.ok(targetInfos.some(t=>t.type==='service_worker' && t.url===shieldOrigin+'/translate.js'),'MV3 translation worker');
  assert.equal(await site.js('location.href'),latestUrl);
  await site.shot('cloud-translation');
  await clickBarButton(site,await selectionBar(site),'footer button:last-child');
  await site.wait(`!${popup}`);
  await site.js(`const field=document.getElementById('field');field.focus();field.setSelectionRange(0,0)`);
  for (const type of ['rawKeyDown','keyUp']) await site.call('Input.dispatchKeyEvent',{type,key:'ArrowRight',code:'ArrowRight',windowsVirtualKeyCode:39,modifiers:8});
  await site.wait(popup);
  await site.click('#private');
  await site.js(`document.getElementById('private').select();new Promise(r=>setTimeout(r,280))`);
  assert.equal(await site.js(`!!${popup}`),false);
  await site.js(`const modal=document.createElement('dialog');modal.textContent='Double click for translation';
    document.body.append(modal);modal.showModal()`);
  const [x,y]=await site.js(`(()=>{const r=modal.getBoundingClientRect();return [r.x+29,r.y+r.height/2]})()`);
  for (const clickCount of [1,2]) {
    for (const type of ['mousePressed','mouseReleased']) {
      await site.call('Input.dispatchMouseEvent',{type,x,y,button:'left',buttons:type==='mousePressed'?1:0,clickCount});
    }
  }
  await site.wait(`modal.querySelector('div:popover-open')`);
  assert.equal(await site.js(`(()=>{const el=modal.querySelector('div:popover-open'), r=el.getBoundingClientRect();
    return document.elementFromPoint(r.left+38,r.top+18)===el})()`),true);
  await site.js(`modal.close()`);
  await site.wait(`!modal.querySelector('div')`);
  await site.js(`const doc=document.querySelector('iframe').contentDocument;doc.body.focus();doc.defaultView.focus();doc.getSelection().selectAllChildren(doc.querySelector('p'))`);
  await site.wait(`doc.querySelector('html > div')`);
  assert.equal(translations.length,1);
  console.log('Translate: MV3 POST, inline result without new windows, language, keyboard, password exclusion, modal and iframe OK');

  await home.focus();
  await click('[data-open=workspaces]');
  await js(`document.querySelector('#space-name').value='Игры'`);
  await click('#space-form .primary');
  await wait(`!document.querySelector('#workspaces').open`);
  await click('[data-open=workspaces]');
  await wait(`document.querySelector('#space-list button[aria-pressed=true]')?.innerText.includes('Игры')`);
  await click('#all-tabs');
  await wait(`!document.querySelector('#workspaces').open`);
  await click('[data-open=workspaces]');
  await wait(`document.querySelector('#space-list button[aria-pressed=false]')`);
  await click('#space-list button');
  await wait(`!document.querySelector('#workspaces').open`);
  console.log('Spaces: create, save, exit, refocus OK');
  // Opening the Windows import picker enumerates real browser profiles even
  // with a disposable --user-data-dir. Check only its entry point here.
  assert.ok(await js(`document.querySelector('#open-import[data-command=import]:enabled')?.offsetWidth`));
  assert.equal(forecasts.length,2,'Disabled weather stayed idle across navigation and tab switches');
}

async function selectionBar(site) {
  const {root}=await site.call('DOM.getDocument',{depth:-1,pierce:true});
  const host=root.children.find(node=>node.nodeName==='HTML').children.find(node=>node.nodeName==='DIV');
  return host.shadowRoots[0].children.find(node=>node.nodeName==='SECTION');
}

async function clickBarButton(site,bar,selector) {
  // The panel has a closed shadow root and requires a trusted click.
  const {nodeId}=await site.call('DOM.querySelector',{nodeId:bar.nodeId,selector});
  assert.ok(nodeId,'Translation control: '+selector);
  const {model:{border}}=await site.call('DOM.getBoxModel',{nodeId});
  const x=(border[0]+border[4])/2, y=(border[1]+border[5])/2;
  await site.mouse(x,y);
  await site.mouse(x,y,'mouseReleased',0);
}

async function translateSelection(site,offline=false) {
  const bar=await selectionBar(site);
  const {object}=await site.call('DOM.resolveNode',{nodeId:bar.nodeId});
  // Discovery reports existing targets before the command completes. Count
  // even short-lived popups and tabs without an opener, but not MV3 workers.
  await send('Target.setDiscoverTargets',{discover:true});
  const before=pagesCreated;
  await clickBarButton(site,bar,offline?'button.offline':'button');
  const {result,exceptionDetails}=await site.call('Runtime.callFunctionOn',{objectId:object.objectId,awaitPromise:true,returnByValue:true,
    functionDeclaration:`function(){return new Promise(resolve=>{
      const done=()=>{
        if(this.querySelector('button:disabled'))return;
        observer.disconnect();
        const output=this.querySelector('output');
        resolve({text:output?.offsetHeight ? output.textContent : null, message:this.querySelector('small')?.textContent,
          buttons:Array.from(this.querySelectorAll('button'),b=>b.textContent)});
      };
      const observer=new MutationObserver(done);
      observer.observe(this,{subtree:true,childList:true,attributes:true});done();
    })}`});
  await send('Target.setDiscoverTargets',{discover:false});
  assert.equal(pagesCreated,before,'Translation opened a new tab or window');
  assert.ok(result.value,exceptionDetails?.exception?.description);
  assert.ok(await site.js(`document.querySelector('html > div:popover-open')!==null`));
  if (result.value.text) assert.deepEqual(result.value.buttons,['Скопировать','Закрыть']);
  return result.value;
}

async function testNativeTranslation(site) {
  await site.wait(`document.readyState==='complete' && document.getElementById('text')`);
  assert.ok(await site.js('isSecureContext'));
  await site.js(`getSelection().selectAllChildren(document.getElementById('text'))`);
  await site.wait(`document.querySelector('html > div:popover-open')`);
  let result=await translateSelection(site,true);
  if (result.message?.includes('нажмите «Офлайн» ещё раз')) result=await translateSelection(site,true);
  assert.match(result.text || '',/[а-яё]/i,result.message);
  console.log('TranslateKit EN → RU, actual on-device result:',result.text);
}

async function testWriter(home) {
  const {js,wait,call,click,shot}=home;
  await wait(homeReady);
  await reduceMotion(home);
  await click('#write');
  await wait(`document.querySelector('#draft') && document.querySelector('#home').hidden`);
  await call('Input.insertText',{text:'Превет, мир!'});
  await js(`document.getElementById('draft').setSelectionRange(0,6)`);
  await click('[data-task=fix]');
  await wait(`!document.getElementById('proposal').hidden || document.getElementById('task-state').textContent !== 'Gemini работает…'`);
  assert.equal(await js('document.getElementById("result").textContent'),'Привет',await js('document.getElementById("task-state").textContent'));
  assert.equal(calls.length,1);
  assert.equal(calls[0].url,'/v1beta/models/gemini-3.5-flash-lite:generateContent');
  assert.equal(calls[0].cookie,false);
  assert.equal(calls[0].authenticated,true);
  assert.equal(calls[0].body.contents[0].parts[0].text,'Превет');
  assert.match(calls[0].body.systemInstruction.parts[0].text,/spelling/);
  const draft=()=>js('document.getElementById("draft").value');
  assert.equal(await draft(),'Превет, мир!');
  await shot('cloud-preview');
  await click('#apply');
  assert.equal(await draft(),'Привет, мир!');
  await click('#undo-edit');
  assert.equal(await draft(),'Превет, мир!');
  await click('#redo-edit');
  assert.equal(await draft(),'Привет, мир!');
  await click('[data-task=translate]');
  await wait(`!document.getElementById('proposal').hidden`);
  assert.match(calls.at(-1).body.systemInstruction.parts[0].text,/Translate accurately into Russian/);
  await click('#discard');
  await click('#prompt');
  await call('Input.insertText',{text:'Напиши приветствие'});
  await click('#send-prompt');
  await wait(`!document.getElementById('proposal').hidden`);
  assert.match(calls.at(-1).body.systemInstruction.parts[0].text,/Напиши приветствие/);
  await click('#discard');
  for (const [response,message] of [[403,'Проверьте ключ'],[429,'Лимит'],['short','Полного ответа нет']]) {
    reply=response;
    await click('[data-task=rewrite]');
    await wait(`document.getElementById('task-state').textContent.startsWith('${message}')`);
    assert.equal(await draft(),'Привет, мир!');
  }
  reply='pending';
  await click('[data-task=fix]');
  await click('#stop');
  await wait(`!document.getElementById('draft').readOnly`);
  console.log('Gemini local HTTPS fixture: selection, prompt, translation, preview, undo/redo, cancellation, 403, 429 and truncated reply OK');

  const second=await page('chrome://newtab/');
  await second.wait(homeReady);
  await home.focus();
  await click('#draft');
  await call('Input.insertText',{text:'Первый'});
  await second.js(`(()=>{const key=Object.keys(localStorage).find(k=>k.startsWith('cloud.document.'));
    const doc=JSON.parse(localStorage.getItem(key));doc.text='Второй';doc.revision=crypto.randomUUID();localStorage.setItem(key,JSON.stringify(doc))})()`);
  await wait(`document.querySelectorAll('.document').length===2 && document.getElementById('saved').textContent.includes('копии')`);
  assert.match(await draft(),/Первый/);
  console.log('Concurrent document edits: both drafts kept');
  const secure=await page(`https://page.test:${tlsPort}/`);
  await secure.wait(`!!document.getElementById('text') && document.readyState==='complete'`);
  // Exercise the installed-language-pack branch deterministically, without
  // downloading a model or relying on the host machine's installed languages.
  const {frameTree}=await secure.call('Page.getFrameTree');
  const contextId=selectionWorlds.get(secure.sessionId+':'+frameTree.frame.id);
  assert.ok(contextId,'Selection script in main HTTPS frame');
  const native=await secure.call('Runtime.evaluate',{contextId,awaitPromise:true,returnByValue:true,expression:`(async()=>{
    const pair={sourceLanguage:'en',targetLanguage:'ru'};
    const detector=await self.LanguageDetector?.availability() || 'absent';
    const translator=await self.Translator?.availability(pair) || 'absent';
    if (detector!=='available' || translator!=='available') return {detector,translator};
    const engine=await Translator.create(pair);
    try { return {detector,translator,text:await engine.translate('Good morning!')}; }
    finally { engine.destroy(); }
  })()`});
  assert.ok(native.result.value,native.exceptionDetails?.exception?.description);
  console.log('Native HTTPS translation in clean profile:',native.result.value);
  if ('text' in native.result.value) assert.match(native.result.value.text,/[а-яё]/i);
  const fixture=await secure.call('Runtime.evaluate',{contextId,expression:`
    Object.defineProperties(self, {
      LanguageDetector: {value:{availability:async()=>'available',create:async()=>({
        detect:async()=>[{detectedLanguage:'en'}],destroy(){}})}},
      Translator: {value:{availability:async pair=>pair.sourceLanguage==='en'&&pair.targetLanguage==='ru'?'available':'unavailable',
        create:async()=>({translate:async text=>text.startsWith('This is')?'Локальный перевод':'',destroy(){}})}}
    }); true`});
  assert.equal(fixture.result.value,true);
  async function checkTranslation(offline, expected) {
    // Escape dismisses the panel but keeps the selection. Dragging inside the
    // old selection would start a drag-and-drop operation, not a new selection.
    await secure.mouse(100,100);
    await secure.mouse(100,100,'mouseReleased',0);
    await secure.mouse(130,148);
    await secure.mouse(392,148,'mouseMoved');
    await secure.mouse(392,148,'mouseReleased',0);
    assert.match(await secure.js('getSelection().toString()'),/^This is/);
    await secure.wait(`document.querySelector('html > div:popover-open')`);
    const {text,message}=await translateSelection(secure,offline);
    assert.equal(text || message,expected[0],message);
    const ax=await secure.call('Accessibility.getFullAXTree');
    for (const name of expected) assert.ok(ax.nodes.some(node=>node.name?.value===name),name);
    for (const type of ['rawKeyDown','keyUp']) await secure.call('Input.dispatchKeyEvent',{type,key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    await secure.wait(`!document.querySelector('html > div')`);
  }
  await checkTranslation(false,['Локальный перевод','Скопировать','Закрыть']);
  await secure.call('Runtime.evaluate',{contextId,expression:`
    LanguageDetector.availability=Translator.availability=async()=>'downloadable';
    Translator.create=async ({monitor,signal})=>{
      if (!monitor || !signal) throw Error();
      const observer=new EventTarget();monitor(observer);
      observer.dispatchEvent(new ProgressEvent('downloadprogress',{loaded:0.5}));
      return {translate:async()=>'Перевод после загрузки',destroy(){}};
    };`});
  await checkTranslation(true,['Перевод после загрузки','Скопировать','Закрыть']);
  await secure.call('Runtime.evaluate',{contextId,expression:`Translator.availability=async()=>'unavailable'`});
  await checkTranslation(true,['Перевод на устройстве недоступен. Для перевода через Google нажмите «Перевести».','Перевести','Офлайн']);
  assert.equal(translations.length,0,'Offline work must never send selected text to Google');
  console.log('HTTPS: local translator fixture, model download, offline failure without sending text, result controls and Escape OK');
  await second.focus();
  await second.click('#query');
  await second.call('Input.insertText',{text:'пробный поиск'});
  const navigation=event(second,'Page.frameRequestedNavigation');
  await second.click('#search-form button');
  const url=new URL((await navigation).url);
  assert.ok([...url.searchParams.values()].includes('пробный поиск'));
  console.log('Default search provider and UTF-8 query OK');
}

async function runBrowser(test) {
  fs.rmSync(path.join(dir,'DevToolsActivePort'),{force:true});
  const watcher = fs.watch(dir);
  const debugging = new Promise((resolve,reject) => {
    const timeout = setTimeout(() => reject(Error('DevTools port file missing')),65000);
    timeout.unref();
    watcher.on('change', (_, file) => {
      if (file !== 'DevToolsActivePort') return;
      let lines;
      try { lines = fs.readFileSync(path.join(dir,file),'utf8').trim().split(/\r?\n/); } catch { return; }
      if (lines.length !== 2) return;
      clearTimeout(timeout);
      watcher.close();
      resolve(`ws://127.0.0.1:${lines[0]}${lines[1]}`);
    });
  });
  const browser = spawn(exe,[`--user-data-dir=${dir}`,'--no-default-browser-check','--no-first-run',
    '--lang=ru','--headless','--disable-sync',
    '--no-proxy-server',`--host-resolver-rules=${hosts.join(', ')}`,...options,
    '--window-size=1400,960','--remote-debugging-port=0','--enable-logging',`--log-file=${dir}/browser.log`,
    'about:blank'],{env,stdio:['ignore','ignore','pipe']});
  let stderr = '';
  browser.stderr.on('data', d => stderr += d);
  const exit = once(browser,'exit');
  let success = false;
  try {
    ws = new WebSocket(await Promise.race([debugging,exit.then(([c])=>{throw Error('Browser quit: '+c);})]));
    await connect(exit);
    await test(await page(nativeTest ? `http://127.0.0.1:${port}/` : 'chrome://newtab/'));
    // Chromium can recover from a very early network process crash by
    // restarting without its sandbox. Successful navigation alone misses it.
    const prefix='Chrome.SystemNetworkContextManager.NetworkSandbox';
    const {histograms}=await send('Browser.getHistograms',{query:prefix});
    const state=histograms.find(h=>h.name===prefix+'State');
    assert.ok(state?.count && state.buckets.every(b=>b.low===1 || b.low===3) &&
      !histograms.some(h=>/LaunchFailed|LaunchCrashed/.test(h.name) && h.count),
      'Network service did not stay sandboxed: '+JSON.stringify(histograms));
    assert.deepEqual(exceptions, [], 'Unexpected errors in the browser UI or test pages');
    success=true;
  } finally {
    watcher.close();
    if (ws?.readyState===WebSocket.OPEN) await send('Browser.close').catch(()=>{});
    ws?.close();
    const guard=setTimeout(()=>browser.kill(),7000);
    await exit;
    clearTimeout(guard);
    browser.stderr.destroy();
    if (!success || browser.exitCode !== 0) {
      console.error('Profile:',dir,'Exit:',browser.exitCode,stderr.slice(-600));
      const log=path.join(dir,'browser.log');
      if (fs.existsSync(log)) console.error(fs.readFileSync(log,'utf8').split('\n').filter(line=>/ERROR|FATAL|CloudBrowser/.test(line)).slice(-12).join('\n'));
    }
    if (success) assert.equal(browser.exitCode,0);
  }
}

async function connect(exit) {
  ws.onmessage = ({data}) => {
    const m=JSON.parse(data);
    pending.get(m.id)?.(m);
    pending.delete(m.id);
    if (m.method==='Target.targetCreated' && m.params.targetInfo.type==='page') pagesCreated++;
    if (m.method==='Runtime.executionContextCreated') {
      const ctx=m.params.context;
      if (ctx.origin.startsWith(shieldOrigin) || ctx.name==='CloudBrowser Shield & Translate') {
        selectionWorlds.set(m.sessionId+':'+ctx.auxData.frameId,ctx.id);
      }
    }
    if (m.method==='Runtime.exceptionThrown') {
      const details=m.params.exceptionDetails;
      exceptions.push(details.exception?.description || details.text);
    }
    if (m.method==='Log.entryAdded' && m.params.entry.level === 'error' && !m.params.entry.text.includes('ERR_BLOCKED_BY_CLIENT')) console.error(m.params.entry.text.slice(0,250));
  };
  await Promise.race([once(ws,'open'),exit.then(()=>{throw Error('Browser quit during startup');})]);
}

async function testRestart() {
  const local=path.join(dir,'Local State');
  const tuning={high_efficiency_mode:{state:0,aggressiveness:0},tab_freezing:{enabled:false},battery_saver_mode:{state:0}};
  // A profile from the early ZIP could remember an AppContainer launch failure.
  fs.writeFileSync(local,JSON.stringify({performance_tuning:tuning,
    net:{network_service_failed_launch_major_version:159}}));
  function checkTuning(game) {
    const state=JSON.parse(fs.readFileSync(local,'utf8'));
    assert.ok(!state.net?.network_service_failed_launch_major_version);
    assert.equal(state.cloudbrowser.game_mode,game);
    for (const [key,values] of Object.entries(tuning)) {
      for (const [name,value] of Object.entries(values)) assert.equal(state.performance_tuning[key][name],value);
    }
  }
  const workspacePath='/workspace?tab=2&view=full';
  const url=`http://page.test:${port}${workspacePath}#saved`;
  await runBrowser(async home=>{
    await home.wait(homeReady);
    await reduceMotion(home);
    await addPin(home);
    const previous=await page(latestUrl);
    await previous.navigate(otherUrl);
    await home.focus();
    await checkTiles(home,[otherUrl,latestUrl]);
    await removeRecent(home,otherUrl);
    await checkTiles(home,[latestUrl]);
    await send('Target.closeTarget',{targetId:previous.id});
    await home.click('#game-mode');
    await home.wait(`document.documentElement.hasAttribute('data-game')`);
    await home.click('[data-open=preferences]');
    await home.click('[data-theme=ice]');
    await home.wait(`document.documentElement.dataset.theme==='ice'`);
    await home.click('#preferences .close');
    await home.click('#protection-icon');
    await home.js(`document.getElementById('exception').value='page.test'`);
    await home.click('#exception-form button');
    await home.wait(`document.querySelector('#exception-list button')`);
    await home.click('#protection .close');
    await home.click('[data-open=workspaces]');
    await home.js(`document.querySelector('#space-name').value='После перезапуска'`);
    await home.click('#space-form .primary');
    await home.wait(`!document.querySelector('#workspaces').open`);
    await home.navigate(url);
    assert.equal(await home.js('location.href'),url);
  });
  checkTuning(true);
  await runBrowser(async home=>{
    await checkTiles(home,[url]);
    await reduceMotion(home);
    assert.ok(await home.js(`document.documentElement.hasAttribute('data-game') && document.documentElement.dataset.theme==='ice'`));
    assert.ok(await home.js(`document.querySelector('#exception-list button')?.textContent.includes('page.test')`));
    await home.click('#game-mode');
    await home.wait(`!document.documentElement.hasAttribute('data-game')`);
    await home.click('[data-open=workspaces]');
    await home.wait(`document.querySelector('#space-list button')?.innerText.includes('После перезапуска')`);
    const opened=new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error('Saved workspace URL not restored')),10000);
      server.on('request',req=>{if(req.url===workspacePath){clearTimeout(timer);resolve()}});
    });
    await home.click('#space-list button');
    await opened;
  });
  checkTuning(false);
  console.log('Restart: pins, latest URL, dismissed visit, theme, exception, workspace and ordinary performance preferences preserved');
}

try {
  if (restartTest) await testRestart();
  else if (nativeTest) await runBrowser(testNativeTranslation);
  else await runBrowser(writerTest ? testWriter : testHome);
  // The logging handle can still be held by a child exiting on Windows.
  await fs.promises.rm(dir,{recursive:true,force:true,maxRetries:12,retryDelay:150});
} finally {
  tls?.closeAllConnections();
  tls?.close();
  server.closeAllConnections();
  server.close();
}
