// ==UserScript==
// @name           Tree Tabs Prototype
// @version        0.3.1
// @description    Parent and child tabs in Zen's existing sidebar.
// @include        chrome://browser/content/browser.xhtml
// ==/UserScript==

(() => {
  "use strict";
  window.TreeTabs?.destroy();

  const PREFIX = "uc.tree-tabs.";
  const STORAGE = "uc-tree-tabs-state";
  const SPLIT_STORAGE = "uc-tree-tabs-split-state";
  const nodes = new Map();
  const activePanes = new WeakMap();
  const pendingParents = new Map();
  const pendingMoves = new Set();
  const pendingContainers = new Map();
  const cleanups = [];
  const shortcutKeys = [];
  const shortcutContexts = new WeakMap();
  let destroyed = false;
  let moving = 0;
  let transferring = 0;
  let timer = 0;
  let menu;
  let splitPersistenceInstalled = false;

  const enabled = () => !destroyed &&
    Services.prefs.getBoolPref(PREFIX + "enabled", true);
  const allTabs = () => [...gZenWorkspaces.allStoredTabs].filter(t => t.isConnected && !t.closing);
  const isSplit = item => !!item?.hasAttribute("split-view-group");
  const memberTabs = item => isSplit(item) ? [...item.tabs].filter(tab =>
    gBrowser.isTab(tab) && tab.isConnected && !tab.closing &&
    !tab.hasAttribute("zen-empty-tab")) : [item];
  // tab.group also reports the temporary "collapsed pins" display group.
  // Tree ownership follows the actual container, independently of that UI.
  const groupOf = tab => {
    const group = tab?.parentElement?.parentElement;
    return group && gBrowser.isTabGroup(group) ? group : null;
  };
  const itemOf = tab => {
    if (!tab || isSplit(tab)) return tab;
    // A Glance or the unfinished New Split placeholder is never the session.
    if (["zen-glance-tab", "zen-empty-tab"].some(attr => tab.hasAttribute(attr))) return tab;
    const group = groupOf(tab);
    return isSplit(group) ? group : tab;
  };
  const allItems = () => [...new Set(allTabs().map(itemOf))];
  const workspace = item => memberTabs(item)[0]?.getAttribute("zen-workspace-id") || "";
  const selectedPane = item => {
    const tabs = memberTabs(item);
    return tabs.find(tab => tab === gBrowser.selectedTab) ||
      tabs.find(tab => tab === activePanes.get(item)) || tabs[0];
  };
  const sameScope = (a, b) => workspace(a) === workspace(b) &&
    groupOf(a) === groupOf(b) && a.pinned === b.pinned;
  const rememberScope = node => {
    node.space = workspace(node.tab);
    node.group = groupOf(node.tab);
    node.pinned = node.tab.pinned;
  };
  const usableTab = tab => !!tab?.isConnected && !tab.closing && gBrowser.isTab(tab) &&
    !tab.splitview &&
    !["zen-essential", "zen-glance-tab", "zen-empty-tab",
      "zen-live-folder-item-id"].some(attribute => tab.hasAttribute(attribute));
  function eligible(input) {
    const tab = itemOf(input);
    if (!tab?.isConnected || tab.closing) return false;
    if (isSplit(tab)) {
      const panes = memberTabs(tab);
      if (panes.length < 2 || !panes.every(pane => usableTab(pane) &&
          pane.pinned === tab.pinned && workspace(pane) === workspace(panes[0]))) return false;
    } else if (!usableTab(tab) || tab.hasAttribute("split-view")) return false;
    for (let group = groupOf(tab); group; group = groupOf(group)) {
      // Tree children are siblings of the split wrapper, never native panes.
      if (group.isLiveFolder || group.hasAttribute("split-view-group")) return false;
    }
    return true;
  }
  const shortcutsEnabled = () => enabled() &&
    Services.prefs.getBoolPref(PREFIX + "keyboard-shortcuts", true);
  const report = error => {
    api.lastError = String(error);
    console.error("[Tree Tabs]", error);
  };

  function read(item) {
    for (const tab of memberTabs(item)) {
      try {
        const value = JSON.parse(SessionStore.getCustomTabValue(tab,
          isSplit(item) ? SPLIT_STORAGE : STORAGE) || "null");
        if (value?.v === 1 && typeof value.id === "string" && value.id.length < 100 &&
            (isSplit(item) ? value.group === item.id : !value.split)) {
          return {
            id: value.id,
            parentId: typeof value.parent === "string" ? value.parent : "",
            collapsed: value.collapsed === true, persisted: true,
          };
        }
      } catch {}
    }
    return null;
  }

  function ensure(tab, restoring = false) {
    tab = itemOf(tab);
    let node = nodes.get(tab);
    const saved = !node || restoring ? read(tab) : null;
    if (!node) {
      node = {
        tab, id: Services.uuid.generateUUID().toString(),
        parentId: "", collapsed: false, parent: null, children: [],
        members: memberTabs(tab), persisted: false,
      };
      rememberScope(node);
      nodes.set(tab, node);
    }
    if (saved) Object.assign(node, saved);
    return node;
  }

  function save(node) {
    if (!node.tab.isConnected || node.tab.closing) return;
    const value = JSON.stringify({
      v: 1, id: node.id, parent: node.parentId, collapsed: node.collapsed,
      ...(isSplit(node.tab) ? { group: node.tab.id } : {}),
    });
    const key = isSplit(node.tab) ? SPLIT_STORAGE : STORAGE;
    for (const tab of memberTabs(node.tab)) {
      if (SessionStore.getCustomTabValue(tab, key) !== value) {
        SessionStore.setCustomTabValue(tab, key, value);
      }
    }
    node.persisted = true;
  }

  function syncItems() {
    const items = allItems();
    const live = new Set(items);
    const tabs = new Set(allTabs());
    const changed = new Set();
    const redirect = (from, to) => {
      for (const child of nodes.values()) {
        if (child !== to && child.parentId === from.id) {
          child.parentId = to.id;
          save(child);
        }
      }
    };
    const detachedPane = (tab, parentId) => {
      const node = ensure(tab);
      // Pane-local history must not duplicate the still-live session identity.
      if ([...nodes.values()].some(other => other !== node && other.id === node.id)) {
        node.id = Services.uuid.generateUUID().toString();
      }
      node.parentId = parentId;
      node.collapsed = false;
      SessionStore.deleteCustomTabValue(tab, SPLIT_STORAGE);
      save(node);
      changed.add(node);
    };

    for (const [item, node] of [...nodes]) {
      if (!isSplit(item)) continue;
      const survivors = node.members.filter(tab => tabs.has(tab));
      if (!live.has(item)) {
        const replacement = survivors.map(itemOf).find(eligible);
        clearUI(item);
        nodes.delete(item);
        pendingMoves.delete(node);
        if (!replacement) {
          release(node, true);
          continue;
        }
        const existing = nodes.get(replacement);
        if (existing) {
          redirect(node, existing);
          changed.add(existing);
        } else {
          node.tab = replacement;
          node.members = memberTabs(replacement);
          rememberScope(node);
          nodes.set(replacement, node);
          if (!isSplit(replacement)) SessionStore.deleteCustomTabValue(replacement, SPLIT_STORAGE);
          save(node);
          changed.add(node);
        }
        for (const tab of survivors) {
          if (itemOf(tab) === tab && tab !== replacement) detachedPane(tab, node.parentId);
        }
      } else {
        for (const tab of survivors) {
          if (itemOf(tab) === tab) detachedPane(tab, node.parentId);
        }
      }
    }

    for (const item of items) {
      if (!isSplit(item)) continue;
      const old = nodes.get(item);
      const candidates = memberTabs(item).map(tab => nodes.get(tab)).filter(Boolean);
      const node = ensure(item);
      if (candidates.length) {
        const owners = old || node.persisted ? [node, ...candidates] : candidates;
        const ids = new Set(owners.map(candidate => candidate.id));
        const byId = new Map([...nodes.values()].map(candidate => [candidate.id, candidate]));
        const roots = owners.filter(candidate => {
          const seen = new Set();
          for (let parent = byId.get(candidate.parentId); parent && !seen.has(parent);
               parent = byId.get(parent.parentId)) {
            if (ids.has(parent.id)) return false;
            seen.add(parent);
          }
          return true;
        });
        // Combining a parent and a deeper descendant must keep the ancestor's
        // role even when the descendant was the first/focused split pane.
        const lead = (old || node.persisted) && roots.includes(node) ? node :
          roots.find(candidate => candidate.parentId || candidate.children.length || candidate.collapsed) ||
          roots[0] || owners[0];
        if (!old && !node.persisted) {
          node.id = lead.id;
        }
        node.parentId = lead.parentId;
        node.collapsed = lead.collapsed;
        const seen = new Set();
        while (ids.has(node.parentId) && !seen.has(node.parentId)) {
          seen.add(node.parentId);
          node.parentId = candidates.find(candidate => candidate.id === node.parentId)?.parentId || "";
        }
        if (seen.has(node.parentId)) node.parentId = "";
        for (const candidate of candidates) {
          clearUI(candidate.tab);
          nodes.delete(candidate.tab);
          pendingMoves.delete(candidate);
          redirect(candidate, node);
        }
        save(node);
        changed.add(node);
      }
      const next = memberTabs(item);
      if (next.length !== node.members.length ||
          next.some((tab, index) => tab !== node.members[index])) {
        if (node.persisted) save(node);
        changed.add(node);
      }
      node.members = next;
    }
    for (const [item, node] of nodes) {
      if (!live.has(item)) {
        clearUI(item);
        nodes.delete(item);
        pendingMoves.delete(node);
      }
    }
    if (changed.size) {
      // Retain the old scope links until native moves have carried descendants.
      const byId = new Map([...nodes.values()].map(node => [node.id, node]));
      for (const node of nodes.values()) { node.parent = null; node.children = []; }
      for (const node of nodes.values()) {
        const parent = byId.get(node.parentId);
        const seen = new Set([node.id]);
        let cyclic = false;
        for (let ancestor = parent; ancestor; ancestor = byId.get(ancestor.parentId)) {
          if (seen.has(ancestor.id)) { cyclic = true; break; }
          seen.add(ancestor.id);
        }
        if (cyclic) {
          node.parentId = "";
          save(node);
        } else if (parent) {
          node.parent = parent;
          parent.children.push(node);
        }
      }
    }
    return changed;
  }

  function descendants(node) {
    const result = [];
    const visit = parent => {
      for (const child of parent.children) {
        result.push(child);
        visit(child);
      }
    };
    visit(node);
    return result;
  }

  function depth(node) {
    let count = 0;
    for (let parent = node?.parent; parent; parent = parent.parent) count++;
    return count;
  }

  function clearUI(tab) {
    for (const attribute of ["uc-tree-node", "uc-tree-parent", "uc-tree-hidden", "uc-tree-collapsed"]) {
      tab.removeAttribute(attribute);
    }
    tab.style.removeProperty("--uc-tree-depth");
    tab.querySelector(isSplit(tab) ? ":scope > .uc-tree-split-twisty" : ".uc-tree-twisty")?.remove();
  }

  // Unsupported native groups and split membership win over the tree.
  function release(node, closing = false) {
    if (!node) return;
    const parent = node.parent && eligible(node.parent.tab) ? node.parent : null;
    for (const child of nodes.values()) {
      if (child.parentId !== node.id || child.tab.closing) continue;
      child.parentId = parent && sameScope(parent.tab, child.tab) ? parent.id : "";
      child.parent = null;
      save(child);
    }
    if (!closing) {
      const changed = !!node.parentId || node.collapsed;
      node.parentId = "";
      node.parent = null;
      node.collapsed = false;
      if (changed) save(node);
    }
  }

  function followMovedBranches() {
    if (!enabled()) {
      pendingMoves.clear();
      return;
    }
    // Native folder/Space moves can update membership after TabMove. Compare
    // their final scope with the last reconciliation before rebuilding links.
    for (const node of nodes.values()) {
      if (node.space && workspace(node.tab) &&
          (node.space !== workspace(node.tab) || node.group !== groupOf(node.tab) ||
            node.pinned !== node.tab.pinned)) {
        pendingMoves.add(node);
      }
    }
    const moved = new Set([...pendingMoves].filter(node =>
      nodes.get(node.tab) === node && eligible(node.tab) && node.tab.ownerDocument === document));
    pendingMoves.clear();
    // Native multi-tab moves emit one event per tab. A selected descendant
    // belongs to its moved ancestor's branch, not to a second independent move.
    const roots = [...moved].filter(node => {
      for (let parent = node.parent; parent; parent = parent.parent) {
        if (moved.has(parent) && sameScope(parent.tab, node.tab)) return false;
      }
      return true;
    });
    for (const node of roots) {
      const space = workspace(node.tab);
      const branch = [];
      const collect = child => {
        if (!eligible(child.tab) || child.tab.ownerDocument !== document) return;
        // Respect independent folder/section/Space moves in the same batch.
        if (child !== node && moved.has(child) && !sameScope(child.tab, node.tab)) return;
        branch.push(child);
        child.children.forEach(collect);
      };
      collect(node);
      moving++;
      try {
        for (const child of branch.slice(1)) {
          if (child.tab.pinned !== node.tab.pinned) {
            gBrowser[node.tab.pinned ? "pinTab" : "unpinTab"](child.tab);
          }
        }
        if (gZenWorkspaces.workspaceElement(space) && branch.some(child =>
            workspace(child.tab) !== space || child.tab.closest("zen-workspace")?.id !== space)) {
          // Already-contained tabs are skipped by the native operation, so
          // moving a folder wrapper never extracts its children.
          gZenWorkspaces.moveTabsToWorkspace(branch.map(child => child.tab), space);
          gZenWorkspaces.updateTabsContainers();
        }
        const followers = branch.slice(1).filter(child => workspace(child.tab) === space);
        let previous = node.tab;
        const inOrder = followers.every(child => {
          const adjacent = previous.nextElementSibling === child.tab;
          previous = child.tab;
          return adjacent;
        });
        if (followers.length && !inOrder) {
          gBrowser.moveTabsAfter(followers.map(child => child.tab), node.tab);
        }
        // Reordering detaches only the branch root. Its descendants, saved
        // identities, and collapse flags all stay intact.
        if (node.parent) node.parent.children = node.parent.children.filter(child => child !== node);
        node.parent = null;
        if (node.parentId) {
          node.parentId = "";
          save(node);
        }
        for (const child of branch) rememberScope(child);
      } finally {
        moving--;
      }
    }
  }

  function render() {
    const active = enabled();
    updateShortcutKeys();
    const indent = Math.max(8, Math.min(28,
      Services.prefs.getIntPref(PREFIX + "indent", 14)));
    document.documentElement.style.setProperty("--uc-tree-indent", `${indent}px`);
    for (const node of nodes.values()) {
      const tab = node.tab;
      if (!active || !eligible(tab) || (!node.parent && !node.children.length)) {
        clearUI(tab);
        continue;
      }
      let hidden = false;
      for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
        hidden ||= ancestor.collapsed;
      }
      tab.setAttribute("uc-tree-node", "true");
      tab.toggleAttribute("uc-tree-parent", node.children.length > 0);
      tab.toggleAttribute("uc-tree-hidden", hidden);
      tab.toggleAttribute("uc-tree-collapsed", node.collapsed);
      tab.style.setProperty("--uc-tree-depth", String(depth(node)));
      let button = tab.querySelector(isSplit(tab) ? ":scope > .uc-tree-split-twisty" : ".uc-tree-twisty");
      if (!node.children.length) {
        button?.remove();
        continue;
      }
      if (!button) {
        const content = isSplit(tab) ? tab : tab.querySelector(".tab-content");
        if (!content) continue;
        button = document.createElementNS("http://www.w3.org/1999/xhtml", "button");
        button.className = "uc-tree-twisty";
        if (isSplit(tab)) button.classList.add("uc-tree-split-twisty");
        button.type = "button";
        button.addEventListener("mousedown", event => {
          if (event.button === 0) {
            event.preventDefault();
            event.stopPropagation();
          }
        });
        button.addEventListener("click", event => {
          event.preventDefault();
          event.stopPropagation();
          toggleCollapse(tab);
        });
        if (isSplit(tab)) {
          // Bypass tab-group's redirected append method. Native pane membership
          // and its flex container must contain only the browser's own elements.
          Node.prototype.insertBefore.call(tab, button, tab.groupContainer);
        } else content.prepend(button);
      }
      button.textContent = node.collapsed ? "▸" : "▾";
      button.setAttribute("aria-expanded", String(!node.collapsed));
      button.setAttribute("aria-label", `${node.collapsed ? "Expand" : "Collapse"} child tabs`);
      button.title = `${node.collapsed ? "Expand" : "Collapse"} ${descendants(node).length} child tabs`;
    }
  }

  // A cooperating mod can move complete branches synchronously without
  // intermediate native TabMove events detaching individual descendants.
  function moveBranches(tabs, callback) {
    if (typeof callback !== "function") throw new TypeError("A synchronous move is required.");
    if (!enabled() || transferring) return callback();
    syncItems();
    followMovedBranches();
    const members = new Set(tabs.map(tab => nodes.get(itemOf(tab))).filter(node => node && eligible(node.tab)));
    const roots = [...members].filter(node => !members.has(node.parent));
    let completed = false;
    moving++;
    try {
      const result = callback();
      completed = result !== false;
      return result;
    } finally {
      moving--;
      for (const node of members) {
        pendingMoves.delete(node);
        rememberScope(node);
      }
      if (completed) {
        for (const root of roots) {
          if (root.parent) root.parent.children = root.parent.children.filter(node => node !== root);
          root.parent = null;
          root.parentId = "";
          save(root);
        }
      }
      reconcile();
    }
  }

  function captureTransfer(tabs) {
    if (!enabled()) return [];
    reconcile();
    return [...new Set(tabs.map(itemOf))].map(item => nodes.get(item))
      .filter(node => node && eligible(node.tab)).map(node => ({
        item: node.tab, id: node.id, parentId: node.parentId, collapsed: node.collapsed,
      }));
  }

  function withTransfer(callback) {
    transferring++;
    moving++;
    try { return callback(); }
    finally {
      moving--;
      transferring--;
      if (!transferring && !destroyed) reconcile();
    }
  }

  function restoreTransfer(records, replacements, detachRoots = true) {
    if (!enabled()) return;
    const imported = records.filter(record => eligible(replacements.get(record.item)));
    const items = new Set(imported.map(record => replacements.get(record.item)));
    const ids = new Map();
    for (const record of imported) {
      const collision = [...nodes.values()].some(node =>
        node.tab.isConnected && !node.tab.closing &&
        !items.has(node.tab) && node.id === record.id);
      ids.set(record.id, collision ? Services.uuid.generateUUID().toString() : record.id);
    }
    for (const record of imported) {
      const item = replacements.get(record.item);
      const node = ensure(item);
      Object.assign(node, {
        id: ids.get(record.id),
        parentId: ids.get(record.parentId) || (detachRoots ? "" : record.parentId),
        collapsed: record.collapsed, members: memberTabs(item),
      });
      pendingMoves.delete(node);
      for (const pane of memberTabs(item)) pendingParents.delete(pane);
      rememberScope(node);
      save(node);
    }
  }

  function reconcile() {
    if (transferring) return;
    const started = performance.now();
    const changed = syncItems();
    followMovedBranches();
    const tabs = allItems();
    const live = new Set(tabs);
    for (const [tab] of nodes) {
      if (!live.has(tab)) nodes.delete(tab);
    }
    const byId = new Map();
    for (const tab of tabs) ensure(tab);
    // Existing nodes win identity collisions even if a newly duplicated tab
    // was inserted before the original in the sidebar.
    for (const node of nodes.values()) {
      if (byId.has(node.id)) {
        // Duplicate-tab can copy session data; it must not steal an identity.
        node.id = Services.uuid.generateUUID().toString();
        node.parentId = "";
        node.collapsed = false;
        save(node);
      }
      byId.set(node.id, node);
    }
    for (const node of nodes.values()) {
      if (!eligible(node.tab)) release(node);
      node.children = [];
      node.parent = null;
      rememberScope(node);
    }
    for (const tab of tabs) {
      const node = nodes.get(tab);
      if (!eligible(node.tab) || !node.parentId) continue;
      const parent = byId.get(node.parentId);
      // Missing parents may still be restoring. Keep the saved id but render
      // the child at root until that parent arrives.
      if (!parent) continue;
      if (pendingContainers.has(tab.id) || pendingContainers.has(parent.tab.id)) continue;
      let valid = eligible(parent.tab) && sameScope(parent.tab, node.tab);
      const seen = new Set([node.id]);
      for (let ancestor = parent; valid && ancestor; ancestor = byId.get(ancestor.parentId)) {
        if (seen.has(ancestor.id)) valid = false;
        seen.add(ancestor.id);
      }
      if (!valid) {
        node.parentId = "";
        save(node);
        continue;
      }
      node.parent = parent;
      parent.children.push(node);
    }
    for (const [tab, parentTab] of pendingParents) {
      pendingParents.delete(tab);
      if (enabled()) nestOpenedTab(tab, parentTab, false);
    }
    if (enabled()) for (let node of changed) {
      if (nodes.get(node.tab) !== node || !eligible(node.tab)) continue;
      while (node.parent) node = node.parent;
      const branch = descendants(node);
      let previous = node.tab;
      const adjacent = branch.every(child => {
        const next = previous.nextElementSibling === child.tab;
        previous = child.tab;
        return next;
      });
      if (branch.length && !adjacent) {
        moving++;
        try { gBrowser.moveTabsAfter(branch.map(child => child.tab), node.tab); }
        finally { moving--; }
      }
    }
    revealSelected(false);
    render();
    api.reconciliations++;
    api.lastReconcileMs = performance.now() - started;
  }

  function schedule(delay = 30) {
    if (destroyed || timer) return;
    timer = setTimeout(() => {
      timer = 0;
      try { reconcile(); } catch (error) { report(error); }
    }, delay);
  }

  function nest(tab, parentTab, update = true) {
    syncItems();
    followMovedBranches();
    tab = itemOf(tab);
    parentTab = itemOf(parentTab);
    if (!enabled() || !eligible(tab) || !eligible(parentTab) ||
        tab === parentTab || !sameScope(tab, parentTab)) return false;
    const node = ensure(tab);
    const parent = ensure(parentTab);
    if (descendants(node).includes(parent) || depth(parent) + 1 > 8) return false;
    const branch = [node, ...descendants(node)];
    const targets = [parent, ...descendants(parent)].filter(n => !branch.includes(n));
    const anchor = targets.at(-1)?.tab || parentTab;
    moving++;
    try {
      gBrowser.moveTabsAfter(branch.map(n => n.tab), anchor);
    } finally {
      moving--;
    }
    if (node.parent) node.parent.children = node.parent.children.filter(n => n !== node);
    node.parentId = parent.id;
    node.parent = parent;
    parent.children.push(node);
    save(parent);
    save(node);
    if (update) {
      revealSelected(false);
      render();
    }
    return true;
  }

  function nestOpenedTab(tab, parentTab, update = true) {
    tab = itemOf(tab);
    parentTab = itemOf(parentTab);
    if (!eligible(tab) || !eligible(parentTab) || workspace(tab) !== workspace(parentTab)) return false;
    if (!sameScope(tab, parentTab)) {
      // New ordinary tabs may be placed outside their opener's group by Zen.
      // Adopt only those fresh, ungrouped tabs; respect an explicit destination.
      const group = groupOf(parentTab);
      if (!group || groupOf(tab) || tab.pinned) return false;
      moving++;
      try {
        group.addTabs([tab]);
        rememberScope(ensure(tab));
        pendingMoves.delete(nodes.get(tab));
      } finally {
        moving--;
      }
    }
    return nest(tab, parentTab, update);
  }

  function outdent(tab) {
    syncItems();
    followMovedBranches();
    tab = itemOf(tab);
    if (!enabled()) return false;
    const node = nodes.get(tab);
    const parent = node?.parent;
    if (!parent) return false;
    if (parent.parent) return nest(tab, parent.parent.tab);
    const branch = [node, ...descendants(node)];
    const anchor = [parent, ...descendants(parent)].filter(n => !branch.includes(n)).at(-1);
    moving++;
    try { gBrowser.moveTabsAfter(branch.map(n => n.tab), anchor.tab); }
    finally { moving--; }
    parent.children = parent.children.filter(n => n !== node);
    node.parentId = "";
    node.parent = null;
    save(node);
    render();
    return true;
  }

  function toggleCollapse(tab) {
    syncItems();
    followMovedBranches();
    tab = itemOf(tab);
    if (!enabled()) return;
    const node = nodes.get(tab);
    if (!node?.children.length) return;
    const collapse = !node.collapsed;
    if (collapse && descendants(node).some(n => n.tab === itemOf(gBrowser.selectedTab))) {
      gBrowser.selectedTab = selectedPane(tab);
    }
    node.collapsed = collapse;
    save(node);
    render();
  }

  function revealSelected(update = true) {
    if (!enabled()) return;
    const node = nodes.get(itemOf(gBrowser.selectedTab));
    let changed = false;
    for (let parent = node?.parent; parent; parent = parent.parent) {
      if (parent.collapsed) {
        parent.collapsed = false;
        save(parent);
        changed = true;
      }
    }
    if (changed && update) render();
  }

  function expandAll() {
    for (const node of nodes.values()) {
      if (node.collapsed && workspace(node.tab) === workspace(gBrowser.selectedTab)) {
        node.collapsed = false;
        save(node);
      }
    }
    render();
  }

  function listen(target, type, handler, options) {
    target.addEventListener(type, handler, options);
    cleanups.push(() => target.removeEventListener(type, handler, options));
  }

  function previousTreeItem(tab) {
    tab = itemOf(tab);
    const tabs = allItems();
    return tabs.slice(0, tabs.indexOf(tab)).reverse().find(previous =>
      eligible(previous) && sameScope(previous, tab));
  }

  function updateShortcutKeys() {
    const active = shortcutsEnabled() && eligible(gBrowser.selectedTab) &&
      !window.gZenGlanceManager?.getFocusedTab();
    for (const key of shortcutKeys) {
      key.setAttribute("disabled", String(!active));
    }
    for (const id of ["uc-tree-nest", "uc-tree-outdent"]) {
      const item = document.getElementById(id);
      if (shortcutsEnabled()) item?.setAttribute("key", id + "-key");
      else item?.removeAttribute("key");
    }
    if (!shortcutKeys.length) return;
    const updateContext = context => {
      if (!context) return;
      const global = context.currentWindowGlobal;
      if (global && shortcutContexts.get(global) !== active) {
        try {
          global.getActor("TreeTabsShortcut").sendAsyncMessage("TreeTabs:Context", {enabled: active});
          shortcutContexts.set(global, active);
        } catch {
          // A navigating frame may not have its actor yet; pageshow refreshes it.
        }
      }
      for (const child of context.children) updateContext(child);
    };
    updateContext(gBrowser.selectedBrowser?.browsingContext);
  }

  function canHandleShortcut(browser) {
    return api.status === "ready" && shortcutsEnabled() &&
      browser === gBrowser.selectedBrowser && eligible(gBrowser.selectedTab) &&
      !window.gZenGlanceManager?.getFocusedTab();
  }

  function handleShortcut(action, browser) {
    if (!canHandleShortcut(browser)) return false;
    const tab = gBrowser.selectedTab;
    try {
      if (action === "nest") return nest(tab, previousTreeItem(tab));
      if (action === "outdent") return outdent(tab);
    } catch (error) { report(error); }
    return false;
  }

  function installKeyboardShortcuts() {
    const { registerShortcutActors } = ChromeUtils.importESModule(
      "chrome://sine/content/tree-tabs-prototype/TreeTabsShortcutParent.sys.mjs");
    cleanups.push(registerShortcutActors(window));
    listen(window, "keydown", event => {
      if (!event.isTrusted || event.defaultPrevented || event.isComposing ||
          !event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey ||
          !["ArrowRight", "ArrowLeft"].includes(event.key) ||
          !canHandleShortcut(gBrowser.selectedBrowser)) return;
      const focused = document.commandDispatcher.focusedElement;
      if (gURLBar.focused || focused?.isContentEditable ||
          focused?.closest("input, textarea, textbox") ||
          event.composedPath().some(element => element.localName === "browser")) return;
      // Handle chrome focus before the native tab strip interprets an arrow.
      // Content focus goes through the actor, which can recognize page editors.
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat) {
        handleShortcut(event.key === "ArrowRight" ? "nest" : "outdent",
          gBrowser.selectedBrowser);
      }
    }, {capture: true});
    const keyset = document.createXULElement("keyset");
    keyset.id = "uc-tree-tabs-keys";
    for (const [id, keycode, action] of [
      ["uc-tree-nest", "VK_RIGHT", "nest"],
      ["uc-tree-outdent", "VK_LEFT", "outdent"],
    ]) {
      const key = document.createXULElement("key");
      key.id = id + "-key";
      key.setAttribute("keycode", keycode);
      key.setAttribute("modifiers", "alt,shift");
      // Non-reserved keys let page editors handle their selection shortcuts first.
      key.setAttribute("reserved", "false");
      key.setAttribute("oncommand", "void 0;");
      listen(key, "command", event => {
        if (!event.isTrusted || !shortcutsEnabled() ||
            event.sourceEvent?.repeat || event.sourceEvent?.isComposing) return;
        const focused = document.commandDispatcher.focusedElement;
        if (gURLBar.focused || focused?.isContentEditable ||
            focused?.closest("input, textarea, textbox")) return;
        handleShortcut(action, gBrowser.selectedBrowser);
      });
      shortcutKeys.push(key);
      keyset.append(key);
    }
    document.documentElement.append(keyset);
    cleanups.push(() => {
      keyset.remove();
      shortcutKeys.length = 0;
    });
    updateShortcutKeys();
  }

  function installGlancePromotion() {
    const manager = window.gZenGlanceManager;
    if (typeof manager?.fullyOpenGlance !== "function" ||
        typeof manager.getFocusedTab !== "function") return;
    const original = manager.fullyOpenGlance;
    const descriptor = Object.getOwnPropertyDescriptor(manager, "fullyOpenGlance");
    const autoNest = () => enabled() &&
      Services.prefs.getBoolPref(PREFIX + "auto-nest", true);
    const promote = async function (...args) {
      // Native promotion removes Glance's parent markers before its animation
      // finishes. Capture the actual source while the preview still owns them.
      const tab = this === manager && autoNest() && !args[0]?.forSplit
        ? manager.getFocusedTab(1) : null;
      const parent = tab?.hasAttribute("zen-glance-tab")
        ? manager.getFocusedTab(-1) : null;
      const result = await original.apply(this, args);
      // Split promotion has its own membership/layout; ordinary promotion can
      // join the tree only after the native browser move has completed.
      if (parent && autoNest() && eligible(tab) && eligible(parent) &&
          tab.ownerDocument === document && parent.ownerDocument === document) {
        try {
          pendingParents.delete(tab);
          nestOpenedTab(tab, parent);
        } catch (error) { report(error); }
      }
      return result;
    };
    manager.fullyOpenGlance = promote;
    cleanups.push(() => {
      if (manager.fullyOpenGlance !== promote) return;
      if (descriptor) Object.defineProperty(manager, "fullyOpenGlance", descriptor);
      else delete manager.fullyOpenGlance;
    });
  }

  function installSplitCreation() {
    const splitter = window.gZenViewSplitter;
    if (typeof splitter?.splitTabs !== "function") return;
    const original = splitter.splitTabs;
    const descriptor = Object.getOwnPropertyDescriptor(splitter, "splitTabs");
    const split = function (...args) {
      if (this !== splitter || !enabled() || splitter._sessionRestoring) {
        return original.apply(this, args);
      }
      const input = args[0] || [];
      const source = itemOf(input[0]);
      const folder = source && groupOf(source);
      const next = source?.nextElementSibling;
      const existing = input.some(tab => isSplit(itemOf(tab)));
      moving++;
      try {
        const result = original.apply(this, args);
        const group = result?.tabs?.length ? itemOf(result.tabs[0]) : null;
        // Zen hoists new splits out of ordinary tab groups. Restore the native
        // wrapper to its source slot before the empty-folder observer runs.
        if (!existing && isSplit(group) && folder?.isConnected &&
            !folder.isLiveFolder && !isSplit(folder) && groupOf(group) !== folder &&
            memberTabs(group).some(tab => input.includes(tab))) {
          folder.addTabs([group]);
          if (next?.isConnected && next.parentElement === folder.groupContainer &&
              next !== group) gBrowser.moveTabBefore(group, next);
        }
        return result;
      } finally {
        moving--;
        if (!moving) {
          try { reconcile(); } catch (error) { report(error); }
        }
      }
    };
    splitter.splitTabs = split;
    cleanups.push(() => {
      if (splitter.splitTabs !== split) return;
      if (descriptor) Object.defineProperty(splitter, "splitTabs", descriptor);
      else delete splitter.splitTabs;
    });
  }

  function restoreSplitContainers(final = false) {
    if (!enabled()) return;
    for (const [id, saved] of pendingContainers) {
      const group = document.getElementById(id);
      const folder = document.getElementById(saved.id);
      if (!group || !folder) {
        if (final) pendingContainers.delete(id);
        continue;
      }
      let valid = isSplit(group) && gBrowser.isTabGroup(folder) &&
        gBrowser.tabContainer.contains(folder) && !group.contains(folder) &&
        group.pinned === folder.pinned;
      for (let ancestor = folder; ancestor; ancestor = groupOf(ancestor)) {
        if (ancestor.isLiveFolder || isSplit(ancestor)) valid = false;
      }
      if (!valid) { pendingContainers.delete(id); continue; }
      moving++;
      try {
        if (groupOf(group) !== folder) folder.addTabs([group]);
        const following = document.getElementById(saved.before);
        const siblings = [...folder.groupContainer.children].filter(item =>
          item !== group && (gBrowser.isTab(item) || gBrowser.isTabGroup(item)));
        const anchor = following?.parentElement === folder.groupContainer
          ? following : siblings[saved.index];
        if (anchor && anchor !== group) gBrowser.moveTabBefore(group, anchor);
        pendingContainers.delete(id);
      } finally {
        moving--;
      }
    }
  }

  function installSplitPersistence() {
    if (splitPersistenceInstalled) return;
    const splitter = window.gZenViewSplitter;
    if (typeof splitter?.storeDataForSessionStore !== "function" ||
        typeof splitter.restoreDataFromSessionStore !== "function") return;
    splitPersistenceInstalled = true;
    const supported = () => enabled() &&
      !PrivateBrowsingUtils.isWindowPrivate(window) && !window._littleZenInfo;
    for (const method of ["storeDataForSessionStore", "restoreDataFromSessionStore"]) {
      const original = splitter[method];
      const descriptor = Object.getOwnPropertyDescriptor(splitter, method);
      const wrapper = function (...args) {
        if (this !== splitter || !supported()) return original.apply(this, args);
        if (method === "storeDataForSessionStore") {
          return original.apply(this, args).map(data => {
            const group = document.getElementById(data.groupId);
            const folder = group && groupOf(group);
            if (!folder || isSplit(folder) || folder.isLiveFolder) return data;
            const siblings = [...folder.groupContainer.children].filter(item =>
              gBrowser.isTab(item) || gBrowser.isTabGroup(item));
            const index = siblings.indexOf(group);
            // Zen and ATG serialize ordinary groups flat. Keep only the split's
            // own container slot alongside its native layout, without changing it.
            return { ...data, ucTreeContainer: {
              id: folder.id, before: siblings[index + 1]?.id || "", index,
            } };
          });
        }
        for (const data of args[0] || []) {
          const saved = data.ucTreeContainer;
          if (typeof saved?.id === "string" && saved.id.length < 100 &&
              Number.isInteger(saved.index) && saved.index >= 0) {
            pendingContainers.set(data.groupId, saved);
          }
        }
        const result = original.apply(this, args);
        try {
          restoreSplitContainers(api.status === "ready");
          if (api.status === "ready") reconcile();
        } catch (error) { report(error); }
        return result;
      };
      splitter[method] = wrapper;
      cleanups.push(() => {
        if (splitter[method] !== wrapper) return;
        if (descriptor) Object.defineProperty(splitter, method, descriptor);
        else delete splitter[method];
      });
    }
  }

  function installMenu() {
    const parentMenu = document.getElementById("tabContextMenu");
    if (!parentMenu) return;
    menu = document.createXULElement("menu");
    menu.id = "uc-tree-tabs-menu";
    menu.setAttribute("label", "Tree tabs");
    const popup = document.createXULElement("menupopup");
    menu.append(popup);
    parentMenu.append(menu);
    const context = () => itemOf(window.TabContextMenu?.contextTab);
    const item = (id, label, action) => {
      const element = document.createXULElement("menuitem");
      element.id = id;
      element.setAttribute("label", label);
      element.addEventListener("command", () => {
        try { action(context()); } catch (error) { report(error); }
      });
      popup.append(element);
      return element;
    };
    const nestItem = item("uc-tree-nest", "Nest under previous tab",
      tab => nest(tab, previousTreeItem(tab)));
    const outdentItem = item("uc-tree-outdent", "Move out one level", outdent);
    const collapseItem = item("uc-tree-collapse", "Collapse child tabs", toggleCollapse);
    item("uc-tree-expand-all", "Expand all branches in this Space", expandAll);
    listen(parentMenu, "popupshowing", event => {
      if (event.target !== parentMenu) return;
      const tab = context();
      const node = nodes.get(tab);
      menu.hidden = !enabled() || !eligible(tab);
      nestItem.disabled = !previousTreeItem(tab);
      outdentItem.disabled = !node?.parent;
      collapseItem.disabled = !node?.children.length;
      collapseItem.setAttribute("label", node?.collapsed ? "Expand child tabs" : "Collapse child tabs");
    });
    cleanups.push(() => menu.remove());
  }

  async function install() {
    // Session restoration happens before Zen's startup promise resolves.
    installSplitPersistence();
    if (!window.gBrowserInit?.delayedStartupFinished) {
      await new Promise(resolve => {
        let waiting = true;
        const stop = () => {
          if (!waiting) return;
          waiting = false;
          Services.obs.removeObserver(started, "browser-delayed-startup-finished");
          resolve();
        };
        const started = subject => {
          if (subject === window) stop();
        };
        Services.obs.addObserver(started, "browser-delayed-startup-finished");
        cleanups.push(stop);
      });
    }
    if (destroyed) return;
    await gZenStartup.promiseInitialized;
    if (destroyed) return;
    if (PrivateBrowsingUtils.isWindowPrivate(window) || window._littleZenInfo) {
      api.status = "outside-prototype-scope";
      return;
    }
    installSplitPersistence();
    restoreSplitContainers(true);
    const style = document.createElementNS("http://www.w3.org/1999/xhtml", "link");
    style.rel = "stylesheet";
    style.href = "chrome://sine/content/tree-tabs-prototype/tree-tabs.css?v=0.3.1";
    document.documentElement.append(style);
    cleanups.push(() => style.remove());

    listen(window, "TabOpen", event => {
      const tab = event.target;
      if (enabled() && !transferring && !event.detail?.adoptedTab && !event.detail?.fromExternal &&
          Services.prefs.getBoolPref(PREFIX + "auto-nest", true) && tab.openerTab) {
        pendingParents.set(tab, tab.openerTab);
      }
      schedule(80);
    });
    listen(window, "TabClose", event => {
      if (transferring) { schedule(); return; }
      const item = itemOf(event.target);
      const node = nodes.get(item);
      if (!isSplit(item)) {
        release(node, true);
        pendingMoves.delete(node);
        nodes.delete(item);
      }
      pendingParents.delete(event.target);
      schedule();
    });
    listen(window, "TabMove", event => {
      const node = nodes.get(itemOf(event.target));
      if (!moving && enabled() && node) pendingMoves.add(node);
      if (!moving) schedule();
    });
    listen(window, "TabSelect", () => {
      const item = itemOf(gBrowser.selectedTab);
      if (isSplit(item)) activePanes.set(item, gBrowser.selectedTab);
      revealSelected();
      updateShortcutKeys();
    });
    for (const type of ["TabPinned", "TabUnpinned", "TabGrouped", "TabUngrouped",
      "TabGroupMoved", "TabGroupCollapse", "TabGroupExpand", "SSWindowStateReady",
      "ZenSplitViewTabsSplit", "ZenTabRemovedFromSplit", "TabGroupRemoved"]) {
      listen(window, type, () => schedule());
    }
    listen(window, "SSTabRestored", event => {
      if (transferring) { schedule(); return; }
      const node = ensure(event.target, true);
      rememberScope(node);
      pendingMoves.delete(node);
      pendingParents.delete(event.target);
      schedule();
    });
    const observer = new MutationObserver(() => schedule());
    observer.observe(gBrowser.tabContainer, {
      subtree: true, attributes: true,
      attributeFilter: ["zen-workspace-id", "zen-glance-tab", "split-view",
        "split-view-group", "zen-essential", "pinned"],
    });
    cleanups.push(() => observer.disconnect());
    const prefObserver = { observe: () => {
      updateShortcutKeys();
      schedule();
    } };
    Services.prefs.addObserver(PREFIX, prefObserver);
    cleanups.push(() => Services.prefs.removeObserver(PREFIX, prefObserver));
    installGlancePromotion();
    installSplitCreation();
    installKeyboardShortcuts();
    installMenu();
    reconcile();
    api.status = "ready";
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    clearTimeout(timer);
    for (const undo of cleanups.splice(0).reverse()) {
      try { undo(); } catch (error) { report(error); }
    }
    for (const tab of nodes.keys()) clearUI(tab);
    document.documentElement.style.removeProperty("--uc-tree-indent");
    nodes.clear();
    pendingParents.clear();
    pendingMoves.clear();
    pendingContainers.clear();
    if (window.TreeTabs === api) delete window.TreeTabs;
  }

  const api = window.TreeTabs = {
    version: "0.3.1", status: "starting", reconciliations: 0, lastReconcileMs: 0,
    supportsFolderTrees: true,
    supportsGroupTrees: true,
    supportsSplitTrees: true,
    supportsWindowTransfers: true,
    nest, outdent, toggleCollapse, expandAll, destroy,
    canHandleShortcut, handleShortcut, moveBranches,
    captureTransfer, withTransfer, restoreTransfer,
    itemOf,
    parentOf: tab => nodes.get(itemOf(tab))?.parent?.tab || null,
    depthOf: tab => depth(nodes.get(itemOf(tab))),
    snapshot: () => [...nodes.values()].filter(n => eligible(n.tab)).map(n => ({
      tab: n.tab.id, id: n.id, parent: n.parent?.id || "", collapsed: n.collapsed,
      depth: depth(n), hidden: n.tab.hasAttribute("uc-tree-hidden"),
      children: n.children.length, workspace: workspace(n.tab),
      folder: groupOf(n.tab)?.id || "", pinned: n.tab.pinned,
      kind: isSplit(n.tab) ? "split" : "tab",
      members: memberTabs(n.tab).map(tab => tab.id),
    })),
  };
  window.addUnloadListener?.(destroy);
  listen(window, "unload", destroy, { once: true });
  install().catch(error => {
    api.status = "error";
    report(error);
  });
})();
