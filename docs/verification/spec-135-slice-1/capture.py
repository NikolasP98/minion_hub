import hashlib
import json
import os
from pathlib import Path
import struct
import time

root = Path(os.environ['CHECKPOINT_PROOF_DIR'])
root.mkdir(parents=True, exist_ok=True)
base = os.environ.get('CHECKPOINT_STORYBOOK_URL', 'http://127.0.0.1:17535')
prefix = 'components-calendar-stock-checkpoint--'
evidence = {}

def until(expr, timeout=20):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        val = js(expr)
        if val:
            return val
        time.sleep(0.2)
    raise AssertionError(expr)

def tabbable_button(label):
    for _ in range(14):
        if js('document.activeElement?.textContent?.trim()') == label:
            return
        press_key('Tab')
    raise AssertionError(f'Unable to tab to {label}')

target = new_tab()
try:
    for story in ['before', 'after', 'movement-before', 'movement-after']:
        goto_url(f'{base}/iframe.html?id={prefix}{story}&viewMode=story')
        wait_for_load()
        cdp('Target.activateTarget', targetId=target)
        cdp('Emulation.setDeviceMetricsOverride', width=1280, height=800, deviceScaleFactor=1, mobile=False)
        until('document.visibilityState === "visible"')
        if story.startswith('movement-'):
            until('document.querySelector("main h1")?.textContent.includes("Stock movement")')
            assert js('document.querySelector(`section[aria-label="Stock not moved"]`) != null') == story.endswith('after')
        else:
            until('document.body.textContent.includes("Review consumption")')
            js('window.checkpointKeys = []; window.addEventListener("keydown", event => window.checkpointKeys.push({key:event.key,trusted:event.isTrusted,visible:document.visibilityState,focused:document.activeElement?.textContent?.trim()}))')
            tabbable_button('Review consumption')
            press_key('Enter')
            until('document.querySelector(`dialog[open] input[aria-label="Syringe"]`) != null')
            assert js('document.querySelector(`dialog[open] input[aria-label="Dysport"]`) != null') == (story == 'before')
            assert js('document.querySelector("dialog[open]").textContent.includes("No stock deduction for Dysport")') == (story == 'after')
        js('document.fonts.ready.then(() => true)')
        time.sleep(0.3)
        file = root / f'{story}.png'
        capture_screenshot(str(file))
        blob = file.read_bytes()
        width, height = struct.unpack('>II', blob[16:24])
        assert (width, height) == (1280, 800)
        evidence[story] = {'size': [width, height], 'sha256': hashlib.sha256(blob).hexdigest()}
        if not story.startswith('movement-'):
            tabbable_button('Complete & post stock')
            press_key('Enter')
            payload = json.loads(until('document.querySelector(`output[aria-label="Completion payload"]`)?.textContent'))
            keys = [item for item in js('window.checkpointKeys') if item['key'] == 'Enter']
            assert len(keys) == 2 and all(key['trusted'] and key['visible'] == 'visible' for key in keys)
            assert len(payload['lines']) == 2
            assert ('expectedCheckpointItems' in payload) == (story == 'after')
            if story == 'after':
                assert payload['expectedCheckpointItems'] == ['20000000-0000-4000-8000-000000000001']
            evidence[story].update({'enter': keys, 'payload': payload})
finally:
    close_tab(target)
(root / 'evidence.json').write_text(json.dumps(evidence, indent=2) + '\n')
print(json.dumps(evidence))
