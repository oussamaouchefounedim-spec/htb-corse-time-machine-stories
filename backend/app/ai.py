"""Optional AI step of « Proposer une stratégie »: OpenRouter or OpenAI (same chat/completions API).

Key in the environment (or the git-ignored .env): OPENROUTER_API_KEY (used first when present) or OPENAI_API_KEY.

The AI receives a compact description of the network at the instant (postes, lines, constraints, current
simulation; ids and names only, no coordinates) and the list of allowed manoeuvres, and returns up to
`ai.max_strategies` strategies (JSON schema with an enum of the allowed actions, so it cannot invent equipment).
It never decides: propose.py simulates every AI strategy with full_state and the same acceptance rules as the
graph search, and rejects what is not better or creates a critical constraint. Nothing is written.

Allowed actions (AI syntax, mapped to simulation ids by `to_simulation`):
- CLOSE:<bouclage>  close a normally open bouclage;
- UNDO:<id>         cancel a change of the current simulation (reclose a line, reopen a bouclage, put back a
                    busbar or a transformer);
- OPEN:<line>       open a line in service (to relieve an overload; it costs N-1 security).

Without a key, or when `ai.enabled` is false, the step is skipped and the graph search answers alone.
HTTP goes through httpx (already a dependency); the key is never logged, returned or sent to the browser.
"""
import json
import logging
import os
import threading
import time

import httpx

from .config import settings


class AiError(Exception):
    """Message in French, shown to the operator; the graph proposal is used instead."""


log = logging.getLogger(__name__)
_calls: list[float] = []
_lock = threading.Lock()


def _cfg() -> dict:
    return settings()["ai"]


def provider() -> str:
    """"openrouter" when its key is set (it wins), else "openai"."""
    return "openrouter" if os.environ.get("OPENROUTER_API_KEY") else "openai"


PROVIDER_NAME = {"openrouter": "OpenRouter", "openai": "OpenAI"}
KEY_VAR = {"openrouter": "OPENROUTER_API_KEY", "openai": "OPENAI_API_KEY"}


def api_key() -> str | None:
    return os.environ.get(KEY_VAR[provider()]) or None


def base_url() -> str:
    return _cfg()["openrouter_base_url" if provider() == "openrouter" else "base_url"].rstrip("/")


def model() -> str:
    return os.environ.get("HTB_AI_MODEL") or _cfg()["openrouter_model" if provider() == "openrouter" else "model"]


def enabled() -> bool:
    return bool(_cfg()["enabled"]) and bool(api_key())


# ---------- labels ----------
def change_label(a: str, names: dict) -> str:
    """A simulation id added to `out` (closing a bouclage, opening a line)."""
    return f"Fermer {names.get(a[6:], a[6:])}" if a.startswith("CLOSE:") else f"Ouvrir {names.get(a, a)}"


def undo_label(r: str, names: dict) -> str:
    """A simulation id removed from `out`."""
    if r.startswith("CLOSE:"):
        return f"Rouvrir {names.get(r[6:], r[6:])} (fermé dans la simulation)"
    if r.startswith("BUS:"):
        return f"Remettre en service le jeu de barres de {names.get(r[4:], r[4:])}"
    if r.startswith("TR:"):
        _, sub, tr = (r.split(":") + ["", ""])[:3]
        return f"Remettre en service {tr} de {names.get(sub, sub)}"
    return f"Refermer {names.get(r, r)} (ouvert dans la simulation)"


def label(action: str, ctx: dict) -> str:
    kind, _, target = action.partition(":")
    if kind == "UNDO":
        return undo_label(target, ctx["names"])
    if kind == "OPEN":
        return change_label(target, ctx["names"])
    return change_label(action, ctx["names"])


# ---------- what the AI may do and what it sees ----------
def allowed_actions(ctx: dict) -> list[str]:
    out0 = ctx["out0"]
    in_service = [l["id"] for l in ctx["base"]["lines"]
                  if l["status"] in ("en_service", "degrade") and not l.get("normally_open") and l["id"] not in out0]
    return [f"CLOSE:{b}" for b in ctx["bouclages"]] + [f"UNDO:{x}" for x in out0] + [f"OPEN:{i}" for i in in_service]


def to_simulation(actions: list[str], ctx: dict) -> tuple[list[str], list[str]]:
    """AI actions -> (ids added to out, ids removed from out). Unknown or duplicate actions are ignored."""
    allowed = set(allowed_actions(ctx))
    add, rem = [], []
    for a in dict.fromkeys(actions):
        if a not in allowed:
            continue
        kind, _, target = a.partition(":")
        if kind == "UNDO":
            rem.append(target)
        elif kind == "OPEN":
            add.append(target)
        else:
            add.append(a)
    limit = _cfg()["max_actions"]
    return add[:limit], rem[:max(0, limit - len(add))]


def describe(ctx: dict) -> dict:
    """Compact view of the state for the prompt (ids, names, figures; no coordinates)."""
    st, s0 = ctx["base"], ctx["s0"]
    postes = [s for s in st["substations"] if s["kind"] == "poste" and s["active"]]
    lines = [l for l in st["lines"] if l["status"] not in ("projet", "deposee")]
    return {
        "instant": st["at"],
        "previsionnel": st["is_forecast"],
        "saison": next((s.get("season") for s in postes if s.get("season")), None),
        "indicateurs": {k: s0[k] for k in ("postes_non_alimentes", "hta_deficit_mw", "shed_mw", "overloads",
                                           "postes_n1_fragiles", "max_loading_pct", "load_mw")},
        "production_locale_mw": ctx["production"],
        "seuil_charge_elevee_pct": ctx["high"],
        # Operating rule: close this bouclage when local production reaches its threshold (even if nothing is wrong).
        "bouclages_seuil_production_atteint": [
            {"id": l["id"], "nom": l["name"], "seuil_fermeture_mw": l["close_above_mw"]}
            for l in st["lines"] if l["status"] == "ouverte" and l.get("close_above_mw") is not None
            and ctx["production"] >= l["close_above_mw"]],
        "postes": [{"id": s["id"], "nom": s["name"], "securite": s.get("security"), "charge_mw": s.get("load_mw"),
                    "chemins": s.get("paths"),
                    "deficit_reprise_hta_mw": (s.get("backup") or {}).get("deficit_mw") if s.get("security") == "non_alimente" else None}
                   for s in postes],
        "lignes": [{"id": l["id"], "nom": l["name"], "de": l["from_id"], "vers": l["to_id"], "etat": l["status"],
                    "bouclage": bool(l.get("normally_open")), "capacite_mw": l.get("usable_mw") or l.get("capacity_mw"),
                    "transit_mw": l.get("flow_mw"), "charge_pct": l.get("loading_pct"),
                    "seuil_fermeture_mw": l.get("close_above_mw")} for l in lines],
        "contraintes": [{"niveau": c["level"], "type": c["type"], "message": c["message"]}
                        for c in st["constraints"] if c["level"] in ("critique", "alerte")][:40],
        "simulation_en_cours": [{"id": x, "libelle": change_label(x, ctx["names"])} for x in ctx["out0"]],
    }


SYSTEM = """You assist the operator of the 90 kV transmission grid of Corsica (EDF). You propose manoeuvre strategies.
A load-flow simulator verifies every strategy you give with strict rules, then the operator decides: be useful, not bold.

Rules:
- Use only action ids from the allowed list. CLOSE:<id> closes a normally open loop line (bouclage). UNDO:<id> cancels
  a change of the current simulation. OPEN:<id> opens a line in service.
- At most {max_actions} actions per strategy and at most {max_strategies} strategies, best first. Prefer few manoeuvres.
- Compare candidate actions against the measured or estimated loading percentages and the named constraints. Address
  the highest-priority violation first; use a combined strategy only when one action cannot resolve it. Return distinct
  alternatives when several action sets could help, ranked by the objective below.
- Objective, in this order: no substation cut (securite = non_alimente), lower HTA takeover deficit, fewer MW not served,
  no overload (charge_pct > 100). Then relieve lines at or above {high} %. N-1 security is secondary.
- Operating rule: each bouclage listed in "bouclages_seuil_production_atteint" (local production at or above its
  closing threshold) should be closed (CLOSE:<id>), even when nothing else is wrong, unless it creates a constraint.
- Never create a new critical constraint. Otherwise, do not close loops when nothing is wrong. Opening a line reduces N-1 security:
  use OPEN only to relieve an overload, and never cut a substation.
- If no allowed manoeuvre can help, return an empty list of strategies and explain why.
- Write "analysis" (2 to 4 sentences: what is wrong, the idea) and each "rationale" (1 or 2 sentences) in French,
  for an operator, naming the equipment by its "nom"."""


def build_request(ctx: dict) -> dict:
    cfg = _cfg()
    allowed = allowed_actions(ctx)
    names = {a: label(a, ctx) for a in allowed}
    user = {"reseau": describe(ctx), "actions_autorisees": [{"action": a, "libelle": names[a]} for a in allowed]}
    schema = {
        "type": "object", "additionalProperties": False, "required": ["analysis", "strategies"],
        "properties": {
            "analysis": {"type": "string"},
            "strategies": {"type": "array", "items": {
                "type": "object", "additionalProperties": False, "required": ["actions", "rationale"],
                "properties": {"actions": {"type": "array", "items": {"type": "string", "enum": allowed or ["NONE"]}},
                               "rationale": {"type": "string"}}}},
        },
    }
    body = {
        "model": model(),
        "messages": [
            {"role": "system", "content": SYSTEM.format(max_actions=cfg["max_actions"], max_strategies=cfg["max_strategies"],
                                                        high=ctx["high"])},
            {"role": "user", "content": json.dumps(user, ensure_ascii=False)},
        ],
        "response_format": {"type": "json_schema", "json_schema": {"name": "strategies", "strict": True, "schema": schema}},
    }
    reasoning = cfg.get("reasoning_effort") and model().split("/")[-1].startswith(("gpt-5", "o1", "o3", "o4"))
    if provider() == "openrouter":
        body["max_tokens"] = cfg["max_completion_tokens"]
        body["provider"] = {"require_parameters": True}        # only providers that honour the JSON schema
        if reasoning:
            body["reasoning"] = {"effort": cfg["reasoning_effort"]}
    else:
        body["max_completion_tokens"] = cfg["max_completion_tokens"]
        if reasoning:
            body["reasoning_effort"] = cfg["reasoning_effort"]
    return body


# ---------- call ----------
def _allow_call() -> bool:
    """At most ai.max_calls_per_minute calls (each one costs money), for the whole server."""
    now = time.monotonic()
    with _lock:
        _calls[:] = [c for c in _calls if now - c < 60]
        if len(_calls) >= _cfg()["max_calls_per_minute"]:
            return False
        _calls.append(now)
        return True


def _post(body: dict) -> dict:
    """The only network call (replaced in the tests)."""
    cfg, name = _cfg(), PROVIDER_NAME[provider()]
    r = httpx.post(f"{base_url()}/chat/completions", json=body, timeout=cfg["timeout_s"],
                   headers={"Authorization": f"Bearer {api_key()}"})
    if r.status_code == 401:                     # never echo the message: it may quote the key
        raise AiError(f"Clé {name} refusée : vérifiez {KEY_VAR[provider()]}.")
    if r.status_code == 402:
        raise AiError(f"Crédit {name} épuisé : ajoutez du crédit au compte, puis réessayez.")
    if r.status_code == 429:
        try:
            err = r.json().get("error") or {}
        except Exception:
            err = {}
        if err.get("type") == "insufficient_quota" or err.get("code") in ("insufficient_quota", "credit_balance_exhausted"):
            raise AiError("Crédit OpenAI épuisé : ajoutez du crédit au compte OpenAI (Billing), puis réessayez.")
        raise AiError(f"Limite de requêtes {name} atteinte : réessayez dans un moment.")
    if r.status_code >= 400:
        try:
            msg = r.json()["error"]["message"]
        except Exception:
            msg = r.reason_phrase
        raise AiError(f"Erreur {name} ({r.status_code}) : {str(msg)[:200]}")
    data = r.json()
    if isinstance(data, dict) and data.get("error") and not data.get("choices"):   # OpenRouter: error inside a 200
        raise AiError(f"Erreur {name} : {str(data['error'].get('message', ''))[:200]}")
    return data


class _BadAnswer(AiError):
    """Cut, empty or unreadable answer: worth one more try (free models fail like this now and then)."""


def suggest(ctx: dict) -> dict:
    """{"analysis": str, "strategies": [{"actions": [...], "rationale": str}]} or AiError.
    A cut, empty or unreadable answer is asked once more (`ai.retries`, default 1)."""
    if not enabled():
        raise AiError("IA non configurée (variable d'environnement OPENROUTER_API_KEY ou OPENAI_API_KEY absente).")
    body = build_request(ctx)
    for attempt in range(1 + max(0, int(_cfg().get("retries", 1)))):
        if not _allow_call():
            raise AiError("Trop de demandes à l'IA : réessayez dans une minute.")
        try:
            return _read_answer(_post(body))
        except _BadAnswer as e:
            last = e
        except httpx.TimeoutException:
            raise AiError(f"L'IA n'a pas répondu à temps ({_cfg()['timeout_s']} s).") from None
        except httpx.HTTPError:
            raise AiError(f"Service {PROVIDER_NAME[provider()]} injoignable (réseau).") from None
    raise AiError(f"{last} (après {attempt + 1} essais)")


def _read_answer(data: dict) -> dict:
    try:
        choice = data["choices"][0]
        msg = choice["message"]
    except Exception:
        raise _BadAnswer("Réponse de l'IA illisible") from None
    if msg.get("refusal"):
        raise AiError(f"L'IA a refusé de répondre : {msg['refusal'][:200]}")
    content = msg.get("content") or ""
    try:
        answer = parse_answer(content)
        strategies = [{"actions": [str(a) for a in s.get("actions", [])], "rationale": str(s.get("rationale", ""))}
                      for s in answer.get("strategies", [])][:_cfg()["max_strategies"]]
        return {"analysis": str(answer.get("analysis", "")), "strategies": strategies}
    except Exception:
        # The content helps to diagnose a model; it never holds the key.
        log.warning("Unreadable AI answer: %.300r", choice)
        if choice.get("finish_reason") == "length":
            raise _BadAnswer("Réponse de l'IA coupée en cours de route (le modèle s'est arrêté avant la fin)") from None
        if not content.strip():
            raise _BadAnswer("L'IA a renvoyé une réponse vide (modèle surchargé ?)") from None
        raise _BadAnswer("Réponse de l'IA illisible (format JSON non respecté)") from None


def parse_answer(content: str) -> dict:
    """JSON object of the answer. Free models sometimes wrap it in ```json fences or add a sentence around it."""
    text = content.strip()
    try:
        answer = json.loads(text)
    except ValueError:
        start, end = text.find("{"), text.rfind("}")
        if start < 0 or end <= start:
            raise
        answer = json.loads(text[start:end + 1])
    if not isinstance(answer, dict):
        raise ValueError("not an object")
    return answer
