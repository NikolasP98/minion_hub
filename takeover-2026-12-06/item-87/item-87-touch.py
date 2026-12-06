import json
import os
import time
from pathlib import Path

out = Path.home() / '.cache/claude-tmp/phone-proof-takeover'
story = 'http://127.0.0.1:6138/iframe.html?viewMode=story&id=components-calendar-bookingdetaildrawer--open-two-services%C2%B7-phone'

def eventually(check, seconds=12):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        value = check()
        if value:
            return value
        time.sleep(.05)
    raise AssertionError(f'Timed out: {check}')

def visible():
    observed = js('({visibility:document.visibilityState,focus:document.hasFocus(),width:innerWidth})')
    assert observed == {'visibility':'visible','focus':True,'width':390}, observed

def open_story(blocked=False):
    goto_url(f'{story}&touch87={time.monotonic_ns()}')
    eventually(lambda: js('document.querySelectorAll(".svc-row").length === 3'), 90)
    js('document.fonts.ready.then(() => true)')
    visible()
    js('''(() => {
      const fetchStory = window.fetch;
      window.item87 = {events:[], writes:[], blockedRead:false};
      window.fetch = async (input, init) => {
        const method = init?.method ?? input?.method ?? 'GET';
        const url = String(input?.url ?? input);
        if (method !== 'GET') {
          window.item87.writes.push({method,url,body:init?.body});
          return Response.json({});
        }
        const response = await fetchStory(input, init);
        if (BLOCKED && url.endsWith('/bookings/b-visit')) {
          const d = await response.json();
          d.visit.members[1].referenced = ['ticket'];
          window.item87.blockedRead = true;
          return Response.json(d);
        }
        return response;
      };
      for (const type of ['pointerdown','pointerup','click']) document.addEventListener(type, e => {
        const button = e.target.closest('[role=menuitem],button');
        window.item87.events.push({type,isTrusted:e.isTrusted,pointerType:e.pointerType,
          visibility:document.visibilityState, role:button?.getAttribute('role'),
          name:button?.getAttribute('aria-label') || button?.textContent.trim()});
      }, true);
    })()'''.replace('BLOCKED', 'true' if blocked else 'false'))

def tap(expression, scroll=False):
    visible()
    if scroll:
        js(f'({expression}).scrollIntoView({{block:"center",behavior:"instant"}})')
    point = js(f'''(() => {{
      const node={expression}; const r=node.getBoundingClientRect();
      const x=r.x+r.width/2,y=r.y+r.height/2;
      return {{x,y,width:r.width,height:r.height,hit:node.contains(document.elementFromPoint(x,y))}};
    }})()''')
    assert point['hit'] and point['height'] >= 44 and point['width'] >= 44, point
    cdp('Input.dispatchTouchEvent', type='touchStart', touchPoints=[{k:point[k] for k in ('x','y')}])
    cdp('Input.dispatchTouchEvent', type='touchEnd', touchPoints=[])
    return point

def open_menu(row):
    target = f'document.querySelectorAll(".svc-row")[{row}].querySelector("[aria-haspopup=menu]")'
    point = tap(target, scroll=True)
    eventually(lambda: js(f'({target}).getAttribute("aria-expanded") === "true"'))
    # Let the portalled menu finish measuring and moving into its final position.
    time.sleep(.3)
    return point, f'document.getElementById(({target}).getAttribute("aria-controls"))'

def menu_item(menu, name):
    return f'[...({menu}).querySelectorAll("[role=menuitem]")].find(e=>e.innerText.trim().startsWith({json.dumps(name)}))'

def trusted_events():
    receipt = js('window.item87')
    assert receipt['events'], receipt
    assert all(e['isTrusted'] and e['pointerType']=='touch' and e['visibility']=='visible' for e in receipt['events']), receipt
    return receipt

if not current_tab() or not js('location.origin === "http://127.0.0.1:6138"'):
    new_tab(story)
activate_tab(current_tab())
cdp('Emulation.setDeviceMetricsOverride',width=390,height=844,deviceScaleFactor=1,mobile=True)
cdp('Emulation.setTouchEmulationEnabled',enabled=True)
cases = []
for row, name, expected in [(0,'Move down',{'reorder':['b-visit-2','b-visit']}),
                            (1,'Move up',{'reorder':['b-visit-2','b-visit']}),
                            (0,'Separate into its own appointment',{'detach':True}),
                            (1,'Remove',None)]:
    open_story()
    trigger, menu = open_menu(row)
    if name == 'Move down':
        capture_screenshot(str(out / 'item-87-menu-touch-390.png'))
    target = tap(menu_item(menu,name))
    if expected is None:
        eventually(lambda: js('document.querySelectorAll("dialog[open]").length === 2'))
        assert js('window.item87.writes.length===0')
    else:
        writes = eventually(lambda: js('window.item87.writes.length ? window.item87.writes : null'))
        assert len(writes)==1 and writes[0]['method']=='POST' and writes[0]['url'].endswith('/group') and json.loads(writes[0]['body'])==expected, writes
    receipt = trusted_events()
    assert any(e['type']=='click' and e['role']=='menuitem' and e['name']==name for e in receipt['events']), receipt
    cases.append(dict(row=row+1,action=name,result=expected or 'confirmation, no write',trigger=trigger,target=target,**receipt))

open_story(blocked=True)
_, menu = open_menu(0)
tap(menu_item(menu,'Move down'))
eventually(lambda: js('window.item87.blockedRead'))
eventually(lambda: js('!!document.querySelectorAll(".svc-row")[1].querySelector("[aria-haspopup=menu]")'))
_, menu = open_menu(1)
blocked = menu_item(menu,'Remove')
detail = js(f'''(() => {{
  const e={blocked}; const reason=e.querySelector('.booking-remove-reason');
  const colors = color => color.match(/[0-9.]+/g).map(Number).slice(0,3).map(x=>color.startsWith('color(srgb')?x*255:x);
  const fg=colors(getComputedStyle(reason).color), bg=colors(getComputedStyle(e.parentElement).backgroundColor);
  const opacity=Number(getComputedStyle(e).opacity);
  const composite=fg.map((v,i)=>v*opacity+bg[i]*(1-opacity));
  const lum = xs=>xs.map(x=>x/255).map(x=>x<=.04045?x/12.92:((x+.055)/1.055)**2.4)
    .reduce((n,v,i)=>n+v*[.2126,.7152,.0722][i],0);
  const a=lum(composite),b=lum(bg);
  return {{disabled:e.getAttribute('aria-disabled'),text:e.innerText.trim(),
    contrast:(Math.max(a,b)+.05)/(Math.min(a,b)+.05),visible:reason.getBoundingClientRect().height>0}};
}})()''')
assert detail['disabled']=='true' and detail['visible'] and detail['contrast']>=4.5 and 'Already paid, invoiced or consumed' in detail['text'], detail
capture_screenshot(str(out / 'item-87-blocked-remove-390.png'))
tap(blocked)
time.sleep(.25)
assert js('window.item87.writes.length===1 && document.querySelectorAll("dialog[open]").length===1')
receipt = trusted_events()
assert any(e['type']=='pointerdown' and e['role']=='menuitem' and e['name'].startswith('Remove') for e in receipt['events']), receipt
(out/'item-87-touch.json').write_text(json.dumps({'runtimeHead':os.environ['ITEM87_HEAD'],'viewport':[390,844], 'cases':cases,
  'blocked':{'visibleReason':detail,'newWritesAfterBlockedTap':0,'confirmationOpened':False,**receipt}},indent=2)+'\n')
print('Four trusted touch paths passed, plus blocked Remove with visible reason and no write')
