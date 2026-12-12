// Devnet mode: put each decision on Solana, and read it back to check.
// An approved payment is ONE transaction holding the transfer and a memo with the record hash,
// so the money cannot move without its proof (or the proof exist without the money moving).
// A blocked attempt is a memo on its own, so parents see attempts too.
import {
  appendTransactionMessageInstructions,
  createTransactionMessage,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type KeyPairSigner,
  type Signature,
} from '@solana/kit';
import { getAddMemoInstruction, MEMO_PROGRAM_ADDRESS } from '@solana-program/memo';
import { getTransferSolInstruction } from '@solana-program/system';
import {
  confirmTransaction,
  decodeWireTransaction,
  signTransaction,
  submitTransaction,
  type SolanaRpc,
} from '../solana/index.ts';

export const memoFor = (hash: string) => `pocketproof:v1:${hash}`;

export async function postDecision(
  rpc: SolanaRpc,
  guard: KeyPairSigner,
  hash: string,
  payment: { to: Address; lamports: bigint } | null,
): Promise<Signature> {
  const memo = getAddMemoInstruction({ memo: memoFor(hash), signers: [guard] });
  const instructions = payment
    ? [getTransferSolInstruction({ source: guard, destination: payment.to, amount: payment.lamports }), memo]
    : [memo];
  const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(guard, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  const signed = await signTransaction(message);
  await submitTransaction(rpc, signed); // refuses mainnet
  const outcome = await confirmTransaction(rpc, signed);
  if (outcome.status !== 'confirmed' && outcome.status !== 'finalized') {
    throw new Error(`transaction ${signed.signature} not confirmed: ${JSON.stringify(outcome)}`);
  }
  return signed.signature;
}

/** Fetch a transaction and check it succeeded, was signed by the guard and carries this record's memo. */
export async function checkOnChain(
  rpc: SolanaRpc,
  signature: string,
  guard: string,
  hash: string,
): Promise<string | null> {
  const tx = await rpc
    .getTransaction(signature as Signature, {
      encoding: 'base64',
      maxSupportedTransactionVersion: 0,
      commitment: 'confirmed',
    })
    .send();
  if (!tx) return 'transaction not found on chain';
  if (tx.meta?.err) return 'transaction failed on chain';
  const decoded = decodeWireTransaction(Buffer.from(tx.transaction[0], 'base64'));
  if (!decoded.signatures[guard as Address]) return 'transaction was not signed by the guard';
  const { staticAccounts, instructions } = decoded.message;
  const memos = instructions
    .filter((ix) => staticAccounts[ix.programIndex] === MEMO_PROGRAM_ADDRESS)
    .map((ix) => Buffer.from(ix.data).toString('utf8'));
  if (!memos.includes(memoFor(hash))) return 'memo on chain does not match this record';
  return null;
}
