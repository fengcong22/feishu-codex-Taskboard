import assert from "node:assert/strict";
import { test } from "node:test";
import { createVmPmoRuntime, latestActiveVmStageOrigin, runVmPmoTick } from "../server/vm-pmo-runtime.mjs";
import { TaskboardDatabase } from "../server/database.mjs";
import { mkdtemp, realpath, mkdir, writeFile, readFile, rm, access } from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { subjectProjectId } from "../server/feishu-workflow-store.mjs";
import { createVmApprovalStore } from "../server/vm-approval-store.mjs";
import { enqueueVmApproval, summarizeVmApproval, validateVmApprovalRequest,
  vmApprovalJobIdForTaskRun } from "../server/vm-approval-workflow.mjs";
import { createResourceScheduler } from "../server/resource-scheduler.mjs";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

const TEMPLATE = { id: "vm_pmo_review_video", version: 1 };
const VMID = "5dd7753a4723ba416403cbad";
const ACTOR = { type: "agent", id: "bridge", name: "Feishu Bridge", avatarUrl: null };
const runCommand = promisify(execFile);
let PYTHON;
try { PYTHON = execFileSync("python",["-c","import sys; print(sys.executable)"],{encoding: "utf8"}).trim(); }
catch { /* Python-dependent composition case skips when unavailable. */ }

async function fixture(t, { enabled = true, alias = "slicing", finalArchive = false, privateEndpoints = [], contractVersion = 2,
  material = false } = {}) {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "vm-runtime-")));
  const archiveDirectory = path.join(directory,"archive");
  if (finalArchive) await mkdir(archiveDirectory);
  const packageRoot = path.join(directory, "package");
  await mkdir(path.join(packageRoot, "auto_cut_slicing"), { recursive: true });
  await writeFile(path.join(packageRoot, "auto_cut_slicing", "vm_pmo.py"), "# trusted runner fixture");
  await writeFile(path.join(packageRoot, "PACKAGE-MANIFEST.json"), JSON.stringify({ name: "auto-cut-slicing", version: "0.2.1",
    interface: {workflowTemplate: TEMPLATE,contract: {id: TEMPLATE.id,version: contractVersion},
      driverId: `vm_pmo_review_video_v${contractVersion}`,artifactKind: "review_mp4"} }));
  const pythonPath = path.join(directory, "python.exe");
  await writeFile(pythonPath, "local runtime fixture");
  const database = new TaskboardDatabase(path.join(directory, "taskboard.sqlite"));
  const approvals = createVmApprovalStore({ file: path.join(directory, "approvals.sqlite") });
  const options = [{id: "opt_other",name: "准备"},{id: "opt_initial",name: "待剪辑"},
    {id: "opt_processing",name: "处理中"},{id: "opt_complete",name: "完成"},
    ...(finalArchive ? [{id: "opt_archive",name: "待归档"}] : []),
    ...(material ? [{id: "opt_source",name: "素材已就绪"},{id: "opt_failed",name: "下载失败"}] : [])];
  const fields = [{fieldId: "fld_status",fieldName: "制作进度",type: 3,uiType: "SingleSelect",options},
    {fieldId: "fld_vmid",fieldName: "原视频vmid",type: 1,uiType: "Text"},
    {fieldId: "fld_name",fieldName: "名称",type: 1,uiType: "Text"},
    {fieldId: "fld_instruction",fieldName: "初稿意见",type: 1,uiType: "Text"},
    {fieldId: "fld_output",fieldName: "成片",type: 17,uiType: "Attachment"}];
  const subject = {subjectKey: "bas_vm:tbl_vm",baseToken: "bas_vm",tableId: "tbl_vm",tableName: "VM 测试",
    lifecycle: "enabled",configVersion: 4,enabledAt: 100,closedAt: null,workflowTemplate: TEMPLATE,
    packageRoute: {packageAlias: alias},execution: {mode: "automatic"},metadata: {fields},
    statusField: {fieldId: "fld_status",type: "single_select",options: options.map(o => ({optionId: o.id,name: o.name}))},
    vmWorkflow: {fields: {vmidFieldId: "fld_vmid",namingFieldId: "fld_name",outputAttachmentFieldId: "fld_output"},
      approval: {department: "动画组",reason: "切片剪辑"},stages: {initial: {enabled: true,statusFieldId: "fld_status",
        triggerOptionId: "opt_initial",instructionFieldId: "fld_instruction",writeback: {
          processing: {fieldId: "fld_status",optionId: "opt_processing"},completed: {fieldId: "fld_status",optionId: "opt_complete"},
          ...(material ? {materialsReady: {fieldId: "fld_status",optionId: "opt_source"},
            downloadFailed: {fieldId: "fld_status",optionId: "opt_failed"}} : {})}},
      review: {enabled: false}},finalArchive: finalArchive
        ? {enabled: true,statusFieldId: "fld_status",triggerOptionId: "opt_archive",pathSource: "manual",
          directoryPath: archiveDirectory,pathFieldId: null}
        : {enabled: false}}};
  const record = {fields: {fld_status: "待剪辑",fld_vmid: VMID,fld_name: "化学变化中微粒怎么变？",fld_instruction: "0:00-0:20"}};
  const packageRecord = {alias,state: "enabled",revision: 2,workflowTemplate: TEMPLATE,workspacePath: packageRoot,
    prompt: "trusted local prompt",maxConcurrent: 1,resourceGroups: ["vm-render"]};
  database.createProject({id: subjectProjectId(subject.subjectKey),name: "VM 测试",workspacePath: directory});
  database.getFeishuSubjectVersion = () => structuredClone(subject);
  let policy = {enabled,version: 1}, connects = 0, downloadReads = 0, policyFailure;
  const downloadInput = input => validateVmApprovalRequest({schema_version: 1,vmid: input.vmid,department: input.department,
    reason: input.reason,output_root: input.outputRoot,allowed_origins: ["https://vm-resource.yangcong345.com"],
    private_endpoints: structuredClone(privateEndpoints)});
  const downloads = {requestFor: downloadInput,snapshot: () => ({settings: {outputRoot: directory}}),
    lookupExact: ({jobId,requestFingerprint}) => { const job = jobId ? approvals.get(jobId)
      : approvals.list().find(j => j.request_fingerprint === requestFingerprint);
      return job?.request_fingerprint === requestFingerprint ? {...summarizeVmApproval(job,{includeLocalRequest: true}),
        requestFingerprint: job.request_fingerprint} : null; },
    lookupTaskRun: ({jobId}) => { const job = approvals.get(jobId);
      return job ? {...summarizeVmApproval(job,{includeLocalRequest: true}),requestFingerprint: job.request_fingerprint,
        request: structuredClone(job.request)} : null; },
    enqueueForTask: (input,scope) => ({jobs: [summarizeVmApproval(enqueueVmApproval(approvals,
      downloadInput({...input,vmid: input.vmids[0]}), {id: vmApprovalJobIdForTaskRun(scope.taskId,scope.runId),
        dedupeByRequest: false}), {includeLocalRequest: true})]}),wake: async () => {}};
  const scheduler = createResourceScheduler();
  const args = {database,getPackage: async () => structuredClone(packageRecord),getActiveSubject: async () => structuredClone(subject),
    getDownloads: () => {downloadReads++;return downloads;},getAdapter: async () => {connects++;return {
      listFields: async () => structuredClone(fields),getRecord: async () => structuredClone(record),
      updateRecord: async () => {throw new Error("unexpected update");},uploadMedia: async () => {throw new Error("unexpected upload");}};},
    getPolicy: () => {if (policyFailure) {const error = policyFailure;policyFailure = null;throw error;}return policy;},
    scheduler,dispatchWriteback: async () => {},runRoot: path.join(directory,"runs"),pythonPath,
    coursePathResolver: {classifyDrive: async () => "local"}};
  let runtime = createVmPmoRuntime(args);
  const body = {event: {eventId: "evt_vm",baseToken: "bas_vm",tableId: "tbl_vm",recordId: "rec_vm",
    statusFieldId: "fld_status",beforeOptionId: "opt_other",afterOptionId: "opt_initial",occurredAt: 200},
    binding: {subjectKey: "bas_vm:tbl_vm",configVersion: 4,stageId: "initial"}};
  t.after(async () => {await runtime.close();approvals.close();database.close();await rm(directory,{recursive: true,force: true});});
  return {directory,args,database,approvals,subject,record,packageRecord,scheduler,body,
    get runtime() {return runtime;},get connects() {return connects;},get downloadReads() {return downloadReads;},
    setPolicy(value) {policy = value;},failNextPolicy() {policyFailure = new Error("temporary local policy failure");},
    setPrivateEndpoints(value) {privateEndpoints = structuredClone(value);},
    async restart() {await runtime.close();runtime = createVmPmoRuntime(args);},
    async markReady({sourceBytes = Buffer.from("source"),durationMs = 25000} = {}) {
      const job = approvals.list()[0], claim = approvals.claim(job.id);
      const source = path.join(directory,"source.mp4"), receipt = path.join(directory,"receipt.json");
      await writeFile(source,sourceBytes);
      const sha256 = createHash("sha256").update(sourceBytes).digest("hex");
      await writeFile(receipt,JSON.stringify({protocol: "vm_source_acquisition",schema_version: 1,status: "ready",vmid: VMID,
        artifact: {path: source,sha256,bytes: sourceBytes.length,media: {duration_ms: durationMs,video: [{width: 1280,height: 720}],validation: {metadata: true,full_decode: true}}},
        provenance: {kind: "vm_api_approval",vmid_binding: "vm_api_verified",resource_id: VMID,approval_status: "APPROVED",
          video_quality: "HIGH",approval_ref: "app_vm",instance_code: "instance_vm"}}));
      claim.job.status = "ready";claim.job.application_id = "app_vm";claim.job.instance_code = "instance_vm";
      claim.job.acquisition = {receipt_path: receipt,path: source,sha256,bytes: sourceBytes.length,duration_ms: durationMs,vmid_binding: "vm_api_verified"};
      approvals.save(job.id,claim.leaseToken,claim.job);
    }};
}

test("VM runtime cannot start or create a task with missing local runtime binding", async t => {
  const database = new TaskboardDatabase(":memory:");
  t.after(() => database.close());
  const runtime = createVmPmoRuntime({database,getPackage: async () => null,getActiveSubject: async () => null,
    getDownloads: () => { throw new Error("must not initialize downloads"); },getAdapter: async () => { throw new Error("must not connect"); },
    getPolicy: () => ({enabled: false,version: 1}),scheduler: {},dispatchWriteback: async () => {},
    runRoot: "relative",pythonPath: null});
  t.after(() => runtime.close());
  await assert.rejects(runtime.ready(), {code: "VM_PMO_RUNTIME_UNAVAILABLE"});
  await assert.rejects(runtime.register({}, {}), {code: "VM_PMO_RUNTIME_UNAVAILABLE"});
  assert.deepEqual(runtime.list(), []);
});

test("latest VM stage ignores an archived duplicate task", async t => {
  const f = await fixture(t);
  const first = await f.runtime.register(f.body,ACTOR);
  const duplicate = await f.runtime.register({...f.body,event:{...f.body.event,
    eventId:"evt_duplicate",occurredAt:300}},ACTOR);
  f.database.archiveFeishuTask(duplicate.task.id,duplicate.task.version,ACTOR);

  const latest = latestActiveVmStageOrigin({db:f.database.database,database:f.database,
    subjectKey:f.subject.subjectKey,baseToken:f.subject.baseToken,tableId:f.subject.tableId,
    recordId:f.body.event.recordId,fieldId:"fld_output",packageAlias:f.packageRecord.alias,
    lineageFor: taskId => ({subjectKey:f.database.getFeishuTaskOrigin(taskId).subjectKey})});
  assert.equal(latest.taskId,first.task.id);
});

test("turning off automatic execution cancels a queued manual render recovery",async t=>{
  const f=await fixture(t),hold=await preparedWhileBusy(f);
  try {
    const [run]=f.runtime.list();
    const row=f.database.database.prepare("SELECT payload_json FROM vm_pmo_runs WHERE run_id=?").get(run.runId);
    const payload={...JSON.parse(row.payload_json),planSha256:"d".repeat(64),
      runnerStartedAt:new Date().toISOString(),renderRetryHistory:[new Date().toISOString()]};
    f.database.database.prepare("UPDATE vm_pmo_runs SET state='planned',payload_json=? WHERE run_id=?")
      .run(JSON.stringify(payload),run.runId);
    f.setPolicy({enabled:false,version:2});
    await f.runtime.cancelPendingAutomatic();
    assert.equal(f.runtime.list()[0].state,"needs_attention");
    assert.equal(f.runtime.list()[0].errorCode,"VM_PMO_START_EVIDENCE_FAILED");
    assert.equal(f.runtime.list()[0].renderRetryHistory,undefined);
  } finally {await f.runtime.close();await hold.release();}
});

test("a disabled policy rejects manual render recovery before consuming its one attempt",async t=>{
  const f=await fixture(t),hold=await preparedWhileBusy(f);
  try {
    const [run]=f.runtime.list();
    const row=f.database.database.prepare("SELECT payload_json FROM vm_pmo_runs WHERE run_id=?").get(run.runId);
    const payload={...JSON.parse(row.payload_json),planSha256:"d".repeat(64),
      runnerStartedAt:new Date().toISOString()};
    f.database.database.prepare(`UPDATE vm_pmo_runs SET state='needs_attention',
      error_code='VM_PMO_START_EVIDENCE_FAILED',payload_json=? WHERE run_id=?`)
      .run(JSON.stringify(payload),run.runId);
    f.setPolicy({enabled:false,version:2});
    await assert.rejects(f.runtime.retryFailedRender(run.taskId,
      {version:f.database.getTask(run.taskId).version}),{code:"AUTOMATIC_EXECUTION_DISABLED"});
    assert.equal(f.runtime.list()[0].renderRetryHistory,undefined);
  } finally {await f.runtime.close();await hold.release();}
});

test("closing automatic execution during source validation preserves manual render recovery",async t=>{
  const f=await fixture(t),hold=await preparedWhileBusy(f);
  try {
    const [run]=f.runtime.list();
    const row=f.database.database.prepare("SELECT payload_json FROM vm_pmo_runs WHERE run_id=?").get(run.runId);
    const payload={...JSON.parse(row.payload_json),planSha256:"d".repeat(64),
      runnerStartedAt:new Date().toISOString()};
    f.database.database.prepare(`UPDATE vm_pmo_runs SET state='needs_attention',
      error_code='VM_PMO_START_EVIDENCE_FAILED',payload_json=? WHERE run_id=?`)
      .run(JSON.stringify(payload),run.runId);
    const downloads=f.args.getDownloads(),original=downloads.lookupExact;
    downloads.lookupExact=(input)=>{
      f.setPolicy({enabled:false,version:2});
      void f.runtime.cancelPendingAutomatic();
      return original(input);
    };
    await assert.rejects(f.runtime.retryFailedRender(run.taskId,
      {version:f.database.getTask(run.taskId).version}),{code:"AUTOMATIC_EXECUTION_DISABLED"});
    assert.equal(f.runtime.list()[0].state,"needs_attention");
    assert.equal(f.runtime.list()[0].renderRetryHistory,undefined);
  } finally {await f.runtime.close();await hold.release();}
});

test("closing execution while reading the policy does not consume render recovery",async t=>{
  const f=await fixture(t),hold=await preparedWhileBusy(f);
  try {
    const [run]=f.runtime.list();
    const row=f.database.database.prepare("SELECT payload_json FROM vm_pmo_runs WHERE run_id=?").get(run.runId);
    const payload={...JSON.parse(row.payload_json),planSha256:"d".repeat(64),
      runnerStartedAt:new Date().toISOString()};
    f.database.database.prepare(`UPDATE vm_pmo_runs SET state='needs_attention',
      error_code='VM_PMO_START_EVIDENCE_FAILED',payload_json=? WHERE run_id=?`)
      .run(JSON.stringify(payload),run.runId);
    const getPolicy=f.args.getPolicy;
    let armed=false;
    f.args.getPolicy=()=>{
      const snapshot=getPolicy();
      if (armed) {
        armed=false;
        queueMicrotask(()=>{f.setPolicy({enabled:false,version:2});void f.runtime.cancelPendingAutomatic();});
      }
      return snapshot;
    };
    await f.restart();
    await f.runtime.getTaskRun(run.taskId);
    armed=true;
    await assert.rejects(f.runtime.retryFailedRender(run.taskId,
      {version:f.database.getTask(run.taskId).version}),{code:"AUTOMATIC_EXECUTION_DISABLED"});
    assert.equal(f.runtime.list()[0].state,"needs_attention");
    assert.equal(f.runtime.list()[0].renderRetryHistory,undefined);
  } finally {await f.runtime.close();await hold.release();}
});

test("turning off execution cancels a recovered render until its new start is recorded",async t=>{
  const f=await fixture(t),hold=await preparedWhileBusy(f);
  try {
    const [run]=f.runtime.list();
    const row=f.database.database.prepare("SELECT payload_json FROM vm_pmo_runs WHERE run_id=?").get(run.runId);
    const payload={...JSON.parse(row.payload_json),planSha256:"d".repeat(64),
      runnerStartedAt:new Date().toISOString(),renderRetryHistory:[new Date().toISOString()]};
    f.database.database.prepare("UPDATE vm_pmo_runs SET state='rendering',payload_json=? WHERE run_id=?")
      .run(JSON.stringify(payload),run.runId);
    f.setPolicy({enabled:false,version:2});
    await f.runtime.cancelPendingAutomatic();
    assert.equal(f.runtime.list()[0].state,"needs_attention");
    assert.equal(f.runtime.list()[0].renderRetryHistory,undefined);

    payload.renderRetryLaunchAt=new Date().toISOString();
    payload.renderRetryStartedAt=new Date().toISOString();
    f.database.database.prepare("UPDATE vm_pmo_runs SET state='rendering',payload_json=? WHERE run_id=?")
      .run(JSON.stringify(payload),run.runId);
    await f.runtime.cancelPendingAutomatic();
    assert.equal(f.runtime.list()[0].state,"rendering");
  } finally {await f.runtime.close();await hold.release();}
});

test("restart keeps a durable render launch intent from being reopened",async t=>{
  const f=await fixture(t),hold=await preparedWhileBusy(f);
  try {
    const [run]=f.runtime.list();
    const row=f.database.database.prepare("SELECT payload_json FROM vm_pmo_runs WHERE run_id=?").get(run.runId);
    const payload={...JSON.parse(row.payload_json),planSha256:"d".repeat(64),
      runnerStartedAt:new Date().toISOString(),renderRetryHistory:[new Date().toISOString()],
      renderRetryLaunchAt:new Date().toISOString()};
    f.database.database.prepare("UPDATE vm_pmo_runs SET state='rendering',payload_json=? WHERE run_id=?")
      .run(JSON.stringify(payload),run.runId);
    await f.restart();
    await f.runtime.getTaskRun(run.taskId);
    f.setPolicy({enabled:false,version:2});
    await f.runtime.cancelPendingAutomatic();
    assert.equal(f.runtime.list()[0].state,"rendering");
    assert.deepEqual(f.runtime.list()[0].renderRetryHistory,payload.renderRetryHistory);
  } finally {await f.runtime.close();await hold.release();}
});

test("legacy persisted render start remains protected without a launch intent",async t=>{
  const f=await fixture(t),hold=await preparedWhileBusy(f);
  try {
    const [run]=f.runtime.list();
    const row=f.database.database.prepare("SELECT payload_json FROM vm_pmo_runs WHERE run_id=?").get(run.runId);
    const startedAt=new Date().toISOString();
    const payload={...JSON.parse(row.payload_json),planSha256:"d".repeat(64),
      runnerStartedAt:startedAt,renderRetryHistory:[startedAt],renderRetryStartedAt:startedAt};
    f.database.database.prepare("UPDATE vm_pmo_runs SET state='rendering',payload_json=? WHERE run_id=?")
      .run(JSON.stringify(payload),run.runId);
    await f.restart();
    await f.runtime.getTaskRun(run.taskId);
    f.setPolicy({enabled:false,version:2});
    await f.runtime.cancelPendingAutomatic();
    assert.equal(f.runtime.list()[0].state,"rendering");
  } finally {await f.runtime.close();await hold.release();}
});

test("policy preparation failures leave no task and replay can atomically reserve the automatic run", async t => {
  const f = await fixture(t);f.failNextPolicy();
  await assert.rejects(f.runtime.register(f.body,ACTOR), /temporary local policy failure/u);
  assert.equal(f.database.findFeishuTaskByEventId(f.body.event.eventId),null);
  assert.equal(f.database.database.prepare("SELECT COUNT(*) AS total FROM vm_pmo_runtime_bindings").get().total,0);
  const replay = await f.runtime.register(f.body,ACTOR);await f.runtime.wake();
  assert.equal(replay.created,true);assert.equal(f.runtime.list().length,1);
  assert.equal(f.approvals.list().length,1);
});

test("binding persistence failure rolls back trusted task creation and replay retains exactly one intent", async t => {
  const f = await fixture(t);await f.runtime.start();
  f.database.database.exec(`CREATE TEMP TRIGGER vm_binding_failure BEFORE INSERT ON vm_pmo_runtime_bindings
    BEGIN SELECT RAISE(ABORT,'binding temporarily unavailable'); END`);
  await assert.rejects(f.runtime.register(f.body,ACTOR), /binding temporarily unavailable/u);
  assert.equal(f.database.findFeishuTaskByEventId(f.body.event.eventId),null);
  f.database.database.exec("DROP TRIGGER vm_binding_failure");
  const replay = await f.runtime.register(f.body,ACTOR);await f.runtime.wake();
  assert.equal(replay.created,true);assert.equal(f.runtime.list().length,1);
  assert.equal(f.database.database.prepare("SELECT COUNT(*) AS total FROM vm_pmo_runtime_bindings").get().total,1);
});

test("immediate policy cancellation survives closing and reopening before the next worker tick", async t => {
  const f = await fixture(t);await f.runtime.register(f.body,ACTOR);await f.runtime.wake();
  f.setPolicy({enabled: false,version: 2});await f.runtime.cancelPendingAutomatic();
  f.setPolicy({enabled: true,version: 3});await f.restart();await f.runtime.start();await f.runtime.wake();
  assert.equal(f.runtime.list()[0].state,"blocked");
  assert.equal(f.runtime.list()[0].errorCode,"AUTOMATIC_EXECUTION_DISABLED");
  assert.equal(f.approvals.list().length,1);
});

test("a policy version changed while Taskboard was stopped blocks the previous automatic reservation", async t => {
  const f = await fixture(t);await f.runtime.register(f.body,ACTOR);await f.runtime.wake();await f.restart();
  f.setPolicy({enabled: true,version: 3});await f.runtime.start();await f.runtime.wake();
  assert.equal(f.runtime.list()[0].state,"blocked");assert.equal(f.runtime.list()[0].errorCode,"VM_PMO_POLICY_CHANGED");
});

test("VM attention notifications await an asynchronous download service and emit one edge", async t => {
  const f = await fixture(t);
  const notifications = [];
  const getDownloads = f.args.getDownloads;
  f.args.getDownloads = async () => ({ ...getDownloads(),
    notifyWorkflowBlocked: async value => notifications.push(value) });
  await f.restart();
  await f.runtime.register(f.body, ACTOR);
  f.setPolicy({ enabled: false, version: 2 });
  await f.runtime.wake();
  await f.runtime.wake();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.runtime.list()[0].state, "blocked");
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].subject, "VM 测试");
  assert.equal(notifications[0].status, "blocked");
  assert.match(notifications[0].reason, /自动剪辑开关已关闭/u);
});

test("a run that stops returns its running task to todo so the card no longer shows editing", async t => {
  const f = await fixture(t);
  await f.runtime.register(f.body, ACTOR);
  const taskId = f.runtime.list()[0].taskId;
  const task = f.database.getTask(taskId);
  f.database.updateTask(taskId, task.version, { status: "in_progress" }, undefined, undefined, ACTOR);
  f.setPolicy({ enabled: false, version: 2 });
  await f.runtime.wake();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.runtime.list()[0].state, "blocked");
  assert.equal(f.database.getTask(taskId).status, "todo");
});

test("explicit automatic cancellation notifies its new blocked edge once", async t => {
  const f = await fixture(t);
  const notifications = [];
  const getDownloads = f.args.getDownloads;
  f.args.getDownloads = () => ({ ...getDownloads(), notifyWorkflowBlocked: async value => notifications.push(value) });
  await f.restart();
  await f.runtime.register(f.body, ACTOR);
  f.setPolicy({ enabled: false, version: 2 });
  await f.runtime.cancelPendingAutomatic();
  await f.runtime.cancelPendingAutomatic();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.runtime.list()[0].state, "blocked");
  assert.equal(notifications.length, 1);
  assert.match(notifications[0].reason, /自动剪辑开关已关闭/u);
});

test("startup recovers a binding-conflict run only after its original approved receipt is ready", async t => {
  const oldPrivateEndpoint = {origin: "https://vm-resource.yangcong345.com",addresses: ["10.8.8.10"]};
  const currentPrivateEndpoint = {origin: "https://vm-resource.yangcong345.com",addresses: ["10.8.8.11"]};
  const f = await fixture(t,{privateEndpoints: [oldPrivateEndpoint]});
  await f.runtime.register(f.body,ACTOR);
  const [registered] = f.runtime.list();
  const approvalJobId = vmApprovalJobIdForTaskRun(registered.taskId,registered.runId);
  const request = validateVmApprovalRequest({schema_version: 1,vmid: VMID,department: "动画组",reason: "切片剪辑",
    output_root: f.directory,allowed_origins: ["https://vm-resource.yangcong345.com"],
    private_endpoints: [currentPrivateEndpoint]});
  enqueueVmApproval(f.approvals,request,{id: approvalJobId,dedupeByRequest: false});
  f.setPrivateEndpoints([currentPrivateEndpoint]);
  f.database.database.prepare("UPDATE vm_task_download_bindings SET approval_job_id = ? WHERE task_id = ?")
    .run(approvalJobId,registered.taskId);
  const row = f.database.database.prepare("SELECT payload_json FROM vm_pmo_runs WHERE run_id = ?").get(registered.runId);
  const payload = JSON.parse(row.payload_json);
  payload.binding.approvalJobId = approvalJobId;
  f.database.database.prepare(`UPDATE vm_pmo_runs SET state = 'needs_attention',
    error_code = 'VM_TASK_BINDING_CONFLICT',attempt_count = 8,payload_json = ? WHERE run_id = ?`)
    .run(JSON.stringify(payload),registered.runId);
  await f.markReady();
  const hold = await f.scheduler.request({requestId: "recovery-hold",concurrencyGroup: "autocut:slicing",
    maxConcurrent: 1,resourceGroups: ["vm-render"],queuePolicy: "per-group",fixedMaxConcurrent: true});
  t.after(() => hold.release());

  await f.restart();
  await f.runtime.start();
  await f.runtime.wake();

  const [recovered] = f.runtime.list();
  assert.equal(recovered.runId,registered.runId);
  assert.equal(recovered.state,"prepared",recovered.errorCode);
  assert.equal(recovered.approvalStatus,"ready");
  assert.equal(f.approvals.list().length,1);
  assert.equal(f.database.database.prepare("SELECT COUNT(*) AS total FROM vm_pmo_artifacts").get().total,0);
});

test("canceling pending reservations preserves a render with persisted start evidence", async t => {
  const f = await fixture(t);await f.runtime.register(f.body,ACTOR);
  const [run] = f.runtime.list(), row = f.database.database.prepare("SELECT payload_json FROM vm_pmo_runs WHERE run_id = ?").get(run.runId);
  const payload = {...JSON.parse(row.payload_json),runnerStartedAt: new Date().toISOString()};
  f.database.database.prepare("UPDATE vm_pmo_runs SET state = 'rendering',payload_json = ? WHERE run_id = ?")
    .run(JSON.stringify(payload),run.runId);
  f.setPolicy({enabled: false,version: 2});await f.runtime.cancelPendingAutomatic();
  assert.equal(f.runtime.list()[0].state,"rendering");
});

async function preparedWhileBusy(f) {
  const hold = await f.scheduler.request({requestId: "held",concurrencyGroup: `autocut:${f.packageRecord.alias}`,maxConcurrent: 1});
  await f.runtime.register(f.body,ACTOR);await f.runtime.wake();await f.markReady();await f.runtime.wake();
  assert.equal(f.runtime.list()[0].state,"prepared");assert.equal(f.scheduler.snapshot().pendingCount,1);
  return hold;
}

test("package board distinguishes a held scheduler slot from actual editing after restart", async t => {
  const f = await fixture(t), hold = await preparedWhileBusy(f);
  t.after(() => hold.release());
  const scope = {subjectKey:f.subject.subjectKey,packageAlias:f.packageRecord.alias};
  const readsBefore = {downloads:f.downloadReads,adapter:f.connects};
  const schedulerBefore = f.scheduler.snapshot();
  const [queued] = (await f.runtime.getPackageBoard(scope)).tasks;
  assert.equal(queued.state,"prepared");assert.equal(queued.waitingForSlot,true);
  assert.equal(queued.planStartedAt,null);assert.equal(queued.runnerStartedAt,null);
  assert.deepEqual(queued.writeback,{processing:null,completed:null});
  assert.deepEqual(f.scheduler.snapshot(),schedulerBefore);
  assert.deepEqual({downloads:f.downloadReads,adapter:f.connects},readsBefore);
  await f.restart();
  assert.equal((await f.runtime.getPackageBoard(scope)).tasks[0].waitingForSlot,true);
  f.setPolicy({enabled:false,version:2});await f.runtime.wake();
  const [blocked] = (await f.runtime.getPackageBoard(scope)).tasks;
  assert.equal(blocked.state,"blocked");assert.equal(blocked.waitingForSlot,false);
});

test("VM plan retry reuses the ready approval and source while appending a new input attempt", async t => {
  const f = await fixture(t);
  const hold = await preparedWhileBusy(f);
  try {
    const [before] = f.runtime.list();
    const row = f.database.database.prepare("SELECT payload_json FROM vm_pmo_runs WHERE run_id = ?").get(before.runId);
    const payload = {...JSON.parse(row.payload_json),planStartedAt:new Date().toISOString()};
    f.database.database.prepare(`UPDATE vm_pmo_runs SET state='blocked',error_code='WORD_ALIGNMENT_UNRESOLVED',
      payload_json=?,updated_at=? WHERE run_id=?`).run(JSON.stringify(payload),Date.now(),before.runId);
    const task = f.database.getTask(before.taskId);
    assert.equal((await f.runtime.getTaskRun(task.id)).canRetryPlan,true);
    await assert.rejects(f.runtime.retryPlanning(task.id,{version:task.version}),
      {code:"VM_PMO_RETRY_CONSENT_REQUIRED"});

    const queued = await f.runtime.retryPlanning(task.id,{version:task.version,
      runConsent:{allowVideoAudioAsr:true,allowConfiguredLocalOutput:true}});
    await f.runtime.wake();
    const [retried] = f.runtime.list();
    assert.equal(queued.runId,before.runId);
    assert.equal(retried.runId,before.runId);
    assert.equal(retried.planAttempt,2);
    assert.equal(retried.state,"prepared");
    assert.notEqual(retried.prepared.contextPath,before.prepared.contextPath);
    assert.equal(f.database.database.prepare("SELECT COUNT(*) AS total FROM vm_pmo_attempt_inputs WHERE run_id = ?")
      .get(before.runId).total,2);
    assert.equal(f.approvals.list().length,1);
    assert.equal(f.runtime.list()[0].acquisition.sha256,before.acquisition.sha256);
  } finally {
    await f.runtime.close();
    await hold.release();
  }
});

test("manual revision reuses one approved source and preserves the first failed input",async t=>{
  const f=await fixture(t),hold=await preparedWhileBusy(f);
  try {
    const [before]=f.runtime.list();
    const row=f.database.database.prepare("SELECT payload_json FROM vm_pmo_runs WHERE run_id = ?").get(before.runId);
    const payload={...JSON.parse(row.payload_json),planStartedAt:new Date().toISOString()};
    f.database.database.prepare(`UPDATE vm_pmo_runs SET state='blocked',error_code='UNSUPPORTED_INSTRUCTION',
      payload_json=? WHERE run_id=?`).run(JSON.stringify(payload),before.runId);
    const task=f.database.getTask(before.taskId);
    const originalInput=await readFile(path.join(path.dirname(before.prepared.contextPath),"input.json"));
    const request={version:task.version,runConsent:{allowSourceVideo:true,allowLocalPlanning:true},
      manualRevision:{sourceSha256:before.acquisition.sha256,note:"Hold the prior tail frame.",
        clips:[{startMs:0,endMs:500,freeze:{startMs:200,endMs:400,frameMs:180}}]}};
    assert.equal((await f.runtime.getTaskRun(task.id)).canRetryManualRevision,true);
    const queued=await f.runtime.retryManualRevision(task.id,request);
    await f.runtime.wake();
    const [after]=f.runtime.list();
    assert.equal(queued.runId,before.runId);
    assert.equal(after.planAttempt,2);
    assert.equal(after.state,"prepared");
    assert.notEqual(after.prepared.contextPath,before.prepared.contextPath);
    assert.deepEqual(await readFile(path.join(path.dirname(before.prepared.contextPath),"input.json")),originalInput);
    const revisedInput=JSON.parse(await readFile(path.join(path.dirname(after.prepared.contextPath),"input.json")));
    assert.equal(revisedInput.instructions[0].raw_text,before.identity.stageSnapshot.vmContext.instruction);
    assert.equal(revisedInput.manual_revision.source_sha256,before.acquisition.sha256);
    assert.equal(f.approvals.list().length,1);
  } finally {await f.runtime.close();await hold.release();}
});

test("manual revision can resume after instruction-only record drift without another approval",async t=>{
  const f=await fixture(t),hold=await preparedWhileBusy(f);
  try {
    const [before]=f.runtime.list();
    const row=f.database.database.prepare("SELECT payload_json FROM vm_pmo_runs WHERE run_id = ?").get(before.runId);
    const task=f.database.getTask(before.taskId);
    const revision={sourceSha256:before.acquisition.sha256,note:"Hold the prior tail frame.",
      clips:[{startMs:0,endMs:500,freeze:{startMs:200,endMs:400,frameMs:180}}]};
    const payload={...JSON.parse(row.payload_json),planAttempt:2,manualRevision:revision};
    delete payload.prepared;
    delete payload.planStartedAt;
    f.database.database.prepare(`UPDATE vm_pmo_runs SET state='blocked',error_code='VM_PMO_RECORD_CHANGED',
      payload_json=? WHERE run_id=?`).run(JSON.stringify(payload),before.runId);
    f.record.fields.fld_instruction="0:00--0:20";
    const request={version:task.version,runConsent:{allowSourceVideo:true,allowLocalPlanning:true},manualRevision:revision};
    assert.equal((await f.runtime.getTaskRun(task.id)).canRetryManualRevision,true);
    await f.runtime.retryManualRevision(task.id,request);
    await f.runtime.wake();
    const resumed=f.runtime.list()[0];
    assert.equal(resumed.runId,before.runId);
    assert.equal(resumed.planAttempt,2);
    assert.equal(resumed.state,"prepared");
    assert.equal(resumed.manualRevision.sourceSha256,before.acquisition.sha256);
    assert.equal(f.record.fields.fld_instruction,"0:00--0:20");
    assert.equal(f.approvals.list().length,1);
  } finally {await f.runtime.close();await hold.release();}
});

test("manual revision does not ignore VMID drift",async t=>{
  const f=await fixture(t),hold=await preparedWhileBusy(f);
  try {
    const [before]=f.runtime.list();
    const row=f.database.database.prepare("SELECT payload_json FROM vm_pmo_runs WHERE run_id = ?").get(before.runId);
    const revision={sourceSha256:before.acquisition.sha256,note:"Hold the prior tail frame.",
      clips:[{startMs:0,endMs:500}]};
    const payload={...JSON.parse(row.payload_json),planAttempt:2,manualRevision:revision};
    delete payload.prepared;
    delete payload.planStartedAt;
    f.database.database.prepare(`UPDATE vm_pmo_runs SET state='blocked',error_code='VM_PMO_RECORD_CHANGED',
      payload_json=? WHERE run_id=?`).run(JSON.stringify(payload),before.runId);
    f.record.fields.fld_vmid="678465c3d94605d24bb9361b";
    const task=f.database.getTask(before.taskId);
    await f.runtime.retryManualRevision(task.id,{version:task.version,
      runConsent:{allowSourceVideo:true,allowLocalPlanning:true},manualRevision:revision});
    await f.runtime.wake();
    assert.equal(f.runtime.list()[0].state,"blocked");
    assert.equal(f.runtime.list()[0].errorCode,"VM_PMO_RECORD_CHANGED");
    assert.equal(f.approvals.list().length,1);
  } finally {await f.runtime.close();await hold.release();}
});

test("saved-plan validation retry refuses a stray rendered file before changing run state", async t => {
  const f = await fixture(t), hold = await preparedWhileBusy(f);
  try {
    const [before] = f.runtime.list();
    const row = f.database.database.prepare("SELECT payload_json FROM vm_pmo_runs WHERE run_id = ?").get(before.runId);
    const payload = {...JSON.parse(row.payload_json),planStartedAt:new Date().toISOString()};
    f.database.database.prepare(`UPDATE vm_pmo_runs SET state='needs_attention',error_code='PLAN_INVALID',
      payload_json=? WHERE run_id=?`).run(JSON.stringify(payload),before.runId);
    const context = JSON.parse(await readFile(before.prepared.contextPath,"utf8"));
    await writeFile(context.output_path,"stray render evidence");
    const task = f.database.getTask(before.taskId);

    await assert.rejects(f.runtime.retryValidatedPlan(task.id,{version:task.version}),
      {code:"VM_PMO_RETRY_RENDER_EVIDENCE_PRESENT"});
    assert.equal(f.runtime.list()[0].state,"needs_attention");
    assert.equal(f.runtime.list()[0].errorCode,"PLAN_INVALID");
    assert.equal(f.approvals.list().length,1);
  } finally {await f.runtime.close();await hold.release();}
});

for (const mutationTiming of ["before retry", "during source validation"]) {
  test(`VM plan retry rejects a task version changed ${mutationTiming}`, async t => {
    const f = await fixture(t), hold = await preparedWhileBusy(f);
    try {
      const [before] = f.runtime.list();
      const row = f.database.database.prepare("SELECT payload_json FROM vm_pmo_runs WHERE run_id = ?").get(before.runId);
      const payload = {...JSON.parse(row.payload_json),planStartedAt:new Date().toISOString()};
      f.database.database.prepare(`UPDATE vm_pmo_runs SET state='blocked',error_code='WORD_ALIGNMENT_UNRESOLVED',
        payload_json=? WHERE run_id=?`).run(JSON.stringify(payload),before.runId);
      const task = f.database.getTask(before.taskId);
      const mutate = () => f.database.updateTask(task.id,task.version,{title:"Updated while retrying"},
        undefined,undefined,ACTOR);
      let mutationCount = 0;
      if (mutationTiming === "before retry") {mutate();mutationCount++;}
      else {
        const getDownloads = f.args.getDownloads;
        f.args.getDownloads = () => {
          if (mutationCount++ === 0) mutate();
          return getDownloads();
        };
        await f.restart();
      }
      await assert.rejects(f.runtime.retryPlanning(task.id,{version:task.version,
        runConsent:{allowVideoAudioAsr:true,allowConfiguredLocalOutput:true}}),
      {code:"VERSION_CONFLICT",status:409});
      assert.ok(mutationCount > 0);
      const [after] = f.runtime.list();
      assert.equal(after.state,"blocked");
      assert.equal(after.planAttempt ?? 1,1);
      assert.deepEqual(after.prepared,before.prepared);
      assert.equal(f.database.database.prepare("SELECT COUNT(*) AS total FROM vm_pmo_attempt_inputs WHERE run_id=?")
        .get(before.runId).total,1);
      assert.equal(f.approvals.list().length,1);
    } finally {await f.runtime.close();hold.release();}
  });
}

test("legacy runtime package identities resume unchanged v2 manifests without rewriting binding evidence", async t => {
  const f = await fixture(t);
  await f.runtime.register(f.body,ACTOR);
  await f.runtime.wake();
  const row = f.database.database.prepare("SELECT task_id,package_identity_json FROM vm_pmo_runtime_bindings").get();
  const {contractVersion,driverId,...legacyIdentity} = JSON.parse(row.package_identity_json);
  const legacyValue = JSON.stringify(legacyIdentity);
  f.database.database.prepare("UPDATE vm_pmo_runtime_bindings SET package_identity_json=? WHERE task_id=?")
    .run(legacyValue,row.task_id);
  await f.restart();
  const hold = await f.scheduler.request({requestId:"legacy-hold",concurrencyGroup:"autocut:slicing",maxConcurrent:1});
  try {
    await f.markReady();
    await f.runtime.wake();
    const [run] = f.runtime.list();
    assert.equal(run.state,"prepared",run.errorCode);
    const context = JSON.parse(await readFile(run.prepared.contextPath,"utf8"));
    const input = JSON.parse(await readFile(path.join(context.run_dir,"input.json"),"utf8"));
    assert.equal(input.schema_version,2);
    assert.equal(f.database.database.prepare("SELECT package_identity_json FROM vm_pmo_runtime_bindings WHERE task_id=?")
      .get(row.task_id).package_identity_json,legacyValue);
    assert.equal(f.approvals.list().length,1);
  } finally {await f.runtime.close();hold.release();}
});

test("preparation normalizes VMID and title while preserving the original PMO instruction", async t => {
  const f = await fixture(t);
  f.record.fields.fld_vmid = `  ${VMID}\n`;
  f.record.fields.fld_name = "  化学变化中微粒怎么变？\n";
  f.record.fields.fld_instruction = "  0:00-0:20\n";
  const hold = await preparedWhileBusy(f);
  t.after(() => hold.release());
  const [run] = f.runtime.list();
  const input = JSON.parse(await readFile(path.join(path.dirname(run.prepared.contextPath),"input.json"),"utf8"));
  assert.equal(input.source.vmid,VMID);
  assert.equal(input.instructions[0].raw_text,"  0:00-0:20\n");
  assert.equal(f.database.getFeishuTaskOrigin(run.taskId).stageSnapshot.vmContext.title,"化学变化中微粒怎么变？");
});

test("runtime composes real plan/render, verified delivery and writeback without replay after restart", {timeout: 120000}, async t => {
  if (!PYTHON) return t.skip("python is unavailable");
  const f = await fixture(t,{alias: "切片初稿",finalArchive: true});
  const manifestPath = path.join(f.packageRecord.workspacePath,"PACKAGE-MANIFEST.json");
  const reviewManifest = JSON.parse(await readFile(manifestPath,"utf8"));
  reviewManifest.version = "0.3.0";
  reviewManifest.interface.contract.version = 2;
  reviewManifest.interface.driverId = "vm_pmo_review_video_v2";
  await writeFile(manifestPath,JSON.stringify(reviewManifest));
  const sourceFile = path.join(f.directory,"fixture.mp4");
  try {
    await runCommand("ffmpeg",["-hide_banner","-loglevel","error","-y","-f","lavfi","-i",
      "color=c=black:s=1280x720:r=25:d=1","-f","lavfi","-i",
      "sine=frequency=440:sample_rate=48000:duration=1","-c:v","libx264","-preset","ultrafast",
      "-pix_fmt","yuv420p","-c:a","aac","-shortest",sourceFile],{timeout: 60000});
  } catch (error) {if (error?.code === "ENOENT") return t.skip("ffmpeg is unavailable");throw error;}
  const moduleRoot = path.join(f.packageRecord.workspacePath,"auto_cut_slicing");
  await writeFile(path.join(moduleRoot,"__init__.py"),"");
  await writeFile(path.join(moduleRoot,"vm_pmo.py"),`
import hashlib, json, os, subprocess, sys
def read(filename):
    with open(filename, encoding='utf-8') as handle:
        return json.load(handle)
def save(filename, value):
    with open(filename, 'w', encoding='utf-8') as handle:
        json.dump(value, handle)
def sha(data):
    return hashlib.sha256(data).hexdigest()
data = read(sys.argv[sys.argv.index('--input')+1])
context = read(sys.argv[sys.argv.index('--context')+1])
mode = sys.argv[1]
with open(os.path.join(context['run_dir'], 'executions.log'), 'a', encoding='utf-8') as handle:
    handle.write(mode+'\\n')
identity = {key: data[key] for key in ['protocol','schema_version','package','binding','record','review_round','delivery_target']}
results = [{key: entry[key] for key in ['instruction_id','source_field_id','raw_text']}
           | {'status':'resolved','segments':['segment-1']} for entry in data['instructions']]
common = identity | {'input_sha256':context['input_sha256'],'source_sha256':data['source']['sha256'],
                     'instruction_results':results,'error':None}
if mode == 'plan':
    version_two = data['schema_version'] == 2
    segments = ([{'segment_id':'segment-1','source_id':data['source']['source_id'],
        'source_start_us':0,'duration_us':1000000,'target_start_us':0}] if version_two else
        [{'segment_id':'segment-1','source_id':data['source']['source_id'],'start_ms':0,'end_ms':1000}])
    plan = identity | {'source':data['source'],'input_sha256':context['input_sha256'],
        'source_sha256':data['source']['sha256'],'instruction_results':results,
        'segments':segments,
        'operations':[],'expected_duration_ms':1000,'engine_plan_sha256':'b'*64}
    if version_two:
        plan['alignment_sha256'] = None
    save(context['plan_path'],plan)
    with open(context['plan_path'],'rb') as handle:
        plan_hash = sha(handle.read())
    save(context['plan_result_path'],common | {'status':'ready','plan_sha256':plan_hash})
elif mode == 'render':
    subprocess.run(['ffmpeg','-hide_banner','-loglevel','error','-y','-i',context['source_path'],
        '-vf','scale=1920:1080','-r','25','-t','1','-c:v','libx264','-preset','ultrafast',
        '-pix_fmt','yuv420p','-c:a','aac',context['output_path']],check=True)
    with open(context['output_path'],'rb') as handle:
        video = handle.read()
    with open(context['plan_path'],'rb') as handle:
        plan_hash = sha(handle.read())
    save(context['result_path'],common | {'status':'rendered','plan_sha256':plan_hash,'artifacts':[
        {'kind':'review_mp4','path':context['output_path'],'sha256':sha(video),'bytes':len(video),
         'duration_ms':1000,'width':1920,'height':1080,'fps':25,'has_audio':True,'full_decode_passed':True}]})
else:
    raise RuntimeError('unsupported mode')
`);
  f.record.fields.fld_instruction = "0:00-0:01";
  f.record.fields.fld_output = [];
  const effects = [];
  let uploadCount = 0;
  f.args.pythonPath = PYTHON;
  f.args.getAdapter = () => ({
    listFields: async () => structuredClone(f.subject.metadata.fields),
    getRecord: async () => structuredClone(f.record),
    uploadMedia: async input => {
      assert.equal(input.baseToken,f.subject.baseToken);
      assert.equal(createHash("sha256").update(await readFile(input.filePath)).digest("hex"),input.sha256);
      effects.push("upload");uploadCount++;
      return {file_token: uploadCount === 1 ? "file_vm_review" : `file_vm_review_${uploadCount}`};
    },
    updateRecord: async input => {
      assert.equal(input.fieldName,"成片");assert.equal(input.recordId,"rec_vm");
      assert.equal(input.attachments.length,uploadCount);
      f.record.fields.fld_output = structuredClone(input.attachments);effects.push("attachment");
    },
  });
  f.args.dispatchWriteback = async claim => {
    const trusted = await f.runtime.resolveWriteback(claim);
    assert.equal(trusted.target.recordId,"rec_vm");
    const option = trusted.operation.optionId;
    if (option === "opt_processing") {
      assert.ok(f.runtime.list()[0].runnerStartedAt);
      effects.push("processing");f.record.fields.fld_status = "处理中";
      f.setPolicy({enabled: false,version: 2});await f.runtime.cancelPendingAutomatic();
    } else {
      assert.ok(["opt_complete","opt_review_complete"].includes(option));
      assert.equal(f.record.fields.fld_output.length,uploadCount);
      effects.push("completed");f.record.fields.fld_status = option === "opt_complete" ? "完成" : "第1稿完成";
    }
  };
  f.record.fields.fld_status = "待归档";
  await assert.rejects(f.runtime.enqueueFinalArchive({
    event: {eventId: "evt_archive_without_delivery",baseToken: "bas_vm",tableId: "tbl_vm",recordId: "rec_vm",
      statusFieldId: "fld_status",beforeOptionIds: ["opt_complete"],afterOptionIds: ["opt_archive"],occurredAt: 400},
    binding: {subjectKey: "bas_vm:tbl_vm",configVersion: 4},
  }),{code: "VM_ARCHIVE_SOURCE_UNAVAILABLE"});
  f.record.fields.fld_status = "待剪辑";
  await f.restart();
  const created = await f.runtime.register(f.body,ACTOR);
  await f.runtime.wake();
  assert.equal(f.runtime.list()[0].state,"waiting_materials");
  assert.deepEqual(effects,[]);
  await f.markReady({sourceBytes: await readFile(sourceFile),durationMs: 1000});
  await f.runtime.wake();
  const [run] = f.runtime.list();
  assert.equal(run.state,"completed",run.errorCode);
  assert.equal(f.database.getTask(created.task.id).status,"in_review");
  assert.deepEqual(effects,["processing","upload","attachment","completed"]);
  const log = path.join(path.dirname(run.prepared.contextPath),"executions.log");
  assert.equal((await readFile(log,"utf8")).replaceAll("\r\n","\n"),"plan\nrender\n");
  assert.equal(f.scheduler.snapshot().activeCount,0);
  assert.equal(f.scheduler.snapshot().pendingCount,0);
  const frozenWritebacks = f.database.database.prepare(`SELECT id,moment FROM vm_writeback_outbox WHERE run_id = ?
    ORDER BY moment`).all(run.runId);
  f.database.database.prepare(`UPDATE vm_writeback_outbox SET state='dead_letter',attempt_count=8,
    error_code='WRITEBACK_UNAVAILABLE',version=version+1 WHERE run_id=?`).run(run.runId);
  f.record.fields.fld_status = "待剪辑";
  const failedWritebackSummary = await f.runtime.getTaskRun(created.task.id);
  assert.equal(failedWritebackSummary.canRetryWriteback,true);
  assert.equal(failedWritebackSummary.writeback.processing.errorCode,"WRITEBACK_UNAVAILABLE");
  const retryingWritebackSummary = await f.runtime.retryWriteback(created.task.id,
    {version:f.database.getTask(created.task.id).version});
  assert.equal(retryingWritebackSummary.canRetryWriteback,false);
  assert.deepEqual(retryingWritebackSummary.writeback.processing.state,"pending");
  await f.runtime.wake();
  assert.deepEqual(f.database.database.prepare(`SELECT id,moment,state FROM vm_writeback_outbox WHERE run_id = ?
    ORDER BY moment`).all(run.runId).map(entry => ({...entry})),frozenWritebacks.map(entry => ({...entry,state:"succeeded"})));
  assert.equal(f.database.getTask(created.task.id).status,"in_review");
  assert.deepEqual(effects,["processing","upload","attachment","completed","processing","completed"]);
  await assert.rejects(f.runtime.retryWriteback(created.task.id,
    {version:f.database.getTask(created.task.id).version}),{code:"VM_PMO_WRITEBACK_RETRY_NOT_ALLOWED"});
  // Cleanup of approved original media must not invalidate the confirmed MP4.
  await rm(path.join(f.directory,"source.mp4"));
  f.record.fields.fld_status = "待归档";
  const delivery = f.database.database.prepare("SELECT id FROM vm_mp4_deliveries WHERE run_id = ?").get(run.runId);
  const expectedSource = {runId:run.runId,deliveryId:delivery.id,artifactId:run.artifactId,
    sha256:run.renderResult.artifact.sha256,bytes:run.renderResult.artifact.bytes};
  const archiveRequest = {event: {eventId: "evt_final_archive",baseToken: "bas_vm",tableId: "tbl_vm",recordId: "rec_vm",
    statusFieldId: "fld_status",beforeOptionIds: ["opt_complete"],afterOptionIds: ["opt_archive"],occurredAt: 500},
    binding: {subjectKey: "bas_vm:tbl_vm",configVersion: 4},expectedSource};
  await assert.rejects(f.runtime.enqueueFinalArchive({...archiveRequest,event:{...archiveRequest.event,
    eventId:"evt_final_archive_wrong_source"},expectedSource:{...expectedSource,runId:"run_wrong"}}),
  {code:"VM_ARCHIVE_SOURCE_SUPERSEDED"});
  const frozenInputPath = path.join(path.dirname(run.prepared.contextPath),"input.json");
  const frozenInputBytes = await readFile(frozenInputPath);
  await writeFile(frozenInputPath,Buffer.concat([frozenInputBytes,Buffer.from(" ")]));
  await assert.rejects(f.runtime.enqueueFinalArchive({...archiveRequest,event:{...archiveRequest.event,
    eventId:"evt_archive_changed_input"}}),{code:"VM_DELIVERY_UNTRUSTED"});
  await writeFile(frozenInputPath,frozenInputBytes);
  const deliveredBytes = await readFile(run.renderResult.artifact.path);
  await writeFile(run.renderResult.artifact.path,Buffer.concat([deliveredBytes,Buffer.from("changed")]));
  await assert.rejects(f.runtime.enqueueFinalArchive({...archiveRequest,event:{...archiveRequest.event,
    eventId:"evt_archive_changed_mp4"}}),{code:"VM_DELIVERY_ARTIFACT_CHANGED"});
  await writeFile(run.renderResult.artifact.path,deliveredBytes);
  const queuedArchive = await f.runtime.enqueueFinalArchive(archiveRequest);
  assert.equal(queuedArchive.created,true);
  assert.equal(queuedArchive.job.state,"pending");
  await f.runtime.wake();
  f.database.database.prepare("UPDATE vm_final_archive_jobs SET state='conflict',error_code='VM_ARCHIVE_DIRECTORY_INVALID' WHERE event_id=?")
    .run(archiveRequest.event.eventId);
  const recoveredDirectory=await f.runtime.retryFinalArchiveDirectory(archiveRequest);
  assert.equal(recoveredDirectory.job.id,queuedArchive.job.id);
  assert.equal(recoveredDirectory.created,false);
  await f.runtime.wake();
  const archivedReplay = await f.runtime.enqueueFinalArchive(archiveRequest);
  assert.equal(archivedReplay.created,false);
  assert.equal(archivedReplay.job.state,"published");
  assert.deepEqual(await readFile(path.join(f.directory,"archive","化学变化中微粒怎么变？.mp4")),
    await readFile(run.renderResult.artifact.path));
  await f.restart();await f.runtime.wake();
  const replay = await f.runtime.register(f.body,ACTOR);await f.runtime.wake();
  assert.equal(replay.created,false);assert.equal(f.runtime.list()[0].runId,run.runId);
  assert.equal(f.runtime.list()[0].state,"completed");
  assert.equal((await readFile(log,"utf8")).replaceAll("\r\n","\n"),"plan\nrender\n");
  assert.deepEqual(effects,["processing","upload","attachment","completed","processing","completed"]);

  const {expectedSource: _expectedSource, ...unguardedArchiveRequest} = archiveRequest;

  f.subject.statusField.options.push({optionId: "opt_review",name: "待修改"},
    {optionId: "opt_review_complete",name: "第1稿完成"});
  f.subject.metadata.fields[0].options.push({id: "opt_review",name: "待修改"},
    {id: "opt_review_complete",name: "第1稿完成"});
  f.subject.metadata.fields.push({fieldId: "fld_review_instruction",fieldName: "审核意见",type: 1,uiType: "Text"});
  f.subject.vmWorkflow.stages.review = {enabled: true,statusFieldId: "fld_status",triggerOptionId: "opt_review",
    instructionFieldId: "fld_review_instruction",instructionAttachmentsFieldId: null,writeback: {
      processing: {fieldId: "fld_status",optionId: "opt_processing"},
      completed: {fieldId: "fld_status",optionId: "opt_review_complete"}}};
  f.record.fields.fld_status = "待修改";
  f.record.fields.fld_review_instruction = "剪掉‘上一章’三个字，其他不变";
  f.setPolicy({enabled: true,version: 3});
  const reviewBody = {event: {eventId: "evt_review",baseToken: "bas_vm",tableId: "tbl_vm",
    recordId: "rec_vm",statusFieldId: "fld_status",beforeOptionId: "opt_complete",afterOptionId: "opt_review",
    occurredAt: 600},binding: {subjectKey: "bas_vm:tbl_vm",configVersion: 4,stageId: "review"}};
  f.subject.packageRoute.packageAlias = "other-package";f.packageRecord.alias = "other-package";
  await assert.rejects(f.runtime.register({...reviewBody,event:{...reviewBody.event,eventId:"evt_other_package"}},ACTOR),
    {code:"VM_REVIEW_PARENT_UNAVAILABLE"});
  f.record.fields.fld_status = "待归档";
  await assert.rejects(f.runtime.enqueueFinalArchive({...unguardedArchiveRequest,event:{...unguardedArchiveRequest.event,
    eventId:"evt_other_package_archive",occurredAt:550}}),{code:"VM_ARCHIVE_SOURCE_UNAVAILABLE"});
  f.subject.packageRoute.packageAlias = "切片初稿";f.packageRecord.alias = "切片初稿";
  f.record.fields.fld_status = "待修改";
  const downloadReadsBeforeReview = f.downloadReads;
  let review;
  const held = await f.scheduler.request({requestId: "review-hold",concurrencyGroup: "autocut:切片初稿",
    maxConcurrent: 1});
  try {
    review = await f.runtime.register(reviewBody,ACTOR);
    assert.equal(review.created,true);
    const delayedWriteback = f.database.database.prepare(`SELECT id,version FROM vm_writeback_outbox
      WHERE run_id = ? AND moment = 'completed'`).get(run.runId);
    const claimToken = "delayed_old_round_claim";
    f.database.database.prepare(`UPDATE vm_writeback_outbox SET state='processing',version=version+1,
      claim_token=?,lease_until=?,next_attempt_at=NULL WHERE id=?`)
      .run(claimToken,new Date(Date.now()+60_000).toISOString(),delayedWriteback.id);
    await assert.rejects(f.runtime.resolveWriteback({operationId: delayedWriteback.id,claimToken,
      version: delayedWriteback.version+1}),{code: "VM_WRITEBACK_STAGE_ADVANCED"});
    const deliveryId = f.database.database.prepare("SELECT id FROM vm_mp4_deliveries WHERE run_id = ?").get(run.runId).id;
    const parent = review.origin.stageSnapshot.reviewParent;
    assert.deepEqual(parent,{runId: run.runId,artifactId: run.artifactId,deliveryId,
      localPath: run.renderResult.artifact.path,sha256: run.renderResult.artifact.sha256,
      bytes: run.renderResult.artifact.bytes,durationMs: run.renderResult.artifact.duration_ms,reviewRound: 0});
    await f.runtime.wake();
    const reviewRun = f.runtime.list().find(item => item.taskId === review.task.id);
    assert.equal(reviewRun.state,"prepared",reviewRun.errorCode);
    assert.equal(f.approvals.list().length,1);
    const reviewContext = JSON.parse(await readFile(reviewRun.prepared.contextPath,"utf8"));
    const reviewInput = JSON.parse(await readFile(path.join(reviewContext.run_dir,"input.json"),"utf8"));
    assert.equal(reviewInput.schema_version,2);
    assert.equal(reviewInput.binding.stage_id,"review");
    assert.deepEqual(reviewInput.review_round.parent,{kind: "managed_run",run_id: run.runId,
      artifact_id: run.artifactId,delivery_id: deliveryId,sha256: parent.sha256,bytes: parent.bytes,
      duration_ms: parent.durationMs});
    assert.equal(reviewInput.source.timeline_basis,"previous_review_video");
    assert.equal(reviewInput.instructions[0].raw_text,"剪掉‘上一章’三个字，其他不变");
    assert.equal(reviewRun.prepared.outputFilename,"化学变化中微粒怎么变？_第1稿.mp4");
    const beforeRetryReads = f.downloadReads;
    const retryPayload = JSON.parse(f.database.database.prepare("SELECT payload_json FROM vm_pmo_runs WHERE run_id=?")
      .get(reviewRun.runId).payload_json);
    retryPayload.planStartedAt = new Date().toISOString();
    f.database.database.prepare("UPDATE vm_pmo_runs SET state='blocked',error_code='WORD_ALIGNMENT_UNRESOLVED',payload_json=? WHERE run_id=?")
      .run(JSON.stringify(retryPayload),reviewRun.runId);
    const reviewTask = f.database.getTask(review.task.id);
    assert.equal((await f.runtime.getTaskRun(reviewTask.id)).canRetryPlan,true);
    await f.runtime.retryPlanning(reviewTask.id,{version:reviewTask.version,
      runConsent:{allowVideoAudioAsr:true,allowConfiguredLocalOutput:true}});
    await f.runtime.wake();
    const retriedReview = f.runtime.list().find(item=>item.taskId===review.task.id);
    assert.equal(retriedReview.state,"prepared",retriedReview.errorCode);
    assert.equal(retriedReview.planAttempt,2);
    assert.notEqual(retriedReview.prepared.contextPath,reviewRun.prepared.contextPath);
    assert.deepEqual(retriedReview.acquisition,reviewRun.acquisition);
    assert.equal(f.downloadReads,beforeRetryReads,"review retries must never consult VM approvals");
    assert.equal(f.approvals.list().length,1);
  } finally { await held.release(); }
  await f.runtime.wake();
  const firstReviewRun = f.runtime.list().find(item => item.taskId === review.task.id);
  assert.equal(firstReviewRun.state,"completed",firstReviewRun.errorCode);
  f.record.fields.fld_status = "待修改";f.record.fields.fld_review_instruction = "保留 0:00-0:01";
  f.setPolicy({enabled:true,version:4});
  const secondReviewBodies = [700,701].map((occurredAt,index) => ({...reviewBody,
    event:{...reviewBody.event,eventId:`evt_review_2_${index}`,occurredAt}}));
  const competingReviews = await Promise.allSettled(secondReviewBodies.map(body => f.runtime.register(body,ACTOR)));
  assert.equal(competingReviews.filter(result => result.status === "fulfilled").length,1,
    "concurrent edges must not create sibling reviews from one parent");
  const secondReview = competingReviews.find(result => result.status === "fulfilled").value;
  const secondReviewBody = secondReviewBodies.find(body => body.event.eventId === secondReview.origin.eventId);
  assert.equal(secondReview.origin.stageSnapshot.reviewRound,2);
  assert.equal(secondReview.origin.stageSnapshot.reviewParent.runId,firstReviewRun.runId);
  const boardBeforeRender = await f.runtime.getPackageBoard({subjectKey:f.subject.subjectKey,packageAlias:"切片初稿"});
  assert.equal(boardBeforeRender.tasks.find(item => item.taskId === review.task.id).supersededByTaskId,secondReview.task.id);
  assert.equal(boardBeforeRender.tasks.find(item => item.taskId === secondReview.task.id).parentTaskId,review.task.id);
  f.record.fields.fld_status = "待归档";
  await assert.rejects(f.runtime.enqueueFinalArchive({...unguardedArchiveRequest,event:{...unguardedArchiveRequest.event,
    eventId:"evt_archive_obsolete_round",occurredAt:650}}),{code:"VM_ARCHIVE_SOURCE_SUPERSEDED"});
  f.record.fields.fld_status = "待修改";
  await f.runtime.wake();
  const secondReviewRun = f.runtime.list().find(item => item.taskId === secondReview.task.id);
  assert.equal(secondReviewRun.state,"completed",secondReviewRun.errorCode);
  assert.equal(f.approvals.list().length,1);
  assert.equal(f.downloadReads,downloadReadsBeforeReview);
  assert.equal(uploadCount,3);
  const replayedReview = await f.runtime.register(secondReviewBody,ACTOR);
  assert.equal(replayedReview.created,false);assert.equal(replayedReview.task.id,secondReview.task.id);
  f.record.fields.fld_status = "待归档";f.record.fields.fld_name = "审核成片";
  const finalReviewArchive = {...unguardedArchiveRequest,event:{...unguardedArchiveRequest.event,eventId:"evt_archive_review_2",occurredAt:800}};
  await f.runtime.enqueueFinalArchive(finalReviewArchive);await f.runtime.wake();
  const finalBoard = await f.runtime.getPackageBoard({subjectKey:f.subject.subjectKey,packageAlias:"切片初稿"});
  const finalEvidence = finalBoard.tasks.find(item => item.taskId === secondReview.task.id);
  assert.equal(finalEvidence.latestDelivered,true);
  assert.equal(finalEvidence.archive.state,"published");
  assert.equal(finalEvidence.archive.sourceRunId,secondReviewRun.runId);
  assert.equal(finalEvidence.archive.eventId,"evt_archive_review_2");
  assert.ok(finalEvidence.runnerStartedAt);assert.ok(finalEvidence.completedAt);
  assert.deepEqual(await readFile(path.join(f.directory,"archive","审核成片.mp4")),
    await readFile(secondReviewRun.renderResult.artifact.path));
});

test("a package blocked while waiting for a slot releases its request instead of taking resources later", async t => {
  const f = await fixture(t), hold = await preparedWhileBusy(f);
  f.packageRecord.state = "disabled";await f.runtime.wake();
  assert.equal(f.runtime.list()[0].state,"blocked");assert.equal(f.runtime.list()[0].errorCode,"VM_PMO_PACKAGE_CHANGED");
  hold.release();await Promise.resolve();
  assert.equal(f.scheduler.snapshot().activeCount,0);assert.equal(f.scheduler.snapshot().pendingCount,0);
});

test("a recovered planning attempt rejects input and context rebound to a different task", async t => {
  const f = await fixture(t), hold = await preparedWhileBusy(f), [run] = f.runtime.list();
  const context = JSON.parse(await readFile(run.prepared.contextPath,"utf8"));
  const inputPath = path.join(context.run_dir,"input.json"), input = JSON.parse(await readFile(inputPath,"utf8"));
  input.binding.task_id = "different-task";
  const bytes = Buffer.from(JSON.stringify(input));context.input_sha256 = createHash("sha256").update(bytes).digest("hex");
  await writeFile(inputPath,bytes);await writeFile(run.prepared.contextPath,JSON.stringify(context));
  const row = f.database.database.prepare("SELECT payload_json FROM vm_pmo_runs WHERE run_id = ?").get(run.runId);
  const payload = {...JSON.parse(row.payload_json),planStartedAt: new Date().toISOString()};
  f.database.database.prepare("UPDATE vm_pmo_runs SET state = 'planning',payload_json = ? WHERE run_id = ?")
    .run(JSON.stringify(payload),run.runId);
  await f.restart();hold.release();await f.runtime.start();await f.runtime.wake();
  assert.equal(f.runtime.list()[0].state,"needs_attention");assert.equal(f.runtime.list()[0].errorCode,"VM_PMO_INPUT_CHANGED");
  assert.equal(f.scheduler.snapshot().activeCount,0);
});

test("Chinese package aliases register and wait for approval through the independent VM workflow", async t => {
  const f = await fixture(t,{alias: "切片初稿"});
  const result = await f.runtime.register(f.body,ACTOR);await f.runtime.wake();
  assert.equal(result.origin.packageAlias,"切片初稿");assert.equal(f.runtime.list()[0].state,"waiting_materials");
  assert.equal(f.approvals.list().length,1);assert.equal(f.scheduler.snapshot().activeCount,0);
});

test("a simulated VM event cannot create a task, initialize approval, or create run folders", async t => {
  const f = await fixture(t), simulated = structuredClone(f.body);simulated.event.deliverySource = "simulation";
  await assert.rejects(f.runtime.register(simulated,ACTOR), {code: "SIMULATION_VM_TASK_FORBIDDEN"});
  assert.equal(f.database.findFeishuTaskByEventId(f.body.event.eventId),null);
  assert.equal(f.runtime.list().length,0);assert.equal(f.downloadReads,0);assert.equal(f.connects,0);
  await assert.rejects(access(f.args.runRoot),{code: "ENOENT"});
});

test("runtime readiness and draft package validation are local and side-effect free", async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.runtime.ready(), {available: true,workflowTemplate: TEMPLATE});
  assert.equal(await f.runtime.validateVmPackage({...f.packageRecord,state: "draft"}), true);
  assert.equal(f.connects, 0);assert.equal(f.downloadReads, 0);
  await assert.rejects(access(f.args.runRoot), {code: "ENOENT"});
});

test("package board reads are local, sanitized and do not initialize or advance workers", async t => {
  const f = await fixture(t);
  const tables = () => f.database.database.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all();
  const before = tables();
  assert.deepEqual(await f.runtime.getPackageBoard({subjectKey: f.subject.subjectKey, packageAlias: "slicing"}),
    {subjectKey: f.subject.subjectKey, packageAlias: "slicing", tasks: []});
  assert.deepEqual(tables(), before);
  assert.equal(f.downloadReads, 0);assert.equal(f.connects, 0);
  const created = await f.runtime.register(f.body, ACTOR);
  const runsBefore = f.runtime.list();
  const readsBefore = {downloads:f.downloadReads,adapter:f.connects};
  const board = await f.runtime.getPackageBoard({subjectKey: f.subject.subjectKey, packageAlias: "slicing"});
  assert.equal(board.tasks.length, 1);assert.equal(board.tasks[0].taskId, created.task.id);
  assert.equal(board.tasks[0].state, "waiting_materials");
  assert.deepEqual(board.tasks[0].writeback, {processing: null, completed: null});
  assert.deepEqual(f.runtime.list(), runsBefore);
  assert.deepEqual({downloads:f.downloadReads,adapter:f.connects}, readsBefore);
  assert.doesNotMatch(JSON.stringify(board), /workspacePath|python|receipt_path|trusted local prompt|instruction|vmid|token/i);
  assert.deepEqual((await f.runtime.getPackageBoard({subjectKey: f.subject.subjectKey, packageAlias: "other"})).tasks, []);
  await f.restart();
  assert.equal((await f.runtime.getPackageBoard({subjectKey: f.subject.subjectKey, packageAlias: "slicing"})).tasks[0].taskId,
    created.task.id);
});

test("package boards retain historical manual snapshots and ignore forged descriptions", async t => {
  const f = await fixture(t,{enabled:false});
  const first = await f.runtime.register(f.body,ACTOR);
  f.subject.packageRoute.packageAlias = "second-package";f.packageRecord.alias = "second-package";
  const second = await f.runtime.register({...f.body,event:{...f.body.event,eventId:"evt_second_package",occurredAt:300}},ACTOR);
  const fake = f.database.createTask({projectId:subjectProjectId(f.subject.subjectKey),title:"forged VM task",
    description:first.task.description,status:"todo",priority:"high",labels:["feishu"],actor:ACTOR,assignee:ACTOR,
    startDate:null,dueDate:null,recurrence:null,developmentContext:null});
  const firstBoard = await f.runtime.getPackageBoard({subjectKey:f.subject.subjectKey,packageAlias:"slicing"});
  const secondBoard = await f.runtime.getPackageBoard({subjectKey:f.subject.subjectKey,packageAlias:"second-package"});
  assert.deepEqual(firstBoard.tasks.map(task => task.taskId),[first.task.id]);
  assert.deepEqual(secondBoard.tasks.map(task => task.taskId),[second.task.id]);
  assert.equal(firstBoard.tasks[0].runId,null);assert.equal(firstBoard.tasks[0].state,"todo");
  assert.equal(firstBoard.tasks[0].supersededByTaskId,null);
  assert.ok(!firstBoard.tasks.some(task => task.taskId === fake.id));
});

test("runtime activation accepts initial-only profiles and rejects disabled package or missing runner", async t => {
  const f = await fixture(t);
  assert.equal(await f.runtime.validateActivation({subject: f.subject,packageAlias: "slicing",config: f.subject.vmWorkflow}), true);
  f.packageRecord.state = "disabled";
  await assert.rejects(f.runtime.validateActivation({subject: f.subject,packageAlias: "slicing",config: f.subject.vmWorkflow}), {code: "PACKAGE_DISABLED"});
  f.packageRecord.state = "enabled";
  await rm(path.join(f.packageRecord.workspacePath,"auto_cut_slicing","vm_pmo.py"));
  await assert.rejects(f.runtime.validateVmPackage(f.packageRecord), {code: "VM_PMO_PACKAGE_NOT_READY"});
});

test("runtime activation requires the v2 package contract for an enabled review stage", async t => {
  const f = await fixture(t,{contractVersion: 1});
  const reviewStage = { enabled: true, statusFieldId: "fld_status", triggerOptionId: "opt_review",
    instructionFieldId: "fld_review_instruction", instructionAttachmentsFieldId: null,
    writeback: structuredClone(f.subject.vmWorkflow.stages.initial.writeback) };
  f.subject.statusField.options.push({ optionId: "opt_review", name: "待修改" });
  f.subject.metadata.fields[0].options.push({ id: "opt_review", name: "待修改" });
  f.subject.metadata.fields.push({ fieldId: "fld_review_instruction", fieldName: "审核意见", type: 1, uiType: "Text" });
  f.subject.vmWorkflow.stages.review = reviewStage;
  await assert.rejects(f.runtime.validateActivation({ subject: f.subject, packageAlias: "slicing",
    config: f.subject.vmWorkflow }), { code: "VM_PMO_PACKAGE_NOT_READY" });
  const manifestPath = path.join(f.packageRecord.workspacePath, "PACKAGE-MANIFEST.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.interface.contract.version = 2;
  manifest.interface.driverId = "vm_pmo_review_video_v2";
  await writeFile(manifestPath, JSON.stringify(manifest));
  assert.equal(await f.runtime.validateActivation({ subject: f.subject, packageAlias: "slicing",
    config: f.subject.vmWorkflow }), true);
});

for (const contractVersion of [null, 1]) test(`initial-only execution rejects a missing/v1 protocol declaration (${contractVersion})`, async t => {
  const f = await fixture(t,{contractVersion: contractVersion ?? 2});
  if (contractVersion === null) {
    const manifestPath = path.join(f.packageRecord.workspacePath,"PACKAGE-MANIFEST.json");
    const manifest = JSON.parse(await readFile(manifestPath,"utf8"));
    delete manifest.interface.contract;
    delete manifest.interface.driverId;
    await writeFile(manifestPath,JSON.stringify(manifest));
  }
  await assert.rejects(f.runtime.validateVmPackage(f.packageRecord),{code:"VM_PMO_PACKAGE_NOT_READY"});
  await assert.rejects(f.runtime.validateActivation({subject:f.subject,packageAlias:"slicing",
    config:f.subject.vmWorkflow}),{code:"VM_PMO_PACKAGE_NOT_READY"});
  await assert.rejects(f.runtime.register(f.body,ACTOR),{code:"VM_PMO_PACKAGE_NOT_READY"});
  assert.equal(f.database.findFeishuTaskByEventId(f.body.event.eventId),null);
  assert.equal(f.approvals.list().length,0);
  assert.equal(f.downloadReads,0);
  await assert.rejects(access(f.args.runRoot),{code:"ENOENT"});
});

test("new automatic tasks wait on approval without holding a scheduler slot or creating input folders", async t => {
  const f = await fixture(t);
  const first = await f.runtime.register(f.body, ACTOR);
  await f.runtime.wake();
  const [run] = f.runtime.list();
  assert.equal(first.created, true);assert.equal(run.state,"waiting_materials");
  assert.equal(f.approvals.list().length,1);assert.equal(f.scheduler.snapshot().activeCount,0);
  await assert.rejects(access(f.args.runRoot),{code: "ENOENT"});
  await f.restart();
  const replay = await f.runtime.register(f.body,ACTOR);
  assert.equal(replay.created,false);assert.equal(f.runtime.list()[0].runId,run.runId);
  await f.runtime.wake();assert.equal(f.approvals.list().length,1);
});

test("switching automatic policy off blocks pending runs and switching on does not replay historical tasks", async t => {
  const f = await fixture(t);
  await f.runtime.register(f.body,ACTOR);
  f.setPolicy({enabled: false,version: 2});await f.runtime.wake();
  assert.equal(f.runtime.list()[0].state,"blocked");
  assert.equal(f.runtime.list()[0].errorCode,"AUTOMATIC_EXECUTION_DISABLED");
  assert.equal(f.approvals.list().length,0);
  f.setPolicy({enabled: true,version: 3});await f.runtime.register(f.body,ACTOR);await f.runtime.wake();
  assert.equal(f.runtime.list()[0].state,"blocked");assert.equal(f.approvals.list().length,0);
  const g = await fixture(t,{enabled: false});await g.runtime.register(g.body,ACTOR);
  assert.equal(g.runtime.list().length,0);assert.equal(g.downloadReads,0);
  g.setPolicy({enabled: true,version: 2});await g.runtime.register(g.body,ACTOR);await g.runtime.wake();
  assert.equal(g.runtime.list().length,0);assert.equal(g.approvals.list().length,0);
});

test("first input preparation rejects changed PMO instructions before creating folders or taking a slot", async t => {
  const f = await fixture(t);
  await f.runtime.register(f.body,ACTOR);await f.runtime.wake();await f.markReady();
  f.record.fields.fld_instruction = "0:10-0:20";
  await f.runtime.wake();
  assert.equal(f.runtime.list()[0].state,"blocked");
  assert.equal(f.runtime.list()[0].errorCode,"VM_PMO_RECORD_CHANGED");
  await assert.rejects(access(f.args.runRoot),{code: "ENOENT"});
  assert.equal(f.scheduler.snapshot().activeCount,0);
});

test("package edits after registration cannot silently change the frozen manifest identity", async t => {
  const f = await fixture(t);await f.runtime.register(f.body,ACTOR);
  const file = path.join(f.packageRecord.workspacePath,"PACKAGE-MANIFEST.json");
  const manifest = JSON.parse(await readFile(file,"utf8"));manifest.version = "0.2.2";await writeFile(file,JSON.stringify(manifest));
  await f.runtime.wake();
  assert.equal(f.runtime.list()[0].state,"blocked");assert.equal(f.runtime.list()[0].errorCode,"VM_PMO_PACKAGE_CHANGED");
  assert.equal(f.approvals.list().length,0);
});

async function failApprovedDownload(f) {
  await f.runtime.register(f.body,ACTOR);
  await f.runtime.wake();
  const job = f.approvals.list()[0], claim = f.approvals.claim(job.id);
  Object.assign(claim.job,{status: "needs_attention",last_error: "VM_SOURCE_TIMEOUT",application_id: "app_vm",
    instance_code: "instance_vm",media_wait_started_at: 1,media_deadline_at: 2});
  f.approvals.save(job.id,claim.leaseToken,claim.job,{release: true});
  await f.runtime.wake();
  return f.runtime.list()[0];
}
function outbox(f) {
  return f.database.database.prepare("SELECT idempotency_key,moment,operation_json FROM vm_writeback_outbox ORDER BY created_at,id").all();
}
async function settledManual(f,taskId) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const run = await f.runtime.getTaskRun(taskId);
    if (run.downloadFailure?.manualSourceState !== "pending") return run;
    await new Promise(resolve => setTimeout(resolve,50));
  }
  throw new Error("manual source did not settle");
}
const manualEdge = (eventId) => ({event: {eventId,baseToken: "bas_vm",tableId: "tbl_vm",recordId: "rec_vm",
  statusFieldId: "fld_status",beforeOptionId: "opt_failed",afterOptionId: "opt_source"},
binding: {subjectKey: "bas_vm:tbl_vm",configVersion: 4}});

test("a stopped approved VM download writes download failed and explains the manual source", async t => {
  const f = await fixture(t,{material: true});
  const run = await failApprovedDownload(f);
  assert.equal(run.state,"blocked");assert.equal(run.errorCode,"VM_DOWNLOAD_FAILED");
  const summary = await f.runtime.getTaskRun(run.taskId);
  assert.equal(summary.downloadFailure.approved,true);
  assert.equal(summary.downloadFailure.reason,"VM_SOURCE_TIMEOUT");
  assert.equal(summary.downloadFailure.manualSourceFile,`人工素材/${VMID}.mp4`);
  assert.deepEqual(outbox(f).map(row => [row.idempotency_key,JSON.parse(row.operation_json).optionId]),
    [[`vm:${run.runId}:download_failed:auto`,"opt_failed"]]);
});

test("an operator source that is missing is refused, rewritten as failed and can be retried", async t => {
  const f = await fixture(t,{material: true});
  const run = await failApprovedDownload(f);
  assert.equal((await f.runtime.submitManualSource(manualEdge("evt_manual_1"))).state,"accepted");
  const refused = await settledManual(f,run.taskId);
  assert.equal(refused.state,"blocked");
  assert.equal(refused.downloadFailure.reason,"VM_MANUAL_SOURCE_MISSING");
  assert.equal(outbox(f).filter(row => row.moment === "download_failed").length,2);
  assert.deepEqual(await f.runtime.submitManualSource(manualEdge("evt_manual_1")),{state: "rejected",taskId: run.taskId});
  assert.deepEqual(await f.runtime.submitManualSource({...manualEdge("evt_other"),
    event: {...manualEdge("evt_other").event,beforeOptionId: "opt_other"}}),{state: "ignored"});
  await assert.rejects(() => f.runtime.submitManualSource({event: manualEdge("x").event}),{code: "VM_MANUAL_SOURCE_INPUT_INVALID"});
});

test("an unapproved failure refuses an operator source and restores download failed", async t => {
  const f = await fixture(t,{material: true});
  await f.runtime.register(f.body,ACTOR);await f.runtime.wake();
  const job = f.approvals.list()[0], claim = f.approvals.claim(job.id);
  Object.assign(claim.job,{status: "rejected",last_error: "VM_APPROVAL_REJECTED",application_id: "app_vm"});
  f.approvals.save(job.id,claim.leaseToken,claim.job,{release: true});
  await f.runtime.wake();
  const run = f.runtime.list()[0];
  assert.equal(run.downloadFailure.approved,false);
  assert.deepEqual(await f.runtime.submitManualSource(manualEdge("evt_manual")),{state: "rejected",taskId: run.taskId});
  assert.equal(f.runtime.list()[0].manualSource,undefined);
  assert.equal(outbox(f).filter(row => row.moment === "download_failed").length,2);
});

test("a verified operator VMID.mp4 continues the same approved run", async t => {
  const f = await fixture(t,{material: true});
  const run = await failApprovedDownload(f);
  const folder = path.join(f.directory,"人工素材");
  await mkdir(folder,{recursive: true});
  await runCommand("ffmpeg",["-v","error","-f","lavfi","-i","testsrc=size=1280x720:rate=25:duration=1",
    "-f","lavfi","-i","sine=frequency=440:duration=1","-shortest","-c:v","libx264","-pix_fmt","yuv420p",
    "-c:a","aac",path.join(folder,`${VMID.toUpperCase()}.mp4`)]);
  assert.equal((await f.runtime.submitManualSource(manualEdge("evt_manual"))).state,"accepted");
  const accepted = await settledManual(f,run.taskId);
  assert.equal(accepted.materialSource,"manual");
  assert.equal(accepted.downloadFailure,undefined);
  const stored = f.runtime.list()[0];
  assert.equal(stored.runId,run.runId);
  assert.equal(stored.acquisition.vmid_binding,"operator_asserted");
  assert.equal(stored.manualSource.state,"accepted");
  assert.equal(f.approvals.list().length,1);
  assert.equal(outbox(f).some(row => row.moment === "materials_ready"),false);
});

async function stoppedOnStatusChange(f) {
  await f.runtime.register(f.body,ACTOR);
  await f.runtime.wake();
  await f.markReady();
  // The operator moved the record off the trigger while preparation was reading it.
  f.record.fields.fld_status = "准备";
  await f.runtime.wake();
  const [run] = f.runtime.list();
  assert.deepEqual([run.state,run.errorCode],["blocked","VM_RECORD_STATUS_CHANGED"]);
  assert.equal(run.acquisition.vmid_binding,"vm_api_verified");
  return run;
}

test("a verified download continues a run that only stopped because the record's status moved",async t=>{
  const f = await fixture(t,{material: true});
  const run = await stoppedOnStatusChange(f);
  const summary = await f.runtime.getTaskRun(run.taskId);
  assert.equal(summary.canResumeSource,true);
  // The operator or Taskboard's own write put the record on a source option before the recovery.
  f.record.fields.fld_status = "素材已就绪";
  const hold = await f.scheduler.request({requestId:"resume-hold",concurrencyGroup:"autocut:slicing",
    maxConcurrent:1,resourceGroups:["vm-render"],queuePolicy:"per-group",fixedMaxConcurrent:true});
  t.after(() => hold.release());
  const resumed = await f.runtime.resumeDownloadedSource(run.taskId,
    {version: f.database.getTask(run.taskId).version});
  assert.equal(resumed.state,"ready");
  assert.equal(resumed.errorCode,null);
  // The board summary hides paths; the run itself keeps exactly the material it verified.
  assert.deepEqual(f.runtime.list().find(entry => entry.runId === run.runId).acquisition,run.acquisition);
  // The same run prepares with the same material: no new approval and no new download request.
  for (let attempt = 0; attempt < 100 && f.runtime.list()[0].state !== "prepared"; attempt++)
    await new Promise(resolve => setTimeout(resolve,20));
  assert.equal(f.runtime.list()[0].state,"prepared");
  assert.equal(f.approvals.list().length,1);
});

test("a records' own source option does not stop preparation after a verified download",async t=>{
  const f = await fixture(t,{material: true});
  const hold = await f.scheduler.request({requestId:"option-hold",concurrencyGroup:"autocut:slicing",
    maxConcurrent:1,resourceGroups:["vm-render"],queuePolicy:"per-group",fixedMaxConcurrent:true});
  t.after(() => hold.release());
  await f.runtime.register(f.body,ACTOR);
  await f.runtime.wake();
  await f.markReady();
  // Taskboard itself writes 下载失败 or 素材已就绪; neither may be read as someone else's edit.
  f.record.fields.fld_status = "下载失败";
  await f.runtime.wake();
  assert.equal(f.runtime.list()[0].state,"prepared",f.runtime.list()[0].errorCode);
  f.record.fields.fld_status = "素材已就绪";
  await f.runtime.wake();
  assert.equal(f.runtime.list()[0].state,"prepared",f.runtime.list()[0].errorCode);
});

test("resume refuses a stale task version and a run with no verified material",async t=>{
  const f = await fixture(t,{material: true});
  const run = await stoppedOnStatusChange(f);
  await assert.rejects(() => f.runtime.resumeDownloadedSource(run.taskId,
    {version: f.database.getTask(run.taskId).version + 1}),{code:"VERSION_CONFLICT"});
  await assert.rejects(() => f.runtime.resumeDownloadedSource(run.taskId,{}),{code:"VM_PMO_RESUME_CONSENT_REQUIRED"});
  // Matching the receipt bytes is what licenses the resume; a changed file refuses it.
  const job = f.approvals.list()[0], claim = f.approvals.claim(job.id);
  await writeFile(job.acquisition.path,Buffer.from("replaced source"));
  f.approvals.save(job.id,claim.leaseToken,claim.job,{release: true});
  f.record.fields.fld_status = "素材已就绪";
  await assert.rejects(() => f.runtime.resumeDownloadedSource(run.taskId,
    {version: f.database.getTask(run.taskId).version}),{code:"VM_PMO_RESUME_SOURCE_CHANGED"});
  assert.deepEqual([f.runtime.list()[0].state,f.runtime.list()[0].errorCode],["blocked","VM_RECORD_STATUS_CHANGED"]);
});

test("a later subject version that only renamed options lets a stopped run finish",async t=>{
  const f = await fixture(t,{material: true});
  await f.runtime.register(f.body,ACTOR);
  await f.runtime.wake();
  await f.markReady();
  // The operator renames an option and bumps the version; the ids a run acts on are unchanged.
  f.subject.configVersion = 5;
  f.subject.metadata.fields[0].options.find(option => option.id === "opt_source").name = "6-素材就绪（手动下载）";
  f.subject.statusField.options.find(option => option.optionId === "opt_source").name = "6-素材就绪（手动下载）";
  const hold = await f.scheduler.request({requestId:"rename-hold",concurrencyGroup:"autocut:slicing",
    maxConcurrent:1,resourceGroups:["vm-render"],queuePolicy:"per-group",fixedMaxConcurrent:true});
  t.after(() => hold.release());
  await f.runtime.wake();
  const run = f.runtime.list()[0];
  assert.equal(run.state,"prepared",run.errorCode);
  assert.equal(f.approvals.list().length,1);
});

test("a later subject version that changed a binding still stops the run",async t=>{
  const f = await fixture(t,{material: true});
  await f.runtime.register(f.body,ACTOR);
  await f.runtime.wake();
  await f.markReady();
  // A different completion option is a real change: the run must not finish under the new version.
  f.subject.configVersion = 5;
  f.subject.metadata.fields[0].options.push({id: "opt_complete_2",name: "完成（新）"});
  f.subject.vmWorkflow.stages.initial.writeback.completed.optionId = "opt_complete_2";
  await f.runtime.wake();
  const run = f.runtime.list()[0];
  assert.equal(run.state,"blocked");
  assert.equal(run.errorCode,"VM_PMO_CONFIG_CHANGED");
  assert.equal((await f.runtime.getTaskRun(run.taskId)).canResumeSource,false);
});

test("config drift is resumed through the runtime entry only when the live bindings match",async t=>{
  const f = await fixture(t,{material: true});
  // Hold the editing slot so the run stays at the point where it adopted the material.
  const hold = await f.scheduler.request({requestId:"drift-hold",concurrencyGroup:"autocut:slicing",
    maxConcurrent:1,resourceGroups:["vm-render"],queuePolicy:"per-group",fixedMaxConcurrent:true});
  t.after(() => hold.release());
  await f.runtime.register(f.body,ACTOR);
  await f.runtime.wake();
  await f.markReady();
  await f.runtime.wake();
  assert.equal(f.runtime.list()[0].state,"prepared");
  const row = () => f.database.database.prepare("SELECT payload_json FROM vm_pmo_runs WHERE run_id = ?").get(f.runtime.list()[0].runId);
  // Drift stops the run before preparation, so it must hold no attempt of its own yet.
  const stop = errorCode => {
    const runId = f.runtime.list()[0].runId;
    const payload = JSON.parse(f.database.database.prepare("SELECT payload_json FROM vm_pmo_runs WHERE run_id = ?").get(runId).payload_json);
    for (const key of ["prepared","planStartedAt","runnerStartedAt","planSha256"]) delete payload[key];
    f.database.database.prepare("UPDATE vm_pmo_runs SET state = 'blocked', error_code = ?, payload_json = ? WHERE run_id = ?")
      .run(errorCode,JSON.stringify(payload),runId);
  };
  stop("VM_PMO_CONFIG_CHANGED");
  const summary = await f.runtime.getTaskRun(f.runtime.list()[0].taskId);
  const stopped = f.runtime.list()[0];
  assert.equal(summary.canResumeSource,true,JSON.stringify({state:stopped.state,error:stopped.errorCode,
    acq:stopped.acquisition&&stopped.acquisition.vmid_binding,prepared:Boolean(stopped.prepared)}));
  const version = f.database.getTask(f.runtime.list()[0].taskId).version;
  const resumed = await f.runtime.resumeDownloadedSource(f.runtime.list()[0].taskId,{version});
  assert.equal(resumed.state,"ready",resumed.errorCode);
  assert.equal(f.approvals.list().length,1);
  assert.ok(row().payload_json.includes('"acquisition"'));
});

test("a rule mismatch offers a replan and never another download",async t=>{
  const f = await fixture(t,{material: true});
  // Hold the slot so the run reaches "prepared" and stops there; a rule mismatch happens while planning.
  const hold = await f.scheduler.request({requestId:"rule-hold",concurrencyGroup:"autocut:slicing",
    maxConcurrent:1,resourceGroups:["vm-render"],queuePolicy:"per-group",fixedMaxConcurrent:true});
  t.after(() => hold.release());
  await f.runtime.register(f.body,ACTOR);
  await f.runtime.wake();
  await f.markReady();
  await f.runtime.wake();
  const run = f.runtime.list()[0];
  assert.equal(run.state,"prepared");
  // A rule mismatch happens after planning started: the packaged reader ran and disagreed.
  const row = f.database.database.prepare("SELECT payload_json FROM vm_pmo_runs WHERE run_id = ?").get(run.runId);
  f.database.database.prepare("UPDATE vm_pmo_runs SET state = 'blocked', error_code = 'INTENT_RULE_MISMATCH', payload_json = ? WHERE run_id = ?")
    .run(JSON.stringify({...JSON.parse(row.payload_json),planStartedAt:new Date().toISOString()}),run.runId);
  const summary = await f.runtime.getTaskRun(run.taskId);
  assert.equal(summary.canRetryPlan,true);
  assert.equal(summary.materialSource,"vm");
  assert.equal(f.approvals.list().length,1);
});

test("a stale recorded approval status does not block replanning a verified material",async t=>{
  const f = await fixture(t,{material: true});
  const hold = await f.scheduler.request({requestId:"stale-approval-hold",concurrencyGroup:"autocut:slicing",
    maxConcurrent:1,resourceGroups:["vm-render"],queuePolicy:"per-group",fixedMaxConcurrent:true});
  t.after(() => hold.release());
  await f.runtime.register(f.body,ACTOR);
  await f.runtime.wake();
  await f.markReady();
  await f.runtime.wake();
  const run = f.runtime.list()[0];
  // A run stopped earlier kept the stop's approval status; the queue itself is ready with that material.
  const row = f.database.database.prepare("SELECT payload_json FROM vm_pmo_runs WHERE run_id = ?").get(run.runId);
  f.database.database.prepare(`UPDATE vm_pmo_runs SET state = 'blocked', error_code = 'INTENT_RULE_MISMATCH',
    payload_json = ? WHERE run_id = ?`)
    .run(JSON.stringify({...JSON.parse(row.payload_json),planStartedAt:new Date().toISOString(),
      approvalStatus:"needs_attention"}),run.runId);
  const version = f.database.getTask(run.taskId).version;
  const queued = await f.runtime.retryPlanning(run.taskId,
    {version,runConsent:{allowVideoAudioAsr:true,allowConfiguredLocalOutput:true}});
  assert.equal(queued.state,"ready",queued.errorCode);
});

test("delivery is claimed while another run's orchestrator pass is still working", async () => {
  let release, entered;
  const orchestratorEntered = new Promise(resolve => { entered = resolve; });
  const orchestratorHeld = new Promise(resolve => { release = resolve; });
  const order = [];
  const tick = runVmPmoTick({
    orchestrator: { async wake() { entered(); order.push("orchestrator:start"); await orchestratorHeld;
      order.push("orchestrator:end"); } },
    delivery: { async processNext() { order.push("delivery"); return null; } },
    writebackWorker: { async wake() { order.push("writeback"); } },
    wakeFinalArchive: async () => { order.push("archive"); }});
  await orchestratorEntered;
  // The orchestrator pass is still in flight, as it is for a run sitting in its 25-minute AI session.
  // A rendered run's upload must already have been claimed rather than wait for that pass to settle:
  // a real run on 2026-12-09 sat at upload_pending with attempt_count 0 for 276 s behind a render.
  assert.ok(order.includes("delivery"), "delivery waited for the orchestrator pass");
  assert.ok(!order.includes("orchestrator:end"));
  release();
  await tick;
  assert.deepEqual(order.slice(-2), ["writeback", "archive"]);
});

test("every tick claims delivery itself instead of joining a pass already in flight", async () => {
  let release, entered;
  const orchestratorEntered = new Promise(resolve => { entered = resolve; });
  const orchestratorHeld = new Promise(resolve => { release = resolve; });
  let claims = 0;
  const pieces = {
    orchestrator: { async wake() { entered(); await orchestratorHeld; } },
    delivery: { async processNext() { claims++; return null; } },
    writebackWorker: { async wake() {} }, wakeFinalArchive: async () => {}};
  const stuck = runVmPmoTick(pieces);
  await orchestratorEntered;
  const first = claims;
  // A job enqueued mid-plan is claimed on the next tick, not when the stuck pass finally settles.
  const second = runVmPmoTick(pieces);
  const deadline = Date.now() + 2_000;
  while (claims === first && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
  assert.ok(claims > first, "the second tick waited for the stuck pass");
  release();
  await Promise.all([stuck, second]);
});

test("a delivery failure fails the tick after the orchestrator pass and is never an unhandled rejection", async () => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const unhandled = [];
  const onUnhandled = error => unhandled.push(error);
  process.on("unhandledRejection", onUnhandled);
  try {
    const tick = runVmPmoTick({
      orchestrator: { async wake() { await held; } },
      delivery: { async processNext() {
        throw Object.assign(new Error("upload unavailable"), { code: "VM_DELIVERY_REMOTE_UNAVAILABLE" }); } },
      writebackWorker: { async wake() {} }, wakeFinalArchive: async () => {}});
    const settled = assert.rejects(tick, { code: "VM_DELIVERY_REMOTE_UNAVAILABLE" });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(unhandled, [], "the delivery rejection escaped while the orchestrator pass ran");
    release();
    await settled;
  } finally { process.off("unhandledRejection", onUnhandled); }
});

test("a tick registers its delivery drain so close can wait for it", async () => {
  let release, entered;
  const drainEntered = new Promise(resolve => { entered = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const passes = new Set();
  const tick = runVmPmoTick({
    orchestrator: { async wake() {} },
    delivery: { async processNext() { entered(); await held; return null; } },
    writebackWorker: { async wake() {} }, wakeFinalArchive: async () => {}, passes});
  await drainEntered;
  assert.equal(passes.size, 1, "the drain was not registered for close to await");
  release();
  await tick;
  assert.equal(passes.size, 0);
});
