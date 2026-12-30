/** 纯文本 PDF 测试样本：正确 xref，不依赖网络或用户文件。 */
export function pdfFile(text: string): File {
  const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new File([pdf], "sample.pdf", { type: "application/pdf" });
}

/** 扫描页含图像绘制指令，混合页额外叠加少量页眉，方便断言没有只发页眉。 */
export function pageFixture(kinds: ("text" | "scan" | "mixed" | "blank")[], raster?: { width: number; height: number; hex: string }) {
  const pixels = raster ?? { width: 2, height: 2, hex: "00FFFFFF" };
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${kinds.map((_, i) => `${5 + i * 2} 0 R`).join(" ")}] /Count ${kinds.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Type /XObject /Subtype /Image /Width ${pixels.width} /Height ${pixels.height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length ${pixels.hex.length + 1} >>\nstream\n${pixels.hex}>\nendstream`,
  ];
  for (const [i, kind] of kinds.entries()) {
    const contents = [
      kind === "scan" || kind === "mixed" ? "q 600 0 0 300 0 0 cm /Raster Do Q" : "",
      kind === "text" || kind === "mixed" ? `BT /F1 16 Tf 30 270 Td (NATIVE_${i + 1}) Tj ET` : "",
    ].join("\n");
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 300] /Resources << /Font << /F1 3 0 R >> /XObject << /Raster 4 0 R >> >> /Contents ${6 + i * 2} 0 R >>`,
      `<< /Length ${contents.length} >>\nstream\n${contents}\nendstream`,
    );
  }
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((body, i) => {
    const position = pdf.length;
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return `${String(position).padStart(10, "0")} 00000 n \n`;
  });
  const xref = pdf.length, count = objects.length + 1;
  pdf += `xref\n0 ${count}\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new File([pdf], "图文资料.pdf", { type: "application/pdf" });
}
