/** A state reply for one signed usage report, not a technician command API. */
export interface StateDownlink {
  devEui: string;
  // Billing replies use 2. Signed account recovery uses 4 in every role.
  fPort: 2 | 4;
  confirmed: false;
  bytes: number[];
}
export type DownlinkSink = (decision: StateDownlink) => Promise<void>;
