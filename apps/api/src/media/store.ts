import type { BookIdent } from "../book.ts";
import type { Env } from "../env.ts";
import { sniff, type ResolvedImage } from "./resolve.ts";

/** `thumb` is a small copy made for grids. `orig` is what the source served. */
export type Variant = "thumb" | "orig";

export const tokenImageKey = (chainId: number, collection: string, tokenId: string, variant: Variant | "row-webp" | "row-avif") =>
  `t/${chainId}/${collection.toLowerCase()}/${tokenId}/${variant}`;

export const logoKey = (chainId: number, collection: string, variant: Variant) =>
  `c/${chainId}/${collection.toLowerCase()}/${variant}`;

/**
 * Stores a picture with where it came from: `origin` in words, and `source` for queries ("opensea" for
 * OpenSea's copy, which is kept only while OpenSea confirms it: opensea-retention.ts).
 */
export async function putImage(env: Env, key: string, image: Pick<ResolvedImage, "bytes" | "contentType">, origin: string,
  source: NonNullable<ResolvedImage["source"]> = "chain", sourceUrl?: string): Promise<void> {
  await env.MEDIA.put(key, image.bytes, {
    httpMetadata: { contentType: image.contentType },
    customMetadata: { origin: origin.slice(0, 500), source, ...(sourceUrl ? { sourceUrl: sourceUrl.slice(0, 500) } : {}) },
  });
}

/** The first of the keys that exists. */
export async function getFirst(env: Env, keys: string[]): Promise<R2ObjectBody | null> {
  for (const key of keys) {
    const object = await env.MEDIA.get(key);
    if (object) return object;
  }
  return null;
}

/** Whether the collection's picture is stored, so /img/<chain>/<address> serves it without asking anyone. */
export async function logoStored(env: Env, chainId: number, collection: string): Promise<boolean> {
  try {
    for (const variant of ["thumb", "orig"] as const) if (await env.MEDIA.head(logoKey(chainId, collection, variant))) return true;
  } catch { /* Storage could not be read: draw the letter. */ }
  return false;
}

const RASTER = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);
/** Below this an image is already small, and often pixel art that resizing would blur. */
export const THUMB_WORTH_BYTES = 80_000;
const THUMB_EDGE = 512;

/** A display slot can use artwork already small enough to leave unscaled. */
export async function readDisplayImage(env: Env, ident: BookIdent, id: string) {
  const thumb = await env.MEDIA.get(tokenImageKey(ident.chainId, ident.collection, id, "thumb"));
  if (thumb && !thumb.customMetadata?.sourceEtag) return { object: thumb, prepareDisplay: null };
  const original = await env.MEDIA.head(tokenImageKey(ident.chainId, ident.collection, id, "orig"));
  if (thumb && original?.etag === thumb.customMetadata?.sourceEtag) return { object: thumb, prepareDisplay: null };
  if (thumb) await thumb.body.cancel();
  if (!original) return null;
  if (original.size >= THUMB_WORTH_BYTES) return { object: null, prepareDisplay: original.etag };
  const object = await env.MEDIA.get(original.key, { onlyIf: { etagMatches: original.etag } });
  return object && "body" in object ? { object, prepareDisplay: null } : null;
}

/** Backfills a display copy for art saved before resizing was available. */
export async function writeDisplayImage(env: Env, ident: BookIdent, id: string, etag: string) {
  const key = tokenImageKey(ident.chainId, ident.collection, id, "thumb");
  const previous = await env.MEDIA.head(key);
  if (previous && (!previous.customMetadata?.sourceEtag || previous.customMetadata.sourceEtag === etag)) return;
  const original = await env.MEDIA.get(tokenImageKey(ident.chainId, ident.collection, id, "orig"), { onlyIf: { etagMatches: etag } });
  if (!original || !("body" in original)) return;
  const contentType = original.httpMetadata?.contentType ?? "";
  if (!env.IMAGES || !RASTER.has(contentType)) {
    await original.body.cancel();
    return;
  }
  const thumb = await makeThumb(env, { bytes: new Uint8Array(await original.arrayBuffer()), contentType });
  if (!thumb || sniff(thumb.bytes) !== thumb.contentType) throw new Error("The display thumbnail could not be made.");
  const onlyIf = previous ? { etagMatches: previous.etag } : new Headers({ "If-None-Match": "*" });
  await env.MEDIA.put(key, thumb.bytes, {
    onlyIf, httpMetadata: { contentType: thumb.contentType }, customMetadata: { ...original.customMetadata, sourceEtag: etag },
  });
}

export async function encodeThumbnail(images: ImagesBinding, bytes: ResolvedImage["bytes"], edge: number, format: "image/avif" | "image/webp", quality: number) {
  const output = await images.input(new Blob([bytes]).stream())
    .transform({ width: edge, height: edge, fit: "scale-down" })
    .output({ format, quality, anim: false });
  const response = output.response();
  if (!response.ok) throw new Error(`Image encoding failed (HTTP ${response.status}).`);
  return new Uint8Array(await response.arrayBuffer());
}

/**
 * A small WebP copy of a large image, or null when one is not needed or
 * cannot be made. Failing here is never an error: the original is served.
 */
export async function makeThumb(env: Env, image: Pick<ResolvedImage, "bytes" | "contentType">): Promise<Pick<ResolvedImage, "bytes" | "contentType"> | null> {
  if (!env.IMAGES || !RASTER.has(image.contentType) || image.bytes.byteLength < THUMB_WORTH_BYTES) return null;
  try {
    const bytes = await encodeThumbnail(env.IMAGES, image.bytes, THUMB_EDGE, "image/webp", 82);
    return bytes.byteLength > 0 && bytes.byteLength < image.bytes.byteLength ? { bytes, contentType: "image/webp" } : null;
  } catch (error) {
    console.warn("thumbnail not made:", error instanceof Error ? error.message : error);
    return null;
  }
}
