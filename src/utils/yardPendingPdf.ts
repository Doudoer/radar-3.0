import { PDFDocument, PDFFont, PDFPage, RGB, StandardFonts, rgb } from 'pdf-lib';
import { Order } from '../types';
import { expandYearRangesInText } from './compatibilityFormat';

const isYardPendingOrder = (order: Order): boolean =>
  order.status === 'pagado' && !order.yardPieceReady;

const isYardClaimOrder = (order: Order): boolean => order.status === 'reclamo';

const cleanPdfText = (val: string | null | undefined, maxLen = 900): string => {
  if (!val) return '-';
  return String(val)
    .replace(/[–—]/g, '-')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/\r?\n+/g, ' ')
    .replace(/[^\x20-\x7EÀ-ÿ]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen) || '-';
};

const formatCompatibilityBullets = (raw: string | null | undefined): string => {
  if (!raw || !raw.trim()) return '-';
  const expanded = expandYearRangesInText(raw)
    .replace(/^compatibilidad\s*:?\s*/i, '')
    .replace(/[^\x20-\x7EÀ-ÿ\n]/g, '')
    .trim();
  const segments = expanded
    .split(/\s*\*\s*|\r?\n+/)
    .map((s) => s.replace(/\.$/, '').trim())
    .filter(Boolean);
  if (!segments.length) return '-';
  return segments.map((seg) => `- ${seg}`).join('\n');
};

const wrapText = (
  text: string,
  font: PDFFont,
  size: number,
  maxWidth: number,
  maxLines = 8,
): string[] => {
  const rawParagraphs = String(text || '').split(/\r?\n/);
  const lines: string[] = [];

  for (const para of rawParagraphs) {
    const cleaned = cleanPdfText(para, 900);
    if (cleaned === '-' && rawParagraphs.length > 1) continue;
    if (cleaned === '-') return ['-'];
    const words = cleaned.split(' ');
    let current = '';

    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
        current = candidate;
      } else {
        if (current) {
          lines.push(current);
          if (lines.length >= maxLines) return lines;
        }
        if (font.widthOfTextAtSize(word, size) <= maxWidth) {
          current = word;
        } else {
          let trimmed = word;
          while (trimmed.length > 1 && font.widthOfTextAtSize(`${trimmed}...`, size) > maxWidth) {
            trimmed = trimmed.slice(0, -1);
          }
          current = `${trimmed}...`;
        }
      }
    }
    if (current) {
      lines.push(current);
      if (lines.length >= maxLines) return lines;
    }
  }
  return lines.length ? lines : ['-'];
};

const formatClaimDate = (order: Order): string => {
  const iso = order.claimLoggedAt || order.createdAtIso;
  if (!iso) return '-';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '-';
  return date.toLocaleDateString('es-VE', { day: '2-digit', month: '2-digit', year: 'numeric' });
};

export const sortYardPendingOrdersFifo = (orders: Order[]): Order[] =>
  orders
    .filter(isYardPendingOrder)
    .sort((a, b) => {
      const aTime = Date.parse(a.paidAtIso || a.createdAtIso || '');
      const bTime = Date.parse(b.paidAtIso || b.createdAtIso || '');
      return (Number.isFinite(aTime) ? aTime : 0) - (Number.isFinite(bTime) ? bTime : 0);
    });

export const sortYardClaimOrdersFifo = (orders: Order[]): Order[] =>
  orders
    .filter(isYardClaimOrder)
    .sort((a, b) => {
      const aTime = Date.parse(a.claimLoggedAt || a.createdAtIso || '');
      const bTime = Date.parse(b.claimLoggedAt || b.createdAtIso || '');
      return (Number.isFinite(aTime) ? aTime : 0) - (Number.isFinite(bTime) ? bTime : 0);
    });

interface Column {
  label: string;
  width: number;
}

interface TableSpec {
  columns: Column[];
  boldIdx: Set<number>;
  smallIdx: Set<number>;
  maxLines: number[];
}

const PENDING_COLUMNS: Column[] = [
  { label: 'LISTO / #', width: 42 },
  { label: 'ORDEN', width: 74 },
  { label: 'AÑO', width: 34 },
  { label: 'MARCA', width: 66 },
  { label: 'MODELO', width: 80 },
  { label: 'TIPO DE PIEZA', width: 86 },
  { label: 'DESCRIPCIÓN', width: 151 },
  { label: 'COMPATIBILIDAD', width: 195 },
];

const CLAIM_COLUMNS: Column[] = [
  { label: 'LISTO / #', width: 42 },
  { label: 'ORDEN', width: 64 },
  { label: 'RECLAMO', width: 46 },
  { label: 'CLIENTE', width: 66 },
  { label: 'VEHÍCULO', width: 86 },
  { label: 'TIPO DE PIEZA', width: 60 },
  { label: 'DESCRIPCIÓN', width: 100 },
  { label: 'COMPATIBILIDAD', width: 124 },
  { label: 'MOTIVO DEL RECLAMO', width: 88 },
  { label: 'ESTADO', width: 52 },
];

const pendingCell = (order: Order, index: number): string[] => [
  `[ ] ${index + 1}`,
  order.code || `#${order.id}`,
  order.vehicle?.year ? String(order.vehicle.year) : '-',
  order.vehicle?.make || '-',
  order.vehicle?.model || '-',
  order.mainPart || '-',
  order.productSpecs || (order.stockNumber ? `Stock: ${order.stockNumber}` : '-'),
  formatCompatibilityBullets(order.yardCompatibility?.compatibilityList),
];

const claimCell = (order: Order, index: number): string[] => [
  `[ ] R${index + 1}`,
  order.code || `#${order.id}`,
  formatClaimDate(order),
  order.customer?.name || '-',
  `${order.vehicle?.year || ''} ${order.vehicle?.make || ''} ${order.vehicle?.model || ''}`.trim() || '-',
  order.mainPart || '-',
  order.productSpecs || (order.stockNumber ? `Stock: ${order.stockNumber}` : '-'),
  formatCompatibilityBullets(order.yardCompatibility?.compatibilityList),
  order.claimReason || order.notes || '-',
  order.claimPieceReady ? 'LISTA' : 'POR PREPARAR',
];

export const generateYardCompletePdf = async (
  orders: Order[],
  generatedBy?: string,
): Promise<Uint8Array> => {
  const pending = sortYardPendingOrdersFifo(orders);
  const claims = sortYardClaimOrdersFifo(orders);

  const doc = await PDFDocument.create();
  const fontRegular = await doc.embedFont(StandardFonts.Helvetica);
  const fontBold = await doc.embedFont(StandardFonts.HelveticaBold);

  // Letter Landscape (792 x 612) -> contentWidth = 728
  const pageWidth = 792;
  const pageHeight = 612;
  const marginX = 32;
  const contentWidth = pageWidth - marginX * 2;
  const bottomLimit = 44;
  const lineHeight = 10.5;

  const drawHeader = (page: PDFPage, isFirstPage: boolean): number => {
    let y = pageHeight - 36;
    if (isFirstPage) {
      page.drawRectangle({
        x: marginX,
        y: y - 34,
        width: contentWidth,
        height: 44,
        color: rgb(0.06, 0.09, 0.16),
      });
      page.drawText('RADAR · PATIO / YARD', {
        x: marginX + 12,
        y: y - 4,
        size: 8,
        font: fontBold,
        color: rgb(0.22, 0.74, 0.97),
      });
      page.drawText('LISTA COMPLETA DE TRABAJO EN PATIO', {
        x: marginX + 12,
        y: y - 21,
        size: 13,
        font: fontBold,
        color: rgb(1, 1, 1),
      });
      const totalLabel = `Pendientes: ${pending.length} · Reclamos: ${claims.length}`;
      const totalWidth = fontBold.widthOfTextAtSize(totalLabel, 10);
      page.drawText(totalLabel, {
        x: marginX + contentWidth - totalWidth - 12,
        y: y - 14,
        size: 10,
        font: fontBold,
        color: rgb(0.98, 0.75, 0.14),
      });

      const meta = `Generado: ${new Date().toLocaleString('es-VE')}${generatedBy ? ` · Por: ${cleanPdfText(generatedBy, 32)}` : ''} · Orden FIFO (mas antiguo primero)`;
      page.drawText(meta, {
        x: marginX,
        y: y - 48,
        size: 8,
        font: fontRegular,
        color: rgb(0.35, 0.4, 0.48),
      });
      y -= 62;
    } else {
      page.drawText('RADAR · Lista completa de trabajo en patio (continuacion)', {
        x: marginX,
        y,
        size: 10,
        font: fontBold,
        color: rgb(0.15, 0.2, 0.3),
      });
      y -= 18;
    }
    return y;
  };

  const drawColumnHeader = (page: PDFPage, y: number, columns: Column[]): number => {
    page.drawRectangle({
      x: marginX,
      y: y - 18,
      width: contentWidth,
      height: 20,
      color: rgb(0.93, 0.95, 0.98),
      borderColor: rgb(0.8, 0.84, 0.9),
      borderWidth: 0.5,
    });
    let cursorX = marginX + 5;
    for (const col of columns) {
      page.drawText(col.label, {
        x: cursorX,
        y: y - 11,
        size: 7,
        font: fontBold,
        color: rgb(0.25, 0.3, 0.4),
      });
      cursorX += col.width;
    }
    return y - 22;
  };

  const drawSectionBand = (
    page: PDFPage,
    y: number,
    title: string,
    count: number,
    color: RGB,
    continuation: boolean,
  ): number => {
    page.drawRectangle({
      x: marginX,
      y: y - 20,
      width: contentWidth,
      height: 22,
      color,
    });
    page.drawText(
      continuation ? `${title} (continuacion)` : title,
      {
        x: marginX + 8,
        y: y - 14,
        size: 10,
        font: fontBold,
        color: rgb(1, 1, 1),
      },
    );
    const countLabel = `${count} ${count === 1 ? 'orden' : 'ordenes'}`;
    const countWidth = fontBold.widthOfTextAtSize(countLabel, 9);
    page.drawText(countLabel, {
      x: marginX + contentWidth - countWidth - 8,
      y: y - 13,
      size: 9,
      font: fontBold,
      color: rgb(1, 1, 1),
    });
    return y - 26;
  };

  const state = { page: doc.addPage([pageWidth, pageHeight]), y: 0 };
  state.y = drawHeader(state.page, true);

  const renderTable = (
    title: string,
    bandColor: RGB,
    spec: TableSpec,
    rows: string[][],
    emptyText: string,
  ) => {
    if (state.y - 52 < bottomLimit) {
      state.page = doc.addPage([pageWidth, pageHeight]);
      state.y = drawHeader(state.page, false);
    }
    state.y = drawSectionBand(state.page, state.y, title, rows.length, bandColor, false);
    if (!rows.length) {
      state.page.drawText(emptyText, {
        x: marginX + 12,
        y: state.y - 16,
        size: 10,
        font: fontRegular,
        color: rgb(0.35, 0.4, 0.48),
      });
      state.y -= 26;
      return;
    }
    state.y = drawColumnHeader(state.page, state.y, spec.columns);

    rows.forEach((cells, index) => {
      const wrappedCells = cells.map((txt, colIdx) => {
        const col = spec.columns[colIdx];
        const font = spec.boldIdx.has(colIdx) ? fontBold : fontRegular;
        const size = spec.smallIdx.has(colIdx) ? 7.5 : 8;
        return wrapText(txt, font, size, col.width - 8, spec.maxLines[colIdx] ?? 2);
      });

      const maxLinesInRow = Math.max(...wrappedCells.map((lines) => lines.length));
      const rowHeight = Math.max(24, maxLinesInRow * lineHeight + 10);

      if (state.y - rowHeight < bottomLimit) {
        state.page = doc.addPage([pageWidth, pageHeight]);
        state.y = drawHeader(state.page, false);
        state.y = drawSectionBand(state.page, state.y, title, rows.length, bandColor, true);
        state.y = drawColumnHeader(state.page, state.y, spec.columns);
      }

      if (index % 2 === 1) {
        state.page.drawRectangle({
          x: marginX,
          y: state.y - rowHeight + 4,
          width: contentWidth,
          height: rowHeight,
          color: rgb(0.98, 0.99, 1),
        });
      }

      state.page.drawLine({
        start: { x: marginX, y: state.y - rowHeight + 4 },
        end: { x: marginX + contentWidth, y: state.y - rowHeight + 4 },
        thickness: 0.4,
        color: rgb(0.86, 0.89, 0.93),
      });

      let cursorX = marginX + 5;
      wrappedCells.forEach((lines, colIdx) => {
        const col = spec.columns[colIdx];
        const font = spec.boldIdx.has(colIdx) ? fontBold : fontRegular;
        const size = spec.smallIdx.has(colIdx) ? 7.5 : 8;
        lines.forEach((line, lineIdx) => {
          state.page.drawText(line, {
            x: cursorX,
            y: state.y - 11 - lineIdx * lineHeight,
            size,
            font,
            color: rgb(0.12, 0.16, 0.24),
          });
        });
        cursorX += col.width;
      });

      state.y -= rowHeight;
    });
    state.y -= 12;
  };

  renderTable(
    'PIEZAS PENDIENTES POR PREPARAR',
    rgb(0.12, 0.2, 0.33),
    {
      columns: PENDING_COLUMNS,
      boldIdx: new Set([1, 5]),
      smallIdx: new Set([0, 1, 7]),
      maxLines: [2, 2, 2, 2, 2, 2, 5, 10],
    },
    pending.map(pendingCell),
    'No hay piezas pendientes por preparar en este momento.',
  );

  renderTable(
    'RECLAMOS / PIEZAS DE CAMBIO',
    rgb(0.72, 0.46, 0.04),
    {
      columns: CLAIM_COLUMNS,
      boldIdx: new Set([1, 5, 9]),
      smallIdx: new Set([0, 1, 2, 9]),
      maxLines: [2, 2, 2, 2, 3, 2, 4, 8, 6, 2],
    },
    claims.map(claimCell),
    'No hay reclamos abiertos en este momento.',
  );

  const pages = doc.getPages();
  pages.forEach((p, idx) => {
    const footerText = `Pagina ${idx + 1} de ${pages.length}`;
    const width = fontRegular.widthOfTextAtSize(footerText, 8);
    p.drawText(footerText, {
      x: pageWidth - marginX - width,
      y: 22,
      size: 8,
      font: fontRegular,
      color: rgb(0.45, 0.5, 0.58),
    });
  });

  return doc.save();
};

export const downloadYardCompletePdf = async (
  orders: Order[],
  generatedBy?: string,
): Promise<void> => {
  const bytes = await generateYardCompletePdf(orders, generatedBy);
  const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'application/pdf' });
  const objectUrl = URL.createObjectURL(blob);
  const dateTag = new Date().toISOString().slice(0, 10);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = `yard-patio-completo-${dateTag}.pdf`;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 15_000);
};
