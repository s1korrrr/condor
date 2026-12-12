import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {Window} from 'happy-dom';
import {frontendModules} from './helpers/frontend-module.mjs';

const {load}=frontendModules();
const {tooltipPlacement,stepIndex}=load('features/quant-ops/kit/heat-strip.ts');
const {HeatStrip}=load('features/quant-ops/kit/HeatStrip.tsx');

test('tooltip prefers above the cell and stays inside the viewport',()=>{
  const view={width:400,height:600};
  const a=tooltipPlacement({left:200,right:206,top:300,bottom:322},{width:200,height:80},view);
  assert.equal(a.side,'top');assert.equal(a.top,300-8-80);assert.equal(a.left,103);
  const edge=tooltipPlacement({left:0,right:6,top:300,bottom:322},{width:200,height:80},view);
  assert.equal(edge.left,8);
  const right=tooltipPlacement({left:394,right:400,top:300,bottom:322},{width:200,height:80},view);
  assert.equal(right.left,192);
  const low=tooltipPlacement({left:200,right:206,top:20,bottom:42},{width:200,height:80},view);
  assert.equal(low.side,'bottom');assert.equal(low.top,50);
});

test('keyboard navigation moves back in time to the right and clamps',()=>{
  assert.equal(stepIndex('ArrowRight',0,5),1);assert.equal(stepIndex('ArrowRight',4,5),4);
  assert.equal(stepIndex('ArrowLeft',0,5),0);assert.equal(stepIndex('ArrowLeft',3,5),2);
  assert.equal(stepIndex('End',1,5),4);assert.equal(stepIndex('Home',3,5),0);
  assert.equal(stepIndex('PageDown',2,50),12);assert.equal(stepIndex('x',2,5),null);assert.equal(stepIndex('ArrowRight',0,0),null);
});

test('strip renders one cell per entry, newest first, with one tab stop and a text label',()=>{
  const cells=[{key:'0',color:'red',label:'newest'},{key:'1',color:'green',label:'older'},{key:'2',color:'x',empty:true,label:'gap'}];
  const html=renderToStaticMarkup(React.createElement(HeatStrip,{cells,ariaLabel:'API',renderTooltip:()=>null}));
  assert.equal((html.match(/<button /g)||[]).length,3);
  assert.ok(html.indexOf('background:red')<html.indexOf('background:green'));
  assert.equal((html.match(/tabindex="0"/g)||[]).length,1);
  assert.match(html,/aria-label="API\. Newest on the left/);
  assert.match(html,/data-empty/);
});

async function withHeatRoot(run) {
  const browser=new Window();
  globalThis.window=browser;
  globalThis.document=browser.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT=true;
  const {createRoot}=await import('react-dom/client');
  const root=createRoot(document.body.appendChild(document.createElement('main')));
  try {
    await run(root,browser);
  } finally {
    await React.act(()=>root.unmount());
    browser.close();
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  }
}

test('refresh keeps the focused hour, tooltip and tab stop together until the hour leaves',()=>withHeatRoot(async root=>{
  const render=hours=>React.act(()=>root.render(React.createElement(HeatStrip,{
    ariaLabel:'Coverage',cells:hours.map(hour=>({key:hour,label:hour,color:'green'})),renderTooltip:index=>hours[index],
  })));
  await render(['12:00','11:00','10:00']);
  const hour=document.querySelector('[aria-label="11:00"]');
  await React.act(()=>hour.focus());
  await render(['13:00','12:00','11:00']);
  assert.equal(document.activeElement===hour,true);
  assert.equal(document.querySelector('[role=tooltip]').textContent,'11:00');
  assert.equal(document.querySelector('button[tabindex="0"]').getAttribute('aria-label'),'11:00');
  await render(['14:00','13:00','12:00']);
  assert.equal(document.querySelector('[role=tooltip]')===null,true);
  assert.equal(document.querySelector('button[tabindex="0"]').getAttribute('aria-label'),'14:00');
  await render(['13:00','12:00','11:00']);
  assert.equal(document.querySelector('[role=tooltip]')===null,true);
}));

test('missing heat amounts never enter visible, spoken, tooltip or scale output',()=>withHeatRoot(async root=>{
  const {Heatmap}=load('features/quant-ops/primitives.tsx');
  const heat=cell=>React.createElement(Heatmap,{
    rows:['V2'],columns:['BTC','ETH'],metricLabel:'Net',unitLabel:'USDC',
    cells:[{row:'V2',column:'BTC',value:1,state:{kind:'fresh'}},{row:'V2',column:'ETH',...cell}],
  });
  for(const [kind,value] of [['unavailable',1000],['error',1000],['unsupported',1000],['stale',null],['fresh',null],['fresh',NaN]]) {
    const element=heat({value,state:{kind,reason:'No report'}});
    assert.match(renderToStaticMarkup(element),/var\(--q-positive\) 25%/);
    await React.act(()=>root.render(element));
    const missing=document.querySelectorAll('button')[1];
    assert.equal(missing.textContent,'—');
    assert.match(missing.getAttribute('aria-label'),/Net: — .*No report/);
    await React.act(()=>missing.focus());
    assert.match(document.querySelector('[role=tooltip]').textContent,/—.*No report/);
    assert.doesNotMatch(document.body.textContent,/1,?000|NaN/);
    assert.match(document.querySelector('tbody td:last-child').textContent,/—.*No report/);
  }
}));

test('focus, arrows, Escape, tap and blur operate on the named cell and its card',()=>withHeatRoot(async (root,browser)=>{
  const {Heatmap}=load('features/quant-ops/primitives.tsx');
  const props={metricLabel:'Exposure',unitLabel:'USDC',rows:['V2'],columns:['BTC','ETH'],cells:[
    {row:'V2',column:'BTC',value:12},{row:'V2',column:'ETH',value:42,state:{kind:'stale',reason:'Heartbeat missing'}},
  ]};
  const tip=()=>document.querySelector('[role=tooltip]');
  const press=key=>React.act(()=>{ document.activeElement.dispatchEvent(new browser.KeyboardEvent('keydown',{key,bubbles:true})); });
  await React.act(()=>root.render(React.createElement(Heatmap,props)));
  const [first,second]=document.querySelectorAll('button');
  assert.equal(first.getAttribute('aria-label'),'V2 · BTC · Exposure: +12.00 USDC');
  assert.equal(second.getAttribute('aria-label'),'V2 · ETH · Exposure: +42.00 USDC · Stale · Heartbeat missing');
  assert.ok(second.querySelector('[data-shape=stale]'));
  assert.equal(second.style.background,'');
  await React.act(()=>first.focus());
  assert.match(tip().textContent,/V2 · BTC.*Exposure.*\+12.00 USDC/);
  await press('ArrowRight');
  assert.equal(document.activeElement,second);
  assert.match(tip().textContent,/ETH.*42.00 USDC.*Stale · Heartbeat missing/);
  await press('Escape');
  assert.equal(tip(),null);
  await React.act(()=>{ second.dispatchEvent(new browser.PointerEvent('pointerout',{bubbles:true,pointerType:'mouse'})); });
  assert.equal(tip(),null);
  await React.act(()=>second.click());
  assert.ok(tip());
  await React.act(()=>second.blur());
  assert.equal(tip(),null);
  await React.act(()=>{ first.dispatchEvent(new browser.PointerEvent('pointerover',{bubbles:true})); });
  assert.ok(tip());
  await press('Escape');
  assert.equal(tip(),null);
}));
