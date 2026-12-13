// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * Stores only SHA-256 hashes of degree documents (no personal data).
 *  - owner  = HEC wallet: approves/removes university issuer wallets
 *  - issuer = approved university wallet: issues (and can revoke) its own degrees
 *  - anyone can verify
 */
contract DegreeRegistry {
    struct Degree {
        address issuer;
        uint256 universityId;
        uint256 issuedAt;
        bool revoked;
        bool exists;
    }

    address public owner;
    mapping(address => bool) public approvedIssuer;
    mapping(address => uint256) public issuerUniversityId;
    mapping(bytes32 => Degree) private degrees;

    event IssuerUpdated(address indexed issuer, uint256 indexed universityId, bool approved);
    event DegreeIssued(bytes32 indexed hash, uint256 indexed universityId, address indexed issuer, uint256 issuedAt);
    event DegreeRevoked(bytes32 indexed hash, address indexed revokedBy);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    modifier onlyOwner() {
        require(msg.sender == owner, "Only HEC owner");
        _;
    }

    modifier onlyIssuer() {
        require(approvedIssuer[msg.sender], "Not an approved issuer");
        _;
    }

    constructor() {
        owner = msg.sender;
        emit OwnershipTransferred(address(0), msg.sender);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        require(newOwner != address(0), "Zero address");
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }

    // HEC approves (or removes) a university's wallet
    function setIssuer(address issuer, uint256 universityId, bool approved) external onlyOwner {
        require(issuer != address(0), "Zero address");
        approvedIssuer[issuer] = approved;
        issuerUniversityId[issuer] = approved ? universityId : 0;
        emit IssuerUpdated(issuer, universityId, approved);
    }

    // University registers the hash of an issued degree document
    function issueDegree(bytes32 hash) external onlyIssuer {
        require(hash != bytes32(0), "Empty hash");
        require(!degrees[hash].exists, "Already issued");
        uint256 uniId = issuerUniversityId[msg.sender];
        degrees[hash] = Degree(msg.sender, uniId, block.timestamp, false, true);
        emit DegreeIssued(hash, uniId, msg.sender, block.timestamp);
    }

    // Issuing university (or HEC) can revoke
    function revokeDegree(bytes32 hash) external {
        Degree storage d = degrees[hash];
        require(d.exists, "Degree not found");
        require(!d.revoked, "Already revoked");
        require(msg.sender == d.issuer || msg.sender == owner, "Not authorized");
        d.revoked = true;
        emit DegreeRevoked(hash, msg.sender);
    }

    // Anyone can verify (free read, no gas)
    function verifyDegree(bytes32 hash)
        external
        view
        returns (bool exists, bool revoked, uint256 universityId, address issuer, uint256 issuedAt)
    {
        Degree memory d = degrees[hash];
        return (d.exists, d.revoked, d.universityId, d.issuer, d.issuedAt);
    }
}
