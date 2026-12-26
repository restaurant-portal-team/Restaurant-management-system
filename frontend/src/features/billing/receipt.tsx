import { createPortal } from 'react-dom';
import { formatPrice } from '../menu/money';
import { tableName } from '../orders/order-api';
import type { Bill, BillPayment } from './billing-api';
import { dateTime } from './format';
import './receipt.css';

/** Printable receipt of a paid order (D5: not a tax invoice). Only visible on paper. */
export function Receipt({ bill, payment }: { bill: Bill; payment: BillPayment }) {
  return createPortal(
    <section className="print-receipt" aria-hidden="true">
      <h1>Restonex</h1>
      <p>
        Receipt · Order #{bill.orderNumber} · {tableName(bill.table)}
      </p>
      <p>Paid {dateTime.format(new Date(payment.paidAt))}</p>
      <ul>
        {bill.items.map((item, index) => (
          <li key={`${item.name}-${String(index)}`}>
            <span>
              {item.quantity} × {item.name} @ {formatPrice(item.unitPrice)}
            </span>
            <span>{formatPrice(item.lineTotal)}</span>
          </li>
        ))}
      </ul>
      <dl>
        <div>
          <dt>Subtotal</dt>
          <dd>{formatPrice(bill.subtotal)}</dd>
        </div>
        {payment.discount === '0.00' ? null : (
          <div>
            <dt>Discount</dt>
            <dd>-{formatPrice(payment.discount)}</dd>
          </div>
        )}
        <div>
          <dt>
            <strong>Total paid (cash)</strong>
          </dt>
          <dd>
            <strong>{formatPrice(payment.total)}</strong>
          </dd>
        </div>
      </dl>
      <p>Thank you. This is not a tax invoice.</p>
    </section>,
    document.body,
  );
}
