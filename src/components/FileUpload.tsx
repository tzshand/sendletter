"use client";

import { useCallback, useState } from "react";
import { useDropzone } from "react-dropzone";
import { Upload, FileText, Loader2, X } from "lucide-react";
import mammoth from "mammoth";
import { MAX_PAGES, RASTER_MAX_PAGES, MAX_FILE_BYTES } from "@/lib/pricing";
import { measureHtmlPages } from "@/lib/generatePdf";
import { applyImageSizes, applyParagraphFormats, readDocxMeta, styleLikeDocument } from "@/lib/docx-meta";

/** Word's hard page breaks (kept by the converter as <hr class="docx-pb">) become the editor's page break. */
function pageBreaks(html: string): string {
  return html
    .replace(/<p\b[^>]*>\s*<hr class="docx-pb"\s*\/?>\s*<\/p>/g, "<div data-page-break></div>")
    .replace(/<hr class="docx-pb"\s*\/?>/g, "<div data-page-break></div>");
}

/** Pages a converted .docx will print as (same engine as the preview and the PDF). */
function measurePages(html: string): number {
  return measureHtmlPages(html, { language: "en", fontFamily: "Times New Roman", fontSize: 12 }, "standard", "docx");
}

export function FileUpload({
  onContent,
  fileName,
  onPageCount,
  onOriginalFile,
  language = "en",
}: {
  onContent: (html: string, name: string) => void;
  fileName: string;
  onPageCount?: (count: number) => void;
  onOriginalFile?: (file: { base64: string; name: string; type: string } | null) => void;
  language?: "en" | "fr";
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [warning, setWarning] = useState("");

  const processFile = useCallback(
    async (file: File) => {
      setLoading(true);
      setError("");
      setWarning("");

      try {
        if (file.type === "application/pdf") {
          const reader = new FileReader();
          reader.onload = async () => {
            const base64 = (reader.result as string).split(",")[1];
            onContent(
              `<div data-pdf="${base64}" data-filename="${file.name}"></div>`,
              file.name
            );
            if (onPageCount) {
              try {
                const pdfjsLib = await import("pdfjs-dist");
                pdfjsLib.GlobalWorkerOptions.workerSrc = `https://unpkg.com/pdfjs-dist@${pdfjsLib.version}/build/pdf.worker.min.mjs`;
                const data = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
                const pdf = await pdfjsLib.getDocument({ data }).promise;
                const raw = pdf.numPages;
                onPageCount(raw);
                if (raw > MAX_PAGES) {
                  setError(
                    language === "fr"
                      ? `Votre document fait ${raw} pages; le maximum est ${MAX_PAGES}.`
                      : `Your document has ${raw} pages; the maximum is ${MAX_PAGES}.`
                  );
                  onContent("", "");
                }
              } catch { /* ignore */ }
            }
            setLoading(false);
          };
          reader.readAsDataURL(file);
        } else if (
          file.type ===
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
          file.name.endsWith(".docx")
        ) {
          const arrayBuffer = await file.arrayBuffer();
          // Keep blank paragraphs: in Word they are the spacing between sections.
          const result = await mammoth.convertToHtml({ arrayBuffer }, { ignoreEmptyParagraphs: false, styleMap: ["br[type='page'] => hr.docx-pb"] });
          if (result.value.length === 0) {
            setError("The document appears to be empty.");
            setLoading(false);
          } else {
            if (onOriginalFile) {
              const bytes = new Uint8Array(arrayBuffer);
              let binary = "";
              for (let i = 0; i < bytes.length; i++) {
                binary += String.fromCharCode(bytes[i]);
              }
              onOriginalFile({ base64: btoa(binary), name: file.name, type: file.type });
            }
            // What the converter drops, put back from the file itself: each picture's size,
            // each paragraph's alignment and indents, the document's own type and spacing,
            // and Word's hard page breaks. Word's saved page count is a cross-check.
            let html = result.value;
            let wordPages: number | undefined;
            try {
              const meta = await readDocxMeta(arrayBuffer);
              html = applyParagraphFormats(html, meta.paras);
              html = applyImageSizes(html, meta.images, 612 - (meta.marginL ?? 72) - (meta.marginR ?? 72));
              html = styleLikeDocument(pageBreaks(html), meta);
              wordPages = meta.pages;
            } catch {
              html = pageBreaks(html); // a document we can't inspect is laid out in the app's own type
            }
            const raw = measurePages(html);
            if (wordPages && raw > wordPages + Math.max(1, Math.ceil(wordPages * 0.25))) {
              setWarning(
                language === "fr"
                  ? `Word compte ${wordPages} page${wordPages > 1 ? "s" : ""} pour ce document, mais notre mise en page en compte ${raw}. Vérifiez l'aperçu; vous pouvez aussi l'enregistrer en PDF.`
                  : `Word counts ${wordPages} page${wordPages > 1 ? "s" : ""} for this document but our layout makes it ${raw}. Check the preview, or save it as a PDF from Word to be sure.`,
              );
            }
            if (raw > RASTER_MAX_PAGES) {
              // Word documents are laid out in the browser, which caps them below PDFs.
              onOriginalFile?.(null);
              setError(
                language === "fr"
                  ? `Ce document Word fait environ ${raw} pages; le maximum est ${RASTER_MAX_PAGES}. Enregistrez-le en PDF pour envoyer jusqu'à ${MAX_PAGES} pages.`
                  : `This Word document is about ${raw} pages; the maximum is ${RASTER_MAX_PAGES}. Save it as a PDF to send up to ${MAX_PAGES} pages.`
              );
              setLoading(false);
              return;
            }
            onContent(html, file.name);
            if (onPageCount) onPageCount(raw);
            setLoading(false);
          }
        } else {
          setError("Please upload a PDF or Word (.docx) file.");
          setLoading(false);
        }
      } catch {
        setError("Failed to process file. Please try another.");
        setLoading(false);
      }
    },
    [onContent, onPageCount, onOriginalFile, language]
  );

  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    onDrop: (files) => {
      if (files[0]) processFile(files[0]);
    },
    accept: {
      "application/pdf": [".pdf"],
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
        [".docx"],
    },
    maxFiles: 1,
    maxSize: MAX_FILE_BYTES,
  });

  if (fileName) {
    return (
      <div>
      <div className="flex items-center gap-3 p-4 bg-gray-50 rounded-xl border border-gray-200">
        <div className="w-10 h-10 rounded-lg bg-white border border-gray-200 flex items-center justify-center shrink-0">
          <FileText className="w-5 h-5 text-gray-500" />
        </div>
        <div className="flex-1 min-w-0">
          <p className="text-sm font-medium truncate">{fileName}</p>
          <p className="text-xs text-gray-400">{language === "fr" ? "Prêt à envoyer" : "Ready to send"}</p>
        </div>
        <button
          onClick={() => {
            setWarning("");
            onContent("", "");
          }}
          className="text-gray-400 hover:text-gray-600 p-1 rounded-lg hover:bg-gray-100 transition-colors shrink-0"
        >
          <X className="w-4 h-4" />
        </button>
      </div>
      {warning && <p className="mt-2 text-xs text-amber-600">{warning}</p>}
      </div>
    );
  }

  return (
    <div>
      <div
        {...getRootProps()}
        className={`border-2 border-dashed rounded-xl p-12 text-center cursor-pointer transition-all ${
          isDragActive
            ? "border-gray-400 bg-gray-50"
            : "border-gray-200 hover:border-gray-300 hover:bg-gray-50/50"
        }`}
      >
        <input {...getInputProps()} />
        {loading ? (
          <Loader2 className="w-6 h-6 text-gray-400 mx-auto animate-spin" />
        ) : (
          <>
            <div className="w-12 h-12 rounded-xl bg-gray-100 flex items-center justify-center mx-auto mb-3">
              <Upload className="w-5 h-5 text-gray-500" />
            </div>
            <p className="text-sm font-medium text-gray-700 mb-1">
              {isDragActive
                ? (language === "fr" ? "Déposez votre fichier ici" : "Drop your file here")
                : (language === "fr" ? "Déposez un fichier ou cliquez pour parcourir" : "Drop a file or click to browse")}
            </p>
            <p className="text-xs text-gray-400">
              {language === "fr"
                ? `PDF ou Word (.docx) — jusqu'à ${MAX_PAGES} pages, ${MAX_FILE_BYTES / 1024 / 1024} Mo`
                : `PDF or Word (.docx) — up to ${MAX_PAGES} pages, ${MAX_FILE_BYTES / 1024 / 1024} MB`}
            </p>
          </>
        )}
      </div>
      {error && (
        <p className="mt-2 text-xs text-red-500">{error}</p>
      )}
      {warning && (
        <p className="mt-2 text-xs text-amber-600">{warning}</p>
      )}
    </div>
  );
}
