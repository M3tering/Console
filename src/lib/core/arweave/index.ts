import { ArweaveSigner, TurboFactory } from "@ardrive/turbo-sdk";
import { Readable } from "stream";
import Arweave from "arweave";
import type { DecodedPayload, Hooks } from "../../../types";
import { createLogger } from "../../../utils/logger";
import { managedRole, publishManaged } from '../../../central/distribution';
import { getTransactionByNonce } from '../../../store/sqlite';

const logger = createLogger("[arweave]");

const arweave = Arweave.init({ host: "arweave.net", protocol: "https", port: 443 });

// Uploads are small enough for Turbo's free tier, so any wallet may sign them. Generating a 4096-bit
// RSA wallet takes seconds of CPU; it used to happen for every reading. Make one per process.
let uploader: Promise<{ turbo: ReturnType<typeof TurboFactory.authenticated>; address: string }> | undefined;
function getUploader() {
  if (!uploader) {
    const created = (async () => {
      const key = await arweave.wallets.generate();
      return { turbo: TurboFactory.authenticated({ signer: new ArweaveSigner(key) }), address: await arweave.wallets.jwkToAddress(key) };
    })();
    // A failed generation is not cached; the next upload tries again.
    created.catch(() => { if (uploader === created) uploader = undefined; });
    uploader = created;
  }
  return uploader;
}

export default class implements Hooks {
  async onTransactionDistribution(m3terId: number, decoded: DecodedPayload) {
    if (managedRole()) {
      const record=getTransactionByNonce(decoded.nonce,m3terId);
      if(record)await publishManaged('arweave', [record], () => this.upload(m3terId,decoded));
      return;
    }
    return this.upload(m3terId,decoded);
  }

  private async upload(m3terId: number, decoded: DecodedPayload) {
    // encode transaction into standard format (payload[0])
    // format: nonce | energy | signature | voltage | device_id | longitude | latitude
    const transactionHex = decoded.buf;

    const { turbo, address } = await getUploader();

    const contractLabel = process.env.CONTRACT_LABEL || "M3ters";

    const byteLength = Buffer.byteLength(transactionHex.toString("hex"), "utf8");

    await turbo.uploadFile({
      fileStreamFactory: () => Readable.from(transactionHex.toString("hex"), { encoding: "utf8" }),
      fileSizeFactory: () => byteLength,
      dataItemOpts: {
        paidBy: address,
        tags: [
          { name: "Contract-Label", value: contractLabel },
          { name: "Contract-Use", value: "M3tering Protocol Test" },
          { name: "Content-Type", value: "text/plain" },
          { name: "M3ter-ID", value: m3terId.toString() },
          { name: "Timestamp", value: Date.now().toString() },
          { name: "Nonce", value: decoded.nonce.toString() },
          { name: "Energy", value: decoded.energy.toString() },
          { name: "Signature", value: decoded.signature },
          { name: "Voltage", value: decoded.extensions?.voltage?.toString() ?? "" },
          { name: "Device-ID", value: decoded.extensions?.deviceId?.toString() ?? "" },
          { name: "Longitude", value: decoded.extensions?.longitude?.toString() ?? "" },
          { name: "Latitude", value: decoded.extensions?.latitude?.toString() ?? "" },
        ],
      },
      events: {
        onUploadProgress: (progress) => {
          logger.info("Upload progress:", progress);
        },
        onError: (error) => {
          logger.error("Upload error:", error);
        },
        onSuccess(event) {
          logger.info("Upload successful! Transaction ID:", event);
        },
        onUploadSuccess(event) {
          logger.info("Upload completed! Transaction ID:", event);
        },
      },
    });

    logger.info(`Uploaded transaction ${decoded.nonce} for M3ter ID ${m3terId} to Arweave.`);
  }
}
