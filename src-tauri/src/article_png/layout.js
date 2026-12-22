(async () => {
  'use strict';

  const doc = document.documentElement;
  const body = document.body;
  const articleRoot = document.getElementById('blue-article-root');
  const root = articleRoot || body;
  const toPx = (value) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  };
  const round2 = (value) => Math.round(value * 100) / 100;

  // 1. 等网页字体全部就绪，避免用回退字体量出错误高度
  if (document.fonts && document.fonts.ready) {
    try { await document.fonts.ready; } catch (_) {}
  }

  // 2. 等所有图片完成加载与解码（含 data: 内嵌图片）
  const images = Array.from(document.images || []);
  await Promise.all(images.map((img) => new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const decode = () => {
      if (settled) return;
      if (typeof img.decode === 'function') {
        img.decode().then(finish, finish);
      } else {
        finish();
      }
    };
    if (img.complete) {
      if (img.naturalWidth > 0) decode();
      else finish();
      return;
    }
    img.addEventListener('load', decode, { once: true });
    img.addEventListener('error', finish, { once: true });
    // 兜底：即使图片事件因异常未触发也不至于永久等待
    setTimeout(finish, 3000);
  })));

  // 3. 宽表格与宽公式自适应：按内容真实宽度（含所有后代的最大右边界）等比缩小
  const contentWidth = (el) => {
    const style = window.getComputedStyle(el);
    const padLeft = parseFloat(style.paddingLeft) || 0;
    const padRight = parseFloat(style.paddingRight) || 0;
    return Math.max(0, el.clientWidth - padLeft - padRight);
  };

  // 隐藏的 MathML 副本和 SVG 内部图元（如根号的 path）不代表实际可见范围；
  // 只量它们的容器根元素，避免把正常公式误判为超宽。
  const isNonVisualNode = (node) => {
    if (typeof node.closest === 'function' && node.closest('.katex-mathml')) return true;
    const parent = node.parentElement;
    return Boolean(parent && typeof parent.closest === 'function' && parent.closest('svg'));
  };

  const measureContent = (container, inner) => {
    const style = window.getComputedStyle(container);
    const padLeft = parseFloat(style.paddingLeft) || 0;
    const padRight = parseFloat(style.paddingRight) || 0;
    const borderLeft = parseFloat(style.borderLeftWidth) || 0;
    const containerRect = container.getBoundingClientRect();
    const contentLeft = containerRect.left + borderLeft + padLeft;
    const contentRight = contentLeft + Math.max(0, container.clientWidth - padLeft - padRight);
    const innerRect = inner.getBoundingClientRect();
    let maxRight = innerRect.right;
    let maxBottom = innerRect.bottom;
    const descendants = inner.querySelectorAll('*');
    for (const node of descendants) {
      if (isNonVisualNode(node)) continue;
      const rect = node.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      if (rect.right > maxRight) maxRight = rect.right;
      if (rect.bottom > maxBottom) maxBottom = rect.bottom;
    }
    const naturalWidth = Math.max(
      toPx(maxRight - contentLeft),
      toPx(maxRight - innerRect.left),
      toPx(inner.scrollWidth),
      toPx(inner.offsetWidth),
      toPx(innerRect.width)
    );
    const naturalHeight = Math.max(
      toPx(maxBottom - innerRect.top),
      toPx(inner.scrollHeight),
      toPx(inner.offsetHeight),
      toPx(innerRect.height)
    );
    return { naturalWidth, naturalHeight, contentLeft, contentRight };
  };

  const shrinkToFit = (container, inner) => {
    if (!container || !inner) return;
    const available = contentWidth(container);
    if (available <= 0) return;
    const measured = measureContent(container, inner);
    const naturalWidth = Math.max(measured.naturalWidth, toPx(container.scrollWidth));
    if (naturalWidth <= available + 0.5) return;
    const scale = Math.max(0.25, available / naturalWidth);
    inner.style.transformOrigin = 'top left';
    inner.style.transform = `scale(${scale})`;
    container.style.overflow = 'hidden';
    container.style.height = `${Math.ceil(measured.naturalHeight * scale)}px`;
  };

  document.querySelectorAll('.blue-article-table-wrap').forEach((wrap) => {
    const table = wrap.querySelector('table') || wrap.firstElementChild;
    shrinkToFit(wrap, table);
  });

  // 块公式：可读范围内等比缩小；缩放比过低或缩放后仍有子节点溢出时，改为可自动换行的源码块
  const MIN_READABLE_MATH_SCALE = 0.45;
  let fallbackMathCount = 0;

  const extractLatexSource = (display) => {
    const holder = display.closest('[data-latex]');
    const attr = holder ? holder.getAttribute('data-latex') : display.getAttribute('data-latex');
    if (attr && attr.trim()) return attr.trim();
    const annotation = display.querySelector('annotation[encoding="application/x-tex"]');
    const annotated = annotation && annotation.textContent ? annotation.textContent : '';
    if (annotated.trim()) return annotated.trim();
    return (display.textContent || '').trim();
  };

  const replaceWithMathSource = (display) => {
    const latex = extractLatexSource(display);
    if (!latex) return false;
    const block = document.createElement('div');
    block.className = 'blue-math-overflow-fallback';
    block.setAttribute('data-type', 'math-source-fallback');
    block.textContent = latex;
    // 内联兜底，保证即使样式表尚未生效也能完整换行显示
    block.style.whiteSpace = 'pre-wrap';
    block.style.overflowWrap = 'anywhere';
    block.style.wordBreak = 'break-word';
    const outer = display.closest('[data-type="math-block"]');
    const target = outer && outer.children.length === 1 && outer.firstElementChild === display ? outer : display;
    target.replaceWith(block);
    return true;
  };

  const fitMathDisplay = (display) => {
    const formula = display.querySelector('.katex') || display.firstElementChild;
    if (!formula) return;
    const available = contentWidth(display);
    if (available <= 0) return;
    const measured = measureContent(display, formula);
    const naturalWidth = measured.naturalWidth;
    if (naturalWidth <= available + 0.5) return;
    const scale = available / naturalWidth;
    if (!Number.isFinite(scale) || scale < MIN_READABLE_MATH_SCALE) {
      if (replaceWithMathSource(display)) fallbackMathCount += 1;
      return;
    }
    formula.style.transformOrigin = 'top left';
    formula.style.transform = `scale(${scale})`;
    display.style.height = `${Math.ceil(measured.naturalHeight * scale)}px`;
    // 缩放后按真实渲染边界复查一遍，仍有子节点越过容器右边界就改用源码块，绝不静默裁切
    const limit = measured.contentRight + 0.75;
    let overflowed = false;
    const nodes = [formula, ...Array.from(display.querySelectorAll('*'))];
    for (const node of nodes) {
      if (isNonVisualNode(node)) continue;
      const rect = node.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      if (rect.right > limit) {
        overflowed = true;
        break;
      }
    }
    if (overflowed) {
      formula.style.transform = '';
      formula.style.transformOrigin = '';
      display.style.height = '';
      if (replaceWithMathSource(display)) fallbackMathCount += 1;
    }
  };

  document.querySelectorAll('.katex-display').forEach((display) => {
    if (!display.isConnected) return;
    fitMathDisplay(display);
  });

  // 4. 测量页面尺寸：正文高度以 #blue-article-root 的实际边界为准，不受初始视口高度影响；
  //    只有找不到正文容器时才退回文档高度。连续两次一致才返回，避免图片/字体延迟导致半截高度。
  const measure = () => {
    const width = Math.max(1, toPx(doc.clientWidth) || toPx(window.innerWidth) || 1);
    const scrollY = toPx(window.scrollY);
    let height;
    if (articleRoot) {
      const rect = articleRoot.getBoundingClientRect();
      const style = window.getComputedStyle(articleRoot);
      const rootTop = toPx(rect.top + scrollY);
      const marginBottom = toPx(style.marginBottom);
      height = Math.max(
        1,
        rootTop + toPx(rect.height) + marginBottom,
        rootTop + toPx(articleRoot.scrollHeight) + marginBottom,
        toPx(rect.bottom + scrollY) + marginBottom
      );
    } else {
      const rootRect = root ? root.getBoundingClientRect() : { bottom: 0, height: 0 };
      height = Math.max(
        1,
        toPx(doc.scrollHeight),
        body ? toPx(body.scrollHeight) : 0,
        toPx(rootRect.bottom + scrollY),
        toPx(rootRect.height)
      );
    }
    const scrollWidth = Math.max(
      toPx(doc.scrollWidth),
      body ? toPx(body.scrollWidth) : 0,
      articleRoot ? toPx(articleRoot.scrollWidth) : 0
    );
    return {
      width: round2(width),
      height: round2(height),
      overflowX: round2(Math.max(0, scrollWidth - width)),
    };
  };

  let previous = measure();
  let stable = null;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    if (attempt > 0 && attempt % 3 === 0) {
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    await Promise.resolve();
    const current = measure();
    if (
      Math.abs(current.height - previous.height) < 0.5 &&
      Math.abs(current.width - previous.width) < 0.5
    ) {
      stable = current;
      break;
    }
    previous = current;
  }
  if (!stable) stable = measure();

  return {
    width: stable.width,
    height: stable.height,
    dpr: round2(toPx(window.devicePixelRatio) || 1),
    overflowX: stable.overflowX,
    fallbackMathCount,
  };
})()
