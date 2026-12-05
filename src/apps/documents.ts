import { createHash } from "node:crypto";
import { AppError } from "./http.ts";

export const MAX_DOCUMENT_BYTES = 8 * 1024 ** 2;
export const MAX_GMAIL_RESPONSE = 12 * 1024 ** 2;
const MAX_TEXT_BYTES = 128 * 1024;
const PAGE_CHARS = 2400;
const TIMEOUT_MS = 20000;

/** Gives the text of one page of a PDF or image, reading pixels only when `ocr` is set. */
export type Extract = (data: Buffer, page: number, ocr: boolean) => Promise<string>;

/** Where OCR keeps its language data; it downloads English once on first use. */
export interface ReaderOptions {
  ocrData?: string;
}

/** Whether OCR is on: it is unless BOTT_OCR says off. */
export function ocrOn(env: Record<string, string | undefined>): boolean {
  const value = env.BOTT_OCR?.trim().toLowerCase();
  return !(value && ["0", "off", "false", "no"].includes(value));
}

type Parser = { parse(input: Buffer): Promise<{ text: string; totalPages: number }> };

/**
 * Reads pages in this process with liteparse: PDF text directly, scanned pages and images
 * through its built-in OCR. Nothing has to be installed on the machine. The library is loaded
 * on first use, so a server on a platform it has no build for still starts.
 */
export function liteparse(options: ReaderOptions = {}): Extract {
  let loading: Promise<typeof import("@llamaindex/liteparse")> | undefined;
  return async (data, page, ocr) => {
    loading ??= import("@llamaindex/liteparse");
    let parser: Parser;
    try {
      const { LiteParse } = await loading;
      parser = new LiteParse({
        ocrEnabled: ocr,
        ocrLanguage: "eng",
        targetPages: String(page),
        quiet: true,
        ...(options.ocrData ? { tessdataPath: options.ocrData } : {}),
      });
    } catch {
      loading = undefined;
      throw new AppError("This server cannot read documents on its platform");
    }
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new AppError("Turning the document into text took too long")),
        TIMEOUT_MS,
      );
    });
    try {
      const result = await Promise.race([parser.parse(data), late]);
      if (page > result.totalPages) {
        throw new AppError(`The document has ${result.totalPages} page(s)`);
      }
      return result.text;
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError("The server could not extract this document page");
    } finally {
      clearTimeout(timer);
    }
  };
}

/** Trims a page of text and refuses one larger than this server holds. */
function clip(text: string): string {
  const trimmed = text.trim();
  if (Buffer.byteLength(trimmed) > MAX_TEXT_BYTES) {
    throw new AppError("The document gave more text than this server will hold");
  }
  return trimmed;
}

function checkDimensions(width: number, height: number): void {
  if (
    !(width > 0 && width <= 6000 && height > 0 && height <= 6000) ||
    width * height > 16_000_000
  ) {
    throw new AppError("The image is too large in width or height to read text from");
  }
}

export function jpegDimensions(data: Buffer): [number, number] {
  let at = 2;
  while (at < data.length && data[at] === 0xff) {
    while (at < data.length && data[at] === 0xff) at++;
    if (at + 2 >= data.length) break;
    const marker = data[at] as number;
    const length = data.readUInt16BE(at + 1);
    if (marker === 0xda || marker === 0xd9 || length < 2 || at + 1 + length > data.length) break;
    if ([0xc0, 0xc1, 0xc2].includes(marker) && length >= 8) {
      return [data.readUInt16BE(at + 6), data.readUInt16BE(at + 4)];
    }
    at += 1 + length;
  }
  throw new AppError("Invalid or unreadable JPEG attachment");
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Which extraction a file needs, judged by its type and its first bytes together. */
export function documentKind(data: Buffer, mime: string | undefined): "pdf" | "image" {
  if (mime === "application/pdf" && data.subarray(0, 5).toString("latin1") === "%PDF-") {
    return "pdf";
  }
  if (mime === "image/png" && data.subarray(0, 8).equals(PNG)) {
    if (data.length < 24 || data.subarray(12, 16).toString("latin1") !== "IHDR") {
      throw new AppError("Invalid PNG attachment");
    }
    checkDimensions(data.readUInt32BE(16), data.readUInt32BE(20));
    return "image";
  }
  if (mime === "image/jpeg" && data[0] === 0xff && data[1] === 0xd8) {
    checkDimensions(...jpegDimensions(data));
    return "image";
  }
  throw new AppError("Only PDF, PNG and JPEG files can be turned into text");
}

/** Turns PDFs and images into text on the server, one page at a time. */
export class Documents {
  private readonly cache = new Map<string, [string, string]>();
  private running = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(
    private readonly pages: Extract = liteparse(),
    private readonly ocr = true,
  ) {}

  private async slot(): Promise<() => void> {
    if (this.running >= 2) await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.running++;
    return () => {
      this.running--;
      this.waiting.shift()?.();
    };
  }

  private async extract(data: Buffer, kind: string, page: number): Promise<[string, string]> {
    if (kind === "pdf") {
      const words = clip(await this.pages(data, page, false));
      if (words) return [words, "pdf-text"];
    }
    if (!this.ocr) {
      throw new AppError("Reading images and scanned pages is turned off on this server");
    }
    return [clip(await this.pages(data, page, true)), "ocr"];
  }

  /** One page of a document's text, from `offset`, with where the next page starts. */
  async read(
    bytes: Uint8Array,
    mime: string | undefined,
    args: { page?: number; offset?: number },
  ): Promise<Record<string, unknown>> {
    const data = Buffer.from(bytes);
    if (data.length > MAX_DOCUMENT_BYTES) throw new AppError("Attachments over 8 MiB are not read");
    const kind = documentKind(data, mime);
    const page = args.page ?? 1;
    const start = args.offset ?? 0;
    if (!(page >= 1 && page <= 100) || (kind === "image" && page !== 1)) {
      throw new AppError("An image has only page 1; a PDF page must be between 1 and 100");
    }
    const key = `${createHash("sha256").update(data).digest("hex")}:${kind}:${page}`;
    const release = await this.slot();
    let result: [string, string];
    try {
      result = this.cache.get(key) ?? (await this.extract(data, kind, page));
      this.cache.delete(key);
      this.cache.set(key, result);
      if (this.cache.size > 8) this.cache.delete(this.cache.keys().next().value as string);
    } finally {
      release();
    }
    const [text, method] = result;
    if (start < 0 || start > text.length) {
      throw new AppError("That offset is past the end of the page's text");
    }
    const end = start + PAGE_CHARS;
    return {
      page,
      method,
      markdown: text.slice(start, end),
      nextOffset: end < text.length ? end : null,
    };
  }
}
