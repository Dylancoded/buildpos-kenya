# BuildPOS Kenya

A local-first point-of-sale desktop application for Kenyan hardware, building-material, and furniture shops. BuildPOS uses the True Chaos reference palette: ink `#191815`, paper `#f2f0e8`, paper-deep `#e9e5da`, and signature red `#bb3d2c`.

## What it supports

- Fast barcode/SKU/product-name lookup and counter checkout with quantities, discounts, and a customer selector.
- Product catalogue with categories, variants, units, cost, sell price, tax class, barcode, stock-on-hand and reorder thresholds.
- KES sales with standard, zero-rated, and exempt product tax classes; cash, M-Pesa, card, customer-credit, and split tender recording.
- Customers, account balances, supplier records, single-product purchase receiving with purchase history, stock movements, return records, low-stock/overdue alerts, till shifts, staff PIN access and reports.
- Printable receipts, quotations, sale invoices and delivery notes from the desktop print dialog, with itemized discounts, tax, paid amount and balance; local photo/PDF uploads are available.

## Local desktop installation

The installed desktop client stores business data in MySQL. It does not need a hosted BuildPOS account or a cloud database. Install MySQL Server 8.0 or a compatible MySQL service on the same computer. The current desktop setup accepts localhost/loopback MySQL hosts only; multi-computer shared database access is not enabled. Keep the MySQL service running. On first launch, BuildPOS asks for the server host, port, database name, user, password, shop name, and the first owner PIN. The app tests the connection and creates missing tables for a new installation, then saves the connection details in the current operating-system user's application-data folder. It is not a schema-upgrade migration system: back up MySQL before updating versions, and apply any documented schema migration first.

Create a dedicated database and user rather than using MySQL's root account. For a local MySQL 8 installation, an administrator can use SQL similar to:

```sql
CREATE DATABASE buildpos CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'buildpos'@'localhost' IDENTIFIED BY 'replace-with-a-strong-password';
CREATE USER 'buildpos'@'127.0.0.1' IDENTIFIED BY 'replace-with-a-strong-password';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES
  ON buildpos.* TO 'buildpos'@'localhost';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES
  ON buildpos.* TO 'buildpos'@'127.0.0.1';
```

Use the same strong password for both local accounts. MySQL may identify a connection to `127.0.0.1` as `localhost`, so creating both account entries avoids a host-matching failure. If either account already exists, alter its password rather than creating it again. The local API binds to loopback and will not accept remote MySQL hosts. Do not expose MySQL directly to the public internet. Back up the database regularly with your normal MySQL backup process.

## Building installers from source

Requirements for building the app: Node.js 22+, pnpm 11+, and internet access to download the build dependencies. The installed shop computer does not need Node.js.

```bash
pnpm install
pnpm dev              # Browser preview with demo-only in-memory records
pnpm electron:dev     # Desktop app; opens first-run MySQL setup when not configured
pnpm dist:linux       # Linux AppImage in release/
pnpm dist:win         # Windows NSIS installer in release/ (build on Windows)
```

The browser preview is deliberately marked **Demo workspace** and does not write to a managed or production database. An installed app does not enable demo mode. The Linux installer can be generated on Linux; build the Windows installer on Windows for the most reliable packaging result.

## Hardware and payment notes

USB barcode scanners that type the scanned code into the focused search field work without a special driver. Receipts use the system print dialog, where the shop can select an attached 58 mm or 80 mm thermal printer and paper settings. Printer driver setup is performed by the operating system.

M-Pesa and card are tender types that the cashier can record with a reference. BuildPOS does **not** initiate STK Push, connect to a card processor, or settle funds. Return records store a refund method but do not issue cash/M-Pesa/card funds; the cashier must settle those refunds separately. An exchange return is recorded as a disposition; enter its replacement as a separate sale.

Credit sales require a named account customer with an assigned credit limit. Unpaid balances default to 30 days from sale unless the cashier sets another due date. Customer payments are allocated to the oldest outstanding invoices, and overdue accounts appear in the alerts panel.


The default standard VAT rate is 16%, and the shop can change it. Tax class is set per product so zero-rated and exempt items are not treated as standard-rated. KRA describes 16% as the general rate for taxable supplies other than zero-rated supplies and lists exempt supplies separately: [KRA — Value Added Tax](https://www.kra.go.ke/individual/filing-paying/types-of-taxes/value-added-tax). This application is not tax advice and does not integrate or certify eTIMS. Confirm your tax configuration and invoicing obligations with KRA or your tax adviser.
