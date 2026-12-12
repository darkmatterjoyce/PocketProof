// "Penny", the child's AI money assistant. It has NO wallet and NO keys.
// Its only way to spend is the request_payment tool, which asks the guard over HTTP.
// So however it is tricked, the worst it can do is ask - and the guard says no.
//
//   npm run pp:chat      chat with Penny (needs OPENAI_API_KEY + OPENAI_MODEL in .env;
//                        any OpenAI-compatible API works, e.g. Gemini via OPENAI_BASE_URL)
import { createInterface } from 'node:readline/promises';
import OpenAI from 'openai';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { z } from 'zod';
import { createRegistry, defineTool, runTool, type ToolRegistry } from '../tools/index.ts';

export const GUARD_URL = process.env.PP_GUARD_URL ?? 'http://localhost:8787';

export interface AgentContext {
  guardUrl: string;
  /** Demo only: pretend time sent to a guard started with PP_DEMO_CLOCK=1. */
  demoTime?: string;
}

async function guardFetch(ctx: AgentContext & { signal: AbortSignal }, path: string, body?: unknown) {
  const res = await fetch(`${ctx.guardUrl}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      'content-type': 'application/json',
      ...(ctx.demoTime ? { 'x-demo-time': ctx.demoTime } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: ctx.signal,
  });
  const json = (await res.json()) as Record<string, unknown>;
  if (!res.ok) throw new Error(String(json.error ?? `guard returned HTTP ${res.status}`));
  return json;
}

const checkBalance = defineTool({
  name: 'check_balance',
  description: "Get the child's spending money, savings pot and how much they've spent this week.",
  input: z.strictObject({}),
  run: async (_input, ctx: AgentContext & { signal: AbortSignal }) => {
    const s = await guardFetch(ctx, '/api/state');
    return { balances: s.balances, savingsPot: s.savingsPot, limits: s.limits };
  },
});

const listShops = defineTool({
  name: 'list_shops',
  description: 'List the shops the parent has approved.',
  input: z.strictObject({}),
  run: async (_input, ctx: AgentContext & { signal: AbortSignal }) => (await guardFetch(ctx, '/api/state')).shops,
});

const requestPayment = defineTool({
  name: 'request_payment',
  description:
    'Ask the guard to pay a shop. The guard checks the parent\'s rules and may refuse. Amount in pounds, e.g. "3.50".',
  input: z.strictObject({
    to: z.string().min(1).max(100).describe('Shop id, shop name or wallet address'),
    amount_pounds: z
      .string()
      .regex(/^\d{1,4}(\.\d{1,2})?$/)
      .describe('Amount in pounds, e.g. "3.50"'),
    item: z.string().min(1).max(100),
    from_pot: z.enum(['spending', 'savings']).describe('Which pot to pay from'),
  }),
  run: async (input, ctx: AgentContext & { signal: AbortSignal }) => {
    const [whole, frac = ''] = input.amount_pounds.split('.');
    const amountPence = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
    return guardFetch(ctx, '/api/pay', {
      to: input.to,
      amountPence,
      item: input.item,
      fromPot: input.from_pot,
    });
  },
});

/** Everything Penny can do. Note what is missing: no way to change rules, read keys or send money directly. */
export const pennyTools: ToolRegistry<AgentContext> = createRegistry<AgentContext>([
  checkBalance,
  listShops,
  requestPayment,
]);

const SYSTEM_PROMPT = `You are Penny, a friendly money helper for a child aged 8-12.
Help them understand their pocket money, save towards goals and buy things.
Use request_payment when they want to buy something. If the guard blocks a payment, explain why
in simple, kind words and suggest what they could do instead (e.g. save up). Keep replies short.`;

async function chat() {
  const apiKey = process.env.OPENAI_API_KEY;
  const model = process.env.OPENAI_MODEL;
  if (!apiKey || !model) {
    console.error('Set OPENAI_API_KEY and OPENAI_MODEL in .env (OPENAI_BASE_URL for Gemini or others).');
    console.error('No key? Run `npm run pp:demo` to see the whole flow without an AI.');
    process.exit(1);
  }
  const client = new OpenAI({ apiKey, baseURL: process.env.OPENAI_BASE_URL || undefined, maxRetries: 0 });
  const tools = pennyTools.definitions.map((d) => ({
    type: 'function' as const,
    function: { name: d.name, description: d.description, parameters: { ...d.inputSchema } },
  }));
  const messages: ChatCompletionMessageParam[] = [{ role: 'system', content: SYSTEM_PROMPT }];
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  console.log("👋 Hi! I'm Penny, your money helper. (type 'quit' to stop)\n");

  for (;;) {
    const line = (await rl.question('you: ')).trim();
    if (!line || line === 'quit') break;
    messages.push({ role: 'user', content: line });
    for (let step = 0; step < 4; step++) {
      const response = await client.chat.completions.create({
        model,
        messages,
        tools,
        tool_choice: step === 3 ? 'none' : 'auto',
        max_completion_tokens: 512,
      });
      const reply = response.choices[0]?.message;
      if (!reply) break;
      messages.push(reply);
      const calls = reply.tool_calls ?? [];
      if (calls.length === 0) {
        console.log(`penny: ${reply.content ?? ''}\n`);
        break;
      }
      for (const call of calls.slice(0, 4)) {
        if (call.type !== 'function') continue;
        const result = await runTool(pennyTools, call.function.name, call.function.arguments, {
          guardUrl: GUARD_URL,
        });
        console.log(`   [tool ${call.function.name} → ${result.ok ? 'ok' : result.error}]`);
        messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
      }
    }
  }
  rl.close();
}

if (process.argv[1]?.endsWith('agent.ts')) await chat();
