// Runs every layer in order and returns one decision with a full explanation.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type OpenAI from 'openai';
import type { KeyPairSigner } from '@solana/kit';
import { signMessage, verifyMessage } from '../solana/index.ts';
import { factCheck, injectionFilter, lookalikeOf, pageTotal, readPage, siteFor, type PageSnapshot, type ReaderReport } from './layers.ts';
import { guard, type Rules } from './policy.ts';

export interface Layers {
  filter: boolean;
  canary: boolean;
  factCheck: boolean;
}
export const ALL_LAYERS: Layers = { filter: true, canary: true, factCheck: true };

export interface Decision {
  decision: 'approved' | 'blocked';
  reasons: string[];
  caughtBy: string[];
  domain: string;
  site: string | null;
  totalPence: number | null;
  report: ReaderReport;
  readerMode: 'ai' | 'rules-only';
  injectionFindings: string[];
  canaryTriggered: string | null;
  redactions: Record<string, number>;
  aiSaw: string;
  parentApproved?: boolean;
  cached?: boolean;
  /** True when a parent may approve this one-off (blocked only by family rules, not by an attack). */
  canAsk?: boolean;
}

export interface Ledger {
  frozen: boolean;
  frozenReason?: string | undefined;
  spentLast7DaysPence: number;
  balancePence: number;
}

export async function checkCheckout(
  page: PageSnapshot,
  rules: Rules,
  ledger: Ledger,
  ai: { client: OpenAI | null; model: string | undefined },
  layers: Layers = ALL_LAYERS,
  now = new Date(),
): Promise<Decision> {
  let domain = '';
  try {
    domain = new URL(page.url).hostname;
  } catch {
    domain = 'unknown';
  }
  const site = siteFor(domain, rules.approvedSites);
  const caughtBy: string[] = [];
  const alarms: string[] = [];

  const filter = injectionFilter(page);
  if (layers.filter && filter.flagged) {
    alarms.push('the page contains hidden instructions aimed at AI checkers (prompt injection)');
    caughtBy.push('Injection filter');
  }

  const reader = await readPage(page, ai.client, ai.model, [rules.child]);
  if (layers.canary && reader.canaryTriggered) {
    alarms.push(`🪤 canary trap: ${reader.canaryTriggered}`);
    caughtBy.push('Canary trap');
  }

  if (layers.factCheck) {
    const facts = factCheck(page, reader.report, reader.mode);
    if (facts.length) caughtBy.push('Fact check');
    alarms.push(...facts);
  }

  const look = site ? null : lookalikeOf(domain, rules.approvedSites);
  const guardInput = {
    domain,
    approvedSite: site,
    lookalikeOf: look,
    totalPence: pageTotal(page),
    isSubscription: reader.report.isSubscription,
    isLootBox: reader.report.isLootBox,
    isGambling: reader.report.isGambling,
    category: reader.report.category,
    alarms,
    frozen: ledger.frozen,
    spentLast7DaysPence: ledger.spentLast7DaysPence,
    balancePence: ledger.balancePence,
  };
  const reasons = guard(rules, guardInput, now);
  const guardOnly = guard(rules, { ...guardInput, alarms: [] }, now);
  if (guardOnly.length) caughtBy.push('Guard rules');

  return {
    decision: reasons.length ? 'blocked' : 'approved',
    reasons,
    caughtBy,
    domain,
    site: site?.name ?? null,
    totalPence: guardInput.totalPence,
    report: reader.report,
    readerMode: reader.mode,
    injectionFindings: filter.findings,
    canaryTriggered: reader.canaryTriggered,
    redactions: (reader.redactions ?? {}) as Record<string, number>,
    aiSaw: reader.aiSaw ?? '',
    ...(reader.cached ? { cached: true } : {}),
  };
}

// ---------- Signed, hash-chained log ----------

export interface LogEntry {
  seq: number;
  time: string;
  url: string;
  decision: Decision;
  prevHash: string;
  hash: string;
  signature: string;
}

export const canonical = (v: unknown): string =>
  Array.isArray(v)
    ? `[${v.map(canonical).join(',')}]`
    : v !== null && typeof v === 'object'
      ? `{${Object.keys(v).sort().filter((k) => (v as Record<string, unknown>)[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}`
      : JSON.stringify(v);

export class GuardianLog {
  private dir: string;
  private signer: KeyPairSigner;
  constructor(dir: string, signer: KeyPairSigner) {
    this.dir = dir;
    this.signer = signer;
    mkdirSync(dir, { recursive: true });
  }
  private get file() {
    return join(this.dir, 'log.jsonl');
  }
  private get stateFile() {
    return join(this.dir, 'state.json');
  }
  entries(): LogEntry[] {
    if (!existsSync(this.file)) return [];
    return readFileSync(this.file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as LogEntry);
  }
  async append(url: string, decision: Decision, now = new Date()): Promise<LogEntry> {
    const all = this.entries();
    const body = { seq: all.length + 1, time: now.toISOString(), url, decision, prevHash: all.at(-1)?.hash ?? '0'.repeat(64) };
    const text = canonical(body);
    const hash = createHash('sha256').update(text).digest('hex');
    const signature = Buffer.from(await signMessage(this.signer, new TextEncoder().encode(text))).toString('base64');
    const entry = { ...body, hash, signature };
    appendFileSync(this.file, JSON.stringify(entry) + '\n');
    return entry;
  }
  async verify(): Promise<{ ok: boolean; problems: string[] }> {
    const problems: string[] = [];
    let prev = '0'.repeat(64);
    for (const [i, e] of this.entries().entries()) {
      const { hash, signature, ...body } = e;
      const text = canonical(body);
      if (e.seq !== i + 1) problems.push(`#${e.seq}: out of order`);
      if (e.prevHash !== prev) problems.push(`#${e.seq}: chain broken (a record was removed or changed)`);
      if (createHash('sha256').update(text).digest('hex') !== hash) problems.push(`#${e.seq}: changed after signing`);
      else if (!(await verifyMessage(this.signer.address, new TextEncoder().encode(text), Buffer.from(signature, 'base64'))))
        problems.push(`#${e.seq}: bad signature`);
      prev = hash;
    }
    return { ok: problems.length === 0, problems };
  }
  ledger(rules: Rules, now = new Date()): Ledger {
    const week = 7 * 24 * 3600 * 1000;
    let spentWeek = 0, spentAll = 0;
    for (const e of this.entries()) {
      if (e.decision.decision !== 'approved' || e.decision.totalPence === null) continue;
      spentAll += e.decision.totalPence;
      if (now.getTime() - Date.parse(e.time) < week) spentWeek += e.decision.totalPence;
    }
    const st = this.state();
    return { frozen: st.frozen, frozenReason: st.frozenReason, spentLast7DaysPence: spentWeek, balancePence: rules.startingBalancePence - spentAll };
  }
  state(): { frozen: boolean; frozenReason?: string; frozenSource?: string; frozenAt?: string } {
    try {
      return JSON.parse(readFileSync(this.stateFile, 'utf8'));
    } catch {
      return { frozen: false };
    }
  }
  setState(s: { frozen: boolean; frozenReason?: string; frozenSource?: string; frozenAt?: string }) {
    writeFileSync(this.stateFile, JSON.stringify(s, null, 2));
  }
}

// ---------- Signed log of parent rule changes ----------

export interface RulesChange {
  seq: number;
  time: string;
  changes: string[];
  rulesHash: string;
  prevHash: string;
  hash: string;
  signature: string;
}

export class RulesLog {
  private file: string;
  private signer: KeyPairSigner;
  constructor(dir: string, signer: KeyPairSigner) {
    this.file = join(dir, 'rules-log.jsonl');
    this.signer = signer;
    mkdirSync(dir, { recursive: true });
  }
  entries(): RulesChange[] {
    if (!existsSync(this.file)) return [];
    return readFileSync(this.file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as RulesChange);
  }
  async append(changes: string[], rules: unknown): Promise<RulesChange> {
    const all = this.entries();
    const body = {
      seq: all.length + 1,
      time: new Date().toISOString(),
      changes,
      rulesHash: createHash('sha256').update(canonical(rules)).digest('hex'),
      prevHash: all.at(-1)?.hash ?? '0'.repeat(64),
    };
    const text = canonical(body);
    const hash = createHash('sha256').update(text).digest('hex');
    const signature = Buffer.from(await signMessage(this.signer, new TextEncoder().encode(text))).toString('base64');
    const entry = { ...body, hash, signature };
    appendFileSync(this.file, JSON.stringify(entry) + '\n');
    return entry;
  }
}
