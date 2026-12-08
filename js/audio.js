export const RESONANCE_SCALE=Object.freeze([293.66,329.63,392.00,440.00,523.25,587.33,659.25,783.99]);

const clamp=(value,min,max)=>Math.max(min,Math.min(max,value));

export function collisionToneParams(event,resonanceCount=0){
 const type=event?.type||'';
 if(type==='BALL_BALL'){
  const impact=Math.abs(event.relativeNormalSpeed||0)||Math.max(...(event.speedBefore||[0]),0);
  const ratio=clamp(impact/2200,0,1);
  return{freq:620+ratio*580,endFreq:460+ratio*320,overtone:1420+ratio*640,dur:.045+ratio*.025,type:'triangle',gain:.022+ratio*.048,throttleMs:24};
 }
 if(type==='CUSHION'){
  const impact=Math.abs(event.relativeNormalSpeed||0)||(event.speedBefore||0);
  const ratio=clamp(impact/2200,0,1);
  return{freq:130+ratio*90,endFreq:86+ratio*45,overtone:null,dur:.065+ratio*.025,type:'sine',gain:.018+ratio*.04,throttleMs:32};
 }
 if(type==='BUMPER'){
  const impact=Math.abs(event.relativeNormalSpeed||0)||(event.speedBefore||0);
  const ratio=clamp(impact/2200,0,1);
  return{freq:240+ratio*160,endFreq:340+ratio*210,overtone:520+ratio*220,dur:.08,type:'triangle',gain:.025+ratio*.038,throttleMs:30};
 }
 if(type==='ECHO_RAIL'){
  const idx=Math.min(RESONANCE_SCALE.length-1,Math.max(0,Number(resonanceCount)||0));
  const baseFreq=RESONANCE_SCALE[idx];
  const kind=event.railKind||'mirror';
  if(kind==='boost')return{freq:baseFreq,endFreq:baseFreq*1.26,overtone:baseFreq*1.5,dur:.19,type:'triangle',gain:.068,throttleMs:32};
  if(kind==='brake')return{freq:baseFreq,endFreq:baseFreq*.82,overtone:null,dur:.14,type:'sine',gain:.055,throttleMs:32};
  if(kind==='curve')return{freq:baseFreq,endFreq:baseFreq*1.04,overtone:baseFreq*1.018,dur:.2,type:'triangle',gain:.06,throttleMs:32};
  return{freq:baseFreq,endFreq:baseFreq,overtone:baseFreq*2,dur:.18,type:'sine',gain:.062,throttleMs:32};
 }
 if(type==='POCKET_CAPTURE'||type==='PORTAL_CAPTURE'){
  return{freq:440,endFreq:659.25,overtone:880,dur:.18,type:'sine',gain:.055,throttleMs:60};
 }
 return null;
}

export class AudioFX{
 constructor(){this.ctx=null;this.enabled=true;this.lastPlayed=new Map()}
 unlock(){if(!this.ctx)this.ctx=new (window.AudioContext||window.webkitAudioContext)();this.ctx.resume()}
 tone(freq=300,dur=.06,type='sine',gain=.07){
  if(!this.enabled||!this.ctx)return;
  const now=this.ctx.currentTime,o=this.ctx.createOscillator(),g=this.ctx.createGain();
  o.type=type;o.frequency.setValueAtTime(Math.max(20,freq),now);
  g.gain.setValueAtTime(Math.max(.002,gain),now);g.gain.exponentialRampToValueAtTime(.0008,now+dur);
  o.connect(g).connect(this.ctx.destination);o.start(now);o.stop(now+dur);
 }
 hit(power=1){this.tone(170+power*90,.05,'triangle',.035)}
 success(){this.tone(440,.15);setTimeout(()=>this.tone(660,.22),90)}
 fail(){this.tone(120,.18,'sawtooth',.025)}
 collision(event,{resonanceCount=0}={}){
  if(!this.enabled||!this.ctx||!event)return false;
  const params=collisionToneParams(event,resonanceCount);
  if(!params)return false;
  const nowMs=this.ctx.currentTime*1000,lastMs=this.lastPlayed.get(event.type)??-Infinity;
  if(nowMs-lastMs<(params.throttleMs??25))return false;
  this.lastPlayed.set(event.type,nowMs);
  const now=this.ctx.currentTime,o=this.ctx.createOscillator(),g=this.ctx.createGain();
  o.type=params.type;
  o.frequency.setValueAtTime(Math.max(20,params.freq),now);
  if(params.endFreq&&params.endFreq!==params.freq){
   o.frequency.exponentialRampToValueAtTime(Math.max(20,params.endFreq),now+params.dur);
  }
  g.gain.setValueAtTime(Math.max(.002,params.gain),now);
  g.gain.exponentialRampToValueAtTime(.0008,now+params.dur);
  o.connect(g).connect(this.ctx.destination);
  o.start(now);o.stop(now+params.dur);
  if(params.overtone){
   const ho=this.ctx.createOscillator(),hg=this.ctx.createGain();
   ho.type='sine';ho.frequency.setValueAtTime(Math.max(20,params.overtone),now);
   hg.gain.setValueAtTime(Math.max(.002,params.gain*.38),now);
   hg.gain.exponentialRampToValueAtTime(.0008,now+params.dur*.85);
   ho.connect(hg).connect(this.ctx.destination);
   ho.start(now);ho.stop(now+params.dur*.85);
  }
  return true;
 }
 imprint(kind='mirror'){
  const base=kind==='boost'?523.25:kind==='brake'?329.63:kind==='curve'?440:392;
  this.tone(base,.09,'sine',.045);
  setTimeout(()=>this.tone(base*1.25,.14,'triangle',.04),65);
 }
}

