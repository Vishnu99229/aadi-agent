import { withSlot } from "./governor.js";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

const MIN_TEXT_LAYER_CHARS = 80;

export interface PdfTextExtract {
  text: string;
  pages: number;
  totalPages: number;
  hasTextLayer: boolean;
}

function itemText(item: unknown): string {
  if (
    item &&
    typeof item === "object" &&
    "str" in item &&
    typeof (item as { str: unknown }).str === "string"
  ) {
    return (item as { str: string }).str;
  }
  return "";
}

function hasEol(item: unknown): boolean {
  return Boolean(
    item &&
      typeof item === "object" &&
      "hasEOL" in item &&
      (item as { hasEOL?: boolean }).hasEOL,
  );
}

/** PDF parsing is the heaviest local CPU work: one at a time, behind the owner's turns. */
export async function extractPdfText(
  bytes: Uint8Array,
  maxPages?: number,
): Promise<PdfTextExtract> {
  return withSlot("cpu", () => parsePdfText(bytes, maxPages));
}

async function parsePdfText(
  bytes: Uint8Array,
  maxPages?: number,
): Promise<PdfTextExtract> {
  const document = await getDocument({
    // Copy: pdf.js transfers/detaches the ArrayBuffer.
    data: bytes.slice(),
    disableWorker: true,
    useSystemFonts: true,
    isEvalSupported: false,
  }).promise;

  const pages =
    maxPages === undefined
      ? document.numPages
      : Math.min(document.numPages, maxPages);
  const parts: string[] = [];
  let letters = 0;

  for (let pageNumber = 1; pageNumber <= pages; pageNumber += 1) {
    const page = await document.getPage(pageNumber);
    const content = await page.getTextContent();
    let pageText = "";
    for (const item of content.items) {
      pageText += itemText(item);
      if (hasEol(item)) {
        pageText += "\n";
      } else {
        pageText += " ";
      }
    }
    pageText = pageText.replace(/[ \t]+\n/g, "\n").replace(/[ \t]{2,}/g, " ").trim();
    letters += (pageText.match(/[A-Za-z0-9]/g) ?? []).length;
    parts.push(`--- page ${pageNumber} ---\n${pageText}`);
  }

  const text = parts.join("\n\n").trim();
  return {
    text,
    pages,
    totalPages: document.numPages,
    hasTextLayer: letters >= MIN_TEXT_LAYER_CHARS,
  };
}

export function composedSummaryText(parts: {
  document_type?: string;
  summary_bullets: string[];
  dates: string[];
  money: string[];
  risks: string[];
  action_items?: { text: string }[];
}): string {
  return [
    parts.document_type ?? "",
    ...parts.summary_bullets,
    ...parts.dates,
    ...parts.money,
    ...parts.risks,
    ...(parts.action_items ?? []).map((item) => item.text),
  ]
    .filter(Boolean)
    .join("\n");
}
