/**
 * Zero-dependency PDF 1.4 document generator for Production Planner Stage 6:
 * - Landscape A4 (841.89 x 595.28 pt): Metrics tabs (13.6) and Day Plan print (27.4)
 * - Portrait A4 (595.28 x 841.89 pt): Shift Plan (27.5) with one section/page per department
 *   or supervisor, machine cards, blank 'Actual quantity' column, and supervisor signature line.
 */

export interface PdfTableSection {
  heading?: string;
  subheading?: string;
  columns: Array<{ header: string; width: number; align?: 'left' | 'right' }>;
  rows: string[][];
  signatureLine?: string;
  emptyText?: string;
}

export interface PdfDocumentSpec {
  title: string;
  subtitle?: string;
  filterSummary?: string;
  orientation?: 'portrait' | 'landscape';
  sections: PdfTableSection[];
  pageBreakBetweenSections?: boolean;
}

function pdfEscape(input: string): string {
  // Strip non-Latin1 characters cleanly to keep Helvetica built-in Type1 font safe
  const ascii = input
    .replace(/₹/g, 'INR ')
    .replace(/[–—]/g, '-')
    .replace(/[^\x20-\x7E]/g, ' ');
  return ascii.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function truncateToFit(text: string, widthPt: number, fontSize: number): string {
  const maxChars = Math.max(3, Math.floor((widthPt - 8) / (fontSize * 0.52)));
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1))}~`;
}

export function buildPdfBuffer(spec: PdfDocumentSpec): Buffer {
  const landscape = spec.orientation !== 'portrait';
  const pageW = landscape ? 841.89 : 595.28;
  const pageH = landscape ? 595.28 : 841.89;
  const marginX = 28;
  const topY = pageH - 32;
  const bottomY = 34;

  const pageStreams: string[] = [];
  let cmds: string[] = [];
  let curY = topY;
  let pageNo = 0;

  const startPage = (continued = false) => {
    cmds = [];
    pageNo += 1;
    curY = topY;
    // Title
    cmds.push('BT /F2 13 Tf 0.08 0.1 0.13 rg');
    cmds.push(`1 0 0 1 ${marginX} ${curY.toFixed(1)} Tm (${pdfEscape(continued ? `${spec.title} (cont.)` : spec.title)}) Tj ET`);
    curY -= 16;
    if (spec.subtitle) {
      cmds.push('BT /F1 8.5 Tf 0.35 0.38 0.42 rg');
      cmds.push(`1 0 0 1 ${marginX} ${curY.toFixed(1)} Tm (${pdfEscape(spec.subtitle)}) Tj ET`);
      curY -= 12;
    }
    if (spec.filterSummary) {
      cmds.push('BT /F1 8 Tf 0.25 0.28 0.33 rg');
      cmds.push(`1 0 0 1 ${marginX} ${curY.toFixed(1)} Tm (${pdfEscape(`Filters: ${spec.filterSummary}`)}) Tj ET`);
      curY -= 12;
    }
    // Header rule
    cmds.push('0.82 0.84 0.87 RG 0.6 w');
    cmds.push(`${marginX} ${(curY + 4).toFixed(1)} m ${(pageW - marginX).toFixed(1)} ${(curY + 4).toFixed(1)} l S`);
    curY -= 10;
  };

  const finishPage = () => {
    // Footer page number
    cmds.push('BT /F1 7.5 Tf 0.45 0.48 0.52 rg');
    cmds.push(`1 0 0 1 ${marginX} 18 Tm (${pdfEscape(`Production Planner · Generated IST · Page ${pageNo}`)}) Tj ET`);
    pageStreams.push(cmds.join('\n'));
  };

  const ensureSpace = (neededPt: number) => {
    if (curY - neededPt < bottomY) {
      finishPage();
      startPage(true);
    }
  };

  startPage(false);

  const usableW = pageW - marginX * 2;

  spec.sections.forEach((sec, secIdx) => {
    if (secIdx > 0 && spec.pageBreakBetweenSections) {
      finishPage();
      startPage(false);
    } else if (secIdx > 0) {
      curY -= 8;
      ensureSpace(46);
    }

    if (sec.heading) {
      ensureSpace(34);
      cmds.push('BT /F2 10.5 Tf 0.08 0.1 0.13 rg');
      cmds.push(`1 0 0 1 ${marginX} ${curY.toFixed(1)} Tm (${pdfEscape(sec.heading)}) Tj ET`);
      curY -= 13;
    }
    if (sec.subheading) {
      ensureSpace(20);
      cmds.push('BT /F1 8 Tf 0.35 0.38 0.42 rg');
      cmds.push(`1 0 0 1 ${marginX} ${curY.toFixed(1)} Tm (${pdfEscape(sec.subheading)}) Tj ET`);
      curY -= 12;
    }

    const totalDefinedW = sec.columns.reduce((s, c) => s + c.width, 0) || 1;
    const colWidths = sec.columns.map((c) => (c.width / totalDefinedW) * usableW);

    const drawHeaderRow = () => {
      ensureSpace(18);
      cmds.push('0.94 0.95 0.97 rg');
      cmds.push(`${marginX} ${(curY - 12).toFixed(1)} ${usableW.toFixed(1)} 15 re f`);
      let x = marginX;
      for (let i = 0; i < sec.columns.length; i++) {
        const col = sec.columns[i];
        const w = colWidths[i];
        const txt = truncateToFit(col.header, w, 8);
        const textX = col.align === 'right' ? Math.max(x + 4, x + w - 4 - txt.length * 4.2) : x + 4;
        cmds.push('BT /F2 8 Tf 0.15 0.18 0.22 rg');
        cmds.push(`1 0 0 1 ${textX.toFixed(1)} ${(curY - 8).toFixed(1)} Tm (${pdfEscape(txt)}) Tj ET`);
        x += w;
      }
      curY -= 16;
    };

    if (sec.rows.length === 0) {
      ensureSpace(18);
      cmds.push('BT /F1 8.5 Tf 0.42 0.45 0.5 rg');
      cmds.push(`1 0 0 1 ${marginX + 4} ${(curY - 8).toFixed(1)} Tm (${pdfEscape(sec.emptyText || 'No records.')}) Tj ET`);
      curY -= 16;
    } else {
      drawHeaderRow();
      for (const row of sec.rows) {
        if (curY - 16 < bottomY) {
          finishPage();
          startPage(true);
          if (sec.heading) {
            cmds.push('BT /F2 9.5 Tf 0.08 0.1 0.13 rg');
            cmds.push(`1 0 0 1 ${marginX} ${curY.toFixed(1)} Tm (${pdfEscape(sec.heading)}) Tj ET`);
            curY -= 13;
          }
          drawHeaderRow();
        }
        let x = marginX;
        for (let i = 0; i < sec.columns.length; i++) {
          const col = sec.columns[i];
          const w = colWidths[i];
          const val = truncateToFit(String(row[i] ?? ''), w, 8);
          const textX = col.align === 'right' ? Math.max(x + 4, x + w - 4 - val.length * 4.1) : x + 4;
          cmds.push('BT /F1 8 Tf 0.12 0.14 0.17 rg');
          cmds.push(`1 0 0 1 ${textX.toFixed(1)} ${(curY - 8).toFixed(1)} Tm (${pdfEscape(val)}) Tj ET`);
          x += w;
        }
        cmds.push('0.9 0.91 0.93 RG 0.4 w');
        cmds.push(`${marginX} ${(curY - 13).toFixed(1)} m ${(marginX + usableW).toFixed(1)} ${(curY - 13).toFixed(1)} l S`);
        curY -= 15;
      }
    }

    if (sec.signatureLine) {
      ensureSpace(32);
      curY -= 14;
      cmds.push('BT /F1 8.5 Tf 0.15 0.18 0.22 rg');
      cmds.push(`1 0 0 1 ${marginX} ${curY.toFixed(1)} Tm (${pdfEscape(sec.signatureLine)}) Tj ET`);
      cmds.push('0.45 0.48 0.52 RG 0.6 w');
      cmds.push(`${marginX + 140} ${(curY - 2).toFixed(1)} m ${(marginX + 340).toFixed(1)} ${(curY - 2).toFixed(1)} l S`);
      curY -= 14;
    }
  });

  finishPage();

  // Assemble valid PDF 1.4 objects
  // 1: Catalog, 2: Pages, 3: Font Helvetica, 4: Font Helvetica-Bold, then pairs (Page, Content)
  const objects: string[] = [];
  const pageObjIds: number[] = [];
  const baseObjId = 5;

  for (let i = 0; i < pageStreams.length; i++) {
    pageObjIds.push(baseObjId + i * 2);
  }

  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  objects.push(`2 0 obj\n<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageObjIds.length} >>\nendobj\n`);
  objects.push('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n');
  objects.push('4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n');

  for (let i = 0; i < pageStreams.length; i++) {
    const pageId = baseObjId + i * 2;
    const contentId = pageId + 1;
    const stream = pageStreams[i];
    const len = Buffer.byteLength(stream, 'latin1');
    objects.push(
      `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW.toFixed(2)} ${pageH.toFixed(2)}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`,
    );
    objects.push(`${contentId} 0 obj\n<< /Length ${len} >>\nstream\n${stream}\nendstream\nendobj\n`);
  }

  let body = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, 'latin1'));
    body += obj;
  }
  const xrefStart = Buffer.byteLength(body, 'latin1');
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(body + xref + trailer, 'latin1');
}
