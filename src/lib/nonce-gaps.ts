/**
 * Where a meter should continue signing.
 *
 * The prover can only advance a meter's on-chain state through consecutive nonces. When the readings
 * after the chain nonce have a hole (lost, or removed because they could not be proven), everything
 * past the hole is stuck. So the meter is sent back to the end of the unbroken run that follows the
 * chain nonce and fills the hole; once it reaches the readings already held, it is sent past them.
 * With no hole this is simply the highest stored nonce, as before.
 *
 * @param chain        the meter's nonce on chain
 * @param latestNonce  the highest nonce recorded for the meter (its stored readings may be gone)
 * @param stored       stored reading nonces above `chain`, ascending
 */
export function resumePoint(chain: number, latestNonce: number, stored: number[]): { resume: number; gap: boolean } {
  let resume = chain;
  for (const nonce of stored) {
    if (nonce === resume + 1) resume = nonce;
    else if (nonce > resume + 1) break;
  }
  const highest = stored.length ? stored[stored.length - 1] : chain;
  const gap = highest > resume || latestNonce > resume;
  return { resume: gap ? resume : Math.max(resume, latestNonce), gap };
}

/** The last on-chain nonce read for each meter, so a billing snapshot (written synchronously right
 * after a decision) can say where the meter continues without another chain call. */
const chainNonces = new Map<number, number>();
export function rememberChainNonce(tokenId: number, nonce: number): void {
  chainNonces.set(tokenId, nonce);
  if (chainNonces.size > 10000) chainNonces.delete(chainNonces.keys().next().value!);
}
export function knownChainNonce(tokenId: number): number | undefined { return chainNonces.get(tokenId); }

/**
 * Where a gateway counts the meter's unbroken run from. A gateway holds only part of a meter's
 * history (central decides most reports), so a hole in its own readings may simply be readings
 * central holds. Central says where the meter continues (`hint`); the gateway starts there and walks
 * its own readings, which include every reading central decided since. Without a hint the gateway
 * holds the whole history (it registered the meter itself), so it starts from the chain like central.
 */
export function gapBase(chain: number, hint: number | null): number {
  return hint === null ? chain : Math.max(chain, hint);
}
