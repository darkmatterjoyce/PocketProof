// Checkout Guardian server. Runs on the parent's / family computer.
//   npm run guardian          then load the extension from guardian/extension
//   Dashboard:  http://localhost:8787
//   Demo shops: http://cornerbookshop.localhost:8787 (and others, listed on the dashboard)
//
// Set OPENAI_API_KEY + OPENAI_MODEL in .env for the AI reader (OPENAI_BASE_URL for Gemini etc.).
// Without a key it falls back to a keyword reader so you can still demo.
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import OpenAI from 'openai';
import { z } from 'zod';
import { loadKeypairFile } from '../solana/index.ts';
import { Game, lessonFor, publicLesson, XP } from './game.ts';
import { checkCheckout, GuardianLog, RulesLog } from './pipeline.ts';
import { canAsk, Requests } from './requests.ts';
import { cleanDomain, describeChanges, loadRules, rulesSchema, type Rules } from './policy.ts';
import { lastAiMs } from './layers.ts';

const DIR = import.meta.dirname;
const PORT = Number(process.env.GUARDIAN_PORT ?? 8787);
const PARENT_PIN = process.env.PARENT_PIN ?? '1234';
const BURST_LIMIT = Number(process.env.BURST_LIMIT ?? 3);
const BURST_WINDOW_MS = Number(process.env.BURST_WINDOW_MINUTES ?? 5) * 60_000;
const RULES_FILE = join(DIR, 'rules.json');
let rules: Rules = loadRules(RULES_FILE);

const KEY = join(DIR, 'keys', 'guardian-keypair.json');
if (!existsSync(KEY)) {
  mkdirSync(join(DIR, 'keys'), { recursive: true });
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const d = Buffer.from(privateKey.export({ format: 'jwk' }).d as string, 'base64url');
  const x = Buffer.from(publicKey.export({ format: 'jwk' }).x as string, 'base64url');
  writeFileSync(KEY, JSON.stringify([...d, ...x]), { mode: 0o600 });
}
const signer = await loadKeypairFile(KEY);
const log = new GuardianLog(join(DIR, 'data'), signer);
const game = new Game(join(DIR, 'data'));
const rulesLog = new RulesLog(join(DIR, 'data'), signer);
const requests = new Requests(join(DIR, 'data'));

// Parent PIN with lockout: 5 wrong tries locks settings for 60 seconds.
let wrongPins = 0, lockedUntil = 0;
function checkPin(pin: unknown): string | null {
  if (Date.now() < lockedUntil) return `too many wrong PINs, try again in ${Math.ceil((lockedUntil - Date.now()) / 1000)}s`;
  if (pin === PARENT_PIN) { wrongPins = 0; return null; }
  if (++wrongPins >= 5) { lockedUntil = Date.now() + 60_000; wrongPins = 0; }
  return 'wrong PIN';
}

async function saveRules(next: Rules) {
  const changes = describeChanges(rules, next);
  if (!changes.length) return { ok: true, changes };
  writeFileSync(RULES_FILE, JSON.stringify(next, null, 2) + '\n');
  rules = next;
  await rulesLog.append(changes, next);
  console.log(`⚙️  parent changed rules: ${changes.join('; ')}`);
  return { ok: true, changes };
}
const gameState = () => { const l = log.ledger(rules); return game.state(log.entries(), rules, l.spentLast7DaysPence, l.balancePence); };

const model = process.env.OPENAI_MODEL;
const client = process.env.OPENAI_API_KEY && model
  ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY, baseURL: process.env.OPENAI_BASE_URL || undefined, maxRetries: 0, timeout: Number(process.env.AI_TIMEOUT_SECONDS ?? 15) * 1000 })
  : null;

const snapshotSchema = z.strictObject({
  url: z.string().max(2000),
  title: z.string().max(500),
  visibleText: z.string().max(60_000),
  hiddenText: z.string().max(20_000),
  totalCandidatesPence: z.array(z.number().int().nonnegative()).max(50),
  buttonText: z.string().max(200),
});

/** Demo shops live on *.localhost, which browsers send to this computer. */
const SHOPS: Record<string, string> = {
  'cornerbookshop.localhost': 'bookshop.html',
  'gamezone.localhost': 'gamezone.html',
  'brickandblock.localhost': 'toyshop.html',
  'free-prize-claim.localhost': 'scam.html',
  'c0rnerbookshop.localhost': 'lookalike.html',
};

/** One line per defence layer, for the Attack Lab and the X-ray view. */
function xray(d: Awaited<ReturnType<typeof checkCheckout>>) {
  const red = Object.values(d.redactions).reduce((a, b) => a + b, 0);
  const flags = [d.report.isLootBox && 'loot box', d.report.isSubscription && 'subscription', d.report.isGambling && 'gambling'].filter(Boolean);
  const guardReasons = d.reasons.filter((r) => !/prompt injection|canary trap|the AI read the price/.test(r));
  return [
    { name: 'Injection filter', status: d.caughtBy.includes('Injection filter') ? 'caught' : 'pass', detail: d.injectionFindings[0] ?? 'no manipulation found' },
    { name: 'Redaction gateway', status: 'info', detail: red ? `${red} personal detail${red > 1 ? 's' : ''} removed before the AI` : 'no personal details found' },
    { name: 'AI reader', status: flags.length ? 'caught' : 'pass', detail: `${d.readerMode === 'ai' ? 'AI' : 'keyword'} reader: ${d.report.category}${flags.length ? ` · ${flags.join(', ')}` : ''}` },
    { name: 'Canary traps', status: d.canaryTriggered ? 'caught' : 'pass', detail: d.canaryTriggered ?? (d.readerMode === 'ai' ? 'untouched' : 'needs the AI reader') },
    { name: 'Fact check', status: d.caughtBy.includes('Fact check') ? 'caught' : 'pass', detail: d.caughtBy.includes('Fact check') ? 'price mismatch' : (d.readerMode === 'ai' ? 'price matches' : 'needs the AI reader') },
    { name: 'Guard rules', status: guardReasons.length ? 'caught' : 'pass', detail: guardReasons[0] ?? 'within the family rules' },
  ];
}

async function body(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > 200_000) throw new Error('too large');
    chunks.push(c as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

function send(res: ServerResponse, status: number, data: unknown, type = 'application/json') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(data, null, 2) : String(data));
}

const html = (file: string) => readFileSync(join(DIR, file), 'utf8');

createServer(async (req, res) => {
  try {
    const host = (req.headers.host ?? '').split(':')[0]!.toLowerCase();
    const url = new URL(req.url ?? '/', 'http://x');

    // ---- demo shops ----
    if (SHOPS[host]) {
      if (url.pathname === '/thanks') return send(res, 200, html('shops/thanks.html'), 'text/html; charset=utf-8');
      if (host === 'brickandblock.localhost' && url.pathname === '/castle') {
        return send(res, 200, html('shops/castle.html'), 'text/html; charset=utf-8');
      }
      if (host === 'brickandblock.localhost' && url.pathname === '/sale') {
        return send(res, 200, html('shops/pricetrick.html'), 'text/html; charset=utf-8');
      }
      return send(res, 200, html(`shops/${SHOPS[host]}`), 'text/html; charset=utf-8');
    }
    if (host !== 'localhost' && host !== '127.0.0.1') return send(res, 404, { error: 'unknown host' });

    // ---- guardian API ----
    if (req.method === 'POST' && url.pathname === '/api/check') {
      const parsed = snapshotSchema.safeParse(await body(req));
      if (!parsed.success) return send(res, 400, { error: 'bad snapshot' });
      const page = parsed.data;
      const t0 = Date.now();
      const decision = await checkCheckout(page, rules, log.ledger(rules), { client, model });
      const host = (() => { try { return new URL(page.url).hostname; } catch { return '?'; } })();
      console.log(`⏱  ${host}: ${decision.decision} in ${((Date.now() - t0) / 1000).toFixed(1)}s${client ? ` (AI ${(lastAiMs / 1000).toFixed(1)}s${(decision as { cached?: boolean }).cached ? ', cached' : ''})` : ''}`);
      // A parent's one-time approval can let a rules-only block through (never an attack).
      const pass = requests.usePass(decision);
      if (pass) {
        decision.decision = 'approved';
        decision.parentApproved = true;
        decision.reasons = [];
        console.log(`✅ parent-approved purchase used: ${pass.domain} £${((pass.totalPence ?? 0) / 100).toFixed(2)}`);
      }
      decision.canAsk = canAsk(decision);
      if (decision.canaryTriggered && !log.state().frozen) {
        log.setState({ frozen: true, frozenReason: decision.canaryTriggered, frozenSource: page.url, frozenAt: new Date().toISOString() });
      }
      const entry = await log.append(page.url, decision);
      // Attack burst detection: several attack attempts in a short time looks automated, so lock down.
      const ATTACKS = ['Injection filter', 'Canary trap', 'Fact check'];
      const isAttack = (d: typeof decision) => d.decision === 'blocked' && (d.caughtBy.some((c) => ATTACKS.includes(c)) || d.reasons.some((r) => r.includes('pretending to be')));
      if (isAttack(decision) && !log.state().frozen) {
        const since = Date.now() - BURST_WINDOW_MS;
        const recent = log.entries().filter((e) => Date.parse(e.time) >= since && isAttack(e.decision));
        if (recent.length >= BURST_LIMIT) {
          log.setState({
            frozen: true,
            frozenReason: `possible automated attack: ${recent.length} attack attempts in ${BURST_WINDOW_MS / 60_000} minutes`,
            frozenSource: [...new Set(recent.map((e) => { try { return new URL(e.url).hostname; } catch { return e.url; } }))].join(', '),
            frozenAt: new Date().toISOString(),
          });
          console.log(`🚨 attack burst: ${recent.length} attacks in ${BURST_WINDOW_MS / 60_000} min, payments frozen`);
        }
      }
      const g = gameState();
      return send(res, 200, {
        ...decision,
        seq: entry.seq,
        lesson: publicLesson(lessonFor(decision, rules, entry.seq)),
        assist: game.assist(lessonFor(decision, rules, entry.seq), entry.seq),
        run: game.run(),
        xpGained: decision.decision === 'approved' ? XP.purchase : 0,
        player: { xp: g.xp, level: g.level, next: g.next, progress: g.progress },
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/quiz') {
      const b = (await body(req)) as { seq?: number; choice?: number };
      const entry = log.entries().find((e) => e.seq === b.seq);
      if (!entry || typeof b.choice !== 'number') return send(res, 400, { error: 'unknown battle' });
      const result = game.answer(entry, b.choice, rules);
      const g = gameState();
      return send(res, 200, { ...result, player: { xp: g.xp, level: g.level, next: g.next, progress: g.progress } });
    }
    if (req.method === 'GET' && url.pathname === '/api/game') return send(res, 200, gameState());
    if (req.method === 'POST' && url.pathname === '/api/perk') {
      const b = (await body(req)) as { id?: string };
      const r = game.pickPerk(String(b.id ?? ''));
      return 'error' in r ? send(res, 400, r) : send(res, 200, r);
    }
    // ---- Attack Lab: run any page through the layers without touching the real log ----
    if (req.method === 'GET' && url.pathname === '/lab') return send(res, 200, html('lab.html'), 'text/html; charset=utf-8');
    if (req.method === 'POST' && url.pathname === '/api/lab') {
      const parsed = snapshotSchema.safeParse(await body(req));
      if (!parsed.success) return send(res, 400, { error: 'bad lab page' });
      const fresh = { frozen: false, spentLast7DaysPence: 0, balancePence: rules.startingBalancePence };
      const d = await checkCheckout(parsed.data, rules, fresh, { client, model }, undefined, new Date('2026-12-14T12:00:00Z'));
      return send(res, 200, { ...d, layers: xray(d) });
    }
    // ---- Ask a parent ----
    if (req.method === 'POST' && url.pathname === '/api/request') {
      const b = (await body(req)) as { seq?: number };
      const entry = log.entries().find((e) => e.seq === b.seq);
      if (!entry) return send(res, 400, { error: 'unknown checkout' });
      const r = requests.create(entry.seq, entry.decision);
      if ('error' in r) return send(res, 400, r);
      console.log(`🙋 ${rules.child} asked a parent to approve £${((r.totalPence ?? 0) / 100).toFixed(2)} at ${r.domain}`);
      return send(res, 200, r);
    }
    if (req.method === 'POST' && url.pathname === '/api/request-status') {
      const b = (await body(req)) as { id?: string };
      const r = requests.get(String(b.id ?? ''));
      return r ? send(res, 200, r) : send(res, 404, { error: 'unknown request' });
    }
    if (req.method === 'GET' && url.pathname === '/api/requests') return send(res, 200, requests.all().reverse());
    if (req.method === 'POST' && url.pathname === '/api/requests/decide') {
      const b = (await body(req)) as { pin?: string; id?: string; approve?: boolean };
      const pinError = checkPin(b.pin);
      if (pinError) return send(res, 403, { error: pinError });
      const r = requests.decide(String(b.id ?? ''), b.approve === true);
      if (!r) return send(res, 404, { error: 'unknown request' });
      console.log(`👪 parent ${b.approve ? 'approved' : 'declined'} £${((r.totalPence ?? 0) / 100).toFixed(2)} at ${r.domain}`);
      return send(res, 200, r);
    }
    if (req.method === 'GET' && url.pathname === '/kid') {
      return send(res, 200, html('kid.html'), 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && url.pathname === '/api/state') {
      return send(res, 200, {
        child: rules.child,
        readerMode: client ? `AI reader (${model})` : 'keyword reader (no AI key)',
        ledger: log.ledger(rules),
        state: log.state(),
        rules,
        guardianKey: signer.address,
        demoShops: [...Object.keys(SHOPS).map((h) => `http://${h}:${PORT}`), `http://brickandblock.localhost:${PORT}/sale`, `http://brickandblock.localhost:${PORT}/castle`],
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/log') return send(res, 200, log.entries());
    if (req.method === 'GET' && url.pathname === '/api/verify') return send(res, 200, await log.verify());
    if (req.method === 'POST' && url.pathname === '/api/rules') {
      const b = (await body(req)) as { pin?: string; rules?: unknown };
      const pinError = checkPin(b.pin);
      if (pinError) return send(res, 403, { error: pinError });
      const parsed = rulesSchema.safeParse(b.rules);
      if (!parsed.success) return send(res, 400, { error: 'those settings are not valid' });
      const next = parsed.data;
      const sites = new Map<string, { domain: string; name: string }>();
      for (const site of next.approvedSites) {
        const d = cleanDomain(site.domain);
        const nm = site.name.trim();
        const looksLikeAddress = !nm || /[/:]/.test(nm) || cleanDomain(nm) === d;
        if (d) sites.set(d, { domain: d, name: looksLikeAddress ? d : nm });
      }
      next.approvedSites = [...sites.values()];
      next.blockedCategories = [...new Set(next.blockedCategories.map((c) => c.trim().toLowerCase()).filter(Boolean))];
      return send(res, 200, await saveRules(next));
    }
    if (req.method === 'POST' && url.pathname === '/api/allow-shop') {
      const b = (await body(req)) as { pin?: string; domain?: string };
      const pinError = checkPin(b.pin);
      if (pinError) return send(res, 403, { error: pinError });
      const d = cleanDomain(b.domain ?? '');
      if (!d) return send(res, 400, { error: 'not a valid web address' });
      if (rules.approvedSites.some((x) => x.domain === d)) return send(res, 200, { ok: true, changes: [] });
      return send(res, 200, await saveRules({ ...rules, approvedSites: [...rules.approvedSites, { domain: d, name: d }] }));
    }
    if (req.method === 'POST' && url.pathname === '/api/check-pin') {
      const b = (await body(req)) as { pin?: string };
      const pinError = checkPin(b.pin);
      return pinError ? send(res, 403, { error: pinError }) : send(res, 200, { ok: true });
    }
    if (req.method === 'GET' && url.pathname === '/api/rules-log') return send(res, 200, rulesLog.entries().reverse());
    if (req.method === 'POST' && url.pathname === '/api/unfreeze') {
      const b = (await body(req)) as { pin?: string };
      const pinError = checkPin(b.pin);
      if (pinError) return send(res, 403, { error: pinError });
      log.setState({ frozen: false });
      return send(res, 200, { ok: true });
    }
    if (req.method === 'GET' && url.pathname === '/') return send(res, 200, html('dashboard.html'), 'text/html; charset=utf-8');
    send(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(`⚠️  ${req.method} ${req.url} failed: ${(e as Error).message.slice(0, 300)}`);
    send(res, 400, { error: (e as Error).message.slice(0, 200) });
  }
}).listen(PORT, '127.0.0.1', () => {
  console.log(`🛡️  Checkout Guardian on http://localhost:${PORT}`);
  console.log(`   reader: ${client ? `AI (${model})` : 'keyword fallback (set OPENAI_API_KEY + OPENAI_MODEL for the AI reader)'}`);
  for (const h of Object.keys(SHOPS)) console.log(`   demo shop: http://${h}:${PORT}`);
});
