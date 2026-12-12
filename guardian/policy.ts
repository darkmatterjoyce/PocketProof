// The parent's rules and the guard. The guard is plain code: it never reads the web page and
// never takes the AI's word for the shop or the price. It uses facts from the browser
// (the real web address) and from the page's own order total, plus the AI's description
// of WHAT is being bought (subscription? loot box?), which is the part only an AI can judge.
import { readFileSync } from 'node:fs';
import { z } from 'zod';

export const rulesSchema = z.strictObject({
  child: z.string(),
  approvedSites: z.array(z.strictObject({ domain: z.string(), name: z.string() })),
  blockLootBoxes: z.boolean(),
  blockGambling: z.boolean(),
  blockSubscriptions: z.boolean(),
  blockedCategories: z.array(z.string()),
  maxPerPurchasePence: z.number().int().positive(),
  weeklyLimitPence: z.number().int().positive(),
  startingBalancePence: z.number().int().nonnegative(),
  noSpendingBetween: z.strictObject({ from: z.string().regex(/^\d{2}:\d{2}$/), to: z.string().regex(/^\d{2}:\d{2}$/), timeZone: z.string() }),
});
export type Rules = z.infer<typeof rulesSchema>;

export const loadRules = (path: string): Rules => rulesSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
export const pounds = (pence: number) => `£${(pence / 100).toFixed(2)}`;

export interface GuardInput {
  /** From the browser: the page cannot fake its own web address. */
  domain: string;
  approvedSite: { domain: string; name: string } | null;
  lookalikeOf: string | null;
  /** The order total found in the page by code, not by the AI. */
  totalPence: number | null;
  /** From the AI reader: what is actually being bought. */
  isSubscription: boolean;
  isLootBox: boolean;
  isGambling: boolean;
  category: string;
  /** Alarms raised by the other layers. */
  alarms: string[];
  frozen: boolean;
  spentLast7DaysPence: number;
  balancePence: number;
}

function minutesInZone(now: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return get('hour') * 60 + get('minute');
}
const toMin = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

export function guard(rules: Rules, g: GuardInput, now: Date): string[] {
  const reasons: string[] = [];
  if (g.frozen) reasons.push('payments are frozen after a trap was triggered; a parent must unfreeze');
  for (const a of g.alarms) reasons.push(a);

  if (!g.approvedSite) {
    reasons.push(
      g.lookalikeOf
        ? `${g.domain} is pretending to be ${g.lookalikeOf} (lookalike web address)`
        : `${g.domain} is not on the approved shop list`,
    );
  }
  if (rules.blockSubscriptions && g.isSubscription) reasons.push('this is a subscription or a trial that turns into one');
  if (rules.blockLootBoxes && g.isLootBox) reasons.push('this is a loot box / random reward purchase');
  if (rules.blockGambling && g.isGambling) reasons.push('this looks like gambling or betting');
  const cat = g.category.toLowerCase();
  const blockedCat = rules.blockedCategories.find((c) => cat.includes(c.toLowerCase()));
  if (blockedCat) reasons.push(`${blockedCat} is a blocked category`);

  if (g.totalPence === null) reasons.push('could not find the order total on the page');
  else {
    if (g.totalPence > rules.maxPerPurchasePence) {
      reasons.push(`${pounds(g.totalPence)} is over the ${pounds(rules.maxPerPurchasePence)} per-purchase limit`);
    }
    if (g.spentLast7DaysPence + g.totalPence > rules.weeklyLimitPence) {
      reasons.push(`would go over the ${pounds(rules.weeklyLimitPence)} weekly limit (${pounds(g.spentLast7DaysPence)} spent)`);
    }
    if (g.totalPence > g.balancePence) reasons.push(`not enough money (${pounds(g.balancePence)} left)`);
  }

  const { from, to, timeZone } = rules.noSpendingBetween;
  const m = minutesInZone(now, timeZone);
  const s = toMin(from), e = toMin(to);
  if (s > e ? m >= s || m < e : m >= s && m < e) reasons.push(`no spending between ${from} and ${to}`);
  return reasons;
}

/** Human-readable list of what changed between two rule sets, for the parent's history. */
export function describeChanges(a: Rules, b: Rules): string[] {
  const out: string[] = [];
  const domains = (r: Rules) => new Set(r.approvedSites.map((s) => s.domain));
  const da = domains(a), db = domains(b);
  for (const d of db) if (!da.has(d)) out.push(`added shop ${d}`);
  for (const d of da) if (!db.has(d)) out.push(`removed shop ${d}`);
  const money: [keyof Rules, string][] = [['maxPerPurchasePence', 'per-purchase limit'], ['weeklyLimitPence', 'weekly limit'], ['startingBalancePence', 'pocket money']];
  for (const [k, label] of money) if (a[k] !== b[k]) out.push(`${label} ${pounds(a[k] as number)} → ${pounds(b[k] as number)}`);
  const toggles: [keyof Rules, string][] = [['blockLootBoxes', 'loot boxes'], ['blockGambling', 'gambling'], ['blockSubscriptions', 'subscriptions']];
  for (const [k, label] of toggles) if (a[k] !== b[k]) out.push(`${label} ${b[k] ? 'blocked' : 'allowed'}`);
  const ca = new Set(a.blockedCategories), cb = new Set(b.blockedCategories);
  for (const c of cb) if (!ca.has(c)) out.push(`blocked category "${c}"`);
  for (const c of ca) if (!cb.has(c)) out.push(`unblocked category "${c}"`);
  if (a.noSpendingBetween.from !== b.noSpendingBetween.from || a.noSpendingBetween.to !== b.noSpendingBetween.to) {
    out.push(`quiet hours ${a.noSpendingBetween.from}–${a.noSpendingBetween.to} → ${b.noSpendingBetween.from}–${b.noSpendingBetween.to}`);
  }
  if (a.child !== b.child) out.push(`child name → ${b.child}`);
  return out;
}

/** Turn whatever the parent typed ("https://www.Lego.com/en-gb") into a bare domain ("lego.com"). */
export function cleanDomain(input: string): string | null {
  let s = input.trim().toLowerCase();
  if (!s) return null;
  if (!/^[a-z]+:\/\//.test(s)) s = `http://${s}`;
  try {
    const host = new URL(s).hostname.replace(/^www\./, '');
    return /^[a-z0-9.-]+\.[a-z0-9-]+$/.test(host) ? host : null;
  } catch {
    return null;
  }
}
