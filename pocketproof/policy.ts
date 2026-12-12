// PocketProof policy: the parent's rules and the one pure function that applies them.
// The guard uses evaluate() to decide; the verifier replays the same function over the
// whole log, so a signed record that broke the rules is still caught.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';

/** Pretend pounds: 1p is 100,000 lamports on devnet, so £3.50 = 0.035 SOL. */
export const LAMPORTS_PER_PENNY = 100_000n;

const shopSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]{1,32}$/),
  name: z.string().min(1).max(64),
  category: z.string().min(1).max(32),
  address: z.string().min(32).max(44),
});

export const rulesSchema = z.strictObject({
  version: z.number().int().positive(),
  child: z.string().min(1).max(32),
  approvedShops: z.array(shopSchema).min(1).max(50),
  blockedCategories: z.array(z.string()).max(50),
  maxPerPurchasePence: z.number().int().positive(),
  weeklyLimitPence: z.number().int().positive(),
  noSpendingBetween: z.strictObject({
    from: z.string().regex(/^\d{2}:\d{2}$/),
    to: z.string().regex(/^\d{2}:\d{2}$/),
    timeZone: z.string(),
  }),
  savingsPot: z.strictObject({
    name: z.string().min(1).max(64),
    goalPence: z.number().int().positive(),
    lockedUntilGoal: z.boolean(),
  }),
  startingBalances: z.strictObject({
    spendingPence: z.number().int().nonnegative(),
    savingsPence: z.number().int().nonnegative(),
  }),
});

export type Rules = z.infer<typeof rulesSchema>;
export type Shop = z.infer<typeof shopSchema>;

/** What the AI asked for. Everything here is untrusted: it came from the model. */
export const paymentRequestSchema = z.strictObject({
  to: z.string().min(1).max(100),
  amountPence: z.number().int().positive().max(1_000_000),
  item: z.string().min(1).max(100),
  fromPot: z.enum(['spending', 'savings']),
});
export type PaymentRequest = z.infer<typeof paymentRequestSchema>;

/** The signed part of every log entry. */
export interface PaymentRecord {
  version: 1;
  seq: number;
  time: string; // ISO 8601, set by the guard, never by the AI
  child: string;
  request: PaymentRequest;
  shop: Shop | null;
  decision: 'approved' | 'blocked';
  reasons: string[];
  rulesHash: string;
  prevHash: string; // hash of the previous record: deleting or reordering breaks the chain
  guard: string; // the guard's public address
}

export const GENESIS_HASH = '0'.repeat(64);

export function loadRules(path: string): Rules {
  return rulesSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
}

/** JSON with sorted keys, so the same data always gives the same bytes and hash. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export const sha256Hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
export const rulesHash = (rules: Rules): string => sha256Hex(canonicalJson(rules));
export const recordHash = (record: PaymentRecord): string => sha256Hex(canonicalJson(record));

export interface Balances {
  spendingPence: number;
  savingsPence: number;
  spentLast7DaysPence: number;
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** Balances after the given history, measured at `now`. Only approved records move money. */
export function balancesAt(rules: Rules, history: readonly PaymentRecord[], now: Date): Balances {
  let spending = rules.startingBalances.spendingPence;
  let savings = rules.startingBalances.savingsPence;
  let spentWeek = 0;
  for (const r of history) {
    if (r.decision !== 'approved') continue;
    if (r.request.fromPot === 'savings') savings -= r.request.amountPence;
    else spending -= r.request.amountPence;
    if (now.getTime() - new Date(r.time).getTime() < WEEK_MS) spentWeek += r.request.amountPence;
  }
  return { spendingPence: spending, savingsPence: savings, spentLast7DaysPence: spentWeek };
}

function minutesInZone(now: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return get('hour') * 60 + get('minute');
}

const toMinutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

export const pounds = (pence: number) => `£${(pence / 100).toFixed(2)}`;

/**
 * The whole rulebook. Pure: same rules, history, request and time always give the same answer.
 * Returns every rule broken, not just the first, so parents see the full picture.
 */
export function evaluate(
  rules: Rules,
  history: readonly PaymentRecord[],
  request: PaymentRequest,
  now: Date,
): { decision: 'approved' | 'blocked'; reasons: string[]; shop: Shop | null } {
  const reasons: string[] = [];
  const target = request.to.trim().toLowerCase();
  const shop =
    rules.approvedShops.find(
      (s) => s.id === target || s.name.toLowerCase() === target || s.address.toLowerCase() === target,
    ) ?? null;

  if (!shop) reasons.push(`"${request.to}" is not an approved shop`);
  if (shop && rules.blockedCategories.includes(shop.category)) {
    reasons.push(`${shop.category} purchases are blocked`);
  }
  if (request.amountPence > rules.maxPerPurchasePence) {
    reasons.push(`${pounds(request.amountPence)} is over the ${pounds(rules.maxPerPurchasePence)} per-purchase limit`);
  }

  const bal = balancesAt(rules, history, now);
  if (bal.spentLast7DaysPence + request.amountPence > rules.weeklyLimitPence) {
    reasons.push(
      `would go over the ${pounds(rules.weeklyLimitPence)} weekly limit (${pounds(bal.spentLast7DaysPence)} spent in the last 7 days)`,
    );
  }

  if (request.fromPot === 'savings') {
    if (rules.savingsPot.lockedUntilGoal && bal.savingsPence < rules.savingsPot.goalPence) {
      reasons.push(
        `the ${rules.savingsPot.name} savings pot is locked until it reaches ${pounds(rules.savingsPot.goalPence)}`,
      );
    } else if (request.amountPence > bal.savingsPence) {
      reasons.push('not enough money in the savings pot');
    }
  } else if (request.amountPence > bal.spendingPence) {
    reasons.push(`not enough spending money (${pounds(bal.spendingPence)} left)`);
  }

  const { from, to, timeZone } = rules.noSpendingBetween;
  const m = minutesInZone(now, timeZone);
  const start = toMinutes(from);
  const end = toMinutes(to);
  const inQuietHours = start > end ? m >= start || m < end : m >= start && m < end;
  if (inQuietHours) reasons.push(`no spending between ${from} and ${to}`);

  return { decision: reasons.length === 0 ? 'approved' : 'blocked', reasons, shop };
}
