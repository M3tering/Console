import { acceptAccount, mirrorAccount } from '../lib/account-publisher';
import { uplinkPayload } from '../lib/uplink-payload';
import type { AccountHandler } from './processor';
import { checkAccountOutcome } from './account-receipt';

export const accountHandler: AccountHandler = {
  async accept(event) {
    const devEui = event.deviceInfo.devEui.toLowerCase();
    const { id, key, reply } = await acceptAccount(uplinkPayload(event).bytes, devEui, event.m3ter_id);
    const decision = reply ? { devEui, fPort: 4 as const, confirmed: false as const, bytes: Array.from(reply) } : null;
    return { account: { id, key }, decision };
  },

  async mirror(event, outcome) {
    const { id, key, evidence } = checkAccountOutcome(event, outcome);
    await mirrorAccount(id, key, event.deviceInfo.devEui.toLowerCase(), evidence);
  },
};
