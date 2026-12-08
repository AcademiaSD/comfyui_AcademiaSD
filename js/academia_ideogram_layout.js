import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { runPrompt } from "./academia_queue.js";
import { POSITIVE, target } from "./academia_prompt_enhancer.js";

// Ideogram Layout: el editor de cajas de MOSS Layout con el caption JSON de Ideogram 4.6.
// Las cajas se guardan en `layout_data` en fracciones 0..1; el JSON del panel se calcula
// igual que en Python (nodes/academia_ideogram_layout.py): bbox [y_min,x_min,y_max,x_max]
// en 0-1000 y el orden de claves del verificador oficial. Sin prompt negativo (4.6 no usa CFG).
const NODE_NAME = "AcademiaSD_IdeogramLayout";
const LABELS = {
    obj:  { color: "#7fd3ff", fill: "rgba(127,211,255,.14)", name: "Object" },
    text: { color: "#ffb86b", fill: "rgba(255,184,107,.14)", name: "Text" },
};
const MEDIUMS = ["photograph", "illustration", "3d_render", "painting", "graphic_design"];
const GENERICA = { obj: "An object.", text: "Text." };
const STYLE_PALETTE_MAX = 16, ELEMENT_PALETTE_MAX = 5;
const MIN_BOX = 0.02;

const CSS = `
.asd-il { display:flex; flex-direction:column; gap:6px; height:100%; box-sizing:border-box; padding:4px 2px;
  font:12px 'Segoe UI', system-ui, sans-serif; color:#ddd; }
.asd-il * { box-sizing:border-box; }
.asd-il-bar { display:flex; flex-wrap:wrap; align-items:center; gap:5px; }
.asd-il button { background:#2b2f36; color:#ddd; border:1px solid #444; border-radius:5px; padding:3px 9px; cursor:pointer; font:inherit; }
.asd-il button:hover { border-color:#7fd3ff; }
.asd-il button.gen { background:#1f4a35; border-color:#3f8f58; color:#c8f7d6; font-weight:600; }
.asd-il button.ana { background:#2a2550; border-color:#6a5acd; color:#d6d0ff; }
.asd-il button:disabled { opacity:.5; cursor:wait; }
.asd-il-sep { width:1px; height:18px; background:#444; margin:0 2px; }
.asd-il-main { flex:1; display:flex; gap:8px; min-height:0; }
.asd-il-stage { flex:1; position:relative; background:#0c1a2e; border:1px solid #333; border-radius:6px; min-width:0; min-height:160px; overflow:hidden; }
.asd-il-canvas { position:absolute; background:#1a1d24; outline:1px solid #555; overflow:hidden; }
.asd-il-canvas img { position:absolute; inset:0; width:100%; height:100%; object-fit:fill; pointer-events:none; }
.asd-il-size { position:absolute; right:6px; bottom:4px; color:#888; font:11px Consolas, monospace; pointer-events:none; }
.asd-il-box { position:absolute; border:2px solid; border-radius:3px; cursor:move; }
.asd-il-box.free { border-style:dashed; }
.asd-il-box.sel { box-shadow:0 0 0 2px #fff8, 0 0 12px #fff4; }
.asd-il-tag { position:absolute; left:0; top:0; max-width:100%; padding:1px 5px; font:600 11px 'Segoe UI', sans-serif;
  color:#111; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; pointer-events:none; }
.asd-il-h { position:absolute; width:10px; height:10px; background:#fff; border:1px solid #333; border-radius:2px; }
.asd-il-ed { display:grid; grid-template-columns:auto 1fr; gap:4px 6px; align-items:start; overflow:auto; max-height:62%; padding-right:2px; }
.asd-il-ed label { color:#999; padding-top:3px; white-space:nowrap; }
.asd-il-ed .sub { color:#7fd3ff; font-weight:600; padding-top:6px; }
.asd-il textarea, .asd-il input[type=text], .asd-il select { width:100%; background:#15181d; color:#ddd; border:1px solid #3d3d3d;
  border-radius:4px; padding:3px 6px; font:inherit; resize:vertical; }
.asd-il-row { display:flex; gap:6px; align-items:center; }
.asd-il-row > * { flex:1; }
.asd-il-row > label.chk { flex:0 0 auto; color:#ddd; padding:0; }
.asd-il-right { width:38%; min-width:320px; max-width:540px; display:flex; flex-direction:column; gap:6px; min-height:0; }
.asd-il-right textarea.json { flex:1; min-height:80px; resize:none; font:11px/1.45 Consolas, monospace; color:#8ef0a6; }
.asd-il-hint { color:#888; font-size:11px; }
.asd-il-status { color:#8ef0a6; font-size:11px; min-height:14px; }
.asd-il-status.warn { color:#ffb86b; }
`;

function ocultarWidget(node, nombre) {
    const w = node.widgets?.find((x) => x.name === nombre);
    if (!w) return null;
    w.hidden = true;
    w.type = "hidden";
    w.computeSize = () => [0, 0];
    w.draw = function () {};
    const el = w.element || w.inputEl;
    if (el?.style) { el.style.display = "none"; el.style.visibility = "hidden"; }
    return w;
}

const t = (v) => String(v ?? "").trim();

// Igual que _hex/_paleta en Python: colores #RRGGBB en mayusculas, como mucho `max`.
function hex(c) {
    c = String(c).trim().replace(/^#/, "");
    if (/^[0-9a-f]{3}$/i.test(c)) c = c.split("").map((ch) => ch + ch).join("");
    return /^[0-9a-f]{6}$/i.test(c) ? "#" + c.toUpperCase() : null;
}
function paleta(v, max, donde, avisos) {
    const crudos = String(v || "").split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
    const ok = crudos.map(hex).filter(Boolean);
    if (ok.length < crudos.length) avisos.push(`${donde}: ${crudos.length - ok.length} color(s) are not #RRGGBB`);
    if (ok.length > max) avisos.push(`${donde}: only the first ${max} colors are used`);
    return ok.slice(0, max);
}

// [x1,y1,x2,y2] 0..1 -> [y_min,x_min,y_max,x_max] enteros 0-1000, como _bbox() en Python.
function bbox(box) {
    let [x1, y1, x2, y2] = box.map((v) => Math.min(1, Math.max(0, +v)));
    [x1, x2] = [Math.min(x1, x2), Math.max(x1, x2)];
    [y1, y2] = [Math.min(y1, y2), Math.max(y1, y2)];
    const r = (v) => Math.round(v * 1000);
    return [r(y1), r(x1), r(y2), r(x2)];
}

function compilar(st) {
    const avisos = [];
    const s = st.scene;
    const hld = t(s.description), fondo = t(s.background);
    let style = null;
    const sd = s.style;
    if (sd.on) {
        const medium = t(sd.medium) || "photograph";
        style = { aesthetics: t(sd.aesthetics), lighting: t(sd.lighting) };
        if (sd.mode === "photo") { style.photo = t(sd.photo); style.medium = medium; }
        else { style.medium = medium; style.art_style = t(sd.art_style); }
        const vacios = Object.keys(style).filter((k) => !style[k]);
        if (vacios.length) avisos.push(`style: ${vacios.join(", ")} empty`);
        const pal = paleta(sd.palette, STYLE_PALETTE_MAX, "style palette", avisos);
        if (pal.length) style.color_palette = pal;
    }
    const elements = [];
    st.items.forEach((it, i) => {
        const tipo = LABELS[it.type] ? it.type : "obj";
        const text = String(it.text || "");
        if (tipo === "text" && !text.trim()) { avisos.push(`box #${i + 1}: text box without text left out`); return; }
        const e = { type: tipo };
        if (it.positioned !== false) e.bbox = bbox(it.box);
        if (tipo === "text") e.text = text;
        e.desc = t(it.desc) || GENERICA[tipo];
        const pal = paleta(it.palette, ELEMENT_PALETTE_MAX, `box #${i + 1} palette`, avisos);
        if (pal.length) e.color_palette = pal;
        elements.push(e);
    });
    if (!elements.length && !fondo && !style) return [hld, avisos];
    if (!fondo) avisos.push("background is empty (the schema requires it)");
    const out = {};
    if (hld) out.high_level_description = hld;
    if (style) out.style_description = style;
    out.compositional_deconstruction = { background: fondo, elements };
    return [JSON.stringify(out), avisos];
}

const palabras = (v) => t(v).split(/\s+/).filter(Boolean).length;

function estadoVacio() {
    return {
        scene: { description: "", background: "",
            style: { on: false, mode: "photo", medium: "photograph", aesthetics: "", lighting: "", photo: "", art_style: "", palette: "" } },
        items: [], auto: true, json: "", bg_opacity: 0.6, instructions: "",
    };
}

app.registerExtension({
    name: "AcademiaSD.IdeogramLayout",
    async setup() {
        const s = document.createElement("style");
        s.textContent = CSS;
        document.head.appendChild(s);
    },
    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== NODE_NAME) return;

        const onNodeCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const r = onNodeCreated?.apply(this, arguments);
            const self = this;
            const dataW = ocultarWidget(this, "layout_data");
            let st = estadoVacio();
            let sel = -1;
            let lastSize = [1024, 1024];
            let bgExec = "";

            const leer = () => {
                const v = estadoVacio();
                try { st = Object.assign(v, JSON.parse(dataW?.value || "{}")); }
                catch { st = v; }
                st.scene = Object.assign(estadoVacio().scene, st.scene || {});
                st.scene.style = Object.assign(estadoVacio().scene.style, st.scene.style || {});
                st.items = Array.isArray(st.items) ? st.items : [];
            };
            // current.json: el ultimo estado en disco, para retomarlo en un nodo nuevo otro dia.
            let tCurrent = 0;
            // Hasta que refrescar() lee el estado restaurado, st esta vacio y no se guarda.
            let leido = false;
            const guardar = () => {
                if (!leido) return;
                if (dataW) dataW.value = JSON.stringify(st);
                clearTimeout(tCurrent);
                tCurrent = setTimeout(() => salvar("current", st), 1000);
            };
            const salvar = (name, data) => api.fetchApi("/academia/ideogram_layout/save", {
                method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, data }) });
            const cargar = async (name) => {
                const res = await api.fetchApi(`/academia/ideogram_layout/load?name=${encodeURIComponent(name)}`);
                if (!res.ok) throw new Error(`"${name}" not found`);
                if (dataW) dataW.value = JSON.stringify(await res.json());
                refrescar();
                guardar();
            };

            // ---------- DOM ----------
            const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
            const root = el("div", "asd-il");
            const bar = el("div", "asd-il-bar");
            const btn = (txt, fn, cls) => { const b = el("button", cls, txt); b.onclick = fn; bar.appendChild(b); return b; };
            btn("+ Object", () => nueva("obj")).title = "A subject or object: a person, an animal, a car, a lamp… One subject is one box.";
            btn("+ Text", () => nueva("text")).title = "A block of text to render, written exactly as it must appear.";
            bar.appendChild(el("span", "asd-il-sep"));
            btn("Delete box", () => { if (sel >= 0) { st.items.splice(sel, 1); sel = -1; cambio(); } });
            // Clear: deja el nodo limpio (escena, estilo, cajas y JSON); se quedan Auto send, la opacidad y las instrucciones de Analyze.
            btn("Clear", () => {
                if (!confirm("Clear the scene, the style, all boxes and the JSON?")) return;
                const v = estadoVacio();
                st.scene = v.scene; st.items = []; st.json = ""; sel = -1;
                jsonTa.value = "";
                cambio();
                aviso("✔ Cleared");
            }).title = "Clears the scene, the style, all boxes and the JSON prompt, to start a new layout.";
            bar.appendChild(el("span", "asd-il-sep"));
            let ultimo = "";
            btn("Save JSON", async () => {
                const name = prompt("Save this layout as:", ultimo || "layout");
                if (!name) return;
                const res = await salvar(name, st);
                if (!res.ok) { aviso("⚠ Invalid name: use letters, numbers, spaces, - or _", true); return; }
                ultimo = (await res.json()).name;
                aviso(`✔ Saved as ideogram_layouts/${ultimo}.json`);
            }).title = "Saves the boxes, scene fields and JSON to a file in comfyui_AcademiaSD/ideogram_layouts.";
            btn("Load JSON", async (e) => {
                const { files } = await (await api.fetchApi("/academia/ideogram_layout/list")).json();
                const opciones = ["current (last state)", ...files];
                new LiteGraph.ContextMenu(opciones, { event: e, callback: async (v) => {
                    const name = v === opciones[0] ? "current" : v;
                    try { await cargar(name); if (name !== "current") ultimo = name; aviso(`✔ Loaded ${name}.json`); }
                    catch (err) { aviso(`⚠ ${err.message}`, true); }
                } });
            }).title = "Loads a saved layout, or the last state (current.json, saved automatically).";
            bar.appendChild(el("span", "asd-il-sep"));
            bar.appendChild(el("span", null, "Background"));
            const opac = el("input");
            opac.type = "range"; opac.min = 0; opac.max = 1; opac.step = 0.05; opac.style.width = "80px";
            opac.oninput = () => { st.bg_opacity = +opac.value; bgImg.style.opacity = st.bg_opacity; guardar(); };
            bar.appendChild(opac);
            bar.appendChild(el("span", "asd-il-sep"));
            const anaBtn = btn("Analyze Image", () => analizar(), "ana");
            anaBtn.title = "Looks at the background image with the Qwen3-VL connected to 'vlm' and fills the scene, the style "
                + "and a box for each subject, object and text it finds.";
            btn("Generate JSON Prompt", () => generar(true), "gen");
            // Send: con Auto send lo rehace desde las cajas; sin él manda el panel JSON tal cual (compacto si es JSON).
            btn("Send JSON Prompt", () => {
                if (st.auto) return generar(true);
                let t = jsonTa.value.trim();
                if (!t) return aviso("Empty: nothing to send.", true);
                try { if (t.startsWith("{")) t = JSON.stringify(JSON.parse(t)); } catch { }
                if (enviar(true, t)) aviso("✔ sent to Positive");
            }, "gen").title = "Sends the prompt to the Academia SD CLIP Text Encode Positive now. With Auto send on it is rebuilt "
                + "from the boxes first; off, the JSON panel is sent as it is.";
            const autoL = el("label", null);
            const auto = el("input"); auto.type = "checkbox";
            auto.onchange = () => { st.auto = auto.checked; jsonTa.readOnly = st.auto; guardar(); if (st.auto) generar(true); };
            autoL.append(auto, document.createTextNode(" Auto send"));
            autoL.title = "On: the prompt is rebuilt from the boxes on every change and run, and sent to the Academia SD CLIP Text "
                + "Encode Positive. Off: the JSON panel is used as it is (edit it by hand).";
            bar.appendChild(autoL);

            const main = el("div", "asd-il-main");
            const stage = el("div", "asd-il-stage");
            const cv = el("div", "asd-il-canvas");
            const bgImg = el("img"); bgImg.style.display = "none";
            const sizeTag = el("div", "asd-il-size");
            cv.appendChild(bgImg);
            stage.append(cv, sizeTag);

            const ed = el("div", "asd-il-ed");
            const campo = (lbl, input, cls) => { const l = el("label", cls, lbl); ed.append(l, input); return input; };
            const ta = (rows, ph) => { const x = el("textarea"); x.rows = rows; x.placeholder = ph; return x; };
            const tx = (ph) => { const x = el("input"); x.type = "text"; x.placeholder = ph; return x; };
            const fila = (...hijos) => { const d = el("div", "asd-il-row"); d.append(...hijos); return d; };
            const chk = (txt) => { const l = el("label", "chk"); const c = el("input"); c.type = "checkbox"; l.append(c, document.createTextNode(" " + txt)); return [l, c]; };

            const gDesc = campo("Scene", ta(2, "High level description, at most 50 words: subject first, then medium and composition…"));
            const gBg = campo("Background", ta(2, "Required: walls, floor or ground, sky, weather, distant scenery, scene-wide light. Never movable objects."));
            gBg.title = "Ground, sky and floor always go here, never as boxes.";
            const [sOnL, sOn] = chk("Style");
            const sMode = el("select"); sMode.add(new Option("Photo", "photo")); sMode.add(new Option("Art", "art"));
            const sMedium = el("select"); MEDIUMS.forEach((m) => sMedium.add(new Option(m, m)));
            campo("", fila(sOnL, sMode, sMedium), "sub");
            sOnL.title = "Adds style_description. Photo: aesthetics, lighting, photo, medium. Art: aesthetics, lighting, medium, art_style.";
            const sAes = campo("Aesthetics", tx("cinematic, moody, high contrast…"));
            const sLight = campo("Lighting", tx("soft golden hour light from the left…"));
            const sPhoto = campo("Photo", tx("35mm, shallow depth of field, eye level…"));
            const sArt = campo("Art style", tx("flat vector illustration, thick outlines…"));
            const sPal = campo("Palette", tx("#1B2A41, #F2E8CF … (up to 16)"));
            const styleFields = [sMode, sMedium, sAes, sLight, sPhoto, sArt, sPal];
            const gIns = campo("Analyze", ta(2, "Extra instructions for Analyze Image (optional)…"));
            gIns.title = "Added to the fixed instructions of Analyze Image, for example: describe the clothes in detail.";
            gIns.oninput = () => { st.instructions = gIns.value; guardar(); };

            const iHead = el("div", "asd-il-hint");
            campo("Box", iHead, "sub");
            const iType = el("select"); Object.keys(LABELS).forEach((k) => iType.add(new Option(LABELS[k].name, k)));
            const [iPosL, iPos] = chk("Use the box");
            iPosL.title = "Off: the element goes in the JSON without bbox, and the model places it.";
            const iDesc = ta(3, "30-60 words: identity first, then the main attributes (colors, materials, pose…)");
            const iText = ta(2, "Exact text to render (line breaks are kept)");
            const iPal = tx("#RRGGBB, … (up to 5)");
            const fType = campo("Type", fila(iType, iPosL));
            const fDesc = campo("Description", iDesc);
            const fText = campo("Text", iText), fPal = campo("Palette", iPal);
            const itemFields = [fType, fDesc, fText, fPal];

            const right = el("div", "asd-il-right");
            right.append(ed, el("div", "asd-il-hint", "JSON caption sent to Ideogram 4.6 (bbox = y_min, x_min, y_max, x_max in 0-1000)"));
            const status = el("div", "asd-il-status");
            right.appendChild(status);
            const aviso = (txt, warn = false) => { status.textContent = txt; status.classList.toggle("warn", warn); };
            const jsonTa = el("textarea", "json"); jsonTa.spellcheck = false;
            jsonTa.placeholder = "Fill the scene and the boxes and the JSON appears here. With only the Scene field it is a plain prompt.";
            jsonTa.oninput = () => { st.json = jsonTa.value; guardar(); };
            right.appendChild(jsonTa);
            main.append(stage, right);
            root.append(bar, main);

            // El canvas de ComfyUI no debe recibir los clics ni las teclas del editor.
            for (const ev of ["pointerdown", "mousedown", "wheel", "keydown", "keyup", "contextmenu"]) {
                root.addEventListener(ev, (e) => e.stopPropagation());
            }

            // ---------- tamaño ----------
            const resolver = (name) => {
                const inp = self.inputs?.find((i) => i.widget?.name === name);
                if (inp?.link != null) {
                    const link = app.graph?.links?.[inp.link];
                    const origin = link ? app.graph.getNodeById(link.origin_id) : null;
                    const outName = origin?.outputs?.[link.origin_slot]?.name || "";
                    const w = origin?.widgets?.find((x) => String(x.name).toLowerCase() === String(outName).toLowerCase());
                    const v = Math.round(Number(w?.value));
                    return Number.isFinite(v) && v > 0 ? v : null;
                }
                const v = Math.round(Number(self.widgets?.find((x) => x.name === name)?.value));
                return Number.isFinite(v) && v > 0 ? v : null;
            };
            const tamano = () => {
                const w = resolver("width"), h = resolver("height");
                return w && h ? [w, h] : lastSize;
            };
            let drawn = "";
            const encajar = () => {
                const [w, h] = tamano();
                const sw = stage.clientWidth - 12, sh = stage.clientHeight - 12;
                if (sw <= 0 || sh <= 0) return;
                const k = Math.min(sw / w, sh / h);
                cv.style.width = `${w * k}px`; cv.style.height = `${h * k}px`;
                cv.style.left = `${(stage.clientWidth - w * k) / 2}px`; cv.style.top = `${(stage.clientHeight - h * k) / 2}px`;
                sizeTag.textContent = `${w} × ${h}`;
                drawn = `${w}x${h}`;
            };
            new ResizeObserver(encajar).observe(stage);

            // ---------- fondo ----------
            // Como findImageFile() de Resolution Calc: atraviesa reroutes y nodos de paso
            // hasta el fichero de input/ del que sale la imagen. Multi Image Reference (y su
            // Out) sirve un fichero por salida: se le pregunta por la que llega. Si no hay
            // fichero, la miniatura que ensene el nodo de origen (imgs), y si no, la de la
            // ultima ejecucion o del ultimo Analyze.
            const fuenteImagen = () => {
                const g = self.graph || app.graph;
                const enlace = (id) => g?.links?.get?.(id) ?? g?.links?.[id];
                let inp = self.inputs?.find((i) => i.name === "image");
                for (let guard = 0; guard < 16; guard++) {
                    if (!inp || inp.link == null) return { conectado: guard > 0 };
                    const link = enlace(inp.link);
                    const origin = link ? g.getNodeById(link.origin_id) : null;
                    if (!origin) return { conectado: true };
                    const served = origin.asdRefFileForOutput?.(link.origin_slot);
                    if (served) return { conectado: true, file: served };
                    const w = origin.widgets?.find((x) => x.name === "image");
                    if (typeof w?.value === "string" && w.value) return { conectado: true, file: w.value };
                    const sig = origin.inputs?.find((i) => i.link != null && (i.type === "IMAGE" || i.type === "*"));
                    if (!sig) {
                        const src = origin.imgs?.[0]?.src;
                        return { conectado: true, src };
                    }
                    inp = sig;
                }
                return { conectado: true };
            };
            const fondo = () => {
                const f = fuenteImagen();
                let url = "";
                if (f.file) {
                    const name = String(f.file).replace(/\s*\[(input|output|temp)\]$/, "");
                    const tipo = /\[output\]$/.test(f.file) ? "output" : /\[temp\]$/.test(f.file) ? "temp" : "input";
                    const parts = name.split(/[\\/]/);
                    const file = parts.pop();
                    url = api.apiURL(`/view?filename=${encodeURIComponent(file)}&type=${tipo}&subfolder=${encodeURIComponent(parts.join("/"))}`);
                } else if (f.conectado) url = f.src || bgExec;
                if (url !== bgImg.dataset.src) { bgImg.dataset.src = url; if (url) bgImg.src = url; }
                bgImg.style.display = url ? "" : "none";
                bgImg.style.opacity = st.bg_opacity;
            };

            // ---------- cajas ----------
            const pintar = () => {
                cv.querySelectorAll(".asd-il-box").forEach((b) => b.remove());
                st.items.forEach((it, i) => {
                    const L = LABELS[it.type] || LABELS.obj;
                    const [x1, y1, x2, y2] = it.box;
                    const b = el("div", "asd-il-box" + (i === sel ? " sel" : "") + (it.positioned === false ? " free" : ""));
                    Object.assign(b.style, { left: `${x1 * 100}%`, top: `${y1 * 100}%`, width: `${(x2 - x1) * 100}%`,
                        height: `${(y2 - y1) * 100}%`, borderColor: L.color, background: L.fill });
                    const tg = el("div", "asd-il-tag");
                    tg.style.background = L.color;
                    const snip = (it.type === "text" ? it.text : it.desc) || "";
                    tg.textContent = `#${i + 1} ${L.name}${snip ? ": " + snip.replace(/\n/g, " ") : ""}`;
                    b.appendChild(tg);
                    b.onpointerdown = (e) => arrastrar(e, i, "move");
                    if (i === sel) {
                        for (const [h, cx, cy] of [["nw", 0, 0], ["ne", 1, 0], ["sw", 0, 1], ["se", 1, 1]]) {
                            const hd = el("div", "asd-il-h");
                            Object.assign(hd.style, { left: `calc(${cx * 100}% - 6px)`, top: `calc(${cy * 100}% - 6px)`,
                                cursor: h === "nw" || h === "se" ? "nwse-resize" : "nesw-resize" });
                            hd.onpointerdown = (e) => arrastrar(e, i, h);
                            b.appendChild(hd);
                        }
                    }
                    cv.appendChild(b);
                });
                cv.onpointerdown = (e) => { if (e.target === cv || e.target === bgImg) { sel = -1; pintar(); ficha(); } };
            };

            const arrastrar = (e, i, modo) => {
                e.stopPropagation(); e.preventDefault();
                if (sel !== i) { sel = i; pintar(); ficha(); }
                const r = cv.getBoundingClientRect();
                const ini = [...st.items[i].box], x0 = e.clientX, y0 = e.clientY;
                let movido = false;
                const mover = (ev) => {
                    const dx = (ev.clientX - x0) / r.width, dy = (ev.clientY - y0) / r.height;
                    if (!movido && Math.abs(ev.clientX - x0) + Math.abs(ev.clientY - y0) < 3) return;
                    movido = true;
                    let [x1, y1, x2, y2] = ini;
                    if (modo === "move") {
                        const w = x2 - x1, h = y2 - y1;
                        x1 = Math.min(1 - w, Math.max(0, x1 + dx)); y1 = Math.min(1 - h, Math.max(0, y1 + dy));
                        x2 = x1 + w; y2 = y1 + h;
                    } else {
                        if (modo.includes("w")) x1 = Math.min(x2 - MIN_BOX, Math.max(0, x1 + dx));
                        if (modo.includes("e")) x2 = Math.max(x1 + MIN_BOX, Math.min(1, x2 + dx));
                        if (modo.includes("n")) y1 = Math.min(y2 - MIN_BOX, Math.max(0, y1 + dy));
                        if (modo.includes("s")) y2 = Math.max(y1 + MIN_BOX, Math.min(1, y2 + dy));
                    }
                    st.items[i].box = [x1, y1, x2, y2];
                    const b = cv.querySelectorAll(".asd-il-box")[i];
                    Object.assign(b.style, { left: `${x1 * 100}%`, top: `${y1 * 100}%`, width: `${(x2 - x1) * 100}%`, height: `${(y2 - y1) * 100}%` });
                };
                // En fase de captura: con Nodes 2.0 el WidgetDOM de Vue hace stop de
                // pointermove/pointerup y no subirian hasta window mientras el raton este en el nodo.
                const soltar = () => {
                    window.removeEventListener("pointermove", mover, true);
                    window.removeEventListener("pointerup", soltar, true);
                    window.removeEventListener("pointercancel", soltar, true);
                    // Mover una caja sin posicion se la da.
                    if (movido && st.items[i].positioned === false) { st.items[i].positioned = true; cambio(); }
                    else if (movido) cambio(false);
                };
                window.addEventListener("pointermove", mover, true);
                window.addEventListener("pointerup", soltar, true);
                window.addEventListener("pointercancel", soltar, true);
            };

            const nueva = (type) => {
                const n = st.items.length % 6;
                st.items.push({ type, desc: "", text: type === "text" ? "" : undefined, palette: "", positioned: true,
                    box: [0.3 + n * 0.03, 0.3 + n * 0.03, 0.7 + n * 0.03 - 0.05, 0.5 + n * 0.03] });
                sel = st.items.length - 1;
                cambio();
                (type === "text" ? iText : iDesc).focus();
            };

            // ---------- ficha ----------
            const mostrar = (f, si) => { f.previousSibling.style.display = f.style.display = si ? "" : "none"; };
            const ficha = () => {
                const s = st.scene, sd = s.style;
                gDesc.value = s.description; gBg.value = s.background;
                sOn.checked = !!sd.on; sMode.value = sd.mode; sMedium.value = MEDIUMS.includes(sd.medium) ? sd.medium : "photograph";
                sAes.value = sd.aesthetics; sLight.value = sd.lighting; sPhoto.value = sd.photo; sArt.value = sd.art_style; sPal.value = sd.palette;
                sMode.disabled = sMedium.disabled = !sd.on;
                for (const f of [sAes, sLight, sPal]) mostrar(f, sd.on);
                mostrar(sPhoto, sd.on && sd.mode === "photo");
                mostrar(sArt, sd.on && sd.mode !== "photo");
                const it = st.items[sel];
                iHead.textContent = it ? `#${sel + 1} selected${it.type === "obj" ? ` · ${palabras(it.desc)} words` : ""}`
                    : "Click a box to edit it, or add one with + Object / + Text.";
                itemFields.forEach((f) => mostrar(f, !!it));
                if (!it) return;
                iType.value = LABELS[it.type] ? it.type : "obj"; iPos.checked = it.positioned !== false;
                iDesc.value = it.desc || ""; iText.value = it.text || ""; iPal.value = it.palette || "";
                mostrar(fText, it.type === "text");
            };
            const enlazar = (input, fn, rehacer = false) => input.addEventListener("input", () => { fn(input.value); cambio(rehacer); });
            enlazar(gDesc, (v) => (st.scene.description = v));
            enlazar(gBg, (v) => (st.scene.background = v));
            sOn.onchange = () => { st.scene.style.on = sOn.checked; cambio(); };
            sMode.onchange = () => {
                st.scene.style.mode = sMode.value;
                // Photo va con photograph; al pasar a Art, un medio que no sea foto.
                if (sMode.value === "photo") st.scene.style.medium = "photograph";
                else if (st.scene.style.medium === "photograph") st.scene.style.medium = "illustration";
                cambio();
            };
            sMedium.onchange = () => { st.scene.style.medium = sMedium.value; cambio(false); };
            enlazar(sAes, (v) => (st.scene.style.aesthetics = v));
            enlazar(sLight, (v) => (st.scene.style.lighting = v));
            enlazar(sPhoto, (v) => (st.scene.style.photo = v));
            enlazar(sArt, (v) => (st.scene.style.art_style = v));
            enlazar(sPal, (v) => (st.scene.style.palette = v));
            iType.onchange = () => { st.items[sel].type = iType.value; cambio(); };
            iPos.onchange = () => { st.items[sel].positioned = iPos.checked; cambio(); };
            iDesc.addEventListener("input", () => {
                st.items[sel].desc = iDesc.value;
                if (st.items[sel].type === "obj") iHead.textContent = `#${sel + 1} selected · ${palabras(iDesc.value)} words`;
                cambio(false);
            });
            enlazar(iText, (v) => (st.items[sel].text = v));
            enlazar(iPal, (v) => (st.items[sel].palette = v));

            // ---------- JSON ----------
            const bonito = (txt) => { try { return txt.startsWith("{") ? JSON.stringify(JSON.parse(txt), null, 2) : txt; } catch { return txt; } };
            const generar = (forzar) => {
                if (!st.auto && !forzar) return;
                const [txt, avisos] = compilar(st);
                if (forzar) {
                    aviso(!txt ? "Empty: write a Scene description, or add boxes with + Object / + Text, or Analyze Image."
                        : avisos.length ? `⚠ ${avisos.join(" · ")}`
                        : `✔ JSON · ${st.items.length} box(es)`, !txt || avisos.length > 0);
                    jsonTa.animate([{ background: "#1f4a35" }, { background: "#15181d" }], { duration: 600 });
                }
                jsonTa.value = bonito(txt);
                st.json = txt;
                guardar();
                const hecho = enviar(forzar);
                if (hecho) aviso(forzar ? `${status.textContent} · sent to Positive` : "✔ sent to Positive", status.classList.contains("warn") && forzar);
            };

            // Auto send: el JSON va al Positive de Academia SD, como en el Prompt Enhancer.
            // Solo si ha cambiado (o siempre con Generate), para no reescribirlo al abrir el workflow.
            let enviado = null;
            const enviar = (todo = false, texto = null) => {
                if ((!st.auto && texto === null) || !leido) return false;
                const pos = target(POSITIVE);
                if (pos === undefined) { aviso("⚠ several Positive nodes: select the one to send to", true); return false; }
                if (pos === null && texto !== null) { aviso("⚠ no Academia SD CLIP Text Encode (Positive) in the workflow", true); return false; }
                const t = texto ?? st.json;
                if (!pos || (!todo && t === enviado)) return false;
                pos.asdSetText(t);
                enviado = t;
                app.graph.setDirtyCanvas(true, true);
                return true;
            };

            const origen = (output, id, name) => {
                const v = output[id]?.inputs?.[name];
                return Array.isArray(v) ? v : null;
            };
            // Los nodos de los que depende un enlace, para encolar solo eso.
            const aguasArriba = (output, enlaces) => {
                const prompt = {}, pend = enlaces.map((l) => String(l[0]));
                while (pend.length) {
                    const id = pend.pop();
                    if (prompt[id] || !output[id]) continue;
                    prompt[id] = structuredClone(output[id]);
                    for (const v of Object.values(output[id].inputs || {})) if (Array.isArray(v)) pend.push(String(v[0]));
                }
                return prompt;
            };
            const analizar = async () => {
                anaBtn.disabled = true;
                try {
                    const { output } = await app.graphToPrompt();
                    const id = String(self.id);
                    if (!output[id]) throw new Error("the node is bypassed or muted");
                    const img = origen(output, id, "image");
                    const vlm = origen(output, id, "vlm") || origen(output, id, "clip");
                    if (!img) throw new Error("connect an image to analyze");
                    if (!vlm) throw new Error("connect a Qwen3-VL text encoder to 'vlm' or 'clip'");
                    aviso("Analyzing the image …");
                    const prompt = aguasArriba(output, [img, vlm]);
                    prompt.ideogram_analyze = { class_type: "AcademiaSD_IdeogramLayoutAnalyze",
                        inputs: { vlm, image: img, instructions: st.instructions } };
                    const outputs = await runPrompt(prompt);
                    const res = JSON.parse(outputs.ideogram_analyze?.ideogram_layout_analysis?.[0] || "{}");
                    self.asdIdeogramExec({ ideogram_layout_bg: outputs.ideogram_analyze?.ideogram_layout_bg });
                    const nuevas = res.items || [];
                    if (!nuevas.length && !res.description) { aviso("⚠ The model found nothing to place.", true); return; }
                    const reemplazar = !st.items.length || confirm(`Replace the ${st.items.length} current box(es) and the scene with `
                        + `the ${nuevas.length} found? (Cancel adds the boxes and keeps the scene)`);
                    st.items = reemplazar ? nuevas : st.items.concat(nuevas);
                    if (reemplazar) {
                        if (res.description) st.scene.description = res.description;
                        if (res.background) st.scene.background = res.background;
                        if (res.style) st.scene.style = Object.assign(estadoVacio().scene.style, res.style);
                    }
                    sel = -1;
                    cambio();
                    generar(true);
                    const libres = nuevas.filter((it) => it.positioned === false).length;
                    aviso(`✔ ${nuevas.length} box(es) from the image${libres ? ` · ${libres} without a valid box (dashed, no bbox)` : ""}`, libres > 0);
                } catch (e) {
                    aviso(`⚠ ${e.message}`, true);
                } finally {
                    anaBtn.disabled = false;
                }
            };

            // repintar = las cajas o los campos visibles cambian; si no, solo se repintan las cajas.
            const cambio = (repintar = true) => {
                if (repintar) { pintar(); ficha(); } else pintar();
                if (st.auto) generar(false); else guardar();
            };

            const refrescar = () => {
                leer();
                leido = true;
                enviado = st.json;
                opac.value = st.bg_opacity; auto.checked = st.auto; jsonTa.readOnly = st.auto; gIns.value = st.instructions;
                jsonTa.value = bonito(st.json || "");
                sel = -1; pintar(); ficha(); fondo(); encajar();
            };
            this.asdIdeogramRefresh = refrescar;
            this.asdIdeogramExec = (msg) => {
                const info = msg?.ideogram_layout?.[0];
                if (info) lastSize = [info.width, info.height];
                const bg = msg?.ideogram_layout_bg?.[0];
                if (bg) bgExec = api.apiURL(`/view?filename=${encodeURIComponent(bg.filename)}&type=${bg.type}&subfolder=${encodeURIComponent(bg.subfolder || "")}&t=${Date.now()}`);
                fondo(); encajar();
            };

            const onSizes = () => { encajar(); fondo(); };
            window.addEventListener("academia:sizes-changed", onSizes);
            const onRemoved = this.onRemoved;
            this.onRemoved = function () { window.removeEventListener("academia:sizes-changed", onSizes); onRemoved?.apply(this, arguments); };
            const onDraw = this.onDrawForeground;
            // En cada repintado: el tamano y la imagen del Load Image pueden cambiar sin evento propio.
            this.onDrawForeground = function () { onDraw?.apply(this, arguments); const [w, h] = tamano(); if (`${w}x${h}` !== drawn) encajar(); fondo(); };
            const onConn = this.onConnectionsChange;
            this.onConnectionsChange = function () { const r2 = onConn?.apply(this, arguments); setTimeout(() => { fondo(); encajar(); }, 0); return r2; };

            this.addDOMWidget("editor", "ideogram_layout", root, { getMinHeight: () => 460, serialize: false });
            this.setSize([Math.max(this.size[0], 940), Math.max(this.size[1], 720)]);
            // Nodo nuevo (no viene de un workflow): sigue donde se dejo, con current.json.
            setTimeout(() => {
                refrescar();
                if (!self.asdIdeogramConfigured && !st.items.length) cargar("current").catch(() => {});
            }, 0);
            return r;
        };

        // Los widgets guardados llegan despues de onNodeCreated: se relee el estado.
        const onConfigure = nodeType.prototype.onConfigure;
        nodeType.prototype.onConfigure = function () {
            const r = onConfigure?.apply(this, arguments);
            this.asdIdeogramConfigured = true;
            setTimeout(() => this.asdIdeogramRefresh?.(), 0);
            return r;
        };

        const onExecuted = nodeType.prototype.onExecuted;
        nodeType.prototype.onExecuted = function (message) {
            onExecuted?.apply(this, arguments);
            this.asdIdeogramExec?.(message);
        };
    },
});
