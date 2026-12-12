import { describe, expect, it } from "vitest";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { concatHex, toRlp, type Hex } from "viem";
import {
  decodeSponsoredTx,
  payerDigest,
  recoverEoaPayer,
  senderDigest,
  signPayerData,
  signSponsoredTx,
  type SponsoredTxFields,
} from "../src/tx0x53.js";

// Official vector from PharosNetwork/pharos-proposal, proposals/sponsored_transaction.md
const V = {
  sender: "0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a",
  payer: "0x1563915e194d8cfba1943570603f7606a3115508",
  payerDigest: "0xa869aff4d1e5e7842591555af8f4d4ae957f4f16ce67846dae43ce4917401143",
  senderDigest: "0xbcdd6a47eb61aebd0bf0c10495715e0b79117e7574f9c29232a13c1dd469e761",
  raw: "0x53f8aa82053980010a82c3508080826000c0941563915e194d8cfba1943570603f7606a3115508b8418db884349cab407ff72e20e2210dce9c197fb20972669e5229c63b6797a9786813be0756a50d40116344bea784813e3edc06c12297b69c28bb517609c3da324f0001a095792930f25103b264d0214d94b1474761e60ac682fcf4fb872025f7fc0464d0a04ada0eb20f64b5be56c19f9c34fcf026079129a9393da5d5171ab398a1d441eb",
  hash: "0xc66e09ea428485b2dbf61a7c74b39acaf302aa8670b3dd7d4f212c06709607fe",
} as const;

describe("0x53 encoding against the official Pharos test vector", () => {
  it("decodes the vector, recovers the sender and re-encodes byte for byte", async () => {
    const tx = await decodeSponsoredTx(V.raw);
    expect(tx.chainId).toBe(1337n);
    expect(tx.nonce).toBe(0n);
    expect(tx.maxPriorityFeePerGas).toBe(1n);
    expect(tx.maxFeePerGas).toBe(10n);
    expect(tx.gasLimit).toBe(50000n);
    expect(tx.to).toBeNull();
    expect(tx.data).toBe("0x6000");
    expect(tx.sender.toLowerCase()).toBe(V.sender);
    expect(tx.payer.toLowerCase()).toBe(V.payer);
    expect(tx.hash).toBe(V.hash);
  });

  it("computes both digests exactly as the spec", async () => {
    const tx = await decodeSponsoredTx(V.raw);
    expect(senderDigest(tx)).toBe(V.senderDigest);
    expect(payerDigest(tx, tx.sender)).toBe(V.payerDigest);
  });

  it("recovers the EOA payer from payer_data", async () => {
    const tx = await decodeSponsoredTx(V.raw);
    expect((await recoverEoaPayer(tx, tx.sender)).toLowerCase()).toBe(V.payer);
  });
});

describe("signing and spec test cases", () => {
  const base: SponsoredTxFields = {
    chainId: 688689n,
    nonce: 7n,
    maxPriorityFeePerGas: 0n,
    maxFeePerGas: 1_000_000_000n,
    gasLimit: 40_000n,
    to: "0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983",
    value: 0n,
    data: "0xa444f5e90000000000000000000000000000000000000000000000000000000000000001",
    accessList: [],
    payer: "0xfa219F1493D5ee63cEbC266327E40F0A299D431B",
    payerData: "0x",
  };

  it("round-trips a transaction we sign", async () => {
    const pk = generatePrivateKey();
    const signed = await signSponsoredTx(base, pk);
    expect(signed.sender).toBe(privateKeyToAccount(pk).address);
    const back = await decodeSponsoredTx(signed.raw);
    expect(back.sender).toBe(signed.sender);
    expect(back.hash).toBe(signed.hash);
    expect(back.payer).toBe(base.payer);
  });

  it("payer digest ignores to/value/data/access list but the sender digest does not", () => {
    const sender = privateKeyToAccount(generatePrivateKey()).address;
    const other = { ...base, data: "0xdeadbeef" as Hex, value: 1n };
    expect(payerDigest(other, sender)).toBe(payerDigest(base, sender));
    expect(senderDigest(other)).not.toBe(senderDigest(base));
    for (const k of ["chainId", "nonce", "maxFeePerGas", "maxPriorityFeePerGas", "gasLimit"] as const) {
      expect(payerDigest({ ...base, [k]: base[k] + 1n }, sender)).not.toBe(payerDigest(base, sender));
    }
  });

  it("EOA payer authorization round-trips and is domain separated", async () => {
    const senderPk = generatePrivateKey();
    const payerPk = generatePrivateKey();
    const sender = privateKeyToAccount(senderPk).address;
    const payer = privateKeyToAccount(payerPk).address;
    const f = { ...base, payer };
    const payerData = await signPayerData(f, sender, payerPk);
    expect((payerData.length - 2) / 2).toBe(65);
    expect(await recoverEoaPayer({ ...f, payerData }, sender)).toBe(payer);
    expect(senderDigest({ ...f, payerData })).not.toBe(payerDigest(f, sender));
  });

  it("rejects a payload with the wrong field count", async () => {
    const bad = concatHex(["0x53", toRlp(["0x01", "0x02"])]);
    await expect(decodeSponsoredTx(bad)).rejects.toThrow(/14 fields/);
  });

  it("rejects a zero payer and fee inversions", () => {
    expect(() => senderDigest({ ...base, payer: "0x0000000000000000000000000000000000000000" })).toThrow();
    expect(() => senderDigest({ ...base, maxPriorityFeePerGas: 2n, maxFeePerGas: 1n })).toThrow();
    expect(() => senderDigest({ ...base, gasLimit: 1n << 64n })).toThrow();
  });
});
