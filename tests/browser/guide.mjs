// 官网只挂载在项目子路径下，防止根路径上的资源掩盖错误链接。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const profile = mkdtempSync(resolve('.guide-chrome-'));
const downloads = join(profile,'downloads');
mkdirSync(downloads);
const transfers = new Map();
const shots = process.env.GUIDE_SHOTS;
async function snap(name, dir=shots) {
  if (!dir) return;
  mkdirSync(dir,{recursive:true});
  await settle();
  await wait(320);
  writeFileSync(join(dir,name+'.png'),Buffer.from((await send('Page.captureScreenshot',{format:'png'})).data,'base64'));
}
const errors = [], requests = [];
const mime = { '.html':'text/html; charset=utf-8', '.js':'text/javascript', '.css':'text/css', '.webp':'image/webp', '.svg':'image/svg+xml', '.epub':'application/epub+zip' };
const server = createServer((req,res) => {
  const path = new URL(req.url,'http://localhost').pathname;
  requests.push(path);
  const name = path.slice('/blue-editor/'.length) + (path.endsWith('/') ? 'index.html' : '');
  if (!path.startsWith('/blue-editor/') || !/^[\w./-]+$/.test(name) || name.includes('..') || !mime[extname(name)] || !existsSync('website/'+name)) {
    errors.push(path);
    return res.writeHead(404).end();
  }
  res.setHeader('Content-Type',mime[extname(name)]);
  res.end(readFileSync('website/'+name));
});
async function until(label,fn) {
  for (let n=0; n<160; n++) {
    const result = await fn();
    if (result) return result;
    await wait(60);
  }
  throw Error(`等待超时 ${label} ${errors.join(' ')}`);
}
const browser = [process.env.CHROME_PATH,...[process.env.PROGRAMFILES,process.env['PROGRAMFILES(X86)'],process.env.LOCALAPPDATA].filter(Boolean).map(dir => join(dir,'Google/Chrome/Application/chrome.exe')),
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/usr/bin/google-chrome','/usr/bin/chromium'].find(file => file && existsSync(file));
let child, socket, base, serial = 0;
const pending = new Map();
function send(method,params = {}) {
  const id = ++serial;
  return new Promise((success,fail) => {
    const timer = setTimeout(() => fail(Error(method)),15000);
    pending.set(id, message => {
      clearTimeout(timer);
      pending.delete(id);
      if (message.error) fail(Error(message.error.message));
      else success(message.result);
    });
    socket.send(JSON.stringify({id,method,params}));
  });
}
async function evaluate(expression) {
  const { result, exceptionDetails } = await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true,userGesture:true});
  if (exceptionDetails) throw Error(exceptionDetails.exception?.description || expression);
  return result.value;
}
const check = async expr => assert.ok(await evaluate(expr),expr);
const settle = () => evaluate('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))');
async function ready(path) {
  await until(path, async () => evaluate(`location.href === ${JSON.stringify(base+path)} && document.readyState === 'complete'`).catch(() => false));
  await settle();
}
async function go(path) {
  await send('Page.navigate',{url:base+path});
  await ready(path);
}
async function click(selector) {
  const point = await evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)});
    node.scrollIntoView({block:'center',behavior:'instant'});
    const r = node.getBoundingClientRect();
    return {x:r.x+r.width/2,y:r.y+r.height/2};
  })()`);
  for (const type of ['mousePressed','mouseReleased']) await send('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:1});
}
async function press(key) {
  const enter = key === 'Enter' ? {code:'Enter',windowsVirtualKeyCode:13} : {};
  await send('Input.dispatchKeyEvent',{type:'keyDown',key,...enter,text:key === 'Enter' ? '\r' : ''});
  await send('Input.dispatchKeyEvent',{type:'keyUp',key,...enter});
}
async function noOverflow() {
  await settle();
  const widths = await evaluate('[document.documentElement.scrollWidth,document.documentElement.clientWidth,location.href]');
  assert.ok(widths[0] <= widths[1],JSON.stringify(widths));
  assert.deepEqual(errors,[]);
}
async function download(selector,suffix) {
  // 多次保存同名金句卡时，按 Chrome 分配的下载 ID 读取已完成的文件。
  await click(selector);
  const transfer = await until(suffix, () => [...transfers.values()].find(item=>item.suggestedFilename.endsWith(suffix) && item.state==='completed'));
  const file = join(downloads,transfer.guid);
  const bytes = readFileSync(file);
  assert.equal(bytes.length,transfer.receivedBytes);
  transfers.delete(transfer.guid);
  rmSync(file);
  return bytes;
}
async function launch() {
  assert.ok(browser,'请设置 CHROME_PATH');
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  base = `http://127.0.0.1:${server.address().port}/blue-editor/`;
  child = spawn(browser,['--headless=new','--disable-background-networking','--disable-extensions','--no-first-run','--no-default-browser-check','--remote-debugging-port=0',`--user-data-dir=${profile}`,'about:blank'],{stdio:'ignore'});
  const file = join(profile,'DevToolsActivePort');
  const port = await until('Chrome',() => existsSync(file) && readFileSync(file,'utf8').split(/\s/)[0]);
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  socket = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
  await once(socket,'open');
  socket.onmessage = ({data}) => {
    const message = JSON.parse(data);
    if (message.id) return pending.get(message.id)?.(message);
    const {method,params} = message;
    if (method==='Browser.downloadWillBegin') transfers.set(params.guid,params);
    if (method==='Browser.downloadProgress' && transfers.has(params.guid)) Object.assign(transfers.get(params.guid),params);
    if (method === 'Runtime.exceptionThrown' || (method === 'Runtime.consoleAPICalled' && params.type === 'error') || (method === 'Log.entryAdded' && params.entry.level === 'error')) errors.push(JSON.stringify(params));
  };
  for (const domain of ['Runtime','Log','Page']) await send(domain+'.enable');
  await send('Browser.setDownloadBehavior',{behavior:'allowAndName',downloadPath:downloads,eventsEnabled:true});
  await send('Page.addScriptToEvaluateOnNewDocument',{source:`
    const originalFetch = window.fetch;
    window.fetch = (url,...args) => {
      if (!String(url).startsWith('https://api.github.com/')) return originalFetch(url,...args);
      if (location.pathname.endsWith('/guide/')) throw Error('手册不应请求版本接口');
      if (location.search) return Promise.reject(new Error('断网'));
      const names = ['Blue-Editor_99.0.0_x64-setup.exe','Blue-Editor-99.0.0-portable.exe','Blue-Editor_99.0.0_aarch64.dmg','Blue-Editor_99.0.0_x64.dmg'];
      return Promise.resolve(Response.json({tag_name:'v99.0.0',published_at:'2026-01-01T00:00:00Z',assets:names.map((name,i)=>({name,size:(i+1.25)*1048576,browser_download_url:'https://github.com/betterblueblue/blue-editor/releases/download/v99.0.0/'+name}))}));
    };`});
}
async function viewport(width,height,zoom=1) {
  await send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:width<600});
  await send('Emulation.setTouchEmulationEnabled',{enabled:width<600});
  await send('Emulation.setPageScaleFactor',{pageScaleFactor:zoom});
}
async function workshop(width) {
  await go('guide/?workshop='+width);
  await noOverflow();
  const mobile = width===390;
  await check(`document.querySelectorAll('[data-card]').length===34 && document.querySelectorAll('.shelf').length===4`);
  const first = '我用Markdown写了封信,想把山里的秋天寄给你。';
  await check(`article.querySelector('p').textContent==='${first}' && article.querySelectorAll('p')[1].getBoundingClientRect().bottom<=article.getBoundingClientRect().bottom && document.querySelector('canvas').getBoundingClientRect().top<innerHeight && !document.activeElement.isContentEditable`);
  await check(`!performance.getEntriesByType('resource').some(e=>/\\.epub|\\.webp|github|:36677\\//.test(e.name))`);
  const signatures = await evaluate(`(() => {
    const title = article.querySelector('h2');
    const original = [...title.childNodes];
    const ctx = document.querySelector('canvas').getContext('2d');
    const draw = ctx.fillText;
    const results = [];
    ctx.fillText = function(...args) {
      const [text, x, y] = args;
      if (x === 36 && y === 272) results.push({text, width: this.measureText(text).width, argc: args.length});
      return draw.apply(this, args);
    };
    try {
      for (const name of ['   ', '  作者  ', '文'.repeat(320), 'W'.repeat(320), '😀'.repeat(320)]) {
        title.textContent = name;
        document.dispatchEvent(new Event('skinchange'));
      }
      return results;
    } finally {
      delete ctx.fillText;
      title.replaceChildren(...original);
      document.dispatchEvent(new Event('skinchange'));
    }
  })()`);
  assert.equal(signatures.length, 5);
  assert.equal(signatures[0].text, 'Blue Editor');
  assert.equal(signatures[1].text, '作者');
  for (const [i, {text, width, argc}] of signatures.entries()) {
    assert.equal(argc, 3);
    assert.ok(width > 0 && width <= 285, `${text} 宽 ${width}px`);
    if (i >= 2) assert.match(text, [/^文+…$/u, /^W+…$/u, /^😀+…$/u][i - 2]);
  }
  const colors = new Set();
  for (const [skin,radius] of Object.entries({porcelain:13,dusk:9,paper:6,midnight:11,obsidian:3,editorial:2})) {
    await evaluate(`document.querySelector('#palette [data-theme=${skin}]').click()`);
    await check(`document.documentElement.dataset.skin==='${skin}' && getComputedStyle(document.querySelector('.manuscript')).borderRadius==='${radius}px' && getComputedStyle(article).backgroundColor===getComputedStyle(document.querySelector('.manuscript')).backgroundColor`);
    colors.add(await evaluate(`document.querySelector('canvas').getContext('2d').getImageData(0,0,1,1).data.join()`));
    // 只看正文、署名之外的右下角，确认每张卡都有实际可见的笔触。
    await check(`(() => {
      const pixels = document.querySelector('canvas').getContext('2d').getImageData(400,440,320,160).data;
      let edges = 0;
      for (let i=0; i<pixels.length; i+=4) {
        if (i % 1280 && Math.abs(pixels[i+1] - pixels[i-3]) > 3) edges++;
      }
      return edges > 50;
    })()`);
    if (skin==='obsidian') await check(`getComputedStyle(document.querySelector('.manuscript')).boxShadow==='none'`);
    if (skin==='editorial') await check(`getComputedStyle(article.firstElementChild).borderBottomStyle==='double'`);
    const name = mobile ? {porcelain:'06-mobile-porcelain-390',dusk:'07-mobile-dusk-390'} : {porcelain:'01-desktop-porcelain-hero',dusk:'02-desktop-dusk-hero',paper:'08-desktop-paper-hero',editorial:'09-desktop-editorial-hero'};
    if (name[skin]) await snap(name[skin]);
  }
  assert.equal(colors.size,6);
  await click('.modes [data-mode=immersive]');
  for (const skin of ['porcelain','paper','midnight','obsidian','dusk','editorial']) {
    await evaluate(`document.querySelector('#palette [data-theme=${skin}]').click()`);
    await check(`(() => {
      const desk = document.querySelector('.desk');
      const left = getComputedStyle(desk,'::before'), right = getComputedStyle(desk,'::after');
      const lamp = getComputedStyle(desk.querySelector('.immersive-lamp'));
      return document.querySelector('#try').dataset.immersiveWing==='mist'
        && (lamp.display==='block')===${['midnight','obsidian','dusk'].includes(skin)}
        && [left,right].every(s=>s.animationName==='none' && s.backgroundImage.includes('radial-gradient') && s.backgroundImage.includes('linear-gradient'))
        && left.backgroundImage.includes('18%') && right.backgroundImage.includes('68%');
    })()`);
    await click('#atmosphere');
    await check(`(() => {
      const desk = document.querySelector('.desk'), bench = document.querySelector('#try');
      return bench.dataset.immersiveWing==='desk' && document.querySelector('#atmosphere').textContent==='书案'
        && ['::before','::after'].every(side=>{
          const wing = getComputedStyle(desk,side);
          return wing.backgroundImage==='none' && wing.backgroundColor===getComputedStyle(bench).backgroundColor
            && wing.borderRightWidth==='1px' && wing.boxShadow.includes('inset')
            && (${mobile} ? wing.display==='none' : wing.width==='159px');
        });
    })()`);
    await click('#atmosphere');
  }
  await click('.modes [data-mode=daily]');
  if (mobile) {
    const point = await evaluate(`(()=>{const r=document.querySelector('#example').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    await evaluate(`document.querySelector('#example').scrollIntoView({block:'center'})`);
    point.y = await evaluate(`document.querySelector('#example').getBoundingClientRect().top+20`);
    await send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
    await send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    await until('触屏取引句',()=>evaluate(`document.querySelector('canvas').ariaLabel.includes('走得慢一点')`));
    await click('#example');
  }
  await click('.modes [data-mode=wechat]');
  await check(`!!document.querySelector('#preview sup button') && !document.querySelector('#preview a') && document.querySelector('#preview').textContent.includes('[本地图片，请在后台重新上传]')`);
  await click('#preview sup button');
  await check(`!!document.querySelector('#preview ol li.flash') && document.querySelector('#preview').scrollTop>0`);
  if (!mobile) await snap('03-desktop-editorial-wechat');
  await click('#preview li button');
  for (const id of ['zhihu','juejin']) {
    await click(`[data-publish=${id}]`);
    await check(`!!document.querySelector('#preview a[href*="iplant.cn"]') && !document.querySelector('#preview ol')`);
  }
  await click('#palette [data-theme=porcelain]');
  await click('.modes [data-mode=daily]');
  await evaluate(`article.scrollTop=0;scrollTo(0,0);const line=article.querySelector('p');line.focus();const pos=line.textContent.indexOf('秋天');getSelection().setBaseAndExtent(line.firstChild,pos,line.firstChild,pos+2)`);
  await send('Input.insertText',{text:'初雪'});
  await check(`source.value.includes('初雪') && document.querySelector('canvas').getAttribute('aria-label').includes('初雪')`);
  const before = await evaluate('source.value');
  await click('#typeset');
  await check(`source.value.includes('我用 Markdown 写了封信，') && source.value.includes('今天走了 6 公里，拍了 32 张照片。') && CSS.highlights.get('corrections').size===8`);
  await click('#original');
  await check(`!comparison.hidden && comparison.textContent.includes('初雪')`);
  await click('#typeset');
  assert.equal(await evaluate('source.value'),before);
  const png = await download('#save','.png');
  assert.equal(png.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  assert.deepEqual([png.readUInt32BE(16),png.readUInt32BE(20)],[720,600]);
  assert.equal(png.toString('base64'),await evaluate(`document.querySelector('canvas').toDataURL().split(',')[1]`));
  assert.equal((await download('#take','.md')).toString('utf8'),before);
  for (const id of ['cn-fix','split','themes','quote','wechat']) {
    await click(`#task-${id} h3 a`);
    await check(`location.pathname==='/blue-editor/guide/' && source.value===${JSON.stringify(before)}`);
    await noOverflow();
  }
  await click('#task-split h3 a');
  await click('#article .todo input');
  await check(`source.value.includes('- [ ] 整理好')`);
  await evaluate(`source.focus();source.setSelectionRange(2,6)`);
  await click('.modes [data-mode=card]');
  await check(`document.querySelector('canvas').getAttribute('aria-label').endsWith('山中来信')`);
  await evaluate(`document.querySelector('#online').scrollIntoView()`);
  if (!mobile && shots) {
    await until('排版提示消失',()=>evaluate(`!notice.textContent`));
    await send('Input.dispatchMouseEvent',{type:'mouseMoved',x:20,y:15});
    await snap('04-desktop-all-features-hub');
  }
  await click('#task-table a');
  await click('#practice td');await click('#practice button');
  await check(`document.querySelectorAll('#practice tr').length===4`);
  await click('#task-slash a');await click('#practice .row:nth-child(2) button');
  await check(`!!document.querySelector('#practice h2')`);
  await click('#task-mermaid a');await click('#practice .row button:last-child');
  await check(`popup.open && !!popup.querySelector('svg')`);await click('#close');
  await click('#task-outline a');await click('#dock');await click('#headings button:nth-child(2)');
  await check(`article.querySelector('h3').classList.contains('flash')`);
  await click('#task-history a');
  await until('时光机实景加载',()=>evaluate(`document.querySelector('#demo-history img').naturalWidth===960`));
  await click('#demo-history .row:last-child button:nth-child(2)');
  await check(`source.value.includes('秋天')`);
  await click('#demo-history .row:last-child button:last-child');await check(`source.value.includes('初雪')`);
  await click('#task-epub h3 a');
  await click('#practice .row button:nth-child(2)');
  await check(`document.querySelector('#practice .reader section:not([hidden])').textContent.includes('石桥边')`);
  const bytes = await download('#practice a[download]','.epub');
  assert.equal(createHash('sha256').update(bytes).digest('hex'),JSON.parse(readFileSync('docs/guide-sample.json')).sha256);
  await check(`!document.querySelector('#task-epub a[download]').getClientRects().length`);
  await click('#task-source h3 a');
  await check(`source.clientWidth>document.querySelector('.desk').clientWidth*.8 && source.clientHeight>200 && !article.offsetWidth && !divider.offsetWidth`);
  await evaluate(`source.focus();source.setSelectionRange(source.value.indexOf('初雪'),source.value.indexOf('初雪')+2)`);
  await send('Input.insertText',{text:'秋天'});
  await click('#task-split h3 a');
  await check(`article.offsetWidth && source.offsetWidth && article.querySelector('p').textContent.includes('秋天')`);
  await check(mobile ? `source.getBoundingClientRect().top>=article.getBoundingClientRect().bottom` : `source.getBoundingClientRect().left>=article.getBoundingClientRect().right`);
  async function editSeason(from,word) {
    await evaluate(`(()=>{const p=article.querySelector('p');p.focus();const at=p.textContent.indexOf('${from}');getSelection().setBaseAndExtent(p.firstChild,at,p.firstChild,at+2)})()`);
    await send('Input.insertText',{text:word});
  }
  await click('.modes [data-mode=daily]');
  await check(`article.querySelector('p').isContentEditable`);
  await click('#task-find h3 a');
  await evaluate(`document.querySelector('#practice input').select()`);
  await send('Input.insertText',{text:'春天'});
  await check(`!practice.querySelector('mark')`);
  await editSeason('秋天','春天');
  await check(`practice.querySelector('mark')?.textContent==='春天'`);
  await click('#practice button');
  await check(`article.querySelector('p').textContent.includes('初雪') && !practice.querySelector('mark')`);
  await click('#task-copy h3 a');
  await editSeason('初雪','春天');
  await check(`practice.querySelector('textarea').value===source.value && source.value.includes('山里的春天')`);
  await click('#task-reset a');
  await check(`!!practice.querySelector('.style-paper.mess')`);
  for (const type of ['keyDown','keyUp']) await send('Input.dispatchKeyEvent',{type,key:')',code:'Digit0',modifiers:11,windowsVirtualKeyCode:48});
  await check(`!!practice.querySelector('.style-paper:not(.mess)')`);
  await click('#task-command a');
  await check(`popup.open`);
  await evaluate('history.back()');
  await until('后退关闭命令面板',()=>evaluate(`!popup.open && location.hash==='#task-reset' && lesson.dataset.scene==='reset' && document.activeElement===lesson`));
  await click('#rescue');
  await check(`!document.querySelector('.style-paper.mess')`);
  await click('#task-command a');
  await send('Input.insertText',{text:'检查更新'});
  await check(`popup.querySelector('.commands button')?.textContent==='检查更新'`);
  await press('Enter');
  await check(`!popup.open && lesson.dataset.scene==='update' && location.hash==='#task-update'`);
  await click('#task-mermaid a');
  await click('#practice .row button:last-child');
  await check(`popup.open && !!popup.querySelector('svg')`);
  await evaluate('history.back()');
  await until('后退关闭大图',()=>evaluate(`!popup.open && lesson.dataset.scene==='update' && document.activeElement===lesson`));
  await evaluate('history.back()');
  await until('回到命令演练不自动弹窗',()=>evaluate(`!popup.open && lesson.dataset.scene==='command' && document.activeElement===lesson`));
  await settle();
  await click('#practice button');
  await check(`popup.open && document.activeElement===popup.querySelector('input')`);
  await send('Input.insertText',{text:'松烟'});
  assert.deepEqual(await evaluate(`[popup.querySelector('input').value,popup.querySelector('.commands button')?.textContent]`),['松烟','松烟']);
  await press('Enter');
  await check(`!popup.open && document.documentElement.dataset.skin==='dusk'`);
  await click('#palette [data-theme=porcelain]');
  await click('#task-export a');
  await check(`document.querySelector('.export-grid button').disabled`);
  await click('#practice .row button');
  await check(`!document.querySelector('.export-grid button:disabled')`);
  await noOverflow();
}
async function guide(width) {
  await go('guide/');
  await check(`document.querySelectorAll('#manual details').length===22 && !document.querySelector('#search').hidden`);
  await noOverflow();
  await check(`getComputedStyle(document.querySelector('.mist')).backgroundImage.includes('radial-gradient') && document.querySelector('main').getBoundingClientRect().width<=1120`);
  await check(`document.querySelectorAll('img[loading=lazy][decoding=async]').length===7`);
  assert.ok((await send('Page.captureScreenshot',{format:'png'})).data.length > 1000);
  await press('/');
  await check(`document.activeElement.id==='query'`);
  await send('Input.insertText',{text:'文'});
  await check(`results.querySelectorAll('a').length===8`);
  await click('#results button');
  await check(`results.querySelectorAll('a').length>8`);
  await click('#query');
  await press('Escape');
  await evaluate(`query.dispatchEvent(new CompositionEvent('compositionstart'));query.value='排版';query.dispatchEvent(new Event('input'))`);
  await check('results.hidden');
  await evaluate(`query.dispatchEvent(new CompositionEvent('compositionend'))`);
  await check('!results.hidden');
  for (const word of ['中文排版','⌘+Shift+S','图上传','WebView2','36677','cmd+option+c','图床 自动上传']) {
    await press('Escape');
    await send('Input.insertText',{text:word});
    await check(`query.value===${JSON.stringify(word)} && !!results.querySelector('mark')`);
    await noOverflow();
  }
  const intents = [['公众号图片没了','faq-7','后台重新上传'],['Ctrl+Alt+C','key-code','复制 Markdown 源码'],['cmd+option+c','key-code','代码块'],['Ctrl+Shift+S','key-strike','另存为'],['⌘+Shift+S','key-strike','删除线'],['改丢了','part-61','撤销'],['找回旧稿','part-61','草稿'],['文件被别人改了','faq-16','暂停'],['图床测试成功却上传失败','faq-17','尚未验证'],['36677','faq-17','图床账号'],['长图不清晰','faq-8','12,000'],['样书','task-epub','离线'],['大文件不能导出','faq-13','2 MB'],['CSS 写坏了','faq-12','Ctrl+Alt+Shift+0']];
  for (const [text,id,expected] of intents) {
    await press('Escape');await send('Input.insertText',{text});
    await check(`results.querySelector('a').hash==='#${id}' && results.firstChild.textContent.includes('${expected}') && results.firstChild.querySelectorAll('a').length===3`);
    if (width===1366 && id==='faq-7') await snap('05-desktop-search-oral');
  }
  console.log(width+'px 口语首条通过',intents.map(([q,id])=>q+'→'+id).join(' '));
  for (const [word,id] of [['F1','help'],['Ctrl+S','save'],['⌘+S','save'],['Ctrl+Shift+P','command']]) {
    await click('#query');
    await press('Escape');
    await send('Input.insertText',{text:word});
    await check(`results.querySelector('a').hash==='#key-${id}' && results.querySelector('mark').textContent==='${word}'`);
    await press('Enter');
    await check(`location.hash==='#key-${id}' && document.activeElement.id==='key-${id}'`);
  }
  await click('#query');
  for (const [word,id] of [['左右分屏对照','split'],['导出 EPUB 3','epub']]) {
    await press('Escape');
    await send('Input.insertText',{text:word});
    await check(`(() => {
      const link=results.querySelector('a[href="#task-${id}"]'), snippet=link.querySelector('span');
      return snippet.textContent.includes(' · ') && !/试一试|看步骤|下载 EPUB 样书/.test(snippet.textContent)
        && getComputedStyle(link).textDecorationLine==='none' && getComputedStyle(snippet).textDecorationLine==='none'
        && getComputedStyle(snippet).color===getComputedStyle(document.body).color;
    })()`);
  }
  for (const [id,words,action] of [['review',['AI 稿件审阅与批注','只读审阅','审稿','批注','词级差异'],'查看本轮差异'],['multiCard',['多页 3:4 图文卡片','多页图文','小红书卡片','自动分页'],'批量导出全部']]) {
    await click('#query');
    for (const text of words) {
      await press('Escape'); await send('Input.insertText',{text});
      await check(`results.querySelector('a').hash==='#task-${id}' && results.querySelector('.answer a:last-child').hash===document.querySelector('#task-${id} div a').hash`);
    }
    await press('Enter');
    await check(`!results.offsetWidth && document.activeElement===lesson && lesson.dataset.scene==='${id}'`);
    await click('#related a');
    await check(`document.activeElement.matches('#manual h3') && document.activeElement.textContent==='${words[0]}' && document.activeElement.nextElementSibling.nextElementSibling.innerText.includes('${action}')`);
    await noOverflow();
  }
  console.log(`${width}px 34 张功能卡，审阅与多页图文的卡片、搜索和操作步骤通过`);
  await click('#query');
  await evaluate(`for (const q of document.querySelectorAll('#manual details')) {
    query.value=q.querySelector('summary').textContent;
    query.dispatchEvent(new Event('input'));
    if (![...results.querySelectorAll('a')].some(a=>a.hash==='#'+q.id)) throw Error(q.id);
  }`);
  await press('Enter');
  await check(`location.hash==='#faq-22' && document.querySelector('#faq-22').open`);
  await check(`!document.querySelector('#manual button, #manual input[readonly]') && document.body.textContent.includes('关闭「上传后自动复制链接」')`);
  await click('[value=mac]');
  await check(`document.querySelector('[data-platform=windows]').hidden`);
  await evaluate(`category.value='focus';category.dispatchEvent(new Event('change'))`);
  await check(`document.querySelector('#key-saveAs').hidden`);
  await click('#query');
  await press('Escape');
  await send('Input.insertText',{text:'另存为'});
  await press('Enter');
  await check(`!document.querySelector('#key-saveAs').hidden && category.value===''`);
  for (const id of ['faq-1','faq-17','faq-18']) {
    await go('guide/?reload#'+id);
    await check(`document.activeElement.matches('#${id} summary') && document.querySelector('#${id}').open`);
    await press('Enter');
    await check(`!document.querySelector('#${id}').open`);
    await press('Enter');
    await check(`document.querySelector('#${id}').open`);
    if (id==='faq-1') await go('guide/');
  }
  await evaluate('scrollTo(0,document.documentElement.scrollHeight)');
  await settle();
  await check(`document.querySelector('nav a[href="#常见误解与功能边界"]').getAttribute('aria-current')==='location'`);
  await check(`document.querySelector('[value=mac]').checked && document.querySelector('#faq-18').open`);
  await click('[value=windows]');
  await click('#contents summary');
  await click('nav a:nth-child(4)');
  await settle();
  await check(`document.activeElement.id.startsWith('1-') && document.querySelector('nav [aria-current]').hash===location.hash`);
  await noOverflow();
  await check(`document.activeElement.getBoundingClientRect().top>=document.querySelector('#search').getBoundingClientRect().bottom`);
  await evaluate('history.back()');
  await ready('guide/?reload#faq-18');
  await check(`document.activeElement.closest('details')?.id==='faq-18'`);
  await evaluate('history.forward()');
  await until('前进到第一章',()=>evaluate(`document.activeElement.id.startsWith('1-')`));
  await noOverflow();
}
async function homepage(width) {
  const desktop = width===1366;
  const dir = process.env.HOME_SHOTS;
  await go('?offline');
  await noOverflow();
  await check(`!document.querySelector('#try,.guide-card,[contenteditable],canvas') && !performance.getEntriesByType('resource').some(e=>e.name.includes('/editor.js'))`);
  assert.deepEqual(await evaluate(`[...document.querySelectorAll('nav a')].map(a=>[a.textContent,a.getAttribute('href')])`),
    [['使用手册','./guide/'],['核心特性','#features'],['设计理念','#philosophy'],['下载','#download']]);
  await check(`document.querySelector('.actions .primary').textContent==='下载 Blue Editor' && document.querySelector('.actions .secondary').textContent==='在线试写与手册 →'`);
  await check(`document.querySelectorAll('.actions a[href="./guide/"],.tabs a[href="./guide/"]').length===2 && document.querySelectorAll('#palette button').length===6`);
  await check(`document.querySelectorAll('.features article').length===6 && document.querySelectorAll('.philosophy-grid article').length===4 && document.querySelectorAll('#download .package').length===4`);
  assert.deepEqual(await evaluate(`[...document.querySelectorAll('.features article a')].map(a=>a.getAttribute('href'))`),
    ['./guide/#task-review','./guide/#task-multiCard','./guide/#online','./guide/#task-epub','./guide/#task-themes','./guide/#demo-history']);
  await check(`document.querySelector('.letter table') && document.querySelector('.letter blockquote') && document.querySelector('.letter h2').textContent==='山中来信'`);
  await check(`document.querySelector('.product').getBoundingClientRect().bottom<=innerHeight`);
  if (desktop) await check(`document.querySelector('.outline').getBoundingClientRect().left>document.querySelector('.letter').getBoundingClientRect().right`);
  const colors = new Set();
  for (const [id,name,radius] of [['porcelain','青瓷',13],['dusk','松烟',9],['paper','笺纸',6],['editorial','刊物',2],['midnight','深靛',11],['obsidian','玄石',3]]) {
    await click(`#palette [data-theme=${id}]`);
    await evaluate(`Promise.all(document.getAnimations().map(a=>a.finished.catch(()=>{}))).then(()=>true)`);
    await check(`document.documentElement.dataset.skin==='${id}' && document.querySelector('#skin-name').textContent==='${name}' && document.querySelector('#palette [aria-pressed=true]').dataset.theme==='${id}'`);
    await check(`getComputedStyle(document.querySelector('.letter')).borderRadius==='${radius}px'`);
    if (id==='editorial') await check(`getComputedStyle(document.querySelector('.letter h2')).borderBottomStyle==='double'`);
    if (id==='obsidian') await check(`[...document.querySelectorAll('.product,.letter,.outline')].every(el=>getComputedStyle(el).boxShadow==='none')`);
    if (id==='dusk') await check(`getComputedStyle(document.querySelector('.letter blockquote')).color==='rgb(212, 163, 106)'`);
    colors.add(await evaluate(`getComputedStyle(document.querySelector('.letter')).backgroundColor`));
    await noOverflow();
    if (id==='porcelain') await snap(desktop?'01-home-porcelain-desktop':'04-home-porcelain-mobile-390',dir);
    if (desktop && id==='dusk') await snap('02-home-dusk-desktop',dir);
  }
  assert.equal(colors.size,6);
  await click('#palette [data-theme=porcelain]');
  await click('nav [href="#features"]');
  await ready('?offline#features');
  if (desktop) {
    await check(`document.querySelector('.legend').getBoundingClientRect().bottom<=innerHeight`);
    await snap('03-home-features-desktop',dir);
  }
  await evaluate(`Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.copied=text}}})`);
  for (const [name,command] of [['scoop','scoop install betterblueblue/blue-editor'],['brew','brew install --cask blue-editor']]) {
    await click(`.install-shortcuts [data-copy=${name}]`);
    await check(`window.copied.endsWith('${command}') && notice.textContent==='已复制安装命令'`);
  }
  await click('nav [href="#download"]');
  await ready('?offline#download');
  await check(`document.querySelector('#version').textContent!=='v99.0.0' && [...document.querySelectorAll('[data-size]')].every(el=>el.textContent.endsWith(' MiB'))`);
  await go('');
  await until('版本更新',()=>evaluate(`document.querySelector('#version').textContent==='v99.0.0'`));
  assert.deepEqual(await evaluate(`[...document.querySelectorAll('[data-size]')].map(el=>el.textContent)`),['1.25 MiB','1.25 MiB','2.25 MiB','3.25 MiB','4.25 MiB']);
  await check(`document.querySelector('time').textContent==='2026-01-01' && [...document.querySelectorAll('.package')].every(a=>a.href.startsWith('https://github.com/betterblueblue/blue-editor/releases/download/v99.0.0/'))`);
  await check(`!/^Win/.test(navigator.platform) || document.querySelector('#quick').href===document.querySelector('#windows').href`);
  await evaluate(`sessionStorage.removeItem('blue-editor:latest')`);
  await click('.secondary');
  await ready('guide/');
}
async function newLessons(width,dir) {
  const mobile = width===390;
  await go('?offline');
  for (const id of ['review','multiCard']) {
    await click(`.features a[href="./guide/#task-${id}"]`);
    await ready('guide/#task-'+id);
    await check(`lesson.dataset.scene==='${id}' && lesson.offsetWidth && document.activeElement===lesson`);
    if (id==='review') await go('?offline');
  }
  // 捕获 ClipboardItem 内的真实 PNG，避免把测试样稿写进用户的系统剪贴板。
  await evaluate(`Object.defineProperty(navigator,'clipboard',{value:{
    writeText:async value=>{window.opinions=value; if (${mobile}) throw Error('未授权')},
    write:async items=>{window.image=await items[0].getType('image/png')}
  }})`);
  const original = await evaluate('source.value');
  await click('#task-review h3 a');
  await check(`lesson.dataset.scene==='review' && !practice.querySelector('textarea,[contenteditable],[style]') && practice.textContent.includes('正文已锁定')`);
  await click('.review-bar button:nth-child(2)');
  await check(`document.activeElement===practice.querySelector('textarea')`);
  await evaluate('document.activeElement.setSelectionRange(0,0)');
  await send('Input.insertText',{text:'天刚亮。'});
  await click('.review-bar button');
  await check(`practice.querySelector('p').textContent.startsWith('天刚亮。')`);
  await click('.review-bar button:last-child');
  if (mobile) {
    const point = await evaluate(`(()=>{const s=practice.querySelector('.review-sentence');s.scrollIntoView({block:'center'});const r=s.getBoundingClientRect();return {x:r.x+8,y:r.y+r.height/2}})()`);
    await send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
    await send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    await until('触屏点句',()=>evaluate(`document.activeElement===practice.querySelector('.review-form input')`));
  } else {
    const r = await evaluate(`(()=>{const s=practice.querySelector('.review-sentence');s.scrollIntoView({block:'center'});const r=s.getBoundingClientRect();return {x:r.x+1,end:r.right-1,y:r.y+r.height/2}})()`);
    await send('Input.dispatchMouseEvent',{type:'mousePressed',x:r.x,y:r.y,button:'left',buttons:1,clickCount:1});
    await send('Input.dispatchMouseEvent',{type:'mouseMoved',x:r.end,y:r.y,button:'left',buttons:1});
    await send('Input.dispatchMouseEvent',{type:'mouseReleased',x:r.end,y:r.y,button:'left',clickCount:1});
    await check(`getSelection().toString()==='清晨的河岸很美'`);
    await click('.review-paper > .row button');
  }
  await send('Input.insertText',{text:'把「很美」换成看得见的晨光。'}); await press('Enter');
  await check(`practice.querySelector('mark')?.dataset.number==='①'`);
  await click('.review-paper > .row button:last-child');
  await send('Input.insertText',{text:'开头再简短些。'}); await press('Enter');
  await check(`practice.querySelector('mark[data-number="②"]') && practice.querySelectorAll('.review-note').length===2`);
  await click('.review-note button');
  await check(`practice.querySelector('mark.selected').textContent==='清晨的河岸很美'`);
  await click('.review-side > .row button');
  await check(`opinions===practice.querySelector('.review-preview pre').textContent && ['文件路径','清晨的渡口','原文：清晨的河岸很美','修改要求：开头再简短些。'].every(t=>opinions.includes(t)) && practice.querySelector('.review-side output').textContent.includes('${mobile?'手动复制':'已复制'}')`);
  await click('.review-side > .row button:last-child');
  await check(`practice.querySelector('.review-banner').innerText.includes('3 处变化') && practice.querySelectorAll('.review-updated').length===2`);
  await click('.review-banner button');
  await check(`practice.querySelectorAll('del').length===3 && practice.querySelectorAll('ins').length===3 && document.activeElement.querySelector('del').textContent==='很美'`);
  await click('.review-banner button:nth-of-type(3)');
  await check(`document.activeElement.querySelector('ins').textContent==='放慢脚步'`);
  await click('.review-banner button:nth-of-type(2)');
  await check(`document.activeElement===practice.querySelector('.review-change') && !practice.querySelector('[style]')`);
  await noOverflow();
  if (dir) {
    await send('Input.dispatchMouseEvent',{type:'mouseMoved',x:20,y:15});
    await evaluate(`lesson.scrollIntoView()`); await snap('09-guide-review-live',dir);
  }
  await click('.review-bar button:nth-of-type(3)');
  await check(`practice.querySelector('.review-source').offsetWidth && !/①|②|很美|开头再简短/.test(practice.querySelector('.review-source').innerText)`);
  await click('.review-bar button:nth-of-type(3)');
  await check(`practice.querySelectorAll('.review-change').length===3`);
  await click('.review-banner button:last-child');
  await check(`!practice.querySelector('del,ins') && !practice.querySelector('.review-banner').offsetWidth`);
  await click('.review-bar button:nth-of-type(3)');
  await check(`(()=>{const s=practice.querySelector('.review-source');return s.offsetWidth && s.innerText.includes('映着一弯浅金色的晨光') && !/①|②|简短|很美|<del>|<ins>/.test(s.innerText)})()`);
  await check(`practice.querySelector('.review-side > .row button:last-child').disabled`);
  await click('.review-side > .row button');
  await click('.review-side > .row button:last-child');
  await click('.review-banner button');
  await check(`practice.querySelector('del').textContent==='映着一弯浅金色的晨光' && practice.querySelector('ins').textContent==='浮着一层淡金色的晨雾'`);
  await click('.review-banner button:last-child');
  await click('.review-note button:last-child');
  await check(`practice.querySelectorAll('.review-note').length===1 && source.value===${JSON.stringify(original)}`);
  await click('#task-multiCard h3 a');
  const card = `practice.querySelector('.card-stage canvas')`;
  await check(`lesson.dataset.scene==='multiCard' && ${card}.ariaLabel.includes('山中来信') && !practice.querySelector('[style]')`);
  const size = await evaluate(`practice.querySelector('.card-pages').childElementCount`);
  async function paginate(mode) {
    await evaluate(`(()=>{const s=practice.querySelector('select');s.selectedIndex=${mode};s.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  }
  await paginate(1);
  await check(`practice.querySelector('.card-pages').childElementCount>${size}`);
  if (dir) {
    await evaluate('lesson.scrollIntoView()'); await snap('10-guide-multicard-live',dir);
  }
  await click('.card-controls input[type=checkbox]');
  await check(`!${card}.ariaLabel.includes('封面') && ${card}.ariaLabel.includes('走得慢一点')`);
  await click('.card-stage button:last-child');
  await check(`${card}.ariaLabel.includes('今天的手记')`);
  await click('.card-stage button:first-child');
  await click('.card-pages button:nth-child(3)');
  await check(`${card}.ariaLabel.includes('沿途的风景') && ${card}.ariaLabel.includes('表格，请看原稿')`);
  await click('.card-controls button'); await paginate(2);
  await check(`${card}.ariaLabel.includes('沿溪而上')`);
  await paginate(0);
  const text = await evaluate(`[...practice.querySelectorAll('.card-pages button')].map(b=>{b.click();return ${card}.ariaLabel})`);
  assert.ok(text.length>=3);
  assert.deepEqual([...text.join('\n').matchAll(/^(\d+)\./gm)].map(m=>Number(m[1])),Array.from({length:12},(_,i)=>i+1));
  await click('.card-pages button:nth-child(2)');
  const colors = new Set();
  for (const skin of ['paper','editorial','midnight','obsidian','dusk','porcelain']) {
    await click(`#palette [data-theme=${skin}]`);
    await check(`document.documentElement.dataset.skin==='${skin}' && ${card}.ariaLabel.startsWith('02 /')`);
    colors.add(await evaluate(`${card}.getContext('2d').getImageData(0,0,1,1).data.join()`));
    await check(`(()=>{const data=${card}.getContext('2d').getImageData(470,1010,430,190).data;let edges=0;
      for(let i=4;i<data.length;i+=4) if(i%1720 && Math.abs(data[i+1]-data[i-3])>3) edges++;return edges>50})()`);
  }
  assert.equal(colors.size,6);
  const before = await evaluate(`${card}.toDataURL()`);
  await click('.card-controls input[aria-label="署名"]');
  await send('Input.insertText',{text:'沿着河岸走进松林的旅人'.repeat(5)});
  assert.notEqual(await evaluate(`${card}.toDataURL()`),before);
  await click('.card-actions button');
  await until('剪贴板图片',()=>evaluate(`window.image?.type==='image/png'`));
  const bytes = await download('.card-actions .action','.png');
  assert.equal(bytes.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  assert.deepEqual([bytes.readUInt32BE(16),bytes.readUInt32BE(20)],[900,1200]);
  assert.equal(bytes.toString('base64'),await evaluate(`${card}.toDataURL().split(',')[1]`));
  assert.equal(bytes.length,await evaluate(`image.size`));
  await noOverflow();
  await click('#desktop');
  for (const id of ['review','multi-card']) {
    const selector = `#demo-${id}`;
    await evaluate(`document.querySelector('${selector}').scrollIntoView()`);
    await until('桌面图解 '+id,()=>evaluate(`document.querySelector('${selector} img').naturalWidth===900`));
    for (const i of [1,2,3,4]) {
      await click(`${selector} .row button:nth-child(${i})`);
      await check(`document.querySelector('${selector} .lens span').hidden===${i===4} && !document.querySelector('${selector} [style]')`);
      if (i!==4) await check(`document.querySelector('${selector} .lens span').offsetWidth>0`);
    }
  }
  if (dir) {
    await until('提示消失',()=>evaluate(`!notice.textContent`));
    await evaluate(`desktop.scrollIntoView()`); await snap('11-guide-desktop-figures',dir);
  }
  await noOverflow();
  console.log(`${width}px 审稿批注、复制意见、改稿差异、源码、多页卡片、六套底纹、PNG 下载与实景图解通过`);
}
async function scenes() {
  await go('?offline');
  await send('Page.navigate',{url:base+'#try=//invalid.test'});
  await ready('guide/');
  await go('?offline');
  await evaluate(`location.hash='try'`);
  await ready('guide/');
  for (const [scene,mode] of Object.entries({'cn-fix':'daily',split:'split',themes:'daily',wechat:'wechat',quote:'card'})) {
    // 既检查直接打开的旧书签，也检查已在首页时改变地址片段。
    if (scene==='themes' || scene==='quote') {
      await go('?offline');
      await evaluate(`location.hash='try=${scene}'`);
    } else await send('Page.navigate',{url:base+'#try='+scene});
    await ready('guide/#task-'+scene);
    await check(`document.querySelector('#try').dataset.mode==='${mode}'`);
    await noOverflow();
    if (scene==='cn-fix') {
      const original = await evaluate('source.value');
      await click('#typeset');
      await check(`source.value.includes('今天走了 6 公里，拍了 32 张照片')`);
      await click('#typeset');
      assert.equal(await evaluate('source.value'),original);
    } else if (scene==='split') {
      await click('#source');
      await send('Input.insertText',{text:'我的草稿'});
      await check(`article.textContent.includes('我的草稿')`);
      for (const [from,to] of [['source','article'],['article','source']]) {
        await evaluate(`${from}.scrollTop=${from}===article?0:100000`);
        await settle();
        await check(`${to}===article ? article.scrollTop>0 : source.scrollTop<=1`);
      }
      if (await evaluate('innerWidth<600')) {
        await check('!divider.offsetWidth');
        await noOverflow();
        continue;
      }
      await check('divider.offsetWidth>0');
      const point = await evaluate(`(() => {const r=divider.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+20}})()`);
      await send('Input.dispatchMouseEvent',{type:'mouseMoved',...point});
      await send('Input.dispatchMouseEvent',{type:'mousePressed',...point,button:'left',buttons:1,clickCount:1});
      await send('Input.dispatchMouseEvent',{type:'mouseMoved',x:point.x-10,y:point.y,button:'left',buttons:1});
      await send('Input.dispatchMouseEvent',{type:'mouseMoved',x:1,y:point.y,button:'left',buttons:1});
      await settle();
      await send('Input.dispatchMouseEvent',{type:'mouseReleased',x:1,y:point.y,button:'left',clickCount:1});
      await check(`divider.getAttribute('aria-valuenow')==='28'`);
      await evaluate('divider.focus()');
      for (const [key,ratio] of [['End',72],['Home',28],['Enter',50]]) {
        await press(key);
        await check(`divider.getAttribute('aria-valuenow')==='${ratio}'`);
      }
      await click('#task-themes h3 a');
      await check(`source.value.includes('我的草稿')`);
    } else if (scene==='themes') {
      for (const id of ['paper','editorial','midnight','obsidian','dusk','porcelain']) {
        await click(`#swatches [data-theme=${id}]`);
        await check(`document.querySelectorAll('[data-theme=${id}][aria-pressed=true]').length===2 && document.documentElement.dataset.skin==='${id}'`);
      }
    } else if (scene==='wechat') {
      await check(`innerWidth<600 || document.querySelector('#preview').getBoundingClientRect().width===375`);
      await click('#preview sup button');
      await check(`!document.querySelector('#preview a') && document.querySelector('#preview ol').textContent.includes('iplant.cn') && document.querySelector('#preview').scrollTop>0`);
    } else {
      await click('#example');
      await check(`document.querySelector('canvas').getAttribute('aria-label').includes('走得慢一点')`);
      await click('.modes [data-mode=daily]');
      await press('F11');
      await check(`document.querySelector('#try').dataset.mode==='immersive'`);
      await press('Escape');
      await check(`document.querySelector('#try').dataset.mode==='daily'`);
      await click('.modes [data-mode=card]');
      await check(`document.querySelector('#try').dataset.mode==='card' && document.querySelector('#save').offsetWidth`);
      await click('#palette [data-theme=paper]');
      await check(`document.querySelector('canvas').getAttribute('aria-label').includes('走得慢一点')`);
      await click('#palette [data-theme=porcelain]');
      await settle();
      const png = await download('#save','.png');
      assert.equal(png.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
      assert.deepEqual([png.readUInt32BE(16),png.readUInt32BE(20)],[720,600]);
    }
    await noOverflow();
  }
}
try {
  await launch();
  for (const width of [1366,390]) {
    await viewport(width,width===1366?820:844);
    await homepage(width);
    await workshop(width);
    await guide(width);
    await newLessons(width);
    await scenes();
    console.log(`${width}px 首页双入口、六套皮肤、下载更新、#try 与五个场景跳转、手册搜索及演练通过`);
  }
  assert.equal(requests.filter(path=>path.endsWith('.epub')).length,2);
  if (process.env.GUIDE_LIVE_SHOTS) {
    await viewport(1440,900);
    await newLessons(1440,process.env.GUIDE_LIVE_SHOTS);
  }
  await viewport(320,844);
  await go('guide/?small');
  await noOverflow();
  await check(`document.querySelector('.modes').scrollWidth<=document.querySelector('.modes').clientWidth`);
  await evaluate(`(async()=>{
    for(const link of document.querySelectorAll('.shelf h3 a')) {
      link.click(); await new Promise(r=>requestAnimationFrame(r));
      if(popup.open) popup.close();
      const root=document.documentElement;
      if (root.scrollWidth>root.clientWidth || location.pathname!=='/blue-editor/guide/') throw Error(link.hash);
    }
  })()`);
  await go('guide/#faq-17');
  await noOverflow();
  await viewport(320,844,2);
  await check('visualViewport.scale===2');
  for (const id of ['review','multiCard']) {
    await evaluate(`document.querySelector('#task-${id} h3 a').click()`);
    await check(`lesson.dataset.scene==='${id}' && practice.scrollWidth<=practice.clientWidth`);
    await noOverflow();
  }
  await noOverflow();
  await evaluate(`sessionStorage.removeItem('blue-editor:latest')`);
  await go('?offline');
  await check(`document.querySelector('#version').textContent!=='v99.0.0'`);
  await noOverflow();
  await send('Emulation.setScriptExecutionDisabled',{value:true});
  await send('Page.navigate',{url:base+'guide/'});
  await until('无脚本页面', () => evaluate(`location.href.endsWith('/guide/') && document.readyState==='complete'`).catch(()=>false));
  await check(`document.querySelector('#search').hidden && document.querySelectorAll('#manual details').length===22`);
  await check(`Array.from(document.querySelectorAll('.shelf article')).every(card=>{
    const link=card.querySelector(':scope > div a');
    return link.offsetWidth && document.getElementById(decodeURIComponent(link.hash.slice(1))) && (!card.querySelector('p') || card.querySelector('p').offsetWidth);
  })`);
  await click('#task-epub h3 a');
  await check(`location.hash==='#task-epub' && document.querySelector('#task-epub a[download]').offsetWidth`);
  const sample = await download('#task-epub a[download]','.epub');
  assert.equal(createHash('sha256').update(sample).digest('hex'),JSON.parse(readFileSync('docs/guide-sample.json')).sha256);
  await click('#task-source div a');
  await check(`location.hash===document.querySelector('#task-source div a').hash && document.querySelector('#manual :target').offsetWidth`);
  await click('#faq-17 summary');
  await check(`document.querySelector('#faq-17').open`);
  assert.deepEqual(errors,[]);
  console.log('320px、200% 缩放、断网回退与无脚本阅读通过，未发现页面报错或横向溢出');
} finally {
  if (socket?.readyState===1) {
    await send('Browser.close').catch(()=>{});
    socket.close();
  }
  if (child && child.exitCode===null) {
    await Promise.race([once(child,'exit'),wait(2000,undefined,{ref:false})]);
    if (child.exitCode===null) child.kill();
  }
  server.close();
  rmSync(profile,{recursive:true,force:true,maxRetries:8,retryDelay:200});
}
