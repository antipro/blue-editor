// 中文排版隐形管家：基于 ProseMirror 事务逐文本节点修正，天然绕过代码/公式/链接，原生支持 Ctrl+Z 一步撤销

import type { Editor } from '@tiptap/core';
import { closeHistory } from '@tiptap/pm/history';
import type { Mark } from '@tiptap/pm/model';

const CJK = '[\\u4e00-\\u9fff\\u3400-\\u4dbf\\uf900-\\ufaff]';
const RE_CJK_EN = new RegExp(`(${CJK})([A-Za-z0-9])`, 'g');
const RE_EN_CJK = new RegExp(`([A-Za-z0-9])(${CJK})`, 'g');
const RE_CJK_PUNC = new RegExp(`(${CJK})[ \\t]*([,;:!?])[ \\t]*`, 'g');
const RE_PUNC_CJK = new RegExp(`([,;:!?])(${CJK})`, 'g');

const FULLWIDTH_MAP: Record<string, string> = {
  ',': '，',
  ';': '；',
  ':': '：',
  '!': '！',
  '?': '？',
};

const TERMS: Record<string, string> = {
  github: 'GitHub',
  gitlab: 'GitLab',
  mysql: 'MySQL',
  postgresql: 'PostgreSQL',
  docker: 'Docker',
  linux: 'Linux',
  python: 'Python',
  javascript: 'JavaScript',
  typescript: 'TypeScript',
  nodejs: 'Node.js',
  vscode: 'VS Code',
  iphone: 'iPhone',
  ipad: 'iPad',
  ios: 'iOS',
  macos: 'macOS',
  android: 'Android',
  youtube: 'YouTube',
  html: 'HTML',
  css: 'CSS',
  api: 'API',
  json: 'JSON',
  xml: 'XML',
  url: 'URL',
  pdf: 'PDF',
  markdown: 'Markdown',
  tauri: 'Tauri',
  electron: 'Electron',
  openai: 'OpenAI',
};

export function polishCnText(input: string): { text: string; count: number } {
  let count = 0;
  // 保护裸 URL，不破坏链接里的冒号/字母
  const urls: string[] = [];
  let t = input.replace(/https?:\/\/[^\s)]+/g, (m) => {
    urls.push(m);
    return `\u0000${urls.length - 1}\u0000`;
  });

  t = t.replace(/[A-Za-z][A-Za-z0-9.+-]*/g, (w) => {
    const key = w.toLowerCase();
    if (!Object.hasOwn(TERMS, key)) return w;
    const fix = TERMS[key];
    if (fix !== w) {
      count++;
      return fix;
    }
    return w;
  });
  t = t.replace(RE_CJK_EN, (_m, a, b) => {
    count++;
    return `${a} ${b}`;
  });
  t = t.replace(RE_EN_CJK, (_m, a, b) => {
    count++;
    return `${a} ${b}`;
  });
  t = t.replace(RE_CJK_PUNC, (_m, c, p) => {
    count++;
    return `${c}${FULLWIDTH_MAP[p]}`;
  });
  t = t.replace(RE_PUNC_CJK, (_m, p, c) => {
    count++;
    return `${FULLWIDTH_MAP[p]}${c}`;
  });
  t = t.replace(/\u0000(\d+)\u0000/g, (_m, i) => urls[Number(i)]);
  return { text: t, count };
}

/**
 * 通过单个 ProseMirror Transaction 批量修正中文排版：
 * 1. 天然跳过 codeBlock / mathBlock / mathInline 与 code / link mark；
 * 2. 合并为单次历史记录，按 Ctrl+Z 可一步完整撤回。
 */
export function applyCnTypographyToEditor(editor: Editor): number {
  const { state, view } = editor;
  const edits: Array<{ from: number; to: number; text: string; marks: readonly Mark[] }> = [];
  let totalCount = 0;

  state.doc.descendants((node, pos, parent) => {
    if (node.type.name === 'rawHtmlBlock' || node.type.name === 'codeBlock' || node.type.name === 'mathBlock' || node.type.name === 'mathInline') {
      return false;
    }
    if (!node.isText || !node.text) return true;
    if (parent && parent.type.name === 'codeBlock') return false;
    // 跳过行内代码与链接文字
    if (node.marks.some((m) => m.type.name === 'code' || m.type.name === 'link')) {
      return false;
    }
    const r = polishCnText(node.text);
    if (r.text !== node.text) {
      totalCount += r.count;
      edits.push({ from: pos, to: pos + node.text.length, text: r.text, marks: node.marks });
    }
    return true;
  });

  if (!edits.length) return 0;

  // 排版前后的连续输入各自撤销。
  const tr = closeHistory(state.tr).setTime(0);
  // 从后向前替换，避免位置偏移
  for (let i = edits.length - 1; i >= 0; i--) {
    const e = edits[i];
    tr.replaceWith(e.from, e.to, state.schema.text(e.text, e.marks));
  }
  view.dispatch(tr);
  return totalCount;
}

/** 统计精准中文字数 + 英文词数，以及阅读分钟数（单遍字符扫描，规则与旧正则实现完全一致） */
export function countDocumentWords(text: string): { chars: number; minutes: number } {
  let total = 0;
  let inWord = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    // 与旧实现一致：只统计这两段 CJK 统一汉字，每个汉字记 1；其余字符不作为中文计数。
    if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf)) {
      total++;
      inWord = false;
      continue;
    }
    // 英文词/数字串：连续 [A-Za-z0-9_] 记 1 个词，遇到其他任意字符（含空白、标点、全角、代理对）断开。
    const isWordChar = (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)
      || (code >= 0x30 && code <= 0x39) || code === 0x5f;
    if (isWordChar) {
      if (!inWord) {
        total++;
        inWord = true;
      }
    } else {
      inWord = false;
    }
  }
  const minutes = Math.max(1, Math.ceil(total / 380));
  return { chars: total, minutes };
}
