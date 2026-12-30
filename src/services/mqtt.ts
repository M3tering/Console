import { connect, MqttClient } from 'mqtt';
import { randomUUID } from 'crypto';
import { applicationId } from '../lib/chirpstack-config';
import { enqueue } from './grpc';
import type { DownlinkSink } from './downlink';
import { managedBilling } from '../central/billing-context';
import { encode } from '../lib/encode';
import {
  getAllTransactionRecords, getMeterByDevEui, getMeterByPublicKey, getResumeHint,
  getTransactionByNonce, getReplyTransaction, recordMeterTransaction, recordMeterReading, getMeterNoncesAfter, saveMeter, updateMeterDevEui, updateMeterNonce,
} from '../store/sqlite';
import type { State, TransactionRecord } from '../types';
import { decodePayload } from '../lib/decode';
import { uplinkPayload } from '../lib/uplink-payload';
import { runHook, notifyHook, verifyPayloadSignature } from '../lib/utils';
import { getLatestTransactionNonce } from '../lib/sync';
import { createMeterLogger, createLogger } from '../utils/logger';
import { describeReport, describeReply, errorText } from '../utils/report-log';
import { meterIdFromPublicKeyContractCall, meterLatestNonceContractCall } from '../utils/contracts';
import { resumePoint, gapBase, rememberChainNonce } from '../lib/nonce-gaps';

const logger = createLogger('[mqtt]');
const deviceLocks = new Set<string>();
const meterLocks = new Set<string>();
let collectorClient: MqttClient | undefined;

// Existing process-level broker configuration, also reused by the opt-in agent.
export { mqttConnection } from '../lib/mqtt-config';
import { mqttConnection } from '../lib/mqtt-config';
// Optional arguments are dependency injection for integration tests, not configuration.
export async function handleUplinks(connection = mqttConnection(), collect = handleMessage): Promise<boolean> {
  if (collectorClient) return true;
  const application = applicationId();
  const topic = `application/${application}/device/+/event/+`;
  const options = { clientId: `console-${randomUUID()}`, clean: true, resubscribe: false, connectTimeout: 9000, reconnectPeriod: 2000 };
  const client = collectorClient = typeof connection === 'string' ? connect(connection, options) : connect({ ...connection, ...options });
  client.on('reconnect', () => { void notifyHook('onMqttReconnect', client); });
  client.on('message', (receivedTopic, blob) => {
    try {
      const match = receivedTopic.match(/^application\/([^/]+)\/device\/([a-f0-9]{16})\/event\/up$/i);
      if (match && match[1].toLowerCase() === application) {
        const event = JSON.parse(blob.toString());
        if ((event.fPort === undefined || event.fPort === 2) &&
            String(event.deviceInfo?.devEui).toLowerCase() === match[2].toLowerCase() &&
            (!event.deviceInfo?.applicationId || event.deviceInfo.applicationId.toLowerCase() === application)) {
          void Promise.resolve().then(() => collect(blob)).catch(() => logger.error('Collector uplink handler failed'));
        }
      }
    } catch { logger.warn('Invalid collector MQTT event ignored'); }
  });
  client.on('connect', () => {
    client.subscribe(topic, { qos: 1 }, (error, granted) => {
      if (error || granted?.some(subscription => subscription.qos === 128)) {
        logger.error('MQTT subscription rejected. Check broker permissions.');
        client.stream.destroy(); return; // reconnect, then subscribe exactly once again
      }
      logger.info('MQTT collector connected and subscribed');
      void notifyHook('onMqttSubscribed', client, topic);
    });
    void notifyHook('onMqttConnect', client);
  });
  client.on('error', error => {
    logger.error(`MQTT connection error: ${(error as NodeJS.ErrnoException).code || 'broker error'}`);
    void notifyHook('onMqttError', error, client);
    // MQTT.js owns reconnection. Do not end the client on a transient error.
  });
  return true; // HTTP remains available while MQTT reconnects.
}

export function stopUplinks(): void {
  collectorClient?.end(true); collectorClient = undefined;
}

const chirpstackSink: DownlinkSink = decision => enqueue(decision.devEui, decision.bytes, decision.fPort);

export async function handleMessage(blob: Buffer, downlink: DownlinkSink = chirpstackSink): Promise<void> {
  let devEui: string | undefined;
  let lockedMeter: string | undefined;
  let ownsDeviceLock = false;
  let log = logger;
  try {
    void notifyHook('onMessageReceived', blob);
    const message = JSON.parse(blob.toString());
    if (typeof message?.deviceInfo?.devEui !== 'string' || !message.deviceInfo.devEui) {
      throw new Error('Message has no valid device EUI');
    }
    devEui = message.deviceInfo.devEui;
    log = createMeterLogger({ devEui });
    if (process.env.METER_FORMAT === '0' && !managedBilling.getStore()) {
      const { collectAccount } = await import('../lib/account-publisher');
      const reply = await collectAccount(uplinkPayload(message).bytes, devEui!, message.m3ter_id);
      // Never send a format-zero reading to the legacy FPort 2 command handler.
      if (reply) await downlink({ devEui: devEui!, fPort: 4, confirmed: false, bytes: Array.from(reply) });
      return;
    }
    log.info(`Report received: ${describeReport(message)}`);
    if (deviceLocks.has(devEui!)) {
      void notifyHook('onMessageDropped', 'locked', devEui!);
      return;
    }
    deviceLocks.add(devEui!);
    ownsDeviceLock = true;
    const transaction = uplinkPayload(message).bytes;
    const decoded = decodePayload(transaction);
    const payloadHadPublicKey = !!decoded.extensions.deviceId;
    const publicKey = decoded.extensions.deviceId || getMeterByDevEui(devEui!)?.publicKey.replace(/^0x/, '');
    if (!publicKey || !verifyPayloadSignature(transaction, Buffer.from(publicKey, 'hex'))) {
      throw new Error('Unknown meter or invalid transaction signature');
    }
    const key = `0x${publicKey}`;
    // Two device EUIs can identify the same meter. Serialize that identity too.
    if (meterLocks.has(key)) {
      void notifyHook('onMessageDropped', 'meter-locked', devEui!);
      return;
    }
    meterLocks.add(key);
    lockedMeter = key;
    if (payloadHadPublicKey) {
      const existing = getMeterByPublicKey(key);
      if (!existing) {
        // First enrollment requires the current signer, even when the key has a historical ID.
        const tokenId = await meterIdFromPublicKeyContractCall(key);
        const latestNonce = await getLatestTransactionNonce(tokenId);
        const meter = { publicKey: key, devEui: devEui!, tokenId, latestNonce };
        saveMeter(meter);
        void notifyHook('onMeterCreated', meter);
      } else {
        if (existing.devEui !== devEui && !updateMeterDevEui(key, devEui!)) throw new Error('Could not update meter device EUI');
        const latestNonce = await getLatestTransactionNonce(existing.tokenId);
        if (!updateMeterNonce(key, latestNonce)) throw new Error('Could not synchronize meter nonce');
      }
    }
    const meter = getMeterByPublicKey(key);
    if (!meter) throw new Error('Meter not found');
    // Every role detects nonce gaps (see resumePoint) and sends the meter back to fill them. Central
    // and standalone hold the meter's whole history and count from the chain nonce. A gateway holds
    // only part of it, so it counts from where central last said the meter continues (see gapBase).
    let position = { resume: meter.latestNonce, gap: false }, chain = -1, base = -1;
    try {
      chain = await meterLatestNonceContractCall(meter.tokenId);
      rememberChainNonce(meter.tokenId, chain);
      base = gapBase(chain, process.env.CONSOLE_ROLE === 'gateway' ? getResumeHint(meter.tokenId) : null);
      position = resumePoint(base, meter.latestNonce, getMeterNoncesAfter(meter.tokenId, base));
    } catch { log.warn('Could not read the meter nonce on chain; continuing after the highest stored nonce.'); }
    const expectedNonce = position.resume + 1;
    let newTransaction = false;
    // The meter takes a nonce only when it asks for one (nonce 0), which it does after several reports
    // go unanswered. So a meter is steered by leaving its out-of-place reports unanswered until it asks.
    let outcome = '';
    if (decoded.nonce === expectedNonce) {
      const record: TransactionRecord = { nonce: decoded.nonce, identifier: meter.tokenId, receivedAt: Date.now(), raw: transaction.toString('hex') };
      // Acknowledgement means both the transaction and its nonce are durable.
      if (position.gap) {
        recordMeterReading(key, record);
        // Once the gap closes the meter's next nonce is already held: that report goes unanswered
        // until the meter asks, and it is then sent past the readings already held.
        const next = resumePoint(base, Math.max(meter.latestNonce, decoded.nonce), getMeterNoncesAfter(meter.tokenId, base)).resume;
        outcome = next !== decoded.nonce ? `; nonce gap closed, the meter continues after ${next} once it asks for its nonce`
          : `; filling a nonce gap (meter ${meter.tokenId} on chain at ${chain})`;
      } else recordMeterTransaction(key, record);
      newTransaction = true;
    } else if (decoded.nonce !== 0) {
      const previous = getReplyTransaction(decoded.nonce, meter.tokenId);
      const repeat = !!previous && decoded.energy >= decodePayload(Buffer.from(previous.raw, 'hex')).energy &&
        (decoded.nonce === meter.latestNonce || (position.gap && decoded.nonce <= position.resume));
      // A lost acknowledgment may leave the same signed accumulator increasing.
      // Re-acknowledge the durable transaction; never store/bill it twice.
      // Additional uncollected energy is not silently rewritten into that transaction.
      if (!repeat) {
        throw new Error(position.gap
          ? `Nonce ${decoded.nonce} is past a nonce gap (meter ${meter.tokenId} on chain at ${chain}); unanswered until the meter asks for its nonce, then it continues after ${position.resume}`
          : `Invalid nonce. Expected ${expectedNonce}, got ${decoded.nonce}`);
      }
    }
    let is_on = false;
    try { is_on = await runHook('isOnStateCompute', meter.tokenId); }
    catch (error) {
      log.error(`Could not determine meter power state, so the reply is OFF: ${errorText(error)}`);
      void notifyHook('onIsOnStateComputeError', meter.tokenId, error);
    }
    void notifyHook('onIsOnStateComputed', meter.tokenId, is_on);
    const state = decoded.nonce === 0 ? { nonce: position.resume, is_on } : { is_on };
    log.info(newTransaction ? `Reading recorded: meter ${meter.tokenId} nonce ${decoded.nonce}${outcome}`
      : decoded.nonce === 0 ? `Meter ${meter.tokenId} asked for its nonce (continue after ${position.resume}${position.gap ? `, nonce gap after ${position.resume}` : ''})`
      : `Repeat of meter ${meter.tokenId} nonce ${decoded.nonce}: acknowledged, not billed again`);
    try {
      const bytes = encode(state as State, decoded.extensions.latitude ?? 0, decoded.extensions.longitude ?? 0);
      await downlink({ devEui: devEui!, fPort: 2, confirmed: false, bytes });
      // Managed roles hand the reply to the gateway agent, which enqueues it; standalone enqueued it already.
      log.info(`${managedBilling.getStore() ? 'Reply decided (the gateway agent enqueues it)' : 'Reply enqueued'}: ${describeReply(bytes)}`);
      void notifyHook('onStateEnqueued', state, decoded.extensions.latitude ?? 0, decoded.extensions.longitude ?? 0);
    } finally {
      // Delivery services run after the downlink attempt and cannot prevent it.
      // notifyHook isolates failures so later delivery extensions still run.
      if (newTransaction) {
        const context = managedBilling.getStore();
        if (context) {
          const record = getTransactionByNonce(decoded.nonce, meter.tokenId);
          if (record) context.distribution.push(record);
        } else void notifyHook('onTransactionDistribution', meter.tokenId, decoded, getAllTransactionRecords());
      }
    }
  } catch (error) {
    log.error(`Report rejected: ${errorText(error)}`);
    void notifyHook('onMessageError', error);
  } finally {
    if (lockedMeter) meterLocks.delete(lockedMeter);
    if (ownsDeviceLock && devEui) {
      deviceLocks.delete(devEui);
      void notifyHook('onDeviceUnlocked', devEui);
    }
    void notifyHook('onMessageProcessingComplete');
  }
}
