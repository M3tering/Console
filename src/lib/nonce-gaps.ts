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
