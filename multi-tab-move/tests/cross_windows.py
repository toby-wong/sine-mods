"""Cross-window adoption and drag checks in a disposable Zen profile."""

import argparse
from collections import Counter
from contextlib import suppress
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import sys
import threading
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "tree-tabs-prototype/tests"))
from runtime import Marionette
from native_drag import NativeDrag


REQUESTS = Counter()
PAGE = b"""<!doctype html><meta charset=utf-8><title>Window move fixture</title>
<h1>Window move fixture</h1><input id=draft><button id=focus>Focus page</button>
<script>
window.marker=crypto.randomUUID();
document.querySelector('input').value='Unsaved draft '+location.pathname;
history.replaceState({draft:marker},'');
window.onbeforeunload=e=>{e.preventDefault();e.returnValue='';};
</script>"""


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        REQUESTS[self.path] += 1
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(PAGE)))
        self.end_headers()
        with suppress(BrokenPipeError, ConnectionResetError):
            self.wfile.write(PAGE)

    def log_message(self, *_):
        pass


class Server(ThreadingHTTPServer):
    request_queue_size = 128
    daemon_threads = True


SETUP = """
const target = window.mw.target;
for (const win of [window, target]) {
  win.MultiTabMove.clear();
  const keep = win.gBrowser.addTrustedTab(arguments[0]+"/"+arguments[1]+"/keep-"+
    (win===window?"source":"target"), {inBackground:false,skipRoute:true});
  for (const tab of [...win.gZenWorkspaces.allStoredTabs]) {
    if (tab !== keep && !tab.hasAttribute("zen-empty-tab"))
      win.gBrowser.removeTab(tab,{animate:false,skipPermitUnload:true,closeWindowWithLastTab:false});
  }
  win.mwKeep = keep;
  win.gURLBar.view.close();
  win.gURLBar.blur();
}
const names = ["root","child","grandchild","a","b","c","splitChild","tail"];
mw.names = names;
mw.tabs = names.map(name => {
  const tab = gBrowser.addTrustedTab(arguments[0]+"/"+arguments[1]+"/"+name,
    {inBackground:true,skipRoute:true,...(name==="child"?{userContextId:1}:{})});
  SessionStore.setCustomTabValue(tab,"multi-window-test-id",name);
  return tab;
});
Object.assign(mw,Object.fromEntries(names.map((name,i)=>[name,mw.tabs[i]])));
mw.byName = (win,name) => [...win.gZenWorkspaces.allStoredTabs].find(tab =>
  win.SessionStore.getCustomTabValue(tab,"multi-window-test-id")===name);
mw.nodes = win => Object.fromEntries(mw.names.map(name=>[name,mw.byName(win,name)]));
mw.state = win => {
  const tabs=mw.nodes(win);
  return Object.fromEntries(Object.entries(tabs).filter(([,t])=>t).map(([name,t])=>[name,{
    document:t.hasAttribute("pending")?null:t.linkedBrowser.browsingContext.currentWindowGlobal?.innerWindowId,
    context:t.hasAttribute("pending")?null:t.linkedBrowser.browsingContext.id,
    pending:t.hasAttribute("pending"),pinned:t.pinned,container:t.userContextId,
    parent:win.TreeTabs.parentOf(t)?.id||"",
    node:win.TreeTabs.snapshot().find(n=>n.members.includes(t.id)),
  }]));
};
gBrowser.selectedTab=mwKeep;
mw.target.gBrowser.selectedTab=mw.target.mwKeep;
"""


def run(args):
    report = {"checks": {}, "nativeDrag": False}
    server = Server(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.server_port}"
    m = Marionette(args.port)
    count = 0

    def wait(expression, timeout=20):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            result = m.js("return (" + expression + ");")
            if result:
                return result
            time.sleep(.05)
        raise AssertionError("Timed out: " + expression)

    def check(name, expression):
        value = m.js("return (" + expression + ");") if isinstance(expression, str) else expression
        report["checks"][name] = bool(value)
        assert value, name
        print("PASS", name, flush=True)

    def settle():
        time.sleep(.3)

    def setup(kind=None, panes=3):
        nonlocal count
        count += 1
        m.js(SETUP, [base, f"case-{count}"])
        wait("mw.tabs.every(t=>!t.hasAttribute('busy') && "
             "t.linkedBrowser.browsingContext?.currentWindowGlobal?.documentURI.spec.startsWith(" +
             json.dumps(base) + "))")
        m.js("""
          gBrowser.moveTabsAfter(mw.tabs.slice(1),mw.root);
          mw.group=null;
          if(arguments[0]) {
            mw.group=arguments[0]==="folder"
              ?gZenFolders.createFolder(mw.tabs,{label:"Move folder",renameFolder:false})
              :gBrowser.addTabGroup(mw.tabs,{label:"Move group",color:"blue",insertBefore:mw.root});
          }
          TreeTabs.nest(mw.child,mw.root);
          TreeTabs.nest(mw.grandchild,mw.child);
          gZenViewSplitter.splitTabs([mw.a,mw.b,...(arguments[1]===3?[mw.c]:[])],
            "vsep",-1,{activate:false});
          mw.split=mw.a.group;
          TreeTabs.nest(mw.a,mw.root);
          TreeTabs.nest(mw.splitChild,mw.a);
          gBrowser.selectedTab=mwKeep;
        """, [kind, panes])
        settle()
        if kind:
            m.js("""
              TreeTabs.nest(mw.child,mw.root);TreeTabs.nest(mw.grandchild,mw.child);
              TreeTabs.nest(mw.a,mw.root);TreeTabs.nest(mw.splitChild,mw.a);
            """)
            settle()
        m.js("""
          mw.before=mw.state(window);
          mw.layout=gZenViewSplitter.storeDataForSessionStore().find(g=>g.groupId===mw.split.id);
          mw.rootId=mw.before.root.node.id;
          mw.splitId=mw.before.a.node.id;
          MultiTabMove.toggle(mw.group||mw.root);
        """)

    def moved_checks(prefix):
        settle()
        check(prefix + "_source_removed", "!mw.byName(window,'root')&&!mw.byName(window,'a')")
        check(prefix + "_documents", """Object.entries(mw.state(mw.target)).every(([name,state])=>
          state.document===mw.before[name].document && state.context===mw.before[name].context)""")
        check(prefix + "_containers", """Object.entries(mw.state(mw.target)).every(([name,state])=>
          state.container===mw.before[name].container)""")
        check(prefix + "_pins", """Object.entries(mw.state(mw.target)).every(([name,state])=>
          state.pinned===mw.before[name].pinned)""")
        check(prefix + "_tree", """(()=>{
          const w=mw.target,t=mw.nodes(w);
          return w.TreeTabs.parentOf(t.child)===t.root&&w.TreeTabs.parentOf(t.grandchild)===t.child&&
            w.TreeTabs.parentOf(t.a)===t.root&&w.TreeTabs.parentOf(t.splitChild)===t.a.group;
        })()""")
        check(prefix + "_tree_ids", """(()=>{
          const state=mw.state(mw.target);
          return state.root.node.id===mw.rootId&&state.a.node.id===mw.splitId;
        })()""")
        check(prefix + "_split", """(()=>{
          const w=mw.target,t=mw.nodes(w),group=t.a.group;
          const layout=w.gZenViewSplitter.storeDataForSessionStore().find(g=>g.groupId===group.id);
          const shape=node=>node.type==="leaf"?{type:"leaf",size:node.sizeInParent}:
            {direction:node.direction,size:node.sizeInParent,children:node.children.map(shape)};
          return group===t.b.group&&group===t.c.group&&group.tabs.length===3&&
            layout.gridType===mw.layout.gridType&&
            JSON.stringify(shape(layout.layoutTree))===JSON.stringify(shape(mw.layout.layoutTree))&&
            [...group.tabs].every(t=>t.splitView);
        })()""")
        check(prefix + "_focus", "gBrowser.selectedTab===mwKeep&&mw.target.gBrowser.selectedTab===mw.target.mwKeep")
        check(prefix + "_no_native_multiselect",
              "gBrowser.multiSelectedTabsCount===0&&mw.target.gBrowser.multiSelectedTabsCount===0")
        check(prefix + "_no_errors",
              "!TreeTabs.lastError&&!mw.target.TreeTabs.lastError&&!MultiTabMove.lastError&&!mw.target.MultiTabMove.lastError")

    try:
        actual = Path(m.js('return Services.dirsvc.get("ProfD",Ci.nsIFile).path;'))
        assert actual.resolve() == args.profile.resolve()
        assert (actual / "multi-window-test-profile").exists()
        main = m.command("WebDriver:GetWindowHandle")
        wait("window.TreeTabs?.status==='ready'&&window.MultiTabMove?.status==='ready'")
        m.js("""
          Services.prefs.setBoolPref("uc.multi-tab-move.enabled",true);
          Services.prefs.setBoolPref("uc.tree-tabs.enabled",true);
          Services.prefs.setBoolPref("zen.window-sync.enabled",false);
          window.mw={target:OpenBrowserWindow()};
        """)
        wait("mw.target?.MultiTabMove?.status==='ready'&&mw.target.TreeTabs?.status==='ready'")
        m.command("WebDriver:SwitchToWindow", {"handle": main})
        m.js("window.focus();")
        setup()
        requests = dict(REQUESTS)
        check("plain_transfer", """MultiTabMove.moveToWindow(mw.target,{
          workspace:mw.target.gZenWorkspaces.activeWorkspace,pinned:false})""")
        moved_checks("plain")
        check("plain_no_requests", dict(REQUESTS) == requests)
        setup("folder")
        check("folder_transfer", """MultiTabMove.moveToWindow(mw.target,{
          workspace:mw.target.gZenWorkspaces.activeWorkspace,pinned:true})""")
        moved_checks("folder")
        check("folder_structure", """(()=>{
          const w=mw.target,t=mw.nodes(w),f=t.root.group;
          return f?.isZenFolder&&f===t.child.group&&t.a.group.parentElement===f.groupContainer&&
            w.TreeTabs.snapshot().find(n=>n.tab===t.a.group.id).folder===f.id&&f.label==="Move folder";
        })()""")
        setup("group")
        check("group_transfer", """MultiTabMove.moveToWindow(mw.target,{
          workspace:mw.target.gZenWorkspaces.activeWorkspace,pinned:false})""")
        moved_checks("group")
        check("group_structure", """(()=>{
          const t=mw.nodes(mw.target),f=t.root.group;
          return f&&!f.isZenFolder&&f===t.child.group&&t.a.group.parentElement===f.groupContainer&&
            f.label==="Move group"&&f.color==="blue";
        })()""")
        setup()
        with NativeDrag(m, "mw.root.querySelector('.tab-label')") as drag:
            result = drag.dispatch("dragover", "mw.target.mwKeep.querySelector('.tab-label')", 8)
            report["dragOver"] = result
            check("cross_window_drag_accepted", result["trusted"] and result["accepted"] and result["effect"] == "move")
            check("destination_indicator", "!mw.target.document.getElementById('uc-multi-tab-indicator').hidden")
            m.js("mw.target.focus();")
            check("drag_survives_window_blur", "MultiTabMove.snapshot().dragging")
            result = drag.dispatch("drop", "mw.target.mwKeep.querySelector('.tab-label')", 8)
            check("cross_window_drop_handled", result["trusted"] and result["accepted"])
        moved_checks("drag")
        check("drag_cleanup", """!MultiTabMove.snapshot().dragging&&
          mw.target.document.getElementById('uc-multi-tab-indicator').hidden""")
        report["nativeDrag"] = True
        setup()
        with NativeDrag(m, "mw.root.querySelector('.tab-label')") as drag:
            drag.dispatch("dragover", "mw.target.mwKeep.querySelector('.tab-label')", 8)
            m.js("""
              const event=new KeyboardEvent("keydown",{key:"Escape",bubbles:true});
              window.windowUtils.dispatchDOMEventViaPresShellForTesting(document.documentElement,event);
            """)
            check("cancel_clears_destination_indicator",
                  "mw.target.document.getElementById('uc-multi-tab-indicator').hidden")
            drag.dispatch("drop", "mw.target.mwKeep.querySelector('.tab-label')", 8)
        check("cancel_keeps_all_tabs", "mw.tabs.every(t=>t.isConnected)&&!mw.byName(mw.target,'root')")

        setup()
        with NativeDrag(m, "mw.root.querySelector('.tab-label')") as drag:
            drag.dispatch("dragover", "mw.target.mwKeep.querySelector('.tab-label')", 8)
            m.js("MultiTabMove.destroy();")
            check("unload_clears_destination_indicator",
                  "mw.target.document.getElementById('uc-multi-tab-indicator').hidden")
            drag.dispatch("drop", "mw.target.mwKeep.querySelector('.tab-label')", 8)
        check("unload_cancels_transfer", "mw.tabs.every(t=>t.isConnected)&&!mw.byName(mw.target,'root')")
        m.js("""Services.scriptloader.loadSubScriptWithOptions(
          "chrome://sine/content/multi-tab-move/multi-tab-move.uc.js",{target:window,ignoreCache:true});""")
        wait("MultiTabMove.status==='ready'")

        setup()
        with NativeDrag(m, "mw.root.querySelector('.tab-label')") as drag:
            m.js("""
              mw.spoofCalls=0;
              const document={defaultView:{MultiTabMove:{
                ownsDrag(){mw.spoofCalls++;return true;},
                moveToWindow(){mw.spoofCalls++;},
              }}};
              const data=new DataTransfer();
              data.setData("application/x-sine-multi-tab-move",
                multiDragTest.data.getData("application/x-sine-multi-tab-move"));
              data.mozSetDataAt("application/x-sine-multi-tab-source",{ownerDocument:document},0);
              data.effectAllowed="move";
              multiDragTest.data=data;
              multiDragTest.win.windowUtils.dragSession.dataTransfer=data;
            """)
            drag.dispatch("dragover", "mw.target.mwKeep.querySelector('.tab-label')", 8)
            drag.dispatch("drop", "mw.target.mwKeep.querySelector('.tab-label')", 8)
        check("non_browser_source_never_called", "mw.spoofCalls===0")
        check("non_browser_source_keeps_tabs", "mw.tabs.every(t=>t.isConnected)&&!mw.byName(mw.target,'root')")

        setup()
        m.js("""
          MultiTabMove.clear();MultiTabMove.toggle(mw.child);
          TreeTabs.toggleCollapse(mw.child);
        """)
        check("child_branch_transfer", """MultiTabMove.moveToWindow(mw.target,{
          workspace:mw.target.gZenWorkspaces.activeWorkspace,pinned:false})""")
        settle()
        check("child_detaches_from_parent_left_behind", """(()=>{
          const w=mw.target,t=mw.nodes(w);
          return mw.root.isConnected&&mw.a.isConnected&&!w.TreeTabs.parentOf(t.child)&&
            w.TreeTabs.parentOf(t.grandchild)===t.child&&t.child.hasAttribute("uc-tree-collapsed")&&
            t.grandchild.hasAttribute("uc-tree-hidden");
        })()""")

        setup()
        m.js("""
          mw.lazy=gBrowser.addTrustedTab(arguments[0]+"/sleeping",
            {inBackground:true,skipRoute:true,createLazyBrowser:true,userContextId:2});
          mw.lazy.setAttribute("zen-workspace-id",gZenWorkspaces.activeWorkspace);
          SessionStore.setCustomTabValue(mw.lazy,"multi-window-test-id","lazy");
          mw.names.push("lazy");mw.tabs.push(mw.lazy);
          if(!TreeTabs.nest(mw.lazy,mw.root))throw new Error("Could not nest sleeping fixture");
          TreeTabs.toggleCollapse(mw.root);
          mw.before=mw.state(window);
        """, [base])
        settle()
        requests = dict(REQUESTS)
        check("sleeping_branch_transfer", """MultiTabMove.moveToWindow(mw.target,{
          workspace:mw.target.gZenWorkspaces.activeWorkspace,pinned:false})""")
        moved_checks("sleeping")
        check("sleeping_stays_asleep", """(()=>{
          const w=mw.target,t=mw.nodes(w);
          return t.lazy.hasAttribute("pending")&&!t.lazy.linkedPanel&&t.lazy.userContextId===2&&
            w.TreeTabs.parentOf(t.lazy)===t.root&&t.root.hasAttribute("uc-tree-collapsed");
        })()""")
        check("sleeping_no_load", dict(REQUESTS) == requests)

        setup("folder")
        m.js("""
          mw.group.collapsed=true;
          mw.adopt=mw.target.gBrowser.adoptTab;mw.adoptions=0;
          mw.target.gBrowser.adoptTab=function(...args) {
            if(++mw.adoptions===5)return null;
            return mw.adopt.apply(this,args);
          };
          mw.selection=MultiTabMove.snapshot();
        """)
        check("failed_adoption_reported", """(()=>{
          try {MultiTabMove.moveToWindow(mw.target,{
            workspace:mw.target.gZenWorkspaces.activeWorkspace,pinned:true});return false;}
          catch(error) {return /refused/.test(String(error));}
          finally {mw.target.gBrowser.adoptTab=mw.adopt;}
        })()""")
        settle()
        check("rollback_all_tabs_returned", "mw.names.every(name=>mw.byName(window,name)&&!mw.byName(mw.target,name))")
        check("rollback_documents", """Object.entries(mw.state(window)).every(([name,state])=>
          state.document===mw.before[name].document&&state.context===mw.before[name].context)""")
        check("rollback_tree_and_folder", """(()=>{
          const t=mw.nodes(window),f=t.root.group;
          return f.isZenFolder&&f.collapsed&&TreeTabs.parentOf(t.child)===t.root&&
            TreeTabs.parentOf(t.grandchild)===t.child&&TreeTabs.parentOf(t.a)===t.root&&
            TreeTabs.parentOf(t.splitChild)===t.a.group&&t.a.group.tabs.length===3;
        })()""")
        check("rollback_selection", "MultiTabMove.snapshot().tabs.length===mw.selection.tabs.length")
        check("rollback_focus", "gBrowser.selectedTab===mwKeep&&mw.target.gBrowser.selectedTab===mw.target.mwKeep")
        check("rollback_pane_order", """(()=>{
          const t=mw.nodes(window),data=gZenViewSplitter._data.find(g=>g.groupId===t.a.group.id);
          return data.tabs.every((tab,i)=>tab===[t.a,t.b,t.c][i]);
        })()""")

        setup()
        m.js("""
          mw.place=mw.target.MultiTabMove.placeTransferred;
          mw.target.MultiTabMove.placeTransferred=()=>{throw new Error("Test placement failure");};
        """)
        check("failed_placement_reported", """(()=>{
          try {MultiTabMove.moveToWindow(mw.target,{
            workspace:mw.target.gZenWorkspaces.activeWorkspace,pinned:false});return false;}
          catch(error) {return /placement failure/.test(String(error));}
          finally {mw.target.MultiTabMove.placeTransferred=mw.place;}
        })()""")
        settle()
        check("placement_rollback_documents", """Object.entries(mw.state(window)).every(([name,state])=>
          state.document===mw.before[name].document&&state.context===mw.before[name].context)""")
        check("placement_rollback_all_tabs", "mw.names.every(name=>mw.byName(window,name))&&!mw.byName(mw.target,'root')")

        setup()
        m.js("""
          mw.targetSpace=null;
          mw.targetFolder=mw.target.gZenFolders.createFolder([mw.target.mwKeep],
            {label:"Destination folder",renameFolder:false});
          mw.targetFolder.collapsed=true;
        """)
        check("drop_into_other_window_folder", """MultiTabMove.moveToWindow(mw.target,{
          workspace:mw.target.gZenWorkspaces.activeWorkspace,folder:mw.targetFolder})""")
        settle()
        check("destination_folder_keeps_tree_and_pins", """(()=>{
          const w=mw.target,t=mw.nodes(w),folder=mw.targetFolder;
          return t.root.group===folder&&t.a.group.parentElement===folder.groupContainer&&
            w.TreeTabs.parentOf(t.a)===t.root&&w.TreeTabs.parentOf(t.child)===t.root&&
            Object.values(t).filter(Boolean).every(tab=>tab.pinned)&&folder.collapsed;
        })()""")
        m.js("""
          mw.targetFolder.collapsed=false;
          mw.target.gBrowser.selectedTab=mw.nodes(mw.target).b;
        """)
        settle()
        check("transferred_split_renders_three_panes", """(()=>{
          const w=mw.target,t=mw.nodes(w),panes=[t.a,t.b,t.c];
          const rects=panes.map(tab=>tab.linkedBrowser.getBoundingClientRect());
          return t.a.group.getBoundingClientRect().width>30&&rects.every(r=>r.width>30&&r.height>30)&&
            rects.every((r,i)=>i===0||r.x>rects[i-1].x);
        })()""")
        check("rendering_did_not_reload", """Object.entries(mw.state(mw.target)).every(([name,state])=>
          state.document===mw.before[name].document&&state.context===mw.before[name].context)""")
        if args.screenshot:
            import base64
            target_context = m.js("return mw.target.browsingContext.id;")
            handles = set(m.command("WebDriver:GetWindowHandles"))
            for handle in handles:
                m.command("WebDriver:SwitchToWindow", {"handle": handle})
                if m.js("return window.browsingContext.id===arguments[0];", [target_context]):
                    data = m.command("WebDriver:TakeScreenshot", {"full": False, "scroll": False})
                    args.screenshot.write_bytes(base64.b64decode(data))
                    break
            m.command("WebDriver:SwitchToWindow", {"handle": main})
            check("screenshot_saved", args.screenshot.is_file())

        setup()
        m.js("""
          gBrowser.selectedTab=mw.b;
          for(const tab of [mwKeep,mw.tail])gBrowser.removeTab(tab,
            {animate:false,skipPermitUnload:true,closeWindowWithLastTab:false});
        """)
        check("move_all_source_pages", """MultiTabMove.moveToWindow(mw.target,{
          workspace:mw.target.gZenWorkspaces.activeWorkspace,pinned:false})""")
        settle()
        check("empty_source_window_survives", """!window.closed&&gBrowser.selectedTab.isConnected&&
          gBrowser.selectedBrowser.currentURI.spec==="about:blank"&&
          !mw.names.some(name=>mw.byName(window,name))""")
        check("move_all_documents", """Object.entries(mw.state(mw.target)).every(([name,state])=>
          state.document===mw.before[name].document&&state.context===mw.before[name].context)""")

        setup()
        m.js("""
          Services.prefs.setBoolPref("zen.window-sync.sync-only-pinned-tabs",false);
          Services.prefs.setBoolPref("zen.window-sync.enabled",true);
          const {ZenWindowSync}=ChromeUtils.importESModule("resource:///modules/zen/ZenWindowSync.sys.mjs");
          for(const tab of mw.tabs)ZenWindowSync.on_TabOpen({target:tab},{ignoreExistingId:true});
        """)
        wait("mw.tabs.every(t=>mw.target.document.getElementById(t.id))&&mw.target.document.getElementById(mw.split.id)")
        settle()
        m.js("""
          mw.sourceShared=[...gZenWorkspaces.allStoredTabs];
          mw.targetShared=[...mw.target.gZenWorkspaces.allStoredTabs];
          mw.sharedMapping=new Map([...MultiTabMove.snapshot().units,...MultiTabMove.snapshot().tabs]
            .map(id=>[id,mw.target.document.getElementById(id)]));
        """)
        check("shared_counterpart_transfer", """MultiTabMove.moveToWindow(mw.target,{
          workspace:mw.target.gZenWorkspaces.activeWorkspace,pinned:false})""")
        settle()
        check("shared_originals_stay_open", "mw.sourceShared.every(t=>t.isConnected)")
        check("shared_documents_preserved", """Object.entries(mw.state(window)).every(([name,state])=>
          state.document===mw.before[name].document&&state.context===mw.before[name].context)""")
        check("shared_no_duplicate_tabs", """mw.targetShared.length===mw.target.gZenWorkspaces.allStoredTabs.length&&
          mw.targetShared.every(t=>t.isConnected)&&[...mw.sharedMapping].every(([id,t])=>
            mw.target.document.getElementById(id)===t)""")
        check("shared_tree_links_transferred", """(()=>{
          const w=mw.target,get=tab=>w.document.getElementById(tab.id);
          return w.TreeTabs.parentOf(get(mw.child))===get(mw.root)&&
            w.TreeTabs.parentOf(get(mw.a))===get(mw.root)&&
            w.TreeTabs.parentOf(get(mw.splitChild))===get(mw.a).group;
        })()""")
        check("shared_selection_moved", """!MultiTabMove.snapshot().explicit.length&&
          mw.target.MultiTabMove.snapshot().explicit.length===1""")
        check("shared_focus_preserved", "gBrowser.selectedTab===mwKeep&&mw.target.gBrowser.selectedTab===mw.target.mwKeep")
        m.js("""
          MultiTabMove.toggle(mw.root);
          mw.extra=mw.target.gBrowser.addTrustedTab("about:blank",{inBackground:true,skipRoute:true});
        """)
        settle()
        m.js("mw.target.TreeTabs.nest(mw.extra,mw.target.document.getElementById(mw.root.id));")
        check("additional_destination_child_guard", """(()=>{
          try {MultiTabMove.moveToWindow(mw.target,{
            workspace:mw.target.gZenWorkspaces.activeWorkspace,pinned:false});return false;}
          catch(error) {return /additional tree children/.test(String(error));}
        })()""")
        check("additional_destination_child_kept", """mw.extra.isConnected&&
          mw.target.TreeTabs.parentOf(mw.extra)===mw.target.document.getElementById(mw.root.id)&&
          mw.tabs.every(t=>t.isConnected)""")
        report["passed"] = True
    except Exception as error:
        report["error"] = str(error)
        with suppress(Exception):
            report["diagnostic"] = m.js("""return {
              source:mw.state(window),target:mw.state(mw.target),
              beforeLayout:mw.layout,
              afterLayout:mw.target.gZenViewSplitter.storeDataForSessionStore(),
              errors:[TreeTabs.lastError,MultiTabMove.lastError,mw.target.TreeTabs.lastError,mw.target.MultiTabMove.lastError],
              sourceGroups:[...document.querySelectorAll('tab-group,zen-folder')].map(g=>[g.id,g.localName,g.tabs.length]),
              targetGroups:[...mw.target.document.querySelectorAll('tab-group,zen-folder')].map(g=>[g.id,g.localName,g.tabs.length]),
            };""")
        raise
    finally:
        with suppress(Exception):
            m.js("""
              Services.prefs.setBoolPref("zen.window-sync.enabled",false);
              Services.prefs.setBoolPref("zen.window-sync.sync-only-pinned-tabs",true);
              mw.target?.close();
            """)
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps(report, indent=2) + "\n")
        m.close()
        server.shutdown()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--profile", required=True, type=Path)
    parser.add_argument("--port", type=int, default=2832)
    parser.add_argument("--report", required=True, type=Path)
    parser.add_argument("--screenshot", type=Path)
    run(parser.parse_args())
