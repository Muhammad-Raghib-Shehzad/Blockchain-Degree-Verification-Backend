const { expect } = require("chai");
const { ethers } = require("hardhat");

describe("DegreeRegistry", () => {
  let registry, hec, uni, other;
  const hash = ethers.sha256(ethers.toUtf8Bytes("fake degree pdf"));

  beforeEach(async () => {
    [hec, uni, other] = await ethers.getSigners();
    registry = await (await ethers.getContractFactory("DegreeRegistry")).deploy();
    await registry.waitForDeployment();
    await registry.setIssuer(uni.address, 1, true);
  });

  it("approved issuer can issue, anyone can verify", async () => {
    await registry.connect(uni).issueDegree(hash);
    const r = await registry.connect(other).verifyDegree(hash);
    expect(r.exists).to.equal(true);
    expect(r.revoked).to.equal(false);
    expect(r.universityId).to.equal(1n);
    expect(r.issuer).to.equal(uni.address);
  });

  it("blocks non-approved wallets from issuing", async () => {
    await expect(registry.connect(other).issueDegree(hash)).to.be.revertedWith("Not an approved issuer");
  });

  it("rejects duplicate hashes", async () => {
    await registry.connect(uni).issueDegree(hash);
    await expect(registry.connect(uni).issueDegree(hash)).to.be.revertedWith("Already issued");
  });

  it("issuer can revoke; strangers cannot", async () => {
    await registry.connect(uni).issueDegree(hash);
    await expect(registry.connect(other).revokeDegree(hash)).to.be.revertedWith("Not authorized");
    await registry.connect(uni).revokeDegree(hash);
    expect((await registry.verifyDegree(hash)).revoked).to.equal(true);
  });

  it("only HEC owner can approve issuers", async () => {
    await expect(registry.connect(other).setIssuer(other.address, 2, true)).to.be.revertedWith("Only HEC owner");
  });

  it("unknown hash verifies as not existing", async () => {
    const r = await registry.verifyDegree(ethers.sha256(ethers.toUtf8Bytes("nope")));
    expect(r.exists).to.equal(false);
  });
});
