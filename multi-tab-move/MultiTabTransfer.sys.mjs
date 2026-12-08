/* Native tab adoption for Multi Tab Move. No URLs or session state are reopened. */

const { ZenWindowSync } = ChromeUtils.importESModule("resource:///modules/zen/ZenWindowSync.sys.mjs");
const realTab = tab => !tab.hasAttribute("zen-empty-tab");
const live = item => item?.isConnected && !item.closing;
const treeEnabled = win => win.Services.prefs.getBoolPref("uc.tree-tabs.enabled", true);
const transact = (tree, callback) => tree?.withTransfer ? tree.withTransfer(callback) : callback();

function treeFor(win) {
  const tree = treeEnabled(win) && win.TreeTabs;
  if (tree && (tree.status !== "ready" || !tree.supportsWindowTransfers)) {
    throw new Error("Update Tree Tabs Prototype to 0.3.1 in both windows before moving trees.");
  }
  return tree || null;
}

function capture(win, units) {
  const splits = new Map(win.gZenViewSplitter.storeDataForSessionStore()
    .map(layout => [layout.groupId, layout]));
  const folders = new Map(win.gZenFolders.storeDataForSessionStore()
    .map(folder => [folder.id, folder]));
  const record = item => {
    const result = {
      item, parent: item.parentNode, next: item.nextSibling, pinned: item.pinned,
      space: item.getAttribute("zen-workspace-id"), id: item.id,
    };
    if (win.gBrowser.isTab(item)) {
      const state = win.SessionStore.getTabState(item);
      const custom = (typeof state === "string" ? JSON.parse(state) : state).extData || {};
      return { ...result, kind: "tab", custom };
    }
    const split = item.hasAttribute("split-view-group");
    const children = [...item.groupContainer.children].filter(child =>
      win.gBrowser.isTabGroup(child) || (win.gBrowser.isTab(child) && realTab(child)));
    if (split && (children.length < 2 || !splits.has(item.id))) {
      throw new Error("Finish creating this split before moving it to another window.");
    }
    return {
      ...result, kind: split ? "split" : item.isZenFolder ? "folder" : "group",
      children: children.map(record), label: item.label, color: item.color,
      collapsed: item.collapsed, saveOnWindowClose: item.saveOnWindowClose,
      icon: folders.get(item.id)?.userIcon,
      layout: split ? structuredClone(splits.get(item.id)) : null,
    };
  };
  return units.map(record);
}

function flatten(records) {
  return records.flatMap(record => [record, ...flatten(record.children || [])]);
}

function uniqueId(win, id) {
  return win.document.getElementById(id) ?
    `${Date.now()}-${win.Services.uuid.generateUUID().toString().slice(1, -1)}` : id;
}

function place(win, item, container, before = null) {
  win.gBrowser.zenHandleTabMove(item, () => container.insertBefore(item, before));
}

function materialize(win, records, replacements, workspace, reuse = false) {
  const browser = win.gBrowser;
  function build(record) {
    if (record.kind === "tab") return replacements.get(record.item);
    const children = record.children.map(build);
    if (children.some(child => !live(child))) throw new Error("A transferred tab is missing.");
    const space = workspace || record.space || win.gZenWorkspaces.activeWorkspace;
    const existing = reuse && live(record.item) ? record.item : null;
    let group = existing;
    if (!group) {
      const options = {
        id: uniqueId(win, record.id), label: record.label, color: record.color,
        collapsed: record.collapsed, saveOnWindowClose: record.saveOnWindowClose,
        workspaceId: space, showCreateUI: false, renameFolder: false,
        adopting: true, forSplitView: record.kind === "split",
      };
      if (record.kind === "folder") {
        group = win.gZenFolders.createFolder([], options);
      } else {
        const seeds = children.filter(child => browser.isTab(child));
        const placeholder = !seeds.length && browser.addTrustedTab("about:blank", {
          inBackground: true, skipRoute: true, createLazyBrowser: true,
        });
        if (placeholder) {
          pin(win, placeholder, record.pinned);
          seeds.push(placeholder);
        }
        group = browser.addTabGroup(seeds, { ...options, insertBefore: children[0] || seeds[0] });
        if (placeholder) group._multiTransferPlaceholder = placeholder;
      }
    }
    replacements.set(record.item, group);
    group.setAttribute("zen-workspace-id", space);
    for (const child of children) place(win, child, group.groupContainer);
    if (group._multiTransferPlaceholder) {
      browser.removeTab(group._multiTransferPlaceholder, {
        animate: false, skipPermitUnload: true, closeWindowWithLastTab: false,
      });
      delete group._multiTransferPlaceholder;
    }
    if (record.kind === "split") {
      // The new window needs its own native wrapper/layout nodes. Restore the
      // serialized divider tree against adopted tabs, not against reopened URLs.
      const layout = structuredClone(record.layout);
      const tabIds = new Map(record.children.map(child =>
        [child.id, replacements.get(child.item).id]));
      const remap = node => {
        if (node.type === "leaf") node.tabId = tabIds.get(node.tabId);
        else node.children.forEach(remap);
      };
      layout.groupId = group.id;
      layout.tabs = children.map(tab => tab.id);
      delete layout.ucTreeContainer;
      remap(layout.layoutTree);
      win.gZenViewSplitter.restoreDataFromSessionStore([layout]);
      const restored = win.gZenViewSplitter._data.find(data => data.groupId === group.id);
      // Rollback may extend a surviving partial split. Native extension appends
      // returned panes; restore the original pane order alongside its dividers.
      if (restored) restored.tabs.splice(0, restored.tabs.length, ...children);
      if (!live(group) || children.some(tab => !tab.splitView) ||
          !restored) {
        throw new Error("Zen could not restore the transferred split layout.");
      }
    }
    group.collapsed = record.collapsed;
    group.saveOnWindowClose = record.saveOnWindowClose;
    if (record.icon && record.kind === "folder") win.gZenFolders.updateFolderIcon(group, record.icon);
    return group;
  }
  return records.map(build);
}

function discardEmptyGroups(win, records, replacements = null) {
  for (const record of flatten(records).reverse()) {
    if (record.kind === "tab") continue;
    const group = replacements ? replacements.get(record.item) : record.item;
    if (!live(group) || [...group.tabs].some(tab => live(tab) && realTab(tab))) continue;
    for (const tab of [...group.tabs]) {
      win.gBrowser.removeTab(tab, {
        animate: false, skipPermitUnload: true, closeWindowWithLastTab: false,
      });
    }
    group.remove();
  }
}

function pin(win, tab, value) {
  if (tab.pinned !== value) win.gBrowser[value ? "pinTab" : "unpinTab"](tab);
}

function restoreCustomValues(win, tab, record) {
  // Native adoption drops extData for pending tabs on some Zen versions.
  // Restore only custom values; let native adoption own history and documents.
  for (const [key, value] of Object.entries(record.custom)) {
    win.SessionStore.setCustomTabValue(tab, key, value);
  }
}

function safeSourceFocus(win, moving, previous) {
  if (!moving.has(previous)) return previous;
  // Do not select a sleeping tab merely to make an intermediate adoption safe.
  return [...win.gZenWorkspaces.allStoredTabs].find(tab =>
    !moving.has(tab) && live(tab) && realTab(tab) && !tab.hidden &&
    !tab.hasAttribute("pending") &&
    tab.getAttribute("zen-workspace-id") === win.gZenWorkspaces.activeWorkspace) ||
    win.gBrowser.addTrustedTab("about:blank", { inBackground: true, skipRoute: true });
}

export function canTransfer(source, target) {
  return source !== target && !source.closed && !target.closed &&
    source.MultiTabMove?.status === "ready" && target.MultiTabMove?.status === "ready" &&
    source.MultiTabMove.supportsWindowTransfers && target.MultiTabMove.supportsWindowTransfers &&
    source.gFissionBrowser === target.gFissionBrowser &&
    !source._littleZenInfo && !target._littleZenInfo &&
    !source.PrivateBrowsingUtils.isWindowPrivate(source) &&
    !target.PrivateBrowsingUtils.isWindowPrivate(target) &&
    [...source.Services.wm.getEnumerator("navigator:browser")].some(win =>
      win.document === target.document);
}

export function transferSelection(source, target, selection, destination) {
  if (!canTransfer(source, target) || !source.MultiTabMove.isCurrentSelection(selection) ||
      !target.MultiTabMove.canReceive(selection, destination)) return false;
  const sourceTree = treeFor(source), targetTree = treeFor(target);
  if (!!sourceTree !== !!targetTree) {
    throw new Error("Enable the same Tree Tabs version in both windows before moving trees.");
  }
  const tabs = selection.tabs.filter(realTab);
  if (!tabs.length || tabs.some(tab => !live(tab) || tab.glanceTab ||
      tab.group?.tabs.some(pane => pane.hasAttribute("zen-empty-tab") &&
        tab.group.hasAttribute("split-view-group")))) {
    throw new Error("Close the preview or finish the new split before moving these tabs.");
  }
  for (const tab of tabs) if (!tab.id) ZenWindowSync.on_TabOpen({ target: tab });
  const records = capture(source, selection.units);
  const recordByItem = new Map(flatten(records).map(record => [record.item, record]));
  const treeState = sourceTree?.captureTransfer(tabs) || [];
  const counterparts = new Map();
  const shared = source.gZenWorkspaces.currentWindowIsSyncing &&
    target.gZenWorkspaces.currentWindowIsSyncing;
  if (shared) {
    for (const record of flatten(records)) {
      const other = target.document.getElementById(record.id);
      if (other) counterparts.set(record.item, other);
    }
  }
  if (counterparts.size) {
    // Native synced windows already share these tabs. Reorder their existing
    // counterparts; adopting/removing them would close the shared originals.
    if (flatten(records).some(record => !counterparts.has(record.item))) {
      throw new Error("Move shared and window-only tabs separately between synced windows.");
    }
    if (targetTree) {
      const receiving = new Set(counterparts.values());
      if ([...target.gZenWorkspaces.allStoredTabs].some(tab => {
        const item = targetTree.itemOf(tab);
        return !receiving.has(item) && receiving.has(targetTree.parentOf(item));
      })) {
        throw new Error("The other synced window has additional tree children. Drag its complete branch from that window.");
      }
    }
    return transact(targetTree, () => {
      const units = selection.units.map(item => counterparts.get(item));
      const movedTabs = tabs.map(tab => counterparts.get(tab));
      if (!target.MultiTabMove.placeTransferred(units, movedTabs, destination)) return false;
      targetTree?.restoreTransfer(treeState, counterparts);
      target.MultiTabMove.replaceSelection(selection.chosen.map(item => counterparts.get(item)));
      source.MultiTabMove.clear();
      return true;
    });
  }
  if (tabs.some(tab => !tab.hasAttribute("pending") && tab._zenContentsVisible === false)) {
    throw new Error("A selected page is owned by another synced window. Move it from that window.");
  }
  if (tabs.some(tab => tab.hidden) || [...recordByItem.values()].some(record =>
    record.kind === "split") && (!source.gZenViewSplitter.canSplit || !target.gZenViewSplitter.canSplit)) {
    throw new Error("Zen cannot move these hidden tabs or split sessions into this window.");
  }
  const replacements = new Map();
  const previousSource = source.gBrowser.selectedTab;
  const previousTarget = target.gBrowser.selectedTab;
  const sourceTabs = new Set(source.gZenWorkspaces.allStoredTabs);
  let fallback;
  let completed = false;
  return transact(sourceTree, () => transact(targetTree, () => {
    try {
      fallback = safeSourceFocus(source, new Set(tabs), previousSource);
      if (fallback !== previousSource) source.gBrowser.selectedTab = fallback;
      for (const tab of tabs) {
        const adopted = target.gBrowser.adoptTab(tab, {
          tabIndex: Infinity, selectTab: false, spaceId: destination.workspace,
        });
        if (!adopted || adopted.ownerDocument !== target.document) {
          throw new Error("Zen refused a tab transfer.");
        }
        replacements.set(tab, adopted);
        restoreCustomValues(target, adopted, recordByItem.get(tab));
        // TabOpen is queued by native window sync. Its ID is needed now by
        // split restoration; the later native handler ignores an existing ID.
        if (!adopted.id) ZenWindowSync.on_TabOpen({ target: adopted });
        pin(target, adopted, recordByItem.get(tab).pinned);
      }
      const units = materialize(target, records, replacements, destination.workspace);
      if (!target.MultiTabMove.placeTransferred(units,
        tabs.map(tab => replacements.get(tab)), destination)) {
        throw new Error("The destination no longer accepts these tabs.");
      }
      targetTree?.restoreTransfer(treeState, replacements);
      discardEmptyGroups(source, records);
      source.MultiTabMove.clear();
      target.MultiTabMove.replaceSelection(selection.chosen.map(item => replacements.get(item)));
      completed = true;
      return true;
    } catch (error) {
      // Roll back with native adoption, retaining the live docshells and any
      // sleeping session state. Never close a tab whose adoption back failed.
      const returned = new Map();
      for (const tab of tabs) {
        const adopted = replacements.get(tab);
        if (!adopted) { returned.set(tab, tab); continue; }
        const restored = source.gBrowser.adoptTab(adopted, {
          tabIndex: Infinity, selectTab: false,
          spaceId: recordByItem.get(tab).space,
        });
        if (!restored) throw new Error(`${error.message} A tab remains in the other window.`);
        returned.set(tab, restored);
        restoreCustomValues(source, restored, recordByItem.get(tab));
        if (!restored.id) ZenWindowSync.on_TabOpen({ target: restored });
        pin(source, restored, recordByItem.get(tab).pinned);
      }
      materialize(source, records, returned, null, true);
      for (const record of [...records].reverse()) {
        if (!record.parent.isConnected) continue;
        const item = returned.get(record.item);
        place(source, item, record.parent,
          record.next?.parentNode === record.parent ? record.next : null);
      }
      sourceTree?.restoreTransfer(treeState, returned, false);
      source.MultiTabMove.replaceSelection(selection.chosen.map(item => returned.get(item)));
      discardEmptyGroups(target, records, replacements);
      const focus = returned.get(previousSource) || previousSource;
      if (live(focus)) source.gBrowser.selectedTab = focus;
      if (fallback && !sourceTabs.has(fallback) && live(fallback)) {
        source.gBrowser.removeTab(fallback, {
          animate: false, skipPermitUnload: true, closeWindowWithLastTab: false,
        });
      }
      throw error;
    } finally {
      for (const win of [source, target]) {
        win.gZenWorkspaces.updateTabsContainers();
        for (const [space, tab] of Object.entries(win.gZenWorkspaces.lastSelectedWorkspaceTabs)) {
          if (!live(tab) || tab.ownerDocument !== win.document ||
              tab.getAttribute("zen-workspace-id") !== space)
            delete win.gZenWorkspaces.lastSelectedWorkspaceTabs[space];
        }
      }
      // Moving a background selection must not activate it in either window.
      if (live(previousTarget)) target.gBrowser.selectedTab = previousTarget;
      if (completed && live(previousSource)) source.gBrowser.selectedTab = previousSource;
    }
  }));
}
