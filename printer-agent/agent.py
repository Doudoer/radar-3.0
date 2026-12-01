#!/usr/bin/env python3
"""
Agente local de impresión remota para Radar + Brother QL-800.

Consulta periódicamente GET /api/print-jobs/next autenticado con x-printer-token,
renderiza una etiqueta térmica de 696px de ancho (rollo continuo 62mm) con código QR
a la izquierda y datos (Pieza, VIN, Ubicación) a la derecha, imprime por USB con corte
automático (cut=True) y reporta el resultado a PATCH /api/print-jobs/:id/complete.
"""

from __future__ import annotations

import json
import logging
import os
import signal
import sys
import time
from pathlib import Path
from typing import Any, Optional

import requests
from dotenv import load_dotenv
from PIL import Image, ImageDraw, ImageFont

# Compatibilidad con Pillow >= 10 para versiones antiguas de brother_ql que referencian Image.ANTIALIAS
if not hasattr(Image, "ANTIALIAS") and hasattr(Image, "Resampling"):
    Image.ANTIALIAS = Image.Resampling.LANCZOS  # type: ignore[attr-defined]

LABEL_WIDTH_PX = 696
MIN_LABEL_HEIGHT_PX = 300

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
logger = logging.getLogger("radar-printer-agent")

_running = True


def _handle_signal(signum: int, _frame: Any) -> None:
    global _running
    logger.info("Señal %s recibida; deteniendo agente de impresión...", signum)
    _running = False


def _detect_backend(printer_identifier: str) -> str:
    override = os.getenv("PRINTER_BACKEND", "").strip()
    if override:
        return override
    if printer_identifier.startswith("usb://"):
        return "pyusb"
    if printer_identifier.startswith("tcp://"):
        return "network"
    return "linux_kernel"


def _load_ttf_font(size: int, bold: bool = False) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    custom_env = os.getenv("FONT_PATH_BOLD" if bold else "FONT_PATH_REGULAR", "").strip()
    candidates: list[str] = []
    if custom_env:
        candidates.append(custom_env)

    if bold:
        candidates.extend(
            [
                # Linux
                "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
                "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
                "/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf",
                # Windows
                "C:/Windows/Fonts/arialbd.ttf",
                "C:/Windows/Fonts/segoeuib.ttf",
                "C:/Windows/Fonts/calibrib.ttf",
                # macOS
                "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
                "/Library/Fonts/Arial Bold.ttf",
                "/System/Library/Fonts/Helvetica.ttc",
            ]
        )
    else:
        candidates.extend(
            [
                # Linux
                "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
                "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
                "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf",
                # Windows
                "C:/Windows/Fonts/arial.ttf",
                "C:/Windows/Fonts/segoeui.ttf",
                "C:/Windows/Fonts/calibri.ttf",
                # macOS
                "/System/Library/Fonts/Supplemental/Arial.ttf",
                "/Library/Fonts/Arial.ttf",
                "/System/Library/Fonts/Helvetica.ttc",
            ]
        )

    for candidate in candidates:
        if os.path.isfile(candidate):
            try:
                return ImageFont.truetype(candidate, size=size)
            except OSError:
                continue

    # Fallback integrado de Pillow (>=10.1 admite size)
    try:
        return ImageFont.load_default(size=size)
    except TypeError:
        return ImageFont.load_default()


def _text_width(draw: ImageDraw.ImageDraw, text: str, font: ImageFont.ImageFont) -> float:
    bbox = draw.textbbox((0, 0), text, font=font)
    return float(bbox[2] - bbox[0])


def _wrap_text(
    draw: ImageDraw.ImageDraw,
    text: str,
    font: ImageFont.ImageFont,
    max_width: int,
    max_lines: int,
) -> list[str]:
    clean = " ".join(str(text or "").split())
    if not clean:
        return []

    words = clean.split(" ")
    lines: list[str] = []
    current = ""

    for word in words:
        candidate = f"{current} {word}".strip()
        if _text_width(draw, candidate, font) <= max_width:
            current = candidate
            continue

        if current:
            lines.append(current)
            if len(lines) >= max_lines:
                break
            current = word
        else:
            # Palabra larga sin espacios: dividir por caracteres
            chunk = ""
            for ch in word:
                if _text_width(draw, chunk + ch, font) <= max_width:
                    chunk += ch
                else:
                    if chunk:
                        lines.append(chunk)
                        if len(lines) >= max_lines:
                            break
                    chunk = ch
            current = chunk

        if len(lines) >= max_lines:
            current = ""
            break

    if current and len(lines) < max_lines:
        lines.append(current)

    # Si excedió el límite de líneas, agregar elipsis en la última
    joined_len = sum(len(line) for line in lines)
    if len(lines) == max_lines and joined_len < len(clean.replace(" ", "")):
        last = lines[-1]
        while last and _text_width(draw, f"{last}...", font) > max_width:
            last = last[:-1].rstrip()
        lines[-1] = f"{last}..." if last else "..."

    return lines


def _parse_label_meta(job: dict[str, Any]) -> dict[str, str]:
    raw = str(job.get("qr_data") or "").strip()
    meta: dict[str, Any] = {}
    if raw:
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                meta = parsed
        except (ValueError, TypeError):
            meta = {}

    def _s(key: str) -> str:
        return str(meta.get(key) or "").strip()

    pieza = str(job.get("pieza") or "Sin descripción").strip()
    year = _s("year")
    brand = _s("brand")
    model = _s("model")
    vehicle = _s("vehicle") or " ".join(p for p in [year, brand, model] if p).strip() or pieza

    raw_part_type = _s("partType") or pieza
    lower_type = raw_part_type.lower()
    if "transm" in lower_type:
        part_type = "Transmisión"
    elif "motor" in lower_type or "engine" in lower_type:
        part_type = "Motor"
    else:
        part_type = raw_part_type or "Motor"

    is_trans = "transm" in part_type.lower()
    engine_size = _s("engineSize") or ("" if is_trans else _s("engineSpecs"))
    trans_type = _s("transmissionType") or (_s("engineSpecs") if is_trans else "")
    vin = str(job.get("vin") or _s("vin") or "").strip()
    ubicacion = str(job.get("ubicacion") or _s("ubicacion") or "").strip()
    notes = _s("notes")

    return {
        "vehicle": vehicle,
        "part_type": part_type,
        "engine_size": engine_size,
        "transmission_type": trans_type,
        "vin": vin,
        "ubicacion": ubicacion,
        "notes": notes,
    }


def render_label_image(job: dict[str, Any]) -> Image.Image:
    """Genera una imagen RGB de 696px de ancho sin QR para rollo continuo de 62mm."""
    meta = _parse_label_meta(job)
    vehicle_title = meta["vehicle"].upper()
    part_type = meta["part_type"].upper()
    is_trans = "TRANSM" in part_type
    is_motor = "MOTOR" in part_type or "ENGINE" in part_type

    detail_label = "TAMAÑO MOTOR" if is_motor else ("TRANSMISIÓN" if is_trans else "ESPECIFICACIÓN")
    if is_motor:
        detail_value = meta["engine_size"] or "N/A"
    elif is_trans:
        detail_value = meta["transmission_type"] or "AT / MT"
    else:
        detail_value = meta["engine_size"] or meta["transmission_type"] or "N/A"

    vin_text = f"VIN: {meta['vin'] or 'N/A'}"
    loc_text = f"FILA / PALETA: {meta['ubicacion'] or 'SIN ASIGNAR'}"
    note_text = f"NOTA: {meta['notes']}" if meta["notes"] else "NOTA: —"

    pad_x = 24
    pad_y = 22
    content_width = LABEL_WIDTH_PX - (pad_x * 2)
    half_width = (content_width - 24) // 2

    font_vehicle = _load_ttf_font(42, bold=True)
    font_label = _load_ttf_font(18, bold=True)
    font_spec = _load_ttf_font(32, bold=True)
    font_vin = _load_ttf_font(28, bold=True)
    font_location = _load_ttf_font(32, bold=True)
    font_note = _load_ttf_font(24, bold=True)

    scratch = Image.new("RGB", (LABEL_WIDTH_PX, 900), "white")
    scratch_draw = ImageDraw.Draw(scratch)

    vehicle_lines = _wrap_text(scratch_draw, vehicle_title, font_vehicle, content_width, max_lines=2)
    vin_lines = _wrap_text(scratch_draw, vin_text, font_vin, content_width, max_lines=2)
    note_lines = _wrap_text(scratch_draw, note_text, font_note, content_width - 24, max_lines=3)
    note_box_h = max(48, len(note_lines) * 30 + 18)

    total_height = (
        pad_y
        + len(vehicle_lines) * 48
        + 18
        + 78
        + 14
        + len(vin_lines) * 36
        + 10
        + 68
        + note_box_h
        + pad_y
    )
    label_height = max(300, total_height)
    canvas = Image.new("RGB", (LABEL_WIDTH_PX, label_height), "white")
    draw = ImageDraw.Draw(canvas)

    # 1. Año, Marca, Modelo
    y = pad_y
    for line in vehicle_lines:
        draw.text((pad_x, y), line, fill="black", font=font_vehicle)
        y += 48
    y += 4
    draw.line([(pad_x, y), (LABEL_WIDTH_PX - pad_x, y)], fill="black", width=4)
    y += 14

    # 2. Tipo de pieza + Tamaño de motor / AT-MT
    spec_top = y
    mid_x = pad_x + half_width + 12
    draw.text((pad_x, spec_top), "TIPO DE PIEZA", fill="black", font=font_label)
    draw.text((mid_x + 14, spec_top), detail_label, fill="black", font=font_label)

    left_type = (_wrap_text(draw, part_type, font_spec, half_width, max_lines=1) or [part_type])[0]
    right_spec = (_wrap_text(draw, detail_value, font_spec, half_width, max_lines=1) or [detail_value])[0]
    draw.text((pad_x, spec_top + 26), left_type, fill="black", font=font_spec)
    draw.text((mid_x + 14, spec_top + 26), right_spec, fill="black", font=font_spec)

    draw.line([(mid_x, spec_top), (mid_x, spec_top + 66)], fill="black", width=2)
    y = spec_top + 74
    draw.line([(pad_x, y), (LABEL_WIDTH_PX - pad_x, y)], fill="black", width=2)
    y += 14

    # 3. VIN
    for line in vin_lines:
        draw.text((pad_x, y), line, fill="black", font=font_vin)
        y += 36
    y += 10

    # 4. Fila / Paleta (caja negra + texto blanco)
    draw.rectangle([(pad_x, y), (LABEL_WIDTH_PX - pad_x, y + 54)], fill="black", outline="black", width=2)
    loc_line = (_wrap_text(draw, loc_text, font_location, content_width - 24, max_lines=1) or [loc_text])[0]
    draw.text((pad_x + 14, y + 10), loc_line, fill="white", font=font_location)
    y += 68

    # 5. Nota
    draw.rectangle([(pad_x, y), (LABEL_WIDTH_PX - pad_x, y + note_box_h)], fill="white", outline="black", width=2)
    ny = y + 10
    for line in note_lines:
        draw.text((pad_x + 12, ny), line, fill="black", font=font_note)
        ny += 30

    return canvas


def print_label(
    image: Image.Image,
    model: str,
    identifier: str,
    label_size: str,
    dry_run: bool,
    job_id: Any,
) -> None:
    if dry_run:
        preview_dir = Path(__file__).resolve().parent / "preview"
        preview_dir.mkdir(parents=True, exist_ok=True)
        out_path = preview_dir / f"label_{job_id}.png"
        image.save(out_path, format="PNG")
        logger.info("[DRY_RUN] Etiqueta #%s guardada en %s", job_id, out_path)
        return

    from brother_ql.backends.helpers import send
    from brother_ql.conversion import convert
    from brother_ql.raster import BrotherQLRaster

    backend = _detect_backend(identifier)
    qlr = BrotherQLRaster(model)
    qlr.exception_on_warning = True

    instructions = convert(
        qlr=qlr,
        images=[image],
        label=label_size,
        rotate="0",
        threshold=70.0,
        dither=False,
        compress=False,
        red=False,
        dpi_600=False,
        hq=True,
        cut=True,
    )

    send(
        instructions=instructions,
        printer_identifier=identifier,
        backend_identifier=backend,
        blocking=True,
    )


def report_job_result(
    session: requests.Session,
    api_url: str,
    job_id: int,
    status: str,
    error_msg: Optional[str] = None,
) -> None:
    endpoint = f"{api_url}/api/print-jobs/{job_id}/complete"
    payload: dict[str, Any] = {"status": status}
    if error_msg:
        payload["error_msg"] = error_msg[:1000]

    response = session.patch(endpoint, json=payload, timeout=15)
    response.raise_for_status()


def main() -> int:
    load_dotenv(dotenv_path=Path(__file__).resolve().parent / ".env")

    api_url = os.getenv("RADAR_API_URL", "http://127.0.0.1:3000").strip().rstrip("/")
    printer_token = os.getenv("PRINTER_TOKEN", "").strip()
    printer_model = os.getenv("PRINTER_MODEL", "QL-800").strip() or "QL-800"
    printer_identifier = os.getenv("PRINTER_IDENTIFIER", "usb://0x04f9:0x209b").strip()
    label_size = os.getenv("LABEL_SIZE", "62").strip() or "62"
    poll_interval = max(0.5, float(os.getenv("POLL_INTERVAL_SECONDS", "2") or "2"))
    dry_run = os.getenv("DRY_RUN", "false").strip().lower() in {"1", "true", "yes", "on"}

    if not printer_token:
        logger.error("Falta PRINTER_TOKEN en printer-agent/.env. Abortando.")
        return 1

    signal.signal(signal.SIGINT, _handle_signal)
    signal.signal(signal.SIGTERM, _handle_signal)

    session = requests.Session()
    session.headers.update(
        {
            "x-printer-token": printer_token,
            "Accept": "application/json",
        }
    )

    logger.info(
        "Agente Radar iniciado | API=%s | Modelo=%s | Destino=%s | Rollo=%smm | DRY_RUN=%s",
        api_url,
        printer_model,
        printer_identifier,
        label_size,
        dry_run,
    )

    next_url = f"{api_url}/api/print-jobs/next"

    while _running:
        try:
            response = session.get(next_url, timeout=15)
            if response.status_code == 401:
                logger.error("Token rechazado (401). Verifica PRINTER_TOKEN en .env.")
                time.sleep(max(poll_interval, 5.0))
                continue
            response.raise_for_status()

            data = response.json()
            job = data.get("job") if isinstance(data, dict) else None
            if not job:
                time.sleep(poll_interval)
                continue

            job_id = int(job["id"])
            logger.info("Procesando trabajo #%s: %s", job_id, job.get("pieza"))

            try:
                image = render_label_image(job)
                print_label(
                    image=image,
                    model=printer_model,
                    identifier=printer_identifier,
                    label_size=label_size,
                    dry_run=dry_run,
                    job_id=job_id,
                )
                report_job_result(session, api_url, job_id, status="printed")
                logger.info("Trabajo #%s impreso correctamente.", job_id)
            except Exception as print_exc:
                err_text = f"{type(print_exc).__name__}: {print_exc}"
                logger.exception("Error imprimiendo trabajo #%s: %s", job_id, err_text)
                try:
                    report_job_result(session, api_url, job_id, status="error", error_msg=err_text)
                except Exception as report_exc:
                    logger.error("No se pudo reportar error del trabajo #%s: %s", job_id, report_exc)

        except requests.RequestException as net_exc:
            logger.warning("Error de conexión con Radar (%s). Reintentando en %.1fs...", net_exc, poll_interval)
            time.sleep(poll_interval)
        except Exception as exc:
            logger.exception("Error inesperado en el ciclo de polling: %s", exc)
            time.sleep(poll_interval)

    logger.info("Agente de impresión detenido limpiamente.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
