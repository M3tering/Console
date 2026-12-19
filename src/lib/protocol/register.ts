import { ed25519 } from '@noble/curves/ed25519';

// Only these nine bytes are protocol data. Relays choose how to transport
// signatures, device identity and any additional telemetry.
export const REGISTER_FORMAT = 0;
export const MESSAGE_BYTES = 9;

export function encodeRegister(totalMWh: bigint): Buffer {
  const message = Buffer.alloc(MESSAGE_BYTES);
  message[0] = REGISTER_FORMAT;
  message.writeBigUInt64BE(totalMWh, 1);
  return message;
}

export function decodeRegister(message: Buffer): bigint {
  if (message.length !== MESSAGE_BYTES || message[0] !== REGISTER_FORMAT) {
    throw new Error('Expected a format-zero uint64 register');
  }
  return message.readBigUInt64BE(1);
}

export function verifyRegister(message: Buffer, signature: Buffer, key: Buffer): bigint {
  const total = decodeRegister(message);
  if (key.length !== 32 || signature.length !== 64 || !ed25519.verify(signature, message, key, { zip215: false })) {
    throw new Error('Invalid register signature');
  }
  return total;
}
