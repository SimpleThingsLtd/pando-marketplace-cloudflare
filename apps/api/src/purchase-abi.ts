import { parseAbi } from "viem";

export const purchasesAbi = parseAbi([
  "function vault(uint256) view returns (address)",
  "function vaultFees(uint256) view returns (uint256,uint256,uint256,uint256,uint256)",
  "function assetAddress() view returns (address)",
  "function enableTargetRedeem() view returns (bool)",
  "function enableRandomRedeem() view returns (bool)",
  "function allHoldings() view returns (uint256[])",
  "function nftxFactory() view returns (address)",
  "function sushiRouter() view returns (address)",
  "function WETH() view returns (address)",
  "function getAmountsIn(uint256,address[]) view returns (uint256[])",
  "function buyAndRedeem(uint256,uint256,uint256[],address[],address) payable",
  "function ownerOf(uint256) view returns (address)",
  "function paused() view returns (bool)",
  "function collectionSunset(address) view returns (bool)",
  "function locker() view returns (address)",
  "function flETH() view returns (address)",
  "function poolManager() view returns (address)",
  "function collectionToken(address) view returns (address)",
  "function isListing(address,uint256) view returns (bool)",
  "function redeemFloorWithETH(address,uint256[],uint256) payable returns (uint256)",
]);
