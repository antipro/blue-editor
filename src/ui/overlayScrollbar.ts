// 预览台 overlay 滚动指示条：滚动、鼠标移入或拖动时浮现，静止约 800ms 后淡出。
// 不依赖 ::-webkit-scrollbar 伪元素（WebKit 对其动态 restyle 不可靠），用真实 DOM 元素定位。
// 关键：指示条挂在滚动容器的父元素上（绝对定位会随滚动容器内容滚走），按滚动比例换算位置。
const SCROLL_IDLE_MS = 800;
const MIN_THUMB_HEIGHT = 40;

export function attachOverlayScrollbar(el: HTMLElement): void {
  if (el.dataset.overlayScroll === '1') return;
  el.dataset.overlayScroll = '1';
  const host = el.parentElement;
  if (!host) return;
  el.classList.add('overlay-scroll');
  host.classList.add('overlay-thumb-host');
  const thumb = document.createElement('div');
  thumb.className = 'overlay-thumb';
  thumb.setAttribute('aria-hidden', 'true');
  host.append(thumb);

  // 轨道几何与最近一次算出的滑块高度，供指针拖动换算滚动距离。
  let trackHeight = 0;
  let thumbHeight = 0;

  const layout = () => {
    const hostRect = host.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const padTop = parseFloat(cs.paddingTop) || 0;
    const padBottom = parseFloat(cs.paddingBottom) || 0;
    const nextTrack = elRect.height - padTop - padBottom;
    if (nextTrack <= 0 || el.scrollHeight <= el.clientHeight) {
      trackHeight = 0;
      thumbHeight = 0;
      thumb.style.opacity = '0';
      // 隐藏时同时关闭指针命中，避免父元素仍带 is-scrolling 时留下隐形可点热区。
      thumb.style.pointerEvents = 'none';
      return;
    }
    // 清除隐藏分支写入的内联透明度与指针设置，否则后续滚动时 CSS 淡入规则会被内联样式压住。
    thumb.style.opacity = '';
    thumb.style.pointerEvents = '';
    // 滑块高度不超过轨道可用高度，面板很矮或内容很短时也不会溢出。
    const raw = nextTrack * (el.clientHeight / el.scrollHeight);
    thumbHeight = Math.min(Math.max(MIN_THUMB_HEIGHT, Math.round(raw)), nextTrack);
    trackHeight = nextTrack;
    const travel = Math.max(0, trackHeight - thumbHeight);
    const progress = el.scrollTop / (el.scrollHeight - el.clientHeight);
    // stage 在 host 内的位置（用 rect 差值，避免 offsetParent 链变化导致错位）+ 进度映射；thumb 贴 stage 右缘内缩 3px。
    thumb.style.height = `${thumbHeight}px`;
    thumb.style.top = `${elRect.top - hostRect.top + padTop + Math.round(progress * travel)}px`;
    thumb.style.left = `${elRect.right - hostRect.left - 9}px`;
  };

  let idle = 0;
  let hovering = false;
  let dragPointerId: number | null = null;
  let dragStartY = 0;
  let dragStartScrollTop = 0;

  const show = () => {
    // is-scrolling 同时挂到 host：显隐 CSS 规则（.is-scrolling > .overlay-thumb）作用在 host 上
    el.classList.add('is-scrolling');
    host.classList.add('is-scrolling');
  };
  const hide = () => {
    el.classList.remove('is-scrolling');
    host.classList.remove('is-scrolling');
  };
  const keepVisible = () => {
    window.clearTimeout(idle);
    idle = 0;
    show();
  };
  const scheduleHide = () => {
    window.clearTimeout(idle);
    idle = 0;
    if (hovering || dragPointerId !== null) return;
    idle = window.setTimeout(hide, SCROLL_IDLE_MS);
  };
  const reveal = () => {
    layout();
    keepVisible();
    scheduleHide();
  };
  el.addEventListener('scroll', reveal, { passive: true });

  // 鼠标移入滑块时保持显示，移出后按静止时长淡出。
  thumb.addEventListener('pointerenter', () => {
    hovering = true;
    layout();
    keepVisible();
  });
  thumb.addEventListener('pointerleave', () => {
    hovering = false;
    scheduleHide();
  });

  const capture = (pointerId: number) => {
    try {
      if (typeof thumb.setPointerCapture === 'function' && !thumb.hasPointerCapture?.(pointerId)) {
        thumb.setPointerCapture(pointerId);
      }
    } catch { /* 环境不支持指针捕获时忽略，事件仍可直接落在滑块上 */ }
  };
  const release = (pointerId: number) => {
    try {
      if (typeof thumb.hasPointerCapture === 'function' && thumb.hasPointerCapture(pointerId)) {
        thumb.releasePointerCapture(pointerId);
      }
    } catch { /* ignore */ }
  };

  // 仅滑块自身响应指针事件（隐藏时不接收事件，不挡纸张正文），按住拖动按比例滚动容器。
  thumb.addEventListener('pointerdown', (event) => {
    const e = event as PointerEvent;
    // 已在拖动时忽略第二根手指/其他指针的按下，避免抢走当前拖动。
    if (dragPointerId !== null) return;
    if (typeof e.button === 'number' && e.button > 0) return;
    e.preventDefault();
    e.stopPropagation();
    layout();
    const pointerId = typeof e.pointerId === 'number' ? e.pointerId : 0;
    dragPointerId = pointerId;
    dragStartY = e.clientY;
    dragStartScrollTop = el.scrollTop;
    hovering = false;
    keepVisible();
    capture(pointerId);
  });

  thumb.addEventListener('pointermove', (event) => {
    const e = event as PointerEvent;
    if (dragPointerId === null || e.pointerId !== dragPointerId) return;
    e.preventDefault();
    const range = el.scrollHeight - el.clientHeight;
    const travel = trackHeight - thumbHeight;
    if (range <= 0 || travel <= 0) return;
    const next = dragStartScrollTop + ((e.clientY - dragStartY) * range) / travel;
    el.scrollTop = Math.max(0, Math.min(range, next));
    layout();
    keepVisible();
  });

  const endDrag = (event: Event) => {
    const e = event as PointerEvent;
    if (dragPointerId === null) return;
    if (typeof e.pointerId === 'number' && e.pointerId !== dragPointerId) return;
    const pointerId = dragPointerId;
    dragPointerId = null;
    hovering = false;
    release(pointerId);
    scheduleHide();
  };
  thumb.addEventListener('pointerup', endDrag);
  thumb.addEventListener('pointercancel', endDrag);
  thumb.addEventListener('lostpointercapture', endDrag);

  // 容器/内容尺寸变化（窗口缩放、切换导出平台或字体、纸张高度变化）时同步几何，与是否在滚动无关。
  if (typeof ResizeObserver === 'function') {
    const observer = new ResizeObserver(layout);
    observer.observe(el);
    for (const child of el.children) observer.observe(child);
  }
}
