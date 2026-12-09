/** Check actual bytes, including requests without a declared length, before parsing a wallet or gate request. */
export async function boundedRequest(request: Request, limit: number): Promise<Request | null> {
  if (Number(request.headers.get("Content-Length")) > limit) return null;
  if (!request.body) return request;
  const reader = request.body.getReader();
  let buffer = new Uint8Array(0);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      if (size > buffer.byteLength) {
        const grown = new Uint8Array(Math.min(limit, Math.max(size, buffer.byteLength * 2)));
        grown.set(buffer);
        buffer = grown;
      }
      buffer.set(value, size - value.byteLength);
    }
  } finally { reader.releaseLock(); }
  return new Request(request, { body: buffer.subarray(0, size) });
}
