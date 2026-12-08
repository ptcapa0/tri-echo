import test from 'node:test';
import assert from 'node:assert/strict';
import {AudioFX,RESONANCE_SCALE,collisionToneParams} from '../js/audio.js';
import {competitivePoints,echoResonanceMultiplier,parForTable} from '../js/gameplay.js';
import {DIFFICULTY,generateTable} from '../js/generator.js';
import {ECHO_RAIL_TYPES,Physics,STEP,classifyEchoRailKind,echoFromPath} from '../js/physics.js';
import {calibrateShot} from '../js/physics-calibration.js';
import {ReplayValidationError,decodeDailyReplay,encodeDailyReplay,formatShareCard,parseReplayHash,verifyDailyReplay} from '../js/replay.js';
import {dailyChallengeConfig,deriveShotResult,shouldCreateEchoRail} from '../js/rules.js';

const makeBall=(id,x,y,vx=0,vy=0,r=18)=>({id,x,y,vx,vy,r,pocketed:false,spinX:0,spinY:0});
const makeTable=(balls,{obstacles=[],rails=[],bounds={l:0,r:600,t:0,b:400},hole=null}={})=>({w:bounds.r,h:bounds.b,bounds,traditional:false,balls,obstacles,rails,frictionZone:null,pockets:[],hole,targetType:hole?'portal':'none'});

test('classifyEchoRailKind and echoFromPath classify spin into rail materials',()=>{
 assert.equal(classifyEchoRailKind({x:0,y:0}),'mirror');
 assert.equal(classifyEchoRailKind({x:.35,y:-.35}),'mirror');
 assert.equal(classifyEchoRailKind({x:0,y:-.7}),'boost');
 assert.equal(classifyEchoRailKind({x:0,y:.7}),'brake');
 assert.equal(classifyEchoRailKind({x:.8,y:0}),'curve');
 assert.equal(classifyEchoRailKind({x:-.8,y:.2}),'curve');

 const path=[{x:0,y:0},{x:40,y:0},{x:80,y:0},{x:120,y:0},{x:160,y:0},{x:200,y:0}];
 assert.equal(echoFromPath(path).kind,'mirror');
 assert.equal(echoFromPath(path,{x:0,y:-.8}).kind,'boost');
 assert.equal(echoFromPath(path,{x:0,y:.8}).kind,'brake');
 const curveRight=echoFromPath(path,{x:.8,y:0});
 assert.equal(curveRight.kind,'curve');
 assert.equal(curveRight.spinSign,1);
 const curveLeft=echoFromPath(path,{x:-.8,y:0});
 assert.equal(curveLeft.kind,'curve');
 assert.equal(curveLeft.spinSign,-1);
});

test('boost rail accelerates safely, respects maxRailSpeed, and triggers at most once per rail per shot',()=>{
 const t=makeTable([makeBall(0,250,150,0,700)],{rails:[{a:{x:100,y:200},b:{x:400,y:200},kind:'boost'}]});
 const p=new Physics(t,{diagnostics:true});
 p.modifiers={maxRailSpeed:820};
 p.active=true;
 for(let i=0;i<20&&!p.collisionEvents.some(e=>e.type==='ECHO_RAIL');i++)p.step(STEP);
 const hit=p.collisionEvents.find(e=>e.type==='ECHO_RAIL');
 assert.ok(hit);
 assert.equal(hit.railKind,'boost');
 assert.ok(hit.speedAfter>hit.speedBefore,'boost must accelerate ball');
 assert.ok(hit.speedAfter<=820+1e-6,'boost must respect maxRailSpeed');

 // Parallel boost rails cannot produce an infinite ping-pong energy explosion.
 const tunnel=makeTable([makeBall(0,250,200,0,1000)],{
  rails:[
   {a:{x:100,y:240},b:{x:400,y:240},kind:'boost'},
   {a:{x:100,y:160},b:{x:400,y:160},kind:'boost'}
  ]
 });
 const p2=new Physics(tunnel,{diagnostics:true});
 p2.modifiers={maxRailSpeed:1800};
 p2.active=true;
 while(p2.active)p2.step(STEP);
 const railEvents=p2.collisionEvents.filter(e=>e.type==='ECHO_RAIL');
 assert.ok(railEvents.length>=2);
 assert.equal(p2.active,false);
 assert.ok(p2.time<18);
 const speedsAfterFirstTwo=railEvents.slice(2).map(e=>e.speedAfter-e.speedBefore);
 assert.ok(speedsAfterFirstTwo.every(delta=>delta<=1e-6),'subsequent hits on same boost rail must dissipate energy');
});

test('brake, curve, and untyped mirror rail materials behave deterministically without energy gain',()=>{
 const run=(kind,spinSign=0)=>{
  const t=makeTable([makeBall(0,250,150,400,700)],{rails:[{a:{x:100,y:200},b:{x:400,y:200},...(kind?{kind,spinSign}:{})}]});
  const p=new Physics(t,{diagnostics:true});p.active=true;
  for(let i=0;i<20&&!p.collisionEvents.some(e=>e.type==='ECHO_RAIL');i++)p.step(STEP);
  return{event:p.collisionEvents.find(e=>e.type==='ECHO_RAIL'),ball:{...t.balls[0]}};
 };

 const untyped=run(undefined);
 const mirror=run('mirror');
 assert.equal(untyped.event.railKind,'mirror');
 assert.deepEqual(untyped.ball,mirror.ball);
 assert.ok(mirror.event.speedAfter<=mirror.event.speedBefore+1e-6);

 const brake=run('brake');
 assert.equal(brake.event.railKind,'brake');
 assert.ok(brake.event.speedAfter<mirror.event.speedAfter,'brake must damp speed below mirror');
 assert.ok(brake.event.speedAfter<brake.event.speedBefore);

 const curvePos=run('curve',1),curveNeg=run('curve',-1);
 assert.equal(curvePos.event.railKind,'curve');
 assert.ok(curvePos.event.speedAfter<=curvePos.event.speedBefore+1e-6);
 assert.ok(curveNeg.event.speedAfter<=curveNeg.event.speedBefore+1e-6);
 assert.ok(curvePos.ball.vx!==curveNeg.ball.vx,'opposite curve spinSign must deflect opposite ways');
});

test('Physics onCollision emits live collision events without diagnostics mode',()=>{
 const events=[];
 const t=makeTable([makeBall(0,120,200,1400,0),makeBall(1,190,200,0,0)],{
  obstacles:[{x:320,y:200,r:24}],
  rails:[{a:{x:240,y:120},b:{x:240,y:280},kind:'curve',spinSign:1}],
  hole:{x:500,y:200,r:34}
 });
 const p=new Physics(t,{onCollision:e=>events.push(e)});
 p.shoot(1400,0,{x:0,y:0},1);
 for(let i=0;i<600&&p.active;i++)p.step(STEP);
 assert.equal(p.collisionEvents.length,0,'diagnostics array remains empty when diagnostics is false');
 const types=new Set(events.map(e=>e.type));
 assert.ok(types.has('BALL_BALL'));
 assert.ok(types.has('ECHO_RAIL'));
 const railEvent=events.find(e=>e.type==='ECHO_RAIL');
 assert.equal(railEvent.railKind,'curve');
 assert.ok(Number.isFinite(railEvent.position?.x));
 assert.ok(events.some(e=>e.type==='CUSHION'||e.type==='BUMPER'||e.type==='PORTAL_CAPTURE'));

 // Explicit PORTAL_CAPTURE event check
 const portalEvents=[];
 const pt=makeTable([makeBall(0,60,70),makeBall(1,250,150,400,0)],{hole:{x:300,y:150,r:34}});
 const pp=new Physics(pt,{onCollision:e=>portalEvents.push(e)});
 pp.active=true;
 for(let i=0;i<300&&pp.active;i++)pp.step(STEP);
 assert.ok(portalEvents.some(e=>e.type==='PORTAL_CAPTURE'&&e.ballId===1));
});

test('deriveShotResult and Echo Resonance scoring preserve baseline and scale cleanly',()=>{
 assert.equal(echoResonanceMultiplier(0),1);
 assert.equal(echoResonanceMultiplier(1),1.5);
 assert.equal(echoResonanceMultiplier(2),2);
 assert.equal(echoResonanceMultiplier(3),2.5);
 assert.equal(echoResonanceMultiplier(6),4);
 assert.equal(echoResonanceMultiplier(99),4);

 const base=competitivePoints({strokes:2,par:3,streak:1,cushions:1,accuracy:1});
 assert.equal(competitivePoints({strokes:2,par:3,streak:1,cushions:1,accuracy:1,echoRailHits:0}),base);
 assert.equal(competitivePoints({strokes:2,par:3,streak:1,cushions:1,accuracy:1,echoRailHits:2}),base*2);

 const t=makeTable([makeBall(0,250,150,0,700)],{rails:[{a:{x:100,y:200},b:{x:400,y:200},kind:'boost'}]});
 const p=new Physics(t);p.active=true;
 for(let i=0;i<30&&p.active;i++)p.step(STEP);
 const result=deriveShotResult(p);
 assert.equal(result.echoRailHits,1);
 assert.deepEqual(result.echoRailKindsHit,['boost']);
});

test('collisionToneParams and AudioFX synthesize bounded audio and throttle safely',()=>{
 assert.equal(RESONANCE_SCALE.length,8);
 for(const event of [
  {type:'BALL_BALL',relativeNormalSpeed:-1200,speedBefore:[1200,0]},
  {type:'CUSHION',relativeNormalSpeed:-900,speedBefore:900},
  {type:'BUMPER',relativeNormalSpeed:-800,speedBefore:800},
  {type:'PORTAL_CAPTURE',speedBefore:500},
  ...Object.keys(ECHO_RAIL_TYPES).map(railKind=>({type:'ECHO_RAIL',railKind}))
 ]){
  const params=collisionToneParams(event,2);
  assert.ok(params);
  assert.ok(Number.isFinite(params.freq)&&params.freq>=20);
  assert.ok(Number.isFinite(params.dur)&&params.dur>0);
  assert.ok(Number.isFinite(params.gain)&&params.gain>0&&params.gain<1);
 }

 const fx=new AudioFX();
 assert.equal(fx.collision({type:'BALL_BALL',relativeNormalSpeed:-800}),false,'safe no-op without AudioContext');

 let now=1;
 const calls=[];
 fx.ctx={
  get currentTime(){return now},
  destination:{},
  createOscillator(){
   const osc={type:'sine',frequency:{setValueAtTime(){},exponentialRampToValueAtTime(){}},connect(){return this},start(){calls.push('start')},stop(){}};
   return osc;
  },
  createGain(){
   return{gain:{setValueAtTime(){},exponentialRampToValueAtTime(){}},connect(d){return d}};
  }
 };
 assert.equal(fx.collision({type:'ECHO_RAIL',railKind:'boost'},{resonanceCount:1}),true);
 assert.equal(fx.collision({type:'ECHO_RAIL',railKind:'boost'},{resonanceCount:2}),false,'throttled within 32ms');
 now+=0.05;
 assert.equal(fx.collision({type:'ECHO_RAIL',railKind:'boost'},{resonanceCount:2}),true,'plays after throttle window');
 assert.ok(calls.length>=2);
});

test('replay codec encodes and decodes lossless IEEE-754 shots and fails closed on corrupt input',()=>{
 const shots=[
  {holeIndex:0,activePower:null,vx:1234.567890123456,vy:-987.654321098765,contact:{x:.42,y:-.73}},
  {holeIndex:1,activePower:'forge',vx:-412.25,vy:888.125,contact:{x:-1,y:1}}
 ];
 const token=encodeDailyReplay({dayKey:'2026-12-07',shots});
 const decoded=decodeDailyReplay(token);
 assert.equal(decoded.version,1);
 assert.equal(decoded.dayKey,'2026-12-07');
 assert.deepEqual(decoded.shots,shots);

 const parsed=parseReplayHash(`#run=${token}&utm=1`);
 assert.equal(parsed.ok,true);
 assert.deepEqual(parsed.payload,decoded);
 assert.equal(parseReplayHash('#other=1'),null);

 assert.throws(()=>encodeDailyReplay({dayKey:'2026-02-30',shots}),ReplayValidationError);
 assert.throws(()=>encodeDailyReplay({dayKey:'2026-12-07',shots:[]}),ReplayValidationError);
 assert.throws(()=>decodeDailyReplay(''),ReplayValidationError);
 assert.throws(()=>decodeDailyReplay('not*valid!base64'),ReplayValidationError);
 assert.throws(()=>decodeDailyReplay(token.slice(0,-2)),ReplayValidationError);
 assert.throws(()=>decodeDailyReplay('A'.repeat(5000)),ReplayValidationError);
 assert.equal(parseReplayHash('#run=corrupt!').ok,false);
});

test('end-to-end Daily replay verification reproduces 6-hole run, Echo Rails, Rewind, and anti-cheat',()=>{
 const dayKey='2026-12-07';
 const daily=dailyChallengeConfig(new Date(`${dayKey}T12:00:00Z`));
 const shots=[];
 let echoes=[];
 let rewindUsed=false;

 for(let holeIndex=0;holeIndex<6;holeIndex++){
  const seed=(daily.seed+Math.imul(holeIndex+1,2654435761))>>>0;
  const table=generateTable(seed,daily.difficulty,daily.adaptive,daily.width,daily.height,{
   tableStyle:daily.tableStyle,ballSet:'three',traditional:false,initialRails:echoes,fairness:true
  });
  const profile=calibrateShot(table);

  // Inject one intentional miss + rewind on hole 1 to exercise rewind verification.
  if(holeIndex===1&&!rewindUsed){
   shots.push({holeIndex,activePower:'rewind',vx:120,vy:0,contact:{x:0,y:0}});
   rewindUsed=true;
  }

  let won=null,firstWinDeg=-1;
  const contactForHole=holeIndex===0?{x:0,y:-.8}:holeIndex===2?{x:.75,y:0}:holeIndex===3?{x:0,y:.8}:{x:0,y:0};
  const witness=table.fairness?.witness;
  const baseAngle=witness?Math.atan2(witness.shotDirection.y,witness.shotDirection.x):0;
  for(const speedRatio of [.85,1,.7]){
   for(let deg=0;deg<360;deg+=1){
    const angle=baseAngle+(deg%2===0?deg/2:-(deg+1)/2)*Math.PI/180;
    const vx=Math.cos(angle)*profile.maxSpeed*speedRatio,vy=Math.sin(angle)*profile.maxSpeed*speedRatio;
    const cand=structuredClone(table),p=new Physics(cand);
    p.shoot(vx,vy,contactForHole,speedRatio,{maxRailSpeed:profile.maxSpeed});
    for(let s=0;s<3241&&p.active;s++)p.step(STEP);
    const res=deriveShotResult(p);
    if(!res.cuePocketed&&res.objectPocketedIds.length){
     if(firstWinDeg<0)firstWinDeg=deg;
     if(!won||p.cushions<won.cushions||(p.cushions===won.cushions&&p.distanceTravelled<won.dist)){
      won={vx,vy,table:cand,physics:p,res,cushions:p.cushions,dist:p.distanceTravelled};
      if(p.cushions<=1)break;
     }
    }
    if(firstWinDeg>=0&&deg-firstWinDeg>=20)break;
   }
   if(won)break;
  }
  assert.ok(won,`expected deterministic winning shot on daily hole ${holeIndex}`);
  shots.push({holeIndex,activePower:holeIndex===0?'forge':null,vx:won.vx,vy:won.vy,contact:contactForHole});

  if(shouldCreateEchoRail(won.res,{forged:holeIndex===0})){
   const rail=echoFromPath(won.physics.path,contactForHole);
   if(rail){
    won.table.rails.push(rail);
    while(won.table.rails.length>DIFFICULTY[daily.difficulty].rails)won.table.rails.shift();
   }
  }
  echoes=(won.table.rails||[]).map(r=>({...r,life:r.life-1})).filter(r=>r.life>0);
 }

 const token=encodeDailyReplay({dayKey,shots});
 assert.ok(token.length<600,`expected compact token, got ${token.length} chars`);
 const verified=verifyDailyReplay(token);
 assert.equal(verified.valid,true,verified.reason);
 assert.equal(verified.completed,true);
 assert.equal(verified.holes.length,6);
 assert.ok(verified.score>=500);
 assert.equal(verified.totalStrokes,6,'rewind must cancel extra miss stroke');
 assert.ok(verified.holes.every(h=>h.shots.every(s=>s.frames.length>=2)));
 assert.ok(verified.survivingRails.length>=1,'final hole win should leave surviving rails for Echo Relay');
 assert.match(verified.shareCard,new RegExp(`TRI//ECHO · DAILY ${dayKey}`));
 const withUrl=formatShareCard(verified,`https://example.test/#run=${token}`);
 assert.ok(withUrl.includes(`#run=${token}`));

 // Anti-cheat checks: excessive speed & duplicate power consumption must fail verification.
 const tamperedSpeed=structuredClone(decodeDailyReplay(token));
 tamperedSpeed.shots[0].vx=9500;
 assert.equal(verifyDailyReplay(tamperedSpeed).valid,false);
 assert.equal(verifyDailyReplay(tamperedSpeed).reason,'INVALID_SPEED');

 const tamperedPower=structuredClone(decodeDailyReplay(token));
 tamperedPower.shots[3].activePower='forge';
 assert.equal(verifyDailyReplay(tamperedPower).valid,false);
 assert.equal(verifyDailyReplay(tamperedPower).reason,'POWER_UNAVAILABLE');
 assert.equal(verifyDailyReplay({dayKey,shots:shots.slice(0,1)}).completed,false);
});
