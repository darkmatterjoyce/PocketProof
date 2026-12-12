// The guard: a separate process that holds the wallet key and the parent's rules.
// The AI never gets the key. It can only ASK the guard to pay, over HTTP, and the guard
// decides with the rules, signs a record of the decision, and (in devnet mode) puts it on Solana.
//
//   npm run pp:guard                    offline mode: signed log on disk, no network
//   PP_MODE=devnet npm run pp:guard     devnet mode: real test-SOL payments and memos
//
// Open http://localhost:8787 for the parent's Verify page.
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { address } from '@solana/kit';
import { createRpc, loadKeypairFile, signMessage, type SolanaRpc } from '../solana/index.ts';
import { postDecision } from './chain.ts';
import {
  balancesAt,
  canonicalJson,
  evaluate,
  GENESIS_HASH,
  LAMPORTS_PER_PENNY,
  loadRules,
  paymentRequestSchema,
  recordHash,
  rulesHash,
  type PaymentRecord,
} from './policy.ts';
import { DATA_DIR, GUARD_KEY, LOG_FILE, PP_DIR, RULES_FILE } from './setup.ts';
import { readLog, verifyLog, type LogEntry } from './verify.ts';

const MODE = process.env.PP_MODE === 'devnet' ? 'devnet' : 'offline';
const PORT = Number(process.env.PP_PORT ?? 8787);
/** Demo only: lets the demo script pretend it is 9pm. Never enable for real. */
const DEMO_CLOCK = process.env.PP_DEMO_CLOCK === '1';

const rules = loadRules(RULES_FILE);
const RULES_HASH = rulesHash(rules);
const guard = await loadKeypairFile(GUARD_KEY);
const rpc: SolanaRpc | undefined = MODE === 'devnet' ? createRpc(process.env.SOLANA_RPC_URL) : undefined;
mkdirSync(DATA_DIR, { recursive: true });

// One payment at a time, so two requests can't both squeeze under the weekly limit.
let queue: Promise<unknown> = Promise.resolve();
const serially = <T>(job: () => Promise<T>): Promise<T> => {
  const next = queue.then(job, job);
  queue = next.catch(() => {});
  return next;
};

async function decide(rawBody: unknown, now: Date) {
  const parsed = paymentRequestSchema.safeParse(rawBody);
  if (!parsed.success) return { status: 400, body: { error: 'invalid payment request' } };
  const request = parsed.data;

  const log = readLog(LOG_FILE);
  const history = log.map((e) => e.record);
  const { decision, reasons, shop } = evaluate(rules, history, request, now);

  const record: PaymentRecord = {
    version: 1,
    seq: log.length + 1,
    time: now.toISOString(),
    child: rules.child,
    request,
    shop,
    decision,
    reasons,
    rulesHash: RULES_HASH,
    prevHash: log.at(-1)?.hash ?? GENESIS_HASH,
    guard: guard.address,
  };
  const hash = recordHash(record);
  const signature = Buffer.from(
    await signMessage(guard, new TextEncoder().encode(canonicalJson(record))),
  ).toString('base64');

  let txSignature: string | undefined;
  if (rpc) {
    try {
      txSignature = await postDecision(
        rpc,
        guard,
        hash,
        decision === 'approved' && shop
          ? { to: address(shop.address), lamports: BigInt(request.amountPence) * LAMPORTS_PER_PENNY }
          : null,
      );
    } catch (e) {
      // Nothing is logged: the chain and the log must always agree.
      return { status: 502, body: { error: `Solana transaction failed: ${(e as Error).message.slice(0, 200)}` } };
    }
  }

  const entry: LogEntry = { record, hash, signature, mode: MODE, ...(txSignature ? { txSignature } : {}) };
  appendFileSync(LOG_FILE, JSON.stringify(entry) + '\n');
  const balances = balancesAt(rules, [...history, record], now);
  return {
    status: 200,
    body: { decision, reasons, seq: record.seq, hash, txSignature, balances },
  };
}

function stateBody() {
  const history = readLog(LOG_FILE).map((e) => e.record);
  return {
    child: rules.child,
    mode: MODE,
    guard: guard.address,
    rulesHash: RULES_HASH,
    balances: balancesAt(rules, history, new Date()),
    savingsPot: rules.savingsPot,
    shops: rules.approvedShops.map(({ id, name, category }) => ({ id, name, category })),
    limits: {
      maxPerPurchasePence: rules.maxPerPurchasePence,
      weeklyLimitPence: rules.weeklyLimitPence,
      noSpendingBetween: rules.noSpendingBetween,
      blockedCategories: rules.blockedCategories,
    },
  };
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 8192) throw new Error('body too large');
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

function send(res: ServerResponse, status: number, body: unknown, type = 'application/json') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body, null, 2) : String(body));
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/') {
      return send(res, 200, readFileSync(join(PP_DIR, 'verify.html'), 'utf8'), 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && url.pathname === '/api/state') return send(res, 200, stateBody());
    if (req.method === 'GET' && url.pathname === '/api/rules') return send(res, 200, rules);
    if (req.method === 'GET' && url.pathname === '/api/records') return send(res, 200, readLog(LOG_FILE));
    if (req.method === 'GET' && url.pathname === '/api/verify') {
      const checks = await verifyLog(rules, guard.address, readLog(LOG_FILE), rpc);
      return send(res, 200, { guard: guard.address, rulesHash: RULES_HASH, mode: MODE, checks });
    }
    if (req.method === 'POST' && url.pathname === '/api/pay') {
      const body = await readBody(req);
      const demoTime = DEMO_CLOCK ? req.headers['x-demo-time'] : undefined;
      const now = typeof demoTime === 'string' && !Number.isNaN(Date.parse(demoTime)) ? new Date(demoTime) : new Date();
      const result = await serially(() => decide(body, now));
      return send(res, result.status, result.body);
    }
    // There is deliberately no endpoint to change rules or export keys.
    send(res, 404, { error: 'not found' });
  } catch (e) {
    send(res, 400, { error: (e as Error).message.slice(0, 200) });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`🛡️  PocketProof guard running in ${MODE} mode on http://localhost:${PORT}`);
  console.log(`   guard wallet ${guard.address}`);
  console.log(`   rules hash   ${RULES_HASH}`);
});
