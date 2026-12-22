import { LanguageProvider, useLanguage, type Translate, type LanguagePreference } from "./language";
import { useEffect, useMemo, useRef, useState, type PointerEvent, type TouchEvent } from "react";
import { ArrowRightIcon, ChevronLeftIcon, GearIcon, HamburgerMenuIcon, PlusIcon, VideoIcon } from "@radix-ui/react-icons";
import type { RTKParticipant, RTKSelf } from "@cloudflare/realtimekit";
import { createPortal } from "react-dom";
import { BottomSheet, KeyboardInput, MobileScroll, useKeyboard, useKeyboardInsets, useScreenPortal, useMobileDevice } from "./mobile";
import { ApiError, request, track, trackChanges, syncData, storeSnapshot, mergeSnapshots, type Snapshot } from "./sync";
import { useDevicePresence } from "./device-presence";
import { parseRecords } from "./import-records";
import { useVideoCalls } from "./realtime";
import "./prototype.css";

type Entry = { id: string; at: string; ml: number };
type Theme = "auto" | "light" | "dark";
type Prefs = { ml: number; birthDate?: string; interval: number; advance: number; sleep: number; theme: Theme; keepAwake: boolean };
/** 备份导入结果保存原始值，切换语言时重新格式化。 */
type ImportResult = { error: string } | { added: number; skipped: number; signedIn: boolean };
type Draft = { id?: string; day: string; hour: number; minute: number; ml: number };
const defaults: Prefs = { ml: 120, birthDate: "", interval: 180, advance: 30, sleep: 60, theme: "dark", keepAwake: false };
// 自动接听会开启本机音视频，因此开关独立于账号同步和备份。
const autoAnswerKey = "feedie.autoAnswerVideo";
const demo = new URLSearchParams(location.search).get("demo") === "1";
const getSaved = <T,>(key: string, fallback: T): T => { try { const raw = localStorage.getItem(key); return raw ? JSON.parse(raw) as T : fallback; } catch { return fallback; } };
const dayKey = (date: Date) => `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,"0")}-${String(date.getDate()).padStart(2,"0")}`;
const hhmm = (date: Date) => `${String(date.getHours()).padStart(2,"0")}:${String(date.getMinutes()).padStart(2,"0")}`;
/** 显示喂养间隔，保持数值和提醒计算共用同一单位。 */
const spanText = (mins: number, t: Translate) => {
  const n = Math.max(0, Math.floor(mins));
  return n >= 60 ? t("{hours}小时{minutes}分", { hours: Math.floor(n / 60), minutes: n % 60 }) : t("{minutes}分钟", { minutes: n });
};
const seed = (): Entry[] => demo ? [{ id:"sample", at:new Date(Date.now()-155*60_000).toISOString(), ml:120 }] : getSaved<Entry[]>("feedie.entries", []);
const MIN_FEED_ML = 10;
const FEED_ML_STEP = 10;
const isDateKey = (value: string | undefined): value is string => {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
};
const completedMonths = (birthDate: string, now: Date) => {
  const [year, month, day] = birthDate.split("-").map(Number);
  let months = (now.getFullYear() - year) * 12 + now.getMonth() + 1 - month;
  const anniversaryDay = Math.min(day, new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate());
  if (now.getDate() < anniversaryDay) months -= 1;
  return Math.max(0, months);
};
const monthReferenceMax = (months: number) => months < 1 ? 80 : months === 1 ? 90 : months <= 3 ? 120 : months <= 5 ? 150 : 200;
const feedSliderMax = (birthDate: string | undefined, now: Date) => {
  if (!isDateKey(birthDate) || birthDate > dayKey(now)) return 400;
  const max = monthReferenceMax(completedMonths(birthDate, now)) * 1.4;
  return Math.ceil(max / FEED_ML_STEP) * FEED_ML_STEP;
};
const clampFeedMl = (value: number, max: number) => Math.min(max, Math.max(MIN_FEED_ML, MIN_FEED_ML + Math.round((value - MIN_FEED_ML) / FEED_ML_STEP) * FEED_ML_STEP));
const feedMlFromPercent = (percent: number, max: number) => {
  const steps = Math.floor((max - MIN_FEED_ML) / FEED_ML_STEP);
  return MIN_FEED_ML + Math.round(Math.min(1, Math.max(0, percent)) * steps) * FEED_ML_STEP;
};

function Stepper({ value, change, label, step=10, min=0, max=400, unit="mL" }: { value:number; change:(v:number)=>void; label:string; step?:number; min?:number; max?:number; unit?:string }) {
  const { t } = useLanguage();
  return <div className="f-stepper" aria-label={label}><button type="button" aria-label={t("{label}减少", { label })} disabled={value<=min} onClick={()=>change(Math.max(min,value-step))}>−</button><strong>{value}<small>{unit}</small></strong><button type="button" aria-label={t("{label}增加", { label })} disabled={value>=max} onClick={()=>change(Math.min(max,value+step))}>＋</button></div>;
}

function AmountSlider({ value, max, change, complete }: { value:number; max:number; change:(value:number)=>void; complete:()=>void }) {
  const { t } = useLanguage();
  const percentage = max === MIN_FEED_ML ? 0 : ((value - MIN_FEED_ML) / (max - MIN_FEED_ML)) * 100;
  const steps = Math.max(1, (max - MIN_FEED_ML) / FEED_ML_STEP);
  return <div className="amount-control">
    <div className="amount-readout"><div className="amount-value"><span className="caption">{t("本次喂养量")}</span><strong>{value}<small>mL</small></strong></div><SlideRecord complete={complete}/></div>
    <div className="amount-range" data-scroll-drag="ignore" style={{"--amount-step-width":`${100/steps}%`} as React.CSSProperties}>
      <span className="amount-track" aria-hidden="true"><span className="amount-fill" style={{width:`${percentage}%`}}/></span><span className="amount-ticks" aria-hidden="true"/>
      <input type="range" min={MIN_FEED_ML} max={max} step={FEED_ML_STEP} value={value} aria-label={t("本次喂养奶量")} aria-valuetext={`${value} mL`} onChange={event=>{
        const raw = Number(event.currentTarget.value);
        const percent = max === MIN_FEED_ML ? 0 : (raw - MIN_FEED_ML) / (max - MIN_FEED_ML);
        change(feedMlFromPercent(percent, max));
      }}/>
    </div>
    <div className="amount-scale" aria-hidden="true"><span>{MIN_FEED_ML} mL</span><span>{max} mL</span></div>
    <small className="amount-guidance">{t("月龄参考上限 {max} mL · 每次喂量可有差异", { max })}</small>
  </div>;
}

function SlideRecord({ complete }: { complete:()=>void }) {
  const { t } = useLanguage();
  const track = useRef<HTMLDivElement>(null);
  const progressValue = useRef(0);
  const active = useRef(false);
  const [progress,setProgress] = useState(0);
  const move = (clientX:number) => { const box=track.current?.getBoundingClientRect(); if(!box)return; const next=Math.min(1,Math.max(0,(clientX-box.left-32)/(box.width-64))); progressValue.current=next; setProgress(next); };
  const finish = () => { if(!active.current)return; active.current=false; if(progressValue.current>.82)complete(); progressValue.current=0; setProgress(0); };
  useEffect(()=>{
    const onMove=(event:globalThis.PointerEvent)=>{if(active.current)move(event.clientX);};
    const onUp=()=>{if(active.current)finish();};
    window.addEventListener("pointermove",onMove);
    window.addEventListener("pointerup",onUp);
    window.addEventListener("pointercancel",onUp);
    return()=>{window.removeEventListener("pointermove",onMove);window.removeEventListener("pointerup",onUp);window.removeEventListener("pointercancel",onUp);};
  });
  const start = (e:PointerEvent<HTMLButtonElement>) => { e.stopPropagation(); e.currentTarget.setPointerCapture(e.pointerId); active.current=true; progressValue.current=0; setProgress(0); };
  return <div ref={track} className="f-slide" style={{"--p":progress} as React.CSSProperties} data-scroll-drag="ignore" data-testid="record-slider"><button type="button" className="f-slide-thumb" aria-label={t("向右滑动完成本次喂养，按回车也可记录")} onPointerDown={start} onPointerMove={e=>active.current&&move(e.clientX)} onPointerUp={finish} onPointerCancel={finish} onKeyDown={e=>{if(e.key==="Enter"||e.key===" "){e.preventDefault();complete();}}}><ArrowRightIcon /></button><span>{t("滑动完成本次喂养")}</span><b aria-hidden="true">›››</b></div>;
}

// 预览使用模拟键盘，独立 H5 使用设备原生键盘。
function PreviewInput(props: React.InputHTMLAttributes<HTMLInputElement>) {
  const keyboard = useKeyboard();
  return <KeyboardInput {...props} onBlur={event=>{if (!(event.relatedTarget instanceof HTMLInputElement)) keyboard.hide();}}/>;
}

// 登录和注册共用表单，认证成功后由调用方启动同步。
function AuthDialog({preview, close, complete, hideKeyboard=()=>{}}: {preview:boolean; close:()=>void; complete:(user:{id:string;email:string})=>void; hideKeyboard?:()=>void}) {
  const { t, message } = useLanguage();
  const [register,setRegister]=useState(false);
  const [email,setEmail]=useState("");
  const [password,setPassword]=useState("");
  const [showPassword,setShowPassword]=useState(false);
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const Input = preview ? PreviewInput : "input";
  const submit=async(event:React.FormEvent)=>{event.preventDefault();setBusy(true);setError("");try{const user=await request<{id:string;email:string}>(register?"/api/register":"/api/login","POST",{email,password});hideKeyboard();complete(user);}catch(e){setError(e instanceof Error?e.message:"连接失败");}finally{setBusy(false);}};
  const content=<div className="auth-content"><p>{t("登录后同步喂养记录和设置，并与其他设备视频通话。")}</p><form onSubmit={submit}><label>{t("邮箱")}<Input type="email" required autoComplete="email" value={email} onChange={event=>setEmail(event.currentTarget.value)}/></label><div className="password-group"><label htmlFor="auth-password">{t("密码")}</label><div className="password-field"><Input id="auth-password" type={showPassword?"text":"password"} required minLength={8} maxLength={128} autoComplete={register?"new-password":"current-password"} value={password} onChange={event=>setPassword(event.currentTarget.value)}/><button type="button" aria-label={showPassword?t("隐藏密码"):t("显示密码")} onPointerDown={event=>event.preventDefault()} onClick={()=>setShowPassword(visible=>!visible)}>{showPassword?t("隐藏"):t("显示密码")}</button></div></div>{error&&<p className="auth-error" role="alert">{message(error)}</p>}<button className="save" disabled={busy} type="submit">{busy?t("请稍候…"):register?t("注册并同步"):t("登录并同步")}</button></form><button className="auth-switch" type="button" onClick={()=>{hideKeyboard();setShowPassword(false);setRegister(!register);setError("");}}>{register?t("已有账号？登录"):t("没有账号？注册")}</button></div>;
  if(preview)return <BottomSheet open onOpenChange={open=>{if(!open){hideKeyboard();close();}}} title={register?t("创建账号"):t("登录以同步")}>{content}</BottomSheet>;
  return <div className="confirm-overlay auth-overlay"><section role="dialog" aria-modal="true" aria-label={register?t("注册账号"):t("登录账号")}><header><h2>{register?t("创建账号"):t("登录以同步")}</h2><button type="button" aria-label={t("关闭弹窗")} onClick={close}>×</button></header>{content}</section></div>;
}

// 手机预览关闭弹层时同步收起模拟键盘。
function PreviewAuthDialog(props:{close:()=>void;complete:(user:{id:string;email:string})=>void}) {
  const keyboard=useKeyboard();
  return <AuthDialog {...props} preview hideKeyboard={keyboard.hide}/>;
}

/** 显示单个参与者的视频与远端音频；播放受浏览器限制时提供明确的手动开启入口。 */
function CallMedia({participant, local=false}: {participant:RTKParticipant|RTKSelf;local?:boolean}) {
  const { t, message } = useLanguage();
  const videoRef=useRef<HTMLVideoElement>(null);
  const audioRef=useRef<HTMLAudioElement>(null);
  const [blocked,setBlocked]=useState(false);
  const [playError,setPlayError]=useState("");
  const {videoEnabled,videoTrack,audioEnabled,audioTrack}=participant;
  useEffect(()=>{
    const video=videoRef.current;
    if(!video)return;
    if(local)(participant as RTKSelf).registerVideoElement(video,true);
    else participant.registerVideoElement(video);
    return()=>{if(local)(participant as RTKSelf).deregisterVideoElement(video,true);else participant.deregisterVideoElement(video);video.srcObject=null;};
  },[participant,local,videoTrack,videoEnabled]);
  useEffect(()=>{
    const audio=audioRef.current;
    if(!audio||local||!audioEnabled||!audioTrack)return;
    let cancelled=false;
    audio.srcObject=new MediaStream([audioTrack]);
    setBlocked(false);setPlayError("");
    void audio.play().catch(error=>{if(cancelled)return;if(error.name==="NotAllowedError")setBlocked(true);else setPlayError("无法播放对方声音，请检查设备音频输出");});
    return()=>{cancelled=true;audio.pause();audio.srcObject=null;};
  },[participant,local,audioEnabled,audioTrack]);
  /** 用户点击恢复声音播放，使 Safari/Chrome 的自动播放限制可见且可处理。 */
  const playAudio=async()=>{try{await audioRef.current?.play();setBlocked(false);setPlayError("");}catch{setPlayError("无法播放声音，请检查浏览器和设备音量");}};
  return <div className={`call-media${local?" call-local":""}`}>
    <video ref={videoRef} autoPlay muted playsInline aria-label={local?t("本机视频"):t("对方视频")} style={{opacity:videoEnabled?1:0}}/>
    {!videoEnabled&&<div className="call-camera-off"><VideoIcon/><span>{local?t("摄像头已关闭"):t("等待对方画面")}</span></div>}
    {!local&&<audio ref={audioRef} autoPlay/>}
    <span className="call-media-label">{local?t("我"):participant.name}{!audioEnabled&&t(" · 已静音")}</span>
    {blocked&&<button className="call-play-audio" type="button" onClick={()=>void playAudio()}>{t("轻触开启声音")}</button>}
    {playError&&<p className="call-play-error" role="alert">{message(playError)}</p>}
  </div>;
}

/** 自动接听使用非模态浮窗；手动呼叫沿用全屏通话界面。 */
function VideoCallPanel({video}: {video:ReturnType<typeof useVideoCalls>}) {
  const { t, message } = useLanguage();
  const [busy,setBusy]=useState(false);
  const dialogRef=useRef<HTMLElement>(null);
  const floating=video.call?.autoAnswered===true;
  useEffect(()=>{if(!floating)dialogRef.current?.focus();},[floating]);
  if(!video.call)return null;
  const {call,meeting}=video;
  const remote=meeting?.participants.joined.toArray()[0];
  /** 避免连续点击音视频开关产生竞态；失败信息由 hook 展示。 */
  const toggle=async(kind:"audio"|"video")=>{setBusy(true);try{await video.toggle(kind);}finally{setBusy(false);}};
  return <section ref={dialogRef} tabIndex={floating?undefined:-1} className={`call-overlay${floating?" call-floating":""}`} role="dialog" aria-modal={!floating} aria-label={t("视频通话")}>
    <header className="call-heading"><span>{floating?t("自动接听"):t("视频通话")}</span><strong>{call.peer}</strong><small role="status">{call.phase==="incoming"?t("邀请你进行视频通话"):call.phase==="calling"?t("正在呼叫…"):call.phase==="connecting"?(floating?t("正在连接…"):t("正在连接，请允许摄像头和麦克风访问…")):t("通话中")}</small></header>
    <div className="call-stage">
      {remote?<CallMedia participant={remote}/>:<div className="call-waiting"><VideoIcon/><p>{call.phase==="incoming"?t("接听后开启摄像头和麦克风"):call.phase==="active"?t("等待对方进入通话"):t("让陪伴近一点")}</p></div>}
      {meeting&&<CallMedia participant={meeting.self} local/>}
    </div>
    {video.error&&<p className="call-error" role="alert">{message(video.error)}</p>}
    <footer className="call-controls">
      {call.phase==="incoming"&&<button type="button" className="call-accept" onClick={()=>video.accept()}>{t("接听")}</button>}
      {call.phase==="active"&&meeting&&<><button type="button" disabled={busy} aria-pressed={!meeting.self.audioEnabled} onClick={()=>void toggle("audio")}>{meeting.self.audioEnabled?t("静音"):t("取消静音")}</button><button type="button" disabled={busy} aria-pressed={!meeting.self.videoEnabled} onClick={()=>void toggle("video")}>{meeting.self.videoEnabled?t("关闭摄像头"):t("开启摄像头")}</button></>}
      <button type="button" className="call-hangup" disabled={call.id==="pending"} onClick={video.end}>{call.phase==="incoming"?t("拒绝"):call.phase==="calling"?t("取消呼叫"):t("挂断")}</button>
    </footer>
  </section>;
}

/** 受保护手机预览中的通话挂载到屏幕 portal，独立于滚动内容并保留设备安全区。 */
function PreviewVideoCallPanel({video,dark}: {video:ReturnType<typeof useVideoCalls>;dark:boolean}) {
  const {screenRef}=useScreenPortal();
  const {device}=useMobileDevice();
  const {keyboardHeight}=useKeyboardInsets();
  if(!screenRef.current)return null;
  return createPortal(<div className={`feedie call-preview-layer ${dark?"dark":"light"}`} style={{bottom:Math.max(device.geometry.safeArea.bottom,keyboardHeight)}}><VideoCallPanel video={video}/></div>,screenRef.current);
}

// 喂养数据和偏好通过本机快照同步，离线时仍可正常记录。
export function FeedieApp({preview=false,hideKeyboard}: {preview?:boolean;hideKeyboard?:()=>void}) {
  const { t, message, locale, preference, changeLanguage } = useLanguage();
  const [prefs,setPrefs]=useState<Prefs>(()=>demo?{...defaults,theme:"dark"}:{...defaults,...getSaved("feedie.prefs",{})});
  const [entries,setEntries]=useState<Entry[]>(seed);
  const [user,setUser]=useState<{id:string;email:string}|null>(null);
  useDevicePresence(!demo&&!preview,user?.id);
  const [autoAnswer,setAutoAnswer]=useState(()=>!demo&&getSaved<boolean>(autoAnswerKey,false)===true);
  const video=useVideoCalls(demo?undefined:user?.id,autoAnswer);
  const modalCall=Boolean(video.call&&!video.call.autoAnswered);
  const [authOpen,setAuthOpen]=useState(false);
  const [syncBusy,setSyncBusy]=useState(false);
  const [syncMessage,setSyncMessage]=useState("");
  const [importBusy,setImportBusy]=useState(false);
  const [importMessage,setImportMessage]=useState<ImportResult | null>(null);
  const scheduleSyncRef=useRef<()=>void>(()=>{});
  const syncNowRef=useRef<()=>void>(()=>{});
  const dataRef=useRef({entries,prefs});
  const snapshotRef=useRef<Snapshot|null>(null);
  dataRef.current={entries,prefs};
  // 应用合并结果前同步更新引用，防止异步请求读到旧页面状态。
  function applySnapshot(snapshot:Snapshot) {
    const nextEntries=Object.values(snapshot.records).map(item=>item.value).filter((item):item is Entry=>item!==null) as Entry[];
    const nextPrefs={...defaults,...Object.fromEntries(Object.entries(snapshot.settings).map(([key,item])=>[key,item.value]))};
    const previous=dataRef.current;
    dataRef.current={entries:nextEntries,prefs:nextPrefs};
    if(JSON.stringify(previous.entries)!==JSON.stringify(nextEntries))setEntries(nextEntries);
    if(JSON.stringify(previous.prefs)!==JSON.stringify(nextPrefs))setPrefs(nextPrefs);
  }
  // 合并此页面的修改和其他标签页共享的快照，再用于网络同步。
  function captureSnapshot() {
    const {entries:currentEntries,prefs:currentPrefs}=dataRef.current;
    const local=snapshotRef.current?trackChanges(currentEntries,currentPrefs,snapshotRef.current):track(currentEntries,currentPrefs);
    const saved=localStorage.getItem("feedie.sync");
    const merged=saved?mergeSnapshots(local,JSON.parse(saved) as Snapshot):local;
    snapshotRef.current=merged;
    storeSnapshot(merged);
    applySnapshot(merged);
    return merged;
  }
  const [now,setNow]=useState(()=>new Date());
  const [page,setPage]=useState<"home"|"history"|"settings"|"calls">("home");
  const [ml,setMl]=useState(prefs.ml);
  const [sleeping,setSleeping]=useState(false);
  const [draft,setDraft]=useState<Draft|null>(null);
  const [confirmDelete,setConfirmDelete]=useState(false);
  const [undo,setUndo]=useState<Entry|null>(null);
  const [toast,setToast]=useState("");
  // 来电可发生在任意页面，结束或失败信息也应在当前页面可见。
  useEffect(()=>{if(!video.notice)return;setToast(video.error||video.notice);const timer=window.setTimeout(()=>setToast(""),6000);return()=>clearTimeout(timer);},[video.notice,video.error]);
  const idleRef=useRef<number|null>(null);
  const undoRef=useRef<number|null>(null);
  const wakeRef=useRef<{release:()=>Promise<void>}|null>(null);
  const swipeRef=useRef<{x:number;y:number}|null>(null);
  // 模态通话收起模拟键盘，自动接听的浮窗保留当前页面和输入焦点。
  const callId=video.call?.id;
  useEffect(()=>{
    if(!callId)return;
    if(modalCall)hideKeyboard?.();
    setSleeping(false);
  },[callId,modalCall,hideKeyboard]);
  useEffect(()=>{const id=window.setInterval(()=>setNow(new Date()),1000);return()=>clearInterval(id);},[]);
  useEffect(()=>{if(!demo)localStorage.setItem("feedie.entries",JSON.stringify(entries));},[entries]);
  useEffect(()=>{if(!demo)localStorage.setItem("feedie.prefs",JSON.stringify(prefs));},[prefs]);
  // 本机先落盘，随后安排同步；离线修改在恢复网络时继续上传。
  useEffect(()=>{if(!demo){captureSnapshot();scheduleSyncRef.current();}},[entries,prefs]);
  // 同源标签页共享 localStorage；用字段版本合并，不能把另一个标签页的新记录当成删除。
  useEffect(()=>{
    if(demo)return;
    const onStorage=(event:StorageEvent)=>{
      if(event.key==="feedie.sync"&&event.newValue){captureSnapshot();scheduleSyncRef.current();}
      if(event.storageArea===localStorage&&(event.key===autoAnswerKey||event.key===null)){
        setAutoAnswer(getSaved<boolean>(autoAnswerKey,false)===true);
      }
    };
    window.addEventListener("storage",onStorage);
    return()=>window.removeEventListener("storage",onStorage);
  },[]);
  // 恢复会话遇到网络错误时重试；未登录是正常状态，不反复请求。
  useEffect(()=>{
    if(demo)return;
    let cancelled=false, restoring=false, retry:number|undefined;
    const restore=async()=>{
      if(cancelled||restoring)return;
      if(retry!==undefined){clearTimeout(retry);retry=undefined;}
      restoring=true;
      try {const account=await request<{id:string;email:string}>("/api/session");if(!cancelled)setUser(current=>current??account);}
      catch(error){if(cancelled||error instanceof ApiError&&error.status===401)return;setSyncMessage("连接失败，将自动重试");retry=window.setTimeout(restore,30000);}
      finally {restoring=false;}
    };
    void restore();
    const reconnect=()=>{if(retry!==undefined)void restore();};
    window.addEventListener("online",reconnect);
    return()=>{cancelled=true;if(retry!==undefined)clearTimeout(retry);window.removeEventListener("online",reconnect);};
  },[]);
  // 同一设备串行同步，并在请求期间有新修改时再执行一次。
  useEffect(()=>{
    if(!user||demo)return;
    const account=user;
    let cancelled=false,inFlight=false,pending=false,timer:number|undefined;
    const run=async()=>{
      if(cancelled)return;
      if(inFlight){pending=true;return;}
      if(!navigator.onLine){setSyncMessage("当前离线，联网后自动同步");return;}
      inFlight=true;pending=false;setSyncBusy(true);setSyncMessage("正在同步…");
      let failed=false;
      try {
        const started=captureSnapshot();
        const cloud=await syncData(account,started);
        if(cancelled)return;
        const latest=captureSnapshot();
        if(JSON.stringify(started)!==JSON.stringify(latest))pending=true;
        const merged=mergeSnapshots(latest,cloud);
        snapshotRef.current=merged;
        storeSnapshot(merged);
        applySnapshot(merged);
        setSyncMessage(pending?"有新修改，正在同步…":"已同步");
      } catch(error) {
        if(cancelled)return;
        failed=true;
        if(error instanceof ApiError&&error.status===401){setUser(null);setSyncMessage("登录已过期，请重新登录");}
        else setSyncMessage(`${error instanceof Error?error.message:"同步失败"}，稍后自动重试`);
      } finally {
        inFlight=false;
        if(!cancelled){setSyncBusy(false);if(pending&&!failed)schedule();}
      }
    };
    const schedule=()=>{
      if(cancelled)return;
      if(inFlight){pending=true;return;}
      if(timer!==undefined)clearTimeout(timer);
      setSyncMessage("等待同步…");
      timer=window.setTimeout(()=>{timer=undefined;void run();},600);
    };
    const resume=()=>{if(document.visibilityState==="visible")void run();};
    scheduleSyncRef.current=schedule;
    syncNowRef.current=()=>{void run();};
    window.addEventListener("online",resume);
    document.addEventListener("visibilitychange",resume);
    const poll=window.setInterval(resume,30000);
    void run();
    return()=>{cancelled=true;scheduleSyncRef.current=()=>{};syncNowRef.current=()=>{};if(timer!==undefined)clearTimeout(timer);clearInterval(poll);window.removeEventListener("online",resume);document.removeEventListener("visibilitychange",resume);};
  },[user]);
  useEffect(()=>{setMl(prefs.ml);},[prefs.ml]);
  useEffect(()=>{const reset=()=>{if(sleeping)return;if(idleRef.current)clearTimeout(idleRef.current);if(prefs.sleep&&page==="home"&&!draft&&!video.call)idleRef.current=window.setTimeout(()=>setSleeping(true),prefs.sleep*1000);};reset();window.addEventListener("pointerdown",reset);window.addEventListener("keydown",reset);return()=>{window.removeEventListener("pointerdown",reset);window.removeEventListener("keydown",reset);if(idleRef.current)clearTimeout(idleRef.current);};},[prefs.sleep,page,draft,sleeping,Boolean(video.call)]);
  useEffect(()=>{
    let cancelled=false;
    const sync=async()=>{
      if(!prefs.keepAwake||document.visibilityState!=="visible"){
        await wakeRef.current?.release();wakeRef.current=null;return;
      }
      if(!("wakeLock" in navigator)){setToast("当前浏览器不支持保持常亮");return;}
      try{const lock=await navigator.wakeLock.request("screen");if(cancelled)await lock.release();else wakeRef.current=lock;}
      catch{setToast("当前设备无法保持常亮");}
    };
    void sync();document.addEventListener("visibilitychange",sync);
    return()=>{cancelled=true;document.removeEventListener("visibilitychange",sync);void wakeRef.current?.release();wakeRef.current=null;};
  },[prefs.keepAwake]);
  const sorted=useMemo(()=>[...entries].sort((a,b)=>+new Date(b.at)-+new Date(a.at)),[entries]);
  const dailyTotals=useMemo(()=>{
    const totals=new Map<string,number>();
    for(const entry of entries){const key=dayKey(new Date(entry.at));totals.set(key,(totals.get(key)??0)+(Number.isFinite(entry.ml)?entry.ml:0));}
    return totals;
  },[entries]);
  const todayKey=dayKey(now);
  const todayTotal=dailyTotals.get(todayKey)??0;
  const sliderMax=feedSliderMax(prefs.birthDate,now);
  const currentFeedMl=clampFeedMl(ml,sliderMax);
  const latest=sorted[0], last=latest?new Date(latest.at):null;
  const elapsed=last?Math.max(0,Math.floor((+now-+last)/60000)):0;
  const due=last?new Date(+last+prefs.interval*60000):null;
  const remaining=due?Math.ceil((+due-+now)/60000):null;
  const ratio=Math.min(1,elapsed/prefs.interval);
  const dark=prefs.theme==="dark"||(prefs.theme==="auto"&&(now.getHours()<7||now.getHours()>=19));
  const dueCopy=remaining===null?t("完成第一笔记录，开始计时"):remaining<=0?t("已到提醒时间 · {duration}", { duration: spanText(-remaining, t) }):t("还有 {minutes} 分钟", { minutes: remaining });
  const changePref=<K extends keyof Prefs>(key:K,value:Prefs[K])=>setPrefs(p=>({...p,[key]:value}));
  /** 当前浏览器独立保存自动接听。保存失败时保留原状态并提示。 */
  const toggleAutoAnswer=()=>{
    const next=!autoAnswer;
    try{localStorage.setItem(autoAnswerKey,JSON.stringify(next));}
    catch{setToast("无法保存自动接听设置，请检查浏览器存储权限");return;}
    setAutoAnswer(next);
  };
  const saveNow=()=>{const item={id:`${Date.now()}-${Math.random().toString(36).slice(2,7)}`,at:now.toISOString(),ml:currentFeedMl};setEntries(e=>[item,...e]);setUndo(item);setToast("已记录本次喂养");setMl(clampFeedMl(prefs.ml,sliderMax));if(undoRef.current)clearTimeout(undoRef.current);undoRef.current=window.setTimeout(()=>{setUndo(null);setToast("");},6000);};
  const revert=()=>{if(undo)setEntries(e=>e.filter(x=>x.id!==undo.id));setUndo(null);setToast("已撤销记录");window.setTimeout(()=>setToast(""),2200);};
  const openDraft=(entry?:Entry)=>{const date=entry?new Date(entry.at):now;setDraft({id:entry?.id,day:dayKey(date),hour:date.getHours(),minute:date.getMinutes(),ml:entry?.ml??prefs.ml});setConfirmDelete(false);};
  const saveDraft=()=>{if(!draft)return;const at=new Date(`${draft.day}T${String(draft.hour).padStart(2,"0")}:${String(draft.minute).padStart(2,"0")}:00`);if(Number.isNaN(+at)||+at>+now+60000){setToast("时间不能晚于现在");return;}const item={id:draft.id??`${Date.now()}-manual`,at:at.toISOString(),ml:draft.ml};setEntries(e=>draft.id?e.map(x=>x.id===draft.id?item:x):[...e,item]);setDraft(null);setToast("记录已保存");window.setTimeout(()=>setToast(""),2200);};
  const deleteDraft=()=>{if(!draft?.id)return;setEntries(e=>e.filter(x=>x.id!==draft.id));setDraft(null);setConfirmDelete(false);setToast("记录已删除");window.setTimeout(()=>setToast(""),2200);};
  // 校验整个备份后按 ID 合并；当前设备已有的记录始终保留。
  const importEntries=async(event:React.ChangeEvent<HTMLInputElement>)=>{
    const input=event.currentTarget;
    const file=input.files?.[0];
    input.value="";
    if(!file)return;
    setImportBusy(true);setImportMessage(null);
    try {
      const imported=parseRecords(await file.text());
      const existing=dataRef.current.entries;
      const ids=new Set(existing.map(entry=>entry.id));
      const additions:Entry[]=[];
      for(const entry of imported){if(!ids.has(entry.id)){ids.add(entry.id);additions.push(entry);}}
      // 备份没有修改时间，使用初始版本；同步时已有云端版本优先，避免旧备份覆盖新记录。
      const snapshot=captureSnapshot();
      for(const entry of additions)snapshot.records[entry.id]={version:"0000000000000-initial",value:entry};
      snapshotRef.current=snapshot;
      storeSnapshot(snapshot);
      setEntries([...existing,...additions]);
      setImportMessage({ added: additions.length, skipped: imported.length - additions.length, signedIn: Boolean(user) });
    } catch(error) {
      setImportMessage({ error: error instanceof Error ? error.message : "读取文件失败" });
    }
    finally {setImportBusy(false);}
  };
  const exportEntries=()=>{const url=URL.createObjectURL(new Blob([JSON.stringify({version:1,entries:sorted,prefs},null,2)],{type:"application/json"}));const link=document.createElement("a");link.href=url;link.download=`feedie-${dayKey(new Date())}.json`;link.click();window.setTimeout(()=>URL.revokeObjectURL(url),1000);};
  const onTouchStart=(e:TouchEvent<HTMLDivElement>)=>{const t=e.touches[0];if(t)swipeRef.current={x:t.clientX,y:t.clientY};};
  const onTouchEnd=(e:TouchEvent<HTMLDivElement>)=>{const start=swipeRef.current,t=e.changedTouches[0];swipeRef.current=null;if(!start||!t||sleeping||draft||modalCall||(e.target instanceof Element&&e.target.closest(".call-overlay")))return;const dx=t.clientX-start.x,dy=t.clientY-start.y;if(Math.abs(dx)<64||Math.abs(dx)<Math.abs(dy)*1.3)return;if(page==="home"&&start.x<32&&dx>0)setPage("history");if(page==="history"&&dx<0)setPage("home");};
  const dateOptions=Array.from({length:14},(_,i)=>{const date=new Date(now);date.setDate(date.getDate()-i);return dayKey(date);});
  const changeBirthDate=(value:string)=>{
    if(value&&(!isDateKey(value)||value>todayKey)){setToast("出生日期不能晚于今天");window.setTimeout(()=>setToast(""),2200);return;}
    changePref("birthDate",value);
    const nextMax=feedSliderMax(value,now);
    setMl(current=>clampFeedMl(current,nextMax));
  };
  if(draft&&!dateOptions.includes(draft.day))dateOptions.push(draft.day);
  return <div lang={locale} className={`feedie ${dark?"dark":"light"}`} onTouchStart={onTouchStart} onTouchEnd={onTouchEnd} data-testid="feedie-app">
    {page==="home"&&<main inert={modalCall} className="home" aria-label={t("喂养状态")}><nav className="home-actions" aria-label={t("常用操作")}><button type="button" className="home-action edge-settings" onClick={()=>setPage("settings")} aria-label={t("打开设置")}><GearIcon/><span>{t("设置")}</span></button><button type="button" className="home-action edge-history" onClick={()=>setPage("history")} aria-label={t("查看喂养记录")}><HamburgerMenuIcon/><span>{t("记录")}</span></button><button type="button" className="home-action edge-video" aria-label={t("打开视频通话")} onClick={()=>{hideKeyboard?.();setPage("calls");}}><VideoIcon/><span>{t("视频")}</span></button></nav><section className="home-left"><header className="home-header"><div className="brand">Quiet Gauge<small>{t("记住每一次温柔的守护")}</small></div><div className="today"><span>{dayKey(now)} · {now.toLocaleDateString(locale, { weekday: "long" })}</span><strong>{t("今日 {amount} mL", { amount: todayTotal })}</strong>{(user||syncMessage)&&<small className="sync-indicator">{syncBusy?t("同步中"):syncMessage==="已同步"?t("已同步"):syncMessage.includes("离线")?t("离线 · 待同步"):syncMessage.includes("等待")?t("等待同步"):syncMessage?t("同步待处理"):t("准备同步")}</small>}</div></header><div className="clock"><time dateTime={now.toISOString()}>{hhmm(now)}</time></div><div className="last-landscape"><span>{t("上次喂养")}</span><strong>{last?`${hhmm(last)} · ${latest.ml} mL`:t("尚无记录")}</strong></div></section><section className="home-right"><div className="interval"><span className="caption">{t("已间隔")}</span><strong className="elapsed">{last?spanText(elapsed, t):t("尚未开始")}</strong><span className={`due ${remaining!==null&&remaining<=prefs.advance?"alert":""}`} aria-live="polite">{dueCopy}</span><div className="timeline-labels"><span>{t("上次喂养")}<strong>{last?hhmm(last):"—"}</strong></span><span>{t("下次喂养")}<strong>{due?hhmm(due):"—"}</strong></span></div><div className="progress" role="progressbar" aria-label={t("喂养提醒进度")} aria-valuenow={Math.round(ratio*100)} aria-valuemin={0} aria-valuemax={100}><span style={{width:`${ratio*100}%`}}/><i style={{left:`${ratio*100}%`}}/></div><div className="scale"><span>0</span><span>{spanText(prefs.interval, t)}</span></div><div className="last-portrait"><span>{t("上次喂养")}</span><strong>{last?`${hhmm(last)} · ${latest.ml} mL`:t("尚无记录")}</strong></div></div><div className="entry"><div className="entry-amount"><AmountSlider value={currentFeedMl} max={sliderMax} change={setMl} complete={saveNow}/></div></div></section></main>}
    {page==="history"&&<main inert={modalCall} className="inner history" aria-label={t("喂养记录")}><header className="inner-header"><button type="button" aria-label={t("返回主页")} onClick={()=>setPage("home")}><ChevronLeftIcon/></button><h1>{t("喂养记录")}</h1><span/></header><div className="history-body"><div className="history-top"><strong>{sorted.length}</strong><span>{t("条记录")}</span><button type="button" onClick={()=>openDraft()}><PlusIcon/>{t("补录")}</button></div>{sorted.length?<div className="record-list">{sorted.map((item,index)=>{const date=new Date(item.at),key=dayKey(date),prev=sorted[index-1];return <div key={item.id}>{(!prev||dayKey(new Date(prev.at))!==key)&&<h2><span>{key}</span><strong>{t("合计 {amount} mL", { amount: dailyTotals.get(key) ?? 0 })}</strong></h2>}<button type="button" className="record-row" onClick={()=>openDraft(item)}><time>{hhmm(date)}</time><span>{item.ml} mL</span><b>›</b></button></div>;})}</div>:<div className="empty"><strong>{t("还没有喂养记录")}</strong><span>{t("可在主屏滑动记录，或点「补录」。")}</span></div>}</div></main>}
    {page==="settings"&&<main inert={modalCall} className="inner settings" aria-label={t("设置")}><header className="inner-header"><button type="button" aria-label={t("返回主页")} onClick={()=>setPage("home")}><ChevronLeftIcon/></button><h1>{t("设置")}</h1><span/></header><div className="settings-body"><section><h2>{t("喂养")}</h2><label className="setting-row"><div><strong>{t("宝宝出生日期")}</strong><small>{t("用于计算主屏月龄参考上限")}</small></div><input className="date-setting" type="date" aria-label={t("宝宝出生日期")} max={todayKey} value={isDateKey(prefs.birthDate)&&prefs.birthDate<=todayKey?prefs.birthDate:""} onChange={event=>changeBirthDate(event.currentTarget.value)}/></label><div className="setting-row"><div><strong>{t("默认奶量")}</strong><small>{t("记录前可临时调整")}</small></div><Stepper value={prefs.ml} change={v=>changePref("ml",v)} min={10} label={t("默认奶量")}/></div><div className="setting-row"><div><strong>{t("提醒间隔")}</strong><small>{t("从上次喂养时间开始")}</small></div><Stepper value={prefs.interval} change={v=>changePref("interval",v)} min={30} max={360} step={15} unit={t("分")} label={t("提醒间隔")}/></div><div className="setting-row"><div><strong>{t("提前提示")}</strong></div><select aria-label={t("提前提示")} value={prefs.advance} onChange={e=>changePref("advance",Number(e.target.value))}><option value={0}>{t("不提前")}</option><option value={10}>{t("10 分钟")}</option><option value={15}>{t("15 分钟")}</option><option value={30}>{t("30 分钟")}</option></select></div></section><section><h2>{t("显示")}</h2>
        <label className="setting-row">
          <strong>{t("语言")}</strong>
          <select value={preference} onChange={event => {
            if (!changeLanguage(event.currentTarget.value as LanguagePreference)) {
              setToast("无法保存语言设置，请检查浏览器存储权限");
            }
          }}>
            <option value="auto">{t("跟随系统")}</option>
            <option value="zh-CN" lang="zh-CN">中文</option>
            <option value="en" lang="en">English</option>
          </select>
        </label>
        <div className="theme-setting"><strong>{t("主题模式")}</strong><small>{t("自动按本地时间 07:00–19:00 切换")}</small><div className="segmented" role="group" aria-label={t("主题模式")}>{(["auto","light","dark"] as const).map(value=><button key={value} type="button" aria-pressed={prefs.theme===value} onClick={()=>changePref("theme",value)}>{value==="auto"?t("自动"):value==="light"?t("亮色"):t("暗色")}</button>)}</div></div><div className="setting-row"><div><strong>{t("睡眠模式")}</strong><small>{t("无操作后仅显示时间")}</small></div><select aria-label={t("屏幕超时")} value={prefs.sleep} onChange={e=>changePref("sleep",Number(e.target.value))}><option value={0}>{t("关闭")}</option><option value={30}>{t("30 秒")}</option><option value={60}>{t("1 分钟")}</option><option value={120}>{t("2 分钟")}</option><option value={300}>{t("5 分钟")}</option></select></div><div className="setting-row"><div><strong>{t("保持屏幕常亮")}</strong><small>{t("页面打开时尝试阻止系统锁屏")}</small></div><button type="button" className="switch" role="switch" aria-checked={prefs.keepAwake} onClick={()=>changePref("keepAwake",!prefs.keepAwake)}><span/></button></div></section>
      <section>
        <h2>{t("视频通话")}</h2>
        <div className="setting-row">
          <div>
            <strong id="auto-answer-label">{t("自动接听视频")}</strong>
            <small id="auto-answer-description">{t("本浏览器收到同账号来电时自动接听，并尝试开启摄像头和麦克风。")}</small>
          </div>
          <button type="button" className="switch" role="switch" aria-labelledby="auto-answer-label" aria-describedby="auto-answer-description" aria-checked={autoAnswer} disabled={demo} onClick={toggleAutoAnswer}>
            <span/>
          </button>
        </div>
      </section>
      <section><h2>{t("数据")}</h2><button className="export" type="button" disabled={syncBusy||importBusy||demo} onClick={()=>user?syncNowRef.current():setAuthOpen(true)}>{syncBusy?t("正在同步…"):user?t("立即同步"):t("登录以同步")}<span>›</span></button>{user&&<><p>{t("已登录：{email}", { email: user.email })}</p><button className="export" type="button" onClick={async()=>{try{await request("/api/logout","POST");setUser(null);setSyncMessage("已退出登录");}catch(e){setSyncMessage(e instanceof Error?e.message:"退出失败");}}}>{t("退出登录")}<span>›</span></button></>}{syncMessage&&<p role="status">{message(syncMessage)}</p>}<label className={`export import-action${syncBusy||importBusy||demo?" disabled":""}`}> {importBusy?t("正在导入…"):t("导入记录 JSON")}<span aria-hidden="true">›</span><input type="file" accept=".json,application/json" disabled={syncBusy||importBusy||demo} aria-label={t("导入记录 JSON")} onChange={importEntries}/></label>{importMessage&&<p role="status">{"error" in importMessage ? message(importMessage.error) : <>
        {t("已导入 {added} 条，跳过 {skipped} 条已有记录。", { added: importMessage.added, skipped: importMessage.skipped })}{" "}{t(importMessage.signedIn ? "将自动同步。" : "登录后可自动同步。")}
      </>}</p>}<button className="export" type="button" onClick={exportEntries}>{t("导出记录 JSON")}<span>›</span></button><p>{t("记录保存在当前浏览器；登录后会自动同步到其他设备。")}</p></section></div></main>}
    {page==="calls"&&<main inert={modalCall} className="inner calls-page" aria-label={t("通话设备")}>
      <header className="inner-header">
        <button type="button" aria-label={t("返回主页")} onClick={()=>setPage("home")}><ChevronLeftIcon/></button>
        <h1>{t("视频通话")}</h1><span/>
      </header>
      <div className="calls-body">
        <div className="calls-intro">
          <VideoIcon/><h2>{t("与另一端，面对面")}</h2>
          <p>{t("在其他设备打开 Feedie，登录同一账号即可通话。")}</p>
        </div>
        {!user?<div className="calls-empty">
          <p>{demo?t("示例模式暂不支持视频通话"):t("登录后查看其他在线设备")}</p>
          <button type="button" className="save" disabled={demo} onClick={()=>{hideKeyboard?.();setAuthOpen(true);}}>{t("登录账号")}</button>
        </div>:<>
          <div className="call-device-current">
            <span className={`call-presence ${video.status}`}/>
            <div>
              <strong>{t("本机 · {name}", { name: video.deviceName })}</strong>
              <small>{video.status==="online"?t("已连接，保持页面打开以接听"):video.status==="connecting"?t("正在连接…"):t("尚未连接")}</small>
            </div>
          </div>
          {video.error&&<div className="calls-service-error">
            <p role="alert">{message(video.error)}</p>
            {video.status==="offline"&&<button type="button" onClick={video.reconnect}>{t("重新连接")}</button>}
          </div>}
          {video.notice&&<p className="call-notice" role="status">{message(video.notice)}</p>}
          <h2 className="calls-list-title">{t("其他在线设备")}<span>{video.devices.length}</span></h2>
          {video.devices.length?<ul className="call-device-list">
            {video.devices.map(device=><li key={device.id}>
              <div><strong>{device.name}</strong><small>{device.busy?t("正在通话"):t("在线")}</small></div>
              <button type="button" disabled={video.status!=="online"||device.busy||Boolean(video.call)} onClick={()=>{hideKeyboard?.();video.start(device);}}>{t("呼叫")}</button>
            </li>)}
          </ul>:<div className="calls-empty">
            <strong>{t("暂未发现其他设备")}</strong>
            <p>{t("请确认另一台设备已登录同一账号，并保持页面在前台。")}</p>
          </div>}
        </>}
        <p className="calls-hint">{t("视频和声音将在接听后开启。手机锁屏或切到后台可能中断连接。")}</p>
      </div>
    </main>}
    {video.call&&(preview?<PreviewVideoCallPanel video={video} dark={dark}/>:<VideoCallPanel video={video}/>)}
    {authOpen&&(preview?<PreviewAuthDialog close={()=>setAuthOpen(false)} complete={account=>{setUser(account);setAuthOpen(false);}}/>:<AuthDialog preview={false} close={()=>setAuthOpen(false)} complete={account=>{setUser(account);setAuthOpen(false);}}/>)}
    {sleeping&&page==="home"&&<button type="button" className="sleep" aria-label={t("轻触唤醒主屏")} onClick={()=>setSleeping(false)}><div className="sleep-clock"><span>{t("当前时间")}</span><time dateTime={now.toISOString()}>{hhmm(now)}</time></div><div className="sleep-interval"><span>{t("距上次喂养")}</span><strong>{last?spanText(elapsed, t):t("尚无记录")}</strong></div><small>{t("轻触唤醒")}</small></button>}
    {draft&&<div className="overlay" onClick={()=>setDraft(null)}><section className="editor" role="dialog" aria-modal="true" aria-label={draft.id?t("修改喂养记录"):t("补录喂养")} onClick={e=>e.stopPropagation()}><header><h2>{draft.id?t("修改记录"):t("补录喂养")}</h2><button type="button" aria-label={t("关闭弹窗")} onClick={()=>setDraft(null)}>×</button></header><label className="edit-row">{t("日期")}<select aria-label={t("日期")} value={draft.day} onChange={e=>setDraft({...draft,day:e.target.value})}>{dateOptions.map(d=><option key={d} value={d}>{d}</option>)}</select></label><div className="edit-row">{t("时间")}<div className="time-select"><select aria-label={t("小时")} value={draft.hour} onChange={e=>setDraft({...draft,hour:Number(e.target.value)})}>{Array.from({length:24},(_,n)=><option key={n} value={n}>{String(n).padStart(2,"0")}</option>)}</select>:<select aria-label={t("分钟")} value={draft.minute} onChange={e=>setDraft({...draft,minute:Number(e.target.value)})}>{Array.from({length:60},(_,n)=><option key={n} value={n}>{String(n).padStart(2,"0")}</option>)}</select></div></div><div className="edit-row">{t("喂养奶量")}<Stepper value={draft.ml} change={v=>setDraft({...draft,ml:v})} label={t("记录奶量")}/></div><button className="save" type="button" onClick={saveDraft}>{t("保存记录")}</button>{draft.id&&<button className="delete" type="button" onClick={()=>setConfirmDelete(true)}>{t("删除这条记录")}</button>}</section></div>}
    {confirmDelete&&<div className="confirm-overlay"><section role="alertdialog" aria-modal="true" aria-label={t("确认删除记录")}><h2>{t("删除这条记录？")}</h2><p>{t("提醒时间会按剩余的最新记录重新计算。")}</p><div><button type="button" onClick={()=>setConfirmDelete(false)}>{t("取消")}</button><button type="button" onClick={deleteDraft}>{t("删除")}</button></div></section></div>}
    {toast&&<div className="toast" role="status">{message(toast)}{undo&&<button type="button" onClick={revert}>{t("撤销")}</button>}</div>}
  </div>;
}

// 预览路由与来电浮层使用受保护运行时的键盘关闭接口。
export default function Prototype(){const keyboard=useKeyboard();return <MobileScroll className="feedie-scroll"><LanguageProvider><FeedieApp preview hideKeyboard={keyboard.hide}/></LanguageProvider></MobileScroll>;}

