#!/usr/bin/env node
// 把 GitHub 上“最新且资产齐全”的正式 Release 注入静态官网页面（默认 website/index.html）。
// 只改写版本号、发布日期、四个官方安装包直链和体积文案，不注入任何脚本或样式。
// 任何一步校验不通过都保留页面自带的静态兜底并正常退出（exit 0），不阻塞 Pages 部署。
//
// 用法：
//   node .github/scripts/sync-website-release.mjs
//   node .github/scripts/sync-website-release.mjs --repo owner/name --token <token> --html website/index.html
//   node .github/scripts/sync-website-release.mjs --fixture release.json --html /tmp/index.html
//
// 环境变量：GITHUB_REPOSITORY（owner/repo）、GITHUB_TOKEN、WEBSITE_HTML（目标 HTML 路径）、
// RELEASE_FIXTURE（本地 Release JSON fixture 路径，供离线测试）。

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const DEFAULT_HTML = 'website/index.html';
const USER_AGENT = 'blue-editor-website-sync';
const SEMVER_TAG = /^v\d+\.\d+\.\d+$/;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function parseArgs(argv) {
  const options = { repo: '', token: '', html: '', fixture: '' };
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--repo' || arg === '--token' || arg === '--html' || arg === '--fixture') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`参数 ${arg} 缺少取值`);
      options[arg.slice(2)] = value;
      i += 1;
    } else if (arg.startsWith('--repo=')) {
      options.repo = arg.slice('--repo='.length);
    } else if (arg.startsWith('--token=')) {
      options.token = arg.slice('--token='.length);
    } else if (arg.startsWith('--html=')) {
      options.html = arg.slice('--html='.length);
    } else if (arg.startsWith('--fixture=')) {
      options.fixture = arg.slice('--fixture='.length);
    } else if (arg === '--help' || arg === '-h') {
      console.log('用法：node .github/scripts/sync-website-release.mjs [--repo owner/name] [--token <token>] [--html website/index.html] [--fixture release.json]');
      process.exit(0);
    } else if (arg.startsWith('-')) {
      throw new Error(`未知参数：${arg}`);
    } else {
      positionals.push(arg);
    }
  }
  for (const item of positionals) {
    if (!options.fixture && item.toLowerCase().endsWith('.json')) options.fixture = item;
    else if (!options.html) options.html = item;
    else throw new Error(`多余的位置参数：${item}`);
  }
  return options;
}

async function fetchLatestRelease(repo, token) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': USER_AGENT,
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers,
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`GitHub API 返回 HTTP ${response.status}`);
    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new Error('GitHub API 返回内容不是合法 JSON');
    }
  } finally {
    clearTimeout(timer);
  }
}

function parseTag(tag) {
  if (typeof tag !== 'string' || !SEMVER_TAG.test(tag)) return null;
  return tag.slice(1).split('.').map(Number);
}

function compareTags(a, b) {
  const left = parseTag(a);
  const right = parseTag(b);
  if (!left || !right) return null;
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}

function validateRelease(release, repo) {
  if (!release || typeof release !== 'object' || Array.isArray(release)) {
    return { ok: false, reason: '返回内容不是 Release 对象' };
  }
  if (release.draft !== false) {
    return { ok: false, reason: 'Release 仍是草稿或 draft 字段无效' };
  }
  if (release.prerelease !== false) {
    return { ok: false, reason: 'Release 是预发布版本或 prerelease 字段无效' };
  }
  const tag = release.tag_name;
  if (typeof tag !== 'string' || !SEMVER_TAG.test(tag)) {
    return { ok: false, reason: `tag_name 不符合 vX.Y.Z：${String(tag)}` };
  }
  const publishedAt = release.published_at;
  if (typeof publishedAt !== 'string' || !/^\d{4}-\d\d-\d\dT/.test(publishedAt) || !Number.isFinite(Date.parse(publishedAt))) {
    return { ok: false, reason: `published_at 无效：${String(publishedAt)}` };
  }
  if (!Array.isArray(release.assets)) {
    return { ok: false, reason: 'assets 不是数组' };
  }

  const version = tag.slice(1);
  const assetNames = {
    windows: `Blue-Editor_${version}_x64-setup.exe`,
    portable: `Blue-Editor-${version}-portable.exe`,
    silicon: `Blue-Editor_${version}_aarch64.dmg`,
    intel: `Blue-Editor_${version}_x64.dmg`,
  };
  const files = {};
  for (const [id, name] of Object.entries(assetNames)) {
    const url = `https://github.com/${repo}/releases/download/${tag}/${name}`;
    const asset = release.assets.find((item) => item && item.name === name && item.browser_download_url === url);
    if (!asset || !Number.isSafeInteger(asset.size) || asset.size <= 0) {
      return { ok: false, reason: `缺少官方安装包或体积无效：${name}` };
    }
    // GitHub API 真实返回的资产带 state 字段，必须确认上传完成；精简 fixture 可省略该字段
    if (asset.state !== undefined && asset.state !== 'uploaded') {
      return { ok: false, reason: `官方安装包尚未上传完成（state=${String(asset.state)}）：${name}` };
    }
    files[id] = { url, size: `${(asset.size / 1048576).toFixed(2)} MiB` };
  }

  return {
    ok: true,
    tag,
    date: publishedAt.slice(0, 10),
    files,
  };
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function readCurrentVersion(html) {
  const matched = /<span\b[^>]*\sid=["']version["'][^>]*>([\s\S]*?)<\/span>/.exec(html);
  return matched ? matched[1].trim() : '';
}

function applyReleaseToHtml(originalHtml, release) {
  let html = originalHtml;

  let versionCount = 0;
  html = html.replace(/(<span\b[^>]*\sid=["']version["'][^>]*>)([\s\S]*?)(<\/span>)/g, (match, open, inner, close) => {
    versionCount += 1;
    return `${open}${release.tag}${close}`;
  });
  if (versionCount !== 1) throw new Error(`#version 元素应恰好出现 1 次，实际 ${versionCount} 次`);

  let timeCount = 0;
  html = html.replace(/(<time\b[^>]*>)([\s\S]*?)(<\/time>)/g, (match, open, inner, close) => {
    timeCount += 1;
    return `${open}${release.date}${close}`;
  });
  if (timeCount !== 1) throw new Error(`<time> 元素应恰好出现 1 次，实际 ${timeCount} 次`);

  for (const [id, file] of Object.entries(release.files)) {
    // 属性名前必须是空白字符，避免误命中 data-id / data-href 这类自定义属性
    const linkPattern = new RegExp(`<a\\b[^>]*\\sid=["']${escapeRegExp(id)}["'][^>]*>`, 'g');
    let matched = 0;
    html = html.replace(linkPattern, (tagText) => {
      if (!/\shref=["'][^"']*["']/.test(tagText)) return tagText;
      matched += 1;
      // 保留属性前的空白，避免替换后与前一个属性粘连
      return tagText.replace(/(\s)href=["'][^"']*["']/, `$1href="${file.url}"`);
    });
    if (matched !== 1) throw new Error(`下载链接 #${id} 应恰好匹配 1 次，实际 ${matched} 次`);
  }

  // 写入前逐一核对 4 个真实下载链接已落在对应的 <a> 标签上，任何一处没改成功都不写文件
  for (const [id, file] of Object.entries(release.files)) {
    const anchorPattern = new RegExp(`<a\\b[^>]*\\sid=["']${escapeRegExp(id)}["'][^>]*>`, 'g');
    const anchors = html.match(anchorPattern) || [];
    const realHref = new RegExp(`\\shref=["']${escapeRegExp(file.url)}["']`);
    if (anchors.length !== 1 || !realHref.test(anchors[0])) {
      throw new Error(`下载链接 #${id} 未成功更新为 ${file.url}`);
    }
  }

  for (const [id, file] of Object.entries(release.files)) {
    const sizePattern = new RegExp(`(<[a-zA-Z][\\w-]*\\b[^>]*\\sdata-size=["']${escapeRegExp(id)}["'][^>]*>)([^<]*)(<\\/[a-zA-Z][\\w-]*>)`, 'g');
    let matched = 0;
    html = html.replace(sizePattern, (match, open, inner, close) => {
      matched += 1;
      return `${open}${file.size}${close}`;
    });
    if (matched === 0) throw new Error(`未找到 data-size="${id}" 的体积文案`);
  }

  return html;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.warn(`[sync-release] 参数解析失败，保留页面静态兜底版本：${error.message}`);
    return;
  }

  const repo = (options.repo || process.env.GITHUB_REPOSITORY || '').trim();
  const token = (options.token || process.env.GITHUB_TOKEN || '').trim();
  const fixture = (options.fixture || process.env.RELEASE_FIXTURE || '').trim();
  const htmlPath = path.resolve(options.html || process.env.WEBSITE_HTML || DEFAULT_HTML);

  let originalHtml;
  try {
    originalHtml = fs.readFileSync(htmlPath, 'utf8');
  } catch (error) {
    console.warn(`[sync-release] 读取 ${htmlPath} 失败，保留原文件：${error.message}`);
    return;
  }

  if (!REPO_PATTERN.test(repo)) {
    console.warn('[sync-release] 未提供有效的仓库名 GITHUB_REPOSITORY（owner/repo），保留页面静态兜底版本。');
    return;
  }

  let release;
  try {
    if (fixture) {
      release = JSON.parse(fs.readFileSync(fixture, 'utf8'));
      console.log(`[sync-release] 使用本地 fixture：${fixture}`);
    } else {
      release = await fetchLatestRelease(repo, token);
    }
  } catch (error) {
    console.warn(`[sync-release] 获取最新 Release 失败，保留页面静态兜底版本：${error.message}`);
    return;
  }

  const validated = validateRelease(release, repo);
  if (!validated.ok) {
    console.warn(`[sync-release] Release 校验未通过，保留页面静态兜底版本：${validated.reason}`);
    return;
  }

  const currentTag = readCurrentVersion(originalHtml);
  const order = compareTags(validated.tag, currentTag);
  if (order === null) {
    console.warn(`[sync-release] 页面当前版本号无法识别（${currentTag || '缺失'}），保留页面原样。`);
    return;
  }
  if (order < 0) {
    console.warn(`[sync-release] 最新正式 Release ${validated.tag} 低于页面当前版本 ${currentTag}，跳过写入。`);
    return;
  }

  let updatedHtml;
  try {
    updatedHtml = applyReleaseToHtml(originalHtml, validated);
  } catch (error) {
    console.warn(`[sync-release] 页面结构校验未通过，保留原文件：${error.message}`);
    return;
  }

  if (updatedHtml === originalHtml) {
    console.log(`[sync-release] ${htmlPath} 已是 ${validated.tag} 的最新信息，无需改动。`);
    return;
  }

  try {
    fs.writeFileSync(htmlPath, updatedHtml, 'utf8');
    console.log(`[sync-release] 已把 ${htmlPath} 同步到 ${validated.tag}（发布日期 ${validated.date}）。`);
  } catch (error) {
    console.warn(`[sync-release] 写入 ${htmlPath} 失败，保留原文件：${error.message}`);
  }
}

main().catch((error) => {
  console.warn(`[sync-release] 出现未预期错误，保留页面原样：${error?.message || error}`);
});
