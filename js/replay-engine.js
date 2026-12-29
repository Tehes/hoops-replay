/* The replay north star and project concept are defined in PROJECT.md. */

import { animateShot, flyBall, getDriveStart, getShotEntry, getShotStyle, landPlayers } from "./replay-shots.js";
import { movePlayers } from "./replay-motion.js";
import { planOffensiveAction } from "./replay-offense.js";
import { getPassCost, planInboundReception, planPassConnection } from "./replay-passing.js";
import { getLeague } from "./replay-leagues.js";
import { canPassToBackcourt, getThrowInPoint } from "./replay-inbounds.js";
import { getInteriorScore, getMatchupCost, getPlayerRole } from "./replay-profiles.js";
import { getLaneWaitingPoint, getSceneBonus, getSceneGameState, isDefensiveLaneCountActive, isInOffensiveLane, planGameStates, planTeamFouls, scheduleGameStates } from "./replay-rules.js";

const POSITION_ORDER = {
	PG: 0,
	G: 0.5,
	SG: 1,
	"G-F": 1.5,
	"F-G": 1.5,
	SF: 2,
	F: 2.5,
	PF: 3,
	"F-C": 3.5,
	"C-F": 3.5,
	C: 4,
};
const FALLBACK_SPACING = [[62, 25], [70, 10], [73, 40], [79, 17], [83, 31]];

export function clockSeconds(clock) {
	const match = clock.match(/^PT(?:(\d+)M)?([\d.]+)S$/);
	return Number(match[1] || 0) * 60 + Number(match[2]);
}

function otherTeam(data, teamId) {
	return data.teams.find((team) => team.id !== teamId).id;
}

export function attackDirection(data, teamId, period) {
	const homeId = data.teams.find((team) => team.home).id;
	const evidence = data.actions.find((action) => action.isFieldGoal && ["left", "right"].includes(action.side));
	// The feed's basket side is independent of home/away; both teams switch at halftime.
	const homeFirstHalfDirection = evidence
		? (evidence.side === "right" ? 1 : -1) * (evidence.teamId === homeId ? 1 : -1) *
			(evidence.period <= 2 ? 1 : -1)
		: 1;
	return homeFirstHalfDirection * ((teamId === homeId) === (period <= 2) ? 1 : -1);
}

function buildScenes(actions) {
	const scenes = [];
	const consumed = new Set();
	const ordered = actions.slice().sort((a, b) => a.orderNumber - b.orderNumber);
	ordered.forEach((action, index) => {
		if (consumed.has(index)) {
			return;
		}
		const scene = { kind: action.actionType, action, related: [], participants: [] };
		if (scene.kind === "freethrow" && action.descriptor === "flagrant") {
			scene.flagrantFreeThrow = true;
		}
		if (scene.kind === "substitution") {
			for (let i = index; i < ordered.length; i++) {
				const next = ordered[i];
				if (
					next.actionType !== "substitution" || next.period !== action.period || next.clock !== action.clock
				) {
					break;
				}
				scene.related.push(next);
				consumed.add(i);
			}
		} else {
			for (let i = index + 1; i < ordered.length; i++) {
				const next = ordered[i];
				if (next.period !== action.period || next.clock !== action.clock) {
					break;
				}
				const linkedBlock = next.actionType === "block" && next.personId === action.blockPersonId;
				const linkedSteal = next.actionType === "steal" && next.personId === action.stealPersonId;
				const linkedTurnover = scene.kind === "foul" && action.subType === "offensive" &&
					next.actionType === "turnover" && next.personId === action.personId;
				if (linkedBlock || linkedSteal || linkedTurnover) {
					scene.related.push(next);
					consumed.add(i);
				}
			}
		}
		scene.participants = [
			...new Set([
				action.personId,
				action.assistPersonId,
				action.blockPersonId,
				action.stealPersonId,
				action.foulDrawnPersonId,
				action.jumpBallWonPersonId,
				action.jumpBallLostPersonId,
				action.jumpBallRecoverdPersonId,
				...scene.related.map((item) => item.personId),
			].filter(Boolean)),
		];
		scenes.push(scene);
	});
	return scenes;
}

function orderSameClockSubstitutions(scenes, data) {
	const active = new Set(data.teams.flatMap((team) => team.players.filter((player) => player.starter)
		.map((player) => player.id)));
	for (let start = 0; start < scenes.length;) {
		let end = start + 1;
		while (end < scenes.length && scenes[end].action.period === scenes[start].action.period &&
			scenes[end].action.clock === scenes[start].action.clock) {
			end++;
		}
		const group = scenes.slice(start, end);
		const dependencies = group.map(() => new Set());
		let previousEvent = null;
		let previousSubstitution = null;
		for (const [index, scene] of group.entries()) {
			if (scene.kind !== "substitution") {
				if (previousEvent !== null) {
					dependencies[index].add(previousEvent);
				}
				previousEvent = index;
				continue;
			}
			if (previousSubstitution !== null) {
				dependencies[index].add(previousSubstitution);
			}
			previousSubstitution = index;
			const before = new Set(active);
			for (const action of scene.related) {
				if (action.subType === "out") {
					active.delete(action.personId);
				} else if (action.subType === "in") {
					active.add(action.personId);
				}
			}
			for (const [eventIndex, event] of group.entries()) {
				if (event.kind === "substitution") {
					continue;
				}
				if (event.participants.some((id) => before.has(id) && !active.has(id))) {
					dependencies[index].add(eventIndex);
				}
				if (event.participants.some((id) => !before.has(id) && active.has(id))) {
					dependencies[eventIndex].add(index);
				}
			}
		}
		const emitted = new Set();
		const ordered = [];
		while (ordered.length < group.length) {
			const index = group.findIndex((_, i) => !emitted.has(i) &&
				[...dependencies[i]].every((dependency) => emitted.has(dependency)));
			if (index === -1) {
				break;
			}
			emitted.add(index);
			ordered.push(group[index]);
		}
		// Conflicting evidence must not manufacture a lineup or reorder recorded live events.
		if (ordered.length === group.length) {
			scenes.splice(start, group.length, ...ordered);
		}
		start = end;
	}
}

function resolveSubstitutionOut(scenes, index, lineup, outs, ins, action) {
	if (lineup.includes(action.personId)) {
		return action.personId;
	}
	const candidates = [];
	for (const id of lineup) {
		if ([...outs, ...ins].some((change) => change.personId === id)) {
			continue;
		}
		// A later entry proves this player was on the bench, provided no earlier court event requires them.
		for (let i = index + 1; i < scenes.length; i++) {
			const next = scenes[i];
			if (next.action.period !== scenes[index].action.period) {
				break;
			}
			if (next.kind === "substitution") {
				const change = next.related.find((change) => change.personId === id);
				if (change) {
					if (change.subType === "in") {
						candidates.push({ id, evidenceActionNumber: change.actionNumber });
					}
					break;
				}
			} else if (next.participants.includes(id) &&
				!(next.kind === "foul" && next.action.subType === "technical")) {
				break;
			}
		}
	}
	if (candidates.length !== 1) {
		throw new Error(`Invalid substitution ${action.actionNumber}: outgoing player ${action.personId} is not active; no unique replacement.`);
	}
	const correction = {
		actionNumber: action.actionNumber,
		sourcePersonId: action.personId,
		personId: candidates[0].id,
		evidenceActionNumber: candidates[0].evidenceActionNumber,
		reason: "inactive-out-next-entry",
	};
	const scene = scenes[index];
	scene.substitutionCorrections ??= [];
	scene.substitutionCorrections.push(correction);
	return correction.personId;
}

function linkAndOneFouls(scenes) {
	scenes.forEach((scene, index) => {
		const action = scene.action;
		if (scene.kind !== "foul" || action.descriptor !== "shooting" ||
			action.qualifiers?.some((value) => ["2freethrow", "3freethrow"].includes(value))) {
			return;
		}
		for (let i = index - 1; i >= 0; i--) {
			const previous = scenes[i];
			if (previous.action.period !== action.period || previous.action.clock !== action.clock) {
				break;
			}
			if (["2pt", "3pt"].includes(previous.kind)) {
				if (previous.action.shotResult === "Made" && !previous.andOneFoul &&
					previous.action.personId === action.foulDrawnPersonId && previous.action.teamId !== action.teamId) {
					previous.andOneFoul = action;
					previous.participants = [...new Set([...previous.participants, ...scene.participants])];
					scene.andOneShotIndex = i;
				}
				break;
			}
			if (["foul", "freethrow", "rebound", "turnover", "steal", "heave", "violation", "jumpball", "period"]
				.includes(previous.kind)) {
				break;
			}
		}
	});
}

function linkRebounds(scenes) {
	const shotIndices = new Map(scenes.map((scene, index) => [scene.action.actionNumber, index]));
	scenes.forEach((scene, index) => {
		if (scene.kind !== "rebound") {
			return;
		}
		const shotIndex = scene.action.shotActionNumber === undefined || scene.action.shotActionNumber === null
			? index - 1
			: shotIndices.get(scene.action.shotActionNumber);
		const shot = scenes[shotIndex];
		if (
			!shot || shotIndex >= index || shot.action.period !== scene.action.period ||
			!["2pt", "3pt", "heave", "freethrow"].includes(shot.kind) ||
			shot.action.shotResult === "Made" || (shot.action.shotResult !== "Missed" && shot.kind !== "heave") ||
			shot.reboundSceneIndex !== undefined
		) {
			return;
		}
		let liveFreeThrow = true;
		if (shot.kind === "freethrow") {
			liveFreeThrow = shot.rules.freeThrow.live;
		}
		const between = scenes.slice(shotIndex + 1, index);
		if (between.some((item) => ["2pt", "3pt", "heave", "freethrow", "rebound", "period"].includes(item.kind))) {
			return;
		}
		scene.reboundShotIndex = shotIndex;
		shot.reboundSceneIndex = index;
		// Only standalone block annotations may extend the live rebound choreography.
		scene.reboundContinuous = liveFreeThrow && between.every((item) => item.kind === "block");
		shot.reboundContinuous = scene.reboundContinuous;
	});
}

function linkLooseBallFouls(scenes, data) {
	for (let index = 0; index < scenes.length - 1; index++) {
		const scene = scenes[index];
		const foul = scenes[index + 1];
		const action = scene.action;
		if (scene.kind !== "turnover" || action.stealPersonId ||
			!["bad pass", "lost ball"].includes(action.subType) || foul.kind !== "foul" ||
			foul.action.descriptor !== "loose ball" || foul.action.period !== action.period ||
			foul.action.clock !== action.clock) {
			continue;
		}
		const foulingTeam = data.teams.find((team) => team.id === foul.action.teamId);
		const opponent = data.teams.find((team) => team.id !== foul.action.teamId);
		if (foulingTeam.players.some((player) => player.id === foul.action.personId) &&
			opponent.players.some((player) => player.id === foul.action.foulDrawnPersonId)) {
			scene.looseBallFoulIndex = index + 1;
			foul.looseBallTurnoverIndex = index;
		}
	}
}

function planReboundPressure(scenes, data) {
	for (const [index, rebound] of scenes.entries()) {
		const foul = scenes[index + 1];
		const shot = scenes[rebound.reboundShotIndex];
		if (rebound.kind !== "rebound" || rebound.action.subType !== "defensive" || !rebound.reboundContinuous ||
			!rebound.action.personId || rebound.action.qualifiers?.includes("deadball") ||
			!["2pt", "3pt"].includes(shot?.kind) || foul?.kind !== "foul" ||
			foul.action.subType !== "personal" || foul.action.descriptor ||
			foul.action.period !== rebound.action.period || foul.clockTo > rebound.clockTo || foul.liveSeconds > 3 ||
			foul.action.foulDrawnPersonId !== rebound.action.personId ||
			foul.action.teamId === rebound.action.teamId || foul.rules.buildupRestart ||
			!data.teams.find((team) => team.id === foul.action.teamId).players
				.some((player) => player.id === foul.action.personId)) {
			continue;
		}
		const plan = { defenderId: foul.action.personId, rebounderId: rebound.action.personId,
			reboundActionNumber: rebound.action.actionNumber, foulActionNumber: foul.action.actionNumber,
			source: "inferred-rebound-pressure" };
		shot.reboundPressure = plan;
		rebound.reboundPressure = plan;
		foul.reboundPressure = plan;
	}
}

function planShotClockPressure(scenes) {
	scenes.forEach((scene, index) => {
		if (scene.kind !== "turnover" || scene.action.subType !== "shot clock") {
			return;
		}
		scene.shotClockPressure = true;
		const teamId = scene.action.teamId;
		for (let i = index - 1; i >= 0; i--) {
			const previous = scenes[i];
			if (
				previous.action.period !== scene.action.period ||
				["period", "game", "jumpball", "turnover", "steal", "foul", "freethrow", "violation"]
					.includes(previous.kind)
			) {
				break;
			}
			if (previous.kind === "rebound") {
				if (previous.action.teamId !== teamId || previous.action.subType !== "offensive") {
					break;
				}
			} else if (["2pt", "3pt", "heave"].includes(previous.kind)) {
				if (previous.action.teamId !== teamId || previous.action.shotResult === "Made") {
					break;
				}
				// A late miss may precede the violation; retain it instead of inventing a fresh clock.
				previous.shotClockPressure = true;
			}
		}
	});
}

// Future contacts constrain the formation before the corresponding action happens.
function planMatchups(scenes, index, offense, state, data) {
	const attack = state.lineups[offense];
	const defense = state.lineups[otherTeam(data, offense)];
	const assignments = {};
	const assigned = new Set();
	const contacts = [];
	let rebounderId = null;
	for (let i = index; i < scenes.length; i++) {
		const scene = scenes[i];
		const action = scene.action;
		const next = scenes[i + 1];
		// A same-clock loose-ball foul belongs to the turnover contest, before possession changes.
		const turnoverFoul = scene.kind === "turnover" && next?.kind === "foul" &&
			next.action.descriptor === "loose ball" && next.action.period === action.period &&
			next.action.clock === action.clock ? next.action : null;
		const foul = scene.kind === "foul" ? action : scene.andOneFoul ?? turnoverFoul;
		if (scene.kind === "rebound" && action.teamId !== offense) {
			rebounderId = defense.includes(action.personId) ? action.personId : null;
		}
		if (
			(scene.kind === "rebound" && action.teamId !== offense) ||
			(scene.kind === "period" && action.subType === "end") ||
			(scene.rules.offense ?? offense) !== offense
		) {
			break;
		}
		let attacker;
		let defender;
		if (action.blockPersonId) {
			attacker = action.personId;
			defender = action.blockPersonId;
		} else if (foul) {
			const attackingFouler = foul.subType === "offensive" || (turnoverFoul && attack.includes(foul.personId));
			attacker = attackingFouler ? foul.personId : foul.foulDrawnPersonId;
			defender = attackingFouler ? foul.foulDrawnPersonId : foul.personId;
		} else if (action.stealPersonId) {
			attacker = action.personId;
			defender = action.stealPersonId;
		}
		if (
			attack.includes(attacker) && defense.includes(defender) && !assignments[defender] && !assigned.has(attacker)
		) {
			assignments[defender] = attacker;
			assigned.add(attacker);
			contacts.push({ defender, attacker, actionNumber: foul?.actionNumber ?? action.actionNumber });
		}
		if (scene.kind === "turnover" || (["2pt", "3pt"].includes(scene.kind) && action.shotResult === "Made")) {
			break;
		}
	}
	let reboundMatchup = null;
	if (rebounderId) {
		const constrained = assignments[rebounderId] !== undefined;
		if (!constrained) {
			const available = attack.filter((id) => !assigned.has(id));
			const direction = attackDirection(data, offense, scenes[index].action.period);
			const points = attack.map((id, slot) =>
				state.formation?.offense === offense && state.formation.period === scenes[index].action.period
					? state.formation.slots[slot]
					: [direction === 1 ? state.positions[id].x : 94 - state.positions[id].x, state.positions[id].y]
			);
			const nearest = available.reduce((best, id) => {
				const point = points[attack.indexOf(id)];
				const other = points[attack.indexOf(best)];
				return Math.hypot(point[0] - 88.75, point[1] - 25) <
						Math.hypot(other[0] - 88.75, other[1] - 25)
					? id
					: best;
			});
			assignments[rebounderId] = nearest;
			assigned.add(nearest);
		}
		reboundMatchup = { defender: rebounderId, attacker: assignments[rebounderId], constrained };
	}
	// Compare the remaining pairings together; a greedy choice can leave a guard on the largest post.
	const remaining = defense.filter((id) => !assignments[id]);
	let bestCost = Infinity;
	let best = {};
	const search = (slot, available, pairs, cost) => {
		if (slot === remaining.length) {
			if (cost < bestCost) {
				bestCost = cost;
				best = { ...pairs };
			}
			return;
		}
		const defender = remaining[slot];
		for (const attacker of available) {
			const profileCost = getMatchupCost(
				state.players.find((player) => player.id === defender),
				state.players.find((player) => player.id === attacker),
			);
			const continuity = state.matchups?.[defender] === attacker ? -0.15 : 0;
			search(slot + 1, available.filter((id) => id !== attacker), { ...pairs, [defender]: attacker }, cost + profileCost + continuity);
		}
	};
	search(0, attack.filter((id) => !assigned.has(id)), {}, 0);
	Object.assign(assignments, best);
	return { assignments, contacts, reboundMatchup };
}

// Search open court space while retaining the previous side and a short route there.
function findOpenSpace(origin, occupied, lane = null, interior = false, guard = false, backcourt = false) {
	const score = ([x, y]) => {
		if (!backcourt && isInOffensiveLane({ x, y }, 1)) {
			return Infinity;
		}
		if (interior && (interior === "high"
			? x < 70 || x > 74 || y < 15 || y > 35
			: Math.hypot(x - 88.75, y - 25) > 12)) {
			return Infinity;
		}
		let cost = Math.hypot(x - origin[0], y - origin[1]) ** 2 * 0.045;
		for (const [otherX, otherY] of occupied) {
			cost += Math.max(0, 13 - Math.hypot(x - otherX, y - otherY)) ** 2 * 4;
		}
		if (lane) {
			const [[fromX, fromY], [toX, toY]] = lane;
			const dx = toX - fromX;
			const dy = toY - fromY;
			const fraction = Math.max(0, Math.min(1, ((x - fromX) * dx + (y - fromY) * dy) / (dx * dx + dy * dy || 1)));
			cost += Math.max(0, 7 - Math.hypot(x - fromX - dx * fraction, y - fromY - dy * fraction)) ** 2 * 3;
		}
		return cost;
	};
	let best = origin.slice();
	const radius = Math.hypot(best[0] - 88.75, best[1] - 25);
	let bestScore = guard && radius < 22 ? Infinity : score(best);
	for (let x = backcourt ? 8 : 58; x <= (backcourt ? 43 : 88); x += 5) {
		for (let y = 5; y <= 45; y += 5) {
			if (guard && Math.hypot(x - 88.75, y - 25) < 22) {
				continue;
			}
			const candidate = [x, y];
			const cost = score(candidate);
			if (cost < bestScore) {
				best = candidate;
				bestScore = cost;
			}
		}
	}
	return best;
}

function planContinuation(replay, scene, lineup, direction) {
	const rebound = scene.reboundContinuous ? replay.scenes[scene.reboundSceneIndex] : null;
	if (
		!["2pt", "3pt"].includes(scene.kind) || !rebound?.action.personId ||
		rebound.action.teamId !== scene.action.teamId || rebound.action.subType !== "offensive"
	) {
		return null;
	}
	let nextIndex = scene.reboundSceneIndex + 1;
	while (replay.scenes[nextIndex]?.kind === "block") {
		nextIndex++;
	}
	const next = replay.scenes[nextIndex];
	if (
		!next || !["2pt", "3pt"].includes(next.kind) || next.action.teamId !== scene.action.teamId ||
		next.action.period !== scene.action.period || !lineup.includes(next.action.personId) ||
		[lineup[0], scene.action.personId, scene.action.assistPersonId, rebound.action.personId]
			.includes(next.action.personId)
	) {
		return null;
	}
	const style = getShotStyle(scene.action);
	const nextStyle = getShotStyle(next.action);
	if (style.tip || style.putback || nextStyle.tip || nextStyle.putback) {
		return null;
	}
	const hoop = { x: direction === 1 ? 88.75 : 5.25, y: 25 };
	const shot = { x: next.action.x * 0.94, y: next.action.y * 0.5 };
	const entry = getShotEntry({ action: next.action, shotStyle: nextStyle }, shot, hoop, direction);
	const target = getLaneWaitingPoint(entry, direction);
	if ((target.x - 47) * direction < 7 || (scene.action.x * 0.94 - 47) * direction < 0) {
		return null;
	}
	return { playerId: next.action.personId, actionNumber: next.action.actionNumber, entry, target };
}

function planFormation(replay, index, offense, direction, lineup, state) {
	let evidence = null;
	let evidenceIndex = -1;
	let foulIndex = -1;
	// The current lineup can only anchor finishes before its next substitution.
	for (let i = index; i < replay.scenes.length; i++) {
		const candidate = replay.scenes[i];
		if (
			candidate.action.period !== replay.scenes[index].action.period ||
			(candidate.kind === "substitution" && candidate.related.some((action) => action.teamId === offense)) ||
			(candidate.kind === "rebound" && candidate.action.teamId !== offense) ||
			(["2pt", "3pt", "heave", "turnover", "freethrow"].includes(candidate.kind) &&
				candidate.action.teamId !== offense)
		) {
			break;
		}
		if (
			candidate.kind === "foul" && candidate.action.descriptor === "shooting" &&
			lineup.includes(candidate.action.foulDrawnPersonId)
		) {
			foulIndex = i;
			break;
		}
		if (["2pt", "3pt", "heave"].includes(candidate.kind)) {
			evidence = candidate.action;
			evidenceIndex = i;
			break;
		}
		if (candidate.kind === "turnover") {
			break;
		}
	}
	const carried = lineup.map((id) => {
		const position = state.positions[id];
		return [direction === 1 ? position.x : 94 - position.x, position.y];
	});
	const center = carried.reduce((sum, [x]) => sum + x, 0) / carried.length;
	const advance = Math.max(0, 71 - center);
	const slots = state.formation
		? carried.map(([x, y]) => [Math.max(55, Math.min(89, x + advance)), Math.max(4, Math.min(46, y))])
		: FALLBACK_SPACING.map((point) => point.slice());
	const origins = slots.map((point) => point.slice());
	const foul = replay.scenes[foulIndex]?.action;
	const shooterId = evidence?.personId ?? foul?.foulDrawnPersonId ?? null;
	const shooterSlot = lineup.indexOf(shooterId);
	if (shooterId && shooterSlot < 0) {
		throw new Error(`Recorded shooter ${shooterId} is not active for formation at action ${replay.scenes[index].action.actionNumber}.`);
	}
	const foulPlan = foul
		? planShootingFoul(
			replay.scenes,
			foulIndex,
			{
				x: direction === 1 ? slots[shooterSlot][0] : 94 - slots[shooterSlot][0],
				y: slots[shooterSlot][1],
			},
			{ x: direction === 1 ? 88.75 : 5.25, y: 25 },
			direction,
			replay.league.threePointRadius,
		)
		: null;
	const assistSlot = evidence ? lineup.indexOf(evidence.assistPersonId) : -1;
	const style = evidence ? getShotStyle(evidence) : foulPlan ? { driving: foulPlan.freeThrows === 2 } : null;
	const shot = evidence
		? evidence.actionType === "heave"
			? { x: Math.max(1, Math.min(93, 88.75 - (evidence.shotDistance || 45))), y: 25 }
			: { x: direction === 1 ? evidence.x * 0.94 : 94 - evidence.x * 0.94, y: evidence.y * 0.5 }
		: foulPlan
		? { x: direction === 1 ? foulPlan.point.x : 94 - foulPlan.point.x, y: foulPlan.point.y }
		: null;
	const backcourt = Boolean(shot && shot.x < 47);
	const continuation = evidence ? planContinuation(replay, replay.scenes[evidenceIndex], lineup, direction) : null;
	const continuationSlot = continuation ? lineup.indexOf(continuation.playerId) : -1;
	const teammates = lineup.map((id) => state.players.find((player) => player.id === id));
	const fiveOut = teammates.every((player) => getPlayerRole(player).perimeter >= 0.6);
	let interiorSlot = -1;
	// Plan only the space needed by the recorded finish; no template implies a real set play.
	if (shot && !backcourt) {
		const side = Math.sign(shot.y - 25) || 1;
		if (shooterSlot >= 0) {
			const approach = style.running
				? 12
				: style.driving || style.cutting || style.pullup || style.alleyOop
				? 7
				: style.family === "layup" || style.family === "dunk"
				? 4
				: 0;
			slots[shooterSlot] = [Math.max(54, Math.min(89, shot.x - approach)), Math.max(4, Math.min(46, shot.y))];
			if (evidence) {
				const drive = getDriveStart({
					action: evidence,
					shotStyle: style,
					shooterPosition: state.players.find((player) => player.id === shooterId).position,
					shooterRole: getPlayerRole(state.players.find((player) => player.id === shooterId)),
					threePointRadius: replay.league.threePointRadius,
				}, { x: direction === 1 ? shot.x : 94 - shot.x, y: shot.y },
				{ x: direction === 1 ? 88.75 : 5.25, y: 25 }, direction);
				if (drive) {
					slots[shooterSlot] = [direction === 1 ? drive.x : 94 - drive.x, drive.y];
				}
			}
		}
		if (assistSlot >= 0 && assistSlot !== shooterSlot) {
			const [x, y] = origins[assistSlot];
			const dx = x - shot.x;
			const dy = y - shot.y;
			const distance = Math.hypot(dx, dy);
			const length = Math.max(11, Math.min(19, distance));
			slots[assistSlot] = [
				Math.max(56, Math.min(84, shot.x + (distance > 0.1 ? dx / distance : -1) * length)),
				Math.max(5, Math.min(45, shot.y + (distance > 0.1 ? dy / distance : -side * 0.5) * length)),
			];
			const player = state.players.find((player) => player.id === lineup[assistSlot]);
			if (getPlayerRole(player).perimeter >= 0.6 &&
				Math.hypot(slots[assistSlot][0] - 88.75, slots[assistSlot][1] - 25) < 22) {
				slots[assistSlot] = [66, Math.max(13, Math.min(37, y))];
			}
		}
		if (continuation) {
			const target = continuation.target;
			// Keep the next receiver on the useful side, with a short remaining route during this finish.
			slots[continuationSlot] = [
				Math.max(54, Math.min(89, (direction === 1 ? target.x : 94 - target.x) - 6)),
				Math.max(4, Math.min(46, target.y + (target.y < 25 ? 6 : -6))),
			];
		}
		const shotScene = replay.scenes[evidenceIndex];
		const rebound = shotScene?.reboundContinuous ? replay.scenes[shotScene.reboundSceneIndex] : null;
		const rebounderSlot = rebound?.action.teamId === offense ? lineup.indexOf(rebound.action.personId) : -1;
		const available = lineup.map((_, slot) => slot).filter((slot) =>
			slot !== shooterSlot && slot !== assistSlot && slot !== continuationSlot
		);
		const insideCandidates = available.filter((slot) => getInteriorScore(teammates[slot], teammates) > 0.25).sort((a, b) =>
			getInteriorScore(teammates[b], teammates) - getInteriorScore(teammates[a], teammates)
		);
		if (!fiveOut && insideCandidates.length) {
			interiorSlot = insideCandidates[0];
			if (insideCandidates.includes(rebounderSlot) &&
				getInteriorScore(teammates[rebounderSlot], teammates) >= getInteriorScore(teammates[interiorSlot], teammates) - 0.15) {
				interiorSlot = rebounderSlot;
			}
		}
		if (interiorSlot >= 0 && Math.hypot(slots[interiorSlot][0] - 88.75, slots[interiorSlot][1] - 25) > 12) {
			slots[interiorSlot] = [81 + (slots[interiorSlot][0] - 81) * 0.2, 25 - side * 7];
		}
		if (style.driving || style.cutting || style.running || style.family === "layup" || style.alleyOop) {
			const entry = shooterSlot >= 0 ? slots[shooterSlot] : [shot.x - 7, shot.y];
			const dx = shot.x - entry[0];
			const dy = shot.y - entry[1];
			const length = Math.hypot(dx, dy) || 1;
			for (const slot of available) {
				const [x, y] = slots[slot];
				const fraction = Math.max(0, Math.min(1, ((x - entry[0]) * dx + (y - entry[1]) * dy) / length ** 2));
				const nearest = [entry[0] + dx * fraction, entry[1] + dy * fraction];
				if (Math.hypot(x - nearest[0], y - nearest[1]) < 5) {
					slots[slot] = [x, Math.max(4, Math.min(46, nearest[1] + (y < nearest[1] ? -6 : 6)))];
				}
			}
		}
	}
	if (!shot && !backcourt && !fiveOut) {
		const candidates = teammates.map((player, slot) => ({ slot, score: getInteriorScore(player, teammates) }))
			.filter(({ slot, score }) => slot !== 0 && score > 0.25).sort((a, b) => b.score - a.score);
		if (candidates.length) {
			interiorSlot = candidates[0].slot;
			if (Math.hypot(slots[interiorSlot][0] - 88.75, slots[interiorSlot][1] - 25) > 12) {
				slots[interiorSlot] = [82, slots[interiorSlot][1] < 25 ? 18 : 32];
			}
		}
	}
	const interiorSlots = interiorSlot >= 0 ? [interiorSlot] : [];
	let highPostSlot = -1;
	// WABC Level 2, Team 2.1.2: use two post roles only when the lineup and free receiving space support them.
	if (interiorSlot >= 0 && !backcourt) {
		const candidates = teammates.map((player, slot) => ({ slot, score: getInteriorScore(player, teammates) }))
			.filter(({ slot, score }) => slot !== 0 && slot !== interiorSlot &&
				![shooterSlot, assistSlot, continuationSlot].includes(slot) && score > 0.45 &&
				getPlayerRole(teammates[slot]).interior > 0.3)
			.sort((a, b) => b.score - a.score);
		const second = candidates[0];
		if (second) {
			const occupied = slots.filter((_, slot) => slot !== second.slot);
			if (shot) {
				occupied.push([shot.x, shot.y]);
			}
			const lane = shot && shooterSlot >= 0
				? [assistSlot >= 0 ? slots[assistSlot] : slots[shooterSlot], [shot.x, shot.y]] : null;
			const options = [
				{ point: [83, 15.5], level: "low" }, { point: [83, 34.5], level: "low" },
				{ point: [73.5, 18], level: "high" }, { point: [73.5, 32], level: "high" },
			].filter(({ point: [x, y] }) => {
				if (occupied.some(([otherX, otherY]) => Math.hypot(x - otherX, y - otherY) < 6)) {
					return false;
				}
				if (!lane) {
					return true;
				}
				const [[ax, ay], [bx, by]] = lane;
				const dx = bx - ax;
				const dy = by - ay;
				const fraction = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
				return Math.hypot(x - ax - dx * fraction, y - ay - dy * fraction) >= 5;
			}).map((option) => ({
				...option,
				cost: Math.hypot(option.point[0] - origins[second.slot][0], option.point[1] - origins[second.slot][1]) +
					(option.level === "high" ? -getPlayerRole(teammates[second.slot]).handling * 2 : 0),
			})).sort((a, b) => a.cost - b.cost);
			if (options.length) {
				slots[second.slot] = options[0].point;
				interiorSlots.push(second.slot);
				highPostSlot = options[0].level === "high" ? second.slot : -1;
			}
		}
	}
	if (backcourt) {
		// Keep outlets spread behind half court until the recorded long-range release.
		lineup.forEach((_, slot) => {
			slots[slot] = [Math.max(8, Math.min(41, shot.x + [0, 5, 9, -7, -12][slot])), [25, 8, 42, 13, 36][slot]];
		});
		if (shooterSlot >= 0) {
			slots[shooterSlot] = [Math.max(2, shot.x - (style.running ? 12 : style.pullup ? 7 : 0)), shot.y];
		}
		if (assistSlot >= 0 && assistSlot !== shooterSlot) {
			slots[assistSlot] = [Math.max(4, Math.min(40, shot.x - 9)), shot.y < 25 ? 34 : 16];
		}
	}
	if (!backcourt && shooterSlot !== 0 && assistSlot !== 0 && !interiorSlots.includes(0)) {
		slots[0] = [Math.min(67, slots[0][0]), Math.max(13, Math.min(37, slots[0][1]))];
	}
	const priority = [
		...new Set(
			[shooterSlot, assistSlot, continuationSlot, ...interiorSlots, 0, 1, 2, 3, 4].filter((slot) => slot >= 0),
		),
	];
	// Resolve local overlaps, giving the shooter and passer priority.
	for (let pass = 0; pass < 3; pass++) {
		for (let i = 1; i < priority.length; i++) {
			const slot = priority[i];
			for (let j = 0; j < i; j++) {
				const other = slots[priority[j]];
				const dx = slots[slot][0] - other[0];
				const dy = slots[slot][1] - other[1];
				const distance = Math.hypot(dx, dy);
				if (distance < 6) {
					const angle = distance > 0.1 ? Math.atan2(dy, dx) : slot % 2 ? Math.PI / 2 : -Math.PI / 2;
					slots[slot] = [
						Math.max(backcourt ? 2 : 54, Math.min(backcourt ? 45 : 89, other[0] + Math.cos(angle) * 6)),
						Math.max(4, Math.min(46, other[1] + Math.sin(angle) * 6)),
					];
				}
			}
		}
	}
	const lane = shot ? [assistSlot >= 0 ? slots[assistSlot] : slots[shooterSlot], [shot.x, shot.y]] : null;
	// Reserve actual participants first, then use the width and depth for the other three players.
	for (let pass = 0; pass < 2; pass++) {
		for (const slot of priority) {
			if (slot === shooterSlot || slot === assistSlot || slot === continuationSlot) {
				continue;
			}
			const occupied = slots.filter((_, other) => other !== slot);
			slots[slot] = findOpenSpace(
				slots[slot],
				occupied,
				lane,
				slot === highPostSlot ? "high" : interiorSlots.includes(slot),
				!backcourt && !interiorSlots.includes(slot) &&
					getPlayerRole(state.players.find((player) => player.id === lineup[slot])).perimeter >= 0.6,
				backcourt,
			);
		}
	}
	if (!backcourt) {
		for (const slot of priority) {
			const [x, y] = slots[slot];
			if (isInOffensiveLane({ x, y }, 1) && !(foulPlan && slot === shooterSlot)) {
				slots[slot] = findOpenSpace([x, y], slots.filter((_, other) => other !== slot), lane,
					slot === highPostSlot ? "high" : interiorSlots.includes(slot));
			}
		}
	}
	const formation = {
		id: replay.formations.length,
		offense,
		period: replay.scenes[index].action.period,
		kind: backcourt
			? "backcourt-spacing"
			: evidence
			? "event-spacing"
			: foul
			? "foul-spacing"
			: state.formation
			? "continuity"
			: "fallback",
		backcourt,
		spacing: backcourt ? "backcourt" : fiveOut ? "five-out" : interiorSlots.length === 2
			? "three-out-two-in" : interiorSlot >= 0 ? "four-out-one-in" : "open",
		postLayout: interiorSlots.length === 2 ? highPostSlot >= 0 ? "high-low" : "double-low"
			: interiorSlot >= 0 ? "low" : null,
		interiorSlots,
		interiorIds: interiorSlots.map((slot) => lineup[slot]),
		highPostSlot,
		roles: Object.fromEntries(teammates.map((player) => [player.id, {
			...getPlayerRole(player),
			interiorScore: getInteriorScore(player, teammates),
			heightCm: player.heightCm ?? null,
			weightKg: player.weightKg ?? null,
		}])),
		evidenceActionNumber: evidence?.actionNumber ?? null,
		shooterId,
		foulActionNumber: foul?.actionNumber ?? null,
		foulPlan,
		assistId: evidence?.assistPersonId ?? null,
		interiorId: interiorSlot >= 0 ? lineup[interiorSlot] : null,
		interiorSlot,
		continuation,
		origins,
		slots,
	};
	replay.formations.push(formation);
	return formation;
}

function placeFormation(state, offense, direction, matchups, data, destinations) {
	state.lineups[offense].forEach((id, slot) => {
		const [x, y] = destinations[slot];
		Object.assign(state.positions[id], { x: direction === 1 ? x : 94 - x, y });
	});
	state.lineups[otherTeam(data, offense)].forEach((id) => {
		const target = state.positions[matchups[id]];
		Object.assign(state.positions[id], {
			x: target.x + direction * 3.6,
			y: target.y + (25 - target.y) * 0.09,
		});
	});
}

function snapshot(state, time) {
	const owner = state.ball.owner && state.positions[state.ball.owner];
	return {
		time,
		players: state.players.map((player) => ({
			id: player.id,
			...state.positions[player.id],
			bench: state.breakPositions ? 1 : 0,
		})),
		ball: owner
			? {
				...state.ball,
				x: owner.x + 1,
				y: owner.y + 0.8,
				z: 0.5 + owner.jump * 1.4,
			}
			: { ...state.ball },
		score: state.score.slice(),
		possession: state.possession,
	};
}

function addMarker(replay, scene, time, kind, position, value = "", duration = null) {
	replay.markers.push({
		time: scene.start + time,
		end: scene.start + time + (duration ?? (kind === "made" || kind === "miss" ? 4.2 : 1.7)),
		kind,
		x: position.x,
		y: position.y,
		teamId: scene.action.teamId,
		value,
	});
}

function setScore(state, action) {
	state.score = [Number(action.scoreAway), Number(action.scoreHome)];
}

function releaseBall(state) {
	const owner = state.positions[state.ball.owner];
	if (owner) {
		state.ball = { x: owner.x + 1, y: owner.y + 0.8, z: 0, owner: null };
	} else {
		state.ball.owner = null;
	}
}

function planAttackContext(replay, index, offense, state) {
	const scene = replay.scenes[index];
	let origin = state.restart ? "inbound" : "continuity";
	let interrupted = Boolean(state.restart);
	let possessionSeconds = scene.liveSeconds;
	for (let i = index - 1; i >= 0; i--) {
		const previous = replay.scenes[i];
		if (previous.action.period !== scene.action.period ||
			["timeout", "period", "foul", "freethrow", "violation"].includes(previous.kind)) {
			interrupted = true;
			break;
		}
		if (previous.kind === "rebound") {
			origin = previous.action.teamId === offense && previous.action.subType === "offensive"
				? "second-chance" : "rebound-outlet";
			possessionSeconds = previous.clockTo - scene.clockTo;
			break;
		}
		if (previous.kind === "turnover" || previous.kind === "steal") {
			origin = previous.action.stealPersonId || previous.kind === "steal" ? "steal" : "inbound";
			possessionSeconds = previous.clockTo - scene.clockTo;
			break;
		}
		if (["2pt", "3pt", "heave", "jumpball"].includes(previous.kind)) {
			origin = previous.kind === "jumpball" ? "tip"
				: previous.action.shotResult === "Made" && previous.action.teamId !== offense ? "made-basket" : origin;
			possessionSeconds = previous.clockTo - scene.clockTo;
			break;
		}
	}
	const style = scene.shotStyle;
	const quick = scene.liveSeconds > 0 && scene.liveSeconds <= 8 && origin !== "second-chance" &&
		(!interrupted || style?.running || style?.family === "layup" || style?.family === "dunk");
	return { origin, interrupted, quick, liveSeconds: scene.liveSeconds, possessionSeconds };
}

// WABC Level 1, Team 2.3.1–2.3.3: keep the recovery, fill wide lanes and pass ahead when open.
function prepareTransition(state, scene, direction, record, data) {
	const context = scene.attackContext;
	const recorded = scene.action.qualifiers?.includes("fastbreak");
	const liveRecovery = !context.interrupted && ["steal", "rebound-outlet"].includes(context.origin);
	const inboundBreak = recorded && context.origin === "made-basket";
	if (!["2pt", "3pt"].includes(scene.kind) || scene.formation.backcourt ||
		scene.shotStyle.tip || scene.shotStyle.putback || !state.ball.owner ||
		context.possessionSeconds <= 0 || (!liveRecovery && !inboundBreak)) {
		return false;
	}
	const lineup = state.lineups[scene.attackTeam];
	const defenders = state.lineups[otherTeam(data, scene.attackTeam)];
	const carrier = state.ball.owner;
	const depth = (id) => direction === 1 ? state.positions[id].x : 94 - state.positions[id].x;
	const advanced = lineup.filter((id) => depth(id) >= depth(carrier) - 2);
	const advantage = advanced.some((id) => defenders.filter((defender) => depth(defender) > depth(id) + 3).length < 2);
	if (!recorded && !(context.possessionSeconds <= 8 && advantage &&
		(scene.shotStyle.running || scene.shotStyle.family === "layup" || scene.shotStyle.family === "dunk"))) {
		return false;
	}
	const origins = Object.fromEntries([...lineup, ...defenders].map((id) => [id, { ...state.positions[id] }]));
	const shooter = scene.action.personId;
	const receiver = scene.action.assistPersonId || shooter;
	const runners = lineup.filter((id) => id !== carrier && id !== shooter)
		.sort((a, b) => depth(b) - depth(a));
	const targets = {};
	const lanes = new Set();
	let trailers = 0;
	for (const id of runners) {
		const preferred = origins[id].y < 25 ? 8 : 42;
		const lane = lanes.has(preferred) ? 50 - preferred : preferred;
		const wide = lanes.size < 2;
		lanes.add(lane);
		const x = Math.max(depth(id), wide ? 74 : 60 - trailers * 9);
		targets[id] = { x: direction === 1 ? x : 94 - x, y: wide ? lane : trailers % 2 ? 34 : 16 };
		if (!wide) {
			trailers++;
		}
	}
	const rimCandidates = runners.filter((id) => id !== receiver);
	if (scene.shotStyle.family === "jump" && rimCandidates.length > 0) {
		const teammates = lineup.map((id) => state.players.find((player) => player.id === id));
		const rimRunner = rimCandidates.sort((a, b) =>
			getInteriorScore(state.players.find((player) => player.id === b), teammates) + depth(b) / 94 -
			getInteriorScore(state.players.find((player) => player.id === a), teammates) - depth(a) / 94)[0];
		targets[rimRunner] = { x: direction === 1 ? 83 : 11, y: scene.shotPoint.y < 25 ? 35 : 15 };
	}
	const plan = { source: recorded ? "recorded-fastbreak" : "inferred-transition", origin: context.origin,
		carrier, receiver, targets, startAt: scene.frames.at(-1).time, passes: [] };
	scene.transitionPlan = plan;
	scene.shotHelp = false;
	scene.waitingEntry = null;
	scene.driveStart = null;
	const entry = getShotEntry(scene, scene.shotPoint, scene.hoop, direction);
	scene.shotEntry = entry;
	targets[shooter] = { ...entry };
	if (carrier !== shooter) {
		const x = Math.max(depth(carrier), Math.min(72, (direction === 1 ? entry.x : 94 - entry.x) - 8));
		targets[carrier] = { x: direction === 1 ? x : 94 - x, y: 25 };
	}
	// Defenders recover toward the basket from their own positions, without a forced matchup reset.
	for (const id of defenders) {
		const x = Math.max(depth(id), 84);
		targets[id] = { x: direction === 1 ? x : 94 - x, y: 25 + (origins[id].y - 25) * 0.65 };
	}
	const duration = Math.max(0.5, Math.hypot(targets[carrier].x - origins[carrier].x,
		targets[carrier].y - origins[carrier].y) / 14,
		Math.hypot(entry.x - origins[shooter].x, entry.y - origins[shooter].y) / 16);
	plan.duration = duration;
	const move = (elapsed) => {
		for (const id of [...lineup, ...defenders]) {
			const from = origins[id];
			const to = targets[id];
			const distance = Math.hypot(to.x - from.x, to.y - from.y);
			const fraction = Math.min(1, elapsed / duration, elapsed * (lineup.includes(id) ? 16 : 14) / (distance || 1));
			Object.assign(state.positions[id], { x: from.x + (to.x - from.x) * fraction,
				y: from.y + (to.y - from.y) * fraction });
		}
	};
	let elapsed = 0;
	const advance = (until) => {
		while (elapsed < until - 1e-8) {
			const step = Math.min(0.1, until - elapsed);
			elapsed += step;
			move(elapsed);
			record(step);
		}
	};
	state.ball.dribble = true;
	advance(duration * 0.3);
	const receivingPoint = { ...state.positions[receiver] };
	const ahead = (receivingPoint.x - state.positions[carrier].x) * direction > 6;
	const open = Number.isFinite(getPassCost(state.positions[carrier], receivingPoint,
		defenders.map((id) => state.positions[id])));
	const pass = () => {
		const from = { ...state.positions[receiver] };
		const passDuration = Math.max(0.25,
			Math.hypot(from.x - state.positions[carrier].x, from.y - state.positions[carrier].y) / 45);
		const catchElapsed = Math.min(duration, elapsed + passDuration);
		move(catchElapsed);
		const point = { ...state.positions[receiver] };
		move(elapsed);
		const releaseAt = scene.frames.at(-1).time;
		state.ball.dribble = false;
		const startElapsed = elapsed;
		flyBall(state, record, { x: point.x + 1, y: point.y + 0.8, z: 0.5 }, 0.6, passDuration, 0, (fraction) => {
			move(startElapsed + passDuration * fraction);
		});
		elapsed += passDuration;
		state.ball.owner = receiver;
		state.ball.flight = false;
		record(0.01);
		plan.passes.push({ from: carrier, to: receiver, releaseAt, catchAt: scene.frames.at(-1).time });
	};
	if (carrier !== receiver && ahead && open) {
		plan.advance = "pass-ahead";
		pass();
		state.ball.dribble = true;
	} else {
		plan.advance = "dribble";
	}
	advance(duration);
	if (carrier !== receiver && !plan.passes.length) {
		pass();
	}
	plan.endAt = scene.frames.at(-1).time;
	state.possession = scene.attackTeam;
	state.restart = null;
	state.needsAdvance = false;
	return true;
}

function planReceivingEntry(state, scene, direction) {
	if (!scene.shotEntry || scene.liveSeconds < 14 || scene.immediateReboundFinish ||
		scene.formation.backcourt || scene.shotStyle.tip || scene.shotStyle.putback ||
		scene.formation.continuation?.playerId === scene.action.personId) {
		return;
	}
	const lineup = state.lineups[scene.attackTeam];
	const slot = lineup.indexOf(scene.action.personId);
	const [x, y] = scene.formation.origins[slot];
	const origin = { x: direction === 1 ? x : 94 - x, y };
	const entry = scene.waitingEntry ?? scene.shotEntry;
	const hoop = scene.hoop;
	const radius = Math.hypot(entry.x - hoop.x, entry.y - hoop.y);
	const angle = Math.atan2(entry.y - hoop.y, entry.x - hoop.x);
	const candidates = [entry, ...[-0.24, 0.24].map((turn) => ({
		x: hoop.x + Math.cos(angle + turn) * radius,
		y: hoop.y + Math.sin(angle + turn) * radius,
	})), { x: entry.x - direction * 6, y: entry.y }];
	const occupied = scene.formation.slots.filter((_, i) => i !== slot)
		.map(([x, y]) => ({ x: direction === 1 ? x : 94 - x, y }));
	const score = (point) => {
		const approach = Math.hypot(entry.x - point.x, entry.y - point.y);
		if (point.x < 2 || point.x > 92 || point.y < 3 || point.y > 47 ||
			(point.x - 47) * direction < 7 || approach > 8 || (approach > 0 && approach < 3) ||
			isInOffensiveLane(point, direction)) {
			return Infinity;
		}
		return Math.hypot(point.x - origin.x, point.y - origin.y) + approach * 0.25 +
			occupied.reduce((sum, other) => sum + Math.max(0, 7 - Math.hypot(point.x - other.x, point.y - other.y)) ** 2, 0);
	};
	const sorted = candidates.map((point) => ({ point, cost: score(point) })).sort((a, b) => a.cost - b.cost);
	if (sorted[0].point !== entry && sorted[0].cost + 1 < score(entry)) {
		scene.stagedEntry = { ...sorted[0].point };
		scene.receivingCandidates = sorted.map(({ point, cost }) => ({ ...point, cost }));
	}
}

function reactDefense(state, scene, matchups, contacts, direction, delay) {
	const hoop = scene.hoop ?? { x: direction === 1 ? 88.75 : 5.25, y: 25 };
	const ball = state.positions[state.ball.owner] ?? state.ball;
	if (scene.transitionPlan && scene.releaseAt === undefined) {
		// Protect the basket and contain the ball before recovering individual assignments.
		const defenders = Object.keys(matchups).map(Number).filter((id) => !contacts.has(id));
		const protector = defenders.slice().sort((a, b) =>
			Math.hypot(state.positions[a].x - hoop.x, state.positions[a].y - hoop.y) -
			Math.hypot(state.positions[b].x - hoop.x, state.positions[b].y - hoop.y))[0];
		const stopper = defenders.filter((id) => id !== protector).sort((a, b) =>
			Math.hypot(state.positions[a].x - ball.x, state.positions[a].y - ball.y) -
			Math.hypot(state.positions[b].x - ball.x, state.positions[b].y - ball.y))[0];
		for (const id of defenders) {
			const player = state.positions[id];
			const attacker = state.positions[matchups[id]];
			const target = id === protector ? { x: hoop.x - direction * 3, y: 25 }
				: id === stopper ? { x: ball.x + direction * 3, y: ball.y + (25 - ball.y) * 0.3 }
				: { x: attacker.x + direction * 3, y: attacker.y + (25 - attacker.y) * 0.15 };
			const distance = Math.hypot(target.x - player.x, target.y - player.y);
			const fraction = Math.min(1, delay * 14 / (distance || 1));
			player.x += (Math.max(1, Math.min(93, target.x)) - player.x) * fraction;
			player.y += (Math.max(2, Math.min(48, target.y)) - player.y) * fraction;
		}
		return;
	}
	const driving = state.ball.dribble && Math.hypot(ball.x - hoop.x, ball.y - hoop.y) < 18;
	if (driving && !scene.helpDefender) {
		const eligible = Object.entries(matchups).filter(([id, attacker]) =>
			attacker !== state.ball.owner && !contacts.has(Number(id)) &&
			!scene.formation.contactMatchups.some((contact) => contact.defender === Number(id))
		);
		eligible.sort(([a], [b]) => Math.hypot(state.positions[a].x - ball.x, state.positions[a].y - ball.y) -
			Math.hypot(state.positions[b].x - ball.x, state.positions[b].y - ball.y));
		if (eligible.length) {
			scene.helpDefender = Number(eligible[0][0]);
		}
	}
	for (const [id, attacker] of Object.entries(matchups)) {
		if (contacts.has(Number(id))) {
			continue;
		}
		const player = state.positions[id];
		const target = state.positions[attacker];
		const onBall = attacker === state.ball.owner || (scene.shotPassInFlight && attacker === scene.action.personId);
		const shotHelp = scene.shotHelp && attacker === scene.action.personId &&
			scene.releaseAt === undefined;
		const distance = Math.hypot(hoop.x - target.x, hoop.y - target.y) || 1;
		const reach = onBall ? (scene.kind === "turnover" && scene.action.subType === "shot clock" ? 2.4 : 3.2) : 3.6;
		let x = target.x + (hoop.x - target.x) / distance * reach;
		let y = target.y + (hoop.y - target.y) / distance * reach;
		if (!onBall) {
			const shade = Number(id) === scene.helpDefender && driving ? 0.45 : shotHelp ? 0.45 : 0.13;
			const dx = ball.x - x;
			const dy = ball.y - y;
			const scale = Math.min(shade, (shotHelp ? 10 : 6) / (Math.hypot(dx, dy) || 1));
			x += dx * scale;
			y += dy * scale;
		}
		if (scene.postHelp?.defenderId === Number(id) && state.ball.owner === scene.postHelp.owner) {
			x = ball.x + direction * 1.5;
			y = ball.y + scene.postHelp.side * 3.4;
		}
		x = Math.max(1, Math.min(93, x));
		y = Math.max(2, Math.min(48, y));
		const travel = Math.hypot(x - player.x, y - player.y);
		const response = scene.offensivePlan ? 0.3 : 0.16;
		const speed = scene.offensivePlan ? 13 : shotHelp && onBall ? 10 : 16;
		const fraction = Math.min(1 - Math.exp(-delay / response), delay * speed / (travel || 1));
		player.x += (x - player.x) * fraction;
		player.y += (y - player.y) * fraction;
	}
}

// WABC Level 1, Team 1.1.7–1.1.8: help depends on the ball, the matchup and the basket.
function planDefensiveHelp(state, scene, direction) {
	if (!scene.rules.defensiveThreeSeconds || scene.liveSeconds <= 6 || !state.ball.owner) {
		return null;
	}
	const playerId = scene.action.personId;
	const opponentId = scene.matchups[playerId];
	const opponent = state.positions[opponentId];
	const handlerId = state.ball.owner;
	const handler = state.positions[handlerId];
	const hoop = { x: direction === 1 ? 88.75 : 5.25, y: 25 };
	const attackers = state.lineups[scene.attackTeam];
	const insideCourt = (point) => point.x >= 2 && point.x <= 92 && point.y >= 3 && point.y <= 47 &&
		(point.x - 47) * direction > 2;
	const clear = (point, excluded, distance) => attackers.filter((id) => !excluded.includes(id))
		.every((id) => Math.hypot(point.x - state.positions[id].x, point.y - state.positions[id].y) >= distance);
	const weakSide = (opponent.y - 25) * (handler.y - 25) < -12;
	const radius = Math.hypot(opponent.x - hoop.x, opponent.y - hoop.y);
	const target = { x: opponent.x + (hoop.x - opponent.x) / (radius || 1) * 4.2,
		y: opponent.y + (hoop.y - opponent.y) / (radius || 1) * 4.2 };
	if (opponentId !== handlerId && weakSide && radius <= 19 && isInOffensiveLane(target, direction) &&
		clear(target, [opponentId], 6)) {
		const side = Math.sign(opponent.y - 25) || 1;
		const relocation = [
			{ x: opponent.x + (opponent.x - hoop.x) / radius * 6,
				y: opponent.y + (opponent.y - hoop.y) / radius * 6 },
			{ x: opponent.x - direction * 4, y: opponent.y + side * 5 },
			{ x: opponent.x, y: opponent.y + side * 6 },
		].find((point) => insideCourt(point) && !isInOffensiveLane(point, direction) &&
			Math.hypot(point.x - target.x, point.y - target.y) >= 7 &&
			[0.25, 0.5, 0.75, 1].every((u) => clear({ x: opponent.x + (point.x - opponent.x) * u,
				y: opponent.y + (point.y - opponent.y) * u }, [opponentId], 4)));
		if (relocation) {
			return { kind: "missed-follow", playerId, opponentId, handlerId, target, relocation,
				exchange: canConnectHelpPass(state, scene, handlerId, opponentId) };
		}
	}
	const drivers = opponentId === handlerId
		? attackers.filter((id) => id !== handlerId &&
			(state.positions[id].y - 25) * (handler.y - 25) < -12 && canConnectHelpPass(state, scene, handlerId, id))
		: [handlerId];
	for (const driverId of drivers) {
		const origin = state.positions[driverId];
		const depth = direction === 1 ? origin.x : 94 - origin.x;
		const driveDepth = Math.min(81.75, Math.max(depth + 5, 75.75));
		// Near the basket, probe more laterally to leave three feet for the actual drive.
		const probeDepth = Math.min(depth + 1, driveDepth - 3);
		if (probeDepth < depth) {
			continue;
		}
		const preferredSide = origin.y < 25 ? 1 : -1;
		for (const side of [preferredSide, -preferredSide]) {
			const probe = {
				x: direction === 1 ? probeDepth : 94 - probeDepth,
				y: Math.max(8, Math.min(42, origin.y + side * 7)),
			};
			const drive = { x: direction === 1 ? driveDepth : 94 - driveDepth, y: Math.max(15, Math.min(35, probe.y)) };
			const help = { x: (drive.x + hoop.x) / 2, y: (drive.y + hoop.y) / 2 };
			if (!insideCourt(probe) || !insideCourt(drive) ||
				!isInOffensiveLane(help, direction) || Math.hypot(help.x - origin.x, help.y - origin.y) < 6 ||
				!clear(help, [driverId], 6) ||
				![[origin, probe], [probe, drive]].every(([from, to]) => [0.25, 0.5, 0.75, 1].every((u) =>
					clear({ x: from.x + (to.x - from.x) * u, y: from.y + (to.y - from.y) * u }, [driverId], 4)))) {
				continue;
			}
			const defender = state.positions[playerId];
			const helpPrep = (defender.x - probe.x) * direction > 0 ? null : {
				x: probe.x + direction * 2,
				y: probe.y + (probe.y < 25 ? 4 : -4),
			};
			if (helpPrep && (!insideCourt(helpPrep) ||
				![0.25, 0.5, 0.75, 1].every((u) => clear({
					x: defender.x + (helpPrep.x - defender.x) * u,
					y: defender.y + (helpPrep.y - defender.y) * u,
				}, [driverId], 3.2)))) {
				continue;
			}
			return { kind: opponentId === handlerId ? "pass-and-help" : "help-and-recover", playerId, opponentId,
				handlerId, driverId, origin: { x: origin.x, y: origin.y }, probe, drive, target: help, helpPrep };
		}
	}
	return null;
}

function canConnectHelpPass(state, scene, fromId, toId) {
	const from = state.positions[fromId];
	const to = state.positions[toId];
	const dx = to.x - from.x;
	const dy = to.y - from.y;
	const distance = Math.hypot(dx, dy);
	return distance >= 6 && distance <= 35 && Object.keys(scene.matchups).every((id) => {
		const defender = state.positions[id];
		const u = ((defender.x - from.x) * dx + (defender.y - from.y) * dy) / distance ** 2;
		return u <= 0.1 || u >= 0.9 || Math.hypot(defender.x - from.x - dx * u, defender.y - from.y - dy * u) >= 2.5;
	});
}

function prepareDefensiveHelp(state, scene, plan, direction, record, recordMovement) {
	const now = () => scene.frames.at(-1).time;
	const phase = (kind, targets) => {
		const start = now();
		let duration = 0.45;
		for (const [id, point] of Object.entries(targets)) {
			const player = state.positions[id];
			duration = Math.max(duration, Math.hypot(point.x - player.x, point.y - player.y) * 1.5 / 12);
			Object.assign(player, point);
		}
		recordMovement(duration);
		plan.phases.push({ kind, start, end: now() });
	};
	const pass = (toId) => {
		const fromId = state.ball.owner;
		const start = now();
		const to = state.positions[toId];
		releaseBall(state);
		record(0.01);
		flyBall(state, record, { x: to.x + 1, y: to.y + 0.8, z: 0.5 }, 0.6,
			Math.max(0.4, Math.hypot(to.x + 1 - state.ball.x, to.y + 0.8 - state.ball.y) / 45));
		state.ball.owner = toId;
		state.ball.dribble = false;
		record(0.01);
		plan.phases.push({ kind: "pass", from: fromId, to: toId, start, end: now() });
	};
	plan.settledAt = now();
	plan.phases = [];
	scene.defensiveThreeSeconds = plan;
	scene.preparationAt = now();
	if (plan.kind === "missed-follow") {
		phase("weak-side-position", { [plan.playerId]: plan.target });
		if (plan.exchange) {
			pass(plan.opponentId);
			pass(plan.handlerId);
		}
		plan.failureAt = now();
		phase("receiver-relocates", { [plan.opponentId]: plan.relocation });
	} else {
		if (plan.driverId !== plan.handlerId) {
			pass(plan.driverId);
		}
		const guardId = Number(Object.keys(scene.matchups).find((id) => scene.matchups[id] === plan.driverId));
		const guard = state.positions[guardId];
		const side = plan.probe.y > plan.origin.y ? 1 : -1;
		state.ball.dribble = true;
		const probeTargets = { [plan.driverId]: plan.probe,
			[guardId]: { x: guard.x, y: guard.y + (plan.probe.y - plan.origin.y) * 0.3 } };
		if (plan.helpPrep) {
			probeTargets[plan.playerId] = plan.helpPrep;
		}
		phase("probe-gap", probeTargets);
		plan.triggerAt = now();
		phase("penetration-and-help", { [plan.driverId]: plan.drive, [plan.playerId]: plan.target,
			[guardId]: { x: plan.drive.x - direction * 3, y: plan.drive.y - side * 3 } });
		plan.failureAt = now();
		const dx = (direction === 1 ? 88.75 : 5.25) - plan.origin.x;
		const dy = 25 - plan.origin.y;
		const distance = Math.hypot(dx, dy) || 1;
		phase("retreat-and-recover", { [plan.driverId]: plan.origin,
			[guardId]: { x: plan.origin.x + dx / distance * 3.2, y: plan.origin.y + dy / distance * 3.2 } });
	}
	// Measure the last continuous count on the generated paths, then fit the remaining clock gap.
	scene.eventAt = now();
	scene.lineups = state.lineups;
	scheduleGameStates(scene);
	const fragment = { scenes: [scene], duration: scene.start + now(), markers: [] };
	let countFrom = null;
	for (let time = plan.settledAt; time < now(); time += 0.025) {
		const frame = getReplayFrame(fragment, scene.start + time);
		if (isDefensiveLaneCountActive(frame, plan.playerId, direction)) {
			countFrom ??= time;
		} else {
			countFrom = null;
		}
	}
	plan.countFrom = countFrom;
	const liveAt = scene.liveAt ?? 0;
	const eventElapsed = countFrom === null ? now() - liveAt
		: (countFrom - liveAt) * scene.liveSeconds / (scene.liveSeconds - 3.5);
	const hold = Math.max(0, eventElapsed - (now() - liveAt));
	state.ball.dribble = false;
	if (hold > 0) {
		record(hold);
	}
	plan.phases.push({ kind: "late-recovery", start: now() - hold, end: now() });
	scene.preparationWait = now() - scene.preparationAt;
}

function advanceFormation(state, scene, offense, direction, targets, record, duration, inbounder = null) {
	const lineup = state.lineups[offense];
	const origins = Object.fromEntries(Object.entries(state.positions).map(([id, point]) => [id, { ...point }]));
	// A live foul may interrupt the advance before either team reaches its set positions.
	if (scene.kind === "foul" && scene.action.descriptor !== "shooting" && scene.liveSeconds > 0) {
		const progress = scene.rules.defensiveThreeSeconds ? 1 : Math.min(1, scene.liveSeconds / 8);
		scene.foulAdvance = { progress, ballHandler: lineup[0] };
		for (const id of Object.values(state.lineups).flat()) {
			const fraction = id === lineup[0] ? progress : Math.min(1, progress * 1.25);
			targets[id].x = origins[id].x + (targets[id].x - origins[id].x) * fraction;
			targets[id].y = origins[id].y + (targets[id].y - origins[id].y) * fraction;
		}
	}
	const longest = Math.max(...lineup.map((id) =>
		Math.hypot(targets[id].x - origins[id].x, targets[id].y - origins[id].y)
	));
	if (longest < 24 || scene.formation.backcourt) {
		for (const id of Object.values(state.lineups).flat()) {
			Object.assign(state.positions[id], targets[id]);
		}
		record(duration);
		return;
	}
	const offBall = lineup.slice(1);
	const wings = lineup.slice(1, 4).filter((id) => id !== inbounder).slice(0, 2);
	const quick = scene.attackContext.quick;
	const variant = quick ? "quick-push" : state.restart === "baseline" && scene.liveSeconds >= 12
		? "patient-inbound" : state.needsAdvance ? "live-outlet" : "spread-inbound";
	const progressions = variant === "quick-push"
		? { wing: [0.86, 1, 1], guard: [0.6, 0.94, 1], inside: [0.8, 1, 1] }
		: variant === "patient-inbound"
		? { wing: [0.72, 1, 1], guard: [0.4, 0.78, 1], inside: [0.7, 1, 1] }
		: variant === "live-outlet"
		? { wing: [0.8, 1, 1], guard: [0.5, 0.87, 1], inside: [0.76, 1, 1] }
		: { wing: [0.76, 1, 1], guard: [0.44, 0.8, 1], inside: [0.72, 1, 1] };
	const run = {
		variant,
		start: scene.frames.at(-1).time,
		ballHandler: lineup[0],
		offBall,
		inbounder,
		wings,
		stages: [],
	};
	const total = Math.max(duration, longest / 12);
	// Retreat to protect the basket before closing out to individual assignments.
	const retreat = {};
	for (const id of Object.values(state.lineups).flat().filter((id) => !lineup.includes(id))) {
		const depth = direction === 1 ? origins[id].x : 94 - origins[id].x;
		const targetDepth = direction === 1 ? targets[id].x : 94 - targets[id].x;
		const x = Math.max(depth, Math.min(84, targetDepth + 6));
		retreat[id] = { x: direction === 1 ? x : 94 - x, y: 25 + (targets[id].y - 25) * 0.4 };
	}
	for (let stage = 0; stage < 3; stage++) {
		for (const id of Object.values(state.lineups).flat()) {
			const from = origins[id];
			const target = targets[id];
			let point;
			if (lineup.includes(id)) {
				const progress = wings.includes(id) ? progressions.wing
					: id === lineup[0] ? progressions.guard
					: progressions.inside;
				const fraction = progress[stage];
				point = { x: from.x + (target.x - from.x) * fraction, y: from.y + (target.y - from.y) * fraction };
				if (wings.includes(id) && stage === 0) {
					const targetDepth = direction === 1 ? target.x : 94 - target.x;
					const rimRun = quick && targetDepth > 78 && id === wings[0];
					const lane = rimRun ? (target.y < 25 ? 20 : 30) : target.y < 25 ? 7 : 43;
					point.y += (lane - point.y) * 0.65;
				}
				if (scene.shotEntry && scene.liveSeconds > 3 && !scene.formation.backcourt) {
					// Clear an initial inside position before continuing toward another waiting spot.
					if (stage === 0 && !isInOffensiveLane(from, direction) && isInOffensiveLane(point, direction)) {
						// Keep advancing while passing the lane on the target's side.
						point.y = target.y < 25 ? 15.5 : 34.5;
					} else {
						point = getLaneWaitingPoint(stage === 0 && isInOffensiveLane(from, direction) ? from : point, direction);
					}
				}
			} else {
				const inside = retreat[id];
				const fraction = (quick ? [0.95, 1, 1] : [0.8, 1, 1])[stage];
				const closeout = (quick ? [0.1, 0.6, 1] : [0, 0.45, 1])[stage];
				point = {
					x: from.x + (inside.x - from.x) * fraction + (target.x - inside.x) * closeout,
					y: from.y + (inside.y - from.y) * fraction + (target.y - inside.y) * closeout,
				};
			}
			Object.assign(state.positions[id], point);
		}
		const start = scene.frames.at(-1).time;
		record(total * [0.45, 0.32, 0.23][stage]);
		run.stages.push({ start, end: scene.frames.at(-1).time, phase: stage === 0 ? "retreat" : "matchup" });
	}
	run.end = scene.frames.at(-1).time;
	scene.transitionRuns ??= [];
	scene.transitionRuns.push(run);
}

function planOutlet(state, scene, origin, carrier, receiver, direction, data) {
	if (
		carrier === receiver || scene.attackContext.origin !== "rebound-outlet" ||
		scene.attackContext.interrupted || scene.attackContext.quick || scene.formation.backcourt ||
		(origin.x - 47) * direction >= 0
	) {
		return null;
	}
	// WABC Level 1, Team 2.3.1: offer a sideline outlet, adjusting toward the baseline or middle under pressure.
	const depth = Math.max(19, Math.min(43, (direction === 1 ? origin.x : 94 - origin.x) + 6));
	const x = direction === 1 ? depth : 94 - depth;
	const y = origin.y < 25 ? 8 : 42;
	const teammates = state.lineups[scene.attackTeam].filter((id) => id !== carrier && id !== receiver);
	const opponents = state.lineups[otherTeam(data, scene.attackTeam)];
	return [{ x, y }, { x: x - direction * 4, y }, { x, y: y < 25 ? 14 : 36 }].find((point) => {
		if (teammates.some((id) => Math.hypot(state.positions[id].x - point.x, state.positions[id].y - point.y) < 4)) {
			return false;
		}
		const dx = point.x - origin.x;
		const dy = point.y - origin.y;
		return opponents.every((id) => {
			const position = state.positions[id];
			const fraction = Math.max(
				0,
				Math.min(
					1,
					((position.x - origin.x - 1) * dx + (position.y - origin.y - 0.8) * dy) / (dx * dx + dy * dy),
				),
			);
			return Math.hypot(position.x - origin.x - 1 - dx * fraction, position.y - origin.y - 0.8 - dy * fraction) >=
				3;
		});
	}) ?? null;
}

function resolveThrowIn(plan, replay, data) {
	const source = replay.scenes[plan.sourceIndex];
	if (plan.original && !source.timeoutAdvance?.chosen) {
		const original = resolveThrowIn(plan.original, replay, data);
		const resolved = { ...plan, ...original, sourceIndex: plan.sourceIndex, reason: plan.reason,
			freeBaseline: plan.freeBaseline && original.freeBaseline };
		if (resolved.location === "baseline" && !resolved.freeBaseline) {
			resolved.point = getThrowInPoint({ location: "boundary" }, original.point, 1, replay.league.id);
		}
		return resolved;
	}
	const basketTeam = source.timeoutAdvance?.chosen ? source.rules.after.entitledTeam : plan.basketTeam;
	const direction = attackDirection(data, basketTeam, source.action.period);
	const origin = source.throwInOrigin;
	const effective = source.timeoutAdvance?.chosen ? { ...plan, basketTeam, location: "advanced", freeBaseline: false } : plan;
	return { ...effective, origin, originSource: source.throwInOriginSource,
		point: getThrowInPoint(effective, origin, direction, replay.league.id) };
}

function planTimeoutAdvance(scene, index, replay, data) {
	const before = scene.rules.before;
	const team = scene.rules.after.entitledTeam;
	const direction = attackDirection(data, team, scene.action.period);
	const origin = scene.throwInOrigin;
	const previous = replay.scenes.slice(0, index).findLast((item) =>
		!["substitution", "timeout"].includes(item.kind));
	const sameClockRecovery = previous?.action.period === scene.action.period &&
		previous.clockTo === scene.clockTo && previous.rules.after.controlTeam === team &&
		(previous.kind === "rebound" || previous.kind === "steal" || Boolean(previous.action.stealPersonId));
	const original = before.throwIn ? resolveThrowIn(before.throwIn, replay, data) : null;
	const secondTimeout = original?.reason.startsWith("timeout/") &&
		replay.scenes[original.sourceIndex].action.teamId === team;
	const backcourt = ((original?.point.x ?? origin.x) - 47) * direction < 0;
	const eligible = scene.action.period >= 4 && scene.clockTo <= 120 && scene.action.teamId === team &&
		scene.action.subType !== "challenge" &&
		before.pendingFreeThrows.length === 0 && backcourt &&
		(before.phase === "throw-in" && (!original.reason.startsWith("timeout/") || secondTimeout) ||
			!scene.rules.requiresPlay && sameClockRecovery);
	const next = replay.scenes.slice(index + 1).find((item) => item.rules.requiresPlay);
	const backcourtShot = next?.rules.offense === team && next.action.period === scene.action.period &&
		next.action.isFieldGoal && (next.action.x * 0.94 - 47) * direction < 0;
	return { eligible, chosen: eligible && !backcourtShot, source: "schematic-choice" };
}

function prepareAttack(state, scene, offense, direction, matchups, record, data, replay, index, recordPlay) {
	const lineup = state.lineups[offense];
	const pg = lineup[0];
	const advanceScale = scene.liveSeconds > 0 ? Math.max(0.65, Math.min(1.8, scene.liveSeconds / 8)) : 1;
	const changed = state.possession !== offense;
	const restart = state.restart;
	const carrier = state.ball.owner;
	const origin = carrier ? { ...state.positions[carrier] } : { ...state.ball };
	scene.attackTeam = offense;
	scene.attackContext = planAttackContext(replay, index, offense, state);
	const newAttack = !state.formation || state.formation.offense !== offense ||
		state.formation.period !== scene.action.period || state.needsAdvance || restart === "baseline" ||
		restart === "foul";
	if (newAttack) {
		state.formation = planFormation(replay, index, offense, direction, lineup, state);
		const plan = planMatchups(replay.scenes, index, offense, state, data);
		state.matchups = { ...plan.assignments };
		state.formation.initialMatchups = plan.assignments;
		state.formation.contactMatchups = plan.contacts;
		state.formation.reboundMatchup = plan.reboundMatchup;
	}
	if (scene.kind === "foul" && scene.action.descriptor === "shooting") {
		const defender = scene.action.personId;
		const attacker = scene.action.foulDrawnPersonId;
		const previousDefender = Object.keys(state.matchups).find((id) => state.matchups[id] === attacker);
		// A retained possession can contain a later contact that supersedes an earlier block or foul.
		if (previousDefender && state.matchups[defender] !== attacker) {
			state.matchups[previousDefender] = state.matchups[defender];
			state.matchups[defender] = attacker;
		}
	}
	Object.assign(matchups, state.matchups);
	scene.matchups = { ...matchups };
	scene.matchupPlanId = state.formation.id;
	scene.formation = state.formation;
	if (scene.reboundPressure && scene.kind === "foul") {
		state.possession = offense;
		state.needsAdvance = false;
		return;
	}
	if (!restart && prepareTransition(state, scene, direction, record, data)) {
		return;
	}
	planReceivingEntry(state, scene, direction);
	const entry = scene.stagedEntry ?? scene.waitingEntry ?? scene.shotEntry;
	if (!restart && !changed && !state.needsAdvance && carrier) {
		prepareReboundKickOut(state, scene, replay.scenes[index - 1], direction, recordPlay);
		if (scene.shotEntry) {
			Object.assign(state.positions[scene.action.personId], entry);
		}
		if (scene.liveSeconds > 3 && !scene.immediateReboundFinish) {
			scene.laneExits = lineup.filter((id) => isInOffensiveLane(state.positions[id], direction)).map((id) => {
				const from = { ...state.positions[id] };
				const target = getLaneWaitingPoint(from, direction);
				Object.assign(state.positions[id], target);
				return { id, from, ...target, startAt: null };
			});
		}
		for (const [defender, attacker] of Object.entries(matchups)) {
			// Post help recovers through the live defense response, not a formation reset.
			if (replay.scenes[index - 1]?.postReboundHelp) {
				continue;
			}
			const target = state.positions[attacker];
			Object.assign(state.positions[defender], {
				x: Math.max(1, Math.min(93, target.x + direction * 3.6)),
				y: target.y + (25 - target.y) * 0.09,
			});
		}
		const startAt = scene.frames.at(-1).time;
		record(0.01);
		for (const move of scene.laneExits ?? []) {
			move.startAt = startAt;
			move.duration = scene.frames.at(-1).time - startAt;
			if (replay.scenes[index - 1]?.postReboundHelp) {
				const duration = Math.max(0.2, Math.hypot(move.x - move.from.x, move.y - move.from.y) * 1.5 / 12);
				if (duration < move.duration) {
					move.holdUntil = startAt + move.duration;
					move.duration = duration;
				}
			}
		}
		return;
	}
	const destinations = newAttack ? state.formation.slots.slice() : lineup.map((id) => {
		const position = state.positions[id];
		// Retained positions are waiting spots too, even when buildup consumes the entire preparation budget.
		const target = scene.shotPoint && scene.liveSeconds > 3 && !scene.formation.backcourt
			? getLaneWaitingPoint(position, direction) : position;
		return [direction === 1 ? target.x : 94 - target.x, target.y];
	});
	if (scene.kind === "turnover" && scene.action.subType === "backcourt") {
		// Build up near midcourt instead of reaching the basket before returning for the violation.
		for (const id of new Set([pg, scene.action.personId])) {
			const slot = lineup.indexOf(id);
			if (slot >= 0) {
				destinations[slot] = id === pg ? [55, 25] : [51, 16];
			}
		}
	}
	scene.spacingDestinations = destinations;
	scene.spacingSource = newAttack ? "planned" : "current";
	state.possession = offense;
	state.ball.dribble = true;
	const origins = Object.fromEntries(Object.entries(state.positions).map(([id, position]) => [id, { ...position }]));
	const buildup = destinations.map((point, slot) => {
		return scene.shotEntry && lineup[slot] === scene.action.personId
			? [direction === 1 ? entry.x : 94 - entry.x, entry.y]
			: point;
	});
	placeFormation(state, offense, direction, matchups, data, buildup);
	const targets = Object.fromEntries(Object.entries(state.positions).map(([id, position]) => [id, { ...position }]));
	if (restart) {
		scene.inboundPlan = resolveThrowIn(scene.rules.before.throwIn, replay, data);
		const inboundPoint = scene.inboundPlan.point;
		scene.inboundPlan.canPassBackcourt = canPassToBackcourt(scene.inboundPlan, inboundPoint, direction,
			replay.league.id, scene.action.period, scene.clockFrom);
		const inbounder = lineup.filter((id) => id !== pg).reduce((closest, id) =>
			Math.hypot(origins[id].x - inboundPoint.x, origins[id].y - inboundPoint.y) <
					Math.hypot(origins[closest].x - inboundPoint.x, origins[closest].y - inboundPoint.y)
				? id
				: closest
		);
		// Teammates begin advancing while the nearest inbounder and the guard set up the restart.
		for (const id of Object.values(state.lineups).flat()) {
			const slot = lineup.indexOf(id);
			const fraction = restart !== "baseline" ? 0.25 : 0.4;
			state.positions[id].x = origins[id].x + (targets[id].x - origins[id].x) * fraction;
			state.positions[id].y = origins[id].y + (targets[id].y - origins[id].y) * fraction;
			if (restart === "baseline" && slot === -1) {
				state.positions[id].y += (25 - state.positions[id].y) * 0.25;
			}
		}
		Object.assign(state.positions[inbounder], inboundPoint);
		const directFinish = scene.kind === "2pt" && scene.action.personId === pg &&
			!scene.action.assistPersonId && scene.liveSeconds <= 3 &&
			Math.hypot(scene.shotPoint.x - scene.hoop.x, scene.shotPoint.y - 25) <= 8;
		Object.assign(state.positions[pg], directFinish && !scene.inboundPlan.freeBaseline ? scene.shotPoint
			: scene.inboundPlan.freeBaseline ? { x: direction === 1 ? 15 : 79, y: 28 }
			: { x: Math.max(8, Math.min(86, inboundPoint.x)), y: Math.max(8, Math.min(42, inboundPoint.y)) });
		if (!scene.formation.backcourt && !directFinish &&
			(direction === 1 ? inboundPoint.x : 94 - inboundPoint.x) > 75) {
			const defenders = Object.keys(matchups).map((id) => state.positions[id]);
			const teammates = lineup.filter((id) => id !== pg && id !== inbounder).map((id) => state.positions[id]);
			const reception = planInboundReception(inboundPoint, targets[pg], defenders, teammates, direction);
			if (reception) {
				Object.assign(state.positions[pg], reception.point);
				scene.inboundReception = { receiverId: pg, ...reception, reason: "perimeter-safety" };
			}
		}
		if (!scene.inboundPlan.canPassBackcourt && (state.positions[pg].x - 47) * direction <= 0) {
			state.positions[pg].x = 47 + direction * 4;
		}
		state.ball.owner = inbounder;
		record(0.85);
		scene.inboundAt = scene.frames.at(-1).time;
		const receiver = state.positions[pg];
		flyBall(state, record, { x: receiver.x + 1, y: receiver.y + 0.8, z: 0.5 }, 0.5,
			Math.max(0.45, Math.hypot(receiver.x - inboundPoint.x, receiver.y - inboundPoint.y) / 45));
		state.ball.owner = pg;
		state.ball.dribble = true;
		record(0.01);
		// Inbound setup takes replay time without consuming the game clock.
		scene.liveAt = scene.frames.at(-1).time;
		if (!prepareTransition(state, scene, direction, record, data)) {
			advanceFormation(state, scene, offense, direction, targets, record, 1.2 * advanceScale, inbounder);
		}
	} else if (!changed && carrier && state.needsAdvance) {
		// Keep the rebounder or stealer at the catch while teammates and the outlet advance together.
		for (const id of Object.values(state.lineups).flat()) {
			const slot = lineup.indexOf(id);
			const fraction = slot === -1 ? 0.4 : 0.3;
			state.positions[id].x = origins[id].x + (targets[id].x - origins[id].x) * fraction;
			state.positions[id].y = origins[id].y + (targets[id].y - origins[id].y) * fraction;
			if (slot >= 0 && id !== carrier && scene.shotEntry && scene.liveSeconds > 3) {
				const from = origins[id];
				Object.assign(state.positions[id], getLaneWaitingPoint(
					isInOffensiveLane(from, direction) ? from : state.positions[id], direction));
			}
		}
		Object.assign(state.positions[carrier], origin);
		const outlet = planOutlet(state, scene, origin, carrier, pg, direction, data);
		if (carrier !== pg) {
			const catchPoint = outlet ? { x: outlet.x - direction * 2, y: outlet.y } : {
				x: direction === 1
					? Math.max(12, Math.min(state.formation.backcourt ? 44 : 82, origin.x + 6))
					: Math.max(state.formation.backcourt ? 50 : 12, Math.min(82, origin.x - 6)),
				y: 25,
			};
			Object.assign(state.positions[pg], scene.shotEntry && scene.liveSeconds > 3
				? getLaneWaitingPoint(catchPoint, direction) : catchPoint);
		}
		if (outlet) {
			state.ball.dribble = false;
		}
		record(0.3);
		if (carrier !== pg) {
			if (outlet) {
				const from = { ...state.positions[pg] };
				scene.outletPlan = { from: carrier, to: pg, point: outlet, releaseAt: scene.frames.at(-1).time };
				flyBall(state, record, { x: outlet.x + 1, y: outlet.y + 0.8, z: 0.5 }, 0.6,
					Math.max(0.4, Math.hypot(outlet.x - origin.x, outlet.y - origin.y) / 45), 0, (progress) => {
						state.positions[pg].x = from.x + (outlet.x - from.x) * progress;
					});
			}
			state.ball.owner = pg;
			state.ball.dribble = true;
			record(outlet ? 0.01 : 0.4);
			if (outlet) {
				scene.outletPlan.catchAt = scene.frames.at(-1).time;
			}
		}
		advanceFormation(state, scene, offense, direction, targets, record, 1.1 * advanceScale);
	} else {
		state.ball.owner = pg;
		for (const id of Object.values(state.lineups).flat()) {
			Object.assign(state.positions[id], origins[id]);
		}
		if (scene.frames.at(-1).ball.owner !== pg) {
			// Establish the catch before the guard begins the advance.
			record(0.35);
		}
		advanceFormation(state, scene, offense, direction, targets, record, 0.85 * advanceScale);
	}
	state.restart = null;
	state.needsAdvance = false;
}

function animateBackcourtTurnover(state, scene, direction, contacts, record) {
	const actorId = scene.action.personId;
	const actor = state.positions[actorId];
	const defenderId = Number(Object.keys(scene.matchups).find((id) => scene.matchups[id] === actorId));
	const defender = state.positions[defenderId];
	const carrierId = state.ball.owner;
	const carrier = state.positions[carrierId];
	const from = { ...actor };
	Object.assign(actor, { x: 47 + direction * 4, y: carrierId === actorId ? 25 : 16 });
	let distance = Math.hypot(actor.x - from.x, actor.y - from.y);
	if (carrierId !== actorId) {
		const origin = { ...carrier };
		Object.assign(carrier, { x: 47 + direction * 8, y: 25 });
		distance = Math.max(distance, Math.hypot(carrier.x - origin.x, carrier.y - origin.y));
	}
	const defenderFrom = { ...defender };
	contacts.add(defenderId);
	Object.assign(defender, { x: actor.x + direction * 5.8, y: actor.y + 0.8 });
	distance = Math.max(distance, Math.hypot(defender.x - defenderFrom.x, defender.y - defenderFrom.y));
	state.ball.dribble = true;
	record(Math.max(0.3, distance / 10));
	if (carrierId !== actorId) {
		releaseBall(state);
		record(0.01);
		flyBall(state, record, { x: actor.x + 1, y: actor.y + 0.8, z: 0.5 }, 0.5, 0.45);
		state.ball.owner = actorId;
		state.ball.dribble = true;
		record(0.15);
	}
	// Jr. NBA Starter Practice 2, p. 220: retreat creates space against pressure in front.
	// This is a schematic cause of the recorded violation, not evidence of the actual play.
	const plan = { defenderId, closeoutAt: scene.frames.at(-1).time };
	scene.backcourtPlan = plan;
	defender.x = actor.x + direction * 3.3;
	record(0.45);
	actor.angle = direction * 0.15;
	record(0.18);
	plan.retreatAt = scene.frames.at(-1).time;
	actor.x -= direction * 2;
	defender.x -= direction * 0.7;
	record(0.45);
	// The first retreat opens space; the defender closes it before the next escape step.
	plan.repressureAt = scene.frames.at(-1).time;
	defender.x = actor.x + direction * 3.3;
	record(0.3);
	plan.escapeAt = scene.frames.at(-1).time;
	actor.x = 47 - direction * 1.5;
	defender.x -= direction * 2.5;
	record(0.6);
	state.ball.dribble = false;
	actor.angle = 0;
}

function preparationPosition(state, scene, id, time) {
	const continuation = scene.continuationMove;
	if (continuation?.playerId === id) {
		const fraction = Math.max(0, Math.min(1, (time - continuation.startAt) / continuation.duration));
		return { x: continuation.from.x + (continuation.target.x - continuation.from.x) * fraction,
			y: continuation.from.y + (continuation.target.y - continuation.from.y) * fraction };
	}
	const arrival = scene.arrivalMove?.id === id ? scene.arrivalMove : null;
	const move = arrival ?? (scene.reboundMove?.id === id ? scene.reboundMove : null) ??
		scene.laneExits?.find((move) => move.id === id && time <= move.startAt + move.duration) ??
		scene.spacingMoves?.find((move) => move.id === id && move.duration);
	if (!move) {
		return state.positions[id];
	}
	const progress = Math.max(0, Math.min(1, (time - move.startAt) / move.duration));
	const fraction = move === scene.reboundMove || scene.laneExits?.includes(move)
		? progress * progress * (3 - 2 * progress) : progress;
	if (move.waypoint) {
		const first = Math.hypot(move.waypoint.x - move.from.x, move.waypoint.y - move.from.y);
		const second = Math.hypot(move.x - move.waypoint.x, move.y - move.waypoint.y);
		const distance = fraction * (first + second);
		const from = distance <= first ? move.from : move.waypoint;
		const to = distance <= first ? move.waypoint : move;
		const along = distance <= first ? distance / first : (distance - first) / second;
		return { x: from.x + (to.x - from.x) * along, y: from.y + (to.y - from.y) * along };
	}
	return { x: move.from.x + (move.x - move.from.x) * fraction, y: move.from.y + (move.y - move.from.y) * fraction };
}

function relocatePasser(state, scene, id, receiver, time, remaining) {
	const moves = scene.spacingMoves;
	if (!["2pt", "3pt"].includes(scene.kind) || moves.length >= 2 || remaining < 1 ||
		[scene.action.personId, scene.action.assistPersonId,
			scene.continuationMove?.playerId, scene.reboundMove?.id].includes(id) ||
		scene.formation.interiorSlots.includes(state.lineups[scene.attackTeam].indexOf(id)) ||
		moves.some((move) => move.id === id)) {
		return;
	}
	const direction = scene.hoop?.x < 47 ? -1 : 1;
	const local = (point) => [direction === 1 ? point.x : 94 - point.x, point.y];
	const origin = state.positions[id];
	const occupied = state.lineups[scene.attackTeam].filter((other) => other !== id)
		.map((other) => local(preparationPosition(state, scene, other, time + remaining)));
	const ball = local(state.positions[receiver]);
	const finish = local(scene.shotPoint ?? state.positions[receiver]);
	const [x, y] = local(origin);
	const dx = finish[0] - ball[0];
	const dy = finish[1] - ball[1];
	const lane = [ball, finish];
	const player = state.players.find((player) => player.id === id);
	const target = findOpenSpace([x, y], occupied, lane, false,
		getPlayerRole(player).perimeter >= 0.6, scene.formation.backcourt);
	const defenders = Object.keys(scene.matchups).map((id) => local(state.positions[id]));
	const routeSamples = [0.25, 0.5, 0.75, 1].map((fraction) => ({
		fraction,
		teammates: state.lineups[scene.attackTeam].filter((other) => other !== id).map((other) => ({
			point: local(preparationPosition(state, scene, other, time + remaining * fraction)),
			clearance: Math.min(3, Math.hypot(origin.x - state.positions[other].x, origin.y - state.positions[other].y)),
		})),
	}));
	const score = ([px, py]) => {
		if (!scene.formation.backcourt && isInOffensiveLane({ x: px, y: py }, 1)) {
			return Infinity;
		}
		if (px < (scene.formation.backcourt ? 2 : 54) || px > (scene.formation.backcourt ? 45 : 92) || py < 3 || py > 47) {
			return Infinity;
		}
		for (const route of routeSamples) {
			const ax = x + (px - x) * route.fraction;
			const ay = y + (py - y) * route.fraction;
			if (
				(!scene.formation.backcourt && isInOffensiveLane({ x: ax, y: ay }, 1)) ||
				route.teammates.some(({ point, clearance }) =>
					Math.hypot(ax - point[0], ay - point[1]) < clearance - 0.01) ||
				defenders.some(([ox, oy]) =>
					Math.hypot(ax - ox, ay - oy) < Math.min(2, Math.hypot(x - ox, y - oy)) - 0.01)
			) {
				return Infinity;
			}
		}
		let cost = Math.hypot(px - x, py - y) * 0.2;
		for (const [ox, oy] of occupied) {
			cost += Math.max(0, 9 - Math.hypot(px - ox, py - oy)) ** 2;
		}
		const fraction = Math.max(0, Math.min(1, ((px - ball[0]) * dx + (py - ball[1]) * dy) / (dx * dx + dy * dy || 1)));
		cost += Math.max(0, 5 - Math.hypot(px - ball[0] - dx * fraction, py - ball[1] - dy * fraction)) ** 2;
		// A passer may relocate to reopen a return lane; an already open option holds.
		const bx = px - ball[0];
		const by = py - ball[1];
		for (const [ox, oy] of defenders) {
			cost += Math.max(0, 3 - Math.hypot(px - ox, py - oy)) ** 2 * 3;
			const along = ((ox - ball[0]) * bx + (oy - ball[1]) * by) / (bx * bx + by * by || 1);
			if (along > 0.1 && along < 0.9) {
				cost += Math.max(0, 3 - Math.hypot(ox - ball[0] - bx * along, oy - ball[1] - by * along)) ** 2 * 3;
			}
		}
		return cost;
	};
	const options = [target, [x, y - 5], [x, y + 5], [x - 4, y - 3], [x - 4, y + 3],
		[x + 4, y - 3], [x + 4, y + 3]].map(([px, py]) => {
		const fraction = Math.min(1, 6 / (Math.hypot(px - x, py - y) || 1),
			remaining * 4 / (Math.hypot(px - x, py - y) || 1));
		return [x + (px - x) * fraction, y + (py - y) * fraction];
	});
	options.sort((a, b) => score(a) - score(b));
	const best = options[0];
	const distance = Math.hypot(best[0] - x, best[1] - y);
	if (distance < 2 || score(best) + 1 >= score([x, y])) {
		return;
	}
	moves.push({ id, x: direction === 1 ? best[0] : 94 - best[0], y: best[1],
		from: { ...origin }, startAt: time, duration: remaining, reason: "pass-and-space" });
}

function circulateBall(state, scene, duration, record) {
	const owner = state.ball.owner;
	const start = scene.frames.at(-1).time;
	const moving = new Set();
	if (scene.continuationMove) {
		moving.add(scene.continuationMove.playerId);
	}
	if (scene.reboundMove) {
		moving.add(scene.reboundMove.id);
	}
	const receivers = state.lineups[scene.attackTeam].filter((id) => !moving.has(id));
	const finish = ["2pt", "3pt"].includes(scene.kind)
		? scene.action.assistPersonId || scene.action.personId
		: scene.action.personId && scene.kind === "turnover"
		? scene.action.personId
		: scene.kind === "foul"
		? owner
		: null;
	const defenders = Object.keys(scene.matchups).map((id) => state.positions[id]);
	const flight = 0.85;
	const passTimes = (count, step) => {
		const hold = (duration - count * (flight + 0.02)) / (count + 1);
		const releaseAt = start + hold + step * (hold + flight + 0.02) + 0.01;
		return { releaseAt, catchAt: releaseAt + flight };
	};
	const candidates = [];
	for (const passCount of duration >= 10 ? [2, 3] : [2]) {
		let paths = [[owner]];
		for (let step = 0; step < passCount; step++) {
			const nextPaths = [];
			for (const path of paths) {
				const { releaseAt, catchAt } = passTimes(passCount, step);
				const from = preparationPosition(state, scene, path.at(-1), releaseAt);
				const targets = step === passCount - 1 && finish ? [finish] : receivers.slice().sort((a, b) => {
					const first = state.positions[a];
					const second = state.positions[b];
					return Math.hypot(first.x - from.x, first.y - from.y) -
						Math.hypot(second.x - from.x, second.y - from.y);
				});
				for (const id of targets) {
					if (id === path.at(-1) || (path.includes(id) && !(step === passCount - 1 && id === finish))) {
						continue;
					}
					const to = preparationPosition(state, scene, id, catchAt);
					if (Math.hypot(to.x - from.x, to.y - from.y) > 32 || !Number.isFinite(getPassCost(from, to, defenders))) {
						continue;
					}
					nextPaths.push([...path, id]);
				}
			}
			paths = nextPaths;
		}
		candidates.push(...paths);
	}
	const score = (path) => path.slice(1).reduce((cost, id, i) => {
		const { releaseAt, catchAt } = passTimes(path.length - 1, i);
		return cost + getPassCost(preparationPosition(state, scene, path[i], releaseAt),
			preparationPosition(state, scene, id, catchAt), defenders);
	}, 0);
	const ranked = candidates.filter((candidate) => new Set(candidate).size >= 3)
		.map((path) => ({ path, cost: score(path) })).sort((a, b) => a.cost - b.cost);
	const path = ranked[0]?.path;
	if (!path) {
		return false;
	}
	scene.preparationChoices = { candidates: ranked.length, cost: ranked[0].cost };
	const passCount = path.length - 1;
	// Fixed flight windows make moving catch points predictable before recording frames.
	const hold = (duration - passCount * (flight + 0.02)) / (passCount + 1);
	scene.preparationPasses = [];
	record(hold);
	for (let i = 0; i < passCount; i++) {
		const releaseAt = scene.frames.at(-1).time + 0.01;
		const receiver = preparationPosition(state, scene, path[i + 1], releaseAt + flight);
		releaseBall(state);
		record(0.01);
		flyBall(state, record, { x: receiver.x + 1, y: receiver.y + 0.8, z: 0.5 }, 0.6, flight);
		state.ball.owner = path[i + 1];
		state.ball.dribble = true;
		record(0.01);
		scene.preparationPasses.push({ from: path[i], to: path[i + 1], releaseAt, catchAt: scene.frames.at(-1).time });
		if (!path.slice(i + 1).includes(path[i])) {
			relocatePasser(state, scene, path[i], path[i + 1], scene.frames.at(-1).time,
				start + duration - scene.frames.at(-1).time);
		}
		record(hold);
	}
	return true;
}

function connectShot(state, scene, finishDuration, record) {
	const style = scene.shotStyle;
	const receiver = scene.action.assistPersonId || scene.action.personId;
	if (scene.offensivePlan || scene.transitionPlan || !state.ball.owner || state.ball.owner === receiver || scene.liveSeconds < 6 ||
		style.tip || style.putback || style.alleyOop || scene.formation.backcourt) {
		return;
	}
	const start = scene.frames.at(-1).time;
	const available = Math.min(2.4, scene.liveSeconds - (start - (scene.liveAt ?? 0)) - finishDuration);
	const moving = new Set([scene.arrivalMove?.id, scene.reboundMove?.id, scene.continuationMove?.playerId,
		...(scene.laneExits ?? []).map((move) => move.id), ...scene.spacingMoves.map((move) => move.id)]);
	const defenders = Object.keys(scene.matchups).map((id) => state.positions[id]);
	const receivers = state.lineups[scene.attackTeam].filter((id) => !moving.has(id) &&
		(receiver === scene.action.personId || id !== scene.action.personId));
	const plan = planPassConnection(state.ball.owner, receiver,
		receivers, state.positions, defenders, available);
	if (!plan || moving.has(receiver)) {
		return;
	}
	scene.connectionPasses = [];
	for (let i = 0; i < plan.durations.length; i++) {
		state.ball.dribble = false;
		record(0.15);
		const from = state.ball.owner;
		const to = plan.path[i + 1];
		const point = state.positions[to];
		releaseBall(state);
		record(0.01);
		const releaseAt = scene.frames.at(-1).time;
		flyBall(state, record, { x: point.x + 1, y: point.y + 0.8, z: 0.5 }, 0.6, plan.durations[i]);
		state.ball.owner = to;
		record(0.01);
		scene.connectionPasses.push({ from, to, releaseAt, catchAt: scene.frames.at(-1).time });
	}
}

// The recorded charge supplies the ruling; the approach and contact response remain schematic.
function animateCharge(state, scene, hoop, direction, record) {
	const actor = state.positions[scene.action.personId];
	const defender = state.positions[scene.action.foulDrawnPersonId];
	const origin = { ...actor };
	const from = { ...defender };
	const radius = Math.hypot(hoop.x - actor.x, hoop.y - actor.y);
	const ux = radius > 0 ? (hoop.x - actor.x) / radius : direction;
	const uy = radius > 0 ? (hoop.y - actor.y) / radius : 0;
	const candidates = [0.3, 0.45, 0.6].map((fraction) => {
		const travel = Math.max(0, Math.min(12, radius - 8, radius * fraction));
		const point = { x: origin.x + ux * travel, y: origin.y + uy * travel };
		const target = { x: point.x + ux * 2.4, y: point.y + uy * 2.4 };
		const settle = Math.max(0.18, Math.hypot(target.x - from.x, target.y - from.y) * 1.5 / 12);
		return { point, target, settle, duration: Math.max(0.65, travel * 1.5 / 14, settle + 0.18) };
	}).sort((a, b) => a.duration - b.duration);
	const plan = candidates[0];
	plan.duration = Math.max(plan.duration, Math.min(2.4, scene.liveSeconds * 0.22));
	const startAt = scene.frames.at(-1).time;
	scene.chargePlan = { attackerId: scene.action.personId, defenderId: scene.action.foulDrawnPersonId,
		startAt, settledAt: startAt + plan.settle, contactAt: startAt + plan.duration,
		direction: { x: ux, y: uy }, source: "schematic-recorded-charge" };
	state.ball.dribble = true;
	const steps = Math.ceil(plan.duration / 0.08);
	for (let step = 1; step <= steps; step++) {
		const u = step / steps;
		const progress = u * u * (2 - u);
		const v = Math.min(1, u * plan.duration / plan.settle);
		const settled = v * v * (3 - 2 * v);
		actor.x = origin.x + (plan.point.x - origin.x) * progress;
		actor.y = origin.y + (plan.point.y - origin.y) * progress;
		defender.x = from.x + (plan.target.x - from.x) * settled;
		defender.y = from.y + (plan.target.y - from.y) * settled;
		actor.angle = -ux * 0.12;
		record(plan.duration / steps);
	}
	scene.stoppedAt = scene.chargePlan.contactAt;
	state.ball.dribble = false;
	for (const [travel, displacement, angle, duration] of [[0.45, 1.8, 0.35, 0.14],
		[-0.65, 2.6, 0.2, 0.16], [-0.65, 2.6, 0, 0.22]]) {
		actor.x = plan.point.x + ux * travel;
		actor.y = plan.point.y + uy * travel;
		actor.angle = ux * angle * 0.5;
		defender.x = plan.target.x + ux * displacement;
		defender.y = plan.target.y + uy * displacement;
		defender.angle = -ux * angle;
		record(duration);
	}
}

function animateLooseBallTurnover(state, scene, foul, direction, record) {
	const fouler = state.positions[foul.action.personId];
	const victim = state.positions[foul.action.foulDrawnPersonId];
	const passer = state.positions[scene.action.personId];
	const origin = { x: passer.x + 1, y: passer.y + 0.8, z: 0.5 };
	const badPass = scene.action.subType === "bad pass";
	const deflectingVictim = foul.action.teamId === scene.attackTeam;
	const candidates = (badPass ? state.lineups[scene.attackTeam].filter((id) => id !== scene.action.personId) : [null])
		.map((id) => {
			const receiver = id ? state.positions[id] : { x: origin.x + direction * 6 - 1, y: origin.y - 0.8 };
			const dx = receiver.x + 1 - origin.x;
			const dy = receiver.y + 0.8 - origin.y;
			const length = Math.hypot(dx, dy) || 1;
			const fraction = Math.max(0.25, Math.min(0.75,
				(((fouler.x + victim.x) / 2 - origin.x) * dx +
					((fouler.y + victim.y) / 2 - origin.y) * dy) / length ** 2));
			const distance = badPass ? Math.max(6, Math.min(18, length * fraction)) : 4;
			const target = { x: origin.x + dx / length * (distance + 3), y: origin.y + dy / length * (distance + 3), z: 0 };
			const landing = { x: origin.x + dx / length * distance, y: origin.y + dy / length * distance, z: 0.5 };
			const touch = { x: landing.x - 1, y: landing.y - 0.8 };
			const ux = (victim.x - fouler.x) / (Math.hypot(victim.x - fouler.x, victim.y - fouler.y) || 1);
			const uy = (victim.y - fouler.y) / (Math.hypot(victim.x - fouler.x, victim.y - fouler.y) || 1);
			const actorTarget = { x: target.x - ux * 1.6, y: target.y - uy * 1.6 };
			const victimTarget = { x: target.x + ux * 1.6, y: target.y + uy * 1.6 };
			const actorTouch = { x: touch.x - (deflectingVictim ? ux * 3.2 : 0),
				y: touch.y - (deflectingVictim ? uy * 3.2 : 0) };
			const victimTouch = { x: touch.x + (deflectingVictim ? 0 : ux * 3.2),
				y: touch.y + (deflectingVictim ? 0 : uy * 3.2) };
			const points = [target, actorTarget, victimTarget, actorTouch, victimTouch];
			const legal = points.every((point) => point.x >= 1 && point.x <= 93 && point.y >= 2 && point.y <= 48) &&
				(!badPass || distance + 3 <= length - 2.8) &&
				((origin.x - 47) * direction < 0 || (target.x - 47) * direction >= 0);
			const travel = Math.max(Math.hypot(actorTarget.x - fouler.x, actorTarget.y - fouler.y),
				Math.hypot(victimTarget.x - victim.x, victimTarget.y - victim.y));
			const crowding = Object.values(state.lineups).flat()
				.filter((other) => ![foul.action.personId, foul.action.foulDrawnPersonId].includes(other))
				.reduce((cost, other) => cost + Math.max(0, 4 - Math.hypot(
					state.positions[other].x - target.x, state.positions[other].y - target.y)) ** 2, 0);
			return { receiverId: id, target, landing, actorTouch, victimTouch, actorTarget, victimTarget, travel,
				cost: legal ? travel + crowding + Math.max(0, 8 - length) * 4 : Infinity };
		}).sort((a, b) => a.cost - b.cost);
	const plan = candidates.find((candidate) => Number.isFinite(candidate.cost));
	if (!plan) {
		return false;
	}
	const fromActor = { ...fouler };
	const fromVictim = { ...victim };
	const length = Math.hypot(plan.target.x - origin.x, plan.target.y - origin.y);
	const { landing, actorTouch, victimTouch } = plan;
	const flight = Math.max(0.35, length / 36,
		0.18 + Math.max(Math.hypot(actorTouch.x - fouler.x, actorTouch.y - fouler.y),
			Math.hypot(victimTouch.x - victim.x, victimTouch.y - victim.y)) / 8);
	const duration = flight + Math.max(0.45,
		Math.hypot(plan.actorTarget.x - actorTouch.x, plan.actorTarget.y - actorTouch.y) / 8,
		Math.hypot(plan.victimTarget.x - victimTouch.x, plan.victimTarget.y - victimTouch.y) / 8);
	plan.foulerId = foul.action.personId;
	plan.victimId = foul.action.foulDrawnPersonId;
	plan.deflectorId = foul.action.teamId === scene.attackTeam ? foul.action.foulDrawnPersonId : foul.action.personId;
	plan.origin = origin;
	scene.looseBallPlan = plan;
	state.ball.dribble = false;
	releaseBall(state);
	state.ball.z = origin.z;
	record(0.01);
	plan.releaseAt = scene.frames.at(-1).time;
	const move = (elapsed) => {
		const beforeTouch = elapsed <= flight;
		const progress = beforeTouch ? Math.max(0, (elapsed - 0.18) / (flight - 0.18))
			: (elapsed - flight) / (duration - flight);
		for (const [player, from, to] of beforeTouch
			? [[fouler, fromActor, actorTouch], [victim, fromVictim, victimTouch]]
			: [[fouler, actorTouch, plan.actorTarget], [victim, victimTouch, plan.victimTarget]]) {
			player.x = from.x + (to.x - from.x) * progress;
			player.y = from.y + (to.y - from.y) * progress;
		}
	};
	// An uncredited defensive touch ends team control without inventing a controlled steal.
	flyBall(state, record, landing, badPass ? 0.65 : 0.2, flight, 0, (progress) => move(progress * flight));
	plan.looseAt = scene.frames.at(-1).time;
	const bounceDuration = duration - flight;
	const floor = { x: landing.x + (plan.target.x - landing.x) * 0.4,
		y: landing.y + (plan.target.y - landing.y) * 0.4, z: 0 };
	flyBall(state, record, floor, 0, bounceDuration * 0.4, 0,
		(progress) => move(flight + progress * bounceDuration * 0.4));
	flyBall(state, record, plan.target, 0.45, bounceDuration * 0.6, 0,
		(progress) => move(flight + (0.4 + progress * 0.6) * bounceDuration));
	plan.endAt = scene.frames.at(-1).time;
	return true;
}

function animateSteal(state, scene, stealerId, direction, record) {
	const defender = state.positions[stealerId];
	const passer = state.positions[state.ball.owner];
	const origin = passer ? { x: passer.x + 1, y: passer.y + 0.8 } : { ...state.ball };
	const intercepted = scene.action.subType === "bad pass" || scene.action.descriptor === "bad pass";
	let receiverId = null;
	let target = { x: origin.x + direction * 1.5, y: origin.y + 0.7 };
	if (intercepted) {
		const candidates = state.lineups[scene.attackTeam].filter((id) => id !== state.ball.owner).map((id) => {
			const receiver = state.positions[id];
			const dx = receiver.x + 1 - origin.x;
			const dy = receiver.y + 0.8 - origin.y;
			const length = Math.hypot(dx, dy);
			const earliest = Math.min(0.6, Math.max(0.3, 7 / (length || 1)));
			const fraction = Math.max(earliest, Math.min(0.8,
				((defender.x + 1 - origin.x) * dx + (defender.y + 0.8 - origin.y) * dy) / (length ** 2 || 1)));
			const point = { x: origin.x + dx * fraction - 1, y: origin.y + dy * fraction - 0.8 };
			return {
				id,
				point,
				length,
				cost: Math.hypot(point.x - defender.x, point.y - defender.y) * 2 +
					length * 0.1 + Math.max(0, 6 - length) * 3 + Math.max(0, length - 35),
			};
		});
		const passingLanes = candidates.filter((candidate) => candidate.length >= 12);
		const best = (passingLanes.length ? passingLanes : candidates).sort((a, b) => a.cost - b.cost)[0];
		receiverId = best.id;
		target = best.point;
	}
	target.x = Math.max(1, Math.min(93, target.x));
	target.y = Math.max(1, Math.min(49, target.y));
	const from = { x: defender.x, y: defender.y };
	const distance = Math.hypot(target.x - from.x, target.y - from.y);
	const remaining = Math.min(2.5, distance);
	const fraction = distance > 0 ? (distance - remaining) / distance : 0;
	const staging = { x: from.x + (target.x - from.x) * fraction, y: from.y + (target.y - from.y) * fraction };
	const plan = {
		kind: intercepted ? "interception" : "strip",
		stealerId,
		receiverId,
		approachAt: scene.frames.at(-1).time,
		origin,
		target: { ...target },
	};
	scene.stealPlan = plan;
	state.ball.dribble = !intercepted;
	const dx = staging.x - from.x;
	const dy = staging.y - from.y;
	const travel = Math.hypot(dx, dy);
	const passerX = origin.x - 1;
	const passerY = origin.y - 0.8;
	const nearest = Math.max(0, Math.min(1,
		((passerX - from.x) * dx + (passerY - from.y) * dy) / (travel ** 2 || 1)));
	const clearance = Math.hypot(from.x + dx * nearest - passerX, from.y + dy * nearest - passerY);
	const side = Math.sign((passerX - from.x) * -dy + (passerY - from.y) * dx) || 1;
	const normal = { x: side * dy / (travel || 1), y: -side * dx / (travel || 1) };
	let bend = nearest > 0 && nearest < 1 && clearance < 3 ? 4 : 0;
	for (const [axis, lower, upper] of [["x", 1, 93], ["y", 1, 49]]) {
		if (normal[axis] !== 0) {
			const room = normal[axis] > 0 ? upper - Math.max(from[axis], staging[axis])
				: Math.min(from[axis], staging[axis]) - lower;
			bend = Math.min(bend, Math.max(0, room / Math.abs(normal[axis])));
		}
	}
	const duration = Math.max(0.2, (travel + Math.PI * bend) / 9);
	const steps = Math.ceil(duration / 0.1);
	for (let i = 1; i <= steps; i++) {
		const progress = i / steps;
		const offset = -side * Math.sin(progress * Math.PI) * bend;
		defender.x = from.x + dx * progress - dy / (travel || 1) * offset;
		defender.y = from.y + dy * progress + dx / (travel || 1) * offset;
		record(duration / steps);
	}
	releaseBall(state);
	record(0.01);
	plan.releaseAt = scene.frames.at(-1).time;
	const ballTarget = { x: target.x + 1, y: target.y + 0.8, z: 0.5 };
	const flightTime = Math.max(0.25, Math.hypot(ballTarget.x - origin.x, ballTarget.y - origin.y) / 45, remaining / 9);
	flyBall(state, record, ballTarget, intercepted ? 0.6 : 0.15, flightTime, 0, (progress) => {
		defender.x = staging.x + (target.x - staging.x) * progress;
		defender.y = staging.y + (target.y - staging.y) * progress;
	});
	state.ball.owner = stealerId;
	state.possession = state.players.find((player) => player.id === stealerId).teamId;
	state.ball.dribble = false;
	record(0.01);
	plan.catchAt = scene.frames.at(-1).time;
}

function animateOutOfBoundsPass(state, scene, direction, record) {
	const passer = state.positions[state.ball.owner];
	const origin = { x: passer.x + 1, y: passer.y + 0.8, z: 0.5 };
	const candidates = [];
	for (const id of state.lineups[scene.attackTeam]) {
		if (id === state.ball.owner) {
			continue;
		}
		const receiver = state.positions[id];
		const dx = receiver.x + 1 - origin.x;
		const dy = receiver.y + 0.8 - origin.y;
		const distance = Math.hypot(dx, dy);
		if (distance <= 2.8) {
			continue;
		}
		// Offset the aim point so the pass line, not just its endpoint, clears the hand by 2.8 feet.
		const lateral = 2.8 * distance / Math.sqrt(distance ** 2 - 2.8 ** 2);
		for (const side of [-1, 1]) {
			// Miss the receiving hand laterally, then continue along the same pass line.
			const near = {
				x: receiver.x + 1 - dy / distance * side * lateral,
				y: receiver.y + 0.8 + dx / distance * side * lateral,
			};
			const vx = near.x - origin.x;
			const vy = near.y - origin.y;
			const scale = Math.min(
				vx > 0 ? (95 - origin.x) / vx : vx < 0 ? (-1 - origin.x) / vx : Infinity,
				vy > 0 ? (51 - origin.y) / vy : vy < 0 ? (-1 - origin.y) / vy : Infinity,
			);
			if (scale <= distance ** 2 / (vx ** 2 + vy ** 2)) {
				continue;
			}
			const target = { x: origin.x + vx * scale, y: origin.y + vy * scale, z: 0 };
			const length = Math.hypot(vx, vy) * scale;
			let cost = distance + (length - distance) * 0.8 + Math.max(0, distance - 32) * 3;
			if ((origin.x - 47) * direction >= 0 && (target.x - 47) * direction < 0) {
				cost += 1000;
			}
			for (const defender of Object.keys(scene.matchups)) {
				const position = state.positions[defender];
				const fraction = ((position.x - origin.x) * vx + (position.y - origin.y) * vy) / (vx * vx + vy * vy);
				if (
					fraction > 0.1 && fraction < scale &&
					Math.hypot(position.x - origin.x - vx * fraction, position.y - origin.y - vy * fraction) < 2.5
				) {
					cost += 30;
				}
			}
			candidates.push({ receiverId: id, target, cost, duration: 0.35 + length / 60 });
		}
	}
	const plan = candidates.sort((a, b) => a.cost - b.cost)[0];
	scene.missedPass = { receiverId: plan.receiverId, releaseAt: scene.frames.at(-1).time };
	state.ball.dribble = false;
	flyBall(state, record, plan.target, 0.6, plan.duration);
	scene.missedPass.outAt = scene.frames.at(-1).time;
}

function prepareOffensiveAction(state, scene, record, direction) {
	const style = scene.shotStyle;
	const rollFinish = Boolean(style && ["layup", "dunk"].includes(style.family) && scene.action.assistPersonId);
	if (!style || scene.transitionPlan || scene.immediateReboundFinish || scene.formation.backcourt ||
		scene.action.blockPersonId || scene.andOneFoul || style.tip || style.putback || style.alleyOop ||
		style.running || style.cutting || style.pullup || style.stepBack || style.fadeaway || style.turnaround ||
		(style.family !== "jump" && !scene.driveStart && !rollFinish) || scene.liveSeconds < 6 ||
		scene.preparationWait < 1 || (Math.hypot(scene.shotPoint.x - scene.hoop.x, scene.shotPoint.y - 25) < 17 && !scene.driveStart && !rollFinish)) {
		return false;
	}
	const start = scene.frames.at(-1).time;
	const protectedIds = [...new Set([scene.reboundMove?.id, scene.continuationMove?.playerId,
		...(scene.laneExits ?? []).map((move) => move.id)])]
		.filter((id) => id && id !== scene.action.personId);
	const available = scene.preparationWait + (scene.driveStart ? 0 : 1.1);
	const clockScale = scene.liveSeconds / Math.max(1, start - (scene.liveAt ?? 0) + available + 0.37);
	const plan = planOffensiveAction({ positions: state.positions, lineup: state.lineups[scene.attackTeam],
		matchups: scene.matchups, owner: state.ball.owner, shooter: scene.action.personId,
		assister: scene.action.assistPersonId, hoop: scene.hoop, direction,
		finish: rollFinish ? scene.shotPoint : scene.driveStart ?? scene.shotPoint, available, clockScale,
		protectedIds, players: state.players, movingFinish: Boolean(scene.driveStart || rollFinish), rimFinish: rollFinish, variation: scene.action.actionNumber,
		forecast: (id, time) => preparationPosition(state, scene, id, start + time) });
	if (!plan) {
		return false;
	}
	delete scene.arrivalMove;
	scene.spacingMoves.length = 0;
	scene.laneExits = (scene.laneExits ?? []).filter((move) => move.id !== scene.action.personId);
	scene.offensivePlan = { ...plan, startAt: start, endAt: start + plan.duration };
	scene.offensivePlanActive = true;
	for (const sample of plan.samples) {
		for (const [id, point] of Object.entries(sample.positions)) {
			Object.assign(state.positions[id], { x: point.x, y: point.y });
		}
		state.ball = sample.ball.owner
			? { ...state.ball, owner: sample.ball.owner, dribble: sample.ball.dribble, flight: false }
			: { ...sample.ball };
		record(start + sample.time - scene.frames.at(-1).time);
	}
	delete scene.offensivePlanActive;
	Object.assign(scene.matchups, plan.matchups);
	Object.assign(state.matchups, plan.matchups);
	// Retain decisions and timestamps, not the duplicate simulation snapshots.
	delete scene.offensivePlan.samples;
	scene.preparationWait = plan.duration;
	if (!scene.driveStart || rollFinish) {
		const last = plan.passes.at(-1);
		if (last?.to === scene.action.personId) {
			scene.shotPassAt = start + last.releaseAt;
			scene.catchAt = start + last.catchAt;
		}
		scene.preparedCatch = true;
	}
	return true;
}

function pacePreparation(state, scene, time, finishDuration, record, direction) {
	if (scene.transitionPlan) {
		scene.preparationWait = 0;
		scene.preparationAt = time;
		return;
	}
	// Compress live time while preserving the minimum time needed for the recorded finish.
	const budget = scene.shotClockPressure
		? Math.min(24, scene.liveSeconds * 0.85)
		: scene.transitionRuns?.length && scene.liveSeconds >= 12
		? Math.min(14, scene.liveSeconds * 0.65)
		: scene.shotPoint ? Math.min(14, scene.liveSeconds * 0.7)
		: Math.min(12, scene.liveSeconds * 0.5);
	const elapsed = time - (scene.liveAt ?? 0);
	scene.preparationWait = Math.max(0, budget - elapsed - finishDuration);
	if (scene.stagedEntry) {
		const player = state.positions[scene.action.personId];
		const target = scene.waitingEntry ?? scene.shotEntry;
		const distance = Math.hypot(target.x - player.x, target.y - player.y);
		const duration = Math.max(0.8, distance / 5);
		if (scene.preparationWait >= duration + 0.5) {
			scene.arrivalMove = { id: scene.action.personId, from: { ...player },
				x: target.x, y: target.y, duration,
				startAt: time + scene.preparationWait - duration - 0.15 };
		} else {
			Object.assign(player, target);
			record(duration, true);
			time += duration;
			scene.preparationWait = Math.max(0, scene.preparationWait - duration);
			delete scene.stagedEntry;
		}
	}
	if (scene.reboundMove) {
		scene.reboundMove.startAt = time;
		scene.preparationWait = Math.max(scene.preparationWait, scene.reboundMove.duration + 0.15);
	}
	scene.preparationAt = time;
	if (scene.shotPoint && scene.preparationWait > 0.5) {
		scene.laneExits ??= [];
		scene.laneExits.push(...state.lineups[scene.attackTeam].filter((id) =>
			id !== scene.arrivalMove?.id && id !== scene.reboundMove?.id && id !== scene.continuationMove?.playerId &&
			isInOffensiveLane(state.positions[id], direction)
		).map((id) => {
			const from = { ...state.positions[id] };
			const target = getLaneWaitingPoint(from, direction);
			return { id, from, ...target, startAt: time,
				duration: Math.max(0.3, Math.hypot(target.x - from.x, target.y - from.y) * 1.5 / 8) };
		}));
	}
	const spacingMoves = scene.spacingMoves ?? [];
	// A staged receiving entry may already have completed a small spacing adjustment.
	for (let i = spacingMoves.length - 1; i >= 0; i--) {
		const move = spacingMoves[i];
		const position = state.positions[move.id];
		if (Math.hypot(move.x - position.x, move.y - position.y) < 0.1) {
			spacingMoves.splice(i, 1);
		}
	}
	if (scene.preparationWait >= 3) {
		spacingMoves.forEach((move, index) => {
			move.startAt = time + index / spacingMoves.length * scene.preparationWait * 0.25;
			move.duration = scene.preparationWait * 0.65;
			move.from = { ...state.positions[move.id] };
		});
	}
	if (prepareOffensiveAction(state, scene, record, direction)) {
		return;
	}
	if (scene.preparationWait > 0) {
		state.ball.dribble = Boolean(state.ball.owner);
		record(Math.min(0.01, scene.preparationWait));
		const remaining = Math.max(0, scene.preparationWait - 0.01);
		if (remaining < 3 || !state.ball.owner) {
			if (remaining > 0) {
				record(remaining);
			}
			return;
		}
		if (remaining >= 4 && circulateBall(state, scene, remaining, record)) {
			return;
		}
		const owner = state.ball.owner;
		const carrier = state.positions[owner];
		const origin = { ...carrier };
		const defender = Number(Object.keys(scene.matchups).find((id) => scene.matchups[id] === owner));
		// Let a trailing matchup arrive before adding an optional lateral probe.
		if (Math.hypot(state.positions[defender].x - carrier.x, state.positions[defender].y - carrier.y) >= 4.5) {
			record(remaining);
			return;
		}
		const occupied = Object.entries(state.positions).filter(([id, position]) =>
			position.opacity === 1 && Number(id) !== owner && Number(id) !== defender
		).map(([, position]) => position);
		occupied.push(...spacingMoves.map((move) => ({ x: move.x, y: move.y })));
		if (scene.continuationMove) {
			occupied.push(scene.continuationMove.target);
		}
		const finish = scene.shotPoint ?? scene.formation.foulPlan?.point;
		if (finish && scene.formation.shooterId !== owner) {
			occupied.push(finish);
		}
		const side = origin.y < 25 ? 1 : -1;
		const phase = Math.min(2.5, remaining * 0.55);
		// One lateral probe creates a new passing angle; the remaining time is a read/hold.
		const target = [1, -1, 0.5, -0.5].map((scale) => ({
			x: Math.max(
				scene.formation.backcourt && direction === -1 ? 49 : direction === 1 && origin.x >= 47 ? 47 : 2,
				Math.min(
					scene.formation.backcourt && direction === 1 ? 45 : direction === -1 && origin.x <= 47 ? 47 : 92,
					origin.x - direction * 2,
				),
			),
			y: Math.max(3, Math.min(47, origin.y + side * 4 * scale)),
		})).find((point) =>
			Math.hypot(point.x - carrier.x, point.y - carrier.y) >= 1 &&
			!isInOffensiveLane(point, direction) &&
			occupied.every((other) =>
				[0.25, 0.5, 0.75, 1].every((fraction) =>
					Math.hypot(
						carrier.x + (point.x - carrier.x) * fraction - other.x,
						carrier.y + (point.y - carrier.y) * fraction - other.y,
					) >= Math.min(4, Math.hypot(carrier.x - other.x, carrier.y - other.y))
				)
			)
		);
		scene.dribbleRoute = { owner, start: time + 0.01, end: time + scene.preparationWait, points: [] };
		if (target) {
			Object.assign(carrier, target);
		}
		record(phase);
		scene.dribbleRoute.points.push({ x: carrier.x, y: carrier.y });
		record(remaining - phase);
		if (!scene.dribbleRoute.points.some((point) => Math.hypot(point.x - origin.x, point.y - origin.y) >= 1)) {
			delete scene.dribbleRoute;
		}
	}
}

function planReboundSetup(state, scene, rebounderId, continuation, direction) {
	// Establish rebounding position without anticipating the future bounce location.
	if (
		scene.transitionPlan || !rebounderId || scene.formation.backcourt || scene.kind === "heave" ||
		scene.shotStyle.tip || scene.shotStyle.putback ||
		[scene.action.personId, scene.action.assistPersonId, state.ball.owner, continuation?.playerId]
			.includes(rebounderId) ||
		!state.lineups[scene.attackTeam].includes(rebounderId)
	) {
		return;
	}
	const from = { ...state.positions[rebounderId] };
	const hoop = scene.hoop;
	if (Math.hypot(from.x - hoop.x, from.y - hoop.y) <= 12) {
		return;
	}
	const occupied = state.lineups[scene.attackTeam].filter((id) => id !== rebounderId)
		.map((id) => state.positions[id]);
	occupied.push(scene.shotPoint, scene.shotEntry ?? scene.shotPoint);
	if (scene.waitingEntry) {
		occupied.push(scene.waitingEntry);
	}
	for (const point of [...occupied]) {
		if (isInOffensiveLane(point, direction)) {
			occupied.push(getLaneWaitingPoint(point, direction));
		}
	}
	const passer = state.positions[scene.action.assistPersonId ?? state.ball.owner];
	const lane = [passer, scene.shotEntry ?? scene.shotPoint];
	if (continuation) {
		occupied.push(continuation.target);
	}
	const candidates = [];
	for (const radius of [8, 10, 12]) {
		for (let angle = -Math.PI / 2; angle <= Math.PI / 2; angle += Math.PI / 12) {
			const target = { x: hoop.x - direction * Math.cos(angle) * radius, y: hoop.y + Math.sin(angle) * radius };
			if (isInOffensiveLane(target, direction)) {
				continue;
			}
			const laneX = lane[1].x - lane[0].x;
			const laneY = lane[1].y - lane[0].y;
			const along = Math.max(
				0,
				Math.min(
					1,
					((target.x - lane[0].x) * laneX +
						(target.y - lane[0].y) * laneY) / (laneX ** 2 + laneY ** 2 || 1),
				),
			);
			if (Math.hypot(target.x - lane[0].x - laneX * along, target.y - lane[0].y - laneY * along) < 5) {
				continue;
			}
			// A single outside waypoint can preserve a route when retained transition positions block the direct path.
			for (const waypoint of [null, { x: from.x, y: from.y < 25 ? 5 : 45 }]) {
				const points = waypoint ? [from, waypoint, target] : [from, target];
				let length = 0;
				let blocked = false;
				for (let i = 1; i < points.length; i++) {
					const a = points[i - 1];
					const b = points[i];
					const dx = b.x - a.x;
					const dy = b.y - a.y;
					const segment = Math.hypot(dx, dy);
					length += segment;
					blocked ||= occupied.some((point) => {
						const u = Math.max(0, Math.min(1,
							((point.x - a.x) * dx + (point.y - a.y) * dy) / (segment ** 2 || 1)));
						const clearance = Math.min(5, Math.hypot(from.x - point.x, from.y - point.y));
						return Math.hypot(a.x + dx * u - point.x, a.y + dy * u - point.y) < clearance - 0.01;
					});
				}
				if (!blocked && (!waypoint || Math.abs(waypoint.y - from.y) >= 1)) {
					candidates.push({ target, waypoint, length, cost: length + radius * 0.4 + (waypoint ? 6 : 0) });
				}
			}
		}
	}
	const best = candidates.sort((a, b) => a.cost - b.cost)[0];
	if (best) {
		scene.reboundMove = {
			id: rebounderId,
			from,
			waypoint: best.waypoint,
			x: best.target.x,
			y: best.target.y,
			duration: Math.max(0.8, best.length * 1.5 / 8),
			startAt: null,
		};
	}
}

function prepareFreeThrow(state, scene, direction, deadAfterSeries) {
	const shooterId = scene.action.personId;
	const ranked = (teamId) => {
		const players = state.lineups[teamId].map((id) => state.players.find((player) => player.id === id));
		return players.filter((player) => player.id !== shooterId).sort((a, b) =>
			getInteriorScore(b, players) - getInteriorScore(a, players)
		).map((player) => player.id);
	};
	const offense = ranked(scene.action.teamId);
	const defense = ranked(Object.keys(state.lineups).map(Number).find((id) => id !== scene.action.teamId));
	const lane = deadAfterSeries ? [] : [defense[0], defense[1], offense[0], offense[1], defense[2]];
	const outside = [...offense, ...defense].filter((id) => !lane.includes(id));
	const courtX = (x) => direction === 1 ? x : 94 - x;
	Object.assign(state.positions[shooterId], { x: courtX(75), y: 25 });
	scene.freeThrowLane = lane;
	lane.forEach((id, slot) => {
		Object.assign(state.positions[id], {
			x: courtX(86.5 - Math.floor(slot / 2) * 3),
			y: slot % 2 ? 34.5 : 15.5,
		});
	});
	outside.forEach((id, slot) => {
		Object.assign(state.positions[id], {
			x: courtX(62 - Math.floor(slot / 4) * 4),
			y: 7 + slot % 4 * 12,
		});
	});
	// Find the opponent first, then turn inward; neither stage targets the future bounce.
	scene.freeThrowMoves = [];
	if (!deadAfterSeries && scene.finalFreeThrow) {
		lane.forEach((id, slot) => {
			const side = slot % 2 ? 1 : -1;
			const depth = Math.floor(slot / 2);
			const contact = { x: courtX(85.4 - depth * 2.4), y: 25 + side * (depth === 1 ? 7.2 : 6.5) };
			const target = { x: courtX(85 - depth * 2.4), y: 25 + side * (depth === 1 ? 4.7 : 3.5) };
			scene.freeThrowMoves.push(
				{ id, from: { ...state.positions[id] }, ...contact, startAt: 0, duration: 0.4 },
				{ id, from: contact, ...target, startAt: 0.4, duration: 0.4 },
			);
		});
	}
}

function animateTeamReboundOut(state, scene, replay, record) {
	const rebound = scene.reboundContinuous ? replay.scenes[scene.reboundSceneIndex] : null;
	if (!rebound || rebound.action.personId || rebound.action.qualifiers?.includes("deadball") ||
		rebound.rules.after.phase !== "throw-in") {
		return false;
	}
	const next = replay.scenes.slice(scene.reboundSceneIndex + 1).find((item) => item.kind !== "substitution");
	if (next?.action.period !== rebound.action.period || !next.rules.requiresPlay ||
		next.rules.offense !== rebound.action.teamId || next.rules.buildupRestart !== "sideline" ||
		!["2pt", "3pt", "heave", "turnover"].includes(next.kind)) {
		return false;
	}
	// Continue the rim/block deflection itself, before any floor landing or rebound annotation.
	const point = [
		{ x: -1.5, y: state.ball.y }, { x: 95.5, y: state.ball.y },
		{ x: state.ball.x, y: -1.5 }, { x: state.ball.x, y: 51.5 },
	].sort((a, b) => Math.hypot(a.x - state.ball.x, a.y - state.ball.y) -
		Math.hypot(b.x - state.ball.x, b.y - state.ball.y))[0];
	const plan = { point, source: "inferred-team-rebound", actionNumber: rebound.action.actionNumber,
		teamId: rebound.action.teamId };
	scene.assumedOutOfBounds = plan;
	rebound.assumedOutOfBounds = plan;
	next.assumedInbound = plan;
	flyBall(state, record, { ...point, z: 0 }, 1.2,
		Math.max(0.6, Math.hypot(point.x - state.ball.x, point.y - state.ball.y) / 18));
	state.ball.flight = false;
	return true;
}

function prepareRebound(replay, scene, index, state) {
	const previous = replay.scenes[scene.reboundShotIndex];
	const id = scene.action.personId;
	if (!id || !scene.reboundContinuous) {
		return;
	}
	const reactionAt = previous.eventAt;
	const startFrame = previous.frames.find((frame) => frame.time >= reactionAt);
	const start = startFrame.time;
	const end = previous.frames.at(-1).time;
	const origin = startFrame.players.find((player) => player.id === id);
	const target = { x: state.ball.x, y: state.ball.y };
	// The rim/block outcome starts the catch route; the buildup only established general position.
	previous.reboundRun = { id, from: { ...origin }, x: target.x, y: target.y, startAt: start, duration: end - start };
	const offensive = scene.action.subType === "offensive" && ["2pt", "3pt"].includes(previous.kind) &&
		!scene.action.qualifiers?.includes("deadball");
	const defenderId = offensive
		? Number(Object.keys(previous.matchups).find((defender) => previous.matchups[defender] === id))
		: null;
	const pressure = scene.reboundPressure ?? (defenderId ? { defenderId } : null);
	if (pressure) {
		const defender = startFrame.players.find((player) => player.id === pressure.defenderId);
		const direction = previous.hoop.x > 47 ? -1 : 1;
		const radius = Math.hypot(previous.hoop.x - target.x, previous.hoop.y - target.y);
		const point = offensive
			? { x: target.x + (radius > 0 ? (previous.hoop.x - target.x) / radius : direction) * 2.8,
				y: target.y + (previous.hoop.y - target.y) / (radius || 1) * 2.8 }
			: { x: target.x + direction * 3.4, y: target.y + (defender.y < target.y ? -1.6 : 1.6) };
		const distance = Math.hypot(point.x - defender.x, point.y - defender.y);
		const fraction = Math.min(1, (end - start) * 8 / 1.5 / (distance || 1));
		// React to the rim outcome; never reserve the future catch point before the miss.
		previous.pressureRun = { id: pressure.defenderId, from: { ...defender },
			x: defender.x + (point.x - defender.x) * fraction,
			y: defender.y + (point.y - defender.y) * fraction, startAt: start, duration: end - start };
	}
	const next = replay.scenes[index + 1];
	if (offensive && Math.hypot(previous.hoop.x - target.x, previous.hoop.y - target.y) <= 12 &&
		next?.rules.requiresPlay && !next.rules.buildupRestart && next.liveSeconds >= 4 &&
		next.action.period === scene.action.period && next.rules.offense === scene.action.teamId &&
		next.action.personId !== id && !getShotStyle(next.action).putback && !getShotStyle(next.action).alleyOop &&
		!getShotStyle(next.action).tip) {
		const helper = Object.keys(previous.matchups).map(Number).filter((other) => other !== defenderId)
			.map((other) => ({ player: startFrame.players.find((player) => player.id === other) }))
			.map(({ player }) => ({ player, distance: Math.hypot(player.x - target.x, player.y - target.y) }))
			.filter((candidate) => candidate.distance >= 5 && candidate.distance <= 14)
			.sort((a, b) => a.distance - b.distance)[0];
		if (helper) {
			const side = helper.player.y < target.y ? -1 : 1;
			const point = { x: target.x + (previous.hoop.x > 47 ? 1 : -1) * 1.5, y: target.y + side * 3.4 };
			const distance = Math.hypot(point.x - helper.player.x, point.y - helper.player.y);
			const fraction = Math.min(1, (end - start) * 8 / 1.5 / distance);
			previous.reboundHelpRun = { id: helper.player.id, from: { ...helper.player },
				x: helper.player.x + (point.x - helper.player.x) * fraction,
				y: helper.player.y + (point.y - helper.player.y) * fraction, startAt: start, duration: end - start };
			scene.postReboundHelp = { defenderId: helper.player.id, owner: id, side, target: point };
		}
	}
	for (const frame of previous.frames) {
		if (frame.time <= start) {
			continue;
		}
		const fraction = Math.min(1, (frame.time - start) / (end - start));
		const smooth = fraction * fraction * (3 - 2 * fraction);
		for (const move of [previous.reboundRun, previous.pressureRun, previous.reboundHelpRun].filter(Boolean)) {
			const player = frame.players.find((player) => player.id === move.id);
			player.x = move.from.x + (move.x - move.from.x) * smooth;
			player.y = move.from.y + (move.y - move.from.y) * smooth;
		}
	}
	for (const between of replay.scenes.slice(scene.reboundShotIndex + 1, index)) {
		for (const frame of between.frames) {
			Object.assign(frame.players.find((player) => player.id === id), target);
			for (const move of [previous.pressureRun, previous.reboundHelpRun].filter(Boolean)) {
				Object.assign(frame.players.find((player) => player.id === move.id), { x: move.x, y: move.y });
			}
		}
	}
	Object.assign(state.positions[id], target);
	for (const move of [previous.pressureRun, previous.reboundHelpRun].filter(Boolean)) {
		Object.assign(state.positions[move.id], { x: move.x, y: move.y });
	}
	scene.reboundApproach = { sceneIndex: scene.reboundShotIndex, start, end, playerId: id, target };
}

// WABC Level 2, Team 1.1.2 and 2.1.5: protect the rim, then pass out of post pressure.
function prepareReboundKickOut(state, scene, rebound, direction, record) {
	const owner = state.ball.owner;
	if (rebound?.kind !== "rebound" || rebound.action.subType !== "offensive" ||
		!rebound.reboundContinuous || rebound.action.qualifiers?.includes("deadball") ||
		rebound.action.personId !== owner || rebound.action.teamId !== scene.attackTeam ||
		rebound.action.period !== scene.action.period || scene.liveSeconds < 4 ||
		scene.action.personId === owner || scene.shotStyle?.tip || scene.shotStyle?.putback || scene.shotStyle?.alleyOop) {
		return;
	}
	const origin = state.positions[owner];
	const hoop = { x: direction === 1 ? 88.75 : 5.25, y: 25 };
	const radius = Math.hypot(origin.x - hoop.x, origin.y - hoop.y);
	const defenders = Object.keys(scene.matchups).map(Number);
	const protector = defenders.find((id) => {
		const player = state.positions[id];
		return Math.hypot(player.x - origin.x, player.y - origin.y) <= 4.5 &&
			Math.hypot(player.x - hoop.x, player.y - hoop.y) < radius;
	});
	if (radius > 12 || !protector) {
		return;
	}
	// A nearby perimeter defender can dig down; the pass releases that defender to recover.
	const helper = rebound.postReboundHelp
		? { id: rebound.postReboundHelp.defenderId,
			distance: Math.hypot(state.positions[rebound.postReboundHelp.defenderId].x - origin.x,
				state.positions[rebound.postReboundHelp.defenderId].y - origin.y) }
		: defenders.filter((id) => id !== protector && scene.matchups[id] !== owner)
		.map((id) => ({ id, distance: Math.hypot(state.positions[id].x - origin.x, state.positions[id].y - origin.y) }))
		.filter((candidate) => candidate.distance >= 5 && candidate.distance <= 14)
		.sort((a, b) => a.distance - b.distance)[0];
	state.ball.dribble = false;
	state.ball.flight = false;
	if (helper) {
		scene.postHelp = { defenderId: helper.id, owner, side: state.positions[helper.id].y < origin.y ? -1 : 1 };
		const duration = Math.max(0.18, Math.min(0.9, (helper.distance - 3.4) / 12 + 0.16));
		for (let step = 0; step < 4; step++) {
			record(duration / 4);
		}
	}
	const intended = scene.action.assistPersonId || scene.action.personId;
	const candidates = [];
	for (const id of state.lineups[scene.attackTeam].filter((id) => id !== owner)) {
		const from = state.positions[id];
		for (const [dx, dy] of [[0, 0], [0, -5], [0, 5], [-direction * 5, 0]]) {
			const point = { x: from.x + dx, y: from.y + dy };
			if (point.x < 2 || point.x > 92 || point.y < 3 || point.y > 47 ||
				isInOffensiveLane(point, direction) || Math.hypot(point.x - hoop.x, point.y - hoop.y) < 12 ||
				Object.values(state.lineups).flat().filter((other) => other !== id).some((other) =>
					[0.25, 0.5, 0.75, 1].some((fraction) => Math.hypot(
						from.x + dx * fraction - state.positions[other].x,
						from.y + dy * fraction - state.positions[other].y) < 2.8))) {
				continue;
			}
			const cost = getPassCost(origin, point, defenders.map((id) => state.positions[id])) +
				Math.hypot(dx, dy) * 0.5 - (id === intended ? 0.5 : 0);
			if (Number.isFinite(cost)) {
				candidates.push({ id, point, cost });
			}
		}
	}
	candidates.sort((a, b) => a.cost - b.cost);
	if (!candidates.length) {
		return;
	}
	const receiverId = candidates[0].id;
	const receiver = state.positions[receiverId];
	const from = { ...receiver };
	const point = candidates[0].point;
	const duration = Math.max(0.18, Math.hypot(point.x - from.x, point.y - from.y) * 1.5 / 12);
	for (let step = 1; step <= 4; step++) {
		receiver.x = from.x + (point.x - from.x) * step / 4;
		receiver.y = from.y + (point.y - from.y) * step / 4;
		record(duration / 4);
	}
	if (!Number.isFinite(getPassCost(origin, receiver, defenders.map((id) => state.positions[id])))) {
		return;
	}
	releaseBall(state);
	record(0.01);
	const releaseAt = scene.frames.at(-1).time;
	flyBall(state, record, { x: receiver.x + 1, y: receiver.y + 0.8, z: 0.5 }, 0.6,
		Math.max(0.35, Math.hypot(receiver.x - origin.x, receiver.y - origin.y) / 45));
	state.ball.owner = receiverId;
	state.ball.dribble = false;
	record(0.01);
	scene.reboundKickOut = { from: owner, to: receiverId, protector, helper: helper?.id ?? null, releaseAt,
		catchAt: scene.frames.at(-1).time, source: "schematic-post-pressure" };
}

// WABC Level 1, Team 1.1.11 and 2.3.1: delay the outlet while the rebounder protects the ball.
function prepareReboundPressure(state, scene, direction, record) {
	const plan = scene.reboundPressure;
	const lineup = state.lineups[scene.attackTeam];
	const victim = state.positions[plan.rebounderId];
	const defender = state.positions[plan.defenderId];
	const origins = Object.fromEntries(Object.values(state.lineups).flat().map((id) => [id, { ...state.positions[id] }]));
	const side = victim.y < 25 ? -1 : 1;
	const targets = {};
	targets[plan.rebounderId] = { x: victim.x, y: Math.max(3, Math.min(47, victim.y + side * 2)) };
	targets[plan.defenderId] = { x: victim.x + direction * 3.4,
		y: targets[plan.rebounderId].y + (defender.y < victim.y ? -1.6 : 1.6) };
	const outletId = lineup.find((id) => id !== plan.rebounderId);
	for (const id of lineup.filter((id) => id !== plan.rebounderId)) {
		const from = origins[id];
		const point = id === outletId
			? { x: Math.max(8, Math.min(86, victim.x + direction * 9)), y: side < 0 ? 8 : 42 }
			: { x: Math.max(3, Math.min(91, from.x + direction * 8)), y: from.y };
		const fraction = Math.min(1, 12 / (Math.hypot(point.x - from.x, point.y - from.y) || 1));
		targets[id] = { x: from.x + (point.x - from.x) * fraction, y: from.y + (point.y - from.y) * fraction };
	}
	const defenders = Object.keys(scene.matchups).map(Number).filter((id) => id !== plan.defenderId);
	const safety = defenders.reduce((best, id) => origins[id].x * direction > origins[best].x * direction ? id : best);
	for (const id of defenders) {
		const from = origins[id];
		const opponent = targets[scene.matchups[id]];
		const point = id === safety ? { x: direction === 1 ? 86 : 8, y: 25 }
			: { x: Math.max(2, Math.min(92, opponent.x + direction * 3.6)), y: opponent.y };
		const fraction = Math.min(1, 12 / (Math.hypot(point.x - from.x, point.y - from.y) || 1));
		targets[id] = { x: from.x + (point.x - from.x) * fraction, y: from.y + (point.y - from.y) * fraction };
	}
	let duration = 1.2;
	for (const [id, point] of Object.entries(targets)) {
		duration = Math.max(duration, Math.hypot(point.x - origins[id].x, point.y - origins[id].y) * 1.5 / 8);
		Object.assign(state.positions[id], point);
	}
	state.ball.dribble = false;
	state.ball.flight = false;
	plan.outletId = outletId;
	record(duration);
}

function planShootingFoul(scenes, index, position, hoop, direction, threePointRadius) {
	const action = scenes[index].action;
	let freeThrows = action.qualifiers?.includes("3freethrow")
		? 3
		: action.qualifiers?.includes("2freethrow")
		? 2
		: action.qualifiers?.includes("1freethrow")
		? 1
		: null;
	if (freeThrows === null) {
		for (let i = index + 1; i < scenes.length; i++) {
			const next = scenes[i].action;
			if (next.period !== action.period || next.clock !== action.clock || next.actionType === "foul") {
				break;
			}
			if (
				next.actionType === "freethrow" && next.personId === action.foulDrawnPersonId &&
				next.descriptor !== "technical" && !next.qualifiers?.includes("technical")
			) {
				freeThrows = Number(next.subType.match(/of ([123])$/)?.[1]) || null;
				break;
			}
		}
	}
	if (freeThrows === 1) {
		for (let i = index - 1; i >= 0; i--) {
			const previous = scenes[i].action;
			if (previous.period !== action.period || previous.clock !== action.clock) {
				break;
			}
			if (
				["2pt", "3pt"].includes(previous.actionType) && previous.personId === action.foulDrawnPersonId &&
				previous.shotResult === "Made"
			) {
				return { point: { x: previous.x * 0.94, y: previous.y * 0.5 }, freeThrows };
			}
		}
	}
	if (freeThrows !== 2 && freeThrows !== 3) {
		return { point: { x: position.x, y: position.y }, freeThrows };
	}
	const y = Math.max(freeThrows === 2 ? 4 : 2, Math.min(freeThrows === 2 ? 46 : 48, position.y));
	const offsetY = Math.abs(y - hoop.y);
	// Both leagues keep the corner line 22 feet from the basket's centerline.
	const boundary = offsetY >= 22 ? 0 : Math.sqrt(threePointRadius ** 2 - offsetY ** 2);
	const depth = (hoop.x - position.x) * direction;
	const targetDepth = freeThrows === 2
		? Math.max(1, Math.min(boundary - 1.5, depth))
		: Math.max(boundary + 1.5, Math.min(32, depth));
	return { point: { x: hoop.x - direction * targetDepth, y }, freeThrows };
}

function prepareShootingFoul(state, scene, replay, index, hoop, direction, record) {
	const shooterId = scene.action.foulDrawnPersonId;
	const shooter = state.positions[shooterId];
	const plan = scene.formation.foulActionNumber === scene.action.actionNumber
		? scene.formation.foulPlan
		: planShootingFoul(replay.scenes, index, shooter, hoop, direction, replay.league.threePointRadius);
	scene.foulPoint = { ...plan.point };
	scene.foulApproachAt = scene.frames.at(-1).time;
	if (plan.freeThrows === 1) {
		// The recorded basket already contains the and-one's approach and shot.
		Object.assign(shooter, plan.point);
		state.ball.owner = shooterId;
		state.ball.dribble = false;
		record(0.4);
		return;
	}
	const driving = plan.freeThrows === 2;
	const entry = driving ? { x: plan.point.x - direction * 7, y: plan.point.y } : plan.point;
	if (state.ball.owner !== shooterId) {
		const distance = Math.hypot(entry.x - shooter.x, entry.y - shooter.y);
		Object.assign(shooter, entry);
		record(Math.max(0.25, distance / 8));
		releaseBall(state);
		record(0.01);
		scene.foulPassAt = scene.frames.at(-1).time;
		flyBall(state, record, { x: shooter.x + 1, y: shooter.y + 0.8, z: 0.5 }, 0.6, 0.45);
		state.ball.owner = shooterId;
		record(0.01);
		scene.foulCatchAt = scene.frames.at(-1).time;
	}
	state.ball.dribble = true;
	record(0.01);
	scene.foulDriveAt = scene.frames.at(-1).time;
	const distance = Math.hypot(plan.point.x - shooter.x, plan.point.y - shooter.y);
	Object.assign(shooter, plan.point);
	record(Math.max(0.3, distance / 8));
	state.ball.dribble = false;
	record(0.01);
	scene.foulGatherAt = scene.frames.at(-1).time;
	record(0.15);
}

function leaveCourt(state, data, record) {
	if (state.breakPositions) {
		record(1.4);
		return;
	}
	releaseBall(state);
	landPlayers(state);
	state.breakPositions = structuredClone(state.positions);
	for (const team of data.teams) {
		state.lineups[team.id].forEach((id, slot) => {
			Object.assign(state.positions[id], { x: (team.home ? 59 : 15) + slot * 5, y: -5 });
		});
	}
	record(2);
	record(0.8);
}

function returnToCourt(state, record) {
	for (const id of Object.values(state.lineups).flat()) {
		Object.assign(state.positions[id], state.breakPositions[id]);
	}
	state.breakPositions = null;
	record(2);
}

function planJumpBall(action, state, data) {
	const winnerTeam = action.jumpBallWonPersonId
		? state.players.find((player) => player.id === action.jumpBallWonPersonId).teamId
		: action.jumpBallLostPersonId
		? otherTeam(data, state.players.find((player) => player.id === action.jumpBallLostPersonId).teamId)
		: action.teamId;
	const centerFor = (teamId) =>
		state.lineups[teamId].find((id) =>
			state.players.find((player) => player.id === id).position.split("-").includes("C")
		) ?? state.lineups[teamId][4];
	const winnerId = action.jumpBallWonPersonId ?? centerFor(winnerTeam);
	const loserId = action.jumpBallLostPersonId ?? centerFor(otherTeam(data, winnerTeam));
	const start = action.descriptor === "startperiod" ||
		((action.period === 1 || action.period > 4) &&
			clockSeconds(action.clock) === (action.period > 4 ? 300 : getLeague(data.gameId).periodSeconds));
	const local = !start && !["doubleviolation", "lodgedball", "challenge"].includes(action.descriptor);
	const recordedPosition = Number.isFinite(action.x) && Number.isFinite(action.y);
	const holder = state.positions[state.ball.owner];
	const originX = recordedPosition ? action.x * 0.94 : holder ? holder.x + 1 : state.ball.x;
	const center = {
		x: local
			? [19, 47, 75].reduce((closest, x) => Math.abs(x - originX) < Math.abs(closest - originX) ? x : closest)
			: 47,
		y: 25,
	};
	const receiverId = action.jumpBallRecoverdPersonId ?? state.lineups[action.teamId]
		.filter((id) => id !== winnerId && id !== loserId)
		.reduce((closest, id) =>
			Math.hypot(state.positions[id].x - center.x, state.positions[id].y - center.y) <
					Math.hypot(state.positions[closest].x - center.x, state.positions[closest].y - center.y)
				? id
				: closest
		);
	return {
		winnerId,
		loserId,
		receiverId,
		center,
		opening: start,
		direction: attackDirection(data, winnerTeam, action.period),
		winnerSource: action.jumpBallWonPersonId ? "recorded" : "schematic",
		loserSource: action.jumpBallLostPersonId ? "recorded" : "schematic",
		receiverSource: action.jumpBallRecoverdPersonId ? "recorded" : "schematic",
		positionSource: local
			? recordedPosition ? "recorded-nearest-circle" : "schematic-nearest-circle"
			: "center-circle",
	};
}

function positionTipOff(plan, state, data, period) {
	const receiverTeam = state.players.find((player) => player.id === plan.receiverId).teamId;
	const direction = attackDirection(data, receiverTeam, period);
	const receivers = state.lineups[receiverTeam].filter((id) => id !== plan.winnerId && id !== plan.loserId);
	const receiverIndex = receivers.indexOf(plan.receiverId);
	if (receiverIndex > 0) {
		receivers.splice(receiverIndex, 1);
		receivers.unshift(plan.receiverId);
	}
	const opponents = state.lineups[otherTeam(data, receiverTeam)]
		.filter((id) => id !== plan.winnerId && id !== plan.loserId);
	// Keep schematic variation stable across recompilation and seeking.
	let seed = (Number(data.gameId) + period * 31 + plan.receiverId) >>> 0;
	const vary = () => {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return seed / 4294967296;
	};
	const side = vary() < 0.5 ? -1 : 1;
	receivers.push(...receivers.splice(1, Math.floor(vary() * 3)));
	opponents.push(...opponents.splice(0, Math.floor(vary() * 4)));
	// Stagger the receiving team around the circle, with one player protecting each backcourt.
	const offsets = [
		[-10 - vary() * 3, -2 - vary() * 3],
		[-2 - vary() * 3, -8 - vary() * 2],
		[2 + vary() * 3, 8 + vary() * 2],
		[-16 - vary() * 5, 3 + vary() * 5],
	];
	receivers.forEach((id, slot) => {
		const [x, y] = offsets[slot];
		Object.assign(state.positions[id], { x: plan.center.x + x * direction, y: plan.center.y + y * side });
	});
	opponents.forEach((id, slot) => {
		const [x, y] = slot < 3 ? offsets[slot] : [13 + vary() * 5, -2 - vary() * 4];
		Object.assign(state.positions[id], {
			x: plan.center.x + (x + 2.8 + vary() * 1.2) * direction,
			y: plan.center.y + (y + (y < 0 ? -1 : 1) * (1.5 + vary() * 1.5)) * side,
		});
	});
}

function compileScene(replay, scene, index, state, data) {
	const action = scene.action;
	const liveFoul = scene.kind === "foul" && scene.rules.requiresPlay;
	const offense = scene.rules.offense ?? state.possession;
	if (scene.rules.requiresPlay) {
		state.restart = scene.rules.buildupRestart;
	}
	const direction = attackDirection(data, offense, action.period);
	const hoop = { x: direction === 1 ? 88.75 : 5.25, y: 25 };
	const matchups = {};
	const rebound = scene.reboundContinuous ? replay.scenes[scene.reboundSceneIndex] : null;
	const namedRebound = rebound?.action.personId;
	if (scene.kind === "rebound") {
		prepareRebound(replay, scene, index, state);
	}
	let time = 0;
	let followAttackers = false;
	const spacingMoves = [];
	scene.spacingMoves = spacingMoves;
	const contacts = new Set();
	const record = (delay, movement = false) => {
		if (scene.postReboundHelp) {
			const plan = scene.postReboundHelp;
			const player = state.positions[plan.defenderId];
			const distance = Math.hypot(plan.target.x - player.x, plan.target.y - player.y);
			const fraction = Math.min(1, delay * 8 / (distance || 1));
			player.x += (plan.target.x - player.x) * fraction;
			player.y += (plan.target.y - player.y) * fraction;
		}
		const arrival = scene.arrivalMove;
		if (arrival && scene.approachAt === undefined) {
			Object.assign(state.positions[arrival.id], preparationPosition(state, scene, arrival.id, time + delay));
		}
		if (scene.releaseAt === undefined && scene.stoppedAt === undefined) {
			for (const move of spacingMoves) {
				const position = state.positions[move.id];
				const distance = Math.hypot(move.x - position.x, move.y - position.y);
				if (move.duration) {
					const fraction = Math.max(0, Math.min(1, (time + delay - move.startAt) / move.duration));
					position.x = move.from.x + (move.x - move.from.x) * fraction;
					position.y = move.from.y + (move.y - move.from.y) * fraction;
				} else {
					const fraction = distance > 0 ? Math.min(1, delay * 5 / distance) : 0;
					position.x += (move.x - position.x) * fraction;
					position.y += (move.y - position.y) * fraction;
				}
			}
		}
		if (scene.reboundMove && scene.reboundMove.startAt !== null && scene.releaseAt === undefined) {
			Object.assign(state.positions[scene.reboundMove.id],
				preparationPosition(state, scene, scene.reboundMove.id, time + delay));
		}
		if (scene.releaseAt === undefined && scene.stoppedAt === undefined) {
			for (const move of scene.laneExits ?? []) {
				if (move.startAt !== null && time < move.startAt + move.duration &&
					(move.id !== action.personId || scene.approachAt === undefined)) {
					Object.assign(state.positions[move.id], preparationPosition(state, scene, move.id, time + delay));
				}
			}
		}
		const continuation = scene.continuationMove;
		if (continuation) {
			const fraction = Math.max(0, Math.min(1, (time + delay - continuation.startAt) / continuation.duration));
			const player = state.positions[continuation.playerId];
			player.x = continuation.from.x + (continuation.target.x - continuation.from.x) * fraction;
			player.y = continuation.from.y + (continuation.target.y - continuation.from.y) * fraction;
		}
		if (followAttackers && !movement && !scene.offensivePlanActive) {
			reactDefense(state, scene, matchups, contacts, direction, delay);
		}
		if (movement) {
			const previous = scene.frames.at(-1);
			let longest = 0;
			for (const player of previous.players) {
				const target = state.positions[player.id];
				if (player.opacity === 1 && target.opacity === 1) {
					longest = Math.max(longest, Math.hypot(target.x - player.x, target.y - player.y));
				}
			}
			// Reserve the finish, use available live time, and allow faster travel on short possessions.
			const budget = scene.shotClockPressure
				? Math.min(24, scene.liveSeconds * 0.85)
				: Math.min(12, scene.liveSeconds * 0.5);
			const available = Math.max(0, budget - (time - (scene.liveAt ?? 0)) - 2.5);
			delay = Math.max(delay, longest / 18, Math.min(longest / 12, available * 0.65));
			scene.buildupMoves ??= [];
			scene.buildupMoves.push({ start: time, end: time + delay });
		}
		time += delay;
		scene.frames.push(snapshot(state, time));
	};
	const recordMovement = (delay) => record(delay, true);
	record(0);
	if (
		state.breakPositions &&
		(["2pt", "3pt", "heave", "freethrow", "rebound", "foul", "turnover", "steal", "jumpball", "violation"]
			.includes(scene.kind) || (scene.kind === "timeout" && scene.rules.requiresPlay) ||
			(scene.kind === "period" && action.subType === "start"))
	) {
		returnToCourt(state, record);
		scene.returnAt = time;
		scene.liveAt = time;
	}
	if (["2pt", "3pt", "heave"].includes(scene.kind)) {
		followAttackers = true;
		scene.shotStyle = getShotStyle(action);
		const style = scene.shotStyle;
		// The result biases a schematic defensive rotation; it does not prove shot quality.
		const rotationVariant = action.actionNumber % 4;
		scene.shotHelp = Boolean(!action.blockPersonId && !scene.andOneFoul &&
			style.family === "jump" && !style.running && !style.driving && !style.cutting && !style.pullup &&
			!style.stepBack && !style.fadeaway && !style.turnaround &&
			(action.shotResult === "Made" ? rotationVariant !== 0 : action.shotResult === "Missed" && rotationVariant === 0));
		if (state.restart || state.possession !== offense) {
			replay.attacks.push(scene.start);
		}
		const distance = action.shotDistance || 45;
		const shot = scene.kind === "heave"
			? { x: Math.max(1, Math.min(93, hoop.x - direction * distance)), y: 25 }
			: { x: action.x * 0.94, y: action.y * 0.5 };
		scene.hoop = hoop;
		scene.shotPoint = shot;
		scene.shooterPosition = state.players.find((player) => player.id === action.personId).position;
		scene.shooterRole = getPlayerRole(state.players.find((player) => player.id === action.personId));
		scene.threePointRadius = replay.league.threePointRadius;
		const previous = replay.scenes[index - 1];
		scene.immediateReboundFinish = previous?.kind === "rebound" && previous.action.subType === "offensive" &&
			previous.action.personId === action.personId && scene.liveSeconds <= 3;
		scene.driveStart = getDriveStart(scene, shot, hoop, direction);
		if (scene.kind !== "heave" && !scene.shotStyle.tip && !scene.shotStyle.putback) {
			scene.shotEntry = getShotEntry(scene, shot, hoop, direction);
			if (scene.liveSeconds > 3 && !scene.immediateReboundFinish) {
				scene.waitingEntry = getLaneWaitingPoint(scene.shotEntry, direction);
			}
		}
		let continuation = planContinuation(replay, scene, state.lineups[offense], direction);
		prepareAttack(state, scene, offense, direction, matchups, recordMovement, data, replay, index, record);
		if (scene.transitionPlan) {
			continuation = null;
		}
		if (continuation) {
			continuation.target = getLaneWaitingPoint(continuation.entry, direction, state.positions[continuation.playerId]);
		}
		planReboundSetup(state, scene, scene.reboundPressure?.defenderId ?? namedRebound, continuation, direction);
		if (!scene.transitionPlan && scene.kind !== "heave" && !scene.shotStyle.tip && !scene.shotStyle.putback) {
			const lineup = state.lineups[offense];
			const points = lineup.map((id) => {
				const position = state.positions[id];
				return [direction === 1 ? position.x : 94 - position.x, position.y];
			});
			const finish = [direction === 1 ? shot.x : 94 - shot.x, shot.y];
			const passerSlot = lineup.indexOf(action.assistPersonId);
			const lane = [passerSlot >= 0 ? points[passerSlot] : points[lineup.indexOf(action.personId)], finish];
			lineup.forEach((id, slot) => {
				if (
					id === action.personId || id === action.assistPersonId || id === state.ball.owner ||
					id === continuation?.playerId || id === scene.reboundMove?.id || scene.formation.interiorSlots.includes(slot)
				) {
					return;
				}
				// Reserve one adjustment for a useful relocation after a connecting pass.
				if (spacingMoves.length >= 1) {
					return;
				}
				const occupied = points.filter((_, other) => other !== slot).concat([finish]);
				const [[ax, ay], [bx, by]] = lane;
				const dx = bx - ax;
				const dy = by - ay;
				const u = Math.max(0, Math.min(1,
					((points[slot][0] - ax) * dx + (points[slot][1] - ay) * dy) / (dx * dx + dy * dy || 1)));
				const laneDistance = Math.hypot(points[slot][0] - ax - dx * u, points[slot][1] - ay - dy * u);
				if (laneDistance >= 6 && occupied.every(([x, y]) => Math.hypot(x - points[slot][0], y - points[slot][1]) >= 9)) {
					return;
				}
				const target = findOpenSpace(
					points[slot],
					occupied,
					lane,
					false,
					!scene.formation.backcourt &&
						getPlayerRole(state.players.find((player) => player.id === id)).perimeter >= 0.6,
					scene.formation.backcourt,
				);
				const distance = Math.hypot(target[0] - points[slot][0], target[1] - points[slot][1]);
				if (distance < 2) {
					return;
				}
				// A small pre-release adjustment, never a new route during the shot or rebound.
				const fraction = Math.min(1, 6 / distance);
				const x = points[slot][0] + (target[0] - points[slot][0]) * fraction;
				const y = points[slot][1] + (target[1] - points[slot][1]) * fraction;
				if (!scene.formation.backcourt && isInOffensiveLane({ x, y }, 1)) {
					return;
				}
				// A later spacing adjustment must respect the already reserved rebounding spot.
				if (scene.reboundMove && Math.hypot(
					(direction === 1 ? x : 94 - x) - scene.reboundMove.x, y - scene.reboundMove.y,
				) < 3) {
					return;
				}
				spacingMoves.push({ id, x: direction === 1 ? x : 94 - x, y });
				points[slot] = [x, y];
			});
		}
		scene.spacingMoves = spacingMoves;
		if (continuation && continuation.playerId !== state.ball.owner) {
			const from = { ...state.positions[continuation.playerId] };
			const budget = scene.shotClockPressure
				? Math.min(24, scene.liveSeconds * 0.85)
				: Math.min(12, scene.liveSeconds * 0.5);
			scene.continuationMove = {
				...continuation,
				from,
				startAt: time,
				duration: Math.max(
					2.5,
					budget - (time - (scene.liveAt ?? 0)),
					Math.hypot(continuation.target.x - from.x, continuation.target.y - from.y) / 5,
				),
			};
		}
		const passer = state.positions[action.assistPersonId];
		const passDuration = passer && style.family === "jump" && !style.running && !style.driving &&
			!style.cutting && !style.pullup && !style.stepBack && !style.fadeaway
			? Math.max(0.35, Math.hypot(passer.x - shot.x, passer.y - shot.y) / 45) : 0;
		const finishDuration = 2.5 + passDuration + (scene.driveStart
			? Math.hypot(scene.driveStart.x - shot.x, scene.driveStart.y - shot.y) / 12 : 0);
		if (scene.kind !== "heave" && !scene.shotStyle.tip && !scene.shotStyle.putback) {
			pacePreparation(state, scene, time, finishDuration, record, direction);
			if (scene.offensivePlan) {
				Object.assign(matchups, scene.matchups);
			}
		}
		if (["2pt", "3pt"].includes(scene.kind)) {
			connectShot(state, scene, finishDuration, record);
		}
		animateShot(state, scene, shot, hoop, direction, record, contacts, matchups);
		if (action.blockPersonId) {
			addMarker(replay, scene, time, "block", state.positions[action.blockPersonId]);
		}
		scene.eventAt = time;
		const made = action.shotResult === "Made";
		addMarker(replay, scene, time, made ? "made" : "miss", shot, made ? `+${scene.kind === "3pt" ? 3 : 2}` : "");
		if (made) {
			setScore(state, action);
			state.ball = { ...hoop, z: 0, owner: null };
		} else if (animateTeamReboundOut(state, scene, replay, record)) {
			scene.outAt = time;
		} else {
			const reboundPoint = {
				x: action.blockPersonId
					? Math.max(1, Math.min(93, shot.x + direction * 3))
					: hoop.x - direction * (2 + action.actionNumber % 4),
				y: action.blockPersonId ? Math.max(1, Math.min(49, shot.y + 4)) : 20 + action.actionNumber % 11,
				z: 0,
				owner: null,
			};
			if (namedRebound) {
				const player = state.positions[namedRebound];
				const travel = Math.hypot(player.x - reboundPoint.x, player.y - reboundPoint.y);
				// Keep the loose-ball window long enough for a bounded-speed catch after the outcome.
				flyBall(state, record, { ...reboundPoint, z: 3.1 }, 1.8, Math.max(0.5, travel * 1.5 / 14 - 0.31));
			} else {
				state.ball = reboundPoint;
			}
		}
		record(0.01);
		landPlayers(state);
		record(0.22);
		record(!made && namedRebound ? 0.08 : 0.65);
	} else if (scene.kind === "rebound" && !action.personId && scene.rules.before.ballStatus === "dead") {
		// Statistical rebounds during a stoppage do not create a catch or change the visible holder.
		scene.eventAt = time;
		record(0.8);
	} else if (scene.kind === "rebound") {
		const defensive = action.subType === "defensive";
		if (action.personId) {
			const rebounder = state.positions[action.personId];
			if (!scene.reboundApproach) {
				Object.assign(rebounder, { x: state.ball.x, y: state.ball.y });
				record(0.55);
			}
			rebounder.jump = 1;
			record(0.22);
			flyBall(state, record, { x: rebounder.x + 1, y: rebounder.y + 0.8, z: 1.9 }, 0.15, 0.18);
			state.ball.owner = action.personId;
			state.ball.dribble = false;
			record(0.01);
			scene.catchAt = time;
			addMarker(replay, scene, time, "rebound", state.positions[action.personId]);
		} else {
			// Team rebounds identify possession, not an individual ball winner.
			state.ball.owner = null;
			record(0.45);
			addMarker(replay, scene, time, "rebound", state.ball);
		}
		scene.eventAt = time;
		state.possession = action.teamId;
		if (defensive) {
			state.needsAdvance = true;
			replay.attacks.push(scene.start);
		}
		const next = replay.scenes[index + 1]?.action;
		const nextStyle = next && ["2pt", "3pt"].includes(next.actionType) ? getShotStyle(next) : null;
		if (action.personId && !(next?.personId === action.personId && (nextStyle?.tip || nextStyle?.putback))) {
			state.positions[action.personId].jump = 0;
		}
		record(0.35);
	} else if (scene.kind === "freethrow") {
		const technical = scene.rules.freeThrow.technical;
		const previousPositions = technical
			? Object.fromEntries(Object.entries(state.positions).map(([id, position]) => [id, { ...position }]))
			: null;
		scene.technical = technical;
		state.possession = action.teamId;
		const shooter = state.positions[action.personId];
		const final = scene.rules.freeThrow.attempt === scene.rules.freeThrow.total;
		scene.finalFreeThrow = final;
		prepareFreeThrow(state, scene, direction, technical || scene.flagrantFreeThrow || (final && !scene.rules.freeThrow.live));
		state.ball.owner = action.personId;
		state.ball.dribble = false;
		state.ball.flight = false;
		record(0.75);
		scene.freeThrowAt = time;
		record(0.15);
		if (technical) {
			addMarker(replay, scene, time, "technical", shooter, "", 0.65);
		}
		scene.releaseAt = time;
		for (const move of scene.freeThrowMoves) {
			move.startAt += time;
		}
		flyBall(state, record, { ...hoop, z: 1 }, 6, 0.8, 0, (fraction) => {
			const at = scene.releaseAt + fraction * 0.8;
			for (const move of scene.freeThrowMoves) {
				if (at < move.startAt) {
					continue;
				}
				const u = Math.min(1, (at - move.startAt) / move.duration);
				const progress = u * u * (3 - 2 * u);
				Object.assign(state.positions[move.id], {
					x: move.from.x + (move.x - move.from.x) * progress,
					y: move.from.y + (move.y - move.from.y) * progress,
				});
			}
		});
		scene.eventAt = time;
		const made = action.shotResult === "Made";
		setScore(state, action);
		addMarker(replay, scene, time, made ? "made" : "miss", shooter, made ? "+1" : "");
		if (made) {
			flyBall(state, record, { x: hoop.x, y: hoop.y + 1.5, z: 0 }, 0, 0.18);
		} else if (!scene.rules.freeThrow.live) {
			flyBall(state, record, { x: hoop.x - direction * 2, y: 27, z: 0 }, 0.6, 0.3);
		}
		if (!final && !technical) {
			// Condense the dead-ball return, but keep it distinct from the shot and its outcome.
			record(0.2);
			flyBall(state, record, { x: shooter.x + 1, y: shooter.y + 0.8, z: 0.5 }, 0.6, 0.65);
			state.ball.owner = action.personId;
			state.ball.flight = false;
		} else if (!made && scene.rules.freeThrow.live && animateTeamReboundOut(state, scene, replay, record)) {
			scene.outAt = time;
		} else if (!made && scene.rules.freeThrow.live) {
			const reboundPoint = { x: state.ball.x - direction * 3, y: 28, z: 3.1 };
			if (namedRebound) {
				const player = state.positions[namedRebound];
				const travel = Math.hypot(player.x - reboundPoint.x, player.y - reboundPoint.y);
				flyBall(state, record, reboundPoint, 1.8, Math.max(0.5, travel * 1.5 / 14 - 0.66));
			} else {
				state.ball.x = reboundPoint.x;
				state.ball.y = reboundPoint.y;
			}
		}
		record(0.01);
		if (technical) {
			state.positions = previousPositions;
		}
		record(0.65);
	} else if (scene.kind === "foul" && scene.andOneShotIndex !== undefined) {
		const shot = replay.scenes[scene.andOneShotIndex];
		scene.attackTeam = shot.action.teamId;
		scene.formation = shot.formation;
		scene.matchups = { ...state.matchups };
		scene.foulPoint = { ...shot.shotPoint };
		scene.eventAt = 0;
		// The contact already happened during the made shot; retain a separate event for the whistle.
		addMarker(replay, scene, time, "foul", scene.foulPoint);
		record(0.7);
	} else if (scene.kind === "foul" && action.subType === "technical" && !state.positions[action.personId]) {
		// Unlisted people can receive technical fouls; keep the action without inventing a court player.
		if (scene.rules.requiresPlay) {
			followAttackers = true;
			prepareAttack(state, scene, offense, direction, matchups, recordMovement, data, replay, index, record);
			pacePreparation(state, scene, time, 0.8, record, direction);
		}
		scene.eventAt = time;
		record(0.7);
	} else if (scene.rules.throwInViolation) {
		scene.failedInboundPlan = resolveThrowIn(scene.rules.before.throwIn, replay, data);
		const lineup = state.lineups[scene.rules.before.entitledTeam];
		const thrower = lineup.includes(action.personId) ? action.personId : lineup.at(-1);
		Object.assign(state.positions[thrower], scene.failedInboundPlan.point);
		state.ball.owner = thrower;
		state.ball.dribble = false;
		record(0.85);
		scene.eventAt = time;
		addMarker(replay, scene, time, "violation", scene.failedInboundPlan.point);
		releaseBall(state);
		record(0.7);
	} else if (scene.kind === "foul" || scene.kind === "turnover" || scene.kind === "steal") {
		const backcourt = scene.kind === "turnover" && action.subType === "backcourt" &&
			Boolean(state.positions[action.personId]);
		const offensive = scene.kind === "foul" && action.subType === "offensive";
		const charge = offensive && action.descriptor === "charge" && Boolean(state.positions[action.foulDrawnPersonId]);
		// An unspecified personal foul is schematically on-ball, not evidence of an off-ball contact.
		const personalOnBall = scene.kind === "foul" && action.subType === "personal" &&
			!action.descriptor && Boolean(state.positions[action.foulDrawnPersonId]);
		const onBall = scene.kind === "turnover" || offensive || personalOnBall ||
			["shooting", "take", "transition take"].includes(action.descriptor);
		if (scene.reboundPressure) {
			prepareAttack(state, scene, offense, direction, matchups, recordMovement, data, replay, index, record);
			prepareReboundPressure(state, scene, direction, record);
		} else if (scene.rules.requiresPlay) {
			if (liveFoul && (state.restart || state.possession !== offense || state.needsAdvance)) {
				replay.attacks.push(scene.start);
			}
			followAttackers = true;
			prepareAttack(state, scene, offense, direction, matchups, recordMovement, data, replay, index, record);
			const help = planDefensiveHelp(state, scene, direction);
			if (help) {
				contacts.add(help.playerId);
				prepareDefensiveHelp(state, scene, help, direction, record, recordMovement);
			} else if (!charge && !backcourt) {
				pacePreparation(state, scene, time, scene.action.descriptor === "shooting" ? 2 : 0.8, record, direction);
			}
		}
		if (backcourt) {
			animateBackcourtTurnover(state, scene, direction, contacts, record);
		}
		if (onBall && !scene.reboundPressure && !backcourt) {
			if (scene.kind === "foul" && action.descriptor === "shooting") {
				if (scene.rules.requiresPlay) {
					prepareShootingFoul(state, scene, replay, index, hoop, direction, record);
				}
			} else {
				const receiverId = charge ? action.personId : personalOnBall ? action.foulDrawnPersonId
					: scene.looseBallFoulIndex !== undefined ? action.personId : null;
				if (receiverId && state.ball.owner !== receiverId) {
					const receiver = state.positions[receiverId];
					releaseBall(state);
					record(0.01);
					const distance = Math.hypot(receiver.x + 1 - state.ball.x, receiver.y + 0.8 - state.ball.y);
					flyBall(state, record, { x: receiver.x + 1, y: receiver.y + 0.8, z: 0.5 }, 0.6,
						personalOnBall ? 0.45 : Math.max(0.35, distance / 45));
				}
				state.ball.owner = (scene.kind === "foul" && !offensive ? action.foulDrawnPersonId : action.personId) ||
					state.ball.owner || state.lineups[offense][0];
				if (!charge) {
					record(0.4);
				}
			}
		}
		const victim = state.positions[action.foulDrawnPersonId];
		const actor = state.positions[action.personId];
		if (scene.kind === "foul" && scene.looseBallTurnoverIndex !== undefined &&
			replay.scenes[scene.looseBallTurnoverIndex].looseBallPlan) {
			followAttackers = false;
			const dx = victim.x - actor.x;
			const dy = victim.y - actor.y;
			actor.x += dx * 0.3;
			actor.y += dy * 0.3;
			actor.angle = direction * 0.2;
			record(0.3);
		} else if (charge && actor) {
			contacts.add(action.foulDrawnPersonId);
			animateCharge(state, scene, hoop, direction, record);
			followAttackers = false;
		} else if (scene.kind === "foul" && victim && actor) {
			contacts.add(action.personId);
			const from = { x: actor.x, y: actor.y };
			Object.assign(actor, { x: victim.x + direction * 1.8, y: victim.y - 0.5 });
			if (action.descriptor === "shooting") {
				victim.jump = 1.2;
				actor.jump = 0.6;
			} else if (action.descriptor === "loose ball") {
				releaseBall(state);
				state.ball.x = (actor.x + victim.x) / 2;
				state.ball.y = victim.y + 1.2;
				state.ball.z = 0;
			}
			actor.angle = direction * 0.2;
			record(Math.max(0.4, Math.hypot(actor.x - from.x, actor.y - from.y) * 1.5 / 8));
		}
		if (action.subType === "technical" && actor && !scene.defensiveThreeSeconds) {
			actor.angle = 0.3;
			record(0.18);
			actor.angle = -0.3;
			record(0.18);
		}
		if (action.subType === "shot clock") {
			state.ball.dribble = false;
			record(0.6);
		} else if (action.subType === "traveling" && actor) {
			state.ball.dribble = false;
			actor.x += direction * 0.8;
			actor.angle = 0.15;
			record(0.18);
			actor.x += direction * 0.8;
			actor.angle = -0.15;
			record(0.18);
		} else if (action.subType === "offensive goaltending" && actor) {
			Object.assign(actor, { x: hoop.x - direction, y: 25, jump: 1.6 });
			state.ball = { ...hoop, z: 3, owner: null };
			record(0.4);
		}
		if (
			scene.kind === "turnover" && action.subType === "out-of-bounds" && action.descriptor === "bad pass" &&
			!action.stealPersonId
		) {
			animateOutOfBoundsPass(state, scene, direction, record);
		}
		if (action.stealPersonId || scene.kind === "steal") {
			const stealer = action.stealPersonId || action.personId;
			contacts.add(stealer);
			animateSteal(state, scene, stealer, direction, record);
		}
		if (scene.looseBallFoulIndex !== undefined) {
			const foul = replay.scenes[scene.looseBallFoulIndex];
			const active = Object.values(state.lineups).flat();
			if (active.includes(foul.action.personId) && active.includes(foul.action.foulDrawnPersonId)) {
				followAttackers = false;
				animateLooseBallTurnover(state, scene, foul, direction, record);
			}
		}
		scene.eventAt = scene.chargePlan?.contactAt ?? scene.looseBallPlan?.looseAt ?? time;
		const markerKind = action.subType === "technical"
			? "technical"
			: action.subType === "shot clock"
			? "shot-clock"
			: action.subType === "traveling"
			? "violation"
			: scene.kind === "foul"
			? "foul"
			: "turnover";
		addMarker(replay, scene, scene.eventAt, markerKind, victim || actor || state.ball);
		if (scene.rules.defensiveThreeSeconds) {
			scene.throwInOrigin = { x: actor.x, y: actor.y };
			followAttackers = false;
		}
		if (action.stealPersonId || scene.kind === "steal") {
			const stealer = action.stealPersonId || action.personId;
			state.needsAdvance = true;
			addMarker(replay, scene, time, "steal", state.positions[stealer]);
			replay.attacks.push(scene.start);
		} else if (scene.looseBallPlan) {
			// The following whistle resolves the loose ball; no intervening catch or inbound is implied.
		} else if (scene.kind === "turnover" || offensive) {
			releaseBall(state);
			if (action.subType === "out-of-bounds" && !scene.missedPass) {
				flyBall(
					state,
					record,
					{
						x: Math.max(2, Math.min(92, state.ball.x + direction * 3)),
						y: state.ball.y < 25 ? -1 : 51,
						z: 0,
					},
					action.descriptor === "bad pass" ? 1.2 : 0.1,
					0.45,
				);
			} else if (action.subType === "lost ball") {
				flyBall(state, record, { x: state.ball.x + direction * 3, y: state.ball.y + 2, z: 0 }, 0.2, 0.3);
			}
			replay.attacks.push(scene.start);
		} else if (scene.kind === "foul") {
			releaseBall(state);
			if (scene.looseBallTurnoverIndex !== undefined && replay.scenes[scene.looseBallTurnoverIndex].looseBallPlan) {
				replay.attacks.push(scene.start);
			}
		}
		landPlayers(state);
		record(scene.looseBallPlan ? 0.12 : 0.7);
	} else if (scene.kind === "substitution") {
		for (const team of data.teams) {
			const outs = scene.related.filter((a) => a.teamId === team.id && a.subType === "out");
			const ins = scene.related.filter((a) => a.teamId === team.id && a.subType === "in");
			const lineup = state.lineups[team.id];
			const previousLineup = lineup.slice();
			if (outs.length !== ins.length) {
				throw new Error(`Unbalanced substitutions at action ${action.actionNumber} for ${team.code}.`);
			}
			for (let i = 0; i < outs.length; i++) {
				const outgoingId = resolveSubstitutionOut(replay.scenes, index, lineup, outs, ins, outs[i]);
				lineup[lineup.indexOf(outgoingId)] = ins[i].personId;
			}
			if (new Set(lineup).size !== 5) {
				throw new Error(`Duplicate active players after substitution ${action.actionNumber} for ${team.code}.`);
			}
			// Same-clock changes may bring a player back; animate only the final slot occupants.
			previousLineup.forEach((outId, slot) => {
				const incomingId = lineup[slot];
				if (outId === incomingId) {
					return;
				}
				const previous = { ...state.positions[outId] };
				if (state.breakPositions) {
					state.breakPositions[incomingId] = { ...state.breakPositions[outId] };
				}
				Object.assign(state.positions[outId], state.breakPositions ? previous : { x: 43 + slot * 3, y: 52 });
				Object.assign(state.positions[incomingId], {
					x: state.breakPositions ? previous.x : 43 + slot * 3,
					y: state.breakPositions ? -6 : 55,
					opacity: 0,
				});
				scene.swaps.push({ out: outId, in: incomingId, slot, teamId: team.id, previous });
				if (state.matchups) {
					if (state.matchups[outId] !== undefined) {
						state.matchups[incomingId] = state.matchups[outId];
						delete state.matchups[outId];
					}
					for (const defender of Object.keys(state.matchups)) {
						if (state.matchups[defender] === outId) {
							state.matchups[defender] = incomingId;
						}
					}
				}
				if (state.ball.owner === outId) {
					state.ball = { x: previous.x + 1, y: previous.y + 0.8, z: 0.5, owner: null, dribble: false };
				}
			});
		}
		record(0.65);
		scene.eventAt = time;
		addMarker(replay, scene, time, "substitution", { x: 47, y: 51 });
		for (const swap of scene.swaps) {
			state.positions[swap.out].opacity = 0;
			Object.assign(
				state.positions[swap.in],
				state.breakPositions ? { ...swap.previous, opacity: 1 } : { x: 47, y: 52, opacity: 1 },
			);
		}
		record(0.35);
		for (const swap of scene.swaps) {
			Object.assign(state.positions[swap.in], { ...swap.previous, opacity: 1 });
		}
		record(0.7);
	} else if (scene.kind === "jumpball") {
		const plan = planJumpBall(action, state, data);
		scene.jumpBallPlan = plan;
		const { center, winnerId, loserId, receiverId } = plan;
		if (plan.opening) {
			positionTipOff(plan, state, data, action.period);
		}
		for (const [slot, id] of Object.values(state.lineups).flat().entries()) {
			const player = state.positions[id];
			if (id === winnerId || id === loserId) {
				Object.assign(player, { x: center.x + (id === winnerId ? -2 : 2) * plan.direction, y: center.y });
			} else {
				const distance = Math.hypot(player.x - center.x, player.y - center.y);
				if (distance < 7.5) {
					const angle = distance > 0 ? Math.atan2(player.y - center.y, player.x - center.x) : slot * Math.PI / 4;
					Object.assign(player, { x: center.x + Math.cos(angle) * 7.5, y: center.y + Math.sin(angle) * 7.5 });
				}
			}
		}
		state.ball = { ...center, z: 0, owner: null };
		recordMovement(0.4);
		plan.tossAt = time;
		flyBall(state, record, { ...center, z: 4.2 }, 0.2, 0.5);
		state.positions[winnerId].jump = 1;
		state.positions[loserId].jump = 0.8;
		record(0.12);
		plan.tipAt = time;
		scene.liveAt = time;
		addMarker(replay, scene, time, "jumpball", center);
		// A named jumper may recover only after the tip has touched the floor or another player.
		if (receiverId === winnerId || receiverId === loserId) {
			flyBall(state, record, { x: center.x + plan.direction * 3, y: center.y, z: 0 }, 0.2, 0.35);
		}
		const receiver = state.positions[receiverId];
		flyBall(state, record, { x: receiver.x + 1, y: receiver.y + 0.8, z: 0.5 }, 0.5,
			Math.max(0.4, Math.hypot(receiver.x - center.x, receiver.y - center.y) / 35), 0, (progress) => {
				state.positions[winnerId].jump = 1 - progress;
				state.positions[loserId].jump = 0.8 * (1 - progress);
			});
		state.ball.owner = receiverId;
		state.possession = action.teamId;
		state.needsAdvance = true;
		record(0.01);
		scene.eventAt = time;
		plan.catchAt = time;
		replay.attacks.push(scene.start);
		record(0.5);
	} else {
		if (scene.rules.requiresPlay) {
			followAttackers = true;
			prepareAttack(state, scene, offense, direction, matchups, recordMovement, data, replay, index, record);
			pacePreparation(state, scene, time, 0.8, record, direction);
		}
		scene.eventAt = time + 0.3;
		if (scene.kind === "period") {
			const periodLabel = action.period > 4 ? `OT${action.period - 4}` : `Q${action.period}`;
			scene.banner = action.subType === "end" ? `${periodLabel} · 0:00` : periodLabel;
		} else if (scene.kind === "game") {
			scene.banner = "FINAL";
			setScore(state, action);
		} else {
			const kind = scene.kind === "timeout" && action.subType === "challenge" ? "challenge" : scene.kind;
			addMarker(replay, scene, 0.3, kind, state.positions[action.personId] || { x: 47, y: 25 });
			if (scene.kind === "violation" && action.subType === "kicked ball") {
				releaseBall(state);
				flyBall(state, record, { x: state.ball.x + 2, y: state.ball.y + 3, z: 0 }, 0.3, 0.35);
			}
		}
		if (scene.kind === "timeout" || (scene.kind === "period" && action.subType === "end")) {
			followAttackers = false;
			if (scene.kind === "timeout") {
				scene.throwInOrigin = { ...scene.frames.at(-1).ball };
			}
			scene.stoppedAt = time;
			leaveCourt(state, data, record);
		} else {
			record(0.9);
		}
	}
	if (scene.eventAt === undefined) {
		scene.eventAt = Math.max(0.01, time - 0.4);
	}
	const recordedPoint = Number.isFinite(action.x) && Number.isFinite(action.y) &&
		action.x >= 0 && action.x <= 100 && action.y >= 0 && action.y <= 100;
	scene.throwInOriginSource = recordedPoint ? "recorded" : "schematic-event";
	if (recordedPoint) {
		scene.throwInOrigin = { x: action.x * 0.94, y: action.y * 0.5 };
	} else if (!scene.throwInOrigin) {
		const frame = scene.kind === "turnover" && action.subType === "out-of-bounds"
			? scene.frames.at(-1) : scene.frames.find((frame) => frame.time >= scene.eventAt) ?? scene.frames.at(-1);
		scene.throwInOrigin = { x: frame.ball.x, y: frame.ball.y };
	}
	if (scene.kind === "timeout" && scene.rules.after.phase === "throw-in") {
		scene.timeoutAdvance = planTimeoutAdvance(scene, index, replay, data);
	}
	scheduleGameStates(scene);
	state.possession = scene.rules.after.entitledTeam ?? state.possession;
	state.restart = scene.rules.after.restart === "jump-ball" ? null : scene.rules.after.restart;
	for (const frame of scene.frames) {
		frame.gameState = getSceneGameState(scene, frame.time);
		if (frame.time >= scene.eventAt && scene.rules.after.entitledTeam !== null) {
			frame.possession = scene.rules.after.entitledTeam;
		}
	}
	scene.end = Number((scene.start + time).toFixed(3));
	scene.lineups = Object.fromEntries(Object.entries(state.lineups).map(([id, lineup]) => [id, lineup.slice()]));
}

export function compileReplay(data) {
	if (data.teams?.length !== 2 || !data.actions?.length) {
		throw new Error("Missing replay teams or actions.");
	}
	const players = data.teams.flatMap((team) => team.players.map((player) => ({ ...player, teamId: team.id })));
	const playerIds = new Set(players.map((player) => player.id));
	for (const action of data.actions) {
		if (action.personId && !playerIds.has(action.personId)) {
			const teamTechnical = action.actionType === "foul" && action.subType === "technical" &&
				data.teams.some((team) => team.id === action.teamId);
			if (!teamTechnical) {
				throw new Error(`Unknown replay player: ${action.personId}`);
			}
		}
		if (action.isFieldGoal && (!Number.isFinite(action.x) || !Number.isFinite(action.y))) {
			throw new Error(`Missing shot coordinates: ${action.actionNumber}`);
		}
	}
	const lineups = Object.fromEntries(
		data.teams.map((team) => [
			team.id,
			team.players.filter((player) => player.starter)
				// Lineup order assigns formation places without changing the recorded player positions.
				.sort((a, b) =>
					(POSITION_ORDER[a.boxscorePosition || a.position] ?? 5) -
					(POSITION_ORDER[b.boxscorePosition || b.position] ?? 5)
				).map((player) => player.id),
		]),
	);
	if (Object.values(lineups).some((lineup) => lineup.length !== 5)) {
		throw new Error("Replay requires five starters per team.");
	}
	const state = {
		players,
		lineups,
		positions: Object.fromEntries(
			players.map((player) => [player.id, { x: 47, y: 54, opacity: 0, angle: 0, jump: 0 }]),
		),
		ball: { x: 47, y: 25, z: 0, owner: null },
		score: [0, 0],
		possession: data.teams.find((team) => team.home).id,
		restart: null,
		needsAdvance: false,
		formation: null,
		matchups: null,
		breakPositions: null,
	};
	const tip = data.actions.find((action) => action.actionType === "jumpball");
	for (const team of data.teams) {
		const direction = attackDirection(data, team.id, tip?.period ?? 1);
		lineups[team.id].forEach((id, slot) => {
			state.positions[id] = {
				x: 47 - direction * 5,
				y: [10, 18, 32, 40, 25][slot],
				opacity: 1,
				angle: 0,
				jump: 0,
			};
		});
	}
	if (tip) {
		const plan = planJumpBall(tip, state, data);
		Object.assign(state.positions[plan.winnerId], { x: 47 - plan.direction * 2, y: 25 });
		Object.assign(state.positions[plan.loserId], { x: 47 + plan.direction * 2, y: 25 });
		if (plan.opening) {
			positionTipOff(plan, state, data, tip.period);
		}
		for (const id of Object.values(lineups).flat()) {
			if (id !== plan.winnerId && id !== plan.loserId && state.positions[id].y === 25) {
				state.positions[id].y = 37;
			}
		}
	}
	const replay = {
		league: getLeague(data.gameId),
		scenes: buildScenes(data.actions),
		formations: [],
		markers: [],
		attacks: [0],
		quarters: [],
		players,
		duration: 0,
	};
	orderSameClockSubstitutions(replay.scenes, data);
	linkAndOneFouls(replay.scenes);
	linkLooseBallFouls(replay.scenes, data);
	replay.scenes.forEach((scene, index) => {
		const previous = replay.scenes[index - 1];
		scene.clockTo = clockSeconds(scene.action.clock);
		scene.clockFrom = previous?.action.period === scene.action.period
			? previous.clockTo
			: scene.action.period > 4
			? 300
			: replay.league.periodSeconds;
		scene.liveSeconds = Math.max(0, scene.clockFrom - scene.clockTo);
	});
	planGameStates(replay.scenes, data);
	planTeamFouls(replay.scenes, data);
	linkRebounds(replay.scenes);
	planReboundPressure(replay.scenes, data);
	planShotClockPressure(replay.scenes);
	replay.scenes.forEach((scene, index) => {
		scene.start = replay.duration;
		scene.frames = [];
		scene.swaps = [];
		if (scene.kind === "period" && scene.action.subType === "start") {
			replay.quarters.push({ period: scene.action.period, time: scene.start });
		}
		compileScene(replay, scene, index, state, data);
		replay.duration = scene.end;
	});
	replay.attacks = [...new Set(replay.attacks)].sort((a, b) => a - b);
	replay.finalScore = state.score;
	return replay;
}

export function getReplayFrame(replay, time) {
	const bounded = Math.max(0, Math.min(time, replay.duration));
	let low = 0;
	let high = replay.scenes.length - 1;
	while (low < high) {
		const middle = Math.floor((low + high) / 2);
		if (replay.scenes[middle].end <= bounded) {
			low = middle + 1;
		} else {
			high = middle;
		}
	}
	const scene = replay.scenes[low];
	// Adding and subtracting a long replay offset must still land exactly on the event anchor.
	const local = Math.abs(bounded - scene.start - scene.eventAt) < 1e-8 ? scene.eventAt : bounded - scene.start;
	const frames = scene.frames;
	let frameIndex = 0;
	while (frameIndex < frames.length - 2 && frames[frameIndex + 1].time <= local + 1e-9) {
		frameIndex++;
	}
	const from = frames[frameIndex];
	const to = frames[frameIndex + 1] || from;
	const fraction = Math.max(0, Math.min(1, (local - from.time) / (to.time - from.time || 1)));
	const smooth = fraction * fraction * (3 - 2 * fraction);
	const mix = (a, b) => a + (b - a) * smooth;
	const ballFraction = to.ball.flight && !to.ball.owner ? fraction : smooth;
	const mixBall = (a, b) => a + (b - a) * ballFraction;
	let players = from.players.map((player, i) => ({
		id: player.id,
		x: mix(player.x, to.players[i].x),
		y: mix(player.y, to.players[i].y),
		opacity: mix(player.opacity, to.players[i].opacity),
		angle: mix(player.angle, to.players[i].angle),
		jump: mix(player.jump, to.players[i].jump),
		bench: mix(player.bench, to.players[i].bench),
	}));
	const originalPlayers = players;
	players = movePlayers(scene, frameIndex, fraction, players);
	const ownerIndex = from.ball.owner && from.ball.owner === to.ball.owner
		? players.findIndex((player) => player.id === from.ball.owner)
		: -1;
	const carrierOffset = ownerIndex >= 0
		? {
			x: players[ownerIndex].x - originalPlayers[ownerIndex].x,
			y: players[ownerIndex].y - originalPlayers[ownerIndex].y,
		}
		: { x: 0, y: 0 };
	const clock = scene.clockFrom + (scene.clockTo - scene.clockFrom) *
		Math.max(0, Math.min(1, (local - (scene.liveAt ?? 0)) / (scene.eventAt - (scene.liveAt ?? 0) || 1)));
	// Only infer the final count within an uninterrupted lead-in to a recorded expiration.
	const shotClock = scene.kind === "turnover" && scene.action.subType === "shot clock" &&
			scene.liveSeconds >= 3 && local >= (scene.liveAt ?? 0) && clock - scene.clockTo <= 3 &&
			local < scene.eventAt + 0.6
		? Math.ceil(Math.max(0, clock - scene.clockTo))
		: null;
	return {
		scene,
		time: bounded,
		players,
		ball: {
			x: mixBall(from.ball.x, to.ball.x) + carrierOffset.x,
			y: mixBall(from.ball.y, to.ball.y) + carrierOffset.y,
			z: mixBall(from.ball.z, to.ball.z),
			dribble: from.ball.dribble,
			owner: fraction === 1 ? to.ball.owner : from.ball.owner,
		},
		score: fraction === 1 ? to.score : from.score,
		possession: fraction === 1 ? to.possession : from.possession,
		gameState: getSceneGameState(scene, local),
		period: scene.action.period,
		clock,
		shotClock,
		bonus: getSceneBonus(scene, local, clock),
		participants: local >= scene.eventAt - 1.5 ? scene.participants : [],
		markers: replay.markers.filter((marker) => marker.time <= bounded && marker.end > bounded),
		banner: scene.banner && local > 0.15 ? scene.banner : "",
	};
}

