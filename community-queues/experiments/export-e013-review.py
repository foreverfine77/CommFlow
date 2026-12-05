import argparse
import csv
import gzip
import hashlib
import io
import json
from pathlib import Path


def inspect_run(directory):
    for attempt in sorted(directory.glob("A*"), key=lambda path: int(path.name[1:])):
        record_file = attempt / "execution.json"
        if not record_file.is_file():
            continue
        record = json.loads(record_file.read_text(encoding="utf-8"))
        if record["exitCode"] != 0:
            continue
        config = record["config"]
        streams = {}
        for name in ("queues.csv.gz", "metrics.json"):
            streams[name] = (attempt / name).read_bytes()
            if hashlib.sha256(streams[name]).hexdigest() != record["outputs"][name]:
                raise ValueError(f"Checksum mismatch for {name} in {attempt}")
        metrics = json.loads(streams["metrics.json"])
        rate = int(config["rate"])
        anchor = int(config["demand_switch_step"])
        before, post, followup, delivered, previous = 0, 0, 0, 0, 0
        rows = csv.reader(io.StringIO(gzip.decompress(streams["queues.csv.gz"]).decode("utf-8")))
        next(rows)
        steps = 0
        for raw in rows:
            step, queue, bridge, count = map(int, raw)
            if step != steps or queue != previous + rate - count or not 0 <= bridge <= queue:
                raise ValueError(f"Trace failed conservation checks in {attempt} at {step}")
            steps += 1
            previous = queue
            delivered += count
            if step < anchor:
                before += queue
            elif step < anchor + 1200:
                post += queue
            else:
                followup += queue
        if post != metrics["cumulativeQueue"] or previous != metrics["finalQueue"] or steps != int(config["end_step_exclusive"]):
            raise ValueError(f"Trace summary mismatch in {attempt}")
        events = metrics.get("policyEvents", [])
        first_b = next((event["step"] for event in events if event["to"] == "B" and event["step"] >= anchor), None)
        return {
            "id": record["executionId"],
            "seed": config["topology_seed"], "edges": config["cross_edges"], "rate": rate,
            "replicate": config["route_replicate"], "profile": config["profile"], "strategy": config["strategy"],
            "arrivalSha256": record["arrivalSha256"], "demandChangeStep": anchor, "endStepExclusive": steps,
            "firstBStepAfterChange": first_b, "firstBOffset": None if first_b is None else first_b - anchor,
            "policyEvents": "|".join(f'{event["step"]}:{event["to"]}' for event in events),
            "preChangeArea": before, "post1200Area": post, "after1200Area": followup,
            "cycleArea": before + post + followup, "delivered": delivered, "throughput": delivered / steps,
            "finalQueue": previous,
            **{f"onsetOffset{size}": metrics["sustained"][size]["onsetOffset"] for size in ("200", "600")},
        }
    raise ValueError(f"No archived successful run in {directory}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("archive", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    results = [inspect_run(directory) for directory in sorted(args.archive.glob("E013-R*"))]
    if len(results) != 1920 or len({row["id"] for row in results}) != 1920:
        raise ValueError("Expected 1,920 unique successful E013 executions")
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("w", encoding="utf-8", newline="") as file:
        writer = csv.DictWriter(file, fieldnames=list(results[0]))
        writer.writeheader()
        writer.writerows(results)
    print(f"Verified and exported {len(results)} archived E013 runs")


if __name__ == "__main__":
    main()
