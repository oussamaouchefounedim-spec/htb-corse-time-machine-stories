"""Word (.docx) report of the network at a date: schema + constraints + substation schemas.

The images are rendered by the browser from the SVG schemas (vector -> PNG) and sent with the request,
so the server needs no graphics library; python-docx assembles the document.
"""
import base64
import binascii
import io

from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.shared import Cm, Pt, RGBColor

from .config import settings
from .timeutil import parse_ts

LEVEL_LABEL = {"critique": "Critique", "alerte": "Alerte", "info": "Info"}
LEVEL_COLOR = {"critique": RGBColor(0xC8, 0x1E, 0x1E), "alerte": RGBColor(0xB4, 0x53, 0x09), "info": RGBColor(0x1E, 0x3A, 0x8A)}
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"


def _png(data_url: str) -> io.BytesIO:
    payload = data_url.split(",", 1)[1] if data_url.startswith("data:") else data_url
    try:
        raw = base64.b64decode(payload, validate=True)
    except (binascii.Error, ValueError):
        raise ValueError("Image invalide (base64)")
    if not raw.startswith(PNG_MAGIC):
        raise ValueError("Image invalide (PNG attendu)")
    return io.BytesIO(raw)


def _table(doc, header, rows, widths=None):
    t = doc.add_table(rows=1, cols=len(header))
    t.style = "Light Grid Accent 1"
    for cell, text in zip(t.rows[0].cells, header):
        cell.text = text
        cell.paragraphs[0].runs[0].bold = True
    for row in rows:
        cells = t.add_row().cells
        for cell, text in zip(cells, row):
            cell.text = str(text)
    if widths:
        for row in t.rows:
            for cell, w in zip(row.cells, widths):
                cell.width = Cm(w)
    return t


def build_docx(state: dict, network_png: str, substation_pngs: dict) -> bytes:
    cfg = settings()
    statuses = cfg["statuses"]
    when = parse_ts(state["at"]).strftime("%d/%m/%Y à %H:%M")
    k = state["analysis"]["kpis"]
    doc = Document()
    doc.styles["Normal"].font.name = "Calibri"
    doc.styles["Normal"].font.size = Pt(10)

    doc.add_heading(cfg["export"]["document_title"], level=0)
    p = doc.add_paragraph()
    p.add_run(f"État du réseau le {when}").bold = True
    p.add_run(f" — situation {'prévisionnelle' if state['is_forecast'] else 'historique'}")
    note = doc.add_paragraph(f"{cfg['export']['organisation']} · {cfg['app']['demo_badge']}")
    note.runs[0].italic = True

    doc.add_heading("Indicateurs", level=1)
    _table(doc, ["Indicateur", "Valeur"], [
        ("Robustesse N-1", f"{k['robustesse']} % ({k['postes_securises']}/{k['postes']} postes sécurisés)"),
        ("Lignes sous tension", f"{k['lines_in_service']}/{k['lines_existing']} (dont {k.get('lines_degraded', 0)} en état dégradé)"),
        ("Lignes hors tension", f"{k['lines_out']} ({k['km_out']} km)"),
        ("Consommation estimée", f"{k['load_mw']:.0f} MW"),
        ("Puissance non desservie", f"{k['shed_mw']:.0f} MW"),
        ("Surcharges", str(k["overloads"])),
        ("Import disponible", f"{k['import_mw']:.0f} MW"),
    ], widths=[6, 10])

    doc.add_heading("Schéma du réseau", level=1)
    doc.add_picture(_png(network_png), width=Cm(16.5))
    doc.paragraphs[-1].alignment = WD_ALIGN_PARAGRAPH.CENTER

    doc.add_heading("Contraintes", level=1)
    if state["constraints"]:
        t = _table(doc, ["Niveau", "Type", "Détail"],
                   [(LEVEL_LABEL[c["level"]], c["title"], "\n".join([c["message"]] + c.get("details", []))) for c in state["constraints"]], widths=[2.2, 3.5, 11])
        for row, c in zip(t.rows[1:], state["constraints"]):
            row.cells[0].paragraphs[0].runs[0].font.color.rgb = LEVEL_COLOR[c["level"]]
    else:
        doc.add_paragraph("Aucune contrainte à cette date.")

    # an open bouclage is its normal regime; a closed one (simulation) is not
    off = [l for l in state["lines"] if l["status"] not in ("en_service", "projet", "deposee", "ouverte") or l.get("sim_closed")]
    doc.add_heading("Ouvrages hors régime normal", level=1)
    if off:
        _table(doc, ["Ligne", "État", "Motif", "Période"], [
            (l["name"], "Bouclage fermé" if l.get("sim_closed") else statuses.get(l["status"], {}).get("label", l["status"]),
             (l["event"] or {}).get("cause", "Simulation") if l["event"] or l["status"] == "simulee" or l.get("sim_closed") else "",
             f"{l['event']['start_ts'].replace('T', ' ')} → {l['event']['end_ts'].replace('T', ' ')}" if l["event"] else "")
            for l in off], widths=[4.5, 3.5, 5.5, 3.5])
    else:
        doc.add_paragraph("Toutes les lignes existantes sont sous tension.")

    crit = state["analysis"]["critical_lines"]
    if crit:
        names = {s["id"]: s["name"] for s in state["substations"]}
        doc.add_heading("Lignes critiques (perte d'une seule ligne)", level=1)
        _table(doc, ["Ligne", "Postes qui seraient coupés"],
               [(c["name"], ", ".join(names[i] for i in c["impacted"])) for c in crit], widths=[6, 10.5])

    if substation_pngs:
        doc.add_heading("Schémas des postes concernés", level=1)
        subs = {s["id"]: s for s in state["substations"]}
        for sid, png in substation_pngs.items():
            if sid not in subs:      # also skips the "HTA:<poste>" images, placed with their poste below
                continue
            doc.add_heading(subs[sid]["name"], level=2)
            for c in state["constraints"]:
                if sid in c["substation_ids"]:
                    doc.add_paragraph(c["message"], style="List Bullet")
            doc.add_picture(_png(png), width=Cm(12))
            if f"HTA:{sid}" in substation_pngs:
                doc.add_paragraph("Schéma HTA (20 kV) du poste isolé : reprise par les postes voisins", style="Heading 3")
                doc.add_picture(_png(substation_pngs[f"HTA:{sid}"]), width=Cm(12))

    out = io.BytesIO()
    doc.save(out)
    return out.getvalue()
