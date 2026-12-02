#!/usr/bin/env python3
"""End-to-end test of the conversion hub against a DEPLOYED Migration Studio:
Skills library, conversion agent, Genie Code / Genie CLI hand-offs, SSIS Viewer and Job Constellation.

  python3 tests/e2e_hub.py --url https://<app-url> --profile <p> --team <team id> [--skip-agent]

Runs as the CLI user (bearer token from `databricks auth token`), who must be a facilitator in the pack. Uses only
app routes, plus the Databricks CLI to play the part of Genie Code / Genie CLI writing results into a hand-off's
out/ folder (Genie Code has no API). Fixtures are fictional (tests/fixtures/hub/).
"""
import argparse, base64, io, json, os, subprocess, sys, tempfile, time, urllib.error, urllib.request, zipfile

sys.path.insert(0, os.path.dirname(__file__))
from e2e_api import Api, check, log  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
FIX = os.path.join(HERE, "fixtures", "hub")
FAILS: list[str] = []


def ok(name: str, cond: bool, detail: str = "") -> bool:
    if not check(name, cond, detail):
        FAILS.append(name)
    return cond


def raw_get(api: Api, path: str) -> tuple[int, bytes, str]:
    req = urllib.request.Request(api.url + path, headers={"Authorization": f"Bearer {api.token()}"})
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            return r.status, r.read(), r.headers.get("Content-Type", "")
    except urllib.error.HTTPError as e:
        return e.code, e.read(), e.headers.get("Content-Type", "")


def upload(api: Api, path: str) -> None:
    name = os.path.basename(path)
    st, r = api.call("POST", "/api/uploads", {"name": name, "content_base64": base64.b64encode(open(path, "rb").read()).decode()})
    ok(f"upload {name}", st == 200, str(r)[:160])


def cli(profile: str, *args: str) -> subprocess.CompletedProcess:
    return subprocess.run(["databricks", *args, "--profile", profile], capture_output=True, text=True)


def skills(api: Api) -> None:
    st, r = api.call("POST", "/api/skills/starters", {})
    ok("skills: starter skills installed", st == 200 and all(x["status"] in ("installed", "replaced", "already installed") for x in r["results"]), str(r)[:200])
    st, r = api.call("GET", "/api/skills")
    names = [s["name"] for s in r["skills"]] if st == 200 else []
    ok("skills: list shows the starters", st == 200 and {"alteryx-to-databricks", "informatica-powercenter-to-databricks", "tsql-to-databricks-sql"} <= set(names), str(names)[:200])
    ok("skills: caller can manage", st == 200 and r["can_manage"] is True)

    # upload a zip skill: bad one rejected with every problem, good one previewed, installed, read, downloaded, removed
    bad = io.BytesIO()
    with zipfile.ZipFile(bad, "w") as z:
        z.writestr("SKILL.md", "---\nname: Bad Name\n---\n")
    st, r = api.call("POST", "/api/skills/upload", {"filename": "bad.zip", "content_b64": base64.b64encode(bad.getvalue()).decode(), "dry_run": True})
    ok("skills: invalid skill rejected (422)", st == 422 and "lowercase" in str(r) and "description" in str(r), str(r)[:200])
    good = io.BytesIO()
    with zipfile.ZipFile(good, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("e2e-hub-skill/SKILL.md", "---\nname: e2e-hub-skill\ndescription: Fictional skill used by the Migration Studio e2e test. Use only in tests.\n---\n\n# Steps\nConvert nothing.\n")
        z.writestr("e2e-hub-skill/reference/notes.md", "# Notes\nfictional\n")
    b64 = base64.b64encode(good.getvalue()).decode()
    st, r = api.call("POST", "/api/skills/upload", {"filename": "e2e-hub-skill.zip", "content_b64": b64, "dry_run": True})
    ok("skills: zip preview strips the top folder", st == 200 and [f["path"] for f in r["preview"]["files"]] == ["SKILL.md", "reference/notes.md"], str(r)[:200])
    st, r = api.call("POST", "/api/skills/upload", {"filename": "e2e-hub-skill.zip", "content_b64": b64, "dry_run": False, "overwrite": True})
    ok("skills: zip installed", st == 200 and r.get("installed") == "e2e-hub-skill", str(r)[:200])
    st, r = api.call("POST", "/api/skills/upload", {"filename": "e2e-hub-skill.zip", "content_b64": b64, "dry_run": False, "overwrite": False})
    ok("skills: reinstall without Replace is refused (409)", st == 409, str(r)[:160])
    st, r = api.call("GET", "/api/skills/detail?name=e2e-hub-skill")
    ok("skills: detail reads SKILL.md", st == 200 and "Convert nothing" in r["skill_md"] and len(r["files"]) == 2, str(r)[:160])
    code, body, ctype = raw_get(api, "/api/skills/download?name=e2e-hub-skill")
    zf = zipfile.ZipFile(io.BytesIO(body)) if code == 200 else None
    ok("skills: download is a zip of the folder", code == 200 and "zip" in ctype and zf is not None and sorted(zf.namelist()) == ["e2e-hub-skill/SKILL.md", "e2e-hub-skill/reference/notes.md"], f"{code} {ctype}")
    st, r = api.call("POST", "/api/skills/delete", {"name": "e2e-hub-skill", "confirm": True})
    ok("skills: removed", st == 200)


def agent(api: Api, limit_s: int) -> None:
    st, o = api.call("GET", "/api/agent/options")
    ok("agent: options", st == 200 and o["configured"], str(o)[:200])
    src = next((s for s in o["sources"] if s["name"] == "order_rollup.yxmd"), None) if st == 200 else None
    ok("agent: uploaded Alteryx workflow is a source", src is not None)
    if not src:
        return
    st, r = api.call("POST", "/api/agent/runs", {"skill": "alteryx-to-databricks", "sources": [src["id"]], "target": "dbsql", "instructions": "One view per Alteryx tool. Write the final result as a CREATE OR REPLACE TABLE in the sandbox."})
    ok("agent: run started", st == 200 and r.get("id", "").startswith("agent_"), str(r)[:200])
    if st != 200:
        return
    rid, t, run = r["id"], time.time(), {}
    while time.time() - t < limit_s:
        st, run = api.call("GET", f"/api/agent/runs/{rid}")
        if st == 200 and run["status"] != "running":
            break
        time.sleep(10)
    log(f"  agent run {rid}: {run.get('status')} after {int(time.time() - t)} s, {run.get('usage')}")
    ok("agent: finished (done)", run.get("status") == "done", str(run.get("error"))[:300])
    outs = run.get("outputs") or []
    ok("agent: wrote at least one .sql file", any(x["name"].endswith(".sql") for x in outs), str([x["name"] for x in outs]))
    h = run.get("handover") or {}
    ok("agent: structured hand-over", bool(h.get("summary")) and isinstance(h.get("checks_for_reviewer"), list) and h.get("confidence") in ("low", "medium", "high"), str(h)[:200])
    tools = [s.get("tool") for s in run.get("steps", []) if s.get("kind") == "tool"]
    ok("agent: read the source and the skill tools were used", "read_source" in tools and "write_output" in tools, str(tools)[:200])
    log(f"  tools used: {sorted(set(t for t in tools if t))}; checks passed: {sum(1 for s in run.get('steps', []) if s.get('tool') == 'check_sql' and s.get('kind') == 'result' and s.get('ok'))}")
    sql = next((x for x in outs if x["name"].endswith(".sql")), None)
    if sql:
        st, f = api.call("GET", f"/api/agent/runs/{rid}/output?name={sql['name']}")
        ok("agent: output readable and traceable", st == 200 and "ToolID" in f["content"], f["content"][:200] if st == 200 else str(f)[:200])
        st, s = api.call("POST", f"/api/agent/runs/{rid}/save", {"name": sql["name"]})
        ok("agent: saved to drafts", st == 200 and s["saved_as"].startswith("drafts/agent_"), str(s)[:160])
        st, d = api.call("GET", "/api/drafts")
        hit = next((x for x in d if x["name"] == s.get("saved_as", "").split("/")[-1]), None) if st == 200 else None
        ok("agent: draft has provenance agent and is NOT ticked to run", hit is not None and hit["meta"]["source"] == "agent" and hit["meta"].get("include") is False, str(hit)[:200])


def handoffs(api: Api, profile: str) -> None:
    st, o = api.call("GET", "/api/agent/options")
    src = next((s for s in o["sources"] if s["name"] == "order_rollup.yxmd"), None)
    if not ok("handoffs: source available", src is not None):
        return
    converted = "-- Alteryx ToolID 4: Summarize\nSELECT region, SUM(amount) AS total_amount FROM orders GROUP BY region;\n"

    # Genie Code in the workspace: folder prepared, Genie Code (played by the CLI) writes into out/, the app imports it
    st, r = api.call("POST", "/api/handoffs", {"mode": "workspace", "skill": "alteryx-to-databricks", "sources": [src["id"]], "target": "dbsql"})
    ok("handoff workspace: prepared", st == 200 and r["prompt"].startswith("@alteryx-to-databricks") and r["folder_url"], str(r)[:200])
    if st == 200:
        hid, folder = r["id"], r["folder"]
        ls = cli(profile, "workspace", "list", f"{folder}/in", "-o", "json")
        ok("handoff workspace: legacy file copied to in/", ls.returncode == 0 and "order_rollup.yxmd" in ls.stdout, ls.stderr[:200])
        with tempfile.TemporaryDirectory() as td:
            p = os.path.join(td, "01_totals.sql")
            open(p, "w").write(converted)
            imp = cli(profile, "workspace", "import", f"{folder}/out/01_totals.sql", "--file", p, "--format", "RAW", "--overwrite")
            ok("handoff workspace: (Genie Code) wrote out/01_totals.sql", imp.returncode == 0, imp.stderr[:200])
        st, d = api.call("GET", f"/api/handoffs/{hid}")
        ok("handoff workspace: app lists out/", st == 200 and [f["path"] for f in d["files"]] == ["01_totals.sql"], str(d.get("files"))[:200])
        st, b = api.call("POST", f"/api/handoffs/{hid}/bring-back", {"path": "01_totals.sql"})
        ok("handoff workspace: imported with provenance genie_code", st == 200 and b["saved_as"] == "drafts/genie_code_01_totals.sql", str(b)[:160])

    # Genie CLI: kit contents, then push_results (played by the CLI's import-dir) and import
    st, r = api.call("POST", "/api/handoffs", {"mode": "cli", "skill": "alteryx-to-databricks", "sources": [src["id"]], "target": "pyspark", "instructions": "keep names"})
    ok("handoff cli: created", st == 200 and r["kit_url"], str(r)[:200])
    if st == 200:
        hid, folder = r["id"], r["folder"]
        code, body, ctype = raw_get(api, r["kit_url"])
        names = zipfile.ZipFile(io.BytesIO(body)).namelist() if code == 200 else []
        want = {"README.md", "AGENTS.md", "PROMPT.md", "push_results.sh", "push_results.ps1", "sources/order_rollup.yxmd", ".agents/skills/alteryx-to-databricks/SKILL.md", ".agents/skills/alteryx-to-databricks/reference/tool-map.md"}
        ok("handoff cli: kit has skills, context, sources and push scripts", code == 200 and want <= set(names), str(sorted(set(want) - set(names))))
        z = zipfile.ZipFile(io.BytesIO(body)) if code == 200 else None
        ok("handoff cli: push script targets this hand-off", z is not None and f"{folder}/out" in z.read("push_results.sh").decode())
        with tempfile.TemporaryDirectory() as td:
            os.makedirs(os.path.join(td, "out"))
            open(os.path.join(td, "out", "02_totals.sql"), "w").write(converted)
            open(os.path.join(td, "out", "HANDOVER.md"), "w").write("# Hand-over\nConverted: Summarize.\nNot converted: none (fictional).\n")
            imp = cli(profile, "workspace", "import-dir", os.path.join(td, "out"), f"{folder}/out", "--overwrite")
            ok("handoff cli: (push_results) uploaded out/", imp.returncode == 0, imp.stderr[:200])
        st, d = api.call("GET", f"/api/handoffs/{hid}")
        ok("handoff cli: app lists out/ and shows HANDOVER.md", st == 200 and "02_totals.sql" in [f["path"] for f in d["files"]] and "Hand-over" in (d.get("handover") or ""), str(d.get("files"))[:200])
        st, b = api.call("POST", f"/api/handoffs/{hid}/bring-back", {"path": "02_totals.sql"})
        ok("handoff cli: imported with provenance genie_cli", st == 200 and b["saved_as"] == "drafts/genie_cli_02_totals.sql", str(b)[:160])
        st, b = api.call("POST", f"/api/handoffs/{hid}/bring-back", {"path": "HANDOVER.md"})
        ok("handoff cli: non-SQL is not imported to drafts (400)", st == 400, str(b)[:160])

    # Genie Code job: refuses cleanly while the job is not set up
    st, lst = api.call("GET", "/api/handoffs")
    job_ok = st == 200 and lst["job"]["ok"]
    if not job_ok:
        st, r = api.call("POST", "/api/handoffs", {"mode": "job", "skill": "alteryx-to-databricks", "sources": [src["id"]], "target": "dbsql"})
        ok("handoff job: refused while not set up (409)", st == 409, str(r)[:160])
    else:
        log("  Genie Code job is configured: run it from the UI (experimental, not part of this test)")


def ssis(api: Api) -> None:
    st, r = api.call("GET", "/api/ssis-viewer/packages")
    pkg = next((p for p in r["packages"] if p["name"] == "LoadOrders.dtsx"), None) if st == 200 else None
    ok("ssis viewer: package listed", pkg is not None, str(r)[:200])
    if pkg:
        st, l = api.call("POST", "/api/ssis-viewer/load", {"ids": [pkg["id"]]})
        ok("ssis viewer: package text loaded", st == 200 and "Truncate staging" in l["packages"][0]["text"], str(l)[:120])
    st, r = api.call("POST", "/api/ssis-viewer/load", {"ids": ["upload:../../etc/passwd"]})
    ok("ssis viewer: unknown id refused", st == 404, str(r)[:120])
    code, body, _ = raw_get(api, "/ssis-viewer/viewer.html")
    ok("ssis viewer: viewer.html served with the embed block", code == 200 and b'id="embedded-packages"' in body, str(code))


def constellation(api: Api) -> None:
    st, r = api.call("GET", "/api/constellation/environments")
    ok("constellation: one environment", st == 200 and len(r["environments"]) == 1, str(r)[:160])
    st, r = api.call("GET", "/api/constellation/check?profile=this-workspace")
    ok("constellation: check", st == 200, str(r)[:200])
    st, g = api.call("GET", "/api/constellation/graph?profile=this-workspace&scan=false")
    jobs = [n for n in g.get("nodes", []) if (n.get("data") or n).get("type") == "job"] if st == 200 and isinstance(g, dict) else []
    ok("constellation: graph has jobs", st == 200 and len(jobs) >= 1, f"{st} {str(g)[:200]}")
    st, a = api.call("GET", "/api/constellation/active?profile=this-workspace")
    ok("constellation: live runs", st == 200, str(a)[:160])
    st, b = api.call("GET", "/api/constellation/run?profile=this-workspace&run_id=abc")
    ok("constellation: bad run id refused (400)", st == 400)
    code, body, _ = raw_get(api, "/constellation/index.html")
    ok("constellation: page served", code == 200 and b"/api/constellation/" in body, str(code))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", required=True)
    ap.add_argument("--profile", required=True)
    ap.add_argument("--team", required=True)
    ap.add_argument("--skip-agent", action="store_true")
    ap.add_argument("--agent-timeout", type=int, default=900)
    a = ap.parse_args()
    api = Api(a.url, a.profile)
    api.call("POST", "/api/roster", {"team_id": a.team, "role": "driver"})
    st, me = api.call("GET", "/api/me")
    ok("me: facilitator on the test team", st == 200 and (me.get("team") or {}).get("id") == a.team and me.get("is_facilitator"), f"{me.get('email')} {(me.get('team') or {}).get('id')}")
    for f in ("order_rollup.yxmd", "LoadOrders.dtsx"):
        upload(api, os.path.join(FIX, f))
    skills(api)
    if not a.skip_agent:
        agent(api, a.agent_timeout)
    handoffs(api, a.profile)
    ssis(api)
    constellation(api)
    log(f"\n{'ALL PASSED' if not FAILS else f'{len(FAILS)} FAILED: ' + ', '.join(FAILS)}")
    sys.exit(1 if FAILS else 0)


if __name__ == "__main__":
    main()
