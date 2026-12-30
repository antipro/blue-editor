'use strict';

const $ = selector => document.querySelector(selector);
const $$ = selector => document.querySelectorAll(selector);
function redirectPractice() {
  const { hash } = location;
  if (hash !== '#try' && !hash.startsWith('#try=')) return false;
  const guide = new URL('./guide/', location.href);
  if (!['http:', 'https:'].includes(guide.protocol) || guide.origin !== location.origin) return false;
  const scene = hash.slice(5);
  if (['cn-fix', 'split', 'themes', 'wechat', 'quote'].includes(scene)) guide.hash = `task-${scene}`;
  location.replace(guide.href);
  return true;
}
window.addEventListener('hashchange', redirectPractice);

let toastTimer;
function notify(text) {
  clearTimeout(toastTimer);
  $('#notice').textContent = text;
  toastTimer = setTimeout(() => { $('#notice').textContent = ''; }, 1800);
}

blueSkin.render($('#palette'));

const commands = {
  scoop: 'scoop bucket add betterblueblue https://github.com/betterblueblue/scoop-bucket\nscoop install betterblueblue/blue-editor',
  brew: 'brew tap betterblueblue/tap\nbrew install --cask blue-editor',
};
for (const button of $$('[data-copy]')) {
  button.addEventListener('click', async () => {
    const text = commands[button.dataset.copy];
    try {
      await navigator.clipboard.writeText(text);
      notify('已复制安装命令');
    } catch {
      $('dialog textarea').value = text;
      $('dialog').showModal();
      $('dialog textarea').select();
    }
  });
}

// 无法判断芯片的 Mac 优先展示 Apple Silicon，Intel 下载始终在同页可选。
const platform = navigator.userAgentData?.platform || navigator.platform || '';
let recommended;
function showQuickDownload() {
  if (!recommended) return;
  const quick = $('#quick');
  const windows = recommended === 'windows';
  quick.href = $(`#${recommended}`).href;
  quick.querySelector('use').setAttribute('href', windows ? '#win' : '#apple');
  quick.title = windows ? 'Windows · x64' : `macOS · ${recommended === 'intel' ? 'Intel' : 'Apple Silicon'}`;
}
if (/^Win/i.test(platform)) recommended = 'windows';
if (platform === 'macOS' || (/^Mac/i.test(platform) && navigator.maxTouchPoints < 2)) {
  recommended = 'silicon';
  navigator.userAgentData?.getHighEntropyValues?.(['architecture']).then(({ architecture }) => {
    if (architecture === 'x86') {
      recommended = 'intel';
      showQuickDownload();
    }
  }).catch(() => {});
}
showQuickDownload();

const repo = 'betterblueblue/blue-editor';
const cacheKey = 'blue-editor:latest';
const fallback = $('#version').textContent;
function applyRelease(release) {
  const { tag_name: tag, published_at: date, assets } = release || {};
  if (!/^v\d+\.\d+\.\d+$/.test(tag) || tag.localeCompare(fallback, 'en', { numeric: true }) < 0 ||
      typeof date !== 'string' || !/^\d{4}-\d\d-\d\dT/.test(date) || !Number.isFinite(Date.parse(date)) || !Array.isArray(assets)) return false;
  const v = tag.slice(1);
  const names = {
    windows: `Blue-Editor_${v}_x64-setup.exe`,
    portable: `Blue-Editor-${v}-portable.exe`,
    silicon: `Blue-Editor_${v}_aarch64.dmg`,
    intel: `Blue-Editor_${v}_x64.dmg`,
  };
  // 仅在本次发布的四个官方安装包全部可用后，才替换整组链接和体积。
  const files = [];
  for (const [id, name] of Object.entries(names)) {
    const url = `https://github.com/${repo}/releases/download/${tag}/${name}`;
    const asset = assets.find(item => item?.name === name && item.browser_download_url === url);
    if (!asset || !Number.isSafeInteger(asset.size) || asset.size <= 0) return false;
    files.push({id, url, size: `${(asset.size / 1048576).toFixed(2)} MiB`});
  }
  for (const {id, url, size} of files) {
    $(`#${id}`).href = url;
    for (const el of $$(`[data-size="${id}"]`)) el.textContent = size;
  }
  $('#version').textContent = tag;
  $('time').textContent = date.slice(0, 10);
  showQuickDownload();
  return true;
}
async function syncRelease() {
  try {
    if (Number(sessionStorage.getItem('blue-editor:retry-after')) > Date.now()) return;
    const cached = JSON.parse(sessionStorage.getItem(cacheKey));
    if (cached && Date.now() - cached.saved < 900000 && applyRelease(cached.release)) return;
  } catch { /* 存储不可用或数据损坏时重新请求。 */ }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const response = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      signal: controller.signal, credentials: 'omit', referrerPolicy: 'no-referrer',
    });
    if (response.status === 403 || response.status === 429) {
      const now = Date.now();
      const reset = Number(response.headers.get('x-ratelimit-reset')) * 1000;
      const retry = reset > now ? Math.min(reset, now + 3600000) : now + 300000;
      sessionStorage.setItem('blue-editor:retry-after', String(retry));
      return;
    }
    if (!response.ok) return;
    const {tag_name, published_at, assets} = await response.json();
    const release = { tag_name, published_at, assets: assets.map(({name, size, browser_download_url}) => ({ name, size, browser_download_url })) };
    if (applyRelease(release)) sessionStorage.setItem(cacheKey, JSON.stringify({saved: Date.now(), release}));
  } catch { /* 断网、限流或超时，保留 HTML 自带的下载信息。 */ }
  finally { clearTimeout(timer); }
}
if (!redirectPractice()) syncRelease();
