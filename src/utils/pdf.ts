import * as pdfjsLib from 'pdfjs-dist';
// @ts-ignore - Vite handles the ?url suffix
import pdfWorker from 'pdfjs-dist/build/pdf.worker.mjs?url';

// Set worker source using Vite's asset handling
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorker;

export async function extractTextFromPdf(file: File): Promise<string> {
  const arrayBuffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  let fullText = '';

  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const textContent = await page.getTextContent();
    const pageText = textContent.items
      .map((item: any) => item.str)
      .join(' ');
    fullText += pageText + '\n';
  }

  if (!fullText.trim()) {
    throw new Error("No text found in PDF. This might be a scanned image. Please upload a PDF with embedded text or provide the script as a text file.");
  }

  return fullText;
}
