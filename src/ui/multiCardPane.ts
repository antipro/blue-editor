import '../styles/multiCard.css';
import {
  buildMultiCardFileName, buildMultiCardPlan, multiCardFolderName, renderMultiCardPage, renderMultiCardPngBytes,
  type MultiCardMode, type MultiCardPlan, type MultiCardSource,
} from '../services/multiCard';
import { attachOverlayScrollbar } from './overlayScrollbar';

export interface MultiCardPaneDeps {
  showToast: (message: string) => void;
  pickExportDir: () => Promise<string | null>;
  listDir: (dir: string) => Promise<{ dirs: { name: string }[]; files: { name: string }[] }>;
  createDir: (dir: string, name: string) => Promise<string>;
  writeBinaryFile: (path: string, bytes: Uint8Array) => Promise<void>;
  copyPngBlob: (blob: Blob) => Promise<void>;
  pickSavePath: (name: string, filter: string, extension: string) => Promise<string | null>;
}

let deps: MultiCardPaneDeps | undefined;
let source: MultiCardSource | undefined;
let mounted: { root: HTMLElement; refresh: (keepPage?: boolean) => void } | undefined;

export function initMultiCardPane(next: MultiCardPaneDeps): void {
  deps = next;
}

export function updateMultiCardSource(next: MultiCardSource): void {
  // 同一份稿件只切换皮肤（或重复刷新）时保留当前页；换了标题、正文或文档标识则回到第 1 页。
  // 两边都传了 docKey 时优先按它区分不同目录下的同名同内容稿件，未传时沿用标题 + 正文兼容旧调用。
  const bothHaveDocKey = source?.docKey != null && next.docKey != null;
  const sameDocument = !!source
    && source.title === next.title
    && source.markdown === next.markdown
    && (!bothHaveDocKey || source.docKey === next.docKey);
  source = { ...next };
  mounted?.refresh(sameDocument);
}

export function destroyMultiCardPane(): void {
  mounted?.root.remove();
  mounted = undefined;
  source = undefined;
}

function fileInDir(dir: string, name: string): string {
  // macOS 允许文件夹名中出现反斜杠，不能把它当作路径分隔符。
  const windows = /^Win/i.test(navigator.platform);
  return windows ? dir.replace(/[\\/]+$/, '') + '\\' + name : dir.replace(/\/+$/, '') + '/' + name;
}

export function mountMultiCardPane(container: HTMLElement): void {
  if (!deps) throw new Error('图文卡片面板尚未初始化');
  const io = deps;
  mounted?.root.remove();
  const root = document.createElement('section');
  root.className = 'multi-card';
  root.setAttribute('aria-label', '多页图文卡片');
  root.innerHTML = `
    <div class="mc-tools">
      <label>分页方式<select>
        <option value="auto">自动分页</option>
        <option value="heading">按二级标题</option>
        <option value="hr">按分隔线</option>
      </select></label>
      <label><input type="checkbox" checked>首张封面</label>
      <label>署名<input type="text" maxlength="64" placeholder="Blue Editor"></label>
      <span class="mc-status" role="status"></span>
    </div>
    <div class="mc-stage" role="group" aria-label="卡片预览">
      <button type="button" class="mc-prev" aria-label="上一页">‹</button>
      <canvas width="900" height="1200" role="img" hidden></canvas>
      <button type="button" class="mc-next" aria-label="下一页">›</button>
    </div>
    <nav class="mc-pages" aria-label="选择页码"></nav>
    <div class="mc-actions">
      <button type="button" class="secondary-btn mc-copy">复制当前页</button>
      <button type="button" class="secondary-btn mc-save">保存当前页</button>
      <button type="button" class="primary-btn mc-all">批量导出全部</button>
    </div>`;
  container.append(root);
  const mode = root.querySelector('select')!;
  const cover = root.querySelector<HTMLInputElement>('input[type=checkbox]')!;
  const author = root.querySelector<HTMLInputElement>('input[type=text]')!;
  const status = root.querySelector<HTMLElement>('.mc-status')!;
  const canvas = root.querySelector('canvas')!;
  const pages = root.querySelector('nav')!;
  const button = (name: string) => root.querySelector<HTMLButtonElement>(`.mc-${name}`)!;
  const prev = button('prev'), next = button('next');
  const copy = button('copy'), save = button('save'), all = button('all');
  let plan: MultiCardPlan | undefined;
  let index = 0;
  let busy = false;

  function syncButtons() {
    for (const control of [mode, cover, author]) control.disabled = busy;
    for (const action of [copy, save, all]) action.disabled = busy || !plan;
    all.textContent = plan ? `批量导出全部 ${plan.pages.length} 张` : '批量导出全部';
    prev.disabled = !plan || index === 0;
    next.disabled = !plan || index === plan.pages.length - 1;
  }

  function showPage(target: number) {
    if (!plan || !Number.isInteger(target) || !plan.pages[target]) return;
    const focused = document.activeElement;
    pages.children[index]?.removeAttribute('aria-current');
    index = target;
    renderMultiCardPage(canvas, plan, index, plan.skin);
    const label = `第 ${index + 1} 页，共 ${plan.pages.length} 页`;
    canvas.hidden = false;
    canvas.setAttribute('aria-label', `${label}，${plan.pages[index].lines.map(line => line.text).join(' ')}`);
    status.textContent = label + (plan.hintCount ? ` · ${plan.hintCount} 处内容请看原稿` : '')
      + (plan.coverTitleTruncated ? ' · 封面标题过长，已省略部分文字' : '');
    const active = pages.children[index] as HTMLElement;
    active.setAttribute('aria-current', 'page');
    pages.scrollLeft = active.offsetLeft - (pages.clientWidth - active.offsetWidth) / 2;
    syncButtons();
    if (focused === next && next.disabled && !prev.disabled) prev.focus();
    if (focused === prev && prev.disabled && !next.disabled) next.focus();
  }

  function refresh(keepPage = false) {
    const prevIndex = index;
    pages.replaceChildren();
    canvas.hidden = true;
    plan = undefined;
    index = 0;
    if (source) {
      try {
        plan = buildMultiCardPlan({ ...source, mode: mode.value as MultiCardMode,
          includeCover: cover.checked, author: author.value });
        const fragment = document.createDocumentFragment();
        plan.pages.forEach((page, i) => {
          const marker = document.createElement('button');
          marker.type = 'button';
          marker.dataset.page = String(i);
          marker.setAttribute('aria-label', `第 ${i + 1} 页`);
          marker.textContent = page.kind === 'cover' ? '封面' : String(i + 1);
          fragment.append(marker);
        });
        pages.append(fragment);
        const target = keepPage ? Math.min(prevIndex, plan.pages.length - 1) : 0;
        showPage(Math.max(0, target));
      } catch {
        plan = undefined;
        pages.replaceChildren();
        status.textContent = '卡片生成失败，请重试';
      }
    }
    syncButtons();
  }

  async function output(action: 'copy' | 'save' | 'all') {
    if (busy || !plan) return;
    const snapshot = plan;
    const total = snapshot.pages.length;
    const name = (i: number) => buildMultiCardFileName(snapshot.title, i, total);
    // 关闭面板或更换文档后，不再继续写入下一张。
    const current = () => mounted?.root === root && snapshot === plan;
    let page = action === 'all' ? 0 : index;
    let folder = '';
    busy = true;
    syncButtons();
    try {
      if (action === 'all') {
        const parent = await io.pickExportDir();
        if (!parent || !current()) return;
        const { dirs, files } = await io.listDir(parent);
        const taken = new Set([...dirs, ...files].map(entry => entry.name.toLowerCase()));
        let dir = '';
        // 枚举后仍可能出现同名目录，也可能有列表未显示的同名文件。
        for (let n = 1; current(); n++) {
          const candidate = multiCardFolderName(snapshot.title, n);
          if (taken.has(candidate.toLowerCase())) continue;
          try {
            dir = await io.createDir(parent, candidate);
            folder = candidate;
            break;
          } catch (error) {
            if (!String(error).includes('已存在')) throw error;
          }
        }
        if (!dir || !current()) return;
        for (page = 0; page < total; page++) {
          all.textContent = `正在导出 ${page + 1} / ${total}`;
          const bytes = await renderMultiCardPngBytes(snapshot, page);
          if (!current()) return;
          await io.writeBinaryFile(fileInDir(dir, name(page)), bytes);
          if (!current()) return;
        }
        io.showToast(`已导出 ${total} 张卡片到「${folder}」`);
      } else if (action === 'save') {
        const path = await io.pickSavePath(name(page), 'PNG 图片', 'png');
        if (!path || !current()) return;
        const bytes = await renderMultiCardPngBytes(snapshot, page);
        if (!current()) return;
        await io.writeBinaryFile(path, bytes);
        if (current()) io.showToast(`已保存第 ${page + 1} 页`);
      } else {
        const bytes = await renderMultiCardPngBytes(snapshot, page);
        if (!current()) return;
        await io.copyPngBlob(new Blob([bytes], { type: 'image/png' }));
        if (current()) io.showToast(`已复制第 ${page + 1} 页`);
      }
    } catch {
      if (!current()) return;
      if (action === 'all') {
        io.showToast(folder ? `第 ${page + 1} 页导出失败，已保存 ${page} 张到「${folder}」` : '无法新建导出文件夹，请检查目录权限后重试');
      } else {
        io.showToast(`第 ${page + 1} 页${action === 'copy' ? '复制' : '保存'}失败，请重试`);
      }
    } finally {
      busy = false;
      if (mounted?.root === root) syncButtons();
    }
  }

  mode.addEventListener('change', () => refresh());
  cover.addEventListener('change', () => refresh());
  author.addEventListener('input', () => {
    if (!plan) return;
    plan = { ...plan, author: author.value.trim() || 'Blue Editor' };
    showPage(index);
  });
  prev.addEventListener('click', () => showPage(index - 1));
  next.addEventListener('click', () => showPage(index + 1));
  pages.addEventListener('click', event => {
    if (event.target instanceof HTMLButtonElement) showPage(Number(event.target.dataset.page));
  });
  copy.addEventListener('click', () => void output('copy'));
  save.addEventListener('click', () => void output('save'));
  all.addEventListener('click', () => void output('all'));
  mounted = { root, refresh };
  attachOverlayScrollbar(root.querySelector<HTMLElement>('.mc-stage')!);
  refresh();
}
