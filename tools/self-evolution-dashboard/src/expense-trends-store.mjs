/** Compact local anchors and bounded query cache. No model, pricing or quota I/O. */
import fs from 'node:fs';
import path from 'node:path';
import {appendExpenseAnchor,buildExpenseTrends} from './expense-trends.mjs';

export class ExpenseTrendStore {
  constructor(file,{maxAnchors=4096,maxQueries=8}={}){
    this.file=file;this.maxAnchors=maxAnchors;this.maxQueries=maxQueries;
    this.cache=new Map();this.snapshot=null;this.accountingRows=[];this.history=[];
    try{
      const saved=JSON.parse(fs.readFileSync(file,'utf8'));
      if(saved.version==='compact-expense-chart-anchors.v1'&&Array.isArray(saved.anchors))this.history=saved.anchors.slice(-maxAnchors);
    }catch(error){if(error.code!=='ENOENT')this.loadIssue='Prior compact chart history unavailable; a new observed baseline is required';}
  }
  update(snapshot,accountingRows=[]){
    if(!snapshot)return;
    const anchors=appendExpenseAnchor(this.history,snapshot,{accountingRows,maxAnchors:this.maxAnchors,bucketMinutes:5});
    const changed=JSON.stringify(anchors)!==JSON.stringify(this.history);
    this.snapshot=snapshot;this.accountingRows=accountingRows;this.cache.clear();
    if(changed){
      this.history=anchors;
      fs.mkdirSync(path.dirname(this.file),{recursive:true});
      const tmp=this.file+'.tmp-'+process.pid;
      fs.writeFileSync(tmp,JSON.stringify({version:'compact-expense-chart-anchors.v1',anchors})+'\n',{mode:0o600});
      fs.renameSync(tmp,this.file);
    }
    return {anchors:this.history.length,written:changed,load_issue:this.loadIssue||null};
  }
  query(options={}){
    if(!this.snapshot)throw new Error('Chart snapshot unavailable');
    const key=JSON.stringify(options);
    if(this.cache.has(key)){const value=this.cache.get(key);this.cache.delete(key);this.cache.set(key,value);return value;}
    const value=buildExpenseTrends(this.snapshot,{...options,accountingRows:this.accountingRows,history:this.history});
    if(this.loadIssue)value.history_load_issue=this.loadIssue;
    this.cache.set(key,value);
    while(this.cache.size>this.maxQueries)this.cache.delete(this.cache.keys().next().value);
    return value;
  }
}
