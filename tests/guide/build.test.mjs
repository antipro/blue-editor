import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import MarkdownIt from 'markdown-it';
import { JSDOM } from 'jsdom';
import { buildGuide, imageSize, parseGuide, run, validatePage, verifySample } from '../../scripts/build-website-guide.mjs';

const read = file => readFileSync(file,'utf8');
const source = read('docs/USER_GUIDE.md');
const sample = JSON.parse(read('docs/guide-sample.json'));
const version = JSON.parse(read('package.json')).version;
const sizes = Object.fromEntries(['review','multi-card','picgo','refresh','history','pdf','long-image'].map(id => [id,imageSize(readFileSync(`website/guide/assets/${id}.webp`),id)]));
const data = { source, version, tauriVersion: version, sample, sizes };
const html = buildGuide(data);
import { HELP_GROUPS, SHORTCUTS } from '../../src/ui/helpCatalog.ts';
import { excerpts } from '../../scripts/guide-page.mjs';
const home = read('website/index.html');

test('四组功能、双端按键、样书与公式都在 HTML 中',()=>{
  const doc = new JSDOM(html).window.document;
  const ids = (selector,attr)=>[...doc.querySelectorAll(selector)].map(el=>el.getAttribute(attr));
  assert.deepEqual(ids('[data-card]','data-card'),Object.values(HELP_GROUPS).flat().map(card=>card.id));
  assert.equal(doc.querySelectorAll('[data-card]').length,34);
  assert.equal(doc.querySelector('#online').textContent,'全部功能 · 共 34 项');
  assert.equal(doc.querySelector('#manual').previousElementSibling.textContent,`完整手册 · v${version}`);
  assert.equal(doc.querySelectorAll('.shelf').length,4);
  assert.deepEqual(ids('tr[data-group]','id'),Object.keys(SHORTCUTS).map(key=>'key-'+key));
  for (const name of ['windows','mac']) assert.equal(doc.querySelectorAll(`td[data-platform=${name}]`).length,Object.keys(SHORTCUTS).length);
  assert.equal(doc.querySelectorAll('math').length,4);
  assert.equal(doc.querySelectorAll('#book section').length,3);
  assert.match(doc.querySelector('#book').textContent,/石桥边/);
  assert.throws(()=>excerpts(Buffer.alloc(128)));
  assert.doesNotMatch(html,/unsafe-inline|unsafe-eval|\.\.\/#try=|\u6587\u623f/);
  for (const file of ['website/editor.js','website/skin.js','website/guide/guide.js','website/guide/practice.js']) assert.doesNotMatch(read(file),/innerHTML|eval\(|fetch\(/);
});

test('拒绝越权脚本、未知资源、危险 SVG 和内联样式',()=>{
  for (const [from,to] of [['../skin.js','../app.js'],['type="module"','defer'],['../themes.css','../app.js'],['url(#grain)','url(https://bad.test)'],['<main>','<main style="display:none">'],['./assets/history.webp','./assets/unknown.webp'],['./guide.js','../editor.js']]) {
    assert.throws(()=>validatePage(html.replace(from,to),home,sample));
  }
});

test('首页皮肤文案与手册检索别名', () => {
  assert.match(home, /6 套浅深主题皮肤/);
  assert.doesNotMatch(home, /6 套[^<\s]{2}风皮肤/);
  assert.match(html, /data-search-alias="左右分屏对照" id="task-split"/);
});

test('首页和功能卡直达审稿与图文演练，保留文字步骤和桌面图解', () => {
  const doc = new JSDOM(html).window.document;
  const landing = new JSDOM(home).window.document;
  for (const [key,alias,action] of [['review','只读审阅','查看本轮差异'],['multiCard','多页图文卡片','批量导出全部']]) {
    const card = doc.querySelector(`[data-card="${key}"]`);
    assert.equal(card.querySelector('h3 a').hash,`#task-${key}`);
    assert.ok(card.hasAttribute('data-search') && card.dataset.searchAlias.includes(alias));
    const href = card.querySelector(':scope > div a').getAttribute('href');
    const section = doc.getElementById(href.slice(1));
    assert.ok(section.matches('#manual h3[data-search]'));
    assert.equal(section.textContent,card.querySelector('h3').textContent);
    assert.ok(section.dataset.searchAlias.includes(alias));
    assert.ok(section.nextElementSibling.nextElementSibling.textContent.includes(action));
    assert.equal(card.querySelector(':scope > div a').textContent,'看完整文字步骤');
    const figure = key==='review' ? key : 'multi-card';
    assert.equal(card.querySelector(':scope > div a:last-child').hash,`#demo-${figure}`);
    assert.equal(doc.querySelector(`#demo-${figure} > a`).hash,`#task-${key}`);
    assert.ok(doc.querySelector(`nav a[href="${href}"]`));
    const entry = landing.querySelector(`.features a[href="./guide/#task-${key}"]`);
    assert.equal(entry.textContent,key==='review' ? '在线试试审稿 →' : '在线做套卡片 →');
  }
  assert.match(doc.getElementById('part-61').textContent,/找回旧稿/);
});

test('首页的三个手册入口和六个功能链接缺失、错链都应被拒绝', () => {
  validatePage(html,home,sample);
  for (const target of ['', '#task-review', '#task-multiCard', '#online', '#task-epub', '#task-themes', '#demo-history']) {
    const bad = home.replace(`href="./guide/${target}"`, 'href="./guide/#task-split"');
    assert.throws(() => validatePage(html,bad,sample), /首页手册入口错误/);
  }
  assert.doesNotMatch(home,/unsafe-inline|unsafe-eval|\u6587\u623f/);
  assert.ok(home.includes("default-src 'self'; connect-src https://api.github.com; object-src 'none'; base-uri 'none'; form-action 'none'; require-trusted-types-for 'script'"));
});

test('离线同步首页版本、日期、四个包和全部 MiB 标注', () => {
  const dir = mkdtempSync(join(tmpdir(),'blue-home-'));
  try {
    const page = join(dir,'index.html'), fixture = join(dir,'release.json');
    const repo = 'betterblueblue/blue-editor';
    const names = {
      windows:'Blue-Editor_99.0.0_x64-setup.exe', portable:'Blue-Editor-99.0.0-portable.exe',
      silicon:'Blue-Editor_99.0.0_aarch64.dmg', intel:'Blue-Editor_99.0.0_x64.dmg',
    };
    const assets = Object.values(names).map((name,i) => ({
      name, size: (i+1.25)*1048576, state: 'uploaded',
      browser_download_url:`https://github.com/${repo}/releases/download/v99.0.0/${name}`,
    }));
    writeFileSync(page,home);
    writeFileSync(fixture,JSON.stringify({tag_name:'v99.0.0',published_at:'2031-03-04T00:00:00Z',draft:false,prerelease:false,assets}));
    const output = execFileSync(process.execPath,['.github/scripts/sync-website-release.mjs','--repo',repo,'--fixture',fixture,'--html',page],{encoding:'utf8'});
    assert.match(output,/同步到 v99\.0\.0/);
    const doc = new JSDOM(read(page)).window.document;
    assert.equal(doc.querySelector('#version').textContent,'v99.0.0');
    assert.equal(doc.querySelector('time').textContent,'2031-03-04');
    assert.equal(doc.querySelectorAll('[data-size]').length,5);
    for (const [i,id] of Object.keys(names).entries()) {
      assert.equal(doc.getElementById(id).href,assets[i].browser_download_url);
      const labels = doc.querySelectorAll(`[data-size="${id}"]`);
      assert.equal(labels.length,id==='windows' ? 2 : 1);
      for (const label of labels) assert.equal(label.textContent,`${i+1}.25 MiB`);
    }
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('可重复生成，换行和平台不影响内容', () => {
  // Windows 检出的原稿可能已有 CRLF，避免把它再转换成 CRCRLF。
  const crlf = text => text.replace(/\r?\n/g, '\r\n');
  assert.equal(html, buildGuide({ ...data, source: crlf(source) }));
  assert.equal(html, buildGuide({ ...data, home: crlf(home) }));
  assert.equal(html, read('website/guide/index.html'));
  assert.match(html, /关闭「上传后自动复制链接」/);
  assert.ok(!html.includes('\r'));
  assert.throws(() => buildGuide({ ...data, tauriVersion: '0' }), /版本/);
});

test('目录、问答、代码和列表完整，自动接纳新增问题', () => {
  const result = parseGuide(source);
  assert.equal(result.refs.length, 22);
  assert.equal(new Set(result.refs.map(([id]) => id)).size, 15);
  const doc = new JSDOM(html).window.document;
  for (const [selector,count] of [['h2',8],['h3',7],['details',22],['#faq-17 ol li',5],['#faq-5 summary code',1]]) {
    assert.equal(doc.querySelectorAll('#manual '+selector).length,count,selector);
  }
  assert.ok(doc.querySelector('#faq-22').textContent.includes(source.trim().slice(-15)));
  for (const n of [8,17]) assert.ok(doc.querySelector(`#manual a[href="#faq-${n}"]`));
  assert.match(parseGuide(source+'\n\n**23. 新问题？**\n\n新回答。').html,/id="faq-23"/);
  for (const broken of [source.replace('**16.','**18.'), source.replace('## 1.', '## 9.'),source.replace('#设置与数据','#无效'),source+'\n\n**23. 空问题？**']) assert.throws(() => parseGuide(broken));
});

test('示例按文字显示，拒绝不可信目标、脚本、样书和错误的验收记录', () => {
  const raw = '<img src=x onerror="alert(1)">';
  const example = buildGuide({ ...data, source: source + '\n\n' + raw + '字'.repeat(5000) });
  assert.ok(!example.includes(raw));
  validatePage(example,home,sample);
  for (const link of ['//bad.test','http://bad.test','#%EE','https://bad.test/%5c']) assert.throws(() => parseGuide(source+`\n\n[测试](${link})`));
  for (const extra of ['<script>alert(1)</script>','<p onclick="alert(1)">','<a href="javascript:x">']) assert.throws(() => validatePage(html+extra,home,sample));
  const bytes = readFileSync(`website/guide/assets/${sample.filename}`);
  verifySample(sample,bytes);
  assert.throws(() => verifySample({ ...sample, epubcheck:{...sample.epubcheck, warning:1} },bytes));
  bytes[0] ^= 1;
  assert.throws(() => verifySample(sample,bytes));
});

test('两张新增桌面实景图都是 900px 静态 WebP，严格小于 80 KiB',()=>{
  const doc = new JSDOM(html).window.document;
  for (const id of ['review','multi-card']) {
    const image = doc.querySelector(`#demo-${id} img`);
    assert.equal(image.dataset.src,`./assets/${id}.webp`);
    assert.deepEqual([image.width,image.height],[900,540]);
    const bytes = readFileSync(`website/guide/assets/${id}.webp`);
    assert.ok(bytes.length<80*1024);
    assert.deepEqual(imageSize(bytes,id),{width:900,height:540});
    const limit = Buffer.alloc(80*1024); bytes.copy(limit);
    assert.throws(()=>imageSize(limit,id),/图解超限/);
  }
});

test('图解尺寸、预算与原文逐段核对', () => {
  for (const {width,height} of Object.values(sizes)) assert.ok(width>=720 && width<=960 && height>0);
  assert.throws(() => imageSize(Buffer.alloc(81921),'超限'));
  const original = new JSDOM(new MarkdownIt().render(source)).window.document.body;
  const toc = original.querySelector('h2');
  toc.nextElementSibling.remove();
  toc.remove();
  original.querySelector('h1').remove();
  original.querySelector('p').remove();
  const manual = new JSDOM(html).window.document.querySelector('#manual');
  const blocks = node => [...node.querySelectorAll('h2,h3,p,li,summary,pre')].map(block => block.textContent.trim());
  const expected = blocks(original);
  assert.deepEqual(blocks(manual),expected);
});

test('校验过期和缺失文件时只读', () => {
  const dir = mkdtempSync('.guide-test-');
  try {
    for (const file of ['package.json','docs/guide-sample.json','docs/USER_GUIDE.md','src-tauri/tauri.conf.json','website']) cpSync(file,`${dir}/${file}`,{recursive:true});
    const output = `${dir}/website/guide/index.html`;
    writeFileSync(output,'过期');
    assert.throws(() => run(true,dir),/过期/);
    assert.equal(read(output),'过期');
    rmSync(output);
    assert.throws(() => run(true,dir),/缺失/);
    assert.throws(() => read(output),/ENOENT/);
    run(false,dir);
    assert.equal(read(output),html);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
