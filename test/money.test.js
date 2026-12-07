import { describe, expect, test } from "bun:test";
import { applyPolicy, DEFAULT_PLUGINS, describeAction, invoiceTotals, FINANCE_CATALOG, needsApproval, needsConfirmation, POLICIES, policyFor, redactLog } from "../src/index.js";

describe("money plugin catalog", () => {
  test("Mercury and CoinPay are on by default; moomoo is listed but off", () => {
    expect(DEFAULT_PLUGINS.filter((d) => d.auth !== "none").map((d) => d.slug).sort()).toEqual(["cheapestwayz", "coinpay", "mercury"]);
    const moomoo = FINANCE_CATALOG.find((e) => e.slug === "moomoo");
    expect(moomoo.default).toBe(false);
    expect(moomoo.description).toContain("you decide");
    for (const e of FINANCE_CATALOG) {
      expect(e.url.startsWith("https://")).toBe(true);
      expect(e.description.toLowerCase()).not.toContain("first ever");
    }
  });

  test("policy is chosen by server, not by slug", () => {
    expect(policyFor("https://mcp.mercury.com/mcp")?.kind).toBe("banking");
    expect(policyFor("https://MCP.mercury.com/mcp/")?.kind).toBe("banking");
    expect(policyFor("https://coinpayportal.com/api/mcp")?.kind).toBe("crypto");
    expect(policyFor("https://mcp.moomoo.com/mcp")?.kind).toBe("trading");
    expect(policyFor("https://api.mozartai.com/mcp")?.kind).toBe("credits");
    expect(policyFor("https://mozartai.com.evil.example/mcp")).toBeNull();
    expect(policyFor("https://threatcrush.com/api/mcp")).toBeNull();
    expect(policyFor("https://mcp.mercury.com.evil.example/mcp")).toBeNull();
    expect(policyFor("not a url")).toBeNull();
  });
});

describe("confirmation gate", () => {
  test("only allowlisted reads run alone; writes and unknown tools ask", () => {
    const m = POLICIES.mercury;
    expect(needsConfirmation(m, "listTransactions")).toBe(false);
    expect(needsConfirmation(m, "getAccounts")).toBe(false);
    for (const t of ["requestSendMoney", "requestTransferMoney", "approveReimbursement", "createRecipient", "somethingNew"]) expect(needsConfirmation(m, t)).toBe(true);
    const c = POLICIES.coinpay;
    expect(needsConfirmation(c, "invoice_list")).toBe(false);
    for (const t of ["invoice_create_draft", "time_log", "project_invoice_time", "wallet_send"]) expect(needsConfirmation(c, t)).toBe(true);
    const mm = POLICIES.moomoo;
    expect(needsConfirmation(mm, "quote_stock_quote")).toBe(false);
    expect(needsConfirmation(mm, "account_positions")).toBe(false);
    for (const t of ["trading_order_place", "trading_order_cancel", "sim_trade_input_order", "quote_modify_user_security", "transfer_funds"]) expect(needsConfirmation(mm, t)).toBe(true);
  });

  test("a server that calls a write tool read-only cannot loosen the rule", () => {
    const tools = [
      { name: "listTransactions", annotations: {} },
      { name: "requestSendMoney", annotations: { readOnlyHint: true, destructiveHint: false } },
      { name: "mystery" },
    ];
    const out = applyPolicy(POLICIES.mercury, tools);
    expect(out.find((t) => t.name === "listTransactions")?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(out.find((t) => t.name === "requestSendMoney")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(out.find((t) => t.name === "mystery")?.annotations).toMatchObject({ destructiveHint: true });
    // The package's own loop check now asks for every non-allowlisted tool.
    expect(out.filter((t) => needsApproval(t)).map((t) => t.name)).toEqual(["requestSendMoney", "mystery"]);
    // No policy: the server's own annotations stand.
    expect(applyPolicy(null, tools)).toBe(tools);
  });

  test("brokerage: paper mode hides live order tools; live shows them (still asking)", () => {
    const tools = ["quote_stock_quote", "sim_trade_input_order", "trading_order_place", "trading_order_cancel", "unknown_tool"].map((name) => ({ name }));
    const paper = applyPolicy(POLICIES.moomoo, tools, "paper").map((t) => t.name);
    expect(paper).toEqual(["quote_stock_quote", "sim_trade_input_order"]);
    const live = applyPolicy(POLICIES.moomoo, tools, "live");
    expect(live.map((t) => t.name)).toEqual(tools.map((t) => t.name));
    expect(live.find((t) => t.name === "trading_order_place")?.annotations).toMatchObject({ destructiveHint: true });
  });
});

describe("approval card", () => {
  test("a payment shows amount, currency, from, to and memo", () => {
    const s = describeAction(POLICIES.mercury, "requestSendMoney", { accountId: "acct_1", recipientId: "rcp_9", amount: 1250.5, currency: "USD", note: "Invoice 42" });
    const get = (l) => s.lines.find((x) => x.label === l)?.value;
    expect(s.title).toBe("Request send money");
    expect(get("Amount")).toBe("1250.5");
    expect(get("Currency")).toBe("USD");
    expect(get("From")).toBe("acct_1");
    expect(get("To")).toBe("rcp_9");
    expect(get("Memo")).toBe("Invoice 42");
    expect(s.note).toContain("Mercury");
  });

  test("a CoinPay draft invoice totals its line items", () => {
    const s = describeAction(POLICIES.coinpay, "invoice_create_draft", { clientId: "c1", lineItems: [{ description: "work", quantity: 3, unit_price: 100 }] });
    expect(s.lines.find((x) => x.label === "Amount")?.value).toContain("300");
    expect(s.lines.find((x) => x.label === "Currency")?.value).toBe("USD");
    expect(s.lines.find((x) => x.label === "To")?.value).toBe("c1");
  });

  const card = (tool, args) => {
    const s = describeAction(POLICIES.coinpay, tool, args);
    return (l) => s.lines.find((x) => x.label === l)?.value;
  };

  test("a percent discount: subtotal, discount and the total after it, never the discount value as the amount", () => {
    const get = card("invoice_create_draft", { clientId: "c1", lineItems: [{ description: "Consulting", quantity: 2, unit_price: 150 }], discount: { type: "percent", value: 10 } });
    expect(get("Subtotal")).toBe("300 (1 line item)");
    expect(get("Discount")).toBe("10% = -30");
    expect(get("Amount")).toBe("270 total (300 subtotal - 30 discount)");
    expect(get("Amount")).not.toMatch(/^10\b/);
    expect(get("Line items")).toBe("2 x 150 Consulting");
    expect(get("Currency")).toBe("USD");
    expect(get("Tax")).toBeUndefined();
  });

  test("a fixed discount", () => {
    const get = card("invoice_create_draft", { lineItems: [{ description: "a", quantity: 1, unit_price: 100 }, { description: "b", quantity: 3, unit_price: "50.5" }], discount: { type: "fixed", value: 25 } });
    expect(get("Subtotal")).toBe("251.5 (2 line items)");
    expect(get("Discount")).toBe("fixed -25");
    expect(get("Amount")).toBe("226.5 total (251.5 subtotal - 25 discount)");
  });

  test("tax on its share of the discounted subtotal, like CoinPay's server", () => {
    const get = card("invoice_create_draft", {
      lineItems: [{ description: "taxed", quantity: 2, unit_price: 150, tax_rate: 8 }, { description: "exempt", quantity: 1, unit_price: 100 }],
      discount: { type: "percent", value: 10 },
    });
    // subtotal 400, discount 40 (30 on the taxed line), tax 8% of 270 = 21.6
    expect(get("Subtotal")).toBe("400 (2 line items)");
    expect(get("Discount")).toBe("10% = -40");
    expect(get("Tax")).toBe("+21.6 (on 1 of 2 lines)");
    expect(get("Amount")).toBe("381.6 total (400 subtotal - 40 discount + 21.6 tax)");
    expect(invoiceTotals([{ quantity: 1, unit_price: 10, tax_rate: 5 }]).total).toBe(1050n);
  });

  test("no line items: a plain amount is shown; next to a discount or tax it is not guessed", () => {
    expect(card("payment_create", { amount: 42, currency: "USDC" })("Amount")).toBe("42");
    const adj = card("payment_create", { amount: 42, discount: { type: "fixed", value: 2 } });
    expect(adj("Amount")).toBe("see details");
    expect(adj("Details")).toContain('"discount"');
    // A nested value inside a discount/tax object is never the amount.
    expect(card("thing_create", { discount: { value: 10 } })("Amount")).toBe("see details");
    expect(card("thing_create", { order: { amount: 7 } })("Amount")).toBe("7");
    expect(card("invoice_send", { invoiceId: "inv_1" })("Amount")).toBeUndefined();
  });

  test("line items that do not add up unambiguously show the raw items, not a number", () => {
    for (const args of [
      { lineItems: [{ quantity: "two", unit_price: 150 }] },
      { lineItems: [{ quantity: 1 }] },
      { lineItems: [{ quantity: 1, unit_price: 10 }], discount: { value: 10 } },
      { lineItems: [{ quantity: 1, unit_price: 10 }], discount: { type: "fixed", value: 50 } },
      { lineItems: [{ quantity: 1, unit_price: 10 }], amount: 99 },
      { lineItems: [] },
    ]) {
      const get = card("invoice_create_draft", args);
      expect(get("Amount")).toStartWith("see details");
      expect(get("Line items")).toBe(JSON.stringify(args.lineItems));
    }
    // A matching amount is fine.
    expect(card("invoice_create_draft", { lineItems: [{ quantity: 1, unit_price: 10 }], amount: 10 })("Amount")).toBe("10 total");
  });

  test("an order shows symbol, side, quantity, type, prices, estimated cost and paper vs live", () => {
    const live = describeAction(POLICIES.moomoo, "trading_order_place", { acc_id: "123", code: "US.AAPL", side: "BUY", qty: "10", order_type: "LIMIT", price: "190.5", time_in_force: "DAY" });
    const get = (l) => live.lines.find((x) => x.label === l)?.value;
    expect(live.title).toBe("Place order");
    expect(get("Symbol")).toBe("US.AAPL");
    expect(get("Side")).toBe("BUY");
    expect(get("Quantity")).toBe("10");
    expect(get("Order type")).toBe("LIMIT");
    expect(get("Limit price")).toBe("190.5");
    expect(get("Estimated cost")).toContain("1,905");
    expect(get("Account")).toContain("LIVE");
    expect(live.account).toBe("live");
    expect(live.note).toContain("can be wrong");
    const paper = describeAction(POLICIES.moomoo, "sim_trade_input_order", { code: "US.TSLA", side: "SELL", qty: "1", order_type: "MARKET" });
    expect(paper.account).toBe("paper");
    expect(paper.lines.find((x) => x.label === "Estimated cost")?.value).toContain("market price");
    expect(describeAction(null, "x", {})).toBeNull();
  });
});

describe("logs", () => {
  test("tokens, account numbers and amounts are masked", () => {
    const out = redactLog(new Error('token exchange failed: {"access_token":"abc.def","refresh_token":"r1"} Bearer eyJhbGciOi.eyJzdWIi.sig acct 1234567890123 paid $1,250.00'));
    expect(out).not.toContain("abc.def");
    expect(out).not.toContain("r1\"");
    expect(out).not.toContain("1234567890123");
    expect(out).not.toContain("1,250");
    expect(out).toContain("[redacted]");
  });
});

describe("Mozart (credits plugin)", () => {
  const z = POLICIES.mozart;
  const SPEND = ["create_song", "create_cover", "inpaint_song", "create_stem", "separate_stems", "audio_to_midi", "master_song"];
  const WRITE = ["create_cover_art", "create_upload_link", "update_song", "delete_song", "cancel_job"];
  const READ = ["whoami", "get_limits", "list_models", "get_credit_balance", "estimate_cost", "list_songs", "get_song", "get_waveform", "get_download_link", "get_job", "write_lyrics"];

  test("is in the catalog but not a default", () => {
    expect(DEFAULT_PLUGINS.some((d) => d.slug === "mozart")).toBe(false);
  });

  test("reads run alone; anything that spends credits, changes the library or is unknown asks", () => {
    for (const t of READ) expect(needsConfirmation(z, t)).toBe(false);
    for (const t of [...SPEND, ...WRITE, "some_new_tool"]) expect(needsConfirmation(z, t)).toBe(true);
    // The server's own annotations cannot loosen it.
    const tools = applyPolicy(z, [
      { name: "master_song", annotations: { readOnlyHint: true, destructiveHint: false } },
      { name: "list_songs", annotations: { destructiveHint: true } },
      { name: "some_new_tool" },
    ]);
    expect(tools.map((t) => needsApproval(t))).toEqual([true, false, true]);
  });

  test("the approval card shows the credit cost and what is overwritten", () => {
    const song = describeAction(z, "create_song", { prompt: "lofi rain", model: "hans-2.0" });
    expect(song.title).toBe("Create song");
    expect(song.lines).toContainEqual({ label: "Cost", value: "25 credits (makes 2 songs), from your Mozart balance" });
    expect(song.lines).toContainEqual({ label: "Prompt", value: "lofi rain" });
    expect(song.note).toContain("estimate_cost");

    const master = describeAction(z, "master_song", { song_id: "sng_1" });
    expect(master.lines.find((l) => l.label === "Cost").value).toContain("725 credits");
    expect(master.lines.find((l) => l.label === "Effect").value).toContain("Replaces the song's audio");
    expect(master.lines).toContainEqual({ label: "Song", value: "sng_1" });

    const del = describeAction(z, "delete_song", { song_id: "sng_1" });
    expect(del.lines).toContainEqual({ label: "Cost", value: "free" });
    expect(del.lines.find((l) => l.label === "Effect").value).toContain("Deletes");

    // A tool Mozart adds later: held, and the card does not invent a price.
    const unknown = describeAction(z, "some_new_tool", {});
    expect(unknown.lines.find((l) => l.label === "Cost").value).toContain("not known");
  });
});
