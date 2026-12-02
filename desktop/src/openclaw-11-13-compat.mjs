/** Source-bound adaptations for the minified 2026.11.13 release, never arbitrary builds. */
const MODULES = {
  nodeGateway: [
    "nodes-CLOtibGo.mjs",
    "efb2a152c4e22772159b0768728a2fb86a0e740851dc55381b9143ca38a091fb",
  ],
  nodeInvokePluginPolicy: [
    "node-invoke-plugin-policy-C2WXGPdA.mjs",
    "2e61a36b15c4c151bb185f64b65b2e2a8904b4ebe47d084869d385e1bc96747d",
  ],
  nodeRegistryPrivate: [
    "node-registry-private-SxRDxipR.mjs",
    "eeef90db4b45b443ce50e9047011bcb695d93a3d0b7ffa567ef8b11be0d7deb3",
  ],
  systemRun: [
    "system-run-approval-plan-URJzUXZJ.mjs",
    "cff976be05c03899eaa8b54ade60a42040fe2c9c57a5d7dc878ec25a7d18e0b8",
  ],
  execApproval: [
    "exec-approval-CgjW74vJ.mjs",
    "a1b097ba9eae7870c7f31aa5308ca87124fa56eb23094cfe7af6b9131144136e",
  ],
  bashTools: [
    "bash-tools-DjU6PHPe.mjs",
    "dfdaa4da28345e35d98ddf06431a3001fd52dcf7f5eb6da8c0d59a3c2abfe85a",
  ],
  execDescription: [
    "bash-tools.descriptions-D1dfFunY.mjs",
    "9a2c7aa1b0a25a2dcadc05b284aca11d3d790e2b447b35654048b7f50f9f3deb",
  ],
  webTools: [
    "web-fetch-Dww3jVJY.mjs",
    "4998dd5e85c02303fe6e65b96793f9fcf89488f0cbf9c8d11ea43cd30bd4faa6",
  ],
  cronService: [
    "service-BnXeWfHi.mjs",
    "a728dd0989e42a7cf6c065903ccb51da7e20796ffe0a9cd6cc9807efac7ac754",
  ],
};

function once(source, before, after, label) {
  if (source.split(before).length !== 2)
    throw new Error(`Pinned OpenClaw 11.13 ${label} did not match exactly once`);
  return source.replace(before, () => after);
}

function section(source, start, end, replacement, label) {
  if (source.split(start).length !== 2 || source.split(end).length !== 2)
    throw new Error(`Pinned OpenClaw 11.13 ${label} boundary changed`);
  const first = source.indexOf(start),
    last = source.indexOf(end, first + start.length);
  if (last < 0) throw new Error(`Pinned OpenClaw 11.13 ${label} order changed`);
  return source.slice(0, first) + replacement + source.slice(last);
}

function nodeGateway(source, shared) {
  let patched = once(
    source,
    "async function sanitizeSystemRunParamsForForwarding(e){",
    shared.proofHelpers + "\nasync function sanitizeSystemRunParamsForForwarding(e){",
    "proof helper",
  );
  // Keep the upstream binding, current-authority, device and client checks before this branch.
  patched = section(
    patched,
    "const S=l.decision;",
    "if(d&&i===`ask-fallback`",
    `
const S=l.decision;
if(S===\`allow-once\`||S===\`allow-always\`){
  if(i!==null)return systemRunApprovalGuardError("APPROVAL_SOURCE_MISMATCH","approval source does not match approval record",s);
  if(S!=="allow-once"||u!=="operator")return systemRunApprovalRequired(s);
  if(!g.plan)return systemRunApprovalGuardError("APPROVAL_PLAN_REQUIRED","operator approval requires an approved execution plan",s);
  if(typeof c.consumeAllowOnce!=="function"||!await c.consumeAllowOnce(s))return systemRunApprovalRequired(s);
  o.approved=true;o.approvalDecision="allow-once";
  return {ok:true,params:o,approvalAuthority:{recordId:s,decision:"allow-once"},
    microclawApprovalProofRequest:{approvalId:s,nodeId:f,plan:g.plan,decisionAtUnixMs:l.resolvedAtMs??Date.now()}};
}
`,
    "operator-only approval",
  );
  patched = section(
    patched,
    "if(d&&i===`ask-fallback`",
    "return systemRunApprovalRequired(s)}",
    "",
    "deny ask fallback",
  );
  patched = once(
    patched,
    "onNodeCommandDispatched:()=>{h=true},",
    "onNodeCommandDispatched:()=>{h=true},onNodeCommandDispatchPreparing:dispatchParams=>{attachMicroclawNodeApprovalProof(dispatchParams,y.microclawApprovalProofRequest)},",
    "plugin dispatch",
  );
  return once(
    patched,
    "onDispatchReady:e=>{h=true;p?.onDispatchReady(e)}",
    "onDispatchReady:e=>{h=true;p?.onDispatchReady(e)},onDispatchPreparing:dispatchParams=>{attachMicroclawNodeApprovalProof(dispatchParams,y.microclawApprovalProofRequest)}",
    "direct dispatch",
  );
}

function nodePlugin(source) {
  let patched = once(
    source,
    "d=true;const m={nodeId:e.nodeSession.nodeId,",
    "d=true;const microclawRequestParams=t.params??e.params;const m={nodeId:e.nodeSession.nodeId,",
    "final plugin params",
  );
  patched = once(
    patched,
    "command:e.command,params:t.params??e.params,",
    "command:e.command,params:microclawRequestParams,",
    "plugin request identity",
  );
  return once(
    patched,
    "onDispatchReady:t=>{u=true;e.onNodeCommandDispatched?.();e.nodeInvokeStream?.onDispatchReady(t)}};const h=e.privateTransport?",
    "onDispatchReady:t=>{u=true;e.onNodeCommandDispatched?.();e.nodeInvokeStream?.onDispatchReady(t)},onDispatchPreparing:()=>{e.onNodeCommandDispatchPreparing?.(microclawRequestParams)}};if(e.privateTransport)m.onDispatchPreparing();const h=e.privateTransport?",
    "plugin final callback",
  );
}

function nodeRegistry(source) {
  // 11.13 prepares an event source before entering its authority scope. Preserve that
  // scope, then refresh only the transport payload after the final authorization checks.
  return once(
    source,
    "d.timeoutMs=Math.min(Math.ceil(a),f)}const n=new Promise((n,i)=>{",
    `
d.timeoutMs=Math.min(Math.ceil(a),f)}
t.onDispatchPreparing?.(t.params);
Object.assign(d,prepareNodeInvokeRequest({id:l,nodeId:t.nodeId,command:t.command,
  params:"params" in t?normalizeSystemRunInvokeParams({command:t.command,params:t.params}):void 0,
  timeoutMs:d.timeoutMs,idempotencyKey:t.idempotencyKey,sessionKey:t.sessionKey}).payload);
if(t.command==="worker.launch.v1"&&Buffer.byteLength(serializeNodeEvent("node.invoke.request",d),"utf8")>26214400)
  return {result:nodeInvokeError("INVALID_REQUEST","worker launch exceeds the node payload limit")};
const n=new Promise((n,i)=>{`,
    "authorized transport serialization",
  );
}

function systemRun(source, shared) {
  // Retain the new upstream non-trimming CWD behavior and all MicroClaw identity fields.
  return section(
    source,
    "function normalizeSystemRunApprovalPlan(e){",
    "export{normalizeSystemRunApprovalPlan as t}",
    shared.systemRunSource.replace(
      "cwd: normalizeNullableString(candidate.cwd),",
      "cwd: readNonBlankString(candidate.cwd) ?? null,",
    ) + "\n",
    "prepared plan",
  );
}

function execApproval(source, shared) {
  const helper = `
function microclawValidateExecApprovalRequestParams(params){
  const rawPlan=params&&typeof params==="object"&&!Array.isArray(params)&&params.systemRunPlan&&typeof params.systemRunPlan==="object"&&!Array.isArray(params.systemRunPlan)?params.systemRunPlan:null;
  const validationParams=rawPlan?{...params,systemRunPlan:Object.fromEntries(Object.entries(rawPlan).filter(([name])=>!["executablePath","executableSha256","cwdBinding","declaredAccess","providerInitialization","policyFingerprint","commandConsent"].includes(name)))}:params;
  const valid=validateExecApprovalRequestParams(validationParams);
  microclawValidateExecApprovalRequestParams.errors=validateExecApprovalRequestParams.errors;
  return valid;
}
${shared.approvalOrigin}
`;
  let patched = once(
    source,
    "defineValidatedGatewayHandler(`exec.approval.request`,validateExecApprovalRequestParams,",
    "defineValidatedGatewayHandler(`exec.approval.request`,microclawValidateExecApprovalRequestParams,",
    "project extended plan schema",
  );
  // F is constructed from the already-validated internal runtime identity f.
  patched = once(
    patched,
    "let I;try{I=e.create(F,c,l)}",
    "const microclawOrigin=buildGatewayApprovalOrigin(f,F,process.env.MICROCLAW_MXC_APPROVAL_PROOF_GATEWAY_GENERATION);if(microclawOrigin)F.remoteApprovalOrigin=microclawOrigin;let I;try{I=e.create(F,c,l)}",
    "authenticated remote origin",
  );
  return helper + patched;
}

function bashTools(source, shared) {
  let patched = once(
    source,
    "if(i===`SYSTEM_RUN_DENIED`)return",
    'if(i===`SYSTEM_RUN_DENIED`||asNullableRecord(r?.details)?.executionState==="rejectedBeforeExecution")return',
    "pre-execution refusal",
  );
  patched = once(
    patched,
    "//!src/agents/bash-tools.exec-host-node-failure.ts\n",
    shared.unresolvedHelpers + "\n//!src/agents/bash-tools.exec-host-node-failure.ts\n",
    "unresolved outcomes",
  );
  patched = once(
    patched,
    "`Resolve the reported refusal before retrying.`",
    "`Do not retry this command automatically. Do not switch to gateway or sandbox execution. Surface the refusal to the user.`",
    "refusal guidance",
  );
  patched = once(
    patched,
    "const o=await prepareNodeSystemRun({request:{...e,security:r,ask:i},target:n});const s=await analyzeNodeApprovalRequirement(",
    `logMicroclawMxcApprovalContext("node-prepare-input",{request:e,origin:e});
const o=await prepareNodeSystemRun({request:{...e,security:r,ask:i},target:n});
logMicroclawMxcApprovalContext("node-prepare-output",{request:e,plan:o.plan,origin:e});
const microclawUnresolvedRunKey=buildMicroclawUnresolvedNodeRunKey(n.nodeId,o.plan);
const microclawUnresolvedRun=findMicroclawUnresolvedNodeRun(microclawUnresolvedRunKey);
if(microclawUnresolvedRun)return formatMicroclawUnresolvedNodeRunResult({entry:microclawUnresolvedRun,nodeId:n.nodeId,command:e.command,cwd:o.cwd,warnings:e.warnings});
const s=await analyzeNodeApprovalRequirement(`,
    "deduplicate before approval",
  );
  patched = once(
    patched,
    "if(!s.ok){await sendExecApprovalFollowupResult(r,formatNodeInvokeFailureFollowup({failure:s.failure,",
    "if(!s.ok){recordMicroclawUnresolvedNodeRun(microclawUnresolvedRunKey,s.failure);await sendExecApprovalFollowupResult(r,formatNodeInvokeFailureFollowup({failure:s.failure,",
    "followup outcome",
  );
  patched = once(
    patched,
    "return dispatchNodeSystemRun({source:t,request:e,target:n,invoke:M,",
    "return dispatchNodeSystemRun({source:t,request:e,target:n,invoke:M,microclawUnresolvedRunKey,",
    "dispatch identity",
  );
  patched = once(
    patched,
    "const G=resolveExecHost(j,e);",
    'const G=resolveExecHost(j,e);if(process.env.MICROCLAW_WINDOWS_NODE_MXC_APPROVAL_COMPAT==="1"&&G!=="node")throw new Error("MicroClaw MXC execution is locked to host=node. Do not retry with gateway or sandbox host overrides.");if(G==="node")logMicroclawMxcApprovalContext("exec-defaults",{defaults:e,origin:{agentId:x,toolCallId:a}});',
    "exec host lock",
  );
  patched = once(
    patched,
    "if(!n.ok)return formatNodeInvokeFailureToolResult({failure:n.failure,",
    "if(!n.ok){recordMicroclawUnresolvedNodeRun(e.microclawUnresolvedRunKey,n.failure);return formatNodeInvokeFailureToolResult({failure:n.failure,",
    "synchronous failure",
  );
  patched = once(
    patched,
    "startedAt:t,cwd:e.request.workdir,warnings:r});const i=",
    "startedAt:t,cwd:e.request.workdir,warnings:r})};const i=",
    "synchronous failure end",
  );
  const raw = "const n=await callGatewayTool(`node.invoke`,{timeoutMs:e.invokeWaitMs},e.invoke,t);";
  patched = section(
    patched,
    raw,
    "}catch(t){if(e.signal?.aborted)throw t;return{ok:false,failure:classifyNodeInvokeFailure(t)}}",
    `
${raw}
const normalized=(${shared.normalizeResponse})(n);
if(!normalized)return {ok:false,failure:{reason:"outcome-unknown",retrySafe:false,message:"malformed node invoke response ("+(${shared.describeResponse})(n)+")"}};
const {payload}=normalized;
if(payload.success===false&&payload.executionState==="rejectedBeforeExecution")return {ok:false,failure:{reason:"policy-denied",retrySafe:false,...normalizeOptionalString(payload.errorCode)?{code:normalizeOptionalString(payload.errorCode)}:{},message:normalizeOptionalString(payload.error)??"node command rejected before execution"}};
return {ok:true,raw:normalized.raw};`,
    "validated node response",
  );
  return patched;
}

function cron(source) {
  let patched = once(
    source,
    "await startCronScheduler(e,r);",
    `
const microclawFenceRaw=process.env.MICROCLAW_MXC_CRON_RESUME_FENCE_UNIX_MS;
if(microclawFenceRaw!==void 0){
  const fence=Number(microclawFenceRaw);
  if(!Number.isSafeInteger(fence)||fence<0||fence>e.deps.nowMs())throw new Error("Invalid MicroClaw Cron resume fence");
  await locked(e,()=>recomputeUnownedCronSchedules(e,{recomputeExpired:true,nowMs:fence}));
  if(e.stopped||e.lifecycleGeneration!==t)return;
}
await startCronScheduler(e,r);`,
    "Cron resume fence",
  );
  return once(
    patched,
    "e.deps.log.info({enabled:e.deps.cronEnabled,jobs:e.store?.jobs.length??0},`cron: started`)",
    `
if(microclawFenceRaw!==void 0){
  const ackPath=process.env.MICROCLAW_MXC_CRON_RESUME_ACK_PATH,token=process.env.MICROCLAW_MXC_CRON_RESUME_ACK_TOKEN;
  if(ackPath&&token){
    await(await import("node:fs/promises")).writeFile(ackPath,JSON.stringify({contract:"microclaw.windows-node-mxc.cron-resume.v1",resumeAfterUnixMs:Number(microclawFenceRaw),acknowledgementToken:token,completedAtUnixMs:e.deps.nowMs()}),{encoding:"utf8",flag:"wx"});
    delete process.env.MICROCLAW_MXC_CRON_RESUME_FENCE_UNIX_MS;
    delete process.env.MICROCLAW_MXC_CRON_RESUME_ACK_PATH;
    delete process.env.MICROCLAW_MXC_CRON_RESUME_ACK_TOKEN;
  }
}
e.deps.log.info({enabled:e.deps.cronEnabled,jobs:e.store?.jobs.length??0},\`cron: started\`)`,
    "Cron start acknowledgement",
  );
}

export function createOpenClaw1113Targets(capabilities, shared) {
  const patches = {
    nodeGateway,
    nodeInvokePluginPolicy: nodePlugin,
    nodeRegistryPrivate: nodeRegistry,
    systemRun,
    execApproval,
    bashTools,
    execDescription: (source) =>
      once(
        source,
        "IMPORTANT (Windows): Run executables directly; do NOT wrap commands in \\`cmd /c\\`, \\`powershell -Command\\`, \\`& \\` prefix, or WSL. Use backslash paths (C:\\\\path), not forward slashes. Use short executable names (e.g. \\`node\\`, \\`python3\\`) instead of full paths.",
        "IMPORTANT (MicroClaw Windows Node): exec uses cmd.exe /d /s /c. Use CMD syntax; invoke powershell.exe explicitly for PowerShell. In MXC, do not assume optional runtimes such as node or python are reachable by short name. Prefer built-in Windows operations for simple file tasks, or verify an executable path and obtain required scoped access. CMD dir can fail on volume metadata despite a valid folder grant; do not broaden access or bypass a denial. Follow the Windows Node command quoting and declared-access guidance.",
        "Windows Node exec description",
      ),
    webTools: (source) => {
      if (
        !source.includes(
          "if(!e||![`http:`,`https:`].includes(e.protocol))throw new Error(`Invalid URL: must be http or https`);",
        )
      )
        throw new Error("Pinned OpenClaw 11.13 web fetch scheme guard changed");
      return source;
    },
    cronService: cron,
  };
  return Object.entries(MODULES)
    .filter(([kind]) => (kind === "cronService" ? capabilities.cronResume : capabilities.approval))
    .map(([kind, [module, sha256]]) => ({
      kind,
      module,
      sha256,
      patch: (source) => patches[kind](source, shared),
    }));
}
