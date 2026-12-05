"""
OPTIONAL end-to-end check in a real browser (not part of `npm test`).

Loads the Application Queue page through the local demo host (`demo-queue-host.ts`), waits for the
shared store to connect, clicks "Mark applied" on one row, and asserts the document landed in the
`roles` collection through the real bridge, host, providers and API.

    ARTIFACTKIT_QUEUE_PAGE=/path/to/page.html \
      /Users/sean/Documents/GitHub/.venv/bin/python scripts/demo-queue-browser.py

The page is personal data. It is read from the path you give, held in memory by the demo host, and never
copied into this repo. Requires playwright for Python and an installed Chrome (channel "chrome").
"""

import json
import os
import re
import subprocess
import sys
import urllib.request

page_path = os.environ.get("ARTIFACTKIT_QUEUE_PAGE")
if not page_path or not os.path.exists(page_path):
    print("SKIPPED: set ARTIFACTKIT_QUEUE_PAGE to the page to run. Nothing was checked.")
    sys.exit(0)

try:
    from playwright.sync_api import sync_playwright
except ImportError:
    print("SKIPPED: playwright for Python is not installed. Nothing was checked.")
    sys.exit(0)

root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
host = subprocess.Popen(
    ["node", "--import", "tsx", "scripts/demo-queue-host.ts"],
    cwd=root, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
)
try:
    url = None
    for line in host.stdout:
        m = re.match(r"READY (\S+)", line)
        if m:
            url = m.group(1)
            break
        print(line, end="")
    if not url:
        print("FAILED: the demo host did not start")
        sys.exit(1)

    with sync_playwright() as p:
        browser = p.chromium.launch(channel="chrome", headless=True)
        page = browser.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        if os.environ.get("ARTIFACTKIT_DEBUG"):
            page.on("console", lambda m: print("console:", m.text))
        page.goto(url)
        frame = page.frame_locator("#frame")
        # The page says "Synced" once its first db snapshot arrived.
        frame.locator("#sync", has_text=re.compile("Synced")).wait_for(state="attached", timeout=15000)
        first = frame.locator("#list li").first
        first.locator("summary").click()
        first.locator('button[data-act="applied"]').click()
        # The page flips "Saved" to "Synced" as soon as its own snapshot echoes back, so wait on the
        # server's state instead of racing the label.
        import time
        deadline = time.time() + 15
        while time.time() < deadline and not json.load(urllib.request.urlopen(url + "__state")):
            time.sleep(0.2)
        # And the page's own list should now show the row as applied, from the live snapshot.
        first.locator(".b.good", has_text=re.compile("Applied")).wait_for(timeout=15000)
        browser.close()
        if errors:
            print("FAILED: page errors:", errors)
            sys.exit(1)

    docs = json.load(urllib.request.urlopen(url + "__state"))
    assert len(docs) == 1, f"expected one role document, got {len(docs)}"
    assert docs[0]["data"]["status"] == "applied", docs[0]
    print(f"OK: Mark applied wrote roles/{docs[0]['path'].split('/')[-1][:48]}... (status applied, version {docs[0]['version']}) through the real runtime")
finally:
    host.terminate()
