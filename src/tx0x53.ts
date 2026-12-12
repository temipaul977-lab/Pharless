/**
 * Pharos native sponsored transactions (EIP-2718 type 0x53).
 *
 * Spec: PharosNetwork/pharos-proposal, proposals/sponsored_transaction.md
 *
 *   0x53 || rlp([chain_id, nonce, max_priority_fee_per_gas, max_fee_per_gas, gas_limit,
 *                to, value, data, access_list, payer, payer_data, y_parity, r, s])
 *
 * The sender signs keccak256(0x53 || rlp(first 11 fields)). The payer is not stored in the
 * receipt; it lives in the transaction body. A contract payer authorizes through
 * willPay(PaymentContext); an EOA payer signs a separate digest (payerDigest below).
 */
import {
  concatHex,
  fromRlp,
  getAddress,
  hexToBigInt,
  keccak256,
  recoverAddress,
  sliceHex,
  toHex,
  toRlp,
  type Address,
  type Hex,
} from "viem";
import { sign } from "viem/accounts";

export const TX_TYPE: Hex = "0x53";
export const PAYER_AUTHORIZATION_MAGIC: Hex = "0x00";

export type AccessList = { address: Address; storageKeys: Hex[] }[];

export interface SponsoredTxFields {
  chainId: bigint;
  nonce: bigint;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  gasLimit: bigint;
  /** null for contract creation */
  to: Address | null;
  value: bigint;
  data: Hex;
  accessList: AccessList;
  payer: Address;
  payerData: Hex;
}

export interface SignedSponsoredTx extends SponsoredTxFields {
  yParity: 0 | 1;
  r: Hex;
  s: Hex;
  sender: Address;
  raw: Hex;
  hash: Hex;
}

const U64_MAX = (1n << 64n) - 1n;

/** Minimal big-endian RLP scalar: 0 is the empty string, no leading zero bytes. */
export function rlpInt(n: bigint): Hex {
  if (n < 0n) throw new Error("negative integer");
  if (n === 0n) return "0x";
  const h = n.toString(16);
  return `0x${h.length % 2 ? "0" + h : h}`;
}

function rlpScalarToBigInt(h: Hex, field: string): bigint {
  if (h === "0x") return 0n;
  if (h.length > 4 && h.startsWith("0x00")) throw new Error(`${field}: non-canonical integer`);
  return hexToBigInt(h);
}

function encodeAccessList(list: AccessList): (Hex | Hex[])[] {
  return list.map((e) => [e.address.toLowerCase() as Hex, e.storageKeys] as unknown as Hex[]);
}

function checkFields(f: SponsoredTxFields): void {
  for (const [k, v] of [
    ["chainId", f.chainId],
    ["nonce", f.nonce],
    ["maxPriorityFeePerGas", f.maxPriorityFeePerGas],
    ["maxFeePerGas", f.maxFeePerGas],
    ["gasLimit", f.gasLimit],
  ] as const) {
    if (v < 0n || v > U64_MAX) throw new Error(`${k} must fit an unsigned 64-bit integer`);
  }
  if (f.maxFeePerGas < f.maxPriorityFeePerGas) {
    throw new Error("maxFeePerGas must be at least maxPriorityFeePerGas");
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(f.payer) || /^0x0{40}$/.test(f.payer)) {
    throw new Error("payer must be a non-zero 20-byte address");
  }
}

function unsignedList(f: SponsoredTxFields) {
  return [
    rlpInt(f.chainId),
    rlpInt(f.nonce),
    rlpInt(f.maxPriorityFeePerGas),
    rlpInt(f.maxFeePerGas),
    rlpInt(f.gasLimit),
    f.to ? (f.to.toLowerCase() as Hex) : ("0x" as Hex),
    rlpInt(f.value),
    f.data,
    encodeAccessList(f.accessList),
    f.payer.toLowerCase() as Hex,
    f.payerData,
  ];
}

/** keccak256(0x53 || rlp([chain_id ... payer, payer_data])) */
export function senderDigest(f: SponsoredTxFields): Hex {
  checkFields(f);
  return keccak256(concatHex([TX_TYPE, toRlp(unsignedList(f) as never)]));
}

/** keccak256(0x53 || 0x00 || rlp([chain_id, sender, nonce, max_priority_fee, max_fee, gas_limit])) */
export function payerDigest(f: SponsoredTxFields, sender: Address): Hex {
  return keccak256(
    concatHex([
      TX_TYPE,
      PAYER_AUTHORIZATION_MAGIC,
      toRlp([
        rlpInt(f.chainId),
        sender.toLowerCase() as Hex,
        rlpInt(f.nonce),
        rlpInt(f.maxPriorityFeePerGas),
        rlpInt(f.maxFeePerGas),
        rlpInt(f.gasLimit),
      ]),
    ]),
  );
}

function serialize(f: SponsoredTxFields, yParity: 0 | 1, r: Hex, s: Hex): Hex {
  const list = [
    ...unsignedList(f),
    rlpInt(BigInt(yParity)),
    rlpInt(hexToBigInt(r)),
    rlpInt(hexToBigInt(s)),
  ];
  return concatHex([TX_TYPE, toRlp(list as never)]);
}

/** Signs as the sender. The private key never leaves this function. */
export async function signSponsoredTx(
  f: SponsoredTxFields,
  privateKey: Hex,
): Promise<SignedSponsoredTx> {
  const digest = senderDigest(f);
  const sig = await sign({ hash: digest, privateKey });
  const yParity = (sig.yParity ?? (sig.v === 28n ? 1 : 0)) as 0 | 1;
  const raw = serialize(f, yParity, sig.r, sig.s);
  const sender = await recoverAddress({ hash: digest, signature: { r: sig.r, s: sig.s, yParity } });
  return { ...f, yParity, r: sig.r, s: sig.s, sender, raw, hash: keccak256(raw) };
}

/** Signs the EOA-payer authorization (65 bytes r || s || y_parity) for payer_data. */
export async function signPayerData(
  f: SponsoredTxFields,
  sender: Address,
  payerPrivateKey: Hex,
): Promise<Hex> {
  const sig = await sign({ hash: payerDigest(f, sender), privateKey: payerPrivateKey });
  const y = (sig.yParity ?? (sig.v === 28n ? 1 : 0)) as 0 | 1;
  return concatHex([toHex(hexToBigInt(sig.r), { size: 32 }), toHex(hexToBigInt(sig.s), { size: 32 }), y ? "0x01" : "0x00"]);
}

/** Decodes a raw 0x53 transaction and recovers its sender. Rejects any other field count. */
export async function decodeSponsoredTx(raw: Hex): Promise<SignedSponsoredTx> {
  if (sliceHex(raw, 0, 1) !== TX_TYPE) throw new Error("not a 0x53 transaction");
  const items = fromRlp(sliceHex(raw, 1), "hex") as unknown as (Hex | Hex[])[];
  if (!Array.isArray(items) || items.length !== 14) {
    throw new Error(`expected 14 fields, got ${Array.isArray(items) ? items.length : 0}`);
  }
  const [chainId, nonce, prio, maxFee, gas, to, value, data, al, payer, payerData, y, r, s] = items as Hex[];
  const accessList: AccessList = (al as unknown as [Hex, Hex[]][]).map(([address, keys]) => ({
    address: getAddress(address),
    storageKeys: keys,
  }));
  const f: SponsoredTxFields = {
    chainId: rlpScalarToBigInt(chainId, "chain_id"),
    nonce: rlpScalarToBigInt(nonce, "nonce"),
    maxPriorityFeePerGas: rlpScalarToBigInt(prio, "max_priority_fee_per_gas"),
    maxFeePerGas: rlpScalarToBigInt(maxFee, "max_fee_per_gas"),
    gasLimit: rlpScalarToBigInt(gas, "gas_limit"),
    to: to === "0x" ? null : getAddress(to),
    value: rlpScalarToBigInt(value, "value"),
    data,
    accessList,
    payer: getAddress(payer),
    payerData,
  };
  const yParityN = rlpScalarToBigInt(y, "y_parity");
  if (yParityN > 1n) throw new Error("y_parity must be 0 or 1");
  const yParity = Number(yParityN) as 0 | 1;
  const rH = toHex(rlpScalarToBigInt(r, "r"), { size: 32 });
  const sH = toHex(rlpScalarToBigInt(s, "s"), { size: 32 });
  const sender = await recoverAddress({
    hash: senderDigest(f),
    signature: { r: rH, s: sH, yParity },
  });
  const reencoded = serialize(f, yParity, rH, sH);
  if (reencoded.toLowerCase() !== raw.toLowerCase()) throw new Error("non-canonical encoding");
  return { ...f, yParity, r: rH, s: sH, sender, raw, hash: keccak256(raw) };
}

/** Recovers the EOA payer from a 65-byte payer_data. */
export async function recoverEoaPayer(f: SponsoredTxFields, sender: Address): Promise<Address> {
  if ((f.payerData.length - 2) / 2 !== 65) throw new Error("EOA payer_data must be 65 bytes");
  const r = sliceHex(f.payerData, 0, 32);
  const s = sliceHex(f.payerData, 32, 64);
  const y = Number(hexToBigInt(sliceHex(f.payerData, 64, 65)));
  if (y > 1) throw new Error("payer y_parity must be 0 or 1");
  return recoverAddress({ hash: payerDigest(f, sender), signature: { r, s, yParity: y } });
}
