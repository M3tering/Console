import { parseAccount, PAYLOAD_BYTES, verifyAccount } from '../lib/protocol/account';
import { uplinkPayload } from '../lib/uplink-payload';
import type { Outcome } from './processor';
import type { UplinkEvent } from './protocol';

// The agent can check that a reply authenticates under the request's signer.
// Each Console independently checks the active Rollup key before accepting evidence.
export function checkAccountOutcome(event: UplinkEvent, outcome: Outcome) {
  const account = outcome.snapshot?.account;
  if (!account || outcome.active || outcome.state !== 'decided' || outcome.id !== event.deduplicationId ||
      (event.m3ter_id !== undefined && event.m3ter_id !== account.id)) throw new Error('Unbound account receipt');
  const signer = Buffer.from(account.key.slice(2), 'hex');
  const request = parseAccount(uplinkPayload(event).bytes);
  if (request.extra.length === 32 && !request.extra.equals(signer)) throw new Error('Conflicting account signer');
  verifyAccount(request.message, request.signature, signer);
  const reply = outcome.decision;
  if (!reply) return { ...account, evidence: request.total ? request.payload : undefined };
  if (request.total !== 0n || reply.fPort !== 4 || reply.confirmed || reply.bytes.length !== PAYLOAD_BYTES ||
      reply.devEui.toLowerCase() !== event.deviceInfo.devEui.toLowerCase()) throw new Error('Unexpected account reply');
  const recovery = parseAccount(Buffer.from(reply.bytes));
  if (!verifyAccount(recovery.message, recovery.signature, signer)) throw new Error('Empty recovery account');
  return { ...account, evidence: recovery.payload };
}
