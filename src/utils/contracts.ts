import { contractsReady, rollup as rollupContract } from '../services/contracts';

/** Resolve an active signer for device enrollment. A retired key still has a permanent ID. */
export async function meterIdFromPublicKeyContractCall(publicKey: string) {
  await contractsReady();
  if (!/^0x[0-9a-f]{64}$/i.test(publicKey) || /^0x0{64}$/i.test(publicKey)) throw new Error('Invalid meter key');
  const id = Number(await rollupContract.m3terId(publicKey));
  if (!Number.isSafeInteger(id) || id < 0) throw new Error('Invalid meter ID');
  const activeKey: string = await rollupContract.publicKey(id);
  if (activeKey.toLowerCase() !== publicKey.toLowerCase()) throw new Error('Inactive meter key');
  return id;
}

export async function meterLatestNonceContractCall(meterId: number, blockTag?: 'finalized') {
  await contractsReady();
  return Number(await rollupContract.nonce(meterId, blockTag ? {blockTag} : {}));
}
