import {clamp} from './math.js';
import {DIFFICULTY,generateTable,respawnBall} from './generator.js';
import {Physics,STEP,echoFromPath} from './physics.js';
import {calibrateShot} from './physics-calibration.js';
import {competitivePoints,echoResonanceMultiplier,freshPowerInventory,golfTerm,parForTable} from './gameplay.js';
import {dailyChallengeConfig,deriveShotResult,shouldCreateEchoRail} from './rules.js';

export const REPLAY_VERSION=1;
export const MAX_REPLAY_SHOTS=60;
export const MAX_REPLAY_CHARS=4096;
export const POWER_CODES=Object.freeze([null,'trace','gravity','phase','forge','rewind']);
const HEADER_BYTES=6;
const SHOT_BYTES=34;
const RAIL_GLYPHS=Object.freeze({boost:'⚡',brake:'🛑',curve:'🌀',mirror:'🪞'});

export class ReplayValidationError extends Error{
 constructor(code='invalid',message='Invalid replay payload'){
  super(message);
  this.name='ReplayValidationError';
  this.code=code;
 }
}

function fail(code,message){throw new ReplayValidationError(code,message)}

function isValidUtcDate(dayKey){
 if(typeof dayKey!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(dayKey))return false;
 const [year,month,day]=dayKey.split('-').map(Number);
 if(year<2000||year>2255||month<1||month>12||day<1||day>31)return false;
 const date=new Date(`${dayKey}T00:00:00Z`);
 return Number.isFinite(date.getTime())&&date.toISOString().slice(0,10)===dayKey;
}

function bytesToBase64Url(bytes){
 let binary='';
 for(let i=0;i<bytes.length;i++)binary+=String.fromCharCode(bytes[i]);
 return btoa(binary).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
}

function base64UrlToBytes(token){
 if(typeof token!=='string'||!token.length||token.length>MAX_REPLAY_CHARS||!/^[A-Za-z0-9_-]+$/.test(token)||token.length%4===1)fail('format','Malformed replay token');
 const padded=token.replace(/-/g,'+').replace(/_/g,'/')+'==='.slice((token.length+3)%4);
 let binary;
 try{binary=atob(padded)}catch{fail('format','Invalid base64url token')}
 const bytes=new Uint8Array(binary.length);
 for(let i=0;i<binary.length;i++)bytes[i]=binary.charCodeAt(i);
 if(bytesToBase64Url(bytes)!==token)fail('format','Non-canonical replay token');
 return bytes;
}

export function encodeDailyReplay({dayKey,shots}){
 if(!isValidUtcDate(dayKey))fail('date','Invalid replay UTC date');
 if(!Array.isArray(shots)||shots.length<1||shots.length>MAX_REPLAY_SHOTS)fail('shots','Invalid shot count');
 const [year,month,day]=dayKey.split('-').map(Number);
 const buffer=new ArrayBuffer(HEADER_BYTES+shots.length*SHOT_BYTES);
 const bytes=new Uint8Array(buffer),view=new DataView(buffer);
 bytes[0]=REPLAY_VERSION;
 bytes[1]=year-2000;
 bytes[2]=month;
 bytes[3]=day;
 bytes[4]=0;
 bytes[5]=shots.length;
 for(let i=0;i<shots.length;i++){
  const shot=shots[i];
  if(!shot||typeof shot!=='object')fail('shot','Invalid shot record');
  const holeIndex=shot.holeIndex;
  if(!Number.isInteger(holeIndex)||holeIndex<0||holeIndex>5)fail('hole','Invalid hole index');
  const powerCode=POWER_CODES.indexOf(shot.activePower??null);
  if(powerCode<0)fail('power','Unknown power code');
  const vx=shot.vx,vy=shot.vy,cx=shot.contact?.x??0,cy=shot.contact?.y??0;
  if(![vx,vy,cx,cy].every(Number.isFinite))fail('number','Non-finite shot component');
  const speed=Math.hypot(vx,vy);
  if(!(speed>0&&speed<=10000))fail('speed','Out-of-range shot speed');
  if(cx<-1||cx>1||cy<-1||cy>1)fail('contact','Out-of-range contact');
  const offset=HEADER_BYTES+i*SHOT_BYTES;
  bytes[offset]=holeIndex;
  bytes[offset+1]=powerCode;
  view.setFloat64(offset+2,vx,false);
  view.setFloat64(offset+10,vy,false);
  view.setFloat64(offset+18,cx,false);
  view.setFloat64(offset+26,cy,false);
 }
 return bytesToBase64Url(bytes);
}

export function decodeDailyReplay(encoded){
 const bytes=base64UrlToBytes(encoded);
 if(bytes.length<HEADER_BYTES+SHOT_BYTES)fail('length','Replay payload too short');
 const version=bytes[0];
 if(version!==REPLAY_VERSION)fail('version','Unsupported replay version');
 const year=2000+bytes[1],month=bytes[2],day=bytes[3],flags=bytes[4],shotCount=bytes[5];
 if(flags!==0)fail('flags','Unsupported replay flags');
 if(shotCount<1||shotCount>MAX_REPLAY_SHOTS)fail('shots','Invalid replay shot count');
 if(bytes.length!==HEADER_BYTES+shotCount*SHOT_BYTES)fail('length','Replay byte length mismatch');
 const dayKey=`${year}-${String(month).padStart(2,'0')}-${String(day).padStart(2,'0')}`;
 if(!isValidUtcDate(dayKey))fail('date','Invalid replay calendar date');
 const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength),shots=[];
 for(let i=0;i<shotCount;i++){
  const offset=HEADER_BYTES+i*SHOT_BYTES;
  const holeIndex=bytes[offset],powerCode=bytes[offset+1];
  if(holeIndex>5)fail('hole','Invalid hole index');
  if(powerCode>=POWER_CODES.length)fail('power','Invalid power code');
  const vx=view.getFloat64(offset+2,false),vy=view.getFloat64(offset+10,false);
  const cx=view.getFloat64(offset+18,false),cy=view.getFloat64(offset+26,false);
  if(![vx,vy,cx,cy].every(Number.isFinite))fail('number','Non-finite replay vector');
  const speed=Math.hypot(vx,vy);
  if(!(speed>0&&speed<=10000))fail('speed','Invalid replay speed');
  if(cx<-1||cx>1||cy<-1||cy>1)fail('contact','Invalid replay contact');
  shots.push({holeIndex,activePower:POWER_CODES[powerCode],vx,vy,contact:{x:cx,y:cy}});
 }
 return{version,dayKey,shots};
}

export function parseReplayHash(hash){
 if(typeof hash!=='string')return null;
 const trimmed=hash.startsWith('#')?hash.slice(1):hash;
 if(!trimmed.startsWith('run='))return null;
 const token=trimmed.slice(4).split('&')[0];
 try{
  const payload=decodeDailyReplay(token);
  return{ok:true,token,payload};
 }catch(error){
  return{ok:false,error:error instanceof ReplayValidationError?error:new ReplayValidationError('invalid')};
 }
}

function frameSnapshot(table){
 return{balls:table.balls.map(b=>({id:b.id,x:b.x,y:b.y,r:b.r,pocketed:!!b.pocketed}))};
}

function holeGlyph(strokes,par){
 const d=strokes-par;
 if(d<=-2)return '🦅';
 if(d===-1)return '🐦';
 if(d===0)return '⛳';
 if(d===1)return '🟧';
 return '🔴';
}

export function formatShareCard(verification,shareUrl=''){
 const holeGlyphs=(verification.holes||[]).map(h=>holeGlyph(h.strokes,h.par));
 const railGlyphs=(verification.holes||[]).map(h=>h.railKind).filter(Boolean).map(kind=>RAIL_GLYPHS[kind]||'🪞');
 const echoPart=verification.totalEchoHits>0?` · ECHO ×${verification.totalEchoHits}`:'';
 const lines=[
  `TRI//ECHO · DAILY ${verification.dayKey}`,
  `${verification.score} PTS · ${verification.totalStrokes} TACADAS (PAR ${verification.totalPar})${echoPart}`,
  `${holeGlyphs.join(' ')}${railGlyphs.length?` · ${railGlyphs.join('')}`:''}`.trim()
 ];
 if(shareUrl)lines.push(shareUrl);
 return lines.join('\n');
}

export function verifyDailyReplay(input,{sampleEvery=4}={}){
 let payload=input;
 if(typeof input==='string'){
  try{payload=decodeDailyReplay(input)}
  catch(error){return{valid:false,reason:error?.code||'INVALID_TOKEN'}}
 }
 if(!payload||typeof payload!=='object'||!isValidUtcDate(payload.dayKey)||!Array.isArray(payload.shots)||!payload.shots.length){
  return{valid:false,reason:'INVALID_PAYLOAD'};
 }
 const daily=dailyChallengeConfig(new Date(`${payload.dayKey}T12:00:00Z`));
 const inventory=freshPowerInventory();
 const holes=[];
 let holeIndex=0,strokes=0,totalStrokes=0,totalPar=0,score=0,streak=0,bestStreak=0,totalEchoHits=0;
 let table=null,physics=null,shotProfile=null,par=3,holeSeed=0,holeInitialTable=null,currentHoleShots=[],lastTable=null;

 const setupHole=previousTable=>{
  const echoes=(previousTable?.rails||[]).map(r=>({...r,life:r.life-1})).filter(r=>r.life>0);
  holeSeed=(daily.seed+Math.imul(holeIndex+1,2654435761))>>>0;
  table=generateTable(holeSeed,daily.difficulty,daily.adaptive,daily.width,daily.height,{
   tableStyle:daily.tableStyle,ballSet:'three',traditional:false,initialRails:echoes,fairness:true
  });
  shotProfile=calibrateShot(table);
  par=parForTable(table,daily.difficulty);
  strokes=0;
  physics=new Physics(table);
  holeInitialTable=structuredClone(table);
  currentHoleShots=[];
 };

 setupHole(null);

 for(let shotIndex=0;shotIndex<payload.shots.length;shotIndex++){
  const shot=payload.shots[shotIndex];
  if(holeIndex>=6)return{valid:false,reason:'EXTRA_SHOTS'};
  if(shot.holeIndex!==holeIndex)return{valid:false,reason:'HOLE_MISMATCH'};
  if(!Number.isFinite(shot.vx)||!Number.isFinite(shot.vy))return{valid:false,reason:'NON_FINITE_VELOCITY'};
  const speed=Math.hypot(shot.vx,shot.vy);
  if(!(speed>0&&speed<=shotProfile.maxSpeed+.05))return{valid:false,reason:'INVALID_SPEED'};
  if(shot.activePower!==null&&!inventory[shot.activePower])return{valid:false,reason:'POWER_UNAVAILABLE'};

  const preShot=structuredClone(table);
  const railsBefore=structuredClone(table.rails);
  const ballsBefore=frameSnapshot(table).balls;
  strokes++;
  totalStrokes++;
  const powerRatio=clamp(speed/shotProfile.maxSpeed,0,1);
  physics.shoot(shot.vx,shot.vy,shot.contact,powerRatio,{
   gravity:shot.activePower==='gravity',
   phase:shot.activePower==='phase',
   maxRailSpeed:shotProfile.maxSpeed
  });

  const frames=[frameSnapshot(table)];
  let steps=0;
  while(physics.active&&steps<3600){
   physics.step(STEP);
   steps++;
   if(steps%sampleEvery===0)frames.push(frameSnapshot(table));
  }
  if(steps%sampleEvery!==0||frames.length===1)frames.push(frameSnapshot(table));

  const result=deriveShotResult(physics);
  const forged=shot.activePower==='forge';
  let createdEchoRail=null;
  if(shouldCreateEchoRail(result,{forged})){
   const rail=echoFromPath(physics.path,shot.contact);
   if(rail){
    table.rails.push(rail);
    while(table.rails.length>DIFFICULTY[daily.difficulty].rails)table.rails.shift();
    createdEchoRail=rail;
   }
  }
  if(shot.activePower&&shot.activePower!=='rewind')inventory[shot.activePower]=0;

  const shotRecord={
   shotIndex,
   activePower:shot.activePower,
   vx:shot.vx,
   vy:shot.vy,
   contact:{...shot.contact},
   echoRailHits:result.echoRailHits,
   echoRailKindsHit:[...result.echoRailKindsHit],
   createdRailKind:createdEchoRail?.kind||null,
   pocketedIds:[...result.pocketedIds],
   rewound:false,
   ballsBefore,
   railsBefore,
   frames
  };
  currentHoleShots.push(shotRecord);

  if(!result.cuePocketed&&result.objectPocketedIds.length){
   const term=golfTerm(strokes,par);
   const resonance=echoResonanceMultiplier(result.echoRailHits);
   const accuracy=(physics.contacts.size+(physics.pocketed.length?1:0))/3;
   const points=competitivePoints({
    strokes,par,streak,cushions:physics.cushions,accuracy,echoRailHits:result.echoRailHits
   });
   score+=points;
   totalPar+=par;
   totalEchoHits+=result.echoRailHits;
   streak=strokes<=par?streak+1:0;
   bestStreak=Math.max(bestStreak,streak);
   holes.push({
    holeIndex,
    seed:holeSeed,
    par,
    strokes,
    term,
    points,
    echoRailHits:result.echoRailHits,
    resonance,
    railKind:createdEchoRail?.kind||null,
    initialTable:holeInitialTable,
    shots:currentHoleShots
   });
   holeIndex++;
   lastTable=table;
   if(holeIndex<6)setupHole(table);
  }else if(shot.activePower==='rewind'&&inventory.rewind){
   inventory.rewind=0;
   strokes--;
   totalStrokes--;
   shotRecord.rewound=true;
   table=structuredClone(preShot);
   physics=new Physics(table);
  }else{
   for(const id of [...new Set(result.pocketedIds)]){
    const b=table.balls.find(x=>x.id===id);
    if(b)respawnBall(table,b,(daily.seed+totalStrokes*3571+id)>>>0);
   }
   for(const b of table.balls){b.vx=0;b.vy=0;b.spinX=0;b.spinY=0}
   physics=new Physics(table);
  }
 }

 const survivingRails=(lastTable?.rails||[]).map(r=>({...r,life:r.life-1})).filter(r=>r.life>0);
 const summary={
  valid:true,
  completed:holeIndex>=6,
  dayKey:payload.dayKey,
  seed:daily.seed,
  score,
  totalStrokes,
  totalPar,
  totalEchoHits,
  bestStreak,
  holes,
  survivingRails
 };
 summary.shareCard=formatShareCard(summary);
 return summary;
}
