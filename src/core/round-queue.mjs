import {seatLock} from './round-executions.mjs';
import {digest,identity} from './session-wire.mjs';
import {check,CommandError} from './errors.mjs';

// A lane belongs to one native session, not a table, transcript segment or
// workspace. A grant is synchronous when free, and covers exactly one turn.
// Never hold a second lane while waiting for the first one's reply.
export class TurnQueue {
  #lanes=new Map();
  owner(item) {return this.#lanes.get(seatLock(item))?.owner;}
  acquire(desk,run,item,pin,id,kind,chatIds) {
    const key=seatLock(item),seat=identity(item);
    const entry={desk,run,item,pin,key};
    const lane=this.#lanes.get(key);
    if(!lane) {
      this.#lanes.set(key,{owner:entry,line:[]});
      run.claim=entry;
      return;
    }
    // An explicitly addressed execution chat can wait for this very desk's
    // task. Ordinary task dispatches still may not duplicate a seat.
    check(run.side && run.review?.targeted ||
      lane.owner.desk!==desk && !lane.line.some(w=>w.desk===desk),'该席正在执行或排队。');
    check(seat===identity(lane.owner.item) && item.file===lane.owner.item.file,
      '原会话的来源或分段已变化，请重新核对。');
    // Persist only an interruption marker. A failed write must not leave a
    // waiter in the lane that nobody can resume, abort or release.
    run.waiting={id,key:seat,label:desk.table.names[seat],kind,chatIds,batchId:run.review?.batchId};
    (desk.table.queuedTurns??=[]).push(id);
    desk.canPause=false;
    desk.write(desk.table);
    const signal=run.controller.signal;
    const {promise,resolve,reject}=Promise.withResolvers();
    const cancel=()=>{
      const i=lane.line.indexOf(entry);
      if(i<0) return;
      lane.line.splice(i,1);
      reject(new CommandError('SESSION','已取消排队。'));
      this.#positions(lane);
    };
    entry.done=(err)=>{
      signal.removeEventListener('abort',cancel);
      if(err) reject(err);
      else {run.claim=entry;resolve();}
    };
    lane.line.push(entry);
    signal.addEventListener('abort',cancel,{once:true});
    this.#positions(lane);
    return promise;
  }
  #positions(lane) {
    for(const [index,w] of lane.line.entries()) {
      const row=w.run.waiting;
      row.position=index+1;
      w.run.phase=row.label+' 在「'+lane.owner.desk.table.title+'」忙碌，排队第 '+row.position+' 位，尚未投递、未扣次。';
      if(!w.desk.closed) w.desk.notify();
    }
  }
  // Only an unambiguous, saved receipt may move another live grant across a
  // change in the transcript. No messages or capabilities cross desks here.
  release(run,next) {
    const holder=run.claim;
    if(!holder) return;
    delete run.claim;
    const lane=this.#lanes.get(holder.key);
    check(lane?.owner===holder,'原会话占用已变化。');
    if(!next || !lane.line.length) {
      this.#lanes.delete(holder.key);
      for(const entry of lane.line) entry.done(new CommandError('SESSION',
        '前一席的回执或权限仍需核对。排队已停止。'));
      return;
    }
    const front=lane.line.shift();
    lane.owner=front;
    front.pin=next;
    front.done();
    this.#positions(lane);
  }
  // While a native turn is in progress we can show its verified pre-turn
  // scope. A different segment may share the lock but never this authority.
  sharedPin(desk,item,allowLocal=false) {
    const owner=this.owner(item);
    if(!owner) return;
    check(allowLocal || owner.desk!==desk,'该席正在执行或排队。');
    check(owner.pin && !owner.run.controller.signal.aborted && !owner.run.recover,
      '该原会话在另一张桌有待核对的发言。');
    check(identity(item)===identity(owner.item) && item.file===owner.item.file,
      '该原会话在另一张桌使用其他分段，请重新核对。');
    return owner.pin;
  }
  advance(desk,ticket,reply,reuse=false) {
    const {item,pin}=ticket,key=identity(item);
    const followers=[];
    for(const d of desk.manager.desks.values()) {
      for(const run of d.runs) {
        if(d===desk && (!run.side || !run.waiting)) continue;
        const pins=run.review?.pins;
        if(pins?.[key] && digest(pins[key])===digest(pin)) {
          followers.push(pins);
          const coord=run.review?.plan?.work?.coord,grant=d.coordinator?.grant;
          if(run.waiting && coord && grant?.id===coord.run && digest(grant.pins[key])===digest(pin))
            followers.push(grant.pins);
        }
      }
    }
    if(!followers.length && !reuse) return pin;
    // Simulated executors may lack seal(). They cannot vouch for a changed
    // baseline: the actual pin still has to match when the waiter takes over.
    if(!desk.wire.seal) return reuse?desk.wire.pin(item):pin;
    const next=desk.wire.seal(ticket,reply);
    check(digest(desk.scope(item,pin))===digest(desk.scope(item,next)),
      '原会话投递方式或权限已变化，请重新核对。');
    for(const pins of followers) pins[key]=next;
    return next;
  }
}
