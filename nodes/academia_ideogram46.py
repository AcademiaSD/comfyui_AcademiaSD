"""Ideogram 4.6 con imagenes de referencia (edicion) en ComfyUI.

El modelo Ideogram 4 de ComfyUI no conoce las dos capas que 4.6 anade para las
referencias -- `ref_latent_proj` y `reference_latent_indicator` -- y las tira al
cargar ("unet unexpected"). Su `_forward` ademas ignora cualquier latente de
referencia, asi que un ReferenceLatent no hace nada. Este modulo parchea, al
importarse, lo justo para que 4.6 se comporte como el codigo oficial
(ideogram4.pipeline_ideogram4_6 / modeling_ideogram4_6):

* Deteccion: si el fichero trae `ref_latent_proj`, el modelo se crea con las dos
  capas y las carga. Ideogram 4.0 no las trae y queda exactamente como estaba.
* Secuencia [texto][referencias][imagen]: cada referencia son parches 4x4 del
  latente de 32 canales (512 valores por token, un token = 32x32 pixeles), con
  posiciones MRoPE que siguen al texto, un bloque por imagen, como Qwen-VL.
* `reference_latent_indicator` se suma a TODOS los tokens (indice 0 fuera de las
  referencias), tambien sin referencias: sin esto el texto a imagen de 4.6 en
  ComfyUI no es el oficial.

El nodo "Ideogram 4.6 References" ajusta cada imagen como el oficial (lados
multiplos de 32, como mucho 4096x4096 px, bicubico), la codifica con el VAE y la
cuelga del conditioning. Con referencias el oficial monta el prompt SIN el
"<|im_start|>assistant\\n" final; como el LLM es causal, quitar esos 3 tokens del
conditioning ya codificado da exactamente lo mismo que codificarlo sin ellos.

ComfyUI's Ideogram 4 model does not know the two layers 4.6 adds for reference
images and drops them on load; its `_forward` also ignores reference latents.
This module patches, on import, just enough for 4.6 to match the official code.
Ideogram 4.0 files (without `ref_latent_proj`) are left exactly as they were.
"""

import logging
import math

import numpy as np
import torch
import torch.nn.functional as F
from PIL import Image

import comfy.conds
import comfy.model_base
import comfy.model_detection
import comfy.ldm.ideogram4.model as i4

try:
    from .. import __version__ as ACADEMIASD_VERSION
except Exception:
    ACADEMIASD_VERSION = "2.7.8"

LOG = logging.getLogger("AcademiaSD.Ideogram46")

INPUT_IMAGE_LATENT_INDICATOR = 5      # ideogram4.constants
REF_PATCH = 4                         # parche 4x4 del latente de 32 canales
PIXELS_PER_REF_TOKEN = 8 * REF_PATCH  # VAE /8 x parche 4 = 32 px
MAX_REFERENCE_TOKENS = 20480
MAX_REFERENCE_PIXELS = 4096 * 4096
MIN_SIDE, MAX_SIDE, MAX_ASPECT = 256, 8192, 6.0
ASSISTANT_SUFFIX_TOKENS = 3           # "<|im_start|>", "assistant", "\n"
SLOTS = 10


# ---------------------------------------------------------------------------
# Parche del modelo / model patch
# ---------------------------------------------------------------------------

def _native():
    """ComfyUI 0.48+ (PR 18322) soporta Ideogram 4.6 de serie: capas, secuencia con
    referencias y recorte de los 3 tokens del asistente. Entonces no se parchea nada.
    ComfyUI 0.48+ supports Ideogram 4.6 natively; the patch then stays out of the way."""
    import inspect
    try:
        return "ref_in_channels" in inspect.signature(i4.Ideogram4Transformer2DModel.__init__).parameters
    except (TypeError, ValueError):
        return False


NATIVE = _native()


def _patch():
    if NATIVE:
        LOG.info("[AcademiaSD] Ideogram 4.6 supported natively by ComfyUI: patch not needed "
                 "(use the stock flux2-vae.safetensors as VAE)")
        return
    if getattr(i4, "_academiasd_ideogram46", False):
        return
    i4._academiasd_ideogram46 = True

    # 1) Deteccion: 4.6 trae ref_latent_proj -> el modelo se crea con esas capas.
    orig_detect = comfy.model_detection.detect_unet_config

    def detect_unet_config(state_dict, key_prefix, metadata=None):
        cfg = orig_detect(state_dict, key_prefix, metadata=metadata)
        key = "{}ref_latent_proj.weight".format(key_prefix)
        if isinstance(cfg, dict) and cfg.get("image_model") == "ideogram4" and key in state_dict:
            cfg["ref_in_channels"] = int(state_dict[key].shape[1])
        return cfg

    comfy.model_detection.detect_unet_config = detect_unet_config

    # 2) Las dos capas nuevas, con las operations de ComfyUI (cuantizacion, offload).
    cls = i4.Ideogram4Transformer2DModel
    orig_init = cls.__init__

    def __init__(self, *args, **kwargs):
        orig_init(self, *args, **kwargs)
        ric = kwargs.get("ref_in_channels")
        self.ref_in_channels = ric
        if ric:
            ops, dtype, device = kwargs["operations"], kwargs.get("dtype"), kwargs.get("device")
            emb = kwargs.get("num_attention_heads", 18) * kwargs.get("attention_head_dim", 256)
            self.ref_latent_proj = ops.Linear(ric, emb, bias=True, dtype=dtype, device=device)
            self.reference_latent_indicator = ops.Embedding(2, emb, dtype=dtype, device=device)

    cls.__init__ = __init__

    # 3) La secuencia con referencias.
    orig_forward = cls._forward

    def _forward(self, x, timesteps, context=None, attention_mask=None, transformer_options={}, **kwargs):
        if not getattr(self, "ref_in_channels", None):
            return orig_forward(self, x, timesteps, context, attention_mask, transformer_options, **kwargs)
        bs, c, gh, gw = x.shape
        t = 1.0 - timesteps
        if context is None:
            return -_run46(self, x, None, None, kwargs.get("ref_latents"), t, gh, gw, transformer_options)
        return -_run46(self, x, context, attention_mask, kwargs.get("ref_latents"), t, gh, gw, transformer_options)

    cls._forward = _forward

    # 4) model_base: el conditioning lleva las referencias hasta el modelo.
    mb = comfy.model_base.Ideogram4
    orig_mb_init = mb.__init__
    orig_extra = mb.extra_conds

    def mb_init(self, *args, **kwargs):
        orig_mb_init(self, *args, **kwargs)
        self.memory_usage_factor_conds = ("ref_latents",)

    def extra_conds(self, **kwargs):
        out = orig_extra(self, **kwargs)
        refs = kwargs.get("reference_latents", None)
        if refs:
            out["ref_latents"] = comfy.conds.CONDList([self.process_latent_in(r) for r in refs])
        return out

    def extra_conds_shapes(self, **kwargs):
        refs = kwargs.get("reference_latents", None)
        if not refs:
            return {}
        # Un token de referencia cubre 2x2 celdas del latente de 128 canales.
        n = sum(int(r.shape[-2]) * int(r.shape[-1]) // 4 for r in refs)
        return {"ref_latents": [1, 128, n]}

    mb.__init__ = mb_init
    mb.extra_conds = extra_conds
    mb.extra_conds_shapes = extra_conds_shapes
    LOG.info("[AcademiaSD] Ideogram 4.6 reference images enabled")


def _ref_tokens(lat):
    """Latente ComfyUI [b, 128, h, w] (parches 2x2 de 32 canales, /16) ->
    tokens oficiales [b, (h/2)*(w/2), 512] (parches 4x4, orden fila, columna, canal)."""
    b, c, h, w = lat.shape
    h, w = h - h % 2, w - w % 2
    lat = lat[:, :, :h, :w]
    ae = c // 4
    z = lat.reshape(b, ae, 2, 2, h, w).permute(0, 1, 4, 2, 5, 3).reshape(b, ae, h * 2, w * 2)
    gh, gw = (h * 2) // REF_PATCH, (w * 2) // REF_PATCH
    z = z.reshape(b, ae, gh, REF_PATCH, gw, REF_PATCH).permute(0, 2, 4, 3, 5, 1)
    return z.reshape(b, gh * gw, REF_PATCH * REF_PATCH * ae), (gh, gw)


def _ref_position_ids(grids, start, device):
    """MRoPE de Qwen-VL sobre [vision_start, tokens] * n, anclado tras el texto
    (pipeline_ideogram4_6._reference_position_ids)."""
    blocks, next_start = [], 0
    for gh, gw in grids:
        off = next_start + 1
        h_idx = torch.arange(gh, device=device).view(-1, 1).expand(gh, gw).reshape(-1)
        w_idx = torch.arange(gw, device=device).view(1, -1).expand(gh, gw).reshape(-1)
        blocks.append(torch.stack([torch.zeros_like(h_idx), h_idx, w_idx], dim=1) + off)
        next_start = off + max(gh, gw)
    pos = torch.cat(blocks, dim=0)
    return pos - int(pos.min()) + start


def _run46(self, x_chunk, context, attn_mask_chunk, ref_latents, t, gh, gw, transformer_options):
    B, device = x_chunk.shape[0], x_chunk.device
    img_tokens = self._img_to_tokens(x_chunk)
    L_img, latent_dim = img_tokens.shape[1], img_tokens.shape[-1]
    L_text = 0 if context is None else context.shape[1]

    refs, grids = [], []
    for r in ref_latents or []:
        tok, grid = _ref_tokens(r.to(device))
        if tok.shape[0] != B:
            tok = tok[:1].expand(B, -1, -1) if tok.shape[0] == 1 else tok.repeat(B // tok.shape[0], 1, 1)
        refs.append(tok)
        grids.append(grid)
    R = sum(tok.shape[1] for tok in refs)
    L = L_text + R + L_img

    x_full = torch.zeros(B, L, latent_dim, dtype=img_tokens.dtype, device=device)
    x_full[:, L_text + R:] = img_tokens
    ref_full = None
    if R:
        ref_full = torch.zeros(B, L, refs[0].shape[-1], dtype=img_tokens.dtype, device=device)
        ref_full[:, L_text:L_text + R] = torch.cat(refs, dim=1).to(img_tokens.dtype)

    parts = []
    if L_text:
        parts.append(torch.arange(L_text, device=device).view(-1, 1).expand(L_text, 3))
    if R:
        parts.append(_ref_position_ids(grids, L_text, device))
    parts.append(self._image_position_ids(gh, gw, device))
    position_ids = torch.cat(parts, dim=0).unsqueeze(0).expand(B, L, 3)

    indicator = torch.empty(B, L, dtype=torch.long, device=device)
    indicator[:, :L_text] = i4.LLM_TOKEN_INDICATOR
    indicator[:, L_text:L_text + R] = INPUT_IMAGE_LATENT_INDICATOR
    indicator[:, L_text + R:] = i4.OUTPUT_IMAGE_INDICATOR

    attn_mask = None
    if attn_mask_chunk is not None and L_text:
        segment_ids = torch.ones(B, L, dtype=torch.long, device=device)
        pad = (attn_mask_chunk == 0)
        segment_ids[:, :L_text][pad] = i4.SEQUENCE_PADDING_INDICATOR
        indicator[:, :L_text][pad] = 0
        attn_mask = (segment_ids.unsqueeze(2) == segment_ids.unsqueeze(1)).unsqueeze(1)

    out = _backbone46(self, context, x_full, ref_full, t, position_ids, attn_mask, indicator, transformer_options)
    return self._tokens_to_img(out[:, L_text + R:], gh, gw)


def _backbone46(self, llm_features, x, ref, t, position_ids, attn_mask, indicator, transformer_options):
    """Ideogram4Transformer._backbone + referencias (modeling_ideogram4_6.forward)."""
    indicator = indicator.to(torch.long)
    out_mask = (indicator == i4.OUTPUT_IMAGE_INDICATOR).to(x.dtype).unsqueeze(-1)
    ref_is = indicator == INPUT_IMAGE_LATENT_INDICATOR

    x = x * out_mask
    h = self.input_proj(x) * out_mask

    t_cond = self.t_embedding(t, dtype=x.dtype)
    if t.dim() == 1:
        t_cond = t_cond.unsqueeze(1)
    adaln_input = F.silu(self.adaln_proj(t_cond))

    if llm_features is not None:
        L_text = llm_features.shape[1]
        text_mask = (indicator[:, :L_text] == i4.LLM_TOKEN_INDICATOR).to(x.dtype).unsqueeze(-1)
        llm = self.llm_cond_norm(llm_features * text_mask)
        llm = self.llm_cond_proj(llm) * text_mask
        h[:, :L_text] = h[:, :L_text] + llm

    if ref is not None:
        ref_mask = ref_is.to(x.dtype).unsqueeze(-1)
        h = h + self.ref_latent_proj(ref.to(x.dtype) * ref_mask) * ref_mask

    h = h + self.embed_image_indicator((indicator == i4.OUTPUT_IMAGE_INDICATOR).to(torch.long), out_dtype=h.dtype)
    h = h + self.reference_latent_indicator(ref_is.to(torch.long), out_dtype=h.dtype)

    freqs_cis = i4.precompute_freqs_cis(
        self.head_dim, position_ids[0].transpose(0, 1), self.rope_theta,
        rope_dims=self.mrope_section, interleaved_mrope=True, device=position_ids.device,
    )
    freqs_cis = i4._split_half_rope_matrix(freqs_cis)

    if attn_mask is not None and attn_mask.dtype == torch.bool:
        attn_mask = torch.zeros_like(attn_mask, dtype=h.dtype).masked_fill_(~attn_mask, -torch.finfo(h.dtype).max)

    for layer in self.layers:
        h = layer(h, attn_mask, freqs_cis, adaln_input, transformer_options=transformer_options)
    return self.final_layer(h, adaln_input)


_patch()


# ---------------------------------------------------------------------------
# Nodo / node
# ---------------------------------------------------------------------------

def _snap(w, h):
    """Tamano oficial de una referencia: area <= 4096^2 y lados multiplos de 32."""
    scale = min(1.0, (MAX_REFERENCE_PIXELS / float(w * h)) ** 0.5)
    p = PIXELS_PER_REF_TOKEN
    return max(p, int(w * scale) // p * p), max(p, int(h * scale) // p * p)


def _mu(w, h):
    """Ideogram4Scheduler usa mean = mu + 0.5*ln(r); el preset oficial 4.6 es
    mean = 1.25 + 0.25*ln(r), con r = W*H / 512^2."""
    return round(1.25 - 0.25 * math.log(w * h / (512.0 * 512.0)), 4)


def _check(name, w, h):
    if not (MIN_SIDE <= w <= MAX_SIDE and MIN_SIDE <= h <= MAX_SIDE):
        raise ValueError("Ideogram 4.6: {} is {}x{} after resizing; each side must be {}-{} px."
                         .format(name, w, h, MIN_SIDE, MAX_SIDE))
    if max(w, h) / min(w, h) > MAX_ASPECT:
        raise ValueError("Ideogram 4.6: {} is {}x{}; the aspect ratio can be at most 6:1.".format(name, w, h))


class AcademiaIdeogram46References:
    @classmethod
    def INPUT_TYPES(cls):
        opt = {"image_{}".format(i): ("IMAGE", {"tooltip": "Reference image {} = \"image {}\" in the prompt.".format(i, i)})
               for i in range(1, SLOTS + 1)}
        return {
            "required": {
                "conditioning": ("CONDITIONING",),
                "vae": ("VAE", {"tooltip": "ComfyUI 0.48 or newer (native Ideogram 4.6): the stock flux2-vae. "
                                           "Older ComfyUI: ideogram46-vae. The same VAE as in the VAE Decode."}),
                "official_prompt_format": ("BOOLEAN", {
                    "default": True,
                    "tooltip": "With references the official pipeline builds the prompt without the final "
                               "'<|im_start|>assistant' line. On: drop those 3 tokens from the encoded prompt, "
                               "as the official code does. Turn off only if your prompt uses its own template. "
                               "With ComfyUI 0.48 or newer the model drops them itself and this is ignored."}),
            },
            "optional": opt,
        }

    RETURN_TYPES = ("CONDITIONING", "INT", "INT", "FLOAT", "INT")
    RETURN_NAMES = ("conditioning", "width", "height", "scheduler_mu", "reference_tokens")
    OUTPUT_TOOLTIPS = ("Conditioning with the reference images attached.",
                       "Width of image 1, multiple of 16 (the official output size when none is given).",
                       "Height of image 1, multiple of 16.",
                       "mu for Ideogram4Scheduler at that size: 1.25 - 0.25*ln(W*H/512^2) "
                       "(official 4.6 preset: mu 1.25, alpha 0.25).",
                       "Reference tokens used (max 20480; one token = 32x32 px).")
    FUNCTION = "attach"
    CATEGORY = "Academia SD/Ideogram"
    DESCRIPTION = ("Ideogram 4.6 edit / reference images: up to 10, referred to as \"image 1\", \"image 2\"... "
                   "in the prompt, in the order they are connected.")

    def attach(self, conditioning, vae, official_prompt_format=True, **kwargs):
        images = []
        for i in range(1, SLOTS + 1):
            img = kwargs.get("image_{}".format(i))
            if img is not None:
                images.extend(img[j:j + 1] for j in range(img.shape[0]))
        if not images:
            return (conditioning, 1024, 1024, _mu(1024, 1024), 0)

        latents, tokens, first = [], 0, None
        for n, img in enumerate(images, start=1):
            h0, w0 = int(img.shape[1]), int(img.shape[2])
            if first is None:
                first = (w0, h0)
            w, h = _snap(w0, h0)
            _check("image {} ({}x{} before resizing)".format(n, w0, h0), w, h)
            px = img[0, :, :, :3]
            if (w, h) != (w0, h0):
                pil = Image.fromarray(np.clip(px.cpu().numpy() * 255.0 + 0.5, 0, 255).astype(np.uint8))
                pil = pil.resize((w, h), Image.Resampling.BICUBIC)
                px = torch.from_numpy(np.asarray(pil).astype(np.float32) / 255.0)
            latents.append(vae.encode(px.unsqueeze(0)))
            tokens += (w // PIXELS_PER_REF_TOKEN) * (h // PIXELS_PER_REF_TOKEN)
        if tokens > MAX_REFERENCE_TOKENS:
            raise ValueError("Ideogram 4.6: the {} references need {} tokens, more than the {} allowed. "
                             "Use smaller images (one token = 32x32 px)."
                             .format(len(images), tokens, MAX_REFERENCE_TOKENS))

        out = []
        for cond, d in conditioning:
            d = d.copy()
            # Con el soporte nativo el propio modelo quita esos 3 tokens cuando hay referencias.
            if (official_prompt_format and not NATIVE and not d.get("ideogram46_prompt_trimmed")
                    and cond.shape[1] > ASSISTANT_SUFFIX_TOKENS):
                cond = cond[:, :-ASSISTANT_SUFFIX_TOKENS]
                am = d.get("attention_mask")
                if am is not None:
                    d["attention_mask"] = am[..., :-ASSISTANT_SUFFIX_TOKENS]
                d["ideogram46_prompt_trimmed"] = True
            d["reference_latents"] = list(d.get("reference_latents", [])) + latents
            out.append([cond, d])

        # Tamano de salida oficial sin width/height: el de la imagen 1, aqui en multiplos de 16.
        w0, h0 = first
        s = min(1.0, (MAX_REFERENCE_PIXELS / float(w0 * h0)) ** 0.5)
        ow, oh = max(MIN_SIDE, int(w0 * s) // 16 * 16), max(MIN_SIDE, int(h0 * s) // 16 * 16)
        LOG.info("[AcademiaSD] Ideogram 4.6: %d reference(s), %d tokens, output %dx%d", len(images), tokens, ow, oh)
        return (out, ow, oh, _mu(ow, oh), tokens)


NODE_CLASS_MAPPINGS = {"AcademiaSD_Ideogram46References": AcademiaIdeogram46References}
NODE_DISPLAY_NAME_MAPPINGS = {"AcademiaSD_Ideogram46References": "Academia SD Ideogram 4.6 References 🖼️"}
