#!/usr/bin/env python3
"""Construye un catálogo de interchange aislado a partir del historial de ventas.

Lee la base local de Radar (solo lectura, via docker exec) y escribe en un
almacen propio e independiente:
  - interchange_local/interchange.sqlite   (tablas propias, nada del app DB)
  - interchange_local/interchange_report.html

No escribe en la base de la aplicacion ni consulta servicios externos.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sqlite3
import subprocess
import sys
from datetime import datetime
from html import escape

DEFAULT_STATUSES = "Entregado,Pagado"

PART_TYPE_MAP = {
    "engine": "Motor",
    "motor": "Motor",
    "transmission": "Transmisión",
    "transmision": "Transmisión",
    "transmisión": "Transmisión",
}

MAKE_ALIASES = {
    "dodge ram": "Ram",
    "ram trucks": "Ram",
    "chevy": "Chevrolet",
    "vw": "Volkswagen",
}


def run_sql(container: str, user: str, password: str, database: str, sql: str) -> list[list[str]]:
    cmd = [
        "docker", "exec", container,
        "mariadb", f"-u{user}", f"-p{password}", "-B", "-N", database, "-e", sql,
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        sys.stderr.write(proc.stderr)
        raise SystemExit(f"Fallo la consulta SQL (codigo {proc.returncode})")
    rows: list[list[str]] = []
    for line in proc.stdout.splitlines():
        if not line:
            continue
        rows.append([unescape(field) for field in line.split("\t")])
    return rows


def unescape(field: str) -> str:
    if field == "NULL":
        return ""
    # mariadb --batch escapa \t, \n y \\ ; el JSON guardado trae sus propios \\n,
    # por eso el backslash escapado se protege antes de tocar \t y \n.
    s = field.replace("\\\\", "\x00")
    s = s.replace("\\t", "\t").replace("\\n", "\n")
    return s.replace("\x00", "\\")


def clean_text(value: str) -> str:
    return re.sub(r"\s+", " ", value or "").strip()


def normalize_make(value: str) -> str:
    raw = clean_text(value)
    if not raw:
        return ""
    lowered = raw.lower()
    if lowered in MAKE_ALIASES:
        return MAKE_ALIASES[lowered]
    return raw.title()


def normalize_model(value: str) -> str:
    return clean_text(value).title()


def normalize_part_type(value: str) -> str:
    raw = clean_text(value)
    return PART_TYPE_MAP.get(raw.lower(), raw.title() or "Pieza")


DISPLACEMENT_RE = re.compile(r"(\d\.\d)\s*L?\b", re.IGNORECASE)
DRIVETRAIN_RE = re.compile(r"\b(4X4|4X2|AWD|RWD|FWD)\b", re.IGNORECASE)
SPEED_RE = re.compile(r"\b(\d+)\s*SPEED\b", re.IGNORECASE)
CODE_RE = re.compile(r"\b([A-Z0-9][A-Z0-9\-]{3,12})\b")
TRANSMISSION_CODE_RE = re.compile(r"\b([0-9]{1,3}[A-Z]{1,3}[0-9]{0,3}[A-Z]{0,3})\b")
TRANSMISSION_ID_RE = re.compile(r"\bID\s+([A-Z0-9][A-Z0-9\-]{2,19})\b")
BOX_CODE_RE = re.compile(r"^(?:\d{1,2}[RFLT]\d{2,3}[A-Z]{0,2}|\d{2,3}RFE|E\dOD|AODE|\d{1,2}HP\d{2})$")
EXCLUDED_TOKENS = {
    "4X4", "4X2", "AWD", "RWD", "FWD", "AT", "MT", "V8", "V6", "VIN",
    "CORE", "OPT", "TRA", "CVT", "SEDAN", "SDN", "WAGON", "SPORT",
    "2WD", "4WD", "DOHC", "SOHC", "TURBO",
}
CYLINDER_FRAGMENT_RE = re.compile(r"^\d{1,2}L?$")


def extract_specs(product_specs: str, transmission_type: str, description: str = "") -> dict:
    text = clean_text(product_specs).upper()
    combined = f"{text} {clean_text(description).upper()}"
    displacement = ""
    match = DISPLACEMENT_RE.search(combined)
    if match:
        displacement = f"{match.group(1)}L"
    drivetrain = ""
    match = DRIVETRAIN_RE.search(text) or DRIVETRAIN_RE.search(combined)
    if match:
        drivetrain = match.group(1).upper()
    speeds = ""
    match = SPEED_RE.search(combined)
    if match:
        speeds = f"{match.group(1)}v"

    engine_code = ""
    for token in CODE_RE.findall(text):
        token = token.strip("-")
        if not token or token in EXCLUDED_TOKENS:
            continue
        if re.fullmatch(r"\d\.\d", token) or re.fullmatch(r"\d\.\dL", token):
            continue
        if re.search(r"[A-Z]", token) and re.search(r"\d", token):
            engine_code = token
            break

    # Código de caja: primero marcador explícito "ID XXXX" (ID 4R70W, ID 31020-3HX6A),
    # luego tokens con la forma clásica de caja (4R70W, 4L60E, 68RFE...). Esto evita
    # falsos positivos donde un código de motor (2AZ-FE) se colaba en una transmisión.
    transmission_code = ""
    m = TRANSMISSION_ID_RE.search(combined)
    if m:
        candidate = m.group(1).strip("-")
        if candidate and candidate not in EXCLUDED_TOKENS and len(candidate) >= 3:
            transmission_code = candidate
    if not transmission_code:
        for token in TRANSMISSION_CODE_RE.findall(combined):
            token = token.strip("-")
            if not token or token in EXCLUDED_TOKENS or len(token) < 3:
                continue
            if BOX_CODE_RE.fullmatch(token):
                transmission_code = token
                break

    trans = (transmission_type or "").upper()
    if not trans:
        if " MANUAL" in f" {text} " or "(MT)" in text or " MT " in f" {text} ":
            trans = "MT"
        elif "AT" in text or "AUTOMATIC" in text:
            trans = "AT"
    trans = trans if trans in {"AT", "MT"} else ""

    return {
        "displacement": displacement,
        "engine_code": engine_code,
        "transmission_code": transmission_code,
        "transmission": trans,
        "drivetrain": drivetrain,
        "speeds": speeds,
        "vin_hint": "VIN" in text,
    }


def load_sold_orders(args) -> list[dict]:
    statuses = ",".join("'%s'" % s.strip().replace("'", "''") for s in args.statuses.split(",") if s.strip())
    sql = f"""
SELECT id, order_code, vin_nr, brand, model, year, product_type, product_specs,
       transmission_type, inventory_part_id, yard_compatibility, description
FROM orders
WHERE deleted_at IS NULL
  AND status IN ({statuses})
  AND brand IS NOT NULL AND brand <> ''
  AND product_type IS NOT NULL AND product_type <> ''
"""
    rows = run_sql(args.db_container, args.db_user, args.db_pass, args.db_name, sql)
    orders = []
    for row in rows:
        (order_id, order_code, vin, brand, model, year, product_type,
         product_specs, transmission_type, inventory_part_id, yard_compat_raw, description) = row
        orders.append({
            "order_id": int(order_id),
            "order_code": order_code,
            "vin": clean_text(vin),
            "make": normalize_make(brand),
            "model": normalize_model(model),
            "year": parse_year(year),
            "part_type": normalize_part_type(product_type),
            "product_specs": clean_text(product_specs),
            "description": clean_text(description),
            "transmission_type": transmission_type,
            "inventory_part_id": int(inventory_part_id) if inventory_part_id else None,
            "yard_compat_raw": yard_compat_raw,
        })
    return orders


def load_inventory_compat(args) -> dict[int, dict]:
    sql = """
SELECT id, brand, model, year, year_from, year_to, is_exact_year_only,
       part_type, engine_specs, status
FROM inventory_parts
WHERE deleted_at IS NULL
"""
    rows = run_sql(args.db_container, args.db_user, args.db_pass, args.db_name, sql)
    parts: dict[int, dict] = {}
    for row in rows:
        (part_id, brand, model, year, year_from, year_to, exact,
         part_type, engine_specs, status) = row
        parts[int(part_id)] = {
            "make": normalize_make(brand),
            "model": normalize_model(model),
            "year": parse_year(year),
            "year_from": parse_year(year_from),
            "year_to": parse_year(year_to),
            "exact": bool(int(exact or 0)),
            "part_type": normalize_part_type(part_type),
            "engine_specs": clean_text(engine_specs),
            "status": status,
        }
    return parts


def parse_year(value: str) -> int | None:
    try:
        year = int(str(value).strip())
    except (TypeError, ValueError):
        return None
    return year if 1900 <= year <= 2100 else None


def parse_compat_vehicles(raw: str | None) -> list[dict]:
    if not raw:
        return []
    try:
        parsed = json.loads(raw)
    except (TypeError, ValueError):
        return []
    vehicles = parsed.get("compatibleVehicles") if isinstance(parsed, dict) else None
    if not isinstance(vehicles, list):
        return []
    result = []
    for item in vehicles:
        if not isinstance(item, dict):
            continue
        make = normalize_make(str(item.get("make") or ""))
        model = normalize_model(str(item.get("model") or ""))
        year_from = item.get("yearFrom")
        year_to = item.get("yearTo")
        try:
            year_from = int(year_from) if year_from not in (None, "") else None
            year_to = int(year_to) if year_to not in (None, "") else None
        except (TypeError, ValueError):
            year_from = year_to = None
        if make and model:
            result.append({"make": make, "model": model, "year_from": year_from, "year_to": year_to})
    return result


def build_group_key(make: str, part_type: str, specs: dict) -> tuple[str, str, str] | None:
    if part_type == "Transmisión":
        # Una transmisión no se intercambia por cilindrada: sólo se agrupa con
        # código de caja identificable (4R70W, 4L60E, 68RFE, ...).
        if not specs.get("transmission_code"):
            return None
        code = specs["transmission_code"]
        return (
            f"{part_type}|code:{code}",
            f"{part_type} · código {code}",
            "alta",
        )
    if specs["engine_code"]:
        return (
            f"{part_type}|code:{specs['engine_code']}",
            f"{part_type} · código {specs['engine_code']}",
            "alta",
        )
    if specs["displacement"]:
        suffix = " ".join(x for x in [specs["displacement"], specs["transmission"], specs["drivetrain"], specs["speeds"]] if x)
        return (
            f"{part_type}|{suffix}|{make}",
            f"{part_type} {suffix} · {make}",
            "media",
        )
    # Sin motor identificable (p. ej. solo "AT | 4x4"): no se agrupa para no inventar
    # equivalencias falsas entre piezas distintas.
    return None


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", default="interchange_local", help="directorio de salida")
    parser.add_argument("--statuses", default=DEFAULT_STATUSES, help="estatus de orden considerados vendidos")
    parser.add_argument("--db-container", default=os.environ.get("RADAR_DB_CONTAINER", "radar-desktop-db-1"))
    parser.add_argument("--db-name", default=os.environ.get("RADAR_DB_NAME", "radar_v3"))
    parser.add_argument("--db-user", default=os.environ.get("RADAR_DB_USER", "radar_local"))
    parser.add_argument("--db-pass", default=os.environ.get("RADAR_DB_PASS", "radar_desktop_only"))
    args = parser.parse_args()

    out_dir = os.path.abspath(args.out)
    os.makedirs(out_dir, exist_ok=True)
    db_path = os.path.join(out_dir, "interchange.sqlite")
    report_path = os.path.join(out_dir, "interchange_report.html")
    if os.path.exists(db_path):
        os.remove(db_path)

    orders = load_sold_orders(args)
    inventory = load_inventory_compat(args)

    groups: dict[str, dict] = {}
    sold_parts = []
    skipped = 0
    unclassified = 0

    for order in orders:
        specs = extract_specs(order["product_specs"], order["transmission_type"], order["description"])
        if not order["make"] or not order["model"] or not order["year"]:
            skipped += 1
            continue
        built = build_group_key(order["make"], order["part_type"], specs)
        if built is None:
            unclassified += 1
            sold_parts.append({
                "order_code": order["order_code"],
                "part_type": order["part_type"],
                "make": order["make"],
                "model": order["model"],
                "year": order["year"],
                "product_specs": order["product_specs"],
                "engine_key": "",
                "group_label": "sin especificación de motor",
            })
            continue
        key, label, base_conf = built
        group = groups.setdefault(key, {
            "label": label,
            "part_type": order["part_type"],
            "engine_code": specs["engine_code"],
            "displacement": specs["displacement"],
            "transmission": specs["transmission"],
            "drivetrain": specs["drivetrain"],
            "speeds": specs["speeds"],
            "confidence": base_conf,
            "parts": [],
            "examples": [],
        })
        group["parts"].append(order["order_code"])
        if len(group["examples"]) < 3:
            group["examples"].append(order["order_code"])

        fitments = [{
            "make": order["make"],
            "model": order["model"],
            "year_from": order["year"],
            "year_to": order["year"],
            "source": "venta propia",
        }]
        for vehicle in parse_compat_vehicles(order["yard_compat_raw"]):
            vehicle["source"] = "compatibilidad yarda"
            fitments.append(vehicle)
            group["confidence"] = "alta"
        if order["inventory_part_id"] and order["inventory_part_id"] in inventory:
            inv = inventory[order["inventory_part_id"]]
            if inv["make"] and inv["model"] and (inv["year"] or inv["year_from"]):
                fitments.append({
                    "make": inv["make"],
                    "model": inv["model"],
                    "year_from": inv["year_from"] or inv["year"],
                    "year_to": inv["year_to"] or inv["year"],
                    "source": "pieza inventario",
                })

        member_map = group.setdefault("members", {})
        for fitment in fitments:
            member_key = (fitment["make"], fitment["model"])
            member = member_map.setdefault(member_key, {
                "make": fitment["make"],
                "model": fitment["model"],
                "year_from": fitment["year_from"],
                "year_to": fitment["year_to"],
                "sources": set(),
            })
            if fitment["year_from"]:
                member["year_from"] = min(filter(None, [member["year_from"], fitment["year_from"]]))
            if fitment["year_to"]:
                member["year_to"] = max(filter(None, [member["year_to"], fitment["year_to"]]))
            member["sources"].add(fitment["source"])

        sold_parts.append({
            "order_code": order["order_code"],
            "part_type": order["part_type"],
            "make": order["make"],
            "model": order["model"],
            "year": order["year"],
            "product_specs": order["product_specs"],
            "engine_key": key,
            "group_label": label,
        })

    # Piezas de inventario con compatibilidad registrada que no salieron en ventas
    inv_only = 0
    for part in inventory.values():
        if part["status"] != "vendido":
            continue
        if not part["make"] or not part["model"]:
            continue
        if not (part["year"] or part["year_from"]):
            continue
        built = build_group_key(part["make"], part["part_type"], extract_specs(part["engine_specs"], ""))
        if built is None:
            continue
        key, label, _ = built
        group = groups.setdefault(key, {
            "label": label, "part_type": part["part_type"], "engine_code": "", "displacement": "",
            "transmission": "", "drivetrain": "", "speeds": "", "confidence": "media",
            "parts": [], "examples": [], "members": {},
        })
        member_key = (part["make"], part["model"])
        member = group.setdefault("members", {}).setdefault(member_key, {
            "make": part["make"], "model": part["model"],
            "year_from": part["year_from"] or part["year"],
            "year_to": part["year_to"] or part["year"],
            "sources": set(),
        })
        member["sources"].add("pieza inventario")
        group["parts"].append(f"INV-{part.get('id', '')}")
        inv_only += 1

    # Persistencia en SQLite aislado
    conn = sqlite3.connect(db_path)
    conn.executescript("""
        CREATE TABLE sold_parts (
            order_code TEXT PRIMARY KEY, part_type TEXT, make TEXT, model TEXT, year INTEGER,
            product_specs TEXT, engine_key TEXT, group_label TEXT
        );
        CREATE TABLE interchange_groups (
            engine_key TEXT PRIMARY KEY, label TEXT, part_type TEXT, engine_code TEXT,
            displacement TEXT, transmission TEXT, drivetrain TEXT, speeds TEXT,
            confidence TEXT, parts_count INTEGER, vehicle_count INTEGER
        );
        CREATE TABLE group_members (
            engine_key TEXT, make TEXT, model TEXT, year_from INTEGER, year_to INTEGER, sources TEXT,
            PRIMARY KEY (engine_key, make, model)
        );
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    """)
    conn.executemany(
        "INSERT INTO sold_parts VALUES (?,?,?,?,?,?,?,?)",
        [(p["order_code"], p["part_type"], p["make"], p["model"], p["year"],
          p["product_specs"], p["engine_key"], p["group_label"]) for p in sold_parts],
    )
    group_rows = []
    for key, group in groups.items():
        members = group.get("members", {})
        group_rows.append((
            key, group["label"], group["part_type"], group["engine_code"],
            group["displacement"], group["transmission"], group["drivetrain"], group["speeds"],
            group["confidence"], len(group["parts"]), len(members),
        ))
    conn.executemany("INSERT INTO interchange_groups VALUES (?,?,?,?,?,?,?,?,?,?,?)", group_rows)
    member_rows = []
    for key, group in groups.items():
        for member in group.get("members", {}).values():
            member_rows.append((key, member["make"], member["model"], member["year_from"],
                                member["year_to"], ",".join(sorted(member["sources"]))))
    conn.executemany("INSERT INTO group_members VALUES (?,?,?,?,?,?)", member_rows)
    generated_at = datetime.now().strftime("%Y-%m-%d %H:%M")
    conn.executemany("INSERT INTO meta VALUES (?,?)", [
        ("generated_at", generated_at),
        ("orders_scanned", str(len(orders))),
        ("sold_parts", str(len(sold_parts))),
        ("groups", str(len(groups))),
    ])
    conn.commit()
    conn.close()

    write_report(report_path, groups, sold_parts, len(orders), skipped, generated_at, inv_only, unclassified)

    multi_vehicle = [g for g in groups.values() if len(g.get("members", {})) > 1]
    print(f"Base aislada: {db_path}")
    print(f"Reporte:      {report_path}")
    print(f"Ordenes escaneadas: {len(orders)}  (omitidas sin datos: {skipped})")
    print(f"Piezas vendidas procesadas: {len(sold_parts)}  |  piezas inventario: {inv_only}")
    print(f"Sin especificación de motor (no agrupadas): {unclassified}")
    print(f"Grupos de interchange: {len(groups)}  (multi-vehiculo: {len(multi_vehicle)})")


def confidence_badge(confidence: str) -> str:
    colors = {"alta": "#0f766e", "media": "#b45309", "baja": "#6b7280"}
    return f'<span class="badge" style="background:{colors.get(confidence, "#6b7280")}">{confidence}</span>'


def write_report(path: str, groups: dict, sold_parts: list, scanned: int, skipped: int, generated_at: str, inv_only: int, unclassified: int) -> None:
    ordered = sorted(
        groups.values(),
        key=lambda g: (len(g.get("members", {})), len(g["parts"])),
        reverse=True,
    )
    multi_vehicle_count = sum(1 for g in ordered if len(g.get("members", {})) > 1)
    total_sales = sum(len(g["parts"]) for g in ordered)
    cards = []
    for group in ordered:
        members = sorted(group.get("members", {}).values(), key=lambda m: (m["make"], m["model"]))
        member_html = "".join(
            f'<li><strong>{escape(m["make"])} {escape(m["model"])}</strong>'
            f' <span class="years">{format_years(m["year_from"], m["year_to"])}</span>'
            f' <span class="src">({escape(", ".join(sorted(m["sources"])))})</span></li>'
            for m in members
        ) or "<li class='muted'>Sin vehículos compatibles registrados</li>"
        cards.append(f"""
        <article class="card" data-search="{escape(group['label'], quote=True).lower()} {' '.join(escape(m['make'] + ' ' + m['model'], quote=True).lower() for m in members)}">
          <header>
            <h3>{escape(group['label'])}</h3>
            {confidence_badge(group['confidence'])}
          </header>
          <p class="meta">{len(group['parts'])} ventas · {len(members)} vehículos · {escape(group['part_type'])}</p>
          <ul>{member_html}</ul>
          <p class="examples">Ejemplos: {escape(', '.join(group['examples'][:3])) or '—'}</p>
        </article>""")

    html = f"""<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Interchange local · Rodriguez Auto Salvage</title>
<style>
  :root {{ color-scheme: light; }}
  * {{ box-sizing: border-box; }}
  body {{ margin: 0; font-family: -apple-system, "Segoe UI", Roboto, sans-serif; background: #f4f6fa; color: #16202e; }}
  header.top {{ padding: 28px 32px 8px; }}
  header.top h1 {{ margin: 0 0 4px; font-size: 22px; }}
  header.top p {{ margin: 0; color: #5b6b81; font-size: 13px; }}
  .stats {{ display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; padding: 20px 32px; }}
  .stat {{ background: #fff; border: 1px solid #e3e9f2; border-radius: 14px; padding: 14px 16px; }}
  .stat strong {{ display: block; font-size: 24px; }}
  .stat span {{ color: #5b6b81; font-size: 12px; }}
  .toolbar {{ padding: 0 32px 8px; }}
  .toolbar input {{ width: 100%; max-width: 460px; padding: 10px 14px; border-radius: 12px; border: 1px solid #d7dfeb; font-size: 14px; }}
  main {{ padding: 16px 32px 48px; display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 14px; }}
  .card {{ background: #fff; border: 1px solid #e3e9f2; border-radius: 16px; padding: 16px; }}
  .card header {{ display: flex; align-items: start; justify-content: space-between; gap: 8px; }}
  .card h3 {{ margin: 0; font-size: 15px; }}
  .badge {{ color: #fff; font-size: 11px; font-weight: 700; text-transform: uppercase; border-radius: 999px; padding: 2px 8px; }}
  .meta {{ margin: 6px 0 10px; color: #5b6b81; font-size: 12px; }}
  ul {{ margin: 0; padding-left: 18px; font-size: 13px; line-height: 1.7; }}
  .years {{ color: #0f766e; font-variant-numeric: tabular-nums; }}
  .src {{ color: #93a1b5; font-size: 11px; }}
  .examples {{ margin: 10px 0 0; font-size: 11px; color: #93a1b5; }}
  .muted {{ color: #93a1b5; }}
  .hidden {{ display: none; }}
</style>
</head>
<body>
<header class="top">
  <h1>Interchange local (experimental)</h1>
  <p>Generado {escape(generated_at)} desde {scanned} órdenes entregadas. Base aislada: interchange.sqlite</p>
</header>
<section class="stats">
  <div class="stat"><strong>{len(ordered)}</strong><span>grupos de interchange</span></div>
  <div class="stat"><strong>{multi_vehicle_count}</strong><span>grupos con 2+ vehículos</span></div>
  <div class="stat"><strong>{total_sales}</strong><span>ventas documentadas</span></div>
  <div class="stat"><strong>{inv_only}</strong><span>piezas de inventario</span></div>
  <div class="stat"><strong>{unclassified}</strong><span>ventas sin especificación (no agrupadas)</span></div>
</section>
<div class="toolbar"><input id="q" type="search" placeholder="Filtrar por pieza, marca o modelo…"></div>
<main>
{''.join(cards)}
</main>
<script>
  const input = document.getElementById('q');
  input.addEventListener('input', () => {{
    const term = input.value.trim().toLowerCase();
    document.querySelectorAll('.card').forEach((card) => {{
      card.classList.toggle('hidden', Boolean(term) && !card.dataset.search.includes(term));
    }});
  }});
</script>
</body>
</html>"""
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(html)


def format_years(year_from: int | None, year_to: int | None) -> str:
    if year_from and year_to and year_from == year_to:
        return str(year_from)
    if year_from and year_to:
        return f"{year_from}–{year_to}"
    return str(year_from or year_to or "s/f")


if __name__ == "__main__":
    main()
