"""Solve the two-demand min–max fixed path split on the supplied path set."""

import json
import sys

import numpy as np
from scipy.optimize import linprog
from scipy.sparse import coo_matrix


def solve(problem):
    nodes = problem["nodes"]
    groups = problem["groups"]
    path_count = sum(len(group["paths"]) for group in groups)
    load_rows, load_cols, load_values = [], [], []
    split_rows, nominal_work = [], []
    for index, group in enumerate(groups):
        for path in group["paths"]:
            column = len(split_rows)
            split_rows.append(index)
            nominal_work.append(group["weights"][0] * len(path))
            for state, weight in enumerate(group["weights"]):
                for node in path:
                    load_rows.append(state * nodes + node)
                    load_cols.append(column)
                    load_values.append(weight)

    # The final variable upper-bounds every node's load in both demand states.
    load_rows.extend(range(2 * nodes))
    load_cols.extend([path_count] * (2 * nodes))
    load_values.extend([-1.0] * (2 * nodes))
    load = coo_matrix((load_values, (load_rows, load_cols)), shape=(2 * nodes, path_count + 1)).tocsc()
    split = coo_matrix((np.ones(path_count), (split_rows, np.arange(path_count))),
                       shape=(len(groups), path_count + 1)).tocsc()
    objective = np.zeros(path_count + 1)
    objective[-1] = 1.0
    result = linprog(objective, A_ub=load, b_ub=np.zeros(2 * nodes),
                     A_eq=split, b_eq=np.ones(len(groups)), method="highs")
    if not result.success:
        raise RuntimeError(result.message)

    # Break peak-load ties using expected forwarding work before the drift.
    refined = linprog([*nominal_work, 0.0], A_ub=load, b_ub=np.zeros(2 * nodes),
                      A_eq=split, b_eq=np.ones(len(groups)),
                      bounds=[(0, None)] * path_count + [(0, result.fun + 1e-9)], method="highs")
    if not refined.success:
        raise RuntimeError(refined.message)
    return {"peak": result.fun, "fractions": refined.x[:-1].tolist()}


if __name__ == "__main__":
    json.dump(solve(json.load(sys.stdin)), sys.stdout)
