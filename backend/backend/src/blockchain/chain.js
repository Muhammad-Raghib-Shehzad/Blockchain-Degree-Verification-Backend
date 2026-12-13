const { ethers } = require("ethers");

let deployment;
try {
  deployment = require("./deployment.json");
} catch {
  throw new Error("deployment.json missing. Run the deploy script in /blockchain first.");
}

// cacheTimeout:-1 -> never reuse a cached nonce (Hardhat mines instantly, so back-to-back transactions are normal)
const provider = new ethers.JsonRpcProvider(process.env.RPC_URL, undefined, { cacheTimeout: -1 });
const hecWallet = new ethers.Wallet(process.env.HEC_PRIVATE_KEY, provider);
const issuerWallet = new ethers.Wallet(process.env.ISSUER_PRIVATE_KEY, provider);

const reader = new ethers.Contract(deployment.address, deployment.abi, provider);
const asHec = reader.connect(hecWallet);
const asIssuer = reader.connect(issuerWallet);

// DB stores SHA-256 hex (64 chars). On-chain key is bytes32 = 0x + that hex (66 chars).
const toBytes32 = (hexHash) => "0x" + hexHash;

// All blockchain writes go through one queue: each transaction is mined before the next one is sent,
// so two requests arriving at the same moment can never collide on a nonce.
let queue = Promise.resolve();
function send(makeTx) {
  const run = queue.then(async () => {
    const tx = await makeTx();
    const receipt = await tx.wait();
    return { txHash: tx.hash, blockNumber: receipt.blockNumber };
  });
  queue = run.catch(() => {});
  return run;
}

// Startup sanity check: RPC chain must match the chain the contract was deployed to,
// the contract must exist there, and the HEC key must be the contract owner.
async function assertSetup() {
  const net = await provider.getNetwork();
  if (deployment.chainId && Number(net.chainId) !== deployment.chainId)
    throw new Error(`RPC_URL is on chain ${net.chainId} but deployment.json is for chain ${deployment.chainId}`);
  const code = await provider.getCode(deployment.address);
  if (code === "0x") throw new Error("No contract at deployment address. Redeploy (did the local node restart?).");
  const owner = await reader.owner();
  if (owner.toLowerCase() !== hecWallet.address.toLowerCase())
    throw new Error(`HEC_PRIVATE_KEY (${hecWallet.address}) is not the contract owner (${owner})`);
  return {
    chainId: Number(net.chainId),
    network: deployment.network,
    contract: deployment.address,
    hecWallet: hecWallet.address,
    issuerWallet: issuerWallet.address
  };
}

module.exports = {
  provider,
  contractAddress: deployment.address,
  deployment: { chainId: deployment.chainId, network: deployment.network },
  toBytes32,
  assertSetup,

  setIssuer: (address, universityId, approved) => send(() => asHec.setIssuer(address, universityId, approved)),
  issueDegree: (hexHash) => send(() => asIssuer.issueDegree(toBytes32(hexHash))),
  revokeDegree: (hexHash) => send(() => asIssuer.revokeDegree(toBytes32(hexHash))),
  revokeDegreeAsHec: (hexHash) => send(() => asHec.revokeDegree(toBytes32(hexHash))),

  async verifyDegree(hexHash) {
    const r = await reader.verifyDegree(toBytes32(hexHash));
    return { exists: r[0], revoked: r[1], universityId: Number(r[2]), issuer: r[3], issuedAt: Number(r[4]) };
  }
};
