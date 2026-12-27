import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import MarkdownIt from 'markdown-it';
import { JSDOM } from 'jsdom';
import { catalog, excerpts, workshop } from './guide-page.mjs';
import { SHORTCUTS, formatShortcut } from '../src/ui/helpCatalog.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const csp = "default-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; require-trusted-types-for 'script'";
const md = new MarkdownIt({ html: false, linkify: false, typographer: false });
const esc = md.utils.escapeHtml;
const requireValid = (ok, message) => { if (!ok) throw new Error(message); };
const groups = { write: '写作与编辑', focus: '专注与排版', publish: '发布与导出', efficiency: '效率、文件与自定义' };
const desktopSteps = {
  review: { id: 'ai-稿件审阅与批注', label: '查看审稿步骤', alias: 'AI 审稿 AI 稿件审阅批注 Agent 只读审阅 词级差异' },
  multiCard: { id: '多页-34-图文卡片', label: '查看卡片制作步骤', alias: '多页图文卡片 自动分页 批量导出 PNG 小红书' },
};
const tools = [['online', '全部功能'], ['desktop', '桌面实景图解'], ['shortcuts', '快捷键速查']];
const figures = [
  ['picgo', '本机图床自动上传', '先启动 PicGo 或 PicList，在设置 → 写作与文件 → 图片保存中测试连接。连接成功只表示本机服务有响应。', 'faq-17'],
  ['refresh', '文件变动后自动刷新', '目录新增文件会自动显示。外部修改文稿时，已保存的文稿会自动刷新，有未保存的修改则暂停自动保存，先比较两份稿件。', 'faq-16'],
  ['history', '找回旧稿', '在底栏打开时光机，选一个快照。对照「− 旧稿」与「＋ 当前稿」，确认后恢复。', 7],
  ['pdf', '保存 A4 PDF', 'Windows 导出不带页眉页脚。macOS 在系统打印面板取消页眉页脚，再选 PDF → 存储为 PDF。', 'faq-10'],
  ['long-image', '保存整篇长图', '选桌面版或手机版宽度，预览后保存 PNG。整篇长图过高时会降低倍数，金句卡固定为 2×。', 'faq-8'],
];

export function verifySample(sample, bytes) {
  const report = sample.epubcheck;
  requireValid(sample.filename === `mountain-letter-v${sample.version}.epub` && /^\d+\.\d+\.\d+$/.test(sample.version)
    && sample.method && sample.review && report?.version === '5.2.1' && ['fatal','error','warning'].every(k => report[k] === 0), '样书验收记录不完整');
  requireValid(bytes.length === sample.bytes && createHash('sha256').update(bytes).digest('hex') === sample.sha256, '样书字节数或 SHA-256 不符');
}

function fragment(href) {
  const decoded = decodeURIComponent(href);
  requireValid(!/[\\\x00-\x20]/.test(decoded), `无效链接 ${href}`);
  if (href.startsWith('#')) return decoded.slice(1);
  requireValid(/^https:\/\/[^/]/i.test(href) && new URL(href).protocol === 'https:', `禁止链接 ${href}`);
}

// 只处理手册用到的 Markdown 结构。每块保留源行，便于指出损坏的目录或问答。
export function parseGuide(source) {
  const tokens = md.parse(source.replace(/\r\n?/g, '\n'), {});
  const blocks = [], headings = [], refs = [];
  let block;
  for (const token of tokens) {
    if (token.level === 0 && token.map) {
      block = { line: token.map[0] + 1, tokens: [], refs: [], type: token.type, tag: token.tag };
      blocks.push(block);
    }
    const check = (ok, why) => requireValid(ok, `手册第 ${block.line} 行：${why}`);
    check(/^(inline|fence|(?:heading|paragraph|bullet_list|ordered_list|list_item)_(open|close))$/.test(token.type), token.type);
    block.tokens.push(token);
    if (token.type !== 'inline') continue;
    const children = token.children.filter(t => t.type !== 'text' || t.content);
    const text = children.map(t => t.content).join('');
    block.text = text;
    for (const [i, t] of children.entries()) {
      check(/^(text|softbreak|code_inline|strong_open|strong_close|link_open|link_close)$/.test(t.type), t.type);
      if (t.type !== 'link_open') continue;
      let id;
      try { id = fragment(t.attrGet('href')); } catch (error) { check(false, error.message); }
      if (id !== undefined) {
        refs.push([id, block.line]);
        block.refs.push(id);
        const q = children[i + 1]?.content.match(/^(?:第 8 章)?第 (\d+) 问$/);
        t.attrSet('href', '#' + (q ? `faq-${q[1]}` : id));
      }
    }
    if (block.type === 'heading_open') {
      check(/^h[123]$/.test(block.tag), '不支持的标题');
      block.id = text.toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').trim().replace(/\s+/g, '-');
      check(block.id && !headings.some(h => h.id === block.id), '标题重复或为空');
      headings.push(block);
    }
    if (block.type === 'paragraph_open' && children[0]?.type === 'strong_open' && children.at(-1)?.type === 'strong_close') {
      block.number = text.match(/^(\d+)\.\s+/)?.[1];
    }
  }
  const [title, toc, ...sections] = headings;
  const list = blocks[blocks.indexOf(toc) + 1];
  const chapters = sections.filter(h => h.tag === 'h2');
  const expected = 13 + Object.keys(desktopSteps).length;
  requireValid(title?.tag === 'h1' && toc?.text === '目录' && list?.refs.length === expected && sections.length === expected && chapters.length === 8, `手册目录应有 ${expected} 项`);
  sections.forEach(({ id, line }, i) => requireValid(id === list.refs[i], `手册第 ${line} 行：标题与目录不符`));
  chapters.forEach(({ id, line }, i) => requireValid(id.startsWith(`${i+1}-`), `手册第 ${line} 行：章节编号错误`));
  const subsections = sections.slice(0, sections.indexOf(chapters[7])).filter(h => h.tag === 'h3');
  requireValid(subsections.length === Object.keys(desktopSteps).length && Object.values(desktopSteps).every(step => subsections.some(h => h.id === step.id)), '手册缺少桌面操作步骤');
  for (const [id, line] of refs) requireValid(list.refs.includes(id), `手册第 ${line} 行：链接不存在 #${id}`);
  let html = '', faq = false, group = false, count = 0, answers = 0, active = false, inGroup = 0, part = 0;
  // 新小节单独编号，保留原有段落书签和「找回旧稿」的 part-61。
  let stepName, stepPart;
  const nextPart = () => stepName ? `${stepName}-${++stepPart}` : `part-${++part}`;
  function closeQuestion(line) {
    if (!active) return;
    requireValid(answers, `第 ${line} 行前的问题缺少答案`);
    html += '</details>\n';
    active = false;
  }
  for (const item of blocks.slice(2)) {
    if (item === toc || item === list) continue;
    const { id, tag, text, line, number } = item;
    if (id) {
      closeQuestion(line);
      if (group) requireValid(inGroup, `手册第 ${line} 行前的分组为空`);
      faq ||= item === chapters[7];
      group = faq && tag === 'h3';
      inGroup = 0;
      stepName = Object.keys(desktopSteps).find(key => desktopSteps[key].id === id);
      stepPart = 0;
      const alias = stepName ? ` data-search-alias="${esc(desktopSteps[stepName].alias)}"` : '';
      html += `<${tag} id="${id}" data-search${alias} tabindex="-1">${esc(text)}</${tag}>\n`;
      continue;
    }
    if (faq) {
      requireValid(group, `手册第 ${line} 行缺少问答分组`);
      if (number) {
        closeQuestion(line);
        requireValid(Number(number) === ++count, `手册第 ${line} 行问题编号不连续`);
        active = true;
        answers = 0;
        inGroup++;
        html += `<details data-search id="faq-${count}"><summary>${md.renderer.renderInline(item.tokens[1].children, md.options, {})}</summary>\n`;
        continue;
      }
      requireValid(active && !(tag === 'p' && /^\d+[.、]/.test(text)), `手册第 ${line} 行问题格式错误`);
      answers++;
    }
    if (item.type === 'fence') {
      html += `<pre tabindex="0" aria-label="代码示例"${faq ? '' : ` id="${nextPart()}" data-search`}><code>${esc(item.tokens[0].content)}</code></pre>\n`;
    } else {
      if (!faq) for (const token of item.tokens) {
        if (token.type === 'list_item_open' || (token.type === 'paragraph_open' && !token.level)) {
          token.attrSet('data-search', '');
          token.attrSet('id', nextPart());
        }
      }
      html += md.renderer.render(item.tokens, md.options, {});
    }
  }
  closeQuestion('末尾');
  requireValid(inGroup && count >= 22, '手册问答缺失');
  return { html, sections, chapters, refs, count };
}

// 读取 WebP 的画布尺寸，替换图解时同步输出真实宽高。
export function imageSize(data, file) {
  requireValid(data.length <= 81920 && data.toString('ascii',0,4) === 'RIFF' && data.toString('ascii',8,12) === 'WEBP', `图解超限或格式错误 ${file}`);
  const format = data.toString('ascii',12,16);
  let width, height;
  if (format === 'VP8X') {
    requireValid(!(data[20] & 0x0e), `请清除图解元数据或动画 ${file}`);
    width = data.readUIntLE(24,3)+1;
    height = data.readUIntLE(27,3)+1;
  } else if (format === 'VP8L' && data[20] === 0x2f) {
    const size = data.readUInt32LE(21);
    width = (size & 0x3fff)+1;
    height = ((size >>> 14) & 0x3fff)+1;
  } else if (format === 'VP8 ') {
    width = data.readUInt16LE(26) & 0x3fff;
    height = data.readUInt16LE(28) & 0x3fff;
  }
  requireValid(width >= 720 && width <= 960 && height > 0, `图解尺寸错误 ${file}`);
  return { width, height };
}

// 桌面专用功能直接打开手册步骤，避免误入网页试写台的默认编辑模式。
function renderCatalog(options) {
  const fragment = JSDOM.fragment(catalog(options));
  const container = fragment.ownerDocument.createElement('div');
  container.append(fragment);
  const count = container.querySelectorAll('[data-card]').length;
  container.querySelector('#online small').textContent = `· 共 ${count} 项`;
  for (const [key, {id, label: action}] of Object.entries(desktopSteps)) {
    const card = container.querySelector(`[data-card="${key}"]`);
    requireValid(card, `缺少功能卡 ${key}`);
    // 由小节标题负责检索，功能列表、命令面板和无脚本入口共用同一地址。
    card.removeAttribute('data-search');
    card.removeAttribute('data-search-alias');
    for (const link of card.querySelectorAll('a')) link.setAttribute('href', `#${id}`);
    const link = card.querySelector('h3 a');
    const label = fragment.ownerDocument.createElement('strong');
    label.textContent = link.textContent;
    link.replaceChildren(label);
    card.querySelector(':scope > div a').textContent = action;
  }
  return container.innerHTML;
}

function renderTools(sections, sizes) {
  const chapter = n => sections[n - 1].id;
  const desktop = figures.map(([id, title, desc, target]) => `<article data-search id="demo-${id}"><h3>${title}</h3>
<img data-src="./assets/${id}.webp" width="${sizes[id].width}" height="${sizes[id].height}" loading="lazy" decoding="async" alt="${title}操作示意"><noscript><a href="./assets/${id}.webp">查看原图</a></noscript><p>${desc}</p>
<a href="#${typeof target === 'number' ? chapter(target) : target}">看步骤</a>${id === 'refresh' ? ` <a href="#${chapter(2)}">查看文件目录</a>` : ''}</article>`);
  const rows = Object.entries(SHORTCUTS).map(([id, key]) => {
    const cell = platform => `<td data-platform="${platform}">${formatShortcut(id, platform).split(' / ').map(value => `<kbd>${esc(value)}</kbd>`).join(' / ')}</td>`;
    return `<tr id="key-${id}" data-search data-group="${key.group}"><th scope="row">${esc(key.label)} <small>${esc(key.scope)}</small></th>${cell('windows')}${cell('mac')}</tr>`;
  });
  return `<details class="volume"><summary id="desktop">桌面实景图解</summary><div class="grid">${desktop.join('\n')}</div></details>
<details class="volume" open><summary id="shortcuts">快捷键速查</summary>
<div id="filters" hidden><fieldset><legend>系统</legend><label><input name="platform" type="radio" value="windows">Windows</label> <label><input name="platform" type="radio" value="mac">macOS</label></fieldset>
<label>分类 <select id="category"><option value="">全部</option>${Object.entries(groups).map(([k,v]) => `<option value="${k}">${v}</option>`).join('')}</select></label></div>
<div class="scroll" tabindex="0" role="region" aria-label="快捷键表格"><table><caption>按操作查快捷键</caption><thead><tr><th scope="col">操作与生效位置</th><th scope="col" data-platform="windows">Windows</th><th scope="col" data-platform="mac">macOS</th></tr></thead><tbody>${rows.join('\n')}</tbody></table></div></details>`;
}

export function buildGuide({ source, version, tauriVersion, sample, sizes, home = readFileSync(resolve(root,'website/index.html'),'utf8'), bytes = readFileSync(resolve(root,'website/guide/assets',sample.filename)) }) {
  const versions = [...source.matchAll(/^适用于 Blue Editor v(\d+\.\d+\.\d+)\r?$/gm)];
  requireValid(versions.length === 1 && versions[0][1] === version && tauriVersion === version, '手册、应用与 package.json 版本不一致');
  const { html, sections, chapters } = parseGuide(source);
  verifySample(sample,bytes);
  const pages = excerpts(bytes);
  const chapter = n => chapters[n-1].id;
  const { mist, desk, icon } = workshop(home.replace(/\r\n?/g, '\n'),chapter);
  const nav = [...tools, ...sections.map(h => [h.id, h.text])].map(([id,title]) => `<a href="#${id}">${esc(title)}</a>`).join('\n');
  return `<!doctype html>
<!-- 由 docs/USER_GUIDE.md 和 src/ui/helpCatalog.ts 生成，请运行 npm run guide:build 更新。 -->
<html lang="zh-CN" data-skin="porcelain"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>使用手册 · Blue Editor</title><script src="../skin.js"></script><link rel="icon" href="../assets/app-icon.svg"><link rel="stylesheet" href="../themes.css"><link rel="stylesheet" href="../styles.css"><link rel="stylesheet" href="./guide.css"><script type="module" src="./guide.js"></script></head>
<body id="top"><a class="skip" href="#manual">跳到正文</a>${mist}
<header class="mast"><a class="brand" href="#top"><img src="../assets/app-icon.svg" alt="Blue Editor" width="36" height="36">使用手册</a>
<search id="search" hidden><label for="query">搜索手册</label><input id="query" type="search" placeholder="搜问题、功能或快捷键" autocomplete="off"><kbd>/</kbd><span role="status"></span><div id="results" hidden></div></search>
<details id="contents"><summary>完整目录</summary><nav aria-label="使用手册目录">${nav}<a href="../">返回官网</a><a href="../#download">下载桌面版</a></nav></details>
<a href="../">返回官网</a><a href="../#download">${icon('down')}下载</a><div id="palette" role="group" aria-label="切换皮肤"></div></header>
<main><div class="intro"><h1>改一句话，试试 <i>Blue Editor</i>。</h1><p>把秋天换成初雪试试</p></div>${desk}
<noscript>可用浏览器的页内查找搜索手册。</noscript>
${renderCatalog({groups,chapter,pages,sample,esc})}
${renderTools(chapters,sizes)}
<details class="volume" open><summary>完整手册 · v${version}</summary><section id="manual" tabindex="-1">${html}</section></details></main>
<div id="notice" role="status"></div><dialog id="popup" aria-labelledby="popup-title" closedby="any"><button id="close">关闭</button><h1 id="popup-title"></h1><div id="modal-body"></div></dialog></body></html>
`;
}

export function validatePage(html, home, sample) {
  const { document } = new JSDOM(html).window;
  const landing = new JSDOM(home).window.document;
  const links = ['../assets/app-icon.svg','../themes.css','../styles.css','./guide.css'];
  const images = ['../assets/app-icon.svg',...figures.map(([id]) => `./assets/${id}.webp`)];
  const files = [...new Set([...links,...images,'../skin.js','../editor.js','./guide.js','./practice.js',`./assets/${sample.filename}`])];
  const tags = 'html head meta title link script body a header h1 div label input span noscript details summary nav main h2 article h3 p small img fieldset legend select option table caption thead tbody tr th td kbd section ol ul li strong code pre'.split(' ');
  const attrs = 'id class lang data-skin charset http-equiv content name rel href defer src for type placeholder autocomplete role hidden open aria-label tabindex data-search data-search-alias download width height loading decoding alt value scope data-platform data-group start'.split(' ');
  tags.push(...'search button aside canvas textarea dialog svg defs filter feTurbulence feColorMatrix pattern rect circle path i math semantics mrow mi mn mo msup msqrt annotation'.split(' '));
  attrs.push(...'data-mode data-publish data-card aria-expanded aria-controls aria-hidden aria-labelledby aria-pressed aria-orientation aria-valuemin aria-valuemax aria-valuenow spellcheck closedby xmlns viewBox d cx cy r rx x y color-interpolation-filters baseFrequency numOctaves stitchTiles values patternUnits filter fill opacity display encoding'.split(' '));
  attrs.push('data-src');
  const ids = new Set();
  for (const el of document.querySelectorAll('*')) {
    requireValid(tags.includes(el.localName) && el.getAttributeNames().every(a => attrs.includes(a)), `不支持的元素或属性 ${el.localName}`);
    if (el.id) {
      requireValid(!ids.has(el.id), `重复 ID ${el.id}`);
      ids.add(el.id);
    }
    if (el.hasAttribute('src')) requireValid(el.localName === 'script' || (el.localName === 'img' && el.getAttribute('src')===images[0]), '静态资源不在清单中');
    if (el.hasAttribute('data-src')) requireValid(el.localName === 'img' && images.slice(1).includes(el.dataset.src) && !el.hasAttribute('src'),'图解资源错误');
    if (el.hasAttribute('href')) requireValid(['link','a'].includes(el.localName), '无效资源引用');
    for (const [attr,allowed] of [['fill','url(#fibers)'],['filter','url(#grain)']]) {
      if (el.hasAttribute(attr)) requireValid(el.getAttribute(attr) === allowed,'SVG 引用错误');
    }
    if (el.localName === 'meta' && el.httpEquiv) requireValid(el.httpEquiv === 'Content-Security-Policy' && el.content === csp, 'CSP 错误');
  }
  const scripts = [...document.scripts];
  requireValid(document.querySelectorAll('meta[http-equiv]').length === 1 && scripts.length === 2 &&
    scripts.every((s,i) => s.parentElement === document.head && s.getAttribute('src') === ['../skin.js','./guide.js'][i] && s.type === (i ? 'module' : '') && !s.textContent && !s.defer) &&
    document.querySelector('meta[http-equiv]').compareDocumentPosition(scripts[0]) & 4, '手册脚本或 CSP 异常');
  const resources = [...document.querySelectorAll('link')];
  requireValid(resources.length === links.length && resources.every((l,i)=>l.getAttribute('href') === links[i] && l.rel === (i ? 'stylesheet' : 'icon')), '样式资源错误');
  requireValid(document.images.length === images.length && images.every(path=>[...document.images].some(img=>(img.dataset.src || img.getAttribute('src'))===path)), '图解清单错误');
  for (const a of document.links) {
    const href = a.getAttribute('href');
    if (href === '../' || href === `./assets/${sample.filename}` || (a.closest('noscript') && images.includes(href))) continue;
    if (href.startsWith('../#')) {
      requireValid(href === '../#download' && landing.getElementById('download'), `首页目标错误 ${href}`);
    } else {
      const id = fragment(href);
      requireValid(id === undefined || document.getElementById(id), `手册目标错误 ${href}`);
    }
  }
  const entries = [...landing.querySelectorAll('a[href^="./guide/"]')].map(a => a.getAttribute('href'));
  const targets = [...Object.values(desktopSteps).map(step => step.id), 'online', 'task-epub', 'task-themes', 'demo-history'];
  requireValid(entries.length === 3 + targets.length && entries.filter(h => h === './guide/').length === 3 &&
    targets.every(id => entries.includes(`./guide/#${id}`) && document.getElementById(id)), '首页手册入口错误');
  return files;
}

export function run(check, base = root) {
  const path = name => resolve(base, name);
  const read = name => readFileSync(path(name), 'utf8');
  const json = name => JSON.parse(read(name));
  const sample = json('docs/guide-sample.json');
  requireValid(/^mountain-letter-v\d+\.\d+\.\d+\.epub$/.test(sample.filename), '样书文件名错误');
  const bytes = readFileSync(path(`website/guide/assets/${sample.filename}`));
  const home = read('website/index.html');
  const sizes = Object.fromEntries(figures.map(([id]) => [id, imageSize(readFileSync(path(`website/guide/assets/${id}.webp`)), id)]));
  const html = buildGuide({ source: read('docs/USER_GUIDE.md'), version: json('package.json').version, tauriVersion: json('src-tauri/tauri.conf.json').version, sample, sizes, home, bytes });
  for (const file of validatePage(html, home, sample)) {
    requireValid(existsSync(path(`website/guide/${file}`)), `缺少静态文件 ${file}`);
  }
  const output = path('website/guide/index.html');
  if (existsSync(output) && readFileSync(output).equals(Buffer.from(html))) return;
  requireValid(!check, '手册缺失或过期，请运行 npm run guide:build');
  writeFileSync(output, html);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) run(process.argv.includes('--check'));
