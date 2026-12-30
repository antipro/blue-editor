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
import { initReviewPanel } from './ui/reviewPanel';
import { createReviewStore, reviewDisplayPath, reviewDocKey, reviewPanelStorage } from './services/reviewStore';
import { base64ToBytes } from './services/exportImageAssets';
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
  DEFAULT_SIDEBAR_WIDTH, OUTLINE_DOCK_WIDTH, OUTLINE_MIN_STAGE_WIDTH,
  clampSidebarPreference, normalizeOutlineDock, normalizeSidebarPane, resolveOutlineDock, sidebarDragPreference,
  type OutlineDock, type SidebarPane, type SidebarOptions,
} from './ui/sidebarState';
import { editorJsonToMarkdown, markdownToCleanHtml, matchSourceBlocks, renderSplitPreview, serializeWithLines, type PreviewAnchor } from './services/markdown';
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
  checkActiveOnFocus,
  handleExternalFileChange,
  initExternalSync,
  invalidateExternalReload,
  isExternalProbePending,
  noteSaveConflictPending,
  notifySaveSettled as notifyExternalSaveSettled,
  onDesktopFileEvent,
  probeTabOnActivate,
  refreshExternalBanner,
  refreshReferencedWatches,
  releaseWatch,
  requestVerifyAfterSave,
  resetExternalSyncState,
  retainWatch,
  showExternalConflictDiff, type SyncTab,
  wakeExternalSyncActions,
  type ExternalSyncDeps,
} from './ui/externalSync';
import {
  bindFileTreeEvents,
  closeWorkspaceDir,
  deleteTreeItem,
  disposeFileTree,
  flushDeferredTreeRefresh,
  getSelectedTree,
  getWorkspaceDir,
  hasWorkspaceDir,
  isTreeLocalBusy,
  notifyTreeInteractionEnd,
  requestSilentTreeRefresh,
  restoreWorkspaceDir,
  retryWatchedDirsSync,
  highlightCurrentInTree,
  initFileTree, invalidateAssetParent,
  refreshFileTree,
  setWorkspaceDir,
  startInlineTreeRename,
  syncWorkspaceEmptyState,
  type FileTreeDeps, type FolderReviewMigration,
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
import { clearJumpFlash, flashJumpTargets, flashSourceLine } from './ui/jumpFlash';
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
  recapturePublishSnapshot,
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
import {
  createImageUploadController, imageUploadRegistry, resolveImageUploadConfig, setActiveImageUploadController,
  type ImageUploadController,
} from './ui/imageUpload';
import { openProjectRepo, presentToast } from './ui/projectShare';
import { basename, dirname, isSamePath, isSameWindowsExternalPath, resolveLocalPath } from './ui/paths';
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
  reviewLocked?: boolean;
  reviewFallbackKey?: string;
  reviewLockPending?: { failed: boolean };
  reviewExternal?: boolean;
  draftId?: string;
  draftQueue?: Promise<boolean>;
  queuedDraftRevision?: number;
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
/** 正在关闭中的标签 id 集合：标签或窗口进入关闭态后，阻止并发中的本地保存把新凭据送入上传队列 */
const closingTabIds = new Set<string>();
let fileChanges = 0;
const draftWrites = new Set<Promise<boolean>>();
let activeTabId = '';
/** 最近一次成功挂载到编辑器的标签：自动冲突对比只对已挂载的活动页弹出 */
let mountedTab: DocTab | null = null;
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
const BOOT_OUTLINE_DOCK_KEY = 'blue-editor:boot-outline-dock';
const BOOT_SIDEBAR_WIDTH_KEY = 'blue-editor:boot-sidebar-width';
/** 最近一次已成功保存（或启动成功读取）的大纲停靠方向与左栏宽度，供首帧缓存使用 */
let confirmedOutlineDock: OutlineDock = 'left';
let confirmedSidebarWidth = DEFAULT_SIDEBAR_WIDTH;

/** 同步写入首帧防闪缓存，供 public/boot.js 下次启动时在样式与主脚本生效前读取 */
function syncBootCache(): void {
  // 配置读取失败时跳过写入，保留原文件与上次可用缓存
  if (wasSettingsLoadFailed()) return;
  try {
    // 侧边栏以持久化设置为准：Ctrl+Shift+F 等临时展开不改设置，不会污染下次启动的首帧状态
    localStorage.setItem(BOOT_SIDEBAR_KEY, settings.sidebar !== false ? '1' : '0');
    localStorage.setItem(BOOT_IMMERSIVE_KEY, settings.launchImmersive === true ? '1' : '0');
    localStorage.setItem(BOOT_OUTLINE_DOCK_KEY, confirmedOutlineDock === 'right' ? 'right' : 'left');
    localStorage.setItem(BOOT_SIDEBAR_WIDTH_KEY, String(confirmedSidebarWidth));
  } catch {
    // 无痕或存储受限环境下跳过，首帧防闪失效但不影响启动
  }
}

/** 移除首帧防闪标记与临时宽度变量，交回真实界面状态控制 */
function clearBootClasses(): void {
  const root = document.documentElement;
  root.classList.remove('boot-sidebar-hidden', 'boot-immersive', 'boot-outline-right');
  root.style.removeProperty('--boot-sidebar-width');
}

function getActiveTab(): DocTab | null {
  return activeTabId ? tabs.find((t) => t.id === activeTabId) ?? null : null;
}

// ---------- 初始化编辑器 ----------
const getSoftLineBreaks = () => settings.softLineBreaks !== false;
let imageUploadCtrl: ImageUploadController | null = null;
const getImageUploadConfig = () => ({
  ...resolveImageUploadConfig(settings, wasSettingsLoadFailed()),
  epoch: imageUploadCtrl?.getConfigEpoch() ?? 0,
  pending: imageUploadCtrl?.isConfigPending() ?? false,
});
const tabUploadBlocked = (tab: DocTab): boolean =>
  Boolean(tab.reviewLocked || tab.externalBlocked || tab.externalChange || isExternalProbePending(tab) || hasPendingHtml(tab));
const canUploadImageNow = (): boolean => {
  const tab = getActiveTab();
  if (!tab || isClosingWindow || closingTab || closingTabIds.has(tab.id) || restoringDrafts) return false;
  if (usesSource() || tab.largeFileMode) return false;
  // 右侧源码有未同步编辑时不上传；左侧富文本正常输入不算
  if (pendingSplit?.side === 1 || rightOnly) return false;
  return !tabUploadBlocked(tab);
};
const blueEd = createBlueEditor({
  getSoftLineBreaks,
  element: $('editor-mount'),
  scrollContainer: $('wysiwyg-scroll'),
  slashMenuEl: $('slash-menu'),
  tableBarEl: $('table-bar'),
  bubbleBarEl: $('bubble-bar'),
  getDocPath: () => getActiveTab()?.path || null,
  getTabId: () => activeTabId,
  getImageUploadConfig,
  canUploadImage: canUploadImageNow,
  onImagesReadyForUpload: (items) => {
    const ctrl = imageUploadCtrl;
    const blocked = items.some(item => closingTabIds.has(item.tabId) || closingTab?.id === item.tabId);
    if (!ctrl || isClosingWindow || blocked) {
      // 标签已进入关闭态或队列不可用：不进入上传队列，丢弃凭据并撤销待传锚点
      blueEd.dropImageUploadAnchors(items.map(item => item.token));
      void bridge.discardImageUploadTickets(items.map(item => item.ticket)).catch(() => {});
      return;
    }
    ctrl.enqueue(items);
  },
  onUploadAnchorsLost: (lost) => { imageUploadCtrl?.onAnchorLost(lost); },
  onLargePaste: text => handleLargePaste(text),
  onLargeCandidate(markdown, before) {
    if (!isLargeDocument(markdown)) return false;
    const tab = getActiveTab(), revision = tab?.editRevision, epoch = loadEpoch;
    queueMicrotask(() => {
      if (!tab || tab.reviewLocked || tab !== getActiveTab() || tab.editRevision !== revision || epoch !== loadEpoch || usesSource() ||
          before !== blueEd.editor.state.doc || isComposing() || hasPendingHtml(tab) || isClosingWindow) return showToast('文档已变化，本次修改未执行，请重试');
      applyLargeEdit(tab, markdown);
    });
    return true;
  },
  canInsertImage: () => !getActiveTab()?.reviewLocked && !isClosingWindow && !closingTab && !usesSource(),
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

function hasJpegFrame(bytes: Uint8Array, view: DataView): boolean {
  const end = bytes.length;
  if (end < 16 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[end - 2] !== 0xff || bytes[end - 1] !== 0xd9) return false;
  let frame = false, scan = false;
  for (let pos = 2; pos < end;) {
    if (bytes[pos++] !== 0xff) return false;
    while (bytes[pos] === 0xff) pos++;
    const marker = bytes[pos++];
    if (marker === 0xd9) return scan && pos === end;
    if (marker === 0x01) continue;
    if (marker < 0xc0 || (marker >= 0xd0 && marker <= 0xd8) || pos + 2 > end) return false;
    const size = view.getUint16(pos);
    if (size < 2 || pos + size > end) return false;
    // 跳过应用数据和量化表等段，不能把段内嵌的缩略图误当作主图。
    if (marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (size < 11 || size !== 8 + 3 * bytes[pos + 7] || !view.getUint16(pos + 3) || !view.getUint16(pos + 5)) return false;
      frame = true;
    }
    if (marker !== 0xda) { pos += size; continue; }
    if (!frame || size < 8 || size !== 6 + 2 * bytes[pos + 2]) return false;
    pos += size;
    // 扫描数据中的 FF 00 和重启标记属于当前扫描，渐进式 JPEG 还可能有后续扫描。
    const start = pos;
    for (;;) {
      pos = bytes.indexOf(0xff, pos);
      if (pos < 0) return false;
      const next = bytes[pos + 1];
      if (next !== 0 && !(next >= 0xd0 && next <= 0xd7)) break;
      pos += 2;
    }
    if (pos === start) return false;
    scan = true;
  }
  return false;
}

function hasGifFrame(bytes: Uint8Array, view: DataView): boolean {
  if (bytes.length < 14 || !view.getUint16(6, true) || !view.getUint16(8, true) || bytes.at(-1) !== 0x3b) return false;
  const paletteSize = (flags: number) => flags & 0x80 ? 3 * (2 << (flags & 7)) : 0;
  let frame = false;
  for (let pos = 13 + paletteSize(bytes[10]); pos < bytes.length;) {
    const block = bytes[pos++];
    if (block === 0x3b) return frame && pos === bytes.length;
    if (block === 0x21) pos++; // 扩展标签
    else if (block === 0x2c) {
      if (pos + 9 > bytes.length || !view.getUint16(pos + 4, true) || !view.getUint16(pos + 6, true)) return false;
      pos += 9 + paletteSize(bytes[pos + 8]);
      const codeSize = bytes[pos++];
      if (codeSize < 2 || codeSize > 8 || !bytes[pos]) return false;
      frame = true;
    } else return false;
    while (bytes[pos]) pos += 1 + bytes[pos];
    pos++; // 子块链以零长度结束
  }
  return false;
}

function validImageStructure(mime: string, bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const length = bytes.length;
  const ascii = (text: string, offset = 0) => {
    for (let i = 0; i < text.length; i++) if (bytes[offset + i] !== text.charCodeAt(i)) return false;
    return true;
  };
  switch (mime.toLowerCase()) {
    case 'image/png': {
      if (length < 33 || !ascii('\x89PNG\r\n\x1a\n') || view.getUint32(8) !== 13 || !ascii('IHDR', 12)
        || view.getInt32(16) <= 0 || view.getInt32(20) <= 0) return false;
      let data = false;
      for (let pos = 33; pos + 12 <= length;) {
        const size = view.getUint32(pos), next = pos + 12 + size;
        if (next > length || ascii('IHDR', pos + 4)) return false;
        if (ascii('IDAT', pos + 4) && size) data = true;
        if (ascii('IEND', pos + 4)) return data && !size && next === length && view.getUint32(pos + 8) === 0xae426082;
        pos = next;
      }
      return false;
    }
    case 'image/jpeg': case 'image/jpg': return hasJpegFrame(bytes, view);
    case 'image/gif': return (ascii('GIF87a') || ascii('GIF89a')) && hasGifFrame(bytes, view);
    case 'image/webp': {
      if (length < 20 || !ascii('RIFF') || !ascii('WEBP', 8)) return false;
      const end = 8 + view.getUint32(4, true);
      if (end < 20 || end > length || !(ascii('VP8 ', 12) || ascii('VP8L', 12) || ascii('VP8X', 12))) return false;
      // VP8X 只含画布信息。静态图和动画帧都要有真正的图像块。
      function chunks(pos: number, limit: number, inFrame: boolean): boolean {
        let image = false;
        while (pos < limit) {
          if (pos + 8 > limit) return false;
          const size = view.getUint32(pos + 4, true), data = pos + 8, next = data + size + (size & 1);
          if (next > limit) return false;
          if (ascii('VP8 ', pos)) {
            if (size <= 10 || !ascii('\x9d\x01\x2a', data + 3) || !(view.getUint16(data + 6, true) & 0x3fff)
              || !(view.getUint16(data + 8, true) & 0x3fff)) return false;
            image = true;
          } else if (ascii('VP8L', pos)) {
            if (size <= 5 || bytes[data] !== 0x2f || bytes[data + 4] & 0xe0) return false;
            image = true;
          } else if (ascii('VP8X', pos)) {
            if (pos !== 12 || size !== 10) return false;
          } else if (ascii('ANMF', pos)) {
            if (inFrame || size <= 16 || !chunks(data + 16, data + size, true)) return false;
            image = true;
          }
          pos = next;
        }
        return image;
      }
      return chunks(12, end, false);
    }
    case 'image/bmp': {
      if (length < 26 || !ascii('BM')) return false;
      const size = view.getUint32(2, true), offset = view.getUint32(10, true), header = view.getUint32(14, true);
      if (size > length || offset >= size || offset < 14 + header) return false;
      if (header === 12) return view.getUint16(18, true) > 0 && view.getUint16(20, true) > 0;
      return header >= 40 && view.getInt32(18, true) > 0 && view.getInt32(22, true) !== 0;
    }
    case 'image/x-icon': case 'image/ico': case 'image/vnd.microsoft.icon': {
      if (length < 22 || !ascii('\0\0\x01\0')) return false;
      const count = view.getUint16(4, true), end = 6 + 16 * count;
      if (!count || end > length) return false;
      for (let pos = 6; pos < end; pos += 16) {
        const size = view.getUint32(pos + 8, true), offset = view.getUint32(pos + 12, true);
        if (!size || offset < end || offset + size > length) return false;
      }
      return true;
    }
    case 'image/avif': case 'image/heic': case 'image/heif': {
      if (length < 16 || !ascii('ftyp', 4)) return false;
      const size = view.getUint32(0);
      if (size < 16 || size > length || size % 4) return false;
      const brands = ['avif', 'avis', 'heic', 'heix', 'mif1', 'msf1'];
      // 第 12 字节处是次版本号，兼容品牌从第 16 字节开始。
      for (let pos = 8; pos < size; pos += 4) {
        if (pos !== 12 && brands.some(brand => ascii(brand, pos))) return true;
      }
      return false;
    }
    case 'image/svg+xml': {
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim();
        if (!/^(?:<\?xml\s|<!--|<svg(?=[\s/>]))/.test(text) || text.includes('<!DOCTYPE')) return false;
        const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
        return doc.documentElement.tagName === 'svg' && !doc.querySelector('parsererror');
      } catch { return false; }
    }
    default: return false;
  }
}

async function insertDroppedImages(paths: string[]): Promise<void> {
  const tab = getActiveTab(), epoch = loadEpoch;
  const blocked = () => {
    if (!tab || tab !== getActiveTab() || tab !== mountedTab || epoch !== loadEpoch) return '当前文档已切换，请重新拖入图片';
    if (tab.reviewLocked) return '请先退出审阅锁定再拖入图片';
    if (tab.largeFileMode) return '大文件模式下暂时无法插入图片';
    if (usesSource(tab) || rightOnly) return '请切回富文本视图再拖入图片';
    if (isClosingWindow || closingTab || tab.fileBusy || restoringDrafts || isComposing() || hasOpenDialog() || hasPendingHtml(tab)) {
      return '请先完成当前操作再拖入图片';
    }
  };
  const reason = blocked();
  if (reason) return showToast(reason);
  const files: File[] = [];
  let failed = 0, large = 0, invalid = 0;
  for (const path of paths) {
    try {
      const { mime, base64 } = await bridge.readImageBase64(path);
      const bytes = base64ToBytes(base64);
      if (!validImageStructure(mime, bytes)) invalid++;
      else files.push(new File([bytes.buffer as ArrayBuffer], basename(path), { type: mime }));
    } catch (err) {
      if (errorCode(err) === 'TOO_LARGE') large++;
      else failed++;
    }
    // 读取期间可能已切换标签或锁定审阅，不能把图片插进另一篇文章。
    const changed = blocked();
    if (changed) return showToast(changed);
  }
  const notes: string[] = [];
  if (large) notes.push(`已跳过 ${large} 张超过 10 MB 的图片`);
  if (invalid) notes.push(`有 ${invalid} 张图片文件已损坏或格式不支持，已跳过`);
  if (failed) notes.push(`${failed} 张图片未能读取`);
  if (files.length && !blueEd.insertImageFiles(files)) notes.push('图片未能插入，请重试');
  if (notes.length) showToast(notes.join('；'));
}

imageUploadCtrl = createImageUploadController({
  registry: imageUploadRegistry,
  getSettings: () => resolveImageUploadConfig(settings, wasSettingsLoadFailed()),
  getActiveTabId: () => activeTabId,
  getDocPath: (tabId) => tabs.find(tab => tab.id === tabId)?.path ?? null,
  getLoadGen: () => blueEd.getDocumentGeneration(),
  canApplyToTab: (tabId, docPath, loadGen) => {
    if (isClosingWindow || closingTab || closingTabIds.has(tabId) || restoringDrafts) return false;
    if (activeTabId !== tabId) return false;
    const tab = getActiveTab();
    if (!tab || tab.id !== tabId || tab.path !== docPath) return false;
    if (usesSource(tab) || tab.largeFileMode) return false;
    // 右侧源码有未同步编辑时拦截回填；左侧富文本正在同步右栏由 isApplyDeferred 延后复核
    if (pendingSplit?.side === 1 || rightOnly) return false;
    if (tabUploadBlocked(tab)) return false;
    if (loadGen !== blueEd.getDocumentGeneration()) return false;
    return true;
  },
  isApplyDeferred: (tabId, docPath, loadGen) => {
    if (isClosingWindow || closingTab || closingTabIds.has(tabId) || restoringDrafts) return false;
    if (activeTabId !== tabId) return false;
    const tab = getActiveTab();
    if (!tab || tab.id !== tabId || tab.path !== docPath) return false;
    if (usesSource(tab) || tab.largeFileMode) return false;
    if (tabUploadBlocked(tab)) return false;
    if (loadGen !== blueEd.getDocumentGeneration()) return false;
    // 只有左侧富文本正在同步右栏这种短暂状态才延后；右侧源码未同步编辑仍由 canApplyToTab 拦截
    return pendingSplit?.side === 0 && pendingSplit.tabId === tabId;
  },
  isComposing: () => isComposing(),
  applySrc: (token, expectedSrc, url) => blueEd.applyImageUploadSrc(token, expectedSrc, url),
  getAnchor: (token) => blueEd.getImageUploadAnchor(token),
  dropAnchor: (tokens) => blueEd.dropImageUploadAnchors(tokens),
  showToast,
});
setActiveImageUploadController(imageUploadCtrl);

/** 标签关闭/重载/切源码/改名另存/外部刷新时，作废该标签的待上传任务与本地副本记录 */
function invalidateImageUploadsForTab(tabId: string): void {
  imageUploadCtrl?.invalidateTab(tabId);
  imageUploadRegistry.removeByTab(tabId);
}

const splitScroll = createSplitScroll(['wysiwyg-scroll', 'source-editor', 'split-source', 'split-preview'].map(id => $(id)), blueEd.cancelScroll);
// 同时清除两侧的大纲跳转高亮：DOM 侧（分屏预览标题 / 源码色带）与所见即所得编辑器内的临时装饰
function clearJumpHighlights(): void {
  clearJumpFlash();
  blueEd.clearJumpFlash();
}
// 停靠路径统一用这个别名清理高亮，旧调用点保持原样，只保留一份清理实现
const clearAllJumpFlash = clearJumpHighlights;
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
  clearJumpHighlights();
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
  if (target.kind !== 'heading') {
    // 无标题文档回退到普通段落：照常定位，但不触发标题高亮，与所见即所得保持一致
    clearJumpHighlights();
    if (src) {
      const pos = lineStarts(src.value)[target.sourceLine] ?? src.value.length;
      selectSourceRange(pos, pos, src);
    } else if (target.headingPos != null) {
      blueEd.scrollToPos(target.headingPos);
    }
    return;
  }
  if (!src) {
    if (target.headingPos != null) jumpToHeadingPos(target.headingPos, 'pm');
    return;
  }
  jumpToHeadingPos(lineStarts(src.value)[target.sourceLine] ?? src.value.length, 'md');
}
const immersivePeek = createImmersivePeek({
  container: peekHost, trigger: peekTrigger, getMarkdown: getCurrentMarkdown,
  getHeadings: () => currentSource() ? [] : blueEd.getHeadings(),
  getCurrentTargetIndex: resolvePeekIndex, onJump: jumpPeek,
});
const togglePeek = () => {
  if (!isLargeFile() && !composing && !blueEd.editor.view.composing) {
    // 分屏预览还没跟上最新编辑时，打开大纲前先同步刷新，避免按旧行号点亮错误标题
    if (!immersivePeek.isQuickMenuOpen() && usesSplit()) prepareSplitPreviewForJump();
    immersivePeek.toggleQuickMenu();
  }
};

// 舞台向两侧展开，排版容器保留侧栏与右侧大纲预留的宽度。整栏只平移，不逐帧改变折行位置。
let slide: Animation | undefined;
let immersiveSeq = 0;
let slideGeometry: { left: number; width: number } | null = null;

/** 从计算后的 transform 里取出水平位移；用于判断动画途中的舞台自然位置是否变化 */
function slideTranslateX(el: HTMLElement): number {
  const transform = getComputedStyle(el).transform;
  if (!transform || transform === 'none') return 0;
  if (transform.startsWith('matrix(')) {
    const parts = transform.slice(7, -1).split(',').map(Number);
    return Number.isFinite(parts[4]) ? parts[4] : 0;
  }
  if (transform.startsWith('matrix3d(')) {
    const parts = transform.slice(9, -1).split(',').map(Number);
    return Number.isFinite(parts[12]) ? parts[12] : 0;
  }
  return 0;
}

function cancelSlideForLayoutChange(): void {
  if (!slide) return;
  slide.cancel?.();
  slide = undefined;
  slideGeometry = null;
  blueEd.refreshFloatingTools();
  splitScroll.invalidate();
}

/** 正常切换产生的观察回调若目标几何未变就不打断动画；窗口、分屏或停靠让几何变化时取消旧动画 */
function reconcileSlideWithLayout(): void {
  if (!slide || !slideGeometry) return;
  const rect = panes.getBoundingClientRect();
  const naturalLeft = rect.left - slideTranslateX(panes);
  if (Math.abs(naturalLeft - slideGeometry.left) > 0.5 || Math.abs(rect.width - slideGeometry.width) > 0.5) {
    cancelSlideForLayoutChange();
  }
}

function toggleImmersive(animate = true, beforeApply?: () => void) {
  if (composing || blueEd.editor.view.composing) return;
  // 进入或退出沉浸前先记下当前可见列表的滚动位置；随后布局隐藏不会再从节点回读 0
  captureOutlineScroll();
  const seq = ++immersiveSeq;
  const place = capturePlace();
  // 快速反向时先量动画中的真实左端，再取消旧动画
  const left = panes.getBoundingClientRect().left;
  slide?.cancel();
  slide = undefined;
  slideGeometry = null;
  blueEd.cancelScroll();
  clearAllJumpFlash();
  const anchorY = () => place.src ? sourceMirror(place.src).offset(place.start) - place.src.scrollTop
    : blueEd.editor.view.coordsAtPos(place.selection.from).top;
  const y = isLargeFile() ? 0 : anchorY();
  // 收回左侧时，在被切换的状态写入与测量位置之前应用页签、左栏显隐等最终状态
  beforeApply?.();
  immersiveMode = !immersiveMode;
  document.body.classList.toggle('immersive-mode', immersiveMode);
  $('sidebar').inert = immersiveMode;
  const label = immersiveMode ? '退出沉浸' : '沉浸';
  $('btn-immersive').querySelector('span')!.textContent = label;
  $('btn-immersive').setAttribute('aria-label', label);
  // 同一段同步代码里更新预留量、右栏显隐与 inert、左栏实际页，再测量新位置
  syncOutlineDock();
  const correct = () => {
    if (isLargeFile() || place.id !== activeTabId || place.doc !== blueEd.editor.state.doc || currentSource() !== place.src) return;
    const delta = anchorY() - y;
    if (Math.abs(delta) > .01) (place.src ?? richScroll).scrollTop += delta;
  };
  correct();
  const dx = left - panes.getBoundingClientRect().left;
  syncStage();
  if (animate && dx && matchMedia('(prefers-reduced-motion: no-preference)').matches) {
    const target = panes.getBoundingClientRect();
    slideGeometry = { left: target.left, width: target.width };
    slide = panes.animate([{ transform: `translateX(${dx}px)` }, { transform: 'translateX(0)' }],
      { duration: 180, easing: 'cubic-bezier(.22, 1, .36, 1)' });
    slide.onfinish = () => {
      if (seq !== immersiveSeq) return;
      slide = undefined;
      slideGeometry = null;
      syncStage();
      blueEd.refreshFloatingTools();
    };
  } else blueEd.refreshFloatingTools();
  const scroll = place.src ?? richScroll;
  const top = scroll.scrollTop;
  requestAnimationFrame(() => {
    if (seq !== immersiveSeq) return;
    if (scroll.scrollTop === top) correct();
  });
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
  // 窗口尺寸、侧栏/分屏栏宽变化会让固定在视口坐标上的色带错位，布局一移动就清掉旧高亮
  clearJumpHighlights();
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
  if (observerLayoutTimer) {
    window.clearTimeout(observerLayoutTimer);
    observerLayoutTimer = 0;
  }
  syncOutlineDock();
  applyStage(measureStage());
  reconcileSlideWithLayout();
}
let layoutQueued = false;
let observerLayoutTimer = 0;
/** 合并同一轮任务里的重复布局刷新（打开文档、切标签、窗口尺寸变化同一轮内多次触发） */
function queueLayoutRefresh(): void {
  if (layoutQueued) return;
  layoutQueued = true;
  queueMicrotask(() => {
    if (layoutQueued) refreshLayout();
  });
}
/**
 * ResizeObserver 回调不能走微任务：微任务仍在浏览器同一帧的观察投递轮次内执行，
 * 此时刷新布局改写被观察容器的尺寸会触发 “ResizeObserver loop completed with undelivered notifications”。
 * 改投到下一个宏任务，同一轮多次通知只排一次；若已被同步刷新消化则自动取消，不重复刷新。
 */
function queueObserverLayoutRefresh(): void {
  if (observerLayoutTimer) return;
  observerLayoutTimer = window.setTimeout(() => {
    observerLayoutTimer = 0;
    refreshLayout();
  }, 0);
}
let splitResizer: ReturnType<typeof attachSplitResizer>;
function bindStage() {
  splitResizer = attachSplitResizer({
    container: panes, resizer: $('split-resizer'), minRatio: .28, maxRatio: .72, initialRatio: settings.splitRatio ?? .5,
    onChange() { clearJumpHighlights(); },
    onCommit(ratio) {
      settings.splitRatio = ratio;
      void bridge.settingsSet({ splitRatio: ratio });
      refreshLayout();
    },
  });
  const resize = new ResizeObserver(() => queueObserverLayoutRefresh());
  for (const el of [panes, $('editor-stage'), $('primary-pane'), $('external-change-banner'), $('workspace'), $('sidebar')]) resize.observe(el);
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

// 批注按文件路径保存；未命名稿只在本标签内共享审阅记录。
const reviewKey = (tab: DocTab) => tab.reviewFallbackKey ?? tab.path ?? `untitled:${tab.id}`;
const reviewButton = $<HTMLButtonElement>('btn-review');
const reviewTip = '正在只读审阅，点顶栏小锁即可恢复编辑';
function blockReviewEdit() {
  if (!getActiveTab()?.reviewLocked) return false;
  showToast(reviewTip);
  return true;
}
function setReviewRail(notes: boolean) {
  captureOutlineScroll();
  $('review-host').classList.toggle('hidden', !notes);
  $('outline-list').classList.toggle('hidden', notes);
  for (const button of document.querySelectorAll<HTMLElement>('[data-rail]')) {
    button.setAttribute('aria-pressed', String((button.dataset.rail === 'review') === notes));
  }
  if (!notes && isOutlineVisible()) renderOutline(false);
}
function openReview() {
  if (immersiveMode) toggleImmersive(false);
  if (!outlineRightVisible) {
    if ($('sidebar').classList.contains('hidden')) toggleSidebar(true, false);
    switchSidebarPane('outline', { byUser: true, autoFocus: false });
  }
  setReviewRail(true);
}
function currentReviewText() {
  const tab = getActiveTab();
  if (!tab || tab !== mountedTab || tab === closingTab || isClosingWindow) return null;
  if (tab.saveQueue || tab.fileBusy || isMathPopoverOpen()) { showToast('请先完成当前操作'); return null; }
  if (!prepareDocument() || tab !== mountedTab) return null;
  return getCurrentMarkdown();
}
const reviewPanel = initReviewPanel({
  panelHost: $('review-host'), bannerHost: $('review-banner-host'), overlayHost: $('review-overlays'),
  getView: () => mountedTab && !usesSource() ? blueEd.editor.view : null,
  storage: reviewPanelStorage(key => {
    const tab = getActiveTab();
    if (tab && tab === mountedTab && reviewDocKey(reviewKey(tab)) === key) return tab.reviewLocked;
  }),
  onToast: showToast, onOpenPanel: openReview,
  onCount: size => {
    for (const label of document.querySelectorAll('[data-review-count]')) label.textContent = size ? ` · ${size}` : '';
  },
  currentText: currentReviewText,
  jumpSource: (start, end) => {
    if (!usesSource()) return false;
    selectSourceRange(start, end, primarySource);
    if (start === end) {
      const band = flashSourceLine(primarySource, start);
      if (band) flashJumpTargets([{ el: band, ephemeral: true }]);
    }
    return true;
  },
  onReadOnlyChange: locked => {
    const tab = getActiveTab();
    if (!tab || tab !== mountedTab) return;
    const wasLocked = tab.reviewLocked;
    if (locked && !wasLocked) tab.content = getCurrentMarkdown();
    tab.reviewLocked = locked;
    if (locked) {
      stopAuto(tab);
      stopDraftTimers(tab);
      if (!wasLocked) {
        invalidateImageUploadsForTab(tab.id);
        blueEd.invalidateImages();
      }
    } else if (wasLocked && tab.dirty) {
      scheduleDraftSave(tab);
      scheduleAuto(tab);
    }
    blueEd.setReviewReadOnly(locked);
    primarySource.readOnly = splitSource.readOnly = locked;
    reviewButton.setAttribute('aria-pressed', String(locked));
    reviewButton.title = locked ? '退出只读审阅，恢复编辑' : '切换到只读审阅';
    document.body.classList.toggle('review-locked', locked);
  },
});
function toggleReview() {
  if (reviewButton.disabled) return;
  if (getActiveTab()?.reviewLocked) reviewPanel.setReadOnly(false);
  else void enterReview();
}

async function enterReview(afterLock?: () => void) {
  const tab = getActiveTab(), epoch = loadEpoch;
  if (!tab || tab.reviewLocked || tab.reviewLockPending || reviewButton.disabled) return;
  const request = { failed: false };
  tab.reviewLockPending = request;
  const current = () => !request.failed && tab === getActiveTab() && tab === mountedTab && epoch === loadEpoch && !tab.reviewLocked && !reviewButton.disabled;
  try {
    // 先检查正在写的任务本身是否成功，不能用后一次排队的结果掩盖前一次失败。
    let savedRevision: number | undefined;
    while (current()) {
      if (tab.saveQueue) {
        if (!await tab.saveQueue) {
          // 本次锁定没有成功，保留未保存状态，给原稿一次正常的自动保存机会。
          if (tab.dirty) tab.autoFailed = false;
          return;
        }
        continue;
      }
      if (tab.draftQueue && draftWrites.has(tab.draftQueue)) {
        // 等待旧稿期间，停笔计时器可能已把新稿排到了队尾。
        savedRevision = tab.queuedDraftRevision;
        if (!await tab.draftQueue) return;
        continue;
      }
      const content = currentReviewText();
      if (content === null || !current()) return;
      if (!tab.dirty || savedRevision === tab.editRevision) break;
      tab.content = content;
      savedRevision = tab.editRevision;
      if (!await saveDraftNow(tab)) return;
    }
    if (!current() || !reviewPanel.setReadOnly(true)) return;
    if (afterLock) afterLock();
    else showToast(usesSource() ? '原稿已锁定，切回排版正文即可写批注' : '原稿已锁定，选中文字即可写批注');
  } catch (err) {
    showToast(`未能进入只读审阅，请先保存正文。${errorText(err)}`);
  } finally {
    tab.reviewLockPending = undefined;
    if (tabs.includes(tab) && !tab.reviewLocked && tab.dirty) {
      if (!draftTimers.has(tab.id)) scheduleDraftSave(tab);
      if (tab.autoTimer === undefined) scheduleAuto(tab);
    }
  }
}
function mountReview(tab: DocTab, text: string) {
  reviewButton.disabled = false;
  reviewPanel.openDocument({ docKey: reviewKey(tab), external: tab.reviewExternal, text,
    displayPath: () => reviewDisplayPath(tab.path || tab.title, getWorkspaceDir()) });
}
function suspendReview() {
  reviewButton.disabled = true;
  reviewPanel.suspend();
}
function resumeReview(token = activationSeq) {
  if (token !== activationSeq || !reviewPanel.suspended || !mountedTab || mountedTab !== getActiveTab() || mountedTab === closingTab) return;
  mountReview(mountedTab, getCurrentMarkdown());
}
const reviewMigrationWarning = '批注未能随文件迁移，原记录仍保留在本机';
// 改名移动记录，另存为保留原稿与副本各自的记录。
function reviewPathChanged(tab: DocTab, previous: string | null, mode: 'rename' | 'saveAs') {
  const from = tab.reviewFallbackKey ?? previous ?? `untitled:${tab.id}`;
  const to = tab.path ?? `untitled:${tab.id}`;
  const migrated = createReviewStore().migrate(from, to, mode);
  // 改名失败时原记录仍属于这篇稿子。另存为后原记录归原稿，副本必须改用自己的键。
  if (!migrated && mode === 'rename') {
    tab.reviewFallbackKey = from;
    return false;
  }
  tab.reviewFallbackKey = undefined;
  if (mode === 'saveAs') tab.reviewExternal = false;
  if (tab === mountedTab && tab === getActiveTab()) mountReview(tab, getCurrentMarkdown());
  return migrated;
}

// 非编辑态下浏览器可能只更新原生选区，复制和导出统一从当前文档树读取。
function richSelection() {
  const { view, state } = blueEd.editor;
  if (!getActiveTab()?.reviewLocked) return state.selection;
  const sel = window.getSelection();
  if (!sel?.rangeCount || sel.isCollapsed || !view.dom.contains(sel.anchorNode) || !view.dom.contains(sel.focusNode)) return state.selection;
  const range = sel.getRangeAt(0);
  const from = view.posAtDOM(range.startContainer, range.startOffset);
  const to = view.posAtDOM(range.endContainer, range.endOffset);
  return from >= 0 && to >= from ? { from, to, empty: from === to } : state.selection;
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
    const { from, to, empty } = richSelection();
    return empty ? '' : blueEd.editor.state.doc.textBetween(from, to, '\n');
  },
  getEditorText: () => usesSource() ? sourcePlainText(getCurrentMarkdown()) : blueEd.editor.getText(),
  getEditorJson: () => blueEd.editor.getJSON(),
  getEditorDom: () => {
    const dom = blueEd.editor.view.dom;
    if (!getActiveTab()?.reviewLocked) return dom;
    // 打印保留公式与代码高亮，只从惰性副本中剥离批注和对照标记。
    const copy = document.createElement('template').content.ownerDocument.importNode(dom, true);
    copy.querySelectorAll('.review-pin, .review-widget').forEach(el => el.remove());
    for (const el of copy.querySelectorAll('.review-quote, .review-insert')) {
      if (el.tagName === 'SPAN') el.replaceWith(...el.childNodes);
      else {
        el.classList.remove('review-quote', 'review-insert', 'review-current');
        el.removeAttribute('data-review-note');
        el.removeAttribute('data-review-hunk');
      }
    }
    return copy;
  },
  isSourceMode: usesSource,
  getFallbackSkin: () => settings.skin,
  showToast,
  highlighter: lowlight,
  getLoadGen: () => blueEd.getDocumentGeneration(),
});

initHistoryDialog({
  isReadOnly: () => !!getActiveTab()?.reviewLocked,
  isLargeFile, prepare: prepareDocument,
  getActiveTab: () => getActiveTab(),
  getMarkdown: committedMarkdown,
  onRestored: (content, tabId, docPath) => {
    const tab = getActiveTab();
    if (isClosingWindow || !tab || tab.id !== tabId || tab.path !== docPath) throw new Error('当前文档已切换');
    if (tab.reviewLocked) throw new Error(reviewTip);
    // 时光机恢复会整篇换稿：作废旧图片上传任务与本地副本记录
    invalidateImageUploadsForTab(tab.id);
    blueEd.invalidateImages();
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
  confirmDiscard: async () => (await showConfirmDialog({ title: '放弃当前修改？', message: '加载磁盘版本会替换当前修改。当前稿是大文件时不会自动备份，要保留修改，请取消并另存为新文件。', primaryText: '放弃修改并加载', cancelText: '取消', danger: true })) === 'primary',
  showToast,
  saveActiveTab: () => saveActiveTab(false),
  isDesktop: () => bridge.isTauri(),
  hasPendingHtml: tab => hasPendingHtml(tab as DocTab),
  isInteractionBlocked: ignoreDialogId => syncInteractionBlocked(ignoreDialogId),
  isForegroundFocused: () => document.visibilityState === 'visible' && document.hasFocus(),
  isTabMounted: tab => mountedTab === tab && activeTabId === tab.id,
  getActivationSeq: () => activationSeq,
  onAutoSaveUnblocked: tab => {
    const target = tab as DocTab;
    if (tabs.includes(target) && canAutoSave(target)) scheduleAuto(target);
  },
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
  onUnopenedFileRenamed: (from, to) => {
    const migrated = createReviewStore().migrate(from, to, 'rename');
    if (!migrated) showToast(reviewMigrationWarning);
    return migrated;
  },
  onTabsRenamed: (affected) => {
    for (const tab of affected) {
      // 改名后旧路径的上传任务、凭据与会话记录全部作废；活动标签同步递增加载代数并重置待传节点锚点
      invalidateImageUploadsForTab(tab.id);
      if (tab === getActiveTab()) blueEd.invalidateImages({ bumpLoadGen: true });
    }
  },
  revealSearchHit: (term, line) => revealSearchHit(term, line, usesSource() ? getCurrentMarkdown() : getActiveTab()?.content ?? ''),
  onUserWorkspaceChange: () => { workspaceUserManaged = true; },
  isInteractionBlocked: () => baseInteractionBlocked(),
  onInteractionEnd: () => wakeDeferred(),
} satisfies FileTreeDeps);

initFindAndCmd({
  blockReviewEdit, toggleReview, openReview, copyReview: reviewPanel.showPreview,
  getActiveSourceInput: currentSource,
  getActiveTabId: () => activeTabId,
  toggleImmersive, togglePeek, setImmersiveWing,
  resetSplitRatio: () => splitResizer.reset(true),
  isSourceMode: usesSource, isLargeFile, prepare: prepareDocument,
  revision: () => getActiveTab()?.editRevision,
  getEditorHost: () => usesSource() ? {
    ...blueEd,
    getHeadings: sourceHeadings,
    scrollToPos: (pos: number) => jumpToHeadingPos(pos, 'md'),
  } : {
    ...blueEd,
    scrollToPos: (pos: number) => jumpToHeadingPos(pos, 'pm'),
  },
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
  setOutlineDock,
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
    // 只更新下次启动选项，不中途清除可能仍在使用的启动占位标记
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
  onImageUploadChange: () => imageUploadCtrl?.onSettingsChanged(),
  onImageUploadChangeStart: (kind) => imageUploadCtrl?.beginConfigChange(kind),
  onImageUploadChangeEnd: () => imageUploadCtrl?.endConfigChange(),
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
  clearJumpHighlights();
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
  clearJumpHighlights();
  // 写入宽度后合并刷新一次布局，拖动跨过临界宽度时立即切换大纲位置
  queueLayoutRefresh();
  if (persist) persistSidebarWidth(next);
}

/** 宽度保存成功后更新已确认值并同步首帧缓存；拖动途中只调布局不写缓存 */
function persistSidebarWidth(next: number): void {
  void bridge.settingsSet({ sidebarWidth: next }).then(() => {
    confirmedSidebarWidth = next;
    syncBootCache();
  }).catch(() => {});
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
      if (moved && sidebarWidth !== saved) persistSidebarWidth(sidebarWidth);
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

// ---------- 侧栏显隐、页签意图与右侧大纲停靠 ----------
/** 用户上一次手动选中的左栏页签（持久化），与本次窗口想看的页以及实际显示的页分开 */
let requestedSidebarPane: SidebarPane = 'files';
/** 当前实际显示的左栏页签，由 paintSidebarPane 按停靠状态算出 */
let currentSidebarPane: SidebarPane = 'files';
/** byUser 标记用户亲手切页（即使 persist 为 false），用于区分系统自动切页与用户主动切页 */
type SidebarSwitchOptions = SidebarOptions & { byUser?: boolean };
/** 右侧大纲布局状态：只在内存中推算，不写入配置 */
let outlineFitsRight = false;
let outlineRightVisible = false;
/** 上一轮已应用的大纲可见性，用于判断不可见→可见，避免状态改完后再倒推旧值 */
let outlineVisibleApplied = false;
/** 启动早期观察回调先不挪动列表，等真实设置与布局接管后再同步 */
let dockLayoutReady = false;
/** 列表换过宿主且尚未重绘，始终可见时据此检查快照是否过期 */
let outlineHostMoved = false;
/** 同一篇文档大纲列表的滚动位置；隐藏或移动时保留，显示后再还原 */
let outlineScrollTop = 0;
let outlineScrollTab = '';
/** 启动异常兜底后暂停右侧停靠，直到首篇文档真正装好；这期间左侧大纲仍照常显示 */
let bootFailureFallback = false;

/**
 * 记下当前大纲列表的滚动位置。只有列表原本已显示在布局中（上一轮可见状态为真，且节点确实可见）
 * 才读取；隐藏或刚从隐藏恢复布局时读到的 0 绝不覆盖先前保存的值。
 * jsdom 没有真实布局尺寸，改用隐藏类与沉浸类作同样判断。
 */
function captureOutlineScroll(): void {
  if (!outlineVisibleApplied || !isOutlineVisible() || $('outline-list').classList.contains('hidden')) return;
  const tab = getActiveTab();
  if (!tab || outlineScrollTab !== tab.id) return;
  const ul = $<HTMLElement>('outline-list');
  const inLayout = ul.offsetParent !== null || ul.clientHeight > 0;
  const domVisible = !ul.closest('.hidden') && !document.body.classList.contains('immersive-mode');
  if (!inLayout && !domVisible) return;
  outlineScrollTop = ul.scrollTop;
}

function applySidebarVisibility(next: boolean): void {
  // 给左栏加 .hidden 之前先保存大纲滚动位置
  captureOutlineScroll();
  const sb = $('sidebar');
  sb.classList.toggle('hidden', !next);
  document.documentElement.classList.remove('boot-sidebar-hidden');
  $('btn-sidebar').classList.toggle('active', next);
}

function toggleSidebar(force?: boolean, persist = true): void {
  // 收起左栏前先记下可见大纲的滚动位置；沉浸状态下 toggleImmersive 内部也会先记录一次
  captureOutlineScroll();
  const sb = $('sidebar');
  if (immersiveMode) toggleImmersive();
  const next = force !== undefined ? force : sb.classList.contains('hidden');
  applySidebarVisibility(next);
  refreshLayout();
  if (persist) {
    settings.sidebar = next;
    void bridge.settingsSet({ sidebar: next });
  }
  syncBootCache();
}

function setDockInert(inert: boolean): void {
  const dock = $('outline-dock');
  (dock as HTMLElement & { inert: boolean }).inert = inert;
  if (dock.hasAttribute('inert') !== inert) dock.toggleAttribute('inert', inert);
}

/** 按停靠状态算出左侧实际显示的页并只改界面，不记偏好、不聚焦、不反调 switchSidebarPane */
function paintSidebarPane(): void {
  const pane: SidebarPane = outlineFitsRight && requestedSidebarPane === 'outline' ? 'files' : requestedSidebarPane;
  currentSidebarPane = pane;
  const hideOutlineTab = outlineFitsRight;
  document.querySelectorAll<HTMLButtonElement>('.stab').forEach((btn) => {
    if (btn.dataset.pane === 'outline' && hideOutlineTab) {
      btn.classList.add('hidden');
      btn.classList.remove('active');
      btn.setAttribute('aria-selected', 'false');
      btn.tabIndex = -1;
      return;
    }
    btn.classList.remove('hidden');
    const active = btn.dataset.pane === pane;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
    btn.tabIndex = active ? 0 : -1;
  });
  $('pane-files').classList.toggle('hidden', pane !== 'files');
  $('pane-outline').classList.toggle('hidden', pane !== 'outline');
  $('pane-search').classList.toggle('hidden', pane !== 'search');
}

/** 接收选页意图并按原参数处理 persist、byUser、autoFocus，再只改界面 */
function switchSidebarPane(pane: SidebarPane, opts: SidebarSwitchOptions = {}): void {
  const { persist = false, autoFocus = true, byUser = false } = opts;
  // 切到其他页签前记下当前大纲滚动位置，切回来时还原
  captureOutlineScroll();
  requestedSidebarPane = pane;
  if (byUser || persist === true) userChangedSidebarPane = true;
  if (persist === true) {
    settings.sidebarPane = pane;
    void bridge.settingsSet({ sidebarPane: pane });
  }
  const wasVisible = outlineVisibleApplied;
  paintSidebarPane();
  const nowVisible = isOutlineVisible();
  // 手动再点已选中的大纲页签仍强制刷新；从不可见变为可见时立即渲染
  if (nowVisible && (!wasVisible || requestedSidebarPane === 'outline')) renderOutline();
  outlineVisibleApplied = nowVisible;
  if (pane === 'search' && autoFocus) $<HTMLInputElement>('ws-search-input').focus();
}

/** 统一的大纲可见性判断；启动尚未交给正式布局与换稿隔离期不读旧稿。启动异常兜底期间右侧停靠暂停，左侧大纲仍可用 */
function isOutlineVisible(): boolean {
  if (!getActiveTab()) return false;
  if (immersiveMode) return false;
  if (!dockLayoutReady) {
    return bootFailureFallback && !$('sidebar').classList.contains('hidden') && currentSidebarPane === 'outline';
  }
  return outlineRightVisible || (!$('sidebar').classList.contains('hidden') && currentSidebarPane === 'outline');
}

/** 首篇文档装好并完成大纲渲染后，撤掉右栏启动期间的临时不可见与 inert */
function revealOutlineDockContent(): void {
  if (!outlineRightVisible) return;
  const dock = $('outline-dock');
  if (dock.classList.contains('hidden')) return;
  if (dock.style.visibility === 'hidden') dock.style.visibility = '';
  setDockInert(false);
}

function isHiddenOrInert(el: HTMLElement): boolean {
  let node: HTMLElement | null = el;
  while (node && node !== document.body) {
    if (node.classList.contains('hidden')) return true;
    if ((node as HTMLElement & { inert?: boolean }).inert === true || node.hasAttribute('inert')) return true;
    node = node.parentElement;
  }
  return false;
}

/** 自动布局让原焦点控件消失时，按优先级转到仍可见的操作 */
function focusAfterOutlineLayout(): void {
  let target: HTMLElement | null = null;
  if (immersiveMode) {
    target = $('btn-immersive');
  } else if (outlineRightVisible && !isHiddenOrInert($('outline-dock'))) {
    target = $('btn-outline-left');
  } else if (!$('pane-outline').classList.contains('hidden') && !$('sidebar').classList.contains('hidden')) {
    target = $('btn-outline-right');
  } else {
    const tab = !$('sidebar').classList.contains('hidden')
      ? document.querySelector<HTMLElement>(`.stab[data-pane="${currentSidebarPane}"]:not(.hidden)`)
      : null;
    target = tab ?? $('btn-sidebar');
  }
  target?.focus?.({ preventScroll: true });
}

/**
 * 集中同步右侧大纲：先量工作区与左栏宽度算目标状态，再移动唯一的列表、设置显隐与 inert、
 * 绘制左栏实际页，最后按可见性变化决定是否重绘与修复焦点。不调用布局、显隐或切页入口。
 */
function syncOutlineDock(options: { deferRender?: boolean } = {}): void {
  if (!dockLayoutReady) return;
  // 隐藏或移动列表前先保存可见时的滚动位置；已隐藏的节点不回读
  captureOutlineScroll();
  const workspace = $('workspace');
  const sidebar = $('sidebar');
  const dock = $('outline-dock');
  const ul = $<HTMLElement>('outline-list');
  const drawer = window.matchMedia?.('(max-width: 610px)').matches === true;
  const workspaceWidth = workspace.getBoundingClientRect().width;
  const leftWidth = sidebar.classList.contains('hidden') || drawer ? 0 : sidebar.getBoundingClientRect().width;
  const next = resolveOutlineDock(settings.outlineDock, {
    workspaceWidth, leftWidth, drawer, split: usesSplit(), immersive: immersiveMode,
  });
  const prevFits = outlineFitsRight;
  const prevRightVisible = outlineRightVisible;
  const wasVisible = outlineVisibleApplied;
  const activeBefore = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const tab = getActiveTab();
  const host = next.fitsRight ? dock : $('pane-outline');
  const hostChanged = ul.parentElement !== host;
  const rightChanged = prevRightVisible !== next.rightVisible;
  const crossed = prevFits !== next.fitsRight;
  // 切换偏好、变更宿主、右栏显隐切换或宽度跨界前同步清掉旧高亮
  if (hostChanged || rightChanged || crossed) clearAllJumpFlash();
  // 移动前已在函数开头调用 captureOutlineScroll 记下位置；隐藏时不回读 0
  outlineFitsRight = next.fitsRight;
  outlineRightVisible = next.rightVisible;
  // 已选择右侧但暂时避让时，左侧按钮的 title 与可访问说明要讲清会自动移过去、如何取消
  const rightButton = $('btn-outline-right');
  const avoided = normalizeOutlineDock(settings.outlineDock) === 'right' && !next.rightVisible;
  const avoidTip = '已选择右侧，空间够用时自动移过去。可在命令面板收回左侧';
  const rightTitle = avoided ? avoidTip : '停靠到右侧';
  if (rightButton.dataset.avoided !== String(avoided)) rightButton.dataset.avoided = String(avoided);
  if (rightButton.title !== rightTitle) rightButton.title = rightTitle;
  if (rightButton.getAttribute('aria-description') !== (avoided ? avoidTip : '')) {
    rightButton.setAttribute('aria-description', avoided ? avoidTip : '');
  }
  const reserve = next.fitsRight ? 'var(--outline-dock-width)' : '0px';
  if (workspace.style.getPropertyValue('--outline-reserve') !== reserve) workspace.style.setProperty('--outline-reserve', reserve);
  if (hostChanged) {
    host.appendChild(ul);
    host.appendChild($('review-host'));
    outlineHostMoved = true;
  }
  paintSidebarPane();
  const hasDoc = !!tab;
  if (next.rightVisible) {
    if (dock.classList.contains('hidden')) dock.classList.remove('hidden');
    const hiddenContent = !hasDoc;
    const visibility = hiddenContent ? 'hidden' : '';
    if (dock.style.visibility !== visibility) dock.style.visibility = visibility;
    setDockInert(hiddenContent);
  } else {
    if (!dock.classList.contains('hidden')) dock.classList.add('hidden');
    if (dock.style.visibility) dock.style.visibility = '';
    setDockInert(true);
  }
  const nowVisible = isOutlineVisible();
  if (options.deferRender) {
    if (!nowVisible) outlineVisibleApplied = false;
    if (nowVisible && tab && outlineScrollTab === tab.id) ul.scrollTop = outlineScrollTop;
  } else {
    outlineVisibleApplied = nowVisible;
    if (nowVisible) {
      if (!wasVisible || (outlineHostMoved && outlineIsStale())) renderOutline(false);
      outlineHostMoved = false;
      if (tab && outlineScrollTab === tab.id) ul.scrollTop = outlineScrollTop;
    }
  }
  if (activeBefore && activeBefore !== document.body && activeBefore !== document.documentElement && isHiddenOrInert(activeBefore)) {
    focusAfterOutlineLayout();
  }
}

/** 右停靠受阻时按沉浸、分屏、抽屉、宽度的顺序解释首个原因；能显示右栏时返回 null */
function outlineDockBlockedNotice(): string | null {
  if (normalizeOutlineDock(settings.outlineDock) !== 'right') return null;
  if (immersiveMode) return '已选择右侧大纲。退出沉浸后，空间够用时会显示。';
  if (outlineRightVisible) return null;
  if (usesSplit()) return '已选择右侧大纲。关闭分屏后，空间够用时会显示。';
  const drawer = window.matchMedia?.('(max-width: 610px)').matches === true;
  const workspaceWidth = $('workspace').getBoundingClientRect().width;
  const sidebar = $('sidebar');
  if (!drawer && !sidebar.classList.contains('hidden') && workspaceWidth - OUTLINE_DOCK_WIDTH >= OUTLINE_MIN_STAGE_WIDTH) {
    return '大纲暂留左侧。收起左栏或拉宽窗口后会移到右侧。';
  }
  return '窗口较窄，大纲暂留左侧。拉宽窗口后会移到右侧。';
}

let outlineDockSaveSeq = 0;
type OutlineDockSource = 'left-button' | 'right-button' | 'command';

/**
 * 只提交 {outlineDock: target}。队列里每一次真正写成功都立刻更新已确认方向与首帧缓存，
 * 不管后面是否已有更新的请求排队；序号只用来判断失败时旧请求是否还要弹提示。
 */
function saveOutlineDockPreference(target: OutlineDock, changed: boolean, notice: string | null): void {
  if (!changed || wasSettingsLoadFailed()) return;
  const seq = ++outlineDockSaveSeq;
  settingWrite = settingWrite.then(async () => {
    await bridge.settingsSet({ outlineDock: target });
    confirmedOutlineDock = target;
    syncBootCache();
  }).catch(() => {
    if (seq !== outlineDockSaveSeq) return;
    showToast(notice ? `${notice}设置没能保存，重启后可能恢复` : '设置没能保存，重启后可能恢复');
  });
}

/**
 * 「停靠右侧」「收回左侧」按钮与命令面板的唯一入口，接收明确目标方向与调用来源并当次只绘制最终布局。
 * 按钮来源由监听器显式传入，不依赖点击后的 activeElement（WebKit 鼠标点按钮时可能仍停在 body）。
 */
function setOutlineDock(target: OutlineDock, source: OutlineDockSource = 'command'): void {
  if (!bootReady || isClosingWindow) return;
  if (isComposing()) return showToast('请先完成输入');
  // 改动方向或隐藏右侧列表前先记下当前大纲滚动位置
  captureOutlineScroll();
  const next = normalizeOutlineDock(target);
  const prev = normalizeOutlineDock(settings.outlineDock);
  const changed = prev !== next;
  const loadFailed = wasSettingsLoadFailed();
  if (next === 'right') {
    clearAllJumpFlash();
    settings.outlineDock = 'right';
    refreshLayout();
    const notice = outlineDockBlockedNotice();
    if (source === 'left-button' && outlineRightVisible && !$('outline-dock').classList.contains('hidden')) {
      $('btn-outline-left').focus({ preventScroll: true });
    }
    if (notice) showToast(notice + (loadFailed ? '这次调整只在当前窗口生效' : ''));
    else if (loadFailed) showToast('已停靠到右侧，设置读取失败，这次调整只在当前窗口生效');
    saveOutlineDockPreference('right', changed, notice);
    return;
  }
  // 收回左侧：这是明确要求看左侧大纲，成功后在同一轮退出沉浸并显示，跳过这次横移动画
  clearAllJumpFlash();
  const wasImmersive = immersiveMode;
  const applyFinalState = () => {
    settings.outlineDock = 'left';
    requestedSidebarPane = 'outline';
    userChangedSidebarPane = true;
    applySidebarVisibility(true);
  };
  if (wasImmersive) {
    // 先让 toggleImmersive 记录旧锚点，在它写入新状态、测量新位置之前应用上述状态
    toggleImmersive(false, applyFinalState);
  } else {
    applyFinalState();
    refreshLayout();
  }
  saveOutlineDockPreference('left', changed, null);
  if (loadFailed) showToast('已收回左侧，设置读取失败，这次调整只在当前窗口生效');
  $('tab-outline').focus({ preventScroll: true });
}

/**
 * 无目录打开单文件时的轻量引导：若侧栏正停在「文件」页，就临时改看「大纲」。
 * 不写入用户偏好，不改变侧栏显隐、沉浸态与首帧缓存；原本在「搜索」或已手动切走时不打扰。
 * 右栏可用时只记下请求，左侧实际仍显示文件页，随后避让时自然回到大纲。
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
function clearView(keepOutlineScroll = false) {
  aiHandle?.cancelAll();
  loadEpoch++;
  if (!keepOutlineScroll) suspendReview();
  mountedTab = null;
  clearJumpHighlights();
  invalidateHistoryDialog();
  lastSource = null;
  resetSplit();
  original = undefined;
  restoredSources = new WeakMap();
  window.clearTimeout(metaTimer);
  // 换稿、清空或进入大文件模式时丢弃旧大纲的滚动位置与可见性记录；
  // 同一篇文稿在富文本、源码、分屏之间切换时传入 true，保留它的大纲滚动位置
  if (!keepOutlineScroll) {
    // 大纲隐藏时不会立即重建列表，换稿时先清掉两侧栏头的旧数字。
    updateOutlineCount(0);
    outlineScrollTop = 0;
    outlineScrollTab = '';
  }
  outlineVisibleApplied = false;
  outlineHostMoved = false;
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
  // 确认实际分屏后先同步容器与宿主；切稿过程中暂缓读标题，由装好内容后的 refreshWordsAndOutline 一次渲染
  syncOutlineDock({ deferRender: true });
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
  $('outline-list').innerHTML = '';
  outlineSnapshot = undefined;
  blueEd.suspendDocument();
  reviewButton.setAttribute('aria-pressed', 'false');
  reviewButton.title = '切换到只读审阅';
  document.body.classList.remove('review-locked');
  blueEd.setReviewReadOnly(true);
  primarySource.readOnly = true;
  splitSource.readOnly = true;
  for (const src of [primarySource, splitSource]) {
    writeSource(src, '');
    src.setSelectionRange(0, 0);
    src.scrollTop = 0;
  }
  renderTabBar();
  // 隔离期没有活动文档：右栏只保留宽度并暂时隐藏内容，避免露出旧稿
  syncOutlineDock();
}
function showActiveTab(tab: DocTab, scrollTop: number, preserve = false, sizeHint?: number, loadedMs?: number, external = false) {
  // 每次挂载/重载都重建编辑器状态，旧的上传任务与本地副本记录随之作废
  invalidateImageUploadsForTab(tab.id);
  clearJumpHighlights();
  if (outlineScrollTab !== tab.id) {
    outlineScrollTab = tab.id;
    outlineScrollTop = 0;
  }
  // 视图重建完毕后统一按新文档的审阅偏好恢复编辑权限。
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
  // 启动异常兜底后首篇文档真正装好，再恢复右侧自动停靠与正常布局
  if (bootFailureFallback) {
    bootFailureFallback = false;
    dockLayoutReady = true;
    syncOutlineDock();
  }
  syncSplitPane();
  refreshExternalBanner();
  resetFindHits();
  queueLayoutRefresh();
  mountedTab = tab;
  // 重建视图先按原标签保持写保护，避免只读期间启用任何写入口。
  if (external) blueEd.setReviewReadOnly(!!tab.reviewLocked);
  else mountReview(tab, tab.content);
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
  suspendReview();
  const release = holdDocLoading();
  try {
    // 先亮出轻加载提示并让出一帧，确保界面真实画出来后再执行同步解析挂载
    await waitForNextPaint();
    if (token !== activationSeq || !tabs.includes(tab) || isClosingWindow || (opts.canOpen && !opts.canOpen())) return;
    activateTab(tab.id, { ...opts, token, skipHeavyGate: true });
  } finally {
    release();
    if (!tabs.includes(tab)) recoverSwitch(token);
    resumeReview(token);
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
    suspendReview();
    const choice = await chooseComplexityOnce(tab);
    if (token !== activationSeq || !tabs.includes(tab) || isClosingWindow || (opts?.canOpen && !opts.canOpen())) {
      resumeReview(token);
      return false;
    }
    applyComplexityChoice(tab, choice);
  }
  if (token !== activationSeq) return false;
  if (activeTabId === id) { resumeReview(token); return true; }
  if (isComposing()) { resumeReview(token); showToast('请先完成输入'); return false; }
  if (opts?.canOpen && !opts.canOpen()) { resumeReview(token); return false; }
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
  if (activeTabId === id || (isClosingWindow && !opts?.forExit)) return resumeReview(token);
  if (isComposing()) { resumeReview(token); return showToast('请先完成输入'); }
  const tab = tabs.find(t => t.id === id), previous = getActiveTab();
  if (!tab) return;
  lastActivation.set(tab, token);
  const ownerId = opts?.ownerId ?? activeTabId;
  const passOpts: ActivateTabOpts = { ...opts, token, ownerId };
  if (!opts?.forExit && needsComplexPrompt(tab)) {
    suspendReview();
    void chooseComplexityOnce(tab).then((choice) => {
      if (token !== activationSeq || !tabs.includes(tab) || isClosingWindow || (opts?.canOpen && !opts.canOpen())) {
        resumeReview(token);
        return recoverSwitch(token);
      }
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
    if (!commitHtml() || !flushSplit()) return resumeReview(token);
    syncActiveTabContent();
    rememberTab(previous);
    if (!isClosingWindow) triggerAuto(previous);
    invalidateExternalReload(previous);
    forgetTree(previous);
  }
  if (previous) invalidateImageUploadsForTab(previous.id);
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
  // 显式激活并成功挂载后复核该页（与首次打开完成的登记补查合并），并唤醒挂起动作
  probeTabOnActivate(tab);
  wakeDeferred();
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
  if (tab === mountedTab) suspendReview();
  closingTabIds.add(tab.id);
  stopAuto(tab);
  // 关闭标签时作废仍在进行的上传回填，网络任务不阻塞关闭
  invalidateImageUploadsForTab(tab.id);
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
    closingTabIds.delete(tab.id);
    closingTab = null;
    if (tab === mountedTab) resumeReview();
    if (tabs.includes(tab)) scheduleAuto(tab);
    wakeDeferred();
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
    const saveLocked = tab.reviewLocked;
    const choice = await showConfirmDialog({
      title: saveLocked ? '返回文档处理未保存的修改？' : removedOnly ? '重新保存已移除的文件？' : '保存未完成的修改？',
      message: saveLocked ? `「${tab.title}」正在只读审阅。要保留${removedOnly ? '已从磁盘移除的原稿' : '锁定前的修改'}，请返回文档，点小锁恢复编辑后保存。` : removedOnly
        ? `原文件「${tab.title}」已从磁盘移除，是否重新保存？`
        : `文档「${tab.title}」还有未保存的改动，关闭前要保存吗？${tab.path ? '' : `\n${tab.content.trim().slice(0, 60)}`}`,
      primaryText: saveLocked ? '返回文档' : '保存并关闭',
      secondaryText: removedOnly ? '直接关闭' : '不保存直接关闭',
      cancelText: '取消',
    });
    if (choice === 'cancel' || changed()) return 'cancel';
    if (saveLocked && choice === 'primary') {
      if (!blueEd.hasPendingRawHtmlEdit()) activateTab(tab.id, { forExit: true });
      return 'cancel';
    }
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
  clearJumpHighlights();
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
  invalidateImageUploadsForTab(id);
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
    if (existing !== mountedTab) suspendReview();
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
    resumeReview(openToken);
    if (opts?.onOutcome) opts.onOutcome(outcome);
  }
}

function stopAuto(tab: DocTab) {
  window.clearTimeout(tab.autoTimer);
  tab.autoTimer = undefined;
}

function canAutoSave(tab: DocTab) {
  return !tab.reviewLocked && !tab.reviewLockPending && !tab.largeFileMode && tab.dirty && !!tab.path && !tab.fileBusy && !tab.autoFailed && !tab.recoveredFromDraft
    && !tab.externalBlocked && !tab.externalChange && !tab.missingOnDisk && tab.encoding === 'utf8'
    && !isExternalProbePending(tab) && !hasDecodingErrors(tab)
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
    tab.autoTimer = window.setTimeout(() => {
      tab.autoTimer = undefined;
      triggerAuto(tab);
    }, 2000);
  }
}

function recordEdit(tab: DocTab, fromSource: boolean) {
  if (tab.reviewLocked) return;
  tab.reviewExternal = false;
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
  const resume = (folder?: FolderReviewMigration) => {
    fileChanges--;
    targets.forEach((tab, i) => {
      tab.fileBusy = false;
      if (!tabs.includes(tab)) return;
      if (paths[i] !== tab.path) {
        if (folder && paths[i]) {
          // 迁移失败时仍从原位置读写批注，切走再回来也不能用空记录解除锁定。
          if (!folder.migrated || folder.skipped.has(reviewDocKey(paths[i]))) tab.reviewFallbackKey ??= paths[i];
          else if (tab === mountedTab && tab === getActiveTab()) mountReview(tab, getCurrentMarkdown());
        } else if (!reviewPathChanged(tab, paths[i], tab.path ? 'rename' : 'saveAs')) {
          showToast(reviewMigrationWarning);
        }
        if (!tab.path) {
          tab.diskFingerprint = null;
          tab.missingOnDisk = false;
          tab.recoveredFromDraft = true;
        }
        if (tab.dirty) scheduleDraftSave(tab);
        if (tab === getActiveTab()) { blueEd.refreshImages(); syncSplitPane(); }
      }
      scheduleAuto(tab);
      // 改名/删除期间登记过外部通知或聚焦待办：解除 fileBusy 后立刻按当前归属核实，核实一致再恢复自动保存
      notifyExternalSaveSettled(tab);
    });
    wakeDeferred();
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
    wakeDeferred();
    return;
  }
  if (isClosingWindow || closingTab || fileChanges || !bootReady || composing || blueEd.editor.view.composing ||
      $<HTMLDialogElement>('confirm-dialog').open || $<HTMLDialogElement>('input-dialog').open) {
    showToast('请先完成当前操作');
    return;
  }
  if (!flushSplit()) return;
  isClosingWindow = true;
  // 关闭窗口优先保稿：标记全部标签进入关闭态，作废所有在途与排队的图片上传，绝不等待网络任务
  for (const tab of tabs) closingTabIds.add(tab.id);
  imageUploadCtrl?.cancelAll();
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
      closingTabIds.clear();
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
      wakeDeferred();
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
  if (tab.reviewLocked) {
    if (!auto) showToast(reviewTip);
    return false;
  }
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
      if (tab.reviewLockPending) tab.reviewLockPending.failed = true;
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
    if (tab.saveQueue === pending) {
      tab.saveQueue = undefined;
      // 保存队列真正清空后按最新基准核实磁盘版本，并唤醒挂起动作
      notifyExternalSaveSettled(tab);
      wakeDeferred();
    }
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

/** 正文里是否包含使用相对路径的本地图片（另存到其他文件夹时这些图片仍留在原目录） */
function hasLocalRelativeImageRefs(markdown: string): boolean {
  if (!markdown || typeof document === 'undefined') return false;
  const host = document.createElement('div');
  host.innerHTML = markdownToCleanHtml(markdown, { renderMath: false, softLineBreaks: false });
  let found = false;
  host.querySelectorAll('img[src]').forEach((img) => {
    if (found) return;
    const src = (img.getAttribute('src') || '').trim();
    // 带协议（data/http/https/asset/file 等）、盘符绝对路径以及以斜杠开头的路径都不算相对路径
    if (!src || /^[a-z][a-z\d+.-]*:/i.test(src) || /^[\\/]/.test(src)) return;
    found = true;
  });
  return found;
}

function flagSaveConflict(tab: DocTab, missing: boolean) {
  tab.externalBlocked = true;
  tab.missingOnDisk = missing;
  tab.externalChange = missing ? 'removed' : 'modified';
  refreshExternalBanner();
  renderTabBar();
  // 保存返回冲突/缺失/超限时，等保存队列清空后再做一次指纹核实
  if (isSyncDesktop()) requestVerifyAfterSave(tab);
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
        onCompare: disk ? () => {
          activateTab(tab.id, { forExit: true });
          // 手动对比等原保存队列清空后再执行，不被自动对比去重挡住
          const open = () => { void showExternalConflictDiff({ manual: true }); };
          if (tab.saveQueue) void tab.saveQueue.then(open, open);
          else open();
        } : undefined,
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
  // 跨目录另存为且正文含本地相对路径图片：写入前明确提醒原图不会自动搬动，并允许取消
  if (oldPath && !isSamePath(dirname(targetPath), dirname(oldPath)) && hasLocalRelativeImageRefs(tab.content)) {
    const choice = await showConfirmDialog({
      title: '另存到其他文件夹？',
      message: `正文里的本地图片用的是相对位置，另存到其他文件夹后，这些图片仍留在原来的文件夹「${dirname(oldPath)}」，不会自动复制或搬走，新位置的文档可能无法显示这些图片。`,
      primaryText: '仍然另存',
      cancelText: '取消',
    });
    if (choice !== 'primary') return false;
    if ((initialActive && getActiveTab() !== tab) || !tabs.includes(tab) || tab.fileBusy || oldPath !== tab.path || sequence !== tab.externalEventSeq ||
        (getActiveTab() === tab && (composing || blueEd.editor.view.composing))) return false;
  }
  const { editRevision, content, currentDoc } = tab;
  const bytes = outputBytes(content, eol);
  const protectedWrite = tab.largeFileMode || bytes >= LARGE_FILE_BYTES;
  if (mode !== 'manual' && protectedWrite && !tab.largeFileMode) enterLarge(tab, content, usesSource(tab) ? primarySource : undefined, bytes);
  if (tab.reviewLocked || (mode !== 'manual' && !canAutoSave(tab))) return false;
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
  let reviewMigrated = true;
  if (oldPath !== targetPath) {
    reviewMigrated = reviewPathChanged(tab, oldPath, oldPath ? 'saveAs' : 'rename');
    // 另存为换了文档路径：旧路径下的上传任务、凭据与本地副本记录全部作废，加载代数同步递增
    invalidateImageUploadsForTab(tab.id);
    if (getActiveTab() === tab) blueEd.invalidateImages({ bumpLoadGen: true });
    // 另存为换路径：一并清掉标签上属于旧路径的提示与阻塞，重置本轮记录，再按新路径核对
    tab.externalChange = null;
    tab.externalBlocked = false;
    tab.missingOnDisk = false;
    resetExternalSyncState(tab);
    if (isSyncDesktop()) requestVerifyAfterSave(tab);
  } else if (isSyncDesktop() && mode === 'manual') {
    // 用户主动保存成功：明确解决外部冲突/忽略状态，解锁自动保存；期间若来了新通知仍需在队列清空后核实
    tab.externalChange = null;
    tab.externalBlocked = false;
    tab.missingOnDisk = false;
    resetExternalSyncState(tab);
    if (tab.externalEventSeq !== sequence) noteSaveConflictPending(tab);
  } else if (tab.externalEventSeq === sequence) {
    tab.externalChange = null;
    tab.externalBlocked = false;
    tab.missingOnDisk = false;
    // 明确成功解决冲突：重置这一轮的外部版本记录
    resetExternalSyncState(tab);
  } else {
    // 写入途中到达了新的外部通知：即使本次写入成功，也先保留横幅与本地内容，等用户手动加载
    if (isSyncDesktop()) noteSaveConflictPending(tab);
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
  let message = tab.dirty ? `已保存「${tab.title}」的上一版，新改动尚未保存` : `已保存 ${tab.title}`;
  if (oldSnapshotFailed) message = `已保存「${tab.title}」，${result.snapshotStatus === 'failed' ? '新旧文件均未能留档' : '原文件未能留档'}`;
  else if (result?.snapshotStatus === 'failed') message = `「${tab.title}」正文已保存，时光机留档失败，关闭时会重试`;
  if (!reviewMigrated) message += `。${reviewMigrationWarning}`;
  showToast(message);
  if (!hasWorkspaceDir()) {
    syncWorkspaceEmptyState();
    // 首次保存或另存为拿到真实路径后，按单文件规则临时切到「大纲」（不写偏好、不强行展开隐藏侧栏）
    if (oldPath !== targetPath) preferOutlineForSingleFile();
  } else {
    // 保存成功后只排队静默重读父目录，不提前删掉父目录的展示快照，也不整树重绘：
    // 这样既不会冲掉正在输入的新建/重命名框，也不会与子目录交错刷新时把有效目录树清空
    requestSilentTreeRefresh([dirname(targetPath)]);
  }
  if (trigger === 'save-as' || oldPath !== targetPath) onSessionChange();
  return !tab.dirty;
}

// 草稿写入与清理也要按序，避免慢写入在保存成功后又留下旧稿。
function queueDraft(tab: DocTab, write: (id: string) => Promise<void>, merge = false): Promise<boolean> {
  const id = tab.draftId ?? tab.id;
  tab.queuedDraftRevision = merge ? tab.editRevision : undefined;
  if (merge && tab.pendingDraft) { tab.pendingDraft.run = write; return tab.draftQueue!; }
  const job = { run: write };
  tab.pendingDraft = merge ? job : undefined;
  tab.draftQueue = (tab.draftQueue ?? Promise.resolve()).then(async () => {
    if (tab.pendingDraft === job) tab.pendingDraft = undefined;
    await job.run(id);
    return true;
  }).catch(err => {
    // 锁定时队尾可能已有更新的草稿，前一笔失败也必须取消这次锁定。
    if (tab.reviewLockPending) tab.reviewLockPending.failed = true;
    showToast(`草稿未能保存，请先复制保留内容。${errorText(err)}`);
    return false;
  });
  const pending = tab.draftQueue;
  draftWrites.add(pending);
  void pending.finally(() => draftWrites.delete(pending));
  return pending;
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

function saveDraftNow(tab: DocTab): Promise<boolean> | undefined {
  if (!tabs.includes(tab) || !tab.dirty || tab.reviewLocked) {
    stopDraftTimers(tab);
    return;
  }
  const content = tab.id === activeTabId ? draftMarkdown() : tab.content;
  const { path, diskFingerprint } = tab;
  if (!tab.largeFileMode && isLargeDocument(content) && (tab !== getActiveTab() || (!isComposing() && !hasPendingHtml(tab)))) {
    enterLarge(tab, content, usesSource(tab) ? primarySource : undefined);
  }
  // 只在排队前检查锁定，已经排好的最后一版必须按顺序写完。
  const saved = queueDraft(tab, id => bridge.draftSave(id, path, content, diskFingerprint), true);
  stopDraftTimers(tab);
  return saved;
}

function scheduleDraftSave(tab: DocTab): void {
  if (tab.reviewLocked) return;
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
function applyDiskVersion(raw: SyncTab, file: ReadFileResp, manual: boolean, before: string, scrollTop = 0, silent = false) {
  const tab = raw as DocTab, active = tab === getActiveTab();
  // 外部刷新/手动加载磁盘版本后，旧的上传任务与本地副本记录立即作废
  invalidateImageUploadsForTab(tab.id);
  if (active) blueEd.invalidateImages();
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
      // 同一篇文稿重载视图：保留它的大纲滚动位置
      captureOutlineScroll();
      clearView(true);
      forgetTree(tab);
      showActiveTab(tab, scrollTop, false, undefined, ms, true);
    } catch (err) {
      Object.assign(tab, old);
      if (blueEd.editor.state !== previous || draftMarkdown() !== before) {
        clearView(true);
        forgetTree(tab);
        showActiveTab(tab, scrollTop);
      }
      throw err;
    }
  } else if (active) {
    cancelSplit();
    clearJumpHighlights();
    invalidateHistoryDialog();
    if (!usesSource()) recordLoadedSource(file.content);
    refreshWordsAndOutline();
    refreshExternalBanner();
    resetFindHits();
    syncSplitPane();
  }
  if (before !== file.content) tab.reviewExternal = true;
  reviewPanel.externalUpdate(file.content, reviewKey(tab), before, active && tab === mountedTab, tab.reviewLocked);
  clearTabDraft(tab);
  renderTabBar();
  if (active && (hasDecodingErrors(tab) || file.encoding !== 'utf8')) showToast('原文件编码需要保留，建议另存为新文件');
  else if (active && !large && (manual || redraw) && !silent) showToast(manual ? '已加载磁盘最新版本' : `「${tab.title}」已在外部更新，已自动刷新`);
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
  if (blockReviewEdit()) return true;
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
  // 同一篇文稿切换富文本或源码：先记下当前大纲滚动位置，再以保留方式清理视图
  captureOutlineScroll();
  clearView(true);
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
  resumeReview(token);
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
  // 分屏切换不经过换稿，按新宿主同步显示并立即刷新需要的大纲
  syncOutlineDock();
  syncSplitPane();
  refreshLayout();
}

let splitDiagrams: SplitDiagrams | null = null;
let splitTimer = 0, splitDeadline = 0, composing = false, rightOnly = false;
// 分屏预览最近一次渲染时对应的标签与编辑版本；与当前不一致说明预览还没跟上最新编辑
let previewRevision = -1, previewTabId = '';
function clearSplitTimers() {
  window.clearTimeout(splitTimer);
  window.clearTimeout(splitDeadline);
  splitTimer = splitDeadline = 0;
}
function resetSplit() {
  clearJumpHighlights();
  splitDiagrams?.dispose();
  splitDiagrams = null;
  immersivePeek.closeQuickMenu();
  cancelSplit();
  $('split-preview').replaceChildren();
  rightOnly = richScroll.inert = false;
  writeSource(splitSource, '');
  splitScroll.stop();
  previewRevision = -1;
  previewTabId = '';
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
/** 分屏右侧预览是否落后于当前文稿（只有左源码右预览的分屏才有右侧预览） */
function splitPreviewStale(): boolean {
  if (!usesSplit() || !usesSource()) return false;
  const tab = getActiveTab();
  return !!tab && (!!pendingSplit || previewTabId !== tab.id || previewRevision !== tab.editRevision);
}
/**
 * 跳转或打开快捷大纲前调用：右侧预览落后时先同步刷新预览与行号锚点；
 * 输入法组字中不打断输入，直接返回 false 让调用方跳过右侧预览高亮
 */
function prepareSplitPreviewForJump(): boolean {
  if (!usesSplit()) return false;
  // 左富文本右源码没有右侧预览：只把待处理的编辑同步到右栏，不再重复整篇同步
  if (!usesSource()) {
    if (pendingSplit && !isComposing()) flushSplit();
    return false;
  }
  if (!splitPreviewStale()) return true;
  if (isComposing()) return false;
  if (pendingSplit) flushSplit();
  // 待刷新任务被取消（例如版本已变）时仍按最新文稿同步一次，避免停在旧预览上
  if (splitPreviewStale() && !isComposing()) syncSplitPane();
  return usesSplit() && usesSource() && !splitPreviewStale();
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
    previewRevision = -1;
    previewTabId = '';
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
    previewRevision = getActiveTab()?.editRevision ?? -1;
    previewTabId = tabId;
  }
  if (settings.splitSyncScroll === false) {
    // 关闭同步滚动只停两侧联动，预览行号锚点仍要随渲染更新，供大纲跳转高亮查询
    splitScroll.setPreview(showPreview ? anchors : []);
    return;
  }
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
  metaTimer = window.setTimeout(() => {
    refreshWordsAndOutline();
    const tab = getActiveTab();
    // 批注和大纲共用这次防抖，未设置对照也没有批注时不序列化正文。
    if (reviewPanel.needsSync && tab && tab === mountedTab && !tab.reviewLocked && !tab.saveQueue && !tab.fileBusy && !isComposing()
      && !rightOnly && !hasOpenDialog() && !isMathPopoverOpen() && !blueEd.hasPendingRawHtmlEdit()) reviewPanel.syncText();
  }, 220);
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
  // 统一按可见性判断（左栏大纲或右侧大纲任一处可见）刷新，含 220ms 合并编辑刷新
  if (isOutlineVisible()) renderOutline();
}

function sourceHeadings() {
  if (isLargeFile()) return [];
  const md = getCurrentMarkdown();
  const starts = lineStarts(md);
  return extractPeekTargets(md).filter(t => t.kind === 'heading').map(t => ({ level: t.level, text: t.label, pos: starts[t.sourceLine] }));
}

// 大纲侧栏 / ⌘J 大纲面板 / 命令面板「跳转到：标题」共用的标题跳转：定位后短暂高亮目标（路线图「大纲跳转高亮」）。
// mode 标明 pos 的坐标系：'md' 是源文偏移（源码大纲/⌘J 换算后），'pm' 是编辑器文档位置（所见即所得大纲），
// 二者不可混用——所见即所得 + 分屏时 currentSource() 会返回右栏源码，按它猜会拿错坐标系
function jumpToHeadingPos(pos: number, mode: 'md' | 'pm'): void {
  clearJumpHighlights();
  const src = mode === 'md' ? currentSource() : null;
  if (src) {
    // 大文件暂停行位测量，保持纯定位
    if (isLargeFile()) {
      selectSourceRange(pos, pos, src);
      return;
    }
    // 分屏右侧预览可能还停在上一版：先同步刷新预览与锚点；组字中或刷新失败就跳过右侧高亮，绝不拿旧行号点亮错误标题
    const previewReady = usesSplit() ? prepareSplitPreviewForJump() : false;
    selectSourceRange(pos, pos, src);
    const line = src.value.slice(0, pos).split('\n').length - 1;
    const targets: (Element | { el: Element; ephemeral: true } | null)[] = [];
    const band = flashSourceLine(src, pos);
    if (band) targets.push({ el: band, ephemeral: true });
    // 分屏时预览侧对应标题同批着色；无精确锚点就跳过，不按文字猜
    if (previewReady) {
      const preview = splitScroll.previewAnchor(line);
      if (preview) targets.push(preview);
    }
    flashJumpTargets(targets);
    return;
  }
  blueEd.scrollToPos(pos);
  blueEd.flashHeading(pos);
}

type OutlineHeading = { level: number; text: string; pos: number };
type OutlineSnapshot = {
  tabId: string;
  revision: number;
  source: boolean;
  heads: OutlineHeading[];
  /** 每个「层级 + 文字」在本次大纲中的出现总数，用来判断被点标题在整篇文档中是否唯一 */
  totals: Map<string, number>;
  /** 富文本模式生成快照时的文档对象引用，用来识别编辑版本号未变但文档已被替换的情况 */
  doc?: unknown;
  /** 源码模式生成快照时的源码文本，用来识别编辑版本号未变但源码已被替换的情况 */
  sourceText?: string;
};
let outlineSnapshot: OutlineSnapshot | undefined;
const outlineKey = (h: OutlineHeading) => `${h.level}\0${h.text}`;

function outlineIsStale(): boolean {
  const tab = getActiveTab();
  const snap = outlineSnapshot;
  if (!snap || !tab || snap.tabId !== tab.id || snap.revision !== tab.editRevision || snap.source !== usesSource()) return true;
  // 编辑版本号可能没变，但文档或源码对象已经被整体换掉：直接比对快照依据，避免按旧位置跳错章节
  if (!snap.source) return snap.doc !== blueEd.editor.state.doc;
  return snap.sourceText !== (currentSource()?.value ?? '');
}

/**
 * 侧栏大纲在防抖刷新前已过期：先立即刷新大纲，只在能完全确定仍是点击时那一章时才返回新位置，
 * 否则只更新侧栏列表、放弃这次跳转，绝不让同名标题增删或替换后跳错章节
 */
function relocateOutlineHeading(oldSnap: OutlineSnapshot, index: number, clicked: OutlineHeading): OutlineHeading | null {
  const activeTab = getActiveTab();
  // 切换了标签或源码/富文本模式：旧项已不对应，只刷新不跳
  if (!activeTab || oldSnap.tabId !== activeTab.id || oldSnap.source !== usesSource()) {
    refreshWordsAndOutline();
    return null;
  }
  refreshWordsAndOutline();
  const newSnap = outlineSnapshot;
  if (!newSnap || outlineIsStale() || newSnap.tabId !== activeTab.id || newSnap.source !== usesSource()) return null;
  const key = outlineKey(clicked);
  // 被点标题在旧、新大纲里都必须是全篇唯一的一个；有同名标题同时存在时，任何编辑后都无法确定还是不是原来那一章
  if (oldSnap.totals.get(key) !== 1 || newSnap.totals.get(key) !== 1) return null;
  // 整份文档的标题结构（数量、顺序、层级、文字）必须与旧快照完全一致，只允许普通正文发生变动
  if (newSnap.heads.length !== oldSnap.heads.length) return null;
  for (let i = 0; i < oldSnap.heads.length; i++) {
    const before = oldSnap.heads[i], after = newSnap.heads[i];
    if (before.level !== after.level || before.text !== after.text) return null;
  }
  const oldHead = oldSnap.heads[index], moved = newSnap.heads[index];
  if (!oldHead || oldHead.level !== clicked.level || oldHead.text !== clicked.text) return null;
  if (!moved || moved.level !== clicked.level || moved.text !== clicked.text) return null;
  return moved;
}

function updateOutlineCount(count: number): void {
  $('outline-count').toggleAttribute('data-counted', count > 0);
  $('outline-count').textContent = count ? `共 ${count} 节` : '大纲';
  $('outline-dock-title').textContent = count ? `大纲 · ${count} 节` : '大纲';
}

function renderOutline(captureScroll = true): void {
  const ul = $<HTMLElement>('outline-list');
  const tab = getActiveTab();
  const tabId = tab?.id ?? '';
  // 继续显示时先记下当前滚动位置；由隐藏转显示时沿用上次保存的值，不从隐藏元素回读 0
  if (captureScroll) captureOutlineScroll();
  if (tab && outlineScrollTab !== tabId) { outlineScrollTab = tabId; outlineScrollTop = 0; }
  ul.innerHTML = '';
  outlineSnapshot = undefined;
  outlineHostMoved = false;
  if (isLargeFile()) {
    // 进入大文件丢弃旧位置，先清快照再显示暂停提示，不扫描正文
    outlineScrollTop = 0;
    updateOutlineCount(0);
    ul.innerHTML = '<li class="empty-tip">大文件已暂停大纲</li>';
    if (isOutlineVisible()) {
      outlineVisibleApplied = true;
      revealOutlineDockContent();
      ul.scrollTop = 0;
    }
    return;
  }
  const source = usesSource();
  const heads: OutlineHeading[] = source ? sourceHeadings() : blueEd.getHeadings();
  updateOutlineCount(heads.length);
  // 单次扫描统计每个「层级 + 文字」在全篇大纲中的出现总数，供旧侧栏项刷新后判断被点标题是否唯一
  const totals = new Map<string, number>();
  for (const h of heads) {
    const key = outlineKey(h);
    totals.set(key, (totals.get(key) ?? 0) + 1);
  }
  const snap: OutlineSnapshot | undefined = tab
    ? {
        tabId: tab.id, revision: tab.editRevision, source, heads, totals,
        doc: source ? undefined : blueEd.editor.state.doc,
        sourceText: source ? (currentSource()?.value ?? '') : undefined,
      }
    : undefined;
  outlineSnapshot = snap;
  if (!heads.length) {
    ul.innerHTML = '<li class="empty-tip">当前文档暂无标题</li>';
  } else {
    heads.forEach((h, index) => {
      const li = document.createElement('li');
      li.className = `lv${Math.min(4, h.level)}`;
      li.textContent = h.text;
      li.title = h.text;
      li.addEventListener('click', () => {
        // 已过期或列表项已不是当前快照渲染的：先刷新大纲，只有能完全确定目标章节时才跳转
        let target: OutlineHeading | null;
        if (!outlineIsStale() && snap === outlineSnapshot) target = h;
        else if (snap) target = relocateOutlineHeading(snap, index, h);
        else { refreshWordsAndOutline(); target = null; }
        if (!target) return;
        jumpToHeadingPos(target.pos, usesSource() ? 'md' : 'pm');
      });
      ul.appendChild(li);
    });
  }
  if (isOutlineVisible()) {
    outlineVisibleApplied = true;
    revealOutlineDockContent();
    if (tab && outlineScrollTab === tabId) ul.scrollTop = outlineScrollTop;
  }
}

// ---------- 其他高频动作 ----------
function runCnTypography(): void {
  if (blockReviewEdit()) return;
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
  const { from, to, empty } = richSelection();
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
function bindReviewEvents() {
  reviewButton.addEventListener('click', toggleReview);
  // 面板的跳转会同步写入只读偏好。先截住跳转，草稿保存成功后再定位到最新的批注或改动。
  $('review-host').addEventListener('click', event => {
    if (getActiveTab()?.reviewLocked || !(event.target instanceof Element) || event.target.closest('.review-actions')) return;
    const card = event.target.closest<HTMLElement>('.review-note');
    const id = card?.dataset.noteId;
    if (!id) return;
    const change = !!event.target.closest('button.review-state');
    event.stopImmediatePropagation();
    void enterReview(() => {
      if (change) {
        const latest = [...$('review-host').querySelectorAll<HTMLElement>('.review-note')].find(el => el.dataset.noteId === id);
        const button = latest?.querySelector<HTMLButtonElement>('button.review-state');
        if (button) return button.click();
      }
      reviewPanel.selectAnnotation(id);
    });
  }, true);
  $('review-banner-host').addEventListener('click', event => {
    if (getActiveTab()?.reviewLocked || !(event.target instanceof Element)) return;
    const button = event.target.closest<HTMLButtonElement>('.review-banner .review-accent, .review-banner .review-row button');
    if (!button) return;
    event.stopImmediatePropagation();
    void enterReview(() => button.click());
  }, true);
  for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-rail]')) {
    btn.addEventListener('click', event => {
      setReviewRail(btn.dataset.rail === 'review');
      // 点右栏标题后保留整栏焦点，避免删除快捷键误作用到文件树。
      if (event.detail && btn.id === 'outline-dock-title') $('outline-dock').focus({ preventScroll: true });
    });
  }
  const refuse = (event: Event) => {
    if (!getActiveTab()?.reviewLocked) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!(event instanceof KeyboardEvent && event.repeat)) showToast(reviewTip);
  };
  for (const type of ['paste', 'drop', 'cut', 'beforeinput', 'compositionstart']) panes.addEventListener(type, refuse, true);
  const stage = $('editor-stage');
  for (const type of ['click', 'mousedown', 'pointerdown']) stage.addEventListener(type, event => {
    if (!getActiveTab()?.reviewLocked || !(event.target instanceof Element)) return;
    if (event.target.closest('#slash-menu, #bubble-bar, #table-bar, .img-resize-handle, .column-resize-handle') ||
      (type === 'click' && event.target.closest('#panes input[type="checkbox"], .raw-html-edit-btn, .callout-head, .math-inline, .math-block, .code-lang-btn'))) refuse(event);
  }, true);
  window.addEventListener('keydown', event => {
    if (!getActiveTab()?.reviewLocked || hasOpenDialog() || event.defaultPrevented) return;
    const target = event.target;
    const inPane = target instanceof Node && panes.contains(target);
    const body = target === document.body || target === document || target === window;
    if (!inPane && !body && target !== reviewButton) return;
    const key = event.key.toLowerCase();
    if (event.ctrlKey || event.metaKey) {
      if (['b', 'i', 'u', 'v', 'x', 'z', 'y'].includes(key) || (event.altKey && /^[0-6]$/.test(key)) ||
        (event.shiftKey && ['7', '8', '9', 's', 't'].includes(key))) refuse(event);
    } else if (!event.altKey && (inPane || body) && (key.length === 1 || ['backspace', 'delete', 'enter'].includes(key))) {
      if (target instanceof Element && target.closest('button, a') && (key === 'enter' || key === ' ')) return;
      refuse(event);
    }
  }, true);
  document.addEventListener('copy', event => {
    if (!getActiveTab()?.reviewLocked || usesSource() || !event.clipboardData) return;
    const { view, state } = blueEd.editor;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !view.dom.contains(sel.anchorNode) || !view.dom.contains(sel.focusNode)) return;
    const { from, to } = richSelection();
    const copy = view.serializeForClipboard(state.doc.slice(from, to, true));
    event.clipboardData.setData('text/plain', copy.text);
    event.clipboardData.setData('text/html', copy.dom.innerHTML);
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
}

function bindEvents(): void {
  bindReviewEvents();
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
  // HTML 块提交或取消（点击「完成 / 取消」、Ctrl+Enter、Esc）后唤醒挂起的外部动作，下一拍再查避免抢在表单提交前
  const wakeAfterRawHtml = (e: Event) => {
    const target = e.target as HTMLElement | null;
    if (!target?.closest?.('.raw-html-block')) return;
    window.setTimeout(() => wakeDeferred(), 0);
  };
  document.addEventListener('click', wakeAfterRawHtml, true);
  document.addEventListener('keydown', wakeAfterRawHtml, true);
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

  const sidebarTabs = [...document.querySelectorAll<HTMLButtonElement>('.stab')];
  const visibleSidebarTabs = () => sidebarTabs.filter(btn => !btn.classList.contains('hidden') && !btn.disabled);
  sidebarTabs.forEach((btn) => {
    btn.setAttribute('aria-controls', `pane-${btn.dataset.pane}`);
    btn.addEventListener('keydown', e => {
      if (e.isComposing || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
      const sidebar = $('sidebar');
      if (sidebar.classList.contains('hidden') || (sidebar as HTMLElement & { inert?: boolean }).inert === true || sidebar.hasAttribute('inert')) return;
      // 每次按键重新过滤未隐藏、未禁用的页签，按当前按钮在结果中的位置循环
      const tabs = visibleSidebarTabs();
      const index = tabs.indexOf(btn);
      if (index < 0) return;
      e.preventDefault();
      const count = tabs.length;
      const next = e.key === 'Home' ? 0 : e.key === 'End' ? count - 1 : (index + count + (e.key === 'ArrowLeft' ? -1 : 1)) % count;
      const target = tabs[next];
      switchSidebarPane(normalizeSidebarPane(target.dataset.pane), { persist: true, autoFocus: false });
      target.focus();
    });
    btn.addEventListener('click', () => {
      // 忽略被隐藏（大纲已停靠右侧）或禁用的页签点击
      if (btn.classList.contains('hidden') || btn.disabled) return;
      switchSidebarPane(normalizeSidebarPane(btn.dataset.pane), { persist: true, autoFocus: true });
    });
  });
  $('btn-outline-right').addEventListener('click', () => setOutlineDock('right', 'left-button'));
  $('btn-outline-left').addEventListener('click', () => setOutlineDock('left', 'right-button'));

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
    if (tab?.reviewLocked) {
      writeSource(src, tab.content);
      return;
    }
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
          // 右栏组字结束后左栏富文本会重载成新文档，先记下旧文档引用用于判断是否真的换了文档
          const prevDoc = el === splitSource ? blueEd.editor.state.doc : undefined;
          if (el instanceof HTMLTextAreaElement) {
            if (tab.content !== el.value) onSourceInput(el);
            else if (!tab.largeFileMode && isLargeDocument(el.value, tab.diskBytes)) enterLarge(tab, el.value, el);
            else if (el === splitSource && pendingSplit?.side === 1) reloadRight(tab);
          }
          flushSplit();
          if (el === splitSource && !rightOnly && blueEd.editor.state.doc !== prevDoc) refreshWordsAndOutline();
          if (pendingLineBreakRefresh) applyLineBreakDisplay();
          scheduleAuto(tab);
        } finally {
          // 组字结束后唤醒因输入法组字而暂缓的外部打开队列
          wakeDeferred();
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

  // 发布弹窗内整理中文排版（保留快捷键 Ctrl+Shift+T 与命令面板入口，整理后重新采集快照并刷新发布预览）
  $('btn-cn-fix').addEventListener('click', () => {
    runCnTypography();
    if ($<HTMLDialogElement>('publish-dialog').open) recapturePublishSnapshot();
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
    if (document.hidden) {
      saveOnBlur();
      pauseWindowRecheckForHidden();
    } else {
      checkDiagramDate();
      if (isSyncDesktop()) refreshReferencedWatches();
      wakeDeferred();
      scheduleWindowRecheck();
    }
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
      // 快捷键打开大纲面板前先同步落后的分屏预览（组字与面板关闭等其它按键不受影响）
      if (mod && !e.shiftKey && !e.altKey && !e.repeat && e.key.toLowerCase() === 'j'
          && !immersivePeek.isQuickMenuOpen() && !isLargeFile() && usesSplit()) {
        prepareSplitPreviewForJump();
      }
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
      !document.activeElement?.closest('#outline-dock') &&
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

/** 是否在真实桌面容器内：测试可通过 spy bridge.isTauri 模拟 */
function isSyncDesktop(): boolean {
  return bridge.isTauri();
}

/** 是否有打开的模态框；传入 ignoreDialogId 时只豁免该对话框本身（例如对比框内主动点加载） */
function hasBlockingDialog(ignoreDialogId?: string): boolean {
  for (const dlg of document.querySelectorAll<HTMLDialogElement>('dialog[open]')) {
    if (!ignoreDialogId || dlg.id !== ignoreDialogId) return true;
  }
  return false;
}

/** 主控侧的全局阻塞状态（不含文件树自身的交互占用），文件树和外部同步共同复用 */
function baseInteractionBlocked(ignoreDialogId?: string): boolean {
  return !bootReady || isClosingWindow || !!closingTab || fileChanges > 0 || restoringDrafts || nativePickerOpen > 0
    || isComposing() || composing || hasBlockingDialog(ignoreDialogId)
    || pendingExternalFiles.length > 0 || !!externalDrainPromise || windowsTaking;
}

/** 桌面端指纹核对与自动冲突处理需要避开的阻塞状态；目录树本地交互也计入其中 */
function syncInteractionBlocked(ignoreDialogId?: string): boolean {
  return baseInteractionBlocked(ignoreDialogId) || isTreeLocalBusy();
}

const FOCUS_COALESCE_MS = 100;
const FOCUS_MIN_INTERVAL_MS = 750;
let focusTriggerTimer = 0;
let focusLastStartedAt = -Infinity;
let windowRecheckPending = false;
let syncSubscriptionsDisposed = false;

function cancelWindowRecheck(): void {
  if (focusTriggerTimer) {
    window.clearTimeout(focusTriggerTimer);
    focusTriggerTimer = 0;
  }
}

/** 隐藏窗口时取消尚未触发的检查并留下待查标记 */
function pauseWindowRecheckForHidden(): void {
  if (!isSyncDesktop() || syncSubscriptionsDisposed) return;
  cancelWindowRecheck();
  windowRecheckPending = true;
}

function windowRecheckReady(): boolean {
  return bootReady && !isClosingWindow && nativePickerOpen === 0 && pendingExternalFiles.length === 0
    && !externalDrainPromise && !windowsTaking && document.visibilityState !== 'hidden';
}

/** 窗口回到前台或重新可见：同一轮提示合并 100 ms，两次启动至少间隔 750 ms，冷却期内的提示在末尾补一次 */
function scheduleWindowRecheck(): void {
  if (!isSyncDesktop() || syncSubscriptionsDisposed) return;
  if (document.visibilityState === 'hidden') {
    pauseWindowRecheckForHidden();
    return;
  }
  windowRecheckPending = true;
  if (focusTriggerTimer) return;
  const now = performance.now();
  const wait = Math.max(FOCUS_COALESCE_MS, focusLastStartedAt + FOCUS_MIN_INTERVAL_MS - now);
  focusTriggerTimer = window.setTimeout(() => {
    focusTriggerTimer = 0;
    if (syncSubscriptionsDisposed) return;
    if (document.visibilityState === 'hidden' || !windowRecheckReady()) {
      windowRecheckPending = true;
      return;
    }
    focusLastStartedAt = performance.now();
    void runWindowRecheck();
  }, wait);
}

/** 先启动活动文档核对，再独立静默重读可见目录树；没有工作区时绝不调用 listDir */
async function runWindowRecheck(): Promise<void> {
  if (!isSyncDesktop() || syncSubscriptionsDisposed) return;
  if (document.visibilityState === 'hidden' || !windowRecheckReady()) {
    windowRecheckPending = true;
    return;
  }
  windowRecheckPending = false;
  const docCheck = checkActiveOnFocus().catch(() => {});
  if (hasWorkspaceDir()) {
    requestSilentTreeRefresh();
    retryWatchedDirsSync();
  }
  await docCheck;
}

/** 一次性恢复函数：依次照顾用户主动打开的外部文件、挂起的目录树刷新、外部同步动作与窗口回到前台的核对 */
function wakeDeferred(): void {
  wakePendingExternalFiles();
  flushDeferredTreeRefresh();
  wakeExternalSyncActions();
  flushWindowRecheckPending();
}

function flushWindowRecheckPending(): void {
  if (!windowRecheckPending || !isSyncDesktop() || syncSubscriptionsDisposed) return;
  if (focusTriggerTimer || document.visibilityState === 'hidden') return;
  if (!windowRecheckReady()) return;
  scheduleWindowRecheck();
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
          if (bootReady) wakeDeferred();
        }
        // 取回的路径已同步放进前端队列后才清除取件标记；期间到达的提醒由 takeAgain 合并补取
        if (!windowsTakeAgain) break;
      }
    } finally {
      windowsTaking = false;
      windowsTakePromise = null;
      if (!pendingExternalFiles.length && !externalDrainPromise) settleDeferredBlankTab();
      if (pendingExternalFiles.length || externalDrainPromise) {
        // 外部打开优先：先排空/推进外部文件队列，结束后由队列收尾再接力聚焦核对
        if (bootReady) wakeDeferred();
      } else {
        // 取件结束（空结果或拒绝）后，接力执行因 windowsTaking 被暂缓的聚焦核对
        flushWindowRecheckPending();
      }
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
      wakeExternalSyncActions();
      flushWindowRecheckPending();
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
    wakeDeferred();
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
    wakeDeferred();
    return false;
  }
  // 立即放行启动：用户可马上阅读编辑；会话保存器保持暂停直到后台恢复结束，避免残缺标签覆盖原会话
  bootReady = true;
  startBackgroundRestore(previous, results, externalOpened, outcomes);
  // 放行时循环排空启动弹窗/等帧期间积压的外部打开事件，切 bootReady 前后到达的都不会丢单
  void drainPendingExternalFiles();
  wakeDeferred();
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
  wakeDeferred();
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
    wakeDeferred();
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
    // 只读期间保留后端原有的草稿副本，恢复编辑时再沿用原 ID 保存。
    if (tab.reviewLocked ?? (tab.path && createReviewStore().load(tab.path).readOnly)) continue;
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

/** 真实设置已应用后、进入恢复流程前，把首帧缓存猜错的左栏显隐、宽度与沉浸标记校准为真实状态 */
function calibrateBootClasses(): void {
  const root = document.documentElement;
  const sidebarHidden = $('sidebar').classList.contains('hidden');
  root.classList.toggle('boot-sidebar-hidden', sidebarHidden);
  if (sidebarHidden) root.style.removeProperty('--boot-sidebar-width');
  else root.style.setProperty('--boot-sidebar-width', `${sidebarWidth}px`);
  if (settings.launchImmersive === true) {
    // 启动沉浸优先于右停靠占位
    root.classList.add('boot-immersive');
    root.classList.remove('boot-outline-right');
  } else {
    root.classList.remove('boot-immersive');
  }
}

/** 启动异常兜底：撤掉首帧标记与右栏临时样式，把列表归还左栏并暂停右侧自动停靠，避免后续尺寸回调挤出空右栏 */
function recoverOutlineAfterBootFailure(): void {
  clearBootClasses();
  // 先暂停停靠布局：启动没完成时任何尺寸变化都不再把空的 208px 右栏放出来
  dockLayoutReady = false;
  bootFailureFallback = true;
  try {
    const dock = $('outline-dock');
    if (dock) {
      dock.classList.add('hidden');
      dock.style.visibility = '';
      setDockInert(true);
    }
    const ul = $('outline-list');
    const pane = $('pane-outline');
    if (ul && pane && ul.parentElement !== pane) {
      const top = ul.scrollTop;
      pane.appendChild(ul);
      ul.scrollTop = top;
    }
    $('workspace')?.style.setProperty('--outline-reserve', '0px');
    outlineFitsRight = false;
    outlineRightVisible = false;
    outlineVisibleApplied = false;
    requestedSidebarPane = 'files';
    currentSidebarPane = 'files';
    document.querySelectorAll<HTMLButtonElement>('.stab').forEach((btn) => {
      const files = btn.dataset.pane === 'files';
      btn.classList.remove('hidden');
      btn.classList.toggle('active', files);
      btn.setAttribute('aria-selected', String(files));
      btn.tabIndex = files ? 0 : -1;
    });
    $('pane-files')?.classList.remove('hidden');
    $('pane-outline')?.classList.add('hidden');
    $('pane-search')?.classList.add('hidden');
  } catch {
    // 启动异常兜底中忽略二次异常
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
    if (bootReady) wakeDeferred();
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
  // 弹窗关闭（close 不冒泡，用捕获阶段）后接力被暂缓的外部打开队列与外部同步动作
  document.addEventListener('close', () => wakeDeferred(), true);
  // 窗口重新获得焦点：兜底补取可能丢失提醒的 Windows 待打开文件，补订仍有引用的文件监听，同时接力被暂缓的队列与回到前台核对
  window.addEventListener('focus', () => {
    if (isWindowsDesktop()) void takeWindowsOpenFiles();
    if (isSyncDesktop()) refreshReferencedWatches();
    wakeDeferred();
    scheduleWindowRecheck();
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
  const settingsLoadFailed = wasSettingsLoadFailed();
  if (settingsLoadFailed) {
    settings.autoSave = false;
    showToast('设置读取失败，本次已暂停自动保存');
  }
  // 读取后立即规范停靠方向；损坏配置按左侧启动，已确认值只在真实读取成功后初始化
  settings.outlineDock = normalizeOutlineDock(settings.outlineDock);
  if (!settingsLoadFailed) {
    confirmedOutlineDock = settings.outlineDock;
    confirmedSidebarWidth = clampSidebarPreference(
      typeof settings.sidebarWidth === 'number' ? settings.sidebarWidth : DEFAULT_SIDEBAR_WIDTH
    );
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

  // 进入恢复流程前，在同一轮把首帧缓存猜错的左栏隐藏类、宽度和沉浸标记校准为真实设置
  calibrateBootClasses();
  if (settings.launchImmersive !== true) {
    // 普通启动：先撤掉防闪标记并启用停靠布局，同步一次容器；尚无活动文档时右栏只留宽度、内容暂不可见
    clearBootClasses();
    dockLayoutReady = true;
    syncOutlineDock();
  }
  // 文件事件：桌面端先走指纹核实再决定是否处理，非桌面直接沿用旧三字段事件入口。
  // 单文件订阅失败仍让启动失败（保持原有语义）；目录订阅失败单独吸收，不影响启动。
  let stopFileEvents = () => {};
  let stopDirEvents = () => {};
  let lateDirUnlisten: (() => void) | null = null;
  // 真正销毁页面时才释放订阅并清一次性定时器；可取消的关窗请求里绝不拆监听
  const disposeSyncSubscriptions = () => {
    if (syncSubscriptionsDisposed) return;
    syncSubscriptionsDisposed = true;
    cancelWindowRecheck();
    disposeFileTree();
    imageUploadCtrl?.dispose();
    setActiveImageUploadController(null);
    stopFileEvents();
    stopDirEvents();
  };
  // 销毁清理监听必须早于首个订阅等待：等待期间页面销毁时，迟到的取消函数要立刻执行并中止后续初始化
  window.addEventListener('pagehide', (event) => {
    if (!event.persisted) disposeSyncSubscriptions();
  });
  if (syncSubscriptionsDisposed) return;
  const dirSubscription = bridge.onWorkspaceDirsChanged((ev) => {
    if (syncSubscriptionsDisposed) return;
    const root = getWorkspaceDir();
    if (!root || !ev || typeof ev.root !== 'string' || !isSamePath(ev.root, root)) return;
    const dirs = Array.isArray(ev.dirs) ? ev.dirs.filter((p): p is string => typeof p === 'string') : [];
    if (!dirs.length) return;
    requestSilentTreeRefresh(dirs);
  });
  void dirSubscription.then(fn => {
    if (syncSubscriptionsDisposed) {
      try { fn(); } catch { /* 已销毁 */ }
    } else {
      lateDirUnlisten = fn;
      stopDirEvents = () => {
        try { lateDirUnlisten?.(); } catch { /* 已释放 */ }
        lateDirUnlisten = null;
      };
    }
  }).catch(() => { /* 新增目录订阅失败单独吸收，不影响启动 */ });
  const fileUnlisten = await bridge.onExternalFileChanged((ev) => void onDesktopFileEvent(ev));
  if (syncSubscriptionsDisposed) {
    try { fileUnlisten(); } catch { /* 已销毁 */ }
    return;
  }
  stopFileEvents = () => { try { fileUnlisten(); } catch { /* 已释放 */ } };
  const backgroundRestores = await restoreStartup(startupFiles);
  // 真实状态已应用：先刷新首帧防闪缓存并撤下启动标记，再在同一轮完成停靠布局，避免防闪样式与沉浸布局叠加造成首帧跳动。
  syncBootCache();
  clearBootClasses();
  // 启动默认沉浸：先启用停靠布局，再复用现有沉浸切换；启动时跳过位移动画，正文首帧不横移，期间不露右栏
  if (settings.launchImmersive === true && !immersiveMode) {
    dockLayoutReady = true;
    try {
      toggleImmersive(false);
    } catch (err) {
      console.error('启动进入沉浸模式失败：', err);
    }
  }
  // 即使进入沉浸失败也启用普通停靠布局
  dockLayoutReady = true;
  syncOutlineDock();
  refreshLayout();
  // 带外部文件冷启动时，草稿恢复由后台历史标签恢复结束后接手，避免同一篇文档被重复打开
  if (!backgroundRestores) await recoverDrafts().catch(err => showToast(`处理未保存草稿失败：${err}`));

  if (isTauri()) {
    void initNativeFileDrop({
      openFileByPath,
      openWorkspaceDir: dir => openWorkspaceFolder(dir, { persist: false }),
      insertDroppedImages,
      getImageTarget: () => loadEpoch,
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
    imageUpload: imageUploadCtrl,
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
  // 启动全部就绪：补跑启动期间挂起的窗口核对与外部同步动作
  wakeDeferred();
}

void bootstrap().catch((err) => {
  // 启动异常兜底：撤下首帧防闪标记，避免顶栏、底栏或侧边栏被永久隐藏，并恢复左栏大纲与正常页签。
  recoverOutlineAfterBootFailure();
  console.error('启动失败：', err);
  // 启动失败也不能把启动标记永久卡在 false，否则菜单动作、快捷键与正常关窗会被一直拦住。
  bootReady = true;
});
