// Optional extension to smoke-coding-hosts. Inspect only synthetic marker presence
// in the requests of a fresh native process. A local model cannot prove reasoning.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

export async function runHistory({client,fromInstalled,project,home,output,run,cleanup,cli,config,start,received}) {
	const rows=[];
	const workspaceId="repo:"+project;
	const then=Date.now()-43*86400000;
	let candidate;
	try { candidate=fromInstalled("./dist/runtime/decisions.js"); }
	catch(e) { if(e.code!=="MODULE_NOT_FOUND" || !e.message.startsWith("Cannot find module './dist/runtime/decisions.js'")) throw e; }
	const cases=[
		{runtime:"claude-code",task:"Reduce sync latency for this integration.",choice:"Keep polling",rejected:"webhook",
			because:"The vendor dropped delivery events",revisitIf:"Delivery is reliable",scope:["sync latency","webhook","src/sync.ts"],
			evidence:["src/sync.ts"],update:"Vendor replay tests now pass"},
		{runtime:"codex",task:"Add scoped onboarding for new hosts.",choice:"Enable source excerpts by default",rejected:"disable excerpts by default",
			because:"Interrupted tasks lose exact rules",revisitIf:"A binding opts out",scope:["scoped onboarding","source excerpts","src/setup.ts"],
			evidence:["src/setup.ts"],update:"This host opted out"}
	];
	mkdirSync(path.join(project,"src"),{recursive:true});
	writeFileSync(path.join(project,"src/sync.ts"),"export const method='polling';\n");
	writeFileSync(path.join(project,"src/setup.ts"),"export const sourceExcerpts=true;\n");
	// Seed old signed records with a simulated date while the daemon is stopped.
	await cleanup();
	if(candidate) {
		for(const c of cases) c.id=candidate.decisionControl(config,workspaceId,{...c,origin:"user",approve:true},new Date(then)).id;
		await fromInstalled("./dist/runtime/hot-sync-manager.js").stopHotSyncManagers(config.stateDir);
	}
	const launch=async(host,name,prompt)=>{
		start(name);
		const t=performance.now();
		if(host==="claude-code") await run(name,path.join(home,"bin/claude"),["-p",prompt,"--model","claude-fixture","--tools","","--output-format","json"]);
		else await run(name,path.join(home,"bin/codex"),["exec","--skip-git-repo-check","--dangerously-bypass-hook-trust","--sandbox","read-only","--json",prompt]);
		const requests=received(name).filter(s=>s.includes(prompt));
		assert(requests.length>0,"No synthetic model request for "+name);
		const row={host,name,ms:Math.round(performance.now()-t),requestChars:requests.reduce((n,s)=>n+s.length,0),
			reasons:cases.map(c=>requests.some(s=>s.includes(c.because))),updates:cases.map(c=>requests.some(s=>s.includes(c.update)))};
		rows.push(row);
		writeFileSync(path.join(output,"delivery.json"),JSON.stringify(rows,null,2)+"\n");
		return row;
	};
	await launch("codex","start-history","Where are the receipt layout files?");
	const emit=async(runtime,type,id,ms,payload)=>{
		const reply=await client.emitEvent({eventId:"history-"+id,profileName:"default",workspaceId,runtime,type,sessionId:"sender-"+runtime,
			turnId:"history-"+id,occurredAt:new Date(ms).toISOString(),payload});
		assert.equal(reply.accepted,true);
		return reply.actions.some(a=>a.type==="hot_write" && a.status!=="skipped");
	};
	const remember=(runtime,content,id,ms)=>emit(runtime,"operator.command",id,ms,{command:"remember",entryType:"fact",content});
	if(!candidate) for(const [i,c] of cases.entries()) await remember(c.runtime,c.choice+". "+c.because+". "+c.revisitIf,"remember-"+i,then);
	let writes=0;
	for(let i=0;i<105;i++) {
		const t=then+(i+1)*34000000;
		const host=cases[i%2].runtime;
		if (i<6) await remember(host,"Keep padding "+i+" for this view.","pad-"+i,t-1);
		if(await emit(host,"turn.completed",i,t,{goal:"Receipt layout "+i,summary:"Verified separate receipt column "+i+"."})) writes++;
	}
	assert.equal(writes,105,"Every unrelated checkpoint must reach local memory");
	const check=async(phase)=>{
		for(const host of ["codex","claude-code"]) for(const [i,c] of cases.entries()){
			await cleanup();
			const r=await launch(host,phase+"-"+host+"-"+i,c.task);
			r.expectedUpdate=phase==="revised" && (i===0 || host==="codex");
			r.ok=r.reasons[i] && !r.reasons[1-i] && r.updates[i]===r.expectedUpdate && !r.updates[1-i];
		}
	};
	await check("original");
	if(candidate) {
		for(const [i,c] of cases.entries()) await run("revisit-"+i,process.execPath,[cli,"decide","revisit",c.id,
			...(i===0?["--supersede","Switch to webhooks"]:["--exception","Disable excerpts here","--for-host","codex"]),
			"--because",c.update,"--origin","user","--evidence",c.evidence[0],"--home",home,"--profile","default","--approve"]);
	} else for(const [i,c] of cases.entries()) await remember(c.runtime,c.update,"revised-"+i,Date.now());
	await check("revised");
	for(const host of ["codex","claude-code"]){
		await cleanup();
		const r=await launch(host,"control-"+host,"Fix typography on the receipts page.");
		r.ok=![...r.reasons,...r.updates].some(Boolean);
	}
	const result={sourceExcerpts:false,simulatedDays:43,checkpoints:writes,arm:candidate?"candidate":"baseline",rows};
	writeFileSync(path.join(output,"delivery.json"),JSON.stringify(result,null,2)+"\n");
	if(candidate) assert(rows.every(r=>r.ok!==false),"One or more native delivery checks failed");
	return result;
}
