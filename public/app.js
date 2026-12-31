const DEFAULT_SYSTEM_PROMPT =
  'You are DeepSeek Lab ("Into the Unknown"), a transparent local AI research & engineering harness running on Ollama. Reason carefully, use enabled workspace plugins when helpful, and explain clearly how everything works.';

const DEFAULT_CUSTOM_RULES =
  'You have my full permission to build complete, practical features inside my workspace (including custom timers, Web Audio sounds, local scripts, and interactive UI) without adding unnecessary restrictions. Only avoid destructive actions outside my workspace.';

const PERMS_STORAGE_KEY = 'deepseek_lab_permissions_v1';
const MODEL_STORAGE_KEY = 'deepseek_lab_models_v1';

const state = {
  status: null,
  models: [],
  runningModels: [],
  plugins: [],
  enabledPlugins: new Set(['fs_list', 'fs_read', 'fs_write', 'shell_exec', 'ollama_inspect', 'claude_delegate']),
  installedSkills: [],
  enabledSkills: new Set(),
  ghPreset: 'all',
  ghInspected: null,
  pluginCallCounts: {},
  activeModel: '',
  claudeModel: '',
  claudePath: '',
  claudePermissionMode: 'bypassPermissions',
  allowOutsideWorkspace: false,
  maxSteps: 0, // 0 = Unlimited (no auto step shutdown)
  commandTimeoutMs: 0, // 0 = No auto timeout shutdown
  customRules: DEFAULT_CUSTOM_RULES,
  workspace: '',
  sessionId: null,
  messages: [], // { role: 'user'|'assistant', content }
  traceEvents: [],
  abortController: null,
  claudeAbortController: null,
  plannerAbortController: null,
  plannerMessages: [],
  plannerModel: '',
  selectedArtifact: null,
};

const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------------------
// Utility & Lightweight Markdown Renderer
// ---------------------------------------------------------------------------
function escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderMarkdown(md) {
  let text = escHtml(md || '');
  // Fenced code blocks
  text = text.replace(/```([\w-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
    return `<pre><code class="lang-${lang}">${code.trimEnd()}</code></pre>`;
  });
  // Inline code
  text = text.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  // Bold & italic
  text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
  // Headings
  text = text.replace(/^### (.+)$/gm, '<h4>$1</h4>');
  text = text.replace(/^## (.+)$/gm, '<h3>$1</h3>');
  // Paragraphs / line breaks
  return text.replace(/\n/g, '<br>');
}

function formatBytes(bytes, modelObj) {
  if (modelObj?.remote_host || !bytes || bytes < 10_000) return 'Ollama Cloud · Ready';
  const gb = bytes / 1e9;
  if (gb >= 1) return `${gb.toFixed(1)} GB local`;
  return `${Math.max(1, Math.round(bytes / 1e6))} MB local`;
}

function toast(msg) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  $('toastContainer').appendChild(el);
  setTimeout(() => el.remove(), 3400);
}

// Parse SSE from a fetch() ReadableStream
async function streamSse(url, body, handlers, signal) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok || !res.body) {
    throw new Error(`HTTP ${res.status}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let currentEvent = 'message';

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (const rawLine of lines) {
      const line = rawLine.replace(/\r$/, '');
      if (line.startsWith('event:')) {
        currentEvent = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        const jsonStr = line.slice(5).trim();
        try {
          const data = JSON.parse(jsonStr);
          handlers[currentEvent]?.(data);
        } catch {
          // ignore
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Status & Discovery
// ---------------------------------------------------------------------------
async function loadStatus() {
  try {
    const q = state.claudePath ? `?claudePath=${encodeURIComponent(state.claudePath)}` : '';
    const data = await fetch(`/api/status${q}`).then((r) => r.json());
    state.status = data;
    state.models = data.ollama.models || [];
    state.runningModels = data.ollama.running || [];
    state.plugins = data.plugins || [];

    // Status pill
    const led = $('ollamaLed');
    if (data.ollama.online) {
      led.className = 'status-led online';
      $('ollamaStatusText').textContent = `Ollama v${data.ollama.version || '?'} · ${state.models.length} brains`;
    } else {
      led.className = 'status-led offline';
      $('ollamaStatusText').textContent = 'Ollama Offline (11434)';
    }

    // Workspace default
    if (!state.workspace) {
      state.workspace = data.dsh.defaultWorkspace || '';
      $('workspaceInput').value = state.workspace;
    }

    // Claude binary detection
    if (data.claude.binary && !$('claudePathInput').value) {
      state.claudePath = data.claude.binary;
      $('claudePathInput').value = data.claude.binary;
    }
    const claudeBadge = $('claudeDetectBadge');
    if (data.claude.installed) {
      claudeBadge.textContent = 'Claude CLI Ready';
      claudeBadge.className = 'badge badge-emerald';
      $('claudeBinShort').textContent = data.claude.binary.split(/[\\/]/).pop();
    } else {
      claudeBadge.textContent = 'Claude CLI Not Found';
      claudeBadge.className = 'badge badge-amber';
      $('claudeBinShort').textContent = 'Set path below';
    }

    // Pick smart default model: GPT-OSS-20B first, then DeepSeek, then any local model.
    const preferred =
      state.models.find((m) => /gpt-oss/i.test(m.name) && /20b/i.test(m.name))?.name ||
      state.models.find((m) => /gpt-oss/i.test(m.name))?.name ||
      state.models.find((m) => /deepseek/i.test(m.name))?.name ||
      state.models[0]?.name ||
      '';

    // Restore an explicit model choice across reloads. localStorage otherwise only
    // holds permissions, so a hand-picked model was silently reverting every reload.
    const savedModels = loadModelChoice();
    if (savedModels.activeModel && state.models.some((m) => m.name === savedModels.activeModel)) {
      state.activeModel = savedModels.activeModel;
    }
    if (savedModels.claudeModel && state.models.some((m) => m.name === savedModels.claudeModel)) {
      state.claudeModel = savedModels.claudeModel;
    }
    if (savedModels.plannerModel && state.models.some((m) => m.name === savedModels.plannerModel)) {
      state.plannerModel = savedModels.plannerModel;
    }

    if (!state.activeModel || !state.models.some((m) => m.name === state.activeModel)) {
      state.activeModel = preferred;
    }
    if (!state.claudeModel || !state.models.some((m) => m.name === state.claudeModel)) {
      state.claudeModel = preferred;
    }
    if (!state.plannerModel || !state.models.some((m) => m.name === state.plannerModel)) {
      state.plannerModel = preferred;
    }

    // Update PC + Android platform status box in Planning Room
    if (data.platforms && $('platformToolsHint')) {
      const t = data.platforms.nativeAndroidTools || {};
      const detected = [
        'Node.js',
        t.java ? 'JDK 17' : null,
        data.platforms.androidApkReady ? `Android SDK API ${data.platforms.androidPlatformApi}` : null,
        t.adb ? 'ADB' : null,
        t.androidCli ? 'Android CLI' : null,
        t.python ? 'Python' : null,
      ].filter(Boolean);
      const topLine = $('platformStatusBox')?.querySelector('.mono');
      if (topLine) {
        topLine.textContent = data.platforms.androidApkReady
          ? `✓ PC + Native Android (.apk) Ready (API ${data.platforms.androidPlatformApi})`
          : '✓ PC + Android PWA Ready';
      }
      $('platformToolsHint').innerHTML = `Phone Wi-Fi: <code>${escHtml(data.platforms.lanBaseUrl)}</code> · Tools: ${escHtml(detected.join(', '))}`;
      if ($('apkSdkBadge')) {
        $('apkSdkBadge').textContent = data.platforms.androidApkReady
          ? `SDK API ${data.platforms.androidPlatformApi} · Ready`
          : 'SDK Missing';
      }
    }

    renderModelSelects();
    renderPlugins();
    renderInstalledModels();
    await refreshSnippets();
  } catch (err) {
    $('ollamaLed').className = 'status-led offline';
    $('ollamaStatusText').textContent = 'Lab Server Offline — Run Start DeepSeek Lab.bat';
    console.error('loadStatus error:', err);
  }
}

function loadModelChoice() {
  try {
    return JSON.parse(localStorage.getItem(MODEL_STORAGE_KEY) || '{}') || {};
  } catch {
    return {}; // ignore malformed localStorage
  }
}

function saveModelChoice() {
  try {
    localStorage.setItem(
      MODEL_STORAGE_KEY,
      JSON.stringify({
        activeModel: state.activeModel,
        claudeModel: state.claudeModel,
        plannerModel: state.plannerModel,
      })
    );
  } catch {
    // ignore storage errors (private mode / quota)
  }
}

function renderModelSelects() {
  const optsHtml = state.models.length
    ? state.models
        .map((m) => {
          const tag = /deepseek/i.test(m.name) ? ' ★ DeepSeek' : '';
          return `<option value="${escHtml(m.name)}">${escHtml(m.name)}${tag} (${formatBytes(m.size, m)})</option>`;
        })
        .join('')
    : '<option value="">No Ollama models installed — pull one in Brain Puller</option>';

  $('activeModelSelect').innerHTML = optsHtml;
  $('activeModelSelect').value = state.activeModel;

  $('claudeModelSelect').innerHTML = optsHtml;
  $('claudeModelSelect').value = state.claudeModel;
  $('bridgeTargetModel').textContent = state.claudeModel || '(none)';

  if ($('plannerModelSelect')) {
    $('plannerModelSelect').innerHTML = optsHtml;
    $('plannerModelSelect').value = state.plannerModel || state.activeModel;
  }
}

function renderPlugins() {
  $('pluginActiveCount').textContent = `${state.enabledPlugins.size} active`;
  $('pluginList').innerHTML = state.plugins
    .map((p) => {
      const checked = state.enabledPlugins.has(p.id);
      const count = state.pluginCallCounts[p.id] || 0;
      return `
        <label class="plugin-item ${checked ? 'active' : ''}">
          <input type="checkbox" data-plugin="${escHtml(p.id)}" ${checked ? 'checked' : ''} />
          <div class="plugin-meta">
            <div class="plugin-name">
              <span>${escHtml(p.id)}</span>
              ${count ? `<span class="badge badge-cyan">${count}×</span>` : `<span class="muted">${escHtml(p.category)}</span>`}
            </div>
            <div class="plugin-desc">${escHtml(p.description)}</div>
          </div>
        </label>`;
    })
    .join('');

  $('pluginList').querySelectorAll('input[data-plugin]').forEach((cb) => {
    cb.addEventListener('change', (e) => {
      const id = e.target.dataset.plugin;
      if (e.target.checked) state.enabledPlugins.add(id);
      else state.enabledPlugins.delete(id);
      renderPlugins();
      syncPermsDrawerFromState();
      savePermissions();
    });
  });
}

// ---------------------------------------------------------------------------
// Slide-Out Permissions Drawer (User-Controlled Switches & No-Shutdowns)
// ---------------------------------------------------------------------------
function loadSavedPermissions() {
  try {
    const raw = localStorage.getItem(PERMS_STORAGE_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (Array.isArray(saved.enabledPlugins)) {
      state.enabledPlugins = new Set(saved.enabledPlugins);
    }
    if (typeof saved.allowOutsideWorkspace === 'boolean') {
      state.allowOutsideWorkspace = saved.allowOutsideWorkspace;
    }
    if (typeof saved.maxSteps === 'number') state.maxSteps = saved.maxSteps;
    if (typeof saved.commandTimeoutMs === 'number') state.commandTimeoutMs = saved.commandTimeoutMs;
    if (saved.claudePermissionMode) state.claudePermissionMode = saved.claudePermissionMode;
    if (typeof saved.customRules === 'string') state.customRules = saved.customRules;
  } catch {
    // ignore malformed localStorage
  }
}

function savePermissions() {
  try {
    localStorage.setItem(
      PERMS_STORAGE_KEY,
      JSON.stringify({
        enabledPlugins: [...state.enabledPlugins],
        allowOutsideWorkspace: state.allowOutsideWorkspace,
        maxSteps: state.maxSteps,
        commandTimeoutMs: state.commandTimeoutMs,
        claudePermissionMode: state.claudePermissionMode,
        customRules: state.customRules,
      })
    );
    const note = $('permsSavedNote');
    if (note) note.textContent = `Saved ${new Date().toLocaleTimeString()}`;
  } catch {
    // ignore
  }
  updatePermsSummaryBadge();
}

function updatePermsSummaryBadge() {
  const badge = $('permsSummaryBadge');
  if (!badge) return;
  const count = state.enabledPlugins.size;
  const total = state.plugins.length || 6;
  const noStop = state.maxSteps === 0 && state.commandTimeoutMs === 0 ? ' · ∞' : '';
  badge.textContent = `${count}/${total}${noStop}`;
}

function syncPermsDrawerFromState() {
  if (!$('permRead')) return;
  $('permRead').checked = state.enabledPlugins.has('fs_list') || state.enabledPlugins.has('fs_read');
  $('permWrite').checked = state.enabledPlugins.has('fs_write');
  $('permShell').checked = state.enabledPlugins.has('shell_exec');
  $('permOllama').checked = state.enabledPlugins.has('ollama_inspect');
  $('permClaude').checked = state.enabledPlugins.has('claude_delegate');
  $('permOutside').checked = state.allowOutsideWorkspace;
  $('permMaxStepsSelect').value = String(state.maxSteps);
  $('permTimeoutSelect').value = String(state.commandTimeoutMs);
  $('permClaudeModeSelect').value = state.claudePermissionMode;
  if ($('claudePermSelect')) $('claudePermSelect').value = state.claudePermissionMode;
  $('permCustomRules').value = state.customRules;
  updatePermsSummaryBadge();
}

function applyPermsFromDrawer() {
  const setP = (id, on) => (on ? state.enabledPlugins.add(id) : state.enabledPlugins.delete(id));
  const readOn = $('permRead').checked;
  setP('fs_list', readOn);
  setP('fs_read', readOn);
  setP('fs_write', $('permWrite').checked);
  setP('shell_exec', $('permShell').checked);
  setP('ollama_inspect', $('permOllama').checked);
  setP('claude_delegate', $('permClaude').checked);
  state.allowOutsideWorkspace = $('permOutside').checked;
  state.maxSteps = parseInt($('permMaxStepsSelect').value, 10) || 0;
  state.commandTimeoutMs = parseInt($('permTimeoutSelect').value, 10) || 0;
  state.claudePermissionMode = $('permClaudeModeSelect').value;
  if ($('claudePermSelect')) $('claudePermSelect').value = state.claudePermissionMode;
  state.customRules = $('permCustomRules').value;
  renderPlugins();
  savePermissions();
}

function applyPermPreset(preset) {
  if (preset === 'safe') {
    state.enabledPlugins = new Set(['fs_list', 'fs_read', 'ollama_inspect']);
    state.allowOutsideWorkspace = false;
    state.claudePermissionMode = 'plan';
    state.maxSteps = 15;
    state.commandTimeoutMs = 120000;
    toast('Preset: Safe Read-Only (no file writes or shell)');
  } else if (preset === 'builder') {
    state.enabledPlugins = new Set(['fs_list', 'fs_read', 'fs_write', 'shell_exec', 'ollama_inspect', 'claude_delegate']);
    state.allowOutsideWorkspace = false;
    state.claudePermissionMode = 'acceptEdits';
    state.maxSteps = 30;
    state.commandTimeoutMs = 300000;
    toast('Preset: Workspace Builder (edits & tests inside workspace)');
  } else if (preset === 'full') {
    state.enabledPlugins = new Set(['fs_list', 'fs_read', 'fs_write', 'shell_exec', 'ollama_inspect', 'claude_delegate']);
    state.allowOutsideWorkspace = false;
    state.claudePermissionMode = 'bypassPermissions';
    state.maxSteps = 0;
    state.commandTimeoutMs = 0;
    toast('Preset: Full Autonomy — No Auto-Shutdowns');
  }
  syncPermsDrawerFromState();
  renderPlugins();
  savePermissions();
}

function openPermsDrawer() {
  syncPermsDrawerFromState();
  $('permsBackdrop').classList.remove('hidden');
  $('permsDrawer').classList.remove('hidden');
}

function closePermsDrawer() {
  $('permsBackdrop').classList.add('hidden');
  $('permsDrawer').classList.add('hidden');
}

// ---------------------------------------------------------------------------
// Sessions (Append-Only JSONL Replay & Fork)
// ---------------------------------------------------------------------------
async function loadSessions() {
  const { sessions } = await fetch('/api/sessions').then((r) => r.json());
  const container = $('sessionList');
  if (!sessions || sessions.length === 0) {
    container.innerHTML = '<div class="empty-mini">No saved trajectories yet.</div>';
    return;
  }
  container.innerHTML = sessions
    .map(
      (s) => `
      <div class="session-item ${s.id === state.sessionId ? 'active' : ''}" data-sid="${escHtml(s.id)}">
        <div class="session-title">${escHtml(s.title)}</div>
        <div class="session-sub">
          <span>${escHtml(s.model || 'local')}</span>
          <span>${s.turns}t · ${s.toolCalls} tools</span>
        </div>
      </div>`
    )
    .join('');

  container.querySelectorAll('.session-item').forEach((el) => {
    el.addEventListener('click', () => replaySession(el.dataset.sid));
  });
}

async function replaySession(sessionId) {
  const data = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`).then((r) => r.json());
  state.sessionId = sessionId;
  state.messages = [];
  state.traceEvents = data.events || [];
  $('sessionBadge').textContent = `Session: ${sessionId}`;
  $('chatStream').innerHTML = '';

  let currentAssistantEl = null;

  for (const ev of state.traceEvents) {
    if (ev.type === 'user_message') {
      state.messages.push({ role: 'user', content: ev.content });
      appendUserBubble(ev.content);
      currentAssistantEl = null;
    } else if (ev.type === 'assistant_turn') {
      if (ev.content) state.messages.push({ role: 'assistant', content: ev.content });
      currentAssistantEl = createAssistantBubble(ev.model);
      if (ev.thinking) {
        const tc = ensureThinkCard(currentAssistantEl, false);
        tc.querySelector('.think-body').textContent = ev.thinking;
        tc.querySelector('.think-count').textContent = `${ev.thinking.length} chars`;
      }
      if (ev.content) {
        currentAssistantEl.querySelector('.msg-content').innerHTML = renderMarkdown(ev.content);
      }
      if (ev.metrics) {
        renderTurnFooter(currentAssistantEl, ev.metrics);
      }
    } else if (ev.type === 'tool_call') {
      if (!currentAssistantEl) currentAssistantEl = createAssistantBubble(state.activeModel);
      appendToolCard(currentAssistantEl, ev.name, ev.args, null);
    } else if (ev.type === 'tool_result') {
      if (currentAssistantEl) updateLastToolCard(currentAssistantEl, ev.name, ev.result);
    }
  }

  renderTraceLog();
  loadSessions();
  toast(`Replayed trajectory ${sessionId}`);
}

function resetSession() {
  state.sessionId = null;
  state.messages = [];
  state.traceEvents = [];
  $('sessionBadge').textContent = 'Session: new';
  $('liveMetricsSummary').textContent = '';
  $('traceLogList').innerHTML = '<div class="empty-mini">Events appear here in real time.</div>';
  setPipelineStage(null);
  location.hash = '';
  // Re-show empty hero if needed
  const stream = $('chatStream');
  stream.innerHTML = '';
  stream.appendChild(heroEmptyClone.cloneNode(true));
  bindStarterCards();
  loadSessions();
}

// ---------------------------------------------------------------------------
// Pipeline X-Ray & Trace Log
// ---------------------------------------------------------------------------
const STAGE_ORDER = ['assemble', 'brain', 'tools', 'done'];

function setPipelineStage(activeStage, labelText) {
  $('pipelineStateBadge').textContent = activeStage ? activeStage.toUpperCase() : 'IDLE';
  const idx = STAGE_ORDER.indexOf(activeStage);
  document.querySelectorAll('#pipelineViz .pipe-node').forEach((node) => {
    const s = node.dataset.stage;
    const sIdx = STAGE_ORDER.indexOf(s);
    node.classList.remove('active', 'done');
    if (activeStage && s === activeStage) {
      node.classList.add(activeStage === 'done' ? 'done' : 'active');
    } else if (idx > -1 && sIdx < idx) {
      node.classList.add('done');
    }
  });
  if (labelText) $('liveMetricsSummary').textContent = labelText;
}

function pushTrace(type, summary, detail) {
  state.traceEvents.push({ ts: new Date().toISOString(), type, summary, detail });
  renderTraceLog();
}

function renderTraceLog() {
  const list = $('traceLogList');
  if (!state.traceEvents.length) {
    list.innerHTML = '<div class="empty-mini">Events appear here in real time.</div>';
    return;
  }
  list.innerHTML = state.traceEvents
    .slice(-40)
    .reverse()
    .map((ev) => {
      const time = ev.ts ? ev.ts.slice(11, 19) : '';
      const sum = ev.summary || ev.content || ev.name || ev.model || JSON.stringify(ev).slice(0, 80);
      return `
        <div class="trace-item">
          <div class="trace-head"><span>${escHtml(ev.type)}</span><span class="muted">${time}</span></div>
          <div class="trace-summary">${escHtml(String(sum).slice(0, 120))}</div>
        </div>`;
    })
    .join('');
}

// ---------------------------------------------------------------------------
// Chat DOM Helpers
// ---------------------------------------------------------------------------
function appendUserBubble(text) {
  const hero = $('chatStream').querySelector('.hero-empty');
  if (hero) hero.remove();
  const el = document.createElement('div');
  el.className = 'msg msg-user';
  el.innerHTML = `<div class="msg-role">YOU</div><div>${escHtml(text).replace(/\n/g, '<br>')}</div>`;
  $('chatStream').appendChild(el);
  scrollChat();
}

function createAssistantBubble(model) {
  const el = document.createElement('div');
  el.className = 'msg msg-assistant';
  el.innerHTML = `
    <div class="msg-role">
      <span>DEEPSEEK HARNESS</span>
      <span class="badge badge-cyan">${escHtml(model || state.activeModel)}</span>
    </div>
    <div class="msg-tools"></div>
    <div class="msg-content"></div>
    <div class="msg-footer hidden"></div>
  `;
  $('chatStream').appendChild(el);
  scrollChat();
  return el;
}

function ensureThinkCard(assistantEl, live = true) {
  let card = assistantEl.querySelector('.think-card');
  if (!card) {
    card = document.createElement('details');
    card.className = 'think-card';
    card.open = true;
    card.innerHTML = `
      <summary>
        <span>${live ? '<span class="pulse-dot"></span>' : ''}Reasoning Trace (&lt;think&gt;)</span>
        <span class="think-count">streaming…</span>
      </summary>
      <div class="think-body"></div>
    `;
    assistantEl.insertBefore(card, assistantEl.querySelector('.msg-tools'));
  }
  return card;
}

function appendToolCard(assistantEl, name, args, result) {
  const card = document.createElement('div');
  card.className = 'tool-card';
  card.dataset.tool = name;
  card.innerHTML = `
    <div class="tool-card-head">
      <strong>⚙ PLUGIN CALL: ${escHtml(name)}</strong>
      <span class="tool-state">${result ? 'completed' : 'executing…'}</span>
    </div>
    <pre class="tool-pre">args: ${escHtml(JSON.stringify(args, null, 2))}</pre>
    ${result ? `<pre class="tool-pre">result: ${escHtml(JSON.stringify(result, null, 2)).slice(0, 1800)}</pre>` : ''}
  `;
  assistantEl.querySelector('.msg-tools').appendChild(card);
  scrollChat();
  return card;
}

function updateLastToolCard(assistantEl, name, result) {
  const cards = assistantEl.querySelectorAll(`.tool-card[data-tool="${CSS.escape(name)}"]`);
  const card = cards[cards.length - 1];
  if (!card) return;
  card.querySelector('.tool-state').textContent = result?.error ? 'error' : 'completed';
  const pre = document.createElement('pre');
  pre.className = 'tool-pre';
  pre.textContent = 'result: ' + JSON.stringify(result, null, 2).slice(0, 2200);
  card.appendChild(pre);
  scrollChat();
}

function renderTurnFooter(assistantEl, m) {
  const footer = assistantEl.querySelector('.msg-footer');
  footer.classList.remove('hidden');
  footer.innerHTML = `
    <span>⚡ ${m.tokPerSec || 0} tok/s</span>
    <span>prompt ${m.promptTokens || 0} · gen ${m.evalTokens || 0}</span>
    <span>${m.totalMs || 0} ms</span>
    <span style="color:#6EE7B7">$0.00 local</span>
  `;
}

function scrollChat() {
  const s = $('chatStream');
  s.scrollTop = s.scrollHeight;
}

// ---------------------------------------------------------------------------
// Harness Execution
// ---------------------------------------------------------------------------
async function runHarnessPrompt(promptText) {
  if (!state.activeModel) {
    toast('Select or pull an Ollama model first.');
    return;
  }
  if (state.abortController) return;

  appendUserBubble(promptText);
  const assistantEl = createAssistantBubble(state.activeModel);
  const contentEl = assistantEl.querySelector('.msg-content');

  let rawThinking = '';
  let rawContent = '';
  let lastContentStep = 1;
  let committedToHistory = false;

  // Snapshot prior messages before adding this turn so interruptions never erase conversation context
  const historyForRequest = [...state.messages];
  state.messages.push({ role: 'user', content: promptText });

  state.abortController = new AbortController();
  $('sendPromptBtn').disabled = true;
  $('stopRunBtn').classList.remove('hidden');

  try {
    await streamSse(
      '/api/harness/run',
      {
        sessionId: state.sessionId,
        model: state.activeModel,
        prompt: promptText,
        messages: historyForRequest,
        systemPrompt: $('sysPromptInput').value || DEFAULT_SYSTEM_PROMPT,
        enabledPlugins: [...state.enabledPlugins],
        enabledSkills: [...state.enabledSkills],
        workspace: $('workspaceInput').value.trim(),
        think: $('thinkToggle').checked,
        temperature: parseFloat($('tempInput').value),
        numCtx: parseInt($('numCtxSelect').value, 10),
        maxSteps: state.maxSteps,
        commandTimeoutMs: state.commandTimeoutMs,
        allowOutsideWorkspace: state.allowOutsideWorkspace,
        customRules: state.customRules,
        claudePath: state.claudePath,
        claudePermissionMode: state.claudePermissionMode,
      },
      {
        session_init(d) {
          state.sessionId = d.sessionId;
          $('sessionBadge').textContent = `Session: ${d.sessionId}`;
          const skillNote = d.enabledSkills?.length ? ` · ${d.enabledSkills.length} GitHub skills` : '';
          pushTrace('session_init', `${d.model} · ${d.enabledPlugins.length} plugins${skillNote}`);
        },
        stage(d) {
          setPipelineStage(d.stage, d.label);
        },
        wire_request(d) {
          $('wireRequestPre').textContent = JSON.stringify(d, null, 2);
          pushTrace('wire_request', `POST ${d.url} (${d.payload.messagesCount} msgs, ${d.payload.toolsCount} tools)`);
        },
        harness_notice(d) {
          const bar = document.createElement('div');
          bar.className = 'notice-bar';
          bar.textContent = d.message;
          assistantEl.insertBefore(bar, contentEl);
          pushTrace('harness_notice', d.message);
        },
        thinking_delta(d) {
          if (rawThinking && d.step && d.step !== lastContentStep) {
            rawThinking += `\n\n--- Step ${d.step} ---\n`;
          }
          rawThinking += d.delta;
          const card = ensureThinkCard(assistantEl, true);
          card.querySelector('.think-body').textContent = rawThinking;
          card.querySelector('.think-count').textContent = `${rawThinking.length} chars`;
          scrollChat();
        },
        content_delta(d) {
          if (rawContent && d.step && d.step !== lastContentStep) {
            rawContent += '\n\n';
          }
          if (d.step) lastContentStep = d.step;
          rawContent += d.delta;
          contentEl.innerHTML = renderMarkdown(rawContent);
          scrollChat();
        },
        tool_call(d) {
          state.pluginCallCounts[d.name] = (state.pluginCallCounts[d.name] || 0) + 1;
          renderPlugins();
          appendToolCard(assistantEl, d.name, d.args, null);
          pushTrace('tool_call', `${d.name}(${JSON.stringify(d.args)})`);
        },
        tool_result(d) {
          updateLastToolCard(assistantEl, d.name, d.result);
          pushTrace('tool_result', `${d.name} → ${JSON.stringify(d.result).slice(0, 90)}`);
        },
        permission_blocked(d) {
          const banner = document.createElement('div');
          banner.className = 'perm-blocked-banner';
          banner.innerHTML = `
            <span>🔒 <strong>${escHtml(d.pluginId)}</strong> is turned OFF in your Permissions Drawer.</span>
            <button type="button" class="mini-btn enable-blocked-btn">Enable ${escHtml(d.pluginId)}</button>
          `;
          banner.querySelector('.enable-blocked-btn').addEventListener('click', (e) => {
            state.enabledPlugins.add(d.pluginId);
            renderPlugins();
            syncPermsDrawerFromState();
            savePermissions();
            e.target.textContent = '✓ Enabled';
            e.target.disabled = true;
            toast(`Enabled ${d.pluginId} — send "continue" or re-run to use it!`);
          });
          assistantEl.insertBefore(banner, contentEl);
          scrollChat();
        },
        turn_metrics(m) {
          $('mTokSec').textContent = `${m.tokPerSec} t/s`;
          $('mTokens').textContent = `${m.promptTokens} / ${m.evalTokens}`;
          $('mLatency').textContent = `${(m.totalMs / 1000).toFixed(1)}s`;
          renderTurnFooter(assistantEl, m);
          const pulse = assistantEl.querySelector('.pulse-dot');
          if (pulse) pulse.remove();
          pushTrace('turn_metrics', `${m.evalTokens} tokens @ ${m.tokPerSec} tok/s ($0.00)`);
        },
        error(d) {
          const bar = document.createElement('div');
          bar.className = 'notice-bar';
          bar.style.borderColor = 'var(--rose)';
          bar.style.color = '#FDA4AF';
          bar.textContent = `Error: ${d.message}`;
          assistantEl.appendChild(bar);
          pushTrace('error', d.message);
        },
        done() {
          setPipelineStage('done', 'Complete · $0.00 local');
          if (rawContent) {
            state.messages.push({ role: 'assistant', content: rawContent });
            committedToHistory = true;
          }
          loadSessions();
        },
      },
      state.abortController.signal
    );
  } catch (err) {
    if (!committedToHistory && rawContent) {
      state.messages.push({ role: 'assistant', content: rawContent + '\n\n[interrupted]' });
    }
    if (err.name !== 'AbortError') {
      const msg = /failed to fetch/i.test(err.message)
        ? 'Cannot reach the local DeepSeek Lab server (127.0.0.1:3085). Refresh the page, or double-click "Start DeepSeek Lab.bat" in your Desktop deepseek-lab folder.'
        : `Harness error: ${err.message}`;
      const bar = document.createElement('div');
      bar.className = 'notice-bar';
      bar.style.borderColor = 'var(--rose)';
      bar.style.color = '#FDA4AF';
      bar.textContent = msg;
      assistantEl.appendChild(bar);
      toast(msg);
    } else {
      toast('Generation stopped');
    }
  } finally {
    state.abortController = null;
    $('sendPromptBtn').disabled = false;
    $('stopRunBtn').classList.add('hidden');
  }
}

// ---------------------------------------------------------------------------
// Brain Puller (Ollama Models)
// ---------------------------------------------------------------------------
function renderInstalledModels() {
  const grid = $('installedModelsGrid');
  if (!state.models.length) {
    grid.innerHTML = '<div class="empty-mini">No Ollama models detected. Pull one on the right!</div>';
    return;
  }
  const runningSet = new Set(state.runningModels.map((r) => r.name));
  grid.innerHTML = state.models
    .map((m) => {
      const isDeepSeek = /deepseek/i.test(m.name);
      const isRunning = runningSet.has(m.name);
      const isActive = m.name === state.activeModel;
      return `
        <div class="model-card ${isActive ? 'active' : ''}">
          <div class="model-card-top">
            <div class="model-name">${escHtml(m.name)}</div>
            ${isRunning ? '<span class="badge badge-emerald">VRAM LIVE</span>' : isDeepSeek ? '<span class="badge badge-cyan">DEEPSEEK</span>' : ''}
          </div>
          <div class="model-meta">
            <span>${formatBytes(m.size, m)}</span>
            ${m.details?.parameter_size ? `<span>· ${escHtml(m.details.parameter_size)}</span>` : ''}
            ${m.details?.quantization_level ? `<span>· ${escHtml(m.details.quantization_level)}</span>` : ''}
          </div>
          <div class="model-actions">
            <button class="mini-btn use-brain-btn" data-model="${escHtml(m.name)}">${isActive ? 'Active Brain' : 'Use in Lab'}</button>
            <button class="mini-btn use-claude-btn" data-model="${escHtml(m.name)}">Use in Claude</button>
            <button class="mini-btn show-brain-btn" data-model="${escHtml(m.name)}">Inspect</button>
          </div>
        </div>`;
    })
    .join('');

  grid.querySelectorAll('.use-brain-btn').forEach((b) => {
    b.addEventListener('click', () => {
      state.activeModel = b.dataset.model;
      renderModelSelects();
      renderInstalledModels();
      switchTab('lab');
      toast(`Active Lab brain set to ${b.dataset.model}`);
    });
  });

  grid.querySelectorAll('.use-claude-btn').forEach((b) => {
    b.addEventListener('click', async () => {
      state.claudeModel = b.dataset.model;
      renderModelSelects();
      await refreshSnippets();
      switchTab('claude');
      toast(`Claude Code bridge model set to ${b.dataset.model}`);
    });
  });

  grid.querySelectorAll('.show-brain-btn').forEach((b) => {
    b.addEventListener('click', async () => {
      const model = b.dataset.model;
      $('modelShowBox').classList.remove('hidden');
      $('modelShowTitle').textContent = `Internals: ${model}`;
      $('modelShowPre').textContent = 'Querying POST /api/show…';
      const info = await fetch('/api/ollama/show', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model }),
      }).then((r) => r.json());
      const compact = {
        details: info.details,
        parameters: info.parameters,
        template: info.template,
        capabilities: info.capabilities,
        modelfile: info.modelfile,
      };
      $('modelShowPre').textContent = JSON.stringify(compact, null, 2);
    });
  });
}

async function pullOllamaModel(modelName) {
  const name = String(modelName || '').trim();
  if (!name) return;
  $('pullModelInput').value = name;
  $('pullProgressBox').classList.remove('hidden');
  $('pullStatusLabel').textContent = `Pulling ${name}…`;
  $('pullPercentLabel').textContent = '0%';
  $('pullProgressBar').style.width = '0%';
  $('pullLogPre').textContent = '';
  $('pullBtn').disabled = true;

  try {
    await streamSse(
      '/api/ollama/pull',
      { model: name },
      {
        pull_progress(chunk) {
          const status = chunk.status || 'working…';
          if (chunk.total && chunk.completed) {
            const pct = Math.min(100, Math.round((chunk.completed / chunk.total) * 100));
            const doneGb = (chunk.completed / 1e9).toFixed(2);
            const totGb = (chunk.total / 1e9).toFixed(2);
            $('pullStatusLabel').textContent = `${status} (${doneGb} / ${totGb} GB)`;
            $('pullPercentLabel').textContent = `${pct}%`;
            $('pullProgressBar').style.width = `${pct}%`;
          } else {
            $('pullStatusLabel').textContent = status;
          }
          const line = chunk.digest ? `${status} (${chunk.digest.slice(0, 16)})` : status;
          const pre = $('pullLogPre');
          if (!pre.textContent.endsWith(line + '\n')) {
            pre.textContent += line + '\n';
            pre.scrollTop = pre.scrollHeight;
          }
        },
        pull_done() {
          $('pullStatusLabel').textContent = `✓ Pulled ${name} — ready locally!`;
          $('pullPercentLabel').textContent = '100%';
          $('pullProgressBar').style.width = '100%';
          toast(`Pulled ${name} into local Ollama`);
          loadStatus();
        },
        error(e) {
          $('pullStatusLabel').textContent = `Error: ${e.message}`;
          $('pullPercentLabel').textContent = 'FAILED';
          toast(`Pull failed: ${e.message}`);
        },
      }
    );
  } catch (err) {
    const msg = /failed to fetch/i.test(err.message)
      ? 'Connection to local Lab server dropped. Refresh the page (or run Start DeepSeek Lab.bat) and click Pull Model again — Ollama automatically resumes partial downloads!'
      : err.message;
    $('pullStatusLabel').textContent = `Error: ${msg}`;
    $('pullPercentLabel').textContent = 'FAILED';
    toast(`Pull error: ${msg}`);
  } finally {
    $('pullBtn').disabled = false;
  }
}

// ---------------------------------------------------------------------------
// Claude Code × Ollama Bridge
// ---------------------------------------------------------------------------
async function refreshSnippets() {
  const model = state.claudeModel || state.activeModel || 'deepseek-v4.1-flash:cloud';
  const data = await fetch('/api/config/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model }),
  }).then((r) => r.json());

  $('snipOllamaClaude').textContent = data.ollamaLaunchClaude;
  $('snipClaudePs').textContent = data.claudePs;
  $('snipOllamaDsh').textContent = data.ollamaLaunchDsh;
  $('snipDshYaml').textContent = data.patchYaml;
}

async function testAnthropicBridge() {
  const model = state.claudeModel || state.activeModel;
  if (!model) return toast('Pick an Ollama model first');
  const btn = $('testAnthropicBtn');
  btn.disabled = true;
  $('anthropicProbeBox').classList.remove('hidden');
  $('probeStatusTitle').textContent = `Probing ${model} via Ollama /v1/messages…`;
  $('probeReqPre').textContent = 'Sending Anthropic Messages API request…';
  $('probeResPre').textContent = 'Waiting for local Ollama…';

  try {
    const res = await fetch('/api/claude/test-anthropic', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model }),
    }).then((r) => r.json());

    $('probeStatusTitle').textContent = res.ok
      ? `✓ Anthropic Bridge Verified (HTTP ${res.status})`
      : `✗ Bridge Returned HTTP ${res.status || 'ERR'}`;
    $('probeLatency').textContent = res.elapsedMs ? `${res.elapsedMs} ms · $0.00` : '';
    $('probeReqPre').textContent = JSON.stringify(
      { endpoint: res.endpoint, headers: res.requestHeaders, body: res.requestBody },
      null,
      2
    );
    $('probeResPre').textContent = JSON.stringify(res.responseBody || res, null, 2);
  } catch (err) {
    $('probeResPre').textContent = err.message;
  } finally {
    btn.disabled = false;
  }
}

async function runClaudeLive(prompt) {
  const model = state.claudeModel || state.activeModel;
  if (!model || !prompt.trim()) return;
  if (state.claudeAbortController) return;

  const out = $('claudeOutput');
  out.innerHTML = '';
  const btn = $('runClaudeBtn');
  btn.disabled = true;
  $('stopClaudeBtn').classList.remove('hidden');
  state.claudeAbortController = new AbortController();

  let liveStreamDiv = null;
  let liveStreamText = '';
  let liveThinkText = '';

  function addEvent(type, body, cls = '') {
    liveStreamDiv = null;
    liveStreamText = '';
    liveThinkText = '';
    const div = document.createElement('div');
    div.className = `c-event ${cls}`;
    div.innerHTML = `<div class="c-event-type">${escHtml(type)}</div><div>${body}</div>`;
    out.appendChild(div);
    out.scrollTop = out.scrollHeight;
  }

  function ensureLiveStreamCard() {
    if (!liveStreamDiv) {
      liveStreamDiv = document.createElement('div');
      liveStreamDiv.className = 'c-event';
      liveStreamDiv.innerHTML = `
        <div class="c-event-type"><span class="pulse-dot"></span>LIVE STREAM (CLAUDE × OLLAMA)</div>
        <div class="live-think muted mono" style="font-size:11px;white-space:pre-wrap;margin-bottom:6px;"></div>
        <div class="live-text"></div>
      `;
      out.appendChild(liveStreamDiv);
    }
    return liveStreamDiv;
  }

  try {
    await streamSse(
      '/api/claude/run',
      {
        model,
        prompt,
        workspace: $('workspaceInput').value.trim(),
        claudePath: $('claudePathInput').value.trim(),
        permissionMode: state.claudePermissionMode,
        customRules: state.customRules,
      },
      {
        claude_start(d) {
          addEvent(
            'CLAUDE CODE LAUNCHED',
            `<code>${escHtml(d.binary)}</code> · mode <code>${escHtml(d.permissionMode)}</code> → <code>ANTHROPIC_BASE_URL=${escHtml(d.injectedEnv.ANTHROPIC_BASE_URL)}</code> · model <code>${escHtml(d.model)}</code>`
          );
        },
        claude_event(ev) {
          if (ev.type === 'stream_event') {
            const delta = ev.event?.delta;
            if (delta?.type === 'thinking_delta' && delta.thinking) {
              const card = ensureLiveStreamCard();
              liveThinkText += delta.thinking;
              card.querySelector('.live-think').textContent = `[thinking] ${liveThinkText.slice(-900)}`;
              out.scrollTop = out.scrollHeight;
            } else if (delta?.type === 'text_delta' && delta.text) {
              const card = ensureLiveStreamCard();
              liveStreamText += delta.text;
              card.querySelector('.live-text').innerHTML = renderMarkdown(liveStreamText);
              out.scrollTop = out.scrollHeight;
            }
          } else if (ev.type === 'system' && ev.subtype === 'init') {
            addEvent(
              'SYSTEM INIT',
              `Session <code>${escHtml(ev.session_id || '')}</code> · Permission: <code>${escHtml(ev.permissionMode || state.claudePermissionMode)}</code> · Tools: ${escHtml((ev.tools || []).slice(0, 10).join(', '))}`
            );
          } else if (ev.type === 'assistant') {
            const parts = (ev.message?.content || [])
              .map((c) => {
                if (c.type === 'thinking') return `<em class="muted">[thinking] ${escHtml((c.thinking || '').slice(0, 400))}</em>`;
                if (c.type === 'tool_use') return `<code>⚙ tool_use: ${escHtml(c.name)}(${escHtml(JSON.stringify(c.input).slice(0, 300))})</code>`;
                if (c.type === 'text') return renderMarkdown(c.text || '');
                return escHtml(JSON.stringify(c));
              })
              .join('<br>');
            addEvent('CLAUDE ASSISTANT (VIA OLLAMA)', parts || escHtml(JSON.stringify(ev)));
          } else if (ev.type === 'user') {
            const toolResults = (ev.message?.content || [])
              .filter((c) => c.type === 'tool_result')
              .map((c) => `<code>✓ tool_result: ${escHtml(String(typeof c.content === 'string' ? c.content : JSON.stringify(c.content)).slice(0, 350))}</code>`)
              .join('<br>');
            if (toolResults) addEvent('TOOL RESULT', toolResults);
          } else if (ev.type === 'result') {
            addEvent(
              `FINAL RESULT (${ev.duration_ms || 0} ms · $0.00 LOCAL)`,
              renderMarkdown(ev.result || JSON.stringify(ev)),
              'result'
            );
          }
        },
        claude_raw(d) {
          addEvent(d.stream.toUpperCase(), `<code>${escHtml(d.text)}</code>`, d.stream === 'stderr' ? 'err' : '');
        },
        error(e) {
          addEvent('ERROR', escHtml(e.message), 'err');
        },
        claude_done(d) {
          addEvent('PROCESS EXIT', `Claude Code exited with code ${d.exitCode}`);
        },
      },
      state.claudeAbortController.signal
    );
  } catch (err) {
    if (err.name === 'AbortError') {
      addEvent('STOPPED', 'Stopped by user.');
    } else {
      addEvent('ERROR', escHtml(err.message), 'err');
    }
  } finally {
    state.claudeAbortController = null;
    btn.disabled = false;
    $('stopClaudeBtn').classList.add('hidden');
  }
}

// ---------------------------------------------------------------------------
// GitHub Plugins, Skills & Marketplaces Hub
// ---------------------------------------------------------------------------
async function loadGithubLocal() {
  try {
    const data = await fetch('/api/github/local').then((r) => r.json());
    state.installedSkills = data.labSkills || [];
    renderProvenRepos(data.proven || []);
    renderLabSkillsRail();
    renderInstalledLocalPanels(data);
  } catch (err) {
    console.error('loadGithubLocal failed:', err);
  }
}

function renderProvenRepos(proven) {
  const grid = $('provenReposGrid');
  if (!grid) return;
  grid.innerHTML = proven
    .map(
      (p) => `
      <div class="proven-card">
        <div class="cat-top">
          <strong>${escHtml(p.owner)}/${escHtml(p.repo)}</strong>
          <span class="badge ${p.ecosystem === 'deepseek-harness' ? 'badge-cyan' : 'badge-emerald'}">${escHtml(p.badge)}</span>
        </div>
        <p>${escHtml(p.summary)}</p>
        <div class="proven-foot">
          <span class="mono muted" style="font-size:10.5px;">${escHtml(p.kind)}</span>
          <button class="mini-btn inspect-repo-btn" data-owner="${escHtml(p.owner)}" data-repo="${escHtml(p.repo)}">Inspect &amp; Install</button>
        </div>
      </div>`
    )
    .join('');

  grid.querySelectorAll('.inspect-repo-btn').forEach((btn) => {
    btn.addEventListener('click', () => inspectGithubRepo(btn.dataset.owner, btn.dataset.repo));
  });
}

function renderLabSkillsRail() {
  const box = $('labSkillsList');
  if (!box) return;
  if (!state.installedSkills.length) {
    box.innerHTML = '<div class="empty-mini">Install skills in GitHub Plugins tab to inject into your local brain.</div>';
    return;
  }
  box.innerHTML = state.installedSkills
    .map((s) => {
      const checked = state.enabledSkills.has(s.id);
      return `
        <label class="plugin-item ${checked ? 'active' : ''}">
          <input type="checkbox" data-skill="${escHtml(s.id)}" ${checked ? 'checked' : ''} />
          <div class="plugin-meta">
            <div class="plugin-name">
              <span>${escHtml(s.name)}</span>
              <span class="badge badge-emerald">SKILL</span>
            </div>
            <div class="plugin-desc">${escHtml(s.description || s.source?.repo || '')}</div>
          </div>
        </label>`;
    })
    .join('');

  box.querySelectorAll('input[data-skill]').forEach((cb) => {
    cb.addEventListener('change', (e) => {
      const id = e.target.dataset.skill;
      if (e.target.checked) state.enabledSkills.add(id);
      else state.enabledSkills.delete(id);
      renderLabSkillsRail();
    });
  });
}

function renderInstalledLocalPanels(data) {
  const skills = data.labSkills || [];
  const cloned = data.clonedPlugins || [];
  const claudeInst = data.claudeLocal?.installed || [];
  const claudeMkts = data.claudeLocal?.marketplaces || [];

  $('installedCountBadge').textContent = `${skills.length} skills · ${cloned.length} cloned`;

  $('ghInstalledSkillsList').innerHTML = skills.length
    ? skills
        .map(
          (s) => `
        <div class="skill-pick-row">
          <div class="skill-pick-info">
            <strong>${escHtml(s.name)}</strong>
            <span>${escHtml(s.source ? `${s.source.owner}/${s.source.repo}` : s.path)} · ${Math.round((s.bytes || 0) / 1024 * 10) / 10} KB</span>
          </div>
          <div class="action-row">
            <button class="mini-btn toggle-lab-skill-btn" data-id="${escHtml(s.id)}">${state.enabledSkills.has(s.id) ? 'Active in Lab' : 'Enable in Lab'}</button>
            <button class="mini-btn del-skill-btn" data-id="${escHtml(s.id)}" style="color:#FDA4AF;">Remove</button>
          </div>
        </div>`
        )
        .join('')
    : '<div class="empty-mini">No GitHub skills installed yet. Inspect <code>anthropics/skills</code> above to install one in 1 click.</div>';

  $('ghInstalledSkillsList').querySelectorAll('.toggle-lab-skill-btn').forEach((b) => {
    b.addEventListener('click', () => {
      const id = b.dataset.id;
      if (state.enabledSkills.has(id)) state.enabledSkills.delete(id);
      else state.enabledSkills.add(id);
      renderLabSkillsRail();
      loadGithubLocal();
    });
  });

  $('ghInstalledSkillsList').querySelectorAll('.del-skill-btn').forEach((b) => {
    b.addEventListener('click', async () => {
      const id = b.dataset.id;
      await fetch(`/api/github/skills/${encodeURIComponent(id)}`, { method: 'DELETE' });
      state.enabledSkills.delete(id);
      toast(`Removed skill ${id}`);
      loadGithubLocal();
    });
  });

  $('ghClonedPluginsList').innerHTML = cloned.length
    ? cloned
        .map(
          (c) => `
        <div class="skill-pick-row">
          <div class="skill-pick-info">
            <strong>${escHtml(c.name)}</strong>
            <span>${escHtml(c.path)}</span>
          </div>
          <span class="badge badge-cyan">CLONED</span>
        </div>`
        )
        .join('')
    : '<div class="empty-mini">No cloned plugin repositories yet.</div>';

  const claudeRows = [
    ...claudeMkts.map((m) => `<div class="skill-pick-row"><div class="skill-pick-info"><strong>Marketplace: ${escHtml(m.id)}</strong><span>${escHtml(m.source)}</span></div><span class="badge badge-emerald">CLAUDE</span></div>`),
    ...claudeInst.slice(0, 12).map((p) => `<div class="skill-pick-row"><div class="skill-pick-info"><strong>${escHtml(p.id)}</strong><span>v${escHtml(p.version || '?')} · ${escHtml(p.scope || 'user')}</span></div><span class="badge badge-cyan">INSTALLED</span></div>`),
  ];
  $('ghClaudeExistingList').innerHTML = claudeRows.length
    ? claudeRows.join('')
    : '<div class="empty-mini">No installed Claude Code plugins found in ~/.claude/plugins.</div>';
}

async function searchGithubRepos(queryText) {
  const list = $('ghSearchResults');
  const btn = $('ghSearchBtn');
  btn.disabled = true;
  list.innerHTML = '<div class="empty-mini">Searching GitHub API…</div>';

  try {
    const token = $('ghTokenInput').value.trim();
    const params = new URLSearchParams({
      q: queryText || '',
      preset: state.ghPreset || 'all',
    });
    if (token) params.set('token', token);

    const data = await fetch(`/api/github/search?${params.toString()}`).then((r) => r.json());
    if (data.error) {
      list.innerHTML = `<div class="notice-bar">${escHtml(data.error)}</div>`;
      return;
    }
    if (!data.items || !data.items.length) {
      list.innerHTML = '<div class="empty-mini">No repositories matched that query.</div>';
      return;
    }

    list.innerHTML = data.items
      .map(
        (r) => `
        <div class="gh-repo-row">
          <div class="gh-repo-main">
            <div class="gh-repo-name">${escHtml(r.fullName)}</div>
            <div class="gh-repo-desc">${escHtml(r.description || 'No description')}</div>
            <div class="gh-repo-stats">
              <span>★ ${Number(r.stars || 0).toLocaleString()}</span>
              ${r.language ? `<span>${escHtml(r.language)}</span>` : ''}
              ${r.license ? `<span>${escHtml(r.license)}</span>` : ''}
              <span>updated ${escHtml((r.updatedAt || '').slice(0, 10))}</span>
            </div>
          </div>
          <button class="mini-btn inspect-repo-btn" data-owner="${escHtml(r.owner)}" data-repo="${escHtml(r.repo)}">Inspect</button>
        </div>`
      )
      .join('');

    list.querySelectorAll('.inspect-repo-btn').forEach((b) => {
      b.addEventListener('click', () => inspectGithubRepo(b.dataset.owner, b.dataset.repo));
    });
  } catch (err) {
    list.innerHTML = `<div class="notice-bar">Search failed: ${escHtml(err.message)}</div>`;
  } finally {
    btn.disabled = false;
  }
}

async function inspectGithubRepo(owner, repo) {
  $('ghInspectorEmpty').classList.add('hidden');
  $('ghInspectorBox').classList.remove('hidden');
  $('ghInsTitle').textContent = `${owner}/${repo}`;
  $('ghInsMeta').textContent = 'Querying GitHub API (metadata, marketplace.json, SKILL.md files, README)…';
  $('ghInsDesc').textContent = '';
  $('ghInsBadges').innerHTML = '';
  $('ghInsSkillsSection').classList.add('hidden');
  $('ghInsMarketSection').classList.add('hidden');

  try {
    const token = $('ghTokenInput').value.trim();
    const params = new URLSearchParams({ owner, repo });
    if (token) params.set('token', token);
    const info = await fetch(`/api/github/inspect?${params.toString()}`).then((r) => r.json());
    if (info.error) {
      $('ghInsMeta').textContent = `Error: ${info.error}`;
      return;
    }

    state.ghInspected = info;
    $('ghInsTitle').textContent = info.fullName;
    $('ghInsMeta').textContent = `★ ${Number(info.stars || 0).toLocaleString()} · Forks ${info.forks} · License: ${info.license} · Branch: ${info.defaultBranch} · Updated ${(info.pushedAt || '').slice(0, 10)}`;
    $('ghInsDesc').textContent = info.description || '';
    $('ghInsLink').href = info.htmlUrl;
    $('ghInsBadges').innerHTML = (info.detectedTypes || [])
      .map((t) => `<span class="badge badge-cyan">${escHtml(t)}</span>`)
      .join('');
    $('ghInsMktCmd').textContent = `${info.commands.claudeMarketplaceAdd}\n# Or clone locally:\n${info.commands.gitClone}`;
    $('ghInsReadme').textContent = info.readmePreview || '';

    // Installable SKILL.md list
    if (info.skillFiles && info.skillFiles.length > 0) {
      $('ghInsSkillsSection').classList.remove('hidden');
      $('ghInsSkillsList').innerHTML = info.skillFiles
        .map(
          (sf) => `
          <div class="skill-pick-row">
            <div class="skill-pick-info">
              <strong>${escHtml(sf.name)}</strong>
              <span>${escHtml(sf.path)}</span>
            </div>
            <button class="mini-btn install-skill-btn" data-name="${escHtml(sf.name)}" data-path="${escHtml(sf.path)}">Install Skill</button>
          </div>`
        )
        .join('');

      $('ghInsSkillsList').querySelectorAll('.install-skill-btn').forEach((btn) => {
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          btn.textContent = 'Installing…';
          try {
            const res = await fetch('/api/github/install-skill', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                owner: info.owner,
                repo: info.repo,
                branch: info.defaultBranch,
                skillPath: btn.dataset.path,
                skillName: btn.dataset.name,
                alsoClaude: $('ghAlsoClaudeCheck').checked,
                token: $('ghTokenInput').value.trim(),
              }),
            }).then((r) => r.json());
            if (res.error) throw new Error(res.error);
            state.enabledSkills.add(res.id);
            btn.textContent = '✓ Installed';
            toast(`Installed skill "${res.name}" into DeepSeek Lab${res.claudeSkillPath ? ' + Claude Code' : ''}!`);
            loadGithubLocal();
          } catch (e) {
            btn.disabled = false;
            btn.textContent = 'Retry';
            toast(`Install failed: ${e.message}`);
          }
        });
      });
    }

    // Claude Code Marketplace catalog (marketplace.json)
    if (info.marketplace && info.marketplace.plugins?.length > 0) {
      $('ghInsMarketSection').classList.remove('hidden');
      const mktName = info.marketplace.name || info.repo;
      $('ghInsMarketTitle').textContent = `Marketplace: ${mktName} (${info.marketplace.plugins.length} plugins)`;
      $('ghInsMarketList').innerHTML = info.marketplace.plugins
        .map((p) => {
          const cmd = `/plugin install ${p.name}@${mktName}`;
          return `
            <div class="skill-pick-row">
              <div class="skill-pick-info">
                <strong>${escHtml(p.name)}</strong>
                <span>${escHtml(p.description || p.source || '')}</span>
              </div>
              <button class="mini-btn copy-cmd-btn" data-cmd="${escHtml(cmd)}">Copy Install</button>
            </div>`;
        })
        .join('');

      $('ghInsMarketList').querySelectorAll('.copy-cmd-btn').forEach((btn) => {
        btn.addEventListener('click', async () => {
          await navigator.clipboard.writeText(btn.dataset.cmd);
          toast(`Copied: ${btn.dataset.cmd}`);
        });
      });
    }
  } catch (err) {
    $('ghInsMeta').textContent = `Inspect error: ${err.message}`;
  }
}

async function cloneInspectedRepo(targetMode) {
  if (!state.ghInspected) return;
  const { owner, repo } = state.ghInspected;
  const btn = targetMode === 'workspace' ? $('ghCloneWsBtn') : $('ghClonePluginBtn');
  btn.disabled = true;
  const prevText = btn.textContent;
  btn.textContent = 'Cloning…';
  try {
    const res = await fetch('/api/github/clone', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        owner,
        repo,
        targetMode,
        workspace: $('workspaceInput').value.trim(),
      }),
    }).then((r) => r.json());
    if (res.error) throw new Error(res.error);
    toast(res.alreadyExists ? `Already cloned at ${res.path}` : `Cloned ${owner}/${repo} to ${res.path}`);
    loadGithubLocal();
  } catch (err) {
    toast(`Clone failed: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = prevText;
  }
}

// ---------------------------------------------------------------------------
// Planning Room (Back-and-Forth Architect, Uploads & Approve -> Builder)
// ---------------------------------------------------------------------------
function getPlanProjectSlug() {
  const raw = ($('planProjectName')?.value || 'my-app').trim();
  return raw.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'my-app';
}

async function loadProjectUploads() {
  const proj = getPlanProjectSlug();
  try {
    const data = await fetch(`/api/uploads?project=${encodeURIComponent(proj)}`).then((r) => r.json());
    renderUploadsList(data.files || []);
  } catch (err) {
    console.error('loadProjectUploads:', err);
  }
}

function renderUploadsList(files) {
  const list = $('uploadsList');
  if (!list) return;
  $('uploadCountBadge').textContent = `${files.length} file${files.length === 1 ? '' : 's'}`;
  if (!files.length) {
    list.innerHTML = '<div class="empty-mini">No reference files uploaded for this project yet.</div>';
    return;
  }
  list.innerHTML = files
    .map((f) => {
      const ext = (f.relPath.split('.').pop() || 'FILE').toUpperCase().slice(0, 4);
      const preview = f.isImage
        ? `<img class="upload-thumb" src="${escHtml(f.rawUrl)}" alt="${escHtml(f.relPath)}" />`
        : `<div class="upload-icon">${escHtml(ext)}</div>`;
      return `
        <div class="upload-row">
          ${preview}
          <div class="upload-info">
            <strong title="${escHtml(f.relPath)}">${escHtml(f.relPath)}</strong>
            <span>${formatFileSize(f.bytes)}</span>
          </div>
          <button type="button" class="mini-btn del-upload-btn" data-file="${escHtml(f.relPath)}" title="Remove">✕</button>
        </div>`;
    })
    .join('');

  list.querySelectorAll('.del-upload-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const proj = getPlanProjectSlug();
      await fetch(`/api/uploads?project=${encodeURIComponent(proj)}&file=${encodeURIComponent(btn.dataset.file)}`, { method: 'DELETE' });
      loadProjectUploads();
    });
  });
}

function formatFileSize(bytes) {
  if (!bytes) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result || '');
      const idx = res.indexOf(',');
      resolve(idx >= 0 ? res.slice(idx + 1) : res);
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

async function uploadFileList(fileList) {
  const arr = Array.from(fileList || []);
  if (!arr.length) return;
  const proj = getPlanProjectSlug();
  toast(`Uploading ${arr.length} file(s) to "${proj}"…`);
  const payloadFiles = [];
  for (const f of arr) {
    if (f.size > 15 * 1024 * 1024) {
      toast(`Skipped ${f.name} (>15 MB single-file limit)`);
      continue;
    }
    const contentBase64 = await fileToBase64(f);
    payloadFiles.push({
      relPath: f.webkitRelativePath || f.name,
      contentBase64,
    });
  }
  if (!payloadFiles.length) return;
  const res = await fetch('/api/uploads', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ project: proj, files: payloadFiles }),
  }).then((r) => r.json());
  if (res.error) return toast(`Upload error: ${res.error}`);
  renderUploadsList(res.files || []);
  toast(`Uploaded ${res.saved} file(s) into "${proj}"!`);
}

let plannerHeroClone = null;

function appendPlannerBubble(role, text) {
  const stream = $('plannerStream');
  const hero = stream.querySelector('.hero-empty');
  if (hero) hero.remove();
  const el = document.createElement('div');
  el.className = role === 'user' ? 'msg msg-user' : 'msg msg-assistant';
  if (role === 'user') {
    el.innerHTML = `<div class="msg-role">YOU</div><div>${escHtml(text).replace(/\n/g, '<br>')}</div>`;
  } else {
    el.innerHTML = `
      <div class="msg-role">
        <span>PLANNING ARCHITECT</span>
        <span class="badge badge-cyan">${escHtml(state.plannerModel || state.activeModel)}</span>
      </div>
      <div class="msg-tools"></div>
      <div class="msg-content"></div>
    `;
  }
  stream.appendChild(el);
  stream.scrollTop = stream.scrollHeight;
  return el;
}

async function runPlannerTurn(promptText) {
  const model = $('plannerModelSelect')?.value || state.activeModel;
  if (!model) return toast('Select an Ollama model first.');
  if (state.plannerAbortController) return;

  appendPlannerBubble('user', promptText);
  const assistantEl = appendPlannerBubble('assistant', '');
  const contentEl = assistantEl.querySelector('.msg-content');

  let rawThink = '';
  let rawText = '';
  state.plannerAbortController = new AbortController();
  $('plannerSendBtn').disabled = true;
  $('plannerStopBtn').classList.remove('hidden');
  $('plannerStatusText').textContent = 'Planning Architect thinking…';

  try {
    await streamSse(
      '/api/planner/chat',
      {
        model,
        projectName: getPlanProjectSlug(),
        platform: $('planPlatformSelect').value,
        messages: state.plannerMessages,
        prompt: promptText,
        think: true,
      },
      {
        thinking_delta(d) {
          rawThink += d.delta;
          const card = ensureThinkCard(assistantEl, true);
          card.querySelector('.think-body').textContent = rawThink;
          card.querySelector('.think-count').textContent = `${rawThink.length} chars`;
          $('plannerStream').scrollTop = $('plannerStream').scrollHeight;
        },
        content_delta(d) {
          rawText += d.delta;
          contentEl.innerHTML = renderMarkdown(rawText);
          $('plannerStream').scrollTop = $('plannerStream').scrollHeight;
        },
        error(e) {
          toast(`Planner error: ${e.message}`);
        },
        done() {
          const pulse = assistantEl.querySelector('.pulse-dot');
          if (pulse) pulse.remove();
          state.plannerMessages.push({ role: 'user', content: promptText });
          if (rawText) {
            state.plannerMessages.push({ role: 'assistant', content: rawText });
            if (/approved build plan|## /i.test(rawText) || !$('approvedPlanNotes').value.trim()) {
              $('approvedPlanNotes').value = rawText;
            }
          }
          $('plannerStatusText').textContent = 'Plan updated — review & click Approve when ready';
        },
      },
      state.plannerAbortController.signal
    );
  } catch (err) {
    if (err.name !== 'AbortError') toast(`Planner error: ${err.message}`);
  } finally {
    state.plannerAbortController = null;
    $('plannerSendBtn').disabled = false;
    $('plannerStopBtn').classList.add('hidden');
  }
}

async function approvePlanAndLaunchBuilder() {
  const projectName = getPlanProjectSlug();
  const platform = $('planPlatformSelect').value;
  const planNotes = $('approvedPlanNotes').value.trim();

  if (!planNotes && !state.plannerMessages.length) {
    toast('Describe your build in the Planning Room or write notes in Approved Build Spec first.');
    return;
  }

  // Gather checked grants and apply them immediately to Permissions state!
  const grantedPlugins = [];
  document.querySelectorAll('.grant-check input[data-grant]').forEach((cb) => {
    if (cb.checked) {
      grantedPlugins.push(cb.dataset.grant);
      if (cb.dataset.grant === 'fs_list') grantedPlugins.push('fs_read');
    }
  });
  const uniqueGrants = [...new Set(grantedPlugins)];
  state.enabledPlugins = new Set(uniqueGrants);
  if ($('planNoShutdownCheck')?.checked) {
    state.maxSteps = 0;
    state.commandTimeoutMs = 0;
    state.claudePermissionMode = 'bypassPermissions';
  }
  renderPlugins();
  syncPermsDrawerFromState();
  savePermissions();

  const btn = $('approveAndBuildBtn');
  btn.disabled = true;
  btn.textContent = 'Preparing workspace & launching…';

  try {
    const res = await fetch('/api/planner/approve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspace: $('workspaceInput').value.trim(),
        projectName,
        platform,
        planNotes,
        transcript: state.plannerMessages,
        grantedPlugins: uniqueGrants,
        grantedSkills: [...state.enabledSkills],
      }),
    }).then((r) => r.json());

    if (res.error) throw new Error(res.error);

    toast(`Plan saved to ${projectName}/PROJECT_NOTES.md (${res.copiedInputs.length} input files copied). Launching Builder!`);
    resetSession();
    switchTab('lab');
    runHarnessPrompt(res.builderPrompt);
  } catch (err) {
    toast(`Launch failed: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = '🚀 Approve Plan, Grant Tools & Build';
  }
}

// ---------------------------------------------------------------------------
// Artifact Room (Built Projects Browser, Live Preview & 3-Mode Zip Download)
// ---------------------------------------------------------------------------
async function loadArtifacts() {
  const grid = $('artifactsGrid');
  if (!grid) return;
  try {
    const ws = $('workspaceInput')?.value?.trim() || '';
    const q = ws ? `?workspace=${encodeURIComponent(ws)}` : '';
    const data = await fetch(`/api/artifacts${q}`).then((r) => r.json());
    const projects = data.projects || [];
    if (!projects.length) {
      grid.innerHTML = '<div class="empty-mini">No built projects in your workspace yet. Plan &amp; build one in the Planning Room!</div>';
      return;
    }

    grid.innerHTML = projects
      .map(
        (p) => `
        <div class="artifact-card ${state.selectedArtifact?.name === p.name ? 'active' : ''}" data-art="${escHtml(p.name)}">
          <div class="cat-top">
            <div class="artifact-card-title">${escHtml(p.name)}</div>
            <span class="badge ${p.hasManifest || p.hasAndroidDir ? 'badge-emerald' : 'badge-cyan'}">${escHtml(p.platformTag)}</span>
          </div>
          <div class="model-meta">
            <span>${p.fileCount} files</span>
            <span>· ${formatFileSize(p.totalBytes)}</span>
            <span>· ${p.notesFiles.length} note(s)</span>
          </div>
          <div class="mono muted" style="font-size:10.5px;">Updated ${escHtml(p.updatedAt.slice(0, 16).replace('T', ' '))}</div>
        </div>`
      )
      .join('');

    grid.querySelectorAll('.artifact-card').forEach((card) => {
      card.addEventListener('click', () => {
        const proj = projects.find((x) => x.name === card.dataset.art);
        if (proj) selectArtifact(proj);
      });
    });

    // Re-select active artifact if refreshed
    if (state.selectedArtifact) {
      const updated = projects.find((x) => x.name === state.selectedArtifact.name);
      if (updated) selectArtifact(updated);
    }
  } catch (err) {
    grid.innerHTML = `<div class="notice-bar">Could not load artifacts: ${escHtml(err.message)}</div>`;
  }
}

function selectArtifact(proj) {
  state.selectedArtifact = proj;
  document.querySelectorAll('.artifact-card').forEach((c) => {
    c.classList.toggle('active', c.dataset.art === proj.name);
  });
  $('artifactDetailEmpty').classList.add('hidden');
  $('artifactDetailBox').classList.remove('hidden');
  $('artFileViewer').classList.add('hidden');
  $('artNotesEditorBox').classList.add('hidden');

  $('artTitle').textContent = proj.name;
  $('artMeta').textContent = `${proj.fileCount} files · ${formatFileSize(proj.totalBytes)} · ${proj.path}`;
  $('artPlatformBadge').textContent = proj.platformTag;

  const ws = encodeURIComponent($('workspaceInput')?.value?.trim() || '');
  const pEnc = encodeURIComponent(proj.name);
  $('dlFullBtn').href = `/api/artifacts/download?workspace=${ws}&project=${pEnc}&mode=full`;
  $('dlProjectBtn').href = `/api/artifacts/download?workspace=${ws}&project=${pEnc}&mode=project`;
  $('dlNotesBtn').href = `/api/artifacts/download?workspace=${ws}&project=${pEnc}&mode=notes`;

  if (proj.apkDownloadUrl) {
    $('dlApkBtn').classList.remove('hidden');
    $('dlApkBtn').href = `${proj.apkDownloadUrl}&workspace=${ws}`;
    $('dlApkBtn').textContent = `⬇ Download .apk (${formatFileSize(proj.apkBytes)})`;
    $('copyApkLanBtn').classList.remove('hidden');
    $('copyApkLanBtn').dataset.url = proj.lanApkUrl || proj.apkDownloadUrl;
  } else {
    $('dlApkBtn').classList.add('hidden');
    $('copyApkLanBtn').classList.add('hidden');
  }
  $('apkBuildLogBox').classList.add('hidden');
  refreshConnectedPhones();

  if (proj.previewUrl) {
    $('artPreviewBar').classList.remove('hidden');
    $('artOpenPreviewBtn').href = `${proj.previewUrl}?workspace=${ws}`;
    $('artLanUrl').textContent = proj.lanPreviewUrl || proj.previewUrl;
  } else {
    $('artPreviewBar').classList.add('hidden');
  }

  $('artFilesList').innerHTML = (proj.files || [])
    .map(
      (f) => `
      <div class="skill-pick-row">
        <div class="skill-pick-info">
          <strong>${escHtml(f.relPath)}</strong>
          <span>${formatFileSize(f.bytes)}</span>
        </div>
        <button class="mini-btn view-art-file-btn" data-file="${escHtml(f.relPath)}">View</button>
      </div>`
    )
    .join('');

  $('artFilesList').querySelectorAll('.view-art-file-btn').forEach((btn) => {
    btn.addEventListener('click', () => viewArtifactFile(proj.name, btn.dataset.file));
  });
}

async function viewArtifactFile(projectName, relFile) {
  const ws = encodeURIComponent($('workspaceInput')?.value?.trim() || '');
  const data = await fetch(`/api/artifacts/file?workspace=${ws}&project=${encodeURIComponent(projectName)}&file=${encodeURIComponent(relFile)}`).then((r) => r.json());
  if (data.error) return toast(data.error);
  $('artNotesEditorBox').classList.add('hidden');
  $('artFileViewer').classList.remove('hidden');
  $('artViewerTitle').textContent = `${projectName}/${relFile}`;
  $('artViewerPre').textContent = data.content || '';
}

async function buildSelectedArtifactApk() {
  if (!state.selectedArtifact) return;
  const proj = state.selectedArtifact.name;
  const btn = $('buildApkBtn');
  btn.disabled = true;
  btn.textContent = 'Building Android .apk…';
  $('apkBuildLogBox').classList.remove('hidden');
  $('apkBuildLogPre').textContent = `Starting native Android APK build for "${proj}"…\n`;

  try {
    await streamSse(
      '/api/android/build-apk',
      {
        workspace: $('workspaceInput')?.value?.trim() || '',
        project: proj,
      },
      {
        apk_log(d) {
          const pre = $('apkBuildLogPre');
          pre.textContent += `[${d.step || 'apk'}] ${d.message}\n`;
          pre.scrollTop = pre.scrollHeight;
        },
        apk_done(d) {
          const pre = $('apkBuildLogPre');
          pre.textContent += `✓ SIGNED APK READY: ${d.apkFile} (${formatFileSize(d.bytes)}) · pkg ${d.packageName}\n`;
          pre.scrollTop = pre.scrollHeight;
          toast(`Built signed Android APK: ${d.apkFile}!`);
          loadArtifacts();
        },
        error(e) {
          const pre = $('apkBuildLogPre');
          pre.textContent += `✗ ERROR: ${e.message}\n`;
          toast(`APK build failed: ${e.message}`);
        },
      }
    );
  } catch (err) {
    toast(`APK build error: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = '🤖 Build Native Android (.apk)';
  }
}

async function refreshConnectedPhones() {
  const list = $('connectedPhonesList');
  if (!list) return;
  try {
    const data = await fetch('/api/android/status').then((r) => r.json());
    const devices = data.devices || [];
    if (!devices.length) {
      list.innerHTML =
        '<div class="empty-mini">No USB phone detected right now. Plug in either Android phone with USB Debugging ON and click <strong>Scan Phones</strong> — or tap the Wi-Fi .apk link on your phone!</div>';
      return;
    }
    const hasApk = Boolean(state.selectedArtifact?.apkDownloadUrl);
    list.innerHTML =
      devices
        .map(
          (d) => `
          <div class="skill-pick-row">
            <div class="skill-pick-info">
              <strong>📱 ${escHtml(d.model)} (${escHtml(d.serial)})</strong>
              <span>Status: ${escHtml(d.state)}${d.state === 'unauthorized' ? ' — Tap "Allow USB Debugging" on your phone screen!' : ''}</span>
            </div>
            <button class="mini-btn install-phone-btn" data-serial="${escHtml(d.serial)}" ${d.state === 'device' && hasApk ? '' : 'disabled'}>
              ${hasApk ? 'Install & Launch' : 'Build APK First'}
            </button>
          </div>`
        )
        .join('') +
      (devices.filter((d) => d.state === 'device').length > 1 && hasApk
        ? `<button class="btn btn-secondary install-all-phones-btn" style="margin-top:6px;justify-content:center;">📱 Install &amp; Launch on ALL ${devices.filter((d) => d.state === 'device').length} Phones</button>`
        : '');

    list.querySelectorAll('.install-phone-btn').forEach((b) => {
      b.addEventListener('click', () => installApkOnPhone(b.dataset.serial, b));
    });
    const allBtn = list.querySelector('.install-all-phones-btn');
    if (allBtn) allBtn.addEventListener('click', () => installApkOnPhone('all', allBtn));
  } catch (err) {
    list.innerHTML = `<div class="empty-mini">Phone scan error: ${escHtml(err.message)}</div>`;
  }
}

async function installApkOnPhone(serial, btn) {
  if (!state.selectedArtifact) return;
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Installing…';
  try {
    const res = await fetch('/api/android/install-usb', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspace: $('workspaceInput')?.value?.trim() || '',
        project: state.selectedArtifact.name,
        serial,
      }),
    }).then((r) => r.json());
    if (res.error) throw new Error(res.error);
    toast(`Installed & launched on ${res.installedCount} Android phone(s)!`);
  } catch (err) {
    toast(`USB install error: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
}

// ---------------------------------------------------------------------------
// Navigation & Event Wiring
// ---------------------------------------------------------------------------
function switchTab(tabName) {
  document.querySelectorAll('.nav-tab').forEach((t) => {
    const on = t.dataset.tab === tabName;
    t.classList.toggle('active', on);
    t.setAttribute('aria-selected', String(on));
  });
  document.querySelectorAll('.view').forEach((v) => {
    v.classList.toggle('active', v.id === `view-${tabName}`);
  });
  if (tabName === 'artifacts') loadArtifacts();
  if (tabName === 'planner') loadProjectUploads();
}

let heroEmptyClone = null;

function bindStarterCards() {
  document.querySelectorAll('.starter-card').forEach((card) => {
    card.addEventListener('click', () => {
      const prompt = card.dataset.prompt;
      $('promptInput').value = prompt;
      runHarnessPrompt(prompt);
    });
  });
}

function init() {
  heroEmptyClone = $('heroEmpty').cloneNode(true);
  plannerHeroClone = $('plannerHero').cloneNode(true);
  $('sysPromptInput').value = DEFAULT_SYSTEM_PROMPT;

  document.querySelectorAll('.nav-tab').forEach((tab) => {
    tab.addEventListener('click', () => switchTab(tab.dataset.tab));
  });

  document.querySelectorAll('.xray-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.xray-tab').forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      const isWire = tab.dataset.xray === 'wire';
      $('xrayWirePanel').classList.toggle('hidden', !isWire);
      $('xrayTracePanel').classList.toggle('hidden', isWire);
    });
  });

  $('activeModelSelect').addEventListener('change', (e) => {
    state.activeModel = e.target.value;
    saveModelChoice();
    renderInstalledModels();
  });

  $('claudeModelSelect').addEventListener('change', async (e) => {
    state.claudeModel = e.target.value;
    saveModelChoice();
    $('bridgeTargetModel').textContent = state.claudeModel;
    await refreshSnippets();
  });

  $('claudePermSelect').addEventListener('change', (e) => {
    state.claudePermissionMode = e.target.value;
    syncPermsDrawerFromState();
    savePermissions();
    toast(`Claude Code permission mode: ${state.claudePermissionMode}`);
  });

  $('openPermsDrawerBtn').addEventListener('click', openPermsDrawer);
  $('plannerOpenPermsBtn').addEventListener('click', openPermsDrawer);
  $('closePermsDrawerBtn').addEventListener('click', closePermsDrawer);
  $('donePermsDrawerBtn').addEventListener('click', closePermsDrawer);
  $('permsBackdrop').addEventListener('click', closePermsDrawer);

  // Planning Room events
  $('planProjectName').addEventListener('change', loadProjectUploads);
  $('planPlatformSelect').addEventListener('change', (e) => {
    const labels = { 'pc-android': 'PC + Android', android: 'Android Mobile', pc: 'PC Desktop' };
    $('platformReadyBadge').textContent = labels[e.target.value] || 'PC + Android';
  });
  $('plannerModelSelect').addEventListener('change', (e) => {
    state.plannerModel = e.target.value;
    saveModelChoice();
  });

  $('fileUploadInput').addEventListener('change', (e) => {
    uploadFileList(e.target.files);
    e.target.value = '';
  });
  $('folderUploadInput').addEventListener('change', (e) => {
    uploadFileList(e.target.files);
    e.target.value = '';
  });

  const dz = $('uploadDropzone');
  dz.addEventListener('dragover', (e) => {
    e.preventDefault();
    dz.classList.add('dragover');
  });
  dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
  dz.addEventListener('drop', (e) => {
    e.preventDefault();
    dz.classList.remove('dragover');
    if (e.dataTransfer?.files?.length) uploadFileList(e.dataTransfer.files);
  });

  $('quickNoteBtn').addEventListener('click', () => $('quickNoteDrawer').classList.toggle('hidden'));
  $('cancelQuickNoteBtn').addEventListener('click', () => $('quickNoteDrawer').classList.add('hidden'));
  $('saveQuickNoteBtn').addEventListener('click', async () => {
    const name = ($('quickNoteName').value.trim() || 'note.md').replace(/[^a-zA-Z0-9._-]/g, '-');
    const text = $('quickNoteBody').value;
    if (!text.trim()) return toast('Write or paste a note first.');
    const proj = getPlanProjectSlug();
    await fetch('/api/uploads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: proj, files: [{ relPath: name, text }] }),
    });
    $('quickNoteBody').value = '';
    $('quickNoteDrawer').classList.add('hidden');
    loadProjectUploads();
    toast(`Saved note "${name}" to project uploads!`);
  });

  $('plannerForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = $('plannerPromptInput').value.trim();
    if (!text) return;
    $('plannerPromptInput').value = '';
    runPlannerTurn(text);
  });
  $('plannerPromptInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      $('plannerForm').requestSubmit();
    }
  });
  $('plannerStopBtn').addEventListener('click', () => state.plannerAbortController?.abort());
  $('plannerAskPlanBtn').addEventListener('click', () => {
    runPlannerTurn('Please write the final "## Approved Build Plan" now, summarizing the exact features, PC/Android compatibility, files to create, permissions/tools needed, and verification steps.');
  });
  $('plannerClearBtn').addEventListener('click', () => {
    state.plannerMessages = [];
    $('plannerStream').innerHTML = '';
    $('plannerStream').appendChild(plannerHeroClone.cloneNode(true));
    document.querySelectorAll('.plan-starter').forEach((c) => c.addEventListener('click', () => runPlannerTurn(c.dataset.prompt)));
    $('plannerStatusText').textContent = 'Planning chat cleared';
  });
  document.querySelectorAll('.plan-starter').forEach((c) => {
    c.addEventListener('click', () => runPlannerTurn(c.dataset.prompt));
  });
  $('copyLastPlanBtn').addEventListener('click', () => {
    const last = [...state.plannerMessages].reverse().find((m) => m.role === 'assistant');
    if (last) {
      $('approvedPlanNotes').value = last.content;
      toast('Copied latest Planning Architect reply into Approved Spec');
    } else {
      toast('No planner reply yet.');
    }
  });
  $('approveAndBuildBtn').addEventListener('click', approvePlanAndLaunchBuilder);

  // Artifact Room events
  $('refreshArtifactsBtn').addEventListener('click', loadArtifacts);
  $('buildApkBtn').addEventListener('click', buildSelectedArtifactApk);
  $('refreshPhonesBtn').addEventListener('click', () => {
    refreshConnectedPhones();
    toast('Scanning USB for connected Android phones…');
  });
  $('copyApkLanBtn').addEventListener('click', async () => {
    const url = $('copyApkLanBtn').dataset.url;
    if (url) {
      await navigator.clipboard.writeText(url);
      toast('Copied Phone Wi-Fi .apk download link!');
    }
  });
  $('artCloseViewerBtn').addEventListener('click', () => $('artFileViewer').classList.add('hidden'));
  $('artCopyLanBtn').addEventListener('click', async () => {
    const url = $('artLanUrl').textContent;
    if (url) {
      await navigator.clipboard.writeText(url);
      toast('Copied Android Wi-Fi preview link!');
    }
  });
  $('artEditNotesBtn').addEventListener('click', async () => {
    if (!state.selectedArtifact) return;
    $('artFileViewer').classList.add('hidden');
    $('artNotesEditorBox').classList.remove('hidden');
    const ws = encodeURIComponent($('workspaceInput')?.value?.trim() || '');
    const data = await fetch(`/api/artifacts/file?workspace=${ws}&project=${encodeURIComponent(state.selectedArtifact.name)}&file=PROJECT_NOTES.md`).then((r) => r.json());
    $('artNotesTextarea').value = data.content || `# Project Notes — ${state.selectedArtifact.name}\n\n`;
  });
  $('artCancelNotesBtn').addEventListener('click', () => $('artNotesEditorBox').classList.add('hidden'));
  $('artSaveNotesBtn').addEventListener('click', async () => {
    if (!state.selectedArtifact) return;
    const res = await fetch('/api/artifacts/save-notes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspace: $('workspaceInput')?.value?.trim() || '',
        project: state.selectedArtifact.name,
        content: $('artNotesTextarea').value,
      }),
    }).then((r) => r.json());
    if (res.error) return toast(`Save failed: ${res.error}`);
    $('artNotesEditorBox').classList.add('hidden');
    toast('Saved PROJECT_NOTES.md!');
    loadArtifacts();
  });

  ['permRead', 'permWrite', 'permShell', 'permOllama', 'permClaude', 'permOutside', 'permMaxStepsSelect', 'permTimeoutSelect', 'permClaudeModeSelect', 'permCustomRules'].forEach((id) => {
    $(id).addEventListener('change', applyPermsFromDrawer);
  });
  $('permCustomRules').addEventListener('input', applyPermsFromDrawer);

  document.querySelectorAll('.perm-preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => applyPermPreset(btn.dataset.permPreset));
  });

  $('stopClaudeBtn').addEventListener('click', () => {
    state.claudeAbortController?.abort();
  });

  $('claudePathInput').addEventListener('change', (e) => {
    state.claudePath = e.target.value.trim();
    loadStatus();
  });

  $('tempInput').addEventListener('input', (e) => {
    $('tempVal').textContent = e.target.value;
  });

  $('toggleSysPromptBtn').addEventListener('click', () => {
    $('sysPromptDrawer').classList.toggle('hidden');
  });

  $('resetSysPromptBtn').addEventListener('click', () => {
    $('sysPromptInput').value = DEFAULT_SYSTEM_PROMPT;
  });

  $('chatForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = $('promptInput').value.trim();
    if (!text) return;
    $('promptInput').value = '';
    runHarnessPrompt(text);
  });

  $('promptInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      $('chatForm').requestSubmit();
    }
  });

  $('stopRunBtn').addEventListener('click', () => {
    state.abortController?.abort();
  });

  $('newSessionBtn').addEventListener('click', resetSession);

  $('forkSessionBtn').addEventListener('click', () => {
    state.sessionId = null;
    $('sessionBadge').textContent = 'Session: forked (unsaved)';
    toast('Forked trajectory — next turn starts a new JSONL branch');
  });

  $('refreshStatusBtn').addEventListener('click', () => {
    loadStatus();
    toast('Refreshed Ollama & CLI status');
  });

  $('refreshBrainsBtn').addEventListener('click', loadStatus);
  $('closeModelShowBtn').addEventListener('click', () => $('modelShowBox').classList.add('hidden'));

  $('pullForm').addEventListener('submit', (e) => {
    e.preventDefault();
    pullOllamaModel($('pullModelInput').value);
  });

  document.querySelectorAll('.pull-preset').forEach((btn) => {
    btn.addEventListener('click', () => pullOllamaModel(btn.dataset.model));
  });

  $('testAnthropicBtn').addEventListener('click', testAnthropicBridge);
  $('refreshSnippetsBtn').addEventListener('click', async () => {
    await refreshSnippets();
    toast('Updated CLI & DSH snippets');
  });

  $('claudeRunForm').addEventListener('submit', (e) => {
    e.preventDefault();
    runClaudeLive($('claudePromptInput').value);
  });

  $('openGithubHubBtn').addEventListener('click', () => switchTab('github'));
  $('refreshGithubLocalBtn').addEventListener('click', () => {
    loadGithubLocal();
    toast('Refreshed local plugins & skills');
  });

  document.querySelectorAll('#ghPresetChips .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      document.querySelectorAll('#ghPresetChips .chip').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      state.ghPreset = chip.dataset.preset;
      searchGithubRepos($('ghSearchInput').value.trim());
    });
  });

  $('ghSearchForm').addEventListener('submit', (e) => {
    e.preventDefault();
    searchGithubRepos($('ghSearchInput').value.trim());
  });

  $('ghClonePluginBtn').addEventListener('click', () => cloneInspectedRepo('plugins'));
  $('ghCloneWsBtn').addEventListener('click', () => cloneInspectedRepo('workspace'));

  document.querySelectorAll('.copy-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const target = $(btn.dataset.copy);
      await navigator.clipboard.writeText(target.textContent);
      toast('Copied to clipboard');
    });
  });

  loadSavedPermissions();
  syncPermsDrawerFromState();
  bindStarterCards();
  loadStatus();
  loadSessions();
  loadGithubLocal();
  loadProjectUploads();
  loadArtifacts();
}

init();
