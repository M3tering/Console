import { ed25519 } from '@noble/curves/ed25519';

// The portable payload is the signed message followed by its Ed25519 signature.
export const REGISTER_FORMAT = 0;
export const MESSAGE_BYTES = 9;
export const PAYLOAD_BYTES = MESSAGE_BYTES + 64;

export function parseRegister(data: Buffer) {
  if (data.length < PAYLOAD_BYTES) throw new Error('Truncated register payload');
  const message = data.subarray(0, MESSAGE_BYTES);
  return {
    message, signature: data.subarray(MESSAGE_BYTES, PAYLOAD_BYTES),
    payload: data.subarray(0, PAYLOAD_BYTES), extra: data.subarray(PAYLOAD_BYTES),
    total: decodeRegister(message),
  };
}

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
  if (key.length !== 32 || key.equals(Buffer.alloc(32)) || signature.length !== 64 || !ed25519.verify(signature, message, key, { zip215: false })) {
    throw new Error('Invalid register signature');
  }
  return total;
}
