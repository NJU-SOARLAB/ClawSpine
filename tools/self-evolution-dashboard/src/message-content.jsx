import React from 'react';
import {FactTable,parsedFact} from './fact-presentation.jsx';

// A deliberately small, inert Markdown view. HTML is always React text;
// images and local file links never initiate a request from a model response.
function Inline({text=''}) {
  const parts=String(text).split(/(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\([^\s)]+\))/g);
  return parts.map((part,i)=>{
    if(part.startsWith('`')&&part.endsWith('`'))return <code key={i}>{part.slice(1,-1)}</code>;
    if(part.startsWith('**')&&part.endsWith('**'))return <strong key={i}>{part.slice(2,-2)}</strong>;
    const link=part.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
    if(link){const safe=/^https?:\/\//i.test(link[2]);return safe?<a key={i} href={link[2]} target="_blank" rel="noreferrer">{link[1]} ↗</a>:<span key={i} title={link[2]}>{link[1]}</span>;}
    return part;
  });
}
const cells=line=>line.trim().replace(/^\|/,'').replace(/\|$/,'').split(/(?<!\\)\|/).map(x=>x.trim().replaceAll('\\|','|'));
const tableDivider=line=>/\|/.test(line||'')&&cells(line).every(x=>/^:?-{3,}:?$/.test(x));
export default function MessageContent({text=''}) {
  const value=parsedFact(text);
  if(value&&typeof value==='object')return <details className="message-structured"><summary>结构化记录</summary><FactTable value={value}/></details>;
  const lines=String(text).replaceAll('\r\n','\n').split('\n'),blocks=[];
  for(let i=0;i<lines.length;){
    const line=lines[i];
    if(!line.trim()){i++;continue;}
    if(/^\s*```/.test(line)){
      const language=line.trim().slice(3),body=[];i++;
      while(i<lines.length&&!/^\s*```/.test(lines[i]))body.push(lines[i++]);
      if(i<lines.length)i++;
      blocks.push(<details className="message-code" key={i}><summary>{language==='json'?'结构化记录':language?'代码 / '+language:'代码与原始输出'}</summary>{language==='json'&&typeof parsedFact(body.join('\n'))==='object'?<FactTable value={body.join('\n')}/>:<pre><code>{body.join('\n')}</code></pre>}</details>);continue;
    }
    if(line.includes('|')&&tableDivider(lines[i+1])){
      const headers=cells(line),rows=[];i+=2;
      while(i<lines.length&&lines[i].includes('|')&&lines[i].trim())rows.push(cells(lines[i++]));
      blocks.push(<div className="message-table" key={i}><table><thead><tr>{headers.map((x,j)=><th key={j}><Inline text={x}/></th>)}</tr></thead><tbody>{rows.map((row,j)=><tr key={j}>{headers.map((_,k)=><td key={k}><Inline text={row[k]||''}/></td>)}</tr>)}</tbody></table></div>);continue;
    }
    const heading=line.match(/^#{1,6}\s+(.+)$/);
    if(heading){blocks.push(<h4 key={i}><Inline text={heading[1]}/></h4>);i++;continue;}
    const list=line.match(/^\s*(?:([-*+])|(\d+)[.)])\s+(.+)$/);
    if(list){const ordered=Boolean(list[2]),items=[];
      while(i<lines.length){const m=lines[i].match(/^\s*(?:([-*+])|(\d+)[.)])\s+(.+)$/);if(!m||Boolean(m[2])!==ordered)break;items.push(m[3]);i++;}
      const Tag=ordered?'ol':'ul';blocks.push(<Tag key={i}>{items.map((x,j)=><li key={j}><Inline text={x}/></li>)}</Tag>);continue;
    }
    if(/^\s*([-*_])\1{2,}\s*$/.test(line)){blocks.push(<hr key={i++}/>);continue;}
    if(/^>\s?/.test(line)){blocks.push(<blockquote key={i}><Inline text={line.replace(/^>\s?/,'')}/></blockquote>);i++;continue;}
    const paragraph=[line];i++;
    while(i<lines.length&&lines[i].trim()&&!/^\s*(```|#{1,6}\s|>|[-*+]\s|\d+[.)]\s)/.test(lines[i])&&!tableDivider(lines[i+1]))paragraph.push(lines[i++]);
    blocks.push(<p key={i}><Inline text={paragraph.join('\n')}/></p>);
  }
  return <div className="message-content">{blocks}</div>;
}
