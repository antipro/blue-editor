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
  { name: '宽窗口', width: 1366, height: 820, dock: 'left' },
  { name: '窄窗口', width: 760, height: 820, dock: 'left' },
  { name: '右停靠·宽窗口', width: 1366, height: 820, dock: 'right' },
  { name: '右停靠·窄窗口', width: 760, height: 820, dock: 'right' },
];
const OUTLINE_DOCK_WIDTH = 208;
const OUTLINE_MIN_STAGE_WIDTH = 760;
const AVOID_TIP = '已选择右侧，空间够用时自动移过去。可在命令面板收回左侧';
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
  const makeBucket = () => ({ fatal: [], warnings: [], logs: [], requests: new Map(), pageErrors: [] });
  let bucket = makeBucket();
  return {
    get fatal() { return bucket.fatal; },
    get warnings() { return bucket.warnings; },
    get logs() { return bucket.logs; },
    get pageErrors() { return bucket.pageErrors; },
    /** 每组开始前换一个全新的记录桶，四组之间不串组 */
    reset() { bucket = makeBucket(); },
    /** 重新导航前先把旧页面里的 __healthErrors 收进来，避免随文档卸载丢失 */
    async harvestPageErrors(cdp) {
      try {
        const errors = await cdp.evaluate(`Array.isArray(window.__healthErrors) ? window.__healthErrors.slice() : []`);
        for (const err of errors || []) {
          const message = String(err);
          if (!bucket.pageErrors.includes(message)) bucket.pageErrors.push(message);
        }
      } catch {
        // 旧页面已不可求值时忽略
      }
    },
    attach(cdp) {
      cdp.on('Runtime.exceptionThrown', ({ exceptionDetails }) => {
        const desc = exceptionDetails?.exception?.description || exceptionDetails?.text || '未捕获异常';
        bucket.fatal.push(`未捕获异常：${desc}`);
      });
      cdp.on('Runtime.consoleAPICalled', ({ type, args }) => {
        const text = (args || []).map((arg) => arg.value ?? arg.description ?? '').join(' ');
        if (type === 'warning' || type === 'warn') bucket.warnings.push(text);
        else if (type === 'error') bucket.logs.push(`console.error：${text}`);
      });
      cdp.on('Log.entryAdded', ({ entry }) => {
        if (!entry) return;
        if (entry.level === 'error') bucket.logs.push(`日志错误[${entry.source}]：${entry.text}${entry.url ? ` (${entry.url})` : ''}`);
        else if (entry.level === 'warning') bucket.warnings.push(entry.text || '');
      });
      cdp.on('Network.requestWillBeSent', ({ requestId, request }) => {
        if (requestId && request?.url) bucket.requests.set(requestId, request.url);
      });
      cdp.on('Network.responseReceived', ({ response, type }) => {
        if (!response?.url || !response.url.startsWith(baseUrl)) return;
        if (response.status < 400) return;
        const message = `本地请求返回 ${response.status}（${type || '未知类型'}）${response.url}`;
        if (CRITICAL_RESOURCE_TYPES.has(type)) bucket.fatal.push(message);
        else bucket.logs.push(message);
      });
      cdp.on('Network.loadingFailed', ({ requestId, type, errorText, canceled }) => {
        if (canceled || errorText === 'net::ERR_ABORTED') return;
        if (!CRITICAL_RESOURCE_TYPES.has(type)) return;
        const url = bucket.requests.get(requestId) || '';
        if (url && !url.startsWith(baseUrl)) return;
        bucket.fatal.push(`本地关键资源加载失败（${type}）${errorText} ${url}`);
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
  // 无头环境动画帧可能停摆，就绪后主动补采一帧，保证首帧检查拿到应用就绪后的状态
  await cdp.evaluate(`window.__healthSampleNow && window.__healthSampleNow()`).catch(() => {});
}

function seedFor(viewport) {
  const right = viewport.dock === 'right';
  return {
    settings: {
      outlineDock: right ? 'right' : 'left',
      sidebar: true,
      sidebarPane: right ? 'outline' : 'files',
      sidebarWidth: 248,
    },
    boot: {
      sidebar: '1',
      immersive: '0',
      outlineDock: right ? 'right' : 'left',
      sidebarWidth: '248',
    },
  };
}

// 每轮导航前写入独立测试存储，并逐帧记录启动类、舞台宽度与左右宿主可见性，用于首帧不闪检查
function buildSeedScript(seed, viewport) {
  const settingsJson = JSON.stringify(JSON.stringify(seed.settings));
  return `(() => {
  try {
    localStorage.clear();
    localStorage.setItem('blue-editor-v1-settings', ${settingsJson});
    localStorage.setItem('blue-editor:boot-sidebar', ${JSON.stringify(seed.boot.sidebar)});
    localStorage.setItem('blue-editor:boot-immersive', ${JSON.stringify(seed.boot.immersive)});
    localStorage.setItem('blue-editor:boot-outline-dock', ${JSON.stringify(seed.boot.outlineDock)});
    localStorage.setItem('blue-editor:boot-sidebar-width', ${JSON.stringify(seed.boot.sidebarWidth)});
  } catch (e) {}
  window.__healthErrors = [];
  window.addEventListener('error', (e) => { try { window.__healthErrors.push(String(e.message || (e.error && e.error.message) || 'error')); } catch (_) {} });
  window.addEventListener('unhandledrejection', (e) => { try { const r = e.reason; window.__healthErrors.push(String((r && (r.stack || r.message)) || r || 'rejection')); } catch (_) {} });
  window.__healthFrames = [];
  let frames = 0, readyAt = -1;
  const sample = () => {
    try {
      const de = document.documentElement;
      const ws = document.getElementById('workspace');
      const sidebar = document.getElementById('sidebar');
      const stage = document.getElementById('editor-stage');
      const dock = document.getElementById('outline-dock');
      const ul = document.getElementById('outline-list');
      const tabOutline = document.getElementById('tab-outline');
      const cs = (el, pseudo) => el ? getComputedStyle(el, pseudo) : null;
      const dockCs = cs(dock);
      const afterCs = ws ? getComputedStyle(ws, '::after') : null;
      let afterWidth = 0;
      if (afterCs && afterCs.content && afterCs.content !== 'none' && afterCs.content !== 'normal') afterWidth = parseFloat(afterCs.width) || 0;
      const title = document.querySelector('.tab-item.active .tab-title');
      const sw = sidebar ? sidebar.getBoundingClientRect().width : 0;
      const st = stage ? stage.getBoundingClientRect() : null;
      const dw = dock ? dock.getBoundingClientRect().width : 0;
      window.__healthFrames.push({
        t: Math.round(performance.now()),
        cls: de ? de.className : '',
        sidebarHidden: sidebar ? sidebar.classList.contains('hidden') : null,
        sidebarWidth: Math.round(sw * 100) / 100,
        stageWidth: st ? Math.round(st.width * 100) / 100 : 0,
        stageLeft: st ? Math.round(st.left * 100) / 100 : 0,
        workspaceWidth: ws ? Math.round(ws.getBoundingClientRect().width * 100) / 100 : 0,
        dockHidden: dock ? dock.classList.contains('hidden') : null,
        dockDisplay: dockCs ? dockCs.display : '',
        dockVisibility: dockCs ? dockCs.visibility : '',
        dockWidth: Math.round(dw * 100) / 100,
        afterWidth: Math.round(afterWidth * 100) / 100,
        tabOutlineDisplay: tabOutline ? cs(tabOutline).display : '',
        outlineParent: ul && ul.parentElement ? ul.parentElement.id : '',
        hasApp: !!window.__blueV1,
        hasTab: !!title,
        cssReady: !!ws && cs(ws).display === 'flex',
      });
    } catch (_) {}
  };
  const loop = () => {
    sample();
    frames++;
    if (window.__blueV1 && readyAt < 0) readyAt = frames;
    const stop = (readyAt > 0 && frames - readyAt >= 25) || frames >= 240;
    if (!stop) requestAnimationFrame(loop);
  };
  sample();
  window.__healthSampleNow = sample;
  requestAnimationFrame(loop);
  try {
    // 主脚本撤下启动类的前一刻同步采样，确保样式已生效时能稳定记录首帧占位状态
    const origRemove = DOMTokenList.prototype.remove;
    DOMTokenList.prototype.remove = function (...args) {
      if (document.documentElement && this === document.documentElement.classList && document.getElementById('workspace')) sample();
      return origRemove.apply(this, args);
    };
    const origAdd = DOMTokenList.prototype.add;
    DOMTokenList.prototype.add = function (...args) {
      const result = origAdd.apply(this, args);
      if (document.documentElement && this === document.documentElement.classList) sample();
      return result;
    };
  } catch (_) {}
  try {
    const mo = new MutationObserver(() => sample());
    if (document.documentElement) mo.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'], childList: true });
    document.addEventListener('readystatechange', sample);
    document.addEventListener('DOMContentLoaded', sample);
    window.addEventListener('load', sample);
  } catch (_) {}
})();`;
}

async function setViewportMetrics(cdp, viewport) {
  await cdp.send('Page.bringToFront').catch(() => {});
  await syncWindowBounds(cdp, viewport);
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: 1,
    mobile: false,
  });
}

// 读取停靠布局关键尺寸，供右停靠、避让与边界断言共用
const DOCK_SNAPSHOT_EXPR = `(() => {
  const q = (id) => document.getElementById(id);
  const ws = q('workspace'), sidebar = q('sidebar'), stage = q('editor-stage'), dock = q('outline-dock'), ul = q('outline-list');
  const panes = q('panes'), scroll = q('wysiwyg-scroll'), sheet = document.querySelector('.editor-sheet');
  const editor = document.querySelector('.ProseMirror'), canvas = q('editor-canvas');
  const rect = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
  const css = (el) => { if (!el) return null; const c = getComputedStyle(el); return { display: c.display, visibility: c.visibility, position: c.position, zIndex: c.zIndex, paddingLeft: parseFloat(c.paddingLeft) || 0, paddingRight: parseFloat(c.paddingRight) || 0, backgroundColor: c.backgroundColor }; };
  const dockCss = css(dock);
  const sidebarCssFull = css(sidebar);
  const scrollCss = css(scroll);
  let scrollbarWidth = 0;
  try {
    const probe = document.createElement('div');
    probe.style.cssText = 'position:absolute;left:-9999px;top:0;width:100px;height:100px;overflow-y:scroll;visibility:hidden;';
    document.body.appendChild(probe);
    scrollbarWidth = probe.offsetWidth - probe.clientWidth;
    probe.remove();
  } catch (_) {}
  let settingsDock = null;
  try { settingsDock = JSON.parse(localStorage.getItem('blue-editor-v1-settings') || '{}').outlineDock; } catch (_) {}
  return {
    innerWidth: window.innerWidth, innerHeight: window.innerHeight,
    docScrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
    workspace: rect(ws), workspaceScrollWidth: ws ? ws.scrollWidth : 0, workspaceClientWidth: ws ? ws.clientWidth : 0,
    sidebar: rect(sidebar), sidebarHidden: sidebar ? sidebar.classList.contains('hidden') : null,
    sidebarCss: sidebarCssFull,
    stage: rect(stage), dock: rect(dock),
    dockHidden: dock ? dock.classList.contains('hidden') : null,
    dockInert: dock ? (dock.hasAttribute('inert') || dock.inert === true) : null,
    dockDisplay: dockCss ? dockCss.display : '', dockVisibility: dockCss ? dockCss.visibility : '',
    dockBackground: dockCss ? dockCss.backgroundColor : '',
    dockPosition: dockCss ? dockCss.position : '', dockZIndex: dockCss ? dockCss.zIndex : '',
    dockScrollWidth: dock ? dock.scrollWidth : 0, dockClientWidth: dock ? dock.clientWidth : 0,
    ul: rect(ul), ulScrollWidth: ul ? ul.scrollWidth : 0, ulClientWidth: ul ? ul.clientWidth : 0,
    ulParent: ul && ul.parentElement ? ul.parentElement.id : '', ulCount: document.querySelectorAll('#outline-list').length,
    panes: rect(panes), panesWideBlocks: panes ? panes.classList.contains('wide-blocks') : false,
    scroll: rect(scroll), scrollClientWidth: scroll ? scroll.clientWidth : 0, scrollOffsetWidth: scroll ? scroll.offsetWidth : 0,
    scrollbarWidth, scrollScrollWidth: scroll ? scroll.scrollWidth : 0,
    containerWidth: scroll ? Math.round((scroll.clientWidth - scrollCss.paddingLeft - scrollCss.paddingRight) * 100) / 100 : 0,
    sheet: rect(sheet), editor: rect(editor), canvas: rect(canvas),
    editorMaxWidth: parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--editor-max-width')) || 0,
    reserve: ws ? ws.style.getPropertyValue('--outline-reserve') : '',
    rail: ws ? getComputedStyle(ws).getPropertyValue('--rail') : '',
    outlineTabHidden: q('tab-outline') ? q('tab-outline').classList.contains('hidden') : null,
    outlineTabSelected: q('tab-outline') ? q('tab-outline').getAttribute('aria-selected') : null,
    outlineTabActive: q('tab-outline') ? q('tab-outline').classList.contains('active') : null,
    filesPaneHidden: q('pane-files') ? q('pane-files').classList.contains('hidden') : null,
    outlinePaneHidden: q('pane-outline') ? q('pane-outline').classList.contains('hidden') : null,
    searchPaneHidden: q('pane-search') ? q('pane-search').classList.contains('hidden') : null,
    activeTab: document.querySelector('.stab.active') ? document.querySelector('.stab.active').dataset.pane : '',
    focusId: document.activeElement ? (document.activeElement.id || document.activeElement.tagName) : '',
    toast: q('toast') ? q('toast').textContent : '',
    settingsDock,
    outlineParent: ul && ul.parentElement ? ul.parentElement.id : '',
    outlineItems: ul ? [...ul.querySelectorAll('li')].length : 0,
    bootClasses: document.documentElement.className,
    bootWidthVar: document.documentElement.style.getPropertyValue('--boot-sidebar-width'),
    rightBtnTitle: q('btn-outline-right') ? q('btn-outline-right').title : '',
    rightBtnDesc: q('btn-outline-right') ? q('btn-outline-right').getAttribute('aria-description') : '',
    immersive: document.body.classList.contains('immersive-mode'),
    outlineListText: ul ? (ul.textContent || '').slice(0, 80) : '',
  };
})()`;

async function readDockSnapshot(cdp) {
  return cdp.evaluate(DOCK_SNAPSHOT_EXPR);
}

const near = (a, b, tol = 1) => Math.abs(a - b) <= tol;
const fmt = (n) => (typeof n === 'number' ? Number(n.toFixed(2)) : n);

// 校验三栏/两栏/避让时的几何关系与边界不重叠
function checkDockGeometry(snap, viewport, label) {
  const problems = [];
  const W = viewport.width;
  if (!snap) return ['无法读取停靠布局快照'];
  if (snap.innerWidth !== W) problems.push(`${label}：视口宽度 ${snap.innerWidth} 与预期 ${W} 不一致`);
  if (snap.ulCount !== 1) problems.push(`${label}：#outline-list 数量为 ${snap.ulCount}（应为 1）`);
  if (snap.docScrollWidth > W + 1) problems.push(`${label}：页面水平溢出 scrollWidth=${snap.docScrollWidth} > ${W}`);
  if (snap.workspaceScrollWidth > snap.workspaceClientWidth + 1) problems.push(`${label}：#workspace 横向溢出 ${snap.workspaceScrollWidth} > ${snap.workspaceClientWidth}`);
  const dockVisible = snap.dockHidden === false && snap.dockDisplay !== 'none' && !!snap.dock && snap.dock.width > 0;
  if (viewport.dock === 'left') {
    if (dockVisible) problems.push(`${label}：左停靠偏好下右栏不应显示`);
    if (snap.reserve !== '0px' && snap.reserve !== '') problems.push(`${label}：左停靠偏好下 --outline-reserve=${snap.reserve}（应为 0px）`);
    if (snap.ulParent !== 'pane-outline') problems.push(`${label}：#outline-list 父节点应为 pane-outline，实际 ${snap.ulParent}`);
    if (snap.sidebarHidden !== false) problems.push(`${label}：左栏应展开`);
    if (snap.stage && snap.sidebar && !near(snap.stage.width, W - snap.sidebar.width, 1)) {
      problems.push(`${label}：舞台宽度 ${fmt(snap.stage.width)} 与 W−L=${fmt(W - snap.sidebar.width)} 不一致`);
    }
    if (snap.stage && !near(snap.stage.right, W, 1)) problems.push(`${label}：舞台右边界 ${fmt(snap.stage.right)} 未贴齐窗口 ${W}`);
    if (snap.dockInert !== true) problems.push(`${label}：隐藏的右栏应保持 inert`);
    return problems;
  }
  const rightWants = seedFor(viewport).settings.outlineDock === 'right';
  if (snap.settingsDock !== 'right') problems.push(`${label}：持久化偏好应保留 outlineDock=right，实际 ${snap.settingsDock}`);
  const L = snap.sidebarHidden ? 0 : snap.sidebar.width;
  const shouldFit = rightWants && W > 610 && (W - L - OUTLINE_DOCK_WIDTH >= OUTLINE_MIN_STAGE_WIDTH);
  if (viewport.width >= 1366) {
    // 宽窗右停靠：确实三栏，舞台 910，右栏 208，默认版心 780 与宽块
    if (!shouldFit) problems.push(`${label}：宽窗 ${W} 且左栏 ${fmt(L)} 应满足三栏条件`);
    if (snap.sidebarHidden !== false) problems.push(`${label}：宽窗左栏应展开`);
    if (!near(snap.sidebar.width, 248, 1)) problems.push(`${label}：左栏宽 ${fmt(snap.sidebar.width)}（应为 248）`);
    if (!snap.stage || !near(snap.stage.width, 910, 1)) problems.push(`${label}：舞台宽 ${snap.stage ? fmt(snap.stage.width) : '缺失'}（应为 910）`);
    if (!snap.dock || !near(snap.dock.width, 208, 1)) problems.push(`${label}：右栏宽 ${snap.dock ? fmt(snap.dock.width) : '缺失'}（应为 208）`);
    if (dockVisible !== true) problems.push(`${label}：右栏未显示（hidden=${snap.dockHidden}, display=${snap.dockDisplay}）`);
    if (snap.dockVisibility === 'hidden') problems.push(`${label}：右栏内容仍为 visibility:hidden`);
    if (snap.dockInert !== false) problems.push(`${label}：可见右栏不应保持 inert`);
    if (snap.sidebar && snap.stage && snap.stage.left + 1 < snap.sidebar.right) problems.push(`${label}：左栏与舞台重叠（sidebar.right=${fmt(snap.sidebar.right)} > stage.left=${fmt(snap.stage.left)}）`);
    if (snap.dock && snap.stage && !near(snap.dock.left, snap.stage.right, 1)) problems.push(`${label}：右栏与舞台之间不贴合或重叠（stage.right=${fmt(snap.stage.right)} dock.left=${fmt(snap.dock.left)}）`);
    if (snap.dock && !near(snap.dock.right, W, 1)) problems.push(`${label}：右栏右边界 ${fmt(snap.dock.right)} 未贴齐窗口 ${W}`);
    if (snap.dock && snap.stage && !near(snap.dock.height, snap.stage.height, 1)) problems.push(`${label}：右栏高度 ${fmt(snap.dock.height)} 未占满工作区高度 ${fmt(snap.stage.height)}`);
    if (snap.dockScrollWidth > snap.dockClientWidth + 1) problems.push(`${label}：右栏横向溢出 ${snap.dockScrollWidth} > ${snap.dockClientWidth}`);
    if (snap.ulScrollWidth > snap.ulClientWidth + 1) problems.push(`${label}：大纲列表横向溢出 ${snap.ulScrollWidth} > ${snap.ulClientWidth}`);
    if (snap.dock && snap.ul && (snap.ul.left < snap.dock.left - 1 || snap.ul.right > snap.dock.right + 1)) problems.push(`${label}：大纲列表超出右栏范围`);
    if (snap.ulParent !== 'outline-dock') problems.push(`${label}：#outline-list 父节点应为 outline-dock，实际 ${snap.ulParent}`);
    if (snap.outlineTabHidden !== true) problems.push(`${label}：右停靠时左侧大纲页签应隐藏`);
    if (snap.outlineTabSelected !== 'false') problems.push(`${label}：隐藏的大纲页签 aria-selected 应为 false`);
    if (snap.activeTab !== 'files') problems.push(`${label}：左栏实际页应为 files，实际 ${snap.activeTab}`);
    if (snap.filesPaneHidden !== false) problems.push(`${label}：左栏文件页应可见`);
    if (snap.outlinePaneHidden !== true) problems.push(`${label}：左栏大纲页应隐藏`);
    if (snap.reserve !== 'var(--outline-dock-width)') problems.push(`${label}：--outline-reserve=${snap.reserve}（应为 var(--outline-dock-width)）`);
    if (snap.stage && snap.sheet && (snap.sheet.left < snap.stage.left - 1 || snap.sheet.right > snap.stage.right + 1)) {
      problems.push(`${label}：纸张超出舞台范围（sheet ${fmt(snap.sheet.left)}~${fmt(snap.sheet.right)}，stage ${fmt(snap.stage.left)}~${fmt(snap.stage.right)}）`);
    }
    if (snap.editor && !near(snap.editor.width, 780, 1)) problems.push(`${label}：默认版心应为 780，实际 ${fmt(snap.editor.width)}`);
    // 滚动容器应贴齐舞台；两侧预留槽宽随系统滚动条实测（macOS 覆盖式滚动条为 0，不写死 890）
    if (!near(snap.scrollOffsetWidth, snap.stage.width, 1)) {
      problems.push(`${label}：编辑区滚动容器宽 ${fmt(snap.scrollOffsetWidth)}（应贴齐舞台 ${fmt(snap.stage.width)}）`);
    }
    const expectedScrollClient = snap.scrollOffsetWidth - 2 * (snap.scrollbarWidth || 0);
    if (!near(snap.scrollClientWidth, expectedScrollClient, 1)) {
      problems.push(`${label}：richScroll.clientWidth=${fmt(snap.scrollClientWidth)}（按实测滚动条宽 ${fmt(snap.scrollbarWidth)} 与两侧预留应为 ${fmt(expectedScrollClient)}）`);
    }
    const containerPad = Math.min(20, Math.max(7, snap.scrollClientWidth * 0.01));
    const expectedContainer = snap.scrollClientWidth - 2 * containerPad;
    if (!near(snap.containerWidth, expectedContainer, 2.5)) {
      problems.push(`${label}：容器内容宽 ${fmt(snap.containerWidth)} 与按滚动容器宽推算的 ${fmt(expectedContainer)} 不一致`);
    }
    if (snap.panesWideBlocks !== true) problems.push(`${label}：默认条件下 .wide-blocks 应启用`);
    if (snap.scrollScrollWidth > snap.scrollClientWidth + 1) problems.push(`${label}：编辑区横向溢出 ${snap.scrollScrollWidth} > ${snap.scrollClientWidth}`);
  } else if (viewport.width === 760) {
    // 窄窗右停靠：偏好保留但空间不足，自动回左且绝不留 208px 空位
    if (shouldFit) problems.push(`${label}：760 宽不该满足停靠条件`);
    if (dockVisible) problems.push(`${label}：窄窗右栏不应显示（宽 ${fmt(snap.dock ? snap.dock.width : 0)}）`);
    if (snap.dockDisplay !== 'none') problems.push(`${label}：窄窗右栏 display=${snap.dockDisplay}（应为 none）`);
    if (snap.dock && !near(snap.dock.width, 0, 1)) problems.push(`${label}：窄窗右栏仍占 ${fmt(snap.dock.width)}px`);
    if (snap.dockInert !== true) problems.push(`${label}：窄窗右栏应保持 inert`);
    if (snap.reserve !== '0px') problems.push(`${label}：窄窗 --outline-reserve=${snap.reserve}（应为 0px）`);
    if (snap.ulParent !== 'pane-outline') problems.push(`${label}：窄窗列表应回到 pane-outline，实际 ${snap.ulParent}`);
    if (snap.outlinePaneHidden !== false) problems.push(`${label}：窄窗左栏大纲页应可见`);
    if (snap.filesPaneHidden !== true) problems.push(`${label}：窄窗左栏应显示大纲页`);
    if (snap.activeTab !== 'outline') problems.push(`${label}：窄窗左栏实际页应为 outline，实际 ${snap.activeTab}`);
    if (snap.outlineTabHidden !== false) problems.push(`${label}：窄窗左侧大纲页签不应隐藏`);
    if (snap.outlineTabSelected !== 'true') problems.push(`${label}：窄窗大纲页签应选中`);
    if (snap.sidebarHidden !== false) problems.push(`${label}：窄窗左栏应保持展开`);
    if (!near(snap.sidebar.width, 248, 1)) problems.push(`${label}：窄窗左栏宽 ${fmt(snap.sidebar.width)}（应为 248）`);
    if (!snap.stage || !near(snap.stage.width, 512, 1)) problems.push(`${label}：窄窗舞台宽 ${snap.stage ? fmt(snap.stage.width) : '缺失'}（应为 512，W−L）`);
    if (snap.stage && !near(snap.stage.right, W, 1)) problems.push(`${label}：窄窗舞台右边界 ${fmt(snap.stage.right)} 未贴齐窗口 ${W}（疑似留下 208px 空位）`);
    if (snap.stage && snap.sidebar && !near(snap.stage.left, snap.sidebar.right, 1)) problems.push(`${label}：窄窗舞台未紧贴左栏`);
    if (snap.sheet && snap.stage && (snap.sheet.left < snap.stage.left - 1 || snap.sheet.right > snap.stage.right + 1)) problems.push(`${label}：窄窗纸张超出舞台`);
  }
  return problems;
}

// 首帧检查：读注入脚本逐帧记录的数据，确认无双重占位、无空白右栏标题、无整页跳动
async function checkFirstFrame(cdp, viewport) {
  const allFrames = await cdp.evaluate(`window.__healthFrames || []`);
  const problems = [];
  if (!Array.isArray(allFrames) || !allFrames.length) return { pass: false, problems: ['首帧记录为空'], summary: '', details: allFrames };
  // 只看样式已生效且完成布局的帧，忽略 HTML 解析中途尚未来得及排版的瞬态样本
  const frames = allFrames.filter(f => f.cssReady !== false);
  const laidOut = frames.filter(f => f.cssReady === true && f.workspaceWidth > 0 && f.stageWidth > 0);
  if (!laidOut.length) problems.push('没有任何一帧完成样式布局（未能记录舞台宽度）');
  const right = viewport.dock === 'right';
  const last = frames[frames.length - 1] || allFrames[allFrames.length - 1];
  if (last && /boot-/.test(last.cls)) problems.push(`应用就绪后仍残留启动类：${last.cls}`);
  if (frames.some(f => f.afterWidth > 0.5)) {
    if (!right || viewport.width !== 1366) problems.push(`非宽窗右停靠出现了 #workspace::after 占位（宽度 ${Math.max(...frames.map(f => f.afterWidth))}）`);
  }
  for (const f of laidOut) {
    const dockVisible = f.dockHidden === false && f.dockDisplay !== 'none' && f.dockWidth > 0;
    if (f.afterWidth > 0.5 && dockVisible) {
      problems.push(`首帧同时出现伪元素占位（${f.afterWidth}px）与真实右栏（${f.dockWidth}px）`);
      break;
    }
    if (dockVisible && f.dockVisibility !== 'hidden' && !f.hasTab) {
      problems.push(`首帧露出空白右栏内容（visibility=${f.dockVisibility}，尚无活动文档）`);
      break;
    }
  }
  if (right && viewport.width === 1366) {
    const bootFrames = frames.filter(f => /boot-outline-right/.test(f.cls));
    if (!bootFrames.length) problems.push('首帧未命中右停靠占位缓存（未观察到 boot-outline-right）');
    const bootLayout = bootFrames.filter(f => f.cssReady === true);
    if (!bootLayout.length) problems.push('boot-outline-right 期间没有完成样式布局的帧，无法核对占位宽度');
    const badAfter = bootLayout.find(f => Math.abs(f.afterWidth - OUTLINE_DOCK_WIDTH) > 1);
    if (badAfter) problems.push(`boot-outline-right 期间伪元素占位宽度 ${badAfter.afterWidth}（应为 208）`);
    const badDock = bootLayout.find(f => f.dockHidden !== true || f.dockDisplay !== 'none');
    if (badDock) problems.push('boot-outline-right 期间真实右栏不应显示');
    const badTab = bootLayout.find(f => f.tabOutlineDisplay !== 'none');
    if (badTab) problems.push('boot-outline-right 期间左侧大纲页签不应显示');
    const widths = [...new Set(laidOut.map(f => Math.round(f.stageWidth)))];
    if (widths.length !== 1 || !near(widths[0], 910, 1)) problems.push(`首帧舞台宽度发生跳动：${widths.join(' → ')}（应稳定为 910）`);
  } else if (right && viewport.width === 760) {
    if (frames.some(f => /boot-outline-right/.test(f.cls))) problems.push('760 窄窗首帧不应出现 boot-outline-right 占位');
    const widths = [...new Set(laidOut.map(f => Math.round(f.stageWidth)))];
    if (widths.length !== 1 || !near(widths[0], 512, 1)) problems.push(`窄窗首帧舞台宽度发生跳动：${widths.join(' → ')}（应稳定为 512）`);
    if (laidOut.some(f => f.dockHidden === false && f.dockDisplay !== 'none' && f.dockWidth > 0)) problems.push('窄窗首帧不应显示右栏');
    if (last && last.outlineParent !== 'pane-outline') problems.push(`窄窗就绪后列表应回到 pane-outline，实际 ${last.outlineParent}`);
  } else if (!right) {
    const widths = [...new Set(laidOut.map(f => Math.round(f.stageWidth)))];
    const expect = viewport.width === 1366 ? 1118 : 512;
    if (widths.length !== 1 || !near(widths[0], expect, 1)) problems.push(`左停靠首帧舞台宽度不稳定：${widths.join(' → ')}（应稳定为 ${expect}）`);
    if (frames.some(f => /boot-outline-right/.test(f.cls))) problems.push('左停靠首帧不应出现 boot-outline-right 占位');
  }
  return {
    pass: problems.length === 0,
    problems,
    summary: `逐帧采样 ${allFrames.length} 帧（有效布局 ${laidOut.length} 帧）：${right && viewport.width === 1366 ? '命中 boot-outline-right 占位且无双重占位/空白右栏，' : ''}舞台宽度稳定，应用就绪后无残留启动类`,
    details: { frames: laidOut.slice(0, 12), total: allFrames.length, invalid: allFrames.filter(f => !(f.cssReady === true)).slice(0, 6) },
  };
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

// Issue #29：同一篇文档进出沉浸模式，等外层滑块真正隐藏后再检查内部滚动条。
async function checkWideBlocks(cdp) {
  const normal = await measureWideBlocks(cdp, false);
  const f11 = { key: 'F11', code: 'F11', vk: 122 };
  await pressCdpKey(cdp, f11);
  try {
    await waitForPanEndAndSettle(cdp);
    await waitFor('沉浸模式主滚动条静止', () => cdp.evaluate(
      `!!document.querySelector('.immersive-mode #wysiwyg-scroll:not(.is-scrolling)')`
    ));
    const immersive = await measureWideBlocks(cdp, true);
    const stretch = await checkNoHorizontalStretch(cdp, '沉浸模式');
    const problems = [...normal.problems, ...[...immersive.problems, ...stretch.problems].map(p => `[沉浸] ${p}`)];
    return {
      pass: problems.length === 0,
      problems,
      summary: `${normal.summary}；沉浸模式复测通过，表格和代码滑块静止可见`,
      details: { normal: normal.details, immersive: immersive.details, stretch: stretch.details },
    };
  } finally {
    if (await cdp.evaluate(`document.body.classList.contains('immersive-mode')`)) {
      await pressCdpKey(cdp, f11);
      await waitForPanEndAndSettle(cdp);
    }
  }
}

async function measureWideBlocks(cdp, immersive) {
  const data = await cdp.evaluate(`(() => {
    const paper = document.querySelector('.editor-sheet');
    const editor = document.querySelector('.ProseMirror');
    if (!paper || !editor) return { missing: true };
    const tables = [...editor.querySelectorAll('.tableWrapper > table')];
    const byColumns = count => tables.find(t => t.rows[0]?.cells.length === count);
    const table = byColumns(16);
    const wrap = table?.parentElement;
    const pre = editor.querySelector('pre');
    const ordinary = [3, 6].map(columns => {
      const t = byColumns(columns);
      if (!t) return { columns, missing: true };
      const box = t.parentElement;
      const cells = t.rows[1].cells;
      const wraps = el => {
        if (!el) return false;
        const range = document.createRange();
        range.selectNodeContents(el);
        const lines = range.getClientRects();
        return lines.length > 1 && lines[0].top < lines[lines.length - 1].top;
      };
      return {
        columns, clientWidth: box.clientWidth, scrollWidth: box.scrollWidth,
        fits: Math.abs(t.getBoundingClientRect().width - editor.getBoundingClientRect().width) < 1,
        wrapped: columns === 3 ? wraps(cells[1].querySelector('p')) && wraps(cells[2].querySelector('a'))
          : wraps(cells[5].querySelector('p')),
      };
    });
    const scrollbar = el => ({
      color: getComputedStyle(el).scrollbarColor,
      thumb: getComputedStyle(el, '::-webkit-scrollbar-thumb').backgroundColor,
      height: parseFloat(getComputedStyle(el, '::-webkit-scrollbar').height),
    });
    const rect = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
    };
    const outerScroll = document.getElementById('wysiwyg-scroll');
    let outerIdleThumb = '';
    let outerActiveThumb = '';
    if (outerScroll) {
      outerIdleThumb = getComputedStyle(outerScroll, '::-webkit-scrollbar-thumb').backgroundColor;
      const had = outerScroll.classList.contains('is-scrolling');
      outerScroll.classList.add('is-scrolling');
      outerActiveThumb = getComputedStyle(outerScroll, '::-webkit-scrollbar-thumb').backgroundColor;
      if (!had) outerScroll.classList.remove('is-scrolling');
    }
    const rawTable = editor.querySelector('.raw-html-block-preview table');
    return {
      paper: rect(paper),
      ordinary,
      idle: !!document.querySelector('.immersive-mode #wysiwyg-scroll:not(.is-scrolling)'),
      outerScrollbar: outerScroll ? { idleThumb: outerIdleThumb, activeThumb: outerActiveThumb } : null,
      rawTable: rawTable ? {
        rect: rect(rawTable),
        cellMinWidth: getComputedStyle(rawTable.querySelector('td, th')).minWidth,
      } : null,
      wideBlocks: !!document.getElementById('panes')?.classList.contains('wide-blocks'),
      tableWrapper: wrap ? {
        scrollbar: scrollbar(wrap),
        minColumn: Math.min(...[...table.rows[0].cells].map(cell => cell.getBoundingClientRect().width)),
        rect: rect(wrap),
        clientWidth: wrap.clientWidth,
        scrollWidth: wrap.scrollWidth,
        overflowX: getComputedStyle(wrap).overflowX,
        columns: table ? table.querySelectorAll('tr').item(0)?.children.length ?? 0 : 0,
        rows: table ? table.querySelectorAll('tr').length : 0,
      } : null,
      pre: pre ? {
        scrollbar: scrollbar(pre),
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
  for (const t of data.ordinary) {
    if (t.missing) problems.push(`找不到 ${t.columns} 列普通表格`);
    else if (!t.fits || !t.wrapped || t.scrollWidth > t.clientWidth) {
      problems.push(`${t.columns} 列表格应贴合正文并自动换行：${JSON.stringify(t)}`);
    }
  }
  if (immersive) {
    if (!data.idle) problems.push('测量时未处于沉浸静止态');
    if (!data.outerScrollbar || data.outerScrollbar.idleThumb !== 'rgba(0, 0, 0, 0)'
      || !data.outerScrollbar.activeThumb || data.outerScrollbar.activeThumb === 'rgba(0, 0, 0, 0)') {
      problems.push(`外层主滚动条沉浸下应静止隐藏、滚动显现：${JSON.stringify(data.outerScrollbar)}`);
    }
    for (const [name, block] of [['.tableWrapper', wrap], ['pre', pre]]) {
      if (!block) continue;
      const { color, thumb, height } = block.scrollbar;
      if (color !== 'auto' || !(height > 0) || !thumb || thumb === 'rgba(0, 0, 0, 0)') {
        problems.push(`${name} 静止时应保留 WebKit 滑块：${JSON.stringify(block.scrollbar)}`);
      }
    }
  }
  if (!data.rawTable) {
    problems.push('找不到原生 HTML 表格 .raw-html-block-preview table');
  } else {
    if (data.rawTable.rect.right > paperRight + 1) {
      problems.push(`原生 HTML 表格右边界 ${data.rawTable.rect.right.toFixed(1)} 超出白纸右边界 ${paperRight.toFixed(1)}`);
    }
    if (data.rawTable.cellMinWidth !== '0px' && data.rawTable.cellMinWidth !== 'auto') {
      problems.push(`原生 HTML 表格单元格不应命中最小列宽规则：minWidth=${data.rawTable.cellMinWidth}`);
    }
  }
  if (!wrap) {
    problems.push('找不到宽表格容器 .tableWrapper');
  } else {
    if (wrap.minColumn < 72) problems.push(`16 列表格最窄列仅 ${wrap.minColumn}px`);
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
    summary: wrap && pre ? `白纸右边界=${paperRight.toFixed(1)}；3/6 列自动换行；${tableSummary}；${codeSummary}` : undefined,
    details: data,
  };
}

async function loadFixture(cdp, content, filename = 'fixture.md') {
  await cdp.evaluate(`(() => {
    const file = new File([${JSON.stringify(content)}], ${JSON.stringify(filename)}, { type: 'text/markdown' });
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(file);
    window.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
    return true;
  })()`);
}

async function waitFixtureLoaded(cdp) {
  await waitFor('fixture 文档载入', () => cdp.evaluate(`(() => {
    const title = document.querySelector('.tab-item.active .tab-title');
    const heading = document.querySelector('.ProseMirror h1');
    return !!title && title.textContent === 'fixture.md' && !!heading && heading.textContent.includes('体检固定文档')
      && !!document.querySelector('.ProseMirror .tableWrapper') && !!document.querySelector('.ProseMirror pre');
  })()`), { timeout: 15000, interval: 100 });
  await waitForLayoutSettled(cdp);
  await sleep(150);
}

async function loadFixtureAndWait(cdp, fixture) {
  await loadFixture(cdp, fixture);
  await waitFixtureLoaded(cdp);
}

async function pressCdpKey(cdp, { key, code, vk, modifiers = 0 }) {
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers,
  });
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers,
  });
}

async function clickExportControl(cdp, selector) {
  const point = await cdp.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    return el.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
  })()`);
  if (!point) throw new Error(`无法点击 ${selector}`);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await cdp.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 });
  }
  await waitForLayoutSettled(cdp);
}

async function checkDocumentExport(cdp) {
  // 浏览器拖入的文档没有路径。只在临时页面模拟一次读文件，随后立即撤掉，图片由本地画布生成。
  await cdp.evaluate(`(async () => {
    const app = window.__blueV1;
    if ('__TAURI_INTERNALS__' in window) throw new Error('导出体检只能在独立浏览器中运行');
    const path = '/health/export.md';
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const url = canvas.toDataURL();
    const content = '# 导出体检\\n\\n![插图](' + url + ')';
    let tab;
    try {
      window.__TAURI_INTERNALS__ = { invoke: async (cmd, args) => {
        delete window.__TAURI_INTERNALS__;
        if (cmd !== 'read_text_file' || args.path !== path) throw new Error('出现意外的文件请求');
        return { path, name: 'export.md', content, encoding: 'utf-8', eol: 'LF' };
      }};
      tab = await app.openFileByPath(path);
    } finally { delete window.__TAURI_INTERNALS__; }
    if (tab?.path !== path) throw new Error('未打开导出体检文档');
    app.imageUpload.registry.add({ tabId: tab.id, docPath: path, loadGen: app.editor.getDocumentGeneration(),
      nodeToken: 'health-export', url, relPath: 'export.assets/test.png', sha1: '0'.repeat(40), size: 1 });
    app.openPublishDialog('card');
  })()`);
  try {
    await sleep(450);
    await clickExportControl(cdp, '[data-card-mode="multi"]');
    const preview = await cdp.evaluate(`(() => {
      const stage = document.querySelector('.mc-stage');
      const canvas = stage.querySelector('canvas');
      const pane = document.getElementById('pub-pane-card');
      const r = canvas.getBoundingClientRect(), bounds = stage.getBoundingClientRect();
      const style = getComputedStyle(stage);
      const available = stage.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
      const problems = [];
      if (!r.width || Math.abs(r.width * 4 - r.height * 3) > 1) problems.push('多页卡片未按 3:4 显示');
      if (r.top < bounds.top || r.bottom > bounds.bottom || r.left < bounds.left || r.right > bounds.right ||
          [pane, stage].some(el => el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1)) problems.push('多页卡片预览溢出');
      if (r.height < available * .95) problems.push('多页卡片上下留白过多');
      return { problems, width: r.width, height: r.height, available };
    })()`);
    if (preview.problems.length) throw new Error(JSON.stringify(preview));
    await clickExportControl(cdp, '.ptab[data-pub="export"]');
    const locked = await cdp.evaluate(`(() => {
      const group = document.getElementById('docx-local-copy-choice');
      return !!document.querySelector('.ptab.active[data-pub="export"]') && group.getClientRects().length > 0
        && !group.querySelector(':checked') && ['docx','epub'].every(f => document.getElementById('btn-export-' + f).disabled)
        && ['html','pdf'].every(f => !document.getElementById('btn-export-' + f).disabled);
    })()`);
    if (!locked) throw new Error('未选择图片方式时，应只禁用 Word 和 EPUB');
    await clickExportControl(cdp, '#docx-local-copy-option-remote');
    const result = await cdp.evaluate(`(() => {
      const pane = document.getElementById('pub-pane-export');
      const grid = pane.querySelector('.export-grid');
      const cards = [...grid.querySelectorAll('.export-item')];
      const rects = cards.map(el => el.getBoundingClientRect());
      const columns = getComputedStyle(grid).gridTemplateColumns;
      const problems = [];
      if (!pane.querySelector('#docx-local-copy-option-remote:checked')) problems.push('未选中仅用外链');
      if (cards.map(el => el.dataset.format).join() !== 'docx,epub,html,pdf' || columns.split(' ').length !== 2) problems.push('四张卡片应按顺序排成两列');
      if ([pane, grid, ...cards, ...pane.querySelectorAll('fieldset, button')].some(el => el.scrollWidth > el.clientWidth + 1)) problems.push('导出页存在横向溢出');
      rects.forEach((r, i) => {
        if (!r.width || !r.height || rects.slice(i + 1).some(s => r.left < s.right && s.left < r.right && r.top < s.bottom && s.top < r.bottom)) problems.push('卡片重叠或不可见');
        const btn = cards[i].querySelector('button');
        btn.scrollIntoView({ block: 'center', behavior: 'instant' });
        const b = btn.getBoundingClientRect();
        const bounds = pane.getBoundingClientRect();
        if (btn.disabled || b.top < bounds.top - 1 || b.bottom > bounds.bottom + 1 ||
            !btn.contains(document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2))) problems.push(btn.id + ' 未启用或无法命中');
      });
      return { problems, columns };
    })()`);
    return { pass: !result.problems.length, problems: result.problems, summary: `多页卡片 ${preview.width}×${preview.height}，舞台可用高度 ${preview.available}，文档导出四卡 ${result.columns}，图片选择与按钮命中已检查` };
  } finally {
    await cdp.evaluate(`document.getElementById('publish-dialog').close(); window.__blueV1.imageUpload.registry.removeByNode('health-export')`);
  }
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

  // 拖选途中浮动栏就可能出现。跨帧采样，等完整选区和按钮位置都稳定后再点击。
  const sampleButton = () => cdp.evaluate(`(async () => {
    await new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        cancelAnimationFrame(frame);
        resolve();
      };
      const frame = requestAnimationFrame(finish);
      const timer = setTimeout(finish, 300);
    });
    const selected = window.getSelection()?.toString() || '';
    const bar = document.getElementById('bubble-bar');
    const btn = bar && !bar.classList.contains('hidden') &&
      [...bar.querySelectorAll('button')].find((item) => (item.textContent || '').includes('金句卡'));
    if (!btn) return { selected, button: null };
    const r = btn.getBoundingClientRect();
    const button = { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height, text: btn.textContent };
    const hit = document.elementFromPoint(button.x, button.y);
    return {
      selected, button, onButton: btn.contains(hit),
      elementFromPoint: hit && { tag: hit.localName, id: hit.id, className: hit.getAttribute('class'), text: hit.textContent?.slice(0, 60) },
    };
  })()`);
  let button, previous, beforeClick;
  try {
    button = await waitFor('完整选区和金句卡按钮位置稳定', async () => {
      beforeClick = await sampleButton();
      const { selected, button: current, onButton } = beforeClick;
      if (selected !== SENTENCE || !onButton || !(current.width > 0 && current.height > 0)) {
        previous = null;
        return null;
      }
      const stable = previous && ['x', 'y', 'width', 'height'].every((key) => current[key] === previous[key]);
      previous = current;
      return stable ? current : null;
    }, { timeout: 5000, interval: 60 });
  } catch (err) {
    const selected = await cdp.evaluate(`window.getSelection()?.toString() || ''`);
    return {
      pass: false,
      problems: [`真实鼠标拖选后金句卡按钮未稳定或无法命中（当前选区=${JSON.stringify(selected)}）：${err.message}`],
      details: { target, selected, beforeClick },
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
    details: { target, button, selectedText, beforeClick, opened, closed },
  };
}

// 长文探针：80 个二级标题与长段落，文档中部有足量内容，光标滚到视口中部后可稳定检测 F11 前后的位移
const LONG_PROBE_SECTIONS = 80;
const LONG_PROBE_PARAGRAPH = '正文内容较长时发生换行，'.repeat(18);
function buildLongProbeDoc() {
  const parts = ['# 长文探针'];
  for (let i = 1; i <= LONG_PROBE_SECTIONS; i++) parts.push(`## 第 ${i} 节\n\n${LONG_PROBE_PARAGRAPH}`);
  return `${parts.join('\n\n')}\n`;
}

// 只在进入 F11 序列前调用一次：聚焦编辑区并把选区放到长文中部，再把光标所在行滚到视口中部
const F11_SETUP_EXPR = `(() => {
  const pm = document.querySelector('.ProseMirror');
  const ed = window.__blueV1.editor.editor;
  const scroll = document.getElementById('wysiwyg-scroll');
  pm.focus({ preventScroll: true });
  const size = ed.state.doc.content.size;
  const pos = Math.min(7000, Math.max(2, size - 2));
  ed.commands.setTextSelection(pos);
  const targetY = Math.round(window.innerHeight * 0.43);
  for (let i = 0; i < 5; i++) {
    const top = ed.view.coordsAtPos(ed.state.selection.from).top;
    if (Math.abs(top - targetY) < 1) break;
    scroll.scrollTop += top - targetY;
  }
  const sel = ed.state.selection;
  return { caretTop: ed.view.coordsAtPos(sel.from).top, selFrom: sel.from, selTo: sel.to, scrollTop: scroll.scrollTop, size };
})()`;

// 只读测量：绝不在这里 focus() 或 setTextSelection()，避免掩盖切换造成的真实位移
const F11_READ_EXPR = `(() => {
  const panes = document.getElementById('panes');
  const stage = document.getElementById('editor-stage');
  const dock = document.getElementById('outline-dock');
  const sidebar = document.getElementById('sidebar');
  const ws = document.getElementById('workspace');
  const scroll = document.getElementById('wysiwyg-scroll');
  const ed = window.__blueV1.editor.editor;
  const sel = ed.state.selection;
  const coords = ed.view.coordsAtPos(sel.from);
  const pr = panes.getBoundingClientRect();
  const sr = stage.getBoundingClientRect();
  const dr = dock.getBoundingClientRect();
  return {
    caretTop: coords.top, selFrom: sel.from, selTo: sel.to, selectionSize: ed.state.doc.content.size,
    panes: { left: pr.left, right: pr.right, width: pr.width, top: pr.top, bottom: pr.bottom },
    stage: { left: sr.left, right: sr.right, width: sr.width },
    dock: { left: dr.left, right: dr.right, width: dr.width, display: getComputedStyle(dock).display },
    dockHidden: dock.classList.contains('hidden'),
    sidebarHidden: sidebar.classList.contains('hidden'),
    sidebarInert: sidebar.inert === true || sidebar.hasAttribute('inert'),
    reserve: getComputedStyle(ws).getPropertyValue('--outline-reserve').trim(),
    reserveVar: ws.style.getPropertyValue('--outline-reserve'),
    innerWidth: window.innerWidth, innerHeight: window.innerHeight,
    immersive: document.body.classList.contains('immersive-mode'),
    active: document.activeElement ? (document.activeElement.id || document.activeElement.className || document.activeElement.tagName) : '',
    scrollTop: scroll.scrollTop,
  };
})()`;

// 逐帧采样：每帧只读取 #panes 宽度/左端、光标纵坐标、选区与正文滚动值
const F11_SAMPLER_START_EXPR = `(() => {
  const panes = document.getElementById('panes');
  const scroll = document.getElementById('wysiwyg-scroll');
  const ed = window.__blueV1.editor.editor;
  const samples = [];
  let running = true;
  const read = (phase) => {
    try {
      const pr = panes.getBoundingClientRect();
      const sel = ed.state.selection;
      const coords = ed.view.coordsAtPos(sel.from);
      samples.push({
        phase, t: Math.round(performance.now()),
        width: Math.round(pr.width * 100) / 100, left: Math.round(pr.left * 100) / 100,
        caretTop: Math.round(coords.top * 100) / 100, selFrom: sel.from, selTo: sel.to,
        scrollTop: scroll.scrollTop,
        immersive: document.body.classList.contains('immersive-mode'),
        running: panes.getAnimations ? panes.getAnimations().filter(a => a.playState === 'running').length : 0,
      });
    } catch (err) {
      samples.push({ phase, error: String(err) });
    }
  };
  read('before');
  const loop = () => {
    if (!running) return;
    read('frame');
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
  window.__f11Sampler = { samples, stop() { running = false; read('after'); return samples.slice(); } };
  return true;
})()`;

// 收起/展开左栏或切换模拟媒体后，把同一选区所在行滚回视口中部；不改焦点与选区
async function scrollProbeCaretToMid(cdp) {
  await cdp.evaluate(`(() => {
    const ed = window.__blueV1.editor.editor;
    const scroll = document.getElementById('wysiwyg-scroll');
    const targetY = Math.round(window.innerHeight * 0.43);
    for (let i = 0; i < 6; i++) {
      const top = ed.view.coordsAtPos(ed.state.selection.from).top;
      if (Math.abs(top - targetY) < 1) break;
      scroll.scrollTop += top - targetY;
    }
    void scroll.offsetHeight;
    return true;
  })()`);
}

// 限时轮询（上限 1000ms）等待 #panes 的平移/过渡动画结束并连续两次几何稳定，再让出两帧收尾
async function waitForPanEndAndSettle(cdp, timeout = 1000) {
  const deadline = Date.now() + timeout;
  let stable = 0;
  let lastKey = '';
  while (Date.now() < deadline) {
    const state = await cdp.evaluate(`(() => {
      const panes = document.getElementById('panes');
      const anims = panes && panes.getAnimations ? panes.getAnimations().filter(a => a.playState === 'running') : [];
      const r = panes.getBoundingClientRect();
      return {
        running: anims.length,
        key: [
          Math.round(r.left * 10) / 10, Math.round(r.width * 10) / 10,
          getComputedStyle(panes).transform, document.body.classList.contains('immersive-mode'),
        ].join('|'),
      };
    })()`);
    if (state.running === 0 && state.key === lastKey) {
      stable++;
      if (stable >= 2) break;
    } else {
      stable = 0;
    }
    lastKey = state.key;
    await sleep(40);
  }
  await cdp.evaluate(`new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(true); } };
    setTimeout(finish, 120);
    requestAnimationFrame(() => requestAnimationFrame(finish));
  })`);
}

async function waitDockState(cdp, viewport, predicate, label, timeout = 8000) {
  await waitFor(label, async () => {
    const snap = await readDockSnapshot(cdp);
    return predicate(snap) ? snap : false;
  }, { timeout, interval: 80 });
  await waitForLayoutSettled(cdp);
  return readDockSnapshot(cdp);
}

// 右停靠宽窗：复测按钮、Ctrl+B、398/399 临界往返、CDP 视口边界采样与 F11 行宽/光标位置/两个方向 dx
async function checkRightDockInteractions(cdp, viewport, baseUrl, nextToken, fixture, harvestPageErrors) {
  const problems = [];
  const notes = [];
  const assert = (cond, msg) => { if (!cond) problems.push(msg); };
  const waitState = async (pred, label, timeout = 7000) => {
    try { return await waitDockState(cdp, viewport, pred, label, timeout); }
    catch (err) { problems.push(`${label}：${err instanceof Error ? err.message : err}`); return readDockSnapshot(cdp); }
  };

  // 重新载入前先把旧页面里的脚本错误收进本组追踪记录，再恢复到初始状态并载入 fixture
  await harvestPageErrors?.();
  await setViewportMetrics(cdp, viewport);
  const token = nextToken();
  await cdp.send('Page.navigate', { url: `${baseUrl}?run=${token}` });
  try {
    await waitForAppReady(cdp, token, '欢迎体验.md');
    await loadFixtureAndWait(cdp, fixture);
  } catch (err) {
    return { pass: false, problems: [`恢复初始状态失败：${err instanceof Error ? err.message : err}`], summary: '', details: null };
  }

  let snap = await waitState((s) => s.ulParent === 'outline-dock' && s.dockHidden === false && s.stage && near(s.stage.width, 910, 1), '右停靠初始三栏');
  assert(snap.outlineParent === 'outline-dock' && near(snap.dock.width, 208, 1) && snap.activeTab === 'files', '右停靠初始状态应为三栏且列表在右栏');

  // 1) 收回左侧按钮：焦点在右侧按钮上点击后转到左侧「大纲」页签
  await cdp.evaluate(`(() => { const b = document.getElementById('btn-outline-left'); b.focus(); b.click(); return true; })()`);
  snap = await waitState((s) => s.dockHidden === true && s.ulParent === 'pane-outline' && s.activeTab === 'outline', '收回左侧按钮');
  assert(snap.stage && near(snap.stage.width, 1118, 1), `收回左侧后舞台宽 ${fmt(snap.stage ? snap.stage.width : '缺失')}（应为 1118）`);
  assert(snap.reserve === '0px', `收回左侧后 --outline-reserve=${snap.reserve}（应为 0px）`);
  assert(snap.outlinePaneHidden === false && snap.filesPaneHidden === true, '收回左侧后左栏应显示大纲页');
  assert(snap.outlineTabHidden === false && snap.outlineTabSelected === 'true', '收回左侧后大纲页签应可见并选中');
  assert(snap.focusId === 'tab-outline', `收回左侧后焦点应转到 tab-outline，实际 ${snap.focusId}`);
  assert(snap.settingsDock === 'left', `收回左侧后持久化偏好应为 left，实际 ${snap.settingsDock}`);
  assert(snap.dockInert === true, '收回左侧后右栏应保持 inert');
  await sleep(80);
  let cacheDock = await cdp.evaluate(`localStorage.getItem('blue-editor:boot-outline-dock')`);
  assert(cacheDock === 'left', `收回左侧后首帧缓存应为 left，实际 ${cacheDock}`);
  notes.push('收回左侧按钮与焦点');

  // 2) 停靠右侧按钮：焦点转到右栏「收回左侧」，左栏切到文件并隐藏大纲页签
  await cdp.evaluate(`(() => { const b = document.getElementById('btn-outline-right'); b.focus(); b.click(); return true; })()`);
  snap = await waitState((s) => s.dockHidden === false && s.ulParent === 'outline-dock' && s.stage && near(s.stage.width, 910, 1), '停靠右侧按钮');
  assert(near(snap.dock.width, 208, 1), `停靠右侧后右栏宽 ${fmt(snap.dock ? snap.dock.width : '缺失')}（应为 208）`);
  assert(snap.focusId === 'btn-outline-left', `停靠右侧后焦点应转到 btn-outline-left，实际 ${snap.focusId}`);
  assert(snap.outlineTabHidden === true && snap.activeTab === 'files' && snap.outlinePaneHidden === true, '停靠右侧后左栏应显示文件并隐藏大纲页签');
  assert(snap.reserve === 'var(--outline-dock-width)', `停靠右侧后 --outline-reserve=${snap.reserve}`);
  assert(snap.dockPosition === 'relative' && Number(snap.dockZIndex) === 6, `右栏应为 relative 且 z-index=6（实际 ${snap.dockPosition}/${snap.dockZIndex}）`);
  assert(snap.dockBackground && !/rgba\(0, 0, 0, 0\)|transparent/.test(snap.dockBackground), `右栏应有不透明底色，实际 ${snap.dockBackground}`);
  assert(snap.settingsDock === 'right', `停靠右侧后持久化偏好应为 right，实际 ${snap.settingsDock}`);
  await sleep(80);
  cacheDock = await cdp.evaluate(`localStorage.getItem('blue-editor:boot-outline-dock')`);
  assert(cacheDock === 'right', `停靠右侧后首帧缓存应为 right，实际 ${cacheDock}`);
  notes.push('停靠右侧按钮与偏好缓存');

  // 2b) 右栏容器带 tabindex="-1"：真实鼠标点栏头或列表空白处后焦点留在 #outline-dock 本身，不会掉回 BODY
  const dockFocusProbe = await cdp.evaluate(`(() => {
    const dock = document.getElementById('outline-dock');
    const title = document.getElementById('outline-dock-title');
    const list = document.getElementById('outline-list');
    if (!dock || !title || !list) return { ok: false, reason: '找不到右栏、栏头或大纲列表' };
    const tr = title.getBoundingClientRect();
    const lr = list.getBoundingClientRect();
    const titlePoint = { x: tr.left + tr.width / 2, y: tr.top + tr.height / 2 };
    const titleHit = document.elementFromPoint(titlePoint.x, titlePoint.y);
    let blank = null;
    for (let fy = 0.94; fy >= 0.5 && !blank; fy -= 0.06) {
      for (const fx of [0.86, 0.5, 0.16]) {
        const x = lr.left + lr.width * fx;
        const y = lr.top + lr.height * fy;
        if (document.elementFromPoint(x, y) === list) { blank = { x, y }; break; }
      }
    }
    return {
      ok: true,
      tabIndex: dock.tabIndex,
      tabIndexAttr: dock.getAttribute('tabindex'),
      titlePoint,
      titleHitId: titleHit ? (titleHit.id || titleHit.tagName) : '',
      blank,
    };
  })()`);
  const clickWithRealMouse = async (pt) => {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y, button: 'none', buttons: 0 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', buttons: 1, clickCount: 1 });
    await sleep(25);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', buttons: 0, clickCount: 1 });
    await sleep(80);
    return cdp.evaluate(`(() => {
      const a = document.activeElement;
      const dock = document.getElementById('outline-dock');
      return {
        id: a ? (a.id || a.tagName) : '',
        tag: a ? a.tagName : '',
        outlineStyle: dock ? getComputedStyle(dock).outlineStyle : '',
      };
    })()`);
  };
  const describeFocus = (focus) => (focus ? `${focus.tag}${focus.id && focus.id !== focus.tag ? '#' + focus.id : ''}` : '未执行');
  assert(dockFocusProbe.ok === true, `右栏焦点检查无法执行：${dockFocusProbe.reason || '未知原因'}`);
  assert(dockFocusProbe.tabIndex === -1 && dockFocusProbe.tabIndexAttr === '-1', `#outline-dock 应带 tabindex="-1"（实际属性 ${JSON.stringify(dockFocusProbe.tabIndexAttr)}，tabIndex=${dockFocusProbe.tabIndex}）`);
  assert(dockFocusProbe.titleHitId === 'outline-dock-title', `右栏标题中心点到的应是 #outline-dock-title，实际 ${dockFocusProbe.titleHitId || '空'}`);
  assert(!!dockFocusProbe.blank, '#outline-list 内找不到可点击的空白区域');
  const focusAfterTitleClick = dockFocusProbe.ok === true && dockFocusProbe.titlePoint
    ? await clickWithRealMouse(dockFocusProbe.titlePoint)
    : null;
  const focusAfterBlankClick = dockFocusProbe.ok === true && dockFocusProbe.blank
    ? await clickWithRealMouse(dockFocusProbe.blank)
    : null;
  assert(focusAfterTitleClick?.id === 'outline-dock', `真实鼠标点右栏标题后焦点应留在 #outline-dock，实际 ${describeFocus(focusAfterTitleClick)}`);
  assert(focusAfterBlankClick?.id === 'outline-dock', `真实鼠标点 #outline-list 空白处后焦点应留在 #outline-dock，实际 ${describeFocus(focusAfterBlankClick)}`);
  assert(focusAfterTitleClick?.outlineStyle === 'none', `点右栏标题后整栏不应出现焦点外框，outline-style 实际 ${focusAfterTitleClick?.outlineStyle}`);
  assert(focusAfterBlankClick?.outlineStyle === 'none', `点右栏空白处后整栏不应出现焦点外框，outline-style 实际 ${focusAfterBlankClick?.outlineStyle}`);
  notes.push('右栏 tabindex=-1 与真实鼠标点击栏头/空白后焦点留在 #outline-dock');

  // 3) Ctrl+B：富文本正文外只切换左栏并保留右栏，正文内不切换
  await cdp.evaluate(`document.getElementById('btn-outline-left').focus()`);
  await pressCdpKey(cdp, { key: 'b', code: 'KeyB', vk: 66, modifiers: 2 });
  snap = await waitState((s) => s.sidebarHidden === true && s.dockHidden === false, 'Ctrl+B 收起左栏', 5000);
  assert(snap.dockHidden === false && near(snap.dock.width, 208, 1), 'Ctrl+B 收起左栏后右栏应保留 208px');
  assert(snap.stage && near(snap.stage.width, 1158, 1), `左栏收起后舞台宽 ${fmt(snap.stage ? snap.stage.width : '缺失')}（应为 1158）`);
  assert(snap.ulParent === 'outline-dock', '左栏收起后列表仍在右栏');
  await pressCdpKey(cdp, { key: 'b', code: 'KeyB', vk: 66, modifiers: 2 });
  snap = await waitState((s) => s.sidebarHidden === false && s.dockHidden === false && s.stage && near(s.stage.width, 910, 1), 'Ctrl+B 恢复左栏', 5000);
  assert(snap.reserve === 'var(--outline-dock-width)' && snap.ulParent === 'outline-dock', '恢复左栏后右栏应保留');
  await cdp.evaluate(`document.querySelector('.ProseMirror').focus()`);
  await pressCdpKey(cdp, { key: 'b', code: 'KeyB', vk: 66, modifiers: 2 });
  await sleep(150);
  await waitForLayoutSettled(cdp);
  snap = await readDockSnapshot(cdp);
  assert(snap.sidebarHidden === false && snap.dockHidden === false, '富文本正文内 Ctrl+B 不应切换左栏或右栏');
  notes.push('Ctrl+B 正文外切左栏、正文内不切');

  // 4) applySidebarWidth 398/399 临界往返：398 保留右栏舞台 760，399 回左舞台 967，再回 398 立刻恢复
  const widthStep = async (px) => {
    await cdp.evaluate(`window.__blueV1.applySidebarWidth(${px}, false)`);
    await waitForLayoutSettled(cdp);
    await sleep(100);
    return readDockSnapshot(cdp);
  };
  snap = await widthStep(398);
  assert(near(snap.sidebar.width, 398, 1), `左栏 398 时侧栏实际宽 ${fmt(snap.sidebar.width)}`);
  assert(snap.dockHidden === false && near(snap.dock.width, 208, 1) && near(snap.stage.width, 760, 1), `左栏 398 时应保留右栏且舞台 760（dockHidden=${snap.dockHidden}, stage=${fmt(snap.stage.width)}）`);
  assert(snap.ulParent === 'outline-dock' && snap.activeTab === 'files' && snap.outlineTabHidden === true, '左栏 398 时应为三栏且左栏显示文件');
  snap = await widthStep(399);
  assert(near(snap.sidebar.width, 399, 1), `左栏 399 时侧栏实际宽 ${fmt(snap.sidebar.width)}`);
  assert(snap.dockHidden === true && near(snap.stage.width, 967, 1), `左栏 399 时应回左且舞台 967（dockHidden=${snap.dockHidden}, stage=${fmt(snap.stage.width)}）`);
  assert(snap.ulParent === 'pane-outline' && snap.activeTab === 'outline' && snap.outlinePaneHidden === false && snap.outlineTabHidden === false, '左栏 399 避让后应恢复并选中大纲页');
  assert(snap.reserve === '0px' && snap.dockInert === true, '左栏 399 时应清掉预留并保持右栏 inert');
  snap = await widthStep(398);
  assert(snap.dockHidden === false && near(snap.stage.width, 760, 1) && snap.ulParent === 'outline-dock' && snap.activeTab === 'files', '左栏从 399 回 398 应立刻恢复三栏');
  snap = await widthStep(248);
  assert(snap.dockHidden === false && near(snap.stage.width, 910, 1) && near(snap.sidebar.width, 248, 1), `左栏恢复 248 后应回到 910/248（stage=${fmt(snap.stage.width)}, sidebar=${fmt(snap.sidebar.width)}）`);
  notes.push('398/399 临界往返');

  // 5) CDP 模拟 610、611、967、968、1215、1216、1220：稳定后连续采样 3 次结果一致，不允许来回切换
  const widthCases = [
    { width: 610, drawer: true, fits: false, stage: 610 },
    { width: 611, fits: false, stage: 363 },
    { width: 967, fits: false, stage: 719 },
    { width: 968, fits: false, stage: 720 },
    { width: 1215, fits: false, stage: 967 },
    { width: 1216, fits: true, stage: 760 },
    { width: 1220, fits: true, stage: 764 },
  ];
  const widthSummary = [];
  for (const item of widthCases) {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: item.width, height: 820, deviceScaleFactor: 1, mobile: false,
    });
    await waitFor(`模拟视口 ${item.width}`, async () => {
      const s = await readDockSnapshot(cdp);
      return s.innerWidth === item.width && s.workspace && near(s.workspace.width, item.width, 1);
    }, { timeout: 8000, interval: 80 }).catch(() => null);
    await waitForLayoutSettled(cdp);
    await sleep(120);
    const samples = [];
    for (let i = 0; i < 3; i++) {
      samples.push(await readDockSnapshot(cdp));
      if (i < 2) { await waitForLayoutSettled(cdp); await sleep(70); }
    }
    const keyOf = (s) => JSON.stringify([
      Math.round(s.stage.width * 10) / 10, Math.round(s.workspace.width * 10) / 10, s.dockHidden, s.dockDisplay,
      Math.round(s.dock.width * 10) / 10, s.sidebar.width, s.reserve, s.ulParent, s.outlinePaneHidden, s.filesPaneHidden,
    ]);
    if (new Set(samples.map(keyOf)).size !== 1) {
      problems.push(`视口 ${item.width}：连续采样布局来回变化 ${samples.map(keyOf).join(' | ')}`);
    }
    const s = samples[samples.length - 1];
    const tag = `视口 ${item.width}`;
    if (!near(s.workspace.width, item.width, 1)) problems.push(`${tag}：工作区宽 ${fmt(s.workspace.width)} 与视口不一致`);
    if (!near(s.stage.width, item.stage, 1)) problems.push(`${tag}：舞台宽 ${fmt(s.stage.width)}（应为 ${item.stage}）`);
    if (!near(s.stage.left, item.drawer ? 0 : 248, 1)) problems.push(`${tag}：舞台左端 ${fmt(s.stage.left)}（应为 ${item.drawer ? 0 : 248}）`);
    if (!near(s.stage.right, item.fits ? item.width - OUTLINE_DOCK_WIDTH : item.width, 1)) problems.push(`${tag}：舞台右端 ${fmt(s.stage.right)} 不符合预期`);
    if (s.docScrollWidth > item.width + 1) problems.push(`${tag}：页面水平溢出 ${s.docScrollWidth} > ${item.width}`);
    if (s.workspaceScrollWidth > s.workspaceClientWidth + 1) problems.push(`${tag}：#workspace 横向溢出`);
    if (item.drawer) {
      if (s.sidebarCss.display === 'none' || s.sidebarHidden) problems.push(`${tag}：610 及以下应使用抽屉显示左栏`);
      if (s.sidebarCss.position !== 'absolute') problems.push(`${tag}：610 抽屉布局下左栏应为 absolute，实际 ${s.sidebarCss.position}`);
      if (s.dockHidden !== true || s.dockDisplay !== 'none' || !near(s.dock.width, 0, 1)) problems.push(`${tag}：抽屉布局不应显示右栏`);
      if (s.reserve !== '0px') problems.push(`${tag}：抽屉布局 --outline-reserve=${s.reserve}`);
      if (s.ulParent !== 'pane-outline') problems.push(`${tag}：抽屉布局列表应在 pane-outline`);
    } else if (!item.fits) {
      if (s.dockHidden !== true || s.dockDisplay !== 'none' || !near(s.dock.width, 0, 1)) problems.push(`${tag}：放不下时右栏应隐藏且不占位`);
      if (s.dockInert !== true) problems.push(`${tag}：放不下时右栏应保持 inert`);
      if (s.reserve !== '0px') problems.push(`${tag}：放不下时 --outline-reserve=${s.reserve}`);
      if (s.ulParent !== 'pane-outline') problems.push(`${tag}：放不下时列表应回到 pane-outline，实际 ${s.ulParent}`);
      if (s.activeTab !== 'outline' || s.outlinePaneHidden !== false || s.filesPaneHidden !== true) problems.push(`${tag}：放不下时应恢复并选中左侧大纲页`);
      if (s.outlineTabHidden !== false) problems.push(`${tag}：放不下时大纲页签应可见`);
      if (!near(s.sidebar.width, 248, 1)) problems.push(`${tag}：左栏实际宽 ${fmt(s.sidebar.width)}（应为 248）`);
    } else {
      if (s.dockHidden !== false || s.dockDisplay === 'none' || !near(s.dock.width, 208, 1)) problems.push(`${tag}：应显示 208px 右栏（hidden=${s.dockHidden}, display=${s.dockDisplay}, width=${fmt(s.dock.width)}）`);
      if (s.dockInert !== false) problems.push(`${tag}：可见右栏不应 inert`);
      if (s.reserve !== 'var(--outline-dock-width)') problems.push(`${tag}：--outline-reserve=${s.reserve}`);
      if (s.ulParent !== 'outline-dock') problems.push(`${tag}：列表应在 outline-dock，实际 ${s.ulParent}`);
      if (s.activeTab !== 'files' || s.outlinePaneHidden !== true || s.filesPaneHidden !== false || s.outlineTabHidden !== true) problems.push(`${tag}：三栏时左栏应显示文件并隐藏大纲页签`);
      if (s.stage && s.dock && !near(s.dock.left, s.stage.right, 1)) problems.push(`${tag}：右栏与舞台未贴合（stage.right=${fmt(s.stage.right)}, dock.left=${fmt(s.dock.left)}）`);
      if (s.dock && !near(s.dock.right, item.width, 1)) problems.push(`${tag}：右栏右端 ${fmt(s.dock.right)} 未贴齐视口 ${item.width}`);
      if (s.stage && s.sheet && (s.sheet.left < s.stage.left - 1 || s.sheet.right > s.stage.right + 1)) problems.push(`${tag}：纸张超出舞台`);
    }
    widthSummary.push(`${item.width}:${fmt(s.stage.width)}${item.fits ? '+' + fmt(s.dock.width) : ''}`);
  }
  // 恢复 1366×820 真实三栏
  await setViewportMetrics(cdp, viewport);
  await waitForLayoutSettled(cdp);
  await sleep(150);
  snap = await readDockSnapshot(cdp);
  assert(near(snap.workspace.width, 1366, 1) && near(snap.stage.width, 910, 1) && snap.dockHidden === false && snap.ulParent === 'outline-dock', `边界采样后未恢复 1366 三栏（workspace=${fmt(snap.workspace.width)}, stage=${fmt(snap.stage.width)}, dockHidden=${snap.dockHidden}）`);
  notes.push(`CDP 边界 ${widthSummary.join(' ')}`);

  // 6) F11：载入长文探针，只在切换前设置一次光标与选区（长文中部），切进切出只读取真实坐标、选区与滚动，并逐帧核对
  await loadFixture(cdp, buildLongProbeDoc(), 'long-probe.md');
  await waitFor('长文探针文档载入', () => cdp.evaluate(`(() => {
    const title = document.querySelector('.tab-item.active .tab-title');
    const hs = document.querySelectorAll('.ProseMirror h2');
    return !!title && title.textContent === 'long-probe.md' && hs.length === ${LONG_PROBE_SECTIONS};
  })()`), { timeout: 15000, interval: 100 });
  await waitForLayoutSettled(cdp);
  const probeSetup = await cdp.evaluate(F11_SETUP_EXPR);
  assert(probeSetup.size > 8500, `长文探针文档过短（size=${probeSetup.size}），无法覆盖中部选区`);
  assert(probeSetup.caretTop > 120 && probeSetup.caretTop < 720, `长文探针光标未落在视口中部（top=${fmt(probeSetup.caretTop)}）`);
  await waitForLayoutSettled(cdp);

  // 每次进出前不重新 focus 或设置选区：开始逐帧采样后只按 F11 并读取真实值
  const collectF11 = async () => {
    await cdp.evaluate(F11_SAMPLER_START_EXPR);
    await pressCdpKey(cdp, { key: 'F11', code: 'F11', vk: 122 });
    await waitForPanEndAndSettle(cdp);
    const entered = await cdp.evaluate(F11_READ_EXPR);
    await pressCdpKey(cdp, { key: 'F11', code: 'F11', vk: 122 });
    await waitForPanEndAndSettle(cdp);
    const exited = await cdp.evaluate(F11_READ_EXPR);
    const samples = await cdp.evaluate(`window.__f11Sampler.stop()`);
    return { entered, exited, samples };
  };
  const checkF11Frames = (label, samples, expectedWidth, base) => {
    const valid = (samples || []).filter((s) => !s.error);
    const frames = valid.filter((s) => s.phase === 'frame');
    if (frames.length < 2) problems.push(`${label}：逐帧采样不足（${frames.length} 帧），无法确认切换过程宽度与光标稳定`);
    const badWidth = valid.find((s) => !near(s.width, expectedWidth, 1));
    if (badWidth) problems.push(`${label}：切换过程 #panes 宽度变成 ${fmt(badWidth.width)}（应始终为 ${expectedWidth}）`);
    const badCaret = valid.find((s) => Math.abs(s.caretTop - base.caretTop) > 2.5);
    if (badCaret) problems.push(`${label}：切换过程光标纵向从 ${fmt(base.caretTop)} 跳到 ${fmt(badCaret.caretTop)}`);
    const badScroll = valid.find((s) => Math.abs(s.scrollTop - base.scrollTop) > 2);
    if (badScroll) problems.push(`${label}：切换过程正文 scrollTop 从 ${fmt(base.scrollTop)} 变成 ${fmt(badScroll.scrollTop)}`);
    const badSel = valid.find((s) => s.selFrom !== base.selFrom || s.selTo !== base.selTo);
    if (badSel) problems.push(`${label}：切换过程选区从 ${base.selFrom}~${base.selTo} 变成 ${badSel.selFrom}~${badSel.selTo}`);
    return frames.length;
  };
  const checkF11Round = (label, before, round, expectedWidth, expectedImmersiveLeft) => {
    const entered = round.entered, exited = round.exited;
    const expectedDx = before.panes.left - expectedImmersiveLeft;
    assert(entered.immersive === true, `${label}：F11 后应进入沉浸模式`);
    assert(near(entered.panes.width, expectedWidth, 1), `${label}：沉浸后 #panes 宽应保持 ${expectedWidth}，实际 ${fmt(entered.panes.width)}`);
    assert(entered.selFrom === before.selFrom && entered.selTo === before.selTo, `${label}：沉浸后选区应保持 ${before.selFrom}~${before.selTo}，实际 ${entered.selFrom}~${entered.selTo}`);
    assert(Math.abs(entered.caretTop - before.caretTop) <= 2.5, `${label}：沉浸后光标纵向变化 ${fmt(entered.caretTop - before.caretTop)}px（应保持不动）`);
    assert(Math.abs(entered.scrollTop - before.scrollTop) <= 2, `${label}：沉浸后正文 scrollTop 从 ${fmt(before.scrollTop)} 变成 ${fmt(entered.scrollTop)}`);
    assert(near(entered.panes.left, expectedImmersiveLeft, 2), `${label}：沉浸时 #panes 左端应为 ${fmt(expectedImmersiveLeft)}（实际 ${fmt(entered.panes.left)}）`);
    assert(near(before.panes.left - entered.panes.left, expectedDx, 2), `${label}：F11 dx 应为 ${expectedDx > 0 ? '+' : ''}${fmt(expectedDx)}（前左端 ${fmt(before.panes.left)}，后左端 ${fmt(entered.panes.left)}）`);
    assert(entered.dockHidden === true && near(entered.dock.width, 0, 1) && entered.dock.display === 'none', `${label}：沉浸时右栏应隐藏不占位（hidden=${entered.dockHidden}, width=${fmt(entered.dock.width)}, display=${entered.dock.display}）`);
    assert(entered.reserveVar === 'var(--outline-dock-width)', `${label}：沉浸时 --outline-reserve 应保持右侧预留，实际 ${entered.reserveVar}`);
    assert(entered.sidebarInert === true, `${label}：沉浸时左栏应 inert`);
    assert(near(entered.panes.left, entered.innerWidth - entered.panes.right, 1.5), `${label}：沉浸时正文两侧边距应对称（左 ${fmt(entered.panes.left)}，右 ${fmt(entered.innerWidth - entered.panes.right)}）`);
    assert(near(entered.stage.left, 0, 1) && near(entered.stage.right, entered.innerWidth, 1), `${label}：沉浸时舞台背景应铺满工作区（${fmt(entered.stage.left)}~${fmt(entered.stage.right)}）`);
    assert(exited.immersive === false && exited.dockHidden === false && near(exited.dock.width, 208, 1), `${label}：退出沉浸后右栏应恢复 208px`);
    assert(near(exited.panes.width, expectedWidth, 1) && near(exited.panes.left, before.panes.left, 1), `${label}：退出沉浸后 #panes 应回到原位（left=${fmt(exited.panes.left)}, width=${fmt(exited.panes.width)}）`);
    assert(Math.abs(exited.caretTop - before.caretTop) <= 2.5, `${label}：退出沉浸后光标纵向变化 ${fmt(exited.caretTop - before.caretTop)}px`);
    assert(Math.abs(exited.scrollTop - before.scrollTop) <= 2, `${label}：退出沉浸后正文 scrollTop 从 ${fmt(before.scrollTop)} 变成 ${fmt(exited.scrollTop)}`);
    assert(exited.selFrom === before.selFrom && exited.selTo === before.selTo, `${label}：退出沉浸后选区应保持 ${before.selFrom}~${before.selTo}`);
    return checkF11Frames(label, round.samples, expectedWidth, before);
  };

  const before = await cdp.evaluate(F11_READ_EXPR);
  assert(before.immersive === false && before.dockHidden === false && near(before.panes.width, 910, 1), `有左栏 F11 前应三栏且 #panes 宽 910（实际 ${fmt(before.panes.width)}）`);
  assert(near(before.panes.left, 248, 1), `有左栏 F11 前 #panes 左端 ${fmt(before.panes.left)}（应为 248）`);
  const round1 = await collectF11();
  const frames1 = checkF11Round('有左栏 F11', before, round1, 910, 228);
  const after = round1.entered, back = round1.exited;

  // 左栏收起时：dx 反向，进入沉浸左端从 0 移到 104
  await cdp.evaluate(`document.getElementById('btn-sidebar').click()`);
  await waitForLayoutSettled(cdp);
  await scrollProbeCaretToMid(cdp);
  await waitForLayoutSettled(cdp);
  const before2 = await cdp.evaluate(F11_READ_EXPR);
  assert(before2.sidebarHidden === true, '无左栏场景前左栏应收起');
  assert(near(before2.panes.left, 0, 1) && near(before2.panes.width, 1158, 1), `左栏收起后 #panes 应为左端 0、宽 1158（实际 ${fmt(before2.panes.left)} / ${fmt(before2.panes.width)}）`);
  const round2 = await collectF11();
  const frames2 = checkF11Round('无左栏 F11', before2, round2, 1158, 104);
  const after2 = round2.entered, back2 = round2.exited;
  assert(after2.sidebarHidden === true && after2.sidebarInert === true, '无左栏沉浸时左栏应保持收起 inert');
  assert(back2.immersive === false && back2.sidebarHidden === true && back2.dockHidden === false && near(back2.dock.width, 208, 1), '无左栏退出沉浸后应恢复右栏');
  await cdp.evaluate(`document.getElementById('btn-sidebar').click()`);
  await waitForLayoutSettled(cdp);
  notes.push('F11 有左栏 dx=20 / 无左栏 dx=-104，长文中部逐帧核对宽度、光标、选区与滚动稳定');

  // 7) prefers-reduced-motion: reduce：有/无左栏切进切出 F11，宽度、光标与滚动都不跳
  const reduceRounds = [];
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  try {
    await waitForLayoutSettled(cdp);
    await scrollProbeCaretToMid(cdp);
    await waitForLayoutSettled(cdp);
    const rmBefore = await cdp.evaluate(F11_READ_EXPR);
    assert(rmBefore.immersive === false && near(rmBefore.panes.width, 910, 1) && near(rmBefore.panes.left, 248, 1), `减少动态效果 F11 前应三栏 910/248（实际 ${fmt(rmBefore.panes.width)}/${fmt(rmBefore.panes.left)}）`);
    const rmRound = await collectF11();
    const rmFrames1 = checkF11Round('减少动态效果 F11（有左栏）', rmBefore, rmRound, 910, 228);
    reduceRounds.push({ label: '有左栏', width: 910, frames: rmFrames1, before: rmBefore, entered: rmRound.entered, exited: rmRound.exited });

    await cdp.evaluate(`document.getElementById('btn-sidebar').click()`);
    await waitForLayoutSettled(cdp);
    await scrollProbeCaretToMid(cdp);
    await waitForLayoutSettled(cdp);
    const rmBefore2 = await cdp.evaluate(F11_READ_EXPR);
    assert(rmBefore2.sidebarHidden === true && near(rmBefore2.panes.width, 1158, 1) && near(rmBefore2.panes.left, 0, 1), `减少动态效果收起左栏后应为 1158/0（实际 ${fmt(rmBefore2.panes.width)}/${fmt(rmBefore2.panes.left)}）`);
    const rmRound2 = await collectF11();
    const rmFrames2 = checkF11Round('减少动态效果 F11（无左栏）', rmBefore2, rmRound2, 1158, 104);
    reduceRounds.push({ label: '无左栏', width: 1158, frames: rmFrames2, before: rmBefore2, entered: rmRound2.entered, exited: rmRound2.exited });

    await cdp.evaluate(`document.getElementById('btn-sidebar').click()`);
    await waitForLayoutSettled(cdp);
  } finally {
    await cdp.send('Emulation.setEmulatedMedia', { features: [] }).catch(() => {});
  }
  notes.push('减少动态效果下 F11 有/无左栏宽度与光标不跳');

  return {
    pass: problems.length === 0,
    problems,
    summary: problems.length === 0
      ? `停靠按钮/焦点/Ctrl+B/398↔399/边界与 F11（含减少动态效果）全部通过：${notes.join('；')}`
      : `共 ${problems.length} 项未通过`,
    details: {
      completed: true,
      steps: [...notes],
      widthSummary,
      dockFocus: { probe: dockFocusProbe, afterTitleClick: focusAfterTitleClick, afterBlankClick: focusAfterBlankClick },
      probeSetup,
      before,
      after,
      back,
      before2,
      after2,
      back2,
      frames: { normal: frames1, collapsed: frames2 },
      reduceRounds,
    },
  };
}

// 右停靠窄窗：偏好保留、列表回左无空位；避让时按钮说明、再次点击提示与命令面板反向操作
async function checkNarrowRightDock(cdp, viewport) {
  const problems = [];
  const snap = await readDockSnapshot(cdp);
  if (snap.settingsDock !== 'right') problems.push(`窄窗右停靠偏好应保留，实际 ${snap.settingsDock}`);
  if (snap.ulParent !== 'pane-outline') problems.push(`窄窗列表应回到 pane-outline，实际 ${snap.ulParent}`);
  if (snap.dockHidden !== true || snap.reserve !== '0px') problems.push('窄窗不应显示右栏或预留 208px');
  if (snap.rightBtnTitle !== AVOID_TIP) problems.push(`避让时「停靠右侧」title 应为「${AVOID_TIP}」，实际 ${JSON.stringify(snap.rightBtnTitle)}`);
  if (snap.rightBtnDesc !== AVOID_TIP) problems.push(`避让时「停靠右侧」可访问说明应为「${AVOID_TIP}」，实际 ${JSON.stringify(snap.rightBtnDesc)}`);
  await cdp.evaluate(`(() => { const b = document.getElementById('btn-outline-right'); b.focus(); b.click(); return true; })()`);
  await sleep(180);
  await waitForLayoutSettled(cdp);
  const after = await readDockSnapshot(cdp);
  if (after.toast !== '窗口较窄，大纲暂留左侧。拉宽窗口后会移到右侧。') {
    problems.push(`窄窗点击「停靠右侧」提示不对：${JSON.stringify(after.toast)}`);
  }
  if (after.settingsDock !== 'right') problems.push(`避让时再次点击不应把偏好翻回去，实际 ${after.settingsDock}`);
  if (after.ulParent !== 'pane-outline' || after.dockHidden !== true || after.activeTab !== 'outline') problems.push('避让时点击按钮后仍应留在左侧大纲');
  const cmdTitles = await cdp.evaluate(`(() => {
    window.__blueV1.openCmdPalette('大纲');
    const titles = [...document.querySelectorAll('#cmd-list .cmd-item .cmd-item-title')].map((el) => (el.textContent || '').trim());
    const dlg = document.getElementById('cmd-dialog');
    if (dlg) dlg.close();
    return titles;
  })()`);
  if (!cmdTitles.includes('大纲收回左侧')) problems.push(`避让时命令面板应显示「大纲收回左侧」，实际 ${cmdTitles.join(' / ')}`);
  if (cmdTitles.includes('大纲停靠到右侧')) problems.push('避让时命令面板不应显示「大纲停靠到右侧」');
  return {
    pass: problems.length === 0,
    problems,
    summary: problems.length === 0
      ? '窄窗保留右停靠偏好并回左无空位；避让按钮说明、重复点击提示与命令面板反向操作均正确'
      : `共 ${problems.length} 项未通过`,
    details: { completed: true, steps: ['偏好保留与初始避让', '再次点击提示与反向命令检查'], snap, after, cmdTitles },
  };
}

async function checkNoFatalErrors(cdp, tracker) {
  // 静止期间连续采样，确认没有持续的 ResizeObserver 循环导致布局抖动
  const readStable = () => cdp.evaluate(`(() => {
    const stage = document.getElementById('editor-stage');
    const dock = document.getElementById('outline-dock');
    const ul = document.getElementById('outline-list');
    return [
      stage ? Math.round(stage.getBoundingClientRect().width * 10) / 10 : 0,
      dock ? Math.round(dock.getBoundingClientRect().width * 10) / 10 : 0,
      ul && ul.parentElement ? ul.parentElement.id : '',
      document.documentElement.className,
    ].join('|');
  })()`);
  await waitForLayoutSettled(cdp);
  const s1 = await readStable();
  await sleep(380);
  await waitForLayoutSettled(cdp);
  const s2 = await readStable();
  await sleep(140);
  const s3 = await readStable();

  // 三次几何采样全部结束后再汇总错误并计算 pass：等待期间（例如 60ms、220ms 后）才抛出的延迟未捕获异常也必须让本项失败
  let pageErrors = [];
  try { pageErrors = await cdp.evaluate(`window.__healthErrors || []`); } catch { pageErrors = []; }
  const problems = [...tracker.fatal];
  // 合并本组重新导航前采集到的旧页面错误与当前页面错误，统一去重
  const collected = [];
  for (const err of [...(tracker.pageErrors || []), ...(pageErrors || [])]) {
    const message = String(err);
    if (!collected.includes(message)) collected.push(message);
  }
  for (const message of collected) {
    if (!problems.some((p) => p.includes(message))) problems.push(`页面脚本错误：${message}`);
  }
  const badLogs = [...tracker.logs, ...tracker.warnings].filter((line) => /ResizeObserver loop|KeyframeEffect|Animation.*(error|failed)/i.test(line));
  for (const line of badLogs.slice(0, 3)) problems.push(`运行期循环或动画错误：${line}`);
  if (s1 !== s2 || s2 !== s3) problems.push(`静止期间布局仍在变化：${s1} → ${s2} → ${s3}（疑似 ResizeObserver 循环）`);
  const warnNote = tracker.warnings.length
    ? `；普通告警 ${tracker.warnings.length} 条（仅记录）：${tracker.warnings.slice(0, 3).join(' | ')}`
    : '';
  return {
    pass: problems.length === 0,
    problems,
    summary: problems.length === 0
      ? `未捕获异常 0 个，页面脚本错误 0 个，本地关键脚本/字体/样式请求失败 0 个，静止期间布局稳定（无 ResizeObserver 循环或动画错误）${warnNote}`
      : `共 ${problems.length} 项未通过`,
    details: { fatal: [...tracker.fatal], pageErrors: collected, badLogs, stable: [s1, s2, s3], warnings: [...tracker.warnings], logs: [...tracker.logs] },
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
      // 每组独立维护 fatal / logs / warnings / pageErrors，上一组的记录绝不再带进下一组
      tracker.reset();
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
      const seed = seedFor(viewport);
      const { identifier: seedScriptId } = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: buildSeedScript(seed, viewport),
      });
      let r1, r2, r3, r4, r5;
      try {
        await setViewportMetrics(cdp, viewport);
        await cdp.send('Page.navigate', { url: `${preview.baseUrl}?run=${runToken}` });
        const appReady = await attempt(async () => {
          await waitForAppReady(cdp, runToken, '欢迎体验.md');
          return { pass: true, problems: [] };
        });
        if (!appReady.pass) {
          const startupProblems = (appReady.problems || ['未知原因']).map((problem) => `欢迎页启动未就绪：${problem}`);
          r1 = { pass: false, problems: startupProblems, details: null };
          r2 = { pass: false, problems: [...startupProblems, 'fixture 文档未载入'], details: null };
          r3 = { pass: false, problems: ['fixture 文档未载入'], details: null };
          r4 = { pass: false, problems: ['fixture 文档未载入'], details: null };
        } else {
          if (SIMULATE_OLD_KATEX) await attempt(() => injectOldKatexStyle(cdp));
          r1 = await attempt(() => checkWelcomeFormula(cdp));

          const welcomeStretch = await attempt(() => checkNoHorizontalStretch(cdp, '欢迎页'));
          const loadedFixture = await attempt(async () => {
            await loadFixtureAndWait(cdp, fixture);
            return { pass: true, problems: [] };
          });
          if (!loadedFixture.pass) {
            r2 = {
              pass: false,
              problems: [
                ...(welcomeStretch.problems || []).map((p) => `[欢迎页] ${p}`),
                `[fixture] 载入失败：${(loadedFixture.problems || ['未知原因']).join('；')}`,
              ],
              details: { welcome: welcomeStretch.details, fixture: null },
            };
            r3 = { pass: false, problems: ['fixture 文档未载入'], details: null };
            r4 = { pass: false, problems: ['fixture 文档未载入'], details: null };
          } else {
            const fixtureStretch = await attempt(() => checkNoHorizontalStretch(cdp, 'fixture 文档'));
            const problems = [
              ...(welcomeStretch.problems || []).map((p) => `[欢迎页] ${p}`),
              ...(fixtureStretch.problems || []).map((p) => `[fixture] ${p}`),
            ];
            // 停靠布局归属与三栏几何断言合并进第 2 项
            const dockRead = await attempt(async () => ({ pass: true, snap: await readDockSnapshot(cdp) }));
            const dockSnap = dockRead.pass === true ? dockRead.snap : null;
            const dockProblems = dockSnap
              ? checkDockGeometry(dockSnap, viewport, '停靠布局')
              : [`无法读取布局快照：${(dockRead.problems || ['未知原因']).join('；')}`];
            problems.push(...dockProblems.map((p) => `[停靠布局] ${p}`));
            const firstFrame = await attempt(() => checkFirstFrame(cdp, viewport));
            if (firstFrame.pass !== true) problems.push(...(firstFrame.problems || ['首帧检查失败']).map((p) => `[首帧] ${p}`));
            const summaries = [
              `欢迎页与 fixture 两态均无横向溢出；${welcomeStretch.summary || ''}；${fixtureStretch.summary || ''}`,
              viewport.dock === 'right'
                ? (viewport.width === 1366 ? '右停靠三栏：舞台 910、右栏 208、纸张在舞台内、版心 780、.wide-blocks 已启用' : '右偏好保留、列表回左、舞台 512 无 208px 空位')
                : '左栏大纲停靠，舞台宽度与窗口匹配且右栏隐藏',
              firstFrame.summary || '',
            ];
            r3 = await attempt(() => checkWideBlocks(cdp));
            r4 = await attempt(() => checkQuoteCardFlow(cdp));
            // 第 4 项之后复测按钮、快捷键与停靠边界，不干扰拖选前的焦点与滚动
            let extra = null;
            if (viewport.dock === 'right') {
              if (r4.pass === true) {
                const nextToken = () => `${Date.now()}-${++runSeq}`;
                extra = viewport.width === 1366
                  ? await attempt(() => checkRightDockInteractions(
                      cdp, viewport, preview.baseUrl, nextToken, fixture, () => tracker.harvestPageErrors(cdp)
                    ))
                  : await attempt(() => checkNarrowRightDock(cdp, viewport));
                const extraProblems = Array.isArray(extra.problems) ? extra.problems : [];
                for (const problem of extraProblems) problems.push(`[停靠交互] ${problem}`);
                if (extra.pass !== true && extraProblems.length === 0) problems.push('[停靠交互] 停靠交互检查失败（无详细原因）');
                if (extra.pass === true && extraProblems.length === 0 && extra.details?.completed !== true) {
                  problems.push('[停靠交互] 停靠交互检查没有完整跑完（缺少完成标记）');
                }
                if (extra.summary) summaries.push(extra.pass === true ? `停靠交互：${extra.summary}` : `停靠交互未通过：${extra.summary}`);
              } else {
                problems.push('[停靠交互] 第 4 项未通过，跳过右停靠复测，交互检查未执行');
              }
            }
            const exported = await attempt(() => checkDocumentExport(cdp));
            if (!exported.pass) problems.push(...exported.problems.map(p => `[文档导出] ${p}`));
            else summaries.push(exported.summary);
            // 右停靠两组第 2 项必须同时满足：静态与首帧通过、交互检查确实跑完（pass 为真、完成标记为真）且没有任何问题
            const interactionPass = viewport.dock === 'left'
              || (extra !== null && extra.pass === true && Array.isArray(extra.problems) && extra.problems.length === 0 && extra.details?.completed === true);
            if (viewport.dock === 'right' && extra !== null && !interactionPass && !problems.some((p) => p.startsWith('[停靠交互]'))) {
              problems.push('[停靠交互] 交互检查未通过');
            }
            r2 = {
              pass: welcomeStretch.pass === true && fixtureStretch.pass === true && dockProblems.length === 0
                && firstFrame.pass === true && problems.length === 0 && interactionPass,
              problems,
              summary: summaries.filter(Boolean).join('；'),
              details: {
                welcome: welcomeStretch.details,
                fixture: fixtureStretch.details,
                dock: dockSnap,
                firstFrame: firstFrame.details,
                interaction: viewport.dock === 'right'
                  ? {
                      pass: extra?.pass === true,
                      executed: extra !== null,
                      completed: extra?.details?.completed === true,
                      interactionPass,
                      problems: Array.isArray(extra?.problems) ? extra.problems : [],
                      details: extra?.details ?? null,
                    }
                  : null,
              },
            };
          }
        }
        r5 = await attempt(() => checkNoFatalErrors(cdp, tracker));
      } finally {
        await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: seedScriptId }).catch(() => {});
      }
      record(1, '欢迎页积分公式零滚动条', r1 || { pass: false, problems: ['未执行'], details: null });
      record(2, '白纸与编辑区不撑宽', r2 || { pass: false, problems: ['未执行'], details: null });
      record(3, '超宽表格与长代码只在各自容器内横滚', r3 || { pass: false, problems: ['未执行'], details: null });
      record(4, '真鼠标拖选点击「金句卡」不消失', r4 || { pass: false, problems: ['未执行'], details: null });
      record(5, '零致命运行时错误', r5 || { pass: false, problems: ['未执行'], details: null });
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
      console.log('结论：5 项硬指标在四组窗口全部通过，但清理未完成');
    } else {
      console.log('结论：5 项硬指标在四组窗口全部通过');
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
