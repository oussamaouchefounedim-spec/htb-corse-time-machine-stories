"""« Proposer une stratégie » with the AI (OpenAI, faked here): the AI proposes, the simulator verifies, the
operator decides. No test reaches the network (conftest.no_real_ai_call)."""
import json

import httpx
import pytest
from fastapi.testclient import TestClient

from app import ai, propose
from app.config import load_env_file, settings
from app.db import connect
from app.main import app
from app.timeutil import parse_ts

client = TestClient(app)
KEY = "sk-test-not-a-real-key"


def _answer(strategies, analysis="P07 est coupé par les travaux ; un bouclage peut le réalimenter."):
    content = json.dumps({"analysis": analysis, "strategies": strategies}, ensure_ascii=False)
    return {"choices": [{"message": {"content": content, "refusal": None}}]}


@pytest.fixture
def fake_ai(monkeypatch):
    """Returns a function that sets the AI answer; the request bodies are kept in .bodies."""
    monkeypatch.setenv("OPENAI_API_KEY", KEY)
    bodies = []

    def set_answer(strategies, **kw):
        def fake(body):
            bodies.append(body)
            return _answer(strategies, **kw)
        monkeypatch.setattr(ai, "_post", fake)
    set_answer.bodies = bodies
    return set_answer


def _reset(monkeypatch):
    """Undo the patches (real _post, httpx faked by the test) and keep the developer's real keys out."""
    monkeypatch.undo()
    for var in ("OPENROUTER_API_KEY", "OPENAI_API_KEY", "HTB_AI_MODEL"):
        monkeypatch.delenv(var, raising=False)


def _p(at, out=(), use_ai=True):
    return propose.propose(connect(), parse_ts(at), out, ai=use_ai)


def _counts():
    c = connect()
    return [c.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0] for t in ("substations", "lines", "line_events")]


def test_ai_strategy_is_verified_then_chosen(fake_ai):
    fake_ai([{"actions": ["OPEN:L-T2-P17"], "rationale": "Ouvrir T2 – P17."},
             {"actions": ["CLOSE:BCL-P05-P07"], "rationale": "Fermer P05 – P07 réalimente P07."}])
    before = _counts()
    r = _p("2027-04-20T10:00")
    assert r["ok"] and r["source"] == "ia" and r["name"] == "Proposition IA"
    assert r["actions"] == ["CLOSE:BCL-P05-P07"] and r["after"]["postes_non_alimentes"] == 0
    assert r["rationale"] == "Fermer P05 – P07 réalimente P07."
    rep = r["ai"]
    assert rep["used"] and rep["analysis"].startswith("P07")
    assert [s["accepted"] for s in rep["strategies"]] == [False, True]
    assert rep["strategies"][0]["verdict"] and rep["strategies"][1]["labels"] == ["Fermer P05 – P07 (bouclage)"]
    assert _counts() == before                                   # golden rule: nothing written


def test_request_holds_allowed_actions_but_never_the_key(fake_ai):
    fake_ai([])
    _p("2027-04-20T10:00")
    body = fake_ai.bodies[0]
    enum = body["response_format"]["json_schema"]["schema"]["properties"]["strategies"]["items"]["properties"]["actions"]["items"]["enum"]
    assert "CLOSE:BCL-P05-P07" in enum and all(a.split(":")[0] in ("CLOSE", "UNDO", "OPEN") for a in enum)
    assert KEY not in json.dumps(body) and body["model"] == ai.model()
    user = json.loads(body["messages"][1]["content"])
    assert any(p["id"] == "P07" and p["securite"] == "non_alimente" for p in user["reseau"]["postes"])
    assert not any(k in json.dumps(user) for k in ('"lat"', '"lon"', '"geometry"'))   # no coordinates sent


def test_rejected_ai_strategy_falls_back_to_the_graph(fake_ai):
    fake_ai([{"actions": ["OPEN:L-P03-P04"], "rationale": "Ouvrir P03 – P04."}])
    r = _p("2027-04-20T10:00")
    assert r["source"] == "graphe" and r["actions"] == ["CLOSE:BCL-P05-P07"]
    assert r["ai"]["used"] and not r["ai"]["strategies"][0]["accepted"]


def test_unknown_actions_are_ignored(fake_ai):
    fake_ai([{"actions": ["CLOSE:NOT-A-LINE", "OPEN:BCL-P05-P07"], "rationale": "?"}])
    r = _p("2027-04-20T10:00")
    assert r["ai"]["strategies"][0]["verdict"] == "aucune manœuvre utilisable" and r["source"] == "graphe"


def test_ai_can_undo_a_simulated_opening(fake_ai):
    fake_ai([{"actions": ["UNDO:L-P03-P04"], "rationale": "Refermer P03 – P04."}])
    r = _p("2027-05-12T10:00", ["L-P03-P04", "L-P04-P05"])
    assert r["ok"] and r["source"] == "ia" and r["removed"] == ["L-P03-P04"] and "L-P03-P04" not in r["out"]
    assert any(x.startswith("Refermer") for x in r["reasons"])


def test_without_key_the_graph_answers_alone(monkeypatch):
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    r = _p("2027-04-20T10:00")
    assert r["source"] == "graphe" and r["ok"] and "OPENROUTER_API_KEY" in r["ai"]["error"] and not r["ai"]["used"]


def test_ai_error_falls_back_to_the_graph(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", KEY)

    def down(body):
        raise ai.AiError("Service OpenAI injoignable (réseau).")
    monkeypatch.setattr(ai, "_post", down)
    r = _p("2027-04-20T10:00")
    assert r["source"] == "graphe" and r["ok"] and r["ai"]["error"].startswith("Service OpenAI")


def test_refused_key_message_does_not_echo_the_key(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", KEY)
    _reset(monkeypatch)                                           # back to the real _post, with httpx faked below
    monkeypatch.setenv("OPENAI_API_KEY", KEY)
    req = httpx.Request("POST", "https://api.openai.com/v1/chat/completions")
    monkeypatch.setattr(httpx, "post", lambda *a, **kw: httpx.Response(
        401, json={"error": {"message": f"Incorrect API key provided: {KEY}"}}, request=req))
    with pytest.raises(ai.AiError) as e:
        ai._post({"model": "x"})
    assert KEY not in str(e.value) and "OPENAI_API_KEY" in str(e.value)


def test_exhausted_credit_is_told_apart_from_the_rate_limit(monkeypatch):
    _reset(monkeypatch)                                           # real _post, httpx faked below
    monkeypatch.setenv("OPENAI_API_KEY", KEY)
    req = httpx.Request("POST", "https://api.openai.com/v1/chat/completions")
    answers = iter([{"error": {"type": "insufficient_quota", "code": "credit_balance_exhausted", "message": "…"}},
                    {"error": {"type": "requests", "code": "rate_limit_exceeded", "message": "…"}}])
    monkeypatch.setattr(httpx, "post", lambda *a, **kw: httpx.Response(429, json=next(answers), request=req))
    with pytest.raises(ai.AiError, match="Crédit OpenAI épuisé"):
        ai._post({"model": "x"})
    with pytest.raises(ai.AiError, match="Limite de requêtes"):
        ai._post({"model": "x"})


def test_calls_are_rate_limited(fake_ai, monkeypatch):
    monkeypatch.setitem(settings()["ai"], "max_calls_per_minute", 1)
    fake_ai([])
    assert _p("2027-04-20T10:00")["ai"]["used"]
    assert "Trop de demandes" in _p("2027-04-20T10:00")["ai"]["error"]


def test_no_ai_call_when_nothing_is_wrong(fake_ai):
    fake_ai([])
    r = _p("2027-05-12T04:00")                                   # quiet night (see test_propose)
    assert not r["ok"] and not fake_ai.bodies and not r["ai"]["used"]


def test_ai_route_needs_the_api_key_when_one_is_set(fake_ai, monkeypatch):
    fake_ai([])
    monkeypatch.setitem(settings()["security"], "api_key", "secret")
    body = {"at": "2027-04-20T10:00", "out": []}
    assert client.post("/api/strategies/propose", json=body).status_code == 200            # graph only: free
    assert client.post("/api/strategies/propose", json={**body, "ai": True}).status_code == 401
    r = client.post("/api/strategies/propose", json={**body, "ai": True}, headers={"X-API-Key": "secret"})
    assert r.status_code == 200 and r.json()["ai"]["used"]


def test_public_config_tells_if_ai_is_on_without_the_key(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", KEY)
    r = client.get("/api/config")
    assert r.json()["ai"] == {"enabled": True, "model": ai.model(), "provider": "OpenAI"} and KEY not in r.text
    monkeypatch.delenv("OPENAI_API_KEY")
    assert client.get("/api/config").json()["ai"]["enabled"] is False


def test_env_file_gives_only_the_ai_variables(tmp_path, monkeypatch):
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("HTB_AI_MODEL", raising=False)
    monkeypatch.setenv("HTB_AI_MODEL", "already-set")
    env = tmp_path / ".env"
    env.write_text('OPENAI_API_KEY="abc"\nHTB_AI_MODEL=other\nHTB_DB=/elsewhere\n# comment\n', encoding="utf-8")
    db = __import__("os").environ["HTB_DB"]
    load_env_file(env)
    os_env = __import__("os").environ
    assert os_env["OPENAI_API_KEY"] == "abc" and os_env["HTB_AI_MODEL"] == "already-set" and os_env["HTB_DB"] == db


def test_openrouter_key_wins_and_uses_its_api(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", KEY)
    monkeypatch.setenv("OPENROUTER_API_KEY", "sk-or-test")
    assert ai.provider() == "openrouter" and ai.api_key() == "sk-or-test"
    assert ai.base_url() == "https://openrouter.ai/api/v1" and ai.model() == settings()["ai"]["openrouter_model"]
    seen = {}

    def fake(url, json, timeout, headers):
        seen.update(url=url, body=json, auth=headers["Authorization"])
        return httpx.Response(200, json=_answer([{"actions": ["CLOSE:BCL-P05-P07"], "rationale": "ok"}]),
                              request=httpx.Request("POST", url))
    _reset(monkeypatch)                                           # real _post, httpx faked
    monkeypatch.setenv("OPENROUTER_API_KEY", "sk-or-test")
    monkeypatch.setenv("HTB_AI_MODEL", "openai/gpt-5-mini")      # a reasoning model: gets the reasoning effort
    monkeypatch.setattr(httpx, "post", fake)
    r = _p("2027-04-20T10:00")
    assert r["source"] == "ia" and seen["url"] == "https://openrouter.ai/api/v1/chat/completions"
    assert seen["auth"] == "Bearer sk-or-test" and "max_tokens" in seen["body"] and "max_completion_tokens" not in seen["body"]
    assert seen["body"]["provider"] == {"require_parameters": True} and seen["body"]["reasoning"] == {"effort": "low"}
    assert "sk-or-test" not in __import__("json").dumps(seen["body"])
    assert client.get("/api/config").json()["ai"]["provider"] == "OpenRouter"


def test_openrouter_credit_and_errors(monkeypatch):
    _reset(monkeypatch)
    monkeypatch.setenv("OPENROUTER_API_KEY", "sk-or-test")
    req = httpx.Request("POST", "https://openrouter.ai/api/v1/chat/completions")
    answers = iter([httpx.Response(402, json={"error": {"code": 402, "message": "Insufficient credits"}}, request=req),
                    httpx.Response(200, json={"error": {"code": 502, "message": "Provider returned error"}}, request=req)])
    monkeypatch.setattr(httpx, "post", lambda *a, **kw: next(answers))
    with pytest.raises(ai.AiError, match="Crédit OpenRouter épuisé"):
        ai._post({"model": "x"})
    with pytest.raises(ai.AiError, match="Erreur OpenRouter : Provider returned error"):
        ai._post({"model": "x"})


def test_answer_wrapped_in_fences_or_text_is_still_read():
    inner = '{"analysis": "a", "strategies": [{"actions": ["CLOSE:BCL-P05-P07"], "rationale": "r"}]}'
    for content in (inner, "```json\n" + inner + "\n```", "Voici ma réponse :\n" + inner + "\nBonne journée."):
        assert ai.parse_answer(content)["strategies"][0]["actions"] == ["CLOSE:BCL-P05-P07"]
    with pytest.raises(ValueError):
        ai.parse_answer("pas de JSON ici")


def test_unreadable_empty_or_cut_answer_falls_back_with_clear_message(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", KEY)
    cases = [({"message": {"content": "pas de JSON"}}, "illisible"),
             ({"message": {"content": ""}, "finish_reason": "length"}, "coupée"),
             ({"message": {"content": None}}, "vide")]
    for choice, word in cases:
        calls = []
        monkeypatch.setattr(ai, "_post", lambda body, c=choice: calls.append(1) or {"choices": [c]})
        ai._calls.clear()
        r = _p("2027-04-20T10:00")
        assert r["source"] == "graphe" and word in r["ai"]["error"] and "2 essais" in r["ai"]["error"]
        assert len(calls) == 2  # asked once more, then the graph answers


def test_cut_answer_is_retried_once_and_the_second_answer_is_used(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", KEY)
    good = _answer([{"actions": ["CLOSE:BCL-P05-P07"], "rationale": "Fermer P05 – P07."}])
    answers = [{"choices": [{"message": {"content": '{"analysis": "P07 est cou'}, "finish_reason": "length"}]}, good]
    monkeypatch.setattr(ai, "_post", lambda body: answers.pop(0))
    r = _p("2027-04-20T10:00")
    assert r["source"] == "ia" and not answers


def test_graph_result_is_returned_beside_the_ai_one(fake_ai):
    """With the AI, the graph search result is also returned (to compare), even when the AI wins."""
    fake_ai([{"actions": ["CLOSE:BCL-P05-P07"], "rationale": "Fermer P05 – P07."}])
    r = _p("2027-04-20T10:00")
    g = r["graph"]
    assert r["source"] == "ia" and g["ok"] and not g["chosen"] and g["after"]["postes_non_alimentes"] == 0
    assert any("P05" in x for x in g["reasons"]) and "CLOSE:BCL-P05-P07" in g["out"]
    fake_ai([])                                                  # AI finds nothing: the graph proposal is kept
    ai._calls.clear()
    r = _p("2027-04-20T10:00")
    assert r["source"] == "graphe" and r["graph"]["chosen"] and r["graph"]["out"] == r["out"]
    assert _p("2027-04-20T10:00", use_ai=False)["graph"] is None  # without the AI, nothing changes


def test_ai_is_told_about_the_production_threshold_rule(fake_ai, monkeypatch):
    """The graph search closes a bouclage when production reaches its threshold: the AI must know that rule too."""
    fake_ai([])
    ctx = propose.context(connect(), parse_ts("2027-04-20T10:00"))
    line = next(l for l in ctx["base"]["lines"] if l["status"] == "ouverte")
    line["close_above_mw"] = ctx["production"] - 1
    d = ai.describe(ctx)
    assert [b["id"] for b in d["bouclages_seuil_production_atteint"]] == [line["id"]]
    line["close_above_mw"] = ctx["production"] + 1
    assert ai.describe(ctx)["bouclages_seuil_production_atteint"] == []
    assert "bouclages_seuil_production_atteint" in ai.build_request(ctx)["messages"][0]["content"]
