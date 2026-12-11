#!/usr/bin/env python3
"""端到端冒烟测试：连上 webterm 的 /ws，发命令，看真实输出回来。"""
import base64
import hashlib
import json
import os
import socket
import struct
import sys
import time

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
HOST = "127.0.0.1"
PORT = int(sys.argv[1])
TOKEN = sys.argv[2]


def connect():
    s = socket.create_connection((HOST, PORT), timeout=10)
    key = base64.b64encode(os.urandom(16)).decode()
    req = (
        f"GET /ws?t={TOKEN} HTTP/1.1\r\n"
        f"Host: {HOST}:{PORT}\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        f"Sec-WebSocket-Key: {key}\r\n"
        "Sec-WebSocket-Version: 13\r\n\r\n"
    )
    s.sendall(req.encode())
    buf = b""
    while b"\r\n\r\n" not in buf:
        buf += s.recv(4096)
    head, rest = buf.split(b"\r\n\r\n", 1)
    assert b"101" in head.split(b"\r\n")[0], head
    expected = base64.b64encode(
        hashlib.sha1((key + WS_GUID).encode()).digest()
    ).decode()
    assert expected in head.decode(), "bad accept"
    return s, rest


def send(s, payload: bytes, opcode=0x2):
    if isinstance(payload, str):
        payload = payload.encode()
    h = bytearray([0x80 | opcode])
    n = len(payload)
    if n < 126:
        h.append(0x80 | n)
    elif n < (1 << 16):
        h.append(0x80 | 126)
        h.extend(struct.pack("!H", n))
    else:
        h.append(0x80 | 127)
        h.extend(struct.pack("!Q", n))
    mask = os.urandom(4)
    h.extend(mask)
    h.extend(bytes(c ^ mask[i % 4] for i, c in enumerate(payload)))
    s.sendall(bytes(h))


def recv_frame(s, buf):
    def need(n):
        nonlocal buf
        while len(buf) < n:
            c = s.recv(65536)
            if not c:
                raise EOFError
            buf += c

    need(2)
    b1, b2 = buf[0], buf[1]
    op = b1 & 0x0F
    ln = b2 & 0x7F
    off = 2
    if ln == 126:
        need(4)
        ln = struct.unpack("!H", buf[2:4])[0]
        off = 4
    elif ln == 127:
        need(10)
        ln = struct.unpack("!Q", buf[2:10])[0]
        off = 10
    need(off + ln)
    data = buf[off:off + ln]
    return op, data, buf[off + ln:]


def drain(s, buf, seconds):
    end = time.time() + seconds
    out = bytearray()
    s.settimeout(0.2)
    while time.time() < end:
        try:
            op, data, buf = recv_frame(s, buf)
        except socket.timeout:
            continue
        except EOFError:
            break
        if op == 0x8:
            break
        out.extend(data)
    return out, buf


def main():
    s, buf = connect()
    out, buf = drain(s, buf, 1.5)  # 欢迎提示符
    print("[banner]", repr(bytes(out)[-120:]))

    # 窗口大小
    send(s, json.dumps({"type": "resize", "cols": 120, "rows": 40}))

    # 1) 普通命令
    send(s, "echo HELLO_$(echo WORLD)_$((6*7))\r")
    out, buf = drain(s, buf, 1.2)
    text = bytes(out)
    ok1 = b"HELLO_WORLD_42" in text
    print("[cmd] echo ->", ok1)

    # 2) 看真实环境
    send(s, "pwd; whoami; tty\r")
    out, buf = drain(s, buf, 1.2)
    text = bytes(out)
    ok2 = b"/dev/pts/" in text
    print("[env]", ok2, repr(text[-200:]))

    # 3) 与本地登录 shell 不同：应该是独立 pty
    send(s, "printf 'TERM=%s\\n' \"$TERM\"\r")
    out, buf = drain(s, buf, 1.0)
    ok3 = b"TERM=xterm-256color" in bytes(out)
    print("[term] TERM ->", ok3)

    # 4) 彩色/ANSI 透传
    send(s, "printf '\\033[31mRED\\033[0m\\n'\r")
    out, buf = drain(s, buf, 1.0)
    ok4 = b"\x1b[31mRED" in bytes(out)
    print("[ansi]", ok4)

    # 5) 窗口尺寸真的生效
    send(s, "stty size\r")
    out, buf = drain(s, buf, 1.0)
    ok5 = b"40 120" in bytes(out)
    print("[winsize] 40 120 ->", ok5, repr(bytes(out)[-80:]))

    # 退出
    send(s, "exit\r")
    out, buf = drain(s, buf, 1.0)
    print("[exit] 进程退出提示 ->", b"\xe8\xbf\x9b\xe7\xa8\x8b\xe5\xb7\xb2\xe9\x80\x80\xe5\x87\xba" in bytes(out) or bytes(out)[-80:])
    s.close()

    allok = all([ok1, ok2, ok3, ok4, ok5])
    print("RESULT:", "PASS" if allok else "FAIL")
    return 0 if allok else 1


if __name__ == "__main__":
    sys.exit(main())