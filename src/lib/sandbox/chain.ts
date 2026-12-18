/**
 * Per-account Amoy testnet wallet.
 *
 * Every sandbox account gets a real EOA on Polygon Amoy. The key is generated
 * server-side and held by the platform, so this is a CUSTODIAL sandbox wallet:
 * the user never sees or controls the private key. The key is stored encrypted
 * at rest (AES-256-GCM) and is never sent to the browser or written to a log.
 *
 * Amoy is a testnet: the POL in these wallets carries no monetary value. It
 * exists so positions and settlement are genuinely on-chain and independently
 * verifiable, not so anyone can withdraw anything.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';
import {
  AMOY_CHAIN_ID,
  AMOY_EXPLORER,
  AMOY_RPC_URL,
  KEY_ENC_SECRET_FILE,
  PLATFORM_KEY_ENV_FILE,
  WALLET_FUNDING_POL,
} from './config';
import { ensureSandboxSchema, q, run, select } from './sqlite';

// ---------------------------------------------------------------------------
// Key encryption at rest (AES-256-GCM)
// ---------------------------------------------------------------------------

let cachedEncKey: Buffer | null = null;

/** 32-byte encryption key: env first, otherwise a key file under /home. */
function encryptionKey(): Buffer {
  if (cachedEncKey) return cachedEncKey;

  const fromEnv = process.env.SANDBOX_KEY_ENC_SECRET;
  if (fromEnv && fromEnv.trim().length >= 32) {
    const raw = fromEnv.trim();
    cachedEncKey = /^[0-9a-fA-F]{64}$/.test(raw)
      ? Buffer.from(raw, 'hex')
      : Buffer.from(ethers.sha256(ethers.toUtf8Bytes(raw)).slice(2), 'hex');
    return cachedEncKey;
  }

  try {
    if (fs.existsSync(KEY_ENC_SECRET_FILE)) {
      const stored = fs.readFileSync(KEY_ENC_SECRET_FILE, 'utf8').trim();
      if (/^[0-9a-fA-F]{64}$/.test(stored)) {
        cachedEncKey = Buffer.from(stored, 'hex');
        return cachedEncKey;
      }
    }
  } catch {
    // fall through and create a fresh key
  }

  const fresh = randomBytes(32);
  fs.mkdirSync(path.dirname(KEY_ENC_SECRET_FILE), { recursive: true });
  fs.writeFileSync(KEY_ENC_SECRET_FILE, fresh.toString('hex'), { mode: 0o600 });
  cachedEncKey = fresh;
  return cachedEncKey;
}

/** `v1:<iv b64>:<tag b64>:<ciphertext b64>` */
function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${ct.toString('base64')}`;
}

/** Inverse of encryptSecret. Throws if the payload or key is wrong. */
export function decryptSecret(payload: string): string {
  const [version, ivB64, tagB64, ctB64] = payload.split(':');
  if (version !== 'v1' || !ivB64 || !tagB64 || !ctB64) {
    throw new Error('unrecognised ciphertext format');
  }
  const decipher = createDecipheriv(
    'aes-256-gcm',
    encryptionKey(),
    Buffer.from(ivB64, 'base64'),
  );
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(ctB64, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

// ---------------------------------------------------------------------------
// Amoy connection + platform funder
// ---------------------------------------------------------------------------

let cachedProvider: ethers.JsonRpcProvider | null = null;

function provider(): ethers.JsonRpcProvider {
  if (!cachedProvider) {
    cachedProvider = new ethers.JsonRpcProvider(AMOY_RPC_URL, AMOY_CHAIN_ID, {
      staticNetwork: true,
    });
  }
  return cachedProvider;
}

let cachedFunder: ethers.Wallet | null | undefined;

/**
 * The platform key that pays the 0.2 POL. Taken from the environment if set,
 * otherwise from the devops contract-workspace .env. Never logged.
 */
function funderWallet(): ethers.Wallet | null {
  if (cachedFunder !== undefined) return cachedFunder;

  let pk = process.env.SANDBOX_FUNDER_PRIVATE_KEY?.trim() || '';
  if (!pk) {
    try {
      const raw = fs.readFileSync(PLATFORM_KEY_ENV_FILE, 'utf8');
      for (const line of raw.split('\n')) {
        const match = line.match(/^\s*(?:export\s+)?PRIVATE_KEY\s*=\s*(.+)\s*$/);
        if (match) {
          pk = match[1].trim().replace(/^["']|["']$/g, '');
          break;
        }
      }
    } catch {
      // no key file: funding stays pending, the account still works
    }
  }

  try {
    cachedFunder = pk ? new ethers.Wallet(pk, provider()) : null;
  } catch {
    cachedFunder = null;
  }
  return cachedFunder;
}

/** Live POL balance for an address, or null when the chain cannot be read. */
export async function readPolBalance(address: string): Promise<bigint | null> {
  try {
    return await provider().getBalance(address);
  } catch (err) {
    console.warn('[sandbox-chain] balance read failed', (err as Error)?.message);
    return null;
  }
}

export function formatPol(wei: bigint): string {
  return Number(ethers.formatEther(wei)).toFixed(4);
}

export const explorerAddressUrl = (address: string) =>
  `${AMOY_EXPLORER}/address/${address}`;
export const explorerTxUrl = (txHash: string) => `${AMOY_EXPLORER}/tx/${txHash}`;

// ---------------------------------------------------------------------------
// Wallet rows
// ---------------------------------------------------------------------------

export interface ChainWalletRow {
  user_id: string;
  chain_address: string | null;
  key_ciphertext: string | null;
  funding_status: string | null;
  funding_tx_hash: string | null;
  funding_block: number | null;
  funding_attempts: number | null;
  funded_at: string | null;
}

export interface ChainWalletView {
  address: string | null;
  /** 'funded' | 'pending' */
  fundingStatus: 'funded' | 'pending';
  fundingTxHash: string | null;
  fundingBlock: number | null;
  fundedAt: string | null;
  /** Live from Amoy; null when the RPC could not be reached. */
  polWei: bigint | null;
  polFormatted: string | null;
  explorerAddressUrl: string | null;
  explorerTxUrl: string | null;
  /** Set when the last funding attempt failed. */
  error?: string;
}

function readRow(userId: string): ChainWalletRow | null {
  const rows = select<ChainWalletRow>(
    `SELECT user_id, chain_address, key_ciphertext, funding_status,
            funding_tx_hash, funding_block, funding_attempts, funded_at
       FROM sandbox_wallets WHERE user_id = ${q(userId)} LIMIT 1;`,
  );
  return rows[0] ?? null;
}

/** Create the address + encrypted key for a user that has none yet. */
async function ensureChainAddress(userId: string): Promise<ChainWalletRow> {
  await ensureSandboxSchema();
  const existing = readRow(userId);
  if (existing?.chain_address) return existing;

  const account = ethers.Wallet.createRandom();
  const now = new Date().toISOString();
  run(`
UPDATE sandbox_wallets
   SET chain_address = ${q(account.address)},
       key_ciphertext = ${q(encryptSecret(account.privateKey))},
       funding_status = 'pending',
       updated_at = ${q(now)}
 WHERE user_id = ${q(userId)};
`);
  const row = readRow(userId);
  if (!row?.chain_address) {
    throw new Error('could not store the sandbox chain wallet');
  }
  return row;
}

/**
 * Funding sends are serialised: every send comes from the same platform key,
 * and two concurrent sends would otherwise pick the same nonce.
 */
let fundingQueue: Promise<unknown> = Promise.resolve();

function serialised<T>(work: () => Promise<T>): Promise<T> {
  const next = fundingQueue.then(work, work);
  fundingQueue = next.catch(() => undefined);
  return next;
}

/**
 * Send WALLET_FUNDING_POL from the platform key to this address, once.
 * Returns the tx hash and the block it landed in.
 */
async function sendFunding(
  userId: string,
  address: string,
): Promise<{ txHash: string; blockNumber: number }> {
  return serialised(async () => {
    const funder = funderWallet();
    if (!funder) throw new Error('platform funding key is not available');

    // If a previous attempt actually landed, do not send a second time.
    const current = await readPolBalance(address);
    const target = ethers.parseEther(String(WALLET_FUNDING_POL));
    if (current !== null && current >= target) {
      const now = new Date().toISOString();
      run(`
UPDATE sandbox_wallets
   SET funding_status = 'funded', funded_at = ${q(now)}, updated_at = ${q(now)}
 WHERE user_id = ${q(userId)};
`);
      throw new Error('address already funded');
    }

    const tx = await funder.sendTransaction({
      to: address,
      value: target,
    });
    const receipt = await tx.wait(1);
    const blockNumber = receipt?.blockNumber ?? 0;
    const now = new Date().toISOString();
    run(`
UPDATE sandbox_wallets
   SET funding_status = 'funded',
       funding_tx_hash = ${q(tx.hash)},
       funding_block = ${blockNumber},
       funded_at = ${q(now)},
       updated_at = ${q(now)}
 WHERE user_id = ${q(userId)};
`);
    return { txHash: tx.hash, blockNumber };
  });
}

/**
 * Make sure the user has an address, and try to fund it if it is still
 * pending. Never throws: a funding failure leaves the account intact and the
 * wallet marked 'pending' so the next wallet load tries again.
 */
export async function provisionChainWallet(userId: string): Promise<ChainWalletView> {
  let error: string | undefined;
  let row: ChainWalletRow | null = null;

  try {
    row = await ensureChainAddress(userId);
  } catch (err) {
    error = (err as Error)?.message ?? 'could not create a chain wallet';
    console.warn('[sandbox-chain] address creation failed', error);
    return emptyView(error);
  }

  if (row.funding_status !== 'funded' && row.chain_address) {
    try {
      await sendFunding(userId, row.chain_address);
    } catch (err) {
      error = (err as Error)?.message ?? 'funding failed';
      const now = new Date().toISOString();
      run(`
UPDATE sandbox_wallets
   SET funding_attempts = COALESCE(funding_attempts, 0) + 1,
       funding_status = CASE WHEN funding_status = 'funded' THEN 'funded' ELSE 'pending' END,
       updated_at = ${q(now)}
 WHERE user_id = ${q(userId)};
`);
      if (error !== 'address already funded') {
        console.warn('[sandbox-chain] funding failed, will retry', error);
      }
    }
    row = readRow(userId) ?? row;
  }

  const address = row.chain_address;
  const polWei = address ? await readPolBalance(address) : null;

  return {
    address,
    fundingStatus: row.funding_status === 'funded' ? 'funded' : 'pending',
    fundingTxHash: row.funding_tx_hash,
    fundingBlock: row.funding_block,
    fundedAt: row.funded_at,
    polWei,
    polFormatted: polWei === null ? null : formatPol(polWei),
    explorerAddressUrl: address ? explorerAddressUrl(address) : null,
    explorerTxUrl: row.funding_tx_hash ? explorerTxUrl(row.funding_tx_hash) : null,
    error: row.funding_status === 'funded' ? undefined : error,
  };
}

/** Read the wallet without ever attempting a funding send. */
export async function getChainWallet(userId: string): Promise<ChainWalletView> {
  await ensureSandboxSchema();
  const row = readRow(userId);
  const address = row?.chain_address ?? null;
  const polWei = address ? await readPolBalance(address) : null;
  return {
    address,
    fundingStatus: row?.funding_status === 'funded' ? 'funded' : 'pending',
    fundingTxHash: row?.funding_tx_hash ?? null,
    fundingBlock: row?.funding_block ?? null,
    fundedAt: row?.funded_at ?? null,
    polWei,
    polFormatted: polWei === null ? null : formatPol(polWei),
    explorerAddressUrl: address ? explorerAddressUrl(address) : null,
    explorerTxUrl: row?.funding_tx_hash ? explorerTxUrl(row.funding_tx_hash) : null,
  };
}

function emptyView(error: string): ChainWalletView {
  return {
    address: null,
    fundingStatus: 'pending',
    fundingTxHash: null,
    fundingBlock: null,
    fundedAt: null,
    polWei: null,
    polFormatted: null,
    explorerAddressUrl: null,
    explorerTxUrl: null,
    error,
  };
}
