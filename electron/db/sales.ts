// Sales invoices: creating a sale moves stock and money in one transaction.
import { getSettings } from './index'
import { q, tx } from './sql'
import { C, MAX } from './columns'
import type { Invoice, InvoiceItem, InvoiceStatus, InvoiceUpdate, InvoiceWithItems, NewInvoice, Product } from '../../shared/types'

const MAX_DB_INT = 2_147_483_647

function statusFor(total: number, paid: number): InvoiceStatus {
  if (paid >= total) return 'paid'
  return paid > 0 ? 'partial' : 'unpaid'
}

export async function createInvoice(input: NewInvoice): Promise<InvoiceWithItems> {
  if (!input.items?.length) throw new Error('الفاتورة فارغة')
  const settings = await getSettings()
  const vatRate = settings.vat_enabled ? settings.vat_rate : 0

  // Every product is read in one query and every row is written in one statement, so a sale costs
  // the same few round trips to the database whether it has 1 item or 100.
  const wanted = input.items.map((i) => ({ product_id: Math.trunc(Number(i.product_id)), qty: Math.round(i.qty), price: Math.round(i.price) }))
  const ids = [...new Set(wanted.map((w) => w.product_id))]

  const id = await tx(async () => {
    // FOR UPDATE: two tills selling the last unit at the same moment can't both succeed.
    const rows = await q.all<Pick<Product, 'id' | 'name' | 'qty' | 'cost'>>(
      `SELECT id, name, qty, cost FROM products
       WHERE deleted = 0 AND id IN (SELECT value::int FROM jsonb_array_elements_text(?::text::jsonb))
       ORDER BY id FOR UPDATE LIMIT ${ids.length}`, JSON.stringify(ids))
    const byId = new Map(rows.map((r) => [r.id, r]))

    const lines = wanted.map((w) => {
      const p = byId.get(w.product_id)
      if (!p) throw new Error('صنف غير موجود')
      if (w.qty <= 0) throw new Error(`كمية غير صحيحة للصنف «${p.name}»`)
      return { product: p, qty: w.qty, price: w.price, total: w.qty * w.price }
    })
    // The same product on two lines counts once against the stock.
    const need = new Map<number, number>()
    for (const l of lines) need.set(l.product.id, (need.get(l.product.id) ?? 0) + l.qty)
    for (const [pid, qty] of need) {
      const p = byId.get(pid)!
      if (qty > p.qty) throw new Error(`الكمية المتوفرة من «${p.name}» هي ${p.qty} فقط`)
    }

    const subtotal = lines.reduce((s, l) => s + l.total, 0)
    const discount = Math.min(Math.max(Math.round(input.discount) || 0, 0), subtotal)
    const vat = Math.round(((subtotal - discount) * vatRate) / 100)
    const total = subtotal - discount + vat
    const paid = input.payment_method === 'credit' ? Math.max(0, Math.min(Math.round(input.paid) || 0, total)) : total

    let customerName = 'عميل نقدي'
    if (input.customer_id) {
      const c = await q.one<{ name: string }>('SELECT name FROM customers WHERE id = ? LIMIT 1', input.customer_id)
      if (!c) throw new Error('العميل غير موجود')
      customerName = c.name
    }
    if (paid < total && !input.customer_id) throw new Error('البيع الآجل يتطلب اختيار عميل')

    const invoiceId = await q.insert(`
      INSERT INTO sales_invoices (customer_id, customer_name, channel, subtotal, discount, vat_rate, vat, total, paid, payment_method, status, due_date, notes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.customer_id || null, customerName, input.channel, subtotal, discount, vatRate, vat, total, paid,
      input.payment_method, statusFor(total, paid), input.due_date || null, input.notes || null)
    const number = `INV-${1000 + invoiceId}`

    // Items, stock, stock history, invoice number and the cash entry: one statement.
    const items = JSON.stringify(lines.map((l) => ({ product_id: l.product.id, name: l.product.name, qty: l.qty, price: l.price, cost: l.product.cost, total: l.total })))
    await q.run(`
      WITH v AS (
        SELECT product_id, name, qty, price, cost, total FROM jsonb_to_recordset(?::text::jsonb) AS x(product_id int, name text, qty int, price int, cost int, total int)
      ), ins AS (
        INSERT INTO sales_items (invoice_id, product_id, name, qty, price, cost, total)
        SELECT ?::int, product_id, name, qty, price, cost, total FROM v
      ), per AS (
        SELECT product_id, SUM(qty)::int AS qty FROM v GROUP BY product_id
      ), stock AS (
        UPDATE products p SET qty = p.qty - per.qty FROM per WHERE p.id = per.product_id
      ), moves AS (
        INSERT INTO stock_moves (product_id, change, reason, ref) SELECT product_id, -qty, 'sale', ?::text FROM per
      ), cash AS (
        INSERT INTO treasury (type, category, amount, description, ref)
        SELECT 'in', 'sale', ?::int, ?::text, ?::text WHERE ?::int > 0
      )
      UPDATE sales_invoices SET number = ? WHERE id = ?`,
      items, invoiceId, number, paid, `فاتورة مبيعات ${number}`, number, paid, number, invoiceId)
    return invoiceId
  })

  return getInvoice(id)
}

export async function getInvoice(id: number): Promise<InvoiceWithItems> {
  const inv = await q.one<Invoice & { customer_phone: string | null }>(`SELECT ${C.invoice('i')}, c.phone AS customer_phone FROM sales_invoices i LEFT JOIN customers c ON c.id = i.customer_id WHERE i.id = ?`, id)
  if (!inv) throw new Error('الفاتورة غير موجودة')
  const items = await q.all<InvoiceItem>(`SELECT ${C.salesItem('si')}, (p.image IS NOT NULL)::int AS has_image FROM sales_items si LEFT JOIN products p ON p.id = si.product_id WHERE si.invoice_id = ? ORDER BY si.id LIMIT ${MAX.items}`, id)
  return { ...inv, items }
}

export async function listInvoices(filter: { from?: string; to?: string; search?: string; status?: string } = {}): Promise<Invoice[]> {
  const where: string[] = []
  const params: unknown[] = []
  if (filter.from) { where.push('substr(created_at, 1, 10) >= ?'); params.push(filter.from) }
  if (filter.to) { where.push('substr(created_at, 1, 10) <= ?'); params.push(filter.to) }
  if (filter.status === 'due') where.push("status IN ('unpaid','partial')")
  else if (filter.status) { where.push('status = ?'); params.push(filter.status) }
  if (filter.search) { where.push('(number ILIKE ? OR customer_name ILIKE ?)'); params.push(`%${filter.search}%`, `%${filter.search}%`) }
  return q.all<Invoice>(`SELECT ${C.invoice()} FROM sales_invoices ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT 500`, ...params)
}

export async function payInvoice(id: number, amount: number) {
  await tx(async () => {
    const inv = await q.one<Invoice>(`SELECT ${C.invoice()} FROM sales_invoices WHERE id = ? FOR UPDATE`, id)
    if (!inv) throw new Error('الفاتورة غير موجودة')
    if (inv.status === 'cancelled') throw new Error('الفاتورة ملغاة')
    const pay = Math.min(Math.round(amount), inv.total - inv.paid)
    if (!(pay > 0)) throw new Error('المبلغ غير صحيح')
    const paid = inv.paid + pay
    await q.run('UPDATE sales_invoices SET paid = ?, status = ? WHERE id = ?', paid, statusFor(inv.total, paid), id)
    await q.run("INSERT INTO treasury (type, category, amount, description, ref) VALUES ('in', 'collection', ?, ?, ?)", pay, `تحصيل من ${inv.customer_name} - ${inv.number}`, inv.number)
  })
  return getInvoice(id)
}

export async function updateInvoice(id: number, input: InvoiceUpdate): Promise<InvoiceWithItems> {
  if (!input.items?.length) throw new Error('الفاتورة لا يمكن أن تكون فارغة')
  if (input.items.length > MAX.items) throw new Error('عدد أصناف الفاتورة أكبر من الحد المسموح')
  if (!['retail', 'wholesale', 'distribution'].includes(input.channel)) throw new Error('نوع البيع غير صحيح')

  const wanted = input.items.map((item) => {
    const qty = Number(item.qty)
    const price = Number(item.price)
    if (!Number.isSafeInteger(qty) || qty <= 0 || qty > MAX_DB_INT) throw new Error('كمية غير صحيحة في الفاتورة')
    if (!Number.isSafeInteger(price) || price < 0 || price > MAX_DB_INT) throw new Error('سعر غير صحيح في الفاتورة')
    if (item.product_id !== null && (!Number.isSafeInteger(item.product_id) || item.product_id <= 0)) throw new Error('الصنف غير صحيح')
    return { product_id: item.product_id, name: item.name?.trim() ?? '', qty, price }
  })

  await tx(async () => {
    const inv = await q.one<Invoice>(`SELECT ${C.invoice()} FROM sales_invoices WHERE id = ? FOR UPDATE`, id)
    if (!inv) throw new Error('الفاتورة غير موجودة')
    if (inv.status === 'cancelled') throw new Error('لا يمكن تعديل فاتورة ملغاة')

    const oldItems = await q.all<InvoiceItem>(
      `SELECT ${C.salesItem()} FROM sales_items WHERE invoice_id = ? ORDER BY id LIMIT ${MAX.items + 1}`, id)
    if (oldItems.length > MAX.items) throw new Error('عدد أصناف الفاتورة أكبر من الحد المسموح لتعديلها')

    const oldNullNames = new Map<string, number>()
    for (const item of oldItems) {
      if (item.product_id === null) oldNullNames.set(item.name, (oldNullNames.get(item.name) ?? 0) + 1)
    }
    for (const item of wanted) {
      if (item.product_id === null) {
        const remaining = oldNullNames.get(item.name) ?? 0
        if (!item.name || remaining === 0) throw new Error('لا يمكن إضافة صنف غير مرتبط بالمخزون')
        oldNullNames.set(item.name, remaining - 1)
      }
    }

    const oldQty = new Map<number, number>()
    for (const item of oldItems) {
      if (item.product_id !== null) oldQty.set(item.product_id, (oldQty.get(item.product_id) ?? 0) + item.qty)
    }
    const ids = [...new Set([
      ...oldQty.keys(),
      ...wanted.flatMap((item) => item.product_id === null ? [] : [item.product_id]),
    ])].sort((a, b) => a - b)
    const products = ids.length
      ? await q.all<Pick<Product, 'id' | 'name' | 'qty' | 'cost'> & { deleted: number }>(
        `SELECT id, name, qty, cost, deleted FROM products WHERE id IN (SELECT value::int FROM jsonb_array_elements_text(?::text::jsonb)) ORDER BY id FOR UPDATE`,
        JSON.stringify(ids))
      : []
    const byId = new Map(products.map((product) => [product.id, product]))
    const originalProductIds = new Set(oldQty.keys())
    const newQty = new Map<number, number>()
    const oldCost = new Map<number, number>()
    for (const item of oldItems) {
      if (item.product_id !== null && !oldCost.has(item.product_id)) oldCost.set(item.product_id, item.cost)
    }
    const lines = wanted.map((item) => {
      if (item.product_id === null) {
        const old = oldItems.find((line) => line.product_id === null && line.name === item.name)
        if (!old) throw new Error('الصنف غير موجود')
        return { ...item, name: old.name, cost: old.cost, total: item.qty * item.price }
      }
      const product = byId.get(item.product_id)
      if (!product || (product.deleted && !originalProductIds.has(item.product_id))) throw new Error('صنف غير موجود أو محذوف')
      newQty.set(item.product_id, (newQty.get(item.product_id) ?? 0) + item.qty)
      return {
        ...item,
        name: product.name,
        cost: oldCost.get(item.product_id) ?? product.cost,
        total: item.qty * item.price,
      }
    })

    const changes: { product_id: number; change: number }[] = []
    for (const productId of ids) {
      const product = byId.get(productId)
      if (!product) throw new Error('الصنف غير موجود')
      const change = (oldQty.get(productId) ?? 0) - (newQty.get(productId) ?? 0)
      if (product.qty + change < 0 || product.qty + change > MAX_DB_INT) {
        throw new Error(`الكمية المتوفرة من «${product.name}» لا تكفي للتعديل`)
      }
      if (change) changes.push({ product_id: productId, change })
    }

    const subtotal = lines.reduce((sum, item) => sum + item.total, 0)
    if (!Number.isSafeInteger(subtotal) || subtotal > MAX_DB_INT || lines.some((item) => item.total > MAX_DB_INT)) {
      throw new Error('إجمالي الفاتورة غير صحيح')
    }
    const discount = Number(input.discount)
    if (!Number.isSafeInteger(discount) || discount < 0 || discount > MAX_DB_INT) throw new Error('الخصم غير صحيح')
    const appliedDiscount = Math.min(discount, subtotal)
    const vat = Math.round(((subtotal - appliedDiscount) * inv.vat_rate) / 100)
    const total = subtotal - appliedDiscount + vat
    if (!Number.isSafeInteger(total) || vat > MAX_DB_INT || total > MAX_DB_INT) throw new Error('إجمالي الفاتورة غير صحيح')
    if (total < inv.paid) throw new Error('لا يمكن أن يصبح إجمالي الفاتورة أقل من المبلغ المدفوع')

    let customerName = 'عميل نقدي'
    if (input.customer_id !== null) {
      if (!Number.isSafeInteger(input.customer_id) || input.customer_id <= 0) throw new Error('العميل غير صحيح')
      const customer = await q.one<{ name: string }>('SELECT name FROM customers WHERE id = ? LIMIT 1', input.customer_id)
      if (!customer) throw new Error('العميل غير موجود')
      customerName = customer.name
    }
    if (total > inv.paid && input.customer_id === null) throw new Error('المبلغ المتبقي يتطلب اختيار عميل')
    if (input.due_date !== null && !/^\d{4}-\d{2}-\d{2}$/.test(input.due_date)) throw new Error('تاريخ الاستحقاق غير صحيح')

    await q.run(`
      WITH delta AS (
        SELECT product_id, change FROM jsonb_to_recordset(?::text::jsonb) AS x(product_id int, change int)
      ), updated AS (
        UPDATE products p SET qty = p.qty + delta.change
        FROM delta WHERE p.id = delta.product_id
        RETURNING p.id
      )
      INSERT INTO stock_moves (product_id, change, reason, ref)
      SELECT delta.product_id, delta.change, 'sale_edit', ?::text
      FROM delta JOIN updated ON updated.id = delta.product_id`,
      JSON.stringify(changes), inv.number)
    await q.run('DELETE FROM sales_items WHERE invoice_id = ?', id)
    const itemJson = JSON.stringify(lines.map((item) => ({
      product_id: item.product_id, name: item.name, qty: item.qty, price: item.price, cost: item.cost, total: item.total,
    })))
    await q.run(`
      INSERT INTO sales_items (invoice_id, product_id, name, qty, price, cost, total)
      SELECT ?::int, product_id, name, qty, price, cost, total
      FROM jsonb_to_recordset(?::text::jsonb) AS x(product_id int, name text, qty int, price int, cost int, total int)`,
      id, itemJson)
    await q.run(`
      UPDATE sales_invoices
      SET customer_id = ?, customer_name = ?, channel = ?, subtotal = ?, discount = ?, vat = ?, total = ?,
          status = ?, due_date = ?, notes = ?
      WHERE id = ?`,
      input.customer_id, customerName, input.channel, subtotal, appliedDiscount, vat, total,
      statusFor(total, inv.paid), input.due_date || null, input.notes?.trim() || null, id)
  })
  return getInvoice(id)
}

export async function cancelInvoice(id: number) {
  await tx(async () => {
    const inv = await q.one<Invoice>(`SELECT ${C.invoice()} FROM sales_invoices WHERE id = ? FOR UPDATE`, id)
    if (!inv) throw new Error('الفاتورة غير موجودة')
    if (inv.status === 'cancelled') return
    const items = await q.all<InvoiceItem>(`SELECT ${C.salesItem()} FROM sales_items WHERE invoice_id = ? LIMIT ${MAX.items}`, id)
    // All the stock goes back in one statement.
    const back = JSON.stringify(items.filter((i) => i.product_id).map((i) => ({ product_id: i.product_id, qty: i.qty })))
    await q.run(`
      WITH per AS (
        SELECT product_id, SUM(qty)::int AS qty FROM jsonb_to_recordset(?::text::jsonb) AS x(product_id int, qty int) GROUP BY product_id
      ), stock AS (
        UPDATE products p SET qty = p.qty + per.qty FROM per WHERE p.id = per.product_id
      )
      INSERT INTO stock_moves (product_id, change, reason, ref) SELECT product_id, qty, 'cancel', ?::text FROM per`, back, inv.number)
    if (inv.paid > 0) {
      await q.run("INSERT INTO treasury (type, category, amount, description, ref) VALUES ('out', 'refund', ?, ?, ?)", inv.paid, `إلغاء فاتورة ${inv.number}`, inv.number)
    }
    await q.run("UPDATE sales_invoices SET status = 'cancelled' WHERE id = ?", id)
  })
  return getInvoice(id)
}
