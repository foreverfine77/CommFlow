const tolerance = 1e-9;

export function choiceAfterRefresh(scores, actual, best, runnerUp, refreshed) {
  const unchangedBest = refreshed === best ? runnerUp : best;
  if (unchangedBest === -1) return refreshed;
  const newScore = actual[refreshed];
  const unchangedScore = scores[unchangedBest];
  // A tie goes to the candidate encountered first by the live routing loop.
  return newScore < unchangedScore || (newScore === unchangedScore && refreshed < unchangedBest)
    ? refreshed : unchangedBest;
}

export class RoutingDiagnostics {
  constructor(graph, { replacements = false } = {}) {
    this.replacements = replacements;
    this.size = graph.size;
    this.bridgeNodes = graph.nodes.filter(node => graph.bridge[node] > 0);
    this.bridgeByCommunity = [0, 0];
    for (const node of this.bridgeNodes) this.bridgeByCommunity[Math.floor(node / this.size)]++;
    this.nodeStats = graph.nodes.map(node => ({ node, opportunities: 0, switched: 0, improved: 0,
      fullyCorrected: 0, worsened: 0, gain: 0 }));
    this.ids = new Uint16Array(graph.n);
    this.cachedScore = new Float64Array(graph.n);
    this.actualScore = new Float64Array(graph.n);
    this.candidateCount = 0;
    this.best = -1;
    this.runnerUp = -1;
    this.steps = 0;
    this.forwarding = 0;
    this.wrongDecisions = 0;
    this.repairableDecisions = 0;
    this.fullyRepairableDecisions = 0;
    this.bridgeBusy = 0;
    this.bridgeSlots = 0;
    this.bridgeSlotsUsed = 0;
    this.bridgeCommunitySaturated = 0;
    this.crossingHops = 0;
  }

  recordStep(queued, service) {
    this.steps++;
    let leftBusy = 0;
    let rightBusy = 0;
    let leftSaturated = true;
    let rightSaturated = true;
    for (const node of this.bridgeNodes) {
      const slots = service ? service[node] : 1;
      const used = Math.min(slots, queued[node]);
      this.bridgeSlots += slots;
      this.bridgeSlotsUsed += used;
      if (node < this.size) {
        leftBusy += Number(used > 0);
        leftSaturated &&= used === slots;
      } else {
        rightBusy += Number(used > 0);
        rightSaturated &&= used === slots;
      }
    }
    this.bridgeBusy += leftBusy + rightBusy;
    this.bridgeCommunitySaturated += Number(leftSaturated && this.bridgeByCommunity[0] > 0) +
      Number(rightSaturated && this.bridgeByCommunity[1] > 0);
  }

  recordCandidate(node, score, actual) {
    const index = this.candidateCount++;
    this.ids[index] = node;
    this.cachedScore[index] = score;
    this.actualScore[index] = actual;
    if (this.best === -1 || score < this.cachedScore[this.best]) {
      this.runnerUp = this.best;
      this.best = index;
    } else if (this.runnerUp === -1 || score < this.cachedScore[this.runnerUp]) {
      this.runnerUp = index;
    }
  }

  recordForwarding(from, chosen, chosenActual, actualBest) {
    this.forwarding++;
    if ((from < this.size) !== (chosen < this.size)) this.crossingHops++;
    if (chosenActual - actualBest > tolerance) this.wrongDecisions++;
    if (!this.replacements) return;
    if (this.ids[this.best] !== chosen) throw new Error('Diagnostic candidate order differs from live routing');
    let repaired = false;
    let fullyRepaired = false;
    for (let i = 0; i < this.candidateCount; i++) {
      if (this.cachedScore[i] === this.actualScore[i]) continue;
      const stats = this.nodeStats[this.ids[i]];
      stats.opportunities++;
      const newChoice = choiceAfterRefresh(this.cachedScore, this.actualScore, this.best, this.runnerUp, i);
      if (newChoice === this.best) continue;
      stats.switched++;
      const gain = chosenActual - this.actualScore[newChoice];
      stats.gain += gain;
      if (gain > tolerance) {
        stats.improved++;
        repaired = true;
        if (this.actualScore[newChoice] - actualBest <= tolerance) {
          stats.fullyCorrected++;
          fullyRepaired = true;
        }
      } else if (gain < -tolerance) {
        stats.worsened++;
      }
    }
    this.repairableDecisions += Number(repaired);
    this.fullyRepairableDecisions += Number(fullyRepaired);
    this.candidateCount = 0;
    this.best = -1;
    this.runnerUp = -1;
  }

  summary() {
    return { forwarding: this.forwarding, wrongDecisions: this.wrongDecisions,
      repairableDecisions: this.repairableDecisions, fullyRepairableDecisions: this.fullyRepairableDecisions,
      bridgeBusyShare: this.bridgeBusy / (this.steps * this.bridgeNodes.length),
      bridgeSlotUtilization: this.bridgeSlotsUsed / this.bridgeSlots,
      bridgeCommunitySaturatedShare: this.bridgeCommunitySaturated / (2 * this.steps),
      crossingHopsPerStep: this.crossingHops / this.steps };
  }
}
