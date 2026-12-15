import { createHash, randomUUID } from "node:crypto";
import {
  LARGE_FILE_IO_TIMEOUT_MS,
  MAX_TRANSFER_BYTES,
  MAX_WRITE_BYTES,
  parseWriteFileInput,
} from "../../../shared/write-file-rules.cjs";
import {
  attachmentDownloadRoot,
  defaultUploadDownloadHosts,
} from "../../hub-config.js";
import type {
  TransferredWriteSource,
  WriteFileResult,
} from "./write-file-operation.js";

type Write = (
  account: string,
  path: string,
  text: string,
  source: TransferredWriteSource,
) => Promise<WriteFileResult | { error: "device_unavailable" }>;
type Transfer = {
  id: string;
  path: string;
  length: number;
  digest: string | undefined;
  bytes: number;
  buffer: Buffer;
  timer?: NodeJS.Timeout;
  busy: boolean;
  reserved: number;
};

const defaultIdleMs = 10 * 60 * 1000;
const maxActive = 8;
const payloadBudget = 128 * 1024 * 1024;
const invalid = { error: "invalid_input" } as const;
const unavailable = { error: "transfer_unavailable" } as const;

export function approvedChatGptFileUrl(
  value: string,
  allowedHosts: readonly string[] = defaultUploadDownloadHosts,
) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.hash &&
      (allowedHosts.includes(url.hostname) ||
        (allowedHosts.includes(attachmentDownloadRoot) &&
          url.hostname.endsWith("." + attachmentDownloadRoot)))
      ? url
      : undefined;
  } catch {
    return undefined;
  }
}

/** Downloads a ChatGPT attachment without following redirects or passing along credentials. */
export async function downloadChatGptText(
  value: string,
  request: typeof fetch = fetch,
  allowedHosts: readonly string[] = defaultUploadDownloadHosts,
) {
  const url = approvedChatGptFileUrl(value, allowedHosts);
  if (!url) return undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = await request(url, {
      method: "GET",
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(LARGE_FILE_IO_TIMEOUT_MS),
    });
    const length = response.headers.get("content-length");
    if (
      !response.ok ||
      !response.body ||
      (length !== null &&
        (!/^\d+$/.test(length) || Number(length) > MAX_TRANSFER_BYTES))
    ) {
      await response.body?.cancel();
      return undefined;
    }
    reader = response.body.getReader();
    let contents = Buffer.alloc(
      Math.min(
        64 * 1024,
        length === null ? MAX_TRANSFER_BYTES : Number(length),
      ),
    );
    let bytes = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      const next = bytes + part.value.byteLength;
      if (next > MAX_TRANSFER_BYTES) return undefined;
      if (next > contents.length) {
        const grown = Buffer.allocUnsafe(
          Math.min(MAX_TRANSFER_BYTES, Math.max(next, contents.length * 2)),
        );
        contents.copy(grown, 0, 0, bytes);
        contents = grown;
      }
      contents.set(part.value, bytes);
      bytes += part.value.byteLength;
    }
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      contents.subarray(0, bytes),
    );
  } catch {
    return undefined;
  } finally {
    await reader?.cancel().catch(() => undefined);
    reader?.releaseLock();
  }
}

/**
 * Collects ordered chunks in bounded memory, isolated by account and upload ID.
 * No content is journaled here. Only a complete, validated file is passed to the device.
 */
export function createFileTransfers(
  write: Write,
  download: typeof downloadChatGptText | undefined = undefined,
  idleMs = defaultIdleMs,
  uploadDownloadHosts: readonly string[] = defaultUploadDownloadHosts,
) {
  // Both the preflight and the network request enforce the same host list.
  const allowedHosts = [...uploadDownloadHosts];
  const downloadUpload =
    download ??
    ((url: string) => downloadChatGptText(url, fetch, allowedHosts));
  const active = new Map<string, Transfer>();
  let reserved = 0;
  function drop(account: string, transfer: Transfer) {
    if (transfer.timer) clearTimeout(transfer.timer);
    if (active.get(account) === transfer) {
      active.delete(account);
      reserved -= transfer.reserved;
    }
  }
  function refresh(account: string, transfer: Transfer) {
    if (transfer.timer) clearTimeout(transfer.timer);
    transfer.timer = setTimeout(() => drop(account, transfer), idleMs);
    transfer.timer.unref();
  }
  function reserve(
    account: string,
    path: string,
    length: number,
    digest?: string,
    reservation = length,
  ) {
    if (
      !account ||
      active.has(account) ||
      active.size >= maxActive ||
      reserved + reservation > payloadBudget
    )
      return undefined;
    const transfer: Transfer = {
      id: randomUUID(),
      path,
      length,
      digest,
      bytes: 0,
      buffer: Buffer.alloc(length),
      busy: false,
      reserved: reservation,
    };
    active.set(account, transfer);
    reserved += reservation;
    return transfer;
  }
  return {
    purgeAccount(account: string) {
      const transfer = active.get(account);
      if (transfer) drop(account, transfer);
    },
    begin(account: string, path: string, length: number, digest?: string) {
      if (
        !parseWriteFileInput({ path, text: "" }) ||
        !Number.isSafeInteger(length) ||
        length < 0 ||
        length > MAX_TRANSFER_BYTES ||
        (digest !== undefined && !/^[a-f0-9]{64}$/.test(digest))
      )
        return invalid;
      const transfer = reserve(account, path, length, digest);
      if (!transfer) return unavailable;
      refresh(account, transfer);
      return {
        transfer_id: transfer.id,
        next_offset: 0,
        chunk_bytes: MAX_WRITE_BYTES,
      };
    },
    append(account: string, id: string, offset: number, text: string) {
      const transfer = active.get(account);
      if (!transfer || transfer.id !== id || transfer.busy) return unavailable;
      const bytes = Buffer.from(text);
      if (
        !bytes.length ||
        bytes.length > MAX_WRITE_BYTES ||
        bytes.toString("utf8") !== text ||
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        offset > transfer.bytes ||
        offset + bytes.length > transfer.length
      )
        return { error: "invalid_chunk", next_offset: transfer.bytes };
      if (offset < transfer.bytes) {
        // A lost response can be retried only with the same already-accepted bytes.
        return offset + bytes.length <= transfer.bytes &&
          bytes.equals(transfer.buffer.subarray(offset, offset + bytes.length))
          ? { next_offset: transfer.bytes }
          : { error: "invalid_chunk", next_offset: transfer.bytes };
      }
      bytes.copy(transfer.buffer, offset);
      transfer.bytes += bytes.length;
      refresh(account, transfer);
      return { next_offset: transfer.bytes };
    },
    async finish(account: string, id: string) {
      const transfer = active.get(account);
      if (!transfer || transfer.id !== id || transfer.busy) return unavailable;
      if (transfer.bytes !== transfer.length)
        return { error: "incomplete_transfer", next_offset: transfer.bytes };
      transfer.busy = true;
      if (transfer.timer) clearTimeout(transfer.timer);
      try {
        if (
          transfer.digest !== undefined &&
          createHash("sha256").update(transfer.buffer).digest("hex") !==
            transfer.digest
        )
          return { error: "hash_mismatch" };
        const text = transfer.buffer.toString("utf8");
        if (
          !parseWriteFileInput(
            { path: transfer.path, text },
            MAX_TRANSFER_BYTES,
          )
        )
          return invalid;
        return await write(account, transfer.path, text, "transfer");
      } finally {
        drop(account, transfer);
      }
    },
    cancel(account: string, id: string) {
      const transfer = active.get(account);
      if (!transfer || transfer.id !== id || transfer.busy) return unavailable;
      drop(account, transfer);
      return { cancelled: true };
    },
    async writeUpload(account: string, path: string, url: string) {
      if (
        !parseWriteFileInput({ path, text: "" }) ||
        !approvedChatGptFileUrl(url, allowedHosts)
      )
        return invalid;
      const transfer = reserve(account, path, 0, undefined, MAX_TRANSFER_BYTES);
      if (!transfer) return unavailable;
      transfer.busy = true;
      try {
        const text = await downloadUpload(url);
        if (text === undefined) return { error: "upload_unavailable" };
        if (!parseWriteFileInput({ path, text }, MAX_TRANSFER_BYTES))
          return invalid;
        return await write(account, path, text, "upload");
      } finally {
        drop(account, transfer);
      }
    },
  };
}

export type FileTransfers = ReturnType<typeof createFileTransfers>;
