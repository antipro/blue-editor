// AI 上下文提取与输出清洗纯函数：标题路径、光标前后文、大纲裁剪、代码围栏剥离与文本位置映射

import type { Node as PMNode } from '@tiptap/pm/model';

export interface GhostContext {
  headingPath: string;
  prefix: string;
  suffix: string;
}

export interface TextSpanMap {
  text: string;
  /** 将 text 中的字符下标 [start, end) 映射到 ProseMirror 文档区间列表（跨节点/段落自动拆段） */
  rangeToPmSpans: (start: number, end: number) => Array<{ from: number; to: number }>;
  /** 将 text 中的字符下标映射到精确的 ProseMirror 光标插入位置 */
  offsetToPmPos: (offset: number) => number;
}

/** 仅剥离整段被 ```markdown / ```md / ``` 包裹的误输出围栏，保留正文内正常代码块 */
export function stripOuterCodeFence(raw: string, streaming = false): string {
  const trimmedStart = raw.replace(/^\s+/, '');
  const openMatch = /^(`{3,})(?:markdown|md|text|txt|plain)?[ \t]*\r?\n/i.exec(trimmedStart);
  if (!openMatch) {
    // 流式首帧刚到达 "```ma" 尚未换行时暂不闪烁原始围栏字符
    if (streaming) {
      const partial = /^`{1,3}([a-z]*)[ \t]*$/i.exec(trimmedStart);
      if (partial) {
        const lang = partial[1].toLowerCase();
        if (!lang || ['markdown', 'md', 'text', 'txt', 'plain'].some((l) => l.startsWith(lang))) {
          return '';
        }
      }
    }
    return raw;
  }
  const fence = openMatch[1];
  let body = trimmedStart.slice(openMatch[0].length);
  const closeRe = new RegExp(`\\r?\\n${fence}[ \\t]*\\s*$`);
  if (closeRe.test(body)) {
    body = body.replace(closeRe, '');
  } else if (streaming) {
    // 末尾正在流出关闭围栏时先隐藏残片
    body = body.replace(/\r?\n`{1,3}[ \t]*$/, '');
  }
  return body;
}

/** 仅作为前端兜底，主剥离逻辑位于 Rust 后端 */
export function stripThinkTags(raw: string): string {
  return raw.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/<think>[\s\S]*$/i, '').trimStart();
}

/** 从 ProseMirror 文档提取当前位置所属的标题层级路径，例如 "# 第一章 > ## 背景" */
export function extractHeadingPath(doc: PMNode, pos: number): string {
  const stack: Array<{ level: number; text: string }> = [];
  doc.nodesBetween(0, Math.min(pos, doc.content.size), (node) => {
    if (node.type.name !== 'heading') return;
    const level = Number(node.attrs.level || 1);
    const text = node.textContent.replace(/\s+/g, ' ').trim();
    if (!text) return;
    while (stack.length && stack[stack.length - 1].level >= level) {
      stack.pop();
    }
    stack.push({ level, text });
  });
  return stack.map((h) => `${'#'.repeat(h.level)} ${h.text}`).join(' > ');
}

/** 判断 ProseMirror 当前选区是否适合自动触发幽灵文本补全（折叠光标且位于行尾或段落末尾） */
export function isAtCompletionPoint(doc: PMNode, from: number, to: number): boolean {
  if (from !== to) return false;
  const $from = doc.resolve(from);
  const parent = $from.parent;
  if (!parent.isTextblock) return false;
  if (parent.type.name === 'codeBlock') return false;
  // 在表格单元格内避免频繁弹出补全打扰数据录入
  for (let d = $from.depth; d > 0; d--) {
    if ($from.node(d).type.name === 'table') return false;
  }
  // 段落/标题/列表项为空时不自动骚扰
  if (!parent.textContent.trim()) return false;
  const atBlockEnd = $from.parentOffset === parent.content.size;
  if (atBlockEnd) return true;
  // 或者紧跟在 hardBreak（单回车换行）之前 -> 即当前行末尾
  const nextNode = $from.nodeAfter;
  if (nextNode?.type.name === 'hardBreak') return true;
  // 或者光标后到块尾仅剩空白字符
  const tailText = parent.textBetween($from.parentOffset, parent.content.size, '\n');
  if (!tailText.trim()) return true;
  const firstNl = tailText.indexOf('\n');
  if (firstNl >= 0 && !tailText.slice(0, firstNl).trim()) return true;
  return false;
}

/** 提取幽灵文本补全所需上下文：标题路径 + 光标前 500~800 字 + 光标后 100~200 字 */
export function extractGhostContext(
  doc: PMNode,
  pos: number,
  maxBefore = 700,
  maxAfter = 160
): GhostContext {
  const safePos = Math.max(0, Math.min(pos, doc.content.size));
  const fullBefore = doc.textBetween(0, safePos, '\n\n', (leaf) => (leaf.type.name === 'hardBreak' ? '\n' : ' '));
  const fullAfter = doc.textBetween(safePos, doc.content.size, '\n\n', (leaf) => (leaf.type.name === 'hardBreak' ? '\n' : ' '));
  const prefix = fullBefore.length > maxBefore ? fullBefore.slice(fullBefore.length - maxBefore) : fullBefore;
  const suffix = fullAfter.length > maxAfter ? fullAfter.slice(0, maxAfter) : fullAfter;
  return {
    headingPath: extractHeadingPath(doc, safePos),
    prefix,
    suffix,
  };
}

/** 构造幽灵文本发给模型的 user 提示词 */
export function buildGhostUserPrompt(ctx: GhostContext): string {
  const parts: string[] = [];
  if (ctx.headingPath) parts.push(`【当前章节】${ctx.headingPath}`);
  parts.push(`【光标前文】\n${ctx.prefix}`);
  if (ctx.suffix.trim()) {
    parts.push(`【光标后文（供衔接，勿重复）】\n${ctx.suffix}`);
  }
  parts.push('请紧接【光标前文】末尾自然续写后续内容：');
  return parts.join('\n\n');
}

/** 提取全篇大纲（所有 # 标题）+ 当前章节正文（控制 Token 开销） */
export function extractOutlineAndSection(doc: PMNode, pos: number, maxSectionChars = 4000): {
  outline: string;
  sectionTitle: string;
  sectionBody: string;
  headingCount: number;
} {
  interface HeadingPos { level: number; text: string; start: number; end: number }
  const headings: HeadingPos[] = [];
  doc.descendants((node, nodePos) => {
    if (node.type.name === 'heading') {
      const text = node.textContent.replace(/\s+/g, ' ').trim();
      if (text) {
        headings.push({
          level: Number(node.attrs.level || 1),
          text,
          start: nodePos,
          end: nodePos + node.nodeSize,
        });
      }
      return false;
    }
    return true;
  });

  const outline = headings.map((h) => `${'#'.repeat(h.level)} ${h.text}`).join('\n');
  let activeIdx = -1;
  for (let i = 0; i < headings.length; i++) {
    if (headings[i].start <= pos) activeIdx = i;
    else break;
  }

  let sectionTitle = '';
  let sectionFrom = 0;
  let sectionTo = doc.content.size;
  if (activeIdx >= 0) {
    const active = headings[activeIdx];
    sectionTitle = `${'#'.repeat(active.level)} ${active.text}`;
    sectionFrom = active.start;
    for (let i = activeIdx + 1; i < headings.length; i++) {
      if (headings[i].level <= active.level) {
        sectionTo = headings[i].start;
        break;
      }
    }
  }

  let sectionBody = doc.textBetween(sectionFrom, sectionTo, '\n\n', (leaf) =>
    leaf.type.name === 'hardBreak' ? '\n' : ' '
  ).trim();
  if (sectionBody.length > maxSectionChars) {
    sectionBody = `${sectionBody.slice(0, maxSectionChars)}\n…（内容较长已截断）`;
  }
  return { outline, sectionTitle, sectionBody, headingCount: headings.length };
}

/** 源码模式下提取全篇 # 标题大纲 + 当前章节正文 */
export function extractSourceOutlineAndSection(markdown: string, cursorOffset: number, maxSectionChars = 4000): {
  outline: string;
  sectionTitle: string;
  sectionBody: string;
  headingCount: number;
} {
  const lines = markdown.split('\n');
  interface SrcHeading { level: number; text: string; offset: number }
  const headings: SrcHeading[] = [];
  let inFence = false;
  let offset = 0;
  for (const line of lines) {
    if (/^\s*(?:`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
    } else if (!inFence) {
      const m = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
      if (m) {
        headings.push({ level: m[1].length, text: m[2].trim(), offset });
      }
    }
    offset += line.length + 1;
  }

  const outline = headings.map((h) => `${'#'.repeat(h.level)} ${h.text}`).join('\n');
  let activeIdx = -1;
  for (let i = 0; i < headings.length; i++) {
    if (headings[i].offset <= cursorOffset) activeIdx = i;
    else break;
  }

  let sectionTitle = '';
  let from = 0;
  let to = markdown.length;
  if (activeIdx >= 0) {
    const active = headings[activeIdx];
    sectionTitle = `${'#'.repeat(active.level)} ${active.text}`;
    from = active.offset;
    for (let i = activeIdx + 1; i < headings.length; i++) {
      if (headings[i].level <= active.level) {
        to = headings[i].offset;
        break;
      }
    }
  }
  let sectionBody = markdown.slice(from, to).trim();
  if (sectionBody.length > maxSectionChars) {
    sectionBody = `${sectionBody.slice(0, maxSectionChars)}\n…（内容较长已截断）`;
  }
  return { outline, sectionTitle, sectionBody, headingCount: headings.length };
}

/**
 * 构建选区 [from, to] 内纯文本偏移与 ProseMirror 文档坐标的精确映射，
 * 确保 inline diff 装饰跨越加粗/斜体/链接/多段时仍严丝合缝且绝不改写原文档。
 */
export function buildTextOffsetMap(doc: PMNode, from: number, to: number): TextSpanMap {
  interface Segment { textStart: number; textEnd: number; pmStart: number; isText: boolean }
  const segments: Segment[] = [];
  let text = '';
  let lastBlock: PMNode | null = null;

  doc.nodesBetween(from, to, (node, nodePos) => {
    if (node.isText && node.text) {
      const segFrom = Math.max(from, nodePos);
      const segTo = Math.min(to, nodePos + node.nodeSize);
      if (segTo > segFrom) {
        const slice = node.text.slice(segFrom - nodePos, segTo - nodePos);
        segments.push({ textStart: text.length, textEnd: text.length + slice.length, pmStart: segFrom, isText: true });
        text += slice;
      }
      return false;
    }
    if (node.isTextblock) {
      if (lastBlock && lastBlock !== node) {
        const sepPos = Math.max(from, Math.min(to, nodePos));
        segments.push({ textStart: text.length, textEnd: text.length + 1, pmStart: sepPos, isText: false });
        text += '\n';
      }
      lastBlock = node;
      return true;
    }
    if (node.type.name === 'hardBreak' && nodePos >= from && nodePos < to) {
      segments.push({ textStart: text.length, textEnd: text.length + 1, pmStart: nodePos, isText: false });
      text += '\n';
      return false;
    }
    return true;
  });

  const rangeToPmSpans = (start: number, end: number): Array<{ from: number; to: number }> => {
    if (end <= start) return [];
    const spans: Array<{ from: number; to: number }> = [];
    for (const seg of segments) {
      if (!seg.isText) continue;
      const ovStart = Math.max(start, seg.textStart);
      const ovEnd = Math.min(end, seg.textEnd);
      if (ovEnd <= ovStart) continue;
      const pmFrom = seg.pmStart + (ovStart - seg.textStart);
      const pmTo = seg.pmStart + (ovEnd - seg.textStart);
      const prev = spans[spans.length - 1];
      if (prev && prev.to === pmFrom) prev.to = pmTo;
      else spans.push({ from: pmFrom, to: pmTo });
    }
    return spans;
  };

  const offsetToPmPos = (offset: number): number => {
    if (!segments.length) return from;
    if (offset <= 0) return segments[0].pmStart;
    for (const seg of segments) {
      if (offset <= seg.textEnd) {
        if (seg.isText) return seg.pmStart + (offset - seg.textStart);
        return seg.pmStart;
      }
    }
    const last = segments[segments.length - 1];
    return last.isText ? last.pmStart + (last.textEnd - last.textStart) : Math.min(to, last.pmStart);
  };

  return { text, rangeToPmSpans, offsetToPmPos };
}
