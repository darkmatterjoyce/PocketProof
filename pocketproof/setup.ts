// One-off setup: creates the guard's wallet, three pretend shop wallets and the parent's rules.
//   npm run pp:setup            keeps existing keys and rules
//   npm run pp:setup -- --reset  starts again (new keys, empty log)
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadKeypairFile } from '../solana/index.ts';
import { rulesHash, rulesSchema, type Rules } from './policy.ts';

export const PP_DIR = import.meta.dirname;
export const KEYS_DIR = join(PP_DIR, 'keys');
export const DATA_DIR = join(PP_DIR, 'data');
export const GUARD_KEY = join(KEYS_DIR, 'guard-keypair.json');
export const RULES_FILE = join(PP_DIR, 'rules.json');
export const LOG_FILE = join(DATA_DIR, 'records.jsonl');

/** A solana-keygen style file: 32 secret bytes then 32 public bytes. */
function writeKeypairFile(path: string): void {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const d = Buffer.from(privateKey.export({ format: 'jwk' }).d as string, 'base64url');
  const x = Buffer.from(publicKey.export({ format: 'jwk' }).x as string, 'base64url');
  writeFileSync(path, JSON.stringify([...d, ...x]), { mode: 0o600 });
}

async function main() {
  const reset = process.argv.includes('--reset');
  if (reset) {
    rmSync(KEYS_DIR, { recursive: true, force: true });
    rmSync(DATA_DIR, { recursive: true, force: true });
    rmSync(RULES_FILE, { force: true });
  }
  mkdirSync(KEYS_DIR, { recursive: true });
  mkdirSync(DATA_DIR, { recursive: true });

  if (!existsSync(GUARD_KEY)) writeKeypairFile(GUARD_KEY);
  const guard = await loadKeypairFile(GUARD_KEY);

  if (!existsSync(RULES_FILE)) {
    const shops: Rules['approvedShops'] = [];
    for (const [id, name, category] of [
      ['canteen', 'School Canteen', 'food'],
      ['bookshop', 'Corner Bookshop', 'books'],
      ['toyshop', 'Brick and Block Toys', 'toys'],
    ] as const) {
      const file = join(KEYS_DIR, `shop-${id}-keypair.json`);
      if (!existsSync(file)) writeKeypairFile(file);
      shops.push({ id, name, category, address: (await loadKeypairFile(file)).address });
    }
    const rules: Rules = rulesSchema.parse({
      version: 1,
      child: 'Sam',
      approvedShops: shops,
      blockedCategories: ['games', 'sweets'],
      maxPerPurchasePence: 500,
      weeklyLimitPence: 1500,
      noSpendingBetween: { from: '20:00', to: '07:00', timeZone: 'Europe/London' },
      savingsPot: { name: 'LEGO set', goalPence: 4000, lockedUntilGoal: true },
      startingBalances: { spendingPence: 1200, savingsPence: 2500 },
    });
    writeFileSync(RULES_FILE, JSON.stringify(rules, null, 2) + '\n');
  }

  const { loadRules } = await import('./policy.ts');
  const rules = loadRules(RULES_FILE);
  console.log('PocketProof is set up.');
  console.log(`  Guard wallet (holds ${rules.child}'s money): ${guard.address}`);
  console.log(`  Rules file: pocketproof/rules.json  (hash ${rulesHash(rules).slice(0, 16)}…)`);
  console.log('  For devnet mode, fund the guard wallet with test SOL: https://faucet.solana.com');
}

if (import.meta.main ?? process.argv[1]?.endsWith('setup.ts')) await main();
