require("@nomicfoundation/hardhat-toolbox");

// Local-only: `npm run chain` starts the node at http://127.0.0.1:8545 (chain id 31337)
module.exports = {
  solidity: "0.8.24",
  networks: { localhost: { url: "http://127.0.0.1:8545" } }
};
