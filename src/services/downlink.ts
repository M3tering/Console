/** A state reply for one signed usage report, not a technician command API. */
export interface StateDownlink {
  devEui: string;
  // Managed state replies use 2. Standalone signed recovery uses 4.
  fPort: 2 | 4;
  confirmed: false;
  bytes: number[];
}
export type DownlinkSink = (decision: StateDownlink) => Promise<void>;
