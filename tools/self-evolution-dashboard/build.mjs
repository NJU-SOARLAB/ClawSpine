import {createHash} from 'node:crypto';
import {build} from 'esbuild';
import {mkdirSync,writeFileSync,readFileSync,existsSync,readdirSync} from 'node:fs';
mkdirSync('dist',{recursive:true});
await build({entryPoints:['src/app.jsx'],bundle:true,minify:true,outfile:'dist/app.js',banner:{js:'/*!\n'+readFileSync('docs/lineage-flow-licenses.txt','utf8').replaceAll('*/','* /')+'\n*/'},define:{'process.env.NODE_ENV':'"production"'},loader:{'.css':'css'}});
writeFileSync('dist/index.html','<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>ClawSpine · Self-Evolution Lab</title><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script src="/app.js" defer></script></body></html>');

if(!existsSync('dist/lineage-reviews.json'))writeFileSync('dist/lineage-reviews.json',JSON.stringify({schema:'navigation.version-review.v1',authored_by:'Codex',entries:JSON.parse(readFileSync('review/lineage-narratives.json','utf8'))}));

const releaseFiles=[...readdirSync('src').filter(name=>/\.(?:mjs|jsx|css)$/.test(name)).map(name=>'src/'+name),'dist/app.js','dist/app.css','dist/index.html'];
const files=Object.fromEntries(releaseFiles.sort().map(file=>[file,createHash('sha256').update(readFileSync(file)).digest('hex')]));
writeFileSync('dist/release.json',JSON.stringify({schema:'dashboard-release.v1',release_id:createHash('sha256').update(JSON.stringify(files)).digest('hex'),files,includes:['UI','display API','projection adapters'],rollback:'Replace this package only; never roll back experiment facts or restart GPUs.'},null,2)+'\n');
