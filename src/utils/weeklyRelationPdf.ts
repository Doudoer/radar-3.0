import { PDFDocument, PDFFont, PDFPage, RGB, StandardFonts, rgb } from 'pdf-lib';
import { Order } from '../types';
import { OfficeEmployee, RecurringExpense } from '../components/WeeklyRelationView';
import type { PayrollMode, PayrollSettlementBreakdown } from './payroll';

// ============================================================================
// TYPES
// ============================================================================

export interface OfficeEmployeePdfItem extends OfficeEmployee {
  totalPayout?: number;
  payableCommissions?: number;
  commissionTotal?: number;
  salesCount?: number;
  payableSalesCount?: number;
}

export interface OfficialDeliveriesPdfData {
  orders: Order[];
  commissionPercentage: number;
  commissionAmount: number;
  commissionNote?: string;
  employees: OfficeEmployeePdfItem[];
  recurringExpenses: RecurringExpense[];
  adHocExpenses?: Array<{ description: string; amount: number }>;
  totalPayout: number;
  subtotalDeliveries: number;
  weekLabel?: string;
}

export interface WeeklySalesPdfData {
  orders: Order[];
  totalSales: number;
  weekLabel?: string;
}

export interface WeeklyDeliveriesDetailPdfData {
  orders: Order[];
  totalCollected: number;
  weekLabel?: string;
}

export interface WeeklyPayrollPdfItem {
  name: string;
  role?: string;
  weeklySalary: number;
  payableSalesCount?: number;
  payableDeliveryCount?: number;
  payableCommissions?: number;
  totalPayout: number;
  isAdvisor?: boolean;
  settlement?: PayrollSettlementBreakdown;
  supervisorPaidDeliveryCommissions?: number;
}

export interface WeeklyPayrollAdvisorSaleItem {
  code: string;
  customerName: string;
  vehicleSpecs: string;
  partName: string;
  advisorName: string;
  amount?: number;
  commission?: number;
}

export interface WeeklyPayrollDeliveredItem {
  code?: string;
  customerName: string;
  vehicleYear?: number | string;
  vehicleMake?: string;
  vehicleModel?: string;
  partName: string;
  specs?: string;
  price: number;
  isYard?: boolean;
}

export interface WeeklyPayrollPdfData {
  employees: WeeklyPayrollPdfItem[];
  totalBaseSalaries: number;
  totalCommissions: number;
  totalPayroll: number;
  weekLabel?: string;
  periodLabel?: string;
  payrollMode?: PayrollMode;
  recurringExpenses?: RecurringExpense[];
  managerCommission?: number;
  totalGrandBill?: number;
  advisorSalesOrders?: WeeklyPayrollAdvisorSaleItem[];
  deliveredOrders?: WeeklyPayrollDeliveredItem[];
  adHocExpenses?: Array<{ description: string; amount: number }>;
  totalSupervisorPaidDeliveries?: number;
  totals?: {
    automaticPenalties?: number;
    manualFaults?: number;
    adjustmentsNet?: number;
    previousCarryover?: number;
    appliedDeductions?: number;
    netCommissions?: number;
  };
}

export interface GeneralRelationPdfData {
  income: number;
  operationalCosts: number;
  netBalance: number;
  commission: number;
  expenses: Array<{
    date: string;
    category: string;
    description: string;
    method: string;
    amount: number;
  }>;
  weekLabel?: string;
}

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

const cleanPdfText = (val: string | null | undefined, maxLen = 80): string => {
  if (!val) return '—';
  return String(val)
    .replace(/[–—]/g, '-')
    .replace(/[""]/g, '"')
    .replace(/['']/g, "'")
    .replace(/[^\x20-\x7EÀ-ÿ]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
};

const formatMoney = (amount: number): string => {
  return `$ ${Number(amount || 0).toFixed(2)}`;
};

/**
 * Truncates text so it fits within maxWidth
 */
const fitText = (
  text: string,
  font: PDFFont,
  size: number,
  maxWidth: number
): string => {
  const cleaned = cleanPdfText(text);
  if (font.widthOfTextAtSize(cleaned, size) <= maxWidth) {
    return cleaned;
  }
  let current = cleaned;
  while (current.length > 0 && font.widthOfTextAtSize(`${current}...`, size) > maxWidth) {
    current = current.slice(0, -1);
  }
  return current ? `${current}...` : '—';
};

// ============================================================================
// 1. GENERATE OFFICIAL DELIVERIES PDF (FORMATO OFICIAL ENTREGAS)
// ============================================================================

export const generateOfficialDeliveriesPdf = async (
  data: OfficialDeliveriesPdfData
): Promise<Uint8Array> => {
  const pdf = await PDFDocument.create();
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);

  const pageWidth = 612; // US Letter portrait
  const pageHeight = 792;
  const margin = 36;
  const contentWidth = pageWidth - margin * 2; // 540 pt

  // Colors
  const darkNavy = rgb(0.06, 0.09, 0.16); // #0f172a
  const tableHeaderBg = rgb(0.01, 0.52, 0.78); // #0284c7
  const borderGray = rgb(0.80, 0.84, 0.90);
  const zebraBg = rgb(0.97, 0.98, 1.0);
  const subtotalBg = rgb(0.94, 0.96, 0.99);
  const textMuted = rgb(0.35, 0.40, 0.50);
  const textDark = rgb(0.05, 0.08, 0.15);

  // Columns: Total 540
  const cols = [
    { header: 'CLIENTE', width: 110, align: 'left' as const },
    { header: 'AÑO', width: 38, align: 'left' as const },
    { header: 'MARCA', width: 62, align: 'left' as const },
    { header: 'MODELO', width: 75, align: 'left' as const },
    { header: 'TIPO PIEZA', width: 85, align: 'left' as const },
    { header: 'SPECS', width: 100, align: 'left' as const },
    { header: 'PRECIO', width: 70, align: 'right' as const },
  ];

  let page = pdf.addPage([pageWidth, pageHeight]);
  let y = pageHeight - margin;

  const drawHeader = (isFirstPage = true) => {
    if (isFirstPage) {
      // Document Title
      const title = 'Entregas de esta semana';
      const titleSize = 18;
      const titleWidth = bold.widthOfTextAtSize(title, titleSize);
      page.drawText(title, {
        x: (pageWidth - titleWidth) / 2,
        y: y - 10,
        size: titleSize,
        font: bold,
        color: darkNavy,
      });

      if (data.weekLabel) {
        const sub = cleanPdfText(data.weekLabel);
        const subSize = 8.5;
        const subWidth = regular.widthOfTextAtSize(sub, subSize);
        page.drawText(sub, {
          x: (pageWidth - subWidth) / 2,
          y: y - 24,
          size: subSize,
          font: regular,
          color: textMuted,
        });
        y -= 38;
      } else {
        y -= 30;
      }
    } else {
      y -= 10;
    }

    // Table Header Bar
    const headerHeight = 22;
    page.drawRectangle({
      x: margin,
      y: y - headerHeight,
      width: contentWidth,
      height: headerHeight,
      color: tableHeaderBg,
    });

    let currentX = margin;
    cols.forEach((col) => {
      const text = col.header;
      const size = 7.5;
      const textWidth = bold.widthOfTextAtSize(text, size);
      const textX = col.align === 'right'
        ? currentX + col.width - textWidth - 6
        : currentX + 6;

      page.drawText(text, {
        x: textX,
        y: y - 14.5,
        size,
        font: bold,
        color: rgb(1, 1, 1),
      });

      currentX += col.width;
    });

    y -= headerHeight;
  };

  drawHeader(true);

  const rowHeight = 20;

  if (data.orders.length === 0) {
    const emptyHeight = 35;
    page.drawRectangle({
      x: margin,
      y: y - emptyHeight,
      width: contentWidth,
      height: emptyHeight,
      color: rgb(1, 1, 1),
      borderColor: borderGray,
      borderWidth: 0.5,
    });
    const emptyMsg = 'No se registran entregas en esta semana.';
    const emptyWidth = regular.widthOfTextAtSize(emptyMsg, 9);
    page.drawText(emptyMsg, {
      x: (pageWidth - emptyWidth) / 2,
      y: y - 21,
      size: 9,
      font: regular,
      color: textMuted,
    });
    y -= emptyHeight;
  } else {
    data.orders.forEach((order, index) => {
      // Check for page overflow
      if (y - rowHeight < margin + 140) {
        page = pdf.addPage([pageWidth, pageHeight]);
        y = pageHeight - margin;
        drawHeader(false);
      }

      const rowBg = index % 2 === 1 ? zebraBg : rgb(1, 1, 1);
      page.drawRectangle({
        x: margin,
        y: y - rowHeight,
        width: contentWidth,
        height: rowHeight,
        color: rowBg,
        borderColor: borderGray,
        borderWidth: 0.5,
      });

      const price = order.financials?.total || order.financials?.partPrice || 0;
      const specs = order.productSpecs || `${order.vehicle.trim || ''} ${order.vehicle.transmission || ''}`.trim() || '—';
      const isYard = Boolean(order.isYardSale || order.advisorRole === 'vendedor_yarda');
      const customerDisplayName = isYard ? `${order.customer.name} (Yarda)` : order.customer.name;

      const cellValues = [
        { text: fitText(customerDisplayName, bold, 7.5, cols[0].width - 12), font: bold, size: 7.5 },
        { text: fitText(String(order.vehicle.year || '—'), regular, 7.5, cols[1].width - 12), font: regular, size: 7.5 },
        { text: fitText(order.vehicle.make, regular, 7.5, cols[2].width - 12), font: regular, size: 7.5 },
        { text: fitText(order.vehicle.model, regular, 7.5, cols[3].width - 12), font: regular, size: 7.5 },
        { text: fitText(order.mainPart, bold, 7.5, cols[4].width - 12), font: bold, size: 7.5 },
        { text: fitText(specs, regular, 7, cols[5].width - 12), font: regular, size: 7 },
        { text: formatMoney(price), font: bold, size: 8 },
      ];

      let cellX = margin;
      cellValues.forEach((cell, colIdx) => {
        const col = cols[colIdx];
        const textWidth = cell.font.widthOfTextAtSize(cell.text, cell.size);
        const textX = col.align === 'right'
          ? cellX + col.width - textWidth - 6
          : cellX + 6;

        page.drawText(cell.text, {
          x: textX,
          y: y - 13.5,
          size: cell.size,
          font: cell.font,
          color: textDark,
        });

        cellX += col.width;
      });

      y -= rowHeight;
    });
  }

  // Subtotal Row
  const subtotalHeight = 22;
  page.drawRectangle({
    x: margin,
    y: y - subtotalHeight,
    width: contentWidth,
    height: subtotalHeight,
    color: subtotalBg,
    borderColor: darkNavy,
    borderWidth: 1,
  });

  const subtotalVal = formatMoney(data.subtotalDeliveries);
  const subtotalValWidth = bold.widthOfTextAtSize(subtotalVal, 9);

  page.drawText(subtotalVal, {
    x: margin + contentWidth - subtotalValWidth - 6,
    y: y - 15,
    size: 9,
    font: bold,
    color: darkNavy,
  });

  y -= subtotalHeight + 16;

  // Check room for Financial Breakdown box (needs ~120pt)
  const adHocCount = data.adHocExpenses?.length || 0;
  const breakdownRowsCount = 1 + data.employees.length + data.recurringExpenses.length + adHocCount + 1;
  const breakdownBoxHeight = breakdownRowsCount * 14 + 20;

  if (y - breakdownBoxHeight < margin) {
    page = pdf.addPage([pageWidth, pageHeight]);
    y = pageHeight - margin - 20;
  }

  // Right-aligned Financial Breakdown
  const boxWidth = 220;
  const boxX = margin + contentWidth - boxWidth;
  let lineY = y;

  // 1. Commission 2%
  page.drawText(`Comision (${data.commissionPercentage || 2}%)`, {
    x: boxX,
    y: lineY,
    size: 8.5,
    font: regular,
    color: textDark,
  });
  const commVal = formatMoney(data.commissionAmount);
  const commValWidth = bold.widthOfTextAtSize(commVal, 8.5);
  page.drawText(commVal, {
    x: boxX + boxWidth - commValWidth,
    y: lineY,
    size: 8.5,
    font: bold,
    color: textDark,
  });
  lineY -= 14;

  if (data.commissionNote) {
    page.drawText(cleanPdfText(data.commissionNote, 45), {
      x: boxX,
      y: lineY,
      size: 6.5,
      font: regular,
      color: textMuted,
    });
    lineY -= 10;
  }

  // 2. Employees (Sorted from highest to lowest salary/payout)
  const sortedEmployees = [...data.employees].sort((a, b) => (b.totalPayout ?? b.weeklySalary) - (a.totalPayout ?? a.weeklySalary));
  sortedEmployees.forEach((emp) => {
    const commVal = emp.payableCommissions ?? emp.commissionTotal ?? 0;
    const hasCommissions = commVal > 0;
    const label = hasCommissions
      ? `${emp.name} (Base $${emp.weeklySalary.toFixed(0)} + Com. $${commVal.toFixed(0)})`
      : emp.name;
    page.drawText(cleanPdfText(label, 36), {
      x: boxX,
      y: lineY,
      size: 8.5,
      font: regular,
      color: textDark,
    });
    const salaryVal = formatMoney(emp.totalPayout ?? emp.weeklySalary);
    const salaryValWidth = bold.widthOfTextAtSize(salaryVal, 8.5);
    page.drawText(salaryVal, {
      x: boxX + boxWidth - salaryValWidth,
      y: lineY,
      size: 8.5,
      font: bold,
      color: textDark,
    });
    lineY -= 14;
  });

  // 3. Recurring Expenses (e.g. Alquiler)
  data.recurringExpenses.forEach((rec) => {
    page.drawText(cleanPdfText(rec.name, 25), {
      x: boxX,
      y: lineY,
      size: 8.5,
      font: regular,
      color: textDark,
    });
    const expVal = formatMoney(rec.amount);
    const expValWidth = bold.widthOfTextAtSize(expVal, 8.5);
    page.drawText(expVal, {
      x: boxX + boxWidth - expValWidth,
      y: lineY,
      size: 8.5,
      font: bold,
      color: textDark,
    });
    lineY -= 14;
  });

  // 4. Ad-Hoc / Imprevistos Expenses for this week (e.g. Servicio de Aires Acondicionados)
  if (data.adHocExpenses && data.adHocExpenses.length > 0) {
    data.adHocExpenses.forEach((adHoc) => {
      page.drawText(cleanPdfText(adHoc.description, 25), {
        x: boxX,
        y: lineY,
        size: 8.5,
        font: regular,
        color: textDark,
      });
      const adHocVal = formatMoney(adHoc.amount);
      const adHocValWidth = bold.widthOfTextAtSize(adHocVal, 8.5);
      page.drawText(adHocVal, {
        x: boxX + boxWidth - adHocValWidth,
        y: lineY,
        size: 8.5,
        font: bold,
        color: textDark,
      });
      lineY -= 14;
    });
  }

  // Divider Line
  lineY += 2;
  page.drawLine({
    start: { x: boxX, y: lineY },
    end: { x: boxX + boxWidth, y: lineY },
    thickness: 1.5,
    color: darkNavy,
  });
  lineY -= 14;

  // TOTAL A PAGAR
  const totalLabel = 'TOTAL A PAGAR';
  page.drawText(totalLabel, {
    x: boxX,
    y: lineY,
    size: 10.5,
    font: bold,
    color: darkNavy,
  });
  const totalVal = formatMoney(data.totalPayout);
  const totalValWidth = bold.widthOfTextAtSize(totalVal, 11);
  page.drawText(totalVal, {
    x: boxX + boxWidth - totalValWidth,
    y: lineY,
    size: 11,
    font: bold,
    color: darkNavy,
  });

  return pdf.save();
};

// ============================================================================
// 2. GENERATE WEEKLY SALES PDF (FORMATO VENTAS DE LA SEMANA)
// ============================================================================

export const generateWeeklySalesPdf = async (
  data: WeeklySalesPdfData
): Promise<Uint8Array> => {
  const pdf = await PDFDocument.create();
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);

  const pageWidth = 612;
  const pageHeight = 792;
  const margin = 36;
  const contentWidth = pageWidth - margin * 2; // 540 pt

  const darkNavy = rgb(0.06, 0.09, 0.16);
  const tableHeaderBg = rgb(0.06, 0.72, 0.50); // Emerald #10b981
  const borderGray = rgb(0.80, 0.84, 0.90);
  const zebraBg = rgb(0.96, 0.99, 0.98);
  const subtotalBg = rgb(0.93, 0.98, 0.95);
  const textMuted = rgb(0.35, 0.40, 0.50);
  const textDark = rgb(0.05, 0.08, 0.15);

  const cols = [
    { header: 'CLIENTE', width: 110, align: 'left' as const },
    { header: 'AÑO', width: 38, align: 'left' as const },
    { header: 'MARCA', width: 62, align: 'left' as const },
    { header: 'MODELO', width: 75, align: 'left' as const },
    { header: 'TIPO PIEZA', width: 85, align: 'left' as const },
    { header: 'SPECS', width: 100, align: 'left' as const },
    { header: 'MONTO', width: 70, align: 'right' as const },
  ];

  let page = pdf.addPage([pageWidth, pageHeight]);
  let y = pageHeight - margin;

  const drawHeader = (isFirstPage = true) => {
    if (isFirstPage) {
      const title = 'VENTAS DE LA SEMANA';
      const titleSize = 18;
      const titleWidth = bold.widthOfTextAtSize(title, titleSize);
      page.drawText(title, {
        x: (pageWidth - titleWidth) / 2,
        y: y - 10,
        size: titleSize,
        font: bold,
        color: darkNavy,
      });

      const sub = data.weekLabel || `Semana Actual · ${data.orders.length} ventas`;
      const subSize = 8.5;
      const subWidth = regular.widthOfTextAtSize(sub, subSize);
      page.drawText(sub, {
        x: (pageWidth - subWidth) / 2,
        y: y - 24,
        size: subSize,
        font: regular,
        color: textMuted,
      });
      y -= 38;
    } else {
      y -= 10;
    }

    const headerHeight = 22;
    page.drawRectangle({
      x: margin,
      y: y - headerHeight,
      width: contentWidth,
      height: headerHeight,
      color: tableHeaderBg,
    });

    let currentX = margin;
    cols.forEach((col) => {
      const text = col.header;
      const size = 7.5;
      const textWidth = bold.widthOfTextAtSize(text, size);
      const textX = col.align === 'right'
        ? currentX + col.width - textWidth - 6
        : currentX + 6;

      page.drawText(text, {
        x: textX,
        y: y - 14.5,
        size,
        font: bold,
        color: rgb(1, 1, 1),
      });

      currentX += col.width;
    });

    y -= headerHeight;
  };

  drawHeader(true);

  const rowHeight = 20;

  if (data.orders.length === 0) {
    const emptyHeight = 35;
    page.drawRectangle({
      x: margin,
      y: y - emptyHeight,
      width: contentWidth,
      height: emptyHeight,
      color: rgb(1, 1, 1),
      borderColor: borderGray,
      borderWidth: 0.5,
    });
    const emptyMsg = 'No se registran ventas en el rango de la semana actual.';
    const emptyWidth = regular.widthOfTextAtSize(emptyMsg, 9);
    page.drawText(emptyMsg, {
      x: (pageWidth - emptyWidth) / 2,
      y: y - 21,
      size: 9,
      font: regular,
      color: textMuted,
    });
    y -= emptyHeight;
  } else {
    data.orders.forEach((order, index) => {
      if (y - rowHeight < margin + 50) {
        page = pdf.addPage([pageWidth, pageHeight]);
        y = pageHeight - margin;
        drawHeader(false);
      }

      const rowBg = index % 2 === 1 ? zebraBg : rgb(1, 1, 1);
      page.drawRectangle({
        x: margin,
        y: y - rowHeight,
        width: contentWidth,
        height: rowHeight,
        color: rowBg,
        borderColor: borderGray,
        borderWidth: 0.5,
      });

      const amount = order.financials?.total || order.financials?.partPrice || 0;
      const specs = order.productSpecs || `${order.vehicle.trim || ''} ${order.vehicle.transmission || ''}`.trim() || '—';

      const cellValues = [
        { text: fitText(order.customer.name, bold, 7.5, cols[0].width - 12), font: bold, size: 7.5 },
        { text: fitText(String(order.vehicle.year || '—'), regular, 7.5, cols[1].width - 12), font: regular, size: 7.5 },
        { text: fitText(order.vehicle.make, regular, 7.5, cols[2].width - 12), font: regular, size: 7.5 },
        { text: fitText(order.vehicle.model, regular, 7.5, cols[3].width - 12), font: regular, size: 7.5 },
        { text: fitText(order.mainPart, bold, 7.5, cols[4].width - 12), font: bold, size: 7.5 },
        { text: fitText(specs, regular, 7, cols[5].width - 12), font: regular, size: 7 },
        { text: formatMoney(amount), font: bold, size: 8 },
      ];

      let cellX = margin;
      cellValues.forEach((cell, colIdx) => {
        const col = cols[colIdx];
        const textWidth = cell.font.widthOfTextAtSize(cell.text, cell.size);
        const textX = col.align === 'right'
          ? cellX + col.width - textWidth - 6
          : cellX + 6;

        page.drawText(cell.text, {
          x: textX,
          y: y - 13.5,
          size: cell.size,
          font: cell.font,
          color: textDark,
        });

        cellX += col.width;
      });

      y -= rowHeight;
    });
  }

  // Subtotal Row
  const subtotalHeight = 22;
  page.drawRectangle({
    x: margin,
    y: y - subtotalHeight,
    width: contentWidth,
    height: subtotalHeight,
    color: subtotalBg,
    borderColor: tableHeaderBg,
    borderWidth: 1,
  });

  const subtotalLabel = 'SUBTOTAL VENTAS:';
  page.drawText(subtotalLabel, {
    x: margin + 12,
    y: y - 15,
    size: 8.5,
    font: bold,
    color: darkNavy,
  });

  const subtotalVal = formatMoney(data.totalSales);
  const subtotalValWidth = bold.widthOfTextAtSize(subtotalVal, 9.5);
  page.drawText(subtotalVal, {
    x: margin + contentWidth - subtotalValWidth - 6,
    y: y - 15,
    size: 9.5,
    font: bold,
    color: rgb(0.04, 0.58, 0.40),
  });

  return pdf.save();
};

// ============================================================================
// 3. GENERATE GENERAL RELATION PDF (RELACIÓN GENERAL Y BALANCE)
// ============================================================================

export const generateGeneralRelationPdf = async (
  data: GeneralRelationPdfData
): Promise<Uint8Array> => {
  const pdf = await PDFDocument.create();
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);

  const pageWidth = 612;
  const pageHeight = 792;
  const margin = 36;
  const contentWidth = pageWidth - margin * 2;

  const darkNavy = rgb(0.06, 0.09, 0.16);
  const tableHeaderBg = rgb(0.92, 0.60, 0.06); // Amber #f59e0b
  const borderGray = rgb(0.80, 0.84, 0.90);
  const zebraBg = rgb(0.99, 0.98, 0.96);
  const textMuted = rgb(0.35, 0.40, 0.50);
  const textDark = rgb(0.05, 0.08, 0.15);

  let page = pdf.addPage([pageWidth, pageHeight]);
  let y = pageHeight - margin;

  // Title
  const title = 'Relación General de Entregas y Gastos';
  const titleSize = 17;
  const titleWidth = bold.widthOfTextAtSize(title, titleSize);
  page.drawText(title, {
    x: (pageWidth - titleWidth) / 2,
    y: y - 10,
    size: titleSize,
    font: bold,
    color: darkNavy,
  });

  const sub = data.weekLabel || 'Control de Balance Operativo Semanal';
  const subSize = 8.5;
  const subWidth = regular.widthOfTextAtSize(sub, subSize);
  page.drawText(sub, {
    x: (pageWidth - subWidth) / 2,
    y: y - 24,
    size: subSize,
    font: regular,
    color: textMuted,
  });
  y -= 40;

  // 3 KPI Boxes in 1 Row
  const kpiWidth = (contentWidth - 16) / 3;
  const kpiHeight = 44;

  // KPI 1: Ingresos
  page.drawRectangle({
    x: margin,
    y: y - kpiHeight,
    width: kpiWidth,
    height: kpiHeight,
    color: rgb(0.95, 0.99, 0.96),
    borderColor: rgb(0.65, 0.90, 0.75),
    borderWidth: 0.8,
  });
  page.drawText('INGRESOS POR ENTREGAS', {
    x: margin + 8,
    y: y - 14,
    size: 7,
    font: bold,
    color: rgb(0.04, 0.58, 0.40),
  });
  page.drawText(formatMoney(data.income), {
    x: margin + 8,
    y: y - 32,
    size: 13,
    font: bold,
    color: rgb(0.04, 0.58, 0.40),
  });

  // KPI 2: Gastos
  const kpi2X = margin + kpiWidth + 8;
  page.drawRectangle({
    x: kpi2X,
    y: y - kpiHeight,
    width: kpiWidth,
    height: kpiHeight,
    color: rgb(0.99, 0.95, 0.95),
    borderColor: rgb(0.95, 0.70, 0.70),
    borderWidth: 0.8,
  });
  page.drawText('GASTOS + COMISIONES', {
    x: kpi2X + 8,
    y: y - 14,
    size: 7,
    font: bold,
    color: rgb(0.85, 0.15, 0.15),
  });
  page.drawText(formatMoney(data.operationalCosts), {
    x: kpi2X + 8,
    y: y - 32,
    size: 13,
    font: bold,
    color: rgb(0.85, 0.15, 0.15),
  });

  // KPI 3: Balance
  const kpi3X = kpi2X + kpiWidth + 8;
  const isPositive = data.netBalance >= 0;
  page.drawRectangle({
    x: kpi3X,
    y: y - kpiHeight,
    width: kpiWidth,
    height: kpiHeight,
    color: isPositive ? rgb(0.95, 0.99, 0.96) : rgb(0.99, 0.95, 0.95),
    borderColor: isPositive ? rgb(0.65, 0.90, 0.75) : rgb(0.95, 0.70, 0.70),
    borderWidth: 0.8,
  });
  page.drawText('BALANCE NETO SEMANAL', {
    x: kpi3X + 8,
    y: y - 14,
    size: 7,
    font: bold,
    color: isPositive ? rgb(0.04, 0.58, 0.40) : rgb(0.85, 0.15, 0.15),
  });
  page.drawText(formatMoney(data.netBalance), {
    x: kpi3X + 8,
    y: y - 32,
    size: 13,
    font: bold,
    color: isPositive ? rgb(0.04, 0.58, 0.40) : rgb(0.85, 0.15, 0.15),
  });

  y -= kpiHeight + 16;

  // Expenses Breakdown Table
  const cols = [
    { header: 'FECHA', width: 70, align: 'left' as const },
    { header: 'CATEGORÍA', width: 120, align: 'left' as const },
    { header: 'DESCRIPCIÓN / CONCEPTO', width: 190, align: 'left' as const },
    { header: 'MÉTODO', width: 80, align: 'left' as const },
    { header: 'MONTO', width: 80, align: 'right' as const },
  ];

  const headerHeight = 22;
  page.drawRectangle({
    x: margin,
    y: y - headerHeight,
    width: contentWidth,
    height: headerHeight,
    color: tableHeaderBg,
  });

  let currentX = margin;
  cols.forEach((col) => {
    const text = col.header;
    const size = 7.5;
    const textWidth = bold.widthOfTextAtSize(text, size);
    const textX = col.align === 'right'
      ? currentX + col.width - textWidth - 6
      : currentX + 6;

    page.drawText(text, {
      x: textX,
      y: y - 14.5,
      size,
      font: bold,
      color: rgb(1, 1, 1),
    });

    currentX += col.width;
  });

  y -= headerHeight;

  const rowHeight = 20;

  data.expenses.forEach((item, index) => {
    if (y - rowHeight < margin + 40) {
      page = pdf.addPage([pageWidth, pageHeight]);
      y = pageHeight - margin - 20;
    }

    const rowBg = index % 2 === 1 ? zebraBg : rgb(1, 1, 1);
    page.drawRectangle({
      x: margin,
      y: y - rowHeight,
      width: contentWidth,
      height: rowHeight,
      color: rowBg,
      borderColor: borderGray,
      borderWidth: 0.5,
    });

    const cellValues = [
      { text: fitText(item.date, regular, 7.5, cols[0].width - 12), font: regular, size: 7.5 },
      { text: fitText(item.category, bold, 7.5, cols[1].width - 12), font: bold, size: 7.5 },
      { text: fitText(item.description, regular, 7.5, cols[2].width - 12), font: regular, size: 7.5 },
      { text: fitText(item.method, regular, 7.5, cols[3].width - 12), font: regular, size: 7.5 },
      { text: `-${formatMoney(item.amount)}`, font: bold, size: 8 },
    ];

    let cellX = margin;
    cellValues.forEach((cell, colIdx) => {
      const col = cols[colIdx];
      const textWidth = cell.font.widthOfTextAtSize(cell.text, cell.size);
      const textX = col.align === 'right'
        ? cellX + col.width - textWidth - 6
        : cellX + 6;

      page.drawText(cell.text, {
        x: textX,
        y: y - 13.5,
        size: cell.size,
        font: cell.font,
        color: colIdx === 4 ? rgb(0.85, 0.15, 0.15) : textDark,
      });

      cellX += col.width;
    });

    y -= rowHeight;
  });

  // Footer Total Egresos
  const totalHeight = 22;
  page.drawRectangle({
    x: margin,
    y: y - totalHeight,
    width: contentWidth,
    height: totalHeight,
    color: rgb(0.99, 0.95, 0.95),
    borderColor: rgb(0.85, 0.15, 0.15),
    borderWidth: 1,
  });

  page.drawText('TOTAL EGRESOS OFICINA + COMISIONES:', {
    x: margin + 12,
    y: y - 15,
    size: 8.5,
    font: bold,
    color: darkNavy,
  });

  const totalEgVal = `-${formatMoney(data.operationalCosts)}`;
  const totalEgValWidth = bold.widthOfTextAtSize(totalEgVal, 9.5);
  page.drawText(totalEgVal, {
    x: margin + contentWidth - totalEgValWidth - 6,
    y: y - 15,
    size: 9.5,
    font: bold,
    color: rgb(0.85, 0.15, 0.15),
  });

  return pdf.save();
};

// ============================================================================
// 4. GENERATE WEEKLY PAYROLL & COMMISSIONS PDF
// ============================================================================

export const generateWeeklyPayrollPdf = async (
  data: WeeklyPayrollPdfData
): Promise<Uint8Array> => {
  const pdf = await PDFDocument.create();
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);

  const pageWidth = 612;
  const pageHeight = 792;
  const margin = 36;
  const contentWidth = pageWidth - margin * 2; // 540 pt

  const darkNavy = rgb(0.06, 0.09, 0.16);
  const tableHeaderBg = rgb(0.08, 0.44, 0.82); // #1470d2
  const borderGray = rgb(0.80, 0.84, 0.90);
  const zebraBg = rgb(0.97, 0.98, 1.0);
  const subtotalBg = rgb(0.94, 0.96, 0.99);
  const textMuted = rgb(0.35, 0.40, 0.50);
  const textDark = rgb(0.05, 0.08, 0.15);
  const successGreen = rgb(0.02, 0.55, 0.35);

  const cols = [
    { header: 'EMPLEADO', width: 90, align: 'left' as const },
    { header: 'CARGO', width: 48, align: 'left' as const },
    { header: 'BASE', width: 42, align: 'right' as const },
    { header: 'VENTAS $5', width: 40, align: 'center' as const },
    { header: 'COMISION', width: 42, align: 'right' as const },
    { header: 'COM. NETAS', width: 42, align: 'right' as const },
    { header: 'AMONEST.', width: 36, align: 'right' as const },
    { header: 'FALTAS', width: 32, align: 'right' as const },
    { header: 'AJUSTES', width: 36, align: 'right' as const },
    { header: 'ARRASTRE', width: 34, align: 'right' as const },
    { header: 'APLICADO', width: 38, align: 'right' as const },
    { header: 'NETO PAGO', width: 60, align: 'right' as const },
  ];

  let page = pdf.addPage([pageWidth, pageHeight]);
  let y = pageHeight - margin;

  const drawHeader = (isFirstPage = true) => {
    if (isFirstPage) {
      const title = 'LIQUIDACIÓN SEMANAL DE NÓMINA Y COMISIONES';
      const titleSize = 15;
      const titleWidth = bold.widthOfTextAtSize(title, titleSize);
      page.drawText(title, {
        x: (pageWidth - titleWidth) / 2,
        y: y - 10,
        size: titleSize,
        font: bold,
        color: darkNavy,
      });

      const sub = data.weekLabel || 'Semana Actual · Liquidación Adelantada';
      const subSize = 8.5;
      const subWidth = regular.widthOfTextAtSize(sub, subSize);
      page.drawText(sub, {
        x: (pageWidth - subWidth) / 2,
        y: y - 23,
        size: subSize,
        font: regular,
        color: textMuted,
      });
      const modeLabel = data.payrollMode === 'official' ? 'MODO OFICIAL (CORTE CERRADO)' : 'MODO ADELANTO (PROYECCIÓN)';
      const modeLine = data.periodLabel ? `${modeLabel} · ${cleanPdfText(data.periodLabel)}` : modeLabel;
      const modeWidth = bold.widthOfTextAtSize(modeLine, 8);
      page.drawText(modeLine, {
        x: (pageWidth - modeWidth) / 2,
        y: y - 34,
        size: 8,
        font: bold,
        color: tableHeaderBg,
      });
      y -= 46;
    } else {
      y -= 10;
    }

    const headerHeight = 22;
    page.drawRectangle({
      x: margin,
      y: y - headerHeight,
      width: contentWidth,
      height: headerHeight,
      color: tableHeaderBg,
    });

    let currentX = margin;
    cols.forEach((col) => {
      const text = col.header;
      const size = 7.5;
      const textWidth = bold.widthOfTextAtSize(text, size);
      const textX = col.align === 'right'
        ? currentX + col.width - textWidth - 6
        : col.align === 'center'
        ? currentX + (col.width - textWidth) / 2
        : currentX + 6;

      page.drawText(text, {
        x: textX,
        y: y - 14.5,
        size,
        font: bold,
        color: rgb(1, 1, 1),
      });

      currentX += col.width;
    });

    y -= headerHeight;
  };

  drawHeader(true);

  const rowHeight = 20;
  const sorted = [...data.employees].sort((a, b) => b.totalPayout - a.totalPayout);

  sorted.forEach((emp, index) => {
    if (y - rowHeight < margin + 120) {
      page = pdf.addPage([pageWidth, pageHeight]);
      y = pageHeight - margin;
      drawHeader(false);
    }

    const rowBg = index % 2 === 1 ? zebraBg : rgb(1, 1, 1);
    page.drawRectangle({
      x: margin,
      y: y - rowHeight,
      width: contentWidth,
      height: rowHeight,
      color: rowBg,
      borderColor: borderGray,
      borderWidth: 0.5,
    });

    const st = emp.settlement;
    const commVal = st ? st.payableCommissions : (emp.payableCommissions || 0);
    const salesCount = emp.payableSalesCount || 0;
    const salesText = salesCount > 0 ? `${salesCount} ($${(salesCount * 5).toFixed(0)})` : '—';
    const deductionText = (value: number) => value > 0.004 ? `-${formatMoney(value)}` : '$ 0.00';
    const adjustmentValue = st ? st.adjustmentsNet : 0;
    const adjustmentText = Math.abs(adjustmentValue) > 0.004
      ? `${adjustmentValue > 0 ? '+' : '-'}${formatMoney(Math.abs(adjustmentValue))}`
      : '$ 0.00';
    const appliedValue = st ? st.appliedDeduction : 0;
    const netCommissions = st ? st.netCommissions : commVal;
    const carryoverText = st ? deductionText(st.previousCarryoverDebt) : '$ 0.00';
    const payoutText = st ? formatMoney(st.netPayout) : formatMoney(emp.totalPayout);

    const cellValues = [
      { text: fitText(emp.name, bold, 7, cols[0].width - 8), font: bold, size: 7, color: textDark },
      { text: fitText(emp.role || 'Oficina', regular, 6.2, cols[1].width - 8), font: regular, size: 6.2, color: textMuted },
      { text: formatMoney(emp.weeklySalary), font: regular, size: 6.5, color: textDark },
      { text: salesText, font: regular, size: 6.2, color: salesCount > 0 ? successGreen : textMuted },
      { text: commVal > 0.004 ? formatMoney(commVal) : '$ 0.00', font: commVal > 0.004 ? bold : regular, size: 6.5, color: commVal > 0.004 ? successGreen : textMuted },
      { text: formatMoney(netCommissions), font: bold, size: 6.5, color: netCommissions > 0.004 ? successGreen : textMuted },
      { text: st ? deductionText(st.automaticPenalties) : '$ 0.00', font: regular, size: 6.5, color: st && st.automaticPenalties > 0.004 ? rgb(0.75, 0.12, 0.12) : textMuted },
      { text: st ? deductionText(st.manualFaults) : '$ 0.00', font: regular, size: 6.5, color: st && st.manualFaults > 0.004 ? rgb(0.75, 0.12, 0.12) : textMuted },
      { text: adjustmentText, font: regular, size: 6.5, color: adjustmentValue > 0.004 ? tableHeaderBg : adjustmentValue < -0.004 ? rgb(0.75, 0.12, 0.12) : textMuted },
      { text: carryoverText, font: regular, size: 6.5, color: st && st.previousCarryoverDebt > 0.004 ? rgb(0.65, 0.42, 0.05) : textMuted },
      { text: deductionText(appliedValue), font: regular, size: 6.5, color: appliedValue > 0.004 ? rgb(0.75, 0.12, 0.12) : textMuted },
      { text: payoutText, font: bold, size: 7.5, color: textDark },
    ];

    let cellX = margin;
    cellValues.forEach((cell, colIdx) => {
      const col = cols[colIdx];
      const textWidth = cell.font.widthOfTextAtSize(cell.text, cell.size);
      const textX = col.align === 'right'
        ? cellX + col.width - textWidth - 6
        : col.align === 'center'
        ? cellX + (col.width - textWidth) / 2
        : cellX + 6;

      page.drawText(cell.text, {
        x: textX,
        y: y - 13.5,
        size: cell.size,
        font: cell.font,
        color: cell.color,
      });

      cellX += col.width;
    });

    y -= rowHeight;
  });

  // Subtotal Nómina Row
  const subtotalHeight = 22;
  page.drawRectangle({
    x: margin,
    y: y - subtotalHeight,
    width: contentWidth,
    height: subtotalHeight,
    color: subtotalBg,
    borderColor: darkNavy,
    borderWidth: 1,
  });

  page.drawText('SUBTOTAL NÓMINA (NETO A PAGAR - SUELDO BASE PROTEGIDO):', {
    x: margin + 10,
    y: y - 15,
    size: 7.5,
    font: bold,
    color: darkNavy,
  });

  const totalPayrollVal = formatMoney(data.totalPayroll);
  const totalPayrollValWidth = bold.widthOfTextAtSize(totalPayrollVal, 9.5);
  page.drawText(totalPayrollVal, {
    x: margin + contentWidth - totalPayrollValWidth - 6,
    y: y - 15,
    size: 9.5,
    font: bold,
    color: darkNavy,
  });

  y -= subtotalHeight + 10;

  if (data.totals) {
    const t = data.totals;
    const summaryLine = `Totales: Amonest. -${formatMoney(t.automaticPenalties || 0)} · Faltas -${formatMoney(t.manualFaults || 0)} · Ajustes ${(t.adjustmentsNet || 0) >= 0 ? '+' : '-'}${formatMoney(Math.abs(t.adjustmentsNet || 0))} · Arrastre ant. -${formatMoney(t.previousCarryover || 0)} · Aplicado -${formatMoney(t.appliedDeductions || 0)} · Com. netas ${formatMoney(t.netCommissions || 0)}`;
    page.drawText(cleanPdfText(summaryLine, 140), {
      x: margin,
      y: y - 6,
      size: 7,
      font: regular,
      color: textMuted,
    });
    y -= 12;
  }
  if ((data.totalSupervisorPaidDeliveries || 0) > 0.004) {
    page.drawText(`Entregas ($2) pagadas aparte por el supervisor, no incluidas en la nómina administrada: ${formatMoney(data.totalSupervisorPaidDeliveries || 0)}`, {
      x: margin,
      y: y - 6,
      size: 7,
      font: bold,
      color: tableHeaderBg,
    });
    y -= 12;
  }
  y -= 10;

  // Bottom Grand Summary (Nómina + Gastos + Comisión Gerencia = Total a Transferir)
  if (data.totalGrandBill) {
    const boxWidth = 240;
    const boxX = margin + contentWidth - boxWidth;
    let lineY = y;

    page.drawText('Nómina de Empleados', { x: boxX, y: lineY, size: 8.5, font: regular, color: textDark });
    const pVal = formatMoney(data.totalPayroll);
    page.drawText(pVal, { x: boxX + boxWidth - bold.widthOfTextAtSize(pVal, 8.5), y: lineY, size: 8.5, font: bold, color: textDark });
    lineY -= 14;

    if (data.managerCommission) {
      page.drawText('Comisión Gerente (2%)', { x: boxX, y: lineY, size: 8.5, font: regular, color: textDark });
      const mVal = formatMoney(data.managerCommission);
      page.drawText(mVal, { x: boxX + boxWidth - bold.widthOfTextAtSize(mVal, 8.5), y: lineY, size: 8.5, font: bold, color: textDark });
      lineY -= 14;
    }

    if (data.recurringExpenses && data.recurringExpenses.length > 0) {
      data.recurringExpenses.forEach((rec) => {
        page.drawText(cleanPdfText(rec.name, 28), { x: boxX, y: lineY, size: 8.5, font: regular, color: textDark });
        const rVal = formatMoney(rec.amount);
        page.drawText(rVal, { x: boxX + boxWidth - bold.widthOfTextAtSize(rVal, 8.5), y: lineY, size: 8.5, font: bold, color: textDark });
        lineY -= 14;
      });
    }

    if (data.adHocExpenses && data.adHocExpenses.length > 0) {
      data.adHocExpenses.forEach((adHoc) => {
        page.drawText(cleanPdfText(adHoc.description, 28), { x: boxX, y: lineY, size: 8.5, font: regular, color: textDark });
        const aVal = formatMoney(adHoc.amount);
        page.drawText(aVal, { x: boxX + boxWidth - bold.widthOfTextAtSize(aVal, 8.5), y: lineY, size: 8.5, font: bold, color: textDark });
        lineY -= 14;
      });
    }

    lineY += 2;
    page.drawLine({
      start: { x: boxX, y: lineY },
      end: { x: boxX + boxWidth, y: lineY },
      thickness: 1.5,
      color: darkNavy,
    });
    lineY -= 14;

    const gLabel = 'TOTAL A TRANSFERIR';
    page.drawText(gLabel, { x: boxX, y: lineY, size: 10, font: bold, color: darkNavy });
    const gVal = formatMoney(data.totalGrandBill);
    page.drawText(gVal, { x: boxX + boxWidth - bold.widthOfTextAtSize(gVal, 11), y: lineY, size: 11, font: bold, color: darkNavy });
  }

  // ==========================================================================
  // SECTION 2: VENTAS REALIZADAS EN LA SEMANA (COMISIONES ASESORES)
  // ==========================================================================
  if (data.advisorSalesOrders && data.advisorSalesOrders.length > 0) {
    page = pdf.addPage([pageWidth, pageHeight]);
    y = pageHeight - margin;

    const salesCols = [
      { header: 'ORDEN', width: 90, align: 'left' as const },
      { header: 'CLIENTE', width: 125, align: 'left' as const },
      { header: 'VEHÍCULO', width: 135, align: 'left' as const },
      { header: 'PIEZA', width: 100, align: 'left' as const },
      { header: 'ASESOR', width: 90, align: 'left' as const },
    ];

    const drawSalesHeader = (isFirst = true) => {
      if (isFirst) {
        const title = 'VENTAS REALIZADAS EN LA SEMANA';
        const titleSize = 13;
        page.drawText(title, {
          x: margin,
          y: y - 10,
          size: titleSize,
          font: bold,
          color: darkNavy,
        });

        const sub = `${data.weekLabel || 'Semana Actual'} · ${data.advisorSalesOrders!.length} ventas realizadas por los asesores`;
        page.drawText(sub, {
          x: margin,
          y: y - 23,
          size: 8,
          font: regular,
          color: textMuted,
        });
        y -= 38;
      } else {
        y -= 10;
      }

      const headerHeight = 20;
      page.drawRectangle({
        x: margin,
        y: y - headerHeight,
        width: contentWidth,
        height: headerHeight,
        color: tableHeaderBg,
      });

      let currentX = margin;
      salesCols.forEach((col) => {
        const text = col.header;
        const size = 7;
        const textX = currentX + 6;

        page.drawText(text, {
          x: textX,
          y: y - 13.5,
          size,
          font: bold,
          color: rgb(1, 1, 1),
        });

        currentX += col.width;
      });

      y -= headerHeight;
    };

    drawSalesHeader(true);

    const sRowHeight = 18;

    data.advisorSalesOrders.forEach((sale, sIdx) => {
      if (y - sRowHeight < margin + 60) {
        page = pdf.addPage([pageWidth, pageHeight]);
        y = pageHeight - margin;
        drawSalesHeader(false);
      }

      const rowBg = sIdx % 2 === 1 ? zebraBg : rgb(1, 1, 1);
      page.drawRectangle({
        x: margin,
        y: y - sRowHeight,
        width: contentWidth,
        height: sRowHeight,
        color: rowBg,
        borderColor: borderGray,
        borderWidth: 0.5,
      });

      const cellVals = [
        { text: fitText(sale.code, bold, 7.5, salesCols[0].width - 10), font: bold, size: 7.5, color: textDark },
        { text: fitText(sale.customerName, regular, 7.5, salesCols[1].width - 10), font: regular, size: 7.5, color: textDark },
        { text: fitText(sale.vehicleSpecs, regular, 7, salesCols[2].width - 10), font: regular, size: 7, color: textMuted },
        { text: fitText(sale.partName, regular, 7.5, salesCols[3].width - 10), font: regular, size: 7.5, color: textDark },
        { text: fitText(sale.advisorName, bold, 7.5, salesCols[4].width - 10), font: bold, size: 7.5, color: darkNavy },
      ];

      let cellX = margin;
      cellVals.forEach((c, idx) => {
        const col = salesCols[idx];
        const textX = cellX + 6;

        page.drawText(c.text, {
          x: textX,
          y: y - 12.5,
          size: c.size,
          font: c.font,
          color: c.color,
        });

        cellX += col.width;
      });

      y -= sRowHeight;
    });

    // Subtotal Ventas Asesores Row
    const sSubtotalHeight = 20;
    page.drawRectangle({
      x: margin,
      y: y - sSubtotalHeight,
      width: contentWidth,
      height: sSubtotalHeight,
      color: subtotalBg,
      borderColor: darkNavy,
      borderWidth: 1,
    });

    page.drawText(`TOTAL VENTAS REALIZADAS:`, {
      x: margin + 8,
      y: y - 13.5,
      size: 7.5,
      font: bold,
      color: darkNavy,
    });

    const totalSalesText = `${data.advisorSalesOrders.length} ventas`;
    const totalSalesTextWidth = bold.widthOfTextAtSize(totalSalesText, 8.5);
    page.drawText(totalSalesText, {
      x: margin + contentWidth - totalSalesTextWidth - 8,
      y: y - 13.5,
      size: 8.5,
      font: bold,
      color: darkNavy,
    });

    y -= sSubtotalHeight + 20;
  }

  // ==========================================================================
  // SECTION 3: ENTREGAS COMPLETADAS EN LA SEMANA (BASE COMISIÓN GERENCIA 2%)
  // ==========================================================================
  if (data.deliveredOrders && data.deliveredOrders.length > 0) {
    if (y - 120 < margin) {
      page = pdf.addPage([pageWidth, pageHeight]);
      y = pageHeight - margin;
    }

    const delivCols = [
      { header: 'CLIENTE', width: 115, align: 'left' as const },
      { header: 'AÑO', width: 35, align: 'left' as const },
      { header: 'MARCA', width: 65, align: 'left' as const },
      { header: 'MODELO', width: 75, align: 'left' as const },
      { header: 'PIEZA', width: 75, align: 'left' as const },
      { header: 'SPECS', width: 105, align: 'left' as const },
      { header: 'PRECIO', width: 70, align: 'right' as const },
    ];

    const drawDelivHeader = (isFirst = true) => {
      if (isFirst) {
        const title = 'ENTREGAS COMPLETADAS EN LA SEMANA';
        const titleSize = 13;
        page.drawText(title, {
          x: margin,
          y: y - 10,
          size: titleSize,
          font: bold,
          color: darkNavy,
        });

        const sub = `${data.weekLabel || 'Semana Actual'} · ${data.deliveredOrders!.length} entregas realizadas (Base comisión 2% gerencia)`;
        page.drawText(sub, {
          x: margin,
          y: y - 23,
          size: 8,
          font: regular,
          color: textMuted,
        });
        y -= 38;
      } else {
        y -= 10;
      }

      const headerHeight = 20;
      page.drawRectangle({
        x: margin,
        y: y - headerHeight,
        width: contentWidth,
        height: headerHeight,
        color: tableHeaderBg,
      });

      let currentX = margin;
      delivCols.forEach((col) => {
        const text = col.header;
        const size = 7;
        const textWidth = bold.widthOfTextAtSize(text, size);
        const textX = col.align === 'right'
          ? currentX + col.width - textWidth - 5
          : currentX + 5;

        page.drawText(text, {
          x: textX,
          y: y - 13.5,
          size,
          font: bold,
          color: rgb(1, 1, 1),
        });

        currentX += col.width;
      });

      y -= headerHeight;
    };

    drawDelivHeader(true);

    const dRowHeight = 18;
    let sumDelivTotal = 0;
    let sumOfficeDeliv = 0;

    data.deliveredOrders.forEach((dOrder, dIdx) => {
      if (y - dRowHeight < margin + 60) {
        page = pdf.addPage([pageWidth, pageHeight]);
        y = pageHeight - margin;
        drawDelivHeader(false);
      }

      const rowBg = dIdx % 2 === 1 ? zebraBg : rgb(1, 1, 1);
      page.drawRectangle({
        x: margin,
        y: y - dRowHeight,
        width: contentWidth,
        height: dRowHeight,
        color: rowBg,
        borderColor: borderGray,
        borderWidth: 0.5,
      });

      sumDelivTotal += dOrder.price;
      if (!dOrder.isYard) {
        sumOfficeDeliv += dOrder.price;
      }

      const customerLabel = dOrder.isYard ? `${dOrder.customerName} (Yarda)` : dOrder.customerName;

      const cellVals = [
        { text: fitText(customerLabel, bold, 7, delivCols[0].width - 10), font: bold, size: 7, color: textDark },
        { text: fitText(String(dOrder.vehicleYear || '—'), regular, 7, delivCols[1].width - 10), font: regular, size: 7, color: textDark },
        { text: fitText(dOrder.vehicleMake || '—', regular, 7, delivCols[2].width - 10), font: regular, size: 7, color: textDark },
        { text: fitText(dOrder.vehicleModel || '—', regular, 7, delivCols[3].width - 10), font: regular, size: 7, color: textDark },
        { text: fitText(dOrder.partName, bold, 7, delivCols[4].width - 10), font: bold, size: 7, color: textDark },
        { text: fitText(dOrder.specs || '—', regular, 6.5, delivCols[5].width - 10), font: regular, size: 6.5, color: textMuted },
        { text: formatMoney(dOrder.price), font: bold, size: 7.5, color: textDark },
      ];

      let cellX = margin;
      cellVals.forEach((c, idx) => {
        const col = delivCols[idx];
        const textWidth = c.font.widthOfTextAtSize(c.text, c.size);
        const textX = col.align === 'right'
          ? cellX + col.width - textWidth - 5
          : cellX + 5;

        page.drawText(c.text, {
          x: textX,
          y: y - 12.5,
          size: c.size,
          font: c.font,
          color: c.color,
        });

        cellX += col.width;
      });

      y -= dRowHeight;
    });

    // Subtotal Entregas Row
    const dSubtotalHeight = 22;
    page.drawRectangle({
      x: margin,
      y: y - dSubtotalHeight,
      width: contentWidth,
      height: dSubtotalHeight,
      color: subtotalBg,
      borderColor: darkNavy,
      borderWidth: 1,
    });

    const mComm = data.managerCommission ?? (sumOfficeDeliv * 0.02);
    page.drawText(`TOTAL ENTREGAS: ${data.deliveredOrders.length} órdenes (Base oficina: ${formatMoney(sumOfficeDeliv)} · Comisión 2%: ${formatMoney(mComm)}):`, {
      x: margin + 8,
      y: y - 14.5,
      size: 7,
      font: bold,
      color: darkNavy,
    });

    const totalDelivVal = formatMoney(sumDelivTotal);
    const totalDelivValWidth = bold.widthOfTextAtSize(totalDelivVal, 8.5);
    page.drawText(totalDelivVal, {
      x: margin + contentWidth - totalDelivValWidth - 5,
      y: y - 14.5,
      size: 8.5,
      font: bold,
      color: darkNavy,
    });

    y -= dSubtotalHeight + 10;
  }

  return pdf.save();
};

// ============================================================================
// BROWSER DOWNLOAD HELPER
// ============================================================================

export const downloadPdfBytes = (bytes: Uint8Array, filename: string): void => {
  const blob = new Blob([bytes], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};
