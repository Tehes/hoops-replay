import { loadRecentGameIds, loadReplayData, loadRosterPositions, normalizeGame } from "../js/replay-data.js";
import { attackDirection, clockSeconds, compileReplay, getReplayFrame } from "../js/replay-engine.js";
import { checkReplay } from "../js/replay-validation.js";
import { getTeamColors, getTeamLogo, getTeamName } from "../js/replay-teams.js";
import { loadFeed, loadGame } from "./replay-source.js";
import { getLaneWaitingPoint, isDefensiveLaneCountActive, isInOffensiveLane } from "../js/replay-rules.js";

Deno.test("DEN-OKC intermediate free-throw misses return smoothly and retain dead-ball team rebound events", async () => {
	const data = await loadGame("0022600007");
	const original = JSON.stringify(data);
	const replay = compileReplay(data);
	for (const [shotNumber, reboundNumber] of [[260, 261], [322, 323], [609, 610]]) {
		const shot = replay.scenes.find((scene) => scene.action.actionNumber === shotNumber);
		const rebound = replay.scenes.find((scene) => scene.action.actionNumber === reboundNumber);
		assert(shot.action.shotResult === "Missed" && !shot.finalFreeThrow, "regression lost intermediate miss");
		assert(rebound.action.qualifiers.includes("deadball"), "regression lost statistical team rebound");
		const after = shot.frames.filter((frame) => frame.time > shot.eventAt);
		assert(after[0].ball.owner === null && after.find((frame) => frame.ball.owner).time - shot.eventAt >= 1,
			"ball snapped back before completing the outcome and return");
		assert(rebound.frames.every((frame) => frame.ball.owner === shot.action.personId && !frame.ball.flight),
			"statistical rebound released the returned ball");
		assert(!replay.markers.some((marker) => marker.kind === "rebound" &&
			marker.time >= rebound.start && marker.time <= rebound.end), "statistical rebound drew a live marker");
	}
	assert(JSON.stringify(data) === original, "free-throw choreography mutated recorded events");
	assert(checkReplay(data, replay).errors.length === 0, "free-throw fix broke replay validation");
});

Deno.test("MIL-UTA action 19 dribbles after the inbound instead of carrying the ball across court", async () => {
	const data = await loadGame("0022600172");
	const replay = compileReplay(data);
	const scene = replay.scenes.find((scene) => scene.action.actionNumber === 19);
	const catchFrame = getReplayFrame(replay, scene.start + scene.liveAt);
	const owner = catchFrame.ball.owner;
	assert(owner && catchFrame.ball.dribble, "inbound catch did not restore dribbling");
	const moving = scene.frames.filter((frame) => frame.time > scene.liveAt && frame.ball.owner === owner);
	assert(moving.some((frame) => Math.hypot(frame.ball.x - catchFrame.ball.x, frame.ball.y - catchFrame.ball.y) > 20),
		"regression no longer exercises the long carry");
	assert(moving.every((frame) => frame.ball.dribble), "live advance held the ball after the inbound catch");
	const sample = JSON.stringify(getReplayFrame(replay, 43));
	getReplayFrame(replay, replay.duration);
	assert(JSON.stringify(getReplayFrame(replay, 43)) === sample, "seeking changed the dribble state");
	assert(checkReplay(data, replay).errors.length === 0, "dribble fix broke replay validation");
});

Deno.test("recorded inbound-location regressions retain exit sides and apply the correct rule locations", async () => {
	for (const [id, exitAction, nextAction, fixedAction, fixedNext] of [
		["0022600007", 131, 132, 404, 405],
		["1042600304", 139, 144, 194, 199],
	]) {
		const data = await loadGame(id);
		const original = JSON.stringify(data);
		const replay = compileReplay(data);
		const exit = replay.scenes.find((scene) => scene.action.actionNumber === exitAction).frames.at(-1).ball;
		const inbound = replay.scenes.find((scene) => scene.action.actionNumber === nextAction);
		assert(exit.y < 0 && inbound.inboundPlan.point.y === -1.5 && inbound.inboundPlan.point.x === exit.x,
			`${id} moved the inbound away from the shown sideline exit`);
		const fixed = replay.scenes.find((scene) => scene.action.actionNumber === fixedNext);
		assert(fixed.inboundPlan.point.x === 75, `${id}:${fixedAction} failed to use free-throw line extended`);
		const teamInbounds = replay.scenes.filter((scene) => scene.assumedInbound &&
			(scene.inboundPlan.point.x < 0 || scene.inboundPlan.point.x > 94));
		assert(teamInbounds.length > 0 && teamInbounds.every((scene) =>
			scene.inboundPlan.point.y < 17 || scene.inboundPlan.point.y > 33), "team-rebound inbound in extended lane");
		assert(checkReplay(data, replay).errors.length === 0, "new locations broke replay validation");
		assert(JSON.stringify(data) === original, "location planning mutated recorded data");
	}
});

Deno.test("actual CDN violation spellings reach their specific inbound locations", async () => {
	for (const [id, number, subtype] of [
		["0012600017", 134, "3-second-violation"],
		["0012600066", 508, "8-second-violation"],
		["0012600033", 483, "5-second-violation"],
		["1042600307", 270, "LaneViolation"],
	]) {
		const data = await loadGame(id);
		const replay = compileReplay(data);
		const index = replay.scenes.findIndex((scene) => scene.action.actionNumber === number);
		const source = replay.scenes[index];
		assert(source.action.subType === subtype, "recorded violation changed");
		const next = replay.scenes.slice(index + 1).find((scene) => scene.rules.requiresPlay);
		assert(next.inboundPlan, `${id}:${number} omitted inbound`);
		if (subtype === "8-second-violation") {
			assert(next.inboundPlan.point.x === 47, "NBA eight-second turnover missed midcourt");
		} else if (subtype === "5-second-violation") {
			assert(source.failedInboundPlan && !source.rules.requiresPlay &&
				next.inboundPlan.point.x === source.failedInboundPlan.point.x,
				"team inbound violation lost the pending spot");
		} else {
			const direction = attackDirection(data, source.action.teamId, source.action.period);
			assert(next.inboundPlan.point.x === (direction === 1 ? 75 : 19), "wrong free-throw-line extended location");
		}
		assert(checkReplay(data, replay).errors.length === 0, `${id} failed replay validation`);
	}
});

Deno.test("rebound pressure connects the catch to the personal foul without a retreat or invented pass", async () => {
	for (const [id, actionNumber] of [["1042600306", 303], ["1022600311", 229], ["0022600148", 651]]) {
		const data = await loadGame(id);
		for (const mirrored of [false, true]) {
			const input = structuredClone(data);
			if (mirrored) {
				for (const action of input.actions) {
					if (["left", "right"].includes(action.side)) {
						action.side = action.side === "left" ? "right" : "left";
					}
					if (action.isFieldGoal) {
						action.x = 100 - action.x;
					}
				}
			}
			const source = JSON.stringify(input);
			const replay = compileReplay(input);
			const foul = replay.scenes.find((scene) => scene.action.actionNumber === actionNumber);
			const plan = foul.reboundPressure;
			assert(plan?.source === "inferred-rebound-pressure", "missing explicit pressure assumption");
			const rebound = replay.scenes.find((scene) => scene.action.actionNumber === plan.reboundActionNumber);
			const shot = replay.scenes[rebound.reboundShotIndex];
			assert(shot.pressureRun.startAt >= shot.eventAt, "defender anticipated the bounce before the miss");
			assert(foul.inboundAt === undefined && foul.outletPlan === undefined, "foul inserted a restart or outlet pass");
			for (const scene of [shot, rebound, foul]) {
				const start = scene === shot ? shot.eventAt : 0;
				let previous = getReplayFrame(replay, scene.start + start);
				for (let time = start + 0.02; time < (scene === foul ? foul.eventAt : scene.end - scene.start); time += 0.02) {
					const frame = getReplayFrame(replay, scene.start + time);
					const before = previous.players.find((player) => player.id === plan.defenderId);
					const defender = frame.players.find((player) => player.id === plan.defenderId);
					assert(Math.hypot(defender.x - before.x, defender.y - before.y) <= 8 * 0.02 + 0.001,
						"defender rushed to the recorded contact");
					if (scene === foul) {
						assert(frame.ball.owner === plan.rebounderId && !frame.ball.dribble,
							"pressure lost the protected ball or invented a pass");
					}
					previous = frame;
				}
			}
			const at = foul.start + foul.eventAt / 2;
			const sample = JSON.stringify(getReplayFrame(replay, at));
			getReplayFrame(replay, replay.duration);
			assert(JSON.stringify(getReplayFrame(replay, at)) === sample, "seeking changed the pressure sequence");
			assert(JSON.stringify(input) === source, "pressure rewrote the source events");
			assert(checkReplay(input, replay).errors.length === 0, "pressure replay failed validation");
		}
	}
});

Deno.test("rebound pressure excludes other victims, interrupted play, late fouls and specific foul types", async () => {
	const data = await loadGame("1042600306");
	for (const variant of ["victim", "clock", "descriptor", "offensive", "interruption", "deadball"]) {
		const input = structuredClone(data);
		const foul = input.actions.find((action) => action.actionNumber === 303);
		const rebound = input.actions.find((action) => action.actionNumber === 302);
		if (variant === "victim") {
			foul.foulDrawnPersonId = 1628508;
		} else if (variant === "clock") {
			foul.clock = "PT07M06.00S";
		} else if (variant === "descriptor") {
			foul.descriptor = "loose ball";
		} else if (variant === "offensive") {
			foul.subType = "offensive";
		} else if (variant === "deadball") {
			rebound.qualifiers.push("deadball");
		} else {
			input.actions.push({ ...rebound, actionType: "timeout", subType: "full", personId: undefined,
				actionNumber: 99999, orderNumber: (rebound.orderNumber + foul.orderNumber) / 2 });
		}
		const replay = compileReplay(input);
		assert(!replay.scenes.find((scene) => scene.action.actionNumber === 303).reboundPressure,
			`${variant} invented rebound pressure`);
	}
});

Deno.test("PHI-CHA team rebound 12 shows an assumed out ball before the inbound", async () => {
	const data = await loadGame("0022600148");
	const original = JSON.stringify(data);
	const replay = compileReplay(data);
	const shot = replay.scenes.find((scene) => scene.action.actionNumber === 11);
	const rebound = replay.scenes.find((scene) => scene.action.actionNumber === 12);
	const next = replay.scenes.find((scene) => scene.action.actionNumber === 14);
	assert(rebound.assumedOutOfBounds && next.assumedInbound, "team rebound has no explanatory out ball");
	assert(shot.outAt > shot.eventAt && shot.frames.at(-1).ball.x < 0, "shot deflection did not go straight out");
	assert(rebound.frames.every((frame) => frame.ball.x === rebound.frames[0].ball.x &&
		frame.ball.y === rebound.frames[0].ball.y), "team rebound moved the ball again");
	assert(rebound.frames.at(-1).ball.x < 0, "ball did not cross the nearby baseline");
	assert(next.assumedInbound.point.x === rebound.frames.at(-1).ball.x, "inbound changed sides");
	assert(checkReplay(data, replay).errors.length === 0, "team rebound replay failed validation");
	assert(JSON.stringify(data) === original, "recorded events changed");
});

Deno.test("linked turnovers show a free ball before the recorded foul in either court direction", async () => {
	const data = await loadGame("0022600002");
	for (const mirrored of [false, true]) {
		for (const subtype of ["bad pass", "lost ball"]) {
			const input = structuredClone(data);
			input.actions.find((action) => action.actionNumber === 271).subType = subtype;
			if (mirrored) {
				for (const action of input.actions) {
					if (["left", "right"].includes(action.side)) {
						action.side = action.side === "left" ? "right" : "left";
					}
					if (action.isFieldGoal) {
						action.x = 100 - action.x;
					}
				}
			}
			const source = JSON.stringify(input);
			const replay = compileReplay(input);
			const turnover = replay.scenes.find((scene) => scene.action.actionNumber === 271);
			const foul = replay.scenes.find((scene) => scene.action.actionNumber === 272);
			const plan = turnover.looseBallPlan;
			assert(plan && replay.scenes[foul.looseBallTurnoverIndex] === turnover, "missing causal link");
			assert(turnover.matchups[plan.victimId] === plan.foulerId, "missing recorded contact pair");
			assert(Boolean(plan.receiverId) === (subtype === "bad pass"), "lost ball invented a pass recipient");
			assert(plan.releaseAt < plan.looseAt && plan.looseAt < plan.endAt, "missing pass and pursuit phases");
			const tipped = turnover.frames.find((frame) => frame.time === plan.looseAt);
			const deflector = tipped.players.find((player) => player.id === plan.deflectorId);
			assert(Math.hypot(tipped.ball.x - deflector.x - 1, tipped.ball.y - deflector.y - 0.8) < 0.00001,
				"team control ended without the planned defensive touch");
			const free = turnover.frames.filter((frame) => frame.time >= plan.releaseAt);
			assert(free.every((frame) => frame.ball.owner === null && !frame.ball.dribble), "free ball was caught");
			assert(foul.frames.every((frame) => frame.ball.owner === null), "foul invented a controlled catch");
			const end = free.at(-1);
			const start = foul.frames[0];
			assert(Math.hypot(end.ball.x - start.ball.x, end.ball.y - start.ball.y) < 0.00001,
				"ball jumped at the scene boundary");
			assert(foul.frames.every((frame) => frame.ball.x === start.ball.x && frame.ball.y === start.ball.y),
				"foul pose displaced the loose ball");
			let previous = getReplayFrame(replay, turnover.start + plan.releaseAt + 0.001);
			for (let local = plan.releaseAt + 1 / 60; local < plan.endAt; local += 1 / 60) {
				const frame = getReplayFrame(replay, turnover.start + local);
				assert(frame.ball.owner === null, "interpolation restored control during pursuit");
				const actor = frame.players.find((player) => player.id === plan.foulerId);
				const victim = frame.players.find((player) => player.id === plan.victimId);
				assert(Math.hypot(actor.x - victim.x, actor.y - victim.y) >= 3.19,
					"contact partners collided before the foul");
				for (const id of [plan.foulerId, plan.victimId]) {
					const a = previous.players.find((player) => player.id === id);
					const b = frame.players.find((player) => player.id === id);
					assert(Math.hypot(b.x - a.x, b.y - a.y) <= 8 / 60 + 0.001, "contact partner jumped to the ball");
				}
				previous = frame;
			}
			const time = turnover.start + (plan.releaseAt + plan.endAt) / 2;
			const frame = JSON.stringify(getReplayFrame(replay, time));
			getReplayFrame(replay, replay.duration);
			assert(JSON.stringify(getReplayFrame(replay, time)) === frame, "seeking changed the loose ball");
			assert(JSON.stringify(input) === source, "loose-ball planning mutated source events");
			assert(checkReplay(input, replay).errors.length === 0, "loose-ball replay failed validation");
		}
	}
});

Deno.test("loose-ball links exclude steals, out-of-bounds passes and different clocks", async () => {
	const data = await loadGame("0022600002");
	for (const variant of ["steal", "out", "clock"]) {
		const input = structuredClone(data);
		const turnover = input.actions.find((action) => action.actionNumber === 271);
		const foul = input.actions.find((action) => action.actionNumber === 272);
		if (variant === "steal") {
			turnover.stealPersonId = foul.foulDrawnPersonId;
		} else if (variant === "out") {
			turnover.subType = "out-of-bounds";
			turnover.descriptor = "bad pass";
		} else {
			foul.clock = "PT07M02.00S";
		}
		const replay = compileReplay(input);
		const scene = replay.scenes.find((scene) => scene.action.actionNumber === 271);
		assert(scene.looseBallFoulIndex === undefined && !scene.looseBallPlan, `${variant} wrongly linked`);
	}
});

Deno.test("recorded BKN-CLE flagrant penalties lead to a free-throw-line sideline inbound", async () => {
	const data = await loadGame("0022600105");
	const replay = compileReplay(data);
	const penalties = replay.scenes.filter((scene) =>
		scene.kind === "freethrow" && scene.action.descriptor === "flagrant"
	);
	assert(penalties.length > 0, "fixture has no flagrant free throws");
	for (const penalty of penalties) {
		assert(penalty.flagrantFreeThrow, "recorded penalty was not recognized");
		const index = replay.scenes.indexOf(penalty);
		const next = replay.scenes.slice(index + 1).find((scene) =>
			["freethrow", "2pt", "3pt", "heave", "turnover", "foul"].includes(scene.kind)
		);
		if (next.kind === "freethrow") {
			continue;
		}
		const direction = attackDirection(data, penalty.action.teamId, penalty.action.period);
		assert(
			next.frames.some((frame) => {
				const owner = frame.players.find((player) => player.id === frame.ball.owner);
				return owner?.x === (direction === 1 ? 75 : 19) && owner.y === 51.5 && frame.time < next.liveAt;
			}),
			"recorded penalty skipped the required inbound",
		);
	}
	assert(checkReplay(data, replay).errors.length === 0, "recorded flagrant replay failed validation");
});

Deno.test("Flagrant 1 free throws retain possession and restart at the free-throw line extended", async () => {
	for (const period of [1, 3]) {
		for (const made of [true, false]) {
			for (const flagrant of [true, false]) {
				const data = await loadGame("0022600007");
				const [away, home] = data.teams;
				const shooter = home.players.find((player) => player.starter);
				const defender = away.players.find((player) => player.starter);
				const tip = data.actions.find((action) => action.actionType === "jumpball");
				const common = { period, clock: "PT08M44.00S", scoreAway: "0", scoreHome: "0" };
				data.actions = [
					{ ...tip, teamId: home.id, jumpBallRecoverdPersonId: shooter.id },
					{
						actionType: "foul",
						subType: "personal",
						descriptor: flagrant ? "flagrant-type-1" : "shooting",
						teamId: away.id,
						personId: defender.id,
						foulDrawnPersonId: shooter.id,
						possession: home.id,
						qualifiers: ["2freethrow"],
					},
					{
						actionType: "freethrow",
						subType: "1 of 2",
						descriptor: flagrant ? "flagrant" : "",
						teamId: home.id,
						personId: shooter.id,
						shotResult: "Made",
					},
					{ actionType: "timeout", subType: "full", teamId: home.id },
					{
						actionType: "freethrow",
						subType: "2 of 2",
						descriptor: flagrant ? "flagrant" : "",
						teamId: home.id,
						personId: shooter.id,
						shotResult: made ? "Made" : "Missed",
					},
					...(!made ? [{ actionType: "rebound", subType: "offensive", teamId: home.id }] : []),
					{
						actionType: "2pt",
						subType: "Jump Shot",
						teamId: home.id,
						personId: shooter.id,
						isFieldGoal: 1,
						x: 75,
						y: 40,
						shotResult: "Made",
						clock: "PT08M30.00S",
					},
				].map((action, index) => ({
					...common,
					...action,
					period,
					actionNumber: index + 1,
					orderNumber: index + 1,
				}));
				const original = JSON.stringify(data);
				const replay = compileReplay(data);
				const throws = replay.scenes.filter((scene) => scene.kind === "freethrow");
				assert(throws.every((scene) => !!scene.flagrantFreeThrow === flagrant), "incorrect penalty linkage");
				const shot = replay.scenes.at(-1);
				const direction = attackDirection(data, home.id, period);
				const inbound = shot.frames.find((frame) => {
					const owner = frame.players.find((player) => player.id === frame.ball.owner);
					return owner?.x === (direction === 1 ? 75 : 19) && owner.y === 51.5;
				});
				assert(!!inbound === flagrant, "missing or spurious free-throw-line sideline inbound");
				if (flagrant) {
					assert(shot.lineups[home.id].includes(inbound.ball.owner), "wrong team inbounding");
					assert(inbound.time < shot.liveAt, "inbound must precede the live clock");
					const at = shot.start + inbound.time;
					const frame = getReplayFrame(replay, at);
					getReplayFrame(replay, replay.duration);
					assert(
						JSON.stringify(getReplayFrame(replay, at)) === JSON.stringify(frame),
						"seeking changed inbound",
					);
				}
				assert(JSON.stringify(data) === original, "source data changed");
			}
		}
	}
});

function assert(value, message) {
	if (!value) {
		throw new Error(message);
	}
}

Deno.test("a shooting foul after an offensive rebound supersedes an earlier contact matchup", async () => {
	const data = await loadGame("0022600157");
	for (const mirrored of [false, true]) {
		const input = structuredClone(data);
		if (mirrored) {
			for (const action of input.actions) {
				if (["left", "right"].includes(action.side)) {
					action.side = action.side === "left" ? "right" : "left";
				}
				if (action.isFieldGoal) {
					action.x = 100 - action.x;
				}
			}
		}
		const source = JSON.stringify(input);
		const replay = compileReplay(input);
		const foul = replay.scenes.find((scene) => scene.action.actionNumber === 23);
		const defender = foul.action.personId;
		const attacker = foul.action.foulDrawnPersonId;
		assert(foul.matchups[defender] === attacker, "earlier block kept the fouler on another attacker");
		assert(new Set(Object.values(foul.matchups)).size === 5, "contact swap duplicated a matchup");
		const approach = getReplayFrame(replay, foul.start + foul.foulApproachAt);
		const actor = approach.players.find((player) => player.id === defender);
		const victim = approach.players.find((player) => player.id === attacker);
		assert(Math.hypot(actor.x - victim.x, actor.y - victim.y) < 6, "defender did not approach before the drive");
		let previous = getReplayFrame(replay, foul.start + foul.foulGatherAt);
		for (let time = foul.foulGatherAt + 0.01; time <= foul.eventAt; time += 0.01) {
			const frame = getReplayFrame(replay, foul.start + time);
			const from = previous.players.find((player) => player.id === defender);
			const to = frame.players.find((player) => player.id === defender);
			assert(Math.hypot(to.x - from.x, to.y - from.y) <= 0.081, "contact approach exceeded eight feet per second");
			previous = frame;
		}
		getReplayFrame(replay, replay.duration);
		assert(JSON.stringify(approach) === JSON.stringify(getReplayFrame(replay, foul.start + foul.foulApproachAt)),
			"seeking changed the contact approach");
		assert(JSON.stringify(input) === source, "contact swap changed recorded events");
		assert(checkReplay(input, replay).errors.length === 0, "contact swap failed replay validation");
		const displaced = Object.keys(foul.matchups).find((id) => Number(id) !== defender);
		[foul.matchups[defender], foul.matchups[displaced]] = [foul.matchups[displaced], foul.matchups[defender]];
		assert(checkReplay(input, replay).errors.some((error) => error.includes("stable matchups within possession 23")),
			"validator accepted a matchup change unrelated to the recorded contact");
	}
});

Deno.test("a sideline restart releases the previous foul matchup before a new shooting foul", async () => {
	for (const period of [1, 3]) {
		for (const offenseIndex of [0, 1]) {
			const data = await loadGame("0022600007");
			const offense = data.teams[offenseIndex];
			const defense = data.teams[1 - offenseIndex];
			const attackers = offense.players.filter((player) => player.starter);
			const defender = defense.players.find((player) => player.starter);
			const tip = data.actions.find((action) => action.actionType === "jumpball");
			const common = { period, scoreAway: "0", scoreHome: "0" };
			data.actions = [
				{
					...tip,
					...common,
					clock: "PT12M00.00S",
					teamId: offense.id,
					jumpBallRecoverdPersonId: attackers[0].id,
				},
				{
					...common,
					actionNumber: 19,
					orderNumber: 190000,
					clock: "PT10M19.00S",
					actionType: "foul",
					subType: "personal",
					teamId: defense.id,
					personId: defender.id,
					foulDrawnPersonId: attackers[1].id,
					possession: offense.id,
				},
				{
					...common,
					actionNumber: 22,
					orderNumber: 220000,
					clock: "PT10M03.00S",
					actionType: "foul",
					subType: "personal",
					descriptor: "shooting",
					teamId: defense.id,
					personId: defender.id,
					foulDrawnPersonId: attackers[2].id,
					possession: offense.id,
					qualifiers: ["2freethrow"],
				},
			];
			const original = JSON.stringify(data);
			const replay = compileReplay(data);
			const first = replay.scenes.find((scene) => scene.action.actionNumber === 19);
			const second = replay.scenes.find((scene) => scene.action.actionNumber === 22);
			assert(first.matchups[defender.id] === attackers[1].id, "first foul lost its matchup");
			const firstContact = getReplayFrame(replay, first.start + first.eventAt);
			assert(firstContact.ball.owner === attackers[1].id,
				"unspecified personal foul was incorrectly assumed to be off-ball");
			const catchIndex = first.frames.findIndex((frame) => frame.ball.owner === attackers[1].id);
			assert(catchIndex > 0 && first.frames[catchIndex - 1].ball.owner === null &&
				first.frames[catchIndex - 1].ball.z > 0,
				"schematic foul recipient received the ball without a pass");
			assert(second.matchups[defender.id] === attackers[2].id, "previous foul locked the next matchup");
			assert(new Set(Object.values(second.matchups)).size === 5, "restart duplicated a matchup");
			const approach = getReplayFrame(replay, second.start + second.foulApproachAt);
			const actor = approach.players.find((player) => player.id === defender.id);
			const victim = approach.players.find((player) => player.id === attackers[2].id);
			assert(
				Math.hypot(actor.x - victim.x, actor.y - victim.y) < 6,
				"fouler crossed the court only at contact instead of guarding the shooter beforehand",
			);
			getReplayFrame(replay, 0);
			assert(
				JSON.stringify(approach) ===
					JSON.stringify(getReplayFrame(replay, second.start + second.foulApproachAt)),
				"seeking changed the foul buildup",
			);
			assert(JSON.stringify(data) === original, "matchup planning changed source events");
		}
	}
});

Deno.test("a live off-ball foul after a basket follows an inbound and advances only as far as its clock gap allows", async () => {
	const source = await loadGame("0022600007");
	for (const period of [1, 3]) {
		for (const scoringIndex of [0, 1]) {
			for (const includePossession of [false, true]) {
				const depths = [];
				for (const seconds of [0.5, 4, 20]) {
					const data = structuredClone(source);
					const scoring = data.teams[scoringIndex];
					const receiving = data.teams[1 - scoringIndex];
					const shooter = scoring.players.find((p) => p.starter && p.boxscorePosition === "PG");
					const actor = scoring.players.find((p) => p.starter && p.id !== shooter.id);
					const guard = receiving.players.find((p) => p.starter && p.boxscorePosition === "PG");
					const victim = receiving.players.find((p) => p.starter && p.id !== guard.id);
					const tip = source.actions.find((a) => a.actionType === "jumpball");
					const common = { period, scoreAway: "0", scoreHome: "0" };
					data.actions = [
						{ ...tip, clock: "PT12M00S", jumpBallRecoverdPersonId: shooter.id },
						{ actionType: "2pt", subType: "Jump Shot", teamId: scoring.id, personId: shooter.id,
							clock: "PT08M00S", isFieldGoal: 1, shotResult: "Made", x: 80, y: 50, side: "right" },
						{ actionType: "foul", subType: "personal", descriptor: "off-the-ball", teamId: scoring.id, personId: actor.id,
							foulDrawnPersonId: victim.id, clock: `PT07M${60 - seconds}S`,
							...(includePossession ? { possession: receiving.id } : {}) },
					].map((action, i) => ({ ...common, ...action, period, actionNumber: i + 1, orderNumber: i + 1 }));
					const original = JSON.stringify(data);
					const replay = compileReplay(data);
					const foul = replay.scenes.at(-1);
					const direction = attackDirection(data, receiving.id, period);
					assert(foul.attackTeam === receiving.id, "previous scoring team kept the attack");
					const inbound = foul.frames.find((frame) => {
						const owner = frame.players.find((p) => p.id === frame.ball.owner);
						return owner?.x === (direction === 1 ? -1.5 : 95.5) && owner.y === 30;
					});
					assert(inbound && inbound.time < foul.liveAt && foul.liveAt < foul.eventAt,
						"foul happened before the next team's baseline inbound");
					assert(replay.attacks.includes(foul.start), "restart was missing from possession navigation");
					assert(getReplayFrame(replay, foul.start + inbound.time).clock === 480,
						"inbound consumed game-clock time");
					const event = getReplayFrame(replay, foul.start + foul.eventAt);
					assert(event.clock === 480 - seconds, "foul did not reach its recorded clock");
					assert(event.ball.owner !== victim.id && receiving.players.some((p) => p.id === event.ball.owner),
						"off-ball foul incorrectly gave the victim the ball or retained the old possession");
					const carrier = event.players.find((p) => p.id === event.ball.owner);
					depths.push(direction === 1 ? carrier.x : 94 - carrier.x);
					assert(JSON.stringify(data) === original, "foul preparation rewrote source events");
					const sample = getReplayFrame(replay, foul.start + foul.liveAt + 0.1);
					getReplayFrame(replay, 0);
					assert(JSON.stringify(sample) === JSON.stringify(getReplayFrame(replay, sample.time)),
						"seeking changed the restart");
				}
				assert(depths[0] < depths[1] && depths[1] < depths[2] && depths[0] < 47 && depths[2] > 47,
					"early and late fouls occurred at the same stage of the next attack");
			}
		}
	}
});

Deno.test("recorded ordinary fouls after baskets start the next attack while same-clock and-ones stay with the scorer", async () => {
	let restarts = 0;
	let andOnes = 0;
	for (const id of ["0022600007", "0022600008", "0022600094", "0022600105", "1042600304"]) {
		const data = await loadGame(id);
		const replay = compileReplay(data);
		for (let i = 1; i < replay.scenes.length; i++) {
			const scene = replay.scenes[i];
			const previous = replay.scenes[i - 1];
			if (scene.kind !== "foul" || previous.action.shotResult !== "Made" ||
				!["2pt", "3pt"].includes(previous.kind) || scene.action.period !== previous.action.period) {
				continue;
			}
			if (scene.action.descriptor === "shooting" && scene.action.clock === previous.action.clock &&
				scene.action.possession === previous.action.teamId) {
				assert(scene.attackTeam === previous.action.teamId && scene.liveAt === undefined,
					"and-one foul incorrectly triggered the opponent's inbound");
				andOnes++;
			} else if (scene.liveSeconds > 0 && scene.action.subType === "personal" &&
				!["shooting", "take", "transition take"].includes(scene.action.descriptor)) {
				const receiving = data.teams.find((team) => team.id !== previous.action.teamId);
				const direction = attackDirection(data, receiving.id, scene.action.period);
				assert(scene.attackTeam === receiving.id && scene.frames.some((frame) => {
					const owner = frame.players.find((p) => p.id === frame.ball.owner);
					return owner?.x === (direction === 1 ? -1.5 : 95.5) && frame.time < scene.liveAt;
				}), "recorded off-ball foul skipped the baseline inbound");
				restarts++;
			}
		}
	}
	assert(restarts > 10 && andOnes > 5, "missing real next-possession fouls or and-one coverage");
});

Deno.test("Burton's Q4 6:27 and-one leads to the missed free throw and Hillmon's 6:25 rebound without another attack", async () => {
	const data = await loadGame("1042600304");
	data.gameId = "1042600305";
	data.teams.sort((a, b) => a.id - b.id);
	for (const team of data.teams) {
		team.home = team.id === 1611661331;
		team.score = team.home ? 54 : 44;
	}
	const tip = data.actions.find((action) => action.actionType === "jumpball");
	const common = { period: 4, clock: "PT06M27.00S", scoreAway: "44", scoreHome: "54" };
	data.actions = [
		{ ...tip, actionNumber: 1, orderNumber: 1 },
		{ ...common, actionNumber: 450, orderNumber: 4410000, actionType: "2pt", subType: "Jump Shot",
			descriptor: "turnaround", qualifiers: ["pointsinthepaint", "2ndchance"], teamId: 1611661331,
			personId: 1631007, isFieldGoal: 1, shotResult: "Made", x: 84.27083333333333,
			y: 48.03184672561835, side: "right", shotDistance: 10.14, possession: 1611661331 },
		{ ...common, actionNumber: 451, orderNumber: 4420000, actionType: "foul", subType: "personal",
			descriptor: "shooting", qualifiers: ["1freethrow"], teamId: 1611661330,
			personId: 1628886, foulDrawnPersonId: 1631007, possession: 1611661331 },
		{ ...common, actionNumber: 453, orderNumber: 4440000, actionType: "freethrow", subType: "1 of 1",
			teamId: 1611661331, personId: 1631007, shotResult: "Missed", possession: 1611661331 },
		{ ...common, actionNumber: 454, orderNumber: 4450000, actionType: "rebound", subType: "defensive",
			clock: "PT06M25.00S", teamId: 1611661330, personId: 1631044, shotActionNumber: 453,
			possession: 1611661330 },
	];
	const original = JSON.stringify(data);
	const replay = compileReplay(data);
	const shot = replay.scenes.find((scene) => scene.action.actionNumber === 450);
	const foul = replay.scenes.find((scene) => scene.action.actionNumber === 451);
	const freeThrow = replay.scenes.find((scene) => scene.action.actionNumber === 453);
	const rebound = replay.scenes.find((scene) => scene.action.actionNumber === 454);
	assert(replay.scenes[foul.andOneShotIndex] === shot && shot.andOneFoul === foul.action,
		"recorded made basket and shooting foul were not linked");
	const contact = getReplayFrame(replay, shot.start + shot.foulContactAt);
	const shooter = contact.players.find((p) => p.id === 1631007);
	const fouler = contact.players.find((p) => p.id === 1628886);
	assert(shot.foulContactAt <= shot.releaseAt && shooter.jump > 0 && fouler.jump > 0 &&
		Math.hypot(shooter.x - fouler.x, shooter.y - fouler.y) < 2,
		"foul contact did not take place during Burton's shot");
	assert(!foul.buildupMoves && !foul.preparationWait && foul.liveAt === undefined,
		"and-one created another buildup after the basket");
	const landed = shot.frames.at(-1).players;
	assert(foul.frames.every((frame) => !frame.ball.owner && !frame.ball.dribble &&
		JSON.stringify(frame.players) === JSON.stringify(landed)),
		"players resumed the attack or Burton received the ball again after scoring");
	assert(freeThrow.action.shotResult === "Missed" && rebound.reboundContinuous &&
		replay.scenes[rebound.reboundShotIndex] === freeThrow && rebound.frames.at(-1).ball.owner === 1631044,
		"missed additional free throw did not lead to Hillmon's defensive rebound");
	assert(getReplayFrame(replay, rebound.start + rebound.eventAt + 0.000001).clock === 385,
		"sequence did not end at Q4 6:25");
	assert(JSON.stringify(data) === original, "linking changed the recorded events");
	const time = shot.start + shot.foulContactAt;
	const first = getReplayFrame(replay, time);
	getReplayFrame(replay, replay.duration);
	assert(JSON.stringify(first) === JSON.stringify(getReplayFrame(replay, time)), "contact seeking changed");
	for (const boundary of ["later-clock", "different-victim", "two-free-throws", "missed-shot", "intervening-turnover"]) {
		const changed = structuredClone(data);
		const a = changed.actions.find((a) => a.actionNumber === 451);
		if (boundary === "later-clock") {
			a.clock = "PT06M26.00S";
		}
		if (boundary === "different-victim") {
			a.foulDrawnPersonId = changed.teams.find((team) => team.id === 1611661331)
				.players.find((player) => player.starter && player.id !== 1631007).id;
		}
		if (boundary === "two-free-throws") {
			a.qualifiers = ["2freethrow"];
		}
		if (boundary === "missed-shot") {
			changed.actions.find((a) => a.actionNumber === 450).shotResult = "Missed";
		}
		if (boundary === "intervening-turnover") {
			changed.actions.push({ ...common, actionNumber: 452, orderNumber: 4415000, actionType: "turnover",
				subType: "traveling", teamId: 1611661331, personId: 1631007 });
		}
		const unlinked = compileReplay(changed).scenes.find((scene) => scene.action.actionNumber === 451);
		assert(unlinked.andOneShotIndex === undefined, `and-one link crossed ${boundary}`);
	}
});

Deno.test("automatic selection orders completed games across leagues and excludes exhibitions", async () => {
	const originalFetch = globalThis.fetch;
	const requests = [];
	const entry = (gameId, gameDateTimeUTC, gameStatus = 3) => ({ gameId, gameDateTimeUTC, gameStatus });
	let nba = [
		entry("0022600001", "2026-10-20T19:00:00Z"),
		entry("0012600001", "2026-10-30T19:00:00Z"),
		entry("0032600001", "2026-10-30T19:00:00Z"),
		entry("0022600002", "2026-10-30T19:00:00Z", 2),
		entry("0022600003", "2026-10-30T19:00:00Z", 1),
		entry("0042600001", "2026-10-22T19:00:00Z"),
		entry("0052600001", "2026-10-23T19:00:00Z"),
		entry("0062600001", "2026-10-24T19:00:00Z"),
		entry("0022600004", "invalid"),
	];
	let wnba = [
		entry("1012600001", "2026-10-30T19:00:00Z"),
		entry("1032600001", "2026-10-30T19:00:00Z"),
		entry("1022600001", "2026-10-24T19:00:00Z"),
		entry("1042600001", "2026-10-25T19:00:00Z"),
		entry("1042600001", "2026-10-25T19:00:00Z"),
		entry("1052600001", "2026-10-21T19:00:00Z"),
	];
	globalThis.fetch = (url) => {
		requests.push(String(url));
		const games = String(url).endsWith("league=wnba") ? wnba : nba;
		return Promise.resolve(Response.json({ leagueSchedule: { gameDates: [{ games }] } }));
	};
	try {
		assert(JSON.stringify(await loadRecentGameIds()) === '["1042600001","1022600001","0062600001"]',
			"wrong chronology, eligibility, tie break or candidate limit");
		assert(requests.length === 2 && requests.every((url) => url.includes("/schedule?league=")),
			"both schedules must be requested");
		wnba = [];
		assert(JSON.stringify(await loadRecentGameIds()) === '["0062600001","0052600001","0042600001"]',
			"NBA postseason games were excluded");
		nba = [];
		wnba = [entry("1052600001", "2026-10-21T19:00:00Z")];
		assert(JSON.stringify(await loadRecentGameIds()) === '["1052600001"]', "WNBA cup was excluded");
		wnba = [];
		let failed = false;
		try {
			await loadRecentGameIds();
		} catch (error) {
			failed = error.message.includes("No completed");
		}
		assert(failed, "empty schedules must fail without a local demo");
		for (const response of [new Response("unavailable", { status: 503 }), Response.json({})]) {
			globalThis.fetch = () => Promise.resolve(response.clone());
			failed = false;
			try {
				await loadRecentGameIds();
			} catch (error) {
				failed = /HTTP 503|missing games/.test(error.message);
			}
			assert(failed, "schedule failures must not use a fallback");
		}
	} finally {
		globalThis.fetch = originalFetch;
	}
});

Deno.test("roster positions preserve duplicate and hybrid roles without inventing missing positions", async () => {
	const gameId = "0022600007";
	const players = ["G", "G", "F-G", "C-F", ""].map((position, index) => ({
		personId: index + 1,
		position,
		starter: "1",
	}));
	const boxscore = { game: {
		gameId,
		gameStatus: 3,
		gameTimeUTC: "2026-10-25T00:00:00Z",
		awayTeam: { teamId: 1610612743, teamTricode: "DEN", players },
		homeTeam: { teamId: 1610612760, teamTricode: "OKC", players },
	} };
	const normalized = normalizeGame(gameId, boxscore, { game: { gameId, actions: [{ actionNumber: 1 }] } });
	assert(JSON.stringify(normalized.teams[0].players.map((player) => player.position)) ===
		'["G","G","F-G","C-F",""]', "normalization invented unique starter positions");
	for (const [league, season] of [["nba", "2026-27"], ["wnba", "2026"]]) {
		const data = {
			league,
			season,
			teams: [{
				id: 1610612738,
				code: "BOS",
				players: ["PG", "SG", "SF", "PF", "C", "", ""].map((position, index) => ({
					id: index + 1,
					position,
					boxscorePosition: position,
					positionSource: position ? "boxscore" : null,
				})),
			}],
		};
		const original = JSON.stringify(data);
		const enriched = await loadRosterPositions(data, (path) => {
			assert(path === `roster/1610612738?season=${season}&league=${league}`, "wrong roster season or league");
			return Promise.resolve({ resultSets: [{
				name: "CommonTeamRoster",
				headers: ["POSITION", "PLAYER_ID"],
				rowSet: [["G", 1], ["G", 2], ["F-G", 3], ["F", 4], ["C-F", 5], ["", 7], ["C", 99]],
			}] });
		});
		assert(JSON.stringify(enriched.teams[0].players.map((player) => player.position)) ===
			'["G","G","F-G","F","C-F","",""]', "roster positions were replaced by artificial slots");
		assert(enriched.teams[0].players[0].positionSource === "roster", "missing roster provenance");
		assert(enriched.teams[0].players[0].boxscorePosition === "PG", "game-specific position was lost");
		assert(enriched.teams[0].players.length === 7, "season roster changed the game's participants");
		assert(JSON.stringify(data) === original, "roster loading mutated its input");
		for (const failure of [null, { resultSets: [] }]) {
			const fallback = await loadRosterPositions(data, () => {
				if (failure === null) {
					throw new Error("HTTP 503");
				}
				return Promise.resolve(failure);
			});
			assert(JSON.stringify(fallback) === original, "unavailable roster invented player positions");
		}
	}
});

Deno.test("an explicit ID loads game feeds and both season rosters from the backend", async () => {
	const boxscore = await loadFeed("boxscore/0022600094");
	const playByPlay = await loadFeed("playbyplay/0022600094");
	const originalFetch = globalThis.fetch;
	const requests = [];
	globalThis.fetch = (url) => {
		requests.push(String(url));
		if (/\/(roster|players)\//.test(String(url))) {
			const { pathname, search } = new URL(url);
			return loadFeed(pathname.slice(1) + search).then((feed) => Response.json(feed));
		}
		return Promise.resolve(Response.json(String(url).includes("boxscore/") ? boxscore : playByPlay));
	};
	try {
		const game = await loadReplayData("0022600094");
		assert(game.gameId === "0022600094", "wrong backend game");
		assert(
			requests.length === 6 && requests.every((url) => url.startsWith("https://nba-spielplan.tehes.workers.dev/")),
			"explicit ID must use the backend only",
		);
		assert(checkReplay(game).errors.length === 0, "normalized backend feeds failed validation");
	} finally {
		globalThis.fetch = originalFetch;
	}
});

Deno.test("WNBA feeds use their league, teams, season and ten-minute quarters", async () => {
	const boxscore = await loadFeed("boxscore/1042600304?league=wnba");
	const playByPlay = await loadFeed("playbyplay/1042600304?league=wnba");
	const original = JSON.stringify([boxscore, playByPlay]);
	const originalFetch = globalThis.fetch;
	const requests = [];
	globalThis.fetch = (url) => {
		requests.push(String(url));
		if (/\/(roster|players)\//.test(String(url))) {
			const { pathname, search } = new URL(url);
			return loadFeed(pathname.slice(1) + search).then((feed) => Response.json(feed));
		}
		return Promise.resolve(Response.json(String(url).includes("boxscore/") ? boxscore : playByPlay));
	};
	try {
		const data = await loadReplayData("1042600304");
		assert(
			requests.length === 6 && requests.every((url) => new URL(url).searchParams.get("league") === "wnba"),
			"wrong league endpoint",
		);
		assert(data.league === "wnba" && data.season === "2026", "wrong WNBA season");
		assert(data.sources.boxscore === requests[0] && data.sources.playByPlay === requests[1], "wrong source URLs");
		const atlanta = data.teams.find((team) => team.code === "ATL");
		assert(getTeamName(atlanta) === "Atlanta Dream", "WNBA team became an NBA team");
		assert(getTeamName({ code: "ATL" }) === "Atlanta Hawks", "old NBA snapshots lost their team");
		assert(getTeamColors(atlanta).shirt === "#e3173e", "wrong WNBA palette");
		assert(getTeamLogo(atlanta) === "./img/WNBA/ATL.svg", "wrong WNBA logo");
		assert(getTeamLogo({ code: "ATL" }) === "./img/NBA/ATL.svg", "wrong NBA logo");
		const replay = compileReplay(data);
		for (const quarter of replay.quarters) {
			const frame = getReplayFrame(replay, quarter.time);
			assert(frame.clock === 600, "WNBA quarter did not start at 10:00");
			const next = replay.scenes.find((scene) => scene.action.period === quarter.period && scene.clockTo < 600);
			assert(next.clockFrom === 600, "first live gap added two NBA minutes");
		}
		const end = getReplayFrame(replay, replay.duration);
		assert(JSON.stringify(end.score) === "[67,62]", "wrong WNBA final score");
		const at = replay.duration / 2;
		const middle = JSON.stringify(getReplayFrame(replay, at));
		getReplayFrame(replay, 0);
		assert(JSON.stringify(getReplayFrame(replay, at)) === middle, "WNBA seeking changed state");
		assert(checkReplay(data, replay).errors.length === 0, "WNBA game failed validation");
		assert(JSON.stringify([boxscore, playByPlay]) === original, "normalization mutated WNBA feeds");
	} finally {
		globalThis.fetch = originalFetch;
	}
});

Deno.test("shot geometry is checked consistently across positions and basket sides", async () => {
	const boxscore = await loadFeed("boxscore/0022600094");
	const playByPlay = await loadFeed("playbyplay/0022600094");
	const shot = playByPlay.game.actions.find((action) => action.isFieldGoal);
	for (const side of ["left", "right"]) {
		for (const [x, y] of [[8, 5], [20, 50], [30, 90], [75, 40]]) {
			const validX = side === "left" ? x : 100 - x;
			const hoopX = side === "left" ? 5.25 : 88.75;
			const distance = Math.hypot(validX * 0.94 - hoopX, y * 0.5 - 25);
			for (const mirrored of [false, true]) {
				Object.assign(shot, { x: mirrored ? 100 - validX : validX, y, side, shotDistance: distance });
				const original = JSON.stringify(playByPlay);
				const data = normalizeGame(boxscore.game.gameId, boxscore, playByPlay);
				const normalized = data.actions.find((action) => action.actionNumber === shot.actionNumber);
				assert(Math.abs(normalized.x - validX) < 0.00001 && normalized.y === y, "wrong geometry");
				assert(Boolean(normalized.coordinateCorrection) === mirrored, "consistent shot was changed");
				assert(!mirrored || normalized.sourceX === shot.x, "missing original coordinate");
				assert(JSON.stringify(playByPlay) === original, "raw feed was mutated");
			}
		}
	}
	shot.shotDistance = 40;
	let rejected = false;
	try {
		normalizeGame(boxscore.game.gameId, boxscore, playByPlay);
	} catch (error) {
		rejected = error.message.includes("coordinates contradict");
	}
	assert(rejected, "contradictory geometry was accepted");
	shot.shotDistance = null;
	const data = normalizeGame(boxscore.game.gameId, boxscore, playByPlay);
	assert(
		data.actions.find((action) => action.actionNumber === shot.actionNumber).x === shot.x,
		"missing distance caused a guessed correction",
	);
});

Deno.test("normalization rejects unfinished games and mismatched feed IDs", async () => {
	const boxscore = await loadFeed("boxscore/0022600094");
	const playByPlay = await loadFeed("playbyplay/0022600094");
	for (const variant of ["unfinished", "wrong ID"]) {
		const changed = structuredClone(boxscore);
		if (variant === "unfinished") {
			changed.game.gameStatus = 2;
		} else {
			changed.game.gameId = "0022600007";
		}
		let rejected = false;
		try {
			normalizeGame("0022600094", changed, playByPlay);
		} catch (error) {
			rejected = variant === "unfinished" ? error.message.includes("completed") : error.message.includes("IDs");
		}
		assert(rejected, `${variant} was accepted`);
	}
});

Deno.test("HTTP failures remain errors and never load a substitute game", async () => {
	const originalFetch = globalThis.fetch;
	globalThis.fetch = () => Promise.resolve(new Response("Unavailable", { status: 404 }));
	try {
		let rejected = false;
		try {
			await loadReplayData("0022609999");
		} catch (error) {
			rejected = error.message.includes("HTTP 404");
		}
		assert(rejected, "backend failure must not fall back to another game");
	} finally {
		globalThis.fetch = originalFetch;
	}
});

Deno.test("known inconsistent HOU-SAS feeds still fail replay validation", async () => {
	const boxscore = await loadFeed("boxscore/0022600009");
	const playByPlay = await loadFeed("playbyplay/0022600009");
	const report = checkReplay(normalizeGame("0022600009", boxscore, playByPlay));
	assert(report.errors.length > 0, "inconsistent feeds were silently accepted");
});

Deno.test("unlisted people in technical fouls remain team events without changing court state", async () => {
	const data = await loadGame("0022600007");
	const previous = data.actions.find((action) => action.actionType === "rebound" && action.personId);
	const action = {
		actionNumber: 10000,
		orderNumber: previous.orderNumber + 0.1,
		period: previous.period,
		clock: previous.clock,
		scoreAway: previous.scoreAway,
		scoreHome: previous.scoreHome,
		actionType: "foul",
		subType: "technical",
		teamId: data.teams[0].id,
		personId: 204005,
		description: "S. Kerr technical technical FOUL (1 Tech)",
	};
	data.actions.push(action);
	const original = JSON.stringify(data);
	const replay = compileReplay(data);
	const scene = replay.scenes.find((scene) => scene.action.actionNumber === action.actionNumber);
	const before = replay.scenes[replay.scenes.indexOf(scene) - 1].frames.at(-1);
	assert(!replay.players.some((player) => player.id === action.personId), "invented a court player");
	assert(scene.action.description === action.description && scene.action.teamId === action.teamId, "lost team event");
	for (const frame of scene.frames) {
		assert(JSON.stringify(frame.players) === JSON.stringify(before.players), "team foul moved players");
		assert(JSON.stringify(frame.ball) === JSON.stringify(before.ball), "team foul changed the ball");
		assert(frame.possession === before.possession, "team foul changed possession");
	}
	const time = scene.start + scene.eventAt;
	const first = getReplayFrame(replay, time);
	getReplayFrame(replay, replay.duration);
	assert(JSON.stringify(getReplayFrame(replay, time)) === JSON.stringify(first), "team foul seeking changed");
	assert(JSON.stringify(data) === original, "source action was mutated");
	assert(checkReplay(data, replay).errors.length === 0, "team foul failed replay validation");
	for (const variant of ["personal", "shot", "substitution", "unknown team"]) {
		Object.assign(action, { actionType: "foul", subType: "technical", teamId: data.teams[0].id });
		if (variant === "personal") {
			action.subType = "personal";
		} else if (variant === "unknown team") {
			action.teamId = -1;
		} else {
			action.actionType = variant === "shot" ? "2pt" : "substitution";
		}
		let rejected = false;
		try {
			compileReplay(data);
		} catch (error) {
			rejected = error.message === "Unknown replay player: 204005";
		}
		assert(rejected, `${variant} incorrectly used the team fallback`);
	}
});

Deno.test("synthetic overtime boundaries use five-minute clocks and OT labels, including multiple OT", async () => {
	for (const file of ["0022600007", "1042600304"]) {
		const data = await loadGame(file);
		const end = data.actions.find((action) => action.actionType === "game");
		data.actions = data.actions.filter((action) => action.actionType !== "game");
		let orderNumber = Math.max(...data.actions.map((action) => action.orderNumber));
		let actionNumber = Math.max(...data.actions.map((action) => action.actionNumber));
		for (const period of [5, 6]) {
			for (const subType of ["start", "end"]) {
				data.actions.push({
					...end,
					actionNumber: ++actionNumber,
					orderNumber: ++orderNumber,
					actionType: "period",
					subType,
					period,
					clock: subType === "start" ? "PT05M00.00S" : "PT00M00.00S",
				});
			}
		}
		data.actions.push({ ...end, actionNumber: ++actionNumber, orderNumber: ++orderNumber, period: 6 });
		const replay = compileReplay(data);
		for (const period of [5, 6]) {
			const quarter = replay.quarters.find((quarter) => quarter.period === period);
			const frame = getReplayFrame(replay, quarter.time);
			assert(frame.clock === 300 && frame.scene.banner === `OT${period - 4}`, `incorrect OT${period - 4} start`);
			const endScene = replay.scenes.find((scene) =>
				scene.action.period === period && scene.action.subType === "end"
			);
			assert(endScene.banner === `OT${period - 4} · 0:00`, "incorrect overtime end label");
		}
		assert(checkReplay(data, replay).errors.length === 0, "synthetic overtime boundaries failed validation");
	}
});

Deno.test("inactive substitution outs require unique same-period entry evidence and preserve the source", async () => {
	const source = await loadGame("0012600033");
	const original = JSON.stringify(source);
	const replay = compileReplay(source);
	const change = replay.scenes.find((scene) => scene.related.some((action) => action.actionNumber === 425));
	const correction = change.substitutionCorrections?.[0];
	assert(correction?.sourcePersonId === 1643633 && correction.personId === 1642502 &&
		correction.evidenceActionNumber === 479, "inactive outgoing player was not resolved from the later entry");
	assert(change.related.find((action) => action.actionNumber === 425).personId === 1643633,
		"correction replaced the recorded outgoing player");
	const shot = replay.scenes.find((scene) => scene.action.actionNumber === 447);
	assert(shot.lineups[shot.attackTeam].includes(1642939), "Kelly is missing from the later shot lineup");
	assert(!change.lineups[shot.attackTeam].includes(1642502), "resolved outgoing player stayed on court");
	assert(checkReplay(source, replay).errors.length === 0, "resolved game failed replay validation");
	assert(JSON.stringify(source) === original, "substitution correction mutated source data");
	for (const variant of ["missing entry", "earlier participation", "ambiguous", "next period", "unbalanced", "duplicate"]) {
		const data = structuredClone(source);
		const outgoing = data.actions.find((action) => action.actionNumber === 425);
		const incoming = data.actions.find((action) => action.actionNumber === 424);
		if (variant === "missing entry") {
			data.actions = data.actions.filter((action) => action.orderNumber <
				source.actions.find((action) => action.actionNumber === 479).orderNumber);
		} else if (variant === "unbalanced") {
			data.actions = data.actions.filter((action) => action !== incoming);
		} else if (variant === "duplicate") {
			incoming.personId = 1631207;
		} else if (variant === "next period") {
			data.actions = data.actions.filter((action) => action.orderNumber <= incoming.orderNumber);
			data.actions.push({ ...incoming, actionNumber: 90001, orderNumber: incoming.orderNumber + 1,
				period: outgoing.period + 1, personId: 1642502 });
		} else {
			data.actions.push({ ...incoming, actionNumber: 90001, orderNumber: incoming.orderNumber + 0.5,
				clock: "PT08M57.00S", personId: variant === "ambiguous" ? 1642954 : 1642502,
				actionType: variant === "ambiguous" ? "substitution" : "rebound",
				subType: variant === "ambiguous" ? "in" : "offensive" });
		}
		let rejected = false;
		try {
			compileReplay(data);
		} catch (error) {
			rejected = variant === "unbalanced" ? error.message.includes("Unbalanced substitutions")
				: variant === "duplicate" ? error.message.includes("Duplicate active players")
				: error.message.includes("Invalid substitution 425");
		}
		assert(rejected, `${variant}: unsupported substitution was accepted or failed later`);
	}
});

Deno.test("formation lookahead stops before an offensive substitution introduces the later shooter", async () => {
	const data = await loadGame("0022600007");
	const [away, home] = data.teams;
	const victim = home.players.find((player) => player.starter);
	const outgoing = home.players.filter((player) => player.starter).at(-1);
	const incoming = home.players.find((player) => !player.starter);
	const defender = away.players.find((player) => player.starter);
	const tip = data.actions.find((action) => action.actionType === "jumpball");
	away.score = 0;
	home.score = 1;
	const common = { period: 1, clock: "PT08M44.00S", scoreAway: "0", scoreHome: "1" };
	data.actions = [
		{ actionType: "period", subType: "start", clock: "PT12M00.00S", scoreHome: "0" },
		{ ...tip, scoreAway: "0", scoreHome: "0", teamId: home.id, jumpBallRecoverdPersonId: victim.id },
		{
			actionType: "foul",
			subType: "personal",
			descriptor: "shooting",
			teamId: away.id,
			personId: defender.id,
			foulDrawnPersonId: victim.id,
			possession: home.id,
			scoreHome: "0",
		},
		{ actionType: "freethrow", subType: "1 of 2", teamId: home.id, personId: victim.id, shotResult: "Made" },
		{ actionType: "substitution", subType: "out", teamId: home.id, personId: outgoing.id },
		{ actionType: "substitution", subType: "in", teamId: home.id, personId: incoming.id },
		{ actionType: "freethrow", subType: "2 of 2", teamId: home.id, personId: victim.id, shotResult: "Missed" },
		{ actionType: "rebound", subType: "offensive", teamId: home.id, personId: victim.id },
		{
			actionType: "3pt",
			subType: "Jump Shot",
			teamId: home.id,
			personId: incoming.id,
			x: 75,
			y: 20,
			isFieldGoal: 1,
			shotResult: "Missed",
			clock: "PT08M39.00S",
		},
		{ actionType: "game", subType: "end", clock: "PT00M00.00S" },
	].map((action, index) => ({ ...common, ...action, actionNumber: index + 1, orderNumber: index + 1 }));
	const replay = compileReplay(data);
	const foul = replay.scenes.find((scene) => scene.kind === "foul");
	const shot = replay.scenes.find((scene) => scene.kind === "3pt");
	assert(foul.formation.evidenceActionNumber === null, "pre-substitution formation used a later lineup's finish");
	assert(!foul.lineups[home.id].includes(incoming.id), "substitute appeared before the substitution");
	assert(
		shot.lineups[home.id].includes(incoming.id) && !shot.lineups[home.id].includes(outgoing.id),
		"later shot did not use the updated lineup",
	);
	assert(checkReplay(data, replay).errors.length === 0, "substitution scenario failed replay validation");
});

Deno.test("recorded MIN-CLE same-clock steal stays before Dosunmu's substitution", async () => {
	const data = await loadGame("0022600120");
	const raw = await loadFeed("playbyplay/0022600120");
	const original = JSON.stringify(data);
	const sourceSubstitution = raw.game.actions.find((action) => action.actionNumber === 254);
	const sourceTurnover = raw.game.actions.find((action) => action.actionNumber === 385);
	assert(sourceSubstitution.orderNumber < sourceTurnover.orderNumber, "fixture lost the original ordering conflict");
	assert(sourceSubstitution.personId === sourceTurnover.stealPersonId &&
		sourceSubstitution.period === sourceTurnover.period && sourceSubstitution.clock === sourceTurnover.clock,
		"fixture no longer records the outgoing stealer at the same clock");
	const replay = compileReplay(data);
	const turnover = replay.scenes.find((scene) => scene.action.actionNumber === 385);
	const substitution = replay.scenes.find((scene) => scene.related.some((action) => action.actionNumber === 254));
	assert(turnover.start < substitution.start, "recorded steal still follows the substitution");
	assert(turnover.related.some((action) => action.actionNumber === 386), "recorded steal annotation was lost");
	assert(turnover.lineups[sourceSubstitution.teamId].includes(sourceSubstitution.personId), "stealer is inactive");
	assert(!substitution.lineups[sourceSubstitution.teamId].includes(sourceSubstitution.personId), "player never left");
	assert(replay.quarters.some((quarter) => quarter.period === 5), "recorded overtime was lost");
	assert(JSON.stringify(replay.finalScore) === JSON.stringify([125, 127]), "recorded overtime score changed");
	assert(checkReplay(data, replay).errors.length === 0, "recorded MIN-CLE replay failed validation");
	assert(JSON.stringify(data) === original, "source events were rewritten");
});

Deno.test("same-clock steals precede an outgoing player's substitution and retain linked events", async () => {
	const data = await loadGame("0022600007");
	const [away, home] = data.teams;
	const outgoing = away.players.find((player) => player.starter);
	const incoming = away.players.find((player) => !player.starter);
	const actor = home.players.find((player) => player.starter);
	data.actions = data.actions.slice(0, 2);
	const base = { period: 1, clock: "PT11M50.00S", scoreAway: "0", scoreHome: "0", qualifiers: [] };
	data.actions.push(
		{ ...base, actionNumber: 100, orderNumber: 7000000, actionType: "timeout", subType: "full", teamId: away.id },
		{
			...base, actionNumber: 101, orderNumber: 7000001, actionType: "substitution", subType: "out",
			teamId: away.id, personId: outgoing.id,
		},
		{
			...base, actionNumber: 102, orderNumber: 7000002, actionType: "substitution", subType: "in",
			teamId: away.id, personId: incoming.id,
		},
		{
			...base, actionNumber: 103, orderNumber: 7000003, actionType: "turnover", subType: "lost ball",
			teamId: home.id, personId: actor.id, stealPersonId: outgoing.id,
		},
		{
			...base, actionNumber: 104, orderNumber: 7000004, actionType: "steal", subType: "",
			teamId: away.id, personId: outgoing.id,
		},
		{
			...base, actionNumber: 105, orderNumber: 7000005, actionType: "foul", subType: "personal",
			teamId: home.id, personId: actor.id, foulDrawnPersonId: incoming.id, possession: away.id,
		},
	);
	const source = JSON.stringify(data);
	const replay = compileReplay(data);
	const steal = replay.scenes.find((scene) => scene.action.actionNumber === 103);
	const substitution = replay.scenes.find((scene) => scene.kind === "substitution");
	const incomingEvent = replay.scenes.at(-1);
	assert(steal.start < substitution.start, "outgoing stealer was removed before the steal");
	assert(substitution.start < incomingEvent.start, "incoming participant acted before entering");
	assert(steal.related.some((action) => action.actionNumber === 104), "linked steal annotation was lost");
	assert(steal.lineups[away.id].includes(outgoing.id), "stealer is absent from the action lineup");
	assert(substitution.lineups[away.id].includes(incoming.id), "substitution did not update the lineup");
	assert(replay.scenes.find((scene) => scene.kind === "timeout").start < steal.start, "unrelated event order changed");
	for (const scene of replay.scenes) {
		for (const frame of scene.frames) {
			assert(
				!frame.ball.owner || frame.players.some((player) => player.id === frame.ball.owner && player.opacity > 0),
				"hidden ball owner",
			);
		}
	}
	const time = steal.start + steal.eventAt;
	const frame = JSON.stringify(getReplayFrame(replay, time));
	getReplayFrame(replay, replay.duration);
	assert(JSON.stringify(getReplayFrame(replay, time)) === frame, "seeking changed the corrected scene");
	assert(JSON.stringify(data) === source, "source events were rewritten");
	assert(JSON.stringify(compileReplay(data).scenes) === JSON.stringify(replay.scenes), "ordering is not deterministic");
	for (const [period, clock] of [[1, "PT11M49.00S"], [2, base.clock]]) {
		const boundary = structuredClone(data);
		for (const action of boundary.actions.filter((action) => [103, 104, 105].includes(action.actionNumber))) {
			action.period = period;
			action.clock = clock;
		}
		const unchanged = compileReplay(boundary);
		assert(
			unchanged.scenes.findIndex((scene) => scene.kind === "substitution") <
				unchanged.scenes.findIndex((scene) => scene.action.actionNumber === 103),
			"ordering crossed a clock or period boundary",
		);
	}
	const conflict = structuredClone(data);
	conflict.actions.find((action) => action.actionNumber === 103).assistPersonId = incoming.id;
	const unresolved = compileReplay(conflict);
	assert(
		unresolved.scenes.findIndex((scene) => scene.kind === "substitution") <
			unresolved.scenes.findIndex((scene) => scene.action.actionNumber === 103),
		"conflicting lineup evidence was silently resolved",
	);
});

Deno.test("same-clock substitution chains display only the final lineup while preserving all actions", async () => {
	const data = await loadGame("0022600007");
	const [away, home] = data.teams;
	const returning = home.players.filter((player) => player.starter).at(-1);
	const temporary = home.players.find((player) => !player.starter);
	const outgoing = away.players.filter((player) => player.starter).at(-1);
	const incoming = away.players.find((player) => !player.starter);
	data.actions = data.actions.slice(0, 3);
	const last = data.actions.at(-1);
	away.score = Number(last.scoreAway);
	home.score = Number(last.scoreHome);
	let actionNumber = Math.max(...data.actions.map((action) => action.actionNumber));
	let orderNumber = Math.max(...data.actions.map((action) => action.orderNumber));
	for (
		const [teamId, personId, subType] of [
			[home.id, returning.id, "out"],
			[home.id, temporary.id, "in"],
			[away.id, outgoing.id, "out"],
			[away.id, incoming.id, "in"],
			[home.id, temporary.id, "out"],
			[home.id, returning.id, "in"],
		]
	) {
		data.actions.push({
			actionNumber: ++actionNumber,
			orderNumber: ++orderNumber,
			actionType: "substitution",
			subType,
			teamId,
			personId,
			period: last.period,
			clock: last.clock,
			scoreAway: last.scoreAway,
			scoreHome: last.scoreHome,
		});
	}
	const replay = compileReplay(data);
	const scene = replay.scenes.at(-1);
	const finalFrame = getReplayFrame(replay, replay.duration);
	assert(scene.related.length === 6, "grouped feed actions were lost");
	assert(
		finalFrame.players.filter((player) => player.opacity === 1).length === 10,
		"final frame must show exactly ten players",
	);
	assert(
		finalFrame.players.find((player) => player.id === temporary.id).opacity === 0,
		"temporary substitute remained visible",
	);
	assert(
		finalFrame.players.find((player) => player.id === returning.id).opacity === 1,
		"returning player disappeared",
	);
	assert(
		scene.lineups[away.id].includes(incoming.id) && !scene.lineups[away.id].includes(outgoing.id),
		"other team's actual change was lost",
	);
	assert(checkReplay(data, replay).errors.length === 0, "substitution chain failed replay validation");
});

Deno.test("recorded shot sides determine baskets for both teams before and after halftime", async () => {
	const data = await loadGame("0022600007");
	for (const action of data.actions) {
		if (action.isFieldGoal) {
			action.x = 100 - action.x;
			action.side = action.side === "right" ? "left" : "right";
		}
	}
	const replay = compileReplay(data);
	for (const scene of replay.scenes.filter((scene) => scene.action.isFieldGoal)) {
		const expectedHoop = scene.action.side === "left" ? 5.25 : 88.75;
		assert(scene.hoop.x === expectedHoop, `shot ${scene.action.actionNumber} targets the wrong basket`);
		assert(
			Math.abs(scene.shotPoint.x - scene.action.x * 0.94) < 0.00001 &&
				Math.abs(scene.shotPoint.y - scene.action.y * 0.5) < 0.00001,
			"recorded shot coordinates were changed",
		);
		const frame = getReplayFrame(replay, scene.start + scene.releaseAt);
		assert(frame.scene === scene, "seeking lost the shot scene");
	}
	for (const scene of replay.scenes.filter((scene) => scene.kind === "freethrow")) {
		const home = data.teams.find((team) => team.home);
		const shootsLeft = (scene.action.teamId === home.id) === (scene.action.period <= 2);
		const release = scene.frames.find((frame) => Math.abs(frame.time - scene.releaseAt) < 0.00001);
		const shooter = release.players.find((player) => player.id === scene.action.personId);
		assert(shooter.x === (shootsLeft ? 19 : 75), "free throw uses the wrong side");
	}
	assert(checkReplay(data, replay).errors.length === 0, "reversed basket replay failed validation");
});

Deno.test("explicit rebound links and missing-field fallback preserve all reference choreography", async () => {
	for (const id of ["0022600007", "0022600008", "0022600094"]) {
		const data = await loadGame(id);
		const explicit = compileReplay(structuredClone(data));
		for (const action of data.actions) {
			delete action.shotActionNumber;
		}
		const fallback = compileReplay(data);
		explicit.scenes.forEach((scene, index) => {
			assert(
				JSON.stringify(scene.frames) === JSON.stringify(fallback.scenes[index].frames),
				"choreography changed",
			);
			if (scene.kind === "rebound") {
				assert(
					explicit.scenes[scene.reboundShotIndex]?.action.actionNumber === scene.action.shotActionNumber,
					"rebound did not resolve its explicit shot ID",
				);
			}
		});
		assert(explicit.duration === fallback.duration, "reference timing changed");
	}
});

Deno.test("second chances keep off-ball positions instead of swapping the next rebounder with a teammate", async () => {
	let checked = 0;
	for (const id of ["0022600007", "0022600008", "0022600094", "0022600105", "0022600120", "1042600304"]) {
		const data = await loadGame(id);
		const replay = compileReplay(data);
		for (const scene of replay.scenes) {
			if (
				scene.attackContext?.origin !== "second-chance" ||
				scene.spacingDestinations ||
				scene.preparationAt === undefined
			) {
				continue;
			}
			const first = scene.frames[0];
			const excluded = new Set([
				scene.action.personId,
				first.ball.owner,
				scene.continuationMove?.playerId,
			]);
			for (const playerId of scene.lineups[scene.attackTeam]) {
				if (excluded.has(playerId)) {
					continue;
				}
				const from = first.players.find((player) => player.id === playerId);
				const direction = attackDirection(data, scene.attackTeam, scene.action.period);
				const exit = scene.laneExits?.find((move) => move.id === playerId);
				const target = getLaneWaitingPoint(from, direction);
				for (
					const frame of scene.frames.filter((frame) => frame.time <= scene.preparationAt)
				) {
					const to = frame.players.find((player) => player.id === playerId);
					assert(
						Math.hypot(to.x - from.x, to.y - from.y) <= 6.1 ||
							(exit && isInOffensiveLane(from, direction) && !isInOffensiveLane(exit, direction) &&
								Math.hypot(exit.x - target.x, exit.y - target.y) < 0.001 &&
								Math.abs(Math.hypot(to.x - from.x, to.y - from.y) +
									Math.hypot(to.x - target.x, to.y - target.y) -
									Math.hypot(target.x - from.x, target.y - from.y)) < 0.001),
						`${id} action ${scene.action.actionNumber}: unrelated off-ball player crossed the court before preparation`,
					);
				}
				checked++;
			}
		}
	}
	assert(checked > 0, "no second-chance off-ball positions checked");
});

Deno.test("CLE-ATL action 56 prepares the rebounder without exchanging McCollum's position or matchups", async () => {
	const source = await loadGame("0022600144");
	const end = source.actions.findIndex((action) => action.actionNumber === 57);
	assert(end >= 0, "server feed no longer contains the scenario endpoint");
	source.actions = source.actions.slice(0, end + 1);
	for (const mirrored of [false, true]) {
		for (const quick of [false, true]) {
			const data = structuredClone(source);
			for (const action of data.actions) {
				if (mirrored && action.isFieldGoal) {
					action.x = 100 - action.x;
					action.side = action.side === "left" ? "right" : "left";
				}
				if (quick && [56, 57].includes(action.actionNumber)) {
					action.clock = "PT07M28.00S";
				}
			}
			const original = JSON.stringify(data);
			const replay = compileReplay(data);
			const scene = replay.scenes.find((scene) => scene.action.actionNumber === 56);
			const move = scene.reboundMove;
			assert(move?.id === 1629638, "Alexander-Walker has no planned route to rebounding position");
			assert(
				Math.hypot(move.x - scene.hoop.x, move.y - scene.hoop.y) <= 12.001,
				"rebounder was left too far from the basket",
			);
			assert(
				scene.preparationAt + scene.preparationWait < scene.releaseAt,
				"rebound setup leaked into the shot flight",
			);
			const start = getReplayFrame(replay, scene.start + move.startAt);
			const end = getReplayFrame(replay, scene.start + move.startAt + move.duration);
			const mcCollum = (frame) => frame.players.find((player) => player.id === 203468);
			assert(
				Math.hypot(mcCollum(end).x - mcCollum(start).x, mcCollum(end).y - mcCollum(start).y) <= 6.1,
				"McCollum was forced across the court to exchange positions",
			);
			let previous = start.players.find((player) => player.id === move.id);
			for (let step = 1; step <= 100; step++) {
				const at = scene.start + move.startAt + move.duration * step / 100;
				const frame = getReplayFrame(replay, at);
				const player = frame.players.find((player) => player.id === move.id);
				assert(
					Math.hypot(player.x - previous.x, player.y - previous.y) <= 8.01 * move.duration / 100,
					"rebounding setup exceeded its travel speed",
				);
				assert(
					Math.hypot(player.x - mcCollum(frame).x, player.y - mcCollum(frame).y) >= 4.9,
					"rebounder ran through McCollum",
				);
				assert(frame.ball.owner !== move.id, "rebounder received an invented preparation pass");
				previous = player;
			}
			for (let step = 0; step <= 20; step++) {
				const time = move.startAt + move.duration +
					(scene.releaseAt - move.startAt - move.duration) * step / 20;
				const player = getReplayFrame(replay, scene.start + time).players.find((player) =>
					player.id === move.id
				);
				assert(
					Math.hypot(player.x - move.x, player.y - move.y) < 0.01,
					"rebounder drifted after reaching position",
				);
			}
			const at = scene.start + move.startAt + move.duration / 2;
			const middle = getReplayFrame(replay, at);
			getReplayFrame(replay, replay.duration);
			assert(JSON.stringify(middle) === JSON.stringify(getReplayFrame(replay, at)), "seeking changed the setup");
			assert(JSON.stringify(data) === original, "planning mutated source events");
		}
	}
});

Deno.test("personal rebound catches wait for the outcome and respect travel speed, including blocks and shooters", async () => {
	let setups = 0;
	let catches = 0;
	let shooters = 0;
	let blocked = 0;
	for (const id of ["0022600007", "0022600008", "0022600094", "0022600105", "0022600120", "1042600304"]) {
		const replay = compileReplay(await loadGame(id));
		for (const scene of replay.scenes) {
			if (scene.reboundMove) {
				const setup = scene.reboundMove;
				let previous = getReplayFrame(replay, scene.start + setup.startAt)
					.players.find((player) => player.id === setup.id);
				for (let step = 1; step <= 100; step++) {
					const frame = getReplayFrame(replay, scene.start + setup.startAt + setup.duration * step / 100);
					const player = frame.players.find((player) => player.id === setup.id);
					assert(Math.hypot(player.x - previous.x, player.y - previous.y) <= 8.02 * setup.duration / 100,
						"off-ball setup exceeded its speed limit");
					for (const other of frame.players.filter((other) =>
						other.id !== setup.id && scene.lineups[scene.attackTeam].includes(other.id))) {
						assert(Math.hypot(player.x - other.x, player.y - other.y) >= 3,
							`${id}:${scene.action.actionNumber} setup ${setup.id} conflicted with ${other.id} at step ${step}`);
					}
					previous = player;
				}
				setups++;
			}
			const move = scene.reboundRun;
			if (!move) {
				continue;
			}
			assert(move.startAt >= scene.eventAt - 0.001, "catch route anticipated the shot outcome");
			const sample = (time) => getReplayFrame(replay, scene.start + time).players.find((p) => p.id === move.id);
			let previous = sample(move.startAt);
			for (let step = 1; step <= 100; step++) {
				const player = sample(move.startAt + move.duration * step / 100);
				assert(
					Math.hypot(player.x - previous.x, player.y - previous.y) <= 14.02 * move.duration / 100,
					`${id} action ${scene.action.actionNumber}: rebound catch was rushed`,
				);
				previous = player;
			}
			assert(Math.hypot(previous.x - move.x, previous.y - move.y) < 0.02, "catch missed its endpoint");
			catches++;
			shooters += Number(move.id === scene.action.personId);
			blocked += Number(Boolean(scene.action.blockPersonId));
		}
	}
	assert(setups > 0 && catches > 100 && shooters > 0 && blocked > 0, "rebound scenarios were not exercised");
});

Deno.test("an intervening standalone block retains the approach, free ball and continuous seeking", async () => {
	const data = await loadGame("0022600007");
	const baseline = compileReplay(data);
	const original = baseline.scenes.find((scene) =>
		scene.reboundApproach &&
		baseline.scenes[scene.reboundApproach.sceneIndex].action.blockPersonId
	);
	const shot = baseline.scenes[original.reboundApproach.sceneIndex];
	const block = data.actions.find((action) =>
		action.actionType === "block" && action.personId === shot.action.blockPersonId &&
		action.clock === shot.action.clock && action.period === shot.action.period
	);
	// A separate clock prevents buildScenes from merging this block annotation into the shot.
	const shotAction = data.actions.find((action) => action.actionNumber === shot.action.actionNumber);
	shotAction.clock = `PT${clockSeconds(block.clock) + 0.01}S`;
	const replay = compileReplay(data);
	const rebound = replay.scenes.find((scene) => scene.action.actionNumber === original.action.actionNumber);
	assert(rebound.reboundApproach, "explicit link lost the early rebound approach");
	const linkedShot = replay.scenes[rebound.reboundShotIndex];
	assert(linkedShot.action.actionNumber === shot.action.actionNumber, "wrong linked shot");
	const between = replay.scenes.slice(rebound.reboundShotIndex + 1, replay.scenes.indexOf(rebound));
	assert(between.length === 1 && between[0].kind === "block", "fixture block was merged");
	const id = rebound.action.personId;
	const target = rebound.reboundApproach.target;
	for (const scene of [...between, rebound]) {
		const frame = getReplayFrame(replay, scene.start);
		const player = frame.players.find((player) => player.id === id);
		assert(Math.hypot(player.x - target.x, player.y - target.y) < 0.00001, "rebounder jumps at scene boundary");
		assert(frame.ball.owner === null, "ball acquired before the catch");
	}
	assert(checkReplay(data, replay).errors.length === 0, "standalone block failed replay validation");
});

Deno.test("interruptions retain the shot link without rewriting timeout, foul or substitution choreography", async () => {
	for (const kind of ["timeout", "foul", "substitution"]) {
		const data = await loadGame("0022600007");
		const baseline = compileReplay(data);
		const original = baseline.scenes.find((scene) => scene.reboundApproach);
		const shot = baseline.scenes[original.reboundShotIndex];
		data.actions = data.actions.filter((action) => action.orderNumber <= original.action.orderNumber);
		const reboundAction = data.actions.find((action) => action.actionNumber === original.action.actionNumber);
		const team = data.teams.find((team) => team.id === reboundAction.teamId);
		const common = {
			period: reboundAction.period,
			clock: reboundAction.clock,
			scoreAway: reboundAction.scoreAway,
			scoreHome: reboundAction.scoreHome,
			teamId: team.id,
		};
		const order = Math.max(...data.actions.filter((action) => action !== reboundAction).map((a) => a.orderNumber));
		const actionNumber = Math.max(...data.actions.map((action) => action.actionNumber)) + 1;
		if (kind === "substitution") {
			const incoming = team.players.find((player) => !player.starter);
			data.actions.push(
				{
					...common,
					actionType: kind,
					subType: "out",
					personId: reboundAction.personId,
					actionNumber,
					orderNumber: order + 0.1,
				},
				{
					...common,
					actionType: kind,
					subType: "in",
					personId: incoming.id,
					actionNumber: actionNumber + 1,
					orderNumber: order + 0.2,
				},
			);
			reboundAction.personId = incoming.id;
		} else {
			data.actions.push({
				...common,
				actionType: kind,
				subType: kind === "foul" ? "personal" : "full",
				descriptor: "loose ball",
				personId: reboundAction.personId,
				actionNumber,
				orderNumber: order + 0.1,
			});
		}
		data.teams.forEach((team, index) => team.score = Number(index ? common.scoreHome : common.scoreAway));
		const replay = compileReplay(data);
		const rebound = replay.scenes.at(-1);
		assert(
			replay.scenes[rebound.reboundShotIndex].action.actionNumber === shot.action.actionNumber,
			"lost shot link",
		);
		assert(!rebound.reboundApproach, `${kind} was overwritten by an early approach`);
		assert(!replay.scenes[rebound.reboundShotIndex].reboundContinuous, "interrupted ball flight planned");
		assert(checkReplay(data, replay).errors.length === 0, `${kind} scenario failed replay validation`);
		const frame = getReplayFrame(replay, rebound.start + rebound.catchAt);
		assert(frame.ball.owner === reboundAction.personId, "wrong catcher after interruption");
	}
});

Deno.test("invalid explicit references never fall back to an unrelated adjacent shot", async () => {
	for (const reference of ["unknown", "future", "made", "earlier miss"]) {
		const data = await loadGame("0022600007");
		const baseline = compileReplay(data);
		const original = baseline.scenes.find((scene, index) => scene.reboundApproach && index > 30);
		const action = data.actions.find((action) => action.actionNumber === original.action.actionNumber);
		const shotIndex = original.reboundShotIndex;
		const target = reference === "future"
			? baseline.scenes.slice(shotIndex + 2).find((scene) => scene.action.isFieldGoal)
			: baseline.scenes.slice(0, shotIndex).find((scene) =>
				scene.action.isFieldGoal &&
				(reference === "made" ? scene.action.shotResult === "Made" : scene.action.shotResult === "Missed")
			);
		action.shotActionNumber = reference === "unknown" ? 999999 : target.action.actionNumber;
		const replay = compileReplay(data);
		const rebound = replay.scenes.find((scene) => scene.action.actionNumber === action.actionNumber);
		assert(rebound.reboundShotIndex === undefined && !rebound.reboundApproach, `${reference} link accepted`);
		assert(!replay.scenes[shotIndex].reboundContinuous, "adjacent shot incorrectly used the rejected rebound");
		assert(checkReplay(data, replay).errors.length === 0, "rejected link damaged normal rebound handling");
	}
});

Deno.test("timeouts and period breaks clear the court, preserve bench substitutions and return the current lineup", async () => {
	for (const file of ["0022600007", "0022600008", "0022600094"]) {
		const data = await loadGame(file);
		const replay = compileReplay(data);
		let waiting = false;
		let benchSwaps = 0;
		let returns = 0;
		for (const scene of replay.scenes) {
			if (scene.returnAt !== undefined) {
				assert(waiting, "return without an interruption");
				const frame = getReplayFrame(replay, scene.start + scene.returnAt);
				for (const id of Object.values(scene.lineups).flat()) {
					const player = frame.players.find((player) => player.id === id);
					assert(player.opacity === 1 && player.y >= 0 && player.y <= 52, "active player did not return");
				}
				const start = getReplayFrame(replay, scene.start);
				assert(
					start.players.filter((player) => player.opacity === 1).every((player) => player.y < 0),
					"return did not start at the bench",
				);
				waiting = false;
				returns++;
			}
			if (scene.kind === "timeout" || (scene.kind === "period" && scene.action.subType === "end")) {
				waiting = true;
			}
			if (waiting) {
				const frame = getReplayFrame(replay, scene.end - 0.1);
				assert(frame.players.filter((player) => player.opacity === 1).length === 10, "lost active players");
				assert(
					frame.players.filter((player) => player.opacity > 0).every((player) => player.y < 0),
					"players entered the court during the break",
				);
				assert(frame.ball.owner === null, "player took the ball to the bench");
				if (scene.kind === "substitution") {
					benchSwaps++;
					for (const swap of scene.swaps) {
						assert(
							frame.players.find((p) => p.id === swap.out).opacity === 0,
							"outgoing player stayed visible",
						);
						assert(frame.players.find((p) => p.id === swap.in).opacity === 1, "incoming player missing");
					}
				}
			}
		}
		assert(returns > 4 && benchSwaps > 0, "fixture did not cover timeouts, quarters, halftime and bench swaps");
		assert(checkReplay(data, replay).errors.length === 0, "break choreography failed replay validation");
	}
});

Deno.test("shooting fouls respect two-point and three-point territory in both directions", async () => {
	for (
		const file of [
			"0022600007",
			"0022600008",
			"0022600094",
			"1042600304",
		]
	) {
		const data = await loadGame(file);
		for (const reverse of [false, true]) {
			const changed = structuredClone(data);
			if (reverse) {
				for (const action of changed.actions) {
					if (action.isFieldGoal) {
						action.x = 100 - action.x;
						action.side = action.side === "left" ? "right" : "left";
					}
				}
			}
			const replay = compileReplay(changed);
			for (const scene of replay.scenes.filter((item) => item.action.descriptor === "shooting")) {
				const action = scene.action;
				const linkedShot = replay.scenes[scene.andOneShotIndex];
				const frame = linkedShot
					? getReplayFrame(replay, linkedShot.start + linkedShot.foulContactAt)
					: getReplayFrame(replay, scene.start + scene.eventAt);
				const victim = frame.players.find((player) => player.id === action.foulDrawnPersonId);
				const offense = changed.teams.find((team) => team.id !== action.teamId).id;
				const direction = attackDirection(changed, offense, action.period);
				const hoopX = direction === 1 ? 88.75 : 5.25;
				const outside = Math.abs(victim.y - 25) > 22 ||
					Math.hypot(victim.x - hoopX, victim.y - 25) > replay.league.threePointRadius;
				if (action.qualifiers.includes("2freethrow") || action.qualifiers.includes("3freethrow")) {
					assert(
						outside === action.qualifiers.includes("3freethrow"),
						`${file} foul ${action.actionNumber} wrong territory`,
					);
					assert(
						(hoopX - victim.x) * direction > 0 && (victim.x - 47) * direction > 0,
						"foul outside attacking half",
					);
				} else if (action.qualifiers.includes("1freethrow")) {
					const shot = replay.scenes.slice(0, replay.scenes.indexOf(scene)).findLast((item) =>
						item.action.period === action.period && item.action.clock === action.clock &&
						item.action.personId === action.foulDrawnPersonId && item.action.shotResult === "Made" &&
						["2pt", "3pt"].includes(item.kind)
					);
					assert(
						shot && Math.hypot(victim.x - shot.shotPoint.x, victim.y - shot.shotPoint.y) < 0.001,
						"and-one lost recorded shot location",
					);
				}
				assert(
					frame.ball.owner === action.foulDrawnPersonId && victim.jump > 0,
					"shooting foul lost shooter or ball",
				);
			}
		}
	}
});

Deno.test("shooting foul territory can use the following free-throw sequence without qualifiers", async () => {
	const data = await loadGame("0022600094");
	for (const action of data.actions) {
		if (action.actionType === "foul" && action.descriptor === "shooting") {
			delete action.qualifiers;
		}
	}
	const replay = compileReplay(data);
	const foul = replay.scenes.find((scene) => scene.action.actionNumber === 495);
	const victim = getReplayFrame(replay, foul.start + foul.eventAt).players.find((player) =>
		player.id === foul.action.foulDrawnPersonId
	);
	const hoopX = attackDirection(data, data.teams[0].id, foul.action.period) === 1 ? 88.75 : 5.25;
	assert(
		Math.abs(victim.y - 25) > 22 || Math.hypot(victim.x - hoopX, victim.y - 25) > 23.75,
		"three-shot foul stayed inside arc",
	);
});

Deno.test("shooting foul positioning respects the straight corner three-point line", async () => {
	for (const direction of [-1, 1]) {
		for (const freeThrows of [2, 3]) {
			const data = await loadGame("0022600007");
			const [away, home] = data.teams;
			const shooter = home.players.find((player) => player.starter);
			const defender = away.players.find((player) => player.starter);
			const tip = data.actions.find((action) => action.actionType === "jumpball");
			const hoopX = direction === 1 ? 88.75 : 5.25;
			data.actions = [
				{ ...tip, teamId: home.id, jumpBallRecoverdPersonId: shooter.id },
				{
					actionType: "3pt",
					subType: "Jump Shot",
					personId: shooter.id,
					teamId: home.id,
					isFieldGoal: 1,
					shotResult: "Made",
					x: (hoopX - direction * 6) / 0.94,
					y: 4,
					side: direction === 1 ? "right" : "left",
				},
				{
					actionType: "foul",
					subType: "personal",
					descriptor: "shooting",
					personId: defender.id,
					teamId: away.id,
					possession: home.id,
					foulDrawnPersonId: shooter.id,
					qualifiers: [`${freeThrows}freethrow`],
				},
			].map((action, index) => ({
				...action,
				period: 1,
				clock: "PT10M00.00S",
				scoreAway: "0",
				scoreHome: "3",
				actionNumber: index + 1,
				orderNumber: index + 1,
			}));
			const replay = compileReplay(data);
			const foul = replay.scenes.at(-1);
			const victim = getReplayFrame(replay, foul.start + foul.eventAt).players.find((player) =>
				player.id === shooter.id
			);
			assert(
				(Math.abs(victim.y - 25) > 22) === (freeThrows === 3),
				"corner foul is on the wrong side of the straight line",
			);
		}
	}
});

Deno.test("shooting foul formations reserve the finish and complete passes and drives before contact", async () => {
	let passes = 0;
	let drives = 0;
	let planned = 0;
	for (const file of ["0022600007", "0022600008", "0022600094"]) {
		const data = await loadGame(file);
		const replay = compileReplay(data);
		for (const scene of replay.scenes.filter((item) => item.action.descriptor === "shooting")) {
			const shooterId = scene.action.foulDrawnPersonId;
			if (scene.action.qualifiers.includes("1freethrow")) {
				assert(
					scene.foulPassAt === undefined && scene.foulDriveAt === undefined,
					"and-one repeated its approach",
				);
				continue;
			}
			const at = (time) => getReplayFrame(replay, scene.start + time);
			const playerAt = (time) => at(time).players.find((player) => player.id === shooterId);
			if (scene.formation.foulActionNumber === scene.action.actionNumber) {
				planned++;
				assert(
					scene.formation.shooterId === shooterId && scene.formation.evidenceActionNumber === null,
					"foul used a later field goal as its anchor",
				);
				assert(
					JSON.stringify(scene.foulPoint) === JSON.stringify(scene.formation.foulPlan.point),
					"foul changed its planned finish",
				);
				const slot = scene.lineups[scene.attackTeam].indexOf(shooterId);
				const [x, y] = scene.formation.slots[slot];
				const direction = attackDirection(data, scene.attackTeam, scene.action.period);
				assert(
					Math.abs(y - scene.foulPoint.y) < 0.001 &&
						Math.abs((direction === 1 ? x : 94 - x) - scene.foulPoint.x) <= 7.001,
					"formation did not reserve the approach",
				);
			}
			if (scene.foulPassAt !== undefined) {
				passes++;
				const midPass = at((scene.foulPassAt + scene.foulCatchAt) / 2);
				assert(midPass.ball.owner === null && midPass.ball.z > 0.5, "pass did not travel as a free ball");
				assert(at(scene.foulCatchAt).ball.owner === shooterId, "pass was not caught before the drive");
			}
			const start = playerAt(scene.foulDriveAt);
			const gather = playerAt(scene.foulGatherAt);
			const contact = playerAt(scene.eventAt);
			const distance = Math.hypot(gather.x - start.x, gather.y - start.y);
			assert(distance <= (scene.foulGatherAt - scene.foulDriveAt) * 8 + 0.001, "foul approach moved too fast");
			if (distance > 1) {
				drives++;
				const middle = at((scene.foulDriveAt + scene.foulGatherAt) / 2);
				assert(
					middle.ball.owner === shooterId && middle.ball.dribble,
					"approach did not keep the dribbling shooter",
				);
			}
			assert(gather.jump === 0 && contact.jump > 0, "shooting pose started before the gather");
			assert(
				Math.hypot(contact.x - gather.x, contact.y - gather.y) < 0.001,
				"contact still relocated the shooter",
			);
		}
	}
	assert(planned > 0 && passes > 0 && drives > 0, "fixtures did not exercise formations, passes and drives");
});

Deno.test("game-clock gaps pace existing buildup without stretching shots or adding actions", async () => {
	const source = await loadGame("0022600007");
	const ordered = source.actions.slice().sort((a, b) => a.orderNumber - b.orderNumber);
	const shotIndex = ordered.findIndex((action) => action.isFieldGoal);
	const variants = [];
	for (const seconds of [4, 12, 22]) {
		const data = structuredClone(source);
		data.actions = ordered.slice(0, shotIndex + 1).map((action, index) => ({
			...action,
			clock: `PT${index === shotIndex ? 720 - seconds : 720}S`,
		}));
		const replay = compileReplay(data);
		const shot = replay.scenes.at(-1);
		variants.push({ replay, shot });
		assert(shot.liveSeconds === seconds, "wrong elapsed game time");
		assert(replay.scenes.length === variants[0].replay.scenes.length, "pacing invented an event");
		assert(
			Math.abs(getReplayFrame(replay, shot.start + shot.eventAt).clock - (720 - seconds)) < 0.02,
			"game clock did not reach the recorded time at the event",
		);
		const marker = replay.markers.find((item) => ["made", "miss"].includes(item.kind));
		assert(Math.abs(marker.time - shot.start - shot.eventAt) < 0.00001, "shot marker detached from event");
	}
	const [short, medium, long] = variants.map((item) => item.shot);
	assert(short.eventAt < medium.eventAt && medium.eventAt < long.eventAt, "attack rhythms did not differ");
	assert(short.preparationWait === 0 && long.preparationWait > 0, "preparation ignored available time");
	assert(long.eventAt < long.liveSeconds, "long buildup was not compressed");
	for (const { shot } of variants) {
		assert(
			Math.abs((shot.eventAt - shot.releaseAt) - (short.eventAt - short.releaseAt)) < 0.00001,
			"pacing stretched the shot flight",
		);
		assert(
			JSON.stringify(shot.frames.at(-1).score) === JSON.stringify(short.frames.at(-1).score),
			"pacing changed the score",
		);
	}
});

Deno.test("stopped clocks and court returns retain animation time without consuming live time", async () => {
	const data = await loadGame("0022600007");
	const replay = compileReplay(data);
	let inbounds = 0;
	let returns = 0;
	let stopped = 0;
	for (const scene of replay.scenes) {
		if (scene.liveAt > 0) {
			const frame = getReplayFrame(replay, scene.start + scene.liveAt * 0.5);
			assert(frame.clock === scene.clockFrom, "clock ran during return or inbound setup");
			if (scene.returnAt) {
				returns++;
			} else {
				inbounds++;
			}
		}
		if (scene.clockFrom === scene.clockTo) {
			assert(scene.liveSeconds === 0 && !scene.preparationWait, "stopped clock created a buildup budget");
			assert(scene.end > scene.start, "same-clock event lost its animation");
			const frame = getReplayFrame(replay, scene.start + (scene.end - scene.start) * 0.5);
			assert(frame.clock === scene.clockTo, "same-clock event advanced the clock");
			stopped++;
		}
	}
	assert(inbounds > 0 && returns > 0 && stopped > 0, "missing stopped-clock coverage");
});

Deno.test("shot-clock violations prolong the buildup, including a late miss before an offensive rebound", async () => {
	let longAttacks = 0;
	let lateMisses = 0;
	for (const id of ["0022600008", "0022600094", "0022600105"]) {
		const data = await loadGame(id);
		const replay = compileReplay(data);
		const ordinary = structuredClone(data);
		for (const action of ordinary.actions) {
			if (action.actionType === "turnover" && action.subType === "shot clock") {
				action.subType = "lost ball";
			}
		}
		const baseline = compileReplay(ordinary);
		for (const [index, scene] of replay.scenes.entries()) {
			if (scene.kind !== "turnover" || scene.action.subType !== "shot clock") {
				continue;
			}
			assert(scene.shotClockPressure, "shot-clock violation did not constrain planning");
			assert(scene.preparationWait >= baseline.scenes[index].preparationWait, "buildup was shortened");
			const marker = replay.markers.find((item) => item.kind === "shot-clock" && item.time >= scene.start);
			assert(Math.abs(marker.time - scene.start - scene.eventAt) < 0.00001, "violation marker moved");
			const after = scene.frames.at(-1);
			assert(after.ball.owner === null, "ball remained owned after expiration");
			assert(after.possession !== scene.action.teamId, "violation did not change possession");
			if (scene.liveSeconds >= 24) {
				assert(scene.preparationWait > baseline.scenes[index].preparationWait, "buildup was not prolonged");
				assert(scene.eventAt - (scene.liveAt ?? 0) >= 20, "full-clock attack was rushed");
				longAttacks++;
			} else if (scene.liveSeconds <= 3) {
				const rebound = replay.scenes[index - 1];
				const shot = replay.scenes[rebound.reboundShotIndex];
				assert(rebound.action.subType === "offensive" && shot.shotClockPressure, "late miss was ignored");
				assert(
					shot.eventAt - (shot.liveAt ?? 0) >= Math.min(24, shot.liveSeconds * 0.85) - 1.5 &&
						shot.eventAt - (shot.liveAt ?? 0) >=
							baseline.scenes[rebound.reboundShotIndex].eventAt -
								(baseline.scenes[rebound.reboundShotIndex].liveAt ?? 0),
					"movement and preparation did not cover the late miss's shot-clock budget",
				);
				assert(scene.eventAt - (scene.liveAt ?? 0) < 6, "invented a fresh long attack after the miss");
				assert(
					Math.abs(
						(shot.eventAt - shot.releaseAt) -
							(baseline.scenes[rebound.reboundShotIndex].eventAt -
								baseline.scenes[rebound.reboundShotIndex].releaseAt),
					) < 0.00001,
					"shot-clock planning stretched the missed shot's flight",
				);
				lateMisses++;
			}
		}
		assert(checkReplay(data, replay).errors.length === 0, "shot-clock pacing failed validation");
	}
	assert(longAttacks === 4 && lateMisses === 3, "missing shot-clock scenarios");
});

Deno.test("shot-clock lookahead stops at possession changes and does not invent time at a stopped clock", async () => {
	const data = await loadGame("0022600008");
	const original = compileReplay(data);
	const index = original.scenes.findIndex((scene) => scene.action.subType === "shot clock");
	const violation = original.scenes[index];
	const previous = original.scenes[index - 1];
	assert(previous.action.subType === "defensive", "fixture needs a new possession");
	assert(!original.scenes[index - 2].shotClockPressure, "lookahead crossed a possession change");
	const changed = data.actions.find((action) => action.actionNumber === violation.action.actionNumber);
	changed.clock = previous.action.clock;
	const replay = compileReplay(data);
	const sameClock = replay.scenes[index];
	assert(sameClock.preparationWait === 0, "violation invented elapsed time at a stopped clock");
	assert(
		getReplayFrame(replay, sameClock.start + sameClock.eventAt).clock === sameClock.clockTo,
		"violation changed the recorded clock",
	);
});

Deno.test("long preparations move the ball carrier with their defender and preserve seeking and possession", async () => {
	let routes = 0;
	let spacing = 0;
	for (const id of ["0022600007", "0022600008", "0022600094", "0022600105"]) {
		const data = await loadGame(id);
		const replay = compileReplay(data);
		for (const scene of replay.scenes) {
			const route = scene.dribbleRoute;
			if (!route) {
				continue;
			}
			const start = getReplayFrame(replay, scene.start + route.start);
			const carrier = start.players.find((player) => player.id === route.owner);
			const direction = attackDirection(data, scene.attackTeam, scene.action.period);
			const defender = Number(Object.keys(scene.matchups).find((key) => scene.matchups[key] === route.owner));
			let distance = 0;
			let previous = carrier;
			for (let i = 1; i <= 12; i++) {
				const time = scene.start + route.start + (route.end - route.start) * i / 12;
				const frame = getReplayFrame(replay, time);
				const player = frame.players.find((item) => item.id === route.owner);
				const opponent = frame.players.find((item) => item.id === defender);
				assert(frame.ball.owner === route.owner && frame.ball.dribble, "preparation lost dribbling possession");
				assert(
					Math.hypot(frame.ball.x - player.x - 1, frame.ball.y - player.y - 0.8) < 0.00001,
					"ball detached from moving carrier",
				);
				assert(player.x >= 2 && player.x <= 92 && player.y >= 3 && player.y <= 47, "dribble left the court");
				if ((carrier.x - 47) * direction >= 0) {
					assert((player.x - 47) * direction >= 0, "preparation returned to the backcourt");
				}
				assert(Math.hypot(opponent.x - player.x, opponent.y - player.y) < 4.5, "defender stopped following");
				distance += Math.hypot(player.x - previous.x, player.y - previous.y);
				previous = player;
				assert(
					Math.hypot(player.x - carrier.x, player.y - carrier.y) <= 8,
					"preparation invented a long dribble route",
				);
			}
			assert(distance >= 1, "long preparation remained stationary");
			const middle = scene.start + (route.start + route.end) / 2;
			const firstSeek = getReplayFrame(replay, middle);
			getReplayFrame(replay, replay.duration);
			assert(
				JSON.stringify(getReplayFrame(replay, middle)) === JSON.stringify(firstSeek),
				"seeking changed preparation movement",
			);
			for (const move of scene.spacingMoves ?? []) {
				if (!move.duration) {
					continue;
				}
				const halfway = getReplayFrame(replay, scene.start + move.startAt + move.duration / 2);
				const player = halfway.players.find((item) => item.id === move.id);
				assert(
					Math.hypot(player.x - move.from.x, player.y - move.from.y) > 0.1 &&
						Math.hypot(player.x - move.x, player.y - move.y) > 0.1,
					"off-ball adjustment was not distributed over preparation",
				);
				spacing++;
			}
			routes++;
		}
	}
	// Travel now consumes the preparation budget before optional stationary dribble routes.
	assert(routes > 50 && spacing > 0, "missing preparation movement coverage");
});

Deno.test("schematic circulation has free pass flights, visible catches and the recorded finish recipient", async () => {
	let sequences = 0;
	let assists = 0;
	let shotClocks = 0;
	for (const id of ["0022600007", "0022600008", "0022600094", "0022600105"]) {
		const data = await loadGame(id);
		const actions = JSON.stringify(data.actions);
		const replay = compileReplay(data);
		assert(JSON.stringify(data.actions) === actions, "circulation changed source events or statistics");
		for (const scene of replay.scenes) {
			const passes = scene.preparationPasses;
			if (!passes) {
				continue;
			}
			assert(!scene.dribbleRoute, "circulation added time on top of the dribble route");
			assert(passes.length >= 2 && passes.length <= 3, "unbounded circulation");
			assert(new Set(passes.flatMap((pass) => [pass.from, pass.to])).size >= 3, "mechanical two-player pingpong");
			const start = getReplayFrame(replay, scene.start + scene.preparationAt + 0.02);
			for (const pass of passes) {
				assert(
					scene.lineups[scene.attackTeam].includes(pass.from) &&
						scene.lineups[scene.attackTeam].includes(pass.to),
					"pass involved an inactive player or opponent",
				);
				const middle = scene.start + (pass.releaseAt + pass.catchAt) / 2;
				const flight = getReplayFrame(replay, middle);
				assert(flight.ball.owner === null && flight.ball.z > 0.5, "pass did not travel through the air");
				assert(
					JSON.stringify(flight.score) === JSON.stringify(start.score),
					"connection pass changed the score",
				);
				const caught = getReplayFrame(replay, scene.start + pass.catchAt);
				const receiver = caught.players.find((player) => player.id === pass.to);
				assert(caught.ball.owner === pass.to, "pass was not caught by its recipient");
				assert(
					Math.hypot(caught.ball.x - receiver.x - 1, caught.ball.y - receiver.y - 0.8) < 0.00001,
					"pass arrived away from the recipient",
				);
				assert(
					pass.catchAt <= scene.preparationAt + scene.preparationWait + 0.00001,
					"pass exceeded time budget",
				);
				getReplayFrame(replay, replay.duration);
				assert(
					JSON.stringify(getReplayFrame(replay, middle)) === JSON.stringify(flight),
					"pass seeking changed",
				);
			}
			if (["2pt", "3pt"].includes(scene.kind)) {
				const finish = scene.action.assistPersonId || scene.action.personId;
				assert(passes.at(-1).to === finish, "circulation did not reach the recorded finish recipient");
				assert(
					getReplayFrame(replay, scene.start + scene.approachAt).ball.owner === finish,
					"finish began without the expected ball owner",
				);
				if (scene.action.assistPersonId) {
					assists++;
				}
			}
			if (scene.action.subType === "shot clock") {
				shotClocks++;
			}
			sequences++;
		}
		assert(checkReplay(data, replay).errors.length === 0, "circulation failed replay validation");
	}
	// Role-aware spacing can replace circulation with a dribble when passing lanes are occupied.
	assert(sequences > 0 && assists > 0 && shotClocks > 0, "missing circulation scenarios");
});

Deno.test("long finish connections use visible shorter passes while preserving assists, time and seeking", async () => {
	let connections = 0;
	let assisted = 0;
	const leagues = new Set();
	const directions = new Set();
	for (const id of ["0022600007", "0022600008", "0022600094", "0022600105", "1042600304", "1022600024"]) {
		const data = await loadGame(id);
		const original = JSON.stringify(data);
		const replay = compileReplay(data);
		for (const scene of replay.scenes.filter((scene) => scene.connectionPasses)) {
			const passes = scene.connectionPasses;
			assert(passes.length === 2 && passes[0].to === passes[1].from, "missing continuous relay");
			assert(passes.at(-1).to === (scene.action.assistPersonId || scene.action.personId),
				"connection bypassed the recorded finish participant");
			assert(passes[1].releaseAt - passes[0].catchAt >= 0.15 - 0.00001, "relay has no visible catch");
			assert(passes.at(-1).catchAt <= scene.approachAt, "connection overlaps the shot approach");
			const finishDuration = 2.5 + (scene.driveStart
				? Math.hypot(scene.driveStart.x - scene.shotPoint.x, scene.driveStart.y - scene.shotPoint.y) / 12 : 0);
			assert(passes.at(-1).catchAt - (scene.liveAt ?? 0) + finishDuration <= scene.liveSeconds + 0.00001,
				"relay consumed the time reserved for the finish");
			const start = getReplayFrame(replay, scene.start + passes[0].releaseAt);
			const from = start.players.find((player) => player.id === passes[0].from);
			const to = start.players.find((player) => player.id === passes[1].to);
			const direct = Math.hypot(to.x - from.x, to.y - from.y);
			for (const pass of passes) {
				assert(scene.lineups[scene.attackTeam].includes(pass.from) &&
					scene.lineups[scene.attackTeam].includes(pass.to), "pass used an inactive player");
				const release = getReplayFrame(replay, scene.start + pass.releaseAt);
				const catchFrame = getReplayFrame(replay, scene.start + pass.catchAt);
				const passer = release.players.find((player) => player.id === pass.from);
				const receiver = catchFrame.players.find((player) => player.id === pass.to);
				assert(Math.hypot(receiver.x - passer.x, receiver.y - passer.y) <= direct * 0.8 + 0.00001,
					"relay did not shorten the individual passes");
				assert(catchFrame.ball.owner === pass.to &&
					Math.hypot(catchFrame.ball.x - receiver.x - 1, catchFrame.ball.y - receiver.y - 0.8) < 0.00001,
					"connection missed its receiver");
				const time = scene.start + (pass.releaseAt + pass.catchAt) / 2;
				const flight = getReplayFrame(replay, time);
				assert(flight.ball.owner === null && flight.ball.z > 0.5, "connection has no free ball flight");
				getReplayFrame(replay, replay.duration);
				assert(JSON.stringify(getReplayFrame(replay, time)) === JSON.stringify(flight), "seeking changed the connection");
			}
			if (scene.action.assistPersonId) {
				assert(!passes.some((pass) => pass.to === scene.action.personId), "extra pass changed the recorded assist");
				assisted++;
			}
			directions.add(attackDirection(data, scene.attackTeam, scene.action.period));
			leagues.add(replay.league.id);
			connections++;
		}
		assert(JSON.stringify(data) === original, "pass connection changed source data");
		assert(checkReplay(data, replay).errors.length === 0, "pass connection failed replay validation");
	}
	assert(connections > 10 && assisted > 0 && directions.size === 2 && leagues.size === 2,
		"missing long connections, recorded assists or league/direction coverage");
});

Deno.test("backcourt finishes keep inbound, outlet, circulation and shot approach behind half court", async () => {
	const source = await loadGame("0022600007");
	for (const period of [1, 3]) {
		for (const restart of ["baseline", "rebound", "sideline"]) {
			for (const descriptor of ["runningpullup", "stepback"]) {
				const data = structuredClone(source);
				const [away, home] = data.teams;
				const starters = home.players.filter((player) => player.starter);
				const shooter = starters[1].id;
				const passer = starters[2].id;
				const opponent = away.players.find((player) => player.starter).id;
				const direction = attackDirection({ ...data, actions: [] }, home.id, period);
				const common = { period, scoreAway: "0", scoreHome: "0", clock: "PT01M00.00S" };
				const tip = source.actions.find((action) => action.actionType === "jumpball");
				data.actions = [
					{ actionType: "period", subType: "start", clock: "PT12M00.00S" },
					{ ...tip, period, clock: common.clock, teamId: away.id, jumpBallRecoverdPersonId: opponent },
					{
						actionType: "2pt",
						subType: "Jump Shot",
						teamId: away.id,
						personId: opponent,
						x: direction === 1 ? 12 : 88,
						y: 50,
						isFieldGoal: 1,
						shotResult: restart === "rebound" ? "Missed" : "Made",
					},
					...(restart === "rebound"
						? [{ actionType: "rebound", subType: "defensive", teamId: home.id, personId: passer }]
						: restart === "sideline"
						? [{ actionType: "violation", subType: "kicked ball", teamId: away.id, personId: opponent }]
						: []),
					{
						actionType: "3pt",
						subType: "Jump Shot",
						descriptor,
						teamId: home.id,
						personId: shooter,
						assistPersonId: descriptor === "runningpullup" ? passer : undefined,
						x: direction === 1 ? 48 : 52,
						y: 38,
						isFieldGoal: 1,
						shotResult: "Missed",
						clock: "PT00M36.00S",
					},
					{ actionType: "game", subType: "end", clock: "PT00M00.00S" },
				].map((action, index) => ({ ...common, ...action, actionNumber: index + 1, orderNumber: index + 1 }));
				const original = JSON.stringify(data);
				const replay = compileReplay(data);
				const scene = replay.scenes.find((item) => item.kind === "3pt");
				assert(scene.formation.backcourt, "backcourt shot used a frontcourt setup");
				assert(scene.preparationWait > 0, "fixture did not exercise preparation");
				for (let t = scene.liveAt ?? 0; t <= scene.releaseAt; t += 0.05) {
					const frame = getReplayFrame(replay, scene.start + t);
					assert((frame.ball.x - 47) * direction < 0, `ball crossed half court before release: ${restart}`);
					for (const player of frame.players.filter((item) => scene.lineups[home.id].includes(item.id))) {
						assert((player.x - 47) * direction < 0, "attacker crossed half court before release");
					}
				}
				const release = scene.frames.find((frame) => Math.abs(frame.time - scene.releaseAt) < 0.00001);
				const player = release.players.find((item) => item.id === shooter);
				assert(Math.abs(player.x - scene.action.x * 0.94) < 0.00001, "recorded release was moved");
				assert(Math.abs(player.y - scene.action.y * 0.5) < 0.00001, "recorded release y was moved");
				assert(
					scene.frames.some((frame) => frame.time > scene.releaseAt && (frame.ball.x - 47) * direction > 0),
					"shot never flew into the frontcourt",
				);
				const at = scene.start + scene.approachAt;
				const frame = getReplayFrame(replay, at);
				getReplayFrame(replay, replay.duration);
				assert(
					JSON.stringify(getReplayFrame(replay, at)) === JSON.stringify(frame),
					"seeking changed backcourt setup",
				);
				assert(JSON.stringify(data) === original, "backcourt planning mutated source data");
			}
		}
	}
});

Deno.test("bad passes out of bounds narrowly miss an active teammate before crossing the boundary", async () => {
	let passes = 0;
	const directions = new Set();
	const sidelines = new Set();
	for (const id of ["0022600007", "0022600008", "0022600094", "0022600105"]) {
		const data = await loadGame(id);
		const original = JSON.stringify(data);
		const replay = compileReplay(data);
		for (const scene of replay.scenes) {
			const expected = scene.kind === "turnover" && scene.action.subType === "out-of-bounds" &&
				scene.action.descriptor === "bad pass" && !scene.action.stealPersonId;
			assert(Boolean(scene.missedPass) === expected, "missed-pass choreography applied to the wrong event");
			if (!expected) {
				continue;
			}
			const plan = scene.missedPass;
			const release = scene.frames.find((frame) => frame.time === plan.releaseAt);
			const end = scene.frames.find((frame) => frame.time === plan.outAt);
			assert(release.ball.owner === scene.action.personId, "recorded passer did not release the ball");
			assert(
				plan.receiverId !== scene.action.personId && scene.lineups[scene.attackTeam].includes(plan.receiverId),
				"missing active receiving teammate",
			);
			const receiver = release.players.find((player) => player.id === plan.receiverId);
			const dx = end.ball.x - release.ball.x;
			const dy = end.ball.y - release.ball.y;
			const fraction = ((receiver.x + 1 - release.ball.x) * dx + (receiver.y + 0.8 - release.ball.y) * dy) /
				(dx * dx + dy * dy);
			const miss = Math.hypot(
				receiver.x + 1 - release.ball.x - dx * fraction,
				receiver.y + 0.8 - release.ball.y - dy * fraction,
			);
			assert(fraction > 0 && fraction < 1, "ball went out before reaching the receiving station");
			assert(miss >= 2 && miss <= 3, `${id} action ${scene.action.actionNumber}: ball missed the receiving hand by ${miss} feet`);
			assert(end.ball.x < 0 || end.ball.x > 94 || end.ball.y < 0 || end.ball.y > 50, "pass stayed in bounds");
			assert(scene.eventAt === plan.outAt, "turnover was displayed before the pass went out");
			const direction = attackDirection(data, scene.attackTeam, scene.action.period);
			directions.add(direction);
			sidelines.add(end.ball.y < 0 ? "top" : end.ball.y > 50 ? "bottom" : "baseline");
			for (const frame of scene.frames.filter((item) => item.time > plan.releaseAt && item.time <= plan.outAt)) {
				assert(frame.ball.owner === null, "receiver caught the bad pass");
				const progress = ((frame.ball.x - release.ball.x) * dx + (frame.ball.y - release.ball.y) * dy) /
					(dx * dx + dy * dy);
				assert(
					Math.hypot(
						frame.ball.x - release.ball.x - dx * progress,
						frame.ball.y - release.ball.y - dy * progress,
					) < 0.00001,
					"ball changed direction after missing",
				);
				if ((release.ball.x - 47) * direction >= 0) {
					assert((frame.ball.x - 47) * direction >= 0, "bad pass returned to the backcourt");
				}
			}
			const at = scene.start + plan.releaseAt + (plan.outAt - plan.releaseAt) * fraction;
			const frame = getReplayFrame(replay, at);
			getReplayFrame(replay, replay.duration);
			assert(
				JSON.stringify(getReplayFrame(replay, at)) === JSON.stringify(frame),
				"seeking changed the missed pass",
			);
			passes++;
		}
		assert(JSON.stringify(data) === original, "missed-pass choreography mutated source events");
	}
	assert(passes >= 15 && directions.size === 2 && sidelines.size >= 2, "missing bad-pass coverage");
});

Deno.test("buildup overlaps player travel, bounds speed and positions the shooter before the finish", async () => {
	let simultaneous = 0;
	for (const id of ["0022600007", "0022600008", "0022600094", "0022600105"]) {
		const data = await loadGame(id);
		const original = JSON.stringify(data);
		const replay = compileReplay(data);
		for (const scene of replay.scenes) {
			for (const move of scene.buildupMoves ?? []) {
				const from = scene.frames.find((frame) => frame.time === move.start);
				const to = scene.frames.find((frame) => frame.time === move.end);
				let moving = 0;
				for (const player of from.players) {
					const target = to.players.find((item) => item.id === player.id);
					if (player.opacity !== 1 || target.opacity !== 1) {
						continue;
					}
					const distance = Math.hypot(target.x - player.x, target.y - player.y);
					assert(distance <= (move.end - move.start) * 18 + 0.00001, "buildup still rushes a long route");
					if (distance > 6) {
						moving++;
						const exit = scene.laneExits?.find((route) => route.id === player.id && route.startAt === move.start);
						const sampleAt = exit ? exit.startAt + exit.duration / 2 : (move.start + move.end) / 2;
						const middle = getReplayFrame(replay, scene.start + sampleAt);
						const traveler = middle.players.find((item) => item.id === player.id);
						// Individual starts and reaction delays no longer imply equal midpoint progress.
						assert(
							Math.hypot(traveler.x - player.x, traveler.y - player.y) > 0.25 &&
								Math.hypot(traveler.x - target.x, traveler.y - target.y) > 0.25,
							"player did not travel during the shared interval",
						);
					}
				}
				if (moving >= 3) {
					simultaneous++;
				}
			}
			if (scene.shotEntry) {
				const ready = scene.frames.find((frame) => frame.time === scene.preparationAt);
				const shooter = ready.players.find((player) => player.id === scene.action.personId);
				assert(
					Math.hypot(shooter.x - (scene.stagedEntry ?? scene.waitingEntry ?? scene.shotEntry).x,
						shooter.y - (scene.stagedEntry ?? scene.waitingEntry ?? scene.shotEntry).y) < 0.00001,
					"shooter did not reach the planned preparation position",
				);
				const finish = scene.frames.find((frame) => frame.time === scene.approachAt)
					.players.find((player) => player.id === scene.action.personId);
				const target = scene.waitingEntry ?? scene.shotEntry;
				assert(!scene.arrivalMove || Math.hypot(finish.x - target.x, finish.y - target.y) < 0.00001,
					"shooter did not finish the staged approach before the shot animation");
			}
		}
		if (id === "0022600007") {
			for (const action of [95, 566]) {
				const scene = replay.scenes.find((item) => item.action.actionNumber === action);
				const before = scene.frames.find((frame) => frame.time === scene.approachAt);
				const after = scene.frames.find((frame) => frame.time > scene.approachAt);
				const from = before.players.find((player) => player.id === scene.action.personId);
				const to = after.players.find((player) => player.id === scene.action.personId);
				assert(Math.hypot(to.x - from.x, to.y - from.y) < 8, "finish still contains a late long sprint");
			}
		}
		const time = replay.scenes.find((scene) => scene.buildupMoves?.length).start + 0.1;
		const frame = getReplayFrame(replay, time);
		getReplayFrame(replay, replay.duration);
		assert(JSON.stringify(getReplayFrame(replay, time)) === JSON.stringify(frame), "travel seeking changed");
		assert(JSON.stringify(data) === original, "movement changed source data");
	}
	assert(simultaneous > 200, "buildup did not overlap multiple player routes");
});

Deno.test("next receivers move during the preceding shot without anticipating its rebound", async () => {
	let moves = 0;
	for (const id of ["0022600007", "0022600008", "0022600094", "0022600105"]) {
		const data = await loadGame(id);
		const original = JSON.stringify(data);
		const replay = compileReplay(data);
		for (const scene of replay.scenes) {
			const move = scene.continuationMove;
			if (!move) {
				continue;
			}
			const rebound = replay.scenes[scene.reboundSceneIndex];
			const next = replay.scenes.find((item) => item.action.actionNumber === move.actionNumber);
			assert(rebound.action.subType === "offensive", "receiver planning crossed a possession change");
			assert(next.action.personId === move.playerId, "route is not backed by the next shooter");
			assert(
				![scene.action.personId, scene.action.assistPersonId, rebound.action.personId].includes(move.playerId),
				"receiver planning moved a current participant or the rebounder",
			);
			const frames = scene.frames.filter((frame) => frame.time >= move.startAt);
			let distance = 0;
			for (let i = 1; i < frames.length; i++) {
				const previous = frames[i - 1].players.find((player) => player.id === move.playerId);
				const current = frames[i].players.find((player) => player.id === move.playerId);
				const step = Math.hypot(current.x - previous.x, current.y - previous.y);
				assert(step <= (frames[i].time - frames[i - 1].time) * 5 + 0.00001, "receiver route rushed");
				assert(frames[i].ball.owner !== move.playerId, "moving receiver took the ball before the rebound");
				const defenderId = Number(
					Object.keys(scene.matchups).find((id) => scene.matchups[id] === move.playerId),
				);
				const defender = frames[i].players.find((player) => player.id === defenderId);
				const help = scene.reboundHelpRun?.id === defenderId ? scene.reboundHelpRun : null;
				const u = help ? Math.max(0, Math.min(1, (frames[i].time - help.startAt) / help.duration)) : 0;
				const progress = u * u * (3 - 2 * u);
				const followingHelp = help && frames[i].time >= help.startAt && Math.hypot(
					defender.x - help.from.x - (help.x - help.from.x) * progress,
					defender.y - help.from.y - (help.y - help.from.y) * progress) < 0.00001;
				assert(
					Math.hypot(defender.x - current.x, defender.y - current.y) < 10.5 || followingHelp,
					"assigned defender left the receiver beyond the allowed help and reaction range",
				);
				distance += step;
			}
			assert(distance > 0.1, "receiver did not move during the preceding action");
			const arrival = scene.frames.at(-1).players.find((player) => player.id === move.playerId);
			const retained = rebound.frames.at(-1).players.find((player) => player.id === move.playerId);
			const following = next.frames[0].players.find((player) => player.id === move.playerId);
			assert(
				Math.hypot(arrival.x - retained.x, arrival.y - retained.y) < 0.00001 &&
					Math.hypot(arrival.x - following.x, arrival.y - following.y) < 0.00001,
				"receiver position jumped across the rebound",
			);
			const time = scene.start + (move.startAt + scene.frames.at(-1).time) / 2;
			const frame = getReplayFrame(replay, time);
			getReplayFrame(replay, replay.duration);
			assert(JSON.stringify(getReplayFrame(replay, time)) === JSON.stringify(frame), "receiver seeking changed");
			moves++;
		}
		if (id === "0022600007") {
			const shot = replay.scenes.find((scene) => scene.action.actionNumber === 40);
			const next = replay.scenes.find((scene) => scene.action.actionNumber === 43);
			const move = shot.continuationMove;
			assert(move?.playerId === next.action.personId, "Johnson's second-chance shot was not anticipated");
			const release = shot.frames.find((frame) => frame.time === shot.releaseAt)
				.players.find((player) => player.id === move.playerId);
			assert(Math.hypot(release.x - move.from.x, release.y - move.from.y) > 1, "Johnson started too late");
			const ready = next.frames[0].players.find((player) => player.id === move.playerId);
			assert(
				Math.hypot(ready.x - next.shotEntry.x, ready.y - next.shotEntry.y) < 1,
				"Johnson still needs the long cross-court route after Gordon's rebound",
			);
		}
		assert(JSON.stringify(data) === original, "receiver planning changed recorded data");
		assert(checkReplay(data, replay).errors.length === 0, "receiver planning failed replay validation");
	}
	assert(moves > 10, "missing real second-chance sequences");
});

Deno.test("receiver lookahead stops at interruptions, lineup changes and possession boundaries", async () => {
	const source = await loadGame("0022600007");
	for (
		const boundary of ["timeout", "foul", "turnover", "substitution", "period", "defensive rebound", "made shot"]
	) {
		const data = structuredClone(source);
		const next = data.actions.find((action) => action.actionNumber === 43);
		data.actions = data.actions.filter((action) => action.orderNumber <= next.orderNumber);
		const shot = data.actions.find((action) => action.actionNumber === 40);
		const rebound = data.actions.find((action) => action.actionNumber === 41);
		const team = data.teams.find((item) => item.id === shot.teamId);
		if (boundary === "period") {
			next.period++;
		} else if (boundary === "defensive rebound") {
			const opponent = data.teams.find((item) => item.id !== team.id);
			Object.assign(rebound, {
				subType: "defensive",
				teamId: opponent.id,
				personId: opponent.players.find((player) => player.starter).id,
			});
		} else if (boundary === "made shot") {
			shot.shotResult = "Made";
		} else {
			const event = {
				...rebound,
				actionNumber: 900000,
				orderNumber: (rebound.orderNumber + next.orderNumber) / 2,
				actionType: boundary,
				subType: "",
			};
			if (boundary === "substitution") {
				const replacement = team.players.find((player) => !player.starter);
				event.personId = next.personId;
				event.subType = "out";
				data.actions.push({
					...event,
					actionNumber: event.actionNumber + 1,
					orderNumber: event.orderNumber + 1,
					subType: "in",
					personId: replacement.id,
				});
				next.personId = replacement.id;
			}
			data.actions.push(event);
		}
		const replay = compileReplay(data);
		const first = replay.scenes.find((scene) => scene.action.actionNumber === 40);
		assert(!first.continuationMove && !first.formation.continuation, `lookahead crossed ${boundary}`);
	}
});

Deno.test("the PG advances while all off-ball players fill their spots, then defenders establish matchups", async () => {
	const variants = new Set();
	const directions = new Set();
	let staggered = 0;
	let retreats = 0;
	for (const game of ["0022600007", "1042600304"]) {
		const data = await loadGame(game);
		const source = JSON.stringify(data);
		const replay = compileReplay(data);
		for (const scene of replay.scenes) {
			for (const run of scene.transitionRuns ?? []) {
				variants.add(run.variant);
				directions.add(attackDirection(data, scene.attackTeam, scene.action.period));
				const from = scene.frames.find((frame) => frame.time === run.start);
				const first = scene.frames.find((frame) => frame.time === run.stages[0].end);
				const end = scene.frames.find((frame) => frame.time === run.end);
				const progress = (id) => {
					const a = from.players.find((player) => player.id === id);
					const b = end.players.find((player) => player.id === id);
					const p = first.players.find((player) => player.id === id);
					return Math.abs(b.x - a.x) > 6 ? (p.x - a.x) / (b.x - a.x) : null;
				};
				const guard = progress(run.ballHandler);
				const settled = scene.frames.find((frame) => frame.time === run.stages[1].end);
				for (const id of run.offBall) {
					const lead = progress(id);
					const origin = from.players.find((player) => player.id === id);
					const firstPoint = first.players.find((player) => player.id === id);
					const direction = attackDirection(data, scene.attackTeam, scene.action.period);
					const exit = getLaneWaitingPoint(origin, direction);
					const clearingLane = scene.shotEntry && scene.liveSeconds > 3 &&
						isInOffensiveLane(origin, direction) &&
						Math.hypot(firstPoint.x - exit.x, firstPoint.y - exit.y) < 0.00001;
					if (lead !== null && guard !== null && !clearingLane) {
						assert(lead > guard, "off-ball player was held behind the advancing PG");
						staggered++;
					}
					const ready = settled.players.find((player) => player.id === id);
					const target = end.players.find((player) => player.id === id);
					assert(Math.hypot(ready.x - target.x, ready.y - target.y) < 0.00001,
						"off-ball player needed a late catch-up sprint to their spot");
				}
				const defenders = Object.keys(scene.matchups).map(Number);
				const spread = (frame) => {
					const ys = defenders.map((id) => frame.players.find((player) => player.id === id).y);
					return Math.max(...ys) - Math.min(...ys);
				};
				if (spread(first) + 3 < spread(end)) {
					retreats++;
				}
				for (const [defender, attacker] of Object.entries(scene.matchups)) {
					const d = end.players.find((player) => player.id === Number(defender));
					const a = end.players.find((player) => player.id === attacker);
					if (!scene.foulAdvance || scene.foulAdvance.progress === 1) {
						assert(Math.hypot(d.x - a.x, d.y - a.y) < 4.5, "defender never established the planned matchup");
					}
				}
				for (const fraction of [0.2, 0.5, 0.8]) {
					const time = scene.start + run.start + (run.end - run.start) * fraction;
					const frame = getReplayFrame(replay, time);
					const owner = frame.players.find((player) => player.id === frame.ball.owner);
					assert(owner && Math.hypot(frame.ball.x - owner.x - 1, frame.ball.y - owner.y - 0.8) < 0.00001,
						"held ball detached during the staggered transition");
					getReplayFrame(replay, replay.duration);
					assert(JSON.stringify(getReplayFrame(replay, time)) === JSON.stringify(frame), "seeking changed the transition");
				}
			}
		}
		assert(JSON.stringify(data) === source, "transition planning changed recorded events");
	}
	assert(staggered > 50 && retreats > 50, "insufficient staggered advance and retreat coverage");
	assert(variants.size === 4 && directions.size === 2, "missing situational variants or a court direction");
});

Deno.test("guards prepare outside and enter the paint during the drive; centers can prepare threes outside", async () => {
	const directions = new Set();
	let drives = 0;
	let centerThrees = 0;
	for (const game of ["0022600007", "0022600008", "1042600304"]) {
		const data = await loadGame(game);
		const original = JSON.stringify(data);
		const replay = compileReplay(data);
		for (const scene of replay.scenes) {
			if (scene.driveStart) {
				directions.add(attackDirection(data, scene.attackTeam, scene.action.period));
				assert(scene.driveAt > scene.approachAt && scene.gatherAt > scene.driveAt, "missing drive phase");
				const playerAt = (time) => getReplayFrame(replay, scene.start + time).players.find((p) =>
					p.id === scene.action.personId
				);
				const radius = (p) => Math.hypot(p.x - scene.hoop.x, p.y - scene.hoop.y);
				const ready = playerAt(scene.preparationAt);
				assert(radius(ready) >= replay.league.threePointRadius + 1.4, "guard waits for the drive inside the arc");
				for (let fraction = 0; fraction <= 1; fraction += 0.2) {
					const time = scene.preparationAt + (scene.driveAt - scene.preparationAt) * fraction;
					assert(radius(playerAt(time)) > 18, "guard dribbles in the paint before starting the drive");
				}
				const start = playerAt(scene.driveAt);
				const middle = playerAt((scene.driveAt + scene.gatherAt) / 2);
				const gather = playerAt(scene.gatherAt);
				assert(radius(start) > radius(middle) && radius(middle) > radius(gather),
					"drive did not move toward the rim");
				const frames = scene.frames.filter((f) => f.time >= scene.driveAt && f.time <= scene.gatherAt);
				for (let i = 1; i < frames.length; i++) {
					const a = frames[i - 1].players.find((p) => p.id === scene.action.personId);
					const b = frames[i].players.find((p) => p.id === scene.action.personId);
					assert(Math.hypot(b.x - a.x, b.y - a.y) <= 12 * (frames[i].time - frames[i - 1].time) + 0.001,
						"guard teleported into the paint");
				}
				const frame = getReplayFrame(replay, scene.start + (scene.driveAt + scene.gatherAt) / 2);
				const owner = frame.players.find((p) => p.id === scene.action.personId);
				assert(frame.ball.owner === owner.id && frame.ball.dribble &&
					Math.hypot(frame.ball.x - owner.x - 1, frame.ball.y - owner.y - 0.8) < 0.00001,
					"drive detached the dribbling ball");
				drives++;
			}
			if (scene.kind === "3pt" && scene.shooterPosition === "C") {
				const ready = getReplayFrame(replay, scene.start + scene.preparationAt).players.find((p) =>
					p.id === scene.action.personId
				);
				const entry = scene.stagedEntry ?? scene.shotEntry;
				assert(!scene.driveStart && Math.hypot(ready.x - entry.x, ready.y - entry.y) < 0.001,
					"center was forced into the zone instead of preparing the perimeter shot");
				centerThrees++;
			}
		}
		assert(JSON.stringify(data) === original, "role planning changed source data");
		assert(checkReplay(data, replay).errors.length === 0, "role planning changed replay invariants");
	}
	assert(drives > 20 && centerThrees > 5 && directions.size === 2, "missing role and court direction coverage");
});

Deno.test("steals have a reachable approach, a visible loose ball and possession only at the catch", async () => {
	let interceptions = 0;
	let strips = 0;
	const directions = new Set();
	for (const game of ["0022600007", "0022600008", "0022600094", "0022600105", "1042600304"]) {
		const data = await loadGame(game);
		const source = JSON.stringify(data);
		const replay = compileReplay(data);
		for (const scene of replay.scenes) {
			const plan = scene.stealPlan;
			if (!plan) {
				continue;
			}
			const team = data.teams.find((t) => t.players.some((p) => p.id === plan.stealerId));
			const start = scene.frames.find((f) => f.time === plan.approachAt);
			const release = scene.frames.find((f) => f.time === plan.releaseAt);
			const caught = getReplayFrame(replay, scene.start + plan.catchAt);
			const defender = caught.players.find((p) => p.id === plan.stealerId);
			assert(scene.eventAt === plan.catchAt, "turnover was announced before the interception");
			assert(caught.ball.owner === plan.stealerId && caught.possession === team.id, "catch did not transfer possession");
			assert(Math.hypot(caught.ball.x - defender.x - 1, caught.ball.y - defender.y - 0.8) < 0.00001,
				"ball was caught away from the defender");
			let previous = getReplayFrame(replay, scene.start + plan.approachAt);
			for (let local = plan.approachAt + 1 / 60; local < plan.catchAt; local += 1 / 60) {
				const frame = getReplayFrame(replay, scene.start + local);
				const a = previous.players.find((p) => p.id === plan.stealerId);
				const b = frame.players.find((p) => p.id === plan.stealerId);
				assert(Math.hypot(b.x - a.x, b.y - a.y) <= 9 / 60 + 0.001, "defender jumped into the passing lane");
				assert(b.x >= 0 && b.x <= 94 && b.y >= 0 && b.y <= 50, "interceptor left the court");
				assert(frame.ball.owner !== plan.stealerId, "defender owned the ball before contact");
				if (local > plan.releaseAt) {
					assert(frame.ball.owner === null, "intercepted pass was never airborne");
				}
				previous = frame;
			}
			if (plan.kind === "interception") {
				const receiver = start.players.find((p) => p.id === plan.receiverId);
				assert(plan.receiverId !== scene.action.personId && scene.lineups[scene.attackTeam].includes(receiver.id),
					"bad pass has no eligible intended teammate");
				const dx = receiver.x + 1 - release.ball.x;
				const dy = receiver.y + 0.8 - release.ball.y;
				const cx = caught.ball.x - release.ball.x;
				const cy = caught.ball.y - release.ball.y;
				const fraction = (cx * dx + cy * dy) / (dx * dx + dy * dy);
				assert(fraction >= 0.19 && fraction <= 0.81, "defender did not intercept between passer and receiver");
				assert(Math.abs(cx * dy - cy * dx) < 0.001, "ball was thrown at a defender outside the passing lane");
				directions.add(attackDirection(data, scene.attackTeam, scene.action.period));
				interceptions++;
			} else {
				assert(!plan.receiverId, "lost-ball steal invented an intended receiver");
				strips++;
			}
			const time = scene.start + (plan.releaseAt + plan.catchAt) / 2;
			const frame = getReplayFrame(replay, time);
			getReplayFrame(replay, replay.duration);
			assert(JSON.stringify(getReplayFrame(replay, time)) === JSON.stringify(frame), "seeking changed the interception");
		}
		assert(JSON.stringify(data) === source, "steal planning changed recorded events");
		assert(checkReplay(data, replay).errors.length === 0, "steal planning broke replay invariants");
	}
	assert(interceptions > 20 && strips > 5 && directions.size === 2, "missing steal variants or court directions");
});


Deno.test("preparations probe once then hold, with at most two purposeful spacing adjustments", async () => {
	let probes = 0;
	let holds = 0;
	for (const game of ["0022600007", "0022600008", "0022600094", "0022600105", "1042600304"]) {
		const data = await loadGame(game);
		const source = JSON.stringify(data);
		const replay = compileReplay(data);
		for (const scene of replay.scenes) {
			assert((scene.spacingMoves?.length ?? 0) <= 2, "whole offense relocated during preparation");
			const route = scene.dribbleRoute;
			if (!route) {
				continue;
			}
			assert(route.points.length === 1, "preparation invented repeated dribble direction changes");
			const at = (fraction) => getReplayFrame(replay, scene.start + route.start + (route.end - route.start) * fraction);
			const before = at(0.8);
			const after = at(0.95);
			const a = before.players.find((player) => player.id === route.owner);
			const b = after.players.find((player) => player.id === route.owner);
			assert(Math.hypot(a.x - b.x, a.y - b.y) < 0.00001, "ball carrier kept wandering after the probe");
			assert(after.ball.owner === route.owner, "holding changed possession");
			holds++;
			probes++;
		}
		assert(JSON.stringify(data) === source, "movement planning changed recorded data");
	}
	assert(probes > 50 && holds === probes, "reference fixtures did not exercise probe-and-hold behavior");
});

Deno.test("possession context needs time and a live opportunity, not a turnover label alone", async () => {
	const source = await loadGame("0022600007");
	const [away, home] = source.teams;
	const tip = source.actions.find((action) => action.actionType === "jumpball");
	const passer = home.players.find((player) => player.starter);
	const shooter = away.players.find((player) => player.starter);
	for (const seconds of [4, 24]) {
		for (const stopped of [false, true]) {
			const data = structuredClone(source);
			data.actions = [
				{ ...tip, clock: "PT11M50S", jumpBallRecoverdPersonId: passer.id },
				{ actionType: "turnover", subType: "bad pass", teamId: home.id, personId: passer.id,
					stealPersonId: shooter.id, clock: "PT11M50S" },
				...(stopped ? [{ actionType: "timeout", subType: "full", teamId: away.id, clock: "PT11M50S" }] : []),
				{ actionType: "2pt", subType: "Jump Shot", teamId: away.id, personId: shooter.id,
					isFieldGoal: 1, shotResult: "Made", x: 20, y: 50, qualifiers: ["fromturnover"],
					clock: `PT11M${50 - seconds}S` },
			].map((action, i) => ({ period: 1, scoreAway: "0", scoreHome: "0", ...action,
				actionNumber: i + 1, orderNumber: i + 1 }));
			const shot = compileReplay(data).scenes.at(-1);
			assert(shot.attackContext.quick === (seconds === 4 && !stopped), "incorrect transition tempo");
			assert(shot.attackContext.interrupted === stopped, "interruption was ignored");
		}
	}
});

Deno.test("staged receiving routes and moving catches preserve anchors, timing and deterministic choices", async () => {
	let staged = 0;
	let movingCatches = 0;
	let choices = 0;
	let unassistedCirculation = 0;
	let relocations = 0;
	for (const id of ["0022600007", "0022600008", "0022600094", "0022600105", "1042600304"]) {
		const data = await loadGame(id);
		const original = JSON.stringify(data);
		const replay = compileReplay(data);
		for (const scene of replay.scenes) {
			const arrival = scene.arrivalMove;
			for (const move of scene.spacingMoves.filter((move) => move.reason === "pass-and-space")) {
				assert(scene.preparationPasses.some((pass) => pass.from === move.id && pass.catchAt <= move.startAt),
					"passer relocated before releasing the ball");
				assert(Math.hypot(move.x - move.from.x, move.y - move.from.y) <= Math.min(6, move.duration * 4) + 0.001,
					"passer invented a long or rushed relocation");
				relocations++;
			}
			if (arrival) {
				assert(arrival.startAt > scene.preparationAt, "receiver was parked at the finish too early");
				const at = (time) => getReplayFrame(replay, scene.start + time).players.find((p) => p.id === arrival.id);
				const first = at(scene.preparationAt);
				const last = at(scene.approachAt);
				assert(Math.hypot(first.x - last.x, first.y - last.y) >= 3, "staged route had no meaningful approach");
				const target = scene.waitingEntry ?? scene.shotEntry;
				assert(Math.hypot(last.x - target.x, last.y - target.y) < 0.001,
					"receiving route missed its finish anchor");
				const frames = scene.frames.filter((f) => f.time >= scene.preparationAt && f.time <= scene.approachAt);
				for (let i = 1; i < frames.length; i++) {
					const a = frames[i - 1].players.find((p) => p.id === arrival.id);
					const b = frames[i].players.find((p) => p.id === arrival.id);
					assert(Math.hypot(b.x - a.x, b.y - a.y) <= 5 * (frames[i].time - frames[i - 1].time) + 0.001,
						"receiver rushed to recover the final spot");
				}
				staged++;
			}
			if (scene.preparationChoices?.candidates > 1) {
				choices++;
			}
			if (scene.preparationPasses && !scene.action.assistPersonId && ["2pt", "3pt"].includes(scene.kind)) {
				unassistedCirculation++;
			}
			for (const pass of scene.preparationPasses ?? []) {
				const release = getReplayFrame(replay, scene.start + pass.releaseAt);
				const catchFrame = getReplayFrame(replay, scene.start + pass.catchAt);
				const a = release.players.find((p) => p.id === pass.to);
				const b = catchFrame.players.find((p) => p.id === pass.to);
				const before = scene.frames.findLast((f) => f.time < pass.catchAt && !f.ball.owner);
				const receiver = before.players.find((p) => p.id === pass.to);
				assert(Math.hypot(before.ball.x - receiver.x - 1, before.ball.y - receiver.y - 0.8) < 0.1,
					"moving catch relied on snapping the ball to a different point");
				if (Math.hypot(a.x - b.x, a.y - b.y) > 0.3) {
					movingCatches++;
				}
			}
		}
		assert(JSON.stringify(data) === original, "choreography changed source data");
		const changedTimestamps = structuredClone(data);
		for (const action of changedTimestamps.actions) {
			action.timeActual = "2099-01-01T00:00:00.000Z";
		}
		const repeated = compileReplay(changedTimestamps);
		assert(JSON.stringify(replay.scenes.map((s) => s.frames)) === JSON.stringify(repeated.scenes.map((s) => s.frames)),
			"wall-clock timestamps changed the choreography or a choice was nondeterministic");
	}
	assert(staged > 10 && movingCatches > 0 && choices > 0 && unassistedCirculation > 0 && relocations > 0,
		"fixtures did not exercise staged entries, moving catches and alternate pass sequences");
});

Deno.test("ball-aware defenders close out after passes without switching assignments or teleporting", async () => {
	let closeouts = 0;
	let helpers = 0;
	for (const id of ["0022600007", "0022600008", "1042600304"]) {
		const replay = compileReplay(await loadGame(id));
		for (const scene of replay.scenes) {
			if (scene.helpDefender) {
				assert(Object.hasOwn(scene.matchups, scene.helpDefender), "helper has no stable assignment");
				helpers++;
			}
			for (const pass of scene.preparationPasses ?? []) {
				if (pass.catchAt + 0.5 >= scene.preparationAt + scene.preparationWait) {
					continue;
				}
				const defender = Number(Object.keys(scene.matchups).find((id) => scene.matchups[id] === pass.to));
				const gap = (time) => {
					const frame = getReplayFrame(replay, scene.start + time);
					const a = frame.players.find((p) => p.id === pass.to);
					const b = frame.players.find((p) => p.id === defender);
					return Math.hypot(a.x - b.x, a.y - b.y);
				};
				if (gap(pass.releaseAt) > gap(pass.catchAt + 0.5) + 0.2) {
					closeouts++;
				}
				const frames = scene.frames.filter((f) => f.time >= pass.releaseAt && f.time <= pass.catchAt);
				for (let i = 1; i < frames.length; i++) {
					const a = frames[i - 1].players.find((p) => p.id === defender);
					const b = frames[i].players.find((p) => p.id === defender);
					assert(Math.hypot(b.x - a.x, b.y - a.y) <= 16 * (frames[i].time - frames[i - 1].time) + 0.001,
						"closeout teleported the defender");
				}
			}
		}
	}
	assert(closeouts > 0 && helpers > 0, "no defensive help or recovery was exercised");
});

Deno.test("two-post spacing supports high-low and double-low while preserving participants and lane exits", async () => {
	const layouts = new Set();
	for (const id of ["0012600062", "1022600147"]) {
		const source = await loadGame(id);
		for (const mirrored of [false, true]) {
			const data = structuredClone(source);
			if (mirrored) {
				for (const action of data.actions.filter((action) => action.isFieldGoal)) {
					action.x = 100 - action.x;
					action.side = action.side === "left" ? "right" : "left";
				}
			}
			const original = JSON.stringify(data);
			const replay = compileReplay(data);
			const formations = replay.formations.filter((formation) => formation.spacing === "three-out-two-in");
			assert(formations.length > 0, `${id}: no two-post formations exercised`);
			for (const formation of formations) {
				layouts.add(formation.postLayout);
				assert(formation.interiorIds.length === 2 && new Set(formation.interiorIds).size === 2,
					"two-post formation duplicated a player");
				assert(formation.interiorIds.every((id) => ![formation.shooterId, formation.assistId,
					formation.continuation?.playerId].includes(id)), "post role displaced a recorded participant");
				for (const slot of formation.interiorSlots) {
					const [x, y] = formation.slots[slot];
					assert(!isInOffensiveLane({ x, y }, 1), "post waited inside the lane");
					assert(slot === formation.highPostSlot ? x >= 70 && x <= 74 && y >= 15 && y <= 35
						: Math.hypot(x - 88.75, y - 25) <= 12, "post left its planned depth");
				}
			}
			assert(checkReplay(data, replay).errors.length === 0, `${id}: two-post replay failed validation`);
			assert(original === JSON.stringify(data), "two-post planning changed source events");
		}
	}
	assert(layouts.has("high-low") && layouts.has("double-low"), "missing high-low or double-low coverage");
});

Deno.test("unanchored half-court possessions give an available center an interior spot", async () => {
	let checked = 0;
	for (const game of ["0022600007", "1042600304"]) {
		const data = await loadGame(game);
		const replay = compileReplay(data);
		const checkedFormations = new Set();
		for (const scene of replay.scenes) {
			const formation = scene.formation;
			if (!formation || formation.evidenceActionNumber || formation.foulActionNumber || formation.backcourt ||
				checkedFormations.has(formation.id)) {
				continue;
			}
			// A later substitution inherits a slot; assess available roles when the formation is planned.
			checkedFormations.add(formation.id);
			const lineup = scene.lineups[scene.attackTeam];
			const centers = lineup.slice(1).filter((id) =>
				["C", "C-F", "F-C"].includes(replay.players.find((player) => player.id === id).position)
			);
			if (!centers.length || lineup.every((id) => formation.roles[id].perimeter >= 0.6)) {
				continue;
			}
			const posts = centers.filter((id) => formation.interiorIds.includes(id));
			assert(posts.length > 0, "no available center received an interior role");
			for (const center of posts) {
				const slot = lineup.indexOf(center);
				const [x, y] = formation.slots[slot];
				assert(slot === formation.highPostSlot ? x >= 70 && x <= 74 && y >= 15 && y <= 35
					: Math.hypot(x - 88.75, y - 25) <= 12, "center left the planned post depth");
			}
			checked++;
		}
	}
	assert(checked > 10, "missing NBA/WNBA unanchored-possession coverage");
});

Deno.test("recorded DEN-PHX defensive three seconds preserve both whistles with a qualifying lane stay", async () => {
	const source = await loadGame("0022600024");
	for (const mirrored of [false, true]) {
		const data = structuredClone(source);
		if (mirrored) {
			for (const action of data.actions) {
				if (["left", "right"].includes(action.side)) {
					action.side = action.side === "left" ? "right" : "left";
				}
				if (action.isFieldGoal) {
					action.x = 100 - action.x;
				}
			}
		}
		const original = JSON.stringify(data);
		const replay = compileReplay(data);
		for (const actionNumber of [147, 177]) {
			const scene = replay.scenes.find((scene) => scene.action.actionNumber === actionNumber);
			const plan = scene.defensiveThreeSeconds;
			assert(plan, "recorded violation has no causal context");
			assert(plan.playerId === scene.action.personId && plan.opponentId === scene.matchups[plan.playerId],
				"help lost the recorded defender or assigned opponent");
			const direction = attackDirection(data, scene.attackTeam, scene.action.period);
			if (plan.kind === "missed-follow") {
				const setup = plan.phases.find((phase) => phase.kind === "weak-side-position");
				const relocation = plan.phases.find((phase) => phase.kind === "receiver-relocates");
				const before = getReplayFrame(replay, scene.start + setup.end);
				const after = getReplayFrame(replay, scene.start + relocation.end);
				const defender = before.players.find((player) => player.id === plan.playerId);
				const opponent = before.players.find((player) => player.id === plan.opponentId);
				const laterDefender = after.players.find((player) => player.id === plan.playerId);
				const laterOpponent = after.players.find((player) => player.id === plan.opponentId);
				assert((opponent.y - 25) * (before.ball.y - 25) < 0, "helper was not on the weak side");
				assert(Math.hypot(defender.x - opponent.x, defender.y - opponent.y) <= 4.5,
					"the initial help abandoned its opponent");
				assert(Math.hypot(laterOpponent.x - opponent.x, laterOpponent.y - opponent.y) >= 4 &&
					Math.hypot(laterDefender.x - defender.x, laterDefender.y - defender.y) < 0.01,
					"the violation was not caused by a missed adjustment to the receiver");
			} else {
				assert(plan.kind === "help-and-recover" || plan.kind === "pass-and-help", "unknown help context");
				const penetration = plan.phases.find((phase) => phase.kind === "penetration-and-help");
				const retreat = plan.phases.find((phase) => phase.kind === "retreat-and-recover");
				const before = getReplayFrame(replay, scene.start + penetration.start);
				const atHelp = getReplayFrame(replay, scene.start + penetration.end);
				const after = getReplayFrame(replay, scene.start + retreat.end);
				const driverBefore = before.players.find((player) => player.id === plan.driverId);
				const driver = atHelp.players.find((player) => player.id === plan.driverId);
				const helper = atHelp.players.find((player) => player.id === plan.playerId);
				const laterDriver = after.players.find((player) => player.id === plan.driverId);
				const laterHelper = after.players.find((player) => player.id === plan.playerId);
				assert(atHelp.ball.owner === plan.driverId && (driver.x - driverBefore.x) * direction >= 3 &&
					(helper.x - driver.x) * direction > 0, "help had no penetration or rim-protection cue");
				assert((driver.x - laterDriver.x) * direction >= 3 &&
					Math.hypot(laterHelper.x - helper.x, laterHelper.y - helper.y) < 0.01,
					"helper did not miss the recovery after the retreat");
			}
			let seconds = 0;
			let previous = null;
			for (let local = plan.settledAt; local < scene.eventAt; local += 0.02) {
				const frame = getReplayFrame(replay, scene.start + local);
				const active = isDefensiveLaneCountActive(frame, scene.action.personId, direction);
				seconds = active && previous?.active ? seconds + previous.clock - frame.clock : 0;
				previous = { active, clock: frame.clock };
			}
			assert(seconds > 3 && seconds < 5, `recorded violation had ${seconds} qualifying seconds`);
			const whistle = getReplayFrame(replay, scene.start + scene.eventAt);
			assert(whistle.clock === clockSeconds(scene.action.clock), "whistle changed its recorded clock");
			assert(whistle.gameState.ballStatus === "dead", "whistle did not stop play");
			assert(scene.rules.after.resume.restart === "free-throw-line", "wrong retained-possession continuation");
			const mid = scene.start + (plan.phases[0].start + plan.phases[0].end) / 2;
			const frame = JSON.stringify(getReplayFrame(replay, mid));
			getReplayFrame(replay, replay.duration);
			assert(JSON.stringify(getReplayFrame(replay, mid)) === frame, "seeking changed the lane entry");
		}
		assert(JSON.stringify(data) === original, "lane planning mutated source events");
		assert(checkReplay(data, replay).errors.length === 0, "defensive lane planning broke replay invariants");
	}
});

Deno.test("a recorded WNBA violation uses an open driving lane when the other side is occupied", async () => {
	const source = await loadGame("1012600001");
	for (const mirrored of [false, true]) {
		const data = structuredClone(source);
		if (mirrored) {
			for (const action of data.actions) {
				if (["left", "right"].includes(action.side)) {
					action.side = action.side === "left" ? "right" : "left";
				}
				if (action.isFieldGoal) {
					action.x = 100 - action.x;
				}
			}
		}
		const replay = compileReplay(data);
		const scene = replay.scenes.find((item) => item.action.actionNumber === 468);
		const plan = scene.defensiveThreeSeconds;
		assert(plan?.kind === "help-and-recover", "missing contextual help against penetration");
		assert((plan.probe.y - plan.origin.y) * (plan.origin.y - 25) > 0,
			"the occupied direction was not rejected");
		const movement = plan.phases.filter((phase) => ["probe-gap", "penetration-and-help"].includes(phase.kind));
		for (const phase of movement) {
			for (let local = phase.start; local <= phase.end; local += 0.02) {
				const frame = getReplayFrame(replay, scene.start + local);
				const driver = frame.players.find((player) => player.id === plan.driverId);
				for (const id of scene.lineups[scene.attackTeam].filter((id) => id !== plan.driverId)) {
					const teammate = frame.players.find((player) => player.id === id);
					assert(Math.hypot(driver.x - teammate.x, driver.y - teammate.y) >= 3.5,
						"the dribbler cut through a teammate");
				}
			}
		}
		const report = checkReplay(data, replay);
		const stay = report.defensiveLaneStays.find((item) => item.action === 468);
		assert(stay?.seconds > 3 && !stay.reason, "missing continuous defensive lane stay");
		assert(report.errors.length === 0, "contextual WNBA replay failed validation");
	}
});
