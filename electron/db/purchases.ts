// Purchase orders from suppliers. Receiving an order adds its items to stock.
import { nowLocal } from './index'
import { q, tx } from './sql'
import { C, MAX } from './columns'
import type { NewPurchaseOrder, Product, PurchaseItem, PurchaseOrder, PurchaseOrderWithItems } from '../../shared/types'

const SELECT = `SELECT ${C.purchase('p')}, s.name AS supplier_name FROM purchase_orders p JOIN suppliers s ON s.id = p.supplier_id`

export async function listPurchases(filter: { status?: string } = {}): Promise<PurchaseOrder[]> {
  if (filter.status) return q.all<PurchaseOrder>(`${SELECT} WHERE p.status = ? ORDER BY p.id DESC LIMIT ${MAX.purchases}`, filter.status)
  return q.all<PurchaseOrder>(`${SELECT} ORDER BY p.id DESC LIMIT ${MAX.purchases}`)
}

export async function getPurchase(id: number): Promise<PurchaseOrderWithItems> {
  const po = await q.one<PurchaseOrder>(`${SELECT} WHERE p.id = ?`, id)
  if (!po) throw new Error('أمر الشراء غير موجود')
  const items = await q.all<PurchaseItem>(`SELECT ${C.purchaseItem()} FROM purchase_items WHERE order_id = ? ORDER BY id LIMIT ${MAX.items}`, id)
  return { ...po, items }
}

/** Lock the order row first (so two people can't receive or pay it at once), then read it. */
async function lockPurchase(id: number) {
  await q.one('SELECT id FROM purchase_orders WHERE id = ? FOR UPDATE', id)
  return getPurchase(id)
}

export async function createPurchase(input: NewPurchaseOrder): Promise<PurchaseOrderWithItems> {
  if (!input.items?.length) throw new Error('أمر الشراء فارغ')
  const id = await tx(async () => {
    // All products in one read, all items in one write: same cost for 1 line or 100.
    const ids = [...new Set(input.items.map((i) => Math.trunc(Number(i.product_id))))]
    const rows = await q.all<Pick<Product, 'id' | 'name'>>(
      `SELECT id, name FROM products WHERE id IN (SELECT value::int FROM jsonb_array_elements_text(?::text::jsonb)) LIMIT ${ids.length}`, JSON.stringify(ids))
    const byId = new Map(rows.map((r) => [r.id, r]))
    const lines = input.items.map((i) => {
      const p = byId.get(Math.trunc(Number(i.product_id)))
      if (!p) throw new Error('صنف غير موجود')
      const qty = Math.round(i.qty)
      if (qty <= 0) throw new Error(`كمية غير صحيحة للصنف «${p.name}»`)
      const cost = Math.round(i.cost)
      return { product_id: p.id, name: p.name, qty, cost, total: qty * cost }
    })
    const total = lines.reduce((s, l) => s + l.total, 0)
    const orderId = await q.insert('INSERT INTO purchase_orders (supplier_id, total, expected_date, notes) VALUES (?, ?, ?, ?)', input.supplier_id, total, input.expected_date || null, input.notes || null)
    await q.run(`
      WITH ins AS (
        INSERT INTO purchase_items (order_id, product_id, name, qty, cost, total)
        SELECT ?::int, product_id, name, qty, cost, total FROM jsonb_to_recordset(?::text::jsonb) AS x(product_id int, name text, qty int, cost int, total int)
      )
      UPDATE purchase_orders SET number = ? WHERE id = ?`, orderId, JSON.stringify(lines), `PO-${1000 + orderId}`, orderId)
    return orderId
  })
  return getPurchase(id)
}

/** Mark an order received: stock goes up, product cost is updated, optional payment goes out of the treasury. */
export async function receivePurchase(id: number, paid: number) {
  await tx(async () => {
    const po = await lockPurchase(id)
    if (po.status !== 'pending') throw new Error('أمر الشراء ليس قيد الانتظار')
    const pay = Math.max(0, Math.min(Math.round(paid) || 0, po.total))
    // Stock, latest cost and stock history for every line in one statement.
    const got = JSON.stringify(po.items.map((i) => ({ id: i.id, product_id: i.product_id, qty: i.qty, cost: i.cost })))
    await q.run(`
      WITH v AS (
        SELECT id, product_id, qty, cost FROM jsonb_to_recordset(?::text::jsonb) AS x(id int, product_id int, qty int, cost int)
      ), per AS (
        SELECT product_id, SUM(qty)::int AS qty, (ARRAY_AGG(cost ORDER BY id DESC))[1] AS cost FROM v GROUP BY product_id
      ), stock AS (
        UPDATE products p SET qty = p.qty + per.qty, cost = per.cost FROM per WHERE p.id = per.product_id
      )
      INSERT INTO stock_moves (product_id, change, reason, ref) SELECT product_id, qty, 'purchase', ?::text FROM per`, got, po.number)
    await q.run("UPDATE purchase_orders SET status = 'received', paid = ?, received_at = ? WHERE id = ?", pay, await nowLocal(), id)
    if (pay > 0) {
      await q.run("INSERT INTO treasury (type, category, amount, description, ref) VALUES ('out', 'purchase', ?, ?, ?)", pay, `دفعة للمورد ${po.supplier_name} - ${po.number}`, po.number)
    }
  })
  return getPurchase(id)
}

export async function payPurchase(id: number, amount: number) {
  await tx(async () => {
    const po = await lockPurchase(id)
    if (po.status !== 'received') throw new Error('يجب استلام أمر الشراء أولاً')
    const pay = Math.min(Math.round(amount), po.total - po.paid)
    if (!(pay > 0)) throw new Error('المبلغ غير صحيح')
    await q.run('UPDATE purchase_orders SET paid = paid + ? WHERE id = ?', pay, id)
    await q.run("INSERT INTO treasury (type, category, amount, description, ref) VALUES ('out', 'purchase', ?, ?, ?)", pay, `دفعة للمورد ${po.supplier_name} - ${po.number}`, po.number)
  })
  return getPurchase(id)
}

export async function cancelPurchase(id: number) {
  const po = await getPurchase(id)
  if (po.status !== 'pending') throw new Error('لا يمكن إلغاء أمر تم استلامه')
  await q.run("UPDATE purchase_orders SET status = 'cancelled' WHERE id = ? AND status = 'pending'", id)
  return getPurchase(id)
}
