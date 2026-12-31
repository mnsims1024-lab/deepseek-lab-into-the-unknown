import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const SESSIONS_DIR = path.join(__dirname, 'sessions');
const INSTALLED_SKILLS_DIR = path.join(__dirname, 'installed-skills');
const INSTALLED_PLUGINS_DIR = path.join(__dirname, 'installed-plugins');
const UPLOADS_DIR = path.join(__dirname, 'uploads');
const PORT = Number(process.env.PORT || 3085);
const HOST = process.env.HOST || '0.0.0.0';
const OLLAMA_BASE = (process.env.OLLAMA_HOST || 'http://127.0.0.1:11434').replace(/\/$/, '');

const DEFAULT_WORKSPACE = (() => {
  const dshWs = path.join(os.homedir(), 'OneDrive', 'Documents', 'deepseek-harness', 'default-workspace');
  if (fs.existsSync(dshWs)) return dshWs;
  return __dirname;
})();

fs.mkdirSync(SESSIONS_DIR, { recursive: true });
fs.mkdirSync(PUBLIC_DIR, { recursive: true });
fs.mkdirSync(INSTALLED_SKILLS_DIR, { recursive: true });
fs.mkdirSync(INSTALLED_PLUGINS_DIR, { recursive: true });
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

function getLanIpv4() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal && !net.address.startsWith('169.254.')) {
        return net.address;
      }
    }
  }
  return '127.0.0.1';
}

// ---------------------------------------------------------------------------
// Environment Discovery (Ollama, Claude Code, DeepSeek Harness)
// ---------------------------------------------------------------------------
function findExecutable(candidates) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

function whereExe(name) {
  try {
    const out = execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', [name], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    });
    const first = out.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    return first || null;
  } catch {
    return null;
  }
}

function detectClaudeBinary(customPath) {
  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const found = findExecutable([
    customPath,
    whereExe('claude'),
    path.join(home, '.local', 'bin', 'claude.exe'),
    path.join(home, '.local', 'bin', 'New folder', 'claude.exe'),
    path.join(home, '.claude', 'local', 'claude.exe'),
    path.join(appData, 'npm', 'claude.cmd'),
    path.join(localAppData, 'Programs', 'claude', 'claude.exe'),
  ]);
  return found;
}

function detectDshBinary() {
  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  return findExecutable([
    whereExe('dsh'),
    path.join(appData, 'npm', 'dsh.cmd'),
    path.join(home, '.local', 'bin', 'dsh.exe'),
  ]);
}

function detectOllamaBinary() {
  const home = os.homedir();
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  return findExecutable([
    whereExe('ollama'),
    path.join(localAppData, 'Programs', 'Ollama', 'ollama.exe'),
  ]);
}

function detectAndroidEnv() {
  const home = os.homedir();
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const sdkDir = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    path.join(localAppData, 'Android', 'Sdk'),
  ].find((d) => d && fs.existsSync(d)) || null;

  let javaHome = process.env.JAVA_HOME && fs.existsSync(process.env.JAVA_HOME) ? process.env.JAVA_HOME : null;
  if (!javaHome) {
    for (const base of ['C:\\Program Files\\Eclipse Adoptium', 'C:\\Program Files\\Java', 'C:\\Program Files\\Microsoft']) {
      if (fs.existsSync(base)) {
        const match = fs.readdirSync(base).find((n) => /^jdk-/i.test(n));
        if (match) {
          javaHome = path.join(base, match);
          break;
        }
      }
    }
  }

  let buildToolsDir = null;
  let buildToolsVersion = null;
  let platformJar = null;
  let platformApi = null;
  let adbBin = null;

  if (sdkDir) {
    const btRoot = path.join(sdkDir, 'build-tools');
    if (fs.existsSync(btRoot)) {
      const vers = fs
        .readdirSync(btRoot)
        .filter((v) => fs.existsSync(path.join(btRoot, v, 'aapt2.exe')))
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      if (vers.length) {
        buildToolsVersion = vers[0];
        buildToolsDir = path.join(btRoot, vers[0]);
      }
    }
    const platRoot = path.join(sdkDir, 'platforms');
    if (fs.existsSync(platRoot)) {
      const plats = fs
        .readdirSync(platRoot)
        .filter((p) => /^android-\d+$/.test(p) && fs.existsSync(path.join(platRoot, p, 'android.jar')))
        .sort((a, b) => parseInt(b.slice(8), 10) - parseInt(a.slice(8), 10));
      if (plats.length) {
        // Prefer android-35 if available, else newest
        const pick = plats.includes('android-35') ? 'android-35' : plats[0];
        platformApi = parseInt(pick.slice(8), 10);
        platformJar = path.join(platRoot, pick, 'android.jar');
      }
    }
    const candAdb = path.join(sdkDir, 'platform-tools', 'adb.exe');
    if (fs.existsSync(candAdb)) adbBin = candAdb;
  }

  const androidCli = findExecutable([
    whereExe('android'),
    path.join(home, 'AppData', 'AndroidCLI', 'android.exe'),
  ]);

  const apkReady = Boolean(
    sdkDir &&
      javaHome &&
      buildToolsDir &&
      platformJar &&
      fs.existsSync(path.join(javaHome, 'bin', 'javac.exe')) &&
      fs.existsSync(path.join(buildToolsDir, 'aapt2.exe')) &&
      fs.existsSync(path.join(buildToolsDir, 'd8.bat')) &&
      fs.existsSync(path.join(buildToolsDir, 'zipalign.exe')) &&
      fs.existsSync(path.join(buildToolsDir, 'apksigner.bat'))
  );

  return {
    sdkDir,
    javaHome,
    buildToolsDir,
    buildToolsVersion,
    platformJar,
    platformApi,
    adbBin,
    androidCli,
    apkReady,
  };
}

function buildAugmentedEnv(extra = {}) {
  const and = detectAndroidEnv();
  const pathParts = [];
  if (and.sdkDir) pathParts.push(path.join(and.sdkDir, 'platform-tools'));
  if (and.buildToolsDir) pathParts.push(and.buildToolsDir);
  if (and.androidCli) pathParts.push(path.dirname(and.androidCli));
  if (and.javaHome) pathParts.push(path.join(and.javaHome, 'bin'));
  const mergedPath = [...pathParts, process.env.PATH || ''].filter(Boolean).join(path.delimiter);
  return {
    ...process.env,
    ...(and.sdkDir ? { ANDROID_HOME: and.sdkDir, ANDROID_SDK_ROOT: and.sdkDir } : {}),
    ...(and.javaHome ? { JAVA_HOME: and.javaHome } : {}),
    PATH: mergedPath,
    ...extra,
  };
}

function listConnectedAndroidDevices() {
  const and = detectAndroidEnv();
  if (!and.adbBin) return [];
  try {
    const out = execFileSync(and.adbBin, ['devices', '-l'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    });
    return out
      .split(/\r?\n/)
      .slice(1)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('*'))
      .map((line) => {
        const parts = line.split(/\s+/);
        const serial = parts[0];
        const state = parts[1] || 'unknown';
        const modelMatch = line.match(/model:([^\s]+)/);
        const deviceMatch = line.match(/device:([^\s]+)/);
        return {
          serial,
          state,
          model: modelMatch ? modelMatch[1].replace(/_/g, ' ') : deviceMatch ? deviceMatch[1] : serial,
        };
      });
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Append-Only Session Trajectory Store (JSONL — DeepSeek Harness style)
// ---------------------------------------------------------------------------
function sessionFile(sessionId) {
  const safe = String(sessionId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  return path.join(SESSIONS_DIR, `${safe}.jsonl`);
}

function appendEvent(sessionId, event) {
  const record = {
    seq: Date.now(),
    ts: new Date().toISOString(),
    ...event,
  };
  fs.appendFileSync(sessionFile(sessionId), JSON.stringify(record) + '\n', 'utf8');
  return record;
}

function readSessionEvents(sessionId) {
  const file = sessionFile(sessionId);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function listSessions() {
  if (!fs.existsSync(SESSIONS_DIR)) return [];
  const files = fs.readdirSync(SESSIONS_DIR).filter((f) => f.endsWith('.jsonl'));
  const sessions = files.map((file) => {
    const id = file.replace(/\.jsonl$/, '');
    const full = path.join(SESSIONS_DIR, file);
    const stat = fs.statSync(full);
    const events = readSessionEvents(id);
    const firstUser = events.find((e) => e.type === 'user_message');
    const lastModel = [...events].reverse().find((e) => e.model)?.model || '';
    const turns = events.filter((e) => e.type === 'user_message').length;
    const toolCalls = events.filter((e) => e.type === 'tool_call').length;
    return {
      id,
      title: firstUser ? String(firstUser.content).slice(0, 72) : 'Untitled Lab Session',
      model: lastModel,
      turns,
      toolCalls,
      eventsCount: events.length,
      updatedAt: stat.mtime.toISOString(),
    };
  });
  return sessions.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
}

// ---------------------------------------------------------------------------
// Harness Plugins / Tools (Modular "Everything is a Plugin" Architecture)
// ---------------------------------------------------------------------------
const HARNESS_PLUGINS = {
  fs_list: {
    id: 'fs_list',
    name: 'Workspace Directory List',
    category: 'filesystem',
    description: 'Inspect files and folders inside the active workspace directory.',
    schema: {
      type: 'function',
      function: {
        name: 'fs_list',
        description: 'List files and directories inside a path relative to the workspace root.',
        parameters: {
          type: 'object',
          properties: {
            relPath: { type: 'string', description: 'Relative subdirectory path (default ".")' },
          },
        },
      },
    },
    async execute(args, ctx) {
      const target = safeWorkspacePath(ctx.workspace, args?.relPath || '.', ctx.allowOutsideWorkspace);
      if (!fs.existsSync(target)) return { error: `Path not found: ${target}` };
      const entries = fs.readdirSync(target, { withFileTypes: true }).slice(0, 200);
      return {
        path: target,
        entries: entries.map((e) => ({
          name: e.name,
          type: e.isDirectory() ? 'dir' : 'file',
        })),
      };
    },
  },

  fs_read: {
    id: 'fs_read',
    name: 'Workspace File Reader',
    category: 'filesystem',
    description: 'Read text file contents from the active workspace (up to 16 KB).',
    schema: {
      type: 'function',
      function: {
        name: 'fs_read',
        description: 'Read a text file inside the active workspace.',
        parameters: {
          type: 'object',
          properties: {
            relPath: { type: 'string', description: 'Relative path to the file to read.' },
          },
          required: ['relPath'],
        },
      },
    },
    async execute(args, ctx) {
      const target = safeWorkspacePath(ctx.workspace, args?.relPath || '', ctx.allowOutsideWorkspace);
      if (!fs.existsSync(target)) return { error: `File not found: ${target}` };
      const raw = fs.readFileSync(target, 'utf8');
      const truncated = raw.length > 100000;
      return {
        path: target,
        content: truncated ? raw.slice(0, 100000) + '\n...[truncated at 100KB]' : raw,
        bytes: Buffer.byteLength(raw, 'utf8'),
      };
    },
  },

  fs_write: {
    id: 'fs_write',
    name: 'Workspace File Writer',
    category: 'filesystem',
    description: 'Create or update files inside the active workspace.',
    schema: {
      type: 'function',
      function: {
        name: 'fs_write',
        description: 'Write content to a file inside the active workspace.',
        parameters: {
          type: 'object',
          properties: {
            relPath: { type: 'string', description: 'Relative file path to create or overwrite.' },
            content: { type: 'string', description: 'Full text content to write.' },
          },
          required: ['relPath', 'content'],
        },
      },
    },
    async execute(args, ctx) {
      const target = safeWorkspacePath(ctx.workspace, args?.relPath || '', ctx.allowOutsideWorkspace);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, String(args?.content ?? ''), 'utf8');
      return { ok: true, path: target, bytes: Buffer.byteLength(String(args?.content ?? ''), 'utf8') };
    },
  },

  ollama_inspect: {
    id: 'ollama_inspect',
    name: 'Ollama Brain Inspector',
    category: 'runtime',
    description: 'Query local Ollama for installed models and currently loaded VRAM brains.',
    schema: {
      type: 'function',
      function: {
        name: 'ollama_inspect',
        description: 'Inspect local Ollama models, running VRAM models, and version.',
        parameters: {
          type: 'object',
          properties: {},
        },
      },
    },
    async execute() {
      const [tagsRes, psRes] = await Promise.all([
        fetch(`${OLLAMA_BASE}/api/tags`).then((r) => r.json()).catch(() => ({ models: [] })),
        fetch(`${OLLAMA_BASE}/api/ps`).then((r) => r.json()).catch(() => ({ models: [] })),
      ]);
      return {
        ollamaUrl: OLLAMA_BASE,
        installed: (tagsRes.models || []).map((m) => ({
          name: m.name,
          sizeGB: m.size ? +(m.size / 1e9).toFixed(2) : 0,
          family: m.details?.family || '',
          params: m.details?.parameter_size || '',
        })),
        running: (psRes.models || []).map((m) => ({ name: m.name, sizeVramGB: m.size_vram ? +(m.size_vram / 1e9).toFixed(2) : 0 })),
      };
    },
  },

  shell_exec: {
    id: 'shell_exec',
    name: 'Workspace Shell Runner',
    category: 'execution',
    description: 'Run a short shell command inside the workspace and capture stdout/stderr.',
    schema: {
      type: 'function',
      function: {
        name: 'shell_exec',
        description: 'Execute a shell command inside the active workspace directory (15s timeout).',
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string', description: 'Shell command to run.' },
          },
          required: ['command'],
        },
      },
    },
    async execute(args, ctx) {
      const cmd = String(args?.command || '').trim();
      if (!cmd) return { error: 'Empty command' };
      const timeoutMs = Number(ctx.commandTimeoutMs ?? 120000);
      return new Promise((resolve) => {
        const isWin = process.platform === 'win32';
        const child = spawn(
          isWin ? 'powershell.exe' : 'sh',
          isWin ? ['-NoProfile', '-NonInteractive', '-Command', cmd] : ['-c', cmd],
          {
            cwd: ctx.workspace,
            env: buildAugmentedEnv(),
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
          }
        );
        let stdout = '';
        let stderr = '';
        const timer =
          timeoutMs > 0
            ? setTimeout(() => {
                child.kill();
                resolve({
                  error: `Command timed out after ${Math.round(timeoutMs / 1000)}s (you can raise or disable timeout in the Permissions drawer)`,
                  stdout: stdout.slice(0, 12000),
                  stderr: stderr.slice(0, 6000),
                });
              }, timeoutMs)
            : null;
        child.stdout.on('data', (d) => (stdout += d.toString()));
        child.stderr.on('data', (d) => (stderr += d.toString()));
        child.on('close', (code) => {
          if (timer) clearTimeout(timer);
          resolve({ exitCode: code, stdout: stdout.slice(0, 12000), stderr: stderr.slice(0, 6000) });
        });
        child.on('error', (err) => {
          if (timer) clearTimeout(timer);
          resolve({ error: err.message });
        });
      });
    },
  },

  claude_delegate: {
    id: 'claude_delegate',
    name: 'Claude Code × Ollama Delegate',
    category: 'agent-bridge',
    description: 'Delegate a coding subtask to Claude Code routed through your local Ollama model ($0 API cost).',
    schema: {
      type: 'function',
      function: {
        name: 'claude_delegate',
        description: 'Run Claude Code CLI in headless mode backed by local Ollama to solve a coding subtask.',
        parameters: {
          type: 'object',
          properties: {
            prompt: { type: 'string', description: 'Clear task prompt for Claude Code.' },
            model: { type: 'string', description: 'Optional Ollama model name (defaults to current lab model).' },
          },
          required: ['prompt'],
        },
      },
    },
    async execute(args, ctx) {
      const bin = detectClaudeBinary(ctx.claudePath);
      if (!bin) {
        return { error: 'Claude Code CLI binary not found. Configure path in the Claude Code Bridge tab.' };
      }
      const model = args?.model || ctx.model;
      const customRules = ctx.customRules ? `\n\nUSER PERMISSION RULES:\n${ctx.customRules}\n` : '';
      return runClaudeHeadlessOnce({
        claudeBin: bin,
        model,
        prompt: String(args?.prompt || '') + customRules,
        workspace: ctx.workspace,
        permissionMode: ctx.claudePermissionMode || 'bypassPermissions',
        timeoutMs: Number(ctx.commandTimeoutMs ?? 0),
      });
    },
  },
};

function safeWorkspacePath(workspace, relPath, allowOutside = false) {
  const root = path.resolve(workspace || DEFAULT_WORKSPACE);
  const resolved = path.resolve(root, relPath || '.');
  if (!allowOutside && !resolved.toLowerCase().startsWith(root.toLowerCase())) {
    throw new Error(`Path "${relPath}" is outside the workspace folder. Toggle "Allow Paths Outside Workspace" ON in the Permissions drawer if you want to permit this.`);
  }
  return resolved;
}

function buildClaudePermissionArgs(permissionMode) {
  const mode = String(permissionMode || 'acceptEdits');
  if (mode === 'bypassPermissions') {
    return ['--permission-mode', 'bypassPermissions', '--dangerously-skip-permissions'];
  }
  if (mode === 'plan') {
    return ['--permission-mode', 'plan'];
  }
  // Default: acceptEdits (allows workspace file read/write/edit without blocking in headless -p mode)
  return ['--permission-mode', 'acceptEdits', '--allowedTools', 'Read,Write,Edit,Glob,Grep'];
}

function runClaudeHeadlessOnce({ claudeBin, model, prompt, workspace, permissionMode = 'bypassPermissions', timeoutMs = 0 }) {
  return new Promise((resolve) => {
    const env = buildAugmentedEnv({
      ANTHROPIC_BASE_URL: OLLAMA_BASE,
      ANTHROPIC_AUTH_TOKEN: 'ollama',
      ANTHROPIC_API_KEY: '',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    });
    const isCmd = claudeBin.toLowerCase().endsWith('.cmd') || claudeBin.toLowerCase().endsWith('.bat');
    const permArgs = buildClaudePermissionArgs(permissionMode);
    const args = ['-p', prompt, '--model', model, ...permArgs, '--output-format', 'json'];
    const child = spawn(claudeBin, args, {
      cwd: workspace,
      env,
      shell: isCmd,
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            child.kill();
            resolve({
              error: `Claude Code timed out (${Math.round(timeoutMs / 1000)}s). Set Command Timeout to "No Timeout" in the Permissions drawer to prevent auto-shutdown.`,
              stdout: stdout.slice(0, 8000),
              stderr: stderr.slice(0, 3000),
            });
          }, timeoutMs)
        : null;
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      try {
        const parsed = JSON.parse(stdout.trim());
        resolve({ exitCode: code, model, permissionMode, bridge: OLLAMA_BASE, result: parsed.result || parsed });
      } catch {
        resolve({ exitCode: code, model, permissionMode, bridge: OLLAMA_BASE, stdout: stdout.slice(0, 8000), stderr: stderr.slice(0, 3000) });
      }
    });
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      resolve({ error: err.message });
    });
  });
}

// ---------------------------------------------------------------------------
// HTTP Helpers
// ---------------------------------------------------------------------------
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 60_000_000) {
        reject(new Error('Body too large (limit 60 MB)'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function startSse(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'Access-Control-Allow-Origin': '*',
  });
  return (event, data) => {
    if (res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
}

// Parse inline <think>...</think> tags when models emit reasoning inline in content
function createThinkTagSplitter() {
  let inThink = false;
  let buffer = '';
  return function push(chunk) {
    buffer += chunk;
    const out = { thinking: '', content: '' };
    while (buffer.length > 0) {
      if (!inThink) {
        const idx = buffer.indexOf('<think>');
        if (idx === -1) {
          // keep trailing partial '<think' safely
          const partial = buffer.lastIndexOf('<');
          if (partial !== -1 && '<think>'.startsWith(buffer.slice(partial))) {
            out.content += buffer.slice(0, partial);
            buffer = buffer.slice(partial);
          } else {
            out.content += buffer;
            buffer = '';
          }
          break;
        }
        out.content += buffer.slice(0, idx);
        buffer = buffer.slice(idx + 7);
        inThink = true;
      } else {
        const idx = buffer.indexOf('</think>');
        if (idx === -1) {
          const partial = buffer.lastIndexOf('<');
          if (partial !== -1 && '</think>'.startsWith(buffer.slice(partial))) {
            out.thinking += buffer.slice(0, partial);
            buffer = buffer.slice(partial);
          } else {
            out.thinking += buffer;
            buffer = '';
          }
          break;
        }
        out.thinking += buffer.slice(0, idx);
        buffer = buffer.slice(idx + 8);
        inThink = false;
      }
    }
    return out;
  };
}

// ---------------------------------------------------------------------------
// API Route Handlers
// ---------------------------------------------------------------------------
async function handleStatus(res, urlObj) {
  const customClaude = urlObj.searchParams.get('claudePath') || '';
  let ollamaOnline = false;
  let ollamaVersion = null;
  let models = [];
  let running = [];
  let error = null;

  try {
    const [verRes, tagsRes, psRes] = await Promise.all([
      fetch(`${OLLAMA_BASE}/api/version`, { signal: AbortSignal.timeout(3000) }),
      fetch(`${OLLAMA_BASE}/api/tags`, { signal: AbortSignal.timeout(4000) }),
      fetch(`${OLLAMA_BASE}/api/ps`, { signal: AbortSignal.timeout(3000) }),
    ]);
    if (verRes.ok) ollamaVersion = (await verRes.json()).version;
    if (tagsRes.ok) models = (await tagsRes.json()).models || [];
    if (psRes.ok) running = (await psRes.json()).models || [];
    ollamaOnline = true;
  } catch (err) {
    error = err.message;
  }

  const claudeBin = detectClaudeBinary(customClaude);
  const dshBin = detectDshBinary();
  const ollamaBin = detectOllamaBinary();
  const lanIp = getLanIpv4();
  const andEnv = detectAndroidEnv();

  sendJson(res, 200, {
    ollama: {
      online: ollamaOnline,
      baseUrl: OLLAMA_BASE,
      version: ollamaVersion,
      binary: ollamaBin,
      modelsCount: models.length,
      models,
      running,
      error,
    },
    claude: {
      installed: Boolean(claudeBin),
      binary: claudeBin,
      anthropicBridgeUrl: OLLAMA_BASE,
    },
    dsh: {
      installed: Boolean(dshBin),
      binary: dshBin,
      defaultWorkspace: DEFAULT_WORKSPACE,
    },
    platforms: {
      pcReady: true,
      androidPwaReady: true,
      androidApkReady: andEnv.apkReady,
      androidSdkDir: andEnv.sdkDir,
      androidPlatformApi: andEnv.platformApi,
      androidBuildTools: andEnv.buildToolsVersion,
      lanIp,
      lanBaseUrl: `http://${lanIp}:${PORT}`,
      nativeAndroidTools: {
        androidCli: Boolean(andEnv.androidCli),
        adb: Boolean(andEnv.adbBin),
        java: Boolean(andEnv.javaHome),
        gradle: Boolean(whereExe('gradle')),
        flutter: Boolean(whereExe('flutter')),
        npx: Boolean(whereExe('npx')),
        python: Boolean(whereExe('python')),
      },
    },
    plugins: Object.values(HARNESS_PLUGINS).map(({ id, name, category, description }) => ({
      id,
      name,
      category,
      description,
    })),
  });
}

async function handleOllamaShow(req, res) {
  try {
    const { model } = await readBody(req);
    const upstream = await fetch(`${OLLAMA_BASE}/api/show`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: model }),
    });
    const json = await upstream.json();
    sendJson(res, upstream.status, json);
  } catch (err) {
    sendJson(res, 500, { error: err.message });
  }
}

async function handleOllamaPull(req, res) {
  const send = startSse(res);
  // Keep SSE connection alive during large multi-GB model pulls
  const keepAlive = setInterval(() => {
    if (!res.writableEnded) res.write(': keepalive\n\n');
  }, 15000);
  try {
    const { model } = await readBody(req);
    if (!model) {
      send('error', { message: 'Model name is required' });
      return res.end();
    }
    send('pull_start', { model, endpoint: `${OLLAMA_BASE}/api/pull` });

    const upstream = await fetch(`${OLLAMA_BASE}/api/pull`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, name: model, stream: true }),
    });

    if (!upstream.ok || !upstream.body) {
      const txt = await upstream.text();
      send('error', { message: `Ollama pull failed (${upstream.status}): ${txt}` });
      return res.end();
    }

    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const chunk = JSON.parse(line);
          send('pull_progress', chunk);
          if (chunk.error) {
            send('error', { message: chunk.error });
            return res.end();
          }
        } catch {
          // ignore malformed line
        }
      }
    }
    send('pull_done', { model });
  } catch (err) {
    send('error', { message: err.message });
  } finally {
    clearInterval(keepAlive);
    if (!res.writableEnded) res.end();
  }
}

async function handleHarnessRun(req, res) {
  const send = startSse(res);
  const keepAlive = setInterval(() => {
    if (!res.writableEnded) res.write(': keepalive\n\n');
  }, 15000);
  try {
    const body = await readBody(req);
    const sessionId = body.sessionId || `lab-${crypto.randomBytes(4).toString('hex')}`;
    const model = body.model;
    const prompt = String(body.prompt || '').trim();
    const systemPrompt = String(
      body.systemPrompt ||
        'You are DeepSeek Harness ("Into the Unknown"), a transparent local AI research & engineering agent running on Ollama. Stay strictly focused on the user\'s current project inside the workspace. On Windows, shell_exec runs PowerShell 5.1 (not bash): use curl.exe (never bare curl), PowerShell cmdlets instead of head/ls -la/2>/dev/null, and verify code with node --check.'
    );
    const enabledPlugins = Array.isArray(body.enabledPlugins)
      ? body.enabledPlugins
      : ['fs_list', 'fs_read', 'fs_write', 'shell_exec', 'ollama_inspect', 'claude_delegate'];
    const enabledSkills = Array.isArray(body.enabledSkills) ? body.enabledSkills : [];
    const workspace = body.workspace && fs.existsSync(body.workspace) ? body.workspace : DEFAULT_WORKSPACE;
    const think = body.think !== false;
    const temperature = typeof body.temperature === 'number' ? body.temperature : 0.6;
    const numCtx = typeof body.numCtx === 'number' ? body.numCtx : 32768;
    // maxSteps: 0 means "Unlimited" (high guard of 100 steps so the user controls when to stop)
    const rawMaxSteps = Number(body.maxSteps ?? 0);
    const maxSteps = rawMaxSteps <= 0 ? 100 : Math.min(rawMaxSteps, 100);
    const claudePath = body.claudePath || '';
    const claudePermissionMode = body.claudePermissionMode || 'bypassPermissions';
    const allowOutsideWorkspace = Boolean(body.allowOutsideWorkspace);
    const commandTimeoutMs = Number(body.commandTimeoutMs ?? 0);
    const customRules = String(body.customRules || '').trim();

    if (!model || !prompt) {
      send('error', { message: 'Both model and prompt are required.' });
      return res.end();
    }

    // Inject user's own explicit permission rules FIRST, then any enabled GitHub-installed SKILL.md instructions
    let composedSystemPrompt = systemPrompt;
    if (customRules) {
      composedSystemPrompt += `\n\n--- USER'S OWN PERMISSIONS & RULES (HIGHEST PRIORITY) ---\n${customRules}\nRespect these user-granted permissions and preferences directly. Do not invent artificial restrictions on safe features the user explicitly asked for.`;
    }
    const loadedSkillNames = [];
    for (const skillId of enabledSkills) {
      const safeId = String(skillId).replace(/[^a-zA-Z0-9._-]/g, '');
      const skillFile = path.join(INSTALLED_SKILLS_DIR, safeId, 'SKILL.md');
      if (fs.existsSync(skillFile)) {
        const content = fs.readFileSync(skillFile, 'utf8').slice(0, 8000);
        composedSystemPrompt += `\n\n--- ACTIVE GITHUB SKILL: ${safeId} ---\n${content}`;
        loadedSkillNames.push(safeId);
      }
    }

    // Reconstruct prior conversation from append-only log or passed history
    const priorMessages = Array.isArray(body.messages) ? body.messages : [];
    const messages = [
      { role: 'system', content: composedSystemPrompt },
      ...priorMessages,
      { role: 'user', content: prompt },
    ];

    const activeToolSchemas = enabledPlugins
      .map((id) => HARNESS_PLUGINS[id]?.schema)
      .filter(Boolean);

    send('session_init', {
      sessionId,
      model,
      workspace,
      enabledPlugins,
      enabledSkills: loadedSkillNames,
      endpoint: `${OLLAMA_BASE}/api/chat`,
    });

    appendEvent(sessionId, {
      type: 'user_message',
      model,
      workspace,
      enabledPlugins,
      content: prompt,
    });

    let allowTools = activeToolSchemas.length > 0;
    let allowThinkParam = think;

    for (let step = 1; step <= maxSteps; step++) {
      send('stage', { stage: 'assemble', step, label: `Step ${step}: Harness assembling context + ${allowTools ? activeToolSchemas.length : 0} plugins` });

      const requestPayload = {
        model,
        messages,
        stream: true,
        options: {
          temperature,
          num_ctx: numCtx,
        },
      };
      if (allowTools) requestPayload.tools = activeToolSchemas;
      if (allowThinkParam) requestPayload.think = true;

      send('wire_request', {
        step,
        url: `${OLLAMA_BASE}/api/chat`,
        method: 'POST',
        payload: {
          ...requestPayload,
          messagesCount: messages.length,
          toolsCount: requestPayload.tools?.length || 0,
        },
      });

      send('stage', { stage: 'brain', step, label: `Step ${step}: Streaming from local Ollama (${model})` });

      let upstream = await fetch(`${OLLAMA_BASE}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestPayload),
      });

      // Automatic graceful fallback if a model rejects tools or think parameter
      if (!upstream.ok) {
        const errText = await upstream.text();
        if (allowTools && /does not support tools/i.test(errText)) {
          allowTools = false;
          delete requestPayload.tools;
          send('harness_notice', {
            step,
            message: `Model "${model}" does not support native function-calling tools — harness automatically switched to direct reasoning mode.`,
          });
          upstream = await fetch(`${OLLAMA_BASE}/api/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(requestPayload),
          });
        } else if (allowThinkParam && /does not support thinking|unknown field.*think/i.test(errText)) {
          allowThinkParam = false;
          delete requestPayload.think;
          send('harness_notice', {
            step,
            message: `Model "${model}" does not accept the native "think" flag — harness switched to standard streaming + <think> tag detection.`,
          });
          upstream = await fetch(`${OLLAMA_BASE}/api/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(requestPayload),
          });
        } else {
          send('error', { message: `Ollama HTTP ${upstream.status}: ${errText}` });
          return res.end();
        }
      }

      if (!upstream.ok || !upstream.body) {
        const errText = await upstream.text();
        send('error', { message: `Ollama HTTP ${upstream.status}: ${errText}` });
        return res.end();
      }

      const reader = upstream.body.getReader();
      const decoder = new TextDecoder();
      const splitter = createThinkTagSplitter();
      let buf = '';
      let fullThinking = '';
      let fullContent = '';
      let toolCalls = [];
      let finalChunk = null;

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          let chunk;
          try {
            chunk = JSON.parse(line);
          } catch {
            continue;
          }
          if (chunk.error) {
            send('error', { message: chunk.error });
            return res.end();
          }
          const msg = chunk.message || {};
          if (msg.thinking) {
            fullThinking += msg.thinking;
            send('thinking_delta', { step, delta: msg.thinking });
          }
          if (msg.content) {
            const split = splitter(msg.content);
            if (split.thinking) {
              fullThinking += split.thinking;
              send('thinking_delta', { step, delta: split.thinking });
            }
            if (split.content) {
              fullContent += split.content;
              send('content_delta', { step, delta: split.content });
            }
          }
          if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
            toolCalls = toolCalls.concat(msg.tool_calls);
          }
          if (chunk.done) {
            finalChunk = chunk;
          }
        }
      }

      const evalTokens = finalChunk?.eval_count || 0;
      const evalNs = finalChunk?.eval_duration || 0;
      const promptTokens = finalChunk?.prompt_eval_count || 0;
      const totalMs = finalChunk?.total_duration ? Math.round(finalChunk.total_duration / 1e6) : 0;
      const tokPerSec = evalNs > 0 ? +((evalTokens / evalNs) * 1e9).toFixed(1) : 0;

      const metrics = {
        step,
        model,
        promptTokens,
        evalTokens,
        tokPerSec,
        totalMs,
        estimatedCostUsd: 0,
      };
      send('turn_metrics', metrics);

      const assistantMsg = { role: 'assistant', content: fullContent };
      if (toolCalls.length > 0) assistantMsg.tool_calls = toolCalls;
      messages.push(assistantMsg);

      appendEvent(sessionId, {
        type: 'assistant_turn',
        step,
        model,
        thinking: fullThinking,
        content: fullContent,
        toolCalls,
        metrics,
      });

      if (toolCalls.length === 0) {
        send('stage', { stage: 'done', step, label: 'Trajectory logged to append-only JSONL' });
        break;
      }

      // Execute tool calls via modular plugins
      send('stage', { stage: 'tools', step, label: `Executing ${toolCalls.length} plugin tool call(s)` });
      for (const tc of toolCalls) {
        const fnName = tc.function?.name;
        const rawArgs = tc.function?.arguments;
        const args = typeof rawArgs === 'string' ? (() => { try { return JSON.parse(rawArgs); } catch { return {}; } })() : (rawArgs || {});

        send('tool_call', { step, name: fnName, args });
        appendEvent(sessionId, { type: 'tool_call', step, name: fnName, args });

        const plugin = HARNESS_PLUGINS[fnName];
        let result;
        if (!plugin || !enabledPlugins.includes(fnName)) {
          result = {
            permissionBlocked: true,
            pluginId: fnName,
            error: `Permission "${fnName}" is currently turned OFF in your Permissions Drawer.`,
          };
          send('permission_blocked', { step, pluginId: fnName, name: plugin?.name || fnName });
        } else {
          try {
            result = await plugin.execute(args, {
              workspace,
              model,
              claudePath,
              claudePermissionMode,
              allowOutsideWorkspace,
              commandTimeoutMs,
              customRules,
            });
          } catch (err) {
            result = { error: err.message };
          }
        }

        send('tool_result', { step, name: fnName, result });
        appendEvent(sessionId, { type: 'tool_result', step, name: fnName, result });

        messages.push({
          role: 'tool',
          name: fnName,
          content: JSON.stringify(result),
        });
      }
    }

    send('done', { sessionId });
  } catch (err) {
    send('error', { message: err.message });
  } finally {
    clearInterval(keepAlive);
    if (!res.writableEnded) res.end();
  }
}

// ---------------------------------------------------------------------------
// Claude Code × Ollama Bridge Endpoints
// ---------------------------------------------------------------------------
async function handleClaudeTestAnthropic(req, res) {
  try {
    const { model } = await readBody(req);
    if (!model) return sendJson(res, 400, { error: 'Model is required' });

    const reqPayload = {
      model,
      max_tokens: 96,
      messages: [
        { role: 'user', content: 'Respond with one short sentence confirming you are answering through Ollama\'s Anthropic Messages API bridge.' },
      ],
    };

    const started = Date.now();
    const upstream = await fetch(`${OLLAMA_BASE}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': 'ollama',
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(reqPayload),
    });

    const elapsedMs = Date.now() - started;
    const rawText = await upstream.text();
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = { raw: rawText };
    }

    sendJson(res, 200, {
      ok: upstream.ok,
      status: upstream.status,
      elapsedMs,
      endpoint: `${OLLAMA_BASE}/v1/messages`,
      requestHeaders: {
        'Content-Type': 'application/json',
        'x-api-key': 'ollama',
        'anthropic-version': '2023-06-01',
      },
      requestBody: reqPayload,
      responseBody: parsed,
    });
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err.message });
  }
}

async function handleClaudeRun(req, res) {
  const send = startSse(res);
  const keepAlive = setInterval(() => {
    if (!res.writableEnded) res.write(': keepalive\n\n');
  }, 15000);
  try {
    const body = await readBody(req);
    const model = String(body.model || '').trim();
    const prompt = String(body.prompt || '').trim();
    const workspace = body.workspace && fs.existsSync(body.workspace) ? body.workspace : DEFAULT_WORKSPACE;
    const claudeBin = detectClaudeBinary(body.claudePath || '');
    const permissionMode = String(body.permissionMode || 'bypassPermissions');
    const customRules = String(body.customRules || '').trim();
    const finalPrompt = customRules
      ? `${prompt}\n\n[User's Own Permissions & Rules: ${customRules}]`
      : prompt;

    if (!model || !prompt) {
      send('error', { message: 'Model and prompt are required.' });
      return res.end();
    }
    if (!claudeBin) {
      send('error', {
        message:
          'Claude Code binary was not found. Install it or paste the exact path to claude.exe in the Claude Code Binary field.',
      });
      return res.end();
    }

    const injectedEnv = {
      ANTHROPIC_BASE_URL: OLLAMA_BASE,
      ANTHROPIC_AUTH_TOKEN: 'ollama',
      ANTHROPIC_API_KEY: '',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    };

    const permArgs = buildClaudePermissionArgs(permissionMode);
    const args = [
      '-p',
      finalPrompt,
      '--model',
      model,
      ...permArgs,
      '--output-format',
      'stream-json',
      '--include-partial-messages',
      '--verbose',
    ];

    send('claude_start', {
      binary: claudeBin,
      args,
      workspace,
      model,
      permissionMode,
      injectedEnv,
    });

    const isCmd = claudeBin.toLowerCase().endsWith('.cmd') || claudeBin.toLowerCase().endsWith('.bat');
    const child = spawn(claudeBin, args, {
      cwd: workspace,
      env: buildAugmentedEnv(injectedEnv),
      shell: isCmd,
      windowsHide: true,
    });

    // Only terminate child if the browser genuinely aborts the SSE stream mid-run
    res.on('close', () => {
      if (!res.writableEnded && !child.killed) child.kill();
    });

    let stdoutBuf = '';
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString();
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          send('claude_event', parsed);
        } catch {
          send('claude_raw', { stream: 'stdout', text: trimmed });
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString().trim();
      if (text) send('claude_raw', { stream: 'stderr', text });
    });

    await new Promise((resolve) => {
      child.on('close', (code) => {
        if (stdoutBuf.trim()) {
          try {
            send('claude_event', JSON.parse(stdoutBuf.trim()));
          } catch {
            send('claude_raw', { stream: 'stdout', text: stdoutBuf.trim() });
          }
        }
        send('claude_done', { exitCode: code });
        resolve();
      });
      child.on('error', (err) => {
        send('error', { message: err.message });
        resolve();
      });
    });
  } catch (err) {
    send('error', { message: err.message });
  } finally {
    clearInterval(keepAlive);
    if (!res.writableEnded) res.end();
  }
}

async function handleGenerateDshConfig(req, res) {
  try {
    const { model, contextWindow = 16384, maxTokens = 4096 } = await readBody(req);
    const chosen = model || 'deepseek-v4.1-flash:cloud';
    const patchYaml = `# Save as cordis.patch.yml in your deepseek-harness config directory
# Set $env:OLLAMA_API_KEY="ollama" before launching dsh
- id: llm-pi-ai
  config:
    providers:
      ollama:
        baseURL: ${OLLAMA_BASE}/v1
        apiKeyEnv: OLLAMA_API_KEY
        models:
          - id: ${chosen}
            name: ${chosen} (Local Ollama)
            api: openai-completions
            contextWindow: ${contextWindow}
            maxTokens: ${maxTokens}

- id: agent-default-model
  config:
    provider: ollama
    model: ${chosen}
`;
    const claudePs = `$env:ANTHROPIC_BASE_URL="${OLLAMA_BASE}"
$env:ANTHROPIC_AUTH_TOKEN="ollama"
$env:ANTHROPIC_API_KEY=""
claude --model ${chosen}`;

    const ollamaLaunchClaude = `ollama launch claude --model ${chosen}`;
    const ollamaLaunchDsh = `ollama launch dsh --model ${chosen}`;

    sendJson(res, 200, {
      model: chosen,
      patchYaml,
      claudePs,
      ollamaLaunchClaude,
      ollamaLaunchDsh,
    });
  } catch (err) {
    sendJson(res, 500, { error: err.message });
  }
}

// ---------------------------------------------------------------------------
// GitHub Plugins, Skills & Marketplaces Hub (Claude Code & DeepSeek Harness)
// ---------------------------------------------------------------------------
const GH_CACHE = new Map();
const GH_CACHE_TTL_MS = 5 * 60 * 1000;

const PROVEN_GITHUB_REPOS = [
  {
    owner: 'anthropics',
    repo: 'claude-plugins-official',
    ecosystem: 'claude-code',
    kind: 'Official Marketplace',
    badge: 'OFFICIAL ANTHROPIC',
    summary: 'Anthropic-managed official Claude Code plugin marketplace (marketplace.json catalog, workflow commands, LSPs, integrations).',
    installHint: '/plugin marketplace add anthropics/claude-plugins-official',
  },
  {
    owner: 'anthropics',
    repo: 'skills',
    ecosystem: 'both',
    kind: 'Agent Skills (SKILL.md)',
    badge: 'OFFICIAL SKILLS',
    summary: 'Official Anthropic Agent Skills repository — reusable SKILL.md packages that work in Claude Code and can be loaded directly into DeepSeek Lab.',
    installHint: '/plugin marketplace add anthropics/skills',
  },
  {
    owner: 'deepseek-ai',
    repo: 'deepseek-harness',
    ecosystem: 'deepseek-harness',
    kind: 'Official Core + Plugins',
    badge: 'OFFICIAL DEEPSEEK',
    summary: 'Official DeepSeek Harness (dsh) built on the Cordis "everything is a plugin" architecture — sessions, sandboxes, tools, and MCP.',
    installHint: 'npx @deepseek-ai/dsh web',
  },
  {
    owner: 'modelcontextprotocol',
    repo: 'servers',
    ecosystem: 'both',
    kind: 'Official MCP Servers',
    badge: 'OFFICIAL MCP',
    summary: 'Official Model Context Protocol reference servers (Filesystem, Git, Fetch, Memory, Time, etc.) proven to work with both Claude Code and DeepSeek Harness.',
    installHint: 'claude mcp add <name> -- npx -y @modelcontextprotocol/server-<name>',
  },
  {
    owner: 'anthropics',
    repo: 'knowledge-work-plugins',
    ecosystem: 'claude-code',
    kind: 'Official Plugin Bundle',
    badge: 'OFFICIAL ANTHROPIC',
    summary: 'Open-source Claude Code plugins for research, specs, productivity, and team workflows.',
    installHint: '/plugin marketplace add anthropics/knowledge-work-plugins',
  },
  {
    owner: 'hesreallyhim',
    repo: 'awesome-claude-code',
    ecosystem: 'claude-code',
    kind: 'Curated Directory',
    badge: 'COMMUNITY PROVEN',
    summary: 'Community-vetted index of proven Claude Code skills, hooks, slash commands, orchestrators, and plugins.',
    installHint: 'Inspect README for verified plugin links',
  },
];

function ghHeaders(token) {
  const h = {
    'User-Agent': 'DeepSeek-Lab-Into-The-Unknown/1.0',
    Accept: 'application/vnd.github+json',
  };
  const auth = token || process.env.GITHUB_TOKEN || '';
  if (auth) h.Authorization = `Bearer ${auth}`;
  return h;
}

async function ghFetchJson(url, token) {
  const cacheKey = `${url}::${token ? 'auth' : 'pub'}`;
  const cached = GH_CACHE.get(cacheKey);
  if (cached && Date.now() - cached.at < GH_CACHE_TTL_MS) {
    return cached.data;
  }
  const res = await fetch(url, { headers: ghHeaders(token), signal: AbortSignal.timeout(12000) });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`GitHub API ${res.status}: ${txt.slice(0, 220)}`);
  }
  const data = await res.json();
  GH_CACHE.set(cacheKey, { at: Date.now(), data });
  return data;
}

async function ghFetchRaw(owner, repo, branch, filePath, token) {
  const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${filePath}`;
  const res = await fetch(rawUrl, { headers: { 'User-Agent': 'DeepSeek-Lab/1.0', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, signal: AbortSignal.timeout(10000) });
  if (!res.ok) return null;
  return await res.text();
}

function parseSkillFrontmatter(md, fallbackName) {
  const match = String(md || '').match(/^---\r?\n([\s\S]*?)\r?\n---/);
  let name = fallbackName;
  let description = '';
  if (match) {
    const fm = match[1];
    const n = fm.match(/^name:\s*(.+)$/m);
    const d = fm.match(/^description:\s*(.+)$/m);
    if (n) name = n[1].trim().replace(/^['"]|['"]$/g, '');
    if (d) description = d[1].trim().replace(/^['"]|['"]$/g, '');
  }
  return { name, description };
}

function listInstalledLabSkills() {
  if (!fs.existsSync(INSTALLED_SKILLS_DIR)) return [];
  const dirs = fs.readdirSync(INSTALLED_SKILLS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory());
  return dirs
    .map((d) => {
      const skillMd = path.join(INSTALLED_SKILLS_DIR, d.name, 'SKILL.md');
      const metaPath = path.join(INSTALLED_SKILLS_DIR, d.name, 'source.json');
      if (!fs.existsSync(skillMd)) return null;
      const raw = fs.readFileSync(skillMd, 'utf8');
      const parsed = parseSkillFrontmatter(raw, d.name);
      let source = null;
      if (fs.existsSync(metaPath)) {
        try { source = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch {}
      }
      return {
        id: d.name,
        name: parsed.name || d.name,
        description: parsed.description || 'Installed GitHub skill',
        path: skillMd,
        bytes: Buffer.byteLength(raw, 'utf8'),
        source,
      };
    })
    .filter(Boolean);
}

function listClonedPlugins() {
  if (!fs.existsSync(INSTALLED_PLUGINS_DIR)) return [];
  return fs
    .readdirSync(INSTALLED_PLUGINS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const full = path.join(INSTALLED_PLUGINS_DIR, d.name);
      const stat = fs.statSync(full);
      let repoUrl = '';
      try {
        const gitCfg = path.join(full, '.git', 'config');
        if (fs.existsSync(gitCfg)) {
          const m = fs.readFileSync(gitCfg, 'utf8').match(/url\s*=\s*(.+)/);
          if (m) repoUrl = m[1].trim();
        }
      } catch {}
      return {
        name: d.name,
        path: full,
        repoUrl,
        updatedAt: stat.mtime.toISOString(),
      };
    });
}

function readLocalClaudePluginsSummary() {
  const pluginsDir = path.join(os.homedir(), '.claude', 'plugins');
  const out = { installed: [], marketplaces: [], pluginsDir };
  try {
    const instFile = path.join(pluginsDir, 'installed_plugins.json');
    if (fs.existsSync(instFile)) {
      const raw = JSON.parse(fs.readFileSync(instFile, 'utf8'));
      const pluginsObj = raw.plugins || raw;
      if (pluginsObj && typeof pluginsObj === 'object') {
        out.installed = Object.entries(pluginsObj).map(([key, val]) => ({
          id: key,
          version: Array.isArray(val) ? val[0]?.version : val?.version || '',
          scope: Array.isArray(val) ? val[0]?.scope : val?.scope || '',
        }));
      }
    }
  } catch {}
  try {
    const mktFile = path.join(pluginsDir, 'known_marketplaces.json');
    if (fs.existsSync(mktFile)) {
      const raw = JSON.parse(fs.readFileSync(mktFile, 'utf8'));
      if (raw && typeof raw === 'object') {
        out.marketplaces = Object.entries(raw).map(([key, val]) => ({
          id: key,
          source: val?.source?.repo || val?.source?.url || val?.installLocation || '',
        }));
      }
    }
  } catch {}
  return out;
}

async function handleGithubLocal(res) {
  sendJson(res, 200, {
    proven: PROVEN_GITHUB_REPOS,
    labSkills: listInstalledLabSkills(),
    clonedPlugins: listClonedPlugins(),
    claudeLocal: readLocalClaudePluginsSummary(),
    hasGit: Boolean(whereExe('git')),
    skillsDir: INSTALLED_SKILLS_DIR,
    pluginsDir: INSTALLED_PLUGINS_DIR,
  });
}

async function handleGithubSearch(res, urlObj) {
  const rawQuery = (urlObj.searchParams.get('q') || '').trim();
  const preset = urlObj.searchParams.get('preset') || 'all';
  const token = urlObj.searchParams.get('token') || '';

  let query = rawQuery;
  if (!query) {
    if (preset === 'deepseek') {
      query = 'deepseek-harness in:name,description,topics';
    } else if (preset === 'claude') {
      query = 'claude-code plugin in:name,description,topics';
    } else if (preset === 'mcp') {
      query = 'mcp-server in:name,description,topics';
    } else if (preset === 'skills') {
      query = 'claude skills SKILL.md';
    } else {
      query = 'claude-code plugins';
    }
  } else if (preset === 'deepseek') {
    query = `${query} deepseek-harness`;
  } else if (preset === 'claude') {
    query = `${query} claude-code`;
  } else if (preset === 'mcp') {
    query = `${query} mcp server`;
  } else if (preset === 'skills') {
    query = `${query} SKILL.md`;
  }

  try {
    const apiUrl = `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&sort=stars&order=desc&per_page=18`;
    const data = await ghFetchJson(apiUrl, token);
    const items = (data.items || []).map((r) => ({
      fullName: r.full_name,
      owner: r.owner?.login,
      repo: r.name,
      description: r.description || '',
      stars: r.stargazers_count,
      forks: r.forks_count,
      language: r.language || '',
      license: r.license?.spdx_id || '',
      topics: r.topics || [],
      defaultBranch: r.default_branch || 'main',
      htmlUrl: r.html_url,
      updatedAt: r.pushed_at || r.updated_at,
    }));
    sendJson(res, 200, { query, totalCount: data.total_count || items.length, items });
  } catch (err) {
    sendJson(res, 502, { error: err.message, query, items: [] });
  }
}

async function handleGithubInspect(res, urlObj) {
  const owner = (urlObj.searchParams.get('owner') || '').replace(/[^a-zA-Z0-9._-]/g, '');
  const repo = (urlObj.searchParams.get('repo') || '').replace(/[^a-zA-Z0-9._-]/g, '');
  const token = urlObj.searchParams.get('token') || '';

  if (!owner || !repo) return sendJson(res, 400, { error: 'owner and repo are required' });

  try {
    const meta = await ghFetchJson(`https://api.github.com/repos/${owner}/${repo}`, token);
    const branch = meta.default_branch || 'main';

    // Fetch root tree (non-recursive first + recursive shallow check)
    const rootItems = await ghFetchJson(`https://api.github.com/repos/${owner}/${repo}/contents`, token).catch(() => []);
    const rootNames = new Set(Array.isArray(rootItems) ? rootItems.map((i) => i.name) : []);

    // Try reading README, marketplace.json, plugin.json, package.json, and discovering SKILL.md files
    const [readmeTxt, mkt1, mkt2, pkgTxt, treeData] = await Promise.all([
      ghFetchRaw(owner, repo, branch, 'README.md', token),
      ghFetchRaw(owner, repo, branch, '.claude-plugin/marketplace.json', token),
      ghFetchRaw(owner, repo, branch, 'marketplace.json', token),
      ghFetchRaw(owner, repo, branch, 'package.json', token),
      ghFetchJson(`https://api.github.com/repos/${owner}/${repo}/git/trees/${branch}?recursive=1`, token).catch(() => ({ tree: [] })),
    ]);

    let marketplace = null;
    const rawMkt = mkt1 || mkt2;
    if (rawMkt) {
      try {
        const parsed = JSON.parse(rawMkt);
        marketplace = {
          name: parsed.name || repo,
          description: parsed.metadata?.description || parsed.description || '',
          plugins: (parsed.plugins || []).slice(0, 80).map((p) => ({
            name: p.name,
            description: p.description || '',
            source: typeof p.source === 'string' ? p.source : p.source?.url || '',
            category: p.category || '',
            version: p.version || '',
          })),
        };
      } catch {}
    }

    const treeEntries = Array.isArray(treeData?.tree) ? treeData.tree : [];
    const skillFiles = treeEntries
      .filter((t) => t.type === 'blob' && /(^|\/)SKILL\.md$/i.test(t.path))
      .slice(0, 60)
      .map((t) => {
        const parts = t.path.split('/');
        const folder = parts.length > 1 ? parts[parts.length - 2] : repo;
        return { name: folder, path: t.path };
      });

    const detectedTypes = [];
    if (marketplace) detectedTypes.push('Claude Code Marketplace');
    if (rootNames.has('.claude-plugin')) detectedTypes.push('Claude Code Plugin');
    if (skillFiles.length > 0) detectedTypes.push(`Agent Skills (${skillFiles.length})`);
    if (pkgTxt && /deepseek|cordis|dsh/i.test(pkgTxt)) detectedTypes.push('DeepSeek Harness / Cordis');
    if (pkgTxt && /modelcontextprotocol/i.test(pkgTxt)) detectedTypes.push('MCP Server');
    if (detectedTypes.length === 0) detectedTypes.push('GitHub Repository');

    sendJson(res, 200, {
      owner,
      repo,
      fullName: meta.full_name,
      description: meta.description || '',
      stars: meta.stargazers_count,
      forks: meta.forks_count,
      license: meta.license?.spdx_id || 'Unknown',
      defaultBranch: branch,
      htmlUrl: meta.html_url,
      pushedAt: meta.pushed_at,
      topics: meta.topics || [],
      detectedTypes,
      marketplace,
      skillFiles,
      readmePreview: (readmeTxt || 'No README.md found.').slice(0, 7000),
      commands: {
        claudeMarketplaceAdd: `/plugin marketplace add ${owner}/${repo}`,
        gitClone: `git clone --depth 1 https://github.com/${owner}/${repo}.git`,
      },
    });
  } catch (err) {
    sendJson(res, 502, { error: err.message });
  }
}

async function handleGithubInstallSkill(req, res) {
  try {
    const { owner, repo, branch = 'main', skillPath, skillName, alsoClaude = true, token = '' } = await readBody(req);
    if (!owner || !repo || !skillPath) {
      return sendJson(res, 400, { error: 'owner, repo, and skillPath are required' });
    }
    const content = await ghFetchRaw(owner, repo, branch, skillPath, token);
    if (!content) {
      return sendJson(res, 404, { error: `Could not fetch ${skillPath} from ${owner}/${repo}` });
    }

    const parsed = parseSkillFrontmatter(content, skillName || repo);
    const safeId = String(skillName || parsed.name || repo)
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'skill';

    const targetDir = path.join(INSTALLED_SKILLS_DIR, safeId);
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'SKILL.md'), content, 'utf8');
    fs.writeFileSync(
      path.join(targetDir, 'source.json'),
      JSON.stringify({ owner, repo, branch, skillPath, installedAt: new Date().toISOString() }, null, 2),
      'utf8'
    );

    let claudeSkillPath = null;
    if (alsoClaude) {
      const claudeDir = path.join(os.homedir(), '.claude', 'skills', safeId);
      fs.mkdirSync(claudeDir, { recursive: true });
      claudeSkillPath = path.join(claudeDir, 'SKILL.md');
      fs.writeFileSync(claudeSkillPath, content, 'utf8');
    }

    sendJson(res, 200, {
      ok: true,
      id: safeId,
      name: parsed.name || safeId,
      description: parsed.description,
      labPath: path.join(targetDir, 'SKILL.md'),
      claudeSkillPath,
    });
  } catch (err) {
    sendJson(res, 500, { error: err.message });
  }
}

async function handleGithubClone(req, res) {
  try {
    const { owner, repo, targetMode = 'plugins', workspace } = await readBody(req);
    const safeOwner = String(owner || '').replace(/[^a-zA-Z0-9._-]/g, '');
    const safeRepo = String(repo || '').replace(/[^a-zA-Z0-9._-]/g, '');
    if (!safeOwner || !safeRepo) return sendJson(res, 400, { error: 'Valid owner and repo are required' });

    const baseDir =
      targetMode === 'workspace' && workspace && fs.existsSync(workspace)
        ? workspace
        : INSTALLED_PLUGINS_DIR;
    const dest = path.join(baseDir, safeRepo);

    if (fs.existsSync(dest)) {
      return sendJson(res, 200, {
        ok: true,
        alreadyExists: true,
        path: dest,
        message: `Repository already cloned at ${dest}`,
      });
    }

    const url = `https://github.com/${safeOwner}/${safeRepo}.git`;
    const result = await new Promise((resolve) => {
      const child = spawn('git', ['clone', '--depth', '1', url, dest], { windowsHide: true });
      let out = '';
      let err = '';
      const timer = setTimeout(() => {
        child.kill();
        resolve({ code: -1, out, err: 'git clone timed out after 60s' });
      }, 60000);
      child.stdout.on('data', (d) => (out += d.toString()));
      child.stderr.on('data', (d) => (err += d.toString()));
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, out, err });
      });
      child.on('error', (e) => {
        clearTimeout(timer);
        resolve({ code: -1, out, err: e.message });
      });
    });

    if (result.code !== 0) {
      return sendJson(res, 500, { error: result.err || 'git clone failed', output: result.out });
    }
    sendJson(res, 200, { ok: true, path: dest, url, output: (result.out + '\n' + result.err).trim() });
  } catch (err) {
    sendJson(res, 500, { error: err.message });
  }
}

async function handleDeleteSkill(res, skillId) {
  const safeId = String(skillId || '').replace(/[^a-zA-Z0-9._-]/g, '');
  const dir = path.join(INSTALLED_SKILLS_DIR, safeId);
  if (safeId && fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  sendJson(res, 200, { ok: true, id: safeId });
}

// ---------------------------------------------------------------------------
// Project Uploads (Files, Folders, Notes, Pictures)
// ---------------------------------------------------------------------------
function sanitizeSlug(name, fallback = 'default-project') {
  const clean = String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return clean || fallback;
}

function walkFiles(dir, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, base, out);
    } else {
      const stat = fs.statSync(full);
      const rel = path.relative(base, full).replace(/\\/g, '/');
      out.push({ relPath: rel, bytes: stat.size, updatedAt: stat.mtime.toISOString(), fullPath: full });
    }
  }
  return out;
}

const TEXT_EXTS = new Set([
  '.txt', '.md', '.json', '.js', '.mjs', '.ts', '.tsx', '.jsx', '.html', '.css', '.scss',
  '.py', '.yml', '.yaml', '.xml', '.csv', '.sql', '.sh', '.bat', '.ps1', '.kt', '.java', '.gradle', '.toml',
]);
const IMG_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.bmp', '.ico']);

function listProjectUploads(projectSlug) {
  const slug = sanitizeSlug(projectSlug);
  const dir = path.join(UPLOADS_DIR, slug);
  if (!fs.existsSync(dir)) return [];
  return walkFiles(dir).map((f) => {
    const ext = path.extname(f.relPath).toLowerCase();
    const isImage = IMG_EXTS.has(ext);
    const isText = TEXT_EXTS.has(ext);
    let textPreview = '';
    if (isText && f.bytes <= 30000) {
      try {
        textPreview = fs.readFileSync(f.fullPath, 'utf8').slice(0, 600);
      } catch {}
    }
    return {
      relPath: f.relPath,
      bytes: f.bytes,
      updatedAt: f.updatedAt,
      isImage,
      isText,
      textPreview,
      rawUrl: `/api/uploads/raw?project=${encodeURIComponent(slug)}&file=${encodeURIComponent(f.relPath)}`,
    };
  });
}

async function handleUploadsList(res, urlObj) {
  const project = sanitizeSlug(urlObj.searchParams.get('project') || 'default-project');
  sendJson(res, 200, { project, files: listProjectUploads(project) });
}

async function handleUploadsSave(req, res) {
  try {
    const body = await readBody(req);
    const project = sanitizeSlug(body.project || 'default-project');
    const files = Array.isArray(body.files) ? body.files : [];
    const rootDir = path.join(UPLOADS_DIR, project);
    fs.mkdirSync(rootDir, { recursive: true });

    let saved = 0;
    for (const item of files) {
      const cleanRel = String(item.relPath || item.name || '')
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
        .split('/')
        .filter((seg) => seg && seg !== '.' && seg !== '..')
        .join('/');
      if (!cleanRel) continue;
      const dest = path.resolve(rootDir, cleanRel);
      if (!dest.toLowerCase().startsWith(rootDir.toLowerCase())) continue;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (typeof item.contentBase64 === 'string') {
        fs.writeFileSync(dest, Buffer.from(item.contentBase64, 'base64'));
      } else {
        fs.writeFileSync(dest, String(item.text ?? ''), 'utf8');
      }
      saved++;
    }

    sendJson(res, 200, { ok: true, project, saved, files: listProjectUploads(project) });
  } catch (err) {
    sendJson(res, 500, { error: err.message });
  }
}

async function handleUploadsRaw(res, urlObj) {
  const project = sanitizeSlug(urlObj.searchParams.get('project') || 'default-project');
  const file = String(urlObj.searchParams.get('file') || '');
  const rootDir = path.join(UPLOADS_DIR, project);
  const full = path.resolve(rootDir, file);
  if (!full.toLowerCase().startsWith(rootDir.toLowerCase()) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Not found');
  }
  const ext = path.extname(full).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  fs.createReadStream(full).pipe(res);
}

async function handleUploadsDelete(res, urlObj) {
  const project = sanitizeSlug(urlObj.searchParams.get('project') || 'default-project');
  const file = String(urlObj.searchParams.get('file') || '');
  const all = urlObj.searchParams.get('all') === 'true';
  const rootDir = path.join(UPLOADS_DIR, project);
  if (all) {
    if (fs.existsSync(rootDir)) fs.rmSync(rootDir, { recursive: true, force: true });
  } else if (file) {
    const full = path.resolve(rootDir, file);
    if (full.toLowerCase().startsWith(rootDir.toLowerCase()) && fs.existsSync(full)) {
      fs.unlinkSync(full);
    }
  }
  sendJson(res, 200, { ok: true, project, files: listProjectUploads(project) });
}

// ---------------------------------------------------------------------------
// Planning Room (Back-and-Forth Architect Chat + Approve & Handoff)
// ---------------------------------------------------------------------------
const PLATFORM_BLUEPRINTS = {
  'pc-android': `TARGET PLATFORM: PC + Android Native APK & PWA (Cross-Platform)
- Build a responsive web application that works cleanly on BOTH Windows PC desktop screens AND Android phones (portrait & landscape), AND packages into a 1-click Native Android .apk in the Artifact Room!
- Use relative asset paths (./styles.css, ./app.js) with zero external CDN dependencies so it runs 100% offline inside both a PC browser AND a native Android WebView APK (file:///android_asset/www/index.html).
- Include mobile viewport meta with viewport-fit=cover, safe-area insets, large touch-friendly controls (>=48px tap targets), and keyboard shortcuts on PC.
- Include manifest.json and an offline service worker (sw.js) for PWA installability alongside native APK compilation.
- Store user data locally (localStorage/IndexedDB).`,
  pc: `TARGET PLATFORM: Windows PC Desktop Web / Local App
- Build a responsive desktop-optimized application with rich keyboard shortcuts, clean layout for wide displays, and zero external paid dependencies.`,
  android: `TARGET PLATFORM: Android Native APK (Mobile-First)
- Build a touch-optimized Android app with thumb-zone navigation (>=48px tap targets), viewport-fit=cover, relative asset paths (./styles.css, ./app.js), and zero CDN dependencies so it compiles cleanly into a real signed Android .apk in the Artifact Room and installs directly onto the user's Android phones via USB (ADB) or Wi-Fi!
- Native Android CLI (android.exe), ADB, Java 17, and Android SDK (API 35/36) are also installed on this PC if a pure Kotlin/Gradle project is requested.`,
};

function buildUploadsContextSummary(projectSlug) {
  const files = listProjectUploads(projectSlug);
  if (!files.length) return 'No reference files uploaded yet.';
  const lines = [`Uploaded reference files for "${projectSlug}" (${files.length} files, copied into _inputs/ on build):`];
  for (const f of files.slice(0, 40)) {
    lines.push(`- ${f.relPath} (${f.bytes} bytes${f.isImage ? ', image' : ''})`);
    if (f.isText && f.textPreview) {
      lines.push(`  excerpt: ${f.textPreview.replace(/\s+/g, ' ').slice(0, 260)}`);
    }
  }
  return lines.join('\n');
}

async function handlePlannerChat(req, res) {
  const send = startSse(res);
  const keepAlive = setInterval(() => {
    if (!res.writableEnded) res.write(': keepalive\n\n');
  }, 15000);
  try {
    const body = await readBody(req);
    const model = String(body.model || '').trim();
    const projectName = sanitizeSlug(body.projectName || 'my-app');
    const platform = PLATFORM_BLUEPRINTS[body.platform] ? body.platform : 'pc-android';
    const history = Array.isArray(body.messages) ? body.messages : [];
    const userMessage = String(body.prompt || '').trim();
    const installedSkills = listInstalledLabSkills().map((s) => `${s.id} (${s.description})`);
    const uploadsSummary = buildUploadsContextSummary(projectName);

    if (!model || !userMessage) {
      send('error', { message: 'Model and message are required.' });
      return res.end();
    }

    const plannerSystem = `You are the DeepSeek Lab PLANNING ROOM ARCHITECT.
Your job is to collaborate back-and-forth with the user BEFORE any code is written, so the Builder gets a crystal-clear, approved plan and all needed permissions/tools/skills upfront.

Current Project Folder: "${projectName}"
${PLATFORM_BLUEPRINTS[platform]}

Available Harness Tools/Permissions the user can grant:
- fs_list, fs_read (Read & inspect workspace files)
- fs_write (Create & edit project files)
- shell_exec (Run Node/Python checks, builds, and tests)
- ollama_inspect (Inspect local Ollama brains)
- claude_delegate (Delegate coding tasks to Claude Code on local Ollama)

Installed GitHub Skills available: ${installedSkills.length ? installedSkills.join('; ') : 'None installed yet'}

${uploadsSummary}

How to behave in the Planning Room:
1. Ask concise, practical clarifying questions (2-4 max at a time) if key details are still open.
2. Explicitly recommend which Tools/Permissions (e.g. fs_write, shell_exec, claude_delegate) and Skills should be turned ON so the build runs smoothly with zero interruptions.
3. Confirm how the app will work on the target platform (${platform === 'pc-android' ? 'both PC and Android phone' : platform}).
4. Whenever the user is ready (or asks for the final plan), present a crisp "## Approved Build Plan" with: Goal, Target Platform (PC/Android), Features, Files to Create, Permissions & Tools Needed, and Verification Steps.`;

    const messages = [
      { role: 'system', content: plannerSystem },
      ...history,
      { role: 'user', content: userMessage },
    ];

    const payload = {
      model,
      messages,
      stream: true,
      think: body.think !== false,
      options: { temperature: 0.5, num_ctx: 32768 },
    };

    let upstream = await fetch(`${OLLAMA_BASE}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (!upstream.ok) {
      const txt = await upstream.text();
      if (payload.think && /think/i.test(txt)) {
        delete payload.think;
        upstream = await fetch(`${OLLAMA_BASE}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
      } else {
        send('error', { message: `Ollama HTTP ${upstream.status}: ${txt}` });
        return res.end();
      }
    }

    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    const splitter = createThinkTagSplitter();
    let buf = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        let chunk;
        try { chunk = JSON.parse(line); } catch { continue; }
        const msg = chunk.message || {};
        if (msg.thinking) send('thinking_delta', { delta: msg.thinking });
        if (msg.content) {
          const sp = splitter(msg.content);
          if (sp.thinking) send('thinking_delta', { delta: sp.thinking });
          if (sp.content) send('content_delta', { delta: sp.content });
        }
      }
    }
    send('done', { ok: true });
  } catch (err) {
    send('error', { message: err.message });
  } finally {
    clearInterval(keepAlive);
    if (!res.writableEnded) res.end();
  }
}

async function handlePlannerApprove(req, res) {
  try {
    const body = await readBody(req);
    const workspace = body.workspace && fs.existsSync(body.workspace) ? body.workspace : DEFAULT_WORKSPACE;
    const projectName = sanitizeSlug(body.projectName || 'my-app');
    const platform = PLATFORM_BLUEPRINTS[body.platform] ? body.platform : 'pc-android';
    const planNotes = String(body.planNotes || '').trim();
    const transcript = Array.isArray(body.transcript) ? body.transcript : [];
    const grantedPlugins = Array.isArray(body.grantedPlugins) ? body.grantedPlugins : ['fs_list', 'fs_read', 'fs_write', 'shell_exec'];
    const grantedSkills = Array.isArray(body.grantedSkills) ? body.grantedSkills : [];

    const projectDir = path.join(workspace, projectName);
    fs.mkdirSync(projectDir, { recursive: true });

    // Copy any uploaded files/folders/pictures into <project>/_inputs/
    const uploadSrc = path.join(UPLOADS_DIR, projectName);
    const copiedInputs = [];
    if (fs.existsSync(uploadSrc)) {
      const inputsDir = path.join(projectDir, '_inputs');
      fs.mkdirSync(inputsDir, { recursive: true });
      for (const f of walkFiles(uploadSrc)) {
        const target = path.join(inputsDir, f.relPath);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(f.fullPath, target);
        copiedInputs.push(`_inputs/${f.relPath}`);
      }
    }

    // Write PROJECT_NOTES.md into the project so Artifact Room always has rich notes
    const transcriptMd = transcript
      .map((m) => `### ${m.role === 'user' ? 'User' : 'Planning Architect'}\n${m.content}`)
      .join('\n\n');

    const notesContent = `# Project Notes — ${projectName}

- **Approved:** ${new Date().toISOString()}
- **Target Platform:** ${platform}
- **Granted Tools/Permissions:** ${grantedPlugins.join(', ')}
- **Granted GitHub Skills:** ${grantedSkills.length ? grantedSkills.join(', ') : 'None'}
- **Uploaded Input Files (${copiedInputs.length}):** ${copiedInputs.length ? copiedInputs.join(', ') : 'None'}

---

## Approved Build Plan & Specifications
${planNotes || '(See planning transcript below)'}

---

## Platform Blueprint
${PLATFORM_BLUEPRINTS[platform]}

---

## Planning Room Discussion Log
${transcriptMd || '(No transcript recorded)'}
`;
    const notesPath = path.join(projectDir, 'PROJECT_NOTES.md');
    fs.writeFileSync(notesPath, notesContent, 'utf8');

    const builderPrompt = `Build the approved project inside the folder "${projectName}/" in the active workspace.

${PLATFORM_BLUEPRINTS[platform]}

APPROVED BUILD PLAN:
${planNotes || transcript.slice(-2).map((m) => m.content).join('\n\n')}

${copiedInputs.length ? `USER UPLOADED INPUT FILES (already placed inside ${projectName}/_inputs/):\n${copiedInputs.map((p) => `- ${projectName}/${p}`).join('\n')}\nRead and use any relevant uploaded notes, files, or pictures from ${projectName}/_inputs/.` : ''}

INSTRUCTIONS:
1. Use your enabled tools (${grantedPlugins.join(', ')}) to create all necessary files inside "${projectName}/" (keep "${projectName}/PROJECT_NOTES.md" updated with a final summary of what you built and how to use it on PC and Android).
2. If Target Platform includes Android or PC+Android, include a responsive mobile+desktop UI, manifest.json, SVG/PNG icon, and offline sw.js service worker so it installs cleanly on both PC and Android.
3. Verify your code syntax (e.g. node --check on JS files) with shell_exec before finishing, and report the exact files created.`;

    sendJson(res, 200, {
      ok: true,
      projectName,
      projectDir,
      notesPath,
      copiedInputs,
      builderPrompt,
    });
  } catch (err) {
    sendJson(res, 500, { error: err.message });
  }
}

// ---------------------------------------------------------------------------
// Artifact Room (Built Projects Browser, Live PC/Android Preview & Zip Export)
// ---------------------------------------------------------------------------
function isNoteFile(relPath) {
  const lower = relPath.toLowerCase();
  const base = path.basename(lower);
  return (
    base === 'project_notes.md' ||
    base === 'build_session_log.md' ||
    base === 'readme.md' ||
    base === 'notes.md' ||
    base === 'notes.txt' ||
    lower.endsWith('.md')
  );
}

function scanWorkspaceArtifacts(workspace) {
  const root = workspace && fs.existsSync(workspace) ? workspace : DEFAULT_WORKSPACE;
  if (!fs.existsSync(root)) return [];
  const lanIp = getLanIpv4();

  const entries = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.'));
  return entries
    .map((dir) => {
      const full = path.join(root, dir.name);
      const files = walkFiles(full);
      const totalBytes = files.reduce((s, f) => s + f.bytes, 0);
      const rels = new Set(files.map((f) => f.relPath.toLowerCase()));
      const hasIndexHtml = rels.has('index.html');
      const hasManifest = rels.has('manifest.json') || rels.has('manifest.webmanifest');
      const hasServiceWorker = rels.has('sw.js') || rels.has('service-worker.js');
      const hasAndroidDir = fs.existsSync(path.join(full, 'android')) || rels.has('capacitor.config.json') || fs.existsSync(path.join(full, 'gradlew.bat'));
      const apkFile = files.find((f) => f.relPath.toLowerCase().endsWith('.apk'));
      const notesFiles = files.filter((f) => isNoteFile(f.relPath)).map((f) => f.relPath);
      const newestMs = files.reduce((m, f) => Math.max(m, Date.parse(f.updatedAt) || 0), fs.statSync(full).mtimeMs);

      let platformTag = 'PC + APK Buildable';
      if (apkFile) platformTag = 'PC + Android APK Built ✓';
      else if (hasAndroidDir) platformTag = 'Android Native Gradle';
      else if (hasManifest || hasServiceWorker) platformTag = 'PC + Android PWA';

      return {
        name: dir.name,
        path: full,
        fileCount: files.length,
        totalBytes,
        updatedAt: new Date(newestMs).toISOString(),
        hasIndexHtml,
        hasManifest,
        hasServiceWorker,
        hasAndroidDir,
        apkRelPath: apkFile ? apkFile.relPath : null,
        apkBytes: apkFile ? apkFile.bytes : 0,
        apkDownloadUrl: apkFile ? `/api/android/download-apk?project=${encodeURIComponent(dir.name)}` : null,
        lanApkUrl: apkFile ? `http://${lanIp}:${PORT}/api/android/download-apk?project=${encodeURIComponent(dir.name)}` : null,
        platformTag,
        notesFiles,
        files: files.map(({ relPath, bytes, updatedAt }) => ({ relPath, bytes, updatedAt })),
        previewUrl: hasIndexHtml ? `/preview/${encodeURIComponent(dir.name)}/index.html` : null,
        lanPreviewUrl: hasIndexHtml ? `http://${lanIp}:${PORT}/preview/${encodeURIComponent(dir.name)}/index.html` : null,
      };
    })
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
}

async function handleArtifactsList(res, urlObj) {
  const workspace = urlObj.searchParams.get('workspace') || DEFAULT_WORKSPACE;
  sendJson(res, 200, {
    workspace,
    lanIp: getLanIpv4(),
    port: PORT,
    projects: scanWorkspaceArtifacts(workspace),
  });
}

async function handleArtifactsFile(res, urlObj) {
  const workspace = urlObj.searchParams.get('workspace') || DEFAULT_WORKSPACE;
  const project = String(urlObj.searchParams.get('project') || '');
  const file = String(urlObj.searchParams.get('file') || '');
  const projDir = path.resolve(workspace, project);
  const full = path.resolve(projDir, file);
  if (!full.toLowerCase().startsWith(projDir.toLowerCase()) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    return sendJson(res, 404, { error: 'File not found' });
  }
  const content = fs.readFileSync(full, 'utf8');
  sendJson(res, 200, { project, file, bytes: Buffer.byteLength(content, 'utf8'), content: content.slice(0, 150000) });
}

async function handleArtifactsSaveNotes(req, res) {
  try {
    const body = await readBody(req);
    const workspace = body.workspace && fs.existsSync(body.workspace) ? body.workspace : DEFAULT_WORKSPACE;
    const project = String(body.project || '').replace(/[^a-zA-Z0-9._-]/g, '');
    const content = String(body.content || '');
    if (!project) return sendJson(res, 400, { error: 'Project name required' });
    const projDir = path.join(workspace, project);
    fs.mkdirSync(projDir, { recursive: true });
    const target = path.join(projDir, 'PROJECT_NOTES.md');
    fs.writeFileSync(target, content, 'utf8');
    sendJson(res, 200, { ok: true, path: target });
  } catch (err) {
    sendJson(res, 500, { error: err.message });
  }
}

function createZipArchive(sourceDir, zipPath) {
  return new Promise((resolve, reject) => {
    const isWin = process.platform === 'win32';
    const cmd = isWin ? 'powershell.exe' : 'zip';
    const args = isWin
      ? [
          '-NoProfile',
          '-Command',
          `Compress-Archive -Path "${sourceDir}\\*" -DestinationPath "${zipPath}" -Force`,
        ]
      : ['-r', zipPath, '.'];
    const child = spawn(cmd, args, { cwd: isWin ? undefined : sourceDir, windowsHide: true });
    let err = '';
    child.stderr.on('data', (d) => (err += d.toString()));
    child.on('close', (code) => {
      if (code === 0 && fs.existsSync(zipPath)) resolve(zipPath);
      else reject(new Error(err || `Zip failed with exit code ${code}`));
    });
    child.on('error', reject);
  });
}

async function handleArtifactsDownload(res, urlObj) {
  const workspace = urlObj.searchParams.get('workspace') || DEFAULT_WORKSPACE;
  const project = String(urlObj.searchParams.get('project') || '').replace(/[^a-zA-Z0-9._-]/g, '');
  const mode = String(urlObj.searchParams.get('mode') || 'full'); // full | project | notes
  const projDir = path.resolve(workspace, project);

  if (!project || !fs.existsSync(projDir) || !fs.statSync(projDir).isDirectory()) {
    return sendJson(res, 404, { error: `Project "${project}" not found` });
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-artifact-'));
  const stageDir = path.join(tmpRoot, 'stage');
  fs.mkdirSync(stageDir, { recursive: true });

  try {
    const allFiles = walkFiles(projDir);
    let copied = 0;

    if (mode === 'notes') {
      for (const f of allFiles) {
        if (isNoteFile(f.relPath)) {
          const dest = path.join(stageDir, f.relPath);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.copyFileSync(f.fullPath, dest);
          copied++;
        }
      }
      if (copied === 0) {
        fs.writeFileSync(
          path.join(stageDir, 'PROJECT_NOTES.md'),
          `# Project Notes — ${project}\n\nExported from DeepSeek Lab Artifact Room on ${new Date().toISOString()}.\n\nFiles in project:\n${allFiles.map((f) => `- ${f.relPath} (${f.bytes} bytes)`).join('\n')}\n`,
          'utf8'
        );
        copied = 1;
      }
    } else if (mode === 'project') {
      for (const f of allFiles) {
        const lower = f.relPath.toLowerCase();
        if (lower === 'project_notes.md' || lower === 'build_session_log.md' || lower.startsWith('_inputs/')) continue;
        const dest = path.join(stageDir, f.relPath);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(f.fullPath, dest);
        copied++;
      }
    } else {
      // full bundle: project + notes + auto-generated manifest summary if no PROJECT_NOTES.md exists
      for (const f of allFiles) {
        const dest = path.join(stageDir, f.relPath);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(f.fullPath, dest);
        copied++;
      }
      if (!fs.existsSync(path.join(stageDir, 'PROJECT_NOTES.md'))) {
        fs.writeFileSync(
          path.join(stageDir, 'PROJECT_NOTES.md'),
          `# Project Notes — ${project}\n\nPackaged on ${new Date().toISOString()} from DeepSeek Lab Artifact Room.\n\n## Included Files (${allFiles.length})\n${allFiles.map((f) => `- ${f.relPath} (${f.bytes} bytes)`).join('\n')}\n`,
          'utf8'
        );
      }
    }

    if (copied === 0) {
      return sendJson(res, 400, { error: 'No matching files to package for this mode.' });
    }

    const zipName = `${project}-${mode === 'full' ? 'full-bundle' : mode === 'project' ? 'project-only' : 'notes-only'}.zip`;
    const zipPath = path.join(tmpRoot, zipName);
    await createZipArchive(stageDir, zipPath);

    const zipBuf = fs.readFileSync(zipPath);
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${zipName}"`,
      'Content-Length': zipBuf.length,
      'Cache-Control': 'no-store',
    });
    res.end(zipBuf);
  } catch (err) {
    sendJson(res, 500, { error: err.message });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function servePreview(req, res, pathname, urlObj) {
  const workspace = urlObj.searchParams.get('workspace') || DEFAULT_WORKSPACE;
  const sub = decodeURIComponent(pathname.slice('/preview/'.length));
  const parts = sub.split('/').filter(Boolean);
  if (!parts.length) {
    res.writeHead(404);
    return res.end('No project specified');
  }
  const project = parts[0];
  const rel = parts.slice(1).join('/') || 'index.html';
  const projDir = path.resolve(workspace, project);
  const full = path.resolve(projDir, rel);
  if (!full.toLowerCase().startsWith(projDir.toLowerCase()) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Preview file not found');
  }
  const ext = path.extname(full).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  fs.createReadStream(full).pipe(res);
}

// ---------------------------------------------------------------------------
// Native Android APK Compiler (aapt2 + javac + d8 + zipalign + apksigner)
// & Multi-Phone USB/ADB Installer
// ---------------------------------------------------------------------------
function runProc(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const isBat = /\.(bat|cmd)$/i.test(cmd);
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env || buildAugmentedEnv(),
      shell: isBat,
      windowsHide: true,
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => {
      const s = d.toString();
      out += s;
      opts.onLog?.(s);
    });
    child.stderr.on('data', (d) => {
      const s = d.toString();
      err += s;
      opts.onLog?.(s);
    });
    child.on('close', (code) => {
      if (code === 0) resolve({ out, err });
      else reject(new Error(`${path.basename(cmd)} failed (code ${code}): ${(err || out).slice(-900)}`));
    });
    child.on('error', reject);
  });
}

function makeAndroidAppIconPng(destPng, labelChar = 'D') {
  const safeChar = String(labelChar || 'D').slice(0, 1).toUpperCase().replace(/[^A-Z0-9]/g, 'A');
  const script = `Add-Type -AssemblyName System.Drawing; $b = New-Object System.Drawing.Bitmap(192,192); $g = [System.Drawing.Graphics]::FromImage($b); $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias; $br = New-Object System.Drawing.Drawing2D.LinearGradientBrush((New-Object System.Drawing.Rectangle(0,0,192,192)), [System.Drawing.Color]::FromArgb(255,10,20,46), [System.Drawing.Color]::FromArgb(255,20,65,140), 45); $g.FillRectangle($br, 0, 0, 192, 192); $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255,56,189,248), 8); $g.DrawEllipse($pen, 16, 16, 160, 160); $font = New-Object System.Drawing.Font('Segoe UI', 82, [System.Drawing.FontStyle]::Bold); $sf = New-Object System.Drawing.StringFormat; $sf.Alignment = [System.Drawing.StringAlignment]::Center; $sf.LineAlignment = [System.Drawing.StringAlignment]::Center; $g.DrawString('${safeChar}', $font, [System.Drawing.Brushes]::White, (New-Object System.Drawing.RectangleF(0,0,192,192)), $sf); $g.Dispose(); $b.Save('${destPng.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png); $b.Dispose()`;
  execFileSync('powershell.exe', ['-NoProfile', '-Command', script], { windowsHide: true, timeout: 10000 });
}

async function ensureDebugKeystore(andEnv) {
  const ksDir = path.join(os.homedir(), '.android');
  fs.mkdirSync(ksDir, { recursive: true });
  const ksPath = path.join(ksDir, 'deepseek-lab-debug.keystore');
  if (fs.existsSync(ksPath)) return ksPath;
  const keytool = path.join(andEnv.javaHome, 'bin', 'keytool.exe');
  await runProc(keytool, [
    '-genkeypair',
    '-v',
    '-keystore',
    ksPath,
    '-storepass',
    'android',
    '-alias',
    'androiddebugkey',
    '-keypass',
    'android',
    '-keyalg',
    'RSA',
    '-keysize',
    '2048',
    '-validity',
    '10000',
    '-dname',
    'CN=DeepSeek Lab,O=Local,C=US',
  ]);
  return ksPath;
}

async function handleAndroidStatus(res) {
  const andEnv = detectAndroidEnv();
  const devices = listConnectedAndroidDevices();
  sendJson(res, 200, {
    ...andEnv,
    devices,
  });
}

async function handleAndroidBuildApk(req, res) {
  const send = startSse(res);
  const keepAlive = setInterval(() => {
    if (!res.writableEnded) res.write(': keepalive\n\n');
  }, 10000);

  let tmpDir = null;
  try {
    const body = await readBody(req);
    const workspace = body.workspace && fs.existsSync(body.workspace) ? body.workspace : DEFAULT_WORKSPACE;
    const project = String(body.project || '').replace(/[^a-zA-Z0-9._-]/g, '');
    const customAppName = String(body.appName || '').trim();
    const projDir = path.resolve(workspace, project);

    if (!project || !fs.existsSync(projDir)) {
      send('error', { message: `Project folder "${project}" not found.` });
      return res.end();
    }

    const andEnv = detectAndroidEnv();
    if (!andEnv.apkReady) {
      send('error', { message: 'Android SDK build-tools or JDK 17 not found on this machine.' });
      return res.end();
    }

    const outApkName = `${project}-android.apk`;
    const finalApkPath = path.join(projDir, outApkName);
    const safePkgSeg = project.toLowerCase().replace(/[^a-z0-9]/g, '') || 'app';
    const pkgSeg = /^[0-9]/.test(safePkgSeg) ? `app${safePkgSeg}` : safePkgSeg;
    const packageName = `com.deepseeks.lab.${pkgSeg}`;
    const appTitle =
      customAppName ||
      project
        .replace(/[-_]+/g, ' ')
        .replace(/\b\w/g, (c) => c.toUpperCase());

    // Case 1: Native Gradle Android project (has gradlew.bat)
    const gradleRoot = fs.existsSync(path.join(projDir, 'gradlew.bat'))
      ? projDir
      : fs.existsSync(path.join(projDir, 'android', 'gradlew.bat'))
        ? path.join(projDir, 'android')
        : null;

    if (gradleRoot) {
      send('apk_log', { step: 'gradle', message: `Detected native Gradle project at ${gradleRoot} — running assembleDebug…` });
      await runProc(path.join(gradleRoot, 'gradlew.bat'), ['assembleDebug'], {
        cwd: gradleRoot,
        onLog: (chunk) => send('apk_log', { step: 'gradle', message: chunk.trim() }),
      });
      const built = walkFiles(path.join(gradleRoot, 'app', 'build', 'outputs', 'apk')).find((f) =>
        f.relPath.endsWith('.apk')
      );
      if (!built) throw new Error('Gradle succeeded but no .apk found in app/build/outputs/apk');
      fs.copyFileSync(built.fullPath, finalApkPath);
      const stat = fs.statSync(finalApkPath);
      send('apk_done', {
        project,
        packageName,
        apkFile: outApkName,
        apkPath: finalApkPath,
        bytes: stat.size,
        downloadUrl: `/api/android/download-apk?project=${encodeURIComponent(project)}`,
        lanApkUrl: `http://${getLanIpv4()}:${PORT}/api/android/download-apk?project=${encodeURIComponent(project)}`,
      });
      return res.end();
    }

    // Case 2: Compile any HTML/CSS/JS/PWA project into a fast, signed Native Android WebView APK!
    if (!fs.existsSync(path.join(projDir, 'index.html'))) {
      send('error', { message: `Project "${project}" has neither index.html nor gradlew.bat to build an APK from.` });
      return res.end();
    }

    send('apk_log', { step: 'prep', message: `Packaging "${appTitle}" (${packageName}) with Android SDK API ${andEnv.platformApi} + JDK 17…` });

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-apk-'));
    const assetsWww = path.join(tmpDir, 'assets', 'www');
    const resDir = path.join(tmpDir, 'res', 'mipmap-xxhdpi');
    const compiledResDir = path.join(tmpDir, 'compiled_res');
    const genDir = path.join(tmpDir, 'gen');
    const srcDir = path.join(tmpDir, 'src', ...packageName.split('.'));
    const classesDir = path.join(tmpDir, 'classes');
    const dexDir = path.join(tmpDir, 'dex');

    for (const d of [assetsWww, resDir, compiledResDir, genDir, srcDir, classesDir, dexDir]) {
      fs.mkdirSync(d, { recursive: true });
    }

    // 1. Copy clean web app assets into assets/www/
    const appFiles = walkFiles(projDir).filter((f) => {
      const lower = f.relPath.toLowerCase();
      return (
        !lower.endsWith('.apk') &&
        lower !== 'project_notes.md' &&
        lower !== 'build_session_log.md' &&
        !lower.startsWith('_inputs/') &&
        !lower.startsWith('android/')
      );
    });
    for (const f of appFiles) {
      const dst = path.join(assetsWww, f.relPath);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(f.fullPath, dst);
    }
    send('apk_log', { step: 'assets', message: `Bundled ${appFiles.length} app asset(s) into Android APK assets/www/` });

    // 2. Launcher Icon (use project's icon PNG if available, otherwise render crisp 192x192 PNG)
    const iconDest = path.join(resDir, 'ic_launcher.png');
    const customIcon = appFiles.find((f) => /(^|\/)(icon|logo|ic_launcher).*\.png$/i.test(f.relPath));
    if (customIcon) {
      fs.copyFileSync(customIcon.fullPath, iconDest);
    } else {
      makeAndroidAppIconPng(iconDest, appTitle[0] || 'D');
    }

    // 3. Write AndroidManifest.xml
    const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
    const manifestPath = path.join(tmpDir, 'AndroidManifest.xml');
    fs.writeFileSync(
      manifestPath,
      `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    package="${packageName}"
    android:versionCode="1"
    android:versionName="1.0">
    <uses-sdk android:minSdkVersion="24" android:targetSdkVersion="${andEnv.platformApi}" />
    <uses-permission android:name="android.permission.INTERNET" />
    <uses-permission android:name="android.permission.VIBRATE" />
    <uses-permission android:name="android.permission.WAKE_LOCK" />
    <application
        android:label="${xmlEsc(appTitle)}"
        android:icon="@mipmap/ic_launcher"
        android:hardwareAccelerated="true"
        android:usesCleartextTraffic="true"
        android:theme="@android:style/Theme.Material.NoActionBar">
        <activity
            android:name=".MainActivity"
            android:exported="true"
            android:configChanges="orientation|screenSize|keyboardHidden|screenLayout|smallestScreenSize">
            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>
        </activity>
    </application>
</manifest>
`,
      'utf8'
    );

    // 4. Write native MainActivity.java (WebView host with Audio, LocalStorage, Back Nav & Fullscreen Dark Bars)
    const mainJava = path.join(srcDir, 'MainActivity.java');
    fs.writeFileSync(
      mainJava,
      `package ${packageName};

import android.app.Activity;
import android.graphics.Color;
import android.os.Bundle;
import android.view.Window;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

public class MainActivity extends Activity {
    private WebView webView;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        Window w = getWindow();
        w.setStatusBarColor(Color.parseColor("#0a0e13"));
        w.setNavigationBarColor(Color.parseColor("#0a0e13"));

        webView = new WebView(this);
        webView.setBackgroundColor(Color.parseColor("#0a0e13"));
        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(true);
        s.setAllowFileAccessFromFileURLs(true);
        s.setAllowUniversalAccessFromFileURLs(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);

        webView.setWebViewClient(new WebViewClient());
        webView.setWebChromeClient(new WebChromeClient());
        setContentView(webView);
        webView.loadUrl("file:///android_asset/www/index.html");
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }
}
`,
      'utf8'
    );

    // 5. aapt2 compile + link
    const aapt2 = path.join(andEnv.buildToolsDir, 'aapt2.exe');
    const resZip = path.join(compiledResDir, 'res.zip');
    const unsignedApk = path.join(tmpDir, 'unsigned.apk');
    const alignedApk = path.join(tmpDir, 'aligned.apk');

    send('apk_log', { step: 'aapt2', message: 'Compiling Android resources & manifest with aapt2…' });
    await runProc(aapt2, ['compile', '--dir', path.join(tmpDir, 'res'), '-o', resZip]);
    await runProc(aapt2, [
      'link',
      '-o',
      unsignedApk,
      '-I',
      andEnv.platformJar,
      '--manifest',
      manifestPath,
      '-A',
      path.join(tmpDir, 'assets'),
      '--java',
      genDir,
      '--min-sdk-version',
      '24',
      '--target-sdk-version',
      String(andEnv.platformApi),
      resZip,
    ]);

    // 6. javac compile MainActivity.java + generated R.java
    send('apk_log', { step: 'javac', message: 'Compiling native MainActivity.java with JDK 17…' });
    const javac = path.join(andEnv.javaHome, 'bin', 'javac.exe');
    const rJava = path.join(genDir, ...packageName.split('.'), 'R.java');
    const javaInputs = fs.existsSync(rJava) ? [mainJava, rJava] : [mainJava];
    await runProc(javac, ['--release', '11', '-classpath', andEnv.platformJar, '-d', classesDir, ...javaInputs]);

    // 7. d8 -> classes.dex
    send('apk_log', { step: 'd8', message: 'Converting Java bytecode to Android classes.dex with d8…' });
    const d8 = path.join(andEnv.buildToolsDir, 'd8.bat');
    const classFiles = walkFiles(classesDir)
      .filter((f) => f.relPath.endsWith('.class'))
      .map((f) => f.fullPath);
    await runProc(d8, ['--min-api', '24', '--lib', andEnv.platformJar, '--output', dexDir, ...classFiles]);

    // 8. Add classes.dex into unsigned.apk using JDK jar tool
    send('apk_log', { step: 'pack', message: 'Injecting classes.dex into APK archive…' });
    const jarBin = path.join(andEnv.javaHome, 'bin', 'jar.exe');
    await runProc(jarBin, ['uf', unsignedApk, '-C', dexDir, 'classes.dex']);

    // 9. zipalign + apksigner
    send('apk_log', { step: 'sign', message: 'Aligning & signing APK with local debug keystore…' });
    const zipalign = path.join(andEnv.buildToolsDir, 'zipalign.exe');
    const apksigner = path.join(andEnv.buildToolsDir, 'apksigner.bat');
    const ksPath = await ensureDebugKeystore(andEnv);
    await runProc(zipalign, ['-f', '-p', '4', unsignedApk, alignedApk]);
    await runProc(apksigner, [
      'sign',
      '--ks',
      ksPath,
      '--ks-pass',
      'pass:android',
      '--key-pass',
      'pass:android',
      '--ks-key-alias',
      'androiddebugkey',
      '--out',
      finalApkPath,
      alignedApk,
    ]);
    await runProc(apksigner, ['verify', finalApkPath]);

    const stat = fs.statSync(finalApkPath);
    send('apk_done', {
      project,
      packageName,
      appTitle,
      apkFile: outApkName,
      apkPath: finalApkPath,
      bytes: stat.size,
      downloadUrl: `/api/android/download-apk?project=${encodeURIComponent(project)}`,
      lanApkUrl: `http://${getLanIpv4()}:${PORT}/api/android/download-apk?project=${encodeURIComponent(project)}`,
    });
  } catch (err) {
    send('error', { message: err.message });
  } finally {
    clearInterval(keepAlive);
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    if (!res.writableEnded) res.end();
  }
}

async function handleAndroidDownloadApk(res, urlObj) {
  const workspace = urlObj.searchParams.get('workspace') || DEFAULT_WORKSPACE;
  const project = String(urlObj.searchParams.get('project') || '').replace(/[^a-zA-Z0-9._-]/g, '');
  const projDir = path.resolve(workspace, project);
  if (!project || !fs.existsSync(projDir)) return sendJson(res, 404, { error: 'Project not found' });
  const apk = walkFiles(projDir).find((f) => f.relPath.toLowerCase().endsWith('.apk'));
  if (!apk) return sendJson(res, 404, { error: 'No built APK found yet. Click "Build Native Android (.apk)" first.' });
  const buf = fs.readFileSync(apk.fullPath);
  const name = path.basename(apk.fullPath);
  res.writeHead(200, {
    'Content-Type': 'application/vnd.android.package-archive',
    'Content-Disposition': `attachment; filename="${name}"`,
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
  });
  res.end(buf);
}

async function handleAndroidInstallUsb(req, res) {
  try {
    const body = await readBody(req);
    const workspace = body.workspace && fs.existsSync(body.workspace) ? body.workspace : DEFAULT_WORKSPACE;
    const project = String(body.project || '').replace(/[^a-zA-Z0-9._-]/g, '');
    const serial = String(body.serial || '').trim(); // empty or 'all' installs to all connected phones
    const andEnv = detectAndroidEnv();
    if (!andEnv.adbBin) return sendJson(res, 500, { error: 'adb.exe not found' });

    const projDir = path.resolve(workspace, project);
    const apk = walkFiles(projDir).find((f) => f.relPath.toLowerCase().endsWith('.apk'));
    if (!apk) return sendJson(res, 404, { error: 'Build the APK first before installing to phone.' });

    const devices = listConnectedAndroidDevices().filter((d) => d.state === 'device');
    const targets = serial && serial !== 'all' ? devices.filter((d) => d.serial === serial) : devices;
    if (!targets.length) {
      return sendJson(res, 400, {
        error:
          'No authorized Android phone detected over USB. Plug in your phone, turn on USB Debugging (Settings → Developer Options), and tap "Allow USB debugging" on your phone screen.',
      });
    }

    const safePkgSeg = project.toLowerCase().replace(/[^a-z0-9]/g, '') || 'app';
    const pkgSeg = /^[0-9]/.test(safePkgSeg) ? `app${safePkgSeg}` : safePkgSeg;
    const packageName = `com.deepseeks.lab.${pkgSeg}`;

    const results = [];
    for (const dev of targets) {
      try {
        const inst = await runProc(andEnv.adbBin, ['-s', dev.serial, 'install', '-r', apk.fullPath]);
        // Try launching the app immediately on the phone!
        await runProc(andEnv.adbBin, ['-s', dev.serial, 'shell', 'am', 'start', '-n', `${packageName}/.MainActivity`]).catch(() => {});
        results.push({ serial: dev.serial, model: dev.model, ok: true, output: (inst.out + inst.err).trim() });
      } catch (e) {
        results.push({ serial: dev.serial, model: dev.model, ok: false, error: e.message });
      }
    }

    sendJson(res, 200, { ok: results.every((r) => r.ok), installedCount: results.filter((r) => r.ok).length, results });
  } catch (err) {
    sendJson(res, 500, { error: err.message });
  }
}

// ---------------------------------------------------------------------------
// Static File Serving
// ---------------------------------------------------------------------------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const full = path.resolve(PUBLIC_DIR, '.' + rel);
  if (!full.startsWith(PUBLIC_DIR) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  const ext = path.extname(full).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': 'no-store',
  });
  fs.createReadStream(full).pipe(res);
}

// ---------------------------------------------------------------------------
// Main HTTP Server
// ---------------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url || '/', `http://${req.headers.host || `${HOST}:${PORT}`}`);
  const { pathname } = urlObj;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    return res.end();
  }

  try {
    if (req.method === 'GET' && pathname === '/api/status') {
      return await handleStatus(res, urlObj);
    }
    if (req.method === 'POST' && pathname === '/api/ollama/show') {
      return await handleOllamaShow(req, res);
    }
    if (req.method === 'POST' && pathname === '/api/ollama/pull') {
      return await handleOllamaPull(req, res);
    }
    if (req.method === 'POST' && pathname === '/api/harness/run') {
      return await handleHarnessRun(req, res);
    }
    if (req.method === 'GET' && pathname === '/api/sessions') {
      return sendJson(res, 200, { sessions: listSessions() });
    }
    if (req.method === 'GET' && pathname.startsWith('/api/sessions/')) {
      const id = decodeURIComponent(pathname.slice('/api/sessions/'.length));
      return sendJson(res, 200, { id, events: readSessionEvents(id) });
    }
    if (req.method === 'DELETE' && pathname.startsWith('/api/sessions/')) {
      const id = decodeURIComponent(pathname.slice('/api/sessions/'.length));
      const f = sessionFile(id);
      if (fs.existsSync(f)) fs.unlinkSync(f);
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'POST' && pathname === '/api/claude/test-anthropic') {
      return await handleClaudeTestAnthropic(req, res);
    }
    if (req.method === 'POST' && pathname === '/api/claude/run') {
      return await handleClaudeRun(req, res);
    }
    if (req.method === 'POST' && pathname === '/api/config/generate') {
      return await handleGenerateDshConfig(req, res);
    }
    if (req.method === 'GET' && pathname === '/api/github/local') {
      return await handleGithubLocal(res);
    }
    if (req.method === 'GET' && pathname === '/api/github/search') {
      return await handleGithubSearch(res, urlObj);
    }
    if (req.method === 'GET' && pathname === '/api/github/inspect') {
      return await handleGithubInspect(res, urlObj);
    }
    if (req.method === 'POST' && pathname === '/api/github/install-skill') {
      return await handleGithubInstallSkill(req, res);
    }
    if (req.method === 'POST' && pathname === '/api/github/clone') {
      return await handleGithubClone(req, res);
    }
    if (req.method === 'DELETE' && pathname.startsWith('/api/github/skills/')) {
      const id = decodeURIComponent(pathname.slice('/api/github/skills/'.length));
      return await handleDeleteSkill(res, id);
    }
    if (req.method === 'GET' && pathname === '/api/uploads') {
      return await handleUploadsList(res, urlObj);
    }
    if (req.method === 'POST' && pathname === '/api/uploads') {
      return await handleUploadsSave(req, res);
    }
    if (req.method === 'GET' && pathname === '/api/uploads/raw') {
      return await handleUploadsRaw(res, urlObj);
    }
    if (req.method === 'DELETE' && pathname === '/api/uploads') {
      return await handleUploadsDelete(res, urlObj);
    }
    if (req.method === 'POST' && pathname === '/api/planner/chat') {
      return await handlePlannerChat(req, res);
    }
    if (req.method === 'POST' && pathname === '/api/planner/approve') {
      return await handlePlannerApprove(req, res);
    }
    if (req.method === 'GET' && pathname === '/api/artifacts') {
      return await handleArtifactsList(res, urlObj);
    }
    if (req.method === 'GET' && pathname === '/api/artifacts/file') {
      return await handleArtifactsFile(res, urlObj);
    }
    if (req.method === 'POST' && pathname === '/api/artifacts/save-notes') {
      return await handleArtifactsSaveNotes(req, res);
    }
    if (req.method === 'GET' && pathname === '/api/artifacts/download') {
      return await handleArtifactsDownload(res, urlObj);
    }
    if (req.method === 'GET' && pathname === '/api/android/status') {
      return await handleAndroidStatus(res);
    }
    if (req.method === 'POST' && pathname === '/api/android/build-apk') {
      return await handleAndroidBuildApk(req, res);
    }
    if (req.method === 'GET' && pathname === '/api/android/download-apk') {
      return await handleAndroidDownloadApk(res, urlObj);
    }
    if (req.method === 'POST' && pathname === '/api/android/install-usb') {
      return await handleAndroidInstallUsb(req, res);
    }
    if (req.method === 'GET' && pathname.startsWith('/preview/')) {
      return servePreview(req, res, pathname, urlObj);
    }
    serveStatic(req, res, pathname);
  } catch (err) {
    sendJson(res, 500, { error: err.message });
  }
});

// Disable request timeout so multi-GB Ollama pulls & long reasoning runs never drop mid-stream
server.requestTimeout = 0;
server.keepAliveTimeout = 0;

server.listen(PORT, HOST, () => {
  const lanIp = getLanIpv4();
  console.log(`\n  DEEPSEEK LAB // INTO THE UNKNOWN`);
  console.log(`  PC Web UI:      http://127.0.0.1:${PORT}`);
  console.log(`  Android Wi-Fi:  http://${lanIp}:${PORT}`);
  console.log(`  Ollama API:     ${OLLAMA_BASE}`);
  console.log(`  Workspace:      ${DEFAULT_WORKSPACE}\n`);
});
