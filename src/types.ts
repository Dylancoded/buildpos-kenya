export type TaxClass = 'standard' | 'zero' | 'exempt';
export type Tender = 'cash' | 'mpesa' | 'card' | 'credit';
export type Screen = 'overview' | 'checkout' | 'orders' | 'inventory' | 'customers' | 'suppliers' | 'purchases' | 'returns' | 'reports' | 'team' | 'settings';

export interface Product {
  id: number | string;
  sku: string;
  barcode?: string;
  name: string;
  category: string;
  variant?: string;
  unit: string;
  stock: number;
  reorderLevel: number;
  price: number;
  cost: number;
  taxClass: TaxClass;
  imageUrl?: string;
  active?: boolean;
}
export interface Customer { id: number | string; name: string; phone?: string; email?: string; balance: number; creditLimit?: number; }
export interface Supplier { id: number | string; name: string; phone?: string; email?: string; balance?: number; }
export interface Staff { id: number | string; name: string; role: string; active?: boolean; }
export interface SaleLine { id?: number | string; productId: number | string; name: string; sku: string; quantity: number; unit: string; unitPrice: number; cost: number; taxClass: TaxClass; }
export interface Sale { id: number | string; receiptNo?: string; invoiceNo?: string; documentType?: string; status?: string; customerName?: string; total: number; subtotal?: number; vat?: number; discount?: number; paid?: number; balance?: number; tax?: number; dueDate?: string; paymentMethod?: string; payments?: { method: string; amount: number; reference?: string }[]; createdAt?: string; items?: SaleLine[]; }
export interface Summary { todaySales?: number; todayOrders?: number; grossProfit?: number; lowStockCount?: number; salesTrend?: { label: string; value: number }[]; }
export interface BootstrapData {
  mode?: 'demo' | 'live'; demo?: boolean; shopName?: string; currency?: string;
  vatRate?: number; products?: Product[]; categories?: string[]; customers?: Customer[];
  suppliers?: Supplier[]; sales?: Sale[]; staff?: Staff[]; summary?: Summary;
  alerts?: { id?: string | number; title: string; detail?: string; level?: string }[];
  shift?: { id?: number | string; openedAt?: string; openingFloat?: number; status?: string } | null;
  user?: Staff | null; authRequired?: boolean; settings?: Record<string, unknown>;
}
