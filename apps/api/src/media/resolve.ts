import { OpenSeaGone } from "../opensea-retention.ts";
import { chainHasVenue } from "../../public/chains.js";
import { createPublicClient, http, parseAbi } from "viem";
import type { Standard } from "../collections.ts";
import { type Env, rpcFor, siteChainId } from "../env.ts";
import { fetchNft } from "../sources/opensea.ts";

/**
 * Finds a token's image from the chain, not from a marketplace.
 *
 * The contract says where its metadata lives (`tokenURI`), the metadata says
 * where the image lives, and both can be an ordinary URL, an IPFS or Arweave
 * address, or the content itself as a data URI. CryptoPunks predate that
 * convention: their art is read from the CryptoPunks data contract.
 *
 * Everything fetched here is chosen by whoever deployed the contract, so it
 * is treated as hostile: sizes are capped, only public hosts are contacted,
 * and the bytes must look like an image we know how to serve.
 */

export interface ResolvedImage {
  bytes: Uint8Array;
  contentType: string;
  /** The token's name from its metadata, when it has one. */
  name: string | null;
  /** Where the image came from, for the record kept beside it. */
  origin: string;
  /** Which kind of source, for queries: OpenSea's copy is kept only while OpenSea confirms it (opensea-retention.ts). */
  source?: "chain" | "opensea" | "url";
  /** The address OpenSea gave for its copy, to tell when OpenSea changes it. */
  sourceUrl?: string;
}

const abi = parseAbi([
  "function tokenURI(uint256 tokenId) view returns (string)",
  "function uri(uint256 id) view returns (string)",
  "function punkImageSvg(uint16 index) view returns (string)",
  "function punkAttributes(uint16 index) view returns (string)",
]);

/** Larva Labs' on-chain store of every punk's image and attributes. */
const CRYPTOPUNKS_DATA = "0x16f5a35647d6f03d5d3da7b35409d65ba03af3b2";

const FETCH_TIMEOUT_MS = 8_000;
/** Says plainly what is asking, in the form servers expect from a crawler. */
const USER_AGENT = "Mozilla/5.0 (compatible; NFT media crawler)";
const MAX_METADATA_BYTES = 1_000_000;
export const MAX_IMAGE_BYTES = 12_000_000;

/** Some servers put a byte-order mark in front of text. It is not part of the content. */
const BYTE_ORDER_MARK = new RegExp(`^${String.fromCharCode(0xfeff)}`);

/**
 * `permanent` is true when asking again would give the same answer: the
 * content is not an image, or the contract points somewhere this hub will not
 * read. Everything else, such as a gateway that did not answer, may pass.
 */
export class MediaError extends Error {
  override name = "MediaError";
  readonly permanent: boolean;
  constructor(message: string, permanent = false) {
    super(message);
    this.permanent = permanent;
  }
}

export async function resolveTokenImage(
  env: Env,
  collection: { chainId: number; collection: string; standard: Standard },
  tokenId: string,
): Promise<ResolvedImage> {
  const endpoint = rpcFor(env, collection.chainId, "reads");
  if (!endpoint) throw new MediaError(`no RPC is configured for chain ${collection.chainId}`);
  const client = createPublicClient({ transport: http(endpoint.url, { timeout: FETCH_TIMEOUT_MS }) });
  const gateways = ipfsGateways(env);

  if (collection.standard === "punks") {
    const svg = await client.readContract({
      address: CRYPTOPUNKS_DATA,
      abi,
      functionName: "punkImageSvg",
      args: [Number(tokenId)],
    });
    const image = await load(env, svg, gateways, MAX_IMAGE_BYTES);
    return asImage(image, `CryptoPunk #${tokenId}`, "CryptoPunks data contract");
  }

  const address = collection.collection as `0x${string}`;
  const id = BigInt(tokenId);
  let uri: string;
  if (collection.standard === "erc1155") {
    const template = await client.readContract({ address, abi, functionName: "uri", args: [id] });
    uri = template.replace(/\{id\}/g, id.toString(16).padStart(64, "0"));
  } else {
    uri = await client.readContract({ address, abi, functionName: "tokenURI", args: [id] });
  }
  if (!uri.trim()) throw new MediaError("the contract returned an empty token URI", true);

  const metadata = parseMetadata(await load(env, uri, gateways, MAX_METADATA_BYTES));
  const name = typeof metadata.name === "string" && metadata.name.trim() ? metadata.name.trim().slice(0, 200) : null;

  const pointer = [metadata.image, metadata.image_url, metadata.imageUrl].find(
    (value): value is string => typeof value === "string" && value.trim() !== "",
  );
  if (pointer) return asImage(await load(env, pointer, gateways, MAX_IMAGE_BYTES), name, describe(pointer));
  // Some fully on-chain collections put the SVG markup straight in the metadata.
  if (typeof metadata.image_data === "string" && metadata.image_data.includes("<svg")) {
    return asImage(new TextEncoder().encode(metadata.image_data), name, "image_data in the token metadata");
  }
  throw new MediaError("the token metadata names no image", true);
}

/**
 * A token's image from the chain, or failing that, OpenSea's copy of it.
 *
 * The chain is always asked first, and is the only source for anything it
 * can serve. The fallback exists because the public IPFS gateways refuse
 * requests from Workers, which puts every IPFS-hosted collection out of
 * reach until this hub has a gateway of its own. Give it one, by putting it
 * first in IPFS_GATEWAYS, and this fallback stops being used.
 *
 * What was used is written into the image's stored record, so it is always
 * possible to tell which images came from where.
 */
export async function resolveTokenImageOrCopy(
  env: Env,
  collection: { chainId: number; collection: string; standard: Standard },
  tokenId: string,
  allowCopy = true,
): Promise<ResolvedImage> {
  try {
    return await resolveTokenImage(env, collection, tokenId);
  } catch (fromChain) {
    // CryptoPunks art is on chain. If that read failed, it will work again.
    if (collection.standard === "punks" || !env.OPENSEA_API_KEY || allowCopy === false) throw fromChain;
    const why = fromChain instanceof Error ? fromChain.message : String(fromChain);
    try {
      const copy = await fetchNft(env, collection.chainId, collection.collection, tokenId);
      if (!copy.imageUrl) throw new MediaError("OpenSea has no image for it either");
      const image = await fetchImage(env, copy.imageUrl);
      return { ...image, name: copy.name, origin: `OpenSea's copy, because the chain's pointer failed (${why.slice(0, 160)}): ${copy.imageUrl}`,
        source: "opensea", sourceUrl: copy.imageUrl };
    } catch (fromCopy) {
      // OpenSea saying the item is gone is acted on by the book (opensea-retention.ts).
      if (fromCopy instanceof OpenSeaGone) throw fromCopy;
      const also = fromCopy instanceof Error ? fromCopy.message : String(fromCopy);
      throw new MediaError(`${why}; and OpenSea's copy: ${also}`);
    }
  }
}

// ---------------------------------------------------------------- traits

export interface TokenTrait {
  type: string;
  value: string;
}

export interface ResolvedTraits {
  name: string | null;
  traits: TokenTrait[];
  /** "chain", "opensea" or "cryptopunks", for the stored record. */
  origin: "chain" | "opensea" | "cryptopunks";
  /** Set when the chain's metadata could not be read and OpenSea's copy was used. */
  chainError?: string;
}

const MAX_TRAITS = 40;
const MAX_TRAIT_TYPE = 60;
const MAX_TRAIT_VALUE = 100;
/** Control, zero-width and direction-override characters never reach a page. */
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

function traitText(value: unknown, max: number): string | null {
  const text = typeof value === "string" ? value
    : typeof value === "number" && Number.isFinite(value) ? String(value)
      : typeof value === "boolean" ? (value ? "Yes" : "No") : null;
  if (text === null) return null;
  const clean = text.replace(UNPRINTABLE, " ").replace(/\s+/g, " ").trim();
  return clean ? clean.slice(0, max) : null;
}

/**
 * Turns the `attributes` array of token metadata (or OpenSea's `traits`) into
 * short, printable type/value pairs. The content is chosen by whoever deployed
 * the contract, so its size and characters are bounded here; pages still
 * escape it. Duplicates are dropped and at most 40 pairs are kept.
 */
export function normaliseTraits(raw: unknown): TokenTrait[] {
  if (!Array.isArray(raw)) return [];
  const traits: TokenTrait[] = [];
  const seen = new Set<string>();
  for (const entry of raw.slice(0, 200)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const fields = entry as Record<string, unknown>;
    // Dates are timestamps, not categories anyone filters by.
    if (fields.display_type === "date") continue;
    const value = traitText(fields.value, MAX_TRAIT_VALUE);
    if (value === null) continue;
    const type = traitText(fields.trait_type ?? fields.type, MAX_TRAIT_TYPE) ?? "Trait";
    const key = `${type.toLowerCase()}\u0000${value.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    traits.push({ type, value });
    if (traits.length >= MAX_TRAITS) break;
  }
  return traits;
}

/** "Female 2, Earring, Blonde Bob" from the CryptoPunks data contract. */
export function punkTraits(text: string): TokenTrait[] {
  const [kind, ...accessories] = text.split(",").map((part) => part.trim()).filter(Boolean);
  if (!kind) return [];
  const traits = normaliseTraits([
    { trait_type: "Type", value: kind.replace(/\s+\d+$/, "") },
    { trait_type: "Accessory count", value: String(accessories.length) },
    ...accessories.map((value) => ({ trait_type: "Accessory", value })),
  ]);
  return traits;
}

const MULTICALL3 = "0xca11bde05977b3631167028862be2a173976ca11";

/**
 * Many tokens' metadata pointers (`tokenURI`, or `uri` with the ID filled in)
 * in one RPC request through Multicall3. For CryptoPunks, their attribute
 * text from the data contract. Tokens whose call failed are left out.
 */
export async function readTokenPointers(
  env: Env,
  collection: { chainId: number; collection: string; standard: Standard },
  tokenIds: string[],
): Promise<Map<string, string>> {
  const pointers = new Map<string, string>();
  const endpoint = rpcFor(env, collection.chainId, "reads");
  if (!endpoint || tokenIds.length === 0) return pointers;
  const client = createPublicClient({ transport: http(endpoint.url, { timeout: FETCH_TIMEOUT_MS }) });
  const address = collection.collection as `0x${string}`;
  const calls = tokenIds.map((tokenId) => collection.standard === "punks"
    ? { address: CRYPTOPUNKS_DATA as `0x${string}`, abi, functionName: "punkAttributes" as const, args: [Number(tokenId)] as const }
    : collection.standard === "erc1155"
      ? { address, abi, functionName: "uri" as const, args: [BigInt(tokenId)] as const }
      : { address, abi, functionName: "tokenURI" as const, args: [BigInt(tokenId)] as const });
  const results = await client.multicall({ contracts: calls, allowFailure: true, multicallAddress: MULTICALL3 });
  results.forEach((result, i) => {
    if (result.status !== "success" || typeof result.result !== "string") return;
    const tokenId = tokenIds[i]!;
    pointers.set(tokenId, collection.standard === "erc1155"
      ? result.result.replace(/\{id\}/g, BigInt(tokenId).toString(16).padStart(64, "0"))
      : result.result);
  });
  return pointers;
}

/**
 * A token's name and traits, from the same metadata its image comes from.
 *
 * The chain is asked first. OpenSea's copy is used when the chain's pointer
 * cannot be read, which today means IPFS-hosted metadata (public gateways
 * refuse Workers). `copyFirst` skips the chain for a collection whose
 * metadata recently failed that way, so each token does not wait on gateways
 * that will not answer; the chain is tried again once that period ends.
 */
export async function resolveTokenTraits(
  env: Env,
  collection: { chainId: number; collection: string; standard: Standard },
  tokenId: string,
  options: { copyFirst?: boolean; allowCopy?: boolean; pointer?: string } = {},
): Promise<ResolvedTraits> {
  const endpoint = rpcFor(env, collection.chainId, "reads");
  if (collection.standard === "punks") {
    let text = options.pointer;
    if (text === undefined) {
      if (!endpoint) throw new MediaError(`no RPC is configured for chain ${collection.chainId}`);
      const client = createPublicClient({ transport: http(endpoint.url, { timeout: FETCH_TIMEOUT_MS }) });
      text = await client.readContract({ address: CRYPTOPUNKS_DATA, abi, functionName: "punkAttributes", args: [Number(tokenId)] });
    }
    return { name: `CryptoPunk #${tokenId}`, traits: punkTraits(text), origin: "cryptopunks" };
  }
  const allowCopy = options.allowCopy !== false && Boolean(env.OPENSEA_API_KEY);
  const fromCopy = async (chainError?: string): Promise<ResolvedTraits> => {
    const copy = await fetchNft(env, collection.chainId, collection.collection, tokenId);
    return { name: copy.name, traits: normaliseTraits(copy.traits), origin: "opensea", ...(chainError ? { chainError } : {}) };
  };
  if (options.copyFirst && allowCopy) return fromCopy("skipped: this collection's metadata recently could not be read");
  try {
    let uri = options.pointer;
    if (uri === undefined) {
      if (!endpoint) throw new MediaError(`no RPC is configured for chain ${collection.chainId}`);
      uri = (await readTokenPointers(env, collection, [tokenId])).get(tokenId);
      if (uri === undefined) throw new MediaError("the contract did not return a token URI");
    }
    if (!uri.trim()) throw new MediaError("the contract returned an empty token URI", true);
    const metadata = parseMetadata(await load(env, uri, ipfsGateways(env), MAX_METADATA_BYTES));
    const name = traitText(metadata.name, 200);
    return { name, traits: normaliseTraits(metadata.attributes ?? metadata.traits), origin: "chain" };
  } catch (fromChain) {
    if (!allowCopy) throw fromChain;
    const why = fromChain instanceof Error ? fromChain.message : String(fromChain);
    try {
      return await fromCopy(why.slice(0, 200));
    } catch (copyError) {
      if (copyError instanceof OpenSeaGone) throw copyError;
      const also = copyError instanceof Error ? copyError.message : String(copyError);
      throw new MediaError(`${why}; and OpenSea's copy: ${also}`);
    }
  }
}

/** Fetches an image from one ordinary URL, such as a collection's logo. */
export async function fetchImage(env: Env, url: string): Promise<ResolvedImage> {
  return asImage(await load(env, url, ipfsGateways(env), MAX_IMAGE_BYTES), null, describe(url));
}

function ipfsGateways(env: Env): string[] {
  return (env.IPFS_GATEWAYS || "https://ipfs.io/ipfs/")
    .split(",")
    .map((g) => g.trim())
    .filter((g) => g.startsWith("https://"))
    .map((g) => (g.endsWith("/") ? g : `${g}/`));
}

function asImage(bytes: Uint8Array, name: string | null, origin: string): ResolvedImage {
  const contentType = sniff(bytes);
  if (!contentType) throw new MediaError("the content is not an image type this hub serves", true);
  return { bytes, contentType, name, origin };
}

const describe = (pointer: string) => (pointer.startsWith("data:") ? "a data URI in the token metadata" : pointer.slice(0, 300));

function parseMetadata(bytes: Uint8Array): Record<string, unknown> {
  const text = new TextDecoder().decode(bytes).replace(BYTE_ORDER_MARK, "");
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // Reported below.
  }
  throw new MediaError("the token metadata is not a JSON object", true);
}

// ---------------------------------------------------------------- locating

type Located = { kind: "inline"; bytes: Uint8Array } | { kind: "remote"; urls: string[] };

/** Turns any of the forms a pointer takes into bytes we hold or URLs to try, in order. */
export function locate(pointer: string, gateways: string[]): Located {
  const value = pointer.trim();
  if (value.startsWith("data:")) return { kind: "inline", bytes: decodeDataUri(value) };

  const ipfsPath = (() => {
    if (value.startsWith("ipfs://")) return value.slice(7).replace(/^ipfs\//, "");
    if (/^(Qm[1-9A-HJ-NP-Za-km-z]{44}|baf[a-z2-7]{20,})(\/|$)/.test(value)) return value;
    return null;
  })();
  if (ipfsPath !== null) return { kind: "remote", urls: gateways.map((g) => g + ipfsPath) };

  if (value.startsWith("ar://")) return { kind: "remote", urls: [`https://arweave.net/${value.slice(5)}`] };

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new MediaError("the pointer is not a URL this hub can read", true);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new MediaError(`the pointer uses ${url.protocol} which this hub does not read`, true);
  }
  if (!isPublicHost(url.hostname)) throw new MediaError("the pointer does not name a public host", true);
  // A link through someone else's IPFS gateway: fall back to ours if theirs fails.
  const viaGateway = /^\/ipfs\/(.+)$/.exec(url.pathname);
  const fallbacks = viaGateway ? gateways.map((g) => g + viaGateway[1] + url.search) : [];
  return { kind: "remote", urls: [...new Set([url.toString(), ...fallbacks])] };
}

export function isPublicHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (!host.includes(".") || host.includes(":") || host.startsWith("[")) return false;
  if (/^\d+(\.\d+){3}$/.test(host)) return false;
  return !/(^|\.)(localhost|local|internal|lan|home|corp|test|invalid)$/.test(host);
}

function decodeDataUri(uri: string): Uint8Array {
  const comma = uri.indexOf(",");
  if (comma < 0) throw new MediaError("the data URI has no content", true);
  const header = uri.slice(5, comma);
  const payload = uri.slice(comma + 1);
  if (/;base64$/i.test(header)) {
    try {
      return Uint8Array.from(atob(payload.replace(/\s+/g, "")), (ch) => ch.charCodeAt(0));
    } catch {
      throw new MediaError("the data URI is not valid base64", true);
    }
  }
  let text = payload;
  try {
    text = decodeURIComponent(payload);
  } catch {
    // Many contracts write the content unescaped. Use it as it stands.
  }
  return new TextEncoder().encode(text);
}

async function load(env: Env, pointer: string, gateways: string[], maxBytes: number): Promise<Uint8Array> {
  const located = locate(pointer, gateways);
  if (located.kind === "inline") {
    if (located.bytes.byteLength > maxBytes) throw new MediaError("the inline content is too large", true);
    return located.bytes;
  }
  const failures: string[] = [];
  // On a chain OpenSea does not serve (public/chains.js), nothing is fetched from its hosts, at the
  // first address or at any redirect. Elsewhere the download is what it always was.
  const withoutOpenSea = !chainHasVenue(siteChainId(env), "opensea");
  for (const url of located.urls) {
    try {
      if (withoutOpenSea) return await downloadAvoiding(url, maxBytes, env.mediaUserAgent ?? USER_AGENT);
      return await download(url, maxBytes, env.mediaUserAgent ?? USER_AGENT);
    } catch (error) {
      // Content that is too large is too large wherever it is read from.
      if (error instanceof MediaError && error.permanent) throw error;
      const why = error instanceof Error ? error.message : String(error);
      failures.push(error instanceof MediaError ? why : `${new URL(url).hostname}: ${why}`);
    }
  }
  throw new MediaError(failures.join("; ") || "nowhere to read the content from");
}

/** OpenSea's own hosts: its site and API, its image CDN and its user-content store. */
export const OPENSEA_HOSTS = /(?:^|\.)(?:opensea\.io|seadn\.io|openseauserdata\.com)$/i;
const REDIRECTS = 5;

/** download, refusing OpenSea's hosts at the first address and at each redirect, which it follows itself. */
async function downloadAvoiding(url: string, maxBytes: number, userAgent: string): Promise<Uint8Array> {
  let at = url;
  for (let hop = 0; hop <= REDIRECTS; hop += 1) {
    const host = new URL(at).hostname;
    if (OPENSEA_HOSTS.test(host)) throw new MediaError(`${host} is OpenSea's, which this network does not use`, true);
    const response = await fetch(at, { headers: { accept: "*/*", "user-agent": userAgent }, redirect: "manual", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
    if (!location) return download(at, maxBytes, userAgent, response);
    await response.body?.cancel();
    at = new URL(location, at).href;
    if (!at.startsWith("https://")) throw new MediaError(`${host} redirected to an address that is not https`);
  }
  throw new MediaError("too many redirects");
}

async function download(url: string, maxBytes: number, userAgent: string, answered?: Response): Promise<Uint8Array> {
  const response = answered ?? await fetch(url, {
    headers: { accept: "*/*", "user-agent": userAgent },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new MediaError(`${new URL(url).hostname} answered ${response.status}`);
  }
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > maxBytes) {
    await response.body.cancel();
    throw new MediaError("the content is too large", true);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new MediaError("the content is too large", true);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

// ---------------------------------------------------------------- recognising

/** The image type, read from the bytes themselves. A server's Content-Type is not trusted. */
export function sniff(bytes: Uint8Array): string | null {
  const starts = (...signature: number[]) => signature.every((byte, i) => bytes[i] === byte);
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (ascii(0, 4) === "GIF8") return "image/gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (ascii(4, 8) === "ftyp" && /^avi[fs]$/.test(ascii(8, 12))) return "image/avif";
  const head = new TextDecoder()
    .decode(bytes.subarray(0, 2048))
    .replace(BYTE_ORDER_MARK, "")
    .trimStart()
    .toLowerCase();
  if (head.startsWith("<svg") || (/^<(\?xml|!--|!doctype)/.test(head) && head.includes("<svg"))) return "image/svg+xml";
  return null;
}
