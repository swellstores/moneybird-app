import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { createMockRequest } from "../helpers/mock-request";
import {
  ACCOUNT_ID,
  ADMIN,
  ADMIN_URL,
  CONTACT_ID,
  STORE_URL,
  INVOICE_ID,
  ORDER_ID,
  PAYMENT_ID,
  REFUND_ID,
  bodyOf,
  callKeys,
  fail,
  makeInvoice,
  makeOrder,
  makeSwell,
  mockMoneybird,
  ok,
  rawSettings,
  savedOn,
} from "../helpers/moneybird-fixtures";
import orderEvents, { config as orderConfig } from "../../functions/order-events";
import refundEvents, { config as refundConfig } from "../../functions/refund-events";
import paymentEvents, { config as paymentConfig } from "../../functions/payment-events";
import shipmentEvents, { config as shipmentConfig } from "../../functions/shipment-events";
import accountEvents, { config as accountConfig, isContactChange } from "../../functions/account-events";
import testConnection, { config as testConfig } from "../../functions/test-connection";
import sendToMoneybird, { MAX_SELECTION, config as sendConfig } from "../../functions/send-to-moneybird";
import ImportOrders, { PAGE_SIZE, config as importConfig, parseDays, runEnv } from "../../functions/import-orders";
import { TIME_LIMIT_REASON } from "../../functions/send-to-moneybird";

let logSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

function request(data: Record<string, any>, records: Record<string, any> = {}, settings: any = rawSettings, headers: Record<string, string> = {}) {
  const swell = makeSwell(records, settings);
  const req = createMockRequest({ data, swell: swell as any, store: { id: "shop", admin_url: STORE_URL } as any, appId: "moneybird", headers });
  return { req, swell };
}

const off = { ...rawSettings, enabled: false };
const orderPath = `/orders/${ORDER_ID}`;

// failures are thrown as a 400 so the admin shows them as a red error popup
async function expectFailure(result: Promise<unknown>, message: string | RegExp) {
  const err: any = await result.then(
    () => null,
    (e) => e,
  );
  expect(err).toMatchObject({ name: "SwellError", status: 400 });
  if (typeof message === "string") expect(err.message).toBe(message);
  else expect(err.message).toMatch(message);
}

describe("order-events", () => {
  it("sends paid orders", async () => {
    expect(orderConfig.model?.events).toEqual(["order.paid", "order.submitted"]);
    const fetchMock = mockMoneybird();
    const { req, swell } = request({ id: ORDER_ID, $event: { type: "order.paid" } });
    await orderEvents(req);
    expect(swell.get).toHaveBeenCalledWith(orderPath, { expand: ["account", "items.product", "items.variant"] });
    expect(callKeys(fetchMock)).toContain("POST /sales_invoices");
    // no Swell payment: dated on the order (the order fixture's date)
    expect(bodyOf(fetchMock, `POST /sales_invoices/${INVOICE_ID}/payments`).payment.payment_date).toBe("2026-10-15");
    expect(bodyOf(fetchMock, "POST /sales_invoices").sales_invoice.reference).toBe("Order 100546");
    expect(logSpy).toHaveBeenCalledWith(`Moneybird: order 100546 - created, marked as sent, payment registered (${INVOICE_ID})`);
  });

  it("does nothing when the app is off or not set up", async () => {
    const fetchMock = mockMoneybird();
    for (const settings of [off, { api_token: "t" }]) {
      const { req, swell } = request({ id: ORDER_ID }, {}, settings);
      await orderEvents(req);
      expect(swell.get).not.toHaveBeenCalled();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("throws temporary failures so Swell runs the event again, and not permanent ones", async () => {
    mockMoneybird({ "POST /sales_invoices": fail(503, "down") });
    await expect(orderEvents(request({ id: ORDER_ID }).req)).rejects.toMatchObject({ status: 503 });

    vi.restoreAllMocks();
    mockMoneybird({ "POST /sales_invoices": fail(422, "reference is invalid") });
    const { req, swell } = request({ id: ORDER_ID });
    await expect(orderEvents(req)).resolves.toBeUndefined();
    expect(savedOn(swell, orderPath).moneybird_error).toBe("Couldn't create the invoice: Moneybird refused it: reference is invalid");
  });
});

describe("orders paid with a method invoiced unpaid", () => {
  const terms = { ...rawSettings, unpaid_methods: ["net_terms"] };
  const placed = { id: ORDER_ID, $event: { type: "order.submitted" } };
  const termsOrder = (overrides: Record<string, any> = {}) =>
    makeOrder({ paid: false, billing: { ...makeOrder().billing, method: "net_terms" }, ...overrides });

  it("ignores placed orders while the setting is empty", async () => {
    const fetchMock = mockMoneybird();
    const { req, swell } = request(placed, { order: termsOrder() });
    await orderEvents(req);
    expect(swell.get).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends a placed unpaid order paid with a listed method", async () => {
    const fetchMock = mockMoneybird();
    const { req, swell } = request(placed, { order: termsOrder() }, terms);
    await orderEvents(req);
    expect(callKeys(fetchMock)).toContain("POST /sales_invoices");
    expect(callKeys(fetchMock)).not.toContain(`POST /sales_invoices/${INVOICE_ID}/payments`);
    expect(savedOn(swell, orderPath).moneybird_invoice_id).toBe(INVOICE_ID);
  });

  it("leaves other placed orders, and placed orders already paid, to order.paid", async () => {
    const fetchMock = mockMoneybird();
    for (const order of [termsOrder({ billing: { method: "card" } }), termsOrder({ paid: true })]) {
      await orderEvents(request(placed, { order }, terms).req);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  const sent = (overrides: Record<string, any> = {}) =>
    termsOrder({ $app: { moneybird: { moneybird_invoice_id: INVOICE_ID, moneybird_invoice_type: "sales_invoice", moneybird_state: "open" } }, ...overrides });
  const payment = { id: PAYMENT_ID, order_id: ORDER_ID, amount: 20, number: "100021", date_created: "2026-10-20T10:00:00.000Z" };

  it("registers a later partial payment on the invoice", async () => {
    expect(paymentConfig.model?.events).toEqual(["payment.succeeded"]);
    const fetchMock = mockMoneybird();
    const { req, swell } = request({ id: PAYMENT_ID }, { order: sent(), payment }, terms);
    await paymentEvents(req);
    expect(swell.get).toHaveBeenCalledWith(`/payments/${PAYMENT_ID}`);
    expect(bodyOf(fetchMock, `POST /sales_invoices/${INVOICE_ID}/payments`).payment).toMatchObject({
      price: "20.00",
      transaction_identifier: "Swell payment 100021 of order 100546",
    });
    expect(savedOn(swell, orderPath).moneybird_payments).toEqual({ [PAYMENT_ID]: true });
  });

  it("ignores payments while the setting is empty, of other methods, and the one that makes the order paid", async () => {
    const fetchMock = mockMoneybird();
    const { req, swell } = request(payment, { order: sent() });
    await paymentEvents(req);
    expect(swell.get).not.toHaveBeenCalled();
    for (const order of [sent({ billing: { method: "card" } }), sent({ paid: true })]) {
      await paymentEvents(request(payment, { order }, terms).req);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("throws temporary failures so Swell runs the payment event again", async () => {
    mockMoneybird({ [`POST /sales_invoices/${INVOICE_ID}/payments`]: fail(503, "down") });
    await expect(paymentEvents(request(payment, { order: sent() }, terms).req)).rejects.toMatchObject({ status: 503 });
  });

  describe("terms counted from the first shipment", () => {
    const wholesale = { terms: true, net_days: 30, due_from: "shipment", po_number: "4500012345" };
    // placed without a due date; Wholesale Desk sets it when the order ships
    const awaiting = (overrides: Record<string, any> = {}) => termsOrder({ $app: { wholesale_desk: wholesale }, ...overrides });
    // Wholesale Desk set the due date when the first shipment was made
    const due = { ...wholesale, date_due: "2026-11-14T14:03:11.000Z" };
    const shipped = (overrides: Record<string, any> = {}) => termsOrder({ $app: { wholesale_desk: due }, ...overrides });
    const shipment = { id: "ship_1", order_id: ORDER_ID, $event: { type: "shipment.created" } };
    const poLookup = "GET /sales_invoices/find_by_reference/Order%20100546%20%2F%20PO%204500012345";

    it("leaves the order alone when placed, invoices it with its due date when it ships, and a later shipment changes nothing", async () => {
      expect(shipmentConfig.model).toEqual({
        events: ["shipment.created", "shipment.updated"],
        conditions: { draft: { $ne: true }, canceled: { $ne: true } },
      });
      const fetchMock = mockMoneybird({ [poLookup]: fail(404, "record not found") });
      const atPlacing = request(placed, { order: awaiting() }, terms);
      await orderEvents(atPlacing.req);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(atPlacing.swell.put).not.toHaveBeenCalled();

      const { req, swell } = request(shipment, { order: shipped() }, terms);
      await shipmentEvents(req);
      expect(swell.get).toHaveBeenCalledWith(orderPath, { expand: ["account", "items.product", "items.variant"] });
      expect(bodyOf(fetchMock, "POST /sales_invoices").sales_invoice).toMatchObject({
        reference: "Order 100546 / PO 4500012345",
        invoice_date: "2026-10-15",
        first_due_interval: 30,
      });
      expect(callKeys(fetchMock)).toContain(`PATCH /sales_invoices/${INVOICE_ID}/send_invoice`);
      expect(callKeys(fetchMock)).not.toContain(`POST /sales_invoices/${INVOICE_ID}/payments`);
      expect(savedOn(swell, orderPath)).toMatchObject({ moneybird_invoice_id: INVOICE_ID, moneybird_state: "open" });

      // a second shipment, or an update with a tracking number, finds the order sent and changes nothing; so does an
      // order sent before it shipped, without a due date
      fetchMock.mockClear();
      const inMoneybird = { moneybird_invoice_id: INVOICE_ID, moneybird_invoice_type: "sales_invoice", moneybird_state: "open" };
      for (const order of [shipped({ $app: { wholesale_desk: due, moneybird: inMoneybird } }), awaiting({ $app: { wholesale_desk: wholesale, moneybird: inMoneybird } })]) {
        for (const type of ["shipment.created", "shipment.updated"]) {
          const later = request({ ...shipment, id: "ship_2", $event: { type } }, { order }, terms);
          await expect(shipmentEvents(later.req)).resolves.toBeUndefined();
          expect(later.swell.put).not.toHaveBeenCalled();
        }
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("finishes a first try that failed temporarily when Swell runs the event again, without a second invoice", async () => {
      const fetchMock = mockMoneybird({
        [poLookup]: fail(404, "record not found"),
        [`PATCH /sales_invoices/${INVOICE_ID}/send_invoice`]: [fail(503, "down"), ok(makeInvoice({ state: "open", invoice_id: "2026-0042" }))],
      });
      const first = request(shipment, { order: shipped() }, terms);
      await expect(shipmentEvents(first.req)).rejects.toMatchObject({ status: 503 });
      const saved = savedOn(first.swell, orderPath);
      expect(saved).toMatchObject({ moneybird_invoice_id: INVOICE_ID, moneybird_state: "draft" });

      fetchMock.mockClear();
      const inMoneybird = shipped({ $app: { wholesale_desk: due, moneybird: saved } });
      // a new shipment event (a tracking number) leaves it alone: it may have been sent in Moneybird meanwhile
      await shipmentEvents(request({ ...shipment, tracking_code: "1Z999" }, { order: inMoneybird }, terms).req);
      expect(fetchMock).not.toHaveBeenCalled();

      // Swell's redelivery of the failed event carries when it first failed
      const failed = { ...shipment, $event: { ...shipment.$event, delivery: { attempts: 1, date_first_failed: new Date().toISOString() } } };
      const redelivery = request(failed, { order: inMoneybird }, terms);
      await shipmentEvents(redelivery.req);
      expect(callKeys(fetchMock)).toEqual([`PATCH /sales_invoices/${INVOICE_ID}/send_invoice`]);
      expect(savedOn(redelivery.swell, orderPath)).toMatchObject({ moneybird_state: "open", moneybird_invoice_number: "2026-0042", moneybird_error: null });
    });

    it("has Swell run the event again while Wholesale Desk hasn't set the due date", async () => {
      const fetchMock = mockMoneybird();
      const { req, swell } = request(shipment, { order: awaiting() }, terms);
      await expect(shipmentEvents(req)).rejects.toThrow("Moneybird: order 100546 has no due date from its shipment yet");
      expect(fetchMock).not.toHaveBeenCalled();
      expect(swell.put).not.toHaveBeenCalled();

      // and on temporary Moneybird failures, like the other events
      vi.restoreAllMocks();
      mockMoneybird({ [poLookup]: fail(503, "down") });
      await expect(shipmentEvents(request(shipment, { order: shipped() }, terms).req)).rejects.toMatchObject({ status: 503 });
    });

    it("waits up to an hour for the due date, then sends the order with Moneybird's default terms", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const fetchMock = mockMoneybird({ [poLookup]: fail(404, "record not found") });
      const failedAgo = (minutes: number) => ({
        ...shipment,
        $event: { type: "shipment.created", delivery: { date_first_failed: new Date(Date.now() - minutes * 60_000).toISOString() } },
      });

      await expect(shipmentEvents(request(failedAgo(59), { order: awaiting() }, terms).req)).rejects.toThrow(/no due date/);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();

      const { req, swell } = request(failedAgo(61), { order: awaiting() }, terms);
      await shipmentEvents(req);
      const body = bodyOf(fetchMock, "POST /sales_invoices").sales_invoice;
      expect(body.reference).toBe("Order 100546 / PO 4500012345");
      expect(body).not.toHaveProperty("first_due_interval");
      expect(savedOn(swell, orderPath).moneybird_invoice_id).toBe(INVOICE_ID);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        "Moneybird: order 100546 has no due date from its shipment after an hour; sending it with Moneybird's default terms",
      );
    });

    it("sends nothing for other orders, paid ones, other methods, draft or canceled shipments, or when the app is off", async () => {
      const fetchMock = mockMoneybird();
      for (const order of [termsOrder(), termsOrder({ $app: { wholesale_desk: { terms: true, net_days: 30, date_due: "2026-11-14T14:03:11.000Z" } } }), shipped({ paid: true }), shipped({ billing: { method: "card" } })]) {
        await expect(shipmentEvents(request(shipment, { order }, terms).req)).resolves.toBeUndefined();
      }
      for (const data of [{ ...shipment, draft: true }, { ...shipment, canceled: true }, { ...shipment, order_id: undefined }]) {
        const { req, swell } = request(data, { order: shipped() }, terms);
        await shipmentEvents(req);
        expect(swell.get).not.toHaveBeenCalled();
      }
      for (const settings of [rawSettings, { ...off, unpaid_methods: ["net_terms"] }, { api_token: "t", unpaid_methods: ["net_terms"] }]) {
        const { req, swell } = request(shipment, { order: shipped() }, settings);
        await shipmentEvents(req);
        expect(swell.get).not.toHaveBeenCalled();
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});

describe("refund-events", () => {
  const sentOrder = makeOrder({ $app: { moneybird: { moneybird_invoice_id: INVOICE_ID, moneybird_invoice_type: "sales_invoice" } } });
  const refund = { id: REFUND_ID, order_id: ORDER_ID, amount: 10, number: "100015" };
  const creditRoutes = {
    "POST /sales_invoices": ok({ id: "cr_1", state: "draft", total_price_incl_tax: "-10.0" }, 201),
    "PATCH /sales_invoices/cr_1/send_invoice": ok({ id: "cr_1", state: "open", invoice_id: "2026-0043", total_price_incl_tax: "-10.0" }),
    "POST /sales_invoices/cr_1/payments": ok({ id: "p" }, 201),
  };

  it("sends a refund of an order in Moneybird", async () => {
    expect(refundConfig.model?.events).toEqual(["payment.refund.succeeded"]);
    const fetchMock = mockMoneybird(creditRoutes);
    const { req, swell } = request({ ...refund, $event: { type: "payment.refund.succeeded" } }, { order: sentOrder });
    await refundEvents(req);
    expect(callKeys(fetchMock)).toContain("POST /sales_invoices/cr_1/payments");
    expect(savedOn(swell, orderPath).moneybird_refunds).toEqual({ [REFUND_ID]: "cr_1" });
  });

  it("reads the refund when the event has only its ID", async () => {
    mockMoneybird(creditRoutes);
    const { req, swell } = request({ id: REFUND_ID }, { order: sentOrder, refund });
    await refundEvents(req);
    expect(swell.get).toHaveBeenCalledWith(`/payments:refunds/${REFUND_ID}`);
    expect(savedOn(swell, orderPath).moneybird_refunds).toEqual({ [REFUND_ID]: "cr_1" });
  });

  it("does nothing when refunds are off, the app is off, or the refund has no order", async () => {
    const fetchMock = mockMoneybird();
    for (const settings of [off, { ...rawSettings, send_refunds: false }]) {
      const { req, swell } = request(refund, { order: sentOrder }, settings);
      await refundEvents(req);
      expect(swell.get).not.toHaveBeenCalled();
    }
    await refundEvents(request({ id: REFUND_ID, amount: 5 }, { refund: { id: REFUND_ID, amount: 5 } }).req);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("account-events", () => {
  const event = (changed: Record<string, any>, record: Record<string, any> = {}) => ({
    id: ACCOUNT_ID,
    email: "jane@example.com",
    first_name: "Jane",
    last_name: "Doe",
    ...record,
    $event: { type: "account.updated", data: { id: ACCOUNT_ID, ...changed } },
  });

  it("updates the contact when contact fields change", async () => {
    expect(accountConfig.model?.events).toEqual(["account.updated"]);
    const fetchMock = mockMoneybird();
    await accountEvents(request(event({ email: "new@example.com" }, { email: "new@example.com" })).req);
    expect(callKeys(fetchMock)).toEqual([`GET /contacts/customer_id/${ACCOUNT_ID}`, `PATCH /contacts/${CONTACT_ID}`]);
    expect(bodyOf(fetchMock, `PATCH /contacts/${CONTACT_ID}`)).toEqual({
      contact: { firstname: "Jane", lastname: "Doe", send_invoices_to_email: "new@example.com", delivery_method: "Email" },
    });
  });

  it("updates the rest of the contact when Moneybird refuses the email", async () => {
    const refused = fail(422, { send_invoices_to_email: ["includes a domain which cannot receive emails"] });
    const fetchMock = mockMoneybird({ [`PATCH /contacts/${CONTACT_ID}`]: [refused, ok({ id: CONTACT_ID })] });
    await accountEvents(request(event({ email: "x@test.com" }, { email: "x@test.com" })).req);
    const patches = fetchMock.mock.calls.filter(([, init]: any) => init?.method === "PATCH").map(([, init]: any) => JSON.parse(init.body).contact);
    expect(patches[1]).toEqual({ firstname: "Jane", lastname: "Doe" });
  });

  it("uses the saved contact ID", async () => {
    const fetchMock = mockMoneybird();
    await accountEvents(request(event({ phone: "1" }, { $app: { moneybird: { moneybird_contact_id: CONTACT_ID } } })).req);
    expect(callKeys(fetchMock)).toEqual([`GET /contacts/${CONTACT_ID}`, `PATCH /contacts/${CONTACT_ID}`]);
  });

  it("renames the contact person instead of letting Moneybird add one", async () => {
    const person = (id: string, firstname: string, lastname: string) => ({ id, firstname, lastname });
    const contact = (people: any[]) =>
      ok({ id: CONTACT_ID, company_name: "Acme", firstname: "Jane", lastname: "Doe", contact_people: people });
    const renamed = event({ first_name: "Janet" }, { first_name: "Janet" });

    let fetchMock = mockMoneybird({
      [`GET /contacts/customer_id/${ACCOUNT_ID}`]: contact([person("p1", "Jane", "Doe"), person("p2", "Bob", "Roe")]),
      [`PATCH /contacts/${CONTACT_ID}/contact_people/p1`]: ok({ id: "p1" }),
    });
    await accountEvents(request(renamed).req);
    expect(callKeys(fetchMock)).toEqual([
      `GET /contacts/customer_id/${ACCOUNT_ID}`,
      `PATCH /contacts/${CONTACT_ID}/contact_people/p1`,
      `PATCH /contacts/${CONTACT_ID}`,
    ]);
    expect(bodyOf(fetchMock, `PATCH /contacts/${CONTACT_ID}/contact_people/p1`)).toEqual({ contact_person: { firstname: "Janet", lastname: "Doe" } });

    // same name, a person with the new name already, or no person with the old name: nothing to rename
    for (const [record, people] of [
      [event({ phone: "1" }, { phone: "1" }), [person("p1", "Jane", "Doe")]],
      [renamed, [person("p1", "Jane", "Doe"), person("p2", "Janet", "Doe")]],
      [renamed, [person("p2", "Bob", "Roe")]],
    ] as const) {
      vi.restoreAllMocks();
      fetchMock = mockMoneybird({ [`GET /contacts/customer_id/${ACCOUNT_ID}`]: contact([...people]) });
      await accountEvents(request(record).req);
      expect(callKeys(fetchMock)).toEqual([`GET /contacts/customer_id/${ACCOUNT_ID}`, `PATCH /contacts/${CONTACT_ID}`]);
    }
  });

  it("ignores the app's own writes, other changes, customers without a contact, and turned off sync", async () => {
    expect(isContactChange(event({ $app: { moneybird: {} } }))).toBe(false);
    expect(isContactChange(event({ order_count: 2 }))).toBe(false);
    const fetchMock = mockMoneybird({ [`GET /contacts/customer_id/${ACCOUNT_ID}`]: fail(404, "record not found") });
    await accountEvents(request(event({ email: "x@y.z" })).req);
    expect(callKeys(fetchMock)).toEqual([`GET /contacts/customer_id/${ACCOUNT_ID}`]);
    for (const settings of [off, { ...rawSettings, sync_contacts: false }]) {
      const { req, swell } = request(event({ email: "x@y.z" }), {}, settings);
      await accountEvents(req);
      expect(swell.settings).toHaveBeenCalled();
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("test-connection", () => {
  it("is a settings action", () => {
    expect(testConfig).toMatchObject({ action: true });
  });

  it("asks for the API token first", async () => {
    const fetchMock = mockMoneybird();
    await expectFailure(testConnection(request({}, {}, {}).req), "Add the API token and save the settings first.");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("finds the administration when it's empty", async () => {
    mockMoneybird();
    expect((await testConnection(request({}, {}, { api_token: "t" }).req)).message).toBe(
      `Found administration Alder BV (ID ${ADMIN}). Enter its ID in Administration ID and save, then test again.`,
    );
    vi.restoreAllMocks();
    mockMoneybird({ "GET /administrations": ok([{ id: "1", name: "A" }, { id: "2", name: "B" }]) });
    expect((await testConnection(request({}, {}, { api_token: "t" }).req)).message).toMatch(/^The API token has access to 2 administrations: A \(ID 1\); B \(ID 2\)\./);
  });

  it("lists tax rates and financial accounts", async () => {
    mockMoneybird();
    expect((await testConnection(request({}).req)).message).toBe(
      "Connected to Alder BV (EUR). Sales tax rates: 21% btw 21% = tr_21; 9% btw 9% = tr_9. Financial accounts: Mollie = fa_1.",
    );
  });

  it("works while the app is off, and says so", async () => {
    mockMoneybird();
    expect((await testConnection(request({}, {}, off).req)).message).toMatch(/The app is turned off, so nothing is sent until you turn it on\.$/);
  });

  it("shows problems as errors", async () => {
    mockMoneybird();
    await expectFailure(testConnection(request({}, {}, { ...rawSettings, administration_id: "999" }).req), /^The API token has no access to administration 999\. It can use: Alder BV/);
    vi.restoreAllMocks();
    mockMoneybird({ "GET /administrations": fail(401, "invalid token") });
    await expectFailure(testConnection(request({}).req), /^Moneybird rejected the API token/);
  });
});

describe("send-to-moneybird", () => {
  const action = (extra: Record<string, any> = {}) => ({
    $action: { id: "send_to_moneybird", collection: "orders", source: "record", record_id: ORDER_ID, ...extra },
  });

  it("sends an order", async () => {
    expect(sendConfig).toMatchObject({ action: true });
    mockMoneybird();
    const { req, swell } = request(action());
    expect(await sendToMoneybird(req)).toEqual({
      message: "Sent 1 order to Moneybird: 100546 (created, marked as sent, payment registered).",
    });
    expect(swell.get).toHaveBeenCalledWith("/orders", { where: { id: ORDER_ID }, limit: MAX_SELECTION + 1, expand: ["account", "items.product", "items.variant"] });
  });

  it("lists skipped orders, and shows an error when nothing was sent", async () => {
    const fetchMock = mockMoneybird();
    await expectFailure(sendToMoneybird(request(action(), { orders: [makeOrder({ paid: false })] }).req), "Nothing sent to Moneybird. Skipped: 100546: order is not paid.");
    expect(callKeys(fetchMock)).toEqual(["GET /tax_rates"]);
  });

  it("stops at a rejected token", async () => {
    mockMoneybird({ "GET /sales_invoices/find_by_reference/Order%20100546": fail(401, "invalid token") });
    const orders = [makeOrder(), makeOrder({ number: "100547" })];
    await expectFailure(sendToMoneybird(request(action({ source: "bulk", selection: { query: {} } }), { orders }).req), /Failed: 100546: Couldn't look for an existing invoice: Moneybird rejected the API token.* Stopped before 1 more\.$/);
  });

  it("sends nothing more once the app is turned off during the action", async () => {
    const fetchMock = mockMoneybird();
    const { req, swell } = request(action({ source: "bulk", selection: { query: {} } }), { orders: [makeOrder(), makeOrder({ number: "100547" })] });
    swell.settings.mockResolvedValueOnce({ moneybird: rawSettings }).mockResolvedValue({ moneybird: off });
    await expectFailure(sendToMoneybird(req), "Nothing sent to Moneybird. Stopped before 2 more: the app was turned off in its settings.");
    expect(callKeys(fetchMock)).toEqual(["GET /tax_rates"]);
  });

  it("refuses when the app is off or not set up, and checks the selection", async () => {
    const fetchMock = mockMoneybird();
    await expectFailure(sendToMoneybird(request(action(), {}, off).req), "The Moneybird app is turned off in its settings.");
    await expectFailure(sendToMoneybird(request(action(), {}, { api_token: "t" }).req), "Add the Administration ID in Apps → Moneybird first.");
    await expectFailure(sendToMoneybird(request({ $action: { collection: "accounts" } }).req), "Run this action from orders.");
    await expectFailure(sendToMoneybird(request(action({ record_id: "x" })).req), "Open an order to run this action.");
    await expectFailure(sendToMoneybird(request(action({ source: "bulk" })).req), "Select the orders to send.");
    await expectFailure(sendToMoneybird(request(action(), { orders: [] }).req), "No orders found.");
    const many = Array.from({ length: MAX_SELECTION + 1 }, () => makeOrder());
    await expectFailure(sendToMoneybird(request(action(), { orders: many }).req), `Select up to ${MAX_SELECTION} orders.`);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("import-orders", () => {
  // runs steps inline; a thrown error is retried by the real workflow engine, here it propagates
  const step = { do: vi.fn(async (_name: string, a: any, b?: any) => (typeof a === "function" ? a() : b())) } as any;
  const run = (records: Record<string, any>, settings: any = rawSettings, data: any = { days: "7" }) => {
    const { req, swell } = request(data, records, settings);
    return { swell, result: new ImportOrders().run(req as any, step) };
  };

  it("is a workflow the Send existing orders action starts, with a period", () => {
    expect(importConfig).toMatchObject({ kind: "workflow", action: true });
    expect(parseDays("90")).toBe(90);
    expect(parseDays("5")).toBe(30);
  });

  it("sends paid orders page by page and returns the totals", async () => {
    mockMoneybird();
    const done = makeOrder({ id: "6ad0bd84dfd3c8001209251a", number: "100540", $app: { moneybird: { moneybird_invoice_id: "x", moneybird_state: "paid", moneybird_paid_at: "y" } } });
    const { swell, result } = run({ pages: [[makeOrder(), done]] });
    expect(await result).toEqual({ sent: 1, updated: 0, unchanged: 1, skipped: 0, failed: 0 });
    expect(swell.get.mock.calls[0][1]).toMatchObject({ where: { paid: true }, sort: "id asc", limit: PAGE_SIZE });
    expect(JSON.stringify(step.do.mock.results)).not.toContain("mb_token");
  });

  it("doesn't start when the app is off or not set up", async () => {
    const fetchMock = mockMoneybird();
    await expect(run({}, off).result).rejects.toThrow("Import not started: the Moneybird app is turned off in its settings.");
    await expect(run({}, { api_token: "t" }).result).rejects.toThrow("Import not started: add the Administration ID in Apps → Moneybird.");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stops before the next order when the app is turned off during the run", async () => {
    const fetchMock = mockMoneybird();
    const second = makeOrder({ id: "6ad0bd84dfd3c8001209251a", number: "100547" });
    const { req, swell } = request({ days: "7" }, { pages: [[makeOrder(), second]] });
    // on for the start, the page and the first order; off before the second order
    swell.settings
      .mockResolvedValueOnce({ moneybird: rawSettings })
      .mockResolvedValueOnce({ moneybird: rawSettings })
      .mockResolvedValueOnce({ moneybird: rawSettings })
      .mockResolvedValueOnce({ moneybird: rawSettings })
      .mockResolvedValue({ moneybird: off });
    await expect(new ImportOrders().run(req as any, step)).rejects.toThrow(
      "Import stopped: the app was turned off in its settings. Before stopping: sent 1, finished 0, already in Moneybird 0, skipped 0, failed 0.",
    );
    expect(callKeys(fetchMock).filter((k) => k === "POST /sales_invoices")).toHaveLength(1);
  });

  it("fails the run when any order failed, so the dashboard shows a red error popup", async () => {
    // the first order's invoice is created, the second one's is refused
    mockMoneybird({
      "GET /sales_invoices/find_by_reference/Order%20100547": fail(404, "record not found"),
      "POST /sales_invoices": [ok(makeInvoice(), 201), fail(422, "contact is invalid")],
    });
    const second = makeOrder({ id: "6ad0bd84dfd3c8001209251a", number: "100547" });
    await expect(run({ pages: [[makeOrder(), second]] }).result).rejects.toThrow(
      "Import finished, but 1 order failed; the reasons are on each order's Moneybird tab. Totals: sent 1, finished 0, already in Moneybird 0, skipped 0, failed 1.",
    );
  });

  it("fails when Moneybird refused every order, and on a rejected token", async () => {
    mockMoneybird({ "POST /sales_invoices": fail(422, "contact is invalid") });
    await expect(run({ pages: [[makeOrder()]] }).result).rejects.toThrow(/^Import finished, but Moneybird refused all 1 orders/);

    vi.restoreAllMocks();
    mockMoneybird({ "GET /tax_rates": fail(401, "invalid token") });
    await expect(run({ pages: [[makeOrder()]] }).result).rejects.toThrow(/^Import failed on page 1\. Moneybird rejected the API token/);
  });
});

describe("environments", () => {
  const external = { ...rawSettings, invoice_type: "external_sales_invoice" };
  const testEnv = { "Swell-Env": "test" };

  it("links invoices to the order in the live dashboard", async () => {
    const fetchMock = mockMoneybird();
    const { req } = request({ id: ORDER_ID }, {}, external);
    await orderEvents(req);
    expect(bodyOf(fetchMock, "POST /external_sales_invoices").external_sales_invoice.source_url).toBe(`${ADMIN_URL}/orders/${ORDER_ID}`);
  });

  it("links test orders to the test dashboard and gives their sales invoices their own reference", async () => {
    let fetchMock = mockMoneybird();
    await orderEvents(request({ id: ORDER_ID }, {}, external, testEnv).req);
    expect(bodyOf(fetchMock, "POST /external_sales_invoices").external_sales_invoice.source_url).toBe(`${STORE_URL}/admin/test/orders/${ORDER_ID}`);

    vi.restoreAllMocks();
    // a live invoice with "Order 100546" exists, but a test order looks for its own reference only
    fetchMock = mockMoneybird({ "GET /sales_invoices/find_by_reference/Test%20order%20100546": fail(404, "record not found") });
    await orderEvents(request({ id: ORDER_ID }, {}, rawSettings, testEnv).req);
    const keys = callKeys(fetchMock);
    expect(keys).toContain("GET /sales_invoices/find_by_reference/Test%20order%20100546");
    expect(keys).not.toContain("GET /sales_invoices/find_by_reference/Order%20100546");
    expect(bodyOf(fetchMock, "POST /sales_invoices").sales_invoice.reference).toBe("Test order 100546");
  });

  it("names Swell when reading the payment date fails, and runs order.paid again", async () => {
    mockMoneybird();
    const { req, swell } = request({ id: ORDER_ID });
    const load = swell.get.getMockImplementation()!;
    swell.get.mockImplementation((path: string, query?: any) =>
      path === "/payments" ? Promise.reject(new Error("Service unavailable")) : load(path, query));
    await expect(orderEvents(req)).rejects.toThrow("Swell couldn't load the order's payments (Service unavailable)");
    expect(swell.put).toHaveBeenCalledWith(orderPath, expect.objectContaining({
      $app: { moneybird: expect.objectContaining({
        moneybird_error: "Couldn't register the payment: Swell couldn't load the order's payments (Service unavailable), try again later.",
      }) },
    }));
  });

  it("dates the payment on the order's last successful Swell payment, the same on every retry", async () => {
    const fetchMock = mockMoneybird();
    const { req, swell } = request({ id: ORDER_ID }, { payments: [{ date_created: "2026-10-17T22:30:00.000Z" }] });
    await orderEvents(req);
    expect(bodyOf(fetchMock, `POST /sales_invoices/${INVOICE_ID}/payments`).payment.payment_date).toBe("2026-10-17");
    expect(swell.get).toHaveBeenCalledWith("/payments", {
      where: { order_id: ORDER_ID, success: true }, sort: "date_created desc", limit: 1, fields: "date_created",
    });
  });

  it("the import takes the environment from the run, and links to that dashboard", async () => {
    expect(runEnv({ environmentId: "test" })).toBe("test");
    expect(runEnv({ environmentId: null })).toBeNull();

    const fetchMock = mockMoneybird();
    const step = { do: vi.fn(async (_name: string, a: any, b?: any) => (typeof a === "function" ? a() : b())) } as any;
    const { req } = request({ days: "7" }, { pages: [[makeOrder()]] }, external);
    (req as any).environmentId = "test";
    // a workflow may get only the store id
    (req as any).store = { id: "shop" };
    await new ImportOrders().run(req as any, step);
    const sent = bodyOf(fetchMock, "POST /external_sales_invoices").external_sales_invoice;
    expect(sent.source_url).toBe(`${STORE_URL}/admin/test/orders/${ORDER_ID}`);
    expect(sent.reference).toBe("Test 100546");
  });

});

describe("send-to-moneybird time limit", () => {
  it("starts no order after the time budget and says how many are left", async () => {
    mockMoneybird();
    const orders = [makeOrder(), makeOrder({ id: "6ad0bd84dfd3c80012092510", number: "100547" })];
    const { req, swell } = request({ $action: { collection: "orders", source: "bulk", selection: { query: { where: {} } } } }, { orders });
    // the clock reads 0 until the first order registers its payment, which takes it past the budget
    let now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const get = swell.get.getMockImplementation()!;
    swell.get.mockImplementation(async (path: string, query?: any) => {
      if (path === "/payments") now = 7_000;
      return get(path, query);
    });
    const { message } = await sendToMoneybird(req);
    expect(message).toContain("Sent 1 order to Moneybird: 100546");
    expect(message).toContain(`Stopped before 1 more: ${TIME_LIMIT_REASON}.`);
  });
});

describe("red error popups", () => {
  const bulk = { $action: { collection: "orders", source: "bulk", selection: { query: { where: {} } } } };

  it("shows a run where some orders failed as an error, listing the sent ones too", async () => {
    // the second order's invoice is refused
    mockMoneybird({
      "GET /sales_invoices/find_by_reference/Order%20100547": fail(404, "record not found"),
      "POST /sales_invoices": [ok({ id: INVOICE_ID, state: "draft" }, 201), fail(422, "details invalid")],
    });
    const other = makeOrder({ id: "6ad0bd84dfd3c80012092510", number: "100547" });
    const { req } = request(bulk, { orders: [makeOrder(), other] });
    await expectFailure(sendToMoneybird(req), /^Sent 1 order to Moneybird: 100546 .* Failed: 100547: Couldn't create the invoice: Moneybird refused it: details invalid/);
  });

  it("turns unexpected errors in every action into a red popup with a message", async () => {
    const broken = () => {
      const { req, swell } = request(bulk);
      swell.settings.mockRejectedValue(new Error("settings unavailable"));
      return req;
    };
    await expectFailure(sendToMoneybird(broken()), "Send to Moneybird failed: settings unavailable");
    await expectFailure(testConnection(broken()), "Test connection failed: settings unavailable");
  });
});
