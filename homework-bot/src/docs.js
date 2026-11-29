// Сборка файлов для помощника: Word (.docx) и презентация (.pptx) из структуры, которую вернула модель.
// Библиотеки подгружаются только при первом использовании: без `npm install` остальной бот работает.

/** Безопасное имя файла: без путей и спецсимволов, не длиннее 60 знаков. */
export function fileBase(title, fallback) {
  const clean = String(title ?? '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  return clean || fallback;
}

/**
 * spec: { title, sections: [{ heading, paragraphs?: string[], bullets?: string[], table?: { headers: string[], rows: string[][] } }] }
 * Возвращает Buffer с .docx.
 */
export async function buildDocx(spec) {
  const { Document, Packer, Paragraph, HeadingLevel, Table, TableRow, TableCell, TextRun, WidthType } = await import('docx');
  const children = [new Paragraph({ text: spec.title || 'Документ', heading: HeadingLevel.TITLE })];
  for (const s of spec.sections ?? []) {
    if (s.heading) children.push(new Paragraph({ text: s.heading, heading: HeadingLevel.HEADING_1 }));
    for (const p of s.paragraphs ?? []) children.push(new Paragraph({ children: [new TextRun(String(p))], spacing: { after: 120 } }));
    for (const b of s.bullets ?? []) children.push(new Paragraph({ text: String(b), bullet: { level: 0 } }));
    const t = s.table;
    if (t?.headers?.length) {
      const cell = (text, bold = false) => new TableCell({ children: [new Paragraph({ children: [new TextRun({ text: String(text ?? ''), bold })] })] });
      children.push(new Table({
        width: { size: 100, type: WidthType.PERCENTAGE },
        rows: [
          new TableRow({ tableHeader: true, children: t.headers.map((h) => cell(h, true)) }),
          ...(t.rows ?? []).map((r) => new TableRow({ children: t.headers.map((_, i) => cell(r[i])) })),
        ],
      }));
      children.push(new Paragraph(''));
    }
  }
  return Packer.toBuffer(new Document({ creator: 'Щоденник', title: spec.title || 'Документ', sections: [{ children }] }));
}

/**
 * spec: { title, subtitle?, slides: [{ title, bullets: string[], notes?: string }] }
 * Возвращает Buffer с .pptx. Картинки модель не вставляет — для них оставлено место справа.
 */
export async function buildPptx(spec) {
  const { default: PptxGenJS } = await import('pptxgenjs');
  const pres = new PptxGenJS();
  pres.layout = 'LAYOUT_WIDE'; // 13.33 × 7.5 дюйма
  pres.title = spec.title || 'Презентація';
  const accent = '2A78D6';

  const cover = pres.addSlide();
  cover.background = { color: 'F7F8FA' };
  cover.addText(spec.title || 'Презентація', { x: 0.8, y: 2.4, w: 11.7, h: 1.4, fontSize: 40, bold: true, color: '1B1F24' });
  if (spec.subtitle) cover.addText(spec.subtitle, { x: 0.8, y: 3.9, w: 11.7, h: 0.8, fontSize: 20, color: '5B6470' });
  cover.addShape(pres.ShapeType.rect, { x: 0.8, y: 2.2, w: 1.2, h: 0.08, fill: { color: accent }, line: { color: accent } });

  for (const s of spec.slides ?? []) {
    const slide = pres.addSlide();
    slide.addText(s.title || '', { x: 0.6, y: 0.4, w: 12.1, h: 0.9, fontSize: 28, bold: true, color: '1B1F24' });
    slide.addShape(pres.ShapeType.rect, { x: 0.6, y: 1.3, w: 0.9, h: 0.06, fill: { color: accent }, line: { color: accent } });
    const bullets = (s.bullets ?? []).map((b) => ({ text: String(b), options: { bullet: true, breakLine: true } }));
    if (bullets.length) slide.addText(bullets, { x: 0.6, y: 1.6, w: 8.2, h: 5.2, fontSize: 20, color: '2B3138', valign: 'top', paraSpaceAfter: 8 });
    slide.addText('місце для картинки', { x: 9.1, y: 1.8, w: 3.6, h: 3.6, fontSize: 12, color: '9AA3AD', align: 'center', valign: 'middle',
      shape: pres.ShapeType.rect, line: { color: 'C9CFD6', dashType: 'dash' } });
    if (s.notes) slide.addNotes(String(s.notes));
  }
  return pres.write({ outputType: 'nodebuffer' });
}
