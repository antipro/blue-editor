#!/usr/bin/env node
// Blue Editor 真浏览器防回归体检脚本
// 零第三方依赖：只用 Node 内置模块 + 本机已安装的 Chrome / Edge / Chromium（原生 CDP WebSocket）。
// 脚本会在随机空闲端口启动临时 vite preview，用独立临时用户目录拉起无头浏览器，
// 在宽窗口（1366×820）和窄窗口（760×820）分别跑 5 项硬指标，结束时清理子进程与临时目录。
//
// 用法：
//   npm run test:browser
// 防假通过自检（只在内存里注入旧版 .katex 样式，不改仓库任何文件，预期第 1 项红灯失败）：
//   node tests/browser/healthcheck.mjs --simulate-old-katex
// 指定浏览器可执行文件：
//   CHROME_PATH=/path/to/chrome npm run test:browser

import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const FIXTURE_PATH = path.join(__dirname, 'fixture.md');
const SIMULATE_OLD_KATEX = process.argv.includes('--simulate-old-katex');
const SENTENCE = '极轻、极快、完全本地的中文写作台。';
const VIEWPORTS = [
  { name: '宽窗口', width: 1366, height: 820 },
  { name: '窄窗口', width: 760, height: 820 },
];
const CRITICAL_RESOURCE_TYPES = new Set(['Script', 'Font', 'Stylesheet', 'Document']);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(label, fn, { timeout = 15000, interval = 80 } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await sleep(interval);
  }
  const reason = last instanceof Error ? last.message : JSON.stringify(last);
  throw new Error(`等待超时（${label}）：${reason}`);
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function findBrowser() {
  const candidates = [];
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);
  if (process.platform === 'win32') {
    const roots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean);
    for (const root of roots) {
      candidates.push(path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      candidates.push(path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
      candidates.push(path.join(root, 'Chromium', 'Application', 'chrome.exe'));
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    candidates.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
    candidates.push('/Applications/Chromium.app/Contents/MacOS/Chromium');
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
    );
  }
  const found = candidates.find((candidate) => candidate && existsSync(candidate));
  if (!found) throw new Error('没有找到本机 Chrome / Edge / Chromium，可用环境变量 CHROME_PATH 指定可执行文件');
  return found;
}

function killTree(child) {
  if (!child || !child.pid || child.exitCode !== null) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }
  } catch {
    // 进程可能已经退出
  }
}

function waitForChildExit(child, timeout = 5000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit);
      resolve(false);
    }, timeout);
    child.once('exit', onExit);
  });
}

// 结束子进程并等它真正退出，避免 Windows 上进程尚未释放句柄就删目录触发 EPERM。
async function stopChild(child) {
  if (!child) return true;
  killTree(child);
  if (await waitForChildExit(child, 5000)) return true;
  try {
    child.kill('SIGKILL');
  } catch {
    // 已退出
  }
  return waitForChildExit(child, 2000);
}

async function removeProfileDir(dir) {
  let lastError = '';
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    if (!existsSync(dir)) return { gone: true, error: '' };
    await sleep(200);
  }
  return { gone: !existsSync(dir), error: lastError };
}

class CdpConnection {
  constructor(url) {
    this.url = url;
    this.nextId = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      ws.addEventListener('open', () => resolve(this));
      ws.addEventListener('error', () => reject(new Error(`无法连接浏览器调试通道：${this.url}`)));
      ws.addEventListener('message', (event) => this.onMessage(event.data));
      ws.addEventListener('close', () => {
        this.closed = true;
        for (const entry of this.pending.values()) {
          clearTimeout(entry.timer);
          entry.reject(new Error('浏览器调试连接已关闭'));
        }
        this.pending.clear();
      });
    });
  }

  onMessage(raw) {
    let message;
    try {
      message = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'));
    } catch {
      return;
    }
    if (message.id) {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) entry.reject(new Error(`${entry.method} 失败：${message.error.message || JSON.stringify(message.error)}`));
      else entry.resolve(message.result);
      return;
    }
    const handlers = this.listeners.get(message.method);
    if (!handlers) return;
    for (const handler of handlers) {
      try {
        handler(message.params || {});
      } catch {
        // 事件监听器异常不影响体检主流程
      }
    }
  }

  on(method, handler) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(handler);
  }

  send(method, params = {}, timeout = 20000) {
    if (this.closed || !this.ws) return Promise.reject(new Error('浏览器调试连接已关闭'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} 超时（${timeout}ms）`));
      }, timeout);
      this.pending.set(id, { resolve, reject, method, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression, { awaitPromise = true, returnByValue = true } = {}) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue,
      userGesture: true,
    });
    if (result.exceptionDetails) {
      const desc = result.exceptionDetails.exception?.description || result.exceptionDetails.text || '页面脚本异常';
      throw new Error(`页面求值失败：${desc}`);
    }
    return result.result?.value;
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      // 忽略关闭异常
    }
  }
}

function createErrorTracker(baseUrl) {
  const fatal = [];
  const warnings = [];
  const logs = [];
  const requests = new Map();
  return {
    fatal,
    warnings,
    logs,
    attach(cdp) {
      cdp.on('Runtime.exceptionThrown', ({ exceptionDetails }) => {
        const desc = exceptionDetails?.exception?.description || exceptionDetails?.text || '未捕获异常';
        fatal.push(`未捕获异常：${desc}`);
      });
      cdp.on('Runtime.consoleAPICalled', ({ type, args }) => {
        const text = (args || []).map((arg) => arg.value ?? arg.description ?? '').join(' ');
        if (type === 'warning' || type === 'warn') warnings.push(text);
        else if (type === 'error') logs.push(`console.error：${text}`);
      });
      cdp.on('Log.entryAdded', ({ entry }) => {
        if (!entry) return;
        if (entry.level === 'error') logs.push(`日志错误[${entry.source}]：${entry.text}${entry.url ? ` (${entry.url})` : ''}`);
        else if (entry.level === 'warning') warnings.push(entry.text || '');
      });
      cdp.on('Network.requestWillBeSent', ({ requestId, request }) => {
        if (requestId && request?.url) requests.set(requestId, request.url);
      });
      cdp.on('Network.responseReceived', ({ response, type }) => {
        if (!response?.url || !response.url.startsWith(baseUrl)) return;
        if (response.status < 400) return;
        const message = `本地请求返回 ${response.status}（${type || '未知类型'}）${response.url}`;
        if (CRITICAL_RESOURCE_TYPES.has(type)) fatal.push(message);
        else logs.push(message);
      });
      cdp.on('Network.loadingFailed', ({ requestId, type, errorText, canceled }) => {
        if (canceled || errorText === 'net::ERR_ABORTED') return;
        if (!CRITICAL_RESOURCE_TYPES.has(type)) return;
        const url = requests.get(requestId) || '';
        if (url && !url.startsWith(baseUrl)) return;
        fatal.push(`本地关键资源加载失败（${type}）${errorText} ${url}`);
      });
    },
  };
}

async function ensureDist() {
  if (existsSync(path.join(ROOT, 'dist', 'index.html'))) return;
  console.log('未找到 dist/index.html，先执行一次 npm run build …');
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const result = spawnSync(npm, ['run', 'build'], {
    cwd: ROOT,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (result.status !== 0) throw new Error('npm run build 失败，无法进行浏览器体检');
}

async function startPreview() {
  const port = await getFreePort();
  const viteBin = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  if (!existsSync(viteBin)) throw new Error('未找到 vite，请先在项目根目录执行 npm install');
  const child = spawn(
    process.execPath,
    [viteBin, 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    { cwd: ROOT, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
  );
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  const baseUrl = `http://127.0.0.1:${port}/`;
  try {
    await waitFor('vite preview 启动', async () => {
      if (child.exitCode !== null) throw new Error(`vite preview 提前退出：${stderr.slice(-400)}`);
      const response = await fetch(baseUrl);
      return response.ok;
    }, { timeout: 20000, interval: 150 });
  } catch (err) {
    killTree(child);
    throw err;
  }
  return { child, baseUrl, port };
}

async function launchBrowser(browser) {
  browser.exe = findBrowser();
  // 启动中途失败或收到退出信号时，外层也能找到目录和子进程。
  browser.profileDir = mkdtempSync(path.join(tmpdir(), 'blue-editor-health-'));
  const args = [
    '--headless=new',
    '--remote-debugging-port=0',
    '--remote-allow-origins=*',
    `--user-data-dir=${browser.profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-default-apps',
    '--disable-background-networking',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-component-update',
    '--disable-sync',
    '--disable-features=Translate,MediaRouter,OptimizationHints,InterestFeedContentSuggestions',
    '--metrics-recording-only',
    '--mute-audio',
    '--hide-crash-restore-bubble',
    '--force-device-scale-factor=1',
    '--window-size=1366,820',
    'about:blank',
  ];
  const child = spawn(browser.exe, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  browser.child = child;
  await once(child, 'spawn');
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  const activePortFile = path.join(browser.profileDir, 'DevToolsActivePort');
  const info = await waitFor('浏览器调试端口', () => {
    if (child.exitCode !== null) throw new Error(`浏览器提前退出：${stderr.slice(-400)}`);
    if (!existsSync(activePortFile)) return null;
    const lines = readFileSync(activePortFile, 'utf8').trim().split(/\r?\n/);
    if (!lines[0] || !lines[1]) return null;
    return { port: Number(lines[0]) };
  }, { timeout: 20000, interval: 100 });
  const target = await waitFor('页面目标', async () => {
    const response = await fetch(`http://127.0.0.1:${info.port}/json/list`);
    if (!response.ok) return null;
    const list = await response.json();
    return list.find((item) => item.type === 'page' && item.webSocketDebuggerUrl) || null;
  }, { timeout: 10000, interval: 100 });
  browser.pageWsUrl = target.webSocketDebuggerUrl;
}

async function attempt(fn) {
  try {
    return await fn();
  } catch (err) {
    return { pass: false, problems: [err instanceof Error ? err.message : String(err)], details: null };
  }
}

// 等待字体与布局稳定：正常环境两帧动画后立刻返回；无头环境若动画帧停摆，300ms 兜底强制二次回流后返回，绝不挂死。
async function waitForLayoutSettled(cdp) {
  await cdp.evaluate(`(async () => {
    const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const nextFrames = () => new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      setTimeout(finish, 300);
      requestAnimationFrame(() => requestAnimationFrame(finish));
    });
    if (document.fonts && document.fonts.ready) {
      await Promise.race([document.fonts.ready.catch(() => {}), delay(3000)]);
    }
    void (document.body?.offsetHeight);
    await nextFrames();
    void (document.body?.offsetHeight);
    return true;
  })()`);
}

// 同步真实窗口尺寸与模拟视口一致；无头环境不支持窗口控制时静默降级。
async function syncWindowBounds(cdp, viewport) {
  try {
    const { windowId } = await cdp.send('Browser.getWindowForTarget', {}, 3000);
    if (typeof windowId !== 'number') return;
    const bounds = { left: 0, top: 0, width: viewport.width, height: viewport.height };
    try {
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { ...bounds, windowState: 'normal' } }, 3000);
    } catch {
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } }, 3000);
      await cdp.send('Browser.setWindowBounds', { windowId, bounds }, 3000);
    }
  } catch {
    // 忽略窗口边界同步失败，仍由 Emulation.setDeviceMetricsOverride 保证精确视口
  }
}

async function waitForAppReady(cdp, runToken, expectedTabTitle) {
  await waitFor('应用启动', async () => {
    const ready = await cdp.evaluate(`(() => {
      if (location.search !== ${JSON.stringify(`?run=${runToken}`)}) return false;
      if (document.readyState !== 'complete') return false;
      if (!window.__blueV1 || !document.querySelector('.ProseMirror')) return false;
      const title = document.querySelector('.tab-item.active .tab-title');
      return !!title && title.textContent === ${JSON.stringify(expectedTabTitle)};
    })()`);
    return !!ready;
  }, { timeout: 25000, interval: 100 });
  await waitForLayoutSettled(cdp);
}

async function injectOldKatexStyle(cdp) {
  await cdp.evaluate(`(() => {
    const style = document.createElement('style');
    style.id = 'healthcheck-simulate-old-katex';
    style.textContent = '.ProseMirror .math-block .katex, .ProseMirror .math-block .katex-display, .ProseMirror .math-inline .katex { overflow-x: auto !important; overflow-y: hidden !important; }';
    document.head.appendChild(style);
    return true;
  })()`);
  await sleep(120);
}

async function checkWelcomeFormula(cdp) {
  await waitFor('欢迎页公式渲染', () => cdp.evaluate(`(() => {
    const block = document.querySelector('.ProseMirror .math-block');
    return !!(block && block.querySelector('.katex') && block.querySelector('.katex .katex-html'));
  })()`), { timeout: 15000, interval: 100 });
  const data = await cdp.evaluate(`(() => {
    const block = document.querySelector('.ProseMirror .math-block');
    if (!block) return { ok: false, reason: '找不到欢迎页 .math-block' };
    const katex = block.querySelector('.katex');
    if (!katex) return { ok: false, reason: '.math-block 内没有 .katex' };
    const display = block.querySelector('.katex-display');
    const html = katex.querySelector('.katex-html');
    const box = (el) => {
      const cs = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return {
        display: cs.display,
        overflow: cs.overflow,
        overflowX: cs.overflowX,
        overflowY: cs.overflowY,
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        top: rect.top,
        bottom: rect.bottom,
        width: rect.width,
        paddingTop: parseFloat(cs.paddingTop) || 0,
        paddingBottom: parseFloat(cs.paddingBottom) || 0,
      };
    };
    const blockBox = box(block);
    const katexBox = box(katex);
    const glyphs = html ? [...html.querySelectorAll('.base, .strut, .mord, .mop, .vlist')].map((el) => el.getBoundingClientRect()) : [];
    const glyphTop = glyphs.length ? Math.min(...glyphs.map((r) => r.top)) : katexBox.top;
    const glyphBottom = glyphs.length ? Math.max(...glyphs.map((r) => r.bottom)) : katexBox.bottom;
    return {
      latex: katex.querySelector('annotation')?.textContent || block.getAttribute('data-latex') || '',
      hasHtml: !!html,
      htmlLength: html ? html.textContent.length : 0,
      block: blockBox,
      display: display ? box(display) : null,
      katex: katexBox,
      glyphTop,
      glyphBottom,
    };
  })()`);
  if (!data || data.ok === false) return { pass: false, problems: [data?.reason || '欢迎页公式测量失败'], details: data };
  const { block, display, katex } = data;
  const problems = [];
  if (!data.latex.includes('\\int_{-\\infty}^{+\\infty}')) problems.push(`欢迎页公式内容异常：${data.latex}`);
  if (!data.hasHtml || data.htmlLength < 10) problems.push('KaTeX 公式没有真正渲染');
  // 1) 内部 .katex 必须是 overflow: visible，不能自己变成滚动容器
  if (katex.overflow !== 'visible') problems.push(`内部 .katex overflow=${katex.overflow}（应为 visible，防止回退成双滚动条）`);
  if (display && display.overflow !== 'visible') problems.push(`.katex-display overflow=${display.overflow}（应为 visible）`);
  // 2) 横向不得溢出：宽度完全贴合
  if (katex.scrollWidth > katex.clientWidth + 1) problems.push(`.katex 横向溢出：scrollWidth=${katex.scrollWidth} > clientWidth=${katex.clientWidth}`);
  // 3) 纵向：KaTeX 积分上下限天然比行盒高出约 4px（与评审实测“内部高度 47、内容高 51”一致），
  //    只要 overflow: visible 就不会出现滚动条；真正要守住的是外层 .math-block 无滚动、字形不被裁切。
  if (katex.scrollHeight > katex.clientHeight + 8) {
    problems.push(`.katex 纵向溢出过多：scrollHeight=${katex.scrollHeight} > clientHeight=${katex.clientHeight}`);
  }
  if (block.scrollWidth > block.clientWidth + 1) {
    problems.push(`外层 .math-block 出现横向滚动：scrollWidth=${block.scrollWidth} > clientWidth=${block.clientWidth}`);
  }
  if (block.scrollHeight > block.clientHeight + 1) {
    problems.push(`外层 .math-block 出现纵向滚动：scrollHeight=${block.scrollHeight} > clientHeight=${block.clientHeight}`);
  }
  const contentTop = block.top + block.paddingTop;
  const contentBottom = block.bottom - block.paddingBottom;
  if (data.glyphTop < contentTop - 1 || data.glyphBottom > contentBottom + 1) {
    problems.push(`公式字形超出 .math-block 内边距区域（字形 ${data.glyphTop.toFixed(1)}~${data.glyphBottom.toFixed(1)}，容器内容区 ${contentTop.toFixed(1)}~${contentBottom.toFixed(1)}）`);
  }
  if (katex.width <= 0) problems.push('.katex 渲染宽度为 0');
  return {
    pass: problems.length === 0,
    problems,
    summary: `内部 .katex overflow=${katex.overflow}，${katex.scrollWidth}≤${katex.clientWidth}（宽），${katex.scrollHeight}/${katex.clientHeight}（高，积分上下限自然外溢）；外层 .math-block ${block.scrollWidth}≤${block.clientWidth}、${block.scrollHeight}≤${block.clientHeight} 无滚动`,
    details: data,
  };
}

async function checkNoHorizontalStretch(cdp, stageLabel) {
  const data = await cdp.evaluate(`(() => {
    const scroll = document.getElementById('wysiwyg-scroll');
    const sheet = document.querySelector('.editor-sheet');
    const editor = document.querySelector('.ProseMirror');
    if (!scroll || !sheet || !editor) return { missing: true };
    const sr = scroll.getBoundingClientRect();
    const shr = sheet.getBoundingClientRect();
    const er = editor.getBoundingClientRect();
    return {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      docScrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      scrollClientWidth: scroll.clientWidth,
      scrollScrollWidth: scroll.scrollWidth,
      scrollLeft: sr.left,
      scrollRight: sr.right,
      sheetLeft: shr.left,
      sheetRight: shr.right,
      sheetWidth: shr.width,
      editorLeft: er.left,
      editorRight: er.right,
      editorWidth: er.width,
    };
  })()`);
  if (!data || data.missing) {
    return { pass: false, problems: ['找不到编辑区容器（#wysiwyg-scroll / .editor-sheet / .ProseMirror）'], details: data };
  }
  const problems = [];
  if (data.docScrollWidth > data.innerWidth + 1) {
    problems.push(`页面水平溢出：documentElement.scrollWidth=${data.docScrollWidth} > innerWidth=${data.innerWidth}`);
  }
  if (data.scrollScrollWidth > data.scrollClientWidth + 1) {
    problems.push(`编辑区被撑宽：#wysiwyg-scroll scrollWidth=${data.scrollScrollWidth} > clientWidth=${data.scrollClientWidth}`);
  }
  if (data.sheetRight > data.innerWidth + 1) problems.push(`白纸右边界 ${data.sheetRight.toFixed(1)} 超出窗口 ${data.innerWidth}`);
  if (data.sheetLeft < -1) problems.push(`白纸左边界 ${data.sheetLeft.toFixed(1)} 超出窗口`);
  if (data.editorRight > data.sheetRight + 1) {
    problems.push(`编辑区右边界 ${data.editorRight.toFixed(1)} 超出白纸右边界 ${data.sheetRight.toFixed(1)}`);
  }
  if (data.editorWidth > data.sheetWidth + 1) {
    problems.push(`编辑区宽度 ${data.editorWidth.toFixed(1)} 超出白纸宽度 ${data.sheetWidth.toFixed(1)}`);
  }
  return {
    pass: problems.length === 0,
    problems,
    summary: `${stageLabel}：页面 scrollWidth=${data.docScrollWidth} ≤ innerWidth=${data.innerWidth}；#wysiwyg-scroll ${data.scrollScrollWidth} ≤ ${data.scrollClientWidth}；白纸右边界 ${data.sheetRight.toFixed(1)}`,
    details: { ...data, stage: stageLabel },
  };
}

async function checkWideBlocks(cdp) {
  const data = await cdp.evaluate(`(() => {
    const paper = document.querySelector('.editor-sheet');
    const editor = document.querySelector('.ProseMirror');
    if (!paper || !editor) return { missing: true };
    const paperRect = paper.getBoundingClientRect();
    const wrap = editor.querySelector('.tableWrapper');
    const table = wrap ? wrap.querySelector('table') : null;
    const pre = editor.querySelector('pre');
    const rect = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
    };
    return {
      paper: rect(paper),
      wideBlocks: !!document.getElementById('panes')?.classList.contains('wide-blocks'),
      tableWrapper: wrap ? {
        rect: rect(wrap),
        clientWidth: wrap.clientWidth,
        scrollWidth: wrap.scrollWidth,
        overflowX: getComputedStyle(wrap).overflowX,
        columns: table ? table.querySelectorAll('tr').item(0)?.children.length ?? 0 : 0,
        rows: table ? table.querySelectorAll('tr').length : 0,
      } : null,
      pre: pre ? {
        rect: rect(pre),
        clientWidth: pre.clientWidth,
        scrollWidth: pre.scrollWidth,
        overflowX: getComputedStyle(pre).overflowX,
        whiteSpace: getComputedStyle(pre).whiteSpace,
        codeWhiteSpace: pre.querySelector('code') ? getComputedStyle(pre.querySelector('code')).whiteSpace : '',
        longestLine: Math.max(...pre.textContent.split('\\n').map((line) => line.length)),
      } : null,
    };
  })()`);
  if (!data || data.missing) return { pass: false, problems: ['找不到白纸或编辑区'], details: data };
  const problems = [];
  const paperRight = data.paper.right;
  const wrap = data.tableWrapper;
  const pre = data.pre;
  if (!wrap) {
    problems.push('找不到宽表格容器 .tableWrapper');
  } else {
    if (wrap.columns !== 16) problems.push(`表格应为 16 列，实际 ${wrap.columns} 列`);
    if (wrap.rect.right > paperRight + 1) problems.push(`表格容器右边界 ${wrap.rect.right.toFixed(1)} 超出白纸右边界 ${paperRight.toFixed(1)}`);
    if (!['auto', 'scroll'].includes(wrap.overflowX)) problems.push(`表格容器 overflow-x=${wrap.overflowX}，无法在自身内部横滚`);
    if (!(wrap.scrollWidth > wrap.clientWidth)) problems.push(`宽表格没有在 .tableWrapper 内横滚：scrollWidth=${wrap.scrollWidth} ≤ clientWidth=${wrap.clientWidth}`);
  }
  if (!pre) {
    problems.push('找不到代码块 pre');
  } else {
    if (pre.longestLine < 510) problems.push(`代码块最长行只有 ${pre.longestLine} 字符（应含 510 字符超长行）`);
    if (pre.rect.right > paperRight + 1) problems.push(`代码块右边界 ${pre.rect.right.toFixed(1)} 超出白纸右边界 ${paperRight.toFixed(1)}`);
    if (!['auto', 'scroll'].includes(pre.overflowX)) problems.push(`代码块 pre overflow-x=${pre.overflowX}，无法在自身内部横滚`);
    if (data.wideBlocks) {
      // 宽窗口启用宽块模式：长代码不折行，必须在 pre 内横滚
      if (!(pre.scrollWidth > pre.clientWidth)) problems.push(`宽块模式下长代码没有在 pre 内横滚：scrollWidth=${pre.scrollWidth} ≤ clientWidth=${pre.clientWidth}`);
    } else if (pre.scrollWidth > pre.clientWidth + 1) {
      // 窄窗口未启用宽块模式：长代码会按 pre-wrap 换行；若出现超宽，也必须是 pre 自身可横滚而不是撑破白纸
      if (pre.overflowX !== 'auto' && pre.overflowX !== 'scroll') problems.push('长代码超宽且 pre 不能横滚');
    }
  }
  const tableSummary = wrap ? `表格右边界=${wrap.rect.right.toFixed(1)}（${wrap.scrollWidth}>${wrap.clientWidth}，16 列）` : '';
  const codeSummary = pre
    ? data.wideBlocks
      ? `代码右边界=${pre.rect.right.toFixed(1)}（${pre.scrollWidth}>${pre.clientWidth}，最长行 ${pre.longestLine} 字符）`
      : `代码右边界=${pre.rect.right.toFixed(1)}（普通模式按 pre-wrap 在容器内换行，${pre.scrollWidth}≤${pre.clientWidth}，最长行 ${pre.longestLine} 字符）`
    : '';
  return {
    pass: problems.length === 0,
    problems,
    summary: wrap && pre ? `白纸右边界=${paperRight.toFixed(1)}；${tableSummary}；${codeSummary}` : undefined,
    details: data,
  };
}

async function loadFixture(cdp, content) {
  await cdp.evaluate(`(() => {
    const file = new File([${JSON.stringify(content)}], 'fixture.md', { type: 'text/markdown' });
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(file);
    window.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
    return true;
  })()`);
}

async function checkQuoteCardFlow(cdp) {
  const target = await cdp.evaluate(`(() => {
    const root = document.querySelector('.ProseMirror');
    const needle = ${JSON.stringify(SENTENCE)};
    if (!root) return { found: false, reason: '找不到编辑器正文' };
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const index = (node.nodeValue || '').indexOf(needle);
      if (index < 0) continue;
      const range = document.createRange();
      range.setStart(node, index);
      range.setEnd(node, index + needle.length);
      const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
      if (!rects.length) return { found: false, reason: '待选文字没有可见坐标' };
      const first = rects[0];
      const last = rects[rects.length - 1];
      return {
        found: true,
        start: { x: first.left + 0.5, y: (first.top + first.bottom) / 2 },
        end: { x: last.right - 0.5, y: (last.top + last.bottom) / 2 },
        lineCount: rects.length,
        viewport: { width: window.innerWidth, height: window.innerHeight },
      };
    }
    return { found: false, reason: '正文里找不到用于金句卡的中文句子' };
  })()`);
  if (!target.found) return { pass: false, problems: [target.reason], details: target };
  const { start, end, viewport } = target;
  if (start.y < 0 || end.y > viewport.height || start.x < 0 || end.x > viewport.width) {
    return { pass: false, problems: ['待选文字不在可视区域内，无法用真实鼠标拖选'], details: target };
  }

  // 真实鼠标拖选
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: start.x, y: start.y, button: 'none', buttons: 0 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: start.x, y: start.y, button: 'left', buttons: 1, clickCount: 1 });
  const steps = 10;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: start.x + (end.x - start.x) * t,
      y: start.y + (end.y - start.y) * t,
      button: 'left',
      buttons: 1,
    });
    await sleep(12);
  }
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: end.x, y: end.y, button: 'left', buttons: 0, clickCount: 1 });

  // 等选区浮动栏出现
  let button;
  try {
    button = await waitFor('选区浮动栏出现', () => cdp.evaluate(`(() => {
      const bar = document.getElementById('bubble-bar');
      if (!bar || bar.classList.contains('hidden')) return null;
      const btn = [...bar.querySelectorAll('button')].find((item) => (item.textContent || '').includes('金句卡'));
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height, text: btn.textContent };
    })()`), { timeout: 5000, interval: 60 });
  } catch {
    const selected = await cdp.evaluate(`window.getSelection()?.toString() || ''`);
    return {
      pass: false,
      problems: [`真实鼠标拖选后浮动栏没有出现（当前选区=${JSON.stringify(selected)}）`],
      details: { target, selected },
    };
  }
  const selectedText = await cdp.evaluate(`window.getSelection()?.toString() || ''`);
  const problems = [];
  if (selectedText !== SENTENCE) problems.push(`拖选结果不是预期句子：${JSON.stringify(selectedText)}`);
  if (button.x < 0 || button.y < 0 || button.x > viewport.width || button.y > viewport.height) {
    problems.push(`「金句卡」按钮不在可视区域内（${button.x.toFixed(1)}, ${button.y.toFixed(1)}）`);
  }

  // 真实鼠标按下并松开点击「金句卡」
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: button.x, y: button.y, button: 'none', buttons: 0 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: button.x, y: button.y, button: 'left', buttons: 1, clickCount: 1 });
  await sleep(30);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: button.x, y: button.y, button: 'left', buttons: 0, clickCount: 1 });
  await sleep(450); // 等弹窗动画结束（>300ms）

  const opened = await cdp.evaluate(`(() => {
    const dlg = document.getElementById('publish-dialog');
    const activeTab = document.querySelector('#publish-dialog .ptab.active');
    const cardPane = document.getElementById('pub-pane-card');
    return {
      open: !!dlg && dlg.open === true,
      activeTab: activeTab ? activeTab.dataset.pub : '',
      cardPaneVisible: !!cardPane && !cardPane.classList.contains('hidden'),
      cardText: document.getElementById('card-text')?.value ?? '',
    };
  })()`);
  if (!opened.open) problems.push('点击「金句卡」并等待 450ms 后，弹窗没有保持打开');
  if (opened.activeTab !== 'card') problems.push(`当前不是金句卡页签（active=${JSON.stringify(opened.activeTab)}）`);
  if (!opened.cardPaneVisible) problems.push('金句卡面板不可见');
  if (opened.cardText !== SENTENCE) problems.push(`#card-text 内容不匹配：${JSON.stringify(opened.cardText)}`);

  // 按 Escape 关闭弹窗
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27,
  });
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27,
  });
  let closed = false;
  try {
    await waitFor('Escape 关闭弹窗', async () => {
      closed = await cdp.evaluate(`document.getElementById('publish-dialog')?.open === false`);
      return closed;
    }, { timeout: 3000, interval: 60 });
  } catch {
    closed = false;
  }
  if (!closed) problems.push('按 Escape 后弹窗没有关闭');

  return {
    pass: problems.length === 0,
    problems,
    summary: `拖选「${selectedText}」→ 点击金句卡 → 弹窗保持打开、页签=${opened.activeTab}、#card-text 一致 → Escape 已关闭`,
    details: { target, button, selectedText, opened, closed },
  };
}

function checkNoFatalErrors(tracker) {
  const problems = [...tracker.fatal];
  const warnNote = tracker.warnings.length
    ? `；普通告警 ${tracker.warnings.length} 条（仅记录）：${tracker.warnings.slice(0, 3).join(' | ')}`
    : '';
  return {
    pass: problems.length === 0,
    problems,
    summary: `未捕获异常 0 个，本地关键脚本/字体/样式请求失败 0 个${warnNote}`,
    details: { fatal: [...tracker.fatal], warnings: [...tracker.warnings], logs: [...tracker.logs] },
  };
}

async function main() {
  const startedAt = Date.now();
  const fixture = readFileSync(FIXTURE_PATH, 'utf8');
  await ensureDist();

  let preview = null;
  const browser = {};
  let cdp = null;
  let cleanupPromise = null;
  let cleanupReported = false;

  const cleanup = () => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      try {
        cdp?.close();
      } catch {
        // 忽略关闭异常
      }
      const browserExited = await stopChild(browser.child);
      const previewExited = await stopChild(preview?.child);
      const profileDir = browser.profileDir;
      const removed = profileDir ? await removeProfileDir(profileDir) : { gone: true, error: '' };
      return {
        browserExited,
        previewExited,
        profileDir,
        profileGone: removed.gone,
        profileError: removed.error,
      };
    })();
    return cleanupPromise;
  };

  const reportCleanup = (result) => {
    if (cleanupReported) return;
    cleanupReported = true;
    if (!result.browserExited || !result.previewExited) {
      console.log(`清理：子进程未能确认退出（浏览器=${result.browserExited ? '已退出' : '仍在运行'}，预览服务=${result.previewExited ? '已退出' : '仍在运行'}）`);
    }
    if (!result.profileDir) {
      console.log('清理：未创建临时浏览器目录');
    } else if (result.profileGone) {
      console.log(result.browserExited && result.previewExited
        ? '清理：预览服务与浏览器进程已关闭，临时浏览器目录已删除'
        : '清理：临时浏览器目录已删除，但仍有子进程未能确认退出');
    } else {
      console.log(`清理：临时浏览器目录未能删除，仍有残留：${result.profileDir}${result.profileError ? `（${result.profileError}）` : ''}，请手动删除`);
    }
  };

  const onSignal = () => {
    void cleanup().then(reportCleanup).finally(() => process.exit(130));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    preview = await startPreview();
    await launchBrowser(browser);
    console.log(`预览服务：${preview.baseUrl}`);
    console.log(`体检浏览器：${browser.exe}`);
    if (SIMULATE_OLD_KATEX) console.log('已开启防假通过自检：仅在页面内存里注入旧版 .katex { overflow-x: auto } 样式，不改动仓库文件。');
    console.log('');

    cdp = new CdpConnection(browser.pageWsUrl);
    await cdp.connect();
    const tracker = createErrorTracker(preview.baseUrl);
    tracker.attach(cdp);
    await Promise.all([
      cdp.send('Page.enable'),
      cdp.send('Runtime.enable'),
      cdp.send('Log.enable'),
      cdp.send('Network.enable'),
    ]);

    const allResults = [];
    let runSeq = 0;

    for (const viewport of VIEWPORTS) {
      const label = `${viewport.name} ${viewport.width}×${viewport.height}`;
      const runToken = `${Date.now()}-${++runSeq}`;
      console.log(`========== ${label} ==========`);
      const metrics = [];
      const record = (id, name, result) => {
        metrics.push({ id, name, ...result });
        console.log(`  ${result.pass ? '✓ 通过' : '✗ 失败'}  ${id}. ${name}`);
        if (!result.pass) {
          for (const problem of result.problems || ['未知原因']) console.log(`      - ${problem}`);
          if (process.env.HEALTHCHECK_DEBUG) console.log(`      调试详情：${JSON.stringify(result.details, null, 2)}`);
        } else if (result.summary) {
          console.log(`      ${result.summary}`);
        }
      };

      await cdp.send('Page.bringToFront').catch(() => {});
      await syncWindowBounds(cdp, viewport);
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: viewport.width,
        height: viewport.height,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await cdp.send('Page.navigate', { url: `${preview.baseUrl}?run=${runToken}` });
      const appReady = await attempt(async () => {
        await waitForAppReady(cdp, runToken, '欢迎体验.md');
        return { pass: true, problems: [] };
      });
      if (!appReady.pass) {
        const startupProblems = (appReady.problems || ['未知原因']).map((problem) => `欢迎页启动未就绪：${problem}`);
        record(1, '欢迎页积分公式零滚动条', { pass: false, problems: startupProblems, details: null });
        record(2, '白纸与编辑区不撑宽', { pass: false, problems: [...startupProblems, 'fixture 文档未载入'], details: null });
        record(3, '超宽表格与长代码只在各自容器内横滚', { pass: false, problems: ['fixture 文档未载入'], details: null });
        record(4, '真鼠标拖选点击「金句卡」不消失', { pass: false, problems: ['fixture 文档未载入'], details: null });
      } else {
        if (SIMULATE_OLD_KATEX) await attempt(() => injectOldKatexStyle(cdp));

        record(1, '欢迎页积分公式零滚动条', await attempt(() => checkWelcomeFormula(cdp)));

        const welcomeStretch = await attempt(() => checkNoHorizontalStretch(cdp, '欢迎页'));
        const loadedFixture = await attempt(async () => {
          await loadFixture(cdp, fixture);
          await waitFor('fixture 文档载入', () => cdp.evaluate(`(() => {
            const title = document.querySelector('.tab-item.active .tab-title');
            const heading = document.querySelector('.ProseMirror h1');
            return !!title && title.textContent === 'fixture.md' && !!heading && heading.textContent.includes('体检固定文档')
              && !!document.querySelector('.ProseMirror .tableWrapper') && !!document.querySelector('.ProseMirror pre');
          })()`), { timeout: 15000, interval: 100 });
          await waitForLayoutSettled(cdp);
          await sleep(150);
          return { pass: true, problems: [] };
        });
        if (!loadedFixture.pass) {
          record(2, '白纸与编辑区不撑宽', {
            pass: false,
            problems: [...(welcomeStretch.problems || []).map((p) => `[欢迎页] ${p}`), `[fixture] 载入失败：${loadedFixture.problems.join('；')}`],
            details: { welcome: welcomeStretch.details, fixture: null },
          });
          record(3, '超宽表格与长代码只在各自容器内横滚', { pass: false, problems: ['fixture 文档未载入'], details: null });
          record(4, '真鼠标拖选点击「金句卡」不消失', { pass: false, problems: ['fixture 文档未载入'], details: null });
        } else {
          const fixtureStretch = await attempt(() => checkNoHorizontalStretch(cdp, 'fixture 文档'));
          const problems = [
            ...(welcomeStretch.problems || []).map((p) => `[欢迎页] ${p}`),
            ...(fixtureStretch.problems || []).map((p) => `[fixture] ${p}`),
          ];
          record(2, '白纸与编辑区不撑宽', {
            pass: welcomeStretch.pass === true && fixtureStretch.pass === true,
            problems,
            summary: `欢迎页与 fixture 两态均无横向溢出；${welcomeStretch.summary || ''}；${fixtureStretch.summary || ''}`,
            details: { welcome: welcomeStretch.details, fixture: fixtureStretch.details },
          });
          record(3, '超宽表格与长代码只在各自容器内横滚', await attempt(() => checkWideBlocks(cdp)));
          record(4, '真鼠标拖选点击「金句卡」不消失', await attempt(() => checkQuoteCardFlow(cdp)));
        }
      }

      record(5, '零致命运行时错误', checkNoFatalErrors(tracker));
      allResults.push({ label, metrics });
      console.log('');
    }

    const failed = allResults.flatMap((group) => group.metrics.filter((metric) => !metric.pass)
      .map((metric) => `${group.label} 第 ${metric.id} 项「${metric.name}」`));
    const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
    const cleanupResult = await cleanup();
    const cleanupOk = cleanupResult.profileGone && cleanupResult.browserExited && cleanupResult.previewExited;
    console.log('========== 体检汇总 ==========');
    for (const group of allResults) {
      const passed = group.metrics.filter((metric) => metric.pass).length;
      console.log(`${group.label}：${passed}/${group.metrics.length} 项通过`);
    }
    if (tracker.logs.length) {
      console.log(`过程日志（不判失败）：${tracker.logs.length} 条`);
      for (const line of tracker.logs.slice(0, 5)) console.log(`  - ${line}`);
    }
    if (failed.length) {
      console.log(`结论：失败（${failed.length} 项）`);
      for (const item of failed) console.log(`  - ${item}`);
    } else if (!cleanupOk) {
      console.log('结论：5 项硬指标在两档窗口全部通过，但清理未完成');
    } else {
      console.log('结论：5 项硬指标在两档窗口全部通过');
    }
    console.log(`总耗时：${elapsed}s`);
    reportCleanup(cleanupResult);
    process.exitCode = failed.length || !cleanupOk ? 1 : 0;
  } finally {
    reportCleanup(await cleanup());
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }
}

main().catch((err) => {
  console.error(`体检脚本出错：${err instanceof Error ? err.stack || err.message : String(err)}`);
  process.exitCode = 1;
});
