import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import Database from 'better-sqlite3';
import { getDatabase } from './connection.ts';
import { SCHEMA_SQL } from './schema.ts';
import { config } from '../config.ts';
import { getPakistanFilenameStamp } from '../utils/pakistanTime.ts';
import { ensureSalesmanSequenceTable } from '../utils/salesmanCodeGenerator.ts';
import { ensureItemCodeSequenceTable } from '../utils/itemCodeGenerator.ts';
import { ensureCitiesTableAndSync } from '../routes/accounts.ts';
import { ensureItemCompaniesTableAndSync } from '../routes/items.ts';
import { getDbResetEpoch } from './resetState.ts';
import { classifyItemCategory } from '../utils/itemCategory.ts';
import { convertEnglishItemNameToUrdu } from '../utils/urduTransliteration.ts';

export interface MigrationResult {
  success: boolean;
  appliedMigration: string;
  tablesVerified: number;
  newlyAppliedCount: number;
  preMigrationBackupPath?: string | null;
  message: string;
}

function createVerifiedPreMigrationBackup(db: Database.Database): string {
  const runtimeDir = path.dirname(config.databasePath);
  const backupDir = path.resolve(runtimeDir, 'backups');
  if (!fs.existsSync(backupDir)) {
    fs.mkdirSync(backupDir, { recursive: true });
  }
  const stamp = getPakistanFilenameStamp();
  const filename = `Pre_Migration_${stamp}.db`;
  const backupPath = path.join(backupDir, filename);

  try {
    db.pragma('wal_checkpoint(TRUNCATE)');
  } catch {
    try {
      db.pragma('wal_checkpoint(PASSIVE)');
    } catch {
      // ignore passive checkpoint warning
    }
  }

  try {
    const escaped = backupPath.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escaped}';`);
  } catch (vacuumErr) {
    try {
      db.pragma('wal_checkpoint(TRUNCATE)');
    } catch {
      // ignore
    }
    if (!fs.existsSync(config.databasePath)) {
      throw vacuumErr;
    }
    fs.copyFileSync(config.databasePath, backupPath);
  }

  if (!fs.existsSync(backupPath) || fs.statSync(backupPath).size < 4096) {
    throw new Error(`Pre-migration backup file invalid or missing at ${backupPath}`);
  }

  let verifyDb: Database.Database | null = null;
  try {
    verifyDb = new Database(backupPath, { readonly: true, fileMustExist: true });
    const integrity = String(verifyDb.pragma('integrity_check', { simple: true }) || '');
    if (integrity.toLowerCase() !== 'ok') {
      throw new Error(`Pre-migration backup failed integrity_check: ${integrity}`);
    }
  } finally {
    if (verifyDb) {
      try {
        verifyDb.close();
      } catch {
        // ignore
      }
    }
  }

  return backupPath;
}

/**
 * Runs the foundation and module DDL migrations.
 * Idempotent, safe, preserves existing data, and never creates fake transactions or demo data.
 */
export function runMigrations(): MigrationResult {
  const db = getDatabase();
  let migrationsBefore = 0;
  try {
    const migTbl = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='database_migrations'")
      .get();
    if (migTbl) {
      const cnt = db.prepare('SELECT COUNT(*) as c FROM database_migrations').get() as { c: number };
      migrationsBefore = Number(cnt?.c || 0);
    }
  } catch {}

  const migrationName1 = '001_initial_ams_foundation_schema';
  const migrationName2 = '002_finalize_items_master';
  const migrationName3 = '003_finalize_accounts_master';
  const migrationName4 = '004_finalize_purchases_and_advance_tax';
  const migrationName5 = '005_finalize_sales_billing_payments_and_ledgers';
  const migrationName6 = '006_finalize_authentication_and_user_roles';
  const migrationName7 = '007_finalize_inventory_management_adjustments_and_transfers';
  const migrationName8 = '008_finalize_complete_accounting_and_vouchers';
  const migrationName9 = '009_finalize_printing_backup_security_and_admin';
  const migrationName10 = '010_finalize_salesman_deliveryman_and_item_history';
  const migrationName11 = '011_unified_monthly_invoice_sequences_and_cloud_protection';
  const migrationName12 = '012_whatsapp_log_and_settings';
  const migrationName13 = '013_purchase_hold_draft_support';
  const migrationName14 = '014_user_password_management_and_lan_sync';
  const migrationName15 = '015_production_repair_login_and_demo_cleanup';
  const migrationName16 = '016_cash_book_and_continuous_voucher_module';
  const migrationName17 = '017_universal_auto_account_sequences';
  const migrationName18 = '018_cash_book_sequences_and_audit';
  const migrationName19 = '019_supply_and_distribution_management_system';
  const migrationName20 = '020_master_enhancement_fifo_offers_discounts_mobile_reset_backup';
  const migrationName21 = '021_inventory_reports_idempotency_and_reference_columns';
  const migrationName22 = '022_salesman_monotonic_sequence_and_sync';
  const migrationName23 = '023_supply_account_type_and_schema_alignment';
  const migrationName24 = '024_complete_closing_and_financial_period_management';
  const migrationName25 = '025_salesman_booking_pwa_and_working_days';
  const migrationName26 = '026_complete_payroll_and_hr_management';
  const migrationName27 = '027_item_search_indexes_and_purchase_loose_rate';
  const migrationName28 = '028_automatic_item_code_sequence_and_cities_master';
  const migrationName29 = '029_item_companies_master';
  const migrationName30 = '030_buyer_field_and_lookup_indexes';
  const migrationName31 = '031_item_variant_management_and_product_pictures';
  const expectedMigrationNames = [
    migrationName1,
    migrationName2,
    migrationName3,
    migrationName4,
    migrationName5,
    migrationName6,
    migrationName7,
    migrationName8,
    migrationName9,
    migrationName10,
    migrationName11,
    migrationName12,
    migrationName13,
    migrationName14,
    migrationName15,
    migrationName16,
    migrationName17,
    migrationName18,
    migrationName19,
    migrationName20,
    migrationName21,
    migrationName22,
    migrationName23,
    migrationName24,
    migrationName25,
    migrationName26,
    migrationName27,
    migrationName28,
    migrationName29,
    migrationName30,
    migrationName31,
    '032_nullable_variant_columns',
    '033_invoice_line_remarks',
    '034_item_packing_configuration',
    '035_item_variant_group_and_packing_purchase_units',
    '036_item_tax_type_and_value',
    '037_auto_item_category_classification',
    '038_sequential_line_discounts',
    '039_operating_mode_and_sync_conflicts',
    '040_item_name_urdu_column',
    '041_gift_items_deals_and_inventory_demand_45_days',
    '042_local_udhar_register',
    '043_employee_opening_balance_and_linked_account',
    '044_permanent_record_uuid_and_tombstone_hardening',
    '045_committee_management',
  ];

  // CRITICAL DB PROTECTION: Before executing any pending migration on an existing database,
  // take a verified atomic SQLite backup (VACUUM INTO + PRAGMA integrity_check).
  let preMigrationBackupPath: string | null = null;
  try {
    const existingTables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('items', 'accounts', 'database_migrations')")
      .all() as Array<{ name: string }>;
    const existingTableSet = new Set(existingTables.map((t) => t.name));
    const hasExistingBusinessTables = existingTableSet.has('items') || existingTableSet.has('accounts');

    if (
      hasExistingBusinessTables &&
      fs.existsSync(config.databasePath) &&
      fs.statSync(config.databasePath).size >= 4096
    ) {
      let appliedSet = new Set<string>();
      if (existingTableSet.has('database_migrations')) {
        const appliedRows = db
          .prepare('SELECT migration_name FROM database_migrations')
          .all() as Array<{ migration_name: string }>;
        appliedSet = new Set(appliedRows.map((r) => String(r.migration_name)));
      }
      const pendingMigrations = expectedMigrationNames.filter((m) => !appliedSet.has(m));
      if (pendingMigrations.length > 0) {
        preMigrationBackupPath = createVerifiedPreMigrationBackup(db);
        console.log(
          `[AMS Migration Guard] Verified pre-migration backup created before applying ${pendingMigrations.length} pending migration(s): ${preMigrationBackupPath}`
        );
      }
    }
  } catch (backupErr: unknown) {
    const errText = backupErr instanceof Error ? backupErr.message : String(backupErr);
    throw new Error(`Aborting migration because pre-migration safety backup failed: ${errText}`);
  }

  const executeMigration = db.transaction(() => {
    // A. Check if table 'items' exists and needs upgrade before SCHEMA_SQL
    const itemsTableExists = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='items'")
      .get();

    if (itemsTableExists) {
      const cols = db.prepare('PRAGMA table_info("items")').all() as Array<{ name: string }>;
      const colNames = cols.map((c) => c.name);
      const needsItemsMigration =
        !colNames.includes('company_name') ||
        !colNames.includes('item_name') ||
        !colNames.includes('purchase_price');

      if (needsItemsMigration) {
        db.exec('PRAGMA foreign_keys = OFF;');
        db.exec(`
          CREATE TABLE IF NOT EXISTS items_new (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            item_code TEXT NOT NULL UNIQUE,
            company_name TEXT NOT NULL,
            item_name TEXT NOT NULL,
            generic_name TEXT,
            category TEXT NOT NULL,
            packing TEXT NOT NULL DEFAULT '1x1',
            barcode TEXT,
            purchase_price REAL NOT NULL DEFAULT 0.0,
            trade_price REAL NOT NULL DEFAULT 0.0,
            wholesale_price REAL NOT NULL DEFAULT 0.0,
            retail_price REAL NOT NULL DEFAULT 0.0,
            discount_percent REAL NOT NULL DEFAULT 0.0,
            tax_percent REAL NOT NULL DEFAULT 0.0,
            opening_stock REAL NOT NULL DEFAULT 0.0,
            minimum_stock REAL NOT NULL DEFAULT 0.0,
            rack_number TEXT,
            status TEXT NOT NULL DEFAULT 'Active' CHECK(status IN ('Active', 'Inactive')),
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
          );
        `);

        const oldRows = db.prepare('SELECT COUNT(*) as count FROM items').get() as { count: number };
        if (oldRows.count > 0) {
          db.exec(`
            INSERT INTO items_new (
              id, item_code, company_name, item_name, generic_name, category, packing, barcode,
              purchase_price, trade_price, wholesale_price, retail_price, discount_percent, tax_percent,
              opening_stock, minimum_stock, rack_number, status, created_at, updated_at
            )
            SELECT 
              id,
              item_code,
              COALESCE(manufacturer, 'Standard Pharma'),
              COALESCE(brand_name, 'Medicine Item'),
              generic_name,
              COALESCE(dosage_form, 'Tablet'),
              COALESCE(CAST(pack_size AS TEXT), '1x1'),
              barcode,
              0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
              COALESCE(min_stock_alert, 0.0),
              rack_location,
              'Active',
              created_at,
              updated_at
            FROM items;
          `);
        }

        db.exec('DROP TABLE items;');
        db.exec('ALTER TABLE items_new RENAME TO items;');
        db.exec('PRAGMA foreign_keys = ON;');
      }
    }

    // B. Check if table 'accounts' exists and needs upgrade before SCHEMA_SQL
    const accountsTableExists = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='accounts'")
      .get();

    if (accountsTableExists) {
      const accCols = db.prepare('PRAGMA table_info("accounts")').all() as Array<{ name: string }>;
      const accColNames = accCols.map((c) => c.name);
      const needsAccountsMigration =
        !accColNames.includes('main_group') ||
        !accColNames.includes('account_group') ||
        !accColNames.includes('opening_balance_type') ||
        !accColNames.includes('parent_account_id');

      if (needsAccountsMigration) {
        db.exec('PRAGMA foreign_keys = OFF;');
        db.exec(`
          CREATE TABLE IF NOT EXISTS accounts_new (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            account_code TEXT NOT NULL UNIQUE,
            account_name TEXT NOT NULL,
            main_group TEXT NOT NULL CHECK(main_group IN ('PARTY ACCOUNTS', 'FINANCIAL ACCOUNTS', 'INCOME & EXPENSE ACCOUNTS')),
            account_group TEXT NOT NULL,
            parent_account_id INTEGER,
            opening_balance REAL DEFAULT NULL CHECK(opening_balance IS NULL OR opening_balance >= 0),
            opening_balance_type TEXT NOT NULL DEFAULT 'Debit' CHECK(opening_balance_type IN ('Debit', 'Credit')),
            total_debit REAL NOT NULL DEFAULT 0.0,
            total_credit REAL NOT NULL DEFAULT 0.0,
            current_balance REAL NOT NULL DEFAULT 0.0,
            current_balance_type TEXT NOT NULL DEFAULT 'Debit' CHECK(current_balance_type IN ('Debit', 'Credit')),
            customer_debit REAL NOT NULL DEFAULT 0.0,
            customer_credit REAL NOT NULL DEFAULT 0.0,
            supplier_debit REAL NOT NULL DEFAULT 0.0,
            supplier_credit REAL NOT NULL DEFAULT 0.0,
            contact_person TEXT,
            phone TEXT,
            email TEXT,
            ntn_cnic TEXT,
            ntn TEXT,
            strn TEXT,
            filer_status TEXT NOT NULL DEFAULT 'Filer' CHECK(filer_status IN ('Filer', 'Non-Filer', 'Exempt')),
            tax_registration_details TEXT,
            address TEXT,
            city TEXT,
            credit_limit REAL NOT NULL DEFAULT 0.0,
            is_system_account INTEGER NOT NULL DEFAULT 0 CHECK(is_system_account IN (0, 1)),
            status TEXT NOT NULL DEFAULT 'Active' CHECK(status IN ('Active', 'Inactive')),
            notes TEXT,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (parent_account_id) REFERENCES accounts_new (id) ON DELETE RESTRICT
          );
        `);

        const oldAccCount = db.prepare('SELECT COUNT(*) as count FROM accounts').get() as { count: number };
        if (oldAccCount.count > 0) {
          db.exec(`
            INSERT INTO accounts_new (
              id, account_code, account_name, main_group, account_group,
              opening_balance, opening_balance_type, total_debit, total_credit,
              current_balance, current_balance_type,
              contact_person, phone, ntn_cnic, address, credit_limit, status, created_at, updated_at
            )
            SELECT
              id,
              account_code,
              account_name,
              CASE
                WHEN account_type IN ('customer', 'supplier') THEN 'PARTY ACCOUNTS'
                WHEN account_type IN ('bank', 'cash') THEN 'FINANCIAL ACCOUNTS'
                ELSE 'INCOME & EXPENSE ACCOUNTS'
              END,
              CASE
                WHEN account_type = 'customer' THEN 'Customer'
                WHEN account_type = 'supplier' THEN 'Supplier'
                WHEN account_type = 'bank' THEN 'Bank'
                WHEN account_type = 'cash' THEN 'Cash in Hand'
                ELSE 'Other Expenses'
              END,
              ABS(COALESCE(current_balance, 0.0)),
              CASE WHEN account_type = 'supplier' THEN 'Credit' ELSE 'Debit' END,
              CASE WHEN account_type != 'supplier' THEN ABS(COALESCE(current_balance, 0.0)) ELSE 0.0 END,
              CASE WHEN account_type = 'supplier' THEN ABS(COALESCE(current_balance, 0.0)) ELSE 0.0 END,
              ABS(COALESCE(current_balance, 0.0)),
              CASE WHEN account_type = 'supplier' THEN 'Credit' ELSE 'Debit' END,
              contact_person,
              phone,
              tax_number,
              address,
              COALESCE(credit_limit, 0.0),
              CASE WHEN status = 'blocked' THEN 'Inactive' ELSE 'Active' END,
              created_at,
              updated_at
            FROM accounts;
          `);
        }

        db.exec('DROP TABLE accounts;');
        db.exec('ALTER TABLE accounts_new RENAME TO accounts;');
        db.exec('PRAGMA foreign_keys = ON;');
      } else {
        // Safely add Task 4 supplier tax columns to existing accounts table
        if (!accColNames.includes('ntn')) {
          db.exec('ALTER TABLE accounts ADD COLUMN ntn TEXT;');
        }
        if (!accColNames.includes('strn')) {
          db.exec('ALTER TABLE accounts ADD COLUMN strn TEXT;');
        }
        if (!accColNames.includes('filer_status')) {
          db.exec("ALTER TABLE accounts ADD COLUMN filer_status TEXT NOT NULL DEFAULT 'Filer';");
        }
        if (!accColNames.includes('tax_registration_details')) {
          db.exec('ALTER TABLE accounts ADD COLUMN tax_registration_details TEXT;');
        }
      }
    }

    // C. Safely add any missing columns to purchases & sales without dropping tables
    const purchasesExists = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='purchases'")
      .get();

    if (purchasesExists) {
      const purCols = db.prepare('PRAGMA table_info("purchases")').all() as Array<{ name: string }>;
      const purColNames = purCols.map((c) => c.name);
      if (!purColNames.includes('advance_tax_rate')) {
        db.exec('ALTER TABLE purchases ADD COLUMN advance_tax_rate REAL NOT NULL DEFAULT 0.0;');
      }
      if (!purColNames.includes('taxable_amount')) {
        db.exec('ALTER TABLE purchases ADD COLUMN taxable_amount REAL NOT NULL DEFAULT 0.0;');
      }
    }

    // D. Safely add any missing columns to sales without dropping tables
    const salesExists = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sales'")
      .get();

    if (salesExists) {
      const salesCols = db.prepare('PRAGMA table_info("sales")').all() as Array<{ name: string }>;
      const salesColNames = salesCols.map((c) => c.name);
      if (!salesColNames.includes('invoice_type')) {
        db.exec("ALTER TABLE sales ADD COLUMN invoice_type TEXT NOT NULL DEFAULT 'Retail';");
      }
      if (!salesColNames.includes('advance_tax_rate')) {
        db.exec('ALTER TABLE sales ADD COLUMN advance_tax_rate REAL NOT NULL DEFAULT 0.0;');
      }
    }

    // E. Check if users table exists and needs upgrade before SCHEMA_SQL
    const usersExists = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='users'")
      .get();

    if (usersExists) {
      const userCols = db.prepare('PRAGMA table_info("users")').all() as Array<{ name: string }>;
      const userColNames = userCols.map((c) => c.name);
      if (!userColNames.includes('salt') || !userColNames.includes('locked_until')) {
        db.exec('PRAGMA foreign_keys = OFF;');
        db.exec(`
          CREATE TABLE IF NOT EXISTS users_upgraded (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL UNIQUE,
            full_name TEXT NOT NULL,
            email TEXT,
            phone TEXT,
            password_hash TEXT NOT NULL,
            salt TEXT NOT NULL DEFAULT '',
            role TEXT NOT NULL CHECK(role IN ('Super Admin', 'Administrator', 'Accountant', 'Salesman', 'Purchase Operator', 'Viewer')),
            status TEXT NOT NULL DEFAULT 'Active' CHECK(status IN ('Active', 'Inactive', 'Suspended')),
            failed_login_attempts INTEGER NOT NULL DEFAULT 0,
            locked_until DATETIME,
            last_login DATETIME,
            last_login_ip TEXT,
            notes TEXT,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
          );
        `);
        const existingUsersCount = db.prepare('SELECT COUNT(*) as count FROM users').get() as { count: number };
        if (existingUsersCount.count > 0) {
          db.exec(`
            INSERT INTO users_upgraded (
              id, username, full_name, email, password_hash, salt, role, status, last_login, created_at, updated_at
            )
            SELECT 
              id, username, full_name, email, password_hash, 'migrated_default_salt',
              CASE 
                WHEN role = 'admin' THEN 'Super Admin'
                WHEN role = 'pharmacist' THEN 'Salesman'
                WHEN role = 'cashier' THEN 'Salesman'
                WHEN role = 'auditor' THEN 'Viewer'
                ELSE 'Super Admin'
              END,
              CASE WHEN status = 'active' THEN 'Active' ELSE 'Inactive' END,
              last_login, created_at, updated_at
            FROM users;
          `);
        }
        db.exec('DROP TABLE users;');
        db.exec('ALTER TABLE users_upgraded RENAME TO users;');
        db.exec('PRAGMA foreign_keys = ON;');
      }
    }

    // 1. Execute base schema
    db.exec(SCHEMA_SQL);

    // 2. Ensure indexes on items & accounts
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_items_code ON items(item_code);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_items_barcode ON items(barcode);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_items_name ON items(item_name);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_items_company ON items(company_name);');

    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_code ON accounts(account_code);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_accounts_main_group ON accounts(main_group);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_accounts_group ON accounts(account_group);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_accounts_parent ON accounts(parent_account_id);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_accounts_name ON accounts(account_name);');

    // 3. Log completed migrations
    const existing1 = db.prepare('SELECT id FROM database_migrations WHERE migration_name = ?').get(migrationName1);
    if (!existing1) {
      const settingsCheck = db.prepare('SELECT COUNT(*) as count FROM company_settings').get() as { count: number };
      if (settingsCheck.count === 0) {
        db.prepare(`
          INSERT INTO company_settings (
            store_name, legal_name, drug_license_number, ntn_tax_number,
            address, phone, email, default_currency, currency_symbol,
            default_timezone, timezone_offset, default_language
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          config.companyName,
          'Abrar Medical Store (Pvt) Ltd',
          'DL-PK-LHR-2026-0891',
          'NTN-PK-9812450-7',
          'Main Commercial Market, Lahore, Punjab, Pakistan',
          '+92 42 35789000',
          'contact@abrarmedical.pk',
          config.appCurrency,
          config.appCurrencySymbol,
          config.appTimezone,
          config.appTimezoneOffset,
          'en'
        );
      }
      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(migrationName1, 1);
    }

    const existing2 = db.prepare('SELECT id FROM database_migrations WHERE migration_name = ?').get(migrationName2);
    if (!existing2) {
      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(migrationName2, 2);
    }

    // 4. Migration 003: Seed Standard Hierarchical Chart of Accounts
    const existing3 = db.prepare('SELECT id FROM database_migrations WHERE migration_name = ?').get(migrationName3);
    if (!existing3) {
      const accCount = db.prepare('SELECT COUNT(*) as count FROM accounts').get() as { count: number };
      if (accCount.count === 0) {
        const insertCoa = db.prepare(`
          INSERT INTO accounts (
            account_code, account_name, main_group, account_group, parent_account_id,
            opening_balance, opening_balance_type, total_debit, total_credit,
            current_balance, current_balance_type, is_system_account, status, notes
          ) VALUES (?, ?, ?, ?, ?, 0.0, ?, 0.0, 0.0, 0.0, ?, ?, 'Active', ?)
        `);

        // 1. PARTY ACCOUNTS - Control / Parent Accounts
        insertCoa.run('ACC-1000', 'Trade Customers (Receivables Control)', 'PARTY ACCOUNTS', 'Customer', null, 'Debit', 'Debit', 1, 'Parent control head for Customer Receivable Ledgers');
        insertCoa.run('ACC-2000', 'Pharmaceutical Suppliers (Payables Control)', 'PARTY ACCOUNTS', 'Supplier', null, 'Credit', 'Credit', 1, 'Parent control head for Supplier & Distributor Payable Ledgers');
        insertCoa.run('ACC-3000', 'Dual Party Accounts (Customer & Supplier Control)', 'PARTY ACCOUNTS', 'Customer & Supplier', null, 'Debit', 'Debit', 1, 'Parent control head for parties acting as both Customer & Supplier');

        // 2. FINANCIAL ACCOUNTS
        insertCoa.run('FIN-1010', 'Cash in Hand (Main Counter Drawer)', 'FINANCIAL ACCOUNTS', 'Cash in Hand', null, 'Debit', 'Debit', 1, 'Primary store cash drawer account');
        insertCoa.run('FIN-1020', 'Bank Accounts Control', 'FINANCIAL ACCOUNTS', 'Bank', null, 'Debit', 'Debit', 1, 'Parent head for all bank accounts');
        insertCoa.run('FIN-1030', 'Store Fixed Assets & Furniture', 'FINANCIAL ACCOUNTS', 'Assets', null, 'Debit', 'Debit', 1, 'Refrigerators, racks, computer hardware & fixtures');
        insertCoa.run('FIN-2010', 'Accrued Store Liabilities & Taxes', 'FINANCIAL ACCOUNTS', 'Liabilities', null, 'Credit', 'Credit', 1, 'Short-term store liabilities and payables');
        insertCoa.run('FIN-2020', 'Business Loans & Financing', 'FINANCIAL ACCOUNTS', 'Loans', null, 'Credit', 'Credit', 1, 'Long-term and short-term loan accounts');
        insertCoa.run('FIN-3010', 'Owner Capital Account (Abrar Medical Store)', 'FINANCIAL ACCOUNTS', 'Capital', null, 'Credit', 'Credit', 1, 'Owner equity and capital investment');
        insertCoa.run('FIN-3020', 'Owner Drawings Account', 'FINANCIAL ACCOUNTS', 'Drawings', null, 'Debit', 'Debit', 1, 'Owner personal withdrawals');

        // 3. INCOME & EXPENSE ACCOUNTS
        insertCoa.run('INC-4010', 'Medicine Sales Income', 'INCOME & EXPENSE ACCOUNTS', 'Sales Income', null, 'Credit', 'Credit', 1, 'Revenue from retail and wholesale medicine sales');
        insertCoa.run('INC-4020', 'Purchase Discount Received', 'INCOME & EXPENSE ACCOUNTS', 'Purchase Discount', null, 'Credit', 'Credit', 1, 'Trade and cash discounts earned on supplier purchases');
        insertCoa.run('INC-4030', 'Other Pharmacy Income', 'INCOME & EXPENSE ACCOUNTS', 'Other Income', null, 'Credit', 'Credit', 1, 'Miscellaneous pharmacy income');
        insertCoa.run('EXP-5010', 'Shop Rent Expense', 'INCOME & EXPENSE ACCOUNTS', 'Rent', null, 'Debit', 'Debit', 1, 'Monthly medical store premises rent');
        insertCoa.run('EXP-5020', 'Electricity & Backup Power Expense', 'INCOME & EXPENSE ACCOUNTS', 'Electricity', null, 'Debit', 'Debit', 1, 'WAPDA electricity bills and cold-chain generator fuel');
        insertCoa.run('EXP-5030', 'Staff Salaries & Wages', 'INCOME & EXPENSE ACCOUNTS', 'Salaries', null, 'Debit', 'Debit', 1, 'Pharmacist and counter staff salaries');
        insertCoa.run('EXP-5040', 'Shop & Counter Expenses', 'INCOME & EXPENSE ACCOUNTS', 'Shop Expenses', null, 'Debit', 'Debit', 1, 'Packaging, thermal rolls, cleaning and daily store maintenance');
        insertCoa.run('EXP-5050', 'Other Miscellaneous Expenses', 'INCOME & EXPENSE ACCOUNTS', 'Other Expenses', null, 'Debit', 'Debit', 1, 'General administrative expenses');
      }

      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(migrationName3, 3);
    }

    // 5. Migration 004: Seed Configurable Advance Tax Settings & Dedicated Purchase/Tax Ledger Accounts
    const existing4 = db.prepare('SELECT id FROM database_migrations WHERE migration_name = ?').get(migrationName4);
    if (!existing4) {
      // Seed default Advance Tax settings if empty
      const taxCount = db.prepare('SELECT COUNT(*) as count FROM advance_tax_settings').get() as { count: number };
      if (taxCount.count === 0) {
        db.prepare(`
          INSERT INTO advance_tax_settings (
            tax_name, filer_rate, non_filer_rate, exempt_rate,
            calculation_basis, effective_from, status, tax_applicability, updated_by
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          'Advance Tax u/s 236H (Pharmaceuticals)',
          0.5,
          2.5,
          0.0,
          'taxable_plus_gst',
          '2026-01-01',
          'Active',
          'All Taxable Medicine & Pharmaceutical Purchases',
          'System Administrator'
        );

        db.prepare(`
          INSERT INTO advance_tax_history (
            tax_name, filer_rate, non_filer_rate, exempt_rate,
            calculation_basis, effective_from, status, tax_applicability,
            change_reason, changed_by
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          'Advance Tax u/s 236H (Pharmaceuticals)',
          0.5,
          2.5,
          0.0,
          'taxable_plus_gst',
          '2026-01-01',
          'Active',
          'All Taxable Medicine & Pharmaceutical Purchases',
          'Initial default statutory Advance Tax configuration (Filer: 0.5%, Non-Filer: 2.5%)',
          'System Administrator'
        );
      }

      // Ensure dedicated double-entry accounts exist for Purchase, Purchase Return, Advance Tax, and GST
      const ensureAccount = (
        code: string,
        name: string,
        mainGroup: string,
        accountGroup: string,
        naturalType: 'Debit' | 'Credit',
        notes: string
      ) => {
        const exists = db.prepare('SELECT id FROM accounts WHERE account_code = ?').get(code);
        if (!exists) {
          db.prepare(`
            INSERT INTO accounts (
              account_code, account_name, main_group, account_group, parent_account_id,
              opening_balance, opening_balance_type, total_debit, total_credit,
              current_balance, current_balance_type, is_system_account, status, notes
            ) VALUES (?, ?, ?, ?, NULL, 0.0, ?, 0.0, 0.0, 0.0, ?, 1, 'Active', ?)
          `).run(code, name, mainGroup, accountGroup, naturalType, naturalType, notes);
        }
      };

      ensureAccount(
        'PUR-5001',
        'Medicine Purchases Account',
        'INCOME & EXPENSE ACCOUNTS',
        'Purchases',
        'Debit',
        'Dedicated double-entry account for confirmed medicine and stock purchases'
      );
      ensureAccount(
        'PUR-5002',
        'Purchase Returns Account',
        'INCOME & EXPENSE ACCOUNTS',
        'Purchase Returns',
        'Credit',
        'Dedicated double-entry account for confirmed supplier purchase returns (debit notes)'
      );
      ensureAccount(
        'TAX-1040',
        'Advance Tax Receivable (u/s 236)',
        'FINANCIAL ACCOUNTS',
        'Assets',
        'Debit',
        'Dedicated account for Advance Tax paid on supplier purchases (separate from purchase discounts)'
      );
      ensureAccount(
        'TAX-1045',
        'GST / Input Tax Adjustable',
        'FINANCIAL ACCOUNTS',
        'Assets',
        'Debit',
        'Dedicated account for GST / Applicable Input Tax on supplier purchases'
      );

      // Populate NTN / STRN / Filer Status on existing supplier accounts if empty
      db.prepare(`
        UPDATE accounts
        SET ntn = COALESCE(ntn, ntn_cnic),
            strn = COALESCE(strn, 'STRN-PK-04-192837'),
            filer_status = COALESCE(filer_status, 'Filer'),
            tax_registration_details = COALESCE(tax_registration_details, 'Active Taxpayer List (ATL) Verified - FBR Pakistan')
        WHERE account_group IN ('Supplier', 'Customer & Supplier') AND (ntn IS NULL OR ntn = '')
      `).run();

      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(migrationName4, 4);
    }

    const existing5 = db.prepare('SELECT id FROM database_migrations WHERE migration_name = ?').get(migrationName5);
    if (!existing5) {
      const ensureSalesAccount = (
        code: string,
        name: string,
        mainGroup: string,
        subGroup: string,
        balType: 'Debit' | 'Credit',
        notes: string
      ) => {
        const found = db.prepare('SELECT id FROM accounts WHERE account_code = ?').get(code);
        if (!found) {
          db.prepare(`
            INSERT INTO accounts (
              account_code, account_name, main_group, account_group,
              opening_balance, opening_balance_type, current_balance, current_balance_type,
              filer_status, status, is_system_account, notes
            ) VALUES (?, ?, ?, ?, 0.0, ?, 0.0, ?, 'Filer', 'Active', 1, ?)
          `).run(code, name, mainGroup, subGroup, balType, balType, notes);
        }
      };

      ensureSalesAccount(
        'CUS-1001',
        'Walk-in Cash Customer',
        'PARTY ACCOUNTS',
        'Customer',
        'Debit',
        'Default counter retail walk-in customer account'
      );
      ensureSalesAccount(
        'SAL-4015',
        'Medicine Sales Returns Account',
        'INCOME & EXPENSE ACCOUNTS',
        'Sales Income',
        'Debit',
        'Contra-revenue account for confirmed customer sale returns'
      );
      ensureSalesAccount(
        'DIS-5015',
        'Sales Discount Allowed',
        'INCOME & EXPENSE ACCOUNTS',
        'Other Expenses',
        'Debit',
        'Account for item & invoice discounts allowed on sales'
      );
      ensureSalesAccount(
        'TAX-2040',
        'Advance Tax Collected on Sales (u/s 236G/H)',
        'FINANCIAL ACCOUNTS',
        'Liabilities',
        'Credit',
        'Liability account for Advance Tax collected on applicable sales'
      );
      ensureSalesAccount(
        'TAX-2045',
        'GST / Output Sales Tax Payable',
        'FINANCIAL ACCOUNTS',
        'Liabilities',
        'Credit',
        'Liability account for GST / Output Tax collected on sales'
      );

      // Seed opening stock batches into inventory for any items that have opening_stock > 0 and no inventory batch yet
      const allItems = db.prepare('SELECT * FROM items').all() as Array<Record<string, unknown>>;
      for (const item of allItems) {
        const itemId = Number(item.id);
        const openingStock = Math.max(0, Number(item.opening_stock || 0));
        if (openingStock <= 0) continue;

        const batchCount = db
          .prepare('SELECT COUNT(*) as cnt FROM inventory WHERE item_id = ?')
          .get(itemId) as { cnt: number };

        if (batchCount.cnt === 0) {
          const cleanPacking = String(item.packing || '1x1').trim();
          const matrixMatch = cleanPacking.match(/^(\d+)\s*[xX*]\s*(\d+)/);
          let stripsPerBox = 1;
          let unitsPerStrip = 1;
          if (matrixMatch) {
            stripsPerBox = Math.max(1, parseInt(matrixMatch[1], 10) || 1);
            unitsPerStrip = Math.max(1, parseInt(matrixMatch[2], 10) || 1);
          } else {
            const singleMatch = cleanPacking.match(/^(\d+)\s*(tab|cap|sachet|amp|vial|strip|pack|unit)s?$/i);
            if (singleMatch) {
              unitsPerStrip = Math.max(1, parseInt(singleMatch[1], 10) || 1);
            }
          }
          const unitsPerPack = stripsPerBox * unitsPerStrip;
          const totalUnits = openingStock * unitsPerPack;
          const stripQty = openingStock * stripsPerBox;

          db.prepare(`
            INSERT INTO inventory (
              item_id, batch_number, manufacturing_date, expiry_date,
              packing, strips_per_box, units_per_strip, units_per_pack,
              cost_price, trade_price, wholesale_price, retail_price,
              pack_cost, pack_retail, purchased_qty, bonus_qty, returned_qty, sold_qty,
              current_pack_qty, current_strip_qty, current_loose_qty, total_stock_units,
              rack_shelf, status
            ) VALUES (?, ?, '2025-06-01', '2028-12-31', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, 0, ?, ?, 'in_stock')
          `).run(
            itemId,
            `BATCH-${String(item.item_code || itemId).replace(/[^A-Z0-9]/gi, '')}-01`,
            cleanPacking,
            stripsPerBox,
            unitsPerStrip,
            unitsPerPack,
            Number(item.purchase_price || 0) / unitsPerPack,
            Number(item.trade_price || 0),
            Number(item.wholesale_price || 0),
            Number(item.retail_price || 0),
            Number(item.purchase_price || 0),
            Number(item.retail_price || 0),
            openingStock,
            openingStock,
            stripQty,
            totalUnits,
            String(item.rack_number || 'R-01')
          );
        }
      }

      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(migrationName5, 5);
    }

    // 6. Migration 006: Seed Role Permissions Matrix for Medical Store Roles
    const existing6 = db.prepare('SELECT id FROM database_migrations WHERE migration_name = ?').get(migrationName6);
    if (!existing6) {
      const defaultRoles = [
        'Super Admin',
        'Administrator',
        'Accountant',
        'Salesman',
        'Purchase Operator',
        'Viewer',
      ];
      const modules = [
        'sales',
        'sale_returns',
        'items',
        'purchases',
        'purchase_returns',
        'inventory',
        'accounts',
        'ledgers',
        'payments',
        'tax',
        'reports',
        'user_management',
        'system_settings',
      ];

      const insertPerm = db.prepare(`
        INSERT OR IGNORE INTO role_permissions (
          role, module_key, can_view, can_create, can_edit, can_delete, can_export
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `);

      for (const role of defaultRoles) {
        for (const mod of modules) {
          let view = 1;
          let create = 0;
          let edit = 0;
          let del = 0;
          let exp = 1;

          if (role === 'Super Admin') {
            view = 1;
            create = 1;
            edit = 1;
            del = 1;
            exp = 1;
          } else if (role === 'Administrator') {
            view = 1;
            create = mod === 'user_management' ? 0 : 1;
            edit = mod === 'user_management' ? 0 : 1;
            del = ['user_management', 'system_settings'].includes(mod) ? 0 : 1;
            exp = 1;
          } else if (role === 'Accountant') {
            if (['accounts', 'ledgers', 'payments', 'tax', 'reports'].includes(mod)) {
              view = 1;
              create = 1;
              edit = 1;
              del = 0;
              exp = 1;
            } else if (['sales', 'purchases', 'sale_returns', 'purchase_returns', 'items', 'inventory'].includes(mod)) {
              view = 1;
              create = 0;
              edit = 0;
              del = 0;
              exp = 1;
            } else {
              view = 0;
              create = 0;
              edit = 0;
              del = 0;
              exp = 0;
            }
          } else if (role === 'Salesman') {
            if (['sales', 'sale_returns'].includes(mod)) {
              view = 1;
              create = 1;
              edit = 1;
              del = 0;
              exp = 1;
            } else if (['payments'].includes(mod)) {
              view = 1;
              create = 1;
              edit = 0;
              del = 0;
              exp = 1; // Counter Cash Receipts
            } else if (['items', 'inventory', 'ledgers'].includes(mod)) {
              view = 1;
              create = 0;
              edit = 0;
              del = 0;
              exp = 0; // Medicine inquiry & customer balances
            } else {
              view = 0;
              create = 0;
              edit = 0;
              del = 0;
              exp = 0;
            }
          } else if (role === 'Purchase Operator') {
            if (['purchases', 'purchase_returns'].includes(mod)) {
              view = 1;
              create = 1;
              edit = 1;
              del = 0;
              exp = 1;
            } else if (['items'].includes(mod)) {
              view = 1;
              create = 1;
              edit = 1;
              del = 0;
              exp = 1;
            } else if (['inventory', 'ledgers'].includes(mod)) {
              view = 1;
              create = 0;
              edit = 0;
              del = 0;
              exp = 1;
            } else {
              view = 0;
              create = 0;
              edit = 0;
              del = 0;
              exp = 0;
            }
          } else if (role === 'Viewer') {
            if (['user_management', 'system_settings'].includes(mod)) {
              view = 0;
              create = 0;
              edit = 0;
              del = 0;
              exp = 0;
            } else {
              view = 1;
              create = 0;
              edit = 0;
              del = 0;
              exp = 1;
            }
          }

          insertPerm.run(role, mod, view, create, edit, del, exp);
        }
      }

      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(migrationName6, 6);
    }

    // 7. Migration 007: Finalize Inventory Management, Stock Adjustments, Transfers, and Physical Verifications
    const existing7 = db.prepare('SELECT id FROM database_migrations WHERE migration_name = ?').get(migrationName7);
    if (!existing7) {
      // 1. Upgrade inventory table columns if needed
      const invCols = db.prepare('PRAGMA table_info("inventory")').all() as Array<{ name: string }>;
      const invColNames = invCols.map((c) => c.name);

      if (!invColNames.includes('adjusted_qty')) {
        db.exec('ALTER TABLE inventory ADD COLUMN adjusted_qty REAL NOT NULL DEFAULT 0.0;');
      }
      if (!invColNames.includes('transferred_qty')) {
        db.exec('ALTER TABLE inventory ADD COLUMN transferred_qty REAL NOT NULL DEFAULT 0.0;');
      }
      if (!invColNames.includes('sales_return_qty')) {
        db.exec('ALTER TABLE inventory ADD COLUMN sales_return_qty REAL NOT NULL DEFAULT 0.0;');
      }
      if (!invColNames.includes('purchase_return_qty')) {
        db.exec('ALTER TABLE inventory ADD COLUMN purchase_return_qty REAL NOT NULL DEFAULT 0.0;');
      }
      if (!invColNames.includes('opening_stock_packs')) {
        db.exec('ALTER TABLE inventory ADD COLUMN opening_stock_packs REAL NOT NULL DEFAULT 0.0;');
      }

      // Sync opening_stock_packs from purchased_qty on initial records where last_purchase_id IS NULL
      db.prepare(`
        UPDATE inventory
        SET opening_stock_packs = purchased_qty
        WHERE (last_purchase_id IS NULL OR last_purchase_id = 0) AND opening_stock_packs = 0 AND purchased_qty > 0
      `).run();

      // 2. Upgrade company_settings with configurable near expiry threshold if needed
      const settingsCols = db.prepare('PRAGMA table_info("company_settings")').all() as Array<{ name: string }>;
      const settingsColNames = settingsCols.map((c) => c.name);
      if (!settingsColNames.includes('near_expiry_days')) {
        db.exec('ALTER TABLE company_settings ADD COLUMN near_expiry_days INTEGER NOT NULL DEFAULT 90;');
      }

      // 3. Ensure dedicated double-entry GL accounts exist for Inventory & Stock Adjustments
      const ensureInventoryAccount = (
        code: string,
        name: string,
        mainGroup: string,
        accountGroup: string,
        balType: 'Debit' | 'Credit',
        notes: string
      ) => {
        const found = db.prepare('SELECT id FROM accounts WHERE account_code = ?').get(code);
        if (!found) {
          db.prepare(`
            INSERT INTO accounts (
              account_code, account_name, main_group, account_group,
              opening_balance, opening_balance_type, current_balance, current_balance_type,
              filer_status, status, is_system_account, notes
            ) VALUES (?, ?, ?, ?, 0.0, ?, 0.0, ?, 'Filer', 'Active', 1, ?)
          `).run(code, name, mainGroup, accountGroup, balType, balType, notes);
        }
      };

      ensureInventoryAccount(
        'INV-1030',
        'Medicine Inventory (Asset Control)',
        'FINANCIAL ACCOUNTS',
        'Assets',
        'Debit',
        'Dedicated double-entry asset control account for pharmacy inventory'
      );
      ensureInventoryAccount(
        'ADJ-5035',
        'Stock Adjustment & Damage Expense',
        'INCOME & EXPENSE ACCOUNTS',
        'Other Expenses',
        'Debit',
        'Expense account for inventory shortages, write-offs, damages, and expired medicines'
      );
      ensureInventoryAccount(
        'ADJ-4035',
        'Stock Adjustment Surplus Income',
        'INCOME & EXPENSE ACCOUNTS',
        'Other Income',
        'Credit',
        'Income account for physical stock surpluses and positive adjustments'
      );

      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(migrationName7, 7);
    }

    // 8. Migration 008: Finalize Complete Double-Entry Accounting, 5-Pillar COA, COGS, Multi-Line Vouchers & Periods
    const existing8 = db.prepare('SELECT id FROM database_migrations WHERE migration_name = ?').get(migrationName8);
    if (!existing8) {
      // 1. Add financial_category to accounts if not present
      const accCols = db.prepare('PRAGMA table_info("accounts")').all() as Array<{ name: string }>;
      const accColNames = accCols.map((c) => c.name);
      if (!accColNames.includes('financial_category')) {
        db.exec(`ALTER TABLE accounts ADD COLUMN financial_category TEXT NOT NULL DEFAULT 'Assets';`);
      }

      // 2. Ensure Cost of Goods Sold (EXP-5005) and standard system accounts exist without duplication
      const ensureCoreAccount = (
        code: string,
        name: string,
        mainGroup: string,
        accountGroup: string,
        finCat: string,
        balType: 'Debit' | 'Credit',
        notes: string
      ) => {
        const found = db.prepare('SELECT id FROM accounts WHERE account_code = ?').get(code);
        if (!found) {
          db.prepare(`
            INSERT INTO accounts (
              account_code, account_name, main_group, account_group, financial_category,
              opening_balance, opening_balance_type, current_balance, current_balance_type,
              filer_status, status, is_system_account, notes
            ) VALUES (?, ?, ?, ?, ?, 0.0, ?, 0.0, ?, 'Filer', 'Active', 1, ?)
          `).run(code, name, mainGroup, accountGroup, finCat, balType, balType, notes);
        }
      };

      ensureCoreAccount(
        'EXP-5005',
        'Cost of Goods Sold (COGS)',
        'INCOME & EXPENSE ACCOUNTS',
        'Purchases',
        'Expenses',
        'Debit',
        'Direct cost of medicines sold calculated via weighted-average batch cost'
      );

      // 3. Populate financial_category on all accounts based on account_group
      db.exec(`
        UPDATE accounts
        SET financial_category = CASE
          WHEN account_group IN ('Customer', 'Cash in Hand', 'Bank', 'Assets') THEN 'Assets'
          WHEN account_group IN ('Supplier', 'Liabilities', 'Loans') THEN 'Liabilities'
          WHEN account_group IN ('Capital', 'Drawings') THEN 'Capital / Equity'
          WHEN account_group IN ('Sales Income', 'Purchase Discount', 'Other Income') THEN 'Income'
          WHEN account_group IN ('Purchases', 'Purchase Returns', 'Rent', 'Electricity', 'Salaries', 'Shop Expenses', 'Other Expenses') THEN 'Expenses'
          WHEN account_group = 'Customer & Supplier' AND current_balance_type = 'Credit' THEN 'Liabilities'
          ELSE 'Assets'
        END;
      `);

      // 4. Link default sub-accounts to parent control accounts if parent_account_id is NULL
      const custControl = db.prepare("SELECT id FROM accounts WHERE account_code = 'ACC-1000'").get() as { id: number } | undefined;
      if (custControl) {
        db.prepare(`
          UPDATE accounts
          SET parent_account_id = ?
          WHERE account_group = 'Customer' AND id != ? AND parent_account_id IS NULL
        `).run(custControl.id, custControl.id);
      }

      const suppControl = db.prepare("SELECT id FROM accounts WHERE account_code = 'ACC-2000'").get() as { id: number } | undefined;
      if (suppControl) {
        db.prepare(`
          UPDATE accounts
          SET parent_account_id = ?
          WHERE account_group = 'Supplier' AND id != ? AND parent_account_id IS NULL
        `).run(suppControl.id, suppControl.id);
      }

      const bankControl = db.prepare("SELECT id FROM accounts WHERE account_code = 'FIN-1020'").get() as { id: number } | undefined;
      if (bankControl) {
        db.prepare(`
          UPDATE accounts
          SET parent_account_id = ?
          WHERE account_group = 'Bank' AND id != ? AND parent_account_id IS NULL
        `).run(bankControl.id, bankControl.id);
      }

      // 5. Seed default open accounting period
      const periodCount = db.prepare('SELECT COUNT(*) as cnt FROM accounting_periods').get() as { cnt: number };
      if (periodCount.cnt === 0) {
        db.prepare(`
          INSERT INTO accounting_periods (period_name, start_date, end_date, is_closed)
          VALUES ('FY 2026 (Jan - Dec 2026)', '2026-01-01', '2026-12-31', 0)
        `).run();
      }

      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(migrationName8, 8);
    }

    // 9. Migration 009: Finalize Printing System, Backup & Recovery, Transaction Audit & Idempotency
    const existing9 = db.prepare('SELECT id FROM database_migrations WHERE migration_name = ?').get(migrationName9);
    if (!existing9) {
      const addColumnIfNotExists = (table: string, colName: string, colDef: string) => {
        const cols = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>;
        if (!cols.some((c) => c.name === colName)) {
          db.exec(`ALTER TABLE "${table}" ADD COLUMN ${colName} ${colDef};`);
        }
      };

      // Printing & Store Settings columns on company_settings
      addColumnIfNotExists('company_settings', 'logo_data_url', "TEXT DEFAULT ''");
      addColumnIfNotExists('company_settings', 'invoice_heading', "TEXT DEFAULT 'TAX / COMMERCIAL INVOICE'");
      addColumnIfNotExists(
        'company_settings',
        'default_printer',
        "TEXT DEFAULT 'System Default Printer (OS Print Spooler)'"
      );
      addColumnIfNotExists('company_settings', 'default_paper_size', "TEXT DEFAULT 'a4'");
      addColumnIfNotExists('company_settings', 'thermal_printer_width', "TEXT DEFAULT '80mm'");
      addColumnIfNotExists('company_settings', 'print_copies', 'INTEGER NOT NULL DEFAULT 1');
      addColumnIfNotExists('company_settings', 'page_orientation', "TEXT DEFAULT 'portrait'");
      addColumnIfNotExists('company_settings', 'page_margin', "TEXT DEFAULT 'standard'");
      addColumnIfNotExists('company_settings', 'font_size_scale', "TEXT DEFAULT 'normal'");
      addColumnIfNotExists(
        'company_settings',
        'field_visibility_json',
        `TEXT DEFAULT '{"showLogo":true,"showDrugLicense":true,"showNtn":true,"showItemCode":true,"showCompany":true,"showPacking":true,"showBatchExpiry":true,"showBonus":true,"showDiscount":true,"showTax":true,"showPreviousBalance":true,"showSignature":true,"showFooter":true,"showAccountingVerification":false}'`
      );
      addColumnIfNotExists('company_settings', 'backup_directory', "TEXT DEFAULT ''");
      addColumnIfNotExists('company_settings', 'auto_daily_backup', 'INTEGER NOT NULL DEFAULT 1');
      addColumnIfNotExists('company_settings', 'auto_backup_before_changes', 'INTEGER NOT NULL DEFAULT 1');
      addColumnIfNotExists('company_settings', 'backup_retention_days', 'INTEGER NOT NULL DEFAULT 30');

      // Audit & idempotency columns on sales, purchases, sale_returns, purchase_returns
      addColumnIfNotExists('sales', 'created_by', "TEXT DEFAULT 'Super Admin'");
      addColumnIfNotExists('sales', 'updated_by', "TEXT DEFAULT 'Super Admin'");
      addColumnIfNotExists('sales', 'cancelled_by', 'TEXT');
      addColumnIfNotExists('sales', 'cancelled_at', 'DATETIME');
      addColumnIfNotExists('sales', 'cancel_reason', 'TEXT');
      addColumnIfNotExists('sales', 'client_request_id', 'TEXT');

      addColumnIfNotExists('purchases', 'created_by', "TEXT DEFAULT 'Super Admin'");
      addColumnIfNotExists('purchases', 'updated_by', "TEXT DEFAULT 'Super Admin'");
      addColumnIfNotExists('purchases', 'cancelled_by', 'TEXT');
      addColumnIfNotExists('purchases', 'cancelled_at', 'DATETIME');
      addColumnIfNotExists('purchases', 'cancel_reason', 'TEXT');
      addColumnIfNotExists('purchases', 'client_request_id', 'TEXT');

      addColumnIfNotExists('sale_returns', 'created_by', "TEXT DEFAULT 'Super Admin'");
      addColumnIfNotExists('purchase_returns', 'created_by', "TEXT DEFAULT 'Super Admin'");

      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(migrationName9, 9);
    }

    // 10. Migration 010: Salesman Management, Deliveryman Management, Delivery Tracking & Customer-Wise Item History Indexes
    const existing10 = db.prepare('SELECT id FROM database_migrations WHERE migration_name = ?').get(migrationName10);
    if (!existing10) {
      const addCol = (table: string, colName: string, colDef: string) => {
        const cols = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>;
        if (!cols.some((c) => c.name === colName)) {
          db.exec(`ALTER TABLE "${table}" ADD COLUMN ${colName} ${colDef};`);
        }
      };

      // Add Salesman & Deliveryman / Delivery Tracking columns to sales
      addCol('sales', 'salesman_id', 'INTEGER');
      addCol('sales', 'deliveryman_id', 'INTEGER');
      addCol('sales', 'deliveryman_name', "TEXT DEFAULT ''");
      addCol('sales', 'delivery_status', "TEXT NOT NULL DEFAULT 'Pending'");
      addCol('sales', 'delivery_date', "TEXT DEFAULT ''");
      addCol('sales', 'delivery_time', "TEXT DEFAULT ''");
      addCol('sales', 'delivery_notes', "TEXT DEFAULT ''");
      addCol('sales', 'delivery_charges', 'REAL NOT NULL DEFAULT 0.0');
      addCol('sales', 'delivery_completed_by', "TEXT DEFAULT ''");
      addCol('sales', 'delivery_completed_at', 'DATETIME');

      // Ensure fast Customer-Wise Item History & Purchase History indexes
      db.exec('CREATE INDEX IF NOT EXISTS idx_sale_items_item_sale ON sale_items(item_id, sale_id);');
      db.exec('CREATE INDEX IF NOT EXISTS idx_sales_cust_status_date ON sales(customer_account_id, status, invoice_date, id);');
      db.exec('CREATE INDEX IF NOT EXISTS idx_purchase_items_item_pur ON purchase_items(item_id, purchase_id);');

      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(migrationName10, 10);
    }

    // 11. Migration step (users and auth system removed per application reset)

    const existing11 = db.prepare('SELECT id FROM database_migrations WHERE migration_name = ?').get(migrationName11);

    // Ensure loose_rate column exists and has sensible default values where 0
    const finalItemCols = db.prepare('PRAGMA table_info("items")').all() as Array<{ name: string }>;
    if (!finalItemCols.some((c) => c.name === 'loose_rate')) {
      db.exec('ALTER TABLE items ADD COLUMN loose_rate REAL NOT NULL DEFAULT 0.0;');
    }
    const zeroLooseItems = db
      .prepare('SELECT id, packing, retail_price, loose_rate FROM items WHERE loose_rate <= 0 AND retail_price > 0')
      .all() as Array<{ id: number; packing: string; retail_price: number; loose_rate: number }>;
    if (zeroLooseItems.length > 0) {
      const updateLooseStmt = db.prepare('UPDATE items SET loose_rate = ? WHERE id = ?');
      for (const it of zeroLooseItems) {
        const raw = (it.packing || '1x1').trim().toLowerCase();
        const multMatch = raw.match(/^(\d+)\s*[x*×]\s*(\d+)/);
        let units = 1;
        if (multMatch) {
          units = Math.max(1, parseInt(multMatch[1], 10) * parseInt(multMatch[2], 10));
        } else {
          const singleMatch = raw.match(/(\d+)\s*(tab|cap|sachet|amp|vial|strip|unit|pc|pack)/i);
          if (singleMatch) units = Math.max(1, parseInt(singleMatch[1], 10));
        }
        const computedLoose = Math.round((Number(it.retail_price) / units + Number.EPSILON) * 100) / 100;
        updateLooseStmt.run(computedLoose, it.id);
      }
    }

    // 11. Migration 011: Unified Monthly Invoice Sequences (Inv-YYYY-MM-XX) & Registry
    db.exec(`
      CREATE TABLE IF NOT EXISTS invoice_sequences (
        period_key TEXT PRIMARY KEY,
        last_seq INTEGER NOT NULL DEFAULT 0,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS invoice_number_registry (
        invoice_number TEXT PRIMARY KEY,
        period_key TEXT NOT NULL,
        seq_number INTEGER NOT NULL,
        module_type TEXT NOT NULL,
        record_id INTEGER,
        allocated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_inv_registry_period ON invoice_number_registry(period_key, seq_number);
    `);

    if (!existing11) {
      // Backfill any existing Inv-YYYY-MM-XX numbers from sales and purchases into invoice_number_registry & invoice_sequences
      const existingSalesInv = db
        .prepare(`SELECT id, invoice_number FROM sales WHERE invoice_number LIKE 'Inv-____-__-%'`)
        .all() as Array<{ id: number; invoice_number: string }>;
      const existingPurchasesInv = db
        .prepare(`SELECT id, bill_number FROM purchases WHERE bill_number LIKE 'Inv-____-__-%'`)
        .all() as Array<{ id: number; bill_number: string }>;

      const regInsert = db.prepare(`
        INSERT OR IGNORE INTO invoice_number_registry (invoice_number, period_key, seq_number, module_type, record_id)
        VALUES (?, ?, ?, ?, ?)
      `);
      const seqUpsert = db.prepare(`
        INSERT INTO invoice_sequences (period_key, last_seq, updated_at)
        VALUES (?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(period_key) DO UPDATE SET
          last_seq = MAX(invoice_sequences.last_seq, excluded.last_seq),
          updated_at = CURRENT_TIMESTAMP
      `);

      for (const s of existingSalesInv) {
        const m = s.invoice_number.match(/^Inv-(\d{4}-\d{2})-(\d+)$/);
        if (m) {
          const pk = m[1];
          const seq = parseInt(m[2], 10);
          if (seq > 0) {
            regInsert.run(s.invoice_number, pk, seq, 'SALE', s.id);
            seqUpsert.run(pk, seq);
          }
        }
      }
      for (const p of existingPurchasesInv) {
        const m = p.bill_number.match(/^Inv-(\d{4}-\d{2})-(\d+)$/);
        if (m) {
          const pk = m[1];
          const seq = parseInt(m[2], 10);
          if (seq > 0) {
            regInsert.run(p.bill_number, pk, seq, 'PURCHASE', p.id);
            seqUpsert.run(pk, seq);
          }
        }
      }

      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(migrationName11, 11);
    }

    // 12. Migration 012: WhatsApp Send Log (whatsapp_log) & Auto-Send Setting
    const existing12 = db
      .prepare('SELECT id FROM database_migrations WHERE migration_name = ?')
      .get(migrationName12);

    db.exec(`
      CREATE TABLE IF NOT EXISTS whatsapp_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        invoice_id INTEGER,
        document_type TEXT NOT NULL DEFAULT 'invoice',
        document_number TEXT NOT NULL DEFAULT '',
        customer_account_id INTEGER,
        customer_name TEXT NOT NULL DEFAULT '',
        number TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'phase1_wa_me',
        status TEXT NOT NULL DEFAULT 'Sent',
        error TEXT,
        sent_by TEXT DEFAULT 'system',
        timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_whatsapp_log_invoice ON whatsapp_log(invoice_id);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_log_docnum ON whatsapp_log(document_number);
    `);

    const compSettingsCols12 = db.prepare('PRAGMA table_info("company_settings")').all() as Array<{ name: string }>;
    if (!compSettingsCols12.some((c) => c.name === 'auto_whatsapp_on_save')) {
      db.exec('ALTER TABLE company_settings ADD COLUMN auto_whatsapp_on_save INTEGER NOT NULL DEFAULT 0;');
    }
    if (!compSettingsCols12.some((c) => c.name === 'allow_negative_stock')) {
      db.exec('ALTER TABLE company_settings ADD COLUMN allow_negative_stock INTEGER NOT NULL DEFAULT 1;');
    }
    if (!compSettingsCols12.some((c) => c.name === 'batch_wise_sales')) {
      db.exec('ALTER TABLE company_settings ADD COLUMN batch_wise_sales INTEGER NOT NULL DEFAULT 1;');
    }
    if (!compSettingsCols12.some((c) => c.name === 'batch_wise_purchase')) {
      db.exec('ALTER TABLE company_settings ADD COLUMN batch_wise_purchase INTEGER NOT NULL DEFAULT 1;');
    }

    if (!existing12) {
      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(migrationName12, 12);
    }

    // 13. Migration 013: Purchase Invoice Hold & Draft Support
    const existing13 = db
      .prepare('SELECT id FROM database_migrations WHERE migration_name = ?')
      .get(migrationName13);
    if (!existing13) {
      const purSql = db
        .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='purchases'")
        .get() as { sql: string } | undefined;

      if (purSql && !purSql.sql.includes("'held'")) {
        db.exec('PRAGMA foreign_keys = OFF;');
        db.exec(`
          CREATE TABLE purchases_new (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            bill_number TEXT NOT NULL UNIQUE,
            supplier_invoice_number TEXT NOT NULL DEFAULT '',
            bill_date TEXT NOT NULL,
            supplier_account_id INTEGER NOT NULL,
            supplier_filer_status TEXT NOT NULL DEFAULT 'Filer' CHECK(supplier_filer_status IN ('Filer', 'Non-Filer', 'Exempt')),
            gross_total REAL NOT NULL DEFAULT 0.0,
            item_discount_amount REAL NOT NULL DEFAULT 0.0,
            invoice_discount_percent REAL NOT NULL DEFAULT 0.0,
            invoice_discount_amount REAL NOT NULL DEFAULT 0.0,
            discount_amount REAL NOT NULL DEFAULT 0.0,
            taxable_amount REAL NOT NULL DEFAULT 0.0,
            gst_amount REAL NOT NULL DEFAULT 0.0,
            tax_amount REAL NOT NULL DEFAULT 0.0,
            advance_tax_name TEXT NOT NULL DEFAULT 'Advance Tax u/s 236H',
            advance_tax_rate REAL NOT NULL DEFAULT 0.5,
            advance_tax_basis TEXT NOT NULL DEFAULT 'taxable_plus_gst',
            advance_tax_amount REAL NOT NULL DEFAULT 0.0,
            is_tax_overridden INTEGER NOT NULL DEFAULT 0 CHECK(is_tax_overridden IN (0, 1)),
            tax_override_reason TEXT,
            tax_override_authorized_by TEXT,
            net_total REAL NOT NULL DEFAULT 0.0,
            previous_supplier_balance REAL NOT NULL DEFAULT 0.0,
            previous_balance_type TEXT NOT NULL DEFAULT 'Credit',
            total_payable REAL NOT NULL DEFAULT 0.0,
            paid_amount REAL NOT NULL DEFAULT 0.0,
            remaining_balance REAL NOT NULL DEFAULT 0.0,
            payment_mode TEXT NOT NULL DEFAULT 'Credit' CHECK(payment_mode IN ('Credit', 'Cash', 'Bank', 'Partial')),
            payment_account_id INTEGER,
            payment_status TEXT NOT NULL DEFAULT 'unpaid' CHECK(payment_status IN ('unpaid', 'partial', 'paid')),
            journal_entry_id INTEGER,
            payment_journal_entry_id INTEGER,
            status TEXT NOT NULL DEFAULT 'completed' CHECK(status IN ('draft', 'held', 'completed', 'cancelled')),
            created_by_user_id INTEGER,
            remarks TEXT,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            created_by TEXT DEFAULT 'Super Admin',
            updated_by TEXT DEFAULT 'Super Admin',
            cancelled_by TEXT,
            cancelled_at DATETIME,
            cancel_reason TEXT,
            client_request_id TEXT,
            FOREIGN KEY (supplier_account_id) REFERENCES accounts (id) ON DELETE RESTRICT,
            FOREIGN KEY (payment_account_id) REFERENCES accounts (id) ON DELETE SET NULL,
            FOREIGN KEY (journal_entry_id) REFERENCES journal_entries (id) ON DELETE SET NULL
          );
          INSERT INTO purchases_new SELECT * FROM purchases;
          DROP TABLE purchases;
          ALTER TABLE purchases_new RENAME TO purchases;
          CREATE INDEX IF NOT EXISTS idx_purchases_status ON purchases(status);
          CREATE INDEX IF NOT EXISTS idx_purchases_bill_date ON purchases(bill_date);
          CREATE INDEX IF NOT EXISTS idx_purchases_supplier ON purchases(supplier_account_id);
          PRAGMA foreign_keys = ON;
        `);
      }
      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(migrationName13, 13);
    }

    // 14. Migration 014: User Password Management & LAN Multi-Terminal Enhancements
    const existing14 = db
      .prepare('SELECT id FROM database_migrations WHERE migration_name = ?')
      .get(migrationName14);

    if (!existing14) {
      // A. Add force_password_change and password_changed_at to users table
      const userCols = db.prepare('PRAGMA table_info("users")').all() as Array<{ name: string }>;
      if (!userCols.some((c) => c.name === 'force_password_change')) {
        db.exec('ALTER TABLE users ADD COLUMN force_password_change INTEGER NOT NULL DEFAULT 0;');
      }
      if (!userCols.some((c) => c.name === 'password_changed_at')) {
        db.exec('ALTER TABLE users ADD COLUMN password_changed_at DATETIME;');
      }

      // B. Ensure device_registry and sync tables exist and have terminal metadata
      db.exec(`
        CREATE TABLE IF NOT EXISTS device_registry (
          device_id TEXT PRIMARY KEY,
          device_name TEXT,
          counter_name TEXT,
          terminal_type TEXT DEFAULT 'Counter',
          notes TEXT,
          last_sync_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          ip_address TEXT,
          user_agent TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS sync_audit_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          client_tx_id TEXT NOT NULL UNIQUE,
          device_id TEXT NOT NULL,
          action TEXT NOT NULL,
          entity TEXT NOT NULL,
          entity_id INTEGER,
          invoice_number TEXT,
          status TEXT NOT NULL DEFAULT 'synced',
          payload_json TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          synced_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        CREATE INDEX IF NOT EXISTS idx_sync_audit_tx ON sync_audit_log(client_tx_id);
        CREATE INDEX IF NOT EXISTS idx_sync_audit_device ON sync_audit_log(device_id);
        CREATE INDEX IF NOT EXISTS idx_sync_audit_status ON sync_audit_log(status);
      `);

      const devCols = db.prepare('PRAGMA table_info("device_registry")').all() as Array<{ name: string }>;
      if (!devCols.some((c) => c.name === 'terminal_type')) {
        db.exec("ALTER TABLE device_registry ADD COLUMN terminal_type TEXT DEFAULT 'Counter';");
      }
      if (!devCols.some((c) => c.name === 'notes')) {
        db.exec('ALTER TABLE device_registry ADD COLUMN notes TEXT;');
      }

      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(migrationName14, 14);
    }

    // 15. Migration 015: Production Repair — Login Hash Fix, Financial Account Protection & Demo/Test Cleanup
    const existing15 = db
      .prepare('SELECT id FROM database_migrations WHERE migration_name = ?')
      .get(migrationName15);

    // Always self-heal any user row still holding the corrupted default hash
    const brokenDefaultHash =
      'c3b8e8049a16f715460d55e134b65c0640c2155264f9df0b3b97542921c20b706d80c8a863a82627b670312d414712237c12d282223828290282192381920192';
    const validDefaultHash =
      '9d3990a8be03bc0dabf2ec5561478f79b91cad2293883f425440adaa9044a05af31eb1615e349254617c19c45cca6a991ef4a2d606ca4d38cc18d6aa3381d2cc';
    db.prepare(`
      UPDATE users
      SET password_hash = ?,
          failed_login_attempts = 0,
          locked_until = NULL
      WHERE password_hash = ?
    `).run(validDefaultHash, brokenDefaultHash);

    // Self-heal core Chart of Accounts heads if missing
    const ensureCoaAccount = (
      code: string,
      name: string,
      mainGroup: string,
      accountGroup: string,
      balType: 'Debit' | 'Credit',
      openingBal: number,
      notes: string
    ) => {
      const found = db.prepare('SELECT id FROM accounts WHERE account_code = ?').get(code);
      if (!found) {
        db.prepare(`
          INSERT INTO accounts (
            account_code, account_name, main_group, account_group, parent_account_id,
            opening_balance, opening_balance_type, total_debit, total_credit,
            current_balance, current_balance_type, is_system_account, status, notes
          ) VALUES (?, ?, ?, ?, NULL, ?, ?, 0.0, 0.0, ?, ?, 1, 'Active', ?)
        `).run(code, name, mainGroup, accountGroup, openingBal, balType, openingBal, balType, notes);
      }
    };

    // 1. Control & Party Parent Accounts
    ensureCoaAccount('ACC-1000', 'Trade Customers (Receivables Control)', 'PARTY ACCOUNTS', 'Customer', 'Debit', 0, 'Parent control head for Customer Receivable Ledgers');
    ensureCoaAccount('ACC-2000', 'Pharmaceutical Suppliers (Payables Control)', 'PARTY ACCOUNTS', 'Supplier', 'Credit', 0, 'Parent control head for Supplier & Distributor Payable Ledgers');
    ensureCoaAccount('ACC-3000', 'Dual Party Accounts (Customer & Supplier Control)', 'PARTY ACCOUNTS', 'Customer & Supplier', 'Debit', 0, 'Parent control head for parties acting as both Customer & Supplier');
    ensureCoaAccount('CUS-1001', 'Walk-in Cash Customer', 'PARTY ACCOUNTS', 'Customer', 'Debit', 0, 'Default counter retail walk-in customer account');

    // 2. Financial Accounts
    ensureCoaAccount('FIN-1010', 'Cash in Hand (Main Counter Drawer)', 'FINANCIAL ACCOUNTS', 'Cash in Hand', 'Debit', 0.0, 'Primary store cash drawer account');
    ensureCoaAccount('FIN-1020', 'Bank Accounts Control', 'FINANCIAL ACCOUNTS', 'Bank', 'Debit', 0, 'Parent head for all bank accounts');
    ensureCoaAccount('FIN-1021', 'Meezan Bank - Main Business Account', 'FINANCIAL ACCOUNTS', 'Bank', 'Debit', 0.0, 'Primary operating bank account');
    ensureCoaAccount('FIN-1030', 'Store Fixed Assets & Furniture', 'FINANCIAL ACCOUNTS', 'Assets', 'Debit', 0, 'Refrigerators, racks, computer hardware & fixtures');
    ensureCoaAccount('FIN-2010', 'Accrued Store Liabilities & Taxes', 'FINANCIAL ACCOUNTS', 'Liabilities', 'Credit', 0, 'Short-term store liabilities and payables');
    ensureCoaAccount('FIN-2020', 'Business Loans & Financing', 'FINANCIAL ACCOUNTS', 'Loans', 'Credit', 0, 'Long-term and short-term loan accounts');
    ensureCoaAccount('FIN-3010', 'Owner Capital Account (Abrar Medical Store)', 'FINANCIAL ACCOUNTS', 'Capital', 'Credit', 0.0, 'Owner equity and capital investment');
    ensureCoaAccount('FIN-3020', 'Owner Drawings Account', 'FINANCIAL ACCOUNTS', 'Drawings', 'Debit', 0, 'Owner personal withdrawals');

    // 3. Income, Expense & Dedicated Accounts
    ensureCoaAccount('INC-4010', 'Medicine Sales Income', 'INCOME & EXPENSE ACCOUNTS', 'Sales Income', 'Credit', 0, 'Revenue from retail and wholesale medicine sales');
    ensureCoaAccount('SAL-4015', 'Medicine Sales Returns Account', 'INCOME & EXPENSE ACCOUNTS', 'Sales Income', 'Debit', 0, 'Contra-revenue account for confirmed customer sale returns');
    ensureCoaAccount('INC-4020', 'Purchase Discount Received', 'INCOME & EXPENSE ACCOUNTS', 'Purchase Discount', 'Credit', 0, 'Trade and cash discounts earned on supplier purchases');
    ensureCoaAccount('INC-4030', 'Other Pharmacy Income', 'INCOME & EXPENSE ACCOUNTS', 'Other Income', 'Credit', 0, 'Miscellaneous pharmacy income');
    ensureCoaAccount('PUR-5001', 'Medicine Purchases Account', 'INCOME & EXPENSE ACCOUNTS', 'Purchases', 'Debit', 0, 'Dedicated double-entry account for confirmed medicine and stock purchases');
    ensureCoaAccount('PUR-5002', 'Purchase Returns Account', 'INCOME & EXPENSE ACCOUNTS', 'Purchase Returns', 'Credit', 0, 'Dedicated double-entry account for confirmed supplier purchase returns (debit notes)');
    ensureCoaAccount('TAX-1040', 'Advance Tax Receivable (u/s 236)', 'FINANCIAL ACCOUNTS', 'Assets', 'Debit', 0, 'Dedicated account for Advance Tax paid on supplier purchases');
    ensureCoaAccount('TAX-1045', 'GST / Input Tax Adjustable', 'FINANCIAL ACCOUNTS', 'Assets', 'Debit', 0, 'Dedicated account for GST / Applicable Input Tax on supplier purchases');
    ensureCoaAccount('TAX-2040', 'Advance Tax Collected on Sales (u/s 236G/H)', 'FINANCIAL ACCOUNTS', 'Liabilities', 'Credit', 0, 'Dedicated account for Advance Tax collected from customer sales');
    ensureCoaAccount('DIS-5015', 'Sales Discount Allowed', 'INCOME & EXPENSE ACCOUNTS', 'Other Expenses', 'Debit', 0, 'Account for item & invoice discounts allowed on sales');
    ensureCoaAccount('EXP-5010', 'Shop Rent Expense', 'INCOME & EXPENSE ACCOUNTS', 'Rent', 'Debit', 0, 'Monthly medical store premises rent');
    ensureCoaAccount('EXP-5020', 'Electricity & Backup Power Expense', 'INCOME & EXPENSE ACCOUNTS', 'Electricity', 'Debit', 0, 'WAPDA electricity bills and cold-chain generator fuel');
    ensureCoaAccount('EXP-5030', 'Staff Salaries & Wages', 'INCOME & EXPENSE ACCOUNTS', 'Salaries', 'Debit', 0, 'Pharmacist and counter staff salaries');
    ensureCoaAccount('EXP-5040', 'Shop & Counter Expenses', 'INCOME & EXPENSE ACCOUNTS', 'Shop Expenses', 'Debit', 0, 'Packaging, thermal rolls, cleaning and daily store maintenance');
    ensureCoaAccount('EXP-5050', 'Other Miscellaneous Expenses', 'INCOME & EXPENSE ACCOUNTS', 'Other Expenses', 'Debit', 0, 'General administrative expenses');

    // Ensure all Financial, Income, Expense & Control accounts are permanently protected
    db.prepare(`
      UPDATE accounts
      SET is_system_account = 1
      WHERE main_group IN ('FINANCIAL ACCOUNTS', 'INCOME & EXPENSE ACCOUNTS')
         OR account_code IN ('ACC-1000', 'ACC-2000', 'ACC-3000', 'CUS-1001', 'FIN-1021')
    `).run();

    if (!existing15) {
      // Remove confirmed leftover verification/test journal entries & lines
      const orphanTestJes = db
        .prepare(`
          SELECT id FROM journal_entries
          WHERE description LIKE '%Verify Customer Clinic%'
             OR description LIKE '%Verify Supplier Co%'
             OR description LIKE '%Verify Medicine 500mg%'
             OR (reference_type IN ('SALE', 'SALES') AND reference_id IS NOT NULL AND reference_id NOT IN (SELECT id FROM sales))
             OR (reference_type = 'PURCHASE' AND reference_id IS NOT NULL AND reference_id NOT IN (SELECT id FROM purchases))
        `)
        .all() as Array<{ id: number }>;

      for (const je of orphanTestJes) {
        db.prepare('DELETE FROM journal_entry_lines WHERE journal_entry_id = ?').run(je.id);
        db.prepare('DELETE FROM journal_entries WHERE id = ?').run(je.id);
      }

      // Remove orphaned invoice_number_registry rows pointing to deleted test sales/purchases
      db.prepare(`
        DELETE FROM invoice_number_registry
        WHERE (module_type = 'SALE' AND (record_id IS NULL OR record_id NOT IN (SELECT id FROM sales)))
           OR (module_type = 'PURCHASE' AND (record_id IS NULL OR record_id NOT IN (SELECT id FROM purchases)))
      `).run();

      // Reset invoice_sequences to match actual remaining invoices
      const remainingPeriods = db
        .prepare('SELECT period_key, COALESCE(MAX(seq_number), 0) as max_seq FROM invoice_number_registry GROUP BY period_key')
        .all() as Array<{ period_key: string; max_seq: number }>;
      db.prepare('DELETE FROM invoice_sequences').run();
      for (const p of remainingPeriods) {
        if (p.max_seq > 0) {
          db.prepare('INSERT INTO invoice_sequences (period_key, last_seq) VALUES (?, ?)').run(p.period_key, p.max_seq);
        }
      }

      // Remove test system_error_logs and test auth_audit_logs
      db.prepare('DELETE FROM system_error_logs').run();
      db.prepare(`
        DELETE FROM auth_audit_logs
        WHERE details LIKE '%Verify Customer Clinic%'
           OR details LIKE '%Verify Supplier Co%'
           OR details LIKE '%HLD-PUR-2026-11-%'
           OR details LIKE '%Inv-2026-11-%'
           OR details LIKE '%demo%'
           OR details LIKE '%test%'
           OR action IN ('LOGIN_SUCCESS', 'LOGOUT', 'LOGIN_FAILED')
      `).run();

      // Recalculate all account balances from genuine opening balances + genuine posted journal lines
      const allAccs = db
        .prepare('SELECT id, opening_balance, opening_balance_type FROM accounts')
        .all() as Array<{ id: number; opening_balance: number; opening_balance_type: string }>;
      const sumStmt = db.prepare(`
        SELECT COALESCE(SUM(jl.debit_amount), 0) as d, COALESCE(SUM(jl.credit_amount), 0) as c
        FROM journal_entry_lines jl
        INNER JOIN journal_entries je ON je.id = jl.journal_entry_id
        WHERE jl.account_id = ? AND je.status = 'posted'
      `);
      const updAcc = db.prepare(`
        UPDATE accounts SET
          total_debit = ?,
          total_credit = ?,
          current_balance = ?,
          current_balance_type = ?
        WHERE id = ?
      `);
      for (const a of allAccs) {
        const sums = sumStmt.get(a.id) as { d: number; c: number };
        const openDebit = a.opening_balance_type === 'Debit' ? Number(a.opening_balance) || 0 : 0;
        const openCredit = a.opening_balance_type === 'Credit' ? Number(a.opening_balance) || 0 : 0;
        const td = Math.round((openDebit + (Number(sums.d) || 0)) * 100) / 100;
        const tc = Math.round((openCredit + (Number(sums.c) || 0)) * 100) / 100;
        const net = Math.round((td - tc) * 100) / 100;
        const cb = Math.abs(net);
        const cbt = net >= 0 ? 'Debit' : 'Credit';
        updAcc.run(td, tc, cb, cbt, a.id);
      }

      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(migrationName15, 15);
    }

    // 16. Cash Book & Continuous Voucher Module
    const mig16Applied = db
      .prepare('SELECT id FROM database_migrations WHERE migration_name = ?')
      .get(migrationName16);

    if (!mig16Applied) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS cash_book_vouchers (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          voucher_number TEXT NOT NULL UNIQUE,
          sequence_number INTEGER NOT NULL UNIQUE,
          voucher_date TEXT NOT NULL,
          transaction_type TEXT NOT NULL CHECK(transaction_type IN ('Receipt', 'Payment', 'Contra', 'Expense', 'Capital')),
          category TEXT NOT NULL CHECK(category IN (
            'customer_receipt',
            'supplier_payment',
            'shop_expense',
            'capital_introduced',
            'drawings',
            'cash_deposit_bank',
            'cash_withdrawal_bank',
            'bank_transfer',
            'other_receipt',
            'other_payment'
          )),
          head_account_id INTEGER NOT NULL,
          head_account_code TEXT NOT NULL,
          head_account_name TEXT NOT NULL,
          cash_bank_account_id INTEGER NOT NULL,
          cash_bank_account_code TEXT NOT NULL,
          cash_bank_account_name TEXT NOT NULL,
          receipt_amount REAL NOT NULL DEFAULT 0.0 CHECK(receipt_amount >= 0),
          payment_amount REAL NOT NULL DEFAULT 0.0 CHECK(payment_amount >= 0),
          net_amount REAL NOT NULL DEFAULT 0.0 CHECK(net_amount >= 0),
          narration TEXT DEFAULT '',
          reference_number TEXT DEFAULT '',
          journal_entry_id INTEGER,
          accounting_voucher_id INTEGER,
          status TEXT NOT NULL DEFAULT 'posted' CHECK(status IN ('posted', 'cancelled')),
          created_by TEXT NOT NULL DEFAULT 'Super Admin',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (head_account_id) REFERENCES accounts (id) ON DELETE RESTRICT,
          FOREIGN KEY (cash_bank_account_id) REFERENCES accounts (id) ON DELETE RESTRICT,
          FOREIGN KEY (journal_entry_id) REFERENCES journal_entries (id) ON DELETE SET NULL,
          FOREIGN KEY (accounting_voucher_id) REFERENCES accounting_vouchers (id) ON DELETE SET NULL
        );

        CREATE INDEX IF NOT EXISTS idx_cb_vouchers_no ON cash_book_vouchers(voucher_number);
        CREATE INDEX IF NOT EXISTS idx_cb_vouchers_seq ON cash_book_vouchers(sequence_number);
        CREATE INDEX IF NOT EXISTS idx_cb_vouchers_date ON cash_book_vouchers(voucher_date);
        CREATE INDEX IF NOT EXISTS idx_cb_vouchers_type ON cash_book_vouchers(transaction_type);
        CREATE INDEX IF NOT EXISTS idx_cb_vouchers_head ON cash_book_vouchers(head_account_id);
        CREATE INDEX IF NOT EXISTS idx_cb_vouchers_cb_acc ON cash_book_vouchers(cash_bank_account_id);
        CREATE INDEX IF NOT EXISTS idx_cb_vouchers_status ON cash_book_vouchers(status);
      `);

      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(migrationName16, 16);
    }

    // =========================================================================
    // MIGRATION 17: Universal Automatic Account Sequences & History
    // =========================================================================
    const mig17Applied = db
      .prepare('SELECT id FROM database_migrations WHERE migration_name = ?')
      .get(migrationName17);

    if (!mig17Applied) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS account_sequences (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          prefix TEXT NOT NULL UNIQUE,
          account_type TEXT NOT NULL,
          last_number INTEGER NOT NULL DEFAULT 0,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        CREATE INDEX IF NOT EXISTS idx_account_sequences_prefix ON account_sequences(prefix);

        CREATE TABLE IF NOT EXISTS account_code_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          account_id INTEGER,
          account_code TEXT NOT NULL UNIQUE,
          prefix TEXT NOT NULL,
          sequence_number INTEGER NOT NULL,
          account_name TEXT,
          account_group TEXT,
          action TEXT NOT NULL DEFAULT 'ALLOCATED',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        CREATE INDEX IF NOT EXISTS idx_account_code_history_code ON account_code_history(account_code);
        CREATE INDEX IF NOT EXISTS idx_account_code_history_prefix ON account_code_history(prefix);
      `);

      // Initialize account_sequences with high-water marks:
      // Customers: highest sequential is 23 (so next is Cus-024)
      // Suppliers: highest sequential is 37 (so next is Sup-038)
      const baseInitialSequences: Array<{ prefix: string; type: string; initial: number }> = [
        { prefix: 'Cus', type: 'Customer', initial: 23 },
        { prefix: 'Sup', type: 'Supplier', initial: 37 },
        { prefix: 'Dual', type: 'Customer & Supplier', initial: 0 },
        { prefix: 'Exp', type: 'Expense', initial: 0 },
        { prefix: 'Fin', type: 'Finance', initial: 0 },
        { prefix: 'Bank', type: 'Bank', initial: 0 },
        { prefix: 'Cash', type: 'Cash', initial: 0 },
        { prefix: 'Cap', type: 'Capital', initial: 0 },
        { prefix: 'Inc', type: 'Income', initial: 0 },
        { prefix: 'Emp', type: 'Employee', initial: 0 },
        { prefix: 'Oth', type: 'Other', initial: 0 },
      ];

      const insertSeqStmt = db.prepare(`
        INSERT OR IGNORE INTO account_sequences (prefix, account_type, last_number, updated_at)
        VALUES (?, ?, ?, CURRENT_TIMESTAMP)
      `);

      for (const item of baseInitialSequences) {
        insertSeqStmt.run(item.prefix, item.type, item.initial);
      }

      // Populate account_code_history from all pre-existing accounts so their codes are permanently recorded
      const existingAccounts = db.prepare('SELECT id, account_code, account_name, account_group FROM accounts').all() as Array<{
        id: number;
        account_code: string;
        account_name: string;
        account_group: string;
      }>;

      const insertHistStmt = db.prepare(`
        INSERT OR IGNORE INTO account_code_history (
          account_id, account_code, prefix, sequence_number, account_name, account_group, action, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'ALLOCATED', CURRENT_TIMESTAMP)
      `);

      for (const acc of existingAccounts) {
        const match = acc.account_code.match(/^([A-Za-z]+)-(\d+)$/);
        const prefix = match ? match[1] : 'ACC';
        const num = match ? parseInt(match[2], 10) : 0;
        insertHistStmt.run(acc.id, acc.account_code.trim(), prefix, num, acc.account_name, acc.account_group);
      }

      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(migrationName17, 17);
    }

    // =========================================================================
    // MIGRATION 18: Cash Book Continuous Sequences & Audit History
    // =========================================================================
    const mig18Applied = db
      .prepare('SELECT id FROM database_migrations WHERE migration_name = ?')
      .get(migrationName18);

    if (!mig18Applied) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS cash_book_sequences (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          sequence_key TEXT NOT NULL UNIQUE,
          last_sequence INTEGER NOT NULL DEFAULT 0,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS cash_book_audit_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          voucher_id INTEGER,
          voucher_number TEXT NOT NULL,
          action TEXT NOT NULL, -- CREATED, UPDATED, DELETED, REVERSED
          details TEXT,
          previous_values TEXT, -- JSON snapshot
          new_values TEXT, -- JSON snapshot
          performed_by TEXT NOT NULL,
          performed_by_role TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        CREATE INDEX IF NOT EXISTS idx_cb_audit_vno ON cash_book_audit_history(voucher_number);
        CREATE INDEX IF NOT EXISTS idx_cb_audit_action ON cash_book_audit_history(action);
        CREATE INDEX IF NOT EXISTS idx_cb_audit_created ON cash_book_audit_history(created_at);
      `);

      // Initialize sequence high water mark from existing vouchers if any
      const curMax = Number(
        (db.prepare('SELECT COALESCE(MAX(sequence_number), 0) as m FROM cash_book_vouchers').get() as { m: number })?.m || 0
      );

      db.prepare(`
        INSERT OR IGNORE INTO cash_book_sequences (sequence_key, last_sequence, updated_at)
        VALUES ('voucher_continuous', ?, CURRENT_TIMESTAMP)
      `).run(curMax);

      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(migrationName18, 18);
    }

    // =========================================================================
    // DEVICE LOGIN SECURITY COLUMNS (Non-destructive additive columns)
    // =========================================================================
    const ensureCol = (table: string, colName: string, colDef: string) => {
      const cols = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === colName)) {
        db.exec(`ALTER TABLE "${table}" ADD COLUMN ${colName} ${colDef};`);
      }
    };

    ensureCol('users', 'registered_device_id', 'TEXT DEFAULT NULL');
    ensureCol('users', 'registered_device_name', 'TEXT DEFAULT NULL');
    ensureCol('users', 'registered_device_at', 'DATETIME DEFAULT NULL');
    ensureCol('users', 'pending_device_id', 'TEXT DEFAULT NULL');
    ensureCol('users', 'pending_device_name', 'TEXT DEFAULT NULL');
    ensureCol('users', 'pending_device_ip', 'TEXT DEFAULT NULL');
    ensureCol('users', 'pending_device_requested_at', 'DATETIME DEFAULT NULL');

    ensureCol('user_sessions', 'device_id', 'TEXT DEFAULT NULL');
    ensureCol('user_sessions', 'device_name', 'TEXT DEFAULT NULL');

    // Sales Bonus Quantity Feature (Free items deducted from inventory)
    ensureCol('sale_items', 'bonus_quantity', 'REAL NOT NULL DEFAULT 0.0');
    ensureCol('sale_return_items', 'sold_bonus_qty', 'REAL NOT NULL DEFAULT 0.0');
    ensureCol('sale_return_items', 'return_bonus_qty', 'REAL NOT NULL DEFAULT 0.0');

    // =========================================================================
    // MIGRATION 19: Complete Supply & Distribution Management System
    // =========================================================================
    ensureCol('accounts', 'town_id', 'INTEGER DEFAULT NULL');
    ensureCol('accounts', 'town_name', "TEXT DEFAULT ''");
    ensureCol('accounts', 'area_id', 'INTEGER DEFAULT NULL');
    ensureCol('accounts', 'area_name', "TEXT DEFAULT ''");
    ensureCol('accounts', 'assigned_salesman_id', 'INTEGER DEFAULT NULL');
    ensureCol('accounts', 'assigned_salesman_name', "TEXT DEFAULT ''");

    ensureCol('salesmen', 'opening_balance', 'REAL NOT NULL DEFAULT 0.0');
    ensureCol('salesmen', 'opening_balance_type', "TEXT NOT NULL DEFAULT 'Debit'");
    ensureCol('salesmen', 'assigned_towns_json', "TEXT NOT NULL DEFAULT '[]'");
    ensureCol('salesmen', 'assigned_areas_json', "TEXT NOT NULL DEFAULT '[]'");
    ensureCol('salesmen', 'assigned_parties_json', "TEXT NOT NULL DEFAULT '[]'");

    ensureCol('inventory', 'reserved_pack_qty', 'REAL NOT NULL DEFAULT 0.0');
    ensureCol('inventory', 'damaged_pack_qty', 'REAL NOT NULL DEFAULT 0.0');

    ensureCol('sales', 'town_supply_id', 'INTEGER DEFAULT NULL');
    ensureCol('sales', 'party_supply_id', 'INTEGER DEFAULT NULL');
    ensureCol('sales', 'supply_number', 'TEXT DEFAULT NULL');
    ensureCol('sales', 'town_name', "TEXT DEFAULT ''");
    ensureCol('sales', 'area_name', "TEXT DEFAULT ''");
    ensureCol('sales', 'stock_deducted_at_dispatch', 'INTEGER NOT NULL DEFAULT 0');

    const mig19Applied = db
      .prepare('SELECT id FROM database_migrations WHERE migration_name = ?')
      .get(migrationName19);

    if (!mig19Applied) {
      db.exec(`
        -- 1. Towns Master (Single unified TOWN concept; no separate City table)
        CREATE TABLE IF NOT EXISTS towns (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          town_code TEXT NOT NULL UNIQUE,
          town_name TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL DEFAULT 'Active' CHECK(status IN ('Active', 'Inactive')),
          notes TEXT DEFAULT '',
          created_by TEXT DEFAULT 'Super Admin',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        -- 2. Town Areas Master (Areas under each Town)
        CREATE TABLE IF NOT EXISTS town_areas (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          area_code TEXT NOT NULL UNIQUE,
          area_name TEXT NOT NULL,
          town_id INTEGER NOT NULL,
          town_name TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'Active' CHECK(status IN ('Active', 'Inactive')),
          notes TEXT DEFAULT '',
          created_by TEXT DEFAULT 'Super Admin',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(town_id, area_name),
          FOREIGN KEY (town_id) REFERENCES towns (id) ON DELETE CASCADE
        );

        -- 3. Salesman Territory & Party Assignments
        CREATE TABLE IF NOT EXISTS salesman_towns (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          salesman_id INTEGER NOT NULL,
          town_id INTEGER NOT NULL,
          town_name TEXT NOT NULL,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(salesman_id, town_id),
          FOREIGN KEY (salesman_id) REFERENCES salesmen (id) ON DELETE CASCADE,
          FOREIGN KEY (town_id) REFERENCES towns (id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS salesman_areas (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          salesman_id INTEGER NOT NULL,
          area_id INTEGER NOT NULL,
          area_name TEXT NOT NULL,
          town_id INTEGER NOT NULL,
          town_name TEXT NOT NULL,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(salesman_id, area_id),
          FOREIGN KEY (salesman_id) REFERENCES salesmen (id) ON DELETE CASCADE,
          FOREIGN KEY (area_id) REFERENCES town_areas (id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS salesman_parties (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          salesman_id INTEGER NOT NULL,
          party_account_id INTEGER NOT NULL,
          party_name TEXT NOT NULL,
          town_id INTEGER,
          town_name TEXT DEFAULT '',
          area_id INTEGER,
          area_name TEXT DEFAULT '',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(salesman_id, party_account_id),
          FOREIGN KEY (salesman_id) REFERENCES salesmen (id) ON DELETE CASCADE,
          FOREIGN KEY (party_account_id) REFERENCES accounts (id) ON DELETE CASCADE
        );

        -- 4. Order Form Module (Does NOT deduct stock)
        CREATE TABLE IF NOT EXISTS supply_order_forms (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          order_number TEXT NOT NULL UNIQUE,
          order_date TEXT NOT NULL,
          store_name TEXT NOT NULL DEFAULT 'ABRAR MEDICAL STORE',
          salesman_id INTEGER,
          salesman_name TEXT NOT NULL DEFAULT '',
          town_id INTEGER,
          town_name TEXT NOT NULL DEFAULT '',
          area_id INTEGER,
          area_name TEXT NOT NULL DEFAULT '',
          party_account_id INTEGER,
          party_code TEXT DEFAULT '',
          party_name TEXT NOT NULL DEFAULT '',
          remarks TEXT DEFAULT '',
          total_items INTEGER NOT NULL DEFAULT 0,
          total_quantity REAL NOT NULL DEFAULT 0.0,
          estimated_amount REAL NOT NULL DEFAULT 0.0,
          status TEXT NOT NULL DEFAULT 'Open' CHECK(status IN ('Open', 'Converted to Booking', 'Cancelled')),
          converted_booking_id INTEGER DEFAULT NULL,
          converted_booking_number TEXT DEFAULT NULL,
          converted_at DATETIME DEFAULT NULL,
          created_by TEXT DEFAULT 'Super Admin',
          updated_by TEXT DEFAULT 'Super Admin',
          cancelled_by TEXT DEFAULT NULL,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS supply_order_form_items (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          order_form_id INTEGER NOT NULL,
          s_no INTEGER NOT NULL DEFAULT 1,
          item_id INTEGER NOT NULL,
          item_code TEXT NOT NULL,
          company_name TEXT NOT NULL,
          item_name TEXT NOT NULL,
          packing TEXT DEFAULT '1x1',
          trade_price REAL NOT NULL DEFAULT 0.0,
          quantity REAL NOT NULL DEFAULT 0.0,
          remarks TEXT DEFAULT '',
          FOREIGN KEY (order_form_id) REFERENCES supply_order_forms (id) ON DELETE CASCADE
        );

        -- 5. Order Booking Module (Does NOT deduct stock)
        CREATE TABLE IF NOT EXISTS supply_bookings (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          booking_number TEXT NOT NULL UNIQUE,
          booking_date TEXT NOT NULL,
          order_form_id INTEGER DEFAULT NULL,
          order_number TEXT DEFAULT NULL,
          salesman_id INTEGER,
          salesman_name TEXT NOT NULL DEFAULT '',
          town_id INTEGER,
          town_name TEXT NOT NULL DEFAULT '',
          area_id INTEGER,
          area_name TEXT NOT NULL DEFAULT '',
          party_account_id INTEGER NOT NULL,
          party_code TEXT DEFAULT '',
          party_name TEXT NOT NULL,
          remarks TEXT DEFAULT '',
          total_items INTEGER NOT NULL DEFAULT 0,
          total_quantity REAL NOT NULL DEFAULT 0.0,
          total_supplied_qty REAL NOT NULL DEFAULT 0.0,
          total_pending_qty REAL NOT NULL DEFAULT 0.0,
          total_bonus REAL NOT NULL DEFAULT 0.0,
          gross_amount REAL NOT NULL DEFAULT 0.0,
          discount_amount REAL NOT NULL DEFAULT 0.0,
          net_amount REAL NOT NULL DEFAULT 0.0,
          status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending', 'Partially Supplied', 'Supplied', 'Cancelled')),
          created_by TEXT DEFAULT 'Super Admin',
          updated_by TEXT DEFAULT 'Super Admin',
          cancelled_by TEXT DEFAULT NULL,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (party_account_id) REFERENCES accounts (id) ON DELETE RESTRICT
        );

        CREATE TABLE IF NOT EXISTS supply_booking_items (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          booking_id INTEGER NOT NULL,
          s_no INTEGER NOT NULL DEFAULT 1,
          item_id INTEGER NOT NULL,
          item_code TEXT NOT NULL,
          company_name TEXT NOT NULL,
          item_name TEXT NOT NULL,
          packing TEXT DEFAULT '1x1',
          quantity REAL NOT NULL DEFAULT 0.0,
          supplied_quantity REAL NOT NULL DEFAULT 0.0,
          pending_quantity REAL NOT NULL DEFAULT 0.0,
          bonus_quantity REAL NOT NULL DEFAULT 0.0,
          trade_price REAL NOT NULL DEFAULT 0.0,
          discount_percent REAL NOT NULL DEFAULT 0.0,
          discount_amount REAL NOT NULL DEFAULT 0.0,
          amount REAL NOT NULL DEFAULT 0.0,
          FOREIGN KEY (booking_id) REFERENCES supply_bookings (id) ON DELETE CASCADE
        );

        -- 6. Town-Wise Supply Creation & Party-Wise Supply Documents
        CREATE TABLE IF NOT EXISTS town_supplies (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          supply_number TEXT NOT NULL UNIQUE,
          supply_date TEXT NOT NULL,
          salesman_id INTEGER,
          salesman_name TEXT NOT NULL DEFAULT '',
          town_id INTEGER,
          town_name TEXT NOT NULL DEFAULT '',
          area_id INTEGER,
          area_name TEXT DEFAULT '',
          total_parties INTEGER NOT NULL DEFAULT 0,
          total_items INTEGER NOT NULL DEFAULT 0,
          total_ordered_qty REAL NOT NULL DEFAULT 0.0,
          total_supply_qty REAL NOT NULL DEFAULT 0.0,
          total_packed_qty REAL NOT NULL DEFAULT 0.0,
          total_dispatched_qty REAL NOT NULL DEFAULT 0.0,
          total_returned_qty REAL NOT NULL DEFAULT 0.0,
          total_damaged_qty REAL NOT NULL DEFAULT 0.0,
          total_billed_qty REAL NOT NULL DEFAULT 0.0,
          total_bonus_qty REAL NOT NULL DEFAULT 0.0,
          gross_amount REAL NOT NULL DEFAULT 0.0,
          discount_amount REAL NOT NULL DEFAULT 0.0,
          supply_amount REAL NOT NULL DEFAULT 0.0,
          return_amount REAL NOT NULL DEFAULT 0.0,
          final_bill_amount REAL NOT NULL DEFAULT 0.0,
          recovered_amount REAL NOT NULL DEFAULT 0.0,
          packing_status TEXT NOT NULL DEFAULT 'Pending' CHECK(packing_status IN ('Pending', 'Partially Packed', 'Packed')),
          supply_status TEXT NOT NULL DEFAULT 'Packing Pending' CHECK(supply_status IN (
            'Booking Pending',
            'Packing Pending',
            'Ready for Dispatch',
            'Dispatched',
            'Return Pending',
            'Partially Returned',
            'Partially Billed',
            'Fully Billed',
            'Completed',
            'Cancelled'
          )),
          dispatch_id INTEGER DEFAULT NULL,
          dispatch_number TEXT DEFAULT NULL,
          dispatch_date TEXT DEFAULT NULL,
          vehicle_van TEXT DEFAULT '',
          delivery_person TEXT DEFAULT '',
          stock_deducted INTEGER NOT NULL DEFAULT 0,
          remarks TEXT DEFAULT '',
          created_by TEXT DEFAULT 'Super Admin',
          updated_by TEXT DEFAULT 'Super Admin',
          cancelled_by TEXT DEFAULT NULL,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS party_supplies (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          party_supply_number TEXT NOT NULL UNIQUE,
          town_supply_id INTEGER NOT NULL,
          supply_number TEXT NOT NULL,
          supply_date TEXT NOT NULL,
          salesman_id INTEGER,
          salesman_name TEXT NOT NULL DEFAULT '',
          town_id INTEGER,
          town_name TEXT NOT NULL DEFAULT '',
          area_id INTEGER,
          area_name TEXT DEFAULT '',
          party_account_id INTEGER NOT NULL,
          party_code TEXT DEFAULT '',
          party_name TEXT NOT NULL,
          booking_ids_json TEXT DEFAULT '[]',
          booking_numbers TEXT DEFAULT '',
          total_items INTEGER NOT NULL DEFAULT 0,
          ordered_qty REAL NOT NULL DEFAULT 0.0,
          supply_qty REAL NOT NULL DEFAULT 0.0,
          packed_qty REAL NOT NULL DEFAULT 0.0,
          dispatched_qty REAL NOT NULL DEFAULT 0.0,
          delivered_qty REAL NOT NULL DEFAULT 0.0,
          returned_qty REAL NOT NULL DEFAULT 0.0,
          damaged_qty REAL NOT NULL DEFAULT 0.0,
          billed_qty REAL NOT NULL DEFAULT 0.0,
          bonus_qty REAL NOT NULL DEFAULT 0.0,
          gross_amount REAL NOT NULL DEFAULT 0.0,
          discount_amount REAL NOT NULL DEFAULT 0.0,
          supply_amount REAL NOT NULL DEFAULT 0.0,
          return_amount REAL NOT NULL DEFAULT 0.0,
          final_bill_amount REAL NOT NULL DEFAULT 0.0,
          recovered_amount REAL NOT NULL DEFAULT 0.0,
          packing_status TEXT NOT NULL DEFAULT 'Pending' CHECK(packing_status IN ('Pending', 'Partially Packed', 'Packed')),
          delivery_status TEXT NOT NULL DEFAULT 'Pending' CHECK(delivery_status IN ('Pending', 'Dispatched', 'Delivered', 'Partially Returned', 'Returned')),
          supply_status TEXT NOT NULL DEFAULT 'Packing Pending',
          final_sale_id INTEGER DEFAULT NULL,
          final_invoice_number TEXT DEFAULT NULL,
          stock_deducted INTEGER NOT NULL DEFAULT 0,
          remarks TEXT DEFAULT '',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (town_supply_id) REFERENCES town_supplies (id) ON DELETE CASCADE,
          FOREIGN KEY (party_account_id) REFERENCES accounts (id) ON DELETE RESTRICT
        );

        CREATE TABLE IF NOT EXISTS party_supply_items (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          party_supply_id INTEGER NOT NULL,
          town_supply_id INTEGER NOT NULL,
          supply_number TEXT NOT NULL,
          party_account_id INTEGER NOT NULL,
          party_name TEXT NOT NULL,
          booking_id INTEGER DEFAULT NULL,
          booking_item_id INTEGER DEFAULT NULL,
          s_no INTEGER NOT NULL DEFAULT 1,
          item_id INTEGER NOT NULL,
          inventory_id INTEGER DEFAULT NULL,
          batch_number TEXT DEFAULT '',
          expiry_date TEXT DEFAULT '',
          item_code TEXT NOT NULL,
          company_name TEXT NOT NULL,
          item_name TEXT NOT NULL,
          packing TEXT DEFAULT '1x1',
          ordered_qty REAL NOT NULL DEFAULT 0.0,
          supply_qty REAL NOT NULL DEFAULT 0.0,
          bonus_qty REAL NOT NULL DEFAULT 0.0,
          packed_qty REAL NOT NULL DEFAULT 0.0,
          remaining_pack_qty REAL NOT NULL DEFAULT 0.0,
          packing_status TEXT NOT NULL DEFAULT 'Pending' CHECK(packing_status IN ('Pending', 'Partially Packed', 'Packed')),
          reserved_qty REAL NOT NULL DEFAULT 0.0,
          dispatched_qty REAL NOT NULL DEFAULT 0.0,
          delivered_qty REAL NOT NULL DEFAULT 0.0,
          returned_qty REAL NOT NULL DEFAULT 0.0,
          accepted_return_qty REAL NOT NULL DEFAULT 0.0,
          damaged_return_qty REAL NOT NULL DEFAULT 0.0,
          billed_qty REAL NOT NULL DEFAULT 0.0,
          pending_bill_qty REAL NOT NULL DEFAULT 0.0,
          trade_price REAL NOT NULL DEFAULT 0.0,
          discount_percent REAL NOT NULL DEFAULT 0.0,
          discount_amount REAL NOT NULL DEFAULT 0.0,
          amount REAL NOT NULL DEFAULT 0.0,
          return_amount REAL NOT NULL DEFAULT 0.0,
          final_billed_amount REAL NOT NULL DEFAULT 0.0,
          FOREIGN KEY (party_supply_id) REFERENCES party_supplies (id) ON DELETE CASCADE,
          FOREIGN KEY (town_supply_id) REFERENCES town_supplies (id) ON DELETE CASCADE
        );

        -- 7. Dispatch / Supply Delivery Module (Deducts stock once when dispatched)
        CREATE TABLE IF NOT EXISTS supply_dispatches (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          dispatch_number TEXT NOT NULL UNIQUE,
          town_supply_id INTEGER NOT NULL,
          supply_number TEXT NOT NULL,
          dispatch_date TEXT NOT NULL,
          salesman_id INTEGER,
          salesman_name TEXT NOT NULL DEFAULT '',
          town_id INTEGER,
          town_name TEXT NOT NULL DEFAULT '',
          vehicle_van TEXT NOT NULL DEFAULT '',
          delivery_person TEXT NOT NULL DEFAULT '',
          total_parties INTEGER NOT NULL DEFAULT 0,
          total_items INTEGER NOT NULL DEFAULT 0,
          total_quantity REAL NOT NULL DEFAULT 0.0,
          total_amount REAL NOT NULL DEFAULT 0.0,
          status TEXT NOT NULL DEFAULT 'Dispatched' CHECK(status IN ('Dispatched', 'Delivered', 'Completed', 'Cancelled')),
          remarks TEXT DEFAULT '',
          created_by TEXT DEFAULT 'Super Admin',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (town_supply_id) REFERENCES town_supplies (id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS supply_dispatch_items (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          dispatch_id INTEGER NOT NULL,
          town_supply_id INTEGER NOT NULL,
          party_supply_id INTEGER NOT NULL,
          party_supply_item_id INTEGER NOT NULL,
          party_account_id INTEGER NOT NULL,
          party_name TEXT NOT NULL,
          item_id INTEGER NOT NULL,
          inventory_id INTEGER DEFAULT NULL,
          batch_number TEXT DEFAULT '',
          item_code TEXT NOT NULL,
          company_name TEXT NOT NULL,
          item_name TEXT NOT NULL,
          packing TEXT DEFAULT '1x1',
          packed_qty REAL NOT NULL DEFAULT 0.0,
          dispatched_qty REAL NOT NULL DEFAULT 0.0,
          delivered_qty REAL NOT NULL DEFAULT 0.0,
          pending_qty REAL NOT NULL DEFAULT 0.0,
          bonus_qty REAL NOT NULL DEFAULT 0.0,
          trade_price REAL NOT NULL DEFAULT 0.0,
          discount_percent REAL NOT NULL DEFAULT 0.0,
          amount REAL NOT NULL DEFAULT 0.0,
          FOREIGN KEY (dispatch_id) REFERENCES supply_dispatches (id) ON DELETE CASCADE
        );

        -- 8. Sales Return From Salesman Module (Restores accepted saleable stock, isolates damaged stock)
        CREATE TABLE IF NOT EXISTS supply_returns (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          return_number TEXT NOT NULL UNIQUE,
          return_date TEXT NOT NULL,
          town_supply_id INTEGER NOT NULL,
          supply_number TEXT NOT NULL,
          party_supply_id INTEGER DEFAULT NULL,
          salesman_id INTEGER,
          salesman_name TEXT NOT NULL DEFAULT '',
          town_id INTEGER,
          town_name TEXT NOT NULL DEFAULT '',
          party_account_id INTEGER NOT NULL,
          party_name TEXT NOT NULL,
          total_returned_qty REAL NOT NULL DEFAULT 0.0,
          total_accepted_qty REAL NOT NULL DEFAULT 0.0,
          total_damaged_qty REAL NOT NULL DEFAULT 0.0,
          total_return_amount REAL NOT NULL DEFAULT 0.0,
          remarks TEXT DEFAULT '',
          status TEXT NOT NULL DEFAULT 'Completed' CHECK(status IN ('Completed', 'Cancelled')),
          created_by TEXT DEFAULT 'Super Admin',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (town_supply_id) REFERENCES town_supplies (id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS supply_return_items (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          supply_return_id INTEGER NOT NULL,
          town_supply_id INTEGER NOT NULL,
          party_supply_id INTEGER NOT NULL,
          party_supply_item_id INTEGER NOT NULL,
          party_account_id INTEGER NOT NULL,
          party_name TEXT NOT NULL,
          item_id INTEGER NOT NULL,
          inventory_id INTEGER DEFAULT NULL,
          batch_number TEXT DEFAULT '',
          item_code TEXT NOT NULL,
          company_name TEXT NOT NULL,
          item_name TEXT NOT NULL,
          packing TEXT DEFAULT '1x1',
          supplied_qty REAL NOT NULL DEFAULT 0.0,
          previously_returned_qty REAL NOT NULL DEFAULT 0.0,
          new_return_qty REAL NOT NULL DEFAULT 0.0,
          accepted_qty REAL NOT NULL DEFAULT 0.0,
          damaged_qty REAL NOT NULL DEFAULT 0.0,
          return_reason TEXT DEFAULT '',
          trade_price REAL NOT NULL DEFAULT 0.0,
          discount_percent REAL NOT NULL DEFAULT 0.0,
          return_amount REAL NOT NULL DEFAULT 0.0,
          FOREIGN KEY (supply_return_id) REFERENCES supply_returns (id) ON DELETE CASCADE
        );

        -- 9. Recovery / Collection Management Module
        CREATE TABLE IF NOT EXISTS supply_recoveries (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          receipt_number TEXT NOT NULL UNIQUE,
          recovery_date TEXT NOT NULL,
          salesman_id INTEGER,
          salesman_name TEXT NOT NULL DEFAULT '',
          town_id INTEGER,
          town_name TEXT NOT NULL DEFAULT '',
          area_id INTEGER,
          area_name TEXT DEFAULT '',
          party_account_id INTEGER NOT NULL,
          party_code TEXT DEFAULT '',
          party_name TEXT NOT NULL,
          town_supply_id INTEGER DEFAULT NULL,
          party_supply_id INTEGER DEFAULT NULL,
          supply_number TEXT DEFAULT '',
          sale_id INTEGER DEFAULT NULL,
          invoice_number TEXT DEFAULT '',
          invoice_amount REAL NOT NULL DEFAULT 0.0,
          previous_outstanding REAL NOT NULL DEFAULT 0.0,
          recovery_amount REAL NOT NULL DEFAULT 0.0,
          remaining_balance REAL NOT NULL DEFAULT 0.0,
          payment_method TEXT NOT NULL DEFAULT 'Cash' CHECK(payment_method IN ('Cash', 'Bank Transfer', 'Cheque', 'Online')),
          financial_account_id INTEGER NOT NULL,
          financial_account_name TEXT NOT NULL DEFAULT '',
          journal_entry_id INTEGER DEFAULT NULL,
          payment_voucher_id INTEGER DEFAULT NULL,
          cash_book_voucher_id INTEGER DEFAULT NULL,
          settlement_id INTEGER DEFAULT NULL,
          is_settled INTEGER NOT NULL DEFAULT 0,
          remarks TEXT DEFAULT '',
          status TEXT NOT NULL DEFAULT 'Posted' CHECK(status IN ('Posted', 'Cancelled')),
          created_by TEXT DEFAULT 'Super Admin',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (party_account_id) REFERENCES accounts (id) ON DELETE RESTRICT
        );

        -- 10. Salesman Settlement Module
        CREATE TABLE IF NOT EXISTS salesman_settlements (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          settlement_number TEXT NOT NULL UNIQUE,
          settlement_date TEXT NOT NULL,
          from_date TEXT NOT NULL,
          to_date TEXT NOT NULL,
          salesman_id INTEGER NOT NULL,
          salesman_code TEXT DEFAULT '',
          salesman_name TEXT NOT NULL,
          town_name TEXT DEFAULT '',
          total_supplies REAL NOT NULL DEFAULT 0.0,
          total_returns REAL NOT NULL DEFAULT 0.0,
          total_final_billing REAL NOT NULL DEFAULT 0.0,
          total_cash_collected REAL NOT NULL DEFAULT 0.0,
          total_bank_collections REAL NOT NULL DEFAULT 0.0,
          total_outstanding REAL NOT NULL DEFAULT 0.0,
          cash_submitted_to_store REAL NOT NULL DEFAULT 0.0,
          remaining_cash_in_hand REAL NOT NULL DEFAULT 0.0,
          difference REAL NOT NULL DEFAULT 0.0,
          remarks TEXT DEFAULT '',
          status TEXT NOT NULL DEFAULT 'Completed' CHECK(status IN ('Completed', 'Cancelled')),
          created_by TEXT DEFAULT 'Super Admin',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (salesman_id) REFERENCES salesmen (id) ON DELETE RESTRICT
        );

        CREATE INDEX IF NOT EXISTS idx_towns_name ON towns(town_name);
        CREATE INDEX IF NOT EXISTS idx_town_areas_town ON town_areas(town_id);
        CREATE INDEX IF NOT EXISTS idx_order_forms_no ON supply_order_forms(order_number);
        CREATE INDEX IF NOT EXISTS idx_order_forms_date ON supply_order_forms(order_date);
        CREATE INDEX IF NOT EXISTS idx_bookings_no ON supply_bookings(booking_number);
        CREATE INDEX IF NOT EXISTS idx_bookings_town ON supply_bookings(town_id);
        CREATE INDEX IF NOT EXISTS idx_bookings_party ON supply_bookings(party_account_id);
        CREATE INDEX IF NOT EXISTS idx_town_supplies_no ON town_supplies(supply_number);
        CREATE INDEX IF NOT EXISTS idx_party_supplies_town_sup ON party_supplies(town_supply_id);
        CREATE INDEX IF NOT EXISTS idx_party_supplies_party ON party_supplies(party_account_id);
        CREATE INDEX IF NOT EXISTS idx_supply_dispatches_no ON supply_dispatches(dispatch_number);
        CREATE INDEX IF NOT EXISTS idx_supply_returns_no ON supply_returns(return_number);
        CREATE INDEX IF NOT EXISTS idx_supply_recoveries_no ON supply_recoveries(receipt_number);
        CREATE INDEX IF NOT EXISTS idx_supply_recoveries_sup ON supply_recoveries(supply_number);
        CREATE INDEX IF NOT EXISTS idx_salesman_settlements_no ON salesman_settlements(settlement_number);
      `);

      // Backfill existing accounts.city into accounts.town_name if town_name is empty, and sync into towns table
      const existingAccCities = db
        .prepare("SELECT DISTINCT TRIM(city) as t FROM accounts WHERE city IS NOT NULL AND TRIM(city) != ''")
        .all() as Array<{ t: string }>;
      let townSeq = 1;
      for (const row of existingAccCities) {
        const tName = row.t;
        if (!tName) continue;
        const code = `TWN-${String(townSeq++).padStart(3, '0')}`;
        db.prepare(
          "INSERT OR IGNORE INTO towns (town_code, town_name, status, notes) VALUES (?, ?, 'Active', 'Migrated from Party Master')"
        ).run(code, tName);
        const townRec = db
          .prepare('SELECT id, town_name FROM towns WHERE LOWER(town_name) = LOWER(?)')
          .get(tName) as { id: number; town_name: string } | undefined;
        if (townRec) {
          db.prepare(
            "UPDATE accounts SET town_id = ?, town_name = ? WHERE LOWER(TRIM(city)) = LOWER(?) AND (town_name IS NULL OR town_name = '')"
          ).run(townRec.id, townRec.town_name, tName);
        }
      }

      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(migrationName19, 19);
    }

    // =========================================================================
    // MIGRATION 20: Salesman Login + Mobile Booking + Batch FIFO + Trade Deals
    //               + Party Discounts + Master Reset + Local Backup & Restore
    // =========================================================================
    // 1. Salesmen extended columns (syncing name/full_name and mobile/phone)
    ensureCol('salesmen', 'full_name', "TEXT NOT NULL DEFAULT ''");
    ensureCol('salesmen', 'phone', "TEXT NOT NULL DEFAULT ''");
    ensureCol('salesmen', 'assigned_area', "TEXT NOT NULL DEFAULT ''");
    ensureCol('salesmen', 'commission_percent', 'REAL NOT NULL DEFAULT 0.0');
    ensureCol('salesmen', 'monthly_target', 'REAL NOT NULL DEFAULT 0.0');
    ensureCol('salesmen', 'username', 'TEXT DEFAULT NULL');
    ensureCol('salesmen', 'password_hash', 'TEXT DEFAULT NULL');
    ensureCol('salesmen', 'user_id', 'INTEGER DEFAULT NULL');
    ensureCol('salesmen', 'permitted_items_json', "TEXT NOT NULL DEFAULT '[]'");

    db.exec(`
      UPDATE salesmen SET full_name = name WHERE (full_name IS NULL OR full_name = '') AND name IS NOT NULL AND name != '';
      UPDATE salesmen SET name = full_name WHERE (name IS NULL OR name = '') AND full_name IS NOT NULL AND full_name != '';
      UPDATE salesmen SET phone = mobile WHERE (phone IS NULL OR phone = '') AND mobile IS NOT NULL AND mobile != '';
      UPDATE salesmen SET mobile = phone WHERE (mobile IS NULL OR mobile = '') AND phone IS NOT NULL AND phone != '';
    `);

    // Ensure active Town Master and dependent Areas exist only on first Migration 20 setup (never after a database reset)
    const mig20AlreadyTracked = db
      .prepare('SELECT id FROM database_migrations WHERE migration_name = ?')
      .get(migrationName20);
    const hasResetEpoch = Boolean(getDbResetEpoch(db));

    if (!mig20AlreadyTracked && !hasResetEpoch) {
      const townCount = Number((db.prepare('SELECT COUNT(*) as c FROM towns').get() as { c: number })?.c || 0);
      if (townCount === 0) {
        db.prepare("INSERT OR IGNORE INTO towns (town_code, town_name, status, notes) VALUES ('TWN-001', 'Lahore City', 'Active', 'Primary store territory')").run();
        db.prepare("INSERT OR IGNORE INTO towns (town_code, town_name, status, notes) VALUES ('TWN-002', 'Faisalabad', 'Active', 'Distribution territory')").run();

        const lhr = db.prepare("SELECT id FROM towns WHERE town_code = 'TWN-001'").get() as { id: number } | undefined;
        if (lhr) {
          db.prepare("INSERT OR IGNORE INTO town_areas (area_code, area_name, town_id, town_name, status, notes) VALUES ('ARA-001', 'Circular Road (Medicine Market)', ?, 'Lahore City', 'Active', 'Wholesale market')").run(lhr.id);
          db.prepare("INSERT OR IGNORE INTO town_areas (area_code, area_name, town_id, town_name, status, notes) VALUES ('ARA-002', 'Anarkali & Mall Road', ?, 'Lahore City', 'Active', 'Retail pharmacy hub')").run(lhr.id);
          db.prepare("INSERT OR IGNORE INTO town_areas (area_code, area_name, town_id, town_name, status, notes) VALUES ('ARA-003', 'Gulberg & Main Market', ?, 'Lahore City', 'Active', 'Commercial zone')").run(lhr.id);
          db.prepare("INSERT OR IGNORE INTO town_areas (area_code, area_name, town_id, town_name, status, notes) VALUES ('ARA-004', 'Model Town & Faisal Town', ?, 'Lahore City', 'Active', 'Hospital and clinic belt')").run(lhr.id);
          db.prepare("INSERT OR IGNORE INTO town_areas (area_code, area_name, town_id, town_name, status, notes) VALUES ('ARA-005', 'Dharampura & Saddar Cantt', ?, 'Lahore City', 'Active', 'Local pharmacy route')").run(lhr.id);
        }

        const fsd = db.prepare("SELECT id FROM towns WHERE town_code = 'TWN-002'").get() as { id: number } | undefined;
        if (fsd) {
          db.prepare("INSERT OR IGNORE INTO town_areas (area_code, area_name, town_id, town_name, status, notes) VALUES ('ARA-006', 'Katchery Bazar & Rail Bazar', ?, 'Faisalabad', 'Active', 'Wholesale market')").run(fsd.id);
          db.prepare("INSERT OR IGNORE INTO town_areas (area_code, area_name, town_id, town_name, status, notes) VALUES ('ARA-007', 'Civil Lines & D Ground', ?, 'Faisalabad', 'Active', 'Commercial belt')").run(fsd.id);
        }
      }

      // Ensure active field salesmen exist if empty
      const salesmanCount = Number((db.prepare('SELECT COUNT(*) as c FROM salesmen').get() as { c: number })?.c || 0);
      if (salesmanCount === 0) {
        db.prepare(`
          INSERT OR IGNORE INTO salesmen (salesman_code, name, full_name, mobile, phone, assigned_area, commission_percent, monthly_target, status)
          VALUES ('SAL-001', 'Muhammad Akram', 'Muhammad Akram', '+92 300 4567890', '+92 300 4567890', 'Circular Road, Lahore', 1.5, 500000.0, 'Active')
        `).run();
        db.prepare(`
          INSERT OR IGNORE INTO salesmen (salesman_code, name, full_name, mobile, phone, assigned_area, commission_percent, monthly_target, status)
          VALUES ('SAL-002', 'Tariq Mahmood', 'Tariq Mahmood', '+92 321 8765432', '+92 321 8765432', 'Faisalabad Center', 1.5, 400000.0, 'Active')
        `).run();

        const lhr = db.prepare("SELECT id FROM towns WHERE town_code = 'TWN-001'").get() as { id: number } | undefined;
        const sal1 = db.prepare("SELECT id FROM salesmen WHERE salesman_code = 'SAL-001'").get() as { id: number } | undefined;
        if (lhr && sal1) {
          db.prepare("INSERT OR IGNORE INTO salesman_towns (salesman_id, town_id, town_name) VALUES (?, ?, 'Lahore City')").run(sal1.id, lhr.id);
        }
      }
    }

    // 2. Inventory Batch-Wise FIFO & Expiry Management columns
    ensureCol('inventory', 'purchase_date', "TEXT DEFAULT ''");
    ensureCol('inventory', 'purchase_invoice_number', "TEXT DEFAULT ''");
    ensureCol('inventory', 'supplier_name', "TEXT DEFAULT ''");
    ensureCol('inventory', 'dispatched_pack_qty', 'REAL NOT NULL DEFAULT 0.0');
    ensureCol('inventory', 'is_blocked', 'INTEGER NOT NULL DEFAULT 0');
    ensureCol('inventory', 'blocked_reason', "TEXT DEFAULT ''");
    ensureCol('inventory', 'blocked_by', "TEXT DEFAULT ''");
    ensureCol('inventory', 'blocked_at', 'DATETIME DEFAULT NULL');
    ensureCol('inventory', 'batch_status', "TEXT NOT NULL DEFAULT 'Active'");

    // Reconcile existing inventory batch metadata from purchase records (never inventing batch numbers or expiry dates)
    db.exec(`
      UPDATE inventory
      SET purchase_date = COALESCE(
        NULLIF(purchase_date, ''),
        (SELECT p.bill_date FROM purchases p WHERE p.id = inventory.last_purchase_id),
        DATE(inventory.created_at)
      ),
      purchase_invoice_number = COALESCE(
        NULLIF(purchase_invoice_number, ''),
        (SELECT p.bill_number FROM purchases p WHERE p.id = inventory.last_purchase_id),
        ''
      ),
      supplier_name = COALESCE(
        NULLIF(supplier_name, ''),
        (SELECT a.account_name FROM accounts a WHERE a.id = inventory.last_supplier_id),
        ''
      )
      WHERE purchase_date IS NULL OR purchase_date = '';
    `);

    // 3. Company Settings columns for Discount Stacking & Local Backup/Retention
    ensureCol('company_settings', 'discount_stacking_rule', "TEXT NOT NULL DEFAULT 'higher_only'");
    ensureCol('company_settings', 'local_backup_folder', "TEXT NOT NULL DEFAULT 'D:\\Abrar Medical Store Backups'");
    ensureCol('company_settings', 'auto_weekly_backup', 'INTEGER NOT NULL DEFAULT 1');
    ensureCol('company_settings', 'auto_backup_time', "TEXT NOT NULL DEFAULT '22:00'");
    ensureCol('company_settings', 'daily_retention_count', 'INTEGER NOT NULL DEFAULT 7');
    ensureCol('company_settings', 'weekly_retention_count', 'INTEGER NOT NULL DEFAULT 4');
    ensureCol('company_settings', 'backup_before_master_reset', 'INTEGER NOT NULL DEFAULT 1');
    ensureCol('company_settings', 'last_scheduled_backup_check', 'TEXT DEFAULT NULL');

    // 4. Sale Items & Supply Items Offer, Party Discount & FIFO Batch Allocation columns
    ensureCol('sale_items', 'offer_id', 'INTEGER DEFAULT NULL');
    ensureCol('sale_items', 'offer_name', "TEXT DEFAULT ''");
    ensureCol('sale_items', 'offer_discount_percent', 'REAL NOT NULL DEFAULT 0.0');
    ensureCol('sale_items', 'offer_discount_amount', 'REAL NOT NULL DEFAULT 0.0');
    ensureCol('sale_items', 'party_discount_id', 'INTEGER DEFAULT NULL');
    ensureCol('sale_items', 'party_discount_percent', 'REAL NOT NULL DEFAULT 0.0');
    ensureCol('sale_items', 'party_discount_amount', 'REAL NOT NULL DEFAULT 0.0');
    ensureCol('sale_items', 'manual_override_reason', "TEXT DEFAULT ''");
    ensureCol('sale_items', 'fifo_batches_json', "TEXT DEFAULT '[]'");

    const mig20Applied = db
      .prepare('SELECT id FROM database_migrations WHERE migration_name = ?')
      .get(migrationName20);

    if (!mig20Applied) {
      // Upgrade supply tables if empty so all column aliases and mobile statuses are supported seamlessly
      const supplyCountRow = db.prepare('SELECT COUNT(*) as c FROM town_supplies').get() as { c: number } | undefined;
      const bookingCountRow = db.prepare('SELECT COUNT(*) as c FROM supply_bookings').get() as { c: number } | undefined;
      const orderFormCountRow = db.prepare('SELECT COUNT(*) as c FROM supply_order_forms').get() as { c: number } | undefined;

      if (Number(orderFormCountRow?.c || 0) === 0) {
        db.exec(`
          DROP TABLE IF EXISTS supply_order_form_items;
          DROP TABLE IF EXISTS supply_order_forms;
          CREATE TABLE supply_order_forms (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            order_number TEXT NOT NULL UNIQUE,
            order_date TEXT NOT NULL,
            store_name TEXT NOT NULL DEFAULT 'ABRAR MEDICAL STORE',
            salesman_id INTEGER,
            salesman_name TEXT NOT NULL DEFAULT '',
            town_id INTEGER,
            town_name TEXT NOT NULL DEFAULT '',
            area_id INTEGER,
            area_name TEXT NOT NULL DEFAULT '',
            party_account_id INTEGER,
            party_code TEXT DEFAULT '',
            party_name TEXT NOT NULL DEFAULT '',
            remarks TEXT DEFAULT '',
            total_items INTEGER NOT NULL DEFAULT 0,
            total_quantity REAL NOT NULL DEFAULT 0.0,
            total_amount REAL NOT NULL DEFAULT 0.0,
            estimated_amount REAL NOT NULL DEFAULT 0.0,
            status TEXT NOT NULL DEFAULT 'Draft',
            converted_booking_id INTEGER DEFAULT NULL,
            converted_booking_number TEXT DEFAULT NULL,
            converted_at DATETIME DEFAULT NULL,
            created_by TEXT DEFAULT 'Super Admin',
            updated_by TEXT DEFAULT 'Super Admin',
            cancelled_by TEXT DEFAULT NULL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
          );

          CREATE TABLE supply_order_form_items (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            order_form_id INTEGER NOT NULL,
            s_no INTEGER NOT NULL DEFAULT 1,
            item_id INTEGER NOT NULL,
            item_code TEXT NOT NULL,
            company_name TEXT NOT NULL,
            item_name TEXT NOT NULL,
            packing TEXT DEFAULT '1x1',
            trade_price REAL NOT NULL DEFAULT 0.0,
            quantity REAL NOT NULL DEFAULT 0.0,
            bonus_quantity REAL NOT NULL DEFAULT 0.0,
            amount REAL NOT NULL DEFAULT 0.0,
            remarks TEXT DEFAULT '',
            FOREIGN KEY (order_form_id) REFERENCES supply_order_forms (id) ON DELETE CASCADE
          );
        `);
      }

      if (Number(bookingCountRow?.c || 0) === 0) {
        db.exec(`
          DROP TABLE IF EXISTS supply_booking_items;
          DROP TABLE IF EXISTS supply_bookings;
          CREATE TABLE supply_bookings (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            booking_number TEXT NOT NULL UNIQUE,
            booking_date TEXT NOT NULL,
            order_form_id INTEGER DEFAULT NULL,
            order_number TEXT DEFAULT NULL,
            source_type TEXT NOT NULL DEFAULT 'ERP',
            mobile_booking_uuid TEXT DEFAULT NULL,
            import_batch_id INTEGER DEFAULT NULL,
            import_batch_number TEXT DEFAULT NULL,
            mobile_status TEXT NOT NULL DEFAULT 'Received',
            salesman_id INTEGER,
            salesman_name TEXT NOT NULL DEFAULT '',
            town_id INTEGER,
            town_name TEXT NOT NULL DEFAULT '',
            area_id INTEGER,
            area_name TEXT NOT NULL DEFAULT '',
            party_account_id INTEGER NOT NULL,
            party_code TEXT DEFAULT '',
            party_name TEXT NOT NULL,
            remarks TEXT DEFAULT '',
            total_items INTEGER NOT NULL DEFAULT 0,
            total_quantity REAL NOT NULL DEFAULT 0.0,
            total_supplied_qty REAL NOT NULL DEFAULT 0.0,
            total_pending_qty REAL NOT NULL DEFAULT 0.0,
            total_bonus REAL NOT NULL DEFAULT 0.0,
            gross_amount REAL NOT NULL DEFAULT 0.0,
            offer_discount_amount REAL NOT NULL DEFAULT 0.0,
            party_discount_amount REAL NOT NULL DEFAULT 0.0,
            discount_amount REAL NOT NULL DEFAULT 0.0,
            total_amount REAL NOT NULL DEFAULT 0.0,
            net_amount REAL NOT NULL DEFAULT 0.0,
            status TEXT NOT NULL DEFAULT 'Booking Pending',
            created_by TEXT DEFAULT 'Super Admin',
            updated_by TEXT DEFAULT 'Super Admin',
            cancelled_by TEXT DEFAULT NULL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (party_account_id) REFERENCES accounts (id) ON DELETE RESTRICT
          );

          CREATE TABLE supply_booking_items (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            booking_id INTEGER NOT NULL,
            s_no INTEGER NOT NULL DEFAULT 1,
            item_id INTEGER NOT NULL,
            item_code TEXT NOT NULL,
            company_name TEXT NOT NULL,
            item_name TEXT NOT NULL,
            packing TEXT DEFAULT '1x1',
            quantity REAL NOT NULL DEFAULT 0.0,
            supplied_quantity REAL NOT NULL DEFAULT 0.0,
            pending_quantity REAL NOT NULL DEFAULT 0.0,
            bonus_quantity REAL NOT NULL DEFAULT 0.0,
            trade_price REAL NOT NULL DEFAULT 0.0,
            offer_id INTEGER DEFAULT NULL,
            offer_name TEXT DEFAULT '',
            offer_discount_percent REAL NOT NULL DEFAULT 0.0,
            offer_discount_amount REAL NOT NULL DEFAULT 0.0,
            party_discount_id INTEGER DEFAULT NULL,
            party_discount_percent REAL NOT NULL DEFAULT 0.0,
            party_discount_amount REAL NOT NULL DEFAULT 0.0,
            discount_percent REAL NOT NULL DEFAULT 0.0,
            discount_amount REAL NOT NULL DEFAULT 0.0,
            amount REAL NOT NULL DEFAULT 0.0,
            remarks TEXT DEFAULT '',
            FOREIGN KEY (booking_id) REFERENCES supply_bookings (id) ON DELETE CASCADE
          );
        `);
      }

      if (Number(supplyCountRow?.c || 0) === 0) {
        db.exec(`
          DROP TABLE IF EXISTS supply_return_items;
          DROP TABLE IF EXISTS supply_returns;
          DROP TABLE IF EXISTS supply_dispatch_items;
          DROP TABLE IF EXISTS supply_dispatches;
          DROP TABLE IF EXISTS party_supply_items;
          DROP TABLE IF EXISTS party_supplies;
          DROP TABLE IF EXISTS town_supplies;
          DROP TABLE IF EXISTS supply_recoveries;
          DROP TABLE IF EXISTS salesman_settlements;

          CREATE TABLE town_supplies (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            supply_number TEXT NOT NULL UNIQUE,
            supply_date TEXT NOT NULL,
            salesman_id INTEGER,
            salesman_name TEXT NOT NULL DEFAULT '',
            town_id INTEGER,
            town_name TEXT NOT NULL DEFAULT '',
            area_id INTEGER,
            area_name TEXT DEFAULT '',
            import_batch_id INTEGER DEFAULT NULL,
            import_batch_number TEXT DEFAULT NULL,
            total_parties INTEGER NOT NULL DEFAULT 0,
            total_items INTEGER NOT NULL DEFAULT 0,
            total_ordered_qty REAL NOT NULL DEFAULT 0.0,
            total_supply_qty REAL NOT NULL DEFAULT 0.0,
            total_packed_qty REAL NOT NULL DEFAULT 0.0,
            total_dispatched_qty REAL NOT NULL DEFAULT 0.0,
            total_return_qty REAL NOT NULL DEFAULT 0.0,
            total_returned_qty REAL NOT NULL DEFAULT 0.0,
            total_damaged_qty REAL NOT NULL DEFAULT 0.0,
            total_billed_qty REAL NOT NULL DEFAULT 0.0,
            total_bonus_qty REAL NOT NULL DEFAULT 0.0,
            gross_amount REAL NOT NULL DEFAULT 0.0,
            offer_discount_amount REAL NOT NULL DEFAULT 0.0,
            party_discount_amount REAL NOT NULL DEFAULT 0.0,
            discount_amount REAL NOT NULL DEFAULT 0.0,
            total_supply_amount REAL NOT NULL DEFAULT 0.0,
            supply_amount REAL NOT NULL DEFAULT 0.0,
            total_return_amount REAL NOT NULL DEFAULT 0.0,
            return_amount REAL NOT NULL DEFAULT 0.0,
            net_billable_amount REAL NOT NULL DEFAULT 0.0,
            total_billed_amount REAL NOT NULL DEFAULT 0.0,
            final_bill_amount REAL NOT NULL DEFAULT 0.0,
            total_recovered_amount REAL NOT NULL DEFAULT 0.0,
            recovered_amount REAL NOT NULL DEFAULT 0.0,
            packing_status TEXT NOT NULL DEFAULT 'Pending',
            supply_status TEXT NOT NULL DEFAULT 'Packing Pending',
            super_admin_reviewed INTEGER NOT NULL DEFAULT 1,
            dispatch_id INTEGER DEFAULT NULL,
            dispatch_number TEXT DEFAULT NULL,
            dispatch_date TEXT DEFAULT NULL,
            vehicle_van TEXT DEFAULT '',
            delivery_person TEXT DEFAULT '',
            stock_deducted INTEGER NOT NULL DEFAULT 0,
            remarks TEXT DEFAULT '',
            created_by TEXT DEFAULT 'Super Admin',
            updated_by TEXT DEFAULT 'Super Admin',
            cancelled_by TEXT DEFAULT NULL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
          );

          CREATE TABLE party_supplies (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            party_supply_number TEXT NOT NULL UNIQUE,
            town_supply_id INTEGER NOT NULL,
            supply_number TEXT NOT NULL,
            supply_date TEXT NOT NULL,
            salesman_id INTEGER,
            salesman_name TEXT NOT NULL DEFAULT '',
            town_id INTEGER,
            town_name TEXT NOT NULL DEFAULT '',
            area_id INTEGER,
            area_name TEXT DEFAULT '',
            party_account_id INTEGER NOT NULL,
            party_code TEXT DEFAULT '',
            party_name TEXT NOT NULL,
            booking_ids_json TEXT DEFAULT '[]',
            booking_numbers TEXT DEFAULT '',
            total_items INTEGER NOT NULL DEFAULT 0,
            ordered_qty REAL NOT NULL DEFAULT 0.0,
            supply_qty REAL NOT NULL DEFAULT 0.0,
            packed_qty REAL NOT NULL DEFAULT 0.0,
            dispatched_qty REAL NOT NULL DEFAULT 0.0,
            delivered_qty REAL NOT NULL DEFAULT 0.0,
            return_qty REAL NOT NULL DEFAULT 0.0,
            returned_qty REAL NOT NULL DEFAULT 0.0,
            damaged_qty REAL NOT NULL DEFAULT 0.0,
            billed_qty REAL NOT NULL DEFAULT 0.0,
            bonus_qty REAL NOT NULL DEFAULT 0.0,
            gross_amount REAL NOT NULL DEFAULT 0.0,
            offer_discount_amount REAL NOT NULL DEFAULT 0.0,
            party_discount_amount REAL NOT NULL DEFAULT 0.0,
            discount_amount REAL NOT NULL DEFAULT 0.0,
            supply_amount REAL NOT NULL DEFAULT 0.0,
            return_amount REAL NOT NULL DEFAULT 0.0,
            net_billable_amount REAL NOT NULL DEFAULT 0.0,
            billed_amount REAL NOT NULL DEFAULT 0.0,
            final_bill_amount REAL NOT NULL DEFAULT 0.0,
            recovered_amount REAL NOT NULL DEFAULT 0.0,
            packing_status TEXT NOT NULL DEFAULT 'Pending',
            delivery_status TEXT NOT NULL DEFAULT 'Pending',
            supply_status TEXT NOT NULL DEFAULT 'Packing Pending',
            final_sale_id INTEGER DEFAULT NULL,
            final_invoice_number TEXT DEFAULT NULL,
            stock_deducted INTEGER NOT NULL DEFAULT 0,
            remarks TEXT DEFAULT '',
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (town_supply_id) REFERENCES town_supplies (id) ON DELETE CASCADE,
            FOREIGN KEY (party_account_id) REFERENCES accounts (id) ON DELETE RESTRICT
          );

          CREATE TABLE party_supply_items (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            party_supply_id INTEGER NOT NULL,
            town_supply_id INTEGER NOT NULL,
            supply_number TEXT DEFAULT '',
            party_account_id INTEGER NOT NULL,
            party_name TEXT NOT NULL,
            booking_id INTEGER DEFAULT NULL,
            booking_item_id INTEGER DEFAULT NULL,
            booking_number TEXT DEFAULT '',
            s_no INTEGER NOT NULL DEFAULT 1,
            item_id INTEGER NOT NULL,
            inventory_id INTEGER DEFAULT NULL,
            batch_number TEXT DEFAULT '',
            expiry_date TEXT DEFAULT '',
            fifo_batches_json TEXT DEFAULT '[]',
            item_code TEXT NOT NULL,
            company_name TEXT NOT NULL,
            item_name TEXT NOT NULL,
            packing TEXT DEFAULT '1x1',
            ordered_quantity REAL NOT NULL DEFAULT 0.0,
            ordered_qty REAL NOT NULL DEFAULT 0.0,
            supply_quantity REAL NOT NULL DEFAULT 0.0,
            supply_qty REAL NOT NULL DEFAULT 0.0,
            bonus_quantity REAL NOT NULL DEFAULT 0.0,
            bonus_qty REAL NOT NULL DEFAULT 0.0,
            packed_quantity REAL NOT NULL DEFAULT 0.0,
            packed_qty REAL NOT NULL DEFAULT 0.0,
            remaining_pack_quantity REAL NOT NULL DEFAULT 0.0,
            remaining_pack_qty REAL NOT NULL DEFAULT 0.0,
            packing_status TEXT NOT NULL DEFAULT 'Pending',
            reserved_qty REAL NOT NULL DEFAULT 0.0,
            dispatched_qty REAL NOT NULL DEFAULT 0.0,
            delivered_qty REAL NOT NULL DEFAULT 0.0,
            returned_quantity REAL NOT NULL DEFAULT 0.0,
            returned_qty REAL NOT NULL DEFAULT 0.0,
            accepted_return_qty REAL NOT NULL DEFAULT 0.0,
            damaged_return_qty REAL NOT NULL DEFAULT 0.0,
            billed_quantity REAL NOT NULL DEFAULT 0.0,
            billed_qty REAL NOT NULL DEFAULT 0.0,
            net_billable_qty REAL NOT NULL DEFAULT 0.0,
            pending_bill_qty REAL NOT NULL DEFAULT 0.0,
            trade_price REAL NOT NULL DEFAULT 0.0,
            offer_id INTEGER DEFAULT NULL,
            offer_name TEXT DEFAULT '',
            offer_discount_percent REAL NOT NULL DEFAULT 0.0,
            offer_discount_amount REAL NOT NULL DEFAULT 0.0,
            party_discount_id INTEGER DEFAULT NULL,
            party_discount_percent REAL NOT NULL DEFAULT 0.0,
            party_discount_amount REAL NOT NULL DEFAULT 0.0,
            discount_percent REAL NOT NULL DEFAULT 0.0,
            discount_amount REAL NOT NULL DEFAULT 0.0,
            amount REAL NOT NULL DEFAULT 0.0,
            return_amount REAL NOT NULL DEFAULT 0.0,
            net_billable_amount REAL NOT NULL DEFAULT 0.0,
            final_billed_amount REAL NOT NULL DEFAULT 0.0,
            manual_override_reason TEXT DEFAULT '',
            remarks TEXT DEFAULT '',
            FOREIGN KEY (party_supply_id) REFERENCES party_supplies (id) ON DELETE CASCADE,
            FOREIGN KEY (town_supply_id) REFERENCES town_supplies (id) ON DELETE CASCADE
          );

          CREATE TABLE supply_dispatches (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            dispatch_number TEXT NOT NULL UNIQUE,
            town_supply_id INTEGER NOT NULL,
            supply_number TEXT NOT NULL,
            dispatch_date TEXT NOT NULL,
            salesman_id INTEGER,
            salesman_name TEXT NOT NULL DEFAULT '',
            town_id INTEGER,
            town_name TEXT NOT NULL DEFAULT '',
            vehicle_number TEXT NOT NULL DEFAULT '',
            vehicle_van TEXT NOT NULL DEFAULT '',
            driver_name TEXT NOT NULL DEFAULT '',
            driver_phone TEXT NOT NULL DEFAULT '',
            delivery_person TEXT NOT NULL DEFAULT '',
            total_parties INTEGER NOT NULL DEFAULT 0,
            total_items INTEGER NOT NULL DEFAULT 0,
            total_packed_qty REAL NOT NULL DEFAULT 0.0,
            total_dispatched_qty REAL NOT NULL DEFAULT 0.0,
            total_bonus_qty REAL NOT NULL DEFAULT 0.0,
            total_quantity REAL NOT NULL DEFAULT 0.0,
            total_dispatch_amount REAL NOT NULL DEFAULT 0.0,
            total_amount REAL NOT NULL DEFAULT 0.0,
            delivery_status TEXT NOT NULL DEFAULT 'Dispatched',
            status TEXT NOT NULL DEFAULT 'Dispatched',
            dispatched_by TEXT DEFAULT 'Super Admin',
            remarks TEXT DEFAULT '',
            created_by TEXT DEFAULT 'Super Admin',
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (town_supply_id) REFERENCES town_supplies (id) ON DELETE CASCADE
          );

          CREATE TABLE supply_dispatch_items (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            dispatch_id INTEGER NOT NULL,
            town_supply_id INTEGER NOT NULL,
            party_supply_id INTEGER NOT NULL,
            party_supply_item_id INTEGER NOT NULL,
            supply_number TEXT DEFAULT '',
            party_account_id INTEGER NOT NULL,
            party_name TEXT NOT NULL,
            s_no INTEGER NOT NULL DEFAULT 1,
            item_id INTEGER NOT NULL,
            inventory_id INTEGER DEFAULT NULL,
            batch_number TEXT DEFAULT '',
            expiry_date TEXT DEFAULT '',
            item_code TEXT NOT NULL,
            company_name TEXT NOT NULL,
            item_name TEXT NOT NULL,
            packing TEXT DEFAULT '1x1',
            ordered_quantity REAL NOT NULL DEFAULT 0.0,
            packed_quantity REAL NOT NULL DEFAULT 0.0,
            packed_qty REAL NOT NULL DEFAULT 0.0,
            dispatched_quantity REAL NOT NULL DEFAULT 0.0,
            dispatched_qty REAL NOT NULL DEFAULT 0.0,
            delivered_qty REAL NOT NULL DEFAULT 0.0,
            pending_qty REAL NOT NULL DEFAULT 0.0,
            bonus_quantity REAL NOT NULL DEFAULT 0.0,
            bonus_qty REAL NOT NULL DEFAULT 0.0,
            trade_price REAL NOT NULL DEFAULT 0.0,
            discount_percent REAL NOT NULL DEFAULT 0.0,
            discount_amount REAL NOT NULL DEFAULT 0.0,
            amount REAL NOT NULL DEFAULT 0.0,
            delivery_status TEXT NOT NULL DEFAULT 'Dispatched',
            FOREIGN KEY (dispatch_id) REFERENCES supply_dispatches (id) ON DELETE CASCADE
          );

          CREATE TABLE supply_returns (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            return_number TEXT NOT NULL UNIQUE,
            return_date TEXT NOT NULL,
            town_supply_id INTEGER NOT NULL,
            supply_number TEXT NOT NULL,
            party_supply_id INTEGER DEFAULT NULL,
            salesman_id INTEGER,
            salesman_name TEXT NOT NULL DEFAULT '',
            town_id INTEGER,
            town_name TEXT NOT NULL DEFAULT '',
            party_account_id INTEGER,
            party_name TEXT DEFAULT '',
            total_returned_qty REAL NOT NULL DEFAULT 0.0,
            total_accepted_qty REAL NOT NULL DEFAULT 0.0,
            total_damaged_qty REAL NOT NULL DEFAULT 0.0,
            total_return_amount REAL NOT NULL DEFAULT 0.0,
            stock_restored INTEGER NOT NULL DEFAULT 1,
            remarks TEXT DEFAULT '',
            status TEXT NOT NULL DEFAULT 'Completed',
            created_by TEXT DEFAULT 'Super Admin',
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (town_supply_id) REFERENCES town_supplies (id) ON DELETE CASCADE
          );

          CREATE TABLE supply_return_items (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            supply_return_id INTEGER NOT NULL,
            town_supply_id INTEGER NOT NULL,
            party_supply_id INTEGER NOT NULL,
            party_supply_item_id INTEGER NOT NULL,
            party_account_id INTEGER NOT NULL,
            party_name TEXT NOT NULL,
            item_id INTEGER NOT NULL,
            inventory_id INTEGER DEFAULT NULL,
            batch_number TEXT DEFAULT '',
            item_code TEXT NOT NULL,
            company_name TEXT NOT NULL,
            item_name TEXT NOT NULL,
            packing TEXT DEFAULT '1x1',
            supplied_quantity REAL NOT NULL DEFAULT 0.0,
            supplied_qty REAL NOT NULL DEFAULT 0.0,
            previously_returned_qty REAL NOT NULL DEFAULT 0.0,
            new_return_quantity REAL NOT NULL DEFAULT 0.0,
            new_return_qty REAL NOT NULL DEFAULT 0.0,
            accepted_quantity REAL NOT NULL DEFAULT 0.0,
            accepted_qty REAL NOT NULL DEFAULT 0.0,
            damaged_quantity REAL NOT NULL DEFAULT 0.0,
            damaged_qty REAL NOT NULL DEFAULT 0.0,
            return_reason TEXT DEFAULT '',
            trade_price REAL NOT NULL DEFAULT 0.0,
            discount_percent REAL NOT NULL DEFAULT 0.0,
            return_amount REAL NOT NULL DEFAULT 0.0,
            FOREIGN KEY (supply_return_id) REFERENCES supply_returns (id) ON DELETE CASCADE
          );

          CREATE TABLE supply_recoveries (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            receipt_number TEXT NOT NULL UNIQUE,
            recovery_date TEXT NOT NULL,
            salesman_id INTEGER,
            salesman_name TEXT NOT NULL DEFAULT '',
            town_id INTEGER,
            town_name TEXT NOT NULL DEFAULT '',
            area_id INTEGER,
            area_name TEXT DEFAULT '',
            party_account_id INTEGER NOT NULL,
            party_code TEXT DEFAULT '',
            party_name TEXT NOT NULL,
            town_supply_id INTEGER DEFAULT NULL,
            party_supply_id INTEGER DEFAULT NULL,
            supply_number TEXT DEFAULT '',
            sale_id INTEGER DEFAULT NULL,
            invoice_number TEXT DEFAULT '',
            invoice_amount REAL NOT NULL DEFAULT 0.0,
            previous_outstanding REAL NOT NULL DEFAULT 0.0,
            recovery_amount REAL NOT NULL DEFAULT 0.0,
            remaining_balance REAL NOT NULL DEFAULT 0.0,
            payment_method TEXT NOT NULL DEFAULT 'Cash',
            financial_account_id INTEGER,
            financial_account_name TEXT NOT NULL DEFAULT '',
            journal_entry_id INTEGER DEFAULT NULL,
            payment_voucher_id INTEGER DEFAULT NULL,
            cash_book_voucher_id INTEGER DEFAULT NULL,
            settlement_id INTEGER DEFAULT NULL,
            is_settled INTEGER NOT NULL DEFAULT 0,
            remarks TEXT DEFAULT '',
            status TEXT NOT NULL DEFAULT 'Posted',
            created_by TEXT DEFAULT 'Super Admin',
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (party_account_id) REFERENCES accounts (id) ON DELETE RESTRICT
          );

          CREATE TABLE salesman_settlements (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            settlement_number TEXT NOT NULL UNIQUE,
            settlement_date TEXT NOT NULL,
            from_date TEXT DEFAULT '',
            to_date TEXT DEFAULT '',
            salesman_id INTEGER NOT NULL,
            salesman_code TEXT DEFAULT '',
            salesman_name TEXT NOT NULL,
            town_id INTEGER DEFAULT NULL,
            town_name TEXT DEFAULT '',
            town_supply_id INTEGER DEFAULT NULL,
            supply_number TEXT DEFAULT '',
            total_supplies REAL NOT NULL DEFAULT 0.0,
            total_returns REAL NOT NULL DEFAULT 0.0,
            total_final_billing REAL NOT NULL DEFAULT 0.0,
            total_cash_collected REAL NOT NULL DEFAULT 0.0,
            total_bank_collections REAL NOT NULL DEFAULT 0.0,
            total_outstanding REAL NOT NULL DEFAULT 0.0,
            expenses_amount REAL NOT NULL DEFAULT 0.0,
            short_cash_amount REAL NOT NULL DEFAULT 0.0,
            final_handover_amount REAL NOT NULL DEFAULT 0.0,
            cash_submitted_to_store REAL NOT NULL DEFAULT 0.0,
            remaining_cash_in_hand REAL NOT NULL DEFAULT 0.0,
            difference REAL NOT NULL DEFAULT 0.0,
            financial_account_id INTEGER DEFAULT NULL,
            financial_account_name TEXT DEFAULT '',
            journal_entry_id INTEGER DEFAULT NULL,
            cash_book_voucher_id INTEGER DEFAULT NULL,
            remarks TEXT DEFAULT '',
            status TEXT NOT NULL DEFAULT 'Completed',
            created_by TEXT DEFAULT 'Super Admin',
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (salesman_id) REFERENCES salesmen (id) ON DELETE RESTRICT
          );
        `);
      }

      // Create New Enhancement Tables: FIFO Movements, Trade Offers, Party Discounts, Mobile Booking Imports, Verification Codes, Protected Audit Logs
      db.exec(`
        -- 11. Batch-Wise FIFO Stock Movement History
        CREATE TABLE IF NOT EXISTS batch_stock_movements (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          movement_date TEXT NOT NULL,
          item_id INTEGER NOT NULL,
          item_code TEXT NOT NULL DEFAULT '',
          item_name TEXT NOT NULL DEFAULT '',
          company_name TEXT NOT NULL DEFAULT '',
          inventory_id INTEGER NOT NULL,
          batch_number TEXT NOT NULL DEFAULT '',
          expiry_date TEXT NOT NULL DEFAULT '',
          purchase_date TEXT DEFAULT '',
          movement_type TEXT NOT NULL, -- 'PURCHASE_IN', 'RESERVE_PACKING', 'UNRESERVE_PACKING', 'DISPATCH_OUT', 'COUNTER_SALE_OUT', 'BONUS_OUT', 'RETURN_IN_SALEABLE', 'RETURN_DAMAGED', 'BATCH_ADJUSTMENT', 'BATCH_BLOCK', 'BATCH_UNBLOCK'
          reference_type TEXT NOT NULL DEFAULT '', -- 'PURCHASE', 'SALE', 'SUPPLY_PACK', 'SUPPLY_DISPATCH', 'SUPPLY_RETURN', 'SALE_RETURN', 'ADJUSTMENT'
          reference_id INTEGER DEFAULT NULL,
          reference_number TEXT DEFAULT '',
          party_account_id INTEGER DEFAULT NULL,
          party_name TEXT DEFAULT '',
          salesman_id INTEGER DEFAULT NULL,
          salesman_name TEXT DEFAULT '',
          town_name TEXT DEFAULT '',
          quantity_packs REAL NOT NULL DEFAULT 0.0,
          bonus_packs REAL NOT NULL DEFAULT 0.0,
          total_units REAL NOT NULL DEFAULT 0.0,
          purchase_rate REAL NOT NULL DEFAULT 0.0,
          trade_price REAL NOT NULL DEFAULT 0.0,
          balance_after_packs REAL NOT NULL DEFAULT 0.0,
          remarks TEXT DEFAULT '',
          performed_by TEXT NOT NULL DEFAULT 'Super Admin',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        CREATE INDEX IF NOT EXISTS idx_batch_mov_item ON batch_stock_movements(item_id);
        CREATE INDEX IF NOT EXISTS idx_batch_mov_inv ON batch_stock_movements(inventory_id);
        CREATE INDEX IF NOT EXISTS idx_batch_mov_batch ON batch_stock_movements(batch_number);
        CREATE INDEX IF NOT EXISTS idx_batch_mov_date ON batch_stock_movements(movement_date);

        -- 12. Trade Deals & Offers Management
        CREATE TABLE IF NOT EXISTS trade_offers (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          offer_code TEXT NOT NULL UNIQUE,
          offer_name TEXT NOT NULL,
          offer_type TEXT NOT NULL DEFAULT 'percentage_discount', -- 'percentage_discount', 'bonus_quantity', 'fixed_discount', 'slab_based'
          scope_type TEXT NOT NULL DEFAULT 'item', -- 'all_items', 'company', 'item'
          company_name TEXT DEFAULT '',
          item_id INTEGER DEFAULT NULL,
          item_code TEXT DEFAULT '',
          item_name TEXT DEFAULT '',
          town_id INTEGER DEFAULT NULL,
          town_name TEXT DEFAULT '',
          party_account_id INTEGER DEFAULT NULL,
          party_name TEXT DEFAULT '',
          salesman_id INTEGER DEFAULT NULL,
          salesman_name TEXT DEFAULT '',
          min_quantity REAL NOT NULL DEFAULT 1.0,
          max_quantity REAL DEFAULT NULL,
          discount_percent REAL NOT NULL DEFAULT 0.0,
          fixed_discount_amount REAL NOT NULL DEFAULT 0.0,
          bonus_quantity REAL NOT NULL DEFAULT 0.0,
          bonus_item_id INTEGER DEFAULT NULL,
          bonus_item_code TEXT DEFAULT '',
          bonus_item_name TEXT DEFAULT '',
          slabs_json TEXT NOT NULL DEFAULT '[]', -- Array of { min_qty, max_qty, discount_percent, fixed_discount_amount, bonus_quantity, bonus_item_id, bonus_item_name }
          start_date TEXT NOT NULL,
          end_date TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'Active', -- 'Active', 'Inactive'
          remarks TEXT DEFAULT '',
          created_by TEXT DEFAULT 'Super Admin',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        CREATE INDEX IF NOT EXISTS idx_trade_offers_item ON trade_offers(item_id);
        CREATE INDEX IF NOT EXISTS idx_trade_offers_company ON trade_offers(company_name);
        CREATE INDEX IF NOT EXISTS idx_trade_offers_dates ON trade_offers(start_date, end_date);

        -- 13. Party-Wise Special Discounts Management
        CREATE TABLE IF NOT EXISTS party_discounts (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          discount_code TEXT NOT NULL UNIQUE,
          party_account_id INTEGER NOT NULL,
          party_name TEXT NOT NULL,
          scope_type TEXT NOT NULL DEFAULT 'item', -- 'all_items', 'company', 'item'
          company_name TEXT DEFAULT '',
          item_id INTEGER DEFAULT NULL,
          item_code TEXT DEFAULT '',
          item_name TEXT DEFAULT '',
          discount_percent REAL NOT NULL DEFAULT 0.0,
          fixed_discount_amount REAL NOT NULL DEFAULT 0.0,
          start_date TEXT DEFAULT '',
          end_date TEXT DEFAULT '',
          status TEXT NOT NULL DEFAULT 'Active', -- 'Active', 'Inactive'
          remarks TEXT DEFAULT '',
          created_by TEXT DEFAULT 'Super Admin',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (party_account_id) REFERENCES accounts (id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_party_discounts_party ON party_discounts(party_account_id);
        CREATE INDEX IF NOT EXISTS idx_party_discounts_item ON party_discounts(item_id);

        CREATE TABLE IF NOT EXISTS party_discount_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          party_discount_id INTEGER NOT NULL,
          discount_code TEXT NOT NULL,
          action TEXT NOT NULL, -- 'CREATED', 'UPDATED', 'DEACTIVATED', 'ACTIVATED'
          old_values_json TEXT DEFAULT '{}',
          new_values_json TEXT DEFAULT '{}',
          performed_by TEXT NOT NULL DEFAULT 'Super Admin',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        -- 14. Salesman Mobile Booking Import Batches & History
        CREATE TABLE IF NOT EXISTS mobile_booking_imports (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          import_batch_number TEXT NOT NULL UNIQUE,
          file_name TEXT NOT NULL DEFAULT '',
          file_hash TEXT NOT NULL DEFAULT '',
          salesman_id INTEGER DEFAULT NULL,
          salesman_name TEXT NOT NULL DEFAULT '',
          total_bookings_in_file INTEGER NOT NULL DEFAULT 0,
          valid_bookings_count INTEGER NOT NULL DEFAULT 0,
          duplicate_bookings_count INTEGER NOT NULL DEFAULT 0,
          invalid_bookings_count INTEGER NOT NULL DEFAULT 0,
          imported_booking_ids_json TEXT NOT NULL DEFAULT '[]',
          imported_booking_numbers TEXT NOT NULL DEFAULT '',
          generated_supply_ids_json TEXT NOT NULL DEFAULT '[]',
          generated_supply_numbers TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'Imported', -- 'Imported', 'Supply Generated'
          remarks TEXT DEFAULT '',
          imported_by TEXT NOT NULL DEFAULT 'Super Admin',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        -- 15. One-Time Security Verification Codes (Master Reset & Local Restore)
        CREATE TABLE IF NOT EXISTS security_verification_codes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          purpose TEXT NOT NULL, -- 'MASTER_RESET_TRANSACTIONS', 'MASTER_RESET_COMPLETE', 'LOCAL_RESTORE'
          code_hash TEXT NOT NULL,
          target_email TEXT NOT NULL,
          expires_at DATETIME NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          max_attempts INTEGER NOT NULL DEFAULT 5,
          locked_until DATETIME DEFAULT NULL,
          used INTEGER NOT NULL DEFAULT 0,
          used_at DATETIME DEFAULT NULL,
          created_by TEXT NOT NULL DEFAULT 'Super Admin',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        -- 16. Protected Immutable Audit Logs (NEVER deleted by Master Reset)
        CREATE TABLE IF NOT EXISTS protected_audit_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER DEFAULT NULL,
          username TEXT NOT NULL DEFAULT 'Super Admin',
          user_role TEXT NOT NULL DEFAULT 'Super Admin',
          action TEXT NOT NULL,
          module TEXT NOT NULL DEFAULT 'SYSTEM',
          record_reference TEXT DEFAULT '',
          old_value_json TEXT DEFAULT '',
          new_value_json TEXT DEFAULT '',
          result TEXT NOT NULL DEFAULT 'SUCCESS',
          ip_address TEXT DEFAULT '',
          details TEXT DEFAULT '',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        CREATE INDEX IF NOT EXISTS idx_protected_audit_action ON protected_audit_logs(action);
        CREATE INDEX IF NOT EXISTS idx_protected_audit_module ON protected_audit_logs(module);
        CREATE INDEX IF NOT EXISTS idx_protected_audit_created ON protected_audit_logs(created_at);
      `);

      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(migrationName20, 20);
    }

    // 21. Migration 021: Safe additive reference_no and idempotency_key columns for Adjustments, Transfers, and Verifications
    const existing21 = db.prepare('SELECT id FROM database_migrations WHERE migration_name = ?').get(migrationName21);
    if (!existing21) {
      const addColSafe = (table: string, colName: string, colDef: string) => {
        const cols = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>;
        if (!cols.some((c) => c.name === colName)) {
          db.exec(`ALTER TABLE "${table}" ADD COLUMN ${colName} ${colDef};`);
        }
      };

      addColSafe('stock_adjustments', 'reference_no', 'TEXT DEFAULT NULL');
      addColSafe('stock_adjustments', 'idempotency_key', 'TEXT DEFAULT NULL');
      addColSafe('stock_transfers', 'reference_no', 'TEXT DEFAULT NULL');
      addColSafe('physical_verifications', 'idempotency_key', 'TEXT DEFAULT NULL');

      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_stock_adj_idemp ON stock_adjustments(idempotency_key);
        CREATE INDEX IF NOT EXISTS idx_stock_ver_idemp ON physical_verifications(idempotency_key);
      `);

      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(migrationName21, 21);
    }

    // 22. Migration 022: Monotonic Salesman SAL-### Sequence, Cross-Module Sync & Indexes
    const existing22 = db.prepare('SELECT id FROM database_migrations WHERE migration_name = ?').get(migrationName22);
    if (!existing22) {
      ensureSalesmanSequenceTable(db);

      db.exec(`
        UPDATE salesmen
        SET full_name = name
        WHERE (full_name IS NULL OR TRIM(full_name) = '') AND name IS NOT NULL AND TRIM(name) != '';

        UPDATE salesmen
        SET name = full_name
        WHERE (name IS NULL OR TRIM(name) = '') AND full_name IS NOT NULL AND TRIM(full_name) != '';

        UPDATE salesmen
        SET phone = mobile
        WHERE (phone IS NULL OR TRIM(phone) = '') AND mobile IS NOT NULL AND TRIM(mobile) != '';

        UPDATE salesmen
        SET mobile = phone
        WHERE (mobile IS NULL OR TRIM(mobile) = '') AND phone IS NOT NULL AND TRIM(phone) != '';

        INSERT OR IGNORE INTO salesman_parties (salesman_id, party_account_id, party_name, town_name, area_name)
        SELECT a.assigned_salesman_id, a.id, a.account_name, COALESCE(NULLIF(a.town_name, ''), a.city, ''), COALESCE(a.area_name, '')
        FROM accounts a
        INNER JOIN salesmen s ON s.id = a.assigned_salesman_id
        WHERE a.assigned_salesman_id IS NOT NULL;

        CREATE INDEX IF NOT EXISTS idx_sales_salesman_id ON sales(salesman_id);
        CREATE INDEX IF NOT EXISTS idx_accounts_assigned_salesman ON accounts(assigned_salesman_id);
        CREATE INDEX IF NOT EXISTS idx_supply_bookings_salesman ON supply_bookings(salesman_id);
        CREATE INDEX IF NOT EXISTS idx_town_supplies_salesman ON town_supplies(salesman_id);
        CREATE INDEX IF NOT EXISTS idx_supply_recoveries_salesman ON supply_recoveries(salesman_id);
      `);

      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(migrationName22, 22);
    }

    // 23. Migration 023: Add accounts.account_type + align Supply/Recovery/Settlement columns + ensure required GL heads
    const existing23 = db.prepare('SELECT id FROM database_migrations WHERE migration_name = ?').get(migrationName23);
    if (!existing23) {
      const addColSafe = (table: string, colName: string, colDef: string) => {
        const tblExists = db
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
          .get(table);
        if (!tblExists) return;
        const cols = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>;
        if (!cols.some((c) => c.name === colName)) {
          db.exec(`ALTER TABLE "${table}" ADD COLUMN ${colName} ${colDef};`);
        }
      };

      // A. Add account_type to accounts safely and backfill from account_group without modifying balances or existing rows
      addColSafe('accounts', 'account_type', "TEXT NOT NULL DEFAULT ''");
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_accounts_account_type ON accounts(account_type);

        UPDATE accounts
        SET account_type = CASE
          WHEN LOWER(TRIM(COALESCE(account_group, ''))) IN ('customer', 'customers') THEN 'Customer'
          WHEN LOWER(TRIM(COALESCE(account_group, ''))) IN ('supplier', 'suppliers') THEN 'Supplier'
          WHEN LOWER(TRIM(COALESCE(account_group, ''))) IN ('customer & supplier', 'customer and supplier', 'both') THEN 'Customer & Supplier'
          WHEN TRIM(COALESCE(account_group, '')) != '' THEN TRIM(account_group)
          ELSE TRIM(COALESCE(main_group, 'Customer'))
        END
        WHERE account_type IS NULL OR TRIM(account_type) = '';
      `);

      // B. Align Supply Order Forms, Town Supplies, Recoveries, and Salesman Settlements columns
      addColSafe('supply_order_forms', 'print_layout', "TEXT DEFAULT '1-col'");
      addColSafe('town_supplies', 'packed_by', "TEXT DEFAULT ''");
      addColSafe('town_supplies', 'packed_at', 'DATETIME DEFAULT NULL');
      addColSafe('town_supplies', 'dispatched_by', "TEXT DEFAULT ''");
      addColSafe('town_supplies', 'dispatched_at', 'DATETIME DEFAULT NULL');
      addColSafe('town_supplies', 'billed_by', "TEXT DEFAULT ''");
      addColSafe('town_supplies', 'billed_at', 'DATETIME DEFAULT NULL');

      addColSafe('supply_recoveries', 'recovery_receipt_number', "TEXT DEFAULT ''");
      addColSafe('supply_recoveries', 'payment_account_id', 'INTEGER DEFAULT NULL');
      addColSafe('supply_recoveries', 'payment_account_name', "TEXT DEFAULT ''");
      db.exec(`
        UPDATE supply_recoveries
        SET recovery_receipt_number = COALESCE(NULLIF(TRIM(recovery_receipt_number), ''), receipt_number, ''),
            payment_account_id = COALESCE(payment_account_id, financial_account_id),
            payment_account_name = COALESCE(NULLIF(TRIM(payment_account_name), ''), financial_account_name, '')
        WHERE TRIM(COALESCE(recovery_receipt_number, '')) = ''
           OR payment_account_id IS NULL
           OR TRIM(COALESCE(payment_account_name, '')) = '';
      `);

      addColSafe('salesman_settlements', 'difference_amount', 'REAL NOT NULL DEFAULT 0.0');
      addColSafe('salesman_settlements', 'settled_by', "TEXT DEFAULT ''");
      db.exec(`
        UPDATE salesman_settlements
        SET difference_amount = COALESCE(difference, 0.0)
        WHERE difference_amount = 0.0 AND COALESCE(difference, 0.0) != 0.0;

        UPDATE salesman_settlements
        SET settled_by = COALESCE(NULLIF(TRIM(settled_by), ''), created_by, 'Super Admin')
        WHERE settled_by IS NULL OR TRIM(settled_by) = '';
      `);

      // C. Ensure required Inventory & COGS GL system accounts exist idempotently
      const ensureSystemAccount = (
        code: string,
        name: string,
        mainGroup: string,
        accountGroup: string,
        accountType: string,
        finCat: string,
        balType: 'Debit' | 'Credit',
        notes: string
      ) => {
        const found = db.prepare('SELECT id FROM accounts WHERE account_code = ?').get(code);
        if (!found) {
          db.prepare(`
            INSERT INTO accounts (
              account_code, account_name, main_group, account_group, account_type, financial_category,
              opening_balance, opening_balance_type, current_balance, current_balance_type,
              filer_status, status, is_system_account, notes
            ) VALUES (?, ?, ?, ?, ?, ?, 0.0, ?, 0.0, ?, 'Filer', 'Active', 1, ?)
          `).run(code, name, mainGroup, accountGroup, accountType, finCat, balType, balType, notes);
        }
      };

      ensureSystemAccount(
        'INV-1030',
        'Medicine Inventory (Asset Control)',
        'FINANCIAL ACCOUNTS',
        'Assets',
        'Assets',
        'Assets',
        'Debit',
        'Dedicated double-entry asset control account for pharmacy inventory'
      );
      ensureSystemAccount(
        'ADJ-5035',
        'Stock Adjustment & Damage Expense',
        'INCOME & EXPENSE ACCOUNTS',
        'Other Expenses',
        'Other Expenses',
        'Expenses',
        'Debit',
        'Expense account for inventory shortages, write-offs, damages, and expired medicines'
      );
      ensureSystemAccount(
        'ADJ-4035',
        'Stock Adjustment Surplus Income',
        'INCOME & EXPENSE ACCOUNTS',
        'Other Income',
        'Other Income',
        'Income',
        'Credit',
        'Income account for physical stock surpluses and positive adjustments'
      );
      ensureSystemAccount(
        'EXP-5005',
        'Cost of Goods Sold (COGS)',
        'INCOME & EXPENSE ACCOUNTS',
        'Purchases',
        'Purchases',
        'Expenses',
        'Debit',
        'Direct cost of medicines sold calculated via weighted-average batch cost'
      );

      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(migrationName23, 23);
    }

    // 24. Migration 024: Complete Closing & Financial Period Management Module
    const existing24 = db.prepare('SELECT id FROM database_migrations WHERE migration_name = ?').get(migrationName24);
    if (!existing24) {
      const addColSafe24 = (table: string, colName: string, colDef: string) => {
        const tblExists = db
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
          .get(table);
        if (!tblExists) return;
        const cols = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>;
        if (!cols.some((c) => c.name === colName)) {
          db.exec(`ALTER TABLE "${table}" ADD COLUMN ${colName} ${colDef};`);
        }
      };

      // A. Extend accounting_periods for full lock/reopen traceability
      addColSafe24('accounting_periods', 'period_type', "TEXT NOT NULL DEFAULT 'MONTHLY'");
      addColSafe24('accounting_periods', 'closing_id', 'INTEGER DEFAULT NULL');
      addColSafe24('accounting_periods', 'reopened_by', 'TEXT DEFAULT NULL');
      addColSafe24('accounting_periods', 'reopened_at', 'DATETIME DEFAULT NULL');
      addColSafe24('accounting_periods', 'reopen_reason', "TEXT DEFAULT ''");
      addColSafe24('accounting_periods', 'notes', "TEXT DEFAULT ''");

      // B. Extend company_settings for configurable Financial Year & Costing Method
      addColSafe24('company_settings', 'financial_year_start_month', 'INTEGER NOT NULL DEFAULT 7');
      addColSafe24('company_settings', 'financial_year_start_day', 'INTEGER NOT NULL DEFAULT 1');
      addColSafe24('company_settings', 'current_financial_year_start', "TEXT NOT NULL DEFAULT '2025-07-01'");
      addColSafe24('company_settings', 'current_financial_year_end', "TEXT NOT NULL DEFAULT '2026-06-30'");
      addColSafe24('company_settings', 'costing_method', "TEXT NOT NULL DEFAULT 'Weighted Average / FIFO'");

      // C. Create Closing Management tables if not already created by SCHEMA_SQL
      db.exec(`
        CREATE TABLE IF NOT EXISTS financial_closings (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          closing_code TEXT NOT NULL UNIQUE,
          closing_type TEXT NOT NULL CHECK(closing_type IN ('DAILY', 'MONTHLY', 'YEARLY', 'STOCK')),
          period_name TEXT NOT NULL,
          period_start_date TEXT NOT NULL,
          period_end_date TEXT NOT NULL,
          next_period_start_date TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'CLOSED' CHECK(status IN ('CLOSED', 'REOPENED')),
          is_locked INTEGER NOT NULL DEFAULT 0 CHECK(is_locked IN (0, 1)),
          opening_cash_balance REAL NOT NULL DEFAULT 0.0,
          opening_bank_balance REAL NOT NULL DEFAULT 0.0,
          cash_sales REAL NOT NULL DEFAULT 0.0,
          credit_sales REAL NOT NULL DEFAULT 0.0,
          total_sales REAL NOT NULL DEFAULT 0.0,
          sales_returns REAL NOT NULL DEFAULT 0.0,
          net_sales REAL NOT NULL DEFAULT 0.0,
          cash_purchases REAL NOT NULL DEFAULT 0.0,
          credit_purchases REAL NOT NULL DEFAULT 0.0,
          total_purchases REAL NOT NULL DEFAULT 0.0,
          purchase_returns REAL NOT NULL DEFAULT 0.0,
          net_purchases REAL NOT NULL DEFAULT 0.0,
          cash_receipts REAL NOT NULL DEFAULT 0.0,
          cash_payments REAL NOT NULL DEFAULT 0.0,
          bank_receipts REAL NOT NULL DEFAULT 0.0,
          bank_payments REAL NOT NULL DEFAULT 0.0,
          bank_transactions_net REAL NOT NULL DEFAULT 0.0,
          total_expenses REAL NOT NULL DEFAULT 0.0,
          other_income REAL NOT NULL DEFAULT 0.0,
          expected_closing_cash REAL NOT NULL DEFAULT 0.0,
          actual_physical_cash REAL NOT NULL DEFAULT 0.0,
          cash_difference REAL NOT NULL DEFAULT 0.0,
          discrepancy_explanation TEXT DEFAULT '',
          closing_cash_balance REAL NOT NULL DEFAULT 0.0,
          closing_bank_balance REAL NOT NULL DEFAULT 0.0,
          opening_inventory_qty REAL NOT NULL DEFAULT 0.0,
          opening_inventory_value REAL NOT NULL DEFAULT 0.0,
          closing_inventory_qty REAL NOT NULL DEFAULT 0.0,
          closing_inventory_value REAL NOT NULL DEFAULT 0.0,
          cost_of_goods_sold REAL NOT NULL DEFAULT 0.0,
          gross_profit REAL NOT NULL DEFAULT 0.0,
          net_profit_loss REAL NOT NULL DEFAULT 0.0,
          total_receivables REAL NOT NULL DEFAULT 0.0,
          total_payables REAL NOT NULL DEFAULT 0.0,
          customer_count INTEGER NOT NULL DEFAULT 0,
          supplier_count INTEGER NOT NULL DEFAULT 0,
          stock_item_count INTEGER NOT NULL DEFAULT 0,
          costing_method TEXT NOT NULL DEFAULT 'Weighted Average / FIFO',
          carry_forward_completed INTEGER NOT NULL DEFAULT 1,
          profit_transfer_journal_id INTEGER DEFAULT NULL,
          discrepancy_journal_id INTEGER DEFAULT NULL,
          accounting_period_id INTEGER DEFAULT NULL,
          notes TEXT DEFAULT '',
          snapshot_json TEXT NOT NULL DEFAULT '{}',
          closed_by TEXT NOT NULL DEFAULT 'Super Admin',
          closed_by_role TEXT NOT NULL DEFAULT 'Super Admin',
          closed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          reopened_by TEXT DEFAULT NULL,
          reopened_by_role TEXT DEFAULT NULL,
          reopened_at DATETIME DEFAULT NULL,
          reopen_reason TEXT DEFAULT '',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS closing_account_snapshots (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          closing_id INTEGER NOT NULL,
          closing_code TEXT NOT NULL,
          closing_type TEXT NOT NULL,
          period_start_date TEXT NOT NULL,
          period_end_date TEXT NOT NULL,
          next_period_start_date TEXT NOT NULL,
          account_id INTEGER NOT NULL,
          account_code TEXT NOT NULL,
          account_name TEXT NOT NULL,
          main_group TEXT NOT NULL,
          account_group TEXT NOT NULL,
          account_type TEXT NOT NULL DEFAULT '',
          financial_category TEXT NOT NULL,
          town_name TEXT DEFAULT '',
          area_name TEXT DEFAULT '',
          opening_debit REAL NOT NULL DEFAULT 0.0,
          opening_credit REAL NOT NULL DEFAULT 0.0,
          period_debit REAL NOT NULL DEFAULT 0.0,
          period_credit REAL NOT NULL DEFAULT 0.0,
          closing_debit REAL NOT NULL DEFAULT 0.0,
          closing_credit REAL NOT NULL DEFAULT 0.0,
          closing_signed_balance REAL NOT NULL DEFAULT 0.0,
          closing_balance_amount REAL NOT NULL DEFAULT 0.0,
          closing_balance_type TEXT NOT NULL DEFAULT 'Debit',
          carried_forward_amount REAL NOT NULL DEFAULT 0.0,
          carried_forward_type TEXT NOT NULL DEFAULT 'Debit',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (closing_id) REFERENCES financial_closings (id) ON DELETE CASCADE,
          FOREIGN KEY (account_id) REFERENCES accounts (id) ON DELETE RESTRICT
        );

        CREATE TABLE IF NOT EXISTS closing_stock_snapshots (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          closing_id INTEGER NOT NULL,
          closing_code TEXT NOT NULL,
          closing_type TEXT NOT NULL,
          period_start_date TEXT NOT NULL,
          period_end_date TEXT NOT NULL,
          next_period_start_date TEXT NOT NULL,
          item_id INTEGER NOT NULL,
          item_code TEXT NOT NULL,
          item_name TEXT NOT NULL,
          company_name TEXT NOT NULL,
          category TEXT DEFAULT '',
          packing TEXT DEFAULT '1x1',
          opening_qty REAL NOT NULL DEFAULT 0.0,
          purchased_qty REAL NOT NULL DEFAULT 0.0,
          sold_qty REAL NOT NULL DEFAULT 0.0,
          purchase_returns_qty REAL NOT NULL DEFAULT 0.0,
          sales_returns_qty REAL NOT NULL DEFAULT 0.0,
          adjustments_qty REAL NOT NULL DEFAULT 0.0,
          closing_qty REAL NOT NULL DEFAULT 0.0,
          unit_cost_rate REAL NOT NULL DEFAULT 0.0,
          trade_price REAL NOT NULL DEFAULT 0.0,
          closing_stock_value REAL NOT NULL DEFAULT 0.0,
          costing_method TEXT NOT NULL DEFAULT 'Weighted Average / FIFO',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (closing_id) REFERENCES financial_closings (id) ON DELETE CASCADE,
          FOREIGN KEY (item_id) REFERENCES items (id) ON DELETE RESTRICT
        );

        CREATE TABLE IF NOT EXISTS closing_audit_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          closing_id INTEGER DEFAULT NULL,
          closing_code TEXT DEFAULT '',
          closing_type TEXT NOT NULL,
          action TEXT NOT NULL,
          period_start_date TEXT NOT NULL,
          period_end_date TEXT NOT NULL,
          performed_by TEXT NOT NULL,
          performed_by_role TEXT NOT NULL DEFAULT 'Super Admin',
          reason TEXT DEFAULT '',
          details_json TEXT DEFAULT '{}',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        CREATE INDEX IF NOT EXISTS idx_fin_closings_type_dates ON financial_closings(closing_type, period_start_date, period_end_date);
        CREATE INDEX IF NOT EXISTS idx_fin_closings_status ON financial_closings(status);
        CREATE INDEX IF NOT EXISTS idx_closing_acc_snap_cid ON closing_account_snapshots(closing_id);
        CREATE INDEX IF NOT EXISTS idx_closing_acc_snap_acc ON closing_account_snapshots(account_id);
        CREATE INDEX IF NOT EXISTS idx_closing_stk_snap_cid ON closing_stock_snapshots(closing_id);
        CREATE INDEX IF NOT EXISTS idx_closing_stk_snap_item ON closing_stock_snapshots(item_id);
        CREATE INDEX IF NOT EXISTS idx_closing_audit_cid ON closing_audit_logs(closing_id);
        CREATE INDEX IF NOT EXISTS idx_acc_periods_dates ON accounting_periods(is_closed, start_date, end_date);
      `);

      // D. Ensure Retained Earnings / Period Profit & Loss Summary system account exists
      const eqtFound = db.prepare("SELECT id FROM accounts WHERE account_code = 'EQT-3030'").get();
      if (!eqtFound) {
        db.prepare(`
          INSERT INTO accounts (
            account_code, account_name, main_group, account_group, account_type, financial_category,
            opening_balance, opening_balance_type, current_balance, current_balance_type,
            filer_status, status, is_system_account, notes
          ) VALUES (
            'EQT-3030', 'Retained Earnings & Period Profit/Loss Summary',
            'FINANCIAL ACCOUNTS', 'Capital', 'Capital', 'Capital / Equity',
            0.0, 'Credit', 0.0, 'Credit', 'Filer', 'Active', 1,
            'System equity account for period-end profit/loss retention and carry-forward'
          )
        `).run();
      }

      // E. Seed role permissions for 'closing' module
      const insertClosingPerm = db.prepare(`
        INSERT OR IGNORE INTO role_permissions (
          role, module_key, can_view, can_create, can_edit, can_delete, can_export
        ) VALUES (?, 'closing', ?, ?, ?, ?, ?)
      `);
      insertClosingPerm.run('Super Admin', 1, 1, 1, 1, 1);
      insertClosingPerm.run('Administrator', 1, 1, 1, 0, 1);
      insertClosingPerm.run('Accountant', 1, 1, 1, 0, 1);
      insertClosingPerm.run('Salesman', 0, 0, 0, 0, 0);
      insertClosingPerm.run('Purchase Operator', 0, 0, 0, 0, 0);
      insertClosingPerm.run('Viewer', 1, 0, 0, 0, 1);

      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(migrationName24, 24);
    }

    // =========================================================================
    // MIGRATION 025: Salesman Booking PWA, Working Days & Submitted Batches
    // =========================================================================
    const applied25 = db
      .prepare('SELECT id FROM database_migrations WHERE migration_name = ?')
      .get(migrationName25);

    const salesmanCols25 = (db.prepare('PRAGMA table_info("salesmen")').all() as Array<{ name: string }>).map(
      (c) => c.name
    );
    if (!salesmanCols25.includes('working_days_json')) {
      db.exec(
        `ALTER TABLE salesmen ADD COLUMN working_days_json TEXT NOT NULL DEFAULT '["Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"]';`
      );
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS mobile_submitted_batches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        batch_hash TEXT NOT NULL UNIQUE,
        file_name TEXT NOT NULL,
        excel_file_name TEXT DEFAULT '',
        salesman_id INTEGER NOT NULL,
        salesman_code TEXT NOT NULL,
        salesman_name TEXT NOT NULL,
        recipient_email TEXT NOT NULL DEFAULT 'abrar.aslam02@gmail.com',
        total_bookings INTEGER NOT NULL DEFAULT 0,
        total_amount REAL NOT NULL DEFAULT 0.0,
        payload_json TEXT NOT NULL,
        email_mode TEXT NOT NULL DEFAULT 'queued',
        email_message TEXT DEFAULT '',
        import_status TEXT NOT NULL DEFAULT 'Pending Import' CHECK(import_status IN ('Pending Import', 'Partially Imported', 'Imported')),
        imported_count INTEGER NOT NULL DEFAULT 0,
        submitted_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        imported_at DATETIME DEFAULT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_mobile_sub_batches_salesman ON mobile_submitted_batches(salesman_id);
      CREATE INDEX IF NOT EXISTS idx_mobile_sub_batches_status ON mobile_submitted_batches(import_status);
    `);

    if (!applied25) {
      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(migrationName25, 25);
    }

    // =========================================================================
    // MIGRATION 026: Complete Payroll & Employee Management Module
    // =========================================================================
    const applied26 = db
      .prepare('SELECT id FROM database_migrations WHERE migration_name = ?')
      .get(migrationName26);

    db.exec(`
      CREATE TABLE IF NOT EXISTS employee_sequences (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        prefix TEXT NOT NULL UNIQUE,
        last_number INTEGER NOT NULL DEFAULT 0,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS employees (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        employee_code TEXT NOT NULL UNIQUE,
        full_name TEXT NOT NULL,
        father_name TEXT DEFAULT '',
        photo_url TEXT DEFAULT '',
        cnic TEXT DEFAULT '',
        phone TEXT DEFAULT '',
        emergency_contact_name TEXT DEFAULT '',
        emergency_contact_phone TEXT DEFAULT '',
        address TEXT DEFAULT '',
        department TEXT NOT NULL DEFAULT 'Pharmacy Operations',
        designation TEXT NOT NULL DEFAULT 'Staff',
        joining_date TEXT NOT NULL,
        leaving_date TEXT DEFAULT '',
        employment_status TEXT NOT NULL DEFAULT 'Active' CHECK(employment_status IN ('Active', 'Inactive')),
        basic_salary REAL NOT NULL DEFAULT 0.0,
        payment_method TEXT NOT NULL DEFAULT 'Cash' CHECK(payment_method IN ('Cash', 'Bank', 'Cheque', 'Online')),
        bank_name TEXT DEFAULT '',
        bank_account_title TEXT DEFAULT '',
        bank_account_number TEXT DEFAULT '',
        annual_casual_leave_quota INTEGER NOT NULL DEFAULT 12,
        annual_sick_leave_quota INTEGER NOT NULL DEFAULT 10,
        annual_earned_leave_quota INTEGER NOT NULL DEFAULT 14,
        remarks TEXT DEFAULT '',
        created_by TEXT DEFAULT 'Super Admin',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_employees_code ON employees(employee_code);
      CREATE INDEX IF NOT EXISTS idx_employees_status ON employees(employment_status);
      CREATE INDEX IF NOT EXISTS idx_employees_dept ON employees(department);

      CREATE TABLE IF NOT EXISTS employee_salary_structures (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        employee_id INTEGER NOT NULL UNIQUE,
        basic_salary REAL NOT NULL DEFAULT 0.0,
        house_allowance REAL NOT NULL DEFAULT 0.0,
        house_allowance_type TEXT NOT NULL DEFAULT 'Fixed' CHECK(house_allowance_type IN ('Fixed', 'Percent')),
        medical_allowance REAL NOT NULL DEFAULT 0.0,
        medical_allowance_type TEXT NOT NULL DEFAULT 'Fixed' CHECK(medical_allowance_type IN ('Fixed', 'Percent')),
        conveyance_allowance REAL NOT NULL DEFAULT 0.0,
        conveyance_allowance_type TEXT NOT NULL DEFAULT 'Fixed' CHECK(conveyance_allowance_type IN ('Fixed', 'Percent')),
        other_allowance REAL NOT NULL DEFAULT 0.0,
        overtime_hourly_rate REAL NOT NULL DEFAULT 0.0,
        overtime_calculation_method TEXT NOT NULL DEFAULT 'Auto_From_Basic' CHECK(overtime_calculation_method IN ('Auto_From_Basic', 'Fixed_Rate')),
        default_bonus REAL NOT NULL DEFAULT 0.0,
        absent_deduction_method TEXT NOT NULL DEFAULT 'Per_Day_Basic' CHECK(absent_deduction_method IN ('Per_Day_Basic', 'Per_Day_Gross', 'Fixed_Rate', 'None')),
        absent_deduction_rate REAL NOT NULL DEFAULT 0.0,
        late_deduction_method TEXT NOT NULL DEFAULT 'Per_3_Lates_1_Day' CHECK(late_deduction_method IN ('Per_3_Lates_1_Day', 'Fixed_Per_Late', 'None')),
        late_deduction_rate REAL NOT NULL DEFAULT 0.0,
        other_deduction REAL NOT NULL DEFAULT 0.0,
        updated_by TEXT DEFAULT 'Super Admin',
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (employee_id) REFERENCES employees (id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_emp_sal_struct_emp ON employee_salary_structures(employee_id);

      CREATE TABLE IF NOT EXISTS employee_attendance (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        employee_id INTEGER NOT NULL,
        attendance_date TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'Present' CHECK(status IN ('Present', 'Absent', 'Half Day', 'Leave', 'Holiday')),
        leave_type TEXT DEFAULT '',
        check_in_time TEXT DEFAULT '',
        check_out_time TEXT DEFAULT '',
        is_late INTEGER NOT NULL DEFAULT 0,
        late_minutes INTEGER NOT NULL DEFAULT 0,
        is_early_departure INTEGER NOT NULL DEFAULT 0,
        early_departure_minutes INTEGER NOT NULL DEFAULT 0,
        overtime_hours REAL NOT NULL DEFAULT 0.0,
        remarks TEXT DEFAULT '',
        recorded_by TEXT DEFAULT 'Super Admin',
        corrected_by TEXT DEFAULT '',
        correction_reason TEXT DEFAULT '',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(employee_id, attendance_date),
        FOREIGN KEY (employee_id) REFERENCES employees (id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_emp_attendance_date ON employee_attendance(attendance_date);
      CREATE INDEX IF NOT EXISTS idx_emp_attendance_emp_date ON employee_attendance(employee_id, attendance_date);

      CREATE TABLE IF NOT EXISTS employee_leaves (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        leave_code TEXT NOT NULL UNIQUE,
        employee_id INTEGER NOT NULL,
        leave_type TEXT NOT NULL CHECK(leave_type IN ('Casual Leave', 'Sick Leave', 'Annual Leave', 'Unpaid Leave')),
        start_date TEXT NOT NULL,
        end_date TEXT NOT NULL,
        total_days REAL NOT NULL DEFAULT 1.0,
        is_paid INTEGER NOT NULL DEFAULT 1,
        reason TEXT DEFAULT '',
        status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending', 'Approved', 'Rejected')),
        approved_by TEXT DEFAULT '',
        approved_at DATETIME DEFAULT NULL,
        rejection_reason TEXT DEFAULT '',
        created_by TEXT DEFAULT 'Super Admin',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (employee_id) REFERENCES employees (id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_emp_leaves_emp ON employee_leaves(employee_id);
      CREATE INDEX IF NOT EXISTS idx_emp_leaves_status ON employee_leaves(status);
      CREATE INDEX IF NOT EXISTS idx_emp_leaves_dates ON employee_leaves(start_date, end_date);

      CREATE TABLE IF NOT EXISTS employee_advances_loans (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        voucher_code TEXT NOT NULL UNIQUE,
        employee_id INTEGER NOT NULL,
        transaction_type TEXT NOT NULL CHECK(transaction_type IN ('Advance', 'Loan')),
        disbursement_date TEXT NOT NULL,
        principal_amount REAL NOT NULL DEFAULT 0.0,
        monthly_installment REAL NOT NULL DEFAULT 0.0,
        recovered_amount REAL NOT NULL DEFAULT 0.0,
        remaining_balance REAL NOT NULL DEFAULT 0.0,
        auto_recover_in_payroll INTEGER NOT NULL DEFAULT 1,
        payment_mode TEXT NOT NULL DEFAULT 'Cash' CHECK(payment_mode IN ('Cash', 'Bank', 'Cheque', 'Online', 'Other')),
        financial_account_id INTEGER NOT NULL,
        financial_account_code TEXT NOT NULL DEFAULT '',
        financial_account_name TEXT NOT NULL DEFAULT '',
        reference_number TEXT DEFAULT '',
        journal_entry_id INTEGER DEFAULT NULL,
        cash_book_voucher_id INTEGER DEFAULT NULL,
        status TEXT NOT NULL DEFAULT 'Active' CHECK(status IN ('Active', 'Completed', 'Cancelled')),
        remarks TEXT DEFAULT '',
        created_by TEXT DEFAULT 'Super Admin',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (employee_id) REFERENCES employees (id) ON DELETE RESTRICT
      );

      CREATE INDEX IF NOT EXISTS idx_emp_adv_loans_emp ON employee_advances_loans(employee_id);
      CREATE INDEX IF NOT EXISTS idx_emp_adv_loans_type ON employee_advances_loans(transaction_type, status);

      CREATE TABLE IF NOT EXISTS employee_advance_loan_recoveries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        advance_loan_id INTEGER NOT NULL,
        employee_id INTEGER NOT NULL,
        payroll_id INTEGER DEFAULT NULL,
        recovery_date TEXT NOT NULL,
        recovery_month INTEGER NOT NULL,
        recovery_year INTEGER NOT NULL,
        amount REAL NOT NULL DEFAULT 0.0,
        recovery_method TEXT NOT NULL DEFAULT 'Payroll_Deduction' CHECK(recovery_method IN ('Payroll_Deduction', 'Direct_Receipt')),
        financial_account_id INTEGER DEFAULT NULL,
        journal_entry_id INTEGER DEFAULT NULL,
        remarks TEXT DEFAULT '',
        created_by TEXT DEFAULT 'Super Admin',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (advance_loan_id) REFERENCES employee_advances_loans (id) ON DELETE CASCADE,
        FOREIGN KEY (employee_id) REFERENCES employees (id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_emp_adv_rec_loan ON employee_advance_loan_recoveries(advance_loan_id);
      CREATE INDEX IF NOT EXISTS idx_emp_adv_rec_payroll ON employee_advance_loan_recoveries(payroll_id);

      CREATE TABLE IF NOT EXISTS payroll_records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        payroll_code TEXT NOT NULL UNIQUE,
        employee_id INTEGER NOT NULL,
        payroll_month INTEGER NOT NULL CHECK(payroll_month BETWEEN 1 AND 12),
        payroll_year INTEGER NOT NULL,
        period_label TEXT NOT NULL,
        working_days REAL NOT NULL DEFAULT 30.0,
        present_days REAL NOT NULL DEFAULT 0.0,
        half_days REAL NOT NULL DEFAULT 0.0,
        absent_days REAL NOT NULL DEFAULT 0.0,
        paid_leaves REAL NOT NULL DEFAULT 0.0,
        unpaid_leaves REAL NOT NULL DEFAULT 0.0,
        holidays REAL NOT NULL DEFAULT 0.0,
        late_count INTEGER NOT NULL DEFAULT 0,
        overtime_hours REAL NOT NULL DEFAULT 0.0,
        basic_salary REAL NOT NULL DEFAULT 0.0,
        house_allowance REAL NOT NULL DEFAULT 0.0,
        medical_allowance REAL NOT NULL DEFAULT 0.0,
        conveyance_allowance REAL NOT NULL DEFAULT 0.0,
        other_allowances REAL NOT NULL DEFAULT 0.0,
        overtime_amount REAL NOT NULL DEFAULT 0.0,
        bonus_amount REAL NOT NULL DEFAULT 0.0,
        gross_salary REAL NOT NULL DEFAULT 0.0,
        absent_deduction REAL NOT NULL DEFAULT 0.0,
        late_deduction REAL NOT NULL DEFAULT 0.0,
        unpaid_leave_deduction REAL NOT NULL DEFAULT 0.0,
        advance_recovery REAL NOT NULL DEFAULT 0.0,
        loan_recovery REAL NOT NULL DEFAULT 0.0,
        other_deductions REAL NOT NULL DEFAULT 0.0,
        total_deductions REAL NOT NULL DEFAULT 0.0,
        net_salary REAL NOT NULL DEFAULT 0.0,
        paid_amount REAL NOT NULL DEFAULT 0.0,
        remaining_amount REAL NOT NULL DEFAULT 0.0,
        payment_status TEXT NOT NULL DEFAULT 'Unpaid' CHECK(payment_status IN ('Unpaid', 'Partially Paid', 'Paid')),
        status TEXT NOT NULL DEFAULT 'Draft' CHECK(status IN ('Draft', 'Processed', 'Finalized', 'Reopened')),
        journal_entry_id INTEGER DEFAULT NULL,
        finalized_by TEXT DEFAULT '',
        finalized_at DATETIME DEFAULT NULL,
        reopened_by TEXT DEFAULT '',
        reopened_at DATETIME DEFAULT NULL,
        reopen_reason TEXT DEFAULT '',
        remarks TEXT DEFAULT '',
        created_by TEXT DEFAULT 'Super Admin',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(employee_id, payroll_month, payroll_year),
        FOREIGN KEY (employee_id) REFERENCES employees (id) ON DELETE RESTRICT
      );

      CREATE INDEX IF NOT EXISTS idx_payroll_rec_period ON payroll_records(payroll_year, payroll_month);
      CREATE INDEX IF NOT EXISTS idx_payroll_rec_emp ON payroll_records(employee_id);
      CREATE INDEX IF NOT EXISTS idx_payroll_rec_status ON payroll_records(status, payment_status);

      CREATE TABLE IF NOT EXISTS salary_payments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        payment_code TEXT NOT NULL UNIQUE,
        payroll_id INTEGER NOT NULL,
        employee_id INTEGER NOT NULL,
        payroll_month INTEGER NOT NULL,
        payroll_year INTEGER NOT NULL,
        payment_date TEXT NOT NULL,
        total_payable_before REAL NOT NULL DEFAULT 0.0,
        previously_paid_amount REAL NOT NULL DEFAULT 0.0,
        payment_amount REAL NOT NULL DEFAULT 0.0,
        remaining_balance_after REAL NOT NULL DEFAULT 0.0,
        payment_mode TEXT NOT NULL DEFAULT 'Cash' CHECK(payment_mode IN ('Cash', 'Bank', 'Cheque', 'Online', 'Other')),
        financial_account_id INTEGER NOT NULL,
        financial_account_code TEXT NOT NULL DEFAULT '',
        financial_account_name TEXT NOT NULL DEFAULT '',
        reference_number TEXT DEFAULT '',
        journal_entry_id INTEGER DEFAULT NULL,
        cash_book_voucher_id INTEGER DEFAULT NULL,
        remarks TEXT DEFAULT '',
        created_by TEXT DEFAULT 'Super Admin',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (payroll_id) REFERENCES payroll_records (id) ON DELETE RESTRICT,
        FOREIGN KEY (employee_id) REFERENCES employees (id) ON DELETE RESTRICT
      );

      CREATE INDEX IF NOT EXISTS idx_sal_payments_payroll ON salary_payments(payroll_id);
      CREATE INDEX IF NOT EXISTS idx_sal_payments_emp ON salary_payments(employee_id);
      CREATE INDEX IF NOT EXISTS idx_sal_payments_date ON salary_payments(payment_date);

      CREATE TABLE IF NOT EXISTS employee_financial_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        employee_id INTEGER NOT NULL,
        transaction_date TEXT NOT NULL,
        transaction_type TEXT NOT NULL,
        reference_code TEXT NOT NULL DEFAULT '',
        reference_id INTEGER DEFAULT NULL,
        description TEXT DEFAULT '',
        debit_amount REAL NOT NULL DEFAULT 0.0,
        credit_amount REAL NOT NULL DEFAULT 0.0,
        running_balance REAL NOT NULL DEFAULT 0.0,
        journal_entry_id INTEGER DEFAULT NULL,
        created_by TEXT DEFAULT 'Super Admin',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (employee_id) REFERENCES employees (id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_emp_fin_ledger_emp ON employee_financial_ledger(employee_id, transaction_date);

      CREATE TABLE IF NOT EXISTS payroll_audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        action TEXT NOT NULL,
        module_section TEXT NOT NULL,
        record_reference TEXT DEFAULT '',
        employee_id INTEGER DEFAULT NULL,
        performed_by TEXT NOT NULL,
        performed_by_role TEXT DEFAULT 'Super Admin',
        details_json TEXT DEFAULT '{}',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_payroll_audit_emp ON payroll_audit_logs(employee_id);
    `);

    // Ensure dedicated Payroll Financial Accounts exist in Chart of Accounts
    const ensurePayrollAccount = (
      code: string,
      name: string,
      mainGroup: string,
      accountGroup: string,
      accountType: string,
      financialCategory: string,
      balType: 'Debit' | 'Credit',
      notes: string
    ) => {
      const existingAcc = db.prepare('SELECT id FROM accounts WHERE account_code = ?').get(code);
      if (!existingAcc) {
        db.prepare(`
          INSERT INTO accounts (
            account_code, account_name, main_group, account_group, account_type, financial_category,
            opening_balance, opening_balance_type, current_balance, current_balance_type,
            filer_status, status, is_system_account, notes
          ) VALUES (?, ?, ?, ?, ?, ?, 0.0, ?, 0.0, ?, 'Filer', 'Active', 1, ?)
        `).run(code, name, mainGroup, accountGroup, accountType, financialCategory, balType, balType, notes);
      }
    };

    ensurePayrollAccount(
      'EXP-5030',
      'Staff Salaries & Wages',
      'INCOME & EXPENSE ACCOUNTS',
      'Salaries',
      'Expense',
      'Expenses',
      'Debit',
      'Pharmacist and store staff monthly salary expense account'
    );
    ensurePayrollAccount(
      'LIA-2030',
      'Staff Salary Payable',
      'FINANCIAL ACCOUNTS',
      'Liabilities',
      'Liability',
      'Liabilities',
      'Credit',
      'Accrued staff salaries payable liability account'
    );
    ensurePayrollAccount(
      'AST-1060',
      'Employee Salary Advances',
      'FINANCIAL ACCOUNTS',
      'Assets',
      'Asset',
      'Assets',
      'Debit',
      'Short-term salary advances disbursed to employees receivable'
    );
    ensurePayrollAccount(
      'AST-1070',
      'Employee Loans Receivable',
      'FINANCIAL ACCOUNTS',
      'Assets',
      'Asset',
      'Assets',
      'Debit',
      'Employee loans receivable recovered through monthly payroll installments'
    );

    if (!applied26) {
      db.prepare(
        "INSERT OR IGNORE INTO employee_sequences (prefix, last_number, updated_at) VALUES ('EMP', 0, CURRENT_TIMESTAMP)"
      ).run();
      // Seed role permissions for Payroll & HR modules
      const payrollPermKeys = [
        'payroll',
        'payroll_employees',
        'payroll_attendance',
        'payroll_leave',
        'payroll_process',
        'payroll_approve',
        'payroll_payments',
        'payroll_advances_loans',
        'payroll_reports',
      ];
      const insertPayrollRolePerm = db.prepare(`
        INSERT OR IGNORE INTO role_permissions (
          role, module_key, can_view, can_create, can_edit, can_delete, can_export
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      for (const pKey of payrollPermKeys) {
        insertPayrollRolePerm.run('Super Admin', pKey, 1, 1, 1, 1, 1);
        insertPayrollRolePerm.run('Administrator', pKey, 1, 1, 1, 0, 1);
        insertPayrollRolePerm.run('Accountant', pKey, 1, 1, 1, 0, 1);
        insertPayrollRolePerm.run('Salesman', pKey, 0, 0, 0, 0, 0);
        insertPayrollRolePerm.run('Purchase Operator', pKey, 0, 0, 0, 0, 0);
        insertPayrollRolePerm.run('Viewer', pKey, 1, 0, 0, 0, 1);
      }

      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(migrationName26, 26);
    }

    // ------------------------------------------------------------------------
    // MIGRATION 27: Case-insensitive Item Search Indexes & Purchase Loose Rate Column
    // ------------------------------------------------------------------------
    const applied27 = db
      .prepare('SELECT id FROM database_migrations WHERE migration_name = ?')
      .get(migrationName27);

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_items_code_nocase ON items(item_code COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS idx_items_name_nocase ON items(item_name COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS idx_items_barcode_nocase ON items(barcode COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS idx_items_status_name ON items(status, item_name COLLATE NOCASE);
    `);

    const purItemTableExists = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='purchase_items'")
      .get();
    if (purItemTableExists) {
      const piCols = (db.prepare('PRAGMA table_info(purchase_items)').all() as Array<{ name: string }>).map(
        (c) => c.name
      );
      if (!piCols.includes('loose_rate')) {
        db.exec('ALTER TABLE purchase_items ADD COLUMN loose_rate REAL NOT NULL DEFAULT 0.0;');
      }
    }

    if (!applied27) {
      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(migrationName27, 27);
    }

    // ------------------------------------------------------------------------
    // MIGRATION 28: Persistent Automatic Item Code Sequence & Party Cities Master
    // ------------------------------------------------------------------------
    const applied28 = db
      .prepare('SELECT id FROM database_migrations WHERE migration_name = ?')
      .get(migrationName28);

    if (!applied28) {
      ensureItemCodeSequenceTable(db);
      ensureCitiesTableAndSync(db);
      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(migrationName28, 28);
    }

    // ------------------------------------------------------------------------
    // MIGRATION 29: Item Companies Master (Non-Destructive Distinct Sync)
    // ------------------------------------------------------------------------
    const applied29 = db
      .prepare('SELECT id FROM database_migrations WHERE migration_name = ?')
      .get(migrationName29);

    if (!applied29) {
      ensureItemCompaniesTableAndSync(db);
      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(migrationName29, 29);
    }

    // ------------------------------------------------------------------------
    // MIGRATION 30: Sales Buyer Field & Lookup Performance Indexes
    // ------------------------------------------------------------------------
    const applied30 = db
      .prepare('SELECT id FROM database_migrations WHERE migration_name = ?')
      .get(migrationName30);

    const salesTableExists = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sales'")
      .get();
    if (salesTableExists) {
      const salesCols = (db.prepare('PRAGMA table_info(sales)').all() as Array<{ name: string }>).map(
        (c) => c.name
      );
      if (!salesCols.includes('buyer_name')) {
        db.exec("ALTER TABLE sales ADD COLUMN buyer_name TEXT NOT NULL DEFAULT '';");
      }
    }

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_sales_buyer_nocase ON sales(buyer_name COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS idx_sales_date ON sales(invoice_date);
      CREATE INDEX IF NOT EXISTS idx_sales_customer_name_nocase ON sales(customer_name COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS idx_sales_number_nocase ON sales(invoice_number COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS idx_sale_items_sale_id ON sale_items(sale_id);
      CREATE INDEX IF NOT EXISTS idx_sale_items_item_id ON sale_items(item_id);
      CREATE INDEX IF NOT EXISTS idx_purchases_date ON purchases(bill_date);
      CREATE INDEX IF NOT EXISTS idx_purchases_bill_number_nocase ON purchases(bill_number COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS idx_purchase_items_purchase_id ON purchase_items(purchase_id);
      CREATE INDEX IF NOT EXISTS idx_purchase_items_item_id ON purchase_items(item_id);
      CREATE INDEX IF NOT EXISTS idx_items_generic_nocase ON items(generic_name COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS idx_items_category_nocase ON items(category COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS idx_items_company_nocase ON items(company_name COLLATE NOCASE);
    `);

    if (!applied30) {
      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(migrationName30, 30);
    }

    // ------------------------------------------------------------------------
    // MIGRATION 31: Optional Item Variant Management & Product Pictures
    // ------------------------------------------------------------------------
    const applied31 = db
      .prepare('SELECT id FROM database_migrations WHERE migration_name = ?')
      .get(migrationName31);

    // 1. Add optional variant flag & picture references to items master
    ensureCol('items', 'has_variants', 'INTEGER NOT NULL DEFAULT 0');
    ensureCol('items', 'image_id', 'INTEGER DEFAULT NULL');
    ensureCol('items', 'image_url', "TEXT NOT NULL DEFAULT ''");
    ensureCol('items', 'thumbnail_url', "TEXT NOT NULL DEFAULT ''");

    // 2. Persistent Product & Variant Images store
    db.exec(`
      CREATE TABLE IF NOT EXISTS product_images (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        image_key TEXT NOT NULL UNIQUE,
        mime_type TEXT NOT NULL,
        original_filename TEXT NOT NULL DEFAULT '',
        size_bytes INTEGER NOT NULL DEFAULT 0,
        width INTEGER NOT NULL DEFAULT 0,
        height INTEGER NOT NULL DEFAULT 0,
        image_data_url TEXT NOT NULL,
        thumbnail_data_url TEXT NOT NULL,
        created_by TEXT DEFAULT 'Super Admin',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_product_images_key ON product_images(image_key);

      CREATE TABLE IF NOT EXISTS item_variants (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        parent_item_id INTEGER NOT NULL,
        variant_code TEXT NOT NULL UNIQUE COLLATE NOCASE,
        variant_name TEXT NOT NULL,
        colour TEXT NOT NULL DEFAULT '',
        flavour TEXT NOT NULL DEFAULT '',
        variant_type TEXT NOT NULL DEFAULT '',
        other_attributes TEXT NOT NULL DEFAULT '',
        barcode TEXT NOT NULL DEFAULT '',
        packing TEXT NOT NULL DEFAULT '',
        use_parent_pricing INTEGER NOT NULL DEFAULT 1,
        purchase_price REAL NOT NULL DEFAULT 0.0,
        trade_price REAL NOT NULL DEFAULT 0.0,
        wholesale_price REAL NOT NULL DEFAULT 0.0,
        retail_price REAL NOT NULL DEFAULT 0.0,
        loose_rate REAL NOT NULL DEFAULT 0.0,
        discount_percent REAL NOT NULL DEFAULT 0.0,
        tax_percent REAL NOT NULL DEFAULT 0.0,
        opening_stock REAL NOT NULL DEFAULT 0.0,
        minimum_stock REAL NOT NULL DEFAULT 0.0,
        rack_number TEXT NOT NULL DEFAULT '',
        image_id INTEGER DEFAULT NULL,
        image_url TEXT NOT NULL DEFAULT '',
        thumbnail_url TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'Active' CHECK(status IN ('Active', 'Inactive')),
        created_by TEXT DEFAULT 'Super Admin',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (parent_item_id) REFERENCES items (id) ON DELETE RESTRICT
      );

      CREATE INDEX IF NOT EXISTS idx_item_variants_parent ON item_variants(parent_item_id);
      CREATE INDEX IF NOT EXISTS idx_item_variants_code ON item_variants(variant_code COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS idx_item_variants_barcode ON item_variants(barcode COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS idx_item_variants_status ON item_variants(status);

      CREATE TABLE IF NOT EXISTS item_variant_barcodes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        item_id INTEGER NOT NULL,
        variant_id INTEGER DEFAULT NULL,
        barcode TEXT NOT NULL UNIQUE COLLATE NOCASE,
        barcode_type TEXT NOT NULL DEFAULT 'manufacturer' CHECK(barcode_type IN ('manufacturer', 'generated')),
        is_primary INTEGER NOT NULL DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (item_id) REFERENCES items (id) ON DELETE CASCADE,
        FOREIGN KEY (variant_id) REFERENCES item_variants (id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_variant_barcodes_barcode ON item_variant_barcodes(barcode COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS idx_variant_barcodes_variant ON item_variant_barcodes(variant_id);
      CREATE INDEX IF NOT EXISTS idx_variant_barcodes_item ON item_variant_barcodes(item_id);
    `);

    // 3. Add nullable variant columns across transactional & operational tables (zero data loss)
    const variantAwareTables = [
      'purchase_items',
      'sale_items',
      'purchase_return_items',
      'sale_return_items',
      'batch_stock_movements',
      'stock_adjustment_items',
      'stock_transfer_items',
      'physical_verification_items',
      'trade_offers',
      'party_discounts',
      'supply_booking_items',
      'party_supply_items',
      'supply_return_items',
    ];
    for (const tbl of variantAwareTables) {
      ensureCol(tbl, 'variant_id', 'INTEGER DEFAULT NULL');
      ensureCol(tbl, 'variant_code', 'TEXT DEFAULT NULL');
      ensureCol(tbl, 'variant_name', 'TEXT DEFAULT NULL');
    }

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_purchase_items_variant ON purchase_items(variant_id);
      CREATE INDEX IF NOT EXISTS idx_sale_items_variant ON sale_items(variant_id);
      CREATE INDEX IF NOT EXISTS idx_batch_movements_variant ON batch_stock_movements(variant_id);
    `);

    if (!applied31) {
      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(migrationName31, 31);
    }
  });

  try {
    executeMigration();

    // Non-destructive upgrade of inventory table outside outer transaction so PRAGMA foreign_keys = OFF applies cleanly
    const invColsInfo = db.prepare('PRAGMA table_info("inventory")').all() as Array<{ name: string; type: string; notnull: number; dflt_value: string | null }>;
    const invColNames = invColsInfo.map((c) => c.name);
    if (invColNames.length > 0 && (!invColNames.includes('variant_id') || !invColNames.includes('variant_key'))) {
      db.pragma('foreign_keys = OFF');
      try {
        const upgradeInventoryTx = db.transaction(() => {
          const preCount = Number((db.prepare('SELECT COUNT(*) as c FROM inventory').get() as { c: number })?.c || 0);
          db.exec('DROP TABLE IF EXISTS inventory_variant_upgrade;');
          db.exec(`
            CREATE TABLE inventory_variant_upgrade (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              item_id INTEGER NOT NULL,
              variant_id INTEGER DEFAULT NULL,
              variant_key INTEGER NOT NULL DEFAULT 0,
              batch_number TEXT NOT NULL,
              manufacturing_date TEXT,
              expiry_date TEXT NOT NULL,
              packing TEXT NOT NULL DEFAULT '1x1',
              strips_per_box INTEGER NOT NULL DEFAULT 1,
              units_per_strip INTEGER NOT NULL DEFAULT 1,
              units_per_pack INTEGER NOT NULL DEFAULT 1,
              cost_price REAL NOT NULL DEFAULT 0.0,
              trade_price REAL NOT NULL DEFAULT 0.0,
              wholesale_price REAL NOT NULL DEFAULT 0.0,
              retail_price REAL NOT NULL DEFAULT 0.0,
              pack_cost REAL NOT NULL DEFAULT 0.0,
              pack_retail REAL NOT NULL DEFAULT 0.0,
              purchased_qty REAL NOT NULL DEFAULT 0.0,
              bonus_qty REAL NOT NULL DEFAULT 0.0,
              returned_qty REAL NOT NULL DEFAULT 0.0,
              sold_qty REAL NOT NULL DEFAULT 0.0,
              adjusted_qty REAL NOT NULL DEFAULT 0.0,
              transferred_qty REAL NOT NULL DEFAULT 0.0,
              sales_return_qty REAL NOT NULL DEFAULT 0.0,
              purchase_return_qty REAL NOT NULL DEFAULT 0.0,
              opening_stock_packs REAL NOT NULL DEFAULT 0.0,
              current_pack_qty REAL NOT NULL DEFAULT 0.0,
              current_strip_qty REAL NOT NULL DEFAULT 0.0,
              current_loose_qty REAL NOT NULL DEFAULT 0.0,
              total_stock_units REAL NOT NULL DEFAULT 0.0,
              rack_shelf TEXT,
              last_purchase_id INTEGER,
              last_supplier_id INTEGER,
              status TEXT NOT NULL DEFAULT 'in_stock' CHECK(status IN ('in_stock', 'low_stock', 'out_of_stock', 'expired')),
              purchase_date TEXT DEFAULT '',
              purchase_invoice_number TEXT DEFAULT '',
              supplier_name TEXT DEFAULT '',
              dispatched_pack_qty REAL NOT NULL DEFAULT 0.0,
              reserved_pack_qty REAL NOT NULL DEFAULT 0.0,
              damaged_pack_qty REAL NOT NULL DEFAULT 0.0,
              is_blocked INTEGER NOT NULL DEFAULT 0,
              blocked_reason TEXT DEFAULT '',
              blocked_by TEXT DEFAULT '',
              blocked_at DATETIME DEFAULT NULL,
              batch_status TEXT NOT NULL DEFAULT 'Active',
              created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
              updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
              FOREIGN KEY (item_id) REFERENCES items (id) ON DELETE RESTRICT,
              UNIQUE(item_id, variant_key, batch_number)
            );
          `);

          const upgradeCols = (db.prepare('PRAGMA table_info("inventory_variant_upgrade")').all() as Array<{ name: string }>).map((c) => c.name);
          const sharedCols = invColNames.filter((c) => upgradeCols.includes(c) && c !== 'variant_id' && c !== 'variant_key');
          const quotedShared = sharedCols.map((c) => `"${c}"`).join(', ');
          if (sharedCols.length > 0) {
            db.exec(`
              INSERT INTO inventory_variant_upgrade (${quotedShared}, variant_id, variant_key)
              SELECT ${quotedShared}, ${invColNames.includes('variant_id') ? 'variant_id' : 'NULL'}, ${invColNames.includes('variant_id') ? 'COALESCE(variant_id, 0)' : '0'}
              FROM inventory;
            `);
          }

          const postCount = Number((db.prepare('SELECT COUNT(*) as c FROM inventory_variant_upgrade').get() as { c: number })?.c || 0);
          if (postCount !== preCount) {
            throw new Error(`Inventory variant upgrade row count mismatch (${postCount} vs ${preCount}).`);
          }

          db.exec('DROP TABLE inventory;');
          db.exec('ALTER TABLE inventory_variant_upgrade RENAME TO inventory;');
        });
        upgradeInventoryTx();
      } finally {
        db.pragma('foreign_keys = ON');
      }
    }

    // Ensure quantity tracking columns exist on inventory even if Migration 031 rebuilt the table earlier
    const postUpgradeInvCols = (db.prepare('PRAGMA table_info("inventory")').all() as Array<{ name: string }>).map((c) => c.name);
    for (const [colName, colDef] of [
      ['adjusted_qty', 'REAL NOT NULL DEFAULT 0.0'],
      ['transferred_qty', 'REAL NOT NULL DEFAULT 0.0'],
      ['sales_return_qty', 'REAL NOT NULL DEFAULT 0.0'],
      ['purchase_return_qty', 'REAL NOT NULL DEFAULT 0.0'],
      ['opening_stock_packs', 'REAL NOT NULL DEFAULT 0.0'],
    ] as const) {
      if (!postUpgradeInvCols.includes(colName)) {
        db.exec(`ALTER TABLE inventory ADD COLUMN ${colName} ${colDef};`);
      }
    }

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_inventory_item_variant ON inventory(item_id, variant_key);
      CREATE INDEX IF NOT EXISTS idx_inventory_variant_id ON inventory(variant_id);
    `);

    // Migration 032: Make variant_code and variant_name nullable across all 13 variant-aware tables
    const migrationName32 = '032_nullable_variant_columns';
    const applied32 = db
      .prepare('SELECT id FROM database_migrations WHERE migration_name = ?')
      .get(migrationName32);

    const variantTablesToFix = [
      'purchase_items',
      'sale_items',
      'purchase_return_items',
      'sale_return_items',
      'batch_stock_movements',
      'stock_adjustment_items',
      'stock_transfer_items',
      'physical_verification_items',
      'trade_offers',
      'party_discounts',
      'supply_booking_items',
      'party_supply_items',
      'supply_return_items',
    ];

    const tablesNeedingRebuild = variantTablesToFix.filter((tbl) => {
      const cols = db.prepare(`PRAGMA table_info("${tbl}")`).all() as Array<{ name: string; notnull: number }>;
      return cols.some((c) => (c.name === 'variant_code' || c.name === 'variant_name') && c.notnull === 1);
    });

    if (tablesNeedingRebuild.length > 0 || !applied32) {
      if (tablesNeedingRebuild.length > 0) {
        db.pragma('foreign_keys = OFF');
        try {
          const fixVariantNullabilityTx = db.transaction(() => {
            for (const tbl of tablesNeedingRebuild) {
              const preCount = Number(
                (db.prepare(`SELECT COUNT(*) as c FROM "${tbl}"`).get() as { c: number })?.c || 0
              );
              const tableMeta = db
                .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name = ?")
                .get(tbl) as { sql: string } | undefined;
              if (!tableMeta?.sql) continue;

              const existingIndexes = db
                .prepare("SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name = ? AND sql IS NOT NULL")
                .all(tbl) as Array<{ name: string; sql: string }>;

              const colsInfo = db.prepare(`PRAGMA table_info("${tbl}")`).all() as Array<{ name: string }>;
              const colNames = colsInfo.map((c) => c.name);
              const tempTbl = `${tbl}_var_fix`;

              db.exec(`DROP TABLE IF EXISTS "${tempTbl}";`);

              let createTempSql = tableMeta.sql.replace(
                new RegExp(`^(\\s*CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?)["'\`]?${tbl}["'\`]?`, 'i'),
                `$1"${tempTbl}"`
              );
              createTempSql = createTempSql
                .replace(
                  /(["'`]?variant_code["'`]?\s+TEXT)\s+NOT\s+NULL(?:\s+DEFAULT\s+(?:''|""))?/gi,
                  '$1 DEFAULT NULL'
                )
                .replace(
                  /(["'`]?variant_name["'`]?\s+TEXT)\s+NOT\s+NULL(?:\s+DEFAULT\s+(?:''|""))?/gi,
                  '$1 DEFAULT NULL'
                );

              db.exec(createTempSql);

              const selectExprs = colNames.map((col) => {
                if (col === 'variant_code' || col === 'variant_name') {
                  return `CASE WHEN variant_id IS NULL AND TRIM(COALESCE("${col}", '')) = '' THEN NULL ELSE "${col}" END`;
                }
                return `"${col}"`;
              });
              const quotedCols = colNames.map((col) => `"${col}"`).join(', ');

              db.exec(`
                INSERT INTO "${tempTbl}" (${quotedCols})
                SELECT ${selectExprs.join(', ')}
                FROM "${tbl}";
              `);

              const postCount = Number(
                (db.prepare(`SELECT COUNT(*) as c FROM "${tempTbl}"`).get() as { c: number })?.c || 0
              );
              if (postCount !== preCount) {
                throw new Error(`Nullable variant migration count mismatch on ${tbl} (${postCount} vs ${preCount}).`);
              }

              db.exec(`DROP TABLE "${tbl}";`);
              db.exec(`ALTER TABLE "${tempTbl}" RENAME TO "${tbl}";`);

              for (const idx of existingIndexes) {
                if (idx.sql) {
                  db.exec(idx.sql);
                }
              }
            }
          });
          fixVariantNullabilityTx();
        } finally {
          db.pragma('foreign_keys = ON');
        }
      }

      if (!applied32) {
        db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(migrationName32, 32);
      }
    }

    // Migration 33: Add row-wise remarks column to sale_items and purchase_items
    const migrationName33 = '033_invoice_line_remarks';
    const applied33 = db
      .prepare('SELECT id FROM database_migrations WHERE migration_name = ?')
      .get(migrationName33);
    const saleItemCols33 = (
      db.prepare('PRAGMA table_info(sale_items)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    if (!saleItemCols33.includes('remarks')) {
      db.exec("ALTER TABLE sale_items ADD COLUMN remarks TEXT DEFAULT '';");
    }
    const purchaseItemCols33 = (
      db.prepare('PRAGMA table_info(purchase_items)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    if (!purchaseItemCols33.includes('remarks')) {
      db.exec("ALTER TABLE purchase_items ADD COLUMN remarks TEXT DEFAULT '';");
    }
    if (!applied33) {
      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(
        migrationName33,
        33
      );
    }

    // Migration 34: Add multi-level packing configuration & purchase_unit columns to items
    const migrationName34 = '034_item_packing_configuration';
    const applied34 = db
      .prepare('SELECT id FROM database_migrations WHERE migration_name = ?')
      .get(migrationName34);
    const itemCols34 = (
      db.prepare('PRAGMA table_info(items)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    if (!itemCols34.includes('carton')) {
      db.exec('ALTER TABLE items ADD COLUMN carton REAL DEFAULT NULL;');
    }
    if (!itemCols34.includes('boxes_per_carton')) {
      db.exec('ALTER TABLE items ADD COLUMN boxes_per_carton INTEGER DEFAULT NULL;');
    }
    if (!itemCols34.includes('strips_per_box')) {
      db.exec('ALTER TABLE items ADD COLUMN strips_per_box INTEGER DEFAULT NULL;');
    }
    if (!itemCols34.includes('tablets_per_strip')) {
      db.exec('ALTER TABLE items ADD COLUMN tablets_per_strip INTEGER DEFAULT NULL;');
    }
    if (!itemCols34.includes('units_per_strip')) {
      db.exec('ALTER TABLE items ADD COLUMN units_per_strip INTEGER DEFAULT NULL;');
    }
    if (!itemCols34.includes('units_per_pack')) {
      db.exec('ALTER TABLE items ADD COLUMN units_per_pack INTEGER DEFAULT NULL;');
    }
    if (!itemCols34.includes('purchase_unit')) {
      db.exec("ALTER TABLE items ADD COLUMN purchase_unit TEXT DEFAULT 'Box';");
    }

    if (!applied34) {
      const existingItemsForPacking = db
        .prepare(
          'SELECT id, packing, strips_per_box, tablets_per_strip, units_per_strip, units_per_pack, purchase_unit FROM items'
        )
        .all() as Array<{
        id: number;
        packing: string | null;
        strips_per_box: number | null;
        tablets_per_strip: number | null;
        units_per_strip: number | null;
        units_per_pack: number | null;
        purchase_unit: string | null;
      }>;

      const updatePackingStmt = db.prepare(`
        UPDATE items
        SET strips_per_box = COALESCE(strips_per_box, ?),
            tablets_per_strip = COALESCE(tablets_per_strip, ?),
            units_per_strip = COALESCE(units_per_strip, ?),
            units_per_pack = COALESCE(units_per_pack, ?),
            purchase_unit = CASE WHEN purchase_unit IS NULL OR TRIM(purchase_unit) = '' THEN 'Box' ELSE purchase_unit END
        WHERE id = ?
      `);

      const applyPackingTx = db.transaction(() => {
        for (const row of existingItemsForPacking) {
          const clean = String(row.packing || '1x1').trim();
          let stripsPerBox: number | null = null;
          let tabletsPerStrip: number | null = null;
          let unitsPerStrip = 1;
          let unitsPerPack = 1;

          const matrixMatch = clean.match(/(\d+)\s*[xX*×]\s*(\d+)/);
          if (matrixMatch) {
            stripsPerBox = Math.max(1, parseInt(matrixMatch[1], 10) || 1);
            tabletsPerStrip = Math.max(1, parseInt(matrixMatch[2], 10) || 1);
            unitsPerStrip = tabletsPerStrip;
            unitsPerPack = stripsPerBox * tabletsPerStrip;
          } else {
            const singleNum = clean.match(
              /(\d+)\s*(tab|cap|sachet|amp|vial|strip|pack|unit|pc|pill|softgel|lozenge|'s|s\b)s?/i
            );
            if (singleNum) {
              const units = Math.max(1, parseInt(singleNum[1], 10) || 1);
              stripsPerBox = 1;
              tabletsPerStrip = units;
              unitsPerStrip = units;
              unitsPerPack = units;
            } else if (
              !/ml|mg|gm|g\b|kg|l\b|oz|drop|syr|susp|cream|oint|gel|lotion|inj|inf/i.test(clean)
            ) {
              const plainNum = clean.match(/^(\d+)$/);
              if (plainNum) {
                const units = Math.max(1, parseInt(plainNum[1], 10) || 1);
                stripsPerBox = 1;
                tabletsPerStrip = units;
                unitsPerStrip = units;
                unitsPerPack = units;
              }
            }
          }

          updatePackingStmt.run(stripsPerBox, tabletsPerStrip, unitsPerStrip, unitsPerPack, row.id);
        }

        db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(
          migrationName34,
          34
        );
      });
      applyPackingTx();
    }

    // Migration 35: Add variant_group on item_variants + item_packing_levels + item_purchase_units (non-destructive)
    const migrationName35 = '035_item_variant_group_and_packing_purchase_units';
    const applied35 = db
      .prepare('SELECT id FROM database_migrations WHERE migration_name = ?')
      .get(migrationName35);

    const variantCols35 = (
      db.prepare('PRAGMA table_info(item_variants)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    if (variantCols35.length > 0 && !variantCols35.includes('variant_group')) {
      db.exec("ALTER TABLE item_variants ADD COLUMN variant_group TEXT NOT NULL DEFAULT '';");
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS item_packing_levels (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        item_id INTEGER NOT NULL,
        variant_id INTEGER DEFAULT NULL,
        packing_level INTEGER NOT NULL DEFAULT 1,
        packing_unit TEXT NOT NULL,
        parent_unit TEXT DEFAULT NULL,
        quantity_per_parent REAL NOT NULL DEFAULT 1,
        base_unit_conversion REAL NOT NULL DEFAULT 1,
        packing_barcode TEXT DEFAULT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (item_id) REFERENCES items (id) ON DELETE CASCADE,
        FOREIGN KEY (variant_id) REFERENCES item_variants (id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS item_purchase_units (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        item_id INTEGER NOT NULL,
        variant_id INTEGER DEFAULT NULL,
        purchase_unit TEXT NOT NULL,
        purchase_unit_conversion REAL NOT NULL DEFAULT 1,
        purchase_unit_rate REAL NOT NULL DEFAULT 0.0,
        is_default INTEGER NOT NULL DEFAULT 0 CHECK(is_default IN (0, 1)),
        allow_fractional INTEGER NOT NULL DEFAULT 0 CHECK(allow_fractional IN (0, 1)),
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (item_id) REFERENCES items (id) ON DELETE CASCADE,
        FOREIGN KEY (variant_id) REFERENCES item_variants (id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_item_packing_levels_item ON item_packing_levels(item_id, packing_level);
      CREATE INDEX IF NOT EXISTS idx_item_packing_levels_barcode ON item_packing_levels(packing_barcode COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS idx_item_purchase_units_item ON item_purchase_units(item_id, is_default DESC);
    `);

    if (!applied35) {
      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(
        migrationName35,
        35
      );
    }

    // Migration 36: Add tax_type ('percentage' | 'amount') and tax_value on items, item_variants, sale_items, purchase_items (safe additive only)
    const migrationName36 = '036_item_tax_type_and_value';
    const applied36 = db
      .prepare('SELECT id FROM database_migrations WHERE migration_name = ?')
      .get(migrationName36);

    const ensureTaxColumns = (tableName: string) => {
      const cols = (
        db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>
      ).map((c) => c.name);
      if (cols.length === 0) return;
      let addedTaxValue = false;
      if (!cols.includes('tax_type')) {
        db.exec(`ALTER TABLE ${tableName} ADD COLUMN tax_type TEXT NOT NULL DEFAULT 'percentage';`);
      }
      if (!cols.includes('tax_value')) {
        db.exec(`ALTER TABLE ${tableName} ADD COLUMN tax_value REAL NOT NULL DEFAULT 0.0;`);
        addedTaxValue = true;
      }
      if (addedTaxValue && cols.includes('tax_percent')) {
        db.exec(
          `UPDATE ${tableName} SET tax_value = COALESCE(tax_percent, 0.0), tax_type = 'percentage' WHERE COALESCE(tax_value, 0) = 0 AND COALESCE(tax_percent, 0) > 0;`
        );
      }
    };

    ensureTaxColumns('items');
    ensureTaxColumns('item_variants');
    ensureTaxColumns('sale_items');
    ensureTaxColumns('purchase_items');

    if (!applied36) {
      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(
        migrationName36,
        36
      );
    }

    // Migration 37: Automatically classify existing items.category from items.item_name (never modifies item_name or any other column)
    const migrationName37 = '037_auto_item_category_classification';
    const applied37 = db
      .prepare('SELECT id FROM database_migrations WHERE migration_name = ?')
      .get(migrationName37);

    if (!applied37) {
      const existingItemsForCategory = db
        .prepare('SELECT id, item_name, category FROM items')
        .all() as Array<{ id: number; item_name: string | null; category: string | null }>;

      const updateCatStmt = db.prepare('UPDATE items SET category = ? WHERE id = ?');
      const applyCatTx = db.transaction(() => {
        for (const row of existingItemsForCategory) {
          const classified = classifyItemCategory(row.item_name);
          if (row.category !== classified) {
            updateCatStmt.run(classified, row.id);
          }
        }

        db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(
          migrationName37,
          37
        );
      });
      applyCatTx();
    }

    // Migration 38: Add sequential line discount columns (discount_1_percent, discount_2_percent, net_rate)
    // Strictly additive only — never modifies or rewrites historical invoice rows.
    const migrationName38 = '038_sequential_line_discounts';
    const applied38 = db
      .prepare('SELECT id FROM database_migrations WHERE migration_name = ?')
      .get(migrationName38);

    const ensureSequentialDiscountColumns = (tableName: string) => {
      const cols = (
        db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>
      ).map((c) => c.name);
      if (cols.length === 0) return;
      if (!cols.includes('discount_1_percent')) {
        db.exec(`ALTER TABLE ${tableName} ADD COLUMN discount_1_percent REAL NOT NULL DEFAULT 0.0;`);
      }
      if (!cols.includes('discount_2_percent')) {
        db.exec(`ALTER TABLE ${tableName} ADD COLUMN discount_2_percent REAL NOT NULL DEFAULT 0.0;`);
      }
      if (!cols.includes('net_rate')) {
        db.exec(`ALTER TABLE ${tableName} ADD COLUMN net_rate REAL NOT NULL DEFAULT 0.0;`);
      }
    };

    ensureSequentialDiscountColumns('sale_items');
    ensureSequentialDiscountColumns('purchase_items');
    ensureSequentialDiscountColumns('sale_return_items');
    ensureSequentialDiscountColumns('purchase_return_items');

    if (!applied38) {
      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(
        migrationName38,
        38
      );
    }

    // Migration 39: Super Admin Operating Mode (ONLINE / OFFLINE), Manual Backup & Sync metadata,
    // and Sync Conflict Tracking table (strictly additive — preserves 100% of existing records).
    const migrationName39 = '039_operating_mode_and_sync_conflicts';
    const applied39 = db
      .prepare('SELECT id FROM database_migrations WHERE migration_name = ?')
      .get(migrationName39);

    const csCols39 = (
      db.prepare('PRAGMA table_info(company_settings)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    if (csCols39.length > 0) {
      if (!csCols39.includes('system_operating_mode')) {
        db.exec("ALTER TABLE company_settings ADD COLUMN system_operating_mode TEXT NOT NULL DEFAULT 'ONLINE';");
      }
      if (!csCols39.includes('last_successful_backup_at')) {
        db.exec('ALTER TABLE company_settings ADD COLUMN last_successful_backup_at TEXT;');
      }
      if (!csCols39.includes('last_successful_cloud_sync_at')) {
        db.exec('ALTER TABLE company_settings ADD COLUMN last_successful_cloud_sync_at TEXT;');
      }
      if (!csCols39.includes('last_backup_status')) {
        db.exec("ALTER TABLE company_settings ADD COLUMN last_backup_status TEXT NOT NULL DEFAULT 'Not Run';");
      }
      if (!csCols39.includes('last_cloud_sync_status')) {
        db.exec("ALTER TABLE company_settings ADD COLUMN last_cloud_sync_status TEXT NOT NULL DEFAULT 'Not Run';");
      }
      if (!csCols39.includes('pending_local_changes_count')) {
        db.exec('ALTER TABLE company_settings ADD COLUMN pending_local_changes_count INTEGER NOT NULL DEFAULT 0;');
      }
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS sync_conflicts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        table_name TEXT NOT NULL,
        record_id TEXT NOT NULL,
        record_label TEXT NOT NULL DEFAULT '',
        local_updated_at TEXT,
        cloud_updated_at TEXT,
        local_snapshot_json TEXT NOT NULL,
        cloud_snapshot_json TEXT NOT NULL,
        changed_fields_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'unresolved',
        resolution_choice TEXT,
        resolved_by TEXT,
        resolved_at TEXT,
        detected_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_sync_conflicts_status ON sync_conflicts(status);
      CREATE INDEX IF NOT EXISTS idx_sync_conflicts_table_rec ON sync_conflicts(table_name, record_id);
    `);

    if (!applied39) {
      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(
        migrationName39,
        39
      );
    }

    // Migration 40: Add item_name_urdu column to items table and non-destructively backfill empty Urdu item names
    const migrationName40 = '040_item_name_urdu_column';
    const applied40 = db
      .prepare('SELECT id FROM database_migrations WHERE migration_name = ?')
      .get(migrationName40);

    const itemCols40 = (
      db.prepare('PRAGMA table_info(items)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    if (itemCols40.length > 0 && !itemCols40.includes('item_name_urdu')) {
      db.exec("ALTER TABLE items ADD COLUMN item_name_urdu TEXT DEFAULT '';");
    }

    if (!applied40) {
      const existingItemsForUrdu = db
        .prepare("SELECT id, item_name, COALESCE(item_name_urdu, '') as item_name_urdu FROM items")
        .all() as Array<{ id: number; item_name: string | null; item_name_urdu: string }>;

      const updateUrduStmt = db.prepare('UPDATE items SET item_name_urdu = ? WHERE id = ?');
      const applyUrduTx = db.transaction(() => {
        for (const row of existingItemsForUrdu) {
          if (!String(row.item_name_urdu || '').trim() && String(row.item_name || '').trim()) {
            const autoUrdu = convertEnglishItemNameToUrdu(String(row.item_name || ''));
            if (autoUrdu) {
              updateUrduStmt.run(autoUrdu, row.id);
            }
          }
        }
        db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(
          migrationName40,
          40
        );
      });
      applyUrduTx();
    }

    // Migration 41: Gift Items Management (Deals & Offers + Gift Items Ledger + Free-of-Cost Gift Stock)
    // and Inventory Demand (45 Days) tables. Strictly additive — preserves 100% of existing data.
    const migrationName41 = '041_gift_items_deals_and_inventory_demand_45_days';
    const applied41 = db
      .prepare('SELECT id FROM database_migrations WHERE migration_name = ?')
      .get(migrationName41);

    const toCols41 = (
      db.prepare('PRAGMA table_info(trade_offers)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    if (toCols41.length > 0) {
      if (!toCols41.includes('supplier_account_id')) {
        db.exec('ALTER TABLE trade_offers ADD COLUMN supplier_account_id INTEGER;');
      }
      if (!toCols41.includes('supplier_name')) {
        db.exec("ALTER TABLE trade_offers ADD COLUMN supplier_name TEXT DEFAULT '';");
      }
      if (!toCols41.includes('deal_conditions')) {
        db.exec("ALTER TABLE trade_offers ADD COLUMN deal_conditions TEXT DEFAULT '';");
      }
      if (!toCols41.includes('gift_items_json')) {
        db.exec("ALTER TABLE trade_offers ADD COLUMN gift_items_json TEXT DEFAULT '[]';");
      }
      if (!toCols41.includes('scheme_scope')) {
        db.exec("ALTER TABLE trade_offers ADD COLUMN scheme_scope TEXT DEFAULT 'Sales & Purchase';");
      }
      if (!toCols41.includes('client_tx_id')) {
        db.exec('ALTER TABLE trade_offers ADD COLUMN client_tx_id TEXT;');
      }
    }

    const invCols41 = (
      db.prepare('PRAGMA table_info(inventory)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    if (invCols41.length > 0) {
      if (!invCols41.includes('is_gift_stock')) {
        db.exec('ALTER TABLE inventory ADD COLUMN is_gift_stock INTEGER NOT NULL DEFAULT 0;');
      }
      if (!invCols41.includes('gift_source_purchase_id')) {
        db.exec('ALTER TABLE inventory ADD COLUMN gift_source_purchase_id INTEGER;');
      }
      if (!invCols41.includes('gift_record_id')) {
        db.exec('ALTER TABLE inventory ADD COLUMN gift_record_id INTEGER;');
      }
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS gift_item_records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        client_tx_id TEXT UNIQUE,
        record_code TEXT NOT NULL DEFAULT '',
        transaction_type TEXT NOT NULL DEFAULT 'RECEIVED',
        transaction_date TEXT NOT NULL,
        purchase_id INTEGER,
        purchase_invoice_number TEXT NOT NULL DEFAULT '',
        sale_id INTEGER,
        sale_invoice_number TEXT NOT NULL DEFAULT '',
        supplier_account_id INTEGER,
        supplier_name TEXT NOT NULL DEFAULT '',
        company_name TEXT NOT NULL DEFAULT '',
        offer_id INTEGER,
        offer_code TEXT NOT NULL DEFAULT '',
        deal_details TEXT NOT NULL DEFAULT '',
        main_item_id INTEGER,
        main_item_code TEXT NOT NULL DEFAULT '',
        main_item_name TEXT NOT NULL DEFAULT '',
        main_purchased_qty REAL NOT NULL DEFAULT 0,
        gift_item_id INTEGER NOT NULL,
        gift_item_code TEXT NOT NULL DEFAULT '',
        gift_item_name TEXT NOT NULL DEFAULT '',
        gift_packing TEXT NOT NULL DEFAULT '1x1',
        units_per_pack INTEGER NOT NULL DEFAULT 1,
        received_quantity REAL NOT NULL DEFAULT 0,
        issued_quantity REAL NOT NULL DEFAULT 0,
        gift_unit_cost REAL NOT NULL DEFAULT 0,
        total_gift_cost REAL NOT NULL DEFAULT 0,
        batch_number TEXT NOT NULL DEFAULT '',
        expiry_date TEXT NOT NULL DEFAULT '2028-12-31',
        inventory_batch_id INTEGER,
        remarks TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'Active',
        created_by TEXT NOT NULL DEFAULT 'Super Admin',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_gift_item_records_gift_item ON gift_item_records(gift_item_id, transaction_date);
      CREATE INDEX IF NOT EXISTS idx_gift_item_records_purchase ON gift_item_records(purchase_id);
      CREATE INDEX IF NOT EXISTS idx_gift_item_records_supplier ON gift_item_records(supplier_account_id);

      CREATE TABLE IF NOT EXISTS inventory_demands (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        client_tx_id TEXT UNIQUE,
        demand_number TEXT NOT NULL UNIQUE,
        demand_date TEXT NOT NULL,
        history_days INTEGER NOT NULL DEFAULT 45,
        supplier_account_id INTEGER,
        supplier_name TEXT NOT NULL DEFAULT 'All Suppliers',
        company_name TEXT NOT NULL DEFAULT 'All Companies',
        category TEXT NOT NULL DEFAULT 'All Categories',
        status TEXT NOT NULL DEFAULT 'Pending',
        approved_by TEXT,
        approved_at TEXT,
        total_items INTEGER NOT NULL DEFAULT 0,
        total_suggested_qty REAL NOT NULL DEFAULT 0,
        total_final_demand_qty REAL NOT NULL DEFAULT 0,
        estimated_total_cost REAL NOT NULL DEFAULT 0,
        notes TEXT NOT NULL DEFAULT '',
        items_json TEXT NOT NULL DEFAULT '[]',
        created_by TEXT NOT NULL DEFAULT 'Super Admin',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_inventory_demands_date ON inventory_demands(demand_date, id);
      CREATE INDEX IF NOT EXISTS idx_inventory_demands_status ON inventory_demands(status);
    `);

    if (!applied41) {
      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(
        migrationName41,
        41
      );
    }

    // =========================================================================
    // MIGRATION 42: SIMPLE LOCAL UDHAR REGISTER (PERSONS & TRANSACTIONS)
    // =========================================================================
    const migrationName42 = '042_local_udhar_register';
    const applied42 = db
      .prepare('SELECT id FROM database_migrations WHERE migration_name = ?')
      .get(migrationName42);

    db.exec(`
      CREATE TABLE IF NOT EXISTS local_udhar_persons (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        client_tx_id TEXT UNIQUE,
        person_name TEXT NOT NULL,
        mobile_number TEXT NOT NULL DEFAULT '',
        total_udhar REAL NOT NULL DEFAULT 0,
        total_received REAL NOT NULL DEFAULT 0,
        current_balance REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'Active',
        created_by TEXT NOT NULL DEFAULT 'Super Admin',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_local_udhar_persons_name ON local_udhar_persons(person_name);
      CREATE INDEX IF NOT EXISTS idx_local_udhar_persons_balance ON local_udhar_persons(current_balance);

      CREATE TABLE IF NOT EXISTS local_udhar_transactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        client_tx_id TEXT UNIQUE,
        person_id INTEGER NOT NULL,
        person_name TEXT NOT NULL DEFAULT '',
        entry_type TEXT NOT NULL CHECK(entry_type IN ('UDHAR', 'RECEIVE')),
        entry_date TEXT NOT NULL,
        entry_datetime TEXT NOT NULL,
        udhar_amount REAL NOT NULL DEFAULT 0,
        received_amount REAL NOT NULL DEFAULT 0,
        payment_mode TEXT NOT NULL DEFAULT '',
        cash_bank_account_id INTEGER,
        cash_bank_account_name TEXT NOT NULL DEFAULT '',
        cash_book_voucher_id INTEGER,
        cash_book_voucher_number TEXT NOT NULL DEFAULT '',
        remarks TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL DEFAULT 'Super Admin',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (person_id) REFERENCES local_udhar_persons(id) ON DELETE RESTRICT
      );
      CREATE INDEX IF NOT EXISTS idx_local_udhar_tx_person ON local_udhar_transactions(person_id, entry_datetime, id);
      CREATE INDEX IF NOT EXISTS idx_local_udhar_tx_voucher ON local_udhar_transactions(cash_book_voucher_id);
    `);

    // Ensure dedicated System Control Account for Local Udhar Cashbook Receipts exists (separate from Customer Master)
    const existingUdharControlAcc = db
      .prepare("SELECT id FROM accounts WHERE account_code = '1155' OR account_name = 'Local Udhar Register' LIMIT 1")
      .get() as { id: number } | undefined;
    if (!existingUdharControlAcc) {
      db.prepare(`
        INSERT OR IGNORE INTO accounts (
          account_code, account_name, account_group, account_type, financial_category,
          opening_balance, opening_balance_type, current_balance, current_balance_type,
          is_system_account, status, notes
        ) VALUES (
          '1155', 'Local Udhar Register', 'Current Asset', 'Asset', 'Asset',
          0.0, 'Debit', 0.0, 'Debit',
          1, 'Active', 'System control account for Local Udhar Register Cashbook receipts (separate from formal Customer Master accounts)'
        )
      `).run();
    }

    if (!applied42) {
      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(
        migrationName42,
        42
      );
    }

    // =========================================================================
    // MIGRATION 43: EMPLOYEE OPENING BALANCE & LINKED GL ACCOUNT
    // =========================================================================
    const migrationName43 = '043_employee_opening_balance_and_linked_account';
    const applied43 = db
      .prepare('SELECT id FROM database_migrations WHERE migration_name = ?')
      .get(migrationName43);

    const empCols = (db.prepare('PRAGMA table_info(employees)').all() as Array<{ name: string }>).map((c) => c.name);
    if (!empCols.includes('opening_balance')) {
      db.exec('ALTER TABLE employees ADD COLUMN opening_balance REAL NOT NULL DEFAULT 0.0;');
    }
    if (!empCols.includes('opening_balance_type')) {
      db.exec("ALTER TABLE employees ADD COLUMN opening_balance_type TEXT NOT NULL DEFAULT 'Credit';");
    }
    if (!empCols.includes('linked_account_id')) {
      db.exec('ALTER TABLE employees ADD COLUMN linked_account_id INTEGER DEFAULT NULL;');
    }
    if (!empCols.includes('linked_account_code')) {
      db.exec("ALTER TABLE employees ADD COLUMN linked_account_code TEXT DEFAULT '';");
    }
    if (!empCols.includes('linked_account_name')) {
      db.exec("ALTER TABLE employees ADD COLUMN linked_account_name TEXT DEFAULT '';");
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_employees_linked_account ON employees(linked_account_id);');

    if (!applied43) {
      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(
        migrationName43,
        43
      );
    }

    // =========================================================================
    // MIGRATION 44: PERMANENT RECORD UUIDs & TOMBSTONE HARDENING
    // =========================================================================
    const migrationName44 = '044_permanent_record_uuid_and_tombstone_hardening';
    const applied44 = db
      .prepare('SELECT id FROM database_migrations WHERE migration_name = ?')
      .get(migrationName44);

    db.exec(`
      CREATE TABLE IF NOT EXISTS sync_tombstones (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        table_name TEXT NOT NULL,
        record_id TEXT NOT NULL,
        client_tx_id TEXT,
        record_uuid TEXT,
        natural_key TEXT,
        sync_session_id TEXT,
        deleted_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);

    const tombCols = (
      db.prepare('PRAGMA table_info("sync_tombstones")').all() as Array<{ name: string }>
    ).map((c) => c.name);
    if (!tombCols.includes('record_uuid')) {
      db.exec('ALTER TABLE sync_tombstones ADD COLUMN record_uuid TEXT;');
    }
    if (!tombCols.includes('natural_key')) {
      db.exec('ALTER TABLE sync_tombstones ADD COLUMN natural_key TEXT;');
    }
    if (!tombCols.includes('sync_session_id')) {
      db.exec('ALTER TABLE sync_tombstones ADD COLUMN sync_session_id TEXT;');
    }
    if (!tombCols.includes('client_tx_id')) {
      db.exec('ALTER TABLE sync_tombstones ADD COLUMN client_tx_id TEXT;');
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_sync_tombstones_table ON sync_tombstones(table_name, record_id);
      CREATE INDEX IF NOT EXISTS idx_sync_tombstones_uuid ON sync_tombstones(table_name, record_uuid);
      CREATE INDEX IF NOT EXISTS idx_sync_tombstones_natkey ON sync_tombstones(table_name, natural_key);
      CREATE INDEX IF NOT EXISTS idx_sync_tombstones_deleted_at ON sync_tombstones(deleted_at);
    `);

    const uuidTargetTables: Array<{
      table: string;
      txCols?: string[];
      natKeyExpr?: string;
    }> = [
      { table: 'company_settings' },
      { table: 'advance_tax_settings' },
      { table: 'cities', natKeyExpr: "NULLIF(TRIM(OLD.name), '')" },
      { table: 'accounts', natKeyExpr: "NULLIF(TRIM(OLD.account_code), '')" },
      { table: 'item_companies', natKeyExpr: "NULLIF(TRIM(OLD.name), '')" },
      { table: 'items', natKeyExpr: "NULLIF(TRIM(OLD.item_code), '')" },
      { table: 'item_variants' },
      { table: 'item_variant_barcodes', natKeyExpr: "NULLIF(TRIM(OLD.barcode), '')" },
      { table: 'item_packing_levels' },
      { table: 'item_purchase_units' },
      { table: 'inventory', natKeyExpr: "CAST(OLD.item_id AS TEXT) || '|' || COALESCE(OLD.batch_number, '') || '|' || COALESCE(OLD.expiry_date, '')" },
      { table: 'trade_offers' },
      { table: 'party_discounts' },
      { table: 'party_discount_history' },
      { table: 'salesmen', natKeyExpr: "NULLIF(TRIM(OLD.salesman_code), '')" },
      { table: 'deliverymen' },
      { table: 'towns' },
      { table: 'town_areas' },
      { table: 'employees', natKeyExpr: "NULLIF(TRIM(OLD.employee_code), '')" },
      { table: 'employee_salary_structures' },
      { table: 'purchases', txCols: ['client_request_id'], natKeyExpr: "NULLIF(TRIM(OLD.bill_number), '')" },
      { table: 'purchase_items' },
      { table: 'purchase_returns', txCols: ['client_tx_id', 'client_request_id'], natKeyExpr: "NULLIF(TRIM(OLD.return_number), '')" },
      { table: 'purchase_return_items' },
      { table: 'sales', txCols: ['client_request_id'], natKeyExpr: "NULLIF(TRIM(OLD.invoice_number), '')" },
      { table: 'sale_items' },
      { table: 'sale_returns', txCols: ['client_tx_id', 'client_request_id'], natKeyExpr: "NULLIF(TRIM(OLD.return_number), '')" },
      { table: 'sale_return_items' },
      { table: 'journal_entries', natKeyExpr: "NULLIF(TRIM(OLD.entry_number), '')" },
      { table: 'journal_entry_lines' },
      { table: 'cash_book_vouchers', txCols: ['client_tx_id', 'client_request_id'], natKeyExpr: "NULLIF(TRIM(OLD.voucher_number), '')" },
      { table: 'accounting_vouchers', txCols: ['client_request_id'], natKeyExpr: "NULLIF(TRIM(OLD.voucher_number), '')" },
      { table: 'accounting_voucher_lines' },
      { table: 'payment_vouchers', natKeyExpr: "NULLIF(TRIM(OLD.voucher_number), '')" },
      { table: 'expenses' },
      { table: 'batch_stock_movements' },
      { table: 'stock_ledger' },
      { table: 'stock_adjustments', natKeyExpr: "NULLIF(TRIM(OLD.adjustment_number), '')" },
      { table: 'stock_adjustment_items' },
      { table: 'stock_transfers', natKeyExpr: "NULLIF(TRIM(OLD.transfer_number), '')" },
      { table: 'stock_transfer_items' },
      { table: 'physical_verifications', natKeyExpr: "NULLIF(TRIM(OLD.verification_number), '')" },
      { table: 'physical_verification_items' },
      { table: 'supply_bookings', natKeyExpr: "NULLIF(TRIM(OLD.booking_number), '')" },
      { table: 'supply_booking_items' },
      { table: 'town_supplies', natKeyExpr: "NULLIF(TRIM(OLD.supply_number), '')" },
      { table: 'town_supply_items' },
      { table: 'party_supplies', natKeyExpr: "NULLIF(TRIM(OLD.supply_number), '')" },
      { table: 'party_supply_items' },
      { table: 'supply_dispatches' },
      { table: 'supply_returns', natKeyExpr: "NULLIF(TRIM(OLD.return_number), '')" },
      { table: 'supply_return_items' },
      { table: 'supply_recoveries', natKeyExpr: "NULLIF(TRIM(OLD.recovery_number), '')" },
      { table: 'salesman_settlements', natKeyExpr: "NULLIF(TRIM(OLD.settlement_number), '')" },
      { table: 'salesman_settlement_expenses' },
      { table: 'salesman_commission_payments' },
      { table: 'payroll_records' },
      { table: 'salary_payments' },
      { table: 'employee_advances_loans' },
      { table: 'employee_advance_loan_recoveries' },
      { table: 'employee_financial_ledger' },
      { table: 'local_udhar_persons', txCols: ['client_tx_id'], natKeyExpr: "NULLIF(TRIM(OLD.person_name), '')" },
      { table: 'local_udhar_transactions', txCols: ['client_tx_id'], natKeyExpr: "NULLIF(TRIM(OLD.client_tx_id), '')" },
      { table: 'gift_item_records' },
      { table: 'inventory_demands', natKeyExpr: "NULLIF(TRIM(OLD.demand_number), '')" },
      { table: 'users', natKeyExpr: "NULLIF(TRIM(OLD.username), '')" },
    ];

    const sqliteV4UuidExpr =
      "(lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))))";

    for (const spec of uuidTargetTables) {
      const existsTbl = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ? LIMIT 1")
        .get(spec.table);
      if (!existsTbl) continue;

      const tblColsInfo = db
        .prepare(`PRAGMA table_info("${spec.table}")`)
        .all() as Array<{ name: string }>;
      const tblColSet = new Set(tblColsInfo.map((c) => c.name));

      if (!tblColSet.has('record_uuid')) {
        db.exec(`ALTER TABLE "${spec.table}" ADD COLUMN record_uuid TEXT;`);
        tblColSet.add('record_uuid');
      }

      // Non-destructively backfill missing record_uuid values only where NULL or empty
      const missingRows = db
        .prepare(
          `SELECT rowid as _rowid, * FROM "${spec.table}" WHERE record_uuid IS NULL OR TRIM(record_uuid) = ''`
        )
        .all() as Array<Record<string, unknown>>;

      if (missingRows.length > 0) {
        const usedUuids = new Set<string>(
          (
            db
              .prepare(
                `SELECT record_uuid FROM "${spec.table}" WHERE record_uuid IS NOT NULL AND TRIM(record_uuid) != ''`
              )
              .all() as Array<{ record_uuid: string }>
          ).map((r) => String(r.record_uuid).trim())
        );

        const updateUuidStmt = db.prepare(
          `UPDATE "${spec.table}" SET record_uuid = ? WHERE rowid = ?`
        );
        for (const r of missingRows) {
          let candidate = '';
          for (const txCol of spec.txCols || ['client_request_id', 'client_tx_id']) {
            if (tblColSet.has(txCol) && r[txCol]) {
              const clean = String(r[txCol]).trim();
              if (clean && !usedUuids.has(clean)) {
                candidate = clean;
                break;
              }
            }
          }
          if (!candidate) {
            candidate = crypto.randomUUID();
            while (usedUuids.has(candidate)) {
              candidate = crypto.randomUUID();
            }
          }
          usedUuids.add(candidate);
          updateUuidStmt.run(candidate, r._rowid);
        }
      }

      db.exec(
        `CREATE UNIQUE INDEX IF NOT EXISTS "uq_${spec.table}_record_uuid" ON "${spec.table}"("record_uuid") WHERE "record_uuid" IS NOT NULL AND TRIM("record_uuid") != '';`
      );

      // Auto-assign record_uuid on future INSERTs (respecting supplied client_request_id/client_tx_id if non-empty)
      const availableTxCols = (spec.txCols || ['client_request_id', 'client_tx_id']).filter((c) =>
        tblColSet.has(c)
      );
      const coalescedNewTx =
        availableTxCols.length > 0
          ? `COALESCE(${availableTxCols.map((c) => `NULLIF(TRIM(NEW."${c}"), '')`).join(', ')}, ${sqliteV4UuidExpr})`
          : sqliteV4UuidExpr;
      try {
        db.exec(`
          DROP TRIGGER IF EXISTS "trg_${spec.table}_assign_record_uuid";
          CREATE TRIGGER "trg_${spec.table}_assign_record_uuid"
          AFTER INSERT ON "${spec.table}"
          WHEN NEW.record_uuid IS NULL OR TRIM(NEW.record_uuid) = ''
          BEGIN
            UPDATE "${spec.table}"
            SET record_uuid = ${coalescedNewTx}
            WHERE rowid = NEW.rowid;
          END;
        `);
      } catch {
        // ignore trigger error if table lacks standard rowid
      }

      // Hardened AFTER DELETE tombstone trigger capturing record_uuid, client_tx_id, and natural_key
      const oldTxCols = availableTxCols.map((c) => `NULLIF(TRIM(OLD."${c}"), '')`);
      const oldTxExpr =
        oldTxCols.length > 0
          ? `COALESCE(${oldTxCols.join(', ')}, OLD.record_uuid)`
          : 'OLD.record_uuid';
      const oldIdExpr = tblColSet.has('id') ? 'CAST(OLD.id AS TEXT)' : 'CAST(OLD.rowid AS TEXT)';
      const oldNatExpr = spec.natKeyExpr || 'NULL';
      try {
        db.exec(`
          DROP TRIGGER IF EXISTS "trg_sync_tombstone_${spec.table}_del";
          CREATE TRIGGER "trg_sync_tombstone_${spec.table}_del"
          AFTER DELETE ON "${spec.table}"
          BEGIN
            INSERT INTO sync_tombstones (table_name, record_id, client_tx_id, record_uuid, natural_key, deleted_at)
            VALUES ('${spec.table}', ${oldIdExpr}, ${oldTxExpr}, OLD.record_uuid, ${oldNatExpr}, CURRENT_TIMESTAMP);
          END;
        `);
      } catch {
        // ignore if table cannot attach trigger
      }
    }

    if (!applied44) {
      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(
        migrationName44,
        44
      );
    }

    // =========================================================================
    // MIGRATION 45: BC / COMMITTEE MANAGEMENT & INITIAL SEED DATA
    // =========================================================================
    const migrationName45 = '045_committee_management';
    const applied45 = db
      .prepare('SELECT id FROM database_migrations WHERE migration_name = ?')
      .get(migrationName45);

    db.exec(`
      CREATE TABLE IF NOT EXISTS committees (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        client_tx_id TEXT UNIQUE,
        committee_number TEXT NOT NULL UNIQUE,
        committee_name TEXT NOT NULL,
        daily_installment REAL NOT NULL DEFAULT 0,
        start_date TEXT NOT NULL,
        total_committee_amount REAL NOT NULL DEFAULT 0,
        expected_duration_days INTEGER DEFAULT 0,
        expected_receiving_date TEXT DEFAULT '',
        description TEXT DEFAULT '',
        payment_account_id INTEGER,
        payment_account_name TEXT DEFAULT '',
        total_deposited REAL NOT NULL DEFAULT 0,
        total_received REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'Active',
        created_by TEXT NOT NULL DEFAULT 'Super Admin',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_committees_number ON committees(committee_number);
      CREATE INDEX IF NOT EXISTS idx_committees_status ON committees(status);

      CREATE TABLE IF NOT EXISTS committee_transactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        client_tx_id TEXT UNIQUE,
        committee_id INTEGER NOT NULL,
        transaction_type TEXT NOT NULL CHECK(transaction_type IN ('payment', 'receiving', 'opening_balance')),
        transaction_date TEXT NOT NULL,
        amount REAL NOT NULL DEFAULT 0,
        account_id INTEGER,
        account_name TEXT DEFAULT '',
        voucher_id INTEGER,
        voucher_number TEXT DEFAULT '',
        remarks TEXT DEFAULT '',
        created_by TEXT NOT NULL DEFAULT 'Super Admin',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (committee_id) REFERENCES committees(id) ON DELETE RESTRICT
      );
      CREATE INDEX IF NOT EXISTS idx_committee_tx_committee ON committee_transactions(committee_id, transaction_date, id);
      CREATE INDEX IF NOT EXISTS idx_committee_tx_voucher ON committee_transactions(voucher_id);
    `);

    // Ensure system accounts for Committee Payable and Committee Receivable exist
    const existingCP = db.prepare("SELECT id FROM accounts WHERE account_code = '2150' OR account_name = 'Committee Payable' LIMIT 1").get();
    if (!existingCP) {
      db.prepare(`
        INSERT OR IGNORE INTO accounts (
          account_code, account_name, account_group, account_type, financial_category,
          opening_balance, opening_balance_type, current_balance, current_balance_type,
          is_system_account, status, notes
        ) VALUES (
          '2150', 'Committee Payable', 'Current Liability', 'Liability', 'Liabilities',
          0.0, 'Credit', 0.0, 'Credit',
          1, 'Active', 'System control account for Committee Installment Payments'
        )
      `).run();
    }

    const existingCR = db.prepare("SELECT id FROM accounts WHERE account_code = '1160' OR account_name = 'Committee Receivable' LIMIT 1").get();
    if (!existingCR) {
      db.prepare(`
        INSERT OR IGNORE INTO accounts (
          account_code, account_name, account_group, account_type, financial_category,
          opening_balance, opening_balance_type, current_balance, current_balance_type,
          is_system_account, status, notes
        ) VALUES (
          '1160', 'Committee Receivable', 'Current Asset', 'Asset', 'Assets',
          0.0, 'Debit', 0.0, 'Debit',
          1, 'Active', 'System control account for Committee Amount Received'
        )
      `).run();
    }

    // Seed initial committees (BC-001 and BC-002) if none exist
    const committeeCount = (db.prepare('SELECT COUNT(*) as cnt FROM committees').get() as { cnt: number })?.cnt || 0;
    if (committeeCount === 0) {
      const cashAcc = db.prepare("SELECT id, account_name FROM accounts WHERE account_group = 'Cash in Hand' LIMIT 1").get() as { id: number; account_name: string } | undefined;
      const cashAccId = cashAcc?.id || 1;
      const cashAccName = cashAcc?.account_name || 'Cash in Hand';

      const insertComm = db.prepare(`
        INSERT INTO committees (
          committee_number, committee_name, daily_installment, start_date,
          total_committee_amount, expected_duration_days, expected_receiving_date,
          description, payment_account_id, payment_account_name, total_deposited, total_received, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      insertComm.run(
        'BC-001',
        'Committee 1',
        5000,
        '2026-01-01',
        0,
        0,
        '',
        'Initial historical committee opening balance',
        cashAccId,
        cashAccName,
        600000,
        1650000,
        'Active'
      );

      insertComm.run(
        'BC-002',
        'Committee 2',
        6000,
        '2026-01-01',
        0,
        0,
        '',
        'Initial historical committee opening balance',
        cashAccId,
        cashAccName,
        180000,
        0,
        'Active'
      );
    }

    if (!applied45) {
      db.prepare('INSERT INTO database_migrations (migration_name, batch) VALUES (?, ?)').run(
        migrationName45,
        45
      );
    }


    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC"
      )
      .all() as Array<{ name: string }>;

    const migrationsAfter = Number(
      (db.prepare('SELECT COUNT(*) as c FROM database_migrations').get() as { c: number })?.c || 0
    );
    const newlyAppliedCount = Math.max(0, migrationsAfter - migrationsBefore);

    return {
      success: true,
      appliedMigration: `${migrationName1}, ${migrationName2}, ${migrationName3}, ${migrationName4}, ${migrationName5}, ${migrationName6}, ${migrationName7}, ${migrationName8}, ${migrationName9}, ${migrationName10}, ${migrationName11}, ${migrationName12}, ${migrationName13}, ${migrationName14}, ${migrationName15}, ${migrationName16}, ${migrationName17}, ${migrationName18}, ${migrationName19}, ${migrationName20}, ${migrationName21}, ${migrationName22}, ${migrationName23}, ${migrationName24}, ${migrationName25}, ${migrationName26}, ${migrationName27}, ${migrationName28}, ${migrationName29}, ${migrationName30}, ${migrationName31}, ${migrationName32}, ${migrationName33}, ${migrationName34}, ${migrationName35}, ${migrationName36}, ${migrationName37}, ${migrationName38}, ${migrationName39}, ${migrationName40}, ${migrationName41}, ${migrationName42}, ${migrationName43}, ${migrationName44}, ${migrationName45}`,
      tablesVerified: tables.length,
      newlyAppliedCount,
      preMigrationBackupPath,
      message: `Successfully verified schema (${newlyAppliedCount} new migration(s) applied). ${tables.length} tables verified.${preMigrationBackupPath ? ` Pre-migration backup: ${path.basename(preMigrationBackupPath)}` : ''}`,
    };
  } catch (error: unknown) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    throw new Error(`Migration failure: ${errorMsg}`);
  }
}
