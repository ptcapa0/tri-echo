import {clamp,len} from './math.js';
import {generateTable,respawnBall,respotBall,DIFFICULTY} from './generator.js';
import {Physics,STEP,echoFromPath,ECHO_RAIL_TYPES,classifyEchoRailKind} from './physics.js';
import {calibrateShot,computeGestureMetrics,crossedPowerThreshold,estimateTableStoppingDistance} from './physics-calibration.js';
import {deriveFloatingPull} from './floating-pull.js';
import {AIM_PROFILES,deriveAimPreview} from './aim-preview.js';
import {GameplayPointerOwner} from './pointer-ownership.js';
import {CUSHION_REQUIREMENTS} from './game-config.js';
import {MODES,TABLE_STYLES,TRAINING_DISCIPLINES,TRICK_SHOTS,POWERS,parForTable,golfTerm,competitivePoints,echoResonanceMultiplier,trickPoints,freshPowerInventory,evaluateTrick} from './gameplay.js';
import {createProgressStore,exportSave,importSave} from './storage.js';
import {AudioFX} from './audio.js';
import {applySoundSetting,captureHoleStartState,completeDailyRun,dailyChallengeConfig,deriveShotResult,fusionCaromSucceeded,InteractionGate,recordHoleResult,restoreHoleStartState,RoundTaskController,shouldCreateEchoRail} from './rules.js';
import {isLocalTestSeam} from './testability.js';
import {encodeDailyReplay,parseReplayHash,verifyDailyReplay,formatShareCard} from './replay.js';

const $=s=>document.querySelector(s),canvas=$('#game'),ctx=canvas.getContext('2d',{alpha:false}),audio=new AudioFX();
const touchScope=document.createElement('style');touchScope.textContent='html,body{touch-action:auto}#stage,canvas,.contact-control,.move-contact,.cue-face,.powers{touch-action:none}dialog,.panel{touch-action:pan-y}';document.head.append(touchScope);document.querySelector('meta[name="viewport"]')?.setAttribute('content','width=device-width,initial-scale=1,viewport-fit=cover');
const storageNotices=[];
for(const parent of [document.querySelector('header'),...document.querySelectorAll('#menu .panel,#settings .panel,#progress .panel')]){
 const notice=document.createElement('p');notice.className='storage-status';notice.setAttribute('role','status');notice.setAttribute('aria-live','polite');
 parent.insertBefore(notice,parent.querySelector('label,#stats'));storageNotices.push(notice);
}
const retryStorage=document.createElement('button');retryStorage.id='retryStorage';retryStorage.textContent='Tentar guardar progresso';$('#settings .panel').insertBefore(retryStorage,$('#settings .close'));
let storageMode=null;
function storageStatus({mode}){
 const message=mode==='corrupt'?'PROGRESSO TEMPORÁRIO · O progresso guardado está ilegível e foi preservado. As alterações perdem-se ao fechar. Exporta esta sessão; só uma importação válida pode substituir o guardado.':mode==='temporary'?'PROGRESSO TEMPORÁRIO · Não foi possível guardar. As alterações podem perder-se ao fechar. Podes exportar nas Definições.':'';
 for(const notice of storageNotices){notice.textContent=message;notice.hidden=!message;notice.dataset.storageMode=mode}
 retryStorage.hidden=mode!=='temporary';
 if(mode!==storageMode){storageMode=mode;requestAnimationFrame(resize)}
}
const progressStore=createProgressStore({onStatus:storageStatus});
const save=value=>progressStore.save(value);
retryStorage.onclick=()=>{showToast(progressStore.retry()?'PROGRESSO GUARDADO':'NÃO FOI POSSÍVEL GUARDAR O PROGRESSO')};
let data=progressStore.load(),game=null,acc=0,last=performance.now(),drag=null,particles=[],floaters=[],railFlashes=new Map(),pendingAdvance=null,ghostPlayback=null,activeChallenge=null,lastCompletedProof=null,toastTimer,echoMemoryTimer,echoMemoryRails=new Set(),echoMemoryKind=null,paused=true;
let contact={x:0,y:0},contactPointer=null,movePointer=null,controlPos=data.settings.contactPos||{x:.76,y:.02};
const gameplayPointer=new GameplayPointerOwner();
const railVisualKey=r=>`${r.a.x},${r.a.y}:${r.b.x},${r.b.y}`;
applySoundSetting(audio,data.settings);

function addFloater(x,y,text,color='#5cf3dc'){if(!data.settings.reducedMotion)floaters.push({x,y,text,color,life:.95})}
function handleCollisionFX(event){
 const hits=game?.physics?.echoRailHits||0;
 audio.collision(event,{resonanceCount:Math.max(0,hits-1)});
 if(event.type==='ECHO_RAIL'){
  const rail=game?.table?.rails?.[event.colliderId];
  const spec=ECHO_RAIL_TYPES[event.railKind||'mirror']||ECHO_RAIL_TYPES.mirror;
  if(rail)railFlashes.set(rail,1);
  if(event.position){
   burst(event.position.x,event.position.y,spec.color);
   const mult=echoResonanceMultiplier(hits);
   const tag=spec.kind!=='mirror'?` · ${spec.label}`:'';
   addFloater(event.position.x,event.position.y-18,`ECHO ×${mult}${tag}`,spec.color);
  }
 }else if(event.type==='PORTAL_CAPTURE'&&event.position){
  burst(event.position.x,event.position.y,'#78ffe7');
 }else if(event.type==='BUMPER'){
  const obs=game?.table?.obstacles?.[Number(String(event.colliderId).split(':')[1])];
  if(obs)burst(obs.x,obs.y,'#ffca68');
 }
}
function hideImprintSkip(){pendingAdvance=null;$('#imprintSkip')?.classList.add('hidden')}
function showImprintSkip(fn){pendingAdvance=fn;$('#imprintSkip')?.classList.remove('hidden')}
function updateGhostBar(currentGame=game){
 const bar=$('#ghostBar'),label=$('#ghostLabel');if(!bar||!label)return;
 if(ghostPlayback){label.textContent=`GHOST · BURACO ${ghostPlayback.holeIdx+1}/${ghostPlayback.verified.holes.length}`;bar.classList.remove('hidden');return}
 if(currentGame?.ghostDuel){label.textContent=`DUELO VS GHOST · ${currentGame.ghostDuel.score} PTS`;bar.classList.remove('hidden');return}
 if(currentGame?.relayRails?.length){label.textContent=`ECHO RELAY · ${currentGame.relayRails.length} RAIL${currentGame.relayRails.length>1?'S':''}`;bar.classList.remove('hidden');return}
 bar.classList.add('hidden');
}

class Game{
 constructor(options={}){const opts=options&&typeof options==='object'&&!('isTrusted' in options)?options:{};this.mode=data.mode in MODES?data.mode:'golf';this.info=MODES[this.mode];const daily=this.mode==='daily'?dailyChallengeConfig(opts.dailyDayKey?new Date(`${opts.dailyDayKey}T12:00:00Z`):undefined):null;this.dailyDayKey=daily?.dayKey||null;this.difficulty=daily?.difficulty||data.difficulty;this.tableStyle=daily?.tableStyle||(this.info.tableChoice?(data.tableStyle||'echo'):'snooker');this.trainingDiscipline=data.trainingDiscipline||'golf';this.trickDiscipline=data.trickDiscipline||'golf';this.seedBase=daily?.seed??Date.now()>>>0;this.holeIndex=0;this.strokes=0;this.totalStrokes=0;this.totalPar=0;this.score=0;this.streak=0;this.results=[];this.inventory=freshPowerInventory();this.activePower=null;this.ruleState={phase:'open',reds:15,colourIndex:0};this.finished=false;this.roundTasks=new RoundTaskController();this.interactionGate=new InteractionGate();this.recordedShots=[];this.holeStartShots=[];this.lastShotContact={x:0,y:0};this.lastResonance=1;this.ghostDuel=opts.ghostDuel||null;this.relayRails=opts.relayRails?.length?structuredClone(opts.relayRails):null;this.ghostRun=null;this.newHole()}
 adaptive(){if(this.mode==='daily')return 0;const r=data.stats.recent||[],rate=r.length?r.filter(Boolean).length/r.length:.5;return rate>.72?2:rate<.34?-1:0}
 cueSportKind(){return this.info.kind==='american'||(this.info.kind==='training'&&this.trainingDiscipline==='american')?'american':this.info.kind==='british'||(this.info.kind==='training'&&this.trainingDiscipline==='snooker')?'british':null}
 isTraditional(){return this.info.kind==='classic'||this.info.kind==='american'||this.info.kind==='british'||(this.info.kind==='training'&&this.trainingDiscipline!=='golf')}
 invalidateRoundTasks(){hideEchoMemory();hideImprintSkip();return this.roundTasks.beginRound()}
 scheduleRoundTask(delay,callback){return this.roundTasks.schedule(delay,callback)}
 get interactionLocked(){return this.interactionGate.locked}
 get interactionLockReason(){return this.interactionGate.reason}
 lockInteraction(reason){this.interactionGate.lock(reason);cancelActivePointers();syncGameplayControls()}
 unlockInteraction(){this.interactionGate.unlock();syncGameplayControls()}
 canAcceptGameplayInput(){return this.interactionGate.canAccept(paused,this.physics?.active)}
 newHole(){
  this.lockInteraction('new-hole');
  this.invalidateRoundTasks();
  railFlashes.clear();floaters=[];this.ghostRun=null;this.lastShotContact={x:0,y:0};
  let echoes=this.isTraditional()?[]:(this.table?.rails||[]).map(r=>({...r,life:r.life-1})).filter(r=>r.life>0);
  if(this.holeIndex===0&&!this.table&&!this.isTraditional()&&this.relayRails?.length)echoes=structuredClone(this.relayRails);
  const seed=(this.seedBase+Math.imul(this.holeIndex+1,2654435761))>>>0;
  const dims=this.mode==='daily'?{w:720,h:1120}:boardDimensions();
  let ballSet=this.info.kind==='american'?'american':this.info.kind==='british'?'british':'three',tableStyle=this.tableStyle;
  if(this.info.kind==='trick'){tableStyle='snooker';ballSet=this.trickDiscipline==='american'?'american':this.trickDiscipline==='british'?'british':'three'}
  if(this.info.kind==='training'){tableStyle=this.trainingDiscipline==='golf'?'echo':'snooker';ballSet=this.trainingDiscipline==='american'?'american':this.trainingDiscipline==='snooker'?'british':'three'}
  const targetType=this.info.kind==='classic'?(tableStyle==='snooker'?'pockets':'none'):undefined;
  this.table=generateTable(seed,this.difficulty,this.adaptive(),dims.w,dims.h,{tableStyle,ballSet,traditional:this.isTraditional(),targetType,pocketModel:this.info.kind==='trick'?'physical':undefined,initialRails:echoes,fairness:this.info.kind!=='trick'&&this.info.kind!=='hybrid'});
  if(this.cueSportKind()==='american')this.ruleState={group:null,phase:'open'};
  if(this.cueSportKind()==='british')this.ruleState={phase:'red',colourIndex:0};
  this.trick=this.info.kind==='trick'?TRICK_SHOTS[this.holeIndex%TRICK_SHOTS.length]:null;
  this.hybridPhase=this.info.kind==='hybrid'?'carom':null;if(this.info.kind==='hybrid'&&this.table.hole)this.table.hole.disabled=true;this.par=this.info.kind==='classic'?1:parForTable(this.table,this.difficulty);this.strokes=0;
  this.shotProfile=calibrateShot(this.table);this.gestureProfile=gestureForCanvas();this.physics=new Physics(this.table,{onCollision:handleCollisionFX});this.activePower=null;this.holeStartSnapshot=captureHoleStartState(this);this.holeStartShots=structuredClone(this.recordedShots);renderPowers();updateHUD();updateGhostBar(this);this.unlockInteraction();
  this.inheritedRails=new Set(this.table.rails.map(railVisualKey));
  if(this.inheritedRails.size){
   const labels=[...new Set(this.table.rails.map(r=>(ECHO_RAIL_TYPES[r.kind||'mirror']||ECHO_RAIL_TYPES.mirror).label))];
   const suffix=this.table.rails.some(r=>r.kind&&r.kind!=='mirror')?` (${labels.join(' · ')})`:'';
   const title=this.holeIndex===0&&this.relayRails?.length?'ECHO RELAY · RAILS HERDADOS':'ECHO DA MESA ANTERIOR';
   showEchoMemory(title,`A tua linha passou para esta mesa${suffix}`,this.table.rails,'inherited');
  }
 }
 shoot(vx,vy,powerRatio){
  if(!this.canAcceptGameplayInput())return false;hideEchoMemory();this.capturePreShot();this.strokes++;this.totalStrokes++;data.stats.shots++;
  this.lastShotSpeed=Math.hypot(vx,vy);this.lastNormalizedPower=powerRatio;this.lastShotDirection=this.lastShotSpeed?{x:vx/this.lastShotSpeed,y:vy/this.lastShotSpeed}:{x:0,y:0};this.lastShotContact={...contact};
  if(this.mode==='daily'&&!this.relayRails)this.recordedShots.push({holeIndex:this.holeIndex,vx,vy,contact:{...contact},activePower:this.activePower});
  const modifiers={gravity:this.activePower==='gravity',phase:this.activePower==='phase',maxRailSpeed:this.shotProfile.maxSpeed};
  this.physics.shoot(vx,vy,contact,powerRatio,modifiers);
  if(this.ghostDuel&&!this.ghostRun&&this.ghostDuel.holes?.[this.holeIndex]?.shots?.length){
   this.ghostRun={shots:this.ghostDuel.holes[this.holeIndex].shots,shotIdx:0,frameIdx:0,acc:0,pause:0,done:false};
  }
  save(data);updateHUD();syncGameplayControls();return true;
 }
 capturePreShot(){this.preShot=structuredClone(this.table);return this.preShot}
  finish(){
  this.lockInteraction('shot-resolution');
  const result=deriveShotResult(this.physics),{cuePocketed:scratch}=result;
  const forged=this.activePower==='forge';let createdEchoRail=null;if(!this.isTraditional()&&shouldCreateEchoRail(result,{forged})){const rail=echoFromPath(this.physics.path,this.lastShotContact);if(rail){this.table.rails.push(rail);while(this.table.rails.length>DIFFICULTY[this.difficulty].rails)this.table.rails.shift();createdEchoRail=rail}}
  if(createdEchoRail){const spec=ECHO_RAIL_TYPES[createdEchoRail.kind||'mirror']||ECHO_RAIL_TYPES.mirror;audio.imprint(spec.kind);railFlashes.set(createdEchoRail,1);showEchoMemory('A TUA TACADA CRIOU UM ECHO RAIL',spec.kind==='mirror'?'Esta linha segue para a próxima mesa':`Esta linha segue para a próxima mesa · ${spec.label}`,[createdEchoRail],'created')}
  if(this.activePower&&this.activePower!=='rewind'){this.inventory[this.activePower]=0;this.activePower=null;renderPowers()}
  if(this.cueSportKind())return this.finishCueSport(scratch,this.cueSportKind());
  if(this.info.kind==='trick')return this.finishTrick();
  if(this.info.kind==='training')return this.finishTraining(result);
  if(this.info.kind==='classic')return this.finishClassic(result);
  if(this.info.kind==='hybrid'&&this.hybridPhase==='carom'){
   if(fusionCaromSucceeded(result)){this.hybridPhase='pocket';if(this.table.hole)this.table.hole.disabled=false;this.streak++;audio.success();buzz([15,25,15]);showToast('FASE 2 · BOLSA');this.safeReset(result.pocketedIds)}
   else this.handleMiss(result.pocketedIds,scratch?'FALTA · BRANCA':'FALTA CARAMBOLA');return;
  }
  if(!scratch&&result.objectPocketedIds.length)return this.completeHole(result,createdEchoRail);
  this.handleMiss(result.pocketedIds,scratch?'FALTA · BRANCA':'CONTINUA');
 }
 finishTraining(result){
  const scratch=result.cuePocketed,success=this.trainingDiscipline==='classic'?result.carom&&!scratch:result.objectPocketedIds.length>0&&!scratch;
  if(success){this.score++;audio.success();showToast('CERTO · CONTINUA A TREINAR')}else showToast(scratch?'BRANCA · REPÕE':'AJUSTA E REPETE');
  for(const id of this.physics.pocketed){const b=this.table.balls.find(x=>x.id===id);if(b)respawnBall(this.table,b,this.seedBase+this.totalStrokes*71+id)}
  this.safeReset(null);updateHUD();
 }
 finishTrick(){
  const ok=evaluateTrick(this.trick,this.physics,contact);record(ok);
  if(ok){this.score+=trickPoints(this.strokes);this.streak++;audio.success();buzz([18,30,18]);showToast(`${this.trick.name.toUpperCase()} · ${this.strokes} TENT.`);this.holeIndex++;this.scheduleRoundTask(700,()=>this.newHole())}
  else{showToast('AINDA NÃO · REPETE');this.invalidateRoundTasks();this.table=structuredClone(this.holeStartSnapshot.table);this.physics=new Physics(this.table,{onCollision:handleCollisionFX});updateHUD();this.unlockInteraction()}
 }
 finishCueSport(scratch,kind=this.info.kind){
  const sunk=this.physics.pocketed.filter(id=>id>0),cue=this.table.balls[0];
  if(kind==='american'){
   let points=0,foul=scratch;const first=this.table.balls.find(x=>x.id===this.physics.firstCollision);
   if(!this.ruleState.group){const claimed=sunk.map(id=>this.table.balls.find(x=>x.id===id)).find(b=>b.role==='solid'||b.role==='stripe');if(claimed)this.ruleState.group=claimed.role}
   const group=this.ruleState.group;if(group&&first&&first.role!==group&&!(first.role==='eight'&&this.table.balls.filter(x=>x.role===group).every(x=>x.pocketed)))foul=true;
   for(const id of sunk){const b=this.table.balls.find(x=>x.id===id);if(b.role==='eight'){const cleared=group&&this.table.balls.filter(x=>x.role===group).every(x=>x.pocketed);if(cleared&&!scratch){showToast('8-BALL · MESA LIMPA');this.score+=8;return this.scheduleRoundTask(900,()=>this.newHole())}foul=true;respotBall(this.table,b)}else if(!group||b.role===group)points++;else{foul=true;respotBall(this.table,b)}}
   this.score+=points;if(foul){respawnBall(this.table,cue,this.seedBase+this.totalStrokes*97);showToast('FALTA · BOLA NA MÃO')}else showToast(points?`+${points} BOLA${points>1?'S':''}`:'SEM BOLA');
  }else{
   let points=0,foul=scratch;const first=this.table.balls.find(x=>x.id===this.physics.firstCollision),reds=this.table.balls.filter(x=>x.role==='red'),redsRemain=reds.some(x=>!x.pocketed);
   const colours=['yellow','green','brown','blue','pink','black'],expected=this.ruleState.phase==='colours'?colours[this.ruleState.colourIndex]:this.ruleState.phase;
   if(first&&(expected==='red'?first.role!=='red':expected==='color'?first.role==='red':first.role!==expected))foul=true;
   const sunkBalls=sunk.map(id=>this.table.balls.find(x=>x.id===id));
   if(expected==='red'){
    const legal=sunkBalls.filter(b=>b.role==='red');points=legal.length;for(const b of sunkBalls.filter(b=>b.role!=='red')){foul=true;respotBall(this.table,b)}if(legal.length)this.ruleState.phase='color';
   }else if(expected==='color'){
    const legal=sunkBalls.filter(b=>b.role!=='red');if(legal.length){points=Math.max(...legal.map(b=>b.value));for(const b of legal)respotBall(this.table,b);this.ruleState.phase=redsRemain?'red':'colours';this.ruleState.colourIndex=0}for(const b of sunkBalls.filter(b=>b.role==='red'))foul=true;
   }else{
    const legal=sunkBalls.find(b=>b.role===expected);if(legal){points=legal.value;this.ruleState.colourIndex++;}for(const b of sunkBalls.filter(b=>b!==legal)){foul=true;if(b.role!=='red')respotBall(this.table,b)}
   }
   if(foul)points=0;this.score+=points;if(foul){respawnBall(this.table,cue,this.seedBase+this.totalStrokes*101);showToast('FALTA · SEM PONTOS')}else showToast(points?`BREAK +${points}`:'SEM PONTOS');
   if(this.table.balls.slice(1).every(x=>x.pocketed)){showToast(`FRAME · ${this.score} PONTOS`);return this.scheduleRoundTask(1000,()=>this.newHole())}
  }
  this.safeReset(null);updateHUD();
 }
 finishClassic(result){
  const ok=result.carom&&!result.cuePocketed;if(ok){record(true);this.streak++;this.score++;audio.success();buzz([18,30,18]);showToast(`3 BOLAS ×${this.streak}`);this.holeIndex++;this.scheduleRoundTask(500,()=>this.newHole())}else this.handleMiss(result.pocketedIds,result.cuePocketed?'FALTA · BRANCA':'TENTA OUTRA LINHA');
 }
 completeHole(result=deriveShotResult(this.physics),createdEchoRail=null){
  const term=golfTerm(this.strokes,this.par);this.totalPar+=this.par;
  const resonance=echoResonanceMultiplier(result.echoRailHits);this.lastResonance=resonance;
  this.results.push({strokes:this.strokes,par:this.par,term,echoRailHits:result.echoRailHits,resonance,railKind:createdEchoRail?.kind||null});
  record(true);
  if(this.info.competitive)this.score+=competitivePoints({strokes:this.strokes,par:this.par,streak:this.streak,cushions:this.physics.cushions,accuracy:(this.physics.contacts.size+(this.physics.pocketed.length?1:0))/3,echoRailHits:result.echoRailHits});
  else this.score=this.totalStrokes-(this.totalPar);
  this.streak=this.strokes<=this.par?this.streak+1:0;audio.success();buzz([18,35,18]);const sunkBall=this.table.balls.find(b=>b.id===this.physics.pocketed[0]);if(sunkBall)burst(sunkBall.x,sunkBall.y,'#5cf3dc');
  const echoTag=result.echoRailHits>0?` · ECHO ×${resonance}`:'';
  showToast(`${term} · ${this.strokes} ${this.strokes===1?'TACADA':'TACADAS'}${echoTag}`);
  checkAchievements();this.holeIndex++;
  if((this.mode==='tour'||this.mode==='daily')&&this.holeIndex>=6)this.scheduleRoundTask(850,()=>endGame(this,{completedDaily:this.mode==='daily'}));
  else if(createdEchoRail){
   const delay=data.settings.reducedMotion?650:1400;
   showImprintSkip(()=>{hideImprintSkip();this.invalidateRoundTasks();this.newHole()});
   this.scheduleRoundTask(delay,()=>{hideImprintSkip();this.newHole()});
  }else this.scheduleRoundTask(650,()=>this.newHole());
  updateHUD();
 }
 handleMiss(sunk,label){
  record(false);if(this.inventory.rewind&&this.activePower==='rewind'){this.invalidateRoundTasks();this.inventory.rewind=0;this.activePower=null;this.strokes--;this.totalStrokes--;this.table=structuredClone(this.preShot);this.physics=new Physics(this.table,{onCollision:handleCollisionFX});showToast('REWIND · TACADA ANULADA');renderPowers();updateHUD();this.unlockInteraction();return}
  audio.fail();buzz(22);showToast(label);this.safeReset(sunk);
 }
 safeReset(pocketedIds=[]){this.scheduleRoundTask(data.settings.reducedMotion?0:260,()=>{for(const id of [...new Set(Array.isArray(pocketedIds)?pocketedIds:pocketedIds==null?[]:[pocketedIds])]){const ball=this.table.balls.find(b=>b.id===id);if(ball)respawnBall(this.table,ball,(this.seedBase+this.totalStrokes*3571+id)>>>0)}for(const b of this.table.balls){b.vx=b.vy=0;b.spinX=b.spinY=0}this.physics=new Physics(this.table,{onCollision:handleCollisionFX});updateHUD();this.unlockInteraction()})}
 restartHole(){if(!this.canAcceptGameplayInput())return false;this.lockInteraction('restart');this.invalidateRoundTasks();restoreHoleStartState(this,this.holeStartSnapshot);this.recordedShots=structuredClone(this.holeStartShots);this.ghostRun=null;acc=0;this.physics=new Physics(this.table,{onCollision:handleCollisionFX});renderPowers();updateHUD();showToast('BURACO REINICIADO');this.unlockInteraction();return true}
}

function record(ok){recordHoleResult(data,ok);save(data)}
function checkAchievements(){if(game.results.some(r=>r.strokes<r.par))addAchievement('Birdie','Termina abaixo do par');if(game.streak>=3)addAchievement('Linha Quente','Três buracos ao par ou melhor');if(game.physics.cushions>=CUSHION_REQUIREMENTS.geometer)addAchievement('Geómetra','Emboca após três ressaltos')}
function addAchievement(id,desc){if(data.achievements.some(a=>a.id===id))return;data.achievements.push({id,desc,date:new Date().toISOString()});save(data);showToast(`CONQUISTA · ${id}`)}
function boardDimensions(){const r=$('#stage').getBoundingClientRect();return{w:720,h:clamp(720*r.height/Math.max(1,r.width),620,1440)}}
function gestureForCanvas(){const r=canvas.getBoundingClientRect();return computeGestureMetrics(r.width||innerWidth,r.height||innerHeight)}
function resize(){const r=$('#stage').getBoundingClientRect(),dpr=Math.min(2,devicePixelRatio||1);canvas.width=Math.round(r.width*dpr);canvas.height=Math.round(r.height*dpr);canvas.style.width=`${r.width}px`;canvas.style.height=`${r.height}px`;if(game)game.gestureProfile=gestureForCanvas();placeContact()}
function floatingPull(){
 if(!drag||!game)return{distanceCss:0,normalizedPull:0,normalizedPower:0,speed:0,shotDirection:{x:0,y:0}};
 const r=canvas.getBoundingClientRect(),t=game.table;
 return deriveFloatingPull({originScreen:drag.originScreen,currentScreen:drag.currentScreen,gestureProfile:{...game.shotProfile,...game.gestureProfile},worldScale:{x:t.w/r.width,y:t.h/r.height}});
}
function down(e){if(contactPointer!==null||movePointer!==null||!gameplayPointer.acquire(e.pointerId,game?.canAcceptGameplayInput()===true))return;e.preventDefault();audio.unlock();drag={originScreen:{x:e.clientX,y:e.clientY},currentScreen:{x:e.clientX,y:e.clientY},normalizedPower:0};try{canvas.setPointerCapture(e.pointerId)}catch{}if(!data.tutorial)coach(1)}
function move(e){if(!gameplayPointer.owns(e.pointerId)||!drag)return;drag.currentScreen={x:e.clientX,y:e.clientY};const power=floatingPull(),threshold=crossedPowerThreshold(drag.normalizedPower,power.normalizedPower);if(threshold!==null){buzz(threshold===1?10:4);if(threshold===1)audio.tone(520,.035,'sine',.025)}drag.normalizedPower=power.normalizedPower}
function up(e){if(!gameplayPointer.owns(e.pointerId)||!drag)return;drag.currentScreen={x:e.clientX,y:e.clientY};const pull=floatingPull(),{shotDirection}=pull;releaseGameplayPointer(e.pointerId);if(!pull.speed||!game.canAcceptGameplayInput()||!game.shoot(shotDirection.x*pull.speed,shotDirection.y*pull.speed,pull.normalizedPower))return;audio.hit(pull.normalizedPower);if(!data.tutorial){coach(3);data.tutorial=true;save(data);setTimeout(()=>$('#tutorial').classList.add('hidden'),2200)}}
function setContact(e){const r=$('#cueFace').getBoundingClientRect(),radius=r.width*.37;contact.x=clamp((e.clientX-r.left-r.width/2)/radius,-1,1);contact.y=clamp((e.clientY-r.top-r.height/2)/radius,-1,1);const m=Math.hypot(contact.x,contact.y);if(m>1){contact.x/=m;contact.y/=m}updateContactUI();if(!data.tutorial)coach(2)}
function contactDown(e){if(!game?.canAcceptGameplayInput()||gameplayPointer.pointerId!==null||contactPointer!==null||movePointer!==null)return;e.preventDefault();e.stopPropagation();contactPointer=e.pointerId;$('#cueFace').setPointerCapture(e.pointerId);setContact(e);buzz(4)}
function contactMove(e){if(e.pointerId===contactPointer)setContact(e)}function contactUp(e){if(e.pointerId===contactPointer)contactPointer=null}
function updateContactUI(){const travel=$('#cueFace').clientWidth*.44;$('#contactDot').style.transform=`translate(calc(-50% + ${contact.x*travel}px),calc(-50% + ${contact.y*travel}px))`;let label='CENTRO';if(Math.hypot(contact.x,contact.y)>.2){const v=contact.y<-.35?'SEGUIR':contact.y>.35?'RECUO':'',h=contact.x<-.35?'ESQ':contact.x>.35?'DIR':'';label=[v,h].filter(Boolean).join('+')||'EFEITO'}if(!game?.isTraditional?.()){const kind=classifyEchoRailKind(contact),badge=kind==='boost'?'⚡':kind==='brake'?'🛑':kind==='curve'?'🌀':'';if(badge)label=`${label} · ${badge}`}$('#spinLabel').textContent=label}
function moveControlDown(e){if(!game?.canAcceptGameplayInput()||gameplayPointer.pointerId!==null||contactPointer!==null||movePointer!==null)return;e.preventDefault();e.stopPropagation();movePointer=e.pointerId;$('#moveContact').setPointerCapture(e.pointerId)}
function moveControl(e){if(e.pointerId!==movePointer)return;const stage=$('#stage').getBoundingClientRect(),box=$('#contactControl').getBoundingClientRect();controlPos={x:clamp((e.clientX-stage.left-box.width/2)/(stage.width-box.width),0,1),y:clamp((e.clientY-stage.top-box.height/2)/(stage.height-box.height),0,1)};placeContact()}
function moveControlUp(e){if(e.pointerId!==movePointer)return;movePointer=null;data.settings.contactPos=controlPos;save(data)}
function releaseCapture(element,id){if(id!=null)try{if(element.hasPointerCapture(id))element.releasePointerCapture(id)}catch{}}
function releaseGameplayPointer(pointerId){if(!gameplayPointer.release(pointerId))return false;drag=null;releaseCapture(canvas,pointerId);return true}
function cancelGameplayPointer(e){const pointerId=e?e.pointerId:gameplayPointer.clear();if(pointerId==null||(e&&!gameplayPointer.release(pointerId)))return false;drag=null;releaseCapture(canvas,pointerId);return true}
function cancelContactPointer(e){if(contactPointer==null||(e&&e.pointerId!==contactPointer))return false;const pointerId=contactPointer;contactPointer=null;releaseCapture($('#cueFace'),pointerId);return true}
function cancelMovePointer(e){if(movePointer==null||(e&&e.pointerId!==movePointer))return false;const pointerId=movePointer;movePointer=null;releaseCapture($('#moveContact'),pointerId);return true}
function cancelActivePointers(){cancelGameplayPointer();cancelContactPointer();cancelMovePointer()}
function placeContact(){const stage=$('#stage'),control=$('#contactControl');if(!stage||!control)return;const x=controlPos.x*Math.max(0,stage.clientWidth-control.offsetWidth),y=controlPos.y*Math.max(0,stage.clientHeight-control.offsetHeight);control.style.left=`${x}px`;control.style.top=`${y}px`}
function coach(n){const echoLesson=n===3&&game&&!game.isTraditional(),t=['','APONTAR + FORÇA','IMPACTO MÓVEL',echoLesson?'A MESA LEMBRA-SE':'JOGA AO PAR'],d=['','Puxa em qualquer ponto da mesa','Ajusta o efeito; usa MOVER para libertar a mesa',echoLesson?'Jogadas relevantes podem deixar Echo Rails na próxima mesa.':'Cada tentativa conta como uma tacada'];$('#coachTitle').textContent=t[n];$('#coachText').textContent=d[n];$('#tutorial').classList.remove('hidden')}
function hideEchoMemory(){clearTimeout(echoMemoryTimer);echoMemoryRails.clear();echoMemoryKind=null;$('#echoMemory').classList.remove('show')}
function showEchoMemory(title,text,rails,kind){hideEchoMemory();if(!rails.length)return;echoMemoryRails=new Set(rails);echoMemoryKind=kind;const root=$('#echoMemory');$('#echoMemoryTitle').textContent=title;$('#echoMemoryText').textContent=text;root.classList.toggle('reduced',!!data.settings.reducedMotion);root.classList.add('show');echoMemoryTimer=setTimeout(hideEchoMemory,2200)}

function renderPowers(){const root=$('#powers');if(!game?.info.competitive){root.classList.add('hidden');root.innerHTML='';return}root.classList.remove('hidden');root.innerHTML=Object.entries(POWERS).map(([key,p])=>`<button class="power ${game.activePower===key?'active':''}" data-power="${key}" title="${p.name}: ${p.description}" ${game.inventory[key]&&game.canAcceptGameplayInput()?'':'disabled'}>${p.icon}<small>${game.inventory[key]||0}</small></button>`).join('');for(const b of root.querySelectorAll('.power'))b.onclick=()=>{if(!game.canAcceptGameplayInput())return;const key=b.dataset.power;game.activePower=game.activePower===key?null:key;renderPowers();showToast(game.activePower?POWERS[key].name.toUpperCase():'PODER CANCELADO')}}
function syncGameplayControls(){const enabled=!!game&&!ghostPlayback&&game.canAcceptGameplayInput();$('#retryBtn').disabled=!enabled;$('#moveContact').disabled=!enabled;canvas.setAttribute('aria-disabled',String(!enabled));$('#cueFace').setAttribute('aria-disabled',String(!enabled));for(const button of document.querySelectorAll('.power'))button.disabled=!enabled||!game.inventory[button.dataset.power]}

function stepGhostFrames(run,dt){
 if(!run||run.done)return;
 if(run.pause>0){run.pause=Math.max(0,run.pause-dt);return}
 const frameDt=STEP*4;
 run.acc+=dt;
 while(run.acc>=frameDt){
  run.acc-=frameDt;
  const shot=run.shots[run.shotIdx];
  if(!shot?.frames?.length){run.done=true;break}
  if(run.frameIdx+1<shot.frames.length){
   run.frameIdx++;
  }else if(run.shotIdx+1<run.shots.length){
   run.shotIdx++;run.frameIdx=0;run.pause=.34;break;
  }else{
   run.done=true;break;
  }
 }
}
function applyGhostFrame(playback){
 const hole=playback.verified.holes[playback.holeIdx],shot=hole?.shots?.[playback.shotIdx],frame=shot?.frames?.[playback.frameIdx];
 if(!shot||!frame)return;
 playback.table.rails=structuredClone(shot.railsBefore||[]);
 for(const fb of frame.balls){
  const ball=playback.table.balls.find(b=>b.id===fb.id);
  if(ball){ball.x=fb.x;ball.y=fb.y;ball.pocketed=fb.pocketed}
 }
}
function stepGhostPlayback(dt){
 if(!ghostPlayback||ghostPlayback.done)return;
 if(ghostPlayback.pause>0){ghostPlayback.pause=Math.max(0,ghostPlayback.pause-dt);return}
 const frameDt=STEP*4;
 ghostPlayback.acc+=dt;
 while(ghostPlayback.acc>=frameDt){
  ghostPlayback.acc-=frameDt;
  const hole=ghostPlayback.verified.holes[ghostPlayback.holeIdx],shot=hole?.shots?.[ghostPlayback.shotIdx];
  if(!shot?.frames?.length){ghostPlayback.done=true;break}
  if(ghostPlayback.frameIdx+1<shot.frames.length){
   ghostPlayback.frameIdx++;
   applyGhostFrame(ghostPlayback);
  }else if(ghostPlayback.shotIdx+1<hole.shots.length){
   ghostPlayback.shotIdx++;ghostPlayback.frameIdx=0;ghostPlayback.pause=.38;
   applyGhostFrame(ghostPlayback);break;
  }else if(ghostPlayback.holeIdx+1<ghostPlayback.verified.holes.length){
   ghostPlayback.holeIdx++;ghostPlayback.shotIdx=0;ghostPlayback.frameIdx=0;ghostPlayback.pause=.72;
   ghostPlayback.table=structuredClone(ghostPlayback.verified.holes[ghostPlayback.holeIdx].initialTable);
   applyGhostFrame(ghostPlayback);updateGhostBar();updateGhostPlaybackHUD();break;
  }else{
   ghostPlayback.done=true;showToast('REPLAY CONCLUÍDO');break;
  }
 }
}

function update(dt){
 if(paused)return;
 if(ghostPlayback){stepGhostPlayback(dt);return}
 if(!game)return;
 if(game.physics.active){acc+=dt;let n=0;while(acc>=STEP&&n++<18){if(game.physics.step(STEP)){game.finish();acc=0;break}acc-=STEP}}
 if(game.ghostRun&&!game.ghostRun.done)stepGhostFrames(game.ghostRun,dt);
 for(const [rail,intensity] of railFlashes){const next=intensity-dt*2.4;if(next<=0)railFlashes.delete(rail);else railFlashes.set(rail,next)}
 for(const f of floaters){f.y-=26*dt;f.life-=dt}
 floaters=floaters.filter(f=>f.life>0);
 for(const p of particles){p.x+=p.vx*dt;p.y+=p.vy*dt;p.life-=dt}
 particles=particles.filter(p=>p.life>0);
}
function drawBoostChevrons(r,color){
 const dx=r.b.x-r.a.x,dy=r.b.y-r.a.y,L=Math.hypot(dx,dy);if(L<36)return;
 const ux=dx/L,uy=dy/L,nx=-uy,ny=ux;
 ctx.save();ctx.shadowBlur=0;ctx.strokeStyle='#071a21';ctx.lineWidth=2.5;ctx.lineCap='round';
 for(const t of [.3,.5,.7]){
  const px=r.a.x+dx*t,py=r.a.y+dy*t;
  ctx.beginPath();ctx.moveTo(px-ux*6+nx*5,py-uy*6+ny*5);ctx.lineTo(px+ux*4,py+uy*4);ctx.lineTo(px-ux*6-nx*5,py-uy*6-ny*5);ctx.stroke();
 }
 ctx.strokeStyle=color;ctx.lineWidth=1.5;ctx.restore();
}
function drawBrakeDots(r){
 ctx.save();ctx.shadowBlur=0;ctx.strokeStyle='#150810';ctx.lineWidth=4;ctx.setLineDash([2,10]);ctx.beginPath();ctx.moveTo(r.a.x,r.a.y);ctx.lineTo(r.b.x,r.b.y);ctx.stroke();ctx.restore();
}
function drawCurveTicks(r,color){
 const dx=r.b.x-r.a.x,dy=r.b.y-r.a.y,L=Math.hypot(dx,dy);if(L<36)return;
 const nx=-dy/L,ny=dx/L,dir=r.spinSign||1;
 ctx.save();ctx.shadowBlur=0;ctx.strokeStyle='#ffffffcc';ctx.lineWidth=2;
 for(const t of [.32,.5,.68]){
  const px=r.a.x+dx*t,py=r.a.y+dy*t;
  ctx.beginPath();ctx.moveTo(px-nx*4,py-ny*4);ctx.lineTo(px+nx*6*dir,py+ny*6*dir);ctx.stroke();
 }
 ctx.strokeStyle=color;ctx.restore();
}
function drawGhostRun(run){
 const shot=run?.shots?.[run.shotIdx],frame=shot?.frames?.[run.frameIdx];
 if(!shot||!frame)return;
 ctx.save();
 ctx.strokeStyle='#5cf3dc66';ctx.lineWidth=3;ctx.setLineDash([7,6]);ctx.beginPath();
 let started=false;
 for(let i=0;i<=run.frameIdx;i++){
  const cue=shot.frames[i]?.balls?.[0];
  if(!cue||cue.pocketed)continue;
  if(!started){ctx.moveTo(cue.x,cue.y);started=true}else ctx.lineTo(cue.x,cue.y);
 }
 if(started)ctx.stroke();
 ctx.setLineDash([]);
 const cue=frame.balls[0];
 if(cue&&!cue.pocketed){
  ctx.globalAlpha=.55;ctx.strokeStyle='#78ffe7';ctx.fillStyle='#5cf3dc22';ctx.lineWidth=3;
  ctx.beginPath();ctx.arc(cue.x,cue.y,cue.r,0,Math.PI*2);ctx.fill();ctx.stroke();
 }
 ctx.restore();
}
function render(){
 const t=ghostPlayback?ghostPlayback.table:game?.table;
 if(!t)return;
 const W=canvas.clientWidth,H=canvas.clientHeight,dpr=Math.min(2,devicePixelRatio||1),sx=W/t.w,sy=H/t.h;
 ctx.setTransform(dpr*sx,0,0,dpr*sy,0,0);ctx.fillStyle=t.tableStyle==='snooker'?'#09261f':'#071a21';ctx.fillRect(0,0,t.w,t.h);
 ctx.strokeStyle=t.tableStyle==='snooker'?'#b98752':'#31535a';ctx.lineWidth=t.tableStyle==='snooker'?12:4;
 if(t.pocketModel!=='physical')ctx.strokeRect(t.bounds.l,t.bounds.t,t.bounds.r-t.bounds.l,t.bounds.b-t.bounds.t);
 ctx.globalAlpha=.08;ctx.strokeStyle='#5cf3dc';for(let y=120;y<t.h;y+=120){ctx.beginPath();ctx.moveTo(0,y);ctx.lineTo(t.w,y);ctx.stroke()}ctx.globalAlpha=1;
 if(t.hole)drawHole(t.hole,ghostPlayback?true:game.hybridPhase!=='carom');
 if(t.pocketModel==='physical')drawPhysicalPockets(t.pocketGeometry);else for(const p of t.pockets||[])drawPocket(p);
 if(t.frictionZone){ctx.fillStyle=t.frictionZone.factor>1?'#ffca6815':'#5cf3dc12';ctx.strokeStyle=t.frictionZone.factor>1?'#ffca6860':'#5cf3dc60';roundRect(t.frictionZone.x,t.frictionZone.y,t.frictionZone.w,t.frictionZone.h,18,true,true)}
 for(const r of t.rails){
  const spec=ECHO_RAIL_TYPES[r.kind||'mirror']||ECHO_RAIL_TYPES.mirror;
  const highlighted=echoMemoryRails.has(r),flash=railFlashes.get(r)||0,inherited=!ghostPlayback&&game?.inheritedRails?.has(railVisualKey(r));
  ctx.save();
  ctx.strokeStyle=highlighted||flash>.45?'#eaffff':spec.color;
  ctx.globalAlpha=highlighted||flash>0?1:.76;
  ctx.shadowColor=spec.glow;ctx.shadowBlur=highlighted?20:13+flash*14;
  ctx.lineWidth=(highlighted?12:9)+flash*4;ctx.lineCap='round';
  ctx.beginPath();ctx.moveTo(r.a.x,r.a.y);ctx.lineTo(r.b.x,r.b.y);ctx.stroke();
  if(spec.kind==='boost')drawBoostChevrons(r,spec.color);
  else if(spec.kind==='brake')drawBrakeDots(r);
  else if(spec.kind==='curve')drawCurveTicks(r,spec.color);
  if(inherited){ctx.shadowBlur=0;ctx.globalAlpha=1;ctx.strokeStyle='#5cf3dc';ctx.lineWidth=3;ctx.setLineDash([12,8]);ctx.beginPath();ctx.moveTo(r.a.x,r.a.y);ctx.lineTo(r.b.x,r.b.y);ctx.stroke()}
  ctx.restore();
 }
 for(const o of t.obstacles){ctx.fillStyle='#18343d';ctx.strokeStyle='#ffca68';ctx.lineWidth=4;ctx.beginPath();ctx.arc(o.x,o.y,o.r,0,Math.PI*2);ctx.fill();ctx.stroke()}
 if(!ghostPlayback&&game?.ghostRun)drawGhostRun(game.ghostRun);
 if(ghostPlayback)drawGhostRun({shots:ghostPlayback.verified.holes[ghostPlayback.holeIdx]?.shots||[],shotIdx:ghostPlayback.shotIdx,frameIdx:ghostPlayback.frameIdx});
 if(!ghostPlayback&&drag)drawAim(t);
 for(const b of t.balls)drawBall(b);
 if(!ghostPlayback&&drag)drawFloatingPull();
 for(const p of particles){ctx.globalAlpha=Math.max(0,p.life);ctx.fillStyle=p.c;ctx.fillRect(p.x,p.y,5,5)}
 for(const f of floaters){ctx.save();ctx.globalAlpha=clamp(f.life/.95,0,1);ctx.fillStyle=f.color;ctx.font='900 20px system-ui';ctx.textAlign='center';ctx.textBaseline='middle';ctx.shadowColor='#000';ctx.shadowBlur=8;ctx.fillText(f.text,f.x,f.y);ctx.restore()}
 ctx.globalAlpha=1;
}
function drawPhysicalPockets(geometry){
 ctx.save();ctx.fillStyle='#010304';
 for(const p of geometry.pockets){ctx.beginPath();p.outline.forEach((v,i)=>i?ctx.lineTo(v.x,v.y):ctx.moveTo(v.x,v.y));ctx.closePath();ctx.fill()}
 ctx.strokeStyle='#b98752';ctx.lineCap='round';
 for(const s of geometry.segments){ctx.lineWidth=s.radius*2;ctx.beginPath();ctx.moveTo(s.a.x,s.a.y);ctx.lineTo(s.b.x,s.b.y);ctx.stroke()}
 ctx.restore();
}
function drawPocket(p){ctx.save();ctx.fillStyle='#010304';ctx.shadowColor='#000';ctx.shadowBlur=12;ctx.beginPath();ctx.arc(p.x,p.y,p.r,0,Math.PI*2);ctx.fill();ctx.strokeStyle='#d2a875';ctx.lineWidth=3;ctx.stroke();ctx.restore()}
function drawBall(b){
 if(b.pocketed)return;
 const palette=['','#f0d332','#3078df','#e43b3b','#7b48ad','#ef7728','#31a66c','#7a271f'];
 let c=b.color||(['#ecffff','#ffca68','#ff6d9e'][b.id]||'#ffca68');
 if(b.role==='solid')c=palette[b.number]||c;
 if(b.role==='stripe')c=palette[b.number-8]||'#eee';
 if(b.role==='eight')c='#17191c';
 ctx.save();ctx.shadowColor=c;ctx.shadowBlur=12;
 const sphere=(base,edge)=>{const g=ctx.createRadialGradient(b.x-b.r*.34,b.y-b.r*.4,1,b.x,b.y,b.r);g.addColorStop(0,'#fff');g.addColorStop(.22,base);g.addColorStop(1,edge);ctx.fillStyle=g;ctx.beginPath();ctx.arc(b.x,b.y,b.r,0,Math.PI*2);ctx.fill()};
 if(b.role==='stripe'){
  sphere('#fffdf4','#a8afb0');ctx.save();ctx.beginPath();ctx.arc(b.x,b.y,b.r-.7,0,Math.PI*2);ctx.clip();
  const band=ctx.createLinearGradient(b.x-b.r,b.y,b.x+b.r,b.y);band.addColorStop(0,'#172127');band.addColorStop(.18,c);band.addColorStop(.72,c);band.addColorStop(1,'#172127');ctx.fillStyle=band;ctx.fillRect(b.x-b.r,b.y-b.r*.48,b.r*2,b.r*.96);ctx.restore();
 }else sphere(c,'#10242b');
 ctx.shadowBlur=0;if(b.number){ctx.fillStyle='#fffdf4';ctx.beginPath();ctx.arc(b.x,b.y,b.r*.43,0,Math.PI*2);ctx.fill();ctx.strokeStyle=b.role==='stripe'?c:'#ffffff55';ctx.lineWidth=1.4;ctx.stroke();ctx.fillStyle='#071117';ctx.font=`900 ${b.r*.62}px system-ui`;ctx.textAlign='center';ctx.textBaseline='middle';ctx.fillText(b.number,b.x,b.y+.5)}ctx.restore();
}
function drawHole(h,active=true){ctx.save();ctx.globalAlpha=active?1:.28;const pulse=data.settings.reducedMotion?0:Math.sin(performance.now()/280)*2;ctx.shadowColor='#5cf3dc';ctx.shadowBlur=18+pulse;ctx.strokeStyle='#78ffe7';ctx.lineWidth=4;ctx.fillStyle='#010507';ctx.beginPath();ctx.arc(h.x,h.y,h.r,0,Math.PI*2);ctx.fill();ctx.stroke();ctx.shadowBlur=0;ctx.strokeStyle='#ffffff44';ctx.lineWidth=2;ctx.beginPath();ctx.arc(h.x,h.y,h.r*.62,0,Math.PI*2);ctx.stroke();ctx.restore()}
function aimPreview(){const pull=floatingPull(),cue=game?.table.balls[0];if(!game||!cue)return null;const profile=AIM_PROFILES[game.difficulty]||AIM_PROFILES.normal;return deriveAimPreview({table:game.table,cueBall:cue,shotDirection:pull.shotDirection,shotSpeed:pull.speed,assistance:profile.assistance,maxPhysicalTravel:estimateTableStoppingDistance({table:game.table,cueBall:cue,shotDirection:pull.shotDirection,initialSpeed:pull.speed}),trace:game.activePower==='trace'})}
function drawAim(t){const b=t.balls[0],pull=floatingPull(),pow=pull.normalizedPower,aim=aimPreview();if(aim?.segments.length){const s=aim.segments[0];ctx.setLineDash([11,9]);ctx.strokeStyle=aim.firstHit?'#efffffe0':'#efffffa8';ctx.lineWidth=4;ctx.beginPath();ctx.moveTo(s.from.x,s.from.y);ctx.lineTo(s.to.x,s.to.y);ctx.stroke();ctx.setLineDash([]);if(aim.firstHit){ctx.fillStyle=aim.firstHit.type==='BALL'?'#ffca68':'#ff6d9e';ctx.beginPath();ctx.arc(s.to.x,s.to.y,6,0,Math.PI*2);ctx.fill()}if(aim.ghostCue&&AIM_PROFILES[game.difficulty]?.ghost){ctx.save();ctx.globalAlpha=.32;ctx.strokeStyle='#efffff';ctx.lineWidth=3;ctx.beginPath();ctx.arc(aim.ghostCue.x,aim.ghostCue.y,aim.ghostCue.r,0,Math.PI*2);ctx.stroke();ctx.globalAlpha=.8;ctx.fillStyle='#ffca68';ctx.beginPath();ctx.arc(aim.ghostCue.contact.x,aim.ghostCue.contact.y,4,0,Math.PI*2);ctx.fill();ctx.restore()}}ctx.strokeStyle=pow>.82?'#ffca68':'#5cf3dc';ctx.lineWidth=7;ctx.beginPath();ctx.arc(b.x,b.y,b.r+14,-Math.PI/2,-Math.PI/2+Math.PI*2*pow);ctx.stroke();if(Math.hypot(contact.x,contact.y)>.05){ctx.fillStyle='#ff6d9e';ctx.beginPath();ctx.arc(b.x+contact.x*b.r*.58,b.y+contact.y*b.r*.58,3.5,0,Math.PI*2);ctx.fill()}ctx.fillStyle='#efffff';ctx.font='800 22px system-ui';ctx.textAlign='center';ctx.textBaseline='bottom';ctx.fillText(`${Math.round(pow*100)}%`,b.x,b.y-b.r-20)}
function drawFloatingPull(){const r=canvas.getBoundingClientRect(),dpr=Math.min(2,devicePixelRatio||1),origin={x:drag.originScreen.x-r.left,y:drag.originScreen.y-r.top},current={x:drag.currentScreen.x-r.left,y:drag.currentScreen.y-r.top},power=floatingPull().normalizedPower;ctx.save();ctx.setTransform(dpr,0,0,dpr,0,0);ctx.globalAlpha=.88;ctx.strokeStyle=power>.82?'#ffca68':'#5cf3dc';ctx.fillStyle='#071a21dd';ctx.lineWidth=2.5;ctx.setLineDash([7,6]);ctx.beginPath();ctx.moveTo(origin.x,origin.y);ctx.lineTo(current.x,current.y);ctx.stroke();ctx.setLineDash([]);ctx.shadowColor='#5cf3dc';ctx.shadowBlur=9;ctx.beginPath();ctx.arc(origin.x,origin.y,10,0,Math.PI*2);ctx.fill();ctx.stroke();ctx.shadowBlur=0;ctx.globalAlpha=.72;ctx.beginPath();ctx.arc(current.x,current.y,5,0,Math.PI*2);ctx.fill();ctx.stroke();ctx.restore()}
function roundRect(x,y,w,h,r,fill,stroke){ctx.beginPath();ctx.roundRect(x,y,w,h,r);if(fill)ctx.fill();if(stroke)ctx.stroke()}function burst(x,y,c){if(data.settings.reducedMotion)return;for(let i=0;i<20;i++){const a=Math.random()*Math.PI*2,s=50+Math.random()*140;particles.push({x,y,vx:Math.cos(a)*s,vy:Math.sin(a)*s,life:.5+Math.random()*.4,c})}}function loop(now){const dt=Math.min(.05,(now-last)/1000);last=now;update(dt);render();requestAnimationFrame(loop)}function buzz(p){if(data.settings.haptics&&navigator.vibrate)navigator.vibrate(p)}function showToast(s){$('#toast').textContent=s;$('#toast').classList.add('show');clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('#toast').classList.remove('show'),950)}
function updateGhostPlaybackHUD(){
 if(!ghostPlayback)return;
 const h=ghostPlayback.verified.holes[ghostPlayback.holeIdx];
 $('#scoreLabel').textContent='GHOST';$('#score').textContent=ghostPlayback.verified.score;
 $('#streakLabel').textContent='TACADAS';$('#streak').textContent=h?.strokes??0;
 $('#statusLabel').textContent='PAR';$('#status').textContent=h?.par??3;
 $('#objective').textContent=`GHOST ${ghostPlayback.verified.dayKey} · BURACO ${ghostPlayback.holeIdx+1}/6`;
}
function updateHUD(){if(ghostPlayback){updateGhostPlaybackHUD();return}if(!game)return;const kind=game.info.kind,cueKind=game.cueSportKind();
 if(cueKind){$('#scoreLabel').textContent=kind==='training'?'CERTAS':'PONTOS';$('#score').textContent=game.score;$('#streakLabel').textContent='TACADAS';$('#streak').textContent=game.totalStrokes;$('#statusLabel').textContent=cueKind==='american'?'RESTANTES':'MESA';$('#status').textContent=game.table.balls.slice(1).filter(b=>!b.pocketed).length;const rule=cueKind==='american'?(game.ruleState.group?`${game.ruleState.group==='solid'?'LISAS':'RISCADAS'} · DEPOIS BOLA 8`:'MESA ABERTA · ESCOLHE O GRUPO'):(game.ruleState.phase==='red'?'VERMELHA':game.ruleState.phase==='color'?'QUALQUER COR':`COR · ${['AMARELA','VERDE','CASTANHA','AZUL','ROSA','PRETA'][game.ruleState.colourIndex]||'FRAME'}`);$('#objective').textContent=kind==='training'?`TREINO · ${rule}`:rule;return}
 if(kind==='trick'){$('#scoreLabel').textContent='PONTOS';$('#score').textContent=game.score;$('#streakLabel').textContent='TENTATIVAS';$('#streak').textContent=game.strokes;$('#statusLabel').textContent='DESAFIO';$('#status').textContent=game.holeIndex+1;$('#objective').textContent=`${game.trick.name.toUpperCase()} · ${game.trick.hint}`;return}
 if(kind==='training'){$('#scoreLabel').textContent='CERTAS';$('#score').textContent=game.score;$('#streakLabel').textContent='TACADAS';$('#streak').textContent=game.totalStrokes;$('#statusLabel').textContent='TREINO';$('#status').textContent='∞';$('#objective').textContent=`TREINO · ${TRAINING_DISCIPLINES[game.trainingDiscipline]}`;return}
 if(kind==='classic'){$('#scoreLabel').textContent='3 BOLAS';$('#score').textContent=game.score;$('#streakLabel').textContent='SÉRIE';$('#streak').textContent=game.streak;$('#statusLabel').textContent='TACADAS';$('#status').textContent=game.totalStrokes;$('#objective').textContent='A BRANCA TOCA NAS DUAS BOLAS';return}
 $('#scoreLabel').textContent=game.info.competitive?'PONTOS':'RESULTADO';$('#score').textContent=game.info.competitive?game.score:formatDelta(game.score);$('#streakLabel').textContent='TACADAS';$('#streak').textContent=game.strokes;$('#statusLabel').textContent='PAR';$('#status').textContent=game.par;$('#objective').textContent=game.hybridPhase==='carom'?'FASE 1 · BILHAR DE 3 BOLAS':`OBJETIVO ${game.holeIndex+1} · EMBOCA UMA COR`}
function formatDelta(n){return n===0?'E':n>0?`+${n}`:String(n)}
function isAnyDialogOpen(){return $('#menu').open||$('#settings').open||$('#progress').open||$('#runSummary').open||$('#challengeModal').open}
function updateContinue(){const resumable=!!game&&!game.finished;$('#continueBtn').classList.toggle('hidden',!resumable)}
function start(options={}){const opts=options&&typeof options==='object'&&!('isTrusted' in options)?options:{};cancelProgressImport();cancelActivePointers();stopGhostPlayback({openTarget:false});game?.invalidateRoundTasks();data.mode=$('#mode').value;if(data.mode!=='daily'){data.difficulty=$('#difficulty').value;data.tableStyle=$('#tableStyle').value}data.trainingDiscipline=$('#trainingDiscipline').value;data.trickDiscipline=$('#trickDiscipline').value;save(data);contact={x:0,y:0};game=new Game(opts);renderPowers();updateHUD();updateContactUI();placeContact();$('#contactControl').classList.remove('hidden');for(const d of [$('#menu'),$('#runSummary'),$('#challengeModal')])if(d.open)d.close();paused=false;syncGameplayControls();updateContinue();if(!data.tutorial)coach(1)}
function continueGame(){if(!game||game.finished)return;cancelProgressImport();cancelActivePointers();stopGhostPlayback({openTarget:false});$('#menu').close();paused=false;updateGhostBar(game);syncGameplayControls()}
function openMenu(){stopGhostPlayback({openTarget:false});for(const d of [$('#runSummary'),$('#challengeModal')])if(d.open)d.close();$('#ghostBar')?.classList.add('hidden');hideEchoMemory();hideImprintSkip();cancelActivePointers();paused=true;syncGameplayControls();updateContinue();if(!$('#menu').open)$('#menu').showModal()}
function renderSummaryGrid(target,items){
 target.replaceChildren();
 for(const [label,value] of items){
  const box=document.createElement('div'),s=document.createElement('small'),b=document.createElement('b');
  s.textContent=label;b.textContent=String(value);box.append(s,b);target.append(box);
 }
}
function showRunSummary(finishedGame){
 cancelActivePointers();paused=true;syncGameplayControls();updateContinue();$('#ghostBar')?.classList.add('hidden');
 lastCompletedProof=null;
 let proof=null;
 if(finishedGame.mode==='daily'&&!finishedGame.relayRails&&finishedGame.recordedShots.length){
  try{
   const token=encodeDailyReplay({dayKey:finishedGame.dailyDayKey,shots:finishedGame.recordedShots});
   const verified=verifyDailyReplay(token);
   if(verified.valid&&verified.completed){
    const url=`${location.origin}${location.pathname}#run=${token}`;
    proof={token,url,verified,shareCard:formatShareCard(verified,url)};
    lastCompletedProof=proof;
   }
  }catch{}
 }
 $('#summaryEyebrow').textContent=finishedGame.relayRails?'ECHO RELAY CONCLUÍDO':'VOLTA CONCLUÍDA';
 $('#summaryTitle').textContent=finishedGame.mode==='daily'?`Daily Golf · ${finishedGame.dailyDayKey}`:MODES[finishedGame.mode].label;
 const totalEchoHits=proof?proof.verified.totalEchoHits:finishedGame.results.reduce((sum,r)=>sum+(r.echoRailHits||0),0);
 renderSummaryGrid($('#summaryStats'),[['PONTOS',finishedGame.score],['TACADAS',finishedGame.totalStrokes],['ECHO HITS',totalEchoHits]]);
 $('#summaryGlyphs').textContent=proof?proof.verified.shareCard.split('\n')[2]||'':finishedGame.results.map(r=>r.strokes<=r.par-2?'🦅':r.strokes===r.par-1?'🐦':r.strokes===r.par?'⛳':'🟧').join(' ');
 const badge=$('#summaryVerified');
 badge.textContent='✓ PROVA VERIFICADA · LINK PARTILHÁVEL PRONTO';
 badge.classList.toggle('hidden',!proof);
 $('#copyShareBtn').classList.toggle('hidden',!proof);
 $('#watchSelfGhostBtn').classList.toggle('hidden',!proof);
 if(!$('#menu').open)$('#menu').showModal();
 if(!$('#runSummary').open)$('#runSummary').showModal();
}
function startGhostPlayback(verified,{returnTo='menu'}={}){
 if(!verified?.holes?.length)return;
 cancelActivePointers();game?.invalidateRoundTasks();
 for(const d of [$('#menu'),$('#settings'),$('#progress'),$('#runSummary'),$('#challengeModal')])if(d.open)d.close();
 hideEchoMemory();hideImprintSkip();
 ghostPlayback={verified,holeIdx:0,shotIdx:0,frameIdx:0,acc:0,pause:.2,table:structuredClone(verified.holes[0].initialTable),returnTo,done:false};
 applyGhostFrame(ghostPlayback);
 $('#contactControl').classList.add('hidden');$('#powers').classList.add('hidden');$('#tutorial').classList.add('hidden');
 paused=false;updateGhostBar();updateGhostPlaybackHUD();syncGameplayControls();
}
function stopGhostPlayback({openTarget=true}={}){
 if(!ghostPlayback)return;
 const ret=ghostPlayback.returnTo;
 ghostPlayback=null;updateGhostBar();
 if(game)$('#contactControl').classList.remove('hidden');
 renderPowers();updateHUD();
 if(openTarget){
  if(ret==='challenge'&&activeChallenge)openChallengeModal(activeChallenge.verified);
  else if(ret==='summary'&&lastCompletedProof){paused=true;syncGameplayControls();$('#runSummary').showModal()}
  else openMenu();
 }else syncGameplayControls();
}
function openChallengeModal(verified){
 cancelActivePointers();paused=true;syncGameplayControls();
 for(const d of [$('#menu'),$('#settings'),$('#progress'),$('#runSummary')])if(d.open)d.close();
 $('#challengeTitle').textContent=`Daily Ghost · ${verified.dayKey}`;
 renderSummaryGrid($('#challengeStats'),[['PONTOS',verified.score],['TACADAS',verified.totalStrokes],['ECHO HITS',verified.totalEchoHits]]);
 $('#challengeGlyphs').textContent=verified.shareCard.split('\n')[2]||'';
 const relayCount=verified.survivingRails?.length||0;
 $('#challengeNote').textContent=relayCount?`Inclui ${relayCount} Echo Rail${relayCount>1?'s':''} sobrevivente${relayCount>1?'s':''} para jogar em Echo Relay.`:'Prova física verificada no navegador sem servidor.';
 $('#relayChallengeBtn').disabled=!relayCount;
 if(!$('#challengeModal').open)$('#challengeModal').showModal();
}
function checkReplayHash(){
 const parsed=parseReplayHash(window.location.hash);
 if(!parsed)return false;
 if(!parsed.ok){showToast('REPLAY INVÁLIDO');return false}
 const verified=verifyDailyReplay(parsed.payload);
 if(!verified.valid||!verified.completed){showToast('REPLAY INVÁLIDO');return false}
 activeChallenge={token:parsed.token,verified};
 openChallengeModal(verified);
 return true;
}
function endGame(expectedGame=game,{completedDaily=false}={}){if(!expectedGame||game!==expectedGame)return;game.finished=true;if(completedDaily)completeDailyRun(data,{mode:game.mode,holeIndex:game.holeIndex,dayKey:game.dailyDayKey});data.best[game.mode]=Math.max(data.best[game.mode]||0,game.score);data.bestStreak=Math.max(data.bestStreak,game.streak);save(data);showToast(`VOLTA · ${game.score} PONTOS`);game.scheduleRoundTask(800,()=>{if(game===expectedGame)showRunSummary(game)})}
function openSettings(){cancelActivePointers();paused=true;syncGameplayControls();$('#sound').checked=data.settings.sound;$('#haptics').checked=data.settings.haptics;$('#reduced').checked=data.settings.reducedMotion;if(!$('#settings').open)$('#settings').showModal()}

canvas.addEventListener('pointerdown',down);canvas.addEventListener('pointermove',move);canvas.addEventListener('pointerup',up);canvas.addEventListener('pointercancel',cancelGameplayPointer);canvas.addEventListener('lostpointercapture',cancelGameplayPointer);$('#cueFace').addEventListener('pointerdown',contactDown);$('#cueFace').addEventListener('pointermove',contactMove);$('#cueFace').addEventListener('pointerup',contactUp);$('#cueFace').addEventListener('pointercancel',cancelContactPointer);$('#cueFace').addEventListener('lostpointercapture',cancelContactPointer);$('#moveContact').addEventListener('pointerdown',moveControlDown);$('#moveContact').addEventListener('pointermove',moveControl);$('#moveContact').addEventListener('pointerup',moveControlUp);$('#moveContact').addEventListener('pointercancel',cancelMovePointer);$('#moveContact').addEventListener('lostpointercapture',cancelMovePointer);window.addEventListener('resize',resize);window.addEventListener('pagehide',()=>{cancelProgressImport();game?.invalidateRoundTasks();hideEchoMemory()});window.addEventListener('hashchange',()=>{checkReplayHash()});
$('#playBtn').onclick=()=>start();$('#continueBtn').onclick=continueGame;$('#settingsBtn').onclick=openSettings;$('#openSettings').onclick=openSettings;$('#homeBtn').onclick=openMenu;$('#retryBtn').onclick=()=>game?.restartHole();$('#imprintSkip').onclick=()=>pendingAdvance?.();$('#ghostStopBtn').onclick=()=>{if(ghostPlayback)stopGhostPlayback({openTarget:true});else openMenu()};
$('#copyShareBtn').onclick=async()=>{if(!lastCompletedProof)return;try{history.replaceState(null,'',`#run=${lastCompletedProof.token}`)}catch{}const badge=$('#summaryVerified');try{if(navigator.clipboard?.writeText){await navigator.clipboard.writeText(lastCompletedProof.shareCard);if(badge)badge.textContent='✓ CARTÃO COPIADO · LINK NO URL';showToast('CARTÃO COPIADO');return}}catch{}if(badge)badge.textContent='✓ LINK PRONTO NO URL';showToast('LINK PRONTO NO URL')};
$('#watchSelfGhostBtn').onclick=()=>{if(lastCompletedProof?.verified)startGhostPlayback(lastCompletedProof.verified,{returnTo:'summary'})};
$('#summaryReplayBtn').onclick=()=>{$('#runSummary').close();start()};
$('#summaryMenuBtn').onclick=()=>{$('#runSummary').close();openMenu()};
$('#watchChallengeBtn').onclick=()=>{if(activeChallenge?.verified)startGhostPlayback(activeChallenge.verified,{returnTo:'challenge'})};
$('#duelChallengeBtn').onclick=()=>{if(!activeChallenge?.verified)return;$('#challengeModal').close();$('#mode').value='daily';modeCopy();start({dailyDayKey:activeChallenge.verified.dayKey,ghostDuel:activeChallenge.verified})};
$('#relayChallengeBtn').onclick=()=>{if(!activeChallenge?.verified?.survivingRails?.length)return;$('#challengeModal').close();$('#mode').value='daily';modeCopy();start({dailyDayKey:activeChallenge.verified.dayKey,relayRails:activeChallenge.verified.survivingRails})};
$('#challengeCloseBtn').onclick=()=>{$('#challengeModal').close();openMenu()};
for(const b of document.querySelectorAll('dialog .close'))if(b.id!=='summaryMenuBtn'&&b.id!=='challengeCloseBtn')b.onclick=()=>{cancelProgressImport();b.closest('dialog').close();paused=(!game&&!ghostPlayback)||isAnyDialogOpen();syncGameplayControls()};
$('#mode').innerHTML=Object.entries(MODES).map(([key,m])=>`<option value="${key}">${m.label}</option>`).join('');$('#mode').value=data.mode in MODES?data.mode:'golf';$('#difficulty').value=data.difficulty;$('#tableStyle').value=data.tableStyle||'echo';$('#trainingDiscipline').value=data.trainingDiscipline||'golf';$('#trickDiscipline').value=data.trickDiscipline||'golf';function modeCopy(){const daily=$('#mode').value==='daily',m=MODES[$('#mode').value];$('#modeDescription').textContent=daily?'A mesma volta diária para todos · Normal · Mesa Echo.':m.description;$('#tableStyleRow').classList.toggle('hidden',!m.tableChoice||daily);$('#difficultyRow').classList.toggle('hidden',daily);$('#trainingRow').classList.toggle('hidden',m.kind!=='training');$('#trickRow').classList.toggle('hidden',m.kind!=='trick')}$('#mode').onchange=modeCopy;modeCopy();
// Pending reads never outlive the modal that gates gameplay.
let importRequest=0;
function cancelProgressImport(){importRequest++;$('#importFile').value=''}
for(const dialog of document.querySelectorAll('dialog')){
 dialog.addEventListener('cancel',cancelProgressImport);
 dialog.addEventListener('close',()=>{cancelProgressImport();paused=(!game&&!ghostPlayback)||isAnyDialogOpen();syncGameplayControls()});
}
function renderProgress(){
 const stats=$('#stats');stats.replaceChildren();stats.style.overflowWrap='anywhere';
 for(const [label,value] of [['Tacadas',data.stats.shots],['Objetivos',data.stats.successes],['Melhor série',data.bestStreak]]){
  const line=document.createElement('div');line.textContent=`${label}: ${value}`;stats.append(line);
 }
 stats.append(document.createElement('hr'));
 if(!data.achievements.length)stats.append(document.createTextNode('Ainda sem conquistas'));
 for(const achievement of data.achievements){const line=document.createElement('div');line.textContent=`✓ ${achievement.id}`;stats.append(line)}
}
function reconcileImportedPreferences(){
 applySoundSetting(audio,data.settings);
 $('#sound').checked=data.settings.sound;$('#haptics').checked=data.settings.haptics;$('#reduced').checked=data.settings.reducedMotion;
 controlPos=data.settings.contactPos||{x:.76,y:.02};placeContact();
 for(const id of ['mode','difficulty','tableStyle','trainingDiscipline','trickDiscipline'])$('#'+id).value=data[id];
 modeCopy();if($('#progress').open)renderProgress();
}
$('#progressBtn').onclick=()=>{cancelActivePointers();paused=true;syncGameplayControls();renderProgress();$('#progress').showModal()};
$('#tutorialBtn').onclick=()=>{cancelProgressImport();data.tutorial=false;save(data);$('#settings').close();paused=(!game&&!ghostPlayback)||isAnyDialogOpen();syncGameplayControls();coach(1)};
$('#sound').onchange=e=>{data.settings.sound=e.target.checked;applySoundSetting(audio,data.settings);save(data)};
$('#haptics').onchange=e=>{data.settings.haptics=e.target.checked;save(data)};
$('#reduced').onchange=e=>{data.settings.reducedMotion=e.target.checked;save(data)};
$('#exportBtn').onclick=()=>{const u=URL.createObjectURL(exportSave(data)),a=document.createElement('a');a.href=u;a.download='tri-echo-progress.json';a.click();URL.revokeObjectURL(u)};
$('#importFile').onchange=async e=>{
 const file=e.target.files?.[0];if(!file)return;
 const request=++importRequest;e.target.value='';
 let candidate;
 try{candidate=await importSave(file)}catch(error){if(request===importRequest)showToast(error?.code==='oversize'?'FICHEIRO DEMASIADO GRANDE':'FICHEIRO INVÁLIDO');return}
 if(request!==importRequest)return;
 // setItem is the sole commit point. No live mutation or rollback write precedes it.
 try{progressStore.commitImport(candidate)}catch{showToast('NÃO FOI POSSÍVEL GUARDAR O PROGRESSO');return}
 data=candidate;
 try{reconcileImportedPreferences()}catch{showToast('PROGRESSO GUARDADO · ERRO AO ATUALIZAR CONTROLOS');return}
 showToast('PROGRESSO IMPORTADO');
};
window.__TRI_ECHO__={state:()=>{
 if(!game&&ghostPlayback){
  return{mode:'ghost',holeIndex:ghostPlayback.holeIdx,rails:ghostPlayback.table.rails.length,railKinds:ghostPlayback.table.rails.map(r=>r.kind||'mirror'),ghostActive:true,relayActive:false,canAcceptGameplayInput:false};
 }
 if(!game)return null;
 const pull=floatingPull();
 return{mode:game.mode,holeIndex:game.holeIndex,dailyDayKey:game.dailyDayKey,difficulty:game.difficulty,seed:game.seedBase,tableStyle:game.table.tableStyle,ballSet:game.table.ballSet,traditional:game.table.traditional,pocketModel:game.table.pocketModel,pocketProfile:game.table.pocketGeometry?.profile||null,tableWidth:game.table.w,tableHeight:game.table.h,balls:game.table.balls.length,ballState:game.table.balls.map(b=>({id:b.id,x:b.x,y:b.y,pocketed:b.pocketed})),roles:game.table.balls.map(b=>b.role),obstacles:game.table.obstacles.length,frictionZone:!!game.table.frictionZone,pockets:game.table.pockets?.length||0,trick:game.trick?.id||null,active:game.physics.active,score:game.score,strokes:game.strokes,totalStrokes:game.totalStrokes,par:game.par,hybridPhase:game.hybridPhase,ruleState:structuredClone(game.ruleState),finished:game.finished,cue:{x:game.table.balls[0].x/game.table.w,y:game.table.balls[0].y/game.table.h},hole:game.table.hole&&{x:game.table.hole.x/game.table.w,y:game.table.hole.y/game.table.h,r:game.table.hole.r,disabled:!!game.table.hole.disabled},contact:{...contact},controlPos:{...controlPos},activePower:game.activePower,inventory:{...game.inventory},soundEnabled:audio.enabled,cueSpeed:len(game.table.balls[0].vx,game.table.balls[0].vy),maxSpeed:game.shotProfile.maxSpeed,requiredReach:game.shotProfile.requiredReach,measuredReach:game.shotProfile.measuredReach,stepRatio:game.shotProfile.stepRatio,fullPullCss:game.gestureProfile.fullPullCss,deadZoneCss:game.gestureProfile.deadZoneCss,pullOriginScreen:drag?{...drag.originScreen}:null,pullCurrentScreen:drag?{...drag.currentScreen}:null,normalizedPull:pull.normalizedPull,normalizedPower:pull.normalizedPower,shotDirection:{...pull.shotDirection},shotSpeed:pull.speed,lastShotSpeed:game.lastShotSpeed||0,lastNormalizedPower:game.lastNormalizedPower||0,lastShotDirection:{...(game.lastShotDirection||{x:0,y:0})},cushions:game.physics.cushions,contacts:game.physics.contacts.size,pocketed:[...game.physics.pocketed],rails:game.table.rails.length,echoRailHits:game.physics.echoRailHits||0,railKinds:game.table.rails.map(r=>r.kind||'mirror'),railSegments:game.table.rails.map(r=>({a:{...r.a},b:{...r.b},life:r.life,kind:r.kind||'mirror',spinSign:r.spinSign||0})),recordedShots:game.recordedShots.length,ghostActive:!!(ghostPlayback||game.ghostDuel),relayActive:!!(game.relayRails?.length),lastResonance:game.lastResonance||1,echoMemory:{kind:echoMemoryKind,highlightedRails:[...echoMemoryRails].filter(r=>game.table.rails.includes(r)).length,inheritedRails:game.table.rails.filter(r=>game.inheritedRails?.has(railVisualKey(r))).length},interactionLocked:game.interactionLocked,interactionLockReason:game.interactionLockReason,canAcceptGameplayInput:game.canAcceptGameplayInput(),retryDisabled:$('#retryBtn').disabled,dragActive:!!drag,activeGameplayPointerId:gameplayPointer.pointerId,dragPointerId:drag?gameplayPointer.pointerId:null,roundEpoch:game.roundTasks.epoch};
}};document.addEventListener('visibilitychange',()=>{if(document.hidden){hideEchoMemory();cancelActivePointers();}paused=document.hidden||(!game&&!ghostPlayback)||isAnyDialogOpen();syncGameplayControls()});if('serviceWorker'in navigator)window.addEventListener('load',()=>navigator.serviceWorker.register('./sw.js',{updateViaCache:'none'}).then(registration=>registration.update()).catch(()=>{}));resize();updateContactUI();updateContinue();syncGameplayControls();if(!checkReplayHash())$('#menu').showModal();requestAnimationFrame(loop);

if(isLocalTestSeam(window.location)){
 const fixtureFields=new Set(['ruleState','hybridPhase','score','streak','strokes','totalStrokes','activePower','inventory']);
 const modes=new Set(Object.keys(MODES)),training=new Set(Object.keys(TRAINING_DISCIPLINES)),tricks=new Set(['golf','classic','american','british']);
 window.__TRI_ECHO_TEST__={
  state:()=>window.__TRI_ECHO__.state(),
  startFixture({mode,trainingDiscipline,trickDiscipline}={}){
   if(!modes.has(mode))throw new Error('invalid fixture mode');
   if(trainingDiscipline!==undefined&&!training.has(trainingDiscipline))throw new Error('invalid training discipline');
   if(trickDiscipline!==undefined&&!tricks.has(trickDiscipline))throw new Error('invalid trick discipline');
   data.mode=mode;if(trainingDiscipline!==undefined)data.trainingDiscipline=trainingDiscipline;if(trickDiscipline!==undefined)data.trickDiscipline=trickDiscipline;
   game?.invalidateRoundTasks();paused=false;game=new Game();return this.state();
  },
  configureFixture(values={}){
   if(!game)throw new Error('fixture game has not started');
   for(const [key,value] of Object.entries(values)){if(!fixtureFields.has(key))throw new Error(`invalid fixture field: ${key}`);game[key]=structuredClone(value)}
   updateHUD();return this.state();
  },
  captureFixturePreShot(){if(!game)throw new Error('fixture game has not started');game.capturePreShot();return this.state()},
  seedPocketedObjectBalls(ids){
   if(!game)throw new Error('fixture game has not started');
   if(!Array.isArray(ids))throw new Error('pocketed object ids must be an array');
   const cueId=game.table.balls[0]?.id,balls=new Map(game.table.balls.map(ball=>[ball.id,ball]));
   for(const id of ids){const ball=balls.get(id);if(!ball||id===cueId)throw new Error('invalid pocketed object id')}
   for(const id of new Set(ids))balls.get(id).pocketed=true;
   return this.state();
  },
  resolveShot({pocketedIds=[],contacts=[],firstCollision=null,cushions=0,objectCushions=0,cueCushionsBeforeContact=0,objectContacts=0,echoRailHits=0}={}){
   if(!game)throw new Error('fixture game has not started');
   if(!Array.isArray(pocketedIds)||!Array.isArray(contacts))throw new Error('shot facts must be arrays');
   const validIds=new Set(game.table.balls.map(ball=>ball.id));
   if(!pocketedIds.every(id=>validIds.has(id))||!contacts.every(id=>validIds.has(id))||(firstCollision!==null&&!validIds.has(firstCollision)))throw new Error('shot facts reference an unknown ball');
   for(const id of pocketedIds)game.table.balls.find(ball=>ball.id===id).pocketed=true;
   Object.assign(game.physics,{pocketed:[...pocketedIds],contacts:new Set(contacts),firstCollision,cushions,objectCushions,cueCushionsBeforeContact,objectContacts,echoRailHits,active:false});
   game.finish();return this.state();
  },
  restartHole(){if(!game)throw new Error('fixture game has not started');return game.restartHole();}
 };
}
