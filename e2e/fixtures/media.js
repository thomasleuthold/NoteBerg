/**
 * Test media built at run time, so no binary fixtures live in the repo.
 *
 * Each file is one flat colour per page/image: a test can then tell from the
 * canvas pixels alone which page or image is on screen, without OCR or
 * reference screenshots.
 */
import { degrees, PDFDocument, rgb, StandardFonts } from "pdf-lib";

/** A4 in PDF points. */
export const A4 = { width: 595.28, height: 841.89 };

/**
 * A PDF with one A4 page per colour, each page filled edge to edge.
 * @param {Array<[number, number, number]>} colours - 0..255 RGB per page
 * @returns {Promise<{name: string, mimeType: string, buffer: Buffer}>}
 */
export async function colourPdf(colours, name = "pages.pdf") {
  const doc = await PDFDocument.create();
  for (const [r, g, b] of colours) {
    const page = doc.addPage([A4.width, A4.height]);
    page.drawRectangle({
      x: 0,
      y: 0,
      width: A4.width,
      height: A4.height,
      color: rgb(r / 255, g / 255, b / 255),
    });
  }
  return { name, mimeType: "application/pdf", buffer: Buffer.from(await doc.save()) };
}

/** US Letter in PDF points. */
export const LETTER = { width: 612, height: 792 };

/**
 * A PDF whose pages differ in the ways the page features must handle (pdf_pages_design.md
 * §3): size, orientation, a CropBox smaller than the MediaBox, and
 * /Rotate. Each page is one flat colour, so a test can tell from the pixels
 * which page is on screen and in which order.
 * @param {Array<{colour: [number, number, number], size?: {width: number, height: number},
 *   landscape?: boolean, rotate?: 0|90|180|270, cropBox?: {x: number, y: number,
 *   width: number, height: number}}>} pages
 * @returns {Promise<{name: string, mimeType: string, buffer: Buffer}>}
 */
export async function pagesPdf(pages, name = "mixed.pdf") {
  const doc = await PDFDocument.create();
  for (const { colour, size = A4, landscape = false, rotate = 0, cropBox } of pages) {
    const width = landscape ? size.height : size.width;
    const height = landscape ? size.width : size.height;
    const page = doc.addPage([width, height]);
    const [r, g, b] = colour;
    page.drawRectangle({ x: 0, y: 0, width, height, color: rgb(r / 255, g / 255, b / 255) });
    if (cropBox) page.setCropBox(cropBox.x, cropBox.y, cropBox.width, cropBox.height);
    if (rotate) page.setRotation(degrees(rotate));
  }
  return { name, mimeType: "application/pdf", buffer: Buffer.from(await doc.save()) };
}

/**
 * The set of pages the PDF page tests use: A4 portrait, Letter portrait, A4
 * landscape, A4 with a CropBox, A4 with /Rotate 90.
 */
export function mixedPagesPdf(colours, name = "mixed.pdf") {
  const [c1, c2, c3, c4, c5] = colours;
  return pagesPdf(
    [
      { colour: c1 },
      { colour: c2, size: LETTER },
      { colour: c3, landscape: true },
      { colour: c4, cropBox: { x: 40, y: 60, width: 500, height: 700 } },
      { colour: c5, rotate: 90 },
    ],
    name,
  );
}

/**
 * A one-page A4 PDF with a line of real (selectable) text near the top.
 * @param {string} text
 * @returns {Promise<{name: string, mimeType: string, buffer: Buffer}>}
 */
export async function textPdf(text, name = "text.pdf") {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([A4.width, A4.height]);
  page.drawText(text, { x: 60, y: A4.height - 100, size: 24, font, color: rgb(0, 0, 0) });
  return { name, mimeType: "application/pdf", buffer: Buffer.from(await doc.save()) };
}

/**
 * A flat-colour PNG, encoded by the browser's own canvas.
 * @param {import("@playwright/test").Page} page - any page; used only to encode
 * @returns {Promise<{name: string, mimeType: string, buffer: Buffer}>}
 */
export async function colourPng(page, [r, g, b], { width = 400, height = 300 } = {}) {
  const base64 = await page.evaluate(
    ({ r, g, b, width, height }) => {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = `rgb(${r}, ${g}, ${b})`;
      ctx.fillRect(0, 0, width, height);
      return canvas.toDataURL("image/png").split(",")[1];
    },
    { r, g, b, width, height },
  );
  return { name: "photo.png", mimeType: "image/png", buffer: Buffer.from(base64, "base64") };
}
