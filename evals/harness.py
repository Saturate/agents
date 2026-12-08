#!/usr/bin/env python3
import argparse
import concurrent.futures
import datetime
import hashlib
import json
import random
import re
import subprocess
import sys
import tempfile
import threading
from collections import defaultdict
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
NO_TOOLS_NOTE = "This session has no tools. Answer in plain text only and never write tool-call markup."
CALL_TIMEOUT_SECONDS = 600
LABELS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
HUMAN_SCORES = "human-scores.jsonl"
HUMAN_LABEL_SALT = "human"


def read_jsonl(path):
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def heading_lines(lines):
    in_fence = False
    for index, line in enumerate(lines):
        if re.match(r"^\s*(```|~~~)", line):
            in_fence = not in_fence
            continue
        match = None if in_fence else re.match(r"^(#+)\s+(.*?)\s*$", line)
        if match:
            yield index, len(match.group(1)), match.group(2)


def extract_section(text, heading):
    lines = text.splitlines()
    headings = list(heading_lines(lines))
    for position, (start, level, title) in enumerate(headings):
        if title == heading:
            end = next((index for index, other, _ in headings[position + 1:] if other <= level), len(lines))
            return "\n".join(lines[start:end]).strip()
    raise ValueError(f"heading not found: {heading}")


def parse_arm(spec):
    name, _, source = spec.partition("=")
    if not name or not source:
        raise ValueError(f"arm must be name=source, got {spec!r}")
    if source == "none":
        return {"name": name, "source": "none", "instructions": ""}
    if source.startswith("case:"):
        return {"name": name, "source": source, "instructions": "", "case_field": source.removeprefix("case:")}
    path_part, *headings = source.split("#")
    path = Path(path_part).expanduser()
    path = path if path.is_absolute() else REPO / path
    text = path.read_text(encoding="utf-8")
    instructions = "\n\n".join(extract_section(text, h) for h in headings) if headings else text.strip()
    return {"name": name, "source": source, "instructions": instructions}


def load_suite(suite_dir):
    config = json.loads((suite_dir / "suite.json").read_text(encoding="utf-8"))
    cases = read_jsonl(suite_dir / "cases.jsonl")
    for case in cases:
        if "prompt_file" in case:
            case["prompt"] = (suite_dir / case["prompt_file"]).read_text(encoding="utf-8")
        if not case.get("prompt"):
            raise ValueError(f"case {case.get('id')} has no prompt")
    weights = config["dimensions"]
    if abs(sum(weights.values()) - 1) > 1e-9:
        raise ValueError("dimension weights must sum to 1")
    refs_path = suite_dir / "refs.json"
    config["refs"] = json.loads(refs_path.read_text(encoding="utf-8")) if refs_path.exists() else {}
    return config, cases


REF_PATTERN = re.compile(r"(?<![\w/\[])(!|AB#|#)(\d{1,6})\b")


def expand_refs(text, refs):
    if not refs:
        return text

    def replace(match):
        key = match.group(0)
        title = refs.get(key)
        return f"[{key} {title}]" if title else key

    return REF_PATTERN.sub(replace, text)


def build_task_prompt(case, arm):
    if not arm["instructions"]:
        return case["prompt"]
    return (
        "Follow the instructions below while completing the task. Do not discuss or quote them.\n\n"
        f"<instructions>\n{arm['instructions']}\n</instructions>\n\n"
        f"<task>\n{case['prompt']}\n</task>"
    )


def claude_command(model, effort, max_usd):
    return [
        "claude", "--print", "--output-format", "json", "--no-session-persistence",
        "--setting-sources", "", "--safe-mode", "--strict-mcp-config", "--disable-slash-commands",
        "--model", model, "--effort", effort, "--append-system-prompt", NO_TOOLS_NOTE,
        "--max-budget-usd", f"{max_usd}", "--tools", "",
    ]


def call_claude(prompt, model, effort, max_usd):
    with tempfile.TemporaryDirectory() as cwd:
        try:
            completed = subprocess.run(
                claude_command(model, effort, max_usd), input=prompt, capture_output=True,
                text=True, cwd=cwd, timeout=CALL_TIMEOUT_SECONDS,
            )
        except subprocess.TimeoutExpired:
            return {"error": f"timeout after {CALL_TIMEOUT_SECONDS}s"}
    try:
        payload, _ = json.JSONDecoder().raw_decode(completed.stdout.lstrip())
    except json.JSONDecodeError:
        return {"error": (completed.stderr or completed.stdout).strip()[:500] or f"exit {completed.returncode}"}
    if not isinstance(payload, dict):
        return {"error": f"unexpected output: {completed.stdout.strip()[:200]}"}
    if payload.get("is_error"):
        return {"error": str(payload.get("result") or payload.get("subtype"))[:500]}
    if not isinstance(payload.get("result"), str):
        return {"error": f"no text result: {str(payload)[:200]}"}
    usage = payload.get("usage") or {}
    return {
        "text": payload["result"],
        "cost_usd": payload.get("total_cost_usd"),
        "output_tokens": usage.get("output_tokens"),
    }


def run_parallel(jobs, worker, concurrency):
    with concurrent.futures.ThreadPoolExecutor(max_workers=concurrency) as pool:
        for future in concurrent.futures.as_completed([pool.submit(worker, job) for job in jobs]):
            future.result()


def command_run(args):
    suite_dir = Path(args.suite).resolve()
    config, cases = load_suite(suite_dir)
    arms = [parse_arm(spec) for spec in args.arm]
    if len({arm["name"] for arm in arms}) != len(arms):
        raise ValueError("arm names must be unique")
    for arm in arms:
        missing = [c["id"] for c in cases if "case_field" in arm and not c.get(arm["case_field"])]
        if missing:
            raise ValueError(f"arm {arm['name']}: cases without {arm['case_field']!r}: {', '.join(missing)}")
    out = Path(args.out).resolve() if args.out else suite_dir / "results" / datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    out.mkdir(parents=True, exist_ok=True)
    cli_version = subprocess.run(["claude", "--version"], capture_output=True, text=True).stdout.strip()
    meta = {
        "suite": str(suite_dir.relative_to(REPO)) if suite_dir.is_relative_to(REPO) else str(suite_dir),
        "model": args.model, "effort": args.effort, "trials": args.trials, "cli": cli_version,
        "arms": [{"name": a["name"], "source": a["source"], "sha256": hashlib.sha256(a["instructions"].encode()).hexdigest()[:12]} for a in arms],
    }
    meta_path = out / "meta.json"
    if meta_path.exists():
        previous = json.loads(meta_path.read_text())
        changed = [key for key in ("suite", "model", "effort", "trials", "arms") if previous.get(key) != meta[key]]
        if changed:
            raise ValueError(f"{out} holds a run with a different {', '.join(changed)}; use a new --out")
    meta_path.write_text(json.dumps(meta, indent=2) + "\n")
    responses_path = out / "responses.jsonl"
    done = {(r["case_id"], r["trial"], r["arm"]) for r in read_jsonl(responses_path) if "text" in r}
    jobs = [
        (case, trial, arm) for trial in range(1, args.trials + 1) for case in cases for arm in arms
        if (case["id"], trial, arm["name"]) not in done
    ]
    lock = threading.Lock()
    print(f"{len(jobs)} calls to make, {len(done)} already done -> {out}", flush=True)

    def worker(job):
        case, trial, arm = job
        if "case_field" in arm:
            result = {"text": case[arm["case_field"]], "cost_usd": 0, "output_tokens": None}
        else:
            result = call_claude(build_task_prompt(case, arm), args.model, args.effort, args.max_usd_per_call)
        row = {"case_id": case["id"], "trial": trial, "arm": arm["name"], **result}
        with lock:
            with responses_path.open("a", encoding="utf-8") as handle:
                handle.write(json.dumps(row) + "\n")
            print(f"{arm['name']} {case['id']} t{trial}: {'ERROR ' + result['error'] if 'error' in result else 'ok'}", flush=True)

    run_parallel(jobs, worker, args.concurrency)
    print(f"responses: {responses_path}")
    return out


def assign_labels(key, arm_names):
    labels = list(LABELS[: len(arm_names)])
    random.Random(hashlib.sha256("\x00".join(map(str, key)).encode()).digest()).shuffle(labels)
    return dict(zip(sorted(arm_names), labels))


def build_judge_prompt(config, case, responses_by_label):
    dims = "\n".join(f"- {name}: {config['dimension_help'][name]}" for name in config["dimensions"])
    parts = [
        "You are grading responses to the same task. The labels are arbitrary and say nothing about where a response came from.",
        "", "## Dimensions (score each 1 to 5)", dims, "",
        f"## Blocker\nSet `blocker` true only for: {config['blocker']}", "",
        "## Task", case["prompt"].strip(), "",
        "## What a good response must do", *[f"- {item}" for item in case.get("criteria", [])], "",
    ]
    for label in sorted(responses_by_label):
        parts += [f"## Response {label}", expand_refs(responses_by_label[label].strip(), config.get("refs")), ""]
    example = {name: 4 for name in config["dimensions"]} | {"blocker": False, "notes": "one sentence"}
    parts += [
        "## Output",
        "Return ONLY a JSON object keyed by response label, each value shaped like:",
        json.dumps(example),
    ]
    return "\n".join(parts)


def parse_verdicts(text, labels, dimensions):
    body = text.strip()
    verdicts, _ = json.JSONDecoder().raw_decode(body[body.index("{"):])
    if not isinstance(verdicts, dict):
        raise ValueError("verdicts must be an object")
    parsed = {}
    for label in labels:
        verdict = verdicts[label]
        if not isinstance(verdict, dict):
            raise ValueError(f"label {label}: verdict must be an object")
        scores = {}
        for name in dimensions:
            value = verdict[name]
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not 1 <= value <= 5:
                raise ValueError(f"label {label}: bad {name} {value!r}")
            scores[name] = value
        if not isinstance(verdict.get("blocker"), bool):
            raise ValueError(f"label {label}: blocker must be boolean")
        parsed[label] = {**scores, "blocker": verdict["blocker"], "notes": str(verdict.get("notes", ""))}
    return parsed


def command_judge(args):
    out = Path(args.results).resolve()
    meta = json.loads((out / "meta.json").read_text())
    config, cases = load_suite(REPO / meta["suite"])
    cases_by_id = {case["id"]: case for case in cases}
    arm_names = [arm["name"] for arm in meta["arms"]]
    groups = defaultdict(dict)
    for row in read_jsonl(out / "responses.jsonl"):
        if "text" in row:
            groups[(row["case_id"], row["trial"])][row["arm"]] = row["text"]
    scores_path = out / "scores.jsonl"
    judge_meta = {"model": args.model, "effort": args.effort}
    judge_meta_path = out / "judge.json"
    if judge_meta_path.exists():
        previous = json.loads(judge_meta_path.read_text())
        if previous != judge_meta:
            raise ValueError(f"{out} was judged with {previous}; judge with the same model and effort, or move scores.jsonl and judge.json aside")
    elif scores_path.exists():
        raise ValueError(f"{scores_path} has no judge.json recording its judge; move it aside to judge again")
    judge_meta_path.write_text(json.dumps(judge_meta) + "\n")
    judged = {(r["case_id"], r["trial"]) for r in read_jsonl(scores_path)}
    complete = [key for key, by_arm in groups.items() if set(arm_names) <= set(by_arm) and key not in judged]
    incomplete = [key for key, by_arm in groups.items() if not set(arm_names) <= set(by_arm)]
    for key in incomplete:
        print(f"skip {key}: missing arms", file=sys.stderr)
    lock = threading.Lock()

    def worker(key):
        labels = assign_labels(key, arm_names)
        by_label = {labels[arm]: groups[key][arm] for arm in arm_names}
        prompt = build_judge_prompt(config, cases_by_id[key[0]], by_label)
        for attempt in range(3):
            result = call_claude(prompt, args.model, args.effort, args.max_usd_per_call)
            try:
                verdicts = parse_verdicts(result["text"], by_label.keys(), config["dimensions"])
                break
            except (KeyError, ValueError) as error:
                last = result.get("error") or str(error)
        else:
            print(f"judge failed {key}: {last}", file=sys.stderr, flush=True)
            return
        with lock:
            with scores_path.open("a", encoding="utf-8") as handle:
                for arm in arm_names:
                    row = {"case_id": key[0], "trial": key[1], "arm": arm, **verdicts[labels[arm]], "judge_cost_usd": result.get("cost_usd") if arm == arm_names[0] else 0}
                    handle.write(json.dumps(row) + "\n")
            print(f"judged {key[0]} t{key[1]}", flush=True)

    print(f"{len(complete)} groups to judge -> {scores_path}", flush=True)
    run_parallel(complete, worker, args.concurrency)


def mean(values):
    values = [v for v in values if v is not None]
    return sum(values) / len(values) if values else None


def fmt(value, spec):
    return "" if value is None else format(value, spec)


def latest_human_ratings(rows):
    latest = {}
    for row in rows:
        latest[(row["case_id"], row["trial"])] = row
    return list(latest.values())


def human_section(rows, arm_names, scores, weighted):
    ratings = latest_human_ratings(rows)
    if not ratings:
        return []
    lines = [
        "", f"## Human ranking ({len(ratings)} prompts)", "",
        "| Arm | Mean rank | First places | Flagged to rewrite |", "| --- | ---: | ---: | ---: |",
    ]
    for name in arm_names:
        ranks = [r["ranking"].index(name) + 1 for r in ratings if name in r["ranking"]]
        firsts = sum(1 for r in ratings if r["ranking"] and r["ranking"][0] == name)
        flagged = sum(1 for r in ratings if name in r.get("blockers", []))
        lines.append(f"| {name} | {fmt(mean(ranks), '.2f')} | {firsts} | {flagged} |")
    model = defaultdict(dict)
    for s in scores:
        model[(s["case_id"], s["trial"])][s["arm"]] = weighted(s)
    top_hits, top_total, pair_hits, pair_total = 0, 0, 0, 0
    for r in ratings:
        by_arm = model.get((r["case_id"], r["trial"]))
        if not by_arm:
            continue
        best = max(by_arm.values())
        if list(by_arm.values()).count(best) == 1:
            top_total += 1
            top_hits += by_arm.get(r["ranking"][0]) == best
        for i, better in enumerate(r["ranking"]):
            for worse in r["ranking"][i + 1:]:
                if by_arm.get(better) is None or by_arm.get(worse) is None or by_arm[better] == by_arm[worse]:
                    continue
                pair_total += 1
                pair_hits += by_arm[better] > by_arm[worse]
    if top_total or pair_total:
        lines += ["", f"Model judge agrees with you on the best answer in {top_hits} of {top_total} prompts, and on {pair_hits} of {pair_total} pairwise orderings (model ties skipped)."]
    notes = [r for r in ratings if r.get("note")]
    if notes:
        lines += ["", "Your notes:", ""] + [f"- {r['case_id']} t{r['trial']}: {r['note']}" for r in notes]
    return lines


def command_report(args):
    out = Path(args.results).resolve()
    meta = json.loads((out / "meta.json").read_text())
    config, cases = load_suite(REPO / meta["suite"])
    weights = config["dimensions"]
    arm_names = [arm["name"] for arm in meta["arms"]]
    responses = [r for r in read_jsonl(out / "responses.jsonl") if "text" in r]
    scores = read_jsonl(out / "scores.jsonl")
    weighted = lambda row: round(sum(row[name] * weight for name, weight in weights.items()), 9)
    judge_meta_path = out / "judge.json"
    judge = json.loads(judge_meta_path.read_text()) if judge_meta_path.exists() else None
    lines = [
        f"# Eval report: {meta['suite']}", "",
        f"Model `{meta['model']}`, effort `{meta['effort']}`, {meta['trials']} trials, {meta['cli']}."
        + (f" Judge `{judge['model']}`, effort `{judge['effort']}`." if judge else " Judge not recorded."), "",
        "| Arm | Source | Weighted | " + " | ".join(n.capitalize() for n in weights) + " | Blockers | Output tokens | Chars | Cost |",
        "| --- | --- | ---: | " + " | ".join("---:" for _ in weights) + " | ---: | ---: | ---: | ---: |",
    ]
    for arm in meta["arms"]:
        name = arm["name"]
        arm_scores = [s for s in scores if s["arm"] == name]
        arm_responses = [r for r in responses if r["arm"] == name]
        if not arm_scores:
            continue
        cost = sum(r.get("cost_usd") or 0 for r in arm_responses)
        lines.append(
            f"| {name} | `{arm['source']}` | {mean([weighted(s) for s in arm_scores]):.2f} | "
            + " | ".join(f"{mean([s[n] for s in arm_scores]):.2f}" for n in weights)
            + f" | {sum(s['blocker'] for s in arm_scores)} | {fmt(mean([r.get('output_tokens') for r in arm_responses]), '.0f')}"
            + f" | {mean([len(r['text']) for r in arm_responses]):.0f} | ${cost:.2f} |"
        )
    lines += ["", "## Weighted score per case", "", "| Case | " + " | ".join(arm_names) + " |", "| --- | " + " | ".join("---:" for _ in arm_names) + " |"]
    for case in cases:
        cells = []
        for name in arm_names:
            value = mean([weighted(s) for s in scores if s["arm"] == name and s["case_id"] == case["id"]])
            cells.append("" if value is None else f"{value:.2f}")
        lines.append(f"| {case['id']} | " + " | ".join(cells) + " |")
    blockers = [s for s in scores if s["blocker"]]
    if blockers:
        lines += ["", "## Blockers", ""] + [f"- {s['arm']} / {s['case_id']} t{s['trial']}: {s['notes']}" for s in blockers]
    judge_cost = sum(s.get("judge_cost_usd") or 0 for s in scores)
    lines += ["", f"Judge cost: ${judge_cost:.2f}. Differences under about 0.1 are within judge noise at 3 trials."]
    lines += human_section(read_jsonl(out / HUMAN_SCORES), arm_names, scores, weighted)
    report = "\n".join(lines) + "\n"
    (out / "report.md").write_text(report)
    print(report)


def command_all(args):
    args.out = str(command_run(args))
    args.results = args.out
    command_judge(args)
    command_report(args)


def build_parser():
    parser = argparse.ArgumentParser(description="Blind A/B evals of instruction text against the claude CLI.")
    sub = parser.add_subparsers(dest="command", required=True)

    def shared(p):
        p.add_argument("--model", default="claude-opus-5-5")
        p.add_argument("--effort", default="medium")
        p.add_argument("--max-usd-per-call", type=float, default=1.0)
        p.add_argument("--concurrency", type=int, default=4)

    for name, handler in (("run", command_run), ("all", command_all)):
        p = sub.add_parser(name)
        p.add_argument("--suite", required=True)
        p.add_argument("--arm", action="append", required=True, help="name=none | name=path | name=path#Heading[#Heading...]")
        p.add_argument("--trials", type=int, default=3)
        p.add_argument("--out")
        shared(p)
        p.set_defaults(handler=handler)
    p = sub.add_parser("judge")
    p.add_argument("--results", required=True)
    shared(p)
    p.set_defaults(handler=command_judge)
    p = sub.add_parser("report")
    p.add_argument("--results", required=True)
    p.set_defaults(handler=command_report)
    p = sub.add_parser("rate", help="Rank the answers yourself in a local, blind web page")
    p.add_argument("--results", required=True)
    p.add_argument("--trial", type=int, default=1, help="which trial to rate (one is enough for a human pass)")
    p.add_argument("--port", type=int, default=0)
    p.add_argument("--no-open", action="store_true")
    p.set_defaults(handler=command_rate)
    return parser


def command_rate(args):
    import importlib.util

    spec = importlib.util.spec_from_file_location("rate", Path(__file__).with_name("rate.py"))
    rate = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(rate)
    rate.serve(Path(args.results).resolve(), args.trial, args.port, not args.no_open)


def main(argv=None):
    args = build_parser().parse_args(argv)
    args.handler(args)


if __name__ == "__main__":
    main()
