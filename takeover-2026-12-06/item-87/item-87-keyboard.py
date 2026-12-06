import base64
import json
import os
import time
import urllib.parse
from PIL import Image

variant = os.environ['PHONE_DRAWER_VARIANT']
output = os.path.expanduser('~/.cache/claude-tmp/phone-proof-takeover/item-87-keyboard-recapture')
os.makedirs(output, exist_ok=True)
base_url = 'http://127.0.0.1:6138/iframe.html?viewMode=story&id='

def eventually(check, timeout=12):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        value = check()
        if value:
            return value
        time.sleep(.05)
    raise AssertionError(f'timed out: {check}')

def visible():
    state = js('({visibility: document.visibilityState, focus: document.hasFocus()})')
    assert state == {'visibility': 'visible', 'focus': True}, state

def key(name, modifiers=0):
    visible()
    press_key(name, modifiers=modifiers)

def open_story(width, *, touch=False):
    # Dedicated headless Chromium only. The default attached tab can be hidden.
    activate_tab(current_tab())
    height = 844 if width == 390 else 900
    cdp('Emulation.setDeviceMetricsOverride', width=width, height=height,
        deviceScaleFactor=1, mobile=touch)
    cdp('Emulation.setTouchEmulationEnabled', enabled=touch)
    story = 'components-calendar-bookingdetaildrawer--open-two-services'
    if width == 390:
        story += '·-phone'
    goto_url(base_url + urllib.parse.quote(story) + '&proof=' + str(time.monotonic_ns()))
    eventually(lambda: js('document.querySelectorAll(".svc-row").length === 3'), 60)
    js('document.fonts.ready.then(() => true)')
    visible()

def screenshot(path, clip=None):
    if clip is None:
        capture_screenshot(path)
        return
    shot = cdp('Page.captureScreenshot', _response_timeout=25, format='png',
               clip={**clip, 'scale': 1}, captureBeyondViewport=False)
    with open(path, 'wb') as stream:
        stream.write(base64.b64decode(shot['data']))

def check_keys(width, row, label, expected):
    open_story(width)
    q = f'document.querySelectorAll(".svc-row")[{row}]'
    trigger = q + ('.querySelector("[aria-haspopup=menu]")' if variant == 'B' and row < 2
                   else '.querySelector("button[aria-label=" + ' + json.dumps(json.dumps(label)) + ' + "]")')
    eventually(lambda: js(f'Boolean({trigger})'))
    js('''(() => {
      window.drawProof = { keys: [], writes: [] };
      const fetchBefore = window.fetch;
      window.fetch = (input, init) => {
        const method = init?.method ?? input?.method ?? 'GET';
        if (method !== 'GET') window.drawProof.writes.push({method, url: String(input?.url ?? input), body:init?.body});
        return fetchBefore(input, init);
      };
      document.addEventListener('keydown', e => window.drawProof.keys.push([e.key, e.isTrusted, document.visibilityState]), true);
    })()''')
    for tab in range(40):
        if js(f'document.activeElement === {trigger}'):
            break
        key('Tab')
    else:
        raise AssertionError(f'Tab never reached row {row + 1}: {label}')
    key('Enter')
    if variant == 'B' and row < 2:
        eventually(lambda: js('document.activeElement?.getAttribute("role") === "menu"'))
        menu = 'document.activeElement'
        for _ in range(5):
            item = js(f'document.getElementById({menu}.getAttribute("aria-activedescendant"))?.innerText.trim()')
            if item == label:
                break
            key('ArrowDown')
        else:
            raise AssertionError(f'ArrowDown never highlighted {label}: {item}')
        key('Enter')
    if expected == 'confirm':
        eventually(lambda: js('document.querySelectorAll("dialog[open]").length === 2'))
        assert js('window.drawProof.writes.length === 0'), 'Remove wrote before confirmation'
    else:
        writes = eventually(lambda: js('window.drawProof.writes.length ? window.drawProof.writes : null'))
        assert any(w['method'] == 'POST' and w['url'].endswith('/group') and json.loads(w['body']) == expected
                   for w in writes), (label, expected, writes)
    recorded = js('window.drawProof')
    assert recorded['keys'] and all(trust and vis == 'visible' for _, trust, vis in recorded['keys']), recorded
    return {'width': width, 'row': row + 1, 'action': label, 'result': expected, **recorded}

evidence = {'runtimeHead': os.environ['ITEM87_HEAD'], 'variant': variant, 'layout': {}, 'keyboard': []}
for width in (390, 1440):
    open_story(width, touch=width == 390)
    layout = js('''(() => {
      const r = el => { const { x, y, width, height } = el.getBoundingClientRect(); return {x,y,width,height}; };
      const lists = [...document.querySelectorAll('.svc-list')];
      lists[0].closest('section').scrollIntoView({block:'start', behavior:'instant'});
      const rows = [...document.querySelectorAll('.svc-row')].map(row => ({
        height: r(row).height, title: r(row.querySelector('.svc-title')).width,
        buttons: [...row.querySelectorAll('button')].map(b=>({ ...r(b), label:b.getAttribute('aria-label') || b.textContent.trim() }))
      }));
      const rects = lists.map(l => r(l.closest('section')));
      const x = Math.max(0, Math.floor(Math.min(...rects.map(a=>a.x))) - 12);
      const y = Math.max(0, Math.floor(Math.min(...rects.map(a=>a.y))) - 12);
      const right = Math.min(innerWidth, Math.ceil(Math.max(...rects.map(a=>a.x+a.width))) + 12);
      const bottom = Math.min(innerHeight, Math.ceil(Math.max(...rects.map(a=>a.y+a.height))) + 12);
      return { view:[innerWidth,innerHeight], rows, clip:{x,y,width:right-x,height:bottom-y} };
    })()''')
    assert layout['view'][0] == width, layout
    time.sleep(.3)
    full = f'{output}/drawer-{variant}-{width}.png'
    screenshot(full)
    clip = layout['clip']
    with Image.open(full) as frame:
        frame.crop((clip['x'], clip['y'], clip['x']+clip['width'], clip['y']+clip['height'])).save(
            f'{output}/card-{variant}-{width}.png')
    evidence['layout'][str(width)] = layout
    if variant == 'B':
        p = layout['rows'][0]['buttons'][0]
        x, y = p['x'] + p['width']/2, p['y'] + p['height']/2
        if width == 390:
            cdp('Input.dispatchTouchEvent', type='touchStart', touchPoints=[{'x':x, 'y':y}])
            cdp('Input.dispatchTouchEvent', type='touchEnd', touchPoints=[])
        else:
            click_at_xy(x, y)
        eventually(lambda: js('Boolean(document.querySelector("[role=menu]:not([hidden])"))'))
        time.sleep(.3)
        screenshot(f'{output}/drawer-{variant}-{width}-menu.png')
        if width == 390:
            targets = js('''[...document.querySelectorAll('[role=menu]:not([hidden]) [role=menuitem]')]
              .map(e=>{const r=e.getBoundingClientRect();return [r.width,r.height]})''')
            assert len(targets) == 4 and all(w >= 44 and h >= 44 for w,h in targets), targets
            evidence['layout'][str(width)]['menuTargets'] = targets
        key('Escape')
        eventually(lambda: js('document.querySelector("[role=menu]:not([hidden])") === null'))
        evidence['layout'][str(width)]['escape'] = js('''({drawer:!!document.querySelector('dialog[open]'),
          focus:document.activeElement === document.querySelector('.svc-row [aria-haspopup=menu]'),
          visibility:document.visibilityState})''')
        assert evidence['layout'][str(width)]['escape'] == {'drawer': True, 'focus': True, 'visibility': 'visible'}, evidence
        for backwards in (False, True):
            destination = 0 if backwards else 1
            key('Enter')
            eventually(lambda: js('document.activeElement?.getAttribute("role") === "menu"'))
            key('Tab', modifiers=8 if backwards else 0)
            eventually(lambda: js(f'''document.querySelector('[role=menu]:not([hidden])') === null &&
                document.activeElement === document.querySelectorAll('.svc-row [aria-haspopup=menu]')[{destination}]'''))
            evidence['layout'][str(width)]['reverseTab' if backwards else 'forwardTab'] = True
    if variant != 'master':
        for row, label, expected in [(0, 'Move down', {'reorder':['b-visit-2','b-visit']}),
                                     (1, 'Move up', {'reorder':['b-visit-2','b-visit']}),
                                     (0, 'Separate into its own appointment', {'detach':True}),
                                     (1, 'Remove', 'confirm'),
                                     (2, 'Increase quantity', {'setProductQty':{'productId':'p-spf50','qty':2}}),
                                     (2, 'Remove', {'removeProductId':'p-spf50'})]:
            evidence['keyboard'].append(check_keys(width, row, label, expected))
            print(f'{width}px row {row + 1} {label}: verified', flush=True)

with open(f'{output}/proof-{variant}.json', 'w') as stream:
    json.dump(evidence, stream, indent=2)
print(json.dumps({'variant': variant, 'keyboard': len(evidence['keyboard']),
                  'layout': {w: [{'height': row['height'], 'title': row['title']} for row in info['rows']]
                             for w,info in evidence['layout'].items()}}))
