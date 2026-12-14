"""French Word report of a Contre-expertise (review.py) with the engineer's decisions (sent by the browser).

Sections: identification of the study and of the data, strategy reviewed, evidence summary, robustness tests,
findings by kind (with evidence, source, rule, limitations, human verification and decision), external
observations, sources consulted / unavailable, limitations. No overall score.
"""
import io
from datetime import datetime

from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.shared import Pt, RGBColor

from .config import settings

KIND_TITLE = {"verifie": "A. Problèmes vérifiés", "hypothese": "B. Hypothèses à revoir", "manquant": "C. Preuves manquantes"}
KIND_LABEL = {"verifie": "Problème vérifié", "hypothese": "Hypothèse à revoir", "manquant": "Preuve manquante"}
KIND_COLOR = {"verifie": RGBColor(0xC0, 0x1F, 0x1F), "hypothese": RGBColor(0xB3, 0x6B, 0x00), "manquant": RGBColor(0x55, 0x60, 0x70)}
DECISIONS = {"": "Non traité", "a_examiner": "À examiner", "verifie": "Vérifié", "limitation": "Limitation acceptée",
             "non_applicable": "Non applicable"}


def _fr(ts: str | None) -> str:
    if not ts:
        return "—"
    try:
        if ts.endswith("Z"):
            return datetime.strptime(ts, "%Y-%m-%dT%H:%MZ").strftime("%d/%m/%Y %H:%M UTC")
        return datetime.fromisoformat(ts).strftime("%d/%m/%Y %H:%M")
    except ValueError:
        return ts


def _kv(doc, rows):
    t = doc.add_table(rows=0, cols=2)
    t.style = "Light Grid Accent 1"
    for k, v in rows:
        c = t.add_row().cells
        c[0].text, c[1].text = str(k), str(v)
        for p in c[0].paragraphs:
            for r in p.runs:
                r.bold = True
    return t


def _table(doc, header, rows):
    t = doc.add_table(rows=1, cols=len(header))
    t.style = "Light Grid Accent 1"
    for c, h in zip(t.rows[0].cells, header):
        c.text = h
    for row in rows:
        for c, v in zip(t.add_row().cells, row):
            c.text = "" if v is None else str(v)
    return t


def build_docx(r: dict, decisions: dict) -> bytes:
    doc = Document()
    st = doc.styles["Normal"]
    st.font.name, st.font.size = "Calibri", Pt(10)
    org = settings()["export"].get("organisation") or ""

    h = doc.add_heading("Contre-expertise d'une étude de consignation", 0)
    h.alignment = WD_ALIGN_PARAGRAPH.LEFT
    p = doc.add_paragraph()
    run = p.add_run("Revue indépendante et contradictoire : ce document ne dit pas si la stratégie est sûre. Il distingue ce qui est "
                    "établi par les données, ce qui repose sur une hypothèse et ce qui ne peut pas être établi. Décision humaine requise.")
    run.italic = True

    doc.add_heading("1. Identification", 1)
    dv = r["data_version"]
    _kv(doc, [
        ("Stratégie examinée", r["strategy"]["name"]),
        ("Date et heure de l'étude", f"{_fr(r['at'])} ({'prévisionnel' if r['is_forecast'] else 'historique'})"),
        ("Manœuvres de la stratégie", " ; ".join(r["strategy"]["changes"]) or "aucune (réseau de la date)"),
        ("Revue générée le", _fr(r["generated_at"])),
        ("Rapport édité le", datetime.now().strftime("%d/%m/%Y %H:%M")),
        ("Jeu de données", dv["dataset"]),
        ("Dernier import du réseau", f"lot n° {dv['last_import']['id']} du {_fr(dv['last_import']['imported_at'])}" if dv.get("last_import") else "—"),
        *([("Organisation", org)] if org else []),
    ])

    doc.add_heading("2. Résultat de l'étude examinée", 1)
    s, ref = r["study"], r["reference"]
    _table(doc, ["Indicateur (calcul DC)", "Avec la stratégie", "Sans la stratégie"], [
        ("Postes non alimentés", s["postes_non_alimentes"], ref["postes_non_alimentes"]),
        ("Postes en N-1 non garanti", s["postes_n1_fragiles"], ref["postes_n1_fragiles"]),
        ("Surcharges", s["overloads"], ref["overloads"]),
        ("Puissance non desservie (MW)", s["shed_mw"], ref["shed_mw"]),
        ("Déficit de reprise HTA (MW)", s["hta_deficit_mw"], ref["hta_deficit_mw"]),
        ("Charge maximale d'une ligne (%)", s["max_loading_pct"], ref["max_loading_pct"]),
    ])

    doc.add_heading("3. Synthèse des preuves", 1)
    c = r["counts"]
    _kv(doc, [
        ("Problèmes vérifiés", c["verifie"]), ("Hypothèses à revoir", c["hypothese"]), ("Preuves manquantes", c["manquant"]),
        ("Sources consultées", ", ".join(r["summary"]["sources_ok"]) or "aucune"),
        ("Sources indisponibles", ", ".join(r["summary"]["sources_unavailable"]) or "aucune"),
    ])
    done = sum(1 for f in r["findings"] if decisions.get(f["id"], {}).get("status"))
    doc.add_paragraph(f"Constats traités par l'ingénieur : {done} / {len(r['findings'])}.")

    doc.add_heading("4. Tests de robustesse", 1)
    doc.add_paragraph("Même étude, même date : une seule hypothèse est modifiée à chaque fois.")
    _table(doc, ["Hypothèse modifiée", "Conclusion", "Ce qui change"],
           [(t["label"], "tient" if t["holds"] else "change", " ; ".join(t["changes"][:4]) or "—") for t in r["tests"]])
    if r.get("model_check"):
        m = r["model_check"]
        doc.add_paragraph(f"Modèle confronté aux transits mesurés le {_fr(m['at'])}"
                          f"{'' if m['same_instant'] else ' (même jour et même heure, année mesurée)'} : écart médian {m['median_gap_pct']} % "
                          f"sur {m['lines']} lignes.")

    doc.add_heading("5. Constats", 1)
    if not r["findings"]:
        doc.add_paragraph("Aucun constat : aucune règle de détection ne s'est déclenchée pour cette étude.")
    for kind, title in KIND_TITLE.items():
        fs = [f for f in r["findings"] if f["kind"] == kind]
        doc.add_heading(f"{title} ({len(fs)})", 2)
        if not fs:
            doc.add_paragraph("Aucun.")
        for i, f in enumerate(fs, 1):
            hp = doc.add_paragraph()
            run = hp.add_run(f"{kind[0].upper()}{i}. {f['title']}")
            run.bold, run.font.color.rgb, run.font.size = True, KIND_COLOR[kind], Pt(11)
            d = decisions.get(f["id"], {})
            src = f["source"]
            src_txt = src["name"] + (f" ({src['url']})" if src.get("url") else "") + f" ; nature : {src.get('nature', '—')}" \
                + (f" ; période : {src['period']}" if src.get("period") else "") + (f" ; résolution : {src['resolution']}" if src.get("resolution") else "") \
                + (f" ; récupérée le {_fr(src['retrieved_at'])}" if src.get("retrieved_at") else "")
            rows = [("Type", KIND_LABEL[kind]), ("Priorité", f["severity"] or "non attribuée"), ("Explication", f["message"]),
                    ("Éléments concernés", ", ".join(f["affected"]["elements"]) or "étude entière"),
                    ("Période", f["affected"]["period"] or "—"), ("Pourquoi c'est important", f["why"])]
            rows += [(e["label"], e["value"]) for e in f["evidence"]]
            rows += [("Source", src_txt), ("Règle de détection", f["rule"] or "—"),
                     ("Limites", " ; ".join(f["limitations"]) or "—")]
            if f.get("missing"):
                rows.append(("Information manquante", f["missing"]))
            rows += [("Vérification humaine recommandée", f["verify"]),
                     ("Décision de l'ingénieur", DECISIONS.get(d.get("status", ""), d.get("status", "")) + (f" – {d['note']}" if d.get("note") else ""))]
            _kv(doc, rows)
            doc.add_paragraph()

    doc.add_heading("6. Observations externes", 1)
    if r["observations"]:
        _table(doc, ["Source", "Date observée / prévue", "Lieu ou maille", "Résolution", "Nature", "Valeurs", "Récupérée le"],
               [(o["source"], o["date"], o["location"], o["resolution"], o["nature"],
                 " ; ".join(f"{k} : {v}" for k, v in o["values"].items()), _fr(o.get("retrieved_at"))) for o in r["observations"]])
        doc.add_paragraph("Valeurs régionales ou ponctuelles : elles ne prouvent pas l'exposition d'une ligne précise (tracé réel inconnu).")
    else:
        doc.add_paragraph("Aucune observation externe disponible.")

    doc.add_heading("7. Sources", 1)
    _table(doc, ["Source", "État", "Utilisée pour", "Récupérée le", "Licence / version"],
           [(x["name"] + (f" – {x['url']}" if x.get("url") else ""), x["status"], x.get("used_for", ""), _fr(x.get("retrieved_at")),
             " ; ".join(v for v in (x.get("licence"), x.get("version")) if v)) for x in r["sources"]])

    doc.add_heading("8. Limites de l'étude et de la contre-expertise", 1)
    for lim in r["summary"]["limitations"]:
        doc.add_paragraph(lim, style="List Bullet")

    buf = io.BytesIO()
    doc.save(buf)
    return buf.getvalue()
