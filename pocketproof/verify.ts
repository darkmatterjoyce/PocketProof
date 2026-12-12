// The independent checker. Needs only three public things: the log, the rules and the
// guard's address. It trusts none of them blindly:
//   1. every record is signed by the guard (stamp is real)
//   2. every record links to the one before (nothing deleted, inserted or reordered)
//   3. every record used the published rules (no secret rule swap)
//   4. replaying the rules gives the same decision (a signed record that broke the rules still fails)
//   5. in devnet mode, the record's hash is in a guard-signed Solana transaction
//
//   npm run pp:verify                         checks pocketproof/data/records.jsonl
//   npm run pp:verify -- path/to/records.jsonl
import { readFileSync } from 'node:fs';
import { createRpc, verifyMessage, type SolanaRpc } from '../solana/index.ts';
import { checkOnChain } from './chain.ts';
import {
  canonicalJson,
  evaluate,
  GENESIS_HASH,
  loadRules,
  pounds,
  recordHash,
  rulesHash,
  type PaymentRecord,
  type Rules,
} from './policy.ts';

export interface LogEntry {
  record: PaymentRecord;
  hash: string;
  signature: string; // base64 Ed25519 signature over canonicalJson(record)
  mode: 'offline' | 'devnet';
  txSignature?: string;
}

export interface EntryCheck {
  seq: number;
  summary: string;
  decision: 'approved' | 'blocked';
  reasons: string[];
  ok: boolean;
  problems: string[];
  txSignature?: string;
}

export function readLog(path: string): LogEntry[] {
  let text = '';
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return [];
  }
  return text
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as LogEntry);
}

export async function verifyLog(
  rules: Rules,
  guardAddress: string,
  entries: readonly LogEntry[],
  rpc?: SolanaRpc,
): Promise<EntryCheck[]> {
  const expectedRules = rulesHash(rules);
  const results: EntryCheck[] = [];
  const history: PaymentRecord[] = [];
  let prev = GENESIS_HASH;

  for (const [i, entry] of entries.entries()) {
    const r = entry.record;
    const problems: string[] = [];
    if (r.seq !== i + 1) problems.push(`out of order: expected #${i + 1}`);
    if (r.guard !== guardAddress) problems.push('not from this guard');
    if (recordHash(r) !== entry.hash) problems.push('record was changed after signing');
    let sigOk = false;
    try {
      sigOk = await verifyMessage(
        guardAddress,
        new TextEncoder().encode(canonicalJson(r)),
        Buffer.from(entry.signature, 'base64'),
      );
    } catch {
      sigOk = false;
    }
    if (!sigOk) problems.push("guard's signature is missing or invalid");
    if (r.prevHash !== prev) problems.push('chain broken: a record before this was removed or changed');
    if (r.rulesHash !== expectedRules) problems.push('decided with rules that are not the published ones');

    const replay = evaluate(rules, history, r.request, new Date(r.time));
    if (replay.decision !== r.decision) {
      problems.push(`rules say this should have been ${replay.decision.toUpperCase()}`);
    }

    if (entry.mode === 'devnet') {
      if (!entry.txSignature) problems.push('no Solana transaction recorded');
      else if (rpc) {
        try {
          const problem = await checkOnChain(rpc, entry.txSignature, guardAddress, entry.hash);
          if (problem) problems.push(problem);
        } catch (e) {
          problems.push(`could not reach Solana to check: ${(e as Error).message.slice(0, 80)}`);
        }
      }
    }

    results.push({
      seq: r.seq,
      summary: `${pounds(r.request.amountPence)} ${r.request.item} → ${r.shop?.name ?? r.request.to}`,
      decision: r.decision,
      reasons: r.reasons,
      ok: problems.length === 0,
      problems,
      ...(entry.txSignature ? { txSignature: entry.txSignature } : {}),
    });
    history.push(r);
    prev = entry.hash;
  }
  return results;
}

export function printChecks(checks: readonly EntryCheck[]): boolean {
  for (const c of checks) {
    const decision = c.decision === 'approved' ? 'APPROVED' : 'BLOCKED ';
    console.log(`${c.ok ? '✅' : '❌'} #${c.seq} ${decision} ${c.summary}`);
    if (c.decision === 'blocked') console.log(`      why blocked: ${c.reasons.join('; ')}`);
    for (const p of c.problems) console.log(`      ⚠️  VERIFY FAILED: ${p}`);
    if (c.txSignature) console.log(`      https://explorer.solana.com/tx/${c.txSignature}?cluster=devnet`);
  }
  const allOk = checks.every((c) => c.ok);
  console.log(
    allOk
      ? `\nAll ${checks.length} records verified: every action followed the parent's rules.`
      : '\nVerification FAILED: this log cannot be trusted.',
  );
  return allOk;
}

async function main() {
  const { GUARD_KEY, LOG_FILE, RULES_FILE } = await import('./setup.ts');
  const { loadKeypairFile } = await import('../solana/index.ts');
  const logPath = process.argv[2] ?? LOG_FILE;
  const guardAddress = process.env.PP_GUARD_ADDRESS ?? (await loadKeypairFile(GUARD_KEY)).address;
  const entries = readLog(logPath);
  const needsChain = entries.some((e) => e.mode === 'devnet');
  const checks = await verifyLog(
    loadRules(RULES_FILE),
    guardAddress,
    entries,
    needsChain ? createRpc(process.env.SOLANA_RPC_URL) : undefined,
  );
  console.log(`Checking ${entries.length} records from guard ${guardAddress}\n`);
  if (!printChecks(checks)) process.exitCode = 1;
}

if (process.argv[1]?.endsWith('verify.ts')) await main();
