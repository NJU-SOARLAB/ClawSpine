import {randomUUID} from 'node:crypto';
const alive=pid=>{try{process.kill(pid,0);return true;}catch(e){return e.code==='EPERM';}};
export class IntegrityChecks{
  constructor(guard,{isAlive=alive}={}){this.g=guard;this.db=guard.db;this.isAlive=isAlive;}
  get(id){const r=this.db.prepare('SELECT * FROM integrity_checks WHERE epoch_id=?').get(id);return r?JSON.parse(r.body):null;}
  save(job){this.db.prepare('INSERT INTO integrity_checks VALUES(?,?,?,?,?) ON CONFLICT(epoch_id) DO UPDATE SET token=excluded.token,owner_pid=excluded.owner_pid,status=excluded.status,body=excluded.body').run(job.epoch_id,job.token,job.owner_pid,job.status,JSON.stringify(job));}
  recover(id,now=Date.now(),inTransaction=false){
    if(!inTransaction){this.db.exec('BEGIN IMMEDIATE');try{const result=this.recover(id,now,true);this.db.exec('COMMIT');return result;}catch(error){this.db.exec('ROLLBACK');throw error;}}
    const job=this.get(id);if(!job||job.status!=='RUNNING'||this.isAlive(job.owner_pid)&&Date.parse(job.lease_until)>now)return job;
    this.db.prepare("UPDATE integrity_probes SET body=json_set(body,'$.status','INTERRUPTED') WHERE json_extract(body,'$.check_token')=? AND json_extract(body,'$.status')='IN_FLIGHT'").run(job.token);
    job.status='INTERRUPTED';job.finished_at=new Date(now).toISOString();this.save(job);
    const e=this.g.epoch(id);e.check_status='INTERRUPTED';e.next_retry_at=job.finished_at;this.g.save(e);this.g.audit(id,'CHECK_INTERRUPTED',{token:job.token,reason:'owner_exited_or_lease_expired'});return job;
  }
  claim(id,reason,now=Date.now()){
    this.db.exec('BEGIN IMMEDIATE');try{
      const previous=this.recover(id,now,true);if(previous?.status==='RUNNING'){this.db.exec('COMMIT');return null;}
      const e=this.g.epoch(id),at=new Date(now).toISOString();
      const job={epoch_id:id,token:randomUUID(),owner_pid:process.pid,status:'RUNNING',reason,started_at:at,calls_at_start:e.successful_calls,lease_until:new Date(now+(this.g.config.scheduler.lease_minutes??20)*60000).toISOString()};
      this.save(job);e.last_attempt_at=at;e.check_status='RUNNING';e.next_retry_at=null;this.g.save(e);this.g.audit(id,'CHECK_STARTED',{token:job.token,reason});this.db.exec('COMMIT');return job;
    }catch(error){this.db.exec('ROLLBACK');throw error;}
  }
  finish(job,complete,now=Date.now()){
    this.db.exec('BEGIN IMMEDIATE');try{
      const current=this.get(job.epoch_id);if(current?.token!==job.token||current.status!=='RUNNING'){this.db.exec('COMMIT');return;}
      const at=new Date(now).toISOString(),e=this.g.epoch(job.epoch_id);job.status=complete?'COMPLETED':'RETRY_PENDING';job.finished_at=at;this.save(job);e.check_status=job.status;
      if(complete){e.last_completed_at=at;e.calls_at_completed=job.calls_at_start;e.calls_at_attempt=job.calls_at_start;e.next_retry_at=null;}
      else e.next_retry_at=new Date(now+this.g.config.scheduler.retry_minutes*60000).toISOString();
      this.g.save(e);this.g.audit(job.epoch_id,'CHECK_'+job.status,{token:job.token,next_retry_at:e.next_retry_at});this.db.exec('COMMIT');
    }catch(error){this.db.exec('ROLLBACK');throw error;}
  }
}
