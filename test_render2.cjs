#!/usr/bin/env node
/**
 * 用真实 xterm.js 渲染真实 trace（含逐字符输入），
 * 核对终端画面与客户机最终视口逐行一致。
 */
const path = require("path");
const fs = require("fs");
const vm = require("vm");

// ---------- 真实 xterm.js ----------
function loadXterm() {
  const xtermPath = path.join(__dirname, "..", ".xterm-test", "node_modules", "@xterm", "xterm", "lib", "xterm.js");
  const mkEl = (tag) => {
    const el = {
      tagName:(tag||"div").toUpperCase(), style:{}, childNodes:[], children:[],
      classList:{add(){},remove(){},contains(){return false}},
      setAttribute(){}, getAttribute(){return null}, removeAttribute(){},
      appendChild(c){ this.childNodes.push(c); this.children.push(c); return c; },
      insertBefore(c){ this.childNodes.push(c); return c; },
      removeChild(){}, replaceChild(c){ this.childNodes.push(c); },
      addEventListener(){}, removeEventListener(){},
      getBoundingClientRect(){ return {width:800,height:600,top:0,left:0,right:800,bottom:600}; },
      ownerDocument:null, focus(){}, blur(){}, contains(){return false},
      querySelector(){ return null; }, querySelectorAll(){ return []; },
      textContent:"", innerHTML:"",
    };
    el.ownerDocument = doc;
    return el;
  };
  const doc = {
    createElement: mkEl,
    createTextNode: (t)=>({nodeValue:t,textContent:t}),
    addEventListener(){}, removeEventListener(){},
    body:{appendChild(){},style:{}},
    documentElement:{style:{},appendChild(){}},
    activeElement:null, hidden:false, visibilityState:"visible",
  };
  doc.body.ownerDocument = doc;
  const sb = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    TextDecoder, TextEncoder, Uint8Array, ArrayBuffer,
    requestAnimationFrame:(fn)=>setTimeout(fn,0), cancelAnimationFrame:()=>{},
    matchMedia:()=>({matches:false,addListener(){},removeListener(){},addEventListener(){},removeEventListener(){}}),
  };
  sb.globalThis=sb; sb.self=sb; sb.window=sb; sb.document=doc;
  sb.navigator={platform:"Linux x86_64",userAgent:"node",language:"en"};
  sb.location={href:"http://localhost/"};
  sb.addEventListener=()=>{}; sb.removeEventListener=()=>{};
  sb.performance=global.performance;
  sb.ResizeObserver=class{observe(){}unobserve(){}disconnect(){}};
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(xtermPath,"utf8"), sb, {filename:"xterm.js"});
  return { Terminal: sb.Terminal, doc };
}

// ---------- 视口镜像算法（与 pages/index.html 一致）----------
class Mirror {
  constructor(rows){ this.n=rows; this.guestRows=[]; this.guestCursor=0; this.booted=false; }
  update(screenRows){
    const cur = screenRows.slice(0,this.n).map(r=>r.replace(/\s+$/,""));
    while(cur.length<this.n) cur.push("");
    if(!this.booted){
      this.booted=true; this.guestRows=cur.slice(); this.guestCursor=this.n-1;
      return cur.map((r,i)=>(i?"\r\n":"")+r+"\x1b[K").join("");
    }
    let k=0;
    for(let cand=1;cand<this.n;cand++){
      let run=0,best=0;
      for(let i=0;i+cand<this.n;i++){
        if(!cur[i].length) continue;
        if(cur[i]===this.guestRows[i+cand]){run++;if(run>best)best=run;} else run=0;
      }
      if(best>=3){k=cand;break;}
    }
    let out="";
    if(k>0){
      this.guestRows=cur.slice();
      out+=`\x1b[${this.guestCursor}A\r`;
      for(let i=0;i<this.n;i++){ if(i>0) out+="\r\n"; out+=cur[i]+"\x1b[K"; }
      this.guestCursor=this.n-1;
      let a=this.n-1; for(let i=this.n-1;i>=0;i--) if(cur[i].length){a=i;break;}
      const d=a-this.guestCursor;
      if(d>0) out+=`\x1b[${d}B`; else if(d<0) out+=`\x1b[${-d}A`;
      this.guestCursor=a;
      return out;
    }
    for(let i=0;i<this.n;i++){
      if(this.guestRows[i]===cur[i]) continue;
      const d=i-this.guestCursor;
      if(d>0) out+=`\x1b[${d}B`; else if(d<0) out+=`\x1b[${-d}A`;
      out+="\r"+cur[i]+"\x1b[K";
      this.guestRows[i]=cur[i]; this.guestCursor=i;
    }
    let act=this.n-1; for(let i=this.n-1;i>=0;i--) if(cur[i].length){act=i;break;}
    const dd=act-this.guestCursor;
    if(dd>0) out+=`\x1b[${dd}B`; else if(dd<0) out+=`\x1b[${-dd}A`;
    this.guestCursor=act;
    return out;
  }
}

function main(){
  const { Terminal, doc } = loadXterm();
  const ROWS=25, COLS=80;
  const term = new Terminal({rows:ROWS, cols:COLS, allowProposedApi:true, scrollback:0});
  try{ term.open(doc); }catch(e){}
  try{ term.resize(COLS, ROWS); }catch(e){}

  const traceFile = path.join(__dirname, "screen_trace2.json");
  const frames = JSON.parse(fs.readFileSync(traceFile,"utf8"));
  console.log("[1] trace 帧数:", frames.length);

  const mirror = new Mirror(ROWS);
  const chunks=[];
  for(const f of frames){ const o=mirror.update(f); if(o) chunks.push(o); }
  const all=chunks.join("");

  term.write(all, () => {
    const b=term.buffer.active;
    const rendered=[];
    for(let i=0;i<b.length;i++){ const l=b.getLine(i); rendered.push(l?l.translateToString(true).replace(/\s+$/,""):""); }

    const guest = frames[frames.length-1].map(r=>r.replace(/\s+$/,""));
    console.log("\n=== 客户机最终视口 ===");
    guest.forEach((l,i)=>{ if(l.trim()) console.log(`  ${String(i).padStart(2)}| ${l}`); });
    console.log("\n=== 终端渲染 ===");
    rendered.forEach((l,i)=>{ if(l.trim()) console.log(`  ${String(i).padStart(2)}| ${l}`); });

    // 逐行比对
    let diff=0;
    for(let i=0;i<Math.max(guest.length,rendered.length);i++){
      if((guest[i]||"")!==(rendered[i]||"")){ diff++; if(diff<=5) console.log(`  ✗ row${i}: 客户机=${JSON.stringify(guest[i])} 终端=${JSON.stringify(rendered[i])}`); }
    }
    const rtext=rendered.join("\n");
    // 逐字符输入阶段：终端里应只有一行 cd /mnt，不应出现 c / cd / cd / 等残留
    const leftover = ["\ncd\n","\ncd /\n","\ncd /m\n","\ncd /mn\n"].filter(x=>rtext.includes(x));
    console.log("\n逐字符残留检查:", leftover.length===0 ? "✓ 无残留" : "✗ "+JSON.stringify(leftover));
    const checks=[
      ["逐行完全一致", diff===0],
      ["含 cd /mnt 回显", rtext.includes("cd /mnt")],
      ["含新提示符 mnt%", rtext.includes("mnt%")],
      ["无重复 cd /mnt", (rtext.match(/cd \/mnt/g)||[]).length===1],
      ["无连续空行", !/\n[ \t]*\n[ \t]*\n/.test(rtext)],
      ["行数<=27", rendered.length<=ROWS+2],
      ["逐字符无残留行", leftover.length===0],
    ];
    console.log("\n=== 断言 ===");
    let ok=true;
    for(const [n,p] of checks){ console.log(` ${p?"✓":"✗"} ${n}`); if(!p) ok=false; }
    console.log("\nRESULT:", ok?"PASS":"FAIL");
    process.exit(ok?0:1);
  });
}
main();
