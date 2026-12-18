import {
  concatHex,
  encodeFunctionData,
  hexToNumber,
  keccak256,
  numberToHex,
  recoverMessageAddress,
  sliceHex,
  zeroAddress,
  type Address,
  type Hash,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { safeAbi } from "../src/abi.js";
import {
  createSafeBatch,
  isProposer,
  proposeSafeBatch,
  readSafeQueue,
  resolveTxService,
  safeBatchStatus,
  type Eip1193Provider,
  type SafeCall,
} from "../src/index.js";
import { proposeCalls } from "../src/propose.js";
import { SAFE_NONCE, safeProvider, serviceTx } from "./safe-mock.js";

const SAFE = "0x6649Ddb5c7e52348b73c8bBdD2A1cbA630b7AaEA";
const X: Address = "0x3aEd4dd0b5ba616156Fa352274670c18D2Ec2A81";
const Y: Address = "0x025a05f1967521806BB4c8a10Ba4b8c00A794F65";
const SERVICE = { url: "https://api.safe.global/tx-service/eth/api", chainId: 1, apiKey: "key" };
const HISTORY = `${SERVICE.url}/v2/safes/${SAFE}/multisig-transactions/`;
const QUEUE = "https://api.safe.global/queue/api/v1";
const QUEUED = `${QUEUE}/safes/${SAFE}/multisig-transactions?chainId=1&limit=100`;
// Hardhat's well-known account 1; the key is public.
const signer = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");

const update = (n: number) => ({ to: X, data: numberToHex(n, { size: 4 }), value: 0n });

interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: Record<string, unknown>;
  signal?: unknown;
}

// The service's answer to "is the Safe's latest execution indexed?", which every queue read asks first.
const INDEXED = `?nonce=${SAFE_NONCE - 1n}&`;
const latestTx = (executed: boolean) => serviceTx(Number(SAFE_NONCE - 1n), [update(0)], { executed });

/** Stubs fetch with `answer(url)` and records every request. The latest execution is indexed unless `lagging`. */
function service(answer: (url: string) => unknown, status = 200, { lagging = false } = {}): Sent[] {
  const sent: Sent[] = [];
  vi.stubGlobal(
    "fetch",
    (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: unknown }) => {
      sent.push({
        url,
        method: init.method,
        headers: init.headers,
        signal: init.signal,
        ...(init.body ? { body: JSON.parse(init.body) as Record<string, unknown> } : {}),
      });
      const indexed = url.includes(INDEXED) ? { next: null, results: [latestTx(!lagging)] } : undefined;
      const text = JSON.stringify(indexed ?? answer(url) ?? {});
      return Promise.resolve({ ok: status < 300, status, text: () => Promise.resolve(text) });
    },
  );
  return sent;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("resolveTxService", () => {
  it("looks up the chain's Transaction Service in Safe's config service", async () => {
    const sent = service(() => ({ transactionService: "https://api.safe.global/tx-service/hemi" }));
    expect(await resolveTxService(43111, { apiKey: "k" })).toEqual({
      url: "https://api.safe.global/tx-service/hemi/api",
      chainId: 43111,
      apiKey: "k",
    });
    expect(sent[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(sent.map(r => r.url)).toEqual(["https://safe-config.safe.global/api/v1/chains/43111/"]);
  });

  it("says when Safe does not serve the chain, and asks for a key", async () => {
    const sent = service(() => ({ detail: "Not found." }), 404);
    await expect(resolveTxService(743111, { apiKey: "k" })).rejects.toThrow("Safe does not serve chain 743111");
    await expect(resolveTxService(1)).rejects.toThrow("api.safe.global needs an API key");
    expect(sent).toHaveLength(1);
  });
});

describe("readSafeQueue", () => {
  it("refuses to follow a redirect, which would drop the API key", async () => {
    const redirects: unknown[] = [];
    vi.stubGlobal("fetch", (_url: string, init: { redirect?: string }) => {
      redirects.push(init.redirect);
      return Promise.resolve({
        ok: false,
        status: 308,
        headers: new Headers({ location: "https://elsewhere.example/" }),
        text: () => Promise.resolve(""),
      });
    });
    await expect(readSafeQueue(safeProvider(), SERVICE, SAFE)).rejects.toThrow(
      "redirects to https://elsewhere.example/, which would drop the API key",
    );
    // Without `manual`, fetch would follow it and send the request on without the key.
    expect(redirects).toEqual(["manual"]);
  });

  it("pages through every executable proposal and flattens MultiSend batches", async () => {
    // As the service links them, with the default port.
    const page2 = "https://api.safe.global:443/queue/api/v1/page2";
    // It also lists proposals below the Safe's nonce: replaced, or executed and not seen yet. One may not even decode.
    const broken = { ...serviceTx(7, [update(1), update(2)]), data: "0x8d80ff0a00" };
    const pages: Record<string, unknown> = {
      first: {
        next: page2,
        results: [serviceTx(41, [update(2)]), serviceTx(41, [{ to: X, data: "0x", value: 5n }])],
      },
      // The rest is below the Safe's nonce, so it stops here.
      [page2]: {
        next: "https://api.safe.global/queue/api/v1/page3",
        results: [serviceTx(39, [update(1), { to: Y, data: "0x01" }]), serviceTx(38, [update(1)]), broken],
      },
    };
    const sent = service(url => pages[url] ?? pages.first);
    const queue = await readSafeQueue(safeProvider(), SERVICE, SAFE);

    expect(sent.map(r => r.url)).toEqual([
      `${HISTORY}?nonce=${SAFE_NONCE - 1n}&ordering=nonce&limit=100`,
      // Not `/multisig-transactions/queue`, which drops an execution before the Transaction Service lists it.
      `${QUEUED}&executed=false&nonceOrder=desc`,
      page2,
    ]);
    expect(new Set(sent.map(r => r.headers.Authorization))).toEqual(new Set(["Bearer key"]));
    expect(queue).toMatchObject({
      onchainNonce: SAFE_NONCE,
      nextNonce: 42n,
      contestedNonces: [41n],
      missingNonces: [40n],
    });
    expect(queue.proposals.map(p => [p.nonce, p.calls])).toEqual([
      [39n, [update(1), { to: Y, data: "0x01", value: 0n }]],
      [41n, [{ to: X, data: "0x", value: 5n }]],
      [41n, [update(2)]],
    ]);
  });

  it("refuses a next page on another origin, which would carry the API key off the service", async () => {
    service(url =>
      url.includes("executed=false")
        ? { next: "http://api.safe.global/queue/page2", results: [] }
        : { next: null, results: [] },
    );
    await expect(readSafeQueue(safeProvider(), SERVICE, SAFE)).rejects.toThrow(
      "links its next page to another origin: http://api.safe.global/queue/page2",
    );
  });

  it("proposes at the on-chain nonce when nothing is queued", async () => {
    service(() => ({ next: null, results: [] }));
    expect((await readSafeQueue(safeProvider(), SERVICE, SAFE)).nextNonce).toBe(SAFE_NONCE);
  });

  it("waits for the service to index the Safe's latest execution, which would otherwise look fresh", async () => {
    // Just executed on chain: the nonce moved past the proposal, which the service still lists as pending.
    const sent = service(() => ({ next: null, results: [] }), 200, { lagging: true });
    await expect(readSafeQueue(safeProvider(), SERVICE, SAFE)).rejects.toThrow(
      `has not indexed nonce ${SAFE_NONCE - 1n} of Safe ${SAFE} yet`,
    );
    expect(sent).toHaveLength(1);
    // A Safe that never executed anything has nothing to wait for.
    const fresh = service(() => ({ next: null, results: [] }), 200, { lagging: true });
    const queue = await readSafeQueue(safeProvider({ nonce: 0n }), SERVICE, SAFE);
    expect(queue.nextNonce).toBe(0n);
    expect(fresh.map(r => r.url).join()).not.toContain("?nonce=");
  });

  it("waits for the Transaction Service to index an execution of a proposal only the Queue Service has", async () => {
    const answer = (results: unknown[]) => {
      const sent: string[] = [];
      vi.stubGlobal("fetch", (url: string) => {
        sent.push(url);
        const body = { next: null, results: url.endsWith(`&nonce=${SAFE_NONCE - 1n}`) ? results : [] };
        return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify(body)) });
      });
      return sent;
    };
    // Even if the Queue Service already has it as executed: executions are read from the other one.
    for (const txHash of [null, `0x${"1".repeat(64)}`]) {
      const sent = answer([{ ...serviceTx(38, [update(1)]), txHash }]);
      await expect(readSafeQueue(safeProvider(), SERVICE, SAFE)).rejects.toThrow(`has not indexed nonce 38`);
      expect(sent[1]).toBe(`${QUEUED}&nonce=38`);
    }
    // Neither service recorded that nonce, so waiting would never end.
    answer([]);
    expect((await readSafeQueue(safeProvider(), SERVICE, SAFE)).nextNonce).toBe(SAFE_NONCE);
  });

  it("reads a null recipient as the zero address", async () => {
    const tx = { ...serviceTx(39, [{ to: X, data: "0x", value: 1n }]), to: null };
    service(() => ({ next: null, results: [tx] }));
    const { proposals } = await readSafeQueue(safeProvider(), SERVICE, SAFE);
    expect(proposals[0]?.calls).toEqual([{ to: zeroAddress, data: "0x", value: 1n }]);
  });
});

describe("safeBatchStatus", () => {
  const STAGED_AT = Date.UTC(2026, 9, 1, 15, 30);
  const batchOf = (...calls: SafeCall[]) =>
    createSafeBatch({ chainId: 1, safe: SAFE, calls, name: "Deploy", createdAt: STAGED_AT });
  const status = async (pending: unknown[], executed: unknown[], ...calls: SafeCall[]) => {
    const sent = service(url => ({ next: null, results: url.includes("executed=true") ? executed : pending }));
    return { result: await safeBatchStatus(safeProvider(), SERVICE, batchOf(...calls)), sent };
  };

  it("is fresh when nothing pending or executed shares its calls, and reads executions since staging", async () => {
    const { result, sent } = await status([], [], update(1));
    expect(result).toEqual({
      status: "fresh",
      contested: false,
      overlapping: [],
      touched: [],
      nextNonce: SAFE_NONCE,
      missingNonces: [],
    });
    // Ten minutes before staging, in case the staging machine's clock runs ahead.
    expect(sent.map(r => r.url).join()).toContain(
      `${HISTORY}?executed=true&execution_date__gte=2026-10-01T15:20:00.000Z`,
    );
  });

  it("is pending when one proposal makes exactly its calls, and flags a contested nonce", async () => {
    const mine = serviceTx(40, [update(1), update(2)]);
    expect((await status([mine], [], update(1), update(2))).result).toMatchObject({
      status: "pending",
      match: { nonce: 40n },
      contested: false,
    });
    const rival = serviceTx(40, [update(9)]);
    expect((await status([mine, rival], [], update(1), update(2))).result).toMatchObject({ contested: true });
  });

  it("is executed when an execution since staging made exactly its calls, ignoring failed ones", async () => {
    const done = serviceTx(38, [update(1)], { executed: true });
    expect((await status([], [done], update(1))).result).toMatchObject({ status: "executed", match: { nonce: 38n } });
    const failed = serviceTx(38, [update(1)], { executed: true, successful: false });
    expect((await status([], [failed], update(1))).result.status).toBe("fresh");
  });

  it("is partial when proposals share some calls but none makes exactly them", async () => {
    const overlap = serviceTx(40, [update(1)]);
    expect((await status([overlap], [], update(1), update(2))).result).toMatchObject({
      status: "partial",
      overlapping: [{ nonce: 40n }],
    });
    // Same calls in another order is a different transaction.
    const reordered = serviceTx(40, [update(2), update(1)]);
    expect((await status([reordered], [], update(1), update(2))).result.status).toBe("partial");
  });

  it("only lets a proposal that runs the same way stand in for the batch", async () => {
    // Same calls, but as a delegatecall, through a MultiSend that isn't Safe's, or paying a gas refund.
    for (const lookalike of [
      serviceTx(40, [update(1)], { operation: 1 }),
      serviceTx(40, [update(1), update(2)], { to: Y }),
      serviceTx(40, [update(1)], { gasPrice: "1" }),
    ]) {
      const calls = lookalike.operation === 1 && lookalike.to === Y ? [update(1), update(2)] : [update(1)];
      expect((await status([lookalike], [], ...calls)).result.status).toBe("partial");
    }
  });

  it("reports executions that changed its contracts without sharing its calls", async () => {
    const other = serviceTx(38, [update(7)], { executed: true });
    const unrelated = serviceTx(37, [{ to: Y, data: "0x01" }], { executed: true });
    const { result } = await status([], [other, unrelated], update(1));
    expect(result).toMatchObject({ status: "fresh", touched: [{ nonce: 38n }] });
    expect(result.touched).toHaveLength(1);
  });
});

describe("proposeSafeBatch", () => {
  const batch = createSafeBatch({ chainId: 1, safe: SAFE, calls: [update(1)], name: "Deploy", createdAt: 1 });

  it("notes the batch's description, or else its name, for signers", async () => {
    const sent = service(() => ({ next: null, results: [] }));
    await proposeSafeBatch(safeProvider(), SERVICE, signer, batch);
    const described = createSafeBatch({ chainId: 1, safe: SAFE, calls: [update(2)], name: "N", description: "D" });
    await proposeSafeBatch(safeProvider(), SERVICE, signer, described, { origin: "app" });
    const posted = sent.filter(r => r.method === "POST").map(r => [r.body?.originName, r.body?.notes]);
    expect(posted).toEqual([
      ["safe-ops", "Deploy"],
      ["app", "D"],
    ]);
  });

  it("proposes a fresh batch exactly as written, after the pending proposals", async () => {
    const sent = service(url => ({
      next: null,
      results: url.includes("executed=false") ? [serviceTx(40, [update(5)])] : [],
    }));
    const result = await proposeSafeBatch(safeProvider(), SERVICE, signer, batch);
    expect(result).toMatchObject({ status: "fresh", proposal: { nonce: 41n, proposer: signer.address } });
    const post = sent.find(r => r.method === "POST");
    expect(post?.body).toMatchObject({ to: X, data: update(1).data, value: "0", operation: 0, nonce: "41" });
  });

  it("returns the status without proposing when the batch is not fresh", async () => {
    const sent = service(url => ({
      next: null,
      results: url.includes("executed=false") ? [serviceTx(40, [update(1)])] : [],
    }));
    const result = await proposeSafeBatch(safeProvider(), SERVICE, signer, batch);
    expect(result).toMatchObject({ status: "pending", match: { nonce: 40n } });
    expect(result.proposal).toBeUndefined();
    expect(sent.filter(r => r.method === "POST")).toEqual([]);
  });

  it("refuses an edited batch, one for another chain, and calldata to an address without code", async () => {
    const sent = service(() => ({ next: null, results: [] }));
    const edited = { ...batch, transactions: [{ ...batch.transactions[0], to: Y, value: "0" }] };
    await expect(proposeSafeBatch(safeProvider(), SERVICE, signer, edited)).rejects.toThrow(/invalid checksum/);
    const hemi = createSafeBatch({ chainId: 43111, safe: SAFE, calls: [update(1)], name: "Deploy" });
    await expect(proposeSafeBatch(safeProvider(), SERVICE, signer, hemi)).rejects.toThrow(/for chain 43111/);
    await expect(proposeSafeBatch(safeProvider({ codeless: [X] }), SERVICE, signer, batch)).rejects.toThrow(
      /has no code/,
    );
    expect(sent.filter(r => r.method === "POST")).toEqual([]);
  });
});

describe("isProposer", () => {
  const OWNER: Address = "0x9520b477Aa81180E6DdC006Fc09Fb6d3eb4e807A";
  const safe = { address: SAFE, owners: [OWNER] } as const;
  // Given what readSafe returned, it never reads the chain again.
  const noNode: Eip1193Provider = { request: () => Promise.reject(new Error("unexpected node request")) };
  const delegate = (d: { safe?: string | null; delegator?: string; chainId?: string | null }) => ({
    safe: SAFE,
    delegator: OWNER,
    chainId: "1",
    ...d,
  });

  it("accepts a delegate for this Safe or for all of its delegator's Safes, and nothing else", async () => {
    service(() => ({ next: null, results: [delegate({ safe: Y })] }));
    expect(await isProposer(noNode, SERVICE, safe, X)).toBe(false);
    service(() => ({ next: null, results: [delegate({ safe: Y }), delegate({ safe: SAFE.toLowerCase() })] }));
    expect(await isProposer(noNode, SERVICE, safe, X)).toBe(true);
    const sent = service(() => ({ next: null, results: [delegate({ safe: null })] }));
    expect(await isProposer(noNode, SERVICE, safe, X)).toBe(true);
    expect(sent[0]?.url).toBe(`${QUEUE}/delegates?delegate=${X}&limit=100`);
  });

  it("ignores delegations the service would refuse: by a former owner, or for another chain", async () => {
    service(() => ({ next: null, results: [delegate({ delegator: Y })] }));
    expect(await isProposer(noNode, SERVICE, safe, X)).toBe(false);
    service(() => ({ next: null, results: [delegate({ chainId: "43111" })] }));
    expect(await isProposer(noNode, SERVICE, safe, X)).toBe(false);
    // Null is every chain.
    service(() => ({ next: null, results: [delegate({ chainId: null })] }));
    expect(await isProposer(noNode, SERVICE, safe, X)).toBe(true);
  });

  it("reads every page of delegations", async () => {
    const sent = service(url =>
      url.includes("page2")
        ? { next: null, results: [delegate({})] }
        : { next: `${QUEUE}/page2`, results: [delegate({ safe: Y })] },
    );
    expect(await isProposer(noNode, SERVICE, safe, X)).toBe(true);
    expect(sent).toHaveLength(2);
  });
});

describe("isProposer by address", () => {
  it("reads the Safe's owners from the chain, and refuses an address that is not a Safe", async () => {
    // The mock Safe is owned by OWNER, who delegated to X.
    const OWNER = "0x9520b477Aa81180E6DdC006Fc09Fb6d3eb4e807A";
    service(() => ({ next: null, results: [{ safe: SAFE, delegator: OWNER, chainId: null }] }));
    expect(await isProposer(safeProvider(), SERVICE, SAFE, X)).toBe(true);
    await expect(isProposer(safeProvider({ slot0: X }), SERVICE, SAFE, X)).rejects.toThrow(`${SAFE} is not a Safe`);
  });
});

describe("proposeCalls", () => {
  const hashFor = (to: Address, value: bigint, data: Hex, operation: number, nonce: bigint): Hash =>
    // The mock Safe hashes the getTransactionHash calldata.
    keccak256(
      encodeFunctionData({
        abi: safeAbi,
        functionName: "getTransactionHash",
        args: [to, value, data, operation, 0n, 0n, 0n, zeroAddress, zeroAddress, nonce],
      }),
    );

  it("posts the Safe transaction at the given nonce, signed by the proposer with eth_sign", async () => {
    const sent = service(() => ({}));
    const proposal = await proposeCalls(safeProvider(), SERVICE, signer, SAFE, [update(1)], {
      nonce: 42n,
      origin: "deploy",
    });

    const safeTxHash = hashFor(X, 0n, update(1).data, 0, 42n);
    expect(proposal).toEqual({ safe: SAFE, safeTxHash, nonce: 42n, proposer: signer.address });
    const [post] = sent;
    expect(post?.method).toBe("POST");
    expect(post?.url).toBe(`${QUEUE}/multisig-transactions`);
    const { signatures, ...body } = post?.body ?? {};
    // The service drops fields it doesn't know without an error, so the body must have exactly these.
    expect(body).toEqual({
      chainId: 1,
      safe: SAFE,
      to: X,
      value: "0",
      data: update(1).data,
      operation: 0,
      safeTxGas: "0",
      baseGas: "0",
      gasPrice: "0",
      gasToken: zeroAddress,
      refundReceiver: zeroAddress,
      nonce: "42",
      originName: "deploy",
    });

    expect(signatures).toHaveLength(1);
    const [signature] = signatures as [Hex];
    const v = hexToNumber(sliceHex(signature, 64));
    expect([31, 32]).toContain(v);
    const plain = concatHex([sliceHex(signature, 0, 64), numberToHex(v - 4)]);
    expect(await recoverMessageAddress({ message: { raw: safeTxHash }, signature: plain })).toBe(signer.address);
  });

  it("takes any signer with an address and signMessage, and refuses one whose signature is from another key", async () => {
    const sent = service(() => ({}));
    // e.g. an ethers wallet wrapped by hand, with a lowercase address.
    const plain = { address: signer.address.toLowerCase(), signMessage: signer.signMessage.bind(signer) };
    const proposal = await proposeCalls(safeProvider(), SERVICE, plain, SAFE, [update(1)], { nonce: 1n });
    expect(proposal.proposer).toBe(signer.address);

    // A signer returning v as 0/1 (e.g. a KMS) still yields a Safe eth_sign signature, v 31/32.
    const yParity = {
      address: signer.address,
      signMessage: async (args: { message: { raw: Hash } }) => {
        const sig = await signer.signMessage(args);
        return concatHex([sliceHex(sig, 0, 64), numberToHex(hexToNumber(sliceHex(sig, 64)) - 27)]);
      },
    };
    await proposeCalls(safeProvider(), SERVICE, yParity, SAFE, [update(1)], { nonce: 1n });
    expect([31, 32]).toContain(hexToNumber(sliceHex((sent[1]?.body?.signatures as [Hex])[0], 64)));

    const other = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
    const impostor = { address: signer.address, signMessage: other.signMessage.bind(other) };
    await expect(proposeCalls(safeProvider(), SERVICE, impostor, SAFE, [update(1)], { nonce: 1n })).rejects.toThrow(
      /does not recover to its address/,
    );
    expect(sent).toHaveLength(2);
  });

  it("cuts the origin and note to the service's limits, between characters", async () => {
    const sent = service(() => ({}));
    // Half an emoji is not valid text.
    for (const n of [0, 1]) {
      await proposeCalls(safeProvider(), SERVICE, signer, SAFE, [update(1)], {
        nonce: 1n,
        origin: "😀".repeat(100 + n),
        note: "😀".repeat(200 + n),
      });
    }
    expect(sent.map(r => [r.body?.originName, r.body?.notes])).toEqual([
      ["😀".repeat(100), "😀".repeat(200)],
      [`${"😀".repeat(99)}…`, `${"😀".repeat(199)}…`],
    ]);
  });

  it("refuses Safes before 1.3.0, where a failing call still uses up the nonce", async () => {
    const sent = service(() => ({}));
    for (const version of ["1.1.1", "1.2.0", "1.0.0"]) {
      await expect(
        proposeCalls(safeProvider({ version }), SERVICE, signer, SAFE, [update(1)], { nonce: 1n }),
      ).rejects.toThrow(`is ${version}; proposing needs 1.3.0 or later`);
    }
    expect(sent).toEqual([]);
  });

  it("refuses a local node, whose state would be proposed to the real queue", async () => {
    const sent = service(() => ({}));
    const provider = safeProvider({ clientVersion: "anvil/v1.8.3" });
    await expect(proposeCalls(provider, SERVICE, signer, SAFE, [update(1)], { nonce: 1n })).rejects.toThrow(
      /Refusing to propose/,
    );
    expect(sent).toEqual([]);
  });

  it("refuses a service for another chain", async () => {
    service(() => ({}));
    const provider = safeProvider({ chainId: 43111 });
    await expect(proposeCalls(provider, SERVICE, signer, SAFE, [update(1)], { nonce: 1n })).rejects.toThrow(
      /chain 43111, service on 1/,
    );
  });

  it("names the request and says a proposal may have landed when the service doesn't answer", async () => {
    vi.stubGlobal("fetch", () =>
      Promise.reject(new DOMException("The operation was aborted due to timeout", "TimeoutError")),
    );
    await expect(proposeCalls(safeProvider(), SERVICE, signer, SAFE, [update(1)], { nonce: 1n })).rejects.toThrow(
      /POST https:\/\/api\.safe\.global\/queue\/.* failed: .*timeout; it may still have landed/,
    );
    // The timeout can also fire after the headers, while the body is read.
    const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    vi.stubGlobal("fetch", () => Promise.resolve({ ok: true, status: 201, text: () => Promise.reject(timeout) }));
    await expect(proposeCalls(safeProvider(), SERVICE, signer, SAFE, [update(1)], { nonce: 1n })).rejects.toThrow(
      /POST .* failed: .*timeout; it may still have landed/,
    );
  });

  it("says a proposal may have landed on a gateway error, but not when the service refused it", async () => {
    service(() => ({}), 502);
    await expect(proposeCalls(safeProvider(), SERVICE, signer, SAFE, [update(1)], { nonce: 1n })).rejects.toThrow(
      /POST .* answered 502.*may still have landed/,
    );
    service(() => ({}), 422);
    const refused = proposeCalls(safeProvider(), SERVICE, signer, SAFE, [update(1)], { nonce: 1n });
    await expect(refused).rejects.toThrow(/answered 422/);
    await expect(refused).rejects.not.toThrow(/may still have landed/);
  });

  it("surfaces the service's reason when it rejects the proposal", async () => {
    service(() => ({ nonFieldErrors: ["Sender is not an owner or delegate"] }), 422);
    await expect(proposeCalls(safeProvider(), SERVICE, signer, SAFE, [update(1)], { nonce: 1n })).rejects.toThrow(
      /422.*not an owner or delegate/,
    );
  });
});
