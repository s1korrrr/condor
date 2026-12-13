import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createRequire} from 'node:module';
import {frontendModules} from './helpers/frontend-module.mjs';
const {QueryClient,QueryClientProvider}=createRequire(import.meta.url)('@tanstack/react-query');
const {load}=frontendModules({'./StrategyChartsSlot':{StrategyChartsSlot:()=>null},'react-router-dom':{Link:({to,children,...rest})=>React.createElement('a',{href:to,...rest},children),useSearchParams:()=>[new URLSearchParams()],useLocation:()=>({hash:''})},'@/hooks/useServer':{useServer:()=>({server:'native'})}});
const {RosterObservation,BotsRoster,BotPerformanceFrame,BotPnlCell}=load('components/bots/BotsRoster.tsx');
const {botSourceFreshness,quoteUnavailableReason,historyComparison}=load('features/bots/bot-net.ts');
const now=Date.parse('2026-09-15T10:00:00Z');
function snapshot(){return {runtime_status:{bot_name:'rsi_modular_v2',updated_at:new Date(now-1000).toISOString(),controllers:[{controller_id:'eth',pair:'ETH-USDC',price_quote:2500,state:'HOLDING',custom_info:{episode:{enabled:true,base:'0.04',cost:'99',cost_known:true},trailing_policy:{floor:2490,peak:2520}}},{controller_id:'btc',pair:'BTC-USDC',price_quote:70000,state:'FLAT',custom_info:{}}],positions_held:[],active_executors:[],active_orders:[],active_orders_status:{complete:true}},monitoring:{bot_name:'rsi_modular_v2',stale_threshold_seconds:30}};}
test('quant roster keeps every pair in page flow including a mixed FLAT/HOLDING bot',()=>{
 const html=renderToStaticMarkup(React.createElement(RosterObservation,{payload:snapshot(),bot:'rsi_modular_v2',now}));
 assert.match(html,/ETH-USDC/);
 assert.match(html,/BTC-USDC/);
 assert.match(html,/MIXED: 1 holding \/ 1 flat|MIXED: 1 flat \/ 1 holding/);
 assert.doesNotMatch(html,/position inspector|bot-desk__rail/);
 assert.doesNotMatch(html,/<svg width="88"/);
 assert.match(html,/Performance history requires a timestamped/);
});
test('a dated last-known breach stays visible outside the current risk gauge',()=>{
 const bot='rsi_modular_v2';
 const old=new Date(now-7*86400000).toISOString();
 const rail={name:'max_daily_loss_quote',state:'breached',limit:'50',used:'11.87',unit:'USDC',utilization:0.237,observed_at:old,utc_day:Math.floor(Date.parse(old)/86400000)};
 const summary={schema_version:'rsibot.quant_ops.v1',execution_authorized:false,generated_at:new Date(now).toISOString(),scope:{bot_key:bot,execution_mode:'live'},
  data:{bot_id:bot,heartbeat:old,last_known:{observed_at:old,risk_rails:{rails:[rail],tightest:rail}}}};
 const html=renderToStaticMarkup(React.createElement(RosterObservation,{payload:snapshot(),bot,now,summary}));
 assert.match(html,/Last known · max daily loss quote · breached · 11.87 \/ 50 USDC · 2026-09-08 UTC/);
 assert.doesNotMatch(html,/23.7% of 50/);
});

test('wrong owner withholds amounts instead of borrowing another bot',()=>{
 const html=renderToStaticMarkup(React.createElement(RosterObservation,{payload:snapshot(),bot:'ok_rsi',now}));
 assert.match(html,/does not match/);
 assert.doesNotMatch(html,/99 USDC|ETH-USDC/);
});
test('partial multi-pair report renders unavailable position count rather than a flat bot',()=>{
 const payload=snapshot();
 payload.runtime_status.controllers=['BTC-USDC','BNB-USDC'].map(pair=>({controller_id:'meridian',pair,pair_projection_source:'native_owner_symbols',observation_status:'unavailable',price_quote:null,custom_info:{}}));
 const html=renderToStaticMarkup(React.createElement(RosterObservation,{payload,bot:'rsi_modular_v2',now}));
 assert.match(html,/Open pair count unavailable/);
 assert.doesNotMatch(html,/0 open pairs/);
 assert.match(html,/BTC-USDC/);
 assert.match(html,/BNB-USDC/);
});

test('current controller conditions are never rendered as recorded decisions',()=>{
 const html=renderToStaticMarkup(React.createElement(RosterObservation,{payload:snapshot(),bot:'rsi_modular_v2',now,events:{schema_version:'rsibot.quant_ops.v1',execution_authorized:false,generated_at:new Date(now).toISOString(),scope:{bot_key:'rsi_modular_v2',execution_mode:'live'},data:{bot_id:'rsi_modular_v2',current_conditions:[{pair:'FAKE-USD',action:'SYNTHETIC_STATUS'}]}}}));
 assert.match(html,/No identity-validated recorded decision journal is available/);
 assert.doesNotMatch(html,/FAKE-USD|SYNTHETIC_STATUS/);
});
test('bots page filters, New Bot draft control and fleet panels stay in flow; money PnL tiles belong to Capital',()=>{
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 const html=renderToStaticMarkup(React.createElement(QueryClientProvider,{client},React.createElement(BotsRoster,{renderControls:()=>null,renderLogs:()=>null})));
 for(const id of ['B06','B07','B08','B24','B25','B29','B-fleet-tiles']) assert.match(html,new RegExp(`data-panel-id="${id}"`));
 for(const id of ['B02','B04','B23']) assert.doesNotMatch(html,new RegExp(`data-panel-id="${id}"`),'PnL headline and comparison tiles are Capital content');
 assert.match(html,/\+ New Bot/);
 assert.equal(html.match(/class="q-truth" role="status"/g)?.length,1);
 assert.match(html,/<\/header><section class="q-truth"[^>]*>[\s\S]*?Loading/);
 assert.doesNotMatch(html,/0 of 0 owners current/);
});

test('a current heartbeat cannot admit a Meridian owner with unverified scope',()=>{
 const {projectQuantBotSummary}=load('features/bots/quant-roster.ts');
 const {FleetOverview}=load('components/bots/BotsRoster.tsx');
 const payload=JSON.parse(readFileSync(new URL('../../tests/fixtures/fleet_summary/quant_summary_meridian_v3_unverified.json',import.meta.url)));
 const clock=Date.parse(payload.generated_at)+1000;
 const quant=projectQuantBotSummary(payload,'meridian_v3',clock);
 assert.deepEqual([payload.coverage.ready,payload.coverage.reasons,quant.freshness,quant.admitted],[0,['SOURCE_SCOPE_UNVERIFIED'],'current',false]);
 const input={bot:'meridian_v3',name:'Meridian',status:'running',statusAtMs:clock,statusThresholdSeconds:30,quant,
  view:{observedAt:quant.observedAt,stale:false,activeExecutorCount:3,orders:[{},{}],ordersStatus:{complete:true}},health:null};
 const html=renderToStaticMarkup(React.createElement(FleetOverview,{inputs:[input],now:clock}));
 const bar=html.split('</section>')[0];
 assert.match(bar,/0 of 1 owners current/);
 assert.doesNotMatch(bar,/Fresh/);
 for(const id of ['B26','B27','B01-heartbeat']) {
  const tile=html.split(`data-panel-id="${id}"`)[1]?.split('</article>')[0];
  assert.match(tile,/Unavailable/);
  assert.doesNotMatch(tile,/Fresh|>[23]</);
 }
});

test('an expired native lifecycle cannot keep the truth bar Fresh',()=>{
 const {expireNativeBotPage}=load('lib/bot-monitoring.ts');
 const {fleetInput}=load('components/bots/fleet-input.ts');
 const {FleetOverview}=load('components/bots/BotsRoster.tsx');
 const observedAt=new Date(now).toISOString();
 const reads={view:{observedAt,stale:false},quant:{observedAt,admitted:true,freshness:'current',executionMode:'live',cycleCounts:{}}};
 const page=expireNativeBotPage({bots:[{bot_name:'alpha',status:'running',status_received_at:now/1000-30,status_stale_after_seconds:30}],controllers:[]},true,now);
 assert.equal(page.bots[0].status,'stale');
 const html=renderToStaticMarkup(React.createElement(FleetOverview,{inputs:[fleetInput('alpha',reads,page)],now}));
 assert.match(html.split('</section>')[0],/0 of 1 owners current/);
 assert.match(html,/No verified lifecycle/);
});

test('native status 42 does not throw in the owner or performance table',()=>{
 const client=new QueryClient();
 client.setQueryData(['native-command-desk-sources'],[{bot:'alpha',server:'native'}]);
 const page={bots:[{bot_name:'alpha',status:42}],controllers:[]};
 const html=renderToStaticMarkup(React.createElement(QueryClientProvider,{client},React.createElement(BotsRoster,{page,renderLogs:()=>null})));
 assert.match(html,/Lifecycle unavailable/);
 assert.doesNotMatch(html,/>42</);
 client.clear();
});

test('the actual fills query includes the lane members even without a filter',()=>{
 const {FleetFillsPanel}=load('components/bots/FleetFillsPanel.tsx');
 for(const bots of [['alpha'],['beta'],[]]) {
  const client=new QueryClient();
  renderToStaticMarkup(React.createElement(QueryClientProvider,{client},React.createElement(FleetFillsPanel,{server:'native',bots})));
  const query=client.getQueryCache().getAll()[0];
  assert.deepEqual(query.queryKey[4],bots);
  if(!bots.length) assert.equal(query.options.enabled,false);
  client.clear();
 }
});

test('fully covered records retain their value without claiming freshness',()=>{
 const {FleetOverview}=load('components/bots/BotsRoster.tsx');
 const observedAt=new Date(now).toISOString();
 const input={bot:'alpha',name:'Alpha',status:'running',health:null,fillTotals:{count:17},view:{observedAt,stale:false},
  quant:{observedAt,freshness:'current',admitted:true,executionMode:'live',cycleCounts:{}}};
 const html=renderToStaticMarkup(React.createElement(FleetOverview,{inputs:[input],now}));
 const recorded=html.split('>Recorded</h2>')[1];
 assert.match(recorded,/Trades.*17/);
 assert.doesNotMatch(recorded,/Fresh/);
});

test('one owner bar precedes the Now and Recorded shelves with visible order coverage',()=>{
 const {FleetOverview}=load('components/bots/BotsRoster.tsx');
 const observedAt=new Date(now-1000).toISOString();
 const inputs=['first','second','third'].map((name,index)=>({bot:name,name,status:'running',statusAtMs:now,statusThresholdSeconds:30,health:null,cycles:null,execution:null,
  view:index===2?null:{observedAt,stale:index===1,orders:[{}],ordersStatus:{complete:true},activeExecutorCount:0},
  summary:{paper:false,lane_at_ms:now},quant:index===2?null:{observedAt,freshness:'current',admitted:true,executionMode:'live',cycleCounts:{}},fillTotals:{count:5}}));
 const html=renderToStaticMarkup(React.createElement(FleetOverview,{inputs,now}));
 assert.equal(html.match(/class="q-truth" role="status"/g)?.length,1);
 const bar=html.split('</section>')[0];
 assert.match(bar,/Stale · 1 of 3 owners current/);
 assert.match(bar,/first[\s\S]*?Fresh[\s\S]*?second[\s\S]*?Stale[\s\S]*?third[\s\S]*?Sampling/);
 assert.match(html,/>Now<\/h2>[\s\S]*?Working orders[\s\S]*?Partial · 1 of 3 owners[\s\S]*?>Recorded<\/h2>[\s\S]*?Trades/);
});

test('local New Bot draft cannot authorize execution',()=>{
 const {BotDraftWizard}=load('components/bots/BotDraftWizard.tsx');
 const html=renderToStaticMarkup(React.createElement(BotDraftWizard,{bots:['rsi_modular_v2'],onClose:()=>{}}));
 assert.match(html,/rsi_modular_v2/);
 assert.match(html,/execution_authorized is false/);
 assert.doesNotMatch(html,/ok_rsi/);
});


test('missing or stale lifecycle page never becomes zero active bots',()=>{
 for(const page of [undefined,{bots:[{bot_name:'rsi_modular_v2',status:'stale'}],controllers:[]}]) {
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
  client.setQueryData(['native-command-desk-sources'],[{bot:'rsi_modular_v2',server:'native'}]);
  client.setQueryData(['fleet-summary','native','full'],{generated_at_ms:Date.now(),bots:[{bot:'rsi_modular_v2',paper:false,lane_at_ms:Date.now(),status:null,pnl_day:null}]});
  const html=renderToStaticMarkup(React.createElement(QueryClientProvider,{client},React.createElement(BotsRoster,{page,renderControls:()=>null,renderLogs:()=>null})));
  const card=html.match(/<article[^>]*data-panel-id="B01"[\s\S]*?<\/article>/)?.[0];
  assert.match(card,/Unavailable · No verified lifecycle/);
  assert.doesNotMatch(card,/0 (verified )?\/ 1/,'no zero when no lifecycle is verified');
  assert.match(html,/<section[^>]*data-panel-id="B40"[^>]*data-state="collecting"/,'the all-bots fills feed is part of the fleet composite and reads its own source');
  assert.match(html,/id="fleet-fills"/);
  client.clear();
 }
});

test('before owner reads arrive the card, totals and fills agree on lane',()=>{
 for(const paper of [undefined,true]) {
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
  client.setQueryData(['native-command-desk-sources'],[{bot:'alpha',server:'native'}]);
  if(paper) client.setQueryData(['fleet-summary','native','full'],{generated_at_ms:now,bots:[{bot:'alpha',paper,status:null,pnl_day:null}]});
  const html=renderToStaticMarkup(React.createElement(QueryClientProvider,{client},React.createElement(BotsRoster,{renderLogs:()=>null})));
  assert.doesNotMatch(html,/>LIVE<|data-panel-id="B01"|data-panel-id="B40"/);
  assert.match(html,paper?/Paper bots.*>PAPER<.*data-panel-id="B40-paper"/:/>lane unknown</i);
  client.clear();
 }
});

test('an old cycle response leaves the pending tile unavailable despite fresh owner clocks',()=>{
 const {FleetOverview}=load('components/bots/BotsRoster.tsx');
 const observedAt=new Date(now).toISOString();
 const input={bot:'alpha',name:'Alpha',status:'running',health:null,view:{observedAt,stale:false},
  quant:{observedAt,freshness:'current',admitted:true,executionMode:'live',cycleCounts:{}},
  cycles:{generatedAt:new Date(now-86400000).toISOString(),counts:{entry_pending:3},cycles:[]}};
 const html=renderToStaticMarkup(React.createElement(FleetOverview,{inputs:[input],now}));
 const tile=html.match(/<article[^>]*data-panel-id="B03-entries"[\s\S]*?<\/article>/)?.[0];
 assert.match(tile,/Entries pending.*Unavailable/);
 assert.doesNotMatch(tile,/Fresh|>3</);
});

test('per-bot lifecycle controls supplied by the guarded caller reach the owner card',()=>{
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 client.setQueryData(['native-command-desk-sources'],[{bot:'rsi_modular_v2',server:'native'}]);
 const html=renderToStaticMarkup(React.createElement(QueryClientProvider,{client},React.createElement(BotsRoster,{
  page:{bots:[{bot_name:'rsi_modular_v2',status:'stale'}],controllers:[]},
  renderControls:()=>React.createElement('span',null,'guarded lifecycle controls'),renderLogs:()=>null,
 })));
 assert.match(html,/guarded lifecycle controls/);
 client.clear();
});

test('fresh quant data cannot make unavailable lifecycle or performance look fresh',()=>{
 const base={status:'running',statusAtMs:Date.now(),statusThresholdSeconds:30,controller:{reason:null,total:12,observedAt:now},quant:{freshness:'current'}};
 assert.equal(botSourceFreshness({...base,statusAtMs:null}).lifecycle,false);
 assert.deepEqual(botSourceFreshness(base),{lifecycle:true,performance:true,quant:true});
 assert.deepEqual(botSourceFreshness({...base,status:'stale'}),{lifecycle:false,performance:true,quant:true});
 assert.deepEqual(botSourceFreshness({...base,controller:{reason:'expired',total:null,observedAt:null}}),{lifecycle:true,performance:false,quant:true});
 assert.deepEqual(botSourceFreshness({...base,controller:{reason:'No current controllers reported.',total:null,observedAt:now}}),{lifecycle:true,performance:true,quant:true});
 assert.deepEqual(botSourceFreshness({...base,quant:null}),{lifecycle:true,performance:true,quant:false});
});

test('bot performance frame distinguishes current paper reporting from verified live lifecycle',()=>{
 const live=bot=>({bot,status:'running',statusAtMs:Date.now(),statusThresholdSeconds:30,controller:{reason:null,observedAt:now,total:12},quant:{freshness:'current',admitted:true,executionMode:'live',observedAt:new Date().toISOString()}});
 // The actual native_paper_reporting adapter has reporting_only status, no native performance timestamp or controller rows.
 const paper=bot=>({bot,status:'reporting_only',view:{stale:false},controller:{reason:'Waiting for the paper runtime observation.',observedAt:null,total:null,simulated:true},quant:{freshness:'current',admitted:true,executionMode:'paper'}});
 const fleet=[live('ok_rsi'),live('rsi_modular_v2'),live('meridian_v3'),paper('meridian_v4_paper'),paper('meridian_v4_d2h_paper')];
 const render=rows=>renderToStaticMarkup(React.createElement(BotPerformanceFrame,{fleet:rows,scopedCount:5},React.createElement('p',null,'Observed performance')));
 const current=render(fleet);
 assert.match(current,/<section[^>]*data-panel-id="B29"[^>]*data-state="incomplete"/);
 assert.match(current,/paper reporting/);
 assert.match(current,/paper native controller performance and lifecycle unverified/);
 assert.match(current,/paper native controller performance/);
 assert.match(renderToStaticMarkup(React.createElement(BotPnlCell,{reads:fleet[4]})),/Paper PnL unavailable/);
 assert.match(renderToStaticMarkup(React.createElement(BotPnlCell,{reads:{...fleet[4],controller:{reason:null,observedAt:now,total:11,quote:'USDT',simulated:true}}})),/11.*USDT.*paper \(simulated\)/);
 assert.match(render([fleet[0],{...fleet[1],status:'stale'},...fleet.slice(2)]),/<section[^>]*data-panel-id="B29"[^>]*data-state="stale"/);
 assert.match(render([...fleet.slice(0,4),{...fleet[4],quant:{freshness:'stale'}}]),/<section[^>]*data-panel-id="B29"[^>]*data-state="stale"/);
 assert.match(render([...fleet.slice(0,4),{...fleet[4],view:{stale:true}}]),/<section[^>]*data-panel-id="B29"[^>]*data-state="stale"/);
 assert.match(render([...fleet.slice(0,4),{...fleet[4],quant:{freshness:'current',admitted:false,executionMode:'paper'}}]),/<section[^>]*data-panel-id="B29"[^>]*data-state="stale"/);
 assert.match(render([...fleet.slice(0,4),{...fleet[4],status:'running'}]),/<section[^>]*data-panel-id="B29"[^>]*data-state="stale"/,'paper cannot acquire verified lifecycle from a live status');
 const bothStale=render([{...fleet[0],status:'stale'},...fleet.slice(1,4),{...fleet[4],quant:{freshness:'stale'}}]);
 assert.match(bothStale,/Live lifecycle, performance, or quant source stale/);
 assert.match(bothStale,/Paper reporting runtime or qualified quant source stale/);
 assert.match(render(fleet.slice(0,4)),/<section[^>]*data-panel-id="B29"[^>]*data-state="collecting"/);
 assert.match(render(fleet.slice(0,3)),/<section[^>]*data-panel-id="B29"[^>]*data-state="collecting"/);
});

test('missing quote evidence and conflicting quote currencies have distinct reasons',()=>{
 assert.match(quoteUnavailableReason([null]),/currency is unavailable/);
 assert.match(quoteUnavailableReason(['USDC',null]),/currency is unavailable/);
 assert.match(quoteUnavailableReason(['USDC','USDT']),/different quote currencies/);
});

test('lifecycle diagnostics follows native status independently of quant summary',()=>{
 for(const [status,label] of [['running','running'],['stale','stale'],[null,'Unavailable']]) {
  const html=renderToStaticMarkup(React.createElement(RosterObservation,{payload:snapshot(),bot:'rsi_modular_v2',now,lifecycleStatus:status}));
  const row=html.match(/<li><span>Lifecycle<\/span><strong>(.*?)<\/strong><\/li>/)?.[1];
  assert.equal(row,label,'a missing quant summary must not replace native lifecycle evidence');
 }
});

test('weekly comparison admits matching historical quotes and counts observations, not gaps',()=>{
 const series=quote=>({quote,points:[{time:1,value:1},{time:2,value:2}],reason:null});
 assert.deepEqual(historyComparison([series('USDC')],true),{quote:'USDC',drawable:true,complete:true});
 assert.deepEqual(historyComparison([series('USDC'),series('USDT')],true),{quote:null,drawable:false,complete:false});
 assert.equal(historyComparison([series('USDC'),{quote:null,points:[],reason:'unavailable'}],true).drawable,false);
 assert.equal(historyComparison([series('USDC')],false).drawable,false);
 assert.equal(historyComparison([{...series('USDC'),points:[{time:1,value:1},{time:2,value:null}]}],true).drawable,false);
 assert.equal(historyComparison([],true).drawable,false);
 assert.equal(historyComparison([{...series('USDC'),reason:'Window incomplete'}],true).complete,false);
});

test('the card 24h change is the fleet summary pnl_day with its notes, not a client recomputation',()=>{
 const clientDay={points:[{time:now-86_000_000,value:1,owner:0},{time:now-1000,value:10,owner:0}],quote:'USDC',change:9,reason:null};
 const html=renderToStaticMarkup(React.createElement(RosterObservation,{payload:snapshot(),bot:'rsi_modular_v2',now,day:clientDay,dayChange:{change:'3',unit:'USDC',note:'partial · 23h unrecorded',reason:null}}));
 assert.match(html,/\+3\.00 USDC 24h · partial · 23h unrecorded/);
 assert.doesNotMatch(html,/\+9\.00/,'the browser no longer derives its own 24h change');
 const missing=renderToStaticMarkup(React.createElement(RosterObservation,{payload:snapshot(),bot:'rsi_modular_v2',now,day:clientDay,dayChange:{change:null,unit:null,note:null,reason:'Needs two samples in the window.'}}));
 assert.match(missing,/24h change unavailable: Needs two samples in the window\./);
 assert.doesNotMatch(missing,/\+9\.00|q-kpi-delta/);
 const absent=renderToStaticMarkup(React.createElement(RosterObservation,{payload:snapshot(),bot:'rsi_modular_v2',now,day:clientDay}));
 assert.match(absent,/24h change unavailable: fleet summary not read/);
 assert.doesNotMatch(absent,/\+9\.00/);
});
