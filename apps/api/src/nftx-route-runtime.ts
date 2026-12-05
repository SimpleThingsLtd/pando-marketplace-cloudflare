import { keccak256, parseAbi, type Address, type PublicClient } from "viem";

const NFTX_VAULT_BEACON_SLOT = "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50";
const beaconAbi = parseAbi(["function childImplementation() view returns (address)"]);

export async function nftxVaultImplementation(client: PublicClient, vault: Address, blockNumber: bigint) {
  const slot = await client.getStorageAt({ address: vault, slot: NFTX_VAULT_BEACON_SLOT, blockNumber });
  if (!slot || !/^0x0{24}[0-9a-f]{40}$/i.test(slot) || BigInt(slot) === 0n) throw new Error("NFTX vault has no beacon.");
  const beacon = `0x${slot.slice(-40)}` as Address;
  const implementation = await client.readContract({ address: beacon, abi: beaconAbi, functionName: "childImplementation", blockNumber });
  const code = await client.getCode({ address: implementation, blockNumber });
  if (!code || code === "0x") throw new Error("NFTX vault implementation has no code.");
  return { beacon, address: implementation.toLowerCase(), codeHash: keccak256(code) };
}
