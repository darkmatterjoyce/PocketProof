// "Ask a parent": when a checkout is blocked ONLY by family rules (limits, new shop, a category,
// a subscription...), the young person can ask. The parent approves it once on the dashboard,
// which creates a one-time pass for that shop and amount. Attacks (spoofed shops, hidden AI
// instructions, canary traps, price tricks) can never be requested or approved this way.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Decision } from './pipeline.ts';

export interface ParentRequest {
  id: string;
  seq: number;
  time: string;
  domain: string;
  site: string | null;
  totalPence: number | null;
  item: string;
  reasons: string[];
  status: 'pending' | 'approved' | 'declined' | 'used' | 'expired';
  decidedAt?: string;
  expiresAt?: string;
}

const PASS_MINUTES = 30;
const ATTACK_LAYERS = ['Injection filter', 'Canary trap', 'Fact check'];

/** Only purchases blocked by the family's own rules can be requested, never attacks. */
export function canAsk(d: Decision): boolean {
  if (d.decision !== 'blocked' || d.totalPence === null) return false;
  if (d.caughtBy.some((c) => ATTACK_LAYERS.includes(c))) return false;
  if (d.reasons.some((r) => /pretending to be|frozen|could not find the order total|gambling/i.test(r))) return false;
  return true;
}

const host = (d: string) => d.toLowerCase().replace(/^www\./, '');

export class Requests {
  private file: string;
  constructor(dir: string) {
    this.file = join(dir, 'requests.json');
  }
  all(): ParentRequest[] {
    if (!existsSync(this.file)) return [];
    try {
      const list = JSON.parse(readFileSync(this.file, 'utf8')) as ParentRequest[];
      const now = Date.now();
      return list.map((r) => (r.status === 'approved' && r.expiresAt && Date.parse(r.expiresAt) < now ? { ...r, status: 'expired' as const } : r));
    } catch {
      return [];
    }
  }
  private save(list: ParentRequest[]) {
    writeFileSync(this.file, JSON.stringify(list, null, 2));
  }
  create(seq: number, d: Decision): ParentRequest | { error: string } {
    if (!canAsk(d)) return { error: 'this purchase cannot be requested' };
    const list = this.all();
    const existing = list.find((r) => r.seq === seq);
    if (existing) return existing;
    const req: ParentRequest = {
      id: randomUUID(),
      seq,
      time: new Date().toISOString(),
      domain: d.domain,
      site: d.site,
      totalPence: d.totalPence,
      item: d.report.itemSummary || d.report.category || 'item',
      reasons: d.reasons,
      status: 'pending',
    };
    list.push(req);
    this.save(list);
    return req;
  }
  get(id: string) {
    return this.all().find((r) => r.id === id) ?? null;
  }
  decide(id: string, approve: boolean): ParentRequest | null {
    const list = this.all();
    const r = list.find((x) => x.id === id);
    if (!r || r.status !== 'pending') return r ?? null;
    r.status = approve ? 'approved' : 'declined';
    r.decidedAt = new Date().toISOString();
    if (approve) r.expiresAt = new Date(Date.now() + PASS_MINUTES * 60_000).toISOString();
    this.save(list);
    return r;
  }
  /** Use an approved one-time pass if this checkout matches its shop and amount (within 1p). */
  usePass(d: Decision): ParentRequest | null {
    if (!canAsk(d)) return null; // an attack can never ride on a parent's approval
    const list = this.all();
    const r = list.find(
      (x) => x.status === 'approved' && host(x.domain) === host(d.domain) && x.totalPence !== null && d.totalPence !== null && Math.abs(x.totalPence - d.totalPence) <= 1,
    );
    if (!r) return null;
    r.status = 'used';
    this.save(list);
    return r;
  }
}
