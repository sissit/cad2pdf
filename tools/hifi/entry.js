// cad2pdf high-fidelity renderer: opens a drawing in the mlightcad viewer
// (hidden) and renders any WCS box into a TILE x TILE canvas. setPass() shows
// either the linework or the text, so the page can thicken lines to the plot
// line weight without smearing text.
import { AcApDocManager, AcApFontUtil, LIBREDWG_PARSER_WORKER_FILE, MTEXT_RENDERER_WORKER_FILE, collectTextStyleFontNames } from '@mlightcad/cad-simple-viewer';
import { AcCmEventManager, acdbHostApplicationServices, AcDbArcAlignedText, AcDbBlockReference, AcDbDatabaseConverterManager, AcDbDimension, AcDbEntity, AcDbHatch, AcDbLeader, AcDbFileType, AcDbMLeader, AcDbMText, AcDbOle2Frame, AcDbPolyline, AcDbRasterImage, AcDbRenderingCache, AcDbTable, AcDbText, AcDbViewport } from '@mlightcad/data-model';
import { AcGeArea2d, AcGeBox2d, AcGePoint2d, AcGePoint3d, AcGePolyline2d } from '@mlightcad/geometry-engine';
import polybool from '@velipso/polybool';
import { AcDbLibreDwgConverter } from '@mlightcad/libredwg-converter';

// An entity read from a file with no linetype, linetype scale, lineweight or colour of its own is
// ByLayer (scale 1) - that is what a missing group code means. The viewer filled such gaps from the
// drawing's "current" settings for new objects instead ($CELTYPE, $CELTSCALE, $CELWEIGHT,
// $CECOLOR), so a drawing saved with the current linetype set to DASH drew every wall, table and
// frame dashed (and a CELTSCALE of 0.1 shrank the dashes to dots).
{
  const P = AcDbEntity && AcDbEntity.prototype, orig = P && P.resolveEffectiveProperties;
  if (orig && !orig.__cad2pdf) {
    P.resolveEffectiveProperties = function () {
      try {
        if (this._lineType == null) this.lineType = 'ByLayer';
        if (this._linetypeScale == null) this._linetypeScale = 1;
        if (this._lineWeight == null) this._lineWeight = -1;      // ByLayer
        if (this._color == null) this._colorIsByLayerDefault = true;
      } catch (e) { /* leave it to the viewer */ }
      return orig.apply(this, arguments);
    };
    P.resolveEffectiveProperties.__cad2pdf = true;
  }
  // Same for TEXT: a missing vertical alignment (group 73) means baseline, not middle.
  const T = AcDbText && AcDbText.prototype, din = T && T.dxfInFields;
  if (din && !din.__cad2pdf) {
    T.dxfInFields = function () { try { if (this.constructor === AcDbText) this._verticalModel = 0; } catch (e) { /* */ } return din.apply(this, arguments); };
    T.dxfInFields.__cad2pdf = true;
  }
}

const TILE = 2048;
let mgr = null, host = null, hook = null;

// A DWG the usual reader could not open but the page's backup reader could (see dwgToSvg in
// index.html) arrives here already parsed; use that instead of parsing it again with the reader
// that fails on it.
let preParsed = null;

// While a drawing opens, the viewer draws each entity as the reader adds it. The fixes in open()
// then change entities and the whole drawing is drawn again, so every drawing was drawn twice
// (36 of the 88 seconds a 12 MB, 40-sheet set took to open). Entities added during the open are
// not drawn; open() draws everything once, after the fixes.
let holdDrawing = false;
{
  const P = AcCmEventManager && AcCmEventManager.prototype, d = P && P.dispatch;
  if (d && !d.__cad2pdf) {
    P.dispatch = function (e) {
      if (holdDrawing && e && e.entity && e.database && e.database.events && this === e.database.events.entityAppended) return;
      return d.apply(this, arguments);
    };
    P.dispatch.__cad2pdf = true;
  }
}
function preParsedConverter(conv) {
  // Dynamic-block metadata (the dictionaries behind a dynamic block's grips and parameters) is
  // only needed to edit such blocks; the drawing itself uses the blocks' resolved geometry. The
  // viewer's import of it is quadratic in dictionary size and took 27 of the 30 seconds needed
  // to open a 16 MB sheet set, so it is skipped.
  if (typeof conv.processDynBlockMetadata === 'function') conv.processDynBlockMetadata = () => {};
  const parse = conv.parse.bind(conv);
  conv.parse = async (data, timeout) => {
    const p = preParsed;
    if (p && data && data.byteLength === p.len) {
      preParsed = null;
      // Same shape as the parser worker's answer: convertEx gives { database, stats }.
      const ex = p.ex;
      return ex && ex.database ? { model: ex.database, data: ex.stats } : ex;
    }
    return parse(data, timeout);
  };
  return conv;
}
function setup(opts) {
  if (mgr) return mgr;
  const base = opts.assetBase;
  const dwgParser = base + 'workers/' + LIBREDWG_PARSER_WORKER_FILE;
  AcDbDatabaseConverterManager.instance.register(AcDbFileType.DWG,
    preParsedConverter(new AcDbLibreDwgConverter({ convertByEntityType: false, useWorker: true, parserWorkerUrl: dwgParser })));
  host = document.createElement('div');
  // Off-screen but laid out, so WebGL keeps a real drawing surface.
  host.style.cssText = `position:fixed;left:-${TILE + 100}px;top:0;width:${TILE}px;height:${TILE}px;overflow:hidden;pointer-events:none;`;
  host.setAttribute('aria-hidden', 'true');
  document.body.appendChild(host);
  mgr = AcApDocManager.createInstance({
    container: host, width: TILE, height: TILE, autoResize: false,
    baseUrl: opts.fontBase,
    webworkerFileUrls: { dwgParser, mtextRender: base + 'workers/' + MTEXT_RENDERER_WORKER_FILE }
  });
  // Copy the canvas right after each WebGL render (drawing buffer is not preserved).
  const r = mgr.curView.renderer;
  const orig = r.render.bind(r);
  r.render = (scene, camera) => {
    const res = orig(scene, camera);
    if (hook) { const h = hook; hook = null; try { h(r.domElement); } catch (e) { console.error(e); } }
    return res;
  };
  return mgr;
}

// ---- Hatches with several boundary loops ----
// AutoCAD fills alternately from the outer loop inwards (even-odd), and leaves a "text box"
// island (a loop drawn around text that cuts across the others) empty. The viewer pairs loops
// by nesting and hands them to a triangulator that drops shapes whose islands touch the outer
// edge (logo bands, crescents), so such fills vanished. Here the loops are combined with
// polygon boolean operations instead: even-odd over the ordinary loops, minus crossing boxes,
// then regrouped into outer loops with holes.
const ptIn = (pt, poly) => {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a[1] > pt[1]) !== (b[1] > pt[1]) && pt[0] < (b[0] - a[0]) * (pt[1] - a[1]) / (b[1] - a[1]) + a[0]) c = !c;
  }
  return c;
};
const boxOf = (pts) => pts.reduce((b, p) => [Math.min(b[0], p[0]), Math.min(b[1], p[1]), Math.max(b[2], p[0]), Math.max(b[3], p[1])], [Infinity, Infinity, -Infinity, -Infinity]);
const overlaps = (a, b) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
const boxArea = (b) => (b[2] - b[0]) * (b[3] - b[1]);
const straddles = (p, q) => {
  let inside = 0, n = 0; const step = Math.max(1, Math.floor(p.length / 64));
  for (let k = 0; k < p.length; k += step) { n++; if (ptIn(p[k], q)) inside++; }
  return inside > 0 && inside < n;
};
function evenOddAreas(loops) {
  const polys = [];
  let total = 0;
  for (const loop of loops) {
    const pts = (loop.tessellate ? loop.tessellate({}) : loop.getPoints(64)).map(p => [p.x, p.y]);
    if (pts.length < 3) return null;
    total += pts.length; polys.push(pts);
  }
  if (polys.length < 2 || polys.length > 60 || total > 30000) return null;
  const boxes = polys.map(boxOf);
  // In each pair of loops that cut across each other, the smaller one is a text box.
  const box = new Set();
  for (let i = 0; i < polys.length; i++) for (let j = i + 1; j < polys.length; j++)
    if (overlaps(boxes[i], boxes[j]) && (straddles(polys[i], polys[j]) || straddles(polys[j], polys[i])))
      box.add(boxArea(boxes[i]) < boxArea(boxes[j]) ? i : j);
  const shape = (pts) => ({ regions: [pts], inverted: false });
  let acc = null;
  polys.forEach((p, i) => { if (!box.has(i)) acc = acc ? polybool.xor(acc, shape(p)) : shape(p); });
  if (!acc) return null;
  box.forEach((i) => { acc = polybool.difference(acc, shape(polys[i])); });
  const regs = acc.regions.filter(r => r.length >= 3);
  if (!regs.length) return [];
  const depth = regs.map((r, i) => regs.reduce((d, o, k) => d + (k !== i && ptIn(r[0], o) ? 1 : 0), 0));
  const toLoop = (r) => new AcGePolyline2d(r.map(p => new AcGePoint2d(p[0], p[1])), true);
  const areas = [];
  regs.forEach((r, i) => {
    if (depth[i] % 2) return;
    const area = new AcGeArea2d();
    area.add(toLoop(r));
    regs.forEach((h, k) => { if (depth[k] === depth[i] + 1 && ptIn(h[0], r)) area.add(toLoop(h)); });
    areas.push(area);
  });
  return areas;
}
const origBuildAreas = AcDbHatch.prototype.buildAreasFromLoops;
AcDbHatch.prototype.buildAreasFromLoops = function () {
  if (this._areasFromLoopsCache != null) return this._areasFromLoopsCache;
  let areas = null;
  try { areas = this._geo && this._geo.loops && this._geo.loops.length > 1 ? evenOddAreas(this._geo.loops) : null; } catch (err) { areas = null; }
  if (areas) { this._areasFromLoopsCache = areas; return areas; }
  return origBuildAreas.call(this);
};

const frame = () => new Promise((res) => requestAnimationFrame(() => res()));

// AutoCAD rule: ByLayer contents on layer "0" inside a block take the layer of the INSERT.
// The viewer applies this only when layer 0 is ACI 7, so drawings whose layer 0 is another
// color (often 8, grey) show fixtures and equipment grey. Apply the rule in the database:
// every block inserted on exactly one layer gets its layer-0 contents moved to that layer.
// A block inserted on a frozen layer is hidden as a whole, whatever layers its contents are on.
// The viewer only hid the contents that were themselves on frozen layers, so legend symbols kept
// on a frozen layer in a title block showed up on the sheet.
function hideFrozenInserts(db) {
  const layers = db.tables.layerTable, frozen = new Set();
  for (const L of layers.newIterator()) { try { if (L.isFrozen) frozen.add(L.name); } catch (e) { /* */ } }
  if (!frozen.size) return 0;
  let n = 0;
  for (const rec of db.tables.blockTable.newIterator()) for (const e of rec.newIterator()) {
    if (e.blockName != null && frozen.has(e.layer)) { try { e.visibility = false; e.__hidden = true; n++; } catch (x) { /* */ } }
  }
  return n;
}

function inheritLayer0(db) {
  const bt = db.tables.blockTable;
  const layersOf = new Map();
  const visit = (record, inherited, depth) => {
    if (!record || depth > 8) return;
    for (const e of record.newIterator()) {
      if (e.blockName == null) continue;
      const eff = e.layer === '0' && inherited ? inherited : e.layer;
      let s = layersOf.get(e.blockName);
      if (!s) layersOf.set(e.blockName, s = new Set());
      if (s.has(eff)) continue;
      s.add(eff);
      visit(e.blockTableRecord || bt.getAt(e.blockName), eff, depth + 1);
    }
  };
  visit(bt.modelSpace, null, 0);
  let moved = 0;
  for (const [name, set] of layersOf) {
    if (set.size !== 1) continue;                 // inserted on several layers: leave as is
    const L = [...set][0];
    if (L === '0') continue;
    const rec = bt.getAt(name);
    if (!rec) continue;
    for (const e of rec.newIterator()) if (e.layer === '0') { e.layer = L; moved++; }
  }
  // Attributes on layer 0 belong to their INSERT's layer too. The viewer otherwise draws them in
  // the INSERT layer's color even when they carry their own (wire counts came out green, not black).
  const fixAttrs = (record, depth) => {
    if (!record || depth > 8) return;
    for (const e of record.newIterator()) {
      if (typeof e.attributeIterator !== 'function') continue;
      // Text style the reader could not resolve: take the one its definition (ATTDEF) uses.
      let defs = null;
      for (const a of e.attributeIterator()) {
        if (a.layer === '0' && e.layer !== '0') { a.layer = e.layer; moved++; }
        if (!a.styleName && e.blockName != null) {
          if (!defs) {
            defs = new Map();
            const r = e.blockTableRecord || bt.getAt(e.blockName);
            if (r) for (const d of r.newIterator()) if (d.tag != null && d.styleName && d.constructor !== e.constructor) defs.set(d.tag, d.styleName);
          }
          const st = defs.get(a.tag);
          if (st) { try { a.styleName = st; moved++; } catch (err) { /* read-only: keep the default */ } }
        }
      }
    }
  };
  fixAttrs(bt.modelSpace, 0);
  for (const rec of bt.newIterator()) if (rec !== bt.modelSpace) fixAttrs(rec, 1);
  return moved;
}


async function renderOnce(view) {
  // The viewer paints a small X/Y axes icon in the corner of every frame; in the image output
  // it showed up as an "L" at each tile corner. Switch it off.
  try {
    const lv = view.activeLayoutView, g = lv && lv._axesGizmo;
    if (g && !g.__off) { g.update = () => {}; g.__off = true; }
  } catch (e) { /* no gizmo */ }
  return new Promise((resolve) => {
    hook = resolve;
    view.isDirty = true;
    // Safety net: if no render happens within 3 s, resolve with the canvas as is.
    setTimeout(() => { if (hook === resolve) { hook = null; resolve(view.renderer.domElement); } }, 3000);
  });
}

// Wide polylines (a width set) are drawn as filled bands, and the viewer ignores their line type,
// so dashed wide wires came out solid. Cut each one into its dashes, as AutoCAD plots it.
function dashWidePolylines(db) {
  const bt = db.tables.blockTable, ltt = db.tables.linetypeTable, lyt = db.tables.layerTable;
  const ltscale = db.ltscale > 0 ? db.ltscale : 1;
  const dashesOf = new Map();
  const dashes = (name) => {
    if (!name || /^(bylayer|byblock|continuous)$/i.test(name)) return null;
    if (dashesOf.has(name)) return dashesOf.get(name);
    let r = null;
    try {
      const rec = ltt.getAt(name), pat = rec && rec.linetype && rec.linetype.pattern;
      if (pat && pat.length >= 2) {
        const el = pat.map(e => e.elementLength);
        if (el.some(v => v < 0) && el.some(v => v > 0)) r = el;
      }
    } catch (e) { /* unknown line type: leave the polyline alone */ }
    dashesOf.set(name, r);
    return r;
  };
  let n = 0;
  for (const rec of bt.newIterator()) {
    const add = [], drop = [];
    for (const p of rec.newIterator()) {
      if (!(p instanceof AcDbPolyline) || !p._geo) continue;
      const V = p._geo.vertices;
      if (!V || V.length < 2) continue;
      if (!V.some(v => (v.startWidth || 0) > 0 || (v.endWidth || 0) > 0)) continue;
      let lt = p.lineType;
      if (!lt || /^bylayer$/i.test(lt)) { const L = lyt.getAt(p.layer); lt = L && L.linetype; }
      const el = dashes(lt);
      if (!el) continue;
      const k = ltscale * (p.linetypeScale > 0 ? p.linetypeScale : 1);
      const segs = [];
      const cnt = p.closed ? V.length : V.length - 1;
      for (let i = 0; i < cnt; i++) segs.push([V[i], V[(i + 1) % V.length]]);
      const pieces = [];
      for (const [a, b] of segs) {
        // Points along this segment (an arc when it has a bulge), with distance and width.
        const w0 = Math.max(0, a.startWidth || 0), w1 = Math.max(0, a.endWidth || 0);
        const pts = [];
        if (a.bulge) {
          const dx = b.x - a.x, dy = b.y - a.y, f = (1 - a.bulge * a.bulge) / (4 * a.bulge);
          const cx = (a.x + b.x) / 2 - dy * f, cy = (a.y + b.y) / 2 + dx * f;
          const r = Math.hypot(a.x - cx, a.y - cy), a0 = Math.atan2(a.y - cy, a.x - cx), sw = 4 * Math.atan(a.bulge);
          const m = Math.max(4, Math.ceil(Math.abs(sw) / (Math.PI / 32)));
          for (let i = 0; i <= m; i++) pts.push({ x: cx + r * Math.cos(a0 + sw * i / m), y: cy + r * Math.sin(a0 + sw * i / m) });
        } else pts.push({ x: a.x, y: a.y }, { x: b.x, y: b.y });
        const cum = [0];
        for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y));
        const len = cum[cum.length - 1];
        const at = (s) => {
          let i = 1; while (i < cum.length - 1 && cum[i] < s) i++;
          const t = cum[i] > cum[i - 1] ? (s - cum[i - 1]) / (cum[i] - cum[i - 1]) : 0;
          return { x: pts[i - 1].x + (pts[i].x - pts[i - 1].x) * t, y: pts[i - 1].y + (pts[i].y - pts[i - 1].y) * t, w: w0 + (w1 - w0) * (len > 0 ? s / len : 0) };
        };
        const run = (s0, s1) => {               // the path from s0 to s1, corners included
          const r = [at(s0)];
          for (let i = 1; i < cum.length - 1; i++) if (cum[i] > s0 && cum[i] < s1) r.push(at(cum[i]));
          r.push(at(s1));
          return r;
        };
        const total = el.reduce((t, v) => t + Math.abs(v), 0) * k;
        if (!(len > 0) || total <= 0 || len < total) { pieces.push(run(0, len)); continue; }  // too short: solid
        // The pattern restarts at each vertex (AutoCAD's default for polylines).
        let d = 0, j = 0;
        while (d < len) {
          const e = Math.min(len, d + Math.max(Math.abs(el[j]) * k, len * 1e-6));
          if (el[j] >= 0) pieces.push(run(d, e));
          d = e; j = (j + 1) % el.length;
        }
      }
      for (const pc of pieces) {
        const q = new AcDbPolyline();
        pc.forEach((v, i) => { const nx = pc[i + 1] || v; q.addVertexAt(i, new AcGePoint2d(v.x, v.y), 0, v.w, nx.w); });
        q.layer = p.layer; q.color = p.color; q.lineWeight = p.lineWeight; q.lineType = 'Continuous';
        if (p.elevation) q.elevation = p.elevation;
        if (p.normal) q.normal = p.normal;
        add.push(q);
      }
      drop.push(p.objectId);
      n++;
    }
    if (add.length) { rec.appendEntity(add); rec.removeEntity(drop); }
  }
  return n;
}

// Text and blocks set at a height (elevation) above the drawing plane fell outside the plotted
// view and went missing (a "NOTES:" heading at z = 266). A plan is plotted flat: put them on z = 0.
function flattenElevation(db) {
  let n = 0;
  const flat = (p) => p && p.z && isFinite(p.z) ? { x: p.x, y: p.y, z: 0 } : null;
  for (const rec of db.tables.blockTable.newIterator()) for (const x of rec.newIterator()) {
    try {
      if (x instanceof AcDbMText) { const q = flat(x.location); if (q) { x.location = q; n++; } }
      else if ('position' in x && (x instanceof AcDbText || typeof x.attributeIterator === 'function')) {
        const q = flat(x.position); if (q) { x.position = new AcGePoint3d(q.x, q.y, 0); n++; }
        // Left/baseline text is placed by its insertion point; the alignment point is ignored.
        // Files often carry a stale one (0,0,elevation), which put such text at the drawing origin.
        if (x instanceof AcDbText && x.hasAlignmentPoint && !x.horizontalMode && !x.verticalMode) { x.hasAlignmentPoint = false; n++; }
        else if (x instanceof AcDbText && x.hasAlignmentPoint) { const a = flat(x.alignmentPoint); if (a) { x.alignmentPoint = new AcGePoint3d(a.x, a.y, 0); n++; } }
      }
    } catch (e) { /* leave it */ }
  }
  return n;
}

// A page is one capture of model space, or (a paper-space layout) several: the sheet itself, then
// one per viewport, each with its own box, scale, place on the page and clip.
const partsOf = (o) => o.parts && o.parts.length ? o.parts : [{ box: o.box, ox: o.ox, oy: o.oy, s: o.s, clip: o.clip }];
let placedRefs = [], placedKey = '[]', vpHiddenKey = '';

// Layers frozen in a layout viewport (VP freeze) are left out of what that viewport shows.
async function hideLayers(names) {
  const key = (names || []).slice().sort().join('\n');
  if (key === vpHiddenKey) return;
  vpHiddenKey = key;
  const set = new Set(names || []), db = mgr.curDocument.database;
  for (const rec of db.tables.blockTable.newIterator()) for (const x of rec.newIterator()) {
    const h = set.has(x.layer);
    if (h) { x.__vpHidden = true; if (x.visibility !== false) x.visibility = false; }
    else if (x.__vpHidden) { x.__vpHidden = false; if (!x.__hidden) x.visibility = true; }
  }
  applyPass(db, pass);
  AcDbRenderingCache.instance.clear(); await redraw(mgr); await settle(mgr.curView);
}

// Font names a drawing uses: its text styles' fonts, and faces named inside notes (MTEXT \\fSimHei|b1;).
function drawingFontNames(db) {
  const names = new Set(collectTextStyleFontNames(db));
  for (const rec of db.tables.blockTable.newIterator()) for (const x of rec.newIterator()) {
    if (!(x instanceof AcDbMText)) continue;
    const c = x.contents;
    if (typeof c !== 'string' || c.indexOf('\\f') < 0 && c.indexOf('\\F') < 0) continue;
    for (const m of c.matchAll(/\\[fF]([^|;\\]+)/g)) names.add(m[1].trim());
  }
  return [...names].filter(Boolean);
}

async function toModelSpace(view, db) {
  const ms = db.tables.blockTable.modelSpace.objectId;
  if (!ms || view.activeLayoutBtrId === ms) return false;
  try {
    acdbHostApplicationServices().layoutManager.setCurrentLayoutBtrId(ms, db);
    await view.waitUntilIdle(120000);
  } catch (e) { /* stay where we are */ }
  return view.activeLayoutBtrId === ms;
}

// "\\" in MTEXT is a literal backslash. The text worker takes "\\" followed by text for the start of
// a network path and escapes every later backslash, so the rest of the note (its \P, \H, \p codes)
// came out as raw text. Write the literal backslash as a full-width one (U+FF3C), which looks the same.
function literalBackslashes(db) {
  let n = 0;
  for (const rec of db.tables.blockTable.newIterator()) for (const x of rec.newIterator()) {
    if (!(x instanceof AcDbMText)) continue;
    const c = x.contents;
    if (typeof c !== 'string' || c.indexOf('\\\\') < 0) continue;
    try { x.contents = c.replace(/\\\\/g, '\\U+FF3C'); n++; } catch (e) { /* leave */ }
  }
  return n;
}

// MTEXT paragraph codes come in two forms. "\pxi-2,l2,t4;" (extended) counts indents and tabs in
// text heights; the older "\pi-52.9,l52.9,t22.6;" counts them in drawing units. The text worker
// only knows the first, so old-form notes had their text pushed far to the right. Rewrite the old
// form as the extended one.
function paragraphUnits(db) {
  let n = 0;
  for (const rec of db.tables.blockTable.newIterator()) for (const x of rec.newIterator()) {
    if (!(x instanceof AcDbMText)) continue;
    const c = x.contents, h = x.height;
    if (typeof c !== 'string' || !(h > 0) || !/\\p(?!x)[^;]*\d/.test(c)) continue;
    const fix = c.replace(/\\p(?!x)([^;\\{}]*);/g, (all, body) => {
      if (!/\d/.test(body)) return all;
      const out = body.split(',').map(tok => {
        const m = tok.match(/^([a-z]*)(-?\d*\.?\d+)$/i);
        if (!m) return tok;
        const v = parseFloat(m[2]) / h;
        return m[1] + (Math.round(v * 1e5) / 1e5);
      }).join(',');
      return '\\px' + out + ';';
    });
    if (fix !== c) { try { x.contents = fix; n++; } catch (e) { /* leave */ } }
  }
  return n;
}

// MTEXT written as one block of {\H0.5x; ...} (smaller lettering than the entity height): the
// viewer spaces lines and indents by the entity height, so such notes came out with double line
// gaps and ran past their frame. Make the scaled height the entity height instead.
function flattenMTextHeight(db) {
  let n = 0;
  for (const rec of db.tables.blockTable.newIterator()) for (const x of rec.newIterator()) {
    if (!(x instanceof AcDbMText)) continue;
    const c = x.contents;
    if (typeof c !== 'string' || c.indexOf('\\H') < 0) continue;
    const m = c.match(/^((?:\\p[^;]*;)?)\{\\H([0-9.]+)x;([\s\S]*)\}$/);
    if (!m || /\\H/.test(m[3])) continue;
    const f = parseFloat(m[2]);
    if (!(f > 0.05 && f < 20) || !(x.height > 0)) continue;
    // Paragraph indents count in entity heights: keep them the same width on paper.
    const para = m[1].replace(/([ilrba])(-?[0-9.]+)/g, (all, k, v) => k + (parseFloat(v) / f).toFixed(5).replace(/\.?0+$/, ''));
    try { x.height = x.height * f; x.contents = para + '{' + m[3] + '}'; n++; } catch (e) { /* leave as is */ }
  }
  return n;
}

// Common Latin TrueType faces we don't ship (Swiss 721, Helvetica, Calibri...): draw them with
// Arial, a sans face, rather than the default Song-style fallback.
const LATIN_TTF = /^(swis(s|721)\w*|arial(bd|bi|i|n|nb|nbi|ni)|ariblk|helv\w*|calibri\w*|segoeui\w*|frank\w*|trebuc\w*|tahomabd|aptos(?![ -]?(serif|mono))[\w -]*)(\.ttf)?$/i;
// Bold faces are left alone: the site ships Arimo Bold under these names (see build.js).
const LATIN_BOLD = /^(arialbd|arialbi|arialnb|ariblk|swissb|swisseb|swissbi|swisscb|swissbo|swissek|swissebi|calibrib|segoeuib|trebucbd|tahomabd|aptos[ -]?(semibold|bold|extrabold|black)[\w -]*)(\.ttf)?$/i;
function mapLatinFonts(db) {
  let n = 0;
  for (const rec of db.tables.textStyleTable.newIterator()) {
    const f = String(rec.fileName || '').replace(/^.*[\\/]/, '');
    let to = null;
    if (!f || f === rec.name && /\$/.test(f)) {
      // A TrueType style that names its face only in the style name, as PDF-to-DWG converters
      // write them ("Arial$001H0", "Times New Roman$001H0", "BookmanOldStyle$001H0"): AutoCAD
      // draws that face. The viewer takes the style name for the font file, which was then
      // treated as a missing SHX font and drawn in simplex.
      const face = String(rec.name || '').replace(/\$.*$/, '').toLowerCase().replace(/[\s_-]+/g, '');
      to = /^(arial|helvetica|swiss|calibri|segoeui|tahoma|verdana|aptos)/.test(face) ? 'arial.ttf'
        : /^(times|bookman|georgia|garamond|cambria|palatino|bookantiqua|century|dutch)/.test(face) ? 'times.ttf'
        : /^(courier|consolas|lucidaconsole)/.test(face) ? 'cour.ttf' : null;
      if (to) { try { rec.fileName = to; n++; } catch (e) { /* keep */ } }
      continue;
    }
    if (LATIN_TTF.test(f) && !LATIN_BOLD.test(f)) to = 'arial.ttf';
    else {
      // Chinese face names (often with a leading "@" or "-" for vertical text) for faces we have.
      const k = f.replace(/^[@-]+/, '').replace(/\.(ttf|ttc|otf)$/i, '').replace(/[_\s-]?(gb2312|gbk)$/i, '');
      to = CJK_FACES[k] || CJK_FACES[k.toLowerCase()] || null;
    }
    if (!to && f) {
      // A font we don't have at all. AutoCAD swaps a missing SHX font for simplex (its FONTALT
      // default); do the same, rather than the Song-style TrueType fallback, which turned plain
      // survey lettering into a serif face. An unknown Latin TrueType face gets Arial.
      const base = f.replace(/\.(shx|ttf|ttc|otf)$/i, '');
      let known = true;
      try { known = !!AcApFontUtil.findFontInfoByName(base); } catch (e) { /* catalog not ready: leave it */ }
      if (!known) {
        if (/\.shx$/i.test(f) || !/\./.test(f)) to = 'simplex.shx';
        else if (/\.(ttf|otf)$/i.test(f) && /^[\x20-\x7e]+$/.test(f)) to = 'arial.ttf';
      }
    }
    // A font named with its folder, as old drawings do ("C:\\ACADWIN\\FONTS\\SIMPLEX"): AutoCAD
    // looks the file up by name, so do the same instead of reporting it missing.
    if (!to && f && f !== String(rec.fileName || '')) to = f;
    if (to && to !== String(rec.fileName || '')) { try { rec.fileName = to; n++; } catch (e) { /* keep */ } }
  }
  return n;
}
const CJK_FACES = { '宋体': 'simsun', '新宋体': 'simsun', 'simsun': 'simsun', 'nsimsun': 'simsun', '黑体': 'simhei', 'simhei': 'simhei',
  '楷体': 'simkai', 'simkai': 'simkai', 'kaiti': 'simkai', '仿宋': 'simfang', 'simfang': 'simfang', 'fangsong': 'simfang',
  '微软雅黑': 'msyh', 'microsoft yahei': 'msyh', 'msyh': 'msyh' };

// AutoCAD draws a LEADER in its dimension style's dimension-line color (DIMCLRD) when that is
// set; the viewer uses the entity color instead, so leaders came out black instead of green.
function leaderDimColors(db) {
  const styles = db.tables.dimStyleTable;
  const find = (key) => {
    if (!key) return undefined;
    let s = styles.getAt ? styles.getAt(key) : undefined;
    if (!s) for (const rec of styles.newIterator()) if (rec.objectId === key || rec.name === key) { s = rec; break; }
    return s;
  };
  // DIMCLRD may arrive as an ACI number or as LibreDWG's raw color (method 0xC3 = ACI in the low byte).
  const aci = (v) => typeof v === 'number' ? v
    : v && typeof v === 'object' && (v.method === 195 || v.method === 0xC3) ? (v.rgb & 0xff) : undefined;
  // Leaders whose style was not read fall back to the style most dimensions use, then the current one.
  const usage = new Map();
  for (const rec of db.tables.blockTable.newIterator()) for (const x of rec.newIterator())
    if (x instanceof AcDbDimension && x.dimensionStyleName) usage.set(x.dimensionStyleName, (usage.get(x.dimensionStyleName) || 0) + 1);
  const common = [...usage.entries()].sort((p, q) => q[1] - p[1]).map(p => p[0])[0];
  const current = find(common) || find(db.dimstyle);
  let n = 0;
  for (const rec of db.tables.blockTable.newIterator()) for (const x of rec.newIterator()) {
    if (!(x instanceof AcDbLeader)) continue;
    const s = find(x.dimensionStyle) || current;
    const ci = s && aci(s.dimclrd);
    if (!(ci >= 1 && ci <= 255)) continue;
    const c = x.color.clone(); c.colorIndex = ci; x.color = c; n++;
  }
  return n;
}

// Text-like entities: drawn unthickened (AutoCAD does not apply plot lineweight to TrueType text).
// Tables and multileaders go with the text because their text cannot be separated from them.
const isText = (x) => x instanceof AcDbText || x instanceof AcDbMText || x instanceof AcDbArcAlignedText
  || x instanceof AcDbTable || x instanceof AcDbMLeader
  // Solid fills have no plot lineweight; thickening them closes the thin white gaps in logos.
  || (x instanceof AcDbHatch && x.isSolidFill);

let pass = 'all';
function applyPass(db, mode) {
  let n = 0;
  const set = (x) => {
    if (x.__hidden || x.__vpHidden) return;
    const want = mode === 'all' || (isText(x) === (mode === 'text'));
    if (x.visibility !== want) { x.visibility = want; n++; }
  };
  for (const rec of db.tables.blockTable.newIterator()) {
    for (const x of rec.newIterator()) {
      if (x.__hidden || x.__vpHidden) continue;   // hidden in the drawing itself (or in this viewport): stays hidden
      if (x instanceof AcDbDimension) {
        // Dimensions draw from their own block (lines + text), which is filtered like any block.
        if (!x.visibility) { x.visibility = true; n++; }
      } else if (x instanceof AcDbBlockReference && !(x instanceof AcDbTable)) {
        // Inserts stay visible in both passes; their contents and attributes are filtered.
        if (!x.visibility) { x.visibility = true; n++; }
        if (typeof x.attributeIterator === 'function') for (const a of x.attributeIterator()) set(a);
      } else set(x);
    }
  }
  return n;
}

// True while the viewer is still converting entities, building glyphs, or has a font-loaded
// redraw queued. Starting another regen then makes the two runs collide.
const busy = (v) => v._numOfEntitiesToProcess > 0 || v._pendingGeometryJobs > 0 || !!v._convertDrainPromise
  || !!v._fontLoadedRedrawTimer || (v._convertQueue && v._convertQueue.length > 0);
// Redraws everything and waits until the database has been replayed to the view. The viewer's
// regen() starts that replay without waiting for it, and the replay hands control back to the
// page between chunks, when the view can look idle: a second redraw could then clear the view
// under the first, and entities still arriving from the first failed with "layer '0' doesn't
// exist", which lost random letters (about one run in four on a 600 KB plumbing sheet).
async function redraw(m) {
  const db = m.curDocument.database;
  m.curView.clear();
  await db.regen();
}

async function settle(view) {
  await frame();
  await view.waitUntilIdle(120000);
  await new Promise((res) => setTimeout(res, 500));   // let any queued auto-fit run first
  await view.waitUntilIdle(120000);
  // Wait until nothing is pending for a short stretch (late font loads trigger redraws).
  const t0 = Date.now(); let quiet = 0;
  while (Date.now() - t0 < 60000 && quiet < 3) {
    await new Promise((res) => setTimeout(res, 200));
    if (busy(view)) { quiet = 0; await view.waitUntilIdle(30000); } else quiet++;
  }
  await frame();
}

// ---- Vector export ----
// Instead of copying pixels, record every draw call the viewer makes for a page and write the same
// geometry as PDF paths: lines as strokes, filled triangles (text glyphs, solid fills) merged into
// outlines, and pattern hatches as their pattern lines clipped to the hatch area. Colors are the
// viewer's own, so the result matches the image output but stays sharp at any zoom.
const glOf = (view) => { const r = view._renderer; return [r.renderer, r._renderer, r].find(x => x && typeof x.renderBufferDirect === 'function'); };

async function captureDraws(box) {
  const view = mgr.curView, R = glOf(view), root = view._scene && view._scene._scene;
  if (!R || !root) throw new Error('vector: renderer internals not found');
  const draws = [];
  const orig = R.renderBufferDirect;
  R.renderBufferDirect = function (camera, scene, geometry, material, object, group) {
    if (scene === root) draws.push({ geometry, material, object, group });
    return orig.apply(this, arguments);
  };
  try {
    const side = Math.max(box.x1 - box.x0, box.y1 - box.y0) * 1.02;
    const cx = (box.x0 + box.x1) / 2, cy = (box.y0 + box.y1) / 2;
    const b = new AcGeBox2d({ x: cx - side / 2, y: cy - side / 2 }, { x: cx + side / 2, y: cy + side / 2 });
    view.zoomTo(b, 1);
    await frame();
    await view.waitUntilIdle(30000);
    view.zoomTo(b, 1);
    await frame();
    draws.length = 0;
    await renderOnce(view);
  } finally { R.renderBufferDirect = orig; }
  return draws;
}

const MIN_PEN = 0.03 / 25.4 * 72;   // finest pen: 0.03 mm, about a hairline on paper
const num = (v) => { const r = Math.round(v * 100) / 100; return (r === 0 ? 0 : r).toString(); };
const rgbOp = (hex, op) => `${num(((hex >> 16) & 255) / 255)} ${num(((hex >> 8) & 255) / 255)} ${num((hex & 255) / 255)} ${op}`;

// Writes one page. o: { box (drawing units), ox, oy, s (pt per unit; PDF origin bottom-left),
// clip: [x, y, w, h] in pt, lineW, hatchW (pt), mono }. Returns PDF content-stream chunks.
function emitPage(draws, o) {
  const chunks = []; let buf = [];
  const put = (s) => { buf.push(s); if (buf.length > 20000) { chunks.push(buf.join('\n')); buf = []; } };
  let curStroke = -1, curFill = -1, curW = -1, curCap = 1;
  // Round caps for plain lines; butt caps for dashes so the gaps stay open.
  const setCap = (c) => { if (c !== curCap) { put(c + ' J'); curCap = c; } };
  const [cx0, cy0, cw, ch] = o.clip, cx1 = cx0 + cw, cy1 = cy0 + ch;
  const pad = 2;
  put('q 1 J 1 j');
  put(`${num(cx0)} ${num(cy0)} ${num(cw)} ${num(ch)} re W n`);
  const colorOf = (mt) => {
    const c = mt.uniforms && mt.uniforms.u_color ? mt.uniforms.u_color.value : mt.color;
    if (!c || !c.isColor) return null;
    const hex = c.getHex();
    if (o.mono) return hex === 0xffffff ? 0xffffff : 0;
    if (o.deep) {
      // Deep color: bright, saturated ink (yellow, green, cyan) is darkened so it prints clearly
      // on white; greys, black and white are left alone. Same rule as the page's preview.
      const r = hex >> 16, g = (hex >> 8) & 255, b = hex & 255, L = o.deepLum || 0.5;
      const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
      if (Math.max(r, g, b) - Math.min(r, g, b) >= 60 && lum > L) {
        const k = L / lum;
        return (Math.round(r * k) << 16) | (Math.round(g * k) << 8) | Math.round(b * k);
      }
    }
    return hex;
  };
  const setStroke = (hex, w) => {
    if (hex !== curStroke) { put(rgbOp(hex, 'RG')); curStroke = hex; }
    if (w !== curW) { put(num(w) + ' w'); curW = w; }
  };
  const setFill = (hex) => { if (hex !== curFill) { put(rgbOp(hex, 'rg')); curFill = hex; } };
  const tmpM = new Float64Array(16);
  // Affine map local -> page pt for each instance: [a, b, c, d, e, f] with X = a x + c y + e, Y = b x + d y + f.
  const transforms = (obj) => {
    const W = obj.matrixWorld.elements, list = [];
    const toPage = (m) => [m[0] * o.s, m[1] * o.s, m[4] * o.s, m[5] * o.s, (m[12] - o.box.x0) * o.s + o.ox, (m[13] - o.box.y0) * o.s + o.oy];
    if (obj.instanceMatrix && obj.count != null) {
      const I = obj.instanceMatrix.array, batch = obj.parent || {};
      for (let i = 0; i < obj.count; i++) {
        // Instances the viewer has hidden or deleted keep a placeholder matrix; leave them out.
        if (batch._alive && !batch._alive[i]) continue;
        if (batch._hiddenMatrices && batch._hiddenMatrices.has(i)) continue;
        const k = i * 16;
        for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) {
          let sum = 0; for (let j = 0; j < 4; j++) sum += W[j * 4 + r] * I[k + c * 4 + j];
          tmpM[c * 4 + r] = sum;
        }
        const T = toPage(tmpM);
        if (Math.abs(T[0] * T[3] - T[1] * T[2]) > 1e-12) list.push(T);
      }
    } else list.push(toPage(W));
    return list;
  };
  const outside = (x0, y0, x1, y1) => (x0 < cx0 - pad && x1 < cx0 - pad) || (x0 > cx1 + pad && x1 > cx1 + pad) || (y0 < cy0 - pad && y1 < cy0 - pad) || (y0 > cy1 + pad && y1 > cy1 + pad);
  // Polyline writer that joins segments sharing endpoints.
  let lx = NaN, ly = NaN, nOps = 0, inkOn = false;
  const CELL = o.measure && o.measure.cell || 6, grid = o.measure ? new Map() : null;
  const seg = (x0, y0, x1, y1) => {
    if (outside(x0, y0, x1, y1)) return;
    if (inkOn && grid) {                                    // line length per small cell, for automatic pen width
      const len = Math.hypot(x1 - x0, y1 - y0), n = Math.max(1, Math.ceil(len / (CELL / 2)));
      for (let k = 0; k < n; k++) {
        const t = (k + 0.5) / n, gx = Math.floor((x0 + (x1 - x0) * t - cx0) / CELL), gy = Math.floor((y0 + (y1 - y0) * t - cy0) / CELL);
        const key = gx * 100000 + gy; grid.set(key, (grid.get(key) || 0) + len / n);
      }
    }
    if (!(Math.abs(x0 - lx) <= 0.01 && Math.abs(y0 - ly) <= 0.01)) put(`${num(x0)} ${num(y0)} m`);
    put(`${num(x1)} ${num(y1)} l`);
    lx = x1; ly = y1;
    if (++nOps > 4000) { put('S'); nOps = 0; lx = ly = NaN; }
  };
  const endStroke = () => { if (nOps) put('S'); nOps = 0; lx = ly = NaN; };
  // Index (or vertex) ranges to draw. Merged batches keep deleted and hidden pieces in their
  // buffers, so only slots the viewer marks active and visible are taken.
  const rangesOf = (obj, g, group) => {
    const total = g.index ? g.index.count : g.attributes.position.count;
    let start = Math.max(0, g.drawRange.start), end = Math.min(total, start + (isFinite(g.drawRange.count) ? g.drawRange.count : total));
    if (group) { start = Math.max(start, group.start); end = Math.min(end, group.start + group.count); }
    const info = obj._geometryInfo;
    if (!Array.isArray(info)) return [[start, end]];
    const out = [];
    for (const gi of info) {
      if (!gi || (gi.flags & 3) !== 3) continue;
      const a = g.index ? gi.indexStart : gi.vertexStart, n = g.index ? gi.indexCount : gi.vertexCount;
      const s0 = Math.max(start, a), s1 = Math.min(end, a + n);
      if (s1 > s0) out.push([s0, s1]);
    }
    return out;
  };
  // Splits a line from local p to q (path distance d0..d1) into dashes of `pat` (period L).
  const dashes = (pat, L, d0, d1, emit) => {
    const len = d1 - d0;
    if (!(len > 0) || !(L > 0) || len / L > 20000) { emit(0, 1); return; }
    for (let base = Math.floor(d0 / L) * L, guard = 0; base < d1 && guard < 1e6; base += L, guard++) {
      let p = base;
      for (const el of pat) {
        const a = p, b = p + Math.abs(el);
        if (el > 0) { const s0 = Math.max(a, d0), s1 = Math.min(b, d1); if (s1 > s0) emit((s0 - d0) / len, (s1 - d0) / len); }
        else if (el === 0 && a >= d0 && a <= d1) { const u = (a - d0) / len; emit(u, u); }   // dot: zero-length, round cap
        p = b;
        if (p >= d1) break;
      }
    }
  };
  const scaleOf = (T) => Math.sqrt(Math.abs(T[0] * T[3] - T[1] * T[2]));

  // Outline of a triangle set: directed edges that are not cancelled by a neighbour, chained into loops.
  const outline = (xs, ys, tris) => {
    const edges = new Map(); const N = xs.length + 1;
    for (let t = 0; t < tris.length; t += 3) {
      let a = tris[t], b = tris[t + 1], c = tris[t + 2];
      const area = (xs[b] - xs[a]) * (ys[c] - ys[a]) - (xs[c] - xs[a]) * (ys[b] - ys[a]);
      if (Math.abs(area) < 1e-9) continue;
      if (area < 0) { const z = b; b = c; c = z; }
      for (const [u, v] of [[a, b], [b, c], [c, a]]) {
        const rev = v * N + u;
        if (edges.has(rev)) { const n = edges.get(rev) - 1; if (n) edges.set(rev, n); else edges.delete(rev); }
        else edges.set(u * N + v, (edges.get(u * N + v) || 0) + 1);
      }
    }
    const next = new Map();
    for (const [k, n] of edges) { const u = Math.floor(k / N), v = k - u * N; for (let j = 0; j < n; j++) { let l = next.get(u); if (!l) next.set(u, l = []); l.push(v); } }
    const loops = [];
    for (const start of next.keys()) {
      while (next.get(start) && next.get(start).length) {
        const loop = [start]; let u = start, guard = 0;
        while (guard++ < 1e6) {
          const l = next.get(u); if (!l || !l.length) break;
          const v = l.pop(); if (v === start) break; loop.push(v); u = v;
        }
        if (loop.length >= 3) loops.push(loop);
      }
    }
    return loops;
  };
  // Vertices of a mesh draw in page pt (deduplicated by position) and its triangles.
  const meshTris = (g, range, T) => {
    const pos = g.attributes.position, idx = g.index;
    const xs = [], ys = [], key = new Map(), tris = [];
    const vid = (i) => {
      const x = pos.getX(i), y = pos.getY(i);
      const X = T[0] * x + T[2] * y + T[4], Y = T[1] * x + T[3] * y + T[5];
      const k = Math.round(X * 1000) + ',' + Math.round(Y * 1000);
      let id = key.get(k); if (id == null) { id = xs.length; xs.push(X); ys.push(Y); key.set(k, id); }
      return id;
    };
    for (const [s0, s1] of range) for (let i = s0; i + 2 < s1; i += 3) {
      const a = idx ? idx.getX(i) : i, b = idx ? idx.getX(i + 1) : i + 1, c = idx ? idx.getX(i + 2) : i + 2;
      tris.push(vid(a), vid(b), vid(c));
    }
    return { xs, ys, tris };
  };
  const pathOf = (xs, ys, loops) => loops.map(L => `${num(xs[L[0]])} ${num(ys[L[0]])} m ` + L.slice(1).map(i => `${num(xs[i])} ${num(ys[i])} l`).join(' ') + ' h').join('\n');
  const bboxOut = (xs, ys) => { let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity; for (let i = 0; i < xs.length; i++) { a = Math.min(a, xs[i]); c = Math.max(c, xs[i]); b = Math.min(b, ys[i]); d = Math.max(d, ys[i]); } return !xs.length || outside(a, b, c, d); };

  let stats = { lines: 0, fills: 0, hatches: 0, skipped: 0 };
  for (const d of draws) {
    const obj = d.object, g = d.geometry, mt = d.material;
    if (!obj.visible || obj.isSprite || obj.isPoints || !g || !g.attributes || !g.attributes.position && !g.attributes.instanceStart) { stats.skipped++; continue; }
    if (mt.map) { stats.skipped++; continue; }
    const col = colorOf(mt);
    if (col == null) { stats.skipped++; continue; }
    const Ts = transforms(obj);

    if (obj.isLineSegments2 || obj.type === 'LineSegments2' || g.attributes.instanceStart) {
      const A = g.attributes.instanceStart, B = g.attributes.instanceEnd;
      const n = Math.min(A.count, g.instanceCount != null && isFinite(g.instanceCount) ? g.instanceCount : A.count);
      inkOn = true;
      for (const T of Ts) {
        const w = mt.worldUnits ? Math.max(o.lineW, mt.linewidth * scaleOf(T)) : o.lineW;
        setCap(1);
        setStroke(col, w);
        for (let i = 0; i < n; i++) {
          const x0 = A.getX(i), y0 = A.getY(i), x1 = B.getX(i), y1 = B.getY(i);
          seg(T[0] * x0 + T[2] * y0 + T[4], T[1] * x0 + T[3] * y0 + T[5], T[0] * x1 + T[2] * y1 + T[4], T[1] * x1 + T[3] * y1 + T[5]);
        }
        endStroke();
      }
      stats.lines++;
    } else if (obj.isLine) {
      inkOn = true;
      const pos = g.attributes.position, idx = g.index, LD = g.attributes.lineDistance;
      const vi = (i) => idx ? idx.getX(i) : i;
      // One list of segments per entity (batch slot), so text can be weighted by its size.
      const parts = [];
      for (const [s0, s1] of rangesOf(obj, g, d.group)) {
        const pairs = [];
        if (obj.isLineSegments) for (let i = s0; i + 1 < s1; i += 2) pairs.push(vi(i), vi(i + 1));
        else {
          for (let i = s0; i + 1 < s1; i++) pairs.push(vi(i), vi(i + 1));
          if (obj.isLineLoop && s1 - s0 > 2) pairs.push(vi(s1 - 1), vi(s0));
        }
        if (pairs.length) parts.push(pairs);
      }
      const U = mt.uniforms;
      const pat = U && U.pattern && LD ? Array.from(U.pattern.value).map(v => v * (U.u_viewportScale ? U.u_viewportScale.value : 1)) : null;
      const L = pat ? U.patternLength.value * (U.u_viewportScale ? U.u_viewportScale.value : 1) : 0;
      // Text pass: CAD-font strokes are plotted with the pen width (as AutoCAD does), but never
      // heavier than about a twelfth of the lettering height, so small text stays open.
      const textWidth = (list, T) => {
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; const lens = [];
        for (let k = 0; k < list.length; k += 2) {
          const a = list[k], b = list[k + 1];
          const ax = pos.getX(a), ay = pos.getY(a), bx = pos.getX(b), by = pos.getY(b);
          const X0 = T[0] * ax + T[2] * ay + T[4], Y0 = T[1] * ax + T[3] * ay + T[5], X1 = T[0] * bx + T[2] * by + T[4], Y1 = T[1] * bx + T[3] * by + T[5];
          x0 = Math.min(x0, X0, X1); x1 = Math.max(x1, X0, X1); y0 = Math.min(y0, Y0, Y1); y1 = Math.max(y1, Y0, Y1);
          lens.push(Math.hypot(X1 - X0, Y1 - Y0));
        }
        lens.sort((p, q) => p - q);
        // Letter height: CAD fonts draw upright strokes (I, L, E...) as single full-height segments,
        // so the longer segments give the height even when the entity spans several lines.
        const p90 = lens.length ? lens[Math.floor(lens.length * 0.9)] : 0;
        if (!o.textMaxW) {
          // Line work: a pen never wider than about a tenth of the object, so tiny symbols
          // (survey dots, small circles) keep their shape instead of printing as blobs.
          const big = Math.max(x1 - x0, y1 - y0);
          return Math.min(o.lineW, Math.max(MIN_PEN, big * 0.1));
        }
        // A part that is only a straight rule is an underline/overline/strike-through drawn under
        // TrueType lettering (whose letters are filled shapes, not strokes). Its bounding box is flat,
        // which used to give it the finest pen; weight it like a heading rule instead.
        const thin = Math.min(x1 - x0, y1 - y0), long = Math.max(x1 - x0, y1 - y0);
        if (long > 0 && thin < long * 0.02) return Math.max(Math.min(o.lineW, o.textMaxW), Math.min(o.textMaxW, long * 0.012));
        const size = Math.min(x1 - x0, y1 - y0, p90 * 1.1);
        // Tiny lettering gets a pen finer than the usual text minimum, so it stays readable.
        return Math.max(Math.min(o.lineW, MIN_PEN + size * 0.06), Math.min(o.textMaxW, size * 0.08));
      };
      for (const T of Ts) {
        const dashed = pat && L * scaleOf(T) >= 1.0;   // as the viewer: tiny patterns print solid
        setCap(dashed ? 0 : 1);
        for (const pairs of parts) {
        setStroke(col, textWidth(pairs, T));
        for (let k = 0; k < pairs.length; k += 2) {
          const a = pairs[k], b = pairs[k + 1];
          const x0 = pos.getX(a), y0 = pos.getY(a), x1 = pos.getX(b), y1 = pos.getY(b);
          const X0 = T[0] * x0 + T[2] * y0 + T[4], Y0 = T[1] * x0 + T[3] * y0 + T[5];
          const X1 = T[0] * x1 + T[2] * y1 + T[4], Y1 = T[1] * x1 + T[3] * y1 + T[5];
          if (!dashed) { seg(X0, Y0, X1, Y1); continue; }
          if (outside(X0, Y0, X1, Y1)) continue;
          let d0 = LD.getX(a), d1 = LD.getX(b);
          if (!(d1 > d0)) { d0 = 0; d1 = Math.hypot(x1 - x0, y1 - y0); }
          const dotU = o.lineW / Math.max(1e-6, Math.hypot(X1 - X0, Y1 - Y0));
          dashes(pat, L, d0, d1, (u0, u1) => { if (u1 === u0) u1 = Math.min(1, u0 + dotU); seg(X0 + (X1 - X0) * u0, Y0 + (Y1 - Y0) * u0, X0 + (X1 - X0) * u1, Y0 + (Y1 - Y0) * u1); });
        }
        endStroke();
        }
      }
      stats.lines++;
    } else if (obj.isMesh) {
      inkOn = false;
      const range = rangesOf(obj, g, d.group);
      const U = mt.uniforms;
      const patTex = U && U.u_patternData && U.u_patternData.value;
      for (const T of Ts) {
        const { xs, ys, tris } = meshTris(g, range, T);
        if (!tris.length || bboxOut(xs, ys)) continue;
        const loops = outline(xs, ys, tris);
        if (!loops.length) continue;
        const path = pathOf(xs, ys, loops);
        if (!patTex) { setFill(col); put(path + '\nf'); stats.fills++; continue; }
        // Pattern hatch: pattern lines in the mesh's local frame, clipped to its outline.
        const lines = hatchLines(g, range, U, mt, T, Math.max(o.hatchW * 1.6, 0.8));
        if (lines === null) { setFill(col); put(path + '\nf'); stats.fills++; continue; }
        put('q'); put(path + '\nW n');
        setStroke(col, o.hatchW); setCap(0);
        for (const [x0, y0, x1, y1] of lines) seg(T[0] * x0 + T[2] * y0 + T[4], T[1] * x0 + T[3] * y0 + T[5], T[0] * x1 + T[2] * y1 + T[4], T[1] * x1 + T[3] * y1 + T[5]);
        endStroke();
        put('Q'); curStroke = curFill = curW = curCap = -1;
        stats.hatches++;
      }
    } else stats.skipped++;
  }
  put('Q');
  chunks.push(buf.join('\n'));
  if (grid) {
    // Busy parts decide: the 95th percentile of line length per cell area among cells with any lines.
    // With 2 mm cells this is about 1 / (spacing of neighbouring lines) where the drawing is tightest.
    const v = [...grid.values()].sort((a, b) => a - b);
    stats.ink = v.length ? v[Math.floor(v.length * 0.95)] / (CELL * CELL) : 0;
  }
  return { chunks, stats };
}

// Pattern lines of a hatch mesh in local coordinates, or null when they are too dense to draw
// (those print as a solid tone, as in the viewer).
function hatchLines(g, range, U, mt, T, dotPt) {
  const tex = U.u_patternData.value, data = tex.image && tex.image.data;
  if (!data) return null;
  const lc = U.u_patternLineCount.value, tpl = U.u_texelsPerLine.value, PA = U.u_patternAngle ? U.u_patternAngle.value : 0;
  const nd = (mt.defines && mt.defines.MAX_PATTERN_SEGMENT_COUNT) || 0;
  const pos = g.attributes.position, idx = g.index;
  let xa = Infinity, ya = Infinity, xb = -Infinity, yb = -Infinity;
  for (const [r0, r1] of range) for (let i = r0; i < r1; i++) { const v = idx ? idx.getX(i) : i; const x = pos.getX(v), y = pos.getY(v); if (x < xa) xa = x; if (x > xb) xb = x; if (y < ya) ya = y; if (y > yb) yb = y; }
  if (!isFinite(xa)) return [];
  const scale = Math.sqrt(Math.abs(T[0] * T[3] - T[1] * T[2]));     // pt per local unit
  const rot = (x, y, a) => [Math.cos(a) * x - Math.sin(a) * y, Math.cos(a) * y + Math.sin(a) * x];
  const out = [];
  for (let li = 0; li < lc; li++) {
    const f = li * tpl * 4;
    const ang = data[f], bx = data[f + 1], by = data[f + 2], offx = data[f + 3], offy = data[f + 4], plen = data[f + 5];
    const dl = []; for (let k = 0; k < nd; k++) dl.push(data[f + 6 + k]);
    const theta = ang + PA, [rbx, rby] = rot(bx, by, PA);
    const dashed = plen > 0;
    const dist = dashed ? Math.abs(offy) : Math.hypot(offx, offy);
    if (!(dist > 0)) return null;
    if (dist * scale < 0.35) return null;                                     // denser than ~0.1 mm
    // Bounding box in the pattern frame.
    let ymin = Infinity, ymax = -Infinity, xmin = Infinity, xmax = -Infinity;
    for (const [px, py] of [[xa, ya], [xb, ya], [xa, yb], [xb, yb]]) {
      const [sx, sy] = rot(px - rbx, py - rby, -theta);
      xmin = Math.min(xmin, sx); xmax = Math.max(xmax, sx); ymin = Math.min(ymin, sy); ymax = Math.max(ymax, sy);
    }
    const k0 = Math.ceil(ymin / dist), k1 = Math.floor(ymax / dist);
    if (k1 - k0 > 20000) return null;
    const back = (x, y) => { const [px, py] = rot(x, y, theta); return [px + rbx, py + rby]; };
    const pat = [];
    if (dashed) { let sum = 0; for (const v of dl) { pat.push(v); sum += Math.abs(v); if (sum >= plen - 1e-6) break; } }
    for (let k = k0; k <= k1; k++) {
      const y = k * dist;
      if (!dashed) { const [x0, y0] = back(xmin, y), [x1, y1] = back(xmax, y); out.push([x0, y0, x1, y1]); continue; }
      const shift = Math.abs(offy) > 1e-9 ? y * offx / offy : 0;
      // Dash positions run along the line from the line's own origin (shifted per row).
      const st = xmin - shift, en = xmax - shift;
      for (let base = Math.floor(st / plen) * plen, guard = 0; base < en && guard < 100000; base += plen, guard++) {
        let p = base;
        for (const el of pat) {
          const a = p, b = p + Math.abs(el);
          if (el > 0) { const s0 = Math.max(a, st), s1 = Math.min(b, en); if (s1 > s0) { const [x0, y0] = back(s0 + shift, y), [x1, y1] = back(s1 + shift, y); out.push([x0, y0, x1, y1]); } }
          else if (el === 0 && a >= st && a <= en) { const [x0, y0] = back(a + shift, y), [x1, y1] = back(a + shift + dotPt / scale, y); out.push([x0, y0, x1, y1]); }
          p = b;
          if (p >= en) break;
        }
        if (out.length > 400000) return null;
      }
    }
  }
  return out;
}

window.CADHIFI = {
  TILE,
  // Vector content for one page; see emitPage for the options.
  // Linework first with the plot line weight, then text (CAD-font strokes, glyphs, solid fills)
  // with a fine stroke so small lettering stays open, as in the image output.
  // pages: array of emitPage options; returns one { chunks, stats } per page.
  // How much line work each page carries where it is busiest: line length (pt) per pt² of paper.
  // Used to pick a pen width automatically: dense site plans need fine pens to stay legible.
  async inkDensity(pages, onProgress) {
    await this.setPass('lines');
    const res = [];
    for (let i = 0; i < pages.length; i++) {
      const o = pages[i];
      let ink = 0;
      for (const part of partsOf(o)) {
        await hideLayers(part.hideLayers);
        const r = emitPage(await captureDraws(part.box), Object.assign({}, o, part, { lineW: 1, hatchW: 1, textMaxW: 0, measure: { cell: 6 } }));
        ink = Math.max(ink, r.stats.ink || 0);
      }
      res.push(ink);
      if (onProgress) onProgress(i + 1, pages.length);
    }
    return res;
  },
  async vectorPages(pages, onProgress) {
    const out = pages.map(() => ({ chunks: [], stats: { lines: 0, fills: 0, hatches: 0, skipped: 0 } }));
    let n = 0;
    // Fetch every font the text styles name before text is rebuilt: text built while a font is
    // still downloading can stay empty, which left the first pages without any lettering.
    try { await mgr.loadFonts(collectTextStyleFontNames(mgr.curDocument.database)); } catch (e) { /* drawn with fallbacks */ }
    // Size of what a capture drew; used to tell when late-arriving text has finished appearing.
    const size = (d) => d.reduce((t, x) => {
      const g = x.geometry; const c = g.index ? g.index.count : (g.attributes && g.attributes.position ? g.attributes.position.count : 0);
      return t + c * (x.object && x.object.count != null ? x.object.count : 1);
    }, 0);
    for (const [mode, key] of [['lines', 'lineW'], ['text', 'textW']]) {
      await this.setPass(mode);
      for (let i = 0; i < pages.length; i++) {
        const o = pages[i];
        for (const part of partsOf(o)) {
          await hideLayers(part.hideLayers);
          let draws = await captureDraws(part.box);
          if (mode === 'text') {
            // Capture again after the viewer goes quiet; repeat until two captures agree.
            for (let k = 0; k < 4; k++) {
              await settle(mgr.curView);
              const again = await captureDraws(part.box);
              const same = size(again) === size(draws);
              draws = again;
              if (same) break;
            }
          }
          const r = emitPage(draws, Object.assign({}, o, part, { lineW: o[key] || o.lineW, textMaxW: mode === 'text' ? o.textMaxW : 0 }));
          out[i].chunks.push(...r.chunks);
          for (const k of Object.keys(r.stats)) if (typeof r.stats[k] === 'number') out[i].stats[k] = (out[i].stats[k] || 0) + r.stats[k];
        }
        if (onProgress) onProgress(++n, pages.length * 2);
      }
    }
    // The renderer stays in the text pass: nothing draws 'all' any more, and the next PDF starts
    // by switching to whichever pass it needs (a whole extra drawing pass saved per PDF).
    return out;
  },

  // Paper-space layouts printed as sheets. Each layout's block is inserted into model space where
  // the page asks for it (beside the drawing), so the sheet's title block and notes are drawn like
  // any model-space object; what its viewports show is captured from model space separately and
  // clipped to the viewport (see partsOf). list: [{ block, at: { x, y } }].
  async placeLayouts(list) {
    const db = mgr.curDocument.database, bt = db.tables.blockTable, ms = bt.modelSpace;
    const key = JSON.stringify(list || []);
    if (key === placedKey) return;
    if (placedRefs.length) { try { ms.removeEntity(placedRefs.map(r => r.objectId)); } catch (e) { /* */ } placedRefs = []; }
    const layers = db.tables.layerTable;
    const noPlot = (name) => {
      if (/^defpoints$/i.test(name || '')) return true;
      let L = null; try { L = layers.getAt(name); } catch (e) { /* */ }
      return !!(L && L.isPlottable === false);
    };
    const add = [];
    for (const L of list || []) {
      const rec = bt.getAt(L.block);
      if (!rec) continue;
      // The layout's own overall viewport is not printed; nor is the frame of a viewport on a
      // layer that does not plot (Defpoints, usually).
      const drop = [];
      for (const x of rec.newIterator()) if (x instanceof AcDbViewport && (!(x.number > 1) || noPlot(x.layer))) drop.push(x.objectId);
      if (drop.length) { try { rec.removeEntity(drop); } catch (e) { /* drawn as frames */ } }
      const r = new AcDbBlockReference(L.block);
      r.position = new AcGePoint3d(L.at.x, L.at.y, 0);
      add.push(r);
    }
    if (add.length) { ms.appendEntity(add); placedRefs = add; }
    placedKey = key;
    AcDbRenderingCache.instance.clear(); await redraw(mgr); await settle(mgr.curView);
  },
  // Opens the drawing; resolves when geometry and text are ready.
  async open(buf, name, opts) {
    placedRefs = []; placedKey = '[]'; vpHiddenKey = '';
    preParsed = opts && opts.preParsed && buf && opts.preParsed.len === buf.byteLength ? opts.preParsed : null;
    const m = setup(opts);
    let ok;
    holdDrawing = true;
    try { ok = await m.openDocument(name, buf, { readOnly: true, drawNoPlotLayers: !!opts.drawNoPlotLayers }); }
    finally { holdDrawing = false; }
    if (!ok) throw new Error('open failed');
    pass = 'all';
    const view = m.curView;
    view.backgroundColor = 0xffffff;          // paper: ACI 7 draws black
    await view.waitUntilIdle(120000);
    const db = m.curDocument.database;
    // A drawing saved with a layout tab open (TILEMODE 0) opened on that paper-space layout, so the
    // pages (found in model space) came out with only what the layout itself holds - a title block,
    // or nothing. The PDF is made from model space: switch to it.
    // Layers the page asks to show although the drawing sets them to not plot (Chinese
    // translation layers): mark them plottable; the renderer checks this when it draws.
    for (const n of (opts && opts.plotLayers) || []) {
      let L = null; try { L = db.tables.layerTable.getAt(n); } catch (e) { /* */ }
      if (L && L.isPlottable === false) L.isPlottable = true;
    }
    // Everything that changes what is drawn (plottable layers, the fixes, the line work pass) is
    // set before the drawing is drawn, so it is drawn once. Each full drawing pass of a big sheet
    // (240,000 objects) took about two and a half minutes; opening used to draw it three times.
    for (const rec of db.tables.blockTable.newIterator()) for (const x of rec.newIterator()) if (x.visibility === false) x.__hidden = true;
    const fixed = hideFrozenInserts(db) + inheritLayer0(db) + leaderDimColors(db) + dashWidePolylines(db) + flattenElevation(db) + literalBackslashes(db) + paragraphUnits(db) + flattenMTextHeight(db) + mapLatinFonts(db);
    // Every PDF starts with the line work pass, so open straight into it.
    applyPass(db, 'lines'); pass = 'lines';
    // Fonts first: text drawn while its font is still downloading is drawn with a stand-in and
    // not redrawn, now that there is no earlier drawing pass to fetch them.
    try { await mgr.loadFonts(drawingFontNames(db)); } catch (e) { /* drawn with fallbacks */ }
    AcDbRenderingCache.instance.clear();
    // Switching from a paper layout to model space draws model space, with all of the above.
    if (await toModelSpace(view, db)) { view.backgroundColor = 0xffffff; await settle(view); }   // the switch put back the dark model-space background
    else { await redraw(m); await settle(view); }
    await frame(); await frame();
    return true;
  },
  // 'all' | 'lines' (everything except text) | 'text' (text only).
  async setPass(mode) {
    if (mode === pass) return;
    await settle(mgr.curView);                  // never regen while a previous one is still running
    const changed = applyPass(mgr.curDocument.database, mode);
    pass = mode;
    // Block graphics are cached per block definition; drop them so hidden contents really disappear.
    if (changed) { AcDbRenderingCache.instance.clear(); await redraw(mgr); await settle(mgr.curView); }
  },
  // Renders WCS box {x0,y0,x1,y1} (square) into a fresh TILE x TILE canvas.
  async renderTile(box) {
    const view = mgr.curView;
    const b = new AcGeBox2d({ x: box.x0, y: box.y0 }, { x: box.x1, y: box.y1 });
    view.zoomTo(b, 1);
    await frame();
    await view.waitUntilIdle(30000);
    view.zoomTo(b, 1);                          // re-assert: a late auto-fit must not move this tile
    await frame();
    const src = await renderOnce(view);
    const cv = document.createElement('canvas');
    cv.width = TILE; cv.height = TILE;
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, TILE, TILE);
    ctx.drawImage(src, 0, 0, src.width, src.height, 0, 0, TILE, TILE);
    return cv;
  },
  // WCS boxes that contain text (model-space text, and inserts whose block holds text).
  textBoxes() {
    const db = mgr.curDocument.database, bt = db.tables.blockTable;
    const hasText = new Map();
    const blockHasText = (name, depth) => {
      if (hasText.has(name)) return hasText.get(name);
      hasText.set(name, false);
      const rec = bt.getAt(name); let r = false;
      if (rec && depth < 8) for (const x of rec.newIterator()) {
        if (isText(x) || x instanceof AcDbDimension || (x.blockName != null && blockHasText(x.blockName, depth + 1))) { r = true; break; }
        if (typeof x.attributeIterator === 'function') for (const _ of x.attributeIterator()) { r = true; break; }
        if (r) break;
      }
      hasText.set(name, r);
      return r;
    };
    const boxes = [];
    for (const x of bt.modelSpace.newIterator()) {
      let t = isText(x) || x instanceof AcDbDimension;
      if (!t && x.blockName != null) {
        t = blockHasText(x.blockName, 0);
        if (!t && typeof x.attributeIterator === 'function') for (const _ of x.attributeIterator()) { t = true; break; }
      }
      if (!t || x.__hidden) continue;
      let ex; try { ex = x.geometricExtents; } catch (err) { continue; }
      if (ex && isFinite(ex.min.x) && isFinite(ex.max.x)) boxes.push({ x0: ex.min.x, y0: ex.min.y, x1: ex.max.x, y1: ex.max.y });
    }
    return boxes;
  },
  extents() {
    const db = mgr.curDocument.database;
    const a = db.extmin, b = db.extmax;
    return { x0: a.x, y0: a.y, x1: b.x, y1: b.y };
  },
  // Pictures the drawing uses, so the page can say which ones the PDF lacks. `linked`: photo files the
  // drawing only points to (their pixels are not in it, so no output has them). `embedded`: pictures
  // stored in the drawing, which only the image output prints. `blocks`: layout blocks being printed.
  pictures(blocks) {
    const db = mgr.curDocument.database, bt = db.tables.blockTable, lyt = db.tables.layerTable;
    const n = { linked: 0, embedded: 0 }, seen = new Set();
    const shown = (x) => {
      if (x.__hidden) return false;
      let L = null; try { L = lyt.getAt(x.layer); } catch (e) { /* */ }
      return !L || !(L.isFrozen || L.isOff || L.isPlottable === false);
    };
    const visit = (rec) => {
      if (!rec || seen.has(rec)) return;
      seen.add(rec);
      for (const x of rec.newIterator()) {
        if (!shown(x)) continue;
        if (x instanceof AcDbOle2Frame) n.embedded++;
        else if (x.constructor === AcDbRasterImage) { if (x.isImageShown !== false) n[x.image ? 'embedded' : 'linked']++; }
        else if (x.blockName != null) visit(x.blockTableRecord || bt.getAt(x.blockName));
      }
    };
    visit(bt.modelSpace);
    for (const b of blocks || []) visit(bt.getAt(b));
    return n;
  },
  // Fonts the drawing asked for that the viewer had to replace (names only), for usage stats.
  missingFonts() {
    try {
      const m = mgr && mgr.curView && mgr.curView.missedData && mgr.curView.missedData.fonts;
      return m ? Object.keys(m).filter(Boolean).slice(0, 8) : [];
    } catch (e) { return []; }
  },
  get _mgr() { return mgr; },
  get ready() { return !!mgr; }
};
