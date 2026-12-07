"""Run via Browser Harness while the loopback Vite fixture is running."""
import os
from pathlib import Path
from time import monotonic, sleep


def wait(expression, seconds=10):
    deadline = monotonic() + seconds
    while not js(expression):
        if monotonic() >= deadline:
            raise AssertionError((expression, js("document.body.innerText.slice(0, 900)")))
        sleep(0.1)


def check(expression, expected):
    actual = js(expression)
    assert actual == expected, (expression, actual, expected)


out = Path(os.environ["ITEM96_PROOF"])
out.mkdir(parents=True, exist_ok=True)
target = new_tab()
try:
    goto_url("http://127.0.0.1:47696/tests/fixtures/custom-pages/index.html")
    wait_for_load()
    wait("window.__customPageFixture?.ready && document.body.innerText.includes('This page is empty')", 25)
    cdp("Emulation.setDeviceMetricsOverride", width=1200, height=830, deviceScaleFactor=1, mobile=False)
    js("window.trusted = []; document.addEventListener('keydown', e => trusted.push(e.isTrusted))")
    capture_screenshot(path=str(out / "Hub-01-blank.png"))
    press_key("Tab")
    check("document.activeElement.id", "fixture-stage")
    press_key("Enter")
    wait("document.activeElement.id === 'custom-draft-title'")
    check("window.__customPageFixture.requests", ["validate"])
    check("window.__customPageFixture.revision", 1)
    check("document.querySelector('[data-page-component=refresh]').disabled", True)
    capture_screenshot(path=str(out / "Hub-02-draft.png"))
    press_key("Tab")
    check("document.activeElement.textContent.trim()", "Apply draft")
    press_key("Enter")
    wait("document.body.innerText.includes('Exam lamp') && window.__customPageFixture.revision === 2")
    check("window.__customPageFixture.requests", ["validate", "commit", "load"])
    press_key("Tab")
    check("document.activeElement.tagName", "SELECT")
    press_key("End")
    wait("document.activeElement.value === 'Supplies' && !document.body.innerText.includes('Exam lamp')")
    check("window.__customPageFixture.requests", ["validate", "commit", "load"])
    press_key("Tab")
    check("document.activeElement.dataset.pageComponent", "refresh")
    press_key("Enter")
    wait("document.querySelector('[data-page-component=products]').getAttribute('aria-busy') === 'true'")
    wait("document.body.innerText.includes('Procedure trays')")
    check("window.__customPageFixture.requests", ["validate", "commit", "load", "invoke"])
    check("document.querySelector('select').value", "Supplies")
    check("document.activeElement.dataset.pageComponent", "refresh")
    capture_screenshot(path=str(out / "Hub-03-refresh.png"))
    js("window.__customPageFixture.deny = true")
    press_key("Enter")
    wait("document.body.innerText.includes('Your role cannot read this dataset')")
    check("document.body.innerText.includes('Procedure trays')", True)
    check("document.querySelector('select').value", "Supplies")
    check("trusted.length >= 8 && trusted.every(Boolean)", True)
    cdp("Emulation.setDeviceMetricsOverride", width=390, height=840, deviceScaleFactor=1, mobile=False)
    check("document.documentElement.scrollWidth <= innerWidth", True)
    capture_screenshot(path=str(out / "Hub-04-refusal-mobile.png"))
    print("PASS: real Hub renderer and accepted-turn tool, real keyboard stage/apply/filter/refresh/refusal, 390px fit. In-memory transport; no native database or live model.")
finally:
    close_tab(target)
