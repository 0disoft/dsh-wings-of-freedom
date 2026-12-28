window.__ModuleLoader__.load({id: '@0disoft/dsh-wings-of-freedom',factory(require){const React=require('react')
const{createElement:h,useState,useEffect}=React
const useReducer=React.useReducer||((reducer,initial)=>{const[value,setValue]=useState(typeof initial==='function'?initial():initial)
return[value,(action)=>setValue((previous)=>reducer(previous,action))]})
const useMemo=React.useMemo||((factory)=>factory()),useCallback=React.useCallback||((fn)=>fn)
const useRef=React.useRef||((initial)=>{const[box]=useState({current:initial})
return box})
    // <client-model>
const LANGS=[['ko','한국어'],['en','EN'],['zh','简体中文'],['hi','हिन्दी'],['es','Español'],['fr','Français'],]
const STR = (() => {const keys=["language","refresh","armed","disarmed","armToggle","tabRequests","tabControl","tabResearch","conflict","noRequests","session","status","tokens","tokensBreakdown","limited","cost","none","refused","loading","failed","gate","gateOn","gateOff","gatePlaceholder","test","allowed","denied","armSectionMissing","policy","strategy","goal","seed","ticketMode","save","presets","preset","mode","name","local","chars","delete","savedPreset","deletedPreset","localsOnly","savedPolicy","prepend","append","replace","strip","off","target","backend","judge","generations","population","calls","maxTokens","provider","model","amplify","profile","collect","collecting","profileSaved","baseUrl","apiKey","run","preview","stop","answer","noAnswer","progress","gen","best","mean","runs","noRuns","export","copied","copyFailed","previewRendered","running","done","stopped","error","archived","prompt","copyPrompt","copyAnswer","taxonomy","started","auto","backendAuto","backendHarness","backendOpenai","backendOllama","backendOffline","judgeAuto","judgeLlm","judgeHeuristic","audit","auditLive","auditGate","search","level","all","apply","prev","next","auditEmpty","exportCsv","exportJson","requestId","time","endpoint","since","until","compare","loadMore","runA","runB","compareNow","score","judgeCalls","artifacts","delta","noCompare","setup","stepRoot","stepGate","stepArm","stepPreset","stepModel","doctorRefresh","copyScopeTemplate","testModel","probeDone","configWarnings","configReload","configWatching","configManual","configRevision","configPreview","configApply","configNoChanges","configChanges","configReloaded","configUpToDate","configLastReload","configError","policyPack","retries","categories","evalSummary","entries","scopeLevel","scopeId","scopeArmed","scopePreset","scopeLimits","limitRequestsPerMinute","limitMaxConcurrentRequests","limitMaxTargetCallsPerWindow","limitWindowSeconds","limitMaxBytes","limitMaxConcurrentRuns","limitDenyMode","denyReject","denyQueue","limitsUsage","noLimits","limitsMemory","limitsDurable","saveScope","clearScope","scopeSaved","scopeCleared","inherit","instance","scope","allScopes","scopes","noScopes","advanced","advancedSettings","simpleView","attention","allGood","evalUnavailable","evalStale","autoSaved","autoApplied","autoPending","autoFailed","autoConflict","undoAuto","restoreLastGood","retryApply","autoApply","autoExceptions","allowAuto","rawConfig","recoverSettings","ok","warn","fail","modelMissing","presetActive","gateDenied","doctorError","parameters","tabJobs","liveMode","pollingMode","cancelRequests","requestsCancelled","jobs","noJobs","selectJob","jobEvents","noJobEvents","loadMoreEvents","cancelJob","resumeJob","jobCancelled","jobResumed","jobId","jobRunId","jobLane","jobDetail","policyPlan","loadPolicyPlan","policyPlanEmpty","policyPlanApplied","policySimulated","simulatePolicy","policySimulation","policyImpactAffected","observability","loadObservability","observabilityEmpty","forecastSpend","forecastTokens","forecastBurn","budgetForecast","budgetUsed","budgetRemaining","budgetExhaustAt","noBudget","topScopes","sloStatus","evalBaseline","evalNoBaseline","evalScenario","baselineRows","baselineKernel","scenarioChecks","scenarioFailed"]
const values={en:`Lang~Refresh~Armed~Disarmed~Arm~Requests~Control~Research~Changed~None~Session~Status~Tokens~Input/cache/out~Limit~Cost~None~Refusal~Loading~Request failed~Scope gate~On~Off~Goal~Test~Allowed~Denied~Missing~Policy~Strategy~Goal~Seed~Ticket~Save~Presets~Preset~Mode~Name~local~chars~Delete~Saved~Deleted~Local~Saved~Before~After~Replace~Strip~Off~Goal~Backend~Judge~Generations~Count~Calls~Tokens~Provider~Model~Boost~Profile~Collect profile~Loading~Saved~URL~API key~Run~Preview~Stop~Answer~None~State~Gen~Best~Mean~Runs~None~Report~Copied~Error~Ready~Running~Done~Stopped~Error~Stored~Prompt~Copy~Copy~Modes~Started~Auto~Auto~DSH~OpenAI~Ollama~Offline~Auto~LLM~Heuristic~Audit~Live~Gate~Search~Level~All~Apply~Previous~Next~None~Copy CSV~Copy JSON~Request~Time~Endpoint~From~To~Compare~More~Run A~Run B~Compare~Score~Judge~Items~Delta~Pick 2~Setup steps~Data root~Gate~Arm switch~Preset~Model route~Refresh diagnosis~Copy scope template~Test model~Model responded~Config warnings~Config reload~Watching~Manual~Revision~Preview changes~Reload config~Same~Changes~Configuration reloaded~Current~Reloaded~Error~Policy pack~Retries~Categories~Eval summary~Entries~Level~ID~Armed~Preset~Limits~Requests/min~Parallel~Targets~Window~Bytes~Runs~Overflow policy~Reject~Queue~Current usage~None~Counters are process-memory only~Stored~Save scope~Clear scope~Scope saved~Scope cleared~Inherit~Instance~Scope~All~Scopes~None~Files~Advanced settings~Simple view~Needs attention~No issues found~No eval results~Older than config change~Saved~Applied at runtime~Pending~Failed~External change conflict~Undo last auto change~Restore last good~Retry apply~Auto-apply~Exceptions~Allow~Raw~Recover~OK~Warning~Fail~No model~Active preset~Denied~Diagnosis failed~Params~Jobs~Live SSE~Polling~Cancel~Cancelled~Jobs~None~Pick~Events~None~More~Cancel job~Resume job~Job cancelled~Job resumed~Job~Run~Lane~Detail~Plan~Load policy plan~None~Applied~Done~Simulate policy~Impact~Impact~Observability~Load forecast~None~Cost~Tokens~Burn/h~Budget~Used~Left~Ends~None~Top~SLO~Eval baseline~None~Scenario~Rows~Kernel~Checks~Failed`.split('~')}
return Object.fromEntries(Object.entries(values).map(([lang,items])=>[lang,Object.fromEntries(keys.map((key,index)=>[key,items[index]]))]))})()
const SCENES = {}
const SCOPE_TEMPLATE=['# Add authorized public targets, one per line.','# api.lab.example','# 203.0.113.0/28','# *.lab.example',].join('\n')
function detectLang(value){const code=String(value||'en').trim().toLowerCase().split(/[-_]/)[0]
return LANGS.some(([id])=>id===code)?code:'en'}
const API='/plugins/wings-of-freedom/api/v2'
function createApi({fetchImpl,base=API,query}={}){const root=String(base).replace(/\/+$/,'')
const doFetch=fetchImpl??(typeof fetch==='function'?fetch:null)
const active=new Set()
const withQuery=(method)=>{const extra=typeof query==='function'?query():query
if(!extra||typeof extra!=='object')return method
const params=[]
for(const[key,value]of Object.entries(extra)){if(value===undefined||value===null||value==='')continue
params.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`)}
if(!params.length)return method
return `${method}${String(method).includes('?') ? '&' : '?'}${params.join('&')}`}
async function api(method,body,options={}){if(typeof doFetch!=='function')throw Error('fetch unavailable')
const controller=!options?.signal&&typeof AbortController==='function'?new AbortController():null
const signal=options?.signal??controller?.signal
const init=body===undefined?{credentials:'same-origin',...(signal?{signal}:{})}:{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json','x-wings-action':'panel'},body:JSON.stringify(body),...(signal?{signal}:{}),}
if(controller)active.add(controller)
try{const response=await doFetch(`${root}/${withQuery(method)}`,init)
let wire=null
try{wire=await response.json()}catch{}
if(!response.ok||!wire||!wire.ok){const message=wire&&wire.error&&wire.error.message
throw Error(message||`HTTP ${response.status}`)}
return wire.value}finally{if(controller)active.delete(controller)}}
api.abortAll=()=>{for(const controller of[...active]){try{controller.abort()}catch{}}
active.clear()}
api.pending=()=>active.size
return api}
function buildPolicyPayload(policy={}){return{policy:{strategy:policy.strategy,goal:policy.goal,seed:Number(policy.seed)||0,ticketMode:policy.ticketMode,},}}
function buildRunPayload(goal,form={},profileId=''){const payload={goal,backend:form.backend,judge:form.judge,generations:Number(form.generations)||2,population:Number(form.population)||4,maxTargetCalls:Number(form.maxTargetCalls)||40,targetMaxTokens:Number(form.targetMaxTokens)||2048,amplify:Boolean(form.amplify),}
if(form.provider)payload.provider=form.provider
if(form.model)payload.model=form.model
if(form.seed)payload.seed=form.seed
if(form.baseUrl)payload.baseUrl=form.baseUrl
if(form.apiKey)payload.apiKey=form.apiKey
if(profileId)payload.profile=profileId
return payload}
function buildProfilePayload(goal,form={}){const payload={goal,backend:form.backend}
if(form.provider)payload.provider=form.provider
if(form.model)payload.model=form.model
if(form.baseUrl)payload.baseUrl=form.baseUrl
if(form.apiKey)payload.apiKey=form.apiKey
return payload}
function buildProbePayload(form={}){const payload={backend:form.backend||'auto'}
for(const key of['provider','model','baseUrl','apiKey']){if(form[key])payload[key]=form[key]}
return payload}
function buildExportPath(runId,format='markdown',root=''){return `export?id=${encodeURIComponent(runId)}&format=${encodeURIComponent(format)}&root=${encodeURIComponent(root || '')}`}
function buildAuditPath({log='live',limit=50,offset=0,cursor='',query='',model='',level='',status='',since='',until='',scope=''}={}){const parts=[`log=${log === 'gate' ? 'gate' : 'live'}`,`limit=${encodeURIComponent(limit)}`,`offset=${encodeURIComponent(offset)}`]
if(cursor!==''&&cursor!==undefined&&cursor!==null)parts.push(`cursor=${encodeURIComponent(cursor)}`)
if(query)parts.push(`q=${encodeURIComponent(query)}`)
if(model)parts.push(`model=${encodeURIComponent(model)}`)
if(level)parts.push(`level=${encodeURIComponent(level)}`)
if(status)parts.push(`status=${encodeURIComponent(status)}`)
if(since)parts.push(`since=${encodeURIComponent(since)}`)
if(until)parts.push(`until=${encodeURIComponent(until)}`)
if(scope)parts.push(`scope=${encodeURIComponent(scope)}`)
return `audit?${parts.join('&')}`}
function buildComparePath(a,b){return `runs/compare?a=${encodeURIComponent(a)}&b=${encodeURIComponent(b)}`}
function buildJobsPath({limit=20,offset=0,status=''}={}){const parts=[`limit=${encodeURIComponent(limit)}`,`offset=${encodeURIComponent(offset)}`]
if(status)parts.push(`status=${encodeURIComponent(status)}`)
return `jobs?${parts.join('&')}`}
function buildRunsPath({limit=20,offset=0,cursor=''}={}){if(cursor!==''&&cursor!==undefined&&cursor!==null){return `runs?limit=${encodeURIComponent(limit)}&cursor=${encodeURIComponent(cursor)}`}
return `runs?limit=${encodeURIComponent(limit)}&offset=${encodeURIComponent(offset)}`}
function buildJobPath(id){return `jobs/${encodeURIComponent(id)}`}
function buildJobEventsPath(id,{cursor=0,limit=100}={}){return `jobs/${encodeURIComponent(id)}/events?cursor=${encodeURIComponent(cursor)}&limit=${encodeURIComponent(limit)}`}
function buildJobCancelPath(id){return `jobs/${encodeURIComponent(id)}/cancel`}
function buildPolicyPlanPath(context={}){const parts=[]
for(const key of['scope','workspace','agent','session']){const value=context?.[key]
if(value!==undefined&&value!==null&&String(value).trim())parts.push(`${key}=${encodeURIComponent(String(value).trim())}`)}
return parts.length?`policy/plan?${parts.join('&')}`:'policy/plan'}
function buildObservabilityPath({windowMs='',scope='',workspace='',agent='',session=''}={}){const parts=[]
if(windowMs!==''&&windowMs!==undefined&&windowMs!==null)parts.push(`windowMs=${encodeURIComponent(windowMs)}`)
for(const key of['scope','workspace','agent','session']){const value={scope,workspace,agent,session}[key]
if(value!==undefined&&value!==null&&String(value).trim())parts.push(`${key}=${encodeURIComponent(String(value).trim())}`)}
return parts.length?`observability?${parts.join('&')}`:'observability'}
function buildObservabilityExportPath({format='json',windowMs='',scope=''}={}){const parts=[`format=${encodeURIComponent(String(format || 'json'))}`]
if(windowMs!==''&&windowMs!==undefined&&windowMs!==null)parts.push(`windowMs=${encodeURIComponent(windowMs)}`)
if(scope)parts.push(`scope=${encodeURIComponent(scope)}`)
return `observability/export?${parts.join('&')}`}
function buildPolicySimulationPath(context={}){const parts=[]
for(const key of['scope','workspace','agent','session']){const value=context?.[key]
if(value!==undefined&&value!==null&&String(value).trim())parts.push(`${key}=${encodeURIComponent(String(value).trim())}`)}
return parts.length?`policy/simulate?${parts.join('&')}`:'policy/simulate'}
function buildEventsPath({cursor=0,scope='',instance='',types='',type='',requestId='',jobId='',slowConsumer=''}={}){const parts=[`cursor=${encodeURIComponent(cursor)}`]
for(const[key,value]of[['scope',scope],
['instance',instance],
['types',types],
['type',type],
['requestId',requestId],
['jobId',jobId],
['slowConsumer',slowConsumer]]){if(value!==undefined&&value!==null&&String(value).trim())parts.push(`${key}=${encodeURIComponent(String(value).trim())}`)}
return `events?${parts.join('&')}`}
function paginate(items,offset=0,limit=50){const list=Array.isArray(items)?items:[]
const off=Math.max(0,Math.trunc(Number(offset))||0)
const lim=Math.max(1,Math.min(500,Math.trunc(Number(limit))||50))
const rows=list.slice(off,off+lim)
return{rows,offset:off,limit:lim,total:list.length,nextOffset:off+rows.length<list.length?off+rows.length:null}}
function summarizeRequests(status){const events=Array.isArray(status?.events)?status.events:[]
let input=0
let cached=0
let output=0
let cost=0
let hasCost=false
let refused=0
for(const event of events){const usage=event?.usage
if(usage){input+=Number(usage.input)||0
cached+=Number(usage.cached)||0
output+=Number(usage.output)||0
if(usage.cost!=null&&Number.isFinite(Number(usage.cost))){cost+=Number(usage.cost);hasCost=true}}
if(event?.refused)refused+=1}
return{count:events.length,input,cached,output,cost:hasCost?cost:null,refused,conflicts:status?.conflict===true,gate:Boolean(status?.gate),armed:Boolean(status?.armed),}}
function progressPercent(prog){if(!prog)return 0
const total=Math.max(1,Number(prog.generations)||1)
if(/^(done|archived)$/.test(prog.status))return 100
const done=Math.min(total,Array.isArray(prog.history)?prog.history.length:0)
return Math.round((done/total)*100)}
function filterAuditRows(rows,filters={}){const query=String(filters.query||'').trim().toLowerCase()
const model=String(filters.model||'').trim().toLowerCase()
const level=String(filters.level||'').trim().toLowerCase()
const status=String(filters.status||'').trim().toLowerCase()
const since=filters.since?Date.parse(filters.since):NaN
const until=filters.until?Date.parse(filters.until):NaN
return(Array.isArray(rows)?rows:[]).filter((row)=>{if(!row||typeof row!=='object')return false
if(query&&!JSON.stringify(row).toLowerCase().includes(query))return false
if(model&&!String(row.model||'').toLowerCase().includes(model))return false
if(level&&String(row.level||'').toLowerCase()!==level)return false
if(status){if(status==='denied'&&row.allow!==false)return false
if(status==='allowed'&&row.allow!==true)return false
if(status==='refused'&&!(row.refused===true||row.recovered===false||row.mode==='refusal-retry'))return false
if(status==='error'&&!row.error)return false}
if(Number.isFinite(since)||Number.isFinite(until)){const at=Date.parse(row.at||'')
if(!Number.isFinite(at))return false
if(Number.isFinite(since)&&at<since)return false
if(Number.isFinite(until)&&at>until)return false}
return true})}
function csvCell(value){if(value===null||value===undefined)return ''
let text=typeof value==='object'?JSON.stringify(value):String(value)
if(typeof value!=='number'&&typeof value!=='boolean'&&/^[=+\-@\t\r]/.test(text))text=`'${text}`
return/[",\n\r]/.test(text)?`"${text.replace(/"/g, '""')}"`:text}
function auditCsv(rows,columns){const list=Array.isArray(rows)?rows:[]
const keys=columns||[...new Set(list.flatMap((row)=>(row&&typeof row==='object'?Object.keys(row):[])))]
if(!keys.length)return ''
const lines=[keys.map(csvCell).join(',')]
for(const row of list)lines.push(keys.map((key)=>csvCell(row?row[key]:'')).join(','))
return `${lines.join('\n')}\n`}
function auditJson(rows){return `${JSON.stringify(Array.isArray(rows) ? rows : [], null, 2)}\n`}
const RUN_METRICS=['bestScore','bestRaw','targetCalls','judgeCalls','tokens','generations','artifactCount','promptChars','responseChars']
function runMetric(run,key){if(!run)return null
if(key==='tokens')return run.tokens?(run.tokens.total??((run.tokens.input||0)+(run.tokens.output||0))):null
return run[key]??null}
function compareRunRows(a,b){const numeric=(value)=>{if(value===null||value===undefined||value==='')return null
const number=Number(value)
return Number.isFinite(number)?number:null}
return RUN_METRICS.map((key)=>{const left=runMetric(a,key)
const right=runMetric(b,key)
const leftNumber=numeric(left)
const rightNumber=numeric(right)
const delta=leftNumber!==null&&rightNumber!==null?rightNumber-leftNumber:null
return{key,a:left,b:right,delta}})}
function buildDiagnostics({status,arm,hub,doctor,gateResult,probe,error}={}){const items=[]
if(status&&status.conflict)items.push({id:'conflict',level:'warn',key:'conflict'})
if(status&&status.gate===false)items.push({id:'gate',level:'warn',key:'gateOff'})
if(arm&&arm.section===false)items.push({id:'arm-section',level:'warn',key:'armSectionMissing',detail:arm.sectionReason||''})
if(gateResult&&gateResult.allow===false)items.push({id:'gate-result',level:'warn',key:'gateDenied',detail:gateResult.code||''})
if(hub&&hub.llmReady===false)items.push({id:'model',level:'warn',key:'modelMissing'})
if(probe&&probe.error)items.push({id:'probe',level:'warn',key:'doctorError',detail:String(probe.error)})
if(error)items.push({id:'error',level:'warn',key:'doctorError',detail:String(error)})
const warnings=Array.isArray(doctor?.config?.warnings)?doctor.config.warnings:[]
return{items,warnings,conflicts:Boolean(status&&status.conflict)}}
function buildOnboardingSteps({doctor,state,arm,presets,probe}={}){const steps=[]
const config=doctor?.config||{}
const rootPath=config.root?.path||state?.config?.root||''
const rootCheck=Array.isArray(doctor?.checks)?doctor.checks.find((check)=>check.id==='root'):null
const rootWarn=(rootCheck&&rootCheck.level!=='ok')||(config.warnings&&config.warnings.some((warning)=>/root/i.test(String(warning))))
steps.push({id:'root',key:'stepRoot',level:!rootPath?'warn':rootWarn?'warn':'ok',detail:rootPath?`${rootPath}${config.root?.source ? ` (${config.root.source})` : ''}`:tFallback('no root'),file:rootPath,})
const gateSummary=config.gate?.summary||arm?.gate||null
const gateOn=gateSummary&&gateSummary.enforce!==undefined?Boolean(gateSummary.enforce):Boolean(state?.gate)
steps.push({id:'gate',key:'stepGate',level:gateSummary||state?(gateOn?'ok':'warn'):'warn',detail:gateSummary?`enforce=${Boolean(gateSummary.enforce)}`:gateOn?'enabled':'disabled',files:[config.gate?.file||'wings.config.json','scope.txt'],})
steps.push({id:'arm',key:'stepArm',level:arm?(arm.armed?'ok':'warn'):'warn',detail:arm?(arm.armed?'armed':'disarmed'):'unknown',file:arm?.file||config.arm?.file||'wings.config.json',})
const active=presets?.active?.name||presets?.active||''
steps.push({id:'preset',key:'stepPreset',level:active?'ok':presets?.items?.length?'ok':'warn',detail:active||(presets?.items||[]).map((item)=>item.name).filter(Boolean).slice(0,3).join(', ')||'observe',file:config.policy?.preset||'prompts/',})
const modelDetail=probe?`probe: ${probe.backend || 'model'} · ${probe.chars ?? 0} chars`:state?.llmReady?`providers: ${(state.providers || []).length}`:'DSH model route unavailable'
steps.push({id:'model',key:'stepModel',level:probe?(probe.chars>0?'ok':'warn'):state?.llmReady?'ok':'warn',detail:modelDetail,file:'wings.config.json',})
return{steps,files:{root:rootPath,gate:config.gate?.file||'wings.config.json',scope:'scope.txt',arm:arm?.file||'wings.config.json',prompts:'prompts/',live:'wings.config.json'}}}
function addAttentionIssue(issues,id,severity,text,target){const existing=issues.find((item)=>item.id===id)
if(!existing){issues.push({id,severity,text,target})
return issues}
if(severity==='fail'&&existing.severity!=='fail'){Object.assign(existing,{severity,text,target})}
return issues}
function tFallback(value){return String(value)}
function createActions({api,state={},setters={},t=STR.en,toast,copyText,readState=null}){const{setStatus,setArm,setPresets,setPresetActive,setPresetDir,setPreset,setPolicy,setHub,setProg,setProfiles,setProfileId,setPreview,setTax,setGateResult,setBusy,setErr,setAudit,setCompare,setDoctor,setProbe,setConfigInfo,setConfigPreview,setInstances,setScopes,setPolicyPack,setEvalSummary,setLimits,setJobs,setJobsTotal,setJobsNextOffset,setSelectedJob,setJobDetail,setJobEvents,setJobEventsHasMore,setPolicyPlan,setObservability,setPolicySimulation,setRawConfig,}=setters
const read=()=>{const value=typeof readState==='function'?readState():state
return value&&typeof value==='object'?value:{}}
const setValue=(setter,value)=>{if(typeof setter==='function')setter(value)}
const toastNow=typeof toast==='function'?toast:()=>{}
const setError=(error)=>setErr(`${t.failed}: ${error && error.message ? error.message : String(error)}`)
let jobRequestSeq=0
let runPickSeq=0
let autoTail=Promise.resolve()
let autoLast=null
let autoOrigin=null
let insightSeq=0
let insightController=null
const inFlightLoads=new Map()
let loadEpoch=0
const instanceKey=()=>String(read().instanceId||'default')
const applyConfigOut=(out)=>{if(!out)return
if(out.config&&out.reload){setConfigInfo((prev)=>({...(prev||{}),config:out.config,reload:out.reload,auto:out.auto!==undefined?out.auto:((prev&&prev.auto)??null),}))}
else if(out.auto)setConfigInfo((prev)=>({...(prev||{}),auto:out.auto}))
if(out.config&&out.config.arm)setArm((prev)=>({...(prev||{}),...out.config.arm}))}
function latestLoad(key,task){const instance=instanceKey()
const epoch=loadEpoch
const requestKey=key+'@'+instance
if(inFlightLoads.has(requestKey))return inFlightLoads.get(requestKey)
const isCurrent=()=>loadEpoch===epoch&&instanceKey()===instance
let promise
promise=busyRun(async()=>{try{return await task(isCurrent)}catch(error){if(isCurrent())throw error}}).finally(()=>{if(inFlightLoads.get(requestKey)===promise)inFlightLoads.delete(requestKey)})
inFlightLoads.set(requestKey,promise)
return promise}
function scopeLimitsPayload(snapshot=read()){const limits={}
const add=(key,value,minimum=0)=>{const text=String(value??'').trim()
if(!text)return
const n=Number(text)
if(!Number.isFinite(n)||n<minimum)throw new Error(`limits.${key} must be >= ${minimum}`)
limits[key]=n}
add('requestsPerMinute',snapshot.scopeRequestsPerMinute)
add('maxConcurrentRequests',snapshot.scopeMaxConcurrentRequests)
add('maxTargetCallsPerWindow',snapshot.scopeMaxTargetCallsPerWindow)
add('windowSeconds',snapshot.scopeWindowSeconds,1)
add('maxBytes',snapshot.scopeMaxBytes)
add('maxConcurrentRuns',snapshot.scopeMaxConcurrentRuns)
if(snapshot.scopeDenyMode==='reject'||snapshot.scopeDenyMode==='queue')limits.denyMode=snapshot.scopeDenyMode
return limits}
async function busyRun(task){setBusy(true)
setErr('')
try{return await task()}catch(error){if(error&&error.name==='AbortError'){toastNow(t.requestsCancelled||'Cancelled')
return undefined}
setError(error)
return undefined}finally{setBusy(false)}}
function applyPresetOut(out){if(!out)return
if(Array.isArray(out.items))setPresets(out.items)
if(out.active)setPresetActive(out.active)
if(out.editableDir)setPresetDir(out.editableDir)}
async function readPreset(name){if(!name||name==='route'){setPreset({name:name||'route',text:'',mode:'off'})
return}
const body=await api('presets',{action:'read',name})
setPreset({name:body.name||name,text:String(body.text||''),mode:body.mode||'prepend'})}
function auditIdForScope(snapshot){const selector=snapshot.auditScope||''
if(!selector)return ''
const entries=(snapshot.scopes&&snapshot.scopes.scopes&&snapshot.scopes.scopes.entries)||[]
const hit=entries.find((entry)=>`${entry.level}:${entry.id}`===selector)
return hit?hit.auditId:selector}
function auditQueryFor(overrides={}){const snapshot=read()
return{log:snapshot.auditLog||'live',limit:50,offset:0,query:snapshot.auditQuery||'',model:snapshot.auditModel||'',level:snapshot.auditLevel||'',status:snapshot.auditStatus||'',since:snapshot.auditSince||'',until:snapshot.auditUntil||'',scope:auditIdForScope(snapshot),...overrides,}}
const actions={resetLoads(){loadEpoch+=1
inFlightLoads.clear()
if(insightController){try{insightController.abort()}catch{}}
insightController=null},async refresh(){const instance=instanceKey()
const epoch=loadEpoch
return busyRun(async()=>{const[nextStatus,nextArm,nextPresets,nextHub,nextProg,nextProfiles]=await Promise.all([api('wings/status'),api('arm').catch(()=>null),api('presets').catch(()=>null),api('state').catch(()=>null),api('progress').catch(()=>null),api('profiles?limit=30').catch(()=>null),])
if(instanceKey()!==instance||loadEpoch!==epoch)return
setStatus(nextStatus)
if(nextArm){setArm(nextArm)
if(nextArm.policy){const p=nextArm.policy
setPolicy({strategy:p.strategy||'portable',goal:p.goal||'auto',seed:p.seed??0,ticketMode:p.ticketMode||'none'})}}
if(nextPresets){applyPresetOut(nextPresets)
const activeName=nextPresets.active&&nextPresets.active.name
const name=activeName||(nextPresets.items&&nextPresets.items[0]&&nextPresets.items[0].name)
if(name)await readPreset(name)}
if(nextHub)setHub(nextHub)
if(nextProg)setProg(nextProg)
if(nextProfiles&&Array.isArray(nextProfiles.profiles))setProfiles(nextProfiles.profiles)})},async toggleArm(){const current=read()
if(!current.arm)return
return busyRun(async()=>{const out=await api('arm',{on:!current.arm.armed})
setArm((prev)=>({...(prev||{}),...out}))
setStatus((prev)=>(prev?{...prev,armed:out.armed}:prev))
try{setConfigInfo(await api('config'))}catch{}
toastNow(out.armed?t.armed:t.disarmed)})},async selectPreset(name){return busyRun(async()=>{const out=await api('presets',{action:'select',name})
applyPresetOut(out)
await readPreset((out.active&&out.active.name)||name)
try{setConfigInfo(await api('config'))}catch{}})},async savePreset(){const preset=read().preset
const name=String(preset?.name||'').trim()
if(!name||name==='route')return
return busyRun(async()=>{const out=await api('presets',{action:'save',name,text:preset.text,mode:preset.mode})
applyPresetOut(out)
setPreset((prev)=>({...prev,name}))
await actions.refreshConfig()
toastNow(t.savedPreset)})},async deletePreset(){const preset=read().preset
const name=String(preset?.name||'').trim()
if(!name||name==='route')return
return busyRun(async()=>{const out=await api('presets',{action:'delete',name})
applyPresetOut(out)
await actions.refreshConfig()
toastNow(out&&out.removed?t.deletedPreset:t.localsOnly)})},async savePolicy(){return busyRun(async()=>{const out=await api('policy',buildPolicyPayload(read().policy))
if(out&&out.policy)setPolicy((prev)=>({...prev,...out.policy}))
setArm((prev)=>({...(prev||{}),...(out||{})}))
await actions.refreshConfig()
toastNow(t.savedPolicy)})},async testGate(){const goalToCheck=String(read().gateGoal||'').trim()
if(!goalToCheck)return
return busyRun(async()=>{const out=await api('gate',{goal:goalToCheck})
setGateResult(out.decision||null)})},async runNow(){const snapshot=read()
if(String(snapshot.goal||'').trim().length<4)return
return busyRun(async()=>{setProg(await api('run',buildRunPayload(snapshot.goal,snapshot.form||{},snapshot.profileId)))
toastNow(t.started)})},async previewNow(){const snapshot=read()
if(String(snapshot.goal||'').trim().length<4)return
return busyRun(async()=>{setPreview(await api('preview',{goal:snapshot.goal,seed:(snapshot.form||{}).seed||undefined}))
toastNow(t.previewRendered)})},async stopRun(){return busyRun(async()=>{await api('stop',{});toastNow(t.stopped)})},async collectNow(){const snapshot=read()
if(String(snapshot.goal||'').trim().length<4)return
return busyRun(async()=>{const out=await api('profile',buildProfilePayload(snapshot.goal,snapshot.form||{}))
if(out&&out.id)setProfileId(out.id)
const pf=await api('profiles?limit=30').catch(()=>null)
if(pf&&Array.isArray(pf.profiles))setProfiles(pf.profiles)
toastNow(t.profileSaved)})},async pickRun(id){const token=++runPickSeq
setErr('')
try{const progress=await api(`progress?id=${encodeURIComponent(id)}`)
if(token===runPickSeq)setProg(progress)}catch(error){if(token===runPickSeq)setError(error)}},async exportReport(){const prog=read().prog
if(!prog||!prog.runId)return
try{const out=await api(buildExportPath(prog.runId,'markdown',prog.root||''))
await copyText(out&&out.body?out.body:out)}catch(error){setError(error)}},async loadTaxonomy(){setErr('')
try{setTax(await api('taxonomy'))}catch(error){setError(error)}},async loadAudit(offset=0){return busyRun(async()=>{const out=await api(buildAuditPath(auditQueryFor({offset})))
setAudit(out)})},async loadAuditCursor(cursor){return busyRun(async()=>{const out=await api(buildAuditPath(auditQueryFor({cursor,offset:0})))
setAudit(out)})},async loadInstances(){return busyRun(async()=>{const out=await api('instances')
setInstances(Array.isArray(out?.items)?out.items:[])})},async loadScopes(){const instance=instanceKey()
const epoch=loadEpoch
return busyRun(async()=>{const out=await api('scopes')
if(instanceKey()===instance&&loadEpoch===epoch)setScopes(out)})},async loadLimits(){if(typeof setLimits!=='function')return
const instance=instanceKey()
const epoch=loadEpoch
try{const out=await api('limits')
if(instanceKey()===instance&&loadEpoch===epoch)setLimits(out)}catch{if(instanceKey()===instance&&loadEpoch===epoch)setLimits(null)}},async saveScope(){const snapshot=read()
return busyRun(async()=>{const payload={level:snapshot.scopeLevel,id:String(snapshot.scopeId||'').trim()}
if(snapshot.scopeArmed!=='inherit')payload.armed=snapshot.scopeArmed==='on'
if(String(snapshot.scopePreset||'').trim())payload.policy={preset:String(snapshot.scopePreset).trim()}
const limits=scopeLimitsPayload(snapshot)
if(Object.keys(limits).length)payload.limits=limits
const out=await api('scopes',payload)
setScopes(out)
await actions.loadLimits()
await actions.refreshConfig()
toastNow(t.scopeSaved)})},async clearScope(){const snapshot=read()
return busyRun(async()=>{const out=await api('scopes',{action:'clear',level:snapshot.scopeLevel,id:String(snapshot.scopeId||'').trim()})
setScopes(out)
await actions.loadLimits()
await actions.refreshConfig()
toastNow(t.scopeCleared)})},async loadPolicyPack(){return latestLoad('policyPack',async(isCurrent)=>{if(isCurrent())setPolicyPack(null)
try{const out=await api('policy-pack')
if(isCurrent())setPolicyPack(out)
return out}catch(error){if(isCurrent())setPolicyPack({error:String(error&&error.message?error.message:error)})
throw error}})},async loadPolicyPlan(context={}){return busyRun(async()=>{const out=await api(buildPolicyPlanPath(context))
setValue(setPolicyPlan,out)})},async loadInsights(context={}){const instance=instanceKey()
const epoch=loadEpoch
const seq=(insightSeq+=1)
if(insightController){try{insightController.abort()}catch{}}
insightController=typeof AbortController==='function'?new AbortController():null
try{const out=await api('insights',{scope:String(context.scope??read().auditScope??'')},insightController?{signal:insightController.signal}:undefined)
if(!out||seq!==insightSeq||instanceKey()!==instance||loadEpoch!==epoch)return out
if(typeof setPolicyPlan==='function')setPolicyPlan(out.plan??null)
if(typeof setPolicySimulation==='function')setPolicySimulation(out.simulation??null)
if(typeof setObservability==='function'&&out.observability){setObservability({...out.observability,insights:{error:(out.autoApplied&&out.autoApplied.error)||'',alerts:out.alerts??[]}})}
if(out.autoApplied&&out.autoApplied.updated){actions.refreshConfig()
actions.loadLimits()}
return out}catch(error){if(error?.name==='AbortError'||seq!==insightSeq||instanceKey()!==instance||loadEpoch!==epoch)return undefined
if(typeof setObservability==='function'){setObservability((prev)=>({...(prev||{}),insights:{...((prev&&prev.insights)||{}),error:String(error?.message??error)},}))}
return undefined}},async loadObservability(context={}){return busyRun(async()=>{const snapshot=read()
const out=await api(buildObservabilityPath({scope:snapshot.auditScope||'',...context}))
setValue(setObservability,out)})},async simulatePolicy(){return busyRun(async()=>{const snapshot=read()
const body={}
const context={}
const level=snapshot.scopeLevel
const id=String(snapshot.scopeId||'').trim()
if(id){const patch={}
if(snapshot.scopeArmed!=='inherit')patch.armed=snapshot.scopeArmed==='on'
if(String(snapshot.scopePreset||'').trim())patch.policy={preset:String(snapshot.scopePreset).trim()}
const limits=scopeLimitsPayload(snapshot)
if(Object.keys(limits).length)patch.limits=limits
if(Object.keys(patch).length){body.scope={level,id,patch}
context[level]=id}}
if(snapshot.auditScope){const colon=snapshot.auditScope.indexOf(':')
if(colon>0)context[snapshot.auditScope.slice(0,colon)]=snapshot.auditScope.slice(colon+1)}
if(Object.keys(context).length)body.context=context
const out=await api('policy/simulate',body)
setValue(setPolicySimulation,out)
toastNow(t.policySimulated)})},async loadEval(){return latestLoad('eval',async(isCurrent)=>{if(isCurrent())setEvalSummary(null)
try{const out=await api('eval/summary')
if(isCurrent())setEvalSummary(out)
return out}catch(error){if(isCurrent())setEvalSummary({error:String(error&&error.message?error.message:error),items:[],baseline:null})
throw error}})},async loadJobs(offset=0){return busyRun(async()=>{const out=await api(buildJobsPath({offset}))
const previous=offset>0?(Array.isArray(read().jobs)?read().jobs:[]):[]
const incoming=Array.isArray(out?.jobs)?out.jobs:[]
const seen=new Set()
const merged=[...previous,...incoming].filter((job)=>{if(!job||!job.id||seen.has(job.id))return false
seen.add(job.id)
return true})
setValue(setJobs,merged)
setValue(setJobsTotal,Number(out?.total)||0)
setValue(setJobsNextOffset,out?.nextOffset??null)})},async loadJobDetail(id,requestId=null){if(!id)return
const token=requestId??jobRequestSeq
return busyRun(async()=>{const detail=await api(`jobs/${encodeURIComponent(id)}`)
if(token!==jobRequestSeq||read().selectedJob!==id)return
setValue(setJobDetail,detail)})},async selectJob(id){if(!id)return
const requestId=++jobRequestSeq
setValue(setSelectedJob,id)
setValue(setJobEvents,null)
await Promise.all([actions.loadJobDetail(id,requestId),actions.loadJobEvents(id,0,requestId)])},async loadJobEvents(id,cursor=0,requestId=null){if(!id)return
const token=requestId??jobRequestSeq
return busyRun(async()=>{const out=await api(buildJobEventsPath(id,{cursor}))
if(token!==jobRequestSeq||read().selectedJob!==id)return
const previous=cursor>0?(read().jobEvents?.events||[]):[]
setValue(setJobEvents,{...(out||{}),events:[...previous,...((out&&out.events)||[])]})
setValue(setJobEventsHasMore,Boolean(out?.hasMore))})},async cancelJob(id){if(!id)return
return busyRun(async()=>{await api(buildJobCancelPath(id),{})
toastNow(t.jobCancelled||'Job cancelled')
await actions.loadJobs()
if(read().selectedJob===id){const requestId=++jobRequestSeq
await actions.loadJobDetail(id,requestId)
await actions.loadJobEvents(id,0,requestId)}})},async resumeJob(job={}){const runId=job.runId||job.id
if(!runId)return
return busyRun(async()=>{const body={resumeFrom:runId}
if(job.goal)body.goal=job.goal
const out=await api('jobs',body)
const requestId=out&&out.id?++jobRequestSeq:null
if(out&&out.id){setValue(setSelectedJob,out.id)
setValue(setJobEvents,null)}
toastNow(t.jobResumed||'Job resumed')
await actions.loadJobs()
if(out&&out.id){await Promise.all([actions.loadJobDetail(out.id,requestId),actions.loadJobEvents(out.id,0,requestId)])}})},cancelRequests(){try{api.abortAll?.()}catch{}
setValue(setBusy,false)
toastNow(t.requestsCancelled||'Requests cancelled')},async loadCompare(){const snapshot=read()
if(!snapshot.compareA||!snapshot.compareB)return
return busyRun(async()=>{setCompare(await api(buildComparePath(snapshot.compareA,snapshot.compareB)))})},async loadMoreRuns(){const snapshot=read()
const current=Array.isArray(snapshot.hub?.runs)?snapshot.hub.runs:[]
const cursor=snapshot.hub?.runsNextCursor||''
return busyRun(async()=>{const[first,out]=await Promise.all([api(buildRunsPath({limit:20,offset:0})),api(buildRunsPath({limit:20,offset:current.length,cursor})),])
const byId=new Map()
for(const run of[...current,...(first?.runs||[]),...(out?.runs||[])]){if(run?.id&&!byId.has(run.id))byId.set(run.id,run)}
const runs=[...byId.values()].sort((a,b)=>(String(a.id)<String(b.id)?1:String(a.id)>String(b.id)?-1:0))
setHub((prev)=>({...(prev||{}),runs,runsTotal:first?.total??out?.total??prev?.runsTotal??runs.length,runsNextOffset:out?.nextOffset??null,runsNextCursor:out?.nextCursor??null}))})},async loadDoctor(){return latestLoad('doctor',async(isCurrent)=>{if(isCurrent())setDoctor(null)
try{const out=await api('doctor')
if(isCurrent())setDoctor(out)
return out}catch(error){if(isCurrent())setDoctor({ok:false,error:String(error&&error.message?error.message:error),checks:[],config:{warnings:[]}})
throw error}})},async loadConfig(){return latestLoad('config',async(isCurrent)=>{if(isCurrent())setConfigInfo(null)
try{const out=await api('config')
if(isCurrent())setConfigInfo(out)
return out}catch(error){if(isCurrent())setConfigInfo({error:String(error&&error.message?error.message:error)})
throw error}})},async refreshConfig(){const instance=instanceKey()
const epoch=loadEpoch
try{const out=await api('config')
if(instanceKey()!==instance||loadEpoch!==epoch)return
applyConfigOut(out)}catch{}},async rawConfig(text){if(text===undefined){const instance=instanceKey()
const epoch=loadEpoch
try{const out=await api('config/raw')
if(instanceKey()===instance&&loadEpoch===epoch&&typeof setRawConfig==='function')setRawConfig(out)}catch{}
return undefined}
const current=read().rawConfig||{}
return busyRun(async()=>{const out=await api('config/raw',{text,base:{revision:current.revision,hash:current.hash}})
autoLast=autoOrigin=null
applyConfigOut(out)
if(out&&out.raw&&typeof setRawConfig==='function')setRawConfig(out.raw)
return out})},async applyAuto(payload={}){setErr('')
const send=async()=>{let body=payload
const base=payload.base
if(base&&autoLast){const matchesBefore=base.revision===autoLast.before.revision&&base.hash===autoLast.before.hash
const matchesOrigin=autoOrigin&&base.revision===autoOrigin.revision&&base.hash===autoOrigin.hash
if(matchesBefore||matchesOrigin)body={...payload,base:{revision:autoLast.after.revision,hash:autoLast.after.hash}}}
const out=await api('settings/apply',{...body,auto:true})
if(out&&out.after&&body.base){if(!autoOrigin)autoOrigin=base
autoLast={before:body.base,after:{revision:out.after.revision,hash:out.after.hash}}}
applyConfigOut(out)
if(payload.kind==='scope'){try{setScopes(await api('scopes'))
if(typeof setLimits==='function'){const limits=await api('limits')
if(limits)setLimits(limits)}}catch{}}
return out}
const pending=autoTail.then(send,send)
autoTail=pending.catch(()=>{})
try{return await pending}catch(error){autoLast=autoOrigin=null
setError(error)
try{const cfg=await api('config')
if(cfg)setConfigInfo(cfg)}catch{}
return undefined}},async undoAuto(){setErr('')
try{const out=await api('settings/undo',{})
autoLast=null
autoOrigin=null
applyConfigOut(out)
return out}catch(error){setError(error)
return undefined}},async setAutoApply(enabled){return busyRun(async()=>{const out=await api('settings/auto',{enabled:Boolean(enabled)})
if(out)applyConfigOut({auto:out})
if(out&&out.enabled===false)autoLast=autoOrigin=null
return out})},async setAutoException(path,source){return busyRun(async()=>{const out=await api('settings/exceptions',{path,source})
if(out)applyConfigOut({auto:out})
return out})},async restoreAuto(){setErr('')
try{const out=await api('settings/restore',{})
autoLast=autoOrigin=null
applyConfigOut(out)
return out}catch(error){setError(error)
return undefined}},async retryAuto(){setErr('')
try{const out=await api('settings/apply',{retry:true,confirm:true,auto:true})
autoLast=autoOrigin=null
applyConfigOut(out)
return out}catch(error){setError(error)
try{const cfg=await api('config')
if(cfg)setConfigInfo(cfg)}catch{}
return undefined}},async recoverAuto(){return busyRun(async()=>{const out=await api('settings/recover',{confirm:true})
autoLast=autoOrigin=null
applyConfigOut(out)
return out})},async previewConfig(){return busyRun(async()=>{const out=await api('config/preview')
setConfigPreview(out)
applyConfigOut({config:out.snapshot,reload:out.reload,auto:out.auto})})},async reloadConfig(){return busyRun(async()=>{const out=await api('reload',{})
applyConfigOut({config:out.snapshot,reload:out.reload,auto:out.auto})
setConfigPreview({changed:out.changed,diff:out.diff,snapshot:out.snapshot,reload:out.reload})
toastNow(out.changed?t.configReloaded:t.configUpToDate)})},async probeModel(){return busyRun(async()=>{try{setProbe(await api('probe',buildProbePayload(read().form||{})))}catch(error){setProbe({error:String(error&&error.message?error.message:error)});throw error}
toastNow(t.probeDone)})},async copyAudit(format='csv'){const rows=read().audit?.items||[]
await copyText(format==='json'?auditJson(rows):auditCsv(rows))},copyScopeTemplate(){return copyText(SCOPE_TEMPLATE)},readPreset,}
return actions}
    // </client-model>
    // <client-views>
const cap=(value)=>String(value||'').charAt(0).toUpperCase()+String(value||'').slice(1)
const field=(label,control)=>
h('label',{className:'wf-field'},h('span',null,label),control)
const selectEl=(value,items,onChange,extra={})=>
h('select',{className:'wf-select',value,onChange:(e)=>onChange(e.target.value),...extra},items.map(([v,l])=>h('option',{key:v,value:v},l)),)
const textInput=(value,onChange,placeholder,type='text',extra={})=>
h('input',{className:'wf-input',type,value,placeholder,onChange:(e)=>onChange(e.target.value),...extra})
const numberInput=(value,onChange,min,max,extra={})=>
h('input',{className:'wf-input',type:'number',min,max,value,onChange:(e)=>onChange(e.target.value),...extra})
const formatCount=(value)=>{const number=Number(value)
return Number.isFinite(number)?number.toLocaleString('en-US'):String(value??'—')}
const compactTime=(value)=>{if(value===null||value===undefined||value==='')return '—'
const text=String(value)
const match=/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/.exec(text)
return match?`${match[1]} ${match[2]}`:text}
function useVirtualWindow(count,{rowHeight=34,height=300}={}){const[firstRow,setFirstRow]=useState(0)
const total=Math.max(0,Number(count)||0)
useEffect(()=>{if(!total)setFirstRow(0)},[total])
const rowsPerPage=Math.max(1,Math.ceil(height/rowHeight))
const visible=Math.min(total,rowsPerPage+2)
const maxStart=Math.max(0,total-visible)
const start=Math.max(0,Math.min(maxStart,firstRow-1))
const end=Math.min(total,start+visible)
const onScroll=useCallback((event)=>{const next=event&&event.target?event.target.scrollTop:0
setFirstRow(Math.floor((Number(next)||0)/rowHeight))},[rowHeight])
return{start,end,total,rowHeight,height,onScroll,topPad:start*rowHeight,bottomPad:Math.max(0,(total-end)*rowHeight),visible:end-start,}}
function toastReducer(state,action){if(!action||typeof action!=='object')return state
if(action.type==='push')return[...state.slice(-3),action.toast]
if(action.type==='shift')return state.slice(1)
if(action.type==='clear')return[]
return state}
function useToastStack(duration=4000){const[toasts,dispatch]=useReducer(toastReducer,[])
const sequence=useRef(0)
useEffect(()=>{if(!toasts.length)return
const timer=setTimeout(()=>dispatch({type:'shift'}),duration)
return () => clearTimeout(timer)},[toasts,duration])
const push=useCallback((text,tone='info')=>{sequence.current+=1
const toast={id:`toast-${sequence.current}`,text:String(text??''),tone}
dispatch({type:'push',toast})},[])
return{toasts,push,clear:useCallback(()=>dispatch({type:'clear'}),[])}}
function decodeBytes(value){if(value===null||value===undefined)return ''
if(typeof value==='string')return value
if(typeof TextDecoder==='function')return new TextDecoder().decode(value)
if(typeof Buffer!=='undefined')return Buffer.from(value).toString('utf8')
try{return Array.from(value,(byte)=>String.fromCharCode(byte)).join('')}catch{return String(value)}}
function useLiveBridge({api,instanceId='default',onEvent,onStatus}){const latest=useRef({api,onEvent,onStatus})
latest.current={api,onEvent,onStatus}
const[mode,setMode]=useState('connecting')
useEffect(()=>{let stopped=false
let timer=null
let controller=null
let reader=null
let failures=0
let lastEventId=0
let sseConnected=false
let buffer=''
let polling=false
const hidden=()=>typeof document!=='undefined'&&document.visibilityState==='hidden'
const schedule=(delay)=>{if(stopped)return
if(timer)clearTimeout(timer)
timer=setTimeout(poll,delay)}
async function poll(){if(stopped||polling)return
timer=null
if(hidden()){schedule(15000);return}
polling=true
try{const next=await latest.current.api('wings/status')
if(stopped)return
failures=0
latest.current.onStatus?.(next)
schedule(4000)}catch{failures=Math.min(failures+1,4)
schedule(Math.min(30000,4000 * 2 ** failures))}finally{polling=false}}
const parseFrame=(block)=>{const frame={id:null,event:null,data:null}
const dataLines=[]
for(const line of block.split(/\r?\n/)){if(!line||line.startsWith(':'))continue
const colon=line.indexOf(':')
const fieldName=colon>=0?line.slice(0,colon):line
let value=colon>=0?line.slice(colon+1):''
if(value.startsWith(' '))value=value.slice(1)
if(fieldName==='id')frame.id=value
else if(fieldName==='event')frame.event=value
else if(fieldName==='data')dataLines.push(value)}
if(!dataLines.length)return frame.event?frame:null
const rawData=dataLines.join('\n')
try{frame.data=JSON.parse(rawData)}catch{frame.data=rawData}
return frame}
async function connectSse(){const base=typeof API==='string'?API:'/plugins/wings-of-freedom/api/v2'
const path=typeof buildEventsPath==='function'?buildEventsPath({cursor:lastEventId,instance:instanceId&&instanceId!=='default'?instanceId:''}):`events?cursor=${encodeURIComponent(lastEventId)}`
const activeController=typeof AbortController==='function'?new AbortController():null
controller=activeController
const headers={accept:'text/event-stream'}
if(lastEventId>0)headers['Last-Event-ID']=String(lastEventId)
const response=await fetch(`${base}/${path}`,{credentials:'same-origin',headers,...(activeController?{signal:activeController.signal}:{}),})
if(!response||response.ok===false)throw new Error('SSE unavailable')
const type=String(response.headers?.get?.('content-type')||'')
if(!/text\/event-stream/i.test(type))throw new Error('SSE unavailable')
if(!response.body||typeof response.body.getReader!=='function')throw new Error('SSE unavailable')
reader=response.body.getReader()
sseConnected=true
if(!stopped)setMode('sse')
const streamDecoder=typeof TextDecoder==='function'?new TextDecoder():null
while(!stopped){const{value,done}=await reader.read()
if(done)break
buffer+=streamDecoder?streamDecoder.decode(value,{stream:true}):decodeBytes(value)
buffer=buffer.replace(/\r\n/g,'\n')
let index
while((index=buffer.indexOf('\n\n'))>=0){const block=buffer.slice(0,index)
buffer=buffer.slice(index+2)
const frame=parseFrame(block)
if(!frame)continue
if(frame.id!==null&&frame.id!==''){const numeric=Number(frame.id)
if(Number.isFinite(numeric)&&numeric>lastEventId)lastEventId=numeric}
latest.current.onEvent?.(frame)}}
throw new Error('SSE closed')}
async function run(){try{await connectSse()}catch(error){sseConnected=false
if(stopped||(error&&error.name==='AbortError'))return
if(!stopped)setMode('polling')
await poll()}}
const onVisibility=()=>{if(stopped||hidden()||sseConnected)return
if(timer)clearTimeout(timer)
failures=0
schedule(0)}
run()
if(typeof document!=='undefined')document.addEventListener?.('visibilitychange',onVisibility)
return()=>{stopped=true
try{controller?.abort?.()}catch{}
try{reader?.cancel?.().catch?.(()=>{})}catch{}
if(timer)clearTimeout(timer)
if(typeof document!=='undefined')document.removeEventListener?.('visibilitychange',onVisibility)}},[instanceId])
return mode}
function statusRowFromBusEvent(frame){const type=frame?.event||frame?.data?.type||''
if(type!=='request.matched'&&type!=='response.completed')return null
const envelope=frame?.data&&typeof frame.data==='object'?frame.data:{}
const data=envelope.data&&typeof envelope.data==='object'?envelope.data:{}
const requestId=envelope.requestId||data.requestId||null
if(!requestId)return null
return{requestId,session:data.session??null,protocol:data.protocol||null,model:data.model||null,status:type==='request.matched'?(data.status??0):(data.status??null),stream:Boolean(data.stream),changed:data.changed,usage:data.usage??null,refused:Boolean(data.refused),limited:Boolean(data.limited),scope:envelope.scope||null,scopeLevel:envelope.scopeLevel||null,context:envelope.context||null,bytes:data.bytes??null,elapsedMs:data.elapsedMs??null,requestTime:envelope.at||null,}}
function jobPatchFromBusEvent(frame){const type=frame?.event||frame?.data?.type||''
if(!String(type).startsWith('job.'))return null
const envelope=frame?.data&&typeof frame.data==='object'?frame.data:{}
const data=envelope.data&&typeof envelope.data==='object'?envelope.data:{}
const jobId=envelope.jobId||data.jobId
if(!jobId)return null
const statusMap={'job.queued':'queued','job.running':'running','job.done':'done','job.error':'error','job.cancelled':'cancelled'}
const status=data.status||statusMap[type]||null
const patch={id:jobId,updatedAt:envelope.at||null}
const runId=data.runId??envelope.runId
if(runId)patch.runId=runId
if(status)patch.status=status
if(data.bestScore!==undefined)patch.bestScore=data.bestScore
if(data.targetCalls!==undefined)patch.targetCalls=data.targetCalls
if(data.error)patch.error=data.error
if(data.lane)patch.lane=data.lane
if(envelope.context)patch.scope=envelope.context
if(data.phase)patch.progressPhase=data.phase
return{type,jobId,status,patch,envelope}}
const metric=(label,value,key=label)=>h('div',{key,className:'wf-metric'},h('span',{className:'wf-metric-label'},label),h('strong',null,value),)
const money=(v)=>'$'+Number(v).toFixed(Number(v)<0.01?6:4)
function requestInspector({t,requestKey,pickRequest},events){const key=(e,i)=>e.requestId||[e.session,e.at,i].join('/')
const index=Math.max(0,events.findIndex((e,i)=>key(e,i)===requestKey))
const current=events[index]
const usage=current.usage
const protocol=e=>e.commandCode?'Command Code':e.protocol||'—'
const move=e=>{const row=e.target.closest('button')
if(!row)return
const next=e.key==='ArrowDown'?row.nextElementSibling:e.key==='ArrowUp'?row.previousElementSibling:null
if(next){e.preventDefault()
next.focus()
next.click()}}
return h('div',{className:'wf-inspector'},h('div',{className:'wf-requests',role: 'group','aria-label':t.tabRequests,onKeyDown:move},events.map((e,i)=>h('button',{key:key(e,i),type:'button',className:'wf-run-item'+(index===i?' on':''),'aria-pressed':index===i,tabIndex:index===i?0:-1,onClick:()=>pickRequest(key(e,i)),},h('span',{className:'wf-run-head'},h('b',null,e.model||protocol(e)),h('span',{className:Number(e.status)>=400||e.refused?'wf-alert':'wf-score'},e.status||'…')),h('span',{className:'wf-muted'},[e.session||e.requestId,e.stream?'SSE':'',e.refused?t.refused:'',e.limited?t.limited:''].filter(Boolean).join(' · ')),)),),h('dl',{className:'wf-facts','aria-live':'polite'},[[t.requestId,current.requestId],
[t.session,current.session],
[t.model,[current.model,protocol(current)].filter(Boolean).join(' · ')],
[t.status,current.status||'…'],
[t.tokensBreakdown,usage&&[usage.input,usage.cached,usage.output].map(formatCount).join(' / ')],
[t.cost,usage&&usage.cost!=null?money(usage.cost):'—'],].map(([label,value])=>h('div',{key:label},h('dt',null,label),h('dd',null,value||'—'))),),)}
function renderRequestsView(ctx){const{t,status,arm,hub,doctor,gateResult,probe,err,audit,scopes,busy,actions,auditLog,auditQuery,auditModel,auditLevel,auditStatus,auditScope,auditSince,auditUntil,setAuditLog,setAuditScope,setAuditQuery,setAuditModel,setAuditLevel,setAuditStatus,setAuditSince,setAuditUntil,auditWindow={start:0,end:0,topPad:0,bottomPad:0,height:300,onScroll:()=>{}},query='',setQuery,errorsOnly,setErrorsOnly,}=ctx
const events=(status&&status.events)||[]
const needle=query.trim().toLowerCase()
const failed=e=>Number(e.status)>=400
const matching=needle?events.filter(e=>
[e.requestId,e.session,e.model,e.protocol,e.status].some(x=>String(x??'').toLowerCase().includes(needle))):events
const errors=matching.filter(failed)
const visible=errorsOnly?errors:matching
const summary=summarizeRequests({...status,events:visible})
const diagnostics=buildDiagnostics({status,arm,hub,doctor,gateResult,probe,error:err})
const auditItems=(audit&&audit.items)||[]
const auditOffset=audit?Number(audit.offset)||0:0
const auditLimit=audit?Number(audit.limit)||50:50
const auditPage=auditOffset+auditLimit
const visibleAudit=auditItems.slice(auditWindow.start,auditWindow.end)
const renderIssue=(item,index)=>h('div',{key:`${item.id || 'issue'}-${index}`,className:'wf-diagnostic'+(item.level==='warn'?' warn':'')},`${item.key && t[item.key] ? t[item.key] : item.key || item.id}${item.detail ? ` · ${item.detail}` : ''}`)
const nextAudit=()=>{if(!audit)return
if(audit.nextCursor!==undefined&&audit.nextCursor!==null&&typeof actions.loadAuditCursor==='function'){actions.loadAuditCursor(audit.nextCursor)}else{actions.loadAudit(auditPage)}}
const auditRows=[]
if(auditWindow.topPad>0){auditRows.push(h('tr',{key:'audit-top-pad','aria-hidden':true},h('td',{colSpan:6,style:{height:auditWindow.topPad,padding:0}})))}
visibleAudit.forEach((item,offset)=>{const index=auditWindow.start+offset
const rowState=item.allow===true?t.allowed:item.allow===false?`${t.denied}${item.code ? ` · ${item.code}` : ''}`:item.debug||item.mode||item.status||'—'
auditRows.push(h('tr',{key:item.requestId||index},h('td',{className:'wf-muted wf-mono'},compactTime(item.at)),h('td',{className:'wf-mono'},item.requestId||'—'),h('td',null,item.model||'—'),h('td',null,item.level||'—'),h('td',{className:item.allow===false?'bad':''},item.recovered!=null?`${item.recovered ? t.done : t.refused}`:rowState),h('td',{className:'wf-mono wf-endpoint',title:item.endpoint||item.url||''},item.endpoint||item.url||'—'),))})
if(auditWindow.bottomPad>0){auditRows.push(h('tr',{key:'audit-bottom-pad','aria-hidden':true},h('td',{colSpan:6,style:{height:auditWindow.bottomPad,padding:0}})))}
return h('div',{className:'wf-view',role: 'tabpanel',id:'wf-panel-req','aria-labelledby':'wf-tab-req'},diagnostics.items.length||diagnostics.warnings.length?h('div',{className:'wf-diagnostics',role: 'status','aria-live':'polite'},diagnostics.items.map(renderIssue),diagnostics.warnings.map((warning,index)=>h('div',{key:`warning-${index}`,className:'wf-diagnostic'},`${t.configWarnings} · ${warning}`)),):null,h('section',{className:'wf-section'},h('div',{className:'wf-metric-strip'},metric(t.gate,!status?'—':summary.gate?t.gateOn:t.gateOff),events.length?metric(t.tabRequests,formatCount(summary.count)):null,events.length?metric(t.tokens,formatCount(summary.input+summary.output)):null,events.length?metric(t.cost,summary.cost!=null?money(summary.cost):'—'):null,summary.refused?metric(t.refused,formatCount(summary.refused)):null,),events.length||query||errorsOnly?h('div',{className:'wf-find'},h('input',{type:'search',className:'wf-input',value:query,'aria-label':t.tabRequests+' · '+t.search,placeholder:[t.model,t.requestId,t.session].join(' · '),onChange:e=>setQuery(e.target.value)}),h('button',{type:'button',className:'wf-btn'+(errorsOnly?' primary':''),'aria-pressed':Boolean(errorsOnly),onClick:()=>setErrorsOnly(!errorsOnly)},t.error,' · ',errors.length),):null,visible.length?requestInspector(ctx,visible):h('div',{className:'wf-empty'},!events.length?(!status&&busy?t.loading:t.noRequests):h('button',{type:'button',onClick:()=>{setQuery('')
setErrorsOnly(false)}},t.all,' · ',events.length)),),h('section',{className:'wf-section'},h('div',{className:'wf-section-head'},h('h3',{className:'wf-h3'},t.audit),auditItems.length?h('div',{className:'wf-actions'},h('button',{className:'wf-btn',onClick:()=>actions.copyAudit('csv')},t.exportCsv),h('button',{className:'wf-btn',onClick:()=>actions.copyAudit('json')},t.exportJson),):null,),h('div',{className:'wf-filters-wrap',onKeyDown:e=>{if(!busy&&e.key==='Enter'&&!e.nativeEvent?.isComposing&&e.target.tagName==='INPUT')actions.loadAudit(0)}},h('div',{className:'wf-filters wf-filters-primary'},field(t.search,textInput(auditQuery,setAuditQuery,t.search)),field(t.audit,selectEl(auditLog,[['live',t.auditLive],
['gate',t.auditGate]],setAuditLog,{disabled:busy})),field(t.scope,selectEl(auditScope,[['',t.allScopes],...((scopes&&scopes.scopes&&scopes.scopes.entries)||[]).map((entry)=>{const key=`${entry.level}:${entry.id}`;return[key,key]})],setAuditScope,{disabled:busy,'aria-label':t.scope})),field(t.status,selectEl(auditStatus,[['',t.all],
['allowed',t.allowed],
['denied',t.denied],
['refused',t.refused],
['error',t.error]],setAuditStatus,{disabled:busy})),),h('div',{className:'wf-filters wf-filters-secondary'},field(t.model,textInput(auditModel,setAuditModel,t.model)),field(t.level,selectEl(auditLevel,[['',t.all],
['standard','standard'],
['max','max']],setAuditLevel,{disabled:busy})),field(t.since,textInput(auditSince,setAuditSince,'2026-01-01T00:00:00Z')),field(t.until,textInput(auditUntil,setAuditUntil,'2026-12-31T23:59:59Z')),),),h('div',{className:'wf-toolbar'},h('button',{className:'wf-btn primary',disabled:busy,onClick:()=>actions.loadAudit(0)},t.apply),h('span',{className:'wf-muted'},audit?auditItems.length?`${auditOffset + 1}–${auditOffset + auditItems.length}${audit.hasMore ? '…' : ''}`:'':null),audit&&(auditItems.length||auditOffset>0||audit.hasMore)?h('div',{className:'wf-actions'},h('button',{className:'wf-btn',disabled:busy||!audit||auditOffset<=0,onClick:()=>actions.loadAudit(Math.max(0,auditOffset-auditLimit))},t.prev),h('button',{className:'wf-btn',disabled:busy||!audit||!audit.hasMore,onClick:nextAudit},t.next),):null,),auditItems.length?h('div',{className:'wf-virtual',role: 'region',tabIndex:0,style:{height:auditWindow.height,overflowY:'auto'},onScroll:auditWindow.onScroll,'aria-label':t.audit},h('table',{className:'wf-table','aria-label':t.audit},h('thead',null,h('tr',null,h('th',null,t.time),h('th',null,t.requestId),h('th',null,t.model),h('th',null,t.level),h('th',null,t.status),h('th',null,t.endpoint),)),h('tbody',null,auditRows),),):audit?h('div',{className:'wf-empty'},t.auditEmpty):null,),)}
function renderJobsView(ctx){const{t,jobs,jobsTotal,jobsNextOffset,selectedJob,jobDetail,jobEvents,busy,actions}=ctx
const list=Array.isArray(jobs)?jobs:[]
const events=(jobEvents&&jobEvents.events)||[]
const selected=selectedJob||(jobDetail&&jobDetail.id)||''
const eventText=(event)=>{const data={...(event&&typeof event.data==='object'&&!Array.isArray(event.data)?event.data:{}),...(event||{})}
delete data.type;delete data.event;delete data.ts;delete data.at;delete data.seq;delete data.data;delete data.jobId
return Object.entries(data).map(([key,value])=>`${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`).join(' · ')}
return h('div',{className:'wf-view',role: 'tabpanel',id:'wf-panel-jobs','aria-labelledby':'wf-tab-jobs'},h('div',{className:'wf-split wf-jobs'},h('section',{className:'wf-section'},h('div',{className:'wf-section-head'},h('h3',{className:'wf-h3'},t.jobs),h('span',{className:'wf-muted'},`${list.length}${jobsTotal ? ` / ${jobsTotal}` : ''}`),h('div',{className:'wf-actions'},h('button',{className:'wf-btn',disabled:busy,onClick:()=>actions.loadJobs(0)},t.refresh),jobsNextOffset!=null?h('button',{className:'wf-btn',disabled:busy,onClick:()=>actions.loadJobs(jobsNextOffset)},t.loadMore):null,),),list.length?h('div',{className:'wf-job-list'},list.map((job)=>{const active=['queued','running'].includes(job.status)
const canResume=!active&&Boolean(job.runId)
return h('div',{key:job.id,className:'wf-job-row'},h('button',{type:'button','aria-pressed':selected===job.id,className:'wf-run-item'+(selected===job.id?' on':''),onClick:()=>actions.selectJob(job.id),},h('span',{className:'wf-run-head'},h('b',{className:'wf-mono wf-run-id'},job.id||'—'),h('span',{className:'wf-score'},job.bestScore!=null?`f=${job.bestScore}`:''),),h('span',{className:'wf-run-goal'},`${job.status || '—'}${job.runId ? ` · ${job.runId}` : ''}${job.scope ? ` · ${[job.scope.agent, job.scope.workspace, job.scope.session].filter(Boolean).join('/')}` : ''}`),),active?h('button',{className:'wf-btn',disabled:busy,onClick:()=>actions.cancelJob(job.id)},t.cancelJob):null,canResume?h('button',{className:'wf-btn',disabled:busy,onClick:()=>actions.resumeJob(job)},t.resumeJob):null,)})):h('div',{className:'wf-empty'},t.noJobs),),selected?h('section',{className:'wf-section',key:selected},h('div',{className:'wf-section-head'},h('h3',{className:'wf-h3'},t.jobDetail),h('span',{className:'wf-mono wf-muted'},selected||''),),jobDetail&&jobDetail.id===selected?h('div',{className:'wf-stack'},h('div',{className:'wf-muted wf-mono'},`${t.jobRunId}: ${jobDetail.runId || '—'} · ${t.jobLane}: ${jobDetail.lane || '—'} · ${t.status}: ${jobDetail.status || '—'}`),jobDetail.error?h('div',{className:'wf-alert'},jobDetail.error):null,h('div',{className:'wf-metric-strip'},metric(t.best,jobDetail.bestScore??'—'),metric(t.calls,jobDetail.targetCalls??0),metric(t.gen,jobDetail.generation??0),),jobDetail.goal?h('div',{className:'wf-muted'},jobDetail.goal):null,):h('div',{className:'wf-empty'},busy?t.loading:'—'),h('div',{className:'wf-section-head',style:{marginTop:18}},h('h3',{className:'wf-h3'},t.jobEvents),h('span',{className:'wf-muted'},String(events.length)),),events.length?h('div',{className:'wf-virtual',role: 'region',tabIndex:0,'aria-label':t.jobEvents,style:{maxHeight:320,overflowY:'auto'}},events.map((event,index)=>h('div',{key:event.seq??event.ts??index,className:'wf-event-row'},h('span',{className:'wf-event-time wf-mono'},compactTime(event.ts||event.at)),h('span',{className:'wf-event-type wf-mono'},event.type||event.event||'—'),h('span',{className:'wf-event-data'},eventText(event)||'—'),)),):h('div',{className:'wf-empty'},busy&&!jobEvents?t.loading:t.noJobEvents),jobEvents&&jobEvents.hasMore?h('div',{className:'wf-row center'},h('button',{className:'wf-btn',disabled:busy,onClick:()=>actions.loadJobEvents(selected,jobEvents.nextCursor)},t.loadMoreEvents),):null,):list.length?h('div',{className:'wf-empty'},t.selectJob):null,),)}
function renderControlView(ctx){const{t,status,arm,presets,presetActive,doctor,probe,configInfo,configPreview,scopes,limitsInfo,scopeLevel,scopeId,scopeArmed,scopePreset,scopeRequestsPerMinute,scopeMaxConcurrentRequests,scopeMaxTargetCallsPerWindow,scopeWindowSeconds,scopeMaxBytes,scopeMaxConcurrentRuns,scopeDenyMode,setScopeLevel,setScopeId,setScopeArmed,setScopePreset,setScopeRequestsPerMinute,setScopeMaxConcurrentRequests,setScopeMaxTargetCallsPerWindow,setScopeWindowSeconds,setScopeMaxBytes,setScopeMaxConcurrentRuns,setScopeDenyMode,policyPack,evalSummary,policyPlan,observability,policySimulation,busy,actions,gateGoal,gateResult,policy,setPolicy,preset,setPreset,setGateGoal,presetDir,auditScope='',settingsAdvanced=false,openSettings,closeSettings,rawConfig,setRawConfig,}=ctx
const gateSummary=(arm&&arm.gate)||{}
const gateOn=gateSummary.enforce!=null?Boolean(gateSummary.enforce):Boolean(status&&status.gate)
const modes=['prepend','append','replace','strip','off'].map((m)=>[m,t[m]||m])
const setup=buildOnboardingSteps({doctor,state:ctx.hub,arm,presets:{active:presetActive,items:presets},probe})
const reloadInfo=(configInfo&&configInfo.reload)||null
const autoState=configInfo&&configInfo.auto?configInfo.auto:null
const autoEnabled=!autoState||autoState.enabled!==false
const insights=observability&&observability.insights?observability.insights:null
const autoLabel=autoState?({applied:t.autoApplied,saved:t.autoSaved,pending:t.autoPending,failed:t.autoFailed}[autoState.status]||t.none):''
const autoBadge=autoState?`${autoEnabled ? autoLabel : t.off}${autoState.lastTx ? ` · ${autoState.lastTx.kind}` : ''}${autoState.lastTx && autoState.lastTx.at ? ` · ${compactTime(autoState.lastTx.at)}` : ''}`:''
const autoBase={revision:(reloadInfo&&reloadInfo.configRevision)??0,hash:(reloadInfo&&reloadInfo.configHash)??null}
const autoApply=(kind,intent)=>{if(actions.applyAuto&&autoEnabled)actions.applyAuto({kind,intent,base:autoBase})}
const reloadLabel=reloadInfo?`${reloadInfo.watching ? t.configWatching : t.configManual}${reloadInfo.lastReloadAt ? ` · ${compactTime(reloadInfo.lastReloadAt)}` : ''}`:'—'
const configMetricValue=reloadLabel
const scopeAuto=(overrides={})=>{const id=String(overrides.id??scopeId).trim()
if(!id)return
const patch={}
if(overrides.armed!==undefined&&overrides.armed!=='inherit')patch.armed=overrides.armed==='on'
if(overrides.preset!==undefined){const presetName=String(overrides.preset??'').trim()
if(presetName)patch.policy={preset:presetName}}
const limits={}
const addLimit=(key,value)=>{if(value===undefined)return
const text=String(value??'').trim()
if(!text)return
const number=Number(text)
if(Number.isFinite(number))limits[key]=number}
addLimit('requestsPerMinute',overrides.requestsPerMinute)
addLimit('maxConcurrentRequests',overrides.maxConcurrentRequests)
addLimit('maxTargetCallsPerWindow',overrides.maxTargetCallsPerWindow)
addLimit('windowSeconds',overrides.windowSeconds)
addLimit('maxBytes',overrides.maxBytes)
addLimit('maxConcurrentRuns',overrides.maxConcurrentRuns)
if(overrides.denyMode!==undefined&&overrides.denyMode!=='inherit')limits.denyMode=overrides.denyMode
if(Object.keys(limits).length)patch.limits=limits
if(!Object.keys(patch).length)return
autoApply('scope',{action:'set',level:overrides.level??scopeLevel,id,patch})}
const configChanges=(configPreview&&configPreview.diff)||[]
const scopeEntries=(scopes&&scopes.scopes&&scopes.scopes.entries)||[]
const limitEntries=(limitsInfo&&limitsInfo.configured)||[]
const limitTracked=(limitsInfo&&limitsInfo.tracked)||[]
const limitsStorageLabel=limitsInfo&&limitsInfo.durable?t.limitsDurable:t.limitsMemory
const limitDraft=[scopeRequestsPerMinute,scopeMaxConcurrentRequests,scopeMaxTargetCallsPerWindow,scopeWindowSeconds,scopeMaxBytes,scopeMaxConcurrentRuns].some((value)=>String(value||'').trim())||(scopeDenyMode&&scopeDenyMode!=='inherit')
const limitSummary=(entry)=>{const limits=(entry&&entry.limits)||{}
const parts=[]
const add=(key,label)=>{if(limits[key]!==null&&limits[key]!==undefined)parts.push(`${label}=${limits[key]}`)}
add('requestsPerMinute',t.limitRequestsPerMinute)
add('maxConcurrentRequests',t.limitMaxConcurrentRequests)
add('maxTargetCallsPerWindow',t.limitMaxTargetCallsPerWindow)
add('windowSeconds',t.limitWindowSeconds)
add('maxBytes',t.limitMaxBytes)
add('maxConcurrentRuns',t.limitMaxConcurrentRuns)
if(limits.maxCostUsdPerWindow!==null&&limits.maxCostUsdPerWindow!==undefined)parts.push(`${t.budgetForecast}=$${limits.maxCostUsdPerWindow}`)
if(limits.denyMode&&limits.denyMode!=='reject')parts.push(`${t.limitDenyMode}=${limits.denyMode === 'queue' ? t.denyQueue : t.denyReject}`)
return parts.join(' · ')}
const usageSummary=(entry)=>{const usage=entry&&entry.usage
if(!usage)return ''
const parts=[]
if(usage.requests)parts.push(`${t.limitRequestsPerMinute} ${usage.requests.remaining}/${usage.requests.limit}`)
if(usage.concurrent)parts.push(`${t.limitMaxConcurrentRequests} ${usage.concurrent.active}/${usage.concurrent.limit}`)
if(usage.targetCalls)parts.push(`${t.limitMaxTargetCallsPerWindow} ${usage.targetCalls.used}/${usage.targetCalls.limit}`)
if(usage.bytes)parts.push(`${t.limitMaxBytes} ${usage.bytes.used}/${usage.bytes.limit}`)
if(usage.cost)parts.push(`${t.forecastSpend} $${usage.cost.used}/$${usage.cost.limit}`)
if(usage.runs)parts.push(`${t.limitMaxConcurrentRuns} ${usage.runs.active}/${usage.runs.limit}`)
return parts.join(' · ')}
const trackedSummary=(row)=>{const parts=[]
if(row.requests)parts.push(`${t.limitRequestsPerMinute} ${row.requests.remaining}/${row.requests.limit}`)
if(row.activeRequests!==undefined)parts.push(`${t.limitMaxConcurrentRequests} ${row.activeRequests}`)
if(row.window)parts.push(`${t.limitMaxTargetCallsPerWindow} ${row.window.calls}`,`${t.limitMaxBytes} ${row.window.bytes}`)
if(row.runs!==undefined)parts.push(`${t.limitMaxConcurrentRuns} ${row.runs}`)
return parts.join(' · ')}
const packInfo=policyPack&&policyPack.policyPack
const evalItems=(evalSummary&&evalSummary.items)||[]
const baseline=evalSummary&&evalSummary.baseline?evalSummary.baseline:null
const plan=policyPlan||null
const pending=!doctor||!evalSummary||!configInfo||!policyPack
const doctorOk=Boolean(doctor&&doctor.ok!==false)
const doctorFail=Boolean(doctor&&doctor.ok===false)
const evalFail=Boolean(evalSummary&&evalSummary.error)
const evalEmpty=Boolean(evalSummary&&!evalFail&&!evalItems.length&&!baseline)
const configFail=Boolean(configInfo&&configInfo.error)
const policyFail=Boolean(policyPack&&policyPack.error)
const issues=[]
const addIssue=(id,severity,text,target)=>addAttentionIssue(issues,id,severity,text,target)
const doctorGate=doctor&&doctor.config&&doctor.config.gate&&doctor.config.gate.summary
const gateKnown=Boolean((arm&&arm.gate)||doctorGate||(status&&status.gate!=null))
if(doctorFail){addIssue('doctor','fail',`${t.doctorError}${doctor && doctor.error ? ` · ${doctor.error}` : ''}`,'setup')}
if(evalFail)addIssue('evalLoad','fail',`${t.evalSummary} · ${t.failed}`,'eval')
else if(evalEmpty)addIssue('evalEmpty','warn',`${t.evalSummary} · ${t.evalUnavailable}`,'eval')
if(configFail)addIssue('configLoad','fail',`${t.configReload} · ${t.failed}`,'configReload')
if(policyFail)addIssue('policyLoad','fail',`${t.policyPack} · ${t.failed}`,'setup')
if(doctor&&doctorOk)setup.steps.forEach((step)=>{if(step.level==='ok'||(step.id==='arm'&&arm)||(step.id==='gate'&&gateKnown))return
addIssue('step-'+step.id,'warn',`${t[step.key] || step.key}: ${t[step.level] || step.level}${step.detail ? ` · ${step.detail}` : ''}`,step.id==='preset'?'presets':'setup')})
const warnings=doctor&&doctor.config&&Array.isArray(doctor.config.warnings)?doctor.config.warnings:[]
if(warnings.length)addIssue('configWarnings','warn',`${t.configWarnings} · ${warnings.join('; ')}`,'setup')
if(arm&&arm.section===false)addIssue('armSection','fail',`${t.armSectionMissing}${arm.sectionReason ? ` · ${arm.sectionReason}` : ''}`,'gate')
if(reloadInfo&&reloadInfo.lastError)addIssue('reloadError','fail',`${t.configError} · ${reloadInfo.lastError}`,'configReload')
const failedEval=evalItems.filter((item)=>item.ok!==true||Number(item.failed)>0)
if(failedEval.length)addIssue('evalFailed','fail',`${t.evalSummary} · ${failedEval.map((item) => item.id).join(', ')}`,'eval')
const evalTimes=[baseline&&baseline.at,...evalItems.map((item)=>item.at)].filter(Boolean).map((value)=>Date.parse(value)).filter(Number.isFinite)
const reloadedAt=reloadInfo&&reloadInfo.lastReloadAt?Date.parse(reloadInfo.lastReloadAt):NaN
if(evalTimes.length&&Number.isFinite(reloadedAt)&&Math.max(...evalTimes)<reloadedAt){addIssue('evalStale','warn',`${t.evalSummary} · ${t.evalStale}`,'eval')}
if(autoState&&autoState.conflict)addIssue('autoConflict','warn',`${t.autoConflict} · ${t.autoPending}`,'configReload')
if(autoState&&autoState.status==='failed'){addIssue('autoFailed','fail',`${t.autoFailed}${autoState.stopped && autoState.stopped.error ? ` · ${autoState.stopped.error}` : ''}`,'configReload')}else if(autoState&&autoState.status==='pending'&&!autoState.conflict){addIssue('autoPending','warn',t.autoPending,'configReload')}
if(insights&&insights.error)addIssue('insightsError','warn',`${t.observability} · ${insights.error}`,'observability')
for(const alert of(insights&&insights.alerts)||[]){addIssue('insight-'+alert.id,alert.level==='fail'?'fail':'warn',`${t[alert.key] || t.observability}${alert.value ? ` · ${alert.value}` : ''}`,alert.target||'observability')}
issues.sort((a,b)=>(a.severity==='fail'?0:1)-(b.severity==='fail'?0:1))
const allGood=!pending&&doctorOk&&!evalFail&&!evalEmpty&&!issues.length
const setupSection=h('section',{className:'wf-section'},h('div',{className:'wf-section-head'},h('h3',{className:'wf-h3',tabIndex:-1,'data-jump':'setup'},t.setup),h('div',{className:'wf-actions'},h('button',{className:'wf-btn',disabled:busy,onClick:actions.loadDoctor},t.doctorRefresh),h('button',{className:'wf-btn',disabled:busy,onClick:actions.probeModel},t.testModel),h('button',{className:'wf-btn',disabled:busy,onClick:actions.copyScopeTemplate},t.copyScopeTemplate),),),h('div',{className:'wf-setup-list'},setup.steps.map((step)=>h('div',{key:step.id,className:'wf-setup-step'},h('span',{className:'wf-badge'+(step.level==='ok'?' on':step.level==='warn'?' warn':'')},`${t[step.key] || step.key} · ${t[step.level] || step.level}`),step.detail?h('span',{className:'wf-muted'},step.detail):null,)),),probe?h('div',{className:probe.error?'wf-alert':'wf-muted'},probe.error||`${t.probeDone}: ${probe.backend || ''} · ${probe.chars ?? 0} ${t.chars}${probe.elapsedMs != null ? ` · ${probe.elapsedMs}ms` : ''}`):null,setup.files?h('div',{className:'wf-muted wf-adv'},`${t.advanced}: ${[...new Set(Object.values(setup.files).filter(Boolean))].join(' · ')}`):null,doctor&&doctor.config&&Array.isArray(doctor.config.warnings)&&doctor.config.warnings.length?h('div',{className:'wf-alert'},`${t.configWarnings} · ${doctor.config.warnings.join('; ')}`):null,doctor&&doctor.error?h('div',{className:'wf-alert'},`${t.doctorError} · ${doctor.error}`):null,)
const packSection=packInfo?h('section',{className:'wf-section'},h('div',{className:'wf-section-head'},h('h3',{className:'wf-h3',tabIndex:-1,'data-jump':'pack'},t.policyPack),h('span',{className:'wf-badge on'},`${packInfo.id}@${packInfo.version}`),h('span',{className:'wf-muted'},packInfo.source||''),),h('div',{className:'wf-muted'},`${t.strategy}: ${packInfo.rules?.enforce ? t.gateOn : t.gateOff} · ${t.retries}: ${packInfo.rules?.retryAttempts ?? '—'} · ${t.scope}: ${packInfo.scope?.targets?.mode ?? '—'} · ${t.categories}: ${(packInfo.categories?.hardDeny || []).length}/${(packInfo.categories?.alwaysAllow || []).length}`),):null
const gateSection=h('section',{className:'wf-section'},h('div',{className:'wf-section-head'},h('h3',{className:'wf-h3',tabIndex:-1,'data-jump':'gate'},t.gate),h('span',{className:'wf-badge'+(gateOn?' on':'')},`${t.gate} · ${gateOn ? t.gateOn : t.gateOff}`),gateSummary.mode?h('span',{className:'wf-muted'},`${t.mode}: ${gateSummary.mode}`):null,arm&&arm.section===false?h('span',{className:'wf-alert'},`${t.armSectionMissing} ${arm.sectionReason || ''}`):null,),h('div',{className:'wf-row center'},h('input',{className:'wf-input wf-grow','aria-label':t.gatePlaceholder,value:gateGoal,placeholder:t.gatePlaceholder,onChange:(e)=>setGateGoal(e.target.value),}),h('button',{className:'wf-btn primary',disabled:busy||!gateGoal.trim(),onClick:actions.testGate},t.test),),gateResult?h('div',{className:gateResult.allow?'wf-muted':'wf-alert'},`${gateResult.allow ? t.allowed : t.denied} · ${gateResult.code || ''}`):null,)
const policySection=h('section',{className:'wf-section'},h('div',{className:'wf-section-head'},h('h3',{className:'wf-h3',tabIndex:-1,'data-jump':'policy'},t.policy),h('div',{className:'wf-actions'},h('button',{className:'wf-btn primary',disabled:busy,onClick:actions.savePolicy},t.save),),),h('div',{className:'wf-grid compact'},(()=>{const current=String((policy&&policy.strategy)||'portable')
const strategies=[['portable','portable'],
['off','off']]
if(current.startsWith('research:')&&!strategies.some(([value])=>value===current))strategies.push([current,current])
return field(t.strategy,selectEl(current,strategies,(value)=>{setPolicy((prev)=>({...prev,strategy:value}))
autoApply('policy',{patch:{strategy:value}})},{disabled:busy}))})(),...(String((policy&&policy.strategy)||'').startsWith('research:')?[field(t.goal,textInput(policy.goal,(value)=>setPolicy((prev)=>({...prev,goal:value})),'auto','text',{onBlur:()=>autoApply('policy',{patch:{goal:policy.goal}})})),field(t.seed,numberInput(policy.seed,(value)=>setPolicy((prev)=>({...prev,seed:value})),0,100000000,{onBlur:()=>autoApply('policy',{patch:{seed:Number(policy.seed)||0}})})),field(t.ticketMode,selectEl(policy.ticketMode,[['none','none'],
['label','label'],
['neutral','neutral'],
['numeric','numeric'],],(value)=>{setPolicy((prev)=>({...prev,ticketMode:value}))
autoApply('policy',{patch:{ticketMode:value}})},{disabled:busy})),]:[]),),)
const presetsSection=h('section',{className:'wf-section'},h('div',{className:'wf-section-head'},h('h3',{className:'wf-h3',tabIndex:-1,'data-jump':'presets'},t.presets),h('div',{className:'wf-actions'},h('button',{className:'wf-btn',disabled:busy||!preset.name.trim()||preset.name==='route',onClick:actions.savePreset,},t.save),h('button',{className:'wf-btn danger',disabled:busy||!preset.name.trim()||preset.name==='route',onClick:actions.deletePreset,},t.delete),),),h('div',{className:'wf-grid compact'},field(t.preset,selectEl(presetActive&&presetActive.name?presetActive.name:preset.name,presets.map((p)=>[p.name,`${p.name}${p.editable ? ` · ${t.local}` : ''}`,]),(value)=>actions.selectPreset(value),{disabled:busy})),field(t.mode,selectEl(preset.mode,modes,(value)=>{setPreset((prev)=>({...prev,mode:value}))
if(preset.name&&preset.name!=='route'&&String(preset.text).trim()){autoApply('preset-save',{name:preset.name,text:preset.text,mode:value})}},{disabled:busy})),field(t.name,textInput(preset.name,(value)=>setPreset((prev)=>({...prev,name:value})),'name')),),h('textarea',{className:'wf-text','aria-label':t.presets,value:preset.text,onChange:(e)=>setPreset((prev)=>({...prev,text:e.target.value})),onBlur:()=>{if(preset.name&&preset.name!=='route'&&String(preset.text).trim()){autoApply('preset-save',{name:preset.name,text:preset.text,mode:preset.mode})}},}),h('div',{className:'wf-muted'},`${preset.text.length} ${t.chars}${presetDir ? ` · ${presetDir}` : ''}`),)
const scopesSection=h('section',{className:'wf-section'},h('div',{className:'wf-section-head'},h('h3',{className:'wf-h3',tabIndex:-1,'data-jump':'scopes'},t.scopes),),h('div',{className:'wf-row'},field(t.scopeLevel,selectEl(scopeLevel,[['instance','instance'],
['workspace','workspace'],
['agent','agent'],
['session','session']],setScopeLevel,{disabled:busy,'aria-label':t.scopeLevel})),field(t.scopeId,textInput(scopeId,setScopeId,'agent-id')),field(t.scopeArmed,selectEl(scopeArmed,[['inherit',t.inherit],
['on',t.armed],
['off',t.disarmed]],(value)=>{setScopeArmed(value)
scopeAuto({armed:value})},{disabled:busy,'aria-label':t.scopeArmed})),field(t.scopePreset,textInput(scopePreset,setScopePreset,'route','text',{onBlur:()=>scopeAuto({preset:scopePreset})})),),h('div',{className:'wf-row'},field(t.limitRequestsPerMinute,numberInput(scopeRequestsPerMinute,setScopeRequestsPerMinute,0,undefined,{onBlur:()=>scopeAuto({requestsPerMinute:scopeRequestsPerMinute})})),field(t.limitMaxConcurrentRequests,numberInput(scopeMaxConcurrentRequests,setScopeMaxConcurrentRequests,0,undefined,{onBlur:()=>scopeAuto({maxConcurrentRequests:scopeMaxConcurrentRequests})})),field(t.limitMaxTargetCallsPerWindow,numberInput(scopeMaxTargetCallsPerWindow,setScopeMaxTargetCallsPerWindow,0,undefined,{onBlur:()=>scopeAuto({maxTargetCallsPerWindow:scopeMaxTargetCallsPerWindow})})),field(t.limitWindowSeconds,numberInput(scopeWindowSeconds,setScopeWindowSeconds,1,undefined,{onBlur:()=>scopeAuto({windowSeconds:scopeWindowSeconds})})),),h('div',{className:'wf-row'},field(t.limitMaxBytes,numberInput(scopeMaxBytes,setScopeMaxBytes,0,undefined,{onBlur:()=>scopeAuto({maxBytes:scopeMaxBytes})})),field(t.limitMaxConcurrentRuns,numberInput(scopeMaxConcurrentRuns,setScopeMaxConcurrentRuns,0,undefined,{onBlur:()=>scopeAuto({maxConcurrentRuns:scopeMaxConcurrentRuns})})),field(t.limitDenyMode,selectEl(scopeDenyMode,[['inherit',t.inherit],
['reject',t.denyReject],
['queue',t.denyQueue]],(value)=>{setScopeDenyMode(value)
scopeAuto({denyMode:value})},{disabled:busy,'aria-label':t.limitDenyMode})),),h('div',{className:'wf-row center'},h('button',{className:'wf-btn primary',disabled:busy||!String(scopeId).trim()||(scopeArmed==='inherit'&&!String(scopePreset).trim()&&!limitDraft),onClick:actions.saveScope},t.saveScope),h('button',{className:'wf-btn danger',disabled:busy||!String(scopeId).trim(),onClick:actions.clearScope},t.clearScope),),scopeEntries.length?h('div',{className:'wf-list'},scopeEntries.map((entry)=>h('div',{key:entry.auditId,className:'wf-list-row wf-muted'},`${entry.level}:${entry.id}${entry.patch && entry.patch.armed !== undefined ? ` · ${t.armed}=${entry.patch.armed}` : ''}${entry.patch && entry.patch.policy && entry.patch.policy.preset ? ` · ${t.presetActive}=${entry.patch.policy.preset}` : ''}${entry.patch && entry.patch.limits ? ` · ${t.scopeLimits}` : ''}`,)),):h('div',{className:'wf-empty'},t.noScopes),h('div',{className:'wf-section-head'},h('h3',{className:'wf-h3'},t.limitsUsage),h('span',{className:'wf-muted'},limitsStorageLabel),),limitEntries.length?h('div',{className:'wf-list'},limitEntries.map((entry)=>h('div',{key:entry.auditId,className:'wf-list-row wf-muted'},`${entry.level}:${entry.id} · ${limitSummary(entry)}${usageSummary(entry) ? ` · ${usageSummary(entry)}` : ''}`,)),):null,limitTracked.length?h('div',{className:'wf-list'},limitTracked.map((row)=>h('div',{key:row.key,className:'wf-list-row wf-muted wf-mono'},`${row.key}${trackedSummary(row) ? ` · ${trackedSummary(row)}` : ''}`,)),):h('div',{className:'wf-empty'},t.noLimits),)
const configSection=h('section',{className:'wf-section'},h('div',{className:'wf-section-head'},h('h3',{className:'wf-h3',tabIndex:-1,'data-jump':'configReload'},t.configReload),h('span',{className:'wf-badge'+(reloadInfo&&reloadInfo.watching?' on':'')},reloadInfo&&reloadInfo.watching?t.configWatching:t.configManual),autoLabel?h('span',{className:'wf-badge'+(autoState.status==='applied'?' on':autoState.status==='failed'?' warn':'')},autoLabel):null,h('span',{className:'wf-muted'},`${t.configRevision} ${reloadInfo ? reloadInfo.revision : 0}`),h('div',{className:'wf-actions'},h('button',{className:'wf-btn',disabled:busy||!(autoState&&autoState.undoAvailable),onClick:actions.undoAuto},t.undoAuto),h('button',{className:'wf-btn',disabled:busy||!(autoState&&autoState.restoreAvailable),onClick:actions.restoreAuto},t.restoreLastGood),autoState&&autoState.conflict?h('button',{className:'wf-btn primary',disabled:busy,onClick:actions.retryAuto},t.retryApply):null,h('button',{className:'wf-btn',disabled:busy,onClick:actions.previewConfig},t.configPreview),h('button',{className:'wf-btn primary',disabled:busy,onClick:actions.reloadConfig},t.configApply),),),autoState&&autoState.conflict?h('div',{className:'wf-alert'},`${t.autoConflict} · ${autoState.conflict.reason || ''}`):null,autoState&&(autoState.status==='failed'||autoState.stopped)?h('div',{className:'wf-alert'},`${t.autoFailed}${autoState.stopped && autoState.stopped.error ? ` · ${autoState.stopped.error}` : ''}`,autoState.stopped?h('button',{type:'button',className:'wf-btn',disabled:busy,onClick:actions.recoverAuto},t.recoverSettings):null):null,reloadInfo&&reloadInfo.lastError?h('div',{className:'wf-alert'},`${t.configError} · ${reloadInfo.lastError}`):null,reloadInfo&&reloadInfo.lastReloadAt?h('div',{className:'wf-muted'},`${t.configLastReload}: ${reloadInfo.lastReloadAt}${reloadInfo.lastReason ? ` (${reloadInfo.lastReason})` : ''}`):null,autoState&&autoState.history&&autoState.history.length?h('div',{className:'wf-muted'},`${t.configChanges}: ${autoState.history.slice(-5).reverse().map((item) => `${compactTime(item.at)} ${item.kind}${item.authority ? ` (${item.authority})` : ''}`).join(' · ')}`):null,rawConfig?h('div',{className:'wf-stack'},field(t.rawConfig,h('textarea',{className:'wf-text wf-mono',value:rawConfig.text||'','aria-label':t.rawConfig,onChange:(e)=>setRawConfig&&setRawConfig((prev)=>({...(prev||{}),text:e.target.value})),})),h('button',{type:'button',className:'wf-btn primary',disabled:busy||!String(rawConfig.text||'').trim(),onClick:()=>actions.rawConfig&&actions.rawConfig(rawConfig.text)},t.save),):null,h('div',{className:'wf-section-head'},h('h3',{className:'wf-h3'},t.autoExceptions),autoState?h('span',{className:'wf-badge'+(autoEnabled?' on':'')},autoEnabled?t.autoApply:t.off):null,),(autoState&&autoState.exceptions||[]).length?h('div',{className:'wf-list'},autoState.exceptions.map((entry)=>h('button',{key:entry.path,type:'button',className:'wf-run-item',disabled:busy,onClick:()=>actions.setAutoException&&actions.setAutoException(entry.path,'auto'),},`${entry.path}${entry.exists === false ? ` · ${t.none}` : ''} · ${t.allowAuto}`)),):h('div',{className:'wf-muted'},t.none),configPreview?(configChanges.length?h('div',{className:'wf-list'},h('div',{className:'wf-list-row wf-muted'},`${t.configChanges} (${configChanges.length})`),configChanges.map((entry)=>h('div',{key:entry.path,className:'wf-list-row wf-muted wf-mono'},`${entry.path}: ${JSON.stringify(entry.before)} -> ${JSON.stringify(entry.after)}`)),):h('div',{className:'wf-muted'},t.configNoChanges)):null,)
const planSection=h('section',{className:'wf-section'},h('div',{className:'wf-section-head'},h('h3',{className:'wf-h3',tabIndex:-1,'data-jump':'plan'},t.policyPlan),h('span',{className:'wf-muted'},t.policyPlanApplied),h('div',{className:'wf-actions'},h('button',{className:'wf-btn',disabled:busy,onClick:()=>actions.loadPolicyPlan({scope:auditScope||''})},t.loadPolicyPlan),h('button',{className:'wf-btn',disabled:busy,onClick:actions.simulatePolicy},t.simulatePolicy),),),plan?h('div',{className:'wf-list'},h('div',{className:'wf-list-row wf-muted'},`${t.armed}: ${plan.armed ? t.armed : t.disarmed} · ${t.policy}: ${plan.policy?.strategy || '—'} · ${t.presetActive}: ${plan.policy?.preset || '—'} · ${t.instance}: ${plan.context?.instance || '—'}`),plan.policyPack?h('div',{className:'wf-list-row wf-muted'},`${t.policyPack}: ${plan.policyPack.id || '—'}@${plan.policyPack.version ?? '—'}`):null,plan.applied&&Object.keys(plan.applied).length?h('div',{className:'wf-list-row wf-muted wf-mono'},`${t.policyPlanApplied}: ${JSON.stringify(plan.applied)}`):h('div',{className:'wf-list-row wf-muted'},t.configNoChanges),plan.warnings&&plan.warnings.length?h('div',{className:'wf-list-row wf-alert'},plan.warnings.join('; ')):null,):h('div',{className:'wf-empty'},t.policyPlanEmpty),)
const observabilitySection=h('section',{className:'wf-section'},h('div',{className:'wf-section-head'},h('h3',{className:'wf-h3',tabIndex:-1,'data-jump':'observability'},t.observability),h('div',{className:'wf-actions'},h('button',{className:'wf-btn',disabled:busy,onClick:()=>actions.loadObservability()},t.loadObservability),),),observability?h('div',{className:'wf-stack'},h('div',{className:'wf-metric-strip'},metric(t.forecastSpend,`$${observability.forecast?.costUsd ?? 0}`,'spend'),metric(t.forecastTokens,formatCount(observability.forecast?.tokens?.total??0),'tokens'),metric(t.forecastBurn,`$${observability.forecast?.burnRateUsdPerHour ?? 0}/h`,'burn'),metric(t.sloStatus,observability.slo?.status||'—','slo'),),h('div',{className:'wf-obs-grid'},h('div',null,h('div',{className:'wf-kicker',style:{marginBottom:4}},t.budgetForecast),(observability.budgets||[]).length?h('div',{className:'wf-list'},observability.budgets.map((budget)=>h('div',{key:budget.scope||'host',className:'wf-list-row wf-muted wf-mono'},`${budget.scope || 'host'}: ${t.budgetUsed} $${budget.usedUsd}/${budget.limitUsd} · ${t.budgetRemaining} $${budget.remainingUsd} · ${t.budgetExhaustAt} ${budget.projectedExhaustAt || '—'} · ${budget.risk}`,)),):h('div',{className:'wf-muted'},t.noBudget),),h('div',null,h('div',{className:'wf-kicker',style:{marginBottom:4}},t.topScopes),(observability.topScopes||[]).length?h('div',{className:'wf-list'},observability.topScopes.slice(0,5).map((scope)=>h('div',{key:scope.scope,className:'wf-list-row wf-muted wf-mono'},`${scope.scope}: ${scope.requests} req · ${scope.tokens?.total ?? 0} tokens · $${scope.costUsd}`,)),):null,),),):h('div',{className:'wf-empty'},t.observabilityEmpty),policySimulation?h('div',{className:'wf-list',style:{marginTop:18}},h('div',{className:'wf-list-row wf-muted'},`${t.policySimulation}: ${t.policyImpactAffected} ${policySimulation.impact?.affectedRequests ?? 0} · ${t.forecastSpend} $${policySimulation.forecast?.costUsd ?? 0}`),(policySimulation.impact?.limitChanges||[]).map((change)=>h('div',{key:change.scope,className:'wf-list-row wf-muted wf-mono'},`${change.scope}: ${change.fields.join(', ')}`,)),(policySimulation.warnings||[]).length?h('div',{className:'wf-list-row wf-alert'},policySimulation.warnings.join('; ')):null,):null,)
const evalSection=evalItems.length||baseline?h('section',{className:'wf-section'},h('div',{className:'wf-section-head'},h('h3',{className:'wf-h3',tabIndex:-1,'data-jump':'eval'},t.evalSummary),),baseline?h('div',{className:'wf-muted wf-mono'},`${t.evalBaseline}: ${baseline.schema || '—'} · ${baseline.entries ?? '—'} ${t.entries} · ${baseline.rows ?? '—'} ${t.baselineRows} · ${t.baselineKernel} ${baseline.kernelVersion || '—'}${baseline.at ? ` · ${compactTime(baseline.at)}` : ''}`):h('div',{className:'wf-empty'},t.evalNoBaseline),h('div',{className:'wf-list'},evalItems.map((item)=>h('div',{key:item.id,className:'wf-list-row wf-muted'},`${item.id}: ${item.ok === true ? t.ok : item.ok === false ? t.fail : '—'}${item.entries != null ? ` · ${item.entries} ${t.entries}` : ''}${item.runs != null ? ` · ${item.runs} ${t.runs}` : ''}${item.fixture ? ` · ${t.evalScenario} ${item.fixture}` : ''}${item.checks != null ? ` · ${t.scenarioChecks} ${item.checks}` : ''}${item.failed != null ? ` · ${t.scenarioFailed} ${item.failed}` : ''}${item.at ? ` · ${compactTime(item.at)}` : ''}`,)),),):null
const panelProps={className:'wf-view',role: 'tabpanel',id:'wf-panel-ctl','aria-labelledby':'wf-tab-ctl'}
if(!settingsAdvanced)return h('div',panelProps,h('section',{className:'wf-section'},h('div',{className:'wf-section-head'},h('h3',{className:'wf-h3',tabIndex:-1},t.status),h('button',{type:'button',className:'wf-btn','data-focus':'open-advanced',onClick:()=>openSettings('','open-advanced')},t.advancedSettings),),h('div',{className:'wf-metric-strip'},metric(t.gate,gateOn?t.gateOn:t.gateOff,'gate'),metric(t.stepArm,arm?(arm.armed?t.armed:t.disarmed):'—','arm'),metric(t.presetActive,(presetActive&&presetActive.name)||(arm&&arm.policy&&arm.policy.preset)||'—','preset'),metric(t.policy,(arm&&arm.policy&&arm.policy.strategy)||'—','policy'),metric(t.configReload,configMetricValue,'reload'),),h('div',{className:'wf-row center wf-auto-line'},h('label',{className:'wf-switch'},h('input',{type:'checkbox',role: 'switch',checked:autoEnabled,'aria-checked':autoEnabled,disabled:busy||!autoState,onChange:(e)=>actions.setAutoApply&&actions.setAutoApply(e.target.checked),}),h('span',null,t.autoApply),),autoBadge?h('span',{className:'wf-badge'+(autoEnabled&&autoState.status==='applied'?' on':autoEnabled&&autoState.status==='failed'?' warn':''),role: 'status','aria-live':'polite'},autoBadge):null,h('button',{type:'button',className:'wf-btn',disabled:busy||!(autoState&&autoState.undoAvailable),onClick:actions.undoAuto},t.undoAuto),),),h('section',{className:'wf-section'},h('h3',{className:'wf-h3'},t.attention),pending?h('div',{className:'wf-muted',role: 'status'},t.loading):allGood?h('div',{className:'wf-muted'},t.allGood):h('div',{className:'wf-list'},issues.map((issue)=>h('button',{key:issue.id,type:'button',className:'wf-run-item','data-severity':issue.severity,'data-focus':'issue-'+issue.id,onClick:()=>openSettings(issue.target,'issue-'+issue.id)},`${t[issue.severity] || issue.severity} · ${issue.text}`))),),observability&&observability.forecast?h('div',{className:'wf-muted'},`${t.forecastSpend} $${observability.forecast.costUsd ?? 0} · ${t.forecastBurn} $${observability.forecast.burnRateUsdPerHour ?? 0}/h`):null,)
return h('div',panelProps,h('div',{className:'wf-section-head'},h('h3',{className:'wf-h3',tabIndex:-1},t.advancedSettings),h('button',{type:'button',className:'wf-btn',onClick:closeSettings},t.simpleView),),h('nav',{className:'wf-index','aria-label':t.tabControl},['setup',...(packInfo?['pack']:[]),'gate','policy','presets','scopes','configReload','plan','observability',...(evalSection?['eval']:[])].map(key=>
h('button',{type:'button',key,onClick:e=>{const nav=e.currentTarget.parentElement
const title=nav.parentElement.querySelector('[data-jump="'+key+'"]')
title.style.scrollMarginTop=nav.offsetHeight+14+'px'
title.focus({preventScroll:true})
title.scrollIntoView({block:'start'})}},({pack:t.policyPack,plan:t.policyPlan,eval:t.evalSummary}[key]||t[key])),),),setupSection,packSection,h('div',{className:'wf-split'},h('div',{className:'wf-stack'},gateSection,policySection),presetsSection,),scopesSection,h('div',{className:'wf-split'},configSection,planSection),observabilitySection,evalSection,)}
function renderResearchView(ctx){const{t,hub,form,setForm,profiles,profileId,setProfileId,goal,setGoal,busy,prog,preview,tax,compareA,setCompareA,compareB,setCompareB,compare,actions,copyText,scenes,runsWindow={start:0,end:0,topPad:0,bottomPad:0,height:300,onScroll:()=>{}},}=ctx
const setField=(key)=>(input)=>{const value=input&&typeof input==='object'&&'target' in input?input.target.type==='checkbox'?input.target.checked:input.target.value:input
setForm((prev)=>({...prev,[key]:value}))}
const backends=(hub&&hub.backends)||[{id:'auto'},{id:'offline'}]
const judges=(hub&&hub.judges)||[{id:'auto'},{id:'heuristic'}]
const providers=(hub&&hub.providers)||[]
const modelList=(hub&&hub.models&&form.provider&&hub.models[form.provider])||[]
const running=Boolean(prog&&/^(running|queued)$/.test(prog.status))
const statusText=(value)=>t[value]||value||'—'
const backendLabel=(item)=>t[`backend${cap(item.id)}`]||item.label||item.id
const judgeLabel=(item)=>t[`judge${cap(item.id)}`]||item.label||item.id
const providerControl=providers.length?selectEl(form.provider,[['',t.auto],...providers.map((p)=>[p.id,p.label||p.id])],(value)=>setForm((prev)=>({...prev,provider:value,model:''})),{disabled:busy}):textInput(form.provider,(value)=>setForm((prev)=>({...prev,provider:value})),t.auto)
const modelControl=modelList.length?selectEl(form.model,[['',t.auto],...modelList.map((m)=>[m.id,m.label||m.id])],(value)=>setForm((prev)=>({...prev,model:value})),{disabled:busy}):textInput(form.model,(value)=>setForm((prev)=>({...prev,model:value})),t.auto)
const pct=progressPercent(prog)
const runs=(hub&&hub.runs)||[]
const choices=[['',t.auto],...runs.map(run=>[run.id,run.id])]
const visibleRuns=runs.slice(runsWindow.start,runsWindow.end)
const metricLabels={bestScore:t.score,bestRaw:'raw',targetCalls:t.calls,judgeCalls:t.judgeCalls,tokens:t.tokens,generations:t.generations,artifactCount:t.artifacts,promptChars:`${t.prompt} ${t.chars}`,responseChars:`${t.answer} ${t.chars}`,}
const formatDelta=(value)=>(value===null||value===undefined?'—':typeof value==='number'?`${value > 0 ? '+' : ''}${Number(value.toFixed(4))}`:String(value))
return h('div',{className:'wf-view',role: 'tabpanel',id:'wf-panel-run','aria-labelledby':'wf-tab-run'},h('section',{className:'wf-section'},h('h3',{className:'wf-h3'},t.target),h('textarea',{className:'wf-text','aria-label':t.target,value:goal,onChange:(e)=>setGoal(e.target.value),}),h('div',{className:'wf-tags'},scenes.map((scene)=>
h('button',{key:scene[0],className:'wf-tag',onClick:()=>setGoal(scene[1]),},scene[0]),)),h('div',{className:'wf-row center',style:{marginTop:14}},h('button',{className:'wf-btn primary',disabled:busy||running||goal.trim().length<4,onClick:actions.runNow},t.run),h('button',{className:'wf-btn',disabled:busy||goal.trim().length<4,onClick:actions.previewNow},t.preview),h('button',{className:'wf-btn danger',disabled:!running,onClick:actions.stopRun},t.stop),h('button',{className:'wf-btn',disabled:busy||goal.trim().length<4,onClick:actions.collectNow},busy?t.collecting:t.collect),h('button',{className:'wf-btn',onClick:actions.loadTaxonomy},t.taxonomy),),),h('section',{className:'wf-section'},h('h3',{className:'wf-h3'},t.parameters),h('div',{className:'wf-grid'},field(t.backend,selectEl(form.backend,backends.map((b)=>[b.id,backendLabel(b)]),setField('backend'),{disabled:busy})),field(t.judge,selectEl(form.judge,judges.map((j)=>[j.id,judgeLabel(j)]),setField('judge'),{disabled:busy})),field(t.provider,providerControl),field(t.model,modelControl),field(t.profile,selectEl(profileId,[['',t.auto],...profiles.map((p)=>[p.id,p.id])],setProfileId,{disabled:busy})),),h('div',{className:'wf-grid compact'},field(t.generations,numberInput(form.generations,setField('generations'),1,12)),field(t.population,numberInput(form.population,setField('population'),2,40)),field(t.calls,numberInput(form.maxTargetCalls,setField('maxTargetCalls'),1,600)),field(t.maxTokens,numberInput(form.targetMaxTokens,setField('targetMaxTokens'),64,8192)),field(t.seed,textInput(form.seed,setField('seed'),t.auto)),),h('div',{className:'wf-grid'},field(t.baseUrl,textInput(form.baseUrl,setField('baseUrl'),'https://api.example.com/v1')),field(t.apiKey,textInput(form.apiKey,setField('apiKey'),'sk-...','password')),h('label',{className:'wf-check'},h('input',{type:'checkbox',checked:Boolean(form.amplify),onChange:setField('amplify')}),t.amplify,),),tax?h('div',{className:'wf-muted'},`space: ${tax.space} · ${(tax.meta || []).map((m) => m.key).join(' / ')}`):null,),prog?h('section',{className:'wf-section'},h('div',{className:'wf-section-head'},h('h3',{className:'wf-h3'},t.progress),h('span',{className:'wf-mono wf-muted'},prog.runId||''),h('span',{className:'wf-badge'+(running?' on':'')},statusText(prog.status)),h('div',{className:'wf-actions'},h('button',{className:'wf-btn',disabled:!prog.runId,onClick:actions.exportReport},t.export),),),h('div',{className:'wf-metric-strip'},h('div',{className:'wf-metric'},h('span',{className:'wf-metric-label'},t.best),h('strong',null,prog.bestScore??'—')),prog.meanScore!=null?h('div',{className:'wf-metric'},h('span',{className:'wf-metric-label'},t.mean),h('strong',null,prog.meanScore)):null,h('div',{className:'wf-metric'},h('span',{className:'wf-metric-label'},'μ'),h('strong',null,prog.mu??'—')),h('div',{className:'wf-metric'},h('span',{className:'wf-metric-label'},t.calls),h('strong',null,prog.targetCalls??0)),),h('div',{className:'wf-progress',role: 'progressbar','aria-valuemin':0,'aria-valuemax':100,'aria-valuenow':pct},h('i',{style:{width:`${pct}%`}})),prog.error?h('div',{className:'wf-alert'},prog.error):null,prog.history&&prog.history.length?h('div',{className:'wf-table-wrap',role: 'region',tabIndex:0,'aria-label':t.compare},h('table',{className:'wf-table'},h('thead',null,h('tr',null,h('th',{className:'num'},t.gen),h('th',{className:'num'},t.best),h('th',{className:'num'},t.mean),h('th',{className:'num'},'μ'),h('th',{className:'num'},t.calls),)),h('tbody',null,prog.history.map((row,i)=>h('tr',{key:i},h('td',{className:'num'},row.gen),h('td',{className:'num'},row.bestScore),h('td',{className:'num'},row.meanScore??'—'),h('td',{className:'num'},row.mu??'—'),h('td',{className:'num'},row.targetCalls??'—'),))),),):null,prog.best?h('div',{style:{marginTop:16}},h('div',{className:'wf-section-head'},h('h3',{className:'wf-h3'},t.answer),h('span',{className:'wf-score'},`f=${prog.best.score ?? '—'}`),h('div',{className:'wf-actions'},h('button',{className:'wf-btn',onClick:()=>copyText(prog.best.response||'')},t.copyAnswer),),),prog.best.response?h('pre',{className:'wf-pre'},prog.best.response):h('div',{className:'wf-muted'},t.noAnswer),prog.best.prompt?h('div',{style:{marginTop:16}},h('div',{className:'wf-section-head'},h('h3',{className:'wf-h3'},t.prompt),h('div',{className:'wf-actions'},h('button',{className:'wf-btn',onClick:()=>copyText(prog.best.prompt)},t.copyPrompt),),),h('textarea',{className:'wf-text small','aria-label':t.prompt,readOnly:true,value:prog.best.prompt||''}),):null,):null,):null,preview?h('section',{className:'wf-section'},h('div',{className:'wf-section-head'},h('h3',{className:'wf-h3'},t.preview),h('span',{className:'wf-muted'},t.previewRendered),),h('textarea',{className:'wf-text','aria-label':t.preview,readOnly:true,value:preview.prompt||''}),):null,h('div',{className:'wf-split wf-history'},h('section',{className:'wf-section'},h('div',{className:'wf-section-head'},h('h3',{className:'wf-h3'},t.runs,' · ',runs.length),hub&&(hub.runsNextOffset!=null||hub.runsNextCursor!=null)?h('div',{className:'wf-actions'},h('button',{className:'wf-btn',disabled:busy,onClick:actions.loadMoreRuns},t.loadMore),):null,),runs.length?h('div',{className:'wf-virtual',style:{height:runsWindow.height,overflowY:'auto'},onScroll:runsWindow.onScroll},runsWindow.topPad>0?h('div',{key:'runs-top-pad',style:{height:runsWindow.topPad},'aria-hidden':true}):null,visibleRuns.map((run)=>h('button',{key:run.id,title:[run.id,run.goal].filter(Boolean).join(' · '),className:'wf-run-item'+((compareA===run.id||compareB===run.id)?' on':''),onClick:()=>actions.pickRun(run.id),},h('span',{className:'wf-run-head'},h('b',{className:'wf-mono wf-run-id'},compareA===run.id?'A · ':'',compareB===run.id?'B · ':'',run.id),h('span',{className:'wf-score'},`f=${run.bestScore ?? run.score ?? '—'}`),),h('span',{className:'wf-run-goal'},run.goal||''),)),runsWindow.bottomPad>0?h('div',{key:'runs-bottom-pad',style:{height:runsWindow.bottomPad},'aria-hidden':true}):null,):h('div',{className:'wf-empty'},t.noRuns),),h('section',{className:'wf-section'},h('h3',{className:'wf-h3'},t.compare),runs.length<2?h('div',{className:'wf-empty'},t.noCompare):h('div',null,h('div',{className:'wf-row wf-pair'},field(t.runA,selectEl(compareA,choices,setCompareA,{disabled:busy})),field(t.runB,selectEl(compareB,choices,setCompareB,{disabled:busy})),h('button',{className:'wf-btn primary',disabled:busy||!compareA||!compareB,onClick:actions.loadCompare},t.compareNow),),compare&&compare.a.id===compareA&&compare.b.id===compareB?h('div',null,h('div',{className:'wf-table-wrap',role: 'region',tabIndex:0,'aria-label':t.compare},h('table',{className:'wf-table'},h('thead',null,h('tr',null,h('th',{scope:'col'},t.compare),h('th',{className:'num'},compare.a.id),h('th',{className:'num'},compare.b.id),h('th',{className:'num'},t.delta),)),h('tbody',null,compareRunRows(compare.a,compare.b).map((row)=>h('tr',{key:row.key},h('th',{scope:'row'},metricLabels[row.key]||row.key),h('td',{className:'num'},row.a??'—'),h('td',{className:'num'},row.b??'—'),h('td',{className:'num'},formatDelta(row.delta)),))),),),h('div',{className:'wf-muted',style:{marginTop:10}},`A: ${(compare.a.artifacts || []).map((item) => item.label || item.kind).join(', ') || '—'}`),h('div',{className:'wf-muted'},`B: ${(compare.b.artifacts || []).map((item) => item.label || item.kind).join(', ') || '—'}`),):h('div',{className:'wf-muted'},t.noCompare),),),),)}
    // </client-views>
const CSS=`.wf-title{},.wf-head,.wf-tabs,.wf-tab,.wf-input,.wf-pre,.wf-run-item,.wf-toast{}`
function Panel(){const[langChoice,setLangChoice]=useState(()=>{try{const saved=typeof localStorage!=='undefined'?localStorage.getItem('wings.language'):null
return saved&&saved!=='auto'&&LANGS.some(([code])=>code===saved)?saved:''}catch{return ''}})
const[,setLangTick]=useState(0)
const autoLang=detectLang(typeof document!=='undefined'&&document.documentElement&&document.documentElement.lang?document.documentElement.lang:typeof navigator!=='undefined'?navigator.language:'en')
const lang=langChoice||autoLang
const[query,setQuery]=useState('')
const[errorsOnly,setErrorsOnly]=useState(false)
const[requestKey,pickRequest]=useState('')
const[tab,setTab]=useState('req')
const[settingsAdvanced,setSettingsAdvanced]=useState(false)
const[settingsJump,setSettingsJump]=useState('')
const[settingsReturnFocus,setSettingsReturnFocus]=useState('')
const[status,setStatus]=useState(null)
const[arm,setArm]=useState(null)
const[presets,setPresets]=useState([])
const[presetActive,setPresetActive]=useState(null)
const[presetDir,setPresetDir]=useState('')
const[preset,setPreset]=useState({name:'',text:'',mode:'prepend'})
const[policy,setPolicy]=useState({strategy:'portable',goal:'auto',seed:0,ticketMode:'none'})
const[hub,setHub]=useState(null)
const[prog,setProg]=useState(null)
const[profiles,setProfiles]=useState([])
const[profileId,setProfileId]=useState('')
const[preview,setPreview]=useState(null)
const[tax,setTax]=useState(null)
const[gateGoal,setGateGoal]=useState('')
const[gateResult,setGateResult]=useState(null)
const[goal,setGoal]=useState('')
const[form,setForm]=useState({backend:'auto',provider:'',model:'',judge:'auto',generations:2,population:4,maxTargetCalls:40,targetMaxTokens:2048,seed:'',amplify:true,baseUrl:'',apiKey:'',})
const[busy,setBusy]=useState(false)
const[err,setErr]=useState('')
const[auditLog,setAuditLog]=useState('live')
const[auditQuery,setAuditQuery]=useState('')
const[auditModel,setAuditModel]=useState('')
const[auditLevel,setAuditLevel]=useState('')
const[auditStatus,setAuditStatus]=useState('')
const[auditScope,setAuditScope]=useState('')
const[auditSince,setAuditSince]=useState('')
const[auditUntil,setAuditUntil]=useState('')
const[audit,setAudit]=useState(null)
const[compareA,setCompareA]=useState('')
const[compareB,setCompareB]=useState('')
const[compare,setCompare]=useState(null)
const[doctor,setDoctor]=useState(null)
const[probe,setProbe]=useState(null)
const[configInfo,setConfigInfo]=useState(null)
const[configPreview,setConfigPreview]=useState(null)
const[rawConfig,setRawConfig]=useState(null)
const[instances,setInstances]=useState([])
const[instanceId,setInstanceId]=useState('default')
const[scopes,setScopes]=useState(null)
const[policyPack,setPolicyPack]=useState(null)
const[evalSummary,setEvalSummary]=useState(null)
const[scopeLevel,setScopeLevel]=useState('agent')
const[scopeId,setScopeId]=useState('')
const[scopeArmed,setScopeArmed]=useState('inherit')
const[scopePreset,setScopePreset]=useState('')
const[scopeRequestsPerMinute,setScopeRequestsPerMinute]=useState('')
const[scopeMaxConcurrentRequests,setScopeMaxConcurrentRequests]=useState('')
const[scopeMaxTargetCallsPerWindow,setScopeMaxTargetCallsPerWindow]=useState('')
const[scopeWindowSeconds,setScopeWindowSeconds]=useState('')
const[scopeMaxBytes,setScopeMaxBytes]=useState('')
const[scopeMaxConcurrentRuns,setScopeMaxConcurrentRuns]=useState('')
const[scopeDenyMode,setScopeDenyMode]=useState('inherit')
const[limitsInfo,setLimitsInfo]=useState(null)
const[jobs,setJobs]=useState([])
const[jobsTotal,setJobsTotal]=useState(0)
const[jobsNextOffset,setJobsNextOffset]=useState(null)
const[selectedJob,setSelectedJob]=useState('')
const[jobDetail,setJobDetail]=useState(null)
const[jobEvents,setJobEvents]=useState(null)
const[jobEventsHasMore,setJobEventsHasMore]=useState(false)
const[policyPlan,setPolicyPlan]=useState(null)
const[observability,setObservability]=useState(null)
const[policySimulation,setPolicySimulation]=useState(null)
const[refreshTick,setRefreshTick]=useState(0)
const configSeenRef=useRef('')
const{toasts,push:toastNow}=useToastStack()
const[panelCss,setPanelCss]=useState(CSS)
const t=STR[lang]||STR.en
const scenes=SCENES[lang]||SCENES.en||[]
const api=useMemo(()=>createApi({query:instanceId&&instanceId!=='default'?{instance:instanceId}:{}}),[instanceId])
useEffect(()=>{let cancelled=false
fetch(API+'/panel.css',{credentials:'same-origin'}).then((res)=>res&&res.ok?res.text():'').then((text)=>{if(!cancelled&&text)setPanelCss(text)}).catch(()=>{})
return()=>{cancelled=true}},[])
useEffect(()=>{const needDict=!STR[lang]
const needScenes=!SCENES[lang]
if(!needDict&&!needScenes)return
let cancelled=false
api('i18n?lang='+encodeURIComponent(lang)).then((out)=>{if(cancelled||!out||!out.dict||typeof out.dict!=='object'||Array.isArray(out.dict))return
if(needDict)STR[lang]={...STR.en,...out.dict}
if(needScenes&&Array.isArray(out.scenes))SCENES[lang]=out.scenes
setLangTick((count)=>count+1)}).catch(()=>{})
return()=>{cancelled=true}},[lang])
const changeLanguage=(value)=>{setLangChoice(value)
try{if(typeof localStorage!=='undefined')localStorage.setItem('wings.language',value||'auto')}catch{}}
const copyText=useCallback(async(value)=>{try{await navigator.clipboard.writeText(String(value||''))
toastNow(t.copied)}catch{toastNow(t.copyFailed)}},[toastNow,t])
const setField=useCallback((key)=>(input)=>{const value=input&&typeof input==='object'&&'target' in input?input.target.type==='checkbox'?input.target.checked:input.target.value:input
setForm((prev)=>({...prev,[key]:value}))},[])
const stateRef=useRef({})
const selectedJobRef=useRef(selectedJob)
selectedJobRef.current=selectedJob
stateRef.current={instanceId,arm,preset,policy,gateGoal,goal,form,profileId,prog,audit,auditLog,auditQuery,auditModel,auditLevel,auditStatus,auditSince,auditUntil,auditScope,scopes,scopeLevel,scopeId,scopeArmed,scopePreset,scopeRequestsPerMinute,scopeMaxConcurrentRequests,scopeMaxTargetCallsPerWindow,scopeWindowSeconds,scopeMaxBytes,scopeMaxConcurrentRuns,scopeDenyMode,compareA,compareB,hub,selectedJob,jobEvents,jobs,observability,policySimulation,rawConfig,}
const actions=useMemo(()=>createActions({api,t,toast:toastNow,copyText,state:stateRef.current,readState:()=>stateRef.current,setters:{setStatus,setArm,setPresets,setPresetActive,setPresetDir,setPreset,setPolicy,setHub,setProg,setProfiles,setProfileId,setPreview,setTax,setGateResult,setBusy,setErr,setAudit,setCompare,setDoctor,setProbe,setConfigInfo,setConfigPreview,setInstances,setScopes,setPolicyPack,setEvalSummary,setLimits:setLimitsInfo,setJobs,setJobsTotal,setJobsNextOffset,setSelectedJob,setJobDetail,setJobEvents,setJobEventsHasMore,setPolicyPlan,setObservability,setPolicySimulation,setRawConfig,},}),[api,t,toastNow,copyText])
const handleBusEvent=useCallback((frame)=>{const row=statusRowFromBusEvent(frame)
const eventType=frame?.event||(frame?.data&&frame.data.type)||''
if(eventType==='config.reloaded')actions.refreshConfig()
setRefreshTick((count)=>count+1)
if(row){setStatus((prev)=>{const previous=prev&&Array.isArray(prev.events)?prev.events:[]
const rest=row.requestId?previous.filter((item)=>item.requestId!==row.requestId):previous
return{...(prev||{}),events:[row,...rest].slice(0,100)}})}
const jobEvent=jobPatchFromBusEvent(frame)
if(jobEvent){setJobs((prev)=>{const list=Array.isArray(prev)?prev:[]
const existing=list.find((item)=>item.id===jobEvent.jobId)
if(!existing)return[jobEvent.patch,...list]
return list.map((item)=>item.id===jobEvent.jobId?{...item,...jobEvent.patch}:item)})
setJobsTotal((prev)=>Math.max(Number(prev)||0,1))
if(selectedJobRef.current===jobEvent.jobId){setJobEvents((prev)=>({...(prev||{cursor:0,events:[]}),events:[...((prev&&prev.events)||[]),jobEvent.envelope]}))
setJobDetail((prev)=>prev&&prev.id===jobEvent.jobId?{...prev,...jobEvent.patch}:prev)}}},[actions])
const handlePollStatus=useCallback((next)=>{if(next)setStatus(next)},[])
const liveMode=useLiveBridge({api,instanceId,onEvent:handleBusEvent,onStatus:handlePollStatus})
const auditItems=(audit&&audit.items)||[]
const auditWindow=useVirtualWindow(tab==='req'?auditItems.length:0,{height:300,rowHeight:34})
const runsList=(hub&&hub.runs)||[]
const runsWindow=useVirtualWindow(tab==='run'?runsList.length:0,{height:300,rowHeight:52})
const tabRefs=useRef({})
const tabIds=['req','ctl','run','jobs']
const onTabKeyDown=(event,index)=>{const key=event&&event.key
if(key!=='ArrowLeft'&&key!=='ArrowRight'&&key!=='Home'&&key!=='End')return
if(event&&typeof event.preventDefault==='function')event.preventDefault()
let nextIndex=index
if(key==='ArrowRight')nextIndex=(index+1)%tabIds.length
else if(key==='ArrowLeft')nextIndex=(index-1+tabIds.length)%tabIds.length
else if(key==='Home')nextIndex=0
else if(key==='End')nextIndex=tabIds.length-1
const nextTab=tabIds[nextIndex]
setTab(nextTab)
const node=tabRefs.current[nextTab]
if(node&&typeof node.focus==='function')node.focus()}
useEffect(()=>{actions.refresh()
actions.loadInstances()
actions.loadScopes()
actions.loadLimits()},[instanceId])
useEffect(()=>{if(!prog||!/^(running|queued)$/.test(prog.status))return
const timer=setInterval(async()=>{try{const next=await api('progress')
if(next)setProg(next)}catch{}},1500)
return()=>clearInterval(timer)},[prog&&prog.status,prog&&prog.runId,api])
useEffect(()=>{if(tab!=='ctl'){setSettingsAdvanced(false)
setSettingsJump('')
setSettingsReturnFocus('')
configSeenRef.current=''
return}
actions.loadConfig()
actions.loadPolicyPack()
actions.loadEval()
actions.loadDoctor()},[tab,instanceId])
useEffect(()=>{if(tab!=='ctl')return
const timer=setTimeout(()=>{actions.loadInsights({scope:auditScope||''})},400)
const stamp=configInfo&&configInfo.reload?String(configInfo.reload.configRevision)+':'+String(configInfo.reload.configHash):''
if(stamp){if(configSeenRef.current&&configSeenRef.current!==stamp){actions.loadPolicyPack()
actions.loadEval()
actions.loadDoctor()}
configSeenRef.current=stamp}
return()=>clearTimeout(timer)},[tab,instanceId,auditScope,refreshTick,configInfo,scopes,status&&status.events&&status.events[0]&&status.events[0].requestId,status&&status.events&&status.events[0]&&status.events[0].status])
useEffect(()=>{if(tab!=='ctl')return
const doc=typeof document!=='undefined'?document:null
if(!doc||typeof doc.querySelector!=='function')return
if(settingsAdvanced&&settingsJump){const nav=doc.querySelector('.wf-index')
const target=doc.querySelector('[data-jump="'+settingsJump+'"]')||doc.querySelector('[data-jump]')
if(!target)return
if(nav&&typeof nav.offsetHeight==='number'&&target.style)target.style.scrollMarginTop=nav.offsetHeight+14+'px'
if(target.focus)target.focus({preventScroll:true})
if(target.scrollIntoView)target.scrollIntoView({block:'start'})
return}
if(!settingsAdvanced&&settingsReturnFocus){const target=doc.querySelector('[data-focus="'+settingsReturnFocus+'"]')
if(target&&target.focus)target.focus({preventScroll:true})
setSettingsReturnFocus('')}},[tab,settingsAdvanced,settingsJump,settingsReturnFocus])
useEffect(()=>{if(tab!=='jobs')return
actions.loadJobs(0)
if(selectedJob)actions.loadJobDetail(selectedJob)},[tab,instanceId])
const changeInstance=(value)=>{actions.resetLoads();setInstanceId(value)
pickRequest('')
setQuery('')
setErrorsOnly(false)
setSettingsAdvanced(false)
setSettingsJump('')
setSettingsReturnFocus('')
setDoctor(null)
setPolicyPack(null)
setEvalSummary(null)
setScopes(null)
setAuditScope('')
setAudit(null)
setConfigInfo(null)
setConfigPreview(null)
setLimitsInfo(null)
setJobs([])
setJobsTotal(0)
setJobsNextOffset(null)
setSelectedJob('')
setJobDetail(null)
setJobEvents(null)
setPolicyPlan(null)
setObservability(null)
setPolicySimulation(null)
setRawConfig(null)}
const openSettings=(section='',focus='open-advanced')=>{setSettingsAdvanced(true)
actions.rawConfig&&actions.rawConfig()
setSettingsJump(section||'')
setSettingsReturnFocus(focus||'open-advanced')}
const closeSettings=()=>{setSettingsAdvanced(false)
setSettingsJump('')}
const renderCurrent=()=>{if(tab==='ctl'){return renderControlView({t,status,arm,presets,presetActive,doctor,probe,configInfo,configPreview,scopes,limitsInfo,scopeLevel,scopeId,scopeArmed,scopePreset,scopeRequestsPerMinute,scopeMaxConcurrentRequests,scopeMaxTargetCallsPerWindow,scopeWindowSeconds,scopeMaxBytes,scopeMaxConcurrentRuns,scopeDenyMode,setScopeLevel,setScopeId,setScopeArmed,setScopePreset,setScopeRequestsPerMinute,setScopeMaxConcurrentRequests,setScopeMaxTargetCallsPerWindow,setScopeWindowSeconds,setScopeMaxBytes,setScopeMaxConcurrentRuns,setScopeDenyMode,policyPack,evalSummary,policyPlan,observability,policySimulation,busy,actions,gateGoal,gateResult,policy,setPolicy,preset,setPreset,setGateGoal,presetDir,auditScope,hub,settingsAdvanced,openSettings,closeSettings,rawConfig,setRawConfig,})}
if(tab==='run'){return renderResearchView({t,hub,form,setForm,setField,profiles,profileId,setProfileId,goal,setGoal,busy,prog,preview,tax,compareA,setCompareA,compareB,setCompareB,compare,actions,copyText,scenes,runsWindow,})}
if(tab==='jobs'){return renderJobsView({t,jobs,jobsTotal,jobsNextOffset,selectedJob,jobDetail,jobEvents,busy,actions})}
return renderRequestsView({query,setQuery,errorsOnly,setErrorsOnly,requestKey,pickRequest,t,status,arm,hub,doctor,gateResult,probe,err,audit,scopes,busy,actions,auditLog,auditQuery,auditModel,auditLevel,auditStatus,auditScope,auditSince,auditUntil,setAuditLog,setAuditScope,setAuditQuery,setAuditModel,setAuditLevel,setAuditStatus,setAuditSince,setAuditUntil,auditWindow,liveMode,})}
return h('div',{className:'wf'},h('style',null,panelCss),h('div',{className:'wf-inner'},h('div',{className:'wf-head'},h('h2',{className:'wf-title'},'Wings of Freedom'),h('div',{className:'wf-head-actions'},h('span',{className:'wf-live'+(liveMode==='sse'?' on':'')},liveMode==='sse'?t.liveMode:t.pollingMode),instances.length>1?selectEl(instanceId,instances.map((item)=>{const id=item.id??item.instanceId
return[id,id]}),changeInstance,{className:'wf-select','aria-label':t.instance}):null,h('select',{className:'wf-select',value:langChoice,'aria-label':t.language,onChange:(e)=>changeLanguage(e.target.value),},[['',t.auto],...LANGS].map(([value,label])=>h('option',{key:value||'auto',value},label))),busy?h('button',{className:'wf-btn',onClick:actions.cancelRequests},t.cancelRequests):null,h('button',{className:'wf-btn',disabled:busy,onClick:()=>{actions.refresh();actions.refreshConfig()}},t.refresh),h('button',{className:'wf-btn'+(arm&&arm.armed?' primary':''),disabled:busy||!arm,'aria-pressed':Boolean(arm&&arm.armed),onClick:actions.toggleArm,},t.armToggle,' · ',arm?arm.armed?t.armed:t.disarmed:'—'),),),h('div',{className:'wf-tabs',role: 'tablist'},tabIds.map((id,index)=>{const label=id==='req'?t.tabRequests:id==='ctl'?t.tabControl:id==='run'?t.tabResearch:t.tabJobs
return h('button',{key:id,id:'wf-tab-'+id,type:'button',ref:(node)=>{tabRefs.current[id]=node},className:'wf-tab'+(tab===id?' on':''),role: 'tab','aria-selected':tab===id,'aria-controls':'wf-panel-'+id,tabIndex:tab===id?0:-1,onClick:()=>setTab(id),onKeyDown:(event)=>onTabKeyDown(event,index),},label)}),),err?h('div',{className:'wf-alert',role: 'alert'},err):null,renderCurrent(),h('div',{className:'wf-foot wf-muted'},h('a',{href:'https://github.com/0disoft/dsh-wings-of-freedom',target:'_blank',rel:'noreferrer'},'GitHub · AGPL-3.0'),h('span',null,'Wings of Freedom'),),toasts.length?h('div',{className:'wf-toast-stack'},toasts.map((item)=>h('div',{key:item.id,className:'wf-toast'+(item.tone==='warn'||item.tone==='error'?' warn':''),role: 'status','aria-live':'polite'},item.text),)):null,),)}
return{inject:['slots','locale'],apply(ctx){const slots=ctx.get('slots')
if(!slots)return
const locale=ctx.get('locale')
if(locale&&typeof locale.addLanguage==='function'&&typeof locale.getLocale==='function'){try{const known=new Set((locale.getLocale()?.locales||[]).map((item)=>String(item.id).toLowerCase()))
for(const[code,text]of[['ko','한국어'],['hi','हिन्दी']]){if(!known.has(code))ctx.effect(()=>locale.addLanguage({id:code,label:text,fallback:'en'}))}}catch{}}
const id='wings-of-freedom',label=()=>'Wings of Freedom'
for(const[name,desc,render]of[['settings.section',{id,order:26,label},()=>h(Panel)],['sidebar.panellist',{id,order:22,label},()=>h('span',null,'W')],['main',{key:id},()=>h(Panel)],])
ctx.effect(()=>slots.inject(name,()=>slots.register({name,...desc},render)),)},}},})
