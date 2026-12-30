import { drawQuoteMotif, mountEditor } from '../editor.js';

const $ = selector => document.querySelector(selector);
const all = selector => [...document.querySelectorAll(selector)];
function node(tag, text, cls) {
  const el = document.createElement(tag);
  if (text != null) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}
function button(label, action) {
  const el = node('button',label);
  el.onclick = () => action(el);
  return el;
}
function row(...items) {
  const el = node('div',null,'row');
  el.append(...items);
  return el;
}
function input(label, value = '') {
  const el = node('input');
  el.setAttribute('aria-label',label);
  el.placeholder = label;
  el.value = value;
  return el;
}
function choices(labels, action, selected = 0) {
  const items = labels.map((label,i) => button(label, () => {
    items.forEach((item,n) => item.setAttribute('aria-pressed',i === n));
    action(i);
  }));
  const group = row(...items);
  if (selected >= 0) items[selected].click();
  return group;
}
const popup = $('#popup');
function modal(title,...content) {
  $('#popup-title').textContent = title;
  $('#modal-body').replaceChildren(...content);
  popup.showModal();
}
$('#close').onclick = () => popup.close();
let timer;
function notify(message) {
  clearTimeout(timer);
  $('#notice').textContent = message;
  timer = setTimeout(() => { $('#notice').textContent = ''; },2600);
}
const bench = $('#try'), article = $('#article'), source = $('#source');
const lesson = $('#lesson'), practice = $('#practice');
bench.hidden = false;
blueSkin.render($('#palette'));
const editor = mountEditor(bench,{guide:true,notify});
$('#take').onclick = () => {
  const file = new Blob([source.value],{type:'text/markdown;charset=utf-8'});
  const a = node('a');
  a.download = '山中来信.md';
  a.href = URL.createObjectURL(file);
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href),30000);
  $('#saved').hidden = false;
};
$('#example').onclick = () => {
  const quote = article.querySelector('blockquote')?.textContent;
  const first = $('#example').textContent === '换用首段';
  if (!first && !quote) return notify('稿件中没有引句，选一段文字试试');
  editor.quote(first ? '' : quote);
  $('#example').textContent = first ? '换用引句' : '换用首段';
};
$('#dock').onclick = event => {
  event.currentTarget.textContent = bench.classList.toggle('right') ? '← 收回左侧' : '停靠右侧 →';
};
const lamp = node('div', null, 'immersive-lamp');
lamp.setAttribute('aria-hidden', 'true');
bench.querySelector('.desk').append(lamp);
bench.dataset.immersiveWing = 'mist';
$('#atmosphere').onclick = event => {
  const desk = bench.dataset.immersiveWing !== 'desk';
  bench.dataset.immersiveWing = desk ? 'desk' : 'mist';
  event.currentTarget.textContent = desk ? '书案' : '晨雾';
};
const focus = $('#focus-mode'), type = $('#type-mode');
function center() {
  if (!bench.classList.contains('typing') || bench.dataset.mode !== 'immersive') return;
  const selection = getSelection();
  const caret = selection.rangeCount && article.contains(selection.focusNode) && selection.getRangeAt(0).getBoundingClientRect();
  const r = caret?.height ? caret : article.querySelector('.active')?.getBoundingClientRect();
  if (r) article.scrollTop += r.top + r.height / 2 - article.getBoundingClientRect().top - article.clientHeight / 2;
}
function active(target) {
  const block = target?.closest('#article > *');
  if (!block) return;
  article.querySelector('.active')?.classList.remove('active');
  block.classList.add('active');
  center();
}
article.addEventListener('focusin',e => active(e.target));
article.addEventListener('click',e => active(e.target));
document.addEventListener('selectionchange',center);
for (const [control,cls] of [[focus,'focused'],[type,'typing']]) {
  control.onclick = () => {
    control.setAttribute('aria-pressed',bench.classList.toggle(cls));
    active(article.querySelector('.active') || article.querySelector('p'));
  };
}
const preferences = $('#preferences');
let size = 15.5;
const sizeLabel = node('output');
function zoom(value) {
  size = Math.min(32,Math.max(11,value));
  article.style.fontSize = `${size}px`;
  sizeLabel.textContent = `${size} px`;
}
preferences.append(button('A−',()=>zoom(size-.5)),sizeLabel,button('A+',()=>zoom(size+.5)),button('复位',()=>zoom(15.5)),
  '行距',choices(['1.65','1.82','2.0'],i => { article.style.lineHeight = [1.65,1.82,2][i]; },-1),
  '版心',choices(['680','780','1080','全宽'],i => {
    bench.style.setProperty('--measure',['680px','780px','1080px','100%'][i]);
    bench.classList.toggle('wide',i >= 2);
  },-1),
  button('完成',()=>editor.changeMode('daily')));
function view() {
  const mode = bench.dataset.mode;
  preferences.hidden = true;
  bench.classList.remove('adjust');
  if (mode === 'immersive') active(article.querySelector('p'));
  $('#hint').textContent = ({daily:'练习稿只在本页，刷新后重置',source:'直接修改 Markdown，切回正文看效果',split:'改源码或勾待办，双击中线复位',card:'选中正文，也能换用引句',immersive:'F11 / Esc 退出',wechat:'桌面版 · 发布 / 导出 → 多平台复制'})[mode];
}
bench.addEventListener('viewchange',view);
view();
function openDesk(id) {
  const mode = ({source:'source', split:'split',focus:'immersive',typewriter:'immersive',immersive:'immersive',wechat:'wechat',quote:'card'})[id] || 'daily';
  editor.changeMode(mode);
  if (mode === 'immersive') {
    if (bench.classList.contains('focused') !== (id === 'focus')) focus.click();
    if (bench.classList.contains('typing') !== (id === 'typewriter')) type.click();
  } else if (id === 'outline' || id === 'sidebar') {
    editor.toggleOutline(true);
    if (id === 'sidebar' && !bench.classList.contains('right')) $('#dock').click();
  } else if (id === 'zoom' || id === 'width') {
    preferences.hidden = false;
    bench.classList.add('adjust');
    zoom(size);
  } else if (id === 'cn-fix' || id === 'wysiwyg') {
    article.scrollTop = 0;
    $('#hint').textContent = id === 'cn-fix' ? '点一键排版，看看空格和标点。再点一次撤回。' : '直接点纸上的字就能改，刷新后重置';
  }
  return bench;
}
function navigate(id) { document.getElementById('task-'+id).querySelector('a').click(); }
function commands() {
  const field = input('搜分屏、松烟、EPUB…');
  field.autofocus = true;
  const list = node('div',null,'commands');
  const items = [
    ...all('.shelf article').map(card=>[card.querySelector('h3').textContent,()=>navigate(card.id.slice(5))]),
    ...blueSkin.skins.map(([id,name])=>[name,()=>blueSkin.choose(id),id]),
    ...all('#article :is(h2,h3)').map(h=>[h.textContent,()=>{ bench.scrollIntoView(); editor.reveal(article,h); }]),
    ['检查更新',()=>navigate('update')],
    ['山中来信.md',()=>navigate('wysiwyg')],['大纲停靠到右侧',()=>navigate('sidebar')],['复制选区为 Markdown',()=>navigate('copy')],
  ];
  field.oninput = () => {
    const hits = items.filter(([name])=>name.toLowerCase().includes(field.value.trim().toLowerCase()));
    list.replaceChildren(...hits.map(([name,action,skin])=>{
      const b = button(name,()=>{ popup.close(); action(); });
      if (skin) { b.onpointerenter = ()=>blueSkin.paint(skin); b.onpointerleave = blueSkin.restore; }
      return b;
    }));
    if (!hits.length) list.textContent = '没有匹配项';
  };
  field.onkeydown = e=>{
    if (!e.isComposing && e.key === 'Enter') {
      e.preventDefault();
      list.querySelector('button')?.click();
    }
  };
  field.oninput();
  popup.addEventListener('close',blueSkin.restore,{once:true});
  modal('命令面板',field,list);
}
function outline() {
  const list = node('div',null,'commands');
  const items = all('#article :is(h2,h3)').map(h=>button(h.textContent,()=>{
    popup.close();
    bench.scrollIntoView();
    editor.reveal(article,h);
  }));
  list.append(...items,button('停靠右侧',()=>{ popup.close(); navigate('sidebar'); }));
  list.onkeydown = e=>{
    if (['ArrowUp','ArrowDown'].includes(e.key)) {
      e.preventDefault();
      const buttons = [...list.children];
      buttons[(buttons.indexOf(e.target)+(e.key === 'ArrowUp' ? -1 : 1)+buttons.length)%buttons.length].focus();
    }
  };
  if (items[0]) items[0].autofocus = true;
  modal('大纲目录',list);
}
document.addEventListener('keydown',e=>{
  if (e.isComposing || popup.open || e.defaultPrevented || e.target.matches('input,select')) return;
  const key = e.key.toLowerCase();
  if (key === 'f11') { e.preventDefault(); navigate(bench.dataset.mode === 'immersive' ? 'wysiwyg' : 'immersive'); return; }
  if (key === 'escape' && bench.dataset.mode === 'immersive') editor.changeMode('daily');
  if (!e.ctrlKey && !e.metaKey) return;
  if (key === 'j') { e.preventDefault(); outline(); }
  if (key === 'k' || (key === 'p' && e.shiftKey)) { e.preventDefault(); commands(); }
  if ((e.key === '0' || e.code === 'Digit0') && e.altKey && e.shiftKey && $('#rescue')) { e.preventDefault(); $('#rescue').click(); }
});

function callout() {
  const box = node('div',null,'callout');
  let n = 0;
  const types = [['ⓘ 说明','note'],['◇ 提示','tip'],['△ 注意','warning'],['☆ 重点','important'],['⚠ 警示','caution']];
  const label = button('',()=>{
    const [text,id] = types[n++%types.length];
    label.textContent = text+'  ↻';
    box.style.setProperty('--tint',`var(--callout-${id})`);
  });
  label.click();
  box.append(label,node('p','天黑前过石桥。点左上角标题，换一种提示。'));
  return box;
}
function table() {
  const box = node('div',null,'matrix'), sheet = node('table');
  let x = 1, y = 1;
  function cell(tr,text) {
    const td = tr.insertCell();
    td.contentEditable = 'plaintext-only';
    td.textContent = text;
    td.onfocus = ()=>{ x = td.cellIndex; y = tr.rowIndex; box.classList.add('editing'); };
  }
  for (const line of [['地点','时间','所见'],['渡口','清晨','小舟'],['茶亭','午后','树影']]) {
    const tr = sheet.insertRow();
    line.forEach(text=>cell(tr,text));
  }
  const bar = row(button('＋ 行',()=>{
    const tr = sheet.insertRow(y+1);
    for (let i=0;i<sheet.rows[0].cells.length;i++) cell(tr,'');
    tr.cells[x].focus();
  }),button('− 行',()=>{
    if (sheet.rows.length>1) sheet.deleteRow(y);
    y = Math.min(y,sheet.rows.length-1);
  }),button('＋ 列',()=>{
    for (const tr of sheet.rows) { cell(tr,''); tr.cells[x].after(tr.lastElementChild); }
    sheet.rows[y].cells[x+1].focus();
  }),button('− 列',()=>{
    if (sheet.rows[0].cells.length>1) for (const tr of sheet.rows) tr.deleteCell(x);
    x = Math.min(x,sheet.rows[0].cells.length-1);
  }),button('删表',b=>{
    if (b.textContent === '确认删表') box.replaceChildren(button('重新插入',()=>box.replaceWith(table())));
    else b.textContent = '确认删表';
  }));
  box.append(bar,sheet);
  return box;
}
function diagram(kind = 0) {
  function svg(tag,attrs,text) {
    const el = document.createElementNS('http://www.w3.org/2000/svg',tag);
    for (const [key,value] of Object.entries(attrs)) el.setAttribute(key,value);
    if (text) el.textContent = text;
    return el;
  }
  const graph = svg('svg',{viewBox:'0 0 560 200',role:'img','aria-label':['从初稿到发布的流程图','作者和读者的时序图','山中来信思维导图'][kind],class:'graph'});
  const label = (x,y,text)=>graph.append(svg('text',{x,y},text));
  const box = (x,y,text)=>{ graph.append(svg('rect',{x:x-65,y:y-21,width:130,height:42,rx:5})); label(x,y+6,text); };
  const path = d=>graph.append(svg('path',{d}));
  if (kind === 0) {
    path('M145 90H200l-8 -5m8 5l-8 5M360 90H415l-8 -5m8 5l-8 5M280 140V177H80V111l-5 8m5 -8l5 8');
    graph.append(svg('polygon',{points:'200,90 280,40 360,90 280,140'}));
    box(80,90,'写初稿'); label(280,96,'读着顺吗？'); box(480,90,'发布'); label(388,77,'顺'); label(174,165,'再改改');
  } else if (kind === 1) {
    path('M94 53V190M466 53V190M94 100H466l-9 -6m9 6l-9 6M466 160H94l9 -6m-9 6l9 6');
    box(94,32,'作者'); box(466,32,'读者'); label(280,90,'寄出山中来信'); label(280,150,'回信');
  } else {
    path('M148 100C190 100 190 40 220 40M148 100C190 100 190 160 220 160M350 40H410M350 160H410');
    box(83,100,'山中来信'); box(285,40,'清晨'); box(285,160,'午后'); box(475,40,'渡口'); box(475,160,'茶亭');
  }
  return graph;
}
function mermaid() {
  const view = node('div');
  const tabs = choices(['流程图','时序图','思维导图'],i=>view.replaceChildren(diagram(i)));
  const large = button('查看大图',()=>{
    const frame = node('div',null,'pan'), graph = view.firstChild.cloneNode(true);
    frame.append(graph);
    let scale = 1, x = 0, y = 0;
    function paint(value) {
      scale = Math.max(.5,Math.min(5,value));
      graph.style.transform = `translate(${x}px,${y}px) scale(${scale})`;
    }
    frame.onpointerdown = e=>frame.setPointerCapture(e.pointerId);
    frame.onpointermove = e=>{
      if (!frame.hasPointerCapture(e.pointerId)) return;
      x += e.movementX; y += e.movementY; paint(scale);
    };
    frame.onwheel = e=>{ if (e.ctrlKey || e.metaKey) { e.preventDefault(); paint(scale - Math.sign(e.deltaY)*.25); } };
    modal('图表预览',row(button('缩小',()=>paint(scale-.25)),button('放大',()=>paint(scale+.25)),button('适宽',()=>{x=y=0;paint(1);}),'按住拖动'),frame);
  });
  tabs.append(large);
  practice.append(tabs,view,node('small','这里用 SVG 展示三种示例。桌面版支持 9 种 Mermaid 图表，可以导出 SVG 和 PNG。'));
}
function slash() {
  const field = input('在空行输入 /','/');
  const example = node('div',null,'inserted');
  const page = node('div',null,'inserted');
  const menu = node('div',null,'row');
  const blocks = { h2:()=>node('h2','石桥边'), callout, table, mermaid:()=>diagram(), math:()=>$('#math-example').cloneNode(true),
    h1:()=>node('h1','山中来信'),h3:()=>node('h3','清晨'),h4:()=>node('h4','渡口'),h5:()=>node('h5','停船'),h6:()=>node('h6','记事'),
    code:()=>node('pre','const distance = 6'), quote:()=>node('blockquote','走得慢一点。'), hr:()=>node('hr'), task:()=>{ const check=input('寄信'); check.type='checkbox';return row(check,'寄信'); } };
  function filter() {
    const value = field.value.trim().toLowerCase();
    const matches = Object.keys(blocks).filter(key=>value && ('/'+key).startsWith(value));
    menu.replaceChildren(...matches.map(key=>button('/'+key,()=>{
      const block = blocks[key]();
      block.removeAttribute('id');
      example.remove();
      page.append(block);
      field.value = '/'; filter();
    })));
  }
  field.oninput = filter;
  field.onkeydown = e=>{
    if (e.isComposing) return;
    if (e.key === 'Enter') menu.firstChild?.click();
    if (e.key === 'Escape') { field.value = ''; filter(); }
  };
  filter();
  example.append(node('small','/mermaid · 流程图示例'),diagram());
  practice.append(row(field,button('清空练习',()=>{page.replaceChildren();example.remove();})),menu,page,example);
}
function selection() {
  const paragraph = node('p',article.querySelector('blockquote')?.textContent || '在石桥边等一封信。','selectable');
  const bar = node('div',null,'row float');
  let range;
  function read() {
    const s = getSelection();
    if (!s.rangeCount || s.isCollapsed || !paragraph.contains(s.anchorNode) || !paragraph.contains(s.focusNode)) return;
    range = s.getRangeAt(0).cloneRange();
    bar.hidden = false;
  }
  paragraph.tabIndex = 0;
  paragraph.onpointerup = () => requestAnimationFrame(read);
  paragraph.onkeyup = read;
  paragraph.onselectstart = ()=>{ bar.hidden = true; };
  for (const [label,tag] of Object.entries({'加粗':'strong','斜体':'em','删除线':'del','行内代码':'code','引用块':'blockquote','链接':'a','金句卡':'canvas'})) {
    bar.append(button(label,()=>{
      if (!range || range.collapsed) return;
      if (tag === 'canvas') { const text = range.toString(); navigate('quote'); editor.quote(text); return; }
      const mark = node(tag,range.toString());
      if (tag === 'a') { mark.href = 'https://www.iplant.cn/'; mark.target = '_blank'; mark.rel = 'noopener noreferrer'; }
      range.deleteContents(); range.insertNode(mark); range.selectNodeContents(mark);
    }));
  }
  bar.hidden = true;
  practice.append(button('选中整句',()=>{ getSelection().selectAllChildren(paragraph); read(); }),bar,paragraph,node('small','试着选几个字。链接示例指向中国植物志。'));
}
function heading() {
  const page = node('div');
  let level = 3, text = '石桥边';
  function render(n) {
    level = Math.max(0,n);
    const title = node(level ? 'h'+level : 'p',text);
    title.contentEditable = 'plaintext-only';
    title.oninput = ()=>{ text = title.innerText; };
    title.onkeydown = e=>{
      const s = getSelection();
      if (e.isComposing || e.key !== 'Backspace' || !s.isCollapsed || s.anchorOffset !== 0 || !level) return;
      e.preventDefault(); render(level-1); page.lastChild.focus(); getSelection().collapse(page.lastChild,0);
    };
    page.replaceChildren(node('small',level ? `H${level}` : '正文'),title);
  }
  render(level);
  practice.append(row(...[1,2,3,4,5,6].map(n=>button('H'+n,()=>render(n))),button('Backspace',()=>render(level-1))),page);
}
function badges() {
  const line = row(node('b','Blue Editor'),node('b','MIT'));
  line.classList.add('badges');
  const details = node('details');
  details.open = true;
  details.append(node('summary','随信附上路线'),node('p','从渡口沿溪往上，穿过松林就是茶亭。'));
  const code = node('pre');
  practice.append(choices(['横排','居中'],i=>{
    line.classList.toggle('middle',!!i);
    const images = '![Blue Editor](blue.svg) ![MIT](mit.svg)';
    code.textContent = (i ? `<div align="center">\n\n${images}\n\n</div>` : images)+'\n<details><summary>随信附上路线</summary>从渡口沿溪往上，穿过松林就是茶亭。</details>';
  },1),line,details,code);
}
function math() {
  const sample = $('#math-example').cloneNode(true);
  sample.removeAttribute('id');
  const latex = node('pre','直角边分别是 $a$ 和 $b$，斜边长 $c$。\n$$c=\\sqrt{a^2+b^2}$$');
  practice.append(choices(['公式预览','查看源码'],i=>{ sample.hidden = !!i; latex.hidden = !i; }),sample,latex);
}
function paste() {
  const canvas = node('canvas');
  canvas.width = 760; canvas.height = 240;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#dceef2'; ctx.fillRect(0,0,760,240);
  for (let i=0;i<3;i++) {
    ctx.fillStyle = ['#b2d1d1','#83a9ae','#466d7a'][i];ctx.beginPath();ctx.moveTo(0,240);
    for (let x=0;x<=760;x++) ctx.lineTo(x,90+i*55+Math.sin(x/68+i*2)*46+Math.sin(x/16)*5);
    ctx.lineTo(760,240);ctx.fill();
  }
  const width = input('图片宽度'); width.type='range';width.min='80';width.max='760';width.value='360';
  const out = node('output');
  width.oninput = ()=>{canvas.style.width = width.value+'px'; out.textContent = width.value+' px';};width.oninput();
  let request = 0;
  async function display(file) {
    if (!file || !/^image\/(png|jpeg|webp|gif)$/.test(file.type) || file.size>10000000) return notify('请使用 10 MB 以内的 PNG、JPEG、WebP 或 GIF');
    const id = ++request;
    try {
      const image = await createImageBitmap(file);
      if (id === request && canvas.isConnected) {
        canvas.height = Math.min(1500,Math.max(1,760*image.height/image.width));
        ctx.drawImage(image,0,0,760,canvas.height);
      }
      image.close();
    } catch { notify('读不到这张图片'); }
  }
  canvas.tabIndex = 0;
  canvas.ondragover = e=>e.preventDefault();
  canvas.ondrop = e=>{ e.preventDefault();display(e.dataTransfer.files[0]); };
  canvas.onpaste = e=>{e.preventDefault();display(e.clipboardData.files[0]);};
  practice.append(node('p','拖到下图，或点图后粘贴。此处只在本页试尺寸。'),canvas,row(width,out),node('small','桌面版先保存文稿，插图放在同目录的「文档名.assets」。超过 180 KiB 的普通图片尝试转 WebP，最宽 1920 像素。变大、转换失败、小图、GIF 和 SVG 都保留原图。'));
}
let draftListener;
function watchDraft(refresh) {
  draftListener = refresh;
  bench.addEventListener('draftchange',refresh);
  refresh();
}
function find() {
  const from = input('查找','秋天'), to = input('替换为','初雪');
  const out = node('p');
  let undo;
  function show() {
    const start = from.value ? source.value.indexOf(from.value) : -1;
    if (start < 0) { out.textContent = '没有找到匹配文字'; return; }
    out.replaceChildren(source.value.slice(Math.max(0,start-22),start),node('mark',from.value),source.value.slice(start+from.value.length,start+from.value.length+22));
  }
  function replace(all) {
    if (!from.value || !source.value.includes(from.value)) return;
    const original = source.value;
    const count = all ? original.split(from.value).length-1 : 1;
    if (original.length+count*to.value.length>1000000) return notify('替换内容太长，请缩短');
    const next = original[all?'replaceAll':'replace'](from.value,()=>to.value);
    undo = {original,next};
    editor.replace(next);
  }
  from.oninput = show;
  watchDraft(show);
  practice.append(row(from,to),row(button('替换一处',()=>replace(false)),button('全部替换',()=>replace(true)),button('撤销替换',()=>{
    if (undo?.next !== source.value) return notify('稿件已变化或没有可撤销的替换');
    editor.replace(undo.original);undo = null;
  })),out,node('small','这里直接修改上方练习稿。'));
}
function reader() {
  const book = $('#book').cloneNode(true);
  book.removeAttribute('id'); book.className = 'reader';
  const pages = [...book.querySelectorAll('section')];
  let size = 18;
  const tabs = choices(pages.map(p=>p.querySelector('h3').textContent),i=>pages.forEach((p,n)=>{p.hidden = n!==i;}));
  function resize(d) { size = Math.min(32,Math.max(12,size+d));book.style.fontSize = size+'px'; }
  const themes = button('深色阅读',b=>{ b.textContent = book.classList.toggle('dark') ? '浅色阅读' : '深色阅读'; });
  practice.append(tabs,book,row(button('A−',()=>resize(-2)),button('A+',()=>resize(2)),themes,$('#task-epub a[download]').cloneNode(true)));
}
function exportsDemo() {
  const note = node('p'), grid = node('div',null,'export-grid'), privacy = node('small');
  const names = ['Word · .docx','EPUB 3','单文件 HTML','无页眉页脚 PDF'];
  const tips = ['适合改稿和批注。公式无法转换时保留 LaTeX。','保存后可离线阅读，缺图会标出。','双击即可打开，外链图片仍需联网。','Windows 直接生成 A4。macOS 在打印面板取消页眉页脚。'];
  const options = names.map((name,i)=>button(name,b=>{
    options.forEach(x=>x.setAttribute('aria-pressed',x===b));
    note.replaceChildren(tips[i]);
    if (i === 1 || i === 3) note.append(button(i===1 ? '翻看样书' : '看 PDF 成品',()=>navigate(i===1?'epub':'pdf')));
  }));
  grid.append(...options);
  options[0].disabled = options[1].disabled = true;
  practice.append(node('p','桌面版导出练习 · 假设刚上传了一张图，请先选 Word 和 EPUB 共用的当次图片方式。'),
    choices(['使用上传前的本地图片','仅用外链'],i=>{
      options[0].disabled = options[1].disabled = false;
      privacy.textContent = i ? '需要联网。防盗链或断网可能导致缺图。' : '原图可能带拍摄信息，或未做水印、裁剪和脱敏。';
    },-1),privacy,grid,note);
}
function copy() {
  const code = node('pre');
  const text = node('textarea');
  text.setAttribute('aria-label','选中一段 Markdown');
  const result = node('output');
  watchDraft(()=>{
    text.value = source.value;
    code.textContent = article.querySelector('pre')?.textContent || 'const distance = 6';
    result.textContent = '';
  });
  async function write(value) {
    if (!value) return notify('请在下方源码中选择文字');
    try { await navigator.clipboard.writeText(value); result.textContent = `已复制 ${value.length} 个字符`; }
    catch { result.textContent = `请手动复制\n${value}`; }
  }
  practice.append(code,button('复制纯代码',()=>write(code.textContent)),text,button('复制选区为 Markdown',()=>write(text.value.slice(text.selectionStart,text.selectionEnd))),result);
}
function workspace() {
  const field = input('搜索文件夹','茶亭'), list = node('div'), preview = node('p');
  function show() {
    const files = [['山中来信.md',source.value],['雨后的石桥.md','从茶亭出发，大约三刻钟到石桥。']];
    const hits = [], word = field.value;
    for (const [name,text] of files) text.split('\n').forEach((line,i)=>{
      const at = line.indexOf(word);
      if (at<0 || !word) return;
      hits.push(button(`${name} · 第 ${i+1} 行`,()=>preview.replaceChildren(line.slice(0,at),node('mark',word),line.slice(at+word.length))));
    });
    list.replaceChildren(...hits); preview.textContent = hits.length ? '点文件名查看匹配的句子' : '没有找到';
  }
  field.onkeydown = e=>{ if (e.key==='Enter' && !e.isComposing) show(); };
  const tabs = choices(['单独打开文件','打开所在文件夹'],i=>{
    field.hidden = !i;
    if (i) show();
    else {
      list.replaceChildren(...all('#article h2,#article h3').map(h=>button(h.textContent,()=>{ bench.scrollIntoView();editor.reveal(article,h); })));
      preview.textContent = '只打开文件时不加载父目录，左侧文件页会临时切到大纲。';
    }
  },1);
  practice.append(tabs,row(field,button('搜索',()=>{ tabs.lastChild.click(); })),list,preview);
}
function shortcutExample() {
  const sample = node('div',null,'style-paper');
  const first = article.querySelector('p')?.textContent || '改写一封信';
  practice.append(choices(['富文本正文','正文外或源码模式'],i=>{
    sample.replaceChildren(i ? node('code','山中来信 · 副本.md') : node('del',first));
    sample.append(node('p',document.getElementById(i?'key-saveAs':'key-strike').querySelector('th').firstChild.textContent));
    if (i) sample.append(button('带走这封信 .md',()=>$('#take').click()));
  }),sample);
}
function tabs() {
  const bar = row(), page = node('textarea');
  const docs = [{name:'山中来信.md',text:source.value},{name:'石桥边.md',text:'溪水漫过一小块青石。'}];
  function select(file) {
    bar.replaceChildren(...docs.map(doc=>{
      const b = button(doc.name+(doc.dirty?' •':''),()=>select(doc)); b.setAttribute('aria-pressed',doc===file);return b;
    }),button('＋ 新标签',()=>{
      const next={name:`未命名 ${docs.length-1}.md`,text:''}; docs.push(next);select(next);
    }));
    page.value = file.text; page.setAttribute('aria-label',file.name);
    page.oninput = ()=>{
      file.text = page.value;
      if (!file.dirty) { file.dirty=true;bar.querySelector('[aria-pressed=true]').append(' •'); }
    };
  }
  select(docs[0]); practice.append(bar,page,node('small','在副本里随便写，小圆点表示未保存。'));
}
function cssDemo(id) {
  const paper = node('div',null,'style-paper');
  paper.append(node('h3','山中来信'),node('p',article.querySelector('p')?.textContent));
  const reset = button('急救复位',()=>{ paper.className = 'style-paper'; });reset.id='rescue';
  const mess = button('模拟样式调乱',()=>paper.classList.add('mess'));
  practice.append(row(button('导入 .css 示例',()=>paper.classList.add('tinted')),button('附加字距',()=>paper.classList.toggle('spaced')),mess,reset),paper,node('small','本页只演示预设效果。桌面版在「外观与主题」底部导入主题或附加 CSS。'));
  if (id === 'reset') mess.click();
}
function themes() {
  const swatches = node('div'); swatches.id = 'swatches';
  const follow = input('跟随系统深浅色');follow.type = 'checkbox';follow.dataset.system='';
  follow.onchange = ()=>blueSkin.choose(follow.checked ? 'system' : document.documentElement.dataset.skin);
  const label = node('label'); label.append(follow,' 跟随系统深浅色');
  practice.append(swatches,label,node('p',article.querySelector('p')?.textContent,'style-paper'));
  blueSkin.render(swatches);
}
const illustrations = {
  settings: [['palette','皮肤'],['file','保存'],['sync','更新']],
  mac: [['file','文件'],['edit','编辑'],['tabs','视图'],['window','窗口'],['book','帮助']],
  backup: [['edit','未命名草稿'],['file','文稿和图片'],['folder','Windows'],['folder','macOS']],
  large: [['edit','完整编辑'],['source','单栏源码'],['stop','拒绝读写']],
  startup: [['tabs','两个标签'],['windows','两个窗口'],['stop','退出选项']],
  privacy: [['file','本机文档'],['folder','本机图片'],['sync','联网获取']],
  update: [['sync','自动检查'],['edit','手动检查'],['download','下载安装']],
};
function drawing([icon,label]) {
  const paths = {
    palette:'M12 3a9 9 0 1 0 0 18c7 0-4-8 4-8h3c5 0 3-10-7-10M6 11h1m2-4h1m4 0h1m2 2h1',
    file:'M5 2h10l5 5v15H5zM15 2v6h5M9 12h7m-7 4h5',
    sync:'M4 9A8 8 0 0 1 19 7l2 3V4m0 6h-6M20 15A8 8 0 0 1 5 17l-2-3v6m0-6h6',
    edit:'M4 16 17 3l4 4L8 20l-5 1zM14 6l4 4M12 20h9',
    tabs:'M2 4h20v16H2zM2 9h20M12 4v5M8 13h8m-8 3h5',
    window:'M2 4h20v16H2zM2 9h20M5 6.5h.1M8 6.5h.1M11 6.5h.1',
    windows:'M3 4h14v4M3 4v12h4M7 8h14v12H7zM7 12h14',
    book:'M2 5q5-2 10 1 5-3 10-1v15q-5-2-10 0-5-2-10 0zM12 6v14',
    folder:'M2 5h7l3 3h10v12H2zM2 10h20',source:'M7 7l-5 5 5 5M17 7l5 5-5 5M14 4l-4 16',
    stop:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M6 6l12 12',download:'M12 2v13m-5-5 5 5 5-5M4 15v5h16v-5',
  };
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns,'svg'), path = document.createElementNS(ns,'path');
  svg.setAttribute('aria-hidden','true');svg.setAttribute('viewBox','0 0 24 24');path.setAttribute('d',paths[icon]);svg.append(path);
  const item = node('span');item.append(svg,label);return item;
}
function panel(labels,lines) {
  const result = node('div',null,'style-paper');
  const map = node('div',null,'map');
  const images = illustrations[lesson.dataset.scene].map(drawing);
  map.append(...images);
  const tabs = choices(labels,i=>{
    images.forEach((item,n)=>item.classList.toggle('selected',n===i));
    const [title,text,scene] = lines[i];
    result.replaceChildren(node('h3',title),node('p',text));
    if (scene) result.append(button('看实际效果 →',()=>navigate(scene)));
  });
  practice.append(tabs,map,result);
}
function historyDemo(target) {
  const old = editor.draft;
  const diff = node('div',null,'diff');
  let undo = null;
  function compare() {
    const original = old.split('\n'), current = source.value.split('\n');
    const at = Array.from({length:Math.max(original.length,current.length)},(_,i)=>i).find(i=>original[i]!==current[i]);
    restore.disabled = at === undefined;
    if (restore.disabled) diff.replaceChildren('与初稿相同。先改几个字试试。');
    else diff.replaceChildren(node('del','− '+(original[at] || '（空行）')),node('ins','＋ '+(current[at] || '（空行）')));
    cancel.disabled = undo === null || source.value !== old;
  }
  const change = button('改一句试试',()=>editor.replace(source.value.includes('秋天') ? source.value.replace('秋天','初雪') : source.value+'\n山上落了初雪。'));
  const restore = button('恢复本页初稿',()=>{undo=source.value; editor.replace(old);});
  const cancel = button('撤回恢复',()=>{if (undo!==null && source.value===old) editor.replace(undo);undo=null;compare();});
  target.append(node('small','本页练习稿 · 显示首处差异，恢复会替换整封信。'),diff,row(change,restore,cancel));
  bench.addEventListener('draftchange',compare);
  compare();
}
// 批注只记录各段的字符范围和当时的摘录，标记不写回正文。
function review() {
  const title = '山中来信 · 修订方案';
  const chapters = ['清晨的渡口','穿过松林','石桥边的回信'];
  const text = [
    '清晨的河岸很美。第一班渡船离了岸，船尾拖出一道细细的白线。',
    '走得慢一点，才能听见竹叶上的雨，落了第二遍。',
    '我在石桥边坐了很久，挑了一张明信片，把今天的山色寄给你。',
  ];
  const revisions = [
    ['很美','映着一弯浅金色的晨光','浮着一层淡金色的晨雾'],
    ['走得慢一点','放慢脚步','把脚步放轻'],
    ['很久','半个钟头','一盏茶的工夫'],
  ];
  const notes = [];
  let baseline, changes = [], current = 0, pending, editing = false, comparing = false, raw = false, sent = false;
  const paper = node('article',null,'review-paper'), side = node('aside',null,'review-side');
  const body = node('div',null,'review-body'), markdown = node('pre',null,'review-source');
  const heading = node('small'), banner = node('div',null,'review-banner row'), count = node('output');
  const comments = node('div',null,'review-notes'), excerpt = node('small'), opinion = input('写下修改意见，回车保存');
  const feedback = node('output'), preview = node('details',null,'review-preview'), list = node('pre');
  const lock = button('只读审阅',()=>setMode(false)), edit = button('顺手编辑',()=>setMode(true));
  const code = button('看纯 Markdown 源码',()=>{ raw = !raw; render(); });
  const reset = button('重置演练',()=>{ practice.replaceChildren(); review(); practice.querySelector('button').focus(); });
  const start = button('给选中文字写批注',()=>{
    const selection = getSelection();
    if (!selection.rangeCount || selection.isCollapsed || !body.contains(selection.anchorNode) || !body.contains(selection.focusNode)) {
      return notify('请先在正文中拖选文字，也可以点下划线句子');
    }
    const range = selection.getRangeAt(0), parts = [];
    for (const [i,p] of [...body.querySelectorAll('p')].entries()) {
      if (!range.intersectsNode(p)) continue;
      const prefix = document.createRange();
      prefix.selectNodeContents(p);
      function offset(container,pos,fallback) {
        if (!p.contains(container)) return fallback;
        prefix.setEnd(container,pos);
        return prefix.toString().length;
      }
      const from = offset(range.startContainer,range.startOffset,0), to = offset(range.endContainer,range.endOffset,text[i].length);
      if (to>from) parts.push({i,from,to});
    }
    if (!parts.length) return notify('请选中一段正文');
    compose(parts);
  });
  start.onpointerdown = e=>e.preventDefault();
  const quick = button('选一句试试写批注',()=>preset(notes.some(n=>n.parts[0].i===0) ? 1 : 0));
  const tools = row(start,quick);
  const save = button('保存批注',()=>{
    if (!opinion.value.trim()) return opinion.focus();
    notes.push({...pending, request:opinion.value.trim()});
    invalidate();
    closeForm(); render();
    comments.lastChild.querySelector('button').focus();
  });
  const form = node('div',null,'review-form');
  form.append(excerpt,opinion,row(save,button('取消',()=>{ closeForm(); quick.focus(); })));
  opinion.onkeydown = e=>{
    if (e.isComposing) return;
    if (e.key==='Enter') save.click();
    if (e.key==='Escape') { closeForm(); quick.focus(); }
  };
  function closeForm() {
    pending = null; form.hidden = true; opinion.value = '';
  }
  function preset(i) {
    const to = text[i].search(/[，。！？]/);
    if (!text[i]) return notify('这段已清空，试试拖选其他文字');
    compose([{i,from:0,to:to>0 ? to : text[i].length}]);
  }
  function compose(parts) {
    pending = {parts, quote:parts.map(({i,from,to})=>text[i].slice(from,to)).join('…'), section:parts.map(({i})=>chapters[i]).join(' / ')};
    excerpt.textContent = `「${pending.quote}」`;
    form.hidden = false; opinion.focus();
  }
  function invalidate() {
    sent = false; baseline = null; preview.hidden = true; feedback.textContent = ''; simulate.disabled = true;
  }
  const copyNotes = button('复制修改意见给 AI', async ()=>{
    const snapshot = baseline = [...text];
    const content = ['# 修改意见','文件路径：文稿/山中来信.md',...notes.map((n,i)=>`## ${i+1}. ${n.section}\n- 原文：${n.quote}\n- 修改要求：${n.request}`)].join('\n\n');
    list.textContent = content; preview.hidden = false; preview.open = true;
    sent = true; simulate.disabled = false;
    let result;
    try { await navigator.clipboard.writeText(content); result = '已复制，已记录上次审阅基准'; }
    catch { result = '请手动复制下方清单，演练已记下本次原稿'; }
    if (snapshot===baseline) feedback.textContent = result;
  });
  // 演练只替换样稿里的词，保留访客自己写的部分。每轮都与复制时的快照比较。
  const simulate = button('模拟 Agent 改稿',()=>{
    closeForm(); raw = false;
    baseline.forEach((original,i)=>{
      const [first,second,third] = revisions[i];
      const [before,after] = original.includes(first) ? [first,second] : original.includes(second) ? [second,third] : [third,second];
      const from = original.indexOf(before);
      if (from<0) return;
      changes.push({i,from,before,after});
      replace(i,from,before.length,after);
    });
    if (!changes.length) return notify('样稿中的示例用词已被改写，重置后可再试');
    render(); banner.scrollIntoView({block:'nearest'}); toggleDiff.focus();
  });
  function replace(i,from,length,after) {
    const end = from+length, delta = after.length-length;
    for (const note of notes) for (const part of note.parts) {
      if (i!==part.i || part.to<=from) continue;
      if (part.from>=end) { part.from+=delta; part.to+=delta; }
      else {
        note.updated = true;
        part.from = Math.min(part.from,from);
        part.to = Math.max(part.to,end)+delta;
      }
    }
    text[i] = text[i].slice(0,from)+after+text[i].slice(end);
  }
  const handoff = row(copyNotes,simulate);
  const toggleDiff = button('查看本轮差异',()=>{
    comparing = raw || !comparing; raw = false; render();
    if (comparing) locate(0);
  });
  const prev = button('上一处',()=>locate(current-1)), next = button('下一处',()=>locate(current+1));
  const done = button('标为已阅',()=>{
    sent = false; baseline = [...text]; changes = []; comparing = false; raw = false; preview.open = false;
    feedback.textContent = '本轮已阅，已更新审阅基准'; render(); lock.focus();
  });
  const message = node('span');
  banner.append(message,toggleDiff,prev,count,next,done);
  function locate(index) {
    current = (index+changes.length)%changes.length;
    count.textContent = `${current+1} / ${changes.length}`;
    const items = body.querySelectorAll('.review-change');
    items.forEach((el,i)=>el.classList.toggle('current',i===current));
    items[current].focus({preventScroll:true});
    items[current].scrollIntoView({block:'nearest'});
  }
  function setMode(value) {
    if (value!==editing) closeForm();
    editing = value; raw = false; render();
    if (editing) body.querySelector('textarea').focus();
  }
  function paragraph(i) {
    if (editing) {
      const field = node('textarea'); field.value = text[i]; field.setAttribute('aria-label',chapters[i]);
      field.oninput = ()=>{
        const old = text[i], value = field.value;
        let left=0, right=0;
        while (left<old.length && old[left]===value[left]) left++;
        while (right<Math.min(old.length,value.length)-left && old.at(-1-right)===value.at(-1-right)) right++;
        replace(i,left,old.length-left-right,value.slice(left,value.length-right));
        invalidate(); renderNotes();
      };
      return field;
    }
    const p = node('p');
    if (comparing) {
      const change = changes.find(c=>c.i===i);
      if (!change) p.textContent = text[i];
      else {
        const {from,before,after} = change, diff = node('span',null,'review-change');
        diff.tabIndex = -1; diff.append(node('del',before),node('ins',after));
        p.append(text[i].slice(0,from),diff,text[i].slice(from+after.length));
      }
      return p;
    }
    // 按所有批注边界分段，重叠的摘录也能分别定位。序号由 CSS 显示，不计入选区。
    const ranges = notes.flatMap((n,index)=>n.parts.filter(part=>part.i===i).map(part=>({...part,index})));
    const stops = new Set([0,text[i].length,...ranges.flatMap(r=>[r.from,r.to])]);
    const cut = i<2 && !changes.length ? text[i].search(/[，。！？]/) : -1;
    const sample = node('span',null,'review-sentence');
    if (cut>0) {
      stops.add(cut); p.append(sample);
      sample.onclick = ()=>{ if (getSelection().isCollapsed) preset(i); };
    }
    let start = 0;
    for (const end of [...stops].sort((a,b)=>a-b)) {
      if (start===end) continue;
      const active = ranges.filter(r=>r.from<=start && r.to>=end);
      const target = end<=cut ? sample : p, piece = text[i].slice(start,end);
      if (!active.length) target.append(piece);
      else {
        const mark = node('mark',piece);
        mark.dataset.notes = active.map(r=>r.index).join(' ');
        mark.dataset.number = active.filter(r=>r.to===end && notes[r.index].parts.at(-1).i===i).map(r=>number(r.index)).join('');
        target.append(mark);
      }
      start = end;
    }
    return p;
  }
  function number(i) { return i<20 ? String.fromCodePoint(0x2460+i) : `(${i+1})`; }
  function renderNotes() {
    comments.replaceChildren();
    if (!notes.length) comments.append(node('small','点正文中有下划线的句子，或拖选几个字，写下你想怎么改。'));
    notes.forEach((note,index)=>{
      const card = node('div',null,'review-note');
      const jump = button('',()=>{
        if (editing || raw) setMode(false);
        const change = changes.findIndex(c=>note.parts.some(part=>part.i===c.i && part.from<c.from+c.after.length && part.to>c.from));
        if (comparing && change>=0) return locate(change);
        if (comparing) { comparing = false; render(); }
        for (const mark of body.querySelectorAll('mark')) mark.classList.toggle('selected',mark.dataset.notes.split(' ').includes(String(index)));
        const target = body.querySelector('mark.selected') || body.querySelectorAll('p')[note.parts[0].i];
        target.scrollIntoView({block:'nearest'});
      });
      jump.append(node('b',`${number(index)} ${note.section}`),node('small','「'+note.quote+'」'),node('span',note.request));
      if (note.updated) jump.firstChild.append(node('small','原文已更新','review-updated'));
      const remove = button('删除',()=>{ notes.splice(index,1); invalidate(); render(); });
      remove.disabled = !!changes.length || editing;
      card.append(jump,remove); comments.append(card);
    });
  }
  function render() {
    const changed = changes.length>0;
    lock.setAttribute('aria-pressed',!editing); edit.setAttribute('aria-pressed',editing);
    heading.textContent = editing ? '直接改写下方段落，再切回审阅' : '正文已锁定';
    edit.disabled = changed; code.setAttribute('aria-pressed',raw);
    banner.hidden = !changed;
    message.textContent = `外部文件已更新 · 较上次审阅共 ${changes.length} 处变化`;
    toggleDiff.textContent = comparing && !raw ? '仅看终稿' : '查看本轮差异';
    for (const el of [prev,next,count]) el.hidden = !comparing || raw;
    tools.hidden = editing || changed || raw;
    handoff.hidden = feedback.hidden = changed;
    simulate.disabled = !sent || changed || editing;
    copyNotes.disabled = !notes.length || changed || editing;
    body.hidden = raw; markdown.hidden = !raw;
    markdown.textContent = `# ${title}\n\n`+chapters.map((name,i)=>`## ${name}\n\n${text[i]}`).join('\n\n');
    body.replaceChildren(node('h3',title));
    chapters.forEach((name,i)=>body.append(node('h4',name),paragraph(i)));
    if (comparing && !raw) body.querySelectorAll('.review-change')[current]?.classList.add('current');
    renderNotes();
  }
  const bar = row(lock,edit,heading,code,reset); bar.classList.add('review-bar');
  list.tabIndex = markdown.tabIndex = 0;
  preview.append(node('summary','修改意见预览 · Markdown'),list);
  paper.append(body,markdown,tools);
  side.append(node('strong','批注'),form,comments,handoff,feedback,preview);
  const spread = node('div',null,'review-spread'); spread.append(paper,side);
  practice.append(bar,banner,spread);
  closeForm(); invalidate(); render();
}

const cardExample = `# 山路手记

从渡口到山顶，一路记下十二件小事。下次进山，记得把这张清单带上。

## 沿溪而上

> 好的路线，给迷路也留一点时间。

1. 趁船还没开，先到渡口的小店买一份热腾腾的糯米饭。
2. 沿石阶向上走，找一找桥墩上去年夏天留下的水印。
3. 过桥向左，在岔口那棵老樟树下等齐同行的人。
4. 听见竹林里的水声就停一停，抬头找一找山雀的窝。
5. 走到茶亭，把随身的水壶添满，再装两片新摘的薄荷叶。
6. 在亭子里写一张明信片，寄给没能一起来的朋友。

---

## 等风来

7. 雾还没散，先把背包放下，等第一缕阳光照到山脊上。
8. 找一块平整的石头，坐下来画一画远处的梯田。
9. 把风吹过松林的声音录下来，回家慢慢听。
10. 记下石壁上野花的颜色，回去翻翻植物图鉴。
11. 离开前回头看一眼，把用过的纸和果皮都装进背包。
12. 赶在最后一班船之前回到渡口，和船夫道一声晚安。`;

// 试写台只提供 Markdown 字符串。先保留段落、列表序号和分页点，再按实际字体量行。
function cardBlocks(markdown) {
  const blocks = [];
  let title, fence, omitted = 0, table = false, ordinal = 0;
  function placeholder(kind) {
    omitted++;
    blocks.push({kind:'reference',text:`〔${kind}，请看原稿〕`});
  }
  for (let line of markdown.split('\n')) {
    line = line.trim();
    if (fence) { if (line.startsWith(fence)) fence = ''; continue; }
    if (!line) continue;
    if (/^(```|~~~|\$\$)/.test(line)) {
      if (!/^\$\$.+\$\$$/.test(line)) fence = line.startsWith('$$') ? '$$' : line.slice(0,3);
      placeholder(line.startsWith('$$') ? '公式' : '代码块'); continue;
    }
    if (line.startsWith('|')) { if (!table) placeholder('表格'); table = true; continue; }
    table = false;
    if (/^---+$/.test(line)) { blocks.push({kind:'break'}); continue; }
    line = line.replace(/!\[[^\]]*\]\([^)]*\)/g,()=>{ omitted++; return '〔配图，请看原稿〕'; })
      .replace(/\[([^\]]+)\]\([^)]*\)/g,'$1').replace(/\*\*|`/g,'').trim();
    if (!line) continue;
    const list = line.match(/^(\d+)[.)]\s+/);
    if (!list) ordinal = 0;
    if (!title && /^#\s/.test(line)) { title = line.slice(2); continue; }
    if (/^#{1,6}\s/.test(line)) blocks.push({kind:'heading',text:line.replace(/^#+\s+/,''),section:line.startsWith('## ')});
    else if (line.startsWith('>')) blocks.push({kind:'quote',text:line.replace(/^>\s*/, '')});
    else if (list) {
      ordinal = ordinal ? ordinal+1 : Number(list[1]);
      blocks.push({kind:'item',prefix:ordinal+'.',text:line.slice(list[0].length)});
    } else if (/^[-*+]\s/.test(line)) blocks.push({kind:'item',prefix:'•',text:line.slice(2).replace(/^\[([ xX])\]\s*/,(_,x)=>x===' '?'☐ ':'☑ ')});
    else blocks.push({kind:'body',text:line});
  }
  return {title:title || '山中来信', blocks, omitted};
}

let skinListener;
function multiCard() {
  const canvas = node('canvas'), stage = node('div',null,'card-stage'), pages = row();
  canvas.width = 900; canvas.height = 1200; canvas.setAttribute('role','img');
  const ctx = canvas.getContext('2d'), root = document.documentElement;
  const cover = input('首张封面'), author = input('署名','Blue Editor');
  cover.type = 'checkbox'; cover.checked = true; author.maxLength = 100;
  const label = node('label'); label.append(cover,' 首张封面');
  const signature = node('label','署名 '); signature.append(author);
  const select = node('select'); select.setAttribute('aria-label','分页方式');
  for (const name of ['自动分页','按二级标题','按分隔线']) select.append(node('option',name));
  const method = node('label','分页方式 '); method.append(select);
  const status = node('output'), info = node('small');
  let index = 0, example = false, book, sheets, fonts, color;
  const pad = n=>String(n).padStart(2,'0');
  const sample = button('换一篇带列表的长文示例',b=>{
    example = !example; b.textContent = example ? '换回试写台正文' : '换一篇带列表的长文示例'; refresh();
  });
  const prev = button('←',()=>show(index-1)), next = button('→',()=>show(index+1));
  prev.setAttribute('aria-label','上一页'); next.setAttribute('aria-label','下一页');
  const download = button('下载当前页 PNG',()=>{
    const name = `图文卡片-${pad(index+1)}.png`;
    canvas.toBlob(blob=>{
      if (!blob) return notify('生成失败，请重试');
      const link = node('a'); link.href = URL.createObjectURL(blob); link.download = name; link.click();
      setTimeout(()=>URL.revokeObjectURL(link.href),30000);
    },'image/png');
  });
  download.className = 'action';
  const copyImage = button('复制当前页图片',async ()=>{
    try {
      if (!navigator.clipboard?.write || !window.ClipboardItem) throw Error();
      const data = new Promise((resolve,reject)=>canvas.toBlob(blob=>blob ? resolve(blob) : reject(Error()),'image/png'));
      await navigator.clipboard.write([new ClipboardItem({'image/png':data})]);
      notify('已复制当前页图片');
    } catch { notify('浏览器未能复制图片，请下载当前页 PNG'); }
  });
  const graphemes = new Intl.Segmenter('zh');
  function wrap(value,width,limit=Infinity) {
    const lines = [];
    let line = '';
    for (const {segment} of graphemes.segment(value)) {
      if (line && ctx.measureText(line+segment).width>width) {
        if (lines.length===limit-1) {
          const chars = Array.from(graphemes.segment(line),s=>s.segment);
          while (chars.length && ctx.measureText(chars.join('')+'…').width>width) chars.pop();
          return [...lines,chars.join('')+'…'];
        }
        lines.push(line); line = '';
      }
      line+=segment;
    }
    if (line) lines.push(line);
    return lines;
  }
  function layout() {
    const style = getComputedStyle(root);
    color = key=>style.getPropertyValue('--ui-'+key).trim();
    const family = key=>style.getPropertyValue('--font-'+key);
    fonts = {title:`bold 74px ${family('book')}`,heading:`bold 48px ${family('book')}`,body:`39px ${family('editor')}`,
      reference:`34px ${family('ui')}`,item:`38px ${family('editor')}`,quote:`40px ${family('book')}`,small:`30px ${family('ui')}`};
    sheets = [];
    if (cover.checked) {
      ctx.font = fonts.title;
      const lines = wrap(book.title,734,4).map((text,i)=>({kind:'title',text,y:302+98*i}));
      ctx.font = fonts.body;
      const intro = book.blocks.find(b=>b.kind==='body')?.text || book.blocks.find(b=>b.kind==='quote')?.text || '';
      const top = lines.at(-1).y+115;
      sheets.push([...lines,...wrap(intro,730,4).map((text,i)=>({kind:'body',text,y:top+i*68}))]);
    }
    let page = [], y = 150;
    function flush() {
      if (page.length) sheets.push(page);
      page = []; y = 150;
    }
    for (const block of book.blocks) {
      const {kind,text,prefix,section} = block;
      if ((select.selectedIndex===1 && section) || (select.selectedIndex===2 && kind==='break')) flush();
      if (kind==='break') continue;
      ctx.font = fonts[kind];
      const indent = prefix ? Math.max(64,ctx.measureText(prefix).width+18) : kind==='quote' ? 36 : 0;
      const lines = wrap(text,740-indent), height = kind==='heading' ? 79 : 65;
      if (kind==='heading' && y+height*lines.length>966) flush();
      lines.forEach((line,i)=>{
        if (y>966) flush();
        page.push({kind,text:line,y,indent,prefix:i ? null : prefix}); y+=height;
      });
      y+=26;
    }
    flush();
    if (!sheets.length) sheets.push([]);
    pages.replaceChildren(...sheets.map((_,i)=>button(!i && cover.checked ? '封面' : String(i+1),()=>show(i))));
    show(Math.min(index,sheets.length-1));
  }
  function show(n) {
    index = n;
    const lines = sheets[n], skin = root.dataset.skin, isCover = !n && cover.checked;
    prev.disabled = n===0; next.disabled = n===sheets.length-1;
    [...pages.children].forEach((btn,i)=>btn.setAttribute('aria-pressed',i===n));
    const position = `${pad(n+1)} / ${pad(sheets.length)}`;
    status.textContent = `${blueSkin.skins.find(([id])=>id===skin)[1]} · ${position}`;
    canvas.setAttribute('aria-label',[position,isCover ? '封面' : book.title,...lines.map(l=>(l.prefix || '')+l.text)].join('\n'));
    ctx.fillStyle = color('bg');
    if (skin==='midnight') {
      const night = ctx.createLinearGradient(0,0,900,1200);
      night.addColorStop(0,'#203150'); night.addColorStop(1,'#101C32'); ctx.fillStyle = night;
    }
    ctx.fillRect(0,0,900,1200);
    ctx.font = fonts.small;
    const byline = wrap(author.value.trim() || 'Blue Editor',724,1)[0];
    ctx.save(); ctx.translate(0,450); ctx.scale(2.5,2.5);
    drawQuoteMotif(ctx,skin,ctx.measureText(byline).width>225 ? 272 : undefined); ctx.restore();
    ctx.fillStyle = color('accent'); ctx.fillRect(80,isCover ? 174 : 63,84,6);
    ctx.fillText(position,820-ctx.measureText(position).width,76);
    if (!isCover) ctx.fillText(wrap(book.title,455,1)[0],190,76);
    for (const {kind,text,y,indent=0,prefix} of lines) {
      ctx.font = fonts[kind]; ctx.fillStyle = color('accent');
      if (kind==='quote') ctx.fillRect(80,y-44,6,65);
      if (prefix) ctx.fillText(prefix,80,y);
      ctx.fillStyle = color(({heading:'heading',title:'heading',quote:'accent',reference:'text2'})[kind] || 'text');
      ctx.fillText(text,80+indent,y);
    }
    ctx.fillStyle = color('text2'); ctx.font = fonts.small; ctx.fillText(byline,80,1130);
  }
  function refresh() {
    book = cardBlocks(example ? cardExample : source.value);
    info.textContent = `${book.omitted ? book.omitted+' 处表格、代码、公式或配图请看原稿。' : ''}桌面版还可一键批量导出整套 PNG 到独立新文件夹。`;
    index = 0; layout();
  }
  author.oninput = ()=>show(index);
  select.onchange = cover.onchange = refresh;
  stage.append(prev,canvas,next); pages.classList.add('card-pages');
  const controls = row(method,label,signature,sample); controls.classList.add('card-controls');
  const save = row(status,copyImage,download); save.classList.add('card-actions');
  practice.append(controls,stage,pages,save,info);
  skinListener = layout; document.addEventListener('skinchange',layout);
  watchDraft(refresh);
}

// 按截图内矩形的左、上、宽、高占比定位，图像和标注一起缩放。
const frames = {
  review:[['批注栏',.857,.096,.135,.27],['词级差异',.135,.322,.25,.047],['逐处核对',.617,.064,.218,.044]],
  'multi-card':[['分页与封面',.196,.317,.219,.046],['翻页预览',.414,.77,.17,.043],['批量导出',.706,.819,.1,.046]],
  history:[['选时间',.02,.16,.22,.4],['看红绿差异',.26,.23,.36,.09],['恢复此版本',.77,.91,.21,.07]],
  refresh:[['文件树',.01,.06,.26,.36],['磁盘与当前稿',.30,.28,.35,.10],['保留或加载',.74,.81,.25,.09]],
  picgo:[['打开开关',.87,.21,.08,.11],['核对 36677',.14,.37,.24,.11],['查看连接结果',.04,.54,.52,.10]],
  pdf:[['A4 白底与标题',.07,.04,.44,.11],['印刷配色',.08,.20,.57,.07],['表格与留白',.08,.45,.53,.16]],
  'long-image':[['选择宽度',.02,.20,.19,.065],['检查预览',.09,.34,.48,.32],['保存 PNG',.865,.20,.11,.065]],
};
const images = new IntersectionObserver(entries=>{
  for (const entry of entries) {
    if (!entry.isIntersecting || !entry.target.closest('details').open) continue;
    entry.target.src = entry.target.dataset.src;
    images.unobserve(entry.target);
  }
});
$('#desktop').parentElement.addEventListener('toggle',event=>{
  if (event.target.open) for (const image of all('.lens img:not([src])')) images.observe(image);
});
const lensStyles = new CSSStyleSheet();
document.adoptedStyleSheets = [...document.adoptedStyleSheets,lensStyles];
for (const [id,steps] of Object.entries(frames)) {
  const card = $('#demo-'+id), image = card.querySelector('img');
  const view = node('div',null,'lens'), layer = node('div'), marker = node('span');
  image.before(view); layer.append(image,marker); view.append(layer);
  // 坐标全部来自预置实景图，只切换焦点类，不在元素上写样式。
  steps.forEach(([,x,y,w,h],i)=>{
    const width = Number(image.getAttribute('width')), height = Number(image.getAttribute('height'));
    const scale = Math.min(3.4,.92/w,.43/h*width/height);
    const cx = 100*(x+w/2), cy = 100*(y+h/2), selector = `#demo-${id} .lens .frame-${i}`;
    lensStyles.insertRule(`${selector} span {left:${x*100}%;top:${y*100}%;width:${w*100}%;height:${h*100}%}`);
    lensStyles.insertRule(`${selector} {transform:translate(-${cx}%,-${cy}%) scale(${scale});transform-origin:${cx}% ${cy}%}`);
  });
  const controls = choices([...steps.map(([name])=>name),'全图'],i=>{
    marker.hidden = i===steps.length;
    view.classList.toggle('full',marker.hidden);
    layer.className = marker.hidden ? '' : `frame-${i}`;
  },steps.length);
  view.before(controls);
  if (id === 'history') historyDemo(card);
  if (id === 'refresh') card.append(node('small','保留当前修改会继续暂停自动保存。主动保存成功或加载磁盘版本后才恢复。'));
  if (id === 'long-image') card.append(node('small','整图上限 12,000 像素，超高时从 2× 逐次降 0.25×，1× 仍超限请改用 PDF。'));
}
const demos = {
  review, multiCard,
  slash,selection,heading,mermaid,math,badges,paste,find,copy,table:()=>practice.append(table()),callout:()=>practice.append(callout()),
  epub:reader,export:exportsDemo,search:workspace,newTab:tabs,css:cssDemo,reset:cssDemo,themes,
  command:(_,restoring)=>{ practice.append(button('打开命令面板',commands));if (!restoring) commands(); },
  settings:()=>panel(['外观与主题','写作与文件','更新与关于'],[['皮肤与明暗','切换纸张和墨色，或跟随系统。','themes'],['图片保存','默认按文档分开，可展开本机图床设置。','picgo'],['启动后自动静默检查更新','也可以手动检查。','update']]),
  mac:()=>{
    practice.append(node('div','山中来信.md','traffic'));
    panel(['文件','编辑','视图','窗口','帮助'],[['文件','新建标签、打开文件、保存、打印…','print'],['编辑','查找和替换','find'],['视图','切换源码模式和分屏','split'],['窗口','红黄绿按钮与顶栏垂直居中。'],['帮助','使用帮助与快捷键']]);
  },
  backup:()=>panel(['未命名.md','保存后','Windows 备份','macOS 备份'],[['只有草稿','先按 Ctrl+S 或 ⌘+S。选择不保存直接关闭会清除草稿。'],['山中来信.md ＋ 山中来信.assets','停笔 2 秒自动保存。换电脑请把这两项一起复制。'],['保存并退出后复制数据目录','%APPDATA%\\blue.editor.v1\\'],['保存并退出后复制数据目录','~/Library/Application Support/blue.editor.v1/']]),
  large:()=>panel(['小于 2 MB','2～10 MB','超过 10 MB'],[['正常编辑','正文、分屏、排版与导出均可用。','split'],['单栏源码','从 2,000,000 字节起暂停富文本、自动保存、时光机、大纲和发布导出。请先拆分。'],['拒绝打开或写入','上限是 10,000,000 字节。']]),
  startup:()=>panel(['同窗新标签','新窗口','关闭末标签'],[['窗口一　│ 山中来信.md │ 石桥边.md','Windows 双击 .md，在原窗口加标签。','newTab'],['窗口一 · 山中来信.md　　窗口二 · 石桥边.md','Windows 可以改为单独开窗，macOS 不显示此项。'],['默认保留应用','在写作与文件里开启「关闭最后一个标签页时直接退出应用」。']]),
  privacy:()=>panel(['写文章','插入本地图片','主动联网'],[['仅在本机','文档、设置、草稿和历史都在本机。无需账号，没有云同步。','backup'],['文档名.assets','图床默认关闭，手动开启后才交给本机 PicGo 或 PicList。','picgo'],['这些操作可能联网','检查更新、加载网络图片，以及导出时读取外链图片。']]),
  update:()=>panel(['启动后静默检查','立即检查','手动下载'],[['设置 → 更新与关于','开启自动检查后，启动时静默查询版本。此处是操作示意。'],['底部版本号','也可以在命令面板搜「检查更新」。'],['自动更新失败','点本页顶部「下载」，按系统选择安装包。']]),
};
// 四个入口都打开真实练习，缩略图只使用本页已有文字和主题色。
function previews() {
  const shelves = all('.shelf');
  function tile(i,id,label,...content) {
    const link = node('a',null,'mini mini-'+id);
    link.href='#task-'+id;
    link.setAttribute('aria-label',label);
    const sample = node('span');
    sample.setAttribute('aria-hidden','true');
    sample.append(...content);
    link.append(sample,node('small',label+' →'));
    shelves[i].querySelector('h2').after(link);
  }
  tile(0,'slash','用 / 插入图表',node('code','/mermaid'),node('b','初稿'),node('i','→'),node('b','发布'));
  tile(1,'sidebar','把大纲停靠到右侧',node('span','山中来信'),node('span','大纲\n今天的手记\n沿途的风景'));
  const book = all('#book section');
  tile(2,'epub','翻看 EPUB 样书',node('span',book[0].querySelector('h3').textContent),node('span',book[1].querySelector('h3').textContent));
  tile(3,'history','对照旧稿再恢复',node('del','− 山里的秋天'),node('ins','＋ 山里的初雪'));
}
previews();
export function scene(id,restoring = false) {
  if (draftListener && (id === 'key-strike-example' || /^(task|demo)-/.test(id))) {
    bench.removeEventListener('draftchange',draftListener);
    if (skinListener) { document.removeEventListener('skinchange',skinListener); skinListener = null; }
    draftListener = null;
    lesson.hidden = true;
  }
  const name = id.replace(/^(task|demo)-/,'');
  if (id === 'key-strike-example') {
    lesson.hidden = false;
    $('#lesson-title').textContent = $('#key-strike kbd').textContent;
    $('#description').textContent = '切换光标所在的位置，看看同一个按键的两种用法。';
    $('#related').replaceChildren();practice.replaceChildren();shortcutExample();return lesson;
  }
  if (!/^(task|demo)-/.test(id)) return;
  if ((Object.hasOwn(frames,name) && (id.startsWith('demo-') || !Object.hasOwn(demos,name))) || name==='print') {
    const card = $('#demo-'+(name==='print'?'pdf':name));
    card.closest('details').open = true;
    card.querySelector('button').click();
    if (name==='print') notify($('#key-print').textContent);
    return card;
  }
  if (!Object.hasOwn(demos,name)) return openDesk(name);
  const item = document.getElementById(id);
  $('#lesson-title').textContent = item.querySelector('h3').textContent;
  $('#description').textContent = ({review:'选一句写批注，复制意见，再模拟 Agent 改稿。这里用样稿演示，不会发送内容。',multiCard:'卡片跟随试写台正文。点顶栏的颜色圆点，试试六套纸色和底纹。'})[name] || item.querySelector('p')?.textContent || '';
  $('#related').replaceChildren(item.querySelector('div').cloneNode(true));
  practice.replaceChildren(); lesson.hidden = false; lesson.dataset.scene = name;
  demos[name](name,restoring);
  return lesson;
}
