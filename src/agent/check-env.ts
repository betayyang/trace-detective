import * as Sentry from '@sentry/node';
import OpenAI from 'openai';
import { SENTRY_ENABLED } from './instrument.js';
import { DEFAULT_BASE_URL, DEFAULT_MODEL } from './detective.js';

async function main(): Promise<void> {
  const apiKey = process.env.DASHSCOPE_API_KEY?.trim();
  const baseUrl = process.env.DASHSCOPE_BASE_URL?.trim() || DEFAULT_BASE_URL;
  const model = process.env.MODEL_NAME?.trim() || DEFAULT_MODEL;
  const enableThinking = process.env.ENABLE_THINKING === 'true';

  console.log('=== TraceDetective Environment Check ===\n');
  console.log(`1. SENTRY_DSN:        ${SENTRY_ENABLED ? '✅ configured' : '❌ missing'}`);
  console.log(`2. DASHSCOPE_API_KEY: ${apiKey ? '✅ configured' : '❌ missing'}`);
  console.log(`3. BASE_URL:          ${baseUrl}`);
  console.log(`4. MODEL_NAME:        ${model}`);
  console.log(`5. ENABLE_THINKING:   ${enableThinking}\n`);

  if (!apiKey) {
    console.log('Next step: copy .env.example to .env and fill DASHSCOPE_API_KEY and SENTRY_DSN.');
    process.exitCode = 1;
    return;
  }

  // List available open-weight Qwen3 / DeepSeek models
  try {
    const res = await fetch(`${baseUrl}/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    if (!res.ok) {
      console.log(`❌ GET /models failed: HTTP ${res.status}`);
    } else {
      const data = (await res.json()) as { data?: Array<{ id: string }> };
      const ids = (data.data ?? []).map((m) => m.id).sort();
      const openWeights = ids.filter((id) =>
        /qwen3|deepseek-v|deepseek-r|llama|glm/i.test(id),
      );
      console.log(`✅ Found ${ids.length} total models (${openWeights.length} open-weight candidates):`);
      console.log(`   ${openWeights.slice(0, 25).join(', ')}${openWeights.length > 25 ? ', ...' : ''}`);
      console.log(
        ids.includes(model)
          ? `✅ Target MODEL_NAME "${model}" is available on your account!`
          : `⚠️ Target MODEL_NAME "${model}" was NOT found in /models list — pick one from above and update .env.`,
      );
    }
  } catch (err) {
    console.log(`❌ Could not reach ${baseUrl}/models:`, err instanceof Error ? err.message : String(err));
  }

  // Test 1 minimal function-calling roundtrip wrapped in a Sentry agent span
  console.log('\nRunning 1 minimal Tool Calling + Sentry Agent Trace smoke test...');
  const client = new OpenAI({ apiKey, baseURL: baseUrl });

  await Sentry.withIsolationScope(async () => {
    Sentry.setConversationId('check-env-smoke');
    Sentry.setUser({ id: 'check-env-user', username: 'check-env-user' });

    await Sentry.startSpan(
      {
        op: 'gen_ai.invoke_agent',
        name: 'invoke_agent TraceDetective-CheckEnv',
        attributes: {
          'gen_ai.operation.name': 'invoke_agent',
          'gen_ai.agent.name': 'TraceDetective-CheckEnv',
          'gen_ai.request.model': model,
          'gen_ai.input.messages': JSON.stringify([
            { role: 'user', parts: [{ type: 'text', content: 'Check trace health for trace_smoke_001' }] },
          ]),
        },
      },
      async (span) => {
        const reqBody = {
          model,
          messages: [{ role: 'user', content: 'Call ping_sandbox with value "ok".' }],
          tools: [
            {
              type: 'function',
              function: {
                name: 'ping_sandbox',
                description: 'Simple connectivity smoke test tool.',
                parameters: {
                  type: 'object',
                  properties: { value: { type: 'string' } },
                  required: ['value'],
                },
              },
            },
          ],
          tool_choice: 'auto',
          ...(enableThinking ? {} : ({ enable_thinking: false } as Record<string, unknown>)),
        };

        const completion = await client.chat.completions.create(
          reqBody as OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
        );
        const msg = completion.choices[0]?.message;
        const toolCall = msg?.tool_calls?.[0];
        console.log(
          toolCall
            ? `✅ Tool calling succeeded: ${toolCall.function.name}(${toolCall.function.arguments})`
            : `⚠️ Model replied without calling tool: ${msg?.content?.slice(0, 120)}`,
        );
        console.log(
          `   Tokens: in=${completion.usage?.prompt_tokens ?? 0}, out=${completion.usage?.completion_tokens ?? 0}`,
        );
        span.setAttributes({
          'gen_ai.usage.input_tokens': completion.usage?.prompt_tokens ?? 0,
          'gen_ai.usage.output_tokens': completion.usage?.completion_tokens ?? 0,
          'gen_ai.output.messages': JSON.stringify([
            { role: 'assistant', parts: [{ type: 'text', content: msg?.content || toolCall?.function.name || 'ok' }] },
          ]),
        });
      },
    );
  });

  if (SENTRY_ENABLED) {
    const flushed = await Sentry.flush(5000);
    console.log(
      flushed
        ? '✅ Sentry trace flushed! Check Sentry -> Dashboards -> AI Agents & Conversations in ~30s.'
        : '⚠️ Sentry flush timed out — check your SENTRY_DSN and network connectivity.',
    );
  }
}

main().catch((err) => {
  console.error('❌ check-env failed:', err);
  process.exit(1);
});
