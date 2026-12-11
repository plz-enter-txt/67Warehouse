#!/usr/bin/env node
/**
 * 用最小 DOM 桩跑真实 index.html 里的脚本，验证：
 *  1) 页面脚本无语法错误且能初始化
 *  2) VGA 文本 -> xterm 的增量算法正确（不重复、不丢行）
 *  3) 按键映射正确
 * 这不是 jsdom 级别测试，但能抓住算法与接线错误。
 */
const fs = require("fs");
const path = require("path");

const PAGE = path.join(__dirname, "pages", "index.html");
const html = fs.readFileSync(PAGE, "utf8");

// 抽取 <script> 主体（最后一个 inline script）
const scripts = [...html.matchAll(/<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]);
if (!scripts.length) { console.error("FAIL: 未找到 inline script"); process.exit(1); }
const code = scripts[scripts.length - 1];

// ---------- DOM 桩 ----------
const written = [];
const listeners = {};
const termWrites = [];
let fitCalls = 0;

function makeEl(id) {
  return {
    id,
    style: {},
    classList: { _s: new Set(), add(c){this._s.add(c)}, remove(c){this._s.delete(c)},
                 contains(c){return this._s.has(c)} },
    textContent: "",
    innerHTML: "",
    value: "",
    disabled: false,
    querySelector: () => makeEl("sub"),
    addEventListener: (ev, fn) => { (listeners[id + ":" + ev] ||= []).push(fn); },
    appendChild: () => {},
    focus: () => {},
  };
}

const els = {};
global.document = {
  getElementById(id) { return els[id] ||= makeEl(id); },
  querySelector(sel) { return makeEl(sel); },
  createElement: () => makeEl("new"),
  addEventListener: (ev, fn) => { (listeners["doc:" + ev] ||= []).push(fn); },
  fullscreenElement: null,
};
global.window = {
  addEventListener: (ev, fn) => { (listeners["win:" + ev] ||= []).push(fn); },
  requestFullscreen: () => {},
  location: { search: "" },
};
global.navigator = { platform: "Linux x86_64" };
global.location = { search: "" };
global.__WEBTERM_DEBUG = {};
global.window.__WEBTERM_DEBUG = global.__WEBTERM_DEBUG;

// xterm 桩：记录写入
class Terminal {
  constructor(opts) { this.opts = opts; this.rows = 24; this.cols = 80; this._d = []; }
  loadAddon() {}
  open() {}
  write(d) { termWrites.push(d); written.push(d); }
  onData(fn) { this._onData = fn; }
  reset() { termWrites.length = 0; written.length = 0; }
  focus() {}
}
class FitAddon { activate() {} fit() { fitCalls++; } }
global.Terminal = Terminal;
global.FitAddon = { FitAddon };

// V86 桩：模拟一个 Linux 文本屏
let screen = [];
const LINUX_ROWS = 25, LINUX_COLS = 80;

const sentKeys = [];
global.V86 = class {
  constructor(opts) {
    this.opts = opts;
    this._l = {};
    this.keyboard_adapter = {
      simulate_char: (c) => sentKeys.push({ type: "char", c }),
      simulate_press: (k) => sentKeys.push({ type: "press", k }),
    };
    this.screen_adapter = {
      get_text_screen: () => screen.slice(),
    };
    this.bus = { send: () => {}, register: () => {} };
    this.v86 = { cpu: { devices: {} } };
    global.__emu = this;
  }
  add_listener(ev, fn) { (this._l[ev] ||= []).push(fn); }
  emit(ev, a) { (this._l[ev] || []).forEach(f => f(a)); }
  run() { this.emit("emulator-loaded"); }
  destroy() {}
};

try {
  new Function(code)();
} catch (e) {
  console.error("FAIL: 脚本执行异常 ->", e.message);
  console.error(e.stack.split("\n").slice(0, 4).join("\n"));
  process.exit(1);
}
console.log("[1] 页面脚本加载 OK");

// 触发启动
const go = els["go"];
listeners["go:click"].forEach(f => f());
console.log("[2] 启动流程触发 OK");

// 模拟启动事件
global.__emu.emit("emulator-loaded");

// ---------- 验证首屏写入 ----------
screen = [];
for (let i = 0; i < LINUX_ROWS; i++) screen.push(("line" + i).padEnd(LINUX_COLS));
// 等一个轮询周期
setTimeout(() => {
  const first = written.join("");
  const okFirst = first.includes("line0") && first.includes("line24");
  console.log("[3] 首屏写入 ->", okFirst);

  // ---------- 验证增量：只改第 5 行 ----------
  written.length = 0;
  screen = screen.slice();
  screen[5] = "CHANGED LINE 5".padEnd(LINUX_COLS);
  setTimeout(() => {
    const inc = written.join("");
    const okInc = inc.includes("CHANGED LINE 5");
    // 不应重复写 line0
    const noDup = !inc.includes("line0");
    // 应上移 5 行
    const okUp = inc.includes("\x1b[1A");
    console.log("[4] 增量写入含新内容 ->", okInc);
    console.log("[5] 增量不重复整屏 ->", noDup);
    console.log("[6] 增量含光标上移 ->", okUp);

    // ---------- 验证按键映射 ----------
    sentKeys.length = 0;
    const inst = global.__WEBTERM_DEBUG.term;
    if (inst && inst._onData) {
      inst._onData("a");
      inst._onData("\r");
      inst._onData("\x7f");
      inst._onData("\x1b[A");
      const chars = sentKeys.filter(k => k.type === "char").map(k => k.c);
      const presses = sentKeys.filter(k => k.type === "press").map(k => k.k);
      const okChar = chars.includes("a");
      const okEnter = presses.includes(13);
      const okBack = presses.includes(8);
      const okUp = presses.includes(38);
      console.log("[7] 普通字符 -> simulate_char ->", okChar);
      console.log("[8] Enter -> press(13) ->", okEnter);
      console.log("[9] Backspace -> press(8) ->", okBack);
      console.log("[10] 上箭头 -> press(38) ->", okUp);
      const all = okFirst && okInc && noDup && okUp && okChar && okEnter && okBack;
      console.log("RESULT:", all ? "PASS" : "FAIL");
      process.exit(all ? 0 : 1);
    } else {
      console.log("[7-10] 跳过按键验证（未取到实例）");
      const all = okFirst && okInc && noDup && okUp;
      console.log("RESULT:", all ? "PASS" : "FAIL");
      process.exit(all ? 0 : 1);
    }
  }, 300);
}, 300);
