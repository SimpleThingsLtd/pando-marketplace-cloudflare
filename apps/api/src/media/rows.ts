import { parseAccept } from "hono/utils/accept";
import type { BookIdent } from "../book.ts";
import type { Env } from "../env.ts";
import { MAX_IMAGE_BYTES, sniff } from "./resolve.ts";
import { encodeThumbnail, THUMB_WORTH_BYTES, tokenImageKey } from "./store.ts";

const formats = ["webp", "avif"] as const;
type RowFormat = (typeof formats)[number];
const rowKey = (ident: BookIdent, id: string, format: RowFormat) => tokenImageKey(ident.chainId, ident.collection, id, `row-${format}`);

export const rowKeys = (ident: BookIdent, id: string) => formats.map((format) => rowKey(ident, id, format));

function canResize(original: R2Object) {
  const type = original.httpMetadata?.contentType;
  return (type === "image/png" || type === "image/jpeg") && original.size > 1024 && original.size <= MAX_IMAGE_BYTES;
}

/** A reveal can replace the original while another request is encoding the old artwork. */
function current(copy: R2Object | null, original: R2Object) {
  return copy?.customMetadata?.sourceEtag === original.etag;
}

/** Reads only already-stored, reviewed art. A failed encoder can retry without redoing its sibling. */
export async function writeRowImages(env: Env, ident: BookIdent, id: string, etag: string) {
  const original = await env.MEDIA.get(tokenImageKey(ident.chainId, ident.collection, id, "orig"));
  if (!env.IMAGES || !original || original.etag !== etag || !canResize(original)) return;
  const copies = await Promise.all(rowKeys(ident, id).map((key) => env.MEDIA.head(key)));
  const missing = formats.filter((_, i) => !current(copies[i] ?? null, original));
  if (!missing.length) return;
  const source = new Uint8Array(await original.arrayBuffer());
  const writes = await Promise.allSettled(missing.map(async (format) => {
    const mime = `image/${format}` as const;
    const bytes = await encodeThumbnail(env.IMAGES, source, 108, mime, format === "avif" ? 65 : 82);
    if (sniff(bytes) !== mime) throw new Error(`The encoder did not return ${mime}.`);
    await env.MEDIA.put(rowKey(ident, id, format), bytes, {
      // A resized copy keeps its original's record of where it came from (opensea-sharing.ts fromOpenSea).
      httpMetadata: { contentType: mime }, customMetadata: { ...original.customMetadata, sourceEtag: original.etag },
    });
  }));
  for (const write of writes) if (write.status === "rejected") throw write.reason;
}

/** Start the small, supported row reads together with the size checks. A prepared row can
 * stream in that same round trip. Large grid or original bodies are fetched only if selected. */
export async function readRowImage(env: Env, ident: BookIdent, id: string, accept: string | undefined) {
  const preferences = parseAccept(accept || "*/*");
  const qualityOf = (mime: string) => preferences.find(({ type }) => type.toLowerCase() === mime)?.q;
  const [original, display, rows] = await Promise.all([
    env.MEDIA.head(tokenImageKey(ident.chainId, ident.collection, id, "orig")),
    env.MEDIA.head(tokenImageKey(ident.chainId, ident.collection, id, "thumb")),
    Promise.all(formats.map((format) => (qualityOf(`image/${format}`) ?? 0) > 0 ? env.MEDIA.get(rowKey(ident, id, format)) : null)),
  ]);
  const displayOnly = !!env.operatorMarket;
  const largeOriginal = displayOnly && original && original.size >= THUMB_WORTH_BYTES;
  const grid = !display?.customMetadata?.sourceEtag || display.customMetadata.sourceEtag === original?.etag ? display : null;
  const candidates = original ? [largeOriginal ? null : original, grid, ...rows.filter((row) => current(row, original))] : [];
  const [best] = candidates.flatMap((file) => {
    if (!file) return [];
    const mime = file.httpMetadata?.contentType ?? "application/octet-stream";
    const wildcard = file === original || (displayOnly && file === grid)
      ? (qualityOf(mime.split("/")[0] + "/*") ?? qualityOf("*/*")) : 0;
    const quality = qualityOf(mime) ?? wildcard ?? 0;
    return quality > 0 ? [{ file, quality }] : [];
  }).sort((a, b) => b.quality - a.quality || a.file.size - b.file.size);
  await Promise.all(rows.map((row) => row && row !== best?.file ? row.body.cancel() : undefined));
  if (!original) return null;
  const pending = !!env.IMAGES && canResize(original) && formats.some((format, i) =>
    (qualityOf(`image/${format}`) ?? 0) > 0 && !current(rows[i] ?? null, original));
  const prepare = pending ? original.etag : null;
  if (!best) {
    const acceptsPlaceholder = (qualityOf("image/gif") ?? qualityOf("image/*") ?? qualityOf("*/*") ?? 0) > 0;
    return { object: null, prepare, prepareDisplay: largeOriginal && !grid && acceptsPlaceholder ? original.etag : null };
  }
  const row = rows.find((copy) => copy === best.file);
  if (row) return { object: row, prepare, prepareDisplay: null };
  const object = await env.MEDIA.get(best.file.key, { onlyIf: { etagMatches: best.file.etag } });
  return object && "body" in object ? { object, prepare, prepareDisplay: null } : null;
}
