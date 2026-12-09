"""Ideogram Layout: editor de cajas para el caption JSON de Ideogram 4.6.

Hermano de MOSS Layout, con el esquema de Ideogram (docs/prompting.md y
caption_verifier.py del repo oficial):

    {"high_level_description": ...,
     "style_description": {aesthetics, lighting, photo | (medium, art_style), medium, color_palette},
     "compositional_deconstruction": {"background": ...,
                                      "elements": [{"type": "obj"|"text", "bbox", "text", "desc", "color_palette"}]}}

* Las cajas son `[y_min, x_min, y_max, x_max]` normalizadas 0-1000 (origen arriba a
  la izquierda), asi que no dependen de la resolucion. El editor las guarda en 0..1.
* El orden de las claves es el que exige el verificador oficial; el JSON va compacto
  (separators=(",", ":"), ensure_ascii=False), como en el pipeline.
* Sin prompt negativo: 4.6 funciona sin CFG.

Sibling of MOSS Layout with Ideogram 4.6's caption schema. Boxes are
[y_min, x_min, y_max, x_max] in 0-1000, key order follows the official verifier,
and there is no negative prompt (4.6 is CFG-free).
"""

import json
import os
import re

import comfy.utils
import folder_paths
import numpy as np
from aiohttp import web
from PIL import Image
from server import PromptServer

try:
    from .. import __version__ as ACADEMIASD_VERSION
except Exception:
    ACADEMIASD_VERSION = "2.7.8"

TYPES = ("obj", "text")
MEDIUMS = ("photograph", "illustration", "3d_render", "painting", "graphic_design")
STYLE_PALETTE_MAX, ELEMENT_PALETTE_MAX = 16, 5
GENERICA = {"obj": "An object.", "text": "Text."}
MAX_ELEMENTS = 12  # lo que pide ANALIZAR; el modelo no siempre lo respeta

VISION_BLOCK = "<|vision_start|><|image_pad|><|vision_end|>"
# Resumen de las reglas del magic prompt oficial (text_to_image_v1.txt). Cuadricula
# 0-1000 en x1,y1,x2,y2, la nativa de Qwen3-VL; se pasa a y1,x1,y2,x2 al compilar.
ANALIZAR = (
    "Describe this image as a structured caption for an image generator, to rebuild it. Output one JSON object "
    "and nothing else:\n"
    '{"high_level_description": "...", "medium": "...", "aesthetics": "...", "lighting": "...", "photo": "...", '
    '"art_style": "...", "color_palette": ["#RRGGBB"], "background": "...", '
    '"elements": [{"type": "obj", "bbox_2d": [x1, y1, x2, y2], "desc": "..."}, '
    '{"type": "text", "bbox_2d": [x1, y1, x2, y2], "text": "...", "desc": "..."}]}\n'
    "high_level_description: one sentence, at most 50 words, starting with the subject: subjects, medium and "
    "composition.\n"
    "medium: one of photograph, illustration, 3d_render, painting, graphic_design. photo: camera and framing, only "
    "for photographs. art_style: the art style, only for the other mediums. aesthetics: a few keywords. lighting: "
    "the light. color_palette: the 3 to 6 dominant colors as uppercase #RRGGBB.\n"
    "background: the scene shell only: walls, floor or ground and its state, sky, weather, distant scenery, "
    "blurred crowds, scene-wide light. Never furniture, people, animals or objects that could be moved.\n"
    "elements: the subjects, objects and legible texts, the largest and most important first, at most 12. One "
    "subject is ONE element: a person, an animal, a car or a building is never split into parts. Sky, ground, "
    "floor and walls are never elements, and no element covers the whole image. Leave out small clutter.\n"
    "Every legible sign, title, label or caption is its own type text element with its exact text; the board or "
    "object it is printed on can be a separate obj element.\n"
    "- bbox_2d: x from the left edge (0) to the right edge (1000), y from the top edge (0) to the bottom edge "
    "(1000); the box tightly encloses the element.\n"
    "- desc: 30 to 60 words, identity first, then the main attributes (people: skin tone, hair, each garment with "
    "its color, expression, pose; objects: shape, material, color, distinctive parts). No shadows, no camera words, "
    "no names of real people. For text: size, position, typeface category, weight and color.\n"
    "- text: only for type text: every character exactly as written, in its own script, \\n between lines; one "
    "element per text block.\n"
    "Commit to one value for every property: never 'or', 'various', 'such as'."
)
PRIORIDAD = ("\nThe user also asks for the following. It takes priority over the rules above, except the JSON "
             "format and bbox_2d, which must stay the same:\n")


def _hex(c):
    """'#abc', 'abc', '#aabbcc' o 'aabbcc' -> '#AABBCC'; otra cosa -> None."""
    c = str(c).strip().lstrip("#")
    if re.fullmatch(r"[0-9a-fA-F]{3}", c):
        c = "".join(ch * 2 for ch in c)
    return "#" + c.upper() if re.fullmatch(r"[0-9a-fA-F]{6}", c) else None


def _paleta(v, maximo, donde, avisos):
    crudos = v if isinstance(v, list) else re.split(r"[,\s]+", str(v or ""))
    crudos = [c for c in (str(x).strip() for x in crudos) if c]
    ok = [h for h in (_hex(c) for c in crudos) if h]
    if len(ok) < len(crudos):
        avisos.append("{}: {} color(s) are not #RRGGBB and were left out".format(donde, len(crudos) - len(ok)))
    if len(ok) > maximo:
        avisos.append("{}: {} colors, only the first {} are used".format(donde, len(ok), maximo))
    return ok[:maximo]


def _bbox(box):
    """[x1,y1,x2,y2] en 0..1 -> [y_min,x_min,y_max,x_max] enteros 0-1000."""
    x1, y1, x2, y2 = (min(1.0, max(0.0, float(v))) for v in box)
    x1, x2 = sorted((x1, x2))
    y1, y2 = sorted((y1, y2))
    return [int(round(y1 * 1000)), int(round(x1 * 1000)), int(round(y2 * 1000)), int(round(x2 * 1000))]


def _t(v):
    return str(v or "").strip()


def compilar(data):
    """Caption JSON de Ideogram 4.6 desde el estado del editor. Devuelve (texto, avisos).
    Sin cajas ni fondo ni estilo, la descripcion general sola (un prompt normal)."""
    avisos = []
    s = data.get("scene") or {}
    hld, fondo = _t(s.get("description")), _t(s.get("background"))

    style = None
    st = s.get("style") or {}
    if st.get("on"):
        medium = _t(st.get("medium")) or "photograph"
        es_foto = st.get("mode", "photo") == "photo"
        style = {"aesthetics": _t(st.get("aesthetics")), "lighting": _t(st.get("lighting"))}
        if es_foto:
            style["photo"] = _t(st.get("photo"))
            style["medium"] = medium
        else:
            style["medium"] = medium
            style["art_style"] = _t(st.get("art_style"))
        vacios = [k for k, v in style.items() if not v]
        if vacios:
            avisos.append("style: {} empty".format(", ".join(vacios)))
        pal = _paleta(st.get("palette"), STYLE_PALETTE_MAX, "style palette", avisos)
        if pal:
            style["color_palette"] = pal

    elements = []
    for i, it in enumerate(data.get("items") or []):
        tipo = it.get("type") if it.get("type") in TYPES else "obj"
        text = str(it.get("text") or "")
        if tipo == "text" and not text.strip():
            avisos.append("box #{}: text box without text left out".format(i + 1))
            continue
        e = {"type": tipo}
        if it.get("positioned", True):
            e["bbox"] = _bbox(it.get("box") or [0.25, 0.25, 0.75, 0.75])
        if tipo == "text":
            e["text"] = text
        e["desc"] = _t(it.get("desc")) or GENERICA[tipo]
        pal = _paleta(it.get("palette"), ELEMENT_PALETTE_MAX, "box #{} palette".format(i + 1), avisos)
        if pal:
            e["color_palette"] = pal
        elements.append(e)

    if not elements and not fondo and style is None:
        return hld, avisos
    if not fondo:
        avisos.append("background is empty (the schema requires it)")
    out = {}
    if hld:
        out["high_level_description"] = hld
    if style is not None:
        out["style_description"] = style
    out["compositional_deconstruction"] = {"background": fondo, "elements": elements}
    return json.dumps(out, ensure_ascii=False, separators=(",", ":")), avisos


def _vista_fondo(image):
    """Copia pequena del fondo en temp, para que el editor la ensene."""
    arr = (image[0].cpu().numpy().clip(0, 1) * 255).astype(np.uint8)
    img = Image.fromarray(arr)
    img.thumbnail((1024, 1024))
    name = "ideogram_layout_bg_{}.png".format(os.getpid())
    img.save(os.path.join(folder_paths.get_temp_directory(), name))
    return [{"filename": name, "subfolder": "", "type": "temp"}]


class AcademiaIdeogramLayout:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "clip": ("CLIP", {"tooltip": "The Ideogram text encoder (Qwen3-VL 8B, type ideogram4)."}),
                "width": ("INT", {"default": 1024, "min": 256, "max": 8192, "step": 16,
                                  "tooltip": "Only gives the canvas its shape: boxes are stored in 0-1000."}),
                "height": ("INT", {"default": 1024, "min": 256, "max": 8192, "step": 16}),
                # Estado del editor (lo escribe el JS).
                "layout_data": ("STRING", {"default": "{}", "multiline": False}),
            },
            "optional": {
                "image": ("IMAGE", {"tooltip": "Background reference shown behind the boxes. "
                                               "Only for placing them: it does not reach the model."}),
                "vlm": ("CLIP", {"tooltip": "Optional Qwen3-VL text encoder (as in the Prompt Enhancer) for the "
                                            "Analyze Image button. The Ideogram text encoder itself works."}),
            },
        }

    RETURN_TYPES = ("CONDITIONING", "STRING")
    RETURN_NAMES = ("positive", "prompt")
    FUNCTION = "run"
    CATEGORY = "Academia SD/Ideogram"
    DESCRIPTION = "Box editor for Ideogram 4.6 JSON captions (text-to-image). No negative prompt: 4.6 is CFG-free."

    def run(self, clip, width, height, layout_data, image=None, vlm=None):
        try:
            data = json.loads(layout_data or "{}")
        except ValueError:
            data = {}
        manual = str(data.get("json") or "").strip()
        if data.get("auto", True) or not manual:
            prompt, avisos = compilar(data)
        else:
            prompt, avisos = manual, []
        for a in avisos:
            print("[Ideogram Layout v{}] {}".format(ACADEMIASD_VERSION, a))
        positive = clip.encode_from_tokens_scheduled(clip.tokenize(prompt))
        ui = {"ideogram_layout": [{"width": width, "height": height, "json": prompt}]}
        if image is not None:
            ui["ideogram_layout_bg"] = _vista_fondo(image)
        return {"ui": ui, "result": (positive, prompt)}


def _primer_json(text):
    """El primer objeto JSON de la respuesta; si llega cortado, se cierra quitando
    elementos del final hasta que sea valido (como en MOSS Layout)."""
    text = re.sub(r"<think>.*?(?:</think>|$)", "", text, flags=re.DOTALL)
    i = text.find("{")
    if i < 0:
        return {}
    frag = text[i:]
    while True:
        try:
            return json.JSONDecoder().raw_decode(frag)[0]
        except ValueError:
            pass
        try:
            return json.loads(_cerrar(frag))
        except ValueError:
            k = max(frag.rfind("},"), frag.rfind("}]"))
            if k <= 0:
                return {}
            frag = frag[:k + 1]


def _cerrar(text):
    pila, en_cadena, escape = [], False, False
    for ch in text:
        if en_cadena:
            if escape:
                escape = False
            elif ch == "\\":
                escape = True
            elif ch == '"':
                en_cadena = False
        elif ch == '"':
            en_cadena = True
        elif ch in "{[":
            pila.append("}" if ch == "{" else "]")
        elif ch in "}]" and pila:
            pila.pop()
    text = re.sub(r"[,:\s]+$", "", text + ('"' if en_cadena else ""))
    return text + "".join(reversed(pila))


class AcademiaIdeogramLayoutAnalyze:
    """Lo encola el boton Analyze Image: mira la imagen con un Qwen3-VL y devuelve la
    escena, el estilo y los elementos con cajas en 0..1."""

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "vlm": ("CLIP", {"tooltip": "A Qwen3-VL text encoder."}),
                "image": ("IMAGE",),
            },
            "optional": {
                "instructions": ("STRING", {"default": "", "multiline": True}),
            },
        }

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        return float("nan")

    RETURN_TYPES = ("STRING",)
    RETURN_NAMES = ("layout",)
    FUNCTION = "analyze"
    OUTPUT_NODE = True
    CATEGORY = "Academia SD/Ideogram"

    def analyze(self, vlm, image, instructions=""):
        img = image[:1]
        h, w = int(img.shape[1]), int(img.shape[2])
        k = min(1.0, (1024 * 1024 / float(h * w)) ** 0.5)
        if k < 1:
            img = comfy.utils.common_upscale(img.movedim(-1, 1), max(16, int(w * k)), max(16, int(h * k)),
                                             "area", "disabled").movedim(1, -1)
        peticion = ANALIZAR + (PRIORIDAD + instructions.strip() if instructions.strip() else "")
        text = ("<|im_start|>user\n{}{}<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n"
                .format(VISION_BLOCK, peticion))
        # 12 elementos de 30-60 palabras caben en ~1500 tokens. En greedy el modelo a veces
        # entra en bucle repitiendo elementos: el tope corta el bucle y _primer_json cierra el JSON.
        ids = vlm.generate(vlm.tokenize(text, images=[img]), do_sample=False, max_length=2048)
        data = _primer_json(vlm.decode(ids))
        items, vistos = [], set()
        for it in data.get("elements") or data.get("items") or []:
            if not isinstance(it, dict):
                continue
            tipo = "text" if it.get("type") == "text" else "obj"
            clave = (tipo, _t(it.get("desc")).lower(), str(it.get("text") or ""), str(it.get("bbox_2d")))
            if clave in vistos:
                continue
            vistos.add(clave)
            if len(items) >= MAX_ELEMENTS:
                break
            item = {"type": tipo, "desc": _t(it.get("desc")), "palette": "", "positioned": False,
                    "box": [0.35, 0.35, 0.65, 0.65]}
            b = it.get("bbox_2d") or it.get("bbox")
            if isinstance(b, list) and len(b) == 4 and all(isinstance(v, (int, float)) for v in b):
                x1, y1, x2, y2 = (min(1.0, max(0.0, v / 1000.0)) for v in b)
                x1, x2 = sorted((x1, x2))
                y1, y2 = sorted((y1, y2))
                # Una caja de casi toda la imagen repite el fondo: fuera.
                if tipo == "obj" and (x2 - x1) * (y2 - y1) > 0.9:
                    continue
                if x2 - x1 >= 0.005 and y2 - y1 >= 0.005:
                    item["box"], item["positioned"] = [x1, y1, x2, y2], True
            if tipo == "text":
                item["text"] = str(it.get("text") or "")
            items.append(item)
        medium = _t(data.get("medium")).lower().replace(" ", "_")
        medium = medium if medium in MEDIUMS else "photograph"
        avisos = []
        style = {"on": True, "mode": "photo" if medium == "photograph" else "art", "medium": medium,
                 "aesthetics": _t(data.get("aesthetics")), "lighting": _t(data.get("lighting")),
                 "photo": _t(data.get("photo")), "art_style": _t(data.get("art_style")),
                 "palette": ", ".join(_paleta(data.get("color_palette"), STYLE_PALETTE_MAX, "palette", avisos))}
        out = {"description": _t(data.get("high_level_description")), "background": _t(data.get("background")),
               "style": style, "items": items}
        print("[Ideogram Layout v{}] analyzed: {} boxes".format(ACADEMIASD_VERSION, len(items)))
        # La imagen analizada va tambien al editor, de fondo, venga del nodo que venga.
        return {"ui": {"ideogram_layout_analysis": [json.dumps(out, ensure_ascii=False)],
                       "ideogram_layout_bg": _vista_fondo(image)},
                "result": (json.dumps(out, ensure_ascii=False),)}


# Layouts guardados y current.json (el ultimo estado), como en MOSS Layout pero en su carpeta.
LAYOUTS_DIR = os.path.join(os.path.dirname(os.path.dirname(__file__)), "ideogram_layouts")


def _layout_path(name):
    # El nombre llega por HTTP: nunca puede salir de LAYOUTS_DIR.
    name = "".join(c for c in str(name or "") if c.isalnum() or c in " -_").strip()
    return os.path.join(LAYOUTS_DIR, name + ".json") if name else None


@PromptServer.instance.routes.get("/academia/ideogram_layout/list")
async def ideogram_layout_list(request):
    names = sorted(f[:-5] for f in os.listdir(LAYOUTS_DIR) if f.endswith(".json")) if os.path.isdir(LAYOUTS_DIR) else []
    return web.json_response({"files": [n for n in names if n != "current"]})


@PromptServer.instance.routes.get("/academia/ideogram_layout/load")
async def ideogram_layout_load(request):
    path = _layout_path(request.query.get("name"))
    if not path or not os.path.isfile(path):
        return web.json_response({"error": "not found"}, status=404)
    with open(path, encoding="utf-8") as f:
        return web.json_response(json.load(f))


@PromptServer.instance.routes.post("/academia/ideogram_layout/save")
async def ideogram_layout_save(request):
    body = await request.json()
    path = _layout_path(body.get("name"))
    if not path or not isinstance(body.get("data"), dict):
        return web.json_response({"error": "invalid name or data"}, status=400)
    os.makedirs(LAYOUTS_DIR, exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(body["data"], f, ensure_ascii=False, indent=2)
    return web.json_response({"name": os.path.basename(path)[:-5]})


NODE_CLASS_MAPPINGS = {
    "AcademiaSD_IdeogramLayout": AcademiaIdeogramLayout,
    "AcademiaSD_IdeogramLayoutAnalyze": AcademiaIdeogramLayoutAnalyze,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "AcademiaSD_IdeogramLayout": "AcademiaSD Ideogram Layout 🗺️",
    "AcademiaSD_IdeogramLayoutAnalyze": "AcademiaSD Ideogram Layout Analyze",
}
