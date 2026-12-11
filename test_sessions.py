#!/usr/bin/env python3
"""补充测试：多会话隔离 + 断连后 shell 进程被回收 + 错误 token 被拒。"""
import os
import socket
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import test_client as tc  # noqa: E402

PORT = int(sys.argv[1])
TOKEN = sys.argv[2]


def count_children(pid):
    try:
        with open(f"/proc/{pid}/task/{pid}/children") as f:
            return len(f.read().split())
    except OSError:
        return -1


def main():
    server_pid = int(sys.argv[3])

    # --- 1. 错误 token 握手应被拒 ---
    s = socket.create_connection(("127.0.0.1", PORT), timeout=5)
    s.sendall(b"GET /ws?t=WRONG HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\n"
              b"Connection: Upgrade\r\nSec-WebSocket-Key: abc\r\n"
              b"Sec-WebSocket-Version: 13\r\n\r\n")
    resp = s.recv(4096)
    s.close()
    ok_tok = b"403" in resp
    print("[auth] 错误 token 被拒 ->", ok_tok)

    # --- 2. 两个会话隔离 ---
    base = count_children(server_pid)
    a, abuf = tc.connect()
    tc.drain(a, abuf, 1.0)
    b, bbuf = tc.connect()
    tc.drain(b, bbuf, 1.0)
    time.sleep(0.5)
    during = count_children(server_pid)
    print(f"[spawn] 会话前子进程={base} 两个会话时={during}")

    tc.send(a, "export MARK_A=aaa; echo A_$MARK_A\r")
    out_a, abuf = tc.drain(a, abuf, 1.2)
    tc.send(b, "echo B_${MARK_A:-unset}\r")
    out_b, bbuf = tc.drain(b, bbuf, 1.2)

    a_has = b"A_aaa" in bytes(out_a)
    b_has = b"B_unset" in bytes(out_b)
    print("[isolation] A 看到自己的变量 ->", a_has)
    print("[isolation] B 看不到 A 的变量 ->", b_has)

    # 独立 pid
    tc.send(a, "echo PID_A=$$\r")
    out_a, abuf = tc.drain(a, abuf, 1.0)
    tc.send(b, "echo PID_B=$$\r")
    out_b, bbuf = tc.drain(b, bbuf, 1.0)
    print("[isolation] 不同 shell 进程 ->", b"PID_A=" in bytes(out_a) and b"PID_B=" in bytes(out_b))

    # --- 3. 断连回收 ---
    a.close()
    b.close()
    time.sleep(2.5)
    after = count_children(server_pid)
    print(f"[cleanup] 断连后子进程={after} (会话前={base})")
    ok_clean = after <= base

    allok = all([ok_tok, a_has, b_has, ok_clean, during >= base + 2])
    print("RESULT:", "PASS" if allok else "FAIL")
    return 0 if allok else 1


if __name__ == "__main__":
    sys.exit(main())