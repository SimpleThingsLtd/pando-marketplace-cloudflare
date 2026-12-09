// Capture the server's final inert element before dialogs append anything to the page.
// A collection form can select only a collection the server rendered for this page.
const captured = new WeakMap();
const basePattern = /^\/v1\/collections\/([1-9]\d*)\/(0x[0-9a-f]{40})$/;

export function pageBoot(doc) {
  if (captured.has(doc)) return captured.get(doc);
  const el = doc.body?.lastElementChild;
  let boot = null;
  if (el?.tagName === "SCRIPT" && el.id === "boot" && el.type === "application/json") {
    try { boot = JSON.parse(el.textContent); } catch { /* A damaged page cannot request a wallet action. */ }
  }
  captured.set(doc, boot);
  return boot;
}

export function walletFormContext(doc, candidateBase) {
  const match = typeof candidateBase === "string" && basePattern.exec(candidateBase);
  if (!match) return null;
  const boot = pageBoot(doc);
  const chainId = Number(match[1]);
  if (!Number.isSafeInteger(chainId) || boot?.chainId !== chainId) return null;
  const addresses = Array.isArray(boot.walletCollections) ? boot.walletCollections : [boot.address];
  if (!addresses.includes(match[2])) return null;
  const feePolicy = boot.feePolicy;
  if (!Number.isInteger(feePolicy?.feeBps) || feePolicy.feeBps < 0 || feePolicy.feeBps > 100 ||
      (feePolicy.feeBps > 0 && !/^0x[0-9a-f]{40}$/i.test(feePolicy.feeRecipient))) return null;
  return { base: `/v1/collections/${boot.chainId}/${match[2]}`, chainId: boot.chainId, feePolicy };
}
