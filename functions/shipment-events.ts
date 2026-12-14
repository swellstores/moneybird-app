import { APP_ID, adminUrlOf, appData, loadSettings, swellEnv } from './lib/moneybird';
import { ORDER_EXPAND, awaitsShipment, dueFromShipment, invoicesUnpaid, logResult, retryIfTemporary, syncOrder } from './lib/invoices';

export const config: SwellConfig = {
  description: 'Send unpaid orders on terms from the first shipment when they ship',
  model: {
    events: ['shipment.created', 'shipment.updated'],
    // a draft or canceled shipment hasn't shipped
    conditions: { draft: { $ne: true }, canceled: { $ne: true } },
  },
};

// Wholesale Desk can count an order's net days from its first shipment: the order is placed without a due date
// (due_from "shipment"), which Wholesale Desk sets on this same shipment event. order.submitted leaves such an order
// alone, and it's sent here once it has its due date.
export default async function (req: SwellRequest) {
  const { swell, data } = req;
  if (!data.order_id || data.draft || data.canceled) {
    return;
  }

  const settings = await loadSettings(swell);
  if (!settings?.unpaid_methods.length) {
    return;
  }

  const order = await swell.get(`/orders/${data.order_id}`, { expand: ORDER_EXPAND });
  // a paid order is sent by order.paid
  if (!order?.id || order.paid || !invoicesUnpaid(settings, order) || !dueFromShipment(order)) {
    return;
  }
  const appId = req.appId || APP_ID;
  const name = order.number ?? order.id;
  const inMoneybird = Boolean(appData(order, appId).moneybird_invoice_id);
  // an order already in Moneybird is left alone by a new shipment event (a later shipment, a tracking number), so an
  // invoice sent in Moneybird meanwhile isn't sent again; only Swell's redelivery of an event that failed halfway,
  // which carries date_first_failed, finishes it (syncOrder skips its finished steps)
  if (inMoneybird && !data.$event?.delivery?.date_first_failed) {
    return;
  }
  // an order already in Moneybird doesn't need the due date
  if (awaitsShipment(order) && !inMoneybird) {
    if (!gaveUpWaiting(data)) {
      // Wholesale Desk hasn't had its turn on this event yet: thrown, so Swell runs the event again
      throw new Error(`Moneybird: order ${name} has no due date from its shipment yet`);
    }
    console.warn(`Moneybird: order ${name} has no due date from its shipment after an hour; sending it with Moneybird's default terms`);
  }
  const env = swellEnv(req);
  const result = await syncOrder(swell, settings, order, { appId, adminUrl: adminUrlOf(req.store, env), env });
  logResult(`order ${name}`, result);
  retryIfTemporary(result);
}

// Wholesale Desk sets the due date within seconds, so an event that has failed for an hour without one won't get it
// (Wholesale Desk is gone or failing); a function that keeps failing is switched off for the whole store
const DUE_DATE_WAIT_MS = 60 * 60 * 1000;

function gaveUpWaiting(data: SwellData): boolean {
  const firstFailed = Date.parse(data.$event?.delivery?.date_first_failed);
  return Number.isFinite(firstFailed) && Date.now() - firstFailed >= DUE_DATE_WAIT_MS;
}
