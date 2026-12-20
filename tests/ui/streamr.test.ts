import StreamrUI from '../../src/lib/core/streamr/ui';
import { meterLatestNonceContractCall } from '../../src/utils/contracts';
import { publishRegisters } from '../../src/lib/core/streamr/transport';
import { unsettledRegisters } from '../../src/lib/register-publisher';
import { getAllTransactionRecords, pendingRegisters } from '../../src/store/sqlite';

jest.mock('../../src/utils/contracts', () => ({ meterLatestNonceContractCall: jest.fn() }));
jest.mock('../../src/lib/core/streamr/transport', () => ({ publishRegisters: jest.fn() }));
jest.mock('../../src/lib/register-publisher', () => ({ unsettledRegisters: jest.fn() }));
jest.mock('../../src/store/sqlite', () => ({ pendingRegisters: jest.fn(), getAllTransactionRecords: jest.fn(() => []), getMeterByDevEui: jest.fn((devEui: string) => devEui === 'aaaaaaaaaaaaaaaa' ? { tokenId: 1 } : devEui === 'bbbbbbbbbbbbbbbb' ? { tokenId: 2 } : null) }));
import { configurePublications } from '../../src/central/distribution';

describe('Streamr desktop presentation', () => {
  const originalStream = process.env.STREAMR_STREAM_ID;
  beforeEach(() => jest.mocked(meterLatestNonceContractCall).mockReset().mockResolvedValue(0));
  afterEach(() => {
    if (originalStream === undefined) delete process.env.STREAMR_STREAM_ID;
    else process.env.STREAMR_STREAM_ID = originalStream;
    jest.clearAllMocks();
  });
  it('preserves application and action identifiers and displays empty status', async () => {
    delete process.env.STREAMR_STREAM_ID;
    const ui = new StreamrUI();
    expect(ui.getAppIcon()).toMatchObject({ id: 'streamr', label: 'Streamr' });
    expect(ui.getActions()[0].id).toBe('publish-now');
    const window = await ui.getAppWindow();
    expect(window.id).toBe('streamr');
    expect(window.contentHtml).toContain('No streams configured.');
    expect(window.contentHtml).toContain('disabled');
    expect(window.contentHtml).toContain("invokeAction('streamr', 'publish-now', this)");
  });
  it('renders configured streams as text and enables publishing pending transactions', async () => {
    process.env.STREAMR_STREAM_ID = 'example/<script>&"';
    (getAllTransactionRecords as jest.Mock).mockReturnValueOnce([{ identifier: 1, nonce: 1 }]);
    const window = await new StreamrUI().getAppWindow();
    expect(window.contentHtml).toContain('1 pending');
    expect(window.contentHtml).toContain('example/&lt;script&gt;&amp;&quot;');
    expect(window.contentHtml).not.toContain('<script>');
    expect(window.contentHtml).not.toContain('disabled');
  });

  describe('in each role', () => {
    const role = process.env.CONSOLE_ROLE;
    const records = [1, 2, 3].map(nonce => ({ identifier: 1, nonce, receivedAt: 1, raw: '' })).concat([{ identifier: 2, nonce: 1, receivedAt: 1, raw: '' }]);
    afterEach(() => { if (role === undefined) delete process.env.CONSOLE_ROLE; else process.env.CONSOLE_ROLE = role; });

    it('shows and publishes only outstanding format-zero registers without a nonce lookup', async () => {
      const format = process.env.METER_FORMAT;
      try {
        process.env.METER_FORMAT = '0';
        process.env.CONSOLE_ROLE = 'standalone';
        process.env.STREAMR_STREAM_ID = 'stream/a, stream/b';
        const vector = require('../register.json');
        const reading = { m3ter_id: 7, message: vector.message + vector.signature };
        jest.mocked(pendingRegisters).mockReturnValueOnce([{ ...reading, signer: vector.key }]);
        jest.mocked(unsettledRegisters).mockResolvedValueOnce([reading]).mockResolvedValueOnce([]);
        const ui = new StreamrUI();
        expect(await ui.getStatusData()).toMatchObject({ pendingCount: 1, canPublish: true });
        await ui.getActions()[0].handler();
        expect(publishRegisters).toHaveBeenCalledWith(['stream/a', 'stream/b'], [reading]);
        await ui.getActions()[0].handler();
        expect(publishRegisters).toHaveBeenCalledTimes(1);
        expect(getAllTransactionRecords).not.toHaveBeenCalled();
        expect(meterLatestNonceContractCall).not.toHaveBeenCalled();
      } finally {
        if (format === undefined) delete process.env.METER_FORMAT;
        else process.env.METER_FORMAT = format;
      }
    });

    it('central counts every reading not yet confirmed on-chain, for every gateway or one gateway\'s meters', async () => {
      process.env.CONSOLE_ROLE = 'central'; process.env.STREAMR_STREAM_ID = 'stream/a';
      jest.mocked(meterLatestNonceContractCall).mockResolvedValue(1);
      configurePublications(':memory:');
      (getAllTransactionRecords as jest.Mock).mockReturnValue(records);
      const ui = new StreamrUI();
      expect(await ui.getStatusData()).toMatchObject({ role: 'central', recordCount: 4, pendingCount: 2, uncertainCount: 0, canPublish: true });
      expect(jest.mocked(meterLatestNonceContractCall).mock.calls).toEqual([[1, 'finalized'], [2, 'finalized']]);
      // Publishing does not remove readings from the count: they are resent until the chain confirms them.
      const { publishManaged } = require('../../src/central/distribution');
      const send = jest.fn(async () => {});
      await publishManaged('streamr:stream/a', records, send); await publishManaged('streamr:stream/a', records, send);
      expect(send).toHaveBeenCalledTimes(2);
      expect(await ui.getStatusData()).toMatchObject({ pendingCount: 2 });
      jest.mocked(meterLatestNonceContractCall).mockClear();
      const scoped = await ui.getStatusData({ gateway: 'g2', gatewayName: 'South', devEuis: ['bbbbbbbbbbbbbbbb'] });
      expect(scoped).toMatchObject({ gateway: 'g2', recordCount: 1, pendingCount: 0 });
      expect(jest.mocked(meterLatestNonceContractCall).mock.calls).toEqual([[2, 'finalized']]);
      expect(scoped.scope).toContain("South's meters");
      (getAllTransactionRecords as jest.Mock).mockReturnValue([]);
    });

    it('shows an unavailable count when a finalized nonce cannot be read', async () => {
      process.env.CONSOLE_ROLE = 'standalone';
      jest.mocked(meterLatestNonceContractCall).mockRejectedValue(new Error('RPC offline'));
      (getAllTransactionRecords as jest.Mock).mockReturnValue(records);
      const ui = new StreamrUI();
      expect(await ui.getStatusData()).toMatchObject({ recordCount: 4, pendingCount: null });
      expect((await ui.getAppWindow()).contentHtml).toContain('Pending count unavailable');
      (getAllTransactionRecords as jest.Mock).mockReturnValue([]);
    });

    it('a managed gateway shows that central publishes, with no Publish Now button', async () => {
      process.env.CONSOLE_ROLE = 'gateway'; process.env.STREAMR_STREAM_ID = 'stream/a';
      (getAllTransactionRecords as jest.Mock).mockReturnValue(records);
      const ui = new StreamrUI();
      expect(await ui.getStatusData()).toMatchObject({ role: 'gateway', pendingCount: 0, recordCount: 4, canPublish: false });
      const window = await ui.getAppWindow();
      expect(window.contentHtml).toContain('Central publishes');
      expect(meterLatestNonceContractCall).not.toHaveBeenCalled();
      expect(window.contentHtml).toMatch(/data-streamr-field="publish"[^>]*disabled[^>]*hidden/);
      (getAllTransactionRecords as jest.Mock).mockReturnValue([]);
    });
  });
});
