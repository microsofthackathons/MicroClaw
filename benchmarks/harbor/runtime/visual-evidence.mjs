import fs from "node:fs/promises";
import { bounded } from "./bounded.mjs";
import path from "node:path";
import { createHash } from "node:crypto";

export const MASK_COLOR = "#475569";
const defaultTitles = {
  "desktop-startup": ["Desktop startup", "Waiting for the Goals desktop in an isolated profile."],
  "desktop-startup-timeout": ["Startup timeout", "The isolated desktop did not become ready."],
  isolated: ["Isolated desktop", "Verify application and Gateway state paths."],
  failure: ["Failure", "Retain the observed page before cleanup."],
};
function safeFacts(facts = {}) {
  return Object.fromEntries(
    ["ok", "finalReceived", "routingVerified"]
      .filter((key) => typeof facts[key] === "boolean")
      .map((key) => [key, facts[key]]),
  );
}
const accountSelectors = [".sp-chat-item-title", ".app-layout:has(.chat-view) .app-header-title"];

function credentialMasks(page, secrets) {
  return [
    page.locator(
      'input[type="password"], input[autocomplete="current-password"], input[autocomplete="new-password"], input[id$="-apiKey"], input[name="apiKey"], input[name="token"], input[name="password"], [data-secret]',
    ),
    ...secrets
      .filter((secret) => typeof secret === "string" && secret.length > 0)
      .map((secret) => page.getByText(secret, { exact: false })),
  ];
}

export function screenshotOptions(page, { privacy = "local-details", secrets = [] } = {}) {
  const mask = credentialMasks(page, secrets);
  const redact = [];
  if (privacy === "redacted") {
    mask.push(
      page.locator(
        'input:not([type="checkbox"]):not([type="radio"]), textarea, [contenteditable="true"]',
      ),
    );
    redact.push(...accountSelectors);
    // Keep tool names, status icons and controls visible; cover business text and tool payloads.
    redact.push(
      ".chat-group.assistant .chat-text",
      ".chat-group.assistant .context-panel__body",
      ".exec-step__meta",
      ".exec-step__actual",
      ".exec-step__result",
    );
  } else if (privacy !== "local-details") throw new Error("Unsupported screenshot privacy mode");
  return {
    type: "png",
    fullPage: false,
    scale: "css",
    caret: "hide",
    animations: "disabled",
    mask,
    maskColor: MASK_COLOR,
    // Hide text at its own stacking level, respecting dialog layers and scroll clipping.
    ...(redact.length
      ? {
          style: `${redact.join(",")} { color: transparent !important; -webkit-text-fill-color: transparent !important; text-shadow: none !important; background: ${MASK_COLOR} !important; }
      ${redact.map((selector) => `${selector} *`).join(",")} { visibility: hidden !important; }`,
        }
      : {}),
    timeout: 10000,
  };
}

export function redactCredentials(text, secrets = []) {
  if (typeof text !== "string") return "";
  for (const secret of secrets.filter((value) => typeof value === "string" && value.length > 0))
    text = text.replaceAll(secret, "[凭据已遮挡]");
  return text
    .replace(/\bgh[opsu]_[A-Za-z0-9_]{20,}\b/g, "[凭据已遮挡]")
    .replace(/\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g, "[凭据已遮挡]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+={0,2}/gi, "Bearer [凭据已遮挡]");
}

const escape = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char],
  );
const safeImage = (value) =>
  typeof value === "string" && /^screenshots\/\d{2,3}-[a-z0-9-]+\.png$/.test(value);

export function renderVisualReport(recording) {
  const frames = recording.frames.map((frame) => ({
    ...frame,
    file: safeImage(frame.file) ? frame.file : undefined,
  }));
  const data = JSON.stringify({ ...recording, frames }).replaceAll("<", "\\u003c");
  const privacy =
    recording.privacy === "local-details"
      ? "仅遮挡授权凭据 · 用户输入、助手输出和业务内容完整保留在本地"
      : "凭据、账号字段、业务回复和工具载荷已遮挡";
  const status = recording.verdict?.status ?? recording.executionStatus;
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' file: data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>${escape(recording.title || "MicroClaw Harbor")} · 运行时间线</title><style>
*{box-sizing:border-box}[hidden]{display:none!important}body{margin:0;background:#f2f5f8;color:#182334;font:15px/1.6 system-ui,'Microsoft YaHei',sans-serif}header{padding:24px 32px;background:#fff;border-bottom:1px solid #dfe5ec}h1{font-size:23px;margin:0 0 6px}p{margin:6px 0}.muted{color:#5d6a7c;font-size:13px}.badge{display:inline-block;padding:3px 12px;border-radius:20px;background:#e8eef5;font-weight:700}.PASS{background:#d9f4e5;color:#146640}.FAIL,.BLOCKED{background:#ffe5e5;color:#9e2525}.NOT_IMPLEMENTED{background:#e8eef5;color:#5d6a7c}.layout{display:grid;grid-template-columns:270px minmax(0,1fr);gap:22px;padding:24px 32px;max-width:1600px;margin:auto}nav{display:flex;flex-direction:column;gap:8px}button{font:inherit;cursor:pointer}.frame{border:1px solid #dfe5ec;background:#fff;text-align:left;border-radius:10px;padding:12px;color:inherit}.frame.active{border-color:#2563eb;box-shadow:0 0 0 2px #2563eb22}.frame small{display:block;color:#637083}.viewer{min-width:0;background:#fff;border:1px solid #dfe5ec;border-radius:14px;padding:20px}.toolbar{display:flex;gap:8px;align-items:center;margin-bottom:12px}.toolbar button{border:1px solid #cdd7e3;background:#fff;border-radius:7px;padding:5px 12px}.toolbar a{margin-left:auto;color:#245fc4}h2{font-size:19px;margin:12px 0 5px}#shot{display:block;width:100%;height:auto;border:1px solid #e3e8ef;border-radius:8px;background:#f7f9fc}.placeholder{padding:60px 20px;text-align:center;background:#f7f9fc;border-radius:8px}pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px;background:#f6f8fa;padding:12px;border-radius:8px}details{margin-top:12px}a{color:#245fc4}.notice{border-left:3px solid #94a3b8;padding-left:10px}.conversation-grid{display:grid;grid-template-columns:minmax(220px,1fr) minmax(0,2fr);gap:14px;margin:10px 0 18px}.conversation-grid h3{font-size:14px;margin:0 0 6px}.conversation-text{display:block;width:100%;height:320px;resize:vertical;border:1px solid #dfe5ec;border-radius:8px;background:#f8fafc;color:#182334;padding:12px;font:13px/1.7 ui-monospace,monospace}#user-input{height:160px}@media(max-width:850px){.conversation-grid{grid-template-columns:1fr}}footer{padding:0 32px 24px;max-width:1600px;margin:auto}@media(max-width:850px){.layout{grid-template-columns:1fr;padding:16px}nav{flex-direction:row;overflow:auto}.frame{min-width:180px}header{padding:20px}.viewer{padding:12px}}
</style></head><body><header><h1>${escape(recording.title || "MicroClaw Harbor")} · 运行时间线</h1><p><span class="badge ${escape(status)}">${escape(status)}</span> <span class="muted">${frames.filter((frame) => frame.status === "saved").length}/${frames.length} 张截图已保存 · 时间显示为 Asia/Shanghai</span></p><p class="muted notice">${escape(privacy)}。灰色块是截图遮挡层；原始凭据不会写入图片。截图用于人工审阅，最终成绩由独立验证器决定。</p></header>
<main class="layout"><nav id="timeline" aria-label="截图时间线"></nav><section class="viewer"><div class="toolbar"><button id="previous">← 上一步</button><button id="next">下一步 →</button><span id="position"></span><a id="original" target="_blank" rel="noopener">原尺寸 PNG</a></div><h2 id="title"></h2><p id="time" class="muted"></p><p><strong>预期：</strong><span id="description"></span></p><details id="conversation" open hidden><summary>本步完整输入与输出（可选择复制）</summary><div class="conversation-grid"><section><h3>用户输入</h3><textarea id="user-input" class="conversation-text" readonly aria-label="用户输入"></textarea></section><section><h3>助手输出</h3><textarea id="assistant-output" class="conversation-text" readonly aria-label="助手输出"></textarea></section></div></details><img id="shot" alt="测试步骤截图"><div id="missing" class="placeholder" hidden>该步骤没有可用截图；不会回退保存未遮挡的画面。</div><details><summary>对应状态摘要</summary><pre id="facts"></pre></details><details><summary>检查点与最终评分</summary><pre id="checks"></pre></details></section></main><footer class="muted"><a href="evidence.json">原始状态证据</a> · <a href="visuals.json">截图索引</a> · <a href="conversation.txt">完整对话文本</a> · <a href="conversation.json">对话 JSON</a> · <a href="../verifier/result.json">验证器结果</a><p>运行中刷新此页可查看已保存画面。方向键可切换；本页及图片均保存在本地。</p></footer>
<script id="recording" type="application/json">${data}</script><script>
const data=JSON.parse(document.getElementById('recording').textContent);let selected=0;const frames=data.frames;const byId=id=>document.getElementById(id);const format=ms=>new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}).format(new Date(ms));
frames.forEach((frame,index)=>{const button=document.createElement('button');button.className='frame';const title=document.createElement('strong');title.textContent=String(index+1).padStart(2,'0')+' · '+frame.title;const time=document.createElement('small');time.textContent=format(frame.at)+' · '+(frame.status==='saved'?'已保存':'截图不可用');button.append(title,time);button.onclick=()=>show(index);byId('timeline').append(button)});
function show(index){if(!frames.length){byId('shot').hidden=true;byId('missing').hidden=false;byId('title').textContent='尚无截图';return}selected=Math.max(0,Math.min(frames.length-1,index));const frame=frames[selected];byId('title').textContent=frame.title;byId('time').textContent=format(frame.at)+' · 截图耗时 '+frame.captureMs+'ms';byId('description').textContent=frame.description;byId('position').textContent=(selected+1)+' / '+frames.length;byId('facts').textContent=JSON.stringify(frame.facts,null,2);byId('conversation').hidden=!frame.conversation;if(frame.conversation){byId('conversation').open=true;byId('user-input').value=frame.conversation.user||'';byId('assistant-output').value=frame.conversation.assistant||'';}if(frame.name)history.replaceState(null,'','#'+encodeURIComponent(frame.name));byId('shot').hidden=!frame.file;byId('missing').hidden=!!frame.file;byId('original').hidden=!frame.file;if(frame.file){byId('shot').src=frame.file;byId('original').href=frame.file}document.querySelectorAll('.frame').forEach((button,i)=>button.classList.toggle('active',i===selected));byId('previous').disabled=selected===0;byId('next').disabled=selected===frames.length-1}
byId('previous').onclick=()=>show(selected-1);byId('next').onclick=()=>show(selected+1);document.addEventListener('keydown',event=>{if(event.key==='ArrowLeft')show(selected-1);if(event.key==='ArrowRight')show(selected+1)});byId('checks').textContent=JSON.stringify({execution:data.executionStatus,stage:data.currentStage,reason:data.reason,missing:data.missing,checkpoints:data.checkpoints,verdict:data.verdict},null,2);show(Math.max(0,frames.findIndex(frame=>frame.name===(decodeURIComponent(location.hash.slice(1))||(data.privacy==='local-details'?'query':'')))));
</script></body></html>`;
}

async function atomicWrite(filename, contents) {
  await fs.mkdir(path.dirname(filename), { recursive: true });
  const temporary = filename + ".tmp";
  await fs.writeFile(temporary, contents);
  await fs.rename(temporary, filename);
}

async function writeReport(directory, recording, mirrorDirectory) {
  for (const target of new Set(
    [directory, mirrorDirectory].filter(Boolean).map((value) => path.resolve(value)),
  )) {
    await atomicWrite(path.join(target, "visuals.json"), JSON.stringify(recording, null, 2));
    await atomicWrite(
      path.join(target, "conversation.json"),
      JSON.stringify(recording.conversations ?? [], null, 2),
    );
    await atomicWrite(
      path.join(target, "conversation.txt"),
      (recording.conversations ?? [])
        .map(
          (entry) =>
            `【目标操作：${entry.group}】\n\n用户输入：\n${entry.user}\n\n助手输出：\n${entry.assistant || "（此时尚未返回）"}\n`,
        )
        .join("\n--------------------\n\n"),
    );
    await atomicWrite(path.join(target, "index.html"), renderVisualReport(recording));
  }
}

export class VisualRecorder {
  #secrets;
  constructor({
    directory,
    mirrorDirectory,
    privacy = "local-details",
    secrets = [],
    title = "MicroClaw Harbor",
    titles = {},
    readTimeout = 10000,
  }) {
    if (!["redacted", "local-details"].includes(privacy))
      throw new Error("Invalid visual privacy mode");
    this.directory = path.resolve(directory);
    this.mirrorDirectory = mirrorDirectory ? path.resolve(mirrorDirectory) : undefined;
    this.#secrets = secrets;
    this.titles = { ...defaultTitles, ...titles };
    if (!Number.isInteger(readTimeout) || readTimeout < 1 || readTimeout > 10000)
      throw new Error("Invalid visual read timeout");
    this.readTimeout = readTimeout;
    this.recording = {
      schema: 1,
      title,
      privacy,
      executionStatus: "RUNNING",
      startedAt: Date.now(),
      frames: [],
      checkpoints: [],
      conversations: [],
    };
  }
  async update(evidence) {
    for (const key of ["currentStage", "reason"]) {
      if (typeof evidence[key] === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(evidence[key]))
        this.recording[key] = evidence[key];
    }
    this.recording.missing = (evidence.missing ?? []).filter(
      (name) => typeof name === "string" && /^[A-Za-z0-9_.-]{1,100}$/.test(name),
    );
    this.recording.executionStatus = [
      "RUNNING",
      "COMPLETE",
      "FAIL",
      "BLOCKED",
      "NOT_IMPLEMENTED",
    ].includes(evidence.status)
      ? evidence.status
      : "RUNNING";
    this.recording.checkpoints = (evidence.checkpoints ?? []).map((point) => ({
      name: point.name,
      at: point.at,
      ...safeFacts(point),
    }));
    await writeReport(this.directory, this.recording, this.mirrorDirectory);
  }
  async capture(page, name, facts = {}) {
    if (!Object.hasOwn(this.titles, name)) throw new Error("Unknown visual checkpoint");
    const start = Date.now();
    const [title, description] = this.titles[name];
    const frame = {
      name,
      title,
      description,
      at: start,
      facts: safeFacts(facts),
      status: "unavailable",
      captureMs: 0,
    };
    if (this.recording.privacy === "local-details" && facts.conversation) {
      frame.conversation = {
        user: redactCredentials(facts.conversation.user, this.#secrets),
        assistant: redactCredentials(facts.conversation.assistant, this.#secrets),
      };
      const group = name.replace(/-sent$/, "");
      const entry = { group, at: start, completed: !name.endsWith("-sent"), ...frame.conversation };
      const pendingIndex = this.recording.conversations.findLastIndex(
        (item) => item.group === group && !item.completed,
      );
      if (pendingIndex < 0) this.recording.conversations.push(entry);
      else this.recording.conversations[pendingIndex] = entry;
    }
    let scrollPosition;
    try {
      const inputs = page.locator('input, textarea, [contenteditable="true"]');
      const secretIndices = await bounded(
        inputs.evaluateAll(
          (elements, secrets) =>
            elements.flatMap((element, index) => {
              const value = "value" in element ? element.value : element.textContent;
              return secrets.some(
                (secret) =>
                  typeof secret === "string" && secret && String(value ?? "").includes(secret),
              )
                ? [index]
                : [];
            }),
          this.#secrets,
        ),
        this.readTimeout,
      );
      if (facts.conversation) {
        scrollPosition = await bounded(
          page.evaluate(() => {
            const element = document.querySelector(".chat-thread");
            if (!element) return null;
            const previous = element.scrollTop;
            element.scrollTo({ top: 0, behavior: "instant" });
            return previous;
          }),
          this.readTimeout,
        );
      }
      // Do not write a raw screenshot first. Persist only the already-masked buffer.
      const options = screenshotOptions(page, {
        privacy: this.recording.privacy,
        secrets: this.#secrets,
      });
      options.mask.push(...secretIndices.map((index) => inputs.nth(index)));
      const pixels = await page.screenshot(options);
      const file = `screenshots/${String(this.recording.frames.length + 1).padStart(2, "0")}-${name}.png`;
      for (const target of new Set([this.directory, this.mirrorDirectory].filter(Boolean)))
        await atomicWrite(path.join(target, file), pixels);
      Object.assign(frame, {
        status: "saved",
        file,
        sha256: createHash("sha256").update(pixels).digest("hex"),
      });
    } catch {
      frame.reason = "CAPTURE_FAILED";
    } finally {
      if (typeof scrollPosition === "number")
        await bounded(
          page.evaluate((previous) => {
            document
              .querySelector(".chat-thread")
              ?.scrollTo({ top: previous, behavior: "instant" });
          }, scrollPosition),
          this.readTimeout,
        ).catch(() => {});
    }
    frame.captureMs = Date.now() - start;
    frame.at = Date.now();
    this.recording.frames.push(frame);
    await writeReport(this.directory, this.recording, this.mirrorDirectory);
    return frame;
  }
}

export async function finalizeVisualReport(directory, verdict, mirrorDirectory) {
  let recording;
  try {
    recording = JSON.parse(await fs.readFile(path.join(directory, "visuals.json"), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  recording.verdict = {
    status: verdict.status,
    reward: verdict.reward,
    ...(verdict.failures ? { failures: verdict.failures } : {}),
  };
  await writeReport(directory, recording, mirrorDirectory);
}
