import json
import runpy
import sys
from datetime import datetime, timezone
from pathlib import Path

import numpy as np

def main(output):
    replay = runpy.run_path(str(Path(__file__).with_name("replay-abilene.py")))
    if any(replay["digest"](replay[key]) != replay[f"{key}_SHA"] for key in ("ARCHIVE", "TOPOLOGY")):
        raise ValueError("Unexpected Abilene inputs")
    nodes, links, pairs = replay["network"]()
    times, traffic = replay["matrices"](pairs)
    first_day = int(times[0] // 1440 * 1440)
    test_start = first_day + 28 * 1440
    training = traffic[times < test_start]
    capacity = np.array([link[2] for link in links])
    choices = replay["paths"](nodes, links, pairs)
    mean = replay["normalize"](training.mean(axis=0, keepdims=True))
    plan, _, routes = replay["fit"](choices, mean, capacity)
    scale = 1 / float(np.quantile((training @ plan / capacity).max(axis=1), 0.9))
    day_ids, counts = np.unique(times[times >= test_start] // 1440, return_counts=True)
    complete = day_ids[counts == 288]
    if len(complete) < 4:
        raise ValueError("Fewer than four complete held-out calendar days")
    days = []
    for index in np.linspace(0, len(complete) - 1, 4, dtype=int):
        start = int(complete[index] * 1440)
        selected = (times >= start) & (times < start + 1440)
        week = (start - test_start) // (7 * 1440)
        day = datetime.fromtimestamp(start * 60, timezone.utc).date().isoformat()
        days.append({"week": week, "date": day, "times": times[selected].tolist(), "traffic": traffic[selected].tolist()})
    output.write_text(json.dumps({"links": links, "routes": routes, "pairs": pairs, "scale": scale, "days": days},
                                 separators=(",", ":")), encoding="utf-8")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
