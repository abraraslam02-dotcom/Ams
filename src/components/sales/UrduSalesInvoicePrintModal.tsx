import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  Printer,
  X,
  FileText,
  Receipt,
  Ban,
  Download,
  AlertTriangle,
} from 'lucide-react';
import { CompanySettings } from '../../types/system';
import { Item } from '../../types/item';
import { api } from '../../services/api';
import {
  executePrintElement,
  buildInvoicePdfTitle,
  PaperSizeOption,
  PageOrientationOption,
  PageMarginOption,
  FontSizeScaleOption,
} from '../../utils/printEngine';
import { usePreviewZoom, PreviewZoomToolbar } from '../common/PreviewZoomControls';
import { formatAppDate, formatPKT24Time } from '../../utils/formatters';

interface UrduSalesInvoicePrintModalProps {
  isOpen?: boolean;
  invoice?: Record<string, any> | null;
  initialFormat?: 'a4' | '80mm';
  autoDirectPrint?: boolean;
  onClose: () => void;
}

const URDU_FONT_STACK = "'Noto Nastaliq Urdu', 'Jameel Noori Nastaleeq', 'Noto Naskh Arabic', 'Urdu Typesetting', Tahoma, sans-serif";

function formatPaymentModeUrdu(mode: unknown): string {
  const m = String(mode || 'Cash').trim().toLowerCase();
  if (m === 'cash') return 'نقد (Cash)';
  if (m === 'credit') return 'ادھار (Credit)';
  if (m === 'partial') return 'جزوی ادائیگی (Partial)';
  if (m === 'bank' || m === 'bank transfer') return 'بینک ٹرانسفر (Bank)';
  return String(mode || 'نقد');
}

function formatCustomerNameUrdu(name: unknown): string {
  const clean = String(name || '').trim();
  if (!clean || clean.toLowerCase() === 'walk-in cash customer' || clean.toLowerCase() === 'walk-in cash') {
    return 'نقد گاہک (Walk-in Customer)';
  }
  return clean;
}

function formatStoreNameUrdu(englishStoreName: string): string {
  const clean = String(englishStoreName || '').trim();
  if (!clean || /abrar\s+medical\s+store/i.test(clean)) {
    return 'ابرار میڈیکل سٹور';
  }
  return `ابرار میڈیکل سٹور (${clean})`;
}

function formatStoreAddressUrdu(englishAddress: string): string {
  const clean = String(englishAddress || '').trim();
  if (!clean || /main\s+(commercial\s+)?market/i.test(clean)) {
    return 'مین کمرشل مارکیٹ، دولت پور';
  }
  return clean;
}

export const UrduSalesInvoicePrintModal: React.FC<UrduSalesInvoicePrintModalProps> = ({
  isOpen = true,
  invoice,
  initialFormat = 'a4',
  autoDirectPrint = false,
  onClose,
}) => {
  const printAreaRef = useRef<HTMLDivElement | null>(null);
  const hasAutoPrintedRef = useRef<boolean>(false);

  const [fetchedDoc, setFetchedDoc] = useState<Record<string, any> | null>(null);
  const [loadingDetails, setLoadingDetails] = useState<boolean>(false);
  const [registeredItems, setRegisteredItems] = useState<Item[]>([]);
  const [settings, setSettings] = useState<CompanySettings | null>(null);
  const [moreOptions, setMoreOptions] = useState<any>(null);

  const [format, setFormat] = useState<'a4' | '80mm'>(
    initialFormat === '80mm' ? '80mm' : 'a4'
  );
  const [orientation, setOrientation] = useState<PageOrientationOption>('portrait');
  const [margin, setMargin] = useState<PageMarginOption>('standard');
  const [fontSizeScale, setFontSizeScale] = useState<FontSizeScaleOption>('normal');
  const [copies, setCopies] = useState<number>(1);

  const isThermal = format === '80mm';
  const isFullPage = !isThermal;

  const zoomState = usePreviewZoom({
    initialZoom: 100,
    naturalWidthPx: isThermal ? 302 : orientation === 'landscape' ? 1123 : 794,
    naturalHeightPx: orientation === 'landscape' ? 794 : 1123,
    isThermal,
  });

  // Load saved invoice details if line items are not yet attached
  useEffect(() => {
    setFetchedDoc(null);
    if (!invoice) {
      setLoadingDetails(false);
      return;
    }
    const existingItems = Array.isArray(invoice.items)
      ? invoice.items
      : Array.isArray(invoice.lines)
      ? invoice.lines
      : [];
    const recId = Number(invoice.id || 0);
    if (existingItems.length > 0 || recId <= 0) {
      setLoadingDetails(false);
      return;
    }
    let mounted = true;
    setLoadingDetails(true);
    api
      .getSaleDetails(recId)
      .then((res: any) => {
        if (!mounted) return;
        const full = res?.data || res?.invoice || res?.sale || null;
        const loadedItems =
          Array.isArray(full?.items) && full.items.length > 0
            ? full.items
            : Array.isArray(res?.items)
            ? res.items
            : [];
        if (full) {
          setFetchedDoc({
            ...full,
            items: loadedItems,
          });
        }
      })
      .catch(() => {})
      .finally(() => {
        if (mounted) setLoadingDetails(false);
      });
    return () => {
      mounted = false;
    };
  }, [invoice]);

  // Load Item Registration catalog & store settings to fetch saved Urdu item names directly from DB
  useEffect(() => {
    let mounted = true;
    api
      .getItems()
      .then((res) => {
        if (!mounted || !Array.isArray(res?.items)) return;
        setRegisteredItems(res.items);
      })
      .catch(() => {});

    api
      .getCompanySettings()
      .then((res) => {
        if (!mounted || !res?.data) return;
        setSettings(res.data);
      })
      .catch(() => {});

    api
      .getSalesInvoiceMoreOptions()
      .then((res) => {
        if (!mounted || !res?.data) return;
        setMoreOptions(res.data);
      })
      .catch(() => {});

    return () => {
      mounted = false;
    };
  }, []);

  // Lookup maps from Item Registration Database (never translates dynamically during printing)
  const { urduByIdMap, urduByCodeMap } = useMemo(() => {
    const byId = new Map<number, string>();
    const byCode = new Map<string, string>();
    for (const it of registeredItems) {
      const savedUrdu = String(it.item_name_urdu || '').trim();
      if (savedUrdu) {
        if (Number(it.id) > 0) {
          byId.set(Number(it.id), savedUrdu);
        }
        if (it.item_code) {
          byCode.set(String(it.item_code).trim().toLowerCase(), savedUrdu);
        }
      }
    }
    return { urduByIdMap: byId, urduByCodeMap: byCode };
  }, [registeredItems]);

  const docRecord = fetchedDoc || invoice;

  const resolvedPartyName = docRecord
    ? String(docRecord.customer_name || docRecord.buyer_name || 'Walk-in Cash Customer').trim()
    : 'Walk-in Cash Customer';
  const resolvedDocNumber = docRecord
    ? String(docRecord.invoice_number || `SAL-${docRecord.id || 0}`)
    : '0';
  const resolvedDocDate = docRecord ? String(docRecord.invoice_date || '') : '';

  const pdfDocumentTitle = `${buildInvoicePdfTitle(
    resolvedPartyName,
    resolvedDocNumber,
    resolvedDocDate
  )}_URDU`;

  const handlePrintNow = () => {
    if (!docRecord) return;
    const paperSize: PaperSizeOption = format === '80mm' ? '80mm' : 'a4';
    executePrintElement(printAreaRef.current, {
      title: pdfDocumentTitle,
      paperSize,
      profileId: format === '80mm' ? 'thermal-80mm' : 'a4-sales-invoice',
      orientation,
      margin: format === '80mm' ? 'none' : margin,
      fontSizeScale,
      copies,
      showPageNumbers: format !== '80mm',
    });
  };

  useEffect(() => {
    if (autoDirectPrint && docRecord && !loadingDetails && !hasAutoPrintedRef.current) {
      hasAutoPrintedRef.current = true;
      const timer = setTimeout(() => {
        handlePrintNow();
      }, 250);
      return () => clearTimeout(timer);
    }
  }, [autoDirectPrint, docRecord, loadingDetails]);

  if (!isOpen || !docRecord) return null;

  const items: Array<Record<string, any>> =
    Array.isArray(docRecord.items) && docRecord.items.length > 0
      ? docRecord.items
      : Array.isArray(docRecord.lines)
      ? docRecord.lines
      : [];

  const isCancelled = String(docRecord.status || '').toLowerCase() === 'cancelled';

  const rawStoreName = moreOptions?.store_name || settings?.store_name || 'ABRAR MEDICAL STORE';
  const rawStoreAddress =
    moreOptions?.address || settings?.address || 'Main Commercial Market, Daulatpur';
  const storeNameUrdu = formatStoreNameUrdu(rawStoreName);
  const storeAddressUrdu = formatStoreAddressUrdu(rawStoreAddress);
  const storePhone = moreOptions?.phone || settings?.phone || '+92 42 35789000';
  const storeMobile = settings?.mobile || '';
  const drugLicense = settings?.drug_license_number || 'DL-PK-LHR-2026-0891';
  const ntnNumber = moreOptions?.ntn_strn || settings?.ntn_tax_number || 'NTN-PK-9812450-7';
  const logoDataUrl = settings?.logo_data_url || '';

  const fmtMoney = (val: unknown) =>
    Number(val || 0).toLocaleString('en-PK', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });

  // Resolve Urdu item name strictly from Item Registration database; fallback to English item_name if unavailable
  const resolveDatabaseUrduItemName = (line: Record<string, any>): string => {
    const directDbUrdu = String(line.item_name_urdu || '').trim();
    if (directDbUrdu) return directDbUrdu;

    const itemId = Number(line.item_id || 0);
    if (itemId > 0 && urduByIdMap.has(itemId)) {
      return urduByIdMap.get(itemId)!;
    }

    const itemCode = String(line.item_code || '').trim().toLowerCase();
    if (itemCode && urduByCodeMap.has(itemCode)) {
      return urduByCodeMap.get(itemCode)!;
    }

    // Fallback to English item name if Urdu name is unavailable in Item Registration
    return String(line.item_name || '').trim() || '-';
  };

  // Exact saved invoice totals (identical to English invoice)
  const savedGross = Number(docRecord.gross_total ?? 0);
  const savedItemDisc = Number(docRecord.item_discount_amount ?? 0);
  const savedInvoiceDisc = Number(docRecord.invoice_discount_amount ?? 0);
  const savedTotalDisc = Number(docRecord.discount_amount ?? savedItemDisc + savedInvoiceDisc);
  const savedGst = Number(docRecord.gst_amount ?? 0);
  const savedAdvTax = Number(docRecord.advance_tax_amount ?? 0);
  const savedTotalTax = Number(docRecord.tax_amount ?? savedGst + savedAdvTax);
  const savedNetTotal = Number(docRecord.net_total ?? 0);
  const savedPrevBalance = Number(docRecord.previous_customer_balance ?? 0);
  const savedTotalReceivable = Number(docRecord.total_receivable ?? savedNetTotal + savedPrevBalance);
  const savedPaidAmount = Number(docRecord.paid_amount ?? 0);
  const savedRemainingBalance = Number(
    docRecord.balance_amount ?? savedTotalReceivable - savedPaidAmount
  );
  const paymentModeUrdu = formatPaymentModeUrdu(docRecord.payment_mode);
  const customerNameDisplay = formatCustomerNameUrdu(
    docRecord.customer_name || docRecord.buyer_name
  );
  const customerAddressDisplay = String(docRecord.customer_address || '').trim() || '—';
  const customerMobileDisplay = String(docRecord.customer_phone || '').trim() || '—';
  const remarksDisplay = String(docRecord.remarks || '').trim();

  const rawDate = docRecord.invoice_date;
  const timeStr = docRecord.created_at ? formatPKT24Time(docRecord.created_at) : '';
  const dateDisplay = [formatAppDate(rawDate, ''), timeStr].filter(Boolean).join(' ');

  return (
    <div
      className={`print-modal-container fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-xs flex items-center justify-center ${
        zoomState.isFullScreen ? 'p-0' : 'p-1.5 lg:p-3'
      } overflow-hidden print:static print:bg-white print:p-0 print:m-0`}
    >
      <div
        className={`bg-white shadow-2xl border border-slate-300 w-full flex flex-col overflow-hidden print:shadow-none print:border-0 print:max-w-none print:max-h-none ${
          zoomState.isFullScreen
            ? 'h-screen max-w-none max-h-none rounded-none border-0'
            : 'max-w-[96vw] xl:max-w-7xl h-[95vh] max-h-[95vh] rounded-xl'
        }`}
      >
        {/* Top Control Bar (Hidden in print mode) */}
        <div className="bg-emerald-950 text-white px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 shrink-0 print:hidden">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-emerald-500/20 border border-emerald-400/40 flex items-center justify-center text-emerald-300">
              <Printer className="w-4 h-4" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3
                  className="text-sm font-bold flex items-center gap-2"
                  style={{ fontFamily: URDU_FONT_STACK }}
                >
                  <span>اردو سیلز انوائس پرنٹ پریویو (Urdu Sales Invoice)</span>
                  <span className="font-mono text-emerald-300">— {docRecord.invoice_number}</span>
                </h3>
                {isCancelled && (
                  <span className="px-2 py-0.5 rounded bg-rose-600 text-white text-[10px] font-black uppercase">
                    منسوخ شدہ بل
                  </span>
                )}
              </div>
              <p className="text-[11px] text-emerald-200/80">
                {isFullPage
                  ? 'A4 سٹینڈرڈ اردو بل (210 × 297 ملی میٹر) — مکمل دائیں سے بائیں (RTL) ڈیزائن'
                  : '80mm تھرمل رول اردو بل (80mm Thermal Receipt) — مکمل دائیں سے بائیں (RTL)'}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Paper Format Toggle: A4 vs 80mm Thermal */}
            <div className="flex items-center bg-emerald-900/80 p-1 rounded-xl border border-emerald-700">
              <button
                type="button"
                onClick={() => setFormat('a4')}
                className={`px-3 py-1 rounded-lg text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer ${
                  isFullPage
                    ? 'bg-emerald-500 text-slate-950 shadow-xs'
                    : 'text-emerald-100 hover:text-white'
                }`}
              >
                <FileText className="w-3.5 h-3.5" />
                <span>A4 پیپر (210×297mm)</span>
              </button>
              <button
                type="button"
                onClick={() => setFormat('80mm')}
                className={`px-3 py-1 rounded-lg text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer ${
                  format === '80mm'
                    ? 'bg-emerald-500 text-slate-950 shadow-xs'
                    : 'text-emerald-100 hover:text-white'
                }`}
              >
                <Receipt className="w-3.5 h-3.5" />
                <span>80mm تھرمل پرنٹر</span>
              </button>
            </div>

            {/* Save PDF */}
            <button
              type="button"
              onClick={handlePrintNow}
              className="px-3.5 py-1.5 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-bold flex items-center gap-1.5 shadow-sm transition-colors cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span>PDF محفوظ کریں</span>
            </button>

            {/* Print Urdu Invoice */}
            <button
              type="button"
              onClick={handlePrintNow}
              style={{ fontFamily: URDU_FONT_STACK }}
              className="px-4 py-1.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-black flex items-center gap-1.5 shadow-sm transition-colors cursor-pointer"
            >
              <Printer className="w-3.5 h-3.5" />
              <span>اردو بل پرنٹ کریں ({copies})</span>
            </button>

            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 rounded-xl bg-emerald-900 hover:bg-emerald-800 border border-emerald-700 text-emerald-100 text-xs font-semibold flex items-center gap-1 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
              <span>بند کریں (Close)</span>
            </button>
          </div>
        </div>

        {/* Secondary Page Setup Bar */}
        <div className="bg-slate-800 text-slate-200 px-4 py-2 border-b border-slate-700 flex flex-wrap items-center justify-between gap-3 text-xs shrink-0 print:hidden">
          <div className="flex flex-wrap items-center gap-3">
            {isFullPage && (
              <div className="flex items-center gap-1.5">
                <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                  Orientation:
                </span>
                <select
                  value={orientation}
                  onChange={(e) => setOrientation(e.target.value as PageOrientationOption)}
                  className="bg-slate-900 border border-slate-700 rounded-lg px-2 py-1 text-xs text-white"
                >
                  <option value="portrait">Portrait (عمودی)</option>
                  <option value="landscape">Landscape (افقی)</option>
                </select>
              </div>
            )}

            <div className="flex items-center gap-1.5">
              <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                Margins:
              </span>
              <select
                value={margin}
                onChange={(e) => setMargin(e.target.value as PageMarginOption)}
                className="bg-slate-900 border border-slate-700 rounded-lg px-2 py-1 text-xs text-white"
              >
                <option value="none">None (0mm)</option>
                <option value="minimum">Minimum</option>
                <option value="compact">Compact</option>
                <option value="standard">Standard</option>
              </select>
            </div>

            <div className="flex items-center gap-1.5">
              <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                Font Size:
              </span>
              <select
                value={fontSizeScale}
                onChange={(e) => setFontSizeScale(e.target.value as FontSizeScaleOption)}
                className="bg-slate-900 border border-slate-700 rounded-lg px-2 py-1 text-xs text-white"
              >
                <option value="small">Small (چھوٹا)</option>
                <option value="normal">Normal (متوسط)</option>
                <option value="large">Large (بڑا)</option>
              </select>
            </div>

            <div className="flex items-center gap-1.5">
              <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                Copies:
              </span>
              <input
                type="number"
                min={1}
                max={10}
                value={copies}
                onChange={(e) => setCopies(Math.max(1, Math.min(10, Number(e.target.value) || 1)))}
                className="w-14 bg-slate-900 border border-slate-700 rounded-lg px-2 py-1 text-xs text-center text-white font-mono"
              />
            </div>
          </div>

          <PreviewZoomToolbar
            zoomState={zoomState}
            dark
            compact
            showPageNav
            showFullScreenButton
          />
        </div>

        {(loadingDetails || items.length === 0) && (
          <div className="bg-amber-50 border-b border-amber-300 px-4 py-2 text-xs text-amber-950 flex items-center gap-2 shrink-0 print:hidden">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
            <span>
              {loadingDetails
                ? 'ڈیٹا بیس سے انوائس کی ادویات لوڈ ہو رہی ہیں...'
                : 'اس انوائس میں کوئی آئٹم موجود نہیں ہے۔'}
            </span>
          </div>
        )}

        {/* Print Preview Canvas */}
        <div
          ref={zoomState.viewportRef}
          onWheel={zoomState.handleWheelZoom}
          className={`flex-1 overflow-auto p-6 lg:p-8 bg-[#525659] flex justify-center items-start print:p-0 print:m-0 print:bg-white print:overflow-visible ${
            isThermal ? 'print:block print:justify-start print:items-start' : ''
          }`}
        >
          <div
            ref={zoomState.contentRef}
            style={{ zoom: `${zoomState.zoom}%` } as React.CSSProperties}
            className="ams-screen-zoom-wrapper inline-flex justify-center items-start h-auto min-h-0 transition-all duration-75"
          >
            {isFullPage ? (
              /* =========================================================
                 1. A4 COMPLETE URDU RTL SALES INVOICE LAYOUT
                 ========================================================= */
              <div
                ref={printAreaRef}
                dir="rtl"
                lang="ur"
                style={{
                  fontFamily: URDU_FONT_STACK,
                  direction: 'rtl',
                  textAlign: 'right',
                }}
                className={`ams-sales-print-a4 bg-white border border-slate-400 shadow-[0_12px_32px_rgba(0,0,0,0.45)] ${
                  orientation === 'landscape'
                    ? 'w-[297mm] max-w-[297mm] min-h-[210mm]'
                    : 'w-[210mm] max-w-[210mm] min-h-[297mm]'
                } p-6 lg:p-8 text-slate-950 leading-relaxed relative print:border-0 print:shadow-none print:p-3 print:w-full print:max-w-none print:min-h-0`}
              >
                {isCancelled && (
                  <div className="mb-4 p-2.5 rounded-lg bg-rose-50 border-2 border-rose-600 text-rose-900 flex items-center justify-between">
                    <div className="flex items-center gap-2 font-black text-sm">
                      <Ban className="w-4 h-4 text-rose-600 shrink-0" />
                      <span>منسوخ شدہ بل — یہ انوائس منسوخ ہو چکی ہے</span>
                    </div>
                  </div>
                )}

                {/* Store Header (RTL: Store Logo & Urdu Name on Right, Invoice Metadata Box on Left) */}
                <div className="border-b-2 border-slate-900 pb-4 mb-4 flex items-start justify-between gap-4">
                  <div className="flex items-start gap-4">
                    {logoDataUrl && (
                      <img
                        src={logoDataUrl}
                        alt={storeNameUrdu}
                        className="w-16 h-16 object-contain rounded-lg border border-slate-300 p-1 bg-white shrink-0"
                      />
                    )}
                    <div className="space-y-1">
                      <h1 className="text-3xl font-black text-slate-950 leading-normal">
                        {storeNameUrdu}
                      </h1>
                      <p className="text-sm font-bold text-slate-800">
                        {storeAddressUrdu}
                        {rawStoreAddress && rawStoreAddress !== storeAddressUrdu
                          ? ` (${rawStoreAddress})`
                          : ''}
                      </p>
                      <p className="text-xs text-slate-700 font-semibold">
                        <span>فون نمبر: </span>
                        <span dir="ltr" className="font-mono font-bold text-slate-950">
                          {storePhone}
                        </span>
                        {storeMobile ? (
                          <>
                            <span> · موبائل: </span>
                            <span dir="ltr" className="font-mono font-bold text-slate-950">
                              {storeMobile}
                            </span>
                          </>
                        ) : null}
                        {drugLicense ? (
                          <>
                            <span> · ڈرگ لائسنس: </span>
                            <span dir="ltr" className="font-mono font-bold text-slate-950">
                              {drugLicense}
                            </span>
                          </>
                        ) : null}
                        {ntnNumber ? (
                          <>
                            <span> · این ٹی این: </span>
                            <span dir="ltr" className="font-mono font-bold text-slate-950">
                              {ntnNumber}
                            </span>
                          </>
                        ) : null}
                      </p>
                    </div>
                  </div>

                  <div className="text-left shrink-0 bg-slate-50 border border-slate-300 rounded-lg px-4 py-2.5">
                    <div className="inline-block px-3 py-1 rounded bg-slate-900 text-white text-sm font-bold">
                      سیلز انوائس / بل
                    </div>
                    <div className="mt-2 text-sm font-bold text-slate-900 flex items-center justify-between gap-3">
                      <span>انوائس نمبر:</span>
                      <span dir="ltr" className="font-mono text-base font-black text-slate-950">
                        {docRecord.invoice_number}
                      </span>
                    </div>
                    <div className="mt-1 text-sm font-bold text-slate-800 flex items-center justify-between gap-3">
                      <span>تاریخ:</span>
                      <span dir="ltr" className="font-mono font-bold text-slate-950">
                        {dateDisplay}
                      </span>
                    </div>
                    <div className="mt-1 text-xs font-bold text-slate-700 flex items-center justify-between gap-3">
                      <span>ادائیگی کا طریقہ:</span>
                      <span className="font-bold text-slate-950">{paymentModeUrdu}</span>
                    </div>
                  </div>
                </div>

                {/* Customer Information Box in Urdu */}
                <div className="grid grid-cols-2 gap-4 mb-4 p-3.5 rounded-lg bg-slate-50 border border-slate-300 text-sm">
                  <div className="space-y-1.5">
                    <div className="flex items-baseline gap-2">
                      <span className="font-bold text-slate-600 min-w-[90px]">گاہک کا نام:</span>
                      <span className="text-base font-black text-slate-950">
                        {customerNameDisplay}
                      </span>
                    </div>
                    <div className="flex items-baseline gap-2">
                      <span className="font-bold text-slate-600 min-w-[90px]">گاہک کا پتہ:</span>
                      <span className="font-semibold text-slate-900">{customerAddressDisplay}</span>
                    </div>
                    <div className="flex items-baseline gap-2">
                      <span className="font-bold text-slate-600 min-w-[90px]">موبائل نمبر:</span>
                      <span dir="ltr" className="font-mono font-bold text-slate-900">
                        {customerMobileDisplay}
                      </span>
                    </div>
                  </div>

                  <div className="space-y-1.5 border-r border-slate-300 pr-4">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="font-bold text-slate-600">انوائس نمبر:</span>
                      <span dir="ltr" className="font-mono font-black text-slate-950">
                        {docRecord.invoice_number}
                      </span>
                    </div>
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="font-bold text-slate-600">تاریخ:</span>
                      <span dir="ltr" className="font-mono font-bold text-slate-950">
                        {dateDisplay}
                      </span>
                    </div>
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="font-bold text-slate-600">ادائیگی کا طریقہ:</span>
                      <span className="font-bold text-slate-950">{paymentModeUrdu}</span>
                    </div>
                  </div>
                </div>

                {/* Medicine Line Items Table (Complete RTL Urdu Headings) */}
                <table className="w-full border-collapse border border-slate-400 mb-5 tabular-nums text-sm">
                  <thead>
                    <tr className="bg-slate-900 text-white text-xs font-bold">
                      <th className="py-2.5 px-2 text-center border border-slate-700 w-9">#</th>
                      <th className="py-2.5 px-2 text-right border border-slate-700">آئٹم کوڈ</th>
                      <th className="py-2.5 px-2.5 text-right border border-slate-700">
                        ادویات کے نام
                      </th>
                      <th className="py-2.5 px-2 text-center border border-slate-700">پیکنگ</th>
                      <th className="py-2.5 px-2 text-center border border-slate-700">تعداد</th>
                      <th className="py-2.5 px-2 text-left border border-slate-700">
                        فی یونٹ قیمت
                      </th>
                      <th className="py-2.5 px-2 text-left border border-slate-700">رعایت</th>
                      <th className="py-2.5 px-2 text-left border border-slate-700">ٹیکس</th>
                      <th className="py-2.5 px-2.5 text-left border border-slate-700">
                        مجموعی رقم
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-300">
                    {items.map((line, idx) => {
                      const packQty = Number(line.quantity ?? 0);
                      const looseQty = Number(line.loose_quantity ?? 0);
                      const bonusQty = Number(line.bonus_quantity ?? 0);
                      const unitPrice =
                        packQty === 0 && looseQty > 0 && Number(line.loose_rate || 0) > 0
                          ? Number(line.loose_rate)
                          : Number(line.unit_price || 0);
                      const discAmt = Number(line.discount_amount ?? 0);
                      const taxAmt = Number(line.tax_amount ?? 0);
                      const lineTotal = Number(line.line_total ?? 0);
                      const urduItemName = resolveDatabaseUrduItemName(line);

                      const qtyDisplay =
                        packQty > 0 && looseQty > 0
                          ? `${packQty} پیک + ${looseQty} کھلے`
                          : packQty > 0
                          ? `${packQty}`
                          : looseQty > 0
                          ? `${looseQty} (کھلے)`
                          : '0';

                      return (
                        <tr key={line.id || idx} className="text-[13.5px] leading-relaxed">
                          <td className="py-2 px-2 border border-slate-300 text-center font-mono font-bold text-slate-700">
                            {idx + 1}
                          </td>
                          <td
                            dir="ltr"
                            className="py-2 px-2 border border-slate-300 text-right font-mono font-bold text-slate-900 whitespace-nowrap"
                          >
                            {line.item_code || '-'}
                          </td>
                          <td className="py-2 px-2.5 border border-slate-300 text-right break-words">
                            <div className="font-bold text-[15px] text-slate-950 leading-relaxed">
                              {urduItemName}
                            </div>
                            {line.remarks && (
                              <div className="text-xs text-slate-600 mt-0.5">{line.remarks}</div>
                            )}
                          </td>
                          <td
                            dir="ltr"
                            className="py-2 px-2 border border-slate-300 text-center font-mono text-xs font-semibold text-slate-800"
                          >
                            {line.packing || '-'}
                          </td>
                          <td className="py-2 px-2 border border-slate-300 text-center font-mono font-black text-slate-950">
                            <div>{qtyDisplay}</div>
                            {bonusQty > 0 && (
                              <div className="text-[11px] text-emerald-800 font-bold">
                                +{bonusQty} بونس
                              </div>
                            )}
                          </td>
                          <td
                            dir="ltr"
                            className="py-2 px-2 border border-slate-300 text-left font-mono font-semibold text-slate-900"
                          >
                            {fmtMoney(unitPrice)}
                          </td>
                          <td
                            dir="ltr"
                            className="py-2 px-2 border border-slate-300 text-left font-mono text-slate-800"
                          >
                            {discAmt > 0 ? fmtMoney(discAmt) : '0.00'}
                          </td>
                          <td
                            dir="ltr"
                            className="py-2 px-2 border border-slate-300 text-left font-mono text-slate-800"
                          >
                            {taxAmt > 0 ? fmtMoney(taxAmt) : '0.00'}
                          </td>
                          <td
                            dir="ltr"
                            className="py-2 px-2.5 border border-slate-300 text-left font-mono font-black text-slate-950"
                          >
                            {fmtMoney(lineTotal)}
                          </td>
                        </tr>
                      );
                    })}
                    {items.length === 0 && (
                      <tr>
                        <td
                          colSpan={9}
                          className="py-6 px-3 text-center text-sm font-bold text-amber-800 bg-amber-50/60 border border-slate-300"
                        >
                          اس انوائس میں کوئی دوا درج نہیں ہے۔
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>

                {/* Totals, Balances, Remarks, Signatures & Footer in Urdu (RTL) */}
                <div className="grid grid-cols-12 gap-6 items-start ams-avoid-break">
                  {/* Right side in RTL: Totals & Balances Box */}
                  <div className="col-span-5 bg-slate-50 rounded-lg border-2 border-slate-900 p-4 space-y-2 text-sm tabular-nums">
                    <div className="flex items-center justify-between">
                      <span className="font-bold text-slate-700">مجموعی رقم:</span>
                      <span dir="ltr" className="font-mono font-bold text-slate-950">
                        Rs. {fmtMoney(savedGross)}
                      </span>
                    </div>

                    <div className="flex items-center justify-between">
                      <span className="font-bold text-slate-700">رعایت:</span>
                      <span dir="ltr" className="font-mono font-semibold text-rose-700">
                        - Rs. {fmtMoney(savedTotalDisc)}
                      </span>
                    </div>

                    <div className="flex items-center justify-between">
                      <span className="font-bold text-slate-700">ٹیکس:</span>
                      <span dir="ltr" className="font-mono font-semibold text-slate-900">
                        + Rs. {fmtMoney(savedTotalTax)}
                      </span>
                    </div>

                    <div className="flex items-center justify-between border-t-2 border-slate-900 pt-2 text-base font-black text-slate-950">
                      <span>موجودہ بل:</span>
                      <span dir="ltr" className="font-mono">
                        Rs. {fmtMoney(savedNetTotal)}
                      </span>
                    </div>

                    <div className="flex items-center justify-between border-t border-slate-300 pt-1.5">
                      <span className="font-bold text-slate-700">سابقہ بقایا:</span>
                      <span dir="ltr" className="font-mono font-bold text-slate-900">
                        Rs. {fmtMoney(savedPrevBalance)}
                      </span>
                    </div>

                    <div className="flex items-center justify-between border-t border-slate-300 pt-1.5 text-base font-black text-emerald-950">
                      <span>کل واجب الادا رقم:</span>
                      <span dir="ltr" className="font-mono">
                        Rs. {fmtMoney(savedTotalReceivable)}
                      </span>
                    </div>

                    <div className="flex items-center justify-between border-t border-slate-300 pt-1.5 text-emerald-800 font-bold">
                      <span>وصول شدہ رقم ({paymentModeUrdu}):</span>
                      <span dir="ltr" className="font-mono font-black">
                        Rs. {fmtMoney(savedPaidAmount)}
                      </span>
                    </div>

                    <div className="flex items-center justify-between border-t-2 border-slate-900 pt-2 text-lg font-black text-slate-950">
                      <span>باقی رقم:</span>
                      <span dir="ltr" className="font-mono">
                        Rs. {fmtMoney(savedRemainingBalance)}
                      </span>
                    </div>
                  </div>

                  {/* Left side in RTL: Remarks, Policy Messages & Signature */}
                  <div className="col-span-7 space-y-3">
                    <div className="p-3 rounded-lg bg-slate-50 border border-slate-300 text-sm">
                      <span className="font-bold text-slate-800">ریمارکس: </span>
                      <span className="text-slate-900 font-semibold">
                        {remarksDisplay || '—'}
                      </span>
                    </div>

                    <div className="p-3.5 rounded-lg border border-slate-300 text-xs text-slate-800 space-y-2 leading-loose">
                      <div className="font-bold text-slate-950 text-sm">
                        شکریہ اور دیگر ضروری پیغامات:
                      </div>
                      <p className="font-semibold text-slate-800">
                        1. فروخت شدہ ادویات اصل بل کے ہمراہ 3 دن کے اندر واپس یا تبدیل ہو سکتی ہیں۔
                      </p>
                      <p className="font-semibold text-slate-800">
                        2. کھلی گولیاں، سیرپ اور فریج (Cold-Chain) والی ادویات واپس یا تبدیل نہیں ہوں گی۔
                      </p>
                      <div className="pt-1 text-emerald-900 font-black text-sm">
                        تشریف آوری کا شکریہ — اللہ تعالیٰ آپ کو صحتِ کاملہ عطا فرمائے!
                      </div>
                    </div>

                    <div className="pt-10 grid grid-cols-2 gap-8 text-center">
                      <div className="border-t-2 border-slate-500 pt-1.5 text-xs font-bold text-slate-800">
                        گاہک کے دستخط
                      </div>
                      <div className="border-t-2 border-slate-900 pt-1.5 text-xs font-black text-slate-950">
                        دستخط (مجاز فارماسسٹ / سٹور انچارج)
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            ) : (
              /* =========================================================
                 2. 80mm THERMAL COMPLETE URDU RTL SALES INVOICE LAYOUT
                 ========================================================= */
              <div
                ref={printAreaRef}
                dir="rtl"
                lang="ur"
                style={{
                  width: '80mm',
                  maxWidth: '80mm',
                  height: 'auto',
                  minHeight: 0,
                  fontFamily: URDU_FONT_STACK,
                  direction: 'rtl',
                  textAlign: 'right',
                }}
                className="thermal-receipt thermal-80mm w-[80mm] max-w-[80mm] bg-white border border-slate-400 shadow-[0_12px_32px_rgba(0,0,0,0.45)] px-[2.5mm] py-[3mm] text-black text-[12px] leading-relaxed self-start h-auto min-h-0 relative print:border-0 print:shadow-none print:p-0 print:m-0"
              >
                {isCancelled && (
                  <div className="mb-1.5 py-1 px-2 border-2 border-black text-center font-black text-black">
                    *** منسوخ شدہ بل ***
                  </div>
                )}

                {/* 1. Centered Store Header in Urdu */}
                <div className="text-center pb-2 border-b-2 border-black">
                  {logoDataUrl && (
                    <img
                      src={logoDataUrl}
                      alt={storeNameUrdu}
                      className="w-12 h-12 object-contain mx-auto mb-1"
                    />
                  )}
                  <div className="font-black text-black text-[18px] leading-normal">
                    {storeNameUrdu}
                  </div>
                  <div className="font-bold text-black text-[11.5px] leading-snug mt-0.5">
                    {storeAddressUrdu}
                  </div>
                  {storePhone && (
                    <div className="font-bold text-black text-[11px] mt-0.5">
                      <span>فون: </span>
                      <span dir="ltr" className="font-mono">
                        {storePhone}
                      </span>
                    </div>
                  )}
                  <div className="mt-1 inline-block px-2.5 py-0.5 border border-black font-black text-[11.5px]">
                    اردو سیلز بل
                  </div>
                </div>

                {/* 2. Customer & Invoice Metadata Box in Urdu */}
                <table className="w-full border-collapse border border-black text-black text-[11.5px] mt-1.5">
                  <tbody>
                    <tr>
                      <td className="border border-black px-1.5 py-1 font-bold whitespace-nowrap w-[34%]">
                        انوائس نمبر
                      </td>
                      <td
                        dir="ltr"
                        className="border border-black px-1.5 py-1 font-black font-mono text-right text-[12px]"
                      >
                        {docRecord.invoice_number}
                      </td>
                    </tr>
                    <tr>
                      <td className="border border-black px-1.5 py-1 font-bold whitespace-nowrap">
                        تاریخ
                      </td>
                      <td
                        dir="ltr"
                        className="border border-black px-1.5 py-1 font-bold font-mono text-right"
                      >
                        {dateDisplay}
                      </td>
                    </tr>
                    <tr>
                      <td className="border border-black px-1.5 py-1 font-bold whitespace-nowrap">
                        گاہک کا نام
                      </td>
                      <td className="border border-black px-1.5 py-1 font-black break-words">
                        {customerNameDisplay}
                      </td>
                    </tr>
                    <tr>
                      <td className="border border-black px-1.5 py-1 font-bold whitespace-nowrap">
                        گاہک کا پتہ
                      </td>
                      <td className="border border-black px-1.5 py-1 font-semibold break-words">
                        {customerAddressDisplay}
                      </td>
                    </tr>
                    <tr>
                      <td className="border border-black px-1.5 py-1 font-bold whitespace-nowrap">
                        موبائل نمبر
                      </td>
                      <td
                        dir="ltr"
                        className="border border-black px-1.5 py-1 font-bold font-mono text-right"
                      >
                        {customerMobileDisplay}
                      </td>
                    </tr>
                    <tr>
                      <td className="border border-black px-1.5 py-1 font-bold whitespace-nowrap">
                        ادائیگی کا طریقہ
                      </td>
                      <td className="border border-black px-1.5 py-1 font-bold">
                        {paymentModeUrdu}
                      </td>
                    </tr>
                  </tbody>
                </table>

                {/* 3. Line Items Table in Urdu */}
                <table className="w-full border-collapse border border-black border-t-0 text-black text-[11px]">
                  <thead>
                    <tr className="font-black bg-white">
                      <th className="border border-black px-1 py-1 text-right">
                        آئٹم کوڈ / ادویات کے نام / پیکنگ
                      </th>
                      <th className="border border-black px-1 py-1 text-center whitespace-nowrap">
                        تعداد
                      </th>
                      <th className="border border-black px-1 py-1 text-center whitespace-nowrap">
                        فی یونٹ قیمت
                      </th>
                      <th className="border border-black px-1 py-1 text-center whitespace-nowrap">
                        رعایت/ٹیکس
                      </th>
                      <th className="border border-black px-1 py-1 text-left whitespace-nowrap">
                        مجموعی رقم
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((line, idx) => {
                      const packQty = Number(line.quantity ?? 0);
                      const looseQty = Number(line.loose_quantity ?? 0);
                      const bonusQty = Number(line.bonus_quantity ?? 0);
                      const rateVal =
                        packQty === 0 && looseQty > 0 && Number(line.loose_rate || 0) > 0
                          ? Number(line.loose_rate)
                          : Number(line.unit_price || 0);
                      const discAmt = Number(line.discount_amount ?? 0);
                      const taxAmt = Number(line.tax_amount ?? 0);
                      const lineTotalVal = Number(line.line_total || 0);
                      const urduItemName = resolveDatabaseUrduItemName(line);

                      const displayQty =
                        packQty > 0 && looseQty > 0
                          ? `${packQty}+${looseQty}`
                          : packQty > 0
                          ? String(packQty)
                          : looseQty > 0
                          ? `${looseQty}`
                          : '0';

                      return (
                        <tr key={line.id || idx} className="align-middle">
                          <td className="border border-black px-1 py-1 break-words">
                            <div className="font-bold text-black text-[12px] leading-relaxed">
                              {urduItemName}
                            </div>
                            <div className="text-[10px] font-mono text-black flex flex-wrap items-center gap-1">
                              <span>کوڈ: {line.item_code || '-'}</span>
                              {line.packing ? <span>| پیکنگ: {line.packing}</span> : null}
                              {bonusQty > 0 ? <span>| بونس: +{bonusQty}</span> : null}
                            </div>
                          </td>
                          <td
                            dir="ltr"
                            className="border border-black px-1 py-1 text-center font-mono font-black whitespace-nowrap"
                          >
                            {displayQty}
                          </td>
                          <td
                            dir="ltr"
                            className="border border-black px-1 py-1 text-center font-mono font-bold whitespace-nowrap"
                          >
                            {rateVal % 1 === 0 ? rateVal.toFixed(0) : rateVal.toFixed(1)}
                          </td>
                          <td
                            dir="ltr"
                            className="border border-black px-1 py-1 text-center font-mono text-[10px] whitespace-nowrap"
                          >
                            {discAmt > 0 ? `-${discAmt.toFixed(0)}` : '0'}
                            {taxAmt > 0 ? ` / +${taxAmt.toFixed(0)}` : ''}
                          </td>
                          <td
                            dir="ltr"
                            className="border border-black px-1 py-1 text-left font-mono font-black whitespace-nowrap"
                          >
                            {lineTotalVal.toFixed(1)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>

                {/* 4. Financial Totals & Balances Box in Urdu */}
                <div className="border border-black border-t-0 text-black text-[11.5px]">
                  <div className="flex items-baseline justify-between px-2 py-0.5">
                    <span className="font-bold">مجموعی رقم:</span>
                    <span dir="ltr" className="font-mono font-bold">
                      {fmtMoney(savedGross)}
                    </span>
                  </div>
                  <div className="flex items-baseline justify-between px-2 py-0.5">
                    <span className="font-bold">رعایت:</span>
                    <span dir="ltr" className="font-mono font-bold">
                      - {fmtMoney(savedTotalDisc)}
                    </span>
                  </div>
                  <div className="flex items-baseline justify-between px-2 py-0.5">
                    <span className="font-bold">ٹیکس:</span>
                    <span dir="ltr" className="font-mono font-bold">
                      + {fmtMoney(savedTotalTax)}
                    </span>
                  </div>

                  <div className="flex items-baseline justify-between px-2 py-1 border-t-2 border-black font-black text-[13.5px]">
                    <span>موجودہ بل:</span>
                    <span dir="ltr" className="font-mono">
                      {fmtMoney(savedNetTotal)}
                    </span>
                  </div>

                  <div className="flex items-baseline justify-between px-2 py-0.5 border-t border-black">
                    <span className="font-bold">سابقہ بقایا:</span>
                    <span dir="ltr" className="font-mono font-bold">
                      {fmtMoney(savedPrevBalance)}
                    </span>
                  </div>

                  <div className="flex items-baseline justify-between px-2 py-1 border-t border-black font-black text-[13px]">
                    <span>کل واجب الادا رقم:</span>
                    <span dir="ltr" className="font-mono">
                      {fmtMoney(savedTotalReceivable)}
                    </span>
                  </div>

                  <div className="flex items-baseline justify-between px-2 py-0.5 border-t border-black">
                    <span className="font-bold">وصول شدہ رقم:</span>
                    <span dir="ltr" className="font-mono font-bold">
                      {fmtMoney(savedPaidAmount)}
                    </span>
                  </div>

                  <div className="flex items-baseline justify-between px-2 py-1 border-t-2 border-black font-black text-[14px]">
                    <span>باقی رقم:</span>
                    <span dir="ltr" className="font-mono">
                      {fmtMoney(savedRemainingBalance)}
                    </span>
                  </div>
                </div>

                {/* 5. Remarks, Signature & Urdu Footer */}
                <div className="mt-2 text-black space-y-1.5 text-[11px]">
                  {remarksDisplay && (
                    <div className="border border-black px-2 py-1">
                      <span className="font-bold">ریمارکس: </span>
                      <span>{remarksDisplay}</span>
                    </div>
                  )}

                  <div className="pt-4 pb-1 text-center">
                    <div className="border-t border-black w-3/4 mx-auto pt-1 font-bold">
                      دستخط
                    </div>
                  </div>

                  <div className="border border-black p-1.5 text-center font-bold leading-relaxed space-y-0.5">
                    <div className="font-black text-[12px]">
                      شکریہ اور دیگر ضروری پیغامات
                    </div>
                    <p>
                      فروخت شدہ ادویات بل کے ہمراہ 3 دن کے اندر واپس یا تبدیل ہو سکتی ہیں۔ کھلی اور فریج والی ادویات واپس نہیں ہوں گی۔
                    </p>
                    <p className="font-black">
                      تشریف آوری کا شکریہ — اللہ آپ کو صحت دے!
                    </p>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
