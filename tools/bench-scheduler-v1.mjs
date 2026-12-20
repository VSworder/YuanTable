// Fully synthetic. No native sessions, DB, user paths, network, or send API.
import { parseArgs } from 'node:util';
import { advise, publicEvents } from '../src/core/round-advisor.mjs';
import { adviseV1, publicWatches } from '../tests/scheduler-v1.mjs';
import { scenarios } from '../tests/scheduler-worlds.mjs';
import { simulate } from './bench-scheduler.mjs';

const policies = {
  v0: v => advise(v),
  simple: v => advise({...v,events:v.events.map(e => ({...e,suggest:null}))},
    {links:false,reservations:false}),
  noHints: v => adviseV1(v,{hints:'off',carry:false}),
  supported: v => adviseV1(v,{carry:false}),
  watchOnly: v => adviseV1(v,{hints:'all'}),
  v1: v => adviseV1(v),
  second: v => adviseV1(v,{second:true}),
};

// No previous round in the original ten worlds. Test the ranking change
// without static role tags, material clipping or simulator-specific task hints.
export function regression(runs, seed) {
  const run = (index, n, name) => simulate(index,n,v => {
    const d=policies[name]({...v,seats:v.seats.map(s=>({...s,anchors:[]}))});
    return d.stop ? d : {...d,task:'respond'};
  });
  const names=['v0','simple','noHints','v1'];
  const rows=Object.fromEntries(names.map(k=>[k,{
    found:0, total:0, calls:0, chars:0, early:0, wins:0, losses:0, solved:0,
  }]));
  for (const i of scenarios.keys()) for (let n=seed;n<seed+runs;n++) {
    const base=run(i,n,'v0');
    for (const k of names) {
      const r=k==='v0' ? base : run(i,n,k);
      const row=rows[k],last=Math.min(r.calls,base.calls)-1;
      for (const field of ['found','total','calls','chars','early','solved']) row[field]+=Number(r[field]);
      row.wins+=Number(r.prefix[last]>base.prefix[last]);
      row.losses+=Number(r.prefix[last]<base.prefix[last]);
    }
  }
  return rows;
}

// Each prefix has three silent seats. C holds the previous watch when one
// exists. The nomination may be absent, agree with C or point to D. Nothing
// tells the policy which seat (if any) actually has a useful answer.
const frames = {
  topic:[
    ['A','先按固定时间重派。','提案'],
    ['B','凭什么只看时间？','质疑 #2'],
    ['A','那就改成等半分钟。','修正 #2'],
    ['B','这个时间有依据吗？','质疑 #4'],
  ],
  chat:[
    ['A','灯塔里的影子能寄信。','补充'],
    ['B','影子会把信寄给谁？','补充'],
  ],
  brainstorm:[
    ['A','白天在渡口摆摊。','提案'],
    ['B','还可以试试水上舞台。','提案'],
  ],
};
const tags={topic:'重派',chat:'寄信',brainstorm:'渡口'};
const arrangements=['CDE','CED','DCE','DEC','ECD','EDC'];
const profiles={
  none:{}, hint:{nominee:'D'}, watch:{watch:true},
  agree:{watch:true,nominee:'C'}, conflict:{watch:true,nominee:'D'},
};

function prefix(mode, order, profile, budget) {
  const tag=tags[mode], {nominee,watch}=profiles[profile];
  const ids=Array.from('AB'+order);
  const tableId='demo',roundIndex=2,parse=publicEvents();
  const events=[parse({id:1,author:'user',text:'请接着讨论。'})];
  const add=(author,text)=>{
    const e=parse({author,text,id:events.length+1},
      {roster:ids,seen:new Set(events.map(e=>e.id))});
    if (e.invalid) throw Error('Invalid synthetic marker');
    events.push(e);
  };
  const rows=frames[mode];
  for (const [i,[author,body,action]] of rows.entries()) {
    const hint=i===rows.length-1 && nominee ? '\n【建议下一席】'+(ids.indexOf(nominee)+1) : '';
    add(author,body+'\n【议】'+action+' | '+tag+' | 待讨论'+hint);
  }
  const seats=ids.map(id=>({id}));
  const previous=publicWatches({tableId,roundIndex:1,seats,posts:watch ?
    [{author:'C',id:2,public:true,text:'下次再看。\n【留题】'+tag+' | 可能有补充'}] : []});
  function view() {
    const calls=events.length-1;
    return {tableId,roundIndex,previous,mode,events,calls,remaining:budget+rows.length-calls,
      seats:ids.map(id=>({id,available:true,anchors:[],
        remaining:3-events.filter(e=>e.author===id).length,
        unread:events.length-(events.findLast(e=>e.author===id)?.id??0)}))};
  }
  return {view,miss:(id,marked)=>add(id,'我还缺资料。'+(marked?'\n【议】补充 | '+tag+' | 缺实证':''))};
}

// Enumerate the all-miss path once. For any possible owner, stop upon
// reaching them. All observed events before that point are identical.
// This avoids letting the policy read the owner, even inadvertently.
export function probe(policy, mode, order, profile, budget=2, marked=true) {
  const trial=prefix(mode,order,profile,budget),asked=[];
  for (let n=0;n<budget;n++) {
    const view=trial.view();
    const d=policies[policy](view);
    if (d.stop) break;
    if (!view.seats.some(s=>s.id===d.seat && s.available && s.unread && s.remaining>0))
      throw Error('Illegal candidate');
    asked.push(d.seat);
    trial.miss(d.seat,marked);
  }
  return asked;
}

export function matrix(modes=Object.keys(frames)) {
  const rows=[];
  for (const profile of Object.keys(profiles)) for (const policy of Object.keys(policies)) {
    const row={profile,policy,n:0};
    for (const mode of modes) for (const order of arrangements) {
      row.n++;
      const one=probe(policy,mode,order,profile,1);
      const two=probe(policy,mode,order,profile,2);
      const plain=probe(policy,mode,order,profile,2,false);
      for (const [name,path] of Object.entries({one,two,plain})) {
        for (const owner of 'CDE') {
          const key=name+owner;
          row[key]=(row[key]??0)+Number(path.includes(owner));
        }
      }
    }
    rows.push(row);
  }
  return rows;
}

// D has spoken, so a recommendation can point at a real delivery from D.
// Swap who spoke first. Either original speaker might hold the follow-up.
export function referenceCheck() {
  const rows=[];
  for (const type of ['unlinked','unseen','linked']) {
    for (const policy of ['v0','noHints','v1']) {
      const picks=[];
      for (const authors of [['C','D'],['D','C']]) {
        const ids=['C','D','B'], parse=publicEvents();
        const events=[parse({id:1,author:'user',text:'还需要谁补充？'})];
        for (const author of authors)
          events.push(parse({id:events.length+1,author,text:'暂列一个方案。'}));
        const target=authors.indexOf('D')+2;
        const ref=type==='unlinked'?'':' #'+target;
        const text='请再补充。\n【议】补充'+ref+' | 方案 | 待讨论\n【建议下一席】2';
        const seen=new Set([1,2,3]);
        if (type==='unseen') seen.delete(target);
        events.push(parse({id:4,author:'B',text},{roster:ids,seen}));
        const seats=ids.map(id=>({id,available:true,remaining:1,anchors:[],
          unread:id==='B' ? 3-seen.size : 4-events.findLast(e=>e.author===id).id}));
        const d=policies[policy]({mode:'chat',calls:3,remaining:1,events,seats});
        if (!authors.includes(d.seat)) throw Error('Unexpected follow-up');
        picks.push(d.seat);
      }
      rows.push({type,policy,ifC:picks.filter(x=>x==='C').length,
        ifD:picks.filter(x=>x==='D').length});
    }
  }
  return rows;
}

export function run(runs,seed) {
  if (!Number.isSafeInteger(runs) || runs<1 || runs>10000 || !Number.isSafeInteger(seed) ||
      seed<1 || seed+runs>2**32) throw RangeError('请指定有效的运行次数和种子。');
  return {runs,seed,regression:regression(runs,seed),probes:matrix(),references:referenceCheck()};
}

if (import.meta.main) {
  const {values}=parseArgs({options:{runs:{type:'string',default:'1000'},
    seed:{type:'string',default:'610080'},json:{type:'boolean'}}});
  const result=run(Number(values.runs),Number(values.seed));
  if (values.json) console.log(JSON.stringify(result,null,2));
  else {
    console.log('单轮回归，每类',result.runs,'组，起始种子',result.seed);
    console.table(result.regression);
    console.log('命中次数。one 为一次机会，two 为两次且首位候选缺证有标记，plain 为两次且缺证无标记。');
    console.table(result.probes);
    console.log('成员指向 D，C 或 D 有用时两种发言顺序下的命中次数。');
    console.table(result.references);
  }
}
