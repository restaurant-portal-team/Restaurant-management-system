const SYMBOL = { G: 'g', ML: 'ml', PCS: 'pcs' };
const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export const escapeHtml = (text) => text.replace(/[&<>"']/g, (char) => ENTITIES[char]);

/** "1500.500" -> "1,500.5" (string arithmetic only). */
export function formatQuantity(decimal, unit) {
  const [whole, fraction] = decimal.split('.');
  const digits = fraction.replace(/0+$/, '');
  return `${whole.replace(/\B(?=(\d{3})+$)/g, ',')}${digits === '' ? '' : `.${digits}`} ${SYMBOL[unit]}`;
}

/** Subject, text and HTML for one validated message. The numbers are presented as a snapshot with its time. */
export function renderEmail(message, timeZone) {
  const { name, unit, stockQuantity, minimumStock, snapshotAt } = message.ingredient;
  const out = message.eventType === 'inventory.out_of_stock';
  const time = new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone,
  }).format(new Date(snapshotAt));
  const when = `${time} (${timeZone})`;
  const headline = out ? `${name} is out of stock` : `${name} is running low`;
  const stock = formatQuantity(stockQuantity, unit);
  const minimum = formatQuantity(minimumStock, unit);
  const footer =
    'The stock may have changed since then. Open Low Stock Alerts in the Restaurant Management Portal for the current amount.';
  const row = (label, value) =>
    `<tr><td style="padding:6px 16px 6px 0;color:#555">${label}</td><td style="padding:6px 0;font-weight:bold">${escapeHtml(value)}</td></tr>`;
  return {
    subject: out ? `Out of stock: ${name}` : `Low stock: ${name}`,
    text: `${headline}.\n\nStock: ${stock}\nMinimum: ${minimum}\nChecked: ${when}\n\n${footer}\n`,
    html:
      '<!DOCTYPE html><html lang="en"><body style="font-family:Arial,sans-serif;color:#222;line-height:1.5">' +
      `<h1 style="font-size:20px">${escapeHtml(headline)}</h1>` +
      `<table role="presentation" style="border-collapse:collapse">${row('Stock', stock)}${row('Minimum', minimum)}${row('Checked', when)}</table>` +
      `<p style="color:#555">${footer}</p></body></html>`,
  };
}
