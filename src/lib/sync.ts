import {
  getMeterByPublicKey,
  getMeterByTokenId,
  getAllMeterRecords,
  getAllTransactionRecords,
  pruneTransactionsAfter,
  pruneTransactionsBefore,
  updateMeterNonce,
} from '../store/sqlite';
import {
  provider,
  ccipRevenueReader as ccipRevenueReaderContract,
  priceContext as priceContextContract,
} from '../services/contracts';
import { ZeroAddress } from 'ethers';
import { retry } from './utils';
import type { TransactionRecord, VerifierInfo } from '../types';
import { meterLatestNonceContractCall } from '../utils/contracts';
import { createLogger } from '../utils/logger';

const logger = createLogger('[sync]');

// Cache for verifiers - populated once on startup
let verifiersCache: VerifierInfo[] | null = null;
let isCacheInitialized = false;

/**
 * Initialize verifiers cache on program startup
 * Fetches all verifiers and resolves their ENS names once
 * Throws error if any fetch/resolution fails
 */
export async function initializeVerifiersCache(): Promise<void> {
  try {
    logger.info('Initializing verifiers cache...');

    // Get the number of verifiers
    const verifierCount = Number(await retry(() => ccipRevenueReaderContract.verifierCount()));
    logger.info(`Found ${verifierCount} verifiers to cache`);

    const verifiers: VerifierInfo[] = [];

    // Fetch all verifiers and resolve their ENS names
    for (let i = 0; i < verifierCount; i++) {
      try {
        // Get verifier info (ensName, targetContractAddress)
        const [ensName, targetAddress] = await retry(() => ccipRevenueReaderContract.verifiers(i));

        logger.info(`Fetching verifier ${i}: ENS: ${ensName}, target: ${targetAddress}`);

        // Resolve ENS name to get the verifier address
        const verifierAddress = await retry(() => provider.resolveName(ensName));

        if (!verifierAddress || verifierAddress === ZeroAddress) {
          throw new Error(`Failed to resolve ENS name: ${ensName}`);
        }

        logger.info(`Resolved ${ensName} to verifier address: ${verifierAddress}`);

        verifiers.push({
          ensName,
          targetAddress,
          verifierAddress,
        });
      } catch (error) {
        logger.error(`Failed to initialize verifier ${i}:`, error);
        throw error; // Fail fast as requested
      }
    }

    // Cache the verifiers
    verifiersCache = verifiers;
    isCacheInitialized = true;

    logger.info(`Successfully cached ${verifiers.length} verifiers`);
  } catch (error) {
    logger.error('Failed to initialize verifiers cache:', error);
    isCacheInitialized = false;
    verifiersCache = null;
    throw error;
  }
}

/**
 * Get cached verifiers, throws error if cache is not initialized
 */
async function getCachedVerifiers(): Promise<VerifierInfo[]> {
  if (!isCacheInitialized || !verifiersCache) {
    await initializeVerifiersCache();
  }
  return verifiersCache!;
}

/**
 * Check if verifiers cache is initialized
 */
export function isVerifiersCacheInitialized(): boolean {
  return isCacheInitialized && verifiersCache !== null;
}

/**
 * Get the number of cached verifiers
 */
export function getCachedVerifiersCount(): number {
  return verifiersCache?.length ?? 0;
}

export async function pruneAndSyncOnchain(meterIdentifier: number | string): Promise<number> {
  const meter =
    typeof meterIdentifier === 'number' ? getMeterByTokenId(meterIdentifier) : getMeterByPublicKey(meterIdentifier);

  if (!meter) {
    throw new Error(`Meter with identifier ${meterIdentifier} not found`);
  }

  // Check the latest nonce on the blockchain
  const onchainNonce = await meterLatestNonceContractCall(meter.tokenId, 'finalized');
  const latestNonce = meter.latestNonce;

  if (onchainNonce > latestNonce) {
    const publicKey = meter.publicKey;
    // If the onchain nonce is greater, update the local record
    updateMeterNonce(publicKey, onchainNonce);
  }
  // Retain the latest confirmed record for exact retransmission comparison.
  // Scheduled publishers exclude it from their pending batches.
  pruneTransactionsBefore(onchainNonce, meter.tokenId);

  return onchainNonce;
}

export async function getLatestTransactionNonce(meterIdentifier: number): Promise<number> {
  // get latest nonce from chain
  let latestNonce = await meterLatestNonceContractCall(meterIdentifier);

  // check local state for the highest nonce we have
  let localLatestNonce = (getMeterByTokenId(meterIdentifier))?.latestNonce || 0;

  if (localLatestNonce > latestNonce) {
    latestNonce = localLatestNonce;
  }

  pruneTransactionsAfter(latestNonce, meterIdentifier); // remove zombie transaction records (just in case)

  return latestNonce;
}

// get revenue across supported chains
export async function getCrossChainRevenue(tokenId: number): Promise<bigint> {
  try {
    // Use cached verifiers instead of fetching them each time
    const verifiers = await getCachedVerifiers();

    let totalRevenue = 0n;

    // Iterate through all cached verifiers and get revenue from each chain
    for (const verifier of verifiers) {
      try {
        logger.info(
          `Getting revenue from ENS: ${verifier.ensName}, target: ${verifier.targetAddress}, verifier: ${verifier.verifierAddress}`,
        );

        // Get revenue from this specific chain using CCIP read
        // Parameters: tokenId, target (L2 contract), verifier (resolved from ENS)
        const revenue = await retry(() =>
          ccipRevenueReaderContract.read(tokenId, verifier.targetAddress, verifier.verifierAddress, {
            enableCcipRead: true,
          }),
        );
        const revenueAmount = BigInt(revenue);

        logger.info(`Revenue from ${verifier.ensName} (${verifier.verifierAddress}): ${revenueAmount}`);
        totalRevenue += revenueAmount;
      } catch (error) {
        logger.error(`Failed to get revenue from verifier ${verifier.ensName}:`, error);
        throw error; // A partial total must not be used to decide a meter's balance.
      }
    }

    logger.info(`Total cross-chain revenue for token ${tokenId}: ${totalRevenue}`);
    return totalRevenue;
  } catch (error) {
    logger.error(`Failed to get cross-chain revenue for token ${tokenId}:`, error);
    throw error;
  }
}

// get owed from price context
export async function getOwedFromPriceContext(tokenId: number): Promise<bigint> {
  try {
    return await retry(async () => {
      logger.info(`Getting owed amount for token ${tokenId} from price context`);

      // Call the price context to get the amount the user owes with CCIP read enabled
      const owedAmount = await priceContextContract.owed(tokenId);
      const owed = BigInt(owedAmount);

      logger.info(`Owed amount for token ${tokenId}: ${owed}`);
      return owed;
    });
  } catch (error) {
    logger.error(`Failed to get owed amount for token ${tokenId}:`, error);
    throw error;
  }
}

/** Only publish records for meters whose chain synchronization succeeded. */
// Gateway retention also requires an exact central receipt. A gossip scan may only read.
export function getPendingGatewayActions() {
  return pendingTransactions(true);
}
export function getSyncedPendingTransactions() {
  return pendingTransactions(false);
}
async function pendingTransactions(readOnly: boolean) {
  const synced = new Map<number, number>();
  for (const meter of getAllMeterRecords()) {
    try { const nonce = readOnly ? await meterLatestNonceContractCall(meter.tokenId, 'finalized') : await pruneAndSyncOnchain(meter.publicKey); synced.set(meter.tokenId, nonce); }
    catch (error) { logger.error(`Could not synchronize meter ${meter.tokenId}:`, error); }
  }
  const pending = getAllTransactionRecords().filter(record => synced.has(record.identifier) && record.nonce > synced.get(record.identifier)!);
  // A gateway holds only part of each meter's history, so a hole in its view is not a gap.
  return readOnly ? pending : contiguousFromChain(pending, synced);
}

/** Readings past a nonce gap cannot be proven until the gap is filled, so publishing them only
 * repeats work the prover cannot use. Keep, per meter, the unbroken run that follows the chain. */
export function contiguousFromChain(records: TransactionRecord[], chain: Map<number, number>): TransactionRecord[] {
  const byMeter = new Map<number, TransactionRecord[]>();
  for (const record of records) {
    const group = byMeter.get(record.identifier);
    if (group) group.push(record);
    else byMeter.set(record.identifier, [record]);
  }
  const kept: TransactionRecord[] = [];
  for (const [meter, list] of byMeter) {
    let next = chain.get(meter)! + 1;
    for (const record of list.sort((a, b) => a.nonce - b.nonce)) {
      if (record.nonce !== next) break;
      kept.push(record); next++;
    }
  }
  return kept;
}
