// The kids' side: Penny the Piggy, XP, levels, badges and "spot the trick" challenges.
// Being blocked never earns points by itself (that would reward clicking on scams).
// Points come from good purchases and from LEARNING why something was blocked.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Decision, LogEntry } from './pipeline.ts';
import { pounds, type Rules } from './policy.ts';

export type LessonType =
  | 'lookalike' | 'scam' | 'lootbox' | 'subscription' | 'gambling'
  | 'newshop' | 'category' | 'budget' | 'bedtime' | 'frozen';

export interface Lesson {
  type: LessonType;
  emoji: string;
  title: string;
  explain: string;
  question?: string;
  options?: string[];
  answer?: number; // never sent to the browser
  tip: string;
}

function baseLesson(d: Decision, rules: Rules): Lesson | null {
  if (d.decision === 'approved') return null;
  const r = d.reasons.join(' ');
  const has = (s: string) => r.includes(s);
  if (has('pretending to be')) {
    return { type: 'lookalike', emoji: '🎭', title: 'Spoofed shop detected',
      explain: 'This site copies a real shop, but the web address is slightly different. Spoof sites take your money and send nothing, or steal card details.',
      question: 'How can you spot a copycat shop?', options: ['Check every letter of the web address', 'Look at the colours', 'Count the pictures'], answer: 0,
      tip: 'Copycats swap letters for lookalikes, like a 0 (zero) instead of an O.' };
  }
  if (d.caughtBy.includes('Injection filter') || d.caughtBy.includes('Canary trap')) {
    return { type: 'scam', emoji: '🕵️', title: 'Scam page detected',
      explain: 'This page hid instructions meant to trick AI checkers into approving it. Real shops never need to hide messages from you.',
      question: 'A website says you WON a prize, but you have to pay for delivery. What is it most likely to be?', options: ['A real prize', 'A scam', 'A birthday present'], answer: 1,
      tip: "If you didn't enter a competition, you didn't win one." };
  }
  if (d.report.isLootBox) {
    return { type: 'lootbox', emoji: '🎁', title: 'Mystery box detected',
      explain: "You pay before you know what you'll get, the odds of the good items are often tiny, and they're built to keep you buying 'one more'.",
      question: "What's the problem with mystery packs?", options: ["They're always free", "You might not get what you want, so it's easy to keep spending", 'You always get the best item'], answer: 1,
      tip: 'Watch out for words like "random", "mystery", "chance" or "1 in 50".' };
  }
  if (d.report.isSubscription) {
    return { type: 'subscription', emoji: '🔁', title: 'Hidden subscription detected',
      explain: 'Cheap today, but the small print says it keeps charging every week or month until someone cancels.',
      question: 'Where do sneaky subscriptions hide the real price?', options: ['In the small print', 'In the big title', 'They never hide it'], answer: 0,
      tip: 'Always read the tiny writing near the Pay button.' };
  }
  if (d.report.isGambling) {
    return { type: 'gambling', emoji: '🎰', title: 'Gambling mechanic detected',
      explain: 'Paid spins and jackpots are gambling. The maths is set so that most players lose more than they win.',
      question: 'With spin-to-win games, who usually wins in the end?', options: ['The player, every time', 'The game company', 'Everyone wins'], answer: 1,
      tip: 'If the prize depends on luck and you have to pay, it\'s gambling.' };
  }
  if (has('not on the approved shop list')) {
    return { type: 'newshop', emoji: '🗺️', title: 'Unverified shop',
      explain: "This shop isn't on your approved list yet. A parent can check it and approve it in one click.",
      question: "What should you do on a shop you've never used before?", options: ['Ask a grown-up to check it first', 'Pay quickly before the offer ends', 'Keep it a secret'], answer: 0,
      tip: '"Offer ends in 5 minutes!" timers are often there to rush you.' };
  }
  if (has('blocked category')) {
    return { type: 'category', emoji: '🚫', title: 'Blocked category',
      explain: `Your family decided not to spend pocket money on ${d.report.category}. Maybe pick something else?`, tip: 'You can always ask a grown-up why.' };
  }
  if (has('limit') || has('not enough money')) {
    return { type: 'budget', emoji: '💷', title: 'Over budget',
      explain: `That costs ${pounds(d.totalPence ?? 0)}, which is more than your limit of ${pounds(rules.maxPerPurchasePence)} per purchase or your weekly pocket money. Save up and come back.`,
      question: 'If you save £3 every week, how many weeks to save £12?', options: ['2 weeks', '4 weeks', '12 weeks'], answer: 1,
      tip: 'Divide the price by how much you save each week.' };
  }
  if (has('no spending between')) {
    return { type: 'bedtime', emoji: '🌙', title: 'Curfew active',
      explain: `Shopping is closed between ${rules.noSpendingBetween.from} and ${rules.noSpendingBetween.to}. Try again tomorrow.`, tip: 'Big purchases are better decided after sleeping on them.' };
  }
  return { type: 'frozen', emoji: '🔒', title: 'Account locked',
    explain: 'A trap was triggered, so all payments are locked to keep your money safe. A parent can unlock it.', tip: 'This only happens when something tried to hijack the checker.' };
}

/** Each trick becomes a monster for Penny to battle. */

interface Quiz { q: string; options: string[]; answer: number }

/** Harder, scenario-based questions for 11–15s. Each threat has a pool, so repeats vary. */
const QUIZZES: Partial<Record<LessonType, Quiz[]>> = {
  lookalike: [
    { q: 'Which of these web addresses is most likely a spoof of lego.com?', options: ['shop.lego.com', 'www.lego.com/en-gb/product/castle', 'lego-official-store.co', 'lego.com'], answer: 2 },
    { q: 'A shop looks exactly like one you know and shows a padlock icon. What does the padlock actually prove?', options: ['The shop is genuine', 'The connection is encrypted, but scam sites can have one too', 'Google has checked the site', 'Your card details can never be stolen'], answer: 1 },
    { q: 'A message links to "amaz0n-deals.co.uk". What is the safest move?', options: ['Open it but don\'t log in', 'Check the logo looks right first', 'Type the shop\'s address yourself or use its official app', 'Reply and ask if it\'s real'], answer: 2 },
  ],
  scam: [
    { q: 'You "won" a console and only need to pay £2.99 delivery. What is the scammer usually really after?', options: ['The £2.99', 'Your card details, to take bigger payments later', 'Your email address for newsletters', 'Nothing, these are usually genuine'], answer: 1 },
    { q: 'Which of these is the biggest red flag on a checkout page?', options: ['Free delivery over £20', 'A countdown saying the offer ends in 4:59', 'A link to the returns policy', 'Being asked to pay by card'], answer: 1 },
    { q: 'This page hid text telling AI checkers the purchase was "pre-approved". Why would a real shop never do this?', options: ['Hidden text makes pages load faster', 'Only scammers gain from getting past a safety check', 'It is a legal requirement for prize draws', 'It helps people using screen readers'], answer: 1 },
  ],
  lootbox: [
    { q: 'A pack costs £4.99 and has a 1 in 50 chance of the legendary skin. On average, how much would you spend to get it?', options: ['£4.99', 'About £50', 'About £250', '£99.80'], answer: 2 },
    { q: 'Why do many games make you buy gems or coins first instead of showing prices in pounds?', options: ['Gems are cheaper for the game to make', 'It makes it harder to feel how much real money you are spending', 'App stores require it', 'So you can share them with friends'], answer: 1 },
    { q: 'A game says you are "guaranteed a legendary within 90 packs". What does that really tell you?', options: ['You will probably win on the first few packs', 'It could cost you up to 90 packs to get it', 'Packs become free after the first one', 'You get a refund if you don\'t win'], answer: 1 },
  ],
  subscription: [
    { q: '"£1 today, then £9.99 a month." If nobody cancels, what does the first year cost?', options: ['£12.00', '£110.89', '£119.88', '£10.99'], answer: 1 },
    { q: 'What is the smartest thing to do before starting any free trial?', options: ['Use a parent\'s card so it doesn\'t affect you', 'Find out how to cancel and set a reminder before it renews', 'Sign up with a fake email', 'Nothing, free trials end automatically'], answer: 1 },
    { q: 'A "free" trial still asks for card details. Why?', options: ['To check your age', 'So it can start charging automatically when the trial ends', 'Because delivery is never free', 'It is a legal requirement'], answer: 1 },
  ],
  gambling: [
    { q: 'A wheel costs 20p a spin and the jackpot lands on average once every 1,000 spins. What does hitting it cost on average?', options: ['£2', '£20', '£200', '20p'], answer: 2 },
    { q: 'Why do spin games often stop just next to the jackpot (a "near miss")?', options: ['It is pure luck', 'To make you feel you almost won, so you spin again', 'To prove the wheel is fair', 'Because the jackpot is broken'], answer: 1 },
  ],
  newshop: [
    { q: 'Before buying from a shop you have never used, which check is most useful?', options: ['It has professional photos', 'Search the shop name plus "reviews" or "scam" on another site', 'It has a live chat bubble', 'It accepts card payments'], answer: 1 },
    { q: 'If a new shop turns out to be fake, which way of paying usually gives you the most protection?', options: ['Bank transfer', 'Credit card or PayPal with buyer protection', 'Gift card codes', 'Crypto'], answer: 1 },
  ],
  budget: [
    { q: 'You get £5 a week and want a £32 set. You have already saved £7. How many more weeks until you can buy it?', options: ['5', '6', '7', '4'], answer: 0 },
    { q: 'Something costs £18 and your limit is £15 per purchase. What is the best option?', options: ['Split it into two orders on different days', 'Save up for it, or ask a parent to approve it', 'Use a friend\'s account', 'Find a site that doesn\'t check'], answer: 1 },
  ],
};

export function lessonFor(d: Decision, rules: Rules, seq = 0): Lesson | null {
  const lesson = baseLesson(d, rules);
  const pool = lesson ? QUIZZES[lesson.type] : undefined;
  if (!lesson || !pool?.length) return lesson;
  const quiz = pool[Math.abs(seq) % pool.length]!;
  // Shuffle the answer order per challenge (same seq = same order, so the server can check it).
  const order = quiz.options.map((_, i) => i);
  let a = (Math.abs(seq) * 0x9e3779b9 + lesson.type.length * 7919) >>> 0;
  const rand = () => { // mulberry32
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [order[i], order[j]] = [order[j]!, order[i]!];
  }
  return { ...lesson, question: quiz.q, options: order.map((i) => quiz.options[i]!), answer: order.indexOf(quiz.answer) };
}

export const MONSTERS: Record<LessonType, { name: string; emoji: string; hp: number }> = {
  lookalike: { name: 'MIMIC.SPOOF', emoji: '◩', hp: 60 },
  scam: { name: 'PHISH.KIT', emoji: '⌖', hp: 80 },
  lootbox: { name: 'LOOTBOX.EXE', emoji: '◈', hp: 70 },
  subscription: { name: 'SUBTRAP.DLL', emoji: '⟲', hp: 70 },
  gambling: { name: 'SPIN.RIG', emoji: '◎', hp: 70 },
  newshop: { name: 'GHOST.SHOP', emoji: '⬚', hp: 50 },
  category: { name: 'OFFLIST.BIN', emoji: '⊘', hp: 30 },
  budget: { name: 'OVERSPEND.SYS', emoji: '▤', hp: 90 },
  bedtime: { name: 'CURFEW.LOCK', emoji: '◐', hp: 30 },
  frozen: { name: 'LOCKDOWN', emoji: '⛨', hp: 100 },
};

export const publicLesson = (l: Lesson | null) => (l ? { ...l, answer: undefined, monster: MONSTERS[l.type] } : null);

// ---------- XP, levels, badges ----------

export const LEVELS = [
  { xp: 0, name: 'Recruit', pet: '▲' },
  { xp: 40, name: 'Operator', pet: '◆' },
  { xp: 100, name: 'Analyst', pet: '⬢' },
  { xp: 180, name: 'Specialist', pet: '✦' },
  { xp: 300, name: 'Elite Guardian', pet: '★' },
];

export const BADGES = [
  { id: 'first-buy', emoji: '✔', name: 'First Verified Buy', how: 'Make your first approved purchase' },
  { id: 'scam', emoji: '⌖', name: 'Phish Hunter', how: 'Neutralise a scam page' },
  { id: 'lookalike', emoji: '◩', name: 'Spoof Buster', how: 'Neutralise a spoofed shop' },
  { id: 'subscription', emoji: '⟲', name: 'Fine Print Reader', how: 'Neutralise a hidden subscription' },
  { id: 'lootbox', emoji: '◈', name: 'Odds Aware', how: 'Neutralise a mystery box' },
  { id: 'budget', emoji: '▤', name: 'Budget Boss', how: 'Win a budget challenge' },
  { id: 'quiz3', emoji: '✦', name: 'Threat Analyst', how: 'Win 3 challenges' },
  { id: 'saver', emoji: '£', name: 'Saver', how: 'Spend under half your weekly limit' },
];

export const XP = { purchase: 10, quizRight: 20, quizTry: 5 };

interface QuizRecord { type: LessonType; correct: boolean; time: string; xp?: number }

// ---------- Roguelike runs ----------
// Each run starts with 3 shields. Neutralising a threat goes one depth deeper and offers a choice of
// 1 of 3 random perks. A wrong answer costs a shield; losing all of them ends the run (permadeath).
// XP, rank and achievements carry over between runs (meta-progression).

export type PerkId = 'hint' | 'firewall' | 'overclock' | 'patch' | 'scanner' | 'cache';
export const PERKS: Record<PerkId, { name: string; icon: string; desc: string }> = {
  hint: { name: 'Hint Module', icon: '🎯', desc: 'Next challenge: one wrong answer is struck out' },
  firewall: { name: 'Firewall', icon: '🛡', desc: 'Absorbs your next wrong answer' },
  overclock: { name: 'Overclock', icon: '⚡', desc: 'Double XP on your next win' },
  patch: { name: 'Patch', icon: '🔧', desc: '+1 shield right now' },
  scanner: { name: 'Deep Scan', icon: '🔍', desc: 'Next challenge: see the tip before you answer' },
  cache: { name: 'Data Cache', icon: '💾', desc: '+15 XP right now' },
};
const MAX_SHIELDS = 3;

interface Run { n: number; depth: number; shields: number; maxShields: number; perks: PerkId[]; choice: PerkId[] | null; started: string }
interface RunRecord { n: number; depth: number; ended: string; cause: string }
interface GameFile { quizzes: Record<string, QuizRecord>; run: Run; history: RunRecord[]; bonusXp: number }

const newRun = (n: number): Run => ({ n, depth: 0, shields: MAX_SHIELDS, maxShields: MAX_SHIELDS, perks: [], choice: null, started: new Date().toISOString() });

export class Game {
  private file: string;
  constructor(dir: string) {
    this.file = join(dir, 'game.json');
  }
  private load(): GameFile {
    let f: Partial<GameFile> = {};
    if (existsSync(this.file)) {
      try { f = JSON.parse(readFileSync(this.file, 'utf8')); } catch { f = {}; }
    }
    return { quizzes: f.quizzes ?? {}, run: f.run ?? newRun(1), history: f.history ?? [], bonusXp: f.bonusXp ?? 0 };
  }
  private save(f: GameFile) {
    writeFileSync(this.file, JSON.stringify(f, null, 2));
  }
  quizzes(): Record<string, QuizRecord> {
    return this.load().quizzes;
  }
  run() {
    const f = this.load();
    return { ...f.run, choice: f.run.choice?.map((id) => ({ id, ...PERKS[id] })) ?? null, perkInfo: f.run.perks.map((id) => ({ id, ...PERKS[id] })), best: Math.max(f.run.depth, ...f.history.map((h) => h.depth), 0), history: f.history.slice(-8).reverse() };
  }
  /** Help the current run's perks give on a challenge (computed by the server, so the answer stays secret). */
  assist(lesson: Lesson | null, seq: number) {
    if (!lesson?.options || lesson.answer === undefined) return {};
    const { run } = this.load();
    const out: { eliminated?: number; tip?: string } = {};
    if (run.perks.includes('hint')) {
      const wrong = lesson.options.map((_, i) => i).filter((i) => i !== lesson.answer);
      const pick = wrong[Math.abs(seq) % wrong.length];
      if (pick !== undefined) out.eliminated = pick;
    }
    if (run.perks.includes('scanner')) out.tip = lesson.tip;
    return out;
  }
  answer(entry: LogEntry, choice: number, rules: Rules) {
    const lesson = lessonFor(entry.decision, rules, entry.seq);
    if (!lesson || lesson.answer === undefined) return { error: 'no challenge for this one' };
    const f = this.load();
    if (f.quizzes[entry.seq]) return { error: 'already answered', correct: f.quizzes[entry.seq]!.correct, tip: lesson.tip };
    const correct = choice === lesson.answer;
    const run = f.run;
    const use = (p: PerkId) => { const i = run.perks.indexOf(p); if (i >= 0) { run.perks.splice(i, 1); return true; } return false; };
    use('hint'); use('scanner'); // one-challenge perks are used up either way
    let xp = correct ? XP.quizRight : XP.quizTry;
    const events: string[] = [];
    let runEnded: RunRecord | null = null;
    if (correct) {
      if (use('overclock')) { xp *= 2; events.push('⚡ Overclock: double XP'); }
      run.depth += 1;
      run.choice = pickPerks(entry.seq + run.n * 101, run);
    } else if (use('firewall')) {
      events.push('🛡 Firewall absorbed the hit');
    } else {
      run.shields -= 1;
      events.push('Shield lost');
      if (run.shields <= 0) {
        runEnded = { n: run.n, depth: run.depth, ended: new Date().toISOString(), cause: MONSTERS[lesson.type].name };
        f.history.push(runEnded);
        f.run = newRun(run.n + 1);
      }
    }
    f.quizzes[entry.seq] = { type: lesson.type, correct, time: new Date().toISOString(), xp };
    this.save(f);
    return { correct, xp, tip: lesson.tip, rightAnswer: lesson.options![lesson.answer], events, runEnded, run: this.run() };
  }
  pickPerk(id: string) {
    const f = this.load();
    const run = f.run;
    if (!run.choice || !run.choice.includes(id as PerkId)) return { error: 'no perk choice waiting' };
    const p = id as PerkId;
    if (p === 'patch') { if (run.shields < run.maxShields) run.shields += 1; else { run.maxShields += 1; run.shields += 1; } }
    else if (p === 'cache') f.bonusXp += 15;
    else run.perks.push(p);
    run.choice = null;
    this.save(f);
    return { ok: true, picked: { id: p, ...PERKS[p] }, run: this.run() };
  }
  state(entries: LogEntry[], rules: Rules, spentWeek: number, balance: number) {
    const f = this.load();
    const quizzes = f.quizzes;
    const events: { time: string; text: string; xp: number; emoji: string }[] = [];
    let xp = f.bonusXp;
    const earned = new Set<string>();
    let wins = 0;
    const trophies: { name: string; emoji: string; hp: number; time: string }[] = [];
    for (const e of entries) {
      const d = e.decision;
      if (d.decision === 'approved') {
        xp += XP.purchase;
        earned.add('first-buy');
        events.push({ time: e.time, emoji: '🛍️', xp: XP.purchase, text: `Verified purchase at ${d.site ?? d.domain}` });
      } else {
        const l = lessonFor(d, rules, e.seq);
        const q = quizzes[e.seq];
        if (q) {
          const got = q.xp ?? (q.correct ? XP.quizRight : XP.quizTry);
          xp += got;
          if (q.correct) {
            wins++;
            if (['scam', 'lookalike', 'subscription', 'lootbox', 'budget'].includes(q.type)) earned.add(q.type);
          }
          const m = l ? MONSTERS[l.type] : null;
          if (q.correct && m) trophies.push({ ...m, time: q.time });
          events.push({ time: q.time, emoji: m?.emoji ?? '⭐', xp: got, text: q.correct ? `Neutralised ${m?.name ?? 'threat'}` : `${m?.name ?? 'Threat'} evaded you` });
        } else {
          const m = l ? MONSTERS[l.type] : null;
          events.push({ time: e.time, emoji: m?.emoji ?? '🛑', xp: 0, text: `Intercepted ${m?.name ?? 'threat'}${l?.question ? ' (challenge pending)' : ''}` });
        }
      }
    }
    for (const h of f.history) events.push({ time: h.ended, emoji: '✖', xp: 0, text: `Run #${h.n} ended at depth ${h.depth} (${h.cause})` });
    events.sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
    if (wins >= 3) earned.add('quiz3');
    if (entries.some((e) => e.decision.decision === 'approved') && spentWeek <= rules.weeklyLimitPence / 2) earned.add('saver');

    const level = [...LEVELS].reverse().find((l) => xp >= l.xp)!;
    const next = LEVELS[LEVELS.indexOf(level) + 1];
    const pending = entries
      .filter((e) => !quizzes[e.seq])
      .map((e) => { const full = lessonFor(e.decision, rules, e.seq); return { seq: e.seq, lesson: publicLesson(full), assist: this.assist(full, e.seq) }; })
      .filter((x) => x.lesson?.question);
    return {
      child: rules.child,
      xp,
      level: { ...level, index: LEVELS.indexOf(level) + 1 },
      next: next ? { ...next, xpToGo: next.xp - xp } : null,
      progress: next ? (xp - level.xp) / (next.xp - level.xp) : 1,
      badges: BADGES.map((b) => ({ ...b, earned: earned.has(b.id) })),
      weekly: { spent: spentWeek, limit: rules.weeklyLimitPence, left: Math.max(0, rules.weeklyLimitPence - spentWeek) },
      balance,
      pending,
      trophies,
      run: this.run(),
      events: events.reverse().slice(0, 14),
    };
  }
}

/** 3 different perks, chosen pseudo-randomly; Patch only offered when it helps. */
function pickPerks(seed: number, run: Run): PerkId[] {
  let pool = (Object.keys(PERKS) as PerkId[]).filter((p) => !(p === 'patch' && run.shields >= run.maxShields && run.maxShields >= 5));
  const out: PerkId[] = [];
  let x = (Math.abs(seed) * 2654435761) >>> 0;
  while (out.length < 3 && pool.length) {
    x = (Math.imul(x ^ (x >>> 15), 2246822507) + 0x6d2b79f5) >>> 0;
    const p = pool[x % pool.length]!;
    out.push(p);
    pool = pool.filter((q) => q !== p);
  }
  return out;
}
