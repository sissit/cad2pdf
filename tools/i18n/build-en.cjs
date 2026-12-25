#!/usr/bin/env node
// Builds index.html (English, served at /) from zh.html (Chinese, served at /zh/): the same page with its English text written
// into the HTML, so search engines index an English version at its own address.
// zh.html is the one source; run this after every change to it:
//   node tools/i18n/build-en.cjs
"use strict";
const fs = require("fs"), path = require("path");
const ROOT = path.join(__dirname, "..", "..");
let s = fs.readFileSync(path.join(ROOT, "zh.html"), "utf8");

// The page's own strings (the STR object in its script).
const a = s.indexOf("const STR = {"), b = s.indexOf("\n  };", a);
const STR = new Function("return " + s.slice(a + "const STR = ".length, b + 4))();
const en = STR.en, zh = STR.zh;
const esc = (x) => String(x).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const attr = (x) => esc(x).replace(/"/g, "&quot;");
const must = (from, to) => { if (!s.includes(from)) throw new Error("not found: " + from.slice(0, 80)); s = s.split(from).join(to); };

// <head>
must('<html lang="zh-CN">', '<html lang="en">');
s = s.replace(/<meta name="description" content="[^"]*">/, `<meta name="description" content="${attr("Free online DWG to PDF converter: turn AutoCAD DWG and DXF drawings into PDF, one page per title block, color or black and white, ARCH D 24×36 and other sheet sizes, sharp vector output. Files are converted in your browser and never uploaded.")}">`);
must('<link rel="canonical" href="https://5cad2pdf.com/zh/">', '<link rel="canonical" href="https://5cad2pdf.com/">');
must('<meta property="og:url" content="https://5cad2pdf.com/zh/">', '<meta property="og:url" content="https://5cad2pdf.com/">');
s = s.replace(/<meta property="og:title" content="[^"]*">/, '<meta property="og:title" content="DWG to PDF Converter – Free, Online · cad2pdf">');
s = s.replace(/<meta property="og:description" content="[^"]*">/, '<meta property="og:description" content="Convert AutoCAD DWG / DXF drawings to PDF in your browser: one page per title block, sharp vector output, nothing uploaded.">');
must('<meta property="og:locale" content="zh_CN">\n<meta property="og:locale:alternate" content="en_US">', '<meta property="og:locale" content="en_US">\n<meta property="og:locale:alternate" content="zh_CN">');
s = s.replace(/<meta property="og:image:alt" content="[^"]*">/, '<meta property="og:image:alt" content="DWG to PDF converter · 5cad2pdf.com">');
s = s.replace(/<title>[^<]*<\/title>/, `<title>${esc(en.docTitle)}</title>`);
// Structured data (one JSON-LD @graph): the same graph at the English addresses, in English; FAQ questions from STR
let ld = 0;
s = s.replace(/<script type="application\/ld\+json">(\{"@context":"https:\/\/schema.org","@graph".*?)<\/script>/s, (m, j) => {
  ld++;
  const d = JSON.parse(j.split("https://5cad2pdf.com/zh/").join("https://5cad2pdf.com/"));
  for (const n of d["@graph"]) {
    const t = [].concat(n["@type"]);
    if (n.inLanguage) n.inLanguage = "en";
    if (t.includes("WebPage")) {
      n.name = en.docTitle;
      for (const q of n.mainEntity || []) {
        const k = Object.keys(zh).find(k => /^q\d+$/.test(k) && zh[k] === q.name);
        if (!k) throw new Error("FAQ question without English: " + q.name);
        q.name = en[k]; q.acceptedAnswer.text = en["a" + k.slice(1)];
      }
    }
    if (t.includes("BreadcrumbList")) n.itemListElement[0].name = "DWG to PDF";
    if (t.includes("WebApplication")) Object.assign(n, {
      alternateName: "DWG to PDF",
      description: "Free in-browser converter from AutoCAD DWG and DXF drawings to PDF. Pages per drawing frame, color or black and white, vector output. Files are not uploaded.",
      featureList: [
        "DWG (R13 to latest) and DXF to PDF",
        "Sheet sizes: 24 × 36 in (ARCH D), 36 × 48 in (ARCH E), 18 × 24 in (ARCH C), 11 × 17 in (Tabloid), 8.5 × 11 in (Letter), A1, A3",
        "One page per drawing frame (like plotting each title block in AutoCAD)",
        "Plot the layouts: one page per layout, with its title block and viewports",
        "Select print area: print just part of a drawing, one page per box (like AutoCAD's Window plot)",
        "Color, deep color (bright yellow, green and cyan darkened for print) or black & white",
        "Vector or image output",
        "Several files at once, or a ZIP of drawings: one PDF each (ZIP) or merged into one PDF",
        "Files stay in your browser, nothing is uploaded"],
    });
  }
  return '<script type="application/ld+json">' + JSON.stringify(d) + "</script>";
});
if (ld !== 1) throw new Error("JSON-LD @graph block not found in zh.html");

// <body>: every translated element gets its English text
let n = 0;
s = s.replace(/(<([a-z0-9]+)\b[^>]*\bdata-i18n="(\w+)"[^>]*>)([^<]*)(<\/\2>)/g, (m, open, tag, k, text, close) => {
  if (!(k in en)) throw new Error("no English for " + k);
  n++; return open + esc(en[k]) + close;
});
s = s.replace(/(data-i18n-ph="(\w+)"[^>]*?placeholder=")[^"]*"/g, (m, pre, k) => pre + attr(en[k]) + '"');
s = s.replace(/<([a-z]+)([^>]*)data-i18n-aria="(\w+)"/g, (m, tag, rest, k) => `<${tag}${rest}data-i18n-aria="${k}" aria-label="${attr(en[k])}"`);
s = s.replace(/(<a [^>]*)href="([^"]*)" data-path="([^"]*)"/g, (m, pre, href, p) => `${pre}href="${p}" data-path="${p}"`);

s = s.split("https://5cad2pdf.com/og.png").join("https://5cad2pdf.com/og-en.png");
fs.writeFileSync(path.join(ROOT, "index.html"), s);
console.log("wrote index.html,", n, "texts in English");
