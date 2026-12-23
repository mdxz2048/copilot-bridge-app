import {useEffect, useRef, useState} from "react";
import {createPortal} from "react-dom";

type Status = Awaited<ReturnType<typeof window.copilotBridge.networkStatus>>;
const names = {direct:"直连", relay:"中继", https:"HTTPS"};
const paths = {
  direct:["此电脑","家庭网关","Cloud"],
  relay:["此电脑","GCP 中继","家庭网关","Cloud"],
  https:["此电脑","GCP 入口","Cloud"],
};

export function LinkStatus(){
  const [info,setInfo]=useState<Status>({mode:"https",latency:null,phase:"idle",next:0,checked:0});
  const [open,setOpen]=useState(false);
  const [position,setPosition]=useState({top:48,right:16});
  const anchor=useRef<HTMLButtonElement>(null);
  const panel=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    let live=true, busy=false;
    async function read(){
      if(busy || document.hidden || !window.copilotBridge?.networkStatus)return;
      busy=true;
      try {const sample=await window.copilotBridge.networkStatus(); if(live)setInfo(sample);}
      catch {if(live)setInfo({mode:"https",latency:null,phase:"idle",next:0,checked:0});}
      finally{busy=false;}
    }
    void read();
    const timer=setInterval(read,open?1000:3000);
    return ()=>{live=false;clearInterval(timer);};
  },[open]);
  useEffect(()=>{
    if(!open)return;
    function place(){
      const r=anchor.current?.getBoundingClientRect();
      if(r)setPosition({top:r.bottom+8,right:Math.max(12,Math.min(window.innerWidth-336,window.innerWidth-r.right))});
    }
    function outside(e:PointerEvent){if(!anchor.current?.contains(e.target as Node)&&!panel.current?.contains(e.target as Node))setOpen(false)}
    function key(e:KeyboardEvent){if(e.key==="Escape"){setOpen(false);anchor.current?.focus()}}
    place();window.addEventListener("resize",place);document.addEventListener("pointerdown",outside);document.addEventListener("keydown",key);
    return ()=>{window.removeEventListener("resize",place);document.removeEventListener("pointerdown",outside);document.removeEventListener("keydown",key)};
  },[open]);
  const age=info.checked?Math.floor(Math.max(0,Date.now()-info.checked)/1000):null;
  const ms=info.latency===null?"":info.latency+" ms";
  const wait=Math.max(0,Math.ceil((info.next-Date.now())/1000));
  const desc=info.mode==="direct"?"模型请求可直接到达家庭网关。":info.mode==="relay"?"通过 GCP 加密中继，后台继续尝试直连。":
    info.phase==="idle"?"模型请求使用网站入口。":info.phase==="starting"?"正在连接家庭网关，当前可用 HTTPS。":"网关暂未就绪，当前使用 HTTPS。";
  return <>
    <button type="button" className={"link-chip route-"+info.mode} ref={anchor} aria-expanded={open} aria-controls={open?"route-details":undefined} aria-label={"查看模型链路，"+names[info.mode]+(ms?"，"+ms:"")} onClick={()=>setOpen(!open)}>
      <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 13v-2m4 2V8m4 5V5m4 8V2" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" fill="none"/></svg>
      {names[info.mode]}{ms&&<span>{ms}</span>}
    </button>
    {open&&createPortal(<div ref={panel} role="region" aria-label="模型请求链路" id="route-details" style={position} className={"route-details route-"+info.mode}>
      <div className="route-heading"><strong>模型请求链路</strong><b>{names[info.mode]} {ms}</b></div>
      <ol>{paths[info.mode].map(label=><li key={label}>{label}</li>)}</ol>
      <p>{desc}</p>
      <div className="route-caption">{age===null?"暂无延迟数据":"健康检查往返 · "+age+" 秒前"}{wait>0&&info.mode!=="direct"&&<span>{wait} 秒后重试</span>}</div>
    </div>,document.body)}
  </>;
}
