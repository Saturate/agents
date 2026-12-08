import datetime
import hashlib
import http.server
import json
import re
import secrets
import threading
import webbrowser
from pathlib import Path

HERE = Path(__file__).resolve().parent
DIFF_FENCE = re.compile(r"```diff\n(.*)```", re.DOTALL)


def load_harness():
    import importlib.util

    spec = importlib.util.spec_from_file_location("harness_for_rate", HERE / "harness.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def split_prompt(prompt):
    match = DIFF_FENCE.search(prompt)
    if not match:
        return prompt.strip(), ""
    context = prompt[: match.start()].rstrip()
    context = re.sub(r"\n*Diff:\s*$", "", context)
    return context.strip(), match.group(1)


def build_groups(h, out, trial):
    meta = json.loads((out / "meta.json").read_text())
    config, cases = h.load_suite(h.REPO / meta["suite"])
    arm_names = [a["name"] for a in meta["arms"]]
    texts = {}
    for row in h.read_jsonl(out / "responses.jsonl"):
        if "text" in row and row["trial"] == trial:
            texts.setdefault(row["case_id"], {})[row["arm"]] = row["text"]
    groups, label_maps = [], {}
    for case in cases:
        by_arm = texts.get(case["id"], {})
        if not set(arm_names) <= set(by_arm):
            continue
        labels = h.assign_labels((h.HUMAN_LABEL_SALT, case["id"], trial), arm_names)
        group_id = f"{case['id']}:{trial}"
        label_maps[group_id] = {label: arm for arm, label in labels.items()}
        context, diff = split_prompt(case["prompt"])
        groups.append({
            "id": group_id, "case_id": case["id"], "trial": trial, "criteria": case.get("criteria", []),
            "context": context, "diff": diff,
            "answers": sorted(({"label": labels[a], "text": h.expand_refs(by_arm[a], config["refs"])} for a in arm_names), key=lambda x: x["label"]),
        })
    groups.sort(key=lambda g: hashlib.sha256(g["id"].encode()).hexdigest())
    return groups, label_maps


def serve(out, trial, port, open_browser):
    h = load_harness()
    groups, label_maps = build_groups(h, out, trial)
    if not groups:
        raise SystemExit(f"no complete answer sets for trial {trial} in {out}")
    scores_path = out / h.HUMAN_SCORES
    token = secrets.token_urlsafe(24)
    page = (HERE / "rate.html").read_text(encoding="utf-8")
    lock = threading.Lock()

    def rated_by_label():
        rated = {}
        for row in h.latest_human_ratings(h.read_jsonl(scores_path)):
            group_id = f"{row['case_id']}:{row['trial']}"
            if group_id not in label_maps:
                continue
            to_label = {arm: label for label, arm in label_maps[group_id].items()}
            rated[group_id] = {
                "ranking": [to_label[a] for a in row["ranking"]],
                "blockers": [to_label[a] for a in row.get("blockers", [])],
                "note": row.get("note", ""),
            }
        return rated

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def allowed(self, need_token):
            host_ok = self.headers.get("Host") == f"127.0.0.1:{self.server.server_port}"
            token_ok = not need_token or secrets.compare_digest(self.headers.get("X-Token", ""), token)
            if host_ok and token_ok:
                return True
            self.send_error(403)
            return False

        def reply(self, status, body, content_type="application/json"):
            data = body.encode() if isinstance(body, str) else json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", f"{content_type}; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            if self.path.split("?")[0] == "/":
                if self.allowed(need_token=False):
                    self.reply(200, page, "text/html")
            elif self.path == "/api/groups":
                if self.allowed(need_token=True):
                    self.reply(200, {"groups": groups, "rated": rated_by_label()})
            else:
                self.send_error(404)

        def do_POST(self):
            if self.path != "/api/rate":
                self.send_error(404)
                return
            if not self.allowed(need_token=True):
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 <= length <= 1_000_000:
                    raise ValueError("bad Content-Length")
                body = json.loads(self.rfile.read(length))
                mapping = label_maps[body["id"]]
                ranking, blockers = body["ranking"], body.get("blockers", [])
                if not isinstance(ranking, list) or not isinstance(blockers, list):
                    raise ValueError("ranking and blockers must be lists")
                if sorted(ranking) != sorted(mapping) or len(set(blockers)) != len(blockers) or not set(blockers) <= set(mapping):
                    raise ValueError("ranking must list every answer once")
                case_id, trial_text = body["id"].rsplit(":", 1)
                row = {
                    "case_id": case_id, "trial": int(trial_text),
                    "ranking": [mapping[label] for label in ranking],
                    "blockers": [mapping[label] for label in blockers],
                    "note": str(body.get("note", ""))[:2000],
                    "rated_at": datetime.datetime.now().isoformat(timespec="seconds"),
                }
            except (KeyError, ValueError, TypeError) as error:
                self.reply(400, {"error": str(error)})
                return
            with lock:
                with scores_path.open("a", encoding="utf-8") as handle:
                    handle.write(json.dumps(row) + "\n")
            self.reply(200, {"ok": True})

    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)
    url = f"http://127.0.0.1:{server.server_port}/#t={token}"
    print(f"Rating {len(groups)} prompts (trial {trial}). Open {url}\nRatings go to {scores_path}. Ctrl+C to stop, then run `report`.", flush=True)
    if open_browser:
        webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
