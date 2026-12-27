import { scene } from './practice.js';
const one = selector => document.querySelector(selector);
const all = selector => [...document.querySelectorAll(selector)];
const element = (tag, text) => {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
};
const query = one('#query'), results = one('#results'), statusLine = one('[role=status]');
const contents = one('#contents'), category = one('#category');
const platformKey = 'blue-editor:guide-platform';
let platform = /Mac/i.test(navigator.userAgentData?.platform || navigator.platform || navigator.userAgent) ? 'mac' : 'windows';
try {
  const saved = localStorage.getItem(platformKey);
  if (['windows', 'mac'].includes(saved)) platform = saved;
} catch { /* 禁用存储时仍可在当前页面切换。 */ }
function filterKeys() {
  for (const cell of all('[data-platform]')) cell.hidden = cell.dataset.platform !== platform;
  for (const row of all('[data-group]')) row.hidden = !!category.value && row.dataset.group !== category.value;
}
for (const radio of all('[name=platform]')) {
  radio.checked = radio.value === platform;
  radio.onchange = () => {
    platform = radio.value;
    filterKeys();
    try { localStorage.setItem(platformKey, platform); } catch { /* 只在本页生效。 */ }
  };
}
category.onchange = filterKeys;
filterKeys();

// 记录每个规范化字符在原文中的起止位置，避免全角、组合字符和快捷键别名错位。
const segments = new Intl.Segmenter('zh', { granularity: 'grapheme' });
function normalize(raw) {
  let text = '';
  const positions = [];
  for (const { segment, index } of segments.segment(raw)) {
    const value = segment.normalize('NFKC').toLowerCase().replace(/\s/g, ' ');
    if (value === ' ' && text.endsWith(' ')) continue;
    text += value;
    for (let i = 0; i < value.length; i++) positions.push([index, index + segment.length]);
  }
  const spans = [];
  text = text.replace(/command|cmd|option|⌥|./gs, (part, i) => {
    spans.push([positions[i][0], positions[i + part.length - 1][1]]);
    return part === 'command' || part === 'cmd' ? '⌘' : part === 'option' ? '⌥' : part;
  });
  return { raw, text, spans };
}
let heading = '阅读提示';
const index = all('[data-search]').map(node => {
  if (node.matches('h2,h3')) heading = node.textContent;
  const title = node.querySelector('summary,h3,th')?.textContent || heading;
  const chords = node.matches('tr') ? [...node.querySelectorAll('kbd')].map(key => normalize(key.textContent).text) : [];
  const copy = node.cloneNode(true);
  if (node.matches('li')) for (const child of copy.querySelectorAll('ol,ul')) child.remove();
  if (node.matches('article')) for (const child of copy.querySelectorAll(':scope > div,:scope > a,small')) child.remove();
  const body = node.matches('tr,article,details')
    ? [...copy.children].map(child => child.textContent.trim()).filter(Boolean).join(' · ')
    : copy.textContent.trim();
  const label = node.querySelector('th')?.firstChild.textContent.trim() || title;
  return { id: node.id, title, chords, label: normalize(label).text,
    alias: normalize(node.dataset.searchAlias || '').text, ...normalize(body) };
});
function find(entry, word) {
  const start = entry.text.indexOf(word);
  if (start >= 0) {
    const rank = entry.chords.includes(word) ? 0 : entry.label === word ? 1 : entry.label.startsWith(word) ? 2
      : entry.label.includes(word) ? 3 : entry.chords.some(key => key.includes(word)) ? 4 : 5;
    return { rank, ranges: [[start, start + word.length - 1]] };
  }
  if (entry.alias.includes(word)) return { rank: 5, ranges: [] };
  if (!/^[\p{Script=Han}]{2,5}$/u.test(word)) return;
  for (let i = entry.text.indexOf(word[0]); i >= 0; i = entry.text.indexOf(word[0], i+1)) {
    const ranges = [[i,i]];
    let last = i;
    for (let j = 1; j < word.length; j++) {
      const next = entry.text.indexOf(word[j], last + 1);
      if (next < 0 || next - last > 5 || /[。！？；]/.test(entry.text.slice(last,next))) break;
      ranges.push([next,next]);
      last = next;
    }
    if (ranges.length === word.length) return { rank: 6, ranges };
  }
}
function resultLink({ entry, ranges }) {
  const link = element('a', '');
  link.append(element('strong', entry.title));
  link.href = '#' + entry.id;
  const snippet = element('span', '');
  const { raw, spans } = entry;
  const start = ranges.length ? Math.max(0, spans[ranges[0][0]][0] - 18) : 0;
  let cursor = start;
  const end = Math.min(raw.length, start + 64);
  if (start) snippet.append('…');
  for (const [a,b] of ranges) {
    const left = Math.max(cursor, spans[a][0]), right = spans[b][1];
    if (left >= end || right <= cursor) continue;
    snippet.append(raw.slice(cursor,left), element('mark', raw.slice(left,right)));
    cursor = right;
  }
  snippet.append(raw.slice(cursor,end), end < raw.length ? '…' : '');
  link.append(snippet);
  return link;
}
// 只维护说法与原文位置。原文和按键作用域均来自静态手册。
const intents = [
  [/审稿|批注|词级差异|只读审阅/,'task-review','task-review'],
  [/多页(?:3[:：]4)?图文|小红书卡片|自动分页/,'task-multiCard','task-multiCard'],
  [/公众号.*(图片|截图|图没|外链|链接)/,'faq-7','task-wechat'],
  [/^(ctrl\+alt\+c|⌘\+⌥\+c)/,'key-code','task-copy','key-copy','faq-5'],
  [/^(ctrl|⌘)\+shift\+s/,'key-strike','key-strike-example','key-saveAs'],
  [/改丢了|找回旧稿|找回历史/,'part-61','demo-history'],
  [/忘记保存|忘了保存/,'faq-11','task-backup'],
  [/文件被别人改|别的软件改|外部修改/,'faq-16','demo-refresh'],
  [/图床.*(成功|失败|连不上)|36677/,'faq-17','demo-picgo'],
  [/长图.*(不清晰|模糊|变小)/,'faq-8','demo-long-image'],
  [/样书/,'task-epub','task-epub'],
  [/大文件.*导出/,'faq-13','task-large'],
  [/css.*(写坏|乱了|重置)/,'faq-12','task-reset'],
];
function answer(intent) {
  const [,id,action,other,faq] = intent;
  const first = document.getElementById(id);
  const box = element('div',''); box.className = 'answer';
  const link = element('a',first.querySelector('summary,h3')?.textContent || (other ? query.value : one('#task-history h3').textContent));
  link.href = '#'+id;
  box.append(link);
  const raw = first.querySelector('p')?.textContent || first.textContent;
  if (other) {
    for (const key of [id,other]) {
      const th = document.getElementById(key).querySelector('th');
      box.append(element('p',`${th.querySelector('small').textContent}　→　${th.firstChild.textContent}`));
    }
    if (faq) box.append(element('p',one('#faq-5 p').textContent.split('。')[1].split('；')[0]));
  } else if (id === 'faq-17') {
    const text = first.querySelector('li:nth-child(2)').textContent;
    box.append(element('p',text.slice(text.indexOf('「连接成功'),text.indexOf('；'))+'。'+text.slice(text.indexOf('若客户端'))));
  } else if (id === 'faq-12') box.append(element('p',raw.slice(raw.lastIndexOf('CSS'))));
  else if (id === 'faq-8') box.append(element('p',raw.split('；')[0]+'。'+raw.split('。')[1]+'。'));
  else box.append(element('p',id==='faq-16' ? raw.split('。大文档')[0]+'。' : raw));
  const demo = element('a',action.startsWith('demo-') ? '看操作位置' : '看实际效果');
  demo.href = '#'+action;
  const full = element('a','展开完整章节');
  full.href = '#'+(faq || (other ? one('#task-heading div a').hash.slice(1) : id.startsWith('task-') ? first.querySelector(':scope > div a').hash.slice(1) : id));
  box.append(demo,full);
  return box;
}
let composing = false;
function search(limit = 8) {
  if (composing) return;
  results.replaceChildren();
  results.hidden = true;
  statusLine.textContent = '';
  const value = normalize(query.value).text.trim();
  if (!value) return;
  const words = value.split(' ');
  const hits = [];
  for (const entry of index) {
    const matches = words.map(word => find(entry,word));
    if (matches.every(Boolean)) hits.push({ entry, rank: Math.max(...matches.map(m => m.rank)),
      ranges: matches.flatMap(m => m.ranges).sort((a,b) => a[0]-b[0]) });
  }
  hits.sort((a,b) => a.rank-b.rank);
  results.hidden = false;
  const intent = intents.find(([pattern])=>pattern.test(value.replaceAll(' ','')));
  if (intent) results.append(answer(intent));
  statusLine.textContent = hits.length ? `${hits.length} 条` : '';
  if (!hits.length && !intent) results.append('没找到，试试换个关键词。');
  results.append(...hits.slice(0,limit).map(resultLink));
  if (hits.length > limit) {
    const more = element('button','显示更多');
    more.onclick = () => { search(limit+8); results.children[limit].focus(); };
    results.append(more);
  }
}
query.addEventListener('compositionstart', () => { composing = true; });
query.addEventListener('compositionend', () => { composing = false; search(); });
query.oninput = event => { if (!event.isComposing) search(); };
query.onfocus = () => search();
document.addEventListener('keydown', event => {
  if (composing || event.isComposing || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || one('dialog[open]')) return;
  if (event.key === '/' && !event.target.matches('input,textarea,select') && !event.target.isContentEditable) {
    event.preventDefault();
    query.focus();
  } else if (event.key === 'Escape' && event.target.closest('#search')) {
    event.preventDefault();
    query.value = '';
    query.focus();
    search();
  } else if (event.key === 'Enter' && event.target === query && !results.hidden) {
    event.preventDefault();
    one('#results a')?.click();
  }
});
document.addEventListener('focusin', event => {
  if (!one('#search').contains(event.target)) results.hidden = true;
});

function jump(restoring = false) {
  let id;
  try { id = decodeURIComponent(location.hash.slice(1)); } catch { return; }
  let target = document.getElementById(id);
  if (!target && id !== 'key-strike-example') return;
  contents.open = false;
  target = scene(id,restoring) || target;
  const volume = target.closest('.volume');
  if (volume) volume.open = true;
  if (target.hidden && target.matches('tr')) { category.value = ''; filterKeys(); }
  results.hidden = true;
  const question = target.closest('#manual details');
  if (question) question.open = true;
  const focus = question?.querySelector('summary') || target;
  if (!question) focus.tabIndex = -1;
  if (!one('dialog[open]')) focus.focus({ preventScroll: true });
  focus.scrollIntoView({block:'start'});
  track();
}
document.addEventListener('click', event => {
  const link = event.target.closest('a[href^="#"]');
  if (!link || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) {
    if (!contents.contains(event.target)) contents.open = false;
    if (!one('#search').contains(event.target)) results.hidden = true;
    return;
  }
  if (results.contains(link)) history.replaceState({search:query.value,y:scrollY},'');
  event.preventDefault();
  if (link.hash !== location.hash) history.pushState(null, '', link.hash);
  jump();
});
function closePopup() {
  one('dialog[open]')?.close();
}
window.addEventListener('hashchange',()=>{
  closePopup();
  if (!history.state?.search) jump(true);
});
window.addEventListener('popstate',()=>{
  closePopup();
  if (history.state?.search) {
    query.value = history.state.search;
    query.focus({preventScroll:true});search();scrollTo(0,history.state.y);
  }
});
const nav = all('nav a[href^="#"]').map(link => [link,document.getElementById(decodeURIComponent(link.hash.slice(1)))]);
contents.addEventListener('toggle',()=>{ if (contents.open) results.hidden = true; });
let frame, offset;
function track() {
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = null;
    one('.mast').classList.toggle('stuck',scrollY>16);
    const atBottom = scrollY + innerHeight >= document.documentElement.scrollHeight - 4;
    const current = atBottom ? nav.at(-1) : nav.filter(([,target]) => target.getClientRects().length && target.getBoundingClientRect().top <= offset+18).at(-1) || nav[0];
    for (const [link] of nav) {
      if (link === current[0]) link.setAttribute('aria-current','location');
      else link.removeAttribute('aria-current');
    }
  });
}
window.addEventListener('scroll',track);
function measure() {
  offset = one('.mast').offsetHeight + 16;
  document.body.style.setProperty('--offset',`${offset}px`);
  track();
}
for (const volume of all('.volume')) volume.open = false;
for (const [id,sceneId] of [[5,'copy'],[6,'mermaid'],[7,'wechat'],[8,'long-image'],[10,'pdf'],[11,'backup'],[12,'reset'],[13,'large'],[16,'refresh'],[17,'picgo']]) {
  const link = element('a','看实际效果 →'); link.href = '#task-'+sceneId;one('#faq-'+id).append(link);
}
one('#filters').hidden = one('#search').hidden = false;
new ResizeObserver(measure).observe(one('.mast'));
measure();
document.documentElement.dataset.guideReady = '1';
// 等浏览器完成初次锚点定位，再把焦点交给可按回车的问答标题。
if (location.hash) window.addEventListener('load', () => requestAnimationFrame(()=>jump()), { once: true });
