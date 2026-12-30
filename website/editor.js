'use strict';

/**
 * 两端共用的卡片底纹。以 360 × 300 为画幅，调用方按纸宽等比缩放、靠底对齐。
 * @param {CanvasRenderingContext2D} ctx
 * @param {string} skin
 * @param {number} [baseline] 署名或日期进入画面时，在字下留一带薄雾。
 */
export function drawQuoteMotif(ctx, skin, baseline) {
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  function ink(color) {
    if (!baseline) return color;
    const wash = ctx.createLinearGradient(0, baseline - 26, 0, baseline + 22);
    wash.addColorStop(0, color);
    wash.addColorStop(.32, color + '00');
    wash.addColorStop(.62, color + '00');
    wash.addColorStop(1, color);
    return wash;
  }
  function dot(x, y, radius, color, alpha) {
    ctx.globalAlpha = alpha;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fill();
  }
  function stroke(alpha, width) {
    ctx.globalAlpha = alpha;
    ctx.lineWidth = width;
    ctx.stroke();
  }
  function hill(alpha) {
    ctx.globalAlpha = alpha;
    ctx.lineTo(361, 301);
    ctx.closePath();
    ctx.fill();
  }
  if (skin === 'paper') {
    // 朱砂印点、远岫与水面上的细纹。
    dot(246, 229, 5.5, '#B2412B', .34);
    ctx.fillStyle = ink('#BA6940');
    ctx.beginPath();
    ctx.moveTo(158, 278);
    ctx.bezierCurveTo(205, 277, 212, 247, 248, 261);
    ctx.bezierCurveTo(277, 267, 300, 226, 320, 242);
    ctx.bezierCurveTo(336, 253, 346, 236, 361, 233);
    ctx.lineTo(361, 278);
    ctx.globalAlpha = .09;
    ctx.fill();
    ctx.strokeStyle = ink('#A94D31');
    for (let i = 0; i < 5; i++) {
      ctx.beginPath();
      ctx.moveTo(138 + i * 21, 290 + i * 3);
      ctx.bezierCurveTo(218, 263 + i * 6, 267, 307 + i * 3, 361, 250 + i * 8);
      stroke(.23 - i * .022, .75);
    }
  } else if (skin === 'editorial') {
    // 细分栏线收在直角双线里，圆弧沿格线相切。
    ctx.strokeStyle = ink('#005B40');
    ctx.beginPath();
    for (let x = 220; x <= 340; x += 24) {
      ctx.moveTo(x, 292 - (x - 196) / 2);
      ctx.lineTo(x, 300);
    }
    for (let y = 244; y <= 292; y += 24) {
      ctx.moveTo(268 - (y - 244) * 2, y);
      ctx.lineTo(360, y);
    }
    stroke(.14, .6);
    ctx.beginPath();
    ctx.arc(340, 292, 72, Math.PI, 1.5 * Math.PI);
    ctx.moveTo(292, 292);
    ctx.arc(340, 292, 48, Math.PI, 1.5 * Math.PI);
    stroke(.22, .85);
    ctx.lineJoin = 'miter';
    for (const offset of [0, 3]) {
      ctx.beginPath();
      ctx.moveTo(196, 292 - offset);
      ctx.lineTo(340 - offset, 292 - offset);
      ctx.lineTo(340 - offset, 220);
      stroke(.27, .8);
    }
  } else if (skin === 'midnight') {
    // 弦月用两段曲线合围，不挖空夜色渐变。
    ctx.fillStyle = '#DFEBFF';
    ctx.beginPath();
    ctx.moveTo(267, 220);
    ctx.bezierCurveTo(254, 224, 261, 242, 274, 233);
    ctx.bezierCurveTo(265, 234, 262, 226, 267, 220);
    ctx.globalAlpha = .48;
    ctx.fill();
    for (const [x,y,r] of [[216,234,.8],[241,223,.55],[291,229,.9],[322,220,.6],[344,232,.7]]) {
      dot(x, y, r, '#C7E4FF', .38);
    }
    ctx.fillStyle = ink('#86BAE6');
    ctx.strokeStyle = ink('#BADFFF');
    for (let i = 0; i < 3; i++) {
      ctx.beginPath();
      ctx.moveTo(128 + i * 41, 301);
      ctx.bezierCurveTo(203 + i * 15, 235 + i * 29, 281, 302 - i * 12, 361, 228 + i * 22);
      stroke(.15, .65);
      hill(.075);
    }
  } else if (skin === 'obsidian') {
    // 折线逐层错开，保留炭灰纸面的哑光。
    ctx.strokeStyle = ink('#B5C2CA');
    ctx.lineJoin = 'miter';
    for (let i = 0; i < 9; i++) {
      ctx.beginPath();
      ctx.moveTo(141 + 13 * i, 301);
      ctx.lineTo(230 + 5 * i, 250 + 6 * i);
      ctx.lineTo(259 + 3 * i, 261 + 4 * i);
      ctx.lineTo(314 - 2 * i, 220 + 8 * i);
      ctx.lineTo(361, 244 + 5 * i);
      stroke(.24 - i * .014, .7);
    }
  } else if (skin === 'dusk') {
    dot(241, 229, 7.5, '#E5AC68', .36);
    ctx.fillStyle = ink('#D2A471');
    ctx.beginPath();
    ctx.moveTo(120, 301);
    ctx.bezierCurveTo(208, 268, 213, 242, 261, 261);
    ctx.bezierCurveTo(296, 272, 308, 238, 361, 233);
    hill(.105);
    ctx.beginPath();
    ctx.moveTo(181, 301);
    ctx.bezierCurveTo(240, 278, 291, 297, 361, 245);
    hill(.15);
    ctx.strokeStyle = ink('#E7BD86');
    for (const [x, y, h] of [[297,285,25],[314,277,46],[330,269,32]]) {
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.quadraticCurveTo(x + 1, y - h * .4, x - 2, y - h);
      for (let n = 1; n <= 5; n++) {
        const top = y - h + n * h * .13;
        const span = h * (.055 + n * .032);
        ctx.moveTo(x - 1 - span, top + 2);
        ctx.quadraticCurveTo(x - 1, top, x - 2, top - 3);
        ctx.quadraticCurveTo(x, top + 1, x + span, top + 3);
      }
      stroke(.31, 1.1);
    }
  } else {
    // 青瓷的三重山脊由远及近，山肩保留原稿的起伏和留白。
    dot(238, 228, 7.5, '#578BC6', .38);
    ctx.fillStyle = ink('#326EAF');
    ctx.beginPath();
    ctx.moveTo(122, 301);
    ctx.bezierCurveTo(166, 264, 182, 277, 217, 257);
    ctx.bezierCurveTo(245, 241, 246, 254, 274, 229);
    ctx.bezierCurveTo(285, 217, 303, 245, 320, 237);
    ctx.bezierCurveTo(338, 232, 345, 222, 361, 219);
    hill(.085);
    ctx.beginPath();
    ctx.moveTo(150, 301);
    ctx.bezierCurveTo(211, 283, 222, 258, 252, 270);
    ctx.bezierCurveTo(287, 281, 311, 210, 361, 254);
    hill(.105);
    ctx.beginPath();
    ctx.moveTo(190, 301);
    ctx.bezierCurveTo(222, 282, 251, 301, 281, 271);
    ctx.bezierCurveTo(304, 251, 312, 282, 339, 258);
    ctx.lineTo(361, 245);
    hill(.13);
  }
  ctx.restore();
}

export function mountEditor(bench, { notify, guide = false }) {
const $ = selector => bench.querySelector(selector);
const $$ = selector => bench.querySelectorAll(selector);
const root = document.documentElement;
const sentence = '我用Markdown写了封信,想把山里的秋天寄给你。';
const distance = '今天走了6公里,拍了32张照片。';
const link = '回家后，再翻翻[中国植物志](https://www.iplant.cn/)，查一查那棵松树的名字。';
const draft = `# 山中来信

${guide ? `${sentence}\n\n${distance}\n\n` : ''}雨停了，山谷里还浮着薄雾。窗台上多了一枚松果，大概是昨夜的风送来的。

> 走得慢一点，才听得见竹叶上的雨，落了第二遍。

## 今天的手记

${guide ? link : distance + sentence}

- [x] 整理好渡口和茶亭的照片
- [ ] 画出从渡口到茶亭的路线图

## 沿途的风景

| 地点 | 时辰 | 所见 |
| --- | --- | --- |
| 渡口 | 清晨 | 小舟穿过薄雾 |
| 茶亭 | 午后 | 杯底映着树影 |

## 量一量山路

把曲折的山路分成一段段直线，地图上的距离和爬升高度，刚好是直角三角形的两条边。

$$ a^2 + b^2 = c^2 $$

\`\`\`js
const distance = Math.hypot(300, 400)
\`\`\`

## 下次进山

- 带上望远镜，去渡口看白鹭
- 捎两包春茶，送给开船的老师傅

${guide ? '' : link}`.trim();

const article = $('#article');
const source = $('#source');
const outline = $('#toggle-outline');
const divider = $('#divider');
const mobile = matchMedia('(max-width: 600px)');
const hints = {
  daily: '点击正文试写 · 刷新后重置', split: '右侧编辑源码 · 双击中线对半',
  immersive: '点击正文试写 · 退出请按 Esc', wechat: '外链已转为文末脚注', card: '摘自文中引句或首段',
};
source.value = draft;
let undoText = null;
let mode = 'daily', platform = 'wechat', composing = false;
bench.addEventListener('compositionstart', () => { composing = true; });
bench.addEventListener('compositionend', () => { composing = false; });
function stats() {
  const text = Array.from(article.children, block => block.textContent).join(' ');
  const han = text.match(/\p{Script=Han}/gu)?.length || 0;
  const words = text.replace(/\p{Script=Han}/gu, ' ').match(/[\p{L}\d]+/gu)?.length || 0;
  const count = han + words;
  $('#count').textContent = `${count} 字`;
  const minutes = Math.ceil(count / 350);
  $('#duration span').textContent = $('#duration').getAttribute('aria-pressed') === 'true' ? `预计阅读 ${minutes} 分钟` : '';
}
$('#duration').addEventListener('click', event => {
  const button = event.currentTarget;
  button.setAttribute('aria-pressed', button.getAttribute('aria-pressed') !== 'true');
  stats();
});
function resetUndo() {
  selectionText = '';
  undoText = null;
  if (guide) {
    cardText = '';
    $('#original').hidden = true;
    $('#comparison').hidden = true;
    CSS.highlights?.delete('corrections');
  }
  $('#typeset span').textContent = '一键排版';
}
function element(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

// 只创建固定种类的节点，所有用户文字一律按纯文本插入。公众号不保留可点击的外链。
function render(target, wechat = false) {
  const lines = source.value.split('\n');
  const fragment = document.createDocumentFragment();
  const links = [];
  const headings = [];
  const previewing = target !== article;
  const editable = !previewing && mode !== 'split';
  function sync() {
    // 已合并的代码行保留原索引，保证后面的段落仍然写回对应位置。
    source.value = lines.filter(line => line !== null).join('\n');
    resetUndo();
    stats();
    refresh();
  }
  function edit(node, update) {
    if (!editable) return;
    node.setAttribute('contenteditable', 'plaintext-only');
    node.setAttribute('role', 'textbox');
    node.setAttribute('aria-label', '编辑这段文字');
    node.addEventListener('input', () => {
      update(node.innerText);
      sync();
    });
  }
  function inline(node, text, update) {
    const pattern = /\[([^\[\]\n]+)\]\((https?:\/\/[^\s)]+)\)|\*\*([^*]+)\*\*|`([^`]+)`/g;
    let last = 0;
    const parts = [];
    function part(tag, value, prefix = '', suffix = '') {
      const child = element(tag, value);
      const index = parts.push(prefix + value + suffix) - 1;
      edit(child, next => {
        parts[index] = prefix + next + suffix;
        update(parts.join(''));
      });
      node.append(child);
      return child;
    }
    for (const match of text.matchAll(pattern)) {
      if (match.index > last) part('span', text.slice(last, match.index));
      if (match[2]) {
        if (wechat) {
          links.push(match[2]);
          const marker = element('button', `[${links.length}]`);
          const index = links.length - 1;
          marker.onclick = () => reveal(target, target.querySelectorAll('ol li')[index]);
          const sup = element('sup');
          sup.append(marker);
          node.append(match[1], sup);
        } else {
          const anchor = element('a', match[1]);
          anchor.href = match[2];
          anchor.target = '_blank';
          anchor.rel = 'noopener noreferrer';
          parts.push(match[0]);
          node.append(anchor);
        }
      } else if (match[3]) part('strong', match[3], '**', '**');
      else part('code', match[4], '`', '`');
      last = match.index + match[0].length;
    }
    if (!last) {
      node.textContent = text;
      edit(node, update);
    } else if (last < text.length) part('span', text.slice(last));
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const row = i;
    if (line.startsWith('```')) {
      const start = i + 1;
      while (++i < lines.length && !lines[i].startsWith('```')) { /* 找到代码块末尾。 */ }
      const end = i;
      const pre = element('pre', lines.slice(start, end).join('\n'));
      edit(pre, value => {
        lines[row] = [line, value, ...(end < lines.length ? ['```'] : [])].join('\n');
        lines.fill(null, start, end + 1);
      });
      fragment.append(pre);
      continue;
    }
    if (line.startsWith('|') && /^\|[\s:|-]+\|$/.test(lines[i + 1])) {
      const table = element('table');
      for (; i < lines.length && lines[i].startsWith('|'); i++) {
        if (i === row + 1) continue;
        const index = i;
        const fields = lines[index].replace(/^\||\|$/g, '').split('|').map(field => field.trim());
        const tr = element('tr');
        fields.forEach((field, n) => {
          const td = element(index === row ? 'th' : 'td');
          inline(td, field, value => {
            fields[n] = value;
            lines[index] = `| ${fields.join(' | ')} |`;
          });
          tr.append(td);
        });
        table.append(tr);
      }
      i--;
      fragment.append(table);
      continue;
    }
    const formula = line.match(/^\$\$(.+)\$\$$/);
    if (formula) {
      const block = element('div');
      block.className = 'formula';
      formula[1].split(/\^(\d+)/).forEach((text, n) => block.append(n % 2 ? element('sup', text) : text));
      fragment.append(block);
      continue;
    }
    const task = line.match(/^- \[([ xX])\] (.*)$/);
    if (task) {
      const item = element('div');
      item.className = 'todo';
      const checkbox = element('input');
      checkbox.type = 'checkbox';
      checkbox.checked = task[1] !== ' ';
      checkbox.disabled = previewing;
      checkbox.setAttribute('aria-label', task[2]);
      const label = element('span');
      const update = () => { lines[row] = `- [${checkbox.checked ? 'x' : ' '}] ${task[2]}`; };
      checkbox.addEventListener('change', () => { update(); sync(); });
      inline(label, task[2], value => { task[2] = value; update(); });
      item.append(checkbox, label);
      fragment.append(item);
      continue;
    }
    if (line.startsWith('- ')) {
      const list = element('ul');
      while (i < lines.length && /^- (?!\[[ xX]\] )/.test(lines[i])) {
        const index = i++;
        const item = element('li');
        inline(item, lines[index].slice(2), value => { lines[index] = `- ${value}`; });
        list.append(item);
      }
      i--;
      fragment.append(list);
      continue;
    }
    const image = line.match(/^!\[([^\]]*)\]\(([^)]+)\)$/);
    if (previewing && image) {
      fragment.append(element('p', /^https?:\/\//i.test(image[2]) ? `网络图片 · ${image[1]}（演示不加载）` : wechat ? '[本地图片，请在后台重新上传]' : image[1]));
      continue;
    }
    const prefix = line.match(/^(?:#{1,6}|>) /)?.[0] || '';
    const tag = prefix.startsWith('#') ? (prefix === '# ' ? 'h2' : 'h3') : prefix ? 'blockquote' : 'p';
    const block = element(tag);
    inline(block, line.slice(prefix.length), value => { lines[row] = prefix + value; });
    block.dataset.row = row;
    if (tag.startsWith('h')) headings.push(block);
    fragment.append(block);
  }
  if (guide && wechat) {
    const example = element('p', '本地插图示例');
    example.className = 'placeholder';
    example.append(element('strong', '[本地图片，请在后台重新上传]'));
    (fragment.querySelector('sup')?.parentElement || fragment.firstElementChild)?.after(example);
    if (!fragment.firstElementChild) fragment.append(example);
  }
  if (wechat && links.length) {
    const list = element('ol');
    links.forEach((link, index) => {
      const item = element('li', link);
      const back = element('button', '回到原句 ↑');
      back.onclick = () => reveal(target, target.querySelectorAll('sup button')[index]);
      item.append(back);
      list.append(item);
    });
    fragment.append(element('h3', '参考资料'), list);
  }
  if (!fragment.childElementCount && editable) {
    const blank = element('p');
    edit(blank, value => { lines[0] = value; });
    fragment.append(blank);
  }
  target.replaceChildren(fragment);
  if (target === article) syncScroll(source);
  if (!previewing) {
    stats();
    if (guide) article.querySelector('p')?.classList.add('sample-line');
    if (guide || mode === 'daily') updateOutline(headings);
  }
}
function reveal(pane, target) {
  if (!target) return;
  pane.scrollTop += target.getBoundingClientRect().top - pane.getBoundingClientRect().top - 36;
  target.classList.remove('flash');
  void target.offsetWidth;
  target.classList.add('flash');
  setTimeout(() => target.classList.remove('flash'), 2400);
}
function toggleOutline(visible) {
  outline.setAttribute('aria-expanded', visible);
}
outline.addEventListener('click', () => toggleOutline(outline.getAttribute('aria-expanded') !== 'true'));
mobile.addEventListener('change', () => toggleOutline(!guide && !mobile.matches));
function updateOutline(headings) {
  const links = headings.map(heading => {
    const button = element('button', heading.textContent || '未命名章节');
    if (heading.tagName === 'H2') button.className = 'title';
    button.addEventListener('click', () => {
      reveal(article, heading);
      if (mobile.matches) toggleOutline(false);
    });
    heading.addEventListener('input', () => { button.textContent = heading.textContent || '未命名章节'; });
    return button;
  });
  $('#headings').replaceChildren(...links);
  article.onscroll = () => {
    let active = 0;
    headings.forEach((heading, n) => { if (heading.offsetTop <= article.scrollTop + 55) active = n; });
    links.forEach((link, n) => link.setAttribute('aria-current', n === active));
  };
  article.onscroll();
}

function format(text) {
  let code = false;
  return text.split('\n').map(line => {
    if (line.startsWith('```')) code = !code;
    if (code || /^(?:```|\$\$)/.test(line)) return line;
    return line.split(/(`[^`]*`|https?:\/\/[^\s)]+|<[^>]*>)/g).map((part, n) => n % 2 ? part : part
      .replace(/(\p{Script=Han})([a-zA-Z0-9])/gu, '$1 $2')
      .replace(/([a-zA-Z0-9])(\p{Script=Han})/gu, '$1 $2')
      .replace(/(\p{Script=Han})[ \t]*([,.!?:;])(?=\p{Script=Han}|\s|$)/gu, (_, word, punctuation) => word + '，。！？：；'[',.!?:;'.indexOf(punctuation)])
    ).join('');
  }).join('\n');
}
$('#typeset').addEventListener('click', () => {
  if (composing) return;
  const before = guide ? textNodes().map(node => node.data) : [];
  if (undoText !== null) {
    source.value = undoText;
    resetUndo();
    notify('已撤回排版');
  } else {
    const formatted = format(source.value);
    if (formatted === source.value) return notify('标点和空格已经整齐');
    undoText = source.value;
    source.value = formatted;
    $('#typeset span').textContent = '撤回排版';
    notify('已整理标点和空格');
  }
  selectionText = '';
  render(article);
  refresh();
  if (guide && undoText !== null) highlight(before);
});
function textNodes() {
  const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  return nodes;
}
// 排版只会加空格或把半角标点连同前导空白换成全角标点。高亮独立于正文。
function highlight(before) {
  const changes = [];
  const pairs = [];
  textNodes().forEach((node, i) => {
    const old = before[i];
    if (old === undefined || old === node.data || format(old) !== node.data) return;
    const next = element('p');
    for (let j = 0, k = 0; j < node.length; j++) {
      const char = node.data[j];
      if (char === old[k]) { next.append(char); k++; continue; }
      if (char !== ' ') { while (/[ \t]/.test(old[k])) k++; k++; }
      const range = document.createRange();
      range.setStart(node,j);
      range.setEnd(node,j+1);
      changes.push(range);
      next.append(element('mark',char));
    }
    pairs.push(element('del', old),next);
  });
  $('#comparison').replaceChildren(...pairs);
  $('#original').hidden = !pairs.length;
  if (CSS.highlights) CSS.highlights.set('corrections',new Highlight(...changes));
  else $('#comparison').hidden = false;
}
function refresh() {
  if (mode === 'wechat') render($('#preview'), platform === 'wechat');
  if (guide) {
    drawCard();
    bench.dispatchEvent(new Event('draftchange'));
  }
}
source.addEventListener('input', () => {
  resetUndo();
  render(article);
  refresh();
});

let scrollFrame, expected;
function syncScroll(from) {
  if (mode !== 'split') return;
  cancelAnimationFrame(scrollFrame);
  scrollFrame = requestAnimationFrame(() => {
    const to = from === article ? source : article;
    const range = from.scrollHeight - from.clientHeight;
    const other = to.scrollHeight - to.clientHeight;
    if (range <= 0 || other <= 0) return;
    const top = Math.max(0, Math.min(1, from.scrollTop / range)) * other;
    expected = { to, top };
    to.scrollTop = top;
  });
}
for (const pane of [article, source]) pane.addEventListener('scroll', () => {
  if (expected?.to === pane && Math.abs(expected.top - pane.scrollTop) <= 1) {
    expected = null;
    return;
  }
  syncScroll(pane);
});
window.addEventListener('resize', () => syncScroll(source));
function resizeSplit(value) {
  syncScroll(source);
  const ratio = Math.round(Math.max(28, Math.min(72, value)));
  bench.style.setProperty('--split', `${ratio}%`);
  divider.setAttribute('aria-valuenow', ratio);
}
divider.addEventListener('pointerdown', event => {
  if (event.button !== 0) return;
  divider.setPointerCapture(event.pointerId);
});
divider.addEventListener('pointermove', event => {
  if (!divider.hasPointerCapture(event.pointerId)) return;
  const left = article.getBoundingClientRect().left;
  resizeSplit((event.clientX - left) * 100 / (source.getBoundingClientRect().right - left));
});
divider.addEventListener('dblclick', () => resizeSplit(50));
divider.addEventListener('keydown', event => {
  const current = Number(divider.getAttribute('aria-valuenow'));
  const next = { ArrowLeft: current - 2, ArrowRight: current + 2, Home: 28, End: 72, Enter: 50 }[event.key];
  if (next !== undefined) { event.preventDefault(); resizeSplit(next); }
});

let selectionText = '', cardText = '';
const cardButton = $('.modes [data-mode=card]');
function rememberSelection() {
  if (!guide && mode === 'card') return;
  const selection = window.getSelection();
  if (mode === 'split' && document.activeElement === source) {
    selectionText = source.value.slice(source.selectionStart, source.selectionEnd).trim();
  } else if (selection && !selection.isCollapsed) {
    selectionText = article.contains(selection.anchorNode) && article.contains(selection.focusNode)
      ? selection.toString().trim() : '';
  } else if (article.contains(document.activeElement)) selectionText = '';
  if (guide && selectionText) {
    cardText = selectionText.replace(/\s+/g, ' ');
    drawCard();
  }
}
document.addEventListener('selectionchange', rememberSelection);
source.addEventListener('select', rememberSelection);
cardButton.addEventListener('pointerdown', rememberSelection);
document.addEventListener('pointerdown', event => {
  if (!cardButton.contains(event.target)) selectionText = '';
});
const canvas = $('canvas');
function drawCard() {
  const style = getComputedStyle(root);
  const color = name => style.getPropertyValue(`--ui-${name}`).trim();
  const ctx = canvas.getContext('2d');
  ctx.setTransform(2, 0, 0, 2, 0, 0);
  const skin = root.dataset.skin;
  if (skin === 'midnight') {
    const night = ctx.createLinearGradient(0, 0, 360, 300);
    night.addColorStop(0, '#203150');
    night.addColorStop(1, '#101C32');
    ctx.fillStyle = night;
  } else ctx.fillStyle = color('bg');
  ctx.fillRect(0, 0, 360, 300);
  let signature = article.querySelector('h2')?.textContent.trim() || 'Blue Editor';
  const signatureFont = `14px ${style.getPropertyValue('--font-ui')}`;
  ctx.font = signatureFont;
  if (ctx.measureText(signature).width > 285) {
    let prefix = '';
    for (const char of Array.from(signature)) {
      if (ctx.measureText(prefix + char + '…').width > 285) break;
      prefix += char;
    }
    signature = prefix + '…';
  }
  drawQuoteMotif(ctx, skin, ctx.measureText(signature).width > 90 ? 272 : undefined);
  ctx.fillStyle = color('accent');
  ctx.fillRect(297, 0, 20, 46);
  ctx.font = 'bold 62px Georgia';
  ctx.fillText('“', 32, 77);
  ctx.font = `600 21px ${style.getPropertyValue('--font-editor')}`;
  ctx.fillStyle = color('heading');
  const first = article.querySelector('p')?.textContent.trim();
  const excerpt = cardText || (guide ? first : '') || article.querySelector('blockquote')?.textContent || first || article.textContent.trim();
  if (guide) {
    $('#save').disabled = !excerpt;
    $('#example').textContent = cardText ? '换用首段' : '换用引句';
    $('#card-info').textContent = cardText ? '已取选中文字' : first ? '跟随第一段正文' : excerpt ? '首段为空，已取引句或余文' : '先写一句话';
  }
  if (!excerpt && guide) ctx.fillText('写一句话，或选一段文字',36,110);
  let visible = '', truncated = false;
  let line = '';
  let y = 110;
  for (const char of excerpt) {
    if (ctx.measureText(line + char).width > 288) {
      if (y >= 215) {
        while (line && ctx.measureText(line + '…').width > 288) line = [...line].slice(0, -1).join('');
        line += '…';
        truncated = true;
        break;
      }
      visible += line;
      ctx.fillText(line, 36, y);
      line = '';
      y += 35;
    }
    line += char;
  }
  ctx.fillText(line, 36, y);
  ctx.fillStyle = color('accent');
  ctx.fillRect(36, 241, 34, 2);
  ctx.font = signatureFont;
  ctx.fillText(signature, 36, 272);
  canvas.setAttribute('aria-label', `金句卡片：${visible + line}`);
  if (truncated && guide) $('#card-info').textContent = '句子较长，只取前四行';
  else if (truncated) showNote('quote', '句子较长，图片只保留前四行。');
}
document.addEventListener('skinchange', () => { if (guide || mode === 'card') drawCard(); });
$('#save').addEventListener('click', () => {
  canvas.toBlob(blob => {
    if (!blob) return notify('未能生成图片，请重试');
    const link = element('a');
    link.href = URL.createObjectURL(blob);
    link.download = 'Blue Editor 金句.png';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 30000);
  }, 'image/png');
});
function changeMode(next) {
  cancelAnimationFrame(scrollFrame);
  expected = null;
  if (composing) return;
  if (guide) {
    if (next === 'card') rememberSelection();
    if (next === 'wechat') platform = 'wechat';
    toggleOutline(false);
  } else hideNote();
  if (!guide && next === 'card' && mode !== 'card') {
    rememberSelection();
    cardText = selectionText.replace(/\s+/g, ' ');
  } else if (!guide && next !== 'card') cardText = '';
  selectionText = '';
  mode = next;
  bench.dataset.mode = mode;
  $('#hint').textContent = mode === 'card' && cardText ? '已取你选中的句子' : hints[mode];
  for (const button of $$('.modes button')) button.setAttribute('aria-pressed', button.dataset.mode === mode);
  article.onscroll = null;
  render(article);
  if (guide) {
    drawCard();
    if (mode === 'wechat') publish(platform);
    else if (mode === 'daily' && article.scrollTop > 0) article.scrollTop = 0;
    bench.dispatchEvent(new Event('viewchange'));
    return;
  }
  if (mode === 'wechat') {
    render($('#preview'), true);
    showNote('wechat', '外链会放到文末。复制到知乎和掘金请用桌面版。');
  }
  if (mode === 'card') {
    showNote('quote', cardText ? '已用选中的文字制卡。' : '已摘取文中的引句或首段。');
    drawCard();
  }
}
for (const button of $$('.modes button')) button.addEventListener('click', () => changeMode(button.dataset.mode));
bench.addEventListener('keydown', event => {
  if (event.key === 'Escape' && mode === 'immersive') changeMode('daily');
  if (event.key === 'F11') {
    event.preventDefault();
    changeMode(mode === 'immersive' ? 'daily' : 'immersive');
  }
});
function publish(id) {
  platform = id;
  const preview = $('#preview');
  render(preview, id === 'wechat');
  for (const button of $$('[data-publish]')) button.setAttribute('aria-pressed', button.dataset.publish === id);
  $('#platform-note').textContent = id === 'wechat' ? '点上标看文末网址。普通网络图片保留，相对链接只留文字。' : '原链接可以直接打开，不生成脚注。';
  for (const pane of [article,preview]) {
    const target = pane.querySelector('a,sup button');
    if (target) pane.scrollTop += target.getBoundingClientRect().top - pane.getBoundingClientRect().top - 110;
  }
}
if (guide) {
  for (const button of $$('[data-publish]')) button.onclick = () => publish(button.dataset.publish);
  $('#original').onclick = () => { $('#comparison').hidden = !$('#comparison').hidden; };
  changeMode('daily');
  return { changeMode, draft, reveal, toggleOutline,
    quote(text) { cardText = text; drawCard(); },
    replace(value) {
      if (composing) return;
      source.value = value;
      source.dispatchEvent(new Event('input'));
    },
  };
}
const note = $('#try-note');
function hideNote() {
  note.hidden = true;
  $('#try-skins').hidden = true;
}
function showNote(scene, message) {
  note.hidden = false;
  $('#try-note span').textContent = message;
  $('#try-note a').href = `./guide/#task-${scene}`;
  $('#example').hidden = scene !== 'quote' || mode === 'card';
  $('#footnotes').hidden = scene !== 'wechat' || !$('#preview ol');
  $('#try-skins').hidden = scene !== 'themes';
}
$('#example').addEventListener('click', () => {
  window.getSelection()?.removeAllRanges();
  selectionText = '';
  changeMode('card');
});
$('#footnotes').addEventListener('click', () => {
  $('#preview').scrollTop = $('#preview').scrollHeight;
});
const scenarios = {
  'cn-fix': ['daily', '点「一键排版」，看看手记里的数字和标点。再点一次可撤回。', '#typeset', 'h3'],
  split: ['split', '在右侧改源码，左侧同步预览。拖中线调宽，双击恢复等宽。', '#divider'],
  themes: ['daily', '选一种皮肤，看看纸张和字色怎么变。', '#try-skins button'],
  wechat: ['wechat', '外链会放到文末。复制到知乎和掘金请用桌面版。', '#footnotes'],
  quote: ['daily', '选中一句话，点「金句」。也可以直接试试文中的引句。', '#example', 'blockquote'],
};
function applyTryHash() {
  const scene = /^#try=(cn-fix|split|themes|wechat|quote)$/.exec(location.hash)?.[1];
  if (!scene) return hideNote();
  const [next, message, control, anchor] = scenarios[scene];
  changeMode(next);
  showNote(scene, message);
  requestAnimationFrame(() => {
    if (location.hash !== `#try=${scene}` || note.hidden) return;
    const target = anchor && article.querySelector(anchor);
    if (target) article.scrollTop = target.offsetTop - 24;
    bench.scrollIntoView();
    $(control).focus({ preventScroll: true });
  });
}
toggleOutline(!mobile.matches);
changeMode('daily');
applyTryHash();
window.addEventListener('hashchange', applyTryHash);
}
