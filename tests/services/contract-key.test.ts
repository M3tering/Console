import { rollup } from '../../src/services/contracts';
import { meterIdFromPublicKeyContractCall } from '../../src/utils/contracts';

jest.mock('../../src/services/contracts', () => ({
  contractsReady: jest.fn(),
  rollup: { m3terId: jest.fn(), publicKey: jest.fn() },
}));

test('device enrollment requires an active key even when reverse lookup returns ID zero', async () => {
  const key = '0x' + 'ab'.repeat(32);
  (rollup.m3terId as jest.Mock).mockResolvedValue(0n);
  (rollup.publicKey as jest.Mock).mockResolvedValueOnce(key)
    .mockResolvedValueOnce('0x' + 'cd'.repeat(32))
    .mockResolvedValueOnce('0x' + '00'.repeat(32));
  await expect(meterIdFromPublicKeyContractCall(key)).resolves.toBe(0);
  await expect(meterIdFromPublicKeyContractCall(key)).rejects.toThrow('Inactive meter key');
  await expect(meterIdFromPublicKeyContractCall(key)).rejects.toThrow('Inactive meter key');
  await expect(meterIdFromPublicKeyContractCall('0x' + '00'.repeat(32))).rejects.toThrow('Invalid meter key');
  expect(rollup.publicKey).toHaveBeenCalledTimes(3);
  expect(rollup.publicKey).toHaveBeenCalledWith(0);
});
