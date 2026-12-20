import { getModuleConfiguration, resolveModulePath } from "./modules";
import { createPublicKey, verify } from "crypto";
import type {
  TransactionRecord,
  BatchTransactionPayload,
  Hooks,
  AppConfig,
  UIHooks,
  UIAppIcon,
  UIAppWindow,
  UIAction,
} from "../types";
import { createLogger } from "../utils/logger";
import { publishManaged } from '../central/distribution';
import { decodePayload } from './decode';

const logger = createLogger("[utils]");

const extensions: Hooks[] = [];
const uiExtensions: Map<string, UIHooks> = new Map();

const { BACKEND_MODULES, UI_MODULES } = process.env;

if (!BACKEND_MODULES) {
  logger.warn("No BACKEND_MODULES specified");
}

if (!UI_MODULES) {
  logger.warn("No UI_MODULES specified");
}

export const defaultConfigurations: AppConfig = getModuleConfiguration();

export async function loadExtensionsFromConfig(): Promise<Hooks[]> {
  const config: AppConfig = defaultConfigurations;

  for (const modulePath of config.modules) {
    const resolved = resolveModulePath(__dirname, modulePath);

    const mod = await import(resolved);
    extensions.push(new mod.default());
  }

  return extensions;
}

export async function runHook<K extends keyof Hooks>(hook: K, ...args: Parameters<NonNullable<Hooks[K]>>) {
  let result: ReturnType<NonNullable<Hooks[K]>> | boolean = true;

  const errors: unknown[] = [];
  const deliveries: Promise<unknown>[] = [];
  const ordered = hook === 'onTransactionDistribution' ? [...extensions.filter(ext => ext.publishActions), ...extensions.filter(ext => !ext.publishActions)] : extensions;
  for (const ext of ordered) {
    const fn = ext[hook];
    let functionReturn;
    try {
      if (fn && (hook === 'onRegister' || (hook === 'onTransactionDistribution' && ext.publishActions))) {
        deliveries.push(Promise.resolve((fn as any).call(ext, ...args)).catch(error => errors.push(error)));
        continue;
      }
      if (fn) functionReturn = await (fn as any).call(ext, ...args);
    } catch (error) {
      errors.push(error);
      logger.error(`Extension hook ${hook} failed: ${error instanceof Error ? error.message : String(error)}`);
    }

    if (typeof functionReturn === "boolean" && hook === "isOnStateCompute") {
      result = result && functionReturn;
    }
  }

  await Promise.all(deliveries);
  if (errors.length) throw new Error(`${errors.length} extension(s) failed in ${hook}`);
  return result;
}

/** Observational hooks must never leave a rejected, unobserved promise. */
export async function notifyHook<K extends keyof Hooks>(hook: K, ...args: Parameters<NonNullable<Hooks[K]>>) {
  try { await runHook(hook, ...args); }
  catch (error) { logger.error(`Notification hook ${hook} failed:`, error); }
}

/** Managed roles publish centrally with a durable claim per extension and nonce.
 * Built-in cron/UI publishers additionally share destination-level claims. */
export async function distributeManaged(records: TransactionRecord[]): Promise<void> {
  if (!['central', 'gateway'].includes(process.env.CONSOLE_ROLE || '')) return;
  async function deliver(extension: Hooks, index: number) {
    const publish = extension.onTransactionDistribution;
    if (!publish) return;
    for (const [position, record] of records.entries()) {
      // Central's catch-up pass can offer tens of thousands of readings. Awaiting an
      // already-settled publication never returns to the event loop, so yield now and
      // then: HTTP requests and gateway frames are served while the pass continues.
      if (position && position % 200 === 0) await new Promise(resolve => setImmediate(resolve));
      try {
        await publishManaged(`hook:${defaultConfigurations.modules[index]}`, [record], async () =>
          publish.call(extension, record.identifier, decodePayload(Buffer.from(record.raw, 'hex')), records));
      } catch { logger.error('Managed publication failed; check the destination and pending readings.'); }
    }
  }
  const immediate = extensions.map((extension, index) => extension.publishActions ? deliver(extension, index) : undefined);
  for (const [index, extension] of extensions.entries()) {
    if (!extension.publishActions) await deliver(extension, index);
  }
  await Promise.all(immediate);
}

/**
 * Load UI extensions from configuration file
 * Looks for 'uiModules' key in config, which maps module IDs to their paths
 */
export async function loadUIExtensionsFromConfig(): Promise<Map<string, UIHooks>> {
  const config = defaultConfigurations as AppConfig & { uiModules?: Record<string, string> };

  if (!config.uiModules) {
    logger.warn("No UI modules configured");
    return uiExtensions;
  }

  for (const [moduleId, modulePath] of Object.entries(config.uiModules)) {
    try {
      const resolved = resolveModulePath(__dirname, modulePath);
      const mod = await import(resolved);
      const instance = new mod.default();
      uiExtensions.set(moduleId, instance);
      logger.info(`Loaded UI module: ${moduleId}`);
    } catch (error) {
      logger.error(`Failed to load UI module ${moduleId}:`, error);
    }
  }

  return uiExtensions;
}

/**
 * Get all UI components (icons, windows, actions) from loaded UI extensions
 */
export async function getUIComponents(): Promise<{
  icons: UIAppIcon[];
  windows: UIAppWindow[];
  actions: Map<string, UIAction[]>;
}> {
  const icons: UIAppIcon[] = [];
  const windows: UIAppWindow[] = [];
  const actions: Map<string, UIAction[]> = new Map();

  for (const [moduleId, ext] of uiExtensions) {
    try {
      if (ext.getAppIcon) {
        const icon = await ext.getAppIcon();
        icons.push(icon);
      }
      if (ext.getAppWindow) {
        const window = await ext.getAppWindow();
        windows.push(window);
      }
      if (ext.getActions) {
        const moduleActions = await ext.getActions();
        actions.set(moduleId, moduleActions);
      }
    } catch (error) {
      logger.error(`Error getting components from ${moduleId}:`, error);
    }
  }

  return { icons, windows, actions };
}

/**
 * Get a specific UI extension by module ID
 */
export function getUIExtension(moduleId: string): UIHooks | undefined {
  return uiExtensions.get(moduleId);
}

/**
 * Invoke an action from a UI module
 */
export async function invokeUIAction(
  moduleId: string,
  actionId: string,
): Promise<{ success: boolean; message?: string; data?: any }> {
  const ext = uiExtensions.get(moduleId);
  if (!ext) {
    return { success: false, message: `Module '${moduleId}' not found` };
  }

  if (!ext.getActions) {
    return { success: false, message: `Module '${moduleId}' has no actions` };
  }

  const actions = await ext.getActions();
  const action = actions.find((a) => a.id === actionId);

  if (!action) {
    return { success: false, message: `Action '${actionId}' not found in module '${moduleId}'` };
  }

  try {
    const result = await action.handler();
    return {
      success: true,
      message: result?.message || `Action '${actionId}' executed successfully`,
      data: result?.data,
    };
  } catch (error: any) {
    return { success: false, message: error.message || "Action failed" };
  }
}

/**
 * Retries a function up to 5 times with exponential backoff
 * @param fn Function to retry
 * @param maxRetries Maximum number of retries (default: 5)
 * @param baseDelay Base delay in milliseconds (default: 1000)
 * @returns Promise that resolves with the function result or rejects with the last error
 */
export async function retry<T>(fn: () => Promise<T>, maxRetries: number = 5, baseDelay: number = 1000): Promise<T> {
  let lastError: Error;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error as Error;

      if (attempt === maxRetries) {
        throw lastError;
      }

      const delay = baseDelay * Math.pow(2, attempt);
      logger.warn(`Attempt ${attempt + 1} failed, retrying in ${delay}ms...`, error);

      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  throw lastError!;
}

export function buildBatchPayload(transactions: TransactionRecord[]): BatchTransactionPayload[] {
  return transactions.map((transaction) => ({
    m3ter_id: Number(transaction.identifier),
    message: transaction.raw,
  }));
}

export function verifyPayloadSignature(transaction: Buffer, rawPubKey: Buffer): boolean {
  try {
    const message = transaction.subarray(0, 8);
    const signature = transaction.subarray(8, 72);

    // Wrap raw key in SPKI DER
    const spkiPrefix = Buffer.from("302a300506032b6570032100", "hex");
    const derKey = Buffer.concat([new Uint8Array(spkiPrefix), new Uint8Array(rawPubKey)]);

    const publicKey = createPublicKey({
      key: derKey,
      format: "der",
      type: "spki",
    });

    // Verify
    const ok = verify(null, new Uint8Array(message), publicKey, new Uint8Array(signature));

    return ok;
  } catch (error) {
    logger.error("Error verifying signature:", error);
    return false;
  }
}

export async function republishGatewayActions() {
  if (process.env.CONSOLE_ROLE !== 'gateway') return;
  const allowed = new Set(['core/prover', 'core/streamr', 'core/waku']);
  const publishers = extensions.filter((ext, i) => ext.publishActions && allowed.has(defaultConfigurations.modules[i]));
  if (!publishers.length) return;
  const { getPendingGatewayActions } = await import('./sync');
  const records = await getPendingGatewayActions();
  if (!records.length) return;
  const sends = publishers.map(ext => ext.publishActions!(records));
  const results = await Promise.allSettled(sends);
  if (results.some(r => r.status === 'rejected')) throw new Error('Some gateway transports could not publish');
}
