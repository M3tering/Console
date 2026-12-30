import { accountHandler } from './accounts';
import { handleMessage } from '../services/mqtt';
import { getMeterByPublicKey, getMeterNoncesAfter, mergeBillingSnapshot, readBillingSnapshot, setResumeHint } from '../store/sqlite';
import { knownChainNonce, resumePoint } from '../lib/nonce-gaps';
import { uplinkPayload } from '../lib/uplink-payload';
import { DurableProcessor, BillingSnapshot } from './processor';
import { managedBilling } from './billing-context';
import type { UplinkEvent } from './protocol';
import { verifyPayloadSignature, distributeManaged } from '../lib/utils';
import { meterIdFromPublicKeyContractCall, meterLatestNonceContractCall } from '../utils/contracts';
import { createLogger } from '../utils/logger';

/** The decided report's nonce, or undefined when the event carries no readable payload. */
function decidedNonce(event:UplinkEvent):number|undefined {
  try{return uplinkPayload(event as never).bytes.readUInt32BE(0);}catch{return undefined;}
}
export function billingSnapshot(event:UplinkEvent):BillingSnapshot {
  const snapshot=readBillingSnapshot(event.deviceInfo.devEui,decidedNonce(event));
  // Central (and standalone) hold the whole history: tell the gateway where the meter continues, so it
  // steers the meter the same way when it decides alone. A gateway's own view is partial: it says nothing.
  const meter=snapshot.meter,chain=meter?knownChainNonce(meter.tokenId):undefined;
  if(meter&&chain!==undefined&&process.env.CONSOLE_ROLE!=='gateway')
    snapshot.resume=resumePoint(chain,meter.latestNonce,getMeterNoncesAfter(meter.tokenId,chain)).resume;
  return snapshot;
}
export function createBillingProcessor(filename:string):DurableProcessor {
  const processor = new DurableProcessor(filename,async(event,sink)=>{
    const context={id:event.deduplicationId!,distribution:[]};
    await managedBilling.run(context,()=>handleMessage(Buffer.from(JSON.stringify(event)),sink));
    void distributeManaged(context.distribution).catch(()=>{});
  },billingSnapshot,importBillingSnapshot);
  if (process.env.METER_FORMAT === '0') processor.accounts = accountHandler;
  return processor;
}

const logger=createLogger('[central]');
/** Accept another decider's billing state (a gateway's fallback decisions) after
 * checking it against the meter's signatures, its token and the chain. */
export async function importBillingSnapshot(snapshot:BillingSnapshot, distribute=true):Promise<void> {
      const meter=snapshot.meter;if(!meter)return;
      const known=getMeterByPublicKey(meter.publicKey);
      // Preserve the established billing route. A new route must match the active onchain key.
      const token=known?.tokenId ?? await meterIdFromPublicKeyContractCall(meter.publicKey);
      if(token!==meter.tokenId)throw new Error('Reconciliation meter token does not match the contract.');
      const chainNonce=await meterLatestNonceContractCall(token);
      if(!Number.isSafeInteger(chainNonce)||chainNonce<0)throw new Error('Cannot verify reconciliation against the chain.');
      let supportedNonce=Math.max(known?.latestNonce??-1,chainNonce);
      const records=[...snapshot.transactions].sort((a,b)=>a.nonce-b.nonce);
      // First contact: central has never seen this meter, for example a gateway that ran
      // standalone before joining central. Its history is not here, so start from the oldest
      // meter-signed record (still checked below). Once central knows the meter, gaps are refused.
      if(!known&&records.length&&records[0].nonce>supportedNonce+1){
        logger.warn(`Meter ${token} is new to central: starting its history at nonce ${records[0].nonce} (chain has ${chainNonce}); earlier readings stay with the gateway that billed them.`);
        supportedNonce=records[0].nonce-1;
      }
      for(const record of records){
        const bytes=Buffer.from(record.raw,'hex');
        if(record.identifier!==token || record.nonce!==bytes.readUInt32BE(0) ||
          bytes.length<74 || !verifyPayloadSignature(bytes,Buffer.from(meter.publicKey.replace(/^0x/,''),'hex')))throw new Error('Invalid signed reconciliation record.');
        // A first-contact snapshot may hold a gap-filling reading and the latest one: both signed, start each.
        if(!known)supportedNonce=Math.max(supportedNonce,record.nonce-1);
        if(record.nonce>supportedNonce+1)throw new Error(`Reconciliation has a gap before nonce ${record.nonce} (central can confirm up to ${supportedNonce}).`);
        supportedNonce=Math.max(supportedNonce,record.nonce);
      }
      if(meter.latestNonce>supportedNonce)throw new Error(`Reconciliation nonce ${meter.latestNonce} is not supported by signed records or the chain (up to ${supportedNonce}).`);
      mergeBillingSnapshot(snapshot);
      // A gateway follows central's view of where the meter continues. An older central sends no resume
      // point: then the gateway continues after the highest nonce, as it always did.
      if(process.env.CONSOLE_ROLE==='gateway')setResumeHint(token,snapshot.resume??Math.max(known?.latestNonce??-1,meter.latestNonce));
      // Only central publishes what another decider handed over. (Older gateways may list readings they
      // already sent to the prover; that is ignored: the prover is resent until the chain confirms.)
      if(process.env.CONSOLE_ROLE!=='central'||!distribute)return;
      void distributeManaged(snapshot.transactions).catch(()=>{});
}
