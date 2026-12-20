// Synthetic two-round probes only. No native histories, real seat IDs, or disk I/O.
import { parseArgs } from 'node:util';
import { publicEvents } from '../src/core/round-advisor.mjs';
import { adviseV1 } from '../tests/scheduler-v1.mjs';
import { adviseNatural } from '../tests/scheduler-natural.mjs';
import { scenarios } from '../tests/scheduler-worlds.mjs';
import { simulate } from './bench-scheduler.mjs';

// Only the simulator sees text. Mirror delivered IDs (not just the newest
// receipt) and pass a projection of already-parsed public events to the policy.
export function metadata(ids, steps) {
  const parse=publicEvents(), receipts=new Map(), latest=new Map();
  const read=new Map(ids.map(id=>[id,new Set()]));
  // A public question was delivered as #1. No user text enters the projection.
  parse({id:1,author:'user',text:''});
  const events=[];
  for (const step of steps) {
    const {author,id,materials}=step;
    const seen=read.get(author);
    if (!seen || author==='user' || step.public===false || step.private || step.withdrawn) continue;
    for (const n of materials??[]) seen.add(n);
    receipts.set(id,new Set(seen));
    const {action,refs,anchors,status,invalid,hasBody,reservation}=parse({id,author,text:step.text},{seen,roster:ids});
    events.push({id,author,public:true,action,refs,anchors,status,invalid,hasBody});
    if (reservation) latest.set(author,reservation);
    seen.add(id);
  }
  return {tableId:'synthetic',roundIndex:1,seats:ids.map(id=>({id})),events,receipts,
    watches:Array.from(latest,([id,tag])=>({id,tag}))};
}

function followup(previous,mode,ids,tag) {
  const parse=publicEvents();
  const events=[parse({id:1,author:'user',text:'继续讨论。'}),
    parse({id:2,author:ids[0],text:'再补一条。\n【议】补充 | '+tag+' | 待讨论'})];
  const seats=ids.map((id,i)=>({id,anchors:[],available:true,remaining:i?2:1,unread:i?2:0}));
  return {tableId:'synthetic',roundIndex:2,previous,mode,events,seats,calls:1,remaining:1};
}

// Count changes, not successes. Ask about the first publicly marked topic
// again, rotating the opening speaker to avoid favoring the original chair.
export function replay(index,seed) {
  let ids,mode;
  const {steps}=simulate(index,seed,view=>{
    ids??=view.seats.map(s=>s.id);
    mode=view.mode;
    const d=adviseV1({...view,seats:view.seats.map(s=>({...s,anchors:[]}))});
    return d.stop?d:{...d,task:'respond'};
  },{trace:true});
  const previous=metadata(ids,steps.map(s=>({...s,author:s.seat})));
  const tag=previous.events.find(e=>!e.invalid && e.anchors.length)?.anchors[0];
  const counts={marked:Number(!!tag),openings:0,changed:0,sourceTag:0,withoutWatches:0,sourceAlone:0};
  if (!tag) return counts;
  for (let i=0;i<ids.length;i++) {
    const order=ids.slice(i).concat(ids.slice(0,i));
    const v=followup(previous,mode,order,tag);
    const plain={...v,previous:{...previous,watches:[]}};
    counts.openings++;
    const base=adviseV1(v).seat, bare=adviseV1(plain).seat;
    counts.changed+=Number(adviseNatural(v).seat!==base);
    counts.sourceTag+=Number(adviseNatural(v,{sourceTag:true}).seat!==base);
    counts.withoutWatches+=Number(adviseNatural(plain).seat!==bare);
    counts.sourceAlone+=Number(adviseNatural(plain,{sourceTag:true}).seat!==bare);
  }
  return counts;
}

const subjects={chat:'寄信',topic:'重派',brainstorm:'潮汐'};
const orders=['CDE','CED','DCE','DEC','ECD','EDC'];
const profiles=['noUse','agreed','reused','mixedTags','challenged','oneWitness','twoWitnesses','competingWatch'];

// E mentioned the subject too. Attribution to C must come from subsequent
// use by other members, not mere mention, novelty, nomination or position.
export function exercise(profile,mode,order) {
  const tag=subjects[mode];
  const rows=[];
  const add=(author,text)=>rows.push({id:rows.length+2,author,text,materials:rows.map(p=>p.id)});
  const untagged=profile==='oneWitness'||profile==='twoWitnesses';
  add('C',untagged?'我有个想法。':'我有个想法。\n【议】提案 | '+tag+' | 待讨论');
  add('E','我也有个想法。\n【议】提案 | '+tag+' | 待讨论');
  if(profile!=='noUse') {
    const action=profile==='agreed'?'支持':'依赖';
    const useTag=profile==='mixedTags'?'综合方案':tag;
    add('A','我接着往下推。\n【议】'+action+' #2 | '+useTag+' | 待讨论');
  }
  if(profile==='challenged') add('B','前提待核实。\n【议】质疑 #2 | '+tag+' | 待核验');
  if(profile==='twoWitnesses') add('B','换个角度用上这个想法。\n【议】依赖 #2 | '+tag+' | 待讨论');
  if(profile==='competingWatch') add('D','还想补充。\n【留题】'+tag+' | 补充');
  const previous=metadata(Array.from('ABCDE'),rows);
  // A speaks first this round. Use a second public post by B to leave
  // precisely the shuffled C,D,E choices open, with nobody quota-blocked.
  const v=followup(previous,mode,Array.from('AB'+order),tag);
  v.events.push(publicEvents()({id:3,author:'B',text:'再补充。\n【议】补充 | '+tag+' | 待讨论'}));
  v.calls++;
  for (const s of v.seats) {
    s.unread=s.id==='B'?0:s.unread+1;
    if (s.id==='B') s.remaining--;
  }
  return {base:adviseV1(v).seat,tagged:adviseNatural(v,{untagged:false}).seat,
    natural:adviseNatural(v).seat,sourceTag:adviseNatural(v,{sourceTag:true}).seat};
}

export function matrix() {
  return profiles.map(profile=>{
    const row={profile,n:0,baseC:0,taggedC:0,naturalC:0,naturalD:0,naturalE:0,sourceC:0,sourceD:0,sourceE:0};
    for(const mode of Object.keys(subjects)) for(const order of orders) {
      const d=exercise(profile,mode,order);
      if (!Object.values(d).every(id=>order.includes(id))) throw Error('Unexpected speaker');
      row.n++;
      row.baseC+=Number(d.base==='C');
      row.taggedC+=Number(d.tagged==='C');
      // Assign each possible holder only after the decision is frozen.
      for(const owner of 'CDE') {
        row['natural'+owner]+=Number(d.natural===owner);
        row['source'+owner]+=Number(d.sourceTag===owner);
      }
    }
    return row;
  });
}

export function run(runs,seed) {
  if (!Number.isSafeInteger(runs) || runs<1 || runs>10000 || !Number.isSafeInteger(seed) ||
      seed<1 || seed+runs>2**32) throw RangeError('请指定有效的运行次数和种子。');
  const coverage=scenarios.map((name,index)=>{
    const row={name,marked:0,openings:0,changed:0,sourceTag:0,withoutWatches:0,sourceAlone:0};
    for (let n=seed;n<seed+runs;n++) {
      const result=replay(index,n);
      for(const k of Object.keys(result)) row[k]+=result[k];
    }
    return row;
  });
  return {runs,seed,coverage,controls:matrix()};
}

if(import.meta.main) {
  const {values}=parseArgs({options:{runs:{type:'string',default:'1000'},
    seed:{type:'string',default:'610080'},json:{type:'boolean'}}});
  const r=run(Number(values.runs),Number(values.seed));
  if(values.json) console.log(JSON.stringify(r,null,2));
  else {
    console.log('旧场景回访，换人次数不代表收益。每类',r.runs,'组，种子',r.seed);
    console.table(r.coverage);
    console.log('控制实验，三席分别持有有效资料时的一次命中数。');
    console.table(r.controls);
  }
}
