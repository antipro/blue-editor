// 外部文件变更：监听引用计数、指纹核对、冲突决策、横幅刷新与红绿对比

import { bridge, type ExternalFileChangeEvent, type FileFingerprintResp, type ReadFileResp } from '../services/bridge';
import { $ } from './dom';
import { checkedFile, errorText, isLargeDocument, LARGE_FILE_BYTES } from './largeFile';
import { renderDiffHtml } from './historyDialog';
import { normPath } from './paths';
import type { DocTab } from './types';

const CONFLICT_DIALOG_ID = 'conflict-dialog';
/** 聚焦/激活首次读到缺失后的短复核间隔，避免把外部原子替换瞬间误报成删除 */
const REMOVED_RECHECK_MS = 100;

export type SyncTab = DocTab & {
  editRevision?: number;
  externalEventSeq?: number;
  externalBlocked?: boolean;
  diskFingerprint?: string | null;
  encoding?: string;
  savedContent?: string;
  saveQueue?: Promise<boolean>;
  pendingFinalSnapshot?: { path: string; content: string; fingerprint: string } | null;
  writing?: boolean;
  fileBusy?: boolean;
  recoveredFromDraft?: boolean;
  diskBytes?: number;
};

export interface ExternalSyncDeps {
  getTabs: () => SyncTab[];
  getActiveTab: () => SyncTab | null;
  applyDiskVersion: (tab: SyncTab, file: ReadFileResp, manual: boolean, before: string, scrollTop?: number, silent?: boolean) => void;
  getScrollTop?: () => number;
  onExternalInvalidated?: (tab: SyncTab) => void;
  canReload?: (tab: SyncTab) => boolean;
  isLargeFile?: (tab: SyncTab) => boolean;
  confirmDiscard?: () => Promise<boolean>;
  getActiveTabId: () => string;
  renderTabBar: () => void;
  getCurrentMarkdown: () => string;
  showToast: (msg: string) => void;
  saveActiveTab: () => Promise<boolean>;
  /** 以下均为可选：旧测试夹具不提供时仍按原有三字段事件流程工作，正式入口完整注入 */
  isDesktop?: () => boolean;
  hasPendingHtml?: (tab: SyncTab) => boolean;
  /** 传入对话框 id 时只豁免该对话框本身，其余弹窗与阻塞仍照常拦截 */
  isInteractionBlocked?: (ignoreDialogId?: string) => boolean;
  isForegroundFocused?: () => boolean;
  isTabMounted?: (tab: SyncTab) => boolean;
  /** 主控的活动页切换号：聚焦/激活探测等待期间切去别的标签时据此丢弃旧结果 */
  getActivationSeq?: () => number;
  onAutoSaveUnblocked?: (tab: SyncTab) => void;
}

let deps: ExternalSyncDeps | null = null;

function d(): ExternalSyncDeps {
  if (!deps) throw new Error('外部文件同步尚未初始化');
  return deps;
}

export function initExternalSync(next: ExternalSyncDeps): void {
  deps = next;
}

// ---------- 单文件监听登记：按逻辑路径串行执行 watch / unwatch ----------

/** 已监听路径 → 引用计数，多个标签共用同一文件时只注册一次 */
const watchRefs = new Map<string, { path: string; count: number }>();
/** 同一逻辑路径的 watch 与 unwatch 排队串行，绝不出现取消监听抢在慢注册之前 */
const watchQueues = new Map<string, Promise<void>>();

function enqueueWatchOp(key: string, run: () => Promise<void>): Promise<void> {
  const prev = watchQueues.get(key) ?? Promise.resolve();
  let next: Promise<void>;
  next = prev.catch(() => {}).then(run).catch(() => {}).finally(() => {
    if (watchQueues.get(key) === next) watchQueues.delete(key);
  });
  watchQueues.set(key, next);
  return next;
}

export function retainWatch(path: string | null): void {
  if (!path) return;
  const key = normPath(path);
  const cur = watchRefs.get(key);
  if (cur) {
    cur.count += 1;
    return;
  }
  watchRefs.set(key, { path, count: 1 });
  void enqueueWatchOp(key, () => bridge.watchFile(path));
}

export async function releaseWatch(path: string | null): Promise<void> {
  if (!path) return;
  const key = normPath(path);
  const cur = watchRefs.get(key);
  if (!cur) return;
  cur.count -= 1;
  if (cur.count > 0) return;
  watchRefs.delete(key);
  await enqueueWatchOp(key, () => bridge.unwatchFile(cur.path));
}

/**
 * 窗口聚焦或激活标签时对仍有引用的路径再次请求一次幂等注册（不增加引用计数），
 * 修复首次注册失败或符号链接换目标后监听失效的问题。
 */
export function refreshReferencedWatches(): void {
  for (const [key, cur] of watchRefs) {
    if (cur.count <= 0) continue;
    void enqueueWatchOp(key, () => bridge.watchFile(cur.path));
  }
}

export type ExternalChangeAction = 'reload' | 'conflict' | 'mark-removed';

/**
 * 纯决策：只有用户主动编辑过（dirty）才进入冲突态；
 * 仅磁盘文件消失只标记 externalChange，绝不冒充未保存改动。
 */
export function decideExternalChangeAction(
  tab: Pick<DocTab, 'dirty' | 'externalChange'>,
  kind: ExternalFileChangeEvent['kind']
): ExternalChangeAction {
  if (kind === 'removed') return 'mark-removed';
  return tab.dirty ? 'conflict' : 'reload';
}

export function refreshExternalBanner(): void {
  const banner = document.getElementById('external-change-banner');
  if (!banner) return;
  const tab = d().getActiveTab();
  const kind = tab?.externalChange;
  if (!kind) {
    banner.classList.add('hidden');
    return;
  }
  banner.classList.remove('hidden');
  banner.dataset.kind = kind;
  $('external-change-text').textContent =
    kind === 'removed'
      ? `「${tab.title}」在磁盘上已被外部移动或删除`
      : `「${tab.title}」在外部被修改${tab.dirty ? '，当前文档有未保存改动' : '，尚未刷新'}`;
  $('ext-btn-primary').textContent = kind === 'removed' ? '重新保存' : '加载磁盘版本';
  $('ext-btn-diff').classList.toggle('hidden', kind === 'removed');
}

const reloadSeq = new WeakMap<SyncTab, number>();

export function invalidateExternalReload(tab: SyncTab): void {
  reloadSeq.set(tab, (reloadSeq.get(tab) ?? 0) + 1);
}

function startRequest(tab: SyncTab) {
  invalidateExternalReload(tab);
  const seq = reloadSeq.get(tab);
  const { path, editRevision } = tab;
  const activeId = d().getActiveTabId();
  return () => reloadSeq.get(tab) === seq && d().getTabs().includes(tab) && tab.path === path
    && tab.editRevision === editRevision && d().getActiveTabId() === activeId;
}

// ---------- 标签级外部状态：与保存基准 diskFingerprint 分开维护 ----------

const REMOVED_MARK = '\u0000removed';
const TOO_LARGE_MARK = '\u0000too_large';

interface ProbeOptions {
  activationSeq?: number;
  notified?: boolean;
  fromFocus?: boolean;
  fromActivate?: boolean;
  verifySave?: boolean;
}

interface TabSyncState {
  path: string | null;
  /** 已观察到的外部指纹 */
  observed: Set<string>;
  /** 已展示过对比的指纹（自动或手动） */
  shown: Set<string>;
  /** 用户明确忽略的版本 */
  ignored: Set<string>;
  /** 用户已明确点过横幅忽略：需主动保存或加载磁盘版本才能恢复自动处理/解锁自动保存 */
  ignoredByUser: boolean;
  /** 最近确认但尚未解决的外部版本标记或指纹 */
  confirmed: string | null;
  confirmedRemoved: boolean;
  probeGen: number;
  probeRunning: Promise<void> | null;
  probeQueued: ProbeOptions | null;
  /** 冲突弹窗当时被挡下，等阻塞解除后补弹 */
  pendingConflictCheck: boolean;
  /** 干净文档在阻塞期间收到外改，等阻塞解除后按当时最新状态重新核实 */
  pendingRecheck: boolean;
  loadingFingerprint: string | null;
  diffToken: number;
  diffOpen: boolean;
  diffFingerprint: string | null;
  tooLargeNotified: boolean;
  failureNotifiedSeq: number | null;
  failedReadNotify: string | null;
  /** 写入途中到达了新的外部版本：写入成功后也只保留横幅与本地内容，等待用户手动加载 */
  afterSaveConflict: boolean;
  manualDecision: boolean;
  /** 聚焦/激活缺失短复核的取消函数 */
  removedRecheckCancel: (() => void) | null;
}

/** 待执行的探测核对：独立于本轮冲突记录，保存/改名/删除结束后仍要按当前归属消费 */
interface PendingProbes {
  notified: boolean;
  activationSeq?: number;
  focus: boolean;
  activate: boolean;
  verifySave: boolean;
}

const tabStates = new WeakMap<SyncTab, TabSyncState>();
const pendingProbes = new WeakMap<SyncTab, PendingProbes>();

function createState(tab: SyncTab): TabSyncState {
  return {
    path: tab.path ?? null,
    observed: new Set<string>(),
    shown: new Set<string>(),
    ignored: new Set<string>(),
    ignoredByUser: false,
    confirmed: null,
    confirmedRemoved: false,
    probeGen: 0,
    probeRunning: null,
    probeQueued: null,
    pendingConflictCheck: false,
    pendingRecheck: false,
    loadingFingerprint: null,
    diffToken: 0,
    diffOpen: false,
    diffFingerprint: null,
    tooLargeNotified: false,
    failureNotifiedSeq: null,
    failedReadNotify: null,
    afterSaveConflict: false,
    manualDecision: false,
    removedRecheckCancel: null,
  };
}

function getPending(tab: SyncTab): PendingProbes {
  let p = pendingProbes.get(tab);
  if (!p) {
    p = { notified: false, focus: false, activate: false, verifySave: false };
    pendingProbes.set(tab, p);
  }
  return p;
}

function peekPending(tab: SyncTab): PendingProbes {
  const p = pendingProbes.get(tab);
  if (p && (p.activationSeq !== (d().getActivationSeq?.() ?? 0) || d().getActiveTab() !== tab)) {
    p.focus = p.activate = false;
  }
  return {
    activationSeq: p?.activationSeq,
    notified: p?.notified === true,
    focus: p?.focus === true,
    activate: p?.activate === true,
    verifySave: p?.verifySave === true,
  };
}

function hasPendingProbe(p: PendingProbes | undefined): p is PendingProbes {
  return !!p && (p.notified || p.focus || p.activate || p.verifySave);
}

function cancelRemovedRecheck(st: TabSyncState): void {
  const cancel = st.removedRecheckCancel;
  st.removedRecheckCancel = null;
  if (cancel) cancel();
}

function clearRoundState(st: TabSyncState): void {
  cancelRemovedRecheck(st);
  st.observed.clear();
  st.shown.clear();
  st.ignored.clear();
  st.ignoredByUser = false;
  st.confirmed = null;
  st.confirmedRemoved = false;
  st.pendingConflictCheck = false;
  st.pendingRecheck = false;
  st.loadingFingerprint = null;
  // 令尚未返回的旧探测结论作废
  st.probeGen++;
  st.diffToken++;
  st.diffOpen = false;
  st.diffFingerprint = null;
  st.tooLargeNotified = false;
  st.failureNotifiedSeq = null;
  st.failedReadNotify = null;
  st.afterSaveConflict = false;
  st.manualDecision = false;
}

function stateOf(tab: SyncTab): TabSyncState {
  let st = tabStates.get(tab);
  const nextPath = tab.path ?? null;
  if (!st) {
    st = createState(tab);
    tabStates.set(tab, st);
    return st;
  }
  if (st.path !== nextPath) {
    // 换路径（另存为、重命名、移除路径）时换一份新状态对象，旧探测凭对象身份一律作废
    cancelRemovedRecheck(st);
    pendingProbes.delete(tab);
    st = createState(tab);
    tabStates.set(tab, st);
  }
  return st;
}

/** 换路径、明确成功解决冲突或重新打开文件后重置该轮冲突记录（不清掉仍待执行的探测核对） */
export function resetExternalSyncState(tab: SyncTab): void {
  clearRoundState(stateOf(tab));
}

/** 自动保存与写入前检查：有桌面通知待核实时临时锁住，绝不凭旧基准写盘 */
export function isExternalProbePending(tab: SyncTab | null | undefined): boolean {
  if (!tab) return false;
  return pendingProbes.get(tab)?.notified === true;
}

function isDesktop(): boolean {
  const fn = deps?.isDesktop;
  return fn ? fn() : bridge.isTauri();
}

function hasPendingHtml(tab: SyncTab): boolean {
  return d().hasPendingHtml?.(tab) === true;
}

function hasUnsaved(tab: SyncTab): boolean {
  return !!tab.dirty || tab.recoveredFromDraft === true || hasPendingHtml(tab);
}

function isInteractionBlocked(ignoreDialogId?: string): boolean {
  return d().isInteractionBlocked?.(ignoreDialogId) === true;
}

function isForegroundFocused(): boolean {
  const fn = d().isForegroundFocused;
  return fn ? fn() : true;
}

function isTabMounted(tab: SyncTab): boolean {
  const fn = d().isTabMounted;
  return fn ? fn(tab) : d().getActiveTab() === tab;
}

function isLargeTab(tab: SyncTab): boolean {
  if (d().isLargeFile?.(tab) === true) return true;
  const local = tab.id === d().getActiveTabId() ? d().getCurrentMarkdown() : tab.content;
  return isLargeDocument(local, undefined);
}

function canAutoPopup(tab: SyncTab): boolean {
  if (isInteractionBlocked()) return false;
  if (!isForegroundFocused()) return false;
  if (!isTabMounted(tab)) return false;
  const dlg = document.getElementById(CONFLICT_DIALOG_ID) as HTMLDialogElement | null;
  if (dlg?.open) return false;
  return true;
}

// ---------- 读取磁盘版本（手动与自动共用） ----------

type ReloadResult = 'applied' | 'blocked' | 'stale' | 'failed' | 'mismatch' | 'deferred';

/** 备份后的指纹复核：必须得到明确的肯定结果，拒绝/缺字段/删除/超限/变化都算未通过 */
function verifyExpectedFingerprint(check: FileFingerprintResp | null | undefined, expected: string): 'ok' | 'changed' | 'removed' | 'too-large' | 'unverifiable' {
  if (!check || typeof check !== 'object') return 'unverifiable';
  if (typeof check.exists !== 'boolean' || typeof check.tooLarge !== 'boolean') return 'unverifiable';
  if (!Number.isFinite(check.diskBytes) || check.diskBytes < 0) return 'unverifiable';
  if (check.exists === false) {
    if (check.fingerprint === null && check.tooLarge === false) return 'removed';
    return 'unverifiable';
  }
  if (check.tooLarge === true) {
    return check.fingerprint === null ? 'too-large' : 'unverifiable';
  }
  if (typeof check.fingerprint !== 'string' || !check.fingerprint) return 'unverifiable';
  return check.fingerprint === expected ? 'ok' : 'changed';
}

async function reloadWithOptions(
  tab: SyncTab,
  manual: boolean,
  opts: { expectedFingerprint?: string | null; silent?: boolean } = {},
): Promise<ReloadResult> {
  const expected = opts.expectedFingerprint ?? null;
  const path = tab.path;
  if (!path) return 'stale';
  const current = startRequest(tab);
  const valid = () => current() && !tab.saveQueue && !tab.writing && !tab.fileBusy && d().canReload?.(tab) !== false;
  if (!valid()) return 'blocked';
  // 只有目标标签确实持有当前编辑器时才取界面正文，后台标签始终使用自己的换稿前内容。
  const active = tab === d().getActiveTab() && tab.id === d().getActiveTabId();
  const markdown = () => active ? d().getCurrentMarkdown() : tab.content;
  const before = markdown();
  const unchanged = () => current() && !tab.saveQueue && !tab.writing && !tab.fileBusy
    && (manual || !hasUnsaved(tab)) && before === markdown();
  const interrupted = (): ReloadResult | null => {
    if (!unchanged()) return 'stale';
    if (!manual && isInteractionBlocked()) return 'deferred';
    return d().canReload?.(tab) === false ? 'blocked' : null;
  };
  if (!unchanged()) return 'blocked';
  // 手动加载期间，新通知会让本次请求失效，不能让后续探测自动加载另一个版本。
  if (manual) stateOf(tab).manualDecision = true;
  let failure = '读取磁盘版本失败';
  try {
    const large = d().isLargeFile?.(tab) || isLargeDocument(before);
    const res = checkedFile(await bridge.readTextFile(path));
    let stop = interrupted();
    if (stop) return stop;
    const desktopManual = manual && isDesktop();
    if (desktopManual && (typeof res.fingerprint !== 'string' || !res.fingerprint.trim())) {
      d().showToast('暂时无法核对磁盘版本，已停止加载，请稍后重试');
      return 'failed';
    }
    const changed = (fp: string) => {
      if (manual) {
        const st = stateOf(tab);
        st.confirmed = fp;
        st.pendingRecheck = st.pendingConflictCheck = false;
        tab.externalBlocked = true;
        tab.externalChange = 'modified';
        d().renderTabBar();
        refreshExternalBanner();
      }
      d().showToast('磁盘版本又有更新，请重新对比后再决定');
      return 'mismatch' as const;
    };
    if (expected && res.fingerprint !== expected) return changed(res.fingerprint ?? expected);
    const confirm = manual && hasUnsaved(tab) && (large || isLargeDocument(res.content, res.diskBytes));
    if (confirm && (!await d().confirmDiscard?.() || interrupted())) return 'blocked';
    const backup = res.content !== before && !large;
    if (backup) {
      failure = '备份当前稿失败，已停止加载磁盘版本，正文未改动';
      await bridge.historySnap(path, before, 'backup');
      stop = interrupted();
      if (stop) return stop;
    }
    // 桌面手动加载即使从保存冲突横幅进入，也必须复核刚读到的版本。
    const verify = desktopManual ? res.fingerprint : expected;
    if (verify && (backup || desktopManual)) {
      let check: FileFingerprintResp | null;
      try {
        check = await bridge.statFileFingerprint(path);
      } catch {
        if (unchanged()) d().showToast('暂时无法核对磁盘版本，已停止加载，请稍后重试');
        return 'failed';
      }
      stop = interrupted();
      if (stop) return stop;
      const verdict = verifyExpectedFingerprint(check, verify);
      if (verdict !== 'ok') {
        if (verdict === 'removed') d().showToast('磁盘文件已被删除，已停止加载，请重新对比后再决定');
        else if (verdict === 'too-large') d().showToast('磁盘文件已超过 10 MB，已停止加载，请重新对比后再决定');
        else if (verdict === 'changed') return changed(check!.fingerprint!);
        else d().showToast('暂时无法核对磁盘版本，已停止加载，请稍后重试');
        return verdict === 'unverifiable' ? 'failed' : 'mismatch';
      }
    }
    failure = '加载磁盘版本失败';
    const scrollTop = active ? d().getScrollTop?.() : undefined;
    if (opts.silent) d().applyDiskVersion(tab, res, manual, before, scrollTop, true);
    else d().applyDiskVersion(tab, res, manual, before, scrollTop);
    return 'applied';
  } catch (err) {
    if (valid()) d().showToast(`「${tab.title}」${failure}：${errorText(err)}`);
    return 'failed';
  }
}

async function reload(tab: SyncTab, manual: boolean): Promise<ReloadResult> {
  return reloadWithOptions(tab, manual, {});
}

// ---------- 桌面指纹核对 ----------

function mergeProbeOptions(prev: ProbeOptions | null, next: ProbeOptions): ProbeOptions {
  return {
    activationSeq: next.activationSeq ?? prev?.activationSeq,
    notified: !!(prev?.notified || next.notified),
    fromFocus: !!(prev?.fromFocus || next.fromFocus),
    fromActivate: !!(prev?.fromActivate || next.fromActivate),
    verifySave: !!(prev?.verifySave || next.verifySave),
  };
}

function requestProbe(tab: SyncTab, opts: ProbeOptions = {}): Promise<void> {
  const st = stateOf(tab);
  if (opts.fromFocus || opts.fromActivate) opts.activationSeq ??= d().getActivationSeq?.() ?? 0;
  if (st.probeRunning) {
    st.probeQueued = mergeProbeOptions(st.probeQueued, { ...opts, notified: !!(opts.notified || isExternalProbePending(tab)) });
    return st.probeRunning;
  }
  const run = (async () => {
    let current: ProbeOptions | null = { ...opts, notified: !!(opts.notified || isExternalProbePending(tab)) };
    while (current && tabStates.get(tab) === st && tab.path === st.path) {
      await probeOnce(tab, current);
      current = st.probeQueued;
      st.probeQueued = null;
      if (current) current = { ...current, notified: !!(current.notified || isExternalProbePending(tab)) };
    }
  })().finally(() => {
    st.probeRunning = null;
    if (st.probeQueued && tabStates.get(tab) === st && tab.path === st.path) {
      const queued = st.probeQueued;
      st.probeQueued = null;
      void requestProbe(tab, queued);
    }
  });
  st.probeRunning = run;
  return run;
}

async function probeOnce(tab: SyncTab, opts: ProbeOptions): Promise<void> {
  const st = stateOf(tab);
  if (!d().getTabs().includes(tab) || !tab.path) return;
  const path = tab.path;
  const activationAtStart = d().getActivationSeq?.() ?? 0;
  if ((opts.fromFocus || opts.fromActivate) && (opts.activationSeq !== activationAtStart || d().getActiveTab() !== tab)) {
    if (!opts.notified && !opts.verifySave) return;
    opts = { notified: opts.notified, verifySave: opts.verifySave };
  }
  const baseline = tab.diskFingerprint ?? null;
  // 保存、写入或文件操作中：不读旧基准、不弹窗、不加载，等队列清空后按当前归属重查
  if (tab.saveQueue || tab.writing || tab.fileBusy) {
    const p = getPending(tab);
    if (opts.notified) p.notified = true;
    if (opts.fromFocus || opts.fromActivate) p.activationSeq = activationAtStart;
    if (opts.fromFocus) p.focus = true;
    if (opts.fromActivate) p.activate = true;
    if (opts.verifySave) p.verifySave = true;
    return;
  }
  const deferred = peekPending(tab);
  const notified = !!(opts.notified || deferred.notified);
  const fromFocus = !!(opts.fromFocus || deferred.focus);
  const fromActivate = !!(opts.fromActivate || deferred.activate);
  const verifySave = !!(opts.verifySave || deferred.verifySave);
  const gen = ++st.probeGen;
  const seqBefore = tab.externalEventSeq ?? 0;
  const editRev = tab.editRevision;
  // 聚焦与激活探测：等待期间切去别的标签就作废；系统 watcher 推送的通知仍照常保护后台标签
  const sameActivation = () => (notified || verifySave || !(fromFocus || fromActivate))
    || (d().getActiveTab() === tab && (d().getActivationSeq?.() ?? 0) === activationAtStart);
  const owned = () => d().getTabs().includes(tab) && tab.path === path && tabStates.get(tab) === st
    && gen === st.probeGen && (tab.externalEventSeq ?? 0) === seqBefore && sameActivation();
  // 同一标签同一路径下被新通知或重置作废：把待办还给标签，交回恢复入口重新核实；
  // 换路径、关页或等待期间切去别的标签（聚焦/激活探测）则一律丢弃，绝不再操作旧页
  const giveBack = () => {
    if (!sameActivation() || !d().getTabs().includes(tab) || tab.path !== path || tabStates.get(tab) !== st) return;
    const p = getPending(tab);
    if (fromFocus || fromActivate) p.activationSeq = activationAtStart;
    if (notified) p.notified = true;
    if (fromFocus) p.focus = true;
    if (fromActivate) p.activate = true;
    if (verifySave) p.verifySave = true;
    if (notified || fromFocus || fromActivate || verifySave) {
      st.probeQueued = mergeProbeOptions({ notified, fromFocus, fromActivate, verifySave, activationSeq: activationAtStart }, st.probeQueued ?? {});
    }
  };
  let resp: FileFingerprintResp | null;
  try {
    resp = await bridge.statFileFingerprint(path);
  } catch (err) {
    // 归属核对必须在写任何状态之前：旧路径的迟到拒绝绝不污染新路径
    if (!owned()) {
      giveBack();
      return;
    }
    handleProbeFailure(tab, st, notified, errorText(err));
    return;
  }
  if (!owned()) {
    giveBack();
    return;
  }
  if (!resp) {
    // null 或字段缺失：绝不当作删除或变化
    handleProbeFailure(tab, st, notified, '');
    return;
  }
  if (!resp.exists && !notified && (fromFocus || fromActivate)) {
    // 聚焦/激活首次读到缺失：可取消地等 100 ms 再查一次，仍缺失才进入 removed 状态
    const completed = await waitRemovedRecheck(st);
    if (!completed) {
      if (!owned()) giveBack();
      return;
    }
    if (!owned()) {
      giveBack();
      return;
    }
    try {
      resp = await bridge.statFileFingerprint(path);
    } catch (err) {
      if (!owned()) {
        giveBack();
        return;
      }
      handleProbeFailure(tab, st, notified, errorText(err));
      return;
    }
    if (!owned()) {
      giveBack();
      return;
    }
    if (!resp) {
      handleProbeFailure(tab, st, notified, '');
      return;
    }
  }
  if ((tab.diskFingerprint ?? null) !== baseline || tab.editRevision !== editRev) {
    // 探测期间基准或本地输入变化：保留通知锁，按最新基准重新核实
    if (notified) getPending(tab).notified = true;
    st.probeQueued = mergeProbeOptions({ notified, fromFocus, fromActivate, verifySave, activationSeq: activationAtStart }, st.probeQueued ?? {});
    return;
  }
  // 结论已确认：本次消费的待办标志到此清空，后续逻辑按结论决定是否重新加锁
  pendingProbes.delete(tab);
  if (!resp.exists) {
    confirmRemoved(tab, st, notified);
    return;
  }
  if (resp.tooLarge) {
    confirmTooLarge(tab, st, notified);
    return;
  }
  const fp = resp.fingerprint;
  if (typeof fp !== 'string' || !fp) {
    handleProbeFailure(tab, st, notified, '');
    return;
  }
  if (baseline && fp === baseline) {
    confirmSameAsBaseline(tab, st, notified);
    return;
  }
  await confirmDifferent(tab, st, fp, notified, typeof resp.diskBytes === 'number' ? resp.diskBytes : undefined);
}

function waitRemovedRecheck(st: TabSyncState): Promise<boolean> {
  cancelRemovedRecheck(st);
  return new Promise<boolean>(resolve => {
    const timer = window.setTimeout(() => {
      st.removedRecheckCancel = null;
      resolve(true);
    }, REMOVED_RECHECK_MS);
    st.removedRecheckCancel = () => {
      window.clearTimeout(timer);
      st.removedRecheckCancel = null;
      resolve(false);
    };
  });
}

/** 删除或超限确认后关闭旧对比框并作废其加载按钮，避免继续拿旧内容核对 */
function closeStaleConflictDialog(st: TabSyncState): void {
  if (!st.diffOpen) return;
  st.diffToken++;
  st.diffOpen = false;
  st.diffFingerprint = null;
  const btn = document.getElementById('conflict-btn-load') as HTMLButtonElement | null;
  if (btn) btn.onclick = null;
  const diff = document.getElementById('conflict-diff');
  if (diff) diff.replaceChildren();
  const dlg = document.getElementById(CONFLICT_DIALOG_ID) as HTMLDialogElement | null;
  if (dlg?.open) {
    try { dlg.close(); } catch { /* 已关闭 */ }
  }
}

function handleProbeFailure(tab: SyncTab, st: TabSyncState, notified: boolean, detail: string): void {
  if (!notified) return; // 无通知的聚焦探测失败不污染原状态
  // 已有通知却暂时读不到：保留保护与重试入口，下一次聚焦或手动操作再查
  tab.externalBlocked = true;
  getPending(tab).notified = true;
  const seq = tab.externalEventSeq ?? 0;
  if (st.failureNotifiedSeq !== seq) {
    st.failureNotifiedSeq = seq;
    d().showToast(detail ? `暂时无法核对磁盘文件：${detail}` : '暂时无法核对磁盘文件，请稍后重试');
  }
}

function confirmRemoved(tab: SyncTab, st: TabSyncState, notified: boolean): void {
  cancelRemovedRecheck(st);
  st.pendingConflictCheck = false;
  st.pendingRecheck = false;
  if (st.confirmedRemoved) return;
  d().onExternalInvalidated?.(tab);
  invalidateExternalReload(tab);
  if (!notified) tab.externalEventSeq = (tab.externalEventSeq ?? 0) + 1;
  tab.externalBlocked = true;
  tab.missingOnDisk = true;
  tab.externalChange = 'removed';
  st.confirmed = REMOVED_MARK;
  st.confirmedRemoved = true;
  st.loadingFingerprint = null;
  st.tooLargeNotified = false;
  if (st.diffOpen) d().showToast('文件已被外部移动或删除，恢复后请重新对比');
  closeStaleConflictDialog(st);
  d().renderTabBar();
  if (tab.id === d().getActiveTabId()) refreshExternalBanner();
}

function confirmTooLarge(tab: SyncTab, st: TabSyncState, notified: boolean): void {
  cancelRemovedRecheck(st);
  st.pendingConflictCheck = false;
  st.pendingRecheck = false;
  if (st.confirmed !== TOO_LARGE_MARK) {
    d().onExternalInvalidated?.(tab);
    invalidateExternalReload(tab);
    if (!notified) tab.externalEventSeq = (tab.externalEventSeq ?? 0) + 1;
    tab.externalBlocked = true;
    tab.missingOnDisk = false;
    tab.externalChange = 'modified';
    st.confirmed = TOO_LARGE_MARK;
    st.confirmedRemoved = false;
    st.loadingFingerprint = null;
    closeStaleConflictDialog(st);
    d().renderTabBar();
    if (tab.id === d().getActiveTabId()) refreshExternalBanner();
  }
  if (!st.tooLargeNotified) {
    st.tooLargeNotified = true;
    d().showToast('磁盘文件超过 10 MB，无法加载，已保留当前稿，请另存为新文件');
  }
}

function confirmSameAsBaseline(tab: SyncTab, st: TabSyncState, notified: boolean): void {
  const wasPending = notified;
  const hadConfirmed = st.confirmed !== null;
  st.manualDecision = false;
  cancelRemovedRecheck(st);
  st.pendingRecheck = false;
  st.failureNotifiedSeq = null;
  st.tooLargeNotified = false;
  if (st.confirmedRemoved || tab.missingOnDisk) {
    // 已删除文件原样重建：只清除缺失状态与缺失提示；用户明确忽略留下的阻塞保留，需主动保存或加载磁盘版本才解锁
    st.confirmedRemoved = false;
    if (st.confirmed === REMOVED_MARK || st.confirmed === tab.diskFingerprint) st.confirmed = null;
    if (tab.externalChange === 'removed') tab.externalChange = null;
    tab.missingOnDisk = false;
    if (!st.ignoredByUser && st.ignored.size === 0 && !st.confirmed) tab.externalBlocked = false;
    d().renderTabBar();
    if (tab.id === d().getActiveTabId()) refreshExternalBanner();
    if (!tab.externalBlocked) d().onAutoSaveUnblocked?.(tab);
    return;
  }
  if (hadConfirmed) {
    // 另一个外部版本已回退到当前保存基准：作废其对比与待办，只清这次变化带来的提示
    st.afterSaveConflict = false;
    st.confirmed = null;
    st.pendingConflictCheck = false;
    st.loadingFingerprint = null;
    invalidateExternalReload(tab);
    if (tab.externalChange === 'modified') tab.externalChange = null;
    tab.missingOnDisk = false;
    if (!st.ignoredByUser && st.ignored.size === 0) tab.externalBlocked = false;
    d().renderTabBar();
    if (tab.id === d().getActiveTabId()) refreshExternalBanner();
    if (!tab.externalBlocked) d().onAutoSaveUnblocked?.(tab);
    return;
  }
  // 普通同指纹（例如自身保存回声）：零正文读取、零重绘、零缓存失效
  if (wasPending) st.afterSaveConflict = false;
  if (wasPending) {
    if (tab.externalBlocked && !st.ignoredByUser && st.ignored.size === 0 && !tab.missingOnDisk) {
      // 阻塞仅由这次待查引起：确认与保存基准完全一致后才撤销临时标记
      tab.externalBlocked = false;
      if (tab.externalChange === 'modified') tab.externalChange = null;
      d().renderTabBar();
      if (tab.id === d().getActiveTabId()) refreshExternalBanner();
    }
    d().onAutoSaveUnblocked?.(tab);
  }
}

async function confirmDifferent(tab: SyncTab, st: TabSyncState, fp: string, notified: boolean, diskBytes?: number): Promise<void> {
  const sameUnresolved = st.confirmed === fp;
  const unsaved = hasUnsaved(tab) || !tab.diskFingerprint;
  if (!sameUnresolved) {
    // 第一次确认：同步完成保护与状态更新，再分别异步处理
    cancelRemovedRecheck(st);
    d().onExternalInvalidated?.(tab);
    invalidateExternalReload(tab);
    if (!notified) tab.externalEventSeq = (tab.externalEventSeq ?? 0) + 1;
    tab.externalBlocked = true;
    tab.missingOnDisk = false;
    const ignored = st.ignored.has(fp);
    const clearBanner = tab.externalChange === 'removed' || (ignored && tab.externalChange === 'modified');
    if (clearBanner) tab.externalChange = null;
    st.confirmed = fp;
    st.confirmedRemoved = false;
    st.observed.add(fp);
    st.loadingFingerprint = null;
    st.tooLargeNotified = false;
    st.failureNotifiedSeq = null;
    st.failedReadNotify = null;
    st.pendingRecheck = false;
    if (st.manualDecision && !ignored && tab.id === d().getActiveTabId()) {
      d().showToast('磁盘版本又有更新，请重新对比后再决定');
    }
    if ((unsaved || st.afterSaveConflict) && !ignored) tab.externalChange = 'modified';
    if (clearBanner || tab.externalChange === 'modified') {
      d().renderTabBar();
      if (tab.id === d().getActiveTabId()) refreshExternalBanner();
    }
  } else {
    cancelRemovedRecheck(st);
  }
  if (st.afterSaveConflict) {
    // 写入途中到来的外部版本：没有新输入时只保留手动入口；已有新输入则按普通脏稿冲突处理
    if (!unsaved) {
      showManualEntry(tab, st, fp);
      return;
    }
    st.afterSaveConflict = false;
  }
  if (unsaved) {
    await handleDirtyConflict(tab, st, fp, diskBytes);
    return;
  }
  await attemptCleanLoad(tab, st, fp);
}

function showManualEntry(tab: SyncTab, st: TabSyncState, fp: string): void {
  if (st.confirmed !== fp || st.ignored.has(fp)) return;
  tab.externalChange = 'modified';
  tab.missingOnDisk = false;
  d().renderTabBar();
  if (tab.id === d().getActiveTabId()) refreshExternalBanner();
}

async function handleDirtyConflict(tab: SyncTab, st: TabSyncState, fp: string, diskBytes?: number): Promise<void> {
  const active = d().getActiveTab() === tab && tab.id === d().getActiveTabId();
  if (!active) return; // 后台脏页只记录版本并挡住保存，切回激活时再复核决定
  if (st.ignored.has(fp) || st.shown.has(fp)) return;
  if (isLargeTab(tab)) return; // 大稿只显示横幅
  // 探测已确认磁盘达到大文件门槛（2 MB 起）：不再无意义地读全文，直接保留横幅
  if (typeof diskBytes === 'number' && diskBytes >= LARGE_FILE_BYTES) return;
  if (hasPendingHtml(tab)) {
    st.pendingConflictCheck = true; // 未提交 HTML 不自动弹，等表单提交或取消后再判断
    return;
  }
  if (st.diffOpen) {
    st.pendingConflictCheck = true;
    return;
  }
  if (st.loadingFingerprint === fp) return;
  if (!canAutoPopup(tab)) {
    st.pendingConflictCheck = true;
    return;
  }
  await showExternalConflictDiff({ manual: false, fingerprint: fp });
}

async function attemptCleanLoad(tab: SyncTab, st: TabSyncState, fp: string): Promise<void> {
  const path = tab.path;
  if (!path) return;
  // 用户明确忽略过的版本或阻塞：干净稿也不自动抢先覆盖，保留横幅等用户手动处理
  if (st.ignored.has(fp) || st.ignoredByUser || st.manualDecision) {
    showManualEntry(tab, st, fp);
    return;
  }
  if (isInteractionBlocked() || tab.saveQueue || tab.writing || tab.fileBusy) {
    st.pendingRecheck = true;
    showManualEntry(tab, st, fp);
    return;
  }
  st.loadingFingerprint = fp;
  let result: ReloadResult;
  try {
    result = await reloadWithOptions(tab, false, { expectedFingerprint: fp, silent: true });
  } finally {
    if (st.loadingFingerprint === fp) st.loadingFingerprint = null;
  }
  if (!d().getTabs().includes(tab) || tab.path !== path) return;
  if (tabStates.get(tab) !== st) return;
  if (st.confirmed !== fp) return; // 已被更新的外部版本取代
  if (result === 'applied') {
    resetExternalSyncState(tab);
    return;
  }
  if (result === 'deferred') {
    // 读盘途中出现了新的全局阻塞：挂起并在阻塞解除后按当时最新状态重新核实
    st.pendingRecheck = true;
    showManualEntry(tab, st, fp);
    return;
  }
  if (result === 'mismatch') {
    // 读盘或备份期间磁盘又变了：终止本次加载，保留手动入口，等新事件、下次聚焦或用户手动操作再核实
    tab.externalChange = 'modified';
    tab.missingOnDisk = false;
    d().renderTabBar();
    if (tab.id === d().getActiveTabId()) refreshExternalBanner();
    return;
  }
  if (hasUnsaved(tab)) {
    // 自动加载途中开始编辑：改为冲突处理，绝不自动覆盖
    showManualEntry(tab, st, fp);
    await handleDirtyConflict(tab, st, fp);
    return;
  }
  showManualEntry(tab, st, fp);
}

/** 桌面 watcher 通知入口：先置探测锁并令旧请求失效，再做指纹核实；无变化时零正文读取、零重绘 */
export async function onDesktopFileEvent(ev: ExternalFileChangeEvent): Promise<void> {
  if (!isDesktop()) {
    await handleExternalFileChange(ev);
    return;
  }
  const key = normPath(ev.path);
  const matched = d().getTabs().filter((t) => t.path && normPath(t.path) === key);
  if (!matched.length) return;
  const probes: Promise<void>[] = [];
  for (const tab of matched) {
    const st = stateOf(tab);
    // 立即令旧的加载与对比请求失效并锁住自动保存，但不清缓存、不闪横幅、不递增已确认版本
    cancelRemovedRecheck(st);
    invalidateExternalReload(tab);
    tab.externalEventSeq = (tab.externalEventSeq ?? 0) + 1;
    getPending(tab).notified = true;
    st.probeGen++;
    st.probeQueued = null;
    st.failureNotifiedSeq = null;
    st.pendingConflictCheck = false;
    probes.push(requestProbe(tab, { notified: true }));
  }
  await Promise.all(probes);
}

/** 窗口回到前台：先幂等补登记仍被引用的监听，再只读核对当前活动文档，发现确实变了才进入保护与处理流程 */
export async function checkActiveOnFocus(): Promise<void> {
  if (!isDesktop()) return;
  refreshReferencedWatches();
  const tab = d().getActiveTab();
  if (!tab?.path) return;
  await requestProbe(tab, { fromFocus: true });
}

/** 显式激活已打开标签并完成挂载后复核该页，尤其用于后台待处理的脏标签 */
export function probeTabOnActivate(tab: SyncTab): void {
  if (!isDesktop()) return;
  refreshReferencedWatches();
  if (!tab.path || !d().getTabs().includes(tab)) return;
  void requestProbe(tab, { fromActivate: true });
}

/** 写入途中收到新的外部通知：即使随后写入成功，也先保留横幅和本地内容，等用户手动加载 */
export function noteSaveConflictPending(tab: SyncTab): void {
  stateOf(tab).afterSaveConflict = true;
}

/** 保存失败或返回冲突/缺失/超限时登记：等保存队列真正清空后再做一次指纹核实 */
export function requestVerifyAfterSave(tab: SyncTab): void {
  getPending(tab).verifySave = true;
}

/** 保存队列、改名或删除解除 fileBusy/writing 后调用：按当前归属消费一次待核对探测 */
export function notifySaveSettled(tab: SyncTab): void {
  if (!isDesktop()) return;
  if (!d().getTabs().includes(tab) || !tab.path) return;
  if (tab.saveQueue || tab.writing || tab.fileBusy) return;
  const pending = peekPending(tab);
  if (!hasPendingProbe(pending)) return;
  const opts: ProbeOptions = {
    activationSeq: pending.activationSeq,
    notified: pending.notified,
    fromFocus: pending.focus,
    fromActivate: pending.activate,
    verifySave: pending.verifySave,
  };
  void requestProbe(tab, opts);
}

/** 统一唤醒挂起动作：弹窗、组字、菜单、保存清空、切回标签等结束后补跑待对比、待复核或待重载 */
export function wakeExternalSyncActions(): void {
  if (!isDesktop()) return;
  // 干净文档在阻塞期间收到外部变更：解除后按当时最新状态重新核实（干净→静默重载，已输入→脏稿对比，HTML→保留横幅）
  for (const tab of d().getTabs()) {
    if (!tab.path) continue;
    const st = tabStates.get(tab);
    if (!st?.pendingRecheck) continue;
    if (isInteractionBlocked() || tab.saveQueue || tab.writing || tab.fileBusy) continue;
    st.pendingRecheck = false;
    const fp = st.confirmed;
    if (!fp || fp === REMOVED_MARK || fp === TOO_LARGE_MARK) continue;
    if (st.ignored.has(fp) || st.ignoredByUser) continue;
    void requestProbe(tab, {});
  }
  const tab = d().getActiveTab();
  if (!tab?.path) return;
  const st = tabStates.get(tab);
  if (!st || !st.pendingConflictCheck) return;
  if (!canAutoPopup(tab)) return;
  const fp = st.confirmed;
  if (!fp || fp === REMOVED_MARK || fp === TOO_LARGE_MARK) {
    st.pendingConflictCheck = false;
    return;
  }
  if (hasPendingHtml(tab)) return; // 未提交 HTML：保留待办，等提交或取消后再判断
  if (!tab.dirty || tab.externalChange !== 'modified' || tab.missingOnDisk
    || st.ignored.has(fp) || st.shown.has(fp) || isLargeTab(tab)) {
    st.pendingConflictCheck = false;
    return;
  }
  if (st.diffOpen) return;
  void showExternalConflictDiff({ manual: false, fingerprint: fp });
}

// ---------- 旧入口：非桌面测试直接调用或三字段事件走原处理流程 ----------

export async function handleExternalFileChange(ev: ExternalFileChangeEvent): Promise<void> {
  const key = normPath(ev.path);
  const tabs = d().getTabs();
  const matched = tabs.filter((t) => t.path && normPath(t.path) === key);
  if (!matched.length) return;

  for (const tab of matched) {
    d().onExternalInvalidated?.(tab);
    invalidateExternalReload(tab);
    tab.externalEventSeq = (tab.externalEventSeq ?? 0) + 1;
    tab.externalBlocked = true;
    const action = decideExternalChangeAction(tab, ev.kind);
    if (action === 'mark-removed') {
      // 文件已不在磁盘：只提示，绝不把用户没改过的文档标成 dirty
      tab.externalChange = 'removed';
      tab.missingOnDisk = true;
      d().renderTabBar();
      if (tab.id === d().getActiveTabId()) refreshExternalBanner();
      continue;
    }
    // 请求被打字、切页或备份失败打断时仍保留加载入口。
    tab.missingOnDisk = false;
    tab.externalChange = 'modified';
    if (tab.id === d().getActiveTabId()) refreshExternalBanner();
    if (action === 'reload' && !tab.saveQueue) await reload(tab, false);
  }
}

export async function loadDiskVersion(
  expectedFingerprint?: string | null,
  _opts: { manual?: boolean; fromDiff?: boolean } = {},
): Promise<void> {
  const tab = d().getActiveTab();
  if (tab?.saveQueue || tab?.writing) return d().showToast('正在保存，请稍后再加载');
  if (!tab?.path) return;
  const st = stateOf(tab);
  const path = tab.path;
  const confirmed = st.confirmed === REMOVED_MARK || st.confirmed === TOO_LARGE_MARK ? null : st.confirmed;
  const result = await reloadWithOptions(tab, true, { expectedFingerprint: expectedFingerprint ?? confirmed });
  if (result === 'applied' && d().getTabs().includes(tab) && tab.path === path && tabStates.get(tab) === st) {
    resetExternalSyncState(tab);
  }
}

/**
 * 展示外部变更对比框。自动调用必须带可信指纹，同一外部指纹只自动弹一次；
 * 手动查看（横幅按钮、保存确认里的对比）不受去重限制。
 */
export async function showExternalConflictDiff(
  opts: { manual?: boolean; fingerprint?: string | null } = {},
): Promise<void> {
  const manual = opts.manual !== false;
  const tab = d().getActiveTab();
  if (!tab?.path) return;
  const dlg = document.getElementById(CONFLICT_DIALOG_ID) as HTMLDialogElement | null;
  if (!dlg || dlg.open) return;
  const st = stateOf(tab);
  const path = tab.path;
  const expected = opts.fingerprint ?? null;
  if (!manual) {
    if (!expected) return;
    if (st.ignored.has(expected) || st.shown.has(expected)) return;
    if (st.loadingFingerprint === expected) return;
    if (!canAutoPopup(tab)) return;
    if (!tab.dirty || tab.externalChange !== 'modified' || tab.missingOnDisk) return;
    if (hasPendingHtml(tab) || isLargeTab(tab)) return;
  }
  const valid = startRequest(tab);
  const seqAt = tab.externalEventSeq ?? 0;
  const baseline = tab.diskFingerprint ?? null;
  const editAt = tab.editRevision;
  const localBefore = tab.id === d().getActiveTabId() ? d().getCurrentMarkdown() : tab.content;
  try {
    const skip = () => d().showToast('大文件暂不支持对比，请先另存当前稿');
    if (manual && d().isLargeFile?.(tab)) return skip();
    if (manual && isLargeDocument(localBefore)) return skip();
    // 自动读取用 smallOnly，同时拦截原始字节和解码后超过阈值的文档
    const disk = checkedFile(manual ? await bridge.readTextFile(path) : await bridge.readTextFile(path, true));
    if (!valid() || tabStates.get(tab) !== st || d().getActiveTab() !== tab || tab.id !== d().getActiveTabId()) return;
    if ((tab.externalEventSeq ?? 0) !== seqAt || (tab.diskFingerprint ?? null) !== baseline) return;
    if (tab.editRevision !== editAt) return;
    const local = d().getCurrentMarkdown();
    if (local !== localBefore) return;
    if (!manual) {
      if (!disk.fingerprint || disk.fingerprint !== expected) {
        // 读到更新指纹：丢掉旧结果，交回指纹核对流程
        void requestProbe(tab);
        return;
      }
      if (!tab.dirty || tab.externalChange !== 'modified' || tab.missingOnDisk || st.confirmed !== expected) return;
      if (hasPendingHtml(tab) || st.ignored.has(expected) || st.shown.has(expected)) return;
      if (!canAutoPopup(tab)) {
        st.pendingConflictCheck = true;
        return;
      }
      if (dlg.open) return;
    }
    if (isLargeDocument(disk.content, disk.diskBytes) || isLargeDocument(local, tab.diskBytes)) {
      if (manual) return skip();
      return;
    }
    $('conflict-title').textContent = `「${tab.title}」外部变更对比`;
    // 红色为磁盘版本，绿色为当前未保存内容
    renderDiffHtml($('conflict-diff'), disk.content, local);
    try {
      dlg.showModal();
    } catch {
      return; // 挂载失败不记已展示，等下一次机会
    }
    const shownFp = disk.fingerprint ?? null;
    const token = ++st.diffToken;
    st.diffOpen = true;
    st.diffFingerprint = shownFp;
    st.pendingConflictCheck = false;
    st.failedReadNotify = null;
    // 只有成功打开才记入已展示集合；手动看过也免同版自动再弹
    if (shownFp) st.shown.add(shownFp);
    const loadBtn = $<HTMLButtonElement>('conflict-btn-load');
    // 用户在对比框内主动点加载：只豁免当前这个对比框本身，其他弹窗、组字、保存、路径、归属、本地正文与指纹都要严格核对
    const stillValidForLoad = () => d().getTabs().includes(tab) && d().getActiveTab() === tab
      && tab.path === path && tab.editRevision === editAt && (tab.externalEventSeq ?? 0) === seqAt
      && valid() && tabStates.get(tab) === st && st.diffFingerprint === shownFp && (!isDesktop() || !!shownFp)
      && (tab.diskFingerprint ?? null) === baseline && (manual || tab.externalChange === 'modified') && !tab.missingOnDisk
      && !tab.saveQueue && !tab.writing && !tab.fileBusy && d().canReload?.(tab) !== false
      && d().getCurrentMarkdown() === localBefore && !isInteractionBlocked(CONFLICT_DIALOG_ID);
    const onClose = () => {
      dlg.removeEventListener('close', onClose);
      if (st.diffToken !== token) return;
      st.diffToken++;
      st.diffOpen = false;
      st.diffFingerprint = null;
      loadBtn.onclick = null;
      $('conflict-diff').replaceChildren();
      // 关框后唤醒挂起动作（保留修改、Esc、点外面都不会丢稿，挂起的自动对比等下一次判断）
      wakeExternalSyncActions();
    };
    loadBtn.onclick = () => {
      if (st.diffToken !== token || !dlg.open) return;
      if (!stillValidForLoad()) {
        d().showToast('文档已变化，请重新对比');
        return;
      }
      // 通过校验后先解绑按钮、移除关闭回调并清掉本轮差异节点，再关框加载，避免旧对比内容留在页面上
      loadBtn.onclick = null;
      dlg.removeEventListener('close', onClose);
      $('conflict-diff').replaceChildren();
      st.diffToken++;
      st.diffOpen = false;
      st.diffFingerprint = null;
      st.pendingConflictCheck = false;
      if (dlg.open) {
        try { dlg.close(); } catch { /* 已关闭 */ }
      }
      void loadDiskVersion(shownFp, { manual: true, fromDiff: true });
    };
    dlg.addEventListener('close', onClose);
  } catch (err) {
    if (valid()) {
      if (!manual) {
        st.pendingConflictCheck = false;
        const key = expected ?? '';
        if (st.failedReadNotify !== key) {
          st.failedReadNotify = key;
          d().showToast(`读取磁盘版本失败：${errorText(err)}`);
        }
      } else {
        d().showToast(`读取磁盘版本失败：${errorText(err)}`);
      }
    }
  }
}

export function bindExternalChangeBanner(): void {
  $('ext-btn-primary').addEventListener('click', () => {
    const tab = d().getActiveTab();
    if (tab?.externalChange === 'removed') void d().saveActiveTab();
    else void loadDiskVersion();
  });
  $('ext-btn-diff').addEventListener('click', () => void showExternalConflictDiff({ manual: true }));
  $('ext-btn-ignore').addEventListener('click', () => {
    const tab = d().getActiveTab();
    if (!tab) return;
    const st = stateOf(tab);
    if (st.confirmed) st.ignored.add(st.confirmed);
    st.ignoredByUser = true;
    st.pendingConflictCheck = false;
    st.pendingRecheck = false;
    // 收起横幅不代表用户允许覆盖外部改动；自动保存保持锁定，直到主动保存成功或明确加载磁盘版本。
    tab.externalBlocked = true;
    invalidateExternalReload(tab);
    tab.externalChange = null;
    refreshExternalBanner();
  });
}
