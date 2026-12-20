import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const ENV_PATH = path.resolve(process.cwd(), '.env');
const EXAMPLE_PATH = path.resolve(process.cwd(), '.env.example');

const ENDPOINTS = [
  { label: 'Singapore (ap-southeast-1)', url: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1' },
  { label: 'Beijing (cn-beijing)', url: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
];

const PREFERRED_MODELS = [
  'qwen3-32b',
  'qwen3-235b-a22b',
  'deepseek-v3',
  'deepseek-v3-0324',
  'qwen3-30b-a3b',
  'qwen3-14b',
];

function readClipboard(): string {
  try {
    return execSync('pbpaste', { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

function promptHidden(promptText: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: true,
    });

    const stdin = process.stdin;
    const origWrite = (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput.bind(rl);
    let muted = false;

    (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (str: string) => {
      if (muted) {
        if (str.includes('\n') || str.includes('\r')) {
          origWrite('\n');
        } else {
          origWrite('*');
        }
        return;
      }
      origWrite(str);
    };

    process.stdout.write(promptText);
    muted = true;
    rl.question('', (answer) => {
      muted = false;
      stdin.pause();
      rl.close();
      resolve(answer.trim());
    });
  });
}

async function probeEndpoint(
  baseUrl: string,
  apiKey: string,
): Promise<{ ok: boolean; status: number; modelIds: string[] }> {
  try {
    const res = await fetch(`${baseUrl}/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return { ok: false, status: res.status, modelIds: [] };
    }
    const data = (await res.json()) as { data?: Array<{ id?: string }> };
    const modelIds = (data.data ?? []).map((m) => m.id).filter((id): id is string => Boolean(id)).sort();
    return { ok: true, status: res.status, modelIds };
  } catch {
    return { ok: false, status: 0, modelIds: [] };
  }
}

function pickModel(currentModel: string | undefined, availableIds: string[]): string | undefined {
  if (availableIds.length === 0) return currentModel;
  if (currentModel && availableIds.includes(currentModel)) return currentModel;
  for (const preferred of PREFERRED_MODELS) {
    if (availableIds.includes(preferred)) return preferred;
  }
  const qwenOrDeepSeek = availableIds.find((id) => /^(qwen3|deepseek-v)/i.test(id));
  return qwenOrDeepSeek ?? currentModel;
}

function updateEnv(updates: Record<string, string>): void {
  const source = fs.existsSync(ENV_PATH) ? fs.readFileSync(ENV_PATH, 'utf8') : fs.readFileSync(EXAMPLE_PATH, 'utf8');
  const lines = source.split(/\r?\n/);
  const applied = new Set<string>();

  const nextLines = lines.map((line) => {
    const match = line.match(/^([A-Z0-9_]+)=/);
    if (!match) return line;
    const key = match[1];
    if (Object.prototype.hasOwnProperty.call(updates, key)) {
      applied.add(key);
      return `${key}=${updates[key]}`;
    }
    return line;
  });

  for (const [key, value] of Object.entries(updates)) {
    if (!applied.has(key)) {
      nextLines.push(`${key}=${value}`);
    }
  }

  fs.writeFileSync(ENV_PATH, `${nextLines.join('\n').replace(/\n+$/, '')}\n`, { mode: 0o600 });
}

function readCurrentEnvValue(name: string): string | undefined {
  if (!fs.existsSync(ENV_PATH)) return undefined;
  for (const line of fs.readFileSync(ENV_PATH, 'utf8').split(/\r?\n/)) {
    if (line.startsWith(`${name}=`)) {
      return line.slice(name.length + 1).trim();
    }
  }
  return undefined;
}

async function main(): Promise<void> {
  const useClipboardOnly = process.argv.includes('--clipboard');
  let key = '';

  if (useClipboardOnly) {
    key = readClipboard();
    if (!key.startsWith('sk-')) {
      console.error('❌ 剪贴板里没有检测到以 sk- 开头的百炼 API Key，请先在百炼页面点击复制后再运行。');
      process.exit(1);
    }
    console.log('✅ 已从剪贴板读取 Key（未回显原文）。');
  } else {
    const clip = readClipboard();
    if (clip.startsWith('sk-')) {
      const choice = await promptHidden('检测到剪贴板中已有 sk-*** Key，直接回车使用它，或粘贴新 Key 后回车: ');
      key = choice || clip;
    } else {
      key = await promptHidden('请粘贴你的百炼 API Key（输入已隐藏，回车确认）: ');
    }
  }

  if (!key.startsWith('sk-') || key.length < 12) {
    console.error('❌ Key 格式看起来不对（应以 sk- 开头）。未修改 .env。');
    process.exit(1);
  }

  console.log('\n正在自动探测百炼地域（新加坡 / 北京）...');
  let matchedEndpoint: (typeof ENDPOINTS)[number] | null = null;
  let availableModels: string[] = [];

  for (const ep of ENDPOINTS) {
    const probe = await probeEndpoint(ep.url, key);
    if (probe.ok) {
      matchedEndpoint = ep;
      availableModels = probe.modelIds;
      console.log(`✅ 命中地域：${ep.label} -> ${ep.url}（可用模型 ${probe.modelIds.length} 个）`);
      break;
    }
    console.log(`   - ${ep.label}: HTTP ${probe.status || 'network error'}`);
  }

  const updates: Record<string, string> = {
    DASHSCOPE_API_KEY: key,
  };

  if (matchedEndpoint) {
    updates.DASHSCOPE_BASE_URL = matchedEndpoint.url;
    const openWeights = availableModels.filter((id) => /qwen3|deepseek-v|deepseek-r|llama|glm/i.test(id));
    console.log(`   开源权重候选模型 (${openWeights.length}): ${openWeights.slice(0, 15).join(', ')}${openWeights.length > 15 ? ', ...' : ''}`);
    const currentModel = readCurrentEnvValue('MODEL_NAME') || 'qwen3-32b';
    const picked = pickModel(currentModel, availableModels);
    if (picked && picked !== currentModel) {
      updates.MODEL_NAME = picked;
      console.log(`   自动将 MODEL_NAME 从 "${currentModel}" 调整为当前地域可用模型 "${picked}"`);
    } else if (picked) {
      console.log(`   保留 MODEL_NAME="${picked}"`);
    }
  } else {
    console.log('⚠️ 两个地域都未返回 HTTP 200，已写入 Key 并保留默认 DASHSCOPE_BASE_URL，请稍后检查网络或 Key 权限。');
  }

  updateEnv(updates);
  console.log(`\n✅ 已安全写入 ${ENV_PATH}（权限 600，且已被 .gitignore 忽略）。`);
  console.log('下一步可运行：npm run check-env');
}

main().catch((err) => {
  console.error('❌ set-key failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
