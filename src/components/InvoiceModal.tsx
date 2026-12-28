import { useEffect, useState } from 'react'
import { Printer, FileText, Ban, HandCoins, MessageCircle, Pencil, Plus, Trash2 } from 'lucide-react'
import { api } from '../lib/api'
import { useAuth } from '../lib/auth'
import { useLoad } from '../lib/hooks'
import { ProductImage } from './ProductImage'
import { calcTotals, fmt } from '../lib/money'
import { CHANNEL_LABEL, INVOICE_STATUS, METHOD_LABEL } from '../lib/labels'
import { Button, Field, Input, Modal, Money, MoneyInput, Select, Table, useAction } from './ui'
import { invoiceMessage, waLink, waNumber } from '../lib/whatsapp'
import { STOCK_CHANGED } from './StockAlerts'
import type { Channel, InvoiceUpdate, InvoiceWithItems, Settings } from '../../shared/types'

export function InvoiceModal({ id, onClose, onChange }: { id: number | null; onClose: () => void; onChange?: () => void }) {
  const canCancel = useAuth().can('invoices_cancel')
  const [inv, setInv] = useState<InvoiceWithItems | null>(null)
  const [payAmount, setPayAmount] = useState(0)
  const [editing, setEditing] = useState(false)
  const run = useAction()
  const [shop, setShop] = useState<Settings | null>(null)
  useEffect(() => { api.getSettings().then(setShop).catch(() => {}) }, [])

  useEffect(() => {
    setInv(null)
    setEditing(false)
    if (id) api.getInvoice(id).then((i) => { setInv(i); setPayAmount(i.total - i.paid) })
  }, [id])

  if (!id || !inv) return null
  const remaining = inv.total - inv.paid
  const update = (i: InvoiceWithItems | undefined) => {
    if (!i) return
    setInv(i)
    setPayAmount(i.total - i.paid)
    onChange?.()
  }

  const saveEdit = async (input: InvoiceUpdate) => {
    const updated = await run(() => api.updateInvoice(inv.id, input), 'تم تعديل الفاتورة')
    if (!updated) return
    update(updated)
    setEditing(false)
    window.dispatchEvent(new Event(STOCK_CHANGED))
  }

  return (
    <Modal title={`فاتورة ${inv.number}`} open onClose={onClose} width="max-w-2xl">
      {editing ? (
        <InvoiceEditor invoice={inv} onCancel={() => setEditing(false)} onSave={saveEdit} />
      ) : <>
      <div className="mb-4 grid grid-cols-2 lg:grid-cols-4 gap-3 text-sm">
        <div><div className="text-muted">العميل</div>{inv.customer_name}</div>
        <div><div className="text-muted">التاريخ</div><span className="num">{inv.created_at}</span></div>
        <div><div className="text-muted">النوع / الدفع</div>{CHANNEL_LABEL[inv.channel]} · {METHOD_LABEL[inv.payment_method]}</div>
        <div><div className="text-muted">الحالة</div><span className={INVOICE_STATUS[inv.status].cls}>{INVOICE_STATUS[inv.status].label}</span></div>
      </div>

      <Table head={['الصنف', 'الكمية', 'السعر', 'المجموع']}>
        {inv.items.map((i) => (
          <tr key={i.id}><td><div className="flex items-center gap-2">{!!i.has_image && <ProductImage id={i.product_id} hasImage className="h-8 w-8 shrink-0 rounded-md" iconSize={14} />}{i.name}</div></td><td className="num text-right">{i.qty}</td><td><Money v={i.price} /></td><td><Money v={i.total} /></td></tr>
        ))}
      </Table>

      <div className="mt-4 mr-auto w-full sm:w-72 space-y-1 text-sm">
        <Row label="المجموع" v={inv.subtotal} />
        {inv.discount > 0 && <Row label="الخصم" v={-inv.discount} />}
        {inv.vat > 0 && <Row label={`الضريبة ${inv.vat_rate}%`} v={inv.vat} />}
        <Row label="الإجمالي" v={inv.total} bold />
        <Row label="المدفوع" v={inv.paid} />
        {remaining > 0 && inv.status !== 'cancelled' && <Row label="المتبقي" v={remaining} className="text-rose-600" />}
      </div>

      {remaining > 0 && inv.status !== 'cancelled' && (
        <div className="mt-4 flex items-end gap-2 rounded-lg border border-line bg-panel-2/50 p-3">
          <Field label="تحصيل دفعة (ر.ع)" className="flex-1">
            <MoneyInput value={payAmount} onChange={setPayAmount} />
          </Field>
          <Button variant="success" onClick={async () => update(await run(() => api.payInvoice(inv.id, payAmount), 'تم تسجيل الدفعة'))}>
            <HandCoins size={16} /> تحصيل
          </Button>
        </div>
      )}

      <div className="mt-5 flex flex-wrap justify-between gap-2">
        <div className="flex gap-2">
          <Button onClick={() => run(() => api.printInvoice(inv.id))}><Printer size={16} /> طباعة</Button>
          <Button variant="ghost" onClick={() => run(() => api.printInvoice(inv.id, { paper: '80mm', pdf: true }))}><FileText size={16} /> PDF حراري</Button>
          <Button variant="ghost" onClick={() => run(() => api.printInvoice(inv.id, { paper: 'A4', pdf: true }))}><FileText size={16} /> PDF A4</Button>
          <Button variant="ghost" className="text-emerald-700" onClick={() => {
            let num = waNumber(inv.customer_phone)
            if (!num) {
              const typed = prompt('رقم واتساب العميل:', inv.customer_phone ?? '')
              if (typed === null) return
              num = waNumber(typed)
              if (!num) return alert('رقم الهاتف غير صحيح')
            }
            if (shop) window.open(waLink(num, invoiceMessage(inv, shop)), '_blank', 'noopener')
          }}><MessageCircle size={16} /> واتساب</Button>
        </div>
        <div className="flex gap-2">
          {inv.status !== 'cancelled' && <Button variant="soft" onClick={() => setEditing(true)}><Pencil size={16} /> تعديل</Button>}
          {inv.status !== 'cancelled' && canCancel && (
            <Button variant="danger" onClick={async () => {
              if (!confirm(`إلغاء الفاتورة ${inv.number}؟ سيتم إرجاع الكميات للمخزون واسترجاع المبلغ المدفوع.`)) return
              update(await run(() => api.cancelInvoice(inv.id), 'تم إلغاء الفاتورة'))
              window.dispatchEvent(new Event(STOCK_CHANGED))
            }}><Ban size={16} /> إلغاء الفاتورة</Button>
          )}
        </div>
      </div>
      </>}
    </Modal>
  )
}

type EditLine = { key: string; product_id: number | null; name: string; qty: number; price: number }

function InvoiceEditor({ invoice, onCancel, onSave }: {
  invoice: InvoiceWithItems
  onCancel: () => void
  onSave: (input: InvoiceUpdate) => Promise<void>
}) {
  const products = useLoad(() => api.listProducts())
  const customers = useLoad(() => api.listCustomers())
  const [customerId, setCustomerId] = useState(invoice.customer_id === null ? '' : String(invoice.customer_id))
  const [channel, setChannel] = useState<Channel>(invoice.channel)
  const [items, setItems] = useState<EditLine[]>(() => invoice.items.map((item, index) => ({
    key: `line-${item.id}-${index}`,
    product_id: item.product_id,
    name: item.name,
    qty: item.qty,
    price: item.price,
  })))
  const [discount, setDiscount] = useState(invoice.discount)
  const [dueDate, setDueDate] = useState(invoice.due_date ?? '')
  const [notes, setNotes] = useState(invoice.notes ?? '')
  const [productToAdd, setProductToAdd] = useState('')
  const [saving, setSaving] = useState(false)
  const subtotal = items.reduce((sum, item) => sum + item.qty * item.price, 0)
  const totals = calcTotals(subtotal, discount, invoice.vat_rate)
  const needsCustomer = totals.total > invoice.paid && !customerId
  const belowPaid = totals.total < invoice.paid

  const addProduct = () => {
    const product = products.data?.find((item) => item.id === Number(productToAdd))
    if (!product) return
    setItems((current) => {
      const existing = current.find((item) => item.product_id === product.id)
      if (existing) return current.map((item) => item === existing ? { ...item, qty: item.qty + 1 } : item)
      const price = channel === 'wholesale' && product.wholesale_price > 0 ? product.wholesale_price : product.price
      return [...current, { key: `product-${product.id}`, product_id: product.id, name: product.name, qty: 1, price }]
    })
    setProductToAdd('')
  }

  const save = async (event: React.FormEvent) => {
    event.preventDefault()
    if (belowPaid || needsCustomer || !items.length || items.some((item) => item.qty <= 0)) return
    setSaving(true)
    try {
      await onSave({
        customer_id: customerId ? Number(customerId) : null,
        channel,
        items: items.map(({ product_id, name, qty, price }) => ({ product_id, name, qty, price })),
        discount,
        due_date: dueDate || null,
        notes: notes.trim() || null,
      })
    } finally {
      setSaving(false)
    }
  }

  return (
    <form onSubmit={save} className="space-y-4">
      <p className="rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-800">
        تعديل الفاتورة يحدّث المخزون تلقائياً. المبلغ المدفوع وطريقة الدفع ورقم وتاريخ الفاتورة تبقى كما هي.
      </p>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <Field label="العميل">
          <Select value={customerId} onChange={(event) => setCustomerId(event.target.value)}>
            <option value="">عميل نقدي</option>
            {customers.data?.map((customer) => <option key={customer.id} value={customer.id}>{customer.name}</option>)}
          </Select>
        </Field>
        <Field label="نوع البيع">
          <Select value={channel} onChange={(event) => setChannel(event.target.value as Channel)}>
            {Object.entries(CHANNEL_LABEL).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </Select>
        </Field>
      </div>

      <div className="flex gap-2">
        <Select value={productToAdd} onChange={(event) => setProductToAdd(event.target.value)} aria-label="إضافة صنف">
          <option value="">اختر صنفاً لإضافته</option>
          {products.data?.map((product) => <option key={product.id} value={product.id}>{product.name} · {fmt(product.price)}</option>)}
        </Select>
        <Button type="button" variant="soft" disabled={!productToAdd} onClick={addProduct}><Plus size={16} /> إضافة</Button>
      </div>
      {products.error && <p className="text-sm text-rose-600">{products.error}</p>}
      {customers.error && <p className="text-sm text-rose-600">{customers.error}</p>}
      <Table head={['الصنف', 'الكمية', 'السعر', '']} empty="أضف صنفاً واحداً على الأقل">
        {items.map((item) => (
          <tr key={item.key}>
            <td>{item.name}</td>
            <td><Input className="num w-20" type="number" min={1} step={1} value={item.qty}
              onChange={(event) => setItems((current) => current.map((line) => line.key === item.key ? { ...line, qty: Number(event.target.value) } : line))} /></td>
            <td><MoneyInput className="w-28" value={item.price}
              onChange={(price) => setItems((current) => current.map((line) => line.key === item.key ? { ...line, price } : line))} /></td>
            <td><button type="button" title={`حذف ${item.name}`} className="rounded-lg p-1.5 text-rose-600 hover:bg-rose-50"
              onClick={() => setItems((current) => current.filter((line) => line.key !== item.key))}><Trash2 size={16} /></button></td>
          </tr>
        ))}
      </Table>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <Field label="الخصم (ر.ع)"><MoneyInput value={discount} onChange={setDiscount} /></Field>
        <Field label="تاريخ الاستحقاق"><Input type="date" value={dueDate} onChange={(event) => setDueDate(event.target.value)} /></Field>
        <Field label="ملاحظات" className="sm:col-span-2"><Input value={notes} onChange={(event) => setNotes(event.target.value)} /></Field>
      </div>
      <div className="space-y-1 rounded-xl bg-slate-50 p-3 text-sm">
        <Row label="المجموع" v={subtotal} />
        {discount > 0 && <Row label="الخصم" v={-Math.min(discount, subtotal)} />}
        {invoice.vat_rate > 0 && <Row label={`الضريبة ${invoice.vat_rate}%`} v={totals.vat} />}
        <Row label="الإجمالي الجديد" v={totals.total} bold />
        <Row label="المدفوع (لن يتغير)" v={invoice.paid} />
      </div>
      {belowPaid && <p className="text-sm text-rose-600">لا يمكن أن يكون الإجمالي أقل من المبلغ المدفوع.</p>}
      {needsCustomer && <p className="text-sm text-rose-600">اختر عميلاً إذا بقي مبلغ مستحق بعد التعديل.</p>}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onCancel}>رجوع</Button>
        <Button type="submit" disabled={saving || !products.data || !customers.data || belowPaid || needsCustomer || !items.length || items.some((item) => item.qty <= 0)}>
          {saving ? 'جارٍ الحفظ…' : 'حفظ التعديلات'}
        </Button>
      </div>
    </form>
  )
}

function Row({ label, v, bold, className = '' }: { label: string; v: number; bold?: boolean; className?: string }) {
  return (
    <div className={`flex justify-between ${bold ? 'border-t border-line pt-1 text-base font-bold' : ''} ${className}`}>
      <span>{label}</span><span className="num">{fmt(v)}</span>
    </div>
  )
}
