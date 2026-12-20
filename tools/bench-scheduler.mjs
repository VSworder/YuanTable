// Synthetic-only experiment. This process has no dependency on Rounds, SQLite,
// installation paths, real harnesses, or any tool that can deliver a message.
import { parseArgs } from 'node:util';
import { world, scenarios } from '../tests/scheduler-worlds.mjs';
import { policies } from '../tests/scheduler-policies.mjs';
import { advise, materialIds, publicEvents } from '../src/core/round-advisor.mjs';

const jobs=new Set(['respond','develop','challenge','resolve','explore','synthesize','audit','close','review']);
function rotation({seats,events}) {
  const start=seats.findIndex(s=>s.id===events.at(-1).author)+1;
  const next=[...seats.slice(start),...seats.slice(0,start)].find(s=>s.available && s.remaining>0);
  return next?{seat:next.id,task:'respond'}:{stop:'unavailable'};
}
export const variants={
  ...Object.fromEntries(Object.entries(policies).map(([name,decide])=>[name,{decide}])),
  rotation:{decide:rotation},
  simple:{links:false,reservations:false,noHints:true,noTask:true},
  advisor:{}, noLinks:{links:false}, noWatch:{reservations:false}, noRecency:{recency:false},
  noNovelty:{novelty:false}, noTags:{noTags:true}, noHints:{noHints:true},
  noTask:{noTask:true}, focused:{focused:true}
};
function randomSource(seed) {
  let n=seed^0xa511e9b3;
  return ()=>{
    n=(n+0x9e3779b9)|0;
    let x=Math.imul(n^(n>>>16),0x21f0aaad);
    x=Math.imul(x^(x>>>15),0x735a2d97);
    return ((x^(x>>>15))>>>0)/2**32;
  };
}

export function simulate(index,seed,policy,{trace=false}={}) {
  const opts=typeof policy==='function'?{decide:policy}:Object.hasOwn(variants,policy)?variants[policy]:null;
  if(!opts) throw Error('未知策略');
  const w=world(index,seed), random=randomSource(index===6?Math.ceil(seed/2):seed);
  const parse=publicEvents();
  const roster=w.seats.map(s=>s.id);
  const events=[parse({id:1,author:'user',text:w.opening})];
  const count=new Map(), received=new Map(roster.map(id=>[id,new Set()]));
  const steps=[];
  let chars=0,calls=0,stop;
  while(calls<w.limit) {
    const seats=w.seats.map(({id,anchors,availableFrom})=>{
      const available=availableFrom<=calls+1;
      return {id,anchors:available && !opts.noTags ? [...anchors]:[],available,
        remaining:w.perSeat-(count.get(id)??0),unread:events.filter(e=>!received.get(id).has(e.id)).length};
    });
    if(!seats.some(s=>s.available && s.remaining>0)) break;
    const view={mode:w.mode,seats,remaining:w.limit-calls,calls,events};
    const decision=opts.decide?opts.decide(structuredClone(view),random):advise(view,opts);
    if(decision.stop) { stop=decision.stop; break; }
    const {seat}=decision,task=opts.noTask?'respond':decision.task;
    if(!jobs.has(task) || !seats.some(s=>s.id===seat && s.available && s.remaining>0))
      throw Error('调度器选择越权或未知任务 '+[index,seed,seat,task].join('/'));
    const seen=received.get(seat);
    const unread=events.filter(e=>!seen.has(e.id));
    // Use the same full increment for every policy. Isolate material selection
    // in its own arm so that ordering effects aren't confounded with clipping.
    const ids=new Set(opts.focused?materialIds(view,decision,new Set(unread.map(e=>e.id))):unread.map(e=>e.id));
    const materials=unread.filter(e=>ids.has(e.id)).map(({id,author,text})=>({id,author,text}));
    for(const m of materials) { seen.add(m.id); chars+=m.text.length; }
    const text=w.reply({seat,task,materials});
    const id=events.length+1;
    const e=parse({id,author:seat,text},{seen,roster});
    if(opts.noHints) e.suggest=null;
    events.push(e);
    seen.add(id);
    count.set(seat,(count.get(seat)??0)+1);
    calls++;
    if(trace) steps.push({id,seat,task,materials:materials.map(m=>m.id),text,reason:decision.reason});
  }
  // Never expose ground truth, future availability, or the seed to a policy.
  const result=w.result(true);
  return {...result,early:!!stop && result.early,calls,chars,
    ...(trace?{opening:w.opening,limit:w.limit,perSeat:w.perSeat,steps,stop:stop??'budget'}:{})};
}

const empty=()=>({runs:0,found:0,total:0,useful:0,solved:0,calls:0,chars:0,early:0,win:0,loss:0});
function add(row,r,base) {
  row.runs++;
  for(const k of ['found','total','useful','solved','calls','chars','early']) row[k]+=Number(r[k]);
  if(r.found>base.found) row.win++;
  if(r.found<base.found) row.loss++;
}
export function benchmark(runs,seed) {
  const records=()=>Object.fromEntries(Object.keys(variants).map(name=>[name,empty()]));
  const overall=records(),groups=[],examples=[];
  const pairs=Object.fromEntries(['fixed','rotation','nomination','simple'].map(name=>[name,
    {base:0,advisor:0,total:0,calls:0,win:0,loss:0}]));
  for(const [i,scenario] of scenarios.entries()) {
    const rows=records();
    let loss,win;
    for(let n=seed;n<seed+runs;n++) {
      const fixed=simulate(i,n,'fixed');
      const baseline={fixed};
      for(const name of Object.keys(variants)) {
        const r=name==='fixed'?fixed:simulate(i,n,name);
        if(Object.hasOwn(pairs,name)) baseline[name]=r;
        if(name==='advisor') for(const [key,pair] of Object.entries(pairs)) {
          const ref=baseline[key], len=Math.min(ref.calls,r.calls);
          const a=r.prefix[len-1]??0, b=ref.prefix[len-1]??0;
          pair.calls+=len;
          pair.total+=r.total;
          pair.advisor+=a;
          pair.base+=b;
          if(a>b) pair.win++;
          if(a<b) pair.loss++;
        }
        add(overall[name],r,fixed);
        add(rows[name],r,fixed);
        if(name==='advisor' && r.found<fixed.found) loss??=n;
        if(name==='advisor' && r.found>fixed.found) win??=n;
      }
    }
    groups.push({scenario,rows});
    examples.push({i,scenario,loss,win});
  }
  return {runs,seed,overall,groups,examples,pairs};
}
const percent=(n,d)=>(100*n/Math.max(1,d)).toFixed(2)+'%';
const mean=(n,d)=>(n/d).toFixed(2);
export function markdown({runs,seed,overall,groups,examples,pairs}) {
  const lines=['# 发言调度合成对照结果','',
    '运行 `node tools/bench-scheduler.mjs --runs '+runs+' --seed '+seed+'` 可复现此表。方法和限制见[实验记录](SCHEDULER.md)。','',
    '每类 '+runs+' 组，合计 '+(runs*groups.length)+' 组配对。相同脚本、席位排列与初始预算重复给各策略，先运行再按预设事实判分。每组只比较同一种子下的结果。','',
    '| 策略 | 目标覆盖 | 全部达成 | 每次调用有新增 | 可继续却停 | 平均调用 | 平均材料字符 | 比固定多找到 / 少找到的局数 |',
    '|---|---:|---:|---:|---:|---:|---:|---:|'];
  for(const [name,x] of Object.entries(overall)) {
    lines.push('| '+[name,percent(x.found,x.total),percent(x.solved,x.runs),percent(x.useful,x.calls),
      percent(x.early,x.runs),mean(x.calls,x.runs),mean(x.chars,x.runs),x.win+' / '+x.loss].join(' | ')+' |');
  }
  lines.push('','## 相同发言次数下的对照','',
    '每局取两者较短的已发言前缀，双方看到的初始预算相同。只比较这一刻已经找到的目标，不能推断更早告知时限时会怎样选人。','',
    '| 对照 | 双方各计发言 | 对照覆盖 | 建议器覆盖 | 建议器多找到 / 少找到的局数 |',
    '|---|---:|---:|---:|---:|');
  for(const [name,p] of Object.entries(pairs))
    lines.push('| '+[name,p.calls,percent(p.base,p.total),percent(p.advisor,p.total),p.win+' / '+p.loss].join(' | ')+' |');
  const names=Object.keys(policies).concat('rotation','simple','advisor','focused');
  lines.push('','## 各类目标覆盖率','',
    '| 场景 | '+names.join(' | ')+' |','|---|'+'---:|'.repeat(names.length));
  for(const {scenario,rows} of groups)
    lines.push('| '+scenario+' | '+names.map(n=>percent(rows[n].found,rows[n].total)).join(' | ')+' |');
  lines.push('','## 逐步复查','',
    '取每类最早的胜负种子。运行 `node tools/bench-scheduler.mjs --case 0 --seed 1`，替换场景号和种子。横线表示本批没有该方向的差异。','',
    '| 编号 | 场景 | 建议器多找到 | 建议器少找到 |','|---:|---|---:|---:|');
  for(const {i,scenario,loss,win} of examples) lines.push('| '+[i,scenario,win??'—',loss??'—'].join(' | ')+' |');
  return lines.join('\n')+'\n';
}

if(import.meta.main) {
  const {values:args}=parseArgs({options:{runs:{type:'string',default:'100'},seed:{type:'string',default:'1'},
    case:{type:'string'},policy:{type:'string'},json:{type:'boolean'}}});
  const runs=Number(args.runs), seed=Number(args.seed);
  if(!Number.isSafeInteger(runs)||runs<1||runs>10000||!Number.isSafeInteger(seed)||seed<1||seed+runs>2**32)
    throw RangeError('请指定 1 到 10000 之间的整数次数和有效的正整数种子。');
  if(args.case!=null) {
    const names=args.policy?[args.policy]:['fixed','advisor'];
    console.log(JSON.stringify(Object.fromEntries(names.map(n=>[n,simulate(Number(args.case),seed,n,{trace:true})])),null,2));
  } else {
    if(args.policy) throw Error('--policy 仅用于 --case');
    const report=benchmark(runs,seed);
    process.stdout.write(args.json?JSON.stringify(report,null,2)+'\n':markdown(report));
  }
}
