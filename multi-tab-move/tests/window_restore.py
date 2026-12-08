"""Check transferred folder/tree/split state across a disposable Zen restart."""

import argparse
import json
from pathlib import Path
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "tree-tabs-prototype/tests"))
from runtime import Marionette
from split_restore import SNAPSHOT


def run(args):
    report = {"checks": {}}
    m = Marionette(args.port)

    def wait(expression):
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            if value := m.js("return (" + expression + ");"):
                return value
            time.sleep(.1)
        raise AssertionError("Timed out: " + expression)

    def check(name, value):
        report["checks"][name] = bool(value)
        assert value, name
        print("PASS", name, flush=True)

    try:
        actual = Path(m.js('return Services.dirsvc.get("ProfD",Ci.nsIFile).path;'))
        assert actual.resolve() == args.profile.resolve()
        assert (actual / "multi-window-test-profile").is_file()
        wait("window.TreeTabs?.status==='ready'&&window.MultiTabMove?.status==='ready'")
        if args.prepare:
            m.js("""
              Services.prefs.setBoolPref("zen.window-sync.enabled",false);
              window.wr={target:OpenBrowserWindow()};
            """)
            wait("wr.target.TreeTabs?.status==='ready'&&wr.target.MultiTabMove?.status==='ready'")
            m.async_js("""
              MultiTabMove.clear();
              for(const tab of [...gZenWorkspaces.allStoredTabs]) {
                if(!tab.hasAttribute("zen-empty-tab"))gBrowser.removeTab(tab,
                  {animate:false,skipPermitUnload:true,closeWindowWithLastTab:false});
              }
              for(const folder of [...document.querySelectorAll("zen-folder")].reverse())
                if(folder.isConnected)await folder.delete();
              const names=["outside","root","child","a","b","c","splitChild"];
              wr.tabs=names.map(name=>gBrowser.addTrustedTab("data:text/html,"+
                encodeURIComponent("<title>Transferred "+name+"</title><h1>"+name+
                  "</h1><input value='Keep my draft'>"),{inBackground:true,skipRoute:true}));
              Object.assign(wr,Object.fromEntries(names.map((name,i)=>[name,wr.tabs[i]])));
              wr.tabs.forEach((tab,i)=>SessionStore.setCustomTabValue(tab,"split-tree-test-name",names[i]));
              wr.folder=gZenFolders.createFolder(wr.tabs.slice(1),
                {label:"Transferred folder",renameFolder:false});
              TreeTabs.nest(wr.child,wr.root);
              gZenViewSplitter.splitTabs([wr.a,wr.b,wr.c],"vsep",0,{activate:false});
              TreeTabs.nest(wr.a,wr.root);TreeTabs.nest(wr.splitChild,wr.a);
              TreeTabs.toggleCollapse(wr.a);
              gBrowser.selectedTab=wr.outside;
            """)
            wait("wr.tabs.every(t=>!t.hasAttribute('busy')&&"
                 "t.linkedBrowser.browsingContext.currentWindowGlobal?.documentURI.spec.startsWith('data:'))")
            check("prepared_split_tree", m.js("return TreeTabs.parentOf(wr.a)===wr.root&&TreeTabs.parentOf(wr.splitChild)===wr.a.group;"))
            check("transferred_folder", m.js("""
              MultiTabMove.toggle(wr.folder);
              return MultiTabMove.moveToWindow(wr.target,{
                workspace:wr.target.gZenWorkspaces.activeWorkspace,pinned:true});
            """))
            target_context = m.js("return wr.target.browsingContext.id;")
            m.js("wr.target.wrSource=window;")
            for handle in m.command("WebDriver:GetWindowHandles"):
                m.command("WebDriver:SwitchToWindow", {"handle": handle})
                if m.js("return window.browsingContext.id===arguments[0];", [target_context]):
                    break
            else:
                raise AssertionError("Destination window missing")
            m.js("wrSource.close();delete window.wrSource;")
            wait("TreeTabs.snapshot().some(n=>n.kind==='split'&&n.children)")
            ids = m.js("return TreeTabs.snapshot().filter(n=>n.children||n.parent).map(n=>n.id);")
            containers = m.js("return [...document.querySelectorAll('zen-folder')].filter(f=>f.label==='Transferred folder').map(f=>f.id);")
            splits = m.js("return gZenViewSplitter.storeDataForSessionStore().map(s=>s.groupId);")
            check("one_transferred_folder_and_split", len(containers) == len(splits) == 1)
            m.js("document.getElementById(arguments[0]).collapsed=true;", [containers[0]])
            time.sleep(.4)
            state = m.js(SNAPSHOT, [ids, containers, splits])
            check("transferred_split_saved_inside_folder",
                  state["splits"][0].get("ucTreeContainer", {}).get("id") == containers[0])
            m.async_js("""
              await Promise.all([...gZenWorkspaces.allStoredTabs].filter(t=>!t.hasAttribute("pending"))
                .map(t=>gBrowser.TabStateFlusher.flush(t.linkedBrowser)));
              Services.prefs.setIntPref("browser.startup.page",3);
              Services.prefs.setBoolPref("zen.workspaces.continue-where-left-off",true);
              Services.prefs.savePrefFile(null);
            """)
            with (args.profile / "user.js").open("a") as stream:
                stream.write('\nuser_pref("browser.startup.page", 3);\n'
                             'user_pref("zen.workspaces.continue-where-left-off", true);\n')
            args.expected.write_text(json.dumps({
                "ids": ids, "containers": containers, "splits": splits, "state": state,
            }, indent=2) + "\n")
        else:
            expected = json.loads(args.expected.read_text())
            deadline = time.monotonic() + 15
            while True:
                actual = m.js(SNAPSHOT, [expected["ids"], expected["containers"], expected["splits"]])
                if actual == expected["state"] or time.monotonic() >= deadline:
                    break
                time.sleep(.1)
            report["actual"] = actual
            for field in ["tree", "containers", "order", "splits", "selected"]:
                check(field + "_restored", actual[field] == expected["state"][field])
            m.js("""
              const group=document.getElementById(arguments[0]);
              for(let parent=group.group;parent;parent=parent.group)parent.collapsed=false;
              gBrowser.selectedTab=group.tabs[1];
            """, [expected["splits"][0]])
            wait("""(() => {
              const group=document.getElementById(""" + json.dumps(expected["splits"][0]) + """);
              return group.tabs.length===3&&group.getBoundingClientRect().width>30&&
                group.tabs.every(tab=>{
                  const rect=tab.linkedBrowser.getBoundingClientRect();
                  return rect.width>30&&rect.height>30;
                });
            })()""")
            check("restored_split_renders_three_panes", True)
            check("no_controller_error", m.js("return !TreeTabs.lastError&&!MultiTabMove.lastError;"))
        report["passed"] = True
    except Exception as error:
        report["passed"] = False
        report["error"] = str(error)
        raise
    finally:
        args.report.write_text(json.dumps(report, indent=2) + "\n")
        m.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--profile", type=Path, required=True)
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--expected", type=Path, required=True)
    parser.add_argument("--report", type=Path, required=True)
    parser.add_argument("--prepare", action="store_true")
    run(parser.parse_args())
