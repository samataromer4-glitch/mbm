export type RoleKey =
  | 'owner'
  | 'admin'
  | 'branch_manager'
  | 'cashier'
  | 'inventory_staff'
  | 'purchasing_staff'
  | 'accountant'
  | 'customer';

export type LocationType = 'central_warehouse' | 'branch_stock' | 'online_fulfillment' | 'transit' | 'damaged';

export type StockMovementType =
  | 'PURCHASE_RECEIPT'
  | 'POS_SALE'
  | 'ONLINE_RESERVE'
  | 'ONLINE_RELEASE'
  | 'ONLINE_FULFILL'
  | 'CUSTOMER_RETURN'
  | 'ADJUSTMENT'
  | 'TRANSFER_OUT'
  | 'TRANSFER_IN';

export type OnlineOrderStatus =
  | 'pending_payment'
  | 'paid'
  | 'needs_review'
  | 'processing'
  | 'ready'
  | 'fulfilled'
  | 'cancelled'
  | 'returned';

export type ZaadPaymentStatus =
  | 'pending'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'reversed';

export type TransferStatus = 'draft' | 'dispatched' | 'received' | 'cancelled';

export type PurchaseOrderStatus = 'draft' | 'approved' | 'partially_received' | 'received' | 'cancelled';

export type ExpenseStatus = 'draft' | 'submitted' | 'approved' | 'rejected' | 'posted';

export type AgingBucket = 'current' | '0-30' | '31-60' | '61-90' | '90+';

export interface ProductAlternateUnit {
  id: string;
  unitName: string;
  conversionFactorMilli: number;
  salePriceCents: number;
}

/**
 * Strict Public Storefront Product DTO.
 * Never includes costCents, margin, supplier info, branchIds, locationIds, or exact quantities.
 */
export interface PublicProductDTO {
  id: string;
  sku: string;
  barcode: string | null;
  name: string;
  description: string;
  categoryId: string;
  categoryName: string;
  baseUnit: string;
  salePriceCents: number;
  imageUrl: string | null;
  inStock: boolean;
  alternateUnits: ProductAlternateUnit[];
}

export interface PublicOrderItemDTO {
  productId: string;
  sku: string;
  productName: string;
  unitName: string;
  qtyMilli: number;
  unitPriceCents: number;
  lineTotalCents: number;
}

export interface PublicOrderStatusHistoryDTO {
  previousStatus: string | null;
  newStatus: string;
  reason: string | null;
  createdAt: string;
}

/**
 * Strict Public Order DTO.
 * Never includes branch_id, fulfillment_location_id, cost_cents, or internal staff notes.
 */
export interface PublicOrderDTO {
  orderNumber: string;
  status: OnlineOrderStatus;
  customerName: string;
  customerPhone: string;
  deliveryAddress: string;
  notes: string | null;
  subtotalCents: number;
  deliveryFeeCents: number;
  totalCents: number;
  paymentMethod: 'ZAAD';
  paymentRef: string;
  paymentStatus: ZaadPaymentStatus;
  providerTxId: string | null;
  items: PublicOrderItemDTO[];
  statusHistory: PublicOrderStatusHistoryDTO[];
  createdAt: string;
}

export interface AuthUserDTO {
  id: string;
  email: string;
  fullName: string;
  phone: string | null;
  role: RoleKey;
  roleName: string;
  permissions: string[];
  branchIds: string[];
  terminalIds: string[];
  mfaEnabled: boolean;
  customerId: string | null;
}

export interface JournalLineInput {
  accountId: string;
  accountCode?: string;
  accountName?: string;
  debitCents: number;
  creditCents: number;
  memo?: string;
}
