# Blockchain-Based Degree Verification System (local Hardhat edition)

Everything runs on your own PC: SQL Server + a local Hardhat blockchain + the Node.js API.
No MetaMask, no faucets, no API keys.

## Requirements
- Node.js 20 or newer
- SQL Server with TCP/IP enabled (port 1433) and SSMS
- Postman (for testing)

## First-time setup
1. **Database** - open `database/schema.sql` in SSMS and run it (F5). It creates `DegreeVerificationDB` from scratch.
   (It DROPS the database if it already exists - that is how you reset everything.)
2. **Install** - in this folder run:  `npm run setup`
3. **Settings** - copy `backend/.env.example` to `backend/.env`
   (Windows: `copy backend\.env.example backend\.env`) and set `DB_PASSWORD` and `JWT_SECRET`.

## Every time you work (3 terminals)
| Terminal | Command | What it does |
|---|---|---|
| 1 | `npm run chain` | starts the local blockchain (leave it running; it logs every transaction) |
| 2 | `npm run deploy` | deploys the smart contract and tells the backend its address |
| 2 | `npm run seed:hec` | creates the first HEC admin (first time only) |
| 2 | `npm run dev` | starts the API on http://localhost:3000 |

Check it works: open http://localhost:3000/api/health - you should see the database and blockchain as connected.
The server console also prints `Blockchain OK -> localhost (chain 31337)` when it starts.

## When you restart the blockchain (Terminal 1)
A restarted local chain is empty. Rebuild it from the database with ONE command, then restart the API:

    npm run chain:fresh
    npm run dev

(`chain:fresh` = deploy a new contract + re-register all universities and degrees from the database.)

## Smart-contract tests
    npm run test:contract        (6 tests)

## Testing the API in Postman
1. `npm run pdfs`  - makes fresh sample PDFs (a PDF can only be registered once, so do this before every run)
2. Postman > Import > `postman/DegreeVerification.postman_collection.json`
3. Postman > Settings > General > set the working directory to the `postman` folder
4. Run folder `0. Setup` first, then the others in order.

## Reset everything
Re-run `database/schema.sql`, then `npm run chain:fresh`, then `npm run seed:hec`.
