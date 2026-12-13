const { ethers, artifacts, network } = require("hardhat");
const fs = require("fs");
const path = require("path");

async function main() {
  let deployer;
  try {
    [deployer] = await ethers.getSigners();
    await ethers.provider.getBlockNumber();
  } catch (e) {
    console.error("\nCould not reach the local blockchain. Start it first in another terminal:  npm run chain\n");
    process.exit(1);
  }
  console.log("Deployer (HEC, Hardhat account #0):", deployer.address);

  const Registry = await ethers.getContractFactory("DegreeRegistry");
  const registry = await Registry.deploy();
  await registry.waitForDeployment();
  const address = await registry.getAddress();
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  console.log("DegreeRegistry deployed to:", address);

  // The backend reads address + ABI from this file - nothing to copy by hand
  const artifact = await artifacts.readArtifact("DegreeRegistry");
  const out = path.join(__dirname, "..", "..", "backend", "src", "blockchain", "deployment.json");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify({ address, chainId, network: network.name, deployer: deployer.address, deployedAt: new Date().toISOString(), abi: artifact.abi }, null, 2));
  console.log("Backend config written:", out);
}

main().catch((e) => { console.error(e); process.exit(1); });
