/**
 * The buyer-approval return classifier (#68).
 *
 * PayPal Emulator hands PayPal its own /approve route as the return_url/cancel_url. A
 * real sandbox/live buyer lands back with PayPal's query (subscription_id +
 * ba_token, or token + PayerID); an offline emulator visit carries only a
 * token naming a deterministic emulator id. classifyApprovalReturn maps the
 * query alone to which flow owns the visit — no I/O, no PayPal call — so the
 * page can fetch a real resource without ever mistaking an emulator id for one.
 */
import { describe, expect, it } from "vitest";
import { SAMPLE_SUBSCRIBERS, SAMPLE_TRANSACTIONS } from "@/lib/sample-ids";
import { classifyApprovalReturn } from "@/lib/approval-return";

describe("classifyApprovalReturn", () => {
  it("reads a real subscription approval from subscription_id + ba_token", () => {
    expect(
      classifyApprovalReturn({
        subscription_id: SAMPLE_SUBSCRIBERS.chen,
        ba_token: "BA-1234",
        token: "EC-9876",
      }),
    ).toEqual({
      kind: "real-subscription",
      id: SAMPLE_SUBSCRIBERS.chen,
      cancelled: false,
    });
  });

  it("reads a cancelled subscription return (cancelled=1 + subscription_id)", () => {
    expect(
      classifyApprovalReturn({
        cancelled: "1",
        subscription_id: SAMPLE_SUBSCRIBERS.chen,
        ba_token: "BA-1234",
      }),
    ).toEqual({
      kind: "real-subscription",
      id: SAMPLE_SUBSCRIBERS.chen,
      cancelled: true,
    });
  });

  it("reads a real order approval from token + PayerID", () => {
    expect(
      classifyApprovalReturn({
        token: SAMPLE_TRANSACTIONS.referencedOrder,
        PayerID: "QYR59",
      }),
    ).toEqual({
      kind: "real-order",
      id: SAMPLE_TRANSACTIONS.referencedOrder,
      cancelled: false,
    });
  });

  it("reads a cancelled order return (cancelled=1 + token, no PayerID)", () => {
    // PayPal omits PayerID on a cancel, so cancelled=1 is what marks the order.
    expect(
      classifyApprovalReturn({
        cancelled: "1",
        token: SAMPLE_TRANSACTIONS.referencedOrder,
      }),
    ).toEqual({
      kind: "real-order",
      id: SAMPLE_TRANSACTIONS.referencedOrder,
      cancelled: true,
    });
  });

  it("leaves a plain emulator token (order or subscription) on the emulator path", () => {
    // The offline flow: a single token naming a deterministic emulator id, no
    // real-PayPal params.
    expect(classifyApprovalReturn({ token: "ORD-ABC123" })).toEqual({
      kind: "emulator",
    });
    expect(classifyApprovalReturn({ token: "I-8D3K2P0Q7RTS" })).toEqual({
      kind: "emulator",
    });
    expect(classifyApprovalReturn({})).toEqual({ kind: "emulator" });
  });

  it("does not mistake a deterministic emulator id for a real return", () => {
    // An ORD- order id arriving with PayerID (a pasted/replayed offline link)
    // stays on the emulator path — the emulator answers it.
    expect(
      classifyApprovalReturn({ token: "ORD-ABC123", PayerID: "MOCKPAYER123" }),
    ).toEqual({ kind: "emulator" });
    // A journey subscription id carries an I-JRNY prefix the guard recognises.
    expect(
      classifyApprovalReturn({ subscription_id: "I-JRNYAB12", ba_token: "BA" }),
    ).toEqual({ kind: "emulator" });
  });

  it("falls back to the cancelled card when PayPal strips the ids on cancel", () => {
    expect(classifyApprovalReturn({ cancelled: "1" })).toEqual({
      kind: "real-cancelled",
    });
    // An emulator id on a cancel is still not a real resource to fetch, but the
    // cancelled landing is real — show the cancelled card, not the order fetch.
    expect(
      classifyApprovalReturn({ cancelled: "1", token: "ORD-ABC123" }),
    ).toEqual({ kind: "real-cancelled" });
  });

  it("prefers the subscription signal when both ids appear", () => {
    // A subscription return carries token (the EC token) alongside
    // subscription_id; subscription_id wins and token is not read as an order.
    expect(
      classifyApprovalReturn({
        subscription_id: "I-REALSUB0001",
        ba_token: "BA-1",
        token: "EC-1",
        PayerID: "P1",
      }),
    ).toEqual({
      kind: "real-subscription",
      id: "I-REALSUB0001",
      cancelled: false,
    });
  });
});
