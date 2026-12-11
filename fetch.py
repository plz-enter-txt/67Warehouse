#!/usr/bin/env python3
"""带重试/断点续传的下载器。"""
import os
import sys
import time
import urllib.request


def download(url, dest, tries=6, timeout=90):
    tmp = dest + ".part"
    for attempt in range(1, tries + 1):
        have = os.path.getsize(tmp) if os.path.exists(tmp) else 0
        headers = {"User-Agent": "Mozilla/5.0"}
        if have:
            headers["Range"] = f"bytes={have}-"
        req = urllib.request.Request(url, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                mode = "ab" if (have and r.status == 206) else "wb"
                if mode == "wb":
                    have = 0
                total = r.headers.get("Content-Range") or r.headers.get("Content-Length") or "?"
                print(f"  try {attempt}: status={r.status} have={have} total={total}", flush=True)
                with open(tmp, mode) as f:
                    while True:
                        chunk = r.read(65536)
                        if not chunk:
                            break
                        f.write(chunk)
                        have += len(chunk)
            os.replace(tmp, dest)
            print(f"  OK {dest} ({os.path.getsize(dest)} bytes)", flush=True)
            return True
        except Exception as e:
            print(f"  try {attempt} failed: {type(e).__name__}: {e}", flush=True)
            time.sleep(min(2 * attempt, 10))
    return False


if __name__ == "__main__":
    url, dest = sys.argv[1], sys.argv[2]
    ok = download(url, dest)
    sys.exit(0 if ok else 1)
