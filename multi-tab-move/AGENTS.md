# Multi Tab Move agent guide

## Current status

- Version 0.3.0: Shift + left-click toggles individual sidebar rows.
  Native custom-flavor dragging also moves selections between same-profile
  windows, preserving trees, native split layouts, containers and live pages.
  `MultiTabTransfer.sys.mjs` owns adoption and rollback; Tree Tabs 0.3.1 owns
  transfer metadata. See VERIFICATION.md for current validation and limits.
- Move entire selected Tree Tabs branches, native split sessions, and selected
  folder/group headers. Same-window moves reuse browser, tab, group and layout
  objects; native window adoption retains documents with new chrome elements.
- Same-window ordering, cross-window adoption, folder transfers and Space moves. Space moves preserve
  pins; explicit folder/section drops can change the pin state of ordinary tabs
  and complete native split groups.
- Integrates with Tree Tabs 0.3.0's `moveBranches` transaction.
  Require its `supportsSplitTrees` capability before a selection action when
  Tree Tabs is present and enabled; older controllers cannot retain split branches.
  A pane's selected unit is the native split wrapper, which can own tree
  descendants. Resolve anchor ancestry and the last descendant through that
  same canonical unit; use the visible split row for pointer destinations.
- The middle of a native folder or ordinary group header is an inside-container
  destination, including empty or collapsed containers. Header edges reorder the
  container itself. Child row targets stay in that immediate folder/group but
  outside any unrelated tree branch. Read destination pin state instead of
  treating every group as a pinned folder. Split/Live Folder ancestors are
  never destinations.
- The selection menu can close the entire selection or create a named Space
  containing it. Close uses native beforeunload preflight and bulk removal;
  cancelling keeps all tabs. New Spaces are created inactive, then populated
  through the existing move transaction before being activated.
- macOS Zen 1.24.1b: 148 integration checks and 61 folder checks passed,
  including trusted WebDriver pointer dragging and native menu/dialog actions.
  Four sleeping-child checks, a real folder/tree/split restart comparison,
  the existing tree/Glance suites, 114 split-close checks and 11 installer tests
  also passed.
  See [VERIFICATION.md](VERIFICATION.md) for the split-shortcut test limitation.
- Version 0.1.3 also passed 26 ordinary-group checks both without companion
  mods and with Advanced Tab Groups 3.10.0. Header drops, child-row placement,
  pin state, sleeping children and complete split wrappers stay intact.
  ATG-backed restart and reload preservation were checked separately; do not
  make Tree Tabs responsible for ATG's group-wrapper persistence.
- Windows desktop input and physical mouse input remain unverified.
- Version 0.3.0 on Zen 1.25.1b passed 98 cross-window checks, 148 existing
  selection checks, tree core/branch/Glance/keyboard suites and 114 split-close
  checks. A transferred native folder, tree and three-pane split survived a real
  disposable-profile restart. Shared native counterparts, rejected extra
  destination children and adoption/placement rollback were checked.
  The split-extension suite stops after 23 checks at the fourth-pane keyword
  test with both the old and new Tree/Multi controllers on this build.
- Version 0.2.0 passed 118 split-tree checks, including selected split branches,
  nested split sessions, actual WebDriver pointer moves, sleeping children,
  folder/Space moves and reload. The 148 existing selection checks and all
  tree/Glance/keyword/split regressions passed. Split-tree restart passed with
  and without ATG. See [VERIFICATION.md](VERIFICATION.md) for exact coverage.

## Constraints

- Never use native `multiselected` as this mod's selection state. That would also
  change Close Tab semantics and let native drag packing reorder branches.
- Only the explicit Close selected tabs command closes this mod's selection.
  Use `runBeforeUnloadForTabs` before `removeTabs` with `skipPermitUnload`,
  native menu metrics and `closeWindowWithLastTab: false`. Never bypass the
  preflight or turn ordinary close controls into selection-wide close actions.
- After prompts or asynchronous preparation, recheck the owning instance,
  selection, source Space and Tree Tabs readiness. A disabled/unloaded instance
  or a changed selection must not complete a delayed close/move. Ignore duplicate
  close/create commands while an action is pending.
- Name cancellation/blank names must not create a Space. Keep the source
  container and existing tab/browser identities. A failed move may delete only
  its own unused, empty Space; never remove a Space that acquired tabs/folders.
- A selected-row drag owns only its private native DataTransfer flavors. Carry
  a live chrome node and per-drag token; verify that the source is a registered
  browser window before consulting its controller, then verify the unchanged
  selection. Never set Firefox's native tab flavor or native `multiselected`.
  Native drag sessions survive leaving/blurring the source window. Escape,
  disable, reload and dragend clear indicators in every visited window.
  Keep the pointer mouseup fallback for gestures without a native drag session.
  Hit-test the destination rather than a captured source target.
- Do not clone/reopen URLs. Same-window moves reuse split sessions. Cross-window
  moves use native `adoptTab`, destination group/folder APIs and native layout
  restoration with remapped pane IDs. Split tree
  membership belongs to Tree Tabs; Multi Tab Move carries its existing wrapper
  and follows that controller's parent API. The earlier experiment hid split
  rows, so always verify rendered rows and panes alongside state assertions.
- Selection is explicit; the focused tab is not implicitly added. Tree
  descendants and all panes of a selected split must move with their owner.
- Native folder wrappers move intact when their header is selected. Ordinary
  child branches can move independently; never insert a selection into an unrelated
  tree branch as a side effect of dropping next to one of its children.
- Never allow a folder to move into itself/its descendants or a Live Folder,
  or bypass Zen's native folder-depth limit.
  Restore native pin state as well as DOM position and Space attributes during
  rollback. Do not convert a non-split group wrapper between pinned sections.
- Use native move/adoption APIs. Preserve documents, collapsed state, order,
  split layout and focus. Cross-window adoption creates native chrome objects.
  Suppress intermediate Tree reconciliation/TabClose promotion in both windows;
  restore internal relationships and detach only roots whose parent stayed behind.
  Preserve every custom SessionStore value: native pending-tab adoption can
  discard extData. Initialize a missing native tab ID before split restoration,
  since native TabOpen ID assignment may be queued.
- Preflight both windows, Tree capability, selection, target and unfinished splits.
  Shared native counterparts must be reordered without removing their originals.
  Reject a partial shared selection, additional destination tree children outside
  that selection, or content owned by a third synced window.
  Never disable native window sync or transfer private/profile boundaries.
- If adoption/placement fails, adopt transferred documents back and restore source
  containers, splits, tree state, custom values and selection. Keep a source
  fallback page if transferring its selected/last page; never close a live page
  whose rollback fails. Do not touch session history to implement the move.
- Keep Space changes synchronous inside the tree transaction. A later Space
  activation may be asynchronous, but must not run late UI edits after unload.
- Exact trusted Shift-left-click only; page content, embedded controls,
  middle-click, accelerator-click and ordinary native drag remain native.
- Track all listeners, styles, timers and UI; clean up on disable/hot reload.
  No polling, actors, app-bundle edits or remote debugging in daily profiles.
- Install only this mod and its needed Tree Tabs update, with private backups
  and checks that unrelated profile state remains intact.

## Validation

- `node --check multi-tab-move/multi-tab-move.uc.js`
- `node --check multi-tab-move/MultiTabTransfer.sys.mjs`
- `python3 multi-tab-move/tests/integration.py --profile ... --port ... --report ... --native-drag`
- `python3 multi-tab-move/tests/cross_windows.py --profile ... --port ... --report ...`
  requires `multi-window-test-profile`. `tests/native_drag.py` exercises genuine
  dragstart with a native test session, followed by trusted Gecko drag dispatch.
  Provide both screen and client coordinates; omitting screen coordinates
  misroutes cross-window hit-testing. This is not a physical OS drag test.
- `python3 multi-tab-move/tests/window_restore.py --profile ... --port ... --expected ... --report ... --prepare`
  prepares transferred state. Quit/restart only that disposable profile and
  rerun without `--prepare` to compare tree, folder, order, focus and split layout.
- Tree Tabs integration, branch moves, Glance promotion and keyboard suites.
- Split extension/closure regression suites if moving changes split behavior.
- Installer tests: `python3 -m unittest discover -s tests -v`
- Cover trusted Shift-click, deselection, source focus, inactive sleeping tabs,
  actual drag gestures, mixed tree/split ordering, collapsed descendants,
  multi-pane splits, Space moves, repeated moves, cancellation, hot reload,
  rollback, unchanged document IDs/drafts/request counts and visible split rows.
- Exercise real context-menu commands and native naming/beforeunload dialogs,
  cancellation/acceptance, unrelated tabs, failed Space creation cleanup,
  active split focus, and unload while awaiting close permission.
- Report separately whether a drop was synthesized or driven by real pointer
  input. Passing DOM tests alone does not prove drag interaction works.

## Potential future direction

- Optional contiguous range selection as an alternative gesture.
- Keyboard commands for moving the selected block.
- Mixed shared/window-only selections across native synced windows.
- Transfers when a third synced window owns the live page, using native ownership
  handoff without closing the owning document.
- Physical Windows input validation and accessibility announcements.
