import { inflateRawSync } from 'node:zlib';
import { JSDOM } from 'jsdom';
import katex from 'katex';
import { HELP_GROUPS, formatShortcut } from '../src/ui/helpCatalog.ts';

// 仅处理通过完整性校验的预制样书。只解开两个已知条目，不写磁盘，不复用书内标签。
export function excerpts(bytes) {
  const files = new Map();
  for (let pos = 0; bytes.readUInt32LE(pos) === 0x04034b50;) {
    const start = pos + 30, end = start + bytes.readUInt16LE(pos+26);
    const name = bytes.toString('utf8', start, end);
    const data = end + bytes.readUInt16LE(pos+28);
    const next = data + bytes.readUInt32LE(pos+18);
    if (next > bytes.length || bytes.readUInt16LE(pos+6) !== 0) throw Error('样书条目错误');
    if (['OEBPS/nav.xhtml','OEBPS/chapter-001.xhtml'].includes(name)) {
      if (files.has(name) || bytes.readUInt16LE(pos+8) !== 8) throw Error('样书结构错误');
      const xml = inflateRawSync(bytes.subarray(data,next), { maxOutputLength: 32768 }).toString('utf8');
      if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw Error('不支持的样书声明');
      files.set(name,new JSDOM(xml,{contentType:'application/xhtml+xml'}).window.document);
    }
    pos = next;
  }
  const nav = [...files.get('OEBPS/nav.xhtml').querySelectorAll('nav#toc > ol > li > a')];
  const headings = [...files.get('OEBPS/chapter-001.xhtml').querySelectorAll('body > h1')];
  if (nav.length !== 3 || headings.length !== nav.length) throw Error('样书目录错误');
  return headings.map((h,i) => {
    if (!/^h\d{4}$/.test(h.id) || nav[i].getAttribute('href') !== `chapter-001.xhtml#${h.id}` || nav[i].textContent !== h.textContent) throw Error('样书锚点错误');
    const lines = [];
    for (let p = h.nextElementSibling; p && p.localName !== 'h1'; p = p.nextElementSibling) {
      if (p.matches('p:not([class]),blockquote') && !p.querySelector(':not(p)') && p.textContent.trim()) lines.push(p.textContent.trim());
    }
    if (!lines.length) throw Error('样书缺少正文');
    return [h.textContent,...lines];
  });
}

export function workshop(home, chapter) {
  // 复用主页原始纸纹和工具图标，最终页面统一检查元素与引用。
  const mist = home.match(/<svg class="mist"[\s\S]*?<\/svg>/)[0];
  const icon = id => `<svg aria-hidden="true" viewBox="0 0 24 24">${home.match(new RegExp(`<symbol id="${id}"[^>]*>(.*?)</symbol>`))[1]}</svg>`;
  const modes = [['daily','page','正文'],['split','split','Markdown 对照'],['immersive','focus','沉浸'],['wechat','phone','公众号预览'],['card','quote','金句卡']];
  return { mist, icon, desk: `<section id="try" class="workbench" data-mode="daily" aria-label="试写山中来信" hidden>
<div class="toolbar">
<div class="modes" role="group" aria-label="切换视图">${modes.map(([mode,id,label])=>`<button data-mode="${mode}">${icon(id)}${label}</button>`).join('')}</div>
<div class="edits"><button id="original" hidden>看原句</button><button id="take">${icon('down')}带走这封信 .md</button><button class="primary" id="typeset">${icon('format')}<span>一键排版</span></button></div>
</div>
<div class="strip" id="comparison" hidden></div>
<div class="strip" id="saved" hidden>刷新会重置练习稿。用桌面版打开下载的文件，停笔 2 秒自动保存。<a href="#${chapter(1)}">第一次保存和插图 →</a></div>
<div class="strip" id="publish"><button data-publish="wechat">微信公众号</button><button data-publish="zhihu">知乎专栏</button><button data-publish="juejin">掘金 / CSDN</button><span id="platform-note"></span></div>
<div class="strip" id="concentrate"><button id="atmosphere">晨雾</button><button id="focus-mode" aria-pressed="false">专注模式</button><button id="type-mode" aria-pressed="false">打字机模式</button><span>点一下想写的段落，按 Esc 退出沉浸</span></div>
<div class="strip" id="preferences" hidden></div>
<div class="desk">
<aside id="outline-links"><button id="dock">停靠右侧 →</button><div id="headings"></div></aside>
<div class="pane manuscript"><article class="sheet" id="article" aria-label="试写正文"></article></div>
<div id="divider" role="separator" tabindex="0" aria-label="调节分屏宽度，双击恢复对半" aria-orientation="vertical" aria-valuemin="28" aria-valuemax="72" aria-valuenow="50"></div>
<div class="pane markdown"><textarea id="source" aria-label="Markdown 源码" spellcheck="false"></textarea></div>
<div class="handset"><div class="pane"><article class="sheet" id="preview" aria-label="平台文章预览"></article></div></div>
<div class="art"><canvas width="720" height="600" aria-label="金句预览"></canvas>
<div class="pick"><span id="card-info"></span><button id="example">换用引句</button></div>
<button id="save">${icon('down')}保存金句卡 <small>PNG · 2×</small></button></div>
</div>
<div class="status"><button id="toggle-outline" aria-expanded="false" aria-controls="outline-links">${icon('outline')}大纲</button><span id="count"></span><button id="duration" aria-pressed="true" aria-label="切换预计阅读时间">${icon('time')}<span></span></button><span id="hint"></span><span id="skin-name"></span></div>
</section>
<div class="journey"><a href="#task-wysiwyg">写第一篇</a><a href="#task-cn-fix">整理排版</a><a href="#task-wechat">发出去</a><a href="#task-history">找回旧稿</a></div>` };
}

const extras = {
  write: [['callout','五种提示框'],['mermaid','Mermaid 图表'],['math','KaTeX 数学公式'],['badges','徽章与 HTML 折叠块']],
  focus: [['mac','macOS 菜单与顶栏']],
  publish: [['pdf','无页眉页脚 PDF'],['long-image','高清长图']],
  efficiency: [['refresh','外部修改与自动刷新'],['picgo','PicGo / PicList 图床'],['backup','草稿、保存与备份'],['large','大文件保护'],['startup','双击打开与退出'],['privacy','本地隐私与联网']],
};
const chapterMap = { wysiwyg:1, split:2, source:2, find:2, mermaid:4, cnFix:5, outline:2, sidebar:2, mac:1, newTab:2, search:2, command:1, history:7, refresh:2, backup:7, large:8, privacy:8 };
export function catalog({groups, chapter, pages, sample, esc, subsectionsByTask}) {
  const groupsHtml = Object.entries(HELP_GROUPS).map(([group,cards],i) => {
    function entry({id,name,desc,shortcutIds}) {
      const scene = id === 'cnFix' ? 'cn-fix' : id;
      const title = id === 'epub' ? '导出 EPUB 3 电子书' : name;
      const keys = shortcutIds?.map(key => formatShortcut(key)).join(' · ') || '';
      const n = chapterMap[id] || [3,6,5,6][i];
      const section = subsectionsByTask[id];
      const links = section ? `<a href="#${section.id}">看完整文字步骤</a><a href="#demo-${section.figure}">看桌面实景图解</a>` : `<a href="#${chapter(n)}">展开完整章节</a>`;
      return `<article data-search data-search-alias="${esc(section?.alias || name)}" id="task-${scene}"${desc ? ` data-card="${id}"` : ''}><h3><a href="#task-${scene}">${esc(title)}</a></h3>${desc ? `<p>${esc(desc)}</p>` : ''}<div><small>${esc(keys)}</small>${links}${id === 'epub' ? `<a download href="./assets/${sample.filename}">下载 EPUB 样书</a>` : ''}</div></article>`;
    }
    return `<section class="shelf"><h2><small>0${i+1}</small>${groups[group]}</h2>${cards.map(entry).join('')}<div class="extra">${extras[group].map(([id,name])=>entry({id,name})).join('')}</div></section>`;
  });
  const math = (formula,displayMode) => katex.renderToString(formula,{output:'mathml',displayMode});
  return `<h2 id="online" tabindex="-1">全部功能 <small>· 点一下就能看懂怎么用</small></h2>
<div class="shelves">${groupsHtml.join('\n')}</div>
<section id="lesson" class="pane" hidden tabindex="-1"><div><h2 id="lesson-title"></h2><p id="description"></p><div id="related"></div><a href="#online">↑ 换一个功能</a></div><div id="practice"></div></section>
<div id="samples" hidden>
<div id="math-example"><p>直角边分别是 ${math('a',false)} 和 ${math('b',false)}，斜边长 ${math('c',false)}。</p>${math('c=\\sqrt{a^2+b^2}',true)}</div>
<div id="book">${pages.map(([title,...lines])=>`<section><h3>${esc(title)}</h3>${lines.map(line=>`<p>${esc(line)}</p>`).join('')}</section>`).join('')}
<small>Blue Editor 桌面版 v${sample.version} 预制样书 · 正文节选</small><details><summary>EPUBCheck ${sample.epubcheck.version} · 无错误和警告</summary>${sample.bytes} 字节 · SHA-256 <code>${esc(sample.sha256)}</code><p>${esc(sample.method)}</p></details></div>
</div>`;
}
