// Blue Editor 主控入口：标签页、文件读写、排版与各 UI 模块总装

import 'katex/dist/katex.min.css';
import './styles/themes.css';
import './styles/app.css';

import {
  checkedFile, errorCode, errorText, inspectDocumentComplexity, isLargeDocument,
  DOC_LOADING_DELAY_MS, HEAVY_DOC_BYTES, LARGE_FILE_BYTES, MAX_FILE_BYTES, outputBytes, singleSourceTip, utf8Bytes,
  type DocumentComplexity,
} from './ui/largeFile';
import type { Node as PMNode } from '@tiptap/pm/model';
import { AllSelection, TextSelection } from '@tiptap/pm/state';
import { createBlueEditor } from './editor/createEditor';
import { lowlight, refreshLineBreakDisplay } from './editor/extensions';
import {
  bridge,
  isMac,
  isTauri,
  isWindows,
  resolveImageDisplaySrc,
  wasSettingsLoadFailed, type SaveMode, type ReadFileResp,
  type AppSettings, type DraftSummary,
} from './services/bridge';
import {
  DEFAULT_SIDEBAR_WIDTH, clampSidebarPreference, normalizeSidebarPane, sidebarDragPreference,
  type SidebarPane, type SidebarOptions,
} from './ui/sidebarState';
import { editorJsonToMarkdown, matchSourceBlocks, renderSplitPreview, serializeWithLines, type PreviewAnchor } from './services/markdown';
import { attachSplitResizer, createSplitScroll } from './ui/splitScroll';
import { prepareSplitDiagrams, type SplitDiagrams } from './ui/splitDiagrams';
import { checkDiagramDate, scheduleDiagramThemeRead } from './services/mermaidTheme';
import { createImmersivePeek, extractPeekTargets, type PeekTarget } from './ui/immersivePeek';
import { markSourceChanged, sourceMirror } from './ui/sourceMirror';
import { applyCnTypographyToEditor, countDocumentWords } from './services/typography';
import { iconSvg } from './utils/icons';
import { showConfirmDialog, showInputDialog } from './ui/dialogs';
import { $ } from './ui/dom';
import {
  bindExternalChangeBanner,
  handleExternalFileChange,
  initExternalSync,
  invalidateExternalReload,
  refreshExternalBanner,
  releaseWatch,
  retainWatch,
  showExternalConflictDiff, type SyncTab,
  type ExternalSyncDeps,
} from './ui/externalSync';
import {
  bindFileTreeEvents,
  closeWorkspaceDir,
  deleteTreeItem,
  getSelectedTree,
  getWorkspaceDir,
  hasWorkspaceDir,
  restoreWorkspaceDir,
  highlightCurrentInTree,
  initFileTree, invalidateAssetParent,
  refreshFileTree,
  setWorkspaceDir,
  startInlineTreeRename,
  syncWorkspaceEmptyState,
  type FileTreeDeps,
} from './ui/fileTree';
import {
  bindFindAndCmdEvents,
  initFindAndCmd,
  isFindBarFocused,
  revealSearchHit,
  openCmdPalette,
  openFindBar,
  resetFindHits,
  selectSourceRange,
  type FindCmdDeps,
} from './ui/findAndCmd';
import {
  bindHelpDialogEvents,
  initHelpDialog,
  openHelpDialog,
} from './ui/helpDialog';
import {
  bindHistoryDialogEvents,
  initHistoryDialog,
  invalidateHistoryDialog,
  openHistoryDialog,
} from './ui/historyDialog';
import {
  bindPublishDialogEvents, invalidatePublish,
  initPublishDialog,
  openPublishDialog,
  printCurrentDocument,
  refreshPublishLineBreaks,
} from './ui/publishDialog';
import {
  applyShowReadingTime, bindSettingsDialogEvents, setSoftLineBreaks, syncSoftLineBreaksControls,
  initSettingsDialog,
  openSettingsDialog,
  setCachedAppVersion,
  type SettingsDialogDeps,
} from './ui/settingsDialog';
import {
  applyShowPublishButton,
  applySkin,
  bindCustomCssControls,
  bindSkinControls,
  bootstrapAppearance,
  initSkinEngine,
  resetCustomAppearance,
  sampleWindowChrome,
  setThemeMode,
  toggleLightDarkSkin,
  type SkinEngineDeps,
} from './ui/skinEngine';
import {
  bindUpdateDialogEvents,
  checkUpdatesSilently,
  fmtVer,
  initUpdateDialog,
  openUpdateDialog,
} from './ui/updateDialog';
import { initNativeFileDrop } from './ui/nativeFileDrop';
import { initAi, type AiHandle } from './ai';
import { openProjectRepo, presentToast } from './ui/projectShare';
import { basename, isSamePath, isSameWindowsExternalPath, resolveLocalPath } from './ui/paths';
import type { DocTab as BaseTab } from './ui/types';
import { deferToDialog, sourcePlainText, syncTabSnapshot } from './ui/tabSafety';
import { WELCOME_MD } from './ui/welcome';
import {
  chooseActiveTab, createSessionSaver, isMissingFileError, normalizeSession, readSessionFiles, readWithTimeout,
  restoreSetting, SESSION_RESTORE_BUDGET_MS, SESSION_RESTORE_TIMEOUT_MS, shouldSaveAfterRestore, type LastSession, type ReadResult,
} from './ui/session';

// ---------- 全局状态 ----------
let settings: AppSettings = {};
let bootReady = false;
let isSessionOwner = false;
const pendingExternalFiles: string[] = [];
let externalDrainPromise: Promise<void> | null = null;
/** 草稿恢复正在改标签的时段：外部打开队列暂缓，结束后自动接力 */
let restoringDrafts = false;
/** 原生文件选择器实际打开期间的数量：期间外部打开队列暂缓，关闭后自动接力 */
let nativePickerOpen = 0;
/** Windows 取件合并：取件中再次收到提醒只记一次 takeAgain，等取回结果入队后再补取 */
let windowsTaking = false;
let windowsTakeAgain = false;
let windowsTakePromise: Promise<void> | null = null;
/** 关最后一页退出被拦下且已无标签时，等外部取件/打开队列真正清空后仍为空才补的空白页 */
let deferredBlankAfterLastTab = false;
function isWindowsDesktop(): boolean {
  return bridge.isTauri() && bridge.isWindows();
}
let settingWrite = Promise.resolve();
let settingRevision = 0;
const sessionSaver = createSessionSaver(async session => {
  if (!bootReady || !isSessionOwner || settings.restoreSession !== true) return false;
  const revision = settingRevision;
  const saved = await bridge.sessionSave(session);
  if (saved && revision === settingRevision) settings.lastSession = session;
  return saved;
});

function onSessionChange(): void {
  if (!bootReady || !isSessionOwner || settings.restoreSession !== true) return;
  sessionSaver.schedule(normalizeSession({
    workspaceDir: getWorkspaceDir(), files: sessionFilesSnapshot(), activePath: getActiveTab()?.path,
  }));
}

/**
 * 后台旧会话恢复尚未完成就被退出打断时，合并当前仍打开的标签（排除后台期间已手动关闭的路径）
 * 与尚未恢复完成、未被用户关闭的原会话历史文件：保持原会话顺序并按路径去重，不能丢掉没来得及恢复的历史标签。
 */
function interruptedSessionFilesSnapshot(previous: LastSession, outcomes: ReadOutcomes, closed: string[]): (string | null)[] {
  const tabPaths = tabs
    .filter(tab => !tab.path || !closed.some(path => sameExternalPath(path, tab.path)))
    .map(tab => tab.path);
  const pending = previous.files.filter(path =>
    !tabPaths.some(tabPath => sameExternalPath(tabPath, path)) &&
    !closed.some(closedPath => sameExternalPath(closedPath, path)) &&
    outcomes.get(path) !== 'not_found');
  const merged: (string | null)[] = [];
  const add = (path: string | null) => {
    if (!merged.some(existing => existing === path || sameExternalPath(existing, path))) merged.push(path);
  };
  for (const path of previous.files) {
    if (tabPaths.some(tabPath => sameExternalPath(tabPath, path)) || pending.some(p => sameExternalPath(p, path))) add(path);
  }
  for (const path of tabPaths) if (path) add(path);
  for (const path of tabPaths) if (!path) add(path);
  return merged;
}

/**
 * 会话要保存的文件清单：当前标签按原顺序，另外把后台恢复时因超时/暂不可用/未及读取而没能打开的历史路径
 * 按原会话顺序保留在清单里，绝不因一次慢盘超时把原本健康的旧会话清零。
 */
function sessionFilesSnapshot(): (string | null)[] {
  const tabPaths = tabs.map(tab => tab.path);
  if (!pendingHistoryPaths.length) return tabPaths;
  const merged: (string | null)[] = [];
  const add = (path: string | null) => {
    if (!merged.some(existing => existing === path || sameExternalPath(existing, path))) merged.push(path);
  };
  for (const path of restoreOrderPaths) {
    if (tabPaths.some(tabPath => sameExternalPath(tabPath, path)) || pendingHistoryPaths.some(pending => sameExternalPath(pending, path))) add(path);
  }
  for (const path of tabPaths) if (path) add(path);
  for (const path of tabPaths) if (!path) add(path);
  return merged;
}

/** 用户重新打开或明确关闭某路径后，不再把该路径当作“暂时没读到的历史”保留 */
function forgetPendingHistoryPath(path: string | null): void {
  if (!path || !pendingHistoryPaths.length) return;
  for (let i = pendingHistoryPaths.length - 1; i >= 0; i--) {
    if (sameExternalPath(pendingHistoryPaths[i], path)) pendingHistoryPaths.splice(i, 1);
  }
}

function onRestoreSessionChange(on: boolean): void {
  const revision = ++settingRevision;
  const patch = restoreSetting(on);
  Object.assign(settings, patch);
  sessionSaver.cancel();
  if (!on) {
    cancelBackgroundRestore('restore-off');
    pendingHistoryPaths = [];
    restoreOrderPaths = [];
  }
  settingWrite = settingWrite.then(async () => {
    await bridge.settingsSet(patch);
    if (on && revision === settingRevision && bootReady && isSessionOwner) {
      onSessionChange();
      await sessionSaver.flush();
    }
  }).catch(() => showToast('没能保存会话设置，请重试'));
}

async function flushSessionSave(): Promise<void> {
  await settingWrite;
  await sessionSaver.flush();
}

type DocTab = SyncTab & {
  largeFileMode: boolean;
  diskBytes?: number;
  notified?: boolean;
  pendingDraft?: { run: (id: string) => Promise<void> };
  editRevision: number;
  savedContent: string;
  decoding?: Pick<ReadFileResp, 'fingerprint' | 'hadErrors'>;
  savedDoc?: typeof blueEd.editor.state.doc;
  editorLoadedSource?: string;
  editorLoadedDoc?: typeof blueEd.editor.state.doc;
  currentDoc?: typeof blueEd.editor.state.doc;
  recoveredFromDraft?: boolean;
  autoTimer?: number;
  autoFailed?: boolean;
  fileBusy?: boolean;
  writing?: boolean;
  draftId?: string;
  draftQueue?: Promise<void>;
  /** 仅当前标签页使用的源码视图（复杂文档选择源码打开；不等于大文件模式，不关自动保存） */
  viewMode?: 'source' | 'rich';
  /** 复杂文档打开方式只询问一次：source / rich */
  complexChoice?: 'source' | 'rich';
  complexity?: DocumentComplexity;
  /** 后台静默恢复的历史标签，始终插在目标文件标签之前 */
  restoredFromHistory?: boolean;
  /** 复杂文档按建议/静默降级以源码打开时暂不渲染右侧分屏预览；用户主动点分屏或切回富文本即恢复 */
  deferSplitPreview?: boolean;
};
let tabs: DocTab[] = [];
let isClosingWindow = false;
let aiHandle: AiHandle | null = null;
let closingTab: DocTab | null = null;
let fileChanges = 0;
const draftWrites = new Set<Promise<void>>();
let activeTabId = '';
let sourceMode = false;
let splitOpen = false;
/** 每次激活意图的单调递增编号；新激活/新建/关闭或打开文档都会递增，作废尚未落地的旧等待任务 */
let activationSeq = 0;
/** 用户主动打开或切换页面的递增编号：用于区分外部读盘期间是用户换了页面还是系统关页切换 */
let userNavSeq = 0;
const isLargeFile = () => !!getActiveTab()?.largeFileMode;
const usesSource = (tab = getActiveTab()) => !!tab?.largeFileMode || sourceMode || tab?.viewMode === 'source';
const usesSplit = (tab = getActiveTab()) => !!tab && !tab.largeFileMode && !tab.deferSplitPreview && splitOpen;
let loadEpoch = 0;
const cache = new Map<string, { doc: PMNode; markdown: string; path: string | null; fingerprint: string | null; soft: boolean; revision: number }>();
let immersiveMode = false;
let focusMode = false;
let typewriterMode = false;
// 草稿防抖按标签独立计时，快速切标签不会互相顶掉未落盘的草稿
const draftTimers = new Map<string, { idle: number; deadline: number }>();
function showToast(msg: string): void {
  presentToast($('toast'), msg);
}

// ---------- 轻加载提示：读盘超过 300 ms 自动亮出；重文档挂载前亮出并让出一帧 ----------
let loadingTimed = 0;
let loadingHeld = 0;
function syncDocLoadingBar(): void {
  const bar = document.getElementById('doc-loading-bar');
  if (!bar) return;
  const hidden = loadingTimed + loadingHeld <= 0;
  bar.classList.toggle('hidden', hidden);
  bar.hidden = hidden;
}
/** 包住一次读盘：超过 300 ms 仍未完成才亮出提示，小文档零打扰 */
async function withDocLoadingDelay<T>(task: () => Promise<T>): Promise<T> {
  let timed = false;
  const timer = setTimeout(() => {
    timed = true;
    loadingTimed++;
    syncDocLoadingBar();
  }, DOC_LOADING_DELAY_MS);
  try {
    return await task();
  } finally {
    clearTimeout(timer);
    if (timed) {
      loadingTimed = Math.max(0, loadingTimed - 1);
      syncDocLoadingBar();
    }
  }
}
/** 让出两拍确保轻加载提示先真实画出来：rAF 之后再等一个宏任务再挂载；无 rAF 或测试桩不回调时安全降级 */
function waitForNextPaint(): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve();
    };
    let scheduled = false;
    if (typeof requestAnimationFrame === 'function') {
      try {
        const id = requestAnimationFrame(() => {
          if (settled) return;
          // 第一帧先让浏览器画出轻加载条，再用下一个宏任务执行同步解析挂载
          if (timer !== undefined) clearTimeout(timer);
          timer = setTimeout(finish, 0);
        });
        scheduled = typeof id === 'number' && id > 0;
      } catch {
        scheduled = false;
      }
    }
    if (scheduled && !settled) timer = setTimeout(finish, 50);
    else if (!settled) queueMicrotask(finish);
  });
}
function holdDocLoading(): () => void {
  loadingHeld++;
  syncDocLoadingBar();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    loadingHeld = Math.max(0, loadingHeld - 1);
    syncDocLoadingBar();
  };
}

// ---------- 结构极端复杂的文档：温和提示（只决定普通源码/富文本视图，绝不开启大文件模式） ----------
function tabComplexity(tab: DocTab): DocumentComplexity | undefined {
  if (tab.largeFileMode) return undefined;
  if (!tab.complexity) tab.complexity = inspectDocumentComplexity(tab.content);
  return tab.complexity;
}
function applyComplexityChoice(tab: DocTab, choice: 'source' | 'rich'): void {
  tab.complexChoice = choice;
  tab.viewMode = choice;
  // 复杂文档按建议选源码打开时暂不渲染右侧整篇分屏预览；主动点分屏或切回富文本后恢复
  tab.deferSplitPreview = choice === 'source';
}
function needsComplexPrompt(tab: DocTab): boolean {
  if (tab.largeFileMode || tab.complexChoice || usesSource(tab)) return false;
  return tabComplexity(tab)?.isComplex === true;
}
async function promptComplexityChoice(complexity: DocumentComplexity): Promise<'source' | 'rich'> {
  const choice = await showConfirmDialog({
    title: '这篇文档内容较复杂',
    message: `${complexity.reasons.join('；')}。\n\n直接以富文本打开可能略慢，建议先用纯源码模式打开，之后也可随时切回富文本。`,
    primaryText: '源码模式打开',
    secondaryText: '继续富文本打开',
    cancelText: '取消',
  });
  // 取消或点弹窗外区域按保守策略用源码打开，保证流程不卡死
  return choice === 'secondary' ? 'rich' : 'source';
}
const complexPrompting = new Map<string, Promise<'source' | 'rich'>>();
function chooseComplexityOnce(tab: DocTab): Promise<'source' | 'rich'> {
  let pending = complexPrompting.get(tab.id);
  if (!pending) {
    const complexity = tabComplexity(tab);
    pending = (complexity ? promptComplexityChoice(complexity) : Promise.resolve<'source'>('source'))
      .finally(() => complexPrompting.delete(tab.id));
    complexPrompting.set(tab.id, pending);
  }
  return pending;
}
function isHeavyContent(text: string, diskBytes = 0): boolean {
  return diskBytes >= HEAVY_DOC_BYTES || (text.length * 3 >= HEAVY_DOC_BYTES && utf8Bytes(text) >= HEAVY_DOC_BYTES);
}
function isHeavyRichMount(tab: DocTab, choice: 'source' | 'rich' | undefined = tab.complexChoice): boolean {
  if (tab.largeFileMode) return false;
  if (isHeavyContent(tab.content, tab.diskBytes)) return true;
  return choice === 'rich' && tabComplexity(tab)?.isComplex === true;
}

// ---------- 带外部文件的冷启动：后台静默恢复旧会话 ----------
type BackgroundCancelReason = 'closing' | 'restore-off';
interface BackgroundRestoreState {
  pending: boolean;
  cancel: (reason: BackgroundCancelReason) => void;
}
type ReadOutcomes = Map<string, ReadResult<unknown>['status']>;
interface BackgroundRestorePlan {
  previous: LastSession;
  externalOpened: boolean;
  startupOutcomes: ReadOutcomes;
  /** 后台恢复中已尝试读取的历史文件结果，退出前保存会话时据此保留尚未恢复的路径 */
  historyOutcomes: ReadOutcomes;
  /** 本次启动恢复期间用户手动关闭过的路径；取消退出后重启恢复时原样保留，避免已关历史页复活 */
  closedDuringBackground: string[];
}
let backgroundRestore: BackgroundRestoreState | null = null;
/** 用户在本次启动期间是否亲手切换过侧栏页签（包括不写入偏好的 Ctrl+Shift+F、命令面板等入口） */
let userChangedSidebarPane = false;
/** 用户在本次启动期间是否亲手打开或关闭过工作区文件夹：迟到或收尾时的后台旧目录与页签都不再覆盖 */
let workspaceUserManaged = false;
/** 退出被取消或窗口关闭失败时，按原计划重新接上被中断的后台恢复，避免会话保存器永久暂停 */
let backgroundPlan: BackgroundRestorePlan | null = null;
let backgroundInterruptedByExit = false;
/** 后台恢复时因超时/暂不可用/尚未读取而暂时没能打开的历史路径；合并会话时按原顺序保留 */
let pendingHistoryPaths: string[] = [];
let restoreOrderPaths: string[] = [];
/** 外部启动目标全部失败时临时创建的欢迎页；用户未操作且后台恢复成功时撤掉并激活旧活动稿 */
let startupWelcomeTab: DocTab | null = null;
/** 窗口在后台时 rAF 可能暂停，后台恢复的有界后备启动时间 */
const BACKGROUND_RESTORE_FALLBACK_MS = 120;

const BOOT_SIDEBAR_KEY = 'blue-editor:boot-sidebar';
const BOOT_IMMERSIVE_KEY = 'blue-editor:boot-immersive';

/** 同步写入首帧防闪缓存，供 public/boot.js 下次启动时在样式与主脚本生效前读取 */
function syncBootCache(): void {
  try {
    // 侧边栏以持久化设置为准：Ctrl+Shift+F 等临时展开不改设置，不会污染下次启动的首帧状态
    localStorage.setItem(BOOT_SIDEBAR_KEY, settings.sidebar !== false ? '1' : '0');
    localStorage.setItem(BOOT_IMMERSIVE_KEY, settings.launchImmersive === true ? '1' : '0');
  } catch {
    // 无痕或存储受限环境下跳过，首帧防闪失效但不影响启动
  }
}

/** 移除首帧防闪标记，交回真实界面状态控制 */
function clearBootClasses(): void {
  document.documentElement.classList.remove('boot-sidebar-hidden', 'boot-immersive');
}

function getActiveTab(): DocTab | null {
  return activeTabId ? tabs.find((t) => t.id === activeTabId) ?? null : null;
}

// ---------- 初始化编辑器 ----------
const getSoftLineBreaks = () => settings.softLineBreaks !== false;
const blueEd = createBlueEditor({
  getSoftLineBreaks,
  element: $('editor-mount'),
  scrollContainer: $('wysiwyg-scroll'),
  slashMenuEl: $('slash-menu'),
  tableBarEl: $('table-bar'),
  bubbleBarEl: $('bubble-bar'),
  getDocPath: () => getActiveTab()?.path || null,
  getTabId: () => activeTabId,
  onLargePaste: text => handleLargePaste(text),
  onLargeCandidate(markdown, before) {
    if (!isLargeDocument(markdown)) return false;
    const tab = getActiveTab(), revision = tab?.editRevision, epoch = loadEpoch;
    queueMicrotask(() => {
      if (!tab || tab !== getActiveTab() || tab.editRevision !== revision || epoch !== loadEpoch || usesSource() ||
          before !== blueEd.editor.state.doc || isComposing() || hasPendingHtml(tab) || isClosingWindow) return showToast('文档已变化，本次修改未执行，请重试');
      applyLargeEdit(tab, markdown);
    });
    return true;
  },
  canInsertImage: () => !isClosingWindow && !closingTab && !usesSource(),
  getAssetOptions: () => ({ assetDirMode: settings.assetDirMode ?? 'per-doc', assetDirName: settings.assetDirName || 'assets' }),
  onSharedAsset: invalidateAssetParent,
  isTypewriter: () => typewriterMode,
  isFocusMode: () => focusMode,
  onChange: () => {
    const tab = getActiveTab();
    if (!tab || usesSource(tab)) return;
    recordEdit(tab, false);
  },
  onSelectionChange: () => {},
  onOpenCard: (text) => openPublishDialog('card', text),
  onOpenLink: (href) => void handleOpenLink(href),
  onToast: message => showToast(errorText(message)),
});

const splitScroll = createSplitScroll(['wysiwyg-scroll', 'source-editor', 'split-source', 'split-preview'].map(id => $(id)), blueEd.cancelScroll);
let original: { doc: typeof blueEd.editor.state.doc; markdown: string } | undefined;

function recordLoadedSource(markdown: string) {
  const doc = blueEd.editor.state.doc;
  original = { doc, markdown };
  const tab = getActiveTab();
  if (!tab) return;
  tab.editorLoadedDoc = doc;
  tab.editorLoadedSource = markdown;
  if (markdown === tab.savedContent) tab.savedDoc = doc;
}

function loadRichText(markdown: string, scrollTop = 0, cached?: PMNode) {
  const ms = blueEd.setMarkdown(markdown, scrollTop, cached);
  loadEpoch++;
  recordLoadedSource(markdown);
  return ms;
}

// 撤销整篇替换时，编辑器会重建根节点，但会复用原有的段落。
let restoredSources = new WeakMap<typeof blueEd.editor.state.doc, NonNullable<typeof original>>();
function rememberSource(markdown: string): void {
  const doc = blueEd.editor.state.doc;
  if (doc.firstChild) restoredSources.set(doc.firstChild, { doc, markdown });
}
let serialized: ReturnType<typeof serializeWithLines> | undefined;
let serializedDoc: typeof blueEd.editor.state.doc | undefined;
function richSnapshot() {
  const doc = blueEd.editor.state.doc;
  if (doc !== serializedDoc) {
    serialized = serializeWithLines(blueEd.editor.getJSON());
    serializedDoc = doc;
  }
  return serialized!;
}

const panes = $('panes');
const richScroll = $('wysiwyg-scroll');
const primarySource = $<HTMLTextAreaElement>('source-editor');
const splitSource = $<HTMLTextAreaElement>('split-source');
const peekHost = $('immersive-peek-host');
const peekTrigger = $('btn-peek-chapter');
let lastSource: HTMLTextAreaElement | null = null;
function currentSource() {
  return usesSource() ? primarySource : usesSplit() && lastSource === splitSource ? splitSource : null;
}
/**
 * 取当前应该读取选区的源码框：
 * - 纯源码 / 左源码右预览：主源码框；
 * - 左富文本右源码：焦点在右源码框，或右源码框仍留有选区时取右源码框；
 * - 其余情况（包括左富文本正在编辑/选中）交给左侧富文本选区，避免分屏时读错另一侧。
 */
function selectionSource(): HTMLTextAreaElement | null {
  if (usesSource()) return primarySource;
  if (!usesSplit()) return null;
  if (document.activeElement === splitSource) return splitSource;
  const src = currentSource();
  return src === splitSource && src.selectionStart !== src.selectionEnd ? src : null;
}
function capturePlace() {
  const src = currentSource();
  const { doc, selection } = blueEd.editor.state;
  return { id: activeTabId, doc, selection, src, start: src?.selectionStart ?? 0 };
}
function lineStarts(text: string) {
  const starts = [0];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  return starts;
}
// 无标题时按段落查找。源码切回后按原行号匹配，重复的段落按出现顺序找。
function resolvePeekIndex(targets: PeekTarget[]) {
  const src = currentSource();
  let current = -1;
  if (src) {
    const pos = src.selectionDirection === 'backward' ? src.selectionStart : src.selectionEnd;
    const line = src.value.slice(0, pos).split('\n').length - 1;
    for (const t of targets) if (t.sourceLine <= line) current = t.index;
    return current;
  }
  const { doc, selection } = blueEd.editor.state;
  if (targets.some(t => t.headingPos == null)) {
    const lines = original?.doc === doc ? matchSourceBlocks(original.markdown, blueEd.editor.getJSON()) : richSnapshot().blockLines;
    const byLine = new Map(lines.map(b => [b.line, b.index]));
    const positions: number[] = [], candidates: number[] = [];
    doc.forEach((node, pos, index) => {
      positions.push(pos);
      if (node.type.name === targets[0].kind && node.textContent.trim()) candidates.push(index);
    });
    for (const t of targets) t.headingPos ??= positions[byLine.get(t.sourceLine) ?? candidates[t.index]];
  }
  for (const t of targets) if (t.headingPos != null && t.headingPos <= selection.head) current = t.index;
  return current;
}
function jumpPeek(target: PeekTarget) {
  const src = currentSource();
  if (!src) {
    if (target.headingPos != null) blueEd.scrollToPos(target.headingPos);
    return;
  }
  const pos = lineStarts(src.value)[target.sourceLine] ?? src.value.length;
  selectSourceRange(pos, pos, src);
}
const immersivePeek = createImmersivePeek({
  container: peekHost, trigger: peekTrigger, getMarkdown: getCurrentMarkdown,
  getHeadings: () => currentSource() ? [] : blueEd.getHeadings(),
  getCurrentTargetIndex: resolvePeekIndex, onJump: jumpPeek,
});
const togglePeek = () => {
  if (!isLargeFile() && !composing && !blueEd.editor.view.composing) immersivePeek.toggleQuickMenu();
};

// 舞台向两侧展开，排版容器保留侧栏占用的宽度。整栏只平移，不逐帧改变折行位置。
let slide: Animation | undefined;
function toggleImmersive(animate = true) {
  if (composing || blueEd.editor.view.composing) return;
  const place = capturePlace();
  const left = panes.getBoundingClientRect().left;
  slide?.cancel();
  blueEd.cancelScroll();
  const anchorY = () => place.src ? sourceMirror(place.src).offset(place.start) - place.src.scrollTop
    : blueEd.editor.view.coordsAtPos(place.selection.from).top;
  const y = isLargeFile() ? 0 : anchorY();
  immersiveMode = !immersiveMode;
  document.body.classList.toggle('immersive-mode', immersiveMode);
  $('sidebar').inert = immersiveMode;
  const label = immersiveMode ? '退出沉浸' : '沉浸';
  $('btn-immersive').querySelector('span')!.textContent = label;
  $('btn-immersive').setAttribute('aria-label', label);
  const correct = () => {
    if (isLargeFile() || place.id !== activeTabId || place.doc !== blueEd.editor.state.doc || currentSource() !== place.src) return;
    const delta = anchorY() - y;
    if (Math.abs(delta) > .01) (place.src ?? richScroll).scrollTop += delta;
  };
  correct();
  const dx = left - panes.getBoundingClientRect().left;
  syncStage();
  if (animate && dx && matchMedia('(prefers-reduced-motion: no-preference)').matches) {
    slide = panes.animate([{ transform: `translateX(${dx}px)` }, { transform: 'translateX(0)' }],
      { duration: 180, easing: 'cubic-bezier(.22, 1, .36, 1)' });
    slide.onfinish = () => { syncStage(); blueEd.refreshFloatingTools(); };
  } else blueEd.refreshFloatingTools();
  const scroll = place.src ?? richScroll;
  const top = scroll.scrollTop;
  requestAnimationFrame(() => { if (scroll.scrollTop === top) correct(); });
}
function setImmersiveWing(wing: 'mist' | 'desk', persist = true) {
  settings.immersiveWing = document.documentElement.dataset.immersiveWing = wing;
  document.querySelectorAll<HTMLElement>('[data-wing]').forEach(btn => {
    const active = btn.dataset.wing === wing;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
  syncStage();
  if (persist) {
    void bridge.settingsSet({ immersiveWing: wing });
    const name = wing === 'desk' ? '书案' : '晨雾';
    if (!immersiveMode) {
      showToast(`沉浸两翼已设为「${name}」，进入沉浸模式后生效`);
    } else if (!$('editor-stage').classList.contains('has-wings')) {
      const reason = settings.editorFullWidth
        ? '铺满全宽'
        : usesSplit()
          ? '双栏分屏'
          : '当前窗口较窄';
      showToast(`沉浸两翼已设为「${name}」（${reason}时自动收起两翼）`);
    }
  }
}
interface LayoutMetrics {
  source: boolean;
  width: number;
  hostWidth: number;
  panesTop: number;
  richWidth: number;
  editorDomWidth: number;
}
function syncStage() {
  const m = measureStage();
  applyStage(m);
}
function measureStage(): LayoutMetrics {
  const stage = $('editor-stage');
  const source = usesSource();
  const text = source ? primarySource : blueEd.editor.view.dom;
  const rect = text.getBoundingClientRect();
  const host = stage.getBoundingClientRect();
  const padding = source ? parseFloat(getComputedStyle(text).paddingLeft) : 0;
  const width = source ? primarySource.clientWidth - 2 * padding : rect.width;
  // 统一先读取全部布局尺寸，随后只写样式与类名，避免读写交替触发多次强制同步布局
  const panesTop = panes.offsetTop;
  const richWidth = richScroll.clientWidth;
  const editorDomWidth = blueEd.editor.view.dom.clientWidth;
  return { source, width, hostWidth: host.width, panesTop, richWidth, editorDomWidth };
}
function applyStage(m: LayoutMetrics) {
  const stage = $('editor-stage');
  peekHost.style.setProperty('--peek-top', `${m.panesTop}px`);
  // 紧凑/适中版心预留 1048px 舒展开口供宽表与长代码自然舒展；宽敞版心(如 1080px)按实际正文加左右呼吸边距，避免宽屏下两翼被误禁用
  const opening = m.width < 980 ? Math.max(1048, Math.ceil(m.width) + 96) : Math.ceil(m.width) + 48;
  const wingWidth = Math.floor((m.hostWidth - opening) / 2);
  stage.style.setProperty('--wing-opening', `${opening}px`);
  stage.classList.toggle('has-wings', !usesSplit() && !settings.editorFullWidth && wingWidth >= 32);
  // 只切换外层布局，宽块由 CSS 随正文和字体变化自动调整。
  const wide = !usesSplit() && !m.source && !settings.editorFullWidth && m.richWidth >= 880 && m.editorDomWidth < 980;
  panes.classList.toggle('wide-blocks', wide);
  blueEd.refreshFloatingTools();
  splitScroll.invalidate();
}
/** 立即同步刷新布局并返回结果，供宽度滑块、沉浸切换等需要当场测量的调用使用 */
function refreshLayout() {
  layoutQueued = false;
  applyStage(measureStage());
}
let layoutQueued = false;
/** 合并同一轮任务里的重复布局刷新（打开文档、切标签、尺寸观察者同一帧内多次触发） */
function queueLayoutRefresh(): void {
  if (layoutQueued) return;
  layoutQueued = true;
  queueMicrotask(() => {
    if (layoutQueued) refreshLayout();
  });
}
let splitResizer: ReturnType<typeof attachSplitResizer>;
function bindStage() {
  splitResizer = attachSplitResizer({
    container: panes, resizer: $('split-resizer'), minRatio: .28, maxRatio: .72, initialRatio: settings.splitRatio ?? .5,
    onCommit(ratio) {
      settings.splitRatio = ratio;
      void bridge.settingsSet({ splitRatio: ratio });
      refreshLayout();
    },
  });
  const resize = new ResizeObserver(() => queueLayoutRefresh());
  for (const el of [panes, $('editor-stage'), $('primary-pane'), $('external-change-banner')]) resize.observe(el);
  window.addEventListener('resize', () => queueLayoutRefresh());
  document.fonts?.addEventListener('loadingdone', blueEd.refreshFloatingTools);
  const appearance = new MutationObserver(() => {
    blueEd.refreshFloatingTools();
    scheduleDiagramThemeRead();
  });
  appearance.observe(document.documentElement, { attributes: true, attributeFilter: ['data-skin', 'style'] });
  appearance.observe(document.head, { childList: true, subtree: true, characterData: true });
  const scheme = window.matchMedia?.('(prefers-color-scheme: dark)');
  if (scheme?.addEventListener) scheme.addEventListener('change', scheduleDiagramThemeRead);
  else scheme?.addListener(scheduleDiagramThemeRead);
  window.addEventListener('focus', checkDiagramDate);
  for (const pane of [richScroll, $('split-preview')]) {
    pane.addEventListener('blue-diagram-layout', splitScroll.invalidate);
  }
  window.addEventListener('pagehide', event => {
    if (event.persisted) return;
    resetSplit();
    appearance.disconnect();
    if (scheme?.removeEventListener) scheme.removeEventListener('change', scheduleDiagramThemeRead);
    else scheme?.removeListener(scheduleDiagramThemeRead);
    window.removeEventListener('focus', checkDiagramDate);
  });
  richScroll.addEventListener('focusin', () => { lastSource = null; });
  for (const src of [primarySource, splitSource]) {
    src.addEventListener('focus', () => { lastSource = src; });
  }
  // 沉浸模式下滚动时显现滚动条，停滚 900ms 后自动安静隐去
  for (const scroller of [richScroll, primarySource, splitSource, $('split-preview')]) {
    let hideTimer = 0;
    const markScrolling = () => {
      if (!immersiveMode) return;
      scroller.classList.add('is-scrolling');
      window.clearTimeout(hideTimer);
      hideTimer = window.setTimeout(() => scroller.classList.remove('is-scrolling'), 900);
    };
    scroller.addEventListener('scroll', markScrolling, { passive: true });
    scroller.addEventListener('wheel', markScrolling, { passive: true });
  }
}

// 弹窗模块只拿到 getter / 动作，不反向依赖本文件
initPublishDialog({
  isLargeFile, prepare: prepareDocument,
  getSoftLineBreaks,
  getMarkdown: committedMarkdown,
  getActiveTab: () => getActiveTab() ?? { title: '未命名.md', path: null },
  getSelectionText: () => {
    const src = selectionSource();
    if (src) return src.value.slice(src.selectionStart, src.selectionEnd);
    const { from, to, empty } = blueEd.editor.state.selection;
    return empty ? '' : blueEd.editor.state.doc.textBetween(from, to, '\n');
  },
  getEditorText: () => usesSource() ? sourcePlainText(getCurrentMarkdown()) : blueEd.editor.getText(),
  getEditorJson: () => blueEd.editor.getJSON(),
  getEditorDom: () => blueEd.editor.view.dom as HTMLElement,
  isSourceMode: usesSource,
  getFallbackSkin: () => settings.skin,
  showToast,
  highlighter: lowlight,
});

initHistoryDialog({
  isLargeFile, prepare: prepareDocument,
  getActiveTab: () => getActiveTab(),
  getMarkdown: committedMarkdown,
  onRestored: (content, tabId, docPath) => {
    const tab = getActiveTab();
    if (isClosingWindow || !tab || tab.id !== tabId || tab.path !== docPath) throw new Error('当前文档已切换');
    cache.delete(tab.id);
    if (isLargeDocument(content)) return applyLargeEdit(tab, content);
    const revision = tab.editRevision;
    resetSplit();
    if (usesSource()) {
      primarySource.focus();
      primarySource.select();
      try {
        document.execCommand?.('insertText', false, content);
      } catch { /* 部分浏览器不允许脚本插入文字，改用直接赋值。 */ }
      writeSource(primarySource, content);
    } else {
      rememberSource(getCurrentMarkdown());
      blueEd.replaceMarkdownUndoable(content);
      recordLoadedSource(content);
      rememberSource(content);
      blueEd.editor.view.focus();
    }
    // 原生插入可能没有触发输入事件，避免漏记或重复计数。
    if (revision === tab.editRevision) tab.editRevision++;
    tab.content = content;
    tab.autoFailed = false;
    reconcileEdit(tab, true);
    renderTabBar();
    syncSplitPane();
    refreshWordsAndOutline();
    resetFindHits();
  },
  showToast,
  showConfirmDialog,
});

initUpdateDialog({
  withSavedDocuments: install => prepareExit(install),
  getSettings: () => settings,
  setSettings: (patch) => Object.assign(settings, patch),
  showToast,
});

initHelpDialog({
  showToast, toggleImmersive, togglePeek,
  toggleSourceMode,
  toggleSplitPane,
  openFindBar,
  setFocusMode,
  isFocusMode: () => focusMode,
  setTypewriterMode,
  isTypewriterMode: () => typewriterMode,
  stepEditorFontSize,
  runCnTypography,
  toggleSidebar,
  toggleEditorFullWidth,
  openPublishDialog,
  openSettingsDialog,
  createTab: () => createUserTab({ title: '未命名.md', content: '' }),
  switchSidebarPane,
  openCmdPalette,
  openHistoryDialog,
  openUpdateDialog,
});

initSkinEngine({ getSettings: () => settings, showToast } satisfies SkinEngineDeps);

initExternalSync({
  getTabs: () => tabs,
  getActiveTab,
  getActiveTabId: () => activeTabId,
  renderTabBar,
  getCurrentMarkdown: draftMarkdown,
  getScrollTop: () => (usesSource() ? primarySource : richScroll).scrollTop,
  applyDiskVersion,
  onExternalInvalidated: tab => { cache.delete(tab.id); },
  isLargeFile: tab => !!(tab as DocTab).largeFileMode,
  canReload: tab => !isClosingWindow && !(tab as DocTab).writing && (tab !== getActiveTab() || !isComposing()),
  confirmDiscard: async () => (await showConfirmDialog({ title: '放弃当前修改？', message: '大文件不会自动备份。要保留修改，请取消并另存为新文件。', primaryText: '放弃修改并加载', cancelText: '取消', danger: true })) === 'primary',
  showToast,
  saveActiveTab: () => saveActiveTab(false),
} satisfies ExternalSyncDeps);

initFileTree({
  onTabRemoved: tab => releaseTab(tab as DocTab),
  pauseFileChanges,
  clearTabDraft,
  onSessionChange,
  getTabs: () => tabs,
  getActiveTab,
  getActiveTabId: () => activeTabId,
  activateTabFresh: (id) => {
    userNavSeq++;
    isolateEditorDuringSwitch();
    activateTab(id, { skipSync: true });
  },
  createTab: () => createUserTab({ title: '未命名.md', content: '' }),
  renderTabBar,
  refreshExternalBanner,
  openFileByPath,
  toggleSidebar,
  switchSidebarPane,
  showToast,
  showConfirmDialog,
  retainWatch,
  releaseWatch,
  revealSearchHit: (term, line) => revealSearchHit(term, line, usesSource() ? getCurrentMarkdown() : getActiveTab()?.content ?? ''),
  onUserWorkspaceChange: () => { workspaceUserManaged = true; },
} satisfies FileTreeDeps);

initFindAndCmd({
  getActiveSourceInput: currentSource,
  getActiveTabId: () => activeTabId,
  toggleImmersive, togglePeek, setImmersiveWing,
  resetSplitRatio: () => splitResizer.reset(true),
  isSourceMode: usesSource, isLargeFile, prepare: prepareDocument,
  revision: () => getActiveTab()?.editRevision,
  getEditorHost: () => usesSource() ? {
    ...blueEd,
    getHeadings: sourceHeadings,
    scrollToPos: (pos: number) => selectSourceRange(pos, pos),
  } : blueEd,
  getSettings: () => settings,
  showToast,
  toggleSidebar,
  switchSidebarPane,
  toggleSplitPane,
  toggleSourceMode,
  setFocusMode,
  isFocusMode: () => focusMode,
  setTypewriterMode,
  isTypewriterMode: () => typewriterMode,
  stepEditorFontSize,
  resetEditorFontSize,
  toggleEditorFullWidth,
  resetSidebarAndEditorWidths,
  runCnTypography,
  copySelectionAsMarkdown,
  openFileByPath,
} satisfies FindCmdDeps);

initSettingsDialog({
  isLargeFile,
  onSoftLineBreaksChange,
  onAutoSaveChange: () => tabs.forEach(scheduleAuto),
  setImmersiveWing,
  onRestoreSessionChange,
  onLaunchImmersiveChange: (on) => {
    settings.launchImmersive = on;
    syncBootCache();
    clearBootClasses();
    settingWrite = settingWrite.then(() => bridge.settingsSet({ launchImmersive: on }))
      .catch(() => showToast('没能保存设置，请重试'));
    showToast(on ? '下次启动将默认进入沉浸模式' : '已关闭启动时默认进入沉浸模式');
  },
  onCloseLastTabExitsChange: (on) => {
    settings.closeLastTabExits = on;
    settingWrite = settingWrite.then(() => bridge.settingsSet({ closeLastTabExits: on }))
      .catch(() => showToast('没能保存设置，请重试'));
    showToast(on ? '关闭最后一个标签页时将直接退出应用' : '关闭最后一个标签页后会新建空白文档');
  },
  getSettings: () => settings,
  showToast,
  getEditorFontSize: () => editorFontSize,
  applyEditorFontSize,
  resetEditorFontSize,
  formatFontSizeLabel,
  getEditorLineHeight: () => editorLineHeight,
  applyEditorLineHeight,
  getEditorWidth: () => editorWidth,
  applyEditorWidth,
  getDefaultEditorWidth: () => DEFAULT_EDITOR_WIDTH,
} satisfies SettingsDialogDeps);

// ---------- 平台标识与无边框桌面窗口控制 ----------
function applyPlatformClasses(): void {
  const root = document.documentElement;
  if (isTauri()) root.classList.add('is-tauri');
  if (isMac()) root.classList.add('platform-macos');
  else if (isWindows()) root.classList.add('platform-windows');
}

async function refreshWindowMaximizeBtn(): Promise<void> {
  const btn = document.getElementById('win-max');
  if (!btn || !isTauri()) return;
  const maxed = await bridge.windowIsMaximized();
  btn.innerHTML = iconSvg(maxed ? 'winRestore' : 'winMax', 12);
  const label = maxed ? '向下还原' : '最大化';
  btn.title = label;
  btn.setAttribute('aria-label', label);
}

function bindWindowControls(): void {
  const minBtn = document.getElementById('win-min');
  const maxBtn = document.getElementById('win-max');
  const closeBtn = document.getElementById('win-close');
  minBtn?.addEventListener('click', () => void bridge.windowMinimize());
  maxBtn?.addEventListener('click', async () => {
    await bridge.windowToggleMaximize();
    void refreshWindowMaximizeBtn();
  });
  closeBtn?.addEventListener('click', () => void bridge.windowClose());

  // Tauri 自带 drag.js 会在双击 data-tauri-drag-region 时调用 internal_toggle_maximize，
  // 这里只在未触发原生双击最大化时兜底，防止同一动作连续翻转两次
  let lastNativeDragDblAt = 0;
  const topbar = $('topbar');
  topbar.addEventListener(
    'mousedown',
    (e) => {
      if (!isTauri() || e.button !== 0 || e.detail !== 2) return;
      const target = e.target as HTMLElement | null;
      const attr = target?.getAttribute('data-tauri-drag-region');
      if (attr !== null && attr !== undefined && attr !== 'false') {
        lastNativeDragDblAt = Date.now();
      }
    },
    true
  );
  topbar.addEventListener('dblclick', async (e) => {
    if (!isTauri()) return;
    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (target.closest('button, a, input, select, .tab-item, .win-controls, [role="tab"]')) return;
    if (
      target === topbar ||
      target.classList.contains('topbar-drag') ||
      target.classList.contains('topbar-left') ||
      target.classList.contains('topbar-right') ||
      target.id === 'tabbar'
    ) {
      if (Date.now() - lastNativeDragDblAt < 500) {
        window.setTimeout(() => void refreshWindowMaximizeBtn(), 50);
        return;
      }
      await bridge.windowToggleMaximize();
      void refreshWindowMaximizeBtn();
    }
  });

  if (isTauri()) {
    void refreshWindowMaximizeBtn();
    let resizeTimer: number | undefined;
    void bridge.onWindowResized(() => {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => void refreshWindowMaximizeBtn(), 40);
    });
  }
}

// ---------- 专注模式与打字退隐 ----------
let typingFadeTimer: number | null = null;
let lastTypingPointer: { x: number; y: number } | null = null;

function clearTypingState(): void {
  if (typingFadeTimer !== null) {
    window.clearTimeout(typingFadeTimer);
    typingFadeTimer = null;
  }
  lastTypingPointer = null;
  document.body.classList.remove('is-typing');
}

function markTypingActivity(): void {
  if (!focusMode) return;
  document.body.classList.add('is-typing');
  lastTypingPointer = null;
  if (typingFadeTimer !== null) window.clearTimeout(typingFadeTimer);
  typingFadeTimer = window.setTimeout(() => {
    typingFadeTimer = null;
    document.body.classList.remove('is-typing');
  }, 1800);
}

function setFocusMode(on: boolean): void {
  focusMode = on;
  document.body.classList.toggle('focus-mode', on);
  if (!on) clearTypingState();
  settings.focusMode = on;
  $('btn-focus').setAttribute('aria-checked', String(on));
  blueEd.refreshFocusBlock();
  void bridge.settingsSet({ focusMode: on });
}

let pendingLineBreakRefresh = false;
function applyLineBreakDisplay() {
  const on = getSoftLineBreaks();
  syncSoftLineBreaksControls(on);
  pendingLineBreakRefresh = composing || blueEd.editor.view.composing;
  if (pendingLineBreakRefresh || isLargeFile()) return;
  if (activeTabId && (!prepareDocument() || isLargeFile())) return;
  const place = capturePlace();
  const scroll = place.src ?? richScroll;
  const top = scroll.scrollTop;
  const anchorY = () => place.src ? sourceMirror(place.src).offset(place.start) - place.src.scrollTop
    : blueEd.editor.view.coordsAtPos(place.selection.head).top;
  const y = place.id && scroll.clientHeight ? anchorY() : null;
  refreshLineBreakDisplay(blueEd.editor, on);
  if (usesSplit()) syncSplitPane();
  refreshPublishLineBreaks(on);
  if (y === null) return;
  requestAnimationFrame(() => {
    if (place.id !== activeTabId || place.doc !== blueEd.editor.state.doc || currentSource() !== place.src || on !== getSoftLineBreaks()) return;
    if (scroll.scrollTop === top) scroll.scrollTop += anchorY() - y;
    blueEd.refreshFloatingTools();
  });
}

function onSoftLineBreaksChange(on: boolean) {
  if (on === getSoftLineBreaks()) return;
  cache.clear();
  settings.softLineBreaks = on;
  applyLineBreakDisplay();
  if (wasSettingsLoadFailed()) return showToast('设置读取失败，这次调整只在当前窗口生效');
  settingWrite = settingWrite.then(() => bridge.settingsSet({ softLineBreaks: on }))
    .catch(() => showToast('没能保存换行偏好，重启后可能恢复'));
}

function setTypewriterMode(on: boolean): void {
  typewriterMode = on;
  document.body.classList.toggle('typewriter-mode', on);
  settings.typewriterMode = on;
  $('btn-typewriter').setAttribute('aria-checked', String(on));
  blueEd.refreshFocusBlock();
  void bridge.settingsSet({ typewriterMode: on });
}

// ---------- 编辑区字号缩放（Ctrl+滚轮 / Ctrl+=/-/0，仅缩放文档内容不动外壳） ----------
const DEFAULT_EDITOR_FONT_SIZE = 15.5;
const MIN_EDITOR_FONT_SIZE = 11;
const MAX_EDITOR_FONT_SIZE = 32;
const EDITOR_FONT_STEP = 1;
const WHEEL_ZOOM_THRESHOLD = 36;
const DEFAULT_EDITOR_LINE_HEIGHT = 1.82;

let editorFontSize = DEFAULT_EDITOR_FONT_SIZE;
let editorLineHeight = DEFAULT_EDITOR_LINE_HEIGHT;
let fontSizeSaveTimer: number | null = null;
let lineHeightSaveTimer: number | null = null;
let wheelZoomAccum = 0;

function flushEditorLineHeightSave(): void {
  if (lineHeightSaveTimer !== null) {
    window.clearTimeout(lineHeightSaveTimer);
    lineHeightSaveTimer = null;
    void bridge.settingsSet({ editorLineHeight });
  }
}

function applyEditorLineHeight(
  lh: number,
  opts: { persist?: boolean; toast?: boolean } = {}
): void {
  const { persist = true, toast = false } = opts;
  const safe = Number.isFinite(lh) ? lh : DEFAULT_EDITOR_LINE_HEIGHT;
  const clamped = Math.round(Math.min(2.6, Math.max(1.2, safe)) * 100) / 100;
  editorLineHeight = clamped;
  settings.editorLineHeight = clamped;
  document.documentElement.style.setProperty('--editor-line-height', String(clamped));

  document.querySelectorAll<HTMLElement>('#width-popover [data-line-height]').forEach((btn) => {
    btn.classList.toggle('active', Math.abs(Number(btn.dataset.lineHeight) - clamped) < 0.005);
  });
  document.querySelectorAll<HTMLElement>('[data-set-lh]').forEach((btn) => {
    btn.classList.toggle('active', Math.abs(Number(btn.dataset.setLh) - clamped) < 0.005);
  });

  if (persist) {
    if (lineHeightSaveTimer !== null) window.clearTimeout(lineHeightSaveTimer);
    lineHeightSaveTimer = window.setTimeout(() => {
      lineHeightSaveTimer = null;
      void bridge.settingsSet({ editorLineHeight: clamped });
    }, 150);
  }
  if (toast) {
    showToast(`正文行距已调整为 ${clamped}`);
  }
}

function clampEditorFontSize(size: number): number {
  const safe = Number.isFinite(size) ? size : DEFAULT_EDITOR_FONT_SIZE;
  const clamped = Math.min(MAX_EDITOR_FONT_SIZE, Math.max(MIN_EDITOR_FONT_SIZE, safe));
  return Math.round(clamped * 10) / 10;
}

function formatFontSizeLabel(size: number): string {
  return Number.isInteger(size) ? String(size) : size.toFixed(1);
}

function flushEditorFontSizeSave(): void {
  if (fontSizeSaveTimer !== null) {
    window.clearTimeout(fontSizeSaveTimer);
    fontSizeSaveTimer = null;
    void bridge.settingsSet({ editorFontSize });
  }
}

function applyEditorFontSize(
  size: number,
  opts: { persist?: boolean; toast?: boolean; isReset?: boolean } = {}
): void {
  const { persist = true, toast = true, isReset = false } = opts;
  const next = clampEditorFontSize(size);
  const changed = next !== editorFontSize;
  editorFontSize = next;
  document.documentElement.style.setProperty('--editor-font-size', `${next}px`);
  settings.editorFontSize = next;
  const range = document.getElementById('set-font-size') as HTMLInputElement | null;
  if (range) range.value = String(next);
  const labelText = formatFontSizeLabel(next);
  const labelEl = document.getElementById('set-font-size-val');
  if (labelEl) labelEl.textContent = labelText;
  const popFontVal = document.getElementById('pop-font-val');
  if (popFontVal) popFontVal.textContent = labelText;

  if (persist && changed) {
    if (fontSizeSaveTimer !== null) window.clearTimeout(fontSizeSaveTimer);
    fontSizeSaveTimer = window.setTimeout(() => {
      fontSizeSaveTimer = null;
      void bridge.settingsSet({ editorFontSize: next });
    }, 300);
  }

  if (toast) {
    if (isReset) {
      showToast(`正文字号已恢复默认（${labelText}）`);
    } else {
      const pct = Math.round((next / DEFAULT_EDITOR_FONT_SIZE) * 100);
      const edge = !changed
        ? next >= MAX_EDITOR_FONT_SIZE
          ? ' · 已最大'
          : next <= MIN_EDITOR_FONT_SIZE
            ? ' · 已最小'
            : ''
        : '';
      showToast(`正文字号：${labelText}（${pct}%${edge}）`);
    }
  }
}

function stepEditorFontSize(deltaSteps: number): void {
  if (!deltaSteps) return;
  applyEditorFontSize(editorFontSize + deltaSteps * EDITOR_FONT_STEP);
}

function resetEditorFontSize(): void {
  applyEditorFontSize(DEFAULT_EDITOR_FONT_SIZE, { persist: true, toast: true, isReset: true });
}

// ---------- 侧栏宽度与正文版心宽度（拖拽 / 设置中心 / 全宽模式） ----------
const DEFAULT_EDITOR_WIDTH = 780;
const MIN_EDITOR_WIDTH = 560;
const MAX_EDITOR_WIDTH = 1600;

let sidebarWidth = DEFAULT_SIDEBAR_WIDTH;
let editorWidth = DEFAULT_EDITOR_WIDTH;

function applySidebarWidth(px: number, persist = true): void {
  const next = clampSidebarPreference(px);
  sidebarWidth = next;
  settings.sidebarWidth = next;
  document.documentElement.style.setProperty('--sidebar-width', `${next}px`);
  if (persist) void bridge.settingsSet({ sidebarWidth: next });
}

function applyEditorWidth(
  px: number,
  opts: { persist?: boolean; fullWidth?: boolean } = {}
): void {
  const { persist = true, fullWidth = document.body.classList.contains('editor-full-width') } = opts;
  const safe = Number.isFinite(px) ? px : DEFAULT_EDITOR_WIDTH;
  const next = Math.round(Math.min(MAX_EDITOR_WIDTH, Math.max(MIN_EDITOR_WIDTH, safe)));
  editorWidth = next;
  settings.editorMaxWidth = settings.editorWidth = next;
  settings.editorFullWidth = fullWidth;
  document.documentElement.style.setProperty('--editor-max-width', `${next}px`);
  document.body.classList.toggle('editor-full-width', fullWidth);

  const range = document.getElementById('set-editor-width') as HTMLInputElement | null;
  if (range) {
    range.value = String(next);
    range.disabled = fullWidth;
  }
  const preset = document.querySelector<HTMLElement>(`.width-preset[data-width-preset="${next}"]`);
  const label = fullWidth ? '全宽' : preset?.textContent.trim() || '自定义';
  $('set-editor-width-val').textContent = $('pop-editor-width-val').textContent = label;
  $('pop-full-width').setAttribute('aria-pressed', String(fullWidth));
  const box = document.getElementById('set-editor-full-width') as HTMLInputElement | null;
  if (box) box.checked = fullWidth;

  $<HTMLInputElement>('pop-editor-width').value = String(next);
  document.querySelectorAll<HTMLElement>('.width-preset[data-width-preset]').forEach((btn) => {
    const active = !fullWidth && btn === preset;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });

  refreshLayout();
  if (persist) void bridge.settingsSet({ editorWidth: next, editorMaxWidth: next, editorFullWidth: fullWidth });
}

function toggleEditorFullWidth(force?: boolean): void {
  const next = force !== undefined ? force : !document.body.classList.contains('editor-full-width');
  applyEditorWidth(editorWidth, { fullWidth: next });
  showToast(next ? '正文已铺满全宽' : '已恢复原来的版心');
}

function resetSidebarAndEditorWidths(): void {
  applySidebarWidth(DEFAULT_SIDEBAR_WIDTH);
  applyEditorWidth(DEFAULT_EDITOR_WIDTH, { fullWidth: false });
  showToast('侧栏与正文宽度已恢复默认');
}

function bindWidthResizers(): void {
  const sidebarHandle = $('sidebar-resizer');
  sidebarHandle.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startX = e.clientX;
    const startW = $('sidebar').getBoundingClientRect().width;
    const saved = sidebarWidth;
    let moved = false;
    let settled = false;
    document.body.classList.add('is-resizing-col');
    sidebarHandle.classList.add('dragging');

    const onMove = (ev: MouseEvent) => {
      // 忽略 2px 内微抖动，避免双击重置前误触发拖拽持久化
      if (!moved && Math.abs(ev.clientX - startX) < 2) return;
      moved = true;
      applySidebarWidth(sidebarDragPreference(saved, startW, ev.clientX - startX, window.innerWidth), false);
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', finish);
      window.removeEventListener('blur', finish);
      document.body.classList.remove('is-resizing-col');
      sidebarHandle.classList.remove('dragging');
      if (moved && sidebarWidth !== saved) void bridge.settingsSet({ sidebarWidth });
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', finish);
    window.addEventListener('blur', finish);
  });
  sidebarHandle.addEventListener('dblclick', () => {
    applySidebarWidth(DEFAULT_SIDEBAR_WIDTH);
    showToast('侧栏已恢复默认宽度');
  });
}

/** 状态栏版面排版三合一浮层：版心宽幅、字号、行距 */
function bindWidthPopover(): void {
  const btn = $('btn-width-popover');
  const pop = $('width-popover');
  const setOpen = (open: boolean) => {
    pop.classList.toggle('hidden', !open);
    btn.setAttribute('aria-expanded', String(open));
  };

  btn.addEventListener('click', () => setOpen(pop.classList.contains('hidden')));

  $('pop-full-width').addEventListener('click', () => toggleEditorFullWidth());
  pop.querySelectorAll<HTMLElement>('[data-width-preset]').forEach((presetBtn) => {
    presetBtn.addEventListener('click', () => {
      applyEditorWidth(Number(presetBtn.dataset.widthPreset), { fullWidth: false });
    });
  });

  const range = $<HTMLInputElement>('pop-editor-width');
  range.addEventListener('input', () => {
    // 全宽模式下拖动滑块也要立即退出全宽，实时预览目标宽度
    applyEditorWidth(Number(range.value), { persist: false, fullWidth: false });
  });
  range.addEventListener('change', () => {
    applyEditorWidth(Number(range.value), { fullWidth: false });
  });

  $('pop-font-dec').addEventListener('click', () => stepEditorFontSize(-1));
  $('pop-font-inc').addEventListener('click', () => stepEditorFontSize(1));
  $('pop-font-reset').addEventListener('click', resetEditorFontSize);

  pop.querySelectorAll<HTMLElement>('[data-line-height]').forEach((lhBtn) => {
    lhBtn.addEventListener('click', () => {
      applyEditorLineHeight(Number(lhBtn.dataset.lineHeight), { persist: true, toast: false });
    });
  });

  document.addEventListener('click', (e) => {
    if (pop.classList.contains('hidden')) return;
    const target = e.target as Node;
    if (!pop.contains(target) && !btn.contains(target)) setOpen(false);
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !e.isComposing && !document.querySelector('dialog[open]') && !pop.classList.contains('hidden')) {
      setOpen(false);
      btn.focus({ preventScroll: true });
      e.preventDefault();
    }
  });
}

function toggleSidebar(force?: boolean, persist = true): void {
  const sb = $('sidebar');
  if (immersiveMode) toggleImmersive();
  const next = force !== undefined ? force : sb.classList.contains('hidden');
  sb.classList.toggle('hidden', !next);
  document.documentElement.classList.remove('boot-sidebar-hidden');
  $('btn-sidebar').classList.toggle('active', next);
  refreshLayout();
  if (persist) {
    settings.sidebar = next;
    void bridge.settingsSet({ sidebar: next });
  }
  syncBootCache();
}

/** 当前展示的侧栏页签：由 switchSidebarPane 维护，用于单文件打开时判断是否停在「文件」页 */
let currentSidebarPane: SidebarPane = 'files';
/** byUser 标记用户亲手切页（即使 persist 为 false），用于区分系统自动切页与用户主动切页 */
type SidebarSwitchOptions = SidebarOptions & { byUser?: boolean };

function switchSidebarPane(pane: SidebarPane, opts: SidebarSwitchOptions = {}): void {
  const { persist = false, autoFocus = true, byUser = false } = opts;
  currentSidebarPane = pane;
  if (byUser || persist === true) userChangedSidebarPane = true;
  if (persist === true) {
    settings.sidebarPane = pane;
    void bridge.settingsSet({ sidebarPane: pane });
  }
  document.querySelectorAll('.stab').forEach((btn) => {
    const active = (btn as HTMLElement).dataset.pane === pane;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
    (btn as HTMLElement).tabIndex = active ? 0 : -1;
  });
  $('pane-files').classList.toggle('hidden', pane !== 'files');
  $('pane-outline').classList.toggle('hidden', pane !== 'outline');
  $('pane-search').classList.toggle('hidden', pane !== 'search');
  if (pane === 'outline') renderOutline();
  if (pane === 'search' && autoFocus) $<HTMLInputElement>('ws-search-input').focus();
}

/**
 * 无目录打开单文件时的轻量引导：若侧栏正停在「文件」页，就临时改看「大纲」。
 * 不写入用户偏好，不改变侧栏显隐、沉浸态与首帧缓存；原本在「搜索」或已手动切走时不打扰。
 * 后台恢复期间或恢复收尾加载历史/草稿时，只要用户主动切过页签，就绝不再自动切回「大纲」。
 */
function preferOutlineForSingleFile(opts: { fromRestore?: boolean } = {}): void {
  if (hasWorkspaceDir() || currentSidebarPane !== 'files') return;
  if (userChangedSidebarPane && (opts.fromRestore || backgroundRestore?.pending || restoringDrafts)) return;
  switchSidebarPane('outline', { persist: false, autoFocus: false });
}

// ---------- 标签页管理 ----------
function getCurrentMarkdown(): string {
  if (usesSource()) return primarySource.value;
  if (pendingSplit?.side === 1 || rightOnly) return splitSource.value;
  if (original?.doc === blueEd.editor.state.doc) return original.markdown;
  return richSnapshot().markdown;
}

function hasDecodingErrors(tab: DocTab): boolean {
  return !!tab.decoding?.hadErrors && (tab.decoding.fingerprint ?? null) === tab.diskFingerprint;
}

function hasPendingHtml(tab: DocTab): boolean {
  return tab.id === activeTabId && blueEd.hasPendingRawHtmlEdit();
}

function commitHtml(): boolean {
  if (blueEd.commitPendingRawHtmlEdits()) return true;
  showToast('HTML 块已变化，请核对正文后重试');
  return false;
}

// 发布、导出和版本对比都需要先把表单内容写回正文。
function isComposing() { return composing || blueEd.editor.view.composing; }
function prepareDocument(): boolean {
  if (isComposing()) { showToast('请先完成输入'); return false; }
  if (rightOnly) { showToast('预览失败，请先切到源码再操作'); return false; }
  if (!commitHtml() || !flushSplit()) return false;
  const tab = getActiveTab();
  if (tab && !usesSource(tab) && !usesSplit(tab) && tab.dirty) syncActiveTabContent();
  return true;
}
function committedMarkdown(): string {
  if (!prepareDocument()) throw new Error('请先完成当前编辑');
  return getCurrentMarkdown();
}

// 草稿和外部重载前的备份要包含正在输入的 HTML，不能提前关闭表单。
function draftMarkdown(): string {
  if (usesSource() || pendingSplit?.side === 1 || !blueEd.hasPendingRawHtmlEdit()) return getCurrentMarkdown();
  const { state, view } = blueEd.editor;
  const copy = state.tr;
  state.doc.descendants((node, pos) => {
    if (node.type.name !== 'rawHtmlBlock') return;
    const block = view.nodeDOM(pos);
    if (!(block instanceof HTMLElement) || !block.classList.contains('is-editing')) return;
    const input = block.querySelector<HTMLTextAreaElement>(':scope > .raw-html-editor > textarea.raw-html-source');
    if (input) copy.setNodeMarkup(pos, undefined, { ...node.attrs, raw: input.value });
  });
  return editorJsonToMarkdown(copy.doc.toJSON());
}

function syncActiveTabContent(): void {
  const active = getActiveTab();
  if (!active || !flushSplit()) return;
  const content = getCurrentMarkdown();
  if (!active.largeFileMode && !hasPendingHtml(active) && isLargeDocument(content, active.diskBytes)) enterLarge(active, content, usesSource(active) ? primarySource : undefined);
  if (!usesSource(active) && !active.savedDoc && active.dirty && content === active.savedContent && !hasPendingHtml(active)) {
    active.content = content;
    reconcileEdit(active, true);
    renderTabBar();
  }
  active.currentDoc = usesSource() || rightOnly ? undefined : blueEd.editor.state.doc;
  syncTabSnapshot(tabs, activeTabId, () => ({ content, scrollTop: (usesSource() ? primarySource : richScroll).scrollTop }));
}

function renderTabBar(): void {
  const bar = $('tabbar');
  bar.innerHTML = '';
  for (const tab of tabs) {
    const item = document.createElement('div');
    item.className = `tab-item${tab.id === activeTabId ? ' active' : ''}`;
    item.setAttribute('role', 'tab');
    item.setAttribute('aria-selected', String(tab.id === activeTabId));
    item.title = tab.path || tab.title;

    const titleSpan = document.createElement('span');
    titleSpan.className = 'tab-title';
    titleSpan.textContent = tab.title;
    item.appendChild(titleSpan);

    // 未保存指示统一覆盖「用户改过」与「磁盘文件已消失」两种待处理状态
    if (tab.dirty || tab.missingOnDisk) {
      const dot = document.createElement('span');
      dot.className = 'tab-dirty';
      item.appendChild(dot);
    }

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'tab-close';
    closeBtn.innerHTML = iconSvg('close', 11);
    closeBtn.title = '关闭标签页';
    closeBtn.setAttribute('aria-label', '关闭标签页');
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void closeTab(tab.id);
    });
    item.appendChild(closeBtn);

    item.addEventListener('click', () => {
      userNavSeq++;
      activateTab(tab.id);
    });
    item.addEventListener('auxclick', (e) => {
      if (e.button === 1) void closeTab(tab.id);
    });
    bar.appendChild(item);
  }
  if (bar.dataset.activeId !== activeTabId) {
    bar.dataset.activeId = activeTabId;
    const item = bar.querySelector<HTMLElement>('.tab-item.active');
    const bounds = bar.getBoundingClientRect();
    const rect = item?.getBoundingClientRect();
    if (rect && (rect.left < bounds.left || rect.right > bounds.right)) {
      item?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    }
  }
  const active = getActiveTab();
  if (active) {
    const pending = active.dirty || active.missingOnDisk;
    document.title = `${active.title}${pending ? ' •' : ''} — Blue Editor`;
  }
}

function forgetTree(tab: DocTab) {
  tab.savedDoc = tab.currentDoc = tab.editorLoadedDoc = tab.editorLoadedSource = undefined;
}
function releaseTab(tab: DocTab) {
  cache.delete(tab.id);
  forgetTree(tab);
  invalidateExternalReload(tab);
  stopAuto(tab);
}
function cacheable(tab: DocTab) {
  return !usesSource(tab) && !tab.dirty && !tab.recoveredFromDraft && !tab.externalBlocked && !tab.externalChange &&
    !tab.missingOnDisk && !tab.fileBusy && !tab.writing && !tab.saveQueue && !hasPendingHtml(tab) && tab.content === tab.savedContent;
}
function rememberTab(tab: DocTab) {
  const doc = blueEd.editor.state.doc;
  if (cacheable(tab) && tab.editorLoadedDoc === doc && tab.editorLoadedSource === tab.content &&
      (tab.savedDoc === doc || (original?.doc === doc && original.markdown === tab.content))) {
    cache.set(tab.id, { doc, path: tab.path, markdown: tab.content, fingerprint: tab.diskFingerprint ?? null,
      soft: getSoftLineBreaks(), revision: tab.editRevision });
  }
}
function clearView() {
  aiHandle?.cancelAll();
  loadEpoch++;
  invalidateHistoryDialog();
  lastSource = null;
  resetSplit();
  original = undefined;
  restoredSources = new WeakMap();
  window.clearTimeout(metaTimer);
}
function writeSource(src: HTMLTextAreaElement, text: string) {
  if (src.value === text) return;
  src.value = text;
  markSourceChanged(src);
}
function displayMode(tab: DocTab) {
  const source = usesSource(tab), split = usesSplit(tab);
  for (const [id, on] of [['btn-source', source], ['btn-split', split]] as const) {
    $(id).classList.toggle('active', on);
    $(id).setAttribute('aria-pressed', String(on));
  }
  richScroll.classList.toggle('hidden', source);
  primarySource.classList.toggle('hidden', !source);
  $('split-pane').classList.toggle('hidden', !split);
  $('split-resizer').hidden = !split;
  $('split-status-controls').classList.toggle('hidden', !split);
  updateSplitControls();
  applyShowReadingTime(settings.showReadingTime !== false);
}
let switchNeighbor = 0;
function recoverSwitch(token: number): void {
  if (token !== activationSeq || activeTabId || !tabs.length || isClosingWindow || isComposing()) return;
  activateTab(tabs[Math.min(switchNeighbor, tabs.length - 1)].id);
}

/** 活动页被移除、下一目标页尚未挂载（等弹窗或等帧）时的过渡隔离，避免输入落入无归属的旧内容 */
function isolateEditorDuringSwitch(): void {
  activationSeq++;
  activeTabId = '';
  clearView();
  blueEd.suspendDocument();
  if (blueEd.editor.isEditable) blueEd.editor.setEditable(false, false);
  primarySource.readOnly = true;
  splitSource.readOnly = true;
  for (const src of [primarySource, splitSource]) {
    writeSource(src, '');
    src.setSelectionRange(0, 0);
    src.scrollTop = 0;
  }
  renderTabBar();
}
function showActiveTab(tab: DocTab, scrollTop: number, preserve = false, sizeHint?: number, loadedMs?: number) {
  // 过渡隔离后重新挂载真实文档时恢复可编辑状态（不触发 update 回调，避免误记一次编辑）
  if (!blueEd.editor.isEditable) blueEd.editor.setEditable(true, false);
  primarySource.readOnly = false;
  splitSource.readOnly = false;
  if (!tab.largeFileMode && !tab.complexChoice) {
    const complexity = tabComplexity(tab);
    if (complexity?.isComplex) {
      // 没经过询问就挂载（后台历史、退出保存等）时安静采用普通源码视图，绝不误开大文件模式
      tab.complexChoice = 'source';
      if (!sourceMode) tab.viewMode = 'source';
      tab.deferSplitPreview = true;
    }
  }
  if (tab.largeFileMode) invalidatePublish();
  const hit = cache.get(tab.id);
  cache.delete(tab.id);
  displayMode(tab);
  if (!preserve) {
    // 换稿先改成不同的值，隔离同文和空稿的原生撤销记录。
    for (const src of [primarySource, splitSource]) {
      if (!src.value) writeSource(src, ' ');
      writeSource(src, '');
      src.setSelectionRange(0, 0);
      src.scrollTop = 0;
    }
  }
  if (usesSource(tab)) {
    blueEd.suspendDocument();
    writeSource(primarySource, tab.content);
    if (!preserve) primarySource.setSelectionRange(0, 0);
    primarySource.scrollTop = scrollTop;
    $('stat-perf').textContent = '源码模式';
  } else {
    const cached = hit && cacheable(tab) && hit.path === tab.path && hit.fingerprint === (tab.diskFingerprint ?? null) &&
      hit.revision === tab.editRevision && hit.markdown === tab.content && hit.soft === getSoftLineBreaks() &&
      hit.doc.type.schema === blueEd.editor.schema ? hit.doc : undefined;
    if (loadedMs !== undefined) recordLoadedSource(tab.content);
    $('stat-perf').textContent = `渲染 ${loadedMs ?? loadRichText(tab.content, scrollTop, cached)} ms`;
  }
  if (tab.largeFileMode && !tab.notified) {
    tab.notified = true;
    const mb = Math.max(tab.diskBytes ?? 0, sizeHint ?? utf8Bytes(tab.content)) / 1e6;
    if (!tab.externalBlocked) showToast(`文件较大（${mb.toFixed(1)} MB），已用源码打开，可直接编辑，请手动保存`);
  }
  renderTabBar();
  refreshWordsAndOutline();
  syncSplitPane();
  refreshExternalBanner();
  resetFindHits();
  queueLayoutRefresh();
}
type ActivateTabOpts = {
  skipSync?: boolean;
  forExit?: boolean;
  skipHeavyGate?: boolean;
  /** 原生拖放等入口在等待结束后复核仍可打开 */
  canOpen?: () => boolean;
  /** 内部续接同一激活意图时携带的令牌，不递增 activationSeq */
  token?: number;
  /** 激活意图发起时的活动页归属，用于确认 skipSync 期间没有其他活动页接管编辑器 */
  ownerId?: string;
};
const heavyActivations = new Map<string, { token: number; mounted: Promise<void> }>();
// 关页切邻页等操作也会接手尚未挂载的标签，旧请求不能再清理它。
const lastActivation = new WeakMap<DocTab, number>();
async function activateHeavyNow(tab: DocTab, opts: ActivateTabOpts, token: number): Promise<void> {
  const release = holdDocLoading();
  try {
    // 先亮出轻加载提示并让出一帧，确保界面真实画出来后再执行同步解析挂载
    await waitForNextPaint();
    if (token !== activationSeq || !tabs.includes(tab) || isClosingWindow || (opts.canOpen && !opts.canOpen())) return;
    activateTab(tab.id, { ...opts, token, skipHeavyGate: true });
  } finally {
    release();
    if (!tabs.includes(tab)) recoverSwitch(token);
  }
}
function scheduleHeavyMount(tab: DocTab, opts: ActivateTabOpts, token: number): Promise<void> {
  const current = heavyActivations.get(tab.id);
  if (current?.token === token) return current.mounted;
  const mounted = activateHeavyNow(tab, opts, token).finally(() => {
    if (heavyActivations.get(tab.id)?.token === token) heavyActivations.delete(tab.id);
  });
  heavyActivations.set(tab.id, { token, mounted });
  return mounted;
}
/** 交互式激活：需要时先温和询问复杂文档打开方式、再为重文档让出一帧 */
async function activateTabInteractive(id: string, opts?: ActivateTabOpts): Promise<boolean> {
  const tab = tabs.find(t => t.id === id);
  if (!tab) return false;
  const token = opts?.token ?? ++activationSeq;
  if (token !== activationSeq) return false;
  lastActivation.set(tab, token);
  const ownerId = opts?.ownerId ?? activeTabId;
  const passOpts: ActivateTabOpts = { ...opts, token, ownerId };
  if (!opts?.forExit && needsComplexPrompt(tab)) {
    const choice = await chooseComplexityOnce(tab);
    if (token !== activationSeq || !tabs.includes(tab) || isClosingWindow || (opts?.canOpen && !opts.canOpen())) return false;
    applyComplexityChoice(tab, choice);
  }
  if (token !== activationSeq) return false;
  if (activeTabId === id) return true;
  if (isComposing()) { showToast('请先完成输入'); return false; }
  if (opts?.canOpen && !opts.canOpen()) return false;
  if (!opts?.forExit && !usesSource(tab) && isHeavyRichMount(tab)) {
    // 同一激活意图已在等待挂载时直接复用；新的激活意图（新令牌）会作废旧等待并重新排队
    await scheduleHeavyMount(tab, passOpts, token);
    return token === activationSeq && getActiveTab()?.id === id;
  }
  activateTab(id, passOpts);
  return getActiveTab()?.id === id;
}
function activateTab(id: string, opts?: ActivateTabOpts): void {
  const token = opts?.token ?? ++activationSeq;
  if (token !== activationSeq) return;
  if (opts?.token === undefined && id === startupWelcomeTab?.id) startupWelcomeTab = null;
  if (opts?.canOpen && !opts.canOpen()) return;
  if (activeTabId === id || (isClosingWindow && !opts?.forExit)) return;
  if (isComposing()) return showToast('请先完成输入');
  const tab = tabs.find(t => t.id === id), previous = getActiveTab();
  if (!tab) return;
  lastActivation.set(tab, token);
  const ownerId = opts?.ownerId ?? activeTabId;
  const passOpts: ActivateTabOpts = { ...opts, token, ownerId };
  if (!opts?.forExit && needsComplexPrompt(tab)) {
    void chooseComplexityOnce(tab).then((choice) => {
      if (token !== activationSeq || !tabs.includes(tab) || isClosingWindow || (opts?.canOpen && !opts.canOpen())) return recoverSwitch(token);
      applyComplexityChoice(tab, choice);
      activateTab(tab.id, passOpts);
    });
    return;
  }
  if (!opts?.forExit && !opts?.skipHeavyGate && !usesSource(tab) && isHeavyRichMount(tab)) {
    void scheduleHeavyMount(tab, passOpts, token);
    return;
  }
  // 等待前后活动页归属没有变化才允许跳过同步；期间只要被其他活动页接管过就必须正常同步
  const skipSync = !!opts?.skipSync && activeTabId === ownerId;
  if (previous && !skipSync) {
    if (!commitHtml() || !flushSplit()) return;
    syncActiveTabContent();
    rememberTab(previous);
    if (!isClosingWindow) triggerAuto(previous);
    invalidateExternalReload(previous);
    forgetTree(previous);
  }
  invalidateExternalReload(tab);
  clearView();
  activeTabId = id;
  try {
    showActiveTab(tab, tab.scrollTop ?? 0);
  } catch {
    forgetTree(tab);
    clearView();
    activeTabId = previous?.id ?? '';
    if (previous) showActiveTab(previous, previous.scrollTop ?? 0);
    else renderTabBar();
    return showToast('文档加载失败，已保留原稿');
  }
  while (cache.size > 3) cache.delete(cache.keys().next().value!);
  if (tab.path) {
    if (hasDecodingErrors(tab)) {
      showToast('原文件包含无法完整识别的字节，已暂停自动保存。建议另存为新文件。');
    } else if (tab.encoding !== 'utf8') {
      showToast('为保留原文件编码，已暂停自动保存。手动保存时可确认转换。');
    }
    if (hasWorkspaceDir()) highlightCurrentInTree();
  }
  if (!hasWorkspaceDir()) syncWorkspaceEmptyState();
  onSessionChange();
}

function appendTabWithStatus(opts: {
  diskBytes?: number;
  title?: string;
  path?: string | null;
  content?: string;
  dirty?: boolean;
  fingerprint?: string;
  encoding?: string;
  hadErrors?: boolean;
  eol?: 'LF' | 'CRLF';
  complexity?: DocumentComplexity;
  complexChoice?: 'source' | 'rich';
  viewMode?: 'source' | 'rich';
  restoredFromHistory?: boolean;
}): { tab: DocTab; created: boolean } {
  if (opts.path) {
    const existing = tabs.find((t) => sameExternalPath(t.path, opts.path));
    if (existing) return { tab: existing, created: false };
  }
  const largeFileMode = isLargeDocument(opts.content ?? '', opts.diskBytes);
  const tab: DocTab = {
    id: `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    title: opts.title || basename(opts.path || null),
    path: opts.path || null,
    content: opts.content ?? '',
    diskBytes: opts.diskBytes,
    largeFileMode,
    dirty: Boolean(opts.dirty),
    savedContent: opts.content ?? '',
    diskFingerprint: opts.fingerprint ?? null,
    encoding: opts.encoding ?? 'utf8',
    decoding: { fingerprint: opts.fingerprint, hadErrors: opts.hadErrors },
    externalEventSeq: 0,
    pendingFinalSnapshot: null,
    editRevision: 0,
    eol: opts.eol || 'LF',
    scrollTop: 0,
  };
  if (!largeFileMode) {
    if (opts.complexity) tab.complexity = opts.complexity;
    if (opts.complexChoice) tab.complexChoice = opts.complexChoice;
    if (opts.viewMode) tab.viewMode = opts.viewMode;
  }
  if (opts.restoredFromHistory) tab.restoredFromHistory = true;
  forgetPendingHistoryPath(tab.path);
  // 用户主动重新打开同名路径后，不再视为“手动关闭过”，恢复彻底结束前也从关闭清单移除
  if (tab.path) {
    const closed = backgroundPlan?.closedDuringBackground;
    if (closed) for (let i = closed.length - 1; i >= 0; i--) if (sameExternalPath(closed[i], tab.path)) closed.splice(i, 1);
  }
  tabs.push(tab);
  retainWatch(tab.path);
  return { tab, created: true };
}

function appendTab(opts: Parameters<typeof appendTabWithStatus>[0]): DocTab {
  return appendTabWithStatus(opts).tab;
}

function createTab(opts: Parameters<typeof appendTab>[0]): DocTab {
  if (isComposing() || isClosingWindow) { showToast('请先完成当前操作'); return getActiveTab(); }
  const tab = appendTab(opts);
  activateTab(tab.id);
  return tab;
}

/** 用户主动新建标签页：标记为用户导航，外部读盘回来的文件不抢走新页面焦点 */
function createUserTab(opts: Parameters<typeof appendTab>[0]): DocTab {
  userNavSeq++;
  return createTab(opts);
}

function watchClose(tab: DocTab) {
  let revision = tab.editRevision;
  const wasMissing = Boolean(tab.missingOnDisk);
  const externalSeq = tab.externalEventSeq;
  return {
    changed: () => revision !== tab.editRevision || (!wasMissing && !!tab.missingOnDisk) || externalSeq !== tab.externalEventSeq,
    commit: () => {
      if (getActiveTab() === tab && !commitHtml()) return false;
      // 提交表单也会触发编辑回调，只接受这次同步修改。
      revision = tab.editRevision;
      return true;
    },
  };
}

/** 关闭最后一个标签页时是否直接退出：仅桌面端且用户在设置中明确开启 */
function shouldExitOnLastTabClose(tab: DocTab): boolean {
  return tabs.length === 1 && tabs[0] === tab && settings.closeLastTabExits === true && (bridge.isDesktop() || isWindowsDesktop());
}

async function closeTab(id: string): Promise<void> {
  const tab = tabs.find(t => t.id === id);
  if (isComposing()) return showToast('请先完成输入');
  if (!tab || closingTab || isClosingWindow || fileChanges || (tab === getActiveTab() && !flushSplit())) return;
  const guard = watchClose(tab);
  const { changed } = guard;
  let exitAfterClose = false;
  closingTab = tab;
  stopAuto(tab);
  try {
    if (!await blueEd.waitForImages()) return showToast('图片未插入，已取消关闭');
    if (getActiveTab() === tab) syncActiveTabContent();
    await tab.saveQueue;
    if (!tabs.includes(tab) || changed()) return;
    await saveBeforeClose(tab);
    if (changed()) return;
    const choice = await confirmClose(tab, guard);
    if (choice === 'cancel') return;
    // 只允许丢弃用户明确放弃的那一版，等待保存和留档时的新输入必须保留。
    if (changed() || (choice !== 'discard' && (tab.dirty || tab.missingOnDisk || hasPendingHtml(tab))) ||
        (getActiveTab() === tab && (composing || blueEd.editor.view.composing))) {
      return showToast('文档刚刚发生变化，已取消关闭');
    }
    if (choice === 'discard' && tab === getActiveTab()) blueEd.cancelPendingRawHtmlEdits();
    const wantsExit = shouldExitOnLastTabClose(tab);
    exitAfterClose = wantsExit;
    removeTab(tab, { createBlankIfEmpty: !wantsExit });
  } catch {
    exitAfterClose = false;
    showToast('没能完成保存，已取消关闭');
  } finally {
    closingTab = null;
    if (tabs.includes(tab)) scheduleAuto(tab);
    wakePendingExternalFiles();
  }
  // 等 closingTab 在 finally 复位后再走退出收尾，避免被 prepareExit 的“请先完成当前操作”守卫拦下。
  if (exitAfterClose) await exitAfterLastTabClose();
}

/** 最后一个标签页已确认关闭后的退出收尾：清空会话快照、刷新设置并关闭窗口 */
async function exitAfterLastTabClose(): Promise<void> {
  // 此时 tabs 已清空：会话快照记下空列表，下次启动不再带出刚关掉的文档。
  onSessionChange();
  if (isWindowsDesktop()) {
    // 关最后一页前先向原生层补取一次：刚到的双击文件可能还留在 Rust pending 里
    await takeWindowsOpenFiles();
    if (tabs.length || hasExternalOpenWork()) {
      // 已有外部待开文件：取消自动退出，优先打开对方提交的文件，不补空白「未命名.md」
      deferredBlankAfterLastTab = true;
      await drainPendingExternalFiles();
      if (tabs.length) {
        deferredBlankAfterLastTab = false;
        return;
      }
      // 队列因弹窗等原因暂停时保留待补空白标记，等恢复点真正清空队列后再决定
      if (hasExternalOpenWork()) return;
      // 所有待开文件都处理完仍无标签：由统一收尾决定是否补回空白文档（被暂缓时继续等待恢复点）
      settleDeferredBlankTab();
      return;
    }
  }
  await prepareExit(undefined, { lastTabClosed: true });
  // 退出被拦下或窗口关闭失败时，先等补取与本轮外部打开任务全部处理完，仍无标签才补回空白文档。
  deferredBlankAfterLastTab = true;
  settleDeferredBlankTab();
}

async function saveBeforeClose(tab: DocTab) {
  if (!hasPendingHtml(tab) && canAutoSave(tab)) await enqueueSave(tab, 'auto-close');
}

async function confirmClose(tab: DocTab, guard = watchClose(tab)): Promise<'saved' | 'discard' | 'cancel'> {
  const { changed } = guard;
  let discard = false;
  const edited = tab.dirty || hasPendingHtml(tab);
  if (edited || tab.missingOnDisk) {
    const removedOnly = !edited && Boolean(tab.missingOnDisk);
    const choice = await showConfirmDialog({
      title: removedOnly ? '重新保存已移除的文件？' : '保存未完成的修改？',
      message: removedOnly
        ? `原文件「${tab.title}」已从磁盘移除，是否重新保存？`
        : `文档「${tab.title}」还有未保存的改动，关闭前要保存吗？${tab.path ? '' : `\n${tab.content.trim().slice(0, 60)}`}`,
      primaryText: '保存并关闭',
      secondaryText: removedOnly ? '直接关闭' : '不保存直接关闭',
      cancelText: '取消',
    });
    if (choice === 'cancel' || changed()) return 'cancel';
    discard = choice === 'secondary';
    if (!discard) {
      if (!guard.commit()) return 'cancel';
      // 保存后台标签时，保留当前标签尚待确认的表单。
      if (!blueEd.hasPendingRawHtmlEdit()) activateTab(tab.id, { forExit: true });
      if (!await enqueueSave(tab, 'manual') || changed() || tab.dirty || tab.missingOnDisk || hasPendingHtml(tab)) return 'cancel';
    }
  }
  while (tab.pendingFinalSnapshot) {
    const pending = tab.pendingFinalSnapshot;
    try {
      await finishSnapshot(tab);
    } catch {
      if (changed()) return 'cancel';
      const choice = await showConfirmDialog({
        title: '时光机留档失败',
        message: `「${tab.title}」上次写入的正文未能存入时光机。跳过留档不会改动磁盘文件。`,
        primaryText: '重试留档', secondaryText: '不留档继续关闭', cancelText: '取消',
      });
      if (choice === 'cancel' || changed()) return 'cancel';
      if (choice === 'secondary' && tab.pendingFinalSnapshot === pending) tab.pendingFinalSnapshot = null;
    }
  }
  if (changed()) return 'cancel';
  return discard ? 'discard' : 'saved';
}

function removeTab(tab: DocTab, opts: { createBlankIfEmpty?: boolean } = {}) {
  const id = tab.id;
  const curIdx = tabs.indexOf(tab);
  if (curIdx === -1) return;
  const wasActive = activeTabId === id;
  // 后台恢复中途用户亲手关掉的标签，迟到的历史读取结果不得再把它偷偷打开；记在恢复计划里，取消退出后重启恢复也不丢
  if (backgroundRestore?.pending && tab.path) {
    const closed = backgroundPlan?.closedDuringBackground;
    if (closed && !closed.some(path => sameExternalPath(path, tab.path!))) closed.push(tab.path);
  }
  if (tab === startupWelcomeTab) startupWelcomeTab = null;
  forgetPendingHistoryPath(tab.path);
  tabs.splice(curIdx, 1);
  releaseTab(tab);
  clearTabDraft(tab);
  void releaseWatch(tab.path);
  // 原活动页已移除，下一目标页真正挂载前先隔离编辑器，避免输入落入无归属的旧内容
  if (wasActive) isolateEditorDuringSwitch();
  if (!tabs.length) {
    if (opts.createBlankIfEmpty !== false) {
      createTab({ title: '未命名.md', content: '' });
    } else {
      activeTabId = '';
      renderTabBar();
    }
    return;
  }
  if (wasActive) {
    switchNeighbor = Math.max(0, curIdx - 1);
    activateTab(tabs[switchNeighbor].id, { skipSync: true });
  } else {
    renderTabBar();
    onSessionChange();
  }
}

// ---------- 文件读写与草稿 ----------
function dropPendingTab({ tab, created }: ReturnType<typeof appendTabWithStatus>, token: number) {
  const owner = lastActivation.get(tab);
  if (!created || tab.dirty || tab.editRevision || getActiveTab() === tab || (owner !== undefined && owner !== token)) return;
  const idx = tabs.indexOf(tab);
  if (idx < 0) return;
  tabs.splice(idx, 1);
  releaseTab(tab);
  void releaseWatch(tab.path);
  renderTabBar();
}
/** 外部排队打开的结果：仅暂时忙保留队首等待唤醒，成功、已提示失败或被新操作取消都会出队 */
type ExternalOpenOutcome = 'opened' | 'busy' | 'failed' | 'cancelled';
interface OpenFileOptions {
  /** 外部打开（队列排空）：各等待点命中暂时忙状态时保留队首稍后重试 */
  external?: boolean;
  onOutcome?: (outcome: ExternalOpenOutcome) => void;
}
async function openFileByPath(
  filePath: string,
  canOpen?: () => boolean,
  notFoundText?: string,
  opts?: OpenFileOptions,
): Promise<DocTab | null> {
  const external = opts?.external === true;
  const paused = () => (external ? externalOpenInterrupted() : isClosingWindow || isComposing());
  const blockedByCaller = () => (canOpen ? !canOpen() : false);
  // 外部打开额外套一层忙碌门：重文档等帧/复杂提示等原 canOpen 检查点在暂时阻塞时让出队首稍后重试
  const gate = canOpen ?? (external ? () => !externalQueueBlocked() : undefined);
  let outcome: ExternalOpenOutcome = 'failed';
  const done = (value: DocTab | null, why: ExternalOpenOutcome): DocTab | null => {
    outcome = why;
    if (why === 'opened' && value && getActiveTab() === value) preferOutlineForSingleFile();
    return value;
  };
  // 用户主动打开/切换别的页面会递增 userNavSeq；系统关页切邻页只改 activationSeq
  if (!external) userNavSeq++;
  const userNavAtStart = userNavSeq;
  const userMovedAway = () => external && userNavSeq !== userNavAtStart;
  // 只有最后一次打开失败时才能接回尚未完成的相邻页切换。
  let openToken = ++activationSeq;
  const superseded = async (tab: DocTab) => {
    if (!external || !tabs.includes(tab)) return done(null, 'cancelled');
    // 关页后若由邻页切换接手显示这份外部稿，等它挂载完再消费下一份。
    // 用户主动导航时只保留后台标签，不能重新激活它。
    if (!userMovedAway() && !getActiveTab()) {
      const next = heavyActivations.get(tab.id);
      if (next?.token === activationSeq) await next.mounted;
    }
    if (!tabs.includes(tab)) return done(null, 'cancelled');
    if (getActiveTab() !== tab) {
      renderTabBar();
      onSessionChange();
    }
    return done(tab, 'opened');
  };
  try {
    if (paused() || blockedByCaller()) return done(null, 'busy');
    const existing = tabs.find(tab => sameExternalPath(tab.path, filePath));
    if (existing) {
      const ok = await activateTabInteractive(existing.id, { canOpen: gate, token: openToken });
      if (ok) return done(existing, 'opened');
      if (openToken !== activationSeq || !tabs.includes(existing)) return await superseded(existing);
      return done(null, paused() || blockedByCaller() ? 'busy' : 'failed');
    }
    const res = checkedFile(await withDocLoadingDelay(() => bridge.readTextFile(filePath)));
    if (paused() || blockedByCaller()) return done(null, 'busy');
    // 外部打开绝不因读盘期间激活序号变化（选择器选文件、切标签、系统关页等）直接丢弃已读回的文件；
    // 普通打开仍按原逻辑由用户新操作取消。
    if (!external && openToken !== activationSeq) return done(null, 'cancelled');
    const movedAway = userMovedAway();
    if (!prepareDocument()) return done(null, isComposing() || paused() ? 'busy' : 'failed');
    // 读盘期间文件可能已被后台历史恢复或其它入口打开
    const appeared = tabs.find(t => sameExternalPath(t.path, res.path));
    if (appeared) {
      // 用户已主动切到别的页面：外部文件意图保留但不再抢走当前焦点
      if (movedAway && getActiveTab() && getActiveTab() !== appeared) return done(appeared, 'opened');
      openToken = ++activationSeq;
      const ok = await activateTabInteractive(appeared.id, { canOpen: gate, token: openToken });
      if (ok) return done(appeared, 'opened');
      if (openToken !== activationSeq || !tabs.includes(appeared)) return await superseded(appeared);
      return done(null, paused() || blockedByCaller() ? 'busy' : 'failed');
    }
    const pending = appendTabWithStatus({ ...res, title: res.name });
    const { tab } = pending;
    const interrupted = (why: ExternalOpenOutcome) => {
      if (!external) dropPendingTab(pending, openToken);
      if (why === 'cancelled') return superseded(tab);
      if (external && tabs.includes(tab)) renderTabBar();
      return done(null, why);
    };
    if (movedAway && getActiveTab() && getActiveTab() !== tab) {
      // 用户已在读盘期间打开或切到别的页面：在后台建好标签不抢焦点，复杂文档安静用源码视图
      if (needsComplexPrompt(tab)) {
        tab.complexChoice = 'source';
        tab.viewMode = 'source';
        tab.deferSplitPreview = true;
      }
      renderTabBar();
      onSessionChange();
      return done(tab, 'opened');
    }
    if (needsComplexPrompt(tab)) {
      openToken = ++activationSeq;
      const choice = await chooseComplexityOnce(tab);
      if (openToken !== activationSeq || !tabs.includes(tab) || isClosingWindow || isComposing() || paused() || blockedByCaller()) {
        const why: ExternalOpenOutcome = openToken !== activationSeq || !tabs.includes(tab)
          ? 'cancelled'
          : 'busy';
        return await interrupted(why);
      }
      applyComplexityChoice(tab, choice);
    }
    if (!prepareDocument()) {
      return interrupted(isComposing() || paused() ? 'busy' : 'failed');
    }
    openToken = ++activationSeq;
    if (!usesSource(tab) && isHeavyRichMount(tab)) {
      await activateTabInteractive(tab.id, { canOpen: gate, token: openToken });
    } else {
      activateTab(tab.id, { canOpen: gate, token: openToken });
    }
    if (getActiveTab() === tab) return done(tab, 'opened');
    if (openToken !== activationSeq || !tabs.includes(tab)) return await interrupted('cancelled');
    return interrupted(paused() || blockedByCaller() ? 'busy' : 'failed');
  } catch (err) {
    if (canOpen && errorCode(err) === 'TOO_LARGE') { outcome = 'failed'; throw err; }
    if (notFoundText) showToast(errorCode(err) === 'TOO_LARGE' ? errorText(err) : notFoundText);
    else if (!canOpen) showToast(`打开失败：${errorText(err)}`);
    return done(null, 'failed');
  } finally {
    recoverSwitch(openToken);
    if (opts?.onOutcome) opts.onOutcome(outcome);
  }
}

function stopAuto(tab: DocTab) {
  window.clearTimeout(tab.autoTimer);
  tab.autoTimer = undefined;
}

function canAutoSave(tab: DocTab) {
  return !tab.largeFileMode && tab.dirty && !!tab.path && !tab.fileBusy && !tab.autoFailed && !tab.recoveredFromDraft
    && !tab.externalBlocked && !tab.externalChange && !tab.missingOnDisk && tab.encoding === 'utf8'
    && !hasDecodingErrors(tab)
    && (!isTauri() || !!tab.diskFingerprint) && !wasSettingsLoadFailed() && settings.autoSave !== false
    && !(tab === getActiveTab() && (composing || blueEd.editor.view.composing))
    && !tabs.some(other => other !== tab && sameExternalPath(tab.path, other.path));
}

function triggerAuto(tab: DocTab) {
  if (isClosingWindow || closingTab === tab || !canAutoSave(tab)) return;
  stopAuto(tab);
  void enqueueSave(tab, 'auto');
}

function scheduleAuto(tab: DocTab) {
  stopAuto(tab);
  if (!isClosingWindow && closingTab !== tab && canAutoSave(tab)) {
    tab.autoTimer = window.setTimeout(() => triggerAuto(tab), 2000);
  }
}

function recordEdit(tab: DocTab, fromSource: boolean) {
  if (tab === startupWelcomeTab) startupWelcomeTab = null;
  cache.delete(tab.id);
  tab.editRevision++;
  tab.autoFailed = false;
  markTypingActivity();
  if (!fromSource) {
    const doc = blueEd.editor.state.doc;
    const saved = doc.firstChild && restoredSources.get(doc.firstChild);
    original = saved?.doc.eq(doc) ? { doc, markdown: saved.markdown } : undefined;
  }
  reconcileEdit(tab, fromSource);
  scheduleSplit(fromSource && !usesSource(tab) ? 1 : 0);
  renderTabBar();
  scheduleMetaRefresh();
}

// 不同的 Markdown 可能渲染成同一棵树。先找回本次载入的源码，再判断它是否已保存。
function reconcileEdit(tab: DocTab, fromSource: boolean) {
  const doc = blueEd.editor.state.doc;
  if (!fromSource && !original && tab.editorLoadedSource !== undefined && tab.editorLoadedDoc?.eq(doc)) {
    original = { doc, markdown: tab.editorLoadedSource };
  }
  if (!fromSource && !usesSource(tab) && original?.doc === doc) tab.content = original.markdown;
  const equal = fromSource || original?.doc === doc ? tab.content === tab.savedContent : !!tab.savedDoc?.eq(doc);
  tab.dirty = !!tab.recoveredFromDraft || hasPendingHtml(tab) || !equal;
  if (!tab.dirty) {
    tab.content = tab.savedContent;
    if (!usesSource(tab) && !isComposing()) original = { doc, markdown: tab.savedContent };
    if (!tab.writing) clearTabDraft(tab);
  } else scheduleDraftSave(tab);
  scheduleAuto(tab);
}

async function finishSnapshot(tab: DocTab) {
  const pending = tab.pendingFinalSnapshot;
  if (!pending) return;
  await bridge.historySnap(pending.path, pending.content, 'doc');
  if (tab.pendingFinalSnapshot === pending) tab.pendingFinalSnapshot = null;
}

async function pauseFileChanges(affected: BaseTab[]) {
  const targets = tabs.filter(tab => affected.includes(tab));
  if (isClosingWindow || closingTab || fileChanges || isComposing() || !flushSplit()) return null;
  fileChanges++;
  const paths = targets.map(tab => tab.path);
  for (const tab of targets) {
    cache.delete(tab.id);
    tab.fileBusy = true;
    stopAuto(tab);
    invalidateExternalReload(tab);
  }
  const resume = () => {
    fileChanges--;
    targets.forEach((tab, i) => {
      tab.fileBusy = false;
      if (!tabs.includes(tab)) return;
      if (paths[i] !== tab.path) {
        if (!tab.path) {
          tab.diskFingerprint = null;
          tab.missingOnDisk = false;
          tab.recoveredFromDraft = true;
        }
        if (tab.dirty) scheduleDraftSave(tab);
        if (tab === getActiveTab()) { blueEd.refreshImages(); syncSplitPane(); }
      }
      scheduleAuto(tab);
    });
    wakePendingExternalFiles();
  };
  try {
    await Promise.all(targets.map(tab => tab.saveQueue));
    if (targets.some((tab, i) => tab.path !== paths[i])) throw new Error();
    await Promise.all(targets.map(finishSnapshot));
    return resume;
  } catch {
    resume();
    showToast('文件有变化或版本未保存，请稍后重试');
    return null;
  }
}

async function prepareExit(install?: () => Promise<void>, opts: { lastTabClosed?: boolean } = {}): Promise<void> {
  if (pendingExternalFiles.length || windowsTaking || externalDrainPromise) {
    showToast('正在打开文件，请稍后再关闭');
    wakePendingExternalFiles();
    return;
  }
  if (isClosingWindow || closingTab || fileChanges || !bootReady || composing || blueEd.editor.view.composing ||
      $<HTMLDialogElement>('confirm-dialog').open || $<HTMLDialogElement>('input-dialog').open) {
    showToast('请先完成当前操作');
    return;
  }
  if (!flushSplit()) return;
  isClosingWindow = true;
  const winDesktop = isWindowsDesktop();
  // 后台旧会话恢复尚未完成就退出：记下原恢复计划；若用户期间亲手改过工作区，退出前要把当前会话安全写回
  const interruptedRestorePlan = backgroundRestore?.pending || backgroundInterruptedByExit ? backgroundPlan : null;
  // 丢弃迟到结果，且会话保存器保持暂停，避免残缺标签覆盖原有完整会话
  cancelBackgroundRestore('closing');
  $('shell').inert = true;
  tabs.forEach(stopAuto);
  let destroyed = false;
  let installing = false;
  const discarded: DocTab[] = [];
  const changedAfterDiscard: Array<() => boolean> = [];
  let cleared = false;
  try {
    if (winDesktop) {
      let accepted = false;
      try {
        accepted = await bridge.windowsSetClosing(true);
      } catch (err) {
        console.error('通知原生层暂停接收文件失败：', err);
        showToast('没能准备关闭窗口，请重试');
        return;
      }
      if (!accepted) {
        showToast('正在打开文件，请稍后再关闭');
        return;
      }
      // 等待原生层确认期间前端可能刚好收到新的外部打开任务，二次核对后再继续关闭
      if (pendingExternalFiles.length || windowsTaking || externalDrainPromise) {
        showToast('正在打开文件，请稍后再关闭');
        return;
      }
    }
    if (!await blueEd.waitForImages()) return showToast('图片未插入，已取消关闭');
    syncActiveTabContent();
    await Promise.all(tabs.map(tab => tab.saveQueue));
    for (const tab of tabs) await saveBeforeClose(tab);
    for (const tab of tabs) {
      const choice = await confirmClose(tab);
      if (choice === 'cancel') return;
      if (choice === 'discard') {
        discarded.push(tab);
        changedAfterDiscard.push(watchClose(tab).changed);
      }
    }
    if (isComposing() || changedAfterDiscard.some(changed => changed()) || tabs.some(tab => (tab.dirty || tab.missingOnDisk || hasPendingHtml(tab)) && !discarded.includes(tab))) {
      return showToast('有文档刚刚发生变化，请检查后重试');
    }
    cleared = true;
    for (const tab of discarded) {
      if (tab === getActiveTab()) blueEd.cancelPendingRawHtmlEdits();
      clearTabDraft(tab);
    }
    await Promise.all(draftWrites);
    flushEditorFontSizeSave();
    flushEditorLineHeightSave();
    await flushSessionSave();
    // 后台旧会话恢复被打断但用户已亲手关闭/更换文件夹：按用户最新选择保存一次，
    // 同时完整保留还没来得及恢复的原会话历史文件，避免下次启动复活旧目录或丢掉历史标签
    if (interruptedRestorePlan && workspaceUserManaged) {
      const session = normalizeSession({
        workspaceDir: getWorkspaceDir(),
        files: interruptedSessionFilesSnapshot(
          interruptedRestorePlan.previous, interruptedRestorePlan.historyOutcomes, interruptedRestorePlan.closedDuringBackground),
        activePath: getActiveTab()?.path,
      });
      try {
        const revision = settingRevision;
        const saved = await bridge.sessionSave(session);
        if (saved && revision === settingRevision) settings.lastSession = session;
      } catch (err) {
        console.warn('退出前保存会话失败', err);
      }
    }
    await bridge.flushSettings();
    if (install) {
      installing = true;
      await install();
    } else {
      await bridge.windowDestroy();
      destroyed = true;
    }
  } catch (err) {
    if (installing) throw err;
    // 关闭最后一个标签页后标签已确认丢弃，只是窗口没能自动退出，不能提示「文档已保留」
    showToast(opts.lastTabClosed
      ? '标签已关闭，但窗口未能自动退出，请手动关闭窗口'
      : '未能完成保存或关闭窗口，文档已保留，请重试');
  } finally {
    if (!destroyed) {
      $('shell').inert = false;
      isClosingWindow = false;
      if (cleared) for (const tab of discarded) if (tab.dirty) saveDraftNow(tab);
      tabs.forEach(scheduleAuto);
      if (winDesktop) {
        try {
          await bridge.windowsSetClosing(false);
        } catch (err) {
          console.error('恢复接收外部文件失败：', err);
          showToast('接收外部文件的状态未能恢复，请再次尝试关闭');
        }
        // 恢复可接收后立刻补取一次：取消关闭或关闭失败期间刚到的文件不能被吞掉
        await takeWindowsOpenFiles();
      }
      wakePendingExternalFiles();
      // 退出被取消或窗口未能关闭：把被打断的旧会话后台恢复重新接上
      resumeBackgroundAfterCancelledExit();
    }
  }
}

function saveActiveTab(saveAs = false): Promise<boolean> {
  const tab = getActiveTab();
  return tab && !isClosingWindow && !closingTab && prepareDocument() ? enqueueSave(tab, saveAs ? 'save-as' : 'manual') : Promise.resolve(false);
}

type SaveTrigger = SaveMode | 'save-as';
async function enqueueSave(tab: DocTab, trigger: SaveTrigger): Promise<boolean> {
  const auto = trigger === 'auto' || trigger === 'auto-close';
  if (auto && tab.largeFileMode) return false;
  const save = async () => {
    if (!tabs.includes(tab) || tab.fileBusy || (getActiveTab() === tab && (composing || blueEd.editor.view.composing))) return false;
    if (auto && (!canAutoSave(tab) || (trigger === 'auto' && (isClosingWindow || closingTab === tab)))) return false;
    const revision = tab.editRevision;
    if (!auto) tab.autoFailed = false;
    try {
      return await saveTab(tab, trigger);
    } catch (err) {
      const code = errorCode(err);
      if (code === 'LARGE_FILE' && auto && !tab.largeFileMode) {
        if (tab !== getActiveTab() || !isComposing()) enterLarge(tab, tab === getActiveTab() ? draftMarkdown() : tab.content, usesSource(tab) ? primarySource : undefined);
      }
      if (auto && revision === tab.editRevision) tab.autoFailed = true;
      if (tab.dirty && code === 'OUTPUT_TOO_LARGE') saveDraftNow(tab);
      else if (tab.dirty) scheduleDraftSave(tab);
      showToast(`${auto ? '自动保存' : '保存'}失败：${errorText(err)}`);
      return false;
    } finally { tab.writing = false; }
  };
  const pending = tab.saveQueue ? tab.saveQueue.then(save) : save();
  tab.saveQueue = pending;
  try {
    return await pending;
  } finally {
    if (tab.saveQueue === pending) tab.saveQueue = undefined;
  }
}

async function readSaveTarget(path: string, tab?: DocTab): Promise<ReadFileResp | null> {
  try { return checkedFile(await bridge.readTextFile(path)); }
  catch (err) {
    if (tab && errorCode(err) === 'TOO_LARGE') flagSaveConflict(tab, false);
    if (isMissingFileError(err)) return null;
    throw err;
  }
}

function flagSaveConflict(tab: DocTab, missing: boolean) {
  tab.externalBlocked = true;
  tab.missingOnDisk = missing;
  tab.externalChange = missing ? 'removed' : 'modified';
  refreshExternalBanner();
  renderTabBar();
}

async function saveTab(tab: DocTab, trigger: SaveTrigger): Promise<boolean> {
  if (tab === startupWelcomeTab) startupWelcomeTab = null;
  const initialActive = getActiveTab() === tab;
  const mode = trigger === 'save-as' ? 'manual' : trigger;
  const oldPath = tab.path;
  const sequence = tab.externalEventSeq;
  const pick = () => withNativePicker(() => bridge.pickSaveFile(oldPath || tab.title || 'untitled.md', 'Markdown', ['md']));
  let targetPath = trigger === 'save-as' || !oldPath ? await pick() : oldPath;
  if (!targetPath) return false;
  let largeTarget = tab.largeFileMode;
  let expected = tab.diskFingerprint;
  let allowCreate = false;
  let encoding = tab.encoding;
  let hadErrors = tab.decoding?.hadErrors;
  let eol = tab.eol;
  if (mode === 'manual' && isSamePath(targetPath, oldPath) &&
      (tab.recoveredFromDraft || tab.externalBlocked || tab.externalChange || tab.missingOnDisk || !expected)) {
    const disk = await readSaveTarget(targetPath, tab);
    largeTarget = !!disk && isLargeDocument(disk.content, disk.diskBytes);
    if (!disk || !expected || expected !== disk.fingerprint || tab.externalBlocked || tab.externalChange) {
      const choice = await showConfirmDialog({
        title: disk ? '确认覆盖磁盘上的文档？' : '原文件已移除',
        message: disk ? `「${tab.title}」的磁盘版本可能已变化，覆盖会替换磁盘上的内容。` : `要在原位置重新创建「${tab.title}」吗？`,
        primaryText: disk ? '覆盖保存' : '重新创建', secondaryText: '另存为', danger: !!disk,
        onCompare: disk ? () => { activateTab(tab.id, { forExit: true }); void showExternalConflictDiff(); } : undefined,
      });
      if (choice === 'cancel') return false;
      // 用户考虑是否重建时，原文件可能已被其他程序恢复。
      if (!disk && choice === 'primary' && await readSaveTarget(targetPath, tab)) {
        flagSaveConflict(tab, false);
        throw new Error('[CONFLICT] 原文件已重新出现，请核对后再保存');
      }
      if (choice === 'secondary') {
        targetPath = await pick();
        if (!targetPath || isSamePath(targetPath, oldPath)) return false;
      }
    }
    expected = disk?.fingerprint ?? null;
    allowCreate = !disk;
    encoding = disk?.encoding ?? 'utf8';
    hadErrors = disk?.hadErrors;
    eol = disk?.eol ?? eol;
  } else if (mode === 'manual' && isSamePath(targetPath, oldPath) && tab.decoding?.fingerprint !== expected) {
    // 外部刷新可能只改变编码。旧的解码结果不能用于新版本。
    hadErrors = encoding !== 'utf8' && (await readSaveTarget(targetPath, tab))?.hadErrors;
  }
  if (!isSamePath(targetPath, oldPath)) {
    const target = await readSaveTarget(targetPath);
    largeTarget = !!target && isLargeDocument(target.content, target.diskBytes);
    if (largeTarget && (await showConfirmDialog({ title: '覆盖已有大文件？', message: '这次覆盖不会保留历史备份，请确认已保存原稿。', primaryText: '覆盖保存', danger: true })) !== 'primary') return false;
    expected = target?.fingerprint ?? null;
    allowCreate = !target;
    encoding = target?.encoding ?? 'utf8';
    hadErrors = target?.hadErrors;
  }
  if (mode === 'manual' && (encoding !== 'utf8' || hadErrors) && (tab.largeFileMode || largeTarget || outputBytes(tab === getActiveTab() ? draftMarkdown() : tab.content, eol) >= LARGE_FILE_BYTES)) {
    outputBytes(tab === getActiveTab() ? draftMarkdown() : tab.content, eol);
    if (await showConfirmDialog({ title: '原编码需要保留', message: '较大文件已暂停历史备份，请另存为新文件。', primaryText: '另存为新文件', cancelText: '取消' }) !== 'primary') return false;
    targetPath = await pick();
    if (!targetPath || isSamePath(targetPath, oldPath)) return false;
    if (await readSaveTarget(targetPath)) throw new Error('请选择尚不存在的新文件名');
    expected = null;
    allowCreate = true;
  } else if (mode === 'manual' && (encoding !== 'utf8' || hadErrors)) {
    const choice = await showConfirmDialog({ title: '转换文件编码？',
      message: hadErrors
        ? `「${basename(targetPath)}」原文件包含无法完整识别的字节，直接覆盖会按当前显示内容保存为 UTF-8（系统会先备份一份原始文件），更建议另存为新文件。`
        : `保存会将「${basename(targetPath)}」从 ${encoding === 'utf8-bom' ? '带签名的 UTF-8' : encoding?.toUpperCase()} 转为普通 UTF-8。`,
      primaryText: '转换并保存', cancelText: '取消', danger: hadErrors });
    if (choice !== 'primary') return false;
  }
  if (!allowCreate && isTauri() && !expected) throw new Error('无法核对磁盘版本，请另存为新文件');
  if ((initialActive && getActiveTab() !== tab) || !tabs.includes(tab) || tab.fileBusy || oldPath !== tab.path || sequence !== tab.externalEventSeq ||
      (getActiveTab() === tab && (composing || blueEd.editor.view.composing))) return false;
  if (tabs.some(other => other !== tab && sameExternalPath(other.path, targetPath))) {
    showToast('目标文件已在另一标签打开，请先关闭它或换个文件名');
    return false;
  }
  if (getActiveTab() === tab) {
    if (!commitHtml()) return false;
    syncActiveTabContent();
  }
  const { editRevision, content, currentDoc } = tab;
  const bytes = outputBytes(content, eol);
  const protectedWrite = tab.largeFileMode || bytes >= LARGE_FILE_BYTES;
  if (mode !== 'manual' && protectedWrite && !tab.largeFileMode) enterLarge(tab, content, usesSource(tab) ? primarySource : undefined, bytes);
  if (mode !== 'manual' && !canAutoSave(tab)) return false;
  const epoch = loadEpoch;
  const sameFile = isSamePath(targetPath, oldPath);
  const oldSnapshot = sameFile || protectedWrite || largeTarget ? null : tab.pendingFinalSnapshot;
  invalidateExternalReload(tab);
  tab.writing = true;
  const result = await bridge.writeTextFile(targetPath, content, eol, {
    saveMode: mode, expectedFingerprint: expected ?? null, allowCreate,
    ...(protectedWrite ? { largeFileMode: true } : {}),
    ...(allowCreate ? { createOnly: true } : {}),
  }).catch(err => {
    // 另存为也可能选中原路径；新路径冲突则不能误标原文档。
    const message = String(err).replace(/^Error: /, '');
    if (sameFile && /^\[(CONFLICT|MISSING|TOO_LARGE)\]/.test(message)) flagSaveConflict(tab, message.startsWith('[MISSING]'));
    throw err;
  });
  if (!tabs.includes(tab) || oldPath !== tab.path) return false;
  invalidateExternalReload(tab);
  // 先记下确实写入的版本；写入期间撤销到旧原文也属于新改动。
  tab.savedContent = content;
  tab.diskBytes = result?.diskBytes ?? bytes;
  tab.savedDoc = getActiveTab() === tab && epoch === loadEpoch && !usesSource() ? currentDoc : undefined;
  tab.diskFingerprint = result?.fingerprint ?? null;
  if (result?.snapshotStatus !== 'skipped' && bytes < LARGE_FILE_BYTES) {
    tab.pendingFinalSnapshot = result?.snapshotStatus === 'throttled' || result?.snapshotStatus === 'failed'
      ? { path: targetPath, content, fingerprint: result.fingerprint } : null;
  }
  tab.eol = eol;
  tab.encoding = 'utf8';
  tab.decoding = undefined;
  tab.recoveredFromDraft = false;
  tab.autoFailed = false;
  if (oldPath !== targetPath) {
    if (getActiveTab() === tab) invalidateHistoryDialog();
    cache.delete(tab.id);
    retainWatch(targetPath);
    void releaseWatch(oldPath);
  }
  tab.path = targetPath;
  tab.title = basename(targetPath);
  if (tab.externalEventSeq === sequence) {
    tab.externalChange = null;
    tab.externalBlocked = false;
    tab.missingOnDisk = false;
  }
  const composingNow = getActiveTab() === tab && isComposing();
  if (getActiveTab() === tab && !composingNow && tab.editRevision !== editRevision) syncActiveTabContent();
  if (!composingNow && tab.diskBytes >= LARGE_FILE_BYTES && !tab.largeFileMode && !hasPendingHtml(tab)) enterLarge(tab, tab.content, usesSource(tab) ? primarySource : undefined);
  if (tab.largeFileMode && tab === getActiveTab()) refreshWordsAndOutline();
  tab.dirty = composingNow || hasPendingHtml(tab) || (tab.editRevision !== editRevision && tab.content !== content);
  if (tab.dirty) scheduleDraftSave(tab);
  else clearTabDraft(tab);
  scheduleAuto(tab);
  renderTabBar();
  refreshExternalBanner();
  if (mode !== 'manual') return !tab.dirty;
  if (oldPath !== targetPath && getActiveTab() === tab) { blueEd.refreshImages(); syncSplitPane(); }
  // 先完成另存为，再尝试给旧路径补留档。旧版失败不能阻止切换路径或抹掉新文件的待补记录。
  let oldSnapshotFailed = false;
  if (tab.pendingFinalSnapshot && result?.snapshotStatus === 'skipped') {
    try { await finishSnapshot(tab); }
    catch { oldSnapshotFailed = true; }
  }
  if (oldSnapshot) {
    try { await bridge.historySnap(oldSnapshot.path, oldSnapshot.content, 'doc'); }
    catch { oldSnapshotFailed = true; }
  }
  if (oldSnapshotFailed) showToast(`已保存「${tab.title}」，${result.snapshotStatus === 'failed' ? '新旧文件均未能留档' : '原文件未能留档'}`);
  else if (result?.snapshotStatus === 'failed') showToast(`「${tab.title}」正文已保存，时光机留档失败，关闭时会重试`);
  else showToast(tab.dirty ? `已保存「${tab.title}」的上一版，新改动尚未保存` : `已保存 ${tab.title}`);
  if (!hasWorkspaceDir()) {
    syncWorkspaceEmptyState();
    // 首次保存或另存为拿到真实路径后，按单文件规则临时切到「大纲」（不写偏好、不强行展开隐藏侧栏）
    if (oldPath !== targetPath) preferOutlineForSingleFile();
  } else void refreshFileTree(targetPath);
  if (trigger === 'save-as' || oldPath !== targetPath) onSessionChange();
  return !tab.dirty;
}

// 草稿写入与清理也要按序，避免慢写入在保存成功后又留下旧稿。
function queueDraft(tab: DocTab, write: (id: string) => Promise<void>, merge = false): void {
  const id = tab.draftId ?? tab.id;
  if (merge && tab.pendingDraft) { tab.pendingDraft.run = write; return; }
  const job = { run: write };
  tab.pendingDraft = merge ? job : undefined;
  tab.draftQueue = (tab.draftQueue ?? Promise.resolve()).then(() => {
    if (tab.pendingDraft === job) tab.pendingDraft = undefined;
    return job.run(id);
  }).catch(err => showToast(`草稿未能保存，请先复制保留内容。${errorText(err)}`));
  const pending = tab.draftQueue;
  draftWrites.add(pending);
  void pending.finally(() => draftWrites.delete(pending));
}

function stopDraftTimers(tab: DocTab): void {
  const timers = draftTimers.get(tab.id);
  if (!timers) return;
  window.clearTimeout(timers.idle);
  window.clearTimeout(timers.deadline);
  draftTimers.delete(tab.id);
}

function clearTabDraft(tab: DocTab): void {
  stopDraftTimers(tab);
  // 单标签关闭时，正文写完后还可能等待补存快照，等确定移除标签再清草稿。
  if (closingTab === tab && tabs.includes(tab)) return;
  queueDraft(tab, bridge.draftClear);
}

function saveDraftNow(tab: DocTab): void {
  stopDraftTimers(tab);
  if (!tabs.includes(tab) || !tab.dirty) return;
  const content = tab.id === activeTabId ? draftMarkdown() : tab.content;
  const { path, diskFingerprint } = tab;
  if (!tab.largeFileMode && isLargeDocument(content) && (tab !== getActiveTab() || (!isComposing() && !hasPendingHtml(tab)))) {
    enterLarge(tab, content, usesSource(tab) ? primarySource : undefined);
  }
  queueDraft(tab, id => bridge.draftSave(id, path, content, diskFingerprint), true);
}

function scheduleDraftSave(tab: DocTab): void {
  const timers = draftTimers.get(tab.id);
  window.clearTimeout(timers?.idle);
  // 连续输入只推迟停笔保存，首次改动起最多等十秒。
  const save = () => saveDraftNow(tab);
  draftTimers.set(tab.id, {
    idle: window.setTimeout(save, 1500),
    deadline: timers?.deadline ?? window.setTimeout(save, 10_000),
  });
}

const DOC_LINK_TARGET_RE = /\.(?:md|markdown|mdown|txt)$/i;

function decodeLinkAnchor(anchor: string): string {
  try { return decodeURIComponent(anchor); } catch { return anchor; }
}

function anchorHeadingKey(text: string): string {
  return text.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');
}

function anchorHeadingCompact(text: string): string {
  return text.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function matchAnchorHeading<T>(items: readonly T[], textOf: (item: T) => string, decoded: string): T | undefined {
  const lower = decoded.toLowerCase();
  const key = anchorHeadingKey(decoded);
  const compact = anchorHeadingCompact(decoded);
  return items.find(h => textOf(h) === decoded)
    ?? items.find(h => textOf(h).toLowerCase() === lower)
    ?? items.find(h => !!key && anchorHeadingKey(textOf(h)) === key)
    ?? items.find(h => !!compact && anchorHeadingCompact(textOf(h)) === compact);
}

function findPreviewAnchor(root: ParentNode, decoded: string): HTMLElement | null {
  try {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      const byId = root.querySelector<HTMLElement>(`#${CSS.escape(decoded)}`);
      if (byId) return byId;
    }
  } catch {
    // 非法选择器按标题文字继续查找
  }
  const headings = [...root.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6')];
  return matchAnchorHeading(headings, h => (h.textContent || '').replace(/\s+/g, ' ').trim(), decoded) ?? null;
}

// 源码模式会挂起富文本编辑器，标题定位改走源码行号与右侧分屏预览。
function scrollToSourceAnchor(decoded: string): boolean {
  const preview = $('split-preview');
  let previewHit = false;
  if (preview && !preview.classList.contains('hidden')) {
    const target = findPreviewAnchor(preview, decoded);
    if (target) {
      target.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
      previewHit = true;
    }
  }
  if (isLargeFile()) return previewHit;
  const md = getCurrentMarkdown();
  const starts = lineStarts(md);
  const headings = extractPeekTargets(md).filter(t => t.kind === 'heading')
    .map(t => ({ level: t.level, text: t.label, pos: starts[t.sourceLine] ?? 0 }));
  const hit = matchAnchorHeading(headings, h => h.text, decoded);
  if (!hit) return previewHit;
  selectSourceRange(hit.pos, hit.pos, primarySource);
  return true;
}

function scrollToDocumentAnchor(rawAnchor: string): boolean {
  const decoded = decodeLinkAnchor(rawAnchor).trim();
  if (!decoded) return false;
  if (usesSource()) return scrollToSourceAnchor(decoded);
  let anchorEl: HTMLElement | null = null;
  try {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      anchorEl = blueEd.editor.view.dom.querySelector<HTMLElement>(`#${CSS.escape(decoded)}`);
    }
  } catch {
    anchorEl = null;
  }
  if (anchorEl) {
    anchorEl.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    return true;
  }
  const headings = blueEd.getHeadings();
  if (!headings.length) return false;
  const hit = matchAnchorHeading(headings, h => h.text, decoded);
  if (!hit) return false;
  blueEd.scrollToPos(hit.pos);
  return true;
}

async function handleOpenLink(href: string): Promise<void> {
  const raw = String(href || '').trim();
  if (!raw) return;
  if (raw.startsWith('#')) {
    scrollToDocumentAnchor(raw.slice(1));
    return;
  }
  const linkUrl = /^\/\/[^/]/.test(raw) ? `https:${raw}` : raw;
  if (/^(https?:|mailto:)/i.test(linkUrl)) {
    // 应用自身页面绝不交给外部浏览器。
    let host = '';
    try { host = new URL(linkUrl).hostname.toLowerCase().replace(/\.$/, ''); }
    catch { return; }
    if (host === 'tauri.localhost' || host === 'asset.localhost') return;
    await bridge.openExternal(linkUrl);
    return;
  }
  if (/^tauri:/i.test(raw)) return;

  const hashIndex = raw.indexOf('#');
  const rawPath = hashIndex >= 0 ? raw.slice(0, hashIndex) : raw;
  const anchor = hashIndex >= 0 ? raw.slice(hashIndex + 1) : '';
  if (!rawPath) return;
  // 绝对路径和 file:// 不依赖当前文档保存位置，未命名文档也能直接打开。
  const absolute = /^file:\/\//i.test(rawPath) || /^[a-z]:[\\/]/i.test(rawPath) ||
    /^\/(?!\/)/.test(rawPath) || /^\\\\[^\\]/.test(rawPath);
  let target: string;
  if (absolute) {
    target = resolveLocalPath(null, rawPath);
  } else {
    const tab = getActiveTab();
    if (!tab?.path) {
      showToast('当前文档还没保存，无法打开相对路径链接');
      return;
    }
    target = resolveLocalPath(tab.path, rawPath);
  }
  if (!target || !DOC_LINK_TARGET_RE.test(target)) return;
  const opened = await openFileByPath(target, undefined, '找不到链接指向的文件');
  if (opened && anchor) scrollToDocumentAnchor(anchor);
}

// 源码分屏右侧是独立预览 DOM，链接点击、中键都统一交回 handleOpenLink，避免页面被导航离开编辑器。
function splitPreviewAnchor(event: Event): HTMLAnchorElement | null {
  const anchor = (event.target as Element | null)?.closest?.('a');
  return anchor instanceof HTMLAnchorElement ? anchor : null;
}

function openSplitPreviewLink(event: Event, anchor: HTMLAnchorElement): void {
  event.preventDefault();
  event.stopPropagation();
  const rawHref = anchor.getAttribute('href') || '';
  if (!rawHref) return;
  void handleOpenLink(rawHref);
}

function bindSplitPreviewLinks(): void {
  const preview = $('split-preview');
  preview.addEventListener('mousedown', (event) => {
    if (event.button === 1 && splitPreviewAnchor(event)) event.preventDefault();
  });
  preview.addEventListener('click', (event) => {
    const anchor = splitPreviewAnchor(event);
    if (anchor) openSplitPreviewLink(event, anchor);
  });
  preview.addEventListener('auxclick', (event) => {
    if (event.button !== 1) return;
    const anchor = splitPreviewAnchor(event);
    if (anchor) openSplitPreviewLink(event, anchor);
  });
}

// ---------- 源码模式与左右分屏 ----------
function applyDiskVersion(raw: SyncTab, file: ReadFileResp, manual: boolean, before: string, scrollTop = 0) {
  const tab = raw as DocTab, active = tab === getActiveTab();
  const old = { ...tab, content: before, scrollTop: active ? scrollTop : tab.scrollTop };
  const large = isLargeDocument(file.content, file.diskBytes);
  const redraw = active && (tab.largeFileMode !== large || before !== file.content || hasPendingHtml(tab));
  const previous = blueEd.editor.state;
  if (active) tab.scrollTop = scrollTop;
  cache.delete(tab.id);
  stopAuto(tab);
  Object.assign(tab, { content: file.content, savedContent: file.content, diskBytes: file.diskBytes, largeFileMode: large,
    notified: large && old.notified, diskFingerprint: file.fingerprint ?? null, encoding: file.encoding, eol: file.eol,
    decoding: { fingerprint: file.fingerprint, hadErrors: file.hadErrors }, dirty: false, recoveredFromDraft: false,
    autoFailed: false, missingOnDisk: false, externalChange: null, externalBlocked: false, editRevision: tab.editRevision + 1 });
  // 磁盘版本替换后重新估算结构复杂度；未询问过的新复杂文档安静用普通源码视图，不误关自动保存
  const complexity = large ? undefined : inspectDocumentComplexity(file.content);
  const complex = complexity?.isComplex === true;
  tab.complexity = complexity;
  if (!complex) {
    tab.complexChoice = undefined;
    tab.viewMode = undefined;
    tab.deferSplitPreview = false;
  } else if (!tab.complexChoice) {
    tab.complexChoice = 'source';
    if (!sourceMode) tab.viewMode = 'source';
    tab.deferSplitPreview = true;
  }
  if (redraw) {
    try {
      // 解析成功后再清理分屏与旧视图，失败时仍可继续编辑原表单。
      const ms = usesSource(tab) ? undefined : blueEd.setMarkdown(file.content, scrollTop);
      clearView();
      forgetTree(tab);
      showActiveTab(tab, scrollTop, false, undefined, ms);
    } catch (err) {
      Object.assign(tab, old);
      if (blueEd.editor.state !== previous || draftMarkdown() !== before) {
        clearView();
        forgetTree(tab);
        showActiveTab(tab, scrollTop);
      }
      throw err;
    }
  } else if (active) {
    cancelSplit();
    invalidateHistoryDialog();
    if (!usesSource()) recordLoadedSource(file.content);
    refreshWordsAndOutline();
    refreshExternalBanner();
    resetFindHits();
    syncSplitPane();
  }
  clearTabDraft(tab);
  renderTabBar();
  if (active && (hasDecodingErrors(tab) || file.encoding !== 'utf8')) showToast('原文件编码需要保留，建议另存为新文件');
  else if (active && !large && (manual || redraw)) showToast(manual ? '已加载磁盘最新版本' : `「${tab.title}」已在外部更新，已自动刷新`);
}
function enterLarge(tab: DocTab, text: string, src?: HTMLTextAreaElement, sizeHint?: number) {
  if (tab.largeFileMode) return;
  const selection = src && [src.selectionStart, src.selectionEnd, src.selectionDirection] as const;
  const top = src?.scrollTop ?? tab.scrollTop ?? 0;
  tab.content = text;
  tab.largeFileMode = true;
  cache.delete(tab.id);
  stopAuto(tab);
  forgetTree(tab);
  if (tab !== getActiveTab()) return;
  clearView();
  showActiveTab(tab, top, src === primarySource, sizeHint);
  if (src !== primarySource) {
    primarySource.focus({ preventScroll: true });
    if (selection) primarySource.setSelectionRange(...selection);
    primarySource.scrollTop = top;
  }
}
function applyLargeEdit(tab: DocTab, text: string) {
  tab.editRevision++;
  tab.dirty = true;
  enterLarge(tab, text);
  reconcileEdit(tab, true);
  renderTabBar();
}
const pasteTip = '这次粘贴内容较大，请切到源码，选好位置后再粘贴';
function handleLargePaste(text: string, drop?: number): boolean {
  if (!isLargeDocument(text)) return false;
  const tab = getActiveTab();
  const retry = () => { showToast(pasteTip); return true; };
  if (!tab || usesSource() || isComposing() || hasPendingHtml(tab) || isClosingWindow) return retry();
  const { state } = blueEd.editor;
  const { selection, doc } = state;
  const from = drop ?? selection.from, to = drop ?? selection.to;
  const old = getCurrentMarkdown();
  let start = 0, end = old.length;
  const wholeText = selection instanceof TextSelection && from === 1 && to === doc.content.size - 1 &&
    !(selection.$from.parent.type.name === 'codeBlock' && selection.$from.sameParent(selection.$to));
  if (drop != null || !(selection instanceof AllSelection || wholeText)) {
    try {
      const pos = doc.resolve(from);
      if (drop == null && !(selection instanceof TextSelection) || !pos.sameParent(doc.resolve(to)) || !pos.parent.isTextblock ||
          pos.depth !== 1 || pos.parent.type.name !== 'paragraph') return retry();
      const marker = `BluePaste${Math.random().toString(36).slice(2)}End`;
      const md = editorJsonToMarkdown(state.tr.insertText(marker, from, to).doc.toJSON());
      const parts = md.split(marker);
      if (parts.length !== 2) return retry();
      const selected = doc.textBetween(from, to);
      const [prefix, suffix] = parts;
      if (old !== prefix + selected + suffix && !(suffix.endsWith('\n') && old === prefix + selected + suffix.slice(0, -1))) return retry();
      start = prefix.length;
      end = start + selected.length;
    } catch { return retry(); }
  }
  text = text.replace(/\r\n?/g, '\n');
  const result = old.slice(0, start) + text + old.slice(end);
  if (!isLargeDocument(result)) return retry();
  enterLarge(tab, old, undefined, utf8Bytes(result));
  primarySource.setSelectionRange(start, end);
  const revision = tab.editRevision;
  try { document.execCommand?.('insertText', false, text); } catch { /* 不支持原生插入时保留完整正文 */ }
  writeSource(primarySource, result);
  primarySource.setSelectionRange(start + text.length, start + text.length);
  if (revision === tab.editRevision) { tab.content = result; markSourceChanged(primarySource); recordEdit(tab, true); }
  else { tab.content = result; reconcileEdit(tab, true); }
  return true;
}
type ViewMode = 'rich' | 'source';
let pendingToggle: { tab: DocTab; targetMode: ViewMode; token: number } | null = null;
function applySourceToggle(tab: DocTab, targetMode: ViewMode, targetScroll: number): void {
  const prevSourceMode = sourceMode;
  const prevViewMode = tab.viewMode;
  const prevChoice = tab.complexChoice;
  const prevDefer = tab.deferSplitPreview;
  clearView();
  forgetTree(tab);
  if (tab.viewMode === 'source') {
    // 复杂文档以普通源码视图打开后，点顶栏源码按钮即可切回富文本，不再重复询问
    sourceMode = false;
    tab.viewMode = 'rich';
    tab.complexChoice = 'rich';
  } else {
    sourceMode = targetMode === 'source';
    if (tabComplexity(tab)?.isComplex) tab.complexChoice = targetMode;
    if (sourceMode && tab.viewMode === 'rich') tab.viewMode = undefined;
  }
  // 用户主动切回富文本视图：恢复该标签页的正常分屏预览
  if (!usesSource(tab)) tab.deferSplitPreview = false;
  try {
    showActiveTab(tab, targetScroll);
  } catch {
    sourceMode = prevSourceMode;
    tab.viewMode = prevViewMode;
    tab.complexChoice = prevChoice;
    tab.deferSplitPreview = prevDefer;
    showActiveTab(tab, tab.scrollTop ?? 0);
    showToast('文档加载失败，已保留原稿');
    return;
  }
  if (usesSource(tab)) primarySource.focus({ preventScroll: true });
  else blueEd.editor.commands.focus(null, { scrollIntoView: false });
}
async function toggleSourceToHeavyRich(tab: DocTab, targetScroll: number, token: number): Promise<void> {
  pendingToggle = { tab, targetMode: 'rich', token };
  const release = holdDocLoading();
  try {
    await waitForNextPaint();
    if (token !== activationSeq || isClosingWindow || getActiveTab() !== tab || tab.largeFileMode ||
        !usesSource(tab) || isComposing() || !prepareDocument()) return;
    syncActiveTabContent();
    if (!tab.largeFileMode) applySourceToggle(tab, 'rich', targetScroll);
  } finally {
    if (pendingToggle?.token === token) pendingToggle = null;
    release();
  }
}
function toggleSourceMode(): void {
  if (isLargeFile()) return showToast(singleSourceTip);
  const tab = getActiveTab();
  if (!tab || isClosingWindow || (!rightOnly && !prepareDocument()) || isComposing()) return;
  syncActiveTabContent();
  if (tab.largeFileMode) return;
  // 分屏同步开启时，优先沿用对侧互补栏的当前阅读位置，避免切换角色时跳页或被聚焦拉到文末
  const syncedScroll = usesSplit(tab) && settings.splitSyncScroll !== false
    ? (usesSource(tab) ? $('split-preview').scrollTop : $('split-source').scrollTop)
    : null;
  const targetScroll = syncedScroll ?? tab.scrollTop ?? 0;
  const targetMode = usesSource(tab) ? 'rich' : 'source';
  if (pendingToggle?.tab === tab && pendingToggle.targetMode === targetMode && pendingToggle.token === activationSeq) return;
  const token = ++activationSeq;
  if (targetMode === 'rich' && isHeavyRichMount(tab, 'rich')) {
    void toggleSourceToHeavyRich(tab, targetScroll, token);
    return;
  }
  applySourceToggle(tab, targetMode, targetScroll);
}

function toggleSplitPane(force?: boolean): void {
  if (isLargeFile()) return showToast(singleSourceTip);
  const tab = getActiveTab();
  if (!tab || !prepareDocument() || tab.largeFileMode) return;
  const deferred = tab.deferSplitPreview === true;
  // 用户主动点击分屏按钮：清除该标签页的延迟预览标记；即使全局分屏偏好已开着也视为开启本页分屏预览
  if (deferred) tab.deferSplitPreview = false;
  resetSplit();
  lastSource = null;
  splitOpen = force !== undefined ? force : deferred ? true : !splitOpen;
  displayMode(tab);
  syncSplitPane();
  refreshLayout();
}

let splitDiagrams: SplitDiagrams | null = null;
let splitTimer = 0, splitDeadline = 0, composing = false, rightOnly = false;
function clearSplitTimers() {
  window.clearTimeout(splitTimer);
  window.clearTimeout(splitDeadline);
  splitTimer = splitDeadline = 0;
}
function resetSplit() {
  splitDiagrams?.dispose();
  splitDiagrams = null;
  immersivePeek.closeQuickMenu();
  cancelSplit();
  $('split-preview').replaceChildren();
  rightOnly = richScroll.inert = false;
  writeSource(splitSource, '');
  splitScroll.stop();
  serialized = serializedDoc = undefined;
}
function updateSplitControls() {
  const enabled = settings.splitSyncScroll !== false;
  const button = $('btn-split-sync');
  button.classList.toggle('active', enabled);
  button.setAttribute('aria-pressed', String(enabled));
  button.title = enabled ? '关闭同步滚动' : '开启同步滚动';
}
type PendingSplit = { tabId: string; epoch: number; revision: number; side: 0 | 1 };
let pendingSplit: PendingSplit | undefined, splitEpoch = 0;
function cancelSplit() {
  splitEpoch++;
  clearSplitTimers();
  pendingSplit = undefined;
}
function scheduleSplit(side: 0 | 1) {
  const tab = getActiveTab();
  if (!tab || !usesSplit(tab)) return;
  splitScroll.editing(side);
  const epoch = splitEpoch;
  pendingSplit = { tabId: tab.id, epoch, revision: tab.editRevision, side };
  if (isComposing()) return;
  const flush = () => { if (epoch === splitEpoch) flushSplit(); };
  window.clearTimeout(splitTimer);
  splitTimer = window.setTimeout(flush, 80);
  if (!splitDeadline) splitDeadline = window.setTimeout(flush, 320);
}
function flushSplit(): boolean {
  const job = pendingSplit;
  if (!job) return true;
  if (isComposing()) return false;
  const tab = getActiveTab();
  if (!tab || job.epoch !== splitEpoch || tab.id !== job.tabId || tab.editRevision !== job.revision) { cancelSplit(); return false; }
  clearSplitTimers();
  const md = getCurrentMarkdown();
  cancelSplit();
  tab.content = md;
  if (isLargeDocument(md)) {
    if (!hasPendingHtml(tab)) enterLarge(tab, md, job.side ? splitSource : usesSource() ? primarySource : undefined);
    return true;
  }
  if (!tab.savedDoc && tab.dirty && md === tab.savedContent) {
    reconcileEdit(tab, true);
    renderTabBar();
  }
  syncSplitPane(md);
  return true;
}
function updateRight(text: string) {
  const src = splitSource, old = src.value;
  if (old === text) return;
  const { selectionStart, selectionEnd, selectionDirection, scrollTop, scrollLeft } = src;
  let a = 0, b = old.length, c = text.length;
  while (a < b && a < c && old[a] === text[a]) a++;
  while (b > a && c > a && old[b - 1] === text[c - 1]) { b--; c--; }
  const shift = (p: number, end: boolean) => p <= a ? p : p >= b ? p + c - b : end ? c : a;
  writeSource(src, text);
  src.setSelectionRange(shift(selectionStart, false), shift(selectionEnd, selectionEnd !== selectionStart), selectionDirection);
  src.scrollTop = scrollTop;
  src.scrollLeft = scrollLeft;
}
function syncSplitPane(markdown?: string): void {
  if (!usesSplit() || isComposing() || rightOnly) return;
  if (pendingSplit) { flushSplit(); return; }
  const md = markdown ?? getCurrentMarkdown();
  if (isLargeDocument(md)) {
    const tab = getActiveTab()!;
    if (!hasPendingHtml(tab)) enterLarge(tab, md, usesSource() ? primarySource : undefined);
    return;
  }
  let anchors: PreviewAnchor[] = [];
  const showPreview = usesSource();
  const src = $<HTMLTextAreaElement>('split-source');
  const prev = $('split-preview');
  src.classList.toggle('hidden', showPreview);
  prev.classList.toggle('hidden', !showPreview);
  if (!showPreview) {
    updateRight(md);
  } else {
    const path = getActiveTab()?.path ?? null;
    const rendered = renderSplitPreview(md, src => resolveImageDisplaySrc(src, path), getSoftLineBreaks());
    anchors = rendered.anchors;
    const tabId = activeTabId;
    const next: SplitDiagrams = prepareSplitDiagrams(rendered.fragment, anchors, splitDiagrams, {
      tabId, preview: prev,
      isCurrent: () => splitDiagrams === next && usesSplit() && usesSource() && activeTabId === tabId,
    });
    splitDiagrams?.dispose();
    splitDiagrams = next;
    prev.replaceChildren(rendered.fragment);
    next.start();
  }
  if (settings.splitSyncScroll === false) return;
  const lines = showPreview ? [] : original?.doc === blueEd.editor.state.doc
    ? matchSourceBlocks(md, blueEd.editor.getJSON()) : richSnapshot().blockLines;
  splitScroll.attach(showPreview ? primarySource : richScroll, showPreview ? prev : src,
    () => showPreview ? [] : blueEd.blockAnchors(lines), anchors);
}

// ---------- 字数与大纲 ----------
let metaTimer: number | undefined;
function scheduleMetaRefresh(): void {
  window.clearTimeout(metaTimer);
  if (isLargeFile()) return;
  metaTimer = window.setTimeout(refreshWordsAndOutline, 220);
}

function refreshWordsAndOutline(): void {
  const tab = getActiveTab();
  if (tab?.largeFileMode) {
    $('stat-words').textContent = '大文件 · 源码 · 手动保存';
    $('stat-words').title = tab.diskBytes != null ? `磁盘大小 ${(tab.diskBytes / 1e6).toFixed(1)} MB` : `${primarySource.textLength} 个字符`;
    $('stat-read').textContent = '';
    renderOutline();
    return;
  }
  $('stat-words').title = '';
  const plain = usesSource() ? $<HTMLTextAreaElement>('source-editor').value : blueEd.editor.getText();
  const { chars, minutes } = countDocumentWords(plain);
  $('stat-words').textContent = `${chars.toLocaleString()} 字`;
  $('stat-read').textContent = `预计阅读 ${minutes} 分钟`;
  if (!$('pane-outline').classList.contains('hidden')) {
    renderOutline();
  }
}

function sourceHeadings() {
  if (isLargeFile()) return [];
  const md = getCurrentMarkdown();
  const starts = lineStarts(md);
  return extractPeekTargets(md).filter(t => t.kind === 'heading').map(t => ({ level: t.level, text: t.label, pos: starts[t.sourceLine] }));
}

function renderOutline(): void {
  const ul = $('outline-list');
  ul.innerHTML = '';
  if (isLargeFile()) { ul.innerHTML = '<li class="empty-tip">大文件已暂停大纲</li>'; return; }
  const heads = usesSource() ? sourceHeadings() : blueEd.getHeadings();
  if (!heads.length) {
    ul.innerHTML = '<li class="empty-tip">当前文档暂无标题</li>';
    return;
  }
  for (const h of heads) {
    const li = document.createElement('li');
    li.className = `lv${Math.min(4, h.level)}`;
    li.textContent = h.text;
    li.title = h.text;
    li.addEventListener('click', () => usesSource() ? selectSourceRange(h.pos, h.pos) : blueEd.scrollToPos(h.pos));
    ul.appendChild(li);
  }
}

// ---------- 其他高频动作 ----------
function runCnTypography(): void {
  if (isComposing()) {
    showToast('请先完成输入');
    return;
  }
  if (isLargeFile()) return showToast(singleSourceTip);
  if (usesSource()) {
    showToast('请切回所见即所得模式执行可撤销排版修正');
    return;
  }
  const count = applyCnTypographyToEditor(blueEd.editor);
  showToast(count ? `中文排版修正完成：${count} 处（可按 Ctrl+Z 撤销）` : '当前排版已很规范，无需修正');
}

/** 写入剪贴板并给出结果提示，失败时不再静默吞掉 */
async function copyTextToClipboard(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    showToast('已复制选区为 Markdown 源码');
  } catch (err) {
    console.error('写入剪贴板失败：', err);
    showToast('复制失败，请检查剪贴板权限后重试');
  }
}

async function copySelectionAsMarkdown(): Promise<void> {
  const src = selectionSource();
  if (src) {
    const selected = src.value.slice(src.selectionStart, src.selectionEnd);
    if (!selected) return;
    await copyTextToClipboard(selected);
    return;
  }
  const { from, to, empty } = blueEd.editor.state.selection;
  if (empty) return;
  const slice = blueEd.editor.state.doc.slice(from, to);
  const nodes = slice.content.toJSON() as unknown[];
  // 选区落在单个段落内部时 slice 里只有行内节点，补一层段落才能被 Markdown 序列化器识别
  const content = slice.content.firstChild?.isInline ? [{ type: 'paragraph', content: nodes }] : nodes;
  const md = editorJsonToMarkdown({ type: 'doc', content: content as never });
  if (md.trim()) await copyTextToClipboard(md.trimEnd());
}

async function pickAndOpenFile(): Promise<void> {
  // 选中的文件完成打开（或用户取消）后才结束选择器忙期，避免外部队列抢先启动后又被新打开取消
  await withNativePicker(async () => {
    const p = await bridge.pickOpenFile();
    if (p) await openFileByPath(p);
  });
}

async function openWorkspaceFolder(dir: string, { persist }: { persist: boolean }): Promise<void> {
  workspaceUserManaged = true;
  toggleSidebar(true, persist);
  switchSidebarPane('files', { persist, autoFocus: false, byUser: true });
  await setWorkspaceDir(dir);
}

function closeCurrentFolder(): void {
  const hadWorkspace = hasWorkspaceDir();
  closeWorkspaceDir();
  showToast(hadWorkspace ? '已关闭当前文件夹' : '当前未打开文件夹');
}

async function pickAndOpenFolder(): Promise<void> {
  await withNativePicker(async () => {
    const dir = await bridge.pickFolder();
    if (dir) await openWorkspaceFolder(dir, { persist: false });
  });
}

// ---------- 绑定全部 UI 事件与快捷键 ----------
function bindEvents(): void {
  bindWindowControls();
  bindWidthResizers();
  bindWidthPopover();
  bindSkinControls();
  bindCustomCssControls();
  bindPublishDialogEvents();
  bindHistoryDialogEvents();
  bindUpdateDialogEvents();
  bindHelpDialogEvents();
  bindExternalChangeBanner();
  bindFileTreeEvents();
  bindFindAndCmdEvents();
  bindSplitPreviewLinks();
  bindSettingsDialogEvents();

  // 对话框关闭按钮与 closedby 低版本兼容兜底
  document.querySelectorAll<HTMLElement>('[data-close-dialog]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.closeDialog!;
      $<HTMLDialogElement>(id).close();
    });
  });

  if (!('closedBy' in HTMLDialogElement.prototype)) {
    document.querySelectorAll<HTMLDialogElement>('dialog[closedby="any"]').forEach((dialog) => {
      let activeOutsidePointerId: number | null = null;
      const isOut = (e: PointerEvent) => {
        const r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      dialog.addEventListener('pointerdown', (e) => {
        const outside = e.isPrimary && e.button === 0 && dialog.open
          && dialog.getAttribute('closedby') === 'any' && isOut(e);
        activeOutsidePointerId = outside ? e.pointerId : null;
      });
      dialog.addEventListener('pointerup', (e) => {
        const startedOutside = activeOutsidePointerId !== null && e.pointerId === activeOutsidePointerId;
        activeOutsidePointerId = null;
        if (startedOutside && dialog.open && isOut(e) && dialog.getAttribute('closedby') === 'any') dialog.close();
      });
      dialog.addEventListener('pointercancel', () => {
        activeOutsidePointerId = null;
      });
      dialog.addEventListener('close', () => {
        activeOutsidePointerId = null;
      });
    });
  }

  for (const btn of [peekTrigger, $('btn-immersive')]) btn.addEventListener('mousedown', e => e.preventDefault());
  peekTrigger.addEventListener('click', togglePeek);
  $('btn-immersive').addEventListener('click', () => toggleImmersive());
  $('btn-sidebar').addEventListener('click', () => toggleSidebar());
  $('btn-new-tab').addEventListener('click', () => createUserTab({ title: '未命名.md', content: '' }));
  $('btn-cmd').addEventListener('click', () => openCmdPalette());
  $('btn-split').addEventListener('click', () => toggleSplitPane());
  $('btn-source').addEventListener('click', toggleSourceMode);
  $('btn-publish').addEventListener('click', () => openPublishDialog('wechat'));
  $('btn-settings').addEventListener('click', () => void openSettingsDialog());
  $('btn-help').addEventListener('click', openHelpDialog);
  $('btn-version').addEventListener('click', () => void openUpdateDialog(true));

  $('btn-open-file').addEventListener('click', () => void pickAndOpenFile());
  $('btn-open-folder').addEventListener('click', () => void pickAndOpenFolder());
  $('btn-close-folder').addEventListener('click', () => closeCurrentFolder());

  const sidebarTabs = [...document.querySelectorAll<HTMLElement>('.stab')];
  sidebarTabs.forEach((btn, index) => {
    btn.setAttribute('aria-controls', `pane-${btn.dataset.pane}`);
    btn.addEventListener('keydown', e => {
      if (e.isComposing || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
      e.preventDefault();
      const count = sidebarTabs.length;
      const next = e.key === 'Home' ? 0 : e.key === 'End' ? count - 1 : (index + count + (e.key === 'ArrowLeft' ? -1 : 1)) % count;
      switchSidebarPane(normalizeSidebarPane(sidebarTabs[next].dataset.pane), { persist: true, autoFocus: false });
      sidebarTabs[next].focus();
    });
    btn.addEventListener('click', () =>
      switchSidebarPane(normalizeSidebarPane(btn.dataset.pane), { persist: true, autoFocus: true })
    );
  });

  if (!isTauri()) {
    window.addEventListener('dragover', e => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault(); });
    window.addEventListener('drop', async e => {
      const files = Array.from(e.dataTransfer?.files ?? []);
      if (!files.some(f => /\.(md|markdown|mdown|txt)$/i.test(f.name))) return;
      e.preventDefault();
      e.stopPropagation();
      userNavSeq++;
      if (files.length > 100) return showToast('一次拖入的项目太多，请分批打开');
      const blocked = () => isClosingWindow || isComposing() || !!document.querySelector('dialog[open]');
      const seen = new Set<File>();
      const opened: DocTab[] = [];
      let large = 0;
      try {
        for (const file of files) {
          if (blocked() || seen.size === 20) break;
          if (seen.has(file) || !/\.(md|markdown|mdown|txt)$/i.test(file.name)) continue;
          seen.add(file);
          if (file.size > MAX_FILE_BYTES) { large++; continue; }
          let text: string;
          try {
            text = await file.text();
          } catch {
            showToast('读取文件失败，请重新打开');
            continue;
          }
          if (blocked() || !prepareDocument()) break;
          if (utf8Bytes(text) > MAX_FILE_BYTES) { large++; continue; }
          const pending = appendTabWithStatus({
            title: file.name, content: text.replace(/\r\n?/g, '\n'), diskBytes: file.size,
            eol: text.includes('\r\n') ? 'CRLF' : 'LF',
          });
          const { tab } = pending;
          // 逐篇等待复杂文档弹窗，确保后续文件不会被弹窗拦住而漏开
          if (needsComplexPrompt(tab)) {
            const token = ++activationSeq;
            const choice = await chooseComplexityOnce(tab);
            if (token !== activationSeq || !tabs.includes(tab) || isClosingWindow || isComposing()) {
              dropPendingTab(pending, token);
              break;
            }
            applyComplexityChoice(tab, choice);
          }
          opened.push(tab);
        }
      } finally {
        if (large) showToast(`已跳过 ${large} 个超过 10 MB 的文件`);
      }
      // 所有合法文件都已按顺序建好标签，只激活最后一篇成功打开的文件，重稿不会抢回焦点
      const last = opened[opened.length - 1];
      if (last && tabs.includes(last) && !isClosingWindow && !isComposing()) {
        const activated = await activateTabInteractive(last.id);
        if (activated && getActiveTab() === last) preferOutlineForSingleFile();
        if (!activated && tabs.length) renderTabBar();
      } else if (opened.length) renderTabBar();
    }, true);
  }
  // 每次合成都持有独立对象，上一轮的延迟回调不能提交下一轮的输入。
  let composition: { tab: DocTab; el: EventTarget; revision: number } | undefined;
  function onSourceInput(src: HTMLTextAreaElement): void {
    const tab = getActiveTab();
    if (!tab || (src === primarySource ? !usesSource() : !usesSplit() || usesSource())) return;
    markSourceChanged(src);
    if (pendingSplit?.side === 0 && src === splitSource) cancelSplit();
    tab.content = src.value;
    if (!isComposing() && !tab.largeFileMode) {
      if (isLargeDocument(tab.content)) enterLarge(tab, tab.content, src);
      else if (src === splitSource) reloadRight(tab);
    }
    const pending = composition;
    const ownInput = pending && pending.tab === tab && pending.el === src && pending.revision === tab.editRevision;
    recordEdit(tab, true);
    if (ownInput) pending.revision = tab.editRevision;
    if (tab.largeFileMode || rightOnly) resetFindHits();
  }
  function reloadRight(tab: DocTab) {
    try {
      loadRichText(tab.content, richScroll.scrollTop);
      rightOnly = richScroll.inert = false;
    } catch {
      rightOnly = richScroll.inert = true;
      splitScroll.stop();
      showToast('预览失败，右栏已保留完整源码，请切到源码继续编辑');
    }
  }
  for (const src of [primarySource, splitSource]) src.addEventListener('input', () => onSourceInput(src));
  for (const [side, el] of [richScroll, splitSource].entries()) {
    for (const event of ['pointerdown', 'focus', 'beforeinput']) el.addEventListener(event, e => {
      if (rightOnly || !usesSplit() || usesSource() || pendingSplit?.side === side || (!side && !pendingSplit)) return;
      if (!prepareDocument() || !usesSplit()) {
        e.preventDefault();
        if (event === 'focus' && side) splitSource.blur();
      }
    }, true);
  }
  for (const el of [primarySource, richScroll, splitSource]) {
    el.addEventListener('compositionstart', () => {
      flushSplit();
      const tab = getActiveTab();
      if (!tab) return;
      composition = { tab, el, revision: tab.editRevision };
      composing = true;
      stopAuto(tab);
      clearSplitTimers();
    }, true);
    el.addEventListener('compositionend', () => {
      const pending = composition;
      if (!pending || pending.el !== el) return;
      const { tab } = pending;
      const finish = () => {
        if (pending !== composition) return;
        if (blueEd.editor.view.composing) { window.setTimeout(finish, 10); return; }
        composition = undefined;
        composing = false;
        try {
          if (tab !== getActiveTab() || (el === splitSource && (pending.revision !== tab.editRevision || !usesSplit(tab) || usesSource(tab)))) return;
          if (el instanceof HTMLTextAreaElement) {
            if (tab.content !== el.value) onSourceInput(el);
            else if (!tab.largeFileMode && isLargeDocument(el.value, tab.diskBytes)) enterLarge(tab, el.value, el);
            else if (el === splitSource && pendingSplit?.side === 1) reloadRight(tab);
          }
          flushSplit();
          if (pendingLineBreakRefresh) applyLineBreakDisplay();
          scheduleAuto(tab);
        } finally {
          // 组字结束后唤醒因输入法组字而暂缓的外部打开队列
          wakePendingExternalFiles();
        }
      };
      // textarea 的末次 input 可能晚于微任务，下一任务再切换视图。
      if (el === splitSource) window.setTimeout(finish, 0);
      else queueMicrotask(finish);
    });
  }
  for (const kind of ['paste', 'drop'] as const) richScroll.addEventListener(kind, event => {
    const e = event as ClipboardEvent | DragEvent;
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || usesSource()) return;
    const data = 'clipboardData' in e ? e.clipboardData : e.dataTransfer;
    if (!data?.getData || data.files?.length) return;
    const text = data.getData('text/plain');
    if (isLargeDocument(text)) {
      if (kind === 'paste') return;
      const drop = e as DragEvent;
      const view = blueEd.editor.view;
      const pos = !view.dragging && view.posAtCoords({ left: drop.clientX, top: drop.clientY });
      if (pos) handleLargePaste(text, pos.pos);
      else showToast(pasteTip);
    } else if (isLargeDocument(data.getData('text/html') || '')) showToast(pasteTip);
    else return;
    e.preventDefault();
    e.stopPropagation();
  }, true);

  // 专注模式打字退隐：编辑器按键即触发淡出，移动鼠标超过阈值或移入顶底栏复原
  $('editor-mount').addEventListener('keydown', (e) => {
    if (!focusMode || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key.length === 1 || e.key === 'Backspace' || e.key === 'Enter' || e.key === 'Delete') {
      markTypingActivity();
    }
  });
  $('topbar').addEventListener('mouseenter', clearTypingState);
  $('topbar').addEventListener('focusin', clearTypingState);
  $('statusbar').addEventListener('mouseenter', clearTypingState);
  $('statusbar').addEventListener('focusin', clearTypingState);
  window.addEventListener('mousemove', (e) => {
    if (!document.body.classList.contains('is-typing')) {
      lastTypingPointer = null;
      return;
    }
    if (!lastTypingPointer) {
      lastTypingPointer = { x: e.clientX, y: e.clientY };
      return;
    }
    if (Math.hypot(e.clientX - lastTypingPointer.x, e.clientY - lastTypingPointer.y) > 24) {
      clearTypingState();
    }
  });

  $('btn-split-sync').addEventListener('click', () => {
    if (!usesSplit() || !prepareDocument() || !usesSplit()) return;
    settings.splitSyncScroll = settings.splitSyncScroll === false;
    updateSplitControls();
    void bridge.settingsSet({ splitSyncScroll: settings.splitSyncScroll });
    splitScroll.stop(false);
    if (settings.splitSyncScroll) syncSplitPane();
  });

  // 发布弹窗内整理中文排版（保留快捷键 Ctrl+Shift+T 与命令面板入口，整理后立即刷新发布预览）
  $('btn-cn-fix').addEventListener('click', () => {
    runCnTypography();
    if ($<HTMLDialogElement>('publish-dialog').open) {
      $('pub-platform').dispatchEvent(new Event('change'));
    }
  });
  $('btn-focus').addEventListener('click', () => setFocusMode(!focusMode));
  $('btn-soft-line-breaks').addEventListener('click', () => setSoftLineBreaks(!getSoftLineBreaks()));
  $('btn-typewriter').addEventListener('click', () => setTypewriterMode(!typewriterMode));
  $('btn-history').addEventListener('click', () => void openHistoryDialog());
  // Ctrl/Cmd + 鼠标滚轮调节文档显示字号（拦截 WebView2 默认整页缩放）
  window.addEventListener(
    'wheel',
    (e: WheelEvent) => {
      // 图表预览等区域已经自行处理缩放的滚轮事件不再改动正文字号
      if (e.defaultPrevented || !(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      // 模态弹窗打开时只拦默认页面缩放，避免误改正文大小
      if (document.querySelector('dialog[open]')) {
        wheelZoomAccum = 0;
        return;
      }
      let dy = e.deltaY;
      if (e.deltaMode === WheelEvent.DOM_DELTA_LINE) dy *= 16;
      else if (e.deltaMode === WheelEvent.DOM_DELTA_PAGE) dy *= 100;
      if (!dy) return;

      // 普通鼠标滚轮单格（通常 |dy| >= 40）直接稳步进 1px；触控板小增量累加到阈值再步进
      if (Math.abs(dy) >= 40) {
        wheelZoomAccum = 0;
        stepEditorFontSize(dy < 0 ? 1 : -1);
      } else {
        if ((wheelZoomAccum > 0 && dy < 0) || (wheelZoomAccum < 0 && dy > 0)) {
          wheelZoomAccum = 0;
        }
        wheelZoomAccum += dy;
        if (Math.abs(wheelZoomAccum) >= WHEEL_ZOOM_THRESHOLD) {
          const dir = wheelZoomAccum < 0 ? 1 : -1;
          wheelZoomAccum = 0;
          stepEditorFontSize(dir);
        }
      }
    },
    { passive: false }
  );

  const saveOnBlur = () => tabs.forEach(triggerAuto);
  window.addEventListener('blur', saveOnBlur);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) saveOnBlur();
    else checkDiagramDate();
  });
  // 浏览器预览仍保留关闭提示，桌面端由窗口关闭请求统一处理。
  window.addEventListener('beforeunload', (e) => {
    if (isClosingWindow) return;
    flushEditorFontSizeSave();
    flushEditorLineHeightSave();
    if (tabs.some((t) => t.dirty || t.missingOnDisk || hasPendingHtml(t))) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  // HTML 输入框会拦截冒泡，只在捕获阶段接管文档快捷键。
  richScroll.addEventListener('keydown', e => {
    if (!(e.target instanceof HTMLTextAreaElement) || !e.target.matches('.raw-html-source') ||
        !(e.ctrlKey || e.metaKey) || e.altKey || composing || e.isComposing || e.keyCode === 229 || isClosingWindow) return;
    const key = e.key.toLowerCase();
    if (key !== 's' && (e.shiftKey || !['w', '/'].includes(key))) return;
    e.preventDefault();
    if (key === 's') void saveActiveTab(e.shiftKey);
    else if (key === 'w') void closeTab(activeTabId);
    else toggleSourceMode();
  }, true);

  // Ctrl/⌘+P 单独放在 window 捕获阶段：HTML 源码框、公式输入框与语言搜索框都会拦截冒泡，
  // 捕获阶段能保证它们里面按打印快捷键也进入统一的排版打印入口；弹窗打开时仍由 deferToDialog 拦截。
  window.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229 || composing || e.defaultPrevented || deferToDialog(e) || isClosingWindow) return;
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'p') {
      e.preventDefault();
      void printCurrentDocument();
    }
  }, true);

  // 全局快捷键
  window.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229 || composing || e.defaultPrevented || deferToDialog(e) || isClosingWindow) return;
    const mod = e.ctrlKey || e.metaKey;
    const documentBlocked = !bootReady || isMathPopoverOpen() || isSlashMenuOpen();
    // 启动恢复完成前或公式浮层/斜杠菜单打开期间，拦下依赖文档的快捷键，与原生菜单动作的保护保持一致
    if (documentBlocked && isDocumentShortcut(e, mod)) {
      e.preventDefault();
      return;
    }
    if (bootReady && !isMathPopoverOpen() && !isSlashMenuOpen()) {
      if (mod && e.key.toLowerCase() === 'j' && (isFindBarFocused() || blueEd.editor.view.composing)) return;
      if (!isLargeFile() && immersivePeek.handleKeyDown(e)) return;
      if (e.key === 'F11' && !mod && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        if (!e.repeat) toggleImmersive();
        return;
      }
      if (mod && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'p') {
        e.preventDefault();
        openCmdPalette();
        return;
      }
    }
    if (mod && e.altKey && e.shiftKey && (e.key === '0' || e.code === 'Digit0')) {
      // 盲操急救：无视样式状态，直接清空外部主题和内联 CSS
      e.preventDefault();
      resetCustomAppearance();
    } else if (e.key === 'F1') {
      e.preventDefault();
      openHelpDialog();
    } else if (mod && !e.shiftKey && !e.altKey && e.key === ',') {
      e.preventDefault();
      void openSettingsDialog();
    } else if (mod && !e.altKey && (e.key === '=' || e.key === '+' || e.code === 'NumpadAdd')) {
      e.preventDefault();
      if (!document.querySelector('dialog[open]')) stepEditorFontSize(1);
    } else if (mod && !e.altKey && (e.key === '-' || e.key === '_' || e.code === 'NumpadSubtract')) {
      e.preventDefault();
      if (!document.querySelector('dialog[open]')) stepEditorFontSize(-1);
    } else if (mod && !e.shiftKey && !e.altKey && (e.key === '0' || e.code === 'Numpad0')) {
      e.preventDefault();
      if (!document.querySelector('dialog[open]')) resetEditorFontSize();
    } else if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      openCmdPalette();
    } else if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
      e.preventDefault();
      void saveActiveTab(false);
    } else if (mod && e.shiftKey && e.key.toLowerCase() === 's') {
      e.preventDefault();
      void saveActiveTab(true);
    } else if (mod && !e.shiftKey && e.key.toLowerCase() === 'o') {
      e.preventDefault();
      void pickAndOpenFile();
    } else if (mod && !e.shiftKey && e.key.toLowerCase() === 'n') {
      e.preventDefault();
      createUserTab({ title: '未命名.md', content: '' });
    } else if (mod && !e.shiftKey && e.key.toLowerCase() === 'w') {
      e.preventDefault();
      void closeTab(activeTabId);
    } else if (mod && !e.shiftKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      immersivePeek.closeQuickMenu();
      openFindBar();
    } else if (mod && e.shiftKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      toggleSidebar(true, false);
      switchSidebarPane('search', { persist: false, autoFocus: true, byUser: true });
    } else if (mod && !e.shiftKey && e.key.toLowerCase() === 'b') {
      // 编辑区外 Ctrl+B 切换侧栏（编辑区内留给加粗）
      if (!document.activeElement?.closest('.ProseMirror')) {
        e.preventDefault();
        toggleSidebar();
      }
    } else if (mod && e.key === '\\') {
      e.preventDefault();
      toggleSplitPane();
    } else if (mod && e.key === '/') {
      e.preventDefault();
      toggleSourceMode();
    } else if (mod && e.shiftKey && e.key.toLowerCase() === 't') {
      e.preventDefault();
      runCnTypography();
    } else if (mod && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'd') {
      e.preventDefault();
      toggleLightDarkSkin();
    } else if (
      (e.key === 'F2' || e.key === 'Delete') &&
      !mod &&
      !e.shiftKey &&
      !e.altKey &&
      !document.querySelector('dialog[open]') &&
      !document.activeElement?.closest('.ProseMirror, input, textarea, select, [contenteditable="true"]') &&
      !immersiveMode && !immersivePeek.isQuickMenuOpen() &&
      !$('sidebar').classList.contains('hidden') &&
      !$('pane-files').classList.contains('hidden') &&
      getSelectedTree().path &&
      getSelectedTree().kind
    ) {
      e.preventDefault();
      const selected = getSelectedTree();
      if (e.key === 'F2') startInlineTreeRename(selected.path!, selected.kind!);
      else void deleteTreeItem(selected.path!, selected.kind!);
    } else if (mod && e.shiftKey && e.key.toLowerCase() === 'c') {
      e.preventDefault();
      openPublishDialog('wechat');
    } else if (mod && e.altKey && e.key.toLowerCase() === 'c') {
      e.preventDefault();
      void copySelectionAsMarkdown();
    }
  });
}

/** 依赖当前文档或标签页的原生菜单动作：启动恢复结束前先忽略，避免刚操作就被会话恢复覆盖 */
const DOCUMENT_MENU_ACTIONS = new Set([
  'print', 'new-tab', 'open-file', 'open-folder', 'close-tab', 'close-folder',
  'save', 'save-as', 'reveal-finder', 'publish-wechat', 'publish-card', 'export-doc',
  'quick-open', 'find', 'workspace-search', 'outline', 'copy-md', 'cn-typography',
  'source-mode', 'split', 'immersive',
]);
/** HTML 源码框编辑期间仍允许的菜单动作：与 richScroll 捕获阶段放行的快捷键保持一致，另保留打印 */
const RAW_HTML_MENU_ACTIONS = new Set(['save', 'save-as', 'close-tab', 'source-mode', 'print']);

/** 是否有原生模态弹窗打开（与 deferToDialog 口径一致） */
function hasOpenDialog(): boolean {
  return !!document.querySelector('dialog[open]');
}
/** 公式浮层是否打开：#math-popover 用 hidden 类控制显隐，避免误伤同样带 role="dialog" 的普通浮层 */
function isMathPopoverOpen(): boolean {
  const pop = document.getElementById('math-popover');
  return !!pop && !pop.classList.contains('hidden');
}
/** 斜杠菜单是否打开 */
function isSlashMenuOpen(): boolean {
  const menu = document.getElementById('slash-menu');
  return !!menu && !menu.classList.contains('hidden');
}
/**
 * 会离开当前文档、关闭标签或改动文档的全局快捷键：与下方快捷键分支及原生菜单里的文档类动作一一对应，
 * 供启动恢复未完成或公式浮层/斜杠菜单打开时统一跳过，不误伤浮层自身按键与窗口级安全按键。
 */
function isDocumentShortcut(e: KeyboardEvent, mod: boolean): boolean {
  if (!mod) return false;
  if (e.key === '\\' || e.key === '/') return true;
  const key = e.key.toLowerCase();
  if (key === 's' && e.shiftKey) return true;
  if (key === 'f' && e.shiftKey) return true;
  if (key === 't' && e.shiftKey) return true;
  if (key === 'c' && (e.shiftKey || e.altKey)) return true;
  if (['o', 'n', 'w', 'f'].includes(key) && !e.shiftKey) return true;
  if ((key === 'k' || key === 's') && !e.shiftKey && !e.altKey) return true;
  return false;
}
/** 当前焦点所在的专用编辑框：会拦截冒泡的 HTML 源码框 / 代码语言搜索框 */
function focusedSpecialField(): 'raw-html' | 'code-lang' | null {
  const active = document.activeElement;
  if (!(active instanceof Element)) return null;
  if (active.closest('.raw-html-source')) return 'raw-html';
  if (active.closest('.code-lang-search')) return 'code-lang';
  return null;
}

/** macOS 原生菜单动作统一分发：动作函数与全局快捷键共用状态检查，弹窗打开时一律忽略（与 deferToDialog 语义一致） */
function runMenuAction(action: string): void {
  if (isClosingWindow || hasOpenDialog() || isComposing()) return;
  const documentAction = DOCUMENT_MENU_ACTIONS.has(action);
  if (!bootReady && documentAction) return;
  if (documentAction) {
    // 专用编辑框会拦下快捷键：HTML 源码框只放行保存/关闭/切模式与打印，语言搜索框只放行打印
    const field = focusedSpecialField();
    if (field === 'raw-html' && !RAW_HTML_MENU_ACTIONS.has(action)) return;
    if (field === 'code-lang' && action !== 'print') return;
    // 公式浮层与斜杠菜单打开时，除打印外的文档动作都可能离开当前编辑现场
    if (action !== 'print' && (isMathPopoverOpen() || isSlashMenuOpen())) return;
  }
  switch (action) {
    case 'print':
      void printCurrentDocument();
      break;
    case 'check-updates':
      void openUpdateDialog(true);
      break;
    case 'settings':
      void openSettingsDialog();
      break;
    case 'new-tab':
      createUserTab({ title: '未命名.md', content: '' });
      break;
    case 'open-file':
      void pickAndOpenFile();
      break;
    case 'open-folder':
      void pickAndOpenFolder();
      break;
    case 'quick-open':
      openCmdPalette();
      break;
    case 'reveal-finder': {
      const path = getActiveTab()?.path;
      if (path) {
        void bridge.revealItemInDir(path).catch((err) => {
          console.error('在访达中显示失败：', err);
          showToast(`在访达中显示失败: ${err}`);
        });
      } else showToast('当前文档尚未保存到磁盘，无处定位');
      break;
    }
    case 'save':
      void saveActiveTab(false);
      break;
    case 'save-as':
      void saveActiveTab(true);
      break;
    case 'publish-wechat':
      openPublishDialog('wechat');
      break;
    case 'publish-card':
      openPublishDialog('card');
      break;
    case 'export-doc':
      openPublishDialog('export');
      break;
    case 'close-tab':
      void closeTab(activeTabId);
      break;
    case 'close-folder':
      closeCurrentFolder();
      break;
    case 'find':
      immersivePeek.closeQuickMenu();
      openFindBar();
      break;
    case 'workspace-search':
      toggleSidebar(true, false);
      switchSidebarPane('search', { persist: false, autoFocus: true, byUser: true });
      break;
    case 'outline':
      // 与 ⌘J 快捷键守卫一致：查找条聚焦或输入法组合中时不抢焦点
      if (!isFindBarFocused() && !blueEd.editor.view.composing) togglePeek();
      break;
    case 'copy-md':
      void copySelectionAsMarkdown();
      break;
    case 'cn-typography':
      runCnTypography();
      break;
    case 'source-mode':
      toggleSourceMode();
      break;
    case 'split':
      toggleSplitPane();
      break;
    case 'skin':
      toggleLightDarkSkin();
      break;
    case 'zoom-in':
      stepEditorFontSize(1);
      break;
    case 'zoom-out':
      stepEditorFontSize(-1);
      break;
    case 'zoom-reset':
      resetEditorFontSize();
      break;
    case 'immersive':
      toggleImmersive();
      break;
    case 'help':
      openHelpDialog();
      break;
    case 'repo':
      void openProjectRepo().catch((err) => {
        console.error('打开仓库链接失败：', err);
        showToast('打开仓库链接失败，请检查默认浏览器后重试');
      });
      break;
  }
}

function showRestoreNotes(results: ReadResult<unknown>[]): void {
  const skipped = results.filter(r => r.status === 'not_found' || r.status === 'timeout_or_error').length;
  const tooLarge = results.filter(r => r.status === 'too_large').length;
  const notes = [skipped && `有 ${skipped} 个文件或文件夹已移动或无法访问，已自动跳过`,
    tooLarge && `已跳过 ${tooLarge} 个超过 10 MB 的文件`, results.some(r => r.status === 'large_skipped') && '其余大文件请手动打开'].filter(Boolean);
  if (notes.length) showToast(notes.join('。'));
}

/** 等首帧画完再在后台执行；无 rAF 或测试桩不回调时安全降级；窗口在后台 rAF 暂停时由有界后备定时器兜底 */
function scheduleAfterPaint(task: () => void): () => void {
  let started = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rafId: number | undefined;
  const cancelRaf = () => {
    if (rafId !== undefined && typeof cancelAnimationFrame === 'function') {
      try { cancelAnimationFrame(rafId); } catch { /* 已触发或测试桩不可用 */ }
    }
    rafId = undefined;
  };
  const start = () => {
    if (started) return;
    started = true;
    if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
    cancelRaf();
    task();
  };
  if (typeof requestAnimationFrame === 'function') {
    try {
      const id = requestAnimationFrame(() => {
        if (started) return;
        // rAF 后让出一个宏任务，确保首帧真实绘制后再开始后台恢复
        if (timer !== undefined) clearTimeout(timer);
        timer = setTimeout(start, 0);
      });
      if (typeof id === 'number' && id > 0) rafId = id;
    } catch { /* 无 rAF 时直接走后备定时器 */ }
  }
  timer = setTimeout(start, rafId !== undefined ? BACKGROUND_RESTORE_FALLBACK_MS : 0);
  return () => {
    if (started) return;
    started = true;
    if (timer !== undefined) clearTimeout(timer);
    cancelRaf();
  };
}

/** 外部启动目标全部失败时临时建的欢迎页：用户没动过且后台历史恢复成功，就撤掉欢迎页并激活旧活动稿 */
function replaceStartupWelcomeWithHistory(previous: LastSession): void {
  const welcome = startupWelcomeTab;
  if (!welcome) return;
  startupWelcomeTab = null;
  if (!tabs.includes(welcome) || getActiveTab() !== welcome) return;
  if (isClosingWindow || isComposing() || welcome.editRevision > 0 || welcome.dirty || welcome.recoveredFromDraft || welcome.path) return;
  const restored = tabs.filter(tab => tab !== welcome && tab.restoredFromHistory);
  if (!restored.length) return;
  const target = (previous.activePath && restored.find(tab => sameExternalPath(tab.path, previous.activePath))) || restored[0];
  const idx = tabs.indexOf(welcome);
  if (idx < 0) return;
  tabs.splice(idx, 1);
  releaseTab(welcome);
  clearTabDraft(welcome);
  void releaseWatch(welcome.path);
  isolateEditorDuringSwitch();
  activateTab(target.id);
  if (target.path && getActiveTab() === target) preferOutlineForSingleFile({ fromRestore: true });
}

function cancelBackgroundRestore(reason: BackgroundCancelReason): void {
  const bg = backgroundRestore;
  if (bg?.pending) bg.cancel(reason);
}

function insertHistoryTab(tab: DocTab): void {
  const from = tabs.indexOf(tab);
  if (from >= 0) tabs.splice(from, 1);
  // 后台历史标签按原会话顺序排在目标文件标签之前
  const at = tabs.findIndex(t => !t.restoredFromHistory);
  if (at < 0) tabs.push(tab);
  else tabs.splice(at, 0, tab);
}

function readHistoryEntry(path: string, smallOnly?: boolean): Promise<ReadFileResp> {
  return (smallOnly ? bridge.readTextFile(path, true) : bridge.readTextFile(path)).then(file => checkedFile(file, smallOnly));
}

function resumeBackgroundAfterCancelledExit(): void {
  if (!backgroundInterruptedByExit || isClosingWindow || !backgroundPlan) return;
  const plan = backgroundPlan;
  backgroundInterruptedByExit = false;
  if (!isSessionOwner || settings.restoreSession !== true) {
    backgroundPlan = null;
    sessionSaver.resume(null);
    return;
  }
  // 取消退出后沿用原计划及其“用户手动关闭过的路径”，已关掉的历史标签不会复活
  startBackgroundRestore(plan.previous, [], plan.externalOpened, plan.startupOutcomes, plan.closedDuringBackground);
}

function retainUnreadHistory(previous: LastSession, outcomes: ReadOutcomes, closed: string[] = []): void {
  // 已尝试读取只用于去重。未打开的历史文件只在确认缺失或被主动关闭时移除。
  const missing = [...outcomes].filter(([, status]) => status === 'not_found');
  pendingHistoryPaths = previous.files.filter(path =>
    !tabs.some(tab => sameExternalPath(tab.path, path)) &&
    !closed.some(file => sameExternalPath(file, path)) &&
    !missing.some(([file]) => sameExternalPath(file, path)));
  restoreOrderPaths = [...previous.files];
}

function startBackgroundRestore(
  previous: LastSession,
  startupResults: ReadResult<unknown>[],
  externalOpened: boolean,
  startupOutcomes: ReadOutcomes,
  closedPaths: string[] = [],
): void {
  const closedDuringBackground = closedPaths;
  const historyOutcomes: ReadOutcomes = new Map(startupOutcomes);
  backgroundPlan = { previous, externalOpened, startupOutcomes, historyOutcomes, closedDuringBackground };
  pendingHistoryPaths = [];
  restoreOrderPaths = [];
  backgroundInterruptedByExit = false;
  const results: ReadResult<unknown>[] = [...startupResults];
  let cancelled = false;
  let cancelReason: BackgroundCancelReason | null = null;
  let started = false;
  let finished = false;
  let cancelSchedule: (() => void) | null = null;
  /** 本次后台恢复是否真正应用了旧工作区目录（用户手动管理过或中途关闭文件夹都按未恢复处理） */
  let workspaceRestoredByBackground = false;

  const finalize = async (): Promise<void> => {
    if (finished) return;
    finished = true;
    cancelSchedule?.();
    state.pending = false;
    if (backgroundRestore === state) backgroundRestore = null;
    const closing = cancelReason === 'closing' || isClosingWindow;
    // 已开始退出：会话保存器保持暂停，绝不把残缺标签写回原会话文件；保留计划以便退出被取消时接回
    if (closing) return;
    backgroundPlan = null;
    backgroundInterruptedByExit = false;
    if (cancelReason !== 'restore-off') {
      retainUnreadHistory(previous, historyOutcomes, closedDuringBackground);
    }
    if (!hasWorkspaceDir()) void refreshFileTree();
    // 旧工作区由后台成功恢复、且用户期间没动过侧栏页签与文件夹：还原用户原本记住的侧栏页签
    if (workspaceRestoredByBackground && hasWorkspaceDir() && !userChangedSidebarPane && !workspaceUserManaged) {
      switchSidebarPane(normalizeSidebarPane(settings.sidebarPane), { persist: false, autoFocus: false });
    }
    if (cancelReason !== 'restore-off') replaceStartupWelcomeWithHistory(previous);
    sessionSaver.resume(settingRevision ? null : previous);
    if (settingRevision || shouldSaveAfterRestore(results, externalOpened)) onSessionChange();
    showRestoreNotes(results);
    // 后台历史标签全部恢复结束后，再恢复草稿恢复，避免与历史文件重复打开同一篇文档
    await recoverDrafts().catch(err => showToast(`处理未保存草稿失败：${err}`));
  };

  const state: BackgroundRestoreState = {
    pending: true,
    cancel(reason) {
      if (cancelled) return;
      cancelled = true;
      cancelReason = reason;
      if (reason === 'closing') backgroundInterruptedByExit = true;
      cancelSchedule?.();
      // 让仍在等待的旧目录读取失效，迟到的旧工作区结果不会再应用
      if (!hasWorkspaceDir()) void refreshFileTree();
      // 立刻收尾：退出时保持会话暂停；关闭恢复设置时及时恢复保存器并继续草稿恢复
      void finalize();
    },
  };
  backgroundRestore = state;

  cancelSchedule = scheduleAfterPaint(() => {
    if (started || finished) return;
    started = true;
    void (async () => {
      try {
        if (isClosingWindow) { cancelled = true; cancelReason ??= 'closing'; backgroundInterruptedByExit = true; return; }
        if (settings.restoreSession !== true) { cancelled = true; cancelReason ??= 'restore-off'; return; }
        if (previous.workspaceDir && !hasWorkspaceDir() && !workspaceUserManaged) {
          const result = await restoreWorkspaceDir(previous.workspaceDir);
          if (cancelled || isClosingWindow || settings.restoreSession !== true) {
            if (!cancelled) {
              cancelled = true;
              cancelReason = settings.restoreSession !== true ? 'restore-off' : 'closing';
            }
            if (cancelReason === 'closing') backgroundInterruptedByExit = true;
            return;
          }
          workspaceRestoredByBackground = result.status === 'ok' && !workspaceUserManaged &&
            hasWorkspaceDir() && isSamePath(getWorkspaceDir(), previous.workspaceDir);
          results.push(result);
        }
        if (cancelled || isClosingWindow) {
          if (isClosingWindow) { cancelled = true; cancelReason ??= 'closing'; backgroundInterruptedByExit = true; }
          return;
        }
        const history = previous.files.filter(p =>
          ![...startupOutcomes.keys()].some(file => sameExternalPath(file, p)) &&
          !tabs.some(tab => sameExternalPath(tab.path, p)) &&
          !closedDuringBackground.some(file => sameExternalPath(file, p)));
        const restoreStartedAt = Date.now();
        for (const path of history) {
          if (cancelled || isClosingWindow || settings.restoreSession !== true) {
            if (!cancelled) {
              cancelled = true;
              cancelReason = settings.restoreSession !== true ? 'restore-off' : 'closing';
            }
            if (cancelReason === 'closing') backgroundInterruptedByExit = true;
            break;
          }
          if (tabs.some(tab => sameExternalPath(tab.path, path)) || closedDuringBackground.some(file => sameExternalPath(file, path))) continue;
          // 单个文件超时只跳过这一篇，继续读后面的健康文件；总恢复时间到上限后的剩余路径按“尚未尝试”保留
          const remainingBudget = SESSION_RESTORE_BUDGET_MS - (Date.now() - restoreStartedAt);
          const result: ReadResult<ReadFileResp> = remainingBudget <= 0
            ? { status: 'timeout_or_error' }
            : await readWithTimeout(
                () => sameExternalPath(previous.activePath, path) ? readHistoryEntry(path) : readHistoryEntry(path, true),
                undefined,
                Math.min(SESSION_RESTORE_TIMEOUT_MS, remainingBudget));
          // 退出、关闭恢复设置或迟到的结果一律丢弃，绝不偷偷重新打开
          if (cancelled || isClosingWindow || settings.restoreSession !== true) {
            if (!cancelled) {
              cancelled = true;
              cancelReason = settings.restoreSession !== true ? 'restore-off' : 'closing';
            }
            if (cancelReason === 'closing') backgroundInterruptedByExit = true;
            break;
          }
          historyOutcomes.set(path, result.status);
          results.push(result);
          if (result.status !== 'ok') continue;
          const file = result.value;
          if (tabs.some(tab => sameExternalPath(tab.path, file.path)) || closedDuringBackground.some(p => sameExternalPath(p, file.path))) continue;
          const tab = appendTab({ ...file, title: file.name, restoredFromHistory: true });
          // 后台静默恢复的极复杂文档直接安静采用普通源码视图，不弹窗打断当前阅读，也不关自动保存
          if (!tab.largeFileMode) {
            const complexity = tabComplexity(tab);
            if (complexity?.isComplex) {
              tab.complexChoice = 'source';
              tab.viewMode = 'source';
              tab.deferSplitPreview = true;
            }
          }
          insertHistoryTab(tab);
          renderTabBar();
        }
      } catch (err) {
        console.warn('后台恢复上次会话失败', err);
      } finally {
        await finalize();
      }
    })();
  });
}

/** 外部打开的暂时性阻塞状态（不含 bootReady，冷启动循环也可复用）：此时保留队首暂停排空 */
function externalOpenInterrupted(): boolean {
  return isClosingWindow || !!closingTab || fileChanges > 0 || isComposing() || restoringDrafts || nativePickerOpen > 0
    || !!document.querySelector('dialog[open]');
}
function externalQueueBlocked(): boolean {
  return !bootReady || externalOpenInterrupted();
}
function hasExternalOpenWork(): boolean {
  return pendingExternalFiles.length > 0 || windowsTaking || externalDrainPromise !== null;
}
/** 外部文件统一判等：折叠 Windows 合法的 \\?\ 扩展前缀，原路径仍用于实际磁盘读写 */
function sameExternalPath(a?: string | null, b?: string | null): boolean {
  return isSameWindowsExternalPath(a, b);
}

/** 关最后一页退出被拦下后：等外部取件与打开队列真正清空，仍无标签时才补回空白页 */
function settleDeferredBlankTab(): void {
  if (!deferredBlankAfterLastTab) return;
  if (isClosingWindow || tabs.length) {
    deferredBlankAfterLastTab = false;
    return;
  }
  if (hasExternalOpenWork() || externalQueueBlocked()) return;
  deferredBlankAfterLastTab = false;
  createTab({ title: '未命名.md', content: '' });
}

/** 唤醒被暂时性状态暂停的外部打开队列；仍处于忙状态时安静返回，等下一个恢复点再来 */
function wakePendingExternalFiles(): void {
  if (externalQueueBlocked()) return;
  if (pendingExternalFiles.length) {
    if (!externalDrainPromise) void drainPendingExternalFiles();
    return;
  }
  if (!windowsTaking && !externalDrainPromise) settleDeferredBlankTab();
}

const WINDOWS_TAKE_RETRY_LIMIT = 2;
const WINDOWS_TAKE_RETRY_DELAY_MS = 80;

/**
 * Windows 原生热打开取件：app:open-files 事件只是一次取件提醒，通过 taking/takeAgain 合并并发提醒，
 * 一次性把 Rust pending 取回并追加到前端队列，绝不把事件 payload 与命令返回值重复入队。
 */
function takeWindowsOpenFiles(): Promise<void> {
  if (!isWindowsDesktop()) return Promise.resolve();
  if (windowsTaking) {
    windowsTakeAgain = true;
    return windowsTakePromise ?? Promise.resolve();
  }
  windowsTaking = true;
  const run = (async () => {
    let retryBudget = WINDOWS_TAKE_RETRY_LIMIT;
    let retrying = false;
    try {
      for (;;) {
        const hadPendingRetry = retrying;
        retrying = false;
        windowsTakeAgain = false;
        let paths: string[];
        try {
          paths = await bridge.windowsTakeOpenFiles();
        } catch (err) {
          console.warn('取回 Windows 待打开文件失败', err);
          // 取件失败时期间到达的提醒或本轮待补的提醒不能丢：有限次短延迟重试兜底
          const stillRequested = hadPendingRetry || windowsTakeAgain;
          if (!stillRequested || retryBudget <= 0) break;
          retryBudget--;
          retrying = true;
          await new Promise<void>(resolve => setTimeout(resolve, WINDOWS_TAKE_RETRY_DELAY_MS));
          continue;
        }
        retryBudget = WINDOWS_TAKE_RETRY_LIMIT;
        if (Array.isArray(paths) && paths.length) {
          pendingExternalFiles.push(...paths);
          if (bootReady) wakePendingExternalFiles();
        }
        // 取回的路径已同步放进前端队列后才清除取件标记；期间到达的提醒由 takeAgain 合并补取
        if (!windowsTakeAgain) break;
      }
    } finally {
      windowsTaking = false;
      windowsTakePromise = null;
      if (!pendingExternalFiles.length && !externalDrainPromise) settleDeferredBlankTab();
    }
  })();
  windowsTakePromise = run;
  return run;
}

/** 串行消费外部打开队列：先看队首，只有暂时忙才保留队首，成功或已提示的失败才出队 */
function drainPendingExternalFiles(): Promise<void> {
  if (externalDrainPromise) return externalDrainPromise;
  if (externalQueueBlocked() || !pendingExternalFiles.length) return Promise.resolve();
  let stalled = false;
  const run = (async () => {
    try {
      while (!externalQueueBlocked() && pendingExternalFiles.length) {
        const path = pendingExternalFiles[0];
        let outcome = 'failed' as ExternalOpenOutcome;
        try {
          await openFileByPath(path, undefined, undefined, {
            external: true,
            onOutcome: value => { outcome = value; },
          });
        } catch (err) {
          console.warn('打开外部传入文件失败', err);
          outcome = 'failed';
        }
        if (outcome === 'busy') {
          // 暂时忙：保留队首，不递归空转，等弹窗关闭/组字结束/选择器关闭等恢复点唤醒
          stalled = true;
          break;
        }
        // 成功、已提示失败或用户已关闭该文件，继续下一份。
        const idx = pendingExternalFiles.indexOf(path);
        if (idx >= 0) pendingExternalFiles.splice(idx, 1);
      }
    } finally {
      externalDrainPromise = null;
      if (!stalled && !externalQueueBlocked() && pendingExternalFiles.length) void drainPendingExternalFiles();
      else if (!stalled) settleDeferredBlankTab();
    }
  })();
  externalDrainPromise = run;
  return run;
}

/** 原生文件选择器实际打开期间标记外部队列暂缓，关闭后立即唤醒接力 */
async function withNativePicker<T>(open: () => Promise<T>): Promise<T> {
  nativePickerOpen++;
  try {
    return await open();
  } finally {
    nativePickerOpen = Math.max(0, nativePickerOpen - 1);
    wakePendingExternalFiles();
  }
}

/** 双击 / 命令行带文件冷启动：先立刻打开目标文件，旧会话留到首帧之后在后台静默恢复 */
async function startStartupWithFiles(startupFiles: string[]): Promise<boolean> {
  const previous = isSessionOwner && settings.restoreSession === true && settings.lastSession
    ? normalizeSession(settings.lastSession) : null;
  const restorePending = !!previous && settings.restoreSession === true;
  const outcomes: ReadOutcomes = new Map();
  const results: ReadResult<unknown>[] = [];
  pendingExternalFiles.unshift(...startupFiles);
  let external: DocTab | null = null;
  const requested: string[] = [];
  await withDocLoadingDelay(async () => {
    while (pendingExternalFiles.length) {
      // 有用户弹窗或正在组字时留给放行后的队列，避免早取早丢
      if (externalOpenInterrupted()) break;
      const path = pendingExternalFiles[0];
      if (requested.some(p => sameExternalPath(p, path))) { pendingExternalFiles.shift(); continue; }
      requested.push(path);
      const existing = tabs.find(tab => sameExternalPath(tab.path, path));
      if (existing) {
        pendingExternalFiles.shift();
        external = existing;
        continue;
      }
      const result = await readWithTimeout(async () => checkedFile(await bridge.readTextFile(path)));
      outcomes.set(path, result.status);
      if (result.status === 'ok') external = appendTab({ ...result.value, title: result.value.name });
      else results.push(result);
      pendingExternalFiles.shift();
    }
  });
  const target = chooseActiveTab(tabs, external);
  if (target) {
    await activateTabInteractive(target.id);
    if (target.path && getActiveTab() === target) preferOutlineForSingleFile();
  } else {
    const welcome = createTab({ title: '欢迎体验.md', content: WELCOME_MD });
    if (restorePending) startupWelcomeTab = welcome;
  }
  if (!hasWorkspaceDir()) void refreshFileTree();
  const externalOpened = !!external;
  if (!restorePending) {
    sessionSaver.resume(settingRevision ? null : previous);
    bootReady = true;
    if (settingRevision || shouldSaveAfterRestore(results, externalOpened)) onSessionChange();
    showRestoreNotes(results);
    void drainPendingExternalFiles();
    return false;
  }
  // 立即放行启动：用户可马上阅读编辑；会话保存器保持暂停直到后台恢复结束，避免残缺标签覆盖原会话
  bootReady = true;
  startBackgroundRestore(previous, results, externalOpened, outcomes);
  // 放行时循环排空启动弹窗/等帧期间积压的外部打开事件，切 bootReady 前后到达的都不会丢单
  void drainPendingExternalFiles();
  return true;
}

async function restoreStartup(startupFiles: string[]): Promise<boolean> {
  if (startupFiles.length > 0) return startStartupWithFiles(startupFiles);
  const previous = isSessionOwner && settings.restoreSession === true && settings.lastSession
    ? normalizeSession(settings.lastSession) : null;
  const results: ReadResult<unknown>[] = [];
  const outcomes: ReadOutcomes = new Map();
  if (previous?.workspaceDir) results.push(await withDocLoadingDelay(() => restoreWorkspaceDir(previous.workspaceDir)));
  if (previous && settings.restoreSession === true) {
    const history = previous.files.filter(p => ![...startupFiles, ...pendingExternalFiles].some(file => sameExternalPath(file, p)));
    const files = await withDocLoadingDelay(() => readSessionFiles(history, async (path, small) => checkedFile(
      await (small ? bridge.readTextFile(path, true) : bridge.readTextFile(path)), small), previous.activePath));
    results.push(...files);
    for (const [index, result] of files.entries()) {
      outcomes.set(history[index], result.status);
      if (result.status === 'ok') appendTab({ ...result.value, title: result.value.name });
    }
  }

  // 每次等待期间 Finder 都可能继续送来文件，直到队列清空再激活编辑器。
  pendingExternalFiles.unshift(...startupFiles);
  let external: DocTab | null = null;
  const requested: string[] = [];
  await withDocLoadingDelay(async () => {
    while (pendingExternalFiles.length) {
      if (externalOpenInterrupted()) break;
      const path = pendingExternalFiles[0];
      if (requested.some(p => sameExternalPath(p, path))) { pendingExternalFiles.shift(); continue; }
      requested.push(path);
      const existing = tabs.find(tab => sameExternalPath(tab.path, path));
      if (existing) {
        pendingExternalFiles.shift();
        external = existing;
        continue;
      }
      const result = await readWithTimeout(async () => checkedFile(await bridge.readTextFile(path)));
      outcomes.set(path, result.status);
      if (result.status === 'ok') external = appendTab({ ...result.value, title: result.value.name });
      else results.push(result);
      pendingExternalFiles.shift();
    }
  });
  if (previous && settings.restoreSession === true) retainUnreadHistory(previous, outcomes);
  const target = chooseActiveTab(tabs, external, previous?.activePath);
  if (target) await activateTabInteractive(target.id);
  else createTab({ title: '欢迎体验.md', content: WELCOME_MD });
  if (target?.path && getActiveTab() === target) preferOutlineForSingleFile();
  if (!hasWorkspaceDir()) void refreshFileTree();
  showRestoreNotes(results);

  sessionSaver.resume(settingRevision ? null : previous);
  bootReady = true;
  if (settingRevision || shouldSaveAfterRestore(results, !!external)) onSessionChange();
  // 放行时把激活等待期间到达的外部打开事件接着消费掉
  void drainPendingExternalFiles();
  return false;
}

async function recoverDrafts(): Promise<void> {
  // 仅由会话主窗口询问，后端会跳过仍在运行的实例。
  if (!isSessionOwner) return;
  restoringDrafts = true;
  try {
    await recoverDraftsInner();
  } finally {
    restoringDrafts = false;
    wakePendingExternalFiles();
  }
}

async function recoverDraftsInner(): Promise<void> {
  const latest = new Map<string, DraftSummary>();
  const warnings: string[] = [];
  for (const draft of await bridge.draftList()) {
    if (draft.recoveryPath) { warnings.push(`草稿无法直接打开，请从这里复制原稿：${draft.recoveryPath}`); continue; }
    if ((latest.get(draft.id)?.savedAt ?? -1) < draft.savedAt) latest.set(draft.id, draft);
  }
  for (const draft of latest.values()) {
    if ((draft.contentBytes ?? (draft.content ? utf8Bytes(draft.content) : 0)) > MAX_FILE_BYTES) {
      warnings.push(`草稿「${draft.path ?? draft.preview ?? '未命名'}」超过 10 MB，请从恢复目录复制后拆分`);
      latest.delete(draft.id);
    }
  }
  if (warnings.length) await showConfirmDialog({ title: '部分草稿需要手动恢复', message: warnings.join('\n'), primaryText: '知道了' });
  const drafts = [...latest.values()].filter(draft => {
    if ((draft.content != null && !isLargeDocument(draft.content) && !draft.content.trim()) || tabs.some(t => (t.draftId ?? t.id) === draft.id)) return false;
    const open = tabs.find(t => sameExternalPath(t.path, draft.path));
    return !open || open.dirty || open.content !== draft.content;
  }).sort((a, b) => b.savedAt - a.savedAt);
  if (!drafts.length) return;
  const titles = drafts.map(draft => draft.path ? basename(draft.path) : `未命名 · ${draft.preview ?? draft.content?.trim().slice(0, 24) ?? ''}`);
  const choice = await showConfirmDialog({
    title: `找到 ${drafts.length} 份未保存的草稿`,
    message: `${titles.join('\n')}\n\n恢复后不会改动磁盘文件。取消会保留草稿，下次启动再询问。`,
    primaryText: '恢复未保存草稿', secondaryText: '丢弃这些草稿', cancelText: '取消',
  });
  if (choice === 'secondary') {
    await Promise.all(drafts.map(draft => bridge.draftClear(draft.id)));
    return;
  }
  if (choice !== 'primary' || !prepareDocument()) return;
  let last: DocTab | undefined;
  for (const summary of drafts) {
    let draft;
    try {
      draft = summary.content == null ? await bridge.draftRead(summary.id, summary.savedAt) : { ...summary, content: summary.content };
      if (draft.id !== summary.id || draft.savedAt !== summary.savedAt) throw new Error('草稿已变化，请下次启动时重试');
      if (utf8Bytes(draft.content) > MAX_FILE_BYTES) throw new Error('草稿超过 10 MB，请从恢复目录复制后拆分');
    } catch (err) { showToast(errorText(err)); continue; }
    if (isClosingWindow || isComposing()) break;
    const existing = tabs.find(t => sameExternalPath(t.path, draft.path));
    // 同一文件有多份草稿或已开始编辑时，把额外的版本单独打开。
    const large = isLargeDocument(draft.content);
    const tab = existing && !large && !existing.largeFileMode && !existing.dirty && !existing.saveQueue ? existing : appendTab({
      path: existing ? null : draft.path,
      title: existing ? `${existing.title}（草稿副本）` : basename(draft.path),
    });
    cache.delete(tab.id);
    tab.largeFileMode = large;
    tab.draftId = draft.id;
    tab.recoveredFromDraft = true;
    tab.diskFingerprint = draft.baseFingerprint ?? null;
    tab.content = draft.content;
    tab.editRevision++;
    tab.dirty = true;
    if (tab === getActiveTab()) { forgetTree(tab); clearView(); showActiveTab(tab, 0); }
    last = tab;
    // 沿用原 ID，后端会在本实例写入成功后再清理旧副本。
    queueDraft(tab, id => bridge.draftSave(id, tab.path, draft.content, tab.diskFingerprint));
    await tab.draftQueue;
  }
  if (last) {
    await activateTabInteractive(last.id);
    if (getActiveTab() === last) preferOutlineForSingleFile({ fromRestore: true });
    renderTabBar();
  }
}

async function bootstrap(): Promise<void> {
  sessionSaver.pause();
  await bridge.onWindowCloseRequested(async ev => {
    ev.preventDefault();
    if (isClosingWindow) return;
    await prepareExit();
  });
  await bridge.onOpenFiles(paths => {
    if (!paths.length) return;
    if (isWindowsDesktop()) {
      // Windows：事件只当作取件提醒，真实路径统一从 Rust pending 取回，避免事件 payload 与命令结果重复入队
      void takeWindowsOpenFiles();
      return;
    }
    // 启动尚未放行时积压在统一队列里，由放行循环排空；运行期由串行队列按到达顺序逐条打开
    pendingExternalFiles.push(...paths);
    if (bootReady) wakePendingExternalFiles();
  });
  await bridge.onMenuAction(runMenuAction);
  applyPlatformClasses();
  bindEvents();
  aiHandle = initAi({
    editor: blueEd.editor,
    isSourceMode: usesSource,
    isLargeFile,
    isComposing,
    getActiveSourceInput: currentSource,
    openSettingsTab: () => void openSettingsDialog('ai'),
    showToast,
  });
  // 弹窗关闭（close 不冒泡，用捕获阶段）后接力被暂缓的外部打开队列
  document.addEventListener('close', () => wakePendingExternalFiles(), true);
  // 窗口重新获得焦点：兜底补取可能丢失提醒的 Windows 待打开文件，同时接力被暂缓的队列
  window.addEventListener('focus', () => {
    if (isWindowsDesktop()) void takeWindowsOpenFiles();
    wakePendingExternalFiles();
  });

  // macOS 上用系统习惯的 ⌘K 展示命令面板快捷键
  if (isMac()) {
    const btn = $('btn-cmd');
    const kbd = btn.querySelector('kbd');
    if (kbd) kbd.textContent = '⌘ K';
    btn.title = '命令面板 (⌘K 或 ⌘⇧P)';
    peekTrigger.querySelector('kbd')!.textContent = '⌘J';
    peekTrigger.title = '大纲目录 (⌘J)';
    $('btn-settings').title = '设置中心 (⌘,)';
  }

  settings = await bridge.settingsGet();
  applyLineBreakDisplay();
  if (wasSettingsLoadFailed()) {
    settings.autoSave = false;
    showToast('设置读取失败，本次已暂停自动保存');
  }
  applyShowReadingTime(settings.showReadingTime !== false);
  setImmersiveWing(settings.immersiveWing === 'desk' ? 'desk' : 'mist', false);
  bindStage();
  updateSplitControls();
  isSessionOwner = await bridge.sessionIsOwner().catch(() => false);
  // 启动文件读取失败时降级为空列表，保证后续恢复流程和界面放行照常进行
  let startupFiles = await bridge.consumeStartupFiles().catch((err) => {
    console.error('读取启动待打开文件失败：', err);
    return [] as string[];
  });
  if (isWindowsDesktop()) {
    // 启动取件完成后再主动补取一次，弥补热打开提醒丢失；取回的文件归入启动外部文件优先打开
    await takeWindowsOpenFiles();
    if (pendingExternalFiles.length) startupFiles = [...startupFiles, ...pendingExternalFiles.splice(0)];
  }
  await bootstrapAppearance();

  if (settings.sidebar === false) toggleSidebar(false, false);
  switchSidebarPane(normalizeSidebarPane(settings.sidebarPane), { persist: false, autoFocus: false });
  if (settings.focusMode) setFocusMode(true);
  if (settings.typewriterMode) setTypewriterMode(true);
  applyEditorFontSize(
    typeof settings.editorFontSize === 'number' ? settings.editorFontSize : DEFAULT_EDITOR_FONT_SIZE,
    { persist: false, toast: false }
  );
  applyEditorLineHeight(
    typeof settings.editorLineHeight === 'number' ? settings.editorLineHeight : DEFAULT_EDITOR_LINE_HEIGHT,
    { persist: false, toast: false }
  );
  applySidebarWidth(
    typeof settings.sidebarWidth === 'number' ? settings.sidebarWidth : DEFAULT_SIDEBAR_WIDTH,
    false
  );
  applyEditorWidth(
    settings.editorWidth ?? settings.editorMaxWidth ?? DEFAULT_EDITOR_WIDTH,
    { persist: false, fullWidth: settings.editorFullWidth === true }
  );

  await bridge.onExternalFileChanged((ev) => void handleExternalFileChange(ev));
  const backgroundRestores = await restoreStartup(startupFiles);
  // 真实状态已应用：先刷新首帧防闪缓存并撤下启动标记，再做布局同步，避免防闪样式与沉浸布局叠加造成首帧跳动。
  syncBootCache();
  clearBootClasses();
  // 启动默认沉浸：复用现有沉浸切换，顶栏按钮、沉浸两翼与 F11 退出都会保持同步；启动时跳过位移动画，正文首帧不横移。
  if (settings.launchImmersive === true && !immersiveMode) {
    try {
      toggleImmersive(false);
    } catch (err) {
      console.error('启动进入沉浸模式失败：', err);
    }
  }
  refreshLayout();
  // 带外部文件冷启动时，草稿恢复由后台历史标签恢复结束后接手，避免同一篇文档被重复打开
  if (!backgroundRestores) await recoverDrafts().catch(err => showToast(`处理未保存草稿失败：${err}`));

  if (isTauri()) {
    void initNativeFileDrop({
      openFileByPath,
      openWorkspaceDir: dir => openWorkspaceFolder(dir, { persist: false }),
      showToast,
    }).then(destroy => {
      // 用户取消关闭时仍需保留拖放功能。
      window.addEventListener('beforeunload', event => {
        if (!event.defaultPrevented) destroy();
      });
      window.addEventListener('pagehide', destroy, { once: true });
    }).catch(err => console.warn('未能启用文件拖放', err));
  }

  // 底部版本号显示当前版本；启动 3 秒后纯后台静默检查更新（绝不自动弹窗打断写作）
  void bridge.getAppVersion().then((v) => {
    setCachedAppVersion(v);
    const label = fmtVer(v);
    $('btn-version').textContent = label;
    $('btn-version').title = `当前版本 ${label} · 点击检查在线更新`;
  });
  if (settings.autoCheckUpdate !== false) {
    window.setTimeout(() => void checkUpdatesSilently(), 3000);
  }

  // 暴露便捷调试句柄用于性能测速与自动化回归验证
  (window as unknown as Record<string, unknown>).__blueV1 = {
    editor: blueEd,
    openFileByPath,
    handleOpenLink,
    setWorkspaceDir,
    applySkin,
    setThemeMode,
    toggleLightDarkSkin,
    applySidebarWidth,
    applyEditorWidth,
    applyEditorLineHeight,
    showConfirmDialog,
    showInputDialog,
    openSettingsDialog,
    applyShowPublishButton,
    openPublishDialog,
    openCmdPalette,
    openHelpDialog,
    openUpdateDialog,
    runCnTypography,
    sampleWindowChrome,
    getMarkdown: getCurrentMarkdown,
    benchmarkLoad: (md: string) => loadRichText(md),
    benchmarkSerialize: () => {
      const t0 = performance.now();
      const out = blueEd.getMarkdown();
      return { ms: Math.round((performance.now() - t0) * 10) / 10, bytes: out.length };
    },
  };
}

void bootstrap().catch((err) => {
  // 启动异常兜底：撤下首帧防闪标记，避免顶栏、底栏或侧边栏被永久隐藏。
  clearBootClasses();
  console.error('启动失败：', err);
  // 启动失败也不能把启动标记永久卡在 false，否则菜单动作、快捷键与正常关窗会被一直拦住。
  bootReady = true;
});
