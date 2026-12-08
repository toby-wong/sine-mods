"""Native dragstart plus Gecko drag dispatch; scoped to disposable chrome tests."""

START = """
if (window.multiDragTest) throw new Error("Finish the previous test drag first.");
const source=__SOURCE__,win=source.ownerDocument.defaultView;
const service=Cc["@mozilla.org/widget/dragservice;1"].getService(Ci.nsIDragService);
service.startDragSessionForTests(win,Ci.nsIDragService.DRAGDROP_ACTION_MOVE);
const test=window.multiDragTest={win,source,service};
test.observer={observe(data) {
  test.data=data.mozCloneForEvent("drop");
  win.windowUtils.dragSession.dataTransfer=test.data;
}};
Services.obs.addObserver(test.observer,"on-datatransfer-available");
const rect=source.getBoundingClientRect();
test.x=rect.x+rect.width/2;test.y=rect.y+rect.height/2;
test.mouse=(type,x,y,buttons)=>win.synthesizeMouseEvent(type,x,y,
  {button:0,buttons,clickCount:1,modifiers:0},{isDOMEventSynthesized:true});
test.mouse("mousedown",test.x,test.y,1);
test.mouse("mousemove",test.x,test.y,1);
test.mouse("mousemove",test.x+10,test.y+10,1);
if (!test.data) throw new Error("Gecko did not generate dragstart/dataTransfer.");
"""

DISPATCH = """
const test=multiDragTest,target=__TARGET__,win=target.ownerDocument.defaultView;
const rect=target.getBoundingClientRect(),data=test.data.mozCloneForEvent(arguments[0]);
data.dropEffect="move";
const x=rect.x+rect.width/2,y=rect.y+rect.height/2+arguments[1];
const hitBefore=win.document.elementFromPoint(x,y)?.localName;
const event=win.document.createEvent("DragEvent");
event.initDragEvent(arguments[0],true,true,win,0,
  Math.round((win.mozInnerScreenX+x)*win.devicePixelRatio),
  Math.round((win.mozInnerScreenY+y)*win.devicePixelRatio),
  Math.round(x),Math.round(y),false,false,false,false,0,null,data);
win.windowUtils.dispatchDOMEventViaPresShellForTesting(target,event);
const item=data.mozGetDataAt("application/x-sine-multi-tab-source",0);
return {
  trusted:event.isTrusted,accepted:event.defaultPrevented,effect:data.dropEffect,
  source:!!item?.ownerDocument,
  rect:rect.toJSON(),hitBefore,coords:[event.clientX,event.clientY],
  hit:win.document.elementFromPoint(event.clientX,event.clientY)?.localName,
};
"""

FINISH = """
if (window.multiDragTest) {
  const test=multiDragTest;
  Services.obs.removeObserver(test.observer,"on-datatransfer-available");
  test.win.windowUtils.dragSession?.endDragSession(true,0);
  test.mouse("mouseup",test.x,test.y,0);
  test.win.MultiTabMove?.cancelDrag();
  delete window.multiDragTest;
}
"""


class NativeDrag:
    def __init__(self, marionette, source):
        self.m = marionette
        try:
            self.m.js(START.replace("__SOURCE__", source))
        except Exception:
            self.close()
            raise

    def dispatch(self, kind, target, offset=0):
        return self.m.js(DISPATCH.replace("__TARGET__", target), [kind, offset])

    def close(self):
        self.m.js(FINISH)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()
