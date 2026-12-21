"""Two isolated Chromium contexts against the real Rust HTTPS host and WASM."""
import os
import pathlib
import subprocess
import tempfile
import time
from playwright.sync_api import sync_playwright, expect

ROOT = pathlib.Path(__file__).resolve().parents[2]
ART = ROOT / "browser-acceptance"
ART.mkdir(exist_ok=True)
ORIGIN = "https://127.0.0.1:18444"

# Compare the actual durable journal bytes in each browser, not just status text.
def journal(page, *, ordered=False):
    return page.evaluate("""async ordered => {
      const session = JSON.parse(sessionStorage.getItem('uib-board-session') || 'null');
      const local = sessionStorage.getItem('uib-local-document') || 'default';
      const name = 'uib-local-v1' + (session ? '-' + session.board : local==='default' ? '' : '-document-'+local);
      const db = await new Promise((ok,fail) => {
        const r = indexedDB.open(name); r.onsuccess=()=>ok(r.result); r.onerror=()=>fail(r.error);
      });
      try {
        const values = await new Promise((ok,fail) => {
          const r=db.transaction('strokes').objectStore('strokes').getAll();
          r.onsuccess=()=>ok(r.result);r.onerror=()=>fail(r.error);
        });
        const packets=values.map(p=>Array.from(new Uint8Array(p)));
        return ordered?packets:packets.sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
      } finally {db.close();}
    }""",ordered)

def verify_stale_room_write_is_atomic(page):
    # Use a separate real IndexedDB journal. Close the room on the first add
    # success, while the strict batch is still in the transaction.
    result = page.evaluate("""async () => {
      const {openStorage,persistBatch,listPackets}=await import("./storage.js");
      const {RoomConnection}=await import("./network.js");
      const localId=crypto.randomUUID().replaceAll("-",""),db=await openStorage(null,localId);
      const sockets=[];
      const room=new RoomConnection({packets:()=>[],preview:()=>{},report:()=>{},
        endpoint:()=>location.origin.replace(/^https:/,"wss:")+"/room",
        socketFactory:()=>{const sent=[];const ws={sent,bufferedAmount:0,readyState:1,send:v=>sent.push(v),close(){}};sockets.push(ws);return ws;},
        schedule:()=>1,unschedule:()=>{},
        receiveBatch:(batch,_current,signal)=>persistBatch(db,batch,null,signal)});
      const packet=id=>{const bytes=new Uint8Array(66);bytes[0]=1;bytes[1]=1;bytes[18]=id;return bytes.buffer;};
      const read=async ws=>{
        await room.message(ws,"paired-viewer",room.generation);
        for(const id of [1,2])await room.message(ws,packet(id),room.generation);
        await room.message(ws,"replay-end",room.generation);
      };
      const add=IDBObjectStore.prototype.add;
      let first=true,aborted=false;
      try{
        IDBObjectStore.prototype.add=function(...args){
          const request=add.apply(this,args);
          if(this.transaction.db===db&&this.name==="strokes"&&first){
            first=false;
            request.addEventListener("success",()=>room.close(),{once:true});
          }
          return request;
        };
        room.connect("a".repeat(64));
        try{await read(sockets[0]);}catch(error){if(error.name!=="AbortError")throw error;aborted=true;}
        const rolledBack=(await listPackets(db)).length;
        IDBObjectStore.prototype.add=add;
        room.connect("b".repeat(64));await read(sockets[1]);
        const contents=(await listPackets(db)).map(p=>new Uint8Array(p)[18]);
        const acks=sockets.map(ws=>ws.sent.filter(p=>p instanceof Uint8Array).length);
        return {aborted,rolledBack,contents,acks};
      }finally{
        IDBObjectStore.prototype.add=add;room.close();db.close();indexedDB.deleteDatabase(db.name);
      }
    }""")
    assert result == {"aborted":True,"rolledBack":0,"contents":[1,2],"acks":[0,2]}, result



def verify_committed_room_write_survives_disconnect(page):
    # The durable transaction wins; the old transport still must not ACK it.
    result = page.evaluate("""async () => {
      const {openStorage,persistBatch,listPackets}=await import("./storage.js");
      const {RoomConnection}=await import("./network.js");
      const db=await openStorage(null,crypto.randomUUID().replaceAll("-",""));
      const sockets=[];
      const bytes=new Uint8Array(66);bytes[0]=1;bytes[1]=1;bytes[18]=7;
      let first=true;
      const room=new RoomConnection({packets:()=>[],preview:()=>{},report:()=>{},
        endpoint:()=>"wss://loopback.test/room",schedule:()=>1,unschedule:()=>{},
        socketFactory:()=>{const sent=[];const ws={sent,bufferedAmount:0,readyState:1,send:v=>sent.push(v),close(){}};sockets.push(ws);return ws;},
        receiveBatch:async(batch,_current,signal)=>{
          const known=new Set((await listPackets(db)).map(p=>new Uint8Array(p)[18]));
          const fresh=batch.filter(p=>!known.has(new Uint8Array(p)[18]));
          if(fresh.length)await persistBatch(db,fresh,null,signal);
          if(first){first=false;room.close();}
        }});
      const read=async ws=>{
        await room.message(ws,"paired-viewer",room.generation);
        await room.message(ws,bytes.buffer,room.generation);
        await room.message(ws,"replay-end",room.generation);
      };
      try{
        room.connect("a".repeat(64));await read(sockets[0]);
        const before=(await listPackets(db)).map(p=>new Uint8Array(p)[18]);
        room.connect("b".repeat(64));await read(sockets[1]);
        const after=(await listPackets(db)).map(p=>new Uint8Array(p)[18]);
        const acks=sockets.map(ws=>ws.sent.filter(p=>p instanceof Uint8Array).length);
        return {before,after,acks};
      }finally{room.close();db.close();indexedDB.deleteDatabase(db.name);}
    }""")
    assert result == {"before":[7],"after":[7],"acks":[0,1]}, result



def verify_large_action_survives_history_rotation(page):
    # Exercise the history window with a complete clear group and reopen the
    # actual IndexedDB journal after each transition. No peer is involved.
    result = page.evaluate("""async () => {
      const {openStorage,persistBatch,loadHistory,trimHistory}=await import("./storage.js");
      const localId=crypto.randomUUID().replaceAll("-","");
      let db=await openStorage(null,localId);
      const dbName=db.name;
      const group=Array.from({length:4100},(_,i)=>({id:i,group:"clear",page:"1"}));
      const following={id:4100,page:"1"};
      const save=async history=>{
        await persistBatch(db,[],history);
        db.close();db=await openStorage(null,localId);
        return loadHistory(db);
      };
      try{
        const afterEdit=await save({undo:trimHistory([{id:-1,page:"1"},...group,following]),redo:[]});
        const undoClear=afterEdit.undo.slice(0,-1);
        const afterUndo=await save({undo:[],redo:trimHistory([following,...undoClear.toReversed()])});
        const afterRedo=await save({undo:trimHistory(afterUndo.redo.toReversed()),redo:[]});
        return {undoAfterEdit:afterEdit.undo.map(o=>o.id),redoAfterUndo:afterUndo.redo.map(o=>o.id),
                undoAfterRedo:afterRedo.undo.map(o=>o.id)};
      }finally{db.close();indexedDB.deleteDatabase(dbName);}
    }""")
    assert result["undoAfterEdit"] == list(range(4101)), len(result["undoAfterEdit"])
    assert result["redoAfterUndo"] == list(range(4099, -1, -1)), len(result["redoAfterUndo"])
    assert result["undoAfterRedo"] == list(range(4100)), len(result["undoAfterRedo"])


def replacement_texts(packet, text_count, hide_count):
    # Verify the durable envelope, then project its actual text records for
    # the existing renderer assertions. Do not count projected records as
    # independent journal operations.
    assert packet[1]==11 and bytes(packet[34:42])==b"UIBRPL01"
    assert int.from_bytes(bytes(packet[42:44]),"little")==text_count
    assert int.from_bytes(bytes(packet[44:46]),"little")==hide_count
    offset=46
    texts=[]
    for _ in range(text_count):
        record=packet[offset:offset+8319]
        assert len(record)==8319
        texts.append([packet[0],10]+packet[2:18]+record)
        offset+=8319
    for _ in range(hide_count):
        size=packet[offset]
        assert size>0 and offset+1+size<=len(packet)
        offset+=1+size
    assert len(packet)-offset<16 and not any(packet[offset:])
    assert texts[0][18:34]==packet[18:34]
    return texts

def converge(pc, phone, minimum):
    until = time.monotonic() + 40
    while time.monotonic() < until:
        a, b = journal(pc), journal(phone)
        if len(a) >= minimum and a == b:
            expect(pc.locator("#board")).to_have_attribute("data-sync", "ready", timeout=10000)
            expect(phone.locator("#board")).to_have_attribute("data-sync", "ready", timeout=10000)
            return len(a)
        pc.wait_for_timeout(200)
    raise AssertionError(f"journal mismatch: PC={len(a)}, phone={len(b)}, minimum={minimum}")

def stroke(page, x1, y1, x2, y2, touch=False):
    box = page.locator("#board").bounding_box()
    # Draw inside the central document, away from grey margins.
    x = box["x"] + box["width"] * x1
    y = box["y"] + box["height"] * y1
    xx = box["x"] + box["width"] * x2
    yy = box["y"] + box["height"] * y2
    if touch:
        cdp = page.context.new_cdp_session(page)
        try:
            cdp.send("Input.dispatchTouchEvent", {"type":"touchStart","touchPoints":[{"x":x,"y":y}]})
            for i in range(1,9):
                cdp.send("Input.dispatchTouchEvent", {"type":"touchMove","touchPoints":[{"x":x+(xx-x)*i/8,"y":y+(yy-y)*i/8}]})
            cdp.send("Input.dispatchTouchEvent", {"type":"touchEnd","touchPoints":[]})
        finally:
            cdp.detach()
    else:
        page.mouse.move(x,y);page.mouse.down();page.mouse.move(xx,yy,steps=8);page.mouse.up()

def verify_stale_group_does_not_lock_older_undo(browser):
    context=browser.new_context(ignore_https_errors=True,viewport={"width":1440,"height":900})
    try:
        page=context.new_page()
        page.goto(ORIGIN)
        expect(page.locator("#status")).to_contain_text("Готово",timeout=15000)
        stroke(page,.36,.41,.62,.53)
        count_local(page,1)
        original=journal(page,ordered=True)
        assert len(original)==1
        # Model a stored group whose operation was superseded elsewhere:
        # only local history changes here; the current stroke/version is real.
        page.evaluate("""async () => {
          const {openStorage,loadHistory,saveHistory}=await import("./storage.js");
          const db=await openStorage(null,"default");
          try{
            const h=await loadHistory(db),entry=h.undo.at(-1);
            if(!entry)throw Error("missing user stroke history");
            const stale={...entry,group:"superseded-group",operation:new Uint8Array(16).fill(173).buffer};
            await saveHistory(db,{undo:[...h.undo,stale,{...stale}],redo:[]});
          }finally{db.close();}
        }""")
        page.reload()
        expect(page.locator("#status")).to_contain_text("Готово",timeout=15000)
        undo=page.locator("#undo-edit")
        seen=[]
        def dismiss(dialog):
            seen.append(dialog.message)
            dialog.dismiss()
        page.once("dialog",dismiss)
        undo.click()
        expect(page.locator("#status")).to_contain_text("Группа оставлена в истории")
        assert seen and "Сама доска не изменится" in seen[0]
        assert journal(page,ordered=True)==original
        page.once("dialog",lambda dialog:dialog.accept())
        undo.click()
        expect(page.locator("#status")).to_contain_text("Группа пропущена в истории")
        assert journal(page,ordered=True)==original
        page.reload()
        expect(page.locator("#status")).to_contain_text("Готово",timeout=15000)
        undo.click()
        count_local(page,2)
        assert journal(page,ordered=True)[:1]==original
    finally:
        context.close()


def verify_clear_history_is_atomic(browser):
    context=browser.new_context(ignore_https_errors=True,viewport={"width":1440,"height":900})
    try:
        page=context.new_page()
        page.goto(ORIGIN)
        expect(page.locator("#status")).to_contain_text("Готово",timeout=15000)
        stroke(page,.36,.41,.62,.47)
        count_local(page,1)
        stroke(page,.37,.57,.60,.63)
        count_local(page,2)
        page.locator("#text-new").click()
        page.locator("#text-content").fill("Текст на листе")
        page.locator("#text-save").click()
        count_local(page,3)
        def svg():
            advanced=page.locator(".advanced")
            if advanced.get_attribute("open") is None:
                page.locator(".advanced > summary").click()
            with page.expect_download() as exported:
                page.locator("#page-export-svg").click()
            return exported.value.path().read_bytes()
        drawn=svg()
        assert "Текст на листе".encode() in drawn
        page.once("dialog",lambda dialog:dialog.accept())
        page.locator("#clear-board").click()
        expect(page.locator("#status")).to_contain_text("Лист очищен")
        original=journal(page,ordered=True)
        assert len(original)==6
        empty=svg()
        assert drawn!=empty
        page.evaluate("""() => {
          const add=IDBObjectStore.prototype.add;
          let writes=0;
          IDBObjectStore.prototype.add=function(...args){
            const request=add.apply(this,args);
            if(this.name==="strokes"&&++writes===2){
              request.addEventListener("success",()=>this.transaction.abort(),{once:true});
            }
            return request;
          };
        }""")
        page.locator("#undo-edit").click()
        expect(page.locator("#status")).to_contain_text("не сохранен")
        assert journal(page,ordered=True)==original, "aborted Undo committed only part of the clear group"
        assert svg()==empty
        page.reload()
        expect(page.locator("#status")).to_contain_text("Готово",timeout=15000)
        page.locator("#undo-edit").click()
        count_local(page,9)
        restored=journal(page,ordered=True)
        assert len(restored)==9 and restored[:6]==original
        assert svg()==drawn
        page.reload()
        expect(page.locator("#status")).to_contain_text("Готово",timeout=15000)
        page.locator("#redo-edit").click()
        count_local(page,12)
        redone=journal(page,ordered=True)
        assert len(redone)==12 and redone[:9]==restored
        assert svg()==empty
    finally:
        context.close()


def verify_stale_tab_cannot_overwrite_undo(browser):
    context=browser.new_context(ignore_https_errors=True,viewport={"width":1440,"height":900})
    try:
        first, stale=context.new_page(),context.new_page()
        for page in [first, stale]:
            page.goto(ORIGIN)
            expect(page.locator("#status")).to_contain_text("Готово",timeout=15000)
        first.bring_to_front();stroke(first,.33,.41,.61,.47)
        count_local(first,1)
        original=journal(first,ordered=True)
        stale.bring_to_front();stroke(stale,.35,.55,.63,.62)
        expect(stale.locator("#status")).to_contain_text("Лист изменён в другой вкладке",timeout=3500)
        assert journal(first,ordered=True)==original
        stale.reload()
        expect(stale.locator("#status")).to_contain_text("Готово",timeout=15000)
        stroke(stale,.35,.55,.63,.62)
        count_local(stale,2)
        stale.locator("#undo-edit").click();count_local(stale,3)
        stale.locator("#undo-edit").click();count_local(stale,4)
        assert journal(stale,ordered=True)[:1]==original
    finally:
        context.close()


def verify_concurrent_open_keeps_journal_and_undo_together(browser):
    context=browser.new_context(ignore_https_errors=True,viewport={"width":1440,"height":900})
    try:
        first, opening=context.new_page(),context.new_page()
        first.goto(ORIGIN)
        expect(first.locator("#status")).to_contain_text("Готово",timeout=15000)
        # Freeze the opening tab just after the atomic snapshot read, before
        # initializing the canvas; the first tab then advances journal and undo.
        boundary="  recordingActive=openedRecording;"
        def pause_startup(route):
            response=route.fetch()
            source=response.text()
            assert source.count(boundary)==1
            hold='''  await new Promise(resolve=>{
    window.uibResumeStartup=resolve;
    document.documentElement.dataset.uibStartupHold="true";
  });
'''
            headers={k:v for k,v in response.headers.items() if k not in {"etag","last-modified","content-length"}}
            headers["cache-control"]="no-store"
            route.fulfill(response=response,headers=headers,body=source.replace(boundary,hold+boundary,1))
        opening.route("**/app.js",pause_startup)
        opening.goto(ORIGIN,wait_until="commit")
        expect(opening.locator("html")).to_have_attribute("data-uib-startup-hold","true",timeout=15000)
        first.bring_to_front();stroke(first,.33,.41,.61,.47)
        count_local(first,1)
        committed=journal(first,ordered=True)
        opening.evaluate("() => window.uibResumeStartup()")
        expect(opening.locator("#status")).to_contain_text("Готово",timeout=15000)
        opening.bring_to_front();stroke(opening,.35,.55,.63,.62)
        expect(opening.locator("#status")).to_contain_text("Лист изменён в другой вкладке",timeout=3500)
        assert journal(first,ordered=True)==committed
        opening.unroute("**/app.js",pause_startup)
        opening.reload()
        expect(opening.locator("#status")).to_contain_text("Готово",timeout=15000)
        stroke(opening,.35,.55,.63,.62)
        count_local(opening,2)
        opening.locator("#undo-edit").click();count_local(opening,3)
        opening.locator("#undo-edit").click();count_local(opening,4)
        assert journal(opening,ordered=True)[:1]==committed
    finally:
        context.close()


def verify_import_cannot_enter_recording_in_another_tab(browser):
    context=browser.new_context(ignore_https_errors=True,viewport={"width":1440,"height":900})
    source_ctx=browser.new_context(ignore_https_errors=True,viewport={"width":1440,"height":900})
    try:
        source=source_ctx.new_page()
        source.goto(ORIGIN)
        expect(source.locator("#status")).to_contain_text("Готово",timeout=15000)
        stroke(source,.22,.35,.37,.45)
        count_local(source,1)
        source.locator("details.advanced > summary").click()
        with source.expect_download() as downloaded:
            source.locator("#document-export").click()
        archive=downloaded.value.path().read_bytes()

        recorder,importer=context.new_page(),context.new_page()
        for page in [recorder,importer]:
            page.goto(ORIGIN)
            expect(page.locator("#status")).to_contain_text("Готово",timeout=15000)
        recorder.bring_to_front()
        recorder.locator("details.advanced > summary").click()
        recorder.once("dialog",lambda dialog:dialog.accept("Запись в первой вкладке"))
        recorder.locator("#recording-toggle").click()
        expect(recorder.locator("#status")).to_contain_text("Запись занятия начата")
        importer.bring_to_front()
        importer.locator("details.advanced > summary").click()
        expect(importer.locator("#document-import")).to_be_enabled()
        importer.locator("#document-import").set_input_files({
            "name":"import-during-recording.uib","mimeType":"application/octet-stream","buffer":archive,
        })
        expect(importer.locator("#status")).to_contain_text("Сначала завершите запись занятия в другой вкладке")
        assert not journal(recorder,ordered=True), "Rejected import added untimed ink to the lesson"

        recorder.bring_to_front()
        stroke(recorder,.45,.55,.65,.68)
        count_local(recorder,1)
        recorded=journal(recorder,ordered=True)
        recorder.locator("#recording-toggle").click()
        expect(recorder.locator("#status")).to_contain_text("Запись занятия сохранена")
        recorder.reload()
        expect(recorder.locator("#status")).to_contain_text("Готово",timeout=15000)
        assert journal(recorder,ordered=True)==recorded
        lesson=recorder.evaluate("""async ()=>{
          const {openStorage,listRecordings,loadRecording}=await import("./storage.js");
          const db=await openStorage();
          try{
            const all=await listRecordings(db);
            const item=all.recordings.find(r=>r.name==="Запись в первой вкладке");
            const playback=await loadRecording(db,item.id);
            return {active:all.active, timed:playback.elapsed.length-playback.baseline, ink:playback.packets.length};
          }finally{db.close();}
        }""")
        assert lesson=={"active":None,"timed":1,"ink":1}, lesson
    finally:
        source_ctx.close()
        context.close()


def verify_stale_publication_keeps_other_tabs_ink(browser):
    context=browser.new_context(ignore_https_errors=True,viewport={"width":1440,"height":900})
    guest_context=browser.new_context(ignore_https_errors=True,viewport={"width":844,"height":390})
    try:
        first,stale=context.new_page(),context.new_page()
        for tab in [first,stale]:
            tab.goto(ORIGIN)
            expect(tab.locator("#status")).to_contain_text("Готово",timeout=15000)
        creates=[]
        stale.on("request",lambda req: creates.append(req.url) if
                 req.method=="POST" and req.url==ORIGIN+"/operator/board" else None)
        first.bring_to_front()
        first.locator("details.advanced > summary").click()
        first.once("dialog",lambda dialog:dialog.accept("Локальная запись"))
        first.locator("#recording-toggle").click()
        expect(first.locator("#status")).to_contain_text("Запись занятия начата")
        stale.bring_to_front()
        stale.locator("#pair-create").click()
        expect(stale.locator("#pair-feedback")).to_contain_text("Сначала завершите запись занятия в другой вкладке")
        assert not creates, "Publishing from a stale tab allocated a new room during recording"
        stale.locator("#pair-close").click()
        first.bring_to_front()
        stroke(first,.26,.42,.41,.53)
        count_local(first,1)
        first.locator("#recording-toggle").click()
        expect(first.locator("#status")).to_contain_text("Запись занятия сохранена")
        committed=journal(first,ordered=True)

        stale.bring_to_front()
        stale.locator("#pair-create").click()
        expect(stale.locator("#pair-feedback")).to_contain_text("Перезагрузите страницу")
        assert not creates, "A stale local journal was published before reload"
        stale.reload()
        expect(stale.locator("#status")).to_contain_text("Готово",timeout=15000)
        with stale.expect_response(lambda response: response.url==ORIGIN+"/operator/board" and
                                   response.request.method=="POST") as created:
            stale.locator("#pair-create").click()
        expect(stale.locator("#pair-result")).to_be_visible(timeout=15000)
        expect(stale.locator("#board")).to_have_attribute("data-sync","ready",timeout=45000)
        assert len(creates)==1 and journal(stale,ordered=True)==committed
        invite=created.value.json()["invite"]["url"]
        guest=guest_context.new_page()
        guest.goto(invite)
        expect(guest.locator("#board")).to_have_attribute("data-sync","ready",timeout=45000)
        assert journal(guest,ordered=True)==committed==journal(first,ordered=True)
    finally:
        guest_context.close()
        context.close()


def verify_deleted_page_rejects_stale_stroke(browser):
    context=browser.new_context(ignore_https_errors=True,viewport={"width":1440,"height":900})
    try:
        first, stale=context.new_page(),context.new_page()
        first.goto(ORIGIN)
        expect(first.locator("#status")).to_contain_text("Готово",timeout=15000)
        first.once("dialog",lambda dialog:dialog.accept("Черновик"))
        first.locator("#page-add").click()
        expect(first.locator("#page-list")).not_to_have_value("1")
        removed=first.locator("#page-list").input_value()
        stale.goto(ORIGIN)
        expect(stale.locator("#status")).to_contain_text("Готово",timeout=15000)
        stale.locator("#page-list").select_option(removed)
        expect(stale.locator("#page-list")).to_have_value(removed)
        first.bring_to_front()
        first.once("dialog",lambda dialog:dialog.accept())
        first.locator("#page-delete").click()
        expect(first.locator("#page-list")).to_have_value("1")
        committed=journal(first,ordered=True)
        assert len(committed)==2
        stale.bring_to_front()
        stroke(stale,.35,.55,.63,.62)
        expect(stale.locator("#status")).to_contain_text("Лист изменён в другой вкладке",timeout=3500)
        assert journal(first,ordered=True)==committed
        stale.reload()
        expect(stale.locator("#page-list")).to_have_value("1")
        expect(stale.locator("#status")).to_contain_text("Готово",timeout=15000)
        stroke(stale,.35,.55,.63,.62)
        count_local(stale,3)
    finally:
        context.close()


def wait_voice_position(page, minimum, timeout=10):
    # Playwright's string predicate uses eval in the page and is forbidden
    # by the production CSP. Use a callable DOM probe, not a CSP bypass.
    # Also require actual media advancement; a seek alone is not playback.
    audio=page.locator("#playback-voice")
    deadline=time.monotonic()+timeout
    previous=None
    last=None
    while time.monotonic()<deadline:
        last=audio.evaluate("""a=>({time:a.currentTime,paused:a.paused,seeking:a.seeking,
          ready:a.readyState,error:a.error?.code??null,message:a.error?.message??null})""")
        if last["error"] is not None:
            raise AssertionError(f"Voice media error: {last}")
        if not last["paused"] and not last["seeking"] and last["ready"]>=2:
            if previous is not None and last["time"]>minimum and last["time"]-previous>0.015:
                return last
            previous=last["time"]
        else:
            previous=None
        page.wait_for_timeout(40)
    raise AssertionError(f"Voice did not advance beyond {minimum}: {last}; {page.locator('#playback-status').inner_text()}; {page.locator('#playback-voice-status').inner_text()}")

def count_local(page, minimum):
    until = time.monotonic() + 15
    while time.monotonic() < until:
        if len(journal(page)) >= minimum:return
        page.wait_for_timeout(100)
    raise AssertionError(f"local gesture was not committed: expected {minimum}, got {len(journal(page))}; status={page.locator('#status').text_content()}")

def run():
    with tempfile.TemporaryDirectory(prefix="uib-browser-") as work:
        d=pathlib.Path(work)
        cert,key=d/"cert.pem",d/"key.pem"
        subprocess.run(["openssl","req","-x509","-newkey","rsa:2048","-nodes","-days","1","-subj","/CN=localhost","-addext","subjectAltName=DNS:localhost,IP:127.0.0.1","-keyout",str(key),"-out",str(cert)],check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        owner=d/"owner-key";owner.write_text(os.urandom(32).hex());owner.chmod(0o600)
        with (ART/"host.log").open("w") as log:
            host=subprocess.Popen([str(ROOT/"target/debug/uib-browser-host"),"127.0.0.1:18444",ORIGIN,str(cert),str(key),str(d/"room"),str(ROOT/"dist/web")],env={**os.environ,"UIB_OWNER_KEY_FILE":str(owner)},stdout=log,stderr=log)
            try:
                with sync_playwright() as p:
                    browser=p.chromium.launch(headless=True,args=["--use-fake-device-for-media-stream","--use-fake-ui-for-media-stream"])
                    pcctx=browser.new_context(ignore_https_errors=True,viewport={"width":1440,"height":900})
                    phonectx=browser.new_context(ignore_https_errors=True,viewport={"width":844,"height":390},device_scale_factor=2,is_mobile=True,has_touch=True)
                    pc,phone=pcctx.new_page(),phonectx.new_page()
                    errors=[]
                    for page in [pc,phone]:
                        page.on("pageerror",lambda error: errors.append(str(error)))
                    try:
                        for _ in range(50):
                            try:
                                pc.goto(ORIGIN,timeout=2000);break
                            except Exception:
                                if host.poll() is not None:raise
                                time.sleep(.1)
                        expect(pc.locator("#status")).to_contain_text("Готово",timeout=15000)
                        verify_stale_group_does_not_lock_older_undo(browser)
                        verify_clear_history_is_atomic(browser)
                        verify_stale_tab_cannot_overwrite_undo(browser)
                        verify_deleted_page_rejects_stale_stroke(browser)
                        verify_concurrent_open_keeps_journal_and_undo_together(browser)
                        verify_import_cannot_enter_recording_in_another_tab(browser)
                        verify_stale_publication_keeps_other_tabs_ink(browser)
                        # Every static ES module in the release must be served by the host.
                        for module in sorted((ROOT/"dist/web").glob("*.js")):
                            response=pc.request.get(ORIGIN+"/"+module.name)
                            assert response.ok, f"Missing browser module: {module.name}"
                            assert "javascript" in response.headers.get("content-type",""), module.name
                            assert response.body()==module.read_bytes(), module.name
                        pc.locator(".handwriting-tools > summary").click()
                        expect(pc.locator("#handwriting-model")).to_have_value("glyph")
                        pc.locator("#handwriting-model-next").click()
                        expect(pc.locator("#handwriting-model")).to_have_value("mnist")
                        pc.locator("#handwriting-model-next").click()
                        expect(pc.locator("#handwriting-model")).to_have_value("sequence")
                        pc.locator("#handwriting-model-next").click()
                        expect(pc.locator("#handwriting-model")).to_have_value("glyph")
                        # Adaptive input uses the existing persistent operation and history path.
                        ink_ctx=browser.new_context(ignore_https_errors=True,viewport={"width":1440,"height":900})
                        ink=ink_ctx.new_page()
                        ink.on("pageerror",lambda error: errors.append(str(error)))
                        ink.goto(ORIGIN)
                        expect(ink.locator("#status")).to_contain_text("Готово",timeout=15000)
                        ink.locator(".advanced > summary").click()
                        ink.locator("#adaptive-geometry").check()
                        ink.locator(".advanced > summary").click()
                        stroke(ink,.3,.4,.7,.4)
                        count_local(ink,3)
                        expect(ink.locator("#status")).to_contain_text("Фигура распознана")
                        initial=journal(ink)
                        assert len(initial)==3
                        assert sorted(packet[1] for packet in initial)==[1,1,6]
                        ink.locator("#undo-edit").click()
                        count_local(ink,5)
                        ink.locator("#redo-edit").click()
                        count_local(ink,7)
                        ink.reload()
                        expect(ink.locator("#status")).to_contain_text("Готово",timeout=15000)
                        assert len(journal(ink))==7
                        assert all(packet in journal(ink) for packet in initial)
                        ink_ctx.close()
                        # Automatic handwriting uses real WASM recognition and grouped undo.
                        smart_ctx=browser.new_context(ignore_https_errors=True,viewport={"width":1440,"height":900})
                        smart=smart_ctx.new_page()
                        smart.on("pageerror",lambda error: errors.append(str(error)))
                        smart.goto(ORIGIN)
                        expect(smart.locator("#status")).to_contain_text("Готово",timeout=15000)
                        smart.locator(".handwriting-tools > summary").click()
                        smart.locator("#handwriting-alphabet").select_option("0")
                        smart.locator("#smart-writing").click()
                        expect(smart.locator("#handwriting-model")).to_have_value("mnist")
                        result=smart.evaluate("""async()=>{
                          const {ModelPacks}=await import('./handwriting-pack.js');
                          const packs=new ModelPacks(()=>import('./htr-runtime.js'));
                          try{return await packs.recognizeDigit([[{x:8,y:0},{x:0,y:0},{x:0,y:5},{x:5,y:5},{x:8,y:7},{x:6,y:10},{x:0,y:10}]]);}
                          finally{await packs.release();}
                        }""")
                        assert result and all(v["label"].isdigit() for v in result), result
                        smart.locator("#handwriting-model").select_option("glyph")
                        box=smart.locator("#board").bounding_box()
                        # A single physical unit on both axes preserves the
                        # glyph geometry regardless of viewport aspect ratio.
                        def smart_glyph(points, offset=0):
                            unit=min(box["width"],box["height"])*.012
                            x=box["x"]+box["width"]*.43+offset
                            y=box["y"]+box["height"]*.35
                            smart.mouse.move(x+points[0][0]*unit,y+points[0][1]*unit)
                            smart.mouse.down()
                            for px,py in points[1:]:
                                smart.mouse.move(x+px*unit,y+py*unit,steps=8)
                            smart.mouse.up()
                        smart_glyph([(1,3),(4,0),(4,10)])
                        expect(smart.locator("#smart-writing-status")).to_contain_text("Распознано: 1",timeout=15000)
                        count_local(smart,2)
                        assert len(journal(smart))==2
                        first=[p for p in journal(smart) if p[1]==11]
                        assert len(first)==1
                        assert bytes(replacement_texts(first[0],1,1)[0][103:104])==b"1"
                        expect(smart.locator("#text-dialog")).not_to_be_visible()
                        smart.locator("#undo-edit").click()
                        count_local(smart,3)
                        assert replacement_texts(journal(smart, ordered=True)[-1],1,1)[0][74]==0
                        smart.locator("#redo-edit").click()
                        count_local(smart,4)
                        assert replacement_texts(journal(smart, ordered=True)[-1],1,1)[0][74]==1
                        smart_glyph([(8,0),(0,0),(0,5),(5,5),(8,7),(6,10),(0,10)],offset=100)
                        expect(smart.locator("#smart-writing-status")).to_contain_text("Распознано: 5",timeout=15000)
                        count_local(smart,6)
                        smart.reload()
                        expect(smart.locator("#status")).to_contain_text("Готово",timeout=15000)
                        assert len(journal(smart))==6
                        # Explicit smart mode survives reload; settings remain collapsed.
                        expect(smart.locator("#smart-writing")).to_have_attribute("aria-pressed","true")
                        smart.locator(".handwriting-tools > summary").click()
                        # Independent spatial groups must not collapse into one text object.
                        smart.locator("#handwriting-learn").check()
                        smart.locator("#color").fill("#bc1234")
                        smart.locator(".advanced > summary").click()
                        smart.locator("#width").fill("12")
                        expect(smart.locator("#width")).to_have_value("12")
                        smart.locator(".advanced > summary").click()
                        expect(smart.locator("#smart-writing")).to_have_attribute("aria-pressed","true")
                        smart.locator("#handwriting-model").select_option("glyph")
                        box=smart.locator("#board").bounding_box()
                        smart_glyph([(1,3),(4,0),(4,10)],offset=-65)
                        count_local(smart,7)
                        smart_glyph([(8,0),(0,0),(0,5),(5,5),(8,7),(6,10),(0,10)],offset=65)
                        expect(smart.locator("#smart-writing-status")).to_contain_text("Распознано: 1 5",timeout=15000)
                        count_local(smart,9)
                        assert len(journal(smart))==9
                        groups=[p for p in journal(smart) if p[1]==11 and p[42:44]==[2,0]]
                        assert len(groups)==1
                        styled=replacement_texts(groups[0],2,2)
                        assert all(p[8296:8300]==[188,18,52,255] for p in styled)
                        assert len(styled)==2
                        assert all(p[8295]==2 and int.from_bytes(bytes(p[8308:8316]),"little")!=0 for p in styled)
                        metrics=smart.evaluate("""async packets=>{
                          const {drawText,exportPageSvg,inkFontWeight}=await import("./renderer.js");
                          const {decodeText}=await import("./bridge.js");
                          const buffers=packets.map(bytes=>new Uint8Array(bytes).buffer);
                          const svg=exportPageSvg({displayPackets:()=>[],textPackets:()=>buffers});
                          if(!svg.includes("#bc1234ff"))throw Error("SVG lost color");
                          return buffers.map(packet=>{
                            const canvas=document.createElement("canvas");
                            canvas.width=1600;canvas.height=1200;
                            const ctx=canvas.getContext("2d",{willReadFrequently:true});
                            drawText(ctx,packet,1);
                            const data=ctx.getImageData(0,0,1600,1200).data;
                            let left=1600,right=-1;
                            for(let i=3;i<data.length;i+=4)if(data[i]>32){
                              const x=(i>>2)%1600;left=Math.min(left,x);right=Math.max(right,x);
                            }
                            const t=decodeText(packet);
                            if(t.ink.penWidth!==12||!svg.includes('font-weight="'+inkFontWeight(t.ink.penWidth,t.size)+'"'))throw Error("Pen style lost");
                            return [t.ink.width,right-left+1,left-t.x];
                          });
                        }""",styled)
                        for width,actual,offset in metrics:
                            assert width>0 and abs(actual-width)<=3 and abs(offset)<=3, metrics
                        smart.locator("#undo-edit").click()
                        count_local(smart,10)
                        assert all(p[74]==0 for p in replacement_texts(journal(smart, ordered=True)[-1],2,2))
                        smart.locator("#redo-edit").click()
                        count_local(smart,11)
                        assert all(p[74]==1 for p in replacement_texts(journal(smart, ordered=True)[-1],2,2))
                        smart.locator("#handwriting-alphabet").select_option("2")
                        expect(smart.locator("#handwriting-model")).to_have_value("sequence")
                        smart_glyph([(0,10),(4,0),(8,10)])
                        smart.wait_for_function("() => !document.getElementById('text-edit').disabled")
                        smart_glyph([(2,6),(6,6)])
                        expect(smart.locator("#smart-writing-status")).to_contain_text("Распознано: А",timeout=15000)
                        smart.locator("#text-edit").click()
                        smart.locator("#text-list").select_option(label="А")
                        smart.locator("#text-list-open").click()
                        smart.locator("#text-content").fill("Л")
                        smart.locator("#text-save").click()
                        expect(smart.locator("#handwriting-profile-count")).to_have_text("Образцов: 1")
                        smart.reload()
                        expect(smart.locator("#status")).to_contain_text("Готово",timeout=15000)
                        expect(smart.locator("#handwriting-profile-count")).to_have_text("Образцов: 1")
                        expect(smart.locator("#smart-writing")).to_have_attribute("aria-pressed","true")
                        smart.locator(".handwriting-tools > summary").click()
                        smart.locator("#handwriting-learn").check()
                        smart.locator("#handwriting-alphabet").select_option("2")
                        box=smart.locator("#board").bounding_box()
                        smart_glyph([(0,10),(4,0),(8,10)])
                        smart.wait_for_function("() => !document.getElementById('text-edit').disabled")
                        smart_glyph([(2,6),(6,6)])
                        expect(smart.locator("#smart-writing-status")).to_contain_text("Распознано: Л",timeout=15000)
                        smart.locator("#handwriting-reset").click()
                        expect(smart.locator("#handwriting-profile-count")).to_have_text("Образцов: 0")
                        smart_ctx.close()
                        # Real native MediaRecorder on Chromium's synthetic microphone.
                        voice_ctx=browser.new_context(ignore_https_errors=True,permissions=["microphone"],viewport={"width":1440,"height":900})
                        voice=voice_ctx.new_page()
                        voice.on("pageerror",lambda error: errors.append(str(error)))
                        voice.goto(ORIGIN)
                        expect(voice.locator("#status")).to_contain_text("Готово",timeout=15000)
                        voice.locator(".advanced > summary").click()
                        voice.locator("#recording-voice").check()
                        voice.once("dialog",lambda dialog: dialog.accept("Voice lesson"))
                        voice.locator("#recording-toggle").click()
                        expect(voice.locator("#voice-indicator")).to_be_visible()
                        voice.wait_for_timeout(1400)
                        stroke(voice,.4,.4,.6,.45);count_local(voice,1)
                        voice.wait_for_timeout(1200)
                        voice.locator("#recording-toggle").click()
                        expect(voice.locator("#voice-indicator")).not_to_be_visible()
                        expect(voice.locator("#status")).to_contain_text("Запись занятия сохранена")
                        info=voice.evaluate("""async()=>{
                          const s=await import('./storage.js'),db=await s.openStorage();
                          try{const r=(await s.listRecordings(db)).recordings[0],lesson=await s.loadRecording(db,r.id);
                            return {state:lesson.record.voice.state,size:lesson.record.voice.blob.size,count:lesson.record.voice.count,offset:lesson.record.voice.offset,ended:lesson.record.voice.ended,elapsed:lesson.elapsed};
                          }finally{db.close();}
                        }""")
                        assert info["state"]=="complete" and info["size"]>0 and info["count"]>=2
                        assert info["offset"]<=info["elapsed"][0]<=info["ended"]
                        voice.locator("#recordings-open").click()
                        voice.locator("#recordings-list").select_option(index=0)
                        voice.locator("#recordings-play").click()
                        expect(voice.locator("#playback-voice-status")).to_have_text("Голос преподавателя")
                        voice.locator("#playback-play").click()
                        wait_voice_position(voice,0.1)
                        expect(voice.locator("#playback-status")).to_have_text("1 / 1 операций",timeout=10000)
                        voice.locator("#playback-close").click()
                        assert voice.locator("#playback-voice").evaluate("(a)=>a.paused")
                        voice.locator("#recordings-open").click()
                        voice.locator("#recordings-list").select_option(index=0)
                        with voice.expect_download() as voice_download:
                            voice.locator("#recordings-export").click()
                        voice_file=d/"voice.uibr"
                        voice_download.value.save_as(voice_file)
                        voice.reload()
                        expect(voice.locator("#status")).to_contain_text("Готово",timeout=15000)
                        voice.locator(".advanced > summary").click()
                        voice.locator("#recording-import").set_input_files(voice_file)
                        expect(voice.locator("#playback-voice-status")).to_have_text("Голос преподавателя")
                        voice.locator("#playback-play").click()
                        wait_voice_position(voice,0.1)
                        voice.locator("#playback-close").click()
                        voice.locator("#recordings-open").click()
                        voice.locator("#recordings-list").select_option(index=0)
                        voice.locator("#recordings-edit").click()
                        voice.locator("#montage-name").fill("Voice montage")
                        voice.locator("#montage-start").fill("0.5")
                        voice.locator("#montage-end").fill("1.2")
                        voice.locator("#montage-add").click()
                        with voice.expect_download() as montage_download:
                            voice.locator("#montage-export").click()
                        montage_file=d/"voice-montage.uibr"
                        montage_download.value.save_as(montage_file)
                        voice.locator("#montage-close").click()
                        voice.locator("#recording-import").set_input_files(montage_file)
                        expect(voice.locator("#playback-description")).to_contain_text("Voice montage")
                        expect(voice.locator("#playback-voice-status")).to_have_text("Голос преподавателя")
                        voice.locator("#playback-play").click()
                        wait_voice_position(voice,1.2)
                        expect(voice.locator("#playback-status")).to_have_text("1 / 1 операций",timeout=10000)
                        voice.locator("#playback-close").click()
                        assert len(journal(voice))==1
                        voice_ctx.close()
                        # Build history longer than one replay batch, before the room exists.
                        pc.locator("#pen-tool").click()
                        for i in range(20):
                            y=.25+i*.02
                            stroke(pc,.36,y,.60,y+.01)
                            count_local(pc,i+1)
                        pc.locator("#marker-tool").click()
                        stroke(pc,.42,.3,.58,.52);count_local(pc,21)
                        # Library documents keep separate canonical journals and reload identity.
                        original=journal(pc)
                        pc.locator(".advanced > summary").click()
                        pc.locator("#library-open").click()
                        pc.once("dialog",lambda dialog: dialog.accept("Library copy"))
                        with pc.expect_navigation():
                            pc.locator("#library-copy").click()
                        expect(pc.locator("#status")).to_contain_text("Готово",timeout=15000)
                        assert journal(pc)==original
                        copy_id=pc.evaluate("sessionStorage.getItem('uib-local-document')")
                        assert copy_id and copy_id!="default"
                        pc.locator(".advanced > summary").click()
                        pc.locator("#library-open").click()
                        pc.once("dialog",lambda dialog: dialog.accept("Independent board"))
                        with pc.expect_navigation():
                            pc.locator("#library-new").click()
                        expect(pc.locator("#status")).to_contain_text("Готово",timeout=15000)
                        assert journal(pc)==[]
                        pc.locator(".advanced > summary").click()
                        pc.locator("#library-open").click()
                        pc.locator("#library-list").select_option(copy_id)
                        pc.locator("#library-archive").click()
                        expect(pc.locator("#library-list option[value='"+copy_id+"']")).to_have_count(0)
                        pc.locator("#library-archived").check()
                        pc.locator("#library-list").select_option(copy_id)
                        pc.locator("#library-archive").click()
                        expect(pc.locator("#library-list option[value='"+copy_id+"']")).to_have_count(0)
                        pc.locator("#library-archived").uncheck()
                        pc.locator("#library-list").select_option("default")
                        with pc.expect_navigation():
                            pc.locator("#library-select").click()
                        expect(pc.locator("#status")).to_contain_text("Готово",timeout=15000)
                        assert journal(pc)==original
                        # Replay is a separate read-only projection of the durable journal.
                        pc.locator(".advanced > summary").click()
                        pc.locator("#playback-open").click()
                        expect(pc.locator("#playback-status")).to_have_text("0 / 21 операций")
                        pc.locator("#playback-position").fill("21")
                        expect(pc.locator("#playback-status")).to_have_text("21 / 21 операций")
                        pc.locator("#playback-position").fill("0")
                        expect(pc.locator("#playback-status")).to_have_text("0 / 21 операций")
                        pc.locator("#playback-speed").select_option("4")
                        pc.locator("#playback-play").click()
                        expect(pc.locator("#playback-status")).to_have_text("21 / 21 операций",timeout=15000)
                        pc.locator("#playback-close").click()
                        expect(pc.locator("#playback-dialog")).not_to_be_visible()
                        expect(pc.locator("#pen-tool")).to_be_enabled()
                        assert journal(pc)==original
                        pc.locator(".advanced > summary").click()
                        # A migrated v2 document preserves its journal and supports durable recording.
                        recording_page=pcctx.new_page()
                        recording_page.on("pageerror",lambda error: errors.append(str(error)))
                        recording_page.goto(ORIGIN)
                        expect(recording_page.locator("#status")).to_contain_text("Готово",timeout=15000)
                        recording_page.evaluate("""async () => {
                          const id='1234567890abcdef1234567890abcdef';
                          const source=await new Promise((ok,fail)=>{
                            const r=indexedDB.open('uib-local-v1');r.onsuccess=()=>ok(r.result);r.onerror=()=>fail(r.error);
                          });
                          const packets=await new Promise((ok,fail)=>{
                            const r=source.transaction('strokes').objectStore('strokes').getAll();
                            r.onsuccess=()=>ok(r.result);r.onerror=()=>fail(r.error);
                          });source.close();
                          const db=await new Promise((ok,fail)=>{
                            const r=indexedDB.open('uib-local-v1-document-'+id,2);
                            r.onupgradeneeded=()=>{r.result.createObjectStore('strokes',{autoIncrement:true});r.result.createObjectStore('localHistory');};
                            r.onsuccess=()=>ok(r.result);r.onerror=()=>fail(r.error);
                          });
                          await new Promise((ok,fail)=>{
                            const tx=db.transaction(['strokes','localHistory'],'readwrite');
                            for(const p of packets)tx.objectStore('strokes').add(p);
                            tx.objectStore('localHistory').put({undo:[],redo:[]},'current');
                            tx.oncomplete=ok;tx.onabort=()=>fail(tx.error);
                          });db.close();sessionStorage.setItem('uib-local-document',id);
                        }""")
                        recording_page.reload()
                        expect(recording_page.locator("#status")).to_contain_text("Готово",timeout=15000)
                        assert journal(recording_page)==original
                        recording_page.locator(".advanced > summary").click()
                        recording_page.once("dialog",lambda dialog: dialog.accept("Recorded lesson"))
                        recording_page.locator("#recording-toggle").click()
                        expect(recording_page.locator("#recording-indicator")).to_be_visible()
                        expect(recording_page.locator("#library-open")).to_be_disabled()
                        expect(recording_page.locator("#pair-create")).to_be_disabled()
                        recording_page.wait_for_timeout(300)
                        stroke(recording_page,.4,.4,.6,.45);count_local(recording_page,22)
                        recording_page.once("dialog",lambda dialog: dialog.accept("Example chapter"))
                        recording_page.locator("#recording-chapter").click()
                        expect(recording_page.locator("#status")).to_contain_text("Глава сохранена")
                        recording_page.reload()
                        expect(recording_page.locator("#status")).to_contain_text("Готово",timeout=15000)
                        expect(recording_page.locator("#recording-indicator")).to_be_visible()
                        recording_page.wait_for_timeout(300)
                        stroke(recording_page,.4,.5,.6,.55);count_local(recording_page,23)
                        recording_page.locator(".advanced > summary").click()
                        recording_page.locator("#recording-toggle").click()
                        expect(recording_page.locator("#recording-indicator")).not_to_be_visible()
                        recorded=journal(recording_page)
                        result=recording_page.evaluate("""async () => {
                          const s=await import('./storage.js');
                          const db=await s.openStorage(null,sessionStorage.getItem('uib-local-document'));
                          try{
                            const list=await s.listRecordings(db);
                            const r=await s.loadRecording(db,list.recordings[0].id);
                            return {active:list.active,baseline:r.baseline,count:r.packets.length,elapsed:r.elapsed,duration:r.record.duration};
                          }finally{db.close();}
                        }""")
                        assert result["active"] is None
                        assert result["baseline"]==21 and result["count"]==23
                        assert 0<result["elapsed"][21]<result["elapsed"][22]<=result["duration"]
                        recording_page.locator("#recordings-open").click()
                        recording_page.locator("#recordings-list").select_option(index=0)
                        recording_page.locator("#recordings-play").click()
                        expect(recording_page.locator("#playback-status")).to_have_text("21 / 23 операций")
                        recording_page.locator("#playback-position").fill("23")
                        expect(recording_page.locator("#playback-status")).to_have_text("23 / 23 операций")
                        recording_page.locator("#playback-close").click()
                        assert journal(recording_page)==recorded
                        recording_page.locator("#recordings-open").click()
                        recording_page.locator("#recordings-list").select_option(index=0)
                        with recording_page.expect_download() as downloaded:
                            recording_page.locator("#recordings-export").click()
                        lesson_file=d/"lesson.uibr"
                        downloaded.value.save_as(lesson_file)
                        assert lesson_file.stat().st_size>40
                        recording_page.locator("#recordings-open").click()
                        recording_page.locator("#recordings-list").select_option(index=0)
                        recording_page.locator("#recordings-edit").click()
                        expect(recording_page.locator("#montage-dialog")).to_be_visible()
                        recording_page.locator("#montage-name").fill("Edited lesson")
                        recording_page.locator("#montage-add").click()
                        expect(recording_page.locator("#montage-status")).to_contain_text("После монтажа: 0.000 сек.")
                        recording_page.locator("#montage-save").click()
                        expect(recording_page.locator("#montage-versions option")).to_have_count(1)
                        recording_page.locator("#montage-close").click()
                        recording_page.reload()
                        expect(recording_page.locator("#status")).to_contain_text("Готово",timeout=15000)
                        recording_page.locator(".advanced > summary").click()
                        recording_page.locator("#recordings-open").click()
                        recording_page.locator("#recordings-list").select_option(index=0)
                        recording_page.locator("#recordings-edit").click()
                        recording_page.locator("#montage-versions").select_option(index=0)
                        recording_page.locator("#montage-version-load").click()
                        expect(recording_page.locator("#montage-name")).to_have_value("Edited lesson")
                        expect(recording_page.locator("#montage-status")).to_contain_text("После монтажа: 0.000 сек.")
                        with recording_page.expect_download() as edited:
                            recording_page.locator("#montage-export").click()
                        edited_file=d/"edited.uibr"
                        edited.value.save_as(edited_file)
                        recording_page.locator("#montage-preview").click()
                        expect(recording_page.locator("#playback-status")).to_have_text("21 / 23 операций")
                        recording_page.locator("#playback-play").click()
                        expect(recording_page.locator("#playback-status")).to_have_text("23 / 23 операций")
                        recording_page.locator("#playback-close").click()
                        assert journal(recording_page)==recorded
                        recording_page.locator("#recordings-open").click()
                        recording_page.locator("#recordings-list").select_option(index=0)
                        with recording_page.expect_download() as unchanged:
                            recording_page.locator("#recordings-export").click()
                        original_again=d/"original-again.uibr"
                        unchanged.value.save_as(original_again)
                        assert original_again.read_bytes()==lesson_file.read_bytes()
                        pc.locator(".advanced > summary").click()
                        pc.locator("#recording-import").set_input_files(edited_file)
                        expect(pc.locator("#playback-description")).to_contain_text("Edited lesson")
                        expect(pc.locator("#playback-status")).to_have_text("21 / 23 операций")
                        pc.locator("#playback-position").fill("23")
                        expect(pc.locator("#playback-status")).to_have_text("23 / 23 операций")
                        pc.locator("#playback-close").click()
                        expect(pc.locator("#pen-tool")).to_be_enabled()
                        pc.locator("#recording-import").set_input_files(lesson_file)
                        expect(pc.locator("#playback-status")).to_have_text("21 / 23 операций")
                        expect(pc.locator("#playback-chapters")).to_be_visible()
                        pc.locator("#playback-chapters").select_option("0")
                        expect(pc.locator("#playback-status")).to_have_text("22 / 23 операций")
                        pc.locator("#playback-position").fill("23")
                        expect(pc.locator("#playback-status")).to_have_text("23 / 23 операций")
                        pc.locator("#playback-close").click()
                        pc.locator(".advanced > summary").click()
                        recording_page.locator("#recordings-open").click()
                        recording_page.locator("#recordings-list").select_option(index=0)
                        recording_page.locator("#recordings-days").select_option("7")
                        recording_page.locator("#recordings-retention").click()
                        expect(recording_page.locator("#recordings-status")).to_have_text("Изменения сохранены")
                        recording_page.once("dialog",lambda dialog: dialog.accept())
                        recording_page.locator("#recordings-delete").click()
                        expect(recording_page.locator("#recordings-list option")).to_have_count(0)
                        assert journal(recording_page)==recorded
                        recording_page.close()
                        assert journal(pc)==original
                        # Hold the owner's transport until the phone has joined.
                        # This must not delay QR display or expose an empty journal.
                        pc.evaluate("""() => {
                          const send=WebSocket.prototype.send;
                          window.releaseOwner=()=>{
                            window.holdOwner=false;
                            for(const [socket,value] of window.heldOwner.splice(0))send.call(socket,value);
                          };
                          window.holdOwner=true;window.heldOwner=[];
                          WebSocket.prototype.send=function(value){
                            if(window.holdOwner){window.heldOwner.push([this,value]);return;}
                            send.call(this,value);
                          };
                        }""")
                        qr_start=time.monotonic()
                        with pc.expect_response(lambda r:r.request.method=="POST" and r.url.endswith("/operator/board"),timeout=15000) as response:
                            pc.locator("#pair-create").click()
                        invite=response.value.json()["invite"]["url"]
                        expect(pc.locator("#pair-result")).to_be_visible(timeout=5000)
                        assert time.monotonic()-qr_start<5, "QR waited for owner transport"
                        # The document is loaded from loopback, but the browser
                        # reports offline before the first invite admission request.
                        # Returning online must claim the original link once.
                        offline_join="""(() => {
                          if(!new URLSearchParams(location.hash.slice(1)).has("pair"))return;
                          let available=false;
                          Object.defineProperty(navigator,"onLine",{get:()=>available});
                          window.releaseInviteNetwork=()=>{
                            available=true;
                            window.dispatchEvent(new Event("online"));
                          };
                        })()"""
                        cancelled_context=browser.new_context(ignore_https_errors=True,viewport={"width":1440,"height":900})
                        try:
                            cancelled=cancelled_context.new_page()
                            cancelled.add_init_script(offline_join)
                            post_cancel_requests=[]
                            cancelled.on("request", lambda r: post_cancel_requests.append(r.url)
                                         if r.method=="POST" and r.url.endswith(("/join","/resume")) else None)
                            cancelled.goto(invite)
                            expect(cancelled.locator("#network-status")).to_contain_text("Нет сети · подключение по приглашению",timeout=15000)
                            cancelled.locator(".advanced > summary").click()
                            cancelled.get_by_role("button",name="Отключить",exact=True).click()
                            expect(cancelled.locator("#network-status")).to_contain_text("Связь приостановлена")
                            cancelled.evaluate("window.releaseInviteNetwork()")
                            # Observe the online event and the first retry interval.
                            cancelled.wait_for_timeout(450)
                            assert not post_cancel_requests, "a cancelled initial admission sent a request after reconnect"
                        finally:
                            cancelled_context.close()
                        reload_context=browser.new_context(ignore_https_errors=True,viewport={"width":1440,"height":900})
                        try:
                            before_claim=reload_context.new_page()
                            before_claim.add_init_script(offline_join)
                            after_reload_requests=[]
                            before_claim.on("request", lambda r: after_reload_requests.append(r.url)
                                            if r.method=="POST" and r.url.endswith(("/join","/resume")) else None)
                            before_claim.goto(invite)
                            expect(before_claim.locator("#network-status")).to_contain_text("Нет сети · подключение по приглашению",timeout=15000)
                            assert not after_reload_requests
                            before_claim.reload()
                            expect(before_claim.locator("#connect")).to_have_text("Восстановить связь",timeout=15000)
                            before_claim.wait_for_timeout(450)
                            assert not after_reload_requests, "reload recovered a claim that was never sent"
                            expect(before_claim.locator("#pen-tool")).to_be_disabled()
                        finally:
                            reload_context.close()
                        pending_context=browser.new_context(ignore_https_errors=True,viewport={"width":1440,"height":900})
                        try:
                            pending=pending_context.new_page()
                            pending.add_init_script("""(() => {
                              const request=window.fetch.bind(window);
                              window.joinProbe={count:0,aborted:false,recoveries:0};
                              window.fetch=(url,options)=>{
                                const path=new URL(url,location.href).pathname;
                                if(path.endsWith("/resume"))window.joinProbe.recoveries++;
                                if(!path.endsWith("/join"))return request(url,options);
                                window.joinProbe.count++;
                                return new Promise((resolve,reject)=>{
                                  options.signal.addEventListener("abort",()=>{
                                    window.joinProbe.aborted=true;
                                    reject(options.signal.reason);
                                  },{once:true});
                                });
                              };
                            })()""")
                            pending.goto(invite)
                            pending.wait_for_function("() => window.joinProbe.count === 1",timeout=15000)
                            assert pending.evaluate("JSON.parse(sessionStorage.getItem('uib-board-session')).connected"), "an issued claim must remain recoverable on reload"
                            pending.locator(".advanced > summary").click()
                            pending.get_by_role("button",name="Отключить",exact=True).click()
                            pending.wait_for_function("() => window.joinProbe.aborted",timeout=3000)
                            pending.evaluate("window.dispatchEvent(new Event('online'))")
                            expect(pending.locator("#network-status")).to_contain_text("Связь приостановлена")
                            pending.wait_for_timeout(450)
                            assert pending.evaluate("window.joinProbe") == {"count":1,"aborted":True,"recoveries":0}
                        finally:
                            pending_context.close()
                        phone.add_init_script(offline_join)
                        # Let the real HTTPS host accept the invitation and deliver
                        # its session cookie, but keep the one-use reply away from UI.
                        phone.add_init_script("""(() => {
                          const request=window.fetch.bind(window);
                          window.joinReplyHeld=false;
                          window.fetch=async (url,options)=>{
                            const response=await request(url,options);
                            if(!new URL(url,location.href).pathname.endsWith("/join")||!response.ok)return response;
                            window.joinReplyHeld=true;
                            return new Promise((resolve,reject)=>{
                              const signal=options.signal;
                              if(signal.aborted)reject(signal.reason);
                              else signal.addEventListener("abort",()=>reject(signal.reason),{once:true});
                            });
                          };
                        })()""")
                        invite_attempts=[]
                        phone.on("request", lambda r: invite_attempts.append(r.url.rsplit("/",1)[-1])
                                 if r.method=="POST" and r.url.endswith(("/join","/resume")) else None)
                        phone.goto(invite)
                        expect(phone.locator("#network-status")).to_contain_text("Нет сети · подключение по приглашению",timeout=15000)
                        assert not phone.evaluate("Boolean(location.hash)"), "the invitation leaked into history"
                        assert not invite_attempts, "the offline preflight consumed or sent the invitation"
                        with phone.expect_response(lambda r:r.request.method=="POST" and r.url.endswith("/join"),timeout=15000) as joined:
                            phone.evaluate("window.releaseInviteNetwork()")
                        assert joined.value.ok
                        phone.wait_for_function("() => window.joinReplyHeld")
                        assert invite_attempts==["join"]
                        expect(phone.locator("#board")).to_have_class("restoring")
                        expect(phone.locator("#pen-tool")).to_be_disabled()
                        with phone.expect_response(lambda r:r.request.method=="POST" and r.url.endswith("/resume"),timeout=15000) as resumed:
                            phone.reload()
                        assert resumed.value.ok, "the accepted claim did not survive reload"
                        assert invite_attempts==["join","resume"], invite_attempts
                        expect(phone.locator("#board")).to_have_class("restoring",timeout=15000)
                        expect(phone.locator("#pen-tool")).to_be_disabled()
                        phone.wait_for_timeout(1200)
                        expect(phone.locator("#board")).to_have_class("restoring")
                        pc.evaluate("window.releaseOwner()")
                        expect(phone.locator("#board")).not_to_have_class("restoring",timeout=45000)
                        assert len(journal(phone))==21, "incomplete first publication"
                        expect(phone.locator("#pen-tool")).to_be_enabled(timeout=45000)
                        n=converge(pc,phone,21)
                        rail=phone.locator(".tools").bounding_box()
                        board=phone.locator("#board").bounding_box()
                        assert rail["width"]<=56 and board["x"]>=rail["x"]+rail["width"]-2
                        assert board["height"]>=300, board
                        phone.locator("#mobile-menu").click()
                        expect(phone.locator("#mobile-menu")).to_have_attribute("aria-expanded","true")
                        expect(phone.locator("#page-list")).to_be_visible()
                        expect(phone.locator(".handwriting-tools > summary")).to_be_visible()
                        assert phone.locator("#board").bounding_box()==board
                        phone.locator(".handwriting-tools > summary").click()
                        expect(phone.locator("#handwriting-model")).to_be_visible()
                        phone.locator("#mobile-menu-close").click()
                        expect(phone.locator("#tool-drawer")).not_to_be_visible()
                        assert phone.locator("#board").bounding_box()==board
                        phone.set_viewport_size({"width":844,"height":280})
                        for tool in ["mobile-menu","pen-tool","marker-tool","segment-mode","select-mode"]:
                            box=phone.locator("#"+tool).bounding_box()
                            assert box and box["y"]>=0 and box["y"]+box["height"]<=280, (tool,box)
                            expect(phone.locator("#"+tool)).to_be_in_viewport(ratio=1)
                        phone.set_viewport_size({"width":844,"height":390})
                        phone.locator("#pen-tool").click()
                        stroke(phone,.50,.50,.99,.50,touch=True);n=converge(pc,phone,n+1)
                        before=len(journal(phone))
                        stroke(phone,.01,.40,.01,.60,touch=True)
                        phone.wait_for_timeout(300)
                        assert len(journal(phone))==before
                        phone.locator("#pen-tool").click()
                        stroke(phone,.42,.30,.58,.60,touch=True);n=converge(pc,phone,n+1)
                        phone.locator("#marker-tool").click()
                        stroke(phone,.45,.32,.56,.58,touch=True);n=converge(pc,phone,n+1)
                        pc.locator("#tool").select_option("3")
                        stroke(pc,.40,.35,.59,.65);n=converge(pc,phone,n+1)
                        pc.locator("#undo-edit").click();n=converge(pc,phone,n+1)
                        phone.set_viewport_size({"width":390,"height":844})
                        expect(phone.locator("body")).to_have_class(__import__("re").compile("forced-landscape"))
                        phone.locator("#mobile-menu").click()
                        expect(phone.locator("#tool-drawer")).to_be_visible()
                        phone.locator("#mobile-menu-close").click()
                        phone.locator("#pen-tool").click()
                        stroke(phone,.45,.35,.55,.65,touch=True);n=converge(pc,phone,n+1)
                        phone.reload()
                        expect(phone.locator("#pen-tool")).to_be_enabled(timeout=45000)
                        converge(pc,phone,n)
                        # Keep drawing on the owner device while it is truly
                        # offline. The guest must not see an edit until transport
                        # returns, and must then receive it without duplication.
                        before_offline=journal(phone)
                        pcctx.set_offline(True)
                        expect(pc.locator("#board")).to_have_attribute("data-sync","offline",timeout=10000)
                        expect(pc.locator("#pen-tool")).to_be_enabled()
                        pc.locator("#pen-tool").click()
                        stroke(pc,.34,.29,.62,.40)
                        count_local(pc,n+1)
                        assert len(journal(pc))==n+1
                        assert journal(phone)==before_offline
                        pcctx.set_offline(False)
                        expect(pc.locator("#board")).to_have_attribute("data-sync","ready",timeout=45000)
                        n=converge(pc,phone,n+1)
                        owner_recovered=journal(pc)
                        phone.reload()
                        expect(phone.locator("#board")).to_have_attribute("data-sync","ready",timeout=45000)
                        assert journal(phone)==owner_recovered
                        # The writing device owns recognition; the other peer
                        # must display the canonical text without re-recognizing.
                        phone.set_viewport_size({"width":844,"height":390})
                        expect(phone.locator("#smart-writing")).to_be_in_viewport(ratio=1)
                        phone.locator("#smart-writing").click()
                        expect(phone.locator("#handwriting-model")).to_have_value("mnist")
                        # Use the pinned deterministic glyph fixture for exact
                        # transaction assertions, independently of model accuracy.
                        phone.locator("#mobile-menu").click()
                        phone.locator(".handwriting-tools > summary").click()
                        phone.locator("#handwriting-model").select_option("glyph")
                        phone.locator("#color").fill("#bc1234")
                        phone.locator(".advanced > summary").click()
                        phone.locator("#width").fill("12")
                        expect(phone.locator("#width")).to_have_value("12")
                        phone.locator(".advanced > summary").click()
                        phone.locator("#mobile-menu-close").click()
                        box=phone.locator("#board").bounding_box()
                        unit=min(box["width"],box["height"])*.012
                        x=box["x"]+box["width"]*.43
                        y=box["y"]+box["height"]*.35
                        cdp=phone.context.new_cdp_session(phone)
                        try:
                            cdp.send("Input.dispatchTouchEvent",{"type":"touchStart","touchPoints":[{"x":x+unit,"y":y+3*unit}]})
                            for ax,ay,bx,by in [(1,3,4,0),(4,0,4,10)]:
                                for i in range(1,9):
                                    cdp.send("Input.dispatchTouchEvent",{"type":"touchMove","touchPoints":[{"x":x+(ax+(bx-ax)*i/8)*unit,"y":y+(ay+(by-ay)*i/8)*unit}]})
                            cdp.send("Input.dispatchTouchEvent",{"type":"touchEnd","touchPoints":[]})
                        finally:
                            cdp.detach()
                        expect(phone.locator("#smart-writing-status")).to_contain_text("Распознано: 1",timeout=20000)
                        before_smart=n
                        n=converge(pc,phone,n+2)
                        assert n==before_smart+2, "duplicate recognition or missing atomic replacement"
                        groups=[p for p in journal(pc) if p[1]==11]
                        assert len(groups)==1
                        styled=replacement_texts(groups[0],1,1)
                        assert styled[0][8296:8300]==[188,18,52,255]
                        assert len(styled)==1 and bytes(styled[0][103:104])==b"1", styled
                        assert styled[0][8295]==2
                        assert pc.evaluate("""async bytes=>{const {decodeText}=await import("./bridge.js");return decodeText(new Uint8Array(bytes).buffer).ink.penWidth;}""",styled[0])==12
                        pc.locator("#text-edit").click()
                        expect(pc.locator("#text-list option").filter(has_text="1")).to_have_count(1)
                        pc.locator("#text-list-close").click()
                        phone.locator("#undo-edit").click()
                        n=converge(pc,phone,n+1)
                        assert replacement_texts(journal(pc, ordered=True)[-1],1,1)[0][74]==0
                        phone.locator("#redo-edit").click()
                        n=converge(pc,phone,n+1)
                        assert replacement_texts(journal(pc, ordered=True)[-1],1,1)[0][74]==1
                        phone.reload()
                        expect(phone.locator("#board")).to_have_attribute("data-sync","ready",timeout=45000)
                        expect(phone.locator("#smart-writing")).to_have_attribute("aria-pressed","true")
                        converge(pc,phone,n)
                        pc.close()
                        phone.reload()
                        expect(phone.locator("#board")).to_have_attribute("data-sync","ready",timeout=45000)
                        assert len(journal(phone))==n, "owner offline recovery lost operations"
                        # Inject a conflict response at the real socket boundary
                        # before the host sees the new, durably stored operation.
                        sockets=[]
                        conflict=[False]
                        def intercept_room(socket):
                            upstream=socket.connect_to_server()
                            sockets.append(socket)
                            def forward(packet):
                                if conflict[0] and isinstance(packet,bytes) and len(packet)>=34 and packet[1]==11:
                                    conflict[0]=False
                                    socket.send("ink-conflict:"+packet[18:34].hex())
                                else:
                                    upstream.send(packet)
                            socket.on_message(forward)
                        phone.route_web_socket("**/room/**",intercept_room)
                        phone.reload()
                        expect(phone.locator("#board")).to_have_attribute("data-sync","ready",timeout=45000)
                        assert len(sockets)==1
                        conflict[0]=True
                        phone.locator("#undo-edit").click()
                        expect(phone.locator("#network-status")).to_contain_text("Конфликт преобразования")
                        pending=journal(phone,ordered=True)
                        assert len(pending)==n+1 and pending[-1][1]==11
                        phone.reload()
                        expect(phone.locator("#network-status")).to_contain_text("Конфликт преобразования")
                        phone.evaluate("window.dispatchEvent(new Event('pageshow'))")
                        assert len(sockets)==1 and journal(phone,ordered=True)==pending
                        # Keep a portable, byte-for-byte copy without reconnecting
                        # or overwriting the shared room or an existing local board.
                        phone.locator("#mobile-menu").click()
                        phone.locator("#conflict-library-copy").click()
                        expect(phone.locator("#status")).to_contain_text("Копия сохранена")
                        copied=phone.evaluate("""async () => {
                            const {listDocuments,openStorage,listPackets}=await import("./storage.js");
                            const copies=(await listDocuments()).filter(d=>d.name==="Копия после конфликта");
                            if(copies.length!==1)throw new Error("expected one independent document");
                            const db=await openStorage(null,copies[0].id);
                            try{return (await listPackets(db)).map(p=>Array.from(new Uint8Array(p)));}
                            finally{db.close();}
                        }""")
                        assert copied==pending, "Library copy changed the durable packet bytes"
                        assert len(sockets)==1 and journal(phone,ordered=True)==pending
                        recovered=phone.context.new_page()
                        try:
                            recovered.goto(ORIGIN)
                            expect(recovered.locator("#status")).to_contain_text("Готово",timeout=15000)
                            recovered.locator("#mobile-menu").click()
                            recovered.locator(".advanced > summary").click()
                            recovered.locator("#library-open").click()
                            recovered.locator("#library-list").select_option(label="Копия после конфликта")
                            with recovered.expect_navigation():
                                recovered.locator("#library-select").click()
                            expect(recovered.locator("#status")).to_contain_text("Готово",timeout=15000)
                            assert journal(recovered,ordered=True)==pending, "Library could not reopen the conflict copy"
                            assert recovered.evaluate("!sessionStorage.getItem('uib-board-session')")
                        finally:
                            recovered.close()
                        with phone.expect_download() as downloaded:
                            phone.get_by_role("button", name="Сохранить локальную копию UIB").click()
                        backup=ART/"conflicted-board.uib"
                        downloaded.value.save_as(backup)
                        local_ctx=browser.new_context(ignore_https_errors=True)
                        try:
                            local=local_ctx.new_page()
                            local.goto(ORIGIN)
                            expect(local.locator("#status")).to_contain_text("Готово",timeout=15000)
                            archived = backup.read_bytes()
                            broken = ART/"truncated-board.uib"
                            broken.write_bytes(archived[:-1])
                            local.locator("#document-import").set_input_files(broken)
                            expect(local.locator("#status")).to_contain_text("Импорт:")
                            assert not journal(local), "Corrupt archive wrote a partial document"
                            local.locator("#document-import").set_input_files(backup)
                            expect(local.locator("#status")).to_contain_text("Документ импортирован")
                            expect(local.locator("#document-import")).to_be_disabled()
                            assert journal(local,ordered=True)==pending, "Local copy lost or reordered operations"
                            local.reload()
                            expect(local.locator("#status")).to_contain_text("Готово",timeout=15000)
                            assert journal(local,ordered=True)==pending, "Imported copy did not survive reload"
                            expect(local.locator("#document-import")).to_be_disabled()
                            # The durable guard still owns the no-overwrite check.
                            # Another tab may have stale empty UI state.
                            local.evaluate("""async bytes=>{
                                const {openStorage,decodeDocument,importEmptyDocument}=await import("./storage.js");
                                const db=await openStorage();
                                try{
                                    await importEmptyDocument(db,decodeDocument(new Uint8Array(bytes).buffer));
                                    throw new Error("Existing board accepted an overwrite");
                                }catch(error){if(!String(error.message).includes("пустую"))throw error;}
                                finally{db.close();}
                            }""",list(archived))
                            assert journal(local,ordered=True)==pending, "New import changed an occupied board"
                        finally:
                            local_ctx.close()
                        assert len(sockets)==1 and journal(phone,ordered=True)==pending
                        phone.locator("#reconnect-now").click()
                        expect(phone.locator("#board")).to_have_attribute("data-sync","ready",timeout=45000)
                        assert len(sockets)==2 and journal(phone,ordered=True)==pending
                        saved=phone.evaluate('JSON.parse(sessionStorage.getItem("uib-board-session"))')
                        assert saved["connected"] and not saved["conflicted"]
                        expect(phone.locator("#conflict-copy")).to_be_hidden()
                        expect(phone.locator("#conflict-library-copy")).to_be_hidden()
                        verify_stale_room_write_is_atomic(phone)
                        verify_committed_room_write_survives_disconnect(phone)
                        verify_large_action_survives_history_rotation(phone)
                        assert not errors,errors
                        print("BROWSER_ACCEPTANCE_OK",n,"identical durable operations; conflict pause survives reload")
                    finally:
                        for name,page in [("pc",pc),("phone",phone)]:
                            try:
                                if not page.is_closed():page.screenshot(path=str(ART/(name+".png")))
                            except Exception:pass
                        browser.close()
            finally:
                host.terminate()
                try:host.wait(timeout=5)
                except subprocess.TimeoutExpired:host.kill();host.wait()

if __name__=="__main__":run()
