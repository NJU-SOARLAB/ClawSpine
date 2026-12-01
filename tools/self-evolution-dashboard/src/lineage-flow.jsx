import React,{memo,useCallback,useEffect,useMemo,useRef,useState} from 'react';
import {ReactFlow,Handle,Position,ViewportPortal,MarkerType} from '@xyflow/react';
import '@xyflow/react/dist/style.css';

const MIN_ZOOM=.005,MAX_ZOOM=3;
const LineageNode=memo(function LineageNode({data}){
 const {node:n,role,selected,path,roleLabel,summary,onSelect}=data;
 return <div role="button" tabIndex={0} data-lineage-node={n.id} data-lineage-selected={String(selected)} data-lineage-role={role} className={'tree-node '+n.kind+' '+role} aria-pressed={selected} title={[n.id,...n.warnings].join(' · ')} onKeyDown={e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();e.stopPropagation();onSelect(n.id);}}}>
  <Handle type="target" position={Position.Left} isConnectable={false}/><Handle type="source" position={Position.Right} isConnectable={false}/>
  <strong>{n.value?.label||n.id}</strong><small>{roleLabel}</small><small>{summary}</small>{path.length>1&&<small>虚线：经 {path.length-1} 个折叠祖先</small>}{n.warnings.length>0&&<small>⚠ {n.warnings.join('；')}</small>}
 </div>;
});
const LineageEdge=memo(function LineageEdge({data:e,markerEnd}){
 const end=e.points.at(-1),color=e.highlight?(e.chain==='official'?'#167347':e.chain==='local'?'#925613':'#6751ab'):'#b4bfcb';
 return <g data-relation-kind={e.kind||'legacy_parent'} data-chain-kind={e.highlight?e.chain:'source'}><title>{e.component?`${e.component} · ${e.kind} · 沿用来源不表示晋级`:'历史父关系'}</title><path d={e.points.map((p,i)=>`${i?'L':'M'} ${p[0]} ${p[1]}`).join(' ')} fill="none" markerEnd={markerEnd} stroke={color} strokeWidth={e.highlight?4:2} strokeDasharray={e.indirect||['verified_extension','explicit_prompt_mutation'].includes(e.kind)?'6 5':undefined}/>{e.kind==='explicit_prompt_mutation'&&<text x={end[0]+8} y={end[1]-12} fill="#453479" fontSize="12">明确提示词修改</text>}{e.indirect&&<text x={end[0]-166} y={end[1]-9} fill="#526786" fontSize="11">経由折叠节点</text>}</g>;
});
const nodeTypes={lineage:LineageNode},edgeTypes={lineage:LineageEdge};

// React Flow owns the only viewport transform. Snapshots update data and measured
// scientific positions, never the viewport. Only explicit navigation (or a new
// run's initial valid graph) requests a center; node clicks simply open details.
export default function LineageFlow({layout,view,roleText,kindLabels,decisionText,onSelect,onInit,onZoom,navigationRequest,runId,initialFitAll=false}){
 const [flow,setFlow]=useState(null),[transform,setTransform]=useState({x:0,y:0,zoom:1});
 const applied=useRef(null),latest=useRef(null);
 const nodes=useMemo(()=>layout.visible.map(n=>({id:n.id,type:'lineage',position:layout.coordinates.get(n.key),width:layout.nodeWidth,height:layout.nodeHeight,measured:{width:layout.nodeWidth,height:layout.nodeHeight},
  handles:[{type:'target',position:Position.Left,x:0,y:layout.nodeHeight/2,width:0,height:0},{type:'source',position:Position.Right,x:layout.nodeWidth,y:layout.nodeHeight/2,width:0,height:0}],
  draggable:false,connectable:false,deletable:false,selectable:false,focusable:false,
  data:{node:n,role:view.roles.get(n.id)||'source',selected:view.selected===n.id,path:layout.paths.get(n.key)||[],roleLabel:roleText[view.roles.get(n.id)]||kindLabels[n.kind],summary:n.value?.modern?`${n.value.trials.length} 条部署 · ${n.value.cohort_ids.at(-1)?.replace(/-[a-f0-9]{32}$/,'')}`:decisionText(n.value?.decision),onSelect}
 })),[layout,view,onSelect,roleText,kindLabels,decisionText]);
 const edges=useMemo(()=>{const ids=new Map(view.forest.nodes.map(n=>[n.key,n.id]));return layout.edges.map(e=>({id:JSON.stringify([ids.get(e.from),ids.get(e.to),e.component||'legacy',e.kind||'parent']),source:ids.get(e.from),target:ids.get(e.to),type:'lineage',markerEnd:{type:MarkerType.ArrowClosed,color:view.highlightEdges.has(`${e.from}:${e.to}`)?(view.chainKind==='official'?'#167347':view.chainKind==='local'?'#925613':'#6751ab'):'#b4bfcb'},selectable:false,deletable:false,focusable:false,data:{...e,highlight:view.highlightEdges.has(`${e.from}:${e.to}`),chain:view.chainKind}}));},[layout,view]);
 latest.current={layout,view};
 const init=useCallback(instance=>{setFlow(instance);onInit(instance);},[onInit]);
 const move=useCallback(next=>{setTransform(next);onZoom(next.zoom);},[onZoom]);
 const click=useCallback((_,node)=>onSelect(node.id),[onSelect]);
 const hasNodes=nodes.length>0;
 useEffect(()=>{
  if(!flow||!hasNodes)return;
  const key=JSON.stringify([runId,navigationRequest]);if(applied.current===key)return;
  const frame=requestAnimationFrame(()=>{
   const {layout,view}=latest.current,n=layout.visible.find(n=>n.id===view.selected),pos=n&&layout.coordinates.get(n.key);
   if(initialFitAll&&applied.current===null)flow.fitView({padding:.12,minZoom:MIN_ZOOM,maxZoom:1});
   else if(pos)flow.setCenter(pos.x+layout.nodeWidth/2,pos.y+layout.nodeHeight/2,{zoom:1});
   else flow.fitView({padding:.12,minZoom:MIN_ZOOM,maxZoom:1});
   applied.current=key;
  });return()=>cancelAnimationFrame(frame);
 },[flow,hasNodes,runId,navigationRequest,initialFitAll]);
 return <div data-lineage-viewport data-viewport-x={transform.x} data-viewport-y={transform.y} data-viewport-zoom={transform.zoom} className="tree-viewport lineage-flow" role="region" aria-label="家族树，拖动或双指滚动平移，捏合缩放" tabIndex={0}>
  <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes} onInit={init} onViewportChange={move} onNodeClick={click}
   minZoom={MIN_ZOOM} maxZoom={MAX_ZOOM} panOnDrag panOnScroll panOnScrollMode="free" zoomOnPinch zoomOnScroll={false} zoomOnDoubleClick={false} preventScrolling
   nodesDraggable={false} nodesConnectable={false} nodesFocusable={false} edgesFocusable={false} edgesReconnectable={false} elementsSelectable={false} selectionOnDrag={false}
   deleteKeyCode={null} selectionKeyCode={null} multiSelectionKeyCode={null} panActivationKeyCode={null} zoomActivationKeyCode={null} autoPanOnNodeFocus={false} autoPanOnNodeDrag={false} autoPanOnConnect={false} paneClickDistance={4} nodeClickDistance={4}>
   <ViewportPortal>{layout.groups.map(g=><div key={g.root} className="tree-root-band" style={{top:g.top,height:g.bottom-g.top,width:layout.width-12}}><span>独立家族 · {g.root}</span></div>)}</ViewportPortal>
  </ReactFlow>
 </div>;
}
