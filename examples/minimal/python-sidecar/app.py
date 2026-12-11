"""Publish from Python: the ArtifactKit kernel runs as a sidecar process and Python speaks HTTP."""
import json
import os
import subprocess
import time
import urllib.request

PORT = os.environ.get("PORT", "8799")
BASE = f"http://127.0.0.1:{PORT}"


def call(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(
        BASE + path, data=data, method=method, headers={"content-type": "application/json"}
    )
    with urllib.request.urlopen(request, timeout=5) as response:
        return json.load(response)


sidecar = subprocess.Popen(["node", "sidecar.mjs"], env={**os.environ, "PORT": PORT})
try:
    for _ in range(100):  # wait for the sidecar to accept connections
        try:
            call("GET", "/api/artifacts")
            break
        except OSError:
            time.sleep(0.1)
    page = "<!doctype html><html><body><h1>Weekly report</h1></body></html>"
    meta = call("POST", "/api/artifacts", {"title": "Weekly report", "html": page})
    share = call("POST", f"/api/artifacts/{meta['id']}/share")
    print("artifact", share["shareUrl"], flush=True)
    print("sidecar still serving on", BASE, flush=True)
    sidecar.wait()
finally:
    sidecar.terminate()
