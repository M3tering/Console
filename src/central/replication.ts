import { OperationJournal, Owner } from './operations';
import type { Decider, Outcome } from './processor';

/** Synchronize the receiving decider BEFORE it may accept another report. Failed
 * replication stays durable; it is not discarded when the reply was enqueued. */
export class Replication {
  private flushing = new Map<Owner, Promise<void>>();
  constructor(private journal:OperationJournal,private central:Decider,private local:Decider, private centralConnected = () => true) {}
  async observe(owner:Owner,outcome:Outcome):Promise<void> {
    const target=owner==='central'?'local':'central';
    this.journal.rememberReplay(target,outcome);
    if (target === 'central' && !this.centralConnected()) return;
    try {await this.flush(target);} catch {/* durable backlog; the target cannot offer until it catches up */}
  }
  async flush(target:Owner):Promise<void> {
    const active = this.flushing.get(target);
    if (active) await active;
    if (!this.journal.nextReplay(target)) return;
    if (this.flushing.has(target)) return this.flush(target);
    const task = this.drain(target).finally(() => this.flushing.delete(target));
    this.flushing.set(target, task);
    return task;
  }
  private async drain(target:Owner):Promise<void> {
    const decider=target==='central'?this.central:this.local;
    if(!decider.reconcile)throw new Error('Decider does not support reconciliation.');
    let stored: Outcome | undefined;
    while ((stored=this.journal.nextReplay(target))) {
      const operation=this.journal.get(stored.id);if(!operation)throw new Error('Reconciliation event is missing.');
      await decider.reconcile(operation.gateway,operation.event,stored);
      this.journal.replayed(target,stored.id);
    }
  }
  guarded(owner:Owner):Decider {
    const target=owner==='central'?this.central:this.local;
    return {offer:async(gateway,event)=>{
      // A decider must first learn the reports the other side decided; until then it cannot take new ones.
      try{await this.flush(owner);}
      catch(error){throw new Error(`replaying ${this.journal.replayCount(owner)} report(s) decided elsewhere failed: ${error instanceof Error?error.message:String(error)}`);}
      await target.offer(gateway,event);},
      commit:(gateway,id)=>target.commit(gateway,id),outcome:(gateway,id)=>target.outcome(gateway,id),reconcile:target.reconcile?.bind(target)};
  }
}
